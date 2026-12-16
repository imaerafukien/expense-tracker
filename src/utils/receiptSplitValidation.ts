/**
 * @purpose Split Allocation Initialization, Receivable Toggle Updates, OCR Receipt Category Guard,
 *          and Copilot Receipt Auto-Staging Resolution Engine.
 *          Enforces strict non-hardcoded category matching across split rows, scanned receipts, and Copilot drafts.
 *
 * @primitive ReceiptCategorySaveGuard (Domain: EXP)
 *
 * @invariant 1. Never falls back to hardcoded 'Food & Dining' or 'Salary / Income' when categories are blank or unmatched.
 * @invariant 2. Every personal OCR receipt item must resolve a non-empty category before persistence.
 * @invariant 3. Copilot receipt auto-staging requires 100% category match across all line items and selects dominant category by financial weight.
 *
 * @sideEffects Pure validation, resolution, and initialization helpers; zero Firestore or DOM side effects.
 *
 * @whyNot Keeping receipt/split guards inside validators.ts: Isolating receipt OCR and split-line category
 *         resolution behind its own L5 module keeps validators.ts thin and decoupled from draft hydration.
 */

import type { CategorySplit } from '../types/accounting';
import { resolveNumericDraft } from './mathExpression.ts';
import { buildCanonicalReceiptSplits } from './receiptToSplitsMapper.ts';
import {
    findMatchingCategory,
    generateDraftId,
    roundCurrency,
    type CategoryRefLike
} from './transactionSanitizers.ts';
import type { SplitRowState, TransactionRow } from './transactionDraftHydration.ts';

/**
 * @purpose Input item contract for pre-save receipt category validation and dominant category resolution.
 */
export interface ReceiptSaveItemInput {
    name: string;
    price: number;
    proratedTotal: number;
    category?: string;
    categoryId?: string;
}

/**
 * @purpose Normalized personal receipt item with resolved category name and paired Firestore categoryId.
 */
export interface ResolvedReceiptItem {
    name: string;
    price: number;
    proratedTotal: number;
    category: string;
    categoryId?: string;
    isReceivable: false;
}

/**
 * @purpose Validation and aggregation output returned by resolveReceiptSaveCategories before Firestore persistence.
 */
export interface ReceiptSaveCategoryResolution {
    isValid: boolean;
    error?: string;
    itemsWithCategoryIds: ResolvedReceiptItem[];
    dominantCategoryName: string;
    dominantCategoryId?: string;
}

/**
 * @purpose Input line-item contract extracted from Copilot receipt OCR for strict auto-staging checks.
 */
export interface CopilotReceiptItemInput {
    name: string;
    quantity?: number;
    totalPrice: number;
    suggestedCategory?: string;
}

/**
 * @purpose Normalized Copilot receipt staging decision ensuring every item resolves to a configured user category.
 */
export interface CopilotReceiptStagingResolution {
    canAutoStage: boolean;
    dominantCategoryName?: string;
    dominantCategoryId?: string;
    categorySplits: CategorySplit[];
    transactionDetails?: string;
    itemizedBreakdown: Array<{
        name: string;
        price: number;
        category: string;
        categoryId?: string;
    }>;
    unmatchedItemNames: string[];
}

/**
 * @purpose Builds the initial 2-line split array when expanding Split Transaction on a row with no existing splits.
 * @primitive SplitDraftInitialization (Domain: EXP)
 * @invariant 1. Expense and income Split Line 1 carry over trimmed parent category + paired categoryId when present, else '' / '' (never hardcoded 'Food & Dining' or 'Salary / Income').
 * @invariant 2. Split Line 2 always starts blank for expense/income, and system labels ('Transfer', 'Account Receivable') apply exclusively to transfer/debt modes.
 * @sideEffects Pure computation; optional createId adapter injected for deterministic tests.
 */
export function createInitialSplitsForRow(
    row: Pick<
        TransactionRow,
        'type' | 'amount' | 'category' | 'categoryId' | 'toAccountId' | 'toAccount' | 'debtType' | 'contactId' | 'contactName'
    >,
    createId: () => string = generateDraftId
): SplitRowState[] {
    const totalAmt = resolveNumericDraft(row.amount, { decimals: 2, allowNegative: false }) ?? NaN;
    const split1Amt = !isNaN(totalAmt) && totalAmt > 0 ? roundCurrency(totalAmt).toString() : '';

    if (row.type === 'transfer') {
        return [
            {
                id: createId(),
                category: 'Transfer',
                amount: split1Amt,
                transactionDetails: '',
                notes: '',
                isReceivable: false,
                toAccountId: row.toAccountId || '',
                toAccount: row.toAccount || ''
            },
            {
                id: createId(),
                category: 'Transfer',
                amount: '',
                transactionDetails: '',
                notes: '',
                isReceivable: false,
                toAccountId: '',
                toAccount: ''
            }
        ];
    }

    if (row.type === 'debt') {
        const effectiveDebtType = row.debtType || 'receivable';
        return [
            {
                id: createId(),
                category: 'Account Receivable',
                amount: split1Amt,
                transactionDetails: '',
                notes: '',
                isReceivable: true,
                debtType: effectiveDebtType,
                contactId: row.contactId || '',
                contactName: row.contactName || ''
            },
            {
                id: createId(),
                category: 'Account Receivable',
                amount: '',
                transactionDetails: '',
                notes: '',
                isReceivable: true,
                debtType: effectiveDebtType,
                contactId: '',
                contactName: ''
            }
        ];
    }

    const parentCat = row.category.trim();
    const parentCatId = parentCat ? (row.categoryId || '').trim() : '';

    if (row.type === 'income') {
        return [
            {
                id: createId(),
                category: parentCat,
                categoryId: parentCatId,
                amount: split1Amt,
                transactionDetails: '',
                notes: '',
                isReceivable: false
            },
            {
                id: createId(),
                category: '',
                categoryId: '',
                amount: '',
                transactionDetails: '',
                notes: '',
                isReceivable: false
            }
        ];
    }

    return [
        {
            id: createId(),
            category: parentCat,
            categoryId: parentCatId,
            amount: split1Amt,
            transactionDetails: '',
            notes: '',
            isReceivable: false,
            contactId: '',
            contactName: ''
        },
        {
            id: createId(),
            category: '',
            categoryId: '',
            amount: '',
            transactionDetails: '',
            notes: '',
            isReceivable: false,
            contactId: '',
            contactName: ''
        }
    ];
}

/**
 * @purpose Produces the deterministic split-row state patch when toggling "Paid for someone" (receivable) on an expense split line.
 * @invariant Checking sets category='Account Receivable' and clears categoryId; unchecking clears category, categoryId, contactId, and contactName to '' (never falls back to 'Food & Dining').
 * @sideEffects Pure computation; zero mutations.
 */
export function buildSplitReceivableToggleUpdates(isReceivable: boolean): Partial<SplitRowState> {
    if (isReceivable) {
        return {
            isReceivable: true,
            category: 'Account Receivable',
            categoryId: ''
        };
    }
    return {
        isReceivable: false,
        category: '',
        categoryId: '',
        contactId: '',
        contactName: ''
    };
}

/**
 * @purpose Validates and resolves per-item and dominant receipt categories before saving an OCR receipt transaction.
 * @primitive ReceiptCategorySaveGuard (Domain: EXP)
 * @invariant 1. Every selected personal receipt item must resolve a non-empty category (item.category || selectedCategoryName); otherwise isValid=false with a user-facing error.
 * @invariant 2. Never defaults empty categories to 'Food & Dining'. All-receivable saves with zero personal items resolve dominantCategoryName = selectedCategoryName.trim() || 'Account Receivable'.
 * @sideEffects Pure validation and aggregation; zero mutations.
 */
export function resolveReceiptSaveCategories(params: {
    proratedSelectedItems: ReceiptSaveItemInput[];
    selectedCategoryName: string;
    categories: CategoryRefLike[];
    hasReceivableItems?: boolean;
}): ReceiptSaveCategoryResolution {
    const fallbackCat = params.selectedCategoryName.trim();
    const matchedFallback = fallbackCat
        ? findMatchingCategory(params.categories, undefined, fallbackCat, 'expense')
        : undefined;

    if (params.proratedSelectedItems.length === 0) {
        if (params.hasReceivableItems) {
            return {
                isValid: true,
                itemsWithCategoryIds: [],
                dominantCategoryName: fallbackCat ? (matchedFallback?.name || fallbackCat) : 'Account Receivable',
                dominantCategoryId: fallbackCat ? matchedFallback?.id : undefined
            };
        }
        if (!fallbackCat) {
            return {
                isValid: false,
                error: 'Please select a category before saving this receipt.',
                itemsWithCategoryIds: [],
                dominantCategoryName: ''
            };
        }
        return {
            isValid: true,
            itemsWithCategoryIds: [],
            dominantCategoryName: matchedFallback?.name || fallbackCat,
            dominantCategoryId: matchedFallback?.id
        };
    }

    let missingCount = 0;
    const itemsWithCategoryIds: ResolvedReceiptItem[] = [];

    for (const item of params.proratedSelectedItems) {
        const rawCat = (item.category || '').trim() || fallbackCat;
        const leafName = rawCat.includes('>') ? rawCat.split('>').pop()!.trim() : rawCat;
        if (!leafName) {
            missingCount += 1;
            continue;
        }

        const matchedCat =
            findMatchingCategory(params.categories, item.categoryId, rawCat, 'expense') ||
            (leafName !== rawCat ? findMatchingCategory(params.categories, undefined, leafName, 'expense') : undefined);

        itemsWithCategoryIds.push({
            ...item,
            category: matchedCat?.name || leafName,
            categoryId: matchedCat?.id,
            isReceivable: false
        });
    }

    if (missingCount > 0) {
        return {
            isValid: false,
            error: `Please select a category or assign a category to all selected items before saving (${missingCount} item${missingCount > 1 ? 's' : ''} uncategorized).`,
            itemsWithCategoryIds: [],
            dominantCategoryName: ''
        };
    }

    const dominant = pickDominantWeightedCategory(
        itemsWithCategoryIds.map((item) => ({
            category: item.category,
            categoryId: item.categoryId,
            weight: item.proratedTotal || item.price || 0
        })),
        params.categories,
        fallbackCat
    );

    return {
        isValid: true,
        itemsWithCategoryIds,
        dominantCategoryName: dominant.categoryName,
        dominantCategoryId: dominant.categoryId
    };
}

/**
 * @purpose Aggregates weighted item amounts to select the highest-value category and its paired Firestore ID.
 */
function pickDominantWeightedCategory(
    weightedItems: Array<{ category: string; categoryId?: string; weight: number }>,
    categories: CategoryRefLike[],
    fallbackName: string = ''
): { categoryName: string; categoryId?: string } {
    const catWeights: Record<string, { total: number; categoryId?: string }> = {};
    for (const item of weightedItems) {
        if (!item.category) continue;
        if (!catWeights[item.category]) {
            catWeights[item.category] = { total: 0, categoryId: item.categoryId };
        }
        catWeights[item.category].total += item.weight;
        if (!catWeights[item.category].categoryId && item.categoryId) {
            catWeights[item.category].categoryId = item.categoryId;
        }
    }

    const sortedDominant = Object.entries(catWeights).sort((a, b) => b[1].total - a[1].total);
    const categoryName = sortedDominant[0]?.[0] || fallbackName;
    const categoryId =
        sortedDominant[0]?.[1]?.categoryId ||
        (categoryName ? findMatchingCategory(categories, undefined, categoryName, 'expense')?.id : undefined);
    return { categoryName, categoryId };
}

/**
 * @purpose Resolves Copilot receipt line items strictly against the user's configured categories before auto-staging.
 * @primitive CopilotReceiptStagingGuard (Domain: EXP)
 * @invariant 1. Never auto-stages when items is empty, categories is empty, or any line item's suggestedCategory fails to match a configured category.
 * @invariant 2. When all items match, resolves dominantCategoryName by highest financial weight (totalPrice) rather than defaulting to items[0].
 * @sideEffects Pure validation and aggregation; zero mutations.
 */
export function resolveCopilotReceiptStaging(params: {
    items: CopilotReceiptItemInput[];
    categories: CategoryRefLike[];
    totalAmount?: number;
}): CopilotReceiptStagingResolution {
    if (params.items.length === 0 || params.categories.length === 0) {
        return {
            canAutoStage: false,
            categorySplits: [],
            itemizedBreakdown: [],
            unmatchedItemNames: params.items.map((item) => item.name)
        };
    }

    const unmatchedItemNames: string[] = [];
    const itemizedBreakdown: CopilotReceiptStagingResolution['itemizedBreakdown'] = [];
    const personalInputs: Array<{
        name: string;
        quantity?: number;
        rawPrice: number;
        proratedAmount: number;
        category: string;
        categoryId?: string;
    }> = [];

    for (const item of params.items) {
        const rawSuggested = (item.suggestedCategory || '').trim();
        const leafName = rawSuggested.includes('>') ? rawSuggested.split('>').pop()!.trim() : rawSuggested;
        const matchedCat = rawSuggested
            ? (
                findMatchingCategory(params.categories, undefined, rawSuggested, 'expense') ||
                (leafName !== rawSuggested
                    ? findMatchingCategory(params.categories, undefined, leafName, 'expense')
                    : undefined)
            )
            : undefined;

        if (!matchedCat) {
            unmatchedItemNames.push(item.name);
            continue;
        }

        itemizedBreakdown.push({
            name: item.name,
            price: item.totalPrice,
            category: matchedCat.name,
            ...(matchedCat.id ? { categoryId: matchedCat.id } : {})
        });
        personalInputs.push({
            name: item.name,
            quantity: item.quantity,
            rawPrice: item.totalPrice,
            proratedAmount: item.totalPrice,
            category: matchedCat.name,
            ...(matchedCat.id ? { categoryId: matchedCat.id } : {})
        });
    }

    if (unmatchedItemNames.length > 0 || itemizedBreakdown.length === 0) {
        return {
            canAutoStage: false,
            categorySplits: [],
            itemizedBreakdown: [],
            unmatchedItemNames
        };
    }

    const rawSum = personalInputs.reduce((sum, item) => sum + Math.max(0, Number(item.rawPrice) || 0), 0);
    const targetTotal = typeof params.totalAmount === 'number' && Number.isFinite(params.totalAmount) && params.totalAmount > 0
        ? params.totalAmount
        : rawSum;

    const canonical = buildCanonicalReceiptSplits({
        totalReceiptItemCount: personalInputs.length,
        breakdownTotal: targetTotal,
        personalPayableTotal: targetTotal,
        personalItems: personalInputs,
        receivableItems: [],
        categories: params.categories
    });

    const dominant = canonical.categorySplits.length > 0
        ? { categoryName: canonical.dominantCategoryName, categoryId: canonical.dominantCategoryId }
        : pickDominantWeightedCategory(
            itemizedBreakdown.map((item) => ({
                category: item.category,
                categoryId: item.categoryId,
                weight: item.price || 0
            })),
            params.categories
        );

    return {
        canAutoStage: true,
        dominantCategoryName: dominant.categoryName,
        dominantCategoryId: dominant.categoryId,
        categorySplits: canonical.categorySplits,
        ...(canonical.transactionDetails ? { transactionDetails: canonical.transactionDetails } : {}),
        itemizedBreakdown,
        unmatchedItemNames: []
    };
}
