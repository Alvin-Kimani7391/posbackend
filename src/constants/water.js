/**
 * Water bottling & refilling module constants.
 *
 * STORAGE RULES (never break these):
 *  - Water is stored as INTEGER MILLILITRES (`...Ml`). The API speaks litres (up to 3 decimals = 1 ml), so a 500 ml sale can
 *    never drift through rounding. Convert only at the boundary (utils/waterUnits.js).
 *  - Money is stored as INTEGER cents, as everywhere else (utils/money.js).
 *  - A tank balance is only ever changed by services/water/ledger.service.js#postMovement, which writes an immutable
 *    WaterMovement for every change. Nothing else may edit WaterTank.currentMl.
 */
const TANK_KINDS = ['RAW', 'PURIFIED', 'HOLDING']; // RAW = untreated, PURIFIED = clean-water store, HOLDING = production holding tank
const TANK_STATES = ['EMPTY', 'CRITICAL', 'LOW', 'OK', 'NEAR_FULL', 'FULL'];

// Movement types. Phase 2 posts the first group; the rest are reserved so later phases (purification, refill, production)
// can post through the same ledger without a schema change.
const MOVEMENT_TYPES = [
  'OPENING', 'RECEIPT', 'RECEIPT_REVERSAL', 'TRANSFER_IN', 'TRANSFER_OUT', 'ADJUSTMENT_IN', 'ADJUSTMENT_OUT',
  'PURIFICATION_OUT', 'PURIFICATION_IN', 'REFILL_ISSUE', 'PRODUCTION_ISSUE',
  // Phase 3: undoing a purification batch. Separate types (not a negative PURIFICATION_*) so period totals stay readable.
  'PURIFICATION_REVERSAL_IN', 'PURIFICATION_REVERSAL_OUT',
  // Phase 4: clean water the quality check refused to release leaves the purified tank (a recorded loss, never silently deleted).
  'PURIFICATION_QC_REJECT',
  // Phase 7: water put back into the tank when a production batch is reversed.
  'PRODUCTION_REVERSAL',
  // Phase 9: water put back in the tank when a refill sale is voided before the water was dispensed.
  'REFILL_REVERSAL',
];
const MOVEMENT_DIRECTION = {
  OPENING: 'IN', RECEIPT: 'IN', RECEIPT_REVERSAL: 'OUT', TRANSFER_IN: 'IN', TRANSFER_OUT: 'OUT',
  ADJUSTMENT_IN: 'IN', ADJUSTMENT_OUT: 'OUT', PURIFICATION_OUT: 'OUT', PURIFICATION_IN: 'IN',
  REFILL_ISSUE: 'OUT', PRODUCTION_ISSUE: 'OUT',
  PURIFICATION_REVERSAL_IN: 'IN',   // untreated water goes BACK into the raw tank
  PURIFICATION_REVERSAL_OUT: 'OUT', // purified water is taken back OUT of the purified tank
  PURIFICATION_QC_REJECT: 'OUT',    // batch failed quality control: its clean water is written off
  REFILL_REVERSAL: 'IN',            // a voided refill sale (water never dispensed) returns its water
  PRODUCTION_REVERSAL: 'IN',        // a reversed production batch returns its water to the tank
};
// Every movement must point at the transaction that caused it.
const SOURCE_TYPES = ['WaterTank', 'WaterReceipt', 'WaterTransfer', 'WaterAdjustment', 'PurificationBatch', 'WaterSale', 'ProductionBatch'];

const ADJUSTMENT_CATEGORIES = ['SPILLAGE', 'LEAK', 'EVAPORATION', 'THEFT', 'METER_ERROR', 'CORRECTION', 'OTHER'];
const READING_STATUSES = ['MATCHED', 'OPEN', 'ADJUSTED', 'DISMISSED'];
const WATER_SOURCES = ['SUPPLIER', 'BOREHOLE', 'MIXED', 'OTHER'];
const COSTING_METHODS = ['WEIGHTED_AVERAGE', 'FIFO'];
const RECEIPT_STATUSES = ['POSTED', 'REVERSED'];
const BATCH_STATUSES = ['POSTED', 'REVERSED'];
// Phase 4: quality release. A batch is PENDING until a test is recorded and an approver releases it; its water sits in the tank
// as "held" (WaterTank.heldMl) and cannot be sold, used in production or moved until released.
const QC_APPROVAL_STATUSES = ['NOT_REQUIRED', 'PENDING', 'APPROVED', 'REJECTED'];
const QC_TEST_STATUSES = ['NOT_REQUIRED', 'NOT_TESTED', 'PASSED', 'FAILED'];
const CONSUMABLE_UNITS = ['piece', 'litre', 'kg', 'g', 'ml', 'set', 'other'];
const LINE_STATUSES = ['active', 'inactive'];
const PERIODS = ['today', 'yesterday', 'week', 'month', 'custom'];

const MAX_LITRES = 10_000_000; // sanity ceiling for any single quantity or tank
const MAX_CUSTOM_RANGE_DAYS = 366;

// Starting values only: every one is editable in Water Business Settings and nothing downstream hard-codes them.
const DEFAULT_PURIFICATION = { inputMl: 3000, outputMl: 2000, maxVariancePercent: 5, costPerBatchCents: 0 }; // 3 L in -> 2 L out
const DEFAULT_BOTTLE_SIZES = [
  { key: '500ml', label: '500 ml', volumeMl: 500, cartonSize: 24, active: true },
  { key: '1l', label: '1 litre', volumeMl: 1000, cartonSize: 12, active: true },
  { key: '1_5l', label: '1.5 litres', volumeMl: 1500, cartonSize: 12, active: true },
  { key: '5l', label: '5 litres', volumeMl: 5000, cartonSize: 4, active: true },
  { key: '20l', label: '20 litres', volumeMl: 20000, cartonSize: 4, active: true },
];
const DEFAULT_TANK_THRESHOLDS = { lowPercent: 20, criticalPercent: 10, nearFullPercent: 90 };

module.exports = {
  TANK_KINDS, TANK_STATES, MOVEMENT_TYPES, MOVEMENT_DIRECTION, SOURCE_TYPES, ADJUSTMENT_CATEGORIES, READING_STATUSES,
  WATER_SOURCES, COSTING_METHODS, RECEIPT_STATUSES, BATCH_STATUSES, QC_APPROVAL_STATUSES, QC_TEST_STATUSES, CONSUMABLE_UNITS, LINE_STATUSES, PERIODS, MAX_LITRES, MAX_CUSTOM_RANGE_DAYS,
  DEFAULT_PURIFICATION, DEFAULT_BOTTLE_SIZES, DEFAULT_TANK_THRESHOLDS,
};
