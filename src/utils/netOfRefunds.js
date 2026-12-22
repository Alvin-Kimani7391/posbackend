'use strict';
/**
 * Read-time netting for Sale aggregates: refunded units are removed from quantity, revenue, discount, tax,
 * cost (cost x kept quantity) and the sale's totals. Stored sales/receipts are never changed.
 * refundedQuantity is reset to 0 so pipelines that already subtract it do not subtract twice.
 */
const n = (v) => ({ $ifNull: [v, 0] });
const scale = (field, k) => ({ $round: [{ $multiply: [field, k] }, 0] });

const lineKeep = { $cond: [{ $gt: ['$$i.quantity', 0] }, { $divide: [{ $subtract: ['$$i.quantity', n('$$i.refundedQuantity')] }, '$$i.quantity'] }, 1] };

module.exports = function netOfRefundsStages() {
  return [
    { $addFields: { _refunded: { $sum: { $map: { input: n2('$items'), as: 'i', in: { $cond: [{ $gt: ['$$i.quantity', 0] }, { $round: [{ $multiply: [{ $divide: [n('$$i.total'), '$$i.quantity'] }, n('$$i.refundedQuantity')] }, 0] }, 0] } } } } } },
    { $addFields: { _k: { $cond: [{ $gt: ['$total', 0] }, { $max: [0, { $divide: [{ $subtract: ['$total', '$_refunded'] }, '$total'] }] }, 1] } } },
    { $addFields: {
      items: { $map: { input: n2('$items'), as: 'i', in: { $let: { vars: { k: lineKeep }, in: { $mergeObjects: ['$$i', {
        quantity: { $subtract: ['$$i.quantity', n('$$i.refundedQuantity')] },
        baseQuantity: { $multiply: ['$$i.baseQuantity', '$$k'] },
        total: scale('$$i.total', '$$k'),
        discount: scale('$$i.discount', '$$k'),
        taxAmount: scale('$$i.taxAmount', '$$k'),
        refundedQuantity: 0,
      }] } } } } },
      total: { $subtract: ['$total', '$_refunded'] },
      subtotal: scale('$subtotal', '$_k'),
      tax: scale('$tax', '$_k'),
      itemDiscount: scale('$itemDiscount', '$_k'),
      cartDiscount: scale('$cartDiscount', '$_k'),
      balance: { $max: [0, { $subtract: [n('$balance'), '$_refunded'] }] },
      amountPaid: { $max: [0, { $subtract: [n('$amountPaid'), { $max: [0, { $subtract: ['$_refunded', n('$balance')] }] }] }] },
    } },
    { $project: { _refunded: 0, _k: 0 } },
  ];
};

function n2(v) { return { $ifNull: [v, []] }; }
