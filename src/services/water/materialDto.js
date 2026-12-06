const { fromCents } = require('../../utils/money');
const { mToQty, unitCost } = require('../../utils/waterMaterialUnits');
const idOf = (v) => (v && v._id ? v._id : v) || null;
const nameOf = (v) => (v && typeof v === 'object' && v.name ? v.name : undefined);

function stockState(m) {
  if ((m.currentQtyM || 0) <= 0) return 'OUT_OF_STOCK';
  if (m.minQtyM > 0 && m.currentQtyM <= m.minQtyM) return 'LOW';
  return 'OK';
}
function reorderStatus(m) {
  const s = stockState(m);
  if (s === 'OK') return 'NONE';
  return 'REORDER';
}
function categoryDto(c) { return { id: c._id, key: c.key, name: c.name, examples: c.examples || '', status: c.status }; }
function materialDto(m) {
  const state = stockState(m);
  const suggested = state === 'OK' ? 0 : Math.max(m.reorderQtyM || 0, (m.minQtyM || 0) * 2 - (m.currentQtyM || 0), 0);
  return {
    id: m._id, branchId: idOf(m.branchId), name: m.name, sku: m.sku, categoryId: idOf(m.categoryId), categoryName: nameOf(m.categoryId),
    stockUnit: m.stockUnit, purchaseUnit: m.purchaseUnit, conversionFactor: mToQty(m.conversionM),
    currentQty: mToQty(m.currentQtyM), minQty: mToQty(m.minQtyM), reorderQty: mToQty(m.reorderQtyM),
    stockValue: fromCents(m.valueCents), averageCost: unitCost(m.valueCents, m.currentQtyM),
    stockState: state, reorderStatus: reorderStatus(m), suggestedOrderQty: mToQty(suggested),
    preferredSupplierId: idOf(m.preferredSupplierId), preferredSupplierName: nameOf(m.preferredSupplierId), notes: m.notes || '',
    status: m.status, createdAt: m.createdAt, updatedAt: m.updatedAt,
  };
}
function materialMovementDto(x) {
  return {
    id: x._id, materialId: idOf(x.materialId), materialName: nameOf(x.materialId), sku: x.materialId && x.materialId.sku, branchId: idOf(x.branchId),
    type: x.type, direction: x.direction, quantity: mToQty(x.quantityM), balanceBefore: mToQty(x.balanceBeforeM), balanceAfter: mToQty(x.balanceAfterM),
    value: fromCents(x.valueCents), balanceValueAfter: fromCents(x.valueAfterCents),
    source: { type: x.sourceType, id: x.sourceId, ref: x.sourceRef || null }, reverses: x.reverses || null, reason: x.reason || '',
    occurredAt: x.occurredAt, by: idOf(x.createdBy), byName: nameOf(x.createdBy),
  };
}
function purchaseDto(p) {
  const received = (p.lines || []).reduce((a, l) => a + (l.receivedPurchaseQtyM || 0), 0);
  const ordered = (p.lines || []).reduce((a, l) => a + l.orderedPurchaseQtyM, 0);
  return {
    id: p._id, purchaseNo: p.purchaseNo, branchId: idOf(p.branchId), status: p.status,
    supplierId: p.supplierId || null, supplierName: p.supplierName, invoiceNo: p.invoiceNo || '', orderedAt: p.orderedAt, expectedAt: p.expectedAt || null,
    lines: (p.lines || []).map((l) => ({
      id: l._id, materialId: l.materialId, name: l.name, sku: l.sku, purchaseUnit: l.purchaseUnit, stockUnit: l.stockUnit, conversionFactor: mToQty(l.conversionM),
      orderedQty: mToQty(l.orderedPurchaseQtyM), receivedQty: mToQty(l.receivedPurchaseQtyM || 0), outstandingQty: mToQty(l.orderedPurchaseQtyM - (l.receivedPurchaseQtyM || 0)),
      orderedStockQty: mToQty(Math.round(l.orderedPurchaseQtyM * l.conversionM / 1000)), receivedStockQty: mToQty(Math.round((l.receivedPurchaseQtyM || 0) * l.conversionM / 1000)),
      unitCost: fromCents(l.unitCostCents), lineTotal: fromCents(l.lineCents), receivedValue: fromCents(l.receivedValueCents || 0),
    })),
    subtotal: fromCents(p.subtotalCents), transport: fromCents(p.transportCents), otherCharges: fromCents(p.otherChargesCents), total: fromCents(p.totalCents),
    paid: fromCents(p.paidCents), outstanding: fromCents(p.totalCents - p.paidCents),
    receivedPercent: ordered > 0 ? Math.round(received / ordered * 1000) / 10 : 0,
    approval: p.approval ? { required: !!p.approval.required, by: p.approval.by || null, at: p.approval.at || null, note: p.approval.note || '', rejectedReason: p.approval.rejectedReason || '' } : null,
    receipts: (p.receipts || []).map((r) => ({
      receiptNo: r.receiptNo, receivedAt: r.receivedAt, deliveryNote: r.deliveryNote || '', notes: r.notes || '', status: r.status, charges: fromCents(r.chargesCents || 0),
      lines: r.lines.map((l) => ({ lineId: l.lineId, materialId: l.materialId, qty: mToQty(l.purchaseQtyM), stockQty: mToQty(l.stockQtyM), value: fromCents(l.valueCents), charge: fromCents(l.chargeCents || 0) })),
      reversal: r.reversal ? { at: r.reversal.at, reason: r.reversal.reason } : null,
    })),
    payments: (p.payments || []).map((x) => ({ paymentNo: x.paymentNo, amount: fromCents(x.amountCents), method: x.method, reference: x.reference || '', paidAt: x.paidAt })),
    notes: p.notes || '', cancel: p.cancel ? { at: p.cancel.at, reason: p.cancel.reason } : null, createdBy: idOf(p.createdBy), createdByName: nameOf(p.createdBy), createdAt: p.createdAt,
  };
}
module.exports = { stockState, categoryDto, materialDto, materialMovementDto, purchaseDto };
