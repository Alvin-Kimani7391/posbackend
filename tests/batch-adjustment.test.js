'use strict';
/**
 * Stage 2 tests: batch-specific manual stock adjustments.
 * Runs against in-memory fakes of the Mongoose models (no database). The fakes implement only the operators the code
 * under test uses; runTx() models the transaction (state is restored if anything throws).
 */
const mockStore = { batches: [], inv: [], movements: [], audits: [], markers: [], product: null, seq: 0, allowNeg: false, perm: true };
const mockId = (p) => `${p}${++mockStore.seq}`;
const mockMatch = (doc, filter) => Object.entries(filter).every(([k, v]) => {
  if (k === '$expr') { const need = v.$gte[1]; return doc.quantity - (doc.reservedQuantity || 0) >= need; }
  if (k === '$or') return v.some((f) => mockMatch(doc, f));
  const a = doc[k];
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('$ne' in v) return a !== v.$ne;
    if ('$gte' in v) return a >= v.$gte;
    if ('$gt' in v) return a > v.$gt;
    if ('$exists' in v) return (a !== undefined) === v.$exists;
  }
  if (v === null) return a == null;
  return String(a) === String(v);
});
const mockQ = (fn) => { const q = { session: () => q, select: () => q, lean: () => q, then: (res, rej) => Promise.resolve().then(fn).then(res, rej) }; return q; };
const mockWrap = (doc) => (doc ? Object.assign(doc, { save: async () => doc }) : null);

jest.mock('../src/models/Batch', () => ({
  findOne: (f) => mockQ(() => mockWrap(mockStore.batches.find((d) => mockMatch(d, f)) || null)),
  findOneAndUpdate: async (f, u, o = {}) => {
    let d = mockStore.batches.find((x) => mockMatch(x, f));
    if (!d && o.upsert) {
      d = { _id: mockId('b'), quantity: 0, status: 'active' };
      for (const [k, v] of Object.entries(f)) if (!(v && typeof v === 'object')) d[k] = v;
      Object.assign(d, u.$setOnInsert || {});
      mockStore.batches.push(d);
    }
    if (!d) return null;
    if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) d[k] = (d[k] || 0) + v;
    return mockWrap(d);
  },
  updateOne: async (f, u) => { const d = mockStore.batches.find((x) => mockMatch(x, f)); if (d && u.$set) Object.assign(d, u.$set); },
  aggregate: (pipe) => mockQ(() => {
    const m = pipe[0].$match;
    const sum = mockStore.batches.filter((d) => mockMatch(d, m)).reduce((s, d) => s + d.quantity, 0);
    return [{ _id: null, qty: sum }];
  }),
}));
jest.mock('../src/models/BranchInventory', () => ({
  findOne: (f) => mockQ(() => mockStore.inv.find((d) => mockMatch(d, f)) || null),
  findOneAndUpdate: async (f, u, o = {}) => {
    let d = mockStore.inv.find((x) => mockMatch(x, f));
    if (!d && o.upsert) { d = { _id: mockId('i'), quantity: 0, reservedQuantity: 0, ...Object.fromEntries(Object.entries(f).filter(([, v]) => !(v && typeof v === 'object'))) }; mockStore.inv.push(d); }
    if (!d) return null;
    for (const [k, v] of Object.entries(u.$inc || {})) d[k] = (d[k] || 0) + v;
    return d;
  },
}));
jest.mock('../src/models/WarehouseInventory', () => ({}));
jest.mock('../src/models/InventoryMovement', () => ({ create: async ([doc]) => { mockStore.movements.push(doc); return [doc]; } }));
jest.mock('../src/models/AuditLog', () => ({ create: async ([doc]) => { mockStore.audits.push(doc); return [doc]; } }));
jest.mock('../src/models/Business', () => ({ findById: () => mockQ(() => ({ settings: { allowNegativeStock: mockStore.allowNeg }, featureSettings: {} })) }));
jest.mock('../src/models/User', () => ({ findOne: async () => ({ _id: 'user1', name: 'Cashier', status: 'active' }) }));
jest.mock('../src/models/OfflineStockEvent', () => {
  const dupe = () => Object.assign(new Error('E11000 duplicate key'), { code: 11000, keyPattern: { businessId: 1, deviceId: 1, clientEventId: 1 } });
  const same = (m, d) => m.businessId === d.businessId && m.deviceId === d.deviceId && m.clientEventId === d.clientEventId;
  return {
    exists: async (k) => (mockStore.markers.some((m) => same(m, k)) ? { _id: 1 } : null),
    create: async ([doc]) => { if (mockStore.markers.some((m) => same(m, doc))) throw dupe(); mockStore.markers.push({ ...doc }); return [doc]; },
  };
});
jest.mock('../src/middleware/auth', () => ({ userHasPermission: () => mockStore.perm }));
jest.mock('../src/services/offline-sale.service', () => ({
  IngestRejection: class IngestRejection extends Error { constructor(code, message, opts) { super(message); this.code = code; this.opts = opts; this.isRejection = true; } },
}));
jest.mock('../src/models/Product', () => ({
  findOne: () => mockQ(() => mockStore.product),
  findById: () => ({ select: () => Promise.resolve(null) }),
}));
jest.mock('../src/models/ProductVariant', () => ({ findOne: () => mockQ(() => null) }));
jest.mock('../src/services/notification.service', () => ({ notifyStockLevel: async () => {} }));

const mongoose = require('mongoose');
const { adjustStock } = require('../src/services/inventory.service');
const { ingestStockAdjust } = require('../src/services/offline-stock.service');

// models the DB transaction used by the offline ingest and by online adjustStock: all-or-nothing
beforeAll(() => {
  jest.spyOn(mongoose, 'startSession').mockImplementation(async () => ({
    withTransaction: async (fn) => {
      const snap = snapshot(); const mv = mockStore.movements.length; const au = mockStore.audits.length;
      try { await fn(); } catch (e) { restore(snap); mockStore.movements.length = mv; mockStore.audits.length = au; throw e; }
    },
    endSession: () => {},
  }));
});

const B = 'biz1'; const BR = 'br1'; const U = 'user1'; const P = 'prod1';
const day = 86400000;
const future = new Date(Date.now() + 90 * day);
const past = new Date(Date.now() - 10 * day);

const addBatch = (over) => { const b = { _id: mockId('b'), businessId: B, branchId: BR, productId: P, variantId: null, location: 'RETAIL', batchNumber: 'X', quantity: 0, status: 'active', ...over }; mockStore.batches.push(b); return b; };
const snapshot = () => JSON.stringify({ b: mockStore.batches, i: mockStore.inv, m: mockStore.markers });
const restoreList = (list, saved) => { // in place, so test variables (b39, b40...) keep pointing at the same objects
  for (let i = list.length - 1; i >= 0; i--) if (!saved.find((x) => x._id === list[i]._id)) list.splice(i, 1);
  for (const x of saved) { const cur = list.find((d) => d._id === x._id); if (cur) { for (const k of Object.keys(cur)) if (typeof cur[k] !== 'function') delete cur[k]; Object.assign(cur, x); } else list.push(x); }
};
const restore = (s) => { const o = JSON.parse(s); restoreList(mockStore.batches, o.b); restoreList(mockStore.inv, o.i); mockStore.markers.splice(0, mockStore.markers.length, ...o.m); };
/** models the transaction: roll the stores back if the adjustment throws */
const run = async (args) => {
  const snap = snapshot(); const mv = mockStore.movements.length; const au = mockStore.audits.length;
  try { return await adjustStock(B, BR, U, { ...args, productId: P, session: {} }); } catch (e) { restore(snap); mockStore.movements.length = mv; mockStore.audits.length = au; throw e; }
};
const inv = () => mockStore.inv[0];
const activeSum = () => mockStore.batches.filter((b) => b.status === 'active').reduce((s, b) => s + b.quantity, 0);
const expectConsistent = () => expect(inv().quantity).toBe(activeSum());
const fails = async (args, code) => { await expect(run(args)).rejects.toMatchObject({ code }); };

let b39; let b40;
beforeEach(() => {
  mockStore.batches.length = 0; mockStore.inv.length = 0; mockStore.movements.length = 0; mockStore.audits.length = 0; mockStore.markers.length = 0; mockStore.allowNeg = false; mockStore.perm = true;
  mockStore.product = { _id: P, name: 'Paracetamol', trackBatch: true, trackExpiry: true };
  b39 = addBatch({ batchNumber: 'B39', quantity: 20, expiryDate: past });
  b40 = addBatch({ batchNumber: 'B40', quantity: 60, expiryDate: future });
  mockStore.inv.push({ _id: 'inv1', businessId: B, branchId: BR, productId: P, variantId: null, quantity: 80, reservedQuantity: 0 });
});

describe('removals', () => {
  test('Expired write-off of batch 39 only touches batch 39; batch 40 is untouched', async () => {
    const r = await run({ type: 'EXPIRED', quantity: 20, reason: 'Expired stock', batchId: b39._id });
    expect(b39.quantity).toBe(0); expect(b39.status).toBe('depleted');
    expect(b40.quantity).toBe(60); expect(inv().quantity).toBe(60);
    expect(r.batch).toMatchObject({ batchNumber: 'B39', previousQuantity: 20, newQuantity: 0 });
    expectConsistent();
  });
  test('partial removal (damaged) from batch 40 keeps both counters equal and the batch active', async () => {
    await run({ type: 'DAMAGE', quantity: 15, reason: 'Broken', batchId: b40._id });
    expect(b40.quantity).toBe(45); expect(b40.status).toBe('active'); expect(b39.quantity).toBe(20); expect(inv().quantity).toBe(65);
  });
  test('Lost and plain Remove also deduct the selected batch', async () => {
    await run({ type: 'LOST', quantity: 5, reason: 'Stolen', batchId: b40._id });
    await run({ type: 'ADJUSTMENT_OUT', quantity: 5, reason: 'Count', batchId: b40._id });
    expect(b40.quantity).toBe(50); expect(inv().quantity).toBe(70);
  });
  test('more than the batch holds is refused, even though total stock is enough; nothing changes', async () => {
    await fails({ type: 'ADJUSTMENT_OUT', quantity: 30, reason: 'x', batchId: b39._id }, 'INSUFFICIENT_BATCH_STOCK');
    expect(b39.quantity).toBe(20); expect(b40.quantity).toBe(60); expect(inv().quantity).toBe(80);
    expect(mockStore.movements).toHaveLength(0);
  });
  test('never deducts from another batch (no FEFO fallback)', async () => {
    await fails({ type: 'DAMAGE', quantity: 25, reason: 'x', batchId: b39._id }, 'INSUFFICIENT_BATCH_STOCK');
    expect(b40.quantity).toBe(60);
  });
  test('batch-tracked product without a batch is refused (no silent choice)', async () => {
    await fails({ type: 'ADJUSTMENT_OUT', quantity: 1, reason: 'x' }, 'BATCH_REQUIRED');
    expect(inv().quantity).toBe(80);
  });
  test('zero-stock batch cannot be removed from', async () => {
    const empty = addBatch({ batchNumber: 'EMPTY', quantity: 0, status: 'depleted' });
    await fails({ type: 'LOST', quantity: 1, reason: 'x', batchId: empty._id }, 'BATCH_NOT_ACTIVE');
    const zeroActive = addBatch({ batchNumber: 'ZERO', quantity: 0 });
    await fails({ type: 'LOST', quantity: 1, reason: 'x', batchId: zeroActive._id }, 'BATCH_EMPTY');
    expect(zeroActive.quantity).toBe(0); expect(inv().quantity).toBe(80);
  });
  test('quarantined batch and unknown / other-product batch are refused', async () => {
    const q = addBatch({ batchNumber: 'Q', quantity: 5, status: 'quarantined' });
    await fails({ type: 'LOST', quantity: 1, reason: 'x', batchId: q._id }, 'BATCH_NOT_ACTIVE');
    const other = addBatch({ batchNumber: 'OTHER', quantity: 9, productId: 'prodOther' });
    await fails({ type: 'LOST', quantity: 1, reason: 'x', batchId: other._id }, 'BATCH_NOT_FOUND');
  });
  test('"Expired" on a batch that has not expired is refused', async () => {
    await fails({ type: 'EXPIRED', quantity: 1, reason: 'x', batchId: b40._id }, 'BATCH_NOT_EXPIRED');
  });
  test('if the aggregate cannot take the change, the batch is rolled back too (drifted data)', async () => {
    inv().quantity = 10; // legacy drift: inventory below the batch
    await fails({ type: 'DAMAGE', quantity: 15, reason: 'x', batchId: b40._id }, 'INSUFFICIENT_STOCK');
    expect(b40.quantity).toBe(60); expect(inv().quantity).toBe(10);
  });
  test('explicit "no batch" removal only takes units that are outside every batch', async () => {
    inv().quantity = 90; // 10 unbatched
    await run({ type: 'ADJUSTMENT_OUT', quantity: 10, reason: 'legacy', unbatched: true });
    expect(inv().quantity).toBe(80); expect(b39.quantity + b40.quantity).toBe(80);
    await fails({ type: 'ADJUSTMENT_OUT', quantity: 1, reason: 'legacy', unbatched: true }, 'INSUFFICIENT_UNBATCHED_STOCK');
  });
});

describe('additions', () => {
  test('add to an existing batch raises batch and aggregate together', async () => {
    const r = await run({ type: 'ADJUSTMENT_IN', quantity: 10, reason: 'Found', batchId: b40._id });
    expect(b40.quantity).toBe(70); expect(inv().quantity).toBe(90);
    expect(r.batch).toMatchObject({ previousQuantity: 60, newQuantity: 70 });
    expectConsistent();
  });
  test('new batch needs a number and (for expiry products) an expiry date', async () => {
    await fails({ type: 'ADJUSTMENT_IN', quantity: 5, reason: 'x' }, 'BATCH_DETAILS_REQUIRED');
    await fails({ type: 'ADJUSTMENT_IN', quantity: 5, reason: 'x', batchNumber: 'NEW1' }, 'EXPIRY_REQUIRED');
    expect(mockStore.batches).toHaveLength(2); expect(inv().quantity).toBe(80);
  });
  test('new batch with details is created and the aggregate follows', async () => {
    const r = await run({ type: 'ADJUSTMENT_IN', quantity: 12, reason: 'Found', batchNumber: 'NEW1', expiryDate: future });
    const nb = mockStore.batches.find((b) => b.batchNumber === 'NEW1');
    expect(nb.quantity).toBe(12); expect(inv().quantity).toBe(92); expect(r.batch).toMatchObject({ previousQuantity: 0, newQuantity: 12 });
    expectConsistent();
  });
  test('adding to an existing number with a different expiry is refused and rolled back', async () => {
    await fails({ type: 'ADJUSTMENT_IN', quantity: 5, reason: 'x', batchNumber: 'B40', expiryDate: new Date(Date.now() + 400 * day) }, 'BATCH_EXPIRY_MISMATCH');
    expect(b40.quantity).toBe(60); expect(inv().quantity).toBe(80);
  });
  test('cannot add to an expired or quarantined batch, or without a batch', async () => {
    await fails({ type: 'ADJUSTMENT_IN', quantity: 1, reason: 'x', batchId: b39._id }, 'BATCH_EXPIRED');
    const q = addBatch({ batchNumber: 'Q', quantity: 5, status: 'quarantined', expiryDate: future });
    await fails({ type: 'ADJUSTMENT_IN', quantity: 1, reason: 'x', batchId: q._id }, 'BATCH_NOT_RECEIVABLE');
    await fails({ type: 'ADJUSTMENT_IN', quantity: 1, reason: 'x', unbatched: true }, 'BATCH_DETAILS_REQUIRED');
  });
  test('adding to a zero-stock (depleted) batch reactivates it', async () => {
    const dep = addBatch({ batchNumber: 'DEP', quantity: 0, status: 'depleted', expiryDate: future });
    await run({ type: 'ADJUSTMENT_IN', quantity: 4, reason: 'Found', batchId: dep._id });
    expect(dep.quantity).toBe(4); expect(dep.status).toBe('active'); expect(inv().quantity).toBe(84); expectConsistent();
  });
});

describe('records and consistency', () => {
  test('ledger row and audit log carry reason, user, quantity and before / after balances (batch + aggregate)', async () => {
    await run({ type: 'DAMAGE', quantity: 8, reason: 'Dropped crate', batchId: b40._id });
    expect(mockStore.movements[0]).toMatchObject({
      type: 'DAMAGE', quantity: -8, previousStock: 80, newStock: 72, reason: 'Dropped crate', performedBy: U,
      batchId: b40._id, batchNumber: 'B40', batchPreviousQuantity: 60, batchNewQuantity: 52,
    });
    expect(mockStore.audits[0]).toMatchObject({ userId: U, action: 'inventory.adjust' });
    expect(mockStore.audits[0].newValue).toMatchObject({ inventoryBefore: 80, inventoryAfter: 72, batch: { previousQuantity: 60, newQuantity: 52 } });
  });
  test('a sequence of mixed adjustments keeps aggregate == sum of active batches', async () => {
    await run({ type: 'ADJUSTMENT_IN', quantity: 10, reason: 'a', batchId: b40._id });
    await run({ type: 'EXPIRED', quantity: 20, reason: 'b', batchId: b39._id });
    await run({ type: 'LOST', quantity: 3, reason: 'c', batchId: b40._id });
    await run({ type: 'ADJUSTMENT_IN', quantity: 7, reason: 'd', batchNumber: 'N2', expiryDate: future });
    expect(inv().quantity).toBe(74); expectConsistent();
    expect(mockStore.batches.every((b) => b.quantity >= 0)).toBe(true);
  });
});

describe('products that are not batch-tracked', () => {
  beforeEach(() => { mockStore.product = { _id: P, name: 'Soap', trackBatch: false, trackExpiry: false }; mockStore.batches.length = 0; });
  test('adjust in / out works exactly as before, with no batch involved', async () => {
    const r = await run({ type: 'ADJUSTMENT_IN', quantity: 5, reason: 'Found' });
    await run({ type: 'DAMAGE', quantity: 3, reason: 'Broken' });
    expect(inv().quantity).toBe(82); expect(r.batch).toBeUndefined(); expect(mockStore.batches).toHaveLength(0);
    expect(mockStore.movements[1].batchId).toBeUndefined();
  });
  test('batch fields are rejected rather than ignored', async () => {
    await fails({ type: 'ADJUSTMENT_IN', quantity: 1, reason: 'x', batchNumber: 'Z' }, 'BATCH_NOT_TRACKED');
  });
});

describe('request validation', () => {
  const { adjustStockSchema } = require('../src/validators/inventory.validator');
  const oid = '507f1f77bcf86cd799439011';
  const base = { branchId: oid, productId: oid, quantity: 2, reason: 'r' };
  test('accepts batchId for removals and batch details for additions', () => {
    expect(adjustStockSchema.safeParse({ ...base, type: 'DAMAGE', batchId: oid }).success).toBe(true);
    expect(adjustStockSchema.safeParse({ ...base, type: 'ADJUSTMENT_IN', batchNumber: 'N1', expiryDate: '2030-01-01' }).success).toBe(true);
  });
  test('rejects ambiguous combinations', () => {
    expect(adjustStockSchema.safeParse({ ...base, type: 'ADJUSTMENT_IN', batchId: oid, batchNumber: 'N1' }).success).toBe(false);
    expect(adjustStockSchema.safeParse({ ...base, type: 'LOST', batchNumber: 'N1' }).success).toBe(false);
    expect(adjustStockSchema.safeParse({ ...base, type: 'ADJUSTMENT_IN', unbatched: true }).success).toBe(false);
  });
  test('old requests without batch fields still validate', () => {
    expect(adjustStockSchema.safeParse({ ...base, type: 'ADJUSTMENT_OUT' }).success).toBe(true);
  });
});

describe('never negative, even when the business allows negative stock', () => {
  test('batch-tracked removal that the total cannot cover is refused and the batch is untouched', async () => {
    mockStore.allowNeg = true; inv().quantity = 10; // drifted: batch has 60, total 10
    await fails({ type: 'DAMAGE', quantity: 15, reason: 'x', batchId: b40._id }, 'INSUFFICIENT_STOCK');
    expect(b40.quantity).toBe(60); expect(inv().quantity).toBe(10);
  });
  test('removing the final units of a batch leaves exactly 0 / depleted, never below', async () => {
    await run({ type: 'LOST', quantity: 60, reason: 'all gone', batchId: b40._id });
    expect(b40.quantity).toBe(0); expect(b40.status).toBe('depleted'); expect(inv().quantity).toBe(20);
    await fails({ type: 'LOST', quantity: 1, reason: 'again', batchId: b40._id }, 'BATCH_NOT_ACTIVE');
    expectConsistent();
  });
});

describe('online duplicate submission (clientRequestId)', () => {
  const call = (extra) => adjustStock(B, BR, U, { productId: P, type: 'DAMAGE', quantity: 10, reason: 'Broken', batchId: b40._id, ...extra });
  test('the same request id applies once; the repeat is reported as a duplicate', async () => {
    const r1 = await call({ clientRequestId: 'req-12345678' });
    const r2 = await call({ clientRequestId: 'req-12345678' });
    expect(r1.batch.newQuantity).toBe(50); expect(r2).toEqual({ duplicate: true });
    expect(b40.quantity).toBe(50); expect(inv().quantity).toBe(70); expect(mockStore.movements).toHaveLength(1);
  });
  test('a failed attempt leaves no marker, so the corrected retry with the same id still applies', async () => {
    await expect(call({ clientRequestId: 'req-87654321', quantity: 500 })).rejects.toMatchObject({ code: 'INSUFFICIENT_BATCH_STOCK' });
    expect(mockStore.markers).toHaveLength(0);
    await call({ clientRequestId: 'req-87654321', quantity: 5 });
    expect(b40.quantity).toBe(55); expect(inv().quantity).toBe(75);
  });
});

describe('offline adjustments: synchronisation', () => {
  const device = { deviceId: 'dev1', branchId: BR, deviceCode: 'T1' };
  const sync = (event) => ingestStockAdjust({ business: { _id: B }, device, claims: { sub: U }, event: { productId: P, reason: 'Till adjustment', ...event } });

  test('an offline write-off keeps its batch id and details through synchronisation', async () => {
    const r = await sync({ clientEventId: 'ev1', quantity: 20, adjustType: 'EXPIRED', batchId: b39._id });
    expect(r.status).toBe('created');
    expect(b39.quantity).toBe(0); expect(b39.status).toBe('depleted'); expect(b40.quantity).toBe(60); expect(inv().quantity).toBe(60);
    expect(mockStore.movements[0]).toMatchObject({ type: 'EXPIRED', quantity: -20, batchId: b39._id, batchNumber: 'B39', batchPreviousQuantity: 20, batchNewQuantity: 0, previousStock: 80, newStock: 60, performedBy: U });
    expect(mockStore.movements[0].reason).toMatch(/Till adjustment \(offline, at till T1\)/);
    expectConsistent();
  });
  test('re-sending the same event does not apply it twice (duplicate synchronisation)', async () => {
    await sync({ clientEventId: 'ev2', quantity: 10, adjustType: 'DAMAGE', batchId: b40._id });
    const again = await sync({ clientEventId: 'ev2', quantity: 10, adjustType: 'DAMAGE', batchId: b40._id });
    const third = await sync({ clientEventId: 'ev2', quantity: 10, adjustType: 'DAMAGE', batchId: b40._id });
    expect(again.status).toBe('duplicate'); expect(third.status).toBe('duplicate');
    expect(b40.quantity).toBe(50); expect(inv().quantity).toBe(70); expect(mockStore.movements).toHaveLength(1); expect(mockStore.markers).toHaveLength(1);
    expectConsistent();
  });
  test('an offline addition can create a new batch', async () => {
    await sync({ clientEventId: 'ev3', quantity: 6, adjustType: 'ADJUSTMENT_IN', batchNumber: 'OFF1', expiryDate: future.toISOString() });
    expect(mockStore.batches.find((b) => b.batchNumber === 'OFF1').quantity).toBe(6); expect(inv().quantity).toBe(86); expectConsistent();
  });
  test('an offline removal the batch cannot cover is rejected for review: nothing moves, nothing taken from another batch, no marker', async () => {
    await expect(sync({ clientEventId: 'ev4', quantity: 30, adjustType: 'LOST', batchId: b39._id })).rejects.toMatchObject({ code: 'INSUFFICIENT_BATCH_STOCK', isRejection: true });
    expect(b39.quantity).toBe(20); expect(b40.quantity).toBe(60); expect(inv().quantity).toBe(80);
    expect(mockStore.markers).toHaveLength(0); expect(mockStore.movements).toHaveLength(0);
  });
  test('an offline event for a batch-tracked product with no batch is rejected, not guessed', async () => {
    await expect(sync({ clientEventId: 'ev5', quantity: 1, adjustType: 'ADJUSTMENT_OUT' })).rejects.toMatchObject({ code: 'BATCH_REQUIRED' });
    expect(inv().quantity).toBe(80);
  });
  test('an offline adjustment for a product without batch tracking syncs as before', async () => {
    mockStore.product = { _id: P, name: 'Soap', trackBatch: false, trackExpiry: false };
    const r = await sync({ clientEventId: 'ev6', quantity: 4, adjustType: 'DAMAGE' });
    expect(r.status).toBe('created'); expect(inv().quantity).toBe(76); expect(mockStore.movements[0].batchId).toBeUndefined();
  });
  test('a cashier without the adjust permission is rejected and nothing moves', async () => {
    mockStore.perm = false;
    await expect(sync({ clientEventId: 'ev7', quantity: 1, adjustType: 'DAMAGE', batchId: b40._id })).rejects.toMatchObject({ code: 'STOCK_NOT_PERMITTED' });
    expect(inv().quantity).toBe(80);
  });
  test('the sync schema carries the batch fields through validation', () => {
    const { stockAdjustSchema } = require('../src/validators/sync.validator');
    const oid = '507f1f77bcf86cd799439011';
    const r = stockAdjustSchema.safeParse({ type: 'STOCK_ADJUST', clientEventId: 'abcdefgh-1234', occurredAt: new Date().toISOString(), outboxSeq: 1, grant: 'g'.repeat(30), productId: oid, quantity: 3, adjustType: 'LOST', reason: 'r', batchId: oid, batchNumber: 'N1', unbatched: false });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ batchId: oid, batchNumber: 'N1', unbatched: false });
  });
});
