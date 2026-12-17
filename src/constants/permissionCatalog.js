/**
 * permissionCatalog.js
 * Human-friendly view of the permission list for the "Access control" screen.
 * Built FROM the real PERMISSIONS list, so a permission added anywhere in the backend shows up automatically.
 */
const { PERMISSIONS, DEFAULT_ROLE_PERMISSIONS } = require('./permissions');
const { ROLES } = require('./roles');
const { IMPLIES } = require('./permissionImplications');

const GROUP_LABELS = {
  categories: 'Categories', products: 'Products', inventory: 'Inventory & stock', warehouses: 'Warehouses', batches: 'Batches & expiry',
  stocktake: 'Stock takes', serials: 'Serial numbers', warranty: 'Warranty', repairs: 'Repairs', medicines: 'Medicines', patients: 'Patients',
  prescriptions: 'Prescriptions', pharmacy: 'Pharmacy', layaways: 'Layaways', tradeins: 'Trade-ins', vehicles: 'Vehicles', jobcards: 'Job cards',
  sales: 'Sales', refunds: 'Refunds', expenses: 'Expenses', employees: 'Employees & access', reports: 'Reports', settings: 'Settings',
  payments: 'Payments', etims: 'eTIMS', audit: 'Audit log', branches: 'Branches', customers: 'Customers', suppliers: 'Suppliers',
  purchases: 'Purchases', registers: 'Cash registers', shifts: 'Shifts', shortages: 'Cashier shortages', devices: 'Devices', offline: 'Offline sales',
  notifications: 'Notifications', billing: 'Billing', tickets: 'Support tickets', cashier: 'Cashier desk', restaurant: 'Restaurant',
  accommodation: 'Accommodation', tv: 'Live TV', shop: 'Shop tools', liquor: 'Wines & spirits', hardware: 'Hardware & building materials',
  water: 'Water bottling & refilling',
};
// Groups that only matter when a business module is on (the UI folds the rest away by default).
const GROUP_FEATURE = {
  restaurant: 'restaurantOrdering', cashier: 'restaurantOrdering', accommodation: 'accommodation',
  water: 'waterManagement',
  medicines: 'pharmacyDispensing', patients: 'pharmacyDispensing', prescriptions: 'pharmacyDispensing', pharmacy: 'pharmacyDispensing',
};
// Risky if given carelessly: money out, price/stock tampering, personal data, staff & settings control.
const SENSITIVE = new Set([
  'sales.cancel', 'sales.price_override', 'refunds.approve', 'payments.refund', 'expenses.approve', 'inventory.adjust', 'stocktake.approve',
  'reports.profit', 'settings.update', 'employees.create', 'employees.update', 'employees.delete', 'employees.permissions', 'branches.delete',
  'billing.pay', 'purchases.pay', 'purchases.return', 'audit.view', 'devices.revoke', 'offline.review', 'patients.view', 'patients.manage', 'pharmacy.restricted',
  'pharmacy.reverse', 'pharmacy.settings', 'warranty.decide', 'jobcards.approve', 'repairs.approve', 'layaways.approve', 'tradeins.approve',
  'water.settings', 'water.tanks.adjust', 'water.receiving.reverse', 'water.purification.reverse', 'water.quality.approve',
  'water.materials.adjust', 'water.purchases.approve', 'water.purchases.reverse', 'water.purchases.pay',
  'water.recipes.activate', 'water.costs.view', 'water.production.approve', 'water.production.reverse', 'water.finished.adjust', 'water.finished.reverse',
  'water.sales.discount', 'water.sales.void', 'water.expenses.approve', 'water.finance.view', 'water.closing.approve', 'water.admin.integrity',
]);
const DESCRIPTIONS = {
  'sales.price_override': 'Change the selling price at the till',
  'sales.cancel': 'Cancel a completed sale',
  'refunds.approve': 'Approve refunds that need sign-off',
  'reports.profit': 'See profit and cost figures',
  'inventory.adjust': 'Change stock quantities directly',
  'employees.permissions': 'Change what other staff are allowed to do',
  'settings.update': 'Change business settings',
  'audit.view': 'Read the audit trail',
  'billing.pay': 'Pay the subscription / add-ons',
  'billing.view': 'See subscription amounts',
  'sales.price_override': 'Change the selling price of an item on the sales screen',
  'inventory.receive': 'Receive stock into the shop',
  'purchases.receive': 'Accept a supplier delivery against a purchase',
  'purchases.return': 'Send received purchases back to the supplier and reduce what you owe',
  'water.sales': 'Ring up refill and bottled-water sales',
  'water.sales.discount': 'Give discounts and change a price on a water sale',
  'water.sales.void': 'Void a water sale or take a return (restores stock)',
  'water.customers.manage': 'Create and edit water customers, credit limits and take their payments',
  'water.refill.manage': 'Set refill sizes, refill prices and dispensing cost',
  'water.expenses': 'Record water-business expenses',
  'water.expenses.approve': 'Approve, reject or void expenses',
  'water.finance.view': 'See profit and loss, cash flow, balances and profitability',
  'water.closing': 'Prepare the daily business closing',
  'water.closing.approve': 'Approve (close) the day after reviewing its variances',
  'water.admin.integrity': 'Run the water-module integrity checks',
  'water.view': 'See the water dashboard, tank levels, deliveries and water history',
  'water.settings': 'Run water setup and change yield, loss allowance, costing and bottle sizes',
  'water.tanks.manage': 'Create and edit water tanks and move water between tanks',
  'water.tanks.adjust': 'Change a tank balance (reason is logged) and resolve reading variances',
  'water.readings': 'Record a physical tank reading (flags a variance; does not change stock)',
  'water.receiving': 'Record untreated-water deliveries into a tank',
  'water.receiving.reverse': 'Reverse a water delivery entered in error',
  'water.purification': 'Record purification batches (untreated water in, clean water out)',
  'water.purification.reverse': 'Reverse a purification batch entered in error',
  'water.quality.approve': 'Release or reject purified water after its quality test (only released water can be sold or used)',
  'water.materials.manage': 'Create and edit raw materials (bottles, caps, labels, seals ...) and their categories',
  'water.materials.adjust': 'Write off damaged / expired material, return to supplier, correct a count (reason is logged)',
  'water.purchases': 'Create and cancel raw-material purchases',
  'water.purchases.approve': 'Approve or reject material purchases that need sign-off',
  'water.purchases.receive': 'Receive purchased materials into stock (full or partial delivery)',
  'water.purchases.reverse': 'Reverse a material goods receipt entered in error',
  'water.purchases.pay': 'Record payments to material suppliers',
  'water.products.manage': 'Create and edit bottled-water products, selling prices and carton sizes',
  'water.recipes.manage': 'Build and edit draft product recipes (bill of materials)',
  'water.recipes.activate': 'Put a recipe version into use (it is then frozen)',
  'water.costs.view': 'See product unit costs, margins and recipe cost comparisons',
  'water.production': 'Create, start and record bottling batches',
  'water.production.approve': 'Approve a bottling batch once water and materials are verified',
  'water.production.qc': 'Inspect a batch and record accepted and rejected units',
  'water.production.reverse': 'Reverse a bottling batch (water and materials go back to stock)',
  'water.finished.receive': 'Move accepted production units into finished-goods stock',
  'water.finished.transfer': 'Transfer finished stock between holding area, warehouse and shop floor',
  'water.finished.adjust': 'Adjust finished stock (damage, expiry, returns, found) and resolve count variances',
  'water.finished.count': 'Record a physical count of finished stock',
  'water.finished.reverse': 'Reverse a production receipt or stock transfer entered in error',
  'water.reports': 'See the water reconciliation report (losses, yield, cost per clean litre)',
};

const humanize = (s) => { const t = s.replace(/[_.]/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };

function describe(key) {
  const parts = key.split('.');
  const group = parts[0];
  const section = parts.length > 2 ? parts[1] : null;
  const action = parts.slice(section ? 2 : 1).join(' ');
  return {
    key, group, section: section ? humanize(section) : null, label: humanize(action || group),
    description: DESCRIPTIONS[key] || null, sensitive: SENSITIVE.has(key), requires: IMPLIES[key] || [],
  };
}

function buildCatalog() {
  const items = PERMISSIONS.map(describe);
  const groupKeys = [...new Set(items.map((i) => i.group))];
  const groups = groupKeys.map((k) => ({ key: k, label: GROUP_LABELS[k] || humanize(k), feature: GROUP_FEATURE[k] || null, count: items.filter((i) => i.group === k).length }));
  const roles = Object.values(ROLES).filter((r) => r !== ROLES.SUPER_ADMIN && r !== ROLES.OWNER)
    .map((r) => ({ role: r, label: humanize(r.toLowerCase()), defaults: DEFAULT_ROLE_PERMISSIONS[r] || [] }));
  return { groups, permissions: items, roles };
}

let cached; // the catalog is static for the life of the process
module.exports = { getCatalog: () => cached || (cached = buildCatalog()), SENSITIVE, describe };