/**
 * @purpose Unit tests for pure debt filtering, contact filter option synthesis,
 *          and filtered remaining balance summarization in src/utils/debtFilters.ts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_DEBT_FILTERS,
    hasActiveDebtFilters,
    buildDebtContactFilterOptions,
    filterDebtRecords,
    summarizeFilteredDebts
} from '../src/utils/debtFilters.ts';

function makeDebt(overrides = {}) {
    return {
        id: 'debt-1',
        userId: 'user-123',
        contactId: 'contact-alice',
        contactName: 'Alice Cruz',
        type: 'receivable',
        amount: 500,
        amountSettled: 0,
        remainingAmount: 500,
        status: 'pending',
        notes: 'Dinner split',
        createdAt: new Date('2026-03-01T10:00:00Z'),
        ...overrides
    };
}

function makeContact(overrides = {}) {
    return {
        id: 'contact-alice',
        userId: 'user-123',
        name: 'Alice Cruz',
        category: 'Person',
        currentBalance: 500,
        ...overrides
    };
}

test('1. Default criteria & immutability: preserves order, returns shallow copy, hasActiveDebtFilters is false', () => {
    const d1 = makeDebt({ id: 'd1', createdAt: new Date('2026-03-03T10:00:00Z') });
    const d2 = makeDebt({ id: 'd2', createdAt: new Date('2026-03-02T10:00:00Z') });
    const d3 = makeDebt({ id: 'd3', createdAt: new Date('2026-03-01T10:00:00Z') });
    const debts = [d1, d2, d3];

    assert.strictEqual(hasActiveDebtFilters(DEFAULT_DEBT_FILTERS), false);
    assert.strictEqual(hasActiveDebtFilters({}), false);
    assert.strictEqual(hasActiveDebtFilters({ contactId: '   ', type: 'all', status: 'all', searchQuery: '   ' }), false);

    assert.strictEqual(hasActiveDebtFilters({ contactId: 'contact-alice' }), true);
    assert.strictEqual(hasActiveDebtFilters({ type: 'receivable' }), true);
    assert.strictEqual(hasActiveDebtFilters({ status: 'settled' }), true);
    assert.strictEqual(hasActiveDebtFilters({ searchQuery: 'dinner' }), true);

    const result = filterDebtRecords(debts, DEFAULT_DEBT_FILTERS);
    assert.notStrictEqual(result, debts);
    assert.deepStrictEqual(result.map((d) => d.id), ['d1', 'd2', 'd3']);
});

test('2. Contact filter: exact contactId isolation across active & settled debts', () => {
    const debts = [
        makeDebt({ id: 'd1', contactId: 'c-alice', contactName: 'Alice', status: 'pending' }),
        makeDebt({ id: 'd2', contactId: 'c-bob', contactName: 'Bob', status: 'partial' }),
        makeDebt({ id: 'd3', contactId: 'c-alice', contactName: 'Alice', status: 'settled' }),
        makeDebt({ id: 'd4', contactId: 'c-alice-2', contactName: 'Alice Two', status: 'pending' })
    ];

    const result = filterDebtRecords(debts, { contactId: 'c-alice' });
    assert.deepStrictEqual(result.map((d) => d.id), ['d1', 'd3']);
});

test('3. Type filter: receivable vs payable isolation', () => {
    const debts = [
        makeDebt({ id: 'd1', type: 'receivable' }),
        makeDebt({ id: 'd2', type: 'payable' }),
        makeDebt({ id: 'd3', type: 'receivable' })
    ];

    assert.deepStrictEqual(
        filterDebtRecords(debts, { type: 'receivable' }).map((d) => d.id),
        ['d1', 'd3']
    );
    assert.deepStrictEqual(
        filterDebtRecords(debts, { type: 'payable' }).map((d) => d.id),
        ['d2']
    );
});

test('4. Status filter: pending, partial, settled isolation', () => {
    const debts = [
        makeDebt({ id: 'd1', status: 'pending' }),
        makeDebt({ id: 'd2', status: 'partial' }),
        makeDebt({ id: 'd3', status: 'settled' }),
        makeDebt({ id: 'd4', status: 'partial' })
    ];

    assert.deepStrictEqual(
        filterDebtRecords(debts, { status: 'pending' }).map((d) => d.id),
        ['d1']
    );
    assert.deepStrictEqual(
        filterDebtRecords(debts, { status: 'partial' }).map((d) => d.id),
        ['d2', 'd4']
    );
    assert.deepStrictEqual(
        filterDebtRecords(debts, { status: 'settled' }).map((d) => d.id),
        ['d3']
    );
});

test('5. Search matching: case-insensitive trimmed substring on notes and contactName; whitespace-only acts as unfiltered', () => {
    const debts = [
        makeDebt({ id: 'd1', contactName: 'Alice Cruz', notes: 'Staycation Share' }),
        makeDebt({ id: 'd2', contactName: 'Bob Reyes', notes: 'Parking Fee' }),
        makeDebt({ id: 'd3', contactName: 'Clara Stay', notes: 'Groceries' })
    ];

    assert.deepStrictEqual(
        filterDebtRecords(debts, { searchQuery: '  sTaY  ' }).map((d) => d.id),
        ['d1', 'd3']
    );
    assert.deepStrictEqual(
        filterDebtRecords(debts, { searchQuery: 'PARKING' }).map((d) => d.id),
        ['d2']
    );
    assert.deepStrictEqual(
        filterDebtRecords(debts, { searchQuery: '   ' }).map((d) => d.id),
        ['d1', 'd2', 'd3']
    );
});

test('6. Strict Search Exclusions (LEGACY_DEBT_NO_NOTES + IDs): excludes synthetic fallback and internal IDs', () => {
    const debts = [
        makeDebt({
            id: 'secret-debt-id',
            userId: 'secret-user-id',
            contactId: 'secret-contact-id',
            transactionId: 'secret-tx-id',
            parentTransactionId: 'secret-parent-tx-id',
            poolId: 'secret-pool-id',
            accountId: 'secret-account-id',
            contactName: 'Alice',
            notes: undefined
        }),
        makeDebt({
            id: 'empty-notes-debt',
            contactName: 'Bob',
            notes: ''
        }),
        makeDebt({
            id: 'literal-notes-debt',
            contactName: 'Charlie',
            notes: 'Shared Bill for Villa'
        })
    ];

    // Must not match synthetic UI fallback 'Shared Bill / Item' on undefined/empty notes
    assert.deepStrictEqual(
        filterDebtRecords(debts, { searchQuery: 'shared bill' }).map((d) => d.id),
        ['literal-notes-debt']
    );

    // Must never match internal IDs
    for (const idToken of [
        'secret-debt-id',
        'secret-user-id',
        'secret-contact-id',
        'secret-tx-id',
        'secret-parent-tx-id',
        'secret-pool-id',
        'secret-account-id'
    ]) {
        assert.deepStrictEqual(filterDebtRecords(debts, { searchQuery: idToken }), []);
    }
});

test('7. AND-composition: contactId + type + status + searchQuery returns exact intersection', () => {
    const debts = [
        makeDebt({ id: 'd1', contactId: 'c1', contactName: 'Alice', type: 'receivable', status: 'partial', notes: 'Airbnb' }),
        makeDebt({ id: 'd2', contactId: 'c1', contactName: 'Alice', type: 'payable', status: 'partial', notes: 'Airbnb' }),
        makeDebt({ id: 'd3', contactId: 'c1', contactName: 'Alice', type: 'receivable', status: 'pending', notes: 'Airbnb' }),
        makeDebt({ id: 'd4', contactId: 'c2', contactName: 'Bob', type: 'receivable', status: 'partial', notes: 'Airbnb' }),
        makeDebt({ id: 'd5', contactId: 'c1', contactName: 'Alice', type: 'receivable', status: 'partial', notes: 'Lunch' })
    ];

    assert.deepStrictEqual(
        filterDebtRecords(debts, {
            contactId: 'c1',
            type: 'receivable',
            status: 'partial',
            searchQuery: 'airbnb'
        }).map((d) => d.id),
        ['d1']
    );

    assert.deepStrictEqual(
        filterDebtRecords(debts, {
            contactId: 'c1',
            type: 'payable',
            status: 'settled',
            searchQuery: 'airbnb'
        }),
        []
    );
});

test('8. buildDebtContactFilterOptions: All Contacts first, sorted active contacts, orphaned deduplicated, empty contactId skipped', () => {
    const contacts = [
        makeContact({ id: 'c-zoe', name: 'zoe Tan', category: 'Person' }),
        makeContact({ id: 'c-amy', name: 'Amy Lim', category: 'Bank' }),
        makeContact({ id: undefined, name: 'No ID Contact', category: 'Other' }),
        makeContact({ id: 'c-bdo', name: 'BDO', category: '' })
    ];
    const debts = [
        makeDebt({ id: 'd1', contactId: 'c-amy', contactName: 'Amy Lim' }),
        makeDebt({ id: 'd2', contactId: 'orphan-2', contactName: 'Old Roommate' }),
        makeDebt({ id: 'd3', contactId: 'orphan-2', contactName: 'Duplicate Orphan' }),
        makeDebt({ id: 'd4', contactId: 'orphan-1', contactName: '   ' }),
        makeDebt({ id: 'd5', contactId: '', contactName: 'Empty Contact ID' }),
        makeDebt({ id: 'd6', contactId: undefined, contactName: 'Missing Contact ID' })
    ];

    const snapshotContacts = structuredClone(contacts);
    const snapshotDebts = structuredClone(debts);

    const options = buildDebtContactFilterOptions(contacts, debts);

    assert.deepStrictEqual(contacts, snapshotContacts);
    assert.deepStrictEqual(debts, snapshotDebts);

    assert.deepStrictEqual(options, [
        { id: '', label: 'All Contacts' },
        { id: 'c-amy', label: 'Amy Lim', sublabel: 'Bank' },
        { id: 'c-bdo', label: 'BDO', sublabel: undefined },
        { id: 'c-zoe', label: 'zoe Tan', sublabel: 'Person' },
        { id: 'orphan-1', label: 'Deleted Contact', sublabel: 'Deleted / Archived' },
        { id: 'orphan-2', label: 'Old Roommate', sublabel: 'Deleted / Archived' }
    ]);

    const ids = options.map((o) => o.id);
    assert.strictEqual(new Set(ids).size, ids.length);
});

test('9. summarizeFilteredDebts: skips settled, handles LEGACY_DEBT_NO_REMAINING_AMOUNT, clamps negatives/NaN, rounds centavos cleanly', () => {
    const filtered = [
        // Legacy without remainingAmount -> falls back to amount (100.1)
        makeDebt({ id: 'd1', type: 'receivable', status: 'pending', amount: 100.1, remainingAmount: undefined }),
        // Centavo addition: 100.1 + 200.2 = 300.3
        makeDebt({ id: 'd2', type: 'receivable', status: 'partial', amount: 300, remainingAmount: 200.2 }),
        // Settled must be skipped even if remainingAmount > 0
        makeDebt({ id: 'd3', type: 'receivable', status: 'settled', amount: 999, remainingAmount: 50 }),
        // Payable
        makeDebt({ id: 'd4', type: 'payable', status: 'pending', amount: 300.3, remainingAmount: 300.3 }),
        // Negative and NaN must clamp to 0
        makeDebt({ id: 'd5', type: 'payable', status: 'partial', amount: 50, remainingAmount: -25 }),
        makeDebt({ id: 'd6', type: 'receivable', status: 'pending', amount: Number.NaN, remainingAmount: undefined })
    ];

    const summary = summarizeFilteredDebts(filtered, 12);
    assert.strictEqual(summary.shownCount, 6);
    assert.strictEqual(summary.totalCount, 12);
    assert.strictEqual(summary.receivableRemaining, 300.3);
    assert.strictEqual(summary.payableRemaining, 300.3);
    assert.strictEqual(summary.netRemaining, 0);
    assert.strictEqual(Object.is(summary.netRemaining, -0), false);

    // Ensure negative zero is never returned even on empty array
    const emptySummary = summarizeFilteredDebts([], 0);
    assert.deepStrictEqual(emptySummary, {
        shownCount: 0,
        totalCount: 0,
        receivableRemaining: 0,
        payableRemaining: 0,
        netRemaining: 0
    });
    assert.strictEqual(Object.is(emptySummary.netRemaining, -0), false);
});
