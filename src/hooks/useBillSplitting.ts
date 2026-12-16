/**
 * @purpose Receipt Bill-Splitting and Add-on Proration Hook.
 *          Calculates proportional allocation of taxes, discounts, and service charges across itemized receipt lines,
 *          and manages item selection and contact counterparty debt assignments.
 *
 * @primitive BillSplittingState (Domain: EXP)
 *
 * @invariant 1. Proportional taxes, tips, and discounts strictly reconcile so that sum(proratedItems) equals total receipt payable.
 * @invariant 2. Items assigned to contacts generate unselected debt allocations with accurate prorated amounts.
 *
 * @sideEffects Pure client-side React state management; zero side effects.
 */

import { useState, useMemo, useCallback } from 'react';
import type { ReceiptBreakdown, ReceiptItem } from '../types/receipt';
import { findMatchingCategory, type CategoryRefLike } from '../utils/transactionSanitizers.ts';

/**
 * @purpose Receipt item structure holding raw price, prorated final price, quantity, and assigned category.
 */
export interface ProratedItem {
    id?: string;
    name: string;
    quantity?: number;
    price: number;
    proratedTotal: number;
    category?: string;
    categoryId?: string;
}

/**
 * @purpose Counterparty debt allocation container pairing a receipt item with a contact ID and prorated amount.
 */
export interface AssignedDebtItem {
    item: ReceiptItem;
    contactId: string;
    proratedAmount: number;
}

/**
 * @purpose Mathematical calculation summary of receipt subtotal, prorated add-ons, and final payable totals.
 */
export interface BillSplittingCalculations {
    selectedSubtotal: number;
    proratedTax: number;
    proratedService: number;
    proratedDiscount: number;
    payableTotal: number;
    excludedTotal: number;
    ratio: number;
    selectedCount: number;
    hasAddons: boolean;
    isVatInclusive: boolean;
    scalingFactor: number;
}

/**
 * @purpose State variables and mutation handlers returned by useBillSplitting hook.
 */
export interface UseBillSplittingReturn {
    // Selection & categorization state
    itemSelection: Record<string, boolean>;
    itemAssignments: Record<string, string>;
    itemCategories: Record<string, string>;
    itemCategoryIds: Record<string, string>;

    // Actions
    toggleItem: (itemId: string) => void;
    setItemSelected: (itemId: string, selected: boolean) => void;
    selectAll: () => void;
    deselectAll: () => void;
    setItemAssignedContact: (itemId: string, contactId: string) => void;
    setItemCategory: (itemId: string, category: string, categoryId?: string) => void;
    resetBillSplitting: () => void;

    // Derived values and collections
    calculations: BillSplittingCalculations;
    selectedItems: ReceiptItem[];
    proratedSelectedItems: ProratedItem[];
    unselectedAssignedItems: AssignedDebtItem[];
    getProratedItemPrice: (price: number) => number;
}

/**
 * @purpose Resolves initial per-item category names and Firestore categoryIds from OCR suggestions,
 *          restricting pre-population to configured expense categories when `categories` is provided (AGE-56).
 */
function buildInitialItemCategoryMaps(
    items: readonly ReceiptItem[] | undefined,
    categories?: readonly CategoryRefLike[]
): { names: Record<string, string>; ids: Record<string, string> } {
    const names: Record<string, string> = {};
    const ids: Record<string, string> = {};
    if (!items || items.length === 0) return { names, ids };

    for (const item of items) {
        if (!item.suggestedCategory) continue;
        if (categories) {
            const matched = findMatchingCategory([...categories], undefined, item.suggestedCategory, 'expense');
            if (matched) {
                names[item.id] = matched.name;
                if (matched.id) {
                    ids[item.id] = matched.id;
                }
            }
        } else {
            names[item.id] = item.suggestedCategory;
        }
    }
    return { names, ids };
}

/**
 * @purpose Encapsulates the bill-splitting state and mathematical proration engine for OCR receipts.
 *
 * @param breakdown Analyzed receipt breakdown or null.
 * @param categories Optional configured user categories to validate OCR suggestedCategory matches.
 * @returns Comprehensive calculations, selection state, and action handlers.
 */
export function useBillSplitting(
    breakdown: ReceiptBreakdown | null,
    categories?: readonly CategoryRefLike[]
): UseBillSplittingReturn {
    const [prevBreakdown, setPrevBreakdown] = useState<ReceiptBreakdown | null>(breakdown);
    const [itemSelection, setItemSelection] = useState<Record<string, boolean>>(() => {
        if (!breakdown?.items) return {};
        const init: Record<string, boolean> = {};
        breakdown.items.forEach(item => {
            init[item.id] = true;
        });
        return init;
    });
    const [itemAssignments, setItemAssignments] = useState<Record<string, string>>({});
    const [itemCategories, setItemCategories] = useState<Record<string, string>>(
        () => buildInitialItemCategoryMaps(breakdown?.items, categories).names
    );
    const [itemCategoryIds, setItemCategoryIds] = useState<Record<string, string>>(
        () => buildInitialItemCategoryMaps(breakdown?.items, categories).ids
    );

    // When breakdown prop changes, adjust selection, assignment, and category states
    if (breakdown !== prevBreakdown) {
        setPrevBreakdown(breakdown);
        if (breakdown?.items && breakdown.items.length > 0) {
            const initialSelection: Record<string, boolean> = {};
            breakdown.items.forEach(item => {
                initialSelection[item.id] = true;
            });
            const initialMaps = buildInitialItemCategoryMaps(breakdown.items, categories);
            setItemSelection(initialSelection);
            setItemCategories(initialMaps.names);
            setItemCategoryIds(initialMaps.ids);
        } else {
            setItemSelection({});
            setItemCategories({});
            setItemCategoryIds({});
        }
        setItemAssignments({});
    }

    const toggleItem = useCallback((itemId: string) => {
        setItemSelection(prev => ({
            ...prev,
            [itemId]: !prev[itemId]
        }));
    }, []);

    const setItemSelected = useCallback((itemId: string, selected: boolean) => {
        setItemSelection(prev => ({
            ...prev,
            [itemId]: selected
        }));
    }, []);

    const selectAll = useCallback(() => {
        if (!breakdown?.items) return;
        const all: Record<string, boolean> = {};
        breakdown.items.forEach(item => {
            all[item.id] = true;
        });
        setItemSelection(all);
    }, [breakdown]);

    const deselectAll = useCallback(() => {
        if (!breakdown?.items) return;
        const none: Record<string, boolean> = {};
        breakdown.items.forEach(item => {
            none[item.id] = false;
        });
        setItemSelection(none);
    }, [breakdown]);

    const setItemAssignedContact = useCallback((itemId: string, contactId: string) => {
        setItemAssignments(prev => {
            if (!contactId) {
                const next = { ...prev };
                delete next[itemId];
                return next;
            }
            return {
                ...prev,
                [itemId]: contactId
            };
        });
    }, []);

    const setItemCategory = useCallback((itemId: string, category: string, categoryId?: string) => {
        setItemCategories(prev => ({
            ...prev,
            [itemId]: category
        }));
        setItemCategoryIds(prev => {
            if (!categoryId) {
                const next = { ...prev };
                delete next[itemId];
                return next;
            }
            return {
                ...prev,
                [itemId]: categoryId
            };
        });
    }, []);

    const resetBillSplitting = useCallback(() => {
        if (!breakdown?.items) return;
        const resetSel: Record<string, boolean> = {};
        breakdown.items.forEach(item => {
            resetSel[item.id] = true;
        });
        const resetMaps = buildInitialItemCategoryMaps(breakdown.items, categories);
        setItemSelection(resetSel);
        setItemCategories(resetMaps.names);
        setItemCategoryIds(resetMaps.ids);
        setItemAssignments({});
    }, [breakdown, categories]);

    // Proportional Math Calculations
    const calculations = useMemo<BillSplittingCalculations>(() => {
        if (!breakdown) {
            return {
                selectedSubtotal: 0,
                proratedTax: 0,
                proratedService: 0,
                proratedDiscount: 0,
                payableTotal: 0,
                excludedTotal: 0,
                ratio: 1,
                selectedCount: 0,
                hasAddons: false,
                isVatInclusive: false,
                scalingFactor: 1
            };
        }

        const items = breakdown.items || [];
        const rawSubtotal = items.reduce((sum, item) => sum + (item.totalPrice || 0), 0);
        const subtotal = breakdown.subtotal > 0 ? breakdown.subtotal : rawSubtotal;

        // Selected items total
        let selectedSubtotal = 0;
        let selectedCount = 0;
        items.forEach(item => {
            if (itemSelection[item.id]) {
                selectedSubtotal += item.totalPrice || 0;
                selectedCount++;
            }
        });

        // Determine if tax is already embedded in item prices
        const isVatInclusive = breakdown.isTaxInclusive === true ||
            (breakdown.subtotal > 0 && Math.abs(breakdown.subtotal - breakdown.total) < 0.05 && breakdown.tax > 0);

        const tax = breakdown.tax || 0;
        const service = breakdown.serviceCharge || 0;
        const discount = breakdown.discount || 0;
        const hasAddons = tax > 0 || service > 0 || discount > 0;

        // Avoid divide-by-zero
        const ratio = subtotal > 0 ? selectedSubtotal / subtotal : 0;

        // If all items are selected, use exact breakdown numbers to avoid rounding error
        const isAllSelected = items.length > 0 && selectedCount === items.length;

        const proratedTax = isAllSelected ? tax : Math.round(tax * ratio * 100) / 100;
        const proratedService = isAllSelected ? service : Math.round(service * ratio * 100) / 100;
        const proratedDiscount = isAllSelected ? discount : Math.round(discount * ratio * 100) / 100;

        // Payable total calculation: If VAT is inclusive, don't re-add tax to subtotal
        let payableTotal: number;
        if (isAllSelected && breakdown.total > 0) {
            payableTotal = breakdown.total;
        } else if (isVatInclusive) {
            payableTotal = Math.max(0, Math.round((selectedSubtotal + proratedService - proratedDiscount) * 100) / 100);
        } else {
            payableTotal = Math.max(0, Math.round((selectedSubtotal + proratedTax + proratedService - proratedDiscount) * 100) / 100);
        }

        const excludedTotal = Math.max(0, Math.round((breakdown.total - payableTotal) * 100) / 100);
        const scalingFactor = selectedSubtotal > 0 ? payableTotal / selectedSubtotal : 1;

        return {
            selectedSubtotal: Math.round(selectedSubtotal * 100) / 100,
            proratedTax,
            proratedService,
            proratedDiscount,
            payableTotal,
            excludedTotal,
            ratio,
            selectedCount,
            hasAddons,
            isVatInclusive,
            scalingFactor
        };
    }, [breakdown, itemSelection]);

    // Scaling multiplier for allocating taxes/discounts down to individual items
    const getProratedItemPrice = useCallback((price: number): number => {
        if (!breakdown) return price;
        const items = breakdown.items || [];
        const rawSubtotal = items.reduce((sum, item) => sum + (item.totalPrice || 0), 0);
        const subtotal = breakdown.subtotal > 0 ? breakdown.subtotal : rawSubtotal;
        if (subtotal <= 0) return price;

        const isVatInclusive = breakdown.isTaxInclusive === true ||
            (breakdown.subtotal > 0 && Math.abs(breakdown.subtotal - breakdown.total) < 0.05 && breakdown.tax > 0);

        const tax = breakdown.tax || 0;
        const service = breakdown.serviceCharge || 0;
        const discount = breakdown.discount || 0;

        const ratio = price / subtotal;
        const itemTax = isVatInclusive ? 0 : tax * ratio;
        const itemService = service * ratio;
        const itemDiscount = discount * ratio;

        return Math.max(0, Math.round((price + itemTax + itemService - itemDiscount) * 100) / 100);
    }, [breakdown]);

    // Selected items formatted
    const selectedItems = useMemo<ReceiptItem[]>(() => {
        if (!breakdown?.items) return [];
        return breakdown.items.filter(item => itemSelection[item.id]);
    }, [breakdown, itemSelection]);

    // Selected items with prorated amounts
    const proratedSelectedItems = useMemo<ProratedItem[]>(() => {
        if (!breakdown?.items) return [];
        return breakdown.items
            .filter(item => itemSelection[item.id])
            .map(item => ({
                id: item.id,
                name: item.name,
                quantity: item.quantity,
                price: item.totalPrice,
                proratedTotal: getProratedItemPrice(item.totalPrice),
                category: itemCategories[item.id] || item.category,
                categoryId: itemCategoryIds[item.id] || item.categoryId
            }));
    }, [breakdown, itemSelection, itemCategories, itemCategoryIds, getProratedItemPrice]);

    // Items excluded from personal expense but assigned to a contact (Accounts Receivable)
    const unselectedAssignedItems = useMemo<AssignedDebtItem[]>(() => {
        if (!breakdown?.items) return [];
        return breakdown.items
            .filter(item => itemSelection[item.id] === false && Boolean(itemAssignments[item.id]))
            .map(item => ({
                item,
                contactId: itemAssignments[item.id],
                proratedAmount: getProratedItemPrice(item.totalPrice)
            }));
    }, [breakdown, itemSelection, itemAssignments, getProratedItemPrice]);

    return {
        itemSelection,
        itemAssignments,
        itemCategories,
        itemCategoryIds,
        toggleItem,
        setItemSelected,
        selectAll,
        deselectAll,
        setItemAssignedContact,
        setItemCategory,
        resetBillSplitting,
        calculations,
        selectedItems,
        proratedSelectedItems,
        unselectedAssignedItems,
        getProratedItemPrice
    };
}
