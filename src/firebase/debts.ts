import {
    collection,
    addDoc,
    doc,
    updateDoc,
    query,
    orderBy,
    getDocs,
    Timestamp,
    increment,
    runTransaction,
    onSnapshot
} from 'firebase/firestore';
import { db } from './config';
import { cleanFirestoreData, calculateAccountBalanceDelta } from './helpers';
import type { Account } from './accounts';
import type { DebtRecord, DebtType, DebtStatus, DebtPayment } from '../types/accounting';

export type { DebtRecord, DebtType, DebtStatus, DebtPayment };

export const getDebtRecords = async (userId: string): Promise<DebtRecord[]> => {
    try {
        const q = query(
            collection(db, 'users', userId, 'debt_records'),
            orderBy('createdAt', 'desc')
        );
        const querySnapshot = await getDocs(q);
        const debts: DebtRecord[] = [];

        querySnapshot.forEach((doc) => {
            const data = doc.data();
            debts.push({
                id: doc.id,
                ...data,
                dueDate: data.dueDate?.toDate ? data.dueDate.toDate() : null,
                createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : new Date(),
                settledAt: data.settledAt?.toDate ? data.settledAt.toDate() : null
            } as DebtRecord);
        });

        return debts;
    } catch (error) {
        console.error("Error fetching debt records: ", error);
        return [];
    }
};

export const subscribeToDebtRecords = (
    userId: string,
    callback: (debts: DebtRecord[]) => void,
    onError?: (error: Error) => void
): (() => void) => {
    const q = query(
        collection(db, 'users', userId, 'debt_records'),
        orderBy('createdAt', 'desc')
    );
    return onSnapshot(
        q,
        (snapshot) => {
            const debts: DebtRecord[] = [];
            snapshot.forEach((docSnapshot) => {
                const data = docSnapshot.data();
                debts.push({
                    id: docSnapshot.id,
                    ...data,
                    dueDate: data.dueDate?.toDate ? data.dueDate.toDate() : null,
                    createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : new Date(),
                    settledAt: data.settledAt?.toDate ? data.settledAt.toDate() : null
                } as DebtRecord);
            });
            callback(debts);
        },
        (error) => {
            console.error("Error subscribing to debt records: ", error);
            if (onError) onError(error);
        }
    );
};

export const addDebtRecord = async (
    debt: Omit<DebtRecord, 'id' | 'createdAt'> & { createdAt?: Date }
): Promise<string> => {
    try {
        const cleanData = cleanFirestoreData({
            ...debt,
            dueDate: debt.dueDate ? Timestamp.fromDate(debt.dueDate) : null,
            createdAt: debt.createdAt ? Timestamp.fromDate(debt.createdAt) : Timestamp.now(),
            updatedAt: Timestamp.now()
        });

        const docRef = await addDoc(
            collection(db, 'users', debt.userId, 'debt_records'),
            cleanData
        );

        // Update contact balance
        const contactRef = doc(db, 'users', debt.userId, 'contacts', debt.contactId);
        const balanceDelta = debt.type === 'receivable' ? debt.amount : -debt.amount;
        await updateDoc(contactRef, {
            currentBalance: increment(balanceDelta),
            updatedAt: Timestamp.now()
        }).catch(err => {
            console.warn("Could not update contact balance on addDebtRecord: ", err);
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
): Promise<void> => {
    if (!params.amount || params.amount <= 0 || !Number.isFinite(params.amount)) {
        throw new Error('Payment amount must be a positive number.');
    }

    try {
        await runTransaction(db, async (txn) => {
            const debtRef = doc(db, 'users', userId, 'debt_records', params.debtRecordId);
            const contactRef = doc(db, 'users', userId, 'contacts', params.contactId);
            const debtSnap = await txn.get(debtRef);
            if (!debtSnap.exists()) {
                throw new Error('Debt record not found');
            }

            const data = debtSnap.data() as DebtRecord;
            const currentRemaining = data.remainingAmount !== undefined
                ? data.remainingAmount
                : Math.max(0, data.amount - (data.amountSettled || 0));

            if (params.amount > currentRemaining + 0.001) {
                throw new Error(`Payment amount (₱${params.amount.toFixed(2)}) cannot exceed remaining debt balance (₱${currentRemaining.toFixed(2)}).`);
            }

            const contactSnap = await txn.get(contactRef);

            let accRef;
            let accountType: Account['type'] | undefined;
            let accountName = params.paymentAccountName;
            if (params.paymentAccountId) {
                accRef = doc(db, 'users', userId, 'accounts', params.paymentAccountId);
                const accSnap = await txn.get(accRef);
                if (accSnap.exists()) {
                    const accData = accSnap.data() as Account;
                    accountType = accData.type;
                    accountName = accData.name || accountName;
                }
            }

            // 2. Writes
            const newAmountSettled = (data.amountSettled || 0) + params.amount;
            const newRemaining = Math.max(0, data.amount - newAmountSettled);
            const newStatus = newRemaining <= 0.001 ? 'settled' : 'partial';

            txn.update(debtRef, {
                amountSettled: newAmountSettled,
                remainingAmount: newRemaining,
                status: newStatus,
                settledAt: newStatus === 'settled' ? Timestamp.now() : null,
                updatedAt: Timestamp.now()
            });

            if (contactSnap.exists()) {
                const balanceDelta = data.type === 'receivable' ? -params.amount : params.amount;
                txn.update(contactRef, {
                    currentBalance: increment(balanceDelta),
                    updatedAt: Timestamp.now()
                });
            }

            if (accRef) {
                const txType = data.type === 'receivable' ? 'income' : 'expense';
                const delta = calculateAccountBalanceDelta(accountType, txType, params.amount, false);
                txn.update(accRef, { balance: increment(delta) });

                const txDocRef = doc(collection(db, 'users', userId, 'transactions'));
                const payload = cleanFirestoreData({
                    userId,
                    type: txType,
                    amount: params.amount,
                    category: 'Debt Repayment',
                    account: accountName || 'Account',
                    accountId: params.paymentAccountId,
                    date: Timestamp.now(),
                    note: data.type === 'receivable'
                        ? `Debt repayment received from ${data.contactName}: ${params.note || data.notes || 'Settled shared bill'}`
                        : `Debt repayment paid to ${data.contactName}: ${params.note || data.notes || 'Settled loan'}`,
                    createdAt: Timestamp.now()
                });
                txn.set(txDocRef, payload);
            }
        });
    } catch (error) {
        console.error("Error recording debt payment: ", error);
        throw error;
    }
};
