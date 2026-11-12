import { Timestamp, FieldValue } from 'firebase/firestore';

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

