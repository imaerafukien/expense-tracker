/**
 * @purpose Hierarchical Category Tree, Cycle Detection, and Roll-up Aggregation Engine.
 *          Transforms flat category entities into recursive tree structures, pre-order flattened lists,
 *          and hierarchical breakdown rows for annual matrices and P&L charts.
 *
 * @primitive CategoryTree (Domain: EXP)
 *
 * @invariant 1. Circular relationships between parent and child categories are strictly prevented via ancestor chain traversal.
 * @invariant 2. Roll-up totals of parent categories must equal the sum of direct child spending plus direct parent spending.
 *
 * @sideEffects Pure in-memory tree traversal and aggregation; zero database writes.
 *
 * @whyNot Nested Firestore subcollections: Flat category documents enable fast global querying and single-document mutations,
 *         while recursive tree construction in memory executes in sub-millisecond times without network waterfall latency.
 */

import type { Category, AccountingElement } from '../firebase/categories';

/**
 * @purpose Minimal structural category reference supporting hierarchy resolution, cycle-safe path building,
 *          and branch filtering without requiring full Firestore document metadata.
 */
export interface CategoryHierarchyRef {
    id?: string;
    name: string;
    type?: 'expense' | 'income';
    color?: string;
    parentCategoryId?: string | null;
}

/**
 * @purpose Structured result of resolving a category's ancestor chain and canonical leaf name.
 */
export interface CategoryHierarchyResolution<T extends CategoryHierarchyRef = CategoryHierarchyRef> {
    matchedCategory?: T;
    ancestors: string[];
    ancestorPath: string;
    leaf: string;
    fullPath: string;
}

/**
 * @purpose Input parameters for resolving a category hierarchy path by ID or safe unambiguous name/path fallback.
 */
export interface ResolveCategoryHierarchyParams<T extends CategoryHierarchyRef = CategoryHierarchyRef> {
    categoryId?: string | null;
    categoryName?: string | null;
    preferredType?: 'expense' | 'income';
    categories?: readonly T[];
}

/**
 * @purpose Structural transaction shape accepted by category branch and hierarchy search filters.
 */
export interface CategoryFilterableTransactionLike {
    type?: 'expense' | 'income' | 'transfer';
    category?: string;
    categoryId?: string;
    categorySplits?: ReadonlyArray<{
        category?: string;
        categoryId?: string;
        isReceivable?: boolean;
    }>;
    itemizedBreakdown?: ReadonlyArray<{
        name?: string;
        category?: string;
        categoryId?: string;
        assignedContactName?: string;
        isReceivable?: boolean;
    }>;
}

/**
 * @purpose Structural transaction shape accepted by the FormulaBar full-text and split-leg search matcher.
 */
export interface SearchableTransactionLike extends Omit<CategoryFilterableTransactionLike, 'categorySplits'> {
    merchant?: string;
    investmentHoldingName?: string;
    transactionDetails?: string;
    note?: string;
    account?: string;
    toAccount?: string;
    contactName?: string;
    paidByContactName?: string;
    amount: number;
    categorySplits?: ReadonlyArray<{
        category?: string;
        categoryId?: string;
        isReceivable?: boolean;
        transactionDetails?: string;
        notes?: string;
        contactName?: string;
        toAccount?: string;
    }>;
}

const SYNTHETIC_CATEGORY_LABELS = new Set<string>([
    'transfer',
    'debt / receivable',
    'debt repayment',
    'account receivable',
    'investments',
    'subscription escrow',
    'split expense',
    'split income'
]);

/**
 * @purpose Checks whether a category label is a system-generated non-tree synthetic label.
 * @primitive CategoryTree (Domain: EXP)
 * @sideEffects Pure evaluation; zero mutations.
 */
export function isSyntheticCategoryLabel(categoryName: string | null | undefined): boolean {
    if (!categoryName) return false;
    return SYNTHETIC_CATEGORY_LABELS.has(categoryName.trim().toLowerCase());
}

/**
 * @purpose Recursive tree node representing a category, its hierarchy depth, breadcrumb path, and child nodes.
 */
export interface CategoryNode {
    category: Category;
    id: string;
    name: string;
    depth: number;
    fullPath: string;
    children: CategoryNode[];
}

/**
 * @purpose Flattened category representation formatted for select dropdowns and indented tree lists.
 */
export interface FlattenedCategoryItem {
    category: Category;
    id: string;
    name: string;
    depth: number;
    fullPath: string;
    isLeaf: boolean;
    hasChildren: boolean;
}

/**
 * @purpose Builds a hierarchical tree from a flat list of categories using the adjacency list pattern.
 *
 * Each category's `parentCategoryId` points to its parent category.
 * If `parentCategoryId` is null, undefined, or points to a non-existent category, it is a root node.
 *
 * Supports arbitrary depth (0 to N levels).
 */
export function buildCategoryTree(
    categories: Category[],
    options?: {
        filterType?: 'expense' | 'income' | 'all';
        filterElement?: AccountingElement;
    }
): CategoryNode[] {
    // 1. Filter by type / element if requested
    let filtered = categories;
    if (options?.filterType && options.filterType !== 'all') {
        filtered = filtered.filter(c => c.type === options.filterType);
    }
    if (options?.filterElement) {
        filtered = filtered.filter(c => c.element === options.filterElement);
    }

    // 2. Map of all categories by ID
    const catMap = new Map<string, Category>();
    for (const cat of categories) {
        if (cat.id) {
            catMap.set(cat.id, cat);
        }
    }

    // 3. Group child categories by their parentCategoryId
    const childrenByParent = new Map<string, Category[]>();
    const rootCategories: Category[] = [];

    for (const cat of filtered) {
        const parentId = cat.parentCategoryId;
        // If parentId is set and exists in the category pool, it's a child.
        // Otherwise (or if parent was deleted), treat as root node.
        if (parentId && catMap.has(parentId)) {
            const list = childrenByParent.get(parentId) || [];
            list.push(cat);
            childrenByParent.set(parentId, list);
        } else {
            rootCategories.push(cat);
        }
    }

    // 4. Recursive tree node builder with cycle protection
    function createNode(
        cat: Category,
        depth: number,
        parentPath: string,
        visited: Set<string>
    ): CategoryNode {
        const catId = cat.id || cat.name;
        const currentPath = parentPath ? `${parentPath} > ${cat.name}` : cat.name;
        const nextVisited = new Set(visited);
        nextVisited.add(catId);

        const rawChildren = childrenByParent.get(catId) || [];
        // Prevent infinite loops in case of corrupt cyclical data
        const safeChildren = rawChildren.filter(c => !c.id || !nextVisited.has(c.id));
        safeChildren.sort((a, b) => a.name.localeCompare(b.name));

        const childNodes = safeChildren.map(child =>
            createNode(child, depth + 1, currentPath, nextVisited)
        );

        return {
            category: cat,
            id: catId,
            name: cat.name,
            depth,
            fullPath: currentPath,
            children: childNodes
        };
    }

    // Sort roots alphabetically
    rootCategories.sort((a, b) => a.name.localeCompare(b.name));

    return rootCategories.map(root => createNode(root, 0, '', new Set()));
}

/**
 * @purpose Flattens a category tree using pre-order traversal (Parent followed immediately by its children).
 *
 * This flattened list is ideal for:
 * - Rendering indented `<option>` elements in HTML `<select>` dropdowns.
 * - Rendering structured lists in Settings with visible nesting.
 */
export function flattenCategoryTree(tree: CategoryNode[]): FlattenedCategoryItem[] {
    const result: FlattenedCategoryItem[] = [];

    function traverse(node: CategoryNode) {
        const hasChildren = node.children.length > 0;
        result.push({
            category: node.category,
            id: node.id,
            name: node.name,
            depth: node.depth,
            fullPath: node.fullPath,
            isLeaf: !hasChildren,
            hasChildren
        });

        for (const child of node.children) {
            traverse(child);
        }
    }

    for (const root of tree) {
        traverse(root);
    }

    return result;
}

/**
 * @purpose Validates if setting `newParentId` as the parent of `categoryId` would create a circular loop.
 * Walks up the ancestor chain from the proposed `newParentId` — if `categoryId` is encountered, it is a cycle.
 *
 * A cycle occurs if:
 * 1. categoryId === newParentId (self-parenting)
 * 2. categoryId is an ancestor of newParentId (i.e. newParentId is already a descendant of categoryId).
 */
export function wouldCreateCycle(
    categories: Category[],
    categoryId: string,
    newParentId: string | null | undefined
): boolean {
    if (!newParentId || !categoryId) return false;
    if (newParentId === categoryId) return true;

    const catMap = new Map<string, Category>();
    for (const cat of categories) {
        if (cat.id) {
            catMap.set(cat.id, cat);
        }
    }

    let currentId: string | null | undefined = newParentId;
    const visited = new Set<string>();

    while (currentId) {
        if (currentId === categoryId) {
            return true;
        }
        if (visited.has(currentId)) {
            // Cycle detected in existing data chain, break to prevent infinite loop
            break;
        }
        visited.add(currentId);

        const parentCat = catMap.get(currentId);
        currentId = parentCat?.parentCategoryId;
    }

    return false;
}

/**
 * @purpose Returns all descendant IDs (children, grandchildren, etc.) for a given category.
 * Used for referential integrity checks (e.g. preventing deletion if descendants have transactions)
 * and recursive category branch filtering.
 */
export function getDescendantCategoryIds(categoryId: string, categories: readonly CategoryHierarchyRef[]): string[] {
    const descendants: string[] = [];
    const queue = [categoryId];
    const visited = new Set<string>();

    while (queue.length > 0) {
        const current = queue.shift()!;
        if (visited.has(current)) continue;
        visited.add(current);

        const children = categories.filter(c => c.parentCategoryId === current);
        for (const child of children) {
            if (child.id) {
                descendants.push(child.id);
                queue.push(child.id);
            }
        }
    }

    return descendants;
}

/**
 * @purpose Resolves the full breadcrumb path string for a category ID (e.g. "Food & Dining > Restaurants > Coffee").
 */
export function getCategoryFullPath(categoryId: string | undefined, categories: readonly CategoryHierarchyRef[]): string {
    if (!categoryId) return '';
    const catMap = new Map<string, CategoryHierarchyRef>();
    for (const c of categories) {
        if (c.id) catMap.set(c.id, c);
    }

    const segments: string[] = [];
    let currentId: string | null | undefined = categoryId;
    const visited = new Set<string>();

    while (currentId && catMap.has(currentId) && !visited.has(currentId)) {
        visited.add(currentId);
        const cat: CategoryHierarchyRef = catMap.get(currentId)!;
        segments.unshift(cat.name.trim() || cat.name);
        currentId = cat.parentCategoryId;
    }

    return segments.join(' > ');
}

/**
 * @purpose Resolves a category's complete Parent > ... > Leaf hierarchy chain with cycle protection,
 *          ID-first lookup, unambiguous preferredType-scoped name fallback, and exact fullPath matching.
 *
 * @primitive CategoryTree (Domain: EXP)
 * @invariant 1. Never enters an infinite loop on cyclical parentCategoryId data (guarded by visited Set).
 * @invariant 2. When categoryId is missing or stale, name fallback resolves a category ONLY when the trimmed
 *               case-insensitive match is unique within the candidate pool (never guesses between duplicate sibling leaf names).
 * @invariant 3. Synthetic non-tree labels (Transfer, Debt Repayment, Debt / Receivable, etc.) without a valid categoryId
 *               always return ancestors: [] and ancestorPath: ''.
 * @sideEffects Pure computation; zero mutations.
 */
export function resolveCategoryHierarchyPath<T extends CategoryHierarchyRef = CategoryHierarchyRef>(
    params: ResolveCategoryHierarchyParams<T>
): CategoryHierarchyResolution<T> {
    const allCats = params.categories ?? [];
    const catById = new Map<string, T>();
    for (const cat of allCats) {
        if (cat.id) {
            catById.set(cat.id, cat);
        }
    }

    const buildChain = (target: T): string[] => {
        const segments: string[] = [target.name.trim() || target.name];
        const visited = new Set<string>();
        if (target.id) {
            visited.add(target.id);
        }

        let currentParentId = target.parentCategoryId;
        while (currentParentId && catById.has(currentParentId) && !visited.has(currentParentId)) {
            visited.add(currentParentId);
            const parentCat: T = catById.get(currentParentId)!;
            segments.unshift(parentCat.name.trim() || parentCat.name);
            currentParentId = parentCat.parentCategoryId;
        }
        return segments;
    };

    const cleanId = params.categoryId?.trim() || '';
    const rawName = params.categoryName?.trim() || '';

    let matchedCategory: T | undefined;
    if (cleanId && catById.has(cleanId)) {
        matchedCategory = catById.get(cleanId);
    }

    if (!matchedCategory && rawName && !isSyntheticCategoryLabel(rawName)) {
        const resolveUnambiguousInPool = (
            pool: readonly T[]
        ): { status: 'matched'; category: T } | { status: 'ambiguous' } | { status: 'none' } => {
            const normName = rawName.toLowerCase();
            if (rawName.includes('>')) {
                const normPath = rawName
                    .split('>')
                    .map(s => s.trim())
                    .filter(Boolean)
                    .join(' > ')
                    .toLowerCase();
                if (normPath) {
                    const pathMatches = pool.filter(c => buildChain(c).join(' > ').toLowerCase() === normPath);
                    if (pathMatches.length === 1) {
                        return { status: 'matched', category: pathMatches[0] };
                    }
                    if (pathMatches.length > 1) {
                        return { status: 'ambiguous' };
                    }
                }
            }

            const nameMatches = pool.filter(c => c.name.trim().toLowerCase() === normName);
            if (nameMatches.length === 1) {
                return { status: 'matched', category: nameMatches[0] };
            }
            if (nameMatches.length > 1) {
                return { status: 'ambiguous' };
            }
            return { status: 'none' };
        };

        if (params.preferredType) {
            const typedPool = allCats.filter(c => !c.type || c.type === params.preferredType);
            const typedResult = resolveUnambiguousInPool(typedPool);
            if (typedResult.status === 'matched') {
                matchedCategory = typedResult.category;
            } else if (typedResult.status === 'none') {
                const fallbackResult = resolveUnambiguousInPool(allCats);
                if (fallbackResult.status === 'matched') {
                    matchedCategory = fallbackResult.category;
                }
            }
        } else {
            const result = resolveUnambiguousInPool(allCats);
            if (result.status === 'matched') {
                matchedCategory = result.category;
            }
        }
    }

    if (matchedCategory) {
        const chain = buildChain(matchedCategory);
        const leaf = chain[chain.length - 1] || matchedCategory.name.trim();
        const ancestors = chain.slice(0, -1);
        return {
            matchedCategory,
            ancestors,
            ancestorPath: ancestors.join(' > '),
            leaf,
            fullPath: chain.join(' > ')
        };
    }

    return {
        matchedCategory: undefined,
        ancestors: [],
        ancestorPath: '',
        leaf: rawName,
        fullPath: rawName
    };
}

/**
 * @purpose Returns flattened hierarchical category nodes matching a search query against either
 *          the leaf name or the full Parent > ... > Leaf path, ordered in pre-order tree traversal.
 *
 * @primitive CategoryTree (Domain: EXP)
 * @sideEffects Pure computation; zero mutations.
 */
export function matchCategorySearchBranches(
    query: string,
    categories: Category[]
): FlattenedCategoryItem[] {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed || categories.length === 0) return [];
    const normQuery = trimmed.replace(/\s*>\s*/g, ' > ');
    const flattened = flattenCategoryTree(buildCategoryTree(categories));
    return flattened.filter((item) => {
        const nameLower = item.name.toLowerCase();
        const pathLower = item.fullPath.toLowerCase();
        return (
            nameLower.includes(trimmed) ||
            pathLower.includes(trimmed) ||
            pathLower.includes(normQuery)
        );
    });
}

/**
 * @purpose Determines whether a transaction (or any of its non-receivable operating splits) belongs
 *          to the selected category branch or any of its descendants.
 *
 * @primitive CategoryTree (Domain: EXP)
 * @invariant Uses resolveCategoryHierarchyPath so ambiguous legacy leaf names never match a guessed branch.
 * @sideEffects Pure evaluation; zero mutations.
 */
export function matchesCategoryBranchFilter(
    tx: CategoryFilterableTransactionLike,
    branchCategoryId: string | null | undefined,
    categories: readonly CategoryHierarchyRef[]
): boolean {
    const cleanBranchId = branchCategoryId?.trim();
    if (!cleanBranchId) return true;
    if (tx.type === 'transfer') return false;

    const allowedIds = new Set<string>([
        cleanBranchId,
        ...getDescendantCategoryIds(cleanBranchId, categories)
    ]);
    const preferredType = tx.type === 'income' ? 'income' : tx.type === 'expense' ? 'expense' : undefined;

    const primaryResolved = resolveCategoryHierarchyPath({
        categoryId: tx.categoryId,
        categoryName: tx.category,
        preferredType,
        categories
    });
    if (primaryResolved.matchedCategory?.id && allowedIds.has(primaryResolved.matchedCategory.id)) {
        return true;
    }

    if (tx.categorySplits && tx.categorySplits.length > 0) {
        for (const split of tx.categorySplits) {
            if (split.isReceivable) continue;
            const splitResolved = resolveCategoryHierarchyPath({
                categoryId: split.categoryId,
                categoryName: split.category,
                preferredType,
                categories
            });
            if (splitResolved.matchedCategory?.id && allowedIds.has(splitResolved.matchedCategory.id)) {
                return true;
            }
        }
    } else if (tx.itemizedBreakdown && tx.itemizedBreakdown.length > 0) {
        for (const item of tx.itemizedBreakdown) {
            if (item.isReceivable) continue;
            const itemResolved = resolveCategoryHierarchyPath({
                categoryId: item.categoryId,
                categoryName: item.category,
                preferredType,
                categories
            });
            if (itemResolved.matchedCategory?.id && allowedIds.has(itemResolved.matchedCategory.id)) {
                return true;
            }
        }
    }

    return false;
}

/**
 * @purpose Checks whether a free-text search query matches a transaction's resolved full category path
 *          (Parent > ... > Leaf) or any of its non-receivable split category paths.
 *
 * @primitive CategoryTree (Domain: EXP)
 * @sideEffects Pure evaluation; zero mutations.
 */
export function matchesCategorySearchQuery(
    tx: CategoryFilterableTransactionLike,
    query: string,
    categories: readonly CategoryHierarchyRef[]
): boolean {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const normQ = q.replace(/\s*>\s*/g, ' > ');

    if (tx.category && tx.category.toLowerCase().includes(q)) {
        return true;
    }
    if (tx.type === 'transfer') {
        return 'transfer'.includes(q);
    }

    const preferredType = tx.type === 'income' ? 'income' : tx.type === 'expense' ? 'expense' : undefined;
    const primaryResolved = resolveCategoryHierarchyPath({
        categoryId: tx.categoryId,
        categoryName: tx.category,
        preferredType,
        categories
    });
    if (
        primaryResolved.fullPath.toLowerCase().includes(q) ||
        primaryResolved.fullPath.toLowerCase().includes(normQ)
    ) {
        return true;
    }

    if (tx.categorySplits && tx.categorySplits.length > 0) {
        for (const split of tx.categorySplits) {
            if (split.isReceivable) continue;
            const splitResolved = resolveCategoryHierarchyPath({
                categoryId: split.categoryId,
                categoryName: split.category,
                preferredType,
                categories
            });
            if (
                splitResolved.fullPath.toLowerCase().includes(q) ||
                splitResolved.fullPath.toLowerCase().includes(normQ)
            ) {
                return true;
            }
        }
    } else if (tx.itemizedBreakdown && tx.itemizedBreakdown.length > 0) {
        for (const item of tx.itemizedBreakdown) {
            if (item.isReceivable) continue;
            const itemResolved = resolveCategoryHierarchyPath({
                categoryId: item.categoryId,
                categoryName: item.category,
                preferredType,
                categories
            });
            if (
                itemResolved.fullPath.toLowerCase().includes(q) ||
                itemResolved.fullPath.toLowerCase().includes(normQ)
            ) {
                return true;
            }
        }
    }

    return false;
}

/**
 * @purpose Checks whether a FormulaBar search query matches a transaction's parent metadata,
 *          resolved category hierarchy (via matchesCategorySearchQuery), or any split leg's
 *          transactionDetails, notes, contactName, or destination account.
 *
 * @primitive CategoryTree (Domain: EXP)
 * @invariant Preserves matchesCategorySearchQuery() semantics untouched for category-only predicates.
 * @sideEffects Pure evaluation; zero mutations.
 */
export function matchesTransactionSearchQuery(
    tx: SearchableTransactionLike,
    query: string,
    categories: readonly CategoryHierarchyRef[]
): boolean {
    const q = query.trim().toLowerCase();
    if (!q) return true;

    if (
        (tx.merchant && tx.merchant.toLowerCase().includes(q)) ||
        (tx.investmentHoldingName && tx.investmentHoldingName.toLowerCase().includes(q)) ||
        (tx.transactionDetails && tx.transactionDetails.toLowerCase().includes(q)) ||
        (tx.note && tx.note.toLowerCase().includes(q)) ||
        (tx.account && tx.account.toLowerCase().includes(q)) ||
        (tx.toAccount && tx.toAccount.toLowerCase().includes(q)) ||
        (tx.contactName && tx.contactName.toLowerCase().includes(q)) ||
        (tx.paidByContactName && tx.paidByContactName.toLowerCase().includes(q)) ||
        (tx.category && tx.category.toLowerCase().includes(q)) ||
        tx.amount.toString().includes(q) ||
        matchesCategorySearchQuery(tx, query, categories)
    ) {
        return true;
    }

    if (tx.categorySplits && tx.categorySplits.length > 0) {
        for (const split of tx.categorySplits) {
            if (
                (split.transactionDetails && split.transactionDetails.toLowerCase().includes(q)) ||
                (split.notes && split.notes.toLowerCase().includes(q)) ||
                (split.contactName && split.contactName.toLowerCase().includes(q)) ||
                (split.toAccount && split.toAccount.toLowerCase().includes(q))
            ) {
                return true;
            }
        }
    } else if (tx.itemizedBreakdown && tx.itemizedBreakdown.length > 0) {
        for (const item of tx.itemizedBreakdown) {
            if (
                (item.name && item.name.toLowerCase().includes(q)) ||
                (item.category && item.category.toLowerCase().includes(q)) ||
                (item.assignedContactName && item.assignedContactName.toLowerCase().includes(q))
            ) {
                return true;
            }
        }
    }

    return false;
}

/**
 * @purpose Category spending entry input for hierarchical roll-up aggregations.
 */
export interface CategoryAmountEntry {
    categoryName: string;
    categoryId?: string;
    amount: number;
}

/**
 * @purpose Flattened category breakdown row for rendering hierarchically indented spending tables.
 */
export interface FlattenedBreakdownRow {
    id: string;
    name: string;
    displayName: string;
    depth: number;
    hasChildren: boolean;
    isDirectSubRow: boolean;
    amount: number;
    percentage: number;
    totalAmount: number;
    directAmount: number;
}

/**
 * @purpose Monthly spending entry input for 12-month annual overview matrix generation.
 */
export interface MatrixAmountEntry {
    categoryName: string;
    categoryId?: string;
    month: number; // 0-11
    amount: number;
}

/**
 * @purpose Flattened annual overview row displaying monthly spending array and roll-up total.
 */
export interface FlattenedMatrixRow {
    id: string;
    name: string;
    displayName: string;
    depth: number;
    hasChildren: boolean;
    isDirectSubRow: boolean;
    months: number[];
    total: number;
}

/**
 * @purpose Builds a strict type-scoped lookup index mapping category IDs to Category documents,
 *          preventing cross-type category IDs from matching and silently dropping spend.
 */
function buildTypedCategoryIndex(
    categories: Category[],
    filterType: 'expense' | 'income'
): Map<string, Category> {
    const typedById = new Map<string, Category>();
    for (const c of categories) {
        if (c.id && c.type === filterType) {
            typedById.set(c.id, c);
        }
    }
    return typedById;
}

/**
 * @purpose Routes an aggregated category amount entry either to a typed tree node by strict categoryId
 *          or to an ad-hoc root bucket (preserving synthetic labels and cross-type IDs without loss).
 */
function resolveCategoryBucket(
    entry: Pick<CategoryAmountEntry, 'categoryId' | 'categoryName'>,
    typedById: Map<string, Category>,
    filterType: 'expense' | 'income'
): { kind: 'tree'; id: string } | { kind: 'adhoc'; name: string } {
    const matched = entry.categoryId ? typedById.get(entry.categoryId) : undefined;
    if (matched) {
        return { kind: 'tree', id: matched.id || matched.name };
    }
    const name = entry.categoryName.trim() || (filterType === 'expense' ? 'General Expense' : 'General Revenue');
    return { kind: 'adhoc', name };
}

/**
 * @purpose Appends synthetic/unmatched ad-hoc root CategoryNode entries onto an existing category tree.
 */
function appendAdHocRootNodes(
    tree: CategoryNode[],
    names: Iterable<string>,
    filterType: 'expense' | 'income'
): void {
    for (const name of names) {
        tree.push({
            category: { name, type: filterType } as Category,
            id: `adhoc-${name}`,
            name,
            depth: 0,
            fullPath: name,
            children: []
        });
    }
}

/**
 * @purpose Takes a flat list of category documents and spending amounts, builds a hierarchical roll-up tree, and flattens into pre-order display rows.
 *
 * If a parent category has children AND also has direct spending (e.g. transactions logged directly
 * to the parent node), a sub-row `[Parent Name] (Direct)` is included so that direct spending is
 * visible and the child breakdown amounts strictly sum to the parent's total.
 */
export function buildHierarchicalCategoryBreakdown(
    categories: Category[],
    entries: CategoryAmountEntry[],
    options: {
        filterType: 'expense' | 'income';
        totalSum?: number;
    }
): FlattenedBreakdownRow[] {
    const { filterType } = options;

    // 1. Build strict type-scoped lookup index by categoryId
    const typedById = buildTypedCategoryIndex(categories, filterType);

    // 2. Accumulate direct spending by category ID or ad-hoc name
    const directAmountMap = new Map<string, number>();
    const adHocRoots = new Map<string, number>();
    let calculatedTotal = 0;

    for (const entry of entries) {
        if (!entry.amount || entry.amount <= 0) continue;
        calculatedTotal += entry.amount;

        const bucket = resolveCategoryBucket(entry, typedById, filterType);
        if (bucket.kind === 'tree') {
            directAmountMap.set(bucket.id, (directAmountMap.get(bucket.id) || 0) + entry.amount);
        } else {
            adHocRoots.set(bucket.name, (adHocRoots.get(bucket.name) || 0) + entry.amount);
        }
    }

    const grandTotal = typeof options.totalSum === 'number' && options.totalSum > 0
        ? options.totalSum
        : calculatedTotal;

    // 3. Build category tree & append ad-hoc roots
    const tree = buildCategoryTree(categories, { filterType });
    appendAdHocRootNodes(tree, adHocRoots.keys(), filterType);
    for (const [name, amount] of adHocRoots.entries()) {
        directAmountMap.set(`adhoc-${name}`, amount);
    }

    // 5. Recursive calculation of roll-up totals
    interface IntermediateNode {
        id: string;
        name: string;
        depth: number;
        directAmount: number;
        totalAmount: number;
        children: IntermediateNode[];
    }

    function processNode(node: CategoryNode): IntermediateNode | null {
        const directAmount = directAmountMap.get(node.id) || 0;
        const processedChildren: IntermediateNode[] = [];
        let childrenTotal = 0;

        for (const child of node.children) {
            const childResult = processNode(child);
            if (childResult && childResult.totalAmount > 0) {
                processedChildren.push(childResult);
                childrenTotal += childResult.totalAmount;
            }
        }

        const totalAmount = Math.round((directAmount + childrenTotal) * 100) / 100;
        if (totalAmount <= 0) {
            return null; // Exclude empty branches in this period
        }

        return {
            id: node.id,
            name: node.name,
            depth: node.depth,
            directAmount,
            totalAmount,
            children: processedChildren
        };
    }

    const processedRoots: IntermediateNode[] = [];
    for (const root of tree) {
        const res = processNode(root);
        if (res) processedRoots.push(res);
    }

    // Sort roots descending by totalAmount
    processedRoots.sort((a, b) => b.totalAmount - a.totalAmount);

    // 6. Flatten in pre-order traversal
    const rows: FlattenedBreakdownRow[] = [];

    function traverse(node: IntermediateNode) {
        const hasChildren = node.children.length > 0;
        const percentage = grandTotal > 0 ? (node.totalAmount / grandTotal) * 100 : 0;

        // Push parent/root row
        rows.push({
            id: node.id,
            name: node.name,
            displayName: node.name,
            depth: node.depth,
            hasChildren,
            isDirectSubRow: false,
            amount: node.totalAmount,
            percentage,
            totalAmount: node.totalAmount,
            directAmount: node.directAmount
        });

        if (hasChildren) {
            // Collect all sub-items to render under this node:
            // 1) Real child categories
            // 2) If node itself has directAmount > 0, a sub-row for its direct spending
            type SubItem =
                | { type: 'child'; node: IntermediateNode; amount: number }
                | { type: 'direct'; amount: number };

            const subItems: SubItem[] = node.children.map(child => ({
                type: 'child',
                node: child,
                amount: child.totalAmount
            }));

            if (node.directAmount > 0) {
                subItems.push({
                    type: 'direct',
                    amount: node.directAmount
                });
            }

            // Sort sub-items descending by amount
            subItems.sort((a, b) => b.amount - a.amount);

            for (const item of subItems) {
                if (item.type === 'child') {
                    traverse(item.node);
                } else {
                    const directPct = grandTotal > 0 ? (node.directAmount / grandTotal) * 100 : 0;
                    rows.push({
                        id: `${node.id}-direct`,
                        name: `${node.name} (Direct)`,
                        displayName: `${node.name} (Direct)`,
                        depth: node.depth + 1,
                        hasChildren: false,
                        isDirectSubRow: true,
                        amount: node.directAmount,
                        percentage: directPct,
                        totalAmount: node.directAmount,
                        directAmount: node.directAmount
                    });
                }
            }
        }
    }

    for (const root of processedRoots) {
        traverse(root);
    }

    return rows;
}

/**
 * @purpose Takes 12-month transaction entries and builds hierarchical rows for the annual overview matrix.
 * Parent categories roll up monthly spending from all child categories and direct transactions.
 */
export function buildHierarchicalMatrixRows(
    categories: Category[],
    entries: MatrixAmountEntry[],
    options: { filterType: 'expense' | 'income' }
): FlattenedMatrixRow[] {
    const { filterType } = options;

    const typedById = buildTypedCategoryIndex(categories, filterType);

    // Direct 12-month array by category ID or ad-hoc name
    const directMonthsMap = new Map<string, number[]>();
    const adHocRoots = new Map<string, number[]>();

    for (const entry of entries) {
        if (!entry.amount || entry.amount <= 0) continue;
        const m = entry.month;
        if (m < 0 || m >= 12) continue;

        const bucket = resolveCategoryBucket(entry, typedById, filterType);
        if (bucket.kind === 'tree') {
            const arr = directMonthsMap.get(bucket.id) || Array(12).fill(0);
            arr[m] += entry.amount;
            directMonthsMap.set(bucket.id, arr);
        } else {
            const arr = adHocRoots.get(bucket.name) || Array(12).fill(0);
            arr[m] += entry.amount;
            adHocRoots.set(bucket.name, arr);
        }
    }

    const tree = buildCategoryTree(categories, { filterType });
    appendAdHocRootNodes(tree, adHocRoots.keys(), filterType);
    for (const [name, months] of adHocRoots.entries()) {
        directMonthsMap.set(`adhoc-${name}`, months);
    }

    interface IntermediateMatrixNode {
        id: string;
        name: string;
        depth: number;
        directMonths: number[];
        directTotal: number;
        totalMonths: number[];
        total: number;
        children: IntermediateMatrixNode[];
    }

    function processNode(node: CategoryNode): IntermediateMatrixNode | null {
        const directMonths = directMonthsMap.get(node.id) || Array(12).fill(0);
        const directTotal = directMonths.reduce((sum, v) => sum + v, 0);

        const processedChildren: IntermediateMatrixNode[] = [];
        const sumMonths = [...directMonths];

        for (const child of node.children) {
            const childResult = processNode(child);
            if (childResult && childResult.total > 0) {
                processedChildren.push(childResult);
                for (let i = 0; i < 12; i++) {
                    sumMonths[i] += childResult.totalMonths[i];
                }
            }
        }

        const total = sumMonths.reduce((sum, v) => sum + v, 0);
        if (total <= 0) return null;

        return {
            id: node.id,
            name: node.name,
            depth: node.depth,
            directMonths,
            directTotal,
            totalMonths: sumMonths,
            total,
            children: processedChildren
        };
    }

    const processedRoots: IntermediateMatrixNode[] = [];
    for (const root of tree) {
        const res = processNode(root);
        if (res) processedRoots.push(res);
    }

    processedRoots.sort((a, b) => b.total - a.total);

    const rows: FlattenedMatrixRow[] = [];

    function traverse(node: IntermediateMatrixNode) {
        const hasChildren = node.children.length > 0;

        rows.push({
            id: node.id,
            name: node.name,
            displayName: node.name,
            depth: node.depth,
            hasChildren,
            isDirectSubRow: false,
            months: node.totalMonths,
            total: node.total
        });

        if (hasChildren) {
            type SubItem =
                | { type: 'child'; node: IntermediateMatrixNode; total: number }
                | { type: 'direct'; total: number };

            const subItems: SubItem[] = node.children.map(child => ({
                type: 'child',
                node: child,
                total: child.total
            }));

            if (node.directTotal > 0) {
                subItems.push({
                    type: 'direct',
                    total: node.directTotal
                });
            }

            subItems.sort((a, b) => b.total - a.total);

            for (const item of subItems) {
                if (item.type === 'child') {
                    traverse(item.node);
                } else {
                    rows.push({
                        id: `${node.id}-direct`,
                        name: `${node.name} (Direct)`,
                        displayName: `${node.name} (Direct)`,
                        depth: node.depth + 1,
                        hasChildren: false,
                        isDirectSubRow: true,
                        months: node.directMonths,
                        total: node.directTotal
                    });
                }
            }
        }
    }

    for (const root of processedRoots) {
        traverse(root);
    }

    return rows;
}
