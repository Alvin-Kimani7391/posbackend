/** Pure carton / unit maths (no database) so it can be unit-tested alone. Stock is always whole single units. */
function cartonSplit(units, size) {
  if (!Number.isInteger(units) || units < 0 || !Number.isInteger(size) || size < 1) return { cartons: 0, loose: Math.max(0, units || 0) };
  return { cartons: Math.floor(units / size), loose: units % size };
}
/** units for a request of `{units, cartons}` using a carton size: 5 cartons of 24 + 10 loose = 130 units. */
function toUnits({ units = 0, cartons = 0 }, size) {
  if (![units, cartons].every((n) => Number.isInteger(n) && n >= 0)) return null;
  if (cartons > 0 && !(Number.isInteger(size) && size >= 1)) return null;
  return units + cartons * (size || 0);
}
/** share of a cumulative value for the slice (t0, t0+units] of `total` units: slices add up to the whole with no rounding drift. */
const sliceValue = (valueCents, total, t0, units) => (total > 0 ? Math.round(valueCents * (t0 + units) / total) - Math.round(valueCents * t0 / total) : 0);
module.exports = { cartonSplit, toUnits, sliceValue };
