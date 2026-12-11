/**
 * @purpose Unit and invariant tests for the investment ROI and XIRR calculation engine,
 *          verifying proportional share distribution, trailing dividend yields, and convergence on cash flows.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    DEFAULT_INVESTMENT_FEE_CATEGORY,
    RESERVED_NON_OPERATING_CATEGORIES,
    calculateProportionalShares,
    autoDistributeBrokerShares,
    calculateXIRR,
    calculateTrailingDividendYield,
    calculateHoldingMetrics,
    calculatePortfolioMetrics,
    resolveInvestmentFeeCategory,
    validateInvestmentLogInput,
    formatInvestmentLogNetPreview
} from '../src/utils/roiCalculator.ts';
import { planInvestmentLogCreate } from '../src/utils/investmentLedger.ts';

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

test('11. validateInvestmentLogInput & planInvestmentLogCreate: Contribution with fee follows Option 1A dual ledger accounting', () => {
    const validation = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h1',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: '9050',
        fee: '50',
        feeCategory: 'Transaction Fees',
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        accountType: 'bank',
        date: '2026-11-21',
        note: 'Monthly DCA'
    });

    assert.strictEqual(validation.isValid, true);
    assert.ok(validation.sanitizedData);

    const plan = planInvestmentLogCreate(validation.sanitizedData, { name: validation.sanitizedData.holdingName, totalInvested: 0, currentValue: 0 });

    assert.strictEqual(plan.holdingDelta.mode, 'increment');
    assert.strictEqual(plan.holdingDelta.totalInvestedDelta, 9050);
    assert.strictEqual(plan.holdingDelta.currentValueDelta, 9050);

    assert.strictEqual(plan.accountDelta.accountId, 'acc_bpi');
    assert.strictEqual(plan.accountDelta.principalDelta, -9050);
    assert.strictEqual(plan.accountDelta.feeDelta, -50);
    assert.strictEqual(plan.accountDelta.netBalanceDelta, -9100);

    assert.strictEqual(plan.ledgerTransactions.length, 2);
    assert.strictEqual(plan.ledgerTransactions[0].type, 'expense');
    assert.strictEqual(plan.ledgerTransactions[0].amount, 9050);
    assert.strictEqual(plan.ledgerTransactions[0].category, 'Investments');
    assert.strictEqual(plan.ledgerTransactions[0].accountId, 'acc_bpi');

    assert.strictEqual(plan.ledgerTransactions[1].type, 'expense');
    assert.strictEqual(plan.ledgerTransactions[1].amount, 50);
    assert.strictEqual(plan.ledgerTransactions[1].category, 'Transaction Fees');
    assert.strictEqual(plan.ledgerTransactions[1].accountId, 'acc_bpi');

    assert.strictEqual(plan.logPayload.amount, 9050);
    assert.strictEqual(plan.logPayload.fee, 50);
    assert.strictEqual(plan.logPayload.feeCategory, 'Transaction Fees');
});

test('12. Zero and blank fees normalize to 0 and emit only the single financing transaction', () => {
    for (const rawFee of ['', '0', undefined, null]) {
        const validation = validateInvestmentLogInput({
            userId: 'u1',
            holdingId: 'h1',
            holdingName: 'FMETF',
            type: 'contribution',
            amount: 9050,
            fee: rawFee,
            sourceAccountId: 'acc_bpi',
            sourceAccountName: 'BPI Personal',
            accountType: 'bank',
            date: '2026-11-21'
        });

        assert.strictEqual(validation.isValid, true);
        assert.strictEqual(validation.sanitizedData?.fee, 0);

        const plan = planInvestmentLogCreate(validation.sanitizedData, { name: validation.sanitizedData.holdingName, totalInvested: 0, currentValue: 0 });
        assert.strictEqual(plan.accountDelta.feeDelta, 0);
        assert.strictEqual(plan.accountDelta.netBalanceDelta, -9050);
        assert.strictEqual(plan.ledgerTransactions.length, 1);
        assert.strictEqual(plan.ledgerTransactions[0].category, 'Investments');
        assert.strictEqual(plan.logPayload.feeCategory, undefined);
    }
});

test('13. Dividend and withdrawal with fee compute single aggregated net inflow (amount - fee)', () => {
    const divValidation = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h1',
        holdingName: 'REIT Fund',
        type: 'dividend',
        amount: 1000,
        fee: 50,
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        accountType: 'bank',
        date: '2026-11-21'
    });
    assert.strictEqual(divValidation.isValid, true);
    const divPlan = planInvestmentLogCreate(divValidation.sanitizedData, { name: divValidation.sanitizedData.holdingName, totalInvested: 0, currentValue: 0 });

    assert.strictEqual(divPlan.holdingDelta.mode, 'none');
    assert.strictEqual(divPlan.holdingDelta.totalInvestedDelta, 0);
    assert.strictEqual(divPlan.holdingDelta.currentValueDelta, 0);
    assert.strictEqual(divPlan.accountDelta.netBalanceDelta, 950);
    assert.strictEqual(divPlan.ledgerTransactions.length, 2);
    assert.strictEqual(divPlan.ledgerTransactions[0].type, 'income');
    assert.strictEqual(divPlan.ledgerTransactions[0].amount, 1000);
    assert.strictEqual(divPlan.ledgerTransactions[0].category, 'Investments');
    assert.strictEqual(divPlan.ledgerTransactions[1].type, 'expense');
    assert.strictEqual(divPlan.ledgerTransactions[1].amount, 50);
    assert.strictEqual(divPlan.ledgerTransactions[1].category, DEFAULT_INVESTMENT_FEE_CATEGORY);

    const wdrValidation = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h1',
        holdingName: 'REIT Fund',
        type: 'withdrawal',
        amount: 9050,
        fee: 50,
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        accountType: 'bank',
        date: '2026-11-21'
    });
    assert.strictEqual(wdrValidation.isValid, true);
    const wdrPlan = planInvestmentLogCreate(wdrValidation.sanitizedData, { name: wdrValidation.sanitizedData.holdingName, totalInvested: 0, currentValue: 0 });

    assert.strictEqual(wdrPlan.holdingDelta.mode, 'increment');
    assert.strictEqual(wdrPlan.holdingDelta.currentValueDelta, -9050);
    assert.strictEqual(wdrPlan.holdingDelta.totalInvestedDelta, 0);
    assert.strictEqual(wdrPlan.accountDelta.netBalanceDelta, 9000);
    assert.strictEqual(wdrPlan.ledgerTransactions.length, 2);
    assert.strictEqual(wdrPlan.ledgerTransactions[0].type, 'income');
    assert.strictEqual(wdrPlan.ledgerTransactions[0].amount, 9050);
    assert.strictEqual(wdrPlan.ledgerTransactions[0].category, 'Investments');
    assert.strictEqual(wdrPlan.ledgerTransactions[1].type, 'expense');
    assert.strictEqual(wdrPlan.ledgerTransactions[1].amount, 50);
    assert.strictEqual(wdrPlan.ledgerTransactions[1].category, DEFAULT_INVESTMENT_FEE_CATEGORY);
});

test('14. Boundary validation rejects negative fee, NaN fee, and inflow fee > amount while allowing outflow fee > principal', () => {
    const negFee = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h1',
        holdingName: 'BTC',
        type: 'contribution',
        amount: 1000,
        fee: -5,
        sourceAccountId: 'acc_bpi',
        accountType: 'bank',
        date: '2026-11-21'
    });
    assert.strictEqual(negFee.isValid, false);
    assert.ok(negFee.errors.fee);

    const nanFee = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h1',
        holdingName: 'BTC',
        type: 'contribution',
        amount: 1000,
        fee: 'abc',
        sourceAccountId: 'acc_bpi',
        accountType: 'bank',
        date: '2026-11-21'
    });
    assert.strictEqual(nanFee.isValid, false);
    assert.ok(nanFee.errors.fee);

    const divOverFee = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h1',
        holdingName: 'REIT',
        type: 'dividend',
        amount: 100,
        fee: 150,
        sourceAccountId: 'acc_bpi',
        accountType: 'bank',
        date: '2026-11-21'
    });
    assert.strictEqual(divOverFee.isValid, false);
    assert.match(divOverFee.errors.fee, /cannot exceed the dividend amount/i);

    const wdrOverFee = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h1',
        holdingName: 'REIT',
        type: 'withdrawal',
        amount: 500,
        fee: 500.01,
        sourceAccountId: 'acc_bpi',
        accountType: 'bank',
        date: '2026-11-21'
    });
    assert.strictEqual(wdrOverFee.isValid, false);
    assert.match(wdrOverFee.errors.fee, /cannot exceed the withdrawal amount/i);

    const contribWireFee = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h1',
        holdingName: 'IBKR',
        type: 'contribution',
        amount: 100,
        fee: 150,
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        accountType: 'bank',
        date: '2026-11-21'
    });
    assert.strictEqual(contribWireFee.isValid, true);
    const contribPlan = planInvestmentLogCreate(contribWireFee.sanitizedData, { name: contribWireFee.sanitizedData.holdingName, totalInvested: 0, currentValue: 0 });
    assert.strictEqual(contribPlan.accountDelta.netBalanceDelta, -250);
});

test('15. Strict double-entry guard rejects fee > 0 when unlinked (-- No Account Sync --) and permits fee === 0 unlinked', () => {
    const unlinkedWithFee = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h1',
        holdingName: 'MP2',
        type: 'contribution',
        amount: 9050,
        fee: 50,
        sourceAccountId: '',
        date: '2026-11-21'
    });
    assert.strictEqual(unlinkedWithFee.isValid, false);
    assert.match(unlinkedWithFee.errors.fee, /Double-Entry Invariant Violation/i);

    const unlinkedZeroFee = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h1',
        holdingName: 'MP2',
        type: 'contribution',
        amount: 9050,
        fee: 0,
        sourceAccountId: '',
        date: '2026-11-21'
    });
    assert.strictEqual(unlinkedZeroFee.isValid, true);
    const plan = planInvestmentLogCreate(unlinkedZeroFee.sanitizedData, { name: unlinkedZeroFee.sanitizedData.holdingName, totalInvested: 0, currentValue: 0 });
    assert.strictEqual(plan.accountDelta.netBalanceDelta, 0);
    assert.strictEqual(plan.ledgerTransactions.length, 0);
});

test('16. Leaf account & non-credit invariant rejects group headers and credit cards', () => {
    const accounts = [
        { id: 'acc_group_flag', name: 'Flagged Group', type: 'bank', isGroupHeader: true },
        { id: 'acc_bpi_group', name: 'BPI', type: 'bank' },
        { id: 'acc_bpi_personal', name: 'BPI Personal', type: 'bank', parentAccountId: 'acc_bpi_group' },
        { id: 'acc_credit', name: 'BPI Credit Card', type: 'credit' }
    ];

    const flaggedRes = validateInvestmentLogInput(
        {
            userId: 'u1',
            holdingId: 'h1',
            holdingName: 'MP2',
            type: 'contribution',
            amount: 5000,
            sourceAccountId: 'acc_group_flag',
            date: '2026-11-21'
        },
        { accounts }
    );
    assert.strictEqual(flaggedRes.isValid, false);
    assert.ok(flaggedRes.errors.sourceAccountId);

    const parentRes = validateInvestmentLogInput(
        {
            userId: 'u1',
            holdingId: 'h1',
            holdingName: 'MP2',
            type: 'contribution',
            amount: 5000,
            sourceAccountId: 'acc_bpi_group',
            date: '2026-11-21'
        },
        { accounts }
    );
    assert.strictEqual(parentRes.isValid, false);
    assert.ok(parentRes.errors.sourceAccountId);

    const creditRes = validateInvestmentLogInput(
        {
            userId: 'u1',
            holdingId: 'h1',
            holdingName: 'MP2',
            type: 'contribution',
            amount: 5000,
            sourceAccountId: 'acc_credit',
            date: '2026-11-21'
        },
        { accounts }
    );
    assert.strictEqual(creditRes.isValid, false);
    assert.ok(creditRes.errors.sourceAccountId);

    const leafRes = validateInvestmentLogInput(
        {
            userId: 'u1',
            holdingId: 'h1',
            holdingName: 'MP2',
            type: 'contribution',
            amount: 5000,
            fee: 25,
            sourceAccountId: 'acc_bpi_personal',
            date: '2026-11-21'
        },
        { accounts }
    );
    assert.strictEqual(leafRes.isValid, true);
    assert.strictEqual(leafRes.sanitizedData?.sourceAccountName, 'BPI Personal');
    assert.strictEqual(leafRes.sanitizedData?.accountType, 'bank');
});

test('17. Fee category resolution matches expense categories case-insensitively and blocks reserved non-operating categories', () => {
    const categories = [
        { id: 'cat_inc_fees', name: 'Transaction Fees', type: 'income' },
        { id: 'cat_tx_fees', name: 'Transaction Fees', type: 'expense' },
        { id: 'cat_bank_fees', name: 'Bank Charges', type: 'expense' }
    ];

    const matched = resolveInvestmentFeeCategory('transaction fees', undefined, categories);
    assert.strictEqual(matched.feeCategory, 'Transaction Fees');
    assert.strictEqual(matched.feeCategoryId, 'cat_tx_fees');
    assert.strictEqual(matched.isReservedNonOperating, false);

    const fallback = resolveInvestmentFeeCategory(undefined, undefined, []);
    assert.strictEqual(fallback.feeCategory, 'Transaction Fees');
    assert.strictEqual(fallback.feeCategoryId, undefined);
    assert.strictEqual(fallback.isReservedNonOperating, false);

    for (const reserved of RESERVED_NON_OPERATING_CATEGORIES) {
        const res = validateInvestmentLogInput({
            userId: 'u1',
            holdingId: 'h1',
            holdingName: 'FMETF',
            type: 'contribution',
            amount: 5000,
            fee: 50,
            feeCategory: reserved,
            sourceAccountId: 'acc_bpi',
            accountType: 'bank',
            date: '2026-11-21'
        });
        assert.strictEqual(res.isValid, false, `Expected reserved category "${reserved}" to be rejected`);
        assert.ok(res.errors.feeCategory);
    }
});

test('18. Unified calculatePortfolioMetrics matches single-holding XIRR/yield, ignores orphan logs, and formatInvestmentLogNetPreview formats strings', () => {
    const holding = {
        id: 'h1',
        userId: 'u1',
        name: 'Index Fund',
        categoryId: 'cat1',
        categoryName: 'Equities',
        institution: 'COL Financial',
        totalInvested: 110000,
        currentValue: 130000,
        createdAt: new Date('2023-01-01')
    };

    const activeLogs = [
        {
            id: 'l1',
            userId: 'u1',
            holdingId: 'h1',
            holdingName: 'Index Fund',
            type: 'contribution',
            amount: 10000,
            date: new Date('2023-06-01')
        },
        {
            id: 'l2',
            userId: 'u1',
            holdingId: 'h1',
            holdingName: 'Index Fund',
            type: 'dividend',
            amount: 4000,
            date: new Date('2023-10-01')
        }
    ];

    const orphanLogs = [
        {
            id: 'l_orphan_1',
            userId: 'u1',
            holdingId: 'deleted_holding',
            holdingName: 'Deleted Holding',
            type: 'dividend',
            amount: 99999,
            date: new Date('2023-11-01')
        },
        {
            id: 'l_orphan_2',
            userId: 'u1',
            holdingId: 'deleted_holding',
            holdingName: 'Deleted Holding',
            type: 'contribution',
            amount: 50000,
            date: new Date('2020-01-01')
        }
    ];

    const today = new Date('2024-01-01');
    const singleMetrics = calculateHoldingMetrics(holding, activeLogs, today);
    const portfolioMetrics = calculatePortfolioMetrics([holding], [...activeLogs, ...orphanLogs], today);

    assert.strictEqual(portfolioMetrics.totalValue, 130000);
    assert.strictEqual(portfolioMetrics.totalInvested, 110000);
    assert.strictEqual(portfolioMetrics.unrealizedPL, 20000);
    assert.strictEqual(portfolioMetrics.portfolioAgeDays, singleMetrics.holdingAgeDays);
    assert.strictEqual(portfolioMetrics.isXirrUnlocked, singleMetrics.isXirrUnlocked);
    assert.strictEqual(portfolioMetrics.annualizedXirrPct, singleMetrics.annualizedXirrPct);
    assert.strictEqual(portfolioMetrics.trailing12mDividendYield, singleMetrics.trailing12mDividendYield);
    assert.strictEqual(portfolioMetrics.totalDividends, singleMetrics.totalDividends);

    const contribPreview = formatInvestmentLogNetPreview({
        type: 'contribution',
        amount: '9050',
        fee: '50',
        accountName: 'BPI Personal',
        feeCategory: 'Transaction Fees'
    });
    assert.strictEqual(contribPreview.hasAccount, true);
    assert.strictEqual(contribPreview.direction, 'outflow');
    assert.strictEqual(contribPreview.netAccountAmount, 9100);
    assert.strictEqual(contribPreview.summaryText, 'Total deducted from BPI Personal: ₱9,100.00');
    assert.strictEqual(contribPreview.detailText, '₱9,050.00 capital contribution + ₱50.00 fee • Transaction Fees');

    const divPreview = formatInvestmentLogNetPreview({
        type: 'dividend',
        amount: 1000,
        fee: 50,
        accountName: 'BPI Personal',
        feeCategory: 'Transaction Fees'
    });
    assert.strictEqual(divPreview.hasAccount, true);
    assert.strictEqual(divPreview.direction, 'inflow');
    assert.strictEqual(divPreview.netAccountAmount, 950);
    assert.strictEqual(divPreview.summaryText, 'Net credited to BPI Personal: ₱950.00');
    assert.strictEqual(divPreview.detailText, '₱1,000.00 dividend payout − ₱50.00 fee • Transaction Fees');

    const wdrPreview = formatInvestmentLogNetPreview({
        type: 'withdrawal',
        amount: 9050,
        fee: 50,
        accountName: 'BPI Personal',
        feeCategory: 'Transaction Fees'
    });
    assert.strictEqual(wdrPreview.direction, 'inflow');
    assert.strictEqual(wdrPreview.netAccountAmount, 9000);
    assert.strictEqual(wdrPreview.summaryText, 'Net credited to BPI Personal: ₱9,000.00');

    const unlinkedPreview = formatInvestmentLogNetPreview({
        type: 'contribution',
        amount: 9050,
        fee: 50,
        accountName: ''
    });
    assert.strictEqual(unlinkedPreview.hasAccount, false);
    assert.strictEqual(unlinkedPreview.direction, 'none');
    assert.strictEqual(unlinkedPreview.feeAmount, 0);
    assert.strictEqual(unlinkedPreview.netAccountAmount, 0);
    assert.strictEqual(unlinkedPreview.summaryText, 'Holding-only update (no account or fee sync)');
    assert.strictEqual(
        unlinkedPreview.detailText,
        'Best for historical backfills or untracked accounts. No bank balance or ledger transaction is recorded (log standalone fees via Home → Add Transaction).'
    );
});

test('19. Modal CSS Containment Regression: .inv-modal-overlay owns overflow-y: auto and .inv-modal-content uses overflow: visible', () => {
    const cssPath = path.resolve('src/pages/InvestmentsPage.css');
    const cssContent = fs.readFileSync(cssPath, 'utf-8');

    const overlayMatch = cssContent.match(/\.inv-modal-overlay\s*\{([^}]+)\}/);
    assert.ok(overlayMatch, '.inv-modal-overlay rule must exist in InvestmentsPage.css');
    assert.match(overlayMatch[1], /overflow-y:\s*auto/, '.inv-modal-overlay must own overflow-y: auto');
    assert.match(overlayMatch[1], /overscroll-behavior:\s*contain/, '.inv-modal-overlay must specify overscroll-behavior: contain');

    const contentMatch = cssContent.match(/\.inv-modal-content\s*\{([^}]+)\}/);
    assert.ok(contentMatch, '.inv-modal-content rule must exist in InvestmentsPage.css');
    assert.match(contentMatch[1], /overflow:\s*visible/, '.inv-modal-content must specify overflow: visible so Combobox popovers are never clipped');
    assert.match(contentMatch[1], /max-height:\s*none/, '.inv-modal-content must specify max-height: none so mobile footer buttons never clip');
    assert.match(contentMatch[1], /margin:\s*auto/, '.inv-modal-content must specify margin: auto for safe flex scroll centering');

    const allContentBlocks = [...cssContent.matchAll(/\.inv-modal-content\s*\{([^}]+)\}/g)];
    assert.ok(allContentBlocks.length > 0);
    for (const block of allContentBlocks) {
        assert.doesNotMatch(
            block[1],
            /overflow-y:\s*auto/,
            '.inv-modal-content must never use overflow-y: auto'
        );
    }

    assert.match(
        cssContent,
        /@media\s*\(max-width:\s*(?:768|540)px\)[\s\S]*?\.inv-modal-overlay\s*\{[^}]*padding-bottom:\s*calc\(5\.5rem/,
        'Responsive mobile/tablet overlay must include bottom clearance above MobileBottomNav'
    );
});

test('20. 8-Decimal Proportional Share Default & DRIP Reinvested Dividend Non-Double-Count in XIRR', () => {
    const shares = calculateProportionalShares(0.08045093, 100000, 50000);
    assert.strictEqual(shares, 0.04022547);

    const holding = {
        id: 'h_drip',
        userId: 'u1',
        name: 'Staked ETH',
        categoryId: 'c1',
        categoryName: 'Crypto',
        institution: 'Lido',
        totalInvested: 100000,
        currentValue: 115000,
        createdAt: new Date('2025-01-01T00:00:00Z')
    };

    const reinvestLogs = [
        {
            id: 'l_drip',
            userId: 'u1',
            holdingId: 'h_drip',
            holdingName: 'Staked ETH',
            type: 'dividend',
            amount: 15000,
            reinvestIntoValue: true,
            date: new Date('2025-07-01T00:00:00Z')
        }
    ];

    const plainHolding = { ...holding };
    const evalDate = new Date('2026-01-01T00:00:00Z');
    const dripMetrics = calculateHoldingMetrics(holding, reinvestLogs, evalDate);
    const noDivMetrics = calculateHoldingMetrics(plainHolding, [], evalDate);

    // Reinvested dividend stays in totalDividends & yield, but does NOT double-count in XIRR (15% return, not ~31%)
    assert.strictEqual(dripMetrics.totalDividends, 15000);
    assert.ok(dripMetrics.trailing12mDividendYield > 12);
    assert.strictEqual(dripMetrics.annualizedXirrPct, noDivMetrics.annualizedXirrPct);
    assert.ok(dripMetrics.annualizedXirrPct !== null && dripMetrics.annualizedXirrPct > 14 && dripMetrics.annualizedXirrPct < 16);
});
