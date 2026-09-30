import type { Transaction } from '../firebase/transactions';

export interface CategoryAmount {
    category: string;
    categoryId?: string;
    amount: number;
}

/**
 * Breaks down a transaction into its category-level amounts.
 *
 * Why this is needed:
 * When a user scans a receipt with multiple items (e.g. food and beverages),
 * each item can be assigned a different category in `itemizedBreakdown`.
 * If reporting/analytics views only look at the top-level `tx.category`,
 * the entire receipt amount gets lumped into a single category.
 *
 * This function "explodes" itemized transactions so that:
 * 1. If `itemizedBreakdown` exists with items, each item contributes its
 *    prorated price to its respective category.
 * 2. If there are residual differences between item sums and `tx.amount`
 *    (e.g., small rounding cents or unallocated charges), the difference is
 *    apportioned to the top-level category so that sum(amounts) strictly equals tx.amount.
 * 3. For non-receipt/standard transactions, it returns a single item with `tx.category`.
 */
export function getCategoryAmounts(tx: Transaction): CategoryAmount[] {
    if (!tx.itemizedBreakdown || tx.itemizedBreakdown.length === 0) {
        return [
            {
                category: tx.category || 'General Expense',
                categoryId: tx.categoryId,
                amount: tx.amount
            }
        ];
    }

    const categoryMap = new Map<string, { category: string; categoryId?: string; amount: number }>();
    let itemsTotal = 0;

    for (const item of tx.itemizedBreakdown) {
        const itemAmount = typeof item.proratedTotal === 'number'
            ? item.proratedTotal
            : (typeof item.price === 'number' ? item.price : 0);

        const catName = item.category?.trim() || tx.category?.trim() || 'General Expense';
        const key = catName.toLowerCase();

        itemsTotal += itemAmount;

        const existing = categoryMap.get(key);
        if (existing) {
            existing.amount = Math.round((existing.amount + itemAmount) * 100) / 100;
            if (!existing.categoryId && item.categoryId) {
                existing.categoryId = item.categoryId;
            }
        } else {
            categoryMap.set(key, {
                category: catName,
                categoryId: item.categoryId || (catName.toLowerCase() === tx.category?.toLowerCase() ? tx.categoryId : undefined),
                amount: Math.round(itemAmount * 100) / 100
            });
        }
    }

    // Check if the sum of items differs from tx.amount (e.g. rounding or unitemized portions)
    const discrepancy = Math.round((tx.amount - itemsTotal) * 100) / 100;
    if (Math.abs(discrepancy) >= 0.01) {
        const topCatName = tx.category?.trim() || 'General Expense';
        const key = topCatName.toLowerCase();
        const existing = categoryMap.get(key);
        if (existing) {
            existing.amount = Math.round((existing.amount + discrepancy) * 100) / 100;
        } else {
            categoryMap.set(key, {
                category: topCatName,
                categoryId: tx.categoryId,
                amount: discrepancy
            });
        }
    }

    return Array.from(categoryMap.values()).filter(item => item.amount > 0);
}
