import {
    collection,
    addDoc,
    doc,
    updateDoc,
    deleteDoc,
    query,
    orderBy,
    getDocs,
    Timestamp,
    onSnapshot,
    deleteField,
    runTransaction
} from 'firebase/firestore';
import { db } from './config';
import { cleanFirestoreData } from './helpers';

export interface Account {
    id?: string;
    userId: string;
    name: string;
    type: 'bank' | 'wallet' | 'cash' | 'credit';
    balance?: number;
    color?: string;
    creditLimit?: number;
    statementClosingDay?: number;
    paymentDueDay?: number;
    parentAccountId?: string | null;
    isDefault?: boolean;
    createdAt?: Date;
}

export const getAccounts = async (userId: string): Promise<Account[]> => {
    try {
        const q = query(collection(db, 'users', userId, 'accounts'), orderBy('name', 'asc'));
        const snapshot = await getDocs(q);
        return snapshot.docs.map(docSnapshot => ({
            id: docSnapshot.id,
            ...docSnapshot.data(),
            createdAt: docSnapshot.data().createdAt?.toDate()
        } as Account));
    } catch (error) {
        console.error("Error fetching accounts: ", error);
        throw error;
    }
};

export const addAccount = async (account: Account) => {
    try {
        const rawPayload = {
            ...account,
            createdAt: Timestamp.now()
        };
        const docRef = await addDoc(
            collection(db, 'users', account.userId, 'accounts'),
            cleanFirestoreData(rawPayload)
        );
        if (account.parentAccountId) {
            const parentRef = doc(db, 'users', account.userId, 'accounts', account.parentAccountId);
            await updateDoc(parentRef, { isDefault: false }).catch(() => undefined);
        }
        return docRef.id;
    } catch (error) {
        console.error("Error adding account: ", error);
        throw error;
    }
};

export const updateAccount = async (userId: string, accountId: string, updates: Partial<Account> & { parentAccountId?: string | null }) => {
    try {
        const docRef = doc(db, 'users', userId, 'accounts', accountId);
        const payload: Record<string, unknown> = { ...updates };
        delete payload.id;
        if (updates.parentAccountId === null || updates.parentAccountId === '') {
            payload.parentAccountId = deleteField();
        }
        await updateDoc(docRef, cleanFirestoreData(payload));
        if (typeof updates.parentAccountId === 'string' && updates.parentAccountId.trim()) {
            const parentRef = doc(db, 'users', userId, 'accounts', updates.parentAccountId);
            await updateDoc(parentRef, { isDefault: false }).catch(() => undefined);
        }
    } catch (error) {
        console.error("Error updating account: ", error);
        throw error;
    }
};

export const deleteAccount = async (userId: string, accountId: string) => {
    try {
        const docRef = doc(db, 'users', userId, 'accounts', accountId);
        await deleteDoc(docRef);
    } catch (error) {
        console.error("Error deleting account: ", error);
        throw error;
    }
};

export const setDefaultAccount = async (userId: string, targetAccountId: string): Promise<void> => {
    const accountsCol = collection(db, 'users', userId, 'accounts');
    const snapshot = await getDocs(accountsCol);
    await runTransaction(db, async (txn) => {
        const docs = await Promise.all(snapshot.docs.map(d => txn.get(d.ref)));
        const existingDocs = docs.filter(d => d.exists());
        const targetDoc = existingDocs.find(d => d.id === targetAccountId);
        if (!targetDoc) {
            throw new Error(`Account '${targetAccountId}' not found.`);
        }
        const hasChildren = existingDocs.some(d => d.data()?.parentAccountId === targetAccountId);
        if (hasChildren) {
            throw new Error('Only leaf accounts can be set as the default account.');
        }
        const nextDefaultState = !targetDoc.data()?.isDefault;
        for (const docSnap of existingDocs) {
            if (docSnap.id === targetAccountId) {
                txn.update(docSnap.ref, { isDefault: nextDefaultState });
            } else if (nextDefaultState && docSnap.data()?.isDefault) {
                txn.update(docSnap.ref, { isDefault: false });
            }
        }
    });
};

export const subscribeToAccounts = (
    userId: string,
    callback: (accounts: Account[]) => void,
    onError?: (error: Error) => void
): (() => void) => {
    const q = query(collection(db, 'users', userId, 'accounts'), orderBy('name', 'asc'));
    return onSnapshot(
        q,
        (snapshot) => {
            const accs = snapshot.docs.map(docSnapshot => ({
                id: docSnapshot.id,
                ...docSnapshot.data(),
                createdAt: docSnapshot.data().createdAt?.toDate()
            } as Account));
            callback(accs);
        },
        (error) => {
            console.error("Error subscribing to accounts: ", error);
            if (onError) onError(error);
        }
    );
};

