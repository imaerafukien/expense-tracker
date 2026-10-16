import { z } from 'zod';
import { adminDb } from '../firebase.js';
import { Timestamp, FieldValue } from 'firebase-admin/firestore';
import { getUserUsageSummary } from '../usage.js';

// -----------------------------------------------------------------------------
// 1. ZOD VALIDATION SCHEMAS
// -----------------------------------------------------------------------------

export const GetCategoriesSchema = z.object({
    type: z.enum(['income', 'expense', 'all']).optional().default('all')
        .describe("Filter categories by type ('income', 'expense', or 'all').")
});

export const CreateCategorySchema = z.object({
    name: z.string().min(1)
        .describe("The name of the category to create (e.g. 'Freelance / Gig', 'Pet Care')."),
    type: z.enum(['income', 'expense'])
        .describe("The type of the category ('income' or 'expense')."),
    parentCategoryId: z.string().optional()
        .describe("Optional parent category ID to nest this category under.")
});

export const GetAccountsSchema = z.object({});

export const GetUsageSchema = z.object({});

export const AddTransactionSchema = z.object({
    type: z.enum(['income', 'expense', 'transfer'])
        .describe("The classification of the transaction."),
    amount: z.number()
        .describe("The monetary amount in PHP (positive number greater than 0)."),
    categoryId: z.string().optional()
        .describe("The unique ID of the matching category."),
    category: z.string().optional()
        .describe("The name of the category (e.g., 'Food & Dining')."),
    accountId: z.string().optional()
        .describe("The unique ID of the payment account or wallet."),
    account: z.string().optional()
        .describe("The name of the payment account (e.g., 'BPI Personal', 'GCash')."),
    toAccountId: z.string().optional()
        .describe("The unique ID of the destination account for transfers."),
    toAccount: z.string().optional()
        .describe("The name of the destination account for transfers (e.g., 'Maya')."),
    date: z.string()
        .describe("Transaction date in ISO 8601 format (YYYY-MM-DD)."),
    merchant: z.string().optional()
        .describe("Name of the merchant or store (e.g., 'Starbucks', 'Shell')."),
    note: z.string().optional()
        .describe("Optional notes or item breakdown description."),
    receiptUrl: z.string().optional()
        .describe("Cloud Storage URL of the attached receipt image."),
    itemizedBreakdown: z.array(
        z.object({
            name: z.string(),
            price: z.number(),
            proratedTotal: z.number().optional(),
            category: z.string().optional(),
            categoryId: z.string().optional()
        })
    ).optional().describe("Optional list of itemized receipt line items."),
    confirmed: z.boolean().optional()
        .describe("Set to true if user has explicitly confirmed this high-value transaction in the conversation.")
});

// -----------------------------------------------------------------------------
// 2. TOOL HANDLERS
// -----------------------------------------------------------------------------

interface CategoryDoc {
    id: string;
    name?: string;
    type?: string;
    icon?: string;
    color?: string;
    parentCategoryId?: string;
    parentCategoryName?: string;
    fullPath?: string;
    depth?: number;
    hasChildren?: boolean;
}

export interface AccountDoc {
    id: string;
    name?: string;
    type?: string;
    balance?: number;
    color?: string;
    parentAccountId?: string;
    parentAccountName?: string;
    fullName?: string;
    isParent?: boolean;
}

/**
 * Enriches a flat list of category documents with parent names, breadcrumb paths,
 * depth levels, and child indicators.
 */
export function enrichCategoriesWithHierarchy(rawCategories: CategoryDoc[]): CategoryDoc[] {
    const catMap = new Map<string, CategoryDoc>();
    const parentIdSet = new Set<string>();

    for (const c of rawCategories) {
        catMap.set(c.id, c);
        if (c.parentCategoryId) {
            parentIdSet.add(c.parentCategoryId);
        }
    }

    return rawCategories.map(cat => {
        const hasChildren = parentIdSet.has(cat.id);
        let parentCategoryName: string | undefined;

        // Traverse upwards to compute fullPath and depth
        const pathSegments: string[] = [cat.name || 'Unnamed'];
        let currentParentId = cat.parentCategoryId;
        let depth = 0;
        const visited = new Set<string>([cat.id]);

        while (currentParentId && catMap.has(currentParentId) && !visited.has(currentParentId)) {
            visited.add(currentParentId);
            const parent = catMap.get(currentParentId)!;
            pathSegments.unshift(parent.name || 'Unnamed');
            if (depth === 0) {
                parentCategoryName = parent.name;
            }
            depth++;
            currentParentId = parent.parentCategoryId;
        }

        const fullPath = pathSegments.join(' > ');

        return {
            ...cat,
            parentCategoryName,
            fullPath,
            depth,
            hasChildren: hasChildren || undefined
        };
    });
}

export async function handleGetCategories(userId: string, args: z.infer<typeof GetCategoriesSchema>) {
    const categoriesRef = adminDb.collection('users').doc(userId).collection('categories');
    const snapshot = await categoriesRef.orderBy('name', 'asc').get();

    if (snapshot.empty) {
        // Return standard defaults if none exist in user document
        return [
            { name: 'Food & Dining', type: 'expense' },
            { name: 'Transportation', type: 'expense' },
            { name: 'Housing & Rent', type: 'expense' },
            { name: 'Utilities & Bills', type: 'expense' },
            { name: 'Shopping & Leisure', type: 'expense' },
            { name: 'Salary / Income', type: 'income' },
            { name: 'Investments', type: 'income' },
        ];
    }

    const rawCategories: CategoryDoc[] = snapshot.docs.map(doc => ({
        id: doc.id,
        ...(doc.data() as Omit<CategoryDoc, 'id'>)
    }));

    const enriched = enrichCategoriesWithHierarchy(rawCategories);

    if (args.type && args.type !== 'all') {
        return enriched.filter(c => c.type === args.type);
    }

    return enriched;
}

/**
 * Formats a raw user-provided category name to clean Title Case,
 * handling slashes, ampersands, and spaces gracefully.
 * e.g. "freelance/gig" -> "Freelance / Gig", "food & dining" -> "Food & Dining"
 */
export function formatCategoryName(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return 'General';
    return trimmed
        .split('/')
        .map(part => part.trim().replace(/\b\w+/g, txt => txt.charAt(0).toUpperCase() + txt.slice(1).toLowerCase()))
        .join(' / ');
}

export async function handleCreateCategory(userId: string, args: z.infer<typeof CreateCategorySchema>) {
    const categoriesRef = adminDb.collection('users').doc(userId).collection('categories');
    const formattedName = formatCategoryName(args.name);

    // Check if category already exists
    const existingSnap = await categoriesRef.where('name', '==', formattedName).limit(1).get();
    if (!existingSnap.empty) {
        const existing = existingSnap.docs[0];
        return {
            id: existing.id,
            name: existing.data().name,
            type: existing.data().type,
            parentCategoryId: existing.data().parentCategoryId || undefined,
            created: false,
            message: `Category '${formattedName}' already exists.`
        };
    }

    const icon = args.type === 'income' ? 'DollarSign' : 'Tag';
    const color = args.type === 'income' ? '#10B981' : '#6366F1';
    const newDoc = await categoriesRef.add({
        userId,
        name: formattedName,
        type: args.type,
        parentCategoryId: args.parentCategoryId || null,
        icon,
        color,
        createdAt: Timestamp.now()
    });

    return {
        id: newDoc.id,
        name: formattedName,
        type: args.type,
        parentCategoryId: args.parentCategoryId || undefined,
        created: true,
        message: `Successfully created ${args.type} category '${formattedName}'.`
    };
}

/**
 * Enriches a flat list of account documents with parent bank group names,
 * composite display names (e.g. "BPI - Personal"), and parent flags.
 */
export function enrichAccountsWithHierarchy(rawAccounts: AccountDoc[]): AccountDoc[] {
    const accountMap = new Map<string, AccountDoc>();
    const parentIdSet = new Set<string>();

    for (const acc of rawAccounts) {
        accountMap.set(acc.id, acc);
        if (acc.parentAccountId) {
            parentIdSet.add(acc.parentAccountId);
        }
    }

    return rawAccounts.map(acc => {
        const isParent = parentIdSet.has(acc.id);
        let parentAccountName: string | undefined;
        let fullName = acc.name || 'Unnamed Account';

        if (acc.parentAccountId) {
            const parent = accountMap.get(acc.parentAccountId);
            if (parent?.name) {
                parentAccountName = parent.name;
                fullName = `${parent.name} - ${acc.name}`;
            }
        }

        return {
            ...acc,
            parentAccountName,
            fullName,
            isParent: isParent || undefined
        };
    });
}

/**
 * Resolves an account identifier or user-provided name string against
 * the user's enriched account list with hierarchical tolerance.
 */
export function resolveAccountFromList(
    enrichedAccounts: AccountDoc[],
    query: string
): { account?: AccountDoc; error?: string } {
    const q = query.trim().toLowerCase();
    if (!q) {
        return { error: 'No account specified.' };
    }

    // 1. Direct ID match
    const byId = enrichedAccounts.find(a => a.id === query);
    if (byId) {
        if (byId.isParent) {
            const children = enrichedAccounts
                .filter(a => a.parentAccountId === byId.id)
                .map(a => a.name)
                .filter(Boolean);
            return {
                error: `Account '${byId.name}' is an account group with sub-accounts: ${children.join(', ')}. Please specify which sub-account to use (e.g. '${byId.name} - ${children[0]}').`
            };
        }
        return { account: byId };
    }

    // 2. Exact fullName match (e.g. "BPI - Personal")
    const byFullName = enrichedAccounts.find(a => a.fullName?.toLowerCase() === q);
    if (byFullName) {
        if (byFullName.isParent) {
            const children = enrichedAccounts
                .filter(a => a.parentAccountId === byFullName.id)
                .map(a => a.name)
                .filter(Boolean);
            return {
                error: `Account '${byFullName.name}' is an account group with sub-accounts: ${children.join(', ')}. Please specify which sub-account to use (e.g. '${byFullName.name} - ${children[0]}').`
            };
        }
        return { account: byFullName };
    }

    // 3. Normalized string match without dashes or punctuation (e.g. "BPI Personal" matching "BPI - Personal")
    const normalize = (s: string) => s.replace(/[^a-z0-9]/gi, '').toLowerCase();
    const qNormalized = normalize(q);
    const byNormalizedFullName = enrichedAccounts.find(a => a.fullName && normalize(a.fullName) === qNormalized);
    if (byNormalizedFullName) {
        if (byNormalizedFullName.isParent) {
            const children = enrichedAccounts
                .filter(a => a.parentAccountId === byNormalizedFullName.id)
                .map(a => a.name)
                .filter(Boolean);
            return {
                error: `Account '${byNormalizedFullName.name}' is an account group with sub-accounts: ${children.join(', ')}. Please specify which sub-account to use.`
            };
        }
        return { account: byNormalizedFullName };
    }

    // 4. Exact name match (e.g. "Personal" or "GCash")
    const byName = enrichedAccounts.filter(a => a.name?.toLowerCase() === q);
    if (byName.length === 1) {
        const candidate = byName[0];
        if (candidate.isParent) {
            const children = enrichedAccounts
                .filter(a => a.parentAccountId === candidate.id)
                .map(a => a.name)
                .filter(Boolean);
            return {
                error: `Account '${candidate.name}' is an account group with sub-accounts: ${children.join(', ')}. Please specify which sub-account to use (e.g. '${candidate.name} - ${children[0]}').`
            };
        }
        return { account: candidate };
    } else if (byName.length > 1) {
        const candidates = byName.map(a => a.fullName || a.name).join(', ');
        return {
            error: `Multiple accounts matched '${query}': ${candidates}. Please specify the full name (e.g. '${byName[0].fullName}').`
        };
    }

    // 5. Parent + child token match on leaf accounts (e.g. "bpi personal account")
    const leafAccounts = enrichedAccounts.filter(a => !a.isParent);
    const tokenMatch = leafAccounts.filter(a => {
        if (!a.fullName) return false;
        const tokens = a.fullName.toLowerCase().split(/[\s-]+/).filter(Boolean);
        return tokens.every(tok => q.includes(tok));
    });
    if (tokenMatch.length === 1) {
        return { account: tokenMatch[0] };
    }

    // Not found - return list of available leaf accounts
    const available = leafAccounts
        .map(a => a.fullName || a.name)
        .filter(Boolean);

    return {
        error: `Account '${query}' does not exist. Available accounts: ${available.join(', ') || 'none'}. Please ask the user which account to use.`
    };
}

export async function handleGetAccounts(userId: string): Promise<AccountDoc[]> {
    const accountsRef = adminDb.collection('users').doc(userId).collection('accounts');
    const snapshot = await accountsRef.orderBy('name', 'asc').get();

    if (snapshot.empty) {
        // Return standard defaults if none exist in user document
        return [
            { id: 'default_cash', name: 'Cash on Hand', fullName: 'Cash on Hand', type: 'cash', balance: 0 },
            { id: 'default_bpi', name: 'BPI Personal', fullName: 'BPI Personal', type: 'bank', balance: 0 },
            { id: 'default_gcash', name: 'GCash', fullName: 'GCash', type: 'wallet', balance: 0 },
            { id: 'default_maya', name: 'Maya', fullName: 'Maya', type: 'wallet', balance: 0 },
        ];
    }

    const rawAccounts: AccountDoc[] = snapshot.docs.map(doc => ({
        id: doc.id,
        ...(doc.data() as Omit<AccountDoc, 'id'>)
    }));

    return enrichAccountsWithHierarchy(rawAccounts);
}

/**
 * Calculates the correct balance delta for an account based on its type.
 *
 * This mirrors the frontend's calculateAccountBalanceDelta in src/firebase/db.ts.
 * The key insight: credit card accounts are LIABILITIES, not assets.
 * - Expense on credit card → increases debt (+amount)
 * - Income/refund on credit card → decreases debt (-amount)
 * - Transfer TO credit card → pays down debt (-amount)
 * - Transfer FROM credit card → cash advance, increases debt (+amount)
 *
 * For asset accounts (bank, wallet, cash), the logic is the intuitive opposite:
 * - Income → increases balance (+amount)
 * - Expense → decreases balance (-amount)
 */
function calculateAccountBalanceDelta(
    accountType: string | undefined,
    transactionType: 'income' | 'expense' | 'transfer',
    amount: number,
    isDestination: boolean = false
): number {
    const isCreditCard = accountType === 'credit';

    if (transactionType === 'transfer') {
        if (isDestination) {
            return isCreditCard ? -amount : amount;
        } else {
            return isCreditCard ? amount : -amount;
        }
    }

    if (transactionType === 'income') {
        return isCreditCard ? -amount : amount;
    }

    if (transactionType === 'expense') {
        return isCreditCard ? amount : -amount;
    }

    return 0;
}

export async function handleAddTransaction(userId: string, args: z.infer<typeof AddTransactionSchema>) {
    if (!Number.isFinite(args.amount) || args.amount <= 0 || args.amount > 1_000_000_000) {
        throw new Error('Transaction amount must be a positive, finite number greater than 0 and under 1,000,000,000.');
    }

    const dateStr = args.date.includes('T') ? args.date : `${args.date}T12:00:00`;
    const parsedDate = new Date(dateStr);
    if (isNaN(parsedDate.getTime())) {
        throw new Error(`Invalid date format: ${args.date}. Expected YYYY-MM-DD.`);
    }

    const payload: Record<string, unknown> = {
        userId,
        type: args.type,
        amount: args.amount,
        category: args.category || (args.type === 'transfer' ? 'Transfer' : 'General Expense'),
        account: args.account || 'Cash on Hand',
        date: Timestamp.fromDate(parsedDate),
        createdAt: Timestamp.now()
    };

    if (args.categoryId) payload.categoryId = args.categoryId;
    if (args.accountId) payload.accountId = args.accountId;
    if (args.toAccount) payload.toAccount = args.toAccount;
    if (args.toAccountId) payload.toAccountId = args.toAccountId;
    if (args.merchant) payload.merchant = args.merchant;
    if (args.note) payload.note = args.note;
    if (args.receiptUrl) payload.receiptUrl = args.receiptUrl;
    if (args.itemizedBreakdown) payload.itemizedBreakdown = args.itemizedBreakdown;

    // Use a Firestore transaction to atomically create the transaction document,
    // auto-register new categories if necessary, AND update account balances.
    const result = await adminDb.runTransaction(async (txn) => {
        const accountsRef = adminDb.collection('users').doc(userId).collection('accounts');
        const categoriesRef = adminDb.collection('users').doc(userId).collection('categories');

        // =========================================================================
        // 1. ALL READS FIRST (Firestore requirement: no reads after any write)
        // =========================================================================

        // --- Fetch and enrich all user accounts for hierarchical resolution ---
        const accountsSnap = await txn.get(accountsRef);
        const rawAccounts: AccountDoc[] = accountsSnap.docs.map(doc => ({
            id: doc.id,
            ...(doc.data() as Omit<AccountDoc, 'id'>)
        }));
        const enrichedAccounts = enrichAccountsWithHierarchy(rawAccounts);

        // --- Resolve source account ---
        const sourceQuery = args.accountId || args.account || 'Cash on Hand';
        const sourceMatch = resolveAccountFromList(enrichedAccounts, sourceQuery);
        if (!sourceMatch.account) {
            throw new Error(sourceMatch.error || `Source account '${sourceQuery}' not found.`);
        }
        const sourceAccount = sourceMatch.account;
        const sourceAccountId = sourceAccount.id;
        const sourceAccountType = sourceAccount.type;
        const sourceAccountName = sourceAccount.fullName || sourceAccount.name || 'Cash on Hand';

        // --- Resolve destination account (for transfers) ---
        let destAccountId: string | undefined;
        let destAccountType: string | undefined;
        let destAccountName: string | undefined;

        if (args.type === 'transfer') {
            const destQuery = args.toAccountId || args.toAccount;
            if (!destQuery) {
                const available = enrichedAccounts.filter(a => !a.isParent).map(a => a.fullName || a.name).filter(Boolean);
                throw new Error(`Transfers require a destination account ('toAccount' or 'toAccountId'). Available accounts: ${available.join(', ')}.`);
            }
            const destMatch = resolveAccountFromList(enrichedAccounts, destQuery);
            if (!destMatch.account) {
                throw new Error(destMatch.error || `Destination account '${destQuery}' not found.`);
            }
            if (destMatch.account.id === sourceAccountId) {
                throw new Error('Source and destination accounts for a transfer cannot be the same.');
            }
            destAccountId = destMatch.account.id;
            destAccountType = destMatch.account.type;
            destAccountName = destMatch.account.fullName || destMatch.account.name;
        }

        // --- Category Resolution (Read) ---
        // 1. Calculate dominant category if not explicitly provided but itemizedBreakdown exists
        let rawCatName = args.category?.trim();
        if ((!rawCatName || rawCatName === 'General Expense') && args.type !== 'transfer' && args.itemizedBreakdown && args.itemizedBreakdown.length > 0) {
            const categoryTotals: Record<string, number> = {};
            for (const item of args.itemizedBreakdown) {
                const itemCat = item.category?.trim();
                if (itemCat) {
                    categoryTotals[itemCat] = (categoryTotals[itemCat] || 0) + (item.proratedTotal ?? item.price ?? 0);
                }
            }
            let highestCat: string | undefined;
            let highestSum = -1;
            for (const [cat, sum] of Object.entries(categoryTotals)) {
                if (sum > highestSum) {
                    highestSum = sum;
                    highestCat = cat;
                }
            }
            if (highestCat) {
                rawCatName = highestCat;
            }
        }

        if (!rawCatName) {
            rawCatName = args.type === 'transfer' ? 'Transfer' : (args.type === 'income' ? 'Salary / Income' : 'General Expense');
        }

        let resolvedCategoryId = args.categoryId;
        let resolvedCategoryName = rawCatName;
        let needCreateCategory = false;

        // Fetch user categories to match and auto-create
        const categoriesSnap = await txn.get(categoriesRef.limit(100));
        const rawExistingCats: CategoryDoc[] = categoriesSnap.docs.map(doc => ({
            id: doc.id,
            name: (doc.data().name as string) || '',
            type: (doc.data().type as string) || '',
            parentCategoryId: (doc.data().parentCategoryId as string) || undefined
        }));
        const existingCats = enrichCategoriesWithHierarchy(rawExistingCats);

        if (args.type !== 'transfer') {
            const formattedCatName = formatCategoryName(rawCatName);
            const leafName = rawCatName.includes('>') ? rawCatName.split('>').pop()!.trim() : rawCatName;
            const formattedLeafName = formatCategoryName(leafName);

            if (resolvedCategoryId) {
                const found = existingCats.find(c => c.id === resolvedCategoryId);
                if (found) {
                    resolvedCategoryName = found.name || formattedCatName;
                } else {
                    needCreateCategory = true;
                    resolvedCategoryName = formattedCatName;
                }
            } else {
                const matched = existingCats.find(c =>
                    c.name?.toLowerCase() === formattedCatName.toLowerCase() ||
                    c.name?.toLowerCase() === rawCatName.toLowerCase() ||
                    c.fullPath?.toLowerCase() === rawCatName.toLowerCase() ||
                    c.name?.toLowerCase() === formattedLeafName.toLowerCase() ||
                    c.name?.toLowerCase() === leafName.toLowerCase()
                );
                if (matched) {
                    resolvedCategoryId = matched.id;
                    resolvedCategoryName = matched.name || formattedCatName;
                } else {
                    needCreateCategory = true;
                    resolvedCategoryName = formattedCatName;
                }
            }
        } else {
            resolvedCategoryName = 'Transfer';
        }

        // Process itemized breakdown categories (normalize names & resolve categoryIds)
        const newCategoriesToCreate: Array<{ name: string; type: 'income' | 'expense' }> = [];
        const processedItemizedBreakdown = args.itemizedBreakdown?.map(item => {
            if (!item.category) return item;
            const raw = item.category;
            const formatted = formatCategoryName(raw);
            const leaf = raw.includes('>') ? raw.split('>').pop()!.trim() : raw;
            const formattedLeaf = formatCategoryName(leaf);
            let itemCatId = item.categoryId;
            const matchedCat = existingCats.find(c =>
                c.name?.toLowerCase() === formatted.toLowerCase() ||
                c.fullPath?.toLowerCase() === raw.toLowerCase() ||
                c.name?.toLowerCase() === formattedLeaf.toLowerCase() ||
                c.name?.toLowerCase() === leaf.toLowerCase()
            );
            if (matchedCat) {
                itemCatId = matchedCat.id;
            } else if (!newCategoriesToCreate.some(c => c.name.toLowerCase() === formatted.toLowerCase()) && formatted !== resolvedCategoryName) {
                newCategoriesToCreate.push({ name: formatted, type: args.type === 'income' ? 'income' : 'expense' });
            }
            return {
                ...item,
                category: matchedCat?.name || formatted,
                categoryId: itemCatId
            };
        });

        // =========================================================================
        // 2. ALL WRITES AFTER READS
        // =========================================================================

        // --- Auto-create main category if new ---
        if (needCreateCategory) {
            const newCatRef = categoriesRef.doc();
            const icon = args.type === 'income' ? 'DollarSign' : 'Tag';
            const color = args.type === 'income' ? '#10B981' : '#6366F1';
            txn.set(newCatRef, {
                userId,
                name: resolvedCategoryName,
                type: args.type,
                icon,
                color,
                createdAt: Timestamp.now()
            });
            resolvedCategoryId = newCatRef.id;
        }

        // --- Auto-create any new itemized breakdown categories ---
        for (const newCat of newCategoriesToCreate) {
            const newCatRef = categoriesRef.doc();
            const icon = newCat.type === 'income' ? 'DollarSign' : 'Tag';
            const color = newCat.type === 'income' ? '#10B981' : '#6366F1';
            txn.set(newCatRef, {
                userId,
                name: newCat.name,
                type: newCat.type,
                icon,
                color,
                createdAt: Timestamp.now()
            });
            // Update items with the new categoryId
            if (processedItemizedBreakdown) {
                for (const item of processedItemizedBreakdown) {
                    if (item.category === newCat.name && !item.categoryId) {
                        item.categoryId = newCatRef.id;
                    }
                }
            }
        }

        // --- Create transaction document ---
        payload.category = resolvedCategoryName;
        if (resolvedCategoryId) {
            payload.categoryId = resolvedCategoryId;
        }
        payload.account = sourceAccountName;
        payload.accountId = sourceAccountId;
        if (destAccountId) {
            payload.toAccount = destAccountName;
            payload.toAccountId = destAccountId;
        }
        if (processedItemizedBreakdown) {
            payload.itemizedBreakdown = processedItemizedBreakdown;
        }

        const transactionsRef = adminDb.collection('users').doc(userId).collection('transactions');
        const newDocRef = transactionsRef.doc();
        txn.set(newDocRef, payload);

        // --- Update source account balance ---
        if (sourceAccountId) {
            const delta = calculateAccountBalanceDelta(
                sourceAccountType, args.type, args.amount, false
            );
            txn.update(accountsRef.doc(sourceAccountId), {
                balance: FieldValue.increment(delta)
            });
        }

        // --- Update destination account balance (transfers only) ---
        if (args.type === 'transfer' && destAccountId) {
            const destDelta = calculateAccountBalanceDelta(
                destAccountType, args.type, args.amount, true
            );
            txn.update(accountsRef.doc(destAccountId), {
                balance: FieldValue.increment(destDelta)
            });
        }

        return {
            transactionId: newDocRef.id,
            category: resolvedCategoryName,
            categoryId: resolvedCategoryId,
            account: sourceAccountName,
            toAccount: destAccountName,
            newCategoryCreated: needCreateCategory
        };
    });

    const categoryMsg = result.newCategoryCreated
        ? `under '${result.category}' (new category auto-registered!)`
        : `under '${result.category}'`;

    return {
        success: true,
        transactionId: result.transactionId,
        categoryId: result.categoryId,
        category: result.category,
        account: result.account,
        toAccount: result.toAccount,
        newCategoryCreated: result.newCategoryCreated,
        message: `Successfully recorded ${args.type} of ₱${args.amount.toFixed(2)} to ${result.account} ${categoryMsg}.`
    };
}

export async function handleGetUsage(userId: string) {
    const summary = await getUserUsageSummary(userId);
    return {
        weekKey: summary.weekKey,
        totalTokensThisWeek: summary.totalTokensThisWeek,
        agentCallsThisWeek: summary.agentCallsThisWeek,
        receiptScansThisWeek: summary.receiptScansThisWeek,
        lastUpdated: summary.lastUpdated ? summary.lastUpdated.toDate().toISOString() : new Date().toISOString()
    };
}

// -----------------------------------------------------------------------------
// 3. DETERMINISTIC ANALYTICS & INSIGHT TOOLS (PHASE 1)
// -----------------------------------------------------------------------------
export * from './analytics.js';

// -----------------------------------------------------------------------------
// 4. CONTACTS & DEBT MANAGEMENT TOOLS (PHASE 2)
// -----------------------------------------------------------------------------
export * from './contacts.js';
export * from './debts.js';


