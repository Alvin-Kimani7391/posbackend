/**
 * PHASE 10 - financial engine. ONE set of queries feeds the dashboard, the product reports, the master report and the daily closing, so they always reconcile.
 * Basis: sales are recognised on the SALE date (returns and voids reduce the sale they belong to). Cost of sales is the ledger-cost snapshot stored on each sale.
 *  Net Sales = Gross - Discounts - Returns ; Gross Profit = Net Sales - Cost of Sales ; Operating Profit = Gross Profit - Operating Expenses.
 *  Finance costs and depreciation are shown below operating profit. Purchases of water / materials are inventory (not expenses) until used or sold.
 */
const mongoose = require('mongoose');
const WaterSale = require('../../models/WaterSale');
const WaterExpense = require('../../models/WaterExpense');
const WaterCustomer = require('../../models/WaterCustomer');
const WaterCustomerPayment = require('../../models/WaterCustomerPayment');
const WaterReceipt = require('../../models/WaterReceipt');
const MaterialPurchase = require('../../models/MaterialPurchase');
const { getBusinessContext } = require('../../utils/businessContext');
const { fromCents } = require('../../utils/money');
const { mlToLitres } = require('../../utils/waterUnits');
const { resolvePeriod, previousPeriod } = require('./period');
const { branchScope } = require('./tank.service');
const { supplierBalances } = require('./materialPurchase.service');
const WaterReceiptPayment = require('../../models/WaterReceiptPayment');
const { owingBySupplier } = require('./receiptPayment.service');

const sumLines = (f) => ({ $sum: { $sum: f } });
const lineSum = (field, kind) => ({ $sum: { $map: { input: { $filter: { input: '$lines', as: 'l', cond: { $eq: ['$$l.kind', kind] } } }, as: 'l', in: `$$l.${field}` } } });

/** every figure for a window [from, to). `scope` is {branchId?} already access-checked */
async function figures(businessId, scope, from, to) {
  const win = { $gte: from, $lt: to };
  const [s, exp, memo, cashIn, custPay, refunds, rec, mat] = await Promise.all([
    WaterSale.aggregate([{ $match: { businessId, ...scope, soldAt: win } }, { $group: {
      _id: null, count: { $sum: 1 }, voided: { $sum: { $cond: [{ $eq: ['$status', 'VOIDED'] }, 1, 0] } }, gross: { $sum: '$grossCents' }, discount: { $sum: '$discountCents' }, returns: { $sum: '$returnsCents' },
      refillGross: { $sum: '$refillRevenueCents' }, bottledGross: { $sum: '$bottledRevenueCents' }, bottledReturned: sumLines('$lines.returnedValueCents'),
      refillVoided: { $sum: { $cond: [{ $eq: ['$status', 'VOIDED'] }, '$refillRevenueCents', 0] } },
      refillCost: { $sum: '$refillCostCents' }, bottledCost: { $sum: '$bottledCostCents' }, bottledReturnedCost: sumLines('$lines.returnedCostCents'),
      refillCostRestored: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'VOIDED'] }, { $eq: ['$voided.waterRestored', true] }] }, '$refillCostCents', 0] } },
      writeOff: { $sum: '$writeOffCostCents' }, refillMl: { $sum: { $cond: [{ $eq: ['$status', 'COMPLETED'] }, '$refillLitresMl', 0] } }, credit: { $sum: '$creditCents' },
    } }]),
    WaterExpense.aggregate([{ $match: { businessId, ...scope, status: 'APPROVED', treatment: 'OPERATING', incurredAt: win } }, { $group: { _id: '$category', cents: { $sum: '$amountCents' }, n: { $sum: 1 } } }]),
    WaterExpense.aggregate([{ $match: { businessId, ...scope, status: 'APPROVED', treatment: { $ne: 'OPERATING' }, incurredAt: win } }, { $group: { _id: '$treatment', cents: { $sum: '$amountCents' } } }]),
    WaterSale.aggregate([{ $match: { businessId, ...scope, soldAt: win } }, { $unwind: '$payments' }, { $match: { 'payments.method': { $ne: 'CREDIT' } } }, { $group: { _id: '$payments.method', cents: { $sum: '$payments.amountCents' } } }]),
    WaterCustomerPayment.aggregate([{ $match: { businessId, ...scope, paidAt: win } }, { $group: { _id: '$method', cents: { $sum: '$amountCents' } } }]),
    WaterSale.aggregate([{ $match: { businessId, ...scope, $or: [{ 'returns.at': win }, { 'voided.at': win }] } }, { $project: { payments: 1, status: 1, voided: 1, returns: 1, totalCents: 1, creditCents: 1, paidCents: 1 } }]),
    WaterReceiptPayment.aggregate([{ $match: { businessId, ...scope, paidAt: win } }, { $group: { _id: '$method', cents: { $sum: '$amountCents' } } }]),
    MaterialPurchase.aggregate([{ $match: { businessId, ...scope } }, { $unwind: '$payments' }, { $match: { 'payments.paidAt': win } }, { $group: { _id: '$payments.method', cents: { $sum: '$payments.amountCents' } } }]),
  ]);
  const x = s[0] || {}; const n = (v) => v || 0;
  const refillNet = n(x.refillGross) - n(x.refillVoided); const bottledNet = n(x.bottledGross) - n(x.bottledReturned);
  const refillCost = n(x.refillCost) - n(x.refillCostRestored); const bottledCost = n(x.bottledCost) - n(x.bottledReturnedCost);
  const netSales = n(x.gross) - n(x.discount) - n(x.returns); const cogs = refillCost + bottledCost; const gross = netSales - cogs;
  const opexRows = exp.filter((r) => !['FINANCE_COST', 'DEPRECIATION'].includes(r._id)); const opex = opexRows.reduce((a, r) => a + r.cents, 0);
  const fin = (exp.find((r) => r._id === 'FINANCE_COST') || {}).cents || 0; const dep = (exp.find((r) => r._id === 'DEPRECIATION') || {}).cents || 0;
  const memoOf = (k) => (memo.find((r) => r._id === k) || {}).cents || 0;
  // refunds paid out in the window: a void refunds everything paid; a return refunds by its method (credit notes are not cash)
  const refundBy = {}; const add = (m, c) => { refundBy[m] = (refundBy[m] || 0) + c; };
  for (const r of refunds) {
    const cashRet = (r.returns || []).filter((t) => ['CASH', 'MPESA', 'BANK'].includes(t.refundMethod));
    for (const t of cashRet) if (t.at >= from && t.at < to) add(t.refundMethod, t.valueCents);
    if (r.status === 'VOIDED' && r.voided && r.voided.at >= from && r.voided.at < to && r.voided.refundMethod !== 'CREDIT_NOTE') {
      // a void refunds what is still held: money paid minus cash already refunded through earlier returns
      const earlier = cashRet.reduce((a, t) => a + t.valueCents, 0); const m = ['CASH', 'MPESA', 'BANK'].includes(r.voided.refundMethod) ? r.voided.refundMethod : 'CASH';
      add(m, Math.max(0, r.paidCents - earlier));
    }
  }
  const by = (rows) => Object.fromEntries(rows.map((r) => [r._id, r.cents]));
  const inSales = by(cashIn); const inCust = by(custPay); const methods = ['CASH', 'MPESA', 'BANK'];
  const paidExp = await WaterExpense.aggregate([{ $match: { businessId, ...scope, status: 'APPROVED', paymentMethod: { $ne: 'UNPAID' }, incurredAt: win } }, { $group: { _id: '$paymentMethod', cents: { $sum: '$amountCents' } } }]);
  const outExp = by(paidExp); const outMat = by(mat); const outWater = by(rec);
  const cash = {}; for (const m of methods) cash[m] = { salesReceived: n(inSales[m]), customerPayments: n(inCust[m]), refunds: n(refundBy[m]), expensesPaid: n(outExp[m]), supplierPayments: n(outMat[m]), waterSupplierPayments: n(outWater[m]), net: n(inSales[m]) + n(inCust[m]) - n(refundBy[m]) - n(outExp[m]) - n(outMat[m]) - n(outWater[m]) };
  const waterPurchases = methods.reduce((a, m) => a + cash[m].waterSupplierPayments, 0); const cashNet = methods.reduce((a, m) => a + cash[m].net, 0);
  return {
    salesCount: n(x.count), voidedCount: n(x.voided), grossSales: n(x.gross), discounts: n(x.discount), returns: n(x.returns), netSales,
    refill: { revenue: refillNet, cost: refillCost, grossProfit: refillNet - refillCost, litres: n(x.refillMl) }, bottled: { revenue: bottledNet, cost: bottledCost, grossProfit: bottledNet - bottledCost },
    costOfSales: cogs, voidWriteOffs: n(x.writeOff), grossProfit: gross, operatingExpenses: opex, operatingExpenseRows: opexRows.map((r) => ({ category: r._id, amount: r.cents, count: r.n })).sort((a, b) => b.amount - a.amount),
    operatingProfit: gross - opex, financeCosts: fin, depreciation: dep, netProfit: gross - opex - fin - dep,
    notExpenses: { allocatedToBatchCosts: memoOf('ALLOCATED_TO_BATCH'), capitalPurchases: memoOf('CAPITAL'), ownerDrawings: memoOf('OWNER_DRAWING'), loanPrincipal: memoOf('LOAN_PRINCIPAL') },
    salesOnCredit: n(x.credit), cashFlow: { byMethod: cash, waterPurchasesPaid: waterPurchases, netCash: cashNet },
  };
}
const money = (f) => { const o = (v) => fromCents(v); return {
  salesCount: f.salesCount, voidedCount: f.voidedCount, grossSales: o(f.grossSales), discounts: o(f.discounts), returns: o(f.returns), netSales: o(f.netSales),
  refill: { revenue: o(f.refill.revenue), cost: o(f.refill.cost), grossProfit: o(f.refill.grossProfit), litres: mlToLitres(f.refill.litres), marginPercent: f.refill.revenue ? Math.round(f.refill.grossProfit / f.refill.revenue * 1000) / 10 : null },
  bottled: { revenue: o(f.bottled.revenue), cost: o(f.bottled.cost), grossProfit: o(f.bottled.grossProfit), marginPercent: f.bottled.revenue ? Math.round(f.bottled.grossProfit / f.bottled.revenue * 1000) / 10 : null },
  costOfSales: o(f.costOfSales), voidWriteOffs: o(f.voidWriteOffs), grossProfit: o(f.grossProfit), grossMarginPercent: f.netSales ? Math.round(f.grossProfit / f.netSales * 1000) / 10 : null,
  operatingExpenses: o(f.operatingExpenses), operatingExpenseRows: f.operatingExpenseRows.map((r) => ({ ...r, amount: o(r.amount) })), operatingProfit: o(f.operatingProfit),
  financeCosts: o(f.financeCosts), depreciation: o(f.depreciation), netProfit: o(f.netProfit),
  notExpenses: Object.fromEntries(Object.entries(f.notExpenses).map(([k, v]) => [k, o(v)])), salesOnCredit: o(f.salesOnCredit),
  cashFlow: { byMethod: Object.fromEntries(Object.entries(f.cashFlow.byMethod).map(([m, r]) => [m, Object.fromEntries(Object.entries(r).map(([k, v]) => [k, o(v)]))])), waterPurchasesPaid: o(f.cashFlow.waterPurchasesPaid), netCash: o(f.cashFlow.netCash) },
}; };
async function ctxPeriod(businessId, q) { const ctx = await getBusinessContext(businessId); return resolvePeriod(q, ctx.timezone); }

async function profitAndLoss(businessId, user, q) {
  const scope = branchScope(user, q.branchId); const period = await ctxPeriod(businessId, q);
  const cur = await figures(businessId, scope, period.from, period.to);
  const out = { period: { key: period.key, label: period.label, from: period.from, to: period.to }, basis: 'Sales recognised on the sale date; cost of sales from the ledger-cost snapshot of each sale', ...money(cur) };
  if (q.compare) { const p = previousPeriod(period); const prev = await figures(businessId, scope, p.from, p.to); out.compare = { period: { from: p.from, to: p.to }, ...money(prev), change: { netSales: fromCents(cur.netSales - prev.netSales), grossProfit: fromCents(cur.grossProfit - prev.grossProfit), operatingProfit: fromCents(cur.operatingProfit - prev.operatingProfit), netProfit: fromCents(cur.netProfit - prev.netProfit) } }; }
  return out;
}
/** balances as at now: customers owe us, we owe suppliers */
async function balances(businessId, user, q) {
  const scope = branchScope(user, q.branchId);
  const [cust, owing] = await Promise.all([
    WaterCustomer.aggregate([{ $match: { businessId, ...scope } }, { $group: { _id: null, owed: { $sum: { $cond: [{ $gt: ['$balanceCents', 0] }, '$balanceCents', 0] } }, prepaid: { $sum: { $cond: [{ $lt: ['$balanceCents', 0] }, { $multiply: ['$balanceCents', -1] }, 0] } } } }]),
    WaterCustomer.find({ businessId, ...scope, balanceCents: { $gt: 0 } }).sort({ balanceCents: -1 }).limit(50).lean(),
  ]);
  const [suppliers, waterSuppliers] = await Promise.all([supplierBalances(businessId, user, { branchId: q.branchId }), owingBySupplier(businessId, scope)]);
  return {
    receivables: { total: fromCents((cust[0] || {}).owed), customerCreditHeld: fromCents((cust[0] || {}).prepaid), customers: owing.map((c) => ({ id: c._id, name: c.name, balance: fromCents(c.balanceCents), creditLimit: fromCents(c.creditLimitCents) })) },
    payables: { materialSuppliers: suppliers, waterSuppliers, total: Math.round((suppliers.reduce((a, s) => a + s.outstanding, 0) + waterSuppliers.reduce((a, s) => a + s.outstanding, 0)) * 100) / 100, note: 'Water deliveries are owed until a supplier payment is recorded against them (see scripts/water-backfill-receipt-payments.js for deliveries paid before this was tracked).' },
  };
}
module.exports = { figures, money, profitAndLoss, balances, ctxPeriod };
