/** Stage 6 base fixtures (from Stage 5): refunds, cancellations, stocktakes, supplier returns, reconciliation. REAL MongoDB replica set (TEST_MONGO_URI). No mocks. */
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://x/x';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'x'; process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'x';
const mongoose = require('mongoose');
const Batch = require('../src/models/Batch');
const BranchInventory = require('../src/models/BranchInventory');
const Product = require('../src/models/Product');
const Sale = require('../src/models/Sale');
const Refund = require('../src/models/Refund');
const Stocktake = require('../src/models/Stocktake');
const batchService = require('../src/services/batch.service');
const inventoryService = require('../src/services/inventory.service');
const refundSvc = require('../src/services/refund.service');
const saleSvc = require('../src/services/sale.service');
const stSvc = require('../src/services/stocktake.service');
const supplierSvc = require('../src/services/pharmacy-supplier.service');
const purchaseReturn = require('../src/services/purchase-return.service');
const recon = require('../src/services/batch-reconciliation.service');
const { ingestOfflineSale } = require('../src/services/offline-sale.service');

jest.setTimeout(120000);
const oid = () => new mongoose.Types.ObjectId();
const DAY = 86400000;
const biz = oid(); const branch = oid(); const owner = oid(); const supplier = oid();
const ownerUser = { _id: owner, role: 'OWNER', name: 'O' };
let business;
const tx = async (fn) => { const s = await mongoose.startSession(); let o; try { await s.withTransaction(async () => { o = await fn(s); }); } finally { s.endSession(); } return o; };

beforeAll(async () => {
  await mongoose.connect(process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27555/stage6?replicaSet=rs0'); await mongoose.connection.dropDatabase();
  for (const m of Object.values(mongoose.models)) { try { await m.createCollection(); } catch (e) { /* exists */ } } // MongoDB < 4.4 cannot create collections inside transactions
  await Promise.all([Sale.init(), Batch.init()]);
  const c = mongoose.connection;
  await c.collection('businesses').insertOne({ _id: biz, name: 'T', status: 'active', settings: {}, featureSettings: {}, receiptSettings: {} });
  await c.collection('branches').insertOne({ _id: branch, businessId: biz, name: 'Main', code: 'MAIN' });
  await c.collection('users').insertOne({ _id: owner, businessId: biz, name: 'O', role: 'OWNER', status: 'active', branchIds: [branch] });
  await c.collection('suppliers').insertOne({ _id: supplier, businessId: biz, name: 'Sup', status: 'active' });
  business = await c.collection('businesses').findOne({ _id: biz });
});
afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

const mkProduct = async (extra = {}) => { const _id = oid(); await Product.collection.insertOne({ _id, businessId: biz, name: `P-${_id}`, sku: `S-${_id}`, unit: 'piece', sellingPrice: 100, costPrice: 50, trackInventory: true, trackBatch: true, trackExpiry: true, status: 'active', ...extra }); return Product.findById(_id); };
const mkBatch = async (p, n, qty, { expiryDays = 60, receivedDaysAgo = 1, status = 'active' } = {}) => { const _id = oid(); await Batch.collection.insertOne({ _id, businessId: biz, branchId: branch, productId: p._id, variantId: null, location: 'RETAIL', batchNumber: n, quantity: qty, receivedQuantity: qty, costPrice: 10, status, supplierId: supplier, expiryDate: new Date(Date.now() + expiryDays * DAY), receivedAt: new Date(Date.now() - receivedDaysAgo * DAY), createdAt: new Date(Date.now() - receivedDaysAgo * DAY), updatedAt: new Date() }); return _id; };
const setStock = (p, q) => BranchInventory.collection.insertOne({ _id: oid(), businessId: biz, branchId: branch, productId: p._id, variantId: null, quantity: q, reservedQuantity: 0 });
const stock = async (p) => (await BranchInventory.findOne({ businessId: biz, productId: p._id }))?.quantity || 0;
const bq = async (p, n) => (await Batch.findOne({ productId: p._id, batchNumber: n })).quantity;
const sumActive = async (p) => (await Batch.aggregate([{ $match: { productId: p._id, status: 'active' } }, { $group: { _id: null, q: { $sum: '$quantity' } } }]))[0]?.q || 0;
const reconciled = async (p) => expect(await stock(p)).toBe(await sumActive(p));
// ONLINE-style sale: aggregate + FEFO batch allocation in one transaction, saved on a Sale with the allocations (as sale.service does)
async function sell(p, qty, { omitAllocations = false } = {}) {
  const al = await tx(async (session) => {
    await inventoryService.applyStockChange({ businessId: biz, branchId: branch, productId: p._id, quantityDelta: -qty, type: 'SALE', session, performedBy: owner });
    return batchService.allocateForSale({ businessId: biz, branchId: branch, productId: p._id, quantity: qty, productName: p.name, session });
  });
  const _id = oid();
  await Sale.collection.insertOne({ _id, businessId: biz, branchId: branch, receiptNumber: `R-${_id}`, invoiceNumber: `I-${_id}`, cashierId: owner, saleStatus: 'COMPLETED', source: 'POS', channel: 'RETAIL', subtotal: qty * 100, total: qty * 100, amountPaid: qty * 100, balance: 0, paymentStatus: 'PAID', soldAt: new Date(), createdAt: new Date(), updatedAt: new Date(), tax: 0, itemDiscount: 0, cartDiscount: 0,
    items: [{ productId: p._id, nameSnapshot: p.name, skuSnapshot: p.sku, quantity: qty, baseQuantity: qty, unitFactor: 1, unitPrice: 100, costPriceSnapshot: 50, discount: 0, taxRate: 0, taxAmount: 0, total: qty * 100, refundedQuantity: 0, ...(omitAllocations ? {} : { batchAllocations: al.map((a) => ({ ...a, restoredQuantity: 0 })), batchId: al[0].batchId }) }] });
  return _id;
}
const refund = (saleId, qty) => refundSvc.requestRefund(biz, branch, ownerUser, { saleId, items: [{ productId: null, quantity: qty }], reason: 'test', paymentMethod: 'CASH' });
async function doRefund(saleId, p, qty) {
  return refundSvc.requestRefund(biz, branch, ownerUser, { saleId, items: [{ productId: String(p._id), quantity: qty, disposition: 'RESTOCK' }], reason: 'test', paymentMethod: 'CASH' });
}

// the idempotency marker relies on this unique index; a freshly dropped test DB must build it before concurrent calls
beforeAll(async () => { await require('../src/models/OfflineStockEvent').createIndexes(); });

// ===== Stage 6: cross-stage concurrency and lifecycle on a REAL MongoDB replica set =====
const bid = async (p, n) => (await Batch.findOne({ productId: p._id, batchNumber: n }))._id;
const settle = async (fns) => { const r = await Promise.allSettled(fns.map((f) => f())); return { ok: r.filter((x) => x.status === 'fulfilled').length, bad: r.filter((x) => x.status === 'rejected').length, r }; };
const adj = (p, type, quantity, batchId, extra = {}) => inventoryService.adjustStock(biz, branch, owner, { productId: String(p._id), type, quantity, reason: 'stage6', batchId: String(batchId), ...extra });
const noNegatives = async (p) => { expect(await stock(p)).toBeGreaterThanOrEqual(0); expect(await Batch.countDocuments({ productId: p._id, quantity: { $lt: 0 } })).toBe(0); };

test('S6-1. two tills selling the last units at once: exactly one wins, nothing negative, totals reconcile', async () => {
  const p = await mkProduct(); await mkBatch(p, 'LAST', 10); await setStock(p, 10);
  const r = await settle([() => sell(p, 10), () => sell(p, 10)]);
  expect(r.ok).toBe(1); expect(await bq(p, 'LAST')).toBe(0); expect(await stock(p)).toBe(0); await noNegatives(p); await reconciled(p);
});
test('S6-2. sale and manual batch adjustment at the same time never take more than the batch holds', async () => {
  const p = await mkProduct(); await mkBatch(p, 'B', 10); await setStock(p, 10); const id = await bid(p, 'B');
  const r = await settle([() => sell(p, 8), () => adj(p, 'DAMAGE', 8, id)]);
  expect(r.ok).toBe(1); expect(await bq(p, 'B')).toBe(2); expect(await stock(p)).toBe(2); await noNegatives(p); await reconciled(p);
});
test('S6-3. sale and write-off at the same time: one wins, no double deduction', async () => {
  const p = await mkProduct(); await mkBatch(p, 'B', 10); await setStock(p, 10); const id = await bid(p, 'B');
  const r = await settle([() => sell(p, 10), () => batchService.disposeBatch(biz, owner, id, { reason: 'x', type: 'DAMAGE' })]);
  expect(r.ok).toBe(1); expect(await bq(p, 'B')).toBe(0); expect(await stock(p)).toBe(0); await noNegatives(p); await reconciled(p);
});
test('S6-4. refund and cancellation of one sale at the same time restore the units once', async () => {
  const p = await mkProduct(); await mkBatch(p, 'B', 20); await setStock(p, 20); const s = await sell(p, 8);
  const r = await settle([() => doRefund(s, p, 8), () => saleSvc.cancelSale(biz, owner, s, 'x')]);
  expect(r.ok).toBeGreaterThanOrEqual(1); expect(await stock(p)).toBe(20); expect(await bq(p, 'B')).toBe(20); await noNegatives(p); await reconciled(p);
});
test('S6-5. two manual removals of the same batch at once cannot overdraw it', async () => {
  const p = await mkProduct(); await mkBatch(p, 'B', 10); await setStock(p, 10); const id = await bid(p, 'B');
  const r = await settle([() => adj(p, 'LOST', 7, id), () => adj(p, 'LOST', 7, id)]);
  expect(r.ok).toBe(1); expect(await bq(p, 'B')).toBe(3); expect(await stock(p)).toBe(3); await reconciled(p);
});
test('S6-6. the same adjustment request id submitted 4 times at once applies once', async () => {
  const p = await mkProduct(); await mkBatch(p, 'B', 20); await setStock(p, 20); const id = await bid(p, 'B');
  const r = await settle([1, 2, 3, 4].map(() => () => adj(p, 'DAMAGE', 5, id, { clientRequestId: 'stage6-req-0001' })));
  expect(r.ok).toBe(4); expect(await bq(p, 'B')).toBe(15); expect(await stock(p)).toBe(15); await reconciled(p);
});
test('S6-7. manual additions and removals on real transactions keep batch and aggregate equal', async () => {
  const p = await mkProduct(); await mkBatch(p, 'B', 10); await setStock(p, 10); const id = await bid(p, 'B');
  await adj(p, 'ADJUSTMENT_IN', 5, id); expect(await bq(p, 'B')).toBe(15);
  await inventoryService.adjustStock(biz, branch, owner, { productId: String(p._id), type: 'ADJUSTMENT_IN', quantity: 4, reason: 'new', batchNumber: 'NEWB', expiryDate: new Date(Date.now() + 90 * DAY) });
  expect(await bq(p, 'NEWB')).toBe(4); expect(await stock(p)).toBe(19);
  await expect(adj(p, 'DAMAGE', 99, id)).rejects.toMatchObject({ code: 'INSUFFICIENT_BATCH_STOCK' });
  await expect(inventoryService.adjustStock(biz, branch, owner, { productId: String(p._id), type: 'LOST', quantity: 1, reason: 'x' })).rejects.toMatchObject({ code: 'BATCH_REQUIRED' });
  expect(await stock(p)).toBe(19); await reconciled(p);
});
test('S6-8. a non-batch product adjusts exactly as before', async () => {
  const p = await mkProduct({ trackBatch: false, trackExpiry: false }); await setStock(p, 10);
  await inventoryService.adjustStock(biz, branch, owner, { productId: String(p._id), type: 'DAMAGE', quantity: 3, reason: 'x' });
  expect(await stock(p)).toBe(7);
});
