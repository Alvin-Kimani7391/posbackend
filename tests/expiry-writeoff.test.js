/** Stage 4: expiry watch + batch-specific write-offs + supplier returns. REAL MongoDB replica set (TEST_MONGO_URI). */
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://x/x';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'x'; process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'x';
const mongoose = require('mongoose');
const Batch = require('../src/models/Batch');
const BranchInventory = require('../src/models/BranchInventory');
const Product = require('../src/models/Product');
const Sale = require('../src/models/Sale');
const InventoryMovement = require('../src/models/InventoryMovement');
const AuditLog = require('../src/models/AuditLog');
const batchService = require('../src/services/batch.service');
const inventoryService = require('../src/services/inventory.service');
const supplierSvc = require('../src/services/pharmacy-supplier.service');
const { ingestOfflineSale } = require('../src/services/offline-sale.service');

jest.setTimeout(120000);
const oid = () => new mongoose.Types.ObjectId();
const DAY = 86400000;
const biz = oid(); const branch = oid(); const user = oid(); const supplier = oid();
const T = { criticalDays: 30, warningDays: 90 };
let business;
const tx = async (fn) => { const s = await mongoose.startSession(); let o; try { await s.withTransaction(async () => { o = await fn(s); }); } finally { s.endSession(); } return o; };

beforeAll(async () => {
  const uri = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27555/stage4?replicaSet=rs0';
  await mongoose.connect(uri); await mongoose.connection.dropDatabase();
  await Promise.all([Sale.init(), Batch.init()]);
  // MongoDB < 4.4 cannot create collections inside a transaction: pre-create every model's collection (test environment only).
  for (const m of Object.values(mongoose.models)) { try { await m.createCollection(); } catch (e) { /* exists */ } }
  const c = mongoose.connection;
  await c.collection('businesses').insertOne({ _id: biz, name: 'T', status: 'active', settings: {}, featureSettings: {}, receiptSettings: {} });
  await c.collection('branches').insertOne({ _id: branch, businessId: biz, name: 'Main', code: 'MAIN' });
  await c.collection('users').insertOne({ _id: user, businessId: biz, name: 'C', role: 'CASHIER', status: 'active', branchIds: [branch] });
  await c.collection('suppliers').insertOne({ _id: supplier, businessId: biz, name: 'Sup', status: 'active' });
  business = await c.collection('businesses').findOne({ _id: biz });
});
afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

const mkProduct = async () => { const _id = oid(); await Product.collection.insertOne({ _id, businessId: biz, name: `P-${_id}`, sku: `S-${_id}`, unit: 'piece', sellingPrice: 100, costPrice: 50, trackInventory: true, trackBatch: true, trackExpiry: true, status: 'active' }); return Product.findById(_id); };
const mkBatch = async (p, n, qty, { expiryDays = 60, receivedDaysAgo = 1, status = 'active' } = {}) => { const _id = oid(); await Batch.collection.insertOne({ _id, businessId: biz, branchId: branch, productId: p._id, variantId: null, location: 'RETAIL', batchNumber: n, quantity: qty, receivedQuantity: qty, costPrice: 10, status, supplierId: supplier, expiryDate: new Date(Date.now() + expiryDays * DAY), receivedAt: new Date(Date.now() - receivedDaysAgo * DAY), createdAt: new Date(Date.now() - receivedDaysAgo * DAY), updatedAt: new Date() }); return _id; };
const setStock = (p, q) => BranchInventory.collection.insertOne({ _id: oid(), businessId: biz, branchId: branch, productId: p._id, variantId: null, quantity: q, reservedQuantity: 0 });
const stock = async (p) => (await BranchInventory.findOne({ businessId: biz, productId: p._id }))?.quantity || 0;
const bq = async (p, n) => (await Batch.findOne({ productId: p._id, batchNumber: n })).quantity;
const expire = (id) => Batch.updateOne({ _id: id }, { $set: { expiryDate: new Date(Date.now() - 2 * DAY) } });
const watchRows = async (p) => (await batchService.expirySummary(biz, { thresholds: T })).top.filter((t) => String(t.productId) === String(p._id));
// ONLINE sale pieces: aggregate deduction + FEFO batch allocation in one transaction (same calls sale.service makes)
const onlineSale = (p, qty) => tx(async (session) => {
  await inventoryService.applyStockChange({ businessId: biz, branchId: branch, productId: p._id, quantityDelta: -qty, type: 'SALE', session, performedBy: user });
  return batchService.allocateForSale({ businessId: biz, branchId: branch, productId: p._id, quantity: qty, productName: p.name, session });
});

test('1. 20 received, all 20 sold: expiry watch shows zero / hides it', async () => {
  const p = await mkProduct(); const id = await mkBatch(p, 'B39', 20, { expiryDays: 5 }); await setStock(p, 20);
  await onlineSale(p, 20); expect(await bq(p, 'B39')).toBe(0);
  expect((await watchRows(p)).find((r) => r.batchNumber === 'B39')).toBeUndefined();
  const exp = await batchService.listExpiring(biz, { branchId: branch, days: 30 });
  expect([...exp.expired, ...exp.expiring].find((b) => String(b._id) === String(id))).toBeUndefined();
});

test('2. batch 39 = 0, batch 40 = 60: writing off 39 never touches 40', async () => {
  const p = await mkProduct(); const b39 = await mkBatch(p, 'B39', 20, { expiryDays: 5, receivedDaysAgo: 9 }); await mkBatch(p, 'B40', 60, { receivedDaysAgo: 1 }); await setStock(p, 80);
  await onlineSale(p, 20); await expire(b39);
  await expect(batchService.disposeBatch(biz, user, b39, { reason: 'expired' })).rejects.toMatchObject({ code: expect.stringMatching(/^(ALREADY_WRITTEN_OFF|BATCH_EMPTY)$/) }); // depleted by the sale: no write-off offered
  expect(await bq(p, 'B40')).toBe(60); expect(await stock(p)).toBe(60);
  expect((await Batch.findById(b39)).status).toBe('depleted'); // not reactivated, not re-closed
});

test('3. partially depleted expired batch: only its remaining quantity is written off, traceably', async () => {
  const p = await mkProduct(); const e = await mkBatch(p, 'E', 20, { expiryDays: 5, receivedDaysAgo: 9 }); await mkBatch(p, 'OK', 60); await setStock(p, 80);
  await onlineSale(p, 8); await expire(e);
  const b = await batchService.disposeBatch(biz, user, e, { reason: 'expired on shelf' });
  expect(b.quantity).toBe(0); expect(b.status).toBe('expired');
  expect(await stock(p)).toBe(60); expect(await bq(p, 'OK')).toBe(60);
  expect(b.writeOff).toMatchObject({ quantity: 12, type: 'EXPIRED', reason: 'expired on shelf' }); expect(String(b.writeOff.by)).toBe(String(user));
  expect(b.expiryDate).toBeTruthy(); expect(b.batchNumber).toBe('E'); // identity and expiry preserved
});

test('4. batch vs aggregate mismatch blocks write-off, flags it, changes nothing', async () => {
  const p = await mkProduct(); const e = await mkBatch(p, 'E', 20, { expiryDays: 5, receivedDaysAgo: 9 }); await mkBatch(p, 'OK', 60); await setStock(p, 60); // pool 60 < batches 80
  await expire(e);
  await expect(batchService.disposeBatch(biz, user, e, { reason: 'expired' })).rejects.toMatchObject({ code: 'BATCH_AGGREGATE_MISMATCH' });
  expect(await bq(p, 'E')).toBe(20); expect(await bq(p, 'OK')).toBe(60); expect(await stock(p)).toBe(60);
  const f = await Batch.findById(e); expect(f.needsReconciliation).toBe(true); expect(f.status).toBe('active');
});

test('5. repeated write-off cannot deduct twice', async () => {
  const p = await mkProduct(); const e = await mkBatch(p, 'E', 10, { expiryDays: 5 }); await mkBatch(p, 'OK', 30); await setStock(p, 40); await expire(e);
  await batchService.disposeBatch(biz, user, e, { reason: 'x' });
  await expect(batchService.disposeBatch(biz, user, e, { reason: 'x' })).rejects.toMatchObject({ code: 'ALREADY_WRITTEN_OFF' });
  expect(await stock(p)).toBe(30); expect(await bq(p, 'OK')).toBe(30);
});

test('6. concurrent write-offs deduct once', async () => {
  const p = await mkProduct(); const e = await mkBatch(p, 'E', 10, { expiryDays: 5 }); await mkBatch(p, 'OK', 30); await setStock(p, 40); await expire(e);
  const r = await Promise.allSettled([1, 2, 3, 4].map(() => batchService.disposeBatch(biz, user, e, { reason: 'x' })));
  expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(await stock(p)).toBe(30); expect(await bq(p, 'OK')).toBe(30);
  expect(await InventoryMovement.countDocuments({ productId: p._id, referenceType: 'Batch', type: 'EXPIRED' })).toBe(1);
});

test('7. zero-stock batch cannot be written off (active-with-zero too)', async () => {
  const p = await mkProduct(); const z = await mkBatch(p, 'Z', 0); await mkBatch(p, 'OK', 30); await setStock(p, 30);
  await expect(batchService.disposeBatch(biz, user, z, { reason: 'x', type: 'DAMAGE' })).rejects.toMatchObject({ code: 'BATCH_EMPTY' });
  expect(await stock(p)).toBe(30); expect(await bq(p, 'OK')).toBe(30);
});

test('8. supplier return deducts the exact batch only; duplicates / over-returns blocked', async () => {
  const p = await mkProduct(); const a = await mkBatch(p, 'A', 10, { receivedDaysAgo: 9 }); await mkBatch(p, 'B', 20); await setStock(p, 30);
  const mk = (qty) => supplierSvc.createReturn(biz, branch, { _id: user }, { supplierId: supplier, lines: [{ batchId: a, quantity: qty, reason: 'EXPIRED' }] });
  await mk(4); expect(await bq(p, 'A')).toBe(6); expect(await bq(p, 'B')).toBe(20); expect(await stock(p)).toBe(26);
  await expect(mk(7)).rejects.toMatchObject({ code: 'EXCEEDS_BATCH' });
  const r = await Promise.allSettled([mk(6), mk(6)]);
  expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(await bq(p, 'A')).toBe(0); expect(await stock(p)).toBe(20); expect(await bq(p, 'B')).toBe(20);
  await expect(mk(1)).rejects.toBeTruthy(); // depleted: nothing left to return
});

test('8b. supplier return blocked and flagged when batch and aggregate disagree', async () => {
  const p = await mkProduct(); const a = await mkBatch(p, 'A', 10); await mkBatch(p, 'B', 20); await setStock(p, 20);
  await expect(supplierSvc.createReturn(biz, branch, { _id: user }, { supplierId: supplier, lines: [{ batchId: a, quantity: 2, reason: 'OTHER' }] })).rejects.toMatchObject({ code: 'BATCH_AGGREGATE_MISMATCH' });
  expect(await bq(p, 'A')).toBe(10); expect(await stock(p)).toBe(20); expect((await Batch.findById(a)).needsReconciliation).toBe(true);
});

test('9. expired batches cannot be sold', async () => {
  const p = await mkProduct(); const e = await mkBatch(p, 'E', 10, { expiryDays: 5 }); await setStock(p, 10); await expire(e);
  await expect(onlineSale(p, 1)).rejects.toMatchObject({ code: 'NO_ELIGIBLE_BATCH' });
  expect(await bq(p, 'E')).toBe(10);
});

test('10. inventory batch view: only stocked batches, accurate qty / expiry / status, totals reconcile, mismatch flagged', async () => {
  const p = await mkProduct(); await mkBatch(p, 'GONE', 0); const a = await mkBatch(p, 'A', 6, { expiryDays: 20, receivedDaysAgo: 9 }); await mkBatch(p, 'B', 14, { expiryDays: 90 }); await setStock(p, 22);
  await expire(a);
  const v = await batchService.listProductBatches(biz, { branchId: branch, productId: p._id });
  expect(v.batches.map((b) => b.batchNumber)).toEqual(['A', 'B']);
  expect(v.batches[0]).toMatchObject({ quantity: 6, receivedQuantity: 6, expired: true, statusLabel: 'Expired', sellable: false }); expect(v.batches[1]).toMatchObject({ quantity: 14, sellable: true });
  expect(v.totals).toMatchObject({ onHand: 22, batched: 20, unbatched: 2, mismatch: false });
  await BranchInventory.updateOne({ productId: p._id }, { $set: { quantity: 15 } });
  expect((await batchService.listProductBatches(biz, { branchId: branch, productId: p._id })).totals).toMatchObject({ mismatch: true, discrepancy: -5 });
});

test('11. historical write-off stays traceable (batch record, ledger, audit)', async () => {
  const p = await mkProduct(); const e = await mkBatch(p, 'E', 7, { expiryDays: 5 }); await mkBatch(p, 'OK', 5); await setStock(p, 12); await expire(e);
  await batchService.disposeBatch(biz, user, e, { reason: 'expired' });
  const b = await Batch.findById(e).lean();
  expect(b.writeOff.quantity).toBe(7);
  const m = await InventoryMovement.findOne({ productId: p._id, type: 'EXPIRED', referenceId: e }).lean();
  expect(m).toMatchObject({ quantity: -7, previousStock: 12, newStock: 5 });
  expect(await AuditLog.countDocuments({ entityId: e, action: 'batch.dispose' })).toBe(1);
});

test('12. compatible with online sales, Stage 2 adjustments and Stage 3 offline sales', async () => {
  const p = await mkProduct(); const a = await mkBatch(p, 'A', 30, { expiryDays: 5, receivedDaysAgo: 9 }); await mkBatch(p, 'B', 50, { receivedDaysAgo: 1 }); await setStock(p, 80);
  await onlineSale(p, 5);                                                                    // online: A 25
  await inventoryService.adjustStock(biz, branch, user, { productId: p._id, batchId: a, quantity: 5, type: 'ADJUSTMENT_OUT', reason: 'count' }); // Stage 2: A 20
  const sale = { clientTransactionId: `txn-${Date.now()}-abcdef`, outboxSeq: 1, localSeq: Math.floor(Math.random() * 1e6) + 1, soldAt: new Date(), grant: 'g'.repeat(30), channel: 'RETAIL', cartDiscountCents: 0, subtotalCents: 500, itemDiscountCents: 0, taxCents: 0, totalCents: 500,
    items: [{ productId: String(p._id), name: p.name, quantity: 5, unitPriceCents: 100, discountCents: 0, taxRate: 0, taxAmountCents: 0, totalCents: 500 }], payments: [{ method: 'CASH', amountCents: 500 }] };
  await ingestOfflineSale({ business, device: { deviceId: 'd1', deviceCode: 'D1', branchId: branch, status: 'active' }, claims: { sub: String(user), caps: { allowCredit: true, maxDiscountPercent: 100 }, jti: 'j' }, sale, syncedAt: new Date(), skewMs: 0 }); // Stage 3: A 15
  expect(await bq(p, 'A')).toBe(15); expect(await bq(p, 'B')).toBe(50); expect(await stock(p)).toBe(65);
  await expire(a);
  const w = (await watchRows(p)).find((r) => r.batchNumber === 'A'); expect(w.quantity).toBe(15);   // expiry watch = live remaining, not received 30
  await batchService.disposeBatch(biz, user, a, { reason: 'expired' });
  expect(await stock(p)).toBe(50); expect(await bq(p, 'B')).toBe(50);
});
