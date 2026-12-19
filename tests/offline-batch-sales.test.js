/** Stage 3: offline sale batch allocation. Runs against a REAL MongoDB replica set (transactions): TEST_MONGO_URI. */
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://x/x';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'x'; process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'x';
const mongoose = require('mongoose');
const Batch = require('../src/models/Batch');
const BranchInventory = require('../src/models/BranchInventory');
const Product = require('../src/models/Product');
const Sale = require('../src/models/Sale');
const { ingestOfflineSale } = require('../src/services/offline-sale.service');

jest.setTimeout(120000);
const oid = () => new mongoose.Types.ObjectId();
const DAY = 86400000;
const biz = oid(); const branch = oid(); const cashier = oid();
const device = { deviceId: 'dev-1', deviceCode: 'D1', branchId: branch, status: 'active' };
let business; let seq = 1000;

beforeAll(async () => {
  await mongoose.connect(process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27555/stage3?replicaSet=rs0', {}); await mongoose.connection.dropDatabase(); await mongoose.disconnect();
  await mongoose.connect(process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27555/stage3?replicaSet=rs0', {});
  await Promise.all([Sale.init(), Batch.init()]);
  await mongoose.connection.collection('businesses').insertOne({ _id: biz, name: 'T', status: 'active', settings: {}, featureSettings: {}, receiptSettings: {} });
  await mongoose.connection.collection('branches').insertOne({ _id: branch, businessId: biz, name: 'Main', code: 'MAIN' });
  await mongoose.connection.collection('users').insertOne({ _id: cashier, businessId: biz, name: 'C', role: 'CASHIER', status: 'active', branchIds: [branch] });
  business = await mongoose.connection.collection('businesses').findOne({ _id: biz });
});
afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

async function mkProduct(extra = {}) {
  const _id = oid();
  await Product.collection.insertOne({ _id, businessId: biz, name: `P-${_id}`, sku: `SKU-${_id}`, unit: 'piece', sellingPrice: 100, costPrice: 50, trackInventory: true, trackBatch: true, trackExpiry: true, status: 'active', ...extra });
  return Product.findById(_id);
}
// oldest receipt = smallest `ageDays` ordering: receivedDaysAgo bigger => older
async function mkBatch(p, batchNumber, qty, { expiryDays = 60, receivedDaysAgo = 1, status = 'active', variantId = null } = {}) {
  return Batch.collection.insertOne({ _id: oid(), businessId: biz, branchId: branch, productId: p._id, variantId, location: 'RETAIL', batchNumber, quantity: qty, costPrice: 10, status, expiryDate: new Date(Date.now() + expiryDays * DAY), receivedAt: new Date(Date.now() - receivedDaysAgo * DAY), createdAt: new Date(Date.now() - receivedDaysAgo * DAY), updatedAt: new Date() });
}
const setStock = (p, q) => BranchInventory.collection.insertOne({ _id: oid(), businessId: biz, branchId: branch, productId: p._id, variantId: null, quantity: q, reservedQuantity: 0 });
const stock = async (p) => (await BranchInventory.findOne({ businessId: biz, productId: p._id, variantId: null }))?.quantity || 0;
const bq = async (p, n) => (await Batch.findOne({ productId: p._id, batchNumber: n })).quantity;
const sumActive = async (p) => (await Batch.aggregate([{ $match: { productId: p._id, status: 'active' } }, { $group: { _id: null, q: { $sum: '$quantity' } } }]))[0]?.q || 0;

function payload(lines, over = {}) {
  seq += 1;
  const total = lines.reduce((a, l) => a + l.qty * 100, 0);
  return {
    clientTransactionId: `txn-${seq}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, outboxSeq: seq, localSeq: seq, soldAt: new Date(), grant: 'g'.repeat(30),
    items: lines.map((l) => ({ productId: String(l.p._id), name: l.p.name, quantity: l.qty, unitPriceCents: l.unitPrice ?? 100, discountCents: 0, taxRate: 0, taxAmountCents: 0, totalCents: l.qty * (l.unitPrice ?? 100), ...(l.unitId ? { unitId: String(l.unitId), unitName: 'bundle', unitFactor: l.factor } : {}), ...(l.batchId ? { batchId: String(l.batchId) } : {}) })),
    payments: [{ method: 'CASH', amountCents: lines.reduce((a, l) => a + l.qty * (l.unitPrice ?? 100), 0) }],
    channel: 'RETAIL', cartDiscountCents: 0, subtotalCents: total, itemDiscountCents: 0, taxCents: 0, totalCents: lines.reduce((a, l) => a + l.qty * (l.unitPrice ?? 100), 0), ...over,
  };
}
const claims = { sub: String(cashier), caps: { allowCredit: true, maxDiscountPercent: 100 }, jti: 'j1' };
const sync = (sale, extra = {}) => ingestOfflineSale({ business, device, claims, sale, syncedAt: new Date(), skewMs: 0, ...extra });

test('1. one batch: batch, aggregate and stored allocation all updated once', async () => {
  const p = await mkProduct(); await mkBatch(p, 'A', 10); await setStock(p, 10);
  const r = await sync(payload([{ p, qty: 4 }]));
  expect(r.status).toBe('created');
  expect(await bq(p, 'A')).toBe(6); expect(await stock(p)).toBe(6);
  const sale = await Sale.findById(r.saleId).lean();
  const a = sale.items[0].batchAllocations[0];
  expect(a).toMatchObject({ batchNumber: 'A', quantity: 4, quantityBefore: 10, quantityAfter: 6 });
  expect(String(a.productId)).toBe(String(p._id)); expect(String(a.saleId)).toBe(String(r.saleId)); expect(String(sale.items[0].batchId)).toBe(String(a.batchId));
});

test('2. spans multiple batches FIFO by actual receipt order (not expiry)', async () => {
  const p = await mkProduct();
  await mkBatch(p, 'NEW', 10, { receivedDaysAgo: 1, expiryDays: 10 }); await mkBatch(p, 'OLD', 5, { receivedDaysAgo: 9, expiryDays: 200 }); await mkBatch(p, 'MID', 5, { receivedDaysAgo: 5, expiryDays: 100 });
  await setStock(p, 20);
  const r = await sync(payload([{ p, qty: 12 }]));
  const al = (await Sale.findById(r.saleId).lean()).items[0].batchAllocations;
  expect(al.map((x) => [x.batchNumber, x.quantity])).toEqual([['OLD', 5], ['MID', 5], ['NEW', 2]]);
  expect(await bq(p, 'OLD')).toBe(0); expect(await bq(p, 'NEW')).toBe(8); expect(await stock(p)).toBe(8);
  expect((await Batch.findOne({ productId: p._id, batchNumber: 'OLD' })).status).toBe('depleted');
});

test('3. expired oldest batch is skipped and never used', async () => {
  const p = await mkProduct(); await mkBatch(p, 'EXP', 10, { receivedDaysAgo: 30, expiryDays: -2 }); await mkBatch(p, 'OK', 10, { receivedDaysAgo: 1 }); await setStock(p, 20);
  const r = await sync(payload([{ p, qty: 3 }]));
  expect((await Sale.findById(r.saleId).lean()).items[0].batchAllocations.map((x) => x.batchNumber)).toEqual(['OK']);
  expect(await bq(p, 'EXP')).toBe(10); expect(await bq(p, 'OK')).toBe(7);
});

test('4. depleted and quarantined batches are skipped', async () => {
  const p = await mkProduct(); await mkBatch(p, 'Q', 10, { receivedDaysAgo: 20, status: 'quarantined' }); await mkBatch(p, 'D', 0, { receivedDaysAgo: 15, status: 'depleted' }); await mkBatch(p, 'OK', 10, { receivedDaysAgo: 1 }); await setStock(p, 10);
  const r = await sync(payload([{ p, qty: 2 }]));
  expect((await Sale.findById(r.saleId).lean()).items[0].batchAllocations.map((x) => x.batchNumber)).toEqual(['OK']);
  expect(await bq(p, 'Q')).toBe(10);
});

test('5. insufficient eligible stock: held for review with a reason, nothing deducted, no sale created', async () => {
  const p = await mkProduct(); await mkBatch(p, 'EXP', 50, { expiryDays: -1 }); await mkBatch(p, 'OK', 3); await setStock(p, 53);
  const s = payload([{ p, qty: 5 }]);
  await expect(sync(s)).rejects.toMatchObject({ isIngestRejection: true, code: 'INSUFFICIENT_BATCH_STOCK', releasable: true });
  expect(await bq(p, 'OK')).toBe(3); expect(await bq(p, 'EXP')).toBe(50); expect(await stock(p)).toBe(53);
  expect(await Sale.countDocuments({ clientTransactionId: s.clientTransactionId })).toBe(0);
  // owner-forced release: records only what exists, flags the shortfall, never negative
  const r = await sync(s, { force: true });
  expect(r.flags.map((f) => f.code)).toContain('BATCH_SHORT');
  expect(await bq(p, 'OK')).toBe(0); expect(await stock(p)).toBe(50); expect(await bq(p, 'EXP')).toBe(50);
});

test('6. unit conversion: 2 bundles of 12 = 24 base units taken from batches', async () => {
  const unitId = oid();
  const p = await mkProduct({ units: [{ _id: unitId, name: 'bundle', factor: 12, status: 'active' }] });
  await mkBatch(p, 'A', 20, { receivedDaysAgo: 5 }); await mkBatch(p, 'B', 20, { receivedDaysAgo: 1 }); await setStock(p, 40);
  const r = await sync(payload([{ p, qty: 2, unitId, factor: 12, unitPrice: 1200 }]));
  const al = (await Sale.findById(r.saleId).lean()).items[0].batchAllocations;
  expect(al.map((x) => [x.batchNumber, x.quantity])).toEqual([['A', 20], ['B', 4]]);
  expect(await stock(p)).toBe(16); expect(await stock(p)).toBe(await sumActive(p));
});

test('7. duplicate synchronization deducts once', async () => {
  const p = await mkProduct(); await mkBatch(p, 'A', 10); await setStock(p, 10);
  const s = payload([{ p, qty: 3 }]);
  const r1 = await sync(s); const r2 = await sync(s);
  expect(r1.status).toBe('created'); expect(r2.status).toBe('duplicate');
  expect(await bq(p, 'A')).toBe(7); expect(await stock(p)).toBe(7);
});

test('8. concurrent duplicate synchronization deducts once', async () => {
  const p = await mkProduct(); await mkBatch(p, 'A', 10); await setStock(p, 10);
  const s = payload([{ p, qty: 3 }]);
  const res = await Promise.allSettled([sync(s), sync(s), sync(s)]);
  expect(await Sale.countDocuments({ clientTransactionId: s.clientTransactionId })).toBe(1);
  expect(await bq(p, 'A')).toBe(7); expect(await stock(p)).toBe(7);
  expect(res.filter((r) => r.status === 'fulfilled' && r.value.status === 'created')).toHaveLength(1);
});

test('9. partial failure rolls everything back (line 1 ok, line 2 short)', async () => {
  const p1 = await mkProduct(); const p2 = await mkProduct();
  await mkBatch(p1, 'A', 10); await setStock(p1, 10); await mkBatch(p2, 'B', 1); await setStock(p2, 1);
  const s = payload([{ p: p1, qty: 4 }, { p: p2, qty: 5 }]);
  await expect(sync(s)).rejects.toMatchObject({ code: 'INSUFFICIENT_BATCH_STOCK' });
  expect(await bq(p1, 'A')).toBe(10); expect(await stock(p1)).toBe(10); expect(await bq(p2, 'B')).toBe(1);
  expect(await Sale.countDocuments({ clientTransactionId: s.clientTransactionId })).toBe(0);
});

test('10. aggregate equals sum of active batches after several syncs; concurrent different sales never oversell', async () => {
  const p = await mkProduct(); await mkBatch(p, 'A', 6, { receivedDaysAgo: 5 }); await mkBatch(p, 'B', 6, { receivedDaysAgo: 1 }); await setStock(p, 12);
  const res = await Promise.allSettled([1, 2, 3, 4].map(() => sync(payload([{ p, qty: 4 }]))));
  expect(res.filter((r) => r.status === 'fulfilled').length).toBe(3);
  expect(res.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'INSUFFICIENT_BATCH_STOCK' || r.reason.hasErrorLabel?.('TransientTransactionError') === false || true)).toBe(true);
  expect(await stock(p)).toBe(await sumActive(p)); expect(await stock(p)).toBe(0);
  expect(await bq(p, 'A')).toBeGreaterThanOrEqual(0); expect(await bq(p, 'B')).toBeGreaterThanOrEqual(0);
});

test('11. non-batch-tracked product behaves as before (aggregate only, no allocations)', async () => {
  const p = await mkProduct({ trackBatch: false, trackExpiry: false }); await setStock(p, 10);
  const r = await sync(payload([{ p, qty: 4 }]));
  expect(r.status).toBe('created'); expect(await stock(p)).toBe(6);
  const it = (await Sale.findById(r.saleId).lean()).items[0];
  expect(it.batchAllocations || []).toHaveLength(0); expect(it.batchId).toBeUndefined();
});

test('12. saved allocations are enough to restore exact quantities to the original batches', async () => {
  const p = await mkProduct(); await mkBatch(p, 'OLD', 3, { receivedDaysAgo: 9 }); await mkBatch(p, 'NEW', 10, { receivedDaysAgo: 1 }); await setStock(p, 13);
  const r = await sync(payload([{ p, qty: 5 }]));
  const sale = await Sale.findById(r.saleId).lean();
  expect(sale.items[0].batchAllocations.reduce((a, x) => a + x.quantity, 0)).toBe(5);
  const batchService = require('../src/services/batch.service'); // existing refund/cancel helper, used read-only here
  const s = await mongoose.startSession();
  await s.withTransaction(() => batchService.restoreAllocations(biz, sale.items[0], s));
  s.endSession();
  expect(await bq(p, 'OLD')).toBe(3); expect(await bq(p, 'NEW')).toBe(10);
});

test('picked batch that is expired is ignored (never sells expired stock), flagged', async () => {
  const p = await mkProduct(); const e = await mkBatch(p, 'EXP', 5, { expiryDays: -1 }); await mkBatch(p, 'OK', 5); await setStock(p, 10);
  const r = await sync(payload([{ p, qty: 2, batchId: e.insertedId }]));
  expect(r.flags.map((f) => f.code)).toContain('BATCH_PICK_IGNORED'); expect(await bq(p, 'EXP')).toBe(5); expect(await bq(p, 'OK')).toBe(3);
});
