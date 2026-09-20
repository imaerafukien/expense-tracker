import { GoogleGenAI, Type, Schema } from '@google/genai';
import { recordUsage, checkUsageLimits } from '../usage.js';

// Initialize the official Google Gen AI SDK using Application Default Credentials (ADC) via Vertex AI
const ai = new GoogleGenAI({
    vertexai: true,
    project: process.env.GOOGLE_CLOUD_PROJECT || 'meowie-accounts-b85ee',
    location: process.env.GOOGLE_CLOUD_LOCATION || 'global'
});

// -----------------------------------------------------------------------------
// 1. DATA TYPES & SCHEMAS
// -----------------------------------------------------------------------------

export interface ReceiptItem {
    id: string;
    name: string;
    quantity: number;
    unitPrice: number;
    totalPrice: number;
    suggestedCategory: string;
    selected: boolean;
}

export interface ReceiptBreakdown {
    merchant: string;
    date: string;
    currency: string;
    isTaxInclusive: boolean;
    subtotal: number;
    tax: number;
    serviceCharge: number;
    discount: number;
    total: number;
    items: ReceiptItem[];
    confidenceScore: number;
}

const ReceiptBreakdownSchema: Schema = {
    type: Type.OBJECT,
    properties: {
        merchant: { type: Type.STRING, description: 'Store, merchant, or establishment name' },
        date: { type: Type.STRING, description: 'Transaction date in YYYY-MM-DD format' },
        currency: { type: Type.STRING, description: 'Currency code (e.g. PHP, USD)' },
        isTaxInclusive: {
            type: Type.BOOLEAN,
            description: 'True if line item prices already include VAT/sales tax (e.g. Philippines 12% VAT, UK/EU, Australia). False if tax is added on top.'
        },
        subtotal: { type: Type.NUMBER, description: 'Sum of all line items as printed on the receipt' },
        tax: { type: Type.NUMBER, description: 'Sales tax or VAT amount (0 if none)' },
        serviceCharge: { type: Type.NUMBER, description: 'Service charge or gratuity (0 if none)' },
        discount: { type: Type.NUMBER, description: 'Total discounts applied (0 if none)' },
        total: { type: Type.NUMBER, description: 'Final payable grand total charged' },
        items: {
            type: Type.ARRAY,
            items: {
                type: Type.OBJECT,
                properties: {
                    id: { type: Type.STRING, description: 'Unique item identifier like item-1, item-2' },
                    name: { type: Type.STRING, description: 'Item name or description' },
                    quantity: { type: Type.NUMBER, description: 'Quantity purchased (default 1)' },
                    unitPrice: { type: Type.NUMBER, description: 'Price per individual unit' },
                    totalPrice: { type: Type.NUMBER, description: 'Total price for this line item' },
                    suggestedCategory: { type: Type.STRING, description: 'Closest matching category from user categories' },
                    selected: { type: Type.BOOLEAN, description: 'Always true by default' }
                },
                required: ['id', 'name', 'quantity', 'unitPrice', 'totalPrice', 'suggestedCategory', 'selected']
            }
        },
        confidenceScore: { type: Type.NUMBER, description: 'Confidence score between 0.0 and 1.0' }
    },
    required: ['merchant', 'date', 'currency', 'isTaxInclusive', 'subtotal', 'tax', 'serviceCharge', 'discount', 'total', 'items']
};

// -----------------------------------------------------------------------------
// 2. MULTIMODAL RECEIPT INGESTION PIPELINE
// -----------------------------------------------------------------------------

/**
 * Parses a receipt image using Gemini 2.5 Flash with high visual resolution.
 * Automatically checks weekly usage limits and records token consumption.
 */
export async function parseReceiptWithGemini(
    userId: string,
    imageBase64: string,
    mimeType: string = 'image/jpeg',
    userCategories: string[] = ['Food & Dining', 'Transportation', 'Housing & Rent', 'Utilities & Bills', 'Shopping & Leisure']
): Promise<ReceiptBreakdown> {
    // 1. Verify weekly usage limits before calling model
    const limitCheck = await checkUsageLimits(userId, 'receipt_scan');
    if (!limitCheck.allowed) {
        throw new Error(limitCheck.reason || 'Weekly AI usage limit reached.');
    }

    const systemPrompt = `You are a high-precision OCR receipt parser. 
Extract the merchant name, date (YYYY-MM-DD), currency, line items, taxes, service charges, discounts, and total.
For each item, assign the closest category from this list: ${userCategories.join(', ')}.
Determine if item prices already include tax (e.g. Philippines 12% VAT, EU, UK, Australia):
- If item prices already include tax, set isTaxInclusive = true. On these receipts: total = subtotal - discount + serviceCharge.
- If tax is added on top of item prices (e.g. US, Canada), set isTaxInclusive = false. On these receipts: total = subtotal - discount + tax + serviceCharge.
Generate unique item IDs like item-1, item-2, etc.`;

    // Strip data URL prefix if present (e.g. data:image/jpeg;base64,...)
    const cleanBase64 = imageBase64.includes('base64,')
        ? imageBase64.split('base64,')[1].trim()
        : imageBase64.trim();

    const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
            {
                role: 'user',
                parts: [
                    { text: systemPrompt },
                    {
                        inlineData: {
                            mimeType,
                            data: cleanBase64
                        }
                    }
                ]
            }
        ],
        config: {
            responseMimeType: 'application/json',
            responseSchema: ReceiptBreakdownSchema,
            temperature: 0.1
        }
    });

    // 2. Extract and record token usage
    const usage = response.usageMetadata;
    if (usage) {
        const inputTokens = usage.promptTokenCount || 0;
        const outputTokens = usage.candidatesTokenCount || 0;
        await recordUsage(userId, 'receipt_scan', 'gemini-2.5-flash', inputTokens, outputTokens);
    }

    const text = response.text?.trim() || '{}';
    return JSON.parse(text) as ReceiptBreakdown;
}

