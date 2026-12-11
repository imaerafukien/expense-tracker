/**
 * @purpose Pure, deterministic granular split-debt reconciliation planner bridging AddTransactionModal / validators
 *          and atomic Firestore writes in updateTransaction(). Diffs individual split debt_records by ID (with
 *          deterministic legacy fallback), guards settled splits and non-split linkedDebtRecordIds, and computes
 *          exact centavo-rounded signed Contact balance deltas.
 *
 * @primitive SplitDebtReconciliationPlan (Domain: EXP)
 *
 * @invariant 1. Any oldSplitDebtItem with amountSettled > SETTLED_AMOUNT_EPSILON (0.001) can never be deleted,
 *               have its contactId/type/amount (beyond PRINCIPAL_DIFF_EPSILON 0.005) changed, or allow parent
 *               type or funding accountId changes.
 * @invariant 2. Non-split transactions holding linkedDebtRecordIds (itemizedBreakdown receipts or escrow
 *               bill_drawdown) never have their linkedDebtRecordIds wiped on metadata/amount edits and cannot
 *               have categorySplits added on top of existing non-split linked debts.
 * @invariant 3. Contact deltas equal exact round2(newSignedImpact - oldSignedImpact) aggregated per contactId.
 *
 * @sideEffects Pure computation; zero database mutations. Never mutates input arguments.
 *
 * @whyNot Inline reconciliation inside src/firebase/transactions.ts: Firestore runTransaction code cannot be
 *         exhaustively unit-tested without emulator mocks; isolating the planner at a pure seam guarantees
 *         deterministic testability and single-locus maintenance.
 */

import type { CategorySplit, DebtRecord, DebtType } from '../types/accounting';

/**
 * @purpose Minimum settled amount threshold (in PHP) above which a split debt leg is treated as settled and locked.
 */
export const SETTLED_AMOUNT_EPSILON = 0.001;

/**
 * @purpose Centavo tolerance epsilon for comparing principal amounts on settled split debt legs.
 */
export const PRINCIPAL_DIFF_EPSILON = 0.005;

/**
 * @purpose Minimal structural snapshot of an existing transaction needed by the split debt reconciliation planner.
 */
export interface ReconcileOldTransactionLike {
    type: 'income' | 'expense' | 'transfer';
    amount: number;
    account?: string;
    accountId?: string;
    category?: string;
    debtType?: DebtType;
    debtRecordId?: string;
    merchant?: string;
    categorySplits?: CategorySplit[];
    itemizedBreakdown?: Array<{ debtRecordId?: string; isReceivable?: boolean }>;
    escrowEntryType?: 'deposit' | 'bill_drawdown' | 'refund';
    linkedDebtRecordIds?: string[];
}

/**
 * @purpose Structural update payload accepted by the split debt reconciliation planner.
 */
export interface ReconcileTransactionUpdatesLike {
    type?: 'income' | 'expense' | 'transfer';
    amount?: number;
    account?: string;
    accountId?: string;
    category?: string;
    debtType?: DebtType;
    merchant?: string;
    categorySplits?: CategorySplit[];
}

/**
 * @purpose Live Firestore debt_records document snapshot passed into the planner for each ID in oldTx.linkedDebtRecordIds.
 */
export interface ExistingSplitDebtSnapshot {
    id: string;
    debtData: Pick<
        DebtRecord,
        | 'contactId'
        | 'contactName'
        | 'type'
        | 'amount'
        | 'amountSettled'
        | 'remainingAmount'
        | 'status'
        | 'notes'
        | 'accountId'
        | 'accountName'
        | 'isSplitItem'
    >;
}

/**
 * @purpose Input bundle for planSplitDebtReconciliation().
 */
export interface SplitDebtReconciliationInput {
    oldTx: ReconcileOldTransactionLike;
    updates: ReconcileTransactionUpdatesLike;
    oldSplitDebtItems: ExistingSplitDebtSnapshot[];
    isRepayment?: boolean;
    /** Optional canonical contact display names resolved from Firestore contact snapshots (contactId -> name). */
    resolvedContactNames?: Record<string, string>;
    /** Optional canonical leaf account display name resolved from Firestore account snapshot. */
    resolvedAccountName?: string;
}

/**
 * @purpose Operation preserving an existing split debt_records doc in-place (either settled or unchanged unsettled).
 */
export interface SplitDebtPreserveOp {
    debtRecordId: string;
    splitIndex: number;
    isSettled: boolean;
    /** Only populated when split transactionDetails or notes was explicitly changed from the prior split description. */
    notesUpdate?: string;
}

/**
 * @purpose Operation updating an existing unsettled split debt_records doc in-place without churning its document ID.
 */
export interface SplitDebtUpdateInPlaceOp {
    debtRecordId: string;
    splitIndex?: number;
    fields: {
        contactId: string;
        contactName: string;
        type: DebtType;
        amount: number;
        remainingAmount: number;
        status: 'pending';
        accountId?: string;
        accountName?: string;
        /** Included ONLY when split transactionDetails or notes was explicitly changed from oldTx; otherwise omitted to protect /debts edits. */
        notes?: string;
    };
}

/**
 * @purpose Operation creating a brand-new split debt_records doc for an added receivable/payable split line.
 */
export interface SplitDebtCreateOp {
    splitIndex: number;
    fields: {
        contactId: string;
        contactName: string;
        type: DebtType;
        amount: number;
        accountId?: string;
        accountName?: string;
        notes: string;
    };
}

/**
 * @purpose Operation deleting a removed unsettled split debt_records doc.
 */
export interface SplitDebtDeleteOp {
    debtRecordId: string;
    contactId: string;
    type: DebtType;
    amount: number;
}

/**
 * @purpose High-level reconciliation mode telling updateTransaction() how to handle categorySplits & linkedDebtRecordIds.
 */
export type SplitDebtReconciliationMode =
    | 'noop'
    | 'preserve_non_split'
    | 'sync_account_only'
    | 'reconcile_splits';

/**
 * @purpose Deterministic execution plan returned by planSplitDebtReconciliation().
 */
export interface SplitDebtReconciliationPlan {
    mode: SplitDebtReconciliationMode;
    preserve: SplitDebtPreserveOp[];
    updateInPlace: SplitDebtUpdateInPlaceOp[];
    create: SplitDebtCreateOp[];
    delete: SplitDebtDeleteOp[];
    /** Aggregated centavo-rounded net currentBalance increments per contactId (zero entries omitted). */
    contactDeltas: Record<string, number>;
    /** Cloned and normalized categorySplits (with preserved debtRecordIds stamped; created split IDs stamped in Phase 2). */
    reconciledSplits?: CategorySplit[];
    /** Existing debtRecordIds kept (preserve + updateInPlace); Phase 2 appends newly created IDs to form final linkedDebtRecordIds. */
    keptDebtRecordIds: string[];
    /** True when updateTransaction() should write categorySplits: deleteField(). */
    shouldDeleteCategorySplitsField: boolean;
    /** True when updateTransaction() should overwrite linkedDebtRecordIds (with final list or deleteField() if empty). */
    shouldUpdateLinkedDebtIdsField: boolean;
}

/**
 * @purpose Rounds a numeric monetary value to two decimal places (centavo precision).
 */
function round2(n: number): number {
    return Math.round(n * 100) / 100;
}

/**
 * @purpose Returns true iff a CategorySplit line represents a counterparty debt/receivable allocation.
 */
function isDebtSplitLine(split: CategorySplit): boolean {
    return Boolean(split.isReceivable && split.contactId && typeof split.amount === 'number' && split.amount > 0);
}

/**
 * @purpose Returns true iff a DebtRecord has recorded settlement payments exceeding SETTLED_AMOUNT_EPSILON (0.001).
 */
export function isDebtRecordSettled(
    debt: Pick<DebtRecord, 'amountSettled'> | undefined | null
): boolean {
    return (debt?.amountSettled || 0) > SETTLED_AMOUNT_EPSILON;
}

/**
 * @purpose Computes signed Contact.currentBalance impact for a debt obligation.
 *
 * @invariant Positive balance means contact owes user (receivable / A/R); negative means user owes contact (payable / A/P).
 */
export function signedDebtImpact(debtType: DebtType, amount: number): number {
    return debtType === 'payable' ? -amount : amount;
}

/**
 * @purpose Formats a split line's transactionDetails and notes into a unified DebtRecord description string.
 *
 * @primitive SplitDebtDescription (Domain: EXP)
 * @invariant Precedence: "Details — Notes" (U+2014) > "Details" > "Notes" > undefined.
 * @sideEffects Pure computation; zero mutations.
 */
export function formatSplitDebtDescription(
    split: Pick<CategorySplit, 'transactionDetails' | 'notes'>
): string | undefined {
    const details = split.transactionDetails?.trim();
    const notes = split.notes?.trim();
    if (details && notes) {
        return `${details} \u2014 ${notes}`;
    }
    return details || notes || undefined;
}

/**
 * @purpose Resolves the initial DebtRecord.notes string when creating a linked debt from a split line item.
 *
 * @primitive SplitDebtDescription (Domain: EXP)
 * @invariant Falls back to contextual "Split debt/expense: <merchant|category|Receipt>" only when both Details & Notes are blank.
 * @sideEffects Pure computation; zero mutations.
 */
export function resolveSplitDebtNotesForCreate(
    split: Pick<CategorySplit, 'transactionDetails' | 'notes'>,
    context: { debtType: DebtType; merchant?: string; category?: string }
): string {
    const formatted = formatSplitDebtDescription(split);
    if (formatted) {
        return formatted;
    }
    const label = context.merchant?.trim() || context.category?.trim() || 'Receipt';
    return `Split ${context.debtType === 'payable' ? 'debt' : 'expense'}: ${label}`;
}

/**
 * @purpose Builds a sync_account_only reconciliation plan for unsettled linked debts when parent accountId changes.
 */
function buildSyncAccountOnlyPlan(
    oldSplitDebtItems: ExistingSplitDebtSnapshot[],
    accountId: string | undefined,
    accountName: string | undefined
): SplitDebtReconciliationPlan {
    return {
        mode: 'sync_account_only',
        preserve: [],
        updateInPlace: oldSplitDebtItems.map((item) => ({
            debtRecordId: item.id,
            fields: {
                contactId: item.debtData.contactId,
                contactName: item.debtData.contactName,
                type: item.debtData.type,
                amount: item.debtData.amount,
                remainingAmount: item.debtData.amount,
                status: 'pending',
                accountId,
                accountName
            }
        })),
        create: [],
        delete: [],
        contactDeltas: {},
        keptDebtRecordIds: oldSplitDebtItems.map((item) => item.id),
        shouldDeleteCategorySplitsField: false,
        shouldUpdateLinkedDebtIdsField: false
    };
}

/**
 * @purpose Pure deterministic planner translating an existing transaction, its live Firestore oldSplitDebtItems,
 *          and incoming updates into exact per-debt preserve / update_in_place / create / delete operations
 *          and aggregated contactDeltas, throwing domain errors before any Firestore write runs if a settled
 *          invariant is violated.
 *
 * @primitive SplitDebtReconciliationPlan (Domain: EXP)
 * @invariant 1. Settled split legs (amountSettled > 0.001) cannot be deleted, reassigned, direction-flipped,
 *               amount-modified (> 0.005), or have parent type/accountId changed.
 * @invariant 2. Non-split linkedDebtRecordIds (itemizedBreakdown or escrow bill_drawdown) are preserved untouched.
 * @invariant 3. Contact balance deltas are centavo-rounded net differences aggregated per contactId.
 * @sideEffects Pure computation; zero mutations.
 */
export function planSplitDebtReconciliation(
    input: SplitDebtReconciliationInput
): SplitDebtReconciliationPlan {
    const contactDeltaMap = new Map<string, number>();
    const addContactDelta = (contactId: string | undefined, delta: number): void => {
        if (!contactId || delta === 0) return;
        contactDeltaMap.set(contactId, round2((contactDeltaMap.get(contactId) || 0) + delta));
    };
    const finalizeContactDeltas = (): Record<string, number> => {
        const out: Record<string, number> = {};
        for (const [cid, delta] of contactDeltaMap.entries()) {
            const rounded = round2(delta);
            if (rounded !== 0) {
                out[cid] = rounded;
            }
        }
        return out;
    };

    // Step 1: Repayment Bypass
    if (input.isRepayment === true) {
        return {
            mode: 'noop',
            preserve: [],
            updateInPlace: [],
            create: [],
            delete: [],
            contactDeltas: {},
            keptDebtRecordIds: [],
            shouldDeleteCategorySplitsField: false,
            shouldUpdateLinkedDebtIdsField: false
        };
    }

    // Step 2: Classify Transaction Shape & Change Flags
    const { oldTx, updates, oldSplitDebtItems, resolvedContactNames, resolvedAccountName } = input;
    const hasCategorySplitsKey = 'categorySplits' in updates;
    const oldHasCategorySplits = Boolean(oldTx.categorySplits && oldTx.categorySplits.length > 0);
    const incomingSplitsRaw = hasCategorySplitsKey ? updates.categorySplits : undefined;
    const incomingHasCategorySplits = Boolean(incomingSplitsRaw && incomingSplitsRaw.length > 0);

    const typeChanged = updates.type !== undefined && updates.type !== oldTx.type;
    const accountIdChanged = updates.accountId !== undefined && updates.accountId !== oldTx.accountId;

    const newAccountId = updates.accountId !== undefined ? updates.accountId : oldTx.accountId;
    const newAccountName = resolvedAccountName || updates.account || oldTx.account;

    const settledOldItems = oldSplitDebtItems.filter((item) => isDebtRecordSettled(item.debtData));
    const hasSettledSplitDebt = settledOldItems.length > 0;
    const firstSettledContact = settledOldItems[0]?.debtData.contactName || 'contact';

    // Step 3: Parent type & accountId Settlement Locks (Decision 2A — ALWAYS runs before any mode branching)
    if (hasSettledSplitDebt && typeChanged) {
        throw new Error(
            `Cannot change transaction type while linked split debt for ${firstSettledContact} has recorded settlement payments.`
        );
    }
    if (hasSettledSplitDebt && accountIdChanged) {
        throw new Error(
            `Cannot change funding account while linked split debt for ${firstSettledContact} has recorded settlement payments.`
        );
    }

    // Step 4: Non-Split linkedDebtRecordIds Protection (itemizedBreakdown & Escrow bill_drawdown — Decision 4A)
    const hasNonSplitDebtSource = Boolean(
        (oldTx.itemizedBreakdown && oldTx.itemizedBreakdown.length > 0) ||
        oldTx.escrowEntryType
    );
    const hasOldLinkedDebts = (oldTx.linkedDebtRecordIds?.length ?? 0) > 0 || oldSplitDebtItems.length > 0;

    if (!oldHasCategorySplits && incomingHasCategorySplits && hasOldLinkedDebts) {
        if (oldTx.escrowEntryType) {
            throw new Error(
                'Cannot add category splits to a subscription escrow transaction with linked shortfall debt records.'
            );
        }
        throw new Error(
            'Cannot add category splits to an itemized receipt transaction that already has linked debt records.'
        );
    }

    if (!oldHasCategorySplits && !incomingHasCategorySplits) {
        if (typeChanged && hasOldLinkedDebts) {
            throw new Error(
                'Cannot change transaction type on a transaction with linked receipt or escrow debt records.'
            );
        }
        if (hasOldLinkedDebts && (hasNonSplitDebtSource || !typeChanged)) {
            if (!oldTx.escrowEntryType && accountIdChanged && oldSplitDebtItems.length > 0) {
                return buildSyncAccountOnlyPlan(oldSplitDebtItems, newAccountId, newAccountName);
            }
            return {
                mode: 'preserve_non_split',
                preserve: [],
                updateInPlace: [],
                create: [],
                delete: [],
                contactDeltas: {},
                keptDebtRecordIds: oldSplitDebtItems.map((item) => item.id),
                shouldDeleteCategorySplitsField: false,
                shouldUpdateLinkedDebtIdsField: false
            };
        }
    }

    // Step 5: Partial Updates Not Touching categorySplits or type
    if (!hasCategorySplitsKey && !typeChanged) {
        if (!oldTx.escrowEntryType && accountIdChanged && oldSplitDebtItems.length > 0) {
            return buildSyncAccountOnlyPlan(oldSplitDebtItems, newAccountId, newAccountName);
        }
        return {
            mode: 'noop',
            preserve: [],
            updateInPlace: [],
            create: [],
            delete: [],
            contactDeltas: {},
            keptDebtRecordIds: oldSplitDebtItems.map((item) => item.id),
            shouldDeleteCategorySplitsField: false,
            shouldUpdateLinkedDebtIdsField: false
        };
    }

    // Step 6: Full Granular Split Reconciliation (mode = 'reconcile_splits')
    const reconciledSplits: CategorySplit[] = incomingHasCategorySplits
        ? incomingSplitsRaw!.map((s) => ({ ...s }))
        : [];

    const oldById = new Map<string, ExistingSplitDebtSnapshot>();
    for (const item of oldSplitDebtItems) {
        oldById.set(item.id, item);
    }
    const unmatchedOldIds = new Set<string>(oldSplitDebtItems.map((item) => item.id));

    const resolveSplitDebtType = (split: CategorySplit): DebtType =>
        split.debtType || updates.debtType || oldTx.debtType || 'receivable';

    const oldSplitDescriptionByDebtId = new Map<string, string | undefined>();
    const claimedOldIdsForDesc = new Set<string>();
    const legacyOldSplits: CategorySplit[] = [];
    for (const oldSplit of oldTx.categorySplits || []) {
        if (oldSplit.debtRecordId) {
            oldSplitDescriptionByDebtId.set(oldSplit.debtRecordId, formatSplitDebtDescription(oldSplit));
            claimedOldIdsForDesc.add(oldSplit.debtRecordId);
        } else if (isDebtSplitLine(oldSplit)) {
            legacyOldSplits.push(oldSplit);
        }
    }

    if (legacyOldSplits.length > 0) {
        const orderedOldItems = [
            ...oldSplitDebtItems.filter((item) => !claimedOldIdsForDesc.has(item.id) && isDebtRecordSettled(item.debtData)),
            ...oldSplitDebtItems.filter((item) => !claimedOldIdsForDesc.has(item.id) && !isDebtRecordSettled(item.debtData))
        ];
        const remainingLegacySplits: CategorySplit[] = [];

        // Pass 2a description mapping for legacy splits lacking debtRecordId
        for (const oldSplit of legacyOldSplits) {
            const oldSplitType = oldSplit.debtType || oldTx.debtType || 'receivable';
            const candidate = orderedOldItems.find(
                (item) =>
                    !claimedOldIdsForDesc.has(item.id) &&
                    item.debtData.contactId === oldSplit.contactId &&
                    item.debtData.type === oldSplitType &&
                    Math.abs(oldSplit.amount - item.debtData.amount) <= PRINCIPAL_DIFF_EPSILON
            );
            if (candidate) {
                claimedOldIdsForDesc.add(candidate.id);
                oldSplitDescriptionByDebtId.set(candidate.id, formatSplitDebtDescription(oldSplit));
            } else {
                remainingLegacySplits.push(oldSplit);
            }
        }

        // Pass 2b relaxed fallback for remaining legacy splits without debtRecordId
        for (const oldSplit of remainingLegacySplits) {
            const oldSplitType = oldSplit.debtType || oldTx.debtType || 'receivable';
            const candidate = oldSplitDebtItems.find(
                (item) =>
                    !claimedOldIdsForDesc.has(item.id) &&
                    item.debtData.contactId === oldSplit.contactId &&
                    item.debtData.type === oldSplitType
            );
            if (candidate) {
                claimedOldIdsForDesc.add(candidate.id);
                oldSplitDescriptionByDebtId.set(candidate.id, formatSplitDebtDescription(oldSplit));
            }
        }
    }

    const debtSplitIndices: number[] = [];
    for (let i = 0; i < reconciledSplits.length; i++) {
        if (isDebtSplitLine(reconciledSplits[i])) {
            debtSplitIndices.push(i);
        }
    }

    const matchedOldIdBySplitIndex = new Map<number, string>();
    const hadForeignDebtId = new Set<number>();

    // Pass 1 — Strict debtRecordId Matching
    for (const i of debtSplitIndices) {
        const split = reconciledSplits[i];
        if (split.debtRecordId) {
            if (oldById.has(split.debtRecordId)) {
                if (!unmatchedOldIds.has(split.debtRecordId)) {
                    throw new Error(
                        `Duplicate split debt reference (${split.debtRecordId}) detected in transaction splits.`
                    );
                }
                unmatchedOldIds.delete(split.debtRecordId);
                matchedOldIdBySplitIndex.set(i, split.debtRecordId);
            } else {
                split.debtRecordId = undefined;
                hadForeignDebtId.add(i);
            }
        }
    }

    // Pass 2a — Legacy Fallback Exact Match (contactId + debtType + amount within tolerance; settled prioritized first)
    for (const i of debtSplitIndices) {
        if (matchedOldIdBySplitIndex.has(i) || hadForeignDebtId.has(i)) continue;
        const split = reconciledSplits[i];
        const sType = resolveSplitDebtType(split);
        const orderedCandidates = [
            ...oldSplitDebtItems.filter((item) => unmatchedOldIds.has(item.id) && isDebtRecordSettled(item.debtData)),
            ...oldSplitDebtItems.filter((item) => unmatchedOldIds.has(item.id) && !isDebtRecordSettled(item.debtData))
        ];
        const candidate = orderedCandidates.find(
            (item) =>
                item.debtData.contactId === split.contactId &&
                item.debtData.type === sType &&
                Math.abs(split.amount - item.debtData.amount) <= PRINCIPAL_DIFF_EPSILON
        );
        if (candidate) {
            unmatchedOldIds.delete(candidate.id);
            matchedOldIdBySplitIndex.set(i, candidate.id);
        }
    }

    // Pass 2b — Legacy Fallback Relaxed Match (unsettled-only: contactId + debtType when amount changed)
    for (const i of debtSplitIndices) {
        if (matchedOldIdBySplitIndex.has(i) || hadForeignDebtId.has(i)) continue;
        const split = reconciledSplits[i];
        const sType = resolveSplitDebtType(split);
        const candidate = oldSplitDebtItems.find(
            (item) =>
                unmatchedOldIds.has(item.id) &&
                !isDebtRecordSettled(item.debtData) &&
                item.debtData.contactId === split.contactId &&
                item.debtData.type === sType
        );
        if (candidate) {
            unmatchedOldIds.delete(candidate.id);
            matchedOldIdBySplitIndex.set(i, candidate.id);
        }
    }

    // Step 7: Evaluate Remaining unmatchedOldIds (Deleted / Missing Split Debts)
    const deleteOps: SplitDebtDeleteOp[] = [];
    for (const oldItem of oldSplitDebtItems) {
        if (!unmatchedOldIds.has(oldItem.id)) continue;
        if (isDebtRecordSettled(oldItem.debtData)) {
            throw new Error(
                `Cannot remove or modify settled split debt for ${oldItem.debtData.contactName || 'contact'}: linked debt already has recorded settlement payments.`
            );
        }
        deleteOps.push({
            debtRecordId: oldItem.id,
            contactId: oldItem.debtData.contactId,
            type: oldItem.debtData.type,
            amount: oldItem.debtData.amount
        });
        addContactDelta(
            oldItem.debtData.contactId,
            -signedDebtImpact(oldItem.debtData.type, oldItem.debtData.amount)
        );
    }

    // Step 8: Evaluate All Incoming Debt Splits (preserve vs update_in_place vs create)
    const preserveOps: SplitDebtPreserveOp[] = [];
    const updateInPlaceOps: SplitDebtUpdateInPlaceOp[] = [];
    const createOps: SplitDebtCreateOp[] = [];
    const keptDebtRecordIds: string[] = [];

    for (const i of debtSplitIndices) {
        const split = reconciledSplits[i];
        const sType = resolveSplitDebtType(split);
        const matchedOldId = matchedOldIdBySplitIndex.get(i);

        if (matchedOldId !== undefined) {
            const oldItem = oldById.get(matchedOldId)!;
            const old = oldItem.debtData;
            const incomingDesc = formatSplitDebtDescription(split);
            const oldDesc = oldSplitDescriptionByDebtId.get(oldItem.id) || '';
            const notesChanged = Boolean(incomingDesc && incomingDesc !== oldDesc && incomingDesc !== old.notes);

            if (isDebtRecordSettled(old)) {
                // Sub-case 8A-1: Matched SETTLED leg
                if (split.contactId !== old.contactId) {
                    throw new Error(
                        `Cannot change contact on settled split debt for ${old.contactName || 'contact'}: linked debt already has recorded settlement payments.`
                    );
                }
                if (sType !== old.type) {
                    throw new Error(
                        `Cannot change debt direction on settled split debt for ${old.contactName || 'contact'}: linked debt already has recorded settlement payments.`
                    );
                }
                if (Math.abs(split.amount - old.amount) > PRINCIPAL_DIFF_EPSILON) {
                    throw new Error(
                        `Cannot change amount on settled split debt for ${old.contactName || 'contact'}: linked debt already has recorded settlement payments.`
                    );
                }

                split.debtRecordId = oldItem.id;
                split.debtType = old.type;
                split.contactName = old.contactName || split.contactName || 'Contact';

                keptDebtRecordIds.push(oldItem.id);
                preserveOps.push({
                    debtRecordId: oldItem.id,
                    splitIndex: i,
                    isSettled: true,
                    ...(notesChanged ? { notesUpdate: incomingDesc } : {})
                });
            } else {
                // Sub-case 8A-2: Matched UNSETTLED leg
                const targetContactId = split.contactId!;
                const targetContactName =
                    resolvedContactNames?.[targetContactId] || split.contactName || old.contactName || 'Contact';
                const targetAmount = round2(split.amount);
                const targetType = sType;

                split.debtRecordId = oldItem.id;
                split.debtType = targetType;
                split.contactName = targetContactName;

                keptDebtRecordIds.push(oldItem.id);

                const amountChanged = Math.abs(targetAmount - old.amount) > PRINCIPAL_DIFF_EPSILON;
                const contactChanged = targetContactId !== old.contactId;
                const splitTypeChanged = targetType !== old.type;
                const contactNameChanged = targetContactName !== old.contactName;
                const debtAccountChanged =
                    (newAccountId || '') !== (old.accountId || '') ||
                    (newAccountName !== undefined && newAccountName !== old.accountName);

                if (
                    !amountChanged &&
                    !contactChanged &&
                    !splitTypeChanged &&
                    !contactNameChanged &&
                    !debtAccountChanged &&
                    !notesChanged
                ) {
                    preserveOps.push({
                        debtRecordId: oldItem.id,
                        splitIndex: i,
                        isSettled: false
                    });
                } else {
                    updateInPlaceOps.push({
                        debtRecordId: oldItem.id,
                        splitIndex: i,
                        fields: {
                            contactId: targetContactId,
                            contactName: targetContactName,
                            type: targetType,
                            amount: targetAmount,
                            remainingAmount: targetAmount,
                            status: 'pending',
                            accountId: newAccountId,
                            accountName: newAccountName,
                            ...(notesChanged ? { notes: incomingDesc } : {})
                        }
                    });

                    const oldImpact = signedDebtImpact(old.type, old.amount);
                    const newImpact = signedDebtImpact(targetType, targetAmount);
                    if (contactChanged) {
                        addContactDelta(old.contactId, -oldImpact);
                        addContactDelta(targetContactId, newImpact);
                    } else {
                        addContactDelta(targetContactId, newImpact - oldImpact);
                    }
                }
            }
        } else {
            // Case 8B: Unmatched Incoming Debt Split (Brand-New Split Debt)
            const targetContactId = split.contactId!;
            const targetContactName =
                resolvedContactNames?.[targetContactId] || split.contactName || 'Contact';
            const targetAmount = round2(split.amount);
            const targetType = sType;
            const defaultNotes = resolveSplitDebtNotesForCreate(split, {
                debtType: targetType,
                merchant: updates.merchant ?? oldTx.merchant,
                category: updates.category ?? oldTx.category
            });

            split.debtType = targetType;
            split.contactName = targetContactName;

            createOps.push({
                splitIndex: i,
                fields: {
                    contactId: targetContactId,
                    contactName: targetContactName,
                    type: targetType,
                    amount: targetAmount,
                    accountId: newAccountId,
                    accountName: newAccountName,
                    notes: defaultNotes
                }
            });

            addContactDelta(targetContactId, signedDebtImpact(targetType, targetAmount));
        }
    }

    // Step 9: Return Plan
    const shouldDeleteCategorySplitsField = reconciledSplits.length === 0;
    const shouldUpdateLinkedDebtIdsField = true;

    return {
        mode: 'reconcile_splits',
        preserve: preserveOps,
        updateInPlace: updateInPlaceOps,
        create: createOps,
        delete: deleteOps,
        contactDeltas: finalizeContactDeltas(),
        reconciledSplits: reconciledSplits.length > 0 ? reconciledSplits : undefined,
        keptDebtRecordIds,
        shouldDeleteCategorySplitsField,
        shouldUpdateLinkedDebtIdsField
    };
}
