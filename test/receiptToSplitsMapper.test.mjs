/**
 * @purpose Unit and source-contract TDD suite for AGE-64 (GH #73): canonical `categorySplits` receipt
 *          mapping, penny-exact `k`-factor reconciliation, M1 legacy `itemizedBreakdown` fallbacks
 *          (L1–L4), duplicate-debt prevention, and Copilot receipt staging parity.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    reconcileProratedAmountsToTotal,
    formatReceiptSplitItemDetails,
    buildCanonicalReceiptSplits,
    mapLegacyItemizedBreakdownToSplits
} from '../src/utils/receiptToSplitsMapper.ts';
import { projectSoaSplitSubRows, projectSoaLedgerRow } from '../src/utils/ledgerProjection.ts';
import {
    hydrateTransactionDraftRows,
    sanitizeDuplicateTransactionDraft
} from '../src/utils/transactionDraftHydration.ts';
import { validateDraftRow } from '../src/utils/transactionRowValidation.ts';
import { planSplitDebtReconciliation } from '../src/utils/splitDebtReconciliation.ts';
import { resolveCopilotReceiptStaging } from '../src/utils/receiptSplitValidation.ts';
import {
    matchesCategoryBranchFilter,
    matchesTransactionSearchQuery
} from '../src/utils/categoryTree.ts';
import { getReceivableSplitAmount } from '../src/utils/categoryAggregation.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const SAMPLE_CATEGORIES = [
    { id: 'cat_food', name: 'Food & Dining', type: 'expense', color: '#F59E0B' },
    { id: 'cat_coffee', name: 'Coffee', type: 'expense', parentCategoryId: 'cat_food', color: '#D97706' },
    { id: 'cat_groc', name: 'Groceries', type: 'expense', color: '#10B981' },
    { id: 'cat_house', name: 'Household', type: 'expense', color: '#3B82F6' }
];

const SAMPLE_ACCOUNTS = [
    { id: 'acc_bpi', name: 'BPI Checking', type: 'bank', balance: 50000 }
];

test('1. Penny-Rounding & k-Factor: 3 equal items, 7-item VAT/service/discount, VAT-inclusive, partial receipt, and ₱0 freebie', () => {
    // (a) 3 equal ₱33.33 items totaling ₱100.00 -> [33.34, 33.33, 33.33]
    const threeWay = reconcileProratedAmountsToTotal(
        [
            { rawAmount: 33.33, proratedAmount: 33.33 },
            { rawAmount: 33.33, proratedAmount: 33.33 },
            { rawAmount: 33.33, proratedAmount: 33.33 }
        ],
        100
    );
    assert.deepStrictEqual(threeWay, [33.34, 33.33, 33.33]);
    assert.strictEqual(Math.round(threeWay.reduce((s, n) => s + n, 0) * 100) / 100, 100);

    // (b) 7 items + 12% pre-tax VAT + 10% service - ₱50 discount -> exact breakdownTotal (±₱0.01/leg)
    const raw7 = [125.5, 89.25, 210.0, 45.75, 315.4, 67.1, 147.0];
    const subtotal7 = raw7.reduce((s, n) => s + n, 0); // 1000.00
    const breakdownTotal7 = Math.round((subtotal7 * 1.12 * 1.1 - 50) * 100) / 100; // 1182.00
    const k7 = breakdownTotal7 / subtotal7;
    const reconciled7 = reconcileProratedAmountsToTotal(
        raw7.map((r) => ({ rawAmount: r, proratedAmount: r * k7 })),
        breakdownTotal7
    );
    const sum7 = Math.round(reconciled7.reduce((s, n) => s + n, 0) * 100) / 100;
    assert.strictEqual(sum7, breakdownTotal7);
    reconciled7.forEach((amt, idx) => {
        assert.ok(Math.abs(amt - raw7[idx] * k7) <= 0.011, `Leg ${idx} drifted > ₱0.01`);
    });

    // (c) VAT-inclusive + discount -> no double tax (reconciles cleanly to discounted total)
    const vatInclTotal = 450.0; // 500 subtotal (VAT inclusive) - 50 discount
    const vatIncl = reconcileProratedAmountsToTotal(
        [
            { rawAmount: 200, proratedAmount: 180 },
            { rawAmount: 300, proratedAmount: 270 }
        ],
        vatInclTotal
    );
    assert.deepStrictEqual(vatIncl, [180, 270]);

    // (d) Partial receipt (1 personal + 1 receivable + 1 unselected) + ₱0 promo freebie skipped
    const partial = buildCanonicalReceiptSplits({
        merchant: 'Shopwise',
        totalReceiptItemCount: 3,
        breakdownTotal: 1000,
        personalPayableTotal: 320.5,
        personalItems: [
            { name: 'Coffee Beans', rawPrice: 320.5, proratedAmount: 320.5, category: 'Coffee', categoryId: 'cat_coffee' },
            { name: 'Free Tasting Cup', rawPrice: 0, proratedAmount: 0, category: 'Coffee', categoryId: 'cat_coffee' }
        ],
        receivableItems: [
            { name: 'Milk', quantity: 2, rawPrice: 179.5, proratedAmount: 179.5, contactId: 'c_alice', contactName: 'Alice' }
        ],
        categories: SAMPLE_CATEGORIES,
        createId: (() => {
            let n = 0;
            return () => `s_${++n}`;
        })()
    });
    assert.strictEqual(partial.finalAmount, 500);
    assert.strictEqual(partial.categorySplits.length, 2);
    assert.strictEqual(partial.categorySplits[1].transactionDetails, 'Milk (×2)');
    assert.strictEqual(
        Math.round(partial.categorySplits.reduce((s, leg) => s + leg.amount, 0) * 100) / 100,
        partial.finalAmount
    );
});

test('2. Mixed Multi-Category + Receivable & Duplicate-Debt Guard', () => {
    const result = buildCanonicalReceiptSplits({
        merchant: 'Shopwise',
        totalReceiptItemCount: 4,
        breakdownTotal: 1200,
        personalPayableTotal: 850,
        personalItems: [
            { name: 'Milk', quantity: 2, rawPrice: 300, proratedAmount: 300, category: 'Groceries', categoryId: 'cat_groc' },
            { name: 'Bread', rawPrice: 250, proratedAmount: 250, category: 'Groceries', categoryId: 'cat_groc' },
            { name: 'Detergent', rawPrice: 300, proratedAmount: 300, category: 'Household', categoryId: 'cat_house' }
        ],
        receivableItems: [
            { name: 'Alice Snacks', rawPrice: 350, proratedAmount: 350, contactId: 'c_alice', contactName: 'Alice' }
        ],
        categories: SAMPLE_CATEGORIES
    });

    assert.strictEqual(result.categorySplits.length, 4);
    assert.strictEqual(result.finalAmount, 1200);
    assert.strictEqual(result.personalTotal, 850);
    assert.strictEqual(result.receivableTotal, 350);
    assert.strictEqual(result.dominantCategoryName, 'Groceries');
    assert.strictEqual(result.dominantCategoryId, 'cat_groc');
    assert.strictEqual(result.categorySplits[0].transactionDetails, 'Milk (×2)');
    assert.strictEqual(result.categorySplits[0].categoryId, 'cat_groc');
    assert.strictEqual(result.categorySplits[2].categoryId, 'cat_house');
    assert.strictEqual(result.categorySplits[3].isReceivable, true);
    assert.strictEqual(result.categorySplits[3].contactId, 'c_alice');
    assert.strictEqual(result.transactionDetails, 'Milk (×2), Bread +2 more');
    assert.strictEqual('itemizedBreakdown' in result, false);

    // Receivable split amount helper matches exact receivable total without double-counting
    const tx = {
        type: 'expense',
        amount: result.finalAmount,
        category: result.dominantCategoryName,
        categoryId: result.dominantCategoryId,
        categorySplits: result.categorySplits
    };
    assert.strictEqual(getReceivableSplitAmount(tx), 350);

    // Source-contract assertion: src/firebase/transactions.ts enforces else if between categorySplits & itemizedBreakdown
    const txSource = fs.readFileSync(path.join(ROOT, 'src/firebase/transactions.ts'), 'utf8');
    assert.match(
        txSource,
        /if\s*\(tx\.categorySplits\s*&&\s*tx\.categorySplits\.length\s*>\s*0\)[\s\S]*?\}\s*else\s+if\s*\(tx\.itemizedBreakdown/,
        'Phase 1 of addTransactionsBatch must use else if between categorySplits and itemizedBreakdown'
    );
    assert.match(
        txSource,
        /\}\s*else\s+if\s*\(clonedItems\s*&&\s*clonedItems\.length\s*>\s*0\)/,
        'Phase 2 of addTransactionsBatch must use else if between clonedSplits and clonedItems'
    );
    assert.match(
        txSource,
        /if\s*\(splitPlan\.shouldDeleteItemizedBreakdownField\)\s*\{\s*rawPayload\.itemizedBreakdown\s*=\s*deleteField\(\);/,
        'updateTransaction must delete itemizedBreakdown via deleteField() when shouldDeleteItemizedBreakdownField is true'
    );
});

test('3. Legacy itemizedBreakdown (L1-L4) Read/Edit/Duplicate + Mandatory Fallback Fixture Assertions', () => {
    const fixtureL1 = {
        id: 'tx_l1',
        userId: 'u1',
        type: 'expense',
        amount: 450,
        category: 'Coffee',
        categoryId: 'cat_coffee',
        account: 'BPI Checking',
        accountId: 'acc_bpi',
        date: new Date('2026-10-01T12:00:00Z'),
        merchant: 'Starbucks',
        itemizedBreakdown: [
            { name: 'Iced Latte', price: 200, proratedTotal: 200, category: 'Coffee', categoryId: 'cat_coffee', isReceivable: false },
            { name: 'Croissant', price: 250, proratedTotal: 250, category: 'Groceries', categoryId: 'cat_groc', isReceivable: false }
        ]
    };

    const fixtureL2 = {
        id: 'tx_l2',
        userId: 'u1',
        type: 'expense',
        amount: 600,
        category: 'Groceries',
        categoryId: 'cat_groc',
        account: 'BPI Checking',
        accountId: 'acc_bpi',
        date: new Date('2026-10-02T12:00:00Z'),
        merchant: 'Shopwise',
        itemizedBreakdown: [
            { name: 'Eggs', price: 300, proratedTotal: 300, category: 'Groceries', categoryId: 'cat_groc', isReceivable: false },
            { name: 'Alice Juice', price: 300, proratedTotal: 300, isReceivable: true, assignedContactId: 'c_alice', assignedContactName: 'Alice', debtRecordId: 'd_l2' }
        ],
        linkedDebtRecordIds: ['d_l2']
    };

    const fixtureL3 = {
        id: 'tx_l3',
        userId: 'u1',
        type: 'expense',
        amount: 1000,
        category: 'Groceries',
        categoryId: 'cat_groc',
        account: 'BPI Checking',
        accountId: 'acc_bpi',
        date: new Date('2026-10-03T12:00:00Z'),
        merchant: 'Shopwise',
        itemizedBreakdown: [
            { name: 'Rice', price: 600, proratedTotal: 600, category: 'Groceries', categoryId: 'cat_groc', isReceivable: false },
            { name: 'Alice Meat', price: 400, proratedTotal: 400, isReceivable: true, assignedContactId: 'c_alice', assignedContactName: 'Alice', debtRecordId: 'd_l3' }
        ],
        linkedDebtRecordIds: ['d_l3']
    };

    const fixtureL4 = {
        id: 'tx_l4',
        userId: 'u1',
        type: 'expense',
        amount: 500,
        category: 'Groceries',
        categoryId: 'cat_groc',
        account: 'BPI Checking',
        accountId: 'acc_bpi',
        date: new Date('2026-10-04T12:00:00Z'),
        merchant: 'Shopwise',
        itemizedBreakdown: [
            { name: 'Apples', price: 250, proratedTotal: 250, category: 'Groceries', categoryId: 'cat_groc', isReceivable: false },
            { name: 'Corrupt Share', price: 250, proratedTotal: 250, isReceivable: true, assignedContactId: 'c_alice', assignedContactName: 'Alice' }
        ]
    };

    // Mandatory Fallback Fixture Assertions: omitted FKs strictly undefined
    assert.strictEqual(fixtureL1.categorySplits, undefined);
    assert.strictEqual(fixtureL2.categorySplits, undefined);
    assert.strictEqual(fixtureL3.categorySplits, undefined);
    assert.strictEqual(fixtureL4.categorySplits, undefined);
    assert.strictEqual(fixtureL4.itemizedBreakdown[1].debtRecordId, undefined);

    // Read: projectSoaSplitSubRows & projectSoaLedgerRow expand legacy itemizedBreakdown
    const subRowsL1 = projectSoaSplitSubRows(fixtureL1, SAMPLE_CATEGORIES);
    assert.strictEqual(subRowsL1.length, 2);
    assert.strictEqual(subRowsL1[0].categoryFullPath, 'Food & Dining > Coffee');

    const rowL3 = projectSoaLedgerRow(fixtureL3, 0, SAMPLE_CATEGORIES);
    assert.strictEqual(rowL3.splitSubRows.length, 2);
    assert.strictEqual(rowL3.badges.splitReceivableCount, 1);
    assert.strictEqual(rowL3.badges.itemizedCount, 2);

    // Search & branch filter match legacy itemizedBreakdown
    assert.strictEqual(matchesTransactionSearchQuery(fixtureL1, 'Croissant', SAMPLE_CATEGORIES), true);
    assert.strictEqual(matchesCategoryBranchFilter(fixtureL1, 'cat_groc', SAMPLE_CATEGORIES), true);

    // Edit: hydrateTransactionDraftRows preserves debtRecordId on L3
    const hydratedL3 = hydrateTransactionDraftRows({
        transactionToEdit: fixtureL3,
        accounts: SAMPLE_ACCOUNTS,
        categories: SAMPLE_CATEGORIES
    });
    assert.strictEqual(hydratedL3[0].isSplitExpanded, true);
    assert.strictEqual(hydratedL3[0].splits[1].debtRecordId, 'd_l3');
    assert.strictEqual(hydratedL3[0].splits[1].contactId, 'c_alice');

    // Reconcile L3: preserves settled leg + deletes itemizedBreakdown; blocks dropping settled leg
    const settledDebtL3 = [
        { id: 'd_l3', debtData: { contactId: 'c_alice', contactName: 'Alice', type: 'receivable', amount: 400, amountSettled: 400, remainingAmount: 0, status: 'settled', accountId: 'acc_bpi', accountName: 'BPI Checking', isSplitItem: true } }
    ];
    const planL3 = planSplitDebtReconciliation({
        oldTx: fixtureL3,
        updates: {
            categorySplits: [
                { category: 'Household', categoryId: 'cat_house', amount: 600, transactionDetails: 'Rice', isReceivable: false },
                { category: 'Account Receivable', amount: 400, transactionDetails: 'Alice Meat', isReceivable: true, contactId: 'c_alice', contactName: 'Alice', debtRecordId: 'd_l3' }
            ]
        },
        oldSplitDebtItems: settledDebtL3
    });
    assert.strictEqual(planL3.mode, 'reconcile_splits');
    assert.strictEqual(planL3.preserve.length, 1);
    assert.strictEqual(planL3.shouldDeleteItemizedBreakdownField, true);

    assert.throws(() => planSplitDebtReconciliation({
        oldTx: fixtureL3,
        updates: {
            categorySplits: [
                { category: 'Household', categoryId: 'cat_house', amount: 1000, transactionDetails: 'Rice', isReceivable: false }
            ]
        },
        oldSplitDebtItems: settledDebtL3
    }), /Cannot remove or modify settled split debt/);

    // Reconcile L2: updates unsettled debt in-place
    const unsettledDebtL2 = [
        { id: 'd_l2', debtData: { contactId: 'c_alice', contactName: 'Alice', type: 'receivable', amount: 300, amountSettled: 0, remainingAmount: 300, status: 'pending', accountId: 'acc_bpi', accountName: 'BPI Checking', isSplitItem: true } }
    ];
    const planL2 = planSplitDebtReconciliation({
        oldTx: fixtureL2,
        updates: {
            categorySplits: [
                { category: 'Groceries', categoryId: 'cat_groc', amount: 250, transactionDetails: 'Eggs', isReceivable: false },
                { category: 'Account Receivable', amount: 350, transactionDetails: 'Alice Juice', isReceivable: true, contactId: 'c_alice', contactName: 'Alice', debtRecordId: 'd_l2' }
            ]
        },
        oldSplitDebtItems: unsettledDebtL2
    });
    assert.strictEqual(planL2.mode, 'reconcile_splits');
    assert.strictEqual(planL2.updateInPlace.length, 1);
    assert.strictEqual(planL2.updateInPlace[0].fields.amount, 350);
    assert.strictEqual(planL2.shouldDeleteItemizedBreakdownField, true);

    // Reconcile L4: throws missing debtRecordId
    assert.throws(() => planSplitDebtReconciliation({
        oldTx: fixtureL4,
        updates: {
            categorySplits: mapLegacyItemizedBreakdownToSplits(fixtureL4, SAMPLE_CATEGORIES)
        },
        oldSplitDebtItems: []
    }), /missing debtRecordId/);

    // Metadata-only update { receiptUrl } on L3 returns preserve_non_split + shouldDeleteItemizedBreakdownField: false
    const planMeta = planSplitDebtReconciliation({
        oldTx: fixtureL3,
        updates: { receiptUrl: 'https://example.com/receipt.jpg' },
        oldSplitDebtItems: settledDebtL3
    });
    assert.strictEqual(planMeta.mode, 'preserve_non_split');
    assert.strictEqual(planMeta.shouldDeleteItemizedBreakdownField, false);

    // Duplicate L1, L2, L3, L4: promotes to categorySplits with debtRecordId === undefined & itemizedBreakdown === undefined
    const dupL1 = sanitizeDuplicateTransactionDraft(fixtureL1);
    assert.strictEqual(dupL1.itemizedBreakdown, undefined);
    assert.strictEqual(dupL1.categorySplits.length, 2);

    const dupL2 = sanitizeDuplicateTransactionDraft(fixtureL2);
    assert.strictEqual(dupL2.itemizedBreakdown, undefined);
    assert.strictEqual(dupL2.categorySplits.length, 2);
    assert.strictEqual(dupL2.categorySplits[1].debtRecordId, undefined);

    const dupL3 = sanitizeDuplicateTransactionDraft(fixtureL3);
    assert.strictEqual(dupL3.itemizedBreakdown, undefined);
    assert.strictEqual(dupL3.categorySplits.length, 2);
    assert.strictEqual(dupL3.categorySplits[1].debtRecordId, undefined);

    // L1 Edit + Collapse-to-single-category deletes itemizedBreakdown cleanly
    const hydratedL1 = hydrateTransactionDraftRows({
        transactionToEdit: fixtureL1,
        accounts: SAMPLE_ACCOUNTS,
        categories: SAMPLE_CATEGORIES
    });
    assert.strictEqual(hydratedL1[0].isSplitExpanded, true);
    const collapsedL1Val = validateDraftRow(
        { ...hydratedL1[0], isSplitExpanded: false },
        {
            userId: 'u1',
            accounts: SAMPLE_ACCOUNTS,
            categories: SAMPLE_CATEGORIES,
            contacts: [],
            debtRecords: [],
            isEditMode: true,
            originalTransaction: fixtureL1
        }
    );
    assert.strictEqual(collapsedL1Val.isValid, true);
    assert.strictEqual('categorySplits' in collapsedL1Val.sanitizedData, true);
    assert.strictEqual(collapsedL1Val.sanitizedData.categorySplits, undefined);
    const planCollapseL1 = planSplitDebtReconciliation({
        oldTx: fixtureL1,
        updates: { categorySplits: undefined },
        oldSplitDebtItems: []
    });
    assert.strictEqual(planCollapseL1.mode, 'reconcile_splits');
    assert.strictEqual(planCollapseL1.shouldDeleteItemizedBreakdownField, true);

    // L4 Safe Read & Duplicate
    const subRowsL4 = projectSoaSplitSubRows(fixtureL4, SAMPLE_CATEGORIES);
    assert.strictEqual(subRowsL4.length, 2);
    assert.strictEqual(subRowsL4[1].isReceivable, true);
    const dupL4 = sanitizeDuplicateTransactionDraft(fixtureL4);
    assert.strictEqual(dupL4.itemizedBreakdown, undefined);
    assert.strictEqual(dupL4.categorySplits.length, 2);
    assert.strictEqual(dupL4.categorySplits[1].debtRecordId, undefined);
});

test('4. Copilot Receipt Staging & MCP Source Contracts', () => {
    const resolved = resolveCopilotReceiptStaging({
        items: [
            { name: 'Latte', quantity: 2, totalPrice: 300, suggestedCategory: 'Food & Dining > Coffee' },
            { name: 'Soap', totalPrice: 300, suggestedCategory: 'Household' }
        ],
        categories: SAMPLE_CATEGORIES,
        totalAmount: 650
    });
    assert.strictEqual(resolved.canAutoStage, true);
    assert.strictEqual(resolved.categorySplits.length, 2);
    assert.strictEqual(
        Math.round(resolved.categorySplits.reduce((s, leg) => s + leg.amount, 0) * 100) / 100,
        650
    );
    assert.strictEqual(resolved.transactionDetails, 'Latte (×2), Soap');
    assert.strictEqual(resolved.dominantCategoryName, 'Coffee');
    assert.strictEqual(resolved.dominantCategoryId, 'cat_coffee');

    // Unmatched item blocks staging with categorySplits: []
    const blocked = resolveCopilotReceiptStaging({
        items: [
            { name: 'Mystery Box', totalPrice: 200, suggestedCategory: 'NonExistentCat' }
        ],
        categories: SAMPLE_CATEGORIES,
        totalAmount: 200
    });
    assert.strictEqual(blocked.canAutoStage, false);
    assert.deepStrictEqual(blocked.categorySplits, []);

    // Source contracts: AiChatDrawer sends categorySplits & mcp-server AddTransactionSchema accepts categorySplits + transactionDetails
    const drawerSrc = fs.readFileSync(path.join(ROOT, 'src/components/AiChatDrawer.tsx'), 'utf8');
    assert.match(drawerSrc, /categorySplits:\s*stagingResolution\.categorySplits/);
    assert.match(drawerSrc, /totalAmount:\s*breakdown\.total/);

    const mcpIndexSrc = fs.readFileSync(path.join(ROOT, 'mcp-server/src/tools/index.ts'), 'utf8');
    assert.match(mcpIndexSrc, /transactionDetails:\s*z\.string\(\)\.optional\(\)/);
    assert.match(mcpIndexSrc, /categorySplits:\s*z\.array\(/);

    const receiptModalSrc = fs.readFileSync(path.join(ROOT, 'src/components/ReceiptScannerModal.tsx'), 'utf8');
    assert.match(
        receiptModalSrc,
        /e\.key\s*===\s*'Escape'\s*&&\s*!e\.defaultPrevented/,
        'ReceiptScannerModal must guard Escape dismissal with !e.defaultPrevented for Combobox two-stage parity'
    );

    assert.strictEqual(formatReceiptSplitItemDetails('  Milk  ', 3), 'Milk (×3)');
    assert.strictEqual(formatReceiptSplitItemDetails('', 1), 'Receipt item');
});
