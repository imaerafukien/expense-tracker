/**
 * @purpose Debt Obligation Lifecycle Engine (public facade for the debt domain).
 *          Manages the Accounts Receivable / Accounts Payable debt-record lifecycle: creation,
 *          principal/contact/account edits, deletion, and real-time listeners. The settlement
 *          subledger (payments + reversals) lives in `./debtSettlements` and is re-exported here,
 *          so `./debts` remains the single import surface for all debt operations.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant 1. Double-entry integrity: All debt writes atomically update linked leaf account balances and contact balances.
 * @invariant 2. Principal immutability: Debt principal amount and linked account can only be edited when amountSettled === 0.
 * @invariant 3. Debt records with recorded settlements cannot be deleted until those settlements are reverted.
 *
 * @sideEffects Commits atomic runTransaction operations across `debt_records`, `contacts`, `accounts`, and `transactions`.
 *
 * @whyNot Standalone note tracking: Integrating debt records with real double-entry accounts guarantees that money lent or recovered reflects in cash assets.
 */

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
    type DocumentReference,
    type DocumentSnapshot
} from 'firebase/firestore';
import { db } from './config';
import {
    cleanFirestoreData,
    calculateDebtBalanceDelta
} from './helpers';
import type { Account } from './accounts';
import type { DebtRecord, DebtType, DebtStatus, DebtPayment, Contact } from '../types/accounting';
import type { Transaction } from './transactions';

export type { DebtRecord, DebtType, DebtStatus, DebtPayment, Contact };

// Settlement subledger (payments + reversals) — re-exported to preserve the public `./debts` API.
export {
    recordDebtPayment,
    getDebtPayments,
    subscribeToDebtPayments,
    getAllDebtPayments,
    subscribeToAllDebtPayments,
    revertDebtPayment,
    revertLegacySettlement,
    prepareDebtPaymentRecordInTx,
    applyDebtPaymentRecordInTx,
    prepareDebtPaymentReversalInTx,
    applyDebtPaymentReversalInTx,
    prepareDebtPaymentUpdateInTx,
    applyDebtPaymentUpdateInTx
} from './debtSettlements';
export type {
    RecordDebtPaymentParams,
    PreparedDebtPaymentRecord,
    PreparedDebtSettlementReversal,
    PreparedDebtSettlementUpdate
} from './debtSettlements';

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
 * @purpose Hydrates an optional Firestore Timestamp or JS Date field without inventing fallback timestamps.
 */
const toOptionalDebtDate = (raw: unknown): Date | undefined => {
    if (!raw) return undefined;
    if (raw instanceof Date) return isNaN(raw.getTime()) ? undefined : raw;
    if (typeof raw === 'object' && typeof (raw as { toDate?: unknown }).toDate === 'function') {
        const converted = (raw as { toDate: () => Date }).toDate();
        return converted instanceof Date && !isNaN(converted.getTime()) ? converted : undefined;
    }
    return undefined;
};

/**
 * @purpose Hydrates a raw `debt_records` snapshot into a typed DebtRecord with JS Date fields.
 */
const toDebtRecord = (docSnapshot: DocumentSnapshot): DebtRecord => {
    const data = docSnapshot.data() || {};
    return {
        id: docSnapshot.id,
        ...data,
        date: toOptionalDebtDate(data.date),
        dueDate: data.dueDate?.toDate ? data.dueDate.toDate() : null,
        createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : new Date(),
        settledAt: data.settledAt?.toDate ? data.settledAt.toDate() : null,
        updatedAt: toOptionalDebtDate(data.updatedAt)
    } as DebtRecord;
};

/**
 * @purpose Retrieves all debt records for a user ordered by creation time descending.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Read failures degrade to an empty list (logged) rather than throwing into render paths.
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

        querySnapshot.forEach((docSnap) => {
            debts.push(toDebtRecord(docSnap));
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
 * @invariant Listener errors are logged and forwarded to onError; the callback only ever receives hydrated DebtRecords.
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
                debts.push(toDebtRecord(docSnapshot));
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
 * @invariant Debts with amountSettled > 0.001 cannot be deleted; split-item debts unlink from their parent
 *            transaction instead of deleting it and never touch account balances.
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
