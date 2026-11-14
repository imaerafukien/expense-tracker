/**
 * @purpose Unit and integration test suite for subscription escrow subledger accounting,
 *          verifying leaf-account resolution, deposit allocation, runway computation,
 *          drawdown & shortfall receivable creation, refunds, reversals, and GAAP invariants.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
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
    aggregateUnearnedRevenueLiability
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
