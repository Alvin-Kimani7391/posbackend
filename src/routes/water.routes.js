/**
 * Water bottling & refilling. Mounted at /api/v1/water.
 * Phase 1: business setup, settings, dashboard.  Phase 2: tanks, untreated-water receiving, movement history, adjustments, readings.
 * Phase 3: purification (raw -> purified) and the water reconciliation report.
 * Phase 4: purification lines, itemised process cost, quality test + release/reject of clean water, per-line efficiency report.
 * Phase 5: raw materials (categories, registry, stock ledger, adjustments, availability, alerts), material purchases (approve, partial receiving, payments) and material reports.
 * Phase 6: products, carton configurations, versioned recipes (bill of materials), requirements + cost estimates.
 * Phase 7: production (bottling) batches: approve, start, record actual consumption, inspect (accepted / rejected), cancel, reverse.
 * Phase 8: finished goods: receive accepted production units, locations, transfers, adjustments, stock counts, carton view, batch trace, valuation.
 * Phase 9: sales (refill + bottled), returns / voids, customers + credit, refill sizes.  Phase 10: expenses, profit and loss, balances.
 * Phase 11: sales / product / refill reports, master performance report, CSV export, daily closing.  Phase 12: integrity checks.
 * Whole module sits behind the `waterManagement` feature flag (server-side); every route also needs its own permission.
 * Quantities travel in LITRES (3 dp). Branch access is enforced in the services (assertBranchAccess) for every tank / branch touched.
 */
const router = require('express').Router();
const c = require('../controllers/water.controller');
const validate = require('../middleware/validate');
const requireFeature = require('../middleware/requireFeature');
const idempotent = require('../middleware/idempotency');
const { authenticate, requirePermission: P } = require('../middleware/auth');
const v = require('../validators/water.validator');
const mc = require('../controllers/waterMaterials.controller');
const mv = require('../validators/waterMaterials.validator');
const pc = require('../controllers/waterProducts.controller');
const pv = require('../validators/waterProducts.validator');
const xc = require('../controllers/waterProduction.controller');
const xv = require('../validators/waterProduction.validator');
const fc = require('../controllers/waterFinished.controller');
const fv = require('../validators/waterFinished.validator');
const sc = require('../controllers/waterSales.controller');
const sv = require('../validators/waterSales.validator');
const id = { params: v.idParam };

router.use(authenticate, requireFeature('waterManagement'));

// ---- phase 1: dashboard, setup, settings
router.get('/dashboard', P('water.view'), validate({ query: v.dashboardQuery }), c.dashboard);
router.get('/setup/status', P('water.view'), c.setupStatus);
router.post('/setup', P('water.settings'), validate({ body: v.setupBody }), c.setup);
router.get('/settings', P('water.view'), c.getSettings);
router.put('/settings', P('water.settings'), validate({ body: v.settingsBody }), c.updateSettings);

// ---- phase 2: tanks
router.get('/tanks', P('water.view'), validate({ query: v.tanksQuery }), c.listTanks);
router.post('/tanks', P('water.tanks.manage'), validate({ body: v.tankCreate }), c.createTank);
router.get('/tanks/:id', P('water.view'), validate(id), c.getTank);
router.put('/tanks/:id', P('water.tanks.manage'), validate({ ...id, body: v.tankUpdate }), c.updateTank);
router.get('/tanks/:id/movements', P('water.view'), validate({ ...id, query: v.movementsQuery }), c.tankMovements);
router.post('/tanks/:id/adjust', P('water.tanks.adjust'), idempotent('water.adjust'), validate({ ...id, body: v.adjustBody }), c.adjustTank);
router.post('/tanks/:id/readings', P('water.readings'), idempotent('water.reading'), validate({ ...id, body: v.readingBody }), c.recordReading);

router.get('/movements', P('water.view'), validate({ query: v.movementsQuery }), c.movements);   // the full ledger ("history" button)
router.get('/transfers', P('water.view'), validate({ query: v.transfersQuery }), c.listTransfers);
router.post('/transfers', P('water.tanks.manage'), idempotent('water.transfer'), validate({ body: v.transferBody }), c.transfer);

router.get('/readings', P('water.view'), validate({ query: v.readingsQuery }), c.listReadings);
router.post('/readings/:id/resolve', P('water.tanks.adjust'), validate({ ...id, body: v.resolveBody }), c.resolveReading);

// ---- phase 2: untreated-water receiving
router.get('/receipts', P('water.view'), validate({ query: v.receiptsQuery }), c.listReceipts);
router.post('/receipts', P('water.receiving'), idempotent('water.receipt'), validate({ body: v.receiptBody }), c.createReceipt);
router.get('/receipts/:id', P('water.view'), validate(id), c.getReceipt);
router.post('/receipts/:id/reverse', P('water.receiving.reverse'), validate({ ...id, body: v.receiptReverseBody }), c.reverseReceipt);

// ---- phase 3: purification (raw -> purified)
router.get('/purifications/preview', P('water.view'), validate({ query: v.purificationPreviewQuery }), c.purificationPreview); // BEFORE /:id
router.get('/purifications', P('water.view'), validate({ query: v.purificationsQuery }), c.listPurifications);
router.post('/purifications', P('water.purification'), idempotent('water.purification'), validate({ body: v.purificationBody }), c.createPurification);
router.get('/purifications/:id', P('water.view'), validate(id), c.getPurification);
router.post('/purifications/:id/reverse', P('water.purification.reverse'), validate({ ...id, body: v.receiptReverseBody }), c.reversePurification);

// ---- phase 4: quality release (test -> release / reject) and purification lines
router.post('/purifications/:id/quality-test', P('water.purification'), idempotent('water.qualityTest'), validate({ ...id, body: v.qualityTestBody }), c.qualityTest);
router.post('/purifications/:id/release', P('water.quality.approve'), validate({ ...id, body: v.releaseBody }), c.releaseBatch);
router.post('/purifications/:id/reject', P('water.quality.approve'), validate({ ...id, body: v.receiptReverseBody }), c.rejectBatch);
router.get('/purification-lines', P('water.view'), validate({ query: v.linesQuery }), c.listLines);
router.post('/purification-lines', P('water.settings'), validate({ body: v.lineCreate }), c.createLine);
router.put('/purification-lines/:id', P('water.settings'), validate({ ...id, body: v.lineUpdate }), c.updateLine);
router.get('/reports/purification-lines', P('water.reports'), validate({ query: v.lineReportQuery }), c.lineEfficiencyReport);

// ---- phase 5: raw materials (static paths BEFORE /:id)
router.get('/material-categories', P('water.view'), validate({ query: mv.categoriesQuery }), mc.listCategories);
router.post('/material-categories', P('water.materials.manage'), validate({ body: mv.categoryCreate }), mc.createCategory);
router.put('/material-categories/:id', P('water.materials.manage'), validate({ ...id, body: mv.categoryUpdate }), mc.updateCategory);

router.get('/materials/alerts', P('water.view'), validate({ query: mv.alertsQuery }), mc.alerts);
router.post('/materials/availability', P('water.view'), validate({ body: mv.availabilityBody }), mc.availability);
router.get('/materials/movements', P('water.view'), validate({ query: mv.materialMovementsQuery }), mc.allMovements);
router.get('/materials', P('water.view'), validate({ query: mv.materialsQuery }), mc.listMaterials);
router.post('/materials', P('water.materials.manage'), idempotent('water.material'), validate({ body: mv.materialCreate }), mc.createMaterial);
router.get('/materials/:id', P('water.view'), validate(id), mc.getMaterial);
router.put('/materials/:id', P('water.materials.manage'), validate({ ...id, body: mv.materialUpdate }), mc.updateMaterial);
router.get('/materials/:id/movements', P('water.view'), validate({ ...id, query: mv.materialMovementsQuery }), mc.materialMovements);
router.post('/materials/:id/adjust', P('water.materials.adjust'), idempotent('water.materialAdjust'), validate({ ...id, body: mv.adjustBody }), mc.adjustMaterial);

router.get('/material-purchases/supplier-balances', P('water.view'), validate({ query: mv.balancesQuery }), mc.supplierBalances);
router.get('/material-purchases', P('water.view'), validate({ query: mv.purchasesQuery }), mc.listPurchases);
router.post('/material-purchases', P('water.purchases'), idempotent('water.materialPurchase'), validate({ body: mv.purchaseCreate }), mc.createPurchase);
router.get('/material-purchases/:id', P('water.view'), validate(id), mc.getPurchase);
router.post('/material-purchases/:id/approve', P('water.purchases.approve'), validate({ ...id, body: mv.approveBody }), mc.approvePurchase);
router.post('/material-purchases/:id/cancel', P('water.purchases'), validate({ ...id, body: mv.cancelBody }), mc.cancelPurchase);
router.post('/material-purchases/:id/receive', P('water.purchases.receive'), idempotent('water.materialReceive'), validate({ ...id, body: mv.receiveBody }), mc.receivePurchase);
router.post('/material-purchases/:id/reverse-receipt', P('water.purchases.reverse'), validate({ ...id, body: mv.reverseReceiptBody }), mc.reverseReceipt);
router.post('/material-purchases/:id/payments', P('water.purchases.pay'), idempotent('water.materialPay'), validate({ ...id, body: mv.paymentInput }), mc.payPurchase);

router.get('/reports/materials', P('water.reports'), validate({ query: mv.reportQuery }), mc.reconciliationReport);
router.get('/reports/material-valuation', P('water.reports'), validate({ query: mv.balancesQuery }), mc.valuationReport);

// ---- phase 6: products, recipes and costing
router.get('/products', P('water.view'), validate({ query: pv.productsQuery }), pc.listProducts);
router.post('/products', P('water.products.manage'), idempotent('water.product'), validate({ body: pv.productCreate }), pc.createProduct);
router.get('/products/:id', P('water.view'), validate(id), pc.getProduct);
router.put('/products/:id', P('water.products.manage'), validate({ ...id, body: pv.productUpdate }), pc.updateProduct);
router.get('/products/:id/requirements', P('water.view'), validate({ ...id, query: pv.estimateQuery }), pc.requirements);   // materials + water + shortages, NO costs
router.get('/products/:id/estimate', P('water.costs.view'), validate({ ...id, query: pv.estimateQuery }), pc.estimate);
router.get('/products/:id/recipes/compare', P('water.costs.view'), validate({ ...id, query: pv.compareQuery }), pc.compare);   // BEFORE /:recipeId
router.post('/products/:id/recipes', P('water.recipes.manage'), validate({ ...id, body: pv.recipeCreate }), pc.createRecipe);
router.put('/products/:id/recipes/:recipeId', P('water.recipes.manage'), validate({ params: pv.recipeParams, body: pv.recipeUpdate }), pc.updateRecipe);
router.delete('/products/:id/recipes/:recipeId', P('water.recipes.manage'), validate({ params: pv.recipeParams }), pc.discardRecipe);
router.post('/products/:id/recipes/:recipeId/activate', P('water.recipes.activate'), validate({ params: pv.recipeParams }), pc.activateRecipe);

// ---- phase 7: production (bottling) batches
router.get('/production', P('water.view'), validate({ query: xv.listQuery }), xc.list);
router.post('/production', P('water.production'), idempotent('water.productionCreate'), validate({ body: xv.createBody }), xc.create);
router.get('/production/:id', P('water.view'), validate(id), xc.get);
router.post('/production/:id/approve', P('water.production.approve'), validate(id), xc.approve);
router.post('/production/:id/start', P('water.production'), validate(id), xc.start);
router.post('/production/:id/record', P('water.production'), idempotent('water.productionRecord'), validate({ ...id, body: xv.recordBody }), xc.record);
router.post('/production/:id/inspect', P('water.production.qc'), idempotent('water.productionInspect'), validate({ ...id, body: xv.inspectBody }), xc.inspect);
router.post('/production/:id/cancel', P('water.production'), validate({ ...id, body: xv.reasonBody }), xc.cancel);
router.post('/production/:id/reverse', P('water.production.reverse'), validate({ ...id, body: xv.reasonBody }), xc.reverse);

// ---- phase 3: reports
router.get('/reports/reconciliation', P('water.reports'), validate({ query: v.reportQuery }), c.reconciliationReport);

// ---- phase 8: finished goods (stock of bottled water between production and sale)
const pid = { params: require('zod').z.object({ productId: require('../validators/common').objectId }) };
const bid = { params: require('zod').z.object({ batchId: require('../validators/common').objectId }) };
router.get('/finished-goods/stock', P('water.view'), validate({ query: fv.stockQuery }), fc.stock);
router.get('/finished-goods/stock/:productId', P('water.view'), validate(pid), fc.stockDetail);
router.get('/finished-goods/availability', P('water.view'), validate({ query: fv.availabilityQuery }), fc.availability);
router.get('/finished-goods/movements', P('water.view'), validate({ query: fv.movementsQuery }), fc.movements);
router.get('/finished-goods/docs', P('water.view'), validate({ query: fv.docsQuery }), fc.listDocs);
router.get('/finished-goods/docs/:id', P('water.view'), validate(id), fc.getDoc);
router.get('/finished-goods/trace/:batchId', P('water.view'), validate(bid), fc.trace);
router.get('/finished-goods/valuation', P('water.view'), validate({ query: fv.valuationQuery }), fc.valuation);
router.post('/finished-goods/receipts', P('water.finished.receive'), idempotent('water.finishedReceive'), validate({ body: fv.receiveBody }), fc.receive);
router.post('/finished-goods/transfers', P('water.finished.transfer'), idempotent('water.finishedTransfer'), validate({ body: fv.transferBody }), fc.transfer);
router.post('/finished-goods/adjustments', P('water.finished.adjust'), idempotent('water.finishedAdjust'), validate({ body: fv.adjustBody }), fc.adjust);
router.post('/finished-goods/counts', P('water.finished.count'), validate({ body: fv.countBody }), fc.count);
router.post('/finished-goods/counts/:id/resolve', P('water.finished.adjust'), validate({ ...id, body: fv.resolveBody }), fc.resolveCount);
router.post('/finished-goods/docs/:id/reverse', P('water.finished.reverse'), validate({ ...id, body: fv.reasonBody }), fc.reverse);

// ---- phase 9: sales (refill + bottled), customers, refill sizes. Static paths BEFORE /:id.
router.get('/sales/pay-context', P('water.sales'), validate({ query: sv.flagsQuery }), sc.payContext);
router.post('/sales/mpesa/stk', P('water.sales'), validate({ body: sv.stkBody }), sc.mpesaStk);            // PayHero STK push; poll status, then submit the sale with the SUCCESS reference
router.post('/sales/mpesa/till', P('water.sales'), validate({ body: sv.tillBody }), sc.mpesaTill);          // customer pays the Buy Goods till
router.get('/sales/mpesa/:reference/status', P('water.sales'), validate({ params: sv.refParam }), sc.mpesaStatus);
router.post('/sales/mpesa/:reference/claim', P('water.sales'), validate({ params: sv.refParam, body: sv.claimBody }), sc.mpesaClaim);
router.post('/sales/mpesa/:reference/cancel', P('water.sales'), validate({ params: sv.refParam }), sc.mpesaCancel);
router.get('/sales/:id/receipt', P('water.sales'), validate({ ...id, query: sv.receiptFormat }), sc.receipt);
router.get('/water-payables', P('water.view'), validate({ query: sv.payablesQuery }), sc.payables);
router.post('/receipts/:id/payments', P('water.purchases.pay'), idempotent('water.receiptPay'), validate({ ...id, body: sv.receiptPayment }), sc.receiptPay);
router.get('/sales/catalog', P('water.sales'), validate({ query: sv.catalogQuery }), sc.catalog);
router.get('/sales', P('water.sales'), validate({ query: sv.salesQuery }), sc.listSales);
router.post('/sales', P('water.sales'), idempotent('water.sale'), validate({ body: sv.saleBody }), sc.createSale);
router.get('/sales/:id', P('water.sales'), validate(id), sc.getSale);
router.post('/sales/:id/return', P('water.sales.void'), idempotent('water.saleReturn'), validate({ ...id, body: sv.returnBody }), sc.returnSale);
router.post('/sales/:id/void', P('water.sales.void'), validate({ ...id, body: sv.voidBody }), sc.voidSale);
router.get('/refill-sizes', P('water.sales'), validate({ query: sv.sizesQuery }), sc.listSizes);
router.post('/refill-sizes', P('water.refill.manage'), validate({ body: sv.sizeCreate }), sc.createSize);
router.put('/refill-sizes/:id', P('water.refill.manage'), validate({ ...id, body: sv.sizeUpdate }), sc.updateSize);
router.get('/customers', P('water.sales'), validate({ query: sv.customersQuery }), sc.listCustomers);
router.post('/customers', P('water.customers.manage'), validate({ body: sv.customerCreate }), sc.createCustomer);
router.put('/customers/:id', P('water.customers.manage'), validate({ ...id, body: sv.customerUpdate }), sc.updateCustomer);
router.get('/customers/:id/statement', P('water.sales'), validate({ ...id, query: sv.statementQuery }), sc.statement);
router.post('/customers/:id/payments', P('water.customers.manage'), idempotent('water.customerPayment'), validate({ ...id, body: sv.customerPayment }), sc.customerPayment);

// ---- phase 10: expenses and financial statements
router.get('/expenses', P('water.view'), validate({ query: sv.expensesQuery }), sc.listExpenses);
router.post('/expenses', P('water.expenses'), idempotent('water.expense'), validate({ body: sv.expenseCreate }), sc.createExpense);
router.get('/expenses/:id', P('water.view'), validate(id), sc.getExpense);
router.post('/expenses/:id/approve', P('water.expenses.approve'), validate({ ...id, body: sv.decideBody }), sc.approveExpense);
router.post('/expenses/:id/reject', P('water.expenses.approve'), validate({ ...id, body: sv.decideBody }), sc.rejectExpense);
router.post('/expenses/:id/void', P('water.expenses.approve'), validate({ ...id, body: sv.voidExpense }), sc.voidExpense);
router.get('/finance/profit-and-loss', P('water.finance.view'), validate({ query: sv.financeQuery }), sc.pnl);
router.get('/finance/balances', P('water.finance.view'), validate({ query: sv.balancesQuery }), sc.balances);

// ---- phase 11: reports and daily closing
router.get('/reports/sales', P('water.finance.view'), validate({ query: sv.reportQuery }), sc.salesReport);
router.get('/reports/product-profitability', P('water.finance.view'), validate({ query: sv.reportQuery }), sc.productReport);
router.get('/reports/refill-profitability', P('water.finance.view'), validate({ query: sv.reportQuery }), sc.refillReport);
router.get('/reports/master', P('water.finance.view'), validate({ query: sv.reportQuery }), sc.master);
router.get('/reports/export', P('water.finance.view'), validate({ query: sv.exportQuery }), sc.exportCsv);
router.get('/closings', P('water.closing'), validate({ query: sv.closingsQuery }), sc.listClosings);
router.post('/closings', P('water.closing'), validate({ body: sv.closingPrepare }), sc.prepareClosing);
router.get('/closings/:id', P('water.closing'), validate(id), sc.getClosing);
router.post('/closings/:id/close', P('water.closing.approve'), validate({ ...id, body: sv.closingClose }), sc.closeDay);

// ---- phase 12: integrity
router.get('/admin/integrity', P('water.admin.integrity'), validate({ query: sv.integrityQuery }), sc.integrity);

module.exports = router;
