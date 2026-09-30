/**
 * Receipt OCR and Bill-Splitting Data Models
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
