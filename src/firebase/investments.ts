/**
 * @purpose Investment Sub-Ledger, Portfolio Holdings, and Capital Flow Repository.
 *          Manages investment asset categories, holding valuation lifecycles, real-time subscriptions,
 *          and atomic bidirectional capital contributions, dividends, withdrawals, edits, and reversals
 *          synchronized with leaf accounts and Home transactions.
 *
 * @primitive InvestmentHolding (Domain: EXP)
 *
 * @invariant 1. Investment logs linked to accounts must target non-credit leaf accounts; group headers and credit cards are rejected.
 * @invariant 2. Renaming a category cascades atomically across all associated holding documents.
 * @invariant 3. Bidirectional logs pre-allocate reciprocal FKs inside runTransaction and perform all reads strictly before all writes.
 * @invariant 4. Legacy-linked logs (L2: sourceAccountId without transactionId) never mutate Account.balance or Home transactions.
 *
 * @sideEffects Commits writeBatch and runTransaction operations across `investments`, `investment_categories`, `investment_logs`, `accounts`, and `transactions`.
 *
 * @whyNot Standalone unlinked investment tracker: Direct bidirectional integration with double-entry accounts and Home rows
 *         ensures cash spent on or returned from investments stays reconciled across both ledgers.
 */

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
    onSnapshot,
    Timestamp,
    increment,
    runTransaction,
    writeBatch,
    deleteField,
    type DocumentReference,
    type DocumentSnapshot,
    type QueryDocumentSnapshot,
    type Transaction as FirestoreTransaction
} from 'firebase/firestore';
import { db } from './config';
import { cleanFirestoreData } from './helpers';
import {
    classifyInvestmentLogLinkage,
    findLatestValueAffectingLogId,
    planInvestmentHoldingDeleteGuard,
    planInvestmentLogCreate,
    planInvestmentLogDelete,
    planInvestmentLogEdit,
    roundQuantity8,
    validateInvestmentLogInput,
    type PlannedHoldingUpdate,
    type RawInvestmentLogInput
} from '../utils/investmentLedger';
import type { Account } from './accounts';
import type { Transaction } from './transactions';
import type {
    InvestmentCategory,
    InvestmentHolding,
    InvestmentLegacyNotice,
    InvestmentLog,
    InvestmentLogLinkageState
} from '../types/accounting';

export type { InvestmentCategory, InvestmentHolding, InvestmentLog };

/**
 * @purpose Result returned by updateInvestmentLog and deleteInvestmentLog including linkage classification and optional M1 legacy notices.
 */
export interface InvestmentLogMutationResult {
    logId: string;
    linkageState: InvestmentLogLinkageState;
    legacyNotice?: InvestmentLegacyNotice;
}

/**
 * @purpose Staged Firestore document references and deltas prepared during Phase 1 reads of a Home transaction deletion.
 */
export interface PreparedInvestmentReversal {
    logRef: DocumentReference;
    holdingRef?: DocumentReference;
    holdingUpdate: PlannedHoldingUpdate;
    accountRef?: DocumentReference;
    accountDelta: number;
    deleteTransactionRefs: DocumentReference[];
}

// --- Shared Hydrators ---

/**
 * @purpose Hydrates a Firestore snapshot into a typed InvestmentCategory with Date timestamps.
 */
function hydrateInvestmentCategory(d: QueryDocumentSnapshot | DocumentSnapshot): InvestmentCategory {
    const data = d.data() || {};
    return {
        id: d.id,
        ...data,
        createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : new Date()
    } as InvestmentCategory;
}

/**
 * @purpose Hydrates a Firestore snapshot into a typed InvestmentHolding with Date timestamps.
 */
function hydrateInvestmentHolding(d: QueryDocumentSnapshot | DocumentSnapshot): InvestmentHolding {
    const data = d.data() || {};
    return {
        id: d.id,
        ...data,
        createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : new Date(),
        updatedAt: data.updatedAt?.toDate ? data.updatedAt.toDate() : new Date()
    } as InvestmentHolding;
}

/**
 * @purpose Hydrates a Firestore snapshot into a typed InvestmentLog with Date timestamps.
 */
function hydrateInvestmentLog(d: QueryDocumentSnapshot | DocumentSnapshot): InvestmentLog {
    const data = d.data() || {};
    return {
        id: d.id,
        ...data,
        date: data.date?.toDate ? data.date.toDate() : new Date(),
        createdAt: data.createdAt?.toDate ? data.createdAt.toDate() : new Date()
    } as InvestmentLog;
}

/**
 * @purpose Builds a clean Firestore update payload for an InvestmentHolding from a PlannedHoldingUpdate.
 */
function buildHoldingUpdatePayload(holdingUpdate: PlannedHoldingUpdate): Record<string, unknown> {
    return cleanFirestoreData({
        ...(holdingUpdate.totalInvested !== undefined ? { totalInvested: holdingUpdate.totalInvested } : {}),
        ...(holdingUpdate.currentValue !== undefined ? { currentValue: holdingUpdate.currentValue } : {}),
        ...(holdingUpdate.quantity !== undefined ? { quantity: roundQuantity8(holdingUpdate.quantity) } : {}),
        updatedAt: Timestamp.now()
    });
}

/**
 * @purpose Verifies an account snapshot exists, is a leaf account, and is not a credit card liability.
 */
function assertNonCreditLeafAccountSnap(accSnap: DocumentSnapshot): Account & { isGroupHeader?: boolean; children?: unknown[] } {
    if (!accSnap.exists()) {
        throw new Error('Linked leaf account not found.');
    }
    const accData = accSnap.data() as Account & { isGroupHeader?: boolean; children?: unknown[] };
    if (accData.isGroupHeader || (Array.isArray(accData.children) && accData.children.length > 0)) {
        throw new Error(
            'Double-Entry Invariant Violation: Cannot link investment log to an account group header. Select a leaf account.'
        );
    }
    if (accData.type === 'credit') {
        throw new Error(
            'Credit card liability accounts cannot be linked to investment capital events. Select a bank, wallet, or cash leaf account.'
        );
    }
    return accData;
}

// --- Categories CRUD & Subscription ---

/**
 * @purpose Subscribes in real time to all investment categories for a user ordered by creation time.
 *
 * @primitive InvestmentCategory (Domain: EXP)
 * @sideEffects Establishes a Firestore onSnapshot listener on `users/{userId}/investment_categories`.
 */
export const subscribeToInvestmentCategories = (
    userId: string,
    callback: (categories: InvestmentCategory[]) => void,
    onError?: (error: Error) => void
): (() => void) => {
    const q = query(collection(db, 'users', userId, 'investment_categories'), orderBy('createdAt', 'asc'));
    return onSnapshot(
        q,
        (snap) => {
            const cats: InvestmentCategory[] = [];
            snap.forEach(d => cats.push(hydrateInvestmentCategory(d)));
            callback(cats);
        },
        (err) => {
            console.error('Error subscribing to investment categories:', err);
            onError?.(err);
        }
    );
};

/**
 * @purpose Retrieves all investment asset categories for a user ordered by creation time.
 *
 * @primitive InvestmentCategory (Domain: EXP)
 * @sideEffects Pure read query from Firestore; logs and rethrows on failure.
 */
export const getInvestmentCategories = async (userId: string): Promise<InvestmentCategory[]> => {
    try {
        const q = query(collection(db, 'users', userId, 'investment_categories'), orderBy('createdAt', 'asc'));
        const snap = await getDocs(q);
        const cats: InvestmentCategory[] = [];
        snap.forEach(d => cats.push(hydrateInvestmentCategory(d)));
        return cats;
    } catch (err) {
        console.error('Error getting investment categories:', err);
        throw err;
    }
};

/**
 * @purpose Adds a new investment portfolio category document to Firestore.
 *
 * @primitive InvestmentCategory (Domain: EXP)
 * @sideEffects Writes a new document to `users/{userId}/investment_categories`.
 */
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

/**
 * @purpose Updates an existing investment category document with partial fields.
 *
 * @primitive InvestmentCategory (Domain: EXP)
 * @sideEffects Updates Firestore document at `users/{userId}/investment_categories/{categoryId}`.
 */
export const updateInvestmentCategory = async (userId: string, categoryId: string, updates: Partial<InvestmentCategory>): Promise<void> => {
    try {
        const ref = doc(db, 'users', userId, 'investment_categories', categoryId);
        await updateDoc(ref, cleanFirestoreData(updates));
    } catch (err) {
        console.error('Error updating investment category:', err);
        throw err;
    }
};

/**
 * @purpose Atomically updates an investment category and cascades name changes to all denormalized holdings.
 *
 * @primitive InvestmentCategory (Domain: EXP)
 * @invariant Category name change is atomically propagated to all associated holding documents via writeBatch.
 * @sideEffects Commits writeBatch updating category and matched holdings.
 */
export const updateInvestmentCategoryWithCascade = async (
    userId: string,
    categoryId: string,
    updates: Partial<InvestmentCategory>
): Promise<void> => {
    try {
        const batch = writeBatch(db);

        const catRef = doc(db, 'users', userId, 'investment_categories', categoryId);
        batch.update(catRef, cleanFirestoreData(updates));

        if (updates.name && updates.name.trim()) {
            const newName = updates.name.trim();
            const q = query(
                collection(db, 'users', userId, 'investments'),
                where('categoryId', '==', categoryId)
            );
            const snap = await getDocs(q);
            snap.forEach(d => {
                batch.update(d.ref, {
                    categoryName: newName,
                    updatedAt: Timestamp.now()
                });
            });
        }

        await batch.commit();
    } catch (err) {
        console.error('Error updating investment category with cascade:', err);
        throw err;
    }
};

/**
 * @purpose Deletes an investment category document from Firestore.
 *
 * @primitive InvestmentCategory (Domain: EXP)
 * @sideEffects Deletes document from `users/{userId}/investment_categories/{categoryId}`.
 */
export const deleteInvestmentCategory = async (userId: string, categoryId: string): Promise<void> => {
    try {
        const ref = doc(db, 'users', userId, 'investment_categories', categoryId);
        await deleteDoc(ref);
    } catch (err) {
        console.error('Error deleting investment category:', err);
        throw err;
    }
};

// --- Holdings CRUD & Subscription ---

/**
 * @purpose Subscribes in real time to all investment holdings for a user ordered by creation time descending.
 *
 * @primitive InvestmentHolding (Domain: EXP)
 * @sideEffects Establishes a Firestore onSnapshot listener on `users/{userId}/investments`.
 */
export const subscribeToInvestments = (
    userId: string,
    callback: (holdings: InvestmentHolding[]) => void,
    onError?: (error: Error) => void
): (() => void) => {
    const q = query(collection(db, 'users', userId, 'investments'), orderBy('createdAt', 'desc'));
    return onSnapshot(
        q,
        (snap) => {
            const holdings: InvestmentHolding[] = [];
            snap.forEach(d => holdings.push(hydrateInvestmentHolding(d)));
            callback(holdings);
        },
        (err) => {
            console.error('Error subscribing to investments:', err);
            onError?.(err);
        }
    );
};

/**
 * @purpose Retrieves all investment asset positions and holdings for a user ordered by creation time.
 *
 * @primitive InvestmentHolding (Domain: EXP)
 * @sideEffects Pure read query from Firestore; logs and rethrows on failure.
 */
export const getInvestments = async (userId: string): Promise<InvestmentHolding[]> => {
    try {
        const q = query(collection(db, 'users', userId, 'investments'), orderBy('createdAt', 'desc'));
        const snap = await getDocs(q);
        const holdings: InvestmentHolding[] = [];
        snap.forEach(d => holdings.push(hydrateInvestmentHolding(d)));
        return holdings;
    } catch (err) {
        console.error('Error fetching investments:', err);
        throw err;
    }
};

/**
 * @purpose Adds a new investment holding document with initialized timestamps and sanitized broker allocations.
 *
 * @primitive InvestmentHolding (Domain: EXP)
 * @sideEffects Writes a new document to `users/{userId}/investments`.
 */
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

/**
 * @purpose Updates an investment holding document, handling deletion sentinels for empty optional fields.
 *
 * @primitive InvestmentHolding (Domain: EXP)
 * @sideEffects Updates Firestore document at `users/{userId}/investments/{holdingId}`.
 */
export const updateInvestmentHolding = async (userId: string, holdingId: string, updates: Partial<InvestmentHolding>): Promise<void> => {
    try {
        const ref = doc(db, 'users', userId, 'investments', holdingId);
        const payload: Record<string, unknown> = { ...updates, updatedAt: Timestamp.now() };

        if (updates.symbol === '' || (updates.symbol === undefined && 'symbol' in updates) || updates.symbol === null) {
            payload.symbol = deleteField();
        }
        if (updates.notes === '' || (updates.notes === undefined && 'notes' in updates) || updates.notes === null) {
            payload.notes = deleteField();
        }
        if (updates.quantity === null || (updates.quantity === undefined && 'quantity' in updates)) {
            payload.quantity = deleteField();
        }
        if (
            updates.brokerAllocations === null ||
            (updates.brokerAllocations === undefined && 'brokerAllocations' in updates) ||
            (Array.isArray(updates.brokerAllocations) && updates.brokerAllocations.length === 0)
        ) {
            payload.brokerAllocations = deleteField();
        }

        await updateDoc(ref, cleanFirestoreData(payload));
    } catch (err) {
        console.error('Error updating investment holding:', err);
        throw err;
    }
};

/**
 * @purpose Safely deletes an investment holding after verifying no Home-synced investment logs remain,
 *          and atomically removes non-Home-linked holding logs alongside the holding document.
 *
 * @primitive InvestmentHolding (Domain: EXP)
 * @invariant Blocks deletion via planInvestmentHoldingDeleteGuard when any log has a Home transactionId.
 * @sideEffects Queries `investment_logs`, reads `investments/{holdingId}`, and commits an atomic writeBatch delete.
 */
export const deleteInvestmentHolding = async (userId: string, holdingId: string): Promise<void> => {
    try {
        const holdingRef = doc(db, 'users', userId, 'investments', holdingId);
        const holdingSnap = await getDoc(holdingRef);
        if (!holdingSnap.exists()) {
            return;
        }
        const holdingData = hydrateInvestmentHolding(holdingSnap);

        const logsQuery = query(
            collection(db, 'users', userId, 'investment_logs'),
            where('holdingId', '==', holdingId)
        );
        const logsSnap = await getDocs(logsQuery);
        const holdingLogs: InvestmentLog[] = [];
        logsSnap.forEach(d => holdingLogs.push(hydrateInvestmentLog(d)));

        const guard = planInvestmentHoldingDeleteGuard(holdingData, holdingLogs);
        if (!guard.canDelete) {
            throw new Error(guard.reason || 'Cannot delete holding while Home-synced investment events exist.');
        }

        const BATCH_CHUNK_SIZE = 450;
        if (guard.deletableLogIds.length === 0) {
            const batch = writeBatch(db);
            batch.delete(holdingRef);
            await batch.commit();
        } else {
            for (let i = 0; i < guard.deletableLogIds.length; i += BATCH_CHUNK_SIZE) {
                const chunk = guard.deletableLogIds.slice(i, i + BATCH_CHUNK_SIZE);
                const batch = writeBatch(db);
                for (const deletableLogId of chunk) {
                    batch.delete(doc(db, 'users', userId, 'investment_logs', deletableLogId));
                }
                const isFinalChunk = i + BATCH_CHUNK_SIZE >= guard.deletableLogIds.length;
                if (isFinalChunk) {
                    batch.delete(holdingRef);
                }
                await batch.commit();
            }
        }
    } catch (err) {
        console.error('Error deleting investment holding:', err);
        throw err;
    }
};

// --- Investment Logs & Capital Flow ---

/**
 * @purpose Subscribes in real time to investment audit logs for a user, optionally filtered by holdingId.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @sideEffects Establishes a Firestore onSnapshot listener on `users/{userId}/investment_logs`.
 */
export const subscribeToInvestmentLogs = (
    userId: string,
    callback: (logs: InvestmentLog[]) => void,
    onError?: (error: Error) => void,
    holdingId?: string
): (() => void) => {
    const q = holdingId
        ? query(collection(db, 'users', userId, 'investment_logs'), where('holdingId', '==', holdingId), orderBy('date', 'desc'))
        : query(collection(db, 'users', userId, 'investment_logs'), orderBy('date', 'desc'));

    return onSnapshot(
        q,
        (snap) => {
            const logs: InvestmentLog[] = [];
            snap.forEach(d => logs.push(hydrateInvestmentLog(d)));
            callback(logs);
        },
        (err) => {
            console.error('Error subscribing to investment logs:', err);
            onError?.(err);
        }
    );
};

/**
 * @purpose Retrieves historical audit logs and capital cash flows for all holdings or filtered by holding ID.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @sideEffects Pure read query from Firestore; logs and rethrows on failure.
 */
export const getInvestmentLogs = async (userId: string, holdingId?: string): Promise<InvestmentLog[]> => {
    try {
        const q = holdingId
            ? query(collection(db, 'users', userId, 'investment_logs'), where('holdingId', '==', holdingId), orderBy('date', 'desc'))
            : query(collection(db, 'users', userId, 'investment_logs'), orderBy('date', 'desc'));
        const snap = await getDocs(q);
        const logs: InvestmentLog[] = [];
        snap.forEach(d => logs.push(hydrateInvestmentLog(d)));
        return logs;
    } catch (err) {
        console.error('Error fetching investment logs:', err);
        throw err;
    }
};

/**
 * @purpose Atomically records an investment capital event (contribution, dividend, withdrawal, valuation)
 *          with pre-allocated reciprocal FKs across `investment_logs`, `investments`, `accounts`, and `transactions`.
 *          Callers pass unsigned magnitude for `quantityDelta` on withdrawals; `validateInvestmentLogInput` normalizes
 *          the stored signed delta (`-units`) on `SanitizedInvestmentLogInput` and persisted `InvestmentLog`.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant 1. Cannot link capital logs to parent group header accounts or credit card liability accounts.
 * @invariant 2. Rejects fee > 0 when unlinked, fee > amount on dividends/withdrawals, and withdrawals exceeding holding units.
 * @invariant 3. Executes all Firestore transaction reads strictly before all writes and stores reciprocal transactionId/investmentLogId FKs.
 * @sideEffects Queries `accounts` for child-account check and commits atomic Firestore runTransaction across `investment_logs`, `investments`, `accounts`, and `transactions`.
 */
export const recordInvestmentLog = async (
    userId: string,
    log: Omit<InvestmentLog, 'id' | 'createdAt'>
): Promise<string> => {
    const validation = validateInvestmentLogInput({
        ...log,
        userId
    });
    if (!validation.isValid || !validation.sanitizedData) {
        const firstError = Object.values(validation.errors)[0] || 'Invalid investment log input.';
        throw new Error(firstError);
    }

    const sanitized = validation.sanitizedData;

    try {
        if (sanitized.sourceAccountId) {
            const childCheckQuery = query(
                collection(db, 'users', userId, 'accounts'),
                where('parentAccountId', '==', sanitized.sourceAccountId)
            );
            const childCheckSnap = await getDocs(childCheckQuery);
            if (!childCheckSnap.empty) {
                throw new Error(
                    'Double-Entry Invariant Violation: Cannot link investment log to an account group header. Select a leaf account.'
                );
            }
        }

        return await runTransaction(db, async (txn) => {
            // 1. ALL READS STRICTLY FIRST
            const holdingRef = doc(db, 'users', userId, 'investments', sanitized.holdingId);
            const holdingSnap = await txn.get(holdingRef);
            if (!holdingSnap.exists()) {
                throw new Error('Investment holding not found.');
            }
            const holdingData = hydrateInvestmentHolding(holdingSnap);
            const holdingName = holdingData.name || sanitized.holdingName || 'Holding';

            let accRef: DocumentReference | undefined;
            let accountType: Account['type'] | undefined;
            let accountName = sanitized.sourceAccountName;

            if (sanitized.sourceAccountId) {
                accRef = doc(db, 'users', userId, 'accounts', sanitized.sourceAccountId);
                const accSnap = await txn.get(accRef);
                const accData = assertNonCreditLeafAccountSnap(accSnap);
                accountType = accData.type;
                accountName = accData.name || accountName;
            }

            // Re-validate with currentHolding inside txn to prevent race conditions on withdrawal units
            const holdingCheck = validateInvestmentLogInput(
                {
                    ...log,
                    userId,
                    holdingName,
                    sourceAccountName: accountName,
                    accountType
                },
                { currentHolding: holdingData }
            );
            if (!holdingCheck.isValid || !holdingCheck.sanitizedData) {
                const firstErr = Object.values(holdingCheck.errors)[0] || 'Invalid investment log input.';
                throw new Error(firstErr);
            }
            const checkedSanitized = holdingCheck.sanitizedData;

            // Pre-allocate doc refs (pure client IDs, zero network I/O)
            const newLogDocRef = doc(collection(db, 'users', userId, 'investment_logs'));
            const isLinkedEvent = Boolean(checkedSanitized.sourceAccountId && checkedSanitized.type !== 'valuation_update');
            const principalTxDocRef = isLinkedEvent ? doc(collection(db, 'users', userId, 'transactions')) : undefined;
            const feeTxDocRef = isLinkedEvent && checkedSanitized.fee > 0
                ? doc(collection(db, 'users', userId, 'transactions'))
                : undefined;

            // 2. COMPUTE DETERMINISTIC PLAN
            const plan = planInvestmentLogCreate(
                checkedSanitized,
                holdingData,
                {
                    logId: newLogDocRef.id,
                    principalTxId: principalTxDocRef?.id,
                    feeTxId: feeTxDocRef?.id
                }
            );

            // 3. ALL WRITES AFTER READS
            txn.set(
                newLogDocRef,
                cleanFirestoreData({
                    ...plan.logPayload,
                    date: Timestamp.fromDate(plan.logPayload.date),
                    createdAt: Timestamp.now()
                })
            );

            if (plan.holdingUpdate.hasChanges) {
                txn.update(holdingRef, buildHoldingUpdatePayload(plan.holdingUpdate));
            }

            if (accRef && plan.accountDelta.netBalanceDelta !== 0) {
                txn.update(accRef, {
                    balance: increment(plan.accountDelta.netBalanceDelta)
                });
            }

            if (principalTxDocRef && plan.principalTransaction) {
                const { id: _pid, ...pPayload } = plan.principalTransaction;
                void _pid;
                txn.set(
                    principalTxDocRef,
                    cleanFirestoreData({
                        ...pPayload,
                        date: Timestamp.fromDate(pPayload.date),
                        createdAt: Timestamp.now()
                    })
                );
            }

            if (feeTxDocRef && plan.feeTransaction) {
                const { id: _fid, ...fPayload } = plan.feeTransaction;
                void _fid;
                txn.set(
                    feeTxDocRef,
                    cleanFirestoreData({
                        ...fPayload,
                        date: Timestamp.fromDate(fPayload.date),
                        createdAt: Timestamp.now()
                    })
                );
            }

            return newLogDocRef.id;
        });
    } catch (err) {
        console.error('Error recording investment log:', err);
        throw err;
    }
};

/**
 * @purpose Atomically updates an existing InvestmentLog and reconciles Holding balances/units,
 *          leaf Account(s), and paired Home transaction(s) while enforcing Migration Tier M1 legacy-linked guards.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant 1. All reads precede all writes inside runTransaction.
 * @invariant 2. Legacy-linked logs (L2) mutate Holding + Log ONLY and reject account/type/fee changes.
 * @invariant 3. Bidirectional logs reconcile fee 0 <-> >0, account swaps A -> B, and link <-> unlink atomically.
 * @sideEffects Queries `accounts` for child-account check and commits atomic runTransaction across `investment_logs`, `investments`, `accounts`, and `transactions`.
 */
export const updateInvestmentLog = async (
    userId: string,
    logId: string,
    updates: Partial<Omit<RawInvestmentLogInput, 'userId' | 'holdingId'>>
): Promise<InvestmentLogMutationResult> => {
    try {
        const candidateAccountId = updates.sourceAccountId?.trim();
        if (candidateAccountId) {
            const preSnap = await getDoc(doc(db, 'users', userId, 'investment_logs', logId));
            const preLog = preSnap.exists() ? hydrateInvestmentLog(preSnap) : null;
            const isUnchangedLegacyLinked = Boolean(
                preLog &&
                classifyInvestmentLogLinkage(preLog) === 'legacy_linked' &&
                candidateAccountId === (preLog.sourceAccountId || '')
            );
            if (!isUnchangedLegacyLinked) {
                const childCheckQuery = query(
                    collection(db, 'users', userId, 'accounts'),
                    where('parentAccountId', '==', candidateAccountId)
                );
                const childCheckSnap = await getDocs(childCheckQuery);
                if (!childCheckSnap.empty) {
                    throw new Error(
                        'Double-Entry Invariant Violation: Cannot link investment log to an account group header. Select a leaf account.'
                    );
                }
            }
        }

        return await runTransaction(db, async (txn) => {
            // 1. ALL READS STRICTLY FIRST
            const logRef = doc(db, 'users', userId, 'investment_logs', logId);
            const logSnap = await txn.get(logRef);
            if (!logSnap.exists()) {
                throw new Error('Investment log entry not found.');
            }
            const oldLog = hydrateInvestmentLog(logSnap);

            const holdingRef = doc(db, 'users', userId, 'investments', oldLog.holdingId);
            const holdingSnap = await txn.get(holdingRef);
            if (!holdingSnap.exists()) {
                throw new Error('Investment holding not found.');
            }
            const holdingData = hydrateInvestmentHolding(holdingSnap);

            const oldLinkageState = classifyInvestmentLogLinkage(oldLog);
            const nextSourceAccountId = 'sourceAccountId' in updates
                ? (updates.sourceAccountId?.trim() || undefined)
                : oldLog.sourceAccountId;

            if (oldLinkageState === 'legacy_linked' && (nextSourceAccountId || '') !== (oldLog.sourceAccountId || '')) {
                throw new Error(
                    'Cannot change or unlink the linked account on a pre-upgrade legacy investment event. Keep the current account to update holding figures, or delete and re-record cleanly.'
                );
            }

            const accountSnapMap = new Map<string, DocumentSnapshot>();
            const readAccountSnap = async (accId?: string) => {
                if (!accId || accountSnapMap.has(accId)) return;
                const snap = await txn.get(doc(db, 'users', userId, 'accounts', accId));
                accountSnapMap.set(accId, snap);
            };

            if (oldLinkageState === 'bidirectionally_linked' && oldLog.sourceAccountId) {
                await readAccountSnap(oldLog.sourceAccountId);
            }
            if (oldLinkageState !== 'legacy_linked' && nextSourceAccountId) {
                await readAccountSnap(nextSourceAccountId);
            }

            let oldPrincipalTxExists = false;
            if (oldLog.transactionId) {
                const pSnap = await txn.get(doc(db, 'users', userId, 'transactions', oldLog.transactionId));
                oldPrincipalTxExists = pSnap.exists();
            }

            let oldFeeTxExists = false;
            if (oldLog.feeTransactionId) {
                const fSnap = await txn.get(doc(db, 'users', userId, 'transactions', oldLog.feeTransactionId));
                oldFeeTxExists = fSnap.exists();
            }

            // Validate merged raw input against fresh account & holding snapshots
            const newAccSnap = oldLinkageState !== 'legacy_linked' && nextSourceAccountId
                ? accountSnapMap.get(nextSourceAccountId)
                : undefined;
            const newAccData = newAccSnap ? assertNonCreditLeafAccountSnap(newAccSnap) : undefined;
            const oldAccData = oldLog.sourceAccountId
                ? (accountSnapMap.get(oldLog.sourceAccountId)?.data() as Account | undefined)
                : undefined;

            const mergedRaw: RawInvestmentLogInput = {
                userId,
                holdingId: oldLog.holdingId,
                holdingName: updates.holdingName ?? holdingData.name ?? oldLog.holdingName,
                type: updates.type ?? oldLog.type,
                amount: updates.amount !== undefined ? updates.amount : oldLog.amount,
                fee: 'fee' in updates ? updates.fee : (oldLog.fee ?? 0),
                feeCategory: 'feeCategory' in updates ? updates.feeCategory : oldLog.feeCategory,
                feeCategoryId: 'feeCategoryId' in updates ? updates.feeCategoryId : oldLog.feeCategoryId,
                sourceAccountId: nextSourceAccountId ?? '',
                sourceAccountName: newAccData?.name ?? ('sourceAccountName' in updates ? updates.sourceAccountName : oldLog.sourceAccountName),
                accountType: newAccData?.type ?? updates.accountType ?? oldAccData?.type,
                quantityDelta: 'quantityDelta' in updates
                    ? updates.quantityDelta
                    : (oldLog.quantityDelta !== undefined ? Math.abs(oldLog.quantityDelta) : undefined),
                reinvestIntoValue: 'reinvestIntoValue' in updates
                    ? updates.reinvestIntoValue
                    : oldLog.reinvestIntoValue,
                date: updates.date ?? oldLog.date,
                note: 'note' in updates ? updates.note : oldLog.note
            };

            const validation = validateInvestmentLogInput(mergedRaw, {
                currentHolding: holdingData,
                previousLog: oldLog
            });
            if (!validation.isValid || !validation.sanitizedData) {
                const firstErr = Object.values(validation.errors)[0] || 'Invalid investment log update.';
                throw new Error(firstErr);
            }

            const txColRef = collection(db, 'users', userId, 'transactions');
            const nextPrincipalTxRef = doc(txColRef);
            const nextFeeTxRef = doc(txColRef);

            const editPlan = planInvestmentLogEdit(oldLog, validation.sanitizedData, holdingData, {
                oldAccountType: oldAccData?.type,
                newAccountType: newAccData?.type,
                existingPrincipalTxExists: oldPrincipalTxExists,
                existingFeeTxExists: oldFeeTxExists,
                nextPrincipalTxId: nextPrincipalTxRef.id,
                nextFeeTxId: nextFeeTxRef.id
            });

            // 2. ALL WRITES STRICTLY AFTER READS
            const logPatch: Record<string, unknown> = { ...editPlan.logUpdates };
            if (editPlan.logUpdates.date) {
                logPatch.date = Timestamp.fromDate(editPlan.logUpdates.date);
            }
            for (const clearKey of editPlan.logClearFields) {
                logPatch[clearKey] = deleteField();
            }
            txn.update(logRef, cleanFirestoreData(logPatch));

            if (editPlan.holdingUpdate.hasChanges) {
                txn.update(holdingRef, buildHoldingUpdatePayload(editPlan.holdingUpdate));
            }

            for (const accDelta of editPlan.accountDeltas) {
                const snap = accountSnapMap.get(accDelta.accountId);
                if (snap?.exists() && accDelta.delta !== 0) {
                    txn.update(snap.ref, { balance: increment(accDelta.delta) });
                }
            }

            for (const mut of editPlan.txMutations) {
                const txRef = doc(db, 'users', userId, 'transactions', mut.txId);
                if (mut.action === 'create') {
                    const { id: _id, ...p } = mut.payload;
                    void _id;
                    txn.set(
                        txRef,
                        cleanFirestoreData({
                            ...p,
                            date: Timestamp.fromDate(p.date),
                            createdAt: Timestamp.now()
                        })
                    );
                } else if (mut.action === 'update') {
                    const { id: _id, ...p } = mut.payload;
                    void _id;
                    const upd: Record<string, unknown> = {
                        ...p,
                        date: Timestamp.fromDate(p.date)
                    };
                    for (const cf of mut.clearFields) {
                        upd[cf] = deleteField();
                    }
                    txn.update(txRef, cleanFirestoreData(upd));
                } else {
                    txn.delete(txRef);
                }
            }

            return {
                logId,
                linkageState: editPlan.nextLinkageState,
                ...(editPlan.legacyNotice ? { legacyNotice: editPlan.legacyNotice } : {})
            };
        });
    } catch (err) {
        console.error('Error updating investment log:', err);
        throw err;
    }
};

/**
 * @purpose Atomically deletes an InvestmentLog and reverses its holding, leaf account, and paired Home transaction effects
 *          according to Migration Tier M1 legacy rules and stale-tab existence checks.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant 1. Legacy-linked logs (L2) reverse Holding + Log ONLY and never touch Account.balance or Home transactions.
 * @invariant 2. Valuation logs reverse holding.currentValue ONLY when strictly latest and currentValue matches log.amount.
 * @invariant 3. Bidirectional account refunds are gated per leg on transaction existence inside runTransaction.
 * @sideEffects Reads log/holding/account/transaction docs and commits atomic runTransaction deletes/updates.
 */
export const deleteInvestmentLog = async (
    userId: string,
    logId: string
): Promise<InvestmentLogMutationResult> => {
    try {
        const logRef = doc(db, 'users', userId, 'investment_logs', logId);
        const preSnap = await getDoc(logRef);
        if (!preSnap.exists()) {
            return { logId, linkageState: 'holding_only' };
        }
        const preLog = hydrateInvestmentLog(preSnap);

        let isLatestValueAffectingLog = false;
        if (preLog.type === 'valuation_update') {
            const logsQuery = query(
                collection(db, 'users', userId, 'investment_logs'),
                where('holdingId', '==', preLog.holdingId),
                orderBy('date', 'desc')
            );
            const logsSnap = await getDocs(logsQuery);
            const hLogs: InvestmentLog[] = [];
            logsSnap.forEach(d => hLogs.push(hydrateInvestmentLog(d)));
            isLatestValueAffectingLog = findLatestValueAffectingLogId(hLogs) === logId;
        }

        return await runTransaction(db, async (txn) => {
            // 1. ALL READS STRICTLY FIRST
            const logSnap = await txn.get(logRef);
            if (!logSnap.exists()) {
                return { logId, linkageState: 'holding_only' };
            }
            const oldLog = hydrateInvestmentLog(logSnap);
            const linkageState = classifyInvestmentLogLinkage(oldLog);

            const holdingRef = doc(db, 'users', userId, 'investments', oldLog.holdingId);
            const holdingSnap = await txn.get(holdingRef);
            const holdingData = holdingSnap.exists() ? hydrateInvestmentHolding(holdingSnap) : null;

            let accSnap: DocumentSnapshot | undefined;
            let accountType: Account['type'] | undefined;
            let principalTxExists = false;
            let feeTxExists = false;

            if (linkageState === 'bidirectionally_linked') {
                if (oldLog.sourceAccountId) {
                    accSnap = await txn.get(doc(db, 'users', userId, 'accounts', oldLog.sourceAccountId));
                    if (accSnap.exists()) {
                        accountType = (accSnap.data() as Account).type;
                    }
                }
                if (oldLog.transactionId) {
                    const pSnap = await txn.get(doc(db, 'users', userId, 'transactions', oldLog.transactionId));
                    principalTxExists = pSnap.exists();
                }
                if (oldLog.feeTransactionId) {
                    const fSnap = await txn.get(doc(db, 'users', userId, 'transactions', oldLog.feeTransactionId));
                    feeTxExists = fSnap.exists();
                }
            }

            const deletePlan = planInvestmentLogDelete(oldLog, holdingData, {
                accountType,
                isLatestValueAffectingLog,
                principalTxExists,
                feeTxExists
            });

            // 2. ALL WRITES STRICTLY AFTER READS
            txn.delete(logRef);

            if (holdingSnap.exists() && deletePlan.holdingUpdate.hasChanges) {
                txn.update(holdingRef, buildHoldingUpdatePayload(deletePlan.holdingUpdate));
            }

            if (deletePlan.accountDelta && accSnap?.exists() && deletePlan.accountDelta.delta !== 0) {
                txn.update(accSnap.ref, { balance: increment(deletePlan.accountDelta.delta) });
            }

            for (const txId of deletePlan.deleteTransactionIds) {
                txn.delete(doc(db, 'users', userId, 'transactions', txId));
            }

            return {
                logId,
                linkageState: deletePlan.linkageState,
                ...(deletePlan.legacyNotice ? { legacyNotice: deletePlan.legacyNotice } : {})
            };
        });
    } catch (err) {
        console.error('Error deleting investment log:', err);
        throw err;
    }
};

/**
 * @purpose Prepares an atomic investment reversal during Phase 1 (Reads) of a Home transaction deletion.
 *          Triggered ONLY when txData.investmentLogId is present; returns null for legacy_home_investment_tx
 *          and stale already-deleted logs so deleteTransaction falls back cleanly without double-refunds.
 *
 * @primitive PreparedInvestmentReversal (Domain: EXP)
 * @invariant Executes Firestore reads only; zero writes. Never guess-links missing investmentLogId.
 * @sideEffects Reads `investment_logs`, `investments`, `accounts`, and sibling `transactions` inside txn.
 */
export const prepareInvestmentReversalInTx = async (
    txn: FirestoreTransaction,
    userId: string,
    triggeringTxId: string,
    txData: Transaction
): Promise<PreparedInvestmentReversal | null> => {
    if (!txData.investmentLogId) {
        return null;
    }

    const logRef = doc(db, 'users', userId, 'investment_logs', txData.investmentLogId);
    const logSnap = await txn.get(logRef);
    if (!logSnap.exists()) {
        return null;
    }
    const oldLog = hydrateInvestmentLog(logSnap);

    const holdingRef = doc(db, 'users', userId, 'investments', oldLog.holdingId);
    const holdingSnap = await txn.get(holdingRef);
    const holdingData = holdingSnap.exists() ? hydrateInvestmentHolding(holdingSnap) : null;

    let accRef: DocumentReference | undefined;
    let accountType: Account['type'] | undefined;
    if (oldLog.sourceAccountId) {
        accRef = doc(db, 'users', userId, 'accounts', oldLog.sourceAccountId);
        const accSnap = await txn.get(accRef);
        if (accSnap.exists()) {
            accountType = (accSnap.data() as Account).type;
        } else {
            accRef = undefined;
        }
    }

    let principalTxExists = false;
    if (oldLog.transactionId) {
        if (oldLog.transactionId === triggeringTxId) {
            principalTxExists = true;
        } else {
            const pSnap = await txn.get(doc(db, 'users', userId, 'transactions', oldLog.transactionId));
            principalTxExists = pSnap.exists();
        }
    }

    let feeTxExists = false;
    if (oldLog.feeTransactionId) {
        if (oldLog.feeTransactionId === triggeringTxId) {
            feeTxExists = true;
        } else {
            const fSnap = await txn.get(doc(db, 'users', userId, 'transactions', oldLog.feeTransactionId));
            feeTxExists = fSnap.exists();
        }
    }

    const deletePlan = planInvestmentLogDelete(oldLog, holdingData, {
        accountType,
        principalTxExists,
        feeTxExists
    });

    const txRefIds = new Set<string>(deletePlan.deleteTransactionIds);
    txRefIds.add(triggeringTxId);

    const deleteTransactionRefs = Array.from(txRefIds).map(id =>
        doc(db, 'users', userId, 'transactions', id)
    );

    return {
        logRef,
        holdingRef: holdingSnap.exists() ? holdingRef : undefined,
        holdingUpdate: deletePlan.holdingUpdate,
        accountRef: accRef,
        accountDelta: deletePlan.accountDelta?.delta ?? 0,
        deleteTransactionRefs
    };
};

/**
 * @purpose Applies a prepared investment reversal during Phase 2 (Writes) of a Home transaction deletion.
 *
 * @primitive PreparedInvestmentReversal (Domain: EXP)
 * @sideEffects Deletes the InvestmentLog, updates Holding balances/units, increments Account balance once, and deletes paired Home tx(s).
 */
export const applyInvestmentReversalInTx = (
    txn: FirestoreTransaction,
    reversal: PreparedInvestmentReversal | null
): void => {
    if (!reversal) return;

    txn.delete(reversal.logRef);

    if (reversal.holdingRef && reversal.holdingUpdate.hasChanges) {
        txn.update(reversal.holdingRef, buildHoldingUpdatePayload(reversal.holdingUpdate));
    }

    if (reversal.accountRef && reversal.accountDelta !== 0) {
        txn.update(reversal.accountRef, {
            balance: increment(reversal.accountDelta)
        });
    }

    for (const txRef of reversal.deleteTransactionRefs) {
        txn.delete(txRef);
    }
};
