/**
 * @purpose Multimodal intelligence service wrapping Google Gen AI SDK for OCR receipt parsing and verbatim speech-to-text transcription.
 *
 * @primitive Multimodal Gemini Service
 *
 * @invariant 1. Must check weekly AI usage limits before model execution.
 * @invariant 2. Must record token consumption in Firestore after successful calls.
 * @invariant 3. Speech transcription must remain verbatim without translation or grammar correction.
 *
 * @sideEffects Calls external Gemini API via Vertex AI; writes usage token records to Firestore.
 *
 * @whyNot Direct client API calls: Centralizing Gemini calls in the MCP server protects API credentials, enforces usage quotas, and normalizes structured schemas.
 */

import { GoogleGenAI, Type, Schema } from '@google/genai';
import { recordUsage, checkUsageLimits } from '../usage.js';
import { handleGetAccounts } from '../tools/accounts.js';
import { handleGetCategories } from '../tools/index.js';
import { GEMINI_DEFAULT_MODEL, GEMINI_FALLBACK_MODEL } from '../config/models.js';

// Initialize the official Google Gen AI SDK using Application Default Credentials (ADC) via Vertex AI
const ai = new GoogleGenAI({
    vertexai: true,
    project: process.env.GOOGLE_CLOUD_PROJECT || 'meowie-accounts-b85ee',
    location: process.env.GOOGLE_CLOUD_LOCATION || 'global'
});

// -----------------------------------------------------------------------------
// 1. DATA TYPES & SCHEMAS
// -----------------------------------------------------------------------------

/**
 * @purpose Itemized line-item extracted from a receipt image with pricing and suggested category.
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
 * @purpose Structured breakdown of parsed receipt data including merchant, date, tax, subtotal, and items.
 */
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
                    suggestedCategory: {
                        type: Type.STRING,
                        description: 'Closest matching category from user categories, or empty string "" if none match'
                    }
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
 * @purpose Normalizes an OCR-extracted category string strictly against the user's configured categories.
 * @invariant Never falls back to 'Food & Dining' or userCategories[0]; returns '' when userCategories is empty, rawCategory is empty/'null', or rawCategory does not match any user category (full path or leaf segment, case-insensitive).
 * @sideEffects Pure transformation; zero mutations.
 */
export function resolveReceiptSuggestedCategory(
    rawCategory: unknown,
    userCategories: string[] = []
): string {
    const valid = userCategories.map((c) => c.trim()).filter(Boolean);
    if (valid.length === 0) {
        return '';
    }

    const raw = typeof rawCategory === 'string' ? rawCategory.trim() : '';
    if (!raw || raw.toLowerCase() === 'null') {
        return '';
    }

    const rawLower = raw.toLowerCase();
    const rawLeafLower = (raw.includes('>') ? raw.split('>').pop()!.trim() : raw).toLowerCase();
    if (!rawLeafLower) {
        return '';
    }

    const exactMatch = valid.find((c) => c.toLowerCase() === rawLower);
    if (exactMatch) {
        return exactMatch;
    }

    const leafMatch = valid.find(
        (c) => (c.includes('>') ? c.split('>').pop()!.trim() : c).toLowerCase() === rawLeafLower
    );
    return leafMatch || '';
}

/**
 * @purpose Parses a receipt image using Gemini 2.5 Flash with high visual resolution.
 *          Automatically checks weekly usage limits and records token consumption.
 */
export async function parseReceiptWithGemini(
    userId: string,
    imageBase64: string,
    mimeType: string = 'image/jpeg',
    userCategories: string[] = []
): Promise<ReceiptBreakdown> {
    // 1. Verify weekly usage limits before calling model
    const limitCheck = await checkUsageLimits(userId, 'receipt_scan');
    if (!limitCheck.allowed) {
        throw new Error(limitCheck.reason || 'Weekly AI usage limit reached.');
    }

    const cleanedUserCategories = userCategories.map((c) => c.trim()).filter(Boolean);
    const categoryGuidance = cleanedUserCategories.length > 0
        ? `For each item, assign the closest category strictly from this list: ${cleanedUserCategories.join(', ')}. If none fit, output an empty string "". NEVER invent categories not on this list.`
        : `The user has no configured categories yet. Output an empty string "" for suggestedCategory on every item.`;

    const systemPrompt = `You are a high-precision OCR receipt parser. 
Extract the merchant name, date (YYYY-MM-DD), currency, line items, taxes, service charges, discounts, and total.
If the transaction date is missing, torn, or illegible on the receipt, output an empty string "". NEVER output the literal string "null" or placeholder words.
${categoryGuidance}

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
        model: GEMINI_DEFAULT_MODEL,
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
        await recordUsage(userId, 'receipt_scan', GEMINI_DEFAULT_MODEL, inputTokens, outputTokens);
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
            suggestedCategory: resolveReceiptSuggestedCategory(item.suggestedCategory, cleanedUserCategories),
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
// 3. VOICE AUDIO TRANSCRIPTION PIPELINE
// -----------------------------------------------------------------------------

/**
 * @purpose Builds acoustic disambiguation hints for voice transcription from the user's
 *          Firestore accounts and categories, merged with optional client-supplied hints.
 *          Firestore failures are logged and degrade gracefully to client hints only.
 */
export async function buildVoiceHints(userId: string, clientHints: unknown): Promise<string[]> {
    // 1. Sanitize client hints: if not an array, treat as []; keep only string, trim, non-empty, <= 80 chars
    const sanitizedClientHints: string[] = [];
    if (Array.isArray(clientHints)) {
        for (const h of clientHints) {
            if (typeof h === 'string') {
                const trimmed = h.trim();
                if (trimmed.length > 0 && trimmed.length <= 80) {
                    sanitizedClientHints.push(trimmed);
                }
            }
        }
    }

    // 2. Fetch accounts + categories in parallel from Firestore
    const serverHints: string[] = [];
    try {
        const [accounts, categories] = await Promise.all([
            handleGetAccounts(userId),
            handleGetCategories(userId, { type: 'all' })
        ]);

        for (const acc of accounts) {
            if (acc.name && typeof acc.name === 'string' && acc.name.trim()) {
                serverHints.push(acc.name.trim());
            }
            if (acc.fullName && typeof acc.fullName === 'string' && acc.fullName.trim()) {
                serverHints.push(acc.fullName.trim());
            }
        }

        for (const cat of categories) {
            if (cat.name && typeof cat.name === 'string' && cat.name.trim()) {
                serverHints.push(cat.name.trim());
            }
        }
    } catch (err) {
        console.warn('[VOICE_STT] Failed to load Firestore hints, using client hints only:', err);
    }

    // 3. Merge server hints first then client hints, dedupe case-insensitively, cap at 150 entries
    const combined = [...serverHints, ...sanitizedClientHints];
    const seen = new Set<string>();
    const deduplicated: string[] = [];

    for (const hint of combined) {
        const lower = hint.toLowerCase();
        if (!seen.has(lower)) {
            seen.add(lower);
            deduplicated.push(hint);
            if (deduplicated.length >= 150) {
                break;
            }
        }
    }

    return deduplicated;
}
// -----------------------------------------------------------------------------

/**
 * @purpose Transcribes user voice audio verbatim using Gemini Flash models with zero temperature.
 *          Strictly adheres to verbatim speech-to-text without translation of Taglish/Tagalog
 *          and without grammar corrections, using acoustic context hints for proper nouns.
 */
export async function transcribeAudioWithGemini(
    userId: string,
    audioBase64: string,
    mimeType: string = 'audio/webm',
    contextHints?: string[]
): Promise<string> {
    // 1. Check weekly AI usage limits
    const limitCheck = await checkUsageLimits(userId, 'voice_transcription');
    if (!limitCheck.allowed) {
        throw new Error(limitCheck.reason || 'Weekly AI usage limit reached.');
    }

    // 2. Strip data URL prefix if present (e.g. data:audio/webm;base64,...)
    const cleanBase64 = audioBase64.includes('base64,')
        ? audioBase64.split('base64,')[1].trim()
        : audioBase64.trim();

    // Clean MIME type to remove codec parameters (e.g. 'audio/webm;codecs=opus' -> 'audio/webm')
    const cleanMimeType = mimeType ? mimeType.split(';')[0].trim() : 'audio/webm';

    // 3. Build system instruction enforcing verbatim STT and acoustic disambiguation hints
    const hintsClause = contextHints && contextHints.length > 0
        ? `\nAcoustic disambiguation hints (spelling only, do not force if not heard): ${contextHints.join(', ')}`
        : '';

    const systemPrompt = `You are an expert, high-precision speech-to-text audio transcriber.
Transcribe the user's audio verbatim into text.
RULES:
1. Output ONLY the raw spoken words. Do NOT add preamble, markdown formatting, explanations, or quotes.
2. Maintain verbatim speech: preserve Philippine English, Tagalog, and Taglish expressions exactly as spoken (e.g. "GCash", "Maya", "BPI", "Jollibee", "Shopee", "Grab", "kuya", "po", "nalang", "nag-transfer"). Do NOT translate to standard English.
3. Do NOT fix grammar, do NOT embellish, and do NOT correct informal phrasing.
4. If acoustic disambiguation hints are provided below, use them ONLY as light contextual guidance for proper noun spelling (account names, categories, merchants). NEVER force-insert hints if they were not spoken.${hintsClause}`;

    let modelUsed = GEMINI_DEFAULT_MODEL;
    let response;

    try {
        response = await ai.models.generateContent({
            model: modelUsed,
            contents: [
                {
                    role: 'user',
                    parts: [
                        { text: systemPrompt },
                        {
                            inlineData: {
                                mimeType: cleanMimeType,
                                data: cleanBase64
                            }
                        }
                    ]
                }
            ],
            config: {
                temperature: 0.0
            }
        });
    } catch (primaryErr) {
        console.warn(`[VOICE_STT] Model ${modelUsed} failed, falling back to ${GEMINI_FALLBACK_MODEL}:`, primaryErr);
        modelUsed = GEMINI_FALLBACK_MODEL;
        response = await ai.models.generateContent({
            model: modelUsed,
            contents: [
                {
                    role: 'user',
                    parts: [
                        { text: systemPrompt },
                        {
                            inlineData: {
                                mimeType: cleanMimeType,
                                data: cleanBase64
                            }
                        }
                    ]
                }
            ],
            config: {
                temperature: 0.0
            }
        });
    }

    // 4. Record token usage
    const usage = response.usageMetadata;
    if (usage) {
        const inputTokens = usage.promptTokenCount || 0;
        const outputTokens = usage.candidatesTokenCount || 0;
        await recordUsage(userId, 'voice_transcription', modelUsed, inputTokens, outputTokens);
    }

    return response.text?.trim() || '';
}

