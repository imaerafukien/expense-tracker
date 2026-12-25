/**
 * @purpose Unit, GAAP conservation, legacy-fixture (L1-L4), and source-contract test suite for
 *          AGE-65 / GitHub #82 (Expenses Paid by Someone / Contact-Funded Expenses).
 *
 * @primitive ContactFundedExpenseTestSuite (Domain: EXP)
 * @sideEffects Pure in-memory unit tests plus read-only source-contract file assertions.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
    PAID_BY_CONTACT_OPTION_PREFIX,
    formatPaidByContactOptionId,
    parsePaidByContactOptionId,
    formatPaidByAccountLabel,
    normalizeInlinePaidByContactName,
    isContactFundedExpense,
    isContactFundedExpenseDebt,
    formatContactFundedDebtNotes,
    planContactFundedExpenseUpdate,
} from '../src/utils/contactFundedExpense.ts';
import { buildAccountSelectOptions } from '../src/utils/accountHierarchy.ts';
import {
    assertDebtRecordDeletable,
    assertDebtRecordUpdateAllowed,
} from '../src/utils/escrowAccounting.ts';
import {
    isDraftRowUntouched,
    sanitizeDuplicateTransactionDraft,
    hydrateTransactionDraftRows,
    transitionDraftRowType,
    switchBorrowedDebtToContactExpense,
    validateDraftRow,
} from '../src/utils/validators.ts';
import {
    classifyTransactionCashFlow,
    summarizeOperatingCashFlow,
} from '../src/utils/categoryAggregation.ts';
import { projectSoaLedgerRow } from '../src/utils/ledgerProjection.ts';
import { matchesTransactionSearchQuery } from '../src/utils/categoryTree.ts';
import { buildNetWorthHistory } from '../src/utils/netWorthHistory.ts';

const baseAccounts = [
    { id: 'acc-gcash', userId: 'u1', name: 'GCash', type: 'ewallet', balance: 5000, currency: 'PHP' },
    { id: 'acc-bpi', userId: 'u1', name: 'BPI Savings', type: 'bank', balance: 15000, currency: 'PHP' },
];

const baseContacts = [
    { id: 'c-marven', userId: 'u1', name: 'Marven', category: 'Person', currentBalance: 0, isArchived: false },
    { id: 'c-alice', userId: 'u1', name: 'Alice', category: 'Person', currentBalance: -200, isArchived: false },
    { id: 'c-old', userId: 'u1', name: 'Old Friend', category: 'Person', currentBalance: 0, isArchived: true },
];

test('1. Codec & Options: contact:<id> codec, name normalization, and buildAccountSelectOptions', () => {
    assert.equal(PAID_BY_CONTACT_OPTION_PREFIX, 'contact:');
    assert.equal(formatPaidByContactOptionId('c-marven'), 'contact:c-marven');
    assert.equal(parsePaidByContactOptionId('contact:c-marven'), 'c-marven');
    assert.equal(parsePaidByContactOptionId('acc-gcash'), null);
    assert.equal(parsePaidByContactOptionId('contact:'), null);
    assert.equal(parsePaidByContactOptionId(null), null);

    assert.equal(formatPaidByAccountLabel('Marven'), 'Paid by Marven');
    assert.equal(formatPaidByAccountLabel('  '), 'Paid by Contact');
    assert.equal(formatPaidByAccountLabel(undefined), 'Paid by Contact');

    assert.equal(normalizeInlinePaidByContactName('Paid by  Marven'), 'Marven');
    assert.equal(normalizeInlinePaidByContactName('  PAID BY   Alice   Cruz  '), 'Alice Cruz');
    assert.equal(normalizeInlinePaidByContactName('Bob'), 'Bob');
    assert.equal(normalizeInlinePaidByContactName('Paid by'), '');
    assert.equal(normalizeInlinePaidByContactName('  Paid by  '), '');

    // Without includePaidByContacts, no contact options or header appear
    const withoutContacts = buildAccountSelectOptions(baseAccounts, {
        paidByContacts: baseContacts,
        includePaidByContacts: false,
    });
    assert.equal(withoutContacts.some(o => o.id === 'header-paid-by-contact'), false);
    assert.equal(withoutContacts.some(o => o.id.startsWith('contact:')), false);

    // With includePaidByContacts: true, active contacts appear, archived excluded unless pinned
    const withContacts = buildAccountSelectOptions(baseAccounts, {
        paidByContacts: baseContacts,
        includePaidByContacts: true,
    });
    const ids = withContacts.map(o => o.id);
    assert.equal(new Set(ids).size, ids.length, 'Option IDs must be unique');
    assert.ok(withContacts.some(o => o.id === 'header-paid-by-contact' && o.isHeader === true));
    const marvenOpt = withContacts.find(o => o.id === 'contact:c-marven');
    assert.ok(marvenOpt);
    assert.equal(marvenOpt.label, 'Paid by Marven');
    assert.equal(marvenOpt.sublabel, 'Person • A/P');
    assert.equal(marvenOpt.depth, 0);
    assert.equal(withContacts.some(o => o.id === 'contact:c-old'), false);

    // Pinned archived contact is preserved for edit continuity
    const withPinned = buildAccountSelectOptions(baseAccounts, {
        paidByContacts: baseContacts,
        includePaidByContacts: true,
        pinnedPaidByContact: { id: 'c-old', name: 'Old Friend', category: 'Person' },
    });
    assert.ok(withPinned.some(o => o.id === 'contact:c-old' && o.label === 'Paid by Old Friend'));
});

test('1b. Predicates & debt note formatting', () => {
    assert.equal(isContactFundedExpense({ type: 'expense', paidByContactId: 'c-marven' }), true);
    assert.equal(isContactFundedExpense({ type: 'income', paidByContactId: 'c-marven' }), false);
    assert.equal(isContactFundedExpense({ type: 'expense', paidByContactId: undefined }), false);
    assert.equal(isContactFundedExpense(null), false);

    assert.equal(isContactFundedExpenseDebt({ isExpensePaidByContact: true }), true);
    assert.equal(isContactFundedExpenseDebt({ isExpensePaidByContact: false }), false);
    assert.equal(isContactFundedExpenseDebt({ isExpensePaidByContact: undefined }), false);

    const note = formatContactFundedDebtNotes(
        { category: 'Transportation', merchant: 'Grab', transactionDetails: 'Airport ride', note: '' },
        'Marven'
    );
    assert.ok(note.includes('Transportation') || note.includes('Grab') || note.includes('Airport ride'));
});

test('4. Reconciliation (planContactFundedExpenseUpdate): unsettled edit, swap, settled locks, and Account <-> Contact flips', () => {
    const oldContactTx = {
        id: 'tx-1',
        userId: 'u1',
        type: 'expense',
        amount: 500,
        category: 'Transportation',
        account: 'Paid by Marven',
        paidByContactId: 'c-marven',
        paidByContactName: 'Marven',
        debtRecordId: 'debt-1',
        date: new Date('2026-06-01T00:00:00Z'),
    };
    const unsettledDebt = {
        id: 'debt-1',
        userId: 'u1',
        contactId: 'c-marven',
        contactName: 'Marven',
        transactionId: 'tx-1',
        isExpensePaidByContact: true,
        type: 'payable',
        amount: 500,
        amountSettled: 0,
        remainingAmount: 500,
        status: 'pending',
        createdAt: new Date('2026-06-01T00:00:00Z'),
    };

    // Unsettled amount edit (500 -> 650)
    const planAmtEdit = planContactFundedExpenseUpdate({
        oldTx: oldContactTx,
        updates: { amount: 650 },
        newType: 'expense',
        newAmount: 650,
        nextPaidByContactId: 'c-marven',
        resolvedPaidByContactName: 'Marven',
        linkedDebt: unsettledDebt,
    });
    assert.equal(planAmtEdit.mode, 'stay_contact_funded');
    assert.equal(planAmtEdit.debtAction, 'update');
    assert.equal(planAmtEdit.debtUpdates?.amount, 650);
    assert.equal(planAmtEdit.debtUpdates?.remainingAmount, 650);
    assert.equal(planAmtEdit.debtUpdates?.status, 'pending');
    assert.equal(planAmtEdit.contactDeltas['c-marven'], -150);

    // Unsettled contact swap (Marven -> Alice, 500 -> 400)
    const planSwap = planContactFundedExpenseUpdate({
        oldTx: oldContactTx,
        updates: { paidByContactId: 'c-alice', paidByContactName: 'Alice', amount: 400 },
        newType: 'expense',
        newAmount: 400,
        nextPaidByContactId: 'c-alice',
        resolvedPaidByContactName: 'Alice',
        linkedDebt: unsettledDebt,
    });
    assert.equal(planSwap.mode, 'stay_contact_funded');
    assert.equal(planSwap.debtAction, 'update');
    assert.equal(planSwap.debtUpdates?.contactId, 'c-alice');
    assert.equal(planSwap.debtUpdates?.contactName, 'Alice');
    assert.equal(planSwap.contactDeltas['c-marven'], 500);
    assert.equal(planSwap.contactDeltas['c-alice'], -400);

    // Partially settled debt (amountSettled = 200)
    const partialDebt = {
        ...unsettledDebt,
        amountSettled: 200,
        remainingAmount: 300,
        status: 'partial',
    };

    // Settled locks: block flip, swap, type change, amount < amountSettled - 0.005
    assert.throws(() => planContactFundedExpenseUpdate({
        oldTx: oldContactTx,
        updates: { paidByContactId: undefined, accountId: 'acc-gcash' },
        newType: 'expense',
        newAmount: 500,
        nextPaidByContactId: undefined,
        linkedDebt: partialDebt,
    }), /settled/i);

    assert.throws(() => planContactFundedExpenseUpdate({
        oldTx: oldContactTx,
        updates: { paidByContactId: 'c-alice' },
        newType: 'expense',
        newAmount: 500,
        nextPaidByContactId: 'c-alice',
        resolvedPaidByContactName: 'Alice',
        linkedDebt: partialDebt,
    }), /settle/i);

    assert.throws(() => planContactFundedExpenseUpdate({
        oldTx: oldContactTx,
        updates: { type: 'income' },
        newType: 'income',
        newAmount: 500,
        nextPaidByContactId: undefined,
        linkedDebt: partialDebt,
    }), /settle/i);

    assert.throws(() => planContactFundedExpenseUpdate({
        oldTx: oldContactTx,
        updates: { amount: 150 },
        newType: 'expense',
        newAmount: 150,
        nextPaidByContactId: 'c-marven',
        resolvedPaidByContactName: 'Marven',
        linkedDebt: partialDebt,
    }), /settled|already settled/i);

    // Settled allows 500 -> 600 (remaining 400, status partial, delta -100)
    const planSettledUp = planContactFundedExpenseUpdate({
        oldTx: oldContactTx,
        updates: { amount: 600 },
        newType: 'expense',
        newAmount: 600,
        nextPaidByContactId: 'c-marven',
        resolvedPaidByContactName: 'Marven',
        linkedDebt: partialDebt,
    });
    assert.equal(planSettledUp.debtUpdates?.remainingAmount, 400);
    assert.equal(planSettledUp.debtUpdates?.status, 'partial');
    assert.equal(planSettledUp.contactDeltas['c-marven'], -100);

    // Settled allows 500 -> 200 (remaining 0, status settled, delta +300)
    const planSettledExact = planContactFundedExpenseUpdate({
        oldTx: oldContactTx,
        updates: { amount: 200 },
        newType: 'expense',
        newAmount: 200,
        nextPaidByContactId: 'c-marven',
        resolvedPaidByContactName: 'Marven',
        linkedDebt: partialDebt,
    });
    assert.equal(planSettledExact.debtUpdates?.remainingAmount, 0);
    assert.equal(planSettledExact.debtUpdates?.status, 'settled');
    assert.equal(planSettledExact.contactDeltas['c-marven'], 300);

    // Unsettled Contact -> Account flip
    const planToAccount = planContactFundedExpenseUpdate({
        oldTx: oldContactTx,
        updates: { accountId: 'acc-gcash', account: 'GCash', paidByContactId: undefined, paidByContactName: undefined },
        newType: 'expense',
        newAmount: 500,
        nextPaidByContactId: undefined,
        linkedDebt: unsettledDebt,
    });
    assert.equal(planToAccount.mode, 'flip_contact_to_account');
    assert.equal(planToAccount.debtAction, 'delete');
    assert.equal(planToAccount.contactDeltas['c-marven'], 500);
    assert.equal(planToAccount.deletePaidByFields, true);
    assert.equal(planToAccount.deleteDebtRecordIdField, true);
    assert.equal(planToAccount.deleteAccountIdField, false);

    // Unsettled Account -> Contact flip
    const oldAccTx = {
        id: 'tx-2',
        userId: 'u1',
        type: 'expense',
        amount: 300,
        category: 'Food',
        account: 'GCash',
        accountId: 'acc-gcash',
        date: new Date('2026-06-01T00:00:00Z'),
    };
    const planToContact = planContactFundedExpenseUpdate({
        oldTx: oldAccTx,
        updates: { paidByContactId: 'c-marven', paidByContactName: 'Marven', accountId: undefined },
        newType: 'expense',
        newAmount: 300,
        nextPaidByContactId: 'c-marven',
        resolvedPaidByContactName: 'Marven',
        linkedDebt: null,
    });
    assert.equal(planToContact.mode, 'flip_account_to_contact');
    assert.equal(planToContact.debtAction, 'create');
    assert.equal(planToContact.contactDeltas['c-marven'], -300);
    assert.equal(planToContact.deleteAccountIdField, true);
    assert.equal(planToContact.debtCreatePayload?.isExpensePaidByContact, true);
    assert.equal(planToContact.debtCreatePayload?.type, 'payable');
    assert.equal(planToContact.debtCreatePayload?.contactId, 'c-marven');

    // Rejects nested isReceivable split on contact-funded expense
    assert.throws(() => planContactFundedExpenseUpdate({
        oldTx: oldAccTx,
        updates: {
            paidByContactId: 'c-marven',
            categorySplits: [
                { category: 'Food', amount: 200 },
                { category: 'Debt / Receivable', amount: 100, isReceivable: true, contactId: 'c-alice' },
            ],
        },
        newType: 'expense',
        newAmount: 300,
        nextPaidByContactId: 'c-marven',
        resolvedPaidByContactName: 'Marven',
        linkedDebt: null,
    }), /receivable|paid for someone/i);
});

test('5. Debt Guards & L3 Unlinked IOU Legacy Fixture', () => {
    const contactExpenseDebt = {
        id: 'debt-cf-1',
        contactId: 'c-marven',
        amount: 500,
        amountSettled: 0,
        isExpensePaidByContact: true,
        transactionId: 'tx-1',
        accountId: undefined,
    };

    // Blocks contactId, amount, accountId changes on contact-funded expense debt
    assert.throws(() => assertDebtRecordUpdateAllowed(contactExpenseDebt, { contactId: 'c-alice' }), /Home|expense/i);
    assert.throws(() => assertDebtRecordUpdateAllowed(contactExpenseDebt, { amount: 600 }), /Home|expense/i);
    assert.throws(() => assertDebtRecordUpdateAllowed(contactExpenseDebt, { accountId: 'acc-gcash' }), /Home|expense/i);
    // Permits metadata-only updates (empty financial changes)
    assert.doesNotThrow(() => assertDebtRecordUpdateAllowed(contactExpenseDebt, {}));
    // Direct delete blocked
    assert.throws(() => assertDebtRecordDeletable(contactExpenseDebt), /Home|expense/i);

    // L3 Legacy Fixture: Unlinked IOU (explicit === undefined assertions)
    const l3UnlinkedIou = {
        id: 'debt-l3',
        contactId: 'c-alice',
        amount: 400,
        amountSettled: 0,
        accountId: undefined,
        transactionId: undefined,
        isExpensePaidByContact: undefined,
        poolId: undefined,
        parentTransactionId: undefined,
    };
    assert.strictEqual(l3UnlinkedIou.isExpensePaidByContact, undefined);
    assert.strictEqual(l3UnlinkedIou.transactionId, undefined);
    assert.strictEqual(l3UnlinkedIou.accountId, undefined);
    assert.doesNotThrow(() => assertDebtRecordUpdateAllowed(l3UnlinkedIou, { amount: 450, contactId: 'c-marven' }));
    assert.doesNotThrow(() => assertDebtRecordDeletable(l3UnlinkedIou));
});

const baseCategories = [
    { id: 'cat-trans', userId: 'u1', name: 'Transportation', type: 'expense' },
    { id: 'cat-food', userId: 'u1', name: 'Food', type: 'expense' },
    { id: 'cat-sal', userId: 'u1', name: 'Salary', type: 'income' },
];

test('2. Hydration, Duplicate, Switch CTA, and Type Transition', () => {
    const contactFundedTx = {
        id: 'tx-cf-1',
        userId: 'u1',
        type: 'expense',
        amount: 500,
        category: 'Transportation',
        categoryId: 'cat-trans',
        account: 'Paid by Marven',
        paidByContactId: 'c-marven',
        paidByContactName: 'Marven',
        debtRecordId: 'debt-cf-1',
        date: new Date('2026-06-01T00:00:00Z'),
        categorySplits: [
            { id: 's1', category: 'Transportation', categoryId: 'cat-trans', amount: 300 },
            { id: 's2', category: 'Food', categoryId: 'cat-food', amount: 200 },
        ],
    };

    // Edit hydration preserves paidByContactId and does NOT fall back to defaultLeaf
    const [hydrated] = hydrateTransactionDraftRows({
        transactionToEdit: contactFundedTx,
        accounts: baseAccounts,
        categories: baseCategories,
        defaultLeaf: baseAccounts[0],
    });
    assert.equal(hydrated.type, 'expense');
    assert.equal(hydrated.paidByContactId, 'c-marven');
    assert.equal(hydrated.paidByContactName, 'Marven');
    assert.equal(hydrated.accountId, '');
    assert.equal(hydrated.account, 'Paid by Marven');
    assert.equal(isDraftRowUntouched(hydrated), false);

    // Untouched check returns false if only paidByContactId is set
    assert.equal(isDraftRowUntouched({
        rowId: 'r1',
        type: 'expense',
        amount: '',
        category: '',
        categoryId: '',
        account: 'Paid by Marven',
        accountId: '',
        paidByContactId: 'c-marven',
        paidByContactName: 'Marven',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        transactionDetails: '',
        note: '',
        date: '2026-06-01',
        errors: {},
    }), false);

    // Duplicate preserves paidByContactId / categorySplits & strips id / debtRecordId
    const dup = sanitizeDuplicateTransactionDraft(contactFundedTx);
    assert.equal(dup.paidByContactId, 'c-marven');
    assert.equal(dup.paidByContactName, 'Marven');
    assert.equal(dup.account, 'Paid by Marven');
    assert.equal(dup.accountId, undefined);
    assert.equal(dup.id, undefined);
    assert.equal(dup.debtRecordId, undefined);
    assert.equal(dup.categorySplits?.length, 2);

    // switchBorrowedDebtToContactExpense transfers contact & clears debt/account fields
    const borrowedRow = {
        rowId: 'r-debt',
        type: 'debt',
        debtType: 'payable',
        contactId: 'c-marven',
        contactName: 'Marven',
        amount: '500',
        category: 'Debt / Receivable',
        categoryId: '',
        account: 'GCash',
        accountId: 'acc-gcash',
        toAccount: '',
        toAccountId: '',
        merchant: 'Grab',
        transactionDetails: 'Borrowed from Marven',
        note: '',
        date: '2026-06-01',
        errors: {},
    };
    const switched = switchBorrowedDebtToContactExpense(borrowedRow, {
        categories: baseCategories,
        contacts: baseContacts,
    });
    assert.equal(switched.type, 'expense');
    assert.equal(switched.paidByContactId, 'c-marven');
    assert.equal(switched.paidByContactName, 'Marven');
    assert.equal(switched.account, 'Paid by Marven');
    assert.equal(switched.accountId, '');
    assert.equal(switched.contactId, undefined);
    assert.equal(switched.contactName, undefined);
    assert.equal(switched.debtType, undefined);
    assert.equal(switched.category, '');

    // transitionDraftRowType away from expense clears paidByContactId & restores defaultLeaf
    const transitioned = transitionDraftRowType(hydrated, 'income', {
        accounts: baseAccounts,
        categories: baseCategories,
        defaultLeaf: baseAccounts[0],
    });
    assert.equal(transitioned.type, 'income');
    assert.equal(transitioned.paidByContactId, undefined);
    assert.equal(transitioned.paidByContactName, undefined);
    assert.equal(transitioned.accountId, 'acc-gcash');
    assert.equal(transitioned.account, 'GCash');
});

test('3. Validation (validateDraftRow): contact-funded single/split, leaf guard, nested receivable block, settled lock, flip keys', () => {
    const baseCtx = {
        userId: 'u1',
        accounts: baseAccounts,
        categories: baseCategories,
        contacts: baseContacts,
        debtRecords: [],
    };

    // Single category contact-funded expense passes with accountId === undefined & debtType === undefined
    const singleRes = validateDraftRow({
        rowId: 'r1',
        type: 'expense',
        amount: '500',
        category: 'Transportation',
        categoryId: 'cat-trans',
        account: 'Paid by Marven',
        accountId: '',
        paidByContactId: 'c-marven',
        paidByContactName: 'Marven',
        toAccount: '',
        toAccountId: '',
        merchant: 'Grab',
        transactionDetails: '',
        note: '',
        date: '2026-06-01',
        errors: {},
    }, baseCtx);
    assert.equal(singleRes.isValid, true, JSON.stringify(singleRes.errors));
    assert.strictEqual(singleRes.sanitizedData?.accountId, undefined);
    assert.strictEqual(singleRes.sanitizedData?.debtType, undefined);
    assert.equal(singleRes.sanitizedData?.paidByContactId, 'c-marven');
    assert.equal(singleRes.sanitizedData?.paidByContactName, 'Marven');
    assert.equal(singleRes.sanitizedData?.account, 'Paid by Marven');

    // Multi-category own splits pass
    const multiRes = validateDraftRow({
        rowId: 'r2',
        type: 'expense',
        amount: '500',
        category: '',
        categoryId: '',
        account: 'Paid by Marven',
        accountId: '',
        paidByContactId: 'c-marven',
        paidByContactName: 'Marven',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        transactionDetails: '',
        note: '',
        date: '2026-06-01',
        errors: {},
        isSplitExpanded: true,
        splits: [
            { id: 's1', category: 'Transportation', categoryId: 'cat-trans', amount: '300', isReceivable: false },
            { id: 's2', category: 'Food', categoryId: 'cat-food', amount: '200', isReceivable: false },
        ],
    }, baseCtx);
    assert.equal(multiRes.isValid, true, JSON.stringify(multiRes.errors));
    assert.equal(multiRes.sanitizedData?.categorySplits?.length, 2);

    // Leaf-account enforcement still applies when paidByContactId is absent
    const missingAccRes = validateDraftRow({
        rowId: 'r3',
        type: 'expense',
        amount: '500',
        category: 'Food',
        categoryId: 'cat-food',
        account: '',
        accountId: '',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        transactionDetails: '',
        note: '',
        date: '2026-06-01',
        errors: {},
    }, baseCtx);
    assert.equal(missingAccRes.isValid, false);
    assert.ok(missingAccRes.errors.account);

    // Rejects nested isReceivable: true split on contact-funded expense
    const nestedRecRes = validateDraftRow({
        rowId: 'r4',
        type: 'expense',
        amount: '500',
        category: 'Food',
        categoryId: 'cat-food',
        account: 'Paid by Marven',
        accountId: '',
        paidByContactId: 'c-marven',
        paidByContactName: 'Marven',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        transactionDetails: '',
        note: '',
        date: '2026-06-01',
        errors: {},
        isSplitExpanded: true,
        splits: [
            { id: 's1', category: 'Food', categoryId: 'cat-food', amount: '300', isReceivable: false },
            { id: 's2', category: 'Account Receivable', amount: '200', isReceivable: true, contactId: 'c-alice' },
        ],
    }, baseCtx);
    assert.equal(nestedRecRes.isValid, false);
    assert.ok(nestedRecRes.errors.splits);

    // Settled edit: rejects amount < amountSettled - 0.005, allows amount >= amountSettled
    const settledDebt = {
        id: 'debt-cf-1',
        userId: 'u1',
        contactId: 'c-marven',
        contactName: 'Marven',
        isExpensePaidByContact: true,
        type: 'payable',
        amount: 500,
        amountSettled: 200,
        remainingAmount: 300,
        status: 'partial',
        createdAt: new Date('2026-06-01T00:00:00Z'),
    };
    const origContactTx = {
        id: 'tx-cf-1',
        userId: 'u1',
        type: 'expense',
        amount: 500,
        category: 'Transportation',
        categoryId: 'cat-trans',
        account: 'Paid by Marven',
        paidByContactId: 'c-marven',
        paidByContactName: 'Marven',
        debtRecordId: 'debt-cf-1',
        date: new Date('2026-06-01T00:00:00Z'),
    };
    const settledCtx = {
        ...baseCtx,
        debtRecords: [settledDebt],
        isEditMode: true,
        originalTransaction: origContactTx,
    };

    const tooLowRes = validateDraftRow({
        rowId: 'tx-cf-1',
        type: 'expense',
        amount: '150',
        category: 'Transportation',
        categoryId: 'cat-trans',
        account: 'Paid by Marven',
        accountId: '',
        paidByContactId: 'c-marven',
        paidByContactName: 'Marven',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        transactionDetails: '',
        note: '',
        date: '2026-06-01',
        errors: {},
    }, settledCtx);
    assert.equal(tooLowRes.isValid, false);
    assert.ok(tooLowRes.errors.amount);

    const okHigherRes = validateDraftRow({
        rowId: 'tx-cf-1',
        type: 'expense',
        amount: '600',
        category: 'Transportation',
        categoryId: 'cat-trans',
        account: 'Paid by Marven',
        accountId: '',
        paidByContactId: 'c-marven',
        paidByContactName: 'Marven',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        transactionDetails: '',
        note: '',
        date: '2026-06-01',
        errors: {},
    }, settledCtx);
    assert.equal(okHigherRes.isValid, true, JSON.stringify(okHigherRes.errors));

    // Unsettled flip Contact -> Account emits paired undefined paidByContactId/paidByContactName keys
    const unsettledCtx = {
        ...baseCtx,
        debtRecords: [{ ...settledDebt, amountSettled: 0, remainingAmount: 500, status: 'pending' }],
        isEditMode: true,
        originalTransaction: origContactTx,
    };
    const flipBackRes = validateDraftRow({
        rowId: 'tx-cf-1',
        type: 'expense',
        amount: '500',
        category: 'Transportation',
        categoryId: 'cat-trans',
        account: 'GCash',
        accountId: 'acc-gcash',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        transactionDetails: '',
        note: '',
        date: '2026-06-01',
        errors: {},
    }, unsettledCtx);
    assert.equal(flipBackRes.isValid, true, JSON.stringify(flipBackRes.errors));
    assert.equal('paidByContactId' in flipBackRes.sanitizedData, true);
    assert.strictEqual(flipBackRes.sanitizedData?.paidByContactId, undefined);
    assert.equal('paidByContactName' in flipBackRes.sanitizedData, true);
    assert.strictEqual(flipBackRes.sanitizedData?.paidByContactName, undefined);

    // P1-1: Contact-Funded -> Transfer (1-to-1 & Split) emits paired undefined paidByContact* keys & transitions cleanly in planner
    const unsettledLinkedDebt = {
        ...settledDebt,
        amountSettled: 0,
        remainingAmount: 500,
        status: 'pending',
    };
    const toTransferRes = validateDraftRow({
        rowId: 'tx-cf-1',
        type: 'transfer',
        amount: '500',
        category: 'Transfer',
        categoryId: '',
        account: 'GCash',
        accountId: 'acc-gcash',
        toAccount: 'BPI Savings',
        toAccountId: 'acc-bpi',
        merchant: '',
        transactionDetails: '',
        note: '',
        date: '2026-06-01',
        errors: {},
    }, unsettledCtx);
    assert.equal(toTransferRes.isValid, true, JSON.stringify(toTransferRes.errors));
    assert.equal('paidByContactId' in toTransferRes.sanitizedData, true);
    assert.strictEqual(toTransferRes.sanitizedData?.paidByContactId, undefined);
    assert.equal('paidByContactName' in toTransferRes.sanitizedData, true);
    assert.strictEqual(toTransferRes.sanitizedData?.paidByContactName, undefined);

    const transferPlan = planContactFundedExpenseUpdate({
        oldTx: origContactTx,
        updates: toTransferRes.sanitizedData,
        newType: toTransferRes.sanitizedData.type,
        newAmount: toTransferRes.sanitizedData.amount,
        nextPaidByContactId: 'paidByContactId' in toTransferRes.sanitizedData
            ? (toTransferRes.sanitizedData.paidByContactId || undefined)
            : origContactTx.paidByContactId,
        resolvedPaidByContactName: toTransferRes.sanitizedData.paidByContactName,
        linkedDebt: unsettledLinkedDebt,
    });
    assert.equal(transferPlan.mode, 'flip_contact_to_account');
    assert.equal(transferPlan.debtAction, 'delete');
    assert.equal(transferPlan.deletePaidByFields, true);
    assert.equal(transferPlan.deleteDebtRecordIdField, true);
    assert.deepEqual(transferPlan.contactDeltas, { 'c-marven': 500 });

    const toSplitTransferRes = validateDraftRow({
        rowId: 'tx-cf-1',
        type: 'transfer',
        amount: '500',
        category: 'Transfer',
        categoryId: '',
        account: 'GCash',
        accountId: 'acc-gcash',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        transactionDetails: '',
        note: '',
        date: '2026-06-01',
        errors: {},
        isSplitExpanded: true,
        splits: [
            { id: 'st1', category: 'Transfer', amount: '500', toAccount: 'BPI Savings', toAccountId: 'acc-bpi' },
        ],
    }, unsettledCtx);
    assert.equal(toSplitTransferRes.isValid, true, JSON.stringify(toSplitTransferRes.errors));
    assert.equal('paidByContactId' in toSplitTransferRes.sanitizedData, true);
    assert.strictEqual(toSplitTransferRes.sanitizedData?.paidByContactId, undefined);
    assert.equal('paidByContactName' in toSplitTransferRes.sanitizedData, true);
    assert.strictEqual(toSplitTransferRes.sanitizedData?.paidByContactName, undefined);

    // P1-1: Contact-Funded -> Debt (Borrowed / payable) clears paidByContact* and omits contact-funded debtRecordId
    const toDebtBorrowedRes = validateDraftRow({
        rowId: 'tx-cf-1',
        type: 'debt',
        debtType: 'payable',
        amount: '500',
        category: 'Debt / Receivable',
        categoryId: '',
        contactId: 'c-alice',
        contactName: 'Alice',
        account: 'GCash',
        accountId: 'acc-gcash',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        transactionDetails: '',
        note: '',
        date: '2026-06-01',
        errors: {},
    }, unsettledCtx);
    assert.equal(toDebtBorrowedRes.isValid, true, JSON.stringify(toDebtBorrowedRes.errors));
    assert.equal(toDebtBorrowedRes.sanitizedData?.type, 'income');
    assert.equal('paidByContactId' in toDebtBorrowedRes.sanitizedData, true);
    assert.strictEqual(toDebtBorrowedRes.sanitizedData?.paidByContactId, undefined);
    assert.equal('paidByContactName' in toDebtBorrowedRes.sanitizedData, true);
    assert.strictEqual(toDebtBorrowedRes.sanitizedData?.paidByContactName, undefined);
    assert.strictEqual(toDebtBorrowedRes.sanitizedData?.debtRecordId, undefined);

    const debtBorrowedPlan = planContactFundedExpenseUpdate({
        oldTx: origContactTx,
        updates: toDebtBorrowedRes.sanitizedData,
        newType: toDebtBorrowedRes.sanitizedData.type,
        newAmount: toDebtBorrowedRes.sanitizedData.amount,
        nextPaidByContactId: 'paidByContactId' in toDebtBorrowedRes.sanitizedData
            ? (toDebtBorrowedRes.sanitizedData.paidByContactId || undefined)
            : origContactTx.paidByContactId,
        resolvedPaidByContactName: toDebtBorrowedRes.sanitizedData.paidByContactName,
        linkedDebt: unsettledLinkedDebt,
    });
    assert.equal(debtBorrowedPlan.mode, 'flip_contact_to_account');
    assert.equal(debtBorrowedPlan.debtAction, 'delete');
    assert.equal(debtBorrowedPlan.deletePaidByFields, true);
    assert.deepEqual(debtBorrowedPlan.contactDeltas, { 'c-marven': 500 });

    // P1-1: Contact-Funded -> Debt (Lent / receivable, canonical type='expense') clears paidByContact* & debtRecordId (no hybrid zombie)
    const toDebtLentRes = validateDraftRow({
        rowId: 'tx-cf-1',
        type: 'debt',
        debtType: 'receivable',
        amount: '500',
        category: 'Debt / Receivable',
        categoryId: '',
        contactId: 'c-alice',
        contactName: 'Alice',
        account: 'GCash',
        accountId: 'acc-gcash',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        transactionDetails: '',
        note: '',
        date: '2026-06-01',
        errors: {},
    }, unsettledCtx);
    assert.equal(toDebtLentRes.isValid, true, JSON.stringify(toDebtLentRes.errors));
    assert.equal(toDebtLentRes.sanitizedData?.type, 'expense');
    assert.equal('paidByContactId' in toDebtLentRes.sanitizedData, true);
    assert.strictEqual(toDebtLentRes.sanitizedData?.paidByContactId, undefined);
    assert.equal('paidByContactName' in toDebtLentRes.sanitizedData, true);
    assert.strictEqual(toDebtLentRes.sanitizedData?.paidByContactName, undefined);
    assert.strictEqual(toDebtLentRes.sanitizedData?.debtRecordId, undefined);

    const debtLentPlan = planContactFundedExpenseUpdate({
        oldTx: origContactTx,
        updates: toDebtLentRes.sanitizedData,
        newType: toDebtLentRes.sanitizedData.type,
        newAmount: toDebtLentRes.sanitizedData.amount,
        nextPaidByContactId: 'paidByContactId' in toDebtLentRes.sanitizedData
            ? (toDebtLentRes.sanitizedData.paidByContactId || undefined)
            : origContactTx.paidByContactId,
        resolvedPaidByContactName: toDebtLentRes.sanitizedData.paidByContactName,
        linkedDebt: unsettledLinkedDebt,
    });
    assert.equal(debtLentPlan.mode, 'flip_contact_to_account');
    assert.equal(debtLentPlan.debtAction, 'delete');
    assert.equal(debtLentPlan.deletePaidByFields, true);
    assert.equal(debtLentPlan.deleteDebtRecordIdField, true);
    assert.deepEqual(debtLentPlan.contactDeltas, { 'c-marven': 500 });
});

test('7. Legacy Fixtures L1, L2, L4 (explicit === undefined assertions)', () => {
    // L1: Account Expense
    const l1AccountExpense = {
        id: 'tx-l1',
        userId: 'u1',
        type: 'expense',
        amount: 250,
        category: 'Food',
        categoryId: 'cat-food',
        account: 'GCash',
        accountId: 'acc-gcash',
        paidByContactId: undefined,
        paidByContactName: undefined,
        debtRecordId: undefined,
        date: new Date('2026-06-01T00:00:00Z'),
    };
    assert.strictEqual(l1AccountExpense.paidByContactId, undefined);
    assert.strictEqual(l1AccountExpense.paidByContactName, undefined);
    assert.strictEqual(l1AccountExpense.debtRecordId, undefined);
    assert.equal(isContactFundedExpense(l1AccountExpense), false);
    const l1Dup = sanitizeDuplicateTransactionDraft(l1AccountExpense);
    assert.strictEqual(l1Dup.paidByContactId, undefined);
    assert.equal(l1Dup.accountId, 'acc-gcash');

    // L2: Whole Cash Debt
    const l2WholeDebt = {
        id: 'tx-l2',
        userId: 'u1',
        type: 'income',
        amount: 1000,
        category: 'Debt / Receivable',
        debtType: 'payable',
        contactId: 'c-marven',
        contactName: 'Marven',
        account: 'GCash',
        accountId: 'acc-gcash',
        debtRecordId: 'debt-l2',
        paidByContactId: undefined,
        date: new Date('2026-06-01T00:00:00Z'),
    };
    assert.strictEqual(l2WholeDebt.paidByContactId, undefined);
    assert.equal(isContactFundedExpense(l2WholeDebt), false);
    const l2Dup = sanitizeDuplicateTransactionDraft(l2WholeDebt);
    assert.equal(l2Dup.debtType, 'payable');
    assert.equal(l2Dup.contactId, 'c-marven');
    assert.strictEqual(l2Dup.debtRecordId, undefined);
    assert.strictEqual(l2Dup.paidByContactId, undefined);

    // L4: Legacy Split (itemizedBreakdown)
    const l4LegacySplit = {
        id: 'tx-l4',
        userId: 'u1',
        type: 'expense',
        amount: 600,
        category: 'Food',
        account: 'GCash',
        accountId: 'acc-gcash',
        linkedDebtRecordIds: ['debt-l4-1'],
        paidByContactId: undefined,
        itemizedBreakdown: [
            { name: 'Ramen', amount: 400, category: 'Food', isReceivable: false },
            { name: 'Friend Share', amount: 200, category: 'Account Receivable', isReceivable: true, assignedContactId: 'c-alice', assignedContactName: 'Alice' },
        ],
        date: new Date('2026-06-01T00:00:00Z'),
    };
    assert.strictEqual(l4LegacySplit.paidByContactId, undefined);
    assert.equal(isContactFundedExpense(l4LegacySplit), false);
    const l4Dup = sanitizeDuplicateTransactionDraft(l4LegacySplit);
    assert.equal(l4Dup.categorySplits?.length, 2);
    assert.strictEqual(l4Dup.paidByContactId, undefined);
    assert.strictEqual(l4Dup.debtRecordId, undefined);
});

test('6. GAAP & Net Worth Conservation, SOA Projection, and Search Query', () => {
    const day1Date = new Date('2026-06-01T10:00:00Z');
    const day5Date = new Date('2026-06-05T10:00:00Z');

    const day1Tx = {
        id: 'tx-day1',
        userId: 'u1',
        type: 'expense',
        amount: 500,
        category: 'Transportation',
        categoryId: 'cat-trans',
        account: 'Paid by Marven',
        paidByContactId: 'c-marven',
        paidByContactName: 'Marven',
        debtRecordId: 'debt-day1',
        merchant: 'Grab',
        date: day1Date,
    };
    const day5RepaymentTx = {
        id: 'tx-day5',
        userId: 'u1',
        type: 'expense',
        amount: 500,
        category: 'Debt Repayment',
        account: 'GCash',
        accountId: 'acc-gcash',
        debtRecordId: 'debt-day1',
        debtPaymentId: 'pay-day5',
        contactId: 'c-marven',
        contactName: 'Marven',
        debtType: 'payable',
        date: day5Date,
    };

    // Day-1 classification
    const c1 = classifyTransactionCashFlow(day1Tx);
    assert.equal(c1.isOperating, true);
    assert.equal(c1.operatingExpense, 500);
    assert.equal(c1.nonCashPayableExpense, 500);

    // Day-1 summary: operatingExpense = 500, nonCashPayableExpenses = 500, netCashFlow = 0
    const sDay1 = summarizeOperatingCashFlow([day1Tx]);
    assert.equal(sDay1.operatingExpense, 500);
    assert.equal(sDay1.nonCashPayableExpenses, 500);
    assert.equal(sDay1.netSavings, -500);
    assert.equal(sDay1.netCashFlow, 0);

    // Day-1 + Day-5 cumulative: operatingExpense still 500 (zero double-count), netCashFlow = -500
    const sBoth = summarizeOperatingCashFlow([day1Tx, day5RepaymentTx]);
    assert.equal(sBoth.operatingExpense, 500);
    assert.equal(sBoth.nonCashPayableExpenses, 500);
    assert.equal(sBoth.debtRepaymentsOutflows, 500);
    assert.equal(sBoth.netCashFlow, -500);

    // Net Worth Conservation via buildNetWorthHistory (daily):
    // Before Day 1 (May 31): GCash = 5000, Marven A/P = 0 => NetWorth = 5000
    // Day 1 (Jun 1): GCash = 5000, Marven A/P = -500 => NetWorth = 4500 (Delta = -500)
    // Day 5 (Jun 5): GCash = 4500, Marven A/P = 0 => NetWorth = 4500 (Delta = 0)
    const nwResult = buildNetWorthHistory({
        accounts: [{ id: 'acc-gcash', userId: 'u1', name: 'GCash', type: 'ewallet', balance: 4500, currency: 'PHP' }],
        contacts: [{ id: 'c-marven', userId: 'u1', name: 'Marven', currentBalance: 0 }],
        transactions: [day1Tx, day5RepaymentTx],
        debtRecords: [{
            id: 'debt-day1',
            userId: 'u1',
            contactId: 'c-marven',
            contactName: 'Marven',
            transactionId: 'tx-day1',
            isExpensePaidByContact: true,
            type: 'payable',
            amount: 500,
            amountSettled: 500,
            remainingAmount: 0,
            status: 'settled',
            date: day1Date,
            createdAt: day1Date,
        }],
        debtPayments: [{
            id: 'pay-day5',
            userId: 'u1',
            debtRecordId: 'debt-day1',
            contactId: 'c-marven',
            amount: 500,
            accountId: 'acc-gcash',
            accountName: 'GCash',
            transactionId: 'tx-day5',
            date: day5Date,
        }],
        investments: [],
        investmentLogs: [],
        subscriptionPools: [],
        escrowEntries: [],
        granularity: 'daily',
        horizon: '3M',
        now: new Date('2026-06-05T23:59:59Z'),
    });
    const pMay31 = nwResult.points.find(p => p.key === '2026-05-31');
    const pJun01 = nwResult.points.find(p => p.key === '2026-06-01');
    const pJun05 = nwResult.points.find(p => p.key === '2026-06-05');
    assert.ok(pMay31 && pJun01 && pJun05);
    assert.equal(pMay31.netWorth, 5000);
    assert.equal(pJun01.netWorth, 4500);
    assert.equal(pJun05.netWorth, 4500);

    // SOA Projection
    const soaRow = projectSoaLedgerRow(day1Tx, 0, baseCategories);
    assert.equal(soaRow.accountsLabel, 'Paid by Marven');
    assert.equal(soaRow.isContactFunded, true);
    assert.equal(soaRow.badges.contactFundedBadgeLabel, 'A/P');

    // FormulaBar search query matches paidByContactName even if account label differed
    assert.equal(matchesTransactionSearchQuery({
        ...day1Tx,
        account: 'Custom Label',
        paidByContactName: 'Marven',
    }, 'marven', baseCategories), true);
});

test('8a. Source Contracts (Persistence): debts.ts guard & transactions.ts paired deleteField()', () => {
    const debtsSrc = fs.readFileSync(path.resolve('src/firebase/debts.ts'), 'utf8');
    assert.match(debtsSrc, /!isContactFundedExpenseDebt\(debt\)/, 'debts.ts must skip account/tx rewrite for contact-funded expense debts');

    const txSrc = fs.readFileSync(path.resolve('src/firebase/transactions.ts'), 'utf8');
    assert.match(txSrc, /planContactFundedExpenseUpdate/, 'transactions.ts must delegate update/flip reconciliation to planContactFundedExpenseUpdate');
    assert.match(txSrc, /rawPayload\.paidByContactId\s*=\s*deleteField\(\)/, 'transactions.ts must clear paidByContactId via deleteField()');
    assert.match(txSrc, /rawPayload\.paidByContactName\s*=\s*deleteField\(\)/, 'transactions.ts must clear paidByContactName via deleteField()');
    assert.match(txSrc, /rawPayload\.accountId\s*=\s*deleteField\(\)/, 'transactions.ts must clear accountId via deleteField() on Account->Contact flip');
    assert.match(txSrc, /data\.paidByContactId/, 'transactions.ts deleteTransaction must include data.paidByContactId fallback');
    // P1-1 defense-in-depth in updateTransaction: force nextPaidByContactId = undefined on non-expense / Debt / Receivable transitions
    assert.match(
        txSrc,
        /newType\s*!==\s*'expense'\s*\|\|\s*updates\.category\s*===\s*'Debt \/ Receivable'\s*\|\|\s*updates\.debtType\s*!==\s*undefined/,
        'transactions.ts must force nextPaidByContactId = undefined when transitioning to non-expense or Debt / Receivable'
    );
    // P1-2: guard whole-debt debtRecordId deleteField() against contactFundedPlan.debtAction === 'create'
    assert.match(
        txSrc,
        /if\s*\(\s*contactFundedPlan\.debtAction\s*!==\s*'create'\s*\)\s*\{\s*rawPayload\.debtRecordId\s*=\s*deleteField\(\);/,
        'transactions.ts must guard whole-debt rawPayload.debtRecordId = deleteField() when contactFundedPlan.debtAction === create'
    );
    // P1-2: clear stale oldTx.debtType / contactId / contactName with deleteField() when transitioning to contact-funded
    const cfApplyIdx = txSrc.indexOf("contactFundedPlan.mode === 'stay_contact_funded' || contactFundedPlan.mode === 'flip_account_to_contact'");
    assert.ok(cfApplyIdx !== -1, 'Expected contact-funded apply block in transactions.ts');
    const cfApplySlice = txSrc.slice(cfApplyIdx, cfApplyIdx + 1200);
    assert.match(cfApplySlice, /rawPayload\.debtType\s*=\s*deleteField\(\)/, 'transactions.ts must clear stale debtType via deleteField() on transition to contact-funded');
    assert.match(cfApplySlice, /rawPayload\.contactId\s*=\s*deleteField\(\)/, 'transactions.ts must clear stale contactId via deleteField() on transition to contact-funded');
    assert.match(cfApplySlice, /rawPayload\.contactName\s*=\s*deleteField\(\)/, 'transactions.ts must clear stale contactName via deleteField() on transition to contact-funded');
});

test('8b. Source Contracts (UI Modal-Combobox Seam): Escape guard & handleCreatePaidByContactInline throw', () => {
    const modalSrc = fs.readFileSync(path.resolve('src/components/AddTransactionModal.tsx'), 'utf8');
    assert.match(
        modalSrc,
        /if\s*\(\s*e\.key\s*===\s*'Escape'\s*&&\s*!e\.defaultPrevented\s*&&\s*!isSubmitting\s*\)/,
        'AddTransactionModal must guard Escape with !e.defaultPrevented && !isSubmitting'
    );
    assert.match(
        modalSrc,
        /handleCreatePaidByContactInline/,
        'AddTransactionModal must define handleCreatePaidByContactInline for Expense Combobox onCreate'
    );
    const fnStart = modalSrc.indexOf('const handleCreatePaidByContactInline');
    assert.ok(fnStart !== -1, 'Expected const handleCreatePaidByContactInline definition');
    const fnSlice = modalSrc.slice(fnStart, fnStart + 1400);
    assert.match(fnSlice, /throw\s+new\s+Error/, 'handleCreatePaidByContactInline must throw Error on validation/auth failures (never return undefined silently)');
    assert.match(fnSlice, /catch\s*\([^)]*\)\s*\{[^}]*throw\s+/, 'handleCreatePaidByContactInline must rethrow Firestore errors');

    // P2-1: settled contact-funded expense must allow Split toggle and avoid whole-debt locked tooltip
    const splitFnStart = modalSrc.indexOf('const handleToggleSplit = useCallback');
    assert.ok(splitFnStart !== -1, 'Expected handleToggleSplit definition in AddTransactionModal.tsx');
    const splitFnSlice = modalSrc.slice(splitFnStart, splitFnStart + 900);
    assert.match(
        splitFnSlice,
        /!isContactFundedExpense\(transactionToEdit\)/,
        'handleToggleSplit must exempt contact-funded expenses from whole-debt settlement lock'
    );
    assert.match(
        modalSrc,
        /!row\.isSplitExpanded\s*&&\s*isSettledWholeDebt\s*&&\s*!isSettledContactFundedExpense\s*\n\s*\?\s*'Cannot split a debt transaction that already has recorded settlements\.'/,
        'Split toggle tooltip must not show whole-debt settlement lock text for settled contact-funded expenses'
    );
});
