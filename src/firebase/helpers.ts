/**
 * @purpose Cloud Firestore Helper Functions and Institutional GAAP Balance Math Engine.
 *          Provides recursive payload sanitization (stripping undefined values while preserving FieldValues),
 *          double-entry account delta calculations, and referential integrity guards for debts and contacts.
 *
 * @primitive BalanceDelta (Domain: EXP)
 *
 * @invariant 1. Asset accounts increase with income and decrease with expense; liability accounts invert this behavior.
 * @invariant 2. Firestore data sanitization preserves FieldValue sentinels (serverTimestamp, deleteField) and Date/Timestamp instances.
 * @invariant 3. Contact balance delta math strictly balances Accounts Receivable (+) and Accounts Payable (-).
 *
 * @sideEffects Pure mathematical and sanitization functions; zero mutations to database state.
 *
 * @whyNot Inline math in caller components: Centralizing financial arithmetic guarantees consistent balance updates across transactions, debts, and payments.
 */

import { Timestamp, FieldValue } from 'firebase/firestore';
import type { DebtType, DebtStatus } from '../types/accounting';

/**
 * @purpose Recursively strips undefined values from objects/arrays prior to Firestore writes while preserving FieldValue sentinels and Dates.
 *
 * @primitive FirestorePayload (Domain: EXP)
 *
 * @invariant Preserves FieldValue, Timestamp, Date, and null instances; removes undefined keys.
 *
 * @sideEffects Pure in-memory object clone; zero side effects.
 *
 * @param obj Raw payload to sanitize.
 * @returns Cleaned payload suitable for Firestore serialization.
 */
export function cleanFirestoreData<T>(obj: T): T {
    if (obj === null || obj === undefined) {
        return obj;
    }
    if (obj instanceof FieldValue) {
        return obj;
    }
    if (Array.isArray(obj)) {
        return obj
            .filter((item) => item !== undefined)
            .map((item) => cleanFirestoreData(item)) as unknown as T;
    }
    if (typeof obj === 'object' && !(obj instanceof Timestamp) && !(obj instanceof Date)) {
        const cleaned: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(obj)) {
            if (value !== undefined) {
                cleaned[key] = cleanFirestoreData(value);
            }
        }
        return cleaned as T;
    }
    return obj;
}

/**
 * @purpose Calculates balance delta for asset or liability accounts according to institutional GAAP double-entry rules.
 *
 * @primitive Account (Domain: EXP)
 *
 * @invariant 1. Asset accounts: Income increases balance (+amount), Expense decreases balance (-amount).
 * @invariant 2. Liability accounts: Income/payment decreases balance (-amount), Expense increases balance (+amount).
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param accountType Account classification ('bank' | 'wallet' | 'cash' | 'credit').
 * @param transactionType Transaction direction ('income' | 'expense' | 'transfer').
 * @param amount Non-negative transaction amount.
 * @param isDestination Boolean flag indicating if account is receiving leg of transfer.
 * @returns Signed balance adjustment delta.
 */
export function calculateAccountBalanceDelta(
    accountType: 'bank' | 'wallet' | 'cash' | 'credit' | undefined,
    transactionType: 'income' | 'expense' | 'transfer',
    amount: number,
    isDestination: boolean = false
): number {
    const isCreditCard = accountType === 'credit';

    if (transactionType === 'transfer') {
        if (isDestination) {
            // Money arriving at destination:
            // Paying down credit card decreases debt (-amount)
            // Receiving cash into bank/wallet increases asset (+amount)
            return isCreditCard ? -amount : amount;
        } else {
            // Money leaving source:
            // Leaving bank/wallet decreases asset (-amount)
            // Taking cash advance from credit card increases debt (+amount)
            return isCreditCard ? amount : -amount;
        }
    }

    if (transactionType === 'income') {
        // Income or refund: decreases card debt (-amount) or increases asset (+amount)
        return isCreditCard ? -amount : amount;
    }

    if (transactionType === 'expense') {
        // Expense: decreases asset (-amount) or increases credit card debt (+amount)
        return isCreditCard ? amount : -amount;
    }

    return 0;
}

/**
 * @purpose Calculates account balance adjustment for debt creation or debt settlement events.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Lending (receivable creation) and debt payment (payable settlement) are asset outflows (-delta).
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param accountType Account classification.
 * @param debtType Obligation direction ('receivable' | 'payable').
 * @param amount Monetary amount.
 * @param isSettlement Boolean flag indicating settlement payment versus creation.
 * @returns Signed balance adjustment delta.
 */
export function calculateDebtBalanceDelta(
    accountType: 'bank' | 'wallet' | 'cash' | 'credit' | undefined,
    debtType: 'receivable' | 'payable',
    amount: number,
    isSettlement: boolean = false
): number {
    const isOutflow = isSettlement ? debtType === 'payable' : debtType === 'receivable';
    return calculateAccountBalanceDelta(accountType, isOutflow ? 'expense' : 'income', amount, false);
}

/**
 * @purpose Computes updated debt record settled amount, remaining amount, and status after reverting a settlement payment.
 *
 * @primitive DebtPayment (Domain: EXP)
 *
 * @invariant Status transitions to 'pending' if amountSettled reaches 0, otherwise 'partial'.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param debt Target debt record with current amounts.
 * @param paymentAmount Amount of payment being reverted.
 * @returns New settled amount, remaining amount, and status.
 */
export function calculateSettlementReversal(
    debt: { amount: number; amountSettled: number; remainingAmount?: number },
    paymentAmount: number
): { newAmountSettled: number; newRemainingAmount: number; newStatus: DebtStatus } {
    const currentSettled = debt.amountSettled || 0;
    const currentRemaining = debt.remainingAmount ?? (debt.amount - currentSettled);

    const newAmountSettled = Math.max(0, Math.round((currentSettled - paymentAmount) * 100) / 100);
    const newRemainingAmount = Math.min(debt.amount, Math.round((currentRemaining + paymentAmount) * 100) / 100);
    const newStatus: DebtStatus = newAmountSettled <= 0.005 ? 'pending' : 'partial';

    return { newAmountSettled, newRemainingAmount, newStatus };
}

/**
 * @purpose Computes updated contact currentBalance when a debt settlement payment is reverted.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant Reverting receivable payment increases balance (+payment); reverting payable payment decreases balance (-payment).
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param currentBalance Existing contact balance.
 * @param debtType Obligation direction.
 * @param paymentAmount Payment amount being undone.
 * @returns Updated contact balance.
 */
export function calculateContactBalanceAfterPaymentReversal(
    currentBalance: number,
    debtType: DebtType,
    paymentAmount: number
): number {
    const delta = debtType === 'receivable' ? paymentAmount : -paymentAmount;
    return Math.round((currentBalance + delta) * 100) / 100;
}

/**
 * @purpose Computes contact balance delta when an unsettled debt principal amount is edited.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant Balance adjusts by difference (newAmount - oldAmount) signed by debt direction.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param currentBalance Current contact balance.
 * @param debtType Debt direction.
 * @param oldAmount Previous principal amount.
 * @param newAmount Updated principal amount.
 * @returns Recalculated contact balance.
 */
export function calculateContactBalanceAfterDebtEdit(
    currentBalance: number,
    debtType: DebtType,
    oldAmount: number,
    newAmount: number
): number {
    const diff = newAmount - oldAmount;
    const delta = debtType === 'receivable' ? diff : -diff;
    return Math.round((currentBalance + delta) * 100) / 100;
}

/**
 * @purpose Validates whether a contact can be safely deleted without violating referential or financial integrity.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant Contacts with non-zero balance (|currentBalance| >= 0.01), active debts, or active held subscription escrow cannot be deleted.
 *
 * @sideEffects Pure validation; zero mutations.
 *
 * @param contact Contact with current balance.
 * @param activeDebtsCount Number of active debt records linked to contact.
 * @param activePoolEscrowBalance Sum of non-zero escrow held by contact across subscription pools.
 * @returns Object with canDelete boolean and rejection reason.
 */
export function canDeleteContactSafely(
    contact: { currentBalance: number },
    activeDebtsCount: number,
    activePoolEscrowBalance: number = 0
): { canDelete: boolean; reason?: string } {
    if (Math.abs(contact.currentBalance) >= 0.01) {
        return {
            canDelete: false,
            reason: `Cannot delete contact with an outstanding balance of ₱${Math.abs(contact.currentBalance).toFixed(2)}. Please settle all debts first.`
        };
    }
    if (activeDebtsCount > 0) {
        return {
            canDelete: false,
            reason: `Cannot delete contact with ${activeDebtsCount} active debt record(s). Settle or delete all records first.`
        };
    }
    if (Math.abs(activePoolEscrowBalance) >= 0.01) {
        return {
            canDelete: false,
            reason: `Cannot delete contact with ₱${Math.abs(activePoolEscrowBalance).toFixed(2)} in held subscription escrow. Please refund or draw down their pool balance first.`
        };
    }
    return { canDelete: true };
}

/**
 * @purpose Merges standard preset contact categories with custom categories defined across existing contacts.
 *
 * @param presetCategories Array of predefined category names.
 * @param existingContacts List of contacts to inspect for custom categories.
 * @returns Deduplicated list of contact category options.
 */
export function resolveMergedCategories(
    presetCategories: readonly string[],
    existingContacts: Array<{ category?: string }>
): string[] {
    const custom = existingContacts
        .map(c => c.category?.trim())
        .filter((cat): cat is string => Boolean(cat && !presetCategories.includes(cat)));
    return Array.from(new Set([...presetCategories, ...custom]));
}

/**
 * @purpose Computes updated balances for two contacts when a debt record is reassigned to a different contact.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant Remaining debt obligation is deducted from old contact and credited to new contact.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param oldContactBalance Current balance of source contact.
 * @param newContactBalance Current balance of destination contact.
 * @param debtType Direction of debt obligation.
 * @param remainingAmount Remaining unsettled balance being transferred.
 * @returns Updated balances for both contacts.
 */
export function calculateContactBalanceTransfer(
    oldContactBalance: number,
    newContactBalance: number,
    debtType: DebtType,
    remainingAmount: number
): { updatedOldContactBalance: number; updatedNewContactBalance: number } {
    const delta = debtType === 'receivable' ? remainingAmount : -remainingAmount;
    return {
        updatedOldContactBalance: Math.round((oldContactBalance - delta) * 100) / 100,
        updatedNewContactBalance: Math.round((newContactBalance + delta) * 100) / 100
    };
}

/**
 * @purpose Determines whether a transaction is a debt settlement repayment row,
 *          including pre-corrupted rows where category was overwritten to 'Debt / Receivable'.
 *
 * @primitive TransactionPredicate (Domain: EXP)
 *
 * @invariant Returns true if category is 'Debt Repayment' OR debtPaymentId is populated.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param tx Partial transaction object or null/undefined.
 * @returns Boolean indicating if transaction is a debt repayment.
 */
export function isDebtRepaymentTransaction(
    tx: { category?: string; debtPaymentId?: string } | null | undefined
): boolean {
    if (!tx) return false;
    return tx.category === 'Debt Repayment' || Boolean(tx.debtPaymentId);
}

/**
 * @purpose Computes updated debt record settled amount, remaining amount, status,
 *          and validates headroom when an existing debt settlement payment amount is edited.
 *
 * @primitive DebtPayment (Domain: EXP)
 *
 * @invariant New payment amount cannot exceed maxAllowablePayment (remainingAmount + oldPaymentAmount);
 *            status transitions to 'settled' if remaining <= 0.005, 'pending' if settled <= 0.005, otherwise 'partial'.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param debt Target debt record with current amounts.
 * @param oldPaymentAmount Amount of the payment being replaced.
 * @param newPaymentAmount Proposed updated payment amount.
 * @returns Updated settled amount, remaining amount, status, and maximum allowable payment limit.
 */
export function calculateDebtSettlementEdit(
    debt: { amount: number; amountSettled: number; remainingAmount?: number },
    oldPaymentAmount: number,
    newPaymentAmount: number
): {
    newAmountSettled: number;
    newRemainingAmount: number;
    newStatus: DebtStatus;
    maxAllowablePayment: number;
    isValid: boolean;
    error?: string;
} {
    const currentSettled = debt.amountSettled || 0;
    const currentRemaining = debt.remainingAmount ?? Math.max(0, debt.amount - currentSettled);

    // Maximum the user could pay is what's left unpaid PLUS what this payment was already covering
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

    if (newPaymentAmount > maxAllowablePayment + 0.001) {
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
    const newStatus: DebtStatus = newRemainingAmount <= 0.005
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
 * @purpose Computes updated contact currentBalance when an existing debt settlement payment amount is edited.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant Increasing receivable payment reduces contact balance (-diff);
 *            increasing payable payment increases contact balance (+diff).
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param currentBalance Current contact balance.
 * @param debtType Obligation direction ('receivable' | 'payable').
 * @param oldPaymentAmount Previous payment amount.
 * @param newPaymentAmount Updated payment amount.
 * @returns Recalculated contact balance.
 */
export function calculateContactBalanceAfterPaymentEdit(
    currentBalance: number,
    debtType: DebtType,
    oldPaymentAmount: number,
    newPaymentAmount: number
): number {
    const diff = newPaymentAmount - oldPaymentAmount;
    const delta = debtType === 'receivable' ? -diff : diff;
    return Math.round((currentBalance + delta) * 100) / 100;
}

/**
 * @purpose Parses a Firestore Timestamp, JS Date, ISO string, or numeric epoch into a JS Date, or returns undefined if empty/invalid.
 *
 * @primitive TimestampHydration (Domain: EXP)
 * @sideEffects Pure conversion; zero mutations.
 */
function toOptionalDate(raw: unknown): Date | undefined {
    if (raw === undefined || raw === null) {
        return undefined;
    }
    if (raw instanceof Date) {
        return isNaN(raw.getTime()) ? undefined : raw;
    }
    if (typeof raw === 'object' && typeof (raw as { toDate?: unknown }).toDate === 'function') {
        const converted = (raw as { toDate: () => Date }).toDate();
        return converted instanceof Date && !isNaN(converted.getTime()) ? converted : undefined;
    }
    if (typeof raw === 'string' || typeof raw === 'number') {
        const parsed = new Date(raw);
        return isNaN(parsed.getTime()) ? undefined : parsed;
    }
    return undefined;
}

/**
 * @purpose Hydrates a raw Firestore transaction document payload into a typed Transaction object,
 *          converting both `date` and `createdAt` Firestore Timestamps/strings into JavaScript Date instances.
 *
 * @primitive Transaction (Domain: EXP)
 * @invariant Never drops `createdAt`; safely handles Firestore Timestamp (.toDate()), Date, ISO string, or undefined.
 * @sideEffects Pure transformation; zero mutations.
 *
 * @param id Firestore document ID.
 * @param data Raw document data payload.
 * @returns Hydrated object with `id`, `date: Date`, and `createdAt?: Date`.
 */
export function hydrateTransactionData<T extends Record<string, unknown>>(
    id: string,
    data: T
): T & { id: string; date: Date; createdAt?: Date } {
    const hydratedDate = toOptionalDate(data.date) ?? new Date();
    const hydratedCreatedAt = toOptionalDate(data.createdAt);

    return {
        ...data,
        id,
        date: hydratedDate,
        createdAt: hydratedCreatedAt
    };
}

/**
 * @purpose Computes net double-entry balance deltas for all leaf accounts touched by a transaction,
 *          supporting 1-to-1 transfers, 1-to-N split transfers (#28), debt creation, and standard income/expense flows.
 *
 * @primitive BalanceDelta (Domain: EXP)
 * @invariant For 1-to-N transfer splits, source account is adjusted by total tx.amount (isDestination=false)
 *            and each split destination account is adjusted by split.amount (isDestination=true).
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param tx Transaction entity (or partial transaction with type, amount, accountId, toAccountId, categorySplits).
 * @param getAccountType Lookup callback returning the AccountType ('bank' | 'wallet' | 'cash' | 'credit') for an accountId.
 * @param invert When true, negates all computed deltas to roll back a previous transaction state.
 * @returns Map of accountId -> signed rounded balance delta (non-zero entries only).
 */
export function getTransactionAccountDeltas(
    tx: {
        type: 'income' | 'expense' | 'transfer';
        amount: number;
        accountId?: string;
        toAccountId?: string;
        categorySplits?: Array<{ toAccountId?: string; amount: number }>;
    },
    getAccountType: (accountId: string) => 'bank' | 'wallet' | 'cash' | 'credit' | undefined,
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
            (split) => Boolean(split.toAccountId) && typeof split.amount === 'number' && Number.isFinite(split.amount) && split.amount > 0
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
        const rounded = Math.round(delta * 100) / 100;
        if (rounded !== 0) {
            result.set(accId, rounded);
        }
    }

    return result;
}

