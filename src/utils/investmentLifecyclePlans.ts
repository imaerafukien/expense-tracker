/**
 * @purpose Atomic Investment Event Lifecycle Planners & Home Guardrail Engine.
 *          Produces deterministic create, edit, and delete mutation plans across investment_logs,
 *          investments holdings, leaf accounts, and paired Home ledger transactions, plus holding delete
 *          guards and structural Home transaction update guards.
 *
 * @primitive InvestmentLogCreatePlan (Domain: EXP)
 *
 * @invariant 1. Holding totalInvested and currentValue change strictly by principal amount (never inflated by fee).
 * @invariant 2. Edit and delete planners conserve zero float/balance drift across account swaps, fee toggles, and stale-tab states.
 * @invariant 3. Valuation updates reverse holding.currentValue only when strictly latest and un-drifted.
 *
 * @sideEffects Pure planning calculations and structural assertion guards; zero Firestore or DOM side effects.
 *
 * @whyNot Splitting create/edit/delete into separate files: Keeping private conservation helpers
 *         (computeHoldingEffect, buildPlannedTransactions, computeNetHoldingUpdateForEdit) encapsulated
 *         alongside all three planners prevents contract duplication across lifecycle transitions.
 */

import type {
    AccountType,
    InvestmentHolding,
    InvestmentLegacyNotice,
    InvestmentLog,
    InvestmentLogLinkageState
} from '../types/accounting';
import type { Transaction } from '../firebase/transactions';
import { calculateAccountBalanceDelta } from '../firebase/helpers.ts';
import {
    classifyInvestmentLogLinkage,
    DEFAULT_INVESTMENT_FEE_CATEGORY,
    formatInvestmentTransactionDetails,
    formatQuantity8,
    isInvestmentProtectedTransaction,
    roundCurrency2,
    roundQuantity8,
    toCalendarDateKey,
    toValidDate,
    type SanitizedInvestmentLogInput
} from './investmentMath.ts';

/**
 * @purpose Deterministic Home ledger transaction specification produced for principal and fee legs.
 */
export interface PlannedLedgerTransaction {
    id?: string;
    userId: string;
    type: 'income' | 'expense';
    amount: number;
    category: string;
    categoryId?: string;
    account: string;
    accountId: string;
    merchant?: string;
    transactionDetails?: string;
    date: Date;
    note: string;
    investmentLogId?: string;
    investmentHoldingId?: string;
    investmentHoldingName?: string;
    investmentEventType?: 'contribution' | 'withdrawal' | 'dividend';
    investmentLegRole?: 'principal' | 'fee';
    investmentQuantityDelta?: number;
}

/**
 * @purpose Deterministic target holding state produced by create, edit, and delete planners.
 */
export interface PlannedHoldingUpdate {
    hasChanges: boolean;
    totalInvested?: number;
    currentValue?: number;
    quantity?: number;
}

/**
 * @purpose Signed balance delta targeting a single leaf account document.
 */
export interface PlannedAccountDelta {
    accountId: string;
    accountName?: string;
    delta: number;
}

/**
 * @purpose Tagged Home transaction mutation operation emitted by planInvestmentLogEdit.
 */
export type PlannedTransactionMutation =
    | { action: 'create'; txId: string; payload: PlannedLedgerTransaction }
    | { action: 'update'; txId: string; payload: PlannedLedgerTransaction; clearFields: string[] }
    | { action: 'delete'; txId: string };

/**
 * @purpose Holding principal and market valuation delta computed for an investment event log.
 */
export interface InvestmentHoldingDelta {
    mode: 'increment' | 'set' | 'none';
    totalInvestedDelta: number;
    currentValueDelta: number;
    newCurrentValue?: number;
}

/**
 * @purpose Linked funding account principal, fee, and net balance delta for an investment event log.
 */
export interface InvestmentAccountDelta {
    accountId?: string;
    accountName?: string;
    principalDelta: number;
    feeDelta: number;
    netBalanceDelta: number;
}

/**
 * @purpose Pre-allocated Firestore document IDs injected into planInvestmentLogCreate for reciprocal FK binding.
 */
export interface CreateInvestmentPlanIds {
    logId: string;
    principalTxId?: string;
    feeTxId?: string;
}

/**
 * @purpose Complete atomic create plan across investment_logs, investments, accounts, and paired Home transactions.
 */
export interface InvestmentLogCreatePlan {
    linkageState: InvestmentLogLinkageState;
    logPayload: Omit<InvestmentLog, 'id' | 'createdAt'>;
    holdingDelta: InvestmentHoldingDelta;
    holdingUpdate: PlannedHoldingUpdate;
    accountDelta: InvestmentAccountDelta;
    ledgerTransactions: PlannedLedgerTransaction[];
    principalTransaction?: PlannedLedgerTransaction;
    feeTransaction?: PlannedLedgerTransaction;
}

/**
 * @purpose Helper building the holding-level effect of an investment event log.
 */
function computeHoldingEffect(logLike: {
    type: InvestmentLog['type'];
    amount: number;
    quantityDelta?: number;
    reinvestIntoValue?: boolean;
}): { invested: number; value: number; qty: number } {
    const amount = roundCurrency2(logLike.amount || 0);
    const qty = roundQuantity8(logLike.quantityDelta ?? 0);
    if (logLike.type === 'contribution') {
        return { invested: amount, value: amount, qty };
    }
    if (logLike.type === 'withdrawal') {
        return { invested: 0, value: roundCurrency2(-amount), qty };
    }
    if (logLike.type === 'dividend') {
        return {
            invested: 0,
            value: logLike.reinvestIntoValue ? amount : 0,
            qty
        };
    }
    return { invested: 0, value: 0, qty: 0 };
}

/**
 * @purpose Builds Home principal and fee ledger transaction payloads from a sanitized investment event.
 */
function buildPlannedTransactions(params: {
    logId?: string;
    sanitized: SanitizedInvestmentLogInput;
    holdingName: string;
    holdingSymbol?: string;
    accountName: string;
    principalTxId?: string;
    feeTxId?: string;
}): {
    principalTransaction?: PlannedLedgerTransaction;
    feeTransaction?: PlannedLedgerTransaction;
    ledgerTransactions: PlannedLedgerTransaction[];
} {
    const { sanitized, holdingName, holdingSymbol, accountName, logId, principalTxId, feeTxId } = params;
    if (sanitized.type === 'valuation_update' || !sanitized.sourceAccountId) {
        return { ledgerTransactions: [] };
    }

    const eventType = sanitized.type;
    const amount = roundCurrency2(sanitized.amount);
    const fee = roundCurrency2(sanitized.fee || 0);
    const hasFee = fee > 0;
    const effectiveFeeCategory = hasFee
        ? (sanitized.feeCategory?.trim() || DEFAULT_INVESTMENT_FEE_CATEGORY)
        : undefined;
    const effectiveFeeCategoryId = hasFee ? sanitized.feeCategoryId : undefined;
    const noteSuffix = sanitized.note?.trim() ? ` (${sanitized.note.trim()})` : '';
    const principalTxType: 'income' | 'expense' = eventType === 'contribution' ? 'expense' : 'income';

    const principalNote = eventType === 'contribution'
        ? `Investment contribution to ${holdingName}${noteSuffix}`
        : eventType === 'dividend'
            ? `Dividend received from ${holdingName}${noteSuffix}`
            : `Investment withdrawal from ${holdingName}${noteSuffix}`;

    const principalTransaction: PlannedLedgerTransaction = {
        ...(principalTxId ? { id: principalTxId } : {}),
        userId: sanitized.userId,
        type: principalTxType,
        amount,
        category: 'Investments',
        account: accountName,
        accountId: sanitized.sourceAccountId,
        merchant: holdingName,
        transactionDetails: formatInvestmentTransactionDetails({
            type: eventType,
            holdingName,
            holdingSymbol,
            quantityDelta: sanitized.quantityDelta,
            legRole: 'principal'
        }),
        date: sanitized.date,
        note: principalNote,
        ...(logId ? { investmentLogId: logId } : {}),
        investmentHoldingId: sanitized.holdingId,
        investmentHoldingName: holdingName,
        investmentEventType: eventType,
        investmentLegRole: 'principal',
        ...(sanitized.quantityDelta !== undefined ? { investmentQuantityDelta: sanitized.quantityDelta } : {})
    };

    const ledgerTransactions: PlannedLedgerTransaction[] = [principalTransaction];
    let feeTransaction: PlannedLedgerTransaction | undefined;

    if (hasFee && effectiveFeeCategory) {
        const feeNote = eventType === 'contribution'
            ? `Investment transaction fee for contribution to ${holdingName}${noteSuffix}`
            : eventType === 'dividend'
                ? `Investment transaction fee for dividend from ${holdingName}${noteSuffix}`
                : `Investment transaction fee for withdrawal from ${holdingName}${noteSuffix}`;

        feeTransaction = {
            ...(feeTxId ? { id: feeTxId } : {}),
            userId: sanitized.userId,
            type: 'expense',
            amount: fee,
            category: effectiveFeeCategory,
            categoryId: effectiveFeeCategoryId,
            account: accountName,
            accountId: sanitized.sourceAccountId,
            merchant: holdingName,
            transactionDetails: formatInvestmentTransactionDetails({
                type: eventType,
                holdingName,
                legRole: 'fee'
            }),
            date: sanitized.date,
            note: feeNote,
            ...(logId ? { investmentLogId: logId } : {}),
            investmentHoldingId: sanitized.holdingId,
            investmentHoldingName: holdingName,
            investmentEventType: eventType,
            investmentLegRole: 'fee'
        };
        ledgerTransactions.push(feeTransaction);
    }

    return { principalTransaction, feeTransaction, ledgerTransactions };
}

/**
 * @purpose Plans an atomic investment log creation with pre-allocated reciprocal FKs, deterministic holding balances/units,
 *          and Option 1A dual-ledger Home transactions.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant 1. Holding totalInvested and currentValue change strictly by principal amount (never inflated by fee).
 * @invariant 2. Holding quantity updates deterministically via roundQuantity8 and stays undefined on L6 holdings when omitted.
 * @invariant 3. Withdrawal quantity that would drive holding units below 0 throws an explicit error.
 * @sideEffects Pure planning calculation; zero mutations.
 */
export function planInvestmentLogCreate(
    sanitized: SanitizedInvestmentLogInput,
    currentHolding: Pick<InvestmentHolding, 'totalInvested' | 'currentValue' | 'quantity' | 'symbol' | 'name'>,
    ids?: CreateInvestmentPlanIds
): InvestmentLogCreatePlan {
    const amount = roundCurrency2(sanitized.amount);
    const fee = sanitized.type === 'valuation_update' ? 0 : roundCurrency2(sanitized.fee || 0);
    const hasFee = fee > 0;
    const effectiveFeeCategory = hasFee
        ? (sanitized.feeCategory?.trim() || DEFAULT_INVESTMENT_FEE_CATEGORY)
        : undefined;
    const effectiveFeeCategoryId = hasFee ? sanitized.feeCategoryId : undefined;
    const holdingName = currentHolding.name?.trim() || sanitized.holdingName;
    const baseInvested = roundCurrency2(currentHolding.totalInvested || 0);
    const baseValue = roundCurrency2(currentHolding.currentValue || 0);

    let holdingDelta: InvestmentHoldingDelta;
    let holdingUpdate: PlannedHoldingUpdate;

    if (sanitized.type === 'contribution') {
        holdingDelta = {
            mode: 'increment',
            totalInvestedDelta: amount,
            currentValueDelta: amount
        };
        const nextQty = sanitized.quantityDelta !== undefined
            ? roundQuantity8((currentHolding.quantity ?? 0) + sanitized.quantityDelta)
            : undefined;
        holdingUpdate = {
            hasChanges: true,
            totalInvested: roundCurrency2(baseInvested + amount),
            currentValue: roundCurrency2(baseValue + amount),
            ...(nextQty !== undefined ? { quantity: nextQty } : {})
        };
    } else if (sanitized.type === 'withdrawal') {
        holdingDelta = {
            mode: 'increment',
            totalInvestedDelta: 0,
            currentValueDelta: roundCurrency2(-amount)
        };
        let nextQty: number | undefined;
        if (sanitized.quantityDelta !== undefined) {
            const projectedQty = roundQuantity8((currentHolding.quantity ?? 0) + sanitized.quantityDelta);
            if (projectedQty < -1e-9) {
                throw new Error(
                    `Withdrawal quantity (${formatQuantity8(Math.abs(sanitized.quantityDelta))}) exceeds available holding units (${formatQuantity8(currentHolding.quantity ?? 0)}).`
                );
            }
            nextQty = projectedQty < 0 ? 0 : projectedQty;
        }
        holdingUpdate = {
            hasChanges: true,
            totalInvested: baseInvested,
            currentValue: Math.max(0, roundCurrency2(baseValue - amount)),
            ...(nextQty !== undefined ? { quantity: nextQty } : {})
        };
    } else if (sanitized.type === 'valuation_update') {
        holdingDelta = {
            mode: 'set',
            totalInvestedDelta: 0,
            currentValueDelta: 0,
            newCurrentValue: amount
        };
        holdingUpdate = {
            hasChanges: true,
            totalInvested: baseInvested,
            currentValue: amount
        };
    } else {
        const nextValue = sanitized.reinvestIntoValue
            ? roundCurrency2(baseValue + amount)
            : baseValue;
        const nextQty = sanitized.quantityDelta !== undefined
            ? roundQuantity8((currentHolding.quantity ?? 0) + sanitized.quantityDelta)
            : undefined;
        holdingDelta = {
            mode: sanitized.reinvestIntoValue ? 'increment' : 'none',
            totalInvestedDelta: 0,
            currentValueDelta: sanitized.reinvestIntoValue ? amount : 0
        };
        if (sanitized.reinvestIntoValue || nextQty !== undefined) {
            holdingUpdate = {
                hasChanges: true,
                totalInvested: baseInvested,
                currentValue: nextValue,
                ...(nextQty !== undefined ? { quantity: nextQty } : {})
            };
        } else {
            holdingUpdate = { hasChanges: false };
        }
    }

    const isLinkedAccountEvent = Boolean(sanitized.sourceAccountId && sanitized.type !== 'valuation_update');
    let accountDelta: InvestmentAccountDelta = {
        accountId: undefined,
        accountName: undefined,
        principalDelta: 0,
        feeDelta: 0,
        netBalanceDelta: 0
    };
    let principalTransaction: PlannedLedgerTransaction | undefined;
    let feeTransaction: PlannedLedgerTransaction | undefined;
    let ledgerTransactions: PlannedLedgerTransaction[] = [];

    if (isLinkedAccountEvent && sanitized.sourceAccountId) {
        const accountName = sanitized.sourceAccountName?.trim() || 'Account';
        const principalTxType: 'income' | 'expense' = sanitized.type === 'contribution' ? 'expense' : 'income';
        const principalDelta = roundCurrency2(
            calculateAccountBalanceDelta(sanitized.accountType, principalTxType, amount, false)
        );
        const feeDelta = hasFee
            ? roundCurrency2(calculateAccountBalanceDelta(sanitized.accountType, 'expense', fee, false))
            : 0;
        const netBalanceDelta = roundCurrency2(principalDelta + feeDelta);

        accountDelta = {
            accountId: sanitized.sourceAccountId,
            accountName,
            principalDelta,
            feeDelta,
            netBalanceDelta
        };

        const built = buildPlannedTransactions({
            logId: ids?.logId,
            sanitized,
            holdingName,
            holdingSymbol: currentHolding.symbol,
            accountName,
            principalTxId: ids?.principalTxId,
            feeTxId: ids?.feeTxId
        });
        principalTransaction = built.principalTransaction;
        feeTransaction = built.feeTransaction;
        ledgerTransactions = built.ledgerTransactions;
    }

    const logPayload: Omit<InvestmentLog, 'id' | 'createdAt'> = {
        userId: sanitized.userId,
        holdingId: sanitized.holdingId,
        holdingName,
        type: sanitized.type,
        amount,
        fee,
        feeCategory: effectiveFeeCategory,
        feeCategoryId: effectiveFeeCategoryId,
        sourceAccountId: isLinkedAccountEvent ? sanitized.sourceAccountId : undefined,
        sourceAccountName: isLinkedAccountEvent ? sanitized.sourceAccountName : undefined,
        ...(sanitized.quantityDelta !== undefined ? { quantityDelta: sanitized.quantityDelta } : {}),
        ...(sanitized.unitPrice !== undefined ? { unitPrice: sanitized.unitPrice } : {}),
        ...(sanitized.reinvestIntoValue ? { reinvestIntoValue: true } : {}),
        ...(sanitized.type === 'valuation_update' ? { previousCurrentValue: baseValue } : {}),
        ...(isLinkedAccountEvent && ids?.principalTxId ? { transactionId: ids.principalTxId } : {}),
        ...(isLinkedAccountEvent && hasFee && ids?.feeTxId ? { feeTransactionId: ids.feeTxId } : {}),
        date: sanitized.date,
        note: sanitized.note
    };

    const linkageState = classifyInvestmentLogLinkage(logPayload);

    return {
        linkageState,
        logPayload,
        holdingDelta,
        holdingUpdate,
        accountDelta,
        ledgerTransactions,
        principalTransaction,
        feeTransaction
    };
}

/**
 * @purpose Execution context options passed into planInvestmentLogEdit.
 */
export interface PlanInvestmentLogEditOptions {
    oldAccountType?: AccountType;
    newAccountType?: AccountType;
    existingPrincipalTxExists?: boolean;
    existingFeeTxExists?: boolean;
    nextPrincipalTxId?: string;
    nextFeeTxId?: string;
}

/**
 * @purpose Complete deterministic edit reconciliation plan across log, holding, leaf accounts, and Home transactions.
 */
export interface InvestmentLogEditPlan {
    previousLinkageState: InvestmentLogLinkageState;
    nextLinkageState: InvestmentLogLinkageState;
    logUpdates: Partial<Omit<InvestmentLog, 'id' | 'createdAt'>>;
    logClearFields: string[];
    holdingUpdate: PlannedHoldingUpdate;
    accountDeltas: PlannedAccountDelta[];
    txMutations: PlannedTransactionMutation[];
}

/**
 * @purpose Computes net holding balance and unit updates for an edit transition from oldLog to newLogLike.
 */
function computeNetHoldingUpdateForEdit(
    oldEff: { invested: number; value: number; qty: number },
    newLogLike: { type: InvestmentLog['type']; amount: number; quantityDelta?: number; reinvestIntoValue?: boolean },
    currentHolding: Pick<InvestmentHolding, 'totalInvested' | 'currentValue' | 'quantity'>
): PlannedHoldingUpdate {
    const newEff = computeHoldingEffect(newLogLike);
    const netInvestedDelta = roundCurrency2(newEff.invested - oldEff.invested);
    const netValueDelta = roundCurrency2(newEff.value - oldEff.value);
    const netQtyDelta = roundQuantity8(newEff.qty - oldEff.qty);

    let nextQty: number | undefined;
    if (netQtyDelta !== 0) {
        const projectedQty = roundQuantity8((currentHolding.quantity ?? 0) + netQtyDelta);
        if (projectedQty < -1e-9) {
            throw new Error('Updated quantity would reduce holding units below 0.');
        }
        nextQty = projectedQty < 0 ? 0 : projectedQty;
    }

    return {
        hasChanges: netInvestedDelta !== 0 || netValueDelta !== 0 || nextQty !== undefined,
        totalInvested: Math.max(0, roundCurrency2((currentHolding.totalInvested || 0) + netInvestedDelta)),
        currentValue: Math.max(0, roundCurrency2((currentHolding.currentValue || 0) + netValueDelta)),
        ...(nextQty !== undefined ? { quantity: nextQty } : {})
    };
}

/**
 * @purpose Plans an atomic edit reconciliation for an existing InvestmentLog across Holding, Accounts, and Home Transactions,
 *          conserving zero float/balance drift.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant 1. Valuation updates cannot be edited in-place.
 * @invariant 2. Reconciles fee 0 <-> >0, account swaps A -> B, event type flips, and link <-> unlink conservation.
 * @sideEffects Pure planning calculation; zero mutations.
 */
export function planInvestmentLogEdit(
    oldLog: InvestmentLog,
    newSanitized: SanitizedInvestmentLogInput,
    currentHolding: Pick<InvestmentHolding, 'totalInvested' | 'currentValue' | 'quantity' | 'symbol' | 'name'>,
    options: PlanInvestmentLogEditOptions = {}
): InvestmentLogEditPlan {
    if (oldLog.type === 'valuation_update' || newSanitized.type === 'valuation_update') {
        throw new Error('Valuation updates cannot be edited in-place. Delete the log or record a new valuation update instead.');
    }

    const previousLinkageState = classifyInvestmentLogLinkage(oldLog);
    const holdingName = currentHolding.name?.trim() || newSanitized.holdingName || oldLog.holdingName;
    const oldEff = computeHoldingEffect(oldLog);

    // holding_only or bidirectionally_linked
    const holdingUpdate = computeNetHoldingUpdateForEdit(
        oldEff,
        {
            type: newSanitized.type,
            amount: newSanitized.amount,
            quantityDelta: newSanitized.quantityDelta,
            reinvestIntoValue: newSanitized.reinvestIntoValue
        },
        currentHolding
    );

    // Compute per-account balance deltas
    const accDeltaMap = new Map<string, { accountName?: string; delta: number }>();
    const addAccDelta = (accountId: string, accountName: string | undefined, delta: number) => {
        const prev = accDeltaMap.get(accountId);
        accDeltaMap.set(accountId, {
            accountName: accountName || prev?.accountName,
            delta: roundCurrency2((prev?.delta || 0) + delta)
        });
    };

    if (previousLinkageState === 'bidirectionally_linked' && oldLog.sourceAccountId) {
        if (options.existingPrincipalTxExists !== false) {
            const oldPrincipalType: 'income' | 'expense' = oldLog.type === 'contribution' ? 'expense' : 'income';
            const revPrincipal = -calculateAccountBalanceDelta(
                options.oldAccountType,
                oldPrincipalType,
                roundCurrency2(oldLog.amount || 0),
                false
            );
            addAccDelta(oldLog.sourceAccountId, oldLog.sourceAccountName, revPrincipal);
        }
        if (oldLog.feeTransactionId && (oldLog.fee || 0) > 0 && options.existingFeeTxExists !== false) {
            const revFee = -calculateAccountBalanceDelta(
                options.oldAccountType,
                'expense',
                roundCurrency2(oldLog.fee!),
                false
            );
            addAccDelta(oldLog.sourceAccountId, oldLog.sourceAccountName, revFee);
        }
    }

    const newAmount = roundCurrency2(newSanitized.amount);
    const newFee = roundCurrency2(newSanitized.fee || 0);
    const hasNewAccount = Boolean(newSanitized.sourceAccountId);

    if (hasNewAccount && newSanitized.sourceAccountId) {
        const newPrincipalType: 'income' | 'expense' = newSanitized.type === 'contribution' ? 'expense' : 'income';
        const addPrincipal = calculateAccountBalanceDelta(
            options.newAccountType,
            newPrincipalType,
            newAmount,
            false
        );
        addAccDelta(newSanitized.sourceAccountId, newSanitized.sourceAccountName, addPrincipal);

        if (newFee > 0) {
            const addFee = calculateAccountBalanceDelta(
                options.newAccountType,
                'expense',
                newFee,
                false
            );
            addAccDelta(newSanitized.sourceAccountId, newSanitized.sourceAccountName, addFee);
        }
    }

    const accountDeltas: PlannedAccountDelta[] = [];
    for (const [accountId, info] of accDeltaMap.entries()) {
        const rounded = roundCurrency2(info.delta);
        if (rounded !== 0) {
            accountDeltas.push({
                accountId,
                ...(info.accountName ? { accountName: info.accountName } : {}),
                delta: rounded
            });
        }
    }

    // Home transaction mutations & resulting FKs
    const txMutations: PlannedTransactionMutation[] = [];
    let nextTransactionId: string | undefined;
    let nextFeeTransactionId: string | undefined;

    if (hasNewAccount && newSanitized.sourceAccountId) {
        const canUpdateExistingPrincipal = Boolean(
            oldLog.transactionId && options.existingPrincipalTxExists !== false
        );
        const principalTxId = canUpdateExistingPrincipal
            ? oldLog.transactionId!
            : (options.nextPrincipalTxId || '');
        if (!principalTxId) {
            throw new Error('Pre-allocated nextPrincipalTxId is required to link this investment event to Home.');
        }

        const canUpdateExistingFee = Boolean(
            oldLog.feeTransactionId && options.existingFeeTxExists !== false
        );
        const feeTxId = newFee > 0
            ? (canUpdateExistingFee ? oldLog.feeTransactionId! : (options.nextFeeTxId || ''))
            : undefined;
        if (newFee > 0 && !feeTxId) {
            throw new Error('Pre-allocated nextFeeTxId is required to create a linked fee transaction.');
        }

        const built = buildPlannedTransactions({
            logId: oldLog.id,
            sanitized: newSanitized,
            holdingName,
            holdingSymbol: currentHolding.symbol,
            accountName: newSanitized.sourceAccountName?.trim() || 'Account',
            principalTxId,
            feeTxId
        });

        nextTransactionId = principalTxId;
        if (canUpdateExistingPrincipal && built.principalTransaction) {
            txMutations.push({
                action: 'update',
                txId: principalTxId,
                payload: built.principalTransaction,
                clearFields: newSanitized.quantityDelta === undefined ? ['investmentQuantityDelta'] : []
            });
        } else if (built.principalTransaction) {
            txMutations.push({
                action: 'create',
                txId: principalTxId,
                payload: built.principalTransaction
            });
        }

        if (newFee > 0 && feeTxId && built.feeTransaction) {
            nextFeeTransactionId = feeTxId;
            if (canUpdateExistingFee) {
                txMutations.push({
                    action: 'update',
                    txId: feeTxId,
                    payload: built.feeTransaction,
                    clearFields: built.feeTransaction.categoryId === undefined ? ['categoryId'] : []
                });
            } else {
                txMutations.push({
                    action: 'create',
                    txId: feeTxId,
                    payload: built.feeTransaction
                });
            }
        } else if (oldLog.feeTransactionId && options.existingFeeTxExists !== false) {
            txMutations.push({
                action: 'delete',
                txId: oldLog.feeTransactionId
            });
        }
    } else {
        if (oldLog.transactionId && options.existingPrincipalTxExists !== false) {
            txMutations.push({ action: 'delete', txId: oldLog.transactionId });
        }
        if (oldLog.feeTransactionId && options.existingFeeTxExists !== false) {
            txMutations.push({ action: 'delete', txId: oldLog.feeTransactionId });
        }
    }

    const effectiveFeeCategory = hasNewAccount && newFee > 0
        ? (newSanitized.feeCategory?.trim() || DEFAULT_INVESTMENT_FEE_CATEGORY)
        : undefined;
    const effectiveFeeCategoryId = hasNewAccount && newFee > 0 ? newSanitized.feeCategoryId : undefined;

    const logUpdates: Partial<Omit<InvestmentLog, 'id' | 'createdAt'>> = {
        holdingName,
        type: newSanitized.type,
        amount: newAmount,
        fee: hasNewAccount ? newFee : 0,
        feeCategory: effectiveFeeCategory,
        feeCategoryId: effectiveFeeCategoryId,
        sourceAccountId: hasNewAccount ? newSanitized.sourceAccountId : undefined,
        sourceAccountName: hasNewAccount ? newSanitized.sourceAccountName : undefined,
        quantityDelta: newSanitized.quantityDelta,
        unitPrice: newSanitized.unitPrice,
        reinvestIntoValue: newSanitized.reinvestIntoValue ? true : undefined,
        transactionId: nextTransactionId,
        feeTransactionId: nextFeeTransactionId,
        date: newSanitized.date,
        note: newSanitized.note
    };

    const optionalFieldsToClear = [
        'feeCategory',
        'feeCategoryId',
        'sourceAccountId',
        'sourceAccountName',
        'note',
        'quantityDelta',
        'unitPrice',
        'reinvestIntoValue',
        'transactionId',
        'feeTransactionId'
    ] as const;

    const logClearFields: string[] = [];
    for (const field of optionalFieldsToClear) {
        const wasDefined = oldLog[field] !== undefined;
        const isNowUndefined = logUpdates[field] === undefined;
        const feeCleared =
            (field === 'feeCategory' || field === 'feeCategoryId' || field === 'feeTransactionId') &&
            (oldLog.fee || 0) > 0 &&
            (!hasNewAccount || newFee === 0);
        if ((wasDefined || feeCleared) && isNowUndefined) {
            logClearFields.push(field);
        }
    }

    const nextLinkageState = classifyInvestmentLogLinkage({
        sourceAccountId: logUpdates.sourceAccountId,
        transactionId: logUpdates.transactionId
    });

    return {
        previousLinkageState,
        nextLinkageState,
        logUpdates,
        logClearFields,
        holdingUpdate,
        accountDeltas,
        txMutations
    };
}

/**
 * @purpose Options controlling valuation audit checks and stale-tab existence flags during log deletion planning.
 */
export interface PlanInvestmentLogDeleteOptions {
    accountType?: AccountType;
    isLatestValueAffectingLog?: boolean;
    principalTxExists?: boolean;
    feeTxExists?: boolean;
}

/**
 * @purpose Complete atomic deletion and reversal plan across log, holding, linked leaf account, and paired Home transactions.
 */
export interface InvestmentLogDeletePlan {
    linkageState: InvestmentLogLinkageState;
    holdingUpdate: PlannedHoldingUpdate;
    accountDelta?: PlannedAccountDelta;
    deleteTransactionIds: string[];
    affectsHoldingValue: boolean;
    legacyNotice?: InvestmentLegacyNotice;
}

/**
 * @purpose Plans an atomic reversal and deletion for an InvestmentLog, enforcing valuation safety,
 *          consumed-units bounds, legacy-linked isolation, and per-leg stale-tab double-refund defenses.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant 1. Valuation updates reverse holding.currentValue ONLY when strictly latest, previousCurrentValue is finite, and currentValue matches log.amount.
 * @invariant 2. Legacy-linked logs (L2) reverse Holding + Log ONLY and never touch Account or Home transactions.
 * @invariant 3. Bidirectional account refunds are gated per leg on principalTxExists / feeTxExists.
 * @sideEffects Pure planning calculation; zero mutations.
 */
export function planInvestmentLogDelete(
    oldLog: InvestmentLog,
    currentHolding: Pick<InvestmentHolding, 'totalInvested' | 'currentValue' | 'quantity'> | null,
    options: PlanInvestmentLogDeleteOptions = {}
): InvestmentLogDeletePlan {
    const linkageState = classifyInvestmentLogLinkage(oldLog);

    if (oldLog.type === 'valuation_update') {
        const canReverseValuation = Boolean(
            currentHolding !== null &&
            options.isLatestValueAffectingLog === true &&
            typeof oldLog.previousCurrentValue === 'number' &&
            Number.isFinite(oldLog.previousCurrentValue) &&
            Math.abs(roundCurrency2(currentHolding.currentValue || 0) - roundCurrency2(oldLog.amount || 0)) < 0.01
        );

        if (canReverseValuation && currentHolding && typeof oldLog.previousCurrentValue === 'number') {
            return {
                linkageState,
                holdingUpdate: {
                    hasChanges: true,
                    totalInvested: roundCurrency2(currentHolding.totalInvested || 0),
                    currentValue: Math.max(0, roundCurrency2(oldLog.previousCurrentValue))
                },
                deleteTransactionIds: [],
                affectsHoldingValue: true
            };
        }

        return {
            linkageState,
            holdingUpdate: { hasChanges: false },
            deleteTransactionIds: [],
            affectsHoldingValue: false,
            legacyNotice: {
                code: 'VALUATION_AUDIT_ONLY_DELETE',
                severity: 'info',
                title: 'Audit-Only Valuation Deleted',
                message: 'This valuation log entry was removed from audit history without altering the holding’s current market value.'
            }
        };
    }

    const oldEff = computeHoldingEffect(oldLog);
    let holdingUpdate: PlannedHoldingUpdate = { hasChanges: false };
    let affectsHoldingValue = false;

    if (currentHolding !== null) {
        const nextTotalInvested = Math.max(0, roundCurrency2((currentHolding.totalInvested || 0) - oldEff.invested));
        const nextCurrentValue = Math.max(0, roundCurrency2((currentHolding.currentValue || 0) - oldEff.value));

        let nextQuantity: number | undefined;
        if (oldLog.quantityDelta && oldLog.quantityDelta !== 0 && currentHolding.quantity !== undefined && currentHolding.quantity !== null) {
            const projectedQty = roundQuantity8(currentHolding.quantity - oldLog.quantityDelta);
            if (projectedQty < -1e-9) {
                throw new Error(
                    `Cannot delete this event: reversing ${formatQuantity8(Math.abs(oldLog.quantityDelta))} units would reduce holding quantity below 0 (current: ${formatQuantity8(currentHolding.quantity)}). Delete newer withdrawals or adjust holding units first.`
                );
            }
            nextQuantity = projectedQty < 0 ? 0 : projectedQty;
        }

        const hasChanges =
            oldEff.invested !== 0 ||
            oldEff.value !== 0 ||
            nextQuantity !== undefined;

        affectsHoldingValue = oldEff.value !== 0;
        holdingUpdate = hasChanges
            ? {
                hasChanges: true,
                totalInvested: nextTotalInvested,
                currentValue: nextCurrentValue,
                ...(nextQuantity !== undefined ? { quantity: nextQuantity } : {})
            }
            : { hasChanges: false };
    }

    if (linkageState === 'holding_only') {
        return {
            linkageState,
            holdingUpdate,
            deleteTransactionIds: [],
            affectsHoldingValue
        };
    }

    // bidirectionally_linked
    const oldPrincipalType: 'income' | 'expense' = oldLog.type === 'contribution' ? 'expense' : 'income';
    const revPrincipal = options.principalTxExists !== false
        ? -calculateAccountBalanceDelta(options.accountType, oldPrincipalType, roundCurrency2(oldLog.amount || 0), false)
        : 0;
    const revFee =
        oldLog.feeTransactionId && (oldLog.fee || 0) > 0 && options.feeTxExists !== false
            ? -calculateAccountBalanceDelta(options.accountType, 'expense', roundCurrency2(oldLog.fee!), false)
            : 0;
    const totalRev = roundCurrency2(revPrincipal + revFee);

    const accountDelta: PlannedAccountDelta | undefined =
        totalRev !== 0 && oldLog.sourceAccountId
            ? {
                accountId: oldLog.sourceAccountId,
                ...(oldLog.sourceAccountName ? { accountName: oldLog.sourceAccountName } : {}),
                delta: totalRev
            }
            : undefined;

    const deleteTransactionIds: string[] = [];
    if (oldLog.transactionId && options.principalTxExists !== false) {
        deleteTransactionIds.push(oldLog.transactionId);
    }
    if (oldLog.feeTransactionId && options.feeTxExists !== false) {
        deleteTransactionIds.push(oldLog.feeTransactionId);
    }

    return {
        linkageState,
        holdingUpdate,
        ...(accountDelta ? { accountDelta } : {}),
        deleteTransactionIds,
        affectsHoldingValue
    };
}

/**
 * @purpose Evaluates whether an investment holding can be safely deleted without leaving orphaned Home-synced ledger rows.
 *
 * @primitive InvestmentHolding (Domain: EXP)
 * @invariant Blocks deletion whenever any associated log has a linked Home transactionId; otherwise lists non-Home-linked logs for atomic cleanup.
 * @sideEffects Pure evaluation; zero mutations.
 */
export function planInvestmentHoldingDeleteGuard(
    holding: Pick<InvestmentHolding, 'id' | 'name'>,
    holdingLogs: Array<Pick<InvestmentLog, 'id' | 'holdingId' | 'sourceAccountId' | 'transactionId'>>
): {
    canDelete: boolean;
    linkedLogCount: number;
    deletableLogIds: string[];
    reason?: string;
} {
    const matched = holding.id
        ? holdingLogs.filter(l => l.holdingId === holding.id)
        : holdingLogs;

    const linkedLogs = matched.filter(l => Boolean(l.transactionId));
    if (linkedLogs.length > 0) {
        return {
            canDelete: false,
            linkedLogCount: linkedLogs.length,
            deletableLogIds: [],
            reason: `Cannot delete "${holding.name}" while it has ${linkedLogs.length} Home-synced investment event(s). Delete the linked transaction(s) in Home first so your bank balances stay reconciled.`
        };
    }

    return {
        canDelete: true,
        linkedLogCount: 0,
        deletableLogIds: matched.map(l => l.id).filter((id): id is string => Boolean(id))
    };
}

/**
 * @purpose Enforces structural immutability on Home updates targeting modern investment-linked or legacy 'Investments' transactions.
 *
 * @primitive Transaction (Domain: EXP)
 * @invariant Rejects changes to type, amount (> 0.005), accountId, category, categoryId, merchant, calendar date, categorySplits, or investment* FKs while permitting note and transactionDetails edits.
 * @sideEffects Pure assertion; throws Error on structural mutation attempts.
 */
export function assertSafeInvestmentTransactionUpdate(
    oldTx: Pick<
        Transaction,
        | 'type'
        | 'amount'
        | 'accountId'
        | 'category'
        | 'categoryId'
        | 'merchant'
        | 'date'
        | 'investmentLogId'
        | 'investmentHoldingId'
        | 'investmentHoldingName'
        | 'investmentEventType'
        | 'investmentLegRole'
        | 'investmentQuantityDelta'
    >,
    updates: Partial<Transaction>
): void {
    if (!isInvestmentProtectedTransaction(oldTx)) {
        return;
    }

    if (updates.type !== undefined && updates.type !== oldTx.type) {
        throw new Error('Cannot change the transaction type of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.amount !== undefined && Math.abs(roundCurrency2(updates.amount) - roundCurrency2(oldTx.amount)) > 0.005) {
        throw new Error('Cannot change the amount of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.accountId !== undefined && (updates.accountId || '') !== (oldTx.accountId || '')) {
        throw new Error('Cannot change the account of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.category !== undefined && updates.category !== oldTx.category) {
        throw new Error('Cannot change the category of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.categoryId !== undefined && (updates.categoryId || '') !== (oldTx.categoryId || '')) {
        throw new Error('Cannot change the category of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.merchant !== undefined && (updates.merchant || '') !== (oldTx.merchant || '')) {
        throw new Error('Cannot change the merchant of an investment transaction. Manage structural changes in /investments.');
    }
    if (updates.date !== undefined) {
        const oldDate = toValidDate(oldTx.date);
        const newDate = toValidDate(updates.date);
        if (!oldDate || !newDate || toCalendarDateKey(oldDate) !== toCalendarDateKey(newDate)) {
            throw new Error('Cannot change the date of an investment transaction. Manage structural changes in /investments.');
        }
    }
    if (updates.categorySplits !== undefined && updates.categorySplits.length > 0) {
        throw new Error('Cannot convert an investment transaction into a split transaction.');
    }

    const fkFields = [
        'investmentLogId',
        'investmentHoldingId',
        'investmentHoldingName',
        'investmentEventType',
        'investmentLegRole',
        'investmentQuantityDelta'
    ] as const;
    for (const field of fkFields) {
        if (field in updates && updates[field] !== oldTx[field]) {
            throw new Error('Cannot modify linked investment metadata on a Home transaction.');
        }
    }
}
