import { doc, getDoc, collection, writeBatch, Timestamp } from 'firebase/firestore';
import { db } from './config';
import { getAccounts } from './accounts';
import type { Account } from './accounts';
import { getCategories } from './categories';
import type { Category } from './categories';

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
                { userId, name: 'Cash on Hand', type: 'cash', balance: 0, color: '#10B981' },
                { userId, name: 'BPI Personal', type: 'bank', balance: 0, color: '#3B82F6' },
                { userId, name: 'GCash', type: 'wallet', balance: 0, color: '#0EA5E9' },
                { userId, name: 'Maya', type: 'wallet', balance: 0, color: '#8B5CF6' },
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
                { userId, name: 'Food & Dining', type: 'expense', icon: 'Utensils', color: '#EF4444' },
                { userId, name: 'Transportation', type: 'expense', icon: 'Car', color: '#F59E0B' },
                { userId, name: 'Housing & Rent', type: 'expense', icon: 'Home', color: '#8B5CF6' },
                { userId, name: 'Utilities & Bills', type: 'expense', icon: 'Zap', color: '#3B82F6' },
                { userId, name: 'Shopping & Leisure', type: 'expense', icon: 'ShoppingBag', color: '#EC4899' },
                { userId, name: 'Salary / Income', type: 'income', icon: 'DollarSign', color: '#10B981' },
                { userId, name: 'Investments', type: 'income', icon: 'TrendingUp', color: '#06B6D4' },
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
