const { z } = require('zod');
const { objectId } = require('./common');
const { toCents } = require('../utils/money');
const { litresToMl, isWholeMl } = require('../utils/waterUnits');
const C = require('../constants/waterSales');
const { PERIODS } = require('../constants/water');

const ren = (map) => (o) => { const r = { ...o }; for (const [from, to] of Object.entries(map)) if (from in r) { r[to] = r[from]; delete r[from]; } return r; };
const money = z.coerce.number().min(0).max(1_000_000_000).transform(toCents);
const moneyPos = z.coerce.number().positive().max(1_000_000_000).transform(toCents);
const litresMl = z.coerce.number().positive().max(10_000_000).refine(isWholeMl, 'Use at most 3 decimal places').transform(litresToMl);
const text = (n) => z.string().trim().max(n);
const reason = text(300).min(5, 'Give a reason (at least 5 characters)');
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const int0 = z.coerce.number().int().min(0).max(1_000_000);
const pageQ = { page: z.coerce.number().int().min(1).optional().default(1), limit: z.coerce.number().int().min(1).max(200).optional().default(50) };
const bool = z.preprocess((v) => v === true || v === 'true' || v === '1', z.boolean());
const dateQ = { from: z.coerce.date().optional(), to: z.coerce.date().optional() };
const periodQ = { period: z.enum(PERIODS).optional().default('month'), from: ymd.optional(), to: ymd.optional(), branchId: objectId.optional() };
const needRange = (q) => q.period !== 'custom' || (q.from && q.to);
const RANGE = { message: 'Choose a start and end date for a custom range', path: ['from'] };

const saleLine = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('REFILL'), refillSizeId: objectId.optional(), customLitres: litresMl.optional(), quantity: z.coerce.number().int().min(1).max(10000), unitPrice: money.optional(), discount: money.optional() }).strict(),
  z.object({ kind: z.literal('BOTTLED'), productId: objectId, units: int0.optional(), cartons: int0.optional(), cartonId: objectId.optional(), unitPrice: money.optional(), discount: money.optional() }).strict(),
]).transform(ren({ unitPrice: 'unitPriceCents', discount: 'discountCents', customLitres: 'customMl' }));
const payment = z.object({ method: z.enum(C.PAY_METHODS), amount: moneyPos, reference: text(60).optional() }).strict().transform(ren({ amount: 'amountCents' }));
// the client may NOT send prices unless the cashier is allowed (the service enforces it); amounts are "unitPriceCents" after money() -> cents
const saleBody = z.object({ branchId: objectId, customerId: objectId.optional(), lines: z.array(saleLine).min(1).max(C.MAX_LINES), payments: z.array(payment).max(6).default([]), note: text(300).optional(), soldAt: z.coerce.date().optional() }).strict();
const returnBody = z.object({ lines: z.array(z.object({ lineId: objectId, units: z.coerce.number().int().min(1).max(1_000_000) }).strict()).min(1).max(C.MAX_LINES), refundMethod: z.enum(['CASH', 'MPESA', 'BANK', 'CREDIT_NOTE']), reason }).strict();
const voidBody = z.object({ reason, restoreWater: bool.optional().default(false), refundMethod: z.enum(['CASH', 'MPESA', 'BANK', 'CREDIT_NOTE']).optional().default('CASH') }).strict();
const salesQuery = z.object({ ...pageQ, ...dateQ, branchId: objectId.optional(), status: z.enum(C.SALE_STATUSES).optional(), kind: z.enum(C.SALE_KINDS).optional(), customerId: objectId.optional(), createdBy: objectId.optional(), search: text(60).optional(), paymentStatus: z.enum(['PAID', 'CREDIT']).optional(), method: z.enum(C.PAY_METHODS).optional() });
const catalogQuery = z.object({ branchId: objectId });

const sizeCreate = z.object({ branchId: objectId, key: z.string().trim().toLowerCase().regex(/^[a-z0-9_]{1,30}$/), label: text(40).min(1), volumeMl: litresMl.optional(), volumeLitres: litresMl.optional(), price: money, wholesalePrice: money.optional().default(0), dispensingCost: money.optional().default(0) }).strict()  .refine((b) => b.volumeMl || b.volumeLitres, { message: 'Enter the litres per container', path: ['volumeLitres'] }).transform((b) => ({ ...b, volumeMl: b.volumeMl || b.volumeLitres })).transform(ren({ price: 'priceCents', wholesalePrice: 'wholesalePriceCents', dispensingCost: 'dispensingCostCents' }));
const sizeUpdate = z.object({ label: text(40).min(1).optional(), price: money.optional(), wholesalePrice: money.optional(), dispensingCost: money.optional(), status: z.enum(['active', 'inactive']).optional() }).strict().transform(ren({ price: 'priceCents', wholesalePrice: 'wholesalePriceCents', dispensingCost: 'dispensingCostCents' }));
const sizesQuery = z.object({ branchId: objectId.optional(), status: z.enum(['active', 'inactive']).optional() });

const customerCreate = z.object({ branchId: objectId, name: text(120).min(1), phone: text(20).optional(), company: text(120).optional(), category: z.enum(C.CUSTOMER_CATEGORIES).optional(), priceLevel: z.enum(C.PRICE_LEVELS).optional(), creditLimit: money.optional() }).strict().transform(ren({ creditLimit: 'creditLimitCents' }));
const customerUpdate = z.object({ name: text(120).min(1).optional(), phone: text(20).optional(), company: text(120).optional(), category: z.enum(C.CUSTOMER_CATEGORIES).optional(), priceLevel: z.enum(C.PRICE_LEVELS).optional(), creditLimit: money.optional(), status: z.enum(['active', 'inactive']).optional() }).strict().transform(ren({ creditLimit: 'creditLimitCents' }));
const customersQuery = z.object({ ...pageQ, branchId: objectId.optional(), status: z.enum(['active', 'inactive']).optional(), category: z.enum(C.CUSTOMER_CATEGORIES).optional(), owing: bool.optional(), search: text(60).optional() });
const statementQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() });
const customerPayment = z.object({ method: z.enum(['CASH', 'MPESA', 'BANK']), amount: moneyPos, reference: text(60).optional(), paidAt: z.coerce.date().optional() }).strict().transform(ren({ amount: 'amountCents' }));

const allocation = z.object({ basis: z.enum(C.ALLOCATION_BASES).optional().default('NONE'), targetType: z.enum(['PurificationBatch', 'ProductionBatch']).optional(), targetId: objectId.optional(), note: text(200).optional() }).strict();
const expenseCreate = z.object({ branchId: objectId, category: z.enum(C.EXPENSE_CATEGORIES), description: text(300).min(3), amount: moneyPos, incurredAt: z.coerce.date().optional(), payee: text(120).optional(), paymentMethod: z.enum(['CASH', 'MPESA', 'BANK', 'UNPAID']).optional().default('CASH'), department: text(60).optional(), treatment: z.enum(C.EXPENSE_TREATMENTS).optional().default('OPERATING'), allocation: allocation.optional(), receiptRef: text(80).optional() }).strict().transform(ren({ amount: 'amountCents' }));
const decideBody = z.object({ reason: text(300).optional().default('') }).strict();
const voidExpense = z.object({ reason }).strict();
const expensesQuery = z.object({ ...pageQ, ...dateQ, branchId: objectId.optional(), category: z.enum(C.EXPENSE_CATEGORIES).optional(), status: z.enum(C.EXPENSE_STATUSES).optional(), treatment: z.enum(C.EXPENSE_TREATMENTS).optional() });

const financeQuery = z.object({ ...periodQ, compare: bool.optional().default(false) }).refine(needRange, RANGE);
const reportQuery = z.object(periodQ).refine(needRange, RANGE);
const balancesQuery = z.object({ branchId: objectId.optional() });
const exportQuery = z.object({ ...periodQ, report: z.enum(['sales', 'products', 'refills', 'pnl']), format: z.enum(['csv']).optional().default('csv') }).refine(needRange, RANGE);

const closingPrepare = z.object({ branchId: objectId, date: ymd.optional(), tankReadings: z.array(z.object({ tankId: objectId, litres: litresMl }).strict().transform(ren({ litres: 'litresMl' }))).max(100).optional().default([]), cashCounted: money.optional(), mpesaCounted: money.optional() }).strict().transform(ren({ cashCounted: 'cashCountedCents', mpesaCounted: 'mpesaCountedCents' }));
const closingClose = z.object({ acknowledgeVariances: bool.optional().default(false), reviewNote: text(500).optional() }).strict();
const closingsQuery = z.object({ ...pageQ, branchId: objectId.optional(), status: z.enum(C.CLOSING_STATUSES).optional() });
const integrityQuery = z.object({ branchId: objectId.optional() });
module.exports = { saleBody, returnBody, voidBody, salesQuery, catalogQuery, sizeCreate, sizeUpdate, sizesQuery, customerCreate, customerUpdate, customersQuery, statementQuery, customerPayment, expenseCreate, decideBody, voidExpense, expensesQuery, financeQuery, reportQuery, balancesQuery, exportQuery, closingPrepare, closingClose, closingsQuery, integrityQuery };

// ---- M-Pesa (PayHero) helpers + supplier payments for water deliveries + receipts
const refParam = z.object({ reference: z.string().trim().min(3).max(40) });
const stkBody = z.object({ branchId: objectId, phone: z.string().trim().min(9).max(20), amount: moneyPos, customerName: text(120).optional() }).strict().transform(ren({ amount: 'amountCents' }));
const tillBody = z.object({ branchId: objectId, amount: moneyPos }).strict().transform(ren({ amount: 'amountCents' }));
const claimBody = z.object({ receiptCode: z.string().trim().refine((v) => /^[A-Za-z][A-Za-z0-9]{9}$/.test(v), 'Enter the 10-character M-PESA code') }).strict();
const flagsQuery = z.object({ branchId: objectId });
const receiptPayment = z.object({ method: z.enum(['CASH', 'MPESA', 'BANK']), amount: moneyPos, reference: text(60).optional(), paidAt: z.coerce.date().optional(), note: text(200).optional() }).strict().transform(ren({ amount: 'amountCents' }));
const payablesQuery = z.object({ branchId: objectId.optional(), outstandingOnly: bool.optional().default(false), ...pageQ });
const receiptFormat = z.object({ format: z.enum(['html', 'json', 'text']).optional().default('html') });
Object.assign(module.exports, { refParam, stkBody, tillBody, claimBody, flagsQuery, receiptPayment, payablesQuery, receiptFormat });
