/**
 * @purpose Deterministic financial analytics aggregation engine computing spending summaries, period comparisons, GAAP balance sheets, and debt summaries.
 *
 * @primitive Financial Analytics Aggregation Engine
 *
 * @invariant 1. Sum of category amounts must strictly equal transaction amount (residual apportioned to parent).
 * @invariant 2. Debt repayments are excluded from operating P&L (GAAP financing flows).
 * @invariant 3. Parent account groups are excluded from balance sheets to prevent double counting.
 *
 * @sideEffects Reads transactions, accounts, contacts, and investments from Firestore; zero mutations.
 *
 * @whyNot decompose: Cohesive Ousterhout Deep Module for financial analytics aggregation (spending summaries, period comparisons, balance sheet, and debt summaries) sharing centavo rounding and category hierarchy helpers.
 */

import { adminDb } from '../firebase.js';
import { Timestamp } from 'firebase-admin/firestore';
import type { ResolvedTimeframe } from './timeframes.js';

// -----------------------------------------------------------------------------
// 1. DATA TYPES & INTERFACES
// -----------------------------------------------------------------------------

/**
 * @purpose Raw Firestore document representation of a financial transaction.
 */
export interface RawTransactionDoc {
    id: string;
    userId: string;
    type: 'income' | 'expense' | 'transfer';
    amount: number;
    category?: string;
    categoryId?: string;
    account?: string;
    accountId?: string;
    toAccount?: string;
    toAccountId?: string;
    date: Timestamp | Date | string;
    merchant?: string;
    note?: string;
    paidByContactId?: string;
    paidByContactName?: string;
    debtPaymentId?: string;
    debtType?: 'receivable' | 'payable';
    categorySplits?: Array<{
        category?: string;
        categoryId?: string;
        amount: number;
        isReceivable?: boolean;
    }>;
    itemizedBreakdown?: Array<{
        name: string;
        price: number;
        proratedTotal?: number;
        category?: string;
        categoryId?: string;
        isReceivable?: boolean;
    }>;
}

/**
 * @purpose Raw Firestore document representation of a financial account.
 */
export interface RawAccountDoc {
    id: string;
    name?: string;
    type?: string;
    balance?: number;
    parentAccountId?: string;
    creditLimit?: number;
}

/**
 * @purpose Raw Firestore document representation of a contact entity for debt tracking.
 */
export interface RawContactDoc {
    id: string;
    name?: string;
    currentBalance?: number;
    notes?: string;
    email?: string;
    phone?: string;
}

/**
 * @purpose Raw Firestore document representation of an investment asset.
 */
export interface RawInvestmentDoc {
    id: string;
    name?: string;
    currentValue?: number;
    costBasis?: number;
}

/**
 * @purpose Raw Firestore document representation of a spending or income category.
 */
export interface RawCategoryDoc {
    id: string;
    name: string;
    type?: string;
    parentCategoryId?: string | null;
}

/**
 * @purpose Represents a category-specific portion of a transaction amount.
 */
export interface CategoryAmount {
    category: string;
    categoryId?: string;
    amount: number;
}

/**
 * @purpose Aggregated category spending summary with centavo amount and percentage share.
 */
export interface SpendingCategoryBreakdown {
    category: string;
    categoryId?: string;
    amount: number;
    percentage: number;
}

/**
 * @purpose Comprehensive spending and savings summary for a specific timeframe.
 */
export interface SpendingSummary {
    timeframe: string;
    label: string;
    startDate: string; // YYYY-MM-DD
    endDate: string;   // YYYY-MM-DD
    timezone: string;
    currency: string;
    totalExpense: number;
    totalIncome: number;
    netSavings: number;
    transactionCount: number;
    topCategories: SpendingCategoryBreakdown[];
    topMerchant: { name: string; amount: number } | null;
    itemizedReceiptCount: number;
    isCapped: boolean;
}

/**
 * @purpose Comparative financial metric analysis between two discrete time periods.
 */
export interface PeriodComparison {
    metric: string;
    periodA: {
        label: string;
        startDate: string;
        endDate: string;
        amount: number;
        transactionCount: number;
    };
    periodB: {
        label: string;
        startDate: string;
        endDate: string;
        amount: number;
        transactionCount: number;
    };
    deltaAmount: number;
    percentageChange: number;
    trend: 'INCREASED' | 'DECREASED' | 'UNCHANGED';
    pacingNote: string;
}

/**
 * @purpose Institutional GAAP balance sheet summary aggregating assets, liabilities, and net worth.
 */
export interface BalanceSheetSummary {
    asOf: string;
    currency: string;
    cashOnHand: number;
    liquidAccounts: Array<{
        id: string;
        name: string;
        type: string;
        balance: number;
    }>;
    totalInvestments: number;
    totalReceivables: number;
    totalAssets: number;
    creditCardDebt: number;
    creditCards: Array<{
        id: string;
        name: string;
        balance: number;
        creditLimit?: number;
    }>;
    totalPayables: number;
    totalLiabilities: number;
    netWorth: number;
    isBalanced: boolean;
}

/**
 * @purpose Itemized debt summary record for a specific debtor or creditor contact.
 */
export interface DebtSummaryItem {
    contactId: string;
    contactName: string;
    balanceOwed: number;
    notes?: string;
}

/**
 * @purpose High-level summary of outstanding receivables, payables, and net debt position.
 */
export interface DebtSummary {
    type: 'receivable' | 'payable' | 'all';
    totalOutstanding?: number;
    contactCount?: number;
    topDebtors?: DebtSummaryItem[];
    topCreditors?: DebtSummaryItem[];
    totalReceivable?: number;
    totalPayable?: number;
    netBalance?: number;
}

// -----------------------------------------------------------------------------
// 2. MATHEMATICAL HELPERS & ITEMIZATION PRORATION
// -----------------------------------------------------------------------------

/**
 * @purpose Rounds a floating-point number to exact 2 decimal places (centavos),
 *          avoiding common JavaScript floating-point representation anomalies.
 */
export function roundToCentavos(val: number): number {
    return Math.round((val + Number.EPSILON) * 100) / 100;
}

/**
/**
 * @purpose Returns true iff a split or itemized line represents a non-operating counterparty receivable/debt share.
 */
function isReceivableAllocation(item: { isReceivable?: boolean; category?: string }): boolean {
    if (item.isReceivable === true) return true;
    const cat = (item.category || '').trim().toLowerCase();
    return cat === 'account receivable' || cat === 'debt / receivable';
}

/**
 * @purpose Breaks down a transaction into its category-level amounts with itemized proration.
 *          Excludes non-operating receivable allocations and apportions residual discrepancies to
 *          parent category only against the net operating target (`max(0, tx.amount - receivableTotal)`).
 */
export function getCategoryAmounts(tx: RawTransactionDoc): CategoryAmount[] {
    if (tx.categorySplits && tx.categorySplits.length > 0) {
        const categoryMap = new Map<string, { category: string; categoryId?: string; amount: number }>();
        for (const split of tx.categorySplits) {
            if (isReceivableAllocation(split)) continue;
            const splitAmount = typeof split.amount === 'number' ? split.amount : 0;
            const catName = split.category?.trim() || tx.category?.trim() || 'General Expense';
            const key = catName.toLowerCase();
            const existing = categoryMap.get(key);
            if (existing) {
                existing.amount = roundToCentavos(existing.amount + splitAmount);
                if (!existing.categoryId && split.categoryId) {
                    existing.categoryId = split.categoryId;
                }
            } else {
                categoryMap.set(key, {
                    category: catName,
                    categoryId: split.categoryId || (catName.toLowerCase() === tx.category?.toLowerCase() ? tx.categoryId : undefined),
                    amount: roundToCentavos(splitAmount)
                });
            }
        }
        return Array.from(categoryMap.values()).filter(item => item.amount > 0);
    }

    if (!tx.itemizedBreakdown || tx.itemizedBreakdown.length === 0) {
        return [
            {
                category: tx.category?.trim() || 'General Expense',
                categoryId: tx.categoryId,
                amount: roundToCentavos(tx.amount || 0)
            }
        ];
    }

    const categoryMap = new Map<string, { category: string; categoryId?: string; amount: number }>();
    let itemsTotal = 0;
    let receivableTotal = 0;

    for (const item of tx.itemizedBreakdown) {
        const itemAmount = typeof item.proratedTotal === 'number'
            ? item.proratedTotal
            : (typeof item.price === 'number' ? item.price : 0);

        if (isReceivableAllocation(item)) {
            receivableTotal = roundToCentavos(receivableTotal + itemAmount);
            continue;
        }

        const catName = item.category?.trim() || tx.category?.trim() || 'General Expense';
        const key = catName.toLowerCase();

        itemsTotal += itemAmount;

        const existing = categoryMap.get(key);
        if (existing) {
            existing.amount = roundToCentavos(existing.amount + itemAmount);
            if (!existing.categoryId && item.categoryId) {
                existing.categoryId = item.categoryId;
            }
        } else {
            categoryMap.set(key, {
                category: catName,
                categoryId: item.categoryId || (catName.toLowerCase() === tx.category?.toLowerCase() ? tx.categoryId : undefined),
                amount: roundToCentavos(itemAmount)
            });
        }
    }

    // Reconcile rounding/unitemized discrepancies strictly against net operating spend (excluding friend receivables)
    const netOperatingTarget = Math.max(0, roundToCentavos((tx.amount || 0) - receivableTotal));
    const discrepancy = roundToCentavos(netOperatingTarget - itemsTotal);
    if (netOperatingTarget > 0 && Math.abs(discrepancy) >= 0.01) {
        const topCatName = tx.category?.trim() || 'General Expense';
        const key = topCatName.toLowerCase();
        const existing = categoryMap.get(key);
        if (existing) {
            existing.amount = roundToCentavos(existing.amount + discrepancy);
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

// -----------------------------------------------------------------------------
// 3. FIRESTORE QUERY EXECUTOR (BOUNDED WITH 500 SAFETY CAP)
// -----------------------------------------------------------------------------

/**
 * @purpose Queries Firestore transactions collection for a user within a bounded timestamp range.
 *          Applies a strict 500-document safety limit to prevent memory spikes and unbounded queries.
 */
export async function queryTransactionsInRange(
    userId: string,
    startTimestamp: Timestamp,
    endTimestamp: Timestamp,
    limitCount: number = 500
): Promise<{ docs: RawTransactionDoc[]; isCapped: boolean }> {
    const transactionsRef = adminDb.collection('users').doc(userId).collection('transactions');
    const snapshot = await transactionsRef
        .where('date', '>=', startTimestamp)
        .where('date', '<=', endTimestamp)
        .orderBy('date', 'desc')
        .limit(limitCount)
        .get();

    const isCapped = snapshot.docs.length >= limitCount;
    const docs: RawTransactionDoc[] = snapshot.docs.map(doc => ({
        id: doc.id,
        ...(doc.data() as Omit<RawTransactionDoc, 'id'>)
    }));

    return { docs, isCapped };
}

/**
 * @purpose Fetches all categories for a user from Firestore to allow hierarchical category tree resolution.
 */
export async function queryUserCategories(userId: string): Promise<RawCategoryDoc[]> {
    const categoriesRef = adminDb.collection('users').doc(userId).collection('categories');
    const snapshot = await categoriesRef.get();
    return snapshot.docs.map(doc => ({
        id: doc.id,
        name: (doc.data().name as string) || '',
        type: doc.data().type as string,
        parentCategoryId: (doc.data().parentCategoryId as string) || undefined
    }));
}

// -----------------------------------------------------------------------------
// 4. SPENDING & REVENUE AGGREGATION ENGINE
// -----------------------------------------------------------------------------

/**
 * @purpose Resolved set of category IDs and normalized names representing a target category and its descendants.
 */
export interface ResolvedCategoryFilter {
    categoryIds: Set<string>;
    categoryNames: Set<string>;
    rawTargetName?: string;
}

/**
 * @purpose Resolves a category search filter against the user's category hierarchy, including all descendant subcategories.
 */
export function resolveCategoryFilter(
    categories: RawCategoryDoc[] = [],
    categoryId?: string,
    categoryName?: string
): ResolvedCategoryFilter | null {
    if (!categoryId && !categoryName?.trim()) {
        return null;
    }

    const targetCategoryLower = categoryName?.trim().toLowerCase();
    const matchedRootCategoryIds = new Set<string>();
    const matchedRootCategoryNames = new Set<string>();

    for (const cat of categories) {
        const matchesId = categoryId ? cat.id === categoryId : false;
        const matchesName = targetCategoryLower
            ? cat.name.toLowerCase() === targetCategoryLower || cat.name.toLowerCase().includes(targetCategoryLower)
            : false;

        if (matchesId || matchesName) {
            matchedRootCategoryIds.add(cat.id);
            matchedRootCategoryNames.add(cat.name.toLowerCase());
        }
    }

    // Traverse downward to collect all descendant subcategories
    const allMatchingIds = new Set<string>(matchedRootCategoryIds);
    const allMatchingNames = new Set<string>(matchedRootCategoryNames);

    if (matchedRootCategoryIds.size > 0) {
        const queue = Array.from(matchedRootCategoryIds);
        const visited = new Set<string>(matchedRootCategoryIds);

        while (queue.length > 0) {
            const currentParentId = queue.shift()!;
            const children = categories.filter(c => c.parentCategoryId === currentParentId);
            for (const child of children) {
                if (!visited.has(child.id)) {
                    visited.add(child.id);
                    allMatchingIds.add(child.id);
                    allMatchingNames.add(child.name.toLowerCase());
                    queue.push(child.id);
                }
            }
        }
    } else if (targetCategoryLower) {
        // Fallback for ad-hoc / unseeded categories without tree
        allMatchingNames.add(targetCategoryLower);
    }

    return {
        categoryIds: allMatchingIds,
        categoryNames: allMatchingNames,
        rawTargetName: targetCategoryLower
    };
}

/**
 * @purpose Checks whether a transaction category name or ID matches a resolved hierarchical category filter.
 */
export function matchesCategoryFilter(
    catName: string | undefined,
    catId: string | undefined,
    filter: ResolvedCategoryFilter | null
): boolean {
    if (!filter) return true;
    if (catId && filter.categoryIds.has(catId)) return true;
    if (catName) {
        const lower = catName.trim().toLowerCase();
        if (filter.categoryNames.has(lower)) return true;
        for (const name of filter.categoryNames) {
            if (lower.includes(name) || name.includes(lower)) return true;
        }
    }
    return false;
}

/**
 * @purpose Configuration options for aggregating spending across timeframes, categories, and accounts.
 */
export interface AggregateSpendingOptions {
    timeframe: ResolvedTimeframe;
    categoryId?: string;
    categoryName?: string;
    accountId?: string;
    limitCategories?: number;
    currency?: string;
    categories?: RawCategoryDoc[];
}

/**
 * @purpose Deterministically aggregates financial transactions in a given time window into an institutional spending summary.
 *          Prorates receipt items across categories, excludes debt repayments and transfers, and determines top categories.
 */
export function aggregateSpendingSummary(
    transactions: RawTransactionDoc[],
    isCapped: boolean,
    options: AggregateSpendingOptions
): SpendingSummary {
    const {
        timeframe,
        categoryId,
        categoryName,
        accountId,
        limitCategories = 5,
        currency = 'PHP'
    } = options;

    let totalExpense = 0;
    let totalIncome = 0;
    let transactionCount = 0;
    let itemizedReceiptCount = 0;

    const categoryMap = new Map<string, { category: string; categoryId?: string; amount: number }>();
    const merchantMap = new Map<string, number>();

    const categoryFilter = resolveCategoryFilter(options.categories, categoryId, categoryName);

    for (const tx of transactions) {
        // Exclude account-to-account transfers (balance sheet balance shifts, not P&L)
        if (tx.type === 'transfer') {
            continue;
        }

        // Account filter if specified
        if (accountId && tx.accountId !== accountId) {
            continue;
        }

        // GAAP Treatment: Debt principal repayments and whole debt advances/borrowings are Balance Sheet financing flows, not operating P&L
        if (
            tx.category === 'Debt Repayment' ||
            Boolean(tx.debtPaymentId) ||
            tx.category === 'Debt / Receivable' ||
            Boolean(tx.debtType)
        ) {
            continue;
        }

        if ((tx.categorySplits && tx.categorySplits.length > 0) || (tx.itemizedBreakdown && tx.itemizedBreakdown.length > 0)) {
            itemizedReceiptCount++;
        }

        if (tx.type === 'income') {
            // If category filtering is active, only include if category matches
            if (categoryFilter) {
                if (matchesCategoryFilter(tx.category, tx.categoryId, categoryFilter)) {
                    totalIncome += tx.amount || 0;
                    transactionCount++;
                }
            } else {
                totalIncome += tx.amount || 0;
                transactionCount++;
            }
        } else if (tx.type === 'expense') {
            const explodedCategories = getCategoryAmounts(tx);

            if (categoryFilter) {
                let txContributed = false;
                for (const catEntry of explodedCategories) {
                    if (matchesCategoryFilter(catEntry.category, catEntry.categoryId, categoryFilter)) {
                        totalExpense += catEntry.amount;
                        txContributed = true;

                        const key = catEntry.category.toLowerCase();
                        const existing = categoryMap.get(key);
                        if (existing) {
                            existing.amount = roundToCentavos(existing.amount + catEntry.amount);
                        } else {
                            categoryMap.set(key, { ...catEntry });
                        }

                        if (tx.merchant) {
                            const mKey = tx.merchant.trim();
                            merchantMap.set(mKey, (merchantMap.get(mKey) || 0) + catEntry.amount);
                        }
                    }
                }
                if (txContributed) {
                    transactionCount++;
                }
            } else {
                totalExpense += tx.amount || 0;
                transactionCount++;

                for (const catEntry of explodedCategories) {
                    const key = catEntry.category.toLowerCase();
                    const existing = categoryMap.get(key);
                    if (existing) {
                        existing.amount = roundToCentavos(existing.amount + catEntry.amount);
                    } else {
                        categoryMap.set(key, { ...catEntry });
                    }
                }

                if (tx.merchant) {
                    const mKey = tx.merchant.trim();
                    merchantMap.set(mKey, (merchantMap.get(mKey) || 0) + (tx.amount || 0));
                }
            }
        }
    }

    totalExpense = roundToCentavos(totalExpense);
    totalIncome = roundToCentavos(totalIncome);
    const netSavings = roundToCentavos(totalIncome - totalExpense);

    // Format top categories sorted by amount descending
    const sortedCategories = Array.from(categoryMap.values())
        .sort((a, b) => b.amount - a.amount)
        .slice(0, limitCategories)
        .map(c => ({
            category: c.category,
            categoryId: c.categoryId,
            amount: c.amount,
            percentage: totalExpense > 0 ? roundToCentavos((c.amount / totalExpense) * 100) : 0
        }));

    // Find top merchant
    let topMerchant: { name: string; amount: number } | null = null;
    let maxMerchantSpend = 0;
    for (const [merchant, spend] of merchantMap.entries()) {
        if (spend > maxMerchantSpend) {
            maxMerchantSpend = spend;
            topMerchant = { name: merchant, amount: roundToCentavos(spend) };
        }
    }

    return {
        timeframe: timeframe.timeframe,
        label: timeframe.label,
        startDate: timeframe.formattedStart,
        endDate: timeframe.formattedEnd,
        timezone: timeframe.timezone,
        currency,
        totalExpense,
        totalIncome,
        netSavings,
        transactionCount,
        topCategories: sortedCategories,
        topMerchant,
        itemizedReceiptCount,
        isCapped
    };
}

// -----------------------------------------------------------------------------
// 5. PERIOD COMPARISON ENGINE
// -----------------------------------------------------------------------------

/**
 * @purpose Compares spending and savings metrics between two resolved periods to determine trends and pacing notes.
 */
export function comparePeriods(
    summaryA: SpendingSummary,
    summaryB: SpendingSummary,
    categoryName?: string
): PeriodComparison {
    const totalA = summaryA.totalExpense;
    const totalB = summaryB.totalExpense;
    const deltaAmount = roundToCentavos(totalA - totalB);

    let percentageChange = 0;
    if (totalB > 0) {
        percentageChange = roundToCentavos(((totalA - totalB) / totalB) * 100);
    } else if (totalA > 0) {
        percentageChange = 100;
    }

    let trend: 'INCREASED' | 'DECREASED' | 'UNCHANGED' = 'UNCHANGED';
    if (deltaAmount > 0.005) {
        trend = 'INCREASED';
    } else if (deltaAmount < -0.005) {
        trend = 'DECREASED';
    }

    const metric = categoryName
        ? `${categoryName} Spending Comparison`
        : 'Total Operating Spending Comparison';

    let pacingNote = '';
    if (trend === 'INCREASED') {
        pacingNote = `Spending increased by ₱${Math.abs(deltaAmount).toLocaleString('en-US', { minimumFractionDigits: 2 })} (+${Math.abs(percentageChange).toFixed(1)}%) compared to ${summaryB.label}.`;
    } else if (trend === 'DECREASED') {
        pacingNote = `Spending decreased by ₱${Math.abs(deltaAmount).toLocaleString('en-US', { minimumFractionDigits: 2 })} (-${Math.abs(percentageChange).toFixed(1)}%) compared to ${summaryB.label}.`;
    } else {
        pacingNote = `Spending remained unchanged compared to ${summaryB.label}.`;
    }

    return {
        metric,
        periodA: {
            label: summaryA.label,
            startDate: summaryA.startDate,
            endDate: summaryA.endDate,
            amount: totalA,
            transactionCount: summaryA.transactionCount
        },
        periodB: {
            label: summaryB.label,
            startDate: summaryB.startDate,
            endDate: summaryB.endDate,
            amount: totalB,
            transactionCount: summaryB.transactionCount
        },
        deltaAmount,
        percentageChange,
        trend,
        pacingNote
    };
}

// -----------------------------------------------------------------------------
// 6. BALANCE SHEET SUMMARY ENGINE (INSTITUTIONAL GAAP)
// -----------------------------------------------------------------------------

/**
 * @purpose Queries accounts, contacts, and investments from Firestore to compute a real-time institutional GAAP balance sheet.
 *          Filters out parent account groups to prevent double-counting.
 */
export async function calculateBalanceSheet(userId: string): Promise<BalanceSheetSummary> {
    const accountsRef = adminDb.collection('users').doc(userId).collection('accounts');
    const contactsRef = adminDb.collection('users').doc(userId).collection('contacts');
    const investmentsRef = adminDb.collection('users').doc(userId).collection('investments');

    const [accountsSnap, contactsSnap, investmentsSnap] = await Promise.all([
        accountsRef.get(),
        contactsRef.get(),
        investmentsRef.get()
    ]);

    const accounts: RawAccountDoc[] = accountsSnap.docs.map(doc => ({
        id: doc.id,
        ...(doc.data() as Omit<RawAccountDoc, 'id'>)
    }));

    const contacts: RawContactDoc[] = contactsSnap.docs.map(doc => ({
        id: doc.id,
        ...(doc.data() as Omit<RawContactDoc, 'id'>)
    }));

    const investments: RawInvestmentDoc[] = investmentsSnap.docs.map(doc => ({
        id: doc.id,
        ...(doc.data() as Omit<RawInvestmentDoc, 'id'>)
    }));

    // Identify parent account groups to prevent double counting
    const parentIds = new Set(accounts.map(a => a.parentAccountId).filter(Boolean));
    const leafAccounts = accounts.filter(a => !parentIds.has(a.id));
    const parentMap = new Map(accounts.map(a => [a.id, a.name]));

    // 1. Liquid Assets: Bank, Wallets, Cash (leaf accounts, type !== 'credit')
    const liquidAccounts = leafAccounts
        .filter(a => a.type !== 'credit')
        .map(a => {
            const parentName = a.parentAccountId ? parentMap.get(a.parentAccountId) : null;
            const displayName = parentName ? `${parentName} - ${a.name}` : (a.name || 'Account');
            return {
                id: a.id,
                name: displayName,
                type: a.type || 'bank',
                balance: roundToCentavos(a.balance || 0)
            };
        });
    const cashOnHand = roundToCentavos(liquidAccounts.reduce((sum, a) => sum + a.balance, 0));

    // 2. Accounts Receivable: Contacts with positive balance (money owed to user)
    const receivables = contacts.filter(c => (c.currentBalance || 0) > 0);
    const totalReceivables = roundToCentavos(
        receivables.reduce((sum, c) => sum + (c.currentBalance || 0), 0)
    );

    // 3. Investments Portfolio: Sum of currentValue
    const totalInvestments = roundToCentavos(
        investments.reduce((sum, h) => sum + (h.currentValue || 0), 0)
    );

    const totalAssets = roundToCentavos(cashOnHand + totalReceivables + totalInvestments);

    // 4. Liabilities: Credit cards (leaf accounts, type === 'credit')
    const creditCards = leafAccounts
        .filter(a => a.type === 'credit')
        .map(a => {
            const parentName = a.parentAccountId ? parentMap.get(a.parentAccountId) : null;
            const displayName = parentName ? `${parentName} - ${a.name}` : (a.name || 'Credit Card');
            return {
                id: a.id,
                name: displayName,
                balance: roundToCentavos(a.balance || 0),
                creditLimit: a.creditLimit
            };
        });
    const creditCardDebt = roundToCentavos(creditCards.reduce((sum, c) => sum + c.balance, 0));

    // 5. Accounts Payable: Contacts with negative balance (money user owes)
    const payables = contacts.filter(c => (c.currentBalance || 0) < 0);
    const totalPayables = roundToCentavos(
        payables.reduce((sum, c) => sum + Math.abs(c.currentBalance || 0), 0)
    );

    const totalLiabilities = roundToCentavos(creditCardDebt + totalPayables);

    // 6. Equity: Net Worth (Total Assets - Total Liabilities)
    const netWorth = roundToCentavos(totalAssets - totalLiabilities);
    const isBalanced = Math.abs(totalAssets - (totalLiabilities + netWorth)) < 0.01;

    return {
        asOf: new Date().toISOString(),
        currency: 'PHP',
        cashOnHand,
        liquidAccounts,
        totalInvestments,
        totalReceivables,
        totalAssets,
        creditCardDebt,
        creditCards,
        totalPayables,
        totalLiabilities,
        netWorth,
        isBalanced
    };
}

// -----------------------------------------------------------------------------
// 7. DEBT (AR/AP) SUMMARY ENGINE
// -----------------------------------------------------------------------------

/**
 * @purpose Filtering and pagination options for aggregating accounts receivable and accounts payable.
 */
export interface AggregateDebtOptions {
    type?: 'receivable' | 'payable' | 'all';
    contactName?: string;
    limit?: number;
}

/**
 * @purpose Queries contacts from Firestore to provide a deterministic summary of accounts receivable and payable.
 */
export async function calculateDebtSummary(
    userId: string,
    options: AggregateDebtOptions = {}
): Promise<DebtSummary> {
    const { type = 'receivable', contactName, limit = 5 } = options;

    const contactsRef = adminDb.collection('users').doc(userId).collection('contacts');
    const snapshot = await contactsRef.get();

    let contacts: RawContactDoc[] = snapshot.docs.map(doc => ({
        id: doc.id,
        ...(doc.data() as Omit<RawContactDoc, 'id'>)
    }));

    if (contactName) {
        const q = contactName.trim().toLowerCase();
        contacts = contacts.filter(c => c.name?.toLowerCase().includes(q));
    }

    if (type === 'receivable') {
        const debtors = contacts
            .filter(c => (c.currentBalance || 0) > 0)
            .sort((a, b) => (b.currentBalance || 0) - (a.currentBalance || 0));

        const totalOutstanding = roundToCentavos(
            debtors.reduce((sum, c) => sum + (c.currentBalance || 0), 0)
        );

        const topDebtors: DebtSummaryItem[] = debtors.slice(0, limit).map(c => ({
            contactId: c.id,
            contactName: c.name || 'Unnamed Contact',
            balanceOwed: roundToCentavos(c.currentBalance || 0),
            notes: c.notes
        }));

        return {
            type: 'receivable',
            totalOutstanding,
            contactCount: debtors.length,
            topDebtors
        };
    }

    if (type === 'payable') {
        const creditors = contacts
            .filter(c => (c.currentBalance || 0) < 0)
            .sort((a, b) => Math.abs(b.currentBalance || 0) - Math.abs(a.currentBalance || 0));

        const totalOutstanding = roundToCentavos(
            creditors.reduce((sum, c) => sum + Math.abs(c.currentBalance || 0), 0)
        );

        const topCreditors: DebtSummaryItem[] = creditors.slice(0, limit).map(c => ({
            contactId: c.id,
            contactName: c.name || 'Unnamed Contact',
            balanceOwed: roundToCentavos(Math.abs(c.currentBalance || 0)),
            notes: c.notes
        }));

        return {
            type: 'payable',
            totalOutstanding,
            contactCount: creditors.length,
            topCreditors
        };
    }

    // type === 'all'
    const debtors = contacts
        .filter(c => (c.currentBalance || 0) > 0)
        .sort((a, b) => (b.currentBalance || 0) - (a.currentBalance || 0));

    const creditors = contacts
        .filter(c => (c.currentBalance || 0) < 0)
        .sort((a, b) => Math.abs(b.currentBalance || 0) - Math.abs(a.currentBalance || 0));

    const totalReceivable = roundToCentavos(
        debtors.reduce((sum, c) => sum + (c.currentBalance || 0), 0)
    );
    const totalPayable = roundToCentavos(
        creditors.reduce((sum, c) => sum + Math.abs(c.currentBalance || 0), 0)
    );
    const netBalance = roundToCentavos(totalReceivable - totalPayable);

    const topDebtors: DebtSummaryItem[] = debtors.slice(0, limit).map(c => ({
        contactId: c.id,
        contactName: c.name || 'Unnamed Contact',
        balanceOwed: roundToCentavos(c.currentBalance || 0),
        notes: c.notes
    }));

    const topCreditors: DebtSummaryItem[] = creditors.slice(0, limit).map(c => ({
        contactId: c.id,
        contactName: c.name || 'Unnamed Contact',
        balanceOwed: roundToCentavos(Math.abs(c.currentBalance || 0)),
        notes: c.notes
    }));

    return {
        type: 'all',
        totalReceivable,
        totalPayable,
        netBalance,
        contactCount: debtors.length + creditors.length,
        topDebtors,
        topCreditors
    };
}
