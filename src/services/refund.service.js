const mongoose = require('mongoose');
const Refund = require('../models/Refund');
const Sale = require('../models/Sale');
const Product = require('../models/Product');
const Customer = require('../models/Customer');
const CustomerLedger = require('../models/CustomerLedger');
const Payment = require('../models/Payment');
const Business = require('../models/Business');
const AuditLog = require('../models/AuditLog');
const ApiError = require('../utils/ApiError');
const { nextSequence, pad } = require('../models/Counter');
const { applyStockChange } = require('./inventory.service');
const { saleStockTarget } = require('./warehouse.resolver');
const batchService = require('./batch.service');
const serialService = require('./serial.service');
const SerialNumber = require('../models/SerialNumber');
const { normalizeSerial } = require('../utils/imei');
const User = require('../models/User');
const notificationService = require('./notification.service');

/**
 * requestRefund - validates the return quantities against what's actually
 * still refundable on the sale (quantity - refundedQuantity per line, never
 * allowing a line to be over-returned), computes each line's refund amount
 * PROPORTIONALLY from what was actually charged (not from today's product
 * price), and either auto-completes or leaves it pending manager approval
 * depending on the business's own settings.
 */
async function requestRefund(businessId, branchId, user, { saleId, items, reason, paymentMethod }, opts = {}) {
  const sale = await Sale.findOne({ _id: saleId, businessId });
  if (!sale) throw ApiError.notFound('Sale not found');
  if (sale.saleStatus !== 'COMPLETED') throw ApiError.conflict('Only a completed sale can be refunded', 'INVALID_SALE_STATE');
  if (sale.source === 'ACCOMMODATION') throw ApiError.conflict('This is a guest stay invoice. Adjust or refund it from the stay.', 'ACCOMMODATION_SALE');
      if (sale.source === 'RESTAURANT') throw ApiError.conflict('This is a restaurant bill. Refund the customer from the restaurant bill instead.', 'RESTAURANT_SALE');
  if (sale.dispensingId && !opts.dispensingReversal) throw ApiError.conflict('This sale dispensed a prescription. A pharmacist must reverse the dispensing (with a reason) instead of refunding it.', 'DISPENSED_SALE');
  if (sale.tradeInIds?.length) throw ApiError.conflict('A device was traded in on this sale. Cancel the sale (same day) or ask a manager to settle the return.', 'TRADE_IN_SALE');
  if (sale.source === 'LAYAWAY' && sale.items.length === 1 && sale.items[0].skuSnapshot === 'LAYAWAY-FEE') throw ApiError.conflict('This invoice is a retained layaway fee and cannot be refunded.', 'LAYAWAY_FEE_SALE');
  if (sale.source === 'REPAIR') throw ApiError.conflict('This is a repair invoice. Refund the customer from the repair job instead.', 'REPAIR_SALE');
  if (sale.source === 'GARAGE') throw ApiError.conflict('This is a garage invoice. Refund the customer from the job card instead.', 'GARAGE_SALE');

  const business = await Business.findById(businessId);

  const products = await Product.find({ _id: { $in: items.map((i) => i.productId) }, businessId }).select('trackBatch trackInventory trackSerialNumber name');
  const productById = new Map(products.map((pr) => [String(pr._id), pr]));
  // Regulated businesses (pharmacy, cosmetics): returned batch-tracked goods never go straight back on the
  // shelf. They are quarantined by default, and only a manager-level user may choose RESTOCK.
  const strictReturns = !!business?.featureSettings?.quarantineManagement;

  const builtItems = await Promise.all(items.map(async (raw) => {
    const saleItem = sale.items.find((si) => si.productId.toString() === raw.productId.toString() && (si.variantId ? si.variantId.toString() : null) === (raw.variantId || null));
    if (!saleItem) throw ApiError.badRequest('This item was not part of the original sale', 'ITEM_NOT_IN_SALE');

    const remaining = saleItem.quantity - saleItem.refundedQuantity;
    if (raw.quantity > remaining) {
      throw ApiError.badRequest(`Cannot refund ${raw.quantity} of ${saleItem.nameSnapshot} - only ${remaining} remain refundable`, 'REFUND_EXCEEDS_SOLD_QUANTITY');
    }

    // Proportional to what was actually charged for this line (post
    // discount/tax), never recomputed from today's product price.
    const amount = Math.round((saleItem.total / saleItem.quantity) * raw.quantity);

    const product = productById.get(String(saleItem.productId));
    const batched = !!(product?.trackBatch || saleItem.batchId || saleItem.batchAllocations?.length);
    let disposition = raw.disposition || (strictReturns && batched ? 'QUARANTINE' : 'RESTOCK');
    if (disposition === 'QUARANTINE' && !batched && !product?.trackSerialNumber) {
      throw ApiError.badRequest(`${saleItem.nameSnapshot} is not batch-tracked, so it cannot be quarantined. Choose RESTOCK or DISPOSE.`, 'INVALID_DISPOSITION');
    }
    if (disposition === 'RESTOCK' && strictReturns && batched && !userCanApprove(user)) {
      throw ApiError.forbidden(`${saleItem.nameSnapshot}: returned stock must be quarantined or disposed; only a manager can restock it`, 'RESTOCK_NOT_ALLOWED');
    }

    // Serial-tracked products: the exact units coming back must be named, must be on this sale, and still be with the customer.
    let serialNumbers;
    if (product?.trackSerialNumber) {
      serialNumbers = (raw.serialNumbers || []).map(normalizeSerial);
      if (serialNumbers.length !== raw.quantity || new Set(serialNumbers).size !== serialNumbers.length) {
        throw ApiError.badRequest(`${saleItem.nameSnapshot}: give exactly ${raw.quantity} different serial number(s) being returned`, 'SERIAL_COUNT_MISMATCH');
      }
      if (serialNumbers.some((sn) => !(saleItem.serialNumbers || []).includes(sn))) {
        throw ApiError.badRequest(`${saleItem.nameSnapshot}: a serial number given was not sold on this sale`, 'SERIAL_NOT_IN_SALE');
      }
      const stillSold = await SerialNumber.countDocuments({ businessId, serialNumber: { $in: serialNumbers }, saleId: sale._id, status: 'sold' });
      if (stillSold !== serialNumbers.length) throw ApiError.conflict(`${saleItem.nameSnapshot}: a unit has already been returned or replaced`, 'SERIAL_NOT_RETURNABLE');
    }

    return { productId: saleItem.productId, variantId: saleItem.variantId, nameSnapshot: saleItem.nameSnapshot, quantity: raw.quantity, amount, disposition, serialNumbers };
  }));

  const totalAmount = builtItems.reduce((s, i) => s + i.amount, 0);
  const seq = await nextSequence(businessId, 'refund:business', undefined);
  const refundNumber = `RFD-${pad(seq)}`;

  const needsApproval = !!business?.settings?.requireManagerRefundApproval && !userCanApprove(user);

  const refund = await Refund.create({
    businessId, branchId, saleId: sale._id, customerId: sale.customerId,
    refundNumber, items: builtItems, amount: totalAmount, reason, paymentMethod,
    status: needsApproval ? 'REQUESTED' : 'APPROVED',
    requestedBy: user._id,
  });

  await AuditLog.create({ businessId, branchId, userId: user._id, action: 'refund.request', entityType: 'Refund', entityId: refund._id, newValue: { refundNumber, amount: totalAmount, needsApproval } });

  if (needsApproval) {
    notificationService.notifyRefundRequested(businessId, branchId, refund, sale, user)
      .catch((err) => console.error('notifyRefundRequested failed', err));
    return refund;
  }

  return completeRefund(businessId, user._id, refund._id);
}

function userCanApprove(user) {
  // Mirrors the 'refunds.approve' default grants (OWNER/ADMIN/MANAGER) -
  // kept here as a plain role check since this runs before the request
  // has been approved by anyone, i.e. it's evaluating the REQUESTER's own
  // standing, not a separate approver.
  return require('../utils/permissionResolver').userHasPermission(user, 'refunds.approve'); // owner-controlled; default OWNER/ADMIN/MANAGER
}

async function approveRefund(businessId, userId, id) {
  const refund = await Refund.findOne({ _id: id, businessId });
  if (!refund) throw ApiError.notFound('Refund not found');
  if (refund.status !== 'REQUESTED') throw ApiError.conflict('This refund has already been decided', 'ALREADY_DECIDED');

  refund.approvedBy = userId;
  await refund.save();

  return completeRefund(businessId, userId, refund._id);
}

async function rejectRefund(businessId, userId, id, rejectionReason) {
  const refund = await Refund.findOne({ _id: id, businessId });
  if (!refund) throw ApiError.notFound('Refund not found');
  if (refund.status !== 'REQUESTED') throw ApiError.conflict('This refund has already been decided', 'ALREADY_DECIDED');

  refund.status = 'REJECTED';
  refund.approvedBy = userId;
  refund.rejectionReason = rejectionReason;
  await refund.save();

  await AuditLog.create({ businessId, branchId: refund.branchId, userId, action: 'refund.reject', entityType: 'Refund', entityId: refund._id, newValue: { rejectionReason } });
  return refund;
}

/**
 * completeRefund - the actual atomic effect: restore inventory, mark the
 * sale's per-line refundedQuantity so it can never be double-refunded,
 * reverse customer credit if the original sale carried any, and record a
 * Payment representing money paid back out.
 */
async function completeRefund(businessId, userId, refundId) {
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const refund = await Refund.findOne({ _id: refundId, businessId }).session(session);
      if (!refund) throw ApiError.notFound('Refund not found');

      if (!['REQUESTED', 'APPROVED'].includes(refund.status)) throw ApiError.conflict(`This refund is already ${refund.status.toLowerCase()}`, 'REFUND_ALREADY_PROCESSED');
      const sale = await Sale.findOne({ _id: refund.saleId, businessId }).session(session);
      if (!sale) throw ApiError.notFound('Original sale not found');
      if (sale.saleStatus !== 'COMPLETED') throw ApiError.conflict('Only a completed sale can be refunded (it may have been cancelled)', 'INVALID_SALE_STATE');



      for (const rItem of refund.items) {
        const saleItem = sale.items.find((si) => si.productId.toString() === rItem.productId.toString() && (si.variantId ? si.variantId.toString() : null) === (rItem.variantId ? rItem.variantId.toString() : null));
        if (!saleItem) continue;

        // Re-check at completion time too - another refund could have been
        // approved in between this one being requested and approved.
        const remaining = saleItem.quantity - saleItem.refundedQuantity;
        if (rItem.quantity > remaining) {
          throw ApiError.conflict(`${saleItem.nameSnapshot} no longer has enough refundable quantity remaining`, 'REFUND_EXCEEDS_SOLD_QUANTITY');
        }
        saleItem.refundedQuantity += rItem.quantity;
        // wholesale / unit sales: stock moves in BASE units and goes back to the warehouse it came from
        const tgt = await saleStockTarget(businessId, sale, session);
        const baseQty = Math.round(rItem.quantity * (saleItem.unitFactor || 1) * 1000) / 1000;

        const product = await Product.findOne({ _id: rItem.productId, businessId }).session(session);
        const disposition = rItem.disposition || 'RESTOCK';
        const batched = !!(product?.trackBatch || saleItem.batchId || saleItem.batchAllocations?.length);

        if (product?.trackSerialNumber) {
          // Returned units are held as `returned` (not sellable, not in stock) until inspected; stock is added back on inspection.
          await serialService.markReturned({
            businessId, saleId: sale._id, serials: rItem.serialNumbers || [], userId, refundId: refund._id, damaged: disposition === 'DISPOSE', session,
          });
        } else if (disposition === 'RESTOCK') {
          if (product?.trackInventory && !batched) {
            await applyStockChange({
              businessId, branchId: tgt.branchId, location: tgt.location, warehouseId: tgt.warehouseId, productId: rItem.productId, variantId: rItem.variantId || null,
              quantityDelta: baseQty, type: 'REFUND', referenceType: 'Refund', referenceId: refund._id,
              reason: `Refund ${refund.refundNumber}`, performedBy: userId, session, allowNegative: true,
            });
          }
          if (batched) {
            // Exact original batches from the sale's saved allocations; aggregate rises only by what really went back to a sellable batch.
            const r = await require('./batch-restore.service').restoreSaleItem({ businessId, saleItem, baseQty, session });
            if (r.restoredSellable > 0 && product?.trackInventory) {
              await applyStockChange({
                businessId, branchId: tgt.branchId, location: tgt.location, warehouseId: tgt.warehouseId, productId: rItem.productId, variantId: rItem.variantId || null,
                quantityDelta: r.restoredSellable, type: 'REFUND', referenceType: 'Refund', referenceId: refund._id,
                reason: `Refund ${refund.refundNumber}`, performedBy: userId, session,
              });
            }
            for (const bl of r.blocked) refund.stockReview.push({ code: 'BATCH_NOT_RESTORABLE', message: `${saleItem.nameSnapshot}: ${bl.quantity} unit(s) not restocked, ${bl.reason} (batch ${bl.batchNumber})`, batchId: bl.batchId, quantity: bl.quantity });
            if (r.unallocated > 0) refund.stockReview.push({ code: 'NO_BATCH_ALLOCATION', message: `${saleItem.nameSnapshot}: ${r.unallocated} unit(s) not restocked, the sale has no saved batch allocation for them. Verify physically.`, quantity: r.unallocated });
            if (r.blocked.length || r.unallocated > 0) await AuditLog.create([{ businessId, branchId: refund.branchId, userId, action: 'refund.stock_review', entityType: 'Refund', entityId: refund._id, newValue: { blocked: r.blocked, unallocated: r.unallocated } }], { session });
          }
        } else if (disposition === 'QUARANTINE') {
          // Not sellable: no BranchInventory change. Units are held in a quarantined return batch until inspected.
          await batchService.quarantineReturn({
            businessId, branchId: refund.branchId, userId, saleItem, quantity: rItem.quantity,
            refundNumber: refund.refundNumber, receiptNumber: sale.receiptNumber, session,
          });
        } else {
          await AuditLog.create([{ businessId, branchId: refund.branchId, userId, action: 'refund.dispose', entityType: 'Refund', entityId: refund._id, newValue: { productId: rItem.productId, quantity: rItem.quantity } }], { session });
        }
      }
      await sale.save({ session });

      // The money leaves a drawer/till that is open NOW: link the refund to that shift so its expected cash / M-Pesa drops.
      const CashShift = require('../models/CashShift');
      const openShift = (filter) => CashShift.findOne({ businessId, branchId: refund.branchId, status: 'OPEN', ...filter }).sort({ openedAt: -1 }).session(session);
      const shift = (await openShift({ cashierId: refund.requestedBy }))
        || (await openShift({ cashierId: userId }))
        || (await openShift({ cashierId: sale.cashierId }))
        || (await openShift({}));

      const [payment] = await Payment.create(
        [{ businessId, branchId: refund.branchId, saleId: sale._id, refundId: refund._id, customerId: refund.customerId, method: refund.paymentMethod, provider: 'manual', amount: refund.amount, status: 'REFUNDED', shiftId: shift?._id, initiatedBy: userId, completedAt: new Date() }],
        { session }
      );

      // If the original sale carried customer credit, reduce it - capped so
      // we never push a customer's balance negative from a refund alone.
      if (sale.balance > 0 && refund.customerId) {
        const customer = await Customer.findOne({ _id: refund.customerId, businessId }).session(session);
        if (customer && customer.outstandingBalance > 0) {
          const creditReversal = Math.min(refund.amount, customer.outstandingBalance);
          const newBalance = customer.outstandingBalance - creditReversal;
          await CustomerLedger.create(
            [{ businessId, customerId: customer._id, transactionType: 'REVERSAL', referenceType: 'Refund', referenceId: refund._id, debit: 0, credit: creditReversal, balance: newBalance, createdBy: userId, notes: `Refund ${refund.refundNumber}` }],
            { session }
          );
          await Customer.updateOne({ _id: customer._id }, { $inc: { outstandingBalance: -creditReversal } }, { session });
        }
      }

      refund.status = 'COMPLETED';
      await refund.save({ session });

      await AuditLog.create(
        [{ businessId, branchId: refund.branchId, userId, action: 'refund.complete', entityType: 'Refund', entityId: refund._id, newValue: { amount: refund.amount } }],
        { session }
      );

      result = { refund, payment, sale };
    });
  } finally {
    session.endSession();
  }

  const actor = await User.findById(userId).select('name');
  notificationService.notifyRefundCompleted(businessId, result.refund.branchId, result.refund, result.sale, actor)
    .catch((err) => console.error('notifyRefundCompleted failed', err));

  return { refund: result.refund, payment: result.payment };

}

async function listRefunds(businessId, { branchId, saleId, status, page, limit }) {
  const filter = { businessId };
  if (branchId) filter.branchId = branchId;
  if (saleId) filter.saleId = saleId;
  if (status) filter.status = status;

  const [items, total] = await Promise.all([
    Refund.find(filter).populate('requestedBy', 'name').populate('customerId', 'name').sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
    Refund.countDocuments(filter),
  ]);
  return { items, total, page, limit, pages: Math.ceil(total / limit) };
}

async function getRefund(businessId, id) {
  const refund = await Refund.findOne({ _id: id, businessId }).populate('requestedBy', 'name').populate('approvedBy', 'name').populate('customerId', 'name');
  if (!refund) throw ApiError.notFound('Refund not found');
  return refund;
}

module.exports = { requestRefund, approveRefund, rejectRefund, listRefunds, getRefund };