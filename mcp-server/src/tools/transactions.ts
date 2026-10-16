import { z } from 'zod';
import { adminDb } from '../firebase.js';
import { Timestamp, FieldValue } from 'firebase-admin/firestore';
import { roundCentavos } from './contacts.js';

// -----------------------------------------------------------------------------
// 1. ZOD VALIDATION SCHEMAS
// -----------------------------------------------------------------------------

export const UpdateTransactionSchema = z.object({
    transactionId: z.string().min(1).describe("The unique ID of the transaction to update."),
    amount: z.number().refine(val => val > 0, { message: "Updated transaction amount must be strictly greater than 0." }).optional().describe("Updated transaction amount in PHP (must be strictly greater than 0)."),
    type: z.enum(['income', 'expense', 'transfer']).optional().describe("Updated transaction type ('income', 'expense', or 'transfer')."),
    accountId: z.string().optional().describe("Updated source account ID or name."),
    toAccountId: z.string().optional().describe("Updated destination account ID or name (for transfers)."),
    categoryId: z.string().optional().describe("Updated category ID."),
    category: z.string().optional().describe("Updated category name."),
    merchant: z.string().optional().describe("Updated merchant or store name."),
    date: z.string().optional().describe("Updated date in ISO format (YYYY-MM-DD)."),
    notes: z.string().optional().describe("Updated notes or description."),
    confirmed: z.boolean().optional().describe("Set to true if user has confirmed a high-value update.")
});

export type UpdateTransactionInput = z.infer<typeof UpdateTransactionSchema>;

export const DeleteTransactionSchema = z.object({
    transactionId: z.string().min(1).describe("The unique ID of the transaction to delete."),
    confirmed: z.boolean().optional().describe("Set to true if user has explicitly confirmed deletion.")
});

export type DeleteTransactionInput = z.infer<typeof DeleteTransactionSchema>;

export const RecordDebtPaymentSchema = z.object({
    debtId: z.string().min(1).describe("The unique ID of the debt record being paid."),
    amount: z.number().refine(val => val > 0, { message: "Payment amount in PHP must be strictly greater than 0." }).describe("Payment amount in PHP"),
    accountId: z.string().min(1).describe("Account used to pay or receive payment"),
    paymentDate: z.string().optional().describe("Payment date in ISO format (YYYY-MM-DD). Defaults to today."),
    notes: z.string().optional().describe("Optional notes for this repayment."),
    confirmed: z.boolean().optional().describe("Set to true if user has confirmed a high-value payment.")
});

export type RecordDebtPaymentInput = z.infer<typeof RecordDebtPaymentSchema>;

// -----------------------------------------------------------------------------
// 2. ACCOUNT BALANCE CALCULATION (GAAP / ASSET VS LIABILITY)
// -----------------------------------------------------------------------------

/**
 * Calculates the balance delta for an account based on GAAP rules.
 *
 * Asset accounts (bank, cash, wallet):
 * - Income/inflow increases balance (+amount)
 * - Expense/outflow decreases balance (-amount)
 *
 * Liability accounts (credit cards):
 * - Expense/charge increases debt liability (+amount)
 * - Payment/refund decreases debt liability (-amount)
 */
export function calculateAccountBalanceDelta(
    accountType: string | undefined,
    transactionType: 'income' | 'expense' | 'transfer',
    amount: number,
    isDestination: boolean = false
): number {
    const isCreditCard = accountType === 'credit';

    if (transactionType === 'transfer') {
        if (isDestination) {
            return isCreditCard ? -amount : amount;
        } else {
            return isCreditCard ? amount : -amount;
        }
    }

    if (transactionType === 'income') {
        return isCreditCard ? -amount : amount;
    }

    if (transactionType === 'expense') {
        return isCreditCard ? amount : -amount;
    }

    return 0;
}

// -----------------------------------------------------------------------------
// 3. TESTING DEPENDENCY INJECTION
// -----------------------------------------------------------------------------

// Module-level DB reference supporting dependency injection in tests
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let firestoreDb: any = adminDb;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function setFirestoreDbForTesting(customDb: any): void {
    firestoreDb = customDb;
}

export function resetFirestoreDbForTesting(): void {
    firestoreDb = adminDb;
}

interface AccountDoc {
    id: string;
    name?: string;
    fullName?: string;
    type?: string;
    balance?: number;
    parentAccountId?: string;
}

interface RawDoc {
    id: string;
    data: () => Record<string, unknown>;
}

interface TransactionExecutor {
    get: (ref: unknown) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
    set: (ref: unknown, data: unknown) => void;
    update: (ref: unknown, partial: Record<string, unknown>) => void;
    delete: (ref: unknown) => void;
}

// -----------------------------------------------------------------------------
// 4. TOOL HANDLERS
// -----------------------------------------------------------------------------

export async function handleUpdateTransaction(userId: string, args: UpdateTransactionInput) {
    if (args.amount !== undefined && (!Number.isFinite(args.amount) || args.amount <= 0)) {
        throw new Error('Transaction amount must be a positive number greater than 0.');
    }

    return await firestoreDb.runTransaction(async (txn: TransactionExecutor) => {
        const txRef = firestoreDb.collection('users').doc(userId).collection('transactions').doc(args.transactionId);
        const txSnap = await txn.get(txRef);
        if (!txSnap.exists) {
            throw new Error(`Transaction ${args.transactionId} not found`);
        }

        const oldTx = txSnap.data() || {};
        const previousData = { ...oldTx };

        // 1. Determine new/merged values
        const newType: 'income' | 'expense' | 'transfer' = args.type ?? (oldTx.type as 'income' | 'expense' | 'transfer') ?? 'expense';
        const newAmount = args.amount !== undefined ? roundCentavos(args.amount) : roundCentavos(Number(oldTx.amount || 0));

        // Fetch all user accounts to inspect types and resolve IDs/names
        const accountsRef = firestoreDb.collection('users').doc(userId).collection('accounts');
        const accountsSnap = await txn.get(accountsRef);
        const accountsMap = new Map<string, AccountDoc>();
        (accountsSnap as unknown as { docs: RawDoc[] }).docs.forEach((d: RawDoc) => {
            accountsMap.set(d.id, { id: d.id, ...d.data() });
        });

        // Helper to resolve an account query (by ID or fullName/name)
        const findAccount = (queryOrId?: string) => {
            if (!queryOrId) return undefined;
            if (accountsMap.has(queryOrId)) return accountsMap.get(queryOrId);
            const qLower = queryOrId.trim().toLowerCase();
            for (const acc of accountsMap.values()) {
                if (acc.name?.toLowerCase() === qLower || acc.fullName?.toLowerCase() === qLower) {
                    return acc;
                }
            }
            return undefined;
        };

        const oldSourceAcc = findAccount(oldTx.accountId as string) || findAccount(oldTx.account as string);
        const oldDestAcc = (oldTx.toAccountId || oldTx.toAccount) ? (findAccount(oldTx.toAccountId as string) || findAccount(oldTx.toAccount as string)) : undefined;

        const newSourceAcc = args.accountId ? findAccount(args.accountId) : oldSourceAcc;
        if (args.accountId && !newSourceAcc) {
            throw new Error(`Account '${args.accountId}' not found.`);
        }

        const newDestAcc = args.toAccountId ? findAccount(args.toAccountId) : (newType === 'transfer' ? oldDestAcc : undefined);
        if (newType === 'transfer' && args.toAccountId && !newDestAcc) {
            throw new Error(`Destination account '${args.toAccountId}' not found.`);
        }

        const oldSourceAccId = oldSourceAcc?.id || (oldTx.accountId as string);
        const oldDestAccId = oldDestAcc?.id || (oldTx.toAccountId as string);
        const newSourceAccId = newSourceAcc?.id || oldSourceAccId;
        const newDestAccId = newDestAcc?.id || oldDestAccId;

        if (newType === 'transfer' && newSourceAccId && newDestAccId && newSourceAccId === newDestAccId) {
            throw new Error('Source and destination accounts for a transfer cannot be the same.');
        }

        // 2. Calculate balance deltas for all touched accounts
        const deltas = new Map<string, number>();
        const applyDelta = (accId: string, delta: number) => {
            deltas.set(accId, roundCentavos((deltas.get(accId) || 0) + delta));
        };

        const oldAmount = roundCentavos(Number(oldTx.amount || 0));
        const oldType = (oldTx.type || 'expense') as 'income' | 'expense' | 'transfer';

        // Revert old transaction effect
        if (oldSourceAccId && oldAmount > 0) {
            const oldSourceType = oldSourceAcc?.type;
            const revertDelta = -calculateAccountBalanceDelta(oldSourceType, oldType, oldAmount, false);
            applyDelta(oldSourceAccId, revertDelta);
        }
        if (oldType === 'transfer' && oldDestAccId && oldAmount > 0) {
            const oldDestType = oldDestAcc?.type;
            const revertDestDelta = -calculateAccountBalanceDelta(oldDestType, oldType, oldAmount, true);
            applyDelta(oldDestAccId, revertDestDelta);
        }

        // Apply updated transaction effect
        if (newSourceAccId && newAmount > 0) {
            const newSourceType = newSourceAcc?.type;
            const forwardDelta = calculateAccountBalanceDelta(newSourceType, newType, newAmount, false);
            applyDelta(newSourceAccId, forwardDelta);
        }
        if (newType === 'transfer' && newDestAccId && newAmount > 0) {
            const newDestType = newDestAcc?.type;
            const forwardDestDelta = calculateAccountBalanceDelta(newDestType, newType, newAmount, true);
            applyDelta(newDestAccId, forwardDestDelta);
        }

        // 3. Prepare updated document payload
        const updatedData: Record<string, unknown> = {
            ...oldTx,
            type: newType,
            amount: newAmount,
            updatedAt: Timestamp.now()
        };

        if (newSourceAcc) {
            updatedData.accountId = newSourceAcc.id;
            updatedData.account = newSourceAcc.fullName || newSourceAcc.name || updatedData.account;
        }
        if (newType === 'transfer') {
            if (newDestAcc) {
                updatedData.toAccountId = newDestAcc.id;
                updatedData.toAccount = newDestAcc.fullName || newDestAcc.name || updatedData.toAccount;
            }
        } else {
            // Remove transfer destination fields if updated to income or expense
            delete updatedData.toAccountId;
            delete updatedData.toAccount;
        }

        if (args.categoryId !== undefined) updatedData.categoryId = args.categoryId;
        if (args.category !== undefined) updatedData.category = args.category;
        if (args.merchant !== undefined) updatedData.merchant = args.merchant;
        if (args.notes !== undefined) {
            updatedData.note = args.notes;
            updatedData.notes = args.notes;
        }
        if (args.date !== undefined) {
            const dateStr = args.date.includes('T') ? args.date : `${args.date}T12:00:00`;
            const parsed = new Date(dateStr);
            if (isNaN(parsed.getTime())) {
                throw new Error(`Invalid date format: ${args.date}. Expected YYYY-MM-DD.`);
            }
            updatedData.date = Timestamp.fromDate(parsed);
        }

        // 4. Atomic Writes
        txn.set(txRef, updatedData);

        for (const [accId, delta] of deltas.entries()) {
            if (Math.abs(delta) > 0.0001 && accountsMap.has(accId)) {
                const accDocRef = accountsRef.doc(accId);
                txn.update(accDocRef, {
                    balance: FieldValue.increment(delta),
                    updatedAt: Timestamp.now()
                });
            }
        }

        return {
            success: true,
            transactionId: args.transactionId,
            message: `Successfully updated transaction ${args.transactionId}.`,
            previousData,
            updatedData
        };
    });
}

export async function handleDeleteTransaction(userId: string, args: DeleteTransactionInput) {
    return await firestoreDb.runTransaction(async (txn: TransactionExecutor) => {
        const txRef = firestoreDb.collection('users').doc(userId).collection('transactions').doc(args.transactionId);
        const txSnap = await txn.get(txRef);
        if (!txSnap.exists) {
            throw new Error(`Transaction ${args.transactionId} not found`);
        }

        const data = txSnap.data() || {};
        const accountsRef = firestoreDb.collection('users').doc(userId).collection('accounts');
        const accountsSnap = await txn.get(accountsRef);
        const accountsMap = new Map<string, AccountDoc>();
        (accountsSnap as unknown as { docs: RawDoc[] }).docs.forEach((d: RawDoc) => {
            accountsMap.set(d.id, { id: d.id, ...d.data() });
        });

        const amount = roundCentavos(Number(data.amount || 0));
        const type = (data.type || 'expense') as 'income' | 'expense' | 'transfer';

        const sourceAccId = data.accountId ? String(data.accountId) : undefined;
        const destAccId = data.toAccountId ? String(data.toAccountId) : undefined;

        // Revert source account balance
        if (sourceAccId && amount > 0 && accountsMap.has(sourceAccId)) {
            const accType = accountsMap.get(sourceAccId)?.type;
            const reverseDelta = roundCentavos(-calculateAccountBalanceDelta(accType, type, amount, false));
            if (Math.abs(reverseDelta) > 0.0001) {
                txn.update(accountsRef.doc(sourceAccId), {
                    balance: FieldValue.increment(reverseDelta),
                    updatedAt: Timestamp.now()
                });
            }
        }

        // Revert destination account balance if transfer
        if (type === 'transfer' && destAccId && amount > 0 && accountsMap.has(destAccId)) {
            const destType = accountsMap.get(destAccId)?.type;
            const reverseDestDelta = roundCentavos(-calculateAccountBalanceDelta(destType, type, amount, true));
            if (Math.abs(reverseDestDelta) > 0.0001) {
                txn.update(accountsRef.doc(destAccId), {
                    balance: FieldValue.increment(reverseDestDelta),
                    updatedAt: Timestamp.now()
                });
            }
        }

        txn.delete(txRef);

        return {
            success: true,
            transactionId: args.transactionId,
            message: 'Transaction deleted and balance restored.'
        };
    });
}

export async function handleRecordDebtPayment(userId: string, args: RecordDebtPaymentInput) {
    if (!Number.isFinite(args.amount) || args.amount <= 0) {
        throw new Error('Payment amount must be a positive number greater than 0.');
    }

    const paymentAmount = roundCentavos(args.amount);

    return await firestoreDb.runTransaction(async (txn: TransactionExecutor) => {
        const debtRef = firestoreDb.collection('users').doc(userId).collection('debt_records').doc(args.debtId);
        const debtSnap = await txn.get(debtRef);
        if (!debtSnap.exists) {
            throw new Error(`Debt record ${args.debtId} not found`);
        }

        const debtData = debtSnap.data() || {};
        const contactId = debtData.contactId as string;
        const contactRef = firestoreDb.collection('users').doc(userId).collection('contacts').doc(contactId);
        const contactSnap = await txn.get(contactRef);

        // Fetch accounts
        const accountsRef = firestoreDb.collection('users').doc(userId).collection('accounts');
        const accountsSnap = await txn.get(accountsRef);
        const accountsMap = new Map<string, AccountDoc>();
        (accountsSnap as unknown as { docs: RawDoc[] }).docs.forEach((d: RawDoc) => {
            accountsMap.set(d.id, { id: d.id, ...d.data() });
        });

        // Resolve payment account
        let account = accountsMap.get(args.accountId);
        if (!account) {
            const qLower = args.accountId.trim().toLowerCase();
            for (const acc of accountsMap.values()) {
                if (acc.name?.toLowerCase() === qLower || acc.fullName?.toLowerCase() === qLower) {
                    account = acc;
                    break;
                }
            }
        }
        if (!account) {
            throw new Error(`Account '${args.accountId}' not found.`);
        }

        const accountId = account.id;
        const accountType = account.type;
        const accountName = account.fullName || account.name || 'Account';

        const remainingAmount = roundCentavos(
            debtData.remainingAmount !== undefined
                ? Number(debtData.remainingAmount)
                : Math.max(0, Number(debtData.amount || 0) - Number(debtData.amountSettled || 0))
        );

        if (paymentAmount > remainingAmount + 0.001) {
            throw new Error(`Payment amount (₱${paymentAmount.toFixed(2)}) exceeds remaining debt balance (₱${remainingAmount.toFixed(2)}).`);
        }

        const newRemainingAmount = roundCentavos(Math.max(0, remainingAmount - paymentAmount));
        const newAmountSettled = roundCentavos(Number(debtData.amountSettled || 0) + paymentAmount);
        const status = newRemainingAmount <= 0.01 ? 'settled' : 'partial';

        // Contact balance update:
        // Receivable: contact paid user -> decrement positive balance (-paymentAmount)
        // Payable: user paid contact -> increment negative balance (+paymentAmount)
        let newContactBalance = 0;
        if (contactSnap.exists) {
            const currentContactBalance = Number(contactSnap.data()?.currentBalance || 0);
            const contactDelta = debtData.type === 'receivable' ? -paymentAmount : paymentAmount;
            newContactBalance = roundCentavos(currentContactBalance + contactDelta);
            txn.update(contactRef, {
                currentBalance: newContactBalance,
                updatedAt: Timestamp.now()
            });
        }

        // Account balance update:
        // Receivable -> user received money (income)
        // Payable -> user paid money (expense)
        const txType = debtData.type === 'receivable' ? 'income' : 'expense';
        const accountDelta = roundCentavos(calculateAccountBalanceDelta(accountType, txType, paymentAmount, false));
        txn.update(accountsRef.doc(accountId), {
            balance: FieldValue.increment(accountDelta),
            updatedAt: Timestamp.now()
        });

        // Update debt record doc
        txn.update(debtRef, {
            amountSettled: newAmountSettled,
            remainingAmount: newRemainingAmount,
            status,
            settledAt: status === 'settled' ? Timestamp.now() : null,
            updatedAt: Timestamp.now()
        });

        // Create balancing transaction doc
        const transactionsRef = firestoreDb.collection('users').doc(userId).collection('transactions');
        const txDocRef = transactionsRef.doc();
        let parsedDate = new Date();
        if (args.paymentDate) {
            const dateStr = args.paymentDate.includes('T') ? args.paymentDate : `${args.paymentDate}T12:00:00`;
            const d = new Date(dateStr);
            if (!isNaN(d.getTime())) {
                parsedDate = d;
            }
        }

        const noteText = debtData.type === 'receivable'
            ? `Debt repayment received from ${debtData.contactName || 'Contact'}: ${args.notes || debtData.notes || 'Settled debt'}`
            : `Debt repayment paid to ${debtData.contactName || 'Contact'}: ${args.notes || debtData.notes || 'Settled debt'}`;

        txn.set(txDocRef, {
            userId,
            type: txType,
            amount: paymentAmount,
            category: 'Debt Repayment',
            account: accountName,
            accountId,
            date: Timestamp.fromDate(parsedDate),
            note: noteText,
            notes: noteText,
            createdAt: Timestamp.now()
        });

        const statusMsg = status === 'settled' ? 'fully settled' : `partially settled (₱${newRemainingAmount.toFixed(2)} remaining)`;
        return {
            success: true,
            debtId: args.debtId,
            newRemainingAmount,
            status,
            contactBalance: newContactBalance,
            message: `Recorded payment of ₱${paymentAmount.toFixed(2)} for ${debtData.contactName || 'debt'}. Debt is now ${statusMsg}.`
        };
    });
}
