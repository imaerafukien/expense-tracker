/**
 * @purpose Firestore repository and atomic transaction engine for shared recurring subscription pools and escrow subledgers.
 *          Provides real-time subscriptions, pool CRUD, atomic member advance deposit posting, master bill payment
 *          with automatic member escrow drawdowns and Accounts Receivable shortfall creation, member refunds,
 *          and bidirectional transaction reversal coordination.
 *
 * @primitive SubscriptionPool (Domain: EXP)
 *
 * @invariant 1. Total pool escrow equals the sum of member escrow balances rounded to 2 decimal places.
 * @invariant 2. All cash-posting operations (deposits, master bill drawdowns, refunds) must target validated leaf accounts.
 * @invariant 3. Reversing a transaction atomically rolls back account balance, member escrow credit, and shortfall debts.
 *
 * @sideEffects Commits Firestore transactions modifying `subscription_pools`, `escrow_entries`, `transactions`,
 *              `accounts`, `debt_records`, and `contacts` subcollections under `users/{userId}`.
 *
 * @whyNot Direct client-side batch writes: Atomic runTransaction guarantees consistency and prevents race conditions
 *         when multiple concurrent deposits or billing cycles mutate the same member balances.
 */

import {
    collection,
    doc,
    getDoc,
    getDocs,
    deleteDoc,
    updateDoc,
    query,
    where,
    orderBy,
    Timestamp,
    increment,
    runTransaction,
    onSnapshot,
    type Transaction as FirestoreTransaction,
    type DocumentReference,
    type QueryDocumentSnapshot
} from 'firebase/firestore';
import { db } from './config';
import { cleanFirestoreData, calculateAccountBalanceDelta } from './helpers';
import type { Account } from './accounts';
import type { Transaction } from './transactions';
import { deleteTransaction } from './transactions';
import type {
    SubscriptionPool,
    EscrowMember,
    EscrowMemberDrawdown,
    EscrowLedgerEntry
} from '../types/accounting';

export type {
    SubscriptionPool,
    EscrowMember,
    EscrowMemberDrawdown,
    EscrowLedgerEntry
};
import {
    ESCROW_CATEGORY_NAME,
    assertLeafAccount,
    calculatePoolTotalEscrow,
    calculateDepositAllocation,
    calculateMasterBillDrawdown,
    calculateRefundAllocation,
    reverseEscrowLedgerEffect
} from '../utils/escrowAccounting';

/**
 * @purpose Parameters for creating a new shared subscription pool.
 */
export interface CreateSubscriptionPoolParams {
    userId: string;
    name: string;
    monthlyCost: number;
    hostMonthlyShare: number;
    defaultCategory?: string;
    defaultCategoryId?: string;
    defaultAccountId?: string;
    defaultAccountName?: string;
    members: EscrowMember[];
    billingDay?: number;
    notes?: string;
}

/**
 * @purpose Parameters for updating an existing subscription pool configuration or member seats.
 */
export interface UpdateSubscriptionPoolParams {
    name?: string;
    monthlyCost?: number;
    hostMonthlyShare?: number;
    defaultCategory?: string;
    defaultCategoryId?: string;
    defaultAccountId?: string;
    defaultAccountName?: string;
    members?: EscrowMember[];
    billingDay?: number;
    isArchived?: boolean;
    notes?: string;
}

/**
 * @purpose Parameters for depositing prepaid subscription escrow for a specific pool member.
 */
export interface RecordEscrowDepositParams {
    poolId: string;
    contactId: string;
    amount: number;
    accountId: string;
    date?: Date;
    note?: string;
}

/**
 * @purpose Parameters for paying a subscription pool master bill and drawing down member escrow balances.
 */
export interface PaySubscriptionPoolBillParams {
    poolId: string;
    amount?: number;
    accountId: string;
    category?: string;
    categoryId?: string;
    includedContactIds?: string[];
    customShares?: Record<string, number>;
    date?: Date;
    note?: string;
}

/**
 * @purpose Parameters for refunding unused prepaid escrow credit to a pool member.
 */
export interface RefundEscrowMemberParams {
    poolId: string;
    contactId: string;
    amount: number;
    accountId: string;
    date?: Date;
    note?: string;
}

/**
 * @purpose Staged escrow reversal payload prepared during transaction deletion read phase.
 */
export interface PreparedEscrowReversal {
    poolRef: DocumentReference;
    entryRef: DocumentReference;
    updatedMembers: EscrowMember[];
    newPoolTotalEscrow: number;
}

/**
 * @purpose Maps a Firestore document snapshot to a typed SubscriptionPool entity.
 */
function mapPoolSnapshot(d: QueryDocumentSnapshot): SubscriptionPool {
    const data = d.data();
    return {
        id: d.id,
        ...data,
        createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : undefined,
        updatedAt: data.updatedAt?.toDate ? data.updatedAt.toDate() : undefined
    } as SubscriptionPool;
}

/**
 * @purpose Maps a Firestore document snapshot to a typed EscrowLedgerEntry entity.
 */
function mapEntrySnapshot(d: QueryDocumentSnapshot): EscrowLedgerEntry {
    const data = d.data();
    return {
        id: d.id,
        ...data,
        date: data.date?.toDate ? data.date.toDate() : new Date(),
        createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : undefined
    } as EscrowLedgerEntry;
}

/**
 * @purpose Fetches all subscription pools for a user sorted alphabetically by name.
 *
 * @primitive SubscriptionPool (Domain: EXP)
 *
 * @param userId Target user UID.
 * @returns Array of SubscriptionPool records.
 */
export const getSubscriptionPools = async (userId: string): Promise<SubscriptionPool[]> => {
    const q = query(collection(db, 'users', userId, 'subscription_pools'), orderBy('name', 'asc'));
    const snap = await getDocs(q);
    return snap.docs.map(mapPoolSnapshot);
};

/**
 * @purpose Subscribes to real-time updates for a user's subscription pools collection.
 *
 * @primitive SubscriptionPool (Domain: EXP)
 *
 * @sideEffects Establishes Firestore onSnapshot listener.
 *
 * @param userId Target user UID.
 * @param callback Callback invoked on snapshot updates.
 * @param onError Optional error handler.
 * @returns Unsubscribe teardown function.
 */
export const subscribeToSubscriptionPools = (
    userId: string,
    callback: (pools: SubscriptionPool[]) => void,
    onError?: (error: Error) => void
): (() => void) => {
    const q = query(collection(db, 'users', userId, 'subscription_pools'), orderBy('name', 'asc'));
    return onSnapshot(
        q,
        snapshot => callback(snapshot.docs.map(mapPoolSnapshot)),
        error => {
            console.error('Error in subscribeToSubscriptionPools:', error);
            if (onError) onError(error);
        }
    );
};

/**
 * @purpose Fetches all escrow ledger entries for a specific pool ordered by date descending.
 *
 * @primitive EscrowLedgerEntry (Domain: EXP)
 *
 * @param userId Target user UID.
 * @param poolId Target subscription pool document ID.
 * @returns Array of EscrowLedgerEntry records.
 */
export const getPoolEscrowEntries = async (
    userId: string,
    poolId: string
): Promise<EscrowLedgerEntry[]> => {
    const q = query(
        collection(db, 'users', userId, 'escrow_entries'),
        where('poolId', '==', poolId),
        orderBy('date', 'desc')
    );
    const snap = await getDocs(q);
    return snap.docs.map(mapEntrySnapshot);
};

/**
 * @purpose Subscribes to real-time updates of escrow ledger entries for a specific pool.
 *
 * @primitive EscrowLedgerEntry (Domain: EXP)
 *
 * @sideEffects Establishes Firestore onSnapshot listener.
 *
 * @param userId Target user UID.
 * @param poolId Target subscription pool document ID.
 * @param callback Callback invoked on snapshot updates.
 * @param onError Optional error handler.
 * @returns Unsubscribe teardown function.
 */
export const subscribeToPoolEscrowEntries = (
    userId: string,
    poolId: string,
    callback: (entries: EscrowLedgerEntry[]) => void,
    onError?: (error: Error) => void
): (() => void) => {
    const q = query(
        collection(db, 'users', userId, 'escrow_entries'),
        where('poolId', '==', poolId),
        orderBy('date', 'desc')
    );
    return onSnapshot(
        q,
        snapshot => callback(snapshot.docs.map(mapEntrySnapshot)),
        error => {
            console.error('Error in subscribeToPoolEscrowEntries:', error);
            if (onError) onError(error);
        }
    );
};

/**
 * @purpose Fetches all escrow ledger entries across all subscription pools for a user ordered by date descending.
 *
 * @primitive EscrowLedgerEntry (Domain: EXP)
 *
 * @invariant Single-field `orderBy('date', 'desc')` requires zero composite Firestore indexes; read errors degrade to `[]`.
 *
 * @sideEffects Pure read query from Firestore.
 *
 * @param userId Target user UID.
 * @returns Array of EscrowLedgerEntry records.
 */
export const getAllEscrowEntries = async (userId: string): Promise<EscrowLedgerEntry[]> => {
    try {
        const q = query(
            collection(db, 'users', userId, 'escrow_entries'),
            orderBy('date', 'desc')
        );
        const snap = await getDocs(q);
        return snap.docs.map(mapEntrySnapshot);
    } catch (error) {
        console.error('Error fetching all escrow entries:', error);
        return [];
    }
};

/**
 * @purpose Subscribes to real-time updates across all escrow ledger entries for a user ordered by date descending.
 *
 * @primitive EscrowLedgerEntry (Domain: EXP)
 *
 * @invariant Single-field `orderBy('date', 'desc')` requires zero composite Firestore indexes.
 *
 * @sideEffects Establishes Firestore onSnapshot listener.
 *
 * @param userId Target user UID.
 * @param callback Callback invoked on snapshot updates.
 * @param onError Optional error handler.
 * @returns Unsubscribe teardown function.
 */
export const subscribeToAllEscrowEntries = (
    userId: string,
    callback: (entries: EscrowLedgerEntry[]) => void,
    onError?: (error: Error) => void
): (() => void) => {
    const q = query(
        collection(db, 'users', userId, 'escrow_entries'),
        orderBy('date', 'desc')
    );
    return onSnapshot(
        q,
        snapshot => callback(snapshot.docs.map(mapEntrySnapshot)),
        error => {
            console.error('Error in subscribeToAllEscrowEntries:', error);
            if (onError) onError(error);
        }
    );
};

/**
 * @purpose Creates a new subscription pool with initial member seat allocations and held balances.
 *
 * @primitive SubscriptionPool (Domain: EXP)
 *
 * @sideEffects Writes document to `users/{userId}/subscription_pools`.
 *
 * @param params Pool creation parameters.
 * @returns Created subscription pool document ID.
 */
export const createSubscriptionPool = async (
    params: CreateSubscriptionPoolParams
): Promise<string> => {
    const { userId, members, ...rest } = params;
    const docRef = doc(collection(db, 'users', userId, 'subscription_pools'));
    const payload = cleanFirestoreData({
        ...rest,
        userId,
        members: members.map(m => ({ ...m, escrowBalance: Math.max(0, m.escrowBalance || 0) })),
        totalEscrowBalance: calculatePoolTotalEscrow(members),
        isArchived: false,
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now()
    });

    await runTransaction(db, async txn => {
        if (params.defaultAccountId) {
            const accSnap = await txn.get(doc(db, 'users', userId, 'accounts', params.defaultAccountId));
            if (accSnap.exists()) assertLeafAccount(accSnap.data() as Account);
        }
        txn.set(docRef, payload);
    });

    return docRef.id;
};

/**
 * @purpose Updates an existing subscription pool configuration, member seats, or archive state.
 *
 * @primitive SubscriptionPool (Domain: EXP)
 *
 * @sideEffects Updates document in `users/{userId}/subscription_pools/{poolId}`.
 *
 * @param userId Target user UID.
 * @param poolId Target pool document ID.
 * @param updates Partial updates to apply.
 */
export const updateSubscriptionPool = async (
    userId: string,
    poolId: string,
    updates: UpdateSubscriptionPoolParams
): Promise<void> => {
    const payload: Record<string, unknown> = { ...updates, updatedAt: Timestamp.now() };
    if (updates.members) payload.totalEscrowBalance = calculatePoolTotalEscrow(updates.members);
    await updateDoc(doc(db, 'users', userId, 'subscription_pools', poolId), cleanFirestoreData(payload));
};

/**
 * @purpose Deletes a subscription pool document after verifying it holds zero active member escrow balances.
 *
 * @primitive SubscriptionPool (Domain: EXP)
 *
 * @invariant Cannot delete a pool that has non-zero total escrow balance.
 *
 * @sideEffects Deletes document from `users/{userId}/subscription_pools/{poolId}`.
 *
 * @param userId Target user UID.
 * @param poolId Target pool document ID.
 */
export const deleteSubscriptionPool = async (
    userId: string,
    poolId: string
): Promise<void> => {
    const docRef = doc(db, 'users', userId, 'subscription_pools', poolId);
    const snap = await getDoc(docRef);
    if (!snap.exists()) return;
    const data = snap.data() as SubscriptionPool;
    if (data.totalEscrowBalance && data.totalEscrowBalance > 0.005) {
        throw new Error(`Cannot delete pool with ₱${data.totalEscrowBalance.toFixed(2)} in held member escrow. Please refund or draw down balances first.`);
    }
    await deleteDoc(docRef);
};

/**
 * @purpose Atomically records an advance escrow deposit for a pool member, creating an unearned revenue transaction,
 *          an audit ledger entry, and adjusting the target leaf account and pool member balances.
 *
 * @primitive EscrowDeposit (Domain: EXP)
 *
 * @invariant Increases leaf account cash balance and member escrow balance by deposit amount without creating operating revenue.
 *
 * @sideEffects Creates transaction and escrow entry docs; updates account and pool docs.
 *
 * @param userId Target user UID.
 * @param params Deposit parameters.
 * @returns Object with created entryId and transactionId.
 */
export const recordEscrowDeposit = async (
    userId: string,
    params: RecordEscrowDepositParams
): Promise<{ entryId: string; transactionId: string }> => {
    const { poolId, contactId, amount, accountId, date, note } = params;
    return await runTransaction(db, async txn => {
        const poolRef = doc(db, 'users', userId, 'subscription_pools', poolId);
        const poolSnap = await txn.get(poolRef);
        if (!poolSnap.exists()) throw new Error(`Subscription pool ${poolId} not found.`);
        const pool = poolSnap.data() as SubscriptionPool;

        const accRef = doc(db, 'users', userId, 'accounts', accountId);
        const accSnap = await txn.get(accRef);
        if (!accSnap.exists()) throw new Error(`Account ${accountId} not found.`);
        const accData = accSnap.data() as Account;
        assertLeafAccount(accData);

        const alloc = calculateDepositAllocation(pool.members || [], contactId, amount);
        const txRef = doc(collection(db, 'users', userId, 'transactions'));
        const entryRef = doc(collection(db, 'users', userId, 'escrow_entries'));
        const txDate = Timestamp.fromDate(date || new Date());

        txn.set(txRef, cleanFirestoreData({
            userId, type: 'income', amount, accountId, account: accData.name, category: ESCROW_CATEGORY_NAME,
            date: txDate, merchant: pool.name, note: note || `Prepaid escrow deposit for ${alloc.member.contactName} (${pool.name})`,
            contactId, contactName: alloc.member.contactName, escrowPoolId: poolId, escrowPoolName: pool.name,
            escrowEntryId: entryRef.id, escrowEntryType: 'deposit', createdAt: Timestamp.now()
        }));

        txn.set(entryRef, cleanFirestoreData({
            userId, poolId, poolName: pool.name, type: 'deposit', amount, accountId, accountName: accData.name,
            transactionId: txRef.id, contactId, contactName: alloc.member.contactName, date: txDate, note, createdAt: Timestamp.now()
        }));

        const balDelta = calculateAccountBalanceDelta(accData.type, 'income', amount, false);
        txn.update(accRef, { balance: increment(balDelta) });
        txn.update(poolRef, { members: alloc.updatedMembers, totalEscrowBalance: alloc.newPoolTotalEscrow, updatedAt: Timestamp.now() });

        return { entryId: entryRef.id, transactionId: txRef.id };
    });
};

/**
 * @purpose Atomically pays a pool's master bill from a leaf account, deducting member escrow balances,
 *          creating Accounts Receivable DebtRecords for shortfall members, and logging ledger entries.
 *
 * @primitive BillDrawdown (Domain: EXP)
 *
 * @invariant Host net operating expense equals monthlyCost minus drawn escrow and shortfall receivables.
 *
 * @sideEffects Writes transaction, escrow entry, and shortfall debt records; updates account, contacts, and pool.
 *
 * @param userId Target user UID.
 * @param params Payment and drawdown parameters.
 * @returns Object with entryId, transactionId, and shortfallDebtIds.
 */
export const paySubscriptionPoolBill = async (
    userId: string,
    params: PaySubscriptionPoolBillParams
): Promise<{ entryId: string; transactionId: string; shortfallDebtIds: string[] }> => {
    const { poolId, accountId, category, categoryId, includedContactIds, customShares, date, note } = params;
    return await runTransaction(db, async txn => {
        const poolRef = doc(db, 'users', userId, 'subscription_pools', poolId);
        const poolSnap = await txn.get(poolRef);
        if (!poolSnap.exists()) throw new Error(`Subscription pool ${poolId} not found.`);
        const pool = poolSnap.data() as SubscriptionPool;

        const accRef = doc(db, 'users', userId, 'accounts', accountId);
        const accSnap = await txn.get(accRef);
        if (!accSnap.exists()) throw new Error(`Account ${accountId} not found.`);
        const accData = accSnap.data() as Account;
        assertLeafAccount(accData);

        const billAmount = params.amount ?? pool.monthlyCost;
        const drawdown = calculateMasterBillDrawdown({
            monthlyCost: billAmount, hostMonthlyShare: pool.hostMonthlyShare,
            members: pool.members || [], includedContactIds, customShares
        });

        const txRef = doc(collection(db, 'users', userId, 'transactions'));
        const entryRef = doc(collection(db, 'users', userId, 'escrow_entries'));
        const txDate = Timestamp.fromDate(date || new Date());
        const effectiveCategory = category || pool.defaultCategory || 'Subscriptions';
        const effectiveCategoryId = categoryId || pool.defaultCategoryId;

        const shortfallDebtIds: string[] = [];
        const enrichedDrawdowns = [...drawdown.memberDrawdowns];

        // Phase 1 (Reads): Pre-fetch all shortfall contacts before executing any transaction writes
        const shortfallItems: {
            index: number;
            dd: EscrowMemberDrawdown;
            debtRef: DocumentReference;
            contactRef: DocumentReference;
        }[] = [];

        for (let i = 0; i < enrichedDrawdowns.length; i++) {
            const dd = enrichedDrawdowns[i];
            if (dd.shortfallAmount > 0.005) {
                const debtRef = doc(collection(db, 'users', userId, 'debt_records'));
                const contactRef = doc(db, 'users', userId, 'contacts', dd.contactId);
                await txn.get(contactRef);
                shortfallItems.push({ index: i, dd, debtRef, contactRef });
            }
        }

        // Phase 2 (Writes): Commit shortfall debt records and contact balance increments
        for (const item of shortfallItems) {
            txn.set(item.debtRef, cleanFirestoreData({
                userId, contactId: item.dd.contactId, contactName: item.dd.contactName, type: 'receivable',
                amount: item.dd.shortfallAmount, remainingAmount: item.dd.shortfallAmount, amountSettled: 0,
                status: 'pending', category: effectiveCategory, notes: `Subscription shortfall for ${pool.name} (${item.dd.contactName})`,
                date: txDate, isSplitItem: true, parentTransactionId: txRef.id, poolId,
                createdAt: Timestamp.now(), updatedAt: Timestamp.now()
            }));
            txn.update(item.contactRef, { currentBalance: increment(item.dd.shortfallAmount), updatedAt: Timestamp.now() });

            shortfallDebtIds.push(item.debtRef.id);
            enrichedDrawdowns[item.index] = { ...item.dd, debtRecordId: item.debtRef.id };
        }

        txn.set(txRef, cleanFirestoreData({
            userId, type: 'expense', amount: billAmount, accountId, account: accData.name,
            category: effectiveCategory, categoryId: effectiveCategoryId, date: txDate, merchant: pool.name,
            note: note || `Monthly master bill for ${pool.name}`, escrowPoolId: poolId, escrowPoolName: pool.name,
            escrowEntryId: entryRef.id, escrowEntryType: 'bill_drawdown', escrowDrawdownAmount: drawdown.totalEscrowDrawn,
            escrowShortfallAmount: drawdown.totalShortfallReceivable,
            linkedDebtRecordIds: shortfallDebtIds.length > 0 ? shortfallDebtIds : undefined, createdAt: Timestamp.now()
        }));

        txn.set(entryRef, cleanFirestoreData({
            userId, poolId, poolName: pool.name, type: 'bill_drawdown', amount: billAmount, accountId,
            accountName: accData.name, transactionId: txRef.id, hostShareAmount: drawdown.hostOperatingShare,
            totalEscrowDrawn: drawdown.totalEscrowDrawn, totalShortfallReceivable: drawdown.totalShortfallReceivable,
            memberDrawdowns: enrichedDrawdowns, linkedDebtRecordIds: shortfallDebtIds.length > 0 ? shortfallDebtIds : undefined,
            date: txDate, note, createdAt: Timestamp.now()
        }));

        const balDelta = calculateAccountBalanceDelta(accData.type, 'expense', billAmount, false);
        txn.update(accRef, { balance: increment(balDelta) });
        txn.update(poolRef, { members: drawdown.updatedMembers, totalEscrowBalance: drawdown.newPoolTotalEscrow, updatedAt: Timestamp.now() });

        return { entryId: entryRef.id, transactionId: txRef.id, shortfallDebtIds };
    });
};

/**
 * @purpose Atomically refunds unused prepaid escrow credit to a pool member, creating an escrow outflow transaction,
 *          an audit entry, and updating the leaf account and pool member balances.
 *
 * @primitive EscrowRefund (Domain: EXP)
 *
 * @invariant Decreases member held escrow balance and leaf account cash balance without creating operating expense.
 *
 * @sideEffects Creates transaction and escrow entry docs; updates account and pool docs.
 *
 * @param userId Target user UID.
 * @param params Refund parameters.
 * @returns Object with entryId and transactionId.
 */
export const refundEscrowMember = async (
    userId: string,
    params: RefundEscrowMemberParams
): Promise<{ entryId: string; transactionId: string }> => {
    const { poolId, contactId, amount, accountId, date, note } = params;
    return await runTransaction(db, async txn => {
        const poolRef = doc(db, 'users', userId, 'subscription_pools', poolId);
        const poolSnap = await txn.get(poolRef);
        if (!poolSnap.exists()) throw new Error(`Subscription pool ${poolId} not found.`);
        const pool = poolSnap.data() as SubscriptionPool;

        const accRef = doc(db, 'users', userId, 'accounts', accountId);
        const accSnap = await txn.get(accRef);
        if (!accSnap.exists()) throw new Error(`Account ${accountId} not found.`);
        const accData = accSnap.data() as Account;
        assertLeafAccount(accData);

        const refund = calculateRefundAllocation(pool.members || [], contactId, amount);
        const txRef = doc(collection(db, 'users', userId, 'transactions'));
        const entryRef = doc(collection(db, 'users', userId, 'escrow_entries'));
        const txDate = Timestamp.fromDate(date || new Date());

        txn.set(txRef, cleanFirestoreData({
            userId, type: 'expense', amount, accountId, account: accData.name, category: ESCROW_CATEGORY_NAME,
            date: txDate, merchant: pool.name, note: note || `Escrow refund to ${refund.member.contactName} (${pool.name})`,
            contactId, contactName: refund.member.contactName, escrowPoolId: poolId, escrowPoolName: pool.name,
            escrowEntryId: entryRef.id, escrowEntryType: 'refund', createdAt: Timestamp.now()
        }));

        txn.set(entryRef, cleanFirestoreData({
            userId, poolId, poolName: pool.name, type: 'refund', amount, accountId, accountName: accData.name,
            transactionId: txRef.id, contactId, contactName: refund.member.contactName, date: txDate, note, createdAt: Timestamp.now()
        }));

        const balDelta = calculateAccountBalanceDelta(accData.type, 'expense', amount, false);
        txn.update(accRef, { balance: increment(balDelta) });
        txn.update(poolRef, { members: refund.updatedMembers, totalEscrowBalance: refund.newPoolTotalEscrow, updatedAt: Timestamp.now() });

        return { entryId: entryRef.id, transactionId: txRef.id };
    });
};

/**
 * @purpose Reverts an escrow ledger entry and its linked transaction, rolling back account and pool balances.
 *
 * @primitive EscrowReversal (Domain: EXP)
 *
 * @sideEffects Deletes transaction and escrow entry docs; updates account and pool docs.
 *
 * @param userId Target user UID.
 * @param entryId Target escrow ledger entry document ID.
 */
export const revertEscrowEntry = async (
    userId: string,
    entryId: string
): Promise<void> => {
    const entryRef = doc(db, 'users', userId, 'escrow_entries', entryId);
    const snap = await getDoc(entryRef);
    if (!snap.exists()) return;

    const data = snap.data() as EscrowLedgerEntry;
    if (data.transactionId) {
        await deleteTransaction(userId, data.transactionId);
    } else {
        await deleteDoc(entryRef);
    }
};

/**
 * @purpose Prepares an escrow reversal during Phase 1 (Reads) of an atomic transaction deletion.
 *
 * @primitive EscrowReversal (Domain: EXP)
 *
 * @sideEffects Pure Firestore reads inside transaction context; zero writes.
 *
 * @param txn Active Firestore transaction context.
 * @param userId Target user UID.
 * @param txData Transaction document data being deleted.
 * @returns Prepared reversal bundle or null if transaction is not linked to an escrow pool.
 */
export const prepareEscrowReversalInTx = async (
    txn: FirestoreTransaction,
    userId: string,
    txData: Transaction
): Promise<PreparedEscrowReversal | null> => {
    if (!txData.escrowPoolId) return null;

    const poolRef = doc(db, 'users', userId, 'subscription_pools', txData.escrowPoolId);
    const poolSnap = await txn.get(poolRef);
    if (!poolSnap.exists()) return null;
    const poolData = poolSnap.data() as SubscriptionPool;

    let entryRef: DocumentReference | undefined;
    let entryData: EscrowLedgerEntry | undefined;

    if (txData.escrowEntryId) {
        entryRef = doc(db, 'users', userId, 'escrow_entries', txData.escrowEntryId);
        const entrySnap = await txn.get(entryRef);
        if (entrySnap.exists()) entryData = entrySnap.data() as EscrowLedgerEntry;
    }

    const type = txData.escrowEntryType || entryData?.type;
    if (!type) return null;

    const entry: Pick<EscrowLedgerEntry, 'type' | 'amount' | 'contactId' | 'memberDrawdowns'> = entryData || {
        type,
        amount: txData.amount,
        contactId: txData.contactId,
        memberDrawdowns: undefined
    };

    const { updatedMembers, newPoolTotalEscrow } = reverseEscrowLedgerEffect(poolData.members || [], entry);

    return {
        poolRef,
        entryRef: entryRef || doc(db, 'users', userId, 'escrow_entries', txData.escrowEntryId || 'noop'),
        updatedMembers,
        newPoolTotalEscrow
    };
};

/**
 * @purpose Applies a prepared escrow reversal during Phase 2 (Writes) of an atomic transaction deletion.
 *
 * @primitive EscrowReversal (Domain: EXP)
 *
 * @sideEffects Deletes escrow entry document and updates subscription pool member escrow balances.
 *
 * @param txn Active Firestore transaction context.
 * @param reversal Staged reversal payload.
 */
export const applyEscrowReversalInTx = (
    txn: FirestoreTransaction,
    reversal: PreparedEscrowReversal | null
): void => {
    if (!reversal) return;
    txn.delete(reversal.entryRef);
    txn.update(reversal.poolRef, {
        members: reversal.updatedMembers,
        totalEscrowBalance: reversal.newPoolTotalEscrow,
        updatedAt: Timestamp.now()
    });
};
