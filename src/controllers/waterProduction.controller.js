const catchAsync = require('../utils/catchAsync');
const { sendSuccess } = require('../utils/ApiResponse');
const svc = require('../services/water/production.service');
const h = (status, message, fn) => catchAsync(async (req, res) => sendSuccess(res, status, message, await fn(req)));
const b = (r) => r.businessId; const u = (r) => r.user;
module.exports = {
  list: h(200, 'Production batches fetched', async (r) => svc.list(b(r), u(r), r.query)),
  create: h(201, 'Production batch created', async (r) => svc.create(b(r), u(r), r.body)),
  get: h(200, 'Production batch fetched', async (r) => ({ batch: await svc.get(b(r), u(r), r.params.id) })),
  approve: h(200, 'Production batch approved', async (r) => ({ batch: await svc.approve(b(r), u(r), r.params.id) })),
  start: h(200, 'Production started', async (r) => ({ batch: await svc.start(b(r), u(r), r.params.id) })),
  record: h(200, 'Actual consumption recorded', async (r) => ({ batch: await svc.record(b(r), u(r), r.params.id, r.body) })),
  inspect: h(200, 'Inspection recorded', async (r) => ({ batch: await svc.inspect(b(r), u(r), r.params.id, r.body) })),
  cancel: h(200, 'Production batch cancelled', async (r) => ({ batch: await svc.cancel(b(r), u(r), r.params.id, r.body.reason) })),
  reverse: h(200, 'Production batch reversed', async (r) => ({ batch: await svc.reverse(b(r), u(r), r.params.id, r.body.reason) })),
};
