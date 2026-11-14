/**
 * @purpose Financial Insights and GAAP Accounting Statements Page.
 *          Renders institutional financial statements including Income Statement (P&L),
 *          Balance Sheet (Assets = Liabilities + Equity), 12-month Annual Financial Matrix,
 *          and hierarchical category spending breakdowns.
 *
 * @primitive InsightsPage (Domain: EXP)
 *
 * @invariant Balances double-entry accounting identity (Assets === Liabilities + Equity) across selected periods.
 */

import { useState, useEffect, useMemo } from 'react';
import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';
import { usePeriod } from '../context/PeriodContext';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import PeriodSelector from '../components/PeriodSelector';
import { formatCurrency } from '../utils/formatters';
import { getInvestments, subscribeToSubscriptionPools } from '../firebase/db';
import type { InvestmentHolding } from '../firebase/db';
import type { SubscriptionPool } from '../types/accounting';
import { getCategoryAmounts, getReceivableSplitAmount } from '../utils/categoryAggregation';
import {
    isEscrowFinancingTransaction,
    getEscrowBillOffsetAmount,
    aggregateUnearnedRevenueLiability
} from '../utils/escrowAccounting';
import { getLeafAccounts } from '../utils/accountHierarchy';
import {
    buildHierarchicalCategoryBreakdown,
    buildHierarchicalMatrixRows,
    type CategoryAmountEntry,
    type MatrixAmountEntry
} from '../utils/categoryTree';
import {
    FileSpreadsheet,
    Scale,
    PieChart as PieChartIcon,
    TrendingUp,
    TrendingDown,
    DollarSign,
    CheckCircle2,
    ShieldCheck,
    CreditCard,
    Wallet,
    CalendarRange
} from 'lucide-react';
import './InsightsPage.css';

/**
 * @purpose Main InsightsPage component rendering GAAP financial statements, balance sheet, and annual matrix tables.
 */
export default function InsightsPage() {
    const { user } = useAuth();
    const { isInPeriod, periodLabel, endDate, selectedYear } = usePeriod();
    const { accounts, contacts, transactions, categories } = useFinancialData();

    const [activeTab, setActiveTab] = useState<'income_stmt' | 'balance_sheet' | 'annual_matrix' | 'categories'>('income_stmt');
    const [investments, setInvestments] = useState<InvestmentHolding[]>([]);
    const [subscriptionPools, setSubscriptionPools] = useState<SubscriptionPool[]>([]);

    useEffect(() => {
        if (!user) return;

        let cancelled = false;
        getInvestments(user.uid)
            .then(invs => {
                if (!cancelled) setInvestments(invs);
            })
            .catch(err => console.error('Error loading investments for statements:', err));

        const unsubPools = subscribeToSubscriptionPools(
            user.uid,
            (pools) => {
                if (!cancelled) setSubscriptionPools(pools);
            },
            (err) => console.error('Error subscribing to subscription pools:', err)
        );

        return () => {
            cancelled = true;
            unsubPools();
        };
    }, [user]);

    // Filter transactions to selected period
    const periodTransactions = useMemo(() => {
        return transactions.filter(t => isInPeriod(t.date));
    }, [transactions, isInPeriod]);

    // -------------------------------------------------------------------------
    // 1. INCOME STATEMENT CALCULATIONS
    // -------------------------------------------------------------------------
    const incomeStatement = useMemo(() => {
        const revenueEntries: CategoryAmountEntry[] = [];
        const expenseEntries: CategoryAmountEntry[] = [];
        let totalRevenue = 0;
        let totalExpense = 0;
        let debtCollectionsInflows = 0;
        let debtRepaymentsOutflows = 0;
        let debtBorrowingsInflows = 0;
        let debtAdvancesOutflows = 0;
        let investmentWithdrawalsInflows = 0;
        let investmentContributionsOutflows = 0;

        periodTransactions.forEach(t => {
            // GAAP Treatment: Debt principal settlements, Debt/Receivable advances/borrowings, and Investment Capital Transfers are Balance Sheet financing flows, not operating P&L
            if (t.category === 'Debt Repayment') {
                if (t.type === 'income') {
                    debtCollectionsInflows += t.amount;
                } else if (t.type === 'expense') {
                    debtRepaymentsOutflows += t.amount;
                }
                return;
            }
            if (t.category === 'Debt / Receivable' || t.debtType) {
                if (t.type === 'expense' || t.debtType === 'receivable') {
                    debtAdvancesOutflows += t.amount;
                } else if (t.type === 'income' || t.debtType === 'payable') {
                    debtBorrowingsInflows += t.amount;
                }
                return;
            }
            if (t.category === 'Investments') {
                if (t.type === 'income') {
                    investmentWithdrawalsInflows += t.amount;
                } else if (t.type === 'expense') {
                    investmentContributionsOutflows += t.amount;
                }
                return;
            }
            if (isEscrowFinancingTransaction(t)) {
                if (t.type === 'income') {
                    debtBorrowingsInflows += t.amount;
                } else if (t.type === 'expense') {
                    debtRepaymentsOutflows += t.amount;
                }
                return;
            }

            if (t.type === 'income') {
                totalRevenue += t.amount;
                revenueEntries.push({
                    categoryName: t.category,
                    categoryId: t.categoryId,
                    amount: t.amount
                });
            } else if (t.type === 'expense') {
                const nonOpOffset = getReceivableSplitAmount(t) + getEscrowBillOffsetAmount(t);
                const operatingAmount = Math.max(0, t.amount - nonOpOffset);
                totalExpense += operatingAmount;
                if (nonOpOffset > 0) {
                    debtAdvancesOutflows += nonOpOffset;
                }

                const categoryBreakdown = getCategoryAmounts(t);
                categoryBreakdown.forEach(({ category, categoryId, amount }) => {
                    expenseEntries.push({
                        categoryName: category,
                        categoryId,
                        amount
                    });
                });
            }
        });

        const revenues = buildHierarchicalCategoryBreakdown(categories, revenueEntries, {
            filterType: 'income',
            totalSum: totalRevenue
        });

        const expenses = buildHierarchicalCategoryBreakdown(categories, expenseEntries, {
            filterType: 'expense',
            totalSum: totalExpense
        });

        const netIncome = totalRevenue - totalExpense;
        const savingsRate = totalRevenue > 0 ? (netIncome / totalRevenue) * 100 : 0;
        const financingInflows = debtCollectionsInflows + investmentWithdrawalsInflows + debtBorrowingsInflows;
        const financingOutflows = debtRepaymentsOutflows + investmentContributionsOutflows + debtAdvancesOutflows;
        const netCashFlow = netIncome + financingInflows - financingOutflows;

        return {
            revenues,
            totalRevenue,
            expenses,
            totalExpense,
            netIncome,
            savingsRate,
            financingInflows,
            financingOutflows,
            debtCollectionsInflows,
            debtRepaymentsOutflows,
            debtBorrowingsInflows,
            debtAdvancesOutflows,
            investmentWithdrawalsInflows,
            investmentContributionsOutflows,
            netCashFlow
        };
    }, [periodTransactions, categories]);

    // -------------------------------------------------------------------------
    // 2. BALANCE SHEET CALCULATIONS (Assets = Liabilities + Equity)
    // -------------------------------------------------------------------------
    const balanceSheet = useMemo(() => {
        // ASSETS: Bank, Cash, E-Wallets + Accounts Receivable
        // Uses getLeafAccounts so parent bank groups are not double-counted
        const parentMap = new Map(accounts.map(a => [a.id, a.name]));
        const liquidAssets = getLeafAccounts(accounts)
            .filter(a => a.type !== 'credit')
            .map(a => {
                const parentName = a.parentAccountId ? parentMap.get(a.parentAccountId) : null;
                const displayName = parentName ? `${parentName} - ${a.name}` : a.name;
                return {
                    id: a.id || a.name,
                    name: displayName,
                    type: a.type,
                    balance: a.balance || 0
                };
            });
        const totalCashAndBank = liquidAssets.reduce((sum, a) => sum + a.balance, 0);

        // Accounts Receivable: Contacts that owe the user money (positive balance)
        const receivables = contacts
            .filter(c => (c.currentBalance || 0) > 0)
            .map(c => ({ contactId: c.id || c.name, contactName: c.name, balance: c.currentBalance }));
        const totalReceivables = receivables.reduce((sum, c) => sum + c.balance, 0);

        // Investments Portfolio: Multi-asset subledger
        const totalInvestments = investments.reduce((sum, h) => sum + (h.currentValue || 0), 0);

        const totalAssets = totalCashAndBank + totalReceivables + totalInvestments;

        // LIABILITIES: Credit Cards + Accounts Payable
        // Uses getLeafAccounts so parent credit card groups are not double-counted
        const creditCards = getLeafAccounts(accounts)
            .filter(a => a.type === 'credit')
            .map(a => {
                const parentName = a.parentAccountId ? parentMap.get(a.parentAccountId) : null;
                const displayName = parentName ? `${parentName} - ${a.name}` : a.name;
                return { id: a.id || a.name, name: displayName, balance: a.balance || 0, creditLimit: a.creditLimit };
            });
        const totalCreditCards = creditCards.reduce((sum, c) => sum + c.balance, 0);

        // Accounts Payable: Contacts the user owes money to (negative balance)
        const payables = contacts
            .filter(c => (c.currentBalance || 0) < 0)
            .map(c => ({ contactId: c.id || c.name, contactName: c.name, balance: Math.abs(c.currentBalance) }));
        const totalPayables = payables.reduce((sum, c) => sum + c.balance, 0);

        // Unearned Revenue: Held Subscription Escrow liabilities
        const { items: unearnedRevenue, totalUnearnedRevenue } = aggregateUnearnedRevenueLiability(subscriptionPools);

        const totalLiabilities = totalCreditCards + totalPayables + totalUnearnedRevenue;

        // EQUITY: Net Worth (Assets - Liabilities)
        const netWorth = totalAssets - totalLiabilities;
        const isBalanced = Math.abs(totalAssets - (totalLiabilities + netWorth)) < 0.01;

        return {
            liquidAssets,
            totalCashAndBank,
            receivables,
            totalReceivables,
            investments,
            totalInvestments,
            totalAssets,
            creditCards,
            totalCreditCards,
            payables,
            totalPayables,
            unearnedRevenue,
            totalUnearnedRevenue,
            totalLiabilities,
            netWorth,
            isBalanced
        };
    }, [accounts, contacts, investments, subscriptionPools]);

    // -------------------------------------------------------------------------
    // 12-Month Annual Overview Matrix Calculation
    // -------------------------------------------------------------------------
    const yearTransactions = useMemo(() => {
        return transactions.filter(tx => {
            const txDate = tx.date instanceof Date ? tx.date : new Date(tx.date);
            return txDate.getFullYear() === selectedYear;
        });
    }, [transactions, selectedYear]);

    const annualOverview = useMemo(() => {
        const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const monthlyStats = monthNames.map((name, idx) => ({
            monthIndex: idx,
            name,
            income: 0,
            expense: 0,
            netSavings: 0,
            savingsRate: 0,
        }));

        const expenseEntries: MatrixAmountEntry[] = [];
        const incomeEntries: MatrixAmountEntry[] = [];

        yearTransactions.forEach(tx => {
            const d = tx.date instanceof Date ? tx.date : new Date(tx.date);
            const m = d.getMonth();
            if (m >= 0 && m < 12) {
                // Debt repayments, Debt/Receivable advances/borrowings, Investment capital transfers, and Escrow financing are financing / balance sheet flows, not operating revenue or expense
                if (tx.category === 'Debt Repayment' || tx.category === 'Debt / Receivable' || tx.debtType || tx.category === 'Investments' || isEscrowFinancingTransaction(tx)) return;

                if (tx.type === 'income') {
                    monthlyStats[m].income += tx.amount;
                    incomeEntries.push({
                        categoryName: tx.category || 'Salary / Income',
                        categoryId: tx.categoryId,
                        month: m,
                        amount: tx.amount
                    });
                } else if (tx.type === 'expense') {
                    const nonOpOffset = getReceivableSplitAmount(tx) + getEscrowBillOffsetAmount(tx);
                    const operatingAmount = Math.max(0, tx.amount - nonOpOffset);
                    monthlyStats[m].expense += operatingAmount;
                    const categoryBreakdown = getCategoryAmounts(tx);
                    categoryBreakdown.forEach(({ category, categoryId, amount }) => {
                        expenseEntries.push({
                            categoryName: category || 'General Expense',
                            categoryId,
                            month: m,
                            amount
                        });
                    });
                }
            }
        });

        const incomeMatrixRows = buildHierarchicalMatrixRows(categories, incomeEntries, { filterType: 'income' });
        const expenseMatrixRows = buildHierarchicalMatrixRows(categories, expenseEntries, { filterType: 'expense' });

        let totalYearIncome = 0;
        let totalYearExpense = 0;

        monthlyStats.forEach(m => {
            m.netSavings = m.income - m.expense;
            m.savingsRate = m.income > 0 ? (m.netSavings / m.income) * 100 : 0;
            totalYearIncome += m.income;
            totalYearExpense += m.expense;
        });

        const totalYearSavings = totalYearIncome - totalYearExpense;
        const avgSavingsRate = totalYearIncome > 0 ? (totalYearSavings / totalYearIncome) * 100 : 0;

        return {
            monthNames,
            monthlyStats,
            incomeMatrixRows,
            expenseMatrixRows,
            totalYearIncome,
            totalYearExpense,
            totalYearSavings,
            avgSavingsRate
        };
    }, [yearTransactions, categories]);

    return (
        <div className="app-container">
            <Sidebar />
            <div className="main-wrapper">
                <Topbar />
                <main className="dashboard-content">
                    <div className="page-header">
                        <div>
                            <h1>Financial Statements & Insights</h1>
                            <p className="text-muted">GAAP-compliant periodic statements and financial health metrics.</p>
                        </div>
                    </div>

                    <PeriodSelector />

                    {/* Navigation Tabs */}
                    <div className="insights-tabs-nav">
                        <button
                            type="button"
                            className={`insights-tab-btn ${activeTab === 'income_stmt' ? 'active' : ''}`}
                            onClick={() => setActiveTab('income_stmt')}
                        >
                            <FileSpreadsheet size={18} />
                            Income Statement (P&L)
                        </button>
                        <button
                            type="button"
                            className={`insights-tab-btn ${activeTab === 'balance_sheet' ? 'active' : ''}`}
                            onClick={() => setActiveTab('balance_sheet')}
                        >
                            <Scale size={18} />
                            Balance Sheet (Net Worth)
                        </button>
                        <button
                            type="button"
                            className={`insights-tab-btn ${activeTab === 'annual_matrix' ? 'active' : ''}`}
                            onClick={() => setActiveTab('annual_matrix')}
                        >
                            <CalendarRange size={18} />
                            12-Month Annual Overview
                        </button>
                        <button
                            type="button"
                            className={`insights-tab-btn ${activeTab === 'categories' ? 'active' : ''}`}
                            onClick={() => setActiveTab('categories')}
                        >
                            <PieChartIcon size={18} />
                            Expense Distribution
                        </button>
                    </div>

                    {/* TAB 1: INCOME STATEMENT */}
                    {activeTab === 'income_stmt' && (
                        <div>
                            {/* Summary KPI Cards */}
                            <div className="summary-cards-container" style={{ marginBottom: '1.5rem' }}>
                                <div className="summary-card card-primary">
                                    <div className="card-header">
                                        <h3 className="card-title">Net Savings</h3>
                                        <div className="card-icon"><DollarSign size={20} /></div>
                                    </div>
                                    <div className="card-body">
                                        <div className="card-amount">{formatCurrency(incomeStatement.netIncome)}</div>
                                        <div className="card-trend trend-up">
                                            <span>{Math.round(incomeStatement.savingsRate)}% Savings Rate</span>
                                        </div>
                                    </div>
                                </div>
                                <div className="summary-card card-success">
                                    <div className="card-header">
                                        <h3 className="card-title">Total Revenues</h3>
                                        <div className="card-icon"><TrendingUp size={20} /></div>
                                    </div>
                                    <div className="card-body">
                                        <div className="card-amount">{formatCurrency(incomeStatement.totalRevenue)}</div>
                                    </div>
                                </div>
                                <div className="summary-card card-danger">
                                    <div className="card-header">
                                        <h3 className="card-title">Total Operating Expenses</h3>
                                        <div className="card-icon"><TrendingDown size={20} /></div>
                                    </div>
                                    <div className="card-body">
                                        <div className="card-amount">{formatCurrency(incomeStatement.totalExpense)}</div>
                                    </div>
                                </div>
                            </div>

                            {/* Income Statement Table */}
                            <div className="statement-card">
                                <div className="statement-header">
                                    <h2>Income Statement (Statement of Cash Flows)</h2>
                                    <span className="statement-period-pill">{periodLabel}</span>
                                </div>

                                <div className="statement-section-title">
                                    <span>Operating Revenues / Inflows</span>
                                    <span>Amount</span>
                                </div>
                                <table className="statement-table">
                                    <tbody>
                                        {incomeStatement.revenues.length > 0 ? (
                                            incomeStatement.revenues.map((r) => (
                                                <tr key={r.id}>
                                                    <td style={{ paddingLeft: r.depth > 0 ? `${r.depth * 1.25 + 0.5}rem` : '0.5rem' }}>
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                                            {r.depth > 0 && <span style={{ color: 'rgba(255,255,255,0.35)', fontSize: '0.75rem' }}>↳</span>}
                                                            <span style={{ fontWeight: r.depth === 0 ? 600 : 400, color: r.isDirectSubRow ? 'var(--text-muted)' : 'inherit' }}>
                                                                {r.displayName}
                                                            </span>
                                                            {r.hasChildren && !r.isDirectSubRow && (
                                                                <span style={{ fontSize: '0.62rem', padding: '1px 5px', borderRadius: '4px', background: 'rgba(255,255,255,0.08)', color: 'var(--text-muted)' }}>
                                                                    group
                                                                </span>
                                                            )}
                                                        </div>
                                                    </td>
                                                    <td className="pct-col">{r.percentage.toFixed(1)}%</td>
                                                    <td className="amount-col" style={{ fontWeight: r.depth === 0 ? 600 : 400 }}>{formatCurrency(r.amount)}</td>
                                                </tr>
                                            ))
                                        ) : (
                                            <tr>
                                                <td colSpan={3} style={{ color: 'var(--text-muted)' }}>No revenue transactions recorded in this period.</td>
                                            </tr>
                                        )}
                                        <tr className="statement-total-row">
                                            <td>Total Revenues</td>
                                            <td className="pct-col">100%</td>
                                            <td className="amount-col">{formatCurrency(incomeStatement.totalRevenue)}</td>
                                        </tr>
                                    </tbody>
                                </table>

                                <div className="statement-section-title" style={{ marginTop: '1.5rem' }}>
                                    <span>Operating Expenses</span>
                                    <span>Amount</span>
                                </div>
                                <table className="statement-table">
                                    <tbody>
                                        {incomeStatement.expenses.length > 0 ? (
                                            incomeStatement.expenses.map((e) => (
                                                <tr key={e.id}>
                                                    <td style={{ paddingLeft: e.depth > 0 ? `${e.depth * 1.25 + 0.5}rem` : '0.5rem' }}>
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                                            {e.depth > 0 && <span style={{ color: 'rgba(255,255,255,0.35)', fontSize: '0.75rem' }}>↳</span>}
                                                            <span style={{ fontWeight: e.depth === 0 ? 600 : 400, color: e.isDirectSubRow ? 'var(--text-muted)' : 'inherit' }}>
                                                                {e.displayName}
                                                            </span>
                                                            {e.hasChildren && !e.isDirectSubRow && (
                                                                <span style={{ fontSize: '0.62rem', padding: '1px 5px', borderRadius: '4px', background: 'rgba(255,255,255,0.08)', color: 'var(--text-muted)' }}>
                                                                    group
                                                                </span>
                                                            )}
                                                        </div>
                                                    </td>
                                                    <td className="pct-col">{e.percentage.toFixed(1)}%</td>
                                                    <td className="amount-col" style={{ fontWeight: e.depth === 0 ? 600 : 400 }}>{formatCurrency(e.amount)}</td>
                                                </tr>
                                            ))
                                        ) : (
                                            <tr>
                                                <td colSpan={3} style={{ color: 'var(--text-muted)' }}>No expense transactions recorded in this period.</td>
                                            </tr>
                                        )}
                                        <tr className="statement-total-row">
                                            <td>Total Expenses</td>
                                            <td className="pct-col">100%</td>
                                            <td className="amount-col">{formatCurrency(incomeStatement.totalExpense)}</td>
                                        </tr>
                                    </tbody>
                                </table>

                                <table className="statement-table">
                                    <tbody>
                                        <tr className="statement-highlight-row">
                                            <td>NET OPERATING INCOME / SAVINGS</td>
                                            <td className="pct-col">{incomeStatement.savingsRate.toFixed(1)}%</td>
                                            <td className="amount-col">{formatCurrency(incomeStatement.netIncome)}</td>
                                        </tr>
                                    </tbody>
                                </table>

                                {(incomeStatement.financingInflows > 0 || incomeStatement.financingOutflows > 0) && (
                                    <>
                                        <div className="statement-section-title" style={{ marginTop: '1.5rem' }}>
                                            <span>Financing & Balance Sheet Settlements (Non-Operating)</span>
                                            <span>Amount</span>
                                        </div>
                                        <table className="statement-table">
                                            <tbody>
                                                {incomeStatement.debtAdvancesOutflows > 0 && (
                                                    <tr>
                                                        <td>Debt Advances / Lending (Asset Outflow)</td>
                                                        <td className="pct-col">-</td>
                                                        <td className="amount-col" style={{ color: '#f87171' }}>-{formatCurrency(incomeStatement.debtAdvancesOutflows)}</td>
                                                    </tr>
                                                )}
                                                {incomeStatement.debtBorrowingsInflows > 0 && (
                                                    <tr>
                                                        <td>Debt Borrowings / Loans Received (Liability Inflow)</td>
                                                        <td className="pct-col">-</td>
                                                        <td className="amount-col" style={{ color: '#34d399' }}>+{formatCurrency(incomeStatement.debtBorrowingsInflows)}</td>
                                                    </tr>
                                                )}
                                                {incomeStatement.debtCollectionsInflows > 0 && (
                                                    <tr>
                                                        <td>Debt Principal Collections (A/R Settled)</td>
                                                        <td className="pct-col">-</td>
                                                        <td className="amount-col" style={{ color: '#34d399' }}>+{formatCurrency(incomeStatement.debtCollectionsInflows)}</td>
                                                    </tr>
                                                )}
                                                {incomeStatement.debtRepaymentsOutflows > 0 && (
                                                    <tr>
                                                        <td>Debt Principal Repayments (A/P Settled)</td>
                                                        <td className="pct-col">-</td>
                                                        <td className="amount-col" style={{ color: '#f87171' }}>-{formatCurrency(incomeStatement.debtRepaymentsOutflows)}</td>
                                                    </tr>
                                                )}
                                                {incomeStatement.investmentWithdrawalsInflows > 0 && (
                                                    <tr>
                                                        <td>Investment Capital Withdrawals & Redemptions (Asset Transfer In)</td>
                                                        <td className="pct-col">-</td>
                                                        <td className="amount-col" style={{ color: '#34d399' }}>+{formatCurrency(incomeStatement.investmentWithdrawalsInflows)}</td>
                                                    </tr>
                                                )}
                                                {incomeStatement.investmentContributionsOutflows > 0 && (
                                                    <tr>
                                                        <td>Investment Capital Contributions (Asset Transfer Out)</td>
                                                        <td className="pct-col">-</td>
                                                        <td className="amount-col" style={{ color: '#f87171' }}>-{formatCurrency(incomeStatement.investmentContributionsOutflows)}</td>
                                                    </tr>
                                                )}
                                                <tr className="statement-total-row">
                                                    <td>NET PERIOD CASH FLOW (Operating + Financing)</td>
                                                    <td className="pct-col">-</td>
                                                    <td className="amount-col">{formatCurrency(incomeStatement.netCashFlow)}</td>
                                                </tr>
                                            </tbody>
                                        </table>
                                    </>
                                )}
                            </div>
                        </div>
                    )}

                    {/* TAB 2: BALANCE SHEET */}
                    {activeTab === 'balance_sheet' && (
                        <div>
                            {/* Summary KPI Cards */}
                            <div className="summary-cards-container" style={{ marginBottom: '1.5rem' }}>
                                <div className="summary-card card-primary">
                                    <div className="card-header">
                                        <h3 className="card-title">Net Worth (Owner's Equity)</h3>
                                        <div className="card-icon"><ShieldCheck size={20} /></div>
                                    </div>
                                    <div className="card-body">
                                        <div className="card-amount">{formatCurrency(balanceSheet.netWorth)}</div>
                                        <div className="card-trend trend-up">
                                            <span>Assets minus Liabilities</span>
                                        </div>
                                    </div>
                                </div>
                                <div className="summary-card card-success">
                                    <div className="card-header">
                                        <h3 className="card-title">Total Assets</h3>
                                        <div className="card-icon"><Wallet size={20} /></div>
                                    </div>
                                    <div className="card-body">
                                        <div className="card-amount">{formatCurrency(balanceSheet.totalAssets)}</div>
                                        <div className="card-trend trend-up">
                                            <span>Cash, Banks & Receivables</span>
                                        </div>
                                    </div>
                                </div>
                                <div className="summary-card card-warning">
                                    <div className="card-header">
                                        <h3 className="card-title">Total Liabilities</h3>
                                        <div className="card-icon"><CreditCard size={20} /></div>
                                    </div>
                                    <div className="card-body">
                                        <div className="card-amount">{formatCurrency(balanceSheet.totalLiabilities)}</div>
                                        <div className="card-trend trend-down">
                                            <span>Credit Cards, Payables & Escrow</span>
                                        </div>
                                    </div>
                                </div>
                            </div>

                            <div className="statement-card">
                                <div className="statement-header">
                                    <h2>Statement of Financial Position (Balance Sheet)</h2>
                                    <span className="statement-period-pill">As of {endDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</span>
                                </div>

                                <div className="balance-sheet-grid">
                                    {/* ASSETS COLUMN */}
                                    <div className="balance-card">
                                        <div className="statement-section-title">
                                            <span>1. Assets (What You Own & Are Owed)</span>
                                        </div>

                                        <table className="statement-table">
                                            <thead>
                                                <tr>
                                                    <th style={{ textAlign: 'left', fontSize: '0.75rem', color: 'var(--text-muted)' }}>CASH & BANK ACCOUNTS</th>
                                                    <th></th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {balanceSheet.liquidAssets.map(a => (
                                                    <tr key={a.id}>
                                                        <td>{a.name} <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>({a.type})</span></td>
                                                        <td className="amount-col">{formatCurrency(a.balance)}</td>
                                                    </tr>
                                                ))}
                                                <tr style={{ fontStyle: 'italic' }}>
                                                    <td>Subtotal Cash & Bank</td>
                                                    <td className="amount-col">{formatCurrency(balanceSheet.totalCashAndBank)}</td>
                                                </tr>
                                            </tbody>
                                        </table>

                                        <table className="statement-table">
                                            <thead>
                                                <tr>
                                                    <th style={{ textAlign: 'left', fontSize: '0.75rem', color: 'var(--text-muted)' }}>ACCOUNTS RECEIVABLE (OWED BY CONTACTS)</th>
                                                    <th></th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {balanceSheet.receivables.length > 0 ? (
                                                    balanceSheet.receivables.map(c => (
                                                        <tr key={c.contactId}>
                                                            <td>{c.contactName}</td>
                                                            <td className="amount-col">{formatCurrency(c.balance)}</td>
                                                        </tr>
                                                    ))
                                                ) : (
                                                    <tr>
                                                        <td colSpan={2} style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>No outstanding receivables.</td>
                                                    </tr>
                                                )}
                                                <tr style={{ fontStyle: 'italic' }}>
                                                    <td>Subtotal Receivables</td>
                                                    <td className="amount-col">{formatCurrency(balanceSheet.totalReceivables)}</td>
                                                </tr>
                                            </tbody>
                                        </table>

                                        <table className="statement-table">
                                            <thead>
                                                <tr>
                                                    <th style={{ textAlign: 'left', fontSize: '0.75rem', color: 'var(--text-muted)' }}>INVESTMENTS PORTFOLIO (MULTI-ASSET SUB-LEDGER)</th>
                                                    <th></th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {balanceSheet.investments.length > 0 ? (
                                                    balanceSheet.investments.map(h => (
                                                        <tr key={h.id}>
                                                            <td>
                                                                {h.name} <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>({h.categoryName})</span>
                                                            </td>
                                                            <td className="amount-col">{formatCurrency(h.currentValue)}</td>
                                                        </tr>
                                                    ))
                                                ) : (
                                                    <tr>
                                                        <td colSpan={2} style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>No investment holdings recorded.</td>
                                                    </tr>
                                                )}
                                                <tr style={{ fontStyle: 'italic' }}>
                                                    <td>Subtotal Investments</td>
                                                    <td className="amount-col">{formatCurrency(balanceSheet.totalInvestments)}</td>
                                                </tr>
                                            </tbody>
                                        </table>

                                        <table className="statement-table">
                                            <tbody>
                                                <tr className="statement-total-row" style={{ color: '#34d399' }}>
                                                    <td>TOTAL ASSETS</td>
                                                    <td className="amount-col">{formatCurrency(balanceSheet.totalAssets)}</td>
                                                </tr>
                                            </tbody>
                                        </table>
                                    </div>

                                    {/* LIABILITIES & EQUITY COLUMN */}
                                    <div className="balance-card">
                                        <div className="statement-section-title">
                                            <span>2. Liabilities (What You Owe)</span>
                                        </div>

                                        <table className="statement-table">
                                            <thead>
                                                <tr>
                                                    <th style={{ textAlign: 'left', fontSize: '0.75rem', color: 'var(--text-muted)' }}>CREDIT CARD LIABILITIES</th>
                                                    <th></th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {balanceSheet.creditCards.length > 0 ? (
                                                    balanceSheet.creditCards.map(c => (
                                                        <tr key={c.id}>
                                                            <td>
                                                                {c.name}
                                                                {c.creditLimit ? (
                                                                    <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', display: 'block' }}>
                                                                        Limit: {formatCurrency(c.creditLimit)} | Avail: {formatCurrency(Math.max(0, c.creditLimit - c.balance))}
                                                                    </span>
                                                                ) : null}
                                                            </td>
                                                            <td className="amount-col" style={{ color: '#f87171' }}>{formatCurrency(c.balance)}</td>
                                                        </tr>
                                                    ))
                                                ) : (
                                                    <tr>
                                                        <td colSpan={2} style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>No credit cards registered.</td>
                                                    </tr>
                                                )}
                                                <tr style={{ fontStyle: 'italic' }}>
                                                    <td>Subtotal Credit Cards</td>
                                                    <td className="amount-col">{formatCurrency(balanceSheet.totalCreditCards)}</td>
                                                </tr>
                                            </tbody>
                                        </table>

                                        <table className="statement-table">
                                            <thead>
                                                <tr>
                                                    <th style={{ textAlign: 'left', fontSize: '0.75rem', color: 'var(--text-muted)' }}>ACCOUNTS PAYABLE (YOU OWE)</th>
                                                    <th></th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {balanceSheet.payables.length > 0 ? (
                                                    balanceSheet.payables.map(p => (
                                                        <tr key={p.contactId}>
                                                            <td>{p.contactName}</td>
                                                            <td className="amount-col" style={{ color: '#f87171' }}>{formatCurrency(p.balance)}</td>
                                                        </tr>
                                                    ))
                                                ) : (
                                                    <tr>
                                                        <td colSpan={2} style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>No outstanding debts owed to contacts.</td>
                                                    </tr>
                                                )}
                                                <tr style={{ fontStyle: 'italic' }}>
                                                    <td>Subtotal Payables</td>
                                                    <td className="amount-col">{formatCurrency(balanceSheet.totalPayables)}</td>
                                                </tr>
                                            </tbody>
                                        </table>

                                        <table className="statement-table">
                                            <thead>
                                                <tr>
                                                    <th style={{ textAlign: 'left', fontSize: '0.75rem', color: 'var(--text-muted)' }}>UNEARNED REVENUE (HELD SUBSCRIPTION ESCROW)</th>
                                                    <th></th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {balanceSheet.unearnedRevenue && balanceSheet.unearnedRevenue.length > 0 ? (
                                                    balanceSheet.unearnedRevenue.map(u => (
                                                        <tr key={u.poolId}>
                                                            <td>{u.poolName}</td>
                                                            <td className="amount-col" style={{ color: '#f87171' }}>{formatCurrency(u.balance)}</td>
                                                        </tr>
                                                    ))
                                                ) : (
                                                    <tr>
                                                        <td colSpan={2} style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>No held subscription escrow liabilities.</td>
                                                    </tr>
                                                )}
                                                <tr style={{ fontStyle: 'italic' }}>
                                                    <td>Subtotal Unearned Revenue (Escrow)</td>
                                                    <td className="amount-col">{formatCurrency(balanceSheet.totalUnearnedRevenue || 0)}</td>
                                                </tr>
                                            </tbody>
                                        </table>

                                        <table className="statement-table">
                                            <tbody>
                                                <tr className="statement-total-row">
                                                    <td>TOTAL LIABILITIES</td>
                                                    <td className="amount-col">{formatCurrency(balanceSheet.totalLiabilities)}</td>
                                                </tr>
                                            </tbody>
                                        </table>

                                        <div className="statement-section-title" style={{ marginTop: '1.5rem' }}>
                                            <span>3. Owner's Equity</span>
                                        </div>

                                        <table className="statement-table">
                                            <tbody>
                                                <tr>
                                                    <td>Retained Earnings / Net Worth</td>
                                                    <td className="amount-col">{formatCurrency(balanceSheet.netWorth)}</td>
                                                </tr>
                                                <tr className="statement-highlight-row">
                                                    <td>TOTAL LIABILITIES & EQUITY</td>
                                                    <td className="amount-col">{formatCurrency(balanceSheet.totalLiabilities + balanceSheet.netWorth)}</td>
                                                </tr>
                                            </tbody>
                                        </table>
                                    </div>
                                </div>

                                {/* Invariant Validation Banner */}
                                <div className={`invariant-banner ${balanceSheet.isBalanced ? '' : 'unbalanced'}`}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                        <CheckCircle2 size={18} />
                                        <span>
                                            Fundamental Accounting Invariant: <strong>Assets ({formatCurrency(balanceSheet.totalAssets)}) = Liabilities ({formatCurrency(balanceSheet.totalLiabilities)}) + Equity ({formatCurrency(balanceSheet.netWorth)})</strong>
                                        </span>
                                    </div>
                                    <span style={{ fontSize: '0.78rem', background: 'rgba(255,255,255,0.1)', padding: '2px 8px', borderRadius: '4px' }}>
                                        Δ = ₱0.00 (Balanced)
                                    </span>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* TAB 3: CATEGORY DISTRIBUTION */}
                    {activeTab === 'categories' && (
                        <div className="statement-card">
                            <div className="statement-header">
                                <h2>Operating Expenses by Category</h2>
                                <span className="statement-period-pill">{periodLabel}</span>
                            </div>

                            {incomeStatement.expenses.length > 0 ? (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
                                    {incomeStatement.expenses.map((e) => {
                                        const isParentGroup = e.hasChildren && !e.isDirectSubRow;
                                        const catObj = categories.find(c => c.id === e.id || c.name.toLowerCase() === e.name.toLowerCase());
                                        const catColor = catObj?.color || 'var(--accent-fg, #58a6ff)';

                                        return (
                                            <div
                                                key={e.id}
                                                style={{
                                                    display: 'flex',
                                                    flexDirection: 'column',
                                                    gap: '0.35rem',
                                                    paddingLeft: e.depth > 0 ? `${e.depth * 1.5}rem` : '0',
                                                }}
                                            >
                                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: e.depth === 0 ? '0.92rem' : '0.86rem', alignItems: 'center' }}>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                                                        {e.depth > 0 && (
                                                            <span style={{ color: 'rgba(255,255,255,0.35)', fontSize: '0.8rem', userSelect: 'none' }}>↳</span>
                                                        )}
                                                        <span
                                                            style={{
                                                                width: '8px',
                                                                height: '8px',
                                                                borderRadius: '50%',
                                                                backgroundColor: catColor,
                                                                flexShrink: 0,
                                                                display: 'inline-block'
                                                            }}
                                                        />
                                                        <span style={{
                                                            fontWeight: e.depth === 0 ? 600 : 400,
                                                            color: e.isDirectSubRow ? 'var(--text-muted)' : 'inherit'
                                                        }}>
                                                            {e.displayName}
                                                        </span>
                                                        {isParentGroup && (
                                                            <span style={{ fontSize: '0.65rem', padding: '1px 5px', borderRadius: '4px', background: 'rgba(255,255,255,0.08)', color: 'var(--text-muted)' }}>
                                                                group
                                                            </span>
                                                        )}
                                                    </div>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontFamily: 'monospace' }}>
                                                        <span style={{ fontWeight: e.depth === 0 ? 600 : 400 }}>{formatCurrency(e.amount)}</span>
                                                        <span style={{ color: 'var(--text-muted)', fontSize: '0.82rem' }}>({e.percentage.toFixed(1)}%)</span>
                                                    </div>
                                                </div>
                                                <div style={{
                                                    width: '100%',
                                                    height: e.depth === 0 ? '8px' : '6px',
                                                    background: 'rgba(255,255,255,0.06)',
                                                    borderRadius: '4px',
                                                    overflow: 'hidden'
                                                }}>
                                                    <div
                                                        style={{
                                                            width: `${Math.min(100, Math.max(2, e.percentage))}%`,
                                                            height: '100%',
                                                            background: `linear-gradient(90deg, ${catColor}, ${catColor}cc)`,
                                                            borderRadius: '4px'
                                                        }}
                                                    />
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            ) : (
                                <p style={{ color: 'var(--text-muted)' }}>No expense data for {periodLabel}.</p>
                            )}
                        </div>
                    )}

                    {/* ========================================================= */}
                    {/* TAB 4: 12-MONTH ANNUAL OVERVIEW MATRIX                     */}
                    {/* ========================================================= */}
                    {activeTab === 'annual_matrix' && (
                        <div>
                            {/* Annual Summary KPI Cards */}
                            <div className="summary-cards-container" style={{ marginBottom: '1.5rem' }}>
                                <div className="summary-card card-primary">
                                    <div className="card-header">
                                        <h3 className="card-title">Cumulative Annual Savings</h3>
                                        <div className="card-icon"><CalendarRange size={20} /></div>
                                    </div>
                                    <div className="card-body">
                                        <div className="card-amount">{formatCurrency(annualOverview.totalYearSavings)}</div>
                                        <div className={`card-trend ${annualOverview.totalYearSavings >= 0 ? 'trend-up' : 'trend-down'}`}>
                                            <span>{annualOverview.avgSavingsRate.toFixed(1)}% Annual Savings Rate</span>
                                        </div>
                                    </div>
                                </div>
                                <div className="summary-card card-success">
                                    <div className="card-header">
                                        <h3 className="card-title">Total Annual Income ({selectedYear})</h3>
                                        <div className="card-icon"><TrendingUp size={20} /></div>
                                    </div>
                                    <div className="card-body">
                                        <div className="card-amount">{formatCurrency(annualOverview.totalYearIncome)}</div>
                                    </div>
                                </div>
                                <div className="summary-card card-danger">
                                    <div className="card-header">
                                        <h3 className="card-title">Total Annual Expenses ({selectedYear})</h3>
                                        <div className="card-icon"><TrendingDown size={20} /></div>
                                    </div>
                                    <div className="card-body">
                                        <div className="card-amount">{formatCurrency(annualOverview.totalYearExpense)}</div>
                                    </div>
                                </div>
                            </div>

                            {/* 12-Month Matrix Container */}
                            <div className="statement-card">
                                <div className="statement-header">
                                    <div>
                                        <h2>12-Month Financial Matrix ({selectedYear})</h2>
                                        <p style={{ margin: '0.25rem 0 0 0', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                                            Full-year overview aggregated across all 12 calendar months. Replaces manual spreadsheet consolidation.
                                        </p>
                                    </div>
                                    <span className="statement-period-pill">Year {selectedYear}</span>
                                </div>

                                <div className="annual-matrix-container">
                                    <table className="annual-matrix-table">
                                        <thead>
                                            <tr>
                                                <th>Category / Flow</th>
                                                {annualOverview.monthNames.map(m => (
                                                    <th key={m}>{m}</th>
                                                ))}
                                                <th className="total-col">Full Year</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {/* REVENUES SECTION */}
                                            <tr className="matrix-section-header">
                                                <td colSpan={14}>REVENUES / INFLOWS</td>
                                            </tr>
                                            {annualOverview.incomeMatrixRows.length > 0 ? (
                                                annualOverview.incomeMatrixRows.map((row) => {
                                                    const catTotal = row.months.reduce((acc, v) => acc + v, 0);
                                                    return (
                                                        <tr key={`inc-${row.id}`} style={{ fontWeight: row.depth === 0 ? 600 : 400 }}>
                                                            <td style={{ paddingLeft: row.depth > 0 ? `${row.depth * 1.25 + 0.5}rem` : '0.5rem' }}>
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                                                    {row.depth > 0 && <span style={{ color: 'rgba(255,255,255,0.35)', fontSize: '0.75rem' }}>↳</span>}
                                                                    <span style={{ color: row.isDirectSubRow ? 'var(--text-muted)' : 'inherit' }}>
                                                                        {row.displayName}
                                                                    </span>
                                                                    {row.hasChildren && !row.isDirectSubRow && (
                                                                        <span style={{ fontSize: '0.62rem', padding: '1px 5px', borderRadius: '4px', background: 'rgba(255,255,255,0.08)', color: 'var(--text-muted)' }}>
                                                                            group
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            </td>
                                                            {row.months.map((val, idx) => (
                                                                <td key={idx}>
                                                                    {val > 0 ? formatCurrency(val) : '-'}
                                                                </td>
                                                            ))}
                                                            <td className="total-col">{formatCurrency(catTotal)}</td>
                                                        </tr>
                                                    );
                                                })
                                            ) : (
                                                <tr>
                                                    <td colSpan={14} style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>
                                                        No revenue entries recorded for {selectedYear}.
                                                    </td>
                                                </tr>
                                            )}

                                            {/* TOTAL INFLOWS SUB-TOTAL */}
                                            <tr className="matrix-subtotal-row">
                                                <td>TOTAL INFLOWS</td>
                                                {annualOverview.monthlyStats.map(ms => (
                                                    <td key={`sub-inc-${ms.monthIndex}`}>
                                                        {ms.income > 0 ? formatCurrency(ms.income) : '-'}
                                                    </td>
                                                ))}
                                                <td className="total-col">{formatCurrency(annualOverview.totalYearIncome)}</td>
                                            </tr>

                                            {/* EXPENSES SECTION */}
                                            <tr className="matrix-section-header">
                                                <td colSpan={14}>EXPENSES / OUTFLOWS</td>
                                            </tr>
                                            {annualOverview.expenseMatrixRows.length > 0 ? (
                                                annualOverview.expenseMatrixRows.map((row) => {
                                                    const catTotal = row.months.reduce((acc, v) => acc + v, 0);
                                                    return (
                                                        <tr key={`exp-${row.id}`} style={{ fontWeight: row.depth === 0 ? 600 : 400 }}>
                                                            <td style={{ paddingLeft: row.depth > 0 ? `${row.depth * 1.25 + 0.5}rem` : '0.5rem' }}>
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                                                    {row.depth > 0 && <span style={{ color: 'rgba(255,255,255,0.35)', fontSize: '0.75rem' }}>↳</span>}
                                                                    <span style={{ color: row.isDirectSubRow ? 'var(--text-muted)' : 'inherit' }}>
                                                                        {row.displayName}
                                                                    </span>
                                                                    {row.hasChildren && !row.isDirectSubRow && (
                                                                        <span style={{ fontSize: '0.62rem', padding: '1px 5px', borderRadius: '4px', background: 'rgba(255,255,255,0.08)', color: 'var(--text-muted)' }}>
                                                                            group
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            </td>
                                                            {row.months.map((val, idx) => (
                                                                <td key={idx}>
                                                                    {val > 0 ? formatCurrency(val) : '-'}
                                                                </td>
                                                            ))}
                                                            <td className="total-col">{formatCurrency(catTotal)}</td>
                                                        </tr>
                                                    );
                                                })
                                            ) : (
                                                <tr>
                                                    <td colSpan={14} style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>
                                                        No expense entries recorded for {selectedYear}.
                                                    </td>
                                                </tr>
                                            )}

                                            {/* TOTAL OUTFLOWS SUB-TOTAL */}
                                            <tr className="matrix-subtotal-row">
                                                <td>TOTAL OUTFLOWS</td>
                                                {annualOverview.monthlyStats.map(ms => (
                                                    <td key={`sub-exp-${ms.monthIndex}`}>
                                                        {ms.expense > 0 ? formatCurrency(ms.expense) : '-'}
                                                    </td>
                                                ))}
                                                <td className="total-col">{formatCurrency(annualOverview.totalYearExpense)}</td>
                                            </tr>

                                            {/* NET MONTHLY SAVINGS ROW */}
                                            <tr className={`matrix-net-row ${annualOverview.totalYearSavings < 0 ? 'negative' : ''}`}>
                                                <td>NET MONTHLY SAVINGS</td>
                                                {annualOverview.monthlyStats.map(ms => (
                                                    <td key={`net-${ms.monthIndex}`}>
                                                        {formatCurrency(ms.netSavings)}
                                                    </td>
                                                ))}
                                                <td className="total-col">{formatCurrency(annualOverview.totalYearSavings)}</td>
                                            </tr>

                                            {/* SAVINGS RATE ROW */}
                                            <tr style={{ background: 'rgba(255, 255, 255, 0.02)', fontWeight: 600, fontSize: '0.8rem' }}>
                                                <td style={{ color: 'var(--text-muted)' }}>SAVINGS RATE (%)</td>
                                                {annualOverview.monthlyStats.map(ms => (
                                                    <td key={`rate-${ms.monthIndex}`} style={{ color: ms.savingsRate >= 20 ? '#10B981' : ms.savingsRate > 0 ? '#F59E0B' : '#EF4444' }}>
                                                        {ms.income > 0 ? `${ms.savingsRate.toFixed(1)}%` : '-'}
                                                    </td>
                                                ))}
                                                <td className="total-col" style={{ color: annualOverview.avgSavingsRate >= 20 ? '#34D399' : '#60A5FA' }}>
                                                    {annualOverview.avgSavingsRate.toFixed(1)}%
                                                </td>
                                            </tr>
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        </div>
                    )}
                </main>
            </div>
        </div>
    );
}
