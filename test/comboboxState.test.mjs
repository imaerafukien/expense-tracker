/**
 * @purpose TDD unit tests for Combobox pure view-model, browse-vs-search filtering,
 *          orphan hierarchy header pruning, root empty-id option support, create suppression,
 *          keyboard traversal, and custom label formatting.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    computeComboboxViewModel,
    computeNextHighlightIndex,
    formatCustomComboboxLabel
} from '../src/utils/comboboxState.ts';

const ACCOUNT_OPTIONS = [
    { id: 'header-liquid', label: '🏦 Liquid Assets (Banks, Wallets, Cash)', isHeader: true, depth: 0 },
    { id: 'account-group-bpi', label: '── BPI ──', isHeader: true, depth: 1 },
    { id: 'acc_bpi_personal', label: 'BPI Personal', sublabel: 'BANK', depth: 1 },
    { id: 'acc_gcash', label: 'GCash', sublabel: 'WALLET', depth: 0 },
    { id: 'acc_cash', label: 'Cash on Hand', sublabel: 'CASH', depth: 0 },
    { id: 'acc_maya', label: 'Maya', sublabel: 'WALLET', depth: 0 },
    { id: 'header-liabilities', label: '💳 Liabilities (Credit Cards)', isHeader: true, depth: 0 },
    { id: 'account-group-ub', label: '── UnionBank ──', isHeader: true, depth: 1 },
    { id: 'acc_ub_miles', label: 'UnionBank Miles', sublabel: 'Credit Card', depth: 1 }
];

test('1. Browse Mode on Open (!isFiltering): returns full scrollable list even with pre-selected inputValue', () => {
    const vm = computeComboboxViewModel({
        options: ACCOUNT_OPTIONS,
        value: 'acc_gcash',
        inputValue: 'GCash',
        isFiltering: false,
        hasCreateAction: false
    });

    assert.strictEqual(vm.selectedOption?.id, 'acc_gcash');
    assert.strictEqual(vm.displayValue, 'GCash');
    assert.strictEqual(vm.filteredOptions.length, ACCOUNT_OPTIONS.length);
    assert.strictEqual(vm.visibleOptions.length, ACCOUNT_OPTIONS.length);
    assert.deepStrictEqual(
        vm.visibleOptions.map(o => o.id),
        ACCOUNT_OPTIONS.map(o => o.id)
    );
    assert.strictEqual(vm.showCreateAction, false);
    // Selectable items skip the 4 headers -> 5 selectable items: bpi(0), gcash(1), cash(2), maya(3), ub(4)
    assert.strictEqual(vm.selectableItems.length, 5);
    assert.strictEqual(vm.selectedSelectableIndex, 1);
    assert.strictEqual(vm.selectableIndexById.get('acc_gcash'), 1);
});

test('2. Search Mode Filtering & Orphan Header Pruning (isFiltering = true): matches label/sublabel and respects depth boundaries', () => {
    const vmBpi = computeComboboxViewModel({
        options: ACCOUNT_OPTIONS,
        value: 'acc_gcash',
        inputValue: 'bpi',
        isFiltering: true,
        hasCreateAction: false
    });

    assert.deepStrictEqual(
        vmBpi.visibleOptions.map(o => o.id),
        ['header-liquid', 'account-group-bpi', 'acc_bpi_personal']
    );
    assert.strictEqual(vmBpi.selectableItems.length, 1);
    assert.strictEqual(vmBpi.selectableItems[0].option?.id, 'acc_bpi_personal');
    // Selected option ('acc_gcash') is filtered out -> selectedSelectableIndex === -1
    assert.strictEqual(vmBpi.selectedSelectableIndex, -1);

    // Depth boundary: standalone depth-0 option 'Cash on Hand' after depth-1 subheader '── BPI ──'
    // must NOT falsely keep '── BPI ──' alive.
    const vmCash = computeComboboxViewModel({
        options: ACCOUNT_OPTIONS,
        value: '',
        inputValue: 'hand',
        isFiltering: true,
        hasCreateAction: false
    });

    assert.deepStrictEqual(
        vmCash.visibleOptions.map(o => o.id),
        ['header-liquid', 'acc_cash']
    );

    // Sublabel match works too
    const vmCredit = computeComboboxViewModel({
        options: ACCOUNT_OPTIONS,
        value: '',
        inputValue: 'credit card',
        isFiltering: true,
        hasCreateAction: false
    });

    assert.deepStrictEqual(
        vmCredit.visibleOptions.map(o => o.id),
        ['header-liabilities', 'account-group-ub', 'acc_ub_miles']
    );

    // Filtering with whitespace-only query returns full list
    const vmBlank = computeComboboxViewModel({
        options: ACCOUNT_OPTIONS,
        value: 'acc_gcash',
        inputValue: '   ',
        isFiltering: true,
        hasCreateAction: true
    });
    assert.strictEqual(vmBlank.visibleOptions.length, ACCOUNT_OPTIONS.length);
    assert.strictEqual(vmBlank.showCreateAction, false);
});

test('3. Create Action Suppression in Browse Mode: suppressed when !isFiltering even for unmatched custom value', () => {
    const brokerOptions = [
        { id: 'COL Financial', label: 'COL Financial' },
        { id: 'Pag-IBIG MP2', label: 'Pag-IBIG MP2' }
    ];

    const browseVm = computeComboboxViewModel({
        options: brokerOptions,
        value: 'Legacy Broker',
        inputValue: 'Legacy Broker',
        isFiltering: false,
        hasCreateAction: true
    });

    assert.strictEqual(browseVm.selectedOption, null);
    assert.strictEqual(browseVm.displayValue, 'Legacy Broker');
    assert.strictEqual(browseVm.showCreateAction, false);
    assert.strictEqual(browseVm.visibleOptions.length, 2);
    assert.strictEqual(browseVm.selectableItems[0].type, 'option');

    const searchVm = computeComboboxViewModel({
        options: brokerOptions,
        value: 'Legacy Broker',
        inputValue: 'New Broker',
        isFiltering: true,
        hasCreateAction: true
    });

    assert.strictEqual(searchVm.showCreateAction, true);
    assert.strictEqual(searchVm.selectableItems.length, 1);
    assert.strictEqual(searchVm.selectableItems[0].type, 'create');
});

test('4. Exact Match Suppression: trimmed case-insensitive match suppresses + Create in Search Mode', () => {
    const vm = computeComboboxViewModel({
        options: ACCOUNT_OPTIONS,
        value: '',
        inputValue: '  gcash  ',
        isFiltering: true,
        hasCreateAction: true
    });

    assert.strictEqual(vm.exactMatch?.id, 'acc_gcash');
    assert.strictEqual(vm.showCreateAction, false);
    assert.deepStrictEqual(vm.visibleOptions.map(o => o.id), ['header-liquid', 'acc_gcash']);
});

test('5. Empty-String Root Option (id: ""): placeholder preserved when value === "" and root option remains selectable', () => {
    const parentCategoryOptions = [
        { id: '', label: '── None (Make Top-Level Root) ──' },
        { id: 'cat_food', label: 'Food' },
        { id: 'cat_transport', label: 'Transportation' }
    ];

    const emptyVm = computeComboboxViewModel({
        options: parentCategoryOptions,
        value: '',
        inputValue: '',
        isFiltering: false,
        hasCreateAction: false
    });

    assert.strictEqual(emptyVm.selectedOption, null);
    assert.strictEqual(emptyVm.displayValue, '');
    assert.strictEqual(emptyVm.visibleOptions.length, 3);
    assert.strictEqual(emptyVm.selectableIndexById.get(''), 0);
    assert.strictEqual(emptyVm.selectedSelectableIndex, 0);

    const childVm = computeComboboxViewModel({
        options: parentCategoryOptions,
        value: 'cat_food',
        inputValue: 'Food',
        isFiltering: false,
        hasCreateAction: false
    });

    assert.strictEqual(childVm.selectedOption?.id, 'cat_food');
    assert.strictEqual(childVm.displayValue, 'Food');
    assert.strictEqual(childVm.visibleOptions[0].id, '');
    assert.strictEqual(childVm.selectableIndexById.get(''), 0);
    assert.strictEqual(childVm.selectedSelectableIndex, 1);
});

test('6. Keyboard Navigation (computeNextHighlightIndex): starts from active selection in Browse Mode and wraps edges', () => {
    // Browse mode, unhighlighted initially, active selection at index 2
    assert.strictEqual(
        computeNextHighlightIndex({
            direction: 'down',
            highlightedIndex: -1,
            selectableCount: 5,
            selectedSelectableIndex: 2,
            isFiltering: false
        }),
        3
    );
    assert.strictEqual(
        computeNextHighlightIndex({
            direction: 'up',
            highlightedIndex: -1,
            selectableCount: 5,
            selectedSelectableIndex: 2,
            isFiltering: false
        }),
        1
    );

    // Browse mode wrap from ends when starting from selectedSelectableIndex
    assert.strictEqual(
        computeNextHighlightIndex({
            direction: 'down',
            highlightedIndex: -1,
            selectableCount: 5,
            selectedSelectableIndex: 4,
            isFiltering: false
        }),
        0
    );
    assert.strictEqual(
        computeNextHighlightIndex({
            direction: 'up',
            highlightedIndex: -1,
            selectableCount: 5,
            selectedSelectableIndex: 0,
            isFiltering: false
        }),
        4
    );

    // Standard wrap from highlighted edges
    assert.strictEqual(
        computeNextHighlightIndex({
            direction: 'down',
            highlightedIndex: 4,
            selectableCount: 5,
            selectedSelectableIndex: 1,
            isFiltering: false
        }),
        0
    );
    assert.strictEqual(
        computeNextHighlightIndex({
            direction: 'up',
            highlightedIndex: 0,
            selectableCount: 5,
            selectedSelectableIndex: 1,
            isFiltering: false
        }),
        4
    );

    // Search mode or no selection starts at 0 (down) or last (up)
    assert.strictEqual(
        computeNextHighlightIndex({
            direction: 'down',
            highlightedIndex: -1,
            selectableCount: 5,
            selectedSelectableIndex: 2,
            isFiltering: true
        }),
        0
    );
    assert.strictEqual(
        computeNextHighlightIndex({
            direction: 'up',
            highlightedIndex: -1,
            selectableCount: 5,
            selectedSelectableIndex: -1,
            isFiltering: false
        }),
        4
    );

    // Empty selectable list returns -1
    assert.strictEqual(
        computeNextHighlightIndex({
            direction: 'down',
            highlightedIndex: -1,
            selectableCount: 0,
            selectedSelectableIndex: -1,
            isFiltering: false
        }),
        -1
    );
});

test('7. Custom Label Formatting: trims, collapses whitespace, capitalizes lowercase words, and preserves acronyms/mixed-case', () => {
    assert.strictEqual(
        formatCustomComboboxLabel('  BDO   unibank  PayPal '),
        'BDO Unibank PayPal'
    );
    assert.strictEqual(
        formatCustomComboboxLabel('  ibkr  gotrade   petty   cash '),
        'Ibkr Gotrade Petty Cash'
    );
    assert.strictEqual(formatCustomComboboxLabel('  IBKR   GoTrade   petty   cash '), 'IBKR GoTrade Petty Cash');
    assert.strictEqual(formatCustomComboboxLabel('   '), '');
});

test('8. Ancestor Path Preservation & Search Matching (AGE-41)', () => {
    const categoryOptions = [
        { id: 'cat_food', label: 'Food & Dining', depth: 0, color: '#ff7b72' },
        {
            id: 'cat_rest',
            label: 'Restaurants',
            ancestorPath: 'Food & Dining',
            depth: 1,
            color: '#ffa657'
        },
        {
            id: 'cat_coffee',
            label: 'Coffee',
            ancestorPath: 'Food & Dining > Restaurants',
            depth: 2,
            color: '#d29922'
        },
        { id: 'cat_trans', label: 'Transportation', depth: 0, color: '#58a6ff' }
    ];

    const browseVm = computeComboboxViewModel({
        options: categoryOptions,
        value: 'cat_coffee',
        inputValue: 'Coffee',
        isFiltering: false,
        hasCreateAction: true
    });
    assert.strictEqual(browseVm.selectedOption?.id, 'cat_coffee');
    assert.strictEqual(browseVm.selectedOption?.ancestorPath, 'Food & Dining > Restaurants');
    assert.strictEqual(browseVm.displayValue, 'Coffee');
    assert.strictEqual(browseVm.visibleOptions.length, 4);

    // Search mode matches ancestorPath even when sublabel is omitted
    const searchVm = computeComboboxViewModel({
        options: categoryOptions,
        value: 'cat_coffee',
        inputValue: 'restaurants',
        isFiltering: true,
        hasCreateAction: true
    });
    assert.deepStrictEqual(
        searchVm.visibleOptions.map(o => o.id),
        ['cat_rest', 'cat_coffee']
    );

    const searchByAncestorArrow = computeComboboxViewModel({
        options: categoryOptions,
        value: '',
        inputValue: 'food & dining > restaurants',
        isFiltering: true,
        hasCreateAction: false
    });
    assert.deepStrictEqual(
        searchByAncestorArrow.visibleOptions.map(o => o.id),
        ['cat_coffee']
    );
});

