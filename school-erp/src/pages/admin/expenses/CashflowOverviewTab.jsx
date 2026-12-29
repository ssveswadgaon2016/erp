import StatCard from '../../../components/StatCard';
import FormInput from '../../../components/FormInput';
import Button from '../../../components/Button';
import {
  Wallet,
  TrendingUp,
  TrendingDown,
  Landmark,
  HandCoins,
  ArrowUpRight,
  ArrowDownRight,
  Scale,
  ReceiptIndianRupee,
} from 'lucide-react';
import { formatCurrency } from '../../../utils/helpers';

const CashflowOverviewTab = ({ dashboard, dateRange, onDateRangeChange, onApplyFilter, onViewLedger }) => {
  const cards = dashboard?.summaryCards || {};
  const bridge = dashboard?.cashflowBridge || {};
  const accounts = dashboard?.accounts || [];
  const expAnalytics = dashboard?.expenseAnalytics || {};
  const credAnalytics = dashboard?.creditAnalytics || {};
  const expSummary = expAnalytics?.summary || {};

  return (
    <div className="space-y-6">
      {/* Date Range Filter */}
      <div className="card p-4 flex flex-wrap items-end gap-3">
        <div className="w-full sm:w-44">
          <FormInput
            label="From Date"
            type="date"
            value={dateRange.from}
            onChange={(e) => onDateRangeChange({ ...dateRange, from: e.target.value })}
          />
        </div>
        <div className="w-full sm:w-44">
          <FormInput
            label="To Date"
            type="date"
            value={dateRange.to}
            onChange={(e) => onDateRangeChange({ ...dateRange, to: e.target.value })}
          />
        </div>
        <Button onClick={onApplyFilter}>Apply Range</Button>
        {(dateRange.from || dateRange.to) && (
          <Button
            variant="secondary"
            onClick={() => {
              const cleared = { from: '', to: '' };
              onDateRangeChange(cleared);
              onApplyFilter(cleared);
            }}
          >
            Clear
          </Button>
        )}
        <p className="text-xs text-slate-500 ml-auto">
          Fee collections, loans, contributions, expenses, and internal transfers are kept strictly separate.
        </p>
      </div>

      {/* 8 Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <StatCard
          title="Total Fee Collections"
          value={formatCurrency(cards.totalFeeCollections || 0)}
          trend="neutral"
          trendValue={`Current: ${formatCurrency(cards.currentYearFeeCollections || 0)} • Old: ${formatCurrency(cards.oldDuesFeeCollections || 0)}`}
          icon={ReceiptIndianRupee}
          color="bg-emerald-600"
        />
        <StatCard
          title="Other Credits Received"
          value={formatCurrency(cards.totalOtherCreditsReceived || 0)}
          trend="neutral"
          trendValue={`Loans: ${formatCurrency(credAnalytics.repayableLoansReceived || 0)} • Contrib: ${formatCurrency(credAnalytics.contributionsReceived || 0)}`}
          icon={HandCoins}
          color="bg-sky-600"
        />
        <StatCard
          title="Total Expenses"
          value={formatCurrency(cards.totalExpenses || 0)}
          trend="neutral"
          trendValue={`Ops: ${formatCurrency(cards.operatingExpenses || 0)} • Interest: ${formatCurrency(cards.interestExpenses || 0)}`}
          icon={Wallet}
          color="bg-rose-600"
        />
        <StatCard
          title="Total Cash/Bank Inflows"
          value={formatCurrency(cards.totalCashBankInflows || 0)}
          trend="neutral"
          trendValue="Fees + Other Credits (excl. transfers)"
          icon={ArrowUpRight}
          color="bg-teal-600"
        />
        <StatCard
          title="Total Cash/Bank Outflows"
          value={formatCurrency(cards.totalCashBankOutflows || 0)}
          trend="neutral"
          trendValue="Expenses + Principal Repayments"
          icon={ArrowDownRight}
          color="bg-orange-600"
        />
        <StatCard
          title="Net Cashflow"
          value={formatCurrency(cards.netCashflow || 0)}
          trend={(cards.netCashflow || 0) >= 0 ? 'up' : 'down'}
          trendValue="Inflows − Outflows"
          icon={(cards.netCashflow || 0) >= 0 ? TrendingUp : TrendingDown}
          color={(cards.netCashflow || 0) >= 0 ? 'bg-indigo-600' : 'bg-red-600'}
        />
        <StatCard
          title="Available Cash/Bank Balance"
          value={formatCurrency(cards.totalAvailableCashBankBalance || 0)}
          trend="neutral"
          trendValue="Reconciled from Ledger"
          icon={Landmark}
          color="bg-slate-800"
        />
        <StatCard
          title="Outstanding Loan Liability"
          value={formatCurrency(cards.totalOutstandingLoanLiability || 0)}
          trend="neutral"
          trendValue={`Lifetime loans − repaid`}
          icon={Scale}
          color="bg-amber-600"
        />
      </div>

      {bridge.unlinkedFeeCollectionsNote && (
        <div className="p-3 bg-amber-50 border border-amber-200 text-amber-800 text-xs rounded-lg">
          <strong>Note:</strong> {bridge.unlinkedFeeCollectionsNote}
        </div>
      )}

      {/* Cashflow Summary Bridge */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="card p-5">
          <h3 className="text-base font-semibold text-slate-800 mb-3">Cashflow Overview</h3>
          <div className="divide-y divide-slate-100 text-sm">
            <Row label="Opening Cash/Bank Balance" value={bridge.openingBalance} />
            <Row label="+ Fee Collections (Current Year)" value={bridge.currentYearFeeCollections} positive />
            <Row label="+ Old Dues Collected" value={bridge.oldDuesFeeCollections} positive />
            <Row label="+ Repayable Loans Received (Liability)" value={bridge.repayableLoans} positive />
            <Row label="+ Contributions & Savings" value={bridge.contributions} positive />
            <Row label="+ Other Credits" value={bridge.otherCreditEntries} positive />
            <Row label="− Operating Expenses" value={bridge.operatingExpenses} negative />
            <Row label="− Loan Interest Expenses" value={bridge.interestExpenses} negative />
            <Row label="− Loan Principal Repayments" value={bridge.loanPrincipalRepayments} negative />
            <div className="flex justify-between py-2 text-xs text-slate-500">
              <span>Internal Transfers Volume (net zero impact)</span>
              <span>{formatCurrency(bridge.internalTransfersVolume || 0)}</span>
            </div>
            <div className="flex justify-between pt-3 font-semibold text-slate-900">
              <span>Closing Ledger Account Balance</span>
              <span>{formatCurrency(bridge.closingBalance || 0)}</span>
            </div>
          </div>
        </div>

        {/* Account-wise Balances */}
        <div className="card p-5">
          <h3 className="text-base font-semibold text-slate-800 mb-3">Account-wise Balances</h3>
          {accounts.length === 0 ? (
            <p className="text-sm text-slate-500 py-6 text-center">No financial accounts configured yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 border-b border-slate-200">
                  <tr>
                    <th className="px-2 py-2">Account</th>
                    <th className="px-2 py-2 text-right">Opening</th>
                    <th className="px-2 py-2 text-right">Inflows</th>
                    <th className="px-2 py-2 text-right">Outflows</th>
                    <th className="px-2 py-2 text-right">Available</th>
                    <th className="px-2 py-2">Last Txn</th>
                    <th className="px-2 py-2 text-right">View</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {accounts.map((acc) => (
                    <tr key={acc._id}>
                      <td className="px-2 py-2 font-medium text-slate-800">
                        {acc.name} <span className="text-[10px] uppercase text-slate-400">({acc.type})</span>
                      </td>
                      <td className="px-2 py-2 text-right">{formatCurrency(acc.openingBalance || 0)}</td>
                      <td className="px-2 py-2 text-right text-emerald-700">{formatCurrency(acc.totalInflows || acc.totalCredits || 0)}</td>
                      <td className="px-2 py-2 text-right text-rose-700">{formatCurrency(acc.totalOutflows || acc.totalDebits || 0)}</td>
                      <td className="px-2 py-2 text-right font-semibold text-slate-900">{formatCurrency(acc.currentBalance || 0)}</td>
                      <td className="px-2 py-2 text-slate-500">
                        {acc.lastTransactionDate ? new Date(acc.lastTransactionDate).toLocaleDateString() : '—'}
                      </td>
                      <td className="px-2 py-2 text-right">
                        <button onClick={() => onViewLedger(acc)} className="text-blue-600 hover:underline">Ledger</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Expense Analytics & Credit Analytics */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="card p-5 space-y-4">
          <h3 className="text-base font-semibold text-slate-800">Expense Analytics</h3>
          <div>
            <h4 className="text-xs font-semibold uppercase text-slate-500 mb-2">Highest Expense Categories</h4>
            {(expAnalytics.highestCategories || []).length === 0 ? (
              <p className="text-xs text-slate-500">No posted expenses in selected range.</p>
            ) : (
              <div className="space-y-1.5 text-sm">
                {expAnalytics.highestCategories.slice(0, 6).map((c) => (
                  <div key={c.key} className="flex justify-between py-1 border-b border-slate-100">
                    <span className="text-slate-700">{c.label}</span>
                    <span className="font-semibold text-slate-900">{formatCurrency(c.total)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <h4 className="text-xs font-semibold uppercase text-slate-500 mb-2">Monthly Trends</h4>
              {Object.entries(expSummary.byMonth || {}).length === 0 ? (
                <p className="text-xs text-slate-500">—</p>
              ) : (
                Object.entries(expSummary.byMonth)
                  .sort(([a], [b]) => b.localeCompare(a))
                  .slice(0, 6)
                  .map(([m, v]) => (
                    <div key={m} className="flex justify-between text-xs py-1 border-b border-slate-50">
                      <span className="text-slate-600">{m}</span>
                      <span className="font-medium">{formatCurrency(v)}</span>
                    </div>
                  ))
              )}
            </div>
            <div>
              <h4 className="text-xs font-semibold uppercase text-slate-500 mb-2">By Account / Mode</h4>
              {Object.entries(expSummary.byAccount || {}).map(([acc, v]) => (
                <div key={acc} className="flex justify-between text-xs py-1 border-b border-slate-50">
                  <span className="text-slate-600 truncate pr-2">{acc}</span>
                  <span className="font-medium">{formatCurrency(v)}</span>
                </div>
              ))}
              {Object.entries(expSummary.byPaymentMode || {}).map(([mode, v]) => (
                <div key={`m-${mode}`} className="flex justify-between text-xs py-1 border-b border-slate-50">
                  <span className="uppercase text-slate-500">{mode}</span>
                  <span className="font-medium">{formatCurrency(v)}</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="card p-5 space-y-4">
          <h3 className="text-base font-semibold text-slate-800">Credit & Loan Analytics</h3>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <MiniBox label="Repayable Loans" value={credAnalytics.repayableLoansReceived} color="text-amber-700" />
            <MiniBox label="Principal Repaid (Period)" value={credAnalytics.totalPrincipalRepaid} color="text-emerald-700" />
            <MiniBox label="Contributions / Savings" value={credAnalytics.contributionsReceived} color="text-sky-700" />
            <MiniBox label="Other Credits" value={credAnalytics.otherCreditsReceived} color="text-slate-800" />
          </div>
          <div>
            <h4 className="text-xs font-semibold uppercase text-slate-500 mb-2">Source-wise Breakdown</h4>
            {(credAnalytics.bySource || []).length === 0 ? (
              <p className="text-xs text-slate-500">No credits recorded in selected range.</p>
            ) : (
              <div className="space-y-1.5 text-sm">
                {credAnalytics.bySource.map((s) => (
                  <div key={s.sourceName} className="flex justify-between py-1 border-b border-slate-100">
                    <span className="text-slate-700">{s.sourceName}</span>
                    <span className="font-semibold text-slate-900">{formatCurrency(s.total)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div>
            <h4 className="text-xs font-semibold uppercase text-slate-500 mb-2">Recent Money Received</h4>
            {(credAnalytics.recentCredits || []).length === 0 ? (
              <p className="text-xs text-slate-500">No recent credits.</p>
            ) : (
              <div className="space-y-1 text-xs">
                {credAnalytics.recentCredits.slice(0, 5).map((c) => (
                  <div key={c._id} className="flex justify-between py-1 border-b border-slate-50">
                    <span className="text-slate-700">
                      {c.sourceName} <span className="text-slate-400">({c.classification.replace('_', ' ')})</span>
                    </span>
                    <span className={c.status === 'reversed' ? 'line-through text-slate-400' : 'font-medium text-emerald-700'}>
                      {formatCurrency(c.amount)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

const Row = ({ label, value, positive, negative }) => (
  <div className="flex justify-between py-1.5">
    <span className="text-slate-600">{label}</span>
    <span className={`font-medium ${positive ? 'text-emerald-700' : negative ? 'text-rose-700' : 'text-slate-800'}`}>
      {formatCurrency(value || 0)}
    </span>
  </div>
);

const MiniBox = ({ label, value, color }) => (
  <div className="p-3 bg-slate-50 border border-slate-100 rounded-lg">
    <p className="text-[11px] text-slate-500">{label}</p>
    <p className={`text-sm font-semibold mt-0.5 ${color}`}>{formatCurrency(value || 0)}</p>
  </div>
);

export default CashflowOverviewTab;
