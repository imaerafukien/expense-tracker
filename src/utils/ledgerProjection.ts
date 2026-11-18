/**
 * @purpose Pure Statement of Accounts (SOA) Ledger Projection and Deterministic Sorting Engine (#15).
 *          Transforms raw Transaction entities into the 9-column Statement of Accounts layout
 *          (No. | Date | Name | Transaction Details | Analysis | Accounts | Debit | Credit | Notes)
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
import type { Category } from '../firebase/categories';
import type { CategoryEntity, LedgerSortBy, LedgerSortOrder } from '../types/accounting';

/**
 * @purpose Minimal category lookup shape compatible with both Firestore Category and CategoryEntity models.
 */
export type ProjectionCategoryRef = Pick<Category, 'id' | 'name' | 'color'> | Pick<CategoryEntity, 'id' | 'name' | 'color'>;

/**
 * @purpose Projected Statement of Accounts (SOA) row conforming to the original 9-column ledger layout (#15):
 *          No. | Date | Name | Transaction Details | Analysis | Accounts | Debit | Credit | Notes
 */
export interface SoaLedgerRowProjection {
    id: string;
    rowNumber: string;             // e.g. "01", "02"
    statusClass: 'status-income' | 'status-expense' | 'status-transfer';
    dateFormatted: string;         // e.g. "Nov 18, 2026"
    createdAtFormatted?: string;   // e.g. "Nov 18, 2026 20:14"
    name: string;                  // Counterparty / Merchant / Contact / Pool name
    transactionDetails: string;    // Itemized / transfer / debt detail description
    analysis: string;              // Accounting analysis / category label
    categoryColor?: string;        // Calibrated Primer swatch hex color
    accountsLabel: string;         // e.g. "GCash", "BPI → GCash", "BPI → 3 accounts"
    debitAmount: number | null;    // Populated for income (+account) and transfer (+destination)
    creditAmount: number | null;   // Populated for expense (-account) and transfer (-source)
    notes: string;                 // User memo / note or "—"
    badges: {
        hasReceipt: boolean;
        itemizedCount: number;
        debtBadgeLabel?: 'Receivable' | 'Debt' | 'Repayment';
        splitReceivableCount: number;
        escrowBadgeLabel?: 'Escrow Deposit' | 'Pool Bill' | 'Escrow Refund';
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
 * @purpose Formats a numeric currency value for inline split detail summaries without symbol ambiguity.
 */
function formatInlineAmount(amount: number): string {
    return `₱${amount.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * @purpose Builds the Accounts label string for a transaction, handling 1-to-1 and 1-to-N transfer splits.
 */
function resolveAccountsLabel(tx: Transaction): string {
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
    if (tx.escrowPoolName?.trim()) {
        return tx.escrowPoolName.trim();
    }
    if (tx.contactName?.trim()) {
        return tx.contactName.trim();
    }
    if (tx.type === 'transfer') {
        return 'Internal Transfer';
    }
    return tx.category?.trim() || 'Transaction';
}

/**
 * @purpose Resolves descriptive transaction details for the SOA Transaction Details column.
 */
function resolveTransactionDetails(tx: Transaction, accountsLabel: string): string {
    if (tx.type === 'transfer') {
        const splitDestinations = (tx.categorySplits || []).filter(
            (split) => Boolean(split.toAccountId || split.toAccount)
        );
        if (splitDestinations.length > 0) {
            return splitDestinations
                .map((split) => `${split.toAccount || 'Account'} (${formatInlineAmount(split.amount)})`)
                .join(' · ');
        }
        return accountsLabel;
    }

    if (tx.categorySplits && tx.categorySplits.length > 0) {
        return tx.categorySplits
            .map((split) => {
                const label = split.isReceivable
                    ? `${split.contactName || 'Contact'} (${split.debtType === 'payable' ? 'Payable' : 'A/R'})`
                    : (split.category || 'Split');
                return `${label} ${formatInlineAmount(split.amount)}`;
            })
            .join(' · ');
    }

    if (tx.itemizedBreakdown && tx.itemizedBreakdown.length > 0) {
        const preview = tx.itemizedBreakdown
            .slice(0, 3)
            .map((item) => item.name)
            .filter(Boolean)
            .join(', ');
        const suffix = tx.itemizedBreakdown.length > 3 ? ` +${tx.itemizedBreakdown.length - 3} more` : '';
        return preview ? `${tx.itemizedBreakdown.length} items: ${preview}${suffix}` : `${tx.itemizedBreakdown.length} itemized items`;
    }

    if (tx.category === 'Debt Repayment' || tx.debtPaymentId) {
        const actionVerb = tx.debtType === 'payable' ? 'Repaid to' : 'Collected from';
        return `${actionVerb} ${tx.contactName || 'contact'}`;
    }

    if (tx.category === 'Debt / Receivable' || tx.debtType) {
        const actionVerb = tx.debtType === 'payable' ? 'Borrowed from' : 'Lent to';
        return `${actionVerb} ${tx.contactName || 'contact'}`;
    }

    if (tx.escrowEntryType) {
        const poolPrefix = tx.escrowPoolName ? `${tx.escrowPoolName}: ` : '';
        const modeLabel = tx.escrowEntryType === 'deposit'
            ? 'Advance Escrow Deposit'
            : tx.escrowEntryType === 'bill_drawdown'
                ? 'Master Bill Drawdown'
                : 'Escrow Refund';
        return `${poolPrefix}${modeLabel}`;
    }

    return tx.note?.trim() || tx.category?.trim() || 'Standard Entry';
}

/**
 * @purpose Resolves the accounting analysis / category label for the SOA Analysis column.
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
 * @purpose Projects a Transaction entity into the 9-column Statement of Accounts (SOA) row structure (#15):
 *          No. | Date | Name | Transaction Details | Analysis | Accounts | Debit | Credit | Notes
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
    const transactionDetails = resolveTransactionDetails(tx, accountsLabel);
    const analysis = resolveAnalysisLabel(tx);

    let categoryColor: string | undefined;
    if (categories && categories.length > 0 && tx.type !== 'transfer') {
        const matchedCat = tx.categoryId
            ? categories.find((c) => c.id === tx.categoryId)
            : categories.find((c) => c.name.toLowerCase() === analysis.toLowerCase());
        categoryColor = matchedCat?.color;
    }

    const debitAmount = tx.type === 'income' || tx.type === 'transfer' ? tx.amount : null;
    const creditAmount = tx.type === 'expense' || tx.type === 'transfer' ? tx.amount : null;

    const isRepayment = tx.category === 'Debt Repayment' || Boolean(tx.debtPaymentId);
    const isWholeDebt = !isRepayment && Boolean(tx.debtType || tx.category === 'Debt / Receivable');
    const debtBadgeLabel: SoaLedgerRowProjection['badges']['debtBadgeLabel'] = isRepayment
        ? 'Repayment'
        : isWholeDebt
            ? (tx.debtType === 'payable' ? 'Debt' : 'Receivable')
            : undefined;

    const splitReceivableCount = tx.linkedDebtRecordIds?.length
        ?? (tx.categorySplits || []).filter((s) => s.isReceivable).length;

    const escrowBadgeLabel: SoaLedgerRowProjection['badges']['escrowBadgeLabel'] =
        tx.escrowEntryType === 'deposit'
            ? 'Escrow Deposit'
            : tx.escrowEntryType === 'bill_drawdown'
                ? 'Pool Bill'
                : tx.escrowEntryType === 'refund'
                    ? 'Escrow Refund'
                    : undefined;

    return {
        id: tx.id || String(rowIndex),
        rowNumber,
        statusClass,
        dateFormatted,
        createdAtFormatted,
        name,
        transactionDetails,
        analysis,
        categoryColor,
        accountsLabel,
        debitAmount,
        creditAmount,
        notes: tx.note?.trim() || '—',
        badges: {
            hasReceipt: Boolean(tx.receiptUrl || tx.storagePath),
            itemizedCount: tx.itemizedBreakdown?.length || 0,
            debtBadgeLabel,
            splitReceivableCount,
            escrowBadgeLabel
        }
    };
}
