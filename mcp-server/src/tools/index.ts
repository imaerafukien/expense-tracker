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
        .describe("The type of the category ('income' or 'expense').")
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
}

interface AccountDoc {
    id: string;
    name?: string;
    type?: string;
    balance?: number;
    color?: string;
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

    const categories: CategoryDoc[] = snapshot.docs.map(doc => ({
        id: doc.id,
        ...(doc.data() as Omit<CategoryDoc, 'id'>)
    }));

    if (args.type && args.type !== 'all') {
        return categories.filter(c => c.type === args.type);
    }

    return categories;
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
        icon,
        color,
        createdAt: Timestamp.now()
    });

    return {
        id: newDoc.id,
        name: formattedName,
        type: args.type,
        created: true,
        message: `Successfully created ${args.type} category '${formattedName}'.`
    };
}

export async function handleGetAccounts(userId: string): Promise<AccountDoc[]> {
    const accountsRef = adminDb.collection('users').doc(userId).collection('accounts');
    const snapshot = await accountsRef.orderBy('name', 'asc').get();

    if (snapshot.empty) {
        // Return standard defaults if none exist in user document
        return [
            { id: 'default_cash', name: 'Cash on Hand', type: 'cash', balance: 0 },
            { id: 'default_bpi', name: 'BPI Personal', type: 'bank', balance: 0 },
            { id: 'default_gcash', name: 'GCash', type: 'wallet', balance: 0 },
            { id: 'default_maya', name: 'Maya', type: 'wallet', balance: 0 },
        ];
    }

    return snapshot.docs.map(doc => ({
        id: doc.id,
        ...(doc.data() as Omit<AccountDoc, 'id'>)
    }));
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

        // --- Category Resolution (Read) ---
        let resolvedCategoryId = args.categoryId;
        let resolvedCategoryName = args.category;
        let needCreateCategory = false;

        if (args.type !== 'transfer') {
            const rawCatName = (args.category || (args.type === 'income' ? 'Salary / Income' : 'General Expense')).trim();
            const formattedCatName = formatCategoryName(rawCatName);

            if (resolvedCategoryId) {
                const catDoc = await txn.get(categoriesRef.doc(resolvedCategoryId));
                if (catDoc.exists) {
                    resolvedCategoryName = (catDoc.data()?.name as string) || formattedCatName;
                } else {
                    needCreateCategory = true;
                    resolvedCategoryName = formattedCatName;
                }
            } else {
                // Try exact formatted match first (1 document read)
                const exactSnap = await txn.get(categoriesRef.where('name', '==', formattedCatName).limit(1));
                if (!exactSnap.empty) {
                    resolvedCategoryId = exactSnap.docs[0].id;
                    resolvedCategoryName = exactSnap.docs[0].data().name as string;
                } else {
                    // Fallback: bounded read of categories for case-insensitive matching
                    const categoriesSnap = await txn.get(categoriesRef.limit(50));
                    const matchedDoc = categoriesSnap.docs.find(doc => {
                        const docName = ((doc.data().name as string) || '').trim().toLowerCase();
                        return docName === rawCatName.toLowerCase();
                    });

                    if (matchedDoc) {
                        resolvedCategoryId = matchedDoc.id;
                        resolvedCategoryName = matchedDoc.data().name as string;
                    } else {
                        needCreateCategory = true;
                        resolvedCategoryName = formattedCatName;
                    }
                }
            }
        } else {
            resolvedCategoryName = 'Transfer';
        }

        // --- Resolve source account ---
        let sourceAccountId = args.accountId;
        let sourceAccountType: string | undefined;
        let needCreateAccount = false;
        if (!sourceAccountId && args.account) {
            const accSnap = await txn.get(accountsRef.where('name', '==', args.account).limit(1));
            if (!accSnap.empty) {
                sourceAccountId = accSnap.docs[0].id;
                sourceAccountType = (accSnap.docs[0].data() as AccountDoc).type;
            } else {
                needCreateAccount = true;
            }
        } else if (sourceAccountId) {
            const accDoc = await txn.get(accountsRef.doc(sourceAccountId));
            if (accDoc.exists) {
                sourceAccountType = (accDoc.data() as AccountDoc).type;
            }
        }

        // --- Resolve destination account (for transfers) ---
        let destAccountId: string | undefined;
        let destAccountType: string | undefined;
        if (args.type === 'transfer') {
            destAccountId = args.toAccountId;
            if (!destAccountId && args.toAccount) {
                const destSnap = await txn.get(accountsRef.where('name', '==', args.toAccount).limit(1));
                if (!destSnap.empty) {
                    destAccountId = destSnap.docs[0].id;
                    destAccountType = (destSnap.docs[0].data() as AccountDoc).type;
                }
            } else if (destAccountId) {
                const destDoc = await txn.get(accountsRef.doc(destAccountId));
                if (destDoc.exists) {
                    destAccountType = (destDoc.data() as AccountDoc).type;
                }
            }
        }

        // =========================================================================
        // 2. ALL WRITES AFTER READS
        // =========================================================================

        // --- Auto-create category in users/{userId}/categories if new ---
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

        // --- Fail if source account not found (prevents LLM hallucination from creating ghost accounts) ---
        if (needCreateAccount && args.account) {
            // Instead of silently creating a new account, list existing ones so
            // the agent can ask the user which account they meant.
            const existingAccounts = await txn.get(accountsRef);
            const accountNames = existingAccounts.docs.map(d => (d.data() as AccountDoc).name).filter(Boolean);
            throw new Error(
                `Account '${args.account}' does not exist. ` +
                `Available accounts: ${accountNames.join(', ') || 'none'}. ` +
                `Please ask the user which account to use, or ask them to create a new account in Settings first.`
            );
        }


        // --- Create transaction document ---
        payload.category = resolvedCategoryName;
        if (resolvedCategoryId) {
            payload.categoryId = resolvedCategoryId;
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
        newCategoryCreated: result.newCategoryCreated,
        message: `Successfully recorded ${args.type} of ₱${args.amount.toFixed(2)} to ${args.account || 'account'} ${categoryMsg}.`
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

