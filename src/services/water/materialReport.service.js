/**
 * Raw-material reports, built ONLY from the immutable MaterialMovement ledger:
 *   closing = opening + purchases received + returns received - production consumption - damages & wastage - other issues +/- adjustments
 * per material, plus a proof that each material's lifetime ledger equals its stock balance and value (cache check), and the stock valuation.
 */
const mongoose = require('mongoose');
const WaterMaterial = require('../../models/WaterMaterial');
const MaterialMovement = require('../../models/MaterialMovement');
const { getBusinessContext } = require('../../utils/businessContext');
const { fromCents } = require('../../utils/money');
const { mToQty, unitCost } = require('../../utils/waterMaterialUnits');
const { resolvePeriod } = require('./period');
const { branchScope } = require('./tank.service');

const BUCKET = {
  OPENING: 'openingAdded', PURCHASE_RECEIPT: 'purchases', PURCHASE_RECEIPT_REVERSAL: 'purchaseReversals', RETURN_IN: 'returnsReceived', SUPPLIER_RETURN: 'supplierReturns',
  PRODUCTION_CONSUMPTION: 'production', PRODUCTION_RETURN: 'productionReturns', DAMAGE: 'damagesWastage', EXPIRED: 'damagesWastage', OTHER_ISSUE: 'otherIssues',
  ADJUSTMENT_IN: 'adjustmentsIn', ADJUSTMENT_OUT: 'adjustmentsOut',
};
const BUCKETS = ['openingAdded', 'purchases', 'purchaseReversals', 'returnsReceived', 'supplierReturns', 'production', 'productionReturns', 'damagesWastage', 'otherIssues', 'adjustmentsIn', 'adjustmentsOut'];
const signed = (dir, v) => (dir === 'IN' ? v : -v);
const oid = (v) => new mongoose.Types.ObjectId(String(v));

async function reconciliation(businessId, user, q) {
  const ctx = await getBusinessContext(businessId);
  const period = resolvePeriod(q, ctx.timezone);
  const scope = { businessId: oid(businessId), ...branchScope(user, q.branchId) };
  const matFilter = { ...scope }; if (q.categoryId) matFilter.categoryId = oid(q.categoryId);
  const materials = await WaterMaterial.find(matFilter).populate('categoryId', 'name').sort({ name: 1 }).lean();
  const ids = materials.map((m) => m._id);
  const mvScope = { ...scope, materialId: { $in: ids } };

  const [before, inPeriod, lifetime] = await Promise.all([
    MaterialMovement.aggregate([{ $match: { ...mvScope, occurredAt: { $lt: period.from } } },
      { $group: { _id: '$materialId', qty: { $sum: { $cond: [{ $eq: ['$direction', 'IN'] }, '$quantityM', { $multiply: ['$quantityM', -1] }] } }, value: { $sum: { $cond: [{ $eq: ['$direction', 'IN'] }, '$valueCents', { $multiply: ['$valueCents', -1] }] } } } }]),
    MaterialMovement.aggregate([{ $match: { ...mvScope, occurredAt: { $gte: period.from, $lt: period.to } } },
      { $group: { _id: { m: '$materialId', t: '$type' }, qty: { $sum: '$quantityM' }, value: { $sum: '$valueCents' } } }]),
    MaterialMovement.aggregate([{ $match: mvScope },
      { $group: { _id: '$materialId', qty: { $sum: { $cond: [{ $eq: ['$direction', 'IN'] }, '$quantityM', { $multiply: ['$quantityM', -1] }] } }, value: { $sum: { $cond: [{ $eq: ['$direction', 'IN'] }, '$valueCents', { $multiply: ['$valueCents', -1] }] } } } }]),
  ]);
  const bMap = new Map(before.map((r) => [String(r._id), r])); const lMap = new Map(lifetime.map((r) => [String(r._id), r]));
  const pMap = new Map();
  for (const r of inPeriod) { const k = String(r._id.m); if (!pMap.has(k)) pMap.set(k, []); pMap.get(k).push(r); }

  const mismatches = []; const totals = { openingValue: 0, closingValue: 0, purchasesValue: 0, consumptionValue: 0, wastageValue: 0 };
  const rows = materials.map((m) => {
    const k = String(m._id);
    const b = bMap.get(k) || { qty: 0, value: 0 };
    const buckets = Object.fromEntries(BUCKETS.map((n) => [n, { qtyM: 0, valueCents: 0 }]));
    let netQ = 0; let netV = 0;
    for (const r of pMap.get(k) || []) {
      const bucket = BUCKET[r._id.t]; buckets[bucket].qtyM += r.qty; buckets[bucket].valueCents += r.value;
      const dir = ['OPENING', 'PURCHASE_RECEIPT', 'RETURN_IN', 'PRODUCTION_RETURN', 'ADJUSTMENT_IN'].includes(r._id.t) ? 'IN' : 'OUT';
      netQ += signed(dir, r.qty); netV += signed(dir, r.value);
    }
    const closingM = b.qty + netQ; const closingValue = b.value + netV;
    const life = lMap.get(k) || { qty: 0, value: 0 };
    const ok = life.qty === m.currentQtyM && life.value === m.valueCents;
    if (!ok) mismatches.push({ materialId: m._id, name: m.name, ledgerQty: mToQty(life.qty), stockQty: mToQty(m.currentQtyM), ledgerValue: fromCents(life.value), stockValue: fromCents(m.valueCents) });
    // purchases are net of reversed receipts
    const purchasesQtyM = buckets.purchases.qtyM - buckets.purchaseReversals.qtyM; const purchasesValue = buckets.purchases.valueCents - buckets.purchaseReversals.valueCents;
    totals.openingValue += b.value; totals.closingValue += closingValue; totals.purchasesValue += purchasesValue;
    totals.consumptionValue += buckets.production.valueCents - buckets.productionReturns.valueCents; totals.wastageValue += buckets.damagesWastage.valueCents;
    const f = (k2) => mToQty(buckets[k2].qtyM);
    return {
      materialId: m._id, name: m.name, sku: m.sku, category: m.categoryId && m.categoryId.name, branchId: m.branchId, stockUnit: m.stockUnit,
      opening: mToQty(b.qty), purchasesReceived: mToQty(purchasesQtyM), returnsReceived: f('returnsReceived') + f('productionReturns'), openingAdded: f('openingAdded'),
      productionConsumption: f('production'), damagesWastage: f('damagesWastage'), supplierReturns: f('supplierReturns'), otherIssues: f('otherIssues'),
      adjustmentsIn: f('adjustmentsIn'), adjustmentsOut: f('adjustmentsOut'),
      closing: mToQty(closingM), currentStock: mToQty(m.currentQtyM),
      openingValue: fromCents(b.value), purchasesValue: fromCents(purchasesValue), closingValue: fromCents(closingValue), averageCost: unitCost(m.valueCents, m.currentQtyM),
      ledgerMatchesStock: ok,
    };
  });
  return {
    period: { key: period.key, label: period.label, from: period.from, to: period.to, fromDate: period.fromDate, toDate: period.toDate, timezone: ctx.timezone },
    formula: 'closing = opening + purchases + returns received - production consumption - damages & wastage - supplier returns - other issues +/- adjustments',
    totals: Object.fromEntries(Object.entries(totals).map(([k2, v]) => [k2, fromCents(v)])), rows,
    integrity: { ok: mismatches.length === 0, checked: materials.length, mismatches },
  };
}

/** Stock valuation + purchases by supplier for a period (the "material purchase report" and "raw material valuation"). */
async function valuation(businessId, user, q) {
  const filter = { businessId, ...branchScope(user, q.branchId) };
  const mats = await WaterMaterial.find(filter).populate('categoryId', 'name').sort({ name: 1 }).lean();
  const items = mats.map((m) => ({ materialId: m._id, name: m.name, sku: m.sku, category: m.categoryId && m.categoryId.name, stockUnit: m.stockUnit, qty: mToQty(m.currentQtyM), averageCost: unitCost(m.valueCents, m.currentQtyM), value: fromCents(m.valueCents) }));
  const byCategory = {}; for (const i of items) byCategory[i.category || 'Uncategorised'] = Math.round(((byCategory[i.category || 'Uncategorised'] || 0) + i.value) * 100) / 100;
  return { items, byCategory, totalValue: Math.round(items.reduce((a, i) => a + i.value, 0) * 100) / 100 };
}

module.exports = { reconciliation, valuation };
