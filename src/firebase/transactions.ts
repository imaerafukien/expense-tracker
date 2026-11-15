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
    type DocumentReference,
    type DocumentSnapshot
} from 'firebase/firestore';
import { db } from './config';
import {
    cleanFirestoreData,
    calculateAccountBalanceDelta,
    isDebtRepaymentTransaction
} from './helpers';
import type { Account } from './accounts';
import type { DebtRecord, CategorySplit } from '../types/accounting';
import {
    prepareDebtPaymentUpdateInTx,
    applyDebtPaymentUpdateInTx,
    prepareDebtPaymentReversalInTx,
    applyDebtPaymentReversalInTx,
    type PreparedDebtSettlementUpdate,
    type PreparedDebtSettlementReversal
} from './debtSettlements';
import { prepareEscrowReversalInTx, applyEscrowReversalInTx } from './subscriptionPools';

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

    // Linked Subscription Escrow Metadata (AGE-19)
    escrowPoolId?: string;
    escrowPoolName?: string;
    escrowEntryId?: string;
    escrowEntryType?: 'deposit' | 'bill_drawdown' | 'refund';
    escrowDrawdownAmount?: number;
    escrowShortfallAmount?: number;
    createdAt?: Date;
}

/**
 * @purpose Atomically inserts multiple transactions in chunked batches, updating account balances and creating split debt records.
 *
 * @primitive Transaction (Domain: EXP)
 *
 * @sideEffects Commits Firestore writeBatch operations across transactions, accounts, and debt_records.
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

    for (const tx of transactions) {
        if (!tx.userId || typeof tx.userId !== 'string' || !tx.userId.trim()) {
            throw new Error('Cannot add transaction: userId is required for every transaction in the batch.');
        }
    }

    try {
        return await runTransaction(db, async (txn) => {
            // Phase 1: All Reads First
            // Firestore transactions strictly require all reads (txn.get) to precede all writes (txn.set / txn.update).
            // We collect all unique accounts and contacts touched across all transactions.
            const uniqueAccountRefs = new Map<string, DocumentReference>();
            const uniqueContactRefs = new Map<string, DocumentReference>();

            for (const tx of transactions) {
                if (tx.userId && tx.accountId) {
                    const key = `${tx.userId}:::${tx.accountId}`;
                    if (!uniqueAccountRefs.has(key)) {
                        uniqueAccountRefs.set(key, doc(db, 'users', tx.userId, 'accounts', tx.accountId));
                    }
                }
                if (tx.type === 'transfer' && tx.userId && tx.toAccountId) {
                    const destKey = `${tx.userId}:::${tx.toAccountId}`;
                    if (!uniqueAccountRefs.has(destKey)) {
                        uniqueAccountRefs.set(destKey, doc(db, 'users', tx.userId, 'accounts', tx.toAccountId));
                    }
                }
                if (tx.categorySplits) {
                    for (const split of tx.categorySplits) {
                        if (split.isReceivable && split.contactId && tx.userId) {
                            const contactKey = `${tx.userId}:::${split.contactId}`;
                            if (!uniqueContactRefs.has(contactKey)) {
                                uniqueContactRefs.set(contactKey, doc(db, 'users', tx.userId, 'contacts', split.contactId));
                            }
                        }
                    }
                }
            }

            // Read all account snapshots inside the transaction
            const accountSnapshots = new Map<string, { exists: boolean; type?: Account['type']; ref: DocumentReference }>();
            for (const [key, accRef] of uniqueAccountRefs.entries()) {
                const snap = await txn.get(accRef);
                accountSnapshots.set(key, {
                    exists: snap.exists(),
                    type: snap.exists() ? (snap.data()?.type as Account['type'] | undefined) : undefined,
                    ref: accRef
                });
            }

            // Read all contact snapshots inside the transaction
            const contactSnapshots = new Map<string, { exists: boolean; ref: DocumentReference }>();
            for (const [key, cRef] of uniqueContactRefs.entries()) {
                const snap = await txn.get(cRef);
                contactSnapshots.set(key, { exists: snap.exists(), ref: cRef });
            }

            // Phase 2: All Writes & Balance Delta Aggregation
            const createdIds: string[] = [];
            const accountDeltas = new Map<string, { ref: DocumentReference; delta: number }>();

            const accumulateDelta = (key: string, ref: DocumentReference, delta: number) => {
                const existing = accountDeltas.get(key);
                if (existing) {
                    existing.delta += delta;
                } else {
                    accountDeltas.set(key, { ref, delta });
                }
            };

            for (const tx of transactions) {
                const newDocRef = doc(collection(db, 'users', tx.userId, 'transactions'));
                const linkedDebtRecordIds: string[] = [];

                // Create linked debt_records for receivable split rows
                if (tx.categorySplits && tx.categorySplits.length > 0) {
                    for (const split of tx.categorySplits) {
                        if (split.isReceivable && split.contactId && split.amount > 0) {
                            const debtRef = doc(collection(db, 'users', tx.userId, 'debt_records'));
                            split.debtRecordId = debtRef.id;
                            linkedDebtRecordIds.push(debtRef.id);

                            const debtPayload = cleanFirestoreData({
                                userId: tx.userId,
                                contactId: split.contactId,
                                contactName: split.contactName || 'Contact',
                                transactionId: newDocRef.id,
                                accountId: tx.accountId,
                                accountName: tx.account,
                                isSplitItem: true,
                                type: 'receivable',
                                amount: split.amount,
                                amountSettled: 0,
                                remainingAmount: split.amount,
                                status: 'pending',
                                notes: split.notes || `Split expense: ${tx.merchant || tx.category || 'Receipt'}`,
                                createdAt: Timestamp.now(),
                                updatedAt: Timestamp.now()
                            });
                            txn.set(debtRef, debtPayload);

                            const contactKey = `${tx.userId}:::${split.contactId}`;
                            const cSnap = contactSnapshots.get(contactKey);
                            if (cSnap && cSnap.exists) {
                                txn.update(cSnap.ref, {
                                    currentBalance: increment(split.amount),
                                    updatedAt: Timestamp.now()
                                });
                            }
                        }
                    }
                }

                const rawPayload: Record<string, unknown> = {
                    ...tx,
                    ...(linkedDebtRecordIds.length > 0 ? { linkedDebtRecordIds } : {}),
                    date: Timestamp.fromDate(tx.date),
                    createdAt: Timestamp.now()
                };
                delete rawPayload.id;
                const payload = cleanFirestoreData(rawPayload);
                txn.set(newDocRef, payload);
                createdIds.push(newDocRef.id);

                if (tx.userId && tx.accountId && typeof tx.amount === 'number') {
                    const key = `${tx.userId}:::${tx.accountId}`;
                    const accountInfo = accountSnapshots.get(key);
                    if (accountInfo && accountInfo.exists) {
                        const delta = calculateAccountBalanceDelta(accountInfo.type, tx.type, tx.amount, false);
                        accumulateDelta(key, accountInfo.ref, delta);
                    }
                }

                if (tx.type === 'transfer' && tx.userId && tx.toAccountId && typeof tx.amount === 'number') {
                    const destKey = `${tx.userId}:::${tx.toAccountId}`;
                    const destAccountInfo = accountSnapshots.get(destKey);
                    if (destAccountInfo && destAccountInfo.exists) {
                        const destDelta = calculateAccountBalanceDelta(destAccountInfo.type, tx.type, tx.amount, true);
                        accumulateDelta(destKey, destAccountInfo.ref, destDelta);
                    }
                }
            }

            // Apply accumulated balance updates per account
            for (const { ref, delta } of accountDeltas.values()) {
                const roundedDelta = Math.round(delta * 100) / 100;
                if (roundedDelta !== 0) {
                    txn.update(ref, { balance: increment(roundedDelta) });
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
 *
 * @primitive Transaction (Domain: EXP)
 *
 * @invariant Atomically reconciles previous and updated account balances, debt records, and contact balances in a single runTransaction.
 *
 * @sideEffects Commits atomic Firestore runTransaction updating transactions, accounts, debt_records, and contacts.
 *
 * @param userIdOrTxId Target user UID or transaction ID (supporting legacy 2-arg signature).
 * @param txIdOrUpdates Target transaction ID or updates object.
 * @param maybeUpdates Optional updates object if 3 arguments passed.
 */
export async function updateTransaction(
    userIdOrTxId: string,
    txIdOrUpdates: string | Partial<Transaction>,
    maybeUpdates?: Partial<Transaction>
): Promise<void> {
    const isThreeArgs = typeof txIdOrUpdates === 'string';
    const userId = isThreeArgs ? userIdOrTxId : (txIdOrUpdates as Partial<Transaction>).userId;
    const transactionId = isThreeArgs ? txIdOrUpdates : userIdOrTxId;
    const updates = isThreeArgs ? (maybeUpdates || {}) : (txIdOrUpdates as Partial<Transaction>);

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

            const isRepayment = isDebtRepaymentTransaction(oldTx);
            let preparedSettlementUpdate: PreparedDebtSettlementUpdate | null = null;

            if (isRepayment && oldTx.debtRecordId) {
                preparedSettlementUpdate = await prepareDebtPaymentUpdateInTx(txn, userId, oldTx, updates);
            }

            // Merged values for new transaction state
            const newType = preparedSettlementUpdate ? preparedSettlementUpdate.canonicalTxType : (updates.type ?? oldTx.type);
            const newAmount = updates.amount ?? oldTx.amount;
            const newAccountId = updates.accountId !== undefined ? updates.accountId : oldTx.accountId;
            const newToAccountId = updates.toAccountId !== undefined ? updates.toAccountId : oldTx.toAccountId;

            // Collect all unique account IDs involved in either old or new transaction
            const accountIds = new Set<string>();
            if (oldTx.accountId) accountIds.add(oldTx.accountId);
            if (oldTx.toAccountId) accountIds.add(oldTx.toAccountId);
            if (newAccountId) accountIds.add(newAccountId);
            if (newToAccountId) accountIds.add(newToAccountId);

            // Read all account snapshots in parallel inside transaction
            const accountSnaps = new Map<string, DocumentSnapshot>();
            for (const accId of accountIds) {
                if (userId) {
                    const accRef = doc(db, 'users', userId, 'accounts', accId);
                    const snap = await txn.get(accRef);
                    accountSnaps.set(accId, snap);
                }
            }

            // Linked debt doc read if present
            let linkedDebtRef: DocumentReference | undefined;
            let linkedDebtData: DebtRecord | undefined;
            let linkedDebtContactRef: DocumentReference | undefined;
            if (oldTx.debtRecordId) {
                linkedDebtRef = doc(db, 'users', userId, 'debt_records', oldTx.debtRecordId);
                const lSnap = await txn.get(linkedDebtRef);
                if (lSnap.exists()) {
                    linkedDebtData = lSnap.data() as DebtRecord;
                    const cId = linkedDebtData.contactId || oldTx.contactId;
                    if (cId) {
                        linkedDebtContactRef = doc(db, 'users', userId, 'contacts', cId);
                        await txn.get(linkedDebtContactRef);
                    }
                }
            }

            let newContactRef: DocumentReference | undefined;
            const effectiveOldContactId = linkedDebtData?.contactId || oldTx.contactId;
            if (updates.contactId && updates.contactId !== effectiveOldContactId) {
                newContactRef = doc(db, 'users', userId, 'contacts', updates.contactId);
                await txn.get(newContactRef);
            }

            const oldSplitDebtItems: Array<{
                debtRef: DocumentReference;
                debtData: DebtRecord;
                contactRef?: DocumentReference;
            }> = [];
            if (oldTx.linkedDebtRecordIds && oldTx.linkedDebtRecordIds.length > 0 && updates.categorySplits) {
                for (const lId of oldTx.linkedDebtRecordIds) {
                    const lRef = doc(db, 'users', userId, 'debt_records', lId);
                    const lSnap = await txn.get(lRef);
                    if (lSnap.exists()) {
                        const lData = lSnap.data() as DebtRecord;
                        let lContactRef: DocumentReference | undefined;
                        if (lData.contactId) {
                            lContactRef = doc(db, 'users', userId, 'contacts', lData.contactId);
                            await txn.get(lContactRef);
                        }
                        oldSplitDebtItems.push({ debtRef: lRef, debtData: lData, contactRef: lContactRef });
                    }
                }
            }

            const newSplitContactRefs = new Map<string, DocumentReference>();
            if (updates.categorySplits) {
                for (const split of updates.categorySplits) {
                    if (split.isReceivable && split.contactId) {
                        if (!newSplitContactRefs.has(split.contactId)) {
                            const cRef = doc(db, 'users', userId, 'contacts', split.contactId);
                            await txn.get(cRef);
                            newSplitContactRefs.set(split.contactId, cRef);
                        }
                    }
                }
            }

            // Calculate balance deltas for all touched accounts
            const deltas = new Map<string, number>();
            const applyDelta = (accId: string, delta: number) => {
                deltas.set(accId, (deltas.get(accId) || 0) + delta);
            };

            // 1. Revert effect of the old transaction
            if (oldTx.accountId && typeof oldTx.amount === 'number') {
                const accType = accountSnaps.get(oldTx.accountId)?.data()?.type as Account['type'];
                const revertDelta = -calculateAccountBalanceDelta(accType, oldTx.type, oldTx.amount, false);
                applyDelta(oldTx.accountId, revertDelta);
            }
            if (oldTx.type === 'transfer' && oldTx.toAccountId && typeof oldTx.amount === 'number') {
                const destType = accountSnaps.get(oldTx.toAccountId)?.data()?.type as Account['type'];
                const revertDestDelta = -calculateAccountBalanceDelta(destType, oldTx.type, oldTx.amount, true);
                applyDelta(oldTx.toAccountId, revertDestDelta);
            }

            // 2. Apply effect of the updated transaction
            if (newAccountId && typeof newAmount === 'number') {
                const accType = accountSnaps.get(newAccountId)?.data()?.type as Account['type'];
                const forwardDelta = calculateAccountBalanceDelta(accType, newType, newAmount, false);
                applyDelta(newAccountId, forwardDelta);
            }
            if (newType === 'transfer' && newToAccountId && typeof newAmount === 'number') {
                const destType = accountSnaps.get(newToAccountId)?.data()?.type as Account['type'];
                const forwardDestDelta = calculateAccountBalanceDelta(destType, newType, newAmount, true);
                applyDelta(newToAccountId, forwardDestDelta);
            }

            // --- Writes ---
            const rawPayload: Record<string, unknown> = { ...updates };
            if (updates.date) {
                rawPayload.date = Timestamp.fromDate(updates.date);
            }
            delete rawPayload.id;
            delete rawPayload.userId; // Enforce immutable userId for security rules

            if (preparedSettlementUpdate) {
                rawPayload.type = preparedSettlementUpdate.canonicalTxType;
                rawPayload.category = 'Debt Repayment';
                rawPayload.debtRecordId = oldTx.debtRecordId;
                rawPayload.debtPaymentId = oldTx.debtPaymentId;
                rawPayload.debtType = preparedSettlementUpdate.debtData.type;
                rawPayload.contactId = preparedSettlementUpdate.debtData.contactId;
                rawPayload.contactName = preparedSettlementUpdate.debtData.contactName;
            }

            // Synchronize split expense receivable lines if categorySplits updated
            if (updates.categorySplits) {
                for (const item of oldSplitDebtItems) {
                    txn.delete(item.debtRef);
                    if (item.contactRef) {
                        const revDelta = item.debtData.type === 'receivable' ? -item.debtData.amount : item.debtData.amount;
                        txn.update(item.contactRef, {
                            currentBalance: increment(revDelta),
                            updatedAt: Timestamp.now()
                        });
                    }
                }

                const updatedLinkedDebtIds: string[] = [];
                for (const split of updates.categorySplits) {
                    if (split.isReceivable && split.contactId && split.amount > 0) {
                        const newDebtRef = doc(collection(db, 'users', userId, 'debt_records'));
                        split.debtRecordId = newDebtRef.id;
                        updatedLinkedDebtIds.push(newDebtRef.id);

                        const debtPayload = cleanFirestoreData({
                            userId,
                            contactId: split.contactId,
                            contactName: split.contactName || 'Contact',
                            transactionId,
                            accountId: newAccountId,
                            accountName: updates.account || oldTx.account,
                            isSplitItem: true,
                            type: 'receivable',
                            amount: split.amount,
                            amountSettled: 0,
                            remainingAmount: split.amount,
                            status: 'pending',
                            notes: split.notes || `Split expense: ${updates.merchant || oldTx.merchant || updates.category || 'Receipt'}`,
                            createdAt: Timestamp.now(),
                            updatedAt: Timestamp.now()
                        });
                        txn.set(newDebtRef, debtPayload);

                        const cRef = newSplitContactRefs.get(split.contactId);
                        if (cRef) {
                            txn.update(cRef, {
                                currentBalance: increment(split.amount),
                                updatedAt: Timestamp.now()
                            });
                        }
                    }
                }
                rawPayload.linkedDebtRecordIds = updatedLinkedDebtIds;
            }

            const payload = cleanFirestoreData(rawPayload);
            txn.update(txRef, payload);

            if (preparedSettlementUpdate) {
                applyDebtPaymentUpdateInTx(txn, preparedSettlementUpdate);
            }

            // Update balances for accounts with net non-zero deltas
            for (const [accId, delta] of deltas.entries()) {
                if (delta !== 0 && userId && accountSnaps.get(accId)?.exists()) {
                    const accRef = doc(db, 'users', userId, 'accounts', accId);
                    txn.update(accRef, { balance: increment(delta) });
                }
            }

            // Update linked debt record if amount, contact, or metadata changed
            if (linkedDebtRef && linkedDebtData && oldTx.category === 'Debt / Receivable' && !isRepayment) {
                const effectiveNewAmount = typeof newAmount === 'number' ? newAmount : oldTx.amount;
                const diff = effectiveNewAmount - oldTx.amount;
                const newRem = Math.max(0, (linkedDebtData.remainingAmount ?? linkedDebtData.amount) + diff);
                const debtUpdates: Record<string, unknown> = {
                    amount: effectiveNewAmount,
                    remainingAmount: newRem,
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
                if (updates.debtType) {
                    debtUpdates.type = updates.debtType;
                }
                txn.update(linkedDebtRef, debtUpdates);

                if (!updates.contactId || updates.contactId === effectiveOldContactId) {
                    if (linkedDebtContactRef && diff !== 0) {
                        const contactDelta = linkedDebtData.type === 'receivable' ? diff : -diff;
                        txn.update(linkedDebtContactRef, {
                            currentBalance: increment(contactDelta),
                            updatedAt: Timestamp.now()
                        });
                    }
                } else {
                    if (linkedDebtContactRef) {
                        const oldRevDelta = linkedDebtData.type === 'receivable' ? -oldTx.amount : oldTx.amount;
                        txn.update(linkedDebtContactRef, {
                            currentBalance: increment(oldRevDelta),
                            updatedAt: Timestamp.now()
                        });
                    }
                    if (newContactRef) {
                        const targetType = updates.debtType || linkedDebtData.type;
                        const newFwdDelta = targetType === 'receivable' ? effectiveNewAmount : -effectiveNewAmount;
                        txn.update(newContactRef, {
                            currentBalance: increment(newFwdDelta),
                            updatedAt: Timestamp.now()
                        });
                    }
                }
            }
        });
    } catch (error) {
        console.error("Error updating transaction: ", error);
        throw error;
    }
};

/**
 * @purpose Atomically deletes a transaction and rolls back its balance deltas across accounts, contacts, and linked debts.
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

            if (isRepayment && data.debtRecordId) {
                preparedSettlementReversal = await prepareDebtPaymentReversalInTx(txn, userId, {
                    debtRecordId: data.debtRecordId,
                    paymentId: data.debtPaymentId,
                    transactionId,
                    txData: data
                });
            }

            // Phase 1: Reads
            let sourceAccRef: DocumentReference | undefined;
            let sourceAccountType: Account['type'] | undefined;
            if (data.accountId && userId) {
                sourceAccRef = doc(db, 'users', userId, 'accounts', data.accountId);
                const accSnap = await txn.get(sourceAccRef);
                if (accSnap.exists()) {
                    sourceAccountType = accSnap.data().type as Account['type'];
                }
            }

            let destAccRef: DocumentReference | undefined;
            let destAccountType: Account['type'] | undefined;
            if (data.type === 'transfer' && data.toAccountId && userId) {
                destAccRef = doc(db, 'users', userId, 'accounts', data.toAccountId);
                const destSnap = await txn.get(destAccRef);
                if (destSnap.exists()) {
                    destAccountType = destSnap.data().type as Account['type'];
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
                    const cId = debtData.contactId || data.contactId;
                    if (cId) {
                        debtContactRef = doc(db, 'users', userId, 'contacts', cId);
                        await txn.get(debtContactRef);
                    }
                }
            }

            // Linked split receivables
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
                            lContactRef = doc(db, 'users', userId, 'contacts', lData.contactId);
                            await txn.get(lContactRef);
                        }
                        linkedDebtItems.push({ debtRef: lRef, debtData: lData, contactRef: lContactRef });
                    }
                }
            }

            // Linked subscription escrow reversal
            const escrowReversal = await prepareEscrowReversalInTx(txn, userId, data);

            // Phase 2: Writes
            applyEscrowReversalInTx(txn, escrowReversal);

            if (preparedSettlementReversal) {
                applyDebtPaymentReversalInTx(txn, preparedSettlementReversal);
            } else {
                txn.delete(docRef);
                if (paymentRef) {
                    txn.delete(paymentRef);
                }

                if (sourceAccRef && typeof data.amount === 'number') {
                    const reverseDelta = -calculateAccountBalanceDelta(sourceAccountType, data.type, data.amount, false);
                    txn.update(sourceAccRef, { balance: increment(reverseDelta) });
                }

                if (destAccRef && typeof data.amount === 'number') {
                    const reverseDestDelta = -calculateAccountBalanceDelta(destAccountType, data.type, data.amount, true);
                    txn.update(destAccRef, { balance: increment(reverseDestDelta) });
                }

                if (debtRef && debtData) {
                    if (data.category === 'Debt Repayment') {
                        // Revert settlement
                        const newSettled = Math.max(0, (debtData.amountSettled || 0) - data.amount);
                        const newRemaining = Math.min(debtData.amount, (debtData.remainingAmount ?? 0) + data.amount);
                        const newStatus = newSettled <= 0.001 ? 'pending' : 'partial';
                        txn.update(debtRef, {
                            amountSettled: newSettled,
                            remainingAmount: newRemaining,
                            status: newStatus,
                            settledAt: null,
                            updatedAt: Timestamp.now()
                        });
                        if (debtContactRef) {
                            const revDelta = debtData.type === 'receivable' ? data.amount : -data.amount;
                            txn.update(debtContactRef, {
                                currentBalance: increment(revDelta),
                                updatedAt: Timestamp.now()
                            });
                        }
                    } else if (!isRepayment) {
                        // Whole transaction debt creation (category === 'Debt / Receivable')
                        if ((debtData.amountSettled || 0) > 0.001) {
                            throw new Error('Cannot delete a debt transaction that has existing settlement payments. Please delete or revert the settlement payments first.');
                        }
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
            }

            for (const item of linkedDebtItems) {
                if ((item.debtData.amountSettled || 0) > 0.001) {
                    throw new Error(`Cannot delete split transaction: linked debt for ${item.debtData.contactName || 'contact'} has existing settlement payments. Please delete the settlements first.`);
                }
                txn.delete(item.debtRef);
                if (item.contactRef) {
                    const revDelta = item.debtData.type === 'receivable' ? -item.debtData.amount : item.debtData.amount;
                    txn.update(item.contactRef, {
                        currentBalance: increment(revDelta),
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
 * @purpose Subscribes to real-time changes in user transactions collection ordered by date descending.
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
                const data = docSnapshot.data();
                txs.push({
                    id: docSnapshot.id,
                    ...data,
                    date: data.date.toDate(),
                } as Transaction);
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
 * @purpose Retrieves historical transaction records for a user ordered by date descending.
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
        return querySnapshot.docs.map(docSnapshot => {
            const data = docSnapshot.data();
            return {
                id: docSnapshot.id,
                ...data,
                date: data.date.toDate(),
                createdAt: data.createdAt?.toDate()
            } as Transaction;
        });
    } catch (error) {
        console.error("Error getting transactions: ", error);
        throw error;
    }
};
