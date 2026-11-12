import type { InvestmentHolding, InvestmentLog, CashFlow, HoldingRoiMetrics, BrokerAllocation } from '../types/accounting';

/**
 * 1. Proportional Share Allocation Solver
 * Formula: shares_i = totalShares * (brokerAmount_i / totalInvested)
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
 * Recalculates all broker lot shares in a holding.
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
 * 2. Extended Internal Rate of Return (XIRR) Solver
 * Solves: sum_i [ C_i / (1 + r)^((d_i - d_0) / 365.25) ] = 0
 * Uses Newton-Raphson with bounded Bisection fallback.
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
 * 3. Trailing 12-Month Dividend Yield Solver
 * Formula: sum(dividends last 365.25 days) / currentValue * 100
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
 * 4. Consolidated Metrics Builder for a Holding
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
