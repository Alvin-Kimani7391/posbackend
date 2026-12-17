const { ROLES } = require('./roles');
const { SALES_PERMISSIONS, ROLE_GRANTS_P9 } = require('./waterPermissionsP9'); // phases 9-12
const WATER_PERMISSIONS = Object.freeze([
  'water.view',              // water dashboard, tank levels, movement history, receipts, readings
  'water.settings',          // setup wizard + Water Business Settings (yield, loss allowance, costing, bottle sizes)
  'water.tanks.manage',      // create / edit tanks, move water between tanks of the same kind
  'water.tanks.adjust',      // change a tank balance (reason is logged) and resolve physical-reading variances
  'water.readings',          // record a physical tank reading (it only flags a variance, it never changes stock)
  'water.receiving',         // record untreated-water deliveries
  'water.receiving.reverse', // reverse a delivery entered in error (writes a reversing movement)
  'water.purification',      // record a purification batch (untreated -> clean water)
  'water.purification.reverse', // reverse a purification batch entered in error
  'water.quality.approve',   // release or reject a purification batch after its water-quality test (only released water can be used)
  'water.materials.manage',  // create / edit raw materials and categories
  'water.materials.adjust',  // damages, expiry, supplier returns, count corrections (reason is logged)
  'water.purchases',         // create / cancel material purchases
  'water.purchases.approve', // approve or reject a purchase that needs sign-off
  'water.purchases.receive', // receive materials into stock (full or partial delivery)
  'water.purchases.reverse', // reverse a goods receipt entered in error
  'water.purchases.pay',     // record payments to suppliers
  'water.products.manage',    // create / edit bottled-water products, prices and carton sizes
  'water.recipes.manage',     // build and edit draft recipes (bill of materials)
  'water.recipes.activate',   // put a recipe version into use (freezes it and snapshots its cost)
  'water.costs.view',         // see unit costs, margins and recipe cost comparisons
  'water.production',         // create, start and record bottling batches (actual water + materials used)
  'water.production.approve', // approve a batch after water and materials are verified
  'water.production.qc',      // quality inspection: accepted / rejected units
  'water.production.reverse', // reverse a batch (returns water + materials to stock)
  'water.finished.receive',  // move accepted production units into finished-goods stock
  'water.finished.transfer', // move stock between holding area / warehouse / shop floor
  'water.finished.adjust',   // damage, expiry, customer returns, found stock, resolve count variances (reason is logged)
  'water.finished.count',    // record a physical stock count (it only flags a variance)
  'water.finished.reverse',  // reverse a production receipt or transfer entered in error
  'water.reports',           // water reconciliation report (where every litre went, losses, cost per clean litre)
  ...SALES_PERMISSIONS,      // phases 9-12: sales, customers, refill prices, expenses, finance, closing, integrity
]);
const ROLE_GRANTS = {
  [ROLES.MANAGER]: [...WATER_PERMISSIONS],
  [ROLES.CASHIER]: ['water.view', ...ROLE_GRANTS_P9.CASHIER],
  [ROLES.STOREKEEPER]: ['water.view', 'water.readings', 'water.receiving', 'water.purification', 'water.materials.manage', 'water.materials.adjust', 'water.purchases', 'water.purchases.receive', 'water.production', 'water.finished.receive', 'water.finished.transfer', 'water.finished.count', ...ROLE_GRANTS_P9.STOREKEEPER], // plant operator
  [ROLES.ACCOUNTANT]: ['water.view', 'water.reports', 'water.purchases.pay', 'water.costs.view', ...ROLE_GRANTS_P9.ACCOUNTANT],
};
function extend({ PERMISSIONS, DEFAULT_ROLE_PERMISSIONS }) {
  const all = Object.freeze([...new Set([...PERMISSIONS, ...WATER_PERMISSIONS])]);
  const roles = { ...DEFAULT_ROLE_PERMISSIONS };
  for (const [role, grants] of Object.entries(ROLE_GRANTS)) roles[role] = [...new Set([...(roles[role] || []), ...grants])];
  roles[ROLES.OWNER] = [...all];
  roles[ROLES.ADMIN] = [...new Set([...(DEFAULT_ROLE_PERMISSIONS[ROLES.ADMIN] || []), ...WATER_PERMISSIONS])];
  return { PERMISSIONS: all, DEFAULT_ROLE_PERMISSIONS: Object.freeze(roles) };
}
module.exports = { WATER_PERMISSIONS, ROLE_GRANTS, extend };
