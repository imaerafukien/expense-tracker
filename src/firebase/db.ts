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
    increment,
    onSnapshot
} from 'firebase/firestore';
import { db } from './config';
import type { InvestmentCategory, InvestmentHolding, InvestmentLog } from '../types/accounting';
export type { InvestmentCategory, InvestmentHolding, InvestmentLog };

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
    creditLimit?: number;
    statementClosingDay?: number;
    paymentDueDay?: number;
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

export type { Contact, DebtRecord, DebtType, DebtStatus, DebtPayment } from '../types/accounting';
import type { Contact, DebtRecord } from '../types/accounting';

export interface TransactionItem {
    name: string;
    price: number;
    proratedTotal?: number;
    category?: string;
    assignedContactId?: string;
    assignedContactName?: string;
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
// HELPER: Account Balance Delta Calculation (GAAP Asset vs Liability)
// -----------------------------------------------------------------------------

export function calculateAccountBalanceDelta(
    accountType: 'bank' | 'wallet' | 'cash' | 'credit' | undefined,
    transactionType: 'income' | 'expense' | 'transfer',
    amount: number,
    isDestination: boolean = false
): number {
    const isCreditCard = accountType === 'credit';

    if (transactionType === 'transfer') {
        if (isDestination) {
            // Money arriving at destination:
            // Paying down credit card decreases debt (-amount)
            // Receiving cash into bank/wallet increases asset (+amount)
            return isCreditCard ? -amount : amount;
        } else {
            // Money leaving source:
            // Leaving bank/wallet decreases asset (-amount)
            // Taking cash advance from credit card increases debt (+amount)
            return isCreditCard ? amount : -amount;
        }
    }

    if (transactionType === 'income') {
        // Income or refund: decreases card debt (-amount) or increases asset (+amount)
        return isCreditCard ? -amount : amount;
    }

    if (transactionType === 'expense') {
        // Expense: decreases asset (-amount) or increases credit card debt (+amount)
        return isCreditCard ? amount : -amount;
    }

    return 0;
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

        // Synchronize source account balance
        if (transaction.accountId && transaction.userId) {
            const accountRef = doc(db, 'users', transaction.userId, 'accounts', transaction.accountId);
            const snap = await getDoc(accountRef).catch(() => null);
            const accType = snap?.exists() ? (snap.data().type as Account['type']) : undefined;
            const delta = calculateAccountBalanceDelta(accType, transaction.type, transaction.amount, false);
            await updateDoc(accountRef, { balance: increment(delta) }).catch((err) => {
                console.warn('Could not update account balance:', err);
            });
        }

        // If transfer, synchronize destination account balance
        if (transaction.type === 'transfer' && transaction.toAccountId && transaction.userId) {
            const destAccountRef = doc(db, 'users', transaction.userId, 'accounts', transaction.toAccountId);
            const destSnap = await getDoc(destAccountRef).catch(() => null);
            const destType = destSnap?.exists() ? (destSnap.data().type as Account['type']) : undefined;
            const destDelta = calculateAccountBalanceDelta(destType, transaction.type, transaction.amount, true);
            await updateDoc(destAccountRef, { balance: increment(destDelta) }).catch((err) => {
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
            const data = snap.data() as Transaction;
            if (data.accountId && data.userId && typeof data.amount === 'number') {
                const accountRef = doc(db, 'users', data.userId, 'accounts', data.accountId);
                const accSnap = await getDoc(accountRef).catch(() => null);
                const accType = snap?.exists() ? (accSnap?.data()?.type as Account['type']) : undefined;
                const reverseDelta = -calculateAccountBalanceDelta(accType, data.type, data.amount, false);
                await updateDoc(accountRef, { balance: increment(reverseDelta) }).catch((err) => {
                    console.warn('Could not reverse account balance:', err);
                });
            }

            if (data.type === 'transfer' && data.toAccountId && data.userId && typeof data.amount === 'number') {
                const destAccountRef = doc(db, 'users', data.userId, 'accounts', data.toAccountId);
                const destSnap = await getDoc(destAccountRef).catch(() => null);
                const destType = destSnap?.exists() ? (destSnap.data().type as Account['type']) : undefined;
                const reverseDestDelta = -calculateAccountBalanceDelta(destType, data.type, data.amount, true);
                await updateDoc(destAccountRef, { balance: increment(reverseDestDelta) }).catch((err) => {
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

export const subscribeToTransactions = (
    userId: string,
    callback: (transactions: Transaction[]) => void
): (() => void) => {
    const q = query(
        collection(db, 'transactions'),
        where('userId', '==', userId),
        orderBy('date', 'desc')
    );

    return onSnapshot(
        q,
        (snapshot) => {
            const txs: Transaction[] = [];
            snapshot.forEach((docSnapshot) => {
                const data = docSnapshot.data();
                txs.push({
                    id: docSnapshot.id,
                    ...data,
                    date: data.date.toDate(),
                } as Transaction);
            });
            callback(txs);
        },
        (error) => {
            console.error("Error fetching transactions loop: ", error);
        }
    );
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
// 5. CONTACTS OPERATIONS (ACCOUNTS RECEIVABLE / PAYABLE PERSONS)
// -----------------------------------------------------------------------------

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

// -----------------------------------------------------------------------------
// 6. DEBT RECORDS & SETTLEMENTS
// -----------------------------------------------------------------------------

export const getDebtRecords = async (userId: string): Promise<DebtRecord[]> => {
    try {
        const q = query(
            collection(db, 'users', userId, 'debt_records'),
            orderBy('createdAt', 'desc')
        );
        const snapshot = await getDocs(q);
        return snapshot.docs.map(docSnapshot => {
            const data = docSnapshot.data();
            return {
                id: docSnapshot.id,
                ...data,
                dueDate: data.dueDate?.toDate(),
                settledAt: data.settledAt?.toDate(),
                createdAt: data.createdAt?.toDate() || new Date(),
                updatedAt: data.updatedAt?.toDate()
            } as DebtRecord;
        });
    } catch (error) {
        console.error("Error fetching debt records: ", error);
        throw error;
    }
};

export const addDebtRecord = async (debtRecord: Omit<DebtRecord, 'id'>) => {
    try {
        const rawPayload = {
            ...debtRecord,
            amountSettled: debtRecord.amountSettled || 0,
            remainingAmount: debtRecord.remainingAmount !== undefined ? debtRecord.remainingAmount : debtRecord.amount,
            status: debtRecord.status || 'pending',
            createdAt: Timestamp.now(),
            updatedAt: Timestamp.now()
        };

        const docRef = await addDoc(
            collection(db, 'users', debtRecord.userId, 'debt_records'),
            cleanFirestoreData(rawPayload)
        );

        // Update contact's running balance atomically
        // Positive delta for receivable (they owe you); negative for payable
        const delta = debtRecord.type === 'receivable' ? debtRecord.amount : -debtRecord.amount;
        const contactRef = doc(db, 'users', debtRecord.userId, 'contacts', debtRecord.contactId);
        await updateDoc(contactRef, {
            currentBalance: increment(delta),
            updatedAt: Timestamp.now()
        }).catch(err => {
            console.warn("Could not update contact balance: ", err);
        });

        return docRef.id;
    } catch (error) {
        console.error("Error adding debt record: ", error);
        throw error;
    }
};

export const recordDebtPayment = async (
    userId: string,
    params: {
        debtRecordId: string;
        contactId: string;
        amount: number;
        paymentAccountId?: string;
        paymentAccountName?: string;
        note?: string;
    }
) => {
    try {
        const debtRef = doc(db, 'users', userId, 'debt_records', params.debtRecordId);
        const debtSnap = await getDoc(debtRef);
        if (!debtSnap.exists()) {
            throw new Error('Debt record not found');
        }

        const data = debtSnap.data() as DebtRecord;
        const newAmountSettled = (data.amountSettled || 0) + params.amount;
        const newRemaining = Math.max(0, data.amount - newAmountSettled);
        const newStatus = newRemaining === 0 ? 'settled' : 'partial';

        await updateDoc(debtRef, {
            amountSettled: newAmountSettled,
            remainingAmount: newRemaining,
            status: newStatus,
            settledAt: newRemaining === 0 ? Timestamp.now() : null,
            updatedAt: Timestamp.now()
        });

        // Decrement contact's outstanding receivable balance
        const contactRef = doc(db, 'users', userId, 'contacts', params.contactId);
        const balanceDelta = data.type === 'receivable' ? -params.amount : params.amount;
        await updateDoc(contactRef, {
            currentBalance: increment(balanceDelta),
            updatedAt: Timestamp.now()
        }).catch(err => {
            console.warn("Could not update contact balance on payment: ", err);
        });

        // If a payment bank/wallet account was specified, create an income/transfer transaction to record cash inflow
        if (params.paymentAccountId) {
            await addTransaction({
                userId,
                type: data.type === 'receivable' ? 'income' : 'expense',
                amount: params.amount,
                category: 'Debt Repayment',
                account: params.paymentAccountName || 'Account',
                accountId: params.paymentAccountId,
                date: new Date(),
                note: `Repayment from ${data.contactName}: ${params.note || data.notes || 'Settled shared bill'}`
            });
        }
    } catch (error) {
        console.error("Error recording debt payment: ", error);
        throw error;
    }
};

// -----------------------------------------------------------------------------
// 7. USER ONBOARDING & DEFAULT SEEDER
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

// -----------------------------------------------------------------------------
// 8. INVESTMENT PORTFOLIO OPERATIONS
// -----------------------------------------------------------------------------

export const getInvestmentCategories = async (userId: string): Promise<InvestmentCategory[]> => {
    try {
        const q = query(collection(db, 'users', userId, 'investment_categories'), orderBy('createdAt', 'asc'));
        const snap = await getDocs(q);
        const cats: InvestmentCategory[] = [];
        snap.forEach(d => {
            const data = d.data();
            cats.push({
                id: d.id,
                ...data,
                createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : new Date()
            } as InvestmentCategory);
        });
        return cats;
    } catch (err) {
        console.error('Error getting investment categories:', err);
        return [];
    }
};

export const addInvestmentCategory = async (category: Omit<InvestmentCategory, 'id' | 'createdAt'>): Promise<string> => {
    try {
        const payload = cleanFirestoreData({ ...category, createdAt: Timestamp.now() });
        const ref = await addDoc(collection(db, 'users', category.userId, 'investment_categories'), payload);
        return ref.id;
    } catch (err) {
        console.error('Error adding investment category:', err);
        throw err;
    }
};

export const updateInvestmentCategory = async (userId: string, categoryId: string, updates: Partial<InvestmentCategory>): Promise<void> => {
    try {
        const ref = doc(db, 'users', userId, 'investment_categories', categoryId);
        await updateDoc(ref, cleanFirestoreData(updates));
    } catch (err) {
        console.error('Error updating investment category:', err);
        throw err;
    }
};

export const deleteInvestmentCategory = async (userId: string, categoryId: string): Promise<void> => {
    try {
        const ref = doc(db, 'users', userId, 'investment_categories', categoryId);
        await deleteDoc(ref);
    } catch (err) {
        console.error('Error deleting investment category:', err);
        throw err;
    }
};

// --- Holdings CRUD ---
export const getInvestments = async (userId: string): Promise<InvestmentHolding[]> => {
    try {
        const q = query(collection(db, 'users', userId, 'investments'), orderBy('createdAt', 'desc'));
        const snap = await getDocs(q);
        const holdings: InvestmentHolding[] = [];
        snap.forEach(d => {
            const data = d.data();
            holdings.push({
                id: d.id,
                ...data,
                createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : new Date(),
                updatedAt: data.updatedAt?.toDate ? data.updatedAt.toDate() : new Date(),
            } as InvestmentHolding);
        });
        return holdings;
    } catch (err) {
        console.error('Error fetching investments:', err);
        return [];
    }
};

export const addInvestmentHolding = async (holding: Omit<InvestmentHolding, 'id' | 'createdAt' | 'updatedAt'>): Promise<string> => {
    try {
        const payload = cleanFirestoreData({
            ...holding,
            createdAt: Timestamp.now(),
            updatedAt: Timestamp.now()
        });
        const ref = await addDoc(collection(db, 'users', holding.userId, 'investments'), payload);
        return ref.id;
    } catch (err) {
        console.error('Error adding investment holding:', err);
        throw err;
    }
};

export const updateInvestmentHolding = async (userId: string, holdingId: string, updates: Partial<InvestmentHolding>): Promise<void> => {
    try {
        const ref = doc(db, 'users', userId, 'investments', holdingId);
        await updateDoc(ref, cleanFirestoreData({ ...updates, updatedAt: Timestamp.now() }));
    } catch (err) {
        console.error('Error updating investment holding:', err);
        throw err;
    }
};

export const deleteInvestmentHolding = async (userId: string, holdingId: string): Promise<void> => {
    try {
        const ref = doc(db, 'users', userId, 'investments', holdingId);
        await deleteDoc(ref);
    } catch (err) {
        console.error('Error deleting investment holding:', err);
        throw err;
    }
};

// --- Investment Logs & Capital Flow ---
export const getInvestmentLogs = async (userId: string, holdingId?: string): Promise<InvestmentLog[]> => {
    try {
        let q = query(collection(db, 'users', userId, 'investment_logs'), orderBy('date', 'desc'));
        if (holdingId) {
            q = query(collection(db, 'users', userId, 'investment_logs'), where('holdingId', '==', holdingId), orderBy('date', 'desc'));
        }
        const snap = await getDocs(q);
        const logs: InvestmentLog[] = [];
        snap.forEach(d => {
            const data = d.data();
            logs.push({
                id: d.id,
                ...data,
                date: data.date?.toDate ? data.date.toDate() : new Date(),
                createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : new Date(),
            } as InvestmentLog);
        });
        return logs;
    } catch (err) {
        console.error('Error fetching investment logs:', err);
        return [];
    }
};

export const recordInvestmentLog = async (
    userId: string,
    log: Omit<InvestmentLog, 'id' | 'createdAt'>
): Promise<string> => {
    try {
        const payload = cleanFirestoreData({
            ...log,
            date: Timestamp.fromDate(log.date),
            createdAt: Timestamp.now(),
        });
        const ref = await addDoc(collection(db, 'users', userId, 'investment_logs'), payload);

        // Update holding in Firestore
        const holdingRef = doc(db, 'users', userId, 'investments', log.holdingId);
        if (log.type === 'contribution') {
            await updateDoc(holdingRef, {
                totalInvested: increment(log.amount),
                currentValue: increment(log.amount),
                updatedAt: Timestamp.now()
            });
        } else if (log.type === 'valuation_update') {
            await updateDoc(holdingRef, {
                currentValue: log.amount,
                updatedAt: Timestamp.now()
            });
        } else if (log.type === 'withdrawal') {
            await updateDoc(holdingRef, {
                currentValue: increment(-log.amount),
                updatedAt: Timestamp.now()
            });
        }

        // Deduct from bank account if contribution
        if (log.type === 'contribution' && log.sourceAccountId) {
            const accRef = doc(db, 'users', userId, 'accounts', log.sourceAccountId);
            await updateDoc(accRef, { balance: increment(-log.amount) }).catch(err => {
                console.warn('Could not deduct from source account for investment contribution:', err);
            });
        }

        // Deposit into bank account if dividend
        if (log.type === 'dividend' && log.sourceAccountId) {
            const accRef = doc(db, 'users', userId, 'accounts', log.sourceAccountId);
            await updateDoc(accRef, { balance: increment(log.amount) }).catch(err => {
                console.warn('Could not deposit dividend into account:', err);
            });
        }

        return ref.id;
    } catch (err) {
        console.error('Error recording investment log:', err);
        throw err;
    }
};



