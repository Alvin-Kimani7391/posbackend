/** Water POS M-Pesa helpers: thin, branch-checked wrappers over the existing PayHero service (STK push, Till, poll, claim). The sale itself consumes the confirmed payment. */
const mpesa = require('../mpesa.service');
const integration = require('../integration-settings.service');
const { assertBranchAccess } = require('../../utils/branchAccess');
const MpesaTransaction = require('../../models/MpesaTransaction');
const ApiError = require('../../utils/ApiError');

async function flags(businessId, user, branchId) {
  assertBranchAccess(user, branchId); const f = await integration.getFlagsForPos(businessId);
  return { mpesaStk: !!f.mpesaEnabled, mpesaTill: !!f.mpesaManualEnabled, tillNumber: f.tillNumber || null };
}
async function stk(businessId, user, b) {
  assertBranchAccess(user, b.branchId);
  const t = await mpesa.initiateStk(businessId, b.branchId, user, { phone: b.phone, amountCents: b.amountCents, customerName: b.customerName });
  return { reference: t.reference, status: t.status };
}
async function till(businessId, user, b) {
  assertBranchAccess(user, b.branchId);
  const t = await mpesa.initiateManual(businessId, b.branchId, user, { amountCents: b.amountCents });
  return { reference: t.reference, status: t.status, tillNumber: t.tillNumber, amount: t.amount };
}
async function owned(businessId, user, reference) {
  const t = await MpesaTransaction.findOne({ businessId, reference }).select('branchId').lean();
  if (!t) throw ApiError.notFound('M-PESA transaction not found', 'MPESA_REFERENCE_NOT_FOUND'); assertBranchAccess(user, t.branchId);
}
const status = async (businessId, user, reference) => { await owned(businessId, user, reference); return mpesa.getStatus(businessId, reference); };
const claim = async (businessId, user, reference, code) => { await owned(businessId, user, reference); return mpesa.claimByCode(businessId, reference, user, code); };
const cancel = async (businessId, user, reference) => { await owned(businessId, user, reference); return mpesa.cancelManual(businessId, reference); };
module.exports = { flags, stk, till, status, claim, cancel };
