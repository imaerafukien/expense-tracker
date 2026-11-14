/**
 * @purpose Counterparty Contacts and Accounts Receivable/Payable Registry Repository.
 *          Manages contacts directory, atomic contact creation with opening debts and ledger postings,
 *          safe deletions protected by zero-balance invariants, and real-time reactive Firestore listeners.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant 1. Opening debts linked to accounts must be linked to leaf accounts; parent group headers are rejected.
 * @invariant 2. Safe deletion strictly prohibits deleting contacts with non-zero balances or active unsettled debts.
 *
 * @sideEffects Mutates documents across `users/{userId}/contacts`, `debt_records`, and `transactions` in Cloud Firestore.
 *
 * @whyNot Standalone contacts table: Unifying counterparty profiles with AR/AP obligations prevents orphaned debt records
 *         and ensures bidirectional ledger reconciliation.
 */

import {
    collection,
    addDoc,
    doc,
    getDoc,
    updateDoc,
    deleteDoc,
    query,
    orderBy,
    where,
    getDocs,
    Timestamp,
    increment,
    runTransaction,
    onSnapshot,
    type DocumentReference
} from 'firebase/firestore';
import { db } from './config';
import { cleanFirestoreData, calculateDebtBalanceDelta, canDeleteContactSafely } from './helpers';
import type { Contact } from '../types/accounting';
import type { Account } from './accounts';

export type { Contact };

/**
 * @purpose Input parameters for optional opening debt obligation created during contact onboarding.
 */
export interface OpeningDebtParams {
    type: 'receivable' | 'payable';
    amount: number;
    accountId?: string; // 'unlinked' or leaf account ID
    accountName?: string;
    notes?: string;     // Defaults to 'Opening Balance'
    dueDate?: Date | null;
}

/**
 * @purpose Combined input payload for atomically creating a contact and initial debt record.
 */
export interface AddContactWithOpeningDebtParams {
    contact: Omit<Contact, 'id' | 'currentBalance' | 'createdAt' | 'updatedAt'>;
    openingDebt?: OpeningDebtParams;
}

/**
 * @purpose Retrieves all contacts for a user sorted alphabetically by name.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @sideEffects Pure read query from Firestore.
 *
 * @param userId Target user UID.
 * @returns Array of Contact objects.
 */
export const getContacts = async (userId: string): Promise<Contact[]> => {
    try {
        const q = query(collection(db, 'users', userId, 'contacts'), orderBy('name', 'asc'));
        const snapshot = await getDocs(q);
        return snapshot.docs.map(docSnapshot => {
            const data = docSnapshot.data();
            return {
                id: docSnapshot.id,
                ...data,
                createdAt: data.createdAt?.toDate(),
                updatedAt: data.updatedAt?.toDate()
            } as Contact;
        });
    } catch (error) {
        console.error("Error fetching contacts: ", error);
        throw error;
    }
};

/**
 * @purpose Creates a new contact record in Firestore with initialized balance and default category.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @sideEffects Writes a new document to `users/{userId}/contacts`.
 *
 * @param contact Contact parameters to create.
 * @returns Created contact document ID.
 */
export const addContact = async (contact: Omit<Contact, 'id'>) => {
    try {
        const rawPayload = {
            ...contact,
            category: contact.category?.trim() || 'Person',
            currentBalance: contact.currentBalance || 0,
            createdAt: Timestamp.now(),
            updatedAt: Timestamp.now()
        };
        const docRef = await addDoc(
            collection(db, 'users', contact.userId, 'contacts'),
            cleanFirestoreData(rawPayload)
        );
        return docRef.id;
    } catch (error) {
        console.error("Error adding contact: ", error);
        throw error;
    }
};

/**
 * @purpose Atomically creates a Contact and optional initial DebtRecord (with linked account posting) in a single runTransaction.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant 1. Cannot link opening debt to parent group header accounts; leaf accounts required.
 * @invariant 2. Contact initialBalance matches debt amount (+receivable, -payable).
 *
 * @sideEffects Commits atomic Firestore runTransaction updating accounts, transactions, debts, and contacts.
 *
 * @param params Parameters containing contact profile and optional opening debt configuration.
 * @returns Object with created contactId and optional debtRecordId.
 */
export const addContactWithOpeningDebt = async (
    params: AddContactWithOpeningDebtParams
): Promise<{ contactId: string; debtRecordId?: string }> => {
    const { contact, openingDebt } = params;
    const userId = contact.userId;
    if (!userId) {
        throw new Error('User ID is required.');
    }

    return await runTransaction(db, async (txn) => {
        let isLinked = false;
        let accRef: DocumentReference | undefined;
        let accData: (Account & { isGroupHeader?: boolean; children?: unknown[] }) | undefined;

        if (openingDebt && openingDebt.amount > 0 && openingDebt.accountId && openingDebt.accountId !== 'unlinked') {
            accRef = doc(db, 'users', userId, 'accounts', openingDebt.accountId);
            const accSnap = await txn.get(accRef);
            if (!accSnap.exists()) {
                throw new Error(`Account ${openingDebt.accountId} not found.`);
            }
            accData = accSnap.data() as Account & { isGroupHeader?: boolean; children?: unknown[] };
            if (accData.isGroupHeader || (accData.children && accData.children.length > 0)) {
                throw new Error('Cannot link opening debt to a parent group header account. Please choose a leaf account.');
            }
            isLinked = true;
        }

        const newContactRef = doc(collection(db, 'users', userId, 'contacts'));
        const initialBalance = (openingDebt && openingDebt.amount > 0)
            ? (openingDebt.type === 'receivable' ? openingDebt.amount : -openingDebt.amount)
            : 0;

        txn.set(
            newContactRef,
            cleanFirestoreData({
                ...contact,
                category: contact.category?.trim() || 'Person',
                currentBalance: initialBalance,
                createdAt: Timestamp.now(),
                updatedAt: Timestamp.now()
            })
        );

        let newDebtRef: DocumentReference | undefined;
        if (openingDebt && openingDebt.amount > 0) {
            newDebtRef = doc(collection(db, 'users', userId, 'debt_records'));
            let newTxRef: DocumentReference | undefined;

            if (isLinked && accRef && accData) {
                newTxRef = doc(collection(db, 'users', userId, 'transactions'));
                const delta = calculateDebtBalanceDelta(accData.type, openingDebt.type, openingDebt.amount, false);
                txn.update(accRef, { balance: increment(delta) });

                const txPayload = cleanFirestoreData({
                    userId,
                    type: openingDebt.type === 'receivable' ? 'expense' : 'income',
                    amount: openingDebt.amount,
                    category: 'Debt / Receivable',
                    debtType: openingDebt.type,
                    debtRecordId: newDebtRef.id,
                    account: accData.name || openingDebt.accountName || 'Account',
                    accountId: openingDebt.accountId,
                    contactId: newContactRef.id,
                    contactName: contact.name,
                    date: Timestamp.now(),
                    note: openingDebt.notes?.trim() || (openingDebt.type === 'receivable' ? `Opening Receivable: ${contact.name}` : `Opening Payable: ${contact.name}`),
                    createdAt: Timestamp.now()
                });
                txn.set(newTxRef, txPayload);
            }

            const debtPayload = cleanFirestoreData({
                userId,
                contactId: newContactRef.id,
                contactName: contact.name,
                type: openingDebt.type,
                amount: openingDebt.amount,
                amountSettled: 0,
                remainingAmount: openingDebt.amount,
                status: 'pending',
                isOpeningBalance: true,
                accountId: isLinked ? openingDebt.accountId : undefined,
                accountName: isLinked ? (accData?.name || openingDebt.accountName) : undefined,
                transactionId: newTxRef ? newTxRef.id : undefined,
                notes: openingDebt.notes?.trim() || 'Opening Balance',
                dueDate: openingDebt.dueDate ? Timestamp.fromDate(openingDebt.dueDate) : null,
                createdAt: Timestamp.now(),
                updatedAt: Timestamp.now()
            });
            txn.set(newDebtRef, debtPayload);
        }

        return {
            contactId: newContactRef.id,
            debtRecordId: newDebtRef ? newDebtRef.id : undefined
        };
    });
};

/**
 * @purpose Updates an existing contact record with partial fields and updates updatedAt timestamp.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @sideEffects Updates Firestore document at `users/{userId}/contacts/{contactId}`.
 *
 * @param userId Target user UID.
 * @param contactId Target contact document ID.
 * @param updates Partial fields to update.
 */
export const updateContact = async (userId: string, contactId: string, updates: Partial<Contact>) => {
    try {
        const docRef = doc(db, 'users', userId, 'contacts', contactId);
        const payload: Record<string, unknown> = {
            ...updates,
            updatedAt: Timestamp.now()
        };
        delete payload.id;
        await updateDoc(docRef, cleanFirestoreData(payload));
    } catch (error) {
        console.error("Error updating contact: ", error);
        throw error;
    }
};

/**
 * @purpose Directly deletes a contact document from Firestore without referential balance checks.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @sideEffects Deletes document from `users/{userId}/contacts/{contactId}`.
 *
 * @param userId Target user UID.
 * @param contactId Target contact document ID.
 */
export const deleteContact = async (userId: string, contactId: string) => {
    try {
        const docRef = doc(db, 'users', userId, 'contacts', contactId);
        await deleteDoc(docRef);
    } catch (error) {
        console.error("Error deleting contact: ", error);
        throw error;
    }
};

/**
 * @purpose Safely deletes a contact after verifying zero balance and absence of active debt records.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant Throws error if contact balance is non-zero or if active unsettled debts exist.
 *
 * @sideEffects Deletes document from `users/{userId}/contacts/{contactId}` upon passing safety checks.
 *
 * @param userId Target user UID.
 * @param contactId Target contact document ID to verify and delete.
 */
export const deleteContactSafely = async (
    userId: string,
    contactId: string
): Promise<void> => {
    try {
        const contactRef = doc(db, 'users', userId, 'contacts', contactId);
        const contactSnap = await getDoc(contactRef);
        if (!contactSnap.exists()) {
            throw new Error('Contact not found');
        }
        const contactData = contactSnap.data() as Contact;

        // Check for active debt records
        const debtsQuery = query(
            collection(db, 'users', userId, 'debt_records'),
            where('contactId', '==', contactId)
        );
        const debtsSnap = await getDocs(debtsQuery);
        const activeDebts = debtsSnap.docs.filter(d => {
            const data = d.data();
            return data.status !== 'settled' || (data.remainingAmount && data.remainingAmount > 0.005);
        });

        // Check for active subscription pool escrow balances
        const poolsQuery = query(collection(db, 'users', userId, 'subscription_pools'));
        const poolsSnap = await getDocs(poolsQuery);
        let activePoolEscrowBalance = 0;
        for (const pDoc of poolsSnap.docs) {
            const pData = pDoc.data();
            if (pData.isArchived) continue;
            if (Array.isArray(pData.members)) {
                for (const m of pData.members) {
                    if (m.contactId === contactId && typeof m.escrowBalance === 'number' && m.escrowBalance > 0) {
                        activePoolEscrowBalance += m.escrowBalance;
                    }
                }
            }
        }

        const guard = canDeleteContactSafely(contactData, activeDebts.length, activePoolEscrowBalance);
        if (!guard.canDelete) {
            throw new Error(guard.reason || 'Cannot delete contact.');
        }

        await deleteDoc(contactRef);
    } catch (error) {
        console.error("Error deleting contact safely: ", error);
        throw error;
    }
};

/**
 * @purpose Subscribes to real-time changes in user contacts collection sorted alphabetically by name.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @sideEffects Establishes Firestore onSnapshot real-time listener.
 *
 * @param userId Target user UID.
 * @param callback Observer callback invoked on collection updates.
 * @param onError Optional error handler.
 * @returns Unsubscribe teardown function.
 */
export const subscribeToContacts = (
    userId: string,
    callback: (contacts: Contact[]) => void,
    onError?: (error: Error) => void
): (() => void) => {
    const q = query(collection(db, 'users', userId, 'contacts'), orderBy('name', 'asc'));
    return onSnapshot(
        q,
        (snapshot) => {
            const contacts = snapshot.docs.map(docSnapshot => {
                const data = docSnapshot.data();
                return {
                    id: docSnapshot.id,
                    ...data,
                    createdAt: data.createdAt?.toDate(),
                    updatedAt: data.updatedAt?.toDate()
                } as Contact;
            });
            callback(contacts);
        },
        (error) => {
            console.error("Error subscribing to contacts: ", error);
            if (onError) onError(error);
        }
    );
};
