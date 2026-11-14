/**
 * @purpose Backend API Client and Gateway Service.
 *          Provides type-safe HTTP communication with Cloud Run and Gemini AI services,
 *          supporting automated Bearer ID token injection, exponential timeouts, and ApiError wrapping.
 *
 * @primitive ApiGateway (Domain: EXP)
 *
 * @invariant Production builds strictly forbid localhost endpoint routing.
 *
 * @sideEffects Issues HTTP fetch network requests to backend services.
 */

import type { User } from 'firebase/auth';
import type { ReceiptBreakdown } from '../types/receipt';

// Relative reverse-proxy URL by default:
// In development: Vite proxies /api/* -> http://localhost:8080/api/*
// In production/staging: Firebase Hosting rewrites /api/** -> Cloud Run
/**
 * @purpose Base URL for backend reverse proxy or Cloud Run service.
 */
export const API_BASE_URL = import.meta.env.VITE_MCP_SERVER_URL || '';

// Fail-fast assertion: Prevent production builds from ever accidentally targeting localhost
if (import.meta.env.PROD && API_BASE_URL.includes('localhost')) {
    throw new Error(
        `[FATAL] Production build cannot target localhost: "${API_BASE_URL}". Remove VITE_MCP_SERVER_URL to use relative reverse-proxy routing.`
    );
}

// -----------------------------------------------------------------------------
// 1. TIMEOUT DEFAULTS
// -----------------------------------------------------------------------------

/**
 * @purpose Default request timeout duration in milliseconds (30 seconds).
 */
export const DEFAULT_TIMEOUT_MS = 30_000;      // 30 seconds for standard requests

/**
 * @purpose Extended timeout duration in milliseconds for multimodal OCR receipt analysis (120 seconds).
 */
export const RECEIPT_TIMEOUT_MS = 120_000;     // 120 seconds (2 mins) for Gemini OCR on dense receipts & cold starts

/**
 * @purpose Timeout duration in milliseconds for AI copilot multi-turn chat generation (45 seconds).
 */
export const CHAT_TIMEOUT_MS = 45_000;         // 45 seconds for agentic LLM reasoning

// -----------------------------------------------------------------------------
// 2. ERROR MODELING
// -----------------------------------------------------------------------------

/**
 * @purpose Standardized API Error class preserving HTTP status codes, error codes, and failure classification.
 */
export class ApiError extends Error {
    readonly status?: number;
    readonly code?: string;
    readonly details?: unknown;

    constructor(message: string, status?: number, code?: string, details?: unknown) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.code = code;
        this.details = details;
        Object.setPrototypeOf(this, ApiError.prototype);
    }

    /** True if the request timed out before the server responded. */
    get isTimeout(): boolean {
        return this.code === 'TIMEOUT' || this.name === 'TimeoutError';
    }

    /** True if request failed due to client offline or DNS failure (no HTTP response). */
    get isNetworkError(): boolean {
        return this.status === undefined && !this.isTimeout;
    }

    /** True if the server rejected authorization (HTTP 401). */
    get isUnauthorized(): boolean {
        return this.status === 401;
    }

    /** True if client-side validation error (HTTP 4xx). */
    get isClientError(): boolean {
        return !!this.status && this.status >= 400 && this.status < 500;
    }

    /** True if backend service error (HTTP 5xx). */
    get isServerError(): boolean {
        return !!this.status && this.status >= 500;
    }
}

// -----------------------------------------------------------------------------
// 3. TYPES & DATA TRANSFER OBJECTS (DTOs)
// -----------------------------------------------------------------------------

/**
 * @purpose Request configuration options for HTTP client dispatch including auth user and timeout overrides.
 */
export interface RequestOptions {
    /** Authenticated Firebase user (used to obtain Bearer ID token) */
    user?: User | null;
    /** Request timeout in milliseconds (defaults to DEFAULT_TIMEOUT_MS) */
    timeoutMs?: number;
    /** Caller-supplied AbortSignal (e.g. from useEffect cleanup or UI cancel button) */
    signal?: AbortSignal;
    /** Additional HTTP headers */
    headers?: Record<string, string>;
    /** HTTP method */
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    /** Request body data (will be serialized to JSON if object) */
    body?: unknown;
    /** Internal retry flag to prevent infinite loops during auth token refresh */
    _isRetry?: boolean;
}

/**
 * @purpose Request payload for receipt image analysis including base64 image and user categories.
 */
export interface ParseReceiptPayload {
    imageBase64: string;
    mimeType?: string;
    userCategories?: string[];
}

/**
 * @purpose Backend response containing parsed receipt breakdown structure.
 */
export interface ParseReceiptResponse {
    success: boolean;
    breakdown: ReceiptBreakdown;
}

/**
 * @purpose Request payload for voice audio transcription including base64 audio data and phonetic hints.
 */
export interface TranscribeVoicePayload {
    audioBase64: string;
    mimeType?: string;
    hints?: string[];
}

/**
 * @purpose Backend response containing verbatim speech transcription text.
 */
export interface TranscribeVoiceResponse {
    success: boolean;
    text: string;
}

/**
 * @purpose Individual chat history message exchange between user and conversational AI model.
 */
export interface ChatMessage {
    role: 'user' | 'model';
    text: string;
}

/**
 * @purpose Request payload for AI chat query including conversation history.
 */
export interface ChatPayload {
    history: ChatMessage[];
    message: string;
}

/**
 * @purpose Server-staged high-value financial action requiring user confirmation.
 */
export interface StagedActionDto {
    id: string;
    actionType: string;
    description: string;
    payload: Record<string, unknown>;
    expiresAt: string;
    status: 'pending' | 'confirmed' | 'cancelled' | 'expired';
}

/**
 * @purpose Response from AI copilot containing assistant reply, tool executions, and staged actions.
 */
export interface ChatResponse {
    success: boolean;
    reply: string;
    toolCallsExecuted?: string[];
    pendingConfirmation?: boolean;
    stagedAction?: StagedActionDto;
    resolvedActionIds?: string[];
}

/**
 * @purpose Weekly token and quota consumption metrics for the current user.
 */
export interface UsageSummary {
    weekKey?: string;
    totalTokensThisWeek: number;
    agentCallsThisWeek: number;
    receiptScansThisWeek: number;
    lastUpdated?: string;
}

/**
 * @purpose API response wrapper for weekly usage statistics.
 */
export interface UsageResponse {
    success: boolean;
    summary: UsageSummary;
}

// -----------------------------------------------------------------------------
// 4. HELPER UTILITIES
// -----------------------------------------------------------------------------

/**
 * Normalizes options so callers can pass either a full RequestOptions object
 * or simply pass a Firebase User directly for backward-compatibility.
 */
function normalizeOptions(optionsOrUser?: RequestOptions | User | null): RequestOptions {
    if (!optionsOrUser) {
        return {};
    }
    // Check if the object is a Firebase User instance (has getIdToken method)
    if ('getIdToken' in optionsOrUser && typeof optionsOrUser.getIdToken === 'function') {
        return { user: optionsOrUser as User };
    }
    return optionsOrUser as RequestOptions;
}

/**
 * Resolves Firebase ID token and builds standard headers.
 */
async function buildHeaders(options: RequestOptions, forceRefresh: boolean = false): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...options.headers,
    };

    if (options.user && !headers['Authorization']) {
        try {
            const token = await options.user.getIdToken(forceRefresh);
            if (token) {
                headers['Authorization'] = `Bearer ${token}`;
            }
        } catch (err) {
            console.warn('[api] Could not retrieve Firebase ID token:', err);
        }
    }

    return headers;
}

// -----------------------------------------------------------------------------
// 5. CORE GENERIC REQUEST FUNCTION
// -----------------------------------------------------------------------------

/**
 * @purpose Generic, type-safe HTTP client function with timeout, abort signal forwarding, and rich ApiError extraction.
 *
 * @param endpoint Target API path.
 * @param options Request options including method, body, user auth, and timeout.
 * @returns Parsed JSON response of type TResponse.
 */
export async function request<TResponse>(
    endpoint: string,
    options: RequestOptions = {}
): Promise<TResponse> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    let isTimeoutTriggered = false;

    // 1. Setup Timeout
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs > 0) {
        timeoutId = setTimeout(() => {
            isTimeoutTriggered = true;
            controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
    }

    // 2. Link external AbortSignal if caller provided one
    let callerAbortHandler: (() => void) | undefined;
    if (options.signal) {
        if (options.signal.aborted) {
            if (timeoutId) clearTimeout(timeoutId);
            throw new ApiError('Request was aborted by caller', undefined, 'ABORTED');
        }
        callerAbortHandler = () => {
            controller.abort(options.signal?.reason);
        };
        options.signal.addEventListener('abort', callerAbortHandler, { once: true });
    }

    try {
        const url = `${API_BASE_URL}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;
        const headers = await buildHeaders(options);

        const fetchOptions: RequestInit = {
            method: options.method ?? 'GET',
            headers,
            signal: controller.signal,
        };

        if (options.body !== undefined) {
            fetchOptions.body = typeof options.body === 'string'
                ? options.body
                : JSON.stringify(options.body);
        }

        const response = await fetch(url, fetchOptions);

        if (!response.ok) {
            // Attempt token refresh on 401 Unauthorized or 403 Forbidden if user is present and not already retried
            if ((response.status === 401 || response.status === 403) && options.user && !options._isRetry) {
                try {
                    const freshToken = await options.user.getIdToken(true);
                    if (freshToken) {
                        return await request<TResponse>(endpoint, {
                            ...options,
                            _isRetry: true,
                            headers: {
                                ...options.headers,
                                'Authorization': `Bearer ${freshToken}`
                            }
                        });
                    }
                } catch (refreshErr) {
                    console.warn('[api] Failed to refresh Firebase token after auth error:', refreshErr);
                }
            }

            let errorData: { error?: { message?: string; code?: string } | string; message?: string; code?: string } = {};
            try {
                errorData = await response.json();
            } catch {
                errorData = { error: response.statusText || `HTTP Error ${response.status}` };
            }

            const rawError = (typeof errorData.error === 'object' && errorData.error !== null)
                ? errorData.error.message
                : (typeof errorData.error === 'string' ? errorData.error : null) || errorData.message;
            const errorMessage = typeof rawError === 'string' ? rawError : (rawError ? JSON.stringify(rawError) : `Request failed with status ${response.status}`);
            const errorCode = errorData.code || (typeof errorData.error === 'object' && errorData.error !== null ? errorData.error.code : undefined);
            throw new ApiError(errorMessage, response.status, errorCode, errorData);
        }

        return (await response.json()) as TResponse;
    } catch (err: unknown) {
        if (err instanceof ApiError) {
            throw err;
        }

        if (isTimeoutTriggered) {
            throw new ApiError(`Request timed out after ${timeoutMs}ms`, undefined, 'TIMEOUT', err);
        }

        if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
            throw new ApiError('Request was cancelled', undefined, 'ABORTED', err);
        }

        const message = err instanceof Error ? err.message : 'Network request failed';
        throw new ApiError(message, undefined, 'NETWORK_ERROR', err);
    } finally {
        if (timeoutId) clearTimeout(timeoutId);
        if (options.signal && callerAbortHandler) {
            options.signal.removeEventListener('abort', callerAbortHandler);
        }
    }
}

// -----------------------------------------------------------------------------
// 6. DOMAIN API CLIENT
// -----------------------------------------------------------------------------

/**
 * @purpose Domain API client object exposing methods for receipt parsing, voice transcription, AI chat, and staged actions.
 */
export const api = {
    /**
     * Low-level generic HTTP request wrapper for custom endpoints.
     */
    request,

    /**
     * Sends a base64 encoded receipt image to the backend Gemini vision parser.
     * Default timeout is 60 seconds.
     */
    async parseReceipt(
        payload: ParseReceiptPayload,
        optionsOrUser?: RequestOptions | User | null
    ): Promise<ParseReceiptResponse> {
        const options = normalizeOptions(optionsOrUser);
        return request<ParseReceiptResponse>('/api/parse-receipt', {
            method: 'POST',
            timeoutMs: options.timeoutMs ?? RECEIPT_TIMEOUT_MS,
            body: {
                imageBase64: payload.imageBase64,
                mimeType: payload.mimeType || 'image/jpeg',
                userCategories: payload.userCategories || [],
            },
            ...options,
        });
    },

    /**
     * Sends base64-encoded voice audio to backend Gemini for verbatim transcription.
     * Default timeout is 30 seconds.
     */
    async transcribeVoice(
        payload: TranscribeVoicePayload,
        optionsOrUser?: RequestOptions | User | null
    ): Promise<TranscribeVoiceResponse> {
        const options = normalizeOptions(optionsOrUser);
        return request<TranscribeVoiceResponse>('/api/transcribe-voice', {
            method: 'POST',
            timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            body: payload,
            ...options,
        });
    },

    /**
     * Sends a message and conversational history to the AI agent chat endpoint.
     * Default timeout is 45 seconds.
     */
    async chat(
        payload: ChatPayload,
        optionsOrUser?: RequestOptions | User | null
    ): Promise<ChatResponse> {
        const options = normalizeOptions(optionsOrUser);
        return request<ChatResponse>('/api/chat', {
            method: 'POST',
            timeoutMs: options.timeoutMs ?? CHAT_TIMEOUT_MS,
            body: payload,
            ...options,
        });
    },

    /**
     * Retrieves weekly token and call usage stats for the authenticated user.
     * Default timeout is 30 seconds.
     */
    async getUsage(
        optionsOrUser?: RequestOptions | User | null
    ): Promise<UsageResponse> {
        const options = normalizeOptions(optionsOrUser);
        return request<UsageResponse>('/api/usage', {
            method: 'GET',
            ...options,
        });
    },

    /**
     * Confirms and triggers execution of a staged action on the serverless backend.
     */
    async confirmAction(
        actionId: string,
        optionsOrUser?: RequestOptions | User | null
    ): Promise<{ success: boolean; result?: unknown; message: string }> {
        const options = normalizeOptions(optionsOrUser);
        return request<{ success: boolean; result?: unknown; message: string }>('/api/chat/confirm-action', {
            method: 'POST',
            body: { actionId },
            ...options,
        });
    },

    /**
     * Cancels a pending staged action on the serverless backend.
     */
    async cancelAction(
        actionId: string,
        optionsOrUser?: RequestOptions | User | null
    ): Promise<{ success: boolean; message: string }> {
        const options = normalizeOptions(optionsOrUser);
        return request<{ success: boolean; message: string }>('/api/chat/cancel-action', {
            method: 'POST',
            body: { actionId },
            ...options,
        });
    },

    /**
     * Retrieves currently pending staged actions for the authenticated user.
     */
    async getStagedActions(
        optionsOrUser?: RequestOptions | User | null
    ): Promise<{ success: boolean; stagedActions: StagedActionDto[] }> {
        const options = normalizeOptions(optionsOrUser);
        return request<{ success: boolean; stagedActions: StagedActionDto[] }>('/api/chat/staged-actions', {
            method: 'GET',
            ...options,
        });
    },

    /**
     * Stages a sensitive or high-value action on the serverless backend with a 5-minute TTL.
     */
    async stageAction(
        payload: { actionType: string; payload: Record<string, unknown>; description?: string },
        optionsOrUser?: RequestOptions | User | null
    ): Promise<{ success: boolean; stagedAction: StagedActionDto }> {
        const options = normalizeOptions(optionsOrUser);
        return request<{ success: boolean; stagedAction: StagedActionDto }>('/api/chat/stage-action', {
            method: 'POST',
            body: payload,
            ...options,
        });
    },
};
