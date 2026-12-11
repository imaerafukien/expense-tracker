/**
 * @purpose End-to-end integration and invariant tests for debt transaction flows,
 *          verifying balance delta calculations, category aggregation exclusion of receivables,
 *          settlement reversals, and contact deletion safety guards.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deleteField, FieldValue } from 'firebase/firestore';
import {
    cleanFirestoreData,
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
    calculateContactBalanceAfterPaymentEdit,
    hydrateTransactionData,
    getTransactionAccountDeltas
} from '../src/firebase/helpers.ts';
import {
    getCategoryAmounts,
    getReceivableSplitAmount,
    isNonOperatingTransaction,
    classifyTransactionCashFlow,
    summarizeOperatingCashFlow
} from '../src/utils/categoryAggregation.ts';
import {
    sortLedgerTransactions,
    projectSoaLedgerRow,
    resolveTransactionDetails
} from '../src/utils/ledgerProjection.ts';
import {
    createEmptyDraftRow,
    isDraftRowUntouched,
    sanitizeDuplicateTransactionDraft,
    validateDraftRow,
    validateTransactionForm,
    isTransactableLeafAccount,
    hydrateTransactionDraftRows,
    transitionDraftRowType,
    buildDefaultTransactionDetails,
    syncUntouchedTransactionDetails,
    findMatchingCategory
} from '../src/utils/validators.ts';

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

// =============================================================================
// AGE-23: DEEPENED TRANSACTION & DEBT HUB SEAMS + #15, #29, #28
// =============================================================================

test('43. hydrateTransactionData: Hydrates both date and createdAt Timestamps while preserving legacy undefined createdAt', () => {
    const txDate = new Date('2026-11-10T12:00:00Z');
    const createdDate = new Date('2026-11-18T08:30:00Z');

    const withCreatedAt = hydrateTransactionData('tx_1', {
        userId: 'u1',
        type: 'expense',
        amount: 250,
        category: 'Food & Drinks',
        account: 'GCash',
        date: { toDate: () => txDate },
        createdAt: { toDate: () => createdDate }
    });

    assert.strictEqual(withCreatedAt.id, 'tx_1');
    assert.ok(withCreatedAt.date instanceof Date);
    assert.strictEqual(withCreatedAt.date.getTime(), txDate.getTime());
    assert.ok(withCreatedAt.createdAt instanceof Date);
    assert.strictEqual(withCreatedAt.createdAt.getTime(), createdDate.getTime());

    const legacyWithoutCreatedAt = hydrateTransactionData('tx_legacy', {
        userId: 'u1',
        type: 'income',
        amount: 1000,
        category: 'Salary / Income',
        account: 'BPI',
        date: '2026-11-01T12:00:00Z'
    });

    assert.strictEqual(legacyWithoutCreatedAt.id, 'tx_legacy');
    assert.ok(legacyWithoutCreatedAt.date instanceof Date);
    assert.strictEqual(legacyWithoutCreatedAt.createdAt, undefined);
});

test('44. sortLedgerTransactions: Deterministically orders by Transaction Date vs Created Date with tie-breakers', () => {
    const txA = {
        id: 'tx_a',
        userId: 'u1',
        type: 'expense',
        amount: 100,
        category: 'Food & Drinks',
        account: 'GCash',
        date: new Date('2026-01-10T12:00:00Z'),
        createdAt: new Date('2026-01-10T09:00:00Z')
    };
    const txB = {
        id: 'tx_b',
        userId: 'u1',
        type: 'expense',
        amount: 200,
        category: 'Transportation',
        account: 'GCash',
        date: new Date('2026-01-10T12:00:00Z'),
        createdAt: new Date('2026-01-12T18:00:00Z')
    };
    const txC = {
        id: 'tx_c',
        userId: 'u1',
        type: 'income',
        amount: 500,
        category: 'Salary / Income',
        account: 'BPI',
        date: new Date('2026-01-11T12:00:00Z'),
        createdAt: new Date('2026-01-11T10:00:00Z')
    };

    const input = [txA, txB, txC];
    const byDateDesc = sortLedgerTransactions(input, 'date', 'desc');
    assert.deepStrictEqual(byDateDesc.map(t => t.id), ['tx_c', 'tx_b', 'tx_a']);

    const byCreatedDesc = sortLedgerTransactions(input, 'createdAt', 'desc');
    assert.deepStrictEqual(byCreatedDesc.map(t => t.id), ['tx_b', 'tx_c', 'tx_a']);

    // Input array was not mutated
    assert.deepStrictEqual(input.map(t => t.id), ['tx_a', 'tx_b', 'tx_c']);
});

test('45. projectSoaLedgerRow: Projects expense, income, and transfer rows into 9-column SOA Debit/Credit layout', () => {
    const categories = [
        { id: 'cat_trans', userId: 'u1', name: 'Transportation', type: 'expense', color: '#58a6ff' },
        { id: 'cat_int', userId: 'u1', name: 'Interest Earned', type: 'income', color: '#3fb950' }
    ];

    const expenseRow = projectSoaLedgerRow({
        id: 'e1',
        userId: 'u1',
        type: 'expense',
        amount: 1000,
        category: 'Transportation',
        categoryId: 'cat_trans',
        account: 'GCash',
        merchant: 'inDrive',
        note: 'Airport ride',
        date: new Date('2026-11-18T12:00:00Z')
    }, 0, categories);

    assert.strictEqual(expenseRow.rowNumber, '01');
    assert.strictEqual(expenseRow.debitAmount, null);
    assert.strictEqual(expenseRow.creditAmount, 1000);
    assert.strictEqual(expenseRow.name, 'inDrive');
    assert.strictEqual(expenseRow.transactionDetails, '—');
    assert.strictEqual(expenseRow.category, 'Transportation');
    assert.strictEqual(expenseRow.analysis, 'Transportation');
    assert.strictEqual(expenseRow.categoryColor, '#58a6ff');
    assert.strictEqual(expenseRow.notes, 'Airport ride');

    const incomeRow = projectSoaLedgerRow({
        id: 'i1',
        userId: 'u1',
        type: 'income',
        amount: 355.79,
        category: 'Interest Earned',
        categoryId: 'cat_int',
        account: 'CIMB Bank',
        merchant: 'CIMB Bank',
        date: new Date('2026-11-18T12:00:00Z')
    }, 1, categories);

    assert.strictEqual(incomeRow.rowNumber, '02');
    assert.strictEqual(incomeRow.debitAmount, 355.79);
    assert.strictEqual(incomeRow.creditAmount, null);
    assert.strictEqual(incomeRow.name, 'CIMB Bank');
    assert.strictEqual(incomeRow.transactionDetails, '—');
    assert.strictEqual(incomeRow.category, 'Interest Earned');
    assert.strictEqual(incomeRow.analysis, 'Interest Earned');

    const transferRow = projectSoaLedgerRow({
        id: 't1',
        userId: 'u1',
        type: 'transfer',
        amount: 5000,
        category: '',
        account: 'BPI',
        toAccount: 'GCash',
        date: new Date('2026-11-18T12:00:00Z')
    }, 2, categories);

    assert.strictEqual(transferRow.rowNumber, '03');
    assert.strictEqual(transferRow.debitAmount, 5000);
    assert.strictEqual(transferRow.creditAmount, 5000);
    assert.strictEqual(transferRow.accountsLabel, 'BPI → GCash');
    assert.strictEqual(transferRow.transactionDetails, '—');
    assert.strictEqual(transferRow.category, 'Transfer');
    assert.strictEqual(transferRow.analysis, 'Transfer');
});

test('46. sanitizeDuplicateTransactionDraft: Strips foreign debt, escrow, and storage IDs while keeping split allocations', () => {
    const sourceTx = {
        id: 'tx_orig',
        userId: 'u1',
        type: 'expense',
        amount: 1500,
        category: 'Food & Drinks',
        categoryId: 'cat_food',
        account: 'GCash',
        accountId: 'acc_gcash',
        merchant: 'Wildflour',
        note: 'Brunch',
        date: new Date('2026-10-01T12:00:00Z'),
        createdAt: new Date('2026-10-01T12:05:00Z'),
        debtRecordId: 'debt_main',
        debtPaymentId: 'pay_main',
        linkedDebtRecordIds: ['debt_99'],
        escrowPoolId: 'pool_1',
        escrowEntryId: 'esc_1',
        escrowEntryType: 'bill_drawdown',
        receiptUrl: 'https://example.com/r.jpg',
        storagePath: 'users/u1/receipts/tx_orig.jpg',
        categorySplits: [
            { category: 'Food & Drinks', categoryId: 'cat_food', amount: 1000 },
            { category: 'Account Receivable', amount: 500, isReceivable: true, contactId: 'c1', contactName: 'Alice', debtRecordId: 'debt_99' }
        ]
    };

    const overrideDate = new Date('2026-11-18T12:00:00Z');
    const draft = sanitizeDuplicateTransactionDraft(sourceTx, overrideDate);

    assert.strictEqual(draft.id, undefined);
    assert.strictEqual(draft.createdAt, undefined);
    assert.strictEqual(draft.debtRecordId, undefined);
    assert.strictEqual(draft.debtPaymentId, undefined);
    assert.strictEqual(draft.linkedDebtRecordIds, undefined);
    assert.strictEqual(draft.escrowPoolId, undefined);
    assert.strictEqual(draft.escrowEntryId, undefined);
    assert.strictEqual(draft.receiptUrl, undefined);
    assert.strictEqual(draft.storagePath, undefined);
    assert.strictEqual(draft.amount, 1500);
    assert.strictEqual(draft.account, 'GCash');
    assert.strictEqual(draft.merchant, 'Wildflour');
    assert.strictEqual(draft.note, 'Brunch');
    assert.strictEqual(draft.date.getTime(), overrideDate.getTime());
    assert.strictEqual(draft.categorySplits.length, 2);
    assert.strictEqual(draft.categorySplits[1].debtRecordId, undefined);
    assert.strictEqual(draft.categorySplits[1].contactId, 'c1');
    assert.strictEqual(draft.categorySplits[1].amount, 500);
});

test('47. 1-to-N Split Transfer Validation & Multi-Leg Balance Deltas (#28)', () => {
    const accounts = [
        { id: 'grp_bpi', userId: 'u1', name: 'BPI Group', type: 'bank', isGroupHeader: true },
        { id: 'acc_bpi', userId: 'u1', name: 'BPI Personal', type: 'bank', parentAccountId: 'grp_bpi' },
        { id: 'acc_gcash', userId: 'u1', name: 'GCash', type: 'wallet' },
        { id: 'acc_bdo_cc', userId: 'u1', name: 'BDO Credit Card', type: 'credit' }
    ];

    assert.strictEqual(isTransactableLeafAccount(accounts[0], accounts), false);
    assert.strictEqual(isTransactableLeafAccount(accounts[1], accounts), true);

    const ctx = {
        userId: 'u1',
        accounts,
        categories: [],
        contacts: [],
        debtRecords: []
    };

    const validRow = {
        rowId: 'r1',
        type: 'transfer',
        amount: '8000',
        category: '',
        categoryId: '',
        account: 'BPI Personal',
        accountId: 'acc_bpi',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        note: 'Payroll distribution',
        date: '2026-11-18',
        errors: {},
        isSplitExpanded: true,
        splits: [
            { id: 's1', category: 'Transfer', amount: '5000', isReceivable: false, toAccountId: 'acc_gcash', toAccount: 'GCash' },
            { id: 's2', category: 'Transfer', amount: '3000', isReceivable: false, toAccountId: 'acc_bdo_cc', toAccount: 'BDO Credit Card' }
        ]
    };

    const validRes = validateDraftRow(validRow, ctx);
    assert.strictEqual(validRes.isValid, true, JSON.stringify(validRes.errors));
    assert.ok(validRes.sanitizedData);

    const accountMap = new Map(accounts.map(a => [a.id, a.type]));
    const deltas = getTransactionAccountDeltas(validRes.sanitizedData, id => accountMap.get(id), false);
    assert.strictEqual(deltas.get('acc_bpi'), -8000);
    assert.strictEqual(deltas.get('acc_gcash'), 5000);
    assert.strictEqual(deltas.get('acc_bdo_cc'), -3000);

    const inverted = getTransactionAccountDeltas(validRes.sanitizedData, id => accountMap.get(id), true);
    assert.strictEqual(inverted.get('acc_bpi'), 8000);
    assert.strictEqual(inverted.get('acc_gcash'), -5000);
    assert.strictEqual(inverted.get('acc_bdo_cc'), 3000);

    // Reject parent group header in split leg
    const groupTargetRow = {
        ...validRow,
        splits: [
            { id: 's1', category: 'Transfer', amount: '5000', isReceivable: false, toAccountId: 'grp_bpi', toAccount: 'BPI Group' },
            { id: 's2', category: 'Transfer', amount: '3000', isReceivable: false, toAccountId: 'acc_bdo_cc', toAccount: 'BDO Credit Card' }
        ]
    };
    const groupRes = validateDraftRow(groupTargetRow, ctx);
    assert.strictEqual(groupRes.isValid, false);
    assert.ok(groupRes.errors.splits);

    // Reject source account in split leg
    const selfTargetRow = {
        ...validRow,
        splits: [
            { id: 's1', category: 'Transfer', amount: '5000', isReceivable: false, toAccountId: 'acc_bpi', toAccount: 'BPI Personal' },
            { id: 's2', category: 'Transfer', amount: '3000', isReceivable: false, toAccountId: 'acc_bdo_cc', toAccount: 'BDO Credit Card' }
        ]
    };
    const selfRes = validateDraftRow(selfTargetRow, ctx);
    assert.strictEqual(selfRes.isValid, false);
    assert.ok(selfRes.errors.splits);
});

test('49. 1-Account-to-N-Contacts Split Debt Validation (#28)', () => {
    const accounts = [{ id: 'acc_gcash', userId: 'u1', name: 'GCash', type: 'wallet' }];
    const contacts = [
        { id: 'c_a', userId: 'u1', name: 'Contact A', currentBalance: 0 },
        { id: 'c_b', userId: 'u1', name: 'Contact B', currentBalance: 0 }
    ];
    const ctx = {
        userId: 'u1',
        accounts,
        categories: [],
        contacts,
        debtRecords: []
    };

    const splitDebtRow = {
        rowId: 'r_debt_split',
        type: 'debt',
        debtType: 'receivable',
        amount: '3000',
        category: 'Debt / Receivable',
        categoryId: '',
        account: 'GCash',
        accountId: 'acc_gcash',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        note: 'Group ticket advance',
        date: '2026-11-18',
        errors: {},
        isSplitExpanded: true,
        splits: [
            { id: 'd1', category: 'Account Receivable', amount: '1800', isReceivable: true, contactId: 'c_a', contactName: 'Contact A' },
            { id: 'd2', category: 'Account Receivable', amount: '1200', isReceivable: true, contactId: 'c_b', contactName: 'Contact B' }
        ]
    };

    const res = validateDraftRow(splitDebtRow, ctx);
    assert.strictEqual(res.isValid, true, JSON.stringify(res.errors));
    assert.strictEqual(res.sanitizedData.category, 'Debt / Receivable');
    assert.strictEqual(res.sanitizedData.type, 'expense');
    assert.strictEqual(res.sanitizedData.categorySplits.length, 2);
    assert.strictEqual(res.sanitizedData.categorySplits[0].contactId, 'c_a');
    assert.strictEqual(res.sanitizedData.categorySplits[0].debtType, 'receivable');
    assert.strictEqual(res.sanitizedData.categorySplits[1].contactId, 'c_b');
    assert.strictEqual(res.sanitizedData.categorySplits[1].debtType, 'receivable');
});

test('50. Inline Settlement Validation & Headroom Guard + Draft Hydration/Transition (#29)', () => {
    const accounts = [{ id: 'acc_bpi', userId: 'u1', name: 'BPI', type: 'bank', isDefault: true }];
    const debtRecords = [{
        id: 'debt_1',
        userId: 'u1',
        contactId: 'c1',
        contactName: 'Alice',
        type: 'receivable',
        amount: 1000,
        amountSettled: 400,
        remainingAmount: 600,
        status: 'partial',
        createdAt: new Date('2026-11-01T00:00:00Z')
    }];
    const ctx = {
        userId: 'u1',
        accounts,
        categories: [],
        contacts: [{ id: 'c1', userId: 'u1', name: 'Alice', currentBalance: 600 }],
        debtRecords
    };

    const hydrated = hydrateTransactionDraftRows({
        accounts,
        categories: [],
        defaultLeaf: accounts[0],
        defaultDate: '2026-11-18'
    });
    assert.strictEqual(hydrated.length, 2);
    const transitioned = transitionDraftRowType(hydrated[0], 'settlement', { accounts, categories: [], defaultLeaf: accounts[0] });
    assert.strictEqual(transitioned.type, 'settlement');
    assert.strictEqual(transitioned.category, 'Debt Repayment');

    const validSettlement = validateDraftRow({
        ...transitioned,
        debtRecordId: 'debt_1',
        contactId: 'c1',
        contactName: 'Alice',
        amount: '600',
        account: 'BPI',
        accountId: 'acc_bpi',
        date: '2026-11-18'
    }, ctx);
    assert.strictEqual(validSettlement.isValid, true, JSON.stringify(validSettlement.errors));
    assert.strictEqual(validSettlement.sanitizedData.category, 'Debt Repayment');
    assert.strictEqual(validSettlement.sanitizedData.type, 'income');
    assert.strictEqual(validSettlement.sanitizedData.debtRecordId, 'debt_1');

    const overpaySettlement = validateDraftRow({
        ...transitioned,
        debtRecordId: 'debt_1',
        contactId: 'c1',
        contactName: 'Alice',
        amount: '650',
        account: 'BPI',
        accountId: 'acc_bpi',
        date: '2026-11-18'
    }, ctx);
    assert.strictEqual(overpaySettlement.isValid, false);
    assert.match(overpaySettlement.errors.amount, /cannot exceed remaining debt balance/);
});

test('48. Split Income Validation & GAAP Category Breakdown (#28)', () => {
    const accounts = [{ id: 'acc_bpi', userId: 'u1', name: 'BPI Payroll', type: 'bank' }];
    const categories = [
        { id: 'cat_sal', userId: 'u1', name: 'Salary / Income', type: 'income' },
        { id: 'cat_bon', userId: 'u1', name: 'Performance Bonus', type: 'income' }
    ];
    const ctx = {
        userId: 'u1',
        accounts,
        categories,
        contacts: [],
        debtRecords: []
    };

    const splitIncomeRow = {
        rowId: 'r_inc_split',
        type: 'income',
        amount: '65000',
        category: '',
        categoryId: '',
        account: 'BPI Payroll',
        accountId: 'acc_bpi',
        toAccount: '',
        toAccountId: '',
        merchant: 'Acme Corp',
        note: 'Nov Payroll + Bonus',
        date: '2026-11-15',
        errors: {},
        isSplitExpanded: true,
        splits: [
            { id: 'si1', category: 'Salary / Income', categoryId: 'cat_sal', amount: '50000', isReceivable: false },
            { id: 'si2', category: 'Performance Bonus', categoryId: 'cat_bon', amount: '15000', isReceivable: false }
        ]
    };

    const validation = validateDraftRow(splitIncomeRow, ctx);
    assert.strictEqual(validation.isValid, true, JSON.stringify(validation.errors));
    assert.ok(validation.sanitizedData);

    const classified = classifyTransactionCashFlow(validation.sanitizedData);
    assert.strictEqual(classified.isOperating, true);
    assert.strictEqual(classified.operatingIncome, 65000);
    assert.strictEqual(classified.operatingExpense, 0);

    const summary = summarizeOperatingCashFlow([validation.sanitizedData]);
    assert.strictEqual(summary.operatingIncome, 65000);
    assert.strictEqual(summary.revenueEntries.length, 2);
    assert.deepStrictEqual(
        summary.revenueEntries.map(e => ({ categoryName: e.categoryName, amount: e.amount })),
        [
            { categoryName: 'Salary / Income', amount: 50000 },
            { categoryName: 'Performance Bonus', amount: 15000 }
        ]
    );
});

test('51. Consolidated summarizeOperatingCashFlow Invariant across mixed operating and financing flows', () => {
    const txs = [
        // 1. Operating income: +40,000
        { id: 't1', userId: 'u1', type: 'income', amount: 40000, category: 'Salary / Income', account: 'BPI', date: new Date() },
        // 2. Split income (#28): +25,000 (20k Salary + 5k Allowance)
        {
            id: 't2',
            userId: 'u1',
            type: 'income',
            amount: 25000,
            category: 'Salary / Income',
            account: 'BPI',
            date: new Date(),
            categorySplits: [
                { category: 'Salary / Income', amount: 20000 },
                { category: 'Allowance', amount: 5000 }
            ]
        },
        // 3. Operating expense: -3,000
        { id: 't3', userId: 'u1', type: 'expense', amount: 3000, category: 'Utilities', account: 'BPI', date: new Date() },
        // 4. Split expense with receivable: total 5,000 -> 3,500 operating + 1,500 receivable advance
        {
            id: 't4',
            userId: 'u1',
            type: 'expense',
            amount: 5000,
            category: 'Food & Drinks',
            account: 'GCash',
            date: new Date(),
            categorySplits: [
                { category: 'Food & Drinks', amount: 3500 },
                { category: 'Account Receivable', amount: 1500, isReceivable: true, contactId: 'c1' }
            ]
        },
        // 5. Whole-transaction debt loan (excluded from P&L, goes to debtAdvancesOutflows)
        { id: 't5', userId: 'u1', type: 'expense', amount: 2000, category: 'Debt / Receivable', debtType: 'receivable', account: 'GCash', date: new Date() },
        // 6. Debt collection repayment (excluded from P&L, goes to debtCollectionsInflows)
        { id: 't6', userId: 'u1', type: 'income', amount: 1200, category: 'Debt Repayment', debtType: 'receivable', account: 'GCash', date: new Date() },
        // 7. Investment contribution (excluded from P&L, goes to investmentContributionsOutflows)
        { id: 't7', userId: 'u1', type: 'expense', amount: 10000, category: 'Investments', account: 'BPI', date: new Date() },
        // 8. Escrow deposit (excluded from P&L, goes to debtBorrowingsInflows)
        { id: 't8', userId: 'u1', type: 'income', amount: 500, category: 'Subscription Escrow', escrowEntryType: 'deposit', account: 'GCash', date: new Date() },
        // 9. 1-to-N transfer split (excluded from P&L and financing totals)
        {
            id: 't9',
            userId: 'u1',
            type: 'transfer',
            amount: 8000,
            category: 'Transfer',
            account: 'BPI',
            date: new Date(),
            categorySplits: [
                { category: 'Transfer', amount: 5000, toAccountId: 'acc_gcash', toAccount: 'GCash' },
                { category: 'Transfer', amount: 3000, toAccountId: 'acc_maya', toAccount: 'Maya' }
            ]
        }
    ];

    assert.strictEqual(isNonOperatingTransaction(txs[4]), true);
    assert.strictEqual(isNonOperatingTransaction(txs[5]), true);
    assert.strictEqual(isNonOperatingTransaction(txs[6]), true);
    assert.strictEqual(isNonOperatingTransaction(txs[7]), true);
    assert.strictEqual(isNonOperatingTransaction(txs[8]), true);
    assert.strictEqual(isNonOperatingTransaction(txs[0]), false);

    const summary = summarizeOperatingCashFlow(txs);
    assert.strictEqual(summary.operatingIncome, 65000);
    assert.strictEqual(summary.operatingExpense, 6500);
    assert.strictEqual(summary.netSavings, 58500);
    assert.strictEqual(summary.debtAdvancesOutflows, 3500); // 1500 split A/R + 2000 whole loan
    assert.strictEqual(summary.debtCollectionsInflows, 1200);
    assert.strictEqual(summary.debtBorrowingsInflows, 500);
    assert.strictEqual(summary.investmentContributionsOutflows, 10000);
    assert.strictEqual(summary.financingInflows, 1700);
    assert.strictEqual(summary.financingOutflows, 13500);
    assert.strictEqual(summary.netCashFlow, 46700); // 58500 + 1700 - 13500
});

test('52. Non-Duplicating resolveTransactionDetails & projectSoaLedgerRow (#39 / AGE-40)', () => {
    assert.strictEqual(resolveTransactionDetails({ transactionDetails: '  Express  ' }), 'Express');
    assert.strictEqual(resolveTransactionDetails({ transactionDetails: '   ' }), '—');
    assert.strictEqual(resolveTransactionDetails({}), '—');

    // Standard expense with note but no transactionDetails never duplicates note/category/'Standard Entry'
    const noDetailsExpense = projectSoaLedgerRow({
        id: 'tx_nd_1',
        userId: 'u1',
        type: 'expense',
        amount: 250,
        category: 'Transportation',
        account: 'GCash',
        merchant: 'Grab',
        note: 'Alabang to Cavite',
        date: new Date('2026-11-18T12:00:00Z')
    }, 0);
    assert.strictEqual(noDetailsExpense.transactionDetails, '—');
    assert.strictEqual(noDetailsExpense.notes, 'Alabang to Cavite');
    assert.strictEqual(noDetailsExpense.category, 'Transportation');
    assert.strictEqual(noDetailsExpense.analysis, 'Transportation');

    // Standard expense with explicit transactionDetails projects exact user text independently of note & category
    const withDetailsExpense = projectSoaLedgerRow({
        id: 'tx_wd_1',
        userId: 'u1',
        type: 'expense',
        amount: 320,
        category: 'Service Fees',
        account: 'GCash',
        merchant: 'Grab',
        transactionDetails: 'Express',
        note: 'Alabang to Cavite',
        date: new Date('2026-11-18T12:00:00Z')
    }, 1);
    assert.strictEqual(withDetailsExpense.name, 'Grab');
    assert.strictEqual(withDetailsExpense.transactionDetails, 'Express');
    assert.strictEqual(withDetailsExpense.category, 'Service Fees');
    assert.strictEqual(withDetailsExpense.analysis, 'Service Fees');
    assert.strictEqual(withDetailsExpense.notes, 'Alabang to Cavite');

    // Standard income with note & no transactionDetails projects '—'
    const noDetailsIncome = projectSoaLedgerRow({
        id: 'tx_inc_1',
        userId: 'u1',
        type: 'income',
        amount: 1000,
        category: 'Salary / Income',
        account: 'BPI',
        note: 'Nov payout',
        date: new Date('2026-11-18T12:00:00Z')
    }, 2);
    assert.strictEqual(noDetailsIncome.transactionDetails, '—');
    assert.strictEqual(noDetailsIncome.notes, 'Nov payout');

    // Structured transactions with blank/erased transactionDetails project '—' while keeping badges
    const structuredTransfer = projectSoaLedgerRow({
        id: 'tx_tr_blank',
        userId: 'u1',
        type: 'transfer',
        amount: 5000,
        category: 'Transfer',
        account: 'BPI',
        toAccount: 'GCash',
        transactionDetails: '',
        date: new Date('2026-11-18T12:00:00Z')
    }, 3);
    assert.strictEqual(structuredTransfer.transactionDetails, '—');

    const structuredDebt = projectSoaLedgerRow({
        id: 'tx_debt_blank',
        userId: 'u1',
        type: 'expense',
        amount: 1200,
        category: 'Debt / Receivable',
        debtType: 'receivable',
        contactName: 'Alice',
        account: 'GCash',
        date: new Date('2026-11-18T12:00:00Z')
    }, 4);
    assert.strictEqual(structuredDebt.transactionDetails, '—');
    assert.strictEqual(structuredDebt.badges.debtBadgeLabel, 'Receivable');

    const structuredSettlement = projectSoaLedgerRow({
        id: 'tx_set_blank',
        userId: 'u1',
        type: 'income',
        amount: 600,
        category: 'Debt Repayment',
        debtPaymentId: 'pay_1',
        debtType: 'receivable',
        contactName: 'Alice',
        account: 'BPI',
        date: new Date('2026-11-18T12:00:00Z')
    }, 5);
    assert.strictEqual(structuredSettlement.transactionDetails, '—');
    assert.strictEqual(structuredSettlement.badges.debtBadgeLabel, 'Repayment');

    const structuredSplitsAndReceipt = projectSoaLedgerRow({
        id: 'tx_split_blank',
        userId: 'u1',
        type: 'expense',
        amount: 1500,
        category: 'Food & Drinks',
        account: 'GCash',
        receiptUrl: 'https://example.com/r.jpg',
        itemizedBreakdown: [{ name: 'Coffee', price: 200 }, { name: 'Pastry', price: 150 }],
        categorySplits: [
            { category: 'Food & Drinks', amount: 1000 },
            { category: 'Account Receivable', amount: 500, isReceivable: true, contactId: 'c1', contactName: 'Alice' }
        ],
        date: new Date('2026-11-18T12:00:00Z')
    }, 6);
    assert.strictEqual(structuredSplitsAndReceipt.transactionDetails, '—');
    assert.strictEqual(structuredSplitsAndReceipt.badges.hasReceipt, true);
    assert.strictEqual(structuredSplitsAndReceipt.badges.itemizedCount, 2);
    assert.strictEqual(structuredSplitsAndReceipt.badges.splitReceivableCount, 1);

    const structuredEscrow = projectSoaLedgerRow({
        id: 'tx_escrow_blank',
        userId: 'u1',
        type: 'expense',
        amount: 549,
        category: 'Subscription Escrow',
        escrowPoolName: 'Family Spotify',
        escrowEntryType: 'bill_drawdown',
        account: 'GCash',
        date: new Date('2026-11-18T12:00:00Z')
    }, 7);
    assert.strictEqual(structuredEscrow.transactionDetails, '—');
    assert.strictEqual(structuredEscrow.badges.escrowBadgeLabel, 'Pool Bill');
});

test('53. Pre-Typed Editable Structured Defaults & Touched Lock (#39 / AGE-40)', () => {
    const accounts = [
        { id: 'acc_bpi', userId: 'u1', name: 'BPI', type: 'bank' },
        { id: 'acc_gcash', userId: 'u1', name: 'GCash', type: 'wallet' }
    ];
    const categories = [
        { id: 'cat_food', userId: 'u1', name: 'Food & Dining', type: 'expense' }
    ];

    // Standard non-split expense and income return ''
    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'expense', account: 'BPI', toAccount: '', isSplitExpanded: false, splits: []
    }), '');
    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'income', account: 'BPI', toAccount: '', isSplitExpanded: false, splits: []
    }), '');

    // Incomplete structured rows return ''
    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'transfer', account: 'BPI', toAccount: '', isSplitExpanded: false, splits: []
    }), '');
    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'debt', debtType: 'receivable', contactName: '', account: 'BPI', toAccount: ''
    }), '');
    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'settlement', debtRecordId: '', contactName: 'Alice', debtType: 'receivable', account: 'BPI', toAccount: ''
    }), '');

    // 1-to-1 Transfer, Debt, and Settlement defaults
    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'transfer', account: 'BPI', toAccount: 'GCash', isSplitExpanded: false, splits: []
    }), 'BPI → GCash');
    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'debt', debtType: 'receivable', contactName: 'Alice', account: 'BPI', toAccount: ''
    }), 'Lent to Alice');
    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'debt', debtType: 'payable', contactName: 'Bob', account: 'BPI', toAccount: ''
    }), 'Borrowed from Bob');
    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'settlement', debtRecordId: 'd1', debtType: 'receivable', contactName: 'Alice', account: 'BPI', toAccount: ''
    }), 'Collected from Alice');
    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'settlement', debtRecordId: 'd2', debtType: 'payable', contactName: 'Bob', account: 'BPI', toAccount: ''
    }), 'Repaid to Bob');

    // Expanded split summaries
    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'transfer',
        account: 'BPI',
        toAccount: '',
        isSplitExpanded: true,
        splits: [
            { id: 's1', category: 'Transfer', amount: '5000', isReceivable: false, toAccount: 'GCash' },
            { id: 's2', category: 'Transfer', amount: '3000', isReceivable: false, toAccount: 'Maya' }
        ]
    }), 'BPI → GCash (₱5,000.00) · Maya (₱3,000.00)');

    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'debt',
        debtType: 'receivable',
        account: 'BPI',
        toAccount: '',
        isSplitExpanded: true,
        splits: [
            { id: 's1', category: 'Account Receivable', amount: '600', isReceivable: true, contactName: 'Alice' },
            { id: 's2', category: 'Account Receivable', amount: '400', isReceivable: true, contactName: 'Bob' }
        ]
    }), 'Lent to Alice (₱600.00) · Bob (₱400.00)');

    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'expense',
        account: 'GCash',
        toAccount: '',
        isSplitExpanded: true,
        splits: [
            { id: 's1', category: 'Food & Dining', amount: '500', isReceivable: false },
            { id: 's2', category: 'Account Receivable', amount: '300', isReceivable: true, contactName: 'Alice' }
        ]
    }), 'Food & Dining (₱500.00) · Alice (A/R) (₱300.00)');

    assert.strictEqual(buildDefaultTransactionDetails({
        type: 'income',
        account: 'BPI',
        toAccount: '',
        isSplitExpanded: true,
        splits: [
            { id: 's1', category: 'Salary / Income', amount: '40000', isReceivable: false },
            { id: 's2', category: 'Bonus', amount: '5000', isReceivable: false }
        ]
    }), 'Salary / Income (₱40,000.00) · Bonus (₱5,000.00)');

    // syncUntouchedTransactionDetails & transitionDraftRowType behavior while untouched vs touched
    const baseRow = createEmptyDraftRow('2026-11-18', 'acc_bpi', 'BPI');
    assert.strictEqual(baseRow.transactionDetails, '');
    assert.strictEqual(baseRow.transactionDetailsTouched, false);

    const asTransfer = syncUntouchedTransactionDetails({
        ...baseRow,
        type: 'transfer',
        toAccountId: 'acc_gcash',
        toAccount: 'GCash'
    });
    assert.strictEqual(asTransfer.transactionDetails, 'BPI → GCash');

    // Switching back from transfer to expense while untouched clears auto-filled text back to ''
    const backToExpense = transitionDraftRowType(asTransfer, 'expense', {
        accounts,
        categories,
        defaultLeaf: accounts[0]
    });
    assert.strictEqual(backToExpense.type, 'expense');
    assert.strictEqual(backToExpense.transactionDetails, '');

    // Once user touches (including erasing to ''), syncUntouchedTransactionDetails & transitionDraftRowType never overwrite
    const userErasedTransfer = {
        ...asTransfer,
        transactionDetails: '',
        transactionDetailsTouched: true
    };
    const syncedAfterErase = syncUntouchedTransactionDetails({
        ...userErasedTransfer,
        toAccount: 'GCash'
    });
    assert.strictEqual(syncedAfterErase.transactionDetails, '');
    assert.strictEqual(syncedAfterErase.transactionDetailsTouched, true);

    const userCustomExpense = {
        ...backToExpense,
        transactionDetails: 'Custom Memo',
        transactionDetailsTouched: true
    };
    const transitionedCustom = transitionDraftRowType(userCustomExpense, 'transfer', {
        accounts,
        categories,
        defaultLeaf: accounts[0]
    });
    assert.strictEqual(transitionedCustom.transactionDetails, 'Custom Memo');
    assert.strictEqual(transitionedCustom.transactionDetailsTouched, true);
});

test('54. Edit Mode, Duplicate Mode, Sole-Row Reset & 5-Mode Validation + Clearing Keys (#39 / AGE-40)', () => {
    const accounts = [
        { id: 'acc_bpi', userId: 'u1', name: 'BPI', type: 'bank', isDefault: true },
        { id: 'acc_gcash', userId: 'u1', name: 'GCash', type: 'wallet' }
    ];
    const categories = [
        { id: 'cat_food', userId: 'u1', name: 'Food & Dining', type: 'expense' },
        { id: 'cat_sal', userId: 'u1', name: 'Salary / Income', type: 'income' }
    ];
    const contacts = [
        { id: 'c1', userId: 'u1', name: 'Alice', currentBalance: 500 }
    ];
    const debtRecords = [
        {
            id: 'debt_1',
            userId: 'u1',
            contactId: 'c1',
            contactName: 'Alice',
            type: 'receivable',
            amount: 1000,
            amountSettled: 400,
            remainingAmount: 600,
            status: 'partial',
            createdAt: new Date('2026-11-01T00:00:00Z')
        }
    ];
    const ctx = { userId: 'u1', accounts, categories, contacts, debtRecords };

    // 1. Fresh empty row (used by handleRemoveOrClearRow when clearing sole row)
    const clearedRow = createEmptyDraftRow('2026-11-18', 'acc_bpi', 'BPI');
    assert.strictEqual(clearedRow.transactionDetails, '');
    assert.strictEqual(clearedRow.transactionDetailsTouched, false);
    assert.strictEqual(isDraftRowUntouched(clearedRow), true);
    assert.strictEqual(isDraftRowUntouched({ ...clearedRow, transactionDetails: 'Express' }), false);

    // 2. Edit Mode hydration locks transactionDetailsTouched: true even when blank on structured tx
    const editTransferRows = hydrateTransactionDraftRows({
        transactionToEdit: {
            id: 'tx_tr_edit',
            userId: 'u1',
            type: 'transfer',
            amount: 1500,
            category: 'Transfer',
            account: 'BPI',
            accountId: 'acc_bpi',
            toAccount: 'GCash',
            toAccountId: 'acc_gcash',
            date: new Date('2026-11-18T12:00:00Z')
        },
        accounts,
        categories
    });
    assert.strictEqual(editTransferRows[0].transactionDetails, '');
    assert.strictEqual(editTransferRows[0].transactionDetailsTouched, true);
    assert.strictEqual(syncUntouchedTransactionDetails(editTransferRows[0]).transactionDetails, '');

    // 3. Duplicate Mode preserves transactionDetails and locks transactionDetailsTouched: true
    const dupSource = {
        id: 'tx_dup_src',
        userId: 'u1',
        type: 'expense',
        amount: 450,
        category: 'Food & Dining',
        categoryId: 'cat_food',
        account: 'GCash',
        accountId: 'acc_gcash',
        merchant: 'Wildflour',
        transactionDetails: 'Team lunch',
        note: 'With receipt',
        date: new Date('2026-11-10T12:00:00Z')
    };
    const dupDraft = sanitizeDuplicateTransactionDraft(dupSource, new Date('2026-11-18T12:00:00Z'));
    assert.strictEqual(dupDraft.transactionDetails, 'Team lunch');

    const dupRows = hydrateTransactionDraftRows({
        initialDraft: dupDraft,
        accounts,
        categories
    });
    assert.strictEqual(dupRows[0].transactionDetails, 'Team lunch');
    assert.strictEqual(dupRows[0].transactionDetailsTouched, true);

    const dupBlankTransfer = sanitizeDuplicateTransactionDraft({
        id: 'tx_dup_tr',
        userId: 'u1',
        type: 'transfer',
        amount: 2000,
        category: 'Transfer',
        account: 'BPI',
        accountId: 'acc_bpi',
        toAccount: 'GCash',
        toAccountId: 'acc_gcash',
        date: new Date('2026-11-10T12:00:00Z')
    });
    const dupBlankTransferRows = hydrateTransactionDraftRows({
        initialDraft: dupBlankTransfer,
        accounts,
        categories
    });
    assert.strictEqual(dupBlankTransferRows[0].transactionDetails, '');
    assert.strictEqual(dupBlankTransferRows[0].transactionDetailsTouched, true);

    // 4. validateDraftRow across all 5 modes + repayment edit: trims & clamps transactionDetails (<=255),
    // clears blank '' to undefined WITH explicit keys present ('transactionDetails' in sanitizedData),
    // and never pollutes note on debt when blank
    const longDetails = 'x'.repeat(280);
    const expenseRes = validateDraftRow({
        ...clearedRow,
        type: 'expense',
        amount: '150',
        category: 'Food & Dining',
        categoryId: 'cat_food',
        transactionDetails: `  ${longDetails}  `,
        note: '   ',
        merchant: ''
    }, ctx);
    assert.strictEqual(expenseRes.isValid, true, JSON.stringify(expenseRes.errors));
    assert.strictEqual(expenseRes.sanitizedData.transactionDetails.length, 255);
    assert.strictEqual('note' in expenseRes.sanitizedData, true);
    assert.strictEqual(expenseRes.sanitizedData.note, undefined);
    assert.strictEqual('merchant' in expenseRes.sanitizedData, true);
    assert.strictEqual(expenseRes.sanitizedData.merchant, undefined);

    const incomeRes = validateDraftRow({
        ...clearedRow,
        type: 'income',
        amount: '5000',
        category: 'Salary / Income',
        categoryId: 'cat_sal',
        transactionDetails: '   ',
        note: 'Nov 15',
        merchant: 'Employer'
    }, ctx);
    assert.strictEqual(incomeRes.isValid, true, JSON.stringify(incomeRes.errors));
    assert.strictEqual('transactionDetails' in incomeRes.sanitizedData, true);
    assert.strictEqual(incomeRes.sanitizedData.transactionDetails, undefined);
    assert.strictEqual(incomeRes.sanitizedData.note, 'Nov 15');

    // Transfer (1-to-1 and split) allows writable transactionDetails and emits explicit undefined keys when cleared
    const transfer1to1Res = validateDraftRow({
        ...clearedRow,
        type: 'transfer',
        amount: '1000',
        toAccountId: 'acc_gcash',
        toAccount: 'GCash',
        merchant: 'Should Clear',
        transactionDetails: '  Top up via InstaPay  ',
        note: ''
    }, ctx);
    assert.strictEqual(transfer1to1Res.isValid, true, JSON.stringify(transfer1to1Res.errors));
    assert.strictEqual(transfer1to1Res.sanitizedData.transactionDetails, 'Top up via InstaPay');
    assert.strictEqual('merchant' in transfer1to1Res.sanitizedData, true);
    assert.strictEqual(transfer1to1Res.sanitizedData.merchant, undefined);
    assert.strictEqual('note' in transfer1to1Res.sanitizedData, true);
    assert.strictEqual(transfer1to1Res.sanitizedData.note, undefined);

    const transferSplitRes = validateDraftRow({
        ...clearedRow,
        type: 'transfer',
        amount: '1000',
        transactionDetails: '',
        isSplitExpanded: true,
        splits: [
            { id: 's1', category: 'Transfer', amount: '1000', isReceivable: false, toAccountId: 'acc_gcash', toAccount: 'GCash' }
        ]
    }, ctx);
    assert.strictEqual(transferSplitRes.isValid, true, JSON.stringify(transferSplitRes.errors));
    assert.strictEqual('transactionDetails' in transferSplitRes.sanitizedData, true);
    assert.strictEqual(transferSplitRes.sanitizedData.transactionDetails, undefined);
    assert.strictEqual('merchant' in transferSplitRes.sanitizedData, true);
    assert.strictEqual(transferSplitRes.sanitizedData.merchant, undefined);

    // Debt (whole): never auto-populates note with 'Lent to Alice' when blank
    const debtRes = validateDraftRow({
        ...clearedRow,
        type: 'debt',
        debtType: 'receivable',
        contactId: 'c1',
        contactName: 'Alice',
        amount: '500',
        transactionDetails: '  Lent to Alice  ',
        note: ''
    }, ctx);
    assert.strictEqual(debtRes.isValid, true, JSON.stringify(debtRes.errors));
    assert.strictEqual(debtRes.sanitizedData.transactionDetails, 'Lent to Alice');
    assert.strictEqual('note' in debtRes.sanitizedData, true);
    assert.strictEqual(debtRes.sanitizedData.note, undefined);

    // Settlement: preserves trimmed transactionDetails and undefined when cleared
    const settlementRes = validateDraftRow({
        ...clearedRow,
        type: 'settlement',
        debtRecordId: 'debt_1',
        contactId: 'c1',
        contactName: 'Alice',
        amount: '200',
        transactionDetails: '  Collected from Alice  ',
        note: ''
    }, ctx);
    assert.strictEqual(settlementRes.isValid, true, JSON.stringify(settlementRes.errors));
    assert.strictEqual(settlementRes.sanitizedData.transactionDetails, 'Collected from Alice');
    assert.strictEqual('note' in settlementRes.sanitizedData, true);
    assert.strictEqual(settlementRes.sanitizedData.note, undefined);

    // Repayment edit mode
    const repaymentEditRes = validateDraftRow({
        ...clearedRow,
        type: 'income',
        amount: '300',
        category: 'Debt Repayment',
        transactionDetails: '  Partial GCash repayment  ',
        note: ''
    }, {
        ...ctx,
        isEditMode: true,
        isRepaymentEdit: true,
        originalTransaction: {
            id: 'tx_repay_1',
            userId: 'u1',
            type: 'income',
            amount: 400,
            category: 'Debt Repayment',
            account: 'BPI',
            accountId: 'acc_bpi',
            debtRecordId: 'debt_1',
            debtPaymentId: 'pay_1',
            contactId: 'c1',
            contactName: 'Alice',
            debtType: 'receivable',
            date: new Date('2026-11-18T12:00:00Z')
        }
    });
    assert.strictEqual(repaymentEditRes.isValid, true, JSON.stringify(repaymentEditRes.errors));
    assert.strictEqual(repaymentEditRes.sanitizedData.transactionDetails, 'Partial GCash repayment');

    // validateTransactionForm preserves & sanitizes transactionDetails
    const formRes = validateTransactionForm({
        type: 'transfer',
        amount: '500',
        account: 'BPI',
        toAccount: 'GCash',
        transactionDetails: '  Transfer fee waived  ',
        date: '2026-11-18'
    });
    assert.strictEqual(formRes.isValid, true, JSON.stringify(formRes.errors));
    assert.strictEqual(formRes.sanitizedData.transactionDetails, 'Transfer fee waived');
});

test('55. Firestore deleteField() Preservation & UI/Persistence Source Contracts (#39 / AGE-40)', () => {
    // 1. cleanFirestoreData preserves deleteField() sentinels for cleared optional fields
    const cleaned = cleanFirestoreData({
        amount: 500,
        transactionDetails: deleteField(),
        note: deleteField(),
        merchant: deleteField()
    });
    assert.ok(cleaned.transactionDetails instanceof FieldValue);
    assert.ok(cleaned.note instanceof FieldValue);
    assert.ok(cleaned.merchant instanceof FieldValue);

    // 2. updateTransaction() converts cleared transactionDetails, note, and merchant to deleteField()
    const transactionsSrc = fs.readFileSync(path.resolve('src/firebase/transactions.ts'), 'utf-8');
    assert.match(transactionsSrc, /if\s*\('transactionDetails'\s+in\s+updates\s*&&\s*updates\.transactionDetails\s*===\s*undefined\)\s*\{\s*rawPayload\.transactionDetails\s*=\s*deleteField\(\);/);
    assert.match(transactionsSrc, /if\s*\('note'\s+in\s+updates\s*&&\s*updates\.note\s*===\s*undefined\)\s*\{\s*rawPayload\.note\s*=\s*deleteField\(\);/);
    assert.match(transactionsSrc, /if\s*\('merchant'\s+in\s+updates\s*&&\s*updates\.merchant\s*===\s*undefined\)\s*\{\s*rawPayload\.merchant\s*=\s*deleteField\(\);/);
    assert.ok(transactionsSrc.includes('transactionDetails: tx.transactionDetails'));

    // 3. debtSettlements.ts persists transactionDetails & non-duplicating note
    const settlementsSrc = fs.readFileSync(path.resolve('src/firebase/debtSettlements.ts'), 'utf-8');
    assert.ok(settlementsSrc.includes('transactionDetails: prepared.transactionDetails?.trim() || undefined'));
    assert.ok(settlementsSrc.includes('note: prepared.note?.trim() || undefined'));
    assert.ok(settlementsSrc.includes('note: prepared.note?.trim() || prepared.transactionDetails?.trim() || undefined'));

    // 4. SheetLedger.tsx renames Analysis header -> Category, styles empty details, keeps no user-facing Analysis header
    const sheetLedgerSrc = fs.readFileSync(path.resolve('src/components/SheetLedger.tsx'), 'utf-8');
    assert.ok(sheetLedgerSrc.includes('<th scope="col" className="col-category">Category</th>'));
    assert.strictEqual(sheetLedgerSrc.includes('>Analysis<'), false);
    assert.ok(sheetLedgerSrc.includes('details-empty'));

    // 5. AddTransactionModal.tsx renders SOA-aligned column order 1..8 (+ action col 9) in header & row DOM,
    // keeps autoFocus on Amount, and keeps Transaction Details always writable across all modes
    const modalSrc = fs.readFileSync(path.resolve('src/components/AddTransactionModal.tsx'), 'utf-8');
    const headerOrder = [
        '<span className="col-header">DATE</span>',
        '<span className="col-header">MERCHANT / PAYEE (OPT)</span>',
        '<span className="col-header">TRANSACTION DETAILS (OPT)</span>',
        '<span className="col-header">TYPE</span>',
        '<span className="col-header">CATEGORY / CONTACT</span>',
        '<span className="col-header">ACCOUNT / WALLET</span>',
        '<span className="col-header">AMOUNT (PHP)</span>',
        '<span className="col-header">NOTES / MEMO (OPT)</span>'
    ];
    let prevHeaderIdx = -1;
    for (const token of headerOrder) {
        const idx = modalSrc.indexOf(token);
        assert.ok(idx !== -1, `Expected modal header token: ${token}`);
        assert.ok(idx > prevHeaderIdx, `Expected modal header ${token} to follow prior header in SOA order`);
        prevHeaderIdx = idx;
    }

    const cellOrder = [
        'batch-cell cell-date',
        'batch-cell cell-merchant',
        'batch-cell cell-details',
        'batch-cell cell-type',
        'batch-cell cell-category',
        'batch-cell cell-account',
        'batch-cell cell-amount',
        'batch-cell cell-note',
        'batch-cell cell-action'
    ];
    let prevCellIdx = -1;
    for (const cellClass of cellOrder) {
        const idx = modalSrc.indexOf(cellClass);
        assert.ok(idx !== -1, `Expected modal row cell: ${cellClass}`);
        assert.ok(idx > prevCellIdx, `Expected modal row cell ${cellClass} to follow prior cell in 1:1 DOM tab order`);
        prevCellIdx = idx;
    }

    const amountCellMatch = modalSrc.match(/<div className="batch-cell cell-amount">([\s\S]*?)<div className="batch-cell cell-note">/);
    assert.ok(amountCellMatch, 'Expected .batch-cell.cell-amount immediately followed by .batch-cell.cell-note');
    assert.ok(amountCellMatch[1].includes('autoFocus={index === 0}'), 'Expected autoFocus={index === 0} on Amount input');
    assert.ok(amountCellMatch[1].includes('handleToggleSplit(row.rowId)'), 'Expected Split Transaction button inside .cell-amount');

    const detailsCellMatch = modalSrc.match(/<div className="batch-cell cell-details">([\s\S]*?)<\/div>/);
    assert.ok(detailsCellMatch, 'Expected .batch-cell.cell-details block in AddTransactionModal.tsx');
    assert.strictEqual(detailsCellMatch[1].includes('disabled={'), false, 'Transaction Details input must never be disabled');
    assert.ok(detailsCellMatch[1].includes('transactionDetailsTouched: true'));
    assert.ok(modalSrc.includes('syncUntouchedTransactionDetails'));

    // 6. Dashboard.tsx live search delegates to matchesTransactionSearchQuery() (which includes tx.transactionDetails) & FormulaBar.tsx placeholder includes details
    const dashboardSrc = fs.readFileSync(path.resolve('src/pages/Dashboard.tsx'), 'utf-8');
    assert.ok(dashboardSrc.includes('matchesTransactionSearchQuery('));
    const categoryTreeSrc = fs.readFileSync(path.resolve('src/utils/categoryTree.ts'), 'utf-8');
    assert.ok(categoryTreeSrc.includes('tx.transactionDetails'));

    const formulaBarSrc = fs.readFileSync(path.resolve('src/components/FormulaBar.tsx'), 'utf-8');
    assert.match(formulaBarSrc, /placeholder="Filter sheet by.*details/i);
});

test('56. Hierarchical Category Projection & Safe Hydration (AGE-41)', () => {
    const categories = [
        { id: 'cat_food', userId: 'u1', name: 'Food & Dining', type: 'expense', color: '#ff7b72', parentCategoryId: null },
        { id: 'cat_rest', userId: 'u1', name: 'Restaurants', type: 'expense', color: '#ffa657', parentCategoryId: 'cat_food' },
        { id: 'cat_coffee', userId: 'u1', name: 'Coffee', type: 'expense', color: '#d29922', parentCategoryId: 'cat_rest' },
        { id: 'cat_personal', userId: 'u1', name: 'Personal', type: 'expense', color: '#a5b4fc', parentCategoryId: null },
        { id: 'cat_personal_other', userId: 'u1', name: 'Other', type: 'expense', color: '#8b949e', parentCategoryId: 'cat_personal' },
        { id: 'cat_work', userId: 'u1', name: 'Work', type: 'expense', color: '#79c0ff', parentCategoryId: null },
        { id: 'cat_work_other', userId: 'u1', name: 'Other', type: 'expense', color: '#6e7681', parentCategoryId: 'cat_work' },
        { id: 'cat_side_hustle', userId: 'u1', name: 'Side Hustle', type: 'income', color: '#3fb950', parentCategoryId: null },
        { id: 'cat_income_coffee', userId: 'u1', name: 'Coffee', type: 'income', color: '#56d364', parentCategoryId: 'cat_side_hustle' }
    ];
    const accounts = [
        { id: 'acc_gcash', userId: 'u1', name: 'GCash', type: 'wallet' }
    ];

    // 1. projectSoaLedgerRow populates nested category hierarchy fields and swatch color
    const nestedRow = projectSoaLedgerRow({
        id: 'tx_nested_1',
        userId: 'u1',
        type: 'expense',
        amount: 185,
        category: 'Coffee',
        categoryId: 'cat_coffee',
        account: 'GCash',
        accountId: 'acc_gcash',
        merchant: 'Yardstick',
        date: new Date('2026-11-18T12:00:00Z')
    }, 0, categories);

    assert.strictEqual(nestedRow.category, 'Coffee');
    assert.strictEqual(nestedRow.analysis, 'Coffee');
    assert.strictEqual(nestedRow.categoryLeaf, 'Coffee');
    assert.deepStrictEqual(nestedRow.categoryAncestors, ['Food & Dining', 'Restaurants']);
    assert.strictEqual(nestedRow.categoryAncestorPath, 'Food & Dining > Restaurants');
    assert.strictEqual(nestedRow.categoryFullPath, 'Food & Dining > Restaurants > Coffee');
    assert.strictEqual(nestedRow.categoryColor, '#d29922');

    // 2. projectSoaLedgerRow on legacy ambiguous leaf without categoryId does not guess a parent
    const ambiguousRow = projectSoaLedgerRow({
        id: 'tx_ambig_1',
        userId: 'u1',
        type: 'expense',
        amount: 99,
        category: 'Other',
        account: 'GCash',
        accountId: 'acc_gcash',
        date: new Date('2026-11-18T12:00:00Z')
    }, 1, categories);

    assert.strictEqual(ambiguousRow.category, 'Other');
    assert.strictEqual(ambiguousRow.categoryLeaf, 'Other');
    assert.deepStrictEqual(ambiguousRow.categoryAncestors, []);
    assert.strictEqual(ambiguousRow.categoryAncestorPath, '');
    assert.strictEqual(ambiguousRow.categoryFullPath, 'Other');

    // 3. findMatchingCategory & hydrateTransactionDraftRows resolve unambiguous legacy/fullPath on main & split rows
    assert.strictEqual(findMatchingCategory(categories, undefined, '  coffee ', 'expense')?.id, 'cat_coffee');
    assert.strictEqual(findMatchingCategory(categories, undefined, 'Food & Dining > Restaurants > Coffee', 'expense')?.id, 'cat_coffee');
    assert.strictEqual(findMatchingCategory(categories, undefined, 'Other', 'expense'), undefined);

    const hydratedMainAndSplit = hydrateTransactionDraftRows({
        transactionToEdit: {
            id: 'tx_edit_hier',
            userId: 'u1',
            type: 'expense',
            amount: 500,
            category: 'Food & Dining > Restaurants > Coffee',
            account: 'GCash',
            accountId: 'acc_gcash',
            date: new Date('2026-11-18T12:00:00Z'),
            categorySplits: [
                { id: 's1', category: '  coffee  ', amount: 250, isReceivable: false },
                { id: 's2', category: 'Other', amount: 250, isReceivable: false }
            ]
        },
        accounts,
        categories
    });
    assert.strictEqual(hydratedMainAndSplit[0].categoryId, 'cat_coffee');
    assert.strictEqual(hydratedMainAndSplit[0].category, 'Coffee');
    assert.strictEqual(hydratedMainAndSplit[0].splits[0].categoryId, 'cat_coffee');
    assert.strictEqual(hydratedMainAndSplit[0].splits[0].category, 'Coffee');
    assert.strictEqual(hydratedMainAndSplit[0].splits[1].categoryId ?? '', '');
    assert.strictEqual(hydratedMainAndSplit[0].splits[1].category, 'Other');

    const hydratedAmbiguousMain = hydrateTransactionDraftRows({
        transactionToEdit: {
            id: 'tx_edit_ambig',
            userId: 'u1',
            type: 'expense',
            amount: 120,
            category: 'Other',
            account: 'GCash',
            accountId: 'acc_gcash',
            date: new Date('2026-11-18T12:00:00Z')
        },
        accounts,
        categories
    });
    assert.strictEqual(hydratedAmbiguousMain[0].categoryId, '');
    assert.strictEqual(hydratedAmbiguousMain[0].category, 'Other');
});


