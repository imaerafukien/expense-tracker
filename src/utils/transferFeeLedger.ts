/**
 * @purpose Deep Transfer Fee Ledger Engine (AGE-49 / GitHub #54).
 *          Centralizes pure fee validation, operating-category resolution, total-debit previews,
 *          bidirectional create/edit/delete mutation plans, Migration Tier M1 legacy state classification,
 *          and structural edit guards for linked transfer fee expense legs.
 *
 * @primitive TransferFeeLedgerEngine (Domain: EXP)
 *
 * @invariant 1. Transfer principal (`transfer.amount`) stays pure; fees > 0 emit a separate operating
 *               `type: 'expense'` document on `From` (`accountId`) with reciprocal FKs (`feeTransactionId` <-> `transferFeeParentId`, `transferLegRole: 'fee'`).
 * @invariant 2. Fee categories must never be in RESERVED_NON_OPERATING_CATEGORIES or non-expense types.
 * @invariant 3. Strict No Runtime Guess-Linking: missing siblings are never matched heuristically by date/amount/account.
 * @invariant 4. Deleting either leg reverses & deletes only existing legs (zero double-refund on stale FKs).
 *
 * @sideEffects Pure calculations, classifications, validations, and mutation plans; zero React or Firestore side effects.
 *
 * @whyNot Inline modal or Firestore adapter logic: Consolidating validation, category resolution, preview formatting,
 *         and create/update/delete planners behind one deep module guarantees identical accounting conservation across
 *         UI drafts, Firestore runTransaction adapters, SOA projections, and Node unit tests.
 */

import type { Account } from '../firebase/accounts';
import type { Transaction } from '../firebase/transactions';
import { getTransactionAccountDeltas } from '../firebase/helpers.ts';
import { formatCurrency } from './formatters.ts';
import {
    resolveInvestmentFeeCategory,
    roundCurrency2
} from './investmentMath.ts';
import type { CategoryRefLike } from './transactionSanitizers.ts';
import { evaluateMathExpression, resolveNumericDraft } from './mathExpression.ts';

/**
 * @purpose Default operating expense category assigned to transfer fees when none is specified (mirrors DEFAULT_INVESTMENT_FEE_CATEGORY).
 */
export const DEFAULT_TRANSFER_FEE_CATEGORY = 'Transaction Fees';

/**
 * @purpose Maximum allowed monetary transfer fee amount (PHP).
 */
export const MAX_TRANSFER_FEE_AMOUNT = 1_000_000_000;

/**
 * @purpose Migration Tier M1 classification across legacy and linked transfer/fee states (L1–L5 + fee leg).
 */
export type TransferFeeLinkageState =
    | 'legacy_1to1_transfer'
    | 'legacy_1ton_split_transfer'
    | 'legacy_cc_payment_transfer'
    | 'transfer_without_fee'
    | 'transfer_with_linked_fee'
    | 'transfer_fee_leg';

/**
 * @purpose Result returned by resolveTransferFeeCategory indicating resolved operating category and rejection flags.
 */
export interface TransferFeeCategoryResolution {
    feeCategory: string;
    feeCategoryId?: string;
    isReservedNonOperating: boolean;
    isNonExpenseCategory: boolean;
}

/**
 * @purpose Input parameters for validating an optional transfer fee and its operating expense category.
 */
export interface ValidateTransferFeeParams {
    rawFeeAmount?: string | number | null;
    rawFeeCategory?: string | null;
    rawFeeCategoryId?: string | null;
    categories?: CategoryRefLike[];
}

/**
 * @purpose Result returned by validateTransferFeeInput with normalized fee fields and field-level errors.
 */
export interface TransferFeeValidationResult {
    isValid: boolean;
    feeAmount: number;
    feeCategory?: string;
    feeCategoryId?: string;
    errors: {
        feeAmount?: string;
        feeCategory?: string;
    };
}

/**
 * @purpose Live transfer total-debit preview model separating principal, fee, total From-account debit, and CC principal note.
 */
export interface TransferTotalDebitPreview {
    principal: number;
    fee: number;
    totalDebited: number;
    summaryText: string;
    creditCardNote?: string;
}

/**
 * @purpose Atomic create plan emitted for a transfer transaction when optional fee > 0.
 */
export interface TransferFeeCreatePlan {
    parentPatch: Pick<Transaction, 'feeTransactionId' | 'feeAmount' | 'feeCategory' | 'feeCategoryId'> | null;
    feeDoc: Transaction | null;
}

/**
 * @purpose Atomic update reconciliation plan covering all transfer fee lifecycle transitions (A–E).
 */
export interface TransferFeeUpdatePlan {
    action: 'noop' | 'create_fee' | 'update_fee' | 'delete_fee' | 'clear_stale_fk';
    feeDocToCreate?: Transaction;
    feeDocPatch?: Partial<Transaction>;
    deleteFeeCategoryIdField?: boolean;
    parentFeePatch: Pick<Transaction, 'feeTransactionId' | 'feeAmount' | 'feeCategory' | 'feeCategoryId'> | null;
    clearParentFeeFields: boolean;
    feeToRevert?: Transaction;
    feeToApply?: Transaction;
}

/**
 * @purpose Atomic symmetric delete plan listing existing linked transaction IDs and net inverted account balance deltas.
 */
export interface TransferFeeDeletePlan {
    deleteTransactionIds: string[];
    accountDeltas: Map<string, number>;
}

/**
 * @purpose Safely converts a Date, Firestore Timestamp-like object, or string into a valid Date instance or null.
 */
function toValidDate(raw: unknown): Date | null {
    if (!raw) return null;
    if (raw instanceof Date) {
        return isNaN(raw.getTime()) ? null : raw;
    }
    if (typeof raw === 'object' && typeof (raw as { toDate?: unknown }).toDate === 'function') {
        const converted = (raw as { toDate: () => Date }).toDate();
        return converted instanceof Date && !isNaN(converted.getTime()) ? converted : null;
    }
    if (typeof raw === 'string' || typeof raw === 'number') {
        const parsed = new Date(raw);
        return isNaN(parsed.getTime()) ? null : parsed;
    }
    return null;
}

/**
 * @purpose Formats a Date as a local calendar YYYY-MM-DD key for structural date-lock comparisons.
 */
function toCalendarDateKey(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/**
 * @purpose Parses a raw optional monetary value or expression into a finite number, returning 0 for blank/null/undefined/invalid.
 */
function parsePreviewNumber(raw: string | number | null | undefined): number {
    const resolved = resolveNumericDraft(raw, { decimals: 2, allowNegative: false });
    return resolved !== null && resolved > 0 ? resolved : 0;
}

/**
 * @purpose Returns true if a transaction represents the linked expense fee leg of a fund transfer.
 *
 * @primitive TransferFeeLeg (Domain: EXP)
 * @sideEffects Pure predicate; zero mutations.
 */
export function isTransferFeeLeg(
    tx?: Pick<Transaction, 'transferLegRole' | 'transferFeeParentId'> | null
): boolean {
    if (!tx) return false;
    return tx.transferLegRole === 'fee' || Boolean(tx.transferFeeParentId);
}

/**
 * @purpose Classifies a transfer or transfer-fee transaction into its Migration Tier M1 linkage state (L1–L5).
 *
 * @primitive TransferFeeLinkageState (Domain: EXP)
 * @sideEffects Pure classification; zero mutations.
 */
export function classifyTransferFeeState(
    tx: Partial<Transaction>,
    opts?: { toAccountType?: Account['type'] }
): TransferFeeLinkageState {
    if (isTransferFeeLeg(tx)) {
        return 'transfer_fee_leg';
    }
    if (Boolean(tx.feeTransactionId) || (typeof tx.feeAmount === 'number' && tx.feeAmount > 0)) {
        return 'transfer_with_linked_fee';
    }
    if ('feeAmount' in tx && tx.feeAmount === 0) {
        return 'transfer_without_fee';
    }
    const hasSplitDestinations = (tx.categorySplits || []).some(
        (split) => Boolean(split.toAccountId || split.toAccount)
    );
    if (hasSplitDestinations) {
        return 'legacy_1ton_split_transfer';
    }
    if (opts?.toAccountType === 'credit') {
        return 'legacy_cc_payment_transfer';
    }
    if (tx.toAccountId || tx.toAccount) {
        return 'legacy_1to1_transfer';
    }
    return 'transfer_without_fee';
}

/**
 * @purpose Resolves a raw transfer fee category name or ID against operating expense categories,
 *          delegating to resolveInvestmentFeeCategory and flagging reserved non-operating or non-expense categories.
 *
 * @primitive Category (Domain: EXP)
 * @invariant Never resolves to an income category; flags any category in RESERVED_NON_OPERATING_CATEGORIES.
 * @sideEffects Pure lookup; zero mutations.
 */
export function resolveTransferFeeCategory(
    rawCategory?: string | null,
    rawCategoryId?: string | null,
    categories: CategoryRefLike[] = []
): TransferFeeCategoryResolution {
    const base = resolveInvestmentFeeCategory(rawCategory, rawCategoryId, categories);
    const trimmedCategoryId = rawCategoryId?.trim() || '';
    const trimmedCategory = typeof rawCategory === 'string' ? rawCategory.trim() : '';

    const hasNonExpenseId = Boolean(
        trimmedCategoryId && categories.some((c) => c.id === trimmedCategoryId && c.type !== 'expense')
    );
    const hasNonExpenseNameMatch = Boolean(
        !trimmedCategoryId &&
        trimmedCategory &&
        !base.feeCategoryId &&
        categories.some(
            (c) =>
                c.type !== 'expense' &&
                (c.id === trimmedCategory || c.name.trim().toLowerCase() === trimmedCategory.toLowerCase())
        ) &&
        !categories.some(
            (c) =>
                c.type === 'expense' &&
                c.name.trim().toLowerCase() === trimmedCategory.toLowerCase()
        )
    );

    const isNonExpenseCategory = hasNonExpenseId || hasNonExpenseNameMatch;

    return {
        feeCategory: base.feeCategory,
        feeCategoryId: base.feeCategoryId,
        isReservedNonOperating: base.isReservedNonOperating,
        isNonExpenseCategory
    };
}

/**
 * @purpose Validates optional transfer fee amount and operating expense category, normalizing blank/0 to 0
 *          and enforcing >= 0.01, <= MAX_TRANSFER_FEE_AMOUNT, and operating-expense-only category rules.
 *
 * @primitive TransferFeeValidationResult (Domain: EXP)
 * @invariant Rejects negative, NaN, infinite, sub-cent (< 0.01), > MAX_TRANSFER_FEE_AMOUNT, reserved non-operating,
 *            and non-expense categories.
 * @sideEffects Pure validation; zero mutations.
 */
export function validateTransferFeeInput(
    params: ValidateTransferFeeParams
): TransferFeeValidationResult {
    const { rawFeeAmount, rawFeeCategory, rawFeeCategoryId, categories = [] } = params;
    const errors: { feeAmount?: string; feeCategory?: string } = {};

    let parsedFee = 0;

    if (rawFeeAmount !== undefined && rawFeeAmount !== null) {
        let num = NaN;
        if (typeof rawFeeAmount === 'string') {
            const trimmed = rawFeeAmount.trim();
            if (trimmed === '') {
                num = 0;
            } else {
                const evalRes = evaluateMathExpression(trimmed, { decimals: 8, allowNegative: true });
                if (!evalRes.ok) {
                    if (evalRes.errorCode === 'DIV_ZERO') {
                        errors.feeAmount = 'Transfer fee cannot divide by zero.';
                    } else if (evalRes.errorCode === 'OVERFLOW') {
                        errors.feeAmount = 'Transfer fee cannot exceed ₱1,000,000,000.';
                    } else {
                        errors.feeAmount = 'Please enter a valid numeric transfer fee.';
                    }
                } else {
                    num = evalRes.value;
                }
            }
        } else if (typeof rawFeeAmount === 'number') {
            num = rawFeeAmount;
        } else {
            num = NaN;
        }

        if (!errors.feeAmount) {
            if (!Number.isFinite(num)) {
                errors.feeAmount = 'Please enter a valid numeric transfer fee.';
            } else if (num < 0) {
                errors.feeAmount = 'Transfer fee cannot be negative.';
            } else if (num === 0) {
                parsedFee = 0;
            } else if (num < 0.01 || roundCurrency2(num) < 0.01) {
                errors.feeAmount = 'Transfer fee must be at least ₱0.01.';
            } else if (num > MAX_TRANSFER_FEE_AMOUNT) {
                errors.feeAmount = 'Transfer fee cannot exceed ₱1,000,000,000.';
            } else {
                parsedFee = roundCurrency2(num);
            }
        }
    }

    if (parsedFee === 0 && !errors.feeAmount) {
        return {
            isValid: true,
            feeAmount: 0,
            errors: {}
        };
    }

    const resolved = resolveTransferFeeCategory(rawFeeCategory, rawFeeCategoryId, categories);
    if (resolved.isReservedNonOperating) {
        errors.feeCategory = `"${resolved.feeCategory}" is a non-operating category and cannot be used for transfer fees.`;
    } else if (resolved.isNonExpenseCategory) {
        errors.feeCategory = 'Transfer fee category must be an operating expense category.';
    }

    if (Object.keys(errors).length > 0) {
        return {
            isValid: false,
            feeAmount: parsedFee,
            errors
        };
    }

    return {
        isValid: true,
        feeAmount: parsedFee,
        feeCategory: resolved.feeCategory,
        feeCategoryId: resolved.feeCategoryId,
        errors: {}
    };
}

/**
 * @purpose Builds a concise <=255-char Transaction Details string for the paired transfer fee expense leg.
 *
 * @primitive TransferFeeDetails (Domain: EXP)
 * @sideEffects Pure string formatting; zero mutations.
 */
export function buildTransferFeeDetails(
    parent: Pick<Transaction, 'account' | 'toAccount' | 'transactionDetails' | 'categorySplits'>
): string {
    const trimmedDetails = typeof parent.transactionDetails === 'string' ? parent.transactionDetails.trim() : '';
    if (trimmedDetails) {
        const suffix = ' (Transfer Fee)';
        if (trimmedDetails.length + suffix.length <= 255) {
            return `${trimmedDetails}${suffix}`;
        }
        const maxPrefix = Math.max(0, 255 - suffix.length);
        return `${trimmedDetails.slice(0, maxPrefix).trimEnd()}${suffix}`;
    }

    const fromName = (parent.account || '').trim() || 'Account';
    const splitDestinations = (parent.categorySplits || []).filter(
        (split) => Boolean(split.toAccountId || split.toAccount)
    );
    if (splitDestinations.length > 0) {
        return `Transfer Fee (${fromName} → ${splitDestinations.length} accounts)`.slice(0, 255);
    }

    const destName = (parent.toAccount || '').trim() || 'Destination';
    return `Transfer Fee (${fromName} → ${destName})`.slice(0, 255);
}

/**
 * @purpose Computes live transfer total-debit preview metrics separating principal, optional fee,
 *          total debited from From account, and credit-card principal-only payment cue.
 *
 * @primitive TransferTotalDebitPreview (Domain: EXP)
 * @sideEffects Pure formatting; zero mutations.
 */
export function formatTransferTotalDebitPreview(params: {
    principalAmount: number | string;
    feeAmount?: number | string | null;
    fromAccountName?: string | null;
    toAccountType?: Account['type'];
}): TransferTotalDebitPreview {
    const principal = roundCurrency2(parsePreviewNumber(params.principalAmount));
    const fee = roundCurrency2(parsePreviewNumber(params.feeAmount));
    const totalDebited = roundCurrency2(principal + fee);

    const summaryText = fee > 0
        ? `${formatCurrency(principal)} transfer + ${formatCurrency(fee)} fee = ${formatCurrency(totalDebited)} debited`
        : `${formatCurrency(principal)} transfer`;

    const fromLabel = params.fromAccountName?.trim() || 'From account';
    const creditCardNote = params.toAccountType === 'credit'
        ? `Credit card balance reduces by ${formatCurrency(principal)} principal only (fee charges ${fromLabel} separately).`
        : undefined;

    return {
        principal,
        fee,
        totalDebited,
        summaryText,
        creditCardNote
    };
}

/**
 * @purpose Plans creation of the paired operating expense document and parent transfer FK patch when fee > 0.
 *
 * @primitive TransferFeeCreatePlan (Domain: EXP)
 * @invariant Returns `{ parentPatch: null, feeDoc: null }` for non-transfers or fee === 0;
 *            throws on negative/invalid fee or reserved/non-expense category.
 * @sideEffects Pure planning; zero mutations.
 */
export function planTransferFeeCreate(
    parentTx: Transaction,
    parentTxId: string,
    feeDocId: string,
    categories: CategoryRefLike[] = []
): TransferFeeCreatePlan {
    if (parentTx.type !== 'transfer') {
        return { parentPatch: null, feeDoc: null };
    }

    const validation = validateTransferFeeInput({
        rawFeeAmount: parentTx.feeAmount,
        rawFeeCategory: parentTx.feeCategory,
        rawFeeCategoryId: parentTx.feeCategoryId,
        categories
    });

    if (!validation.isValid) {
        throw new Error(validation.errors.feeAmount || validation.errors.feeCategory || 'Invalid transfer fee.');
    }

    if (validation.feeAmount <= 0) {
        return { parentPatch: null, feeDoc: null };
    }

    const feeCategory = validation.feeCategory || DEFAULT_TRANSFER_FEE_CATEGORY;
    const parentPatch: Pick<Transaction, 'feeTransactionId' | 'feeAmount' | 'feeCategory' | 'feeCategoryId'> = {
        feeTransactionId: feeDocId,
        feeAmount: validation.feeAmount,
        feeCategory,
        ...(validation.feeCategoryId ? { feeCategoryId: validation.feeCategoryId } : {})
    };

    const feeDoc: Transaction = {
        userId: parentTx.userId,
        type: 'expense',
        amount: validation.feeAmount,
        category: feeCategory,
        ...(validation.feeCategoryId ? { categoryId: validation.feeCategoryId } : {}),
        account: parentTx.account,
        ...(parentTx.accountId ? { accountId: parentTx.accountId } : {}),
        date: parentTx.date,
        transactionDetails: buildTransferFeeDetails(parentTx),
        ...(parentTx.note !== undefined ? { note: parentTx.note } : {}),
        transferFeeParentId: parentTxId,
        transferLegRole: 'fee'
    };

    return { parentPatch, feeDoc };
}

/**
 * @purpose Plans atomic transfer fee reconciliation across all 5 update transitions:
 *          (A) 0 -> 0 noop, (B) 0 -> >0 create_fee, (C) >0 -> >0 update_fee,
 *          (D) >0 -> 0 or transfer -> non-transfer delete_fee, (E) missing sibling + 0 clear_stale_fk.
 *
 * @primitive TransferFeeUpdatePlan (Domain: EXP)
 * @invariant Preserves non-empty fee `transactionDetails` and `note` during `update_fee`;
 *            never emits a fee balance refund when `existingFeeTx` is missing (`clear_stale_fk`).
 * @sideEffects Pure planning; zero mutations.
 */
export function planTransferFeeUpdate(params: {
    parentTxId: string;
    oldTx: Transaction;
    updates: Partial<Transaction>;
    newType: Transaction['type'];
    mergedParentTx: Transaction;
    existingFeeTx: Transaction | null;
    newFeeDocId: string;
    categories?: CategoryRefLike[];
}): TransferFeeUpdatePlan {
    const {
        parentTxId,
        oldTx,
        updates,
        newType,
        mergedParentTx,
        existingFeeTx,
        newFeeDocId,
        categories = []
    } = params;

    const hasExistingFeeDoc = Boolean(existingFeeTx);
    const hasStaleParentFk = Boolean(
        oldTx.feeTransactionId ||
        (oldTx.feeAmount ?? 0) > 0 ||
        oldTx.feeCategory ||
        oldTx.feeCategoryId
    );

    const hasCategoryUpdate = 'feeCategory' in updates || 'feeCategoryId' in updates;
    const rawFeeCategory = 'feeCategory' in updates
        ? updates.feeCategory
        : (existingFeeTx?.category ?? oldTx.feeCategory);
    const rawFeeCategoryId = hasCategoryUpdate
        ? updates.feeCategoryId
        : (existingFeeTx?.categoryId ?? oldTx.feeCategoryId);

    let desiredFee = 0;
    let resolvedCategory = DEFAULT_TRANSFER_FEE_CATEGORY;
    let resolvedCategoryId: string | undefined;

    if (newType === 'transfer') {
        const rawFeeAmount = 'feeAmount' in updates
            ? updates.feeAmount
            : (existingFeeTx?.amount ?? 0);

        const validation = validateTransferFeeInput({
            rawFeeAmount,
            rawFeeCategory,
            rawFeeCategoryId,
            categories
        });
        if (!validation.isValid) {
            throw new Error(validation.errors.feeAmount || validation.errors.feeCategory || 'Invalid transfer fee.');
        }
        desiredFee = validation.feeAmount;
        resolvedCategory = validation.feeCategory || DEFAULT_TRANSFER_FEE_CATEGORY;
        resolvedCategoryId = validation.feeCategoryId;
    }

    // Case D: >0 -> 0 or transfer -> non-transfer (delete existing fee doc)
    if (hasExistingFeeDoc && existingFeeTx && desiredFee === 0) {
        return {
            action: 'delete_fee',
            parentFeePatch: null,
            clearParentFeeFields: true,
            feeToRevert: existingFeeTx
        };
    }

    // Case E: missing sibling + desired 0 with stale parent FK fields
    if (!hasExistingFeeDoc && desiredFee === 0 && hasStaleParentFk) {
        return {
            action: 'clear_stale_fk',
            parentFeePatch: null,
            clearParentFeeFields: true
        };
    }

    // Case A: 0 -> 0
    if (!hasExistingFeeDoc && desiredFee === 0) {
        return {
            action: 'noop',
            parentFeePatch: null,
            clearParentFeeFields: false
        };
    }

    // Case B: 0 -> >0
    if (!hasExistingFeeDoc && desiredFee > 0) {
        const createPlan = planTransferFeeCreate(
            {
                ...mergedParentTx,
                type: 'transfer',
                feeAmount: desiredFee,
                feeCategory: resolvedCategory,
                feeCategoryId: resolvedCategoryId
            },
            parentTxId,
            newFeeDocId,
            categories
        );

        return {
            action: 'create_fee',
            feeDocToCreate: createPlan.feeDoc || undefined,
            parentFeePatch: createPlan.parentPatch,
            deleteFeeCategoryIdField: Boolean(oldTx.feeCategoryId && !resolvedCategoryId),
            clearParentFeeFields: false,
            feeToApply: createPlan.feeDoc || undefined
        };
    }

    // Case C: >0 -> >0
    const oldFeeTx = existingFeeTx!;
    const preservedDetails = typeof oldFeeTx.transactionDetails === 'string' && oldFeeTx.transactionDetails.trim().length > 0;
    const preservedNote = typeof oldFeeTx.note === 'string' && oldFeeTx.note.trim().length > 0;
    const nextFeeDetails = preservedDetails ? undefined : buildTransferFeeDetails(mergedParentTx);
    const nextFeeNote = !preservedNote && typeof mergedParentTx.note === 'string' && mergedParentTx.note.trim().length > 0
        ? mergedParentTx.note
        : undefined;

    const feeDocPatch: Partial<Transaction> = {
        amount: desiredFee,
        category: resolvedCategory,
        ...(resolvedCategoryId ? { categoryId: resolvedCategoryId } : {}),
        account: mergedParentTx.account,
        ...(mergedParentTx.accountId ? { accountId: mergedParentTx.accountId } : {}),
        date: mergedParentTx.date,
        ...(nextFeeDetails !== undefined ? { transactionDetails: nextFeeDetails } : {}),
        ...(nextFeeNote !== undefined ? { note: nextFeeNote } : {})
    };

    const deleteFeeCategoryIdField = Boolean(
        !resolvedCategoryId && (oldFeeTx.categoryId || oldTx.feeCategoryId)
    );

    const feeTransactionId = oldTx.feeTransactionId || oldFeeTx.id || newFeeDocId;
    const parentFeePatch: Pick<Transaction, 'feeTransactionId' | 'feeAmount' | 'feeCategory' | 'feeCategoryId'> = {
        feeTransactionId,
        feeAmount: desiredFee,
        feeCategory: resolvedCategory,
        ...(resolvedCategoryId ? { feeCategoryId: resolvedCategoryId } : {})
    };

    const feeToApply: Transaction = {
        ...oldFeeTx,
        amount: desiredFee,
        category: resolvedCategory,
        categoryId: resolvedCategoryId,
        account: mergedParentTx.account,
        accountId: mergedParentTx.accountId,
        date: mergedParentTx.date
    };

    return {
        action: 'update_fee',
        feeDocPatch,
        deleteFeeCategoryIdField,
        parentFeePatch,
        clearParentFeeFields: false,
        feeToRevert: oldFeeTx,
        feeToApply
    };
}

/**
 * @purpose Plans symmetric atomic deletion across a triggering transfer/fee leg and its existing sibling,
 *          merging inverted account balance deltas while skipping missing siblings to prevent double-refunds.
 *
 * @primitive TransferFeeDeletePlan (Domain: EXP)
 * @invariant Only existing legs contribute to `deleteTransactionIds` and `accountDeltas`.
 * @sideEffects Pure planning; zero mutations.
 */
export function planTransferFeeDelete(params: {
    triggeringTxId: string;
    triggeringTx: Transaction;
    siblingTxId?: string;
    siblingTx?: Transaction | null;
    getAccountType: (accountId: string) => Account['type'] | undefined;
}): TransferFeeDeletePlan {
    const { triggeringTxId, triggeringTx, siblingTxId, siblingTx, getAccountType } = params;
    const deleteIds = new Set<string>([triggeringTxId]);
    const rawDeltas = new Map<string, number>();

    const mergeInverted = (tx: Transaction) => {
        const legDeltas = getTransactionAccountDeltas(tx, getAccountType, true);
        for (const [accId, delta] of legDeltas.entries()) {
            rawDeltas.set(accId, (rawDeltas.get(accId) || 0) + delta);
        }
    };

    mergeInverted(triggeringTx);

    if (siblingTx && siblingTxId && siblingTxId !== triggeringTxId) {
        deleteIds.add(siblingTxId);
        mergeInverted(siblingTx);
    }

    const accountDeltas = new Map<string, number>();
    for (const [accId, delta] of rawDeltas.entries()) {
        const rounded = roundCurrency2(delta);
        if (rounded !== 0) {
            accountDeltas.set(accId, rounded);
        }
    }

    return {
        deleteTransactionIds: Array.from(deleteIds),
        accountDeltas
    };
}

/**
 * @purpose Enforces structural immutability on Home updates targeting a linked transfer fee expense leg,
 *          permitting only `transactionDetails` and `note` edits while directing structural changes to the parent transfer.
 *
 * @primitive Transaction (Domain: EXP)
 * @invariant No-op when `!isTransferFeeLeg(oldTx)`. Rejects mutations to `type`, `amount` (>0.005),
 *            `accountId`, `category`, `categoryId`, `merchant`, local calendar `date`, `categorySplits` (>0),
 *            and all transfer-fee FK fields.
 * @sideEffects Pure assertion; throws Error on structural or FK mutation attempts.
 */
export function assertSafeTransferFeeTransactionUpdate(
    oldTx: Pick<
        Transaction,
        | 'type'
        | 'amount'
        | 'accountId'
        | 'category'
        | 'categoryId'
        | 'merchant'
        | 'date'
        | 'transferFeeParentId'
        | 'transferLegRole'
        | 'feeTransactionId'
        | 'feeAmount'
        | 'feeCategory'
        | 'feeCategoryId'
    >,
    updates: Partial<Transaction>
): void {
    if (!isTransferFeeLeg(oldTx)) {
        return;
    }

    if (updates.type !== undefined && updates.type !== oldTx.type) {
        throw new Error('Cannot change the transaction type of a linked transfer fee. Edit the parent transfer instead.');
    }
    if (updates.amount !== undefined && Math.abs(roundCurrency2(updates.amount) - roundCurrency2(oldTx.amount)) > 0.005) {
        throw new Error('Cannot change the amount of a linked transfer fee. Edit the parent transfer instead.');
    }
    if (updates.accountId !== undefined && (updates.accountId || '') !== (oldTx.accountId || '')) {
        throw new Error('Cannot change the account of a linked transfer fee. Edit the parent transfer instead.');
    }
    if (updates.category !== undefined && updates.category !== oldTx.category) {
        throw new Error('Cannot change the category of a linked transfer fee. Edit the parent transfer instead.');
    }
    if (updates.categoryId !== undefined && (updates.categoryId || '') !== (oldTx.categoryId || '')) {
        throw new Error('Cannot change the category of a linked transfer fee. Edit the parent transfer instead.');
    }
    if (updates.merchant !== undefined && (updates.merchant || '') !== (oldTx.merchant || '')) {
        throw new Error('Cannot change the merchant of a linked transfer fee.');
    }
    if (updates.date !== undefined) {
        const oldDate = toValidDate(oldTx.date);
        const newDate = toValidDate(updates.date);
        if (!oldDate || !newDate || toCalendarDateKey(oldDate) !== toCalendarDateKey(newDate)) {
            throw new Error('Cannot change the date of a linked transfer fee. Edit the parent transfer instead.');
        }
    }
    if (updates.categorySplits !== undefined && updates.categorySplits.length > 0) {
        throw new Error('Cannot convert a linked transfer fee into a split transaction.');
    }

    const fkFields = [
        'transferFeeParentId',
        'transferLegRole',
        'feeTransactionId',
        'feeAmount',
        'feeCategory',
        'feeCategoryId'
    ] as const;

    for (const field of fkFields) {
        if (field in updates && updates[field] !== oldTx[field]) {
            throw new Error('Cannot modify linked transfer fee metadata on a fee transaction.');
        }
    }
}
