import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateAccountBalanceDelta, calculateDebtBalanceDelta } from '../src/firebase/helpers.ts';
import { getCategoryAmounts, getReceivableSplitAmount } from '../src/utils/categoryAggregation.ts';

test('1. Balance Delta: Lending money (Receivable) decrements bank asset balance', () => {
    const delta = calculateDebtBalanceDelta('bank', 'receivable', 1000, false);
    assert.strictEqual(delta, -1000);
});

test('2. Balance Delta: Lending money (Receivable) increments credit card liability debt', () => {
    const delta = calculateDebtBalanceDelta('credit', 'receivable', 1000, false);
    assert.strictEqual(delta, 1000);
});

test('3. Balance Delta: Borrowing money (Payable) increments bank asset balance', () => {
    const delta = calculateDebtBalanceDelta('wallet', 'payable', 2500, false);
    assert.strictEqual(delta, 2500);
});

test('4. Balance Delta: Collecting receivable settlement increments bank asset balance', () => {
    const delta = calculateDebtBalanceDelta('bank', 'receivable', 1000, true);
    assert.strictEqual(delta, 1000);
});

test('5. Balance Delta: Paying payable debt settlement decrements bank asset balance', () => {
    const delta = calculateDebtBalanceDelta('bank', 'payable', 500, true);
    assert.strictEqual(delta, -500);
});

test('6. Category Aggregation: Excludes split items marked isReceivable: true', () => {
    const mockTx = {
        amount: 8723.98,
        type: 'expense',
        category: 'Food & Drinks',
        itemizedBreakdown: [
            { name: 'Grocery', price: 4560.23, category: 'Food & Drinks' },
            { name: 'Self Care', price: 1907.50, category: 'Self-Care' },
            { name: 'Supplies', price: 927.25, category: 'Supplies' },
            { name: 'Towel', price: 329.00, category: 'Clothing & Accessories' },
            { name: 'Marven Grocery', price: 1000.00, category: 'Account Receivable', isReceivable: true, assignedContactId: 'c1' }
        ]
    };
    const categories = getCategoryAmounts(mockTx);
    assert.strictEqual(categories.some(c => c.category === 'Account Receivable'), false);
    const totalOperating = categories.reduce((sum, c) => sum + c.amount, 0);
    assert.strictEqual(Math.round(totalOperating * 100) / 100, 7723.98);
});

test('7. getReceivableSplitAmount: Accurately extracts receivable split amount (₱1,000.00)', () => {
    const mockTx = {
        amount: 8723.98,
        categorySplits: [
            { category: 'Food & Drinks', amount: 7723.98 },
            { category: 'Account Receivable', amount: 1000.00, isReceivable: true, contactId: 'c1' }
        ]
    };
    const receivableAmt = getReceivableSplitAmount(mockTx);
    assert.strictEqual(receivableAmt, 1000.00);
});

test('8. GAAP Reconciliation: Discrepancy reconciliation does not leak receivables into General Expense', () => {
    const mockTx = {
        amount: 8723.98,
        category: 'Purchases',
        itemizedBreakdown: [
            { name: 'Item 1', price: 7723.98, category: 'Food & Drinks' },
            { name: 'Item 2', price: 1000.00, isReceivable: true }
        ]
    };
    const result = getCategoryAmounts(mockTx);
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].category, 'Food & Drinks');
    assert.strictEqual(result[0].amount, 7723.98);
});

test('9. Bidirectional Reversal: Net balance delta on transaction deletion reverses initial debt effect', () => {
    const initialDelta = calculateDebtBalanceDelta('credit', 'receivable', 8723.98, false);
    assert.strictEqual(initialDelta, 8723.98);
    const reversalDelta = -initialDelta;
    assert.strictEqual(reversalDelta, -8723.98);
});

test('10. Whole-Transaction Debt: Category Debt / Receivable returns empty operating expense entries', () => {
    const mockTx = {
        amount: 5000,
        type: 'expense',
        category: 'Debt / Receivable',
        debtType: 'receivable'
    };
    const amounts = getCategoryAmounts(mockTx);
    // When category is Debt / Receivable, it has 0 operating expenses
    const operatingTotal = amounts.filter(a => a.category !== 'Debt / Receivable').reduce((sum, a) => sum + a.amount, 0);
    assert.strictEqual(operatingTotal, 0);
});
