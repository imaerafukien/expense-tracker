/**
 * @purpose TDD test suite for AGE-58 / GitHub #68: 4-mode split Transaction Details & Notes
 *          validation and Firestore undefined stripping, expandable SOA split sub-row projection
 *          (with zero GAAP operating double-counting), FormulaBar split search matching, and
 *          M1 backward-compatibility across L1-L3 legacy + M1 modern split fixtures.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createEmptyDraftRow,
    hydrateTransactionDraftRows,
    sanitizeDuplicateTransactionDraft,
    validateDraftRow
} from '../src/utils/validators.ts';
import { cleanFirestoreData, getTransactionAccountDeltas } from '../src/firebase/helpers.ts';
import { projectSoaLedgerRow, projectSoaSplitSubRows } from '../src/utils/ledgerProjection.ts';
import { summarizeOperatingCashFlow } from '../src/utils/categoryAggregation.ts';
import { matchesCategorySearchQuery, matchesTransactionSearchQuery } from '../src/utils/categoryTree.ts';
import { planSplitDebtReconciliation } from '../src/utils/splitDebtReconciliation.ts';

const ACCOUNTS = [
    { id: 'acc_wallet', name: 'Wallet', type: 'wallet', balance: 5000, isDefault: true },
    { id: 'acc_bpi', name: 'BPI Checking', type: 'bank', balance: 15000 },
    { id: 'acc_gcash', name: 'GCash', type: 'wallet', balance: 4000 }
];

const CATEGORIES = [
    { id: 'cat_food', name: 'Food & Drinks', type: 'expense', color: '#ff7b72', parentCategoryId: null },
    { id: 'cat_rest', name: 'Restaurants', type: 'expense', color: '#ffa657', parentCategoryId: 'cat_food' },
    { id: 'cat_coffee', name: 'Coffee', type: 'expense', color: '#d29922', parentCategoryId: 'cat_rest' },
    { id: 'cat_sup', name: 'Supplies', type: 'expense', color: '#58a6ff', parentCategoryId: null },
    { id: 'cat_sal', name: 'Consulting', type: 'income', color: '#3fb950', parentCategoryId: null },
    { id: 'cat_bonus', name: 'Bonus', type: 'income', color: '#56d364', parentCategoryId: null }
];

const CONTACTS = [
    { id: 'c_alex', name: 'Alex', currentBalance: 0 },
    { id: 'c_bea', name: 'Bea', currentBalance: 0 }
];

const BASE_CTX = {
    userId: 'u_1',
    accounts: ACCOUNTS,
    categories: CATEGORIES,
    contacts: CONTACTS,
    debtRecords: []
};

test('1. validateDraftRow — Trims & caps (255) split transactionDetails & notes across all 4 modes; cleanFirestoreData strips blanks', () => {
    const longDetails = `  ${'D'.repeat(270)}  `;
    const longNotes = `  ${'N'.repeat(270)}  `;

    // Expense (personal + receivable)
    const expRow = {
        ...createEmptyDraftRow('2026-12-10', 'acc_wallet', 'Wallet'),
        type: 'expense',
        amount: '500',
        isSplitExpanded: true,
        splits: [
            {
                id: 's1',
                category: 'Coffee',
                categoryId: 'cat_coffee',
                amount: '300',
                transactionDetails: longDetails,
                notes: '   ',
                isReceivable: false
            },
            {
                id: 's2',
                category: 'Account Receivable',
                amount: '200',
                transactionDetails: '  Hotel Room  ',
                notes: longNotes,
                isReceivable: true,
                contactId: 'c_alex',
                contactName: 'Alex'
            }
        ]
    };
    const expRes = validateDraftRow(expRow, BASE_CTX);
    assert.strictEqual(expRes.isValid, true, JSON.stringify(expRes.errors));
    assert.strictEqual(expRes.sanitizedData.categorySplits[0].transactionDetails.length, 255);
    assert.strictEqual(expRes.sanitizedData.categorySplits[0].notes, undefined);
    assert.strictEqual(expRes.sanitizedData.categorySplits[1].transactionDetails, 'Hotel Room');
    assert.strictEqual(expRes.sanitizedData.categorySplits[1].notes.length, 255);
    const cleanedExp = cleanFirestoreData(expRes.sanitizedData);
    assert.strictEqual('notes' in cleanedExp.categorySplits[0], false);

    // Income
    const incRow = {
        ...createEmptyDraftRow('2026-12-10', 'acc_bpi', 'BPI Checking'),
        type: 'income',
        amount: '1000',
        isSplitExpanded: true,
        splits: [
            {
                id: 'i1',
                category: 'Consulting',
                categoryId: 'cat_sal',
                amount: '700',
                transactionDetails: '  Sprint Retainer  ',
                notes: '  Client A  ',
                isReceivable: false
            },
            {
                id: 'i2',
                category: 'Bonus',
                categoryId: 'cat_bonus',
                amount: '300',
                transactionDetails: '  ',
                notes: '',
                isReceivable: false
            }
        ]
    };
    const incRes = validateDraftRow(incRow, BASE_CTX);
    assert.strictEqual(incRes.isValid, true, JSON.stringify(incRes.errors));
    assert.strictEqual(incRes.sanitizedData.categorySplits[0].transactionDetails, 'Sprint Retainer');
    assert.strictEqual(incRes.sanitizedData.categorySplits[0].notes, 'Client A');
    assert.strictEqual(incRes.sanitizedData.categorySplits[1].transactionDetails, undefined);
    assert.strictEqual(incRes.sanitizedData.categorySplits[1].notes, undefined);

    // Transfer
    const trRow = {
        ...createEmptyDraftRow('2026-12-10', 'acc_bpi', 'BPI Checking'),
        type: 'transfer',
        amount: '900',
        isSplitExpanded: true,
        splits: [
            {
                id: 't1',
                category: 'Transfer',
                amount: '500',
                toAccountId: 'acc_wallet',
                toAccount: 'Wallet',
                transactionDetails: '  Cash Top-up  ',
                notes: '  Weekly allowance  ',
                isReceivable: false
            },
            {
                id: 't2',
                category: 'Transfer',
                amount: '400',
                toAccountId: 'acc_gcash',
                toAccount: 'GCash',
                transactionDetails: '',
                notes: '  Bills fund  ',
                isReceivable: false
            }
        ]
    };
    const trRes = validateDraftRow(trRow, BASE_CTX);
    assert.strictEqual(trRes.isValid, true, JSON.stringify(trRes.errors));
    assert.strictEqual(trRes.sanitizedData.categorySplits[0].transactionDetails, 'Cash Top-up');
    assert.strictEqual(trRes.sanitizedData.categorySplits[0].notes, 'Weekly allowance');
    assert.strictEqual(trRes.sanitizedData.categorySplits[1].transactionDetails, undefined);
    assert.strictEqual(trRes.sanitizedData.categorySplits[1].notes, 'Bills fund');

    // Debt
    const debtRow = {
        ...createEmptyDraftRow('2026-12-10', 'acc_wallet', 'Wallet'),
        type: 'debt',
        debtType: 'receivable',
        amount: '600',
        isSplitExpanded: true,
        splits: [
            {
                id: 'd1',
                category: 'Account Receivable',
                amount: '400',
                contactId: 'c_alex',
                contactName: 'Alex',
                transactionDetails: '  Airbnb deposit  ',
                notes: '  Due Friday  ',
                isReceivable: true,
                debtType: 'receivable'
            },
            {
                id: 'd2',
                category: 'Account Receivable',
                amount: '200',
                contactId: 'c_bea',
                contactName: 'Bea',
                transactionDetails: '   ',
                notes: '',
                isReceivable: true,
                debtType: 'receivable'
            }
        ]
    };
    const debtRes = validateDraftRow(debtRow, BASE_CTX);
    assert.strictEqual(debtRes.isValid, true, JSON.stringify(debtRes.errors));
    assert.strictEqual(debtRes.sanitizedData.categorySplits[0].transactionDetails, 'Airbnb deposit');
    assert.strictEqual(debtRes.sanitizedData.categorySplits[0].notes, 'Due Friday');
    assert.strictEqual(debtRes.sanitizedData.categorySplits[1].transactionDetails, undefined);
    assert.strictEqual(debtRes.sanitizedData.categorySplits[1].notes, undefined);
});

test('2. projectSoaSplitSubRows — Projects Expense (personal + A/R), Income, Transfer, and Debt sub-rows accurately', () => {
    const expTx = {
        id: 'tx_exp',
        userId: 'u_1',
        type: 'expense',
        amount: 550,
        account: 'Wallet',
        accountId: 'acc_wallet',
        category: 'Coffee',
        date: new Date('2026-12-10T00:00:00Z'),
        categorySplits: [
            { id: 's1', category: 'Coffee', categoryId: 'cat_coffee', amount: 300, transactionDetails: 'Oat Latte', notes: 'Morning', isReceivable: false },
            { id: 's2', category: 'Account Receivable', amount: 250, isReceivable: true, debtType: 'receivable', contactId: 'c_alex', contactName: 'Alex', transactionDetails: 'Croissant' }
        ]
    };
    const expRow = projectSoaLedgerRow(expTx, 0, CATEGORIES);
    assert.strictEqual(expRow.badges.splitCount, 2);
    assert.strictEqual(expRow.splitSubRows.length, 2);
    assert.strictEqual(expRow.splitSubRows[0].indexLabel, '1/2');
    assert.strictEqual(expRow.splitSubRows[0].name, '—');
    assert.strictEqual(expRow.splitSubRows[0].transactionDetails, 'Oat Latte');
    assert.strictEqual(expRow.splitSubRows[0].categoryLeaf, 'Coffee');
    assert.strictEqual(expRow.splitSubRows[0].categoryAncestorPath, 'Food & Drinks > Restaurants');
    assert.strictEqual(expRow.splitSubRows[0].accountsLabel, 'Wallet');
    assert.strictEqual(expRow.splitSubRows[0].debitAmount, null);
    assert.strictEqual(expRow.splitSubRows[0].creditAmount, 300);
    assert.strictEqual(expRow.splitSubRows[0].notes, 'Morning');

    assert.strictEqual(expRow.splitSubRows[1].indexLabel, '2/2');
    assert.strictEqual(expRow.splitSubRows[1].name, 'Alex');
    assert.strictEqual(expRow.splitSubRows[1].transactionDetails, 'Croissant');
    assert.strictEqual(expRow.splitSubRows[1].notes, '—');
    assert.strictEqual(expRow.splitSubRows[1].isReceivable, true);
    assert.strictEqual(expRow.splitSubRows[1].creditAmount, 250);

    // Income
    const incSubs = projectSoaSplitSubRows({
        id: 'tx_inc',
        userId: 'u_1',
        type: 'income',
        amount: 1000,
        account: 'BPI Checking',
        category: 'Consulting',
        date: new Date('2026-12-10T00:00:00Z'),
        categorySplits: [
            { id: 'i1', category: 'Consulting', categoryId: 'cat_sal', amount: 700, transactionDetails: 'Sprint 1', isReceivable: false },
            { id: 'i2', category: 'Bonus', categoryId: 'cat_bonus', amount: 300, notes: 'Year end', isReceivable: false }
        ]
    }, CATEGORIES);
    assert.strictEqual(incSubs[0].debitAmount, 700);
    assert.strictEqual(incSubs[0].creditAmount, null);
    assert.strictEqual(incSubs[1].transactionDetails, '—');
    assert.strictEqual(incSubs[1].notes, 'Year end');

    // Transfer
    const trSubs = projectSoaSplitSubRows({
        id: 'tx_tr',
        userId: 'u_1',
        type: 'transfer',
        amount: 900,
        account: 'BPI Checking',
        category: 'Transfer',
        date: new Date('2026-12-10T00:00:00Z'),
        categorySplits: [
            { id: 't1', category: 'Transfer', amount: 500, toAccountId: 'acc_wallet', toAccount: 'Wallet', transactionDetails: 'Allowance' },
            { id: 't2', category: 'Transfer', amount: 400, toAccountId: 'acc_gcash', toAccount: 'GCash' }
        ]
    }, CATEGORIES);
    assert.strictEqual(trSubs[0].name, 'Wallet');
    assert.strictEqual(trSubs[0].accountsLabel, 'BPI Checking → Wallet');
    assert.strictEqual(trSubs[0].debitAmount, 500);
    assert.strictEqual(trSubs[0].creditAmount, 500);
    assert.strictEqual(trSubs[0].transactionDetails, 'Allowance');
    assert.strictEqual(trSubs[1].name, 'GCash');
    assert.strictEqual(trSubs[1].accountsLabel, 'BPI Checking → GCash');

    // Debt (payable)
    const debtSubs = projectSoaSplitSubRows({
        id: 'tx_debt',
        userId: 'u_1',
        type: 'income',
        debtType: 'payable',
        amount: 600,
        account: 'Wallet',
        category: 'Debt / Receivable',
        date: new Date('2026-12-10T00:00:00Z'),
        categorySplits: [
            { id: 'd1', category: 'Account Receivable', amount: 600, isReceivable: true, debtType: 'payable', contactId: 'c_bea', contactName: 'Bea', transactionDetails: 'Flight split', notes: 'Pay next month' }
        ]
    }, CATEGORIES);
    assert.strictEqual(debtSubs[0].name, 'Bea');
    assert.strictEqual(debtSubs[0].debtType, 'payable');
    assert.strictEqual(debtSubs[0].debitAmount, 600);
    assert.strictEqual(debtSubs[0].creditAmount, null);
    assert.strictEqual(debtSubs[0].transactionDetails, 'Flight split');
    assert.strictEqual(debtSubs[0].notes, 'Pay next month');
});

test('3. Zero Double-Counting: summarizeOperatingCashFlow ignores splitSubRows projection', () => {
    const txs = [
        {
            id: 'tx_1',
            userId: 'u_1',
            type: 'expense',
            amount: 1000,
            account: 'Wallet',
            category: 'Coffee',
            date: new Date('2026-12-10T00:00:00Z'),
            categorySplits: [
                { id: 's1', category: 'Coffee', categoryId: 'cat_coffee', amount: 600, transactionDetails: 'Beans', isReceivable: false },
                { id: 's2', category: 'Account Receivable', amount: 400, isReceivable: true, contactId: 'c_alex', contactName: 'Alex' }
            ]
        },
        {
            id: 'tx_2',
            userId: 'u_1',
            type: 'income',
            amount: 2500,
            account: 'BPI Checking',
            category: 'Consulting',
            date: new Date('2026-12-10T00:00:00Z'),
            categorySplits: [
                { id: 'i1', category: 'Consulting', categoryId: 'cat_sal', amount: 1500, isReceivable: false },
                { id: 'i2', category: 'Bonus', categoryId: 'cat_bonus', amount: 1000, isReceivable: false }
            ]
        }
    ];
    const projected = txs.map((tx, idx) => projectSoaLedgerRow(tx, idx, CATEGORIES));
    assert.strictEqual(projected[0].splitSubRows.length, 2);
    assert.strictEqual(projected[1].splitSubRows.length, 2);

    const summary = summarizeOperatingCashFlow(txs);
    assert.strictEqual(summary.operatingIncome, 2500);
    assert.strictEqual(summary.operatingExpense, 600);
    assert.strictEqual(summary.netSavings, 1900);
});

test('4. matchesTransactionSearchQuery — Matches split transactionDetails, notes, contactName, toAccount while keeping matchesCategorySearchQuery unchanged', () => {
    const txSplit = {
        type: 'expense',
        merchant: 'Shopwise',
        account: 'BPI Checking',
        category: 'Coffee',
        categoryId: 'cat_coffee',
        amount: 800,
        categorySplits: [
            { category: 'Coffee', categoryId: 'cat_coffee', isReceivable: false, transactionDetails: 'Arabica Beans', notes: 'Roastery special' },
            { category: 'Account Receivable', isReceivable: true, contactName: 'Marven', transactionDetails: 'Hotel Room', notes: 'Paid upfront' }
        ]
    };
    const txTransfer = {
        type: 'transfer',
        account: 'BPI Checking',
        category: 'Transfer',
        amount: 500,
        categorySplits: [
            { category: 'Transfer', toAccount: 'GCash', transactionDetails: 'E-wallet reload', notes: 'Grab rides' }
        ]
    };
    const txReceivableCatOnly = {
        type: 'expense',
        category: 'Supplies',
        categoryId: 'cat_sup',
        amount: 300,
        categorySplits: [
            { category: 'Coffee', categoryId: 'cat_coffee', isReceivable: true }
        ]
    };

    assert.strictEqual(matchesTransactionSearchQuery(txSplit, 'arabica', CATEGORIES), true);
    assert.strictEqual(matchesTransactionSearchQuery(txSplit, 'roastery', CATEGORIES), true);
    assert.strictEqual(matchesTransactionSearchQuery(txSplit, 'marven', CATEGORIES), true);
    assert.strictEqual(matchesTransactionSearchQuery(txSplit, 'hotel room', CATEGORIES), true);
    assert.strictEqual(matchesTransactionSearchQuery(txSplit, 'paid upfront', CATEGORIES), true);
    assert.strictEqual(matchesTransactionSearchQuery(txSplit, 'restaurants', CATEGORIES), true);
    assert.strictEqual(matchesTransactionSearchQuery(txTransfer, 'gcash', CATEGORIES), true);
    assert.strictEqual(matchesTransactionSearchQuery(txTransfer, 'e-wallet', CATEGORIES), true);
    assert.strictEqual(matchesTransactionSearchQuery(txSplit, 'nonexistent-xyz', CATEGORIES), false);

    // Existing invariant preserved: matchesCategorySearchQuery ignores receivable split categories
    assert.strictEqual(matchesCategorySearchQuery(txReceivableCatOnly, 'restaurants', CATEGORIES), false);
});

test('5. Legacy Matrix (L1-L3, M1) — Read, Edit, Duplicate, and Delete across omitted vs modern transactionDetails', () => {
    // L1: Legacy unannotated (both transactionDetails & notes omitted)
    const l1 = {
        id: 'tx_l1',
        userId: 'u_1',
        type: 'expense',
        amount: 500,
        account: 'Wallet',
        accountId: 'acc_wallet',
        category: 'Coffee',
        categoryId: 'cat_coffee',
        date: new Date('2026-10-01T00:00:00Z'),
        categorySplits: [
            { id: 's1', category: 'Coffee', categoryId: 'cat_coffee', amount: 300, isReceivable: false },
            { id: 's2', category: 'Supplies', categoryId: 'cat_sup', amount: 200, isReceivable: false }
        ]
    };
    const l1Subs = projectSoaSplitSubRows(l1, CATEGORIES);
    assert.strictEqual(l1Subs[0].transactionDetails, '—');
    assert.strictEqual(l1Subs[0].notes, '—');
    assert.strictEqual(matchesTransactionSearchQuery(l1, 'supplies', CATEGORIES), true);
    const l1Hydrated = hydrateTransactionDraftRows({ transactionToEdit: l1, accounts: ACCOUNTS, categories: CATEGORIES });
    assert.strictEqual(l1Hydrated[0].splits[0].transactionDetails, '');
    assert.strictEqual(l1Hydrated[0].splits[0].notes, '');
    const l1Validated = validateDraftRow(l1Hydrated[0], { ...BASE_CTX, isEditMode: true, originalTransaction: l1 });
    assert.strictEqual(l1Validated.isValid, true);
    assert.strictEqual('transactionDetails' in cleanFirestoreData(l1Validated.sanitizedData).categorySplits[0], false);
    assert.strictEqual(getTransactionAccountDeltas(l1, () => 'wallet', true).get('acc_wallet'), 500);

    // L2: Legacy notes-only (transactionDetails omitted, notes present)
    const l2 = {
        id: 'tx_l2',
        userId: 'u_1',
        type: 'expense',
        amount: 400,
        account: 'Wallet',
        accountId: 'acc_wallet',
        category: 'Coffee',
        date: new Date('2026-10-02T00:00:00Z'),
        categorySplits: [
            { id: 's1', category: 'Coffee', categoryId: 'cat_coffee', amount: 250, notes: 'Lunch', isReceivable: false },
            { id: 's2', category: 'Account Receivable', amount: 150, notes: 'Lunch', isReceivable: true, debtType: 'receivable', contactId: 'c_alex', contactName: 'Alex', debtRecordId: 'd_l2' }
        ],
        linkedDebtRecordIds: ['d_l2']
    };
    const l2Subs = projectSoaSplitSubRows(l2, CATEGORIES);
    assert.strictEqual(l2Subs[0].transactionDetails, '—');
    assert.strictEqual(l2Subs[0].notes, 'Lunch');
    assert.strictEqual(matchesTransactionSearchQuery(l2, 'lunch', CATEGORIES), true);
    const l2Dup = sanitizeDuplicateTransactionDraft(l2);
    assert.strictEqual(l2Dup.categorySplits[1].notes, 'Lunch');
    assert.strictEqual(l2Dup.categorySplits[1].debtRecordId, undefined);

    // L3: Legacy settled debt (transactionDetails omitted, settled > 0.001)
    const l3 = {
        id: 'tx_l3',
        userId: 'u_1',
        type: 'expense',
        amount: 700,
        account: 'Wallet',
        accountId: 'acc_wallet',
        category: 'Supplies',
        date: new Date('2026-10-03T00:00:00Z'),
        categorySplits: [
            { id: 's1', category: 'Supplies', categoryId: 'cat_sup', amount: 300, isReceivable: false },
            { id: 's2', category: 'Account Receivable', amount: 400, isReceivable: true, debtType: 'receivable', contactId: 'c_alex', contactName: 'Alex', debtRecordId: 'd_l3' }
        ],
        linkedDebtRecordIds: ['d_l3']
    };
    const l3Items = [
        { id: 'd_l3', debtData: { contactId: 'c_alex', contactName: 'Alex', type: 'receivable', amount: 400, amountSettled: 200, remainingAmount: 200, status: 'partial', notes: 'Manual /debts', accountId: 'acc_wallet', accountName: 'Wallet', isSplitItem: true } }
    ];
    const l3Hydrated = hydrateTransactionDraftRows({ transactionToEdit: l3, accounts: ACCOUNTS, categories: CATEGORIES });
    l3Hydrated[0].splits[1].transactionDetails = 'Shared Cab';
    const l3Validated = validateDraftRow(l3Hydrated[0], { ...BASE_CTX, isEditMode: true, originalTransaction: l3 });
    assert.strictEqual(l3Validated.isValid, true);
    const l3Plan = planSplitDebtReconciliation({
        oldTx: l3,
        updates: l3Validated.sanitizedData,
        oldSplitDebtItems: l3Items
    });
    assert.strictEqual(l3Plan.preserve[0].notesUpdate, 'Shared Cab');
    // Delete/collapse guard on settled L3 still throws
    assert.throws(() => planSplitDebtReconciliation({
        oldTx: l3,
        updates: { categorySplits: undefined },
        oldSplitDebtItems: l3Items
    }), /Cannot remove or modify settled split debt/);

    // M1: Modern annotated
    const m1 = {
        id: 'tx_m1',
        userId: 'u_1',
        type: 'expense',
        amount: 600,
        account: 'Wallet',
        accountId: 'acc_wallet',
        category: 'Coffee',
        date: new Date('2026-12-10T00:00:00Z'),
        categorySplits: [
            { id: 's1', category: 'Coffee', categoryId: 'cat_coffee', amount: 300, transactionDetails: 'Espresso', notes: 'Desk', isReceivable: false },
            { id: 's2', category: 'Account Receivable', amount: 300, transactionDetails: 'Hotel Room', notes: 'Paid upfront', isReceivable: true, debtType: 'receivable', contactId: 'c_alex', contactName: 'Alex', debtRecordId: 'd_m1' }
        ],
        linkedDebtRecordIds: ['d_m1']
    };
    const m1Dup = sanitizeDuplicateTransactionDraft(m1);
    assert.strictEqual(m1Dup.categorySplits[1].transactionDetails, 'Hotel Room');
    assert.strictEqual(m1Dup.categorySplits[1].notes, 'Paid upfront');
    assert.strictEqual(m1Dup.categorySplits[1].debtRecordId, undefined);

    // P2-1: Legacy Pass-2a (debtRecordId === undefined on oldTx.categorySplits) protects manual /debts notes
    const l3Pass2a = {
        id: 'tx_l3_p2a',
        userId: 'u_1',
        type: 'expense',
        amount: 700,
        account: 'Wallet',
        accountId: 'acc_wallet',
        category: 'Supplies',
        date: new Date('2026-10-04T00:00:00Z'),
        categorySplits: [
            { id: 's1', category: 'Supplies', categoryId: 'cat_sup', amount: 300, isReceivable: false },
            { id: 's2', category: 'Account Receivable', amount: 400, notes: 'Lunch', isReceivable: true, debtType: 'receivable', contactId: 'c_alex', contactName: 'Alex' }
        ],
        linkedDebtRecordIds: ['d_legacy_p2a']
    };
    assert.strictEqual(l3Pass2a.categorySplits[1].debtRecordId, undefined);
    const l3Pass2aItems = [
        {
            id: 'd_legacy_p2a',
            debtData: {
                contactId: 'c_alex',
                contactName: 'Alex',
                type: 'receivable',
                amount: 400,
                amountSettled: 200,
                remainingAmount: 200,
                status: 'partial',
                notes: 'Manual /debts note: Alex paid 200 via GCash',
                accountId: 'acc_wallet',
                accountName: 'Wallet',
                isSplitItem: true
            }
        }
    ];
    const l3P2aHydrated = hydrateTransactionDraftRows({ transactionToEdit: l3Pass2a, accounts: ACCOUNTS, categories: CATEGORIES });
    l3P2aHydrated[0].splits[0].transactionDetails = 'Personal Ramen';
    const l3P2aValidated = validateDraftRow(l3P2aHydrated[0], { ...BASE_CTX, isEditMode: true, originalTransaction: l3Pass2a });
    assert.strictEqual(l3P2aValidated.isValid, true);
    const l3P2aUnchangedPlan = planSplitDebtReconciliation({
        oldTx: l3Pass2a,
        updates: l3P2aValidated.sanitizedData,
        oldSplitDebtItems: l3Pass2aItems
    });
    assert.strictEqual(l3P2aUnchangedPlan.preserve[0].debtRecordId, 'd_legacy_p2a');
    assert.strictEqual(l3P2aUnchangedPlan.preserve[0].notesUpdate, undefined);

    // Explicit Details edit on Pass-2a settled split DOES emit notesUpdate
    l3P2aHydrated[0].splits[1].transactionDetails = 'Shared Cab';
    const l3P2aEditedVal = validateDraftRow(l3P2aHydrated[0], { ...BASE_CTX, isEditMode: true, originalTransaction: l3Pass2a });
    const l3P2aEditedPlan = planSplitDebtReconciliation({
        oldTx: l3Pass2a,
        updates: l3P2aEditedVal.sanitizedData,
        oldSplitDebtItems: l3Pass2aItems
    });
    assert.strictEqual(l3P2aEditedPlan.preserve[0].notesUpdate, 'Shared Cab \u2014 Lunch');

    // Unsettled L2 Pass-2a (debtRecordId === undefined): editing Split 1 or Split 2 amount protects manual /debts note
    const l2Pass2a = {
        ...l3Pass2a,
        id: 'tx_l2_p2a',
        linkedDebtRecordIds: ['d_legacy_l2_p2a']
    };
    assert.strictEqual(l2Pass2a.categorySplits[1].debtRecordId, undefined);
    const l2Pass2aItems = [
        {
            id: 'd_legacy_l2_p2a',
            debtData: {
                contactId: 'c_alex',
                contactName: 'Alex',
                type: 'receivable',
                amount: 400,
                amountSettled: 0,
                remainingAmount: 400,
                status: 'pending',
                notes: 'Manual /debts note: Alex will pay Friday',
                accountId: 'acc_wallet',
                accountName: 'Wallet',
                isSplitItem: true
            }
        }
    ];
    const l2P2aHydrated = hydrateTransactionDraftRows({ transactionToEdit: l2Pass2a, accounts: ACCOUNTS, categories: CATEGORIES });
    l2P2aHydrated[0].splits[0].transactionDetails = 'Personal Ramen';
    const l2P2aValidated = validateDraftRow(l2P2aHydrated[0], { ...BASE_CTX, isEditMode: true, originalTransaction: l2Pass2a });
    const l2P2aPlan = planSplitDebtReconciliation({
        oldTx: l2Pass2a,
        updates: l2P2aValidated.sanitizedData,
        oldSplitDebtItems: l2Pass2aItems,
        resolvedAccountName: 'Wallet'
    });
    assert.strictEqual(l2P2aPlan.updateInPlace.length, 0);
    assert.strictEqual(l2P2aPlan.preserve[0].debtRecordId, 'd_legacy_l2_p2a');
    assert.strictEqual(l2P2aPlan.preserve[0].isSettled, false);
});
