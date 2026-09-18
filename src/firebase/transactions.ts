import {
    collection,
    addDoc,
    doc,
    getDoc,
    updateDoc,
    deleteDoc,
    query,
    where,
    orderBy,
    getDocs,
    Timestamp,
    increment,
    onSnapshot
} from 'firebase/firestore';
import { db } from './config';
import { cleanFirestoreData, calculateAccountBalanceDelta } from './helpers';
import type { Account } from './accounts';

export interface TransactionItem {
    name: string;
    price: number;
    proratedTotal?: number;
    category?: string;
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
    receiptUrl?: string;
    itemizedBreakdown?: TransactionItem[];
    createdAt?: Date;
}

export const addTransaction = async (transaction: Transaction) => {
    try {
        const rawPayload: Record<string, unknown> = {
            ...transaction,
            date: Timestamp.fromDate(transaction.date),
            createdAt: Timestamp.now()
        };
        const payload = cleanFirestoreData(rawPayload);

        const docRef = await addDoc(collection(db, 'transactions'), payload);

        // Synchronize source account balance
        if (transaction.accountId && transaction.userId) {
            const accountRef = doc(db, 'users', transaction.userId, 'accounts', transaction.accountId);
            const snap = await getDoc(accountRef).catch(() => null);
            const accType = snap?.exists() ? (snap.data().type as Account['type']) : undefined;
            const delta = calculateAccountBalanceDelta(accType, transaction.type, transaction.amount, false);
            await updateDoc(accountRef, { balance: increment(delta) }).catch((err) => {
                console.warn('Could not update account balance:', err);
            });
        }

        // If transfer, synchronize destination account balance
        if (transaction.type === 'transfer' && transaction.toAccountId && transaction.userId) {
            const destAccountRef = doc(db, 'users', transaction.userId, 'accounts', transaction.toAccountId);
            const destSnap = await getDoc(destAccountRef).catch(() => null);
            const destType = destSnap?.exists() ? (destSnap.data().type as Account['type']) : undefined;
            const destDelta = calculateAccountBalanceDelta(destType, transaction.type, transaction.amount, true);
            await updateDoc(destAccountRef, { balance: increment(destDelta) }).catch((err) => {
                console.warn('Could not update destination account balance:', err);
            });
        }

        return docRef.id;
    } catch (error) {
        console.error("Error adding transaction: ", error);
        throw error;
    }
};

export const updateTransaction = async (transactionId: string, updates: Partial<Transaction>) => {
    try {
        const docRef = doc(db, 'transactions', transactionId);
        const rawPayload: Record<string, unknown> = { ...updates };
        if (updates.date) {
            rawPayload.date = Timestamp.fromDate(updates.date);
        }
        delete rawPayload.id; // Do not store document ID inside document body
        const payload = cleanFirestoreData(rawPayload);

        await updateDoc(docRef, payload);
    } catch (error) {
        console.error("Error updating transaction: ", error);
        throw error;
    }
};

export const deleteTransaction = async (transactionId: string) => {
    try {
        const docRef = doc(db, 'transactions', transactionId);

        // Reverse transaction effect on account balance before deleting
        const snap = await getDoc(docRef);
        if (snap.exists()) {
            const data = snap.data() as Transaction;
            if (data.accountId && data.userId && typeof data.amount === 'number') {
                const accountRef = doc(db, 'users', data.userId, 'accounts', data.accountId);
                const accSnap = await getDoc(accountRef).catch(() => null);
                const accType = snap?.exists() ? (accSnap?.data()?.type as Account['type']) : undefined;
                const reverseDelta = -calculateAccountBalanceDelta(accType, data.type, data.amount, false);
                await updateDoc(accountRef, { balance: increment(reverseDelta) }).catch((err) => {
                    console.warn('Could not reverse account balance:', err);
                });
            }

            if (data.type === 'transfer' && data.toAccountId && data.userId && typeof data.amount === 'number') {
                const destAccountRef = doc(db, 'users', data.userId, 'accounts', data.toAccountId);
                const destSnap = await getDoc(destAccountRef).catch(() => null);
                const destType = destSnap?.exists() ? (destSnap.data().type as Account['type']) : undefined;
                const reverseDestDelta = -calculateAccountBalanceDelta(destType, data.type, data.amount, true);
                await updateDoc(destAccountRef, { balance: increment(reverseDestDelta) }).catch((err) => {
                    console.warn('Could not reverse destination account balance:', err);
                });
            }
        }

        await deleteDoc(docRef);
    } catch (error) {
        console.error("Error deleting transaction: ", error);
        throw error;
    }
};

export const subscribeToTransactions = (
    userId: string,
    callback: (transactions: Transaction[]) => void
): (() => void) => {
    const q = query(
        collection(db, 'transactions'),
        where('userId', '==', userId),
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
        }
    );
};

export const getUserTransactions = async (userId: string) => {
    try {
        const q = query(
            collection(db, 'transactions'),
            where('userId', '==', userId),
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
