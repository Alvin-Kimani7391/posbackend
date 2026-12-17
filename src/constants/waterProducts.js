/** Water module phase 6: bottled-water products, recipes (bill of materials) and the costing engine. */
const PACKAGING_TYPES = ['BOTTLE', 'JERRYCAN', 'CONTAINER_20L', 'POUCH', 'OTHER'];
const PRODUCT_STATUSES = ['active', 'inactive', 'discontinued', 'archived'];
const RECIPE_STATUSES = ['DRAFT', 'ACTIVE', 'ARCHIVED'];
const DEFAULT_ESTIMATE_QUANTITIES = [100, 500, 1000];
module.exports = { PACKAGING_TYPES, PRODUCT_STATUSES, RECIPE_STATUSES, DEFAULT_ESTIMATE_QUANTITIES };
