/**
 * @purpose Investment Math, 8-Decimal Satoshi Precision, Linkage Classification, Fee Category Resolution,
 *          and Investment Log Input Validation Engine.
 *          Provides pure L2 primitives and validation guards shared across lifecycle planners, projections,
 *          and transfer fee fee-category resolution.
 *
 * @primitive SanitizedInvestmentLogInput (Domain: EXP)
 *
 * @invariant 1. Strict No Runtime Guess-Linking: missing FKs are never heuristically matched across collections.
 * @invariant 2. Holding quantity updates use deterministic 8-decimal rounding (roundQuantity8), never float increments.
 * @invariant 3. Fee > 0 requires a non-credit leaf account and non-reserved operating expense category.
 *
 * @sideEffects Pure calculations, classifications, and input validations; zero React or Firestore side effects.
 *
 * @whyNot Monolithic investmentLedger.ts: Separating L2 math, predicates, and validation from L3 lifecycle
 *         planning and projections breaks the circular dependency with validators.ts and transferFeeLedger.ts.
 */

import type {
    AccountType,
    InvestmentHolding,
    InvestmentLog,
    InvestmentLogLinkageState
} from '../types/accounting';
import type { Transaction } from '../firebase/transactions';
import { evaluateMathExpression, resolveNumericDraft } from './mathExpression.ts';
import {
    isTransactableLeafAccount,
    sanitizeText,
    validateDateString,
    validatePositiveAmount,
    type AccountRefLike,
    type CategoryRefLike,
    type ValidationResult
} from './transactionSanitizers.ts';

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
export function toValidDate(raw: unknown): Date | null {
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
export function toCalendarDateKey(date: Date): string {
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
export function parsePreviewNumericValue(
    rawValue: string | number | null | undefined,
    decimals: 2 | 8 = 2
): number {
    const resolved = resolveNumericDraft(rawValue, { decimals, allowNegative: false });
    return resolved !== null && resolved > 0 ? resolved : 0;
}

/**
 * @purpose Classifies an InvestmentLog into its canonical linkage state using persisted FKs only.
 *
 * @primitive InvestmentLogLinkageState (Domain: EXP)
 * @invariant Strictly deterministic from sourceAccountId and transactionId; never performs guess-linking.
 * @sideEffects Pure classification; zero mutations.
 */
export function classifyInvestmentLogLinkage(
    log: Pick<InvestmentLog, 'sourceAccountId' | 'transactionId'>
): InvestmentLogLinkageState {
    return log.sourceAccountId && log.transactionId ? 'bidirectionally_linked' : 'holding_only';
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
 * @purpose Determines whether a Home Transaction represents a bidirectionally linked investment entry whose structural fields are protected.
 *
 * @primitive Transaction (Domain: EXP)
 * @sideEffects Pure predicate; zero mutations.
 */
export function isInvestmentProtectedTransaction(
    tx: Pick<Transaction, 'investmentLogId'> | null | undefined
): boolean {
    return isInvestmentLinkedTransaction(tx);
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
