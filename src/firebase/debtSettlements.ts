/**
 * @purpose Debt Settlement Subledger Engine.
 *          Owns the `debt_payments` subledger: recording partial/full settlement payments,
 *          real-time payment history reads, and atomic reversal of individual or legacy settlements.
 *          Re-exported verbatim from `./debts` so existing call sites keep a single import surface.
 *
 * @primitive DebtPayment (Domain: EXP)
 *
 * @invariant 1. Double-entry integrity: every payment write/reversal atomically moves the debt remainder,
 *               the counterparty contact balance, and (when linked) the leaf account cash position together.
 * @invariant 2. A payment can never exceed the debt's current remainingAmount.
 * @invariant 3. Reverting a payment is the exact inverse of recording it (debt, contact, account, transaction).
 *
 * @sideEffects Commits atomic runTransaction operations across `debt_records`, `debt_payments`,
 *              `contacts`, `accounts`, and `transactions`; establishes onSnapshot listeners.
 *
 * @whyNot Kept inside debts.ts: the settlement subledger is a cohesive engine with its own collection
 *         and reversal invariants; isolating it keeps debts.ts focused on the debt-record lifecycle.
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
    type DocumentSnapshot,
    type DocumentData,
    type QueryDocumentSnapshot
} from 'firebase/firestore';
import { db } from './config';
import {
    cleanFirestoreData,
    calculateDebtBalanceDelta,
    calculateSettlementReversal
} from './helpers';
import type { Account } from './accounts';
import type { DebtRecord, DebtPayment } from '../types/accounting';

/**
 * @purpose Input parameters for recording a single settlement payment against a debt record.
 */
export interface RecordDebtPaymentParams {
    debtRecordId: string;
    contactId: string;
    amount: number;
    paymentAccountId?: string;
    paymentAccountName?: string;
    note?: string;
}

/**
 * @purpose Builds the ordered Firestore query over a debt record's payment subledger (newest first).
 */
const debtPaymentsQuery = (userId: string, debtRecordId: string) => query(
    collection(db, 'users', userId, 'debt_payments'),
    where('debtRecordId', '==', debtRecordId),
    orderBy('date', 'desc')
);

/**
 * @purpose Hydrates a raw `debt_payments` snapshot into a DebtPayment with JS Date fields.
 */
const toDebtPayment = (docSnapshot: QueryDocumentSnapshot<DocumentData>): DebtPayment => {
    const data = docSnapshot.data();
    return {
        id: docSnapshot.id,
        ...data,
        date: data.date?.toDate ? data.date.toDate() : new Date(),
        createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : undefined
    } as DebtPayment;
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
 */
export const recordDebtPayment = async (
    userId: string,
    params: RecordDebtPaymentParams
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
 * @invariant Read failures degrade to an empty list (logged) rather than throwing into render paths.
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
        const querySnapshot = await getDocs(debtPaymentsQuery(userId, debtRecordId));
        return querySnapshot.docs.map(toDebtPayment);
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
 * @invariant Listener errors are logged and forwarded to onError; the callback only ever receives hydrated DebtPayments.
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
    return onSnapshot(
        debtPaymentsQuery(userId, debtRecordId),
        (snapshot) => {
            callback(snapshot.docs.map(toDebtPayment));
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
 * @invariant Only applies when amountSettled > 0; resets the debt to 'pending' with remainingAmount === amount
 *            and restores the full settled amount onto the contact balance.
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
