import { ApiError } from "./shared.js";
import { requireMethod } from "./guards.js";
import {
  adminRecover,
  adminRecoveryRegenerate,
  adminSecurity,
  changePassword,
  login,
  logout,
  me,
  register,
  setupAdmin,
} from "./auth-api.js";
import {
  customerAvatarDelete,
  customerAvatarGet,
  customerAvatarSet,
  customerBudgetDelete,
  customerBudgetSave,
  customerCardLock,
  customerDepositCreate,
  customerExternalCreate,
  customerExternalDelete,
  customerExternalTransfer,
  customerNotificationsRead,
  customerOfferToggle,
  customerOverview,
  customerPayeeCreate,
  customerPayeeDelete,
  customerPayeeUpdate,
  customerPayees,
  customerPayment,
  customerPinSet,
  customerPinStatus,
  customerPreferences,
  customerProfile,
  customerRedeem,
  customerScheduledCreate,
  customerScheduledDelete,
  customerSend,
  customerSessionRevoke,
  customerStatementCsv,
  customerTransfer,
} from "./customer-api.js";
import {
  customerBeneficiaries,
  customerBeneficiaryCreate,
  customerBeneficiaryDelete,
  customerCardRequestCancel,
  customerCardRequestCreate,
  customerLoanCancel,
  customerLoanCreate,
  customerLoanRepay,
  customerWireCancel,
  customerWireCreate,
} from "./customer-extra.js";
import {
  adminFaqCreate,
  adminFaqDelete,
  adminFaqList,
  adminFaqUpdate,
  adminSupportList,
  adminSupportMacroCreate,
  adminSupportMacroDelete,
  adminSupportMacros,
  adminSupportMacroUpdate,
  adminSupportRead,
  adminSupportReply,
  adminSupportTyping,
  customerSupportCreate,
  customerSupportHandoff,
  customerSupportList,
  customerSupportRead,
  customerSupportReply,
  customerSupportTyping,
} from "./support-api.js";
import {
  adminAccountAdjust,
  adminAccountAutoFill,
  adminAccountCreate,
  adminAccountStatus,
  adminAccountUpdate,
  adminAccounts,
  adminAudit,
  adminCustomerAvatar,
  adminCustomerCreate,
  adminCustomerDetail,
  adminCustomerReset,
  adminCustomers,
  adminCustomerUpdate,
  adminOverview,
  adminTransactionCreate,
  adminTransactionDelete,
  adminTransactions,
  adminTransactionUpdate,
} from "./admin-api.js";
import {
  adminCardRequestDecide,
  adminCardRequestList,
  adminDepositList,
  adminDepositReview,
  adminLoanDecide,
  adminLoanList,
  adminWireDecide,
  adminWireList,
} from "./admin-decisions.js";
import { adminMoneyRequestDecide, adminMoneyRequestList } from "./admin-money.js";
import {
  adminInvestmentDecide,
  adminInvestmentFundingDetails,
  adminInvestmentFundingDetailsUpdate,
  adminInvestmentPayout,
  adminInvestmentPlanCreate,
  adminInvestmentPlanDelete,
  adminInvestmentPlans,
  adminInvestmentPlanUpdate,
  adminInvestmentTransferDecide,
  adminInvestmentTransfers,
  adminInvestments,
  customerInvestmentCancel,
  customerInvestmentCreate,
  customerInvestmentFundingSession,
  customerInvestmentFundingSessionCancel,
  customerInvestmentFund,
  customerInvestmentTransferCancel,
  customerInvestmentWithdraw,
} from "./investments-api.js";

function idMatch(path, pattern) {
  const match = path.match(pattern);
  return match ? parseInt(match[1], 10) : null;
}

export async function handleApi(c) {
  const { method, path } = c;

  if (path === "/api/health") {
    requireMethod(method, "GET");
    return c.json(200, { ok: true });
  }

  if (path === "/api/auth/login") return requireMethod(method, "POST") || login(c);
  if (path === "/api/auth/register") return requireMethod(method, "POST") || register(c);
  if (path === "/api/auth/setup-admin") return requireMethod(method, "POST") || setupAdmin(c);
  if (path === "/api/auth/logout") return requireMethod(method, "POST") || logout(c);
  if (path === "/api/auth/me") return requireMethod(method, "GET") || me(c);
  if (path === "/api/auth/change-password") {
    requireMethod(method, "POST");
    return changePassword(c);
  }
  if (path === "/api/auth/admin-recover") return requireMethod(method, "POST") || adminRecover(c);

  if (path === "/api/customer/overview") {
    requireMethod(method, "GET");
    return customerOverview(c);
  }
  let id = null;
  if (path === "/api/customer/investment-wallet/funding-session") {
    requireMethod(method, "POST");
    return customerInvestmentFundingSession(c);
  }
  if (path === "/api/customer/investment-wallet/funding-session/cancel") {
    requireMethod(method, "POST");
    return customerInvestmentFundingSessionCancel(c);
  }
  if (path === "/api/customer/investment-wallet/fund") {
    requireMethod(method, "POST");
    return customerInvestmentFund(c);
  }
  if (path === "/api/customer/investment-wallet/withdraw") {
    requireMethod(method, "POST");
    return customerInvestmentWithdraw(c);
  }
  id = idMatch(path, /^\/api\/customer\/investment-wallet\/transfers\/(\d+)\/cancel$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return customerInvestmentTransferCancel(c, id);
  }
  if (path === "/api/customer/investments") {
    requireMethod(method, "POST");
    return customerInvestmentCreate(c);
  }
  id = idMatch(path, /^\/api\/customer\/investments\/(\d+)\/cancel$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return customerInvestmentCancel(c, id);
  }
  if (path === "/api/customer/wires") {
    requireMethod(method, "POST");
    return customerWireCreate(c);
  }
  id = idMatch(path, /^\/api\/customer\/wires\/(\d+)\/cancel$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return customerWireCancel(c, id);
  }
  if (path === "/api/customer/beneficiaries") {
    if (method === "GET") return customerBeneficiaries(c);
    if (method === "POST") return customerBeneficiaryCreate(c);
    throw new ApiError(405, "Method not allowed.");
  }
  id = idMatch(path, /^\/api\/customer\/beneficiaries\/(\d+)$/);
  if (id !== null) {
    requireMethod(method, "DELETE");
    return customerBeneficiaryDelete(c, id);
  }
  if (path === "/api/customer/card-requests") {
    requireMethod(method, "POST");
    return customerCardRequestCreate(c);
  }
  id = idMatch(path, /^\/api\/customer\/card-requests\/(\d+)\/cancel$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return customerCardRequestCancel(c, id);
  }
  if (path === "/api/customer/loans") {
    requireMethod(method, "POST");
    return customerLoanCreate(c);
  }
  id = idMatch(path, /^\/api\/customer\/loans\/(\d+)\/cancel$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return customerLoanCancel(c, id);
  }
  id = idMatch(path, /^\/api\/customer\/loans\/(\d+)\/repay$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return customerLoanRepay(c, id);
  }
  if (path === "/api/customer/transfers") {
    requireMethod(method, "POST");
    return customerTransfer(c);
  }
  if (path === "/api/customer/payments") {
    requireMethod(method, "POST");
    return customerPayment(c);
  }
  if (path === "/api/customer/profile") {
    requireMethod(method, "PATCH");
    return customerProfile(c);
  }
  if (path === "/api/customer/avatar") {
    if (method === "GET") return customerAvatarGet(c);
    if (method === "PATCH") return customerAvatarSet(c);
    if (method === "DELETE") return customerAvatarDelete(c);
    throw new ApiError(405, "Method not allowed.");
  }
  if (path === "/api/customer/preferences") {
    requireMethod(method, "POST");
    return customerPreferences(c);
  }
  if (path === "/api/customer/pin") {
    if (method === "GET") return customerPinStatus(c);
    if (method === "POST") return customerPinSet(c);
    throw new ApiError(405, "Method not allowed.");
  }
  if (path === "/api/customer/send") {
    requireMethod(method, "POST");
    return customerSend(c);
  }
  if (path === "/api/customer/payees") {
    if (method === "GET") return customerPayees(c);
    if (method === "POST") return customerPayeeCreate(c);
    throw new ApiError(405, "Method not allowed.");
  }
  if (path === "/api/customer/scheduled") {
    requireMethod(method, "POST");
    return customerScheduledCreate(c);
  }
  if (path === "/api/customer/notifications/read") {
    requireMethod(method, "POST");
    return customerNotificationsRead(c);
  }
  if (path === "/api/customer/support") {
    if (method === "GET") return customerSupportList(c);
    requireMethod(method, "POST");
    return customerSupportCreate(c);
  }
  id = idMatch(path, /^\/api\/customer\/support\/(\d+)\/messages$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return customerSupportReply(c, id);
  }
  id = idMatch(path, /^\/api\/customer\/support\/(\d+)\/read$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return customerSupportRead(c, id);
  }
  id = idMatch(path, /^\/api\/customer\/support\/(\d+)\/typing$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return customerSupportTyping(c, id);
  }
  id = idMatch(path, /^\/api\/customer\/support\/(\d+)\/handoff$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return customerSupportHandoff(c, id);
  }
  if (path === "/api/customer/deposits") {
    requireMethod(method, "POST");
    return customerDepositCreate(c);
  }
  if (path === "/api/customer/external-accounts") {
    requireMethod(method, "POST");
    return customerExternalCreate(c);
  }
  if (path === "/api/customer/external-transfer") {
    requireMethod(method, "POST");
    return customerExternalTransfer(c);
  }
  if (path === "/api/customer/budgets") {
    requireMethod(method, "POST");
    return customerBudgetSave(c);
  }
  if (path === "/api/customer/rewards/redeem") {
    requireMethod(method, "POST");
    return customerRedeem(c);
  }
  if (path === "/api/customer/statements.csv") {
    requireMethod(method, "GET");
    return customerStatementCsv(c);
  }
  if (path === "/api/customer/sessions/revoke") {
    requireMethod(method, "POST");
    return customerSessionRevoke(c);
  }
  id = idMatch(path, /^\/api\/customer\/payees\/(\d+)$/);
  if (id !== null) {
    if (method === "PATCH") return customerPayeeUpdate(c, id);
    if (method === "DELETE") return customerPayeeDelete(c, id);
    throw new ApiError(405, "Method not allowed.");
  }
  id = idMatch(path, /^\/api\/customer\/scheduled\/(\d+)$/);
  if (id !== null) {
    requireMethod(method, "DELETE");
    return customerScheduledDelete(c, id);
  }
  id = idMatch(path, /^\/api\/customer\/external-accounts\/(\d+)$/);
  if (id !== null) {
    requireMethod(method, "DELETE");
    return customerExternalDelete(c, id);
  }
  let match = path.match(/^\/api\/customer\/budgets\/([^/]+)$/);
  if (match) {
    requireMethod(method, "DELETE");
    return customerBudgetDelete(c, match[1]);
  }
  match = path.match(/^\/api\/customer\/offers\/([a-z0-9-]+)\/activate$/);
  if (match) {
    requireMethod(method, "POST");
    return customerOfferToggle(c, match[1]);
  }
  id = idMatch(path, /^\/api\/customer\/accounts\/(\d+)\/lock$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return customerCardLock(c, id);
  }

  if (path === "/api/admin/security") {
    requireMethod(method, "GET");
    return adminSecurity(c);
  }
  if (path === "/api/admin/security/recovery-codes") {
    requireMethod(method, "POST");
    return adminRecoveryRegenerate(c);
  }
  if (path === "/api/admin/faqs") {
    if (method === "GET") return adminFaqList(c);
    if (method === "POST") return adminFaqCreate(c);
    throw new ApiError(405, "Method not allowed.");
  }
  id = idMatch(path, /^\/api\/admin\/faqs\/(\d+)$/);
  if (id !== null) {
    if (method === "PATCH") return adminFaqUpdate(c, id);
    if (method === "DELETE") return adminFaqDelete(c, id);
    throw new ApiError(405, "Method not allowed.");
  }
  if (path === "/api/admin/support") {
    requireMethod(method, "GET");
    return adminSupportList(c);
  }
  if (path === "/api/admin/support/macros") {
    if (method === "GET") return adminSupportMacros(c);
    if (method === "POST") return adminSupportMacroCreate(c);
    throw new ApiError(405, "Method not allowed.");
  }
  id = idMatch(path, /^\/api\/admin\/support\/macros\/(\d+)$/);
  if (id !== null) {
    if (method === "PATCH") return adminSupportMacroUpdate(c, id);
    if (method === "DELETE") return adminSupportMacroDelete(c, id);
    throw new ApiError(405, "Method not allowed.");
  }
  if (path === "/api/admin/deposits") {
    requireMethod(method, "GET");
    return adminDepositList(c);
  }
  id = idMatch(path, /^\/api\/admin\/support\/(\d+)\/reply$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminSupportReply(c, id);
  }
  id = idMatch(path, /^\/api\/admin\/support\/(\d+)\/read$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminSupportRead(c, id);
  }
  id = idMatch(path, /^\/api\/admin\/support\/(\d+)\/typing$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminSupportTyping(c, id);
  }
  id = idMatch(path, /^\/api\/admin\/deposits\/(\d+)\/review$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminDepositReview(c, id);
  }

  if (path === "/api/admin/investment-plans") {
    if (method === "GET") return adminInvestmentPlans(c);
    if (method === "POST") return adminInvestmentPlanCreate(c);
    throw new ApiError(405, "Method not allowed.");
  }
  id = idMatch(path, /^\/api\/admin\/investment-plans\/(\d+)$/);
  if (id !== null) {
    if (method === "PATCH") return adminInvestmentPlanUpdate(c, id);
    if (method === "DELETE") return adminInvestmentPlanDelete(c, id);
    throw new ApiError(405, "Method not allowed.");
  }
  if (path === "/api/admin/investment-funding-details" || path === "/api/admin/investment-funding") {
    if (method === "GET") return adminInvestmentFundingDetails(c);
    if (method === "PATCH") return adminInvestmentFundingDetailsUpdate(c);
    throw new ApiError(405, "Method not allowed.");
  }
  if (path === "/api/admin/investment-transfers") {
    requireMethod(method, "GET");
    return adminInvestmentTransfers(c);
  }
  id = idMatch(path, /^\/api\/admin\/investment-transfers\/(\d+)$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminInvestmentTransferDecide(c, id);
  }
  if (path === "/api/admin/investments") {
    requireMethod(method, "GET");
    return adminInvestments(c);
  }
  id = idMatch(path, /^\/api\/admin\/investments\/(\d+)\/payout$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminInvestmentPayout(c, id);
  }
  id = idMatch(path, /^\/api\/admin\/investments\/(\d+)$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminInvestmentDecide(c, id);
  }

  if (path === "/api/admin/wires") {
    requireMethod(method, "GET");
    return adminWireList(c);
  }
  id = idMatch(path, /^\/api\/admin\/wires\/(\d+)$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminWireDecide(c, id);
  }
  if (path === "/api/admin/card-requests") {
    requireMethod(method, "GET");
    return adminCardRequestList(c);
  }
  id = idMatch(path, /^\/api\/admin\/card-requests\/(\d+)$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminCardRequestDecide(c, id);
  }
  if (path === "/api/admin/loans") {
    requireMethod(method, "GET");
    return adminLoanList(c);
  }
  id = idMatch(path, /^\/api\/admin\/loans\/(\d+)$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminLoanDecide(c, id);
  }
  if (path === "/api/admin/money-requests") {
    requireMethod(method, "GET");
    return adminMoneyRequestList(c);
  }
  id = idMatch(path, /^\/api\/admin\/money-requests\/(\d+)$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminMoneyRequestDecide(c, id);
  }

  if (path === "/api/admin/overview") {
    requireMethod(method, "GET");
    return adminOverview(c);
  }
  if (path === "/api/admin/customers") {
    if (method === "GET") return adminCustomers(c);
    if (method === "POST") return adminCustomerCreate(c);
    throw new ApiError(405, "Method not allowed.");
  }
  if (path === "/api/admin/accounts") {
    if (method === "GET") return adminAccounts(c);
    if (method === "POST") return adminAccountCreate(c);
    throw new ApiError(405, "Method not allowed.");
  }
  if (path === "/api/admin/transactions") {
    if (method === "GET") return adminTransactions(c);
    if (method === "POST") return adminTransactionCreate(c);
    throw new ApiError(405, "Method not allowed.");
  }
  if (path === "/api/admin/audit") {
    requireMethod(method, "GET");
    return adminAudit(c);
  }
  id = idMatch(path, /^\/api\/admin\/customers\/(\d+)$/);
  if (id !== null) {
    if (method === "GET") return adminCustomerDetail(c, id);
    if (method === "PATCH") return adminCustomerUpdate(c, id);
    throw new ApiError(405, "Method not allowed.");
  }
  id = idMatch(path, /^\/api\/admin\/customers\/(\d+)\/reset-password$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminCustomerReset(c, id);
  }
  id = idMatch(path, /^\/api\/admin\/customers\/(\d+)\/avatar$/);
  if (id !== null) {
    requireMethod(method, "GET");
    return adminCustomerAvatar(c, id);
  }
  id = idMatch(path, /^\/api\/admin\/accounts\/(\d+)$/);
  if (id !== null) {
    requireMethod(method, "PATCH");
    return adminAccountUpdate(c, id);
  }
  id = idMatch(path, /^\/api\/admin\/accounts\/(\d+)\/status$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminAccountStatus(c, id);
  }
  id = idMatch(path, /^\/api\/admin\/accounts\/(\d+)\/adjust$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminAccountAdjust(c, id);
  }
  id = idMatch(path, /^\/api\/admin\/accounts\/(\d+)\/auto-fill$/);
  if (id !== null) {
    requireMethod(method, "POST");
    return adminAccountAutoFill(c, id);
  }
  id = idMatch(path, /^\/api\/admin\/transactions\/(\d+)$/);
  if (id !== null) {
    if (method === "PATCH") return adminTransactionUpdate(c, id);
    if (method === "DELETE") return adminTransactionDelete(c, id);
    throw new ApiError(405, "Method not allowed.");
  }

  throw new ApiError(404, "Not found.");
}
