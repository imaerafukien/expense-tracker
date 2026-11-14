/**
 * @purpose Category Aggregation and Split Breakdown Engine.
 *          Calculates net operational expenses per category by stripping out Accounts Receivable
 *          shares from split transactions and reconciling line discrepancies.
 *
 * @primitive CategoryAmount (Domain: EXP)
 *
 * @invariant 1. Items marked isReceivable: true or category === 'Account Receivable' are stripped from category output.
 * @invariant 2. Discrepancy reconciliation compares (tx.amount - sum(receivableSplits)) against sum(operatingItems).
 *               Under no circumstances are receivable amounts added back into 'General Expense'.
 *
 * @sideEffects Pure calculation functions; zero mutations to transaction data.
 *
 * @whyNot Direct single-category summation: Split transactions and OCR receipts distribute a single payment
 *         across multiple categories and debtors. Aggregating splits ensures accurate P&L statements.
 */

import type { Transaction } from '../firebase/transactions';
import { getEscrowBillOffsetAmount } from './escrowAccounting.ts';

/**
 * @purpose Category amount breakdown line representing total expenditure assigned to a specific category.
 */
export interface CategoryAmount {
    category: string;
    categoryId?: string;
    amount: number;
}

/**
 * @purpose Extracts total receivable split amount from a transaction's category splits or itemized breakdown lines.
 *
 * @primitive Transaction (Domain: EXP)
 *
 * @invariant Accurately sums all items with isReceivable === true or category matching 'Account Receivable' / 'Debt / Receivable'.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @whyNot Hardcoded split filter: Transactions support both structured categorySplits and legacy/OCR itemizedBreakdown lines.
 *
 * @param tx Transaction to inspect.
 * @returns Total monetary amount attributable to Accounts Receivable.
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
 * @purpose Breaks down a transaction into its category-level amounts, strictly excluding receivable split rows.
 *
 * @primitive CategoryAmount (Domain: EXP)
 *
 * @invariant 1. Items marked isReceivable: true or category === 'Account Receivable' are stripped from category output.
 * @invariant 2. Discrepancy reconciliation compares (tx.amount - sum(receivableSplits)) against sum(operatingItems).
 *               Under no circumstances are receivable amounts added back into 'General Expense'.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @whyNot Simple map of splits: Taxes, tips, or untracked residual amounts must be reconciled against the parent transaction total.
 *
 * @param tx Transaction containing single category or multi-item splits.
 * @returns Array of CategoryAmount objects with non-zero positive amounts.
 */
export function getCategoryAmounts(tx: Transaction): CategoryAmount[] {
    const receivableSum = getReceivableSplitAmount(tx);
    const escrowOffset = getEscrowBillOffsetAmount(tx);

    const hasSplits = Array.isArray(tx.categorySplits) && tx.categorySplits.length > 0;
    const hasItems = Array.isArray(tx.itemizedBreakdown) && tx.itemizedBreakdown.length > 0;

    if (!hasSplits && !hasItems) {
        const netAmount = Math.max(0, Math.round((tx.amount - escrowOffset) * 100) / 100);
        if (netAmount <= 0) return [];
        return [
            {
                category: tx.category || 'General Expense',
                categoryId: tx.categoryId,
                amount: netAmount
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

    const effectiveOperatingTotal = Math.max(0, Math.round((tx.amount - receivableSum - escrowOffset) * 100) / 100);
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
