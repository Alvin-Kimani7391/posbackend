/** PHASE 11 - reports. Every number comes from finance.figures() / the same ledgers as the dashboard, so the dashboard, product report and P&L always agree. */
const WaterSale = require('../../models/WaterSale');
const WaterClosing = require('../../models/WaterClosing');
const ProductionBatch = require('../../models/ProductionBatch');
const FinishedLot = require('../../models/FinishedLot');
const WaterProduct = require('../../models/WaterProduct');
const WaterRefillSize = require('../../models/WaterRefillSize');
const User = require('../../models/User');
const { fromCents } = require('../../utils/money');
const { mlToLitres } = require('../../utils/waterUnits');
const { branchScope } = require('./tank.service');
const fin = require('./finance.service');
const waterRec = require('./reconciliation.service');
const materials = require('./materialReport.service');
const finished = require('./finishedGoods.service');
const production = require('./production.service');

const pctOf = (a, b) => (b ? Math.round(a / b * 1000) / 10 : null);
const win = (p) => ({ $gte: p.from, $lt: p.to });

async function salesReport(businessId, user, q) {
  const scope = branchScope(user, q.branchId); const p = await fin.ctxPeriod(businessId, q);
  const f = await fin.figures(businessId, scope, p.from, p.to); const base = { businessId, ...scope, soldAt: win(p) };
  const [cashier, method, customer, daily] = await Promise.all([
    WaterSale.aggregate([{ $match: base }, { $group: { _id: '$createdBy', sales: { $sum: 1 }, net: { $sum: { $subtract: ['$totalCents', '$returnsCents'] } } } }, { $sort: { net: -1 } }]),
    WaterSale.aggregate([{ $match: { ...base, status: 'COMPLETED' } }, { $unwind: '$payments' }, { $group: { _id: '$payments.method', cents: { $sum: '$payments.amountCents' } } }]),
    WaterSale.aggregate([{ $match: { ...base, customerId: { $ne: null } } }, { $group: { _id: { id: '$customerId', name: '$customerName' }, sales: { $sum: 1 }, net: { $sum: { $subtract: ['$totalCents', '$returnsCents'] } }, onCredit: { $sum: '$creditCents' } } }, { $sort: { net: -1 } }, { $limit: 50 }]),
    WaterSale.aggregate([{ $match: base }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$soldAt', timezone: p.timezone || 'UTC' } }, net: { $sum: { $subtract: ['$totalCents', '$returnsCents'] } }, sales: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
  ]);
  const names = new Map((await User.find({ _id: { $in: cashier.map((c) => c._id).filter(Boolean) } }, 'name').lean()).map((u) => [String(u._id), u.name]));
  const m = fin.money(f);
  return {
    period: { key: p.key, label: p.label, from: p.from, to: p.to },
    summary: { sales: m.salesCount, voided: m.voidedCount, grossSales: m.grossSales, discounts: m.discounts, returns: m.returns, netSales: m.netSales, refillRevenue: m.refill.revenue, bottledRevenue: m.bottled.revenue, refillLitres: m.refill.litres, salesOnCredit: m.salesOnCredit },
    byPaymentMethod: method.map((x) => ({ method: x._id, amount: fromCents(x.cents) })), cashFlowByMethod: m.cashFlow.byMethod,
    byCashier: cashier.map((x) => ({ userId: x._id, name: names.get(String(x._id)) || '', sales: x.sales, netSales: fromCents(x.net) })),
    byCustomer: customer.map((x) => ({ customerId: x._id.id, name: x._id.name, sales: x.sales, netSales: fromCents(x.net), onCredit: fromCents(x.onCredit) })),
    byDay: daily.map((d) => ({ date: d._id, sales: d.sales, netSales: fromCents(d.net) })),
  };
}

/** per bottled product: manufactured, sold, remaining, revenue, cost of goods sold, gross profit (voided sales net to zero) */
async function productProfitability(businessId, user, q) {
  const scope = branchScope(user, q.branchId); const p = await fin.ctxPeriod(businessId, q);
  const [sold, made, lots, products] = await Promise.all([
    WaterSale.aggregate([{ $match: { businessId, ...scope, soldAt: win(p) } }, { $unwind: '$lines' }, { $match: { 'lines.kind': 'BOTTLED' } },
      { $group: { _id: '$lines.productId', sold: { $sum: '$lines.quantity' }, returned: { $sum: '$lines.returnedUnits' }, revenue: { $sum: { $subtract: ['$lines.lineTotalCents', '$lines.returnedValueCents'] } }, cost: { $sum: { $subtract: ['$lines.costCents', '$lines.returnedCostCents'] } } } }]),
    ProductionBatch.aggregate([{ $match: { businessId, ...scope, status: 'COMPLETED', 'inspection.at': win(p) } }, { $group: { _id: '$productId', started: { $sum: '$consumption.startedUnits' }, accepted: { $sum: '$inspection.acceptedUnits' }, rejected: { $sum: '$inspection.rejectedUnits' }, cost: { $sum: '$result.productCostCents' }, batches: { $sum: 1 } } }]),
    FinishedLot.aggregate([{ $match: { businessId, ...scope } }, { $group: { _id: '$productId', qty: { $sum: '$qtyUnits' }, val: { $sum: '$valueCents' } } }]),
    WaterProduct.find({ businessId, ...scope }).sort({ volumeMl: 1, name: 1 }).lean(),
  ]);
  const by = (a) => new Map(a.map((x) => [String(x._id), x]));
  const S = by(sold); const M = by(made); const L = by(lots);
  const rows = products.map((pr) => {
    const s = S.get(String(pr._id)) || {}; const m = M.get(String(pr._id)) || {}; const l = L.get(String(pr._id)) || {}; const units = (s.sold || 0) - (s.returned || 0);
    return { product: { id: pr._id, name: pr.name, sku: pr.sku }, manufactured: { batches: m.batches || 0, started: m.started || 0, accepted: m.accepted || 0, rejected: m.rejected || 0, rejectRatePercent: pctOf(m.rejected || 0, m.started || 0), productionCost: fromCents(m.cost), avgUnitCost: m.accepted ? fromCents(Math.round(m.cost / m.accepted)) : null },
      sold: { units, avgSellingPrice: units ? fromCents(Math.round((s.revenue || 0) / units)) : null, revenue: fromCents(s.revenue), costOfGoodsSold: fromCents(s.cost), grossProfit: fromCents((s.revenue || 0) - (s.cost || 0)), marginPercent: pctOf((s.revenue || 0) - (s.cost || 0), s.revenue || 0) },
      remaining: { units: l.qty || 0, value: fromCents(l.val) }, listPrice: fromCents(pr.sellingPriceCents) };
  }).filter((r) => r.manufactured.batches || r.sold.units || r.remaining.units);
  const sum = (f) => rows.reduce((a, r) => a + f(r), 0);
  return { period: { key: p.key, label: p.label, from: p.from, to: p.to }, products: rows, totals: { revenue: Math.round(sum((r) => r.sold.revenue) * 100) / 100, costOfGoodsSold: Math.round(sum((r) => r.sold.costOfGoodsSold) * 100) / 100, grossProfit: Math.round(sum((r) => r.sold.grossProfit) * 100) / 100 } };
}
/** per refill size: litres, revenue, water + dispensing cost, profit. Only completed sales (a voided refill is not a sale). */
async function refillProfitability(businessId, user, q) {
  const scope = branchScope(user, q.branchId); const p = await fin.ctxPeriod(businessId, q);
  const [rows, sizes] = await Promise.all([
    WaterSale.aggregate([{ $match: { businessId, ...scope, status: 'COMPLETED', soldAt: win(p) } }, { $unwind: '$lines' }, { $match: { 'lines.kind': 'REFILL' } },
      { $group: { _id: { id: '$lines.refillSizeId', name: '$lines.name' }, containers: { $sum: '$lines.quantity' }, ml: { $sum: '$lines.waterMl' }, revenue: { $sum: '$lines.lineTotalCents' }, cost: { $sum: '$lines.costCents' } } }, { $sort: { revenue: -1 } }]),
    WaterRefillSize.find({ businessId, ...scope }).lean(),
  ]);
  const out = rows.map((r) => ({ refillSizeId: r._id.id || null, name: r._id.name, containers: r.containers, litres: mlToLitres(r.ml), revenue: fromCents(r.revenue), cost: fromCents(r.cost), grossProfit: fromCents(r.revenue - r.cost), marginPercent: pctOf(r.revenue - r.cost, r.revenue), profitPerLitre: r.ml ? Math.round((r.revenue - r.cost) / (r.ml / 1000)) / 100 : null }));
  void sizes; return { period: { key: p.key, label: p.label, from: p.from, to: p.to }, sizes: out, mostProfitable: out.length ? [...out].sort((a, b) => (b.profitPerLitre || 0) - (a.profitPerLitre || 0))[0].name : null };
}
/** one document for the owner: every section built from the same services as the individual reports */
async function masterReport(businessId, user, q) {
  const [pnl, sales, prods, refills, bal, water, mats, valuation] = await Promise.all([
    fin.profitAndLoss(businessId, user, q), salesReport(businessId, user, q), productProfitability(businessId, user, q), refillProfitability(businessId, user, q), fin.balances(businessId, user, q),
    waterRec.reconciliation(businessId, user, q), materials.reconciliation(businessId, user, q), finished.valuation(businessId, user, q),
  ]);
  const scope = branchScope(user, q.branchId); const p = await fin.ctxPeriod(businessId, q);
  const prodSum = await production.periodSummary(businessId, scope, p.from, p.to);
  const closings = await WaterClosing.find({ businessId, ...scope, from: { $gte: p.from, $lt: p.to } }).sort({ dayKey: 1 }).select('dayKey status variances').lean();
  const observations = [];
  if (pnl.grossMarginPercent !== null && pnl.grossMarginPercent < 20) observations.push(`Gross margin is only ${pnl.grossMarginPercent}%: check selling prices against product costs.`);
  if (pnl.operatingProfit < 0) observations.push('Operating expenses are higher than gross profit in this period.');
  if (pnl.voidWriteOffs > 0) observations.push(`KSh ${pnl.voidWriteOffs} of refill water was written off on voided sales.`);
  if (prodSum.rejectRatePercent > 2) observations.push(`Production reject rate is ${prodSum.rejectRatePercent}%.`);
  if (valuation.integrity && !valuation.integrity.ok) observations.push('Finished-goods ledger and stock lots do not agree: run the integrity check.');
  const openDays = closings.filter((c) => c.status !== 'CLOSED').length; if (openDays) observations.push(`${openDays} day(s) in this period were not closed.`);
  const variances = closings.reduce((a, c) => a + (c.variances || []).length, 0); if (variances) observations.push(`${variances} variance(s) were flagged at daily closing.`);
  return { period: pnl.period, executiveSummary: { netSales: pnl.netSales, grossProfit: pnl.grossProfit, operatingProfit: pnl.operatingProfit, netProfit: pnl.netProfit, netCash: pnl.cashFlow.netCash, grossMarginPercent: pnl.grossMarginPercent }, water, materials: mats, production: prodSum, finishedGoods: valuation, sales, refillProfitability: refills, productProfitability: prods, profitAndLoss: pnl, balances: bal, closings: closings.map((c) => ({ day: c.dayKey, status: c.status, variances: (c.variances || []).length })), observations };
}

const { toCsv } = require('../../utils/waterCsv');
const flatten = (o, pre = '', out = {}) => { for (const [k, v] of Object.entries(o)) { if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) flatten(v, `${pre}${k}.`, out); else out[`${pre}${k}`] = Array.isArray(v) ? JSON.stringify(v) : v; } return out; };
async function exportCsv(businessId, user, q) {
  let rows;
  if (q.report === 'sales') rows = (await salesReport(businessId, user, q)).byDay;
  else if (q.report === 'products') rows = (await productProfitability(businessId, user, q)).products.map((r) => flatten(r));
  else if (q.report === 'refills') rows = (await refillProfitability(businessId, user, q)).sizes;
  else if (q.report === 'pnl') { const x = await fin.profitAndLoss(businessId, user, q); delete x.compare; rows = [flatten(x)]; }
  else rows = [];
  return { filename: `water-${q.report}-${new Date().toISOString().slice(0, 10)}.csv`, csv: toCsv(rows) };
}
module.exports = { salesReport, productProfitability, refillProfitability, masterReport, exportCsv, toCsv };
