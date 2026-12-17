const catchAsync = require('../utils/catchAsync');
const { sendSuccess } = require('../utils/ApiResponse');
const svc = require('../services/water/finishedGoods.service');
const h = (status, message, fn) => catchAsync(async (req, res) => sendSuccess(res, status, message, await fn(req)));
const b = (r) => r.businessId; const u = (r) => r.user;
module.exports = {
  stock: h(200, 'Finished stock fetched', async (r) => svc.stock(b(r), u(r), r.query)),
  stockDetail: h(200, 'Product stock fetched', async (r) => svc.stockDetail(b(r), u(r), r.params.productId)),
  availability: h(200, 'Availability checked', async (r) => ({ availability: await svc.availability(b(r), u(r), r.query) })),
  movements: h(200, 'Stock movements fetched', async (r) => svc.listMovements(b(r), u(r), r.query)),
  listDocs: h(200, 'Documents fetched', async (r) => svc.listDocs(b(r), u(r), r.query)),
  getDoc: h(200, 'Document fetched', async (r) => ({ doc: await svc.getDoc(b(r), u(r), r.params.id) })),
  receive: h(201, 'Units moved into stock', async (r) => ({ doc: await svc.receiveFromBatch(b(r), u(r), r.body) })),
  transfer: h(201, 'Stock transferred', async (r) => ({ doc: await svc.transfer(b(r), u(r), r.body) })),
  adjust: h(201, 'Stock adjusted', async (r) => ({ doc: await svc.adjust(b(r), u(r), r.body) })),
  count: h(201, 'Stock count recorded', async (r) => ({ doc: await svc.recordCount(b(r), u(r), r.body) })),
  resolveCount: h(200, 'Stock count resolved', async (r) => ({ doc: await svc.resolveCount(b(r), u(r), r.params.id, r.body) })),
  reverse: h(200, 'Document reversed', async (r) => ({ doc: await svc.reverseDoc(b(r), u(r), r.params.id, r.body.reason) })),
  trace: h(200, 'Batch trace fetched', async (r) => ({ trace: await svc.trace(b(r), u(r), r.params.batchId) })),
  valuation: h(200, 'Finished stock valuation fetched', async (r) => ({ report: await svc.valuation(b(r), u(r), r.query) })),
};
