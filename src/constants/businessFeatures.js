/**
 * Single source of truth for business types and feature flags.
 * Used by: models/Business.js, validators, auth/business services, requireFeature middleware.
 *
 * Flags only CONFIGURE behaviour. Each flag must be backed by real models, APIs and permissions
 * before it is enabled for customers (see docs/business-requirements/).
 */

const BUSINESS_TYPES = [
  'supermarket', 'electronics', 'clothing', 'hardware', 'cosmetics',
  'restaurant', 'general_shop', 'wholesale', 'garage', 'pharmacy', 'wines_spirits', 'water_bottling', 'other',
];

const FEATURE_KEYS = [
  'expiryTracking',
  'batchTracking',
  'productVariants',
  'serialNumberTracking',
  'warrantyManagement',
  'repairManagement',
  'unitConversions',
  'quotationManagement',
  'deliveryManagement',
  'customerCredit',
  'loyaltyProgram',
  'tableManagement',
  'kitchenDisplay',
  'recipeManagement',
  'restaurantOrdering', // master switch for the restaurant module (tables / kitchen / recipes / reservations are optional add-ons)
  'reservations',
  'guestQrOrdering',  // QR codes on tables and rooms: guests view the menu, order and call a waiter
  'accommodation',    // rooms, check-in / check-out, folios (restaurants that also offer rooms)
  'vehicleManagement',
  'jobCards',
  'wholesalePricing',
  'multiWarehouse',
  'layaway',
  'tradeIn',
  'liquorCompliance',  // wines & spirits: licence, trading hours, dry days, per-sale limit
  'ageVerification',   // wines & spirits: age check on every alcohol sale (logged)
  'emptiesTracking',   // wines & spirits: returnable bottles / crates and deposits
  'totSales',          // wines & spirits: sell tots from open bottles
  'heldSales',   // park a customer's cart and serve the next one, recall later
  'promotions',  // dated offers: % off, amount off, fixed price, multi-buy
  'contractorPricing',  // hardware: contractor prices and quantity breaks applied automatically at sale
  'warehouseLocations', // hardware: rack / shelf / bin locations and pick lists
  'transportManagement', // hardware: fleet, transport pricing, trip costs and job profit
  // pharmacy
  'pharmacyDispensing',
  'prescriptionManagement',
  'restrictedProductControl',
  'recallManagement',
  'quarantineManagement',
  // water bottling & refilling
  'waterManagement',   // master switch: tanks, water receiving, dashboard (purification, production and water sales are added by later phases)
];

// Features that must never be switched on/off freely by the owner for a given type.
// (e.g. a pharmacy cannot turn off batch tracking or quarantine.)
const LOCKED_ON = {
  pharmacy: ['expiryTracking', 'batchTracking', 'quarantineManagement', 'recallManagement'],
  water_bottling: ['waterManagement'], // the module IS the business type
  wines_spirits: ['liquorCompliance', 'ageVerification'], // the legal checks cannot be switched off by a cashier-level mistake; only changed with the business type
};

const BUSINESS_FEATURE_DEFAULTS = {
  supermarket: { wholesalePricing: true, expiryTracking: true, batchTracking: true, unitConversions: true, loyaltyProgram: true, heldSales: true, promotions: true },
  electronics: { serialNumberTracking: true, warrantyManagement: true, repairManagement: true, layaway: true, tradeIn: true, heldSales: true, promotions: true },
  clothing: { productVariants: true, loyaltyProgram: true, layaway: true, heldSales: true, promotions: true },
  hardware: { unitConversions: true, quotationManagement: true, deliveryManagement: true, contractorPricing: true, warehouseLocations: true, transportManagement: true, heldSales: true, promotions: true, customerCredit: true },
  cosmetics: {
    expiryTracking: true, batchTracking: true, productVariants: true, loyaltyProgram: true,
    quarantineManagement: true, recallManagement: true, heldSales: true, promotions: true,
  },
  restaurant: {
    restaurantOrdering: true, tableManagement: true, kitchenDisplay: true, recipeManagement: true,
    reservations: true, batchTracking: true, guestQrOrdering: true,
  },
  general_shop: { wholesalePricing: true, unitConversions: true, layaway: true, heldSales: true, promotions: true, customerCredit: true },
  wholesale: {
    wholesalePricing: true, unitConversions: true, quotationManagement: true,
    deliveryManagement: true, multiWarehouse: true, customerCredit: true,
  },
  garage: { vehicleManagement: true, jobCards: true, quotationManagement: true },
  pharmacy: {
    expiryTracking: true, batchTracking: true, pharmacyDispensing: true,
    prescriptionManagement: true, restrictedProductControl: true,
    recallManagement: true, quarantineManagement: true,
  },
  wines_spirits: {
    liquorCompliance: true, ageVerification: true, emptiesTracking: true, totSales: true,
    unitConversions: true, batchTracking: true, loyaltyProgram: true, heldSales: true, promotions: true, wholesalePricing: true,
  },
  water_bottling: { waterManagement: true, customerCredit: true },
  other: {},
};

/** Defaults for a type, as a full {key: boolean} object. */
function defaultsFor(type) {
  const on = BUSINESS_FEATURE_DEFAULTS[type] || {};
  return Object.fromEntries(FEATURE_KEYS.map((k) => [k, !!on[k]]));
}

/**
 * Merge a type's defaults with explicit overrides. Locked-on features stay on.
 * `current` (existing settings) wins over defaults so nothing the owner enabled is lost.
 */
function resolveFeatures(type, current = {}, overrides = {}) {
  const out = { ...defaultsFor(type) };
  for (const k of FEATURE_KEYS) {
    if (typeof current[k] === 'boolean' && current[k]) out[k] = true; // keep what was enabled
    if (typeof overrides[k] === 'boolean') out[k] = overrides[k];
  }
  for (const k of LOCKED_ON[type] || []) out[k] = true;
  return out;
}

module.exports = {
  BUSINESS_TYPES, FEATURE_KEYS, BUSINESS_FEATURE_DEFAULTS, LOCKED_ON,
  defaultsFor, resolveFeatures,
};