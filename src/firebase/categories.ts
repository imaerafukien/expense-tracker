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
    deleteField
} from 'firebase/firestore';
import { db } from './config';
import { cleanFirestoreData } from './helpers';

export type AccountingElement = 'expense' | 'income' | 'liability' | 'equity' | 'asset';

export interface Category {
    id?: string;
    userId: string;
    name: string;
    type: 'expense' | 'income';
    element?: AccountingElement;
    icon?: string;
    color?: string;
    parentCategoryId?: string | null;
    createdAt?: Date;
}

export const getCategories = async (userId: string): Promise<Category[]> => {
    try {
        const q = query(collection(db, 'users', userId, 'categories'), orderBy('name', 'asc'));
        const snapshot = await getDocs(q);
        return snapshot.docs.map(docSnapshot => ({
            id: docSnapshot.id,
            ...docSnapshot.data(),
            createdAt: docSnapshot.data().createdAt?.toDate()
        } as Category));
    } catch (error) {
        console.error("Error fetching categories: ", error);
        throw error;
    }
};

export const addCategory = async (category: Category) => {
    try {
        const rawPayload = {
            ...category,
            createdAt: Timestamp.now()
        };
        const docRef = await addDoc(
            collection(db, 'users', category.userId, 'categories'),
            cleanFirestoreData(rawPayload)
        );
        return docRef.id;
    } catch (error) {
        console.error("Error adding category: ", error);
        throw error;
    }
};

export const updateCategory = async (userId: string, categoryId: string, updates: Partial<Category> & { parentCategoryId?: string | null }) => {
    try {
        const docRef = doc(db, 'users', userId, 'categories', categoryId);
        const payload: Record<string, unknown> = { ...updates };
        delete payload.id;
        if (updates.parentCategoryId === null || updates.parentCategoryId === '') {
            payload.parentCategoryId = deleteField();
        }
        await updateDoc(docRef, cleanFirestoreData(payload));
    } catch (error) {
        console.error("Error updating category: ", error);
        throw error;
    }
};

export const deleteCategory = async (userId: string, categoryId: string) => {
    try {
        const docRef = doc(db, 'users', userId, 'categories', categoryId);
        await deleteDoc(docRef);
    } catch (error) {
        console.error("Error deleting category: ", error);
        throw error;
    }
};

export const subscribeToCategories = (
    userId: string,
    callback: (categories: Category[]) => void,
    onError?: (error: Error) => void
): (() => void) => {
    const q = query(collection(db, 'users', userId, 'categories'), orderBy('name', 'asc'));
    return onSnapshot(
        q,
        (snapshot) => {
            const cats = snapshot.docs.map(docSnapshot => ({
                id: docSnapshot.id,
                ...docSnapshot.data(),
                createdAt: docSnapshot.data().createdAt?.toDate()
            } as Category));
            callback(cats);
        },
        (error) => {
            console.error("Error subscribing to categories: ", error);
            if (onError) onError(error);
        }
    );
};

