import type { Category, AccountingElement } from '../firebase/categories';

export interface CategoryNode {
    category: Category;
    id: string;
    name: string;
    depth: number;
    fullPath: string;
    children: CategoryNode[];
}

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
 * Builds a hierarchical tree from a flat list of categories using the adjacency list pattern.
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
 * Flattens a category tree using pre-order traversal (Parent followed immediately by its children).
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
 * Validates if setting `targetParentId` as the parent of `categoryId` would create a circular loop.
 *
 * A cycle occurs if:
 * 1. categoryId === targetParentId (self-parenting)
 * 2. targetParentId is already a descendant of categoryId (e.g. A is parent of B, trying to make B parent of A).
 */
export function detectCycle(
    categoryId: string,
    targetParentId: string | null | undefined,
    categories: Category[]
): boolean {
    if (!targetParentId || !categoryId) return false;
    if (categoryId === targetParentId) return true;

    // Build children lookup
    const childrenByParent = new Map<string, string[]>();
    for (const cat of categories) {
        if (cat.id && cat.parentCategoryId) {
            const list = childrenByParent.get(cat.parentCategoryId) || [];
            list.push(cat.id);
            childrenByParent.set(cat.parentCategoryId, list);
        }
    }

    // Traverse all descendants of categoryId to see if targetParentId is among them
    const visited = new Set<string>();
    const queue = [categoryId];

    while (queue.length > 0) {
        const current = queue.shift()!;
        if (visited.has(current)) continue;
        visited.add(current);

        const children = childrenByParent.get(current) || [];
        for (const childId of children) {
            if (childId === targetParentId) {
                return true; // Target parent is a descendant -> cycle!
            }
            queue.push(childId);
        }
    }

    return false;
}

/**
 * Returns all descendant IDs (children, grandchildren, etc.) for a given category.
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
 * Resolves the full breadcrumb path string for a category ID (e.g. "Food & Dining > Restaurants > Coffee").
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
