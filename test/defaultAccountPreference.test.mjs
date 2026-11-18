/**
 * @purpose TDD unit and integration tests for user-scoped cached default account preference
 *          covering 5-tier resolution precedence, Leaf-Account Default Invariant validation,
 *          storage error resilience, user isolation, and draft hydration integration.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_ACCOUNT_STORAGE_PREFIX,
    getDefaultAccountStorageKey,
    readCachedDefaultAccountId,
    writeCachedDefaultAccountId,
    clearCachedDefaultAccountId,
    resolvePreferredLeafAccount
} from '../src/utils/defaultAccountPreference.ts';
import {
    createEmptyDraftRow,
    hydrateTransactionDraftRows,
    sanitizeDuplicateTransactionDraft
} from '../src/utils/validators.ts';

function createMemoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        getItem(key) {
            return map.has(key) ? map.get(key) : null;
        },
        setItem(key, value) {
            map.set(key, String(value));
        },
        removeItem(key) {
            map.delete(key);
        },
        dump() {
            return Object.fromEntries(map.entries());
        }
    };
}

const SAMPLE_ACCOUNTS = [
    { id: 'grp_bpi', name: 'BPI', type: 'bank', isGroupHeader: true },
    { id: 'acc_bpi_personal', name: 'BPI Personal', type: 'bank', parentAccountId: 'grp_bpi' },
    { id: 'acc_cash', name: 'Cash on Hand', type: 'cash', isDefault: true },
    { id: 'acc_gcash', name: 'GCash', type: 'wallet' },
    { id: 'acc_maya', name: 'Maya', type: 'wallet' }
];

test('1. 5-Tier Resolution Precedence: explicit > cached > isDefault > wallet > first leaf', () => {
    const storage = createMemoryStorage();
    writeCachedDefaultAccountId('user_1', 'acc_maya', storage);

    // Tier 1: explicitAccountId beats cached, isDefault, and wallet
    assert.strictEqual(
        resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, {
            userId: 'user_1',
            storage,
            explicitAccountId: 'acc_bpi_personal'
        })?.id,
        'acc_bpi_personal'
    );

    // Tier 1b: explicitAccountName (case-insensitive trimmed) beats cached, isDefault, and wallet
    assert.strictEqual(
        resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, {
            userId: 'user_1',
            storage,
            explicitAccountName: '  bpi personal  '
        })?.id,
        'acc_bpi_personal'
    );

    // Tier 2: valid cached leaf beats isDefault and first wallet
    assert.strictEqual(
        resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, {
            userId: 'user_1',
            storage
        })?.id,
        'acc_maya'
    );

    // Tier 3: isDefault leaf beats first wallet when cache is absent (ReceiptScannerModal fix)
    clearCachedDefaultAccountId('user_1', storage);
    assert.strictEqual(
        resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, {
            userId: 'user_1',
            storage
        })?.id,
        'acc_cash'
    );

    // Tier 4: first 'wallet' leaf beats non-wallet when no isDefault exists
    const noDefaultAccounts = SAMPLE_ACCOUNTS.map(a => ({ ...a, isDefault: false }));
    assert.strictEqual(
        resolvePreferredLeafAccount(noDefaultAccounts, {
            userId: 'user_1',
            storage
        })?.id,
        'acc_gcash'
    );

    // Tier 5: first leaf account when neither isDefault nor wallet exists
    const bankOnlyAccounts = [
        { id: 'grp_bpi', name: 'BPI', type: 'bank' },
        { id: 'acc_bpi_personal', name: 'BPI Personal', type: 'bank', parentAccountId: 'grp_bpi' },
        { id: 'acc_cash', name: 'Cash on Hand', type: 'cash' }
    ];
    assert.strictEqual(
        resolvePreferredLeafAccount(bankOnlyAccounts, {
            userId: 'user_1',
            storage
        })?.id,
        'acc_bpi_personal'
    );
});

test('2. Leaf-Account Default Invariant: rejects deleted, parent-group, and children-bearing candidates', () => {
    const storage = createMemoryStorage();

    // Case A: Cached ID belongs to a deleted account -> falls back to isDefault ('acc_cash')
    writeCachedDefaultAccountId('user_1', 'acc_deleted_999', storage);
    assert.strictEqual(
        resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, { userId: 'user_1', storage })?.id,
        'acc_cash'
    );

    // Case B: Cached ID later became a parent group (referenced via parentAccountId)
    writeCachedDefaultAccountId('user_1', 'grp_bpi', storage);
    assert.strictEqual(
        resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, { userId: 'user_1', storage })?.id,
        'acc_cash'
    );

    // Case C: Account flagged isGroupHeader: true or children.length > 0 even without child rows
    const headerFlaggedAccounts = [
        { id: 'acc_hdr', name: 'Header Flagged', type: 'wallet', isGroupHeader: true, isDefault: true },
        { id: 'acc_with_children', name: 'Children Array', type: 'wallet', children: [{ id: 'sub' }], isDefault: true },
        { id: 'acc_leaf', name: 'Real Leaf', type: 'cash' }
    ];
    assert.strictEqual(
        resolvePreferredLeafAccount(headerFlaggedAccounts, {
            cachedAccountId: 'acc_hdr'
        })?.id,
        'acc_leaf'
    );
    assert.strictEqual(
        resolvePreferredLeafAccount(headerFlaggedAccounts, {
            cachedAccountId: 'acc_with_children'
        })?.id,
        'acc_leaf'
    );

    // Case D: explicitAccountId pointing to parent group falls back instead of returning parent
    assert.strictEqual(
        resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, {
            explicitAccountId: 'grp_bpi',
            cachedAccountId: 'acc_maya'
        })?.id,
        'acc_maya'
    );

    // Case E: All accounts are group headers -> returns undefined
    const onlyHeaders = [
        { id: 'h1', name: 'Group 1', type: 'bank', isGroupHeader: true },
        { id: 'h2', name: 'Group 2', type: 'wallet', children: [{}] }
    ];
    assert.strictEqual(resolvePreferredLeafAccount(onlyHeaders), undefined);
    assert.strictEqual(resolvePreferredLeafAccount([]), undefined);
});

test('3. User Isolation, Storage Error Resilience, and Settings clearCachedDefaultAccountId', () => {
    const storage = createMemoryStorage();
    assert.strictEqual(getDefaultAccountStorageKey('userA'), `${DEFAULT_ACCOUNT_STORAGE_PREFIX}userA`);

    writeCachedDefaultAccountId('userA', 'acc_maya', storage);
    writeCachedDefaultAccountId('userB', 'acc_bpi_personal', storage);

    assert.strictEqual(readCachedDefaultAccountId('userA', storage), 'acc_maya');
    assert.strictEqual(readCachedDefaultAccountId('userB', storage), 'acc_bpi_personal');

    // Empty / whitespace userId or accountId must no-op cleanly
    writeCachedDefaultAccountId('', 'acc_gcash', storage);
    writeCachedDefaultAccountId('   ', 'acc_gcash', storage);
    writeCachedDefaultAccountId('userC', '   ', storage);
    assert.strictEqual(readCachedDefaultAccountId('', storage), null);
    assert.strictEqual(readCachedDefaultAccountId(null, storage), null);
    assert.strictEqual(readCachedDefaultAccountId('userC', storage), null);

    // Clearing userA leaves userB untouched, and Settings isDefault takes effect immediately
    clearCachedDefaultAccountId('userA', storage);
    assert.strictEqual(readCachedDefaultAccountId('userA', storage), null);
    assert.strictEqual(readCachedDefaultAccountId('userB', storage), 'acc_bpi_personal');
    assert.strictEqual(
        resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, { userId: 'userA', storage })?.id,
        'acc_cash'
    );
    assert.strictEqual(
        resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, { userId: 'userB', storage })?.id,
        'acc_bpi_personal'
    );

    // Throwing StorageLike (e.g. Safari private browsing QuotaExceededError / SecurityError) must never throw
    const throwingStorage = {
        getItem() {
            throw new Error('SecurityError');
        },
        setItem() {
            throw new Error('QuotaExceededError');
        },
        removeItem() {
            throw new Error('SecurityError');
        }
    };

    assert.doesNotThrow(() => writeCachedDefaultAccountId('userA', 'acc_maya', throwingStorage));
    assert.strictEqual(readCachedDefaultAccountId('userA', throwingStorage), null);
    assert.doesNotThrow(() => clearCachedDefaultAccountId('userA', throwingStorage));
    assert.strictEqual(
        resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, { userId: 'userA', storage: throwingStorage })?.id,
        'acc_cash'
    );
});

test('4. Draft Hydration Integration: Create Mode inherits preferred leaf while Duplicate and Edit preserve explicit account', () => {
    const storage = createMemoryStorage();
    writeCachedDefaultAccountId('user_1', 'acc_bpi_personal', storage);

    const preferred = resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, {
        userId: 'user_1',
        storage
    });
    assert.strictEqual(preferred?.id, 'acc_bpi_personal');

    // Create Mode: initial 2 rows and + Add Row inherit preferred cached leaf
    const createRows = hydrateTransactionDraftRows({
        accounts: SAMPLE_ACCOUNTS,
        categories: [],
        defaultLeaf: preferred,
        defaultDate: '2026-11-18'
    });
    assert.strictEqual(createRows.length, 2);
    assert.strictEqual(createRows[0].accountId, 'acc_bpi_personal');
    assert.strictEqual(createRows[0].account, 'BPI Personal');
    assert.strictEqual(createRows[1].accountId, 'acc_bpi_personal');

    const addedRow = createEmptyDraftRow('2026-11-18', preferred?.id || '', preferred?.name || '');
    assert.strictEqual(addedRow.accountId, 'acc_bpi_personal');
    assert.strictEqual(addedRow.account, 'BPI Personal');

    // Duplicate Row (#15): preserves source transaction's explicit account ('acc_gcash'), not cached 'acc_bpi_personal'
    const originalTx = {
        id: 'tx_123',
        userId: 'user_1',
        type: 'expense',
        amount: 350,
        category: 'Food & Dining',
        account: 'GCash',
        accountId: 'acc_gcash',
        date: new Date('2026-11-10T12:00:00')
    };
    const duplicateDraft = sanitizeDuplicateTransactionDraft(originalTx, new Date('2026-11-18T12:00:00'));
    const duplicateDefaultLeaf = resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, {
        userId: 'user_1',
        storage,
        explicitAccountId: duplicateDraft.accountId,
        explicitAccountName: duplicateDraft.account
    });
    const duplicateRows = hydrateTransactionDraftRows({
        initialDraft: duplicateDraft,
        accounts: SAMPLE_ACCOUNTS,
        categories: [],
        defaultLeaf: duplicateDefaultLeaf
    });
    assert.strictEqual(duplicateRows[0].accountId, 'acc_gcash');
    assert.strictEqual(duplicateRows[0].account, 'GCash');

    // Edit Mode: preserves edited transaction's explicit account ('acc_cash')
    const editTx = {
        ...originalTx,
        id: 'tx_456',
        account: 'Cash on Hand',
        accountId: 'acc_cash'
    };
    const editDefaultLeaf = resolvePreferredLeafAccount(SAMPLE_ACCOUNTS, {
        userId: 'user_1',
        storage,
        explicitAccountId: editTx.accountId,
        explicitAccountName: editTx.account
    });
    const editRows = hydrateTransactionDraftRows({
        transactionToEdit: editTx,
        accounts: SAMPLE_ACCOUNTS,
        categories: [],
        defaultLeaf: editDefaultLeaf
    });
    assert.strictEqual(editRows[0].accountId, 'acc_cash');
    assert.strictEqual(editRows[0].account, 'Cash on Hand');
});
