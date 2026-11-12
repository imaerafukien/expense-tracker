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
