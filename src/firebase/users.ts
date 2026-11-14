/**
 * @purpose User Profile and Default Financial Entity Provisioning Engine.
 *          Initializes user profile documents and seeds starter accounts (Cash, BPI, GCash, Maya)
 *          and default expense/income categories for newly authenticated users.
 *
 * @primitive UserProfile (Domain: EXP)
 *
 * @invariant Only seeds default accounts and categories if the user has 0 existing accounts or categories.
 *
 * @sideEffects Writes user document and seeds account and category documents in Firestore.
 */

import { doc, getDoc, collection, writeBatch, Timestamp } from 'firebase/firestore';
import { db } from './config';
import { getAccounts } from './accounts';
import type { Account } from './accounts';
import { getCategories } from './categories';
import type { Category } from './categories';

/**
 * @purpose Seeds initial user metadata, default cash/bank accounts, and baseline expense/income categories in an atomic batch.
 *
 * @param userId Authenticated user UID.
 */
export const initializeUserData = async (userId: string) => {
    try {
        const batch = writeBatch(db);
        let hasOperations = false;

        // Ensure parent users/{userId} document exists
        const userRef = doc(db, 'users', userId);
        const userSnap = await getDoc(userRef);
        if (!userSnap.exists()) {
            batch.set(userRef, { uid: userId, defaultCurrency: 'PHP', createdAt: Timestamp.now() });
            hasOperations = true;
        }

        const accounts = await getAccounts(userId);
        const categories = await getCategories(userId);

        // Seed default accounts if user has none
        if (accounts.length === 0) {
            const defaultAccounts: Omit<Account, 'id'>[] = [
                { userId, name: 'Cash on Hand', type: 'cash', balance: 0, color: '#3FB950' },
                { userId, name: 'BPI Personal', type: 'bank', balance: 0, color: '#58A6FF' },
                { userId, name: 'GCash', type: 'wallet', balance: 0, color: '#39C5CF' },
                { userId, name: 'Maya', type: 'wallet', balance: 0, color: '#BC8CFF' },
            ];

            for (const acc of defaultAccounts) {
                const newDocRef = doc(collection(db, 'users', userId, 'accounts'));
                batch.set(newDocRef, { ...acc, createdAt: Timestamp.now() });
                hasOperations = true;
            }
        }

        // Seed default categories if user has none
        if (categories.length === 0) {
            const defaultCategories: Omit<Category, 'id'>[] = [
                { userId, name: 'Food & Dining', type: 'expense', element: 'expense', icon: 'Utensils', color: '#D29922' },
                { userId, name: 'Transportation', type: 'expense', element: 'expense', icon: 'Car', color: '#39C5CF' },
                { userId, name: 'Housing & Rent', type: 'expense', element: 'expense', icon: 'Home', color: '#FF7B72' },
                { userId, name: 'Utilities & Bills', type: 'expense', element: 'expense', icon: 'Zap', color: '#58A6FF' },
                { userId, name: 'Shopping & Leisure', type: 'expense', element: 'expense', icon: 'ShoppingBag', color: '#F0883E' },
                { userId, name: 'Salary / Income', type: 'income', element: 'income', icon: 'DollarSign', color: '#3FB950' },
                { userId, name: 'Investments', type: 'income', element: 'income', icon: 'TrendingUp', color: '#3FB950' },
            ];

            for (const cat of defaultCategories) {
                const newDocRef = doc(collection(db, 'users', userId, 'categories'));
                batch.set(newDocRef, { ...cat, createdAt: Timestamp.now() });
                hasOperations = true;
            }
        }

        if (hasOperations) {
            await batch.commit();
            console.log(`Initialized user data, default accounts and categories for user: ${userId}`);
        }
    } catch (error) {
        console.error("Error initializing user data: ", error);
    }
};
