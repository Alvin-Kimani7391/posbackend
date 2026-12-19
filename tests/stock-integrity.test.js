/** Stage 5: refunds, cancellations, stocktakes, supplier returns, reconciliation. REAL MongoDB replica set (TEST_MONGO_URI). No mocks. */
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
  await mongoose.connect(process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27555/stage5?replicaSet=rs0'); await mongoose.connection.dropDatabase();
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

test('1+4. full refund of a sale split over two batches restores the exact original batches', async () => {
  const p = await mkProduct(); await mkBatch(p, 'OLD', 5, { receivedDaysAgo: 9 }); await mkBatch(p, 'NEW', 20); await setStock(p, 25);
  const s = await sell(p, 8); expect(await bq(p, 'OLD')).toBe(0); expect(await bq(p, 'NEW')).toBe(17);
  await doRefund(s, p, 8);
  expect(await bq(p, 'OLD')).toBe(5); expect(await bq(p, 'NEW')).toBe(20); expect(await stock(p)).toBe(25); await reconciled(p);
  expect((await Batch.findOne({ productId: p._id, batchNumber: 'OLD' })).status).toBe('active'); // sold-out batch reopened by the refund of its own units
});

test('2+3. partial then further partial refunds restore only what was refunded; never over-restore', async () => {
  const p = await mkProduct(); await mkBatch(p, 'OLD', 5, { receivedDaysAgo: 9 }); await mkBatch(p, 'NEW', 20); await setStock(p, 25);
  const s = await sell(p, 8);
  await doRefund(s, p, 2); expect(await bq(p, 'OLD')).toBe(2); expect(await bq(p, 'NEW')).toBe(17);
  await doRefund(s, p, 4); expect(await bq(p, 'OLD')).toBe(5); expect(await bq(p, 'NEW')).toBe(18);   // 3 more to OLD (its 3 remaining), 1 to NEW
  await expect(doRefund(s, p, 3)).rejects.toBeTruthy();                                            // only 2 left refundable
  await doRefund(s, p, 2);
  expect(await bq(p, 'OLD')).toBe(5); expect(await bq(p, 'NEW')).toBe(20); await reconciled(p);
  await expect(doRefund(s, p, 1)).rejects.toBeTruthy();
});

test('5. duplicate completion of the same refund restores once', async () => {
  const p = await mkProduct(); await mkBatch(p, 'A', 10); await setStock(p, 10);
  const s = await sell(p, 4); const r = await doRefund(s, p, 4);
  await expect(refundSvc.approveRefund(biz, owner, r.refund._id)).rejects.toBeTruthy();
  expect(await bq(p, 'A')).toBe(10); expect(await stock(p)).toBe(10);
});

test('6. concurrent refund submissions never restore more than sold', async () => {
  const p = await mkProduct(); await mkBatch(p, 'A', 10); await setStock(p, 10);
  const s = await sell(p, 4);
  const r = await Promise.allSettled([1, 2, 3].map(() => doRefund(s, p, 4)));
  expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(await bq(p, 'A')).toBe(10); expect(await stock(p)).toBe(10); await reconciled(p);
});

test('7. refund of a sale with missing batch allocations: not restocked, flagged, nothing guessed', async () => {
  const p = await mkProduct(); await mkBatch(p, 'A', 10); await setStock(p, 10);
  const s = await sell(p, 4, { omitAllocations: true });   // aggregate 6, batch 6 (units left batches at sale time)
  const r = await doRefund(s, p, 4);
  const saved = await Refund.findById(r.refund._id).lean();
  expect(saved.stockReview[0]).toMatchObject({ code: 'NO_BATCH_ALLOCATION', quantity: 4 });
  expect(await bq(p, 'A')).toBe(6); expect(await stock(p)).toBe(6);
});

test('refund never restocks an expired / written-off batch; it is flagged for a decision', async () => {
  const p = await mkProduct(); const a = await mkBatch(p, 'A', 6, { receivedDaysAgo: 9 }); await mkBatch(p, 'B', 20); await setStock(p, 26);
  const s = await sell(p, 6); await Batch.updateOne({ _id: a }, { $set: { expiryDate: new Date(Date.now() - 3 * DAY) } });
  const r = await doRefund(s, p, 6);
  expect((await Refund.findById(r.refund._id).lean()).stockReview[0].code).toBe('BATCH_NOT_RESTORABLE');
  expect(await bq(p, 'A')).toBe(0); expect((await Batch.findById(a)).status).toBe('depleted'); expect(await stock(p)).toBe(20); await reconciled(p);
});

test('8+9. cancellation restores exact batches; refund after cancellation is refused; cancel after refund is refused', async () => {
  const p = await mkProduct(); await mkBatch(p, 'OLD', 5, { receivedDaysAgo: 9 }); await mkBatch(p, 'NEW', 20); await setStock(p, 25);
  const s = await sell(p, 8);
  await saleSvc.cancelSale(biz, owner, s, 'mis-ring');
  expect(await bq(p, 'OLD')).toBe(5); expect(await bq(p, 'NEW')).toBe(20); expect(await stock(p)).toBe(25); await reconciled(p);
  expect((await Sale.findById(s)).saleStatus).toBe('CANCELLED');
  await expect(doRefund(s, p, 2)).rejects.toMatchObject({ code: 'INVALID_SALE_STATE' });
  await expect(saleSvc.cancelSale(biz, owner, s, 'again')).rejects.toBeTruthy();
  expect(await bq(p, 'OLD')).toBe(5); expect(await stock(p)).toBe(25);
  const s2 = await sell(p, 3); await doRefund(s2, p, 1);
  await expect(saleSvc.cancelSale(biz, owner, s2, 'x')).rejects.toMatchObject({ code: 'SALE_HAS_REFUNDS' });
});

async function stocktake(p, lines) {
  const doc = await Stocktake.create({ businessId: biz, branchId: branch, stocktakeNumber: `STK-${oid()}`, status: 'SUBMITTED', submittedBy: oid(), scope: 'ALL', startedBy: owner, lines });
  return doc;
}
const line = (p, over) => ({ productId: p._id, variantId: null, nameSnapshot: p.name, systemQtyAtStart: 0, systemQtyAtCount: 0, countedQty: 0, varianceQty: 0, varianceValue: 0, decision: 'PENDING', ...over });

test('10+11. batch-specific stocktake changes only that batch and the aggregate exactly once', async () => {
  const p = await mkProduct(); const a = await mkBatch(p, 'A', 10); await mkBatch(p, 'B', 20); await setStock(p, 30);
  const doc = await stocktake(p, [line(p, { batchId: a, batchNumber: 'A', systemQtyAtCount: 10, countedQty: 7, varianceQty: -3, varianceValue: -30 })]);
  await stSvc.approveStocktake(biz, ownerUser, doc._id, {});
  expect(await bq(p, 'A')).toBe(7); expect(await bq(p, 'B')).toBe(20); expect(await stock(p)).toBe(27); await reconciled(p);
  await expect(stSvc.approveStocktake(biz, ownerUser, doc._id, {})).rejects.toBeTruthy(); // already approved
  expect(await stock(p)).toBe(27);
});

test('12. aggregate count of a batch-tracked product with batches is flagged, not applied; mismatched batch line is flagged', async () => {
  const p = await mkProduct(); const a = await mkBatch(p, 'A', 10); await mkBatch(p, 'B', 20); await setStock(p, 30);
  const doc = await stocktake(p, [line(p, { systemQtyAtCount: 30, countedQty: 25, varianceQty: -5, varianceValue: -50 })]);
  const r = await stSvc.approveStocktake(biz, ownerUser, doc._id, {});
  expect(r.lines[0].decision).toBe('REJECTED'); expect(r.lines[0].note).toMatch(/FLAGGED/);
  expect(await bq(p, 'A')).toBe(10); expect(await bq(p, 'B')).toBe(20); expect(await stock(p)).toBe(30);
  const q = await mkProduct(); const qa = await mkBatch(q, 'QA', 10); await mkBatch(q, 'QB', 20); await setStock(q, 20); // batches 30 > stock 20
  const d2 = await stocktake(q, [line(q, { batchId: qa, batchNumber: 'QA', systemQtyAtCount: 10, countedQty: 8, varianceQty: -2, varianceValue: -20 })]);
  expect((await stSvc.approveStocktake(biz, ownerUser, d2._id, {})).lines[0].decision).toBe('REJECTED');
  expect(await bq(q, 'QA')).toBe(10); expect(await stock(q)).toBe(20);
});

test('concurrent stocktake approvals apply once', async () => {
  const p = await mkProduct(); const a = await mkBatch(p, 'A', 10); await mkBatch(p, 'B', 20); await setStock(p, 30);
  const doc = await stocktake(p, [line(p, { batchId: a, batchNumber: 'A', systemQtyAtCount: 10, countedQty: 6, varianceQty: -4, varianceValue: -40 })]);
  const r = await Promise.allSettled([1, 2, 3].map(() => stSvc.approveStocktake(biz, ownerUser, doc._id, {})));
  expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(await bq(p, 'A')).toBe(6); expect(await stock(p)).toBe(26);
});

test('13-15. supplier return: exact batch, cannot exceed, duplicates / concurrent safe, mismatch blocked', async () => {
  const p = await mkProduct(); const a = await mkBatch(p, 'A', 10, { receivedDaysAgo: 9 }); await mkBatch(p, 'B', 20); await setStock(p, 30);
  const mk = (qty) => supplierSvc.createReturn(biz, branch, { _id: owner }, { supplierId: supplier, lines: [{ batchId: a, quantity: qty, reason: 'EXPIRED' }] });
  await mk(4); expect(await bq(p, 'A')).toBe(6); expect(await bq(p, 'B')).toBe(20); expect(await stock(p)).toBe(26);
  await expect(mk(7)).rejects.toMatchObject({ code: 'EXCEEDS_BATCH' });
  const r = await Promise.allSettled([mk(6), mk(6)]); expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(await bq(p, 'A')).toBe(0); expect(await stock(p)).toBe(20); await reconciled(p);
  const q = await mkProduct(); const qa = await mkBatch(q, 'A', 10); await mkBatch(q, 'B', 20); await setStock(q, 20);
  await expect(supplierSvc.createReturn(biz, branch, { _id: owner }, { supplierId: supplier, lines: [{ batchId: qa, quantity: 1, reason: 'OTHER' }] })).rejects.toMatchObject({ code: 'BATCH_AGGREGATE_MISMATCH' });
  expect((await Batch.findById(qa)).needsReconciliation).toBe(true); expect(await bq(q, 'A')).toBe(10);
});

test('16. reconciliation report: unbatched vs unexplained vs status problems; flags only, never changes quantities', async () => {
  const p = await mkProduct(); await mkBatch(p, 'A', 10); await setStock(p, 14);           // 4 genuinely unbatched
  const q = await mkProduct(); const qa = await mkBatch(q, 'A', 10); await setStock(q, 6);  // 4 unexplained
  const z = await mkProduct(); const za = await mkBatch(z, 'Z', 0); await setStock(z, 0);   // active but empty
  const rep = await recon.reconcile(biz, { branchId: branch, flag: true });
  expect(rep.unbatched.find((x) => String(x.productId) === String(p._id))).toMatchObject({ difference: 4, kind: 'UNBATCHED_STOCK' });
  expect(rep.discrepancies.find((x) => String(x.productId) === String(q._id))).toMatchObject({ difference: -4 });
  expect(rep.statusProblems.find((x) => String(x.batchId) === String(za)).kind).toBe('ACTIVE_BUT_EMPTY');
  expect((await Batch.findById(qa)).needsReconciliation).toBe(true); expect((await Batch.findOne({ productId: p._id })).needsReconciliation).toBeFalsy();
  expect(await bq(q, 'A')).toBe(10); expect(await bq(p, 'A')).toBe(10);
});

test('17. an offline (Stage 3) sale can be refunded to its exact batches', async () => {
  const p = await mkProduct(); await mkBatch(p, 'OLD', 3, { receivedDaysAgo: 9 }); await mkBatch(p, 'NEW', 20); await setStock(p, 23);
  const sale = { clientTransactionId: `txn-${Date.now()}-abcdef`, outboxSeq: 1, localSeq: Math.floor(Math.random() * 1e6) + 1, soldAt: new Date(), grant: 'g'.repeat(30), channel: 'RETAIL', cartDiscountCents: 0, subtotalCents: 500, itemDiscountCents: 0, taxCents: 0, totalCents: 500,
    items: [{ productId: String(p._id), name: p.name, quantity: 5, unitPriceCents: 100, discountCents: 0, taxRate: 0, taxAmountCents: 0, totalCents: 500 }], payments: [{ method: 'CASH', amountCents: 500 }] };
  const r = await ingestOfflineSale({ business, device: { deviceId: 'd1', deviceCode: 'D1', branchId: branch, status: 'active' }, claims: { sub: String(owner), caps: { allowCredit: true, maxDiscountPercent: 100 }, jti: 'j' }, sale, syncedAt: new Date(), skewMs: 0 });
  expect(await bq(p, 'OLD')).toBe(0); expect(await bq(p, 'NEW')).toBe(18);
  await doRefund(r.saleId, p, 5);
  expect(await bq(p, 'OLD')).toBe(3); expect(await bq(p, 'NEW')).toBe(20); expect(await stock(p)).toBe(23); await reconciled(p);
});

test('18. non-batch-tracked products refund and cancel exactly as before', async () => {
  const p = await mkProduct({ trackBatch: false, trackExpiry: false }); await setStock(p, 10);
  await tx((session) => inventoryService.applyStockChange({ businessId: biz, branchId: branch, productId: p._id, quantityDelta: -4, type: 'SALE', session, performedBy: owner }));
  const _id = oid();
  await Sale.collection.insertOne({ _id, businessId: biz, branchId: branch, receiptNumber: `R-${_id}`, invoiceNumber: `I-${_id}`, cashierId: owner, saleStatus: 'COMPLETED', source: 'POS', channel: 'RETAIL', subtotal: 400, total: 400, amountPaid: 400, balance: 0, paymentStatus: 'PAID', soldAt: new Date(), createdAt: new Date(), updatedAt: new Date(), tax: 0, itemDiscount: 0, cartDiscount: 0,
    items: [{ productId: p._id, nameSnapshot: p.name, skuSnapshot: p.sku, quantity: 4, baseQuantity: 4, unitFactor: 1, unitPrice: 100, costPriceSnapshot: 50, discount: 0, taxRate: 0, taxAmount: 0, total: 400, refundedQuantity: 0 }] });
  await doRefund(_id, p, 1); expect(await stock(p)).toBe(7);
  const _id2 = oid();
  await Sale.collection.insertOne({ _id: _id2, businessId: biz, branchId: branch, receiptNumber: `R-${_id2}`, invoiceNumber: `I-${_id2}`, cashierId: owner, saleStatus: 'COMPLETED', source: 'POS', channel: 'RETAIL', subtotal: 200, total: 200, amountPaid: 200, balance: 0, paymentStatus: 'PAID', soldAt: new Date(), createdAt: new Date(), updatedAt: new Date(), tax: 0, itemDiscount: 0, cartDiscount: 0,
    items: [{ productId: p._id, nameSnapshot: p.name, skuSnapshot: p.sku, quantity: 2, baseQuantity: 2, unitFactor: 1, unitPrice: 100, costPriceSnapshot: 50, discount: 0, taxRate: 0, taxAmount: 0, total: 200, refundedQuantity: 0 }] });
  await saleSvc.cancelSale(biz, owner, _id2, 'x'); expect(await stock(p)).toBe(9);
});
