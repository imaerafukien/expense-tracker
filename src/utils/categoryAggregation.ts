/**
 * @purpose Category Aggregation and Split Breakdown Engine.
 *          Calculates net operational expenses per category by stripping out Accounts Receivable
 *          shares from split transactions and reconciling line discrepancies.
 *
 * @primitive CategoryAmount (Domain: EXP)
 *
 * @invariant 1. Items marked isReceivable: true or category === 'Account Receivable' are stripped from category output.
 * @invariant 2. Discrepancy reconciliation compares (tx.amount - sum(receivableSplits)) against sum(operatingItems).
 *               Under no circumstances are receivable amounts added back into 'General Expense'.
 *
 * @sideEffects Pure calculation functions; zero mutations to transaction data.
 *
 * @whyNot Direct single-category summation: Split transactions and OCR receipts distribute a single payment
 *         across multiple categories and debtors. Aggregating splits ensures accurate P&L statements.
 */

import type { Transaction } from '../firebase/transactions';
import { isDebtRepaymentTransaction } from '../firebase/helpers.ts';
import { isContactFundedExpense } from './contactFundedExpense.ts';
import { isEscrowFinancingTransaction, getEscrowBillOffsetAmount } from './escrowAccounting.ts';

/**
 * @purpose Category amount breakdown line representing total expenditure assigned to a specific category.
 */
export interface CategoryAmount {
    category: string;
    categoryId?: string;
    amount: number;
}

/**
 * @purpose Extracts total receivable split amount from a transaction's category splits or itemized breakdown lines.
 *
 * @primitive Transaction (Domain: EXP)
 *
 * @invariant Accurately sums all items with isReceivable === true or category matching 'Account Receivable' / 'Debt / Receivable'.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @whyNot Hardcoded split filter: Transactions support both structured categorySplits and legacy/OCR itemizedBreakdown lines.
 *
 * @param tx Transaction to inspect.
 * @returns Total monetary amount attributable to Accounts Receivable.
 */
export function getReceivableSplitAmount(tx: Transaction): number {
    let total = 0;

    if (tx.categorySplits && tx.categorySplits.length > 0) {
        for (const split of tx.categorySplits) {
            const isRec = split.isReceivable === true ||
                split.category?.trim().toLowerCase() === 'account receivable' ||
                split.category?.trim().toLowerCase() === 'debt / receivable';
            if (isRec && typeof split.amount === 'number') {
                total += split.amount;
            }
        }
    } else if (tx.itemizedBreakdown && tx.itemizedBreakdown.length > 0) {
        for (const item of tx.itemizedBreakdown) {
            const isRec = item.isReceivable === true ||
                item.category?.trim().toLowerCase() === 'account receivable' ||
                item.category?.trim().toLowerCase() === 'debt / receivable';
            if (isRec) {
                const itemAmount = typeof item.proratedTotal === 'number'
                    ? item.proratedTotal
                    : (typeof item.price === 'number' ? item.price : 0);
                total += itemAmount;
            }
        }
    }

    return Math.round(total * 100) / 100;
}

/**
 * @purpose Breaks down a transaction into its category-level amounts, strictly excluding receivable split rows.
 *
 * @primitive CategoryAmount (Domain: EXP)
 *
 * @invariant 1. Items marked isReceivable: true or category === 'Account Receivable' are stripped from category output.
 * @invariant 2. Discrepancy reconciliation compares (tx.amount - sum(receivableSplits)) against sum(operatingItems).
 *               Under no circumstances are receivable amounts added back into 'General Expense'.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @whyNot Simple map of splits: Taxes, tips, or untracked residual amounts must be reconciled against the parent transaction total.
 *
 * @param tx Transaction containing single category or multi-item splits.
 * @returns Array of CategoryAmount objects with non-zero positive amounts.
 */
export function getCategoryAmounts(tx: Transaction): CategoryAmount[] {
    if (tx.type === 'transfer') {
        return [];
    }

    const fallbackCategory = tx.type === 'income' ? 'Salary / Income' : 'General Expense';
    const receivableSum = tx.type === 'income' ? 0 : getReceivableSplitAmount(tx);
    const escrowOffset = tx.type === 'income' ? 0 : getEscrowBillOffsetAmount(tx);

    const hasSplits = Array.isArray(tx.categorySplits) && tx.categorySplits.length > 0;
    const hasItems = Array.isArray(tx.itemizedBreakdown) && tx.itemizedBreakdown.length > 0;

    if (!hasSplits && !hasItems) {
        const netAmount = Math.max(0, Math.round((tx.amount - escrowOffset) * 100) / 100);
        if (netAmount <= 0) return [];
        return [
            {
                category: tx.category || fallbackCategory,
                categoryId: tx.categoryId,
                amount: netAmount
            }
        ];
    }

    const categoryMap = new Map<string, { category: string; categoryId?: string; amount: number }>();
    let operatingItemsTotal = 0;

    if (hasSplits) {
        for (const split of tx.categorySplits!) {
            const isRec = split.isReceivable === true ||
                split.category?.trim().toLowerCase() === 'account receivable' ||
                split.category?.trim().toLowerCase() === 'debt / receivable';
            if (isRec) continue;

            const splitAmount = typeof split.amount === 'number' ? split.amount : 0;
            const catName = split.category?.trim() || tx.category?.trim() || fallbackCategory;
            const key = catName.toLowerCase();

            operatingItemsTotal += splitAmount;

            const existing = categoryMap.get(key);
            if (existing) {
                existing.amount = Math.round((existing.amount + splitAmount) * 100) / 100;
                if (!existing.categoryId && split.categoryId) {
                    existing.categoryId = split.categoryId;
                }
            } else {
                categoryMap.set(key, {
                    category: catName,
                    categoryId: split.categoryId || (catName.toLowerCase() === tx.category?.toLowerCase() ? tx.categoryId : undefined),
                    amount: Math.round(splitAmount * 100) / 100
                });
            }
        }
    } else if (hasItems) {
        for (const item of tx.itemizedBreakdown!) {
            const isRec = item.isReceivable === true ||
                item.category?.trim().toLowerCase() === 'account receivable' ||
                item.category?.trim().toLowerCase() === 'debt / receivable';
            if (isRec) continue;

            const itemAmount = typeof item.proratedTotal === 'number'
                ? item.proratedTotal
                : (typeof item.price === 'number' ? item.price : 0);

            const catName = item.category?.trim() || tx.category?.trim() || fallbackCategory;
            const key = catName.toLowerCase();

            operatingItemsTotal += itemAmount;

            const existing = categoryMap.get(key);
            if (existing) {
                existing.amount = Math.round((existing.amount + itemAmount) * 100) / 100;
                if (!existing.categoryId && item.categoryId) {
                    existing.categoryId = item.categoryId;
                }
            } else {
                categoryMap.set(key, {
                    category: catName,
                    categoryId: item.categoryId || (catName.toLowerCase() === tx.category?.toLowerCase() ? tx.categoryId : undefined),
                    amount: Math.round(itemAmount * 100) / 100
                });
            }
        }
    }

    const effectiveOperatingTotal = Math.max(0, Math.round((tx.amount - receivableSum - escrowOffset) * 100) / 100);
    const discrepancy = Math.round((effectiveOperatingTotal - operatingItemsTotal) * 100) / 100;

    if (Math.abs(discrepancy) >= 0.01) {
        const topCatName = tx.category?.trim() || fallbackCategory;
        const key = topCatName.toLowerCase();
        const existing = categoryMap.get(key);
        if (existing) {
            existing.amount = Math.round((existing.amount + discrepancy) * 100) / 100;
        } else {
            categoryMap.set(key, {
                category: topCatName,
                categoryId: tx.categoryId,
                amount: discrepancy
            });
        }
    }

    return Array.from(categoryMap.values()).filter(item => item.amount > 0);
}

/**
 * @purpose Rounds a numeric monetary value to two decimal places.
 */
function roundCashFlow(value: number): number {
    return Math.round(value * 100) / 100;
}

/**
 * @purpose Determines whether a transaction is a non-operating financing, capital transfer, or internal transfer flow
 *          excluded from GAAP operating P&L revenue and expense totals.
 *
 * @primitive CashFlowClassifier (Domain: EXP)
 * @invariant Returns true for transfer type, 'Debt Repayment', 'Debt / Receivable', debtType, debtPaymentId,
 *            'Investments', and subscription escrow deposit/refund transactions.
 * @sideEffects Pure predicate; zero mutations.
 */
export function isNonOperatingTransaction(
    tx: Partial<Transaction> | null | undefined
): boolean {
    if (!tx) return false;
    if (tx.type === 'transfer') return true;
    if (isDebtRepaymentTransaction(tx)) return true;
    if (tx.category === 'Debt / Receivable' || Boolean(tx.debtType)) return true;
    if (tx.category === 'Investments') return true;
    if (isEscrowFinancingTransaction(tx)) return true;
    return false;
}

/**
 * @purpose Complete GAAP classification result for a single transaction.
 */
export interface TransactionCashFlowClassification {
    isOperating: boolean;
    operatingIncome: number;
    operatingExpense: number;
    nonCashPayableExpense: number;
    incomeBreakdown: CategoryAmount[];
    expenseBreakdown: CategoryAmount[];
    financing: {
        debtCollectionsInflow: number;
        debtRepaymentsOutflow: number;
        debtBorrowingsInflow: number;
        debtAdvancesOutflow: number;
        investmentWithdrawalsInflow: number;
        investmentContributionsOutflow: number;
    };
}

/**
 * @purpose Classifies a single transaction into GAAP operating revenue/expense (with split category breakdown
 *          for both expense and income splits #28) versus non-operating financing cash flows.
 *
 * @primitive CashFlowClassifier (Domain: EXP)
 * @sideEffects Pure calculation; zero mutations.
 */
export function classifyTransactionCashFlow(tx: Transaction): TransactionCashFlowClassification {
    const financing = {
        debtCollectionsInflow: 0,
        debtRepaymentsOutflow: 0,
        debtBorrowingsInflow: 0,
        debtAdvancesOutflow: 0,
        investmentWithdrawalsInflow: 0,
        investmentContributionsOutflow: 0
    };

    if (tx.type === 'transfer') {
        return {
            isOperating: false,
            operatingIncome: 0,
            operatingExpense: 0,
            nonCashPayableExpense: 0,
            incomeBreakdown: [],
            expenseBreakdown: [],
            financing
        };
    }

    if (isDebtRepaymentTransaction(tx)) {
        if (tx.type === 'income') {
            financing.debtCollectionsInflow = roundCashFlow(tx.amount);
        } else if (tx.type === 'expense') {
            financing.debtRepaymentsOutflow = roundCashFlow(tx.amount);
        }
        return {
            isOperating: false,
            operatingIncome: 0,
            operatingExpense: 0,
            nonCashPayableExpense: 0,
            incomeBreakdown: [],
            expenseBreakdown: [],
            financing
        };
    }

    if (tx.category === 'Debt / Receivable' || Boolean(tx.debtType)) {
        if (tx.type === 'expense' || tx.debtType === 'receivable') {
            financing.debtAdvancesOutflow = roundCashFlow(tx.amount);
        } else if (tx.type === 'income' || tx.debtType === 'payable') {
            financing.debtBorrowingsInflow = roundCashFlow(tx.amount);
        }
        return {
            isOperating: false,
            operatingIncome: 0,
            operatingExpense: 0,
            nonCashPayableExpense: 0,
            incomeBreakdown: [],
            expenseBreakdown: [],
            financing
        };
    }

    if (tx.category === 'Investments') {
        if (tx.type === 'income') {
            financing.investmentWithdrawalsInflow = roundCashFlow(tx.amount);
        } else if (tx.type === 'expense') {
            financing.investmentContributionsOutflow = roundCashFlow(tx.amount);
        }
        return {
            isOperating: false,
            operatingIncome: 0,
            operatingExpense: 0,
            nonCashPayableExpense: 0,
            incomeBreakdown: [],
            expenseBreakdown: [],
            financing
        };
    }

    if (isEscrowFinancingTransaction(tx)) {
        if (tx.type === 'income') {
            financing.debtBorrowingsInflow = roundCashFlow(tx.amount);
        } else if (tx.type === 'expense') {
            financing.debtRepaymentsOutflow = roundCashFlow(tx.amount);
        }
        return {
            isOperating: false,
            operatingIncome: 0,
            operatingExpense: 0,
            nonCashPayableExpense: 0,
            incomeBreakdown: [],
            expenseBreakdown: [],
            financing
        };
    }

    if (tx.type === 'income') {
        const operatingIncome = Math.max(0, roundCashFlow(tx.amount));
        const incomeBreakdown = getCategoryAmounts(tx);
        return {
            isOperating: true,
            operatingIncome,
            operatingExpense: 0,
            nonCashPayableExpense: 0,
            incomeBreakdown,
            expenseBreakdown: [],
            financing
        };
    }

    if (tx.type === 'expense') {
        const nonOpOffset = roundCashFlow(getReceivableSplitAmount(tx) + getEscrowBillOffsetAmount(tx));
        const operatingExpense = Math.max(0, roundCashFlow(tx.amount - nonOpOffset));
        const nonCashPayableExpense = isContactFundedExpense(tx) ? operatingExpense : 0;
        if (nonOpOffset > 0) {
            financing.debtAdvancesOutflow = roundCashFlow(financing.debtAdvancesOutflow + nonOpOffset);
        }
        const expenseBreakdown = getCategoryAmounts(tx);
        return {
            isOperating: true,
            operatingIncome: 0,
            operatingExpense,
            nonCashPayableExpense,
            incomeBreakdown: [],
            expenseBreakdown,
            financing
        };
    }

    return {
        isOperating: false,
        operatingIncome: 0,
        operatingExpense: 0,
        nonCashPayableExpense: 0,
        incomeBreakdown: [],
        expenseBreakdown: [],
        financing
    };
}

/**
 * @purpose Aggregated GAAP operating and financing cash-flow summary across a list of transactions.
 */
export interface OperatingCashFlowSummary {
    operatingIncome: number;
    operatingExpense: number;
    nonCashPayableExpenses: number;
    netSavings: number;
    savingsRate: number;
    financingInflows: number;
    financingOutflows: number;
    debtCollectionsInflows: number;
    debtRepaymentsOutflows: number;
    debtBorrowingsInflows: number;
    debtAdvancesOutflows: number;
    investmentWithdrawalsInflows: number;
    investmentContributionsOutflows: number;
    netCashFlow: number;
    revenueEntries: { categoryName: string; categoryId?: string; amount: number }[];
    expenseEntries: { categoryName: string; categoryId?: string; amount: number }[];
}

/**
 * @purpose Aggregates operating income, operating expenses, category breakdowns, and financing flows across a period's transactions.
 *          Replaces inline exclusion filter loops in Dashboard.tsx, SheetLedger.tsx, and InsightsPage.tsx.
 *
 * @primitive CashFlowClassifier (Domain: EXP)
 * @sideEffects Pure calculation; zero mutations.
 */
export function summarizeOperatingCashFlow(transactions: Transaction[]): OperatingCashFlowSummary {
    let operatingIncome = 0;
    let operatingExpense = 0;
    let nonCashPayableExpenses = 0;
    let debtCollectionsInflows = 0;
    let debtRepaymentsOutflows = 0;
    let debtBorrowingsInflows = 0;
    let debtAdvancesOutflows = 0;
    let investmentWithdrawalsInflows = 0;
    let investmentContributionsOutflows = 0;
    const revenueEntries: { categoryName: string; categoryId?: string; amount: number }[] = [];
    const expenseEntries: { categoryName: string; categoryId?: string; amount: number }[] = [];

    for (const tx of transactions) {
        const classified = classifyTransactionCashFlow(tx);
        operatingIncome += classified.operatingIncome;
        operatingExpense += classified.operatingExpense;
        nonCashPayableExpenses += classified.nonCashPayableExpense;
        debtCollectionsInflows += classified.financing.debtCollectionsInflow;
        debtRepaymentsOutflows += classified.financing.debtRepaymentsOutflow;
        debtBorrowingsInflows += classified.financing.debtBorrowingsInflow;
        debtAdvancesOutflows += classified.financing.debtAdvancesOutflow;
        investmentWithdrawalsInflows += classified.financing.investmentWithdrawalsInflow;
        investmentContributionsOutflows += classified.financing.investmentContributionsOutflow;

        for (const item of classified.incomeBreakdown) {
            revenueEntries.push({
                categoryName: item.category,
                categoryId: item.categoryId,
                amount: item.amount
            });
        }
        for (const item of classified.expenseBreakdown) {
            expenseEntries.push({
                categoryName: item.category,
                categoryId: item.categoryId,
                amount: item.amount
            });
        }
    }

    operatingIncome = roundCashFlow(operatingIncome);
    operatingExpense = roundCashFlow(operatingExpense);
    nonCashPayableExpenses = roundCashFlow(nonCashPayableExpenses);
    debtCollectionsInflows = roundCashFlow(debtCollectionsInflows);
    debtRepaymentsOutflows = roundCashFlow(debtRepaymentsOutflows);
    debtBorrowingsInflows = roundCashFlow(debtBorrowingsInflows);
    debtAdvancesOutflows = roundCashFlow(debtAdvancesOutflows);
    investmentWithdrawalsInflows = roundCashFlow(investmentWithdrawalsInflows);
    investmentContributionsOutflows = roundCashFlow(investmentContributionsOutflows);

    const netSavings = roundCashFlow(operatingIncome - operatingExpense);
    const savingsRate = operatingIncome > 0 ? (netSavings / operatingIncome) * 100 : 0;
    const financingInflows = roundCashFlow(debtCollectionsInflows + investmentWithdrawalsInflows + debtBorrowingsInflows);
    const financingOutflows = roundCashFlow(debtRepaymentsOutflows + investmentContributionsOutflows + debtAdvancesOutflows);
    const netCashFlow = roundCashFlow(netSavings + nonCashPayableExpenses + financingInflows - financingOutflows);

    return {
        operatingIncome,
        operatingExpense,
        nonCashPayableExpenses,
        netSavings,
        savingsRate,
        financingInflows,
        financingOutflows,
        debtCollectionsInflows,
        debtRepaymentsOutflows,
        debtBorrowingsInflows,
        debtAdvancesOutflows,
        investmentWithdrawalsInflows,
        investmentContributionsOutflows,
        netCashFlow,
        revenueEntries,
        expenseEntries
    };
}
