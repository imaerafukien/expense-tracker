import {
    collection,
    addDoc,
    doc,
    getDoc,
    updateDoc,
    query,
    orderBy,
    getDocs,
    Timestamp,
    increment
} from 'firebase/firestore';
import { db } from './config';
import { cleanFirestoreData } from './helpers';
import { addTransaction } from './transactions';
import type { DebtRecord, DebtType, DebtStatus, DebtPayment } from '../types/accounting';

export type { DebtRecord, DebtType, DebtStatus, DebtPayment };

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
