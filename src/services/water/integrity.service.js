/**
 * PHASE 12 - integrity checks. Read-only. Proves, from the immutable ledgers, that every cached balance is right:
 * tanks, finished-goods lots, raw materials, sale payments / cost, bottled stock vs sales, refill water vs sales, customer balances. Nothing is "fixed" here.
 */
const WaterTank = require('../../models/WaterTank');
const WaterMovement = require('../../models/WaterMovement');
const FinishedLot = require('../../models/FinishedLot');
const FinishedMovement = require('../../models/FinishedMovement');
const WaterMaterial = require('../../models/WaterMaterial');
const MaterialMovement = require('../../models/MaterialMovement');
const WaterSale = require('../../models/WaterSale');
const WaterCustomer = require('../../models/WaterCustomer');
const WaterCustomerPayment = require('../../models/WaterCustomerPayment');
const WaterReceipt = require('../../models/WaterReceipt');
const WaterReceiptPayment = require('../../models/WaterReceiptPayment');
const MpesaTransaction = require('../../models/MpesaTransaction');
const { branchScope } = require('./tank.service');

const sg = (qty) => ({ $cond: [{ $eq: ['$direction', 'IN'] }, qty, { $multiply: [qty, -1] }] });
const check = (name, problems) => ({ name, ok: problems.length === 0, problems: problems.slice(0, 50), problemCount: problems.length });

async function run(businessId, user, q) {
  const scope = branchScope(user, q.branchId); const m = { businessId, ...scope };
  const [tanks, tankMv, lots, lotMv, mats, matMv, sales, fMvSales, wMvSales, custs, custPay] = await Promise.all([
    WaterTank.find(m).lean(), WaterMovement.aggregate([{ $match: m }, { $group: { _id: '$tankId', net: { $sum: sg('$quantityMl') } } }]),
    FinishedLot.find(m).lean(), FinishedMovement.aggregate([{ $match: m }, { $group: { _id: '$lotId', net: { $sum: sg('$quantityUnits') }, val: { $sum: sg('$valueCents') } } }]),
    WaterMaterial.find(m).lean(), MaterialMovement.aggregate([{ $match: m }, { $group: { _id: '$materialId', net: { $sum: sg('$quantityM') } } }]),
    WaterSale.find(m).lean(),
    FinishedMovement.aggregate([{ $match: { ...m, sourceType: 'WaterSale' } }, { $group: { _id: '$sourceId', net: { $sum: { $cond: [{ $eq: ['$direction', 'OUT'] }, '$quantityUnits', { $multiply: ['$quantityUnits', -1] }] } } } }]),
    WaterMovement.aggregate([{ $match: { ...m, sourceType: 'WaterSale' } }, { $group: { _id: '$sourceId', net: { $sum: { $cond: [{ $eq: ['$direction', 'OUT'] }, '$quantityMl', { $multiply: ['$quantityMl', -1] }] } } } }]),
    WaterCustomer.find(m).lean(), WaterCustomerPayment.aggregate([{ $match: m }, { $group: { _id: '$customerId', cents: { $sum: '$amountCents' } } }]),
  ]);
  const map = (a, k = '_id') => new Map(a.map((x) => [String(x[k]), x]));
  const TM = map(tankMv); const LM = map(lotMv); const MM = map(matMv); const FS = map(fMvSales); const WS = map(wMvSales); const CP = map(custPay);
  const c1 = []; for (const t of tanks) { const net = (TM.get(String(t._id)) || { net: 0 }).net; if (net !== t.currentMl) c1.push(`Tank ${t.name}: balance ${t.currentMl} ml but ledger says ${net} ml`); if (t.currentMl < 0 || t.currentMl > t.capacityMl) c1.push(`Tank ${t.name}: balance outside 0..capacity`); if ((t.heldMl || 0) > t.currentMl) c1.push(`Tank ${t.name}: held water exceeds balance`); }
  const c2 = []; for (const l of lots) { const x = LM.get(String(l._id)) || { net: 0, val: 0 }; if (x.net !== l.qtyUnits || x.val !== l.valueCents) c2.push(`Lot ${l.batchNo} @ ${l.location}: ${l.qtyUnits} units / ${l.valueCents}c vs ledger ${x.net} / ${x.val}c`); }
  const c3 = []; for (const x of mats) { const net = (MM.get(String(x._id)) || { net: 0 }).net; if (x.currentQtyM !== undefined && net !== x.currentQtyM) c3.push(`Material ${x.name}: balance ${x.currentQtyM} vs ledger ${net}`); }
  const c4 = []; const c5 = []; const c6 = []; const owed = new Map();
  for (const s of sales) {
    const pay = s.payments.reduce((a, p) => a + p.amountCents, 0); if (pay !== s.totalCents) c4.push(`${s.saleNo}: payments ${pay} != total ${s.totalCents}`);
    const cost = s.lines.reduce((a, l) => a + l.costCents, 0); if (cost !== s.costCents) c4.push(`${s.saleNo}: line costs ${cost} != cost ${s.costCents}`);
    if (s.totalCents !== s.lines.reduce((a, l) => a + l.lineTotalCents, 0)) c4.push(`${s.saleNo}: lines do not add up to the total`);
    const expUnits = s.lines.filter((l) => l.kind === 'BOTTLED').reduce((a, l) => a + l.quantity - l.returnedUnits, 0); const gotUnits = (FS.get(String(s._id)) || { net: 0 }).net;
    if (expUnits !== gotUnits) c5.push(`${s.saleNo}: ${expUnits} bottled unit(s) should be out of stock, ledger shows ${gotUnits}`);
    const expMl = s.status === 'COMPLETED' || !(s.voided && s.voided.waterRestored) ? s.refillLitresMl : 0; const gotMl = (WS.get(String(s._id)) || { net: 0 }).net;
    if (expMl !== gotMl) c6.push(`${s.saleNo}: ${expMl} ml of refill water should be out of the tanks, ledger shows ${gotMl}`);
    if (s.status === 'COMPLETED' && s.customerId) { const notes = (s.returns || []).filter((r) => r.refundMethod === 'CREDIT_NOTE').reduce((a, r) => a + r.valueCents, 0); owed.set(String(s.customerId), (owed.get(String(s.customerId)) || 0) + s.creditCents - notes); }
  }
  const c7 = []; for (const c of custs) { const exp = (owed.get(String(c._id)) || 0) - (CP.get(String(c._id)) || { cents: 0 }).cents; if (exp !== c.balanceCents) c7.push(`Customer ${c.name}: balance ${c.balanceCents}c but sales - payments = ${exp}c`); }
  const c8 = []; const mp = sales.flatMap((s) => s.payments.filter((p) => p.method === 'MPESA').map((p) => ({ s, p })));
  if (mp.length) { const txns = await MpesaTransaction.find({ businessId, reference: { $in: mp.map((x) => x.p.reference) } }).lean(); const T = new Map(txns.map((t) => [t.reference, t]));
    for (const { s, p } of mp) { const t = T.get(p.reference); if (!t) c8.push(`${s.saleNo}: M-Pesa ${p.reference} not found`); else if (t.status !== 'SUCCESS' || String(t.saleId) !== String(s._id) || t.amount !== p.amountCents) c8.push(`${s.saleNo}: M-Pesa ${p.reference} is not a confirmed payment consumed by this sale for ${p.amountCents}c`); } }
  const rcpt = await WaterReceipt.find({ businessId, ...scope, status: 'POSTED' }).select('receiptNo totalCostCents').lean(); const rp = await WaterReceiptPayment.aggregate([{ $match: m }, { $group: { _id: '$receiptId', c: { $sum: '$amountCents' } } }]); const RP = map(rp);
  const c9 = rcpt.filter((r) => ((RP.get(String(r._id)) || { c: 0 }).c) > r.totalCostCents).map((r) => `Delivery ${r.receiptNo}: paid more than it cost`);
  const checks = [check('Water tanks vs water ledger', c1), check('Finished-goods lots vs stock ledger', c2), check('Raw materials vs material ledger', c3), check('Sales: payments, line totals and cost add up', c4), check('Bottled stock deducted exactly as sold', c5), check('Refill water deducted exactly as sold', c6), check('Customer balances vs credit sales and payments', c7), check('Every M-Pesa sale payment is a confirmed PayHero payment used once', c8), check('Supplier payments never exceed the delivery cost', c9)];
  return { ranAt: new Date(), ok: checks.every((c) => c.ok), checks };
}
module.exports = { run };
