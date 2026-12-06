/**
 * Costing engine (estimates). Unit Production Cost = Water + Packaging + Direct production cost (overheads), each grossed up by the expected wastage
 * where it applies to water / materials. Uses CURRENT prices: purified-water average cost (tanks of the branch) and material weighted-average cost
 * (falling back to the last purchase price for a material with no stock). Pure estimate: nothing here changes stock or history.
 */
const WaterTank = require('../../models/WaterTank');
const WaterMaterial = require('../../models/WaterMaterial');
const MaterialMovement = require('../../models/MaterialMovement');
const { fromCents } = require('../../utils/money');
const { mToQty } = require('../../utils/waterMaterialUnits');
const { mlToLitres } = require('../../utils/waterUnits');

const grossUp = (v, pct) => Math.ceil(v * (1 + (pct || 0) / 100) - 1e-9);

/** current purified-water price and availability for a branch */
async function waterPrice(businessId, branchId, override) {
  const tanks = await WaterTank.find({ businessId, branchId, kind: 'PURIFIED', status: 'active' }).select('currentMl heldMl valueCents').lean();
  const ml = tanks.reduce((a, t) => a + t.currentMl, 0); const value = tanks.reduce((a, t) => a + t.valueCents, 0);
  const availableMl = tanks.reduce((a, t) => a + t.currentMl - (t.heldMl || 0), 0);
  return { totalMl: ml, valueCents: value, availableMl, centsPerLitre: override != null ? override : (ml > 0 ? value / (ml / 1000) : null), overridden: override != null };
}
/** cents per stock unit (whole unit) for each material id: average cost, else the last purchase cost, else null */
async function materialPrices(businessId, ids) {
  const mats = await WaterMaterial.find({ _id: { $in: ids }, businessId }).lean();
  const out = new Map();
  for (const m of mats) {
    let centsPerUnit = m.currentQtyM > 0 ? m.valueCents / (m.currentQtyM / 1000) : null; let source = 'AVERAGE';
    if (centsPerUnit === null) {
      const last = await MaterialMovement.findOne({ businessId, materialId: m._id, type: 'PURCHASE_RECEIPT' }).sort({ occurredAt: -1, _id: -1 }).lean();
      if (last && last.quantityM > 0) { centsPerUnit = last.valueCents / (last.quantityM / 1000); source = 'LAST_PURCHASE'; } else source = 'NONE';
    }
    out.set(String(m._id), { m, centsPerUnit, source });
  }
  return out;
}

/** Cost + requirements of making `units` of a recipe. `waterOverrideCentsPerLitre` lets the owner test a price. */
async function estimate(businessId, product, recipe, units, ctx) {
  const water = ctx.water; const prices = ctx.prices;
  const w = recipe.wastagePercent || 0;
  const waterNeedMl = grossUp(recipe.waterPerUnitMl * units, w);
  const waterCents = water.centsPerLitre === null ? 0 : Math.round(waterNeedMl / 1000 * water.centsPerLitre);
  const warnings = [];
  if (water.centsPerLitre === null) warnings.push({ code: 'NO_WATER_COST', message: 'No purified water in stock to price from; water cost counted as 0. Enter a water price to test.' });
  const materials = []; let packagingCents = 0;
  for (const l of recipe.lines) {
    const pr = prices.get(String(l.materialId));
    const needM = grossUp(l.quantityM * units, w);
    const price = pr && pr.centsPerUnit !== null ? pr.centsPerUnit : null;
    const cost = price === null ? 0 : Math.round(needM / 1000 * price);
    if (price === null) warnings.push({ code: 'NO_MATERIAL_COST', message: `${l.name} has never been purchased, so its cost is counted as 0.` });
    packagingCents += cost;
    const have = pr ? pr.m.currentQtyM : 0;
    materials.push({
      materialId: l.materialId, name: l.name, sku: l.sku, stockUnit: l.stockUnit, perUnit: mToQty(l.quantityM), required: mToQty(needM), available: mToQty(have),
      shortfall: mToQty(Math.max(0, needM - have)), enough: have >= needM, unitCost: price === null ? null : Math.round(price) / 100, priceSource: pr ? pr.source : 'NONE', cost: fromCents(cost),
    });
  }
  const overheadCents = recipe.overheads.reduce((a, o) => a + o.amountCents, 0) * units;
  const totalCents = waterCents + packagingCents + overheadCents;
  const shortages = materials.filter((m) => !m.enough).map((m) => ({ type: 'MATERIAL', name: m.name, required: m.required, available: m.available, shortfall: m.shortfall,
    message: `Need ${m.required} ${m.stockUnit} of ${m.name} but only ${m.available} in stock (short by ${m.shortfall}).` }));
  const waterShort = Math.max(0, waterNeedMl - water.availableMl);
  if (waterShort > 0) shortages.unshift({ type: 'WATER', name: 'Purified water', required: mlToLitres(waterNeedMl), available: mlToLitres(water.availableMl), shortfall: mlToLitres(waterShort),
    message: `Need ${mlToLitres(waterNeedMl)} L of released purified water but only ${mlToLitres(water.availableMl)} L available (short by ${mlToLitres(waterShort)} L).` });
  const unit = units > 0 ? totalCents / units : 0;
  const price = product.sellingPriceCents || 0;
  return {
    units, canProduce: shortages.length === 0, shortages, warnings,
    requirements: { waterLitres: mlToLitres(waterNeedMl), waterAvailableLitres: mlToLitres(water.availableMl), materials },
    cost: {
      water: fromCents(waterCents), packaging: fromCents(packagingCents), directProduction: fromCents(overheadCents), total: fromCents(totalCents),
      perUnit: Math.round(unit) / 100, waterPerUnit: Math.round(waterCents / units) / 100, packagingPerUnit: Math.round(packagingCents / units) / 100, directPerUnit: Math.round(overheadCents / units) / 100,
    },
    margin: price > 0 ? { sellingPrice: fromCents(price), profitPerUnit: Math.round(price - unit) / 100, marginPercent: Math.round((price - unit) / price * 1000) / 10, belowCost: unit > price } : null,
    standardCost: product.standardCostCents ? { perUnit: fromCents(product.standardCostCents), varianceVsEstimatePerUnit: Math.round(unit - product.standardCostCents) / 100 } : null,
  };
}
async function context(businessId, branchId, recipes, waterOverrideCentsPerLitre) {
  const ids = [...new Set(recipes.flatMap((r) => r.lines.map((l) => String(l.materialId))))];
  return { water: await waterPrice(businessId, branchId, waterOverrideCentsPerLitre), prices: await materialPrices(businessId, ids) };
}
module.exports = { estimate, context, waterPrice, materialPrices, grossUp };
