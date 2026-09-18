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
// HELPER: Local Dev Mock Store (Offline testing for dev- users, DCE in prod)
// -----------------------------------------------------------------------------

export const isDevUser = (userId?: string) => Boolean(import.meta.env.DEV && userId && userId.startsWith('dev-'));

export const getDevStore = <T>(key: string, defaultVal: T): T => {
    try {
        const item = localStorage.getItem(`dev_mock_${key}`);
        return item ? JSON.parse(item) : defaultVal;
    } catch {
        return defaultVal;
    }
};

export const setDevStore = <T>(key: string, val: T): void => {
    try {
        localStorage.setItem(`dev_mock_${key}`, JSON.stringify(val));
        if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('dev_store_change', { detail: { key } }));
        }
    } catch (e) {
        console.warn('Failed to persist dev store:', e);
    }
};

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
    if (isDevUser(transaction.userId)) {
        const txs = getDevStore<Transaction[]>(`transactions_${transaction.userId}`, []);
        const id = `tx-${Date.now()}`;
        txs.unshift({ ...transaction, id, createdAt: new Date() });
        setDevStore(`transactions_${transaction.userId}`, txs);

        // Synchronize dev accounts
        const accounts = getDevStore<Account[]>(`accounts_${transaction.userId}`, []);
        if (transaction.accountId) {
            const accIdx = accounts.findIndex(a => a.id === transaction.accountId);
            if (accIdx !== -1) {
                const delta = calculateAccountBalanceDelta(accounts[accIdx].type, transaction.type, transaction.amount, false);
                accounts[accIdx].balance = (accounts[accIdx].balance || 0) + delta;
            }
        }
        if (transaction.type === 'transfer' && transaction.toAccountId) {
            const toAccIdx = accounts.findIndex(a => a.id === transaction.toAccountId);
            if (toAccIdx !== -1) {
                const toDelta = calculateAccountBalanceDelta(accounts[toAccIdx].type, transaction.type, transaction.amount, true);
                accounts[toAccIdx].balance = (accounts[toAccIdx].balance || 0) + toDelta;
            }
        }
        setDevStore(`accounts_${transaction.userId}`, accounts);
        return id;
    }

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

export const deleteTransaction = async (transactionId: string, userId?: string) => {
    const devUserId = userId || (import.meta.env.DEV ? 'dev-test-user-001' : undefined);
    if (devUserId && isDevUser(devUserId)) {
        const txs = getDevStore<Transaction[]>(`transactions_${devUserId}`, []);
        const txToDelete = txs.find(t => t.id === transactionId);
        if (txToDelete) {
            const accounts = getDevStore<Account[]>(`accounts_${devUserId}`, []);
            if (txToDelete.accountId) {
                const accIdx = accounts.findIndex(a => a.id === txToDelete.accountId);
                if (accIdx !== -1) {
                    const reverseDelta = -calculateAccountBalanceDelta(accounts[accIdx].type, txToDelete.type, txToDelete.amount, false);
                    accounts[accIdx].balance = (accounts[accIdx].balance || 0) + reverseDelta;
                }
            }
            if (txToDelete.type === 'transfer' && txToDelete.toAccountId) {
                const toAccIdx = accounts.findIndex(a => a.id === txToDelete.toAccountId);
                if (toAccIdx !== -1) {
                    const toReverse = -calculateAccountBalanceDelta(accounts[toAccIdx].type, txToDelete.type, txToDelete.amount, true);
                    accounts[toAccIdx].balance = (accounts[toAccIdx].balance || 0) + toReverse;
                }
            }
            setDevStore(`accounts_${devUserId}`, accounts);
            setDevStore(`transactions_${devUserId}`, txs.filter(t => t.id !== transactionId));
        }
        return;
    }

    try {
        const docRef = doc(db, 'transactions', transactionId);

        // Reverse transaction effect on account balance before deleting
        const snap = await getDoc(docRef);
        if (snap.exists()) {
            const data = snap.data() as Transaction;
            if (data.accountId && data.userId && typeof data.amount === 'number') {
                const accountRef = doc(db, 'users', data.userId, 'accounts', data.accountId);
                const accSnap = await getDoc(accountRef).catch(() => null);
                const accType = accSnap?.exists() ? (accSnap.data().type as Account['type']) : undefined;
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
    if (isDevUser(userId)) {
        const notify = () => {
            const raw = getDevStore<Transaction[]>(`transactions_${userId}`, []);
            const txs = raw.map(t => ({
                ...t,
                date: t.date ? new Date(t.date) : new Date(),
                createdAt: t.createdAt ? new Date(t.createdAt) : new Date(),
            }));
            callback(txs);
        };

        notify();
        const handler = () => notify();
        window.addEventListener('storage', handler);
        window.addEventListener('dev_store_change', handler);

        return () => {
            window.removeEventListener('storage', handler);
            window.removeEventListener('dev_store_change', handler);
        };
    }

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
    if (isDevUser(userId)) {
        return getDevStore<Account[]>(`accounts_${userId}`, []);
    }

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
    if (isDevUser(account.userId)) {
        const list = getDevStore<Account[]>(`accounts_${account.userId}`, []);
        const id = `acc-${Date.now()}`;
        list.push({ ...account, id, createdAt: new Date() });
        setDevStore(`accounts_${account.userId}`, list);
        return id;
    }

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
    if (isDevUser(userId)) {
        const list = getDevStore<Account[]>(`accounts_${userId}`, []);
        const idx = list.findIndex(a => a.id === accountId);
        if (idx !== -1) {
            list[idx] = { ...list[idx], ...updates };
            setDevStore(`accounts_${userId}`, list);
        }
        return;
    }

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
    if (isDevUser(userId)) {
        const list = getDevStore<Account[]>(`accounts_${userId}`, []);
        setDevStore(`accounts_${userId}`, list.filter(a => a.id !== accountId));
        return;
    }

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
    if (isDevUser(userId)) {
        return getDevStore<Category[]>(`categories_${userId}`, []);
    }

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
    if (isDevUser(category.userId)) {
        const list = getDevStore<Category[]>(`categories_${category.userId}`, []);
        const id = `cat-${Date.now()}`;
        list.push({ ...category, id, createdAt: new Date() });
        setDevStore(`categories_${category.userId}`, list);
        return id;
    }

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
    if (isDevUser(userId)) {
        const list = getDevStore<Category[]>(`categories_${userId}`, []);
        const idx = list.findIndex(c => c.id === categoryId);
        if (idx !== -1) {
            list[idx] = { ...list[idx], ...updates };
            setDevStore(`categories_${userId}`, list);
        }
        return;
    }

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
    if (isDevUser(userId)) {
        const list = getDevStore<Category[]>(`categories_${userId}`, []);
        setDevStore(`categories_${userId}`, list.filter(c => c.id !== categoryId));
        return;
    }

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
    if (isDevUser(userId)) {
        return getDevStore<Contact[]>(`contacts_${userId}`, []);
    }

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
    if (isDevUser(contact.userId)) {
        const list = getDevStore<Contact[]>(`contacts_${contact.userId}`, []);
        const id = `contact-${Date.now()}`;
        const newContact: Contact = {
            ...contact,
            id,
            currentBalance: contact.currentBalance || 0,
            createdAt: new Date(),
            updatedAt: new Date()
        };
        list.push(newContact);
        setDevStore(`contacts_${contact.userId}`, list);
        return id;
    }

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
    if (isDevUser(userId)) {
        const list = getDevStore<Contact[]>(`contacts_${userId}`, []);
        const idx = list.findIndex(c => c.id === contactId);
        if (idx !== -1) {
            list[idx] = { ...list[idx], ...updates, updatedAt: new Date() };
            setDevStore(`contacts_${userId}`, list);
        }
        return;
    }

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
    if (isDevUser(userId)) {
        const list = getDevStore<Contact[]>(`contacts_${userId}`, []);
        setDevStore(`contacts_${userId}`, list.filter(c => c.id !== contactId));
        return;
    }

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
    if (isDevUser(userId)) {
        return getDevStore<DebtRecord[]>(`debts_${userId}`, []);
    }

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
    if (isDevUser(debtRecord.userId)) {
        const debts = getDevStore<DebtRecord[]>(`debts_${debtRecord.userId}`, []);
        const id = `debt-${Date.now()}`;
        const newRecord: DebtRecord = {
            ...debtRecord,
            id,
            amountSettled: debtRecord.amountSettled || 0,
            remainingAmount: debtRecord.remainingAmount !== undefined ? debtRecord.remainingAmount : debtRecord.amount,
            status: debtRecord.status || 'pending',
            createdAt: new Date(),
            updatedAt: new Date()
        };
        debts.unshift(newRecord);
        setDevStore(`debts_${debtRecord.userId}`, debts);

        // Update contact's running balance
        const delta = debtRecord.type === 'receivable' ? debtRecord.amount : -debtRecord.amount;
        const contacts = getDevStore<Contact[]>(`contacts_${debtRecord.userId}`, []);
        const cIdx = contacts.findIndex(c => c.id === debtRecord.contactId);
        if (cIdx !== -1) {
            contacts[cIdx].currentBalance = (contacts[cIdx].currentBalance || 0) + delta;
            contacts[cIdx].updatedAt = new Date();
            setDevStore(`contacts_${debtRecord.userId}`, contacts);
        }
        return id;
    }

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
    if (isDevUser(userId)) {
        const debts = getDevStore<DebtRecord[]>(`debts_${userId}`, []);
        const debtIdx = debts.findIndex(d => d.id === params.debtRecordId);
        if (debtIdx === -1) throw new Error('Debt record not found');
        const data = debts[debtIdx];
        const newAmountSettled = (data.amountSettled || 0) + params.amount;
        const newRemaining = Math.max(0, data.amount - newAmountSettled);
        const newStatus = newRemaining === 0 ? 'settled' : 'partial';

        debts[debtIdx] = {
            ...data,
            amountSettled: newAmountSettled,
            remainingAmount: newRemaining,
            status: newStatus,
            settledAt: newRemaining === 0 ? new Date() : undefined,
            updatedAt: new Date()
        };
        setDevStore(`debts_${userId}`, debts);

        // Update contact balance
        const delta = data.type === 'receivable' ? -params.amount : params.amount;
        const contacts = getDevStore<Contact[]>(`contacts_${userId}`, []);
        const cIdx = contacts.findIndex(c => c.id === params.contactId);
        if (cIdx !== -1) {
            contacts[cIdx].currentBalance = (contacts[cIdx].currentBalance || 0) + delta;
            contacts[cIdx].updatedAt = new Date();
            setDevStore(`contacts_${userId}`, contacts);
        }

        // Record a transaction for the repayment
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
        return `pay-${Date.now()}`;
    }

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
    if (isDevUser(userId)) {
        const txs = getDevStore<Transaction[]>(`transactions_${userId}`, []);
        const accounts = getDevStore<Account[]>(`accounts_${userId}`, []);
        if (txs.length === 0 || accounts.length === 0) {
            const { seedAllDevData } = await import('../utils/devMockData');
            seedAllDevData(userId);
        }
        return;
    }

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
    if (isDevUser(userId)) {
        let cats = getDevStore<InvestmentCategory[]>(`investment_categories_${userId}`, []);
        if (cats.length === 0) {
            cats = [
                { id: 'dev-inv-cat-stocks', userId, name: 'Stocks & Equities', color: '#3B82F6', icon: 'TrendingUp', isDefault: true, createdAt: new Date() },
                { id: 'dev-inv-cat-funds', userId, name: 'Mutual & Bond Funds', color: '#8B5CF6', icon: 'PieChart', isDefault: true, createdAt: new Date() },
                { id: 'dev-inv-cat-mp2', userId, name: 'Voluntary Savings (Pag-IBIG MP2)', color: '#10B981', icon: 'Landmark', isDefault: true, createdAt: new Date() },
                { id: 'dev-inv-cat-crypto', userId, name: 'Cryptocurrency', color: '#F59E0B', icon: 'Coins', isDefault: true, createdAt: new Date() },
                { id: 'dev-inv-cat-re', userId, name: 'Real Estate & REITs', color: '#EC4899', icon: 'Building', isDefault: true, createdAt: new Date() },
                { id: 'dev-inv-cat-other', userId, name: 'Other Assets', color: '#6B7280', icon: 'Briefcase', isDefault: true, createdAt: new Date() },
            ];
            setDevStore(`investment_categories_${userId}`, cats);
        }
        return cats;
    }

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
    if (isDevUser(category.userId)) {
        const cats = getDevStore<InvestmentCategory[]>(`investment_categories_${category.userId}`, []);
        const id = `inv-cat-${Date.now()}`;
        const newCat: InvestmentCategory = { ...category, id, createdAt: new Date() };
        cats.push(newCat);
        setDevStore(`investment_categories_${category.userId}`, cats);
        return id;
    }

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
    if (isDevUser(userId)) {
        const cats = getDevStore<InvestmentCategory[]>(`investment_categories_${userId}`, []);
        const idx = cats.findIndex(c => c.id === categoryId);
        if (idx !== -1) {
            cats[idx] = { ...cats[idx], ...updates };
            setDevStore(`investment_categories_${userId}`, cats);
        }
        return;
    }

    try {
        const ref = doc(db, 'users', userId, 'investment_categories', categoryId);
        await updateDoc(ref, cleanFirestoreData(updates));
    } catch (err) {
        console.error('Error updating investment category:', err);
        throw err;
    }
};

export const deleteInvestmentCategory = async (userId: string, categoryId: string): Promise<void> => {
    if (isDevUser(userId)) {
        const cats = getDevStore<InvestmentCategory[]>(`investment_categories_${userId}`, []);
        setDevStore(`investment_categories_${userId}`, cats.filter(c => c.id !== categoryId));
        return;
    }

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
    if (isDevUser(userId)) {
        let holdings = getDevStore<InvestmentHolding[]>(`investments_${userId}`, []);
        if (holdings.length === 0) {
            holdings = [
                {
                    id: 'dev-hold-mp2',
                    userId,
                    name: 'Pag-IBIG MP2 Account',
                    categoryId: 'dev-inv-cat-mp2',
                    categoryName: 'Voluntary Savings (Pag-IBIG MP2)',
                    institution: 'Pag-IBIG Fund',
                    symbol: 'MP2',
                    totalInvested: 50000,
                    currentValue: 53500,
                    notes: 'Government-guaranteed tax-free dividend fund (maturity 2029)',
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
                {
                    id: 'dev-hold-col',
                    userId,
                    name: 'COL Financial - PSEi Index',
                    categoryId: 'dev-inv-cat-stocks',
                    categoryName: 'Stocks & Equities',
                    institution: 'COL Financial',
                    symbol: 'FMETF',
                    quantity: 250,
                    totalInvested: 25000,
                    currentValue: 26200,
                    notes: 'Philippine Stock Exchange Index Fund',
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
                {
                    id: 'dev-hold-btc',
                    userId,
                    name: 'Bitcoin (BTC)',
                    categoryId: 'dev-inv-cat-crypto',
                    categoryName: 'Cryptocurrency',
                    institution: 'Coins.ph',
                    symbol: 'BTC',
                    quantity: 0.005,
                    totalInvested: 20000,
                    currentValue: 28500,
                    notes: 'Long term cold stash',
                    createdAt: new Date(),
                    updatedAt: new Date(),
                }
            ];
            setDevStore(`investments_${userId}`, holdings);
        }
        return holdings;
    }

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
    if (isDevUser(holding.userId)) {
        const holdings = getDevStore<InvestmentHolding[]>(`investments_${holding.userId}`, []);
        const id = `hold-${Date.now()}`;
        const newHolding: InvestmentHolding = { ...holding, id, createdAt: new Date(), updatedAt: new Date() };
        holdings.unshift(newHolding);
        setDevStore(`investments_${holding.userId}`, holdings);
        return id;
    }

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
    if (isDevUser(userId)) {
        const holdings = getDevStore<InvestmentHolding[]>(`investments_${userId}`, []);
        const idx = holdings.findIndex(h => h.id === holdingId);
        if (idx !== -1) {
            holdings[idx] = { ...holdings[idx], ...updates, updatedAt: new Date() };
            setDevStore(`investments_${userId}`, holdings);
        }
        return;
    }

    try {
        const ref = doc(db, 'users', userId, 'investments', holdingId);
        await updateDoc(ref, cleanFirestoreData({ ...updates, updatedAt: Timestamp.now() }));
    } catch (err) {
        console.error('Error updating investment holding:', err);
        throw err;
    }
};

export const deleteInvestmentHolding = async (userId: string, holdingId: string): Promise<void> => {
    if (isDevUser(userId)) {
        const holdings = getDevStore<InvestmentHolding[]>(`investments_${userId}`, []);
        setDevStore(`investments_${userId}`, holdings.filter(h => h.id !== holdingId));
        return;
    }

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
    if (isDevUser(userId)) {
        const logs = getDevStore<InvestmentLog[]>(`investment_logs_${userId}`, []);
        const filtered = holdingId ? logs.filter(l => l.holdingId === holdingId) : logs;
        return filtered.map(l => ({
            ...l,
            date: l.date ? new Date(l.date) : new Date(),
            createdAt: l.createdAt ? new Date(l.createdAt) : new Date(),
        }));
    }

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
    if (isDevUser(userId)) {
        const logs = getDevStore<InvestmentLog[]>(`investment_logs_${userId}`, []);
        const id = `inv-log-${Date.now()}`;
        const newLog: InvestmentLog = { ...log, id, createdAt: new Date() };
        logs.unshift(newLog);
        setDevStore(`investment_logs_${userId}`, logs);

        // Update holding
        const holdings = getDevStore<InvestmentHolding[]>(`investments_${userId}`, []);
        const hIdx = holdings.findIndex(h => h.id === log.holdingId);
        if (hIdx !== -1) {
            if (log.type === 'contribution') {
                holdings[hIdx].totalInvested = (holdings[hIdx].totalInvested || 0) + log.amount;
                holdings[hIdx].currentValue = (holdings[hIdx].currentValue || 0) + log.amount;
            } else if (log.type === 'valuation_update') {
                holdings[hIdx].currentValue = log.amount;
            } else if (log.type === 'withdrawal') {
                holdings[hIdx].currentValue = Math.max(0, (holdings[hIdx].currentValue || 0) - log.amount);
            }
            holdings[hIdx].updatedAt = new Date();
            setDevStore(`investments_${userId}`, holdings);
        }

        // If contribution came from a bank/wallet, deduct from source account!
        if (log.type === 'contribution' && log.sourceAccountId) {
            const accounts = getDevStore<Account[]>(`accounts_${userId}`, []);
            const aIdx = accounts.findIndex(a => a.id === log.sourceAccountId);
            if (aIdx !== -1) {
                accounts[aIdx].balance = (accounts[aIdx].balance || 0) - log.amount;
                setDevStore(`accounts_${userId}`, accounts);
            }
        }

        // If dividend deposited into bank/wallet, add to destination account!
        if (log.type === 'dividend' && log.sourceAccountId) {
            const accounts = getDevStore<Account[]>(`accounts_${userId}`, []);
            const aIdx = accounts.findIndex(a => a.id === log.sourceAccountId);
            if (aIdx !== -1) {
                accounts[aIdx].balance = (accounts[aIdx].balance || 0) + log.amount;
                setDevStore(`accounts_${userId}`, accounts);
            }
        }

        return id;
    }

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


