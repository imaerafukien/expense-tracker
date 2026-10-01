import {
    collection,
    addDoc,
    doc,
    getDoc,
    updateDoc,
    query,
    where,
    orderBy,
    getDocs,
    Timestamp,
    onSnapshot,
    deleteField,
    writeBatch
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
        if (updates.parentCategoryId && updates.parentCategoryId === categoryId) {
            throw new Error('Cannot set category parent to itself');
        }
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

export const deleteCategory = async (
    userId: string,
    categoryId: string,
    reparentTargetId?: string | null
) => {
    try {
        const docRef = doc(db, 'users', userId, 'categories', categoryId);

        // Determine new parent for child categories (grandparent or null/deleteField)
        let targetParentId = reparentTargetId;
        if (targetParentId === undefined) {
            const catSnap = await getDoc(docRef);
            targetParentId = catSnap.exists() ? (catSnap.data().parentCategoryId || null) : null;
        }

        // Query direct child categories to prevent orphan / phantom roots
        const childrenQuery = query(
            collection(db, 'users', userId, 'categories'),
            where('parentCategoryId', '==', categoryId)
        );
        const childrenSnap = await getDocs(childrenQuery);

        const batch = writeBatch(db);
        for (const childDoc of childrenSnap.docs) {
            if (targetParentId) {
                batch.update(childDoc.ref, { parentCategoryId: targetParentId });
            } else {
                batch.update(childDoc.ref, { parentCategoryId: deleteField() });
            }
        }
        batch.delete(docRef);
        await batch.commit();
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

