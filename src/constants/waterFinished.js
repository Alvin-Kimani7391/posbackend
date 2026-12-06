/**
 * Water module phase 8: finished goods (bottled water after production, before sale).
 * STORAGE RULES: stock is whole SINGLE UNITS, held in LOTS (one lot = one production batch at one location). A carton is only a SELLING /
 * counting unit (carton size x count = units), never a second stock. Stock changes ONLY through services/water/finishedLedger.service.js.
 */
const LOCATIONS = ['HOLDING', 'WAREHOUSE', 'SHOP_FLOOR'];
const LOCATION_LABEL = { HOLDING: 'Production holding area', WAREHOUSE: 'Warehouse', SHOP_FLOOR: 'Shop floor' };
const FINISHED_MOVEMENT_TYPES = [
  'PRODUCTION_RECEIPT', 'PRODUCTION_RECEIPT_REVERSAL', 'TRANSFER_IN', 'TRANSFER_OUT',
  'SALE_ISSUE', 'SALE_RETURN', // posted by phase 9 (sales)
  'CUSTOMER_RETURN', 'DAMAGE', 'EXPIRED', 'OTHER_ISSUE', 'ADJUSTMENT_IN', 'COUNT_CORRECTION_IN', 'COUNT_CORRECTION_OUT',
];
const FINISHED_DIRECTION = {
  PRODUCTION_RECEIPT: 'IN', PRODUCTION_RECEIPT_REVERSAL: 'OUT', TRANSFER_IN: 'IN', TRANSFER_OUT: 'OUT', SALE_ISSUE: 'OUT', SALE_RETURN: 'IN',
  CUSTOMER_RETURN: 'IN', DAMAGE: 'OUT', EXPIRED: 'OUT', OTHER_ISSUE: 'OUT', ADJUSTMENT_IN: 'IN', COUNT_CORRECTION_IN: 'IN', COUNT_CORRECTION_OUT: 'OUT',
};
const FINISHED_SOURCE_TYPES = ['ProductionBatch', 'FinishedDoc', 'WaterSale'];
// what a user may file on the "adjust stock" screen -> ledger movement type
const ADJUST_CATEGORIES = { DAMAGE: 'DAMAGE', EXPIRED: 'EXPIRED', OTHER_ISSUE: 'OTHER_ISSUE', CUSTOMER_RETURN: 'CUSTOMER_RETURN', FOUND: 'ADJUSTMENT_IN' };
const DOC_KINDS = ['RECEIPT', 'TRANSFER', 'ADJUSTMENT', 'COUNT'];
const DOC_STATUSES = ['POSTED', 'REVERSED', 'OPEN', 'MATCHED', 'ADJUSTED', 'DISMISSED'];
const MAX_UNITS = 1_000_000;
module.exports = { LOCATIONS, LOCATION_LABEL, FINISHED_MOVEMENT_TYPES, FINISHED_DIRECTION, FINISHED_SOURCE_TYPES, ADJUST_CATEGORIES, DOC_KINDS, DOC_STATUSES, MAX_UNITS };
