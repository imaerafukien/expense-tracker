import { GoogleGenAI, Type, Schema } from '@google/genai';
import { recordUsage, checkUsageLimits } from '../usage.js';
import {
    handleGetCategories,
    handleGetAccounts,
    handleAddTransaction,
    handleGetUsage,
    GetCategoriesSchema,
    GetAccountsSchema,
    AddTransactionSchema,
    GetUsageSchema
} from '../tools/index.js';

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
                    name: { type: Type.STRING, description: 'Item name or description' },
                    quantity: { type: Type.NUMBER, description: 'Quantity purchased (default 1)' },
                    unitPrice: { type: Type.NUMBER, description: 'Price per individual unit' },
                    totalPrice: { type: Type.NUMBER, description: 'Total price for this line item' },
                    suggestedCategory: { type: Type.STRING, description: 'Closest matching category from user categories' }
                },
                required: ['name', 'quantity', 'totalPrice', 'suggestedCategory']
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
If the transaction date is missing, torn, or illegible on the receipt, output an empty string "". NEVER output the literal string "null" or placeholder words.
For each item, assign the closest category from this list: ${userCategories.join(', ')}.

CRITICAL RULES FOR SUBTOTAL, DISCOUNTS & TAXES:
- "subtotal" is the gross sum of all purchased line items before discounts are subtracted. On Philippine receipts (BIR) or receipts with tax summaries, DO NOT use "VATable Sales" or "Net Sales" as the subtotal.
- "discount" is any savings, promotional reductions (e.g. "TOTAL SAVINGS", "B1T1", promos), or vouchers applied.
- "tax" is the VAT or sales tax printed.
- If item prices already include tax (e.g. Philippines 12% VAT, EU, UK, Australia): set isTaxInclusive = true. On these receipts, total = subtotal - discount + serviceCharge. The VAT amount is an informational breakdown, NOT an extra surcharge.
- If tax is added on top of item prices (e.g. US, Canada): set isTaxInclusive = false. On these receipts: total = subtotal - discount + tax + serviceCharge.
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
            temperature: 0.1,
            thinkingConfig: {
                thinkingBudget: 1024
            }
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
    const parsed = JSON.parse(text) as ReceiptBreakdown;
    
    // Defensive sanitization: Prevent literal "null" or non-ISO dates from polluting ledger
    if (parsed && (parsed.date === 'null' || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.date))) {
        parsed.date = '';
    }

    // Normalize items: populate UI identifiers, selection status, and safe price defaults
    if (parsed && Array.isArray(parsed.items)) {
        parsed.items = parsed.items.map((item, index) => ({
            id: item.id || `item-${index + 1}`,
            name: item.name || 'Unnamed item',
            quantity: typeof item.quantity === 'number' && item.quantity > 0 ? item.quantity : 1,
            unitPrice: typeof item.unitPrice === 'number' ? item.unitPrice : ((item.totalPrice || 0) / (item.quantity || 1)),
            totalPrice: typeof item.totalPrice === 'number' ? item.totalPrice : 0,
            suggestedCategory: item.suggestedCategory || (userCategories[0] || 'Food & Dining'),
            selected: true
        }));

        // Reconcile subtotal, tax inclusiveness, and discounts against actual parsed items
        if (parsed.items.length > 0) {
            const rawItemsSum = parsed.items.reduce((sum, item) => sum + (item.totalPrice || 0), 0);
            const roundedItemsSum = Math.round(rawItemsSum * 100) / 100;
            const disc = typeof parsed.discount === 'number' ? parsed.discount : 0;
            const tax = typeof parsed.tax === 'number' ? parsed.tax : 0;
            const sc = typeof parsed.serviceCharge === 'number' ? parsed.serviceCharge : 0;
            const tot = typeof parsed.total === 'number' ? parsed.total : 0;

            // Check if raw items sum minus discount matches total (Tax inclusive)
            if (Math.abs((roundedItemsSum - disc + sc) - tot) <= 1.0) {
                parsed.isTaxInclusive = true;
                parsed.subtotal = roundedItemsSum;
            } else if (Math.abs((roundedItemsSum - disc + tax + sc) - tot) <= 1.0) {
                // Raw items sum minus discount plus tax matches total (Tax exclusive)
                parsed.isTaxInclusive = false;
                parsed.subtotal = roundedItemsSum;
            } else if (!parsed.subtotal || Math.abs(parsed.subtotal - roundedItemsSum) > 5) {
                // Fallback: If subtotal was set to VATable base (e.g. 4710.71 instead of 6494.62),
                // always trust the true sum of line items as the subtotal.
                parsed.subtotal = roundedItemsSum;
            }
        }
    }

    return parsed;
}


// -----------------------------------------------------------------------------
// 3. AGENT CHAT CO-PILOT PIPELINE WITH FUNCTION CALLING
// -----------------------------------------------------------------------------

export interface ChatMessage {
    role: 'user' | 'model';
    text: string;
}

/**
 * Handles conversational queries with function-calling support for live financial tools.
 */
export async function runAgentChat(
    userId: string,
    history: ChatMessage[],
    newMessage: string
): Promise<{ reply: string; toolCallsExecuted?: string[] }> {
    // 1. Verify weekly usage limits
    const limitCheck = await checkUsageLimits(userId, 'agent_chat');
    if (!limitCheck.allowed) {
        return { reply: limitCheck.reason || "You have reached your weekly interaction limit. Resets every Monday." };
    }


    // Define function declarations for Gemini
    const tools: any[] = [
        {
            functionDeclarations: [
                {
                    name: 'get_categories',
                    description: 'Retrieve all available spending and income categories for the user.',
                    parameters: {
                        type: Type.OBJECT,
                        properties: {
                            type: { type: Type.STRING, enum: ['income', 'expense', 'all'] }
                        }
                    }
                },
                {
                    name: 'get_accounts',
                    description: 'Retrieve all payment accounts, banks, and digital wallets for the user.',
                    parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                    name: 'get_usage',
                    description: 'Retrieve the user’s current weekly AI usage statistics.',
                    parameters: { type: Type.OBJECT, properties: {} }
                },
                {
                    name: 'add_transaction',
                    description: 'Persist a verified financial transaction to the user’s records.',
                    parameters: {
                        type: Type.OBJECT,
                        properties: {
                            type: { type: Type.STRING, enum: ['income', 'expense', 'transfer'] },
                            amount: { type: Type.NUMBER },
                            category: { type: Type.STRING },
                            account: { type: Type.STRING },
                            date: { type: Type.STRING, description: 'YYYY-MM-DD' },
                            merchant: { type: Type.STRING },
                            note: { type: Type.STRING }
                        },
                        required: ['type', 'amount', 'date']
                    }
                }
            ]
        }
    ];

    const systemInstruction = `You are an expert personal financial assistant for an expense tracker application.
Help users understand their spending, categorize expenses, and record transactions.
When asked about accounts, categories, or usage, call the corresponding tools.
Before calling add_transaction, ensure the user has confirmed the amount and details.
Be friendly, concise, and helpful.`;

    const formattedContents: any[] = [
        ...history.map(m => ({
            role: m.role,
            parts: [{ text: m.text }]
        })),
        {
            role: 'user',
            parts: [{ text: newMessage }]
        }
    ];

    let currentResponse = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: formattedContents,
        config: {
            systemInstruction,
            tools,
            temperature: 0.2
        }
    });

    // Record initial token usage
    if (currentResponse.usageMetadata) {
        await recordUsage(
            userId,
            'agent_chat',
            'gemini-2.5-flash',
            currentResponse.usageMetadata.promptTokenCount || 0,
            currentResponse.usageMetadata.candidatesTokenCount || 0
        );
    }

    const executedTools: string[] = [];

    // Check if model requested a tool/function call
    const functionCalls = currentResponse.functionCalls;
    if (functionCalls && functionCalls.length > 0) {
        const functionCall = functionCalls[0];
        const name = functionCall.name || '';
        const args = functionCall.args || {};
        if (name) executedTools.push(name);

        let toolResult: any;
        switch (name) {
            case 'get_categories': {
                const parsed = GetCategoriesSchema.parse(args || {});
                toolResult = await handleGetCategories(userId, parsed);
                break;
            }
            case 'get_accounts': {
                GetAccountsSchema.parse(args || {});
                toolResult = await handleGetAccounts(userId);
                break;
            }
            case 'get_usage': {
                GetUsageSchema.parse(args || {});
                toolResult = await handleGetUsage(userId);
                break;
            }
            case 'add_transaction': {
                const parsed = AddTransactionSchema.parse(args);
                toolResult = await handleAddTransaction(userId, parsed);
                break;
            }
            default:
                toolResult = { error: `Unknown tool: ${name}` };
        }

        // Send tool output back to model for final natural language response
        const followupResponse = await ai.models.generateContent({
            model: 'gemini-2.5-flash',
            contents: [
                ...formattedContents,
                {
                    role: 'model',
                    parts: [{ functionCall }]
                },
                {
                    role: 'user',
                    parts: [
                        {
                            functionResponse: {
                                name,
                                response: { result: toolResult }
                            }
                        }
                    ]
                }
            ],
            config: {
                systemInstruction,
                temperature: 0.2
            }
        });

        if (followupResponse.usageMetadata) {
            await recordUsage(
                userId,
                'agent_chat',
                'gemini-2.5-flash',
                followupResponse.usageMetadata.promptTokenCount || 0,
                followupResponse.usageMetadata.candidatesTokenCount || 0
            );
        }

        return {
            reply: followupResponse.text || 'Action processed.',
            toolCallsExecuted: executedTools
        };
    }


    return {
        reply: currentResponse.text || 'I did not catch that. How can I help you with your expenses?',
        toolCallsExecuted: executedTools
    };
}
