const catchAsync = require('../utils/catchAsync');
const { sendSuccess } = require('../utils/ApiResponse');
const settings = require('../services/water/settings.service');
const tanks = require('../services/water/tank.service');
const receiving = require('../services/water/receiving.service');
const dashboard = require('../services/water/dashboard.service');
const purification = require('../services/water/purification.service');
const reconciliation = require('../services/water/reconciliation.service');
const lines = require('../services/water/purificationLine.service');
const quality = require('../services/water/purificationQuality.service');
const { resolvePeriod } = require('../services/water/period');
const { branchScope } = require('../services/water/tank.service');
const { getBusinessContext } = require('../utils/businessContext');

const yieldOf = async (r) => (await settings.getDoc(b(r))).purification;
const h = (status, message, fn) => catchAsync(async (req, res) => sendSuccess(res, status, message, await fn(req)));
const b = (r) => r.businessId; const u = (r) => r.user;

module.exports = {
  dashboard: h(200, 'Water dashboard fetched', async (r) => dashboard.dashboard(b(r), u(r), r.query)),

  setupStatus: h(200, 'Setup status fetched', async (r) => settings.setupStatus(b(r))),
  setup: h(201, 'Water setup completed', async (r) => tanks.setup(b(r), u(r), r.body)),
  getSettings: h(200, 'Water settings fetched', async (r) => ({ settings: await settings.get(b(r)) })),
  updateSettings: h(200, 'Water settings saved', async (r) => ({ settings: await settings.update(b(r), u(r), r.body) })),

  listTanks: h(200, 'Tanks fetched', async (r) => ({ tanks: await tanks.listTanks(b(r), u(r), r.query) })),
  createTank: h(201, 'Tank created', async (r) => ({ tank: await tanks.createTank(b(r), u(r), r.body) })),
  getTank: h(200, 'Tank fetched', async (r) => tanks.getTank(b(r), u(r), r.params.id)),
  updateTank: h(200, 'Tank updated', async (r) => ({ tank: await tanks.updateTank(b(r), u(r), r.params.id, r.body) })),
  tankMovements: h(200, 'Tank movements fetched', async (r) => tanks.listMovements(b(r), u(r), { ...r.query, tankId: r.params.id })),
  adjustTank: h(201, 'Tank adjusted', async (r) => tanks.adjust(b(r), u(r), r.params.id, r.body)),
  recordReading: h(201, 'Tank reading recorded', async (r) => ({ reading: await tanks.recordReading(b(r), u(r), r.params.id, r.body) })),

  movements: h(200, 'Water movements fetched', async (r) => tanks.listMovements(b(r), u(r), r.query)),
  transfer: h(201, 'Water transferred', async (r) => ({ transfer: await tanks.transfer(b(r), u(r), r.body) })),
  listTransfers: h(200, 'Transfers fetched', async (r) => tanks.listTransfers(b(r), u(r), r.query)),

  listReadings: h(200, 'Tank readings fetched', async (r) => tanks.listReadings(b(r), u(r), r.query)),
  resolveReading: h(200, 'Reading resolved', async (r) => tanks.resolveReading(b(r), u(r), r.params.id, r.body)),

  createReceipt: h(201, 'Water delivery recorded', async (r) => ({ receipt: await receiving.receive(b(r), u(r), r.body) })),
  listReceipts: h(200, 'Water deliveries fetched', async (r) => receiving.list(b(r), u(r), r.query)),
  getReceipt: h(200, 'Water delivery fetched', async (r) => ({ receipt: await receiving.get(b(r), u(r), r.params.id) })),
  reverseReceipt: h(200, 'Water delivery reversed', async (r) => ({ receipt: await receiving.reverse(b(r), u(r), r.params.id, r.body.reason) })),

  purificationPreview: h(200, 'Purification preview calculated', async (r) => ({ preview: await purification.preview(b(r), u(r), r.query) })),
  createPurification: h(201, 'Purification batch recorded', async (r) => ({ batch: await purification.create(b(r), u(r), r.body) })),
  listPurifications: h(200, 'Purification batches fetched', async (r) => purification.list(b(r), u(r), r.query)),
  getPurification: h(200, 'Purification batch fetched', async (r) => ({ batch: await purification.get(b(r), u(r), r.params.id) })),
  reversePurification: h(200, 'Purification batch reversed', async (r) => ({ batch: await purification.reverse(b(r), u(r), r.params.id, r.body.reason) })),

  qualityTest: h(201, 'Quality test recorded', async (r) => ({ batch: await quality.recordTest(b(r), u(r), r.params.id, r.body) })),
  releaseBatch: h(200, 'Batch released', async (r) => ({ batch: await quality.release(b(r), u(r), r.params.id, r.body.note) })),
  rejectBatch: h(200, 'Batch rejected', async (r) => ({ batch: await quality.reject(b(r), u(r), r.params.id, r.body.reason) })),

  listLines: h(200, 'Purification lines fetched', async (r) => ({ lines: await lines.list(b(r), u(r), r.query, await yieldOf(r)) })),
  createLine: h(201, 'Purification line created', async (r) => ({ line: await lines.create(b(r), u(r), r.body, await yieldOf(r)) })),
  updateLine: h(200, 'Purification line updated', async (r) => ({ line: await lines.update(b(r), u(r), r.params.id, r.body, await yieldOf(r)) })),
  lineEfficiencyReport: h(200, 'Purification line efficiency fetched', async (r) => {
    const ctx = await getBusinessContext(b(r));
    const period = resolvePeriod(r.query, ctx.timezone);
    return { period: { key: period.key, label: period.label, from: period.from, to: period.to, timezone: ctx.timezone }, lines: await lines.efficiency(b(r), branchScope(u(r), r.query.branchId), period.from, period.to) };
  }),

  reconciliationReport: h(200, 'Water reconciliation fetched', async (r) => ({ report: await reconciliation.reconciliation(b(r), u(r), r.query) })),
};
