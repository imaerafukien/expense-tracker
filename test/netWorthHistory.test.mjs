/**
 * @purpose TDD unit and CSS cascade invariant test suite for the Net Worth History
 *          rollback engine (`src/utils/netWorthHistory.ts`) and `NetWorthHistoryChart.css`
 *          covering all 4 balance sheet legs, 5x5 granularities/horizons, AGE-49 fees,
 *          splits & escrow shortfalls, per-contact zero-crossing, M1 legacy states,
 *          Leaf-Account invariant, local-timezone clamping, and responsive CSS order (#57 / AGE-50).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildBalanceSheetProjection } from '../src/utils/balanceSheet.ts';
import {
    NET_WORTH_GRANULARITY_OPTIONS,
    NET_WORTH_HORIZON_OPTIONS,
    buildNetWorthHistory
} from '../src/utils/netWorthHistory.ts';

function extractMediaQueryBlock(css, mediaQuery) {
    const mediaIndex = css.indexOf(mediaQuery);
    if (mediaIndex === -1) return null;

    const openBrace = css.indexOf('{', mediaIndex);
    if (openBrace === -1) return null;

    let depth = 1;
    let curr = openBrace + 1;
    while (curr < css.length && depth > 0) {
        if (css[curr] === '{') depth++;
        else if (css[curr] === '}') depth--;
        curr++;
    }

    return css.slice(openBrace + 1, curr - 1);
}

function extractCssRuleBlock(css, selector) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`, 'm'));
    return match ? match[1] : null;
}

function assertGaapIdentity(points) {
    for (const pt of points) {
        assert.ok(
            Math.abs(pt.netWorth - (pt.assets - pt.liabilities)) < 0.01,
            `Expected Assets (${pt.assets}) - Liabilities (${pt.liabilities}) === NetWorth (${pt.netWorth}) at ${pt.key}`
        );
        const expectedAssets = pt.breakdown.cashAndBank + pt.breakdown.receivables + pt.breakdown.investments;
        const expectedLiabilities = pt.breakdown.creditCards + pt.breakdown.payables + pt.breakdown.unearnedRevenue;
        assert.ok(
            Math.abs(pt.assets - expectedAssets) < 0.01,
            `Assets breakdown mismatch at ${pt.key}: ${pt.assets} vs ${expectedAssets}`
        );
        assert.ok(
            Math.abs(pt.liabilities - expectedLiabilities) < 0.01,
            `Liabilities breakdown mismatch at ${pt.key}: ${pt.liabilities} vs ${expectedLiabilities}`
        );
    }
}

test('1. Zero-Drift & GAAP Identity across all 4 legs vs buildBalanceSheetProjection', () => {
    const now = new Date(2026, 4, 20, 14, 30, 0); // May 20, 2026

    const accounts = [
        { id: 'grp-bpi', userId: 'u1', name: 'BPI', type: 'bank', balance: 0 },
        { id: 'acc-bpi', userId: 'u1', name: 'BPI Savings', type: 'bank', parentAccountId: 'grp-bpi', balance: 15250 },
        { id: 'acc-wallet', userId: 'u1', name: 'GCash', type: 'wallet', balance: 3000 },
        { id: 'acc-cc', userId: 'u1', name: 'BPI Blue', type: 'credit', parentAccountId: 'grp-bpi', balance: 1800, creditLimit: 50000 }
    ];

    const contacts = [
        { id: 'c-alice', userId: 'u1', name: 'Alice', currentBalance: 750 },
        { id: 'c-bob', userId: 'u1', name: 'Bob', currentBalance: -400 }
    ];

    const investments = [
        {
            id: 'inv-mp2',
            userId: 'u1',
            name: 'Pag-IBIG MP2',
            categoryId: 'cat-mp2',
            categoryName: 'Savings',
            institution: 'Pag-IBIG',
            totalInvested: 5000,
            currentValue: 5350
        }
    ];

    const subscriptionPools = [
        {
            id: 'pool-yt',
            userId: 'u1',
            name: 'YouTube Family',
            monthlyCost: 384,
            hostMonthlyShare: 64,
            members: [
                { contactId: 'c-alice', contactName: 'Alice', monthlyShare: 160, escrowBalance: 320, isActive: true }
            ],
            totalEscrowBalance: 320,
            isArchived: false
        }
    ];

    const transactions = [
        { id: 't1', userId: 'u1', type: 'income', amount: 25000, category: 'Salary', account: 'BPI Savings', accountId: 'acc-bpi', date: new Date(2026, 1, 10, 9, 0, 0) },
        { id: 't2', userId: 'u1', type: 'transfer', amount: 3000, category: 'Transfer', account: 'BPI Savings', accountId: 'acc-bpi', toAccount: 'GCash', toAccountId: 'acc-wallet', date: new Date(2026, 2, 5, 10, 0, 0) },
        { id: 't3', userId: 'u1', type: 'expense', amount: 1800, category: 'Dining', account: 'BPI Blue', accountId: 'acc-cc', date: new Date(2026, 3, 12, 19, 0, 0) },
        { id: 't4', userId: 'u1', type: 'expense', amount: 5000, category: 'Investments', account: 'BPI Savings', accountId: 'acc-bpi', investmentHoldingId: 'inv-mp2', investmentLogId: 'il-1', date: new Date(2026, 3, 15, 10, 0, 0) },
        { id: 't5', userId: 'u1', type: 'expense', amount: 1000, category: 'Debt / Receivable', account: 'BPI Savings', accountId: 'acc-bpi', contactId: 'c-alice', debtType: 'receivable', debtRecordId: 'd-alice', date: new Date(2026, 3, 20, 11, 0, 0) },
        { id: 't6', userId: 'u1', type: 'income', amount: 250, category: 'Debt Repayment', account: 'BPI Savings', accountId: 'acc-bpi', contactId: 'c-alice', debtRecordId: 'd-alice', debtPaymentId: 'dp-1', date: new Date(2026, 4, 2, 11, 0, 0) },
        { id: 't7', userId: 'u1', type: 'income', amount: 400, category: 'Debt / Receivable', account: 'BPI Savings', accountId: 'acc-bpi', contactId: 'c-bob', debtType: 'payable', debtRecordId: 'd-bob', date: new Date(2026, 4, 4, 15, 0, 0) },
        { id: 't8', userId: 'u1', type: 'income', amount: 320, category: 'Subscription Escrow', account: 'BPI Savings', accountId: 'acc-bpi', escrowPoolId: 'pool-yt', escrowEntryId: 'ee-1', escrowEntryType: 'deposit', date: new Date(2026, 4, 8, 10, 0, 0) },
        { id: 't9', userId: 'u1', type: 'expense', amount: 1720, category: 'Bills', account: 'BPI Savings', accountId: 'acc-bpi', date: new Date(2026, 4, 14, 10, 0, 0) }
    ];

    const debtRecords = [
        { id: 'd-alice', userId: 'u1', contactId: 'c-alice', contactName: 'Alice', transactionId: 't5', type: 'receivable', amount: 1000, amountSettled: 250, remainingAmount: 750, status: 'partial', createdAt: new Date(2026, 3, 20, 11, 0, 0) },
        { id: 'd-bob', userId: 'u1', contactId: 'c-bob', contactName: 'Bob', transactionId: 't7', type: 'payable', amount: 400, amountSettled: 0, remainingAmount: 400, status: 'pending', createdAt: new Date(2026, 4, 4, 15, 0, 0) }
    ];

    const debtPayments = [
        { id: 'dp-1', userId: 'u1', debtRecordId: 'd-alice', contactId: 'c-alice', amount: 250, transactionId: 't6', date: new Date(2026, 4, 2, 11, 0, 0) }
    ];

    const investmentLogs = [
        { id: 'il-1', userId: 'u1', holdingId: 'inv-mp2', holdingName: 'Pag-IBIG MP2', type: 'contribution', amount: 5000, date: new Date(2026, 3, 15, 10, 0, 0) },
        { id: 'il-2', userId: 'u1', holdingId: 'inv-mp2', holdingName: 'Pag-IBIG MP2', type: 'valuation_update', amount: 5350, previousCurrentValue: 5000, date: new Date(2026, 4, 10, 10, 0, 0) }
    ];

    const escrowEntries = [
        { id: 'ee-1', userId: 'u1', poolId: 'pool-yt', poolName: 'YouTube Family', type: 'deposit', amount: 320, accountId: 'acc-bpi', accountName: 'BPI Savings', transactionId: 't8', contactId: 'c-alice', contactName: 'Alice', date: new Date(2026, 4, 8, 10, 0, 0) }
    ];

    const bs = buildBalanceSheetProjection({ accounts, contacts, investments, subscriptionPools });
    const history = buildNetWorthHistory({
        accounts,
        contacts,
        transactions,
        debtRecords,
        debtPayments,
        investments,
        investmentLogs,
        subscriptionPools,
        escrowEntries,
        granularity: 'monthly',
        horizon: '6M',
        now
    });

    assert.ok(history.points.length >= 6);
    assertGaapIdentity(history.points);

    const last = history.points[history.points.length - 1];
    assert.equal(last.isClampedCurrent, true);
    assert.equal(last.netWorth, bs.netWorth);
    assert.equal(last.assets, bs.totalAssets);
    assert.equal(last.liabilities, bs.totalLiabilities);
    assert.equal(last.breakdown.cashAndBank, bs.totalCashAndBank);
    assert.equal(last.breakdown.receivables, bs.totalReceivables);
    assert.equal(last.breakdown.investments, bs.totalInvestments);
    assert.equal(last.breakdown.creditCards, bs.totalCreditCards);
    assert.equal(last.breakdown.payables, bs.totalPayables);
    assert.equal(last.breakdown.unearnedRevenue, bs.totalUnearnedRevenue);

    // Since all activity starts in Feb 2026 (within 6M window), pre-history baseline is 0
    assert.equal(history.summary.hasImpliedBaseline, false);
    assert.equal(history.summary.impliedBaselineNW, 0);
});

test('2. Leg 1: Cash/CC, 1-to-1 & 1-to-N transfers, CC payment, AGE-49 transfer fee single-count, and Leaf-Account invariant', () => {
    const now = new Date(2026, 4, 25, 12, 0, 0);

    const accounts = [
        { id: 'grp-main', userId: 'u1', name: 'Main Group', type: 'bank', balance: 99999, isGroupHeader: true },
        { id: 'acc-bank', userId: 'u1', name: 'Bank', type: 'bank', parentAccountId: 'grp-main', balance: 6985 },
        { id: 'acc-w1', userId: 'u1', name: 'Wallet 1', type: 'wallet', balance: 1500 },
        { id: 'acc-w2', userId: 'u1', name: 'Wallet 2', type: 'wallet', balance: 500 },
        { id: 'acc-cc', userId: 'u1', name: 'Credit Card', type: 'credit', balance: 1000 }
    ];

    const transactions = [
        // Jan: Income +10,000 -> NW = 10,000
        { id: 't-inc', userId: 'u1', type: 'income', amount: 10000, category: 'Salary', account: 'Bank', accountId: 'acc-bank', date: new Date(2026, 0, 10) },
        // Feb: 1-to-1 transfer 1000 with AGE-49 feeAmount=15 + separate fee expense leg -> NW should drop by 15 ONLY (9985)
        { id: 't-xfer1', userId: 'u1', type: 'transfer', amount: 1000, feeAmount: 15, feeTransactionId: 't-xfer1-fee', category: 'Transfer', account: 'Bank', accountId: 'acc-bank', toAccount: 'Wallet 1', toAccountId: 'acc-w1', date: new Date(2026, 1, 10) },
        { id: 't-xfer1-fee', userId: 'u1', type: 'expense', amount: 15, category: 'Transaction Fees', account: 'Bank', accountId: 'acc-bank', transferFeeParentId: 't-xfer1', transferLegRole: 'fee', date: new Date(2026, 1, 10) },
        // Mar: 1-to-N split transfer (1000 -> 500 w1 + 500 w2) -> delta NW = 0 (9985)
        {
            id: 't-xferN',
            userId: 'u1',
            type: 'transfer',
            amount: 1000,
            category: 'Transfer',
            account: 'Bank',
            accountId: 'acc-bank',
            categorySplits: [
                { category: 'Transfer', amount: 500, toAccountId: 'acc-w1', toAccount: 'Wallet 1' },
                { category: 'Transfer', amount: 500, toAccountId: 'acc-w2', toAccount: 'Wallet 2' }
            ],
            date: new Date(2026, 2, 10)
        },
        // Apr: CC expense 2000 -> NW = 7985; CC payment 1000 -> delta A = -1000, delta L = -1000, delta NW = 0 (7985)
        { id: 't-cc-exp', userId: 'u1', type: 'expense', amount: 2000, category: 'Shopping', account: 'Credit Card', accountId: 'acc-cc', date: new Date(2026, 3, 5) },
        { id: 't-cc-pay', userId: 'u1', type: 'transfer', amount: 1000, category: 'Transfer', account: 'Bank', accountId: 'acc-bank', toAccount: 'Credit Card', toAccountId: 'acc-cc', date: new Date(2026, 3, 20) },
        // Parent group header tx (must be strictly ignored per Leaf-Account Invariant, without false orphan notice)
        { id: 't-parent', userId: 'u1', type: 'expense', amount: 5000, category: 'Misc', account: 'Main Group', accountId: 'grp-main', date: new Date(2026, 4, 1) }
    ];

    const history = buildNetWorthHistory({
        accounts,
        contacts: [],
        transactions,
        debtRecords: [],
        debtPayments: [],
        investments: [],
        investmentLogs: [],
        subscriptionPools: [],
        escrowEntries: [],
        granularity: 'monthly',
        horizon: '6M',
        now
    });

    assertGaapIdentity(history.points);

    const byKey = new Map(history.points.map(p => [p.key, p]));
    assert.equal(byKey.get('2026-01').netWorth, 10000);
    assert.equal(byKey.get('2026-02').netWorth, 9985); // AGE-49 fee deducted once (-15), NOT twice (-30)
    assert.equal(byKey.get('2026-03').netWorth, 9985); // 1-to-N transfer is NW neutral
    assert.equal(byKey.get('2026-04').netWorth, 7985); // CC spend -2000; CC payoff NW neutral
    assert.equal(byKey.get('2026-04').assets, 8985);
    assert.equal(byKey.get('2026-04').liabilities, 1000);
    assert.equal(byKey.get('2026-05').netWorth, 7985); // Parent group header tx ignored
    assert.equal(history.summary.legacyNotices.some(n => n.code === 'ARCHIVED_POOL_OR_ORPHAN_TX'), false);
});

test('3. Leg 2: Investments (linked contribution/withdrawal w/ fee, cash dividend, unlinked DRIP, valuation_update)', () => {
    const now = new Date(2026, 4, 25);
    // Bank: +10000 (Jan) - 1000 - 25 (Feb) + 400 - 10 + 150 (Mar) = 9515
    const accounts = [{ id: 'acc-bank', userId: 'u1', name: 'Bank', type: 'bank', balance: 9515 }];
    const investments = [
        { id: 'inv-1', userId: 'u1', name: 'Stock A', categoryId: 'c1', categoryName: 'Stocks', institution: 'COL', totalInvested: 600, currentValue: 1150 }
    ];

    const transactions = [
        { id: 't0', userId: 'u1', type: 'income', amount: 10000, category: 'Salary', account: 'Bank', accountId: 'acc-bank', date: new Date(2026, 0, 5) },
        // Feb: linked contribution 1000 + fee 25
        { id: 't1', userId: 'u1', type: 'expense', amount: 1000, category: 'Investments', account: 'Bank', accountId: 'acc-bank', investmentHoldingId: 'inv-1', investmentLogId: 'l1', investmentLegRole: 'principal', date: new Date(2026, 1, 10) },
        { id: 't1-fee', userId: 'u1', type: 'expense', amount: 25, category: 'Transaction Fees', account: 'Bank', accountId: 'acc-bank', investmentHoldingId: 'inv-1', investmentLogId: 'l1', investmentLegRole: 'fee', date: new Date(2026, 1, 10) },
        // Mar: linked withdrawal 400 + fee 10; plus linked cash dividend 150
        { id: 't2', userId: 'u1', type: 'income', amount: 400, category: 'Investments', account: 'Bank', accountId: 'acc-bank', investmentHoldingId: 'inv-1', investmentLogId: 'l2', investmentLegRole: 'principal', date: new Date(2026, 2, 10) },
        { id: 't2-fee', userId: 'u1', type: 'expense', amount: 10, category: 'Transaction Fees', account: 'Bank', accountId: 'acc-bank', investmentHoldingId: 'inv-1', investmentLogId: 'l2', investmentLegRole: 'fee', date: new Date(2026, 2, 10) },
        { id: 't3', userId: 'u1', type: 'income', amount: 150, category: 'Dividends', account: 'Bank', accountId: 'acc-bank', investmentHoldingId: 'inv-1', investmentLogId: 'l3', date: new Date(2026, 2, 20) }
    ];

    const investmentLogs = [
        { id: 'l1', userId: 'u1', holdingId: 'inv-1', holdingName: 'Stock A', type: 'contribution', amount: 1000, fee: 25, date: new Date(2026, 1, 10) },
        { id: 'l2', userId: 'u1', holdingId: 'inv-1', holdingName: 'Stock A', type: 'withdrawal', amount: 400, fee: 10, date: new Date(2026, 2, 10) },
        { id: 'l3', userId: 'u1', holdingId: 'inv-1', holdingName: 'Stock A', type: 'dividend', amount: 150, reinvestIntoValue: false, date: new Date(2026, 2, 20) },
        // Apr: unlinked DRIP +200 (currentValue goes 600 -> 800)
        { id: 'l4', userId: 'u1', holdingId: 'inv-1', holdingName: 'Stock A', type: 'dividend', amount: 200, reinvestIntoValue: true, date: new Date(2026, 3, 10) },
        // May: valuation_update 800 -> 1150 (+350)
        { id: 'l5', userId: 'u1', holdingId: 'inv-1', holdingName: 'Stock A', type: 'valuation_update', amount: 1150, previousCurrentValue: 800, date: new Date(2026, 4, 10) }
    ];

    const history = buildNetWorthHistory({
        accounts,
        contacts: [],
        transactions,
        debtRecords: [],
        debtPayments: [],
        investments,
        investmentLogs,
        subscriptionPools: [],
        escrowEntries: [],
        granularity: 'monthly',
        horizon: '6M',
        now
    });

    assertGaapIdentity(history.points);
    const byKey = new Map(history.points.map(p => [p.key, p]));
    assert.equal(byKey.get('2026-01').netWorth, 10000);
    assert.equal(byKey.get('2026-02').netWorth, 9975); // -25 fee
    assert.equal(byKey.get('2026-03').netWorth, 10115); // -10 withdrawal fee + 150 cash div
    assert.equal(byKey.get('2026-04').netWorth, 10315); // +200 unlinked DRIP
    assert.equal(byKey.get('2026-05').netWorth, 10665); // +350 valuation gain
});

test('4. Leg 3: Contacts, backdated split expense date skew, and per-contact zero-crossing', () => {
    const now = new Date(2026, 4, 25);
    // Bank: +10000 (Jan) - 1000 (Feb split) - 300 (Feb Bob) + 500 (Apr Bob) + 400 (May Carol) = 9600
    const accounts = [{ id: 'acc-bank', userId: 'u1', name: 'Bank', type: 'bank', balance: 9600 }];
    // Contact Bob: lent 300 in Feb, then borrowed 500 in Apr -> net -200 (payable 200)
    // Contact Carol: backdated split in Feb (tx.date = Feb 15, debt.createdAt = May 25!), settled 400 in May -> net 0
    const contacts = [
        { id: 'c-bob', userId: 'u1', name: 'Bob', currentBalance: -200 },
        { id: 'c-carol', userId: 'u1', name: 'Carol', currentBalance: 0 }
    ];

    const transactions = [
        { id: 't0', userId: 'u1', type: 'income', amount: 10000, category: 'Salary', account: 'Bank', accountId: 'acc-bank', date: new Date(2026, 0, 5) },
        // Backdated split expense: 1000 total (600 operating + 400 Carol receivable)
        {
            id: 't-split',
            userId: 'u1',
            type: 'expense',
            amount: 1000,
            category: 'Dining',
            account: 'Bank',
            accountId: 'acc-bank',
            linkedDebtRecordIds: ['d-carol'],
            date: new Date(2026, 1, 15)
        },
        // Bob receivable 300 in Feb
        { id: 't-bob-rec', userId: 'u1', type: 'expense', amount: 300, category: 'Debt / Receivable', account: 'Bank', accountId: 'acc-bank', contactId: 'c-bob', debtType: 'receivable', debtRecordId: 'd-bob1', date: new Date(2026, 1, 20) },
        // Bob payable 500 in Apr (crosses Bob +300 -> -200)
        { id: 't-bob-pay', userId: 'u1', type: 'income', amount: 500, category: 'Debt / Receivable', account: 'Bank', accountId: 'acc-bank', contactId: 'c-bob', debtType: 'payable', debtRecordId: 'd-bob2', date: new Date(2026, 3, 10) },
        // Carol settles 400 in May
        { id: 't-carol-settle', userId: 'u1', type: 'income', amount: 400, category: 'Debt Repayment', account: 'Bank', accountId: 'acc-bank', contactId: 'c-carol', debtRecordId: 'd-carol', debtPaymentId: 'dp-carol', date: new Date(2026, 4, 10) }
    ];

    const debtRecords = [
        // Note createdAt is May 25 (today) due to Timestamp.now() on backdated split! Must anchor at linkedTx.date (Feb 15)
        { id: 'd-carol', userId: 'u1', contactId: 'c-carol', contactName: 'Carol', transactionId: 't-split', isSplitItem: true, type: 'receivable', amount: 400, amountSettled: 400, remainingAmount: 0, status: 'settled', createdAt: now },
        { id: 'd-bob1', userId: 'u1', contactId: 'c-bob', contactName: 'Bob', transactionId: 't-bob-rec', type: 'receivable', amount: 300, amountSettled: 0, remainingAmount: 300, status: 'pending', createdAt: new Date(2026, 1, 20) },
        { id: 'd-bob2', userId: 'u1', contactId: 'c-bob', contactName: 'Bob', transactionId: 't-bob-pay', type: 'payable', amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending', createdAt: new Date(2026, 3, 10) }
    ];

    const debtPayments = [
        { id: 'dp-carol', userId: 'u1', debtRecordId: 'd-carol', contactId: 'c-carol', amount: 400, transactionId: 't-carol-settle', date: new Date(2026, 4, 10) }
    ];

    const history = buildNetWorthHistory({
        accounts,
        contacts,
        transactions,
        debtRecords,
        debtPayments,
        investments: [],
        investmentLogs: [],
        subscriptionPools: [],
        escrowEntries: [],
        granularity: 'monthly',
        horizon: '6M',
        now
    });

    assertGaapIdentity(history.points);
    const byKey = new Map(history.points.map(p => [p.key, p]));

    // Jan: 10000
    assert.equal(byKey.get('2026-01').netWorth, 10000);
    // Feb: -600 operating share only (not -1000!), receivables = 400 (Carol) + 300 (Bob) = 700, payables = 0
    assert.equal(byKey.get('2026-02').netWorth, 9400);
    assert.equal(byKey.get('2026-02').breakdown.receivables, 700);
    assert.equal(byKey.get('2026-02').breakdown.payables, 0);
    // Apr: Bob crossed +300 -> -200; receivables = 400 (Carol only), payables = 200 (Bob), NW unchanged = 9400
    assert.equal(byKey.get('2026-04').breakdown.receivables, 400);
    assert.equal(byKey.get('2026-04').breakdown.payables, 200);
    assert.equal(byKey.get('2026-04').netWorth, 9400);
    // May: Carol settled 400 -> receivables = 0, payables = 200, NW = 9400
    assert.equal(byKey.get('2026-05').breakdown.receivables, 0);
    assert.equal(byKey.get('2026-05').breakdown.payables, 200);
    assert.equal(byKey.get('2026-05').netWorth, 9400);
});

test('5. Leg 4: Escrow deposit (ΔNW=0), refund (ΔNW=0), and bill_drawdown with shortfall (ΔNW=-hostOperatingShare)', () => {
    const now = new Date(2026, 4, 25);
    // Bank: +5000 (Jan) + 200 (Feb deposit) - 50 (Mar refund) - 300 (Apr master bill) = 4850
    const accounts = [{ id: 'acc-bank', userId: 'u1', name: 'Bank', type: 'bank', balance: 4850 }];
    // Bob had 100 shortfall receivable on Apr master bill (parentTransactionId + date, no transactionId)
    const contacts = [
        { id: 'c-alice', userId: 'u1', name: 'Alice', currentBalance: 0 },
        { id: 'c-bob', userId: 'u1', name: 'Bob', currentBalance: 100 }
    ];
    // Pool balance: 200 - 50 - 150 drawn = 0
    const subscriptionPools = [
        {
            id: 'pool-1',
            userId: 'u1',
            name: 'Spotify Family',
            monthlyCost: 300,
            hostMonthlyShare: 50,
            members: [
                { contactId: 'c-alice', contactName: 'Alice', monthlyShare: 150, escrowBalance: 0 },
                { contactId: 'c-bob', contactName: 'Bob', monthlyShare: 100, escrowBalance: 0 }
            ],
            totalEscrowBalance: 0,
            isArchived: false
        }
    ];

    const transactions = [
        { id: 't0', userId: 'u1', type: 'income', amount: 5000, category: 'Salary', account: 'Bank', accountId: 'acc-bank', date: new Date(2026, 0, 5) },
        { id: 't-dep', userId: 'u1', type: 'income', amount: 200, category: 'Subscription Escrow', account: 'Bank', accountId: 'acc-bank', escrowPoolId: 'pool-1', escrowEntryId: 'e-dep', escrowEntryType: 'deposit', date: new Date(2026, 1, 10) },
        { id: 't-ref', userId: 'u1', type: 'expense', amount: 50, category: 'Subscription Escrow', account: 'Bank', accountId: 'acc-bank', escrowPoolId: 'pool-1', escrowEntryId: 'e-ref', escrowEntryType: 'refund', date: new Date(2026, 2, 10) },
        { id: 't-bill', userId: 'u1', type: 'expense', amount: 300, category: 'Subscriptions', account: 'Bank', accountId: 'acc-bank', escrowPoolId: 'pool-1', escrowEntryId: 'e-bill', escrowEntryType: 'bill_drawdown', escrowDrawdownAmount: 150, escrowShortfallAmount: 100, linkedDebtRecordIds: ['d-short'], date: new Date(2026, 3, 10) }
    ];

    const debtRecords = [
        {
            id: 'd-short',
            userId: 'u1',
            contactId: 'c-bob',
            contactName: 'Bob',
            parentTransactionId: 't-bill',
            date: new Date(2026, 3, 10),
            isSplitItem: true,
            type: 'receivable',
            amount: 100,
            amountSettled: 0,
            remainingAmount: 100,
            status: 'pending',
            createdAt: now
        }
    ];

    const escrowEntries = [
        { id: 'e-dep', userId: 'u1', poolId: 'pool-1', poolName: 'Spotify Family', type: 'deposit', amount: 200, accountId: 'acc-bank', accountName: 'Bank', transactionId: 't-dep', contactId: 'c-alice', date: new Date(2026, 1, 10) },
        { id: 'e-ref', userId: 'u1', poolId: 'pool-1', poolName: 'Spotify Family', type: 'refund', amount: 50, accountId: 'acc-bank', accountName: 'Bank', transactionId: 't-ref', contactId: 'c-alice', date: new Date(2026, 2, 10) },
        { id: 'e-bill', userId: 'u1', poolId: 'pool-1', poolName: 'Spotify Family', type: 'bill_drawdown', amount: 300, accountId: 'acc-bank', accountName: 'Bank', transactionId: 't-bill', hostShareAmount: 50, totalEscrowDrawn: 150, totalShortfallReceivable: 100, date: new Date(2026, 3, 10) }
    ];

    const history = buildNetWorthHistory({
        accounts,
        contacts,
        transactions,
        debtRecords,
        debtPayments: [],
        investments: [],
        investmentLogs: [],
        subscriptionPools,
        escrowEntries,
        granularity: 'monthly',
        horizon: '6M',
        now
    });

    assertGaapIdentity(history.points);
    const byKey = new Map(history.points.map(p => [p.key, p]));
    assert.equal(byKey.get('2026-01').netWorth, 5000);
    assert.equal(byKey.get('2026-02').netWorth, 5000); // deposit ΔNW = 0
    assert.equal(byKey.get('2026-02').breakdown.unearnedRevenue, 200);
    assert.equal(byKey.get('2026-03').netWorth, 5000); // refund ΔNW = 0
    assert.equal(byKey.get('2026-03').breakdown.unearnedRevenue, 150);
    assert.equal(byKey.get('2026-04').netWorth, 4950); // bill_drawdown ΔNW = -hostOperatingShare (-50)
    assert.equal(byKey.get('2026-04').breakdown.unearnedRevenue, 0);
    assert.equal(byKey.get('2026-04').breakdown.receivables, 100);
});

test('6. All 5 Granularities x 5 Horizons & Local Timezone clamping (May 31 - 3M = Feb 28, same-day noon, future exclusion)', () => {
    const now = new Date(2026, 4, 31, 0, 15, 0); // May 31, 2026 00:15 AM local
    const accounts = [{ id: 'acc-bank', userId: 'u1', name: 'Bank', type: 'bank', balance: 1500 }];
    const transactions = [
        // Feb 28, 2026
        { id: 't-feb', userId: 'u1', type: 'income', amount: 1000, category: 'Salary', account: 'Bank', accountId: 'acc-bank', date: new Date(2026, 1, 28, 10, 0, 0) },
        // Same day noon (May 31, 2026 12:00 PM) -> MUST be included even though now is 00:15 AM
        { id: 't-same-day', userId: 'u1', type: 'income', amount: 500, category: 'Bonus', account: 'Bank', accountId: 'acc-bank', date: new Date(2026, 4, 31, 12, 0, 0) },
        // Future tx (Jun 1, 2026) -> MUST be excluded
        { id: 't-future', userId: 'u1', type: 'expense', amount: 999, category: 'Food', account: 'Bank', accountId: 'acc-bank', date: new Date(2026, 5, 1, 0, 0, 0) }
    ];

    for (const gOpt of NET_WORTH_GRANULARITY_OPTIONS) {
        for (const hOpt of NET_WORTH_HORIZON_OPTIONS) {
            const res = buildNetWorthHistory({
                accounts,
                contacts: [],
                transactions,
                debtRecords: [],
                debtPayments: [],
                investments: [],
                investmentLogs: [],
                subscriptionPools: [],
                escrowEntries: [],
                granularity: gOpt.value,
                horizon: hOpt.value,
                now
            });
            assert.ok(res.points.length >= 1, `Expected >=1 point for ${gOpt.value}/${hOpt.value}`);
            assertGaapIdentity(res.points);
            for (let i = 1; i < res.points.length; i++) {
                assert.ok(
                    res.points[i].asOfDate.getTime() > res.points[i - 1].asOfDate.getTime(),
                    `Monotonic asOfDate failed for ${gOpt.value}/${hOpt.value}`
                );
            }
            const last = res.points[res.points.length - 1];
            assert.equal(last.netWorth, 1500, `Expected live anchor 1500 (future excluded) for ${gOpt.value}/${hOpt.value}`);
            assert.equal(last.asOfDate.getFullYear(), 2026);
            assert.equal(last.asOfDate.getMonth(), 4);
            assert.equal(last.asOfDate.getDate(), 31);
        }
    }

    // Specific May 31 -> 3M daily clamping check: first bucket must be Feb 28 (key '2026-02-28')
    const daily3M = buildNetWorthHistory({
        accounts,
        contacts: [],
        transactions,
        debtRecords: [],
        debtPayments: [],
        investments: [],
        investmentLogs: [],
        subscriptionPools: [],
        escrowEntries: [],
        granularity: 'daily',
        horizon: '3M',
        now
    });
    assert.equal(daily3M.points[0].key, '2026-02-28');
    assert.equal(daily3M.points[0].netWorth, 1000); // Feb 28 tx included on Feb 28
    assert.equal(daily3M.points[daily3M.points.length - 1].key, '2026-05-31');
    assert.equal(daily3M.points[daily3M.points.length - 1].netWorth, 1500); // Same-day noon tx included

    // Weekly buckets must start on Monday (W-YYYY-MM-DD where getDay() === 1)
    const weekly = buildNetWorthHistory({
        accounts,
        contacts: [],
        transactions,
        debtRecords: [],
        debtPayments: [],
        investments: [],
        investmentLogs: [],
        subscriptionPools: [],
        escrowEntries: [],
        granularity: 'weekly',
        horizon: '3M',
        now
    });
    for (const pt of weekly.points) {
        assert.match(pt.key, /^W-\d{4}-\d{2}-\d{2}$/);
        const [, y, m, d] = pt.key.match(/^W-(\d{4})-(\d{2})-(\d{2})$/);
        const monday = new Date(Number(y), Number(m) - 1, Number(d));
        assert.equal(monday.getDay(), 1, `Expected Monday for key ${pt.key}`);
    }
});

test('7. M1 Legacy Fixtures: all 4 named legacy states + Read/Edit/Delete/Duplicate invariants', () => {
    const now = new Date(2026, 4, 25);

    // 7a. UNLOGGED_OPENING_BASELINE + R/E/D/Dup on modern tx preserves live anchor
    {
        const accounts = [{ id: 'acc-bank', userId: 'u1', name: 'Bank', type: 'bank', balance: 6000 }];
        const investments = [
            // holding_only investment omitting AGE-47 fields (0 logs)
            { id: 'inv-old', userId: 'u1', name: 'Old Fund', categoryId: 'c1', categoryName: 'Funds', institution: 'BPI', totalInvested: 2000, currentValue: 2500 }
        ];
        const baseTransactions = [
            { id: 't-mod', userId: 'u1', type: 'income', amount: 1000, category: 'Salary', account: 'Bank', accountId: 'acc-bank', date: new Date(2026, 3, 10) }
        ];

        const readRes = buildNetWorthHistory({
            accounts,
            contacts: [],
            transactions: baseTransactions,
            debtRecords: [],
            debtPayments: [],
            investments,
            investmentLogs: [],
            subscriptionPools: [],
            escrowEntries: [],
            granularity: 'monthly',
            horizon: '6M',
            now
        });

        assert.equal(readRes.summary.hasImpliedBaseline, true);
        assert.equal(readRes.summary.impliedBaselineNW, 7500); // 5000 opening bank + 2500 holding_only investment
        assert.ok(readRes.summary.legacyNotices.some(n => n.code === 'UNLOGGED_OPENING_BASELINE'));
        assert.equal(readRes.points[0].netWorth, 7500);
        assert.equal(readRes.points[readRes.points.length - 1].netWorth, 8500);

        // Edit modern tx (+500 -> balance 6500, tx 1500)
        const editRes = buildNetWorthHistory({
            accounts: [{ ...accounts[0], balance: 6500 }],
            contacts: [],
            transactions: [{ ...baseTransactions[0], amount: 1500 }],
            debtRecords: [],
            debtPayments: [],
            investments,
            investmentLogs: [],
            subscriptionPools: [],
            escrowEntries: [],
            granularity: 'monthly',
            horizon: '6M',
            now
        });
        assert.equal(editRes.summary.impliedBaselineNW, 7500);
        assert.equal(editRes.points[editRes.points.length - 1].netWorth, 9000);

        // Delete modern tx (-1000 -> balance 5000, txs [])
        const delRes = buildNetWorthHistory({
            accounts: [{ ...accounts[0], balance: 5000 }],
            contacts: [],
            transactions: [],
            debtRecords: [],
            debtPayments: [],
            investments,
            investmentLogs: [],
            subscriptionPools: [],
            escrowEntries: [],
            granularity: 'monthly',
            horizon: '6M',
            now
        });
        assert.equal(delRes.summary.impliedBaselineNW, 7500);
        assert.equal(delRes.points[delRes.points.length - 1].netWorth, 7500);

        // Duplicate modern tx (+1000 -> balance 7000, 2 txs)
        const dupRes = buildNetWorthHistory({
            accounts: [{ ...accounts[0], balance: 7000 }],
            contacts: [],
            transactions: [
                ...baseTransactions,
                { ...baseTransactions[0], id: 't-mod-dup' }
            ],
            debtRecords: [],
            debtPayments: [],
            investments,
            investmentLogs: [],
            subscriptionPools: [],
            escrowEntries: [],
            granularity: 'monthly',
            horizon: '6M',
            now
        });
        assert.equal(dupRes.summary.impliedBaselineNW, 7500);
        assert.equal(dupRes.points[dupRes.points.length - 1].netWorth, 9500);
    }

    // 7b. LEGACY_VALUATION_NO_PREVIOUS
    {
        const investments = [
            { id: 'inv-1', userId: 'u1', name: 'Old Crypto', categoryId: 'c1', categoryName: 'Crypto', institution: 'Binance', totalInvested: 1000, currentValue: 1800 }
        ];
        const investmentLogs = [
            { id: 'l-val', userId: 'u1', holdingId: 'inv-1', holdingName: 'Old Crypto', type: 'valuation_update', amount: 1800, date: new Date(2026, 3, 5) }
        ];
        const res = buildNetWorthHistory({
            accounts: [],
            contacts: [],
            transactions: [],
            debtRecords: [],
            debtPayments: [],
            investments,
            investmentLogs,
            subscriptionPools: [],
            escrowEntries: [],
            granularity: 'monthly',
            horizon: '6M',
            now
        });
        assert.ok(res.summary.legacyNotices.some(n => n.code === 'LEGACY_VALUATION_NO_PREVIOUS'));
        assert.equal(res.points[0].netWorth, 1800);
        assert.equal(res.points[res.points.length - 1].netWorth, 1800);
    }

    // 7c. LEGACY_SETTLED_DEBT_NO_PAYMENTS (explicit-FK repayment tx, unlinked settled debt, zero fuzzy matching)
    {
        const accounts = [{ id: 'acc-bank', userId: 'u1', name: 'Bank', type: 'bank', balance: 1000 }];
        const contacts = [
            { id: 'c-1', userId: 'u1', name: 'User1', currentBalance: 0 },
            { id: 'c-2', userId: 'u1', name: 'User2', currentBalance: 0 },
            { id: 'c-3', userId: 'u1', name: 'User3', currentBalance: 0 }
        ];
        const transactions = [
            // Explicit-FK Debt Repayment for d-explicit (no debtPaymentId, 0 debt_payments)
            { id: 't-lend1', userId: 'u1', type: 'expense', amount: 500, category: 'Debt / Receivable', account: 'Bank', accountId: 'acc-bank', contactId: 'c-1', debtType: 'receivable', debtRecordId: 'd-explicit', date: new Date(2026, 1, 10) },
            { id: 't-rep1', userId: 'u1', type: 'income', amount: 500, category: 'Debt Repayment', account: 'Bank', accountId: 'acc-bank', contactId: 'c-1', debtRecordId: 'd-explicit', date: new Date(2026, 2, 10) },
            // Unlinked fuzzy lookalike tx WITHOUT debtRecordId (must NOT be guess-linked to d-fuzzy-guard!)
            { id: 't-unrelated', userId: 'u1', type: 'income', amount: 300, category: 'Debt Repayment', account: 'Bank', accountId: 'acc-bank', contactId: 'c-3', date: new Date(2026, 1, 20) }
        ];
        const debtRecords = [
            // (a) Explicit-FK repayment tx at Mar 10 -> zero phantom jump between Feb and Mar
            { id: 'd-explicit', userId: 'u1', contactId: 'c-1', contactName: 'User1', transactionId: 't-lend1', type: 'receivable', amount: 500, amountSettled: 500, remainingAmount: 0, status: 'settled', settledAt: new Date(2026, 4, 1), createdAt: new Date(2026, 1, 10) },
            // (b) Unlinked settled debt -> offsets at settledAt (Apr 15)
            { id: 'd-unlinked', userId: 'u1', contactId: 'c-2', contactName: 'User2', type: 'receivable', amount: 200, amountSettled: 200, remainingAmount: 0, status: 'settled', settledAt: new Date(2026, 3, 15), createdAt: new Date(2026, 1, 10) },
            // (c) Settled debt with NO debtRecordId on t-unrelated -> must offset at settledAt (Apr 20), NOT t-unrelated date (Feb 20)
            { id: 'd-fuzzy-guard', userId: 'u1', contactId: 'c-3', contactName: 'User3', type: 'receivable', amount: 300, amountSettled: 300, remainingAmount: 0, status: 'settled', settledAt: new Date(2026, 3, 20), createdAt: new Date(2026, 1, 10) }
        ];

        const res = buildNetWorthHistory({
            accounts,
            contacts,
            transactions,
            debtRecords,
            debtPayments: [],
            investments: [],
            investmentLogs: [],
            subscriptionPools: [],
            escrowEntries: [],
            granularity: 'monthly',
            horizon: '6M',
            now
        });

        const notice = res.summary.legacyNotices.find(n => n.code === 'LEGACY_SETTLED_DEBT_NO_PAYMENTS');
        assert.ok(notice);
        assert.equal(notice.count, 3);

        const byKey = new Map(res.points.map(p => [p.key, p]));
        // In Feb: d-explicit (+500) + d-unlinked (+200) + d-fuzzy-guard (+300) = 1000 receivables!
        // Because t-rep1 is in Mar and t-unrelated was NOT fuzzy-linked to d-fuzzy-guard!
        assert.equal(byKey.get('2026-02').breakdown.receivables, 1000);
        // In Mar: t-rep1 consumed d-explicit (-500), leaving 500 receivables (d-unlinked + d-fuzzy-guard)
        assert.equal(byKey.get('2026-03').breakdown.receivables, 500);
        // In Apr: d-unlinked & d-fuzzy-guard settled at Apr 15 & Apr 20 -> 0 receivables
        assert.equal(byKey.get('2026-04').breakdown.receivables, 0);
    }

    // 7d. ARCHIVED_POOL_OR_ORPHAN_TX
    {
        const accounts = [{ id: 'acc-bank', userId: 'u1', name: 'Bank', type: 'bank', balance: 1000 }];
        const subscriptionPools = [
            { id: 'pool-arch', userId: 'u1', name: 'Old Pool', monthlyCost: 100, hostMonthlyShare: 50, members: [], totalEscrowBalance: 500, isArchived: true }
        ];
        const transactions = [
            { id: 't-orphan', userId: 'u1', type: 'expense', amount: 250, category: 'Food', account: 'Deleted', accountId: 'acc-deleted', date: new Date(2026, 3, 1) }
        ];
        const escrowEntries = [
            { id: 'e-arch', userId: 'u1', poolId: 'pool-arch', poolName: 'Old Pool', type: 'deposit', amount: 100, accountId: 'acc-bank', accountName: 'Bank', transactionId: 'tx-x', date: new Date(2026, 3, 2) }
        ];

        const res = buildNetWorthHistory({
            accounts,
            contacts: [],
            transactions,
            debtRecords: [],
            debtPayments: [],
            investments: [],
            investmentLogs: [],
            subscriptionPools,
            escrowEntries,
            granularity: 'monthly',
            horizon: '6M',
            now
        });

        const notice = res.summary.legacyNotices.find(n => n.code === 'ARCHIVED_POOL_OR_ORPHAN_TX');
        assert.ok(notice);
        assert.equal(notice.count, 2);
        assert.equal(res.points[0].netWorth, 1000);
        assert.equal(res.points[res.points.length - 1].netWorth, 1000);
    }
});

test('8. CSS Cascade Invariant: NetWorthHistoryChart.css base rules, mobile @media order, and zero 100vw', () => {
    const cssPath = path.resolve(process.cwd(), 'src/components/insights/NetWorthHistoryChart.css');
    const css = fs.readFileSync(cssPath, 'utf8');

    assert.equal(css.includes('100vw'), false, 'NetWorthHistoryChart.css must never use 100vw');
    assert.ok(css.includes('box-sizing: border-box'), 'NetWorthHistoryChart.css must enforce box-sizing: border-box');

    const cardRule = extractCssRuleBlock(css, '.nw-history-card');
    assert.ok(cardRule, '.nw-history-card rule must exist');
    assert.match(cardRule, /overflow-x:\s*clip/);
    assert.match(cardRule, /overflow-y:\s*visible/);

    const baseCanvas = extractCssRuleBlock(css, '.nw-chart-canvas');
    assert.ok(baseCanvas, '.nw-chart-canvas base rule must exist');
    assert.match(baseCanvas, /height:\s*320px/);
    assert.match(baseCanvas, /min-width:\s*0/);
    assert.match(baseCanvas, /width:\s*100%/);
    assert.match(baseCanvas, /max-width:\s*100%/);

    const mediaIdx = css.indexOf('@media (max-width: 640px)');
    const baseCanvasIdx = css.indexOf('.nw-chart-canvas');
    assert.ok(mediaIdx !== -1, '@media (max-width: 640px) block must exist');
    assert.ok(mediaIdx > baseCanvasIdx, '@media (max-width: 640px) must appear strictly AFTER base .nw-chart-canvas rule');

    const mobileBlock = extractMediaQueryBlock(css, '@media (max-width: 640px)');
    assert.ok(mobileBlock, '@media (max-width: 640px) block must be well-formed');
    const mobileCanvas = extractCssRuleBlock(mobileBlock, '.nw-chart-canvas');
    assert.ok(mobileCanvas, '.nw-chart-canvas override inside @media (max-width: 640px) must exist');
    assert.match(mobileCanvas, /height:\s*260px/);
});
