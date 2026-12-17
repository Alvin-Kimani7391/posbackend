/** Material quantities: integer thousandths of a unit (1 piece = 1000). The API speaks plain quantities with up to 3 decimals. */
const SCALE = 1000;
const qtyToM = (q) => Math.round((Number(q) || 0) * SCALE);
const mToQty = (m) => Math.round(Number(m) || 0) / SCALE;
const isWholeM = (q) => { const n = Number(q) * SCALE; return Number.isFinite(n) && Math.abs(n - Math.round(n)) < 1e-6; };
/** money for `qM` thousandths at `unitCents` per whole unit */
const lineCents = (qM, unitCents) => Math.round((qM * unitCents) / SCALE);
const shareOf = (value, part, whole) => (whole > 0 ? Math.round((Number(value) || 0) * part / whole) : 0);
/** cost per stock unit in decimal currency, 4 dp; null when none in stock */
const unitCost = (valueCents, qM) => (qM > 0 ? Math.round(((Number(valueCents) || 0) / 100) / (qM / SCALE) * 10000) / 10000 : null);
module.exports = { SCALE, qtyToM, mToQty, isWholeM, lineCents, shareOf, unitCost };
