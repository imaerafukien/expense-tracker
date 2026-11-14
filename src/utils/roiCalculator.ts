/**
 * @purpose Investment Return on Investment (ROI) and Extended Internal Rate of Return (XIRR) Solver.
 *          Computes proportional multi-broker share lots, cash-flow-weighted annualized returns,
 *          trailing dividend yields, and composite performance metrics for investment portfolios.
 *
 * @primitive HoldingRoiMetrics (Domain: EXP)
 *
 * @invariant 1. XIRR requires holding history >= 30 days and at least one outflow and one inflow; returns null otherwise.
 * @invariant 2. Newton-Raphson solver uses bounded bisection fallback [-0.9999, 100.0] to guarantee root convergence.
 *
 * @sideEffects Pure mathematical calculations; zero mutations to holding or log records.
 *
 * @whyNot Simple ROI only: Simple ROI ignores timing of capital injections and withdrawals.
 *         XIRR provides true money-weighted annualized performance critical for Pag-IBIG MP2 and equity DCA portfolios.
 */

import type { InvestmentHolding, InvestmentLog, CashFlow, HoldingRoiMetrics, BrokerAllocation } from '../types/accounting';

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
        .filter(l => l.type === 'dividend' && l.date >= oneYearAgo && l.date <= referenceDate)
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

    // Build CashFlow Array
    const cashFlows: CashFlow[] = [];

    // Sum of logged contributions
    const loggedContributions = holdingLogs
        .filter(l => l.type === 'contribution')
        .reduce((sum, l) => sum + (l.amount || 0), 0);

    // Initial capital contribution (totalInvested minus subsequent contribution logs)
    const initialInvested = Math.max(0, totalInvested - loggedContributions);
    if (initialInvested > 0) {
        const creationDate = holding.createdAt
            ? (holding.createdAt instanceof Date ? holding.createdAt : new Date(holding.createdAt))
            : (holdingLogs.length > 0
                ? new Date(Math.min(...holdingLogs.map(l => (l.date instanceof Date ? l.date : new Date(l.date)).getTime())))
                : new Date(referenceDate.getTime() - 30 * 24 * 3600 * 1000));
        cashFlows.push({ amount: -initialInvested, date: creationDate });
    }

    if (holdingLogs.length > 0) {
        for (const log of holdingLogs) {
            const logDate = log.date instanceof Date ? log.date : new Date(log.date);
            if (log.type === 'contribution') {
                cashFlows.push({ amount: -Math.abs(log.amount), date: logDate });
            } else if (log.type === 'withdrawal') {
                cashFlows.push({ amount: Math.abs(log.amount), date: logDate });
            } else if (log.type === 'dividend') {
                cashFlows.push({ amount: Math.abs(log.amount), date: logDate });
            }
        }
    }

    // Terminal valuation flow on referenceDate
    if (currentValue > 0) {
        cashFlows.push({ amount: currentValue, date: referenceDate });
    }

    // Calculate age in days
    const earliestDate = cashFlows.length > 0
        ? new Date(Math.min(...cashFlows.map(f => f.date.getTime())))
        : (holding.createdAt || referenceDate);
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
