/**
 * @purpose Financial transactions lifecycle management tool providing retrieval, atomic updates, balance restorations upon deletion, and debt payment settlement.
 *
 * @primitive Transaction Lifecycle Tool
 *
 * @invariant 1. Transaction deletions atomically revert linked account balances.
 * @invariant 2. Transaction updates and debt repayments execute inside Firestore transactions.
 * @invariant 3. Positive monetary amounts are strictly enforced.
 *
 * @sideEffects Reads, creates, updates, and deletes documents in transactions, accounts, contacts, and debt_records.
 */

import { z } from 'zod';
import { adminDb } from '../firebase.js';
import { Timestamp } from 'firebase-admin/firestore';
import { roundCentavos } from './contacts.js';
import { enrichAccountsWithHierarchy, resolveAccountFromList, type AccountDoc } from './accounts.js';

// -----------------------------------------------------------------------------
// 1. ZOD VALIDATION SCHEMAS
// -----------------------------------------------------------------------------

/**
 * @purpose Zod schema for get_transactions tool querying and filtering.
 */
export const GetTransactionsSchema = z.object({
    searchQuery: z.string().optional().describe("Optional search query to filter by merchant, category, notes, or account name."),
    type: z.enum(['income', 'expense', 'transfer', 'all']).optional().default('all').describe("Filter by transaction classification ('income', 'expense', 'transfer', or 'all')."),
    category: z.string().optional().describe("Filter by category name (e.g. 'Food & Dining')."),
    account: z.string().optional().describe("Filter by account name or ID (e.g. 'BPI Personal', 'GCash')."),
    startDate: z.string().optional().describe("Filter transactions on or after this ISO date (YYYY-MM-DD)."),
    endDate: z.string().optional().describe("Filter transactions on or before this ISO date (YYYY-MM-DD)."),
    limit: z.number().optional().default(20).describe("Maximum number of transactions to return (default 20, max 100).")
});

/**
 * @purpose Input type for get_transactions schema.
 */
export type GetTransactionsInput = z.input<typeof GetTransactionsSchema>;

/**
 * @purpose Output type for get_transactions schema.
 */
export type GetTransactionsOutput = z.output<typeof GetTransactionsSchema>;

/**
 * @purpose Formatted representation of a transaction record returned by get_transactions.
 */
export interface TransactionFormatted {
    id: string;
    date: string;
    type: 'income' | 'expense' | 'transfer';
    amount: number;
    category?: string;
    account?: string;
    toAccount?: string;
    merchant?: string;
    note?: string;
}

/**
 * @purpose Zod schema for update_transaction tool parameters.
 */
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

/**
 * @purpose Inferred input type for update_transaction schema.
 */
export type UpdateTransactionInput = z.infer<typeof UpdateTransactionSchema>;

/**
 * @purpose Zod schema for delete_transaction tool parameters.
 */
export const DeleteTransactionSchema = z.object({
    transactionId: z.string().min(1).describe("The unique ID of the transaction to delete."),
    confirmed: z.boolean().optional().describe("Set to true if user has explicitly confirmed deletion.")
});

/**
 * @purpose Inferred input type for delete_transaction schema.
 */
export type DeleteTransactionInput = z.infer<typeof DeleteTransactionSchema>;

/**
 * @purpose Zod schema for record_debt_payment tool parameters.
 */
export const RecordDebtPaymentSchema = z.object({
    debtId: z.string().min(1).describe("The unique ID of the debt record being paid."),
    amount: z.number().refine(val => val > 0, { message: "Payment amount in PHP must be strictly greater than 0." }).describe("Payment amount in PHP"),
    accountId: z.string().min(1).describe("Account used to pay or receive payment"),
    paymentDate: z.string().optional().describe("Payment date in ISO format (YYYY-MM-DD). Defaults to today."),
    notes: z.string().optional().describe("Optional notes for this repayment."),
    confirmed: z.boolean().optional().describe("Set to true if user has confirmed a high-value payment.")
});

/**
 * @purpose Inferred input type for record_debt_payment schema.
 */
export type RecordDebtPaymentInput = z.infer<typeof RecordDebtPaymentSchema>;

// -----------------------------------------------------------------------------
// 2. ACCOUNT BALANCE CALCULATION (GAAP / ASSET VS LIABILITY)
// -----------------------------------------------------------------------------

/**
 * @purpose Calculates the balance delta for an account based on GAAP rules.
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
        } else {
            return isCredit ? rounded : -rounded;
        }
    }

    return 0;
}

// -----------------------------------------------------------------------------
// 3. DATABASE ACCESS & TESTING HOOKS
// -----------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let firestoreDb: any = adminDb;

/**
 * @purpose Injects a custom Firestore mock database for transaction operations in unit tests.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function setFirestoreDbForTesting(customDb: any): void {
    firestoreDb = customDb;
}

/**
 * @purpose Resets the transaction Firestore database reference to production adminDb.
 */
export function resetFirestoreDbForTesting(): void {
    firestoreDb = adminDb;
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

/**
 * @purpose Retrieves user transactions with flexible filtering by merchant, category, account, dates, and search query.
 */
export async function handleGetTransactions(
    userId: string,
    rawArgs?: GetTransactionsInput
): Promise<{ transactions: TransactionFormatted[]; totalCount: number }> {
    const args = GetTransactionsSchema.parse(rawArgs || {});
    const txCollection = firestoreDb.collection('users').doc(userId).collection('transactions');
    const snapshot = await txCollection.orderBy('date', 'desc').limit(100).get();

    const qSearch = args.searchQuery?.trim().toLowerCase();
    const qType = args.type && args.type !== 'all' ? args.type : undefined;
    const qCategory = args.category?.trim().toLowerCase();
    const qAccount = args.account?.trim().toLowerCase();
    const qStartDate = args.startDate?.trim();
    const qEndDate = args.endDate?.trim();

    const results: TransactionFormatted[] = [];

    for (const doc of snapshot.docs) {
        const d = doc.data() || {};
        const rawDate = d.date;
        let dateIso = '';
        if (rawDate && typeof rawDate.toDate === 'function') {
            dateIso = rawDate.toDate().toISOString().split('T')[0];
        } else if (typeof rawDate === 'string') {
            dateIso = rawDate.split('T')[0];
        }

        const txType = (d.type || 'expense') as 'income' | 'expense' | 'transfer';
        const amount = roundCentavos(Number(d.amount || 0));
        const category = (d.category as string) || '';
        const account = (d.account as string) || (d.accountName as string) || '';
        const toAccount = (d.toAccount as string) || '';
        const merchant = (d.merchant as string) || '';
        const note = (d.notes as string) || (d.note as string) || '';

        // Filter by type
        if (qType && txType !== qType) {
            continue;
        }

        // Filter by startDate
        if (qStartDate && dateIso && dateIso < qStartDate) {
            continue;
        }

        // Filter by endDate
        if (qEndDate && dateIso && dateIso > qEndDate) {
            continue;
        }

        // Filter by category
        if (qCategory) {
            const catMatch = category.toLowerCase().includes(qCategory);
            const itemMatch = Array.isArray(d.itemizedBreakdown) && (d.itemizedBreakdown as Array<{ category?: string }>).some(it =>
                typeof it.category === 'string' && it.category.toLowerCase().includes(qCategory)
            );
            if (!catMatch && !itemMatch) {
                continue;
            }
        }

        // Filter by account
        if (qAccount) {
            const accId = (d.accountId as string) || '';
            const toAccId = (d.toAccountId as string) || '';
            const accMatch =
                account.toLowerCase().includes(qAccount) ||
                toAccount.toLowerCase().includes(qAccount) ||
                accId.toLowerCase() === qAccount ||
                toAccId.toLowerCase() === qAccount;
            if (!accMatch) {
                continue;
            }
        }

        // Filter by searchQuery
        if (qSearch) {
            const searchStr = `${merchant} ${category} ${note} ${account} ${toAccount} ${amount}`.toLowerCase();
            if (!searchStr.includes(qSearch)) {
                continue;
            }
        }

        results.push({
            id: doc.id,
            date: dateIso,
            type: txType,
            amount,
            category: category || undefined,
            account: account || undefined,
            toAccount: toAccount || undefined,
            merchant: merchant || undefined,
            note: note || undefined
        });
    }

    const maxLimit = Math.min(Math.max(args.limit || 20, 1), 100);
    const limitedResults = results.slice(0, maxLimit);

    return {
        transactions: limitedResults,
        totalCount: results.length
    };
}

/**
 * @purpose Updates an existing transaction and atomically reconciles account balance adjustments within a Firestore transaction.
 */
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
        const oldAmount = roundCentavos(Number(oldTx.amount || 0));
        const newAmount = args.amount !== undefined ? roundCentavos(args.amount) : oldAmount;

        // Policy threshold check on existing or new high-value amount
        const HIGH_VALUE_CAP = 25000;
        if ((oldAmount >= HIGH_VALUE_CAP || newAmount >= HIGH_VALUE_CAP) && !args.confirmed) {
            throw new Error(`Transaction update involves ₱${Math.max(oldAmount, newAmount).toLocaleString()} which exceeds the policy confirmation threshold (₱${HIGH_VALUE_CAP.toLocaleString()}). Explicit user confirmation is required before updating this transaction.`);
        }

        // Fetch all user accounts and enrich with hierarchy
        const accountsRef = firestoreDb.collection('users').doc(userId).collection('accounts');
        const accountsSnap = await txn.get(accountsRef);
        const rawAccounts: AccountDoc[] = (accountsSnap as unknown as { docs: RawDoc[] }).docs.map((d: RawDoc) => ({
            id: d.id,
            ...(d.data() as Omit<AccountDoc, 'id'>)
        }));
        const enrichedAccounts = enrichAccountsWithHierarchy(rawAccounts);

        const oldSourceId = (oldTx.accountId as string) || '';
        const oldSourceName = (oldTx.account as string) || '';
        const oldSourceAcc = enrichedAccounts.find(a => a.id === oldSourceId) ||
            (oldSourceName ? resolveAccountFromList(enrichedAccounts, oldSourceName).account : undefined);

        const oldDestId = (oldTx.toAccountId as string) || '';
        const oldDestName = (oldTx.toAccount as string) || '';
        const oldDestAcc = (oldDestId || oldDestName)
            ? (enrichedAccounts.find(a => a.id === oldDestId) || (oldDestName ? resolveAccountFromList(enrichedAccounts, oldDestName).account : undefined))
            : undefined;

        let newSourceAcc = oldSourceAcc;
        if (args.accountId) {
            const sourceMatch = resolveAccountFromList(enrichedAccounts, args.accountId);
            if (!sourceMatch.account) {
                throw new Error(sourceMatch.error || `Account '${args.accountId}' not found.`);
            }
            newSourceAcc = sourceMatch.account;
        }

        let newDestAcc = newType === 'transfer' ? oldDestAcc : undefined;
        if (newType === 'transfer' && args.toAccountId) {
            const destMatch = resolveAccountFromList(enrichedAccounts, args.toAccountId);
            if (!destMatch.account) {
                throw new Error(destMatch.error || `Destination account '${args.toAccountId}' not found.`);
            }
            newDestAcc = destMatch.account;
        }

        const oldSourceAccId = oldSourceAcc?.id || oldSourceId;
        const oldDestAccId = oldDestAcc?.id || oldDestId;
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

        // Apply new transaction effect
        if (newSourceAccId && newAmount > 0) {
            const newSourceType = newSourceAcc?.type;
            const newDelta = calculateAccountBalanceDelta(newSourceType, newType, newAmount, false);
            applyDelta(newSourceAccId, newDelta);
        }
        if (newType === 'transfer' && newDestAccId && newAmount > 0) {
            const newDestType = newDestAcc?.type;
            const newDestDelta = calculateAccountBalanceDelta(newDestType, newType, newAmount, true);
            applyDelta(newDestAccId, newDestDelta);
        }

        // 3. Atomically update accounts with non-zero deltas (all reads were completed in Step 1)
        for (const [accId, delta] of deltas.entries()) {
            if (Math.abs(delta) > 0.001) {
                const acc = rawAccounts.find(a => a.id === accId);
                if (acc) {
                    const accRef = firestoreDb.collection('users').doc(userId).collection('accounts').doc(accId);
                    const currentBal = Number(acc.balance || 0);
                    const updatedBal = roundCentavos(currentBal + delta);
                    acc.balance = updatedBal;
                    txn.update(accRef, {
                        balance: updatedBal,
                        updatedAt: Timestamp.now()
                    });
                }
            }
        }

        // 4. Update the transaction document
        const updates: Record<string, unknown> = {
            updatedAt: Timestamp.now()
        };

        if (args.amount !== undefined) updates.amount = newAmount;
        if (args.type !== undefined) updates.type = newType;
        if (newSourceAcc) {
            updates.accountId = newSourceAcc.id;
            updates.account = newSourceAcc.fullName || newSourceAcc.name || 'Account';
        }
        if (newType === 'transfer' && newDestAcc) {
            updates.toAccountId = newDestAcc.id;
            updates.toAccount = newDestAcc.fullName || newDestAcc.name || 'Account';
        }
        if (args.categoryId !== undefined) updates.categoryId = args.categoryId;
        if (args.category !== undefined) updates.category = args.category;
        if (args.merchant !== undefined) updates.merchant = args.merchant;
        if (args.date !== undefined) {
            const dateStr = args.date.includes('T') ? args.date : `${args.date}T12:00:00`;
            const parsed = new Date(dateStr);
            if (!isNaN(parsed.getTime())) {
                updates.date = Timestamp.fromDate(parsed);
            }
        }
        if (args.notes !== undefined) {
            updates.notes = args.notes;
            updates.note = args.notes;
        }

        txn.update(txRef, updates);

        return {
            success: true,
            transactionId: args.transactionId,
            message: `Transaction ${args.transactionId} updated successfully.`,
            previousData,
            updatedData: { ...previousData, ...updates }
        };
    });
}

/**
 * @purpose Deletes a transaction and atomically restores the associated account balances within a Firestore transaction.
 */
export async function handleDeleteTransaction(userId: string, args: DeleteTransactionInput) {
    return await firestoreDb.runTransaction(async (txn: TransactionExecutor) => {
        // --- 1. ALL READS FIRST (Firestore requirement: no reads after any write) ---
        const txRef = firestoreDb.collection('users').doc(userId).collection('transactions').doc(args.transactionId);
        const txSnap = await txn.get(txRef);
        if (!txSnap.exists) {
            throw new Error(`Transaction ${args.transactionId} not found`);
        }

        const tx = txSnap.data() || {};
        const amount = roundCentavos(Number(tx.amount || 0));
        const type = (tx.type || 'expense') as 'income' | 'expense' | 'transfer';
        const sourceAccId = (tx.accountId as string) || '';
        const destAccId = (tx.toAccountId as string) || '';

        // Read source account document
        const sourceAccRef = (sourceAccId && amount > 0)
            ? firestoreDb.collection('users').doc(userId).collection('accounts').doc(sourceAccId)
            : null;
        const sourceAccSnap = sourceAccRef ? await txn.get(sourceAccRef) : null;

        // Read destination account document (if transfer)
        const destAccRef = (type === 'transfer' && destAccId && amount > 0)
            ? firestoreDb.collection('users').doc(userId).collection('accounts').doc(destAccId)
            : null;
        const destAccSnap = destAccRef ? await txn.get(destAccRef) : null;

        // --- 2. ALL WRITES AFTER READS ---
        if (sourceAccRef && sourceAccSnap && sourceAccSnap.exists) {
            const accType = sourceAccSnap.data()?.type as string | undefined;
            const revertDelta = -calculateAccountBalanceDelta(accType, type, amount, false);
            const currentBal = Number(sourceAccSnap.data()?.balance || 0);
            const updatedBal = roundCentavos(currentBal + revertDelta);
            txn.update(sourceAccRef, {
                balance: updatedBal,
                updatedAt: Timestamp.now()
            });
        }

        if (destAccRef && destAccSnap && destAccSnap.exists) {
            const destType = destAccSnap.data()?.type as string | undefined;
            const revertDestDelta = -calculateAccountBalanceDelta(destType, type, amount, true);
            const currentDestBal = Number(destAccSnap.data()?.balance || 0);
            const updatedDestBal = roundCentavos(currentDestBal + revertDestDelta);
            txn.update(destAccRef, {
                balance: updatedDestBal,
                updatedAt: Timestamp.now()
            });
        }

        // Delete the document
        txn.delete(txRef);

        return {
            success: true,
            transactionId: args.transactionId,
            message: 'Transaction deleted and balance restored.'
        };
    });
}

/**
 * @purpose Records a payment against an active debt, adjusting remaining debt amount and user account balances atomically.
 */
export async function handleRecordDebtPayment(userId: string, args: RecordDebtPaymentInput) {
    const paymentAmount = roundCentavos(args.amount);
    if (!Number.isFinite(paymentAmount) || paymentAmount <= 0) {
        throw new Error('Payment amount must be a positive number greater than 0.');
    }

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

        // Fetch accounts and enrich with hierarchy
        const accountsRef = firestoreDb.collection('users').doc(userId).collection('accounts');
        const accountsSnap = await txn.get(accountsRef);
        const rawAccounts: AccountDoc[] = (accountsSnap as unknown as { docs: RawDoc[] }).docs.map((d: RawDoc) => ({
            id: d.id,
            ...(d.data() as Omit<AccountDoc, 'id'>)
        }));
        const enrichedAccounts = enrichAccountsWithHierarchy(rawAccounts);

        const accountMatch = resolveAccountFromList(enrichedAccounts, args.accountId);
        if (!accountMatch.account) {
            throw new Error(accountMatch.error || `Account '${args.accountId}' not found.`);
        }
        const account = accountMatch.account;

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
        // Receivable: user received money -> inflow (like income)
        // Payable: user paid money -> outflow (like expense)
        const isReceivable = debtData.type === 'receivable';
        const txType = isReceivable ? 'income' : 'expense';
        const accDelta = calculateAccountBalanceDelta(accountType, txType, paymentAmount, false);

        const currentAccBalance = Number(account.balance || 0);
        const updatedAccBalance = roundCentavos(currentAccBalance + accDelta);
        const accDocRef = firestoreDb.collection('users').doc(userId).collection('accounts').doc(accountId);
        txn.update(accDocRef, {
            balance: updatedAccBalance,
            updatedAt: Timestamp.now()
        });

        // Update debt record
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
