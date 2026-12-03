/**
 * @purpose TDD unit, invariant, and Migration Tier M1 legacy fixture tests for AGE-49
 *          (Optional Transaction Fee for Fund Transfers, GitHub #54), covering fee validation,
 *          category resolution, create/update/delete planners, fee-leg structural locks,
 *          SOA projection badges, draft hydration/duplication, and L1–L5 legacy states.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    DEFAULT_TRANSFER_FEE_CATEGORY,
    MAX_TRANSFER_FEE_AMOUNT,
    isTransferFeeLeg,
    classifyTransferFeeState,
    resolveTransferFeeCategory,
    validateTransferFeeInput,
    buildTransferFeeDetails,
    formatTransferTotalDebitPreview,
    planTransferFeeCreate,
    planTransferFeeUpdate,
    planTransferFeeDelete,
    assertSafeTransferFeeTransactionUpdate
} from '../src/utils/transferFeeLedger.ts';
import {
    DEFAULT_INVESTMENT_FEE_CATEGORY,
    RESERVED_NON_OPERATING_CATEGORIES
} from '../src/utils/investmentLedger.ts';
import { getTransactionAccountDeltas } from '../src/firebase/helpers.ts';
import { classifyTransactionCashFlow } from '../src/utils/categoryAggregation.ts';
import { projectSoaLedgerRow } from '../src/utils/ledgerProjection.ts';
import {
    createEmptyDraftRow,
    isDraftRowUntouched,
    sanitizeDuplicateTransactionDraft,
    hydrateTransactionDraftRows,
    transitionDraftRowType,
    validateDraftRow
} from '../src/utils/validators.ts';

const ACCOUNTS = [
    { id: 'acc_bpi_grp', userId: 'u1', name: 'BPI', type: 'bank', balance: 0, isGroupHeader: true },
    { id: 'acc_gsave', userId: 'u1', name: 'GSave', type: 'bank', balance: 150000 },
    { id: 'acc_bpi', userId: 'u1', name: 'BPI Savings', type: 'bank', balance: 50000, parentAccountId: 'acc_bpi_grp' },
    { id: 'acc_gcash', userId: 'u1', name: 'GCash', type: 'wallet', balance: 10000 },
    { id: 'acc_maya', userId: 'u1', name: 'Maya', type: 'wallet', balance: 5000 },
    { id: 'acc_seabank', userId: 'u1', name: 'SeaBank', type: 'bank', balance: 20000 },
    { id: 'acc_gotyme', userId: 'u1', name: 'GoTyme', type: 'bank', balance: 15000 },
    { id: 'acc_cimb', userId: 'u1', name: 'CIMB', type: 'bank', balance: 12000 },
    { id: 'acc_tonik', userId: 'u1', name: 'Tonik', type: 'bank', balance: 8000 },
    { id: 'acc_bpi_cc', userId: 'u1', name: 'BPI Amore', type: 'credit', balance: 12000, parentAccountId: 'acc_bpi_grp' }
];

const getAccountType = (id) => ACCOUNTS.find((a) => a.id === id)?.type;

const CATEGORIES = [
    { id: 'cat_tx_fees', userId: 'u1', name: 'Transaction Fees', type: 'expense' },
    { id: 'cat_bank_fees', userId: 'u1', name: 'Bank Charges', type: 'expense' },
    { id: 'cat_food', userId: 'u1', name: 'Food & Dining', type: 'expense' },
    { id: 'cat_salary', userId: 'u1', name: 'Salary', type: 'income' },
    { id: 'cat_res_transfer', userId: 'u1', name: 'Transfer', type: 'expense' },
    { id: 'cat_res_inv', userId: 'u1', name: 'Investments', type: 'expense' }
];

const CONTACTS = [];
const DEBT_RECORDS = [];

test('1. Validation & category resolver: blank/0 -> 0, invalid bounds rejected, defaults Transaction Fees, rejects reserved & income categories', () => {
    assert.strictEqual(DEFAULT_TRANSFER_FEE_CATEGORY, DEFAULT_INVESTMENT_FEE_CATEGORY);
    assert.strictEqual(DEFAULT_TRANSFER_FEE_CATEGORY, 'Transaction Fees');

    // Blank / 0 -> valid 0
    for (const blank of [undefined, null, '', '   ', 0, '0', '0.00']) {
        const res = validateTransferFeeInput({ rawFeeAmount: blank, categories: CATEGORIES });
        assert.strictEqual(res.isValid, true);
        assert.strictEqual(res.feeAmount, 0);
        assert.deepStrictEqual(res.errors, {});
    }

    // Negative / NaN / < 0.01 / > MAX rejected
    for (const bad of [-1, '-15', 'abc', NaN, Infinity, 0.001, '0.004', MAX_TRANSFER_FEE_AMOUNT + 1]) {
        const res = validateTransferFeeInput({ rawFeeAmount: bad, categories: CATEGORIES });
        assert.strictEqual(res.isValid, false, `Expected fee=${String(bad)} to be invalid`);
        assert.ok(res.errors.feeAmount, `Expected errors.feeAmount for fee=${String(bad)}`);
    }

    // Valid fee defaults to 'Transaction Fees' and resolves ID
    const defaultValid = validateTransferFeeInput({ rawFeeAmount: '40', categories: CATEGORIES });
    assert.strictEqual(defaultValid.isValid, true);
    assert.strictEqual(defaultValid.feeAmount, 40);
    assert.strictEqual(defaultValid.feeCategory, 'Transaction Fees');
    assert.strictEqual(defaultValid.feeCategoryId, 'cat_tx_fees');

    // Custom operating expense category without matching ID still valid and leaves feeCategoryId undefined
    const customValid = validateTransferFeeInput({ rawFeeAmount: 15, rawFeeCategory: 'Instapay Fee', categories: CATEGORIES });
    assert.strictEqual(customValid.isValid, true);
    assert.strictEqual(customValid.feeCategory, 'Instapay Fee');
    assert.strictEqual(customValid.feeCategoryId, undefined);

    // Every RESERVED_NON_OPERATING_CATEGORIES rejected
    for (const reserved of RESERVED_NON_OPERATING_CATEGORIES) {
        const resolved = resolveTransferFeeCategory(reserved, undefined, CATEGORIES);
        assert.strictEqual(resolved.isReservedNonOperating, true);
        const res = validateTransferFeeInput({ rawFeeAmount: 25, rawFeeCategory: reserved, categories: CATEGORIES });
        assert.strictEqual(res.isValid, false, `Expected reserved category "${reserved}" to be rejected`);
        assert.ok(res.errors.feeCategory);
    }

    // Income category ID and income category name rejected
    const incomeIdRes = validateTransferFeeInput({
        rawFeeAmount: 25,
        rawFeeCategory: 'Salary',
        rawFeeCategoryId: 'cat_salary',
        categories: CATEGORIES
    });
    assert.strictEqual(incomeIdRes.isValid, false);
    assert.ok(incomeIdRes.errors.feeCategory);

    const incomeNameRes = validateTransferFeeInput({
        rawFeeAmount: 25,
        rawFeeCategory: 'Salary',
        categories: CATEGORIES
    });
    assert.strictEqual(incomeNameRes.isValid, false);
    assert.ok(incomeNameRes.errors.feeCategory);
});

test('2. Preview & details helpers: buildTransferFeeDetails and formatTransferTotalDebitPreview', () => {
    const withDetails = buildTransferFeeDetails({
        account: 'GSave',
        toAccount: 'BPI Savings',
        transactionDetails: '  Monthly Allocation  '
    });
    assert.strictEqual(withDetails, 'Monthly Allocation (Transfer Fee)');

    const longDetails = 'A'.repeat(260);
    const truncatedDetails = buildTransferFeeDetails({
        account: 'GSave',
        toAccount: 'BPI Savings',
        transactionDetails: longDetails
    });
    assert.ok(truncatedDetails.length <= 255);
    assert.ok(truncatedDetails.endsWith('(Transfer Fee)'));

    const splitDetails = buildTransferFeeDetails({
        account: 'GSave',
        categorySplits: [
            { id: '1', category: 'Transfer', amount: 10000, toAccountId: 'acc_bpi', toAccount: 'BPI Savings' },
            { id: '2', category: 'Transfer', amount: 10000, toAccountId: 'acc_gcash', toAccount: 'GCash' }
        ]
    });
    assert.strictEqual(splitDetails, 'Transfer Fee (GSave → 2 accounts)');

    const oneToOneDetails = buildTransferFeeDetails({
        account: 'GSave',
        toAccount: 'GCash'
    });
    assert.strictEqual(oneToOneDetails, 'Transfer Fee (GSave → GCash)');

    const previewSplit = formatTransferTotalDebitPreview({
        principalAmount: 81000,
        feeAmount: 40,
        fromAccountName: 'GSave'
    });
    assert.strictEqual(previewSplit.principal, 81000);
    assert.strictEqual(previewSplit.fee, 40);
    assert.strictEqual(previewSplit.totalDebited, 81040);
    assert.strictEqual(previewSplit.summaryText, '₱81,000.00 transfer + ₱40.00 fee = ₱81,040.00 debited');
    assert.strictEqual(previewSplit.creditCardNote, undefined);

    const previewCc = formatTransferTotalDebitPreview({
        principalAmount: 5000,
        feeAmount: 25,
        fromAccountName: 'GSave',
        toAccountType: 'credit'
    });
    assert.strictEqual(previewCc.totalDebited, 5025);
    assert.ok(previewCc.creditCardNote);
    assert.match(previewCc.creditCardNote, /₱5,000\.00/);
});

test('3. Create plans: 1-to-1 + fee, #54 6-way split (₱81,000 + ₱40 fee), and CC payment (From -(principal+fee), CC -principal only)', () => {
    const txDate = new Date('2026-11-15T10:00:00Z');

    // (a) 1-to-1 + fee
    const oneToOneParent = {
        userId: 'u1',
        type: 'transfer',
        amount: 10000,
        category: 'Transfer',
        account: 'GSave',
        accountId: 'acc_gsave',
        toAccount: 'GCash',
        toAccountId: 'acc_gcash',
        date: txDate,
        note: 'InstaPay cash in',
        feeAmount: 15,
        feeCategory: 'Bank Charges',
        feeCategoryId: 'cat_bank_fees'
    };
    const oneToOnePlan = planTransferFeeCreate(oneToOneParent, 'tx_p1', 'tx_f1', CATEGORIES);
    assert.deepStrictEqual(oneToOnePlan.parentPatch, {
        feeTransactionId: 'tx_f1',
        feeAmount: 15,
        feeCategory: 'Bank Charges',
        feeCategoryId: 'cat_bank_fees'
    });
    assert.ok(oneToOnePlan.feeDoc);
    assert.strictEqual(oneToOnePlan.feeDoc.type, 'expense');
    assert.strictEqual(oneToOnePlan.feeDoc.amount, 15);
    assert.strictEqual(oneToOnePlan.feeDoc.accountId, 'acc_gsave');
    assert.strictEqual(oneToOnePlan.feeDoc.category, 'Bank Charges');
    assert.strictEqual(oneToOnePlan.feeDoc.categoryId, 'cat_bank_fees');
    assert.strictEqual(oneToOnePlan.feeDoc.transferFeeParentId, 'tx_p1');
    assert.strictEqual(oneToOnePlan.feeDoc.transferLegRole, 'fee');
    assert.strictEqual(oneToOnePlan.feeDoc.note, 'InstaPay cash in');

    // (b) #54 6-way split: ₱81,000 + ₱40 fee
    const sixWayParent = {
        userId: 'u1',
        type: 'transfer',
        amount: 81000,
        category: 'Transfer',
        account: 'GSave',
        accountId: 'acc_gsave',
        date: txDate,
        categorySplits: [
            { id: 's1', category: 'Transfer', amount: 20000, toAccountId: 'acc_bpi', toAccount: 'BPI Savings' },
            { id: 's2', category: 'Transfer', amount: 15000, toAccountId: 'acc_gcash', toAccount: 'GCash' },
            { id: 's3', category: 'Transfer', amount: 12000, toAccountId: 'acc_maya', toAccount: 'Maya' },
            { id: 's4', category: 'Transfer', amount: 14000, toAccountId: 'acc_seabank', toAccount: 'SeaBank' },
            { id: 's5', category: 'Transfer', amount: 10000, toAccountId: 'acc_gotyme', toAccount: 'GoTyme' },
            { id: 's6', category: 'Transfer', amount: 10000, toAccountId: 'acc_cimb', toAccount: 'CIMB' }
        ],
        feeAmount: 40
    };
    const sixWayPlan = planTransferFeeCreate(sixWayParent, 'tx_split_p', 'tx_split_f', CATEGORIES);
    assert.ok(sixWayPlan.parentPatch && sixWayPlan.feeDoc);
    assert.strictEqual(sixWayPlan.feeDoc.transactionDetails, 'Transfer Fee (GSave → 6 accounts)');

    // Combined account deltas: GSave -81040, destinations +81000 total
    const parentDeltas = getTransactionAccountDeltas(sixWayParent, getAccountType, false);
    const feeDeltas = getTransactionAccountDeltas(sixWayPlan.feeDoc, getAccountType, false);
    const combined = new Map(parentDeltas);
    for (const [accId, delta] of feeDeltas.entries()) {
        combined.set(accId, (combined.get(accId) || 0) + delta);
    }
    assert.strictEqual(combined.get('acc_gsave'), -81040);
    assert.strictEqual(combined.get('acc_bpi'), 20000);
    assert.strictEqual(combined.get('acc_gcash'), 15000);
    assert.strictEqual(combined.get('acc_maya'), 12000);
    assert.strictEqual(combined.get('acc_seabank'), 14000);
    assert.strictEqual(combined.get('acc_gotyme'), 10000);
    assert.strictEqual(combined.get('acc_cimb'), 10000);

    // GAAP cash-flow classification: parent transfer non-operating; fee leg is operating expense ₱40
    const parentCashFlow = classifyTransactionCashFlow({ ...sixWayParent, ...sixWayPlan.parentPatch });
    assert.strictEqual(parentCashFlow.isOperating, false);
    const feeCashFlow = classifyTransactionCashFlow(sixWayPlan.feeDoc);
    assert.strictEqual(feeCashFlow.isOperating, true);
    assert.strictEqual(feeCashFlow.operatingExpense, 40);

    // (c) Credit Card payment: From -(principal + fee), CC -principal only
    const ccParent = {
        userId: 'u1',
        type: 'transfer',
        amount: 5000,
        category: 'Transfer',
        account: 'GSave',
        accountId: 'acc_gsave',
        toAccount: 'BPI Amore',
        toAccountId: 'acc_bpi_cc',
        date: txDate,
        feeAmount: 25
    };
    const ccPlan = planTransferFeeCreate(ccParent, 'tx_cc_p', 'tx_cc_f', CATEGORIES);
    assert.ok(ccPlan.feeDoc);
    const ccParentDeltas = getTransactionAccountDeltas(ccParent, getAccountType, false);
    const ccFeeDeltas = getTransactionAccountDeltas(ccPlan.feeDoc, getAccountType, false);
    assert.strictEqual((ccParentDeltas.get('acc_gsave') || 0) + (ccFeeDeltas.get('acc_gsave') || 0), -5025);
    assert.strictEqual((ccParentDeltas.get('acc_bpi_cc') || 0) + (ccFeeDeltas.get('acc_bpi_cc') || 0), -5000);

    // Non-transfer or fee 0 -> null plan
    const zeroPlan = planTransferFeeCreate({ ...oneToOneParent, feeAmount: 0 }, 'tx_p2', 'tx_f2', CATEGORIES);
    assert.deepStrictEqual(zeroPlan, { parentPatch: null, feeDoc: null });
    assert.throws(() => planTransferFeeCreate({ ...oneToOneParent, feeAmount: -5 }, 'tx_p3', 'tx_f3', CATEGORIES));
    assert.throws(() => planTransferFeeCreate({ ...oneToOneParent, feeAmount: 10, feeCategory: 'Transfer', feeCategoryId: undefined }, 'tx_p4', 'tx_f4', CATEGORIES));
});

test('4. Update plans: 0-> >0, >0-> >0 (amount/category/date/From swap A->B preserving fee transactionDetails), >0->0, transfer->expense, stale missing sibling', () => {
    const d1 = new Date('2026-11-10T08:00:00Z');
    const d2 = new Date('2026-11-12T08:00:00Z');

    const baseParentNoFee = {
        id: 'tx_p',
        userId: 'u1',
        type: 'transfer',
        amount: 5000,
        category: 'Transfer',
        account: 'GSave',
        accountId: 'acc_gsave',
        toAccount: 'GCash',
        toAccountId: 'acc_gcash',
        date: d1
    };

    // Case A: 0 -> 0 noop
    const planNoop = planTransferFeeUpdate({
        parentTxId: 'tx_p',
        oldTx: baseParentNoFee,
        updates: { amount: 6000 },
        newType: 'transfer',
        mergedParentTx: { ...baseParentNoFee, amount: 6000 },
        existingFeeTx: null,
        newFeeDocId: 'tx_f_new',
        categories: CATEGORIES
    });
    assert.strictEqual(planNoop.action, 'noop');
    assert.strictEqual(planNoop.clearParentFeeFields, false);

    // Case B: 0 -> >0 create_fee
    const planCreate = planTransferFeeUpdate({
        parentTxId: 'tx_p',
        oldTx: baseParentNoFee,
        updates: { feeAmount: 40, feeCategory: 'Transaction Fees', feeCategoryId: 'cat_tx_fees' },
        newType: 'transfer',
        mergedParentTx: { ...baseParentNoFee, feeAmount: 40 },
        existingFeeTx: null,
        newFeeDocId: 'tx_f_new',
        categories: CATEGORIES
    });
    assert.strictEqual(planCreate.action, 'create_fee');
    assert.ok(planCreate.feeDocToCreate);
    assert.strictEqual(planCreate.feeDocToCreate.transferFeeParentId, 'tx_p');
    assert.strictEqual(planCreate.parentFeePatch?.feeTransactionId, 'tx_f_new');
    assert.strictEqual(planCreate.feeToApply?.amount, 40);

    // Case C: >0 -> >0 update_fee (amount 40->50, category change to custom unmatched name, date change, From swap GSave -> BPI Savings, preserving non-empty fee transactionDetails & note)
    const oldParentWithFee = {
        ...baseParentNoFee,
        feeTransactionId: 'tx_f1',
        feeAmount: 40,
        feeCategory: 'Transaction Fees',
        feeCategoryId: 'cat_tx_fees'
    };
    const existingFee = {
        id: 'tx_f1',
        userId: 'u1',
        type: 'expense',
        amount: 40,
        category: 'Transaction Fees',
        categoryId: 'cat_tx_fees',
        account: 'GSave',
        accountId: 'acc_gsave',
        date: d1,
        transactionDetails: 'Custom Fee Details (Keep Me)',
        note: 'Custom Fee Memo',
        transferFeeParentId: 'tx_p',
        transferLegRole: 'fee'
    };
    const updatesC = {
        account: 'BPI Savings',
        accountId: 'acc_bpi',
        date: d2,
        feeAmount: 50,
        feeCategory: 'Custom Wire Fee',
        feeCategoryId: undefined
    };
    const planUpdate = planTransferFeeUpdate({
        parentTxId: 'tx_p',
        oldTx: oldParentWithFee,
        updates: updatesC,
        newType: 'transfer',
        mergedParentTx: { ...oldParentWithFee, ...updatesC },
        existingFeeTx: existingFee,
        newFeeDocId: 'tx_f_unused',
        categories: CATEGORIES
    });
    assert.strictEqual(planUpdate.action, 'update_fee');
    assert.strictEqual(planUpdate.feeDocPatch?.amount, 50);
    assert.strictEqual(planUpdate.feeDocPatch?.accountId, 'acc_bpi');
    assert.strictEqual(planUpdate.feeDocPatch?.date, d2);
    assert.strictEqual(planUpdate.feeDocPatch?.category, 'Custom Wire Fee');
    assert.strictEqual(planUpdate.deleteFeeCategoryIdField, true);
    assert.strictEqual('transactionDetails' in (planUpdate.feeDocPatch || {}), false, 'Non-empty fee transactionDetails must be preserved');
    assert.strictEqual('note' in (planUpdate.feeDocPatch || {}), false, 'Non-empty fee note must be preserved');
    assert.strictEqual(planUpdate.feeToRevert?.accountId, 'acc_gsave');
    assert.strictEqual(planUpdate.feeToRevert?.amount, 40);
    assert.strictEqual(planUpdate.feeToApply?.accountId, 'acc_bpi');
    assert.strictEqual(planUpdate.feeToApply?.amount, 50);

    // Case D1: >0 -> 0 delete_fee
    const planClearZero = planTransferFeeUpdate({
        parentTxId: 'tx_p',
        oldTx: oldParentWithFee,
        updates: { feeAmount: 0 },
        newType: 'transfer',
        mergedParentTx: { ...oldParentWithFee, feeAmount: 0 },
        existingFeeTx: existingFee,
        newFeeDocId: 'tx_f_unused',
        categories: CATEGORIES
    });
    assert.strictEqual(planClearZero.action, 'delete_fee');
    assert.strictEqual(planClearZero.clearParentFeeFields, true);
    assert.strictEqual(planClearZero.feeToRevert?.amount, 40);
    assert.strictEqual(planClearZero.feeToApply, undefined);

    // Case D2: transfer -> expense delete_fee
    const planConvertType = planTransferFeeUpdate({
        parentTxId: 'tx_p',
        oldTx: oldParentWithFee,
        updates: { type: 'expense', category: 'Food & Dining', categoryId: 'cat_food' },
        newType: 'expense',
        mergedParentTx: { ...oldParentWithFee, type: 'expense', category: 'Food & Dining', categoryId: 'cat_food' },
        existingFeeTx: existingFee,
        newFeeDocId: 'tx_f_unused',
        categories: CATEGORIES
    });
    assert.strictEqual(planConvertType.action, 'delete_fee');
    assert.strictEqual(planConvertType.clearParentFeeFields, true);
    assert.strictEqual(planConvertType.feeToRevert?.amount, 40);

    // Case E: stale missing sibling + 0 -> clear_stale_fk with ZERO fee refund
    const planStale = planTransferFeeUpdate({
        parentTxId: 'tx_p',
        oldTx: oldParentWithFee,
        updates: { feeAmount: 0 },
        newType: 'transfer',
        mergedParentTx: { ...oldParentWithFee, feeAmount: 0 },
        existingFeeTx: null,
        newFeeDocId: 'tx_f_unused',
        categories: CATEGORIES
    });
    assert.strictEqual(planStale.action, 'clear_stale_fk');
    assert.strictEqual(planStale.clearParentFeeFields, true);
    assert.strictEqual(planStale.feeToRevert, undefined);
    assert.strictEqual(planStale.feeToApply, undefined);
});

test('5. Symmetric delete plans: from parent OR fee leg deletes both & restores exact balances; missing sibling deletes triggering doc only', () => {
    const parentTx = {
        id: 'tx_p',
        userId: 'u1',
        type: 'transfer',
        amount: 5000,
        category: 'Transfer',
        account: 'GSave',
        accountId: 'acc_gsave',
        toAccount: 'BPI Amore',
        toAccountId: 'acc_bpi_cc',
        date: new Date('2026-11-15T10:00:00Z'),
        feeTransactionId: 'tx_f',
        feeAmount: 25,
        feeCategory: 'Transaction Fees',
        feeCategoryId: 'cat_tx_fees'
    };
    const feeTx = {
        id: 'tx_f',
        userId: 'u1',
        type: 'expense',
        amount: 25,
        category: 'Transaction Fees',
        categoryId: 'cat_tx_fees',
        account: 'GSave',
        accountId: 'acc_gsave',
        date: new Date('2026-11-15T10:00:00Z'),
        transferFeeParentId: 'tx_p',
        transferLegRole: 'fee'
    };

    // Delete from parent
    const fromParent = planTransferFeeDelete({
        triggeringTxId: 'tx_p',
        triggeringTx: parentTx,
        siblingTxId: 'tx_f',
        siblingTx: feeTx,
        getAccountType
    });
    assert.deepStrictEqual(fromParent.deleteTransactionIds.sort(), ['tx_f', 'tx_p']);
    assert.strictEqual(fromParent.accountDeltas.get('acc_gsave'), 5025);
    assert.strictEqual(fromParent.accountDeltas.get('acc_bpi_cc'), 5000);

    // Delete from fee leg
    const fromFee = planTransferFeeDelete({
        triggeringTxId: 'tx_f',
        triggeringTx: feeTx,
        siblingTxId: 'tx_p',
        siblingTx: parentTx,
        getAccountType
    });
    assert.deepStrictEqual(fromFee.deleteTransactionIds.sort(), ['tx_f', 'tx_p']);
    assert.strictEqual(fromFee.accountDeltas.get('acc_gsave'), 5025);
    assert.strictEqual(fromFee.accountDeltas.get('acc_bpi_cc'), 5000);

    // Orphan parent (missing fee sibling): zero double-refund
    const orphanParentDel = planTransferFeeDelete({
        triggeringTxId: 'tx_p',
        triggeringTx: parentTx,
        siblingTxId: 'tx_f',
        siblingTx: null,
        getAccountType
    });
    assert.deepStrictEqual(orphanParentDel.deleteTransactionIds, ['tx_p']);
    assert.strictEqual(orphanParentDel.accountDeltas.get('acc_gsave'), 5000);
    assert.strictEqual(orphanParentDel.accountDeltas.get('acc_bpi_cc'), 5000);

    // Orphan fee (missing parent sibling): zero double-refund
    const orphanFeeDel = planTransferFeeDelete({
        triggeringTxId: 'tx_f',
        triggeringTx: feeTx,
        siblingTxId: 'tx_p',
        siblingTx: null,
        getAccountType
    });
    assert.deepStrictEqual(orphanFeeDel.deleteTransactionIds, ['tx_f']);
    assert.strictEqual(orphanFeeDel.accountDeltas.get('acc_gsave'), 25);
    assert.strictEqual(orphanFeeDel.accountDeltas.has('acc_bpi_cc'), false);
});

test('6. assertSafeTransferFeeTransactionUpdate: permits transactionDetails & note; rejects all structural and FK mutations', () => {
    const feeTx = {
        id: 'tx_f',
        userId: 'u1',
        type: 'expense',
        amount: 40,
        category: 'Transaction Fees',
        categoryId: 'cat_tx_fees',
        account: 'GSave',
        accountId: 'acc_gsave',
        date: new Date(2026, 10, 15, 10, 0, 0),
        merchant: '',
        transferFeeParentId: 'tx_p',
        transferLegRole: 'fee'
    };

    // Non-fee-leg -> no-op
    assert.doesNotThrow(() =>
        assertSafeTransferFeeTransactionUpdate(
            { ...feeTx, transferFeeParentId: undefined, transferLegRole: undefined, category: 'Food & Dining' },
            { amount: 999, type: 'income' }
        )
    );

    // Permitted Details & Notes edit (including same calendar date)
    assert.doesNotThrow(() =>
        assertSafeTransferFeeTransactionUpdate(feeTx, {
            transactionDetails: 'Updated transfer fee detail',
            note: 'Updated memo',
            date: new Date(2026, 10, 15, 22, 30, 0)
        })
    );

    // Rejected structural mutations
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { type: 'transfer' }));
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { amount: 45 }));
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { accountId: 'acc_bpi' }));
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { category: 'Bank Charges' }));
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { categoryId: 'cat_bank_fees' }));
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { merchant: 'BPI' }));
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { date: new Date(2026, 10, 16, 10, 0, 0) }));
    assert.throws(() =>
        assertSafeTransferFeeTransactionUpdate(feeTx, {
            categorySplits: [{ id: 's1', category: 'Transaction Fees', amount: 40 }]
        })
    );

    // Rejected FK mutations
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { transferFeeParentId: 'tx_other' }));
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { transferLegRole: undefined }));
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { feeTransactionId: 'tx_x' }));
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { feeAmount: 40 }));
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { feeCategory: 'Transaction Fees' }));
    assert.throws(() => assertSafeTransferFeeTransactionUpdate(feeTx, { feeCategoryId: 'cat_tx_fees' }));
});

test('7. M1 Legacy Fixtures (L1–L5) across Read, Edit, Delete, and Duplicate + Orphan degradation', () => {
    const baseDate = new Date('2026-11-15T10:00:00Z');
    const validationCtx = {
        userId: 'u1',
        accounts: ACCOUNTS,
        categories: CATEGORIES,
        contacts: CONTACTS,
        debtRecords: DEBT_RECORDS,
        isEditMode: true
    };

    // L1: legacy_1to1_transfer (all 6 fee fields absent)
    const l1 = {
        id: 'tx_l1',
        userId: 'u1',
        type: 'transfer',
        amount: 3000,
        category: 'Transfer',
        account: 'GSave',
        accountId: 'acc_gsave',
        toAccount: 'GCash',
        toAccountId: 'acc_gcash',
        date: baseDate
    };
    assert.strictEqual(classifyTransferFeeState(l1, { toAccountType: 'wallet' }), 'legacy_1to1_transfer');
    const l1Soa = projectSoaLedgerRow(l1, 0, CATEGORIES);
    assert.strictEqual(l1Soa.badges.transferFeeBadgeLabel, undefined);
    const [l1Row] = hydrateTransactionDraftRows({ transactionToEdit: l1, accounts: ACCOUNTS, categories: CATEGORIES });
    assert.strictEqual(l1Row.feeAmount, '');
    assert.strictEqual(l1Row.isFeeExpanded, false);
    // Adding fee upgrades L1 -> L5
    const l1Upgraded = validateDraftRow({ ...l1Row, feeAmount: '15', isFeeExpanded: true }, { ...validationCtx, originalTransaction: l1 });
    assert.strictEqual(l1Upgraded.isValid, true);
    assert.strictEqual(l1Upgraded.sanitizedData?.feeAmount, 15);
    assert.strictEqual(l1Upgraded.sanitizedData?.feeCategory, 'Transaction Fees');
    const l1Dup = sanitizeDuplicateTransactionDraft(l1, baseDate);
    assert.strictEqual('feeAmount' in l1Dup, false);
    assert.strictEqual('feeTransactionId' in l1Dup, false);

    // L2: legacy_1ton_split_transfer (all 6 fee fields absent)
    const l2 = {
        id: 'tx_l2',
        userId: 'u1',
        type: 'transfer',
        amount: 81000,
        category: 'Transfer',
        account: 'GSave',
        accountId: 'acc_gsave',
        date: baseDate,
        categorySplits: [
            { id: 's1', category: 'Transfer', amount: 50000, toAccountId: 'acc_bpi', toAccount: 'BPI Savings' },
            { id: 's2', category: 'Transfer', amount: 31000, toAccountId: 'acc_gcash', toAccount: 'GCash' }
        ]
    };
    assert.strictEqual(classifyTransferFeeState(l2), 'legacy_1ton_split_transfer');
    const [l2Row] = hydrateTransactionDraftRows({ transactionToEdit: l2, accounts: ACCOUNTS, categories: CATEGORIES });
    assert.strictEqual(l2Row.isSplitExpanded, true);
    assert.strictEqual(l2Row.feeAmount, '');
    assert.strictEqual(l2Row.isFeeExpanded, false);
    // Adding fee on split validates splits sum vs principal (81000), not gross (81040)
    const l2Upgraded = validateDraftRow({ ...l2Row, feeAmount: '40', isFeeExpanded: true }, { ...validationCtx, originalTransaction: l2 });
    assert.strictEqual(l2Upgraded.isValid, true);
    assert.strictEqual(l2Upgraded.sanitizedData?.amount, 81000);
    assert.strictEqual(l2Upgraded.sanitizedData?.feeAmount, 40);
    const l2Dup = sanitizeDuplicateTransactionDraft(l2, baseDate);
    assert.strictEqual(l2Dup.categorySplits?.length, 2);
    assert.strictEqual('feeAmount' in l2Dup, false);

    // L3: legacy_cc_payment_transfer (all 6 fee fields absent)
    const l3 = {
        id: 'tx_l3',
        userId: 'u1',
        type: 'transfer',
        amount: 5000,
        category: 'Transfer',
        account: 'GSave',
        accountId: 'acc_gsave',
        toAccount: 'BPI Amore',
        toAccountId: 'acc_bpi_cc',
        date: baseDate
    };
    assert.strictEqual(classifyTransferFeeState(l3, { toAccountType: 'credit' }), 'legacy_cc_payment_transfer');
    const l3Del = planTransferFeeDelete({ triggeringTxId: 'tx_l3', triggeringTx: l3, getAccountType });
    assert.strictEqual(l3Del.accountDeltas.get('acc_gsave'), 5000);
    assert.strictEqual(l3Del.accountDeltas.get('acc_bpi_cc'), 5000);

    // L4: transfer_without_fee (modern transfer, fee 0 omitted in storage, edit emits feeAmount: 0)
    const l4DraftRow = createEmptyDraftRow('2026-11-15', 'acc_gsave', 'GSave');
    assert.strictEqual(isDraftRowUntouched(l4DraftRow), true);
    const l4TransferRow = transitionDraftRowType(l4DraftRow, 'transfer', { accounts: ACCOUNTS, categories: CATEGORIES });
    assert.strictEqual(l4TransferRow.feeCategory, 'Transaction Fees');
    assert.strictEqual(l4TransferRow.feeCategoryId, 'cat_tx_fees');
    const l4CreateRes = validateDraftRow(
        { ...l4TransferRow, amount: '2000', toAccountId: 'acc_gcash', toAccount: 'GCash' },
        { ...validationCtx, isEditMode: false }
    );
    assert.strictEqual(l4CreateRes.isValid, true);
    assert.strictEqual('feeAmount' in (l4CreateRes.sanitizedData || {}), false);

    // Leaving transfer clears fee fields
    const leftTransferRow = transitionDraftRowType(
        { ...l4TransferRow, feeAmount: '40', isFeeExpanded: true },
        'expense',
        { accounts: ACCOUNTS, categories: CATEGORIES }
    );
    assert.strictEqual(leftTransferRow.feeAmount, '');
    assert.strictEqual(leftTransferRow.isFeeExpanded, false);

    // L5: transfer_with_linked_fee (Parent <-> Fee linked pair)
    const l5Parent = {
        id: 'tx_l5_p',
        userId: 'u1',
        type: 'transfer',
        amount: 81000,
        category: 'Transfer',
        account: 'GSave',
        accountId: 'acc_gsave',
        toAccount: 'GCash',
        toAccountId: 'acc_gcash',
        date: baseDate,
        feeTransactionId: 'tx_l5_f',
        feeAmount: 40,
        feeCategory: 'Transaction Fees',
        feeCategoryId: 'cat_tx_fees'
    };
    const l5Fee = {
        id: 'tx_l5_f',
        userId: 'u1',
        type: 'expense',
        amount: 40,
        category: 'Transaction Fees',
        categoryId: 'cat_tx_fees',
        account: 'GSave',
        accountId: 'acc_gsave',
        date: baseDate,
        transactionDetails: 'Transfer Fee (GSave → GCash)',
        transferFeeParentId: 'tx_l5_p',
        transferLegRole: 'fee'
    };
    assert.strictEqual(classifyTransferFeeState(l5Parent), 'transfer_with_linked_fee');
    assert.strictEqual(classifyTransferFeeState(l5Fee), 'transfer_fee_leg');
    assert.strictEqual(isTransferFeeLeg(l5Fee), true);
    assert.strictEqual(isTransferFeeLeg(l5Parent), false);

    // SOA Projection for L5 Fee leg
    const l5FeeSoa = projectSoaLedgerRow(l5Fee, 0, CATEGORIES);
    assert.strictEqual(l5FeeSoa.name, 'Transfer Fee');
    assert.strictEqual(l5FeeSoa.badges.transferFeeBadgeLabel, 'Transfer Fee');
    assert.strictEqual(l5FeeSoa.transactionDetails, 'Transfer Fee (GSave → GCash)');

    // Edit Parent hydrates from linkedFeeTransaction -> isFeeExpanded: true
    const [l5ParentRow] = hydrateTransactionDraftRows({
        transactionToEdit: l5Parent,
        linkedFeeTransaction: l5Fee,
        accounts: ACCOUNTS,
        categories: CATEGORIES
    });
    assert.strictEqual(l5ParentRow.feeAmount, '40');
    assert.strictEqual(l5ParentRow.feeCategory, 'Transaction Fees');
    assert.strictEqual(l5ParentRow.isFeeExpanded, true);

    // Clearing fee in Edit Mode emits { feeAmount: 0, feeCategory: undefined, feeCategoryId: undefined }
    const l5ClearedRes = validateDraftRow(
        { ...l5ParentRow, feeAmount: '' },
        { ...validationCtx, originalTransaction: l5Parent }
    );
    assert.strictEqual(l5ClearedRes.isValid, true);
    assert.strictEqual(l5ClearedRes.sanitizedData?.feeAmount, 0);
    assert.strictEqual(l5ClearedRes.sanitizedData?.feeCategory, undefined);
    assert.strictEqual(l5ClearedRes.sanitizedData?.feeCategoryId, undefined);

    // Duplicate L5 Parent: strips feeTransactionId, keeps feeAmount/feeCategory/feeCategoryId -> hydrates expanded
    const l5ParentDup = sanitizeDuplicateTransactionDraft(l5Parent, baseDate);
    assert.strictEqual('feeTransactionId' in l5ParentDup, false);
    assert.strictEqual(l5ParentDup.feeAmount, 40);
    assert.strictEqual(l5ParentDup.feeCategory, 'Transaction Fees');
    const [l5ParentDupRow] = hydrateTransactionDraftRows({
        initialDraft: l5ParentDup,
        accounts: ACCOUNTS,
        categories: CATEGORIES
    });
    assert.strictEqual(l5ParentDupRow.feeAmount, '40');
    assert.strictEqual(l5ParentDupRow.isFeeExpanded, true);

    // Duplicate L5 Fee leg: strips all fee/FK fields -> standalone expense
    const l5FeeDup = sanitizeDuplicateTransactionDraft(l5Fee, baseDate);
    assert.strictEqual(l5FeeDup.type, 'expense');
    assert.strictEqual(l5FeeDup.category, 'Transaction Fees');
    assert.strictEqual('transferFeeParentId' in l5FeeDup, false);
    assert.strictEqual('transferLegRole' in l5FeeDup, false);
    assert.strictEqual('feeAmount' in l5FeeDup, false);
    assert.strictEqual(isTransferFeeLeg(l5FeeDup), false);

    // Orphan Parent degradation: missing linkedFeeTransaction hydrates blank so save runs clear_stale_fk
    const [orphanParentRow] = hydrateTransactionDraftRows({
        transactionToEdit: l5Parent,
        linkedFeeTransaction: null,
        accounts: ACCOUNTS,
        categories: CATEGORIES
    });
    assert.strictEqual(orphanParentRow.feeAmount, '');
    assert.strictEqual(orphanParentRow.isFeeExpanded, false);
});

test('8. Level-4 Round-Trip (P1-1): hydrateTransactionDraftRows -> validateDraftRow -> assertSafeTransferFeeTransactionUpdate across category create, category rename, and deleted account', () => {
    const exactCreatedInstant = new Date('2026-04-12T14:37:19.250Z');

    // Scenario A: First-time user fee saved with { category: 'Transaction Fees' } (no categoryId),
    // then user later creates a 'Transaction Fees' category doc (`cat_tx_fees`), then edits note/details.
    const feeNoCatId = {
        id: 'tx_fee_a',
        userId: 'u1',
        type: 'expense',
        amount: 40,
        category: DEFAULT_TRANSFER_FEE_CATEGORY,
        account: 'GSave',
        accountId: 'acc_gsave',
        merchant: 'Transfer Fee',
        transactionDetails: 'Transfer Fee (GSave → 6 accounts)',
        note: 'Initial fee note',
        date: exactCreatedInstant,
        transferFeeParentId: 'tx_parent_a',
        transferLegRole: 'fee'
    };
    const categoriesWithNewTxFees = [
        ...CATEGORIES,
        { id: 'cat_tx_fees', userId: 'u1', name: 'Transaction Fees', type: 'expense' }
    ];
    const [rowA] = hydrateTransactionDraftRows({
        transactionToEdit: feeNoCatId,
        accounts: ACCOUNTS,
        categories: categoriesWithNewTxFees
    });
    const resA = validateDraftRow(
        {
            ...rowA,
            transactionDetails: 'Updated fee details A',
            note: 'Updated fee note A'
        },
        {
            userId: 'u1',
            isEditMode: true,
            originalTransaction: feeNoCatId,
            accounts: ACCOUNTS,
            categories: categoriesWithNewTxFees,
            contacts: [],
            debtRecords: []
        }
    );
    assert.strictEqual(resA.isValid, true);
    assert.deepStrictEqual(resA.errors, {});
    assert.strictEqual(resA.sanitizedData?.category, DEFAULT_TRANSFER_FEE_CATEGORY);
    assert.strictEqual('categoryId' in (resA.sanitizedData || {}), false);
    assert.strictEqual(resA.sanitizedData?.date.getTime(), exactCreatedInstant.getTime());
    assert.strictEqual(resA.sanitizedData?.transactionDetails, 'Updated fee details A');
    assert.strictEqual(resA.sanitizedData?.note, 'Updated fee note A');
    assert.strictEqual(resA.sanitizedData?.transferFeeParentId, 'tx_parent_a');
    assert.strictEqual(resA.sanitizedData?.transferLegRole, 'fee');
    assert.doesNotThrow(() => assertSafeTransferFeeTransactionUpdate(feeNoCatId, resA.sanitizedData));

    // Scenario B: Fee saved with { category: 'Bank Charges', categoryId: 'cat_bank_fees' },
    // then user renames 'Bank Charges' -> 'Bank & Wire Fees', then edits note/details.
    const feeRenamedCat = {
        id: 'tx_fee_b',
        userId: 'u1',
        type: 'expense',
        amount: 25,
        category: 'Bank Charges',
        categoryId: 'cat_bank_fees',
        account: 'BPI Savings',
        accountId: 'acc_bpi',
        merchant: 'Transfer Fee',
        transactionDetails: 'Transfer Fee (BPI Savings → GCash)',
        note: '',
        date: { toDate: () => exactCreatedInstant },
        transferFeeParentId: 'tx_parent_b',
        transferLegRole: 'fee'
    };
    const categoriesRenamed = [
        { id: 'cat_bank_fees', userId: 'u1', name: 'Bank & Wire Fees', type: 'expense' }
    ];
    const [rowB] = hydrateTransactionDraftRows({
        transactionToEdit: feeRenamedCat,
        accounts: ACCOUNTS,
        categories: categoriesRenamed
    });
    const resB = validateDraftRow(
        {
            ...rowB,
            transactionDetails: 'Wire fee details',
            note: 'Updated note B'
        },
        {
            userId: 'u1',
            isEditMode: true,
            originalTransaction: feeRenamedCat,
            accounts: ACCOUNTS,
            categories: categoriesRenamed,
            contacts: [],
            debtRecords: []
        }
    );
    assert.strictEqual(resB.isValid, true);
    assert.strictEqual(resB.sanitizedData?.category, 'Bank Charges');
    assert.strictEqual(resB.sanitizedData?.categoryId, 'cat_bank_fees');
    assert.strictEqual(resB.sanitizedData?.date.getTime(), exactCreatedInstant.getTime());
    assert.strictEqual(resB.sanitizedData?.transactionDetails, 'Wire fee details');
    assert.strictEqual(resB.sanitizedData?.note, 'Updated note B');
    assert.doesNotThrow(() => assertSafeTransferFeeTransactionUpdate(feeRenamedCat, resB.sanitizedData));

    // Scenario C: Source account was later deleted from `accounts`, and draft row carries mutated structural fields;
    // validateDraftRow still succeeds and preserves original structural + FK fields + date verbatim.
    const feeDeletedAcc = {
        id: 'tx_fee_c',
        userId: 'u1',
        type: 'expense',
        amount: 15,
        category: 'Bank Fees',
        categoryId: 'cat_fee',
        account: 'Closed Legacy Bank',
        accountId: 'acc_deleted_bank',
        merchant: 'Transfer Fee',
        transactionDetails: 'Transfer Fee (Closed Legacy Bank → GCash)',
        note: 'Old note',
        date: exactCreatedInstant,
        transferFeeParentId: 'tx_parent_c',
        transferLegRole: 'fee'
    };
    const [rowC] = hydrateTransactionDraftRows({
        transactionToEdit: feeDeletedAcc,
        accounts: ACCOUNTS,
        categories: CATEGORIES
    });
    const resC = validateDraftRow(
        {
            ...rowC,
            amount: '999',
            category: 'Groceries',
            categoryId: 'cat_food',
            account: 'GCash',
            accountId: 'acc_gcash',
            date: '2026-05-01',
            transactionDetails: 'Adjusted fee memo',
            note: 'Account archived note'
        },
        {
            userId: 'u1',
            isEditMode: true,
            originalTransaction: feeDeletedAcc,
            accounts: ACCOUNTS,
            categories: CATEGORIES,
            contacts: [],
            debtRecords: []
        }
    );
    assert.strictEqual(resC.isValid, true);
    assert.deepStrictEqual(resC.errors, {});
    assert.strictEqual(resC.sanitizedData?.amount, 15);
    assert.strictEqual(resC.sanitizedData?.category, 'Bank Fees');
    assert.strictEqual(resC.sanitizedData?.categoryId, 'cat_fee');
    assert.strictEqual(resC.sanitizedData?.account, 'Closed Legacy Bank');
    assert.strictEqual(resC.sanitizedData?.accountId, 'acc_deleted_bank');
    assert.strictEqual(resC.sanitizedData?.date.getTime(), exactCreatedInstant.getTime());
    assert.strictEqual(resC.sanitizedData?.transactionDetails, 'Adjusted fee memo');
    assert.strictEqual(resC.sanitizedData?.note, 'Account archived note');
    assert.doesNotThrow(() => assertSafeTransferFeeTransactionUpdate(feeDeletedAcc, resC.sanitizedData));
});

test('9. Source contract assertions (P2-1 & Nits 1-3): SheetLedger paired deletion warnings and AddTransactionModal fee safeguards', () => {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const sheetLedgerSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/components/SheetLedger.tsx'),
        'utf8'
    );
    assert.match(sheetLedgerSrc, /import\s*\{\s*isTransferFeeLeg\s*\}\s*from\s*['"]\.\.\/utils\/transferFeeLedger['"]/);
    assert.match(sheetLedgerSrc, /isTransferFeeLeg\(tx\)/);
    assert.match(sheetLedgerSrc, /tx\.type\s*===\s*['"]transfer['"]\s*&&\s*Boolean\(tx\.feeTransactionId\)/);
    assert.match(sheetLedgerSrc, /paired parent Fund Transfer/i);
    assert.match(sheetLedgerSrc, /edit the parent transfer/i);
    assert.match(sheetLedgerSrc, /linked Transfer Fee/i);

    const modalSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/components/AddTransactionModal.tsx'),
        'utf8'
    );
    // Nit 1: empty fallback option uses id: '' and never leaks label string into feeCategoryId
    assert.match(modalSrc, /return\s*\[\{\s*id:\s*['"]['"]\s*,\s*label:\s*DEFAULT_TRANSFER_FEE_CATEGORY\s*\}\]/);
    // Nit 2: destAccType inspects split destinations for credit card accounts
    assert.match(modalSrc, /\(row\.splits\s*\|\|\s*\[\]\)\.some\(/);
    // Nit 3: handleCreateCategory pre-blocks RESERVED_NON_OPERATING_CATEGORIES when errorKey === 'feeCategory'
    assert.match(modalSrc, /errorKey\s*===\s*['"]feeCategory['"]/);
    assert.match(modalSrc, /RESERVED_NON_OPERATING_CATEGORIES\.some\(/);
});
