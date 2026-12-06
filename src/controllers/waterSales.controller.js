const catchAsync = require('../utils/catchAsync');
const { sendSuccess } = require('../utils/ApiResponse');
const sale = require('../services/water/sale.service');
const setup = require('../services/water/salesSetup.service');
const expense = require('../services/water/expense.service');
const fin = require('../services/water/finance.service');
const report = require('../services/water/report.service');
const closing = require('../services/water/closing.service');
const integrity = require('../services/water/integrity.service');
const mp = require('../services/water/mpesaPay.service');
const rp = require('../services/water/receiptPayment.service');
const doc = require('../services/water/receiptDoc.service');
const h = (status, message, fn) => catchAsync(async (req, res) => sendSuccess(res, status, message, await fn(req)));
const b = (r) => r.businessId; const u = (r) => r.user;
module.exports = {
  catalog: h(200, 'Sales catalog fetched', async (r) => sale.catalog(b(r), u(r), r.query)),
  createSale: h(201, 'Sale completed', async (r) => ({ sale: await sale.createSale(b(r), u(r), r.body) })),
  listSales: h(200, 'Sales fetched', async (r) => sale.listSales(b(r), u(r), r.query)),
  getSale: h(200, 'Sale fetched', async (r) => ({ sale: await sale.getSale(b(r), u(r), r.params.id) })),
  returnSale: h(200, 'Return recorded', async (r) => ({ sale: await sale.returnSale(b(r), u(r), r.params.id, r.body) })),
  voidSale: h(200, 'Sale voided', async (r) => ({ sale: await sale.voidSale(b(r), u(r), r.params.id, r.body) })),
  listSizes: h(200, 'Refill sizes fetched', async (r) => ({ sizes: await setup.listSizes(b(r), u(r), r.query) })),
  createSize: h(201, 'Refill size created', async (r) => ({ size: await setup.createSize(b(r), u(r), r.body) })),
  updateSize: h(200, 'Refill size updated', async (r) => ({ size: await setup.updateSize(b(r), u(r), r.params.id, r.body) })),
  listCustomers: h(200, 'Customers fetched', async (r) => setup.listCustomers(b(r), u(r), r.query)),
  createCustomer: h(201, 'Customer created', async (r) => ({ customer: await setup.createCustomer(b(r), u(r), r.body) })),
  updateCustomer: h(200, 'Customer updated', async (r) => ({ customer: await setup.updateCustomer(b(r), u(r), r.params.id, r.body) })),
  statement: h(200, 'Customer statement fetched', async (r) => setup.customerStatement(b(r), u(r), r.params.id, r.query)),
  customerPayment: h(201, 'Payment recorded', async (r) => ({ payment: await setup.takePayment(b(r), u(r), r.params.id, r.body) })),
  createExpense: h(201, 'Expense recorded', async (r) => ({ expense: await expense.create(b(r), u(r), r.body) })),
  listExpenses: h(200, 'Expenses fetched', async (r) => expense.list(b(r), u(r), r.query)),
  getExpense: h(200, 'Expense fetched', async (r) => ({ expense: await expense.get(b(r), u(r), r.params.id) })),
  approveExpense: h(200, 'Expense approved', async (r) => ({ expense: await expense.decide(b(r), u(r), r.params.id, 'APPROVE', r.body.reason) })),
  rejectExpense: h(200, 'Expense rejected', async (r) => ({ expense: await expense.decide(b(r), u(r), r.params.id, 'REJECT', r.body.reason) })),
  voidExpense: h(200, 'Expense voided', async (r) => ({ expense: await expense.decide(b(r), u(r), r.params.id, 'VOID', r.body.reason) })),
  pnl: h(200, 'Profit and loss fetched', async (r) => ({ report: await fin.profitAndLoss(b(r), u(r), r.query) })),
  balances: h(200, 'Balances fetched', async (r) => ({ report: await fin.balances(b(r), u(r), r.query) })),
  salesReport: h(200, 'Sales report fetched', async (r) => ({ report: await report.salesReport(b(r), u(r), r.query) })),
  productReport: h(200, 'Product profitability fetched', async (r) => ({ report: await report.productProfitability(b(r), u(r), r.query) })),
  refillReport: h(200, 'Refill profitability fetched', async (r) => ({ report: await report.refillProfitability(b(r), u(r), r.query) })),
  master: h(200, 'Business performance report fetched', async (r) => ({ report: await report.masterReport(b(r), u(r), r.query) })),
  exportCsv: catchAsync(async (req, res) => { const x = await report.exportCsv(b(req), u(req), req.query); res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${x.filename}"`); res.send(x.csv); }),
  prepareClosing: h(200, 'Closing prepared', async (r) => ({ closing: await closing.prepare(b(r), u(r), r.body) })),
  closeDay: h(200, 'Day closed', async (r) => ({ closing: await closing.close(b(r), u(r), r.params.id, r.body) })),
  listClosings: h(200, 'Closings fetched', async (r) => closing.list(b(r), u(r), r.query)),
  getClosing: h(200, 'Closing fetched', async (r) => ({ closing: await closing.get(b(r), u(r), r.params.id) })),
  payContext: h(200, 'Payment options fetched', async (r) => mp.flags(b(r), u(r), r.query.branchId)),
  mpesaStk: h(201, 'STK push sent - check the customer\u2019s phone', async (r) => mp.stk(b(r), u(r), r.body)),
  mpesaTill: h(201, 'Waiting for the customer to pay to the Till number', async (r) => mp.till(b(r), u(r), r.body)),
  mpesaStatus: h(200, 'Status fetched', async (r) => mp.status(b(r), u(r), r.params.reference)),
  mpesaClaim: h(200, 'Payment confirmed', async (r) => mp.claim(b(r), u(r), r.params.reference, r.body.receiptCode)),
  mpesaCancel: h(200, 'Request updated', async (r) => mp.cancel(b(r), u(r), r.params.reference)),
  receiptPay: h(201, 'Supplier payment recorded', async (r) => ({ payment: await rp.pay(b(r), u(r), r.params.id, r.body) })),
  payables: h(200, 'Water supplier payables fetched', async (r) => rp.payables(b(r), u(r), r.query)),
  receipt: catchAsync(async (req, res) => {
    const d = await doc.build(b(req), u(req), req.params.id); const f = req.query.format || 'html';
    if (f === 'json') return sendSuccess(res, 200, 'Receipt fetched', d);
    res.setHeader('Content-Type', f === 'text' ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8'); res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"); return res.send(f === 'text' ? doc.text(d) : doc.html(d));
  }),
  integrity: h(200, 'Integrity check complete', async (r) => ({ report: await integrity.run(b(r), u(r), r.query) })),
};
