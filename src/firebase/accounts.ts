/**
 * @purpose Financial Account Management and Double-Entry Repository.
 *          Provides CRUD operations, hierarchical grouping, default account assignment,
 *          and real-time reactive Firestore subscriptions for user accounts.
 *
 * @primitive Account (Domain: EXP)
 *
 * @invariant 1. Only leaf accounts can be set as default; parent account groups cannot hold default status.
 * @invariant 2. Setting an account as child automatically clears parent's default status.
 *
 * @sideEffects Mutates documents within `users/{userId}/accounts` subcollection in Cloud Firestore.
 *
 * @whyNot Subcollections for parent-child accounts: Adjacency list with parentAccountId allows
 *         single-query fetching and atomic transactions across the entire account hierarchy.
 */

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
import { clearCachedDefaultAccountId } from '../utils/defaultAccountPreference';

/**
 * @purpose Financial account domain entity representing banks, wallets, cash repositories, or credit cards.
 */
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

/**
 * @purpose Retrieves all financial accounts for a user sorted alphabetically by name.
 *
 * @primitive Account (Domain: EXP)
 *
 * @sideEffects Pure read query from Firestore.
 *
 * @param userId Target user UID.
 * @returns Array of Account objects.
 */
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

/**
 * @purpose Creates a new financial account document, sanitizing payload and unsetting parent default status if child.
 *
 * @primitive Account (Domain: EXP)
 *
 * @sideEffects Writes a new document to `users/{userId}/accounts`.
 *
 * @param account Account data to persist.
 * @returns Created Firestore document ID.
 */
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

/**
 * @purpose Modifies an existing account document with partial updates and handles parentAccountId unlinking.
 *
 * @primitive Account (Domain: EXP)
 *
 * @sideEffects Updates Firestore document at `users/{userId}/accounts/{accountId}`.
 *
 * @param userId Target user UID.
 * @param accountId Target account document ID.
 * @param updates Partial account fields to update.
 */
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

/**
 * @purpose Deletes an account document from Firestore.
 *
 * @primitive Account (Domain: EXP)
 *
 * @sideEffects Deletes document from `users/{userId}/accounts/{accountId}`.
 *
 * @param userId Target user UID.
 * @param accountId Target account document ID.
 */
export const deleteAccount = async (userId: string, accountId: string) => {
    try {
        const docRef = doc(db, 'users', userId, 'accounts', accountId);
        await deleteDoc(docRef);
    } catch (error) {
        console.error("Error deleting account: ", error);
        throw error;
    }
};

/**
 * @purpose Atomically toggles default status for a leaf account, unsetting previous default in an isolated transaction.
 *
 * @primitive Account (Domain: EXP)
 *
 * @invariant Only leaf accounts can be set as default; throws error if target account has children.
 *
 * @sideEffects Executes Firestore runTransaction to update default status across accounts.
 *
 * @param userId Target user UID.
 * @param targetAccountId Leaf account document ID to set as default.
 */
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
    clearCachedDefaultAccountId(userId);
};

/**
 * @purpose Subscribes to real-time changes in user accounts collection sorted alphabetically by name.
 *
 * @primitive Account (Domain: EXP)
 *
 * @sideEffects Establishes Firestore onSnapshot real-time listener.
 *
 * @param userId Target user UID.
 * @param callback Observer callback invoked on collection updates.
 * @param onError Optional error handler.
 * @returns Unsubscribe teardown function.
 */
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
