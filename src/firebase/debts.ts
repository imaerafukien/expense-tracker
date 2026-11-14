/**
 * @purpose Debt Obligation and Counterparty Settlement Engine.
 *          Manages Accounts Receivable and Accounts Payable ledgers, partial settlements,
 *          atomic payment reversals, counterparty balance synchronization, and real-time listeners.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant 1. Double-entry integrity: All settlement payments atomically update linked leaf account balances and contact balances.
 * @invariant 2. Principal immutability: Debt principal amount and linked account can only be edited when amountSettled === 0.
 * @invariant 3. Reverting a payment restores debt remainingAmount, settledAmount, contact balance, and account cash position.
 *
 * @sideEffects Commits atomic runTransaction operations across `debt_records`, `debt_payments`, `contacts`, `accounts`, and `transactions`.
 *
 * @whyNot Standalone note tracking: Integrating debt records with real double-entry accounts guarantees that money lent or recovered reflects in cash assets.
 */

import {
    collection,
    doc,
    query,
    orderBy,
    where,
    getDocs,
    Timestamp,
    increment,
    runTransaction,
    onSnapshot,
    type DocumentReference,
    type DocumentSnapshot
} from 'firebase/firestore';
import { db } from './config';
import {
    cleanFirestoreData,
    calculateDebtBalanceDelta,
    calculateSettlementReversal
} from './helpers';
import type { Account } from './accounts';
import type { DebtRecord, DebtType, DebtStatus, DebtPayment, Contact } from '../types/accounting';
import type { Transaction } from './transactions';

export type { DebtRecord, DebtType, DebtStatus, DebtPayment, Contact };

/**
 * @purpose Input parameters for modifying an existing debt record, with principal edits restricted to unsettled debts.
 */
export interface UpdateDebtRecordParams {
    notes?: string;
    dueDate?: Date | null;
    contactId?: string;
    contactName?: string;
    // Only editable when amountSettled === 0:
    amount?: number;
    accountId?: string; // 'unlinked' or leaf account ID
    accountName?: string;
}

/**
 * @purpose Retrieves all debt records for a user ordered by creation time descending.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @sideEffects Pure read query from Firestore.
 *
 * @param userId Target user UID.
 * @returns Array of DebtRecord objects.
 */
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

/**
 * @purpose Subscribes to real-time changes in user debt records ordered by creation time descending.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @sideEffects Establishes Firestore onSnapshot listener.
 *
 * @param userId Target user UID.
 * @param callback Observer callback invoked on collection updates.
 * @param onError Optional error handler.
 * @returns Unsubscribe teardown function.
 */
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

/**
 * @purpose Atomically creates a debt record, updates counterparty balance, and creates linked account transaction if linked.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Accounts linked to debt records must be leaf accounts; account group headers are rejected.
 *
 * @sideEffects Commits atomic Firestore runTransaction updating debt_records, contacts, accounts, and transactions.
 *
 * @param debt Debt payload to persist.
 * @returns Created debt record document ID.
 */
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

/**
 * @purpose Atomically records a partial or full debt settlement payment, updating debt status, contact balance, and linked account.
 *
 * @primitive DebtPayment (Domain: EXP)
 *
 * @invariant Payment amount cannot exceed debt remainingAmount; transitions status to 'settled' when fully paid, otherwise 'partial'.
 *
 * @sideEffects Commits atomic Firestore runTransaction updating debt_records, debt_payments, contacts, accounts, and transactions.
 *
 * @param userId Target user UID.
 * @param params Settlement payment parameters.
 * @returns Created payment document ID.
 */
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

            const paymentDocRef = doc(collection(db, 'users', userId, 'debt_payments'));

            let txDocRef: DocumentReference | undefined;
            if (accRef) {
                const txType = data.type === 'receivable' ? 'income' : 'expense';
                const delta = calculateDebtBalanceDelta(accountType, data.type, params.amount, true);
                txn.update(accRef, { balance: increment(delta) });

                txDocRef = doc(collection(db, 'users', userId, 'transactions'));
                const payload = cleanFirestoreData({
                    userId,
                    type: txType,
                    amount: params.amount,
                    category: 'Debt Repayment',
                    debtRecordId: params.debtRecordId,
                    debtPaymentId: paymentDocRef.id,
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
            const paymentPayload = cleanFirestoreData({
                userId,
                debtRecordId: params.debtRecordId,
                contactId: params.contactId,
                amount: params.amount,
                accountId: params.paymentAccountId && params.paymentAccountId !== 'unlinked' ? params.paymentAccountId : undefined,
                paymentAccountId: params.paymentAccountId && params.paymentAccountId !== 'unlinked' ? params.paymentAccountId : undefined,
                accountName: accountName || undefined,
                paymentAccountName: accountName || undefined,
                transactionId: txDocRef ? txDocRef.id : undefined,
                date: Timestamp.now(),
                note: params.note?.trim() || undefined,
                createdAt: Timestamp.now()
            });
            txn.set(paymentDocRef, paymentPayload);
        });
    } catch (error) {
        console.error("Error recording debt payment: ", error);
        throw error;
    }
};

/**
 * @purpose Retrieves historical debt payments for a specific debt record ordered by payment date descending.
 *
 * @primitive DebtPayment (Domain: EXP)
 *
 * @sideEffects Pure read query from Firestore.
 *
 * @param userId Target user UID.
 * @param debtRecordId Target debt record ID.
 * @returns Array of DebtPayment entries.
 */
export const getDebtPayments = async (
    userId: string,
    debtRecordId: string
): Promise<DebtPayment[]> => {
    try {
        const q = query(
            collection(db, 'users', userId, 'debt_payments'),
            where('debtRecordId', '==', debtRecordId),
            orderBy('date', 'desc')
        );
        const querySnapshot = await getDocs(q);
        return querySnapshot.docs.map((docSnapshot) => {
            const data = docSnapshot.data();
            return {
                id: docSnapshot.id,
                ...data,
                date: data.date?.toDate ? data.date.toDate() : new Date(),
                createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : undefined
            } as DebtPayment;
        });
    } catch (error) {
        console.error("Error fetching debt payments: ", error);
        return [];
    }
};

/**
 * @purpose Subscribes to real-time debt payment updates for a specific debt record ordered by payment date descending.
 *
 * @primitive DebtPayment (Domain: EXP)
 *
 * @sideEffects Establishes Firestore onSnapshot listener.
 *
 * @param userId Target user UID.
 * @param debtRecordId Target debt record document ID.
 * @param callback Observer callback.
 * @param onError Optional error handler.
 * @returns Unsubscribe teardown function.
 */
export const subscribeToDebtPayments = (
    userId: string,
    debtRecordId: string,
    callback: (payments: DebtPayment[]) => void,
    onError?: (error: Error) => void
): (() => void) => {
    const q = query(
        collection(db, 'users', userId, 'debt_payments'),
        where('debtRecordId', '==', debtRecordId),
        orderBy('date', 'desc')
    );
    return onSnapshot(
        q,
        (snapshot) => {
            const payments = snapshot.docs.map((docSnapshot) => {
                const data = docSnapshot.data();
                return {
                    id: docSnapshot.id,
                    ...data,
                    date: data.date?.toDate ? data.date.toDate() : new Date(),
                    createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : undefined
                } as DebtPayment;
            });
            callback(payments);
        },
        (error) => {
            console.error("Error subscribing to debt payments: ", error);
            if (onError) onError(error);
        }
    );
};

/**
 * @purpose Atomically reverts an individual debt settlement payment, restoring debt remaining balance, contact balance, and reversing account cash movement.
 *
 * @primitive DebtPayment (Domain: EXP)
 *
 * @invariant Reversion recalculates settled amount, resets status from 'settled' to 'partial' or 'pending', and reverses account cash delta.
 *
 * @sideEffects Commits atomic Firestore runTransaction deleting debt_payments doc and updating debt_records, contacts, accounts, and transactions.
 *
 * @param userId Target user UID.
 * @param debtRecordId Target debt record ID.
 * @param paymentId Target debt payment document ID.
 */
export const revertDebtPayment = async (
    userId: string,
    debtRecordId: string,
    paymentId: string
): Promise<void> => {
    try {
        await runTransaction(db, async (txn) => {
            const paymentRef = doc(db, 'users', userId, 'debt_payments', paymentId);
            const paymentSnap = await txn.get(paymentRef);
            if (!paymentSnap.exists()) {
                throw new Error('Debt payment record not found');
            }
            const payment = paymentSnap.data() as DebtPayment;

            const debtRef = doc(db, 'users', userId, 'debt_records', debtRecordId);
            const debtSnap = await txn.get(debtRef);
            if (!debtSnap.exists()) {
                throw new Error('Debt record not found');
            }
            const debt = debtSnap.data() as DebtRecord;

            const targetContactId = payment.contactId || debt.contactId;
            const contactRef = doc(db, 'users', userId, 'contacts', targetContactId);
            const contactSnap = await txn.get(contactRef);

            let accRef: DocumentReference | undefined;
            let accSnap: DocumentSnapshot | undefined;
            const linkedAccId = payment.accountId || payment.paymentAccountId;
            if (linkedAccId && linkedAccId !== 'unlinked') {
                accRef = doc(db, 'users', userId, 'accounts', linkedAccId);
                accSnap = await txn.get(accRef);
            }

            let txRef: DocumentReference | undefined;
            let txSnap: DocumentSnapshot | undefined;
            if (payment.transactionId) {
                txRef = doc(db, 'users', userId, 'transactions', payment.transactionId);
                txSnap = await txn.get(txRef);
            }

            // Phase 2: Writes
            const { newAmountSettled, newRemainingAmount, newStatus } = calculateSettlementReversal(
                {
                    amount: debt.amount,
                    amountSettled: debt.amountSettled || 0,
                    remainingAmount: debt.remainingAmount
                },
                payment.amount
            );

            txn.update(debtRef, {
                amountSettled: newAmountSettled,
                remainingAmount: newRemainingAmount,
                status: newStatus,
                settledAt: newStatus === 'settled' ? debt.settledAt : null,
                updatedAt: Timestamp.now()
            });

            if (contactSnap.exists()) {
                const contactDelta = debt.type === 'receivable' ? payment.amount : -payment.amount;
                txn.update(contactRef, {
                    currentBalance: increment(contactDelta),
                    updatedAt: Timestamp.now()
                });
            }

            if (accRef && accSnap && accSnap.exists()) {
                const accData = accSnap.data() as Account;
                const originalDelta = calculateDebtBalanceDelta(accData.type, debt.type, payment.amount, true);
                txn.update(accRef, { balance: increment(-originalDelta) });
            }

            if (txRef && txSnap && txSnap.exists()) {
                txn.delete(txRef);
            }

            txn.delete(paymentRef);
        });
    } catch (error) {
        console.error("Error reverting debt payment: ", error);
        throw error;
    }
};

/**
 * @purpose Reverts a legacy full debt settlement created prior to granular payment subcollection tracking.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @sideEffects Commits atomic Firestore runTransaction restoring debt and contact balance.
 *
 * @param userId Target user UID.
 * @param debtRecordId Target debt record document ID.
 */
export const revertLegacySettlement = async (
    userId: string,
    debtRecordId: string
): Promise<void> => {
    try {
        await runTransaction(db, async (txn) => {
            const debtRef = doc(db, 'users', userId, 'debt_records', debtRecordId);
            const debtSnap = await txn.get(debtRef);
            if (!debtSnap.exists()) {
                throw new Error('Debt record not found');
            }
            const debt = debtSnap.data() as DebtRecord;
            const settledAmt = debt.amountSettled || 0;
            if (settledAmt <= 0) {
                throw new Error('No settlements recorded on this debt record.');
            }

            const contactRef = doc(db, 'users', userId, 'contacts', debt.contactId);
            const contactSnap = await txn.get(contactRef);

            txn.update(debtRef, {
                amountSettled: 0,
                remainingAmount: debt.amount,
                status: 'pending',
                settledAt: null,
                updatedAt: Timestamp.now()
            });

            if (contactSnap.exists()) {
                const contactDelta = debt.type === 'receivable' ? settledAmt : -settledAmt;
                txn.update(contactRef, {
                    currentBalance: increment(contactDelta),
                    updatedAt: Timestamp.now()
                });
            }
        });
    } catch (error) {
        console.error("Error reverting legacy settlement: ", error);
        throw error;
    }
};

/**
 * @purpose Atomically updates notes, due dates, contact reassignments, and unsettled principal amounts on a debt record.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Principal amount and linked account can only be edited when amountSettled === 0.
 *
 * @sideEffects Commits atomic Firestore runTransaction updating debt_records, contacts, accounts, and transactions.
 *
 * @param userId Target user UID.
 * @param debtId Target debt record document ID.
 * @param updates Update parameters.
 */
export const updateDebtRecord = async (
    userId: string,
    debtId: string,
    updates: UpdateDebtRecordParams
): Promise<void> => {
    try {
        await runTransaction(db, async (txn) => {
            const debtRef = doc(db, 'users', userId, 'debt_records', debtId);
            const debtSnap = await txn.get(debtRef);
            if (!debtSnap.exists()) {
                throw new Error('Debt record not found');
            }
            const debt = debtSnap.data() as DebtRecord;
            const amountSettled = debt.amountSettled || 0;

            // Guard locked fields if settlements exist
            if (amountSettled > 0.005) {
                if (updates.amount !== undefined && Math.abs(updates.amount - debt.amount) > 0.005) {
                    throw new Error('Cannot modify principal amount of a debt record with recorded settlements.');
                }
                const oldAccId = debt.accountId || 'unlinked';
                const newAccId = updates.accountId || 'unlinked';
                if (updates.accountId !== undefined && oldAccId !== newAccId) {
                    throw new Error('Cannot modify funding account of a debt record with recorded settlements.');
                }
            }

            const targetAmount = (updates.amount !== undefined && amountSettled <= 0.005) ? updates.amount : debt.amount;
            const targetContactId = updates.contactId || debt.contactId;
            let targetContactName = updates.contactName || debt.contactName;

            // Phase 1 Reads:
            // 1. Contacts
            const oldContactRef = doc(db, 'users', userId, 'contacts', debt.contactId);
            const oldContactSnap = await txn.get(oldContactRef);

            let newContactRef: DocumentReference | undefined;
            let newContactSnap: DocumentSnapshot | undefined;
            if (targetContactId !== debt.contactId) {
                newContactRef = doc(db, 'users', userId, 'contacts', targetContactId);
                newContactSnap = await txn.get(newContactRef);
                if (newContactSnap.exists()) {
                    const data = newContactSnap.data() as Contact;
                    targetContactName = data?.name || targetContactName;
                }
            }

            // 2. Accounts (if amountSettled === 0 and account or amount changed)
            let oldAccRef: DocumentReference | undefined;
            let oldAccData: Account | undefined;
            if (debt.accountId && debt.accountId !== 'unlinked') {
                oldAccRef = doc(db, 'users', userId, 'accounts', debt.accountId);
                const oldAccSnap = await txn.get(oldAccRef);
                if (oldAccSnap.exists()) {
                    oldAccData = oldAccSnap.data() as Account;
                }
            }

            const targetAccountId = updates.accountId !== undefined
                ? (updates.accountId === 'unlinked' ? undefined : updates.accountId)
                : debt.accountId;

            let newAccRef: DocumentReference | undefined;
            let newAccData: Account | undefined;
            if (targetAccountId && targetAccountId !== 'unlinked') {
                if (oldAccRef && targetAccountId === debt.accountId) {
                    newAccRef = oldAccRef;
                    newAccData = oldAccData;
                } else {
                    newAccRef = doc(db, 'users', userId, 'accounts', targetAccountId);
                    const newAccSnap = await txn.get(newAccRef);
                    if (!newAccSnap.exists()) {
                        throw new Error(`Account ${targetAccountId} not found.`);
                    }
                    const data = newAccSnap.data() as Account & { isGroupHeader?: boolean; children?: unknown[] };
                    if (data.isGroupHeader || (data.children && data.children.length > 0)) {
                        throw new Error('Cannot link debt to a parent group header account. Please choose a leaf account.');
                    }
                    newAccData = data;
                }
            }

            let txRef: DocumentReference | undefined;
            let txSnap: DocumentSnapshot | undefined;
            if (debt.transactionId) {
                txRef = doc(db, 'users', userId, 'transactions', debt.transactionId);
                txSnap = await txn.get(txRef);
            }

            // Phase 2 Writes:
            // 1. Contact Balances
            const oldRemaining = debt.remainingAmount ?? (debt.amount - amountSettled);
            const newRemaining = Math.max(0, targetAmount - amountSettled);
            if (targetContactId !== debt.contactId) {
                // Transfer remaining balance from old contact to new contact
                if (oldContactSnap.exists()) {
                    const oldDelta = debt.type === 'receivable' ? -oldRemaining : oldRemaining;
                    txn.update(oldContactRef, {
                        currentBalance: increment(oldDelta),
                        updatedAt: Timestamp.now()
                    });
                }
                if (newContactRef && newContactSnap && newContactSnap.exists()) {
                    const newDelta = debt.type === 'receivable' ? newRemaining : -newRemaining;
                    txn.update(newContactRef, {
                        currentBalance: increment(newDelta),
                        updatedAt: Timestamp.now()
                    });
                }
            } else if (amountSettled <= 0.005 && Math.abs(targetAmount - debt.amount) > 0.005) {
                // Same contact, principal changed
                if (oldContactSnap.exists()) {
                    const diff = targetAmount - debt.amount;
                    const delta = debt.type === 'receivable' ? diff : -diff;
                    txn.update(oldContactRef, {
                        currentBalance: increment(delta),
                        updatedAt: Timestamp.now()
                    });
                }
            }

            // 2. Account Balances and Transactions (when amountSettled === 0)
            let finalTxId = debt.transactionId;
            if (amountSettled <= 0.005) {
                // Reverse old account effect if old account was linked
                if (oldAccRef && oldAccData) {
                    const oldDelta = calculateDebtBalanceDelta(oldAccData.type, debt.type, debt.amount, false);
                    txn.update(oldAccRef, { balance: increment(-oldDelta) });
                }

                // Apply new account effect if new account is linked
                if (newAccRef && newAccData) {
                    const newDelta = calculateDebtBalanceDelta(newAccData.type, debt.type, targetAmount, false);
                    txn.update(newAccRef, { balance: increment(newDelta) });
                }

                if (txRef && txSnap && txSnap.exists()) {
                    if (!newAccRef) {
                        // Changed to unlinked: delete old transaction
                        txn.delete(txRef);
                        finalTxId = undefined;
                    } else {
                        // Still linked: update transaction
                        txn.update(txRef, cleanFirestoreData({
                            amount: targetAmount,
                            accountId: targetAccountId,
                            account: newAccData?.name || updates.accountName || 'Account',
                            contactId: targetContactId,
                            contactName: targetContactName,
                            note: updates.notes || debt.notes || (debt.type === 'receivable' ? `Lent to ${targetContactName}` : `Borrowed from ${targetContactName}`),
                            updatedAt: Timestamp.now()
                        }));
                    }
                } else if (newAccRef && newAccData) {
                    // Previously unlinked, now linked: create transaction
                    const newTxRef = doc(collection(db, 'users', userId, 'transactions'));
                    finalTxId = newTxRef.id;
                    const txPayload = cleanFirestoreData({
                        userId,
                        type: debt.type === 'receivable' ? 'expense' : 'income',
                        amount: targetAmount,
                        category: 'Debt / Receivable',
                        debtType: debt.type,
                        debtRecordId: debtId,
                        account: newAccData.name || updates.accountName || 'Account',
                        accountId: targetAccountId,
                        contactId: targetContactId,
                        contactName: targetContactName,
                        date: debt.createdAt ? (debt.createdAt instanceof Date ? Timestamp.fromDate(debt.createdAt) : debt.createdAt) : Timestamp.now(),
                        note: updates.notes || debt.notes || (debt.type === 'receivable' ? `Lent to ${targetContactName}` : `Borrowed from ${targetContactName}`),
                        createdAt: Timestamp.now()
                    });
                    txn.set(newTxRef, txPayload);
                }
            }

            // 3. Update Debt Record
            const newStatus: DebtStatus = amountSettled <= 0.005
                ? 'pending'
                : (newRemaining <= 0.005 ? 'settled' : 'partial');

            const debtUpdates: Record<string, unknown> = {
                contactId: targetContactId,
                contactName: targetContactName,
                amount: targetAmount,
                remainingAmount: newRemaining,
                status: newStatus,
                notes: updates.notes !== undefined ? (updates.notes.trim() || undefined) : debt.notes,
                dueDate: updates.dueDate !== undefined ? (updates.dueDate ? Timestamp.fromDate(updates.dueDate) : null) : (debt.dueDate ? (debt.dueDate instanceof Date ? Timestamp.fromDate(debt.dueDate) : debt.dueDate) : null),
                accountId: targetAccountId,
                accountName: targetAccountId ? (newAccData?.name || updates.accountName || debt.accountName) : undefined,
                transactionId: finalTxId,
                updatedAt: Timestamp.now()
            };

            txn.update(debtRef, cleanFirestoreData(debtUpdates));
        });
    } catch (error) {
        console.error("Error updating debt record: ", error);
        throw error;
    }
};

/**
 * @purpose Atomically deletes a debt record, adjusting contact balance and deleting associated transactions and payment documents.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @sideEffects Commits atomic Firestore runTransaction deleting debt_records doc, payment docs, linked transaction, and updating contact balance.
 *
 * @param userId Target user UID.
 * @param debtRecordId Target debt record document ID.
 */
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
