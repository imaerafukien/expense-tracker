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
            proratedTotal: z.number().optional()
        })
    ).optional().describe("Optional list of itemized receipt line items.")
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

    // Use a Firestore transaction to atomically create the transaction document
    // AND update account balances. This prevents orphaned transactions or
    // desynchronized balances if any single write fails.
    const result = await adminDb.runTransaction(async (txn) => {
        const accountsRef = adminDb.collection('users').doc(userId).collection('accounts');

        // --- Resolve source account ---
        let sourceAccountId = args.accountId;
        let sourceAccountType: string | undefined;
        if (!sourceAccountId && args.account) {
            const accSnap = await txn.get(accountsRef.where('name', '==', args.account).limit(1));
            if (!accSnap.empty) {
                sourceAccountId = accSnap.docs[0].id;
                sourceAccountType = (accSnap.docs[0].data() as AccountDoc).type;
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

        // --- Create the transaction document ---
        const newDocRef = adminDb.collection('transactions').doc();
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

        return newDocRef.id;
    });

    return {
        success: true,
        transactionId: result,
        message: `Successfully recorded ${args.type} of ₱${args.amount.toFixed(2)} to ${args.account || 'account'} under ${args.category || 'category'}.`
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

