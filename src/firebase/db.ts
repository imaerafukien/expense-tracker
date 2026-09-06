import {
    collection,
    addDoc,
    doc,
    getDoc,
    updateDoc,
    deleteDoc,
    query,
    where,
    orderBy,
    getDocs,
    Timestamp,
    writeBatch,
    increment
} from 'firebase/firestore';
import { db } from './config';

// -----------------------------------------------------------------------------
// 1. DATA MODELS
// -----------------------------------------------------------------------------

export interface Account {
    id?: string;
    userId: string;
    name: string;
    type: 'bank' | 'wallet' | 'cash' | 'credit';
    balance?: number;
    color?: string;
    createdAt?: Date;
}

export interface Category {
    id?: string;
    userId: string;
    name: string;
    type: 'expense' | 'income';
    icon?: string;
    color?: string;
    createdAt?: Date;
}

export interface TransactionItem {
    name: string;
    price: number;
    proratedTotal?: number;
    category?: string;
}

export interface Transaction {
    id?: string;
    userId: string;
    type: 'income' | 'expense' | 'transfer';
    amount: number;
    category: string;
    categoryId?: string;
    account: string;
    accountId?: string;
    toAccount?: string;
    toAccountId?: string;
    date: Date;
    merchant?: string;
    note?: string;
    receiptUrl?: string;
    itemizedBreakdown?: TransactionItem[];
    createdAt?: Date;
}


// -----------------------------------------------------------------------------
// HELPER: Strip undefined values (Firestore rejects undefined fields)
// -----------------------------------------------------------------------------

function cleanFirestoreData<T>(obj: T): T {
    if (obj === null || obj === undefined) {
        return obj;
    }
    if (Array.isArray(obj)) {
        return obj
            .filter((item) => item !== undefined)
            .map((item) => cleanFirestoreData(item)) as unknown as T;
    }
    if (typeof obj === 'object' && !(obj instanceof Timestamp) && !(obj instanceof Date)) {
        const cleaned: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(obj)) {
            if (value !== undefined) {
                cleaned[key] = cleanFirestoreData(value);
            }
        }
        return cleaned as T;
    }
    return obj;
}

// -----------------------------------------------------------------------------
// 2. TRANSACTION OPERATIONS
// -----------------------------------------------------------------------------

export const addTransaction = async (transaction: Transaction) => {
    try {
        const rawPayload: Record<string, unknown> = {
            ...transaction,
            date: Timestamp.fromDate(transaction.date),
            createdAt: Timestamp.now()
        };
        const payload = cleanFirestoreData(rawPayload);

        const docRef = await addDoc(collection(db, 'transactions'), payload);

        // Synchronize account balance
        if (transaction.accountId && transaction.userId) {
            const accountRef = doc(db, 'users', transaction.userId, 'accounts', transaction.accountId);
            const delta = transaction.type === 'income' ? transaction.amount : -transaction.amount;
            await updateDoc(accountRef, { balance: increment(delta) }).catch((err) => {
                console.warn('Could not update account balance:', err);
            });
        }

        // If transfer, increment destination account
        if (transaction.type === 'transfer' && transaction.toAccountId && transaction.userId) {
            const destAccountRef = doc(db, 'users', transaction.userId, 'accounts', transaction.toAccountId);
            await updateDoc(destAccountRef, { balance: increment(transaction.amount) }).catch((err) => {
                console.warn('Could not update destination account balance:', err);
            });
        }

        return docRef.id;
    } catch (error) {
        console.error("Error adding transaction: ", error);
        throw error;
    }
};

export const updateTransaction = async (transactionId: string, updates: Partial<Transaction>) => {
    try {
        const docRef = doc(db, 'transactions', transactionId);
        const rawPayload: Record<string, unknown> = { ...updates };
        if (updates.date) {
            rawPayload.date = Timestamp.fromDate(updates.date);
        }
        delete rawPayload.id; // Do not store document ID inside document body
        const payload = cleanFirestoreData(rawPayload);

        await updateDoc(docRef, payload);
    } catch (error) {
        console.error("Error updating transaction: ", error);
        throw error;
    }
};

export const deleteTransaction = async (transactionId: string) => {
    try {
        const docRef = doc(db, 'transactions', transactionId);

        // Reverse transaction effect on account balance before deleting
        const snap = await getDoc(docRef);
        if (snap.exists()) {
            const data = snap.data();
            if (data.accountId && data.userId && typeof data.amount === 'number') {
                const accountRef = doc(db, 'users', data.userId, 'accounts', data.accountId);
                // Reversing: income deduction, expense addition
                const reverseDelta = data.type === 'income' ? -data.amount : data.amount;
                await updateDoc(accountRef, { balance: increment(reverseDelta) }).catch((err) => {
                    console.warn('Could not reverse account balance:', err);
                });
            }

            if (data.type === 'transfer' && data.toAccountId && data.userId && typeof data.amount === 'number') {
                const destAccountRef = doc(db, 'users', data.userId, 'accounts', data.toAccountId);
                await updateDoc(destAccountRef, { balance: increment(-data.amount) }).catch((err) => {
                    console.warn('Could not reverse destination account balance:', err);
                });
            }
        }

        await deleteDoc(docRef);
    } catch (error) {
        console.error("Error deleting transaction: ", error);
        throw error;
    }
};


export const getUserTransactions = async (userId: string) => {
    try {
        const q = query(
            collection(db, 'transactions'),
            where('userId', '==', userId),
            orderBy('date', 'desc')
        );

        const querySnapshot = await getDocs(q);
        return querySnapshot.docs.map(docSnapshot => {
            const data = docSnapshot.data();
            return {
                id: docSnapshot.id,
                ...data,
                date: data.date.toDate(),
                createdAt: data.createdAt?.toDate()
            } as Transaction;
        });
    } catch (error) {
        console.error("Error getting transactions: ", error);
        throw error;
    }
};

// -----------------------------------------------------------------------------
// 3. ACCOUNTS OPERATIONS
// -----------------------------------------------------------------------------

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
        return docRef.id;
    } catch (error) {
        console.error("Error adding account: ", error);
        throw error;
    }
};

export const updateAccount = async (userId: string, accountId: string, updates: Partial<Account>) => {
    try {
        const docRef = doc(db, 'users', userId, 'accounts', accountId);
        const payload = { ...updates };
        delete payload.id;
        await updateDoc(docRef, cleanFirestoreData(payload));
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

// -----------------------------------------------------------------------------
// 4. CATEGORIES OPERATIONS
// -----------------------------------------------------------------------------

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

export const updateCategory = async (userId: string, categoryId: string, updates: Partial<Category>) => {
    try {
        const docRef = doc(db, 'users', userId, 'categories', categoryId);
        const payload = { ...updates };
        delete payload.id;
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

// -----------------------------------------------------------------------------
// 5. USER ONBOARDING & DEFAULT SEEDER
// -----------------------------------------------------------------------------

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

