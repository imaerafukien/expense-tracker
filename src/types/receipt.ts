/**
 * @purpose Receipt OCR and Bill-Splitting Data Models.
 *          Defines granular line-item receipt breakdown structures for AI parsing and debt allocation.
 *
 * @primitive ReceiptBreakdown (Domain: EXP)
 */

/**
 * @purpose Granular line-item extracted from an analyzed receipt with pricing, quantity, and suggested categorization.
 */
export interface ReceiptItem {
    id: string;
    name: string;
    quantity: number;
    unitPrice: number;
    totalPrice: number;
    suggestedCategory: string;
    selected: boolean;
    category?: string;
    categoryId?: string;
}

/**
 * @purpose Comprehensive receipt breakdown containing merchant metadata, totals, taxes, discounts, and itemized lines.
 */
export interface ReceiptBreakdown {
    merchant: string;
    date: string;
    currency: string;
    subtotal: number;
    tax: number;
    serviceCharge: number;
    discount: number;
    total: number;
    items: ReceiptItem[];
    confidenceScore: number;
    isTaxInclusive?: boolean;
}
