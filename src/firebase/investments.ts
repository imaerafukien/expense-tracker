/**
 * @purpose Investment Sub-Ledger, Portfolio Holdings, and Capital Flow Repository.
 *          Manages investment asset categories, holding valuation lifecycles, broker allocations,
 *          and atomic capital contributions, withdrawals, and dividend cash flows linked to accounts.
 *
 * @primitive InvestmentHolding (Domain: EXP)
 *
 * @invariant 1. Investment logs linked to accounts must target leaf accounts; account group headers are rejected.
 * @invariant 2. Renaming a category cascades atomically across all associated holding documents.
 * @invariant 3. Contributions and withdrawals atomically balance holding valuation and linked account balances.
 *
 * @sideEffects Commits writeBatch and runTransaction operations across `investments`, `investment_categories`, `investment_logs`, `accounts`, and `transactions`.
 *
 * @whyNot Standalone unlinked investment tracker: Direct integration with double-entry accounts ensures cash spent on investments is accurately deducted from liquid net worth.
 */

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
    increment,
    runTransaction,
    writeBatch,
    deleteField,
    type FieldValue
} from 'firebase/firestore';
import { db } from './config';
import { cleanFirestoreData } from './helpers';
import { computeInvestmentLogPlan, validateInvestmentLogInput } from '../utils/roiCalculator';
import type { Account } from './accounts';
import type { InvestmentCategory, InvestmentHolding, InvestmentLog } from '../types/accounting';

export type { InvestmentCategory, InvestmentHolding, InvestmentLog };

// --- Categories CRUD ---

/**
 * @purpose Retrieves all investment asset categories for a user ordered by creation time.
 *
 * @primitive InvestmentCategory (Domain: EXP)
 *
 * @sideEffects Pure read query from Firestore.
 *
 * @param userId Target user UID.
 * @returns Array of InvestmentCategory objects.
 */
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

/**
 * @purpose Adds a new investment portfolio category document to Firestore.
 *
 * @primitive InvestmentCategory (Domain: EXP)
 *
 * @sideEffects Writes a new document to `users/{userId}/investment_categories`.
 *
 * @param category Investment category data to add.
 * @returns Created document ID.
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
 *
 * @sideEffects Updates Firestore document at `users/{userId}/investment_categories/{categoryId}`.
 *
 * @param userId Target user UID.
 * @param categoryId Target category document ID.
 * @param updates Partial fields to update.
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
 *
 * @invariant Category name change is atomically propagated to all associated holding documents via writeBatch.
 *
 * @sideEffects Commits writeBatch updating category and matched holdings.
 *
 * @param userId Target user UID.
 * @param categoryId Target category document ID.
 * @param updates Category fields to update.
 */
export const updateInvestmentCategoryWithCascade = async (
    userId: string,
    categoryId: string,
    updates: Partial<InvestmentCategory>
): Promise<void> => {
    try {
        const batch = writeBatch(db);

        // 1. Update the category document
        const catRef = doc(db, 'users', userId, 'investment_categories', categoryId);
        batch.update(catRef, cleanFirestoreData(updates));

        // 2. If name changed, cascade to all holdings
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
 *
 * @sideEffects Deletes document from `users/{userId}/investment_categories/{categoryId}`.
 *
 * @param userId Target user UID.
 * @param categoryId Target category document ID.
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

// --- Holdings CRUD ---

/**
 * @purpose Retrieves all investment asset positions and holdings for a user ordered by creation time.
 *
 * @primitive InvestmentHolding (Domain: EXP)
 *
 * @sideEffects Pure read query from Firestore.
 *
 * @param userId Target user UID.
 * @returns Array of InvestmentHolding objects.
 */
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

/**
 * @purpose Adds a new investment holding document with initialized timestamps and sanitized broker allocations.
 *
 * @primitive InvestmentHolding (Domain: EXP)
 *
 * @sideEffects Writes a new document to `users/{userId}/investments`.
 *
 * @param holding Holding payload to persist.
 * @returns Created document ID.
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
 *
 * @sideEffects Updates Firestore document at `users/{userId}/investments/{holdingId}`.
 *
 * @param userId Target user UID.
 * @param holdingId Target holding document ID.
 * @param updates Partial fields to update.
 */
export const updateInvestmentHolding = async (userId: string, holdingId: string, updates: Partial<InvestmentHolding>): Promise<void> => {
    try {
        const ref = doc(db, 'users', userId, 'investments', holdingId);
        const payload: Record<string, unknown> = { ...updates, updatedAt: Timestamp.now() };

        // Handle field deletions for optional holding fields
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
 * @purpose Deletes an investment holding document from Firestore.
 *
 * @primitive InvestmentHolding (Domain: EXP)
 *
 * @sideEffects Deletes document from `users/{userId}/investments/{holdingId}`.
 *
 * @param userId Target user UID.
 * @param holdingId Target holding document ID.
 */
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

/**
 * @purpose Retrieves historical audit logs and capital cash flows for all holdings or filtered by holding ID.
 *
 * @primitive InvestmentLog (Domain: EXP)
 *
 * @sideEffects Pure read query from Firestore.
 *
 * @param userId Target user UID.
 * @param holdingId Optional holding filter.
 * @returns Array of InvestmentLog entries.
 */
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

/**
 * @purpose Atomically records an investment capital event (contribution, dividend, withdrawal, valuation)
 *          with optional transaction fee accounting (Option 1A: financing principal + separate operating fee expense),
 *          strictly validating leaf-account constraints and applying a single aggregated balance increment.
 *
 * @primitive InvestmentLog (Domain: EXP)
 *
 * @invariant 1. Cannot link capital logs to parent group header accounts or credit card liability accounts.
 * @invariant 2. Rejects fee > 0 when no leaf account is linked; rejects fee > amount on dividends and withdrawals.
 * @invariant 3. Executes all Firestore transaction reads strictly before all writes.
 *
 * @sideEffects Queries `accounts` for child-account check and commits atomic Firestore runTransaction
 *              across `investment_logs`, `investments`, `accounts`, and `transactions`.
 *
 * @param userId Target user UID.
 * @param log Investment capital log data.
 * @returns Created log document ID.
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
        // Pre-flight adjacency-list child check when a sourceAccountId is linked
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
            const holdingData = holdingSnap.data() as InvestmentHolding;
            const holdingName = holdingData.name || sanitized.holdingName || 'Holding';

            let accRef;
            let accountType: Account['type'] | undefined;
            let accountName = sanitized.sourceAccountName;

            if (sanitized.sourceAccountId) {
                accRef = doc(db, 'users', userId, 'accounts', sanitized.sourceAccountId);
                const accSnap = await txn.get(accRef);
                if (!accSnap.exists()) {
                    throw new Error('Linked leaf account not found.');
                }
                const accData = accSnap.data() as Account & { isGroupHeader?: boolean; children?: unknown[] };
                if (accData.isGroupHeader || (accData.children && accData.children.length > 0)) {
                    throw new Error(
                        'Double-Entry Invariant Violation: Cannot link investment log to an account group header. Select a leaf account.'
                    );
                }
                if (accData.type === 'credit') {
                    throw new Error(
                        'Credit card liability accounts cannot be linked to investment capital events. Select a bank, wallet, or cash leaf account.'
                    );
                }
                accountType = accData.type;
                accountName = accData.name || accountName;
            }

            // 2. COMPUTE DETERMINISTIC ACCOUNTING PLAN
            const plan = computeInvestmentLogPlan({
                ...sanitized,
                holdingName,
                sourceAccountName: accountName,
                accountType
            });

            // 3. ALL WRITES AFTER READS
            const logColRef = collection(db, 'users', userId, 'investment_logs');
            const newLogDocRef = doc(logColRef);
            txn.set(
                newLogDocRef,
                cleanFirestoreData({
                    ...plan.logPayload,
                    date: Timestamp.fromDate(plan.logPayload.date),
                    createdAt: Timestamp.now()
                })
            );

            if (plan.holdingDelta.mode === 'increment') {
                const holdingUpdates: {
                    updatedAt: Timestamp;
                    totalInvested?: FieldValue;
                    currentValue?: FieldValue;
                } = {
                    updatedAt: Timestamp.now()
                };
                if (plan.holdingDelta.totalInvestedDelta !== 0) {
                    holdingUpdates.totalInvested = increment(plan.holdingDelta.totalInvestedDelta);
                }
                if (plan.holdingDelta.currentValueDelta !== 0) {
                    holdingUpdates.currentValue = increment(plan.holdingDelta.currentValueDelta);
                }
                txn.update(holdingRef, holdingUpdates);
            } else if (plan.holdingDelta.mode === 'set') {
                txn.update(holdingRef, {
                    currentValue: plan.holdingDelta.newCurrentValue ?? 0,
                    updatedAt: Timestamp.now()
                });
            }

            if (accRef) {
                if (plan.accountDelta.netBalanceDelta !== 0) {
                    txn.update(accRef, {
                        balance: increment(plan.accountDelta.netBalanceDelta)
                    });
                }

                for (const plannedTx of plan.ledgerTransactions) {
                    const txDocRef = doc(collection(db, 'users', userId, 'transactions'));
                    txn.set(
                        txDocRef,
                        cleanFirestoreData({
                            ...plannedTx,
                            date: Timestamp.fromDate(plannedTx.date),
                            createdAt: Timestamp.now()
                        })
                    );
                }
            }

            return newLogDocRef.id;
        });
    } catch (err) {
        console.error('Error recording investment log:', err);
        throw err;
    }
};
