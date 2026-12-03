/**
 * @purpose TDD unit and safety-net integration tests for AGE-52 (Inline Math Operations Across Numeric Input Fields),
 *          covering recursive-descent PEMDAS parsing, operator/currency normalization, 2dp/8dp rounding without
 *          scientific notation, security/overflow/div-zero guards, resolveNumericDraft, formatMathPreview, and
 *          validator/ledger expression safety nets.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    MAX_MATH_EXPRESSION_LENGTH,
    MAX_MATH_RESULT,
    MAX_PAREN_DEPTH,
    hasMathExpression,
    evaluateMathExpression,
    resolveNumericDraft,
    formatMathPreview
} from '../src/utils/mathExpression.ts';
import {
    validatePositiveAmount,
    buildDefaultTransactionDetails
} from '../src/utils/validators.ts';
import {
    validateTransferFeeInput,
    formatTransferTotalDebitPreview
} from '../src/utils/transferFeeLedger.ts';
import {
    validateInvestmentLogInput,
    formatInvestmentLogNetPreview
} from '../src/utils/investmentLedger.ts';

test('1. PEMDAS precedence and left-to-right associativity', () => {
    assert.deepStrictEqual(evaluateMathExpression('10+5*2'), { ok: true, value: 20, formatted: '20' });
    assert.deepStrictEqual(evaluateMathExpression('(10+5)*2'), { ok: true, value: 30, formatted: '30' });
    assert.deepStrictEqual(evaluateMathExpression('100-40-10'), { ok: true, value: 50, formatted: '50' });
    assert.deepStrictEqual(evaluateMathExpression('100/4/5'), { ok: true, value: 5, formatted: '5' });
});

test('2. Unary operators and nested parentheses', () => {
    assert.deepStrictEqual(evaluateMathExpression('-50+100'), { ok: true, value: 50, formatted: '50' });
    assert.deepStrictEqual(evaluateMathExpression('--10'), { ok: true, value: 10, formatted: '10' });
    assert.deepStrictEqual(evaluateMathExpression('-(10+5)'), { ok: true, value: -15, formatted: '-15' });
    assert.deepStrictEqual(evaluateMathExpression('5*-2'), { ok: true, value: -10, formatted: '-10' });
    assert.deepStrictEqual(evaluateMathExpression('((2+3)*(4+1))/5'), { ok: true, value: 5, formatted: '5' });
});

test('3. Unicode operator, comma, currency symbol, and leading equals normalization', () => {
    assert.deepStrictEqual(evaluateMathExpression('100 × 3 ÷ 2 − 10'), { ok: true, value: 140, formatted: '140' });
    assert.deepStrictEqual(evaluateMathExpression('100 – 25'), { ok: true, value: 75, formatted: '75' });
    assert.deepStrictEqual(evaluateMathExpression('₱1,250.50 + ₱249.50'), { ok: true, value: 1500, formatted: '1500' });
    assert.deepStrictEqual(evaluateMathExpression('=100+25'), { ok: true, value: 125, formatted: '125' });
    assert.deepStrictEqual(evaluateMathExpression('  = ₱500 + 250  '), { ok: true, value: 750, formatted: '750' });
});

test('4. 2dp & 8dp rounding, trailing-zero stripping, -0 normalization, and zero scientific notation', () => {
    assert.deepStrictEqual(evaluateMathExpression('100/3'), { ok: true, value: 33.33, formatted: '33.33' });
    assert.deepStrictEqual(evaluateMathExpression('0.1+0.2'), { ok: true, value: 0.3, formatted: '0.3' });
    assert.deepStrictEqual(evaluateMathExpression('-0'), { ok: true, value: 0, formatted: '0' });
    assert.strictEqual(Object.is(evaluateMathExpression('-0').value, -0), false);
    assert.deepStrictEqual(
        evaluateMathExpression('0.0025+0.00125', { decimals: 8 }),
        { ok: true, value: 0.00375, formatted: '0.00375' }
    );
    assert.deepStrictEqual(
        evaluateMathExpression('1/100000000', { decimals: 8 }),
        { ok: true, value: 0.00000001, formatted: '0.00000001' }
    );
    assert.strictEqual(evaluateMathExpression('1/100000000', { decimals: 8 }).formatted.includes('e'), false);
});

test('5. Sign policy, division-by-zero, scientific notation/injection guards, and overflow limits', () => {
    assert.strictEqual(MAX_MATH_EXPRESSION_LENGTH, 120);
    assert.strictEqual(MAX_MATH_RESULT, 1e12);
    assert.strictEqual(MAX_PAREN_DEPTH, 32);

    // Sign policy: evaluated ONLY on final result
    const negRejected = evaluateMathExpression('10-25', { allowNegative: false });
    assert.strictEqual(negRejected.ok, false);
    assert.strictEqual(negRejected.errorCode, 'NEGATIVE_NOT_ALLOWED');

    assert.deepStrictEqual(
        evaluateMathExpression('10-25', { allowNegative: true }),
        { ok: true, value: -15, formatted: '-15' }
    );
    assert.deepStrictEqual(
        evaluateMathExpression('10-25'),
        { ok: true, value: -15, formatted: '-15' }
    );
    assert.deepStrictEqual(
        evaluateMathExpression('100+(50-70)', { allowNegative: false }),
        { ok: true, value: 80, formatted: '80' }
    );

    // Division by zero
    assert.strictEqual(evaluateMathExpression('10/0').errorCode, 'DIV_ZERO');
    assert.strictEqual(evaluateMathExpression('10/(5-5)').errorCode, 'DIV_ZERO');

    // Syntax & injection guards (no scientific notation, hex, identifiers, trailing ops, unbalanced parens, extra '=')
    for (const bad of ['1e5', '1E-7', '0x10', 'alert(1)', 'NaN', 'Infinity', '100+', '(10+2', '10==5', '10=5', '.', '1.2.3']) {
        const res = evaluateMathExpression(bad);
        assert.strictEqual(res.ok, false, `Expected syntax failure for "${bad}"`);
        assert.strictEqual(res.errorCode, 'SYNTAX', `Expected SYNTAX for "${bad}", got ${res.errorCode}`);
    }

    // Overflow & depth guards
    assert.strictEqual(evaluateMathExpression('1'.repeat(121)).errorCode, 'OVERFLOW');
    assert.strictEqual(evaluateMathExpression('999999999999*10').errorCode, 'OVERFLOW');
    assert.strictEqual(evaluateMathExpression('('.repeat(33) + '1' + ')'.repeat(33)).errorCode, 'OVERFLOW');
    assert.strictEqual(evaluateMathExpression('('.repeat(32) + '1' + ')'.repeat(32)).ok, true);

    // Empty guards
    assert.strictEqual(evaluateMathExpression('').errorCode, 'EMPTY');
    assert.strictEqual(evaluateMathExpression('   ').errorCode, 'EMPTY');
});

test('6. hasMathExpression, resolveNumericDraft, and formatMathPreview helpers', () => {
    // Plain numbers / partials -> false
    for (const plain of ['', '-', '.', '123', '-123.45', '.5', '100.']) {
        assert.strictEqual(hasMathExpression(plain), false, `Expected hasMathExpression("${plain}") === false`);
    }
    // Expressions / formatting -> true
    for (const expr of ['100+25', '=100', '1,250', '₱500', '10×2', '10÷2', '10−2', '(10)', 'abc', '10+']) {
        assert.strictEqual(hasMathExpression(expr), true, `Expected hasMathExpression("${expr}") === true`);
    }

    assert.strictEqual(resolveNumericDraft('500+300', { allowNegative: false }), 800);
    assert.strictEqual(resolveNumericDraft('10-25', { allowNegative: false }), null);
    assert.strictEqual(resolveNumericDraft('10-25', { allowNegative: true }), -15);
    assert.strictEqual(resolveNumericDraft('0.0025+0.00125', { decimals: 8, allowNegative: false }), 0.00375);
    assert.strictEqual(resolveNumericDraft('100+', { allowNegative: false }), null);
    assert.strictEqual(resolveNumericDraft(null), null);
    assert.strictEqual(resolveNumericDraft(125.5), 125.5);

    assert.strictEqual(formatMathPreview(1590, { decimals: 2, currencyPrefix: '₱' }), '= ₱1,590.00');
    assert.strictEqual(formatMathPreview(-250, { decimals: 2, currencyPrefix: '₱' }), '= -₱250.00');
    assert.strictEqual(formatMathPreview(0.00375, { decimals: 8, currencyPrefix: '' }), '= 0.00375');
});

test('7. Validator, Transfer Fee, and Investment Ledger safety-net integration with math expressions', () => {
    // validatePositiveAmount
    const posOk = validatePositiveAmount('250+150.50', 'Amount');
    assert.strictEqual(posOk.isValid, true);
    assert.strictEqual(posOk.parsedAmount, 400.5);

    const posDivZero = validatePositiveAmount('10/0', 'Amount');
    assert.strictEqual(posDivZero.isValid, false);
    assert.match(posDivZero.error || '', /divide by zero/i);

    // buildDefaultTransactionDetails with expression split amounts
    const details = buildDefaultTransactionDetails({
        type: 'expense',
        isSplitExpanded: true,
        splits: [
            { id: 's1', category: 'Food', amount: '100+50', isReceivable: false },
            { id: 's2', category: 'Drinks', amount: '25*2', isReceivable: false }
        ]
    });
    assert.match(details, /Food \(₱150\.00\)/);
    assert.match(details, /Drinks \(₱50\.00\)/);

    // validateTransferFeeInput & formatTransferTotalDebitPreview
    const feeCheck = validateTransferFeeInput({ rawFeeAmount: '15+10' });
    assert.strictEqual(feeCheck.isValid, true);
    assert.strictEqual(feeCheck.feeAmount, 25);

    const feeDivZero = validateTransferFeeInput({ rawFeeAmount: '10/0' });
    assert.strictEqual(feeDivZero.isValid, false);
    assert.strictEqual(feeDivZero.errors.feeAmount, 'Transfer fee cannot divide by zero.');

    const debitPreview = formatTransferTotalDebitPreview({
        principalAmount: '1000+500',
        feeAmount: '15+10',
        fromAccountName: 'BPI'
    });
    assert.strictEqual(debitPreview.principal, 1500);
    assert.strictEqual(debitPreview.fee, 25);
    assert.strictEqual(debitPreview.totalDebited, 1525);

    // validateInvestmentLogInput & formatInvestmentLogNetPreview (2dp & 8dp)
    const invCheck = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h1',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: '5000+500',
        fee: '10+5',
        quantityDelta: '0.0025+0.00125',
        date: '2026-12-01',
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Savings',
        accountType: 'bank'
    }, {
        accounts: [{ id: 'acc_bpi', userId: 'u1', name: 'BPI Savings', type: 'bank', balance: 50000 }],
        categories: [{ id: 'cat_tx_fees', userId: 'u1', name: 'Transaction Fees', type: 'expense' }]
    });
    assert.strictEqual(invCheck.isValid, true);
    assert.strictEqual(invCheck.sanitizedData?.amount, 5500);
    assert.strictEqual(invCheck.sanitizedData?.fee, 15);
    assert.strictEqual(invCheck.sanitizedData?.quantityDelta, 0.00375);

    const valCheck = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h1',
        holdingName: 'Bitcoin',
        type: 'valuation_update',
        amount: '12000+500',
        date: '2026-12-01'
    });
    assert.strictEqual(valCheck.isValid, true);
    assert.strictEqual(valCheck.sanitizedData?.amount, 12500);

    const netPreview = formatInvestmentLogNetPreview({
        type: 'contribution',
        amount: '1000+500',
        fee: '15+10',
        accountName: 'BPI Savings',
        quantityDelta: '0.0025+0.00125',
        holdingSymbol: 'BTC'
    });
    assert.strictEqual(netPreview.principalAmount, 1500);
    assert.strictEqual(netPreview.feeAmount, 25);
    assert.strictEqual(netPreview.quantityDelta, 0.00375);
});
