/**
 * @purpose TDD test suite for granular per-debt split reconciliation, frontend validator debtRecordId preservation,
 *          non-split linkedDebtRecordIds safety, Guard 2 split expansion blocks, and AddTransactionModal settled lock UI (AGE-46 / #41).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    planSplitDebtReconciliation,
    isDebtRecordSettled,
    signedDebtImpact,
    formatSplitDebtDescription,
    resolveSplitDebtNotesForCreate
} from '../src/utils/splitDebtReconciliation.ts';
import {
    hydrateTransactionDraftRows,
    validateDraftRow,
    sanitizeDuplicateTransactionDraft
} from '../src/utils/validators.ts';

test('1. Shopwise Happy Path: Edit personal split category, personal amount, and parent metadata alongside a settled receivable', () => {
    const oldTx = {
        type: 'expense',
        amount: 8723.98,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        category: 'Food & Drinks',
        merchant: 'Shopwise',
        categorySplits: [
            { id: 's1', category: 'Food & Drinks', categoryId: 'cat_food', amount: 4560.23, isReceivable: false },
            { id: 's2', category: 'Self Care', categoryId: 'cat_self', amount: 2000.00, isReceivable: false },
            { id: 's3', category: 'Supplies', categoryId: 'cat_sup', amount: 800.00, isReceivable: false },
            { id: 's4', category: 'Snacks', categoryId: 'cat_snk', amount: 363.75, isReceivable: false },
            {
                id: 's5',
                category: 'Account Receivable',
                amount: 1000.00,
                isReceivable: true,
                debtType: 'receivable',
                contactId: 'c_marven',
                contactName: 'Marven Xaviery Manzano',
                debtRecordId: 'd_marven'
            }
        ],
        linkedDebtRecordIds: ['d_marven']
    };

    const oldSplitDebtItems = [
        {
            id: 'd_marven',
            debtData: {
                contactId: 'c_marven',
                contactName: 'Marven Xaviery Manzano',
                type: 'receivable',
                amount: 1000.00,
                amountSettled: 1000.00,
                remainingAmount: 0,
                status: 'settled',
                notes: 'Custom /debts note',
                accountId: 'acc_bpi_cc',
                accountName: 'BPI CC',
                isSplitItem: true
            }
        }
    ];

    const updates = {
        type: 'expense',
        amount: 8663.75,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        category: 'Groceries',
        merchant: 'Shopwise Cubao',
        categorySplits: [
            { id: 's1', category: 'Groceries', categoryId: 'cat_groceries', amount: 4500.00, isReceivable: false },
            { id: 's2', category: 'Self Care', categoryId: 'cat_self', amount: 2000.00, isReceivable: false },
            { id: 's3', category: 'Supplies', categoryId: 'cat_sup', amount: 800.00, isReceivable: false },
            { id: 's4', category: 'Snacks', categoryId: 'cat_snk', amount: 363.75, isReceivable: false },
            {
                id: 's5',
                category: 'Account Receivable',
                amount: 1000.00,
                isReceivable: true,
                debtType: 'receivable',
                contactId: 'c_marven',
                contactName: 'Marven Xaviery Manzano',
                debtRecordId: 'd_marven'
            }
        ]
    };

    const plan = planSplitDebtReconciliation({
        oldTx,
        updates,
        oldSplitDebtItems,
        resolvedContactNames: { c_marven: 'Marven Xaviery Manzano' },
        resolvedAccountName: 'BPI CC'
    });

    assert.strictEqual(plan.mode, 'reconcile_splits');
    assert.deepStrictEqual(plan.preserve, [
        { debtRecordId: 'd_marven', splitIndex: 4, isSettled: true }
    ]);
    assert.strictEqual(plan.preserve[0].notesUpdate, undefined);
    assert.deepStrictEqual(plan.updateInPlace, []);
    assert.deepStrictEqual(plan.create, []);
    assert.deepStrictEqual(plan.delete, []);
    assert.deepStrictEqual(plan.contactDeltas, {});
    assert.deepStrictEqual(plan.keptDebtRecordIds, ['d_marven']);
    assert.strictEqual(plan.reconciledSplits?.[4]?.debtRecordId, 'd_marven');
    assert.strictEqual(plan.shouldDeleteCategorySplitsField, false);
    assert.strictEqual(plan.shouldUpdateLinkedDebtIdsField, true);
});

test('2. Partial Settlement Lock: Settled leg with amountSettled = 400 / 1000 is preserved unchanged and rejects amount/contact/direction/removal mutations', () => {
    assert.strictEqual(isDebtRecordSettled({ amountSettled: 0 }), false);
    assert.strictEqual(isDebtRecordSettled({ amountSettled: 0.001 }), false);
    assert.strictEqual(isDebtRecordSettled({ amountSettled: 400 }), true);

    const oldTx = {
        type: 'expense',
        amount: 2000,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        category: 'Groceries',
        categorySplits: [
            { id: 's1', category: 'Groceries', amount: 1000, isReceivable: false },
            {
                id: 's2',
                category: 'Account Receivable',
                amount: 1000,
                isReceivable: true,
                debtType: 'receivable',
                contactId: 'c_marven',
                contactName: 'Marven',
                debtRecordId: 'd_marven'
            }
        ],
        linkedDebtRecordIds: ['d_marven']
    };

    const oldSplitDebtItems = [
        {
            id: 'd_marven',
            debtData: {
                contactId: 'c_marven',
                contactName: 'Marven',
                type: 'receivable',
                amount: 1000,
                amountSettled: 400,
                remainingAmount: 600,
                status: 'partial',
                accountId: 'acc_bpi_cc',
                accountName: 'BPI CC',
                isSplitItem: true
            }
        }
    ];

    // (a) Unchanged passes & preserves in-place
    const okPlan = planSplitDebtReconciliation({
        oldTx,
        updates: {
            amount: 2200,
            categorySplits: [
                { id: 's1', category: 'Groceries', amount: 1200, isReceivable: false },
                { ...oldTx.categorySplits[1] }
            ]
        },
        oldSplitDebtItems
    });
    assert.strictEqual(okPlan.preserve.length, 1);
    assert.strictEqual(okPlan.preserve[0].isSettled, true);

    // (b) Changing amount 1000 -> 1050 throws
    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: {
            amount: 2050,
            categorySplits: [
                { id: 's1', category: 'Groceries', amount: 1000, isReceivable: false },
                { ...oldTx.categorySplits[1], amount: 1050 }
            ]
        },
        oldSplitDebtItems
    }), /Cannot change amount on settled split debt/);

    // (c) Changing amount within tolerance 1000 -> 1000.003 passes
    const tolPlan = planSplitDebtReconciliation({
        oldTx,
        updates: {
            amount: 2000.003,
            categorySplits: [
                { id: 's1', category: 'Groceries', amount: 1000, isReceivable: false },
                { ...oldTx.categorySplits[1], amount: 1000.003 }
            ]
        },
        oldSplitDebtItems
    });
    assert.strictEqual(tolPlan.preserve[0].debtRecordId, 'd_marven');

    // (d) Changing contactId throws
    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                { id: 's1', category: 'Groceries', amount: 1000, isReceivable: false },
                { ...oldTx.categorySplits[1], contactId: 'c_alice', contactName: 'Alice' }
            ]
        },
        oldSplitDebtItems
    }), /Cannot change contact on settled split debt/);

    // (e) Changing debtType throws
    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                { id: 's1', category: 'Groceries', amount: 1000, isReceivable: false },
                { ...oldTx.categorySplits[1], debtType: 'payable' }
            ]
        },
        oldSplitDebtItems
    }), /Cannot change debt direction on settled split debt/);

    // (f) Removing the settled split or unchecking isReceivable throws
    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                { id: 's1', category: 'Groceries', amount: 2000, isReceivable: false }
            ]
        },
        oldSplitDebtItems
    }), /Cannot remove or modify settled split debt/);

    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                { id: 's1', category: 'Groceries', amount: 1000, isReceivable: false },
                { id: 's2', category: 'Food & Drinks', amount: 1000, isReceivable: false }
            ]
        },
        oldSplitDebtItems
    }), /Cannot remove or modify settled split debt/);

    // (g) Collapsing splits (categorySplits: undefined) throws
    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: { categorySplits: undefined },
        oldSplitDebtItems
    }), /Cannot remove or modify settled split debt/);
});

test('3. Parent Account & Type Immutability (2A): Changing accountId or type throws when any linked split debt is settled', () => {
    const oldTx = {
        type: 'expense',
        amount: 2000,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        category: 'Groceries',
        categorySplits: [
            { id: 's1', category: 'Groceries', amount: 1000, isReceivable: false },
            {
                id: 's2',
                category: 'Account Receivable',
                amount: 1000,
                isReceivable: true,
                debtType: 'receivable',
                contactId: 'c_marven',
                contactName: 'Marven',
                debtRecordId: 'd_marven'
            }
        ],
        linkedDebtRecordIds: ['d_marven']
    };

    const oldSplitDebtItems = [
        {
            id: 'd_marven',
            debtData: {
                contactId: 'c_marven',
                contactName: 'Marven',
                type: 'receivable',
                amount: 1000,
                amountSettled: 1000,
                remainingAmount: 0,
                status: 'settled',
                accountId: 'acc_bpi_cc',
                accountName: 'BPI CC',
                isSplitItem: true
            }
        }
    ];

    // (a) Changing updates.accountId throws even on partial update without categorySplits
    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: { accountId: 'acc_gcash', account: 'GCash' },
        oldSplitDebtItems
    }), /Cannot change funding account/);

    // (b) Changing updates.type throws
    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: { type: 'transfer' },
        oldSplitDebtItems
    }), /Cannot change transaction type/);

    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: { type: 'income' },
        oldSplitDebtItems
    }), /Cannot change transaction type/);

    // (c) Passing unchanged accountId and type succeeds
    const plan = planSplitDebtReconciliation({
        oldTx,
        updates: { accountId: 'acc_bpi_cc', account: 'BPI CC', type: 'expense' },
        oldSplitDebtItems
    });
    assert.strictEqual(plan.mode, 'noop');
});

test('4. Granular Multi-Person Split: Keep Settled Person A while updating Unsettled Person B in-place, adding Person C, and deleting Unsettled Person D', () => {
    const oldTx = {
        type: 'expense',
        amount: 2800,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        category: 'Dining',
        merchant: 'Bistro',
        categorySplits: [
            { id: 's0', category: 'Dining', amount: 1000, isReceivable: false },
            { id: 's1', category: 'Account Receivable', amount: 1000, isReceivable: true, debtType: 'receivable', contactId: 'c_alice', contactName: 'Alice', debtRecordId: 'd_a' },
            { id: 's2', category: 'Account Receivable', amount: 500, isReceivable: true, debtType: 'receivable', contactId: 'c_bob', contactName: 'Bob', debtRecordId: 'd_b' },
            { id: 's3', category: 'Account Receivable', amount: 300, isReceivable: true, debtType: 'receivable', contactId: 'c_dan', contactName: 'Dan', debtRecordId: 'd_d' }
        ],
        linkedDebtRecordIds: ['d_a', 'd_b', 'd_d']
    };

    const oldSplitDebtItems = [
        {
            id: 'd_a',
            debtData: { contactId: 'c_alice', contactName: 'Alice', type: 'receivable', amount: 1000, amountSettled: 1000, remainingAmount: 0, status: 'settled', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true }
        },
        {
            id: 'd_b',
            debtData: { contactId: 'c_bob', contactName: 'Bob', type: 'receivable', amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending', notes: 'Original /debts note', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true }
        },
        {
            id: 'd_d',
            debtData: { contactId: 'c_dan', contactName: 'Dan', type: 'receivable', amount: 300, amountSettled: 0, remainingAmount: 300, status: 'pending', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true }
        }
    ];

    const plan = planSplitDebtReconciliation({
        oldTx,
        updates: {
            amount: 3150,
            categorySplits: [
                { id: 's0', category: 'Dining', amount: 1000, isReceivable: false },
                { id: 's1', category: 'Account Receivable', amount: 1000, isReceivable: true, debtType: 'receivable', contactId: 'c_alice', contactName: 'Alice', debtRecordId: 'd_a' },
                { id: 's2', category: 'Account Receivable', amount: 750, isReceivable: true, debtType: 'receivable', contactId: 'c_bob', contactName: 'Bob', debtRecordId: 'd_b' },
                { id: 's4', category: 'Account Receivable', amount: 400, isReceivable: true, debtType: 'receivable', contactId: 'c_cara', contactName: 'Cara' }
            ]
        },
        oldSplitDebtItems,
        resolvedContactNames: { c_alice: 'Alice', c_bob: 'Bob', c_cara: 'Cara' },
        resolvedAccountName: 'BPI CC'
    });

    assert.strictEqual(plan.mode, 'reconcile_splits');
    assert.deepStrictEqual(plan.preserve, [{ debtRecordId: 'd_a', splitIndex: 1, isSettled: true }]);
    assert.strictEqual(plan.updateInPlace.length, 1);
    assert.strictEqual(plan.updateInPlace[0].debtRecordId, 'd_b');
    assert.strictEqual(plan.updateInPlace[0].fields.amount, 750);
    assert.strictEqual(plan.updateInPlace[0].fields.remainingAmount, 750);
    assert.strictEqual(plan.updateInPlace[0].fields.notes, undefined);
    assert.strictEqual(plan.create.length, 1);
    assert.strictEqual(plan.create[0].splitIndex, 3);
    assert.strictEqual(plan.create[0].fields.contactId, 'c_cara');
    assert.strictEqual(plan.create[0].fields.amount, 400);
    assert.strictEqual(plan.delete.length, 1);
    assert.strictEqual(plan.delete[0].debtRecordId, 'd_d');
    assert.deepStrictEqual(plan.contactDeltas, {
        c_bob: 250,
        c_cara: 400,
        c_dan: -300
    });
    assert.deepStrictEqual(plan.keptDebtRecordIds, ['d_a', 'd_b']);
});

test('5. Unsettled Contact Reassignment & Debt Direction Flip: Exact signed contactDeltas', () => {
    assert.strictEqual(signedDebtImpact('receivable', 500), 500);
    assert.strictEqual(signedDebtImpact('payable', 500), -500);

    // (a) Unsettled receivable d_b (500, Bob) reassigned to Cara (600, receivable)
    const planA = planSplitDebtReconciliation({
        oldTx: {
            type: 'expense',
            amount: 500,
            account: 'GCash',
            accountId: 'acc_gcash',
            categorySplits: [
                { id: 's1', category: 'Account Receivable', amount: 500, isReceivable: true, debtType: 'receivable', contactId: 'c_bob', contactName: 'Bob', debtRecordId: 'd_b' }
            ],
            linkedDebtRecordIds: ['d_b']
        },
        updates: {
            amount: 600,
            categorySplits: [
                { id: 's1', category: 'Account Receivable', amount: 600, isReceivable: true, debtType: 'receivable', contactId: 'c_cara', contactName: 'Cara', debtRecordId: 'd_b' }
            ]
        },
        oldSplitDebtItems: [
            { id: 'd_b', debtData: { contactId: 'c_bob', contactName: 'Bob', type: 'receivable', amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending', accountId: 'acc_gcash', accountName: 'GCash', isSplitItem: true } }
        ],
        resolvedContactNames: { c_cara: 'Cara' }
    });
    assert.strictEqual(planA.updateInPlace[0].debtRecordId, 'd_b');
    assert.strictEqual(planA.updateInPlace[0].fields.contactId, 'c_cara');
    assert.deepStrictEqual(planA.contactDeltas, { c_bob: -500, c_cara: 600 });

    // (b) 1-to-N Split Debt (payable) unsettled d_p (500, Bob) changed to 700 (payable)
    const planB = planSplitDebtReconciliation({
        oldTx: {
            type: 'income',
            amount: 500,
            debtType: 'payable',
            account: 'GCash',
            accountId: 'acc_gcash',
            category: 'Debt / Receivable',
            categorySplits: [
                { id: 's1', category: 'Account Receivable', amount: 500, isReceivable: true, debtType: 'payable', contactId: 'c_bob', contactName: 'Bob', debtRecordId: 'd_p' }
            ],
            linkedDebtRecordIds: ['d_p']
        },
        updates: {
            amount: 700,
            categorySplits: [
                { id: 's1', category: 'Account Receivable', amount: 700, isReceivable: true, debtType: 'payable', contactId: 'c_bob', contactName: 'Bob', debtRecordId: 'd_p' }
            ]
        },
        oldSplitDebtItems: [
            { id: 'd_p', debtData: { contactId: 'c_bob', contactName: 'Bob', type: 'payable', amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending', accountId: 'acc_gcash', accountName: 'GCash', isSplitItem: true } }
        ]
    });
    assert.deepStrictEqual(planB.contactDeltas, { c_bob: -200 });

    // (c) Unsettled d_f (500, Bob, receivable) flipped to payable (500, Bob)
    const planC = planSplitDebtReconciliation({
        oldTx: {
            type: 'expense',
            amount: 500,
            debtType: 'receivable',
            account: 'GCash',
            accountId: 'acc_gcash',
            category: 'Debt / Receivable',
            categorySplits: [
                { id: 's1', category: 'Account Receivable', amount: 500, isReceivable: true, debtType: 'receivable', contactId: 'c_bob', contactName: 'Bob', debtRecordId: 'd_f' }
            ],
            linkedDebtRecordIds: ['d_f']
        },
        updates: {
            type: 'income',
            debtType: 'payable',
            categorySplits: [
                { id: 's1', category: 'Account Receivable', amount: 500, isReceivable: true, debtType: 'payable', contactId: 'c_bob', contactName: 'Bob', debtRecordId: 'd_f' }
            ]
        },
        oldSplitDebtItems: [
            { id: 'd_f', debtData: { contactId: 'c_bob', contactName: 'Bob', type: 'receivable', amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending', accountId: 'acc_gcash', accountName: 'GCash', isSplitItem: true } }
        ]
    });
    assert.deepStrictEqual(planC.contactDeltas, { c_bob: -1000 });
});

test('6. Duplicate Contacts on Same Transaction: 1 Settled + 1 Unsettled for Marven (ID match + net contactDelta aggregation)', () => {
    const oldTx = {
        type: 'expense',
        amount: 1500,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        categorySplits: [
            { id: 's1', category: 'Account Receivable', amount: 1000, isReceivable: true, debtType: 'receivable', contactId: 'c_marven', contactName: 'Marven', debtRecordId: 'd_m1' },
            { id: 's2', category: 'Account Receivable', amount: 500, isReceivable: true, debtType: 'receivable', contactId: 'c_marven', contactName: 'Marven', debtRecordId: 'd_m2' }
        ],
        linkedDebtRecordIds: ['d_m1', 'd_m2']
    };
    const oldSplitDebtItems = [
        { id: 'd_m1', debtData: { contactId: 'c_marven', contactName: 'Marven', type: 'receivable', amount: 1000, amountSettled: 1000, remainingAmount: 0, status: 'settled', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true } },
        { id: 'd_m2', debtData: { contactId: 'c_marven', contactName: 'Marven', type: 'receivable', amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true } }
    ];

    // (a) Edit d_m2 to 650 and add third Marven split 200
    const planA = planSplitDebtReconciliation({
        oldTx,
        updates: {
            amount: 1850,
            categorySplits: [
                { id: 's1', category: 'Account Receivable', amount: 1000, isReceivable: true, debtType: 'receivable', contactId: 'c_marven', contactName: 'Marven', debtRecordId: 'd_m1' },
                { id: 's2', category: 'Account Receivable', amount: 650, isReceivable: true, debtType: 'receivable', contactId: 'c_marven', contactName: 'Marven', debtRecordId: 'd_m2' },
                { id: 's3', category: 'Account Receivable', amount: 200, isReceivable: true, debtType: 'receivable', contactId: 'c_marven', contactName: 'Marven' }
            ]
        },
        oldSplitDebtItems
    });
    assert.strictEqual(planA.preserve[0].debtRecordId, 'd_m1');
    assert.strictEqual(planA.updateInPlace[0].debtRecordId, 'd_m2');
    assert.strictEqual(planA.updateInPlace[0].fields.amount, 650);
    assert.strictEqual(planA.create.length, 1);
    assert.strictEqual(planA.create[0].fields.amount, 200);
    assert.deepStrictEqual(planA.contactDeltas, { c_marven: 350 });

    // (b) Delete d_m2 while keeping d_m1
    const planB = planSplitDebtReconciliation({
        oldTx,
        updates: {
            amount: 1000,
            categorySplits: [
                { id: 's1', category: 'Account Receivable', amount: 1000, isReceivable: true, debtType: 'receivable', contactId: 'c_marven', contactName: 'Marven', debtRecordId: 'd_m1' }
            ]
        },
        oldSplitDebtItems
    });
    assert.strictEqual(planB.preserve[0].debtRecordId, 'd_m1');
    assert.strictEqual(planB.delete[0].debtRecordId, 'd_m2');
    assert.deepStrictEqual(planB.contactDeltas, { c_marven: -500 });

    // (c) Duplicate debtRecordId: 'd_m1' on two incoming splits throws duplicate-reference error
    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                { id: 's1', category: 'Account Receivable', amount: 1000, isReceivable: true, debtType: 'receivable', contactId: 'c_marven', contactName: 'Marven', debtRecordId: 'd_m1' },
                { id: 's2', category: 'Account Receivable', amount: 500, isReceivable: true, debtType: 'receivable', contactId: 'c_marven', contactName: 'Marven', debtRecordId: 'd_m1' }
            ]
        },
        oldSplitDebtItems
    }), /Duplicate split debt reference/);
});

test('7. Corrupted Persisted Splits Without debtRecordId Throw Before Writes', () => {
    const oldTx = {
        type: 'expense',
        amount: 1500,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        categorySplits: [
            { id: 's1', category: 'Account Receivable', amount: 1000, isReceivable: true, contactId: 'c_marven', contactName: 'Marven' },
            { id: 's2', category: 'Account Receivable', amount: 500, isReceivable: true, contactId: 'c_marven', contactName: 'Marven' }
        ],
        linkedDebtRecordIds: ['d_leg1', 'd_leg2']
    };
    assert.strictEqual(oldTx.categorySplits[0].debtRecordId, undefined);
    const oldSplitDebtItems = [
        { id: 'd_leg1', debtData: { contactId: 'c_marven', contactName: 'Marven', type: 'receivable', amount: 1000, amountSettled: 1000, remainingAmount: 0, status: 'settled', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true } },
        { id: 'd_leg2', debtData: { contactId: 'c_marven', contactName: 'Marven', type: 'receivable', amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true } }
    ];

    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: {
            amount: 1600,
            categorySplits: [
                { id: 's1', category: 'Account Receivable', amount: 1000, isReceivable: true, contactId: 'c_marven', contactName: 'Marven' },
                { id: 's2', category: 'Account Receivable', amount: 600, isReceivable: true, contactId: 'c_marven', contactName: 'Marven' }
            ]
        },
        oldSplitDebtItems
    }), /Corrupted split transaction: existing debt split.*missing debtRecordId/);
});

test('8. Unchanged Unsettled Split & /debts Notes Protection', () => {
    // (a) Unsettled split unchanged -> goes into preserve (zero updateInPlace writes)
    const oldTx = {
        type: 'expense',
        amount: 1500,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        categorySplits: [
            { id: 's1', category: 'Groceries', amount: 1000, isReceivable: false },
            { id: 's2', category: 'Account Receivable', amount: 500, isReceivable: true, debtType: 'receivable', contactId: 'c_alice', contactName: 'Alice', debtRecordId: 'd_u1' }
        ],
        linkedDebtRecordIds: ['d_u1']
    };
    const oldSplitDebtItems = [
        { id: 'd_u1', debtData: { contactId: 'c_alice', contactName: 'Alice', type: 'receivable', amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending', notes: 'Edited on /debts', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true } }
    ];

    const planA = planSplitDebtReconciliation({
        oldTx,
        updates: {
            amount: 1600,
            categorySplits: [
                { id: 's1', category: 'Groceries', amount: 1100, isReceivable: false },
                { id: 's2', category: 'Account Receivable', amount: 500, isReceivable: true, debtType: 'receivable', contactId: 'c_alice', contactName: 'Alice', debtRecordId: 'd_u1' }
            ]
        },
        oldSplitDebtItems,
        resolvedAccountName: 'BPI CC'
    });
    assert.deepStrictEqual(planA.preserve, [{ debtRecordId: 'd_u1', splitIndex: 1, isSettled: false }]);
    assert.deepStrictEqual(planA.updateInPlace, []);

    // (b) Unsettled expense split edited 500 -> 600 (split.notes === undefined, old.notes === 'Edited on /debts')
    const planB = planSplitDebtReconciliation({
        oldTx,
        updates: {
            amount: 1600,
            categorySplits: [
                { id: 's1', category: 'Groceries', amount: 1000, isReceivable: false },
                { id: 's2', category: 'Account Receivable', amount: 600, isReceivable: true, debtType: 'receivable', contactId: 'c_alice', contactName: 'Alice', debtRecordId: 'd_u1' }
            ]
        },
        oldSplitDebtItems,
        resolvedAccountName: 'BPI CC'
    });
    assert.strictEqual(planB.updateInPlace.length, 1);
    assert.strictEqual(planB.updateInPlace[0].fields.notes, undefined);
    assert.strictEqual('notes' in planB.updateInPlace[0].fields, false);

    // (c) debt-mode split where user explicitly edits split.notes ('Old' -> 'Updated note')
    const oldDebtModeTx = {
        type: 'expense',
        amount: 1500,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        category: 'Debt / Receivable',
        debtType: 'receivable',
        categorySplits: [
            { id: 's1', category: 'Account Receivable', amount: 1000, notes: 'Old', isReceivable: true, debtType: 'receivable', contactId: 'c_marven', contactName: 'Marven', debtRecordId: 'd_s' },
            { id: 's2', category: 'Account Receivable', amount: 500, notes: 'Old', isReceivable: true, debtType: 'receivable', contactId: 'c_alice', contactName: 'Alice', debtRecordId: 'd_u' }
        ],
        linkedDebtRecordIds: ['d_s', 'd_u']
    };
    const oldDebtModeItems = [
        { id: 'd_s', debtData: { contactId: 'c_marven', contactName: 'Marven', type: 'receivable', amount: 1000, amountSettled: 500, remainingAmount: 500, status: 'partial', notes: 'Old', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true } },
        { id: 'd_u', debtData: { contactId: 'c_alice', contactName: 'Alice', type: 'receivable', amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending', notes: 'Old', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true } }
    ];
    const planC = planSplitDebtReconciliation({
        oldTx: oldDebtModeTx,
        updates: {
            categorySplits: [
                { id: 's1', category: 'Account Receivable', amount: 1000, notes: 'Updated note', isReceivable: true, debtType: 'receivable', contactId: 'c_marven', contactName: 'Marven', debtRecordId: 'd_s' },
                { id: 's2', category: 'Account Receivable', amount: 500, notes: 'Updated note', isReceivable: true, debtType: 'receivable', contactId: 'c_alice', contactName: 'Alice', debtRecordId: 'd_u' }
            ]
        },
        oldSplitDebtItems: oldDebtModeItems
    });
    assert.strictEqual(planC.preserve[0].debtRecordId, 'd_s');
    assert.strictEqual(planC.preserve[0].notesUpdate, 'Updated note');
    assert.strictEqual(planC.updateInPlace[0].debtRecordId, 'd_u');
    assert.strictEqual(planC.updateInPlace[0].fields.notes, 'Updated note');
});

test('9. Unsettled Parent Account Swap Syncs Split Debt Metadata (No Contact Delta)', () => {
    const oldTx = {
        type: 'expense',
        amount: 1000,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        categorySplits: [
            { id: 's1', category: 'Groceries', amount: 500, isReceivable: false },
            { id: 's2', category: 'Account Receivable', amount: 500, isReceivable: true, debtType: 'receivable', contactId: 'c_alice', contactName: 'Alice', debtRecordId: 'd_u' }
        ],
        linkedDebtRecordIds: ['d_u']
    };
    const oldSplitDebtItems = [
        { id: 'd_u', debtData: { contactId: 'c_alice', contactName: 'Alice', type: 'receivable', amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true } }
    ];

    // (a) Partial update without categorySplits
    const planA = planSplitDebtReconciliation({
        oldTx,
        updates: { accountId: 'acc_gcash', account: 'GCash' },
        oldSplitDebtItems,
        resolvedAccountName: 'GCash'
    });
    assert.strictEqual(planA.mode, 'sync_account_only');
    assert.strictEqual(planA.updateInPlace.length, 1);
    assert.strictEqual(planA.updateInPlace[0].fields.accountId, 'acc_gcash');
    assert.strictEqual(planA.updateInPlace[0].fields.accountName, 'GCash');
    assert.deepStrictEqual(planA.contactDeltas, {});

    // (b) Full edit with categorySplits + new accountId
    const planB = planSplitDebtReconciliation({
        oldTx,
        updates: {
            accountId: 'acc_gcash',
            account: 'GCash',
            categorySplits: oldTx.categorySplits
        },
        oldSplitDebtItems,
        resolvedAccountName: 'GCash'
    });
    assert.strictEqual(planB.mode, 'reconcile_splits');
    assert.strictEqual(planB.updateInPlace[0].fields.accountId, 'acc_gcash');
    assert.strictEqual(planB.updateInPlace[0].fields.accountName, 'GCash');
    assert.deepStrictEqual(planB.contactDeltas, {});
});

test('10. Non-Split linkedDebtRecordIds Preservation & Legacy itemizedBreakdown Step 6 Upgrade (4A & AGE-64)', () => {
    // (a) Legacy receipt-scanned tx edited with metadata-only { merchant: 'Shopwise' } preserves non-split without deleting itemizedBreakdown
    const receiptTx = {
        type: 'expense',
        amount: 1500,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        merchant: 'SM',
        itemizedBreakdown: [{ name: 'Milk', debtRecordId: 'd_rcpt', isReceivable: true }],
        linkedDebtRecordIds: ['d_rcpt']
    };
    assert.strictEqual(receiptTx.categorySplits, undefined);
    const receiptItemsSettled = [
        { id: 'd_rcpt', debtData: { contactId: 'c_a', contactName: 'Alice', type: 'receivable', amount: 500, amountSettled: 500, remainingAmount: 0, status: 'settled', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true } }
    ];
    const planReceiptMeta = planSplitDebtReconciliation({
        oldTx: receiptTx,
        updates: { merchant: 'Shopwise' },
        oldSplitDebtItems: receiptItemsSettled
    });
    assert.strictEqual(planReceiptMeta.mode, 'preserve_non_split');
    assert.deepStrictEqual(planReceiptMeta.delete, []);
    assert.strictEqual(planReceiptMeta.shouldDeleteCategorySplitsField, false);
    assert.strictEqual(planReceiptMeta.shouldUpdateLinkedDebtIdsField, false);
    assert.strictEqual(planReceiptMeta.shouldDeleteItemizedBreakdownField, false);

    // (a2) Legacy receipt-scanned tx upgraded via Step 6 preserves settled debt and marks itemizedBreakdown for deletion
    const planReceiptUpgrade = planSplitDebtReconciliation({
        oldTx: receiptTx,
        updates: {
            merchant: 'Shopwise',
            categorySplits: [
                { category: 'Groceries', amount: 1000, isReceivable: false },
                { category: 'Account Receivable', amount: 500, isReceivable: true, contactId: 'c_a', contactName: 'Alice', debtRecordId: 'd_rcpt' }
            ]
        },
        oldSplitDebtItems: receiptItemsSettled
    });
    assert.strictEqual(planReceiptUpgrade.mode, 'reconcile_splits');
    assert.strictEqual(planReceiptUpgrade.preserve.length, 1);
    assert.strictEqual(planReceiptUpgrade.shouldDeleteItemizedBreakdownField, true);

    // (b) Escrow bill_drawdown tx edited with { merchant: 'Spotify' }
    const escrowTx = {
        type: 'expense',
        amount: 549,
        account: 'GCash',
        accountId: 'acc_gcash',
        escrowEntryType: 'bill_drawdown',
        linkedDebtRecordIds: ['d_esc']
    };
    const escrowItems = [
        { id: 'd_esc', debtData: { contactId: 'c_b', contactName: 'Bob', type: 'receivable', amount: 183, amountSettled: 0, remainingAmount: 183, status: 'pending', accountId: 'acc_gcash', accountName: 'GCash', isSplitItem: true } }
    ];
    const planEscrow = planSplitDebtReconciliation({
        oldTx: escrowTx,
        updates: { merchant: 'Spotify' },
        oldSplitDebtItems: escrowItems
    });
    assert.strictEqual(planEscrow.mode, 'preserve_non_split');
    assert.deepStrictEqual(planEscrow.delete, []);
    assert.strictEqual(planEscrow.shouldDeleteCategorySplitsField, false);
    assert.strictEqual(planEscrow.shouldUpdateLinkedDebtIdsField, false);
    assert.strictEqual(planEscrow.shouldDeleteItemizedBreakdownField, false);

    // (c) Dropping settled debt during legacy receipt upgrade throws settled-debt guard; adding splits to escrow throws clear error
    assert.throws(() => planSplitDebtReconciliation({
        oldTx: receiptTx,
        updates: { categorySplits: [{ category: 'Food', amount: 1500, isReceivable: false }] },
        oldSplitDebtItems: receiptItemsSettled
    }), /Cannot remove or modify settled split debt/);

    assert.throws(() => planSplitDebtReconciliation({
        oldTx: escrowTx,
        updates: { categorySplits: [{ category: 'Bills', amount: 549, isReceivable: false }] },
        oldSplitDebtItems: escrowItems
    }), /Cannot add category splits to a subscription escrow transaction/);

    // (d) Attempting to change type on either throws clear error
    assert.throws(() => planSplitDebtReconciliation({
        oldTx: escrowTx,
        updates: { type: 'transfer' },
        oldSplitDebtItems: escrowItems
    }), /Cannot change transaction type on a transaction with linked receipt or escrow debt records/);

    assert.throws(() => planSplitDebtReconciliation({
        oldTx: { ...receiptTx },
        updates: { type: 'income' },
        oldSplitDebtItems: [
            { id: 'd_rcpt', debtData: { contactId: 'c_a', contactName: 'Alice', type: 'receivable', amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true } }
        ]
    }), /Cannot change transaction type on a transaction with linked receipt or escrow debt records/);

    // (e) Escrow bill_drawdown must NEVER emit sync_account_only writes onto shortfall debts (with or without categorySplits key)
    const escrowAccountChangeA = planSplitDebtReconciliation({
        oldTx: escrowTx,
        updates: { accountId: 'acc_bpi', account: 'BPI Savings', categorySplits: undefined },
        oldSplitDebtItems: escrowItems,
        resolvedAccountName: 'BPI Savings'
    });
    assert.strictEqual(escrowAccountChangeA.mode, 'preserve_non_split');
    assert.strictEqual(escrowAccountChangeA.updateInPlace.length, 0);

    const escrowAccountChangeB = planSplitDebtReconciliation({
        oldTx: escrowTx,
        updates: { accountId: 'acc_bpi', account: 'BPI Savings' },
        oldSplitDebtItems: escrowItems,
        resolvedAccountName: 'BPI Savings'
    });
    assert.strictEqual(escrowAccountChangeB.mode, 'preserve_non_split');
    assert.strictEqual(escrowAccountChangeB.updateInPlace.length, 0);
});

test('11. Collapse Splits Behavior: Allowed for Unsettled Splits, Rejected for Settled Splits', () => {
    const oldTx = {
        type: 'expense',
        amount: 1000,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        categorySplits: [
            { id: 's1', category: 'Groceries', amount: 500, isReceivable: false },
            { id: 's2', category: 'Account Receivable', amount: 500, isReceivable: true, debtType: 'receivable', contactId: 'c_u', contactName: 'U', debtRecordId: 'd_u' }
        ],
        linkedDebtRecordIds: ['d_u']
    };
    const oldSplitDebtItems = [
        { id: 'd_u', debtData: { contactId: 'c_u', contactName: 'U', type: 'receivable', amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending', accountId: 'acc_bpi_cc', accountName: 'BPI CC', isSplitItem: true } }
    ];

    const plan = planSplitDebtReconciliation({
        oldTx,
        updates: { categorySplits: undefined },
        oldSplitDebtItems
    });
    assert.strictEqual(plan.mode, 'reconcile_splits');
    assert.strictEqual(plan.delete.length, 1);
    assert.strictEqual(plan.delete[0].debtRecordId, 'd_u');
    assert.deepStrictEqual(plan.contactDeltas, { c_u: -500 });
    assert.strictEqual(plan.shouldDeleteCategorySplitsField, true);
    assert.strictEqual(plan.shouldUpdateLinkedDebtIdsField, true);
    assert.deepStrictEqual(plan.keptDebtRecordIds, []);
});

test('12. Frontend Validators Round-Trip: hydrateTransactionDraftRows + validateDraftRow Preserve debtRecordId & Omit categorySplits on Non-Split Edits', () => {
    const accounts = [{ id: 'acc_bpi', userId: 'u1', name: 'BPI CC', type: 'credit', isDefault: true }];
    const categories = [
        { id: 'cat_food', userId: 'u1', name: 'Food & Drinks', type: 'expense' },
        { id: 'cat_groc', userId: 'u1', name: 'Groceries', type: 'expense' }
    ];
    const contacts = [
        { id: 'c_marven', userId: 'u1', name: 'Marven', currentBalance: 0 },
        { id: 'c_alice', userId: 'u1', name: 'Alice', currentBalance: 500 }
    ];

    // (a) hydrateTransactionDraftRows preserves debtRecordId on expense splits and debt splits
    const expenseTx = {
        id: 'tx_exp_1',
        userId: 'u1',
        type: 'expense',
        amount: 1500,
        category: 'Food & Drinks',
        categoryId: 'cat_food',
        account: 'BPI CC',
        accountId: 'acc_bpi',
        date: new Date('2026-11-18T00:00:00Z'),
        categorySplits: [
            { id: 's1', category: 'Food & Drinks', categoryId: 'cat_food', amount: 500, isReceivable: false },
            { id: 's2', category: 'Account Receivable', amount: 1000, isReceivable: true, debtType: 'receivable', contactId: 'c_marven', contactName: 'Marven', debtRecordId: 'd_marven' }
        ],
        linkedDebtRecordIds: ['d_marven']
    };
    const hydratedExp = hydrateTransactionDraftRows({ transactionToEdit: expenseTx, accounts, categories });
    assert.strictEqual(hydratedExp[0].splits[1].debtRecordId, 'd_marven');

    const debtTx = {
        id: 'tx_debt_1',
        userId: 'u1',
        type: 'income',
        amount: 1000,
        category: 'Debt / Receivable',
        debtType: 'payable',
        account: 'BPI CC',
        accountId: 'acc_bpi',
        date: new Date('2026-11-18T00:00:00Z'),
        categorySplits: [
            { id: 'ds1', category: 'Account Receivable', amount: 600, isReceivable: true, debtType: 'payable', contactId: 'c_marven', contactName: 'Marven', debtRecordId: 'd_pay_1' },
            { id: 'ds2', category: 'Account Receivable', amount: 400, isReceivable: true, debtType: 'payable', contactId: 'c_alice', contactName: 'Alice', debtRecordId: 'd_pay_2' }
        ]
    };
    const hydratedDebt = hydrateTransactionDraftRows({ transactionToEdit: debtTx, accounts, categories });
    assert.strictEqual(hydratedDebt[0].splits[0].debtRecordId, 'd_pay_1');
    assert.strictEqual(hydratedDebt[0].splits[1].debtRecordId, 'd_pay_2');

    // (b) validateDraftRow (isEditMode: true) emits debtRecordId, strips when isReceivable unchecked, strips in create mode
    const editCtx = { userId: 'u1', accounts, categories, contacts, debtRecords: [], isEditMode: true, originalTransaction: expenseTx };
    const valExpEdit = validateDraftRow(hydratedExp[0], editCtx);
    assert.strictEqual(valExpEdit.isValid, true, JSON.stringify(valExpEdit.errors));
    assert.strictEqual(valExpEdit.sanitizedData.categorySplits[1].debtRecordId, 'd_marven');

    const debtEditCtx = { userId: 'u1', accounts, categories, contacts, debtRecords: [], isEditMode: true, originalTransaction: debtTx };
    const valDebtEdit = validateDraftRow(hydratedDebt[0], debtEditCtx);
    assert.strictEqual(valDebtEdit.isValid, true, JSON.stringify(valDebtEdit.errors));
    assert.strictEqual(valDebtEdit.sanitizedData.categorySplits[0].debtRecordId, 'd_pay_1');

    // Uncheck isReceivable -> strips debtRecordId
    const uncheckedRow = {
        ...hydratedExp[0],
        splits: [
            hydratedExp[0].splits[0],
            { ...hydratedExp[0].splits[1], isReceivable: false, category: 'Groceries', categoryId: 'cat_groc' }
        ]
    };
    const valUnchecked = validateDraftRow(uncheckedRow, editCtx);
    assert.strictEqual(valUnchecked.isValid, true);
    assert.strictEqual(valUnchecked.sanitizedData.categorySplits[1].debtRecordId, undefined);

    // Create mode (isEditMode: false) -> strips debtRecordId
    const valCreate = validateDraftRow(hydratedExp[0], { ...editCtx, isEditMode: false, originalTransaction: null });
    assert.strictEqual(valCreate.isValid, true);
    assert.strictEqual(valCreate.sanitizedData.categorySplits[1].debtRecordId, undefined);

    // (c) sanitizeDuplicateTransactionDraft -> hydrateTransactionDraftRows strips debtRecordId
    const dupDraft = sanitizeDuplicateTransactionDraft(expenseTx);
    const hydratedDup = hydrateTransactionDraftRows({ initialDraft: dupDraft, accounts, categories });
    assert.strictEqual(hydratedDup[0].splits[1].debtRecordId, undefined);

    // (d) Legacy itemizedBreakdown hydrates into canonical splits preserving debtRecordId; escrow bill_drawdown omits categorySplits
    const receiptTx = {
        id: 'tx_rcpt',
        userId: 'u1',
        type: 'expense',
        amount: 500,
        category: 'Groceries',
        categoryId: 'cat_groc',
        account: 'BPI CC',
        accountId: 'acc_bpi',
        date: new Date('2026-11-18T00:00:00Z'),
        itemizedBreakdown: [{ name: 'Milk', price: 500, proratedTotal: 500, isReceivable: true, assignedContactId: 'c_m', assignedContactName: 'Marven', debtRecordId: 'd_r' }],
        linkedDebtRecordIds: ['d_r']
    };
    assert.strictEqual(receiptTx.categorySplits, undefined);
    const hydratedRcpt = hydrateTransactionDraftRows({ transactionToEdit: receiptTx, accounts, categories });
    assert.strictEqual(hydratedRcpt[0].isSplitExpanded, true);
    assert.strictEqual(hydratedRcpt[0].splits[0].debtRecordId, 'd_r');
    const valRcpt = validateDraftRow(hydratedRcpt[0], { userId: 'u1', accounts, categories, contacts, debtRecords: [], isEditMode: true, originalTransaction: receiptTx });
    assert.strictEqual(valRcpt.isValid, true);
    assert.strictEqual(valRcpt.sanitizedData.categorySplits.length, 1);
    assert.strictEqual(valRcpt.sanitizedData.categorySplits[0].debtRecordId, 'd_r');

    const escrowTx = {
        id: 'tx_esc',
        userId: 'u1',
        type: 'expense',
        amount: 500,
        category: 'Groceries',
        categoryId: 'cat_groc',
        account: 'BPI CC',
        accountId: 'acc_bpi',
        date: new Date('2026-11-18T00:00:00Z'),
        escrowEntryType: 'bill_drawdown',
        linkedDebtRecordIds: ['d_esc']
    };
    const hydratedEsc = hydrateTransactionDraftRows({ transactionToEdit: escrowTx, accounts, categories });
    const valEsc = validateDraftRow(hydratedEsc[0], { userId: 'u1', accounts, categories, contacts, debtRecords: [], isEditMode: true, originalTransaction: escrowTx });
    assert.strictEqual(valEsc.isValid, true);
    assert.strictEqual('categorySplits' in valEsc.sanitizedData, false);

    // Collapsing existing split tx DOES include 'categorySplits' in sanitizedData (undefined)
    const collapsedExpRow = { ...hydratedExp[0], isSplitExpanded: false };
    const valCollapsed = validateDraftRow(collapsedExpRow, editCtx);
    assert.strictEqual(valCollapsed.isValid, true);
    assert.strictEqual('categorySplits' in valCollapsed.sanitizedData, true);
    assert.strictEqual(valCollapsed.sanitizedData.categorySplits, undefined);
});

test('13. Source Contracts: Guard 2 Whole-Debt Split Expansion Block, transactions.ts Wiring, and AddTransactionModal Settled Row Lock UI', () => {
    const txSrc = fs.readFileSync(path.resolve('src/firebase/transactions.ts'), 'utf-8');
    const modalSrc = fs.readFileSync(path.resolve('src/components/AddTransactionModal.tsx'), 'utf-8');
    const cssSrc = fs.readFileSync(path.resolve('src/components/AddTransactionModal.css'), 'utf-8');

    // transactions.ts Guard 2 + planner wiring + no unconditional Guard 1 throw
    assert.match(txSrc, /updates\.categorySplits\s*&&\s*updates\.categorySplits\.length\s*>\s*0/);
    assert.match(txSrc, /updates\.type\s*!==\s*undefined\s*&&\s*updates\.type\s*!==\s*oldTx\.type/);
    assert.ok(txSrc.includes('planSplitDebtReconciliation'));
    assert.strictEqual(txSrc.includes('Cannot modify split debt allocations: linked debt for'), false);

    // AddTransactionModal.tsx settled lock wiring
    assert.ok(modalSrc.includes('settledDebtById'));
    assert.ok(modalSrc.includes('hasSettledSplitDebt'));
    assert.ok(modalSrc.includes('split-settled-lock-pill'));
    assert.ok(modalSrc.includes('isDisabled={isSplitSettled}'));
    assert.ok(modalSrc.includes('isDisabled={hasSettledSplitDebt || isSettledWholeDebt}'));

    // .cell-details remains writable (zero disabled={)
    const detailsCellMatch = modalSrc.match(/<div className="batch-cell cell-details">([\s\S]*?)<\/div>/);
    assert.ok(detailsCellMatch, 'Expected .batch-cell.cell-details block');
    assert.strictEqual(detailsCellMatch[1].includes('disabled={'), false);

    // AddTransactionModal.css includes settled pill styles
    assert.ok(cssSrc.includes('.split-settled-lock-pill'));
    assert.ok(cssSrc.includes('.split-item-row.is-settled-locked'));
});

test('14. formatSplitDebtDescription & resolveSplitDebtNotesForCreate Precedence (AGE-58 / #68)', () => {
    // 1. Both Details & Notes -> "Details — Notes" (U+2014 em-dash)
    assert.strictEqual(
        formatSplitDebtDescription({ transactionDetails: '  Hotel Room  ', notes: '  Paid upfront  ' }),
        'Hotel Room \u2014 Paid upfront'
    );
    assert.strictEqual(
        resolveSplitDebtNotesForCreate(
            { transactionDetails: 'Hotel Room', notes: 'Paid upfront' },
            { debtType: 'receivable', merchant: 'Marriott', category: 'Travel' }
        ),
        'Hotel Room \u2014 Paid upfront'
    );

    // 2. Details only -> "Details"
    assert.strictEqual(
        formatSplitDebtDescription({ transactionDetails: 'Hotel Room', notes: '   ' }),
        'Hotel Room'
    );
    assert.strictEqual(
        resolveSplitDebtNotesForCreate(
            { transactionDetails: 'Hotel Room', notes: '' },
            { debtType: 'payable', merchant: 'Marriott' }
        ),
        'Hotel Room'
    );

    // 3. Notes only -> "Notes"
    assert.strictEqual(
        formatSplitDebtDescription({ transactionDetails: undefined, notes: 'Paid upfront' }),
        'Paid upfront'
    );
    assert.strictEqual(
        resolveSplitDebtNotesForCreate(
            { transactionDetails: ' ', notes: 'Paid upfront' },
            { debtType: 'receivable', merchant: 'Marriott' }
        ),
        'Paid upfront'
    );

    // 4. Both blank -> undefined for formatSplitDebtDescription, contextual fallback for resolveSplitDebtNotesForCreate
    assert.strictEqual(
        formatSplitDebtDescription({ transactionDetails: '  ', notes: undefined }),
        undefined
    );
    assert.strictEqual(
        resolveSplitDebtNotesForCreate(
            { transactionDetails: '', notes: '' },
            { debtType: 'receivable', merchant: 'Shopwise', category: 'Groceries' }
        ),
        'Split expense: Shopwise'
    );
    assert.strictEqual(
        resolveSplitDebtNotesForCreate(
            {},
            { debtType: 'payable', category: 'Loans' }
        ),
        'Split debt: Loans'
    );
    assert.strictEqual(
        resolveSplitDebtNotesForCreate(
            {},
            { debtType: 'receivable' }
        ),
        'Split expense: Receipt'
    );
});

test('15. Settled L3 Split Details & Notes Edits vs Financial Locks & /debts Note Protection (AGE-58 / #68)', () => {
    const oldTx = {
        type: 'expense',
        amount: 2000,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        merchant: 'Hotel',
        categorySplits: [
            { id: 's1', category: 'Lodging', amount: 1000, isReceivable: false },
            {
                id: 's2',
                category: 'Account Receivable',
                amount: 1000,
                notes: 'Original split note',
                isReceivable: true,
                debtType: 'receivable',
                contactId: 'c_marven',
                contactName: 'Marven',
                debtRecordId: 'd_settled'
            }
        ],
        linkedDebtRecordIds: ['d_settled']
    };

    const oldSplitDebtItems = [
        {
            id: 'd_settled',
            debtData: {
                contactId: 'c_marven',
                contactName: 'Marven',
                type: 'receivable',
                amount: 1000,
                amountSettled: 400,
                remainingAmount: 600,
                status: 'partial',
                notes: 'Manual /debts note',
                accountId: 'acc_bpi_cc',
                accountName: 'BPI CC',
                isSplitItem: true
            }
        }
    ];

    // (a) Unchanged Details & Notes protects manual /debts note (notesUpdate omitted)
    const planUnchanged = planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                oldTx.categorySplits[0],
                { ...oldTx.categorySplits[1] }
            ]
        },
        oldSplitDebtItems
    });
    assert.strictEqual(planUnchanged.preserve.length, 1);
    assert.strictEqual(planUnchanged.preserve[0].isSettled, true);
    assert.strictEqual(planUnchanged.preserve[0].notesUpdate, undefined);

    // (b) Explicit Details & Notes edit on settled split emits notesUpdate: "Details — Notes"
    const planEdited = planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                oldTx.categorySplits[0],
                { ...oldTx.categorySplits[1], transactionDetails: 'Room 402', notes: 'Shared stay' }
            ]
        },
        oldSplitDebtItems
    });
    assert.strictEqual(planEdited.preserve[0].notesUpdate, 'Room 402 \u2014 Shared stay');

    // (c) Blanking both Details & Notes on settled split omits notesUpdate (protects /debts)
    const planCleared = planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                oldTx.categorySplits[0],
                { ...oldTx.categorySplits[1], transactionDetails: undefined, notes: undefined }
            ]
        },
        oldSplitDebtItems
    });
    assert.strictEqual(planCleared.preserve[0].notesUpdate, undefined);

    // (d) Financial mutations on settled split still throw
    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                oldTx.categorySplits[0],
                { ...oldTx.categorySplits[1], amount: 1200, transactionDetails: 'Room 402' }
            ]
        },
        oldSplitDebtItems
    }), /Cannot change amount on settled split debt/);
    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                oldTx.categorySplits[0],
                { ...oldTx.categorySplits[1], contactId: 'c_other', transactionDetails: 'Room 402' }
            ]
        },
        oldSplitDebtItems
    }), /Cannot change contact on settled split debt/);
    assert.throws(() => planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                oldTx.categorySplits[0],
                { ...oldTx.categorySplits[1], debtType: 'payable', transactionDetails: 'Room 402' }
            ]
        },
        oldSplitDebtItems
    }), /Cannot change debt direction on settled split debt/);
});

test('16. Unsettled L2/M1 Split Details Updates & Blank-Clear /debts Note Protection (AGE-58 / #68)', () => {
    const oldTx = {
        type: 'expense',
        amount: 1500,
        account: 'BPI CC',
        accountId: 'acc_bpi_cc',
        merchant: 'Bistro',
        categorySplits: [
            { id: 's1', category: 'Food & Drinks', amount: 1000, isReceivable: false },
            {
                id: 's2',
                category: 'Account Receivable',
                amount: 500,
                notes: 'Lunch',
                isReceivable: true,
                debtType: 'receivable',
                contactId: 'c_alice',
                contactName: 'Alice',
                debtRecordId: 'd_u'
            }
        ],
        linkedDebtRecordIds: ['d_u']
    };
    const oldSplitDebtItems = [
        {
            id: 'd_u',
            debtData: {
                contactId: 'c_alice',
                contactName: 'Alice',
                type: 'receivable',
                amount: 500,
                amountSettled: 0,
                remainingAmount: 500,
                status: 'pending',
                notes: 'Manual /debts lunch note',
                accountId: 'acc_bpi_cc',
                accountName: 'BPI CC',
                isSplitItem: true
            }
        }
    ];

    // (a) Adding transactionDetails on unsettled L2 leg updates DebtRecord.notes via updateInPlace
    const planWithDetails = planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                oldTx.categorySplits[0],
                { ...oldTx.categorySplits[1], transactionDetails: 'Ramen', notes: 'Lunch' }
            ]
        },
        oldSplitDebtItems,
        resolvedAccountName: 'BPI CC'
    });
    assert.strictEqual(planWithDetails.updateInPlace.length, 1);
    assert.strictEqual(planWithDetails.updateInPlace[0].fields.notes, 'Ramen \u2014 Lunch');

    // (b) Clearing both Details & Notes omits fields.notes (protects manual /debts note)
    const planCleared = planSplitDebtReconciliation({
        oldTx,
        updates: {
            categorySplits: [
                oldTx.categorySplits[0],
                { ...oldTx.categorySplits[1], transactionDetails: undefined, notes: undefined }
            ]
        },
        oldSplitDebtItems,
        resolvedAccountName: 'BPI CC'
    });
    assert.strictEqual(planCleared.preserve.length, 1);
    assert.strictEqual(planCleared.updateInPlace.length, 0);
});
