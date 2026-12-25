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
import { Timestamp, FieldValue } from 'firebase-admin/firestore';
import { roundCentavos } from './contacts.js';
import {
    enrichAccountsWithHierarchy,
    resolveAccountFromList,
    assertLeafAccountDoc,
    type AccountDoc
} from './accounts.js';
import { createTzDate, formatDateIso } from '../analytics/timeframes.js';
import {
    SETTLED_AMOUNT_EPSILON,
    HIGH_VALUE_CAP,
    GET_TRANSACTIONS_SCAN_CAP,
    DEFAULT_APP_TIMEZONE,
    calculateAccountBalanceDelta,
    getTransactionAccountDeltas,
    mergeAccountDeltas,
    isDebtRepaymentTransaction,
    isTransferFeeLeg,
    assertSafeInvestmentTransactionUpdate,
    assertSafeTransferFeeTransactionUpdate,
    assertSafeEscrowTransactionUpdate,
    assertSafeContactFundedExpenseUpdate,
    assertSafeWholeDebtUpdate,
    evaluateSplitLinkedDebtsUpdate,
    calculateSettlementReversal,
    calculateDebtSettlementEdit,
    planTransferFeeUpdateForParent,
    planTransferFeeDelete,
    reverseEscrowLedgerEffect,
    planInvestmentLogDelete,
    type TransactionLike,
    type DebtRecordLike,
    type ExistingSplitDebtItem,
    type EscrowMemberLike,
    type EscrowEntryLike,
    type InvestmentLogLike
} from './transactionReversalHelpers.js';

export { calculateAccountBalanceDelta };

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
// 2. ACCOUNT BALANCE CALCULATION (RE-EXPORTED FROM transactionReversalHelpers.ts)
// -----------------------------------------------------------------------------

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
 * @purpose Parses a strict YYYY-MM-DD calendar string into a local timezone Date instant (start or end of day)
 *          and validates against rollover dates such as 2026-02-31.
 * @invariant Throws deterministic Error on malformed or nonexistent calendar dates.
 */
function parseBoundaryDate(raw: string, bound: 'start' | 'end', timeZone: string, label: string): Date {
    const trimmed = raw.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        throw new Error(`Invalid ${label} '${raw}'. Expected YYYY-MM-DD format.`);
    }
    const [year, month, day] = trimmed.split('-').map(p => parseInt(p, 10));
    const checkMidday = createTzDate(year, month, day, 12, 0, 0, 0, timeZone);
    if (isNaN(checkMidday.getTime()) || formatDateIso(checkMidday, timeZone) !== trimmed) {
        throw new Error(`Invalid calendar ${label} '${raw}'.`);
    }
    return bound === 'start'
        ? createTzDate(year, month, day, 0, 0, 0, 0, timeZone)
        : createTzDate(year, month, day, 23, 59, 59, 999, timeZone);
}

/**
 * @purpose Parses an optional transaction date input (YYYY-MM-DD or ISO timestamp) in the active app timezone.
 */
function parseTransactionInputDate(raw: string, timeZone: string): Date {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        const [year, month, day] = trimmed.split('-').map(p => parseInt(p, 10));
        const d = createTzDate(year, month, day, 12, 0, 0, 0, timeZone);
        if (isNaN(d.getTime()) || formatDateIso(d, timeZone) !== trimmed) {
            throw new Error(`Invalid calendar date '${raw}'.`);
        }
        return d;
    }
    const parsed = new Date(trimmed);
    if (isNaN(parsed.getTime())) {
        throw new Error(`Invalid date format: '${raw}'. Expected YYYY-MM-DD.`);
    }
    return parsed;
}

/**
 * @purpose Retrieves user transactions with Asia/Manila Timestamp bounds pushed down to Firestore (scan cap 500)
 *          and in-memory filtering by merchant, category, account, type, and search query.
 * @invariant Date bounds use Asia/Manila (UTC+8) midnight/end-of-day Timestamps; zero UTC midnight drift.
 * @sideEffects Reads user transactions collection from Firestore.
 */
export async function handleGetTransactions(
    userId: string,
    rawArgs?: GetTransactionsInput
): Promise<{ transactions: TransactionFormatted[]; totalCount: number }> {
    const args = GetTransactionsSchema.parse(rawArgs || {});
    const timeZone = process.env.APP_TIMEZONE || DEFAULT_APP_TIMEZONE;

    const qSearch = args.searchQuery?.trim().toLowerCase();
    const qType = args.type && args.type !== 'all' ? args.type : undefined;
    const qCategory = args.category?.trim().toLowerCase();
    const qAccount = args.account?.trim().toLowerCase();
    const qStartDate = args.startDate?.trim();
    const qEndDate = args.endDate?.trim();

    let startDateObj: Date | undefined;
    let endDateObj: Date | undefined;
    if (qStartDate) {
        startDateObj = parseBoundaryDate(qStartDate, 'start', timeZone, 'startDate');
    }
    if (qEndDate) {
        endDateObj = parseBoundaryDate(qEndDate, 'end', timeZone, 'endDate');
    }
    if (startDateObj && endDateObj && startDateObj.getTime() > endDateObj.getTime()) {
        throw new Error(`startDate (${qStartDate}) must not be after endDate (${qEndDate}).`);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query: any = firestoreDb.collection('users').doc(userId).collection('transactions');
    if (startDateObj) {
        query = query.where('date', '>=', Timestamp.fromDate(startDateObj));
    }
    if (endDateObj) {
        query = query.where('date', '<=', Timestamp.fromDate(endDateObj));
    }
    const snapshot = await query.orderBy('date', 'desc').limit(GET_TRANSACTIONS_SCAN_CAP).get();

    const results: TransactionFormatted[] = [];

    for (const doc of snapshot.docs) {
        const d = doc.data() || {};
        const rawDate = d.date;
        let dateIso = '';
        if (rawDate && typeof rawDate.toDate === 'function') {
            dateIso = formatDateIso(rawDate.toDate(), timeZone);
        } else if (typeof rawDate === 'string') {
            dateIso = rawDate.split('T')[0];
        }

        const txType = (d.type || 'expense') as 'income' | 'expense' | 'transfer';
        const amount = roundCentavos(Number(d.amount || 0));
        const category = (d.category as string) || '';
        const account = (d.account as string) || '';
        const toAccount = (d.toAccount as string) || '';
        const merchant = (d.merchant as string) || '';
        const note = (d.note as string) || '';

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
            const splitMatch = Array.isArray(d.categorySplits) && (d.categorySplits as Array<{ category?: string; isReceivable?: boolean }>).some(sp =>
                !sp.isReceivable && typeof sp.category === 'string' && sp.category.toLowerCase().includes(qCategory)
            );
            const itemMatch = Array.isArray(d.itemizedBreakdown) && (d.itemizedBreakdown as Array<{ category?: string; isReceivable?: boolean }>).some(it =>
                !it.isReceivable && typeof it.category === 'string' && it.category.toLowerCase().includes(qCategory)
            );
            if (!catMatch && !splitMatch && !itemMatch) {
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
 * @purpose Updates an existing transaction and atomically reconciles account, transfer-fee, whole/split-debt,
 *          repayment, and contact state within an ACID Firestore transaction (Phase 1 Reads -> Guards -> Phase 2 Writes).
 * @invariant 1. Enforces structural locks on investments, transfer-fee legs, escrow entries, and settled debts.
 * @invariant 2. Rejects Debt Repayment rows missing debtRecordId (redirecting to /debts).
 * @invariant 3. Executes at most one txn.update per touched account and contact document.
 * @sideEffects Updates transactions, accounts, debt_records, debt_payments, and contacts in Firestore.
 */
export async function handleUpdateTransaction(userId: string, args: UpdateTransactionInput) {
    if (args.confirmed === false) {
        throw new Error('Transaction update requires explicit user confirmation (confirmed: true) before execution.');
    }
    if (args.amount !== undefined && (!Number.isFinite(args.amount) || args.amount <= 0)) {
        throw new Error('Transaction amount must be a positive number greater than 0.');
    }

    const timeZone = process.env.APP_TIMEZONE || DEFAULT_APP_TIMEZONE;
    const parsedInputDate = args.date !== undefined ? parseTransactionInputDate(args.date, timeZone) : undefined;

    return await firestoreDb.runTransaction(async (txn: TransactionExecutor) => {
        const userDoc = firestoreDb.collection('users').doc(userId);
        const txCol = userDoc.collection('transactions');
        const accCol = userDoc.collection('accounts');
        const debtCol = userDoc.collection('debt_records');
        const paymentCol = userDoc.collection('debt_payments');
        const contactCol = userDoc.collection('contacts');

        // =====================================================================
        // PHASE 1: READS ONLY
        // =====================================================================
        const txRef = txCol.doc(args.transactionId);
        const txSnap = await txn.get(txRef);
        if (!txSnap.exists) {
            throw new Error(`Transaction ${args.transactionId} not found`);
        }

        const oldTxRaw = txSnap.data() || {};
        const oldTx = oldTxRaw as unknown as TransactionLike;
        const previousData = { ...oldTxRaw };

        const oldAmount = roundCentavos(Number(oldTxRaw.amount || 0));
        const newAmount = args.amount !== undefined ? roundCentavos(args.amount) : oldAmount;

        if ((oldAmount >= HIGH_VALUE_CAP || newAmount >= HIGH_VALUE_CAP) && args.confirmed !== true) {
            throw new Error(`Transaction update involves ₱${Math.max(oldAmount, newAmount).toLocaleString()} which exceeds the policy confirmation threshold (₱${HIGH_VALUE_CAP.toLocaleString()}). Explicit user confirmation is required before updating this transaction.`);
        }

        const accountsSnap = await txn.get(accCol);
        const rawAccounts: AccountDoc[] = (accountsSnap as unknown as { docs: RawDoc[] }).docs.map((d: RawDoc) => ({
            id: d.id,
            ...(d.data() as Omit<AccountDoc, 'id'>)
        }));
        const enrichedAccounts = enrichAccountsWithHierarchy(rawAccounts);
        const parentIdSet = new Set<string>();
        for (const a of rawAccounts) {
            if (a.parentAccountId) parentIdSet.add(a.parentAccountId);
        }

        const isOldContactFunded = Boolean(oldTx.paidByContactId);
        const oldSourceId = (oldTxRaw.accountId as string) || '';
        const oldSourceName = (oldTxRaw.account as string) || '';
        const oldSourceAcc = isOldContactFunded
            ? undefined
            : (enrichedAccounts.find(a => a.id === oldSourceId) ||
                (oldSourceName ? resolveAccountFromList(enrichedAccounts, oldSourceName).account : undefined));

        const oldDestId = (oldTxRaw.toAccountId as string) || '';
        const oldDestName = (oldTxRaw.toAccount as string) || '';
        const oldDestAcc = (oldDestId || oldDestName)
            ? (enrichedAccounts.find(a => a.id === oldDestId) || (oldDestName ? resolveAccountFromList(enrichedAccounts, oldDestName).account : undefined))
            : undefined;

        let newSourceAcc = oldSourceAcc;
        if (args.accountId) {
            const sourceMatch = resolveAccountFromList(enrichedAccounts, args.accountId);
            if (!sourceMatch.account) {
                throw new Error(sourceMatch.error || `Account '${args.accountId}' not found.`);
            }
            assertLeafAccountDoc(sourceMatch.account, 'transaction source account', parentIdSet);
            newSourceAcc = sourceMatch.account;
        }

        const isRepayment = isDebtRepaymentTransaction(oldTx);
        if (isRepayment && !oldTx.debtRecordId) {
            throw new Error(`Cannot update debt repayment transaction ${args.transactionId}: it is missing a linked debtRecordId. Please manage this repayment from /debts.`);
        }

        let newType: 'income' | 'expense' | 'transfer' = args.type ?? oldTx.type ?? 'expense';

        let resolvedDestAcc: AccountDoc | undefined;
        let resolvedToAccId: string | undefined = args.toAccountId;
        if (args.toAccountId !== undefined) {
            const trimmedTo = args.toAccountId.trim();
            if (trimmedTo) {
                const destMatch = resolveAccountFromList(enrichedAccounts, args.toAccountId);
                if (destMatch.account) {
                    assertLeafAccountDoc(destMatch.account, 'transfer destination account', parentIdSet);
                    resolvedDestAcc = destMatch.account;
                    resolvedToAccId = destMatch.account.id;
                } else if (newType === 'transfer') {
                    throw new Error(destMatch.error || `Destination account '${args.toAccountId}' not found.`);
                }
            }
        }

        const normalizedGuardArgs = {
            ...args,
            ...(args.accountId !== undefined ? { accountId: newSourceAcc?.id } : {}),
            ...(args.toAccountId !== undefined ? { toAccountId: resolvedToAccId } : {})
        };

        // Read sibling transfer fee leg if applicable
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let existingFeeRef: any = null;
        let existingFeeTx: TransactionLike | null = null;
        if (oldTx.feeTransactionId && !isTransferFeeLeg(oldTx)) {
            existingFeeRef = txCol.doc(oldTx.feeTransactionId);
            const feeSnap = await txn.get(existingFeeRef);
            if (feeSnap.exists) {
                existingFeeTx = feeSnap.data() as unknown as TransactionLike;
            }
        }

        // Read linked whole/repayment debt & payment
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let linkedDebtRef: any = null;
        let linkedDebtData: DebtRecordLike | null = null;
        if (oldTx.debtRecordId) {
            linkedDebtRef = debtCol.doc(oldTx.debtRecordId);
            const dSnap = await txn.get(linkedDebtRef);
            if (dSnap.exists) {
                linkedDebtData = dSnap.data() as unknown as DebtRecordLike;
            }
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let paymentRef: any = null;
        if (oldTx.debtPaymentId) {
            const candidatePayRef = paymentCol.doc(oldTx.debtPaymentId);
            const pSnap = await txn.get(candidatePayRef);
            if (pSnap.exists) {
                paymentRef = candidatePayRef;
            }
        }

        // Read deduplicated linked split/receipt/escrow debts
        const uniqueLinkedDebtIds = Array.from(new Set((oldTx.linkedDebtRecordIds || []).filter(Boolean)));
        const linkedDebtItems: Array<ExistingSplitDebtItem & { ref: unknown }> = [];
        for (const lId of uniqueLinkedDebtIds) {
            const lRef = debtCol.doc(lId);
            const lSnap = await txn.get(lRef);
            if (lSnap.exists && lSnap.data()) {
                linkedDebtItems.push({
                    id: lId,
                    ref: lRef,
                    debtData: lSnap.data() as unknown as DebtRecordLike
                });
            }
        }

        // Read deduplicated contacts
        const contactIdsToRead = new Set<string>();
        if (linkedDebtData?.contactId) contactIdsToRead.add(linkedDebtData.contactId);
        if (oldTx.contactId) contactIdsToRead.add(oldTx.contactId);
        for (const item of linkedDebtItems) {
            if (item.debtData.contactId) contactIdsToRead.add(item.debtData.contactId);
        }

        const contactSnaps = new Map<string, { ref: unknown; exists: boolean; data?: Record<string, unknown> }>();
        for (const cId of contactIdsToRead) {
            const cRef = contactCol.doc(cId);
            const cSnap = await txn.get(cRef);
            contactSnaps.set(cId, {
                ref: cRef,
                exists: cSnap.exists,
                data: cSnap.exists ? cSnap.data() : undefined
            });
        }

        // =====================================================================
        // GUARDS (BEFORE ANY WRITES)
        // =====================================================================
        assertSafeInvestmentTransactionUpdate(oldTx, normalizedGuardArgs);
        assertSafeTransferFeeTransactionUpdate(oldTx, normalizedGuardArgs);
        assertSafeEscrowTransactionUpdate(oldTx, normalizedGuardArgs);
        assertSafeContactFundedExpenseUpdate(oldTx, linkedDebtData, normalizedGuardArgs);

        let repaymentEditResult: ReturnType<typeof calculateDebtSettlementEdit> | null = null;
        let canonicalRepaymentType: 'income' | 'expense' | undefined;
        if (isRepayment) {
            if (!linkedDebtData) {
                throw new Error(`Linked debt record ${oldTx.debtRecordId} not found.`);
            }
            canonicalRepaymentType = linkedDebtData.type === 'receivable' ? 'income' : 'expense';
            if (args.type !== undefined && args.type !== canonicalRepaymentType) {
                throw new Error(`Cannot change transaction type of a debt repayment transaction; expected '${canonicalRepaymentType}'.`);
            }
            if (args.category !== undefined && args.category !== 'Debt Repayment') {
                throw new Error("Cannot change category of a debt repayment transaction from 'Debt Repayment'.");
            }
            repaymentEditResult = calculateDebtSettlementEdit(
                {
                    amount: Number(linkedDebtData.amount || 0),
                    amountSettled: Number(linkedDebtData.amountSettled || 0),
                    remainingAmount: linkedDebtData.remainingAmount
                },
                oldAmount,
                newAmount
            );
            if (!repaymentEditResult.isValid) {
                throw new Error(repaymentEditResult.error || 'Invalid payment amount.');
            }
            newType = canonicalRepaymentType;
        } else {
            if (!oldTx.paidByContactId) {
                assertSafeWholeDebtUpdate(oldTx, linkedDebtData, false, normalizedGuardArgs);
            }
            if (
                oldTx.category === 'Debt / Receivable' &&
                linkedDebtData &&
                args.type !== undefined &&
                args.type !== oldTx.type &&
                (args.category === undefined || args.category === 'Debt / Receivable')
            ) {
                throw new Error(
                    "Cannot change the transaction type of a linked 'Debt / Receivable' transaction without changing its category. Manage debt direction changes in /debts."
                );
            }
        }

        const hasSplitDestinations = Array.isArray(oldTx.categorySplits) && oldTx.categorySplits.some(s => Boolean(s.toAccountId));
        if (hasSplitDestinations && args.toAccountId !== undefined) {
            throw new Error('Cannot change destination account on a 1-to-N split transfer via simple update.');
        }

        const newDestAcc = newType === 'transfer' ? (resolvedDestAcc ?? oldDestAcc) : undefined;
        if (newType === 'transfer' && newDestAcc) {
            assertLeafAccountDoc(newDestAcc, 'transfer destination account', parentIdSet);
        }

        const oldSourceAccId = oldSourceAcc?.id || oldSourceId;
        const newSourceAccId = newSourceAcc?.id || oldSourceAccId;
        const newSourceAccName = newSourceAcc ? (newSourceAcc.fullName || newSourceAcc.name || 'Account') : (oldTxRaw.account as string | undefined);
        const newDestAccId = newType === 'transfer' ? (newDestAcc?.id || oldDestId) : undefined;
        const newDestAccName = newType === 'transfer'
            ? (newDestAcc ? (newDestAcc.fullName || newDestAcc.name || 'Account') : (oldTxRaw.toAccount as string | undefined))
            : undefined;

        if (newType === 'transfer') {
            if (newSourceAccId && newDestAccId && newSourceAccId === newDestAccId) {
                throw new Error('Source and destination accounts for a transfer cannot be the same.');
            }
            if (!newDestAccId && !hasSplitDestinations) {
                throw new Error("Transfers require a destination account ('toAccountId').");
            }
        }

        const splitCheck = !isRepayment
            ? evaluateSplitLinkedDebtsUpdate(oldTx, linkedDebtItems, normalizedGuardArgs, newSourceAccName)
            : { syncAccountOnly: false, debtUpdates: [] };

        const newDateValue = parsedInputDate ? Timestamp.fromDate(parsedInputDate) : oldTxRaw.date;
        const feePlan = !isTransferFeeLeg(oldTx)
            ? planTransferFeeUpdateForParent({
                oldTx: { ...oldTx, amount: oldAmount, accountId: oldSourceAccId, toAccountId: oldDestId },
                newType,
                mergedParentTx: {
                    ...oldTx,
                    type: newType,
                    amount: newAmount,
                    accountId: newSourceAccId,
                    account: newSourceAccName,
                    toAccountId: newDestAccId,
                    toAccount: newDestAccName,
                    date: newDateValue,
                    ...(args.notes !== undefined ? { note: args.notes } : {})
                },
                existingFeeTx
            })
            : null;

        const getAccType = (accId: string) => enrichedAccounts.find(a => a.id === accId)?.type;
        const oldInvert = getTransactionAccountDeltas(
            {
                type: oldTx.type || 'expense',
                amount: oldAmount,
                accountId: oldSourceAccId,
                toAccountId: oldDestId,
                categorySplits: oldTx.categorySplits
            },
            getAccType,
            true
        );
        const newForward = getTransactionAccountDeltas(
            {
                type: newType,
                amount: newAmount,
                accountId: newSourceAccId,
                toAccountId: newDestAccId,
                categorySplits: newType === 'transfer' ? oldTx.categorySplits : undefined
            },
            getAccType,
            false
        );
        const feeRevert = feePlan?.feeToRevert
            ? getTransactionAccountDeltas(feePlan.feeToRevert, getAccType, true)
            : undefined;
        const feeApply = feePlan?.feeToApply
            ? getTransactionAccountDeltas(feePlan.feeToApply, getAccType, false)
            : undefined;

        const mergedAccountDeltas = mergeAccountDeltas(oldInvert, newForward, feeRevert, feeApply);

        // =====================================================================
        // PHASE 2: WRITES ONLY (<= 1 txn.update per account & contact)
        // =====================================================================
        const nowTs = Timestamp.now();
        const updates: Record<string, unknown> = {
            updatedAt: nowTs
        };

        if (args.amount !== undefined) updates.amount = newAmount;
        if (args.type !== undefined) updates.type = newType;
        if (args.accountId !== undefined && newSourceAcc) {
            updates.accountId = newSourceAcc.id;
            updates.account = newSourceAccName;
        }
        if (newType === 'transfer' && newDestAcc) {
            updates.toAccountId = newDestAcc.id;
            updates.toAccount = newDestAccName;
        }
        if (oldTx.type === 'transfer' && newType !== 'transfer') {
            updates.toAccount = FieldValue.delete();
            updates.toAccountId = FieldValue.delete();
        }
        if (args.categoryId !== undefined) updates.categoryId = args.categoryId;
        if (args.category !== undefined) updates.category = args.category;
        if (args.merchant !== undefined) updates.merchant = args.merchant;
        if (parsedInputDate) {
            updates.date = Timestamp.fromDate(parsedInputDate);
        }
        if (args.notes !== undefined) {
            updates.note = args.notes;
        }

        if (feePlan?.clearParentFeeFields) {
            updates.feeTransactionId = FieldValue.delete();
            updates.feeAmount = FieldValue.delete();
            updates.feeCategory = FieldValue.delete();
            updates.feeCategoryId = FieldValue.delete();
        }

        const contactDeltas = new Map<string, number>();
        const addContactDelta = (contactId: string | undefined, delta: number) => {
            if (!contactId || Math.abs(delta) <= SETTLED_AMOUNT_EPSILON) return;
            contactDeltas.set(contactId, roundCentavos((contactDeltas.get(contactId) || 0) + delta));
        };

        if (isRepayment && linkedDebtRef && linkedDebtData && repaymentEditResult && canonicalRepaymentType) {
            updates.type = canonicalRepaymentType;
            updates.category = 'Debt Repayment';
            updates.debtRecordId = oldTx.debtRecordId;
            if (oldTx.debtPaymentId) updates.debtPaymentId = oldTx.debtPaymentId;
            updates.debtType = linkedDebtData.type;
            if (linkedDebtData.contactId) updates.contactId = linkedDebtData.contactId;
            if (linkedDebtData.contactName) updates.contactName = linkedDebtData.contactName;

            const prevSettledAt = (linkedDebtData as unknown as { settledAt?: unknown }).settledAt;
            txn.update(linkedDebtRef, {
                amountSettled: repaymentEditResult.newAmountSettled,
                remainingAmount: repaymentEditResult.newRemainingAmount,
                status: repaymentEditResult.newStatus,
                settledAt: repaymentEditResult.newStatus === 'settled' ? (prevSettledAt || nowTs) : null,
                updatedAt: nowTs
            });

            if (paymentRef) {
                const payPatch: Record<string, unknown> = { updatedAt: nowTs };
                if (args.amount !== undefined) payPatch.amount = newAmount;
                if (parsedInputDate) payPatch.date = Timestamp.fromDate(parsedInputDate);
                if (args.notes !== undefined) payPatch.note = args.notes.trim();
                if (args.accountId !== undefined && newSourceAcc) {
                    payPatch.accountId = newSourceAcc.id;
                    payPatch.accountName = newSourceAccName;
                }
                txn.update(paymentRef, payPatch);
            }

            const diff = roundCentavos(newAmount - oldAmount);
            const cDelta = linkedDebtData.type === 'receivable' ? -diff : diff;
            addContactDelta(linkedDebtData.contactId || oldTx.contactId, cDelta);
        } else if (!isRepayment && oldTx.category === 'Debt / Receivable') {
            const stayedWholeDebt =
                (args.category === undefined || args.category === 'Debt / Receivable') &&
                (!oldTx.categorySplits || oldTx.categorySplits.length === 0);

            if (!stayedWholeDebt) {
                if (linkedDebtRef && linkedDebtData) {
                    txn.delete(linkedDebtRef);
                    const targetContactId = linkedDebtData.contactId || oldTx.contactId;
                    const revDelta = linkedDebtData.type === 'receivable' ? -oldAmount : oldAmount;
                    addContactDelta(targetContactId, revDelta);
                }
                updates.debtRecordId = FieldValue.delete();
                updates.debtType = FieldValue.delete();
                updates.contactId = FieldValue.delete();
                updates.contactName = FieldValue.delete();
            } else if (linkedDebtRef && linkedDebtData) {
                const diff = roundCentavos(newAmount - oldAmount);
                const oldRem = linkedDebtData.remainingAmount ?? linkedDebtData.amount;
                const newRem = Math.max(0, roundCentavos(oldRem + diff));
                const debtUpdates: Record<string, unknown> = {
                    amount: newAmount,
                    remainingAmount: newRem,
                    updatedAt: nowTs
                };
                if (newSourceAcc) {
                    debtUpdates.accountId = newSourceAcc.id;
                    debtUpdates.accountName = newSourceAccName;
                }
                if (args.notes !== undefined) {
                    debtUpdates.notes = args.notes;
                }
                txn.update(linkedDebtRef, debtUpdates);

                const targetContactId = linkedDebtData.contactId || oldTx.contactId;
                const oldImpact = linkedDebtData.type === 'receivable' ? oldRem : -oldRem;
                const newImpact = linkedDebtData.type === 'receivable' ? newRem : -newRem;
                addContactDelta(targetContactId, roundCentavos(newImpact - oldImpact));
            }
        }

        if (splitCheck.syncAccountOnly) {
            for (const dUpd of splitCheck.debtUpdates) {
                const item = linkedDebtItems.find(x => x.id === dUpd.debtRecordId);
                if (item) {
                    txn.update(item.ref, {
                        ...(dUpd.accountId ? { accountId: dUpd.accountId } : {}),
                        ...(dUpd.accountName ? { accountName: dUpd.accountName } : {}),
                        updatedAt: nowTs
                    });
                }
            }
        }

        if (feePlan?.action === 'update_fee' && existingFeeRef && existingFeeTx && feePlan.feeDocPatch) {
            txn.update(existingFeeRef, {
                ...feePlan.feeDocPatch,
                updatedAt: nowTs
            });
        } else if (feePlan?.action === 'delete_fee' && existingFeeRef && existingFeeTx) {
            txn.delete(existingFeeRef);
        }

        txn.update(txRef, updates);

        for (const [accId, delta] of mergedAccountDeltas.entries()) {
            const acc = rawAccounts.find(a => a.id === accId);
            if (acc && Math.abs(delta) > SETTLED_AMOUNT_EPSILON) {
                const currentBal = Number(acc.balance || 0);
                const updatedBal = roundCentavos(currentBal + delta);
                acc.balance = updatedBal;
                txn.update(accCol.doc(accId), {
                    balance: updatedBal,
                    updatedAt: nowTs
                });
            }
        }

        for (const [cId, rawDelta] of contactDeltas.entries()) {
            const delta = roundCentavos(rawDelta);
            const cSnap = contactSnaps.get(cId);
            if (cSnap?.exists && Math.abs(delta) > SETTLED_AMOUNT_EPSILON) {
                const currentBal = Number(cSnap.data?.currentBalance || 0);
                txn.update(cSnap.ref, {
                    currentBalance: roundCentavos(currentBal + delta),
                    updatedAt: nowTs
                });
            }
        }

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
 * @purpose Atomically deletes a transaction and rolls back all sub-ledger effects (1-to-N splits, transfer+fee pairs,
 *          whole/split debts, debt repayments, subscription escrow, and investment logs) in ACID Phase-1-Reads -> Phase-2-Writes.
 * @invariant 1. Requires args.confirmed === true in-handler (rejects omitted or false).
 * @invariant 2. Rejects deletion of settled debts, consumed escrow deposits, Debt Repayments missing debtRecordId, or negative investment quantities.
 * @invariant 3. Executes at most one txn.update per account and contact document.
 * @sideEffects Deletes and updates Firestore docs across transactions, accounts, contacts, debt_records, debt_payments, subscription_pools, escrow_entries, investments, and investment_logs.
 */
export async function handleDeleteTransaction(userId: string, args: DeleteTransactionInput) {
    if (args.confirmed !== true) {
        throw new Error('Deleting a transaction permanently removes records and adjusts account balances. Confirmation required before calling delete_transaction.');
    }

    return await firestoreDb.runTransaction(async (txn: TransactionExecutor) => {
        const userDoc = firestoreDb.collection('users').doc(userId);
        const txCol = userDoc.collection('transactions');
        const accCol = userDoc.collection('accounts');
        const debtCol = userDoc.collection('debt_records');
        const paymentCol = userDoc.collection('debt_payments');
        const contactCol = userDoc.collection('contacts');
        const poolCol = userDoc.collection('subscription_pools');
        const escrowEntryCol = userDoc.collection('escrow_entries');
        const invCol = userDoc.collection('investments');
        const invLogCol = userDoc.collection('investment_logs');

        // =====================================================================
        // PHASE 1: ALL READS FIRST
        // =====================================================================
        const txRef = txCol.doc(args.transactionId);
        const txSnap = await txn.get(txRef);
        if (!txSnap.exists) {
            throw new Error(`Transaction ${args.transactionId} not found`);
        }

        const txRaw = txSnap.data() || {};
        const tx = txRaw as unknown as TransactionLike;
        const amount = roundCentavos(Number(txRaw.amount || 0));
        const isRepayment = isDebtRepaymentTransaction(tx);

        if (isRepayment && !tx.debtRecordId) {
            throw new Error(`Cannot delete debt repayment transaction ${args.transactionId}: it is missing a linked debtRecordId. Please manage this repayment from /debts.`);
        }

        const hasInvestment = Boolean(tx.investmentLogId);
        const hasTransferFee = !hasInvestment && !isRepayment && Boolean(tx.feeTransactionId || tx.transferFeeParentId);

        const accountCache = new Map<string, { exists: boolean; data?: Record<string, unknown> }>();
        const readAccount = async (accId?: string) => {
            if (!accId || accId === 'unlinked' || accountCache.has(accId)) return;
            const snap = await txn.get(accCol.doc(accId));
            accountCache.set(accId, { exists: snap.exists, data: snap.exists ? snap.data() : undefined });
        };

        const contactCache = new Map<string, { exists: boolean; data?: Record<string, unknown> }>();
        const readContact = async (cId?: string) => {
            if (!cId || contactCache.has(cId)) return;
            const snap = await txn.get(contactCol.doc(cId));
            contactCache.set(cId, { exists: snap.exists, data: snap.exists ? snap.data() : undefined });
        };

        // Branch 1: Investment log + holding + account + sibling pair
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let invLogRef: any = null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let invHoldingRef: any = null;
        let invHoldingExists = false;
        let invDeletePlan: ReturnType<typeof planInvestmentLogDelete> | null = null;

        if (hasInvestment && tx.investmentLogId) {
            invLogRef = invLogCol.doc(tx.investmentLogId);
            const logSnap = await txn.get(invLogRef);
            if (logSnap.exists && logSnap.data()) {
                const oldLog = logSnap.data() as unknown as InvestmentLogLike;
                const holdingId = oldLog.holdingId || tx.investmentHoldingId;
                let holdingData: { totalInvested?: number; currentValue?: number; quantity?: number } | null = null;
                if (holdingId) {
                    invHoldingRef = invCol.doc(holdingId);
                    const holdingSnap = await txn.get(invHoldingRef);
                    if (holdingSnap.exists && holdingSnap.data()) {
                        invHoldingExists = true;
                        holdingData = holdingSnap.data() as { totalInvested?: number; currentValue?: number; quantity?: number };
                    }
                }
                if (oldLog.sourceAccountId) {
                    await readAccount(oldLog.sourceAccountId);
                }
                let principalTxExists = false;
                if (oldLog.transactionId) {
                    if (oldLog.transactionId === args.transactionId) {
                        principalTxExists = true;
                    } else {
                        const pSnap = await txn.get(txCol.doc(oldLog.transactionId));
                        principalTxExists = pSnap.exists;
                    }
                }
                let feeTxExists = false;
                if (oldLog.feeTransactionId) {
                    if (oldLog.feeTransactionId === args.transactionId) {
                        feeTxExists = true;
                    } else {
                        const fSnap = await txn.get(txCol.doc(oldLog.feeTransactionId));
                        feeTxExists = fSnap.exists;
                    }
                }
                const accType = oldLog.sourceAccountId
                    ? (accountCache.get(oldLog.sourceAccountId)?.data?.type as string | undefined)
                    : undefined;
                invDeletePlan = planInvestmentLogDelete(oldLog, holdingData, {
                    accountType: accType,
                    principalTxExists,
                    feeTxExists
                });
            }
        }

        // Branch 2: Debt Repayment
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let repayDebtRef: any = null;
        let repayDebtData: DebtRecordLike | null = null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let repayPaymentRef: any = null;
        let repayEffectiveAmount = 0;
        let repayContactId: string | undefined;
        let repayAccId: string | undefined;

        if (isRepayment && tx.debtRecordId) {
            repayDebtRef = debtCol.doc(tx.debtRecordId);
            const debtSnap = await txn.get(repayDebtRef);
            if (debtSnap.exists && debtSnap.data()) {
                repayDebtData = debtSnap.data() as unknown as DebtRecordLike;
                let paymentData: Record<string, unknown> | undefined;
                if (tx.debtPaymentId) {
                    const pRef = paymentCol.doc(tx.debtPaymentId);
                    const pSnap = await txn.get(pRef);
                    if (pSnap.exists) {
                        repayPaymentRef = pRef;
                        paymentData = pSnap.data();
                    }
                }
                repayEffectiveAmount = roundCentavos(Number(paymentData?.amount ?? txRaw.amount ?? 0));
                repayContactId = (paymentData?.contactId as string) || tx.contactId || repayDebtData.contactId;
                await readContact(repayContactId);
                repayAccId = tx.accountId || (paymentData?.accountId as string);
                if (repayAccId && repayAccId !== 'unlinked') {
                    await readAccount(repayAccId);
                }
            }
        }

        // Branch 3: Transfer + Fee pair
        let transferFeePlan: ReturnType<typeof planTransferFeeDelete> | null = null;
        if (hasTransferFee) {
            const siblingTxId = isTransferFeeLeg(tx) ? tx.transferFeeParentId : tx.feeTransactionId;
            let siblingTx: TransactionLike | null = null;
            if (siblingTxId && siblingTxId !== args.transactionId) {
                const siblingSnap = await txn.get(txCol.doc(siblingTxId));
                if (siblingSnap.exists && siblingSnap.data()) {
                    siblingTx = siblingSnap.data() as unknown as TransactionLike;
                }
            }
            const collectAccounts = async (t: TransactionLike | null) => {
                if (!t) return;
                await readAccount(t.accountId);
                if (t.type === 'transfer') {
                    await readAccount(t.toAccountId);
                    for (const split of t.categorySplits || []) {
                        await readAccount(split.toAccountId);
                    }
                }
            };
            await collectAccounts(tx);
            await collectAccounts(siblingTx);
            transferFeePlan = planTransferFeeDelete({
                triggeringTxId: args.transactionId,
                triggeringTx: { ...tx, amount },
                siblingTxId,
                siblingTx,
                getAccountType: id => accountCache.get(id)?.data?.type as string | undefined
            });
        }

        // Branch 4: Standard / Whole-Debt / Splits fallback (when no active specialized branch)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let stdPaymentRef: any = null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let wholeDebtRef: any = null;
        let wholeDebtData: DebtRecordLike | null = null;
        let wholeDebtContactId: string | undefined;

        const hasActiveBranch = Boolean(invDeletePlan || repayDebtData || transferFeePlan);
        if (!hasActiveBranch) {
            await readAccount(tx.accountId);
            if (tx.type === 'transfer') {
                await readAccount(tx.toAccountId);
                for (const split of tx.categorySplits || []) {
                    await readAccount(split.toAccountId);
                }
            }
            if (tx.debtPaymentId) {
                const pRef = paymentCol.doc(tx.debtPaymentId);
                const pSnap = await txn.get(pRef);
                if (pSnap.exists) stdPaymentRef = pRef;
            }
            if (!isRepayment && tx.debtRecordId) {
                wholeDebtRef = debtCol.doc(tx.debtRecordId);
                const wdSnap = await txn.get(wholeDebtRef);
                if (wdSnap.exists && wdSnap.data()) {
                    wholeDebtData = wdSnap.data() as unknown as DebtRecordLike;
                    wholeDebtContactId = wholeDebtData.contactId || tx.contactId || tx.paidByContactId;
                    await readContact(wholeDebtContactId);
                }
            }
        }

        // Always read deduplicated linkedDebtRecordIds + contacts
        const uniqueLinkedIds = Array.from(new Set((tx.linkedDebtRecordIds || []).filter(Boolean)));
        const linkedDebtItems: Array<{ ref: unknown; debtData: DebtRecordLike }> = [];
        for (const lId of uniqueLinkedIds) {
            const lRef = debtCol.doc(lId);
            const lSnap = await txn.get(lRef);
            if (lSnap.exists && lSnap.data()) {
                const lData = lSnap.data() as unknown as DebtRecordLike;
                await readContact(lData.contactId);
                linkedDebtItems.push({ ref: lRef, debtData: lData });
            }
        }

        // Always read Escrow pool & entry if escrowPoolId is present
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let escrowPoolRef: any = null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let escrowEntryRef: any = null;
        let escrowEntryExists = false;
        let escrowReversal: ReturnType<typeof reverseEscrowLedgerEffect> | null = null;
        if (tx.escrowPoolId) {
            escrowPoolRef = poolCol.doc(tx.escrowPoolId);
            const poolSnap = await txn.get(escrowPoolRef);
            if (poolSnap.exists && poolSnap.data()) {
                const poolData = poolSnap.data() as { members?: EscrowMemberLike[] };
                let entryData: EscrowEntryLike | undefined;
                if (tx.escrowEntryId) {
                    escrowEntryRef = escrowEntryCol.doc(tx.escrowEntryId);
                    const entrySnap = await txn.get(escrowEntryRef);
                    if (entrySnap.exists && entrySnap.data()) {
                        escrowEntryExists = true;
                        entryData = entrySnap.data() as unknown as EscrowEntryLike;
                    }
                }
                const entryType = tx.escrowEntryType || entryData?.type;
                if (entryType) {
                    const entryPayload: EscrowEntryLike = entryData || {
                        type: entryType,
                        amount,
                        contactId: tx.contactId,
                        memberDrawdowns: undefined
                    };
                    escrowReversal = reverseEscrowLedgerEffect(poolData.members || [], entryPayload);
                }
            }
        }

        // =====================================================================
        // GUARDS (BEFORE ANY WRITES)
        // =====================================================================
        if (wholeDebtData && !isRepayment && (wholeDebtData.amountSettled || 0) > SETTLED_AMOUNT_EPSILON) {
            throw new Error('Cannot delete a debt transaction that has existing settlement payments. Please delete or revert the settlement payments first.');
        }
        for (const item of linkedDebtItems) {
            if ((item.debtData.amountSettled || 0) > SETTLED_AMOUNT_EPSILON) {
                if (tx.escrowEntryType === 'bill_drawdown') {
                    throw new Error(`Cannot delete subscription master bill: linked shortfall debt for ${item.debtData.contactName || 'contact'} has existing settlement payments. Please revert the settlement payments first.`);
                }
                throw new Error(`Cannot delete split transaction: linked debt for ${item.debtData.contactName || 'contact'} has existing settlement payments. Please delete the settlements first.`);
            }
        }

        // =====================================================================
        // PHASE 2: ALL WRITES ONLY (<= 1 txn.update per account & contact)
        // =====================================================================
        const nowTs = Timestamp.now();
        const txIdsToDelete = new Set<string>([args.transactionId]);
        const accountDeltaMaps: Array<Map<string, number>> = [];
        const contactDeltas = new Map<string, number>();
        const addContactDelta = (cId: string | undefined, delta: number) => {
            if (!cId || Math.abs(delta) <= SETTLED_AMOUNT_EPSILON) return;
            contactDeltas.set(cId, roundCentavos((contactDeltas.get(cId) || 0) + delta));
        };

        if (escrowReversal && escrowPoolRef) {
            if (escrowEntryRef && escrowEntryExists) {
                txn.delete(escrowEntryRef);
            }
            txn.update(escrowPoolRef, {
                members: escrowReversal.updatedMembers,
                totalEscrowBalance: escrowReversal.newPoolTotalEscrow,
                updatedAt: nowTs
            });
        }

        if (invDeletePlan && invLogRef) {
            txn.delete(invLogRef);
            if (invHoldingRef && invHoldingExists && invDeletePlan.holdingUpdate.hasChanges) {
                const hu = invDeletePlan.holdingUpdate;
                const holdingPatch: Record<string, unknown> = { updatedAt: nowTs };
                if (hu.totalInvested !== undefined) holdingPatch.totalInvested = hu.totalInvested;
                if (hu.currentValue !== undefined) holdingPatch.currentValue = hu.currentValue;
                if (hu.quantity !== undefined) holdingPatch.quantity = hu.quantity;
                txn.update(invHoldingRef, holdingPatch);
            }
            if (invDeletePlan.accountDelta) {
                accountDeltaMaps.push(new Map([[invDeletePlan.accountDelta.accountId, invDeletePlan.accountDelta.delta]]));
            }
            for (const delId of invDeletePlan.deleteTransactionIds) {
                txIdsToDelete.add(delId);
            }
        } else if (repayDebtData && repayDebtRef && repayEffectiveAmount > 0) {
            const { newAmountSettled, newRemainingAmount, newStatus } = calculateSettlementReversal(
                {
                    amount: Number(repayDebtData.amount || 0),
                    amountSettled: Number(repayDebtData.amountSettled || 0),
                    remainingAmount: repayDebtData.remainingAmount
                },
                repayEffectiveAmount
            );
            const prevSettledAt = (repayDebtData as unknown as { settledAt?: unknown }).settledAt;
            txn.update(repayDebtRef, {
                amountSettled: newAmountSettled,
                remainingAmount: newRemainingAmount,
                status: newStatus,
                settledAt: newStatus === 'settled' ? (prevSettledAt ?? null) : null,
                updatedAt: nowTs
            });
            if (repayPaymentRef) {
                txn.delete(repayPaymentRef);
            }
            const cDelta = repayDebtData.type === 'receivable' ? repayEffectiveAmount : -repayEffectiveAmount;
            addContactDelta(repayContactId, cDelta);
            if (repayAccId && repayAccId !== 'unlinked' && accountCache.get(repayAccId)?.exists) {
                const accType = accountCache.get(repayAccId)?.data?.type as string | undefined;
                const revDelta = -calculateAccountBalanceDelta(accType, tx.type || 'income', amount, false);
                accountDeltaMaps.push(new Map([[repayAccId, revDelta]]));
            }
        } else if (transferFeePlan) {
            for (const delId of transferFeePlan.deleteTransactionIds) {
                txIdsToDelete.add(delId);
            }
            accountDeltaMaps.push(transferFeePlan.accountDeltas);
        } else {
            if (stdPaymentRef) {
                txn.delete(stdPaymentRef);
            }
            accountDeltaMaps.push(
                getTransactionAccountDeltas(
                    {
                        type: tx.type || 'expense',
                        amount,
                        accountId: tx.accountId,
                        toAccountId: tx.toAccountId,
                        categorySplits: tx.categorySplits
                    },
                    id => accountCache.get(id)?.data?.type as string | undefined,
                    true
                )
            );
            if (wholeDebtRef && wholeDebtData && !isRepayment) {
                txn.delete(wholeDebtRef);
                const revDelta = wholeDebtData.type === 'receivable' ? -wholeDebtData.amount : wholeDebtData.amount;
                addContactDelta(wholeDebtContactId, revDelta);
            }
        }

        for (const item of linkedDebtItems) {
            txn.delete(item.ref);
            const revDelta = item.debtData.type === 'receivable' ? -item.debtData.amount : item.debtData.amount;
            addContactDelta(item.debtData.contactId, revDelta);
        }

        for (const delTxId of txIdsToDelete) {
            txn.delete(txCol.doc(delTxId));
        }

        const mergedAccountDeltas = mergeAccountDeltas(...accountDeltaMaps);
        for (const [accId, delta] of mergedAccountDeltas.entries()) {
            const accEntry = accountCache.get(accId);
            if (accEntry?.exists && Math.abs(delta) > SETTLED_AMOUNT_EPSILON) {
                const currentBal = Number(accEntry.data?.balance || 0);
                txn.update(accCol.doc(accId), {
                    balance: roundCentavos(currentBal + delta),
                    updatedAt: nowTs
                });
            }
        }

        for (const [cId, rawDelta] of contactDeltas.entries()) {
            const delta = roundCentavos(rawDelta);
            const cEntry = contactCache.get(cId);
            if (cEntry?.exists && Math.abs(delta) > SETTLED_AMOUNT_EPSILON) {
                const currentBal = Number(cEntry.data?.currentBalance || 0);
                txn.update(contactCol.doc(cId), {
                    currentBalance: roundCentavos(currentBal + delta),
                    updatedAt: nowTs
                });
            }
        }

        return {
            success: true,
            transactionId: args.transactionId,
            deletedTransactionIds: Array.from(txIdsToDelete),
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
