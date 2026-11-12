import {
    collection,
    doc,
    query,
    orderBy,
    getDocs,
    Timestamp,
    increment,
    runTransaction,
    onSnapshot,
    type DocumentReference
} from 'firebase/firestore';
import { db } from './config';
import { cleanFirestoreData, calculateDebtBalanceDelta } from './helpers';
import type { Account } from './accounts';
import type { DebtRecord, DebtType, DebtStatus, DebtPayment } from '../types/accounting';
import type { Transaction } from './transactions';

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
        if (debt.accountId && debt.accountId !== 'unlinked') {
            return await runTransaction(db, async (txn) => {
                const accRef = doc(db, 'users', debt.userId, 'accounts', debt.accountId!);
                const accSnap = await txn.get(accRef);
                if (!accSnap.exists()) {
                    throw new Error(`Account ${debt.accountId} not found.`);
                }

                const accData = accSnap.data() as Account & { isGroupHeader?: boolean; children?: unknown[] };
                if (accData.isGroupHeader || (accData.children && accData.children.length > 0)) {
                    throw new Error('Cannot link debt to a parent group header account. Please choose a leaf account.');
                }

                const contactRef = doc(db, 'users', debt.userId, 'contacts', debt.contactId);
                const contactSnap = await txn.get(contactRef);

                const accDelta = calculateDebtBalanceDelta(accData.type, debt.type, debt.amount, false);
                const contactDelta = debt.type === 'receivable' ? debt.amount : -debt.amount;

                txn.update(accRef, { balance: increment(accDelta) });

                if (contactSnap.exists()) {
                    txn.update(contactRef, {
                        currentBalance: increment(contactDelta),
                        updatedAt: Timestamp.now()
                    });
                }

                const newDebtRef = doc(collection(db, 'users', debt.userId, 'debt_records'));
                const newTxRef = doc(collection(db, 'users', debt.userId, 'transactions'));

                const debtPayload = cleanFirestoreData({
                    ...debt,
                    accountId: debt.accountId,
                    accountName: accData.name || debt.accountName,
                    transactionId: newTxRef.id,
                    amountSettled: debt.amountSettled || 0,
                    remainingAmount: debt.remainingAmount ?? debt.amount,
                    status: debt.status || 'pending',
                    dueDate: debt.dueDate ? Timestamp.fromDate(debt.dueDate) : null,
                    createdAt: debt.createdAt ? Timestamp.fromDate(debt.createdAt) : Timestamp.now(),
                    updatedAt: Timestamp.now()
                });
                txn.set(newDebtRef, debtPayload);

                const txPayload = cleanFirestoreData({
                    userId: debt.userId,
                    type: debt.type === 'receivable' ? 'expense' : 'income',
                    amount: debt.amount,
                    category: 'Debt / Receivable',
                    debtType: debt.type,
                    debtRecordId: newDebtRef.id,
                    account: accData.name || debt.accountName || 'Account',
                    accountId: debt.accountId,
                    contactId: debt.contactId,
                    contactName: debt.contactName,
                    date: debt.createdAt ? Timestamp.fromDate(debt.createdAt) : Timestamp.now(),
                    note: debt.notes || (debt.type === 'receivable' ? `Lent to ${debt.contactName}` : `Borrowed from ${debt.contactName}`),
                    createdAt: Timestamp.now()
                });
                txn.set(newTxRef, txPayload);

                return newDebtRef.id;
            });
        } else {
            return await runTransaction(db, async (txn) => {
                const contactRef = doc(db, 'users', debt.userId, 'contacts', debt.contactId);
                const contactSnap = await txn.get(contactRef);

                const newDebtRef = doc(collection(db, 'users', debt.userId, 'debt_records'));
                const debtPayload = cleanFirestoreData({
                    ...debt,
                    accountId: undefined,
                    accountName: undefined,
                    transactionId: undefined,
                    amountSettled: debt.amountSettled || 0,
                    remainingAmount: debt.remainingAmount ?? debt.amount,
                    status: debt.status || 'pending',
                    dueDate: debt.dueDate ? Timestamp.fromDate(debt.dueDate) : null,
                    createdAt: debt.createdAt ? Timestamp.fromDate(debt.createdAt) : Timestamp.now(),
                    updatedAt: Timestamp.now()
                });
                txn.set(newDebtRef, debtPayload);

                if (contactSnap.exists()) {
                    const contactDelta = debt.type === 'receivable' ? debt.amount : -debt.amount;
                    txn.update(contactRef, {
                        currentBalance: increment(contactDelta),
                        updatedAt: Timestamp.now()
                    });
                }

                return newDebtRef.id;
            });
        }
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

            let accRef: DocumentReference | undefined;
            let accountType: Account['type'] | undefined;
            let accountName = params.paymentAccountName;
            if (params.paymentAccountId && params.paymentAccountId !== 'unlinked') {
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
                const delta = calculateDebtBalanceDelta(accountType, data.type, params.amount, true);
                txn.update(accRef, { balance: increment(delta) });

                const txDocRef = doc(collection(db, 'users', userId, 'transactions'));
                const payload = cleanFirestoreData({
                    userId,
                    type: txType,
                    amount: params.amount,
                    category: 'Debt Repayment',
                    debtRecordId: params.debtRecordId,
                    contactId: params.contactId,
                    contactName: data.contactName,
                    debtType: data.type,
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

export const deleteDebtRecord = async (userId: string, debtRecordId: string): Promise<void> => {
    try {
        await runTransaction(db, async (txn) => {
            const debtRef = doc(db, 'users', userId, 'debt_records', debtRecordId);
            const debtSnap = await txn.get(debtRef);
            if (!debtSnap.exists()) {
                return;
            }

            const debtData = debtSnap.data() as DebtRecord;

            if ((debtData.amountSettled || 0) > 0.001) {
                throw new Error('Cannot delete a debt record that has recorded settlements. Please delete or revert the settlement payments first.');
            }

            // Phase 1: Reads
            const contactRef = doc(db, 'users', userId, 'contacts', debtData.contactId);
            const contactSnap = await txn.get(contactRef);

            let txRef: DocumentReference | undefined;
            let txData: Transaction | undefined;
            let accRef: DocumentReference | undefined;
            let accType: Account['type'] | undefined;

            if (debtData.transactionId) {
                txRef = doc(db, 'users', userId, 'transactions', debtData.transactionId);
                const txSnap = await txn.get(txRef);
                if (txSnap.exists()) {
                    txData = txSnap.data() as Transaction;
                    if (txData.accountId && !debtData.isSplitItem) {
                        accRef = doc(db, 'users', userId, 'accounts', txData.accountId);
                        const accSnap = await txn.get(accRef);
                        if (accSnap.exists()) {
                            accType = (accSnap.data() as Account).type;
                        }
                    }
                }
            } else if (debtData.accountId && !debtData.isSplitItem) {
                accRef = doc(db, 'users', userId, 'accounts', debtData.accountId);
                const accSnap = await txn.get(accRef);
                if (accSnap.exists()) {
                    accType = (accSnap.data() as Account).type;
                }
            }

            // Phase 2: Writes
            txn.delete(debtRef);

            if (contactSnap.exists()) {
                const revDelta = debtData.type === 'receivable' ? -debtData.amount : debtData.amount;
                txn.update(contactRef, {
                    currentBalance: increment(revDelta),
                    updatedAt: Timestamp.now()
                });
            }

            if (txRef && txData) {
                if (debtData.isSplitItem) {
                    const updatedLinkedIds = (txData.linkedDebtRecordIds || []).filter(id => id !== debtRecordId);
                    const updatedSplits = (txData.categorySplits || []).map(split => {
                        if (split.debtRecordId === debtRecordId) {
                            return {
                                ...split,
                                isReceivable: false,
                                debtRecordId: undefined
                            };
                        }
                        return split;
                    });
                    txn.update(txRef, cleanFirestoreData({
                        linkedDebtRecordIds: updatedLinkedIds,
                        categorySplits: updatedSplits
                    }));
                } else {
                    txn.delete(txRef);
                }
            }

            if (accRef && !debtData.isSplitItem) {
                const revAccDelta = -calculateDebtBalanceDelta(accType, debtData.type, debtData.amount, false);
                txn.update(accRef, { balance: increment(revAccDelta) });
            }
        });
    } catch (error) {
        console.error("Error deleting debt record: ", error);
        throw error;
    }
};
