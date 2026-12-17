/**
 * Water module phases 9-12: sales, customers, expenses, financial reporting, daily closing, integrity.
 * RULES: a refill sale takes water ONLY from the purified tank(s); a bottled sale takes finished units ONLY from SHOP_FLOOR lots (FIFO) and never touches water
 * (the water left the tank when the bottles were produced). Cost of sales is a SNAPSHOT taken from the ledgers at the moment of sale.
 */
const SALE_KINDS = ['REFILL', 'BOTTLED'];
const SALE_STATUSES = ['COMPLETED', 'VOIDED'];
const PAY_METHODS = ['CASH', 'MPESA', 'BANK', 'CREDIT'];
const CUSTOMER_CATEGORIES = ['WALK_IN', 'INDIVIDUAL', 'RETAIL_SHOP', 'WHOLESALER', 'HOTEL', 'RESTAURANT', 'OFFICE', 'DISTRIBUTOR'];
const PRICE_LEVELS = ['RETAIL', 'WHOLESALE'];
const SALES_LOCATION = 'SHOP_FLOOR';
// expenses (phase 10)
const EXPENSE_CATEGORIES = ['UTILITIES', 'ELECTRICITY', 'LABOUR', 'TRANSPORT', 'MAINTENANCE', 'FILTRATION', 'PREMISES', 'COMPLIANCE', 'ADMINISTRATION', 'MARKETING', 'FINANCE_COST', 'DEPRECIATION', 'OTHER'];
// How an expense enters the profit and loss. Nothing is ever counted twice:
//  OPERATING = period operating expense; ALLOCATED_TO_BATCH = already inside a purification / production batch cost (memo only);
//  CAPITAL = equipment purchase (asset, not an expense); OWNER_DRAWING / LOAN_PRINCIPAL = not expenses at all.
const EXPENSE_TREATMENTS = ['OPERATING', 'ALLOCATED_TO_BATCH', 'CAPITAL', 'OWNER_DRAWING', 'LOAN_PRINCIPAL'];
const EXPENSE_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'VOIDED'];
const ALLOCATION_BASES = ['METER_READING', 'MACHINE_HOURS', 'PRODUCTION_QUANTITY', 'PERCENTAGE', 'NONE'];
const CLOSING_STATUSES = ['OPEN', 'CLOSED'];
const MAX_LINES = 60;
module.exports = { SALE_KINDS, SALE_STATUSES, PAY_METHODS, CUSTOMER_CATEGORIES, PRICE_LEVELS, SALES_LOCATION, EXPENSE_CATEGORIES, EXPENSE_TREATMENTS, EXPENSE_STATUSES, ALLOCATION_BASES, CLOSING_STATUSES, MAX_LINES };
