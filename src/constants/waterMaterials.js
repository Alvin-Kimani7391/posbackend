/**
 * Water module phase 5: raw materials (bottles, caps, labels, seals, cartons, filters ...).
 * STORAGE RULES: quantities are INTEGER THOUSANDTHS of the stock unit (`...M`, 1 piece = 1000) so a roll or a kg can be fractional without float drift;
 * the API speaks plain quantities (max 3 dp). Money is integer cents. A material balance changes ONLY through services/water/materialLedger.service.js.
 */
const DEFAULT_MATERIAL_CATEGORIES = [
  { key: 'empty_bottles', name: 'Empty bottles', examples: '500 ml, 1 L, 1.5 L' },
  { key: 'large_containers', name: 'Large containers', examples: '5 L, 20 L' },
  { key: 'closures', name: 'Bottle closures', examples: 'Bottle tops, caps' },
  { key: 'labels', name: 'Labels', examples: '500 ml labels, 1 L labels' },
  { key: 'seals', name: 'Seals', examples: 'Tamper-proof seals' },
  { key: 'packaging', name: 'Packaging', examples: 'Cartons, shrink wrap' },
  { key: 'consumables', name: 'Production consumables', examples: 'Filters, treatment chemicals' },
  { key: 'other', name: 'Other', examples: 'Configurable materials' },
];
const MATERIAL_MOVEMENT_TYPES = [
  'OPENING', 'PURCHASE_RECEIPT', 'PURCHASE_RECEIPT_REVERSAL', 'RETURN_IN', 'SUPPLIER_RETURN',
  'PRODUCTION_CONSUMPTION', 'PRODUCTION_RETURN', // reserved: posted by phase 7 production through materialLedger.postMaterialMovement
  'DAMAGE', 'EXPIRED', 'OTHER_ISSUE', 'ADJUSTMENT_IN', 'ADJUSTMENT_OUT',
];
const MATERIAL_DIRECTION = {
  OPENING: 'IN', PURCHASE_RECEIPT: 'IN', PURCHASE_RECEIPT_REVERSAL: 'OUT', RETURN_IN: 'IN', SUPPLIER_RETURN: 'OUT',
  PRODUCTION_CONSUMPTION: 'OUT', PRODUCTION_RETURN: 'IN', DAMAGE: 'OUT', EXPIRED: 'OUT', OTHER_ISSUE: 'OUT', ADJUSTMENT_IN: 'IN', ADJUSTMENT_OUT: 'OUT',
};
const MATERIAL_SOURCE_TYPES = ['WaterMaterial', 'MaterialPurchase', 'MaterialAdjustment', 'ProductionBatch'];
// What a user may file through the "adjust stock" screen (each maps to a ledger movement type).
const MATERIAL_ADJUST_CATEGORIES = ['DAMAGE', 'EXPIRED', 'SUPPLIER_RETURN', 'CUSTOMER_RETURN', 'OTHER_ISSUE', 'COUNT_CORRECTION'];
const PURCHASE_STATUSES = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED'];
const PAYMENT_METHODS = ['CASH', 'MPESA', 'BANK', 'CHEQUE', 'CREDIT', 'OTHER'];
module.exports = {
  DEFAULT_MATERIAL_CATEGORIES, MATERIAL_MOVEMENT_TYPES, MATERIAL_DIRECTION, MATERIAL_SOURCE_TYPES, MATERIAL_ADJUST_CATEGORIES, PURCHASE_STATUSES, PAYMENT_METHODS,
};
