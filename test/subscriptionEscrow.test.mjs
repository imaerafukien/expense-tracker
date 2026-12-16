/**
 * @purpose Unit and integration test suite for subscription escrow subledger accounting,
 *          verifying leaf-account resolution, deposit allocation, runway computation,
 *          drawdown & shortfall receivable creation, refunds, reversals, and GAAP invariants.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initializeApp, deleteApp } from 'firebase/app';
import { getFirestore, doc } from 'firebase/firestore';
import {
    resolveDefaultPoolLeafAccountId,
    assertLeafAccount,
    calculateMemberRunwayMonths,
    calculatePoolTotalEscrow,
    calculateDepositAllocation,
    calculateMasterBillDrawdown,
    calculateRefundAllocation,
    reverseEscrowLedgerEffect,
    isEscrowFinancingTransaction,
    getEscrowBillOffsetAmount,
    aggregateUnearnedRevenueLiability,
    executePaySubscriptionPoolBill,
    isEscrowShortfallDebt,
    assertDebtRecordDeletable,
    assertDebtRecordUpdateAllowed,
    assertSafeEscrowTransactionUpdate,
    formatBillPaidFeedback,
    isReservedPoolBillCategory,
    buildPoolExpenseCategoryOptions,
    resolvePoolCategorySelection,
    validatePoolBillCategorySelection,
    getActiveSubscriptionPools,
    resolveInitialModalPool,
    formatLocalDateInputValue
} from '../src/utils/escrowAccounting.ts';
import { canDeleteContactSafely } from '../src/firebase/helpers.ts';
import { getCategoryAmounts } from '../src/utils/categoryAggregation.ts';

test('1. Leaf-Account Default Resolution (resolveDefaultPoolLeafAccountId & assertLeafAccount)', () => {
    const accounts = [
        { id: 'grp_bpi', name: 'BPI', type: 'bank', userId: 'u1' },
        { id: 'leaf_bpi', name: 'BPI Savings', type: 'bank', parentAccountId: 'grp_bpi', userId: 'u1' },
        { id: 'leaf_gcash', name: 'GCash', type: 'wallet', isDefault: true, userId: 'u1' }
    ];

    // Explicit valid leaf specified
    assert.strictEqual(resolveDefaultPoolLeafAccountId(accounts, 'leaf_bpi'), 'leaf_bpi');

    // Group header passed as pool default -> rejected and falls back to global isDefault leaf
    assert.strictEqual(resolveDefaultPoolLeafAccountId(accounts, 'grp_bpi'), 'leaf_gcash');

    // Undefined pool default -> falls back to global isDefault leaf
    assert.strictEqual(resolveDefaultPoolLeafAccountId(accounts, undefined), 'leaf_gcash');

    // assertLeafAccount passes for leaf account
    const gcashLeaf = accounts.find(a => a.id === 'leaf_gcash');
    assert.doesNotThrow(() => assertLeafAccount(gcashLeaf, accounts));

    // assertLeafAccount throws for group header
    const bpiGroup = accounts.find(a => a.id === 'grp_bpi');
    assert.throws(
        () => assertLeafAccount(bpiGroup, accounts),
        /Parent accounts with children cannot be selected for transactions/
    );

    // assertLeafAccount throws when isGroupHeader is explicitly true
    assert.throws(
        () => assertLeafAccount({ id: 'dummy', name: 'Dummy', type: 'bank', userId: 'u1', isGroupHeader: true }),
        /Group headers cannot be selected for transactions/
    );
});

test('2. Member Advance Deposit Allocation & Runway Math (calculateDepositAllocation & calculateMemberRunwayMonths)', () => {
    const initialMembers = [
        { contactId: 'c1', contactName: 'Friend A', monthlyShare: 64, escrowBalance: 0 },
        { contactId: 'c2', contactName: 'Friend B', monthlyShare: 64, escrowBalance: 0 },
        { contactId: 'c3', contactName: 'Friend C', monthlyShare: 64, escrowBalance: 0 },
        { contactId: 'c4', contactName: 'Friend D', monthlyShare: 64, escrowBalance: 0 },
        { contactId: 'c5', contactName: 'Friend E', monthlyShare: 64, escrowBalance: 0 }
    ];

    // Friend A deposits ₱384
    const allocA = calculateDepositAllocation(initialMembers, 'c1', 384);
    assert.strictEqual(allocA.member.escrowBalance, 384);
    assert.strictEqual(allocA.newPoolTotalEscrow, 384);
    assert.strictEqual(calculateMemberRunwayMonths(allocA.member.escrowBalance, allocA.member.monthlyShare), 6);

    // Friend B deposits ₱192 into updated pool
    const allocB = calculateDepositAllocation(allocA.updatedMembers, 'c2', 192);
    assert.strictEqual(allocB.member.escrowBalance, 192);
    assert.strictEqual(allocB.newPoolTotalEscrow, 576);
    assert.strictEqual(calculateMemberRunwayMonths(allocB.member.escrowBalance, allocB.member.monthlyShare), 3);

    // Edge cases
    assert.strictEqual(calculateMemberRunwayMonths(0, 64), 0);
    assert.strictEqual(calculateMemberRunwayMonths(100, 0), 0);
    assert.throws(() => calculateDepositAllocation(initialMembers, 'c1', 0), /greater than zero/);
    assert.throws(() => calculateDepositAllocation(initialMembers, 'c_unknown', 100), /Member not found/);
});

test('3. Full Prepaid Master Bill Drawdown (calculateMasterBillDrawdown)', () => {
    const members = [
        { contactId: 'c1', contactName: 'Friend A', monthlyShare: 64, escrowBalance: 384 },
        { contactId: 'c2', contactName: 'Friend B', monthlyShare: 64, escrowBalance: 384 },
        { contactId: 'c3', contactName: 'Friend C', monthlyShare: 64, escrowBalance: 384 },
        { contactId: 'c4', contactName: 'Friend D', monthlyShare: 64, escrowBalance: 384 },
        { contactId: 'c5', contactName: 'Friend E', monthlyShare: 64, escrowBalance: 384 }
    ];

    const result = calculateMasterBillDrawdown({
        monthlyCost: 384,
        hostMonthlyShare: 64,
        members
    });

    assert.strictEqual(result.totalEscrowDrawn, 320);
    assert.strictEqual(result.totalShortfallReceivable, 0);
    assert.strictEqual(result.hostOperatingShare, 64);
    assert.strictEqual(result.newPoolTotalEscrow, 1600);

    for (const m of result.updatedMembers) {
        assert.strictEqual(m.escrowBalance, 320);
    }
    assert.strictEqual(result.memberDrawdowns.length, 5);
    for (const dd of result.memberDrawdowns) {
        assert.strictEqual(dd.escrowDrawn, 64);
        assert.strictEqual(dd.shortfallAmount, 0);
    }
});

test('4. Hybrid Prepaid + Unpaid Member Shortfall Receivable (calculateMasterBillDrawdown)', () => {
    const members = [
        { contactId: 'c1', contactName: 'Friend A', monthlyShare: 64, escrowBalance: 192 },
        { contactId: 'c2', contactName: 'Friend B', monthlyShare: 64, escrowBalance: 192 },
        { contactId: 'c3', contactName: 'Friend C', monthlyShare: 64, escrowBalance: 192 },
        { contactId: 'c4', contactName: 'Friend D', monthlyShare: 64, escrowBalance: 192 },
        { contactId: 'c5', contactName: 'Friend E', monthlyShare: 64, escrowBalance: 0 }
    ];

    const result = calculateMasterBillDrawdown({
        monthlyCost: 384,
        hostMonthlyShare: 64,
        members
    });

    assert.strictEqual(result.totalEscrowDrawn, 256); // 4 * 64
    assert.strictEqual(result.totalShortfallReceivable, 64); // Friend E
    assert.strictEqual(result.hostOperatingShare, 64);
    assert.strictEqual(result.newPoolTotalEscrow, 512); // 4 * 128

    const ddE = result.memberDrawdowns.find(d => d.contactId === 'c5');
    assert.ok(ddE);
    assert.strictEqual(ddE.escrowDrawn, 0);
    assert.strictEqual(ddE.shortfallAmount, 64);
});

test('5. Partial Member Escrow + Shortfall Split (calculateMasterBillDrawdown)', () => {
    const members = [
        { contactId: 'c1', contactName: 'Friend E', monthlyShare: 64, escrowBalance: 24 }
    ];

    const result = calculateMasterBillDrawdown({
        monthlyCost: 128,
        hostMonthlyShare: 64,
        members
    });

    assert.strictEqual(result.totalEscrowDrawn, 24);
    assert.strictEqual(result.totalShortfallReceivable, 40);
    assert.strictEqual(result.hostOperatingShare, 64);
    assert.strictEqual(result.newPoolTotalEscrow, 0);

    const dd = result.memberDrawdowns[0];
    assert.strictEqual(dd.escrowDrawn, 24);
    assert.strictEqual(dd.shortfallAmount, 40);
    assert.strictEqual(result.updatedMembers[0].escrowBalance, 0);
});

test('6. Early Exit Member Refund & Over-Refund Guard (calculateRefundAllocation)', () => {
    const members = [
        { contactId: 'c1', contactName: 'Friend A', monthlyShare: 64, escrowBalance: 256 }
    ];

    // Full valid refund
    const refund = calculateRefundAllocation(members, 'c1', 256);
    assert.strictEqual(refund.member.escrowBalance, 0);
    assert.strictEqual(refund.newPoolTotalEscrow, 0);

    // Over-refund throws error
    assert.throws(
        () => calculateRefundAllocation(members, 'c1', 300),
        /Cannot refund ₱300.00; member only holds ₱256.00 in escrow/
    );

    // Zero or negative refund throws error
    assert.throws(() => calculateRefundAllocation(members, 'c1', 0), /greater than zero/);
});

test('7. Bidirectional Reversal & Consumed-Deposit Deletion Guard (reverseEscrowLedgerEffect)', () => {
    // 1. Reversing bill drawdown restores escrow balances
    const postDrawdownMembers = [
        { contactId: 'c1', contactName: 'Friend A', monthlyShare: 64, escrowBalance: 320 },
        { contactId: 'c2', contactName: 'Friend B', monthlyShare: 64, escrowBalance: 320 }
    ];

    const drawdownEntry = {
        type: 'bill_drawdown',
        amount: 384,
        memberDrawdowns: [
            { contactId: 'c1', contactName: 'Friend A', shareAmount: 64, escrowDrawn: 64, shortfallAmount: 0 },
            { contactId: 'c2', contactName: 'Friend B', shareAmount: 64, escrowDrawn: 64, shortfallAmount: 0 }
        ]
    };

    const reversedDrawdown = reverseEscrowLedgerEffect(postDrawdownMembers, drawdownEntry);
    assert.strictEqual(reversedDrawdown.updatedMembers[0].escrowBalance, 384);
    assert.strictEqual(reversedDrawdown.updatedMembers[1].escrowBalance, 384);
    assert.strictEqual(reversedDrawdown.newPoolTotalEscrow, 768);

    // 2. Reversing a refund restores refunded credit
    const postRefundMembers = [
        { contactId: 'c1', contactName: 'Friend A', monthlyShare: 64, escrowBalance: 0 }
    ];
    const refundEntry = {
        type: 'refund',
        amount: 256,
        contactId: 'c1'
    };
    const reversedRefund = reverseEscrowLedgerEffect(postRefundMembers, refundEntry);
    assert.strictEqual(reversedRefund.updatedMembers[0].escrowBalance, 256);
    assert.strictEqual(reversedRefund.newPoolTotalEscrow, 256);

    // 3. Reversing a deposit when balance remains intact succeeds
    const intactMembers = [
        { contactId: 'c1', contactName: 'Friend A', monthlyShare: 64, escrowBalance: 384 }
    ];
    const depositEntry = {
        type: 'deposit',
        amount: 384,
        contactId: 'c1'
    };
    const reversedDeposit = reverseEscrowLedgerEffect(intactMembers, depositEntry);
    assert.strictEqual(reversedDeposit.updatedMembers[0].escrowBalance, 0);
    assert.strictEqual(reversedDeposit.newPoolTotalEscrow, 0);

    // 4. Reversing a consumed deposit throws an error
    const consumedMembers = [
        { contactId: 'c1', contactName: 'Friend A', monthlyShare: 64, escrowBalance: 128 }
    ];
    assert.throws(
        () => reverseEscrowLedgerEffect(consumedMembers, depositEntry),
        /Cannot reverse deposit: member's remaining escrow balance \(₱128.00\) is less than deposit amount \(₱384.00\)/
    );
});

test('8. GAAP P&L Category Aggregation & Balance Sheet Liability Invariant (getCategoryAmounts, isEscrowFinancingTransaction, aggregateUnearnedRevenueLiability)', () => {
    // Deposit transaction: classified as escrow financing (₱0 operating revenue)
    const depositTx = {
        id: 'tx_dep_1',
        userId: 'u1',
        amount: 384,
        type: 'income',
        category: 'Subscription Escrow',
        escrowEntryType: 'deposit',
        date: new Date()
    };
    assert.strictEqual(isEscrowFinancingTransaction(depositTx), true);

    // Master bill transaction: ₱384 total, ₱256 drawn from escrow, ₱64 shortfall receivable
    const billTx = {
        id: 'tx_bill_1',
        userId: 'u1',
        amount: 384,
        type: 'expense',
        category: 'Subscriptions',
        escrowEntryType: 'bill_drawdown',
        escrowDrawdownAmount: 256,
        escrowShortfallAmount: 64,
        date: new Date()
    };
    assert.strictEqual(getEscrowBillOffsetAmount(billTx), 320);

    const categories = getCategoryAmounts(billTx);
    assert.strictEqual(categories.length, 1);
    assert.strictEqual(categories[0].category, 'Subscriptions');
    assert.strictEqual(categories[0].amount, 64); // Host net operating share strictly ₱64!

    // Balance Sheet aggregate
    const pools = [
        {
            id: 'pool_1',
            userId: 'u1',
            name: 'YouTube Premium Family',
            monthlyCost: 384,
            hostMonthlyShare: 64,
            members: [],
            totalEscrowBalance: 384
        },
        {
            id: 'pool_2',
            userId: 'u1',
            name: 'Amazon Prime',
            monthlyCost: 149,
            hostMonthlyShare: 149,
            members: [],
            totalEscrowBalance: 0 // Zero balance omitted
        },
        {
            id: 'pool_3',
            userId: 'u1',
            name: 'Old Pool',
            monthlyCost: 100,
            hostMonthlyShare: 100,
            members: [],
            totalEscrowBalance: 200,
            isArchived: true // Archived pool omitted
        }
    ];

    const unearned = aggregateUnearnedRevenueLiability(pools);
    assert.strictEqual(unearned.totalUnearnedRevenue, 384);
    assert.strictEqual(unearned.items.length, 1);
    assert.strictEqual(unearned.items[0].poolId, 'pool_1');
    assert.strictEqual(unearned.items[0].balance, 384);
});

test('9. Contact Deletion Escrow Guard (canDeleteContactSafely)', () => {
    // Zero loan balance and zero debts, but contact holds ₱192 in pool escrow
    const blocked = canDeleteContactSafely({ currentBalance: 0 }, 0, 192);
    assert.strictEqual(blocked.canDelete, false);
    assert.match(blocked.reason, /held subscription escrow/);

    // Zero balance, zero debts, zero escrow -> allowed
    const allowed = canDeleteContactSafely({ currentBalance: 0 }, 0, 0);
    assert.strictEqual(allowed.canDelete, true);
    assert.strictEqual(allowed.reason, undefined);
});

/**
 * Transactional in-memory adapter implementing EscrowBillStoreAdapter.
 * Enforces Firestore's strict read-before-write rule inside runTransaction().
 */
function createInMemoryEscrowBillAdapter(userId, initialDocs = {}) {
    const store = new Map();
    for (const [docPath, data] of Object.entries(initialDocs)) {
        store.set(docPath, structuredClone(data));
    }

    let idCounter = 0;
    const writeLog = [];

    const cleanValue = (obj) => {
        if (obj === null || obj === undefined) return obj;
        if (typeof obj === 'object' && ('__increment' in obj || obj instanceof Date)) {
            return obj;
        }
        if (Array.isArray(obj)) {
            return obj.filter(v => v !== undefined).map(cleanValue);
        }
        if (typeof obj === 'object') {
            const out = {};
            for (const [k, v] of Object.entries(obj)) {
                if (v !== undefined) out[k] = cleanValue(v);
            }
            return out;
        }
        return obj;
    };

    const applyUpdate = (target, patch) => {
        const next = { ...target };
        for (const [k, v] of Object.entries(patch)) {
            if (v && typeof v === 'object' && '__increment' in v) {
                const prev = typeof next[k] === 'number' ? next[k] : 0;
                next[k] = Math.round((prev + v.__increment) * 100) / 100;
            } else {
                next[k] = structuredClone(v);
            }
        }
        return next;
    };

    const adapter = {
        docRef(col, docId) {
            return { id: docId, path: `users/${userId}/${col}/${docId}` };
        },
        newDocRef(col) {
            idCounter += 1;
            const id = `${col}_${idCounter}`;
            return { id, path: `users/${userId}/${col}/${id}` };
        },
        incrementValue(delta) {
            return { __increment: delta };
        },
        timestampFromDate(date) {
            return new Date(date.getTime());
        },
        timestampNow() {
            return new Date();
        },
        cleanData(obj) {
            return cleanValue(obj);
        },
        async runTransaction(fn) {
            let writesStarted = false;
            const stagedSets = [];
            const stagedUpdates = [];

            const txn = {
                async get(ref) {
                    if (writesStarted) {
                        throw new Error('Firestore transactions require all reads to be executed before all writes.');
                    }
                    const existing = store.get(ref.path);
                    return {
                        exists: () => existing !== undefined,
                        data: () => (existing !== undefined ? structuredClone(existing) : undefined)
                    };
                },
                set(ref, data) {
                    writesStarted = true;
                    stagedSets.push({ path: ref.path, data: structuredClone(data) });
                    writeLog.push({ op: 'set', path: ref.path });
                },
                update(ref, data) {
                    writesStarted = true;
                    stagedUpdates.push({ path: ref.path, data: structuredClone(data) });
                    writeLog.push({ op: 'update', path: ref.path });
                }
            };

            const result = await fn(txn);
            for (const s of stagedSets) {
                store.set(s.path, s.data);
            }
            for (const u of stagedUpdates) {
                const current = store.get(u.path) || {};
                store.set(u.path, applyUpdate(current, u.data));
            }
            return result;
        }
    };

    return { adapter, store, writeLog };
}

test('10. Real Firebase SDK Ref Path Validity & 4-Segment Bug Elimination (subscriptionPools.ts)', async () => {
    const app = initializeApp({ projectId: 'demo-test' }, `escrow-ref-test-${Date.now()}`);
    try {
        const db = getFirestore(app);
        const contactRef = doc(db, 'users', 'u1', 'contacts', 'c5');
        assert.strictEqual(contactRef.path, 'users/u1/contacts/c5');
        assert.strictEqual(contactRef.id, 'c5');
    } finally {
        await deleteApp(app);
    }

    const poolsSource = fs.readFileSync(path.resolve('src/firebase/subscriptionPools.ts'), 'utf-8');
    // Must not contain 4-segment collection(...) calls (e.g. collection(db, 'users', userId, 'contacts', dd.contactId))
    assert.strictEqual(
        /collection\([^)]*'users'[^)]*'contacts'[^)]*dd\.contactId/.test(poolsSource),
        false,
        'Found buggy 4-segment collection() call in src/firebase/subscriptionPools.ts'
    );
    assert.ok(poolsSource.includes(['export function', 'buildEscrowDocumentRef('].join(' ')));
    assert.ok(poolsSource.includes(['export function', 'createFirestoreEscrowBillAdapter('].join(' ')));
    assert.ok(poolsSource.includes('executePaySubscriptionPoolBill('));
});

test('11. executePaySubscriptionPoolBill 0-Month Shortfall Flow (Happy Path + GAAP Parity)', async () => {
    const { adapter, store } = createInMemoryEscrowBillAdapter('u1', {
        'users/u1/subscription_pools/pool_1': {
            userId: 'u1',
            name: 'YouTube Family',
            monthlyCost: 384,
            hostMonthlyShare: 64,
            defaultCategory: 'Subscriptions',
            totalEscrowBalance: 768,
            members: [
                { contactId: 'c1', contactName: 'Friend A', monthlyShare: 64, escrowBalance: 192 },
                { contactId: 'c2', contactName: 'Friend B', monthlyShare: 64, escrowBalance: 192 },
                { contactId: 'c3', contactName: 'Friend C', monthlyShare: 64, escrowBalance: 192 },
                { contactId: 'c4', contactName: 'Friend D', monthlyShare: 64, escrowBalance: 192 },
                { contactId: 'c5', contactName: 'Friend E', monthlyShare: 64, escrowBalance: 0 }
            ]
        },
        'users/u1/accounts/leaf_1': {
            userId: 'u1',
            name: 'BPI Savings',
            type: 'bank',
            balance: 1000
        },
        'users/u1/contacts/c5': {
            userId: 'u1',
            name: 'Friend E',
            currentBalance: 0
        }
    });

    const result = await executePaySubscriptionPoolBill(adapter, 'u1', {
        poolId: 'pool_1',
        accountId: 'leaf_1'
    });

    assert.strictEqual(result.shortfallDebtIds.length, 1);
    const debtId = result.shortfallDebtIds[0];
    const debtDoc = store.get(`users/u1/debt_records/${debtId}`);
    assert.ok(debtDoc);
    assert.strictEqual(debtDoc.contactId, 'c5');
    assert.strictEqual(debtDoc.contactName, 'Friend E');
    assert.strictEqual(debtDoc.type, 'receivable');
    assert.strictEqual(debtDoc.amount, 64);
    assert.strictEqual(debtDoc.remainingAmount, 64);
    assert.strictEqual(debtDoc.amountSettled, 0);
    assert.strictEqual(debtDoc.status, 'pending');
    assert.strictEqual(debtDoc.isSplitItem, true);
    assert.strictEqual(debtDoc.parentTransactionId, result.transactionId);
    assert.strictEqual(debtDoc.poolId, 'pool_1');
    assert.strictEqual(debtDoc.category, 'Subscriptions');

    assert.strictEqual(store.get('users/u1/contacts/c5').currentBalance, 64);
    assert.strictEqual(store.get('users/u1/accounts/leaf_1').balance, 616);

    const txDoc = store.get(`users/u1/transactions/${result.transactionId}`);
    assert.strictEqual(txDoc.escrowDrawdownAmount, 256);
    assert.strictEqual(txDoc.escrowShortfallAmount, 64);
    assert.deepStrictEqual(txDoc.linkedDebtRecordIds, [debtId]);

    const entryDoc = store.get(`users/u1/escrow_entries/${result.entryId}`);
    assert.strictEqual(entryDoc.memberDrawdowns[4].debtRecordId, debtId);
    assert.deepStrictEqual(entryDoc.linkedDebtRecordIds, [debtId]);

    const poolDoc = store.get('users/u1/subscription_pools/pool_1');
    assert.strictEqual(poolDoc.totalEscrowBalance, 512);
    assert.strictEqual(384, result.drawdown.hostOperatingShare + txDoc.escrowDrawdownAmount + txDoc.escrowShortfallAmount);
});

test('12. executePaySubscriptionPoolBill Partial-Month & Multi-Member Shortfall Flow', async () => {
    const { adapter, store } = createInMemoryEscrowBillAdapter('u1', {
        'users/u1/subscription_pools/pool_1': {
            userId: 'u1',
            name: 'Spotify Family',
            monthlyCost: 192,
            hostMonthlyShare: 64,
            defaultCategory: 'Subscriptions',
            totalEscrowBalance: 24,
            members: [
                { contactId: 'c1', contactName: 'Member A', monthlyShare: 64, escrowBalance: 24 },
                { contactId: 'c2', contactName: 'Member B', monthlyShare: 64, escrowBalance: 0 }
            ]
        },
        'users/u1/accounts/leaf_1': { userId: 'u1', name: 'GCash', type: 'wallet', balance: 500 },
        'users/u1/contacts/c1': { userId: 'u1', name: 'Member A', currentBalance: 0 },
        'users/u1/contacts/c2': { userId: 'u1', name: 'Member B', currentBalance: 10 }
    });

    const result = await executePaySubscriptionPoolBill(adapter, 'u1', {
        poolId: 'pool_1',
        accountId: 'leaf_1'
    });

    assert.strictEqual(result.shortfallDebtIds.length, 2);
    const debtA = store.get(`users/u1/debt_records/${result.shortfallDebtIds[0]}`);
    const debtB = store.get(`users/u1/debt_records/${result.shortfallDebtIds[1]}`);
    assert.strictEqual(debtA.amount, 40);
    assert.strictEqual(debtB.amount, 64);

    assert.strictEqual(store.get('users/u1/contacts/c1').currentBalance, 40);
    assert.strictEqual(store.get('users/u1/contacts/c2').currentBalance, 74);

    const txDoc = store.get(`users/u1/transactions/${result.transactionId}`);
    assert.strictEqual(txDoc.linkedDebtRecordIds.length, 2);
    assert.strictEqual(result.drawdown.newPoolTotalEscrow, 0);
    assert.strictEqual(result.drawdown.hostOperatingShare, 192 - 24 - 104);
});

test('13. Missing Contact Phase 1 Guard (L5): aborts before any writes', async () => {
    const { adapter, store, writeLog } = createInMemoryEscrowBillAdapter('u1', {
        'users/u1/subscription_pools/pool_1': {
            userId: 'u1',
            name: 'Netflix Family',
            monthlyCost: 128,
            hostMonthlyShare: 64,
            totalEscrowBalance: 0,
            members: [
                { contactId: 'c_missing', contactName: 'Deleted Friend', monthlyShare: 64, escrowBalance: 0 }
            ]
        },
        'users/u1/accounts/leaf_1': { userId: 'u1', name: 'GCash', type: 'wallet', balance: 500 }
    });

    await assert.rejects(
        () => executePaySubscriptionPoolBill(adapter, 'u1', { poolId: 'pool_1', accountId: 'leaf_1' }),
        /linked contact no longer exists/
    );
    assert.strictEqual(writeLog.length, 0);
    assert.strictEqual(store.get('users/u1/accounts/leaf_1').balance, 500);
});

test('14. Leaf-Account Guard Inside executePaySubscriptionPoolBill rejects group headers before writes', async () => {
    const { adapter, writeLog } = createInMemoryEscrowBillAdapter('u1', {
        'users/u1/subscription_pools/pool_1': {
            userId: 'u1',
            name: 'Netflix Family',
            monthlyCost: 128,
            hostMonthlyShare: 64,
            totalEscrowBalance: 0,
            members: []
        },
        'users/u1/accounts/grp_1': { userId: 'u1', name: 'Banks', type: 'bank', isGroupHeader: true, balance: 500 }
    });

    await assert.rejects(
        () => executePaySubscriptionPoolBill(adapter, 'u1', { poolId: 'pool_1', accountId: 'grp_1' }),
        /Group headers cannot be selected/
    );
    assert.strictEqual(writeLog.length, 0);
});

test('15. Shortfall System-Lock Guards across Legacy States L1–L4', () => {
    // L1: Manual / opening debt
    const l1Manual = { contactId: 'c1', amount: 500, amountSettled: 0 };
    assert.strictEqual(isEscrowShortfallDebt(l1Manual), false);
    assert.doesNotThrow(() => assertDebtRecordDeletable(l1Manual));
    assert.doesNotThrow(() => assertDebtRecordUpdateAllowed(l1Manual, { contactId: 'c2', amount: 600, accountId: 'acc_1' }));

    // L1 settled: standard settled guards apply
    const l1Settled = { contactId: 'c1', amount: 500, amountSettled: 100 };
    assert.throws(() => assertDebtRecordDeletable(l1Settled), /recorded settlements/);
    assert.throws(() => assertDebtRecordUpdateAllowed(l1Settled, { amount: 600 }), /recorded settlements/);

    // L2: Split expense receivable (transactionId + isSplitItem, no poolId/parentTransactionId)
    const l2Split = { contactId: 'c1', amount: 250, amountSettled: 0, transactionId: 'tx_split', isSplitItem: true };
    assert.strictEqual(isEscrowShortfallDebt(l2Split), false);
    assert.doesNotThrow(() => assertDebtRecordDeletable(l2Split));

    // L3: Legacy shortfall (parentTransactionId only, no poolId/category)
    const l3LegacyShortfall = { contactId: 'c5', amount: 64, amountSettled: 0, parentTransactionId: 'tx_bill_1' };
    assert.strictEqual(isEscrowShortfallDebt(l3LegacyShortfall), true);

    // L4: Post-fix shortfall (poolId + parentTransactionId + category)
    const l4ShortfallUnsettled = {
        contactId: 'c5',
        amount: 64,
        amountSettled: 0,
        parentTransactionId: 'tx_bill_1',
        poolId: 'pool_1'
    };
    const l4ShortfallSettled = { ...l4ShortfallUnsettled, amountSettled: 30 };

    assert.strictEqual(isEscrowShortfallDebt(l4ShortfallUnsettled), true);
    assert.throws(
        () => assertDebtRecordDeletable(l4ShortfallUnsettled),
        /Revert the master bill in Shared Pools -> History or delete the master subscription bill transaction in Home/
    );
    assert.throws(
        () => assertDebtRecordDeletable(l4ShortfallSettled),
        /Revert its settlement payments first, then revert the master bill in Shared Pools -> History/
    );

    assert.throws(
        () => assertDebtRecordUpdateAllowed(l4ShortfallUnsettled, { contactId: 'c2' }),
        /Cannot change the contact of a subscription shortfall debt/
    );
    assert.throws(
        () => assertDebtRecordUpdateAllowed(l4ShortfallUnsettled, { amount: 100 }),
        /Cannot modify the principal amount of a subscription shortfall debt/
    );
    assert.throws(
        () => assertDebtRecordUpdateAllowed(l4ShortfallUnsettled, { accountId: 'acc_gcash' }),
        /Cannot link or modify the funding account of a subscription shortfall debt/
    );

    // Metadata-only edits & benign 'unlinked' account normalization are permitted
    assert.doesNotThrow(() => assertDebtRecordUpdateAllowed(l3LegacyShortfall, {}));
    assert.doesNotThrow(() => assertDebtRecordUpdateAllowed(l4ShortfallUnsettled, { accountId: 'unlinked' }));
    assert.doesNotThrow(() => assertDebtRecordUpdateAllowed(l4ShortfallUnsettled, {
        contactId: 'c5',
        amount: 64,
        accountId: 'unlinked'
    }));
});

test('16. Post-Payment Feedback Formatting (formatBillPaidFeedback)', () => {
    const zeroShortfall = formatBillPaidFeedback('YouTube Family', 384, {
        updatedMembers: [],
        memberDrawdowns: [
            { contactId: 'c1', contactName: 'Alice', shareAmount: 64, escrowDrawn: 64, shortfallAmount: 0 }
        ],
        totalEscrowDrawn: 320,
        totalShortfallReceivable: 0,
        hostOperatingShare: 64,
        newPoolTotalEscrow: 640
    });
    assert.strictEqual(zeroShortfall.shortfallCount, 0);
    assert.strictEqual(zeroShortfall.totalShortfallAmount, 0);
    assert.deepStrictEqual(zeroShortfall.shortfallMemberNames, []);
    assert.match(zeroShortfall.message, /covered by held escrow/i);

    const oneShortfall = formatBillPaidFeedback('YouTube Family', 384, {
        updatedMembers: [],
        memberDrawdowns: [
            { contactId: 'c1', contactName: 'Alice', shareAmount: 64, escrowDrawn: 64, shortfallAmount: 0 },
            { contactId: 'c5', contactName: 'Friend E', shareAmount: 64, escrowDrawn: 0, shortfallAmount: 64 }
        ],
        totalEscrowDrawn: 256,
        totalShortfallReceivable: 64,
        hostOperatingShare: 64,
        newPoolTotalEscrow: 512
    });
    assert.strictEqual(oneShortfall.shortfallCount, 1);
    assert.strictEqual(oneShortfall.totalShortfallAmount, 64);
    assert.deepStrictEqual(oneShortfall.shortfallMemberNames, ['Friend E']);
    assert.match(oneShortfall.message, /1 shortfall receivable/i);
    assert.match(oneShortfall.message, /Friend E/);

    const multiShortfall = formatBillPaidFeedback('Spotify Family', 192, {
        updatedMembers: [],
        memberDrawdowns: [
            { contactId: 'c1', contactName: 'Bob', shareAmount: 64, escrowDrawn: 24, shortfallAmount: 40 },
            { contactId: 'c2', contactName: 'Charlie', shareAmount: 64, escrowDrawn: 0, shortfallAmount: 64 }
        ],
        totalEscrowDrawn: 24,
        totalShortfallReceivable: 104,
        hostOperatingShare: 64,
        newPoolTotalEscrow: 0
    });
    assert.strictEqual(multiShortfall.shortfallCount, 2);
    assert.strictEqual(multiShortfall.totalShortfallAmount, 104);
    assert.deepStrictEqual(multiShortfall.shortfallMemberNames, ['Bob', 'Charlie']);
    assert.match(multiShortfall.message, /2 shortfall receivables/i);
    assert.match(multiShortfall.message, /Bob, Charlie/);
});

test('17. CSS Cascade & Mobile Overflow Containment Check (DebtTrackerPage.css)', () => {
    const css = fs.readFileSync(path.resolve('src/pages/DebtTrackerPage.css'), 'utf-8');

    // .drawdown-breakdown-wrap must declare overflow-x: auto and max-width: 100%
    const wrapMatch = css.match(/\.drawdown-breakdown-wrap\s*\{([^}]*)\}/);
    assert.ok(wrapMatch, 'Expected .drawdown-breakdown-wrap rule in DebtTrackerPage.css');
    assert.match(wrapMatch[1], /overflow-x:\s*auto/);
    assert.match(wrapMatch[1], /max-width:\s*100%/);

    // Base rules for new shortfall & feedback selectors must appear before @media (max-width: 540px)
    const mobileIdx = css.indexOf('@media (max-width: 540px)');
    assert.ok(mobileIdx !== -1, 'Expected @media (max-width: 540px) block in DebtTrackerPage.css');

    for (const selector of ['.shortfall-lock-pill', '.btn-action-icon.is-locked', '.shortfall-inline-tag', '.bill-paid-notice']) {
        const baseIdx = css.indexOf(selector);
        assert.ok(baseIdx !== -1, `Expected base rule for ${selector} in DebtTrackerPage.css`);
        assert.ok(baseIdx < mobileIdx, `Expected ${selector} base rule to appear before @media (max-width: 540px)`);
    }

    // Also verify .modal-card base rule appears before @media (max-width: 540px)
    const modalCardBaseIdx = css.indexOf('.modal-card');
    assert.ok(modalCardBaseIdx !== -1 && modalCardBaseIdx < mobileIdx);

    // F2 [P2]: Zero unscoped .modal-content / .modal-header / .modal-body / .modal-footer / .modal-card rules
    assert.strictEqual(
        /\.modal-content\b/.test(css),
        false,
        'DebtTrackerPage.css must not style .modal-content (cross-route leak into AddTransactionModal)'
    );

    const unscopedModalChrome = /(?:^|[},\s])(\.modal-(?:header|body|footer|card))\b/gm;
    const matches = [...css.matchAll(unscopedModalChrome)];
    for (const m of matches) {
        const before = css.slice(Math.max(0, m.index - 32), m.index);
        assert.ok(
            before.includes('.modal-backdrop'),
            `Expected ${m[1]} to be scoped under .modal-backdrop (found before: "${before.trim()}")`
        );
    }
});

test('18. Backend Guard Contracts & SPECS.md F16 Alignment', () => {
    const debtsSrc = fs.readFileSync(path.resolve('src/firebase/debts.ts'), 'utf-8');
    assert.match(debtsSrc, /assertDebtRecordUpdateAllowed\(/);
    assert.match(debtsSrc, /assertDebtRecordDeletable\(/);

    const webTxSrc = fs.readFileSync(path.resolve('src/firebase/transactions.ts'), 'utf-8');
    assert.match(webTxSrc, /candidateContactSnap\.exists\(\)/);
    assert.match(webTxSrc, /escrowEntryType === 'bill_drawdown'/);
    assert.match(webTxSrc, /Cannot delete subscription master bill: linked shortfall debt/);

    const mcpTxSrc = fs.readFileSync(path.resolve('mcp-server/src/tools/transactions.ts'), 'utf-8');
    assert.match(mcpTxSrc, /escrowEntryType === 'bill_drawdown'/);
    assert.match(mcpTxSrc, /Cannot delete subscription master bill: linked shortfall debt/);

    const specsSrc = fs.readFileSync(path.resolve('SPECS.md'), 'utf-8');
    assert.match(specsSrc, /system-lock/i);
    assert.match(specsSrc, /notes.*dueDate|due date/i);
});

test('19. assertSafeEscrowTransactionUpdate blocks structural mutations on escrow transactions (F1)', () => {
    const billTx = {
        type: 'expense',
        amount: 384,
        accountId: 'acc_bpi',
        category: 'Subscriptions',
        escrowPoolId: 'pool_1',
        escrowEntryId: 'entry_1',
        escrowEntryType: 'bill_drawdown'
    };

    // Metadata-only updates are allowed
    assert.doesNotThrow(() => assertSafeEscrowTransactionUpdate(billTx, { note: 'Updated memo', merchant: 'YouTube' }));
    assert.doesNotThrow(() => assertSafeEscrowTransactionUpdate(billTx, { amount: 384, accountId: 'acc_bpi', type: 'expense' }));

    // Structural mutations are rejected
    assert.throws(() => assertSafeEscrowTransactionUpdate(billTx, { type: 'transfer' }), /Cannot change the transaction type/);
    assert.throws(() => assertSafeEscrowTransactionUpdate(billTx, { amount: 500 }), /Cannot change the amount/);
    assert.throws(() => assertSafeEscrowTransactionUpdate(billTx, { accountId: 'acc_gcash' }), /Cannot change the account/);
    assert.throws(() => assertSafeEscrowTransactionUpdate(billTx, { toAccountId: 'acc_dest' }), /Cannot change the destination account/);
    assert.throws(
        () => assertSafeEscrowTransactionUpdate(billTx, { categorySplits: [{ category: 'Food', amount: 384 }] }),
        /Cannot add category splits/
    );

    // Deposit / refund category immutability
    const depositTx = {
        type: 'income',
        amount: 384,
        accountId: 'acc_bpi',
        category: 'Subscription Escrow',
        categoryId: 'cat_escrow',
        escrowPoolId: 'pool_1',
        escrowEntryType: 'deposit'
    };
    assert.throws(() => assertSafeEscrowTransactionUpdate(depositTx, { category: 'Salary' }), /Subscription Escrow/);
    assert.throws(() => assertSafeEscrowTransactionUpdate(depositTx, { categoryId: 'cat_other' }), /Cannot change the category/);

    // Non-escrow transaction passes untouched
    assert.doesNotThrow(() => assertSafeEscrowTransactionUpdate({ type: 'expense', amount: 100, accountId: 'a1' }, { amount: 200 }));
});

test('20. Outcome-Review Fix Contracts (F1, F3, F4, F5)', () => {
    const webTxSrc = fs.readFileSync(path.resolve('src/firebase/transactions.ts'), 'utf-8');
    assert.ok(webTxSrc.includes('assertSafeEscrowTransactionUpdate(oldTx, updates)'));

    const debtsSrc = fs.readFileSync(path.resolve('src/firebase/debts.ts'), 'utf-8');
    assert.match(debtsSrc, /!isEscrowShortfallDebt\(debt\)\s*&&\s*amountSettled\s*<=\s*0\.005/);

    const poolsSrc = fs.readFileSync(path.resolve('src/firebase/subscriptionPools.ts'), 'utf-8');
    assert.match(poolsSrc, /billAmount:\s*number/);
    assert.match(poolsSrc, /poolName:\s*string/);
    assert.match(poolsSrc, /drawdown:\s*MasterBillDrawdownResult/);

    const modalsSrc = fs.readFileSync(path.resolve('src/components/debts/EscrowModals.tsx'), 'utf-8');
    assert.ok(modalsSrc.includes('formatBillPaidFeedback(result.poolName, result.billAmount, result.drawdown)'));

    const poolsSectionSrc = fs.readFileSync(path.resolve('src/components/debts/SubscriptionPoolsSection.tsx'), 'utf-8');
    assert.strictEqual(poolsSectionSrc.includes('!isHistoryExpanded && entries.length === 0'), false);
    assert.ok(poolsSectionSrc.includes('pool.updatedAt'));
    assert.ok(poolsSectionSrc.includes('pool.totalEscrowBalance'));

    const ledgerSrc = fs.readFileSync(path.resolve('src/components/debts/DebtLedgerSection.tsx'), 'utf-8');
    assert.match(ledgerSrc, /if\s*\(isEscrowShortfallDebt\(record\)\)\s*\{\s*alert\(/);
    assert.ok(ledgerSrc.includes('disabled={deletingDebtId === record.id}'));
});

test('21. isReservedPoolBillCategory & buildPoolExpenseCategoryOptions (AGE-63 / #79)', () => {
    assert.strictEqual(isReservedPoolBillCategory('Subscription Escrow'), true);
    assert.strictEqual(isReservedPoolBillCategory('  subscription escrow  '), true);
    assert.strictEqual(isReservedPoolBillCategory('Investments'), true);
    assert.strictEqual(isReservedPoolBillCategory('Transfer'), true);
    assert.strictEqual(isReservedPoolBillCategory('YouTube Family'), false);
    assert.strictEqual(isReservedPoolBillCategory(''), false);

    assert.deepStrictEqual(buildPoolExpenseCategoryOptions([]), []);

    const categories = [
        { id: 'cat_subs', name: 'Subscriptions', type: 'expense' },
        { id: 'cat_yt', name: 'YouTube Family', type: 'expense', parentCategoryId: 'cat_subs', color: '#ff0000' },
        { id: 'cat_sal', name: 'Salary', type: 'income' },
        { id: 'cat_escrow', name: 'Subscription Escrow', type: 'expense' }
    ];

    const opts = buildPoolExpenseCategoryOptions(categories);
    assert.strictEqual(opts.length, 2);
    assert.strictEqual(opts[0].id, 'cat_subs');
    assert.strictEqual(opts[0].depth, 0);
    assert.strictEqual(opts[1].id, 'cat_yt');
    assert.strictEqual(opts[1].label, 'YouTube Family');
    assert.strictEqual(opts[1].ancestorPath, 'Subscriptions');
    assert.strictEqual(opts[1].sublabel, 'Subscriptions > YouTube Family');
    assert.strictEqual(opts[1].depth, 1);
    assert.strictEqual(opts.some(o => o.id === 'cat_sal'), false);
    assert.strictEqual(opts.some(o => o.id === 'cat_escrow'), false);
});

test('22. resolvePoolCategorySelection M1 legacy & modern states P1-P5 (AGE-63 / #79)', () => {
    const categories = [
        { id: 'cat_subs', name: 'Subscriptions', type: 'expense' },
        { id: 'cat_yt', name: 'YouTube Family', type: 'expense', parentCategoryId: 'cat_subs' },
        { id: 'cat_ent', name: 'Entertainment', type: 'expense' },
        { id: 'cat_dup_a', name: 'Streaming', type: 'expense', parentCategoryId: 'cat_subs' },
        { id: 'cat_dup_b', name: 'Streaming', type: 'expense', parentCategoryId: 'cat_ent' },
        { id: 'cat_inc_subs', name: 'Subscriptions', type: 'income' }
    ];

    // P1: ID beats renamed label
    const p1 = resolvePoolCategorySelection(
        { defaultCategory: 'Old Renamed Label', defaultCategoryId: 'cat_yt' },
        categories
    );
    assert.strictEqual(p1.status, 'matched_by_id');
    assert.strictEqual(p1.categoryId, 'cat_yt');
    assert.strictEqual(p1.categoryName, 'YouTube Family');
    assert.strictEqual(p1.isLegacyUnlinked, false);

    // P2: Legacy name-only (explicit defaultCategoryId === undefined) matches unambiguous expense & ignores income namesake
    const p2Fixture = { defaultCategory: 'Subscriptions', defaultCategoryId: undefined };
    assert.strictEqual(p2Fixture.defaultCategoryId, undefined);
    const p2 = resolvePoolCategorySelection(p2Fixture, categories);
    assert.strictEqual(p2.status, 'matched_legacy_name');
    assert.strictEqual(p2.categoryId, 'cat_subs');
    assert.strictEqual(p2.categoryName, 'Subscriptions');
    assert.strictEqual(p2.isLegacyUnlinked, false);

    // P3: Legacy unmatched & duplicate leaves -> unresolved_legacy with zero guess-linking
    const p3Unmatched = { defaultCategory: 'Legacy Deleted Cat', defaultCategoryId: undefined };
    assert.strictEqual(p3Unmatched.defaultCategoryId, undefined);
    const r3a = resolvePoolCategorySelection(p3Unmatched, categories);
    assert.strictEqual(r3a.status, 'unresolved_legacy');
    assert.strictEqual(r3a.categoryId, '');
    assert.strictEqual(r3a.isLegacyUnlinked, true);
    assert.strictEqual(r3a.legacyLabel, 'Legacy Deleted Cat');

    const p3Ambiguous = { defaultCategory: 'Streaming', defaultCategoryId: undefined };
    assert.strictEqual(p3Ambiguous.defaultCategoryId, undefined);
    const r3b = resolvePoolCategorySelection(p3Ambiguous, categories);
    assert.strictEqual(r3b.status, 'unresolved_legacy');
    assert.strictEqual(r3b.categoryId, '');
    assert.strictEqual(r3b.isLegacyUnlinked, true);

    // P4: Stale deleted ID
    const p4 = resolvePoolCategorySelection(
        { defaultCategory: 'Old Cat', defaultCategoryId: 'cat_deleted_999' },
        categories
    );
    assert.strictEqual(p4.status, 'stale_deleted_id');
    assert.strictEqual(p4.categoryId, '');
    assert.strictEqual(p4.isLegacyUnlinked, true);
    assert.strictEqual(p4.legacyLabel, 'Old Cat');

    // P5: null / blank
    const p5a = resolvePoolCategorySelection(null, categories);
    assert.strictEqual(p5a.status, 'blank');
    assert.strictEqual(p5a.categoryId, '');
    assert.strictEqual(p5a.isLegacyUnlinked, false);

    const p5b = resolvePoolCategorySelection({ defaultCategory: '', defaultCategoryId: '' }, categories);
    assert.strictEqual(p5b.status, 'blank');
});

test('23. validatePoolBillCategorySelection rejects invalid & accepts valid operating expense categories (AGE-63 / #79)', () => {
    const categories = [
        { id: 'cat_subs', name: 'Subscriptions', type: 'expense' },
        { id: 'cat_yt', name: 'YouTube Family', type: 'expense', parentCategoryId: 'cat_subs' },
        { id: 'cat_sal', name: 'Salary', type: 'income' },
        { id: 'cat_dup_1', name: 'Other', type: 'expense', parentCategoryId: 'cat_subs' },
        { id: 'cat_dup_2', name: 'Other', type: 'expense' }
    ];

    assert.strictEqual(validatePoolBillCategorySelection({ categoryId: '', categoryName: '', categories }).isValid, false);
    assert.strictEqual(validatePoolBillCategorySelection({ categoryName: 'Subscription Escrow', categories }).isValid, false);
    assert.strictEqual(validatePoolBillCategorySelection({ categoryName: 'Investments', categories }).isValid, false);
    assert.strictEqual(validatePoolBillCategorySelection({ categoryId: 'cat_sal', categories }).isValid, false);
    assert.strictEqual(validatePoolBillCategorySelection({ categoryName: 'Nonexistent', categories }).isValid, false);
    assert.strictEqual(validatePoolBillCategorySelection({ categoryName: 'Other', categories }).isValid, false);

    const validById = validatePoolBillCategorySelection({ categoryId: 'cat_yt', categories });
    assert.strictEqual(validById.isValid, true);
    assert.strictEqual(validById.category, 'YouTube Family');
    assert.strictEqual(validById.categoryId, 'cat_yt');

    const validByPath = validatePoolBillCategorySelection({ categoryName: 'Subscriptions > YouTube Family', categories });
    assert.strictEqual(validByPath.isValid, true);
    assert.strictEqual(validByPath.category, 'YouTube Family');
    assert.strictEqual(validByPath.categoryId, 'cat_yt');
});

test('24. getActiveSubscriptionPools, resolveInitialModalPool & formatLocalDateInputValue (AGE-63 / #79)', () => {
    const pools = [
        { id: 'p_arch', name: 'Archived', isArchived: true, totalEscrowBalance: 500 },
        { id: 'p_empty', name: 'Zero Held', isArchived: false, totalEscrowBalance: 0 },
        { id: 'p_funded', name: 'Funded', isArchived: false, totalEscrowBalance: 320 }
    ];

    const active = getActiveSubscriptionPools(pools);
    assert.deepStrictEqual(active.map(p => p.id), ['p_empty', 'p_funded']);

    // Honors targetPool
    assert.strictEqual(resolveInitialModalPool({ targetPool: pools[1], pools, preferredAction: 'refund' })?.id, 'p_empty');
    // Refund prefers funded pool
    assert.strictEqual(resolveInitialModalPool({ pools, preferredAction: 'refund' })?.id, 'p_funded');
    // Pay bill picks first active
    assert.strictEqual(resolveInitialModalPool({ pools, preferredAction: 'pay_bill' })?.id, 'p_empty');
    // Empty returns null
    assert.strictEqual(resolveInitialModalPool({ pools: [], preferredAction: 'deposit' }), null);

    // Local date formatting
    const d = new Date(2026, 2, 5, 23, 55, 0); // March 5, 2026 local
    assert.strictEqual(formatLocalDateInputValue(d), '2026-03-05');
});

test('25. executePaySubscriptionPoolBill categoryId parity, override isolation, legacy D1, and reserved guard (AGE-63 / #79)', async () => {
    const makeMockAdapter = (initialPool) => {
        const docs = new Map();
        docs.set('subscription_pools/pool_1', { ...initialPool });
        docs.set('accounts/acc_bpi', { id: 'acc_bpi', name: 'BPI Checking', type: 'bank', balance: 5000 });
        docs.set('contacts/c_bob', { id: 'c_bob', name: 'Bob', currentBalance: 0 });
        const writes = [];
        let seq = 1;

        const adapter = {
            docRef: (col, id) => ({ col, id, path: `${col}/${id}` }),
            newDocRef: (col) => {
                const id = `${col}_${seq++}`;
                return { col, id, path: `${col}/${id}` };
            },
            timestampNow: () => 'NOW',
            timestampFromDate: (d) => d,
            incrementValue: (n) => ({ __inc: n }),
            cleanData: (obj) => {
                const out = {};
                for (const [k, v] of Object.entries(obj)) {
                    if (v !== undefined) out[k] = v;
                }
                return out;
            },
            runTransaction: async (fn) => {
                const txn = {
                    get: async (ref) => ({
                        exists: () => docs.has(ref.path),
                        data: () => docs.get(ref.path)
                    }),
                    set: (ref, data) => {
                        writes.push({ op: 'set', path: ref.path, col: ref.col, data });
                        docs.set(ref.path, data);
                    },
                    update: (ref, data) => {
                        writes.push({ op: 'update', path: ref.path, col: ref.col, data });
                    }
                };
                return fn(txn);
            }
        };
        return { adapter, writes };
    };

    const basePool = {
        id: 'pool_1',
        name: 'YouTube Family',
        monthlyCost: 384,
        hostMonthlyShare: 64,
        defaultCategory: 'Subscriptions',
        defaultCategoryId: 'cat_subs',
        members: [{ contactId: 'c_bob', contactName: 'Bob', monthlyShare: 320, escrowBalance: 0, isActive: true }]
    };

    // (a) { category, categoryId } writes BOTH to master transactions & shortfall debt_records (D2)
    {
        const { adapter, writes } = makeMockAdapter(basePool);
        await executePaySubscriptionPoolBill(adapter, 'u1', {
            poolId: 'pool_1',
            accountId: 'acc_bpi',
            category: 'YouTube Family',
            categoryId: 'cat_yt'
        });
        const txWrite = writes.find(w => w.op === 'set' && w.col === 'transactions');
        const debtWrite = writes.find(w => w.op === 'set' && w.col === 'debt_records');
        assert.strictEqual(txWrite.data.category, 'YouTube Family');
        assert.strictEqual(txWrite.data.categoryId, 'cat_yt');
        assert.strictEqual(debtWrite.data.category, 'YouTube Family');
        assert.strictEqual(debtWrite.data.categoryId, 'cat_yt');
    }

    // (b) category override with categoryId: undefined never inherits stale pool.defaultCategoryId
    {
        const { adapter, writes } = makeMockAdapter(basePool);
        await executePaySubscriptionPoolBill(adapter, 'u1', {
            poolId: 'pool_1',
            accountId: 'acc_bpi',
            category: 'Custom Streaming',
            categoryId: undefined
        });
        const txWrite = writes.find(w => w.op === 'set' && w.col === 'transactions');
        const debtWrite = writes.find(w => w.op === 'set' && w.col === 'debt_records');
        assert.strictEqual(txWrite.data.category, 'Custom Streaming');
        assert.strictEqual(txWrite.data.categoryId, undefined);
        assert.strictEqual(debtWrite.data.categoryId, undefined);
    }

    // (c) legacy P2 fixture (defaultCategoryId === undefined) without override writes D1 (debt.categoryId === undefined)
    {
        const legacyPool = { ...basePool, defaultCategory: 'Subscriptions', defaultCategoryId: undefined };
        assert.strictEqual(legacyPool.defaultCategoryId, undefined);
        const { adapter, writes } = makeMockAdapter(legacyPool);
        await executePaySubscriptionPoolBill(adapter, 'u1', {
            poolId: 'pool_1',
            accountId: 'acc_bpi'
        });
        const debtWrite = writes.find(w => w.op === 'set' && w.col === 'debt_records');
        assert.strictEqual(debtWrite.data.category, 'Subscriptions');
        assert.strictEqual(debtWrite.data.categoryId, undefined);
    }

    // (d) 'Subscription Escrow' throws in Phase 1 with 0 writes
    {
        const { adapter, writes } = makeMockAdapter(basePool);
        await assert.rejects(
            () => executePaySubscriptionPoolBill(adapter, 'u1', {
                poolId: 'pool_1',
                accountId: 'acc_bpi',
                category: 'Subscription Escrow'
            }),
            /reserved non-operating category/i
        );
        assert.strictEqual(writes.length, 0);
    }
});

test('26. assertSafeEscrowTransactionUpdate bill_drawdown reserved category guard (AGE-63 / #79)', () => {
    const billTx = {
        type: 'expense',
        amount: 384,
        accountId: 'acc_bpi',
        category: 'Subscriptions',
        categoryId: 'cat_subs',
        escrowPoolId: 'pool_1',
        escrowEntryType: 'bill_drawdown'
    };

    assert.doesNotThrow(() =>
        assertSafeEscrowTransactionUpdate(billTx, { category: 'YouTube Family', categoryId: 'cat_yt' })
    );
    assert.throws(
        () => assertSafeEscrowTransactionUpdate(billTx, { category: 'Subscription Escrow' }),
        /reserved non-operating category/i
    );
    assert.throws(
        () => assertSafeEscrowTransactionUpdate(billTx, { category: 'Investments' }),
        /reserved non-operating category/i
    );

    const refundTx = {
        type: 'expense',
        amount: 64,
        accountId: 'acc_bpi',
        category: 'Subscription Escrow',
        escrowPoolId: 'pool_1',
        escrowEntryType: 'refund'
    };
    assert.throws(
        () => assertSafeEscrowTransactionUpdate(refundTx, { category: 'YouTube Family' }),
        /Subscription Escrow/
    );
});

test('27. Architecture contracts: FinancialDataContext hoisting, EscrowModals Combobox/dialog, Dashboard FAB guard (AGE-63 / #79)', () => {
    const contextSrc = fs.readFileSync(path.resolve('src/context/FinancialDataContext.tsx'), 'utf-8');
    const debtPageSrc = fs.readFileSync(path.resolve('src/pages/DebtTrackerPage.tsx'), 'utf-8');
    const insightsPageSrc = fs.readFileSync(path.resolve('src/pages/InsightsPage.tsx'), 'utf-8');
    const modalsSrc = fs.readFileSync(path.resolve('src/components/debts/EscrowModals.tsx'), 'utf-8');
    const dashboardSrc = fs.readFileSync(path.resolve('src/pages/Dashboard.tsx'), 'utf-8');

    assert.ok(contextSrc.includes('subscribeToSubscriptionPools'), 'FinancialDataContext must own subscribeToSubscriptionPools');
    assert.strictEqual(debtPageSrc.includes('subscribeToSubscriptionPools'), false, 'DebtTrackerPage must not duplicate subscribeToSubscriptionPools');
    assert.strictEqual(insightsPageSrc.includes('subscribeToSubscriptionPools'), false, 'InsightsPage must not duplicate subscribeToSubscriptionPools');

    assert.ok(modalsSrc.includes("from '../Combobox'"), 'EscrowModals must import shared Combobox');
    assert.ok(modalsSrc.includes("import '../../pages/DebtTrackerPage.css'"), 'EscrowModals must import DebtTrackerPage.css');
    assert.strictEqual(modalsSrc.includes("useState('Subscriptions')"), false, 'EscrowModals must not hardcode Subscriptions state default');
    assert.ok(modalsSrc.includes('role="dialog"'), 'EscrowModalDialog must set role="dialog"');
    assert.ok(modalsSrc.includes('aria-modal="true"'), 'EscrowModalDialog must set aria-modal="true"');
    assert.ok(
        modalsSrc.includes("event.key === 'Escape' && !event.defaultPrevented && !disableClose"),
        'EscrowModalDialog Escape handler must check !event.defaultPrevented && !disableClose'
    );
    assert.match(
        modalsSrc,
        /if\s*\(isReservedPoolBillCategory\(trimmed\)\)[\s\S]*?throw new Error\(/,
        'PoolFormModal.handleCreateCategory must throw on reserved category rejection so Combobox aborts selection'
    );

    assert.ok(
        dashboardSrc.includes('{!isAddModalOpen && !isReceiptModalOpen && !isPageDragging && ('),
        'Dashboard.tsx must preserve exact mobile FAB guard'
    );
});

test('28. SPECS.md F16 alignment check (AGE-63 / #79)', () => {
    const specsSrc = fs.readFileSync(path.resolve('SPECS.md'), 'utf-8');
    assert.ok(specsSrc.includes('Custom Hierarchical Pool Category Selection & Home Quick-Action'));
    assert.ok(specsSrc.includes('FinancialDataContext'));
    assert.ok(specsSrc.includes('VITE_ENABLE_HOME_POOL_ACTIONS'));
});
