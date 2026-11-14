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

export interface OpeningDebtParams {
    type: 'receivable' | 'payable';
    amount: number;
    accountId?: string; // 'unlinked' or leaf account ID
    accountName?: string;
    notes?: string;     // Defaults to 'Opening Balance'
    dueDate?: Date | null;
}

export interface AddContactWithOpeningDebtParams {
    contact: Omit<Contact, 'id' | 'currentBalance' | 'createdAt' | 'updatedAt'>;
    openingDebt?: OpeningDebtParams;
}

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
 * Atomically creates a Contact and an optional initial DebtRecord (and linked leaf account balance
 * + Non-Operating Financing Transaction) in a single Firestore runTransaction block.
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
 * Safely deletes a contact after verifying zero balance and absence of active debt records.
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

        const guard = canDeleteContactSafely(contactData, activeDebts.length);
        if (!guard.canDelete) {
            throw new Error(guard.reason || 'Cannot delete contact.');
        }

        await deleteDoc(contactRef);
    } catch (error) {
        console.error("Error deleting contact safely: ", error);
        throw error;
    }
};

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

