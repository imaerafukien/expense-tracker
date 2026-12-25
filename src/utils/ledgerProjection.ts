/**
 * @purpose Pure Statement of Accounts (SOA) Ledger Projection and Deterministic Sorting Engine (#15).
 *          Transforms raw Transaction entities into the 9-column Statement of Accounts layout
 *          (No. | Date | Name | Transaction Details | Category | Accounts | Debit | Credit | Notes)
 *          and sorts deterministically by Transaction Date or Created Date without mutating input arrays.
 *
 * @primitive LedgerProjection (Domain: EXP)
 *
 * @invariant 1. Sorting never mutates the input transactions array.
 * @invariant 2. Income rows populate Debit (account inflow) and leave Credit null; expense rows populate Credit and leave Debit null; transfer rows populate both.
 * @invariant 3. Ties on primary sort timestamps break deterministically by secondary timestamp and document ID.
 *
 * @sideEffects Pure projection and sort transformations; zero database, DOM, or global state mutations.
 *
 * @whyNot Inline projection in SheetLedger.tsx: Keeping SOA column mapping and date/createdAt sorting pure
 *         decouples SheetLedger from FinancialDataContext and makes every ledger formatting rule directly unit-testable.
 */

import { format } from 'date-fns';
import type { Transaction } from '../firebase/transactions';
import type { DebtType, LedgerSortBy, LedgerSortOrder } from '../types/accounting';
import {
    resolveCategoryHierarchyPath,
    type CategoryHierarchyRef
} from './categoryTree.ts';
import { isTransferFeeLeg } from './transferFeeLedger.ts';
import { formatPaidByAccountLabel, isContactFundedExpense } from './contactFundedExpense.ts';
import { mapLegacyItemizedBreakdownToSplits } from './receiptToSplitsMapper.ts';

/**
 * @purpose Minimal category lookup shape compatible with Firestore Category, CategoryEntity, and hierarchy resolution.
 */
export type ProjectionCategoryRef = CategoryHierarchyRef;

/**
 * @purpose Projected split sub-row rendered beneath an expanded SOA ledger row for per-leg details,
 *          categories, counterparty/destination attribution, and Debit/Credit amounts without affecting totals.
 */
export interface SoaSplitSubRowProjection {
    id: string;
    indexLabel: string;             // e.g. "1/2"
    name: string;                   // contactName (A/R & Debt) | toAccount (Transfer) | "—"
    transactionDetails: string;     // split.transactionDetails?.trim() || "—"
    category: string;
    categoryLeaf: string;
    categoryAncestors: string[];
    categoryAncestorPath: string;
    categoryFullPath: string;
    categoryColor?: string;
    accountsLabel: string;          // Transfer: "${tx.account} → ${split.toAccount || 'Account'}"; else tx.account || 'Account'
    debitAmount: number | null;     // Income/Transfer -> split.amount; Expense -> null
    creditAmount: number | null;    // Expense/Transfer -> split.amount; Income -> null
    notes: string;                  // split.notes?.trim() || "—"
    isReceivable: boolean;
    debtType?: DebtType;
    contactName?: string;
}

/**
 * @purpose Projected Statement of Accounts (SOA) row conforming to the original 9-column ledger layout (#15):
 *          No. | Date | Name | Transaction Details | Category | Accounts | Debit | Credit | Notes
 */
export interface SoaLedgerRowProjection {
    id: string;
    rowNumber: string;             // e.g. "01", "02"
    statusClass: 'status-income' | 'status-expense' | 'status-transfer';
    dateFormatted: string;         // e.g. "Nov 18, 2026"
    createdAtFormatted?: string;   // e.g. "Nov 18, 2026 20:14"
    name: string;                  // Counterparty / Merchant / Contact / Pool name
    transactionDetails: string;    // User-typed tx.transactionDetails?.trim() || "—"
    category: string;              // Canonical leaf/system category label (Column 5: Category)
    analysis: string;              // Backward-compatible alias equal to `category`
    categoryLeaf: string;          // Leaf category label (e.g. "Coffee", "Transportation", "Transfer")
    categoryAncestors: string[];   // Ordered ancestors from root to immediate parent (e.g. ["Food & Dining", "Restaurants"])
    categoryAncestorPath: string;  // Joined ancestor path (e.g. "Food & Dining > Restaurants" or "")
    categoryFullPath: string;      // Complete path (e.g. "Food & Dining > Restaurants > Coffee" or "Transportation")
    categoryColor?: string;        // Calibrated Primer swatch hex color
    accountsLabel: string;         // e.g. "GCash", "BPI → GCash", "BPI → 3 accounts", "Paid by Marven"
    isContactFunded: boolean;      // True if expense was paid by a counterparty contact (A/P)
    debitAmount: number | null;    // Populated for income (+account) and transfer (+destination)
    creditAmount: number | null;   // Populated for expense (-account) and transfer (-source)
    notes: string;                 // User memo / note or "—"
    splitSubRows: SoaSplitSubRowProjection[];
    badges: {
        hasReceipt: boolean;
        itemizedCount: number;
        debtBadgeLabel?: 'Receivable' | 'Debt' | 'Repayment';
        splitReceivableCount: number;
        splitCount: number;
        escrowBadgeLabel?: 'Escrow Deposit' | 'Pool Bill' | 'Escrow Refund';
        investmentBadgeLabel?: 'Contribution' | 'Dividend' | 'Withdrawal' | 'Inv. Fee' | 'Investment';
        transferFeeBadgeLabel?: 'Transfer Fee';
        contactFundedBadgeLabel?: 'A/P';
    };
}

/**
 * @purpose Safely extracts a numeric timestamp in milliseconds from a Date, Firestore Timestamp-like object, or string.
 */
function toTimestampMs(value: unknown): number | null {
    if (value === undefined || value === null) return null;
    if (value instanceof Date) {
        return isNaN(value.getTime()) ? null : value.getTime();
    }
    if (typeof value === 'object' && typeof (value as { toDate?: unknown }).toDate === 'function') {
        const converted = (value as { toDate: () => Date }).toDate();
        return converted instanceof Date && !isNaN(converted.getTime()) ? converted.getTime() : null;
    }
    if (typeof value === 'string' || typeof value === 'number') {
        const parsed = new Date(value);
        return isNaN(parsed.getTime()) ? null : parsed.getTime();
    }
    return null;
}

/**
 * @purpose Builds the Accounts label string for a transaction, handling 1-to-1 and 1-to-N transfer splits.
 */
function resolveAccountsLabel(tx: Transaction): string {
    if (isContactFundedExpense(tx)) {
        return tx.account || formatPaidByAccountLabel(tx.paidByContactName);
    }
    if (tx.type !== 'transfer') {
        return tx.account || 'Account';
    }

    const splitDestinations = (tx.categorySplits || []).filter(
        (split) => Boolean(split.toAccountId || split.toAccount)
    );

    if (splitDestinations.length > 1) {
        return `${tx.account} → ${splitDestinations.length} accounts`;
    }
    if (splitDestinations.length === 1) {
        return `${tx.account} → ${splitDestinations[0].toAccount || tx.toAccount || 'Account'}`;
    }
    if (tx.toAccount) {
        return `${tx.account} → ${tx.toAccount}`;
    }
    return tx.account || 'Account';
}

/**
 * @purpose Resolves the counterparty / merchant / entity display name for the SOA Name column.
 */
function resolveCounterpartyName(tx: Transaction): string {
    if (tx.merchant?.trim()) {
        return tx.merchant.trim();
    }
    if (tx.investmentHoldingName?.trim()) {
        return tx.investmentHoldingName.trim();
    }
    if (tx.escrowPoolName?.trim()) {
        return tx.escrowPoolName.trim();
    }
    if (tx.contactName?.trim()) {
        return tx.contactName.trim();
    }
    if (tx.type === 'transfer') {
        return 'Internal Transfer';
    }
    if (isTransferFeeLeg(tx)) {
        return 'Transfer Fee';
    }
    return tx.category?.trim() || 'Transaction';
}

/**
 * @purpose Resolves the user-typed transaction details for the SOA Transaction Details column (#39 / AGE-40).
 *
 * @primitive LedgerProjection (Domain: EXP)
 * @invariant Strictly returns `tx.transactionDetails?.trim() || '—'`. Never falls back to `tx.note`,
 *            `tx.category`, `'Standard Entry'`, or auto-generated summaries when blank or erased.
 * @sideEffects Pure projection; zero mutations.
 */
export function resolveTransactionDetails(
    tx: Pick<Transaction, 'transactionDetails'>
): string {
    return tx.transactionDetails?.trim() || '—';
}

/**
 * @purpose Resolves the accounting category label for the SOA Category column.
 */
function resolveAnalysisLabel(tx: Transaction): string {
    if (tx.type === 'transfer') {
        return 'Transfer';
    }
    if (tx.category?.trim()) {
        return tx.category.trim();
    }
    if (tx.categorySplits && tx.categorySplits.length > 1) {
        return tx.type === 'income' ? 'Split Income' : 'Split Expense';
    }
    return tx.type === 'income' ? 'Income' : 'Expense';
}

/**
 * @purpose Sorts transactions deterministically by Transaction Date ('date') or Created Date ('createdAt') (#15).
 *
 * @primitive LedgerProjection (Domain: EXP)
 * @invariant 1. Never mutates the input array.
 * @invariant 2. When sorting by 'date', ties on the same timestamp break by 'createdAt', then by document ID.
 * @invariant 3. When sorting by 'createdAt', legacy rows without createdAt fall back to tx.date, breaking ties by tx.date then ID.
 * @sideEffects Pure sort; zero mutations.
 *
 * @param transactions Source transactions array.
 * @param sortBy Primary sort key ('date' or 'createdAt').
 * @param sortOrder Sort direction ('desc' or 'asc').
 * @returns Newly sorted array copy.
 */
export function sortLedgerTransactions(
    transactions: Transaction[],
    sortBy: LedgerSortBy = 'date',
    sortOrder: LedgerSortOrder = 'desc'
): Transaction[] {
    const directionFactor = sortOrder === 'asc' ? 1 : -1;

    return [...transactions].sort((a, b) => {
        const aDateMs = toTimestampMs(a.date) ?? 0;
        const bDateMs = toTimestampMs(b.date) ?? 0;
        const aCreatedMs = toTimestampMs(a.createdAt) ?? aDateMs;
        const bCreatedMs = toTimestampMs(b.createdAt) ?? bDateMs;

        const aPrimary = sortBy === 'createdAt' ? aCreatedMs : aDateMs;
        const bPrimary = sortBy === 'createdAt' ? bCreatedMs : bDateMs;

        if (aPrimary !== bPrimary) {
            return (aPrimary - bPrimary) * directionFactor;
        }

        const aSecondary = sortBy === 'createdAt' ? aDateMs : aCreatedMs;
        const bSecondary = sortBy === 'createdAt' ? bDateMs : bCreatedMs;

        if (aSecondary !== bSecondary) {
            return (aSecondary - bSecondary) * directionFactor;
        }

        const idCompare = (a.id || '').localeCompare(b.id || '');
        return idCompare * directionFactor;
    });
}

/**
 * @purpose Projects a transaction's categorySplits array into expandable, 10-column-aligned SOA sub-rows
 *          across Expense, Income, Transfer, and Debt split modes without duplicating parent cash-flow totals.
 *
 * @primitive LedgerProjection (Domain: EXP)
 * @invariant Returns [] when both categorySplits and legacy itemizedBreakdown are absent or empty; never falls back to parent transactionDetails/note.
 * @sideEffects Pure projection; zero mutations.
 */
export function projectSoaSplitSubRows(
    tx: Transaction,
    categories?: ProjectionCategoryRef[]
): SoaSplitSubRowProjection[] {
    const splits = tx.categorySplits && tx.categorySplits.length > 0
        ? tx.categorySplits
        : mapLegacyItemizedBreakdownToSplits(tx, categories);
    if (!splits || splits.length === 0) {
        return [];
    }

    const totalSplits = splits.length;
    const isTransfer = tx.type === 'transfer';
    const isIncome = tx.type === 'income';
    const preferredType: 'expense' | 'income' = isIncome ? 'income' : 'expense';
    const sourceAccount = tx.account || 'Account';

    return splits.map((split, idx) => {
        const isReceivable = Boolean(split.isReceivable);
        const rawCategory = isTransfer
            ? 'Transfer'
            : isReceivable
                ? 'Account Receivable'
                : (split.category?.trim() || (isIncome ? 'Income' : 'Expense'));

        let category = rawCategory;
        let categoryLeaf = rawCategory;
        let categoryAncestors: string[] = [];
        let categoryAncestorPath = '';
        let categoryFullPath = rawCategory;
        let categoryColor: string | undefined;

        if (categories && categories.length > 0 && !isTransfer && !isReceivable) {
            const resolvedHierarchy = resolveCategoryHierarchyPath({
                categoryId: split.categoryId,
                categoryName: rawCategory,
                preferredType,
                categories
            });
            if (resolvedHierarchy.matchedCategory) {
                categoryLeaf = resolvedHierarchy.leaf;
                category = resolvedHierarchy.leaf;
                categoryAncestors = resolvedHierarchy.ancestors;
                categoryAncestorPath = resolvedHierarchy.ancestorPath;
                categoryFullPath = resolvedHierarchy.fullPath;
                categoryColor = resolvedHierarchy.matchedCategory.color;
            }
        }

        const name = isTransfer
            ? (split.toAccount?.trim() || tx.toAccount?.trim() || '—')
            : (isReceivable || split.contactName?.trim())
                ? (split.contactName?.trim() || 'Contact')
                : '—';

        const accountsLabel = isTransfer
            ? `${sourceAccount} → ${split.toAccount?.trim() || 'Account'}`
            : sourceAccount;

        const debitAmount = isIncome || isTransfer ? split.amount : null;
        const creditAmount = !isIncome || isTransfer ? split.amount : null;

        return {
            id: split.id || `${tx.id || 'tx'}-split-${idx}`,
            indexLabel: `${idx + 1}/${totalSplits}`,
            name,
            transactionDetails: split.transactionDetails?.trim() || '—',
            category,
            categoryLeaf,
            categoryAncestors,
            categoryAncestorPath,
            categoryFullPath,
            categoryColor,
            accountsLabel,
            debitAmount,
            creditAmount,
            notes: split.notes?.trim() || '—',
            isReceivable,
            debtType: isReceivable ? (split.debtType || tx.debtType || 'receivable') : undefined,
            contactName: split.contactName?.trim() || undefined
        };
    });
}

/**
 * @purpose Projects a Transaction entity into the 9-column Statement of Accounts (SOA) row structure (#15):
 *          No. | Date | Name | Transaction Details | Category | Accounts | Debit | Credit | Notes
 *
 * @primitive LedgerProjection (Domain: EXP)
 * @invariant 1. Income rows populate Debit (account inflow) and leave Credit null.
 * @invariant 2. Expense rows populate Credit (account outflow) and leave Debit null.
 * @invariant 3. Transfer rows populate both Debit (destination inflow) and Credit (source outflow).
 * @sideEffects Pure projection; zero mutations.
 *
 * @param tx Source transaction entity.
 * @param rowIndex Zero-based index in the displayed ledger list.
 * @param categories Optional category list used to resolve Primer swatch hex colors.
 * @returns Projected SOA row model.
 */
export function projectSoaLedgerRow(
    tx: Transaction,
    rowIndex: number,
    categories?: ProjectionCategoryRef[]
): SoaLedgerRowProjection {
    const rowNumber = String(rowIndex + 1).padStart(2, '0');
    const statusClass: SoaLedgerRowProjection['statusClass'] = tx.type === 'income'
        ? 'status-income'
        : tx.type === 'transfer'
            ? 'status-transfer'
            : 'status-expense';

    const txDateMs = toTimestampMs(tx.date);
    const txDate = txDateMs !== null ? new Date(txDateMs) : new Date();
    const dateFormatted = format(txDate, 'MMM dd, yyyy');

    const createdMs = toTimestampMs(tx.createdAt);
    const createdAtFormatted = createdMs !== null ? format(new Date(createdMs), 'MMM dd, yyyy HH:mm') : undefined;

    const accountsLabel = resolveAccountsLabel(tx);
    const name = resolveCounterpartyName(tx);
    const transactionDetails = resolveTransactionDetails(tx);
    const rawCategoryLabel = resolveAnalysisLabel(tx);
    let category = rawCategoryLabel;
    let categoryLeaf = rawCategoryLabel;
    let categoryAncestors: string[] = [];
    let categoryAncestorPath = '';
    let categoryFullPath = rawCategoryLabel;
    let categoryColor: string | undefined;

    if (categories && categories.length > 0 && tx.type !== 'transfer') {
        const preferredType: 'expense' | 'income' = tx.type === 'income' ? 'income' : 'expense';
        const resolvedHierarchy = resolveCategoryHierarchyPath({
            categoryId: tx.categoryId,
            categoryName: rawCategoryLabel,
            preferredType,
            categories
        });
        if (resolvedHierarchy.matchedCategory) {
            categoryLeaf = resolvedHierarchy.leaf;
            category = resolvedHierarchy.leaf;
            categoryAncestors = resolvedHierarchy.ancestors;
            categoryAncestorPath = resolvedHierarchy.ancestorPath;
            categoryFullPath = resolvedHierarchy.fullPath;
            categoryColor = resolvedHierarchy.matchedCategory.color;
        }
    }
    const analysis = category;

    const debitAmount = tx.type === 'income' || tx.type === 'transfer' ? tx.amount : null;
    const creditAmount = tx.type === 'expense' || tx.type === 'transfer' ? tx.amount : null;

    const isRepayment = tx.category === 'Debt Repayment' || Boolean(tx.debtPaymentId);
    const isWholeDebt = !isRepayment && Boolean(tx.debtType || tx.category === 'Debt / Receivable');
    const debtBadgeLabel: SoaLedgerRowProjection['badges']['debtBadgeLabel'] = isRepayment
        ? 'Repayment'
        : isWholeDebt
            ? (tx.debtType === 'payable' ? 'Debt' : 'Receivable')
            : undefined;

    const splitSubRows = projectSoaSplitSubRows(tx, categories);
    const splitCount = splitSubRows.length;

    const splitReceivableCount = tx.linkedDebtRecordIds?.length
        ?? splitSubRows.filter((s) => s.isReceivable).length;

    const escrowBadgeLabel: SoaLedgerRowProjection['badges']['escrowBadgeLabel'] =
        tx.escrowEntryType === 'deposit'
            ? 'Escrow Deposit'
            : tx.escrowEntryType === 'bill_drawdown'
                ? 'Pool Bill'
                : tx.escrowEntryType === 'refund'
                    ? 'Escrow Refund'
                    : undefined;

    const investmentBadgeLabel: SoaLedgerRowProjection['badges']['investmentBadgeLabel'] =
        tx.investmentLegRole === 'fee'
            ? 'Inv. Fee'
            : tx.investmentEventType === 'contribution'
                ? 'Contribution'
                : tx.investmentEventType === 'dividend'
                    ? 'Dividend'
                    : tx.investmentEventType === 'withdrawal'
                        ? 'Withdrawal'
                        : tx.investmentLogId
                            ? 'Investment'
                            : undefined;

    const transferFeeBadgeLabel: SoaLedgerRowProjection['badges']['transferFeeBadgeLabel'] =
        isTransferFeeLeg(tx) ? 'Transfer Fee' : undefined;
    const isContactFunded = isContactFundedExpense(tx);
    const contactFundedBadgeLabel: SoaLedgerRowProjection['badges']['contactFundedBadgeLabel'] =
        isContactFunded ? 'A/P' : undefined;

    return {
        id: tx.id || String(rowIndex),
        rowNumber,
        statusClass,
        dateFormatted,
        createdAtFormatted,
        name,
        transactionDetails,
        category,
        analysis,
        categoryLeaf,
        categoryAncestors,
        categoryAncestorPath,
        categoryFullPath,
        categoryColor,
        accountsLabel,
        isContactFunded,
        debitAmount,
        creditAmount,
        notes: tx.note?.trim() || '—',
        splitSubRows,
        badges: {
            hasReceipt: Boolean(tx.receiptUrl || tx.storagePath),
            itemizedCount: tx.itemizedBreakdown?.length || 0,
            debtBadgeLabel,
            splitReceivableCount,
            splitCount,
            escrowBadgeLabel,
            investmentBadgeLabel,
            transferFeeBadgeLabel,
            contactFundedBadgeLabel
        }
    };
}
