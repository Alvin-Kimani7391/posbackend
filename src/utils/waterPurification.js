/**
 * Pure purification maths (no database, no framework) so it can be unit-tested on its own.
 * All water is integer millilitres. The configured yield (e.g. 3 L in -> 2 L out) gives the EXPECTED output; the operator always
 * enters the ACTUAL output, and the difference is the variance.
 */
const EPS = 1e-9;

/** expected output for `inputMl` at the configured yield. */
const expectedOutputMl = (inputMl, stdInputMl, stdOutputMl) => (stdInputMl > 0 ? Math.round((inputMl * stdOutputMl) / stdInputMl) : 0);

function evaluateBatch({ inputMl, actualOutputMl, stdInputMl, stdOutputMl, maxVariancePercent }) {
  const expectedMl = expectedOutputMl(inputMl, stdInputMl, stdOutputMl);
  const varianceMl = actualOutputMl - expectedMl; // negative = less clean water than the yield predicts
  const toleranceMl = Math.round((expectedMl * (maxVariancePercent || 0)) / 100);
  const exceedsTolerance = Math.abs(varianceMl) > (expectedMl * (maxVariancePercent || 0)) / 100 + EPS;
  return {
    expectedOutputMl: expectedMl,
    varianceMl,
    variancePercent: expectedMl > 0 ? Math.round((varianceMl / expectedMl) * 10000) / 100 : 0,
    toleranceMl,
    exceedsTolerance,
    lossMl: inputMl - actualOutputMl,               // water that did not come out as clean water
    standardLossMl: inputMl - expectedMl,           // the loss the yield already allows for
    excessLossMl: Math.max(0, expectedMl - actualOutputMl),
    gainMl: Math.max(0, actualOutputMl - expectedMl),
  };
}

module.exports = { expectedOutputMl, evaluateBatch };
