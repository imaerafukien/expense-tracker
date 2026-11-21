/**
 * @purpose TDD unit tests for hierarchical category tree path resolution, cycle/orphan safety,
 *          unambiguous legacy name/fullPath fallback, synthetic category guards, and FormulaBar
 *          category branch search & descendant filtering (AGE-41).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    getCategoryFullPath,
    getDescendantCategoryIds,
    isSyntheticCategoryLabel,
    resolveCategoryHierarchyPath,
    matchCategorySearchBranches,
    matchesCategoryBranchFilter,
    matchesCategorySearchQuery
} from '../src/utils/categoryTree.ts';

const SAMPLE_CATEGORIES = [
    { id: 'cat_food', userId: 'u1', name: 'Food & Dining', type: 'expense', color: '#ff7b72', parentCategoryId: null },
    { id: 'cat_rest', userId: 'u1', name: 'Restaurants', type: 'expense', color: '#ffa657', parentCategoryId: 'cat_food' },
    { id: 'cat_coffee', userId: 'u1', name: 'Coffee', type: 'expense', color: '#d29922', parentCategoryId: 'cat_rest' },
    { id: 'cat_trans', userId: 'u1', name: 'Transportation', type: 'expense', color: '#58a6ff', parentCategoryId: null },
    { id: 'cat_personal', userId: 'u1', name: 'Personal', type: 'expense', color: '#a5b4fc', parentCategoryId: null },
    { id: 'cat_personal_other', userId: 'u1', name: 'Other', type: 'expense', color: '#8b949e', parentCategoryId: 'cat_personal' },
    { id: 'cat_work', userId: 'u1', name: 'Work', type: 'expense', color: '#79c0ff', parentCategoryId: null },
    { id: 'cat_work_other', userId: 'u1', name: 'Other', type: 'expense', color: '#6e7681', parentCategoryId: 'cat_work' },
    { id: 'cat_side_hustle', userId: 'u1', name: 'Side Hustle', type: 'income', color: '#3fb950', parentCategoryId: null },
    { id: 'cat_income_coffee', userId: 'u1', name: 'Coffee', type: 'income', color: '#56d364', parentCategoryId: 'cat_side_hustle' }
];

test('1. Multi-Level Hierarchy Resolution (resolveCategoryHierarchyPath & getCategoryFullPath)', () => {
    const nested = resolveCategoryHierarchyPath({
        categoryId: 'cat_coffee',
        categories: SAMPLE_CATEGORIES
    });
    assert.strictEqual(nested.matchedCategory?.id, 'cat_coffee');
    assert.deepStrictEqual(nested.ancestors, ['Food & Dining', 'Restaurants']);
    assert.strictEqual(nested.ancestorPath, 'Food & Dining > Restaurants');
    assert.strictEqual(nested.leaf, 'Coffee');
    assert.strictEqual(nested.fullPath, 'Food & Dining > Restaurants > Coffee');
    assert.strictEqual(getCategoryFullPath('cat_coffee', SAMPLE_CATEGORIES), 'Food & Dining > Restaurants > Coffee');

    const root = resolveCategoryHierarchyPath({
        categoryId: 'cat_trans',
        categories: SAMPLE_CATEGORIES
    });
    assert.strictEqual(root.matchedCategory?.id, 'cat_trans');
    assert.deepStrictEqual(root.ancestors, []);
    assert.strictEqual(root.ancestorPath, '');
    assert.strictEqual(root.leaf, 'Transportation');
    assert.strictEqual(root.fullPath, 'Transportation');
    assert.strictEqual(getCategoryFullPath('cat_trans', SAMPLE_CATEGORIES), 'Transportation');

    // Accepts minimal CategoryHierarchyRef[] without userId or type
    const minimalRefs = [
        { id: 'r1', name: 'Parent' },
        { id: 'r2', name: 'Child', parentCategoryId: 'r1' }
    ];
    assert.strictEqual(getCategoryFullPath('r2', minimalRefs), 'Parent > Child');
    assert.deepStrictEqual(getDescendantCategoryIds('r1', minimalRefs), ['r2']);
});

test('2. Cycle Detection & Orphan Parent Safety', () => {
    const corruptCategories = [
        { id: 'cyc_a', name: 'Cycle A', type: 'expense', parentCategoryId: 'cyc_b' },
        { id: 'cyc_b', name: 'Cycle B', type: 'expense', parentCategoryId: 'cyc_a' },
        { id: 'self_c', name: 'Self C', type: 'expense', parentCategoryId: 'self_c' },
        { id: 'orphan_d', name: 'Orphan D', type: 'expense', parentCategoryId: 'missing_parent_999' }
    ];

    const start = performance.now();
    const resA = resolveCategoryHierarchyPath({ categoryId: 'cyc_a', categories: corruptCategories });
    const fullPathA = getCategoryFullPath('cyc_a', corruptCategories);
    const resSelf = resolveCategoryHierarchyPath({ categoryId: 'self_c', categories: corruptCategories });
    const resOrphan = resolveCategoryHierarchyPath({ categoryId: 'orphan_d', categories: corruptCategories });
    const elapsedMs = performance.now() - start;

    assert.ok(elapsedMs < 50, `Expected cycle/orphan resolution under 50ms, got ${elapsedMs.toFixed(2)}ms`);
    assert.deepStrictEqual(resA.ancestors, ['Cycle B']);
    assert.strictEqual(resA.leaf, 'Cycle A');
    assert.strictEqual(resA.fullPath, 'Cycle B > Cycle A');
    assert.strictEqual(fullPathA, 'Cycle B > Cycle A');

    assert.deepStrictEqual(resSelf.ancestors, []);
    assert.strictEqual(resSelf.leaf, 'Self C');
    assert.strictEqual(resSelf.fullPath, 'Self C');

    assert.deepStrictEqual(resOrphan.ancestors, []);
    assert.strictEqual(resOrphan.leaf, 'Orphan D');
    assert.strictEqual(resOrphan.fullPath, 'Orphan D');
});

test('3. Legacy Name-Only, Stale categoryId, Exact fullPath, & Ambiguous Same-Leaf Protection (Decision 3A)', () => {
    // Stale/deleted categoryId falls back to trimmed case-insensitive preferredType-scoped unique name
    const staleIdRes = resolveCategoryHierarchyPath({
        categoryId: 'deleted_99',
        categoryName: '  coffee  ',
        preferredType: 'expense',
        categories: SAMPLE_CATEGORIES
    });
    assert.strictEqual(staleIdRes.matchedCategory?.id, 'cat_coffee');
    assert.deepStrictEqual(staleIdRes.ancestors, ['Food & Dining', 'Restaurants']);
    assert.strictEqual(staleIdRes.fullPath, 'Food & Dining > Restaurants > Coffee');

    // preferredType: 'income' selects Side Hustle > Coffee instead of Food & Dining > Restaurants > Coffee
    const incomeCoffeeRes = resolveCategoryHierarchyPath({
        categoryName: 'coffee',
        preferredType: 'income',
        categories: SAMPLE_CATEGORIES
    });
    assert.strictEqual(incomeCoffeeRes.matchedCategory?.id, 'cat_income_coffee');
    assert.deepStrictEqual(incomeCoffeeRes.ancestors, ['Side Hustle']);

    // Exact fullPath string resolves uniquely even without categoryId
    const fullPathRes = resolveCategoryHierarchyPath({
        categoryName: 'Food & Dining > Restaurants > Coffee',
        preferredType: 'expense',
        categories: SAMPLE_CATEGORIES
    });
    assert.strictEqual(fullPathRes.matchedCategory?.id, 'cat_coffee');
    assert.strictEqual(fullPathRes.leaf, 'Coffee');
    assert.deepStrictEqual(fullPathRes.ancestors, ['Food & Dining', 'Restaurants']);

    // Ambiguous leaf name ('Other' under Personal and Work) never guesses a parent
    const ambiguousRes = resolveCategoryHierarchyPath({
        categoryName: 'Other',
        preferredType: 'expense',
        categories: SAMPLE_CATEGORIES
    });
    assert.strictEqual(ambiguousRes.matchedCategory, undefined);
    assert.deepStrictEqual(ambiguousRes.ancestors, []);
    assert.strictEqual(ambiguousRes.ancestorPath, '');
    assert.strictEqual(ambiguousRes.leaf, 'Other');
    assert.strictEqual(ambiguousRes.fullPath, 'Other');

    // Synthetic system labels without categoryId never attach user tree ancestors
    const syntheticLabels = [
        'Transfer',
        'Debt / Receivable',
        'Debt Repayment',
        'Account Receivable',
        'Investments',
        'Subscription Escrow',
        'Split Expense',
        'Split Income'
    ];
    for (const label of syntheticLabels) {
        assert.strictEqual(isSyntheticCategoryLabel(label), true, `Expected ${label} to be synthetic`);
        const syntheticRes = resolveCategoryHierarchyPath({
            categoryName: label,
            preferredType: 'expense',
            categories: SAMPLE_CATEGORIES
        });
        assert.strictEqual(syntheticRes.matchedCategory, undefined);
        assert.deepStrictEqual(syntheticRes.ancestors, []);
        assert.strictEqual(syntheticRes.leaf, label);
    }
    assert.strictEqual(isSyntheticCategoryLabel('Coffee'), false);
});

test('4. FormulaBar Branch Search & Recursive Descendant Filtering', () => {
    const branchMatches = matchCategorySearchBranches('rest', SAMPLE_CATEGORIES);
    assert.deepStrictEqual(
        branchMatches.map(b => b.fullPath),
        ['Food & Dining > Restaurants', 'Food & Dining > Restaurants > Coffee']
    );

    const txDirectFood = { type: 'expense', categoryId: 'cat_food', category: 'Food & Dining' };
    const txGrandchildCoffee = { type: 'expense', categoryId: 'cat_coffee', category: 'Coffee' };
    const txLegacyCoffee = { type: 'expense', category: 'Coffee' };
    const txSplitOperatingCoffee = {
        type: 'expense',
        category: 'Split Expense',
        categorySplits: [
            { category: 'Transportation', categoryId: 'cat_trans', isReceivable: false },
            { category: 'Coffee', categoryId: 'cat_coffee', isReceivable: false }
        ]
    };
    const txSplitReceivableOnly = {
        type: 'expense',
        category: 'Transportation',
        categoryId: 'cat_trans',
        categorySplits: [
            { category: 'Transportation', categoryId: 'cat_trans', isReceivable: false },
            { category: 'Coffee', categoryId: 'cat_coffee', isReceivable: true }
        ]
    };
    const txAmbiguousOther = { type: 'expense', category: 'Other' };
    const txTransport = { type: 'expense', categoryId: 'cat_trans', category: 'Transportation' };
    const txTransfer = { type: 'transfer', category: 'Transfer' };

    assert.strictEqual(matchesCategoryBranchFilter(txDirectFood, 'cat_food', SAMPLE_CATEGORIES), true);
    assert.strictEqual(matchesCategoryBranchFilter(txGrandchildCoffee, 'cat_food', SAMPLE_CATEGORIES), true);
    assert.strictEqual(matchesCategoryBranchFilter(txLegacyCoffee, 'cat_food', SAMPLE_CATEGORIES), true);
    assert.strictEqual(matchesCategoryBranchFilter(txSplitOperatingCoffee, 'cat_food', SAMPLE_CATEGORIES), true);

    assert.strictEqual(matchesCategoryBranchFilter(txSplitReceivableOnly, 'cat_food', SAMPLE_CATEGORIES), false);
    assert.strictEqual(matchesCategoryBranchFilter(txAmbiguousOther, 'cat_personal', SAMPLE_CATEGORIES), false);
    assert.strictEqual(matchesCategoryBranchFilter(txTransport, 'cat_food', SAMPLE_CATEGORIES), false);
    assert.strictEqual(matchesCategoryBranchFilter(txTransfer, 'cat_food', SAMPLE_CATEGORIES), false);

    // Free-text hierarchy search matches ancestor labels even when tx.category only stores leaf
    assert.strictEqual(matchesCategorySearchQuery(txGrandchildCoffee, 'food & dining', SAMPLE_CATEGORIES), true);
    assert.strictEqual(matchesCategorySearchQuery(txGrandchildCoffee, 'restaurants', SAMPLE_CATEGORIES), true);
    assert.strictEqual(matchesCategorySearchQuery(txLegacyCoffee, 'restaurants > coffee', SAMPLE_CATEGORIES), true);
    assert.strictEqual(matchesCategorySearchQuery(txSplitOperatingCoffee, 'restaurants', SAMPLE_CATEGORIES), true);
    assert.strictEqual(matchesCategorySearchQuery(txSplitReceivableOnly, 'restaurants', SAMPLE_CATEGORIES), false);
});
