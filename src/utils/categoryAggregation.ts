import type { Transaction } from '../firebase/transactions';

export interface CategoryAmount {
    category: string;
    categoryId?: string;
    amount: number;
}

/**
 * Extracts total receivable split amount from a transaction's splits or itemizedBreakdown.
 */
export function getReceivableSplitAmount(tx: Transaction): number {
    let total = 0;

    if (tx.categorySplits && tx.categorySplits.length > 0) {
        for (const split of tx.categorySplits) {
            const isRec = split.isReceivable === true ||
                split.category?.trim().toLowerCase() === 'account receivable' ||
                split.category?.trim().toLowerCase() === 'debt / receivable';
            if (isRec && typeof split.amount === 'number') {
                total += split.amount;
            }
        }
    } else if (tx.itemizedBreakdown && tx.itemizedBreakdown.length > 0) {
        for (const item of tx.itemizedBreakdown) {
            const isRec = item.isReceivable === true ||
                item.category?.trim().toLowerCase() === 'account receivable' ||
                item.category?.trim().toLowerCase() === 'debt / receivable';
            if (isRec) {
                const itemAmount = typeof item.proratedTotal === 'number'
                    ? item.proratedTotal
                    : (typeof item.price === 'number' ? item.price : 0);
                total += itemAmount;
            }
        }
    }

    return Math.round(total * 100) / 100;
}

/**
 * Breaks down a transaction into its category-level amounts, EXCLUDING receivable split rows.
 *
 * Invariants:
 * 1. Items marked isReceivable: true or category === 'Account Receivable' are stripped from category output.
 * 2. Discrepancy reconciliation compares (tx.amount - sum(receivableSplits)) against sum(operatingItems).
 *    Under no circumstances are receivable amounts added back into 'General Expense'.
 */
export function getCategoryAmounts(tx: Transaction): CategoryAmount[] {
    const receivableSum = getReceivableSplitAmount(tx);

    const hasSplits = Array.isArray(tx.categorySplits) && tx.categorySplits.length > 0;
    const hasItems = Array.isArray(tx.itemizedBreakdown) && tx.itemizedBreakdown.length > 0;

    if (!hasSplits && !hasItems) {
        return [
            {
                category: tx.category || 'General Expense',
                categoryId: tx.categoryId,
                amount: tx.amount
            }
        ];
    }

    const categoryMap = new Map<string, { category: string; categoryId?: string; amount: number }>();
    let operatingItemsTotal = 0;

    if (hasSplits) {
        for (const split of tx.categorySplits!) {
            const isRec = split.isReceivable === true ||
                split.category?.trim().toLowerCase() === 'account receivable' ||
                split.category?.trim().toLowerCase() === 'debt / receivable';
            if (isRec) continue;

            const splitAmount = typeof split.amount === 'number' ? split.amount : 0;
            const catName = split.category?.trim() || tx.category?.trim() || 'General Expense';
            const key = catName.toLowerCase();

            operatingItemsTotal += splitAmount;

            const existing = categoryMap.get(key);
            if (existing) {
                existing.amount = Math.round((existing.amount + splitAmount) * 100) / 100;
                if (!existing.categoryId && split.categoryId) {
                    existing.categoryId = split.categoryId;
                }
            } else {
                categoryMap.set(key, {
                    category: catName,
                    categoryId: split.categoryId || (catName.toLowerCase() === tx.category?.toLowerCase() ? tx.categoryId : undefined),
                    amount: Math.round(splitAmount * 100) / 100
                });
            }
        }
    } else if (hasItems) {
        for (const item of tx.itemizedBreakdown!) {
            const isRec = item.isReceivable === true ||
                item.category?.trim().toLowerCase() === 'account receivable' ||
                item.category?.trim().toLowerCase() === 'debt / receivable';
            if (isRec) continue;

            const itemAmount = typeof item.proratedTotal === 'number'
                ? item.proratedTotal
                : (typeof item.price === 'number' ? item.price : 0);

            const catName = item.category?.trim() || tx.category?.trim() || 'General Expense';
            const key = catName.toLowerCase();

            operatingItemsTotal += itemAmount;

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
    }

    const effectiveOperatingTotal = Math.max(0, Math.round((tx.amount - receivableSum) * 100) / 100);
    const discrepancy = Math.round((effectiveOperatingTotal - operatingItemsTotal) * 100) / 100;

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
