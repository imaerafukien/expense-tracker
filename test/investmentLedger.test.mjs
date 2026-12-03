/**
 * @purpose TDD unit & invariant tests for the AGE-47 deep investment ledger seam,
 *          covering all 6 Migration Tier M1 Named Legacy States (L1–L6) across Read/Edit/Delete/Duplicate,
 *          bidirectional create/edit/delete conservation, 8-decimal satoshi precision, stale-tab defenses,
 *          Home SOA projection, structural edit locks, duplicate FK sanitization, holding delete guards,
 *          and extended buildAccountSelectOptions hierarchy keys.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    roundCurrency2,
    roundQuantity8,
    formatQuantity8,
    computeImpliedUnitPrice,
    classifyInvestmentLogLinkage,
    isInvestmentLinkedTransaction,
    isLegacyHomeInvestmentTransaction,
    isInvestmentProtectedTransaction,
    formatInvestmentTransactionDetails,
    validateInvestmentLogInput,
    planInvestmentLogCreate,
    planInvestmentLogEdit,
    planInvestmentLogDelete,
    planInvestmentHoldingDeleteGuard,
    assertSafeInvestmentTransactionUpdate,
    findLatestValueAffectingLogId,
    projectInvestmentHistory,
    formatInvestmentLogNetPreview,
    summarizeInvestmentHistory,
    buildInvestmentDeleteConfirmation
} from '../src/utils/investmentLedger.ts';
import { projectSoaLedgerRow } from '../src/utils/ledgerProjection.ts';
import {
    sanitizeDuplicateTransactionDraft,
    validateDraftRow
} from '../src/utils/validators.ts';
import { buildAccountSelectOptions } from '../src/utils/accountHierarchy.ts';

const BASE_ACCOUNTS = [
    { id: 'acc_bpi_grp', userId: 'u1', name: 'BPI', type: 'bank', balance: 0 },
    { id: 'acc_bpi', userId: 'u1', name: 'BPI Personal', type: 'bank', balance: 100000, parentAccountId: 'acc_bpi_grp' },
    { id: 'acc_bpi_cc', userId: 'u1', name: 'BPI Amore', type: 'credit', balance: 5000, parentAccountId: 'acc_bpi_grp' },
    { id: 'acc_gcash', userId: 'u1', name: 'GCash', type: 'wallet', balance: 25000 }
];

const BASE_CATEGORIES = [
    { id: 'cat_tx_fees', userId: 'u1', name: 'Transaction Fees', type: 'expense' },
    { id: 'cat_bank_fees', userId: 'u1', name: 'Bank Charges', type: 'expense' },
    { id: 'cat_food', userId: 'u1', name: 'Food & Dining', type: 'expense' }
];

test('T1. Named Legacy State L1 (holding_only): Read, Edit (unlinked & upgrade to linked), and Delete', () => {
    const holding = {
        id: 'h_mp2',
        userId: 'u1',
        name: 'Pag-IBIG MP2',
        categoryId: 'cat_inv_1',
        categoryName: 'Savings',
        institution: 'Pag-IBIG Fund',
        totalInvested: 15000,
        currentValue: 18000
    };

    const oldLog = {
        id: 'l_only_1',
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: 5000,
        sourceAccountId: undefined,
        transactionId: undefined,
        date: new Date('2026-10-01T10:00:00Z'),
        createdAt: new Date('2026-10-01T10:00:00Z')
    };

    // Read
    const history = projectInvestmentHistory([oldLog], [holding]);
    assert.strictEqual(history.length, 1);
    assert.strictEqual(history[0].linkageState, 'holding_only');
    assert.strictEqual(history[0].syncBadgeLabel, 'Holding Only');
    assert.strictEqual(history[0].capabilities.canEdit, true);
    assert.strictEqual(history[0].capabilities.canEditAccountLink, true);
    assert.strictEqual(history[0].capabilities.deleteReversesAccount, false);
    assert.strictEqual(history[0].legacyNotice, undefined);

    // Edit still unlinked -> amount 5000 -> 6500
    const editUnlinkedVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: 6500,
        date: '2026-10-01',
        note: 'Topped up'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES, currentHolding: holding, previousLog: oldLog });
    assert.strictEqual(editUnlinkedVal.isValid, true);

    const editUnlinkedPlan = planInvestmentLogEdit(oldLog, editUnlinkedVal.sanitizedData, holding);
    assert.strictEqual(editUnlinkedPlan.previousLinkageState, 'holding_only');
    assert.strictEqual(editUnlinkedPlan.nextLinkageState, 'holding_only');
    assert.strictEqual(editUnlinkedPlan.holdingUpdate.totalInvested, 16500);
    assert.strictEqual(editUnlinkedPlan.holdingUpdate.currentValue, 19500);
    assert.deepStrictEqual(editUnlinkedPlan.accountDeltas, []);
    assert.deepStrictEqual(editUnlinkedPlan.txMutations, []);

    // Edit upgrading holding_only -> bidirectionally_linked with fee 50
    const editUpgradeVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: 6500,
        fee: 50,
        sourceAccountId: 'acc_bpi',
        date: '2026-10-01'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES, currentHolding: holding, previousLog: oldLog });
    assert.strictEqual(editUpgradeVal.isValid, true);

    const upgradePlan = planInvestmentLogEdit(oldLog, editUpgradeVal.sanitizedData, holding, {
        newAccountType: 'bank',
        nextPrincipalTxId: 'tx_p_up',
        nextFeeTxId: 'tx_f_up'
    });
    assert.strictEqual(upgradePlan.nextLinkageState, 'bidirectionally_linked');
    assert.deepStrictEqual(upgradePlan.accountDeltas, [{ accountId: 'acc_bpi', accountName: 'BPI Personal', delta: -6550 }]);
    assert.strictEqual(upgradePlan.txMutations.length, 2);
    assert.strictEqual(upgradePlan.txMutations[0].action, 'create');
    assert.strictEqual(upgradePlan.txMutations[0].txId, 'tx_p_up');
    assert.strictEqual(upgradePlan.txMutations[0].payload.investmentLogId, 'l_only_1');
    assert.strictEqual(upgradePlan.txMutations[1].action, 'create');
    assert.strictEqual(upgradePlan.txMutations[1].txId, 'tx_f_up');
    assert.strictEqual(upgradePlan.logUpdates.transactionId, 'tx_p_up');
    assert.strictEqual(upgradePlan.logUpdates.feeTransactionId, 'tx_f_up');

    // Delete holding_only
    const delPlan = planInvestmentLogDelete(oldLog, holding);
    assert.strictEqual(delPlan.linkageState, 'holding_only');
    assert.strictEqual(delPlan.holdingUpdate.hasChanges, true);
    assert.strictEqual(delPlan.holdingUpdate.totalInvested, 10000);
    assert.strictEqual(delPlan.holdingUpdate.currentValue, 13000);
    assert.strictEqual(delPlan.accountDelta, undefined);
    assert.deepStrictEqual(delPlan.deleteTransactionIds, []);
});

test('T2. Named Legacy State L2 (legacy_linked): Read capabilities & guarded Edit (never touches Account or Home tx)', () => {
    const holding = {
        id: 'h_mp2',
        userId: 'u1',
        name: 'Pag-IBIG MP2',
        categoryId: 'cat_inv_1',
        categoryName: 'Savings',
        institution: 'Pag-IBIG Fund',
        totalInvested: 20000,
        currentValue: 22000
    };

    const legacyLog = {
        id: 'l_leg',
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: 10000,
        fee: 50,
        feeCategory: 'Transaction Fees',
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        transactionId: undefined,
        date: new Date('2026-09-15T10:00:00Z'),
        createdAt: new Date('2026-09-15T10:00:00Z')
    };

    assert.strictEqual(classifyInvestmentLogLinkage(legacyLog), 'legacy_linked');

    // Read
    const history = projectInvestmentHistory([legacyLog], [holding]);
    assert.strictEqual(history[0].linkageState, 'legacy_linked');
    assert.strictEqual(history[0].syncBadgeLabel, 'Legacy Sync');
    assert.strictEqual(history[0].capabilities.canEdit, true);
    assert.strictEqual(history[0].capabilities.canEditAccountLink, false);
    assert.strictEqual(history[0].capabilities.canEditType, false);
    assert.strictEqual(history[0].capabilities.canEditFee, false);
    assert.strictEqual(history[0].capabilities.deleteReversesAccount, false);
    assert.strictEqual(history[0].legacyNotice?.code, 'LEGACY_LINKED_LOG');

    // Allowed edit: amount 10000 -> 12000 keeping account/type/fee identical
    const validEdit = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: 12000,
        fee: 50,
        sourceAccountId: 'acc_bpi',
        date: '2026-09-15',
        note: 'Corrected amount'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES, currentHolding: holding, previousLog: legacyLog });
    assert.strictEqual(validEdit.isValid, true);

    const editPlan = planInvestmentLogEdit(legacyLog, validEdit.sanitizedData, holding);
    assert.strictEqual(editPlan.previousLinkageState, 'legacy_linked');
    assert.strictEqual(editPlan.nextLinkageState, 'legacy_linked');
    assert.strictEqual(editPlan.holdingUpdate.totalInvested, 22000);
    assert.strictEqual(editPlan.holdingUpdate.currentValue, 24000);
    assert.deepStrictEqual(editPlan.accountDeltas, []);
    assert.deepStrictEqual(editPlan.txMutations, []);
    assert.strictEqual(editPlan.legacyNotice?.code, 'LEGACY_LINKED_EDIT');

    // Blocked edits: account change, type change, fee change
    const swapAccVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: 10000,
        fee: 50,
        sourceAccountId: 'acc_gcash',
        date: '2026-09-15'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES });
    assert.throws(
        () => planInvestmentLogEdit(legacyLog, swapAccVal.sanitizedData, holding),
        /pre-upgrade legacy investment event/i
    );

    const changeTypeVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'withdrawal',
        amount: 10000,
        fee: 50,
        sourceAccountId: 'acc_bpi',
        date: '2026-09-15'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES });
    assert.throws(
        () => planInvestmentLogEdit(legacyLog, changeTypeVal.sanitizedData, holding),
        /event type on a pre-upgrade legacy/i
    );

    const changeFeeVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: 10000,
        fee: 100,
        sourceAccountId: 'acc_bpi',
        date: '2026-09-15'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES });
    assert.throws(
        () => planInvestmentLogEdit(legacyLog, changeFeeVal.sanitizedData, holding),
        /transaction fee on a pre-upgrade legacy/i
    );
});

test('T3. Named Legacy State L2 (legacy_linked): Delete reverses Holding + Log ONLY (zero Account or Home tx writes)', () => {
    const holding = {
        totalInvested: 20000,
        currentValue: 22000
    };
    const legacyLog = {
        id: 'l_leg',
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: 10000,
        fee: 50,
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        transactionId: undefined,
        date: new Date('2026-09-15T10:00:00Z')
    };

    const delPlan = planInvestmentLogDelete(legacyLog, holding, { accountType: 'bank' });
    assert.strictEqual(delPlan.linkageState, 'legacy_linked');
    assert.strictEqual(delPlan.holdingUpdate.hasChanges, true);
    assert.strictEqual(delPlan.holdingUpdate.totalInvested, 10000);
    assert.strictEqual(delPlan.holdingUpdate.currentValue, 12000);
    assert.strictEqual(delPlan.accountDelta, undefined);
    assert.deepStrictEqual(delPlan.deleteTransactionIds, []);
    assert.strictEqual(delPlan.legacyNotice?.code, 'LEGACY_LINKED_DELETE');
});

test('T4. Named Legacy State L4 (legacy_home_investment_tx): Read projection, Edit structural lock, and Duplicate sanitization', () => {
    const legacyTx = {
        id: 'tx_leg',
        userId: 'u1',
        type: 'expense',
        amount: 9050,
        category: 'Investments',
        account: 'BPI Personal',
        accountId: 'acc_bpi',
        note: 'Investment contribution to Bitcoin',
        date: new Date('2026-10-10T10:00:00Z')
    };

    assert.strictEqual(isInvestmentLinkedTransaction(legacyTx), false);
    assert.strictEqual(isLegacyHomeInvestmentTransaction(legacyTx), true);
    assert.strictEqual(isInvestmentProtectedTransaction(legacyTx), true);

    const row = projectSoaLedgerRow(legacyTx, 0, BASE_CATEGORIES);
    assert.strictEqual(row.name, 'Investments');
    assert.strictEqual(row.transactionDetails, '—');
    assert.strictEqual(row.badges.investmentBadgeLabel, 'Investment');

    // Structural mutations rejected
    assert.throws(
        () => assertSafeInvestmentTransactionUpdate(legacyTx, { amount: 9100 }),
        /amount/i
    );
    assert.throws(
        () => assertSafeInvestmentTransactionUpdate(legacyTx, { accountId: 'acc_gcash' }),
        /account/i
    );
    assert.throws(
        () => assertSafeInvestmentTransactionUpdate(legacyTx, { category: 'Food & Dining' }),
        /category/i
    );
    assert.throws(
        () => assertSafeInvestmentTransactionUpdate(legacyTx, { categoryId: 'cat_food' }),
        /category/i
    );
    assert.throws(
        () => assertSafeInvestmentTransactionUpdate(legacyTx, { merchant: 'Tampered Merchant' }),
        /merchant/i
    );
    assert.throws(
        () => assertSafeInvestmentTransactionUpdate(legacyTx, { type: 'income' }),
        /type/i
    );
    assert.throws(
        () => assertSafeInvestmentTransactionUpdate(legacyTx, { date: new Date('2026-10-11T10:00:00Z') }),
        /date/i
    );

    // Safe metadata updates permitted
    assert.doesNotThrow(() =>
        assertSafeInvestmentTransactionUpdate(legacyTx, {
            note: 'Edited note',
            transactionDetails: 'BTC DCA'
        })
    );

    // Edit-mode validateDraftRow lock on L4 legacy_home_investment_tx
    const legacyEditRes = validateDraftRow({
        rowId: 'r_leg',
        type: 'income',
        amount: '12345',
        category: 'Food & Dining',
        categoryId: 'cat_food',
        account: 'GCash',
        accountId: 'acc_gcash',
        toAccount: '',
        toAccountId: '',
        merchant: 'Hacked',
        transactionDetails: 'Legacy MP2 Contribution',
        transactionDetailsTouched: true,
        note: 'Safe legacy note',
        date: '2026-12-01',
        errors: {}
    }, {
        userId: 'u1',
        accounts: BASE_ACCOUNTS,
        categories: BASE_CATEGORIES,
        contacts: [],
        debtRecords: [],
        isEditMode: true,
        isRepaymentEdit: false,
        originalTransaction: legacyTx
    });
    assert.strictEqual(legacyEditRes.isValid, true);
    assert.strictEqual(legacyEditRes.sanitizedData?.type, 'expense');
    assert.strictEqual(legacyEditRes.sanitizedData?.amount, 9050);
    assert.strictEqual(legacyEditRes.sanitizedData?.category, 'Investments');
    assert.strictEqual(legacyEditRes.sanitizedData?.accountId, 'acc_bpi');
    assert.strictEqual(legacyEditRes.sanitizedData?.date.toISOString(), legacyTx.date.toISOString());
    assert.strictEqual(legacyEditRes.sanitizedData?.note, 'Safe legacy note');
    assert.strictEqual(legacyEditRes.sanitizedData?.transactionDetails, 'Legacy MP2 Contribution');

    // Duplicate resets category & strips investment fields
    const dup = sanitizeDuplicateTransactionDraft(legacyTx);
    assert.strictEqual(dup.id, undefined);
    assert.strictEqual(dup.category, '');
    assert.strictEqual(dup.categoryId, undefined);
    assert.strictEqual(dup.investmentLogId, undefined);
    assert.strictEqual(dup.investmentHoldingId, undefined);
    assert.strictEqual(dup.investmentHoldingName, undefined);
    assert.strictEqual(dup.investmentEventType, undefined);
    assert.strictEqual(dup.investmentLegRole, undefined);
    assert.strictEqual(dup.investmentQuantityDelta, undefined);
});

test('T5. Named Legacy State L5 (legacy_valuation_update): Read capabilities, Edit block, and Audit-only Delete', () => {
    const holding = {
        id: 'h_mp2',
        userId: 'u1',
        name: 'Pag-IBIG MP2',
        categoryId: 'c1',
        categoryName: 'Savings',
        institution: 'Pag-IBIG',
        totalInvested: 45000,
        currentValue: 50000
    };
    const legacyVal = {
        id: 'l_val_old',
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'valuation_update',
        amount: 50000,
        previousCurrentValue: undefined,
        date: new Date('2026-10-20T10:00:00Z')
    };

    const history = projectInvestmentHistory([legacyVal], [holding]);
    assert.strictEqual(history[0].syncBadgeLabel, 'Valuation');
    assert.strictEqual(history[0].capabilities.canEdit, false);
    assert.strictEqual(history[0].capabilities.canDelete, true);
    assert.strictEqual(history[0].capabilities.deleteReversesHoldingValue, false);

    assert.throws(
        () => planInvestmentLogEdit(legacyVal, {
            userId: 'u1',
            holdingId: 'h_mp2',
            holdingName: 'Pag-IBIG MP2',
            type: 'contribution',
            amount: 50000,
            fee: 0,
            reinvestIntoValue: false,
            date: new Date('2026-10-20T10:00:00Z')
        }, holding),
        /valuation updates cannot be edited/i
    );

    const delPlan = planInvestmentLogDelete(legacyVal, holding, { isLatestValueAffectingLog: true });
    assert.strictEqual(delPlan.holdingUpdate.hasChanges, false);
    assert.strictEqual(delPlan.affectsHoldingValue, false);
    assert.strictEqual(delPlan.legacyNotice?.code, 'VALUATION_AUDIT_ONLY_DELETE');
});

test('T6. Modern Valuation Update (with previousCurrentValue): Reverses ONLY when strictly latest and currentValue matches', () => {
    const modernVal = {
        id: 'l_val_new',
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'valuation_update',
        amount: 55000,
        previousCurrentValue: 48000,
        date: new Date('2026-11-01T10:00:00Z')
    };

    // Case A: Latest and matches holding.currentValue === 55000 -> reverses to 48000
    const revPlan = planInvestmentLogDelete(modernVal, { totalInvested: 40000, currentValue: 55000 }, {
        isLatestValueAffectingLog: true
    });
    assert.strictEqual(revPlan.holdingUpdate.hasChanges, true);
    assert.strictEqual(revPlan.holdingUpdate.currentValue, 48000);
    assert.strictEqual(revPlan.affectsHoldingValue, true);
    assert.strictEqual(revPlan.legacyNotice, undefined);

    // Case B1: Not latest (superseded by another log)
    const supersededPlan = planInvestmentLogDelete(modernVal, { totalInvested: 40000, currentValue: 55000 }, {
        isLatestValueAffectingLog: false
    });
    assert.strictEqual(supersededPlan.holdingUpdate.hasChanges, false);
    assert.strictEqual(supersededPlan.affectsHoldingValue, false);
    assert.strictEqual(supersededPlan.legacyNotice?.code, 'VALUATION_AUDIT_ONLY_DELETE');

    // Case B2: Latest flag true, but holding.currentValue drifted (e.g. 60000 after later manual edit)
    const driftedPlan = planInvestmentLogDelete(modernVal, { totalInvested: 40000, currentValue: 60000 }, {
        isLatestValueAffectingLog: true
    });
    assert.strictEqual(driftedPlan.holdingUpdate.hasChanges, false);
    assert.strictEqual(driftedPlan.affectsHoldingValue, false);
    assert.strictEqual(driftedPlan.legacyNotice?.code, 'VALUATION_AUDIT_ONLY_DELETE');
});

test('T7. Named Legacy State L6 (legacy_holding_no_quantity): Omits quantity when blank, initializes cleanly, blocks withdrawal', () => {
    const holdingNoQty = {
        id: 'h_mp2',
        userId: 'u1',
        name: 'Pag-IBIG MP2',
        totalInvested: 50000,
        currentValue: 52000,
        quantity: undefined
    };

    // Contribution without quantityDelta leaves holdingUpdate.quantity undefined (never writes 0)
    const noQtyVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: 5000,
        date: '2026-11-10'
    }, { currentHolding: holdingNoQty });
    assert.strictEqual(noQtyVal.isValid, true);
    const noQtyPlan = planInvestmentLogCreate(noQtyVal.sanitizedData, holdingNoQty, { logId: 'l1' });
    assert.strictEqual(noQtyPlan.holdingUpdate.quantity, undefined);
    assert.strictEqual('quantity' in noQtyPlan.holdingUpdate, false);

    // Contribution WITH quantityDelta initializes holding.quantity and derives unitPrice
    const withQtyVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: 50000,
        quantityDelta: '0.0025',
        date: '2026-11-10'
    }, { currentHolding: holdingNoQty });
    assert.strictEqual(withQtyVal.isValid, true);
    const withQtyPlan = planInvestmentLogCreate(withQtyVal.sanitizedData, holdingNoQty, { logId: 'l2' });
    assert.strictEqual(withQtyPlan.holdingUpdate.quantity, 0.0025);
    assert.strictEqual(withQtyPlan.logPayload.unitPrice, 20000000);

    // Withdrawal with quantityDelta on undefined quantity is rejected (0 available)
    const wdrQtyVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'withdrawal',
        amount: 5000,
        quantityDelta: '0.001',
        date: '2026-11-10'
    }, { currentHolding: holdingNoQty });
    assert.strictEqual(wdrQtyVal.isValid, false);
    assert.match(wdrQtyVal.errors.quantityDelta, /exceeds available holding units \(0\)/i);

    // Edit on L6 holding without quantityDelta keeps holdingUpdate.quantity undefined
    const oldNoQtyLog = {
        id: 'l1',
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: 5000,
        date: new Date('2026-11-10T10:00:00Z')
    };
    const editNoQtyVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_mp2',
        holdingName: 'Pag-IBIG MP2',
        type: 'contribution',
        amount: 6000,
        date: '2026-11-10'
    }, { currentHolding: holdingNoQty, previousLog: oldNoQtyLog });
    assert.strictEqual(editNoQtyVal.isValid, true);
    const editNoQtyPlan = planInvestmentLogEdit(oldNoQtyLog, editNoQtyVal.sanitizedData, holdingNoQty);
    assert.strictEqual(editNoQtyPlan.holdingUpdate.quantity, undefined);
    assert.strictEqual('quantity' in editNoQtyPlan.holdingUpdate, false);

    // Delete a log that has quantityDelta when holding.quantity is undefined (manually cleared) leaves quantity untouched
    const logWithQtyOnClearedHolding = {
        ...oldNoQtyLog,
        quantityDelta: 0.0025
    };
    const delClearedPlan = planInvestmentLogDelete(logWithQtyOnClearedHolding, holdingNoQty);
    assert.strictEqual(delClearedPlan.holdingUpdate.hasChanges, true);
    assert.strictEqual(delClearedPlan.holdingUpdate.totalInvested, 45000);
    assert.strictEqual(delClearedPlan.holdingUpdate.currentValue, 47000);
    assert.strictEqual(delClearedPlan.holdingUpdate.quantity, undefined);
    assert.strictEqual('quantity' in delClearedPlan.holdingUpdate, false);
});

test('T8. 8-Decimal Satoshi Precision & Zero Scientific Notation across Create -> Edit -> Delete', () => {
    assert.strictEqual(roundCurrency2(10.005), 10.01);
    assert.strictEqual(roundCurrency2(-0), 0);
    assert.strictEqual(roundQuantity8(0.08045093 + 0.0001 - 0.0001), 0.08045093);
    assert.strictEqual(formatQuantity8(1e-7), '0.0000001');
    assert.strictEqual(formatQuantity8(1e-8), '0.00000001');
    assert.strictEqual(formatQuantity8(1000), '1000');
    assert.strictEqual(formatQuantity8(0.5000), '0.5');
    assert.strictEqual(formatQuantity8(null), '0');
    assert.strictEqual(computeImpliedUnitPrice(10000, 0.0025), 4000000);
    assert.strictEqual(computeImpliedUnitPrice(10000, undefined), undefined);

    // Full Create -> Edit -> Delete cycle starting from 0.08045093 BTC
    let holding = { totalInvested: 300000, currentValue: 350000, quantity: 0.08045093, symbol: 'BTC', name: 'Bitcoin' };

    const cVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 1000,
        quantityDelta: '0.0001',
        date: '2026-11-12'
    }, { currentHolding: holding });
    const cPlan = planInvestmentLogCreate(cVal.sanitizedData, holding, { logId: 'l_btc_1' });
    assert.strictEqual(cPlan.holdingUpdate.quantity, 0.08055093);

    const createdLog = { id: 'l_btc_1', ...cPlan.logPayload };
    holding = { ...holding, ...cPlan.holdingUpdate };

    const eVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 2000,
        quantityDelta: '0.0002',
        date: '2026-11-12'
    }, { currentHolding: holding, previousLog: createdLog });
    const ePlan = planInvestmentLogEdit(createdLog, eVal.sanitizedData, holding);
    assert.strictEqual(ePlan.holdingUpdate.quantity, 0.08065093);

    const editedLog = { ...createdLog, ...ePlan.logUpdates };
    holding = { ...holding, ...ePlan.holdingUpdate };

    const dPlan = planInvestmentLogDelete(editedLog, holding);
    assert.strictEqual(dPlan.holdingUpdate.quantity, 0.08045093);
});

test('T9. Bidirectional Create Plan (L3) with Units, Fee, Pre-allocated FKs, and Rich Home SOA Fields', () => {
    const holding = {
        id: 'h_btc',
        name: 'Bitcoin',
        symbol: 'BTC',
        totalInvested: 100000,
        currentValue: 120000,
        quantity: 0.025
    };
    const val = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 10000,
        fee: 50,
        feeCategory: 'Transaction Fees',
        quantityDelta: '0.0025',
        sourceAccountId: 'acc_bpi',
        date: '2026-11-15',
        note: 'Weekly stack'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES, currentHolding: holding });
    assert.strictEqual(val.isValid, true);

    const plan = planInvestmentLogCreate(val.sanitizedData, holding, {
        logId: 'log_1',
        principalTxId: 'tx_p1',
        feeTxId: 'tx_f1'
    });

    assert.strictEqual(plan.linkageState, 'bidirectionally_linked');
    assert.strictEqual(plan.logPayload.transactionId, 'tx_p1');
    assert.strictEqual(plan.logPayload.feeTransactionId, 'tx_f1');
    assert.strictEqual(plan.logPayload.unitPrice, 4000000);
    assert.strictEqual(plan.logPayload.quantityDelta, 0.0025);
    assert.strictEqual(plan.holdingUpdate.totalInvested, 110000);
    assert.strictEqual(plan.holdingUpdate.currentValue, 130000);
    assert.strictEqual(plan.holdingUpdate.quantity, 0.0275);
    assert.strictEqual(plan.accountDelta.netBalanceDelta, -10050);

    assert.ok(plan.principalTransaction);
    assert.strictEqual(plan.principalTransaction.id, 'tx_p1');
    assert.strictEqual(plan.principalTransaction.merchant, 'Bitcoin');
    assert.strictEqual(plan.principalTransaction.transactionDetails, 'Contribution · +0.0025 BTC');
    assert.strictEqual(plan.principalTransaction.category, 'Investments');
    assert.strictEqual(plan.principalTransaction.investmentLogId, 'log_1');
    assert.strictEqual(plan.principalTransaction.investmentHoldingId, 'h_btc');
    assert.strictEqual(plan.principalTransaction.investmentHoldingName, 'Bitcoin');
    assert.strictEqual(plan.principalTransaction.investmentEventType, 'contribution');
    assert.strictEqual(plan.principalTransaction.investmentLegRole, 'principal');
    assert.strictEqual(plan.principalTransaction.investmentQuantityDelta, 0.0025);

    assert.ok(plan.feeTransaction);
    assert.strictEqual(plan.feeTransaction.id, 'tx_f1');
    assert.strictEqual(plan.feeTransaction.merchant, 'Bitcoin');
    assert.strictEqual(plan.feeTransaction.transactionDetails, 'Fee · Bitcoin');
    assert.strictEqual(plan.feeTransaction.category, 'Transaction Fees');
    assert.strictEqual(plan.feeTransaction.investmentLogId, 'log_1');
    assert.strictEqual(plan.feeTransaction.investmentLegRole, 'fee');
    assert.strictEqual(plan.feeTransaction.investmentQuantityDelta, undefined);

    assert.strictEqual(
        formatInvestmentTransactionDetails({ type: 'dividend', holdingName: 'Bitcoin', legRole: 'principal' }),
        'Dividend'
    );
});

test('T10. Dividend Modes: Linked Cash Payout vs Unlinked DRIP/Staking (reinvestIntoValue)', () => {
    const holding = { name: 'Bitcoin', symbol: 'BTC', totalInvested: 100000, currentValue: 120000, quantity: 0.03 };

    // (a) Linked cash dividend (reinvestIntoValue: false, amount 1000, fee 50, quantityDelta 0)
    const cashDivVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'dividend',
        amount: 1000,
        fee: 50,
        quantityDelta: 0,
        reinvestIntoValue: false,
        sourceAccountId: 'acc_bpi',
        date: '2026-11-16'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES, currentHolding: holding });
    assert.strictEqual(cashDivVal.isValid, true);
    const cashDivPlan = planInvestmentLogCreate(cashDivVal.sanitizedData, holding, {
        logId: 'l_div_1',
        principalTxId: 'tx_div_p',
        feeTxId: 'tx_div_f'
    });
    assert.strictEqual(cashDivPlan.holdingUpdate.hasChanges, false);
    assert.strictEqual(cashDivPlan.accountDelta.netBalanceDelta, 950);

    // (b) Linked dividend with reinvestIntoValue: true is REJECTED
    const badReinvest = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'dividend',
        amount: 1000,
        reinvestIntoValue: true,
        sourceAccountId: 'acc_bpi',
        date: '2026-11-16'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES, currentHolding: holding });
    assert.strictEqual(badReinvest.isValid, false);
    assert.ok(badReinvest.errors.reinvestIntoValue);

    // (c) Unlinked DRIP/staking dividend with reinvestIntoValue: true and quantityDelta: '0.00025'
    const dripVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'dividend',
        amount: 1200,
        quantityDelta: '0.00025',
        reinvestIntoValue: true,
        sourceAccountId: '',
        date: '2026-11-16'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES, currentHolding: holding });
    assert.strictEqual(dripVal.isValid, true);
    const dripPlan = planInvestmentLogCreate(dripVal.sanitizedData, holding, { logId: 'l_drip_1' });
    assert.strictEqual(dripPlan.holdingUpdate.hasChanges, true);
    assert.strictEqual(dripPlan.holdingUpdate.totalInvested, 100000);
    assert.strictEqual(dripPlan.holdingUpdate.currentValue, 121200);
    assert.strictEqual(dripPlan.holdingUpdate.quantity, 0.03025);
    assert.deepStrictEqual(dripPlan.ledgerTransactions, []);

    const preview = formatInvestmentLogNetPreview({
        type: 'dividend',
        amount: 1200,
        quantityDelta: '0.00025',
        holdingSymbol: 'BTC',
        reinvestIntoValue: true
    });
    assert.strictEqual(preview.summaryText, 'Reinvested dividend (+Holding Value, no bank sync)');
    assert.strictEqual(preview.quantityDelta, 0.00025);
    assert.strictEqual(preview.impliedUnitPrice, 4800000);
    assert.ok(preview.unitPreviewText?.includes('+0.00025 BTC'));
});

test('T11. Edit Conservation: Fee 0 <-> >0 Toggle creates/deletes fee Transaction cleanly', () => {
    const holding = { name: 'Bitcoin', symbol: 'BTC', totalInvested: 100000, currentValue: 100000, quantity: 0.025 };

    // (a) fee 0 -> 50
    const oldLogNoFee = {
        id: 'l_e1',
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 10000,
        fee: 0,
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        transactionId: 'tx_p1',
        date: new Date('2026-11-15T10:00:00Z')
    };
    const addFeeVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 10000,
        fee: 50,
        feeCategory: 'Transaction Fees',
        sourceAccountId: 'acc_bpi',
        date: '2026-11-15'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES });
    const addFeePlan = planInvestmentLogEdit(oldLogNoFee, addFeeVal.sanitizedData, holding, {
        oldAccountType: 'bank',
        newAccountType: 'bank',
        existingPrincipalTxExists: true,
        nextFeeTxId: 'tx_f_new'
    });
    assert.deepStrictEqual(addFeePlan.accountDeltas, [{ accountId: 'acc_bpi', accountName: 'BPI Personal', delta: -50 }]);
    assert.strictEqual(addFeePlan.logUpdates.feeTransactionId, 'tx_f_new');
    assert.strictEqual(addFeePlan.txMutations.length, 2);
    assert.strictEqual(addFeePlan.txMutations[0].action, 'update');
    assert.strictEqual(addFeePlan.txMutations[1].action, 'create');
    assert.strictEqual(addFeePlan.txMutations[1].txId, 'tx_f_new');

    // (b) fee 50 -> 0
    const oldLogWithFee = {
        ...oldLogNoFee,
        fee: 50,
        feeCategory: 'Transaction Fees',
        feeCategoryId: 'cat_tx_fees',
        feeTransactionId: 'tx_f_new'
    };
    const removeFeeVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 10000,
        fee: 0,
        sourceAccountId: 'acc_bpi',
        date: '2026-11-15'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES });
    const removeFeePlan = planInvestmentLogEdit(oldLogWithFee, removeFeeVal.sanitizedData, holding, {
        oldAccountType: 'bank',
        newAccountType: 'bank',
        existingPrincipalTxExists: true,
        existingFeeTxExists: true
    });
    assert.deepStrictEqual(removeFeePlan.accountDeltas, [{ accountId: 'acc_bpi', accountName: 'BPI Personal', delta: 50 }]);
    assert.strictEqual(removeFeePlan.txMutations.length, 2);
    assert.strictEqual(removeFeePlan.txMutations[0].action, 'update');
    assert.strictEqual(removeFeePlan.txMutations[1].action, 'delete');
    assert.strictEqual(removeFeePlan.txMutations[1].txId, 'tx_f_new');
    assert.ok(removeFeePlan.logClearFields.includes('feeTransactionId'));
    assert.ok(removeFeePlan.logClearFields.includes('feeCategory'));
    assert.ok(removeFeePlan.logClearFields.includes('feeCategoryId'));

    // (c) P1-1 regression: switching matched feeCategoryId -> custom unmatched feeCategory clears categoryId on fee tx
    const customFeeVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 10000,
        fee: 75,
        feeCategory: 'Brokerage Fee',
        feeCategoryId: undefined,
        sourceAccountId: 'acc_bpi',
        date: '2026-11-15'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES });
    const customFeePlan = planInvestmentLogEdit(oldLogWithFee, customFeeVal.sanitizedData, holding, {
        oldAccountType: 'bank',
        newAccountType: 'bank',
        existingPrincipalTxExists: true,
        existingFeeTxExists: true
    });
    const feeUpdateMut = customFeePlan.txMutations.find(m => m.action === 'update' && m.txId === 'tx_f_new');
    assert.ok(feeUpdateMut && feeUpdateMut.action === 'update');
    assert.strictEqual(feeUpdateMut.payload.category, 'Brokerage Fee');
    assert.strictEqual(feeUpdateMut.payload.categoryId, undefined);
    assert.deepStrictEqual(feeUpdateMut.clearFields, ['categoryId']);
    assert.ok(customFeePlan.logClearFields.includes('feeCategoryId'));

    // (d) P2-1 regression: missing feeTransactionId prevents phantom fee reversal even if oldLog.fee > 0
    const noFeeIdLog = {
        ...oldLogNoFee,
        fee: 50,
        feeTransactionId: undefined
    };
    const noFeeIdVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 10000,
        fee: 0,
        sourceAccountId: 'acc_bpi',
        date: '2026-11-15'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES });
    const noFeeIdPlan = planInvestmentLogEdit(noFeeIdLog, noFeeIdVal.sanitizedData, holding, {
        oldAccountType: 'bank',
        newAccountType: 'bank',
        existingPrincipalTxExists: true
    });
    assert.deepStrictEqual(noFeeIdPlan.accountDeltas, []);
});

test('T12. Edit Conservation: Account Swap (A -> B) and Linked -> Unlinked', () => {
    const holding = { name: 'Bitcoin', symbol: 'BTC', totalInvested: 50000, currentValue: 50000 };
    const oldLog = {
        id: 'l_swap',
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 9050,
        fee: 50,
        feeCategory: 'Transaction Fees',
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        transactionId: 'tx_p1',
        feeTransactionId: 'tx_f1',
        date: new Date('2026-11-15T10:00:00Z')
    };

    // (a) Swap acc_bpi (9050 + 50) -> acc_gcash (10000 + 0)
    const swapVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 10000,
        fee: 0,
        sourceAccountId: 'acc_gcash',
        date: '2026-11-15'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES });
    const swapPlan = planInvestmentLogEdit(oldLog, swapVal.sanitizedData, holding, {
        oldAccountType: 'bank',
        newAccountType: 'wallet',
        existingPrincipalTxExists: true,
        existingFeeTxExists: true
    });
    assert.deepStrictEqual(swapPlan.accountDeltas, [
        { accountId: 'acc_bpi', accountName: 'BPI Personal', delta: 9100 },
        { accountId: 'acc_gcash', accountName: 'GCash', delta: -10000 }
    ]);
    assert.strictEqual(swapPlan.txMutations[0].action, 'update');
    assert.strictEqual(swapPlan.txMutations[0].payload.accountId, 'acc_gcash');
    assert.strictEqual(swapPlan.txMutations[1].action, 'delete');
    assert.strictEqual(swapPlan.txMutations[1].txId, 'tx_f1');

    // (b) Linked -> Unlinked
    const unlinkVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 9050,
        fee: 0,
        sourceAccountId: '',
        date: '2026-11-15'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES });
    const unlinkPlan = planInvestmentLogEdit(oldLog, unlinkVal.sanitizedData, holding, {
        oldAccountType: 'bank',
        existingPrincipalTxExists: true,
        existingFeeTxExists: true
    });
    assert.strictEqual(unlinkPlan.nextLinkageState, 'holding_only');
    assert.deepStrictEqual(unlinkPlan.accountDeltas, [{ accountId: 'acc_bpi', accountName: 'BPI Personal', delta: 9100 }]);
    assert.deepStrictEqual(
        unlinkPlan.txMutations.map(m => m.action),
        ['delete', 'delete']
    );
    for (const f of ['sourceAccountId', 'sourceAccountName', 'transactionId', 'feeTransactionId']) {
        assert.ok(unlinkPlan.logClearFields.includes(f), `Expected ${f} in logClearFields`);
    }
});

test('T13. Edit Conservation: Event Type Change (contribution -> withdrawal)', () => {
    const holding = { name: 'Bitcoin', symbol: 'BTC', totalInvested: 15000, currentValue: 15000, quantity: 0.05 };
    const oldLog = {
        id: 'l_flip',
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 5000,
        fee: 0,
        quantityDelta: 0.01,
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        transactionId: 'tx_p1',
        date: new Date('2026-11-15T10:00:00Z')
    };

    const val = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'withdrawal',
        amount: 2000,
        quantityDelta: '0.005',
        sourceAccountId: 'acc_bpi',
        date: '2026-11-15'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES, currentHolding: holding, previousLog: oldLog });
    assert.strictEqual(val.isValid, true);

    const plan = planInvestmentLogEdit(oldLog, val.sanitizedData, holding, {
        oldAccountType: 'bank',
        newAccountType: 'bank',
        existingPrincipalTxExists: true
    });
    assert.strictEqual(plan.holdingUpdate.totalInvested, 10000);
    assert.strictEqual(plan.holdingUpdate.currentValue, 8000);
    assert.strictEqual(plan.holdingUpdate.quantity, 0.035);
    assert.deepStrictEqual(plan.accountDeltas, [{ accountId: 'acc_bpi', accountName: 'BPI Personal', delta: 7000 }]);
    assert.strictEqual(plan.txMutations[0].action, 'update');
    assert.strictEqual(plan.txMutations[0].payload.type, 'income');
    assert.strictEqual(plan.txMutations[0].payload.investmentEventType, 'withdrawal');
    assert.strictEqual(plan.txMutations[0].payload.investmentQuantityDelta, -0.005);
});

test('T14. Bidirectional Delete Conservation & Consumed-Units Guard', () => {
    const log = {
        id: 'l_del',
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 9050,
        fee: 50,
        quantityDelta: 0.0025,
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        transactionId: 'tx_p1',
        feeTransactionId: 'tx_f1',
        date: new Date('2026-11-15T10:00:00Z')
    };

    // (a) Full reversal
    const delPlan = planInvestmentLogDelete(log, {
        totalInvested: 20000,
        currentValue: 25000,
        quantity: 0.01
    }, { accountType: 'bank' });
    assert.strictEqual(delPlan.holdingUpdate.totalInvested, 10950);
    assert.strictEqual(delPlan.holdingUpdate.currentValue, 15950);
    assert.strictEqual(delPlan.holdingUpdate.quantity, 0.0075);
    assert.deepStrictEqual(delPlan.accountDelta, { accountId: 'acc_bpi', accountName: 'BPI Personal', delta: 9100 });
    assert.deepStrictEqual(delPlan.deleteTransactionIds, ['tx_p1', 'tx_f1']);

    // (b) Consumed-units guard
    assert.throws(
        () => planInvestmentLogDelete(log, { totalInvested: 20000, currentValue: 25000, quantity: 0.001 }, { accountType: 'bank' }),
        /reduce holding quantity below 0/i
    );
});

test('T15. Stale-Tab Double-Refund Defense (per-leg principalTxExists / feeTxExists gating)', () => {
    const log = {
        id: 'l_stale',
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 9050,
        fee: 50,
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        transactionId: 'tx_p1',
        feeTransactionId: 'tx_f1',
        date: new Date('2026-11-15T10:00:00Z')
    };
    const holding = { totalInvested: 20000, currentValue: 20000 };

    // Principal tx already deleted by stale tab -> only refund fee (+50)
    const partialPlan = planInvestmentLogDelete(log, holding, {
        accountType: 'bank',
        principalTxExists: false,
        feeTxExists: true
    });
    assert.deepStrictEqual(partialPlan.accountDelta, { accountId: 'acc_bpi', accountName: 'BPI Personal', delta: 50 });
    assert.deepStrictEqual(partialPlan.deleteTransactionIds, ['tx_f1']);

    // Both txs already deleted -> zero account refund
    const nonePlan = planInvestmentLogDelete(log, holding, {
        accountType: 'bank',
        principalTxExists: false,
        feeTxExists: false
    });
    assert.strictEqual(nonePlan.accountDelta, undefined);
    assert.deepStrictEqual(nonePlan.deleteTransactionIds, []);
});

test('T16. Guarded Holding Deletion (planInvestmentHoldingDeleteGuard)', () => {
    const holding = { id: 'h_btc', name: 'Bitcoin' };

    const blocked = planInvestmentHoldingDeleteGuard(holding, [
        { id: 'l1', holdingId: 'h_btc', sourceAccountId: undefined, transactionId: undefined },
        { id: 'l2', holdingId: 'h_btc', sourceAccountId: 'acc_bpi', transactionId: 'tx_p1' },
        { id: 'l_other', holdingId: 'h_eth', sourceAccountId: 'acc_bpi', transactionId: 'tx_p2' }
    ]);
    assert.strictEqual(blocked.canDelete, false);
    assert.strictEqual(blocked.linkedLogCount, 1);
    assert.deepStrictEqual(blocked.deletableLogIds, []);
    assert.match(blocked.reason || '', /1 Home-synced investment event/);

    const allowed = planInvestmentHoldingDeleteGuard(holding, [
        { id: 'l1', holdingId: 'h_btc', sourceAccountId: undefined, transactionId: undefined },
        { id: 'l2', holdingId: 'h_btc', sourceAccountId: undefined, transactionId: undefined },
        { id: 'l3', holdingId: 'h_btc', sourceAccountId: 'acc_bpi', transactionId: undefined }
    ]);
    assert.strictEqual(allowed.canDelete, true);
    assert.strictEqual(allowed.linkedLogCount, 0);
    assert.deepStrictEqual(allowed.deletableLogIds, ['l1', 'l2', 'l3']);
});

test('T17. Rich Home SOA Projection (projectSoaLedgerRow) & Home Edit Lock (validateDraftRow)', () => {
    const principalTx = {
        id: 'tx_p1',
        userId: 'u1',
        type: 'expense',
        amount: 10000,
        category: 'Investments',
        account: 'BPI Personal',
        accountId: 'acc_bpi',
        merchant: 'Bitcoin',
        transactionDetails: 'Contribution · +0.0025 BTC',
        note: 'DCA stack',
        date: new Date('2026-11-15T10:00:00Z'),
        investmentLogId: 'log_1',
        investmentHoldingId: 'h_btc',
        investmentHoldingName: 'Bitcoin',
        investmentEventType: 'contribution',
        investmentLegRole: 'principal',
        investmentQuantityDelta: 0.0025
    };
    const feeTx = {
        id: 'tx_f1',
        userId: 'u1',
        type: 'expense',
        amount: 50,
        category: 'Transaction Fees',
        categoryId: 'cat_tx_fees',
        account: 'BPI Personal',
        accountId: 'acc_bpi',
        merchant: 'Bitcoin',
        transactionDetails: 'Fee · Bitcoin',
        date: new Date('2026-11-15T10:00:00Z'),
        investmentLogId: 'log_1',
        investmentHoldingId: 'h_btc',
        investmentHoldingName: 'Bitcoin',
        investmentEventType: 'contribution',
        investmentLegRole: 'fee'
    };
    const legacyTx = {
        id: 'tx_leg',
        userId: 'u1',
        type: 'expense',
        amount: 5000,
        category: 'Investments',
        account: 'BPI Personal',
        accountId: 'acc_bpi',
        date: new Date('2026-09-01T10:00:00Z')
    };

    const pRow = projectSoaLedgerRow(principalTx, 0, BASE_CATEGORIES);
    assert.strictEqual(pRow.name, 'Bitcoin');
    assert.strictEqual(pRow.transactionDetails, 'Contribution · +0.0025 BTC');
    assert.strictEqual(pRow.badges.investmentBadgeLabel, 'Contribution');

    const fRow = projectSoaLedgerRow(feeTx, 1, BASE_CATEGORIES);
    assert.strictEqual(fRow.name, 'Bitcoin');
    assert.strictEqual(fRow.transactionDetails, 'Fee · Bitcoin');
    assert.strictEqual(fRow.badges.investmentBadgeLabel, 'Inv. Fee');

    const lRow = projectSoaLedgerRow(legacyTx, 2, BASE_CATEGORIES);
    assert.strictEqual(lRow.name, 'Investments');
    assert.strictEqual(lRow.transactionDetails, '—');
    assert.strictEqual(lRow.badges.investmentBadgeLabel, 'Investment');

    // validateDraftRow in Edit Mode preserves structural fields and FKs while updating note/details
    const draftRes = validateDraftRow({
        rowId: 'r1',
        type: 'income', // attempted tamper
        amount: '99999', // attempted tamper
        category: 'Food & Dining', // attempted tamper
        categoryId: 'cat_food',
        account: 'GCash', // attempted tamper
        accountId: 'acc_gcash',
        toAccount: '',
        toAccountId: '',
        merchant: 'Tampered',
        transactionDetails: 'Updated Details',
        transactionDetailsTouched: true,
        note: 'Verified note',
        date: '2026-12-01', // attempted tamper
        errors: {}
    }, {
        userId: 'u1',
        accounts: BASE_ACCOUNTS,
        categories: BASE_CATEGORIES,
        contacts: [],
        debtRecords: [],
        isEditMode: true,
        isRepaymentEdit: false,
        originalTransaction: principalTx
    });

    assert.strictEqual(draftRes.isValid, true);
    assert.ok(draftRes.sanitizedData);
    assert.strictEqual(draftRes.sanitizedData.type, 'expense');
    assert.strictEqual(draftRes.sanitizedData.amount, 10000);
    assert.strictEqual(draftRes.sanitizedData.category, 'Investments');
    assert.strictEqual(draftRes.sanitizedData.accountId, 'acc_bpi');
    assert.strictEqual(draftRes.sanitizedData.merchant, 'Bitcoin');
    assert.strictEqual(draftRes.sanitizedData.date.toISOString(), principalTx.date.toISOString());
    assert.strictEqual(draftRes.sanitizedData.investmentLogId, 'log_1');
    assert.strictEqual(draftRes.sanitizedData.investmentLegRole, 'principal');
    assert.strictEqual(draftRes.sanitizedData.investmentQuantityDelta, 0.0025);
    assert.strictEqual(draftRes.sanitizedData.note, 'Verified note');
    assert.strictEqual(draftRes.sanitizedData.transactionDetails, 'Updated Details');
});

test('T18. Duplicate Sanitization (sanitizeDuplicateTransactionDraft) strips all 6 investment* FKs and resets category', () => {
    const principalTx = {
        id: 'tx_p1',
        userId: 'u1',
        type: 'expense',
        amount: 10000,
        category: 'Investments',
        account: 'BPI Personal',
        accountId: 'acc_bpi',
        merchant: 'Bitcoin',
        transactionDetails: 'Contribution · +0.0025 BTC',
        note: 'DCA',
        date: new Date('2026-11-15T10:00:00Z'),
        investmentLogId: 'log_1',
        investmentHoldingId: 'h_btc',
        investmentHoldingName: 'Bitcoin',
        investmentEventType: 'contribution',
        investmentLegRole: 'principal',
        investmentQuantityDelta: 0.0025
    };
    const feeTx = {
        id: 'tx_f1',
        userId: 'u1',
        type: 'expense',
        amount: 50,
        category: 'Transaction Fees',
        categoryId: 'cat_tx_fees',
        account: 'BPI Personal',
        accountId: 'acc_bpi',
        merchant: 'Bitcoin',
        transactionDetails: 'Fee · Bitcoin',
        date: new Date('2026-11-15T10:00:00Z'),
        investmentLogId: 'log_1',
        investmentHoldingId: 'h_btc',
        investmentHoldingName: 'Bitcoin',
        investmentEventType: 'contribution',
        investmentLegRole: 'fee'
    };

    for (const tx of [principalTx, feeTx]) {
        const dup = sanitizeDuplicateTransactionDraft(tx);
        assert.strictEqual(dup.id, undefined);
        assert.strictEqual(dup.category, '');
        assert.strictEqual(dup.categoryId, undefined);
        assert.strictEqual(dup.investmentLogId, undefined);
        assert.strictEqual(dup.investmentHoldingId, undefined);
        assert.strictEqual(dup.investmentHoldingName, undefined);
        assert.strictEqual(dup.investmentEventType, undefined);
        assert.strictEqual(dup.investmentLegRole, undefined);
        assert.strictEqual(dup.investmentQuantityDelta, undefined);
    }
});

test('T19. Portfolio & Per-Holding History Projection + buildAccountSelectOptions Extensions', () => {
    const holdings = [
        {
            id: 'h_btc',
            userId: 'u1',
            name: 'Bitcoin',
            symbol: 'BTC',
            categoryId: 'c_crypto',
            categoryName: 'Crypto',
            institution: 'Coins.ph',
            totalInvested: 100000,
            currentValue: 130000
        }
    ];
    const logs = [
        {
            id: 'l_val_old',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'valuation_update',
            amount: 110000,
            previousCurrentValue: 100000,
            date: new Date('2026-10-01T10:00:00Z')
        },
        {
            id: 'l_val_latest',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'valuation_update',
            amount: 130000,
            previousCurrentValue: 120000,
            date: new Date('2026-11-10T10:00:00Z')
        },
        {
            id: 'l_contrib',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'contribution',
            amount: 10000,
            fee: 50,
            quantityDelta: 0.0025,
            sourceAccountId: 'acc_bpi',
            sourceAccountName: 'BPI Personal',
            transactionId: 'tx_p1',
            date: new Date('2026-11-01T10:00:00Z')
        },
        {
            id: 'l_orphan',
            userId: 'u1',
            holdingId: 'h_deleted',
            holdingName: 'Old Stock',
            type: 'dividend',
            amount: 500,
            date: new Date('2026-10-15T10:00:00Z')
        }
    ];

    // Filtering ONLY valuation_update preserves l_val_latest as isLatestValueAffectingLog (l_val_old is false)
    const valOnly = projectInvestmentHistory(logs, holdings, {
        holdingId: 'h_btc',
        eventTypes: ['valuation_update']
    });
    assert.strictEqual(valOnly.length, 2);
    assert.strictEqual(valOnly[0].id, 'l_val_latest');
    assert.strictEqual(valOnly[0].isLatestValueAffectingLog, true);
    assert.strictEqual(valOnly[0].capabilities.deleteReversesHoldingValue, true);
    assert.strictEqual(valOnly[1].id, 'l_val_old');
    assert.strictEqual(valOnly[1].isLatestValueAffectingLog, false);
    assert.strictEqual(valOnly[1].capabilities.deleteReversesHoldingValue, false);

    // Search + linkage filter
    const syncedContribs = projectInvestmentHistory(logs, holdings, {
        linkageStates: ['bidirectionally_linked'],
        searchQuery: 'bpi'
    });
    assert.strictEqual(syncedContribs.length, 1);
    assert.strictEqual(syncedContribs[0].impliedUnitPrice, 4000000);
    assert.strictEqual(syncedContribs[0].netCashAmount, -10050);
    assert.strictEqual(syncedContribs[0].quantityFormatted, '+0.0025');

    // Orphan holding flag & P2-3 canEdit: false when parent holding no longer exists
    const orphanItems = projectInvestmentHistory(logs, holdings, { holdingId: 'h_deleted' });
    assert.strictEqual(orphanItems.length, 1);
    assert.strictEqual(orphanItems[0].holdingExists, false);
    assert.strictEqual(orphanItems[0].capabilities.canEdit, false);
    assert.strictEqual(orphanItems[0].capabilities.canDelete, true);
    assert.match(orphanItems[0].capabilities.editDisabledReason || '', /no longer exists/i);

    // Shared findLatestValueAffectingLogId helper parity
    assert.strictEqual(
        findLatestValueAffectingLogId(logs.filter(l => l.holdingId === 'h_btc')),
        'l_val_latest'
    );

    // buildAccountSelectOptions extensions: non-credit + showBalances + prependOptions + unique group keys
    const nonCreditOpts = buildAccountSelectOptions(BASE_ACCOUNTS, {
        includeCredit: false,
        showBalances: true,
        showSectionHeaders: false,
        prependOptions: [{ id: '', label: '-- No Account Sync --', sublabel: 'No bank sync' }]
    });
    assert.strictEqual(nonCreditOpts[0].id, '');
    assert.strictEqual(nonCreditOpts[0].label, '-- No Account Sync --');
    assert.strictEqual(nonCreditOpts.some(o => o.id === 'acc_bpi_cc'), false);
    assert.strictEqual(nonCreditOpts.some(o => o.id === 'header-liquid' || o.id === 'header-liabilities'), false);
    const bpiPersonalOpt = nonCreditOpts.find(o => o.id === 'acc_bpi');
    assert.ok(bpiPersonalOpt?.sublabel?.includes('BANK •'));

    // Cross-type group key uniqueness (both asset & credit children under acc_bpi_grp)
    const fullOpts = buildAccountSelectOptions(BASE_ACCOUNTS);
    const groupIds = fullOpts.filter(o => o.id.startsWith('account-group-')).map(o => o.id);
    assert.deepStrictEqual(groupIds, ['account-group-asset-acc_bpi_grp', 'account-group-liability-acc_bpi_grp']);
});

test('T20. summarizeInvestmentHistory — Portfolio vs. Scoped Holding & 8-Decimal Units', () => {
    const holdings = [
        {
            id: 'h_btc',
            userId: 'u1',
            name: 'Bitcoin',
            symbol: 'BTC',
            categoryId: 'c_crypto',
            categoryName: 'Crypto',
            institution: 'Coins.ph',
            totalInvested: 300000,
            currentValue: 350000,
            quantity: 0.0805
        },
        {
            id: 'h_mp2',
            userId: 'u1',
            name: 'Pag-IBIG MP2',
            symbol: 'MP2',
            categoryId: 'c_sav',
            categoryName: 'Savings',
            institution: 'Pag-IBIG',
            totalInvested: 50000,
            currentValue: 55000
        }
    ];

    const btcLogs = [
        {
            id: 'l_btc_1',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'contribution',
            amount: 250000.12,
            fee: 100.05,
            quantityDelta: 0.08045093,
            sourceAccountId: 'acc_bpi',
            sourceAccountName: 'BPI Personal',
            transactionId: 'tx_1',
            date: new Date('2026-10-01T10:00:00Z')
        },
        {
            id: 'l_btc_2',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'dividend',
            amount: 1200.55,
            fee: 0,
            quantityDelta: 0.00010000,
            reinvestIntoValue: true,
            date: new Date('2026-10-15T10:00:00Z')
        },
        {
            id: 'l_btc_3',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'withdrawal',
            amount: 250.33,
            fee: 15.25,
            quantityDelta: -0.00005093,
            sourceAccountId: 'acc_gcash',
            sourceAccountName: 'GCash',
            transactionId: 'tx_2',
            date: new Date('2026-11-01T10:00:00Z')
        }
    ];

    const mp2Logs = [
        {
            id: 'l_mp2_1',
            userId: 'u1',
            holdingId: 'h_mp2',
            holdingName: 'Pag-IBIG MP2',
            type: 'contribution',
            amount: 5000,
            fee: 0,
            date: new Date('2026-10-10T10:00:00Z')
        },
        {
            id: 'l_mp2_2',
            userId: 'u1',
            holdingId: 'h_mp2',
            holdingName: 'Pag-IBIG MP2',
            type: 'valuation_update',
            amount: 55000,
            previousCurrentValue: 50000,
            date: new Date('2026-11-05T10:00:00Z')
        }
    ];

    // Mixed holdings -> netQuantityDelta === null
    const mixedProjected = projectInvestmentHistory([...btcLogs, ...mp2Logs], holdings);
    const mixedSummary = summarizeInvestmentHistory(mixedProjected);
    assert.strictEqual(mixedSummary.totalCount, 5);
    assert.strictEqual(mixedSummary.contributionTotal, 255000.12);
    assert.strictEqual(mixedSummary.dividendTotal, 1200.55);
    assert.strictEqual(mixedSummary.withdrawalTotal, 250.33);
    assert.strictEqual(mixedSummary.totalFees, 115.3);
    assert.strictEqual(mixedSummary.netQuantityDelta, null);

    // Single holding BTC -> exact 0.0805 without IEEE-754 drift
    const btcProjected = projectInvestmentHistory(btcLogs, holdings, { holdingId: 'h_btc' });
    const btcSummary = summarizeInvestmentHistory(btcProjected);
    assert.strictEqual(btcSummary.totalCount, 3);
    assert.strictEqual(btcSummary.netQuantityDelta, 0.0805);

    // Single holding L6 (no quantityDelta on any row) -> null
    const mp2Projected = projectInvestmentHistory(mp2Logs, holdings, { holdingId: 'h_mp2' });
    const mp2Summary = summarizeInvestmentHistory(mp2Projected);
    assert.strictEqual(mp2Summary.totalCount, 2);
    assert.strictEqual(mp2Summary.netQuantityDelta, null);
});

test('T21. buildInvestmentDeleteConfirmation — Legacy Fixture Matrix across L1, L2, L3, L5 & Modern Latest/Superseded Valuations', () => {
    const holdingBtc = {
        id: 'h_btc',
        userId: 'u1',
        name: 'Bitcoin',
        symbol: 'BTC',
        categoryId: 'c1',
        categoryName: 'Crypto',
        institution: 'Coins.ph',
        totalInvested: 100000,
        currentValue: 130000,
        quantity: 0.03
    };

    const logs = [
        {
            id: 'l_l1',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'contribution',
            amount: 5000,
            quantityDelta: 0.001,
            date: new Date('2026-09-01T10:00:00Z')
        },
        {
            id: 'l_l2',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'contribution',
            amount: 10000,
            fee: 50,
            sourceAccountId: 'acc_bpi',
            sourceAccountName: 'BPI Personal',
            transactionId: undefined,
            date: new Date('2026-09-15T10:00:00Z')
        },
        {
            id: 'l_l3',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'contribution',
            amount: 10000,
            fee: 50,
            sourceAccountId: 'acc_bpi',
            sourceAccountName: 'BPI Personal',
            transactionId: 'tx_p1',
            feeTransactionId: 'tx_f1',
            date: new Date('2026-10-01T10:00:00Z')
        },
        {
            id: 'l_l5',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'valuation_update',
            amount: 115000,
            previousCurrentValue: undefined,
            date: new Date('2026-10-10T10:00:00Z')
        },
        {
            id: 'l_val_superseded',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'valuation_update',
            amount: 120000,
            previousCurrentValue: 115000,
            date: new Date('2026-10-20T10:00:00Z')
        },
        {
            id: 'l_val_latest',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'valuation_update',
            amount: 130000,
            previousCurrentValue: 120000,
            date: new Date('2026-11-10T10:00:00Z')
        }
    ];

    const projected = projectInvestmentHistory(logs, [holdingBtc]);
    const byId = new Map(projected.map(p => [p.id, p]));

    // L1 holding_only
    const cL1 = buildInvestmentDeleteConfirmation(byId.get('l_l1'), holdingBtc);
    assert.strictEqual(cL1.tone, 'danger');
    assert.strictEqual(cL1.confirmLabel, 'Delete Event');
    assert.strictEqual(cL1.legacyBanner, undefined);
    assert.ok(cL1.impactBullets.some(b => /no bank account or Home transaction/i.test(b)));

    // L2 legacy_linked
    const cL2 = buildInvestmentDeleteConfirmation(byId.get('l_l2'), holdingBtc);
    assert.strictEqual(cL2.tone, 'warning');
    assert.strictEqual(cL2.confirmLabel, 'Delete Holding Log Only');
    assert.strictEqual(cL2.legacyBanner?.severity, 'warning');
    assert.match(cL2.legacyBanner?.message || '', /BPI Personal/);
    assert.match(cL2.legacyBanner?.message || '', /NOT be modified/i);

    // L3 bidirectionally_linked with fee > 0
    const cL3 = buildInvestmentDeleteConfirmation(byId.get('l_l3'), holdingBtc);
    assert.strictEqual(cL3.tone, 'danger');
    assert.strictEqual(cL3.confirmLabel, 'Delete & Reverse Sync');
    assert.strictEqual(cL3.legacyBanner, undefined);
    assert.ok(cL3.impactBullets.some(b => /10,050\.00/.test(b) && /BPI Personal/.test(b)));
    assert.ok(cL3.impactBullets.some(b => /principal \+ fee/i.test(b)));

    // L5 legacy_valuation_update
    const cL5 = buildInvestmentDeleteConfirmation(byId.get('l_l5'), holdingBtc);
    assert.strictEqual(cL5.tone, 'info');
    assert.strictEqual(cL5.confirmLabel, 'Remove Valuation Log');
    assert.strictEqual(cL5.legacyBanner?.severity, 'info');
    assert.match(cL5.legacyBanner?.message || '', /will NOT change/i);

    // Modern latest valuation_update
    const cLatest = buildInvestmentDeleteConfirmation(byId.get('l_val_latest'), holdingBtc);
    assert.strictEqual(cLatest.tone, 'danger');
    assert.strictEqual(cLatest.confirmLabel, 'Delete & Restore Value');
    assert.strictEqual(cLatest.legacyBanner, undefined);
    assert.ok(cLatest.impactBullets.some(b => /130,000\.00/.test(b) && /120,000\.00/.test(b)));

    // Superseded modern valuation_update
    const cSuperseded = buildInvestmentDeleteConfirmation(byId.get('l_val_superseded'), holdingBtc);
    assert.strictEqual(cSuperseded.tone, 'info');
    assert.strictEqual(cSuperseded.confirmLabel, 'Remove Valuation Log');
    assert.strictEqual(cSuperseded.legacyBanner?.severity, 'info');
});

test('T22. #56 Unsigned Magnitude Round-Trip Contract for Withdrawal Create & Edit', () => {
    const holding = {
        id: 'h_btc',
        name: 'Bitcoin',
        symbol: 'BTC',
        totalInvested: 100000,
        currentValue: 120000,
        quantity: 0.01
    };

    const formValidation = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'withdrawal',
        amount: 10000,
        quantityDelta: '0.0025',
        sourceAccountId: 'acc_gcash',
        date: '2026-11-20'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES, currentHolding: holding });

    assert.strictEqual(formValidation.isValid, true);
    assert.strictEqual(formValidation.sanitizedData?.quantityDelta, -0.0025);

    // Mirror recordInvestmentLog / updateInvestmentLog passing Math.abs(sanitized.quantityDelta)
    const unsignedMagnitude = Math.abs(formValidation.sanitizedData.quantityDelta);
    const repoValidation = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'withdrawal',
        amount: 10000,
        quantityDelta: unsignedMagnitude,
        sourceAccountId: 'acc_gcash',
        date: '2026-11-20'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES, currentHolding: holding });

    assert.strictEqual(repoValidation.isValid, true);
    assert.strictEqual(repoValidation.sanitizedData?.quantityDelta, -0.0025);

    // Passing negative raw magnitude directly must be rejected
    const rawNegativeValidation = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'withdrawal',
        amount: 10000,
        quantityDelta: -0.0025,
        sourceAccountId: 'acc_gcash',
        date: '2026-11-20'
    }, { accounts: BASE_ACCOUNTS, categories: BASE_CATEGORIES, currentHolding: holding });

    assert.strictEqual(rawNegativeValidation.isValid, false);
    assert.match(rawNegativeValidation.errors.quantityDelta || '', /cannot be negative/i);
});

test('T23. #56 L2 Legacy-Linked Edit Validation with Omitted Deleted accounts Context & Satoshi Units', () => {
    const holding = {
        id: 'h_btc',
        name: 'Bitcoin',
        symbol: 'BTC',
        totalInvested: 100000,
        currentValue: 120000,
        quantity: 0.01
    };

    const legacyLog = {
        id: 'l_leg_del_acc',
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 5000,
        fee: 25,
        sourceAccountId: 'acc_deleted_2025',
        sourceAccountName: 'Closed Old Bank',
        transactionId: undefined,
        date: new Date('2025-05-01T10:00:00Z')
    };

    // Passing accounts: undefined when isLegacyLinkedEdit === true allows editing despite deleted account
    const res = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: legacyLog.type,
        amount: 6000,
        fee: legacyLog.fee,
        sourceAccountId: legacyLog.sourceAccountId,
        sourceAccountName: legacyLog.sourceAccountName,
        quantityDelta: '0.00000001',
        date: '2025-05-01',
        note: 'Added satoshi unit'
    }, {
        accounts: undefined,
        categories: BASE_CATEGORIES,
        currentHolding: holding,
        previousLog: legacyLog
    });

    assert.strictEqual(res.isValid, true);
    assert.strictEqual(res.sanitizedData?.quantityDelta, 0.00000001);

    const editPlan = planInvestmentLogEdit(legacyLog, res.sanitizedData, holding);
    assert.deepStrictEqual(editPlan.accountDeltas, []);
    assert.deepStrictEqual(editPlan.txMutations, []);
    assert.strictEqual(editPlan.holdingUpdate.quantity, 0.01000001);
    assert.strictEqual(editPlan.legacyNotice?.code, 'LEGACY_LINKED_EDIT');
});

test('T24. #56 DRIP Reinvest Toggle Preview & Unit Implied Price Edge Cases', () => {
    const satoshiDripPreview = formatInvestmentLogNetPreview({
        type: 'dividend',
        amount: 100,
        quantityDelta: '0.00000001',
        holdingSymbol: 'BTC',
        reinvestIntoValue: true,
        accountName: ''
    });

    assert.strictEqual(satoshiDripPreview.hasAccount, false);
    assert.strictEqual(satoshiDripPreview.summaryText, 'Reinvested dividend (+Holding Value, no bank sync)');
    assert.ok(satoshiDripPreview.unitPreviewText?.includes('+0.00000001 BTC'));
    assert.strictEqual(satoshiDripPreview.unitPreviewText?.includes('1e-8'), false);
    assert.strictEqual(satoshiDripPreview.impliedUnitPrice, 10000000000);

    const withdrawalPreview = formatInvestmentLogNetPreview({
        type: 'withdrawal',
        amount: 10000,
        fee: 0,
        quantityDelta: '0.0025',
        holdingSymbol: 'BTC',
        accountName: 'GCash'
    });
    assert.match(withdrawalPreview.unitPreviewText || '', /^-0\.0025 BTC • Implied price: ₱4,000,000\.00\/BTC$/);
});

test('T25. #55 Multi-Filter Portfolio History Projection + Clearing Units on Edit', () => {
    const holdings = [
        {
            id: 'h_btc',
            userId: 'u1',
            name: 'Bitcoin',
            symbol: 'BTC',
            categoryId: 'c1',
            categoryName: 'Crypto',
            institution: 'Coins.ph',
            totalInvested: 100000,
            currentValue: 120000,
            quantity: 0.0125
        },
        {
            id: 'h_mp2',
            userId: 'u1',
            name: 'Pag-IBIG MP2',
            categoryId: 'c2',
            categoryName: 'Savings',
            institution: 'Pag-IBIG',
            totalInvested: 50000,
            currentValue: 55000
        }
    ];

    const contribLog = {
        id: 'l_btc_c',
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 10000,
        fee: 0,
        quantityDelta: 0.0025,
        unitPrice: 4000000,
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        transactionId: undefined,
        note: 'Legacy BTC DCA',
        date: new Date('2026-09-01T10:00:00Z')
    };

    const logs = [
        contribLog,
        {
            id: 'l_btc_c2',
            userId: 'u1',
            holdingId: 'h_btc',
            holdingName: 'Bitcoin',
            type: 'contribution',
            amount: 5000,
            sourceAccountId: 'acc_gcash',
            sourceAccountName: 'GCash',
            transactionId: undefined,
            note: 'Legacy BTC second lot',
            date: new Date('2026-09-10T10:00:00Z')
        },
        {
            id: 'l_mp2_c',
            userId: 'u1',
            holdingId: 'h_mp2',
            holdingName: 'Pag-IBIG MP2',
            type: 'contribution',
            amount: 5000,
            sourceAccountId: 'acc_bpi',
            sourceAccountName: 'BPI Personal',
            transactionId: undefined,
            note: 'MP2 Legacy',
            date: new Date('2026-09-05T10:00:00Z')
        }
    ];

    const filtered = projectInvestmentHistory(logs, holdings, {
        holdingId: 'h_btc',
        eventTypes: ['contribution'],
        linkageStates: ['legacy_linked'],
        searchQuery: 'legacy btc',
        sortOrder: 'asc'
    });

    assert.strictEqual(filtered.length, 2);
    assert.strictEqual(filtered[0].id, 'l_btc_c');
    assert.strictEqual(filtered[1].id, 'l_btc_c2');
    assert.strictEqual(filtered[0].capabilities.canEdit, true);
    assert.strictEqual(filtered[0].capabilities.canEditAccountLink, false);

    // Clearing quantityDelta on Edit puts 'quantityDelta' & 'unitPrice' in logClearFields & reverses holding.quantity
    const clearUnitsVal = validateInvestmentLogInput({
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'contribution',
        amount: 10000,
        fee: 0,
        sourceAccountId: 'acc_bpi',
        sourceAccountName: 'BPI Personal',
        quantityDelta: undefined,
        date: '2026-09-01',
        note: 'Cleared units'
    }, {
        accounts: undefined,
        categories: BASE_CATEGORIES,
        currentHolding: holdings[0],
        previousLog: contribLog
    });

    assert.strictEqual(clearUnitsVal.isValid, true);
    const clearPlan = planInvestmentLogEdit(contribLog, clearUnitsVal.sanitizedData, holdings[0]);
    assert.ok(clearPlan.logClearFields.includes('quantityDelta'));
    assert.ok(clearPlan.logClearFields.includes('unitPrice'));
    assert.strictEqual(clearPlan.holdingUpdate.quantity, 0.01);
});

test('T26. PR 2 Source & Seam Binding Contracts', () => {
    const logModalSrc = fs.readFileSync(path.resolve('src/components/investments/InvestmentLogModal.tsx'), 'utf-8');
    const mathInputSrc = fs.readFileSync(path.resolve('src/components/MathNumericInput.tsx'), 'utf-8');
    const historyListSrc = fs.readFileSync(path.resolve('src/components/investments/InvestmentHistoryList.tsx'), 'utf-8');
    const historyModalSrc = fs.readFileSync(path.resolve('src/components/investments/InvestmentHistoryModal.tsx'), 'utf-8');
    const deleteModalSrc = fs.readFileSync(path.resolve('src/components/investments/InvestmentDeleteConfirmModal.tsx'), 'utf-8');
    const pageSrc = fs.readFileSync(path.resolve('src/pages/InvestmentsPage.tsx'), 'utf-8');

    // InvestmentLogModal contracts + P1-2, P2-1, P2-2, Nit 3 + AGE-52 MathNumericInput delegation
    assert.match(logModalSrc, /id="inv-log-quantity"/);
    assert.match(logModalSrc, /<MathNumericInput[\s\S]*id="inv-log-quantity"/);
    assert.match(mathInputSrc, /type="text"/);
    assert.match(mathInputSrc, /inputMode="decimal"/);
    assert.match(logModalSrc, /Math\.abs\(/);
    assert.match(logModalSrc, /legacy_linked/);
    assert.match(logModalSrc, /reinvestIntoValue/);
    assert.match(logModalSrc, /unitPreviewText/);
    assert.match(logModalSrc, /@purpose[\s\S]*\binterface InvestmentLogModalProps/);
    assert.match(logModalSrc, /accountName:\s*isLegacyLinkedEdit\s*\?\s*undefined\s*:\s*effectiveAccountName/);
    assert.match(logModalSrc, /Legacy holding-only edit/);
    assert.match(logModalSrc, /const isAccountDisabled = isLegacyLinkedEdit;/);
    assert.match(logModalSrc, /isLegacyLinkedEdit \? 'Pre-upgrade linked account' : 'Deleted linked account'/);

    // History modules contracts + P1-2 docstrings
    assert.match(historyListSrc, /projectInvestmentHistory/);
    assert.match(historyListSrc, /summarizeInvestmentHistory/);
    assert.match(historyListSrc, /@purpose[\s\S]*\binterface InvestmentHistoryListProps/);
    assert.match(historyModalSrc, /InvestmentHistoryList/);
    assert.match(historyModalSrc, /@purpose[\s\S]*\binterface InvestmentHistoryModalProps/);
    assert.match(deleteModalSrc, /buildInvestmentDeleteConfirmation/);
    assert.match(deleteModalSrc, /deleteInvestmentLog/);
    assert.match(deleteModalSrc, /@purpose[\s\S]*\binterface InvestmentDeleteConfirmModalProps/);

    // InvestmentsPage contracts + P2-3 holdingFormError guard
    assert.match(pageSrc, /useFinancialData/);
    assert.match(pageSrc, /subscribeToInvestmentLogs/);
    assert.match(pageSrc, /subscribeToInvestmentCategories/);
    assert.doesNotMatch(pageSrc, /\bgetInvestments\b/);
    assert.doesNotMatch(pageSrc, /\bgetInvestmentLogs\b/);
    assert.doesNotMatch(pageSrc, /\bgetInvestmentCategories\b/);
    assert.match(pageSrc, /Event History/);
    assert.match(pageSrc, /historyModalHoldingId/);
    assert.match(pageSrc, /logModalHoldingId/);
    assert.match(pageSrc, /holdingFormError/);
    assert.match(pageSrc, /valid non-negative numeric Quantity \/ Units/);
    assert.match(pageSrc, /valid non-negative numeric share count/);
});

test('T27. PR 2 Responsive CSS Cascade Order & Test 19 Containment Regression', () => {
    const cssContent = fs.readFileSync(path.resolve('src/pages/InvestmentsPage.css'), 'utf-8');

    for (const cls of [
        '.inv-nav-tabs',
        '.inv-modal-wide',
        '.inv-history-table-wrapper',
        '.inv-history-card-list',
        '.inv-sync-pill.is-legacy',
        '.inv-legacy-notice-banner',
        '.inv-form-row.inv-form-row-pair'
    ]) {
        assert.ok(cssContent.includes(cls), `InvestmentsPage.css must define ${cls}`);
    }

    const modalBlocks = [...cssContent.matchAll(/\.inv-modal-(?:content|wide)(?:\.inv-modal-wide)?\s*\{([^}]+)\}/g)];
    assert.ok(modalBlocks.length > 0);
    for (const block of modalBlocks) {
        assert.doesNotMatch(block[1], /overflow-y:\s*auto/, 'Modal content/wide must never use overflow-y: auto');
    }

    const wideModalMatch = cssContent.match(/\.inv-modal-content\.inv-modal-wide\s*\{([^}]+)\}/);
    assert.ok(wideModalMatch, 'Expected .inv-modal-content.inv-modal-wide rule');
    const wideWidthMatch = wideModalMatch[1].match(
        /max-width:\s*min\((\d+)px,\s*calc\(100vw\s*-\s*[^)]+\)\)/
    );
    assert.ok(wideWidthMatch, '.inv-modal-wide must use responsive min(<px>, calc(100vw - ...)) width');
    assert.ok(Number(wideWidthMatch[1]) >= 1040, `.inv-modal-wide max-width must be >= 1040px (got ${wideWidthMatch[1]}px)`);
    assert.match(wideModalMatch[1], /overflow:\s*visible/);
    assert.match(wideModalMatch[1], /max-height:\s*none/);
    assert.match(wideModalMatch[1], /margin:\s*auto/);

    const media768Idx = cssContent.search(/@media\s*\(max-width:\s*768px\)/);
    const media540Idx = cssContent.search(/@media\s*\(max-width:\s*540px\)/);
    assert.ok(media768Idx > 0, '@media (max-width: 768px) must exist');
    assert.ok(media540Idx > media768Idx, '@media (max-width: 540px) must follow @media (max-width: 768px)');

    // P1-1 Cascade Order Gate: @media (max-width: 768px) MUST appear strictly AFTER all base rules it overrides
    const preMediaCss = cssContent.slice(0, media768Idx);
    assert.match(preMediaCss, /\.inv-history-subline\s*\{[^}]*white-space:\s*normal[^}]*overflow-wrap:\s*anywhere/s);
    assert.match(preMediaCss, /\.inv-history-note-text\s*\{[^}]*white-space:\s*normal[^}]*overflow-wrap:\s*anywhere/s);
    assert.match(
        preMediaCss,
        /\.inv-modal-wide\s+\.inv-history-table\s+th,\s*\.inv-modal-wide\s+\.inv-history-table\s+td\s*\{[^}]*padding-left:\s*0\.5rem/s
    );
    for (const overriddenSelector of [
        '.inv-history-table-wrapper',
        '.inv-history-card-list',
        '.inv-history-modal-header',
        '.inv-history-modal-body'
    ]) {
        const lastBaseIdx = preMediaCss.lastIndexOf(overriddenSelector);
        assert.ok(lastBaseIdx !== -1, `Expected base ${overriddenSelector} rule before @media (max-width: 768px)`);
        assert.ok(media768Idx > lastBaseIdx, `@media (max-width: 768px) must follow ${overriddenSelector} base rule`);
        assert.strictEqual(
            cssContent.slice(media768Idx, media540Idx).includes(overriddenSelector) ||
                cssContent.slice(media540Idx).includes(overriddenSelector),
            true,
            `Expected ${overriddenSelector} override inside responsive media queries`
        );
    }

    // Ensure no unconditional base rule for those selectors appears after @media (max-width: 768px) outside media blocks
    const post768To540 = cssContent.slice(media768Idx, media540Idx);
    const post540 = cssContent.slice(media540Idx);
    assert.match(
        post768To540,
        /\.inv-history-table-wrapper[\s\S]*?display:\s*none/,
        'Mobile <= 768px must hide .inv-history-table-wrapper in favor of .inv-history-card-list'
    );
    assert.match(
        post768To540,
        /\.inv-history-card-list[\s\S]*?display:\s*flex/,
        'Mobile <= 768px must display .inv-history-card-list'
    );
    assert.match(
        post540,
        /\.inv-form-row\.inv-form-row-pair\s+input[\s\S]*?padding:\s*0\.45rem\s+0\.55rem/,
        'Mobile <= 540px must tighten paired row input padding for date picker clearance'
    );
});

test('T28. Stage 4 Review Fixes: L2 Unit Preview Without Account Misdirection & Cash-Dividend Unit Delete Wording', () => {
    // P2-1: L2 edit calls formatInvestmentLogNetPreview with accountName: undefined, fee: 0, preserving unitPreviewText
    const l2Preview = formatInvestmentLogNetPreview({
        type: 'contribution',
        amount: 11000,
        fee: 0,
        accountName: undefined,
        quantityDelta: '0.0025',
        holdingSymbol: 'BTC',
        reinvestIntoValue: false
    });
    assert.strictEqual(l2Preview.hasAccount, false);
    assert.strictEqual(l2Preview.direction, 'none');
    assert.strictEqual(l2Preview.netAccountAmount, 0);
    assert.strictEqual(l2Preview.unitPreviewText, '+0.0025 BTC • Implied price: ₱4,400,000.00/BTC');

    // Nit 2: Cash dividend (non-DRIP) with unit reward must not say "reverses -0.0001 BTC"
    const holdingBtc = {
        id: 'h_btc',
        userId: 'u1',
        name: 'Bitcoin',
        symbol: 'BTC',
        categoryId: 'c1',
        categoryName: 'Crypto',
        institution: 'Coins.ph',
        totalInvested: 100000,
        currentValue: 130000,
        quantity: 0.03
    };
    const cashDivLog = {
        id: 'l_div_units',
        userId: 'u1',
        holdingId: 'h_btc',
        holdingName: 'Bitcoin',
        type: 'dividend',
        amount: 500,
        quantityDelta: 0.0001,
        reinvestIntoValue: false,
        date: new Date('2026-11-10T10:00:00Z')
    };
    const [projectedDiv] = projectInvestmentHistory([cashDivLog], [holdingBtc]);
    const divDeleteModel = buildInvestmentDeleteConfirmation(projectedDiv, holdingBtc);
    assert.ok(divDeleteModel.impactBullets.some(b => /removes 0\.0001 BTC from Bitcoin/i.test(b)));
    assert.ok(divDeleteModel.impactBullets.every(b => !/reverses -0\.0001/i.test(b)));
});
