/** Water unit helpers. Stored as integer millilitres; the API speaks litres (max 3 decimals). */
const ML_PER_L = 1000;

const litresToMl = (l) => Math.round((Number(l) || 0) * ML_PER_L);
const mlToLitres = (ml) => Math.round(Number(ml) || 0) / ML_PER_L;
/** true when a litre value has no more than 3 decimal places (i.e. is a whole number of millilitres). */
const isWholeMl = (l) => { const n = Number(l) * ML_PER_L; return Number.isFinite(n) && Math.abs(n - Math.round(n)) < 1e-6; };

/** value in cents held in `ml` of water -> cost per litre in decimal currency, 4 dp (0.5455). null when there is no water. */
function costPerLitre(valueCents, ml) {
  if (!ml || ml <= 0) return null;
  return Math.round(((Number(valueCents) || 0) / 100) / (ml / ML_PER_L) * 10000) / 10000;
}
/** whole-number share of a value: round(value * part / whole). Safe for whole = 0. */
const shareOf = (value, part, whole) => (whole > 0 ? Math.round((Number(value) || 0) * part / whole) : 0);
const percentOf = (part, whole, dp = 1) => (whole > 0 ? Math.round((part / whole) * 100 * 10 ** dp) / 10 ** dp : 0);

module.exports = { ML_PER_L, litresToMl, mlToLitres, isWholeMl, costPerLitre, shareOf, percentOf };
