import type { User } from 'firebase/auth';

export const API_BASE_URL = import.meta.env.VITE_MCP_SERVER_URL || 'http://localhost:8080';

/**
 * Builds HTTP headers including Firebase Auth Bearer token.
 * Falls back to x-dev-user-id in development mode.
 */
async function getAuthHeaders(user?: User | null): Promise<HeadersInit> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
    };

    if (user) {
        try {
            const token = await user.getIdToken();
            if (token) {
                headers['Authorization'] = `Bearer ${token}`;
            }
        } catch (err) {
            console.warn('Could not retrieve Firebase ID token:', err);
        }

        // Include dev header for local development compatibility
        headers['x-dev-user-id'] = user.uid;
    }

    return headers;
}

export interface ParseReceiptPayload {
    imageBase64: string;
    mimeType?: string;
    userCategories?: string[];
}

export interface ChatPayload {
    history: Array<{ role: 'user' | 'model'; text: string }>;
    message: string;
}

export const api = {
    /**
     * Sends a base64 encoded receipt image to the backend Gemini vision parser.
     */
    async parseReceipt(payload: ParseReceiptPayload, user?: User | null) {
        const headers = await getAuthHeaders(user);
        const response = await fetch(`${API_BASE_URL}/api/parse-receipt`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                imageBase64: payload.imageBase64,
                mimeType: payload.mimeType || 'image/jpeg',
                userCategories: payload.userCategories || []
            })
        });

        if (!response.ok) {
            const errData = await response.json().catch(() => ({}));
            throw new Error(errData.error || `Server returned error (${response.status})`);
        }

        return response.json();
    },

    /**
     * Sends a message and conversational history to the AI agent chat endpoint.
     */
    async chat(payload: ChatPayload, user?: User | null) {
        const headers = await getAuthHeaders(user);
        const response = await fetch(`${API_BASE_URL}/api/chat`, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload)
        });

        if (!response.ok) {
            const errData = await response.json().catch(() => ({}));
            throw new Error(errData.error || `Chat error (${response.status})`);
        }

        return response.json();
    },

    /**
     * Retrieves weekly token and call usage stats for the authenticated user.
     */
    async getUsage(user?: User | null) {
        const headers = await getAuthHeaders(user);
        const response = await fetch(`${API_BASE_URL}/usage`, {
            method: 'GET',
            headers
        });

        if (!response.ok) {
            const errData = await response.json().catch(() => ({}));
            throw new Error(errData.error || `Failed to fetch usage (${response.status})`);
        }

        return response.json();
    }
};
