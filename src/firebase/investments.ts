import {
    collection,
    addDoc,
    doc,
    updateDoc,
    deleteDoc,
    query,
    where,
    orderBy,
    getDocs,
    Timestamp,
    increment
} from 'firebase/firestore';
import { db } from './config';
import { cleanFirestoreData } from './helpers';
import type { InvestmentCategory, InvestmentHolding, InvestmentLog } from '../types/accounting';

export type { InvestmentCategory, InvestmentHolding, InvestmentLog };

// --- Categories CRUD ---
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
