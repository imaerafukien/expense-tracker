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
    amount: z.number().positive()
        .describe("The monetary amount in PHP (positive number)."),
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

export async function handleAddTransaction(userId: string, args: z.infer<typeof AddTransactionSchema>) {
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

    const docRef = await adminDb.collection('transactions').add(payload);

    // Atomically adjust account balances
    try {
        const accountsRef = adminDb.collection('users').doc(userId).collection('accounts');
        let targetAccountId = args.accountId;
        if (!targetAccountId && args.account) {
            const accSnap = await accountsRef.where('name', '==', args.account).limit(1).get();
            if (!accSnap.empty) {
                targetAccountId = accSnap.docs[0].id;
            }
        }

        if (targetAccountId) {
            const delta = args.type === 'income' ? args.amount : -args.amount;
            await accountsRef.doc(targetAccountId).update({ balance: FieldValue.increment(delta) });
        }

        // Handle transfer destination account
        if (args.type === 'transfer') {
            let destAccountId = args.toAccountId;
            if (!destAccountId && args.toAccount) {
                const destSnap = await accountsRef.where('name', '==', args.toAccount).limit(1).get();
                if (!destSnap.empty) {
                    destAccountId = destSnap.docs[0].id;
                }
            }

            if (destAccountId) {
                await accountsRef.doc(destAccountId).update({ balance: FieldValue.increment(args.amount) });
            }
        }
    } catch (balanceError) {
        console.warn('Could not update account balance in MCP tool:', balanceError);
    }

    return {
        success: true,
        transactionId: docRef.id,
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

