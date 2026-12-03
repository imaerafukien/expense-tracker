/**
 * @purpose Deep In-Process Investment Event Lifecycle, 8-Decimal Units, Legacy Classification,
 *          History Projection, and Home Ledger Guardrail Engine (AGE-47).
 *          Centralizes pure validation, atomic create/edit/delete planning across holdings,
 *          leaf accounts, and reciprocal Home transactions, plus Migration Tier M1 legacy guards.
 *
 * @primitive InvestmentLedgerEngine (Domain: EXP)
 *
 * @invariant 1. Strict No Runtime Guess-Linking: missing FKs are never heuristically matched across collections.
 * @invariant 2. Holding quantity updates use deterministic 8-decimal rounding (roundQuantity8), never float increments.
 * @invariant 3. Legacy-linked logs (sourceAccountId without transactionId) mutate Holding + Log ONLY, never Account or Home.
 * @invariant 4. Transaction fees > 0 require a non-credit leaf account and emit a paired operating expense transaction.
 *
 * @sideEffects Pure calculations, classifications, and mutation plans; zero Firestore or DOM side effects.
 *
 * @whyNot Inline page or repository logic: Consolidating lifecycle math, legacy classification, and Home guardrails
 *         behind a single deep module ensures identical accounting conservation across UI previews, Firestore
 *         runTransaction adapters, Home SOA projections, and Node unit tests.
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
import { evaluateMathExpression, resolveNumericDraft } from './mathExpression.ts';
import {
    isTransactableLeafAccount,
    sanitizeText,
    validateDateString,
    validatePositiveAmount,
    type AccountRefLike,
    type CategoryRefLike,
    type ValidationResult
} from './validators.ts';
import { formatCurrency } from './formatters.ts';

/**
 * @purpose Default operating expense category assigned to investment transaction fees when none is specified.
 */
export const DEFAULT_INVESTMENT_FEE_CATEGORY = 'Transaction Fees';

/**
 * @purpose System categories excluded from operating expenses in categoryAggregation.ts that cannot be used as an operating fee category.
 */
export const RESERVED_NON_OPERATING_CATEGORIES = [
    'Investments',
    'Transfer',
    'Debt Repayment',
    'Debt / Receivable',
    'Account Receivable',
    'Subscription Escrow'
] as const;

/**
 * @purpose Maximum allowed monetary principal or valuation amount (PHP) for investment log entries.
 */
export const MAX_INVESTMENT_AMOUNT = 1_000_000_000;

/**
 * @purpose Maximum allowed unit/share quantity magnitude for investment log entries.
 */
export const MAX_INVESTMENT_QUANTITY = 1_000_000_000;

/**
 * @purpose Rounds a numeric monetary value to two decimal places and normalizes negative zero.
 *
 * @primitive CurrencyAmount (Domain: EXP)
 * @sideEffects Pure calculation; zero mutations.
 */
export function roundCurrency2(value: number): number {
    const rounded = Math.round(value * 100) / 100;
    return rounded === 0 ? 0 : rounded;
}

/**
 * @purpose Rounds a unit/share quantity to 8 decimal places (satoshi precision) and normalizes negative zero.
 *
 * @primitive AssetQuantity (Domain: EXP)
 * @invariant Eliminates IEEE-754 drift across repeated create/edit/delete cycles.
 * @sideEffects Pure calculation; zero mutations.
 */
export function roundQuantity8(value: number): number {
    const rounded = Number(value.toFixed(8));
    return rounded === 0 ? 0 : rounded;
}

/**
 * @purpose Formats a numeric quantity up to 8 decimal places without scientific notation and with trailing zeros trimmed.
 *
 * @primitive AssetQuantity (Domain: EXP)
 * @invariant Never emits scientific notation (e.g., 1e-7 -> "0.0000001", 1e-8 -> "0.00000001").
 * @sideEffects Pure formatting; zero mutations.
 */
export function formatQuantity8(value: number | null | undefined): string {
    if (value === null || value === undefined || !Number.isFinite(value)) {
        return '0';
    }
    const rounded = roundQuantity8(value);
    if (rounded === 0) return '0';
    return rounded
        .toFixed(8)
        .replace(/(\.\d*?[1-9])0+$/, '$1')
        .replace(/\.0+$/, '');
}

/**
 * @purpose Computes the implied PHP price per unit from a monetary principal and signed quantity delta.
 *
 * @primitive AssetQuantity (Domain: EXP)
 * @sideEffects Pure calculation; zero mutations.
 */
export function computeImpliedUnitPrice(
    amount: number,
    quantityDelta: number | null | undefined
): number | undefined {
    if (
        !quantityDelta ||
        !Number.isFinite(quantityDelta) ||
        Math.abs(quantityDelta) <= 0 ||
        !Number.isFinite(amount) ||
        amount <= 0
    ) {
        return undefined;
    }
    return roundCurrency2(amount / Math.abs(quantityDelta));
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
 * @purpose Parses a raw optional fee field or math expression into a finite numeric value, treating blank/null/undefined as 0.
 */
function parseOptionalFee(
    rawFee: string | number | null | undefined
): { isValid: boolean; error?: string; parsedFee: number } {
    if (rawFee === undefined || rawFee === null) {
        return { isValid: true, parsedFee: 0 };
    }
    let num: number;
    if (typeof rawFee === 'string') {
        const trimmed = rawFee.trim();
        if (trimmed === '') {
            return { isValid: true, parsedFee: 0 };
        }
        const evalRes = evaluateMathExpression(trimmed, { decimals: 2, allowNegative: true });
        if (!evalRes.ok) {
            if (evalRes.errorCode === 'DIV_ZERO') {
                return { isValid: false, error: 'Transaction fee cannot divide by zero.', parsedFee: 0 };
            }
            if (evalRes.errorCode === 'OVERFLOW') {
                return { isValid: false, error: 'Transaction fee cannot exceed ₱1,000,000,000.', parsedFee: 0 };
            }
            return { isValid: false, error: 'Please enter a valid numeric transaction fee.', parsedFee: 0 };
        }
        num = evalRes.value;
    } else if (typeof rawFee === 'number') {
        num = rawFee;
    } else {
        return { isValid: false, error: 'Please enter a valid numeric transaction fee.', parsedFee: 0 };
    }

    if (!Number.isFinite(num)) {
        return { isValid: false, error: 'Please enter a valid numeric transaction fee.', parsedFee: 0 };
    }
    if (num < 0) {
        return { isValid: false, error: 'Transaction fee cannot be negative.', parsedFee: 0 };
    }
    if (num > MAX_INVESTMENT_AMOUNT) {
        return { isValid: false, error: 'Transaction fee cannot exceed ₱1,000,000,000.', parsedFee: 0 };
    }
    return { isValid: true, parsedFee: roundCurrency2(num) };
}

/**
 * @purpose Parses a raw optional unsigned unit quantity input or math expression into an 8-decimal finite number or undefined when blank/zero.
 */
function parseOptionalQuantityMagnitude(
    rawQty: string | number | null | undefined
): { isValid: boolean; error?: string; parsedQty?: number } {
    if (rawQty === undefined || rawQty === null) {
        return { isValid: true, parsedQty: undefined };
    }
    let num: number;
    if (typeof rawQty === 'string') {
        const trimmed = rawQty.trim();
        if (trimmed === '') {
            return { isValid: true, parsedQty: undefined };
        }
        const evalRes = evaluateMathExpression(trimmed, { decimals: 8, allowNegative: true });
        if (!evalRes.ok) {
            if (evalRes.errorCode === 'DIV_ZERO') {
                return { isValid: false, error: 'Quantity / units cannot divide by zero.' };
            }
            if (evalRes.errorCode === 'OVERFLOW') {
                return { isValid: false, error: 'Quantity / units cannot exceed 1,000,000,000.' };
            }
            return { isValid: false, error: 'Please enter a valid numeric quantity / units.' };
        }
        num = evalRes.value;
    } else if (typeof rawQty === 'number') {
        num = rawQty;
    } else {
        return { isValid: false, error: 'Please enter a valid numeric quantity / units.' };
    }

    if (!Number.isFinite(num)) {
        return { isValid: false, error: 'Please enter a valid numeric quantity / units.' };
    }
    if (num < 0) {
        return { isValid: false, error: 'Quantity / units cannot be negative.' };
    }
    if (num > MAX_INVESTMENT_QUANTITY) {
        return { isValid: false, error: 'Quantity / units cannot exceed 1,000,000,000.' };
    }
    const rounded = roundQuantity8(num);
    if (rounded === 0) {
        return { isValid: true, parsedQty: undefined };
    }
    return { isValid: true, parsedQty: rounded };
}

/**
 * @purpose Safely parses a non-negative numeric string, expression, or number for live UI previews without throwing on partial input.
 */
function parsePreviewNumericValue(
    rawValue: string | number | null | undefined,
    decimals: 2 | 8 = 2
): number {
    const resolved = resolveNumericDraft(rawValue, { decimals, allowNegative: false });
    return resolved !== null && resolved > 0 ? resolved : 0;
}

/**
 * @purpose Classifies an InvestmentLog into its canonical Migration Tier M1 linkage state using persisted FKs only.
 *
 * @primitive InvestmentLogLinkageState (Domain: EXP)
 * @invariant Strictly deterministic from sourceAccountId and transactionId; never performs guess-linking.
 * @sideEffects Pure classification; zero mutations.
 */
export function classifyInvestmentLogLinkage(
    log: Pick<InvestmentLog, 'sourceAccountId' | 'transactionId'>
): InvestmentLogLinkageState {
    if (log.sourceAccountId && log.transactionId) {
        return 'bidirectionally_linked';
    }
    if (log.sourceAccountId && !log.transactionId) {
        return 'legacy_linked';
    }
    return 'holding_only';
}

/**
 * @purpose Determines whether a Home Transaction has a modern bidirectional InvestmentLog foreign key.
 *
 * @primitive Transaction (Domain: EXP)
 * @sideEffects Pure predicate; zero mutations.
 */
export function isInvestmentLinkedTransaction(
    tx: Pick<Transaction, 'investmentLogId'> | null | undefined
): boolean {
    return Boolean(tx?.investmentLogId);
}

/**
 * @purpose Determines whether a Home Transaction is a pre-AGE-47 legacy 'Investments' row lacking an investmentLogId FK.
 *
 * @primitive Transaction (Domain: EXP)
 * @sideEffects Pure predicate; zero mutations.
 */
export function isLegacyHomeInvestmentTransaction(
    tx: Pick<Transaction, 'category' | 'investmentLogId'> | null | undefined
): boolean {
    return Boolean(tx && tx.category === 'Investments' && !tx.investmentLogId);
}

/**
 * @purpose Determines whether a Home Transaction represents a modern or legacy investment entry whose structural fields are protected.
 *
 * @primitive Transaction (Domain: EXP)
 * @sideEffects Pure predicate; zero mutations.
 */
export function isInvestmentProtectedTransaction(
    tx: Pick<Transaction, 'category' | 'investmentLogId'> | null | undefined
): boolean {
    return isInvestmentLinkedTransaction(tx) || isLegacyHomeInvestmentTransaction(tx);
}

/**
 * @purpose Formats deterministic Home SOA Transaction Details strings for principal and fee legs of an investment event.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant Formats fractional units with formatQuantity8 to prevent scientific notation.
 * @sideEffects Pure formatting; zero mutations.
 */
export function formatInvestmentTransactionDetails(params: {
    type: 'contribution' | 'withdrawal' | 'dividend';
    holdingName: string;
    holdingSymbol?: string;
    quantityDelta?: number;
    legRole: 'principal' | 'fee';
}): string {
    if (params.legRole === 'fee') {
        return `Fee · ${params.holdingName}`;
    }
    const verb = params.type === 'contribution'
        ? 'Contribution'
        : params.type === 'dividend'
            ? 'Dividend'
            : 'Withdrawal';
    if (params.quantityDelta && params.quantityDelta !== 0) {
        const sign = params.quantityDelta > 0 ? '+' : '-';
        const unitLabel = params.holdingSymbol?.trim() || 'units';
        return `${verb} · ${sign}${formatQuantity8(Math.abs(params.quantityDelta))} ${unitLabel}`;
    }
    return verb;
}

/**
 * @purpose Raw input contract for validating an investment log event from UI forms or service callers.
 */
export interface RawInvestmentLogInput {
    userId: string;
    holdingId: string;
    holdingName: string;
    type: 'contribution' | 'withdrawal' | 'dividend' | 'valuation_update';
    amount: string | number;
    fee?: string | number | null;
    feeCategory?: string | null;
    feeCategoryId?: string | null;
    sourceAccountId?: string | null;
    sourceAccountName?: string | null;
    accountType?: AccountType;
    quantityDelta?: string | number | null;
    reinvestIntoValue?: boolean | null;
    date: string | Date;
    note?: string | null;
}

/**
 * @purpose Optional reference context used to validate leaf-account rules, fee categories, and unit bounds.
 */
export interface InvestmentLogValidationContext {
    accounts?: AccountRefLike[];
    categories?: CategoryRefLike[];
    currentHolding?: Pick<InvestmentHolding, 'quantity' | 'currentValue' | 'totalInvested'>;
    previousLog?: Pick<InvestmentLog, 'quantityDelta' | 'type' | 'sourceAccountId' | 'transactionId' | 'fee'>;
}

/**
 * @purpose Sanitized, validated investment log parameters ready for deterministic accounting plan generation.
 */
export interface SanitizedInvestmentLogInput {
    userId: string;
    holdingId: string;
    holdingName: string;
    type: 'contribution' | 'withdrawal' | 'dividend' | 'valuation_update';
    amount: number;
    fee: number;
    feeCategory?: string;
    feeCategoryId?: string;
    sourceAccountId?: string;
    sourceAccountName?: string;
    accountType?: AccountType;
    quantityDelta?: number;
    unitPrice?: number;
    reinvestIntoValue: boolean;
    date: Date;
    note?: string;
}

/**
 * @purpose Resolves a raw fee category name or ID against the user's expense categories, defaulting to 'Transaction Fees' and flagging reserved non-operating categories.
 *
 * @primitive Category (Domain: EXP)
 * @invariant Never resolves to an income category; flags any category in RESERVED_NON_OPERATING_CATEGORIES.
 * @sideEffects Pure lookup; zero mutations.
 */
export function resolveInvestmentFeeCategory(
    rawCategory?: string | null,
    rawCategoryId?: string | null,
    categories: CategoryRefLike[] = []
): { feeCategory: string; feeCategoryId?: string; isReservedNonOperating: boolean } {
    const trimmedCategoryId = rawCategoryId?.trim() || '';
    const trimmedCategory = sanitizeText(rawCategory, 100);
    const lookupName = (trimmedCategory || DEFAULT_INVESTMENT_FEE_CATEGORY).trim().toLowerCase();

    const expenseCategories = categories.filter(c => c.type === 'expense');
    const matched =
        (trimmedCategoryId ? expenseCategories.find(c => c.id === trimmedCategoryId) : undefined) ||
        (trimmedCategory ? expenseCategories.find(c => c.id === trimmedCategory) : undefined) ||
        expenseCategories.find(c => c.name.trim().toLowerCase() === lookupName);

    const isNonExpenseId = Boolean(
        trimmedCategoryId && categories.some(c => c.id === trimmedCategoryId && c.type !== 'expense')
    );

    const feeCategory = matched?.name || trimmedCategory || DEFAULT_INVESTMENT_FEE_CATEGORY;
    const feeCategoryId = matched?.id || (!isNonExpenseId && trimmedCategoryId ? trimmedCategoryId : undefined);
    const isReservedNonOperating = RESERVED_NON_OPERATING_CATEGORIES.some(
        reserved => reserved.toLowerCase() === feeCategory.trim().toLowerCase()
    );

    return {
        feeCategory,
        feeCategoryId,
        isReservedNonOperating
    };
}

/**
 * @purpose Validates and sanitizes raw investment log inputs, enforcing principal bounds, fee guards,
 *          8-decimal unit quantity bounds, DRIP reinvest constraints, and leaf-account double-entry invariants.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant 1. Rejects fee > 0 when sourceAccountId is empty; rejects fee > amount on 'withdrawal' and 'dividend'.
 * @invariant 2. Rejects parent group headers and credit card accounts when context.accounts is provided.
 * @invariant 3. Rejects negative quantityDelta input and enforces non-negative holding units after delta application.
 * @invariant 4. Rejects reinvestIntoValue === true on non-dividend or linked cash-account events.
 * @sideEffects Pure validation; zero mutations.
 */
export function validateInvestmentLogInput(
    input: RawInvestmentLogInput,
    context: InvestmentLogValidationContext = {}
): ValidationResult<SanitizedInvestmentLogInput> {
    const errors: Record<string, string> = {};

    const cleanUserId = sanitizeText(input.userId, 128);
    if (!cleanUserId) {
        errors.userId = 'User ID is required.';
    }

    const cleanHoldingId = sanitizeText(input.holdingId, 128);
    if (!cleanHoldingId) {
        errors.holdingId = 'Investment holding is required.';
    }

    const cleanHoldingName = sanitizeText(input.holdingName, 150) || 'Holding';

    const validTypes = ['contribution', 'withdrawal', 'dividend', 'valuation_update'] as const;
    if (!validTypes.includes(input.type)) {
        errors.type = 'Invalid investment event type.';
    }

    let parsedAmount: number | undefined;
    if (input.type === 'valuation_update') {
        if (
            input.amount === undefined ||
            input.amount === null ||
            (typeof input.amount === 'string' && !input.amount.trim())
        ) {
            errors.amount = 'Valuation amount is required.';
        } else {
            let num = NaN;
            if (typeof input.amount === 'number') {
                num = input.amount;
            } else {
                const evalRes = evaluateMathExpression(input.amount, { decimals: 2, allowNegative: true });
                if (!evalRes.ok) {
                    if (evalRes.errorCode === 'DIV_ZERO') {
                        errors.amount = 'Valuation amount cannot divide by zero.';
                    } else if (evalRes.errorCode === 'OVERFLOW') {
                        errors.amount = 'Valuation amount cannot exceed ₱1,000,000,000.';
                    } else {
                        errors.amount = 'Please enter a valid numeric valuation amount.';
                    }
                } else {
                    num = evalRes.value;
                }
            }
            if (!errors.amount) {
                if (!Number.isFinite(num)) {
                    errors.amount = 'Please enter a valid numeric valuation amount.';
                } else if (num < 0) {
                    errors.amount = 'Valuation amount cannot be negative.';
                } else if (num > MAX_INVESTMENT_AMOUNT) {
                    errors.amount = 'Valuation amount cannot exceed ₱1,000,000,000.';
                } else {
                    parsedAmount = roundCurrency2(num);
                }
            }
        }
    } else {
        const amountCheck = validatePositiveAmount(input.amount, 'Amount');
        if (!amountCheck.isValid) {
            errors.amount = amountCheck.error!;
        } else {
            parsedAmount = amountCheck.parsedAmount!;
        }
    }

    const feeCheck = parseOptionalFee(input.fee);
    if (!feeCheck.isValid) {
        errors.fee = feeCheck.error!;
    } else if (input.type === 'valuation_update' && feeCheck.parsedFee > 0) {
        errors.fee = 'Valuation updates cannot include a transaction fee.';
    }

    let parsedDate: Date | undefined;
    if (input.date instanceof Date) {
        if (isNaN(input.date.getTime())) {
            errors.date = 'Please provide a valid calendar date.';
        } else {
            parsedDate = input.date;
        }
    } else {
        const dateCheck = validateDateString(input.date, 'Date');
        if (!dateCheck.isValid) {
            errors.date = dateCheck.error!;
        } else {
            parsedDate = dateCheck.parsedDate!;
        }
    }

    const rawAccountId = input.sourceAccountId?.trim() || '';
    const hasAccount = rawAccountId.length > 0;
    let resolvedAccountName: string | undefined;
    let resolvedAccountType: AccountType | undefined;

    if (!hasAccount) {
        if (!errors.fee && feeCheck.isValid && feeCheck.parsedFee > 0 && input.type !== 'valuation_update') {
            errors.fee = 'Double-Entry Invariant Violation: Cannot record a transaction fee without a linked leaf account.';
        }
    } else if (input.type === 'valuation_update') {
        errors.sourceAccountId = 'Valuation updates cannot be linked to an account.';
    } else if (context.accounts !== undefined) {
        const matchedAccount = context.accounts.find(a => a.id === rawAccountId);
        if (!matchedAccount) {
            errors.sourceAccountId = 'Selected leaf account was not found.';
        } else if (!isTransactableLeafAccount(matchedAccount, context.accounts)) {
            errors.sourceAccountId = 'Double-Entry Invariant Violation: Cannot link investment log to an account group header. Select a leaf account.';
        } else if (matchedAccount.type === 'credit') {
            errors.sourceAccountId = 'Credit card liability accounts cannot be linked to investment capital events. Select a bank, wallet, or cash leaf account.';
        } else {
            resolvedAccountName = matchedAccount.name;
            resolvedAccountType = matchedAccount.type;
        }
    } else {
        if (input.accountType === 'credit') {
            errors.sourceAccountId = 'Credit card liability accounts cannot be linked to investment capital events. Select a bank, wallet, or cash leaf account.';
        }
        resolvedAccountName = sanitizeText(input.sourceAccountName, 120) || undefined;
        resolvedAccountType = input.accountType;
    }

    if (
        (input.type === 'withdrawal' || input.type === 'dividend') &&
        !errors.amount &&
        !errors.fee &&
        parsedAmount !== undefined &&
        feeCheck.parsedFee > parsedAmount
    ) {
        errors.fee = `Transaction fee (₱${feeCheck.parsedFee.toFixed(2)}) cannot exceed the ${input.type} amount (₱${parsedAmount.toFixed(2)}).`;
    }

    // Quantity / Units validation
    const qtyCheck = parseOptionalQuantityMagnitude(input.quantityDelta);
    let signedQuantityDelta: number | undefined;
    if (!qtyCheck.isValid) {
        errors.quantityDelta = qtyCheck.error!;
    } else if (qtyCheck.parsedQty !== undefined) {
        if (input.type === 'valuation_update') {
            errors.quantityDelta = 'Valuation updates cannot change holding units.';
        } else {
            signedQuantityDelta = input.type === 'withdrawal'
                ? roundQuantity8(-qtyCheck.parsedQty)
                : qtyCheck.parsedQty;
        }
    }

    if (!errors.quantityDelta && context.currentHolding) {
        const baseline = roundQuantity8(
            (context.currentHolding.quantity ?? 0) - (context.previousLog?.quantityDelta ?? 0)
        );
        const projected = roundQuantity8(baseline + (signedQuantityDelta ?? 0));
        if (projected < -1e-9) {
            if (context.previousLog) {
                errors.quantityDelta = `Updated quantity would reduce holding units below 0 (available: ${formatQuantity8(Math.max(0, baseline))}).`;
            } else if (signedQuantityDelta !== undefined) {
                errors.quantityDelta = `Withdrawal quantity (${formatQuantity8(Math.abs(signedQuantityDelta))}) exceeds available holding units (${formatQuantity8(context.currentHolding.quantity ?? 0)}).`;
            }
        }
    }

    // DRIP / staking reinvestIntoValue guard
    if (input.reinvestIntoValue === true) {
        if (input.type !== 'dividend') {
            errors.reinvestIntoValue = 'Only dividend events can be marked as reinvested into holding value.';
        } else if (hasAccount) {
            errors.reinvestIntoValue = "Reinvested dividends (DRIP/staking) stay inside the holding and cannot also be deposited into a linked cash account. Select '-- No Account Sync --'.";
        }
    }

    let resolvedFeeCategory: string | undefined;
    let resolvedFeeCategoryId: string | undefined;
    if (feeCheck.isValid && feeCheck.parsedFee > 0 && input.type !== 'valuation_update') {
        const feeCat = resolveInvestmentFeeCategory(
            input.feeCategory,
            input.feeCategoryId,
            context.categories || []
        );
        if (feeCat.isReservedNonOperating) {
            errors.feeCategory = `"${feeCat.feeCategory}" is a reserved non-operating category and cannot be used for transaction fees.`;
        } else {
            resolvedFeeCategory = feeCat.feeCategory;
            resolvedFeeCategoryId = feeCat.feeCategoryId;
        }
    } else if (input.feeCategory && input.feeCategory.trim()) {
        const feeCat = resolveInvestmentFeeCategory(
            input.feeCategory,
            input.feeCategoryId,
            context.categories || []
        );
        if (feeCat.isReservedNonOperating) {
            errors.feeCategory = `"${feeCat.feeCategory}" is a reserved non-operating category and cannot be used for transaction fees.`;
        }
    }

    if (Object.keys(errors).length > 0 || parsedAmount === undefined || !parsedDate) {
        return { isValid: false, errors };
    }

    const cleanNote = sanitizeText(input.note, 255) || undefined;
    const unitPrice = signedQuantityDelta !== undefined
        ? computeImpliedUnitPrice(parsedAmount, signedQuantityDelta)
        : undefined;
    const reinvestIntoValue = input.type === 'dividend' && !hasAccount && input.reinvestIntoValue === true;

    return {
        isValid: true,
        errors: {},
        sanitizedData: {
            userId: cleanUserId,
            holdingId: cleanHoldingId,
            holdingName: cleanHoldingName,
            type: input.type,
            amount: parsedAmount,
            fee: feeCheck.parsedFee,
            feeCategory: resolvedFeeCategory,
            feeCategoryId: resolvedFeeCategoryId,
            sourceAccountId: hasAccount ? rawAccountId : undefined,
            sourceAccountName: hasAccount ? resolvedAccountName : undefined,
            accountType: hasAccount ? resolvedAccountType : undefined,
            quantityDelta: signedQuantityDelta,
            unitPrice,
            reinvestIntoValue,
            date: parsedDate,
            note: cleanNote
        }
    };
}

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
 * @purpose Backward-compatible accounting plan interface consumed by computeInvestmentLogPlan.
 */
export interface InvestmentLogAccountingPlan {
    logPayload: Omit<InvestmentLog, 'id' | 'createdAt'>;
    holdingDelta: {
        mode: 'increment' | 'set' | 'none';
        totalInvestedDelta: number;
        currentValueDelta: number;
        newCurrentValue?: number;
    };
    accountDelta: {
        accountId?: string;
        accountName?: string;
        principalDelta: number;
        feeDelta: number;
        netBalanceDelta: number;
    };
    ledgerTransactions: PlannedLedgerTransaction[];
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
    holdingDelta: InvestmentLogAccountingPlan['holdingDelta'];
    holdingUpdate: PlannedHoldingUpdate;
    accountDelta: InvestmentLogAccountingPlan['accountDelta'];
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

    let holdingDelta: InvestmentLogAccountingPlan['holdingDelta'];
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
    let accountDelta: InvestmentLogAccountingPlan['accountDelta'] = {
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
 * @purpose Backward-compatible wrapper preserving the legacy computeInvestmentLogPlan contract.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @sideEffects Pure planning calculation; zero mutations.
 */
export function computeInvestmentLogPlan(
    sanitized: SanitizedInvestmentLogInput
): InvestmentLogAccountingPlan {
    const plan = planInvestmentLogCreate(sanitized, {
        name: sanitized.holdingName,
        totalInvested: 0,
        currentValue: 0
    });
    return {
        logPayload: plan.logPayload,
        holdingDelta: plan.holdingDelta,
        accountDelta: plan.accountDelta,
        ledgerTransactions: plan.ledgerTransactions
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
    legacyNotice?: InvestmentLegacyNotice;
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
 *          strictly enforcing Migration Tier M1 legacy-linked guardrails and zero float/balance drift.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant 1. Valuation updates cannot be edited in-place.
 * @invariant 2. Legacy-linked logs (L2) block changing sourceAccountId, type, or fee and emit zero account/tx mutations.
 * @invariant 3. Reconciles fee 0 <-> >0, account swaps A -> B, event type flips, and link <-> unlink conservation.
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

    if (previousLinkageState === 'legacy_linked') {
        if ((newSanitized.sourceAccountId || '') !== (oldLog.sourceAccountId || '')) {
            throw new Error(
                'Cannot change or unlink the linked account on a pre-upgrade legacy investment event. Keep the current account to update holding figures, or delete and re-record cleanly.'
            );
        }
        if (newSanitized.type !== oldLog.type) {
            throw new Error(
                'Cannot change the event type on a pre-upgrade legacy investment event. Delete and re-record cleanly instead.'
            );
        }
        if (Math.abs(roundCurrency2(newSanitized.fee) - roundCurrency2(oldLog.fee || 0)) >= 0.01) {
            throw new Error(
                'Cannot modify the transaction fee on a pre-upgrade legacy investment event because its Home fee transaction is not linked.'
            );
        }

        const holdingUpdate = computeNetHoldingUpdateForEdit(
            oldEff,
            {
                type: newSanitized.type,
                amount: newSanitized.amount,
                quantityDelta: newSanitized.quantityDelta,
                reinvestIntoValue: false
            },
            currentHolding
        );

        const logUpdates: Partial<Omit<InvestmentLog, 'id' | 'createdAt'>> = {
            holdingName,
            amount: roundCurrency2(newSanitized.amount),
            quantityDelta: newSanitized.quantityDelta,
            unitPrice: newSanitized.unitPrice,
            date: newSanitized.date,
            note: newSanitized.note
        };

        const logClearFields: string[] = [];
        for (const field of ['quantityDelta', 'unitPrice', 'note'] as const) {
            if (oldLog[field] !== undefined && logUpdates[field] === undefined) {
                logClearFields.push(field);
            }
        }

        return {
            previousLinkageState,
            nextLinkageState: 'legacy_linked',
            logUpdates,
            logClearFields,
            holdingUpdate,
            accountDeltas: [],
            txMutations: [],
            legacyNotice: {
                code: 'LEGACY_LINKED_EDIT',
                severity: 'warning',
                title: 'Legacy Linked Event Updated',
                message: 'Holding figures were updated, but your bank account balance and pre-upgrade Home transaction were left untouched. Adjust the old Home row separately if the cash amount changed.'
            }
        };
    }

    // Branch 2: holding_only or bidirectionally_linked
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

    if (linkageState === 'legacy_linked') {
        return {
            linkageState,
            holdingUpdate,
            deleteTransactionIds: [],
            affectsHoldingValue,
            legacyNotice: {
                code: 'LEGACY_LINKED_DELETE',
                severity: 'warning',
                title: 'Legacy Linked Event Deleted',
                message: 'Holding figures were reversed, while your bank account balance and pre-upgrade Home transaction were preserved to prevent double-refund.'
            }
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

/**
 * @purpose Filter and sort criteria for projecting per-holding or portfolio-wide investment event history.
 */
export interface InvestmentHistoryFilters {
    holdingId?: string;
    eventTypes?: Array<InvestmentLog['type']>;
    linkageStates?: InvestmentLogLinkageState[];
    searchQuery?: string;
    sortOrder?: 'desc' | 'asc';
}

/**
 * @purpose UI-ready projected history row including linkage classification, unit economics, capabilities, and legacy notices.
 */
export interface ProjectedInvestmentHistoryItem {
    log: InvestmentLog;
    id: string;
    holdingId: string;
    holdingName: string;
    holdingSymbol?: string;
    holdingExists: boolean;
    type: InvestmentLog['type'];
    typeLabel: 'Contribution' | 'Dividend' | 'Withdrawal' | 'Valuation Update';
    amount: number;
    fee: number;
    feeCategory?: string;
    netCashAmount: number | null;
    quantityDelta?: number;
    quantityFormatted?: string;
    impliedUnitPrice?: number;
    reinvestIntoValue: boolean;
    previousCurrentValue?: number;
    date: Date;
    createdAt?: Date;
    sourceAccountId?: string;
    sourceAccountName?: string;
    linkageState: InvestmentLogLinkageState;
    syncBadgeLabel: 'Synced to Home' | 'Legacy Sync' | 'Holding Only' | 'Valuation';
    isLatestValueAffectingLog: boolean;
    capabilities: {
        canEdit: boolean;
        canEditAccountLink: boolean;
        canEditType: boolean;
        canEditFee: boolean;
        canDelete: boolean;
        deleteReversesAccount: boolean;
        deleteReversesHoldingValue: boolean;
        editDisabledReason?: string;
    };
    legacyNotice?: InvestmentLegacyNotice;
}

/**
 * @purpose Deterministic descending comparator for InvestmentLog entries (date DESC -> createdAt DESC -> id DESC).
 */
function compareInvestmentLogsDesc(a: InvestmentLog, b: InvestmentLog): number {
    const aDate = toValidDate(a.date)?.getTime() ?? 0;
    const bDate = toValidDate(b.date)?.getTime() ?? 0;
    if (bDate !== aDate) return bDate - aDate;
    const aCreated = toValidDate(a.createdAt)?.getTime() ?? aDate;
    const bCreated = toValidDate(b.createdAt)?.getTime() ?? bDate;
    if (bCreated !== aCreated) return bCreated - aCreated;
    return (b.id || '').localeCompare(a.id || '');
}

/**
 * @purpose Returns the document ID of the strictly newest value-affecting log in a holding's log array,
 *          ensuring valuation_update reversals only alter holding.currentValue when not superseded.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant Evaluates contribution, withdrawal, valuation_update, and reinvested dividend logs ordered by date DESC, createdAt DESC, id DESC.
 * @sideEffects Pure lookup; zero mutations.
 */
export function findLatestValueAffectingLogId(logs: InvestmentLog[]): string | undefined {
    const valueAffecting = logs
        .filter(
            l =>
                l.type === 'contribution' ||
                l.type === 'withdrawal' ||
                l.type === 'valuation_update' ||
                (l.type === 'dividend' && l.reinvestIntoValue === true)
        )
        .sort(compareInvestmentLogsDesc);
    return valueAffecting[0]?.id || undefined;
}

/**
 * @purpose Projects raw InvestmentLog entries into a filtered, deterministically sorted history view with capability flags
 *          and pre-filter latest-value-affecting classification.
 *
 * @primitive ProjectedInvestmentHistoryItem (Domain: EXP)
 * @invariant Computes isLatestValueAffectingLog across all logs per holding BEFORE applying user filters.
 * @sideEffects Pure projection; zero mutations.
 */
export function projectInvestmentHistory(
    logs: InvestmentLog[],
    holdings: InvestmentHolding[],
    filters: InvestmentHistoryFilters = {}
): ProjectedInvestmentHistoryItem[] {
    const holdingById = new Map<string, InvestmentHolding>();
    for (const h of holdings) {
        if (h.id) holdingById.set(h.id, h);
    }

    // Determine strictly latest value-affecting log per holding BEFORE filters
    const latestValueLogIdByHolding = new Map<string, string>();
    const logsByHolding = new Map<string, InvestmentLog[]>();
    for (const log of logs) {
        const list = logsByHolding.get(log.holdingId) || [];
        list.push(log);
        logsByHolding.set(log.holdingId, list);
    }

    for (const [holdingId, hLogs] of logsByHolding.entries()) {
        const latestId = findLatestValueAffectingLogId(hLogs);
        if (latestId) {
            latestValueLogIdByHolding.set(holdingId, latestId);
        }
    }

    const sortOrder = filters.sortOrder ?? 'desc';
    const sorted = [...logs].sort((a, b) => (sortOrder === 'asc' ? -compareInvestmentLogsDesc(a, b) : compareInvestmentLogsDesc(a, b)));

    const projected: ProjectedInvestmentHistoryItem[] = [];
    const searchLower = filters.searchQuery?.trim().toLowerCase() || '';

    for (const log of sorted) {
        if (filters.holdingId && log.holdingId !== filters.holdingId) {
            continue;
        }
        if (filters.eventTypes && filters.eventTypes.length > 0 && !filters.eventTypes.includes(log.type)) {
            continue;
        }

        const linkageState = classifyInvestmentLogLinkage(log);
        if (filters.linkageStates && filters.linkageStates.length > 0 && !filters.linkageStates.includes(linkageState)) {
            continue;
        }

        const holding = holdingById.get(log.holdingId);
        const holdingExists = Boolean(holding);
        const holdingName = holding?.name || log.holdingName || 'Holding';
        const holdingSymbol = holding?.symbol;

        if (searchLower) {
            const haystack = [
                holdingName,
                holdingSymbol || '',
                log.note || '',
                log.sourceAccountName || '',
                log.feeCategory || '',
                log.type
            ].join(' ').toLowerCase();
            if (!haystack.includes(searchLower)) {
                continue;
            }
        }

        const isValuation = log.type === 'valuation_update';
        const typeLabel: ProjectedInvestmentHistoryItem['typeLabel'] =
            log.type === 'contribution'
                ? 'Contribution'
                : log.type === 'dividend'
                    ? 'Dividend'
                    : log.type === 'withdrawal'
                        ? 'Withdrawal'
                        : 'Valuation Update';

        const syncBadgeLabel: ProjectedInvestmentHistoryItem['syncBadgeLabel'] = isValuation
            ? 'Valuation'
            : linkageState === 'bidirectionally_linked'
                ? 'Synced to Home'
                : linkageState === 'legacy_linked'
                    ? 'Legacy Sync'
                    : 'Holding Only';

        const amount = roundCurrency2(log.amount || 0);
        const fee = isValuation ? 0 : roundCurrency2(log.fee || 0);
        const netCashAmount = isValuation || !log.sourceAccountId
            ? null
            : log.type === 'contribution'
                ? roundCurrency2(-(amount + fee))
                : roundCurrency2(amount - fee);

        const isLatestValueAffectingLog = Boolean(
            log.id && latestValueLogIdByHolding.get(log.holdingId) === log.id
        );

        const deleteReversesHoldingValue = isValuation
            ? Boolean(
                holding &&
                isLatestValueAffectingLog &&
                typeof log.previousCurrentValue === 'number' &&
                Number.isFinite(log.previousCurrentValue) &&
                Math.abs(roundCurrency2(holding.currentValue || 0) - amount) < 0.01
            )
            : log.type === 'contribution' || log.type === 'withdrawal'
                ? holdingExists
                : holdingExists && Boolean(log.reinvestIntoValue);

        const quantityFormatted =
            log.quantityDelta !== undefined && log.quantityDelta !== 0
                ? `${log.quantityDelta > 0 ? '+' : '-'}${formatQuantity8(Math.abs(log.quantityDelta))}`
                : undefined;

        const impliedUnitPrice = log.unitPrice ?? computeImpliedUnitPrice(amount, log.quantityDelta);

        const legacyNotice: InvestmentLegacyNotice | undefined =
            !isValuation && linkageState === 'legacy_linked'
                ? {
                    code: 'LEGACY_LINKED_LOG',
                    severity: 'info',
                    title: 'Pre-Upgrade Legacy Sync',
                    message: 'This event was recorded before bidirectional Home sync. Editing or deleting it updates the holding only and leaves your bank balance and old Home transaction untouched.'
                }
                : undefined;

        const editDisabledReason = isValuation
            ? 'Valuation updates are point-in-time snapshots and cannot be edited. Record a new valuation update instead.'
            : !holdingExists
                ? 'The parent holding for this event no longer exists.'
                : undefined;

        projected.push({
            log,
            id: log.id || '',
            holdingId: log.holdingId,
            holdingName,
            holdingSymbol,
            holdingExists,
            type: log.type,
            typeLabel,
            amount,
            fee,
            feeCategory: log.feeCategory,
            netCashAmount,
            quantityDelta: log.quantityDelta,
            quantityFormatted,
            impliedUnitPrice,
            reinvestIntoValue: Boolean(log.reinvestIntoValue),
            previousCurrentValue: log.previousCurrentValue,
            date: toValidDate(log.date) || new Date(),
            createdAt: toValidDate(log.createdAt) ?? undefined,
            sourceAccountId: log.sourceAccountId,
            sourceAccountName: log.sourceAccountName,
            linkageState,
            syncBadgeLabel,
            isLatestValueAffectingLog,
            capabilities: {
                canEdit: !isValuation && holdingExists,
                canEditAccountLink: !isValuation && linkageState !== 'legacy_linked',
                canEditType: !isValuation && linkageState !== 'legacy_linked',
                canEditFee: !isValuation && linkageState !== 'legacy_linked',
                canDelete: true,
                deleteReversesAccount: !isValuation && linkageState === 'bidirectionally_linked',
                deleteReversesHoldingValue,
                ...(editDisabledReason ? { editDisabledReason } : {})
            },
            ...(legacyNotice ? { legacyNotice } : {})
        });
    }

    return projected;
}

/**
 * @purpose Live net-impact preview model for the Log Event modal summary callout across cash, fee, and unit dimensions.
 */
export interface InvestmentLogNetPreview {
    hasAccount: boolean;
    principalAmount: number;
    feeAmount: number;
    netAccountAmount: number;
    direction: 'outflow' | 'inflow' | 'none';
    summaryText: string;
    detailText: string;
    quantityDelta?: number;
    impliedUnitPrice?: number;
    unitPreviewText?: string;
}

/**
 * @purpose Formats the live net-impact preview banner text, account cash deltas, and optional 8-decimal unit preview for the Log Event modal.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant Preserves exact summaryText and detailText for non-reinvested events when quantityDelta and reinvestIntoValue are omitted.
 * @sideEffects Pure calculation; zero mutations.
 */
export function formatInvestmentLogNetPreview(params: {
    type: 'contribution' | 'withdrawal' | 'dividend';
    amount: string | number;
    fee?: string | number | null;
    accountName?: string | null;
    feeCategory?: string | null;
    quantityDelta?: string | number | null;
    holdingSymbol?: string | null;
    reinvestIntoValue?: boolean;
}): InvestmentLogNetPreview {
    const cleanAccountName = sanitizeText(params.accountName, 120);
    const hasAccount = cleanAccountName.length > 0;
    const principalAmount = roundCurrency2(parsePreviewNumericValue(params.amount, 2));
    const feeAmount = hasAccount ? roundCurrency2(parsePreviewNumericValue(params.fee, 2)) : 0;
    const cleanFeeCategory = sanitizeText(params.feeCategory, 100) || DEFAULT_INVESTMENT_FEE_CATEGORY;

    const rawQty = roundQuantity8(parsePreviewNumericValue(params.quantityDelta, 8));
    const signedQty = rawQty > 0
        ? (params.type === 'withdrawal' ? roundQuantity8(-rawQty) : rawQty)
        : undefined;
    const impliedUnitPrice = signedQty !== undefined
        ? computeImpliedUnitPrice(principalAmount, signedQty)
        : undefined;
    const trimmedSymbol = params.holdingSymbol?.trim() || '';
    const unitLabel = trimmedSymbol || 'units';
    const priceSuffix = impliedUnitPrice !== undefined
        ? ` • Implied price: ${formatCurrency(impliedUnitPrice)}/${trimmedSymbol || 'unit'}`
        : '';
    const unitPreviewText = signedQty !== undefined
        ? `${signedQty > 0 ? '+' : '-'}${formatQuantity8(Math.abs(signedQty))} ${unitLabel}${priceSuffix}`
        : undefined;

    const unitExtra = {
        ...(signedQty !== undefined ? { quantityDelta: signedQty } : {}),
        ...(impliedUnitPrice !== undefined ? { impliedUnitPrice } : {}),
        ...(unitPreviewText !== undefined ? { unitPreviewText } : {})
    };

    if (!hasAccount) {
        if (params.type === 'dividend' && params.reinvestIntoValue) {
            return {
                hasAccount: false,
                principalAmount,
                feeAmount: 0,
                netAccountAmount: 0,
                direction: 'none',
                summaryText: 'Reinvested dividend (+Holding Value, no bank sync)',
                detailText: 'Reinvested dividend (DRIP / staking) increases holding value without altering any cash account.',
                ...unitExtra
            };
        }

        return {
            hasAccount: false,
            principalAmount,
            feeAmount: 0,
            netAccountAmount: 0,
            direction: 'none',
            summaryText: 'Holding-only update (no account or fee sync)',
            detailText:
                'Best for historical backfills or untracked accounts. No bank balance or ledger transaction is recorded (log standalone fees via Home → Add Transaction).',
            ...unitExtra
        };
    }

    const principalLabel = params.type === 'contribution'
        ? 'capital contribution'
        : params.type === 'dividend'
            ? 'dividend payout'
            : 'capital withdrawal';

    if (params.type === 'contribution') {
        const netAccountAmount = roundCurrency2(principalAmount + feeAmount);
        const detailText = feeAmount > 0
            ? `${formatCurrency(principalAmount)} ${principalLabel} + ${formatCurrency(feeAmount)} fee • ${cleanFeeCategory}`
            : `${formatCurrency(principalAmount)} ${principalLabel} (no transaction fee)`;

        return {
            hasAccount: true,
            principalAmount,
            feeAmount,
            netAccountAmount,
            direction: 'outflow',
            summaryText: `Total deducted from ${cleanAccountName}: ${formatCurrency(netAccountAmount)}`,
            detailText,
            ...unitExtra
        };
    }

    const netAccountAmount = roundCurrency2(principalAmount - feeAmount);
    const detailText = feeAmount > 0
        ? `${formatCurrency(principalAmount)} ${principalLabel} − ${formatCurrency(feeAmount)} fee • ${cleanFeeCategory}`
        : `${formatCurrency(principalAmount)} ${principalLabel} (no transaction fee)`;

    return {
        hasAccount: true,
        principalAmount,
        feeAmount,
        netAccountAmount,
        direction: 'inflow',
        summaryText: `Net credited to ${cleanAccountName}: ${formatCurrency(netAccountAmount)}`,
        detailText,
        ...unitExtra
    };
}

/**
 * @purpose Aggregated cash-flow and unit summary across a projected (and optionally filtered) investment history slice.
 */
export interface InvestmentHistorySummary {
    totalCount: number;
    contributionTotal: number;
    dividendTotal: number;
    withdrawalTotal: number;
    totalFees: number;
    netQuantityDelta: number | null;
}

/**
 * @purpose Computes deterministic summary totals over projected investment history rows for the History summary strip.
 *
 * @primitive ProjectedInvestmentHistoryItem (Domain: EXP)
 * @invariant Rounds currency sums via roundCurrency2 and unit sums via roundQuantity8; returns netQuantityDelta: null across mixed holdings.
 * @sideEffects Pure calculation; zero mutations.
 */
export function summarizeInvestmentHistory(
    items: ProjectedInvestmentHistoryItem[]
): InvestmentHistorySummary {
    let contributionTotal = 0;
    let dividendTotal = 0;
    let withdrawalTotal = 0;
    let totalFees = 0;
    let rawUnitSum = 0;
    let hasUnitDelta = false;

    const firstHoldingId = items.length > 0 ? items[0].holdingId : null;
    let isSingleHolding = firstHoldingId !== null;

    for (const item of items) {
        if (item.holdingId !== firstHoldingId) {
            isSingleHolding = false;
        }
        if (item.type === 'contribution') {
            contributionTotal += item.amount;
        } else if (item.type === 'dividend') {
            dividendTotal += item.amount;
        } else if (item.type === 'withdrawal') {
            withdrawalTotal += item.amount;
        }
        totalFees += item.fee || 0;

        if (item.quantityDelta !== undefined && item.quantityDelta !== 0) {
            hasUnitDelta = true;
            rawUnitSum += item.quantityDelta;
        }
    }

    return {
        totalCount: items.length,
        contributionTotal: roundCurrency2(contributionTotal),
        dividendTotal: roundCurrency2(dividendTotal),
        withdrawalTotal: roundCurrency2(withdrawalTotal),
        totalFees: roundCurrency2(totalFees),
        netQuantityDelta: isSingleHolding && hasUnitDelta ? roundQuantity8(rawUnitSum) : null
    };
}

/**
 * @purpose Deterministic UI descriptor for the Investment Event Delete confirmation modal across L1, L2, L3, L5, and modern valuation states.
 */
export interface InvestmentDeleteConfirmationModel {
    title: string;
    confirmLabel: string;
    tone: 'danger' | 'warning' | 'info';
    impactBullets: string[];
    legacyBanner?: {
        severity: 'warning' | 'info';
        title: string;
        message: string;
    };
}

/**
 * @purpose Formats a holding-level reversal impact bullet for a non-valuation investment history item.
 */
function buildHoldingReversalImpactBullet(
    item: ProjectedInvestmentHistoryItem,
    currentHolding?: Pick<InvestmentHolding, 'currentValue' | 'quantity' | 'symbol'> | null
): string {
    const unitLabel = currentHolding?.symbol?.trim() || item.holdingSymbol?.trim() || 'units';
    const hasUnits = item.quantityDelta !== undefined && item.quantityDelta !== 0;
    const unitText = hasUnits
        ? `${item.type === 'withdrawal' ? '+' : '-'}${formatQuantity8(Math.abs(item.quantityDelta!))} ${unitLabel}`
        : '';

    if (item.type === 'contribution') {
        return `Reverses ${formatCurrency(item.amount)} cost basis and market value from ${item.holdingName}${unitText ? ` (${unitText})` : ''}.`;
    }
    if (item.type === 'withdrawal') {
        return `Restores ${formatCurrency(item.amount)} back to ${item.holdingName} market value${unitText ? ` (${unitText})` : ''}.`;
    }
    if (item.reinvestIntoValue) {
        return `Reverses ${formatCurrency(item.amount)} reinvested dividend from ${item.holdingName} market value${unitText ? ` (${unitText})` : ''}.`;
    }
    if (unitText) {
        return `Removes dividend payout log and removes ${formatQuantity8(Math.abs(item.quantityDelta!))} ${unitLabel} from ${item.holdingName} (holding value unchanged).`;
    }
    return 'Dividend payout log removed (holding value unchanged).';
}

/**
 * @purpose Builds an unambiguous, M1-compliant delete confirmation model matching planInvestmentLogDelete() semantics 1-to-1.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant 1. L2 (legacy_linked) always emits a severity:'warning' legacyBanner stating Account.balance & old Home tx remain untouched.
 * @invariant 2. L5 or superseded/drifted valuation_update always emits a severity:'info' legacyBanner stating holding.currentValue remains untouched.
 * @invariant 3. L3 (bidirectionally_linked) explicitly lists paired Home principal (+ fee if > 0) deletion and leaf account reversal.
 * @sideEffects Pure formatting; zero mutations.
 */
export function buildInvestmentDeleteConfirmation(
    item: ProjectedInvestmentHistoryItem,
    currentHolding?: Pick<InvestmentHolding, 'currentValue' | 'quantity' | 'symbol'> | null
): InvestmentDeleteConfirmationModel {
    const validDate = toValidDate(item.date);
    const formattedDate = validDate
        ? validDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
        : 'recorded date';

    if (item.type === 'valuation_update') {
        if (!item.capabilities.deleteReversesHoldingValue) {
            return {
                title: 'Remove Valuation Log?',
                confirmLabel: 'Remove Valuation Log',
                tone: 'info',
                legacyBanner: {
                    severity: 'info',
                    title: 'Audit-Only Valuation Entry',
                    message: `Removing this valuation entry deletes the audit record only and will NOT change ${item.holdingName}'s current market value${currentHolding ? ` (${formatCurrency(currentHolding.currentValue)})` : ''}.`
                },
                impactBullets: [
                    `Deletes valuation log dated ${formattedDate} (${formatCurrency(item.amount)}).`,
                    'Holding current value and bank accounts remain unchanged.'
                ]
            };
        }

        return {
            title: 'Delete Valuation & Restore Previous Value?',
            confirmLabel: 'Delete & Restore Value',
            tone: 'danger',
            impactBullets: [
                `Restores ${item.holdingName} current value from ${formatCurrency(item.amount)} back to ${formatCurrency(item.previousCurrentValue ?? 0)}.`,
                'No bank account or Home transaction is affected.'
            ]
        };
    }

    const holdingBullet = buildHoldingReversalImpactBullet(item, currentHolding);
    const accountLabel = item.sourceAccountName || 'linked account';

    if (item.linkageState === 'legacy_linked') {
        return {
            title: 'Delete Pre-Upgrade Legacy Event?',
            confirmLabel: 'Delete Holding Log Only',
            tone: 'warning',
            legacyBanner: {
                severity: 'warning',
                title: 'Pre-Upgrade Legacy Sync — Account Not Reversed',
                message: `Deleting this log reverses ${item.holdingName} holding figures only. Your bank account (${accountLabel}) balance and pre-upgrade Home transaction will NOT be modified to prevent double-refund.`
            },
            impactBullets: [
                holdingBullet,
                `Bank account (${accountLabel}) and pre-upgrade Home row remain untouched.`
            ]
        };
    }

    if (item.linkageState === 'bidirectionally_linked') {
        const accountBullet = item.type === 'contribution'
            ? `Refunds ${formatCurrency(roundCurrency2(item.amount + item.fee))} to ${accountLabel}.`
            : `Reverses ${formatCurrency(Math.max(0, roundCurrency2(item.amount - item.fee)))} credit from ${accountLabel}.`;

        return {
            title: 'Delete & Reverse Synced Event?',
            confirmLabel: 'Delete & Reverse Sync',
            tone: 'danger',
            impactBullets: [
                holdingBullet,
                accountBullet,
                `Deletes paired Home ledger transaction${item.fee > 0 ? 's (principal + fee)' : ''}.`
            ]
        };
    }

    return {
        title: 'Delete Holding Event?',
        confirmLabel: 'Delete Event',
        tone: 'danger',
        impactBullets: [
            holdingBullet,
            'Holding-only event — no bank account or Home transaction will be affected.'
        ]
    };
}
