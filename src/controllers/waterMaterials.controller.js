const catchAsync = require('../utils/catchAsync');
const { sendSuccess } = require('../utils/ApiResponse');
const mat = require('../services/water/material.service');
const pur = require('../services/water/materialPurchase.service');
const rep = require('../services/water/materialReport.service');

const h = (status, message, fn) => catchAsync(async (req, res) => sendSuccess(res, status, message, await fn(req)));
const b = (r) => r.businessId; const u = (r) => r.user;

module.exports = {
  listCategories: h(200, 'Material categories fetched', async (r) => ({ categories: await mat.listCategories(b(r), r.query) })),
  createCategory: h(201, 'Material category created', async (r) => ({ category: await mat.createCategory(b(r), u(r), r.body) })),
  updateCategory: h(200, 'Material category updated', async (r) => ({ category: await mat.updateCategory(b(r), u(r), r.params.id, r.body) })),

  listMaterials: h(200, 'Materials fetched', async (r) => mat.listMaterials(b(r), u(r), r.query)),
  createMaterial: h(201, 'Material created', async (r) => ({ material: await mat.createMaterial(b(r), u(r), r.body) })),
  getMaterial: h(200, 'Material fetched', async (r) => ({ material: await mat.getMaterial(b(r), u(r), r.params.id) })),
  updateMaterial: h(200, 'Material updated', async (r) => ({ material: await mat.updateMaterial(b(r), u(r), r.params.id, r.body) })),
  materialMovements: h(200, 'Material movements fetched', async (r) => mat.listMovements(b(r), u(r), { ...r.query, materialId: r.params.id })),
  allMovements: h(200, 'Material movements fetched', async (r) => mat.listMovements(b(r), u(r), r.query)),
  adjustMaterial: h(201, 'Material stock adjusted', async (r) => mat.adjust(b(r), u(r), r.params.id, r.body)),
  availability: h(200, 'Material availability checked', async (r) => mat.checkAvailability(b(r), u(r), r.body)),
  alerts: h(200, 'Material stock alerts fetched', async (r) => mat.alerts(b(r), u(r), r.query)),

  listPurchases: h(200, 'Material purchases fetched', async (r) => pur.list(b(r), u(r), r.query)),
  createPurchase: h(201, 'Material purchase created', async (r) => ({ purchase: await pur.create(b(r), u(r), r.body) })),
  getPurchase: h(200, 'Material purchase fetched', async (r) => ({ purchase: await pur.get(b(r), u(r), r.params.id) })),
  approvePurchase: h(200, 'Material purchase actioned', async (r) => ({ purchase: await pur.approve(b(r), u(r), r.params.id, r.body) })),
  cancelPurchase: h(200, 'Material purchase cancelled', async (r) => ({ purchase: await pur.cancel(b(r), u(r), r.params.id, r.body.reason) })),
  receivePurchase: h(201, 'Materials received', async (r) => ({ purchase: await pur.receive(b(r), u(r), r.params.id, r.body) })),
  reverseReceipt: h(200, 'Material receipt reversed', async (r) => ({ purchase: await pur.reverseReceipt(b(r), u(r), r.params.id, r.body.receiptNo, r.body.reason) })),
  payPurchase: h(201, 'Supplier payment recorded', async (r) => ({ purchase: await pur.pay(b(r), u(r), r.params.id, r.body) })),
  supplierBalances: h(200, 'Supplier balances fetched', async (r) => ({ balances: await pur.supplierBalances(b(r), u(r), r.query) })),

  reconciliationReport: h(200, 'Material reconciliation fetched', async (r) => ({ report: await rep.reconciliation(b(r), u(r), r.query) })),
  valuationReport: h(200, 'Material valuation fetched', async (r) => ({ report: await rep.valuation(b(r), u(r), r.query) })),
};
