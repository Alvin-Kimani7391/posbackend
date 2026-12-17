/**
 * permissionImplications.js
 * "To do X you must also be able to see/use Y." Giving someone X automatically gives them the prerequisites,
 * so a custom permission never ends up half-working (e.g. "receive stock" but the Inventory page is hidden).
 * An explicit DENY on a prerequisite is still respected.
 */
const { PERMISSIONS } = require('./permissions');

const RAW = {
  'inventory.view': ['products.view', 'categories.view'],
  'inventory.adjust': ['inventory.view', 'products.view'],
  'inventory.receive': ['inventory.view', 'products.view'],
  'inventory.transfer': ['inventory.view', 'products.view'],
  'products.create': ['products.view', 'categories.view'],
  'products.update': ['products.view', 'categories.view'],
  'products.delete': ['products.view'],
  'categories.create': ['categories.view'], 'categories.update': ['categories.view'], 'categories.delete': ['categories.view'],
  'purchases.create': ['purchases.view', 'suppliers.view', 'products.view', 'inventory.view'],
  'purchases.receive': ['purchases.view', 'suppliers.view', 'products.view', 'inventory.view'],
  'purchases.pay': ['purchases.view', 'suppliers.view'],
  'purchases.return': ['purchases.view', 'suppliers.view', 'inventory.view'],
  'purchases.view': ['suppliers.view', 'products.view'],
  'suppliers.create': ['suppliers.view'], 'suppliers.update': ['suppliers.view'],
  'sales.create': ['sales.view', 'products.view', 'inventory.view', 'customers.view'],
  'sales.cancel': ['sales.view'],
  'sales.price_override': ['sales.view', 'sales.create', 'products.view'],
  'refunds.create': ['refunds.view', 'sales.view'], 'refunds.approve': ['refunds.view', 'sales.view'],
  'expenses.create': ['expenses.view'], 'expenses.approve': ['expenses.view'],
  'stocktake.count': ['stocktake.view', 'inventory.view', 'products.view'],
  'stocktake.manage': ['stocktake.view', 'inventory.view', 'products.view'],
  'stocktake.approve': ['stocktake.view', 'inventory.view', 'products.view'],
  'batches.manage': ['batches.view', 'inventory.view'],
  'customers.create': ['customers.view'], 'customers.update': ['customers.view'],
  'reports.profit': ['reports.view'],
  'shifts.open': ['shifts.view', 'registers.view'], 'shifts.close': ['shifts.view', 'registers.view'],
  'registers.manage': ['registers.view'],
  'shortages.manage': ['shortages.view'],
  'employees.create': ['employees.view'], 'employees.update': ['employees.view'], 'employees.delete': ['employees.view'],
  'branches.create': ['branches.view'], 'branches.update': ['branches.view'], 'branches.delete': ['branches.view'],
  'serials.manage': ['serials.view'],
  'water.settings': ['water.view'], 'water.tanks.manage': ['water.view'], 'water.tanks.adjust': ['water.view'], 'water.readings': ['water.view'],
  'water.receiving': ['water.view', 'suppliers.view'], 'water.receiving.reverse': ['water.view', 'water.receiving'],
  'water.purification': ['water.view'], 'water.purification.reverse': ['water.view', 'water.purification'], 'water.quality.approve': ['water.view', 'water.purification'], 'water.reports': ['water.view'],
  'water.materials.manage': ['water.view'], 'water.materials.adjust': ['water.view'], 'water.purchases': ['water.view', 'suppliers.view'], 'water.purchases.approve': ['water.view', 'water.purchases'],
  'water.purchases.receive': ['water.view'], 'water.purchases.reverse': ['water.view', 'water.purchases.receive'], 'water.purchases.pay': ['water.view'],
  'water.products.manage': ['water.view'], 'water.recipes.manage': ['water.view', 'water.materials.manage'], 'water.recipes.activate': ['water.view', 'water.recipes.manage', 'water.costs.view'], 'water.costs.view': ['water.view'],
  'water.production': ['water.view'], 'water.production.approve': ['water.view', 'water.production'], 'water.production.qc': ['water.view'], 'water.production.reverse': ['water.view', 'water.production'],
  'water.sales': ['water.view'], 'water.sales.discount': ['water.view', 'water.sales'], 'water.sales.void': ['water.view', 'water.sales'], 'water.customers.manage': ['water.view'], 'water.refill.manage': ['water.view'],
  'water.expenses': ['water.view'], 'water.expenses.approve': ['water.view', 'water.expenses'], 'water.finance.view': ['water.view', 'water.costs.view'], 'water.closing': ['water.view'], 'water.closing.approve': ['water.view', 'water.closing'], 'water.admin.integrity': ['water.view'],
  'water.finished.receive': ['water.view'], 'water.finished.transfer': ['water.view'], 'water.finished.adjust': ['water.view'], 'water.finished.count': ['water.view'], 'water.finished.reverse': ['water.view', 'water.finished.receive'],
};

const KNOWN = new Set(PERMISSIONS);
const IMPLIES = {};
for (const [k, v] of Object.entries(RAW)) if (KNOWN.has(k)) IMPLIES[k] = v.filter((x) => KNOWN.has(x));

module.exports = { IMPLIES };
