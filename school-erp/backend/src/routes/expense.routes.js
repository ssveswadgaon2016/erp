const express = require('express');

const {
  createExpense,
  getAllExpenses,
  getExpenseById,
  getExpenseLedgerBillHtml,
  getExpenseAttachment,
  addExpenseAttachment,
  updateExpense,
  reverseExpense,
  deleteExpense,
  listExpenseCategories,
  createExpenseCategory,
  updateExpenseCategory,
  listFinancialAccounts,
  createFinancialAccount,
  updateFinancialAccount,
  getAccountLedger,
  getExpenseAnalytics,
} = require('../controllers/expense.controller');
const {
  createCredit,
  listCredits,
  getCreditById,
  getCreditAttachment,
  reverseCredit,
  createRepayment,
  listRepayments,
  reverseRepayment,
  createTransfer,
  listTransfers,
  reverseTransfer,
  getCashflowDashboard,
  getTransactionHistory,
  deleteBlocked,
} = require('../controllers/expenseCashflow.controller');
const { verifyToken, allowRoles } = require('../middleware/auth.middleware');

const router = express.Router();

router.use(verifyToken);

// Static sub-routes MUST stay above /:id
router.get('/categories', allowRoles('admin', 'clerk'), listExpenseCategories);
router.post('/categories', allowRoles('admin'), createExpenseCategory);
router.patch('/categories/:id', allowRoles('admin'), updateExpenseCategory);

router.get('/accounts', allowRoles('admin', 'clerk'), listFinancialAccounts);
router.post('/accounts', allowRoles('admin'), createFinancialAccount);
router.patch('/accounts/:id', allowRoles('admin'), updateFinancialAccount);
router.get('/accounts/:id/ledger', allowRoles('admin'), getAccountLedger);

router.get('/analytics', allowRoles('admin'), getExpenseAnalytics);
router.get('/dashboard', allowRoles('admin'), getCashflowDashboard);
router.get('/transactions', allowRoles('admin'), getTransactionHistory);

// Credits / Money Received (Admin-only)
router.get('/credits', allowRoles('admin'), listCredits);
router.post('/credits', allowRoles('admin'), createCredit);
router.get('/credits/:creditId', allowRoles('admin'), getCreditById);
router.get('/credits/:creditId/attachments/:attachmentId', allowRoles('admin'), getCreditAttachment);
router.post('/credits/:creditId/reverse', allowRoles('admin'), reverseCredit);
router.delete('/credits/:creditId', allowRoles('admin'), deleteBlocked);

// Loan Repayments & Interest (Admin-only)
router.get('/repayments', allowRoles('admin'), listRepayments);
router.post('/repayments', allowRoles('admin'), createRepayment);
router.post('/repayments/:repaymentId/reverse', allowRoles('admin'), reverseRepayment);
router.delete('/repayments/:repaymentId', allowRoles('admin'), deleteBlocked);

// Internal Account Transfers (Admin-only)
router.get('/transfers', allowRoles('admin'), listTransfers);
router.post('/transfers', allowRoles('admin'), createTransfer);
router.post('/transfers/:transferId/reverse', allowRoles('admin'), reverseTransfer);
router.delete('/transfers/:transferId', allowRoles('admin'), deleteBlocked);

router.get('/', allowRoles('admin', 'clerk'), getAllExpenses);
router.post('/', allowRoles('admin', 'clerk'), createExpense);
router.get('/:id/bill', allowRoles('admin', 'clerk'), getExpenseLedgerBillHtml);
router.get('/:id', allowRoles('admin', 'clerk'), getExpenseById);
router.put('/:id', allowRoles('admin'), updateExpense);
router.post('/:id/reverse', allowRoles('admin'), reverseExpense);
router.delete('/:id', allowRoles('admin'), deleteExpense);
router.get('/:id/attachments/:attachmentId', allowRoles('admin', 'clerk'), getExpenseAttachment);
router.post('/:id/attachments', allowRoles('admin', 'clerk'), addExpenseAttachment);

module.exports = router;
