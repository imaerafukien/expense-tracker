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
import { cleanFirestoreData, calculateAccountBalanceDelta } from './helpers';
import type { Account } from './accounts';

export interface TransactionItem {
    name: string;
    price: number;
    proratedTotal?: number;
    category?: string;
    categoryId?: string;
    assignedContactId?: string;
    assignedContactName?: string;
}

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
    createdAt?: Date;
}

/**
 * Atomically adds multiple transactions in a single Firestore transaction.
 * Deduplicates account reads and aggregates balance deltas per account to avoid
 * document contention when batch-adding multiple rows referencing the same wallet/account.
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
            // We collect all unique accounts touched across all transactions to deduplicate reads.
            const uniqueAccountRefs = new Map<string, DocumentReference>();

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
                const rawPayload: Record<string, unknown> = {
                    ...tx,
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

export const addTransaction = async (transaction: Transaction): Promise<string> => {
    try {
        const [createdId] = await addTransactionsBatch([transaction]);
        return createdId;
    } catch (error) {
        console.error("Error adding transaction: ", error);
        throw error;
    }
};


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

            // Merged values for new transaction state
            const newType = updates.type ?? oldTx.type;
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
            const payload = cleanFirestoreData(rawPayload);
            txn.update(txRef, payload);

            // Update balances for accounts with net non-zero deltas
            for (const [accId, delta] of deltas.entries()) {
                if (delta !== 0 && userId && accountSnaps.get(accId)?.exists()) {
                    const accRef = doc(db, 'users', userId, 'accounts', accId);
                    txn.update(accRef, { balance: increment(delta) });
                }
            }
        });
    } catch (error) {
        console.error("Error updating transaction: ", error);
        throw error;
    }
};

export const deleteTransaction = async (userId: string, transactionId: string): Promise<void> => {
    try {
        await runTransaction(db, async (txn) => {
            const docRef = doc(db, 'users', userId, 'transactions', transactionId);
            const snap = await txn.get(docRef);
            if (!snap.exists()) {
                return;
            }

            const data = snap.data() as Transaction;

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

            // --- Writes ---
            txn.delete(docRef);

            if (sourceAccRef && typeof data.amount === 'number') {
                const reverseDelta = -calculateAccountBalanceDelta(sourceAccountType, data.type, data.amount, false);
                txn.update(sourceAccRef, { balance: increment(reverseDelta) });
            }

            if (destAccRef && typeof data.amount === 'number') {
                const reverseDestDelta = -calculateAccountBalanceDelta(destAccountType, data.type, data.amount, true);
                txn.update(destAccRef, { balance: increment(reverseDestDelta) });
            }
        });
    } catch (error) {
        console.error("Error deleting transaction: ", error);
        throw error;
    }
};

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
