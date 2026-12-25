/**
 * @purpose Financial Transaction Ledger and Double-Entry Synchronization Engine.
 *          Manages multi-account transaction creation, batch imports, itemized splits,
 *          Accounts Receivable auto-generation, and atomic ledger balance rollbacks.
 *
 * @primitive Transaction (Domain: EXP)
 *
 * @invariant 1. Double-entry integrity: All transactions atomically adjust source and destination account balances.
 * @invariant 2. Category splits marked as Accounts Receivable atomically generate linked debt records against counterparties.
 * @invariant 3. Updating or deleting a transaction atomically recalculates and reverts all associated account balances and debt records.
 *
 * @sideEffects Commits atomic runTransaction and writeBatch operations across `transactions`, `accounts`, `debt_records`, and `contacts`.
 *
 * @whyNot Direct single-document Firestore writes: Financial operations require ACID guarantees across accounts, debts, and ledger rows to prevent balance corruption.
 */

import {
    collection,
    doc,
    query,
    orderBy,
    getDocs,
    Timestamp,
    increment,
    onSnapshot,
    runTransaction,
    deleteField,
    type DocumentReference,
    type DocumentSnapshot,
    type Transaction as FirestoreTransaction
} from 'firebase/firestore';
import { db } from './config';
import {
    cleanFirestoreData,
    isDebtRepaymentTransaction,
    hydrateTransactionData,
    getTransactionAccountDeltas
} from './helpers';
import type { Account } from './accounts';
import type { DebtRecord, CategorySplit, DebtType } from '../types/accounting';
import {
    prepareDebtPaymentRecordInTx,
    applyDebtPaymentRecordInTx,
    prepareDebtPaymentUpdateInTx,
    applyDebtPaymentUpdateInTx,
    prepareDebtPaymentReversalInTx,
    applyDebtPaymentReversalInTx,
    type PreparedDebtPaymentRecord,
    type PreparedDebtSettlementUpdate,
    type PreparedDebtSettlementReversal
} from './debtSettlements';
import { prepareEscrowReversalInTx, applyEscrowReversalInTx } from './subscriptionPools';
import {
    prepareInvestmentReversalInTx,
    applyInvestmentReversalInTx,
    type PreparedInvestmentReversal
} from './investments';
import { assertSafeInvestmentTransactionUpdate } from '../utils/investmentLedger.ts';
import { assertSafeEscrowTransactionUpdate } from '../utils/escrowAccounting.ts';
import {
    assertSafeTransferFeeTransactionUpdate,
    isTransferFeeLeg,
    planTransferFeeCreate,
    planTransferFeeDelete,
    planTransferFeeUpdate
} from '../utils/transferFeeLedger.ts';
import {
    formatContactFundedDebtNotes,
    formatPaidByAccountLabel,
    isContactFundedExpense,
    planContactFundedExpenseUpdate
} from '../utils/contactFundedExpense.ts';
import {
    planSplitDebtReconciliation,
    resolveSplitDebtNotesForCreate,
    type ExistingSplitDebtSnapshot
} from '../utils/splitDebtReconciliation.ts';

/**
 * @purpose Normalizes a Date or Firestore Timestamp-like value into a Firestore Timestamp for writes.
 */
function toFirestoreTimestamp(value: unknown): Timestamp {
    if (value instanceof Timestamp) {
        return value;
    }
    if (value instanceof Date && !isNaN(value.getTime())) {
        return Timestamp.fromDate(value);
    }
    if (value && typeof value === 'object' && typeof (value as { toDate?: unknown }).toDate === 'function') {
        const d = (value as { toDate: () => Date }).toDate();
        if (d instanceof Date && !isNaN(d.getTime())) {
            return Timestamp.fromDate(d);
        }
    }
    if (typeof value === 'string' || typeof value === 'number') {
        const d = new Date(value);
        if (!isNaN(d.getTime())) {
            return Timestamp.fromDate(d);
        }
    }
    return Timestamp.now();
}

/**
 * @purpose Verifies that an existing Firestore account snapshot does not represent a parent group header.
 */
function assertLeafAccountSnap(snap: DocumentSnapshot, contextLabel: string): void {
    if (!snap.exists()) return;
    const data = snap.data() as Account & { isGroupHeader?: boolean };
    if (data.isGroupHeader) {
        throw new Error(`Cannot link ${contextLabel} to a parent group header account. Please select a leaf account.`);
    }
}

export type { CategorySplit };

/**
 * @purpose Granular line-item breakdown within a transaction with optional tax proration and receivable attribution.
 */
export interface TransactionItem {
    name: string;
    price: number;
    proratedTotal?: number;
    category?: string;
    categoryId?: string;
    assignedContactId?: string;
    assignedContactName?: string;
    isReceivable?: boolean;
    debtRecordId?: string;
    debtPaymentId?: string;
}

/**
 * @purpose Core financial transaction ledger entity representing expenses, income, transfers, and split allocations.
 */
export interface Transaction {
    id?: string;
    userId: string;
    type: 'income' | 'expense' | 'transfer';
    amount: number;
    category: string;
    categoryId?: string;
    account: string;
    accountId?: string;
    toAccount?: string;
    toAccountId?: string;
    date: Date;
    merchant?: string;
    transactionDetails?: string;
    note?: string;
    receiptUrl?: string | null;
    storagePath?: string;
    receiptPurged?: boolean;
    receiptPurgedAt?: Date;
    itemizedBreakdown?: TransactionItem[];
    categorySplits?: CategorySplit[];

    // Linked Debt Metadata
    contactId?: string;
    contactName?: string;
    debtType?: 'receivable' | 'payable';
    debtRecordId?: string;
    debtPaymentId?: string;
    linkedDebtRecordIds?: string[];

    // Contact-Funded Expense Metadata (AGE-65 / #82)
    paidByContactId?: string;
    paidByContactName?: string;

    // Linked Subscription Escrow Metadata (AGE-19)
    escrowPoolId?: string;
    escrowPoolName?: string;
    escrowEntryId?: string;
    escrowEntryType?: 'deposit' | 'bill_drawdown' | 'refund';
    escrowDrawdownAmount?: number;
    escrowShortfallAmount?: number;

    // Linked Investment Sub-Ledger Metadata (AGE-47)
    investmentLogId?: string;
    investmentHoldingId?: string;
    investmentHoldingName?: string;
    investmentEventType?: 'contribution' | 'withdrawal' | 'dividend';
    investmentLegRole?: 'principal' | 'fee';
    investmentQuantityDelta?: number;

    // Linked Transfer Fee Metadata (AGE-49 / #54)
    feeAmount?: number;
    feeCategory?: string;
    feeCategoryId?: string;
    feeTransactionId?: string;
    transferFeeParentId?: string;
    transferLegRole?: 'fee';

    createdAt?: Date;
}

/**
 * @purpose Atomically inserts multiple transactions inside a single runTransaction, supporting standard flows,
 *          multi-type splits (#28: expense, income, 1-to-N transfer, 1-to-N debt), whole-transaction debt creation,
 *          itemized receipt receivables, and inline debt settlements (#29).
 *
 * @primitive Transaction (Domain: EXP)
 * @invariant 1. All reads precede all writes inside runTransaction; leaf-account constraints are enforced on all legs.
 * @invariant 2. Account and contact balance increments are aggregated per document to prevent write conflicts.
 * @sideEffects Commits atomic Firestore runTransaction across `transactions`, `accounts`, `debt_records`, `debt_payments`, and `contacts`.
 *
 * @param transactions Array of Transaction entities to add.
 * @returns Array of created transaction document IDs.
 */
export const addTransactionsBatch = async (transactions: Transaction[]): Promise<string[]> => {
    if (!transactions || transactions.length === 0) {
        return [];
    }

    if (transactions.length > 200) {
        throw new Error(`Batch size of ${transactions.length} exceeds the maximum allowed limit of 200 transactions.`);
    }

    const plannedTxWrites = transactions.reduce(
        (sum, tx) => sum + 1 + (tx.type === 'transfer' && (tx.feeAmount ?? 0) > 0 ? 1 : 0),
        0
    );
    if (plannedTxWrites > 450) {
        throw new Error(`Planned transaction writes (${plannedTxWrites}) exceed the safe Firestore transaction limit of 450.`);
    }

    for (const tx of transactions) {
        if (!tx.userId || typeof tx.userId !== 'string' || !tx.userId.trim()) {
            throw new Error('Cannot add transaction: userId is required for every transaction in the batch.');
        }
    }

    try {
        return await runTransaction(db, async (txn) => {
            // Phase 1: All Reads First
            const uniqueAccountRefs = new Map<string, DocumentReference>();
            const uniqueContactRefs = new Map<string, DocumentReference>();
            const preparedSettlements = new Map<number, PreparedDebtPaymentRecord>();
            const seenSettlementDebtIds = new Set<string>();

            const addAccountRef = (userId: string, accountId?: string) => {
                if (!accountId || accountId === 'unlinked') return;
                const key = `${userId}:::${accountId}`;
                if (!uniqueAccountRefs.has(key)) {
                    uniqueAccountRefs.set(key, doc(db, 'users', userId, 'accounts', accountId));
                }
            };

            const addContactRef = (userId: string, contactId?: string) => {
                if (!contactId) return;
                const key = `${userId}:::${contactId}`;
                if (!uniqueContactRefs.has(key)) {
                    uniqueContactRefs.set(key, doc(db, 'users', userId, 'contacts', contactId));
                }
            };

            for (let i = 0; i < transactions.length; i++) {
                const tx = transactions[i];
                const isSettlementIntent = isDebtRepaymentTransaction(tx) && Boolean(tx.debtRecordId) && !tx.debtPaymentId;

                if (isSettlementIntent) {
                    if (seenSettlementDebtIds.has(tx.debtRecordId!)) {
                        throw new Error('Cannot record multiple settlements for the same debt record in a single batch.');
                    }
                    seenSettlementDebtIds.add(tx.debtRecordId!);

                    const prepared = await prepareDebtPaymentRecordInTx(txn, tx.userId, {
                        debtRecordId: tx.debtRecordId!,
                        contactId: tx.contactId || '',
                        amount: tx.amount,
                        accountId: tx.accountId,
                        accountName: tx.account,
                        note: tx.note,
                        merchant: tx.merchant,
                        transactionDetails: tx.transactionDetails,
                        date: tx.date
                    });
                    preparedSettlements.set(i, prepared);
                    continue;
                }

                if (tx.paidByContactId) {
                    if (tx.type !== 'expense') {
                        throw new Error('Contact-funded ("Paid by Someone") transactions are only supported for Expense transactions.');
                    }
                    const hasNestedReceivableSplit = Array.isArray(tx.categorySplits) && tx.categorySplits.some(s => Boolean(s.isReceivable));
                    const hasNestedReceivableItem = Array.isArray(tx.itemizedBreakdown) && tx.itemizedBreakdown.some(item => Boolean(item.isReceivable));
                    if (hasNestedReceivableSplit || hasNestedReceivableItem) {
                        throw new Error('Contact-funded ("Paid by Someone") expenses cannot include nested "Paid for someone" receivable splits.');
                    }
                    addContactRef(tx.userId, tx.paidByContactId);
                    continue;
                }

                addAccountRef(tx.userId, tx.accountId);
                if (tx.type === 'transfer') {
                    addAccountRef(tx.userId, tx.toAccountId);
                    if (tx.categorySplits) {
                        for (const split of tx.categorySplits) {
                            addAccountRef(tx.userId, split.toAccountId);
                        }
                    }
                }

                if (tx.contactId) {
                    addContactRef(tx.userId, tx.contactId);
                }
                if (tx.categorySplits && tx.categorySplits.length > 0) {
                    for (const split of tx.categorySplits) {
                        if (split.isReceivable && split.contactId) {
                            addContactRef(tx.userId, split.contactId);
                        }
                    }
                } else if (tx.itemizedBreakdown && tx.itemizedBreakdown.length > 0) {
                    for (const item of tx.itemizedBreakdown) {
                        if (item.isReceivable && item.assignedContactId) {
                            addContactRef(tx.userId, item.assignedContactId);
                        }
                    }
                }
            }

            // Read all account snapshots inside the transaction and verify leaf-account invariants
            const accountSnapshots = new Map<string, { exists: boolean; type?: Account['type']; name?: string; ref: DocumentReference }>();
            for (const [key, accRef] of uniqueAccountRefs.entries()) {
                const snap = await txn.get(accRef);
                assertLeafAccountSnap(snap, 'transaction');
                accountSnapshots.set(key, {
                    exists: snap.exists(),
                    type: snap.exists() ? (snap.data()?.type as Account['type'] | undefined) : undefined,
                    name: snap.exists() ? (snap.data()?.name as string | undefined) : undefined,
                    ref: accRef
                });
            }

            // Read all contact snapshots inside the transaction
            const contactSnapshots = new Map<string, { exists: boolean; name?: string; ref: DocumentReference }>();
            for (const [key, cRef] of uniqueContactRefs.entries()) {
                const snap = await txn.get(cRef);
                contactSnapshots.set(key, {
                    exists: snap.exists(),
                    name: snap.exists() ? (snap.data()?.name as string | undefined) : undefined,
                    ref: cRef
                });
            }

            // Assert all contact-funded expense contacts exist in Phase 1 before any writes
            for (const tx of transactions) {
                if (tx.paidByContactId) {
                    const cKey = `${tx.userId}:::${tx.paidByContactId}`;
                    const cSnap = contactSnapshots.get(cKey);
                    if (!cSnap || !cSnap.exists) {
                        throw new Error(`Selected contact (${tx.paidByContactName || tx.paidByContactId}) was not found.`);
                    }
                }
            }

            // Phase 2: All Writes & Balance Delta Aggregation
            const createdIds: string[] = [];
            const accountDeltas = new Map<string, { ref: DocumentReference; delta: number }>();
            const contactDeltas = new Map<string, { ref: DocumentReference; delta: number }>();

            const accumulateAccountDelta = (key: string, ref: DocumentReference, delta: number) => {
                const existing = accountDeltas.get(key);
                if (existing) {
                    existing.delta += delta;
                } else {
                    accountDeltas.set(key, { ref, delta });
                }
            };

            const accumulateContactDelta = (key: string, ref: DocumentReference, delta: number) => {
                const existing = contactDeltas.get(key);
                if (existing) {
                    existing.delta += delta;
                } else {
                    contactDeltas.set(key, { ref, delta });
                }
            };

            for (let i = 0; i < transactions.length; i++) {
                const tx = transactions[i];
                const preparedSettlement = preparedSettlements.get(i);

                // Intent 1: Inline Debt Settlement (#29)
                if (preparedSettlement) {
                    const createdId = applyDebtPaymentRecordInTx(txn, preparedSettlement, {
                        skipAccountDelta: true,
                        skipContactDelta: true
                    });
                    createdIds.push(createdId);

                    if (preparedSettlement.accRef && preparedSettlement.accountId && preparedSettlement.accDelta) {
                        const accKey = `${tx.userId}:::${preparedSettlement.accountId}`;
                        accumulateAccountDelta(accKey, preparedSettlement.accRef, preparedSettlement.accDelta);
                    }
                    if (preparedSettlement.contactRef && preparedSettlement.contactDelta !== 0) {
                        const targetContactId = preparedSettlement.contactRef.id;
                        const cKey = `${tx.userId}:::${targetContactId}`;
                        accumulateContactDelta(cKey, preparedSettlement.contactRef, preparedSettlement.contactDelta);
                    }
                    continue;
                }

                const newDocRef = doc(collection(db, 'users', tx.userId, 'transactions'));
                const getAccType = (accId: string) => accountSnapshots.get(`${tx.userId}:::${accId}`)?.type;
                const sourceAccInfo = tx.accountId ? accountSnapshots.get(`${tx.userId}:::${tx.accountId}`) : undefined;

                // Intent 1b: Contact-Funded Expense ("Paid by Someone", AGE-65 / #82)
                if (isContactFundedExpense(tx)) {
                    const cKey = `${tx.userId}:::${tx.paidByContactId!}`;
                    const cInfo = contactSnapshots.get(cKey);
                    const resolvedContactName = cInfo?.name || tx.paidByContactName || 'Contact';
                    const newDebtRef = doc(collection(db, 'users', tx.userId, 'debt_records'));

                    const debtPayload = cleanFirestoreData({
                        userId: tx.userId,
                        contactId: tx.paidByContactId!,
                        contactName: resolvedContactName,
                        transactionId: newDocRef.id,
                        isExpensePaidByContact: true,
                        type: 'payable' as DebtType,
                        amount: tx.amount,
                        amountSettled: 0,
                        remainingAmount: tx.amount,
                        status: 'pending' as const,
                        category: tx.category,
                        categoryId: tx.categoryId,
                        date: Timestamp.fromDate(tx.date),
                        notes: formatContactFundedDebtNotes(tx, resolvedContactName),
                        createdAt: Timestamp.now(),
                        updatedAt: Timestamp.now()
                    });
                    txn.set(newDebtRef, debtPayload);

                    if (cInfo && cInfo.exists) {
                        accumulateContactDelta(cKey, cInfo.ref, -tx.amount);
                    }

                    const ownSplits = tx.categorySplits && tx.categorySplits.length > 0
                        ? tx.categorySplits.map(s => ({ ...s, isReceivable: false }))
                        : undefined;
                    const cfRawPayload: Record<string, unknown> = {
                        ...tx,
                        type: 'expense',
                        account: formatPaidByAccountLabel(resolvedContactName),
                        paidByContactId: tx.paidByContactId!,
                        paidByContactName: resolvedContactName,
                        debtRecordId: newDebtRef.id,
                        ...(ownSplits ? { categorySplits: ownSplits } : {}),
                        date: Timestamp.fromDate(tx.date),
                        createdAt: Timestamp.now()
                    };
                    delete cfRawPayload.id;
                    delete cfRawPayload.accountId;
                    delete cfRawPayload.debtType;
                    delete cfRawPayload.contactId;
                    delete cfRawPayload.contactName;
                    delete cfRawPayload.toAccount;
                    delete cfRawPayload.toAccountId;
                    delete cfRawPayload.feeAmount;
                    delete cfRawPayload.feeCategory;
                    delete cfRawPayload.feeCategoryId;
                    delete cfRawPayload.feeTransactionId;
                    delete cfRawPayload.transferFeeParentId;
                    delete cfRawPayload.transferLegRole;

                    txn.set(newDocRef, cleanFirestoreData(cfRawPayload));
                    createdIds.push(newDocRef.id);
                    continue;
                }

                // Intent 2: Whole-Transaction Debt Creation
                const isWholeDebtIntent =
                    (tx.category === 'Debt / Receivable' || Boolean(tx.debtType)) &&
                    Boolean(tx.contactId) &&
                    !tx.debtRecordId &&
                    (!tx.categorySplits || tx.categorySplits.length === 0);

                if (isWholeDebtIntent) {
                    const debtDirection: DebtType = tx.debtType || (tx.type === 'income' ? 'payable' : 'receivable');
                    const canonicalTxType: 'income' | 'expense' = debtDirection === 'payable' ? 'income' : 'expense';
                    const newDebtRef = doc(collection(db, 'users', tx.userId, 'debt_records'));

                    const contactKey = `${tx.userId}:::${tx.contactId!}`;
                    const cSnap = contactSnapshots.get(contactKey);
                    const resolvedContactName = tx.contactName || cSnap?.name || 'Contact';

                    const debtPayload = cleanFirestoreData({
                        userId: tx.userId,
                        contactId: tx.contactId!,
                        contactName: resolvedContactName,
                        transactionId: newDocRef.id,
                        accountId: tx.accountId,
                        accountName: sourceAccInfo?.name || tx.account,
                        type: debtDirection,
                        amount: tx.amount,
                        amountSettled: 0,
                        remainingAmount: tx.amount,
                        status: 'pending',
                        notes: tx.note || tx.transactionDetails || (debtDirection === 'payable' ? `Borrowed from ${resolvedContactName}` : `Lent to ${resolvedContactName}`),
                        createdAt: Timestamp.fromDate(tx.date),
                        updatedAt: Timestamp.now()
                    });
                    txn.set(newDebtRef, debtPayload);

                    if (cSnap && cSnap.exists) {
                        const contactDelta = debtDirection === 'payable' ? -tx.amount : tx.amount;
                        accumulateContactDelta(contactKey, cSnap.ref, contactDelta);
                    }

                    const txForPersistence: Transaction = {
                        ...tx,
                        type: canonicalTxType,
                        category: 'Debt / Receivable',
                        debtType: debtDirection,
                        debtRecordId: newDebtRef.id,
                        contactName: resolvedContactName
                    };

                    const rawPayload: Record<string, unknown> = {
                        ...txForPersistence,
                        date: Timestamp.fromDate(tx.date),
                        createdAt: Timestamp.now()
                    };
                    delete rawPayload.id;
                    txn.set(newDocRef, cleanFirestoreData(rawPayload));
                    createdIds.push(newDocRef.id);

                    const txDeltas = getTransactionAccountDeltas(txForPersistence, getAccType, false);
                    for (const [accId, delta] of txDeltas.entries()) {
                        const accKey = `${tx.userId}:::${accId}`;
                        const accInfo = accountSnapshots.get(accKey);
                        if (accInfo && accInfo.exists) {
                            accumulateAccountDelta(accKey, accInfo.ref, delta);
                        }
                    }
                    continue;
                }

                // Intents 3, 4, 5: Split Debt (#28), Split Expense Receivables, Receipt Itemized Receivables,
                // Split Transfer (#28), Standard Transfer, and Standard / Split Expense & Income
                const clonedSplits = tx.categorySplits ? tx.categorySplits.map((split) => ({ ...split })) : undefined;
                const clonedItems = tx.itemizedBreakdown ? tx.itemizedBreakdown.map((item) => ({ ...item })) : undefined;
                const linkedDebtRecordIds: string[] = [];

                if (clonedSplits && clonedSplits.length > 0) {
                    for (const split of clonedSplits) {
                        if (split.isReceivable && split.contactId && split.amount > 0) {
                            const splitDebtType: DebtType = split.debtType || tx.debtType || 'receivable';
                            const debtRef = doc(collection(db, 'users', tx.userId, 'debt_records'));
                            split.debtRecordId = debtRef.id;
                            linkedDebtRecordIds.push(debtRef.id);

                            const contactKey = `${tx.userId}:::${split.contactId}`;
                            const cSnap = contactSnapshots.get(contactKey);
                            const resolvedContactName = split.contactName || cSnap?.name || 'Contact';
                            split.contactName = resolvedContactName;

                            const debtPayload = cleanFirestoreData({
                                userId: tx.userId,
                                contactId: split.contactId,
                                contactName: resolvedContactName,
                                transactionId: newDocRef.id,
                                accountId: tx.accountId,
                                accountName: sourceAccInfo?.name || tx.account,
                                isSplitItem: true,
                                type: splitDebtType,
                                amount: split.amount,
                                amountSettled: 0,
                                remainingAmount: split.amount,
                                status: 'pending',
                                notes: resolveSplitDebtNotesForCreate(split, {
                                    debtType: splitDebtType,
                                    merchant: tx.merchant,
                                    category: tx.category
                                }),
                                createdAt: Timestamp.now(),
                                updatedAt: Timestamp.now()
                            });
                            txn.set(debtRef, debtPayload);

                            if (cSnap && cSnap.exists) {
                                const contactDelta = splitDebtType === 'payable' ? -split.amount : split.amount;
                                accumulateContactDelta(contactKey, cSnap.ref, contactDelta);
                            }
                        }
                    }
                } else if (clonedItems && clonedItems.length > 0) {
                    for (const item of clonedItems) {
                        if (item.isReceivable && item.assignedContactId) {
                            const itemAmount = typeof item.proratedTotal === 'number' ? item.proratedTotal : item.price;
                            if (typeof itemAmount === 'number' && itemAmount > 0) {
                                const debtRef = doc(collection(db, 'users', tx.userId, 'debt_records'));
                                item.debtRecordId = debtRef.id;
                                linkedDebtRecordIds.push(debtRef.id);

                                const contactKey = `${tx.userId}:::${item.assignedContactId}`;
                                const cSnap = contactSnapshots.get(contactKey);
                                const resolvedContactName = item.assignedContactName || cSnap?.name || 'Contact';
                                item.assignedContactName = resolvedContactName;

                                const debtPayload = cleanFirestoreData({
                                    userId: tx.userId,
                                    contactId: item.assignedContactId,
                                    contactName: resolvedContactName,
                                    transactionId: newDocRef.id,
                                    accountId: tx.accountId,
                                    accountName: sourceAccInfo?.name || tx.account,
                                    isSplitItem: true,
                                    type: 'receivable',
                                    amount: itemAmount,
                                    amountSettled: 0,
                                    remainingAmount: itemAmount,
                                    status: 'pending',
                                    notes: `Receipt share at ${tx.merchant || 'Receipt'}: ${item.name}`,
                                    createdAt: Timestamp.now(),
                                    updatedAt: Timestamp.now()
                                });
                                txn.set(debtRef, debtPayload);

                                if (cSnap && cSnap.exists) {
                                    accumulateContactDelta(contactKey, cSnap.ref, itemAmount);
                                }
                            }
                        }
                    }
                }

                const hasTransferFee = tx.type === 'transfer' && (tx.feeAmount ?? 0) > 0;
                const feeDocRef = hasTransferFee
                    ? doc(collection(db, 'users', tx.userId, 'transactions'))
                    : null;
                const transferFeePlan = feeDocRef
                    ? planTransferFeeCreate(tx, newDocRef.id, feeDocRef.id)
                    : null;

                const rawPayload: Record<string, unknown> = {
                    ...tx,
                    ...(clonedSplits ? { categorySplits: clonedSplits } : {}),
                    ...(clonedItems ? { itemizedBreakdown: clonedItems } : {}),
                    ...(linkedDebtRecordIds.length > 0 ? { linkedDebtRecordIds } : {}),
                    date: Timestamp.fromDate(tx.date),
                    createdAt: Timestamp.now()
                };
                delete rawPayload.id;
                delete rawPayload.feeAmount;
                delete rawPayload.feeCategory;
                delete rawPayload.feeCategoryId;
                delete rawPayload.feeTransactionId;
                delete rawPayload.transferFeeParentId;
                delete rawPayload.transferLegRole;
                if (transferFeePlan?.parentPatch) {
                    Object.assign(rawPayload, transferFeePlan.parentPatch);
                }

                txn.set(newDocRef, cleanFirestoreData(rawPayload));
                createdIds.push(newDocRef.id);

                const txDeltas = getTransactionAccountDeltas(tx, getAccType, false);
                for (const [accId, delta] of txDeltas.entries()) {
                    const accKey = `${tx.userId}:::${accId}`;
                    const accInfo = accountSnapshots.get(accKey);
                    if (accInfo && accInfo.exists) {
                        accumulateAccountDelta(accKey, accInfo.ref, delta);
                    }
                }

                if (feeDocRef && transferFeePlan?.feeDoc) {
                    const feePayload: Record<string, unknown> = {
                        ...transferFeePlan.feeDoc,
                        date: toFirestoreTimestamp(transferFeePlan.feeDoc.date),
                        createdAt: Timestamp.now()
                    };
                    txn.set(feeDocRef, cleanFirestoreData(feePayload));

                    const feeDeltas = getTransactionAccountDeltas(transferFeePlan.feeDoc, getAccType, false);
                    for (const [accId, delta] of feeDeltas.entries()) {
                        const accKey = `${tx.userId}:::${accId}`;
                        const accInfo = accountSnapshots.get(accKey);
                        if (accInfo && accInfo.exists) {
                            accumulateAccountDelta(accKey, accInfo.ref, delta);
                        }
                    }
                }
            }

            // Apply accumulated balance updates per account and contact
            for (const { ref, delta } of accountDeltas.values()) {
                const roundedDelta = Math.round(delta * 100) / 100;
                if (roundedDelta !== 0) {
                    txn.update(ref, { balance: increment(roundedDelta) });
                }
            }
            for (const { ref, delta } of contactDeltas.values()) {
                const roundedDelta = Math.round(delta * 100) / 100;
                if (roundedDelta !== 0) {
                    txn.update(ref, {
                        currentBalance: increment(roundedDelta),
                        updatedAt: Timestamp.now()
                    });
                }
            }

            return createdIds;
        });
    } catch (error) {
        console.error("Error adding transactions batch: ", error);
        throw error;
    }
};

/**
 * @purpose Adds a single transaction, delegating to addTransactionsBatch for atomic multi-collection balance updates.
 *
 * @primitive Transaction (Domain: EXP)
 *
 * @param transaction Transaction entity to add.
 * @returns Created transaction document ID.
 */
export const addTransaction = async (transaction: Transaction): Promise<string> => {
    try {
        const [createdId] = await addTransactionsBatch([transaction]);
        return createdId;
    } catch (error) {
        console.error("Error adding transaction: ", error);
        throw error;
    }
};

/**
 * @purpose Atomically updates a transaction, rolling back previous account and debt balance impacts and applying new deltas.
 *          Supports multi-leg transfer splits (#28), split debt directionality (#28), and enforces settlement guards
 *          when linked split debts or whole-debt principals already have recorded settlement payments.
 *
 * @primitive Transaction (Domain: EXP)
 *
 * @invariant 1. Atomically reconciles previous and updated account balances (including 1-to-N transfer splits), debt records, and contact balances in a single runTransaction.
 * @invariant 2. Granular per-debt split reconciliation preserves settled split debts (amountSettled > 0.001) and non-split linkedDebtRecordIds while updating/creating/deleting unsettled splits and blocking settled whole-debt mutations or split expansion.
 *
 * @sideEffects Commits atomic Firestore runTransaction updating transactions, accounts, debt_records, and contacts.
 *
 * @param userId Target user UID.
 * @param transactionId Target transaction ID.
 * @param updates Partial transaction fields to update.
 */
export async function updateTransaction(
    userId: string,
    transactionId: string,
    updates: Partial<Transaction>
): Promise<void> {
    if (!userId) {
        throw new Error(`Cannot update transaction ${transactionId}: userId is required.`);
    }

    try {
        await runTransaction(db, async (txn) => {
            const txRef = doc(db, 'users', userId, 'transactions', transactionId);
            const txSnap = await txn.get(txRef);
            if (!txSnap.exists()) {
                throw new Error(`Transaction ${transactionId} not found`);
            }

            const oldTx = txSnap.data() as Transaction;
            assertSafeInvestmentTransactionUpdate(oldTx, updates);
            assertSafeTransferFeeTransactionUpdate(oldTx, updates);
            assertSafeEscrowTransactionUpdate(oldTx, updates);
            const isRepayment = isDebtRepaymentTransaction(oldTx);
            let preparedSettlementUpdate: PreparedDebtSettlementUpdate | null = null;

            if (isRepayment && oldTx.debtRecordId) {
                preparedSettlementUpdate = await prepareDebtPaymentUpdateInTx(txn, userId, oldTx, updates);
            }

            let existingFeeRef: DocumentReference | undefined;
            let existingFeeTx: Transaction | null = null;
            if (oldTx.feeTransactionId && !isTransferFeeLeg(oldTx)) {
                existingFeeRef = doc(db, 'users', userId, 'transactions', oldTx.feeTransactionId);
                const existingFeeSnap = await txn.get(existingFeeRef);
                if (existingFeeSnap.exists()) {
                    existingFeeTx = hydrateTransactionData(existingFeeSnap.id, existingFeeSnap.data()) as Transaction;
                }
            }

            // Merged values for new transaction state
            const newType = preparedSettlementUpdate ? preparedSettlementUpdate.canonicalTxType : (updates.type ?? oldTx.type);
            const newAmount = updates.amount ?? oldTx.amount;
            const isTransitioningToNonContactCategory =
                newType !== 'expense' ||
                updates.category === 'Debt / Receivable' ||
                updates.debtType !== undefined;
            const nextPaidByContactId = isTransitioningToNonContactCategory
                ? undefined
                : ('paidByContactId' in updates
                    ? (updates.paidByContactId || undefined)
                    : oldTx.paidByContactId);
            const isNextContactFunded = newType === 'expense' && Boolean(nextPaidByContactId);
            const newAccountId = isNextContactFunded
                ? undefined
                : ('accountId' in updates ? (updates.accountId || undefined) : oldTx.accountId);
            const newToAccountId = updates.toAccountId !== undefined ? updates.toAccountId : oldTx.toAccountId;

            // Collect all unique account IDs involved in either old or new transaction (including 1-to-N transfer splits and linked fee)
            const accountIds = new Set<string>();
            if (oldTx.accountId) accountIds.add(oldTx.accountId);
            if (oldTx.toAccountId) accountIds.add(oldTx.toAccountId);
            if (existingFeeTx?.accountId) accountIds.add(existingFeeTx.accountId);
            if (oldTx.categorySplits) {
                for (const split of oldTx.categorySplits) {
                    if (split.toAccountId) accountIds.add(split.toAccountId);
                }
            }
            if (newAccountId) accountIds.add(newAccountId);
            if (newToAccountId) accountIds.add(newToAccountId);
            if (updates.categorySplits) {
                for (const split of updates.categorySplits) {
                    if (split.toAccountId) accountIds.add(split.toAccountId);
                }
            }

            // Read all account snapshots inside transaction
            const accountSnaps = new Map<string, DocumentSnapshot>();
            for (const accId of accountIds) {
                const accRef = doc(db, 'users', userId, 'accounts', accId);
                const snap = await txn.get(accRef);
                accountSnaps.set(accId, snap);
            }

            // Verify leaf account invariant on new/updated accounts
            if (newAccountId && accountSnaps.has(newAccountId)) {
                assertLeafAccountSnap(accountSnaps.get(newAccountId)!, 'transaction source account');
            }
            if (newType === 'transfer' && newToAccountId && accountSnaps.has(newToAccountId)) {
                assertLeafAccountSnap(accountSnaps.get(newToAccountId)!, 'transfer destination account');
            }
            if (newType === 'transfer' && updates.categorySplits) {
                for (const split of updates.categorySplits) {
                    if (split.toAccountId && accountSnaps.has(split.toAccountId)) {
                        assertLeafAccountSnap(accountSnaps.get(split.toAccountId)!, 'split transfer destination account');
                    }
                }
            }

            // Linked whole debt doc read if present
            let linkedDebtRef: DocumentReference | undefined;
            let linkedDebtData: DebtRecord | undefined;
            let linkedDebtContactRef: DocumentReference | undefined;
            let linkedDebtContactExists = false;
            let linkedDebtContactName: string | undefined;
            if (oldTx.debtRecordId) {
                linkedDebtRef = doc(db, 'users', userId, 'debt_records', oldTx.debtRecordId);
                const lSnap = await txn.get(linkedDebtRef);
                if (lSnap.exists()) {
                    linkedDebtData = lSnap.data() as DebtRecord;
                    const cId = linkedDebtData.contactId || oldTx.contactId || oldTx.paidByContactId;
                    if (cId) {
                        linkedDebtContactRef = doc(db, 'users', userId, 'contacts', cId);
                        const cSnap = await txn.get(linkedDebtContactRef);
                        linkedDebtContactExists = cSnap.exists();
                        linkedDebtContactName = cSnap.exists() ? (cSnap.data()?.name as string | undefined) : undefined;
                    }
                }
            }

            // Guard 2: Whole-Debt Principal Lock Guard (skip for contact-funded expenses handled by planContactFundedExpenseUpdate)
            if (linkedDebtData && !isRepayment && !isContactFundedExpense(oldTx) && (linkedDebtData.amountSettled || 0) > 0.001) {
                if (updates.amount !== undefined && Math.abs(newAmount - oldTx.amount) > 0.005) {
                    throw new Error('Cannot modify principal amount of a debt transaction that already has recorded settlement payments.');
                }
                if (updates.accountId !== undefined && updates.accountId !== oldTx.accountId) {
                    throw new Error('Cannot modify linked account of a debt transaction that already has recorded settlement payments.');
                }
                if (updates.debtType !== undefined && updates.debtType !== (oldTx.debtType || linkedDebtData.type)) {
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

            let newContactRef: DocumentReference | undefined;
            const effectiveOldContactId = linkedDebtData?.contactId || oldTx.contactId || oldTx.paidByContactId;
            if (updates.contactId && updates.contactId !== effectiveOldContactId) {
                newContactRef = doc(db, 'users', userId, 'contacts', updates.contactId);
                await txn.get(newContactRef);
            }

            let nextPaidByContactRef: DocumentReference | undefined;
            let resolvedPaidByContactName: string | undefined;
            if (isNextContactFunded && nextPaidByContactId) {
                if (linkedDebtContactRef && nextPaidByContactId === effectiveOldContactId) {
                    if (!linkedDebtContactExists) {
                        throw new Error(`Selected contact (${updates.paidByContactName || oldTx.paidByContactName || nextPaidByContactId}) was not found.`);
                    }
                    nextPaidByContactRef = linkedDebtContactRef;
                    resolvedPaidByContactName = linkedDebtContactName || updates.paidByContactName || oldTx.paidByContactName || 'Contact';
                } else {
                    nextPaidByContactRef = doc(db, 'users', userId, 'contacts', nextPaidByContactId);
                    const nextPaidBySnap = await txn.get(nextPaidByContactRef);
                    if (!nextPaidBySnap.exists()) {
                        throw new Error(`Selected contact (${updates.paidByContactName || nextPaidByContactId}) was not found.`);
                    }
                    resolvedPaidByContactName = (nextPaidBySnap.data()?.name as string | undefined) || updates.paidByContactName || 'Contact';
                }
            }

            const contactFundedPlan = planContactFundedExpenseUpdate({
                oldTx: { ...oldTx, id: transactionId },
                updates,
                newType,
                newAmount,
                nextPaidByContactId,
                resolvedPaidByContactName,
                linkedDebt: linkedDebtData || null
            });

            // Read all existing linked split debt records and deduplicated contact snapshots in Phase 1
            const oldSplitDebtRefs = new Map<string, DocumentReference>();
            const oldSplitDebtSnapshots: ExistingSplitDebtSnapshot[] = [];
            const splitContactSnapshots = new Map<string, { ref: DocumentReference; exists: boolean; name?: string }>();

            /**
             * @purpose Reads and caches a unique split contact snapshot inside the active Firestore transaction.
             */
            const readSplitContact = async (contactId?: string) => {
                if (!contactId || splitContactSnapshots.has(contactId)) return;
                const cRef = doc(db, 'users', userId, 'contacts', contactId);
                const cSnap = await txn.get(cRef);
                splitContactSnapshots.set(contactId, {
                    ref: cRef,
                    exists: cSnap.exists(),
                    name: cSnap.exists() ? (cSnap.data()?.name as string | undefined) : undefined
                });
            };

            if (!isRepayment && oldTx.linkedDebtRecordIds && oldTx.linkedDebtRecordIds.length > 0) {
                for (const lId of oldTx.linkedDebtRecordIds) {
                    if (oldSplitDebtRefs.has(lId)) continue;
                    const lRef = doc(db, 'users', userId, 'debt_records', lId);
                    const lSnap = await txn.get(lRef);
                    if (lSnap.exists()) {
                        const lData = lSnap.data() as DebtRecord;
                        oldSplitDebtRefs.set(lId, lRef);
                        oldSplitDebtSnapshots.push({ id: lId, debtData: lData });
                        await readSplitContact(lData.contactId);
                    }
                }
            }

            if (!isRepayment && updates.categorySplits) {
                for (const split of updates.categorySplits) {
                    if (split.isReceivable && split.contactId) {
                        await readSplitContact(split.contactId);
                    }
                }
            }

            const resolvedContactNames: Record<string, string> = {};
            for (const [cId, info] of splitContactSnapshots.entries()) {
                if (info.name) resolvedContactNames[cId] = info.name;
            }
            const resolvedAccountName = newAccountId
                ? (accountSnaps.get(newAccountId)?.data()?.name as string | undefined) || updates.account || oldTx.account
                : (updates.account || oldTx.account);

            const splitPlan = planSplitDebtReconciliation({
                oldTx,
                updates,
                oldSplitDebtItems: oldSplitDebtSnapshots,
                isRepayment,
                resolvedContactNames,
                resolvedAccountName
            });

            // Calculate balance deltas for all touched accounts (including 1-to-N transfer splits)
            const getAccType = (accId: string) => accountSnaps.get(accId)?.data()?.type as Account['type'] | undefined;
            const deltas = new Map<string, number>();
            const applyDelta = (accId: string, delta: number) => {
                deltas.set(accId, (deltas.get(accId) || 0) + delta);
            };

            const revertDeltas = getTransactionAccountDeltas(oldTx, getAccType, true);
            for (const [accId, revertDelta] of revertDeltas.entries()) {
                applyDelta(accId, revertDelta);
            }

            const mergedNewTx = {
                type: newType,
                amount: newAmount,
                accountId: newAccountId,
                toAccountId: newToAccountId,
                categorySplits: splitPlan.shouldDeleteCategorySplitsField
                    ? undefined
                    : (splitPlan.reconciledSplits ?? oldTx.categorySplits)
            };
            const forwardDeltas = getTransactionAccountDeltas(mergedNewTx, getAccType, false);
            for (const [accId, forwardDelta] of forwardDeltas.entries()) {
                applyDelta(accId, forwardDelta);
            }

            const newFeeDocRef = doc(collection(db, 'users', userId, 'transactions'));
            const resolvedToAccountName = newToAccountId
                ? (accountSnaps.get(newToAccountId)?.data()?.name as string | undefined) || updates.toAccount || oldTx.toAccount
                : (updates.toAccount !== undefined ? updates.toAccount : oldTx.toAccount);

            const feePlan = !isTransferFeeLeg(oldTx)
                ? planTransferFeeUpdate({
                    parentTxId: transactionId,
                    oldTx,
                    updates,
                    newType,
                    mergedParentTx: {
                        ...oldTx,
                        ...updates,
                        type: newType,
                        amount: newAmount,
                        account: resolvedAccountName,
                        accountId: newAccountId,
                        toAccount: resolvedToAccountName,
                        toAccountId: newToAccountId,
                        categorySplits: mergedNewTx.categorySplits
                    },
                    existingFeeTx,
                    newFeeDocId: newFeeDocRef.id
                })
                : null;

            if (feePlan?.feeToRevert) {
                const revFeeDeltas = getTransactionAccountDeltas(feePlan.feeToRevert, getAccType, true);
                for (const [accId, revDelta] of revFeeDeltas.entries()) {
                    applyDelta(accId, revDelta);
                }
            }
            if (feePlan?.feeToApply) {
                const fwdFeeDeltas = getTransactionAccountDeltas(feePlan.feeToApply, getAccType, false);
                for (const [accId, fwdDelta] of fwdFeeDeltas.entries()) {
                    applyDelta(accId, fwdDelta);
                }
            }

            // Accumulate contact balance deltas to avoid duplicate updates per contact
            const contactDeltas = new Map<string, { ref: DocumentReference; delta: number }>();
            const applyContactDelta = (contactId: string, ref: DocumentReference | undefined, delta: number) => {
                if (!ref || delta === 0) return;
                const existing = contactDeltas.get(contactId);
                if (existing) {
                    existing.delta += delta;
                } else {
                    contactDeltas.set(contactId, { ref, delta });
                }
            };

            // --- Phase 2: Writes ---
            const reconciledSplitsPayload = splitPlan.reconciledSplits
                ? splitPlan.reconciledSplits.map(s => ({ ...s }))
                : undefined;
            const rawPayload: Record<string, unknown> = {
                ...updates,
                ...(reconciledSplitsPayload ? { categorySplits: reconciledSplitsPayload } : {})
            };
            if (
                splitPlan.mode === 'preserve_non_split' ||
                splitPlan.mode === 'noop' ||
                splitPlan.mode === 'sync_account_only'
            ) {
                delete rawPayload.categorySplits;
            }
            if (updates.date) {
                rawPayload.date = Timestamp.fromDate(updates.date);
            }
            delete rawPayload.id;
            delete rawPayload.userId; // Enforce immutable userId for security rules

            if (oldTx.type === 'transfer' && (newType !== 'transfer' || (reconciledSplitsPayload && reconciledSplitsPayload.length > 0))) {
                rawPayload.toAccount = deleteField();
                rawPayload.toAccountId = deleteField();
            }

            if ('transactionDetails' in updates && updates.transactionDetails === undefined) {
                rawPayload.transactionDetails = deleteField();
            }
            if ('note' in updates && updates.note === undefined) {
                rawPayload.note = deleteField();
            }
            if ('merchant' in updates && updates.merchant === undefined) {
                rawPayload.merchant = deleteField();
            }
            if (splitPlan.shouldDeleteItemizedBreakdownField) {
                rawPayload.itemizedBreakdown = deleteField();
            }

            if (!isTransferFeeLeg(oldTx)) {
                delete rawPayload.feeAmount;
                delete rawPayload.feeCategory;
                delete rawPayload.feeCategoryId;
                delete rawPayload.feeTransactionId;
                delete rawPayload.transferFeeParentId;
                delete rawPayload.transferLegRole;

                if (feePlan?.clearParentFeeFields) {
                    rawPayload.feeTransactionId = deleteField();
                    rawPayload.feeAmount = deleteField();
                    rawPayload.feeCategory = deleteField();
                    rawPayload.feeCategoryId = deleteField();
                } else if (feePlan?.parentFeePatch) {
                    rawPayload.feeTransactionId = feePlan.parentFeePatch.feeTransactionId;
                    rawPayload.feeAmount = feePlan.parentFeePatch.feeAmount;
                    rawPayload.feeCategory = feePlan.parentFeePatch.feeCategory;
                    if (feePlan.parentFeePatch.feeCategoryId) {
                        rawPayload.feeCategoryId = feePlan.parentFeePatch.feeCategoryId;
                    } else if (feePlan.deleteFeeCategoryIdField) {
                        rawPayload.feeCategoryId = deleteField();
                    }
                }
            }

            if (preparedSettlementUpdate) {
                rawPayload.type = preparedSettlementUpdate.canonicalTxType;
                rawPayload.category = 'Debt Repayment';
                rawPayload.debtRecordId = oldTx.debtRecordId;
                rawPayload.debtPaymentId = oldTx.debtPaymentId;
                rawPayload.debtType = preparedSettlementUpdate.debtData.type;
                rawPayload.contactId = preparedSettlementUpdate.debtData.contactId;
                rawPayload.contactName = preparedSettlementUpdate.debtData.contactName;
            }

            // Granular per-debt split reconciliation writes
            if (splitPlan.mode === 'reconcile_splits' || splitPlan.mode === 'sync_account_only') {
                // 1. Delete removed unsettled split debts
                for (const delOp of splitPlan.delete) {
                    const debtRef = oldSplitDebtRefs.get(delOp.debtRecordId);
                    if (debtRef) {
                        txn.delete(debtRef);
                    }
                }

                // 2. Sync optional explicit note changes on preserved settled splits (zero write if unchanged)
                for (const presOp of splitPlan.preserve) {
                    if (presOp.notesUpdate !== undefined) {
                        const debtRef = oldSplitDebtRefs.get(presOp.debtRecordId);
                        if (debtRef) {
                            txn.update(debtRef, cleanFirestoreData({
                                notes: presOp.notesUpdate,
                                updatedAt: Timestamp.now()
                            }));
                        }
                    }
                }

                // 3. Update modified unsettled split debts in-place (preserving debtRecordId, createdAt, dueDate, /debts notes)
                for (const updOp of splitPlan.updateInPlace) {
                    const debtRef = oldSplitDebtRefs.get(updOp.debtRecordId);
                    if (debtRef) {
                        txn.update(debtRef, cleanFirestoreData({
                            ...updOp.fields,
                            updatedAt: Timestamp.now()
                        }));
                    }
                }

                // 4. Create brand-new split debt records and stamp their generated IDs onto reconciledSplitsPayload
                const createdDebtIds: string[] = [];
                for (const createOp of splitPlan.create) {
                    const newDebtRef = doc(collection(db, 'users', userId, 'debt_records'));
                    createdDebtIds.push(newDebtRef.id);
                    if (reconciledSplitsPayload && reconciledSplitsPayload[createOp.splitIndex]) {
                        reconciledSplitsPayload[createOp.splitIndex].debtRecordId = newDebtRef.id;
                    }

                    const debtPayload = cleanFirestoreData({
                        userId,
                        contactId: createOp.fields.contactId,
                        contactName: createOp.fields.contactName,
                        transactionId,
                        accountId: createOp.fields.accountId,
                        accountName: createOp.fields.accountName,
                        isSplitItem: true,
                        type: createOp.fields.type,
                        amount: createOp.fields.amount,
                        amountSettled: 0,
                        remainingAmount: createOp.fields.amount,
                        status: 'pending',
                        notes: createOp.fields.notes,
                        createdAt: Timestamp.now(),
                        updatedAt: Timestamp.now()
                    });
                    txn.set(newDebtRef, debtPayload);
                }

                // 5. Apply planner-computed aggregated contact balance deltas (only for existing contact docs)
                for (const [contactId, delta] of Object.entries(splitPlan.contactDeltas)) {
                    const cInfo = splitContactSnapshots.get(contactId);
                    if (cInfo?.exists) {
                        applyContactDelta(contactId, cInfo.ref, delta);
                    }
                }

                // 6. Synchronize parent transaction categorySplits & linkedDebtRecordIds fields
                if (splitPlan.shouldDeleteCategorySplitsField) {
                    rawPayload.categorySplits = deleteField();
                }
                if (splitPlan.shouldUpdateLinkedDebtIdsField) {
                    const finalLinkedIds = [...splitPlan.keptDebtRecordIds, ...createdDebtIds];
                    rawPayload.linkedDebtRecordIds = finalLinkedIds.length > 0 ? finalLinkedIds : deleteField();
                }
            }

            // Apply contact-funded expense reconciliation plan (AGE-65 / #82)
            if (contactFundedPlan.mode !== 'noop') {
                if (contactFundedPlan.deleteAccountIdField) {
                    rawPayload.accountId = deleteField();
                }
                if (contactFundedPlan.deletePaidByFields) {
                    rawPayload.paidByContactId = deleteField();
                    rawPayload.paidByContactName = deleteField();
                }
                if (contactFundedPlan.deleteDebtRecordIdField) {
                    rawPayload.debtRecordId = deleteField();
                }

                if (contactFundedPlan.mode === 'stay_contact_funded' || contactFundedPlan.mode === 'flip_account_to_contact') {
                    rawPayload.paidByContactId = nextPaidByContactId;
                    rawPayload.paidByContactName = resolvedPaidByContactName;
                    rawPayload.account = formatPaidByAccountLabel(resolvedPaidByContactName);
                    if (oldTx.debtType !== undefined) {
                        rawPayload.debtType = deleteField();
                    } else {
                        delete rawPayload.debtType;
                    }
                    if (oldTx.contactId !== undefined) {
                        rawPayload.contactId = deleteField();
                    } else {
                        delete rawPayload.contactId;
                    }
                    if (oldTx.contactName !== undefined) {
                        rawPayload.contactName = deleteField();
                    } else {
                        delete rawPayload.contactName;
                    }
                }

                if (contactFundedPlan.debtAction === 'create' && contactFundedPlan.debtCreatePayload) {
                    const newContactDebtRef = doc(collection(db, 'users', userId, 'debt_records'));
                    const createData = contactFundedPlan.debtCreatePayload;
                    txn.set(newContactDebtRef, cleanFirestoreData({
                        ...createData,
                        transactionId,
                        date: createData.date ? toFirestoreTimestamp(createData.date) : Timestamp.now(),
                        createdAt: Timestamp.now(),
                        updatedAt: Timestamp.now()
                    }));
                    rawPayload.debtRecordId = newContactDebtRef.id;
                } else if (contactFundedPlan.debtAction === 'update' && linkedDebtRef && contactFundedPlan.debtUpdates) {
                    const upd = contactFundedPlan.debtUpdates;
                    txn.update(linkedDebtRef, cleanFirestoreData({
                        ...upd,
                        ...(upd.date !== undefined ? { date: toFirestoreTimestamp(upd.date) } : {}),
                        updatedAt: Timestamp.now()
                    }));
                } else if (contactFundedPlan.debtAction === 'delete' && linkedDebtRef) {
                    txn.delete(linkedDebtRef);
                }

                for (const [cId, cDelta] of Object.entries(contactFundedPlan.contactDeltas)) {
                    const targetRef = cId === nextPaidByContactId
                        ? nextPaidByContactRef
                        : (cId === effectiveOldContactId && linkedDebtContactExists ? linkedDebtContactRef : undefined);
                    applyContactDelta(cId, targetRef, cDelta);
                }
            }

            // Update or synchronize linked whole-debt record
            if (linkedDebtRef && linkedDebtData && oldTx.category === 'Debt / Receivable' && !isRepayment) {
                const stayedWholeDebt = (updates.category === undefined || updates.category === 'Debt / Receivable') &&
                    (!reconciledSplitsPayload || reconciledSplitsPayload.length === 0);

                if (!stayedWholeDebt) {
                    txn.delete(linkedDebtRef);
                    if (linkedDebtContactRef && effectiveOldContactId) {
                        const revDelta = linkedDebtData.type === 'receivable' ? -oldTx.amount : oldTx.amount;
                        applyContactDelta(effectiveOldContactId, linkedDebtContactRef, revDelta);
                    }
                    if (contactFundedPlan.debtAction !== 'create') {
                        rawPayload.debtRecordId = deleteField();
                    }
                    if (updates.category !== 'Debt / Receivable') {
                        rawPayload.debtType = deleteField();
                        rawPayload.contactId = deleteField();
                        rawPayload.contactName = deleteField();
                    }
                } else {
                    const effectiveNewAmount = typeof newAmount === 'number' ? newAmount : oldTx.amount;
                    const diff = effectiveNewAmount - oldTx.amount;
                    const newRem = Math.max(0, (linkedDebtData.remainingAmount ?? linkedDebtData.amount) + diff);
                    const targetType: DebtType = updates.debtType || linkedDebtData.type;
                    const debtUpdates: Record<string, unknown> = {
                        amount: effectiveNewAmount,
                        remainingAmount: newRem,
                        type: targetType,
                        updatedAt: Timestamp.now()
                    };
                    if (updates.contactId) {
                        debtUpdates.contactId = updates.contactId;
                        debtUpdates.contactName = updates.contactName || linkedDebtData.contactName;
                    }
                    if (newAccountId) {
                        debtUpdates.accountId = newAccountId;
                        debtUpdates.accountName = updates.account || oldTx.account;
                    }
                    if (updates.note !== undefined) {
                        debtUpdates.notes = updates.note;
                    }
                    txn.update(linkedDebtRef, debtUpdates);

                    const oldContactImpact = linkedDebtData.type === 'receivable'
                        ? (linkedDebtData.remainingAmount ?? oldTx.amount)
                        : -(linkedDebtData.remainingAmount ?? oldTx.amount);

                    if (!updates.contactId || updates.contactId === effectiveOldContactId) {
                        if (linkedDebtContactRef && effectiveOldContactId) {
                            const newContactImpact = targetType === 'receivable' ? newRem : -newRem;
                            applyContactDelta(effectiveOldContactId, linkedDebtContactRef, newContactImpact - oldContactImpact);
                        }
                    } else {
                        if (linkedDebtContactRef && effectiveOldContactId) {
                            applyContactDelta(effectiveOldContactId, linkedDebtContactRef, -oldContactImpact);
                        }
                        if (newContactRef && updates.contactId) {
                            const newContactImpact = targetType === 'receivable' ? newRem : -newRem;
                            applyContactDelta(updates.contactId, newContactRef, newContactImpact);
                        }
                    }
                }
            }

            const payload = cleanFirestoreData(rawPayload);
            txn.update(txRef, payload);

            if (feePlan?.action === 'create_fee' && feePlan.feeDocToCreate) {
                const newFeePayload: Record<string, unknown> = {
                    ...feePlan.feeDocToCreate,
                    date: toFirestoreTimestamp(feePlan.feeDocToCreate.date),
                    createdAt: Timestamp.now()
                };
                txn.set(newFeeDocRef, cleanFirestoreData(newFeePayload));
            } else if (feePlan?.action === 'update_fee' && existingFeeRef && feePlan.feeDocPatch) {
                const feePatchPayload: Record<string, unknown> = {
                    ...feePlan.feeDocPatch,
                    ...(feePlan.feeDocPatch.date !== undefined
                        ? { date: toFirestoreTimestamp(feePlan.feeDocPatch.date) }
                        : {}),
                    ...(feePlan.deleteFeeCategoryIdField ? { categoryId: deleteField() } : {})
                };
                txn.update(existingFeeRef, cleanFirestoreData(feePatchPayload));
            } else if (feePlan?.action === 'delete_fee' && existingFeeRef) {
                txn.delete(existingFeeRef);
            }

            if (preparedSettlementUpdate) {
                applyDebtPaymentUpdateInTx(txn, preparedSettlementUpdate);
            }

            // Update balances for accounts with net non-zero deltas
            for (const [accId, delta] of deltas.entries()) {
                const roundedDelta = Math.round(delta * 100) / 100;
                if (roundedDelta !== 0 && accountSnaps.get(accId)?.exists()) {
                    const accRef = doc(db, 'users', userId, 'accounts', accId);
                    txn.update(accRef, { balance: increment(roundedDelta) });
                }
            }

            // Apply aggregated contact balance deltas
            for (const { ref, delta } of contactDeltas.values()) {
                const roundedDelta = Math.round(delta * 100) / 100;
                if (roundedDelta !== 0) {
                    txn.update(ref, {
                        currentBalance: increment(roundedDelta),
                        updatedAt: Timestamp.now()
                    });
                }
            }
        });
    } catch (error) {
        console.error("Error updating transaction: ", error);
        throw error;
    }
}

/**
 * @purpose Prepared atomic reversal payload for symmetrically deleting a linked transfer + transfer fee pair.
 */
export interface PreparedTransferFeeReversal {
    deleteTransactionRefs: DocumentReference[];
    accountUpdates: Array<{ ref: DocumentReference; delta: number }>;
}

/**
 * @purpose Prepares symmetric atomic deletion and account balance reversal inside an active Firestore transaction
 *          when deleting either leg of a transfer + fee pair, returning null for legacy L1–L4 transfers without FKs.
 *
 * @primitive PreparedTransferFeeReversal (Domain: EXP)
 * @invariant Executes Firestore reads only; checks sibling existence to avoid double-refunds on stale FKs.
 * @sideEffects Reads sibling transaction and all touched account snapshots inside `txn`.
 */
export const prepareTransferFeeReversalInTx = async (
    txn: FirestoreTransaction,
    userId: string,
    triggeringTxId: string,
    txData: Transaction
): Promise<PreparedTransferFeeReversal | null> => {
    if (!txData.feeTransactionId && !txData.transferFeeParentId) {
        return null;
    }

    const siblingTxId = isTransferFeeLeg(txData)
        ? txData.transferFeeParentId
        : txData.feeTransactionId;

    let siblingTx: Transaction | null = null;
    if (siblingTxId && siblingTxId !== triggeringTxId) {
        const siblingSnap = await txn.get(doc(db, 'users', userId, 'transactions', siblingTxId));
        if (siblingSnap.exists()) {
            siblingTx = hydrateTransactionData(siblingSnap.id, siblingSnap.data()) as Transaction;
        }
    }

    const accountIds = new Set<string>();
    const collectAccountIds = (tx: Transaction | null) => {
        if (!tx) return;
        if (tx.accountId) accountIds.add(tx.accountId);
        if (tx.type === 'transfer') {
            if (tx.toAccountId) accountIds.add(tx.toAccountId);
            if (tx.categorySplits) {
                for (const split of tx.categorySplits) {
                    if (split.toAccountId) accountIds.add(split.toAccountId);
                }
            }
        }
    };
    collectAccountIds(txData);
    collectAccountIds(siblingTx);

    const accountSnaps = new Map<string, DocumentSnapshot>();
    for (const accId of accountIds) {
        const accRef = doc(db, 'users', userId, 'accounts', accId);
        accountSnaps.set(accId, await txn.get(accRef));
    }

    const deletePlan = planTransferFeeDelete({
        triggeringTxId,
        triggeringTx: txData,
        siblingTxId,
        siblingTx,
        getAccountType: (accId) => accountSnaps.get(accId)?.data()?.type as Account['type'] | undefined
    });

    const deleteTransactionRefs = deletePlan.deleteTransactionIds.map((id) =>
        doc(db, 'users', userId, 'transactions', id)
    );

    const accountUpdates: Array<{ ref: DocumentReference; delta: number }> = [];
    for (const [accId, delta] of deletePlan.accountDeltas.entries()) {
        const snap = accountSnaps.get(accId);
        if (delta !== 0 && snap?.exists()) {
            accountUpdates.push({ ref: snap.ref, delta });
        }
    }

    return {
        deleteTransactionRefs,
        accountUpdates
    };
};

/**
 * @purpose Applies a prepared transfer + fee reversal during Phase 2 (Writes) of a transaction deletion.
 *
 * @primitive PreparedTransferFeeReversal (Domain: EXP)
 * @sideEffects Deletes existing linked leg(s) and applies single aggregated balance increment per touched account.
 */
export const applyTransferFeeReversalInTx = (
    txn: FirestoreTransaction,
    reversal: PreparedTransferFeeReversal | null
): void => {
    if (!reversal) return;

    for (const txRef of reversal.deleteTransactionRefs) {
        txn.delete(txRef);
    }

    for (const { ref, delta } of reversal.accountUpdates) {
        const roundedDelta = Math.round(delta * 100) / 100;
        if (roundedDelta !== 0) {
            txn.update(ref, { balance: increment(roundedDelta) });
        }
    }
};

/**
 * @purpose Atomically deletes a transaction and rolls back its balance deltas across accounts (including 1-to-N transfer splits),
 *          contacts, and linked debts.
 *
 * @primitive Transaction (Domain: EXP)
 *
 * @sideEffects Commits atomic Firestore runTransaction deleting transaction and linked debt records, updating accounts and contacts.
 *
 * @param userId Target user UID.
 * @param transactionId Target transaction document ID to delete.
 */
export const deleteTransaction = async (userId: string, transactionId: string): Promise<void> => {
    try {
        await runTransaction(db, async (txn) => {
            const docRef = doc(db, 'users', userId, 'transactions', transactionId);
            const snap = await txn.get(docRef);
            if (!snap.exists()) {
                return;
            }

            const data = snap.data() as Transaction;
            const isRepayment = isDebtRepaymentTransaction(data);
            let preparedSettlementReversal: PreparedDebtSettlementReversal | null = null;
            const preparedInvestmentReversal: PreparedInvestmentReversal | null =
                await prepareInvestmentReversalInTx(txn, userId, transactionId, data);
            const preparedTransferFeeReversal: PreparedTransferFeeReversal | null =
                !preparedInvestmentReversal && !isRepayment
                    ? await prepareTransferFeeReversalInTx(txn, userId, transactionId, data)
                    : null;

            if (isRepayment && data.debtRecordId) {
                preparedSettlementReversal = await prepareDebtPaymentReversalInTx(txn, userId, {
                    debtRecordId: data.debtRecordId,
                    paymentId: data.debtPaymentId,
                    transactionId,
                    txData: data
                });
            }

            // Phase 1: Reads (all accounts touched by standard, 1-to-1, or 1-to-N split transfers)
            const accountIds = new Set<string>();
            if (data.accountId) accountIds.add(data.accountId);
            if (data.type === 'transfer') {
                if (data.toAccountId) accountIds.add(data.toAccountId);
                if (data.categorySplits) {
                    for (const split of data.categorySplits) {
                        if (split.toAccountId) accountIds.add(split.toAccountId);
                    }
                }
            }

            const accountSnaps = new Map<string, DocumentSnapshot>();
            if (!preparedSettlementReversal && !preparedInvestmentReversal && !preparedTransferFeeReversal) {
                for (const accId of accountIds) {
                    const accRef = doc(db, 'users', userId, 'accounts', accId);
                    accountSnaps.set(accId, await txn.get(accRef));
                }
            }

            // Linked whole debt record
            let debtRef: DocumentReference | undefined;
            let debtData: DebtRecord | undefined;
            let debtContactRef: DocumentReference | undefined;
            let paymentRef: DocumentReference | undefined;
            if (data.debtPaymentId) {
                paymentRef = doc(db, 'users', userId, 'debt_payments', data.debtPaymentId);
                await txn.get(paymentRef);
            }

            if (data.debtRecordId) {
                debtRef = doc(db, 'users', userId, 'debt_records', data.debtRecordId);
                const debtSnap = await txn.get(debtRef);
                if (debtSnap.exists()) {
                    debtData = debtSnap.data() as DebtRecord;
                    const cId = debtData.contactId || data.contactId || data.paidByContactId;
                    if (cId) {
                        debtContactRef = doc(db, 'users', userId, 'contacts', cId);
                        await txn.get(debtContactRef);
                    }
                }
            }

            // Linked split receivables / payables
            const linkedDebtItems: Array<{
                debtRef: DocumentReference;
                debtData: DebtRecord;
                contactRef?: DocumentReference;
            }> = [];
            if (data.linkedDebtRecordIds && data.linkedDebtRecordIds.length > 0) {
                for (const lId of data.linkedDebtRecordIds) {
                    const lRef = doc(db, 'users', userId, 'debt_records', lId);
                    const lSnap = await txn.get(lRef);
                    if (lSnap.exists()) {
                        const lData = lSnap.data() as DebtRecord;
                        let lContactRef: DocumentReference | undefined;
                        if (lData.contactId) {
                            const candidateContactRef = doc(db, 'users', userId, 'contacts', lData.contactId);
                            const candidateContactSnap = await txn.get(candidateContactRef);
                            if (candidateContactSnap.exists()) {
                                lContactRef = candidateContactRef;
                            }
                        }
                        linkedDebtItems.push({ debtRef: lRef, debtData: lData, contactRef: lContactRef });
                    }
                }
            }

            // Guard before writes
            if (!preparedSettlementReversal && debtRef && debtData && !isRepayment) {
                if ((debtData.amountSettled || 0) > 0.001) {
                    throw new Error('Cannot delete a debt transaction that has existing settlement payments. Please delete or revert the settlement payments first.');
                }
            }
            for (const item of linkedDebtItems) {
                if ((item.debtData.amountSettled || 0) > 0.001) {
                    if (data.escrowEntryType === 'bill_drawdown') {
                        throw new Error(`Cannot delete subscription master bill: linked shortfall debt for ${item.debtData.contactName || 'contact'} has existing settlement payments. Please revert the settlement payments first.`);
                    }
                    throw new Error(`Cannot delete split transaction: linked debt for ${item.debtData.contactName || 'contact'} has existing settlement payments. Please delete the settlements first.`);
                }
            }

            // Linked subscription escrow reversal
            const escrowReversal = await prepareEscrowReversalInTx(txn, userId, data);

            // Phase 2: Writes
            applyEscrowReversalInTx(txn, escrowReversal);

            if (preparedInvestmentReversal) {
                applyInvestmentReversalInTx(txn, preparedInvestmentReversal);
            } else if (preparedSettlementReversal) {
                applyDebtPaymentReversalInTx(txn, preparedSettlementReversal);
            } else if (preparedTransferFeeReversal) {
                applyTransferFeeReversalInTx(txn, preparedTransferFeeReversal);
            } else {
                txn.delete(docRef);
                if (paymentRef) {
                    txn.delete(paymentRef);
                }

                const reverseDeltas = getTransactionAccountDeltas(
                    data,
                    (accId) => accountSnaps.get(accId)?.data()?.type as Account['type'] | undefined,
                    true
                );
                for (const [accId, reverseDelta] of reverseDeltas.entries()) {
                    if (reverseDelta !== 0 && accountSnaps.get(accId)?.exists()) {
                        const accRef = doc(db, 'users', userId, 'accounts', accId);
                        txn.update(accRef, { balance: increment(reverseDelta) });
                    }
                }

                if (debtRef && debtData && !isRepayment) {
                    txn.delete(debtRef);
                    if (debtContactRef) {
                        const revDelta = debtData.type === 'receivable' ? -debtData.amount : debtData.amount;
                        txn.update(debtContactRef, {
                            currentBalance: increment(revDelta),
                            updatedAt: Timestamp.now()
                        });
                    }
                }
            }

            const splitContactDeltas = new Map<string, { ref: DocumentReference; delta: number }>();
            for (const item of linkedDebtItems) {
                txn.delete(item.debtRef);
                if (item.contactRef && item.debtData.contactId) {
                    const revDelta = item.debtData.type === 'receivable' ? -item.debtData.amount : item.debtData.amount;
                    const existing = splitContactDeltas.get(item.debtData.contactId);
                    if (existing) {
                        existing.delta += revDelta;
                    } else {
                        splitContactDeltas.set(item.debtData.contactId, { ref: item.contactRef, delta: revDelta });
                    }
                }
            }
            for (const { ref, delta } of splitContactDeltas.values()) {
                const roundedDelta = Math.round(delta * 100) / 100;
                if (roundedDelta !== 0) {
                    txn.update(ref, {
                        currentBalance: increment(roundedDelta),
                        updatedAt: Timestamp.now()
                    });
                }
            }
        });
    } catch (error) {
        console.error("Error deleting transaction: ", error);
        throw error;
    }
};

/**
 * @purpose Subscribes to real-time changes in user transactions collection ordered by date descending,
 *          hydrating both `date` and `createdAt` fields identically to getUserTransactions.
 *
 * @primitive Transaction (Domain: EXP)
 *
 * @sideEffects Establishes Firestore onSnapshot listener.
 *
 * @param userId Target user UID.
 * @param callback Observer callback invoked on collection updates.
 * @param onError Optional error handler.
 * @returns Unsubscribe teardown function.
 */
export const subscribeToTransactions = (
    userId: string,
    callback: (transactions: Transaction[]) => void,
    onError?: (error: Error) => void
): (() => void) => {
    const q = query(
        collection(db, 'users', userId, 'transactions'),
        orderBy('date', 'desc')
    );

    return onSnapshot(
        q,
        (snapshot) => {
            const txs: Transaction[] = [];
            snapshot.forEach((docSnapshot) => {
                txs.push(hydrateTransactionData(docSnapshot.id, docSnapshot.data()) as Transaction);
            });
            callback(txs);
        },
        (error) => {
            console.error("Error fetching transactions loop: ", error);
            if (onError) onError(error);
        }
    );
};

/**
 * @purpose Retrieves historical transaction records for a user ordered by date descending,
 *          hydrating both `date` and `createdAt` fields via hydrateTransactionData.
 *
 * @primitive Transaction (Domain: EXP)
 *
 * @sideEffects Pure read query from Firestore.
 *
 * @param userId Target user UID.
 * @returns Array of Transaction records.
 */
export const getUserTransactions = async (userId: string) => {
    try {
        const q = query(
            collection(db, 'users', userId, 'transactions'),
            orderBy('date', 'desc')
        );

        const querySnapshot = await getDocs(q);
        return querySnapshot.docs.map(docSnapshot =>
            hydrateTransactionData(docSnapshot.id, docSnapshot.data()) as Transaction
        );
    } catch (error) {
        console.error("Error getting transactions: ", error);
        throw error;
    }
};
