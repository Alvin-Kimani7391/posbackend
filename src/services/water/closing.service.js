/**
 * PHASE 11 - daily business closing. Five reconciliations are SNAPSHOTTED for one branch and one day: water, materials, production, sales, financial.
 * Differences are FLAGGED, never auto-corrected. A day cannot be closed while a tank reading or stock count is still open; other variances
 * need an approver who acknowledges them in writing. A closed day is immutable.
 */
const WaterClosing = require('../../models/WaterClosing');
const WaterTank = require('../../models/WaterTank');
const WaterReading = require('../../models/WaterReading');
const WaterExpense = require('../../models/WaterExpense');
const ProductionBatch = require('../../models/ProductionBatch');
const FinishedDoc = require('../../models/FinishedDoc');
const ApiError = require('../../utils/ApiError');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { getBusinessContext } = require('../../utils/businessContext');
const { fromCents } = require('../../utils/money');
const { mlToLitres } = require('../../utils/waterUnits');
const { resolvePeriod } = require('./period');
const { audit } = require('./ledger.service');
const { branchScope, paged, pageOut } = require('./tank.service');
const fin = require('./finance.service');
const waterRec = require('./reconciliation.service');
const materials = require('./materialReport.service');
const production = require('./production.service');

const dto = (c) => ({ id: c._id, branchId: c.branchId, day: c.dayKey, status: c.status, from: c.from, to: c.to, sections: c.sections, variances: c.variances, inputs: c.inputs, closedAt: c.closedAt, closedBy: c.closedBy, reviewNote: c.reviewNote || '', preparedBy: c.preparedBy });

async function prepare(businessId, user, input) {
  assertBranchAccess(user, input.branchId);
  const ctx = await getBusinessContext(businessId);
  const today = resolvePeriod({ period: 'today' }, ctx.timezone); const day = input.date || today.fromDate;
  const period = resolvePeriod({ period: 'custom', from: day, to: day }, ctx.timezone);
  const existing = await WaterClosing.findOne({ businessId, branchId: input.branchId, dayKey: day });
  if (existing && existing.status === 'CLOSED') throw ApiError.conflict(`${day} is already closed`, 'DAY_CLOSED');
  const scope = { branchId: existing ? existing.branchId : input.branchId };
  const scopeOid = branchScope(user, input.branchId);
  const q = { period: 'custom', from: day, to: day, branchId: input.branchId };
  const variances = []; const flag = (type, severity, message, extra) => variances.push({ type, severity, message, ...extra });

  // 1 water: system balance vs physical measurement of every active tank
  const tanks = await WaterTank.find({ businessId, ...scopeOid, status: 'active' }).sort({ kind: 1, name: 1 }).lean();
  const phys = new Map((input.tankReadings || []).map((r) => [String(r.tankId), r.litresMl]));
  const tankRows = tanks.map((t) => { const p = phys.get(String(t._id)); const v = p === undefined ? null : p - t.currentMl;
    if (v) flag('TANK_VARIANCE', 'warning', `${t.name}: physical ${mlToLitres(p)} L vs system ${mlToLitres(t.currentMl)} L (${v > 0 ? '+' : ''}${mlToLitres(v)} L)`, { tankId: t._id, litres: mlToLitres(v) });
    if (p === undefined) flag('TANK_NOT_MEASURED', 'info', `${t.name} was not measured today`, { tankId: t._id });
    return { tankId: t._id, name: t.name, kind: t.kind, systemLitres: mlToLitres(t.currentMl), heldLitres: mlToLitres(t.heldMl || 0), physicalLitres: p === undefined ? null : mlToLitres(p), varianceLitres: v === null ? null : mlToLitres(v) }; });
  const waterReport = await waterRec.reconciliation(businessId, user, q);
  const [openReadings, openCounts, inProgress, pendingExp] = await Promise.all([
    WaterReading.countDocuments({ businessId, ...scopeOid, status: 'OPEN' }), FinishedDoc.countDocuments({ businessId, ...scopeOid, kind: 'COUNT', status: 'OPEN' }),
    ProductionBatch.countDocuments({ businessId, ...scopeOid, status: { $in: ['DRAFT', 'APPROVED', 'IN_PROGRESS', 'INSPECTION'] } }), WaterExpense.countDocuments({ businessId, ...scopeOid, status: 'PENDING', incurredAt: { $gte: period.from, $lt: period.to } }),
  ]);
  if (openReadings) flag('OPEN_TANK_READINGS', 'blocking', `${openReadings} tank reading variance(s) are still open: resolve or dismiss them first`);
  if (openCounts) flag('OPEN_STOCK_COUNTS', 'blocking', `${openCounts} finished-goods count variance(s) are still open: resolve or dismiss them first`);
  if (inProgress) flag('PRODUCTION_OPEN', 'warning', `${inProgress} production batch(es) are not finished`);
  if (pendingExp) flag('EXPENSES_PENDING', 'warning', `${pendingExp} expense(s) for this day are awaiting approval`);

  // 2 materials, 3 production, 4 sales, 5 financial (same engines as the reports)
  const [mats, prod, f] = await Promise.all([materials.reconciliation(businessId, user, q), production.periodSummary(businessId, scopeOid, period.from, period.to), fin.figures(businessId, scopeOid, period.from, period.to)]);
  for (const x of (mats.materials || mats.rows || []).filter((m) => m && m.integrity === false)) flag('MATERIAL_LEDGER', 'warning', `${x.name || 'A material'}: stock does not match its ledger`, { materialId: x.id });
  const cash = f.cashFlow.byMethod; const expectedCash = cash.CASH.net; const expectedMpesa = cash.MPESA.net;
  const cashVar = input.cashCountedCents == null ? null : input.cashCountedCents - expectedCash; const mpesaVar = input.mpesaCountedCents == null ? null : input.mpesaCountedCents - expectedMpesa;
  if (cashVar) flag('CASH_VARIANCE', 'warning', `Cash counted KSh ${fromCents(input.cashCountedCents)} vs expected KSh ${fromCents(expectedCash)} (${cashVar > 0 ? '+' : ''}${fromCents(cashVar)})`, { amount: fromCents(cashVar) });
  if (mpesaVar) flag('MPESA_VARIANCE', 'warning', `M-Pesa statement KSh ${fromCents(input.mpesaCountedCents)} vs expected KSh ${fromCents(expectedMpesa)} (${mpesaVar > 0 ? '+' : ''}${fromCents(mpesaVar)})`, { amount: fromCents(mpesaVar) });
  const m = fin.money(f);
  const sections = {
    water: { tanks: tankRows, reconciliation: waterReport }, materials: mats,
    production: { ...prod, batchesOpen: inProgress },
    sales: { sales: m.salesCount, voided: m.voidedCount, refillLitres: m.refill.litres, refillRevenue: m.refill.revenue, bottledRevenue: m.bottled.revenue, netSales: m.netSales, onCredit: m.salesOnCredit, cashFlowByMethod: m.cashFlow.byMethod,
      cash: { expected: fromCents(expectedCash), counted: input.cashCountedCents == null ? null : fromCents(input.cashCountedCents), variance: cashVar === null ? null : fromCents(cashVar) }, mpesa: { expected: fromCents(expectedMpesa), counted: input.mpesaCountedCents == null ? null : fromCents(input.mpesaCountedCents), variance: mpesaVar === null ? null : fromCents(mpesaVar) } },
    financial: { netSales: m.netSales, costOfSales: m.costOfSales, grossProfit: m.grossProfit, operatingExpenses: m.operatingExpenses, operatingProfit: m.operatingProfit, netProfit: m.netProfit, netCash: m.cashFlow.netCash },
  };
  const doc = existing || new WaterClosing({ businessId, branchId: input.branchId, dayKey: day });
  Object.assign(doc, { from: period.from, to: period.to, status: 'OPEN', inputs: { cashCountedCents: input.cashCountedCents, mpesaCountedCents: input.mpesaCountedCents, tankReadings: (input.tankReadings || []).map((r) => ({ tankId: r.tankId, litres: mlToLitres(r.litresMl) })) }, sections, variances, preparedBy: user._id });
  doc.markModified('sections'); doc.markModified('inputs'); doc.markModified('variances');
  try { await doc.save(); } catch (e) { if (e.code === 11000) throw ApiError.conflict('This day is being prepared by someone else. Please try again.', 'CLOSING_BUSY'); throw e; }
  void scope; await audit(businessId, user, 'water.closing.prepare', 'WaterClosing', doc._id, { day, variances: variances.length }, null, doc.branchId);
  return dto(doc);
}
async function close(businessId, user, id, input) {
  const c = await WaterClosing.findOne({ _id: id, businessId }); if (!c) throw ApiError.notFound('Closing not found', 'CLOSING_NOT_FOUND');
  assertBranchAccess(user, c.branchId); if (c.status === 'CLOSED') throw ApiError.conflict('This day is already closed', 'DAY_CLOSED');
  const blocking = c.variances.filter((v) => v.severity === 'blocking'); if (blocking.length) throw ApiError.conflict(`Cannot close the day: ${blocking.map((b) => b.message).join('; ')}`, 'CLOSING_BLOCKED');
  const real = c.variances.filter((v) => v.severity === 'warning');
  if (real.length && !(input.acknowledgeVariances && input.reviewNote && input.reviewNote.length >= 10)) throw ApiError.conflict(`${real.length} variance(s) need a written review before the day can be closed`, 'VARIANCES_NEED_REVIEW');
  const u = await WaterClosing.findOneAndUpdate({ _id: c._id, status: 'OPEN' }, { $set: { status: 'CLOSED', closedAt: new Date(), closedBy: user._id, reviewNote: input.reviewNote } }, { new: true });
  if (!u) throw ApiError.conflict('This day was closed by someone else', 'DAY_CLOSED');
  await audit(businessId, user, 'water.closing.close', 'WaterClosing', u._id, { day: u.dayKey, variances: real.length, reviewNote: input.reviewNote }, null, u.branchId); return dto(u);
}
async function list(businessId, user, q) {
  const f = { businessId, ...branchScope(user, q.branchId) }; if (q.status) f.status = q.status; const { page, limit, skip } = paged(q);
  const [items, total] = await Promise.all([WaterClosing.find(f).sort({ dayKey: -1 }).skip(skip).limit(limit), WaterClosing.countDocuments(f)]);
  return pageOut(items.map(dto), total, page, limit);
}
async function get(businessId, user, id) { const c = await WaterClosing.findOne({ _id: id, businessId }); if (!c) throw ApiError.notFound('Closing not found', 'CLOSING_NOT_FOUND'); assertBranchAccess(user, c.branchId); return dto(c); }
module.exports = { prepare, close, list, get };
