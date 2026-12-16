/**
 * @purpose Pure deep module mapping scanned receipt line items (personal + receivable) and legacy
 *          `itemizedBreakdown` records into canonical `CategorySplit[]` legs with penny-exact
 *          Largest-Remainder (Hamilton) `k`-factor reconciliation, parent `transactionDetails`,
 *          and weighted dominant category resolution.
 *
 * @primitive CanonicalReceiptSplits (Domain: EXP)
 *
 * @invariant 1. `roundCurrency(sum(reconcileProratedAmountsToTotal(items, target))) === roundCurrency(target)` for any non-empty input (zero penny drift).
 * @invariant 2. Positive-weight legs never round down to `0` cents when `targetCents >= positiveWeightCount`.
 * @invariant 3. Freebie (`<= 0`) receipt lines are excluded from `categorySplits[]` and never produce zero-amount splits.
 * @invariant 4. Legacy `mapLegacyItemizedBreakdownToSplits()` preserves `debtRecordId`, `contactId`, `contactName`, and `isReceivable` verbatim without guess-linking.
 *
 * @sideEffects Pure computation; zero Firestore, DOM, or global state mutations.
 *
 * @whyNot Inline mapping inside ReceiptScannerModal.tsx & AiChatDrawer.tsx: Centralizing penny-exact
 *         proration and legacy M1 fallback inside a single L2/L3 deep module guarantees identical split
 *         math across Receipt Scanner, Copilot staging, SOA projection, Draft Hydration, and Reconciliation.
 */

import type { CategorySplit } from '../types/accounting';
import type { Transaction } from '../firebase/transactions';
import {
    findMatchingCategory,
    generateDraftId,
    roundCurrency,
    sanitizeText,
    type CategoryRefLike
} from './transactionSanitizers.ts';

/**
 * @purpose Personal (expense) receipt line-item input for canonical `CategorySplit` mapping.
 */
export interface CanonicalReceiptPersonalItemInput {
    id?: string;
    name: string;
    quantity?: number;
    rawPrice: number;
    proratedAmount: number;
    category: string;
    categoryId?: string;
}

/**
 * @purpose Receivable (counterparty) receipt line-item input for canonical `CategorySplit` mapping.
 */
export interface CanonicalReceiptReceivableItemInput {
    id?: string;
    name: string;
    quantity?: number;
    rawPrice: number;
    proratedAmount: number;
    contactId: string;
    contactName: string;
}

/**
 * @purpose Parameter contract for `buildCanonicalReceiptSplits()`.
 */
export interface BuildCanonicalReceiptSplitsParams {
    merchant?: string;
    totalReceiptItemCount: number;
    breakdownTotal: number;
    personalPayableTotal: number;
    personalItems: readonly CanonicalReceiptPersonalItemInput[];
    receivableItems: readonly CanonicalReceiptReceivableItemInput[];
    categories: readonly CategoryRefLike[];
    fallbackCategoryName?: string;
    createId?: () => string;
}

/**
 * @purpose Canonical receipt split payload ready for `addTransactionsBatch()` persistence (omitting `itemizedBreakdown`).
 */
export interface CanonicalReceiptSplitsResult {
    categorySplits: CategorySplit[];
    finalAmount: number;
    personalTotal: number;
    receivableTotal: number;
    dominantCategoryName: string;
    dominantCategoryId?: string;
    transactionDetails: string;
    note: string;
}

/**
 * @purpose Reconciles prorated receipt line-item amounts to an exact 2-decimal `targetTotal` using
 *          Largest-Remainder (Hamilton) integer-cent allocation with a positive-leg safeguard.
 *
 * @primitive PennyExactKFactorReconciliation (Domain: EXP)
 *
 * @invariant `roundCurrency(sum(result)) === roundCurrency(Math.max(0, targetTotal))` for any non-empty `items`.
 *
 * @sideEffects Pure computation; does not mutate `items`.
 */
export function reconcileProratedAmountsToTotal(
    items: readonly { rawAmount: number; proratedAmount: number }[],
    targetTotal: number
): number[] {
    if (items.length === 0) return [];

    const targetCents = Math.round(roundCurrency(Math.max(0, Number.isFinite(targetTotal) ? targetTotal : 0)) * 100);
    if (items.length === 1) {
        return [roundCurrency(targetCents / 100)];
    }

    const rawSum = items.reduce((acc, item) => acc + Math.max(0, Number.isFinite(item.rawAmount) ? item.rawAmount : 0), 0);
    const proratedSum = items.reduce(
        (acc, item) => acc + Math.max(0, Number.isFinite(item.proratedAmount) ? item.proratedAmount : 0),
        0
    );

    const weights = items.map((item) => {
        if (rawSum > 0) return Math.max(0, Number.isFinite(item.rawAmount) ? item.rawAmount : 0);
        if (proratedSum > 0) return Math.max(0, Number.isFinite(item.proratedAmount) ? item.proratedAmount : 0);
        return 1;
    });
    const sumW = weights.reduce((acc, w) => acc + w, 0);

    const exactCents = weights.map((w) => (sumW > 0 ? (w / sumW) * targetCents : 0));
    const floorCents = exactCents.map((c) => Math.floor(c));
    const remainders = exactCents.map((c, idx) => c - floorCents[idx]);
    const floorSum = floorCents.reduce((acc, c) => acc + c, 0);
    const residual = targetCents - floorSum;

    const sortedIndices = items
        .map((_, idx) => idx)
        .sort((a, b) => {
            const remDiff = remainders[b] - remainders[a];
            if (Math.abs(remDiff) > 1e-12) return remDiff;
            const weightDiff = weights[b] - weights[a];
            if (Math.abs(weightDiff) > 1e-12) return weightDiff;
            return a - b;
        });

    for (let i = 0; i < residual && i < sortedIndices.length; i++) {
        floorCents[sortedIndices[i]] += 1;
    }

    // Positive-Leg Safeguard: if any leg with w[i] > 0 gets 0 cents while targetCents >= n,
    // move 1 cent from the largest-cent leg (> 1).
    if (targetCents >= items.length) {
        for (let i = 0; i < items.length; i++) {
            if (weights[i] > 0 && floorCents[i] === 0) {
                let donorIdx = -1;
                let maxCents = 1;
                for (let j = 0; j < items.length; j++) {
                    if (floorCents[j] > maxCents) {
                        maxCents = floorCents[j];
                        donorIdx = j;
                    }
                }
                if (donorIdx !== -1) {
                    floorCents[donorIdx] -= 1;
                    floorCents[i] += 1;
                }
            }
        }
    }

    return floorCents.map((c) => roundCurrency(c / 100));
}

/**
 * @purpose Formats a single receipt line item's name and optional quantity into a sanitized split `transactionDetails` label.
 *
 * @sideEffects Pure string formatting; zero mutations.
 */
export function formatReceiptSplitItemDetails(name: string, quantity?: number): string {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    const baseName = trimmed || 'Receipt item';
    if (typeof quantity === 'number' && Number.isFinite(quantity) && quantity > 1) {
        return sanitizeText(`${baseName} (×${quantity})`, 255);
    }
    return sanitizeText(baseName, 255);
}

/**
 * @purpose Summarizes an array of split `transactionDetails` labels into the parent transaction's `transactionDetails` string.
 *
 * @sideEffects Pure string formatting; zero mutations.
 */
function buildParentTransactionDetails(legDetails: readonly string[]): string {
    if (legDetails.length === 0) return '';
    if (legDetails.length === 1) return sanitizeText(legDetails[0], 255);
    if (legDetails.length <= 3) return sanitizeText(legDetails.join(', '), 255);
    return sanitizeText(`${legDetails[0]}, ${legDetails[1]} +${legDetails.length - 2} more`, 255);
}

/**
 * @purpose Builds canonical `categorySplits[]`, penny-exact `finalAmount`, weighted dominant category,
 *          and parent `transactionDetails` from personal and receivable receipt line items.
 *
 * @primitive CanonicalReceiptSplits (Domain: EXP)
 *
 * @invariant 1. `roundCurrency(sum(categorySplits.amount)) === finalAmount` whenever `categorySplits.length > 0`.
 * @invariant 2. Freebie (`rawPrice <= 0 && proratedAmount <= 0`) items are skipped.
 * @invariant 3. Dominant category is the highest-weighted personal category (or `fallbackCategoryName || 'Account Receivable'` if all-receivable).
 *
 * @sideEffects Pure computation; invokes optional `createId` generator.
 */
export function buildCanonicalReceiptSplits(
    params: BuildCanonicalReceiptSplitsParams
): CanonicalReceiptSplitsResult {
    const {
        merchant,
        totalReceiptItemCount,
        breakdownTotal,
        personalPayableTotal,
        personalItems,
        receivableItems,
        categories,
        fallbackCategoryName,
        createId = generateDraftId
    } = params;

    const positivePersonal = personalItems.filter(
        (item) => (Number(item.rawPrice) || 0) > 0 || (Number(item.proratedAmount) || 0) > 0
    );
    const positiveReceivable = receivableItems.filter(
        (item) => (Number(item.rawPrice) || 0) > 0 || (Number(item.proratedAmount) || 0) > 0
    );

    const recordedPositiveCount = positivePersonal.length + positiveReceivable.length;
    const isFullReceipt =
        recordedPositiveCount > 0 &&
        recordedPositiveCount === totalReceiptItemCount &&
        Number.isFinite(breakdownTotal) &&
        breakdownTotal > 0;

    const rawReceivableSum = positiveReceivable.reduce(
        (acc, item) => acc + Math.max(0, Number(item.proratedAmount) || 0),
        0
    );
    const finalAmount = isFullReceipt
        ? roundCurrency(breakdownTotal)
        : roundCurrency(Math.max(0, (Number(personalPayableTotal) || 0) + rawReceivableSum));

    const combinedInputs = [
        ...positivePersonal.map((item) => ({
            rawAmount: Math.max(0, Number(item.rawPrice) || 0),
            proratedAmount: Math.max(0, Number(item.proratedAmount) || 0)
        })),
        ...positiveReceivable.map((item) => ({
            rawAmount: Math.max(0, Number(item.rawPrice) || 0),
            proratedAmount: Math.max(0, Number(item.proratedAmount) || 0)
        }))
    ];

    const reconciledAmounts = reconcileProratedAmountsToTotal(combinedInputs, finalAmount);

    const categorySplits: CategorySplit[] = [];
    const legDetails: string[] = [];
    const categoryWeights = new Map<string, { name: string; categoryId?: string; total: number }>();

    let personalTotalCents = 0;
    let receivableTotalCents = 0;

    const mutableCategories = [...categories];

    positivePersonal.forEach((item, idx) => {
        const amount = reconciledAmounts[idx] ?? 0;
        personalTotalCents += Math.round(amount * 100);

        const matched = findMatchingCategory(mutableCategories, item.categoryId, item.category, 'expense');
        const resolvedName = sanitizeText(matched?.name || item.category, 120);
        const resolvedId = matched?.id || (item.categoryId ? item.categoryId.trim() : undefined);
        const details = formatReceiptSplitItemDetails(item.name, item.quantity);
        legDetails.push(details);

        const split: CategorySplit = {
            id: item.id || createId(),
            category: resolvedName,
            ...(resolvedId ? { categoryId: resolvedId } : {}),
            amount,
            transactionDetails: details,
            isReceivable: false
        };
        categorySplits.push(split);

        const weightKey = resolvedId ? `id:${resolvedId}` : `name:${resolvedName.toLowerCase()}`;
        const existing = categoryWeights.get(weightKey);
        if (existing) {
            existing.total = roundCurrency(existing.total + amount);
        } else {
            categoryWeights.set(weightKey, {
                name: resolvedName,
                categoryId: resolvedId,
                total: amount
            });
        }
    });

    positiveReceivable.forEach((item, idx) => {
        const amount = reconciledAmounts[positivePersonal.length + idx] ?? 0;
        receivableTotalCents += Math.round(amount * 100);

        const details = formatReceiptSplitItemDetails(item.name, item.quantity);
        legDetails.push(details);

        const split: CategorySplit = {
            id: item.id || createId(),
            category: 'Account Receivable',
            amount,
            transactionDetails: details,
            isReceivable: true,
            debtType: 'receivable',
            contactId: item.contactId,
            contactName: item.contactName
        };
        categorySplits.push(split);
    });

    let dominantCategoryName = sanitizeText(fallbackCategoryName || '', 120) || 'Account Receivable';
    let dominantCategoryId: string | undefined;

    if (categoryWeights.size > 0) {
        let bestWeight = -1;
        for (const entry of categoryWeights.values()) {
            if (entry.total > bestWeight) {
                bestWeight = entry.total;
                dominantCategoryName = entry.name;
                dominantCategoryId = entry.categoryId;
            }
        }
    }

    const trimmedMerchant = typeof merchant === 'string' ? merchant.trim() : '';
    const note = trimmedMerchant ? sanitizeText(`Receipt: ${trimmedMerchant}`, 255) : '';

    return {
        categorySplits,
        finalAmount,
        personalTotal: roundCurrency(personalTotalCents / 100),
        receivableTotal: roundCurrency(receivableTotalCents / 100),
        dominantCategoryName,
        ...(dominantCategoryId ? { dominantCategoryId } : {}),
        transactionDetails: buildParentTransactionDetails(legDetails),
        note
    };
}

/**
 * @purpose Deterministic M1 lazy-compatibility mapper converting legacy `itemizedBreakdown`-only
 *          receipt transactions into canonical `CategorySplit[]` without mutating Firestore.
 *
 * @primitive LegacyItemizedBreakdownFallback (Domain: EXP)
 *
 * @invariant 1. Returns `tx.categorySplits` unchanged when canonical splits already exist.
 * @invariant 2. Preserves `debtRecordId`, `contactId`, `contactName`, and `isReceivable` verbatim (zero guess-linking).
 *
 * @sideEffects Pure projection; zero mutations to `tx` or `categories`.
 */
export function mapLegacyItemizedBreakdownToSplits(
    tx: Partial<Pick<Transaction, 'id' | 'amount' | 'category' | 'categoryId' | 'categorySplits' | 'itemizedBreakdown'>>,
    categories: readonly (Pick<CategoryRefLike, 'id' | 'name'> & { type?: 'expense' | 'income'; parentCategoryId?: string | null })[] = []
): CategorySplit[] {
    if (tx.categorySplits && tx.categorySplits.length > 0) {
        return tx.categorySplits;
    }

    if (!tx.itemizedBreakdown || tx.itemizedBreakdown.length === 0) {
        return [];
    }

    const mutableCategories: CategoryRefLike[] = categories.map((c) => ({
        ...c,
        type: c.type ?? 'expense'
    }));
    const txKey = tx.id || 'legacy';
    return tx.itemizedBreakdown.map((item, idx) => {
        const isReceivable = Boolean(item.isReceivable);
        const rawAmt = typeof item.proratedTotal === 'number' && Number.isFinite(item.proratedTotal)
            ? item.proratedTotal
            : Number(item.price) || 0;
        const amount = roundCurrency(Math.max(0, rawAmt));
        const details = formatReceiptSplitItemDetails(item.name);

        if (isReceivable) {
            return {
                id: `legacy-item-${txKey}-${idx}`,
                category: 'Account Receivable',
                amount,
                transactionDetails: details,
                isReceivable: true,
                debtType: 'receivable',
                ...(item.assignedContactId ? { contactId: item.assignedContactId } : {}),
                ...(item.assignedContactName ? { contactName: item.assignedContactName } : {}),
                ...(item.debtRecordId ? { debtRecordId: item.debtRecordId } : {})
            };
        }

        const rawCategory = (item.category || tx.category || '').trim();
        const matched = findMatchingCategory(mutableCategories, item.categoryId, rawCategory, 'expense');
        const resolvedName = matched?.name || rawCategory;
        const resolvedId = matched?.id || item.categoryId;

        return {
            id: `legacy-item-${txKey}-${idx}`,
            category: resolvedName,
            ...(resolvedId ? { categoryId: resolvedId } : {}),
            amount,
            transactionDetails: details,
            isReceivable: false
        };
    });
}
