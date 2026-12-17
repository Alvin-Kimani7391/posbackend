/** Water Business Settings + the first-run setup wizard. Everything here is configurable; nothing downstream hard-codes yield, loss or bottle sizes. */
const WaterSettings = require('../../models/WaterSettings');
const WaterTank = require('../../models/WaterTank');
const ApiError = require('../../utils/ApiError');
const withTx = require('../../utils/withTx');
const { audit } = require('./ledger.service');
const { settingsDto } = require('./dto');

async function getDoc(businessId, session) {
  let s = await WaterSettings.findOne({ businessId }).session(session || null);
  if (!s) {
    try {
      [s] = await WaterSettings.create([{ businessId }], { session });
    } catch (e) {
      if (e.code !== 11000) throw e; // two first requests raced: use the winner's document
      s = await WaterSettings.findOne({ businessId }).session(session || null);
    }
  }
  return s;
}
async function get(businessId) { return settingsDto(await getDoc(businessId)); }

/** Validates and merges `input` (already converted to ml / cents by the validator) into the document. Returns a before-snapshot. */
function applyInput(s, input) {
  const before = s.toObject();
  if (input.waterSource) s.waterSource = input.waterSource;
  if (input.deliveryLoss) {
    const d = { ...before.deliveryLoss, ...input.deliveryLoss };
    if (d.perDeliveryMl > 0 && d.allowanceMl > d.perDeliveryMl) throw ApiError.badRequest('The delivery-loss allowance cannot be larger than the delivery it applies to', 'INVALID_LOSS_ALLOWANCE');
    if (d.perDeliveryMl === 0 && d.allowanceMl > 0) throw ApiError.badRequest('Say how large a delivery the loss allowance applies to (e.g. 500 L per 6,000 L)', 'INVALID_LOSS_ALLOWANCE');
    s.deliveryLoss = d;
  }
  if (input.purification) {
    const p = { ...before.purification, ...input.purification };
    if (p.outputMl > p.inputMl) throw ApiError.badRequest('Purified output cannot be larger than the untreated water put in', 'INVALID_YIELD');
    s.purification = p;
  }
  if (input.tanks) s.tanks = { ...before.tanks, ...input.tanks };
  if (input.costing) s.costing = { ...before.costing, ...input.costing };
  if (input.qualityControl) s.qualityControl = { ...before.qualityControl, ...input.qualityControl };
  if (input.materials) s.materials = { ...(before.materials || {}), ...input.materials };
  if (input.bottleSizes) s.bottleSizes = input.bottleSizes; // the whole list is replaced (keys are validated unique)
  return before;
}

async function update(businessId, user, input) {
  const s = await getDoc(businessId);
  const before = applyInput(s, input);
  s.updatedBy = user._id;
  await s.save();
  await audit(businessId, user, 'water.settings.update', 'WaterSettings', s._id, input, { purification: before.purification, deliveryLoss: before.deliveryLoss, costing: before.costing });
  return settingsDto(s);
}

async function setupStatus(businessId) {
  const s = await getDoc(businessId);
  const counts = await WaterTank.aggregate([{ $match: { businessId: s.businessId, status: 'active' } }, { $group: { _id: '$kind', n: { $sum: 1 } } }]);
  const by = Object.fromEntries(counts.map((c) => [c._id, c.n]));
  const missing = [];
  if (!by.RAW) missing.push('RAW_TANK');
  if (!by.PURIFIED) missing.push('PURIFIED_TANK');
  return { completed: !!s.setup.completed, completedAt: s.setup.completedAt || null, tanks: { raw: by.RAW || 0, purified: by.PURIFIED || 0, holding: by.HOLDING || 0 }, missing };
}

/**
 * Setup wizard: settings + first tanks in ONE transaction (all or nothing). Runs once; afterwards use PUT /settings and the tank endpoints.
 * `createTank` is injected by tank.service to avoid a circular import.
 */
async function runSetup(businessId, user, input, createTankTx) {
  const hasRaw = input.tanks.some((t) => t.kind === 'RAW'); const hasClean = input.tanks.some((t) => t.kind === 'PURIFIED');
  if (!hasRaw || !hasClean) throw ApiError.badRequest('Set up at least one raw-water tank and one purified-water tank', 'SETUP_NEEDS_TANKS');

  await getDoc(businessId); // make sure the settings row exists BEFORE the transaction (a duplicate-key race inside one would abort it)
  const result = await withTx(async (session) => {
    const s = await getDoc(businessId, session);
    if (s.setup.completed) throw ApiError.conflict('Water setup has already been completed. Change settings or tanks from their own pages.', 'SETUP_ALREADY_COMPLETED');
    if (input.settings) applyInput(s, input.settings);
    const tanks = [];
    for (const t of input.tanks) tanks.push(await createTankTx(businessId, user, { ...t, branchId: t.branchId || input.branchId }, session));
    s.setup = { completed: true, completedAt: new Date(), completedBy: user._id };
    s.updatedBy = user._id;
    await s.save({ session });
    return { s, tanks };
  });
  await audit(businessId, user, 'water.setup.complete', 'WaterSettings', result.s._id, { tanks: result.tanks.length });
  return { settings: settingsDto(result.s), tanks: result.tanks };
}

module.exports = { getDoc, get, update, setupStatus, runSetup, applyInput };
