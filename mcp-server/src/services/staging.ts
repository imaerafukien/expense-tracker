import { Timestamp } from 'firebase-admin/firestore';
import type { z } from 'zod';
import { adminDb } from '../firebase.js';
import type { AccountDoc } from '../tools/accounts.js';
import { resolveAccountFromList } from '../tools/accounts.js';
import {
    handleAddTransaction,
    handleRecordDebt,
    handleUpdateTransaction,
    handleDeleteTransaction,
    handleRecordDebtPayment,
    AddTransactionSchema,
    RecordDebtSchema,
    UpdateTransactionSchema,
    DeleteTransactionSchema,
    RecordDebtPaymentSchema
} from '../tools/index.js';

type AddTransactionInput = z.infer<typeof AddTransactionSchema>;
type RecordDebtInput = z.infer<typeof RecordDebtSchema>;
type UpdateTransactionInput = z.infer<typeof UpdateTransactionSchema>;
type DeleteTransactionInput = z.infer<typeof DeleteTransactionSchema>;
type RecordDebtPaymentInput = z.infer<typeof RecordDebtPaymentSchema>;

export type StagedActionType = 'add_transaction' | 'record_debt' | 'update_transaction' | 'delete_transaction' | 'record_debt_payment' | string;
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
let updateTransactionExecutor = handleUpdateTransaction;
let deleteTransactionExecutor = handleDeleteTransaction;
let recordDebtPaymentExecutor = handleRecordDebtPayment;

export function setExecutorsForTesting(executors: {
    addTransaction?: typeof handleAddTransaction;
    recordDebt?: typeof handleRecordDebt;
    updateTransaction?: typeof handleUpdateTransaction;
    deleteTransaction?: typeof handleDeleteTransaction;
    recordDebtPayment?: typeof handleRecordDebtPayment;
}): void {
    if (executors.addTransaction) addTransactionExecutor = executors.addTransaction;
    if (executors.recordDebt) recordDebtExecutor = executors.recordDebt;
    if (executors.updateTransaction) updateTransactionExecutor = executors.updateTransaction;
    if (executors.deleteTransaction) deleteTransactionExecutor = executors.deleteTransaction;
    if (executors.recordDebtPayment) recordDebtPaymentExecutor = executors.recordDebtPayment;
}

export function resetExecutorsForTesting(): void {
    addTransactionExecutor = handleAddTransaction;
    recordDebtExecutor = handleRecordDebt;
    updateTransactionExecutor = handleUpdateTransaction;
    deleteTransactionExecutor = handleDeleteTransaction;
    recordDebtPaymentExecutor = handleRecordDebtPayment;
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
    if (actionType === 'update_transaction') {
        return `Update transaction ${payload.transactionId} (${payload.category || payload.amount || 'details'})`;
    }
    if (actionType === 'delete_transaction') {
        return `Delete transaction ${payload.transactionId} and restore balance`;
    }
    if (actionType === 'record_debt_payment') {
        return `Record payment of ₱${payload.amount} for debt ${payload.debtId}`;
    }
    return `Action: ${actionType}`;
}

/** Action types that clients may stage directly via the REST staging endpoint. */
export const CLIENT_STAGEABLE_ACTION_TYPES = ['add_transaction'] as const;

/**
 * Validates a client-submitted staged action before persisting it.
 * Returns a normalized payload on success, or a human-readable error.
 */
export function validateClientStagedAction(
    actionType: unknown,
    payload: unknown,
    enrichedAccounts: AccountDoc[]
): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } {
    // 1. actionType must be a string in CLIENT_STAGEABLE_ACTION_TYPES
    if (typeof actionType !== 'string' || !CLIENT_STAGEABLE_ACTION_TYPES.includes(actionType as (typeof CLIENT_STAGEABLE_ACTION_TYPES)[number])) {
        return { ok: false, error: `Action type '${String(actionType)}' cannot be staged from the client.` };
    }

    // 2. payload must be a non-null plain object
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { ok: false, error: 'Payload must be a non-null object.' };
    }

    // 3. Validate with AddTransactionSchema
    const parseResult = AddTransactionSchema.safeParse(payload);
    if (!parseResult.success) {
        const errorMsg = parseResult.error.issues
            .map(i => `${i.path.join('.')}: ${i.message}`)
            .join('; ');
        return { ok: false, error: errorMsg };
    }
    const data = parseResult.data;

    // 4. Require non-empty trimmed strings for account & category, and a finite amount > 0
    if (typeof data.amount !== 'number' || !Number.isFinite(data.amount) || data.amount <= 0) {
        return { ok: false, error: 'Amount must be a finite number greater than 0.' };
    }

    const trimmedCategory = typeof data.category === 'string' ? data.category.trim() : '';
    if (!trimmedCategory) {
        return { ok: false, error: 'Category is required and must not be empty.' };
    }

    const trimmedAccount = typeof data.account === 'string' ? data.account.trim() : '';
    if (!trimmedAccount) {
        return { ok: false, error: 'Account is required and must not be empty.' };
    }

    // 5. Resolve account against leaf accounts in enrichedAccounts
    const resolved = resolveAccountFromList(enrichedAccounts, trimmedAccount);
    if ('error' in resolved && resolved.error) {
        return { ok: false, error: resolved.error };
    }
    if (!('account' in resolved) || !resolved.account) {
        return { ok: false, error: `Account '${trimmedAccount}' could not be resolved.` };
    }

    const canonicalAccountName = resolved.account.fullName || resolved.account.name || trimmedAccount;
    const normalizedPayload: Record<string, unknown> = {
        ...data,
        account: canonicalAccountName,
        category: trimmedCategory
    };
    if (resolved.account.id) {
        normalizedPayload.accountId = resolved.account.id;
    }

    return { ok: true, payload: normalizedPayload };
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
        } else if (action.actionType === 'update_transaction') {
            const input: UpdateTransactionInput = {
                ...(action.payload as unknown as UpdateTransactionInput),
                confirmed: true
            };
            executionResult = await updateTransactionExecutor(userId, input);
        } else if (action.actionType === 'delete_transaction') {
            const input: DeleteTransactionInput = {
                ...(action.payload as unknown as DeleteTransactionInput),
                confirmed: true
            };
            executionResult = await deleteTransactionExecutor(userId, input);
        } else if (action.actionType === 'record_debt_payment') {
            const input: RecordDebtPaymentInput = {
                ...(action.payload as unknown as RecordDebtPaymentInput),
                confirmed: true
            };
            executionResult = await recordDebtPaymentExecutor(userId, input);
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
    const targetTxId = args?.transactionId ? String(args.transactionId) : undefined;
    const targetDebtId = args?.debtId ? String(args.debtId) : undefined;
    const nowTs = Timestamp.now();
    const batch = firestoreDb.batch();

    for (const doc of snap.docs) {
        const data = doc.data() as StagedAction;
        const stagedAmount = data.payload?.amount ? Number(data.payload.amount) : undefined;
        const stagedTxId = data.payload?.transactionId ? String(data.payload.transactionId) : undefined;
        const stagedDebtId = data.payload?.debtId ? String(data.payload.debtId) : undefined;

        if (targetTxId && stagedTxId && targetTxId !== stagedTxId) {
            continue;
        }

        if (targetDebtId && stagedDebtId && targetDebtId !== stagedDebtId) {
            continue;
        }

        // If targetAmount is specified, match within 0.01 centavos; otherwise match any pending of that actionType
        if (targetAmount !== undefined && stagedAmount !== undefined && Math.abs(stagedAmount - targetAmount) >= 0.01) {
            continue;
        }

        batch.update(doc.ref, {
            status: 'confirmed',
            updatedAt: nowTs
        });
        resolvedIds.push(doc.id);
    }

    if (resolvedIds.length > 0) {
        await batch.commit();
    }

    return resolvedIds;
}
