import { useState, useMemo, useCallback } from 'react';
import type { ReceiptBreakdown, ReceiptItem } from '../types/receipt';

export interface ProratedItem {
    name: string;
    price: number;
    proratedTotal: number;
    category?: string;
    categoryId?: string;
}

export interface AssignedDebtItem {
    item: ReceiptItem;
    contactId: string;
    proratedAmount: number;
}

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

export interface UseBillSplittingReturn {
    // Selection & categorization state
    itemSelection: Record<string, boolean>;
    itemAssignments: Record<string, string>;
    itemCategories: Record<string, string>;

    // Actions
    toggleItem: (itemId: string) => void;
    setItemSelected: (itemId: string, selected: boolean) => void;
    selectAll: () => void;
    deselectAll: () => void;
    setItemAssignedContact: (itemId: string, contactId: string) => void;
    setItemCategory: (itemId: string, category: string) => void;
    resetBillSplitting: () => void;

    // Derived values and collections
    calculations: BillSplittingCalculations;
    selectedItems: ReceiptItem[];
    proratedSelectedItems: ProratedItem[];
    unselectedAssignedItems: AssignedDebtItem[];
    getProratedItemPrice: (price: number) => number;
}

/**
 * Custom React Hook: useBillSplitting
 *
 * Encapsulates the bill-splitting state and mathematical proration engine.
 * Decouples domain math and state management from UI presentation.
 *
 * Features:
 * 1. Proportional math: Automatically prorates taxes, discounts, and service charges.
 * 2. VAT detection: Detects VAT-inclusive vs pre-tax receipts.
 * 3. Friend debt allocation: Tracks items assigned to contacts and computes their exact debt shares.
 */
export function useBillSplitting(breakdown: ReceiptBreakdown | null): UseBillSplittingReturn {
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
    const [itemCategories, setItemCategories] = useState<Record<string, string>>(() => {
        if (!breakdown?.items) return {};
        const init: Record<string, string> = {};
        breakdown.items.forEach(item => {
            if (item.suggestedCategory) init[item.id] = item.suggestedCategory;
        });
        return init;
    });

    // When breakdown prop changes, adjust selection, assignment, and category states
    if (breakdown !== prevBreakdown) {
        setPrevBreakdown(breakdown);
        if (breakdown?.items && breakdown.items.length > 0) {
            const initialSelection: Record<string, boolean> = {};
            const initialCategories: Record<string, string> = {};
            breakdown.items.forEach(item => {
                initialSelection[item.id] = true;
                if (item.suggestedCategory) initialCategories[item.id] = item.suggestedCategory;
            });
            setItemSelection(initialSelection);
            setItemCategories(initialCategories);
        } else {
            setItemSelection({});
            setItemCategories({});
        }
        setItemAssignments({});
    }

    // Action: Toggle a single item's selection
    const toggleItem = useCallback((itemId: string) => {
        setItemSelection(prev => ({
            ...prev,
            [itemId]: prev[itemId] === false ? true : false
        }));
    }, []);

    // Action: Set explicit selection for an item
    const setItemSelected = useCallback((itemId: string, selected: boolean) => {
        setItemSelection(prev => ({
            ...prev,
            [itemId]: selected
        }));
    }, []);

    // Action: Select all items
    const selectAll = useCallback(() => {
        if (!breakdown?.items) return;
        const allSelected: Record<string, boolean> = {};
        breakdown.items.forEach(item => {
            allSelected[item.id] = true;
        });
        setItemSelection(allSelected);
    }, [breakdown]);

    // Action: Deselect all items
    const deselectAll = useCallback(() => {
        if (!breakdown?.items) return;
        const allDeselected: Record<string, boolean> = {};
        breakdown.items.forEach(item => {
            allDeselected[item.id] = false;
        });
        setItemSelection(allDeselected);
    }, [breakdown]);

    // Action: Assign an unselected item to a contact for debt tracking
    const setItemAssignedContact = useCallback((itemId: string, contactId: string) => {
        setItemAssignments(prev => ({
            ...prev,
            [itemId]: contactId
        }));
    }, []);

    // Action: Assign a category to an individual receipt item
    const setItemCategory = useCallback((itemId: string, category: string) => {
        setItemCategories(prev => ({
            ...prev,
            [itemId]: category
        }));
    }, []);

    // Action: Reset all selections, assignments, and categories
    const resetBillSplitting = useCallback(() => {
        setItemSelection({});
        setItemAssignments({});
        setItemCategories({});
    }, []);

    // Filter items that are currently selected (default is true if undefined)
    const selectedItems = useMemo<ReceiptItem[]>(() => {
        if (!breakdown?.items) return [];
        return breakdown.items.filter(item => itemSelection[item.id] !== false);
    }, [breakdown, itemSelection]);

    // Raw items subtotal: The true mathematical sum of all items extracted from the receipt
    const rawItemsSubtotal = useMemo<number>(() => {
        if (!breakdown?.items || breakdown.items.length === 0) return breakdown?.subtotal || 0;
        return breakdown.items.reduce((sum, item) => sum + (item.totalPrice || 0), 0);
    }, [breakdown]);

    // Scaling factor for individual item proration: (total / rawItemsSubtotal)
    // As specified in receipt-parsing skill: k = Receipt Grand Total / Raw Items Subtotal
    const scalingFactor = useMemo<number>(() => {
        if (!breakdown || rawItemsSubtotal <= 0) return 1;
        return breakdown.total / rawItemsSubtotal;
    }, [breakdown, rawItemsSubtotal]);

    // Helper: calculate prorated price for an amount
    const getProratedItemPrice = useCallback((price: number): number => {
        return Math.round(price * scalingFactor * 100) / 100;
    }, [scalingFactor]);

    // Comprehensive bill-splitting and tax/discount proration calculations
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

        const selectedSubtotal = selectedItems.reduce((sum, item) => sum + (item.totalPrice || 0), 0);
        
        // Golden Invariant: When 100% of items are selected, ratio is strictly 1.0!
        const totalItemsCount = breakdown.items?.length || 0;
        const isAllSelected = totalItemsCount > 0 && selectedItems.length === totalItemsCount;
        
        // Compute selection ratio anchored to the raw items sum, never exceeding 1.0
        const ratio = isAllSelected 
            ? 1.0 
            : (rawItemsSubtotal > 0 ? Math.min(1, Math.max(0, selectedSubtotal / rawItemsSubtotal)) : 1);

        const disc = breakdown.discount || 0;
        const tax = breakdown.tax || 0;
        const sc = breakdown.serviceCharge || 0;
        const tot = breakdown.total || 0;

        // Detect whether the items subtotal already includes VAT (e.g. Philippines/EU)
        // or if tax is added on top (e.g. US sales tax).
        // First check explicit flag from breakdown, or compare differences using rawItemsSubtotal
        const diffInclusive = Math.abs((rawItemsSubtotal - disc + sc) - tot);
        const diffExclusive = Math.abs((rawItemsSubtotal - disc + tax + sc) - tot);
        const isVatInclusive = breakdown.isTaxInclusive !== undefined 
            ? breakdown.isTaxInclusive 
            : (tax === 0 || diffInclusive < diffExclusive);

        const proratedDiscount = Math.round(disc * ratio * 100) / 100;
        const proratedService = Math.round(sc * ratio * 100) / 100;
        const proratedTax = Math.round(tax * ratio * 100) / 100;

        // Core principle: Your payable share is ALWAYS the exact proportional share of what was actually paid!
        // When all items are selected, payableTotal MUST be exactly tot!
        const payableTotal = isAllSelected ? tot : Math.round(tot * ratio * 100) / 100;
        const excludedTotal = Math.max(0, Math.round((tot - payableTotal) * 100) / 100);
        const hasAddons = (tax > 0) || (sc > 0) || (disc > 0);

        return {
            selectedSubtotal,
            proratedTax,
            proratedService,
            proratedDiscount,
            payableTotal,
            excludedTotal,
            ratio,
            selectedCount: selectedItems.length,
            hasAddons,
            isVatInclusive,
            scalingFactor
        };
    }, [breakdown, selectedItems, rawItemsSubtotal, scalingFactor]);

    // Selected items with prorated price and individual category (ready for transaction itemized breakdown)
    const proratedSelectedItems = useMemo<ProratedItem[]>(() => {
        return selectedItems.map(item => ({
            name: item.name,
            price: item.totalPrice,
            proratedTotal: getProratedItemPrice(item.totalPrice),
            category: itemCategories[item.id] || item.suggestedCategory
        }));
    }, [selectedItems, getProratedItemPrice, itemCategories]);

    // Unselected items assigned to contacts (ready for creating debt records)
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
