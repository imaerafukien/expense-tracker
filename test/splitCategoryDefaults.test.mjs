/**
 * @purpose TDD test suite for AGE-56 / GitHub #67: purging hardcoded 'Food & Dining' and 'Salary / Income'
 *          split defaults, receivable toggle clearing, ReceiptScannerModal category save guard,
 *          M1 historical preservation (L1-L4), and static anti-regression checks on modal components.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    createInitialSplitsForRow,
    buildSplitReceivableToggleUpdates,
    resolveReceiptSaveCategories,
    resolveCopilotReceiptStaging,
    createEmptyDraftRow,
    hydrateTransactionDraftRows,
    sanitizeDuplicateTransactionDraft,
    validateDraftRow
} from '../src/utils/validators.ts';
import { getCategoryAmounts } from '../src/utils/categoryAggregation.ts';
import { getTransactionAccountDeltas } from '../src/firebase/helpers.ts';

const ACCOUNTS = [
    { id: 'acc_wallet', name: 'Wallet', type: 'wallet', balance: 5000, isDefault: true },
    { id: 'acc_bpi', name: 'BPI Checking', type: 'bank', balance: 15000 }
];

const RENAMED_CATEGORIES = [
    { id: 'cat_fd', name: 'Food & Drinks', type: 'expense' },
    { id: 'cat_sup', name: 'Supplies', type: 'expense' },
    { id: 'cat_cof', name: 'Coffee', type: 'expense', parentCategoryId: 'cat_fd' },
    { id: 'cat_inc', name: 'Consulting', type: 'income' }
];

const CONTACTS = [
    { id: 'c_alex', name: 'Alex', currentBalance: 0 }
];

function makeSeqIdFactory() {
    let n = 0;
    return () => `split_${++n}`;
}

test('1. createInitialSplitsForRow — Expense with blank parent produces blank Split 1 & Split 2 (zero Food & Dining)', () => {
    const row = {
        ...createEmptyDraftRow('2026-12-10', 'acc_wallet', 'Wallet'),
        type: 'expense',
        amount: '500',
        category: '',
        categoryId: ''
    };

    const splits = createInitialSplitsForRow(row, makeSeqIdFactory());
    assert.strictEqual(splits.length, 2);
    assert.deepStrictEqual(splits[0], {
        id: 'split_1',
        category: '',
        categoryId: '',
        amount: '500',
        transactionDetails: '',
        notes: '',
        isReceivable: false,
        contactId: '',
        contactName: ''
    });
    assert.deepStrictEqual(splits[1], {
        id: 'split_2',
        category: '',
        categoryId: '',
        amount: '',
        transactionDetails: '',
        notes: '',
        isReceivable: false,
        contactId: '',
        contactName: ''
    });
    assert.ok(!JSON.stringify(splits).includes('Food & Dining'));
});

test('2. createInitialSplitsForRow — Expense with explicit parent carries category & categoryId and evaluates math expression', () => {
    const row = {
        ...createEmptyDraftRow('2026-12-10', 'acc_wallet', 'Wallet'),
        type: 'expense',
        amount: '100+50',
        category: 'Food & Drinks',
        categoryId: 'cat_fd'
    };

    const splits1 = createInitialSplitsForRow(row, makeSeqIdFactory());
    assert.strictEqual(splits1[0].category, 'Food & Drinks');
    assert.strictEqual(splits1[0].categoryId, 'cat_fd');
    assert.strictEqual(splits1[0].amount, '150');
    assert.strictEqual(splits1[1].category, '');
    assert.strictEqual(splits1[1].categoryId, '');

    const rowDec = {
        ...row,
        amount: '1250.50'
    };
    const splits2 = createInitialSplitsForRow(rowDec, makeSeqIdFactory());
    assert.strictEqual(splits2[0].amount, '1250.5');
});

test('3. createInitialSplitsForRow — Expense with whitespace-only parent trims to empty and clears stale categoryId', () => {
    const row = {
        ...createEmptyDraftRow('2026-12-10', 'acc_wallet', 'Wallet'),
        type: 'expense',
        amount: '250',
        category: '   ',
        categoryId: 'stale_cat_id'
    };

    const splits = createInitialSplitsForRow(row, makeSeqIdFactory());
    assert.strictEqual(splits[0].category, '');
    assert.strictEqual(splits[0].categoryId, '');
});

test('4. createInitialSplitsForRow — Income with blank vs explicit parent (zero Salary / Income)', () => {
    const blankIncome = {
        ...createEmptyDraftRow('2026-12-10', 'acc_bpi', 'BPI Checking'),
        type: 'income',
        amount: '1000',
        category: '',
        categoryId: ''
    };
    const blankSplits = createInitialSplitsForRow(blankIncome, makeSeqIdFactory());
    assert.strictEqual(blankSplits.length, 2);
    assert.strictEqual(blankSplits[0].category, '');
    assert.strictEqual(blankSplits[0].categoryId, '');
    assert.strictEqual(blankSplits[0].amount, '1000');
    assert.strictEqual(blankSplits[0].transactionDetails, '');
    assert.strictEqual(blankSplits[0].notes, '');
    assert.strictEqual(blankSplits[0].isReceivable, false);
    assert.strictEqual(blankSplits[1].category, '');
    assert.strictEqual(blankSplits[1].transactionDetails, '');
    assert.strictEqual(blankSplits[1].notes, '');
    assert.ok(!JSON.stringify(blankSplits).includes('Salary / Income'));

    const explicitIncome = {
        ...blankIncome,
        category: 'Consulting',
        categoryId: 'cat_inc'
    };
    const explicitSplits = createInitialSplitsForRow(explicitIncome, makeSeqIdFactory());
    assert.strictEqual(explicitSplits[0].category, 'Consulting');
    assert.strictEqual(explicitSplits[0].categoryId, 'cat_inc');
    assert.strictEqual(explicitSplits[1].category, '');
    assert.strictEqual(explicitSplits[1].categoryId, '');
});

test('5. createInitialSplitsForRow — Transfer & Debt parity', () => {
    const transferRow = {
        ...createEmptyDraftRow('2026-12-10', 'acc_bpi', 'BPI Checking'),
        type: 'transfer',
        amount: '750',
        toAccountId: 'acc_wallet',
        toAccount: 'Wallet'
    };
    const transferSplits = createInitialSplitsForRow(transferRow, makeSeqIdFactory());
    assert.strictEqual(transferSplits.length, 2);
    assert.strictEqual(transferSplits[0].category, 'Transfer');
    assert.strictEqual(transferSplits[0].amount, '750');
    assert.strictEqual(transferSplits[0].transactionDetails, '');
    assert.strictEqual(transferSplits[0].notes, '');
    assert.strictEqual(transferSplits[0].toAccountId, 'acc_wallet');
    assert.strictEqual(transferSplits[0].toAccount, 'Wallet');
    assert.strictEqual(transferSplits[1].category, 'Transfer');
    assert.strictEqual(transferSplits[1].transactionDetails, '');
    assert.strictEqual(transferSplits[1].notes, '');
    assert.strictEqual(transferSplits[1].toAccountId, '');
    assert.strictEqual(transferSplits[1].toAccount, '');

    const debtRow = {
        ...createEmptyDraftRow('2026-12-10', 'acc_wallet', 'Wallet'),
        type: 'debt',
        debtType: 'receivable',
        amount: '400',
        contactId: 'c_alex',
        contactName: 'Alex'
    };
    const debtSplits = createInitialSplitsForRow(debtRow, makeSeqIdFactory());
    assert.strictEqual(debtSplits.length, 2);
    assert.strictEqual(debtSplits[0].category, 'Account Receivable');
    assert.strictEqual(debtSplits[0].isReceivable, true);
    assert.strictEqual(debtSplits[0].debtType, 'receivable');
    assert.strictEqual(debtSplits[0].amount, '400');
    assert.strictEqual(debtSplits[0].transactionDetails, '');
    assert.strictEqual(debtSplits[0].notes, '');
    assert.strictEqual(debtSplits[0].contactId, 'c_alex');
    assert.strictEqual(debtSplits[0].contactName, 'Alex');
    assert.strictEqual(debtSplits[1].category, 'Account Receivable');
    assert.strictEqual(debtSplits[1].isReceivable, true);
    assert.strictEqual(debtSplits[1].transactionDetails, '');
    assert.strictEqual(debtSplits[1].notes, '');
    assert.strictEqual(debtSplits[1].contactId, '');
    assert.strictEqual(debtSplits[1].contactName, '');
});

test('6. buildSplitReceivableToggleUpdates — Check sets Account Receivable & clears categoryId; Uncheck clears all to empty', () => {
    const checked = buildSplitReceivableToggleUpdates(true);
    assert.deepStrictEqual(checked, {
        isReceivable: true,
        category: 'Account Receivable',
        categoryId: ''
    });

    const unchecked = buildSplitReceivableToggleUpdates(false);
    assert.deepStrictEqual(unchecked, {
        isReceivable: false,
        category: '',
        categoryId: '',
        contactId: '',
        contactName: ''
    });
    assert.ok(!JSON.stringify(unchecked).includes('Food & Dining'));
});

test('7. validateDraftRow — Rejects blank split categories and derives dominant parent category when populated', () => {
    const baseRow = {
        ...createEmptyDraftRow('2026-12-10', 'acc_wallet', 'Wallet'),
        type: 'expense',
        amount: '500',
        category: '',
        categoryId: '',
        isSplitExpanded: true
    };
    const blankSplits = createInitialSplitsForRow(baseRow, makeSeqIdFactory());
    blankSplits[0].amount = '300';
    blankSplits[1].amount = '200';

    const ctx = {
        userId: 'u_1',
        accounts: ACCOUNTS,
        categories: RENAMED_CATEGORIES,
        contacts: CONTACTS,
        debtRecords: []
    };

    const failRes = validateDraftRow({ ...baseRow, splits: blankSplits }, ctx);
    assert.strictEqual(failRes.isValid, false);
    assert.ok(failRes.errors.splits, 'Expected errors.splits to reject blank split categories');
    assert.strictEqual(failRes.errors.category, undefined, 'Parent errors.category must stay undefined while splits are expanded');

    const populatedSplits = [
        { ...blankSplits[0], category: 'Food & Drinks', categoryId: 'cat_fd', amount: '300' },
        { ...blankSplits[1], category: 'Supplies', categoryId: 'cat_sup', amount: '200' }
    ];
    const passRes = validateDraftRow({ ...baseRow, splits: populatedSplits }, ctx);
    assert.strictEqual(passRes.isValid, true);
    assert.strictEqual(passRes.sanitizedData?.category, 'Food & Drinks');
    assert.strictEqual(passRes.sanitizedData?.categoryId, 'cat_fd');
});

test('8. resolveReceiptSaveCategories — Save guard matrix (uncategorized, per-item, fallback, nested leaf, all-receivable)', () => {
    // (a) selectedCategoryName === '' + uncategorized item -> invalid
    const resA = resolveReceiptSaveCategories({
        proratedSelectedItems: [
            { name: 'Latte', price: 150, proratedTotal: 150, category: '' }
        ],
        selectedCategoryName: '',
        categories: RENAMED_CATEGORIES
    });
    assert.strictEqual(resA.isValid, false);
    assert.ok(resA.error && resA.error.includes('uncategorized'));
    assert.ok(!resA.error.includes('Food & Dining'));

    // (b) selectedCategoryName === '' + every item has category -> valid, heavier dominant category + id
    const resB = resolveReceiptSaveCategories({
        proratedSelectedItems: [
            { name: 'Sandwich', price: 250, proratedTotal: 250, category: 'Food & Drinks' },
            { name: 'Napkins', price: 100, proratedTotal: 100, category: 'Supplies' }
        ],
        selectedCategoryName: '',
        categories: RENAMED_CATEGORIES
    });
    assert.strictEqual(resB.isValid, true);
    assert.strictEqual(resB.dominantCategoryName, 'Food & Drinks');
    assert.strictEqual(resB.dominantCategoryId, 'cat_fd');
    assert.strictEqual(resB.itemsWithCategoryIds[0].categoryId, 'cat_fd');
    assert.strictEqual(resB.itemsWithCategoryIds[1].categoryId, 'cat_sup');

    // (c) selectedCategoryName === 'Food & Drinks' + uncategorized item -> inherits fallback
    const resC = resolveReceiptSaveCategories({
        proratedSelectedItems: [
            { name: 'Burger', price: 200, proratedTotal: 200, category: '' }
        ],
        selectedCategoryName: 'Food & Drinks',
        categories: RENAMED_CATEGORIES
    });
    assert.strictEqual(resC.isValid, true);
    assert.strictEqual(resC.dominantCategoryName, 'Food & Drinks');
    assert.strictEqual(resC.dominantCategoryId, 'cat_fd');
    assert.strictEqual(resC.itemsWithCategoryIds[0].category, 'Food & Drinks');
    assert.strictEqual(resC.itemsWithCategoryIds[0].categoryId, 'cat_fd');

    // (d) nested path 'Food & Drinks > Coffee' matches leaf 'Coffee'
    const resD = resolveReceiptSaveCategories({
        proratedSelectedItems: [
            { name: 'Espresso', price: 140, proratedTotal: 140, category: 'Food & Drinks > Coffee' }
        ],
        selectedCategoryName: '',
        categories: RENAMED_CATEGORIES
    });
    assert.strictEqual(resD.isValid, true);
    assert.strictEqual(resD.itemsWithCategoryIds[0].category, 'Coffee');
    assert.strictEqual(resD.itemsWithCategoryIds[0].categoryId, 'cat_cof');
    assert.strictEqual(resD.dominantCategoryName, 'Coffee');
    assert.strictEqual(resD.dominantCategoryId, 'cat_cof');

    // (e) all-receivable save with zero personal items
    const resE = resolveReceiptSaveCategories({
        proratedSelectedItems: [],
        selectedCategoryName: '',
        categories: RENAMED_CATEGORIES,
        hasReceivableItems: true
    });
    assert.strictEqual(resE.isValid, true);
    assert.strictEqual(resE.itemsWithCategoryIds.length, 0);
    assert.strictEqual(resE.dominantCategoryName, 'Account Receivable');
});

test('9. Legacy Fixture M1 Round-Trips (L1-L4) preserve historical Food & Dining and allow empty categories', () => {
    const ctx = {
        userId: 'u_1',
        accounts: ACCOUNTS,
        categories: RENAMED_CATEGORIES,
        contacts: CONTACTS,
        debtRecords: []
    };

    // L1: Single historical expense with 'Food & Dining' (deleted from categories)
    const l1Tx = {
        id: 'tx_l1',
        userId: 'u_1',
        type: 'expense',
        amount: 350,
        category: 'Food & Dining',
        account: 'Wallet',
        accountId: 'acc_wallet',
        date: new Date('2026-10-01T12:00:00Z'),
        note: 'Legacy lunch'
    };

    const hydratedL1 = hydrateTransactionDraftRows({
        transactionToEdit: l1Tx,
        accounts: ACCOUNTS,
        categories: RENAMED_CATEGORIES
    });
    assert.strictEqual(hydratedL1[0].category, 'Food & Dining');
    const validatedEditL1 = validateDraftRow(hydratedL1[0], { ...ctx, isEditMode: true, originalTransaction: l1Tx });
    assert.strictEqual(validatedEditL1.isValid, true);
    assert.strictEqual(validatedEditL1.sanitizedData?.category, 'Food & Dining');

    const dupL1 = sanitizeDuplicateTransactionDraft(l1Tx, new Date('2026-12-10T12:00:00Z'));
    assert.strictEqual(dupL1.category, 'Food & Dining');
    const hydratedDupL1 = hydrateTransactionDraftRows({
        initialDraft: dupL1,
        accounts: ACCOUNTS,
        categories: RENAMED_CATEGORIES
    });
    assert.strictEqual(hydratedDupL1[0].category, 'Food & Dining');

    // L1 Read (getCategoryAmounts) & Delete (getTransactionAccountDeltas invert=true)
    const l1Amounts = getCategoryAmounts(l1Tx);
    assert.deepStrictEqual(l1Amounts, [
        { category: 'Food & Dining', categoryId: undefined, amount: 350 }
    ]);
    const l1DeleteDeltas = getTransactionAccountDeltas(l1Tx, () => 'wallet', true);
    assert.strictEqual(l1DeleteDeltas.get('acc_wallet'), 350);

    // L2 / L3: Historical split expense with settled receivable + 'Food & Dining' split
    const l2Tx = {
        id: 'tx_l2',
        userId: 'u_1',
        type: 'expense',
        amount: 600,
        category: 'Food & Dining',
        account: 'Wallet',
        accountId: 'acc_wallet',
        date: new Date('2026-10-02T12:00:00Z'),
        linkedDebtRecordIds: ['debt_1'],
        categorySplits: [
            { id: 's1', category: 'Food & Dining', amount: 400, isReceivable: false },
            {
                id: 's2',
                category: 'Account Receivable',
                amount: 200,
                isReceivable: true,
                debtType: 'receivable',
                contactId: 'c_alex',
                contactName: 'Alex',
                debtRecordId: 'debt_1'
            }
        ]
    };

    const hydratedL2 = hydrateTransactionDraftRows({
        transactionToEdit: l2Tx,
        accounts: ACCOUNTS,
        categories: RENAMED_CATEGORIES
    });
    assert.strictEqual(hydratedL2[0].splits?.[0].category, 'Food & Dining');
    const validatedEditL2 = validateDraftRow(hydratedL2[0], { ...ctx, isEditMode: true, originalTransaction: l2Tx });
    assert.strictEqual(validatedEditL2.isValid, true);
    assert.strictEqual(validatedEditL2.sanitizedData?.categorySplits?.[0].category, 'Food & Dining');

    const dupL2 = sanitizeDuplicateTransactionDraft(l2Tx, new Date('2026-12-10T12:00:00Z'));
    assert.strictEqual(dupL2.categorySplits?.[0].category, 'Food & Dining');
    assert.strictEqual(dupL2.categorySplits?.[1].debtRecordId, undefined);

    // L2 Read (getCategoryAmounts excludes receivable split, preserves Food & Dining) & Delete (restores full 600)
    const l2Amounts = getCategoryAmounts(l2Tx);
    assert.deepStrictEqual(l2Amounts, [
        { category: 'Food & Dining', categoryId: undefined, amount: 400 }
    ]);
    const l2DeleteDeltas = getTransactionAccountDeltas(l2Tx, () => 'wallet', true);
    assert.strictEqual(l2DeleteDeltas.get('acc_wallet'), 600);

    // L4: Empty categories: [] accepts explicit user-typed category without ghost injection
    const l4Row = {
        ...createEmptyDraftRow('2026-12-10', 'acc_wallet', 'Wallet'),
        type: 'expense',
        amount: '120',
        category: 'Groceries',
        categoryId: ''
    };
    const l4Res = validateDraftRow(l4Row, { ...ctx, categories: [] });
    assert.strictEqual(l4Res.isValid, true);
    assert.strictEqual(l4Res.sanitizedData?.category, 'Groceries');
});

test('10. Static Anti-Regression Guard — AddTransactionModal, ReceiptScannerModal, & AiChatDrawer contain zero ghost defaults or broken *[]*', () => {
    const rootDir = path.resolve(import.meta.dirname, '..');
    const addModal = fs.readFileSync(path.join(rootDir, 'src/components/AddTransactionModal.tsx'), 'utf8');
    const receiptModal = fs.readFileSync(path.join(rootDir, 'src/components/ReceiptScannerModal.tsx'), 'utf8');
    const aiDrawer = fs.readFileSync(path.join(rootDir, 'src/components/AiChatDrawer.tsx'), 'utf8');

    assert.ok(!addModal.includes('Food & Dining'), 'AddTransactionModal.tsx must not contain Food & Dining');
    assert.ok(!addModal.includes('Salary / Income'), 'AddTransactionModal.tsx must not contain Salary / Income');
    assert.ok(!receiptModal.includes('Food & Dining'), 'ReceiptScannerModal.tsx must not contain Food & Dining');
    assert.ok(!receiptModal.includes('Salary / Income'), 'ReceiptScannerModal.tsx must not contain Salary / Income');
    assert.ok(!aiDrawer.includes('Food & Dining'), 'AiChatDrawer.tsx must not contain Food & Dining');
    assert.ok(!aiDrawer.includes('Salary / Income'), 'AiChatDrawer.tsx must not contain Salary / Income');
    assert.ok(!aiDrawer.includes('*[${item.suggestedCategory}]*'), 'AiChatDrawer.tsx must not render unguarded *[${item.suggestedCategory}]*');
    assert.ok(aiDrawer.includes('*[Uncategorized]*'), 'AiChatDrawer.tsx must render *[Uncategorized]* for unmatched OCR items');
    assert.ok(aiDrawer.includes('resolveCopilotReceiptStaging('), 'AiChatDrawer.tsx must delegate receipt staging checks to resolveCopilotReceiptStaging');
});

test('11. resolveCopilotReceiptStaging — Matches all items by dominant weight, blocks mixed-match & unmatched receipts', () => {
    // (a) All items matched: dominant category picked by weight (Supplies 480 > Food & Drinks 120), not items[0]
    const allMatched = resolveCopilotReceiptStaging({
        items: [
            { name: 'Iced Coffee', totalPrice: 120, suggestedCategory: 'Food & Drinks' },
            { name: 'Paper Towels', totalPrice: 480, suggestedCategory: 'Supplies' }
        ],
        categories: RENAMED_CATEGORIES
    });
    assert.strictEqual(allMatched.canAutoStage, true);
    assert.strictEqual(allMatched.dominantCategoryName, 'Supplies');
    assert.strictEqual(allMatched.dominantCategoryId, 'cat_sup');
    assert.deepStrictEqual(allMatched.unmatchedItemNames, []);
    assert.deepStrictEqual(allMatched.itemizedBreakdown, [
        { name: 'Iced Coffee', price: 120, category: 'Food & Drinks', categoryId: 'cat_fd' },
        { name: 'Paper Towels', price: 480, category: 'Supplies', categoryId: 'cat_sup' }
    ]);

    // (b) Mixed-match: items[0] matched, items[1] empty -> blocks auto-staging and lists unmatched item
    const mixedMatch = resolveCopilotReceiptStaging({
        items: [
            { name: 'Iced Coffee', totalPrice: 120, suggestedCategory: 'Food & Drinks' },
            { name: 'USB Cable', totalPrice: 480, suggestedCategory: '' }
        ],
        categories: RENAMED_CATEGORIES
    });
    assert.strictEqual(mixedMatch.canAutoStage, false);
    assert.deepStrictEqual(mixedMatch.unmatchedItemNames, ['USB Cable']);
    assert.deepStrictEqual(mixedMatch.itemizedBreakdown, []);

    // (c) All unmatched / empty categories (L4) -> blocks auto-staging
    const allUnmatched = resolveCopilotReceiptStaging({
        items: [
            { name: 'Latte', totalPrice: 150, suggestedCategory: '' }
        ],
        categories: RENAMED_CATEGORIES
    });
    assert.strictEqual(allUnmatched.canAutoStage, false);
    assert.deepStrictEqual(allUnmatched.unmatchedItemNames, ['Latte']);

    const emptyCats = resolveCopilotReceiptStaging({
        items: [
            { name: 'Latte', totalPrice: 150, suggestedCategory: 'Coffee' }
        ],
        categories: []
    });
    assert.strictEqual(emptyCats.canAutoStage, false);
});
