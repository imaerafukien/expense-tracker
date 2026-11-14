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
 * @purpose Validates if setting `targetParentId` as the parent of `categoryId` would create a circular loop.
 * Backwards-compatible wrapper around `wouldCreateCycle`.
 */
export function detectCycle(
    categoryId: string,
    targetParentId: string | null | undefined,
    categories: Category[]
): boolean {
    return wouldCreateCycle(categories, categoryId, targetParentId);
}

/**
 * @purpose Returns all descendant IDs (children, grandchildren, etc.) for a given category.
 * Used for referential integrity checks (e.g. preventing deletion if descendants have transactions).
 */
export function getDescendantCategoryIds(categoryId: string, categories: Category[]): string[] {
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
export function getCategoryFullPath(categoryId: string | undefined, categories: Category[]): string {
    if (!categoryId) return '';
    const catMap = new Map<string, Category>();
    for (const c of categories) {
        if (c.id) catMap.set(c.id, c);
    }

    const segments: string[] = [];
    let currentId: string | null | undefined = categoryId;
    const visited = new Set<string>();

    while (currentId && catMap.has(currentId) && !visited.has(currentId)) {
        visited.add(currentId);
        const cat: Category = catMap.get(currentId)!;
        segments.unshift(cat.name);
        currentId = cat.parentCategoryId;
    }

    return segments.join(' > ');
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

    // 1. Build lookup maps for categories
    const catById = new Map<string, Category>();
    const catByName = new Map<string, Category>();
    for (const c of categories) {
        if (c.id) catById.set(c.id, c);
        catByName.set(c.name.trim().toLowerCase(), c);
    }

    // 2. Accumulate direct spending by category ID or ad-hoc name
    const directAmountMap = new Map<string, number>();
    const adHocRoots = new Map<string, number>();
    let calculatedTotal = 0;

    for (const entry of entries) {
        if (!entry.amount || entry.amount <= 0) continue;
        calculatedTotal += entry.amount;

        const matched = (entry.categoryId ? catById.get(entry.categoryId) : undefined)
            || catByName.get(entry.categoryName.trim().toLowerCase());

        if (matched) {
            const id = matched.id || matched.name;
            directAmountMap.set(id, (directAmountMap.get(id) || 0) + entry.amount);
        } else {
            const adHocName = entry.categoryName.trim() || (filterType === 'expense' ? 'General Expense' : 'General Revenue');
            adHocRoots.set(adHocName, (adHocRoots.get(adHocName) || 0) + entry.amount);
        }
    }

    const grandTotal = typeof options.totalSum === 'number' && options.totalSum > 0
        ? options.totalSum
        : calculatedTotal;

    // 3. Build category tree
    const tree = buildCategoryTree(categories, { filterType });

    // 4. Add any ad-hoc root categories that have spending
    for (const [name, amount] of adHocRoots.entries()) {
        tree.push({
            category: { name, type: filterType } as Category,
            id: `adhoc-${name}`,
            name,
            depth: 0,
            fullPath: name,
            children: []
        });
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

    const catById = new Map<string, Category>();
    const catByName = new Map<string, Category>();
    for (const c of categories) {
        if (c.id) catById.set(c.id, c);
        catByName.set(c.name.trim().toLowerCase(), c);
    }

    // Direct 12-month array by category ID or ad-hoc name
    const directMonthsMap = new Map<string, number[]>();
    const adHocRoots = new Map<string, number[]>();

    for (const entry of entries) {
        if (!entry.amount || entry.amount <= 0) continue;
        const m = entry.month;
        if (m < 0 || m >= 12) continue;

        const matched = (entry.categoryId ? catById.get(entry.categoryId) : undefined)
            || catByName.get(entry.categoryName.trim().toLowerCase());

        if (matched) {
            const id = matched.id || matched.name;
            const arr = directMonthsMap.get(id) || Array(12).fill(0);
            arr[m] += entry.amount;
            directMonthsMap.set(id, arr);
        } else {
            const adHocName = entry.categoryName.trim() || (filterType === 'expense' ? 'General Expense' : 'General Revenue');
            const arr = adHocRoots.get(adHocName) || Array(12).fill(0);
            arr[m] += entry.amount;
            adHocRoots.set(adHocName, arr);
        }
    }

    const tree = buildCategoryTree(categories, { filterType });
    for (const [name, months] of adHocRoots.entries()) {
        tree.push({
            category: { name, type: filterType } as Category,
            id: `adhoc-${name}`,
            name,
            depth: 0,
            fullPath: name,
            children: []
        });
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
