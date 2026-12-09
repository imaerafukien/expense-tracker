/**
 * @purpose Unit tests for Eval Harness V2 helpers: emulator wipe safety guard, V2 Leaf-Account Default
 *          fixtures, deep/partial matchesExpectedArgs operators, and verifyFirestoreState DSL.
 *
 * @primitive Eval Helpers Test Suite
 *
 * @sideEffects Pure in-memory unit tests using mock Firestore DB handles.
 */

import assert from 'node:assert/strict';
import {
    ALLOWED_EVAL_WIPE_UID,
    EVAL_USER_SUBCOLLECTIONS,
    assertEmulatorSafeToWipe,
    wipeEvalUserSubcollections,
    buildV2EvalFixtures,
    matchesExpectedArgs,
    verifyFirestoreState
} from '../test-evals.js';

interface MockDoc {
    id: string;
    data: Record<string, unknown>;
}

/**
 * @purpose Creates a minimal in-memory Firestore Admin mock supporting subcollection reads, doc lookups, and writeBatch deletes.
 */
function createMockDb(initialSubcollections: Record<string, MockDoc[]>) {
    const store = new Map<string, Map<string, Record<string, unknown>>>();
    for (const [col, docs] of Object.entries(initialSubcollections)) {
        const colMap = new Map<string, Record<string, unknown>>();
        for (const d of docs) colMap.set(d.id, d.data);
        store.set(col, colMap);
    }

    const batchSizes: number[] = [];

    const db = {
        collection: (rootName: string) => {
            assert.equal(rootName, 'users');
            return {
                doc: (uid: string) => {
                    void uid;
                    return {
                        collection: (subName: string) => {
                            const colMap = store.get(subName) || new Map<string, Record<string, unknown>>();
                            return {
                                doc: (docId: string) => ({
                                    __subName: subName,
                                    __docId: docId,
                                    get: async () => ({
                                        exists: colMap.has(docId),
                                        id: docId,
                                        data: () => colMap.get(docId)
                                    })
                                }),
                                get: async () => {
                                    const docs = Array.from(colMap.entries()).map(([id, data]) => ({
                                        id,
                                        exists: true,
                                        data: () => data,
                                        ref: { __subName: subName, __docId: id }
                                    }));
                                    return {
                                        empty: docs.length === 0,
                                        size: docs.length,
                                        docs
                                    };
                                }
                            };
                        }
                    };
                }
            };
        },
        batch: () => {
            const ops: Array<{ __subName: string; __docId: string }> = [];
            return {
                delete: (ref: { __subName: string; __docId: string }) => {
                    ops.push(ref);
                },
                commit: async () => {
                    batchSizes.push(ops.length);
                    for (const op of ops) {
                        store.get(op.__subName)?.delete(op.__docId);
                    }
                }
            };
        }
    };

    return { db, store, batchSizes };
}

/**
 * @purpose Runs all V2 eval helper unit tests.
 */
async function runEvalHelperTests(): Promise<void> {
    console.log('===============================================================');
    console.log('🧪 UNIT TESTS: Eval Harness V2 Helpers & Safety Guards');
    console.log('===============================================================\n');

    // 1. assertEmulatorSafeToWipe guard
    assert.throws(
        () => assertEmulatorSafeToWipe(ALLOWED_EVAL_WIPE_UID, {} as NodeJS.ProcessEnv),
        /emulator/i,
        'Must reject unset emulator env'
    );
    assert.throws(
        () => assertEmulatorSafeToWipe(ALLOWED_EVAL_WIPE_UID, { USE_FIREBASE_EMULATORS: 'true' } as NodeJS.ProcessEnv),
        /FIRESTORE_EMULATOR_HOST/i,
        'Must reject USE_FIREBASE_EMULATORS=true alone without FIRESTORE_EMULATOR_HOST'
    );
    assert.throws(
        () => assertEmulatorSafeToWipe('prod-user-999', { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8088' } as NodeJS.ProcessEnv),
        /eval-test-user-001/,
        'Must reject non-eval UID'
    );
    assert.doesNotThrow(() =>
        assertEmulatorSafeToWipe(ALLOWED_EVAL_WIPE_UID, { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8088' } as NodeJS.ProcessEnv)
    );
    console.log('✅ 1. assertEmulatorSafeToWipe guard verified');

    // 2. wipeEvalUserSubcollections chunks <= 450 ops
    assert.equal(EVAL_USER_SUBCOLLECTIONS.length, 12);
    const txDocs: MockDoc[] = Array.from({ length: 500 }, (_, i) => ({
        id: `tx-${i}`,
        data: { amount: i + 1 }
    }));
    const wipeMock = createMockDb({ transactions: txDocs, accounts: [{ id: 'a1', data: { name: 'GCash' } }] });
    await assert.rejects(
        () => wipeEvalUserSubcollections(
            ALLOWED_EVAL_WIPE_UID,
            wipeMock.db as unknown as FirebaseFirestore.Firestore,
            { USE_FIREBASE_EMULATORS: 'true' } as NodeJS.ProcessEnv
        ),
        /FIRESTORE_EMULATOR_HOST/i
    );
    const deletedCount = await wipeEvalUserSubcollections(
        ALLOWED_EVAL_WIPE_UID,
        wipeMock.db as unknown as FirebaseFirestore.Firestore,
        { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8088' } as NodeJS.ProcessEnv
    );
    assert.equal(deletedCount, 501);
    assert.ok(wipeMock.batchSizes.every(sz => sz <= 450), `Batch chunk exceeded 450: ${wipeMock.batchSizes.join(',')}`);
    assert.ok(wipeMock.batchSizes.length >= 2, 'Expected at least 2 batch commits for 501 docs');
    console.log('✅ 2. wipeEvalUserSubcollections <= 450-op batch chunking verified');

    // 3. buildV2EvalFixtures Leaf-Account Default invariant & all V1/V2 IDs
    const fixtures = buildV2EvalFixtures(ALLOWED_EVAL_WIPE_UID);
    assert.equal(
        fixtures.accounts.some(a => a.isGroupHeader && a.isDefault),
        false,
        'Group header must NEVER have isDefault: true'
    );
    const defaultAccounts = fixtures.accounts.filter(a => a.isDefault);
    assert.equal(defaultAccounts.length, 1);
    assert.equal(defaultAccounts[0].id, 'acc_bpi_personal');

    const accountIds = new Set(fixtures.accounts.map(a => a.id));
    for (const id of ['acc_gcash', 'acc_maya', 'acc_bpi_group', 'acc_bpi_personal', 'acc_bpi_savings', 'acc_cash', 'acc_bpi_cc', 'acc_empty_group']) {
        assert.ok(accountIds.has(id), `Missing V2 fixture account: ${id}`);
    }
    const emptyGroup = fixtures.accounts.find(a => a.id === 'acc_empty_group');
    assert.ok(emptyGroup, 'Missing acc_empty_group fixture');
    assert.equal(emptyGroup.isGroupHeader, true);
    assert.equal(emptyGroup.isDefault, false);
    assert.equal(emptyGroup.balance, 0);
    assert.equal(fixtures.accounts.some(a => a.parentAccountId === 'acc_empty_group'), false, 'acc_empty_group must have 0 children');

    const categoryIds = new Set(fixtures.categories.map(c => c.id));
    for (const id of ['cat_food', 'cat_transpo', 'cat_util', 'cat_income', 'cat_subs', 'cat_food_coffee', 'cat_food_groceries']) {
        assert.ok(categoryIds.has(id), `Missing V2 fixture category: ${id}`);
    }
    const contactIds = new Set(fixtures.contacts.map(c => c.id));
    for (const id of ['sarah_chen', 'marco_reyes', 'elena_cruz']) {
        assert.ok(contactIds.has(id), `Missing V2 fixture contact: ${id}`);
    }
    const debtIds = new Set(fixtures.debt_records.map(d => d.id));
    for (const id of ['debt-sample-01', 'debt-sample-02', 'debt-settled-01', 'debt-split-unsettled-01']) {
        assert.ok(debtIds.has(id), `Missing V2 fixture debt: ${id}`);
    }
    const txIds = new Set(fixtures.transactions.map(t => t.id));
    for (const id of [
        'tx-sample-01',
        'tx-sample-02',
        'tx-split-01',
        'tx-cc-01',
        'tx-debt-settled-01',
        'tx-split-receivable-01',
        'tx-transfer-parent-01',
        'tx-transfer-fee-01',
        'tx-escrow-consumed-01',
        'tx-old-march-01'
    ]) {
        assert.ok(txIds.has(id), `Missing V2 fixture transaction: ${id}`);
    }
    assert.ok(fixtures.subscription_pools.some(p => p.id === 'pool-yt-family'));
    assert.ok(Array.isArray(fixtures.escrow_entries) && fixtures.escrow_entries.some(e => e.id === 'escrow-dep-consumed-01'));
    assert.ok(fixtures.investment_categories.some(c => c.id === 'inv-cat-mp2'));
    assert.ok(fixtures.investments.some(inv => inv.id === 'inv-mp2-01'));
    assert.ok(fixtures.investment_logs.some(log => log.id === 'inv-log-01'));
    console.log('✅ 3. buildV2EvalFixtures Leaf-Account invariant & V1/V2 IDs verified');

    // 4. matchesExpectedArgs
    assert.equal(matchesExpectedArgs({ amount: 350, merchant: 'Starbucks Reserve', extra: true }, { amount: 350, merchant: { $icontains: 'starbucks' } }).matched, true);
    assert.equal(matchesExpectedArgs({ amount: 100.005 }, { amount: { $approx: { value: 100, tolerance: 0.01 } } }).matched, true);
    assert.equal(matchesExpectedArgs({ amount: 101 }, { amount: { $approx: { value: 100, tolerance: 0.01 } } }).matched, false);
    assert.equal(matchesExpectedArgs({ amount: 500 }, { amount: { $gte: 500, $lte: 600 } }).matched, true);
    assert.equal(matchesExpectedArgs({ amount: 499 }, { amount: { $gte: 500 } }).matched, false);
    assert.equal(matchesExpectedArgs({ type: 'expense' }, { type: { $oneOf: ['expense', 'transfer'] } }).matched, true);
    assert.equal(matchesExpectedArgs({ note: 'hi' }, { note: { $exists: true }, receiptUrl: { $exists: false } }).matched, true);
    assert.equal(
        matchesExpectedArgs(
            { items: [{ name: 'Batteries', price: 300 }, { name: 'Bread', price: 150 }, { name: 'Water', price: 20 }] },
            { items: [{ name: 'Bread', price: 150 }, { name: 'Batteries' }] }
        ).matched,
        true
    );
    assert.equal(
        matchesExpectedArgs(
            { items: [{ name: 'Bread', price: 150 }] },
            { items: [{ name: 'Bread' }, { name: 'Bread', price: 150 }] }
        ).matched,
        false,
        'Order-independent array match must require distinct elements'
    );
    console.log('✅ 4. matchesExpectedArgs deep/partial operators & distinct array matching verified');

    // 5. verifyFirestoreState
    const stateMock = createMockDb({
        transactions: [
            { id: 'tx-1', data: { merchant: 'Jollibee', amount: 250, type: 'expense' } }
        ],
        debt_records: [
            { id: 'debt-1', data: { contactName: 'Sarah Chen', status: 'pending', remainingAmount: 1000 } }
        ]
    });

    const docPass = await verifyFirestoreState(
        ALLOWED_EVAL_WIPE_UID,
        [
            { collection: 'transactions', docId: 'tx-1', exists: true, fields: { merchant: 'Jollibee', amount: 250 } },
            { collection: 'transactions', docId: 'tx-deleted', exists: false },
            { collection: 'debt_records', where: { contactName: 'Sarah Chen', status: 'pending' }, minCount: 1, maxCount: 1, fields: { remainingAmount: { $gte: 1000 } } }
        ],
        stateMock.db as unknown as FirebaseFirestore.Firestore
    );
    assert.equal(docPass.passed, true, `Expected verifyFirestoreState pass, got: ${docPass.failureReason}`);

    const docFail = await verifyFirestoreState(
        ALLOWED_EVAL_WIPE_UID,
        [{ collection: 'transactions', docId: 'tx-1', exists: false }],
        stateMock.db as unknown as FirebaseFirestore.Firestore
    );
    assert.equal(docFail.passed, false);
    console.log('✅ 5. verifyFirestoreState docId & where assertions verified');

    console.log('\n🎉 ALL EVAL HELPER TESTS PASSED!');
}

runEvalHelperTests().catch(err => {
    console.error('❌ Eval helper test failed:', err);
    process.exit(1);
});
