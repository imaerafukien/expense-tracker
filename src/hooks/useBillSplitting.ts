import { useState, useMemo, useCallback } from 'react';
import type { ReceiptBreakdown, ReceiptItem } from '../types/receipt';

export interface ProratedItem {
    name: string;
    price: number;
    proratedTotal: number;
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
    // Selection state
    itemSelection: Record<string, boolean>;
    itemAssignments: Record<string, string>;

    // Actions
    toggleItem: (itemId: string) => void;
    setItemSelected: (itemId: string, selected: boolean) => void;
    selectAll: () => void;
    deselectAll: () => void;
    setItemAssignedContact: (itemId: string, contactId: string) => void;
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

    // When breakdown prop changes, adjust selection and assignment states
    if (breakdown !== prevBreakdown) {
        setPrevBreakdown(breakdown);
        if (breakdown?.items && breakdown.items.length > 0) {
            const initialSelection: Record<string, boolean> = {};
            breakdown.items.forEach(item => {
                initialSelection[item.id] = true;
            });
            setItemSelection(initialSelection);
        } else {
            setItemSelection({});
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

    // Action: Reset all selections and assignments
    const resetBillSplitting = useCallback(() => {
        setItemSelection({});
        setItemAssignments({});
    }, []);

    // Filter items that are currently selected (default is true if undefined)
    const selectedItems = useMemo<ReceiptItem[]>(() => {
        if (!breakdown?.items) return [];
        return breakdown.items.filter(item => itemSelection[item.id] !== false);
    }, [breakdown, itemSelection]);

    // Scaling factor for individual item proration: (total / subtotal)
    const scalingFactor = useMemo<number>(() => {
        if (!breakdown || breakdown.subtotal <= 0) return 1;
        return breakdown.total / breakdown.subtotal;
    }, [breakdown]);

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

        const selectedSubtotal = selectedItems.reduce((sum, item) => sum + item.totalPrice, 0);
        const ratio = breakdown.subtotal > 0 ? selectedSubtotal / breakdown.subtotal : 1;

        const sub = breakdown.subtotal || 0;
        const disc = breakdown.discount || 0;
        const tax = breakdown.tax || 0;
        const sc = breakdown.serviceCharge || 0;
        const tot = breakdown.total || 0;

        // Detect whether the items subtotal already includes VAT (e.g. Philippines/EU)
        // or if tax is added on top (e.g. US sales tax).
        const diffInclusive = Math.abs((sub - disc + sc) - tot);
        const diffExclusive = Math.abs((sub - disc + tax + sc) - tot);
        const isVatInclusive = tax === 0 || diffInclusive < diffExclusive;

        const proratedDiscount = disc * ratio;
        const proratedService = sc * ratio;
        const proratedTax = tax * ratio;

        // Core principle: Your payable share is ALWAYS the exact proportional share of what was actually paid!
        const payableTotal = Math.round(tot * ratio * 100) / 100;
        const excludedTotal = Math.max(0, tot - payableTotal);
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
    }, [breakdown, selectedItems, scalingFactor]);

    // Selected items with prorated price (ready for transaction itemized breakdown)
    const proratedSelectedItems = useMemo<ProratedItem[]>(() => {
        return selectedItems.map(item => ({
            name: item.name,
            price: item.totalPrice,
            proratedTotal: getProratedItemPrice(item.totalPrice)
        }));
    }, [selectedItems, getProratedItemPrice]);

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
        toggleItem,
        setItemSelected,
        selectAll,
        deselectAll,
        setItemAssignedContact,
        resetBillSplitting,
        calculations,
        selectedItems,
        proratedSelectedItems,
        unselectedAssignedItems,
        getProratedItemPrice
    };
}
