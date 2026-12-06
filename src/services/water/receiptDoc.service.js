/** Printable sale receipt: 80 mm thermal HTML (auto-prints from the app), plain text, or JSON. Everything shown is escaped. */
const WaterSale = require('../../models/WaterSale');
const Business = require('../../models/Business');
const ApiError = require('../../utils/ApiError');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { saleDto } = require('./sale.service');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const k = (n) => Number(n || 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
async function build(businessId, user, id) {
  const s = await WaterSale.findOne({ _id: id, businessId }); if (!s) throw ApiError.notFound('Sale not found', 'SALE_NOT_FOUND'); assertBranchAccess(user, s.branchId);
  const b = await Business.findById(businessId).lean(); const d = saleDto(s, false);
  return { business: { name: (b && b.name) || '', phone: (b && b.phone) || '', address: (b && b.address) || '', pin: (b && (b.kraPin || b.taxPin)) || '' },
    sale: { ...d, payments: s.payments.map((p) => ({ method: p.method, amount: p.amountCents / 100, reference: p.reference || '', receiptCode: p.receiptCode || '' })) } };
}
function text(r) {
  const L = []; const w = 40; const c = (t) => ' '.repeat(Math.max(0, Math.floor((w - t.length) / 2))) + t; const two = (a, b) => a.slice(0, w - b.length - 1).padEnd(w - b.length) + b;
  L.push(c(r.business.name), ...(r.business.phone ? [c(r.business.phone)] : []), ...(r.business.pin ? [c(`PIN ${r.business.pin}`)] : []), '-'.repeat(w), two(`Receipt ${r.sale.saleNo}`, new Date(r.sale.soldAt).toLocaleString('en-KE')));
  if (r.sale.customer) L.push(`Customer: ${r.sale.customer.name}`); L.push('-'.repeat(w));
  for (const l of r.sale.lines) { L.push(l.name + (l.kind === 'REFILL' ? ` (${l.litres} L)` : '')); L.push(two(`  ${l.quantity} x ${k(l.unitPrice)}`, k(l.total + l.discount))); if (l.discount) L.push(two('  discount', `-${k(l.discount)}`)); }
  L.push('-'.repeat(w), two('TOTAL', `KSh ${k(r.sale.total)}`)); for (const p of r.sale.payments) L.push(two(p.method + (p.receiptCode ? ` ${p.receiptCode}` : p.reference ? ` ${p.reference}` : ''), k(p.amount)));
  if (r.sale.onCredit) L.push(two('On credit', k(r.sale.onCredit))); if (r.sale.status === 'VOIDED') L.push(c('*** VOIDED ***')); L.push('-'.repeat(w), c('Thank you!')); return L.join('\n');
}
function html(r) {
  const rows = r.sale.lines.map((l) => `<tr><td colspan="2"><b>${esc(l.name)}</b>${l.kind === 'REFILL' ? ` <small>(${esc(l.litres)} L)</small>` : ''}</td></tr><tr><td>${esc(l.quantity)} x ${k(l.unitPrice)}</td><td class="r">${k(l.total + l.discount)}</td></tr>${l.discount ? `<tr><td>Discount</td><td class="r">-${k(l.discount)}</td></tr>` : ''}`).join('');
  const pays = r.sale.payments.map((p) => `<tr><td>${esc(p.method)}${p.receiptCode ? ' ' + esc(p.receiptCode) : p.reference ? ' ' + esc(p.reference) : ''}</td><td class="r">${k(p.amount)}</td></tr>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(r.sale.saleNo)}</title><style>@page{size:80mm auto;margin:3mm}body{font:12px/1.35 monospace;width:74mm;margin:0 auto;color:#000}h1{font-size:15px;text-align:center;margin:0}p{text-align:center;margin:2px 0}table{width:100%;border-collapse:collapse}td{padding:1px 0;vertical-align:top}.r{text-align:right}hr{border:0;border-top:1px dashed #000;margin:6px 0}.t{font-size:14px;font-weight:700}.v{text-align:center;font-weight:700;border:2px solid #000;margin:6px 0;padding:3px}</style></head><body>
<h1>${esc(r.business.name)}</h1>${r.business.address ? `<p>${esc(r.business.address)}</p>` : ''}${r.business.phone ? `<p>${esc(r.business.phone)}</p>` : ''}${r.business.pin ? `<p>PIN ${esc(r.business.pin)}</p>` : ''}<hr>
<table><tr><td>${esc(r.sale.saleNo)}</td><td class="r">${esc(new Date(r.sale.soldAt).toLocaleString('en-KE'))}</td></tr></table>${r.sale.customer ? `<p style="text-align:left">Customer: ${esc(r.sale.customer.name)}</p>` : ''}<hr>
<table>${rows}</table><hr><table><tr class="t"><td>TOTAL</td><td class="r">KSh ${k(r.sale.total)}</td></tr>${pays}${r.sale.onCredit ? `<tr><td>On credit</td><td class="r">${k(r.sale.onCredit)}</td></tr>` : ''}</table>${r.sale.status === 'VOIDED' ? '<div class="v">VOIDED</div>' : ''}<hr><p>Thank you!</p><script>window.onload=function(){setTimeout(function(){window.print()},250)}</script></body></html>`;
}
module.exports = { build, text, html };
