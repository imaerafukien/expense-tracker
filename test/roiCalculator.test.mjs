/**
 * @purpose Unit and invariant tests for the investment ROI and XIRR calculation engine,
 *          verifying proportional share distribution, trailing dividend yields, and convergence on cash flows.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    calculateProportionalShares,
    autoDistributeBrokerShares,
    calculateXIRR,
    calculateTrailingDividendYield,
    calculateHoldingMetrics
} from '../src/utils/roiCalculator.ts';

test('1. Proportional Share Allocation: Exactly splits shares based on capital contribution', () => {
    // Total 100 shares, ₱100,000 invested. Broker 1 invested ₱40,000 -> 40 shares
    const shares1 = calculateProportionalShares(100, 100000, 40000);
    assert.strictEqual(shares1, 40);

    // Broker 2 invested ₱60,000 -> 60 shares
    const shares2 = calculateProportionalShares(100, 100000, 60000);
    assert.strictEqual(shares2, 60);
});

test('2. Proportional Share Allocation: Handles fractional crypto units cleanly', () => {
    // 0.5 BTC total, ₱1,500,000 total. Coins.ph has ₱750,000 -> 0.25 BTC
    const shares = calculateProportionalShares(0.5, 1500000, 750000, 6);
    assert.strictEqual(shares, 0.25);
});

test('3. autoDistributeBrokerShares: Updates broker allocation list with computed shares', () => {
    const allocations = [
        { institution: 'Broker A', investedAmount: 40000 },
        { institution: 'Broker B', investedAmount: 60000 }
    ];
    const distributed = autoDistributeBrokerShares(allocations, 100, 100000);
    assert.strictEqual(distributed[0].shares, 40);
    assert.strictEqual(distributed[1].shares, 60);
});

test('4. XIRR Engine: Accurately calculates annualized return on multi-deposit holding >= 30 days', () => {
    const flows = [
        { amount: -10000, date: new Date('2023-01-01') },
        { amount: -5000,  date: new Date('2023-06-15') },
        { amount: 1000,   date: new Date('2023-09-20') }, // Dividend
        { amount: 16500,  date: new Date('2024-01-01') }  // Terminal Valuation
    ];
    const xirr = calculateXIRR(flows);
    assert.ok(xirr !== null);
    const xirrPct = xirr * 100;
    // Expected annualized return is ~18% - 20%
    assert.ok(xirrPct > 15 && xirrPct < 25, `Expected ~19%, got ${xirrPct}`);
});

test('5. XIRR Invariant: Rejects holdings with duration < 30 days', () => {
    const shortFlows = [
        { amount: -10000, date: new Date('2024-01-01') },
        { amount: 10500,  date: new Date('2024-01-15') } // 14 days
    ];
    const xirr = calculateXIRR(shortFlows);
    assert.strictEqual(xirr, null, 'Must return null for < 30 days duration');
});

test('6. XIRR Guard: Returns null when cash flows lack outflows or inflows', () => {
    const onlyInflows = [
        { amount: 1000, date: new Date('2023-01-01') },
        { amount: 2000, date: new Date('2023-06-01') }
    ];
    assert.strictEqual(calculateXIRR(onlyInflows), null);

    const onlyOutflows = [
        { amount: -1000, date: new Date('2023-01-01') },
        { amount: -2000, date: new Date('2023-06-01') }
    ];
    assert.strictEqual(calculateXIRR(onlyOutflows), null);
});

test('7. Trailing 12-Month Dividend Yield: Computes yield based only on distributions in last 365 days', () => {
    const today = new Date('2024-12-31');
    const logs = [
        { type: 'dividend', amount: 500, date: new Date('2024-06-01') }, // within 12m
        { type: 'dividend', amount: 500, date: new Date('2024-11-01') }, // within 12m
        { type: 'dividend', amount: 1000, date: new Date('2023-01-01') } // older than 12m (excluded)
    ];
    const currentValue = 20000;
    // Yield = 1000 / 20000 = 5%
    const yieldPct = calculateTrailingDividendYield(logs, currentValue, today);
    assert.strictEqual(yieldPct, 5.0);
});

test('8. calculateHoldingMetrics: Aggregates simple ROI, dividends, and XIRR unlocking correctly', () => {
    const holding = {
        id: 'h1',
        userId: 'u1',
        name: 'Index Fund',
        categoryId: 'cat1',
        categoryName: 'Equities',
        institution: 'COL Financial',
        totalInvested: 100000,
        currentValue: 120000,
        createdAt: new Date('2023-01-01')
    };

    const logs = [
        {
            id: 'l1',
            userId: 'u1',
            holdingId: 'h1',
            holdingName: 'Index Fund',
            type: 'dividend',
            amount: 5000,
            date: new Date('2023-07-01')
        }
    ];

    const today = new Date('2023-12-31');
    const metrics = calculateHoldingMetrics(holding, logs, today);

    assert.strictEqual(metrics.simpleRoiAmount, 20000);
    assert.strictEqual(metrics.simpleRoiPct, 20);
    assert.strictEqual(metrics.totalDividends, 5000);
    assert.strictEqual(metrics.isXirrUnlocked, true);
    assert.ok(metrics.annualizedXirrPct !== null && metrics.annualizedXirrPct > 0);
});

test('9. XIRR Engine: Accurately converges on negative returns / capital losses (up to -96%)', () => {
    // 50% loss over 1 year
    const flowsLoss50 = [
        { amount: -10000, date: new Date('2023-01-01') },
        { amount: 5000,   date: new Date('2024-01-01') }
    ];
    const xirr50 = calculateXIRR(flowsLoss50);
    assert.ok(xirr50 !== null);
    const xirrPct50 = xirr50 * 100;
    assert.ok(xirrPct50 < -49 && xirrPct50 > -51, `Expected ~ -50%, got ${xirrPct50}%`);

    // Severe 96% loss over 1 year (e.g. crypto crash)
    const flowsLoss96 = [
        { amount: -10000, date: new Date('2023-01-01') },
        { amount: 400,    date: new Date('2024-01-01') }
    ];
    const xirr96 = calculateXIRR(flowsLoss96);
    assert.ok(xirr96 !== null);
    const xirrPct96 = xirr96 * 100;
    assert.ok(xirrPct96 < -95 && xirrPct96 > -97, `Expected ~ -96%, got ${xirrPct96}%`);
});

test('10. calculateHoldingMetrics: Preserves initial capital basis when subsequent contributions are logged', () => {
    // Initial capital: ₱100,000 on 2023-01-01
    // Logged contribution: ₱10,000 on 2023-07-01 -> totalInvested = ₱110,000
    // Current valuation: ₱120,000 on 2024-01-01
    const holding = {
        id: 'h2',
        userId: 'u1',
        name: 'Growth Stock',
        categoryId: 'cat1',
        categoryName: 'Equities',
        institution: 'COL Financial',
        totalInvested: 110000,
        currentValue: 120000,
        createdAt: new Date('2023-01-01')
    };

    const logs = [
        {
            id: 'l2',
            userId: 'u1',
            holdingId: 'h2',
            holdingName: 'Growth Stock',
            type: 'contribution',
            amount: 10000,
            date: new Date('2023-07-01')
        }
    ];

    const today = new Date('2024-01-01');
    const metrics = calculateHoldingMetrics(holding, logs, today);

    assert.strictEqual(metrics.holdingAgeDays, 365, 'Holding age must reflect original creation date (365 days)');
    assert.strictEqual(metrics.isXirrUnlocked, true);
    assert.ok(metrics.annualizedXirrPct !== null, 'XIRR must not diverge or be null');
    // Expected annualized return is ~9.5%
    assert.ok(metrics.annualizedXirrPct > 8 && metrics.annualizedXirrPct < 11, `Expected ~9.5%, got ${metrics.annualizedXirrPct}%`);
});
