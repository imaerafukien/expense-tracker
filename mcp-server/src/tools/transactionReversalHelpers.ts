/**
 * @purpose Pure, zero-I/O financial math, structural update guards, and reversal/sync planners
 *          providing 1:1 Main App double-entry parity for MCP transaction lifecycle tools.
 *
 * @primitive TransactionReversalEngine (Domain: EXP)
 *
 * @invariant 1. Zero Firestore I/O or side effects; all functions are deterministic on inputs.
 * @invariant 2. Monetary deltas use centavo rounding (2 decimals) and omit zero/sub-epsilon entries.
 * @invariant 3. Unit quantities use satoshi-grade 8-decimal rounding (roundQuantity8).
 *
 * @sideEffects Pure computation only; throws deterministic domain errors from guard assertions.
 */

import { roundCentavos } from './contacts.js';

/**
 * @purpose Threshold (PHP) above which a debt record is considered to have recorded settlement payments.
 */
export const SETTLED_AMOUNT_EPSILON = 0.001;

/**
 * @purpose Threshold (PHP) above which a principal monetary or escrow amount change is treated as non-trivial.
 */
export const PRINCIPAL_DIFF_EPSILON = 0.005;

/**
 * @purpose High-value confirmation cap (PHP) requiring explicit confirmed: true on transaction mutations.
 */
export const HIGH_VALUE_CAP = 25000;

/**
 * @purpose Maximum transaction documents scanned per handleGetTransactions query.
 */
export const GET_TRANSACTIONS_SCAN_CAP = 500;

/**
 * @purpose Default IANA timezone used for calendar date bounds and Timestamp formatting.
 */
export const DEFAULT_APP_TIMEZONE = 'Asia/Manila';

/**
 * @purpose Minimal split line shape needed for account delta calculations.
 */
export interface CategorySplitLike {
    toAccountId?: string;
    toAccount?: string;
    amount: number;
    isReceivable?: boolean;
    contactId?: string;
    debtRecordId?: string;
}

/**
 * @purpose Minimal transaction shape accepted by pure reversal predicates, guards, and delta calculators.
 */
export interface TransactionLike {
    type: 'income' | 'expense' | 'transfer';
    amount: number;
    account?: string;
    accountId?: string;
    toAccount?: string;
    toAccountId?: string;
    category?: string;
    categoryId?: string;
    merchant?: string;
    date?: unknown;
    note?: string;
    transactionDetails?: string;
    categorySplits?: CategorySplitLike[];
    itemizedBreakdown?: Array<{ debtRecordId?: string; isReceivable?: boolean }>;
    contactId?: string;
    contactName?: string;
    paidByContactId?: string;
    paidByContactName?: string;
    debtType?: 'receivable' | 'payable';
    debtRecordId?: string;
    debtPaymentId?: string;
    linkedDebtRecordIds?: string[];
    escrowPoolId?: string;
    escrowEntryId?: string;
    escrowEntryType?: 'deposit' | 'bill_drawdown' | 'refund';
    investmentLogId?: string;
    investmentHoldingId?: string;
    investmentHoldingName?: string;
    investmentEventType?: string;
    investmentLegRole?: string;
    investmentQuantityDelta?: number;
    feeAmount?: number;
    feeCategory?: string;
    feeCategoryId?: string;
    feeTransactionId?: string;
    transferFeeParentId?: string;
    transferLegRole?: string;
}

/**
 * @purpose Update payload shape evaluated by pure transaction update guards.
 */
export interface TransactionUpdatePayloadLike {
    type?: 'income' | 'expense' | 'transfer';
    amount?: number;
    account?: string;
    accountId?: string;
    toAccount?: string;
    toAccountId?: string;
    category?: string;
    categoryId?: string;
    merchant?: string;
    date?: unknown;
    note?: string;
    notes?: string;
    debtType?: 'receivable' | 'payable';
    categorySplits?: CategorySplitLike[];
}

/**
 * @purpose Debt record fields used by settlement reversal, edit headroom, and split/whole debt guards.
 */
export interface DebtRecordLike {
    contactId?: string;
    contactName?: string;
    type: 'receivable' | 'payable';
    amount: number;
    amountSettled?: number;
    remainingAmount?: number;
    status?: 'pending' | 'partial' | 'settled';
    notes?: string;
    accountId?: string;
    accountName?: string;
    isExpensePaidByContact?: boolean;
}

/**
 * @purpose Snapshot entry for a linked split debt record passed into split update evaluation.
 */
export interface ExistingSplitDebtItem {
    id: string;
    debtData: DebtRecordLike;
}

/**
 * @purpose Escrow pool member state tracked inside subscription_pools documents.
 */
export interface EscrowMemberLike {
    contactId: string;
    contactName?: string;
    monthlyShare?: number;
    escrowBalance: number;
}

/**
 * @purpose Escrow ledger entry fields required to reverse deposit, refund, or bill_drawdown effects.
 */
export interface EscrowEntryLike {
    type: 'deposit' | 'bill_drawdown' | 'refund';
    amount: number;
    contactId?: string;
    memberDrawdowns?: Array<{ contactId: string; escrowDrawn: number }>;
}

/**
 * @purpose Investment log fields required to plan atomic holding and Home transaction reversal.
 */
export interface InvestmentLogLike {
    holdingId?: string;
    type: 'contribution' | 'withdrawal' | 'dividend' | 'valuation_update';
    amount: number;
    fee?: number;
    quantityDelta?: number;
    reinvestIntoValue?: boolean;
    previousCurrentValue?: number;
    sourceAccountId?: string;
    sourceAccountName?: string;
    transactionId?: string;
    feeTransactionId?: string;
}

/**
 * @purpose Rounds a unit/share quantity to 8 decimal places (satoshi precision) and normalizes -0 to 0.
 * @primitive AssetQuantity (Domain: EXP)
 */
export function roundQuantity8(value: number): number {
    const rounded = Number(value.toFixed(8));
    return rounded === 0 ? 0 : rounded;
}

/**
 * @purpose Formats a numeric quantity up to 8 decimals without scientific notation for error messages.
 */
function formatQuantity8(value: number | null | undefined): string {
    if (value === null || value === undefined || !Number.isFinite(value)) {
        return '0';
    }
    const rounded = roundQuantity8(value);
    if (rounded === 0) return '0';
    return rounded
        .toFixed(8)
        .replace(/(\.\d*?[1-9])0+$/, '$1')
        .replace(/\.0+$/, '');
}

/**
 * @purpose Extracts a canonical YYYY-MM-DD calendar date key in Asia/Manila timezone from Date, Timestamp, or string.
 */
function toCalendarDateKey(raw: unknown): string | null {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
            return trimmed;
        }
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(trimmed)) {
            return trimmed.slice(0, 10);
        }
        const parsed = new Date(trimmed);
        if (isNaN(parsed.getTime())) return null;
        return new Intl.DateTimeFormat('en-CA', {
            timeZone: DEFAULT_APP_TIMEZONE,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).format(parsed);
    }

    let dateObj: Date | null = null;
    if (raw instanceof Date) {
        dateObj = isNaN(raw.getTime()) ? null : raw;
    } else if (typeof raw === 'object' && typeof (raw as { toDate?: unknown }).toDate === 'function') {
        const d = (raw as { toDate: () => Date }).toDate();
        dateObj = d instanceof Date && !isNaN(d.getTime()) ? d : null;
    } else if (typeof raw === 'number') {
        const d = new Date(raw);
        dateObj = isNaN(d.getTime()) ? null : d;
    }
    if (!dateObj) return null;
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: DEFAULT_APP_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(dateObj);
}

/**
 * @purpose Calculates the signed balance delta for a single account according to GAAP Asset vs Liability rules.
 * @primitive AccountBalanceDelta (Domain: EXP)
 * @invariant Asset (bank/wallet/cash): income +amount, expense -amount; Credit liability: income -amount, expense +amount.
 */
export function calculateAccountBalanceDelta(
    accountType: string | undefined,
    transactionType: 'income' | 'expense' | 'transfer',
    amount: number,
    isTransferDestination: boolean = false
): number {
    const isCredit = accountType?.toLowerCase() === 'credit';
    const rounded = roundCentavos(amount);

    if (transactionType === 'income') {
        return isCredit ? -rounded : rounded;
    }

    if (transactionType === 'expense') {
        return isCredit ? rounded : -rounded;
    }

    if (transactionType === 'transfer') {
        if (isTransferDestination) {
            return isCredit ? -rounded : rounded;
        }
        return isCredit ? rounded : -rounded;
    }

    return 0;
}

/**
 * @purpose Computes net centavo-rounded balance deltas for all leaf accounts touched by a transaction,
 *          supporting standard flows, 1-to-1 transfers, and 1-to-N split transfers (`categorySplits[].toAccountId`).
 * @primitive BalanceDelta (Domain: EXP)
 * @invariant Zero-valued deltas are omitted; source leg uses full `tx.amount` and each split destination uses `split.amount`.
 */
export function getTransactionAccountDeltas(
    tx: Pick<TransactionLike, 'type' | 'amount' | 'accountId' | 'toAccountId' | 'categorySplits'>,
    getAccountType: (accountId: string) => string | undefined,
    invert: boolean = false
): Map<string, number> {
    const rawDeltas = new Map<string, number>();

    if (typeof tx.amount !== 'number' || !Number.isFinite(tx.amount)) {
        return rawDeltas;
    }

    const accumulate = (accountId: string | undefined, delta: number) => {
        if (!accountId || !Number.isFinite(delta)) return;
        const signed = invert ? -delta : delta;
        rawDeltas.set(accountId, (rawDeltas.get(accountId) || 0) + signed);
    };

    if (tx.accountId) {
        const sourceType = getAccountType(tx.accountId);
        const sourceDelta = calculateAccountBalanceDelta(sourceType, tx.type, tx.amount, false);
        accumulate(tx.accountId, sourceDelta);
    }

    if (tx.type === 'transfer') {
        const splitDestinations = (tx.categorySplits || []).filter(
            split => Boolean(split.toAccountId) && typeof split.amount === 'number' && Number.isFinite(split.amount) && split.amount > 0
        );

        if (splitDestinations.length > 0) {
            for (const split of splitDestinations) {
                const destId = split.toAccountId!;
                const destType = getAccountType(destId);
                const destDelta = calculateAccountBalanceDelta(destType, 'transfer', split.amount, true);
                accumulate(destId, destDelta);
            }
        } else if (tx.toAccountId) {
            const destType = getAccountType(tx.toAccountId);
            const destDelta = calculateAccountBalanceDelta(destType, 'transfer', tx.amount, true);
            accumulate(tx.toAccountId, destDelta);
        }
    }

    const result = new Map<string, number>();
    for (const [accId, delta] of rawDeltas.entries()) {
        const rounded = roundCentavos(delta);
        if (rounded !== 0) {
            result.set(accId, rounded);
        }
    }

    return result;
}

/**
 * @purpose Merges multiple account delta maps into a single centavo-rounded map, omitting net deltas <= SETTLED_AMOUNT_EPSILON.
 * @primitive BalanceDelta (Domain: EXP)
 * @invariant Guarantees at most one aggregated update per account ID.
 */
export function mergeAccountDeltas(...maps: Array<Map<string, number> | undefined>): Map<string, number> {
    const raw = new Map<string, number>();
    for (const map of maps) {
        if (!map) continue;
        for (const [accId, delta] of map.entries()) {
            raw.set(accId, (raw.get(accId) || 0) + delta);
        }
    }

    const merged = new Map<string, number>();
    for (const [accId, delta] of raw.entries()) {
        const rounded = roundCentavos(delta);
        if (Math.abs(rounded) > SETTLED_AMOUNT_EPSILON) {
            merged.set(accId, rounded);
        }
    }
    return merged;
}

/**
 * @purpose Returns true if a transaction represents a debt repayment settlement row.
 */
export function isDebtRepaymentTransaction(
    tx?: { category?: string; debtPaymentId?: string } | null
): boolean {
    if (!tx) return false;
    return tx.category === 'Debt Repayment' || Boolean(tx.debtPaymentId);
}

/**
 * @purpose Returns true if a transaction represents the linked expense fee leg of a fund transfer.
 */
export function isTransferFeeLeg(
    tx?: { transferLegRole?: string; transferFeeParentId?: string } | null
): boolean {
    if (!tx) return false;
    return tx.transferLegRole === 'fee' || Boolean(tx.transferFeeParentId);
}

/**
 * @purpose Returns true if a transaction is linked to an investment log via investmentLogId.
 */
export function isInvestmentProtectedTransaction(
    tx?: { category?: string; investmentLogId?: string } | null
): boolean {
    if (!tx) return false;
    return Boolean(tx.investmentLogId);
}

/**
 * @purpose Returns true if a transaction is linked to a subscription escrow pool or entry.
 */
export function isEscrowLinkedTransaction(
    tx?: { escrowPoolId?: string; escrowEntryId?: string; escrowEntryType?: string } | null
): boolean {
    if (!tx) return false;
    return Boolean(tx.escrowPoolId || tx.escrowEntryId || tx.escrowEntryType);
}

/**
 * @purpose Enforces structural immutability on Home updates targeting investment-linked transactions.
 * @invariant Permits notes/note edits; blocks type, amount (>0.005), accountId, toAccountId, category, categoryId, merchant, calendar date, and categorySplits.
 */
export function assertSafeInvestmentTransactionUpdate(
    oldTx: Partial<TransactionLike>,
    updates: TransactionUpdatePayloadLike
): void {
    if (!isInvestmentProtectedTransaction(oldTx)) {
        return;
    }

    if (updates.type !== undefined && updates.type !== oldTx.type) {
        throw new Error('Cannot change the transaction type of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.amount !== undefined && Math.abs(roundCentavos(updates.amount) - roundCentavos(Number(oldTx.amount || 0))) > PRINCIPAL_DIFF_EPSILON) {
        throw new Error('Cannot change the amount of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.accountId !== undefined && (updates.accountId || '') !== (oldTx.accountId || '')) {
        throw new Error('Cannot change the account of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.toAccountId !== undefined && (updates.toAccountId || '') !== (oldTx.toAccountId || '')) {
        throw new Error('Cannot change the destination account of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.category !== undefined && updates.category !== oldTx.category) {
        throw new Error('Cannot change the category of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.categoryId !== undefined && (updates.categoryId || '') !== (oldTx.categoryId || '')) {
        throw new Error('Cannot change the category of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.merchant !== undefined && (updates.merchant || '') !== (oldTx.merchant || '')) {
        throw new Error('Cannot change the merchant of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.date !== undefined) {
        const oldKey = toCalendarDateKey(oldTx.date);
        const newKey = toCalendarDateKey(updates.date);
        if (!oldKey || !newKey || oldKey !== newKey) {
            throw new Error('Cannot change the date of an investment transaction. Manage structural changes in /investments.');
        }
    }
    if (updates.categorySplits !== undefined && updates.categorySplits.length > 0) {
        throw new Error('Cannot convert an investment transaction into a split transaction.');
    }
}

/**
 * @purpose Enforces structural immutability on updates targeting a linked transfer fee expense leg.
 * @invariant Permits notes/note edits; directs structural mutations to the parent transfer.
 */
export function assertSafeTransferFeeTransactionUpdate(
    oldTx: Partial<TransactionLike>,
    updates: TransactionUpdatePayloadLike
): void {
    if (!isTransferFeeLeg(oldTx)) {
        return;
    }

    if (updates.type !== undefined && updates.type !== oldTx.type) {
        throw new Error('Cannot change the transaction type of a linked transfer fee. Edit the parent transfer instead.');
    }
    if (updates.amount !== undefined && Math.abs(roundCentavos(updates.amount) - roundCentavos(Number(oldTx.amount || 0))) > PRINCIPAL_DIFF_EPSILON) {
        throw new Error('Cannot change the amount of a linked transfer fee. Edit the parent transfer instead.');
    }
    if (updates.accountId !== undefined && (updates.accountId || '') !== (oldTx.accountId || '')) {
        throw new Error('Cannot change the account of a linked transfer fee. Edit the parent transfer instead.');
    }
    if (updates.toAccountId !== undefined && (updates.toAccountId || '') !== (oldTx.toAccountId || '')) {
        throw new Error('Cannot change the destination account of a linked transfer fee. Edit the parent transfer instead.');
    }
    if (updates.category !== undefined && updates.category !== oldTx.category) {
        throw new Error('Cannot change the category of a linked transfer fee. Edit the parent transfer instead.');
    }
    if (updates.categoryId !== undefined && (updates.categoryId || '') !== (oldTx.categoryId || '')) {
        throw new Error('Cannot change the category of a linked transfer fee. Edit the parent transfer instead.');
    }
    if (updates.merchant !== undefined && (updates.merchant || '') !== (oldTx.merchant || '')) {
        throw new Error('Cannot change the merchant of a linked transfer fee.');
    }
    if (updates.date !== undefined) {
        const oldKey = toCalendarDateKey(oldTx.date);
        const newKey = toCalendarDateKey(updates.date);
        if (!oldKey || !newKey || oldKey !== newKey) {
            throw new Error('Cannot change the date of a linked transfer fee. Edit the parent transfer instead.');
        }
    }
    if (updates.categorySplits !== undefined && updates.categorySplits.length > 0) {
        throw new Error('Cannot convert a linked transfer fee into a split transaction.');
    }
}

/**
 * @purpose Enforces structural guards on updates targeting subscription escrow transactions (deposit, refund, bill_drawdown).
 * @invariant Blocks type/amount(>0.005)/accountId on all escrow entries; blocks non-'Subscription Escrow' category/categoryId on deposit/refund.
 */
export function assertSafeEscrowTransactionUpdate(
    oldTx: Partial<TransactionLike>,
    updates: TransactionUpdatePayloadLike
): void {
    if (!isEscrowLinkedTransaction(oldTx)) {
        return;
    }

    if (updates.type !== undefined && updates.type !== oldTx.type) {
        throw new Error('Cannot change the transaction type of a subscription escrow transaction.');
    }
    if (updates.amount !== undefined && Math.abs(roundCentavos(updates.amount) - roundCentavos(Number(oldTx.amount || 0))) > PRINCIPAL_DIFF_EPSILON) {
        throw new Error('Cannot change the amount of a subscription escrow transaction.');
    }
    if (updates.accountId !== undefined && (updates.accountId || '') !== (oldTx.accountId || '')) {
        throw new Error('Cannot change the account of a subscription escrow transaction.');
    }
    if (updates.toAccountId !== undefined && (updates.toAccountId || '') !== (oldTx.toAccountId || '')) {
        throw new Error('Cannot change the destination account of a subscription escrow transaction.');
    }
    if (updates.categorySplits !== undefined && updates.categorySplits.length > 0) {
        throw new Error('Cannot add category splits to a subscription escrow transaction.');
    }

    const isDepositOrRefund =
        oldTx.escrowEntryType === 'deposit' ||
        oldTx.escrowEntryType === 'refund' ||
        (!oldTx.escrowEntryType && oldTx.category === 'Subscription Escrow');

    if (isDepositOrRefund) {
        if (updates.category !== undefined && updates.category !== 'Subscription Escrow') {
            throw new Error("Cannot change the category of an escrow deposit or refund transaction from 'Subscription Escrow'.");
        }
        if (updates.categoryId !== undefined && (updates.categoryId || '') !== (oldTx.categoryId || '')) {
            throw new Error('Cannot change the category of an escrow deposit or refund transaction.');
        }
    } else if (oldTx.escrowEntryType === 'bill_drawdown' && updates.category !== undefined) {
        const normalized = updates.category.trim().toLowerCase();
        const reserved = new Set([
            'investments',
            'transfer',
            'debt repayment',
            'debt / receivable',
            'account receivable',
            'subscription escrow'
        ]);
        if (reserved.has(normalized)) {
            throw new Error(
                `Cannot change a subscription pool master bill category to reserved non-operating category "${updates.category}".`
            );
        }
    }
}

/**
 * @purpose Enforces whole-debt principal lock when a linked debt record already has recorded settlement payments.
 */
export function assertSafeWholeDebtUpdate(
    oldTx: Partial<TransactionLike>,
    linkedDebt: DebtRecordLike | null | undefined,
    isRepayment: boolean,
    updates: TransactionUpdatePayloadLike
): void {
    if (!linkedDebt || isRepayment || (linkedDebt.amountSettled || 0) <= SETTLED_AMOUNT_EPSILON) {
        return;
    }

    const newAmount = updates.amount !== undefined ? roundCentavos(updates.amount) : roundCentavos(Number(oldTx.amount || 0));
    if (updates.amount !== undefined && Math.abs(newAmount - roundCentavos(Number(oldTx.amount || 0))) > PRINCIPAL_DIFF_EPSILON) {
        throw new Error('Cannot modify principal amount of a debt transaction that already has recorded settlement payments.');
    }
    if (updates.accountId !== undefined && updates.accountId !== oldTx.accountId) {
        throw new Error('Cannot modify linked account of a debt transaction that already has recorded settlement payments.');
    }
    if (updates.debtType !== undefined && updates.debtType !== (oldTx.debtType || linkedDebt.type)) {
        throw new Error('Cannot modify debt direction of a debt transaction that already has recorded settlement payments.');
    }
    if (updates.category !== undefined && updates.category !== 'Debt / Receivable') {
        throw new Error('Cannot change category of a debt transaction that already has recorded settlement payments.');
    }
    if (updates.type !== undefined && updates.type !== oldTx.type) {
        throw new Error('Cannot change transaction type of a debt transaction that already has recorded settlement payments.');
    }
    if (updates.categorySplits && updates.categorySplits.length > 0) {
        throw new Error('Cannot split a debt transaction that already has recorded settlement payments.');
    }
}

/**
 * @purpose Evaluates updates on split/linked-debt transactions, enforcing settled split locks and planning accountId propagation.
 * @invariant Settled splits block type/accountId/amount; unsettled splits block type/amount and sync accountId to linked debts.
 */
export function evaluateSplitLinkedDebtsUpdate(
    oldTx: Partial<TransactionLike>,
    oldSplitDebtItems: ExistingSplitDebtItem[],
    updates: TransactionUpdatePayloadLike,
    resolvedAccountName?: string
): {
    syncAccountOnly: boolean;
    debtUpdates: Array<{ debtRecordId: string; accountId?: string; accountName?: string }>;
} {
    const hasLinkedDebts = oldSplitDebtItems.length > 0 || (oldTx.linkedDebtRecordIds?.length ?? 0) > 0;
    const hasSplits = (oldTx.categorySplits?.length ?? 0) > 0;

    if (!hasLinkedDebts && !hasSplits) {
        return { syncAccountOnly: false, debtUpdates: [] };
    }

    const settledItems = oldSplitDebtItems.filter(item => (item.debtData.amountSettled || 0) > SETTLED_AMOUNT_EPSILON);
    const hasSettledSplit = settledItems.length > 0;
    const firstSettledContact = settledItems[0]?.debtData.contactName || 'contact';

    const typeChanged = updates.type !== undefined && updates.type !== oldTx.type;
    const accountIdChanged = updates.accountId !== undefined && updates.accountId !== oldTx.accountId;
    const amountChanged =
        updates.amount !== undefined &&
        Math.abs(roundCentavos(updates.amount) - roundCentavos(Number(oldTx.amount || 0))) > PRINCIPAL_DIFF_EPSILON;

    if (hasSettledSplit && typeChanged) {
        throw new Error(`Cannot change transaction type while linked split debt for ${firstSettledContact} has recorded settlement payments.`);
    }
    if (hasSettledSplit && accountIdChanged) {
        throw new Error(`Cannot change funding account while linked split debt for ${firstSettledContact} has recorded settlement payments.`);
    }
    if (hasSettledSplit && amountChanged) {
        throw new Error(`Cannot change transaction amount while linked split debt for ${firstSettledContact} has recorded settlement payments.`);
    }

    if (typeChanged) {
        throw new Error('Cannot change transaction type on a split or linked-debt transaction.');
    }
    if (amountChanged) {
        throw new Error('Cannot change transaction amount on a split or linked-debt transaction via simple update.');
    }

    if (accountIdChanged && oldSplitDebtItems.length > 0) {
        const newAccountId = updates.accountId;
        const newAccountName = resolvedAccountName || updates.account || oldTx.account;
        return {
            syncAccountOnly: true,
            debtUpdates: oldSplitDebtItems.map(item => ({
                debtRecordId: item.id,
                accountId: newAccountId,
                accountName: newAccountName
            }))
        };
    }

    return { syncAccountOnly: false, debtUpdates: [] };
}

/**
 * @purpose Computes updated debt record settled amount, remaining amount, and status after reverting a settlement payment.
 * @invariant Status transitions to 'pending' if amountSettled <= 0.005, otherwise 'partial'.
 */
export function calculateSettlementReversal(
    debt: { amount: number; amountSettled: number; remainingAmount?: number },
    paymentAmount: number
): { newAmountSettled: number; newRemainingAmount: number; newStatus: 'pending' | 'partial' | 'settled' } {
    const currentSettled = debt.amountSettled || 0;
    const currentRemaining = debt.remainingAmount ?? (debt.amount - currentSettled);

    const newAmountSettled = Math.max(0, Math.round((currentSettled - paymentAmount) * 100) / 100);
    const newRemainingAmount = Math.min(debt.amount, Math.round((currentRemaining + paymentAmount) * 100) / 100);
    const newStatus = newAmountSettled <= 0.005 ? 'pending' : 'partial';

    return { newAmountSettled, newRemainingAmount, newStatus };
}

/**
 * @purpose Computes updated debt record settled amount, remaining amount, status, and headroom validity when editing a settlement payment.
 * @invariant Rejects non-positive amounts and amounts exceeding (remainingAmount + oldPaymentAmount) + 0.001.
 */
export function calculateDebtSettlementEdit(
    debt: { amount: number; amountSettled: number; remainingAmount?: number },
    oldPaymentAmount: number,
    newPaymentAmount: number
): {
    newAmountSettled: number;
    newRemainingAmount: number;
    newStatus: 'pending' | 'partial' | 'settled';
    maxAllowablePayment: number;
    isValid: boolean;
    error?: string;
} {
    const currentSettled = debt.amountSettled || 0;
    const currentRemaining = debt.remainingAmount ?? Math.max(0, debt.amount - currentSettled);
    const maxAllowablePayment = Math.round((currentRemaining + oldPaymentAmount) * 100) / 100;

    if (newPaymentAmount <= 0) {
        return {
            newAmountSettled: currentSettled,
            newRemainingAmount: currentRemaining,
            newStatus: currentRemaining <= 0.005 ? 'settled' : currentSettled <= 0.005 ? 'pending' : 'partial',
            maxAllowablePayment,
            isValid: false,
            error: 'Payment amount must be greater than ₱0.'
        };
    }

    if (newPaymentAmount > maxAllowablePayment + SETTLED_AMOUNT_EPSILON) {
        return {
            newAmountSettled: currentSettled,
            newRemainingAmount: currentRemaining,
            newStatus: currentRemaining <= 0.005 ? 'settled' : currentSettled <= 0.005 ? 'pending' : 'partial',
            maxAllowablePayment,
            isValid: false,
            error: `Payment amount (₱${newPaymentAmount.toFixed(2)}) cannot exceed remaining debt headroom (₱${maxAllowablePayment.toFixed(2)}).`
        };
    }

    const diff = Math.round((newPaymentAmount - oldPaymentAmount) * 100) / 100;
    const newAmountSettled = Math.max(0, Math.min(debt.amount, Math.round((currentSettled + diff) * 100) / 100));
    const newRemainingAmount = Math.max(0, Math.min(debt.amount, Math.round((debt.amount - newAmountSettled) * 100) / 100));
    const newStatus = newRemainingAmount <= 0.005
        ? 'settled'
        : newAmountSettled <= 0.005
            ? 'pending'
            : 'partial';

    return {
        newAmountSettled,
        newRemainingAmount,
        newStatus,
        maxAllowablePayment,
        isValid: true
    };
}

/**
 * @purpose Builds a concise <=255-char Transaction Details string for a synced transfer fee expense leg.
 */
function buildTransferFeeDetails(
    parent: Pick<TransactionLike, 'account' | 'toAccount' | 'transactionDetails' | 'categorySplits'>
): string {
    const trimmedDetails = typeof parent.transactionDetails === 'string' ? parent.transactionDetails.trim() : '';
    if (trimmedDetails) {
        const suffix = ' (Transfer Fee)';
        if (trimmedDetails.length + suffix.length <= 255) {
            return `${trimmedDetails}${suffix}`;
        }
        return `${trimmedDetails.slice(0, Math.max(0, 255 - suffix.length)).trimEnd()}${suffix}`;
    }
    const fromName = (parent.account || '').trim() || 'Account';
    const splitDestinations = (parent.categorySplits || []).filter(s => Boolean(s.toAccountId || s.toAccount));
    if (splitDestinations.length > 0) {
        return `Transfer Fee (${fromName} → ${splitDestinations.length} accounts)`.slice(0, 255);
    }
    const destName = (parent.toAccount || '').trim() || 'Destination';
    return `Transfer Fee (${fromName} → ${destName})`.slice(0, 255);
}

/**
 * @purpose Plans parent-driven reconciliation for a linked transfer fee sibling during handleUpdateTransaction.
 * @invariant Emits 'noop' | 'update_fee' | 'delete_fee' | 'clear_stale_fk' without double-refunding missing siblings.
 */
export function planTransferFeeUpdateForParent(params: {
    oldTx: TransactionLike;
    newType: 'income' | 'expense' | 'transfer';
    mergedParentTx: TransactionLike;
    existingFeeTx: TransactionLike | null;
}): {
    action: 'noop' | 'update_fee' | 'delete_fee' | 'clear_stale_fk';
    feeDocPatch?: Record<string, unknown>;
    clearParentFeeFields: boolean;
    feeToRevert?: TransactionLike;
    feeToApply?: TransactionLike;
} {
    const { oldTx, newType, mergedParentTx, existingFeeTx } = params;
    const hasStaleParentFk = Boolean(
        oldTx.feeTransactionId ||
        (oldTx.feeAmount ?? 0) > 0 ||
        oldTx.feeCategory ||
        oldTx.feeCategoryId
    );

    if (existingFeeTx && newType !== 'transfer') {
        return {
            action: 'delete_fee',
            clearParentFeeFields: true,
            feeToRevert: existingFeeTx
        };
    }

    if (!existingFeeTx && hasStaleParentFk) {
        return {
            action: 'clear_stale_fk',
            clearParentFeeFields: true
        };
    }

    if (!existingFeeTx) {
        return {
            action: 'noop',
            clearParentFeeFields: false
        };
    }

    const preservedDetails = typeof existingFeeTx.transactionDetails === 'string' && existingFeeTx.transactionDetails.trim().length > 0;
    const existingFeeNote = (existingFeeTx.note || '').trim();
    const parentNote = (mergedParentTx.note || '').trim();

    const feeDocPatch: Record<string, unknown> = {
        account: mergedParentTx.account,
        ...(mergedParentTx.accountId ? { accountId: mergedParentTx.accountId } : {}),
        ...(mergedParentTx.date !== undefined ? { date: mergedParentTx.date } : {}),
        ...(!preservedDetails ? { transactionDetails: buildTransferFeeDetails(mergedParentTx) } : {}),
        ...(!existingFeeNote && parentNote ? { note: parentNote } : {})
    };

    const feeToApply: TransactionLike = {
        ...existingFeeTx,
        account: mergedParentTx.account,
        accountId: mergedParentTx.accountId,
        date: mergedParentTx.date
    };

    return {
        action: 'update_fee',
        feeDocPatch,
        clearParentFeeFields: false,
        feeToRevert: existingFeeTx,
        feeToApply
    };
}

/**
 * @purpose Plans symmetric atomic deletion across a triggering transfer/fee leg and its existing sibling.
 * @invariant Skips missing siblings (`T2`) to prevent double-refunds and merges deltas into a single Map.
 */
export function planTransferFeeDelete(params: {
    triggeringTxId: string;
    triggeringTx: TransactionLike;
    siblingTxId?: string;
    siblingTx?: TransactionLike | null;
    getAccountType: (accountId: string) => string | undefined;
}): {
    deleteTransactionIds: string[];
    accountDeltas: Map<string, number>;
} {
    const { triggeringTxId, triggeringTx, siblingTxId, siblingTx, getAccountType } = params;
    const deleteIds = new Set<string>([triggeringTxId]);
    const legMaps: Array<Map<string, number>> = [
        getTransactionAccountDeltas(triggeringTx, getAccountType, true)
    ];

    if (siblingTx && siblingTxId && siblingTxId !== triggeringTxId) {
        deleteIds.add(siblingTxId);
        legMaps.push(getTransactionAccountDeltas(siblingTx, getAccountType, true));
    }

    return {
        deleteTransactionIds: Array.from(deleteIds),
        accountDeltas: mergeAccountDeltas(...legMaps)
    };
}

/**
 * @purpose Reverses the member escrow balance impact of a deposit, bill_drawdown, or refund entry.
 * @primitive EscrowReversal (Domain: EXP)
 * @invariant Rejects deposit reversal if member escrowBalance - amount < -0.005 (consumed deposit).
 */
export function reverseEscrowLedgerEffect(
    members: EscrowMemberLike[],
    entry: EscrowEntryLike
): {
    updatedMembers: EscrowMemberLike[];
    newPoolTotalEscrow: number;
} {
    const updatedMembers = members.map(m => ({ ...m }));

    if (entry.type === 'deposit') {
        const member = updatedMembers.find(m => m.contactId === entry.contactId);
        if (!member) {
            throw new Error('Member not found in pool.');
        }

        if (member.escrowBalance - entry.amount < -PRINCIPAL_DIFF_EPSILON) {
            throw new Error(
                `Cannot reverse deposit: member's remaining escrow balance (₱${member.escrowBalance.toFixed(2)}) is less than deposit amount (₱${entry.amount.toFixed(2)}). Escrow was already consumed by bill payments.`
            );
        }

        member.escrowBalance = Math.max(0, roundCentavos(member.escrowBalance - entry.amount));
    } else if (entry.type === 'refund') {
        const member = updatedMembers.find(m => m.contactId === entry.contactId);
        if (!member) {
            throw new Error('Member not found in pool.');
        }
        member.escrowBalance = roundCentavos(member.escrowBalance + entry.amount);
    } else if (entry.type === 'bill_drawdown') {
        for (const dd of entry.memberDrawdowns || []) {
            const member = updatedMembers.find(m => m.contactId === dd.contactId);
            if (member && dd.escrowDrawn > 0) {
                member.escrowBalance = roundCentavos(member.escrowBalance + dd.escrowDrawn);
            }
        }
    }

    const newPoolTotalEscrow = roundCentavos(
        updatedMembers.reduce((sum, m) => sum + (m.escrowBalance || 0), 0)
    );

    return {
        updatedMembers,
        newPoolTotalEscrow
    };
}

/**
 * @purpose Plans an atomic reversal and deletion for an InvestmentLog, enforcing consumed-units bounds
 *          and per-leg stale-tab double-refund defenses.
 * @primitive InvestmentLogDeletePlan (Domain: EXP)
 * @invariant Throws if reversing quantityDelta drives holding.quantity below -1e-9; gates bank refunds on leg existence.
 */
export function planInvestmentLogDelete(
    oldLog: InvestmentLogLike,
    currentHolding: { totalInvested?: number; currentValue?: number; quantity?: number } | null,
    options: {
        accountType?: string;
        principalTxExists?: boolean;
        feeTxExists?: boolean;
        isLatestValueAffectingLog?: boolean;
    } = {}
): {
    linkageState: 'bidirectionally_linked' | 'holding_only';
    holdingUpdate: {
        hasChanges: boolean;
        totalInvested?: number;
        currentValue?: number;
        quantity?: number;
    };
    accountDelta?: { accountId: string; accountName?: string; delta: number };
    deleteTransactionIds: string[];
} {
    const linkageState =
        oldLog.sourceAccountId && oldLog.transactionId
            ? 'bidirectionally_linked'
            : 'holding_only';

    if (oldLog.type === 'valuation_update') {
        const canReverseValuation = Boolean(
            currentHolding !== null &&
            options.isLatestValueAffectingLog === true &&
            typeof oldLog.previousCurrentValue === 'number' &&
            Number.isFinite(oldLog.previousCurrentValue) &&
            Math.abs(roundCentavos(currentHolding.currentValue || 0) - roundCentavos(oldLog.amount || 0)) < 0.01
        );

        if (canReverseValuation && currentHolding && typeof oldLog.previousCurrentValue === 'number') {
            return {
                linkageState,
                holdingUpdate: {
                    hasChanges: true,
                    totalInvested: roundCentavos(currentHolding.totalInvested || 0),
                    currentValue: Math.max(0, roundCentavos(oldLog.previousCurrentValue))
                },
                deleteTransactionIds: []
            };
        }

        return {
            linkageState,
            holdingUpdate: { hasChanges: false },
            deleteTransactionIds: []
        };
    }

    const amount = roundCentavos(oldLog.amount || 0);
    const oldEff =
        oldLog.type === 'contribution'
            ? { invested: amount, value: amount }
            : oldLog.type === 'withdrawal'
                ? { invested: 0, value: roundCentavos(-amount) }
                : { invested: 0, value: oldLog.reinvestIntoValue ? amount : 0 };

    let holdingUpdate: {
        hasChanges: boolean;
        totalInvested?: number;
        currentValue?: number;
        quantity?: number;
    } = { hasChanges: false };

    if (currentHolding !== null) {
        const nextTotalInvested = Math.max(0, roundCentavos((currentHolding.totalInvested || 0) - oldEff.invested));
        const nextCurrentValue = Math.max(0, roundCentavos((currentHolding.currentValue || 0) - oldEff.value));

        let nextQuantity: number | undefined;
        if (oldLog.quantityDelta && oldLog.quantityDelta !== 0 && currentHolding.quantity !== undefined && currentHolding.quantity !== null) {
            const projectedQty = roundQuantity8(currentHolding.quantity - oldLog.quantityDelta);
            if (projectedQty < -1e-9) {
                throw new Error(
                    `Cannot delete this event: reversing ${formatQuantity8(Math.abs(oldLog.quantityDelta))} units would reduce holding quantity below 0 (current: ${formatQuantity8(currentHolding.quantity)}). Delete newer withdrawals or adjust holding units first.`
                );
            }
            nextQuantity = projectedQty < 0 ? 0 : projectedQty;
        }

        const hasChanges = oldEff.invested !== 0 || oldEff.value !== 0 || nextQuantity !== undefined;
        holdingUpdate = hasChanges
            ? {
                hasChanges: true,
                totalInvested: nextTotalInvested,
                currentValue: nextCurrentValue,
                ...(nextQuantity !== undefined ? { quantity: nextQuantity } : {})
            }
            : { hasChanges: false };
    }

    if (linkageState !== 'bidirectionally_linked') {
        return {
            linkageState,
            holdingUpdate,
            deleteTransactionIds: []
        };
    }

    const oldPrincipalType: 'income' | 'expense' = oldLog.type === 'contribution' ? 'expense' : 'income';
    const revPrincipal = options.principalTxExists !== false
        ? -calculateAccountBalanceDelta(options.accountType, oldPrincipalType, amount, false)
        : 0;
    const revFee =
        oldLog.feeTransactionId && (oldLog.fee || 0) > 0 && options.feeTxExists !== false
            ? -calculateAccountBalanceDelta(options.accountType, 'expense', roundCentavos(oldLog.fee!), false)
            : 0;
    const totalRev = roundCentavos(revPrincipal + revFee);

    const accountDelta =
        totalRev !== 0 && oldLog.sourceAccountId
            ? {
                accountId: oldLog.sourceAccountId,
                ...(oldLog.sourceAccountName ? { accountName: oldLog.sourceAccountName } : {}),
                delta: totalRev
            }
            : undefined;

    const deleteTransactionIds: string[] = [];
    if (oldLog.transactionId && options.principalTxExists !== false) {
        deleteTransactionIds.push(oldLog.transactionId);
    }
    if (oldLog.feeTransactionId && options.feeTxExists !== false) {
        deleteTransactionIds.push(oldLog.feeTransactionId);
    }

    return {
        linkageState,
        holdingUpdate,
        ...(accountDelta ? { accountDelta } : {}),
        deleteTransactionIds
    };
}

/**
 * @purpose Guards MCP simple transaction updates against mutating structural financial fields (`type`, `accountId`, `amount`)
 *          on contact-funded expenses ("Paid by Someone", AGE-65 / #82), while permitting metadata, category, and date edits.
 *
 * @primitive ContactFundedExpenseGuard (Domain: EXP)
 * @invariant 1. Allows metadata (`merchant`, `note`, `transactionDetails`), `category`, and `date` updates.
 * @invariant 2. Rejects `type`, `accountId`, and `amount` mutations because full Account <-> Contact flips and payable debt
 *               reconciliation must be executed in the Main App.
 * @sideEffects Throws descriptive Error on prohibited field mutations; otherwise pure.
 */
export function assertSafeContactFundedExpenseUpdate(
    oldTx: TransactionLike,
    linkedDebt: DebtRecordLike | null | undefined,
    updates: TransactionUpdatePayloadLike
): void {
    const isContactFunded = (oldTx.type === 'expense' && Boolean(oldTx.paidByContactId)) ||
        Boolean(linkedDebt?.isExpensePaidByContact === true);
    if (!isContactFunded) {
        return;
    }

    if (updates.type !== undefined && updates.type !== oldTx.type) {
        throw new Error(
            'Cannot change the transaction type of a contact-funded ("Paid by Someone") expense via simple update. Edit it in the Main App instead.'
        );
    }
    if (updates.accountId !== undefined && updates.accountId !== oldTx.accountId) {
        throw new Error(
            'Cannot change the funding account of a contact-funded ("Paid by Someone") expense via simple update. Flip between Contact and Account in the Main App instead.'
        );
    }
    if (updates.amount !== undefined && Math.abs(updates.amount - oldTx.amount) > PRINCIPAL_DIFF_EPSILON) {
        throw new Error(
            'Cannot change the amount of a contact-funded ("Paid by Someone") expense via simple update because it must stay synchronized with its linked Accounts Payable record. Edit it in the Main App instead.'
        );
    }
}
