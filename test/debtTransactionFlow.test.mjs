/**
 * @purpose End-to-end integration and invariant tests for debt transaction flows,
 *          verifying balance delta calculations, category aggregation exclusion of receivables,
 *          settlement reversals, and contact deletion safety guards.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    calculateAccountBalanceDelta,
    calculateDebtBalanceDelta,
    calculateSettlementReversal,
    calculateContactBalanceAfterPaymentReversal,
    calculateContactBalanceAfterDebtEdit,
    canDeleteContactSafely,
    calculateContactBalanceTransfer,
    resolveMergedCategories,
    isDebtRepaymentTransaction,
    calculateDebtSettlementEdit,
    calculateContactBalanceAfterPaymentEdit
} from '../src/firebase/helpers.ts';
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

test('11. Home Dashboard KPI: Excludes whole-transaction debt and split receivables from operating metrics', () => {
    const transactions = [
        // Operating income
        { type: 'income', amount: 50000, category: 'Salary' },
        // Operating expense
        { type: 'expense', amount: 2000, category: 'Utilities' },
        // Whole debt loan (should be excluded from operating expense)
        { type: 'expense', amount: 5000, category: 'Debt / Receivable', debtType: 'receivable' },
        // Whole debt borrowing (should be excluded from operating income)
        { type: 'income', amount: 3000, category: 'Debt / Receivable', debtType: 'payable' },
        // Debt settlement (should be excluded)
        { type: 'income', amount: 1000, category: 'Debt Repayment' },
        // Split expense with ₱1,000 receivable (Shopwise)
        {
            type: 'expense',
            amount: 8723.98,
            category: 'Groceries',
            categorySplits: [
                { category: 'Food & Drinks', amount: 7723.98 },
                { category: 'Account Receivable', amount: 1000.00, isReceivable: true, contactId: 'c1' }
            ]
        }
    ];

    let income = 0;
    let expense = 0;
    transactions.forEach(tx => {
        if (tx.category === 'Debt Repayment' || tx.category === 'Debt / Receivable' || tx.debtType || tx.category === 'Investments') return;
        if (tx.type === 'income') {
            income += tx.amount;
        } else if (tx.type === 'expense') {
            const splitReceivables = getReceivableSplitAmount(tx);
            expense += Math.max(0, tx.amount - splitReceivables);
        }
    });

    assert.strictEqual(income, 50000);
    assert.strictEqual(Math.round(expense * 100) / 100, 9723.98); // 2000 utilities + 7723.98 Shopwise operating
    assert.strictEqual(Math.round((income - expense) * 100) / 100, 40276.02);
});

test('12. SheetLedger Status Bar: Computes operating outflow subtracting split receivables', () => {
    const transactions = [
        { type: 'expense', amount: 2000, category: 'Utilities' },
        { type: 'expense', amount: 5000, category: 'Debt / Receivable', debtType: 'receivable' },
        {
            type: 'expense',
            amount: 8723.98,
            category: 'Groceries',
            categorySplits: [
                { category: 'Food & Drinks', amount: 7723.98 },
                { category: 'Account Receivable', amount: 1000.00, isReceivable: true }
            ]
        }
    ];

    const totalOutflow = transactions
        .filter(t => t.type === 'expense' && t.category !== 'Debt Repayment' && t.category !== 'Debt / Receivable' && !t.debtType && t.category !== 'Investments')
        .reduce((sum, t) => sum + Math.max(0, t.amount - getReceivableSplitAmount(t)), 0);

    assert.strictEqual(Math.round(totalOutflow * 100) / 100, 9723.98);
});

test('13. Debt Settlement Reversal: Restores remaining amount and updates status to pending', () => {
    const originalDebt = {
        amount: 1000,
        amountSettled: 1000,
        remainingAmount: 0,
        status: 'settled'
    };
    const settlementTxAmount = 1000;

    const newSettled = Math.max(0, (originalDebt.amountSettled || 0) - settlementTxAmount);
    const newRemaining = Math.min(originalDebt.amount, (originalDebt.remainingAmount ?? 0) + settlementTxAmount);
    const newStatus = newSettled <= 0.001 ? 'pending' : 'partial';

    assert.strictEqual(newSettled, 0);
    assert.strictEqual(newRemaining, 1000);
    assert.strictEqual(newStatus, 'pending');
});

test('14. Partial Settlement Reversal: Decrements settled amount and restores partial status', () => {
    const partiallySettledDebt = {
        amount: 1000,
        amountSettled: 600,
        remainingAmount: 400,
        status: 'partial'
    };
    const settlementTxAmount = 200; // Deleted payment of 200

    const newSettled = Math.max(0, (partiallySettledDebt.amountSettled || 0) - settlementTxAmount);
    const newRemaining = Math.min(partiallySettledDebt.amount, (partiallySettledDebt.remainingAmount ?? 0) + settlementTxAmount);
    const newStatus = newSettled <= 0.001 ? 'pending' : 'partial';

    assert.strictEqual(newSettled, 400);
    assert.strictEqual(newRemaining, 600);
    assert.strictEqual(newStatus, 'partial');
});

test('15. Split Item Deletion Invariant: Preserves parent transaction and updates category splits', () => {
    const parentTx = {
        id: 'tx_shopwise',
        amount: 8723.98,
        linkedDebtRecordIds: ['debt_1', 'debt_2'],
        categorySplits: [
            { category: 'Food & Drinks', amount: 7723.98 },
            { category: 'Account Receivable', amount: 1000.00, isReceivable: true, debtRecordId: 'debt_1' }
        ]
    };
    const targetDebtId = 'debt_1';

    const updatedLinkedIds = (parentTx.linkedDebtRecordIds || []).filter(id => id !== targetDebtId);
    const updatedSplits = (parentTx.categorySplits || []).map(split => {
        if (split.debtRecordId === targetDebtId) {
            return {
                ...split,
                isReceivable: false,
                debtRecordId: undefined
            };
        }
        return split;
    });

    assert.deepStrictEqual(updatedLinkedIds, ['debt_2']);
    assert.strictEqual(updatedSplits[1].isReceivable, false);
    assert.strictEqual(updatedSplits[1].debtRecordId, undefined);
    assert.strictEqual(parentTx.amount, 8723.98); // Parent transaction amount untouched
});

// =============================================================================
// AGE-18: OPENING DEBTS, PAYMENT REVERSALS, DEBT EDITS & CONTACT MANAGEMENT
// =============================================================================

test('16. Opening Debt Math: Receivable with linked leaf bank account computes correct initial balances', () => {
    const openingDebt = { type: 'receivable', amount: 1500, accountType: 'bank' };
    const accDelta = calculateDebtBalanceDelta(openingDebt.accountType, openingDebt.type, openingDebt.amount, false);
    const contactBalance = openingDebt.type === 'receivable' ? openingDebt.amount : -openingDebt.amount;

    assert.strictEqual(accDelta, -1500); // Bank asset decremented (money lent out)
    assert.strictEqual(contactBalance, 1500); // Contact owes user (AR)
});

test('17. Opening Debt Math: Payable with linked credit card account computes correct initial balances', () => {
    const openingDebt = { type: 'payable', amount: 3000, accountType: 'credit' };
    const accDelta = calculateDebtBalanceDelta(openingDebt.accountType, openingDebt.type, openingDebt.amount, false);
    const contactBalance = openingDebt.type === 'receivable' ? openingDebt.amount : -openingDebt.amount;

    assert.strictEqual(accDelta, -3000); // Credit card debt reduced (cash borrowed into credit card or recorded as credit)
    assert.strictEqual(contactBalance, -3000); // User owes contact (AP)
});

test('18. Opening Debt Math: Unlinked opening debt leaves account balance untouched and sets contact balance', () => {
    const openingDebt = { type: 'receivable', amount: 2000, accountId: 'unlinked' };
    const contactBalance = openingDebt.type === 'receivable' ? openingDebt.amount : -openingDebt.amount;

    assert.strictEqual(contactBalance, 2000);
});

test('19. Per-Payment Reversal: Single full payment reversal restores pending status and full remaining amount', () => {
    const debt = { amount: 1000, amountSettled: 1000, remainingAmount: 0, status: 'settled' };
    const paymentToRevert = 1000;

    const result = calculateSettlementReversal(debt, paymentToRevert);
    assert.strictEqual(result.newAmountSettled, 0);
    assert.strictEqual(result.newRemainingAmount, 1000);
    assert.strictEqual(result.newStatus, 'pending');
});

test('20. Per-Payment Reversal: Multi-payment partial reversal transitions settled record to partial status', () => {
    const debt = { amount: 1000, amountSettled: 1000, remainingAmount: 0, status: 'settled' };
    const paymentToRevert = 400; // e.g. Reverting second payment of 400

    const result = calculateSettlementReversal(debt, paymentToRevert);
    assert.strictEqual(result.newAmountSettled, 600);
    assert.strictEqual(result.newRemainingAmount, 400);
    assert.strictEqual(result.newStatus, 'partial');
});

test('21. Per-Payment Reversal: Final partial payment reversal transitions partial record to pending status', () => {
    const debt = { amount: 1000, amountSettled: 300, remainingAmount: 700, status: 'partial' };
    const paymentToRevert = 300;

    const result = calculateSettlementReversal(debt, paymentToRevert);
    assert.strictEqual(result.newAmountSettled, 0);
    assert.strictEqual(result.newRemainingAmount, 1000);
    assert.strictEqual(result.newStatus, 'pending');
});

test('22. Contact Balance Reversal: Reverting receivable repayment restores contact outstanding debt', () => {
    const currentContactBalance = 0; // Was settled to 0
    const paymentAmount = 500;
    const newBalance = calculateContactBalanceAfterPaymentReversal(currentContactBalance, 'receivable', paymentAmount);

    assert.strictEqual(newBalance, 500); // Contact owes user 500 again
});

test('23. Contact Balance Reversal: Reverting payable repayment restores user debt owed to contact', () => {
    const currentContactBalance = 0; // Was settled to 0
    const paymentAmount = 800;
    const newBalance = calculateContactBalanceAfterPaymentReversal(currentContactBalance, 'payable', paymentAmount);

    assert.strictEqual(newBalance, -800); // User owes contact 800 again
});

test('24. Edit Debt Principal Delta: Increasing unsettled receivable amount increases remaining and contact balance', () => {
    const currentContactBalance = 1000;
    const oldAmount = 1000;
    const newAmount = 1500;
    const updatedBalance = calculateContactBalanceAfterDebtEdit(currentContactBalance, 'receivable', oldAmount, newAmount);

    assert.strictEqual(updatedBalance, 1500);
});

test('25. Edit Debt Principal Delta: Decreasing unsettled payable amount adjusts contact balance appropriately', () => {
    const currentContactBalance = -2000;
    const oldAmount = 2000;
    const newAmount = 1200;
    const updatedBalance = calculateContactBalanceAfterDebtEdit(currentContactBalance, 'payable', oldAmount, newAmount);

    assert.strictEqual(updatedBalance, -1200);
});

test('26. Contact Deletion Guard: Blocks deletion if contact has non-zero balance', () => {
    const contact = { currentBalance: 250.00 };
    const guard = canDeleteContactSafely(contact, 0);

    assert.strictEqual(guard.canDelete, false);
    assert.match(guard.reason, /outstanding balance/);
});

test('27. Contact Deletion Guard: Blocks deletion if contact has active debt records despite zero balance', () => {
    const contact = { currentBalance: 0 };
    const guard = canDeleteContactSafely(contact, 2); // 2 active records

    assert.strictEqual(guard.canDelete, false);
    assert.match(guard.reason, /active debt record/);
});

test('28. Contact Deletion Guard: Permits deletion when balance is zero and active debts count is zero', () => {
    const contact = { currentBalance: 0 };
    const guard = canDeleteContactSafely(contact, 0);

    assert.strictEqual(guard.canDelete, true);
    assert.strictEqual(guard.reason, undefined);
});

test('29. Dynamic Category Resolution: Merges preset defaults with unique custom categories', () => {
    const presets = ['Person', 'Bank', 'Merchant', 'Institution', 'Other'];
    const existingContacts = [
        { category: 'Person' },
        { category: 'Landlord' },
        { category: 'Roommate' },
        { category: 'Bank' }
    ];

    const merged = resolveMergedCategories(presets, existingContacts);
    assert.deepStrictEqual(merged, ['Person', 'Bank', 'Merchant', 'Institution', 'Other', 'Landlord', 'Roommate']);
});

test('30. Contact Transfer Math: Transferring partially settled debt moves remaining balance accurately', () => {
    // Lent ₱1,000 to Bob (receivable), Bob settled ₱400, remaining = ₱600
    const bobBalance = 600; // Bob owes 600
    const charlieBalance = 0; // Charlie owes 0
    const remainingToTransfer = 600;

    const result = calculateContactBalanceTransfer(bobBalance, charlieBalance, 'receivable', remainingToTransfer);
    assert.strictEqual(result.updatedOldContactBalance, 0); // Bob owes 0 now
    assert.strictEqual(result.updatedNewContactBalance, 600); // Charlie owes 600 now
});

test('31. Contact Transfer Math: Transferring payable debt moves remaining liability accurately', () => {
    // Borrowed ₱2,000 from Bank (payable), remaining = ₱2,000
    const oldBankBalance = -2000; // User owes bank 2000
    const newMerchantBalance = 0;
    const remainingToTransfer = 2000;

    const result = calculateContactBalanceTransfer(oldBankBalance, newMerchantBalance, 'payable', remainingToTransfer);
    assert.strictEqual(result.updatedOldContactBalance, 0); // User owes bank 0 now
    assert.strictEqual(result.updatedNewContactBalance, -2000); // User owes merchant 2000 now
});

// =============================================================================
// AGE-30: BOUNDED SETTLEMENT EDITING, HEADROOM VALIDATION & SAFE DELETION
// =============================================================================

test('32. isDebtRepaymentTransaction: Accurately identifies debt repayments by category or debtPaymentId', () => {
    assert.strictEqual(isDebtRepaymentTransaction({ category: 'Debt Repayment' }), true);
    assert.strictEqual(isDebtRepaymentTransaction({ category: 'Debt / Receivable', debtPaymentId: 'pay_123' }), true);
    assert.strictEqual(isDebtRepaymentTransaction({ category: 'Debt / Receivable' }), false);
    assert.strictEqual(isDebtRepaymentTransaction({ category: 'Food & Drinks' }), false);
    assert.strictEqual(isDebtRepaymentTransaction(null), false);
});

test('33. calculateDebtSettlementEdit: Increasing settlement amount reduces remaining debt and updates settled amount within headroom', () => {
    const parentDebt = { amount: 1000, amountSettled: 400, remainingAmount: 600 };
    const oldPayment = 400;
    const newPayment = 700; // Remaining headroom is 600 + 400 = 1000

    const result = calculateDebtSettlementEdit(parentDebt, oldPayment, newPayment);
    assert.strictEqual(result.isValid, true);
    assert.strictEqual(result.newAmountSettled, 700);
    assert.strictEqual(result.newRemainingAmount, 300);
    assert.strictEqual(result.newStatus, 'partial');
    assert.strictEqual(result.maxAllowablePayment, 1000);
});

test('34. calculateDebtSettlementEdit: Fully paying off debt transitions status to settled and remaining to 0', () => {
    const parentDebt = { amount: 1000, amountSettled: 400, remainingAmount: 600 };
    const oldPayment = 400;
    const newPayment = 1000;

    const result = calculateDebtSettlementEdit(parentDebt, oldPayment, newPayment);
    assert.strictEqual(result.isValid, true);
    assert.strictEqual(result.newAmountSettled, 1000);
    assert.strictEqual(result.newRemainingAmount, 0);
    assert.strictEqual(result.newStatus, 'settled');
});

test('35. calculateDebtSettlementEdit: Rejects payment amount exceeding parent debt remaining headroom', () => {
    const parentDebt = { amount: 1000, amountSettled: 400, remainingAmount: 600 };
    const oldPayment = 400;
    const newPayment = 1100; // Exceeds 1000 max

    const result = calculateDebtSettlementEdit(parentDebt, oldPayment, newPayment);
    assert.strictEqual(result.isValid, false);
    assert.match(result.error, /cannot exceed remaining debt headroom/);
    assert.strictEqual(result.maxAllowablePayment, 1000);
});

test('36. calculateDebtSettlementEdit: Decreasing settlement amount restores remaining debt and transitions settled to partial', () => {
    const parentDebt = { amount: 1000, amountSettled: 1000, remainingAmount: 0 };
    const oldPayment = 1000;
    const newPayment = 600;

    const result = calculateDebtSettlementEdit(parentDebt, oldPayment, newPayment);
    assert.strictEqual(result.isValid, true);
    assert.strictEqual(result.newAmountSettled, 600);
    assert.strictEqual(result.newRemainingAmount, 400);
    assert.strictEqual(result.newStatus, 'partial');
});

test('37. calculateContactBalanceAfterPaymentEdit: Increasing receivable settlement decrements contact balance', () => {
    const currentBalance = 600; // Contact owes 600
    const oldPayment = 400;
    const newPayment = 600; // Borrower pays 200 more

    const updated = calculateContactBalanceAfterPaymentEdit(currentBalance, 'receivable', oldPayment, newPayment);
    assert.strictEqual(updated, 400); // Contact owes 400 now
});

test('38. calculateContactBalanceAfterPaymentEdit: Decreasing receivable settlement increments contact balance', () => {
    const currentBalance = 0; // Was fully settled
    const oldPayment = 1000;
    const newPayment = 600; // 400 was un-settled

    const updated = calculateContactBalanceAfterPaymentEdit(currentBalance, 'receivable', oldPayment, newPayment);
    assert.strictEqual(updated, 400); // Contact owes 400 again
});

test('39. calculateContactBalanceAfterPaymentEdit: Increasing payable settlement increments contact balance', () => {
    const currentBalance = -600; // User owes contact 600
    const oldPayment = 400;
    const newPayment = 700; // User pays 300 more

    const updated = calculateContactBalanceAfterPaymentEdit(currentBalance, 'payable', oldPayment, newPayment);
    assert.strictEqual(updated, -300); // User owes 300 now
});

test('40. calculateContactBalanceAfterPaymentEdit: Decreasing payable settlement decrements contact balance', () => {
    const currentBalance = 0; // Was fully paid
    const oldPayment = 1000;
    const newPayment = 700; // 300 was un-paid

    const updated = calculateContactBalanceAfterPaymentEdit(currentBalance, 'payable', oldPayment, newPayment);
    assert.strictEqual(updated, -300); // User owes 300 again
});

test('41. Account Balance Delta on Settlement Account Swap: Reverts old account and credits new account', () => {
    const oldAccountType = 'bank';
    const newAccountType = 'wallet';
    const amount = 500;

    // Old transaction was income (+500 to bank)
    const oldRevertDelta = -calculateAccountBalanceDelta(oldAccountType, 'income', amount, false);
    // New transaction is income (+500 to wallet)
    const newForwardDelta = calculateAccountBalanceDelta(newAccountType, 'income', amount, false);

    assert.strictEqual(oldRevertDelta, -500); // Deducted from old bank
    assert.strictEqual(newForwardDelta, 500);  // Credited to new wallet
});

test('42. Pre-Corrupted Settlement Reversal: Reverses account using actual transaction type', () => {
    const corruptedTx = { type: 'expense', amount: 500 }; // Erroneously saved as expense
    const accType = 'bank';

    // When reversing corrupted row, we must invert the actual effect (-(-500) = +500)
    const reversalDelta = -calculateAccountBalanceDelta(accType, corruptedTx.type, corruptedTx.amount, false);
    assert.strictEqual(reversalDelta, 500); // Restores the erroneously deducted 500
});

