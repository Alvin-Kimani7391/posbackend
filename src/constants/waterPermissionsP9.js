/** Phases 9-12 permissions; merged into WATER_PERMISSIONS by waterPermissions.js (see CHANGED.txt). */
const SALES_PERMISSIONS = Object.freeze([
  'water.sales',              // ring up refill + bottled sales
  'water.sales.discount',     // give a discount / override a price on a sale
  'water.sales.void',         // void a completed sale or take a return (restores stock)
  'water.customers.manage',   // create / edit customers, credit limits, take customer payments
  'water.refill.manage',      // refill sizes, refill prices, dispensing cost
  'water.expenses',           // record expenses
  'water.expenses.approve',   // approve / reject / void expenses
  'water.finance.view',       // profit and loss, cash flow, profitability, balances
  'water.closing',            // prepare the daily closing
  'water.closing.approve',    // approve (close) the day with its variances reviewed
  'water.admin.integrity',    // run the integrity checks
]);
const ROLE_GRANTS_P9 = {
  MANAGER: [...SALES_PERMISSIONS],
  CASHIER: ['water.sales', 'water.customers.manage'],
  STOREKEEPER: ['water.closing'],
  ACCOUNTANT: ['water.finance.view', 'water.expenses', 'water.closing'], // records expenses; a manager approves them
};
module.exports = { SALES_PERMISSIONS, ROLE_GRANTS_P9 };
