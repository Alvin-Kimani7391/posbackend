/**
 * Water module phase 7: production (bottling) batches.
 * Flow: DRAFT -> APPROVED (water + materials verified) -> IN_PROGRESS -> INSPECTION (actual consumption posted) -> COMPLETED (accepted / rejected units).
 * Stock moves in ONE step only: recording actual consumption. Accepted units wait for phase 8 (finished goods) to be transferred into saleable stock.
 */
const BATCH_STATUSES = ['DRAFT', 'APPROVED', 'IN_PROGRESS', 'INSPECTION', 'COMPLETED', 'CANCELLED', 'REVERSED'];
const CANCELLABLE = ['DRAFT', 'APPROVED', 'IN_PROGRESS']; // nothing has been consumed yet in these states
const MAX_UNITS = 1_000_000;
module.exports = { BATCH_STATUSES, CANCELLABLE, MAX_UNITS };
