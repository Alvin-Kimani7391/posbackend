/** Pure money maths for sales (no database), unit-tested on their own. All values are integer cents. */
/** split `total` across weights with no rounding drift: the shares always add up to exactly `total` */
function allocateProportional(total, weights) {
  const w = weights.reduce((s, x) => s + x, 0); if (!weights.length) return []; if (w <= 0) return weights.map((_, i) => (i === weights.length - 1 ? total : 0));
  let acc = 0; let given = 0;
  return weights.map((x, i) => { acc += x; const upto = i === weights.length - 1 ? total : Math.round(total * acc / w); const share = upto - given; given = upto; return share; });
}
/** payments must cover the total exactly. CREDIT is the unpaid part; everything else is money received. */
function splitPayments(payments, total) {
  const list = (payments || []).filter((p) => p.amountCents > 0);
  const sum = list.reduce((s, p) => s + p.amountCents, 0);
  const err = (m, c) => { const ApiError = require('./ApiError'); return ApiError.badRequest(m, c); };
  if (total === 0 && sum === 0) return { payments: [], paidCents: 0, creditCents: 0 };
  if (sum !== total) throw err(`Payments (${sum / 100}) must equal the sale total (${total / 100})`, 'PAYMENT_MISMATCH');
  for (const p of list) if (p.method === 'MPESA' && !p.reference) throw err('An M-Pesa payment needs its transaction code', 'MPESA_REFERENCE_REQUIRED');
  const credit = list.filter((p) => p.method === 'CREDIT').reduce((s, p) => s + p.amountCents, 0);
  return { payments: list, paidCents: sum - credit, creditCents: credit };
}
module.exports = { allocateProportional, splitPayments };
