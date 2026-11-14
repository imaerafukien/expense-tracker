import { Timestamp, FieldValue } from 'firebase/firestore';
import type { DebtType, DebtStatus } from '../types/accounting';

/**
 * Strips undefined values from an object or array before writing to Cloud Firestore.
 * Cloud Firestore throws an error if an object contains undefined fields.
 * Preserves FieldValue sentinels (e.g. deleteField(), serverTimestamp()).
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
 * Calculates the balance delta for an account based on GAAP accounting rules.
 * 
 * Asset accounts (bank, cash, wallet):
 * - Incomes increase asset (+amount)
 * - Expenses decrease asset (-amount)
 * 
 * Liability accounts (credit cards):
 * - Incomes/payments decrease liability (-amount)
 * - Expenses increase liability (+amount)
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
 * Calculates the balance delta for an account handling debt creation or settlement.
 *
 * Rules:
 * - Debt Creation:
 *   - 'receivable' (lending money): Outflow from account -> Expense delta (-asset / +credit debt)
 *   - 'payable' (borrowing money): Inflow to account -> Income delta (+asset / -credit debt)
 * - Debt Settlement:
 *   - 'receivable' settlement (collecting payment): Inflow to account -> Income delta (+asset / -credit debt)
 *   - 'payable' settlement (paying off debt): Outflow from account -> Expense delta (-asset / +credit debt)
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
 * Computes debt record amountSettled, remainingAmount, and status after reverting a payment.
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
 * Computes contact currentBalance delta when a payment is reverted.
 * - For receivable: repayment originally decreased currentBalance (-payment). Reversion restores it (+payment).
 * - For payable: repayment originally increased currentBalance (+payment). Reversion restores it (-payment).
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
 * Computes contact balance delta when an unsettled debt principal amount is edited.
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
 * Validates whether a contact can be safely deleted.
 */
export function canDeleteContactSafely(
    contact: { currentBalance: number },
    activeDebtsCount: number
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
    return { canDelete: true };
}

/**
 * Merges preset categories with distinct custom categories defined on contacts.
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
 * Computes contact balance transfers when a debt record contact is changed.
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
