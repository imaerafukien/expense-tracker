/**
 * @purpose Investment Return on Investment (ROI), XIRR Solver, and Double-Entry Capital Event Engine.
 *          Computes proportional multi-broker share lots, cash-flow-weighted annualized returns,
 *          consolidated portfolio performance metrics, and pure validation/accounting plans for
 *          investment contributions, dividends, withdrawals, and optional transaction fees.
 *
 * @primitive HoldingRoiMetrics (Domain: EXP)
 *
 * @invariant 1. XIRR requires holding history >= 30 days and at least one outflow and one inflow; returns null otherwise.
 * @invariant 2. Newton-Raphson solver uses bounded bisection fallback [-0.9999, 100.0] to guarantee root convergence.
 * @invariant 3. Transaction fees > 0 require a non-credit transactable leaf account and emit a separate operating expense transaction.
 *
 * @sideEffects Pure mathematical and accounting plan calculations; zero mutations to holding, account, or log records.
 *
 * @whyNot Simple ROI only or UI-inline accounting: Centralizing XIRR math and Option 1A dual-ledger planning ensures
 *         identical financial calculations across UI previews, Firestore transactions, and Node unit tests.
 */

import type {
    AccountType,
    BrokerAllocation,
    CashFlow,
    HoldingRoiMetrics,
    InvestmentHolding,
    InvestmentLog,
    PortfolioRoiMetrics
} from '../types/accounting';
import { calculateAccountBalanceDelta } from '../firebase/helpers.ts';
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
    date: string | Date;
    note?: string | null;
}

/**
 * @purpose Optional reference lists used to validate leaf account constraints and match existing user expense categories.
 */
export interface InvestmentLogValidationContext {
    accounts?: AccountRefLike[];
    categories?: CategoryRefLike[];
}

/**
 * @purpose Sanitized, validated investment log parameters ready for accounting plan generation.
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
    date: Date;
    note?: string;
}

/**
 * @purpose Deterministic ledger transaction specification produced by computeInvestmentLogPlan.
 */
export interface PlannedLedgerTransaction {
    userId: string;
    type: 'income' | 'expense';
    amount: number;
    category: string;
    categoryId?: string;
    account: string;
    accountId: string;
    date: Date;
    note: string;
}

/**
 * @purpose Complete atomic accounting plan for an investment log event across investment_logs, investments, accounts, and transactions.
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
 * @purpose Live net-impact preview model for the Log Event modal summary callout.
 */
export interface InvestmentLogNetPreview {
    hasAccount: boolean;
    principalAmount: number;
    feeAmount: number;
    netAccountAmount: number;
    direction: 'outflow' | 'inflow' | 'none';
    summaryText: string;
    detailText: string;
}

/**
 * @purpose Rounds a numeric monetary value to two decimal places and normalizes negative zero.
 */
function roundCurrency2(value: number): number {
    const rounded = Math.round(value * 100) / 100;
    return rounded === 0 ? 0 : rounded;
}

/**
 * @purpose Safely converts a Date or serialized date value into a valid Date instance or null.
 */
function toValidDate(raw: Date | string | number | undefined | null): Date | null {
    if (!raw) return null;
    const d = raw instanceof Date ? raw : new Date(raw);
    return isNaN(d.getTime()) ? null : d;
}

/**
 * @purpose Parses a raw optional fee field into a finite numeric value, treating blank/null/undefined as 0.
 */
function parseOptionalFee(
    rawFee: string | number | null | undefined
): { isValid: boolean; error?: string; parsedFee: number } {
    if (rawFee === undefined || rawFee === null) {
        return { isValid: true, parsedFee: 0 };
    }
    if (typeof rawFee === 'string') {
        const trimmed = rawFee.trim();
        if (trimmed === '') {
            return { isValid: true, parsedFee: 0 };
        }
        const num = Number(trimmed);
        if (!Number.isFinite(num)) {
            return { isValid: false, error: 'Please enter a valid numeric transaction fee.', parsedFee: 0 };
        }
        if (num < 0) {
            return { isValid: false, error: 'Transaction fee cannot be negative.', parsedFee: 0 };
        }
        if (num > 1_000_000_000) {
            return { isValid: false, error: 'Transaction fee cannot exceed ₱1,000,000,000.', parsedFee: 0 };
        }
        return { isValid: true, parsedFee: roundCurrency2(num) };
    }
    if (typeof rawFee === 'number') {
        if (!Number.isFinite(rawFee)) {
            return { isValid: false, error: 'Please enter a valid numeric transaction fee.', parsedFee: 0 };
        }
        if (rawFee < 0) {
            return { isValid: false, error: 'Transaction fee cannot be negative.', parsedFee: 0 };
        }
        if (rawFee > 1_000_000_000) {
            return { isValid: false, error: 'Transaction fee cannot exceed ₱1,000,000,000.', parsedFee: 0 };
        }
        return { isValid: true, parsedFee: roundCurrency2(rawFee) };
    }
    return { isValid: false, error: 'Please enter a valid numeric transaction fee.', parsedFee: 0 };
}

/**
 * @purpose Safely parses a non-negative monetary string/number for live UI previews without throwing on partial input.
 */
function parsePreviewMonetaryValue(rawValue: string | number | null | undefined): number {
    if (typeof rawValue === 'number') {
        return Number.isFinite(rawValue) && rawValue > 0 ? roundCurrency2(rawValue) : 0;
    }
    if (typeof rawValue === 'string') {
        const trimmed = rawValue.trim();
        if (!trimmed) return 0;
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) && parsed > 0 ? roundCurrency2(parsed) : 0;
    }
    return 0;
}

/**
 * @purpose Builds the canonical chronological cash-flow array for a single holding excluding terminal valuation.
 */
function buildHoldingCashFlows(
    holding: InvestmentHolding,
    holdingLogs: InvestmentLog[],
    referenceDate: Date
): CashFlow[] {
    const cashFlows: CashFlow[] = [];
    const totalInvested = holding.totalInvested || 0;

    const loggedContributions = holdingLogs
        .filter(l => l.type === 'contribution')
        .reduce((sum, l) => sum + (l.amount || 0), 0);

    const initialInvested = Math.max(0, totalInvested - loggedContributions);
    if (initialInvested > 0) {
        const holdingCreatedAt = toValidDate(holding.createdAt);
        let earliestLogDate: Date | null = null;
        if (!holdingCreatedAt && holdingLogs.length > 0) {
            const validTimes = holdingLogs
                .map(l => toValidDate(l.date)?.getTime())
                .filter((t): t is number => t !== undefined);
            if (validTimes.length > 0) {
                earliestLogDate = new Date(Math.min(...validTimes));
            }
        }
        const creationDate =
            holdingCreatedAt ||
            earliestLogDate ||
            new Date(referenceDate.getTime() - 30 * 24 * 3600 * 1000);
        cashFlows.push({ amount: -initialInvested, date: creationDate });
    }

    for (const log of holdingLogs) {
        const logDate = toValidDate(log.date);
        if (!logDate) continue;
        if (log.type === 'contribution') {
            cashFlows.push({ amount: -Math.abs(log.amount), date: logDate });
        } else if (log.type === 'withdrawal') {
            cashFlows.push({ amount: Math.abs(log.amount), date: logDate });
        } else if (log.type === 'dividend') {
            cashFlows.push({ amount: Math.abs(log.amount), date: logDate });
        }
    }

    return cashFlows;
}

/**
 * @purpose Calculates proportional unit/share allocation for an individual broker lot based on invested capital.
 *
 * @primitive BrokerAllocation (Domain: EXP)
 *
 * @invariant Total shares are distributed strictly proportionally according to brokerAmount / totalInvested.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param totalShares Total units or shares across all broker allocations.
 * @param totalInvested Total capital invested in PHP across all brokers.
 * @param brokerAmount Capital invested in the specific broker lot.
 * @param precision Rounding decimal precision (default: 6).
 * @returns Proportional unit/share count rounded to precision.
 */
export function calculateProportionalShares(
    totalShares: number,
    totalInvested: number,
    brokerAmount: number,
    precision: number = 6
): number {
    if (totalInvested <= 0 || totalShares <= 0 || brokerAmount <= 0) return 0;
    const raw = (totalShares * brokerAmount) / totalInvested;
    const factor = Math.pow(10, precision);
    return Math.round(raw * factor) / factor;
}

/**
 * @purpose Recalculates and updates unit/share distributions across all broker allocations in a holding.
 *
 * @primitive BrokerAllocation (Domain: EXP)
 *
 * @sideEffects Pure array mapping; returns new allocation objects without mutating inputs.
 *
 * @param allocations Array of broker allocations to update.
 * @param totalShares Total units or shares in the parent holding.
 * @param totalInvested Total capital invested in PHP in the parent holding.
 * @returns Updated array of BrokerAllocation objects with recalculated shares.
 */
export function autoDistributeBrokerShares(
    allocations: BrokerAllocation[],
    totalShares: number,
    totalInvested: number
): BrokerAllocation[] {
    return allocations.map(alloc => ({
        ...alloc,
        shares: calculateProportionalShares(totalShares, totalInvested, alloc.investedAmount)
    }));
}

/**
 * @purpose Solves the Extended Internal Rate of Return (XIRR) for irregular, date-stamped investment cash flows.
 *
 * @primitive CashFlow (Domain: EXP)
 *
 * @invariant 1. Requires duration >= 30 days between first and last cash flow.
 * @invariant 2. Requires at least one capital outflow (<0) and at least one inflow (>0).
 *
 * @sideEffects Pure numerical solver; zero side effects.
 *
 * @whyNot Standard IRR: Standard IRR assumes equidistant cash flow intervals. XIRR supports irregular real-world DCA schedules.
 *
 * @param cashFlows Array of date-stamped monetary cash flows.
 * @param guess Initial discount rate guess (default: 0.1).
 * @param tolerance Convergence convergence threshold (default: 1e-6).
 * @param maxIterations Maximum Newton-Raphson iterations before fallback (default: 100).
 * @returns Annualized rate of return or null if non-convergent or duration < 30 days.
 */
export function calculateXIRR(
    cashFlows: CashFlow[],
    guess: number = 0.1,
    tolerance: number = 1e-6,
    maxIterations: number = 100
): number | null {
    if (!cashFlows || cashFlows.length < 2) return null;

    // Must contain at least one outflow (<0) and at least one inflow (>0)
    const hasOutflow = cashFlows.some(f => f.amount < 0);
    const hasInflow = cashFlows.some(f => f.amount > 0);
    if (!hasOutflow || !hasInflow) return null;

    // Sort chronologically
    const sorted = [...cashFlows].sort((a, b) => a.date.getTime() - b.date.getTime());
    const t0 = sorted[0].date.getTime();
    const tEnd = sorted[sorted.length - 1].date.getTime();

    // Invariant: Duration must be >= 30 days for annualized compounding validity
    const durationDays = (tEnd - t0) / (1000 * 60 * 60 * 24);
    if (durationDays < 30) return null;

    // Helper functions for NPV and dNPV/dr
    const npv = (r: number): number => {
        let sum = 0;
        for (const flow of sorted) {
            const years = (flow.date.getTime() - t0) / (1000 * 60 * 60 * 24 * 365.25);
            sum += flow.amount / Math.pow(1 + r, years);
        }
        return sum;
    };

    const dnpv = (r: number): number => {
        let sum = 0;
        for (const flow of sorted) {
            const years = (flow.date.getTime() - t0) / (1000 * 60 * 60 * 24 * 365.25);
            sum -= (years * flow.amount) / Math.pow(1 + r, years + 1);
        }
        return sum;
    };

    let rate = guess;

    // Bounded Newton-Raphson loop
    for (let i = 0; i < maxIterations; i++) {
        if (rate <= -0.9999 || rate >= 100.0) break; // Divergence guard

        const fVal = npv(rate);
        if (Math.abs(fVal) < tolerance) {
            return rate;
        }

        const fPrime = dnpv(rate);
        if (Math.abs(fPrime) < 1e-12) break; // Slope too flat

        const newRate = rate - fVal / fPrime;
        if (Math.abs(newRate - rate) < tolerance) {
            return newRate;
        }

        // If step jumps erratically or diverges out of bounds, fall back to bisection interval check
        if (Math.abs(newRate - rate) > 2.0 || newRate <= -0.9999 || newRate >= 100.0) {
            break;
        }

        rate = newRate;
    }

    // Bisection Fallback on [-0.9999, 100.0]
    let low = -0.9999;
    let high = 100.0;
    let fLow = npv(low);
    let fHigh = npv(high);

    if (fLow * fHigh > 0) return null; // Root not bracketed

    for (let i = 0; i < 60; i++) {
        const mid = (low + high) / 2;
        const fMid = npv(mid);

        if (Math.abs(fMid) < tolerance || (high - low) / 2 < tolerance) {
            return mid;
        }

        if (fLow * fMid < 0) {
            high = mid;
            fHigh = fMid;
        } else {
            low = mid;
            fLow = fMid;
        }
    }

    return null;
}

/**
 * @purpose Calculates the trailing 12-month dividend yield percentage relative to current valuation.
 *
 * @primitive InvestmentLog (Domain: EXP)
 *
 * @invariant Sums only logs with type === 'dividend' dated within the preceding 365.25 days from referenceDate.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param logs Array of investment audit logs.
 * @param currentValue Current market or book value in PHP.
 * @param referenceDate Base date for calculating the 365.25-day lookback window (default: today).
 * @returns Trailing dividend yield percentage.
 */
export function calculateTrailingDividendYield(
    logs: InvestmentLog[],
    currentValue: number,
    referenceDate: Date = new Date()
): number {
    if (currentValue <= 0 || !logs || logs.length === 0) return 0;

    const oneYearAgo = new Date(referenceDate.getTime() - 365.25 * 24 * 60 * 60 * 1000);
    const trailingDividends = logs
        .filter(l => {
            if (l.type !== 'dividend') return false;
            const logDate = toValidDate(l.date);
            return Boolean(logDate && logDate >= oneYearAgo && logDate <= referenceDate);
        })
        .reduce((sum, l) => sum + (l.amount || 0), 0);

    return (trailingDividends / currentValue) * 100;
}

/**
 * @purpose Computes consolidated performance metrics for an investment holding including simple ROI, XIRR, and dividend statistics.
 *
 * @primitive HoldingRoiMetrics (Domain: EXP)
 *
 * @invariant Combines initial capital, subsequent contributions/withdrawals, dividends, and terminal valuation into unified cash flow history.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @whyNot UI-computed metrics: Centralizing financial math ensures identical performance calculations across web, reports, and AI analytics.
 *
 * @param holding Target InvestmentHolding entity.
 * @param logs Associated investment audit and cash flow logs.
 * @param referenceDate Temporal evaluation anchor (default: today).
 * @returns Comprehensive HoldingRoiMetrics object.
 */
export function calculateHoldingMetrics(
    holding: InvestmentHolding,
    logs: InvestmentLog[],
    referenceDate: Date = new Date()
): HoldingRoiMetrics {
    const totalInvested = holding.totalInvested || 0;
    const currentValue = holding.currentValue || 0;
    const simpleRoiAmount = currentValue - totalInvested;
    const simpleRoiPct = totalInvested > 0 ? (simpleRoiAmount / totalInvested) * 100 : 0;

    // Filter logs for this holding
    const holdingLogs = logs.filter(l => !holding.id || l.holdingId === holding.id);

    // All-time dividends
    const totalDividends = holdingLogs
        .filter(l => l.type === 'dividend')
        .reduce((sum, l) => sum + (l.amount || 0), 0);

    // Trailing 12M Dividend Yield
    const trailing12mDividendYield = calculateTrailingDividendYield(holdingLogs, currentValue, referenceDate);

    // Build CashFlow Array via shared canonical holding cash-flow builder
    const cashFlows = buildHoldingCashFlows(holding, holdingLogs, referenceDate);

    // Terminal valuation flow on referenceDate
    if (currentValue > 0) {
        cashFlows.push({ amount: currentValue, date: referenceDate });
    }

    // Calculate age in days
    const earliestDate = cashFlows.length > 0
        ? new Date(Math.min(...cashFlows.map(f => f.date.getTime())))
        : (toValidDate(holding.createdAt) || referenceDate);
    const holdingAgeDays = Math.max(0, Math.floor((referenceDate.getTime() - earliestDate.getTime()) / (1000 * 60 * 60 * 24)));
    const isXirrUnlocked = holdingAgeDays >= 30;

    const rawXirr = isXirrUnlocked ? calculateXIRR(cashFlows) : null;
    const annualizedXirrPct = rawXirr !== null ? rawXirr * 100 : null;

    return {
        simpleRoiAmount,
        simpleRoiPct,
        annualizedXirrPct,
        isXirrUnlocked,
        holdingAgeDays,
        trailing12mDividendYield,
        totalDividends
    };
}

/**
 * @purpose Computes consolidated portfolio-level ROI, money-weighted XIRR, portfolio age, and trailing 12-month dividend yield across all active holdings.
 *
 * @primitive PortfolioRoiMetrics (Domain: EXP)
 * @invariant Reuses the canonical holding cash-flow builder so a single-holding portfolio produces identical XIRR and dividend metrics to calculateHoldingMetrics().
 * @sideEffects Pure calculation; zero mutations.
 */
export function calculatePortfolioMetrics(
    holdings: InvestmentHolding[],
    logs: InvestmentLog[],
    referenceDate: Date = new Date()
): PortfolioRoiMetrics {
    const totalValue = holdings.reduce((sum, h) => sum + (h.currentValue || 0), 0);
    const totalInvested = holdings.reduce((sum, h) => sum + (h.totalInvested || 0), 0);
    const unrealizedPL = totalValue - totalInvested;
    const unrealizedPLPct = totalInvested > 0 ? (unrealizedPL / totalInvested) * 100 : 0;

    const activeHoldingIds = new Set(
        holdings.map(h => h.id).filter((id): id is string => Boolean(id))
    );
    const hasUnkeyedHolding = holdings.some(h => !h.id);
    const activeLogs = holdings.length === 0
        ? []
        : hasUnkeyedHolding
            ? logs
            : logs.filter(l => activeHoldingIds.has(l.holdingId));

    const cashFlows: CashFlow[] = [];
    for (const holding of holdings) {
        const hLogs = holding.id
            ? activeLogs.filter(l => l.holdingId === holding.id)
            : activeLogs;
        cashFlows.push(...buildHoldingCashFlows(holding, hLogs, referenceDate));
    }

    if (totalValue > 0) {
        cashFlows.push({ amount: totalValue, date: referenceDate });
    }

    const earliestDate = cashFlows.length > 0
        ? new Date(Math.min(...cashFlows.map(f => f.date.getTime())))
        : (toValidDate(holdings[0]?.createdAt) || referenceDate);
    const portfolioAgeDays = Math.max(0, Math.floor((referenceDate.getTime() - earliestDate.getTime()) / (1000 * 60 * 60 * 24)));
    const isXirrUnlocked = holdings.length > 0 && portfolioAgeDays >= 30;

    const rawXirr = isXirrUnlocked ? calculateXIRR(cashFlows) : null;
    const annualizedXirrPct = rawXirr !== null ? rawXirr * 100 : null;

    const trailing12mDividendYield = calculateTrailingDividendYield(activeLogs, totalValue, referenceDate);
    const totalDividends = activeLogs
        .filter(l => l.type === 'dividend')
        .reduce((sum, l) => sum + (l.amount || 0), 0);

    return {
        totalValue,
        totalInvested,
        unrealizedPL,
        unrealizedPLPct,
        portfolioAgeDays,
        isXirrUnlocked,
        annualizedXirrPct,
        trailing12mDividendYield,
        totalDividends
    };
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
 * @purpose Validates and sanitizes raw investment log inputs, enforcing positive principal, non-negative fee, inflow fee bounds (fee <= amount), leaf-account constraints, and the strict double-entry unlinked account fee guard.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant 1. Rejects fee > 0 when sourceAccountId is empty.
 * @invariant 2. Rejects fee > amount on 'withdrawal' and 'dividend' events.
 * @invariant 3. Rejects parent group headers and credit card accounts when context.accounts is provided.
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
            const num = typeof input.amount === 'number' ? input.amount : Number(input.amount.trim());
            if (!Number.isFinite(num)) {
                errors.amount = 'Please enter a valid numeric valuation amount.';
            } else if (num < 0) {
                errors.amount = 'Valuation amount cannot be negative.';
            } else if (num > 1_000_000_000) {
                errors.amount = 'Valuation amount cannot exceed ₱1,000,000,000.';
            } else {
                parsedAmount = roundCurrency2(num);
            }
        }
    } else {
        if (
            typeof input.amount === 'string' &&
            input.amount.trim() !== '' &&
            !Number.isFinite(Number(input.amount.trim()))
        ) {
            errors.amount = 'Please enter a valid numeric amount.';
        } else {
            const amountCheck = validatePositiveAmount(input.amount, 'Amount');
            if (!amountCheck.isValid) {
                errors.amount = amountCheck.error!;
            } else {
                parsedAmount = amountCheck.parsedAmount!;
            }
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
            date: parsedDate,
            note: cleanNote
        }
    };
}

/**
 * @purpose Computes the deterministic multi-document accounting plan for an investment log event (Option 1A: principal to holding & 'Investments' financing transaction; fee > 0 to separate operating expense transaction; single aggregated net delta on linked leaf account).
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant 1. Holding totalInvested and currentValue change strictly by principal amount (never inflated by fee).
 * @invariant 2. Linked account netBalanceDelta equals principalDelta + feeDelta (-(amount + fee) on contribution, +(amount - fee) on dividend/withdrawal).
 * @invariant 3. Generates 2 transactions when sourceAccountId is linked and fee > 0, 1 when fee === 0, and 0 when unlinked.
 * @sideEffects Pure calculation; zero mutations.
 */
export function computeInvestmentLogPlan(
    sanitized: SanitizedInvestmentLogInput
): InvestmentLogAccountingPlan {
    const amount = roundCurrency2(sanitized.amount);
    const fee = sanitized.type === 'valuation_update' ? 0 : roundCurrency2(sanitized.fee || 0);
    const hasFee = fee > 0;
    const effectiveFeeCategory = hasFee
        ? (sanitized.feeCategory?.trim() || DEFAULT_INVESTMENT_FEE_CATEGORY)
        : undefined;
    const effectiveFeeCategoryId = hasFee ? sanitized.feeCategoryId : undefined;

    let holdingDelta: InvestmentLogAccountingPlan['holdingDelta'];
    if (sanitized.type === 'contribution') {
        holdingDelta = {
            mode: 'increment',
            totalInvestedDelta: amount,
            currentValueDelta: amount
        };
    } else if (sanitized.type === 'withdrawal') {
        holdingDelta = {
            mode: 'increment',
            totalInvestedDelta: 0,
            currentValueDelta: roundCurrency2(-amount)
        };
    } else if (sanitized.type === 'valuation_update') {
        holdingDelta = {
            mode: 'set',
            totalInvestedDelta: 0,
            currentValueDelta: 0,
            newCurrentValue: amount
        };
    } else {
        holdingDelta = {
            mode: 'none',
            totalInvestedDelta: 0,
            currentValueDelta: 0
        };
    }

    const isLinkedAccountEvent = Boolean(sanitized.sourceAccountId && sanitized.type !== 'valuation_update');
    const ledgerTransactions: PlannedLedgerTransaction[] = [];
    let accountDelta: InvestmentLogAccountingPlan['accountDelta'] = {
        accountId: undefined,
        accountName: undefined,
        principalDelta: 0,
        feeDelta: 0,
        netBalanceDelta: 0
    };

    if (isLinkedAccountEvent && sanitized.sourceAccountId) {
        const accountName = sanitized.sourceAccountName?.trim() || 'Account';
        const noteSuffix = sanitized.note?.trim() ? ` (${sanitized.note.trim()})` : '';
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

        const principalNote = sanitized.type === 'contribution'
            ? `Investment contribution to ${sanitized.holdingName}${noteSuffix}`
            : sanitized.type === 'dividend'
                ? `Dividend received from ${sanitized.holdingName}${noteSuffix}`
                : `Investment withdrawal from ${sanitized.holdingName}${noteSuffix}`;

        ledgerTransactions.push({
            userId: sanitized.userId,
            type: principalTxType,
            amount,
            category: 'Investments',
            account: accountName,
            accountId: sanitized.sourceAccountId,
            date: sanitized.date,
            note: principalNote
        });

        if (hasFee && effectiveFeeCategory) {
            const feeNote = sanitized.type === 'contribution'
                ? `Investment transaction fee for contribution to ${sanitized.holdingName}${noteSuffix}`
                : sanitized.type === 'dividend'
                    ? `Investment transaction fee for dividend from ${sanitized.holdingName}${noteSuffix}`
                    : `Investment transaction fee for withdrawal from ${sanitized.holdingName}${noteSuffix}`;

            ledgerTransactions.push({
                userId: sanitized.userId,
                type: 'expense',
                amount: fee,
                category: effectiveFeeCategory,
                categoryId: effectiveFeeCategoryId,
                account: accountName,
                accountId: sanitized.sourceAccountId,
                date: sanitized.date,
                note: feeNote
            });
        }
    }

    const logPayload: Omit<InvestmentLog, 'id' | 'createdAt'> = {
        userId: sanitized.userId,
        holdingId: sanitized.holdingId,
        holdingName: sanitized.holdingName,
        type: sanitized.type,
        amount,
        fee,
        feeCategory: effectiveFeeCategory,
        feeCategoryId: effectiveFeeCategoryId,
        sourceAccountId: isLinkedAccountEvent ? sanitized.sourceAccountId : undefined,
        sourceAccountName: isLinkedAccountEvent ? sanitized.sourceAccountName : undefined,
        date: sanitized.date,
        note: sanitized.note
    };

    return {
        logPayload,
        holdingDelta,
        accountDelta,
        ledgerTransactions
    };
}

/**
 * @purpose Formats the live net-impact preview banner text and amounts for the Log Event modal across contribution, dividend, and withdrawal modes.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @sideEffects Pure calculation; zero mutations.
 */
export function formatInvestmentLogNetPreview(params: {
    type: 'contribution' | 'withdrawal' | 'dividend';
    amount: string | number;
    fee?: string | number | null;
    accountName?: string | null;
    feeCategory?: string | null;
}): InvestmentLogNetPreview {
    const cleanAccountName = sanitizeText(params.accountName, 120);
    const hasAccount = cleanAccountName.length > 0;
    const principalAmount = parsePreviewMonetaryValue(params.amount);
    const feeAmount = hasAccount ? parsePreviewMonetaryValue(params.fee) : 0;
    const cleanFeeCategory = sanitizeText(params.feeCategory, 100) || DEFAULT_INVESTMENT_FEE_CATEGORY;

    if (!hasAccount) {
        const detailText = principalAmount > 0
            ? params.type === 'contribution'
                ? `Adds ${formatCurrency(principalAmount)} to holding cost basis and current value.`
                : params.type === 'dividend'
                    ? `Records ${formatCurrency(principalAmount)} dividend payout on holding metrics only.`
                    : `Deducts ${formatCurrency(principalAmount)} from holding current value.`
            : 'Holding-only event; link a leaf account above to sync cash balances and record fees.';

        return {
            hasAccount: false,
            principalAmount,
            feeAmount: 0,
            netAccountAmount: 0,
            direction: 'none',
            summaryText: 'Holding-only update (no account balance or ledger sync)',
            detailText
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
            detailText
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
        detailText
    };
}
