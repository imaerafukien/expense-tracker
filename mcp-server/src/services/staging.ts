import { Timestamp } from 'firebase-admin/firestore';
import type { z } from 'zod';
import { adminDb } from '../firebase.js';
import {
    handleAddTransaction,
    handleRecordDebt,
    AddTransactionSchema,
    RecordDebtSchema
} from '../tools/index.js';

type AddTransactionInput = z.infer<typeof AddTransactionSchema>;
type RecordDebtInput = z.infer<typeof RecordDebtSchema>;

export type StagedActionType = 'add_transaction' | 'record_debt' | string;
export type StagedActionStatus = 'pending' | 'confirmed' | 'cancelled' | 'expired';

export interface StagedAction {
    id: string;
    userId: string;
    actionType: StagedActionType;
    payload: Record<string, unknown>;
    description: string;
    status: StagedActionStatus;
    expiresAt: Timestamp;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

// Module-level DB reference supporting dependency injection in tests
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let firestoreDb: any = adminDb;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function setFirestoreDbForTesting(customDb: any): void {
    firestoreDb = customDb;
}

// Handlers for execution (injectable for unit testing)
let addTransactionExecutor = handleAddTransaction;
let recordDebtExecutor = handleRecordDebt;

export function setExecutorsForTesting(executors: {
    addTransaction?: typeof handleAddTransaction;
    recordDebt?: typeof handleRecordDebt;
}): void {
    if (executors.addTransaction) addTransactionExecutor = executors.addTransaction;
    if (executors.recordDebt) recordDebtExecutor = executors.recordDebt;
}

export function resetExecutorsForTesting(): void {
    addTransactionExecutor = handleAddTransaction;
    recordDebtExecutor = handleRecordDebt;
}

export function resetFirestoreDbForTesting(): void {
    firestoreDb = adminDb;
    resetExecutorsForTesting();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getTimestampMillis(ts: any): number {
    if (!ts) return 0;
    if (typeof ts.toMillis === 'function') {
        return ts.toMillis();
    }
    if (ts instanceof Date) {
        return ts.getTime();
    }
    if (typeof ts === 'number') {
        return ts;
    }
    if (typeof ts._seconds === 'number') {
        return ts._seconds * 1000 + Math.floor((ts._nanoseconds || 0) / 1000000);
    }
    return 0;
}

/**
 * Formats a clean human-readable summary of the staged financial action.
 */
export function formatDefaultDescription(actionType: string, payload: Record<string, unknown>): string {
    if (actionType === 'add_transaction') {
        const type = (payload.type as string) || 'transaction';
        const amount = Number(payload.amount || 0).toLocaleString();
        const target = (payload.category as string) || (payload.merchant as string) || 'item';
        return `Record ${type} of ₱${amount} for ${target}`;
    }
    if (actionType === 'record_debt') {
        const type = (payload.type as string) || 'debt';
        const amount = Number(payload.amount || 0).toLocaleString();
        const target = (payload.contactName as string) || 'contact';
        return `Record ${type} debt of ₱${amount} for ${target}`;
    }
    return `Action: ${actionType}`;
}

/**
 * Stages a sensitive or high-value action in Firestore with a 5-minute TTL.
 */
export async function stageAction(
    userId: string,
    actionType: StagedActionType,
    payload: Record<string, unknown>,
    description?: string
): Promise<StagedAction> {
    const colRef = firestoreDb.collection('users').doc(userId).collection('staged_actions');
    const actionId = `action_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const docRef = colRef.doc(actionId);

    const nowMillis = Date.now();
    const expiresAt = Timestamp.fromMillis(nowMillis + 5 * 60 * 1000); // 5 minutes TTL
    const finalDescription = description || formatDefaultDescription(actionType, payload);

    const stagedAction: StagedAction = {
        id: actionId,
        userId,
        actionType,
        payload,
        description: finalDescription,
        status: 'pending',
        expiresAt,
        createdAt: Timestamp.fromMillis(nowMillis),
        updatedAt: Timestamp.fromMillis(nowMillis)
    };

    await docRef.set(stagedAction);
    return stagedAction;
}

/**
 * Retrieves a staged action by ID, automatically flagging it as expired if past its TTL.
 */
export async function getStagedAction(userId: string, actionId: string): Promise<StagedAction | null> {
    const docRef = firestoreDb.collection('users').doc(userId).collection('staged_actions').doc(actionId);
    const snap = await docRef.get();
    if (!snap.exists) {
        return null;
    }

    const data = snap.data() as StagedAction;
    const now = Date.now();
    const expMillis = getTimestampMillis(data.expiresAt);

    if (now > expMillis && data.status === 'pending') {
        const nowTs = Timestamp.now();
        await docRef.update({
            status: 'expired',
            updatedAt: nowTs
        });
        return {
            ...data,
            status: 'expired',
            updatedAt: nowTs
        };
    }

    return data;
}

/**
 * Confirms and executes a pending staged action within its active TTL.
 */
export async function confirmStagedAction(
    userId: string,
    actionId: string
): Promise<{ success: boolean; result?: unknown; error?: string }> {
    const docRef = firestoreDb.collection('users').doc(userId).collection('staged_actions').doc(actionId);
    const snap = await docRef.get();
    if (!snap.exists) {
        return { success: false, error: 'Staged action not found.' };
    }

    const action = snap.data() as StagedAction;
    if (action.userId !== userId) {
        return { success: false, error: 'Unauthorized to confirm this action.' };
    }

    const expMillis = getTimestampMillis(action.expiresAt);
    if (Date.now() > expMillis) {
        await docRef.update({
            status: 'expired',
            updatedAt: Timestamp.now()
        });
        return { success: false, error: 'Staged action has expired (5-minute TTL exceeded).' };
    }

    if (action.status !== 'pending') {
        return { success: false, error: `Action cannot be confirmed because status is '${action.status}'.` };
    }

    try {
        let executionResult: unknown;
        if (action.actionType === 'add_transaction') {
            const input: AddTransactionInput = {
                ...(action.payload as unknown as AddTransactionInput),
                confirmed: true
            };
            executionResult = await addTransactionExecutor(userId, input);
        } else if (action.actionType === 'record_debt') {
            const input: RecordDebtInput = {
                ...(action.payload as unknown as RecordDebtInput),
                confirmed: true
            };
            executionResult = await recordDebtExecutor(userId, input);
        } else {
            return { success: false, error: `Unsupported staged action type '${action.actionType}'.` };
        }

        await docRef.update({
            status: 'confirmed',
            updatedAt: Timestamp.now()
        });

        return { success: true, result: executionResult };
    } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        return { success: false, error: errorMsg };
    }
}

/**
 * Cancels a pending staged action.
 */
export async function cancelStagedAction(
    userId: string,
    actionId: string
): Promise<{ success: boolean; message: string }> {
    const docRef = firestoreDb.collection('users').doc(userId).collection('staged_actions').doc(actionId);
    const snap = await docRef.get();
    if (!snap.exists) {
        return { success: false, message: 'Staged action not found.' };
    }

    const action = snap.data() as StagedAction;
    if (action.userId !== userId) {
        return { success: false, message: 'Unauthorized to cancel this action.' };
    }

    if (action.status !== 'pending') {
        return { success: false, message: `Action cannot be cancelled because status is '${action.status}'.` };
    }

    await docRef.update({
        status: 'cancelled',
        updatedAt: Timestamp.now()
    });

    return { success: true, message: 'Action cancelled.' };
}

/**
 * Retrieves all currently active pending actions for the user, expiring outdated ones.
 */
export async function getPendingStagedActions(userId: string): Promise<StagedAction[]> {
    const colRef = firestoreDb.collection('users').doc(userId).collection('staged_actions');
    const snap = await colRef.where('status', '==', 'pending').get();

    const pendingActions: StagedAction[] = [];
    const now = Date.now();

    for (const doc of snap.docs) {
        const action = doc.data() as StagedAction;
        const expMillis = getTimestampMillis(action.expiresAt);
        if (now > expMillis) {
            doc.ref.update({
                status: 'expired',
                updatedAt: Timestamp.now()
            }).catch((err: unknown) => console.warn(`Failed to mark action ${doc.id} as expired:`, err));
        } else {
            pendingActions.push(action);
        }
    }

    pendingActions.sort((a, b) => {
        const aTime = getTimestampMillis(a.createdAt);
        const bTime = getTimestampMillis(b.createdAt);
        return bTime - aTime;
    });

    return pendingActions;
}

/**
 * Automatically marks pending staged actions as confirmed when the action is executed
 * directly via chat confirmation (e.g. user replies "yes, approve it" instead of clicking UI card),
 * preventing dual-confirmation race conditions.
 */
export async function resolvePendingStagedActionsForTool(
    userId: string,
    actionType: string,
    args?: Record<string, unknown>
): Promise<string[]> {
    const colRef = firestoreDb.collection('users').doc(userId).collection('staged_actions');
    const snap = await colRef
        .where('status', '==', 'pending')
        .where('actionType', '==', actionType)
        .get();

    if (snap.empty) {
        return [];
    }

    const resolvedIds: string[] = [];
    const targetAmount = args?.amount ? Number(args.amount) : undefined;
    const nowTs = Timestamp.now();
    const batch = firestoreDb.batch();

    for (const doc of snap.docs) {
        const data = doc.data() as StagedAction;
        const stagedAmount = data.payload?.amount ? Number(data.payload.amount) : undefined;

        // If targetAmount is specified, match within 0.01 centavos; otherwise match any pending of that actionType
        if (targetAmount === undefined || stagedAmount === undefined || Math.abs(stagedAmount - targetAmount) < 0.01) {
            batch.update(doc.ref, {
                status: 'confirmed',
                updatedAt: nowTs
            });
            resolvedIds.push(doc.id);
        }
    }

    if (resolvedIds.length > 0) {
        await batch.commit();
    }

    return resolvedIds;
}
