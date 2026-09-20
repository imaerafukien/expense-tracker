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
    onSnapshot
} from 'firebase/firestore';
import { db } from './config';
import { cleanFirestoreData } from './helpers';
import type { Contact } from '../types/accounting';

export type { Contact };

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

