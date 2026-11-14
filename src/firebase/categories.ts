/**
 * @purpose Financial Category Taxonomy and Hierarchy Repository.
 *          Manages multi-tier category taxonomy, self-parenting prevention, safe orphan reparenting
 *          during deletions, and real-time reactive Firestore listeners.
 *
 * @primitive Category (Domain: EXP)
 *
 * @invariant 1. Categories cannot be parented to themselves.
 * @invariant 2. Category deletion atomically reparents direct children to grandparent or root to prevent orphan drift.
 *
 * @sideEffects Mutates documents in `users/{userId}/categories` subcollection in Cloud Firestore.
 *
 * @whyNot Hard-coded static categories: Dynamic user-created categories and subcategories enable custom
 *         taxonomies while maintaining institutional accounting classifications.
 */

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

/**
 * @purpose Core accounting classification element (expense, income, liability, equity, asset).
 */
export type AccountingElement = 'expense' | 'income' | 'liability' | 'equity' | 'asset';

/**
 * @purpose Category domain entity representing a spending or income bucket in the financial taxonomy.
 */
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

/**
 * @purpose Retrieves all categories for a user sorted alphabetically by name.
 *
 * @primitive Category (Domain: EXP)
 *
 * @sideEffects Pure read query from Firestore.
 *
 * @param userId Target user UID.
 * @returns Array of Category objects.
 */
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

/**
 * @purpose Adds a new financial category document to Firestore with sanitized payload and timestamp.
 *
 * @primitive Category (Domain: EXP)
 *
 * @sideEffects Writes a new document to `users/{userId}/categories`.
 *
 * @param category Category data to create.
 * @returns Created Firestore document ID.
 */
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

/**
 * @purpose Updates an existing category document with partial updates and validates self-parenting guardrails.
 *
 * @primitive Category (Domain: EXP)
 *
 * @invariant Category cannot set its parentCategoryId to its own categoryId.
 *
 * @sideEffects Updates Firestore document at `users/{userId}/categories/{categoryId}`.
 *
 * @param userId Target user UID.
 * @param categoryId Target category document ID.
 * @param updates Partial category fields to update.
 */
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

/**
 * @purpose Deletes a category and atomically reparents its child categories to prevent orphan or phantom root nodes.
 *
 * @primitive Category (Domain: EXP)
 *
 * @invariant Children are reparented in the same atomic writeBatch before the parent is deleted.
 *
 * @sideEffects Commits writeBatch updating children and deleting target document in Firestore.
 *
 * @param userId Target user UID.
 * @param categoryId Target category document ID to delete.
 * @param reparentTargetId Optional explicit parent ID to assign children; defaults to grandparent.
 */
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

/**
 * @purpose Subscribes to real-time changes in user categories collection sorted alphabetically by name.
 *
 * @primitive Category (Domain: EXP)
 *
 * @sideEffects Establishes Firestore onSnapshot real-time listener.
 *
 * @param userId Target user UID.
 * @param callback Observer callback invoked on collection updates.
 * @param onError Optional error handler.
 * @returns Unsubscribe teardown function.
 */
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
