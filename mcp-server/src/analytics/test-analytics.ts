/**
 * @purpose Deterministic unit verification suite for analytics engine, timeframe math, and Zod schemas.
 *
 * @primitive Analytics Verification Suite
 *
 * @sideEffects Pure in-memory assertions testing centavo rounding, period comparison, and balance sheets.
 */

import assert from 'assert';
import {
    resolveTimeframe,
    resolvePriorPeriod,
    createTzDate
} from './timeframes.js';
import {
    roundToCentavos,
    getCategoryAmounts,
    aggregateSpendingSummary,
    comparePeriods,
    type RawTransactionDoc
} from './engine.js';
import {
    GetSpendingSummarySchema,
    CompareSpendingPeriodsSchema,
    GetBalanceSheetSummarySchema,
    GetDebtSummarySchema
} from '../tools/analytics.js';

console.log('===============================================================');
console.log('🧪 VERIFICATION SUITE: Deterministic Financial Analytics');
console.log('===============================================================\n');

let totalTests = 0;
let passedTests = 0;

function test(name: string, fn: () => void) {
    totalTests++;
    try {
        fn();
        console.log(`  ✅ [PASS] ${name}`);
        passedTests++;
    } catch (err: unknown) {
        console.error(`  ❌ [FAIL] ${name}`);
        console.error('    ', err instanceof Error ? err.message : err);
    }
}

// -----------------------------------------------------------------------------
// 1. TIMEFRAME & TIMEZONE TESTS
// -----------------------------------------------------------------------------
console.log('--- 1. Timezone & Timeframe Boundaries ---');

test('createTzDate produces exact UTC instant for Manila midnight', () => {
    // 2026-10-16 00:00:00 in Asia/Manila (UTC+8) is 2026-10-15 16:00:00 UTC
    const d = createTzDate(2026, 10, 16, 0, 0, 0, 0, 'Asia/Manila');
    assert.strictEqual(d.toISOString(), '2026-10-15T16:00:00.000Z');
});

test('createTzDate produces exact UTC instant for Manila end-of-day', () => {
    // 2026-10-16 23:59:59.999 in Asia/Manila (UTC+8) is 2026-10-16 15:59:59.999 UTC
    const d = createTzDate(2026, 10, 16, 23, 59, 59, 999, 'Asia/Manila');
    assert.strictEqual(d.toISOString(), '2026-10-16T15:59:59.999Z');
});

test('resolveTimeframe handles "today" preset deterministically', () => {
    const ref = new Date('2026-10-16T08:00:00Z'); // 4:00 PM Manila on Oct 16
    const res = resolveTimeframe('today', { referenceDate: ref, timeZone: 'Asia/Manila' });
    assert.strictEqual(res.formattedStart, '2026-10-16');
    assert.strictEqual(res.formattedEnd, '2026-10-16');
    assert.strictEqual(res.startDate.toISOString(), '2026-10-15T16:00:00.000Z');
    assert.strictEqual(res.endDate.toISOString(), '2026-10-16T15:59:59.999Z');
});

test('resolveTimeframe handles "yesterday" preset deterministically', () => {
    const ref = new Date('2026-10-16T08:00:00Z'); // Oct 16 Manila
    const res = resolveTimeframe('yesterday', { referenceDate: ref, timeZone: 'Asia/Manila' });
    assert.strictEqual(res.formattedStart, '2026-10-15');
    assert.strictEqual(res.formattedEnd, '2026-10-15');
});

test('resolveTimeframe handles "this_week" Monday-Sunday boundary', () => {
    const ref = new Date('2026-10-16T08:00:00Z'); // Friday, Oct 16, 2026
    const res = resolveTimeframe('this_week', { referenceDate: ref, timeZone: 'Asia/Manila' });
    assert.strictEqual(res.formattedStart, '2026-10-12'); // Monday
    assert.strictEqual(res.formattedEnd, '2026-10-18');   // Sunday
});

test('resolveTimeframe handles "last_week" Monday-Sunday boundary', () => {
    const ref = new Date('2026-10-16T08:00:00Z'); // Friday, Oct 16, 2026
    const res = resolveTimeframe('last_week', { referenceDate: ref, timeZone: 'Asia/Manila' });
    assert.strictEqual(res.formattedStart, '2026-10-05'); // Previous Monday
    assert.strictEqual(res.formattedEnd, '2026-10-11');   // Previous Sunday
});

test('resolveTimeframe handles "this_month" and "last_month"', () => {
    const ref = new Date('2026-10-16T08:00:00Z'); // Oct 16, 2026
    const thisMonth = resolveTimeframe('this_month', { referenceDate: ref, timeZone: 'Asia/Manila' });
    assert.strictEqual(thisMonth.formattedStart, '2026-10-01');
    assert.strictEqual(thisMonth.formattedEnd, '2026-10-31');

    const lastMonth = resolveTimeframe('last_month', { referenceDate: ref, timeZone: 'Asia/Manila' });
    assert.strictEqual(lastMonth.formattedStart, '2026-09-01');
    assert.strictEqual(lastMonth.formattedEnd, '2026-09-30');
});

test('resolveTimeframe handles "custom" range', () => {
    const res = resolveTimeframe('custom', {
        startDate: '2026-05-01',
        endDate: '2026-05-15',
        timeZone: 'Asia/Manila'
    });
    assert.strictEqual(res.formattedStart, '2026-05-01');
    assert.strictEqual(res.formattedEnd, '2026-05-15');
});

test('resolvePriorPeriod calculates contiguous preceding window', () => {
    const ref = new Date('2026-10-16T08:00:00Z');
    const thisMonth = resolveTimeframe('this_month', { referenceDate: ref, timeZone: 'Asia/Manila' });
    const prior = resolvePriorPeriod(thisMonth);
    // Prior period to Oct 1-31 (31 days) is Aug 31 to Sep 30 (31 days)
    assert.strictEqual(prior.formattedEnd, '2026-09-30');
});

// -----------------------------------------------------------------------------
// 2. MATHEMATICAL AGGREGATION & ITEMIZATION PRORATION
// -----------------------------------------------------------------------------
console.log('\n--- 2. Itemized Proration & GAAP Exclusions ---');

test('roundToCentavos correctly rounds float edge cases', () => {
    assert.strictEqual(roundToCentavos(1.005), 1.01);
    assert.strictEqual(roundToCentavos(10.254), 10.25);
    assert.strictEqual(roundToCentavos(10.256), 10.26);
});

test('getCategoryAmounts explodes itemized receipt with proration', () => {
    const tx: RawTransactionDoc = {
        id: 'tx_receipt_1',
        userId: 'u1',
        type: 'expense',
        amount: 1500.00,
        category: 'Food & Dining',
        date: new Date(),
        itemizedBreakdown: [
            { name: 'Apples & Bananas', price: 600, proratedTotal: 650, category: 'Groceries' },
            { name: 'Shampoo & Soap', price: 400, proratedTotal: 450, category: 'Personal Care' },
            { name: 'Lunch Bento', price: 350, proratedTotal: 400, category: 'Food & Dining' }
        ]
    };

    const breakdown = getCategoryAmounts(tx);
    assert.strictEqual(breakdown.length, 3);

    const sum = breakdown.reduce((acc, b) => acc + b.amount, 0);
    assert.strictEqual(roundToCentavos(sum), 1500.00);

    const groceries = breakdown.find(b => b.category === 'Groceries');
    assert.strictEqual(groceries?.amount, 650);

    const personalCare = breakdown.find(b => b.category === 'Personal Care');
    assert.strictEqual(personalCare?.amount, 450);

    const dining = breakdown.find(b => b.category === 'Food & Dining');
    assert.strictEqual(dining?.amount, 400);
});

test('getCategoryAmounts handles unitemized discrepancy gracefully', () => {
    const tx: RawTransactionDoc = {
        id: 'tx_receipt_2',
        userId: 'u1',
        type: 'expense',
        amount: 1000.00,
        category: 'General Expense',
        date: new Date(),
        itemizedBreakdown: [
            { name: 'Item A', price: 800, proratedTotal: 800, category: 'Shopping' }
        ]
    };

    const breakdown = getCategoryAmounts(tx);
    const shopping = breakdown.find(b => b.category === 'Shopping');
    assert.strictEqual(shopping?.amount, 800);

    const residual = breakdown.find(b => b.category === 'General Expense');
    assert.strictEqual(residual?.amount, 200);

    const sum = breakdown.reduce((acc, b) => acc + b.amount, 0);
    assert.strictEqual(roundToCentavos(sum), 1000.00);
});

test('aggregateSpendingSummary excludes GAAP Debt Repayment financing flows', () => {
    const tf = resolveTimeframe('this_month', { timeZone: 'Asia/Manila' });
    const docs: RawTransactionDoc[] = [
        {
            id: 'tx_normal_expense',
            userId: 'u1',
            type: 'expense',
            amount: 500,
            category: 'Food & Dining',
            date: new Date()
        },
        {
            id: 'tx_debt_repayment',
            userId: 'u1',
            type: 'expense',
            amount: 2000,
            category: 'Debt Repayment', // GAAP financing flow: must be excluded!
            date: new Date()
        },
        {
            id: 'tx_salary_income',
            userId: 'u1',
            type: 'income',
            amount: 35000,
            category: 'Salary / Income',
            date: new Date()
        }
    ];

    const summary = aggregateSpendingSummary(docs, false, { timeframe: tf });
    // Total expense must be 500, NOT 2500!
    assert.strictEqual(summary.totalExpense, 500);
    assert.strictEqual(summary.totalIncome, 35000);
    assert.strictEqual(summary.netSavings, 34500);
});

test('aggregateSpendingSummary excludes account transfers', () => {
    const tf = resolveTimeframe('this_month', { timeZone: 'Asia/Manila' });
    const docs: RawTransactionDoc[] = [
        {
            id: 'tx_transfer',
            userId: 'u1',
            type: 'transfer',
            amount: 5000,
            category: 'Transfer',
            date: new Date()
        },
        {
            id: 'tx_dining',
            userId: 'u1',
            type: 'expense',
            amount: 300,
            category: 'Food & Dining',
            date: new Date()
        }
    ];

    const summary = aggregateSpendingSummary(docs, false, { timeframe: tf });
    assert.strictEqual(summary.totalExpense, 300);
    assert.strictEqual(summary.totalIncome, 0);
});

test('aggregateSpendingSummary calculates top categories and merchant', () => {
    const tf = resolveTimeframe('this_month', { timeZone: 'Asia/Manila' });
    const docs: RawTransactionDoc[] = [
        {
            id: 'tx_1',
            userId: 'u1',
            type: 'expense',
            amount: 1200,
            category: 'Food & Dining',
            merchant: 'SM Supermarket',
            date: new Date()
        },
        {
            id: 'tx_2',
            userId: 'u1',
            type: 'expense',
            amount: 800,
            category: 'Food & Dining',
            merchant: 'SM Supermarket',
            date: new Date()
        },
        {
            id: 'tx_3',
            userId: 'u1',
            type: 'expense',
            amount: 500,
            category: 'Transportation',
            merchant: 'Grab',
            date: new Date()
        }
    ];

    const summary = aggregateSpendingSummary(docs, false, { timeframe: tf });
    assert.strictEqual(summary.totalExpense, 2500);
    assert.strictEqual(summary.topCategories.length, 2);
    assert.strictEqual(summary.topCategories[0].category, 'Food & Dining');
    assert.strictEqual(summary.topCategories[0].amount, 2000);
    assert.strictEqual(summary.topCategories[0].percentage, 80);
    assert.strictEqual(summary.topMerchant?.name, 'SM Supermarket');
    assert.strictEqual(summary.topMerchant?.amount, 2000);
});

test('comparePeriods computes correct delta, percentage, and trend', () => {
    const tfA = resolveTimeframe('this_month', { timeZone: 'Asia/Manila' });
    const tfB = resolveTimeframe('last_month', { timeZone: 'Asia/Manila' });

    const summaryA = aggregateSpendingSummary(
        [{ id: '1', userId: 'u', type: 'expense', amount: 8000, category: 'Dining', date: new Date() }],
        false,
        { timeframe: tfA }
    );

    const summaryB = aggregateSpendingSummary(
        [{ id: '2', userId: 'u', type: 'expense', amount: 10000, category: 'Dining', date: new Date() }],
        false,
        { timeframe: tfB }
    );

    const comparison = comparePeriods(summaryA, summaryB);
    assert.strictEqual(comparison.deltaAmount, -2000);
    assert.strictEqual(comparison.percentageChange, -20);
    assert.strictEqual(comparison.trend, 'DECREASED');
});

// -----------------------------------------------------------------------------
// 3. ZOD SCHEMA VALIDATION TESTS
// -----------------------------------------------------------------------------
console.log('\n--- 3. Zod Tool Schema Validation ---');

test('GetSpendingSummarySchema validates preset and custom timeframes', () => {
    const validPreset = GetSpendingSummarySchema.parse({ timeframe: 'this_month' });
    assert.strictEqual(validPreset.timeframe, 'this_month');
    assert.strictEqual(validPreset.limitCategories, 5);

    const validCustom = GetSpendingSummarySchema.parse({
        timeframe: 'custom',
        startDate: '2026-10-01',
        endDate: '2026-10-15'
    });
    assert.strictEqual(validCustom.startDate, '2026-10-01');

    assert.throws(() => {
        GetSpendingSummarySchema.parse({ timeframe: 'invalid_preset' });
    });
});

test('CompareSpendingPeriodsSchema validates period parameters', () => {
    const valid = CompareSpendingPeriodsSchema.parse({
        periodA: 'this_month',
        periodB: 'last_month',
        categoryName: 'Food & Dining'
    });
    assert.strictEqual(valid.periodA, 'this_month');
    assert.strictEqual(valid.periodB, 'last_month');
});

test('aggregateSpendingSummary resolves hierarchical category filter correctly', () => {
    const tf = resolveTimeframe('this_month', { timeZone: 'Asia/Manila' });
    const userCategories = [
        { id: 'cat_food', name: 'Food & Dining', parentCategoryId: null },
        { id: 'cat_groceries', name: 'Groceries & Supermarket', parentCategoryId: 'cat_food' },
        { id: 'cat_coffee', name: 'Coffee & Cafes', parentCategoryId: 'cat_food' },
        { id: 'cat_transport', name: 'Transportation', parentCategoryId: null }
    ];

    const docs: RawTransactionDoc[] = [
        {
            id: 'tx_groc',
            userId: 'u1',
            type: 'expense',
            amount: 1500,
            category: 'Groceries & Supermarket',
            categoryId: 'cat_groceries',
            date: new Date()
        },
        {
            id: 'tx_cafe',
            userId: 'u1',
            type: 'expense',
            amount: 250,
            category: 'Coffee & Cafes',
            categoryId: 'cat_coffee',
            date: new Date()
        },
        {
            id: 'tx_transpo',
            userId: 'u1',
            type: 'expense',
            amount: 300,
            category: 'Transportation',
            categoryId: 'cat_transport',
            date: new Date()
        }
    ];

    // Filter by PARENT category 'Food & Dining'
    const summary = aggregateSpendingSummary(docs, false, {
        timeframe: tf,
        categoryName: 'Food & Dining',
        categories: userCategories
    });

    // Should include both Groceries (1500) and Coffee (250) = 1750, but NOT Transportation (300)
    assert.strictEqual(summary.totalExpense, 1750);
    assert.strictEqual(summary.transactionCount, 2);
});

test('getCategoryAmounts excludes receivables for modern categorySplits and legacy L2/L3 itemizedBreakdown (AGE-64 P1-1)', () => {
    const modernMixed: RawTransactionDoc = {
        id: 'tx_m1',
        userId: 'u1',
        type: 'expense',
        amount: 1200,
        category: 'Groceries',
        categoryId: 'cat_groc',
        date: new Date(),
        categorySplits: [
            { category: 'Groceries', categoryId: 'cat_groc', amount: 550, isReceivable: false },
            { category: 'Household', categoryId: 'cat_house', amount: 300, isReceivable: false },
            { category: 'Account Receivable', amount: 350, isReceivable: true }
        ]
    };
    const m1Res = getCategoryAmounts(modernMixed);
    assert.strictEqual(m1Res.length, 2);
    assert.strictEqual(m1Res.reduce((s, r) => s + r.amount, 0), 850);

    const legacyMixedL3: RawTransactionDoc = {
        id: 'tx_l3',
        userId: 'u1',
        type: 'expense',
        amount: 1000,
        category: 'Groceries',
        categoryId: 'cat_groc',
        date: new Date(),
        itemizedBreakdown: [
            { name: 'Rice', price: 600, proratedTotal: 600, category: 'Groceries', categoryId: 'cat_groc', isReceivable: false },
            { name: 'Alice Meat', price: 400, proratedTotal: 400, category: 'Account Receivable', isReceivable: true }
        ]
    };
    const l3Res = getCategoryAmounts(legacyMixedL3);
    assert.strictEqual(l3Res.length, 1);
    assert.strictEqual(l3Res[0].category, 'Groceries');
    assert.strictEqual(l3Res[0].amount, 600);

    const legacyAllReceivable: RawTransactionDoc = {
        id: 'tx_all_ar',
        userId: 'u1',
        type: 'expense',
        amount: 400,
        category: 'Account Receivable',
        date: new Date(),
        itemizedBreakdown: [
            { name: 'Alice Only', price: 400, proratedTotal: 400, category: 'Account Receivable', isReceivable: true }
        ]
    };
    const arRes = getCategoryAmounts(legacyAllReceivable);
    assert.deepStrictEqual(arRes, []);
});

test('GetBalanceSheetSummarySchema defaults gracefully', () => {
    const valid = GetBalanceSheetSummarySchema.parse({});
    assert.deepStrictEqual(valid, {});
});

test('GetDebtSummarySchema validates default receivable type', () => {
    const valid = GetDebtSummarySchema.parse({});
    assert.strictEqual(valid.type, 'receivable');
    assert.strictEqual(valid.limit, 5);
});

test('AGE-65: aggregateSpendingSummary includes contact-funded single/split expenses, excludes Debt Repayment & Debt / Receivable, and respects accountId filter', () => {
    const txs: RawTransactionDoc[] = [
        {
            id: 'tx_cf_single',
            userId: 'u1',
            type: 'expense',
            amount: 500,
            category: 'Transportation',
            account: 'Paid by Marven',
            paidByContactId: 'c_marven',
            paidByContactName: 'Marven',
            date: new Date('2026-06-01T00:00:00Z'),
        },
        {
            id: 'tx_cf_split',
            userId: 'u1',
            type: 'expense',
            amount: 300,
            category: 'Food',
            account: 'Paid by Marven',
            paidByContactId: 'c_marven',
            paidByContactName: 'Marven',
            date: new Date('2026-06-02T00:00:00Z'),
            categorySplits: [
                { category: 'Food', amount: 200, isReceivable: false },
                { category: 'Coffee', amount: 100, isReceivable: false },
            ],
        },
        {
            id: 'tx_acc_expense',
            userId: 'u1',
            type: 'expense',
            amount: 250,
            category: 'Groceries',
            account: 'GCash',
            accountId: 'acc_gcash',
            date: new Date('2026-06-03T00:00:00Z'),
        },
        {
            id: 'tx_debt_repayment',
            userId: 'u1',
            type: 'expense',
            amount: 500,
            category: 'Debt Repayment',
            account: 'GCash',
            accountId: 'acc_gcash',
            debtPaymentId: 'pay_1',
            debtType: 'payable',
            date: new Date('2026-06-05T00:00:00Z'),
        },
        {
            id: 'tx_whole_debt',
            userId: 'u1',
            type: 'expense',
            amount: 1000,
            category: 'Debt / Receivable',
            account: 'GCash',
            accountId: 'acc_gcash',
            debtType: 'receivable',
            date: new Date('2026-06-06T00:00:00Z'),
        },
    ];

    const tf = resolveTimeframe('custom', { startDate: '2026-06-01', endDate: '2026-06-30', timeZone: 'Asia/Manila' });
    const allSummary = aggregateSpendingSummary(txs, false, { timeframe: tf });
    assert.strictEqual(allSummary.totalExpense, 1050, 'Should sum 500 + 300 + 250 = 1050 and exclude Debt Repayment & Debt / Receivable');
    assert.strictEqual(allSummary.transactionCount, 3);

    const gcashOnly = aggregateSpendingSummary(txs, false, { timeframe: tf, accountId: 'acc_gcash' });
    assert.strictEqual(gcashOnly.totalExpense, 250, 'Account filter must exclude contact-funded expenses (accountId undefined)');
    assert.strictEqual(gcashOnly.transactionCount, 1);
});

// -----------------------------------------------------------------------------
// SUMMARY
// -----------------------------------------------------------------------------
console.log('\n===============================================================');
console.log(`📊 RESULTS: ${passedTests}/${totalTests} tests passed`);
console.log('===============================================================');

if (passedTests !== totalTests) {
    process.exit(1);
}
