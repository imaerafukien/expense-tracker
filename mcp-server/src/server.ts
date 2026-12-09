/**
 * @purpose Main Express and Model Context Protocol (MCP) server entry point for Expense Tracker.
 *          Exposes JSON-RPC MCP tools, SSE/HTTP streamable transports, agent chat endpoints,
 *          multimodal receipt OCR, voice transcription, and action staging endpoints.
 *
 * @primitive MCP Server Entry Point
 *
 * @invariant All mutating endpoints require valid Bearer authentication and pass through anti-abuse rate limiters.
 *
 * @sideEffects Starts HTTP server listening on configured PORT; mounts MCP transports and REST API routes.
 */

import express, { Response } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { authenticateToken, AuthenticatedRequest } from './middleware/auth.js';
import { antiAbuseMiddleware } from './middleware/antiAbuse.js';
import { logStructured } from './services/telemetry.js';
import { handleGetAccounts } from './tools/index.js';
import { executeRegisteredTool, getMcpToolDefinitions, UnknownToolError } from './tools/registry.js';
import { getUserUsageSummary } from './usage.js';
import { parseReceiptWithGemini, transcribeAudioWithGemini, buildVoiceHints } from './services/gemini.js';
import { getExpenseAgentApp } from './agent/app.js';
import { stageAction, confirmStagedAction, cancelStagedAction, getPendingStagedActions, validateClientStagedAction } from './services/staging.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 8080;

const ALLOWED_ORIGINS = [
    'https://meowie-accounts-b85ee.web.app',
    'https://meowie-accounts-b85ee.firebaseapp.com'
];

app.use(cors({
    origin: (origin, callback) => {
        // Allow requests with no origin (e.g. mobile apps, curl, server-to-server, Cloud Run health probes)
        if (!origin) return callback(null, true);

        // Allow localhost and local IP in development
        if (process.env.NODE_ENV !== 'production' || origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) {
            return callback(null, true);
        }

        // Allow verified production domains
        if (ALLOWED_ORIGINS.includes(origin)) {
            return callback(null, true);
        }

        // Allow Firebase Hosting preview/staging channels (e.g. https://meowie-accounts-b85ee--staging-xxx.web.app)
        if (/^https:\/\/meowie-accounts-b85ee(--[a-zA-Z0-9_-]+)?\.(web\.app|firebaseapp\.com)$/.test(origin)) {
            return callback(null, true);
        }

        return callback(null, false);
    },
    credentials: true
}));

app.use(express.json({ limit: '10mb' }));

// -----------------------------------------------------------------------------
// 1. HEALTH CHECK ENDPOINT (For Cloud Run Liveness & Readiness Probes)
// -----------------------------------------------------------------------------
app.get(['/health', '/api/health'], (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'expense-tracker-mcp', timestamp: new Date().toISOString() });
});

// Map of active SSE transports keyed by session/connection
const transports = new Map<string, { transport: SSEServerTransport; userId: string }>();

/**
 * @purpose Extracts a readable error message from an unknown error value.
 */
function toErrorMessage(error: unknown, fallback: string): string {
    return error instanceof Error ? error.message : fallback;
}

/**
 * @purpose Formats a persisted staged action record into its HTTP JSON DTO shape.
 */
function formatStagedActionDto(a: {
    id: string;
    actionType: string;
    description: string;
    payload: Record<string, unknown>;
    expiresAt: { toDate?: () => Date } | unknown;
    status: string;
}) {
    const expiresAtObj = a.expiresAt as { toDate?: () => Date } | undefined;
    const expiresAt = expiresAtObj?.toDate
        ? expiresAtObj.toDate().toISOString()
        : new Date(a.expiresAt as string).toISOString();
    return { id: a.id, actionType: a.actionType, description: a.description, payload: a.payload, expiresAt, status: a.status };
}

/**
 * @purpose Creates and configures an MCP Server instance scoped to a specific authenticated user
 *          using the unified 17-tool registry.
 */
function createMcpServerForUser(userId: string) {
    const server = new Server(
        { name: 'expense-tracker-mcp', version: '1.0.0' },
        { capabilities: { tools: {} } }
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: getMcpToolDefinitions()
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;
        try {
            const result = await executeRegisteredTool(name, userId, args);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (error: unknown) {
            console.error(`Error executing tool ${name}:`, error);
            return {
                isError: true,
                content: [{ type: 'text', text: `Tool Error: ${toErrorMessage(error, 'Unknown error')}` }]
            };
        }
    });

    return server;
}

/**
 * @purpose Handles stateless MCP 2.0 Streamable HTTP GET/POST requests for an authenticated user.
 */
async function handleStatelessMcpRequest(req: AuthenticatedRequest, res: Response, body?: unknown): Promise<void> {
    const server = createMcpServerForUser(req.userId!);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
}

// -----------------------------------------------------------------------------
// 2. MCP SERVER-SENT EVENTS (SSE) ENDPOINT
// -----------------------------------------------------------------------------
app.get('/sse', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    console.log(`Starting MCP SSE session for user: ${userId}`);

    const transport = new SSEServerTransport('/messages', res);
    const server = createMcpServerForUser(userId);

    const sessionId = transport.sessionId;
    transports.set(sessionId, { transport, userId });

    req.on('close', () => {
        console.log(`MCP SSE session closed: ${sessionId}`);
        transports.delete(sessionId);
    });

    await server.connect(transport);
});

// -----------------------------------------------------------------------------
// 3. MCP MESSAGES POST ENDPOINT
// -----------------------------------------------------------------------------
app.post('/messages', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    const sessionId = req.query.sessionId as string;
    const session = transports.get(sessionId);

    if (!session) {
        res.status(404).json({ error: 'Session not found or expired.' });
        return;
    }

    if (session.userId !== userId) {
        res.status(403).json({ error: 'Forbidden: Session does not match authenticated user.' });
        return;
    }

    await session.transport.handlePostMessage(req, res);
});

// -----------------------------------------------------------------------------
// 4. DIRECT HTTP TOOL EXECUTION ENDPOINT (Alternative REST / JSON-RPC calling)
// -----------------------------------------------------------------------------
app.post(['/tools/:toolName', '/api/tools/:toolName', '/api/tools/execute'], authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    const toolName = req.params.toolName || req.body?.toolName || req.body?.name;
    const bodyArgs = req.params.toolName ? (req.body || {}) : (req.body?.arguments || req.body?.args || req.body || {});

    if (!toolName || typeof toolName !== 'string') {
        res.status(404).json({ error: `Tool '${String(toolName)}' not found.` });
        return;
    }

    try {
        const result = await executeRegisteredTool(toolName, userId, bodyArgs);
        res.json({ success: true, result });
    } catch (error: unknown) {
        if (error instanceof UnknownToolError) {
            res.status(404).json({ error: `Tool '${toolName}' not found.` });
            return;
        }
        res.status(400).json({ error: toErrorMessage(error, 'Invalid tool arguments.') });
    }
});

// -----------------------------------------------------------------------------
// 5. USAGE SUMMARY REST ENDPOINT (For Settings UI)
// -----------------------------------------------------------------------------
app.get(['/usage', '/api/usage'], authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const summary = await getUserUsageSummary(req.userId!);
        res.json({
            success: true,
            summary: {
                ...summary,
                lastUpdated: summary.lastUpdated ? summary.lastUpdated.toDate().toISOString() : new Date().toISOString()
            }
        });
    } catch (error: unknown) {
        res.status(500).json({ error: toErrorMessage(error, 'Failed to fetch usage summary') });
    }
});

// -----------------------------------------------------------------------------
// 6. AI AGENT RECEIPT INGESTION ENDPOINT (Shielded by Anti-Abuse)
// -----------------------------------------------------------------------------
app.post('/api/parse-receipt', authenticateToken, antiAbuseMiddleware('receipt_scan'), async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    const { imageBase64, mimeType, userCategories } = req.body;

    if (!imageBase64) {
        res.status(400).json({ error: 'Missing required field: imageBase64' });
        return;
    }

    console.log(`[RECEIPT] Processing receipt OCR for user ${userId}, image payload size: ${imageBase64.length}`);
    const start = Date.now();
    try {
        const breakdown = await parseReceiptWithGemini(userId, imageBase64, mimeType || 'image/jpeg', userCategories || []);
        console.log(`[RECEIPT] Successfully parsed in ${Date.now() - start}ms: ${breakdown.items.length} items, total: ${breakdown.total}`);
        logStructured({
            severity: 'INFO',
            message: 'Receipt Parsed Successfully',
            userId,
            action: 'receipt_scan',
            merchant: breakdown.merchant,
            itemsCount: breakdown.items?.length || 0,
            total: breakdown.total
        });
        res.json({ success: true, breakdown });
    } catch (error: unknown) {
        console.error(`[RECEIPT] Error after ${Date.now() - start}ms:`, error);
        res.status(500).json({ error: toErrorMessage(error, 'Failed to parse receipt.') });
    }
});

// -----------------------------------------------------------------------------
// 6b. AI AGENT VOICE TRANSCRIPTION ENDPOINT (Shielded by Anti-Abuse)
// -----------------------------------------------------------------------------
app.post(['/api/transcribe-voice', '/transcribe-voice'], authenticateToken, antiAbuseMiddleware('voice_transcription'), async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    const { audioBase64, mimeType, hints } = req.body;

    if (!audioBase64 || typeof audioBase64 !== 'string') {
        res.status(400).json({ error: 'Missing required string field: audioBase64' });
        return;
    }

    console.log(`[VOICE_STT] Processing audio transcription for user ${userId}, payload length: ${audioBase64.length}`);
    const start = Date.now();
    try {
        const voiceHints = await buildVoiceHints(userId, hints);
        const text = await transcribeAudioWithGemini(userId, audioBase64, mimeType || 'audio/webm', voiceHints);
        console.log(`[VOICE_STT] Successfully transcribed in ${Date.now() - start}ms: "${text.substring(0, 50)}..."`);
        logStructured({
            severity: 'INFO',
            message: 'Voice Transcribed Successfully',
            userId,
            action: 'voice_transcription',
            textLength: text.length
        });
        res.json({ success: true, text });
    } catch (error: unknown) {
        console.error(`[VOICE_STT] Error after ${Date.now() - start}ms:`, error);
        res.status(500).json({ error: toErrorMessage(error, 'Failed to transcribe audio.') });
    }
});

// -----------------------------------------------------------------------------
// 7. AI AGENT CHAT CO-PILOT ENDPOINT (Shielded by Anti-Abuse & ADK Workflow)
// -----------------------------------------------------------------------------
app.post('/api/chat', authenticateToken, antiAbuseMiddleware('agent_chat'), async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    const { history, message } = req.body;

    if (!message || typeof message !== 'string') {
        res.status(400).json({ error: 'Missing required string field: message' });
        return;
    }

    try {
        const agentApp = await getExpenseAgentApp();
        const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';
        const overrideVariant = req.headers['x-experiment-override'] as string | undefined;
        const result = await agentApp.runTurn(userId, message, { clientIp, overrideVariant, history });
        res.json({ success: true, ...result });
    } catch (error: unknown) {
        console.error('Error in agent chat:', error);
        res.status(500).json({ error: toErrorMessage(error, 'Failed to run chat co-pilot.') });
    }
});

// -----------------------------------------------------------------------------
// 7b. HUMAN-IN-THE-LOOP STATELESS STAGING ENDPOINTS (Cloud Run Resilient)
// -----------------------------------------------------------------------------
app.post(['/chat/confirm-action', '/api/chat/confirm-action'], authenticateToken, antiAbuseMiddleware('action_staging'), async (req: AuthenticatedRequest, res: Response) => {
    const { actionId } = req.body;
    if (!actionId || typeof actionId !== 'string') {
        res.status(400).json({ error: 'Missing required string field: actionId' });
        return;
    }
    try {
        const result = await confirmStagedAction(req.userId!, actionId);
        if (!result.success) {
            res.status(400).json({ error: result.error || 'Failed to confirm staged action' });
            return;
        }
        res.json({ success: true, result: result.result, message: 'Action confirmed and executed successfully.' });
    } catch (error: unknown) {
        console.error('[STAGING] Error confirming action:', error);
        res.status(500).json({ error: toErrorMessage(error, 'Internal error confirming action.') });
    }
});

app.post(['/chat/cancel-action', '/api/chat/cancel-action'], authenticateToken, antiAbuseMiddleware('action_staging'), async (req: AuthenticatedRequest, res: Response) => {
    const { actionId } = req.body;
    if (!actionId || typeof actionId !== 'string') {
        res.status(400).json({ error: 'Missing required string field: actionId' });
        return;
    }
    try {
        const result = await cancelStagedAction(req.userId!, actionId);
        if (!result.success) {
            res.status(400).json({ error: result.message || 'Failed to cancel staged action' });
            return;
        }
        res.json({ success: true, message: result.message || 'Action cancelled.' });
    } catch (error: unknown) {
        console.error('[STAGING] Error cancelling action:', error);
        res.status(500).json({ error: toErrorMessage(error, 'Internal error cancelling action.') });
    }
});

app.get(['/chat/staged-actions', '/api/chat/staged-actions'], authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const stagedActions = await getPendingStagedActions(req.userId!);
        res.json({ success: true, stagedActions: stagedActions.map(formatStagedActionDto) });
    } catch (error: unknown) {
        console.error('[STAGING] Error fetching staged actions:', error);
        res.status(500).json({ error: toErrorMessage(error, 'Failed to fetch staged actions.') });
    }
});

app.post(['/chat/stage-action', '/api/chat/stage-action'], authenticateToken, antiAbuseMiddleware('action_staging'), async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    const { actionType, payload, description } = req.body;
    if (!actionType || !payload) {
        res.status(400).json({ error: 'Missing required fields: actionType, payload' });
        return;
    }
    try {
        const accounts = await handleGetAccounts(userId);
        const validation = validateClientStagedAction(actionType, payload, accounts);
        if (!validation.ok) {
            res.status(400).json({ error: validation.error });
            return;
        }
        const staged = await stageAction(
            userId,
            actionType,
            validation.payload,
            typeof description === 'string' ? description.slice(0, 300) : undefined
        );
        res.json({ success: true, stagedAction: formatStagedActionDto(staged) });
    } catch (error: unknown) {
        console.error('[STAGING] Error staging action:', error);
        res.status(500).json({ error: toErrorMessage(error, 'Internal error staging action.') });
    }
});

// -----------------------------------------------------------------------------
// 8. MCP 2.0 STREAMABLE HTTP ENDPOINT (Stateless, Cloud Run Native)
// -----------------------------------------------------------------------------
app.post('/mcp', authenticateToken, antiAbuseMiddleware('mcp'), async (req: AuthenticatedRequest, res: Response) => {
    await handleStatelessMcpRequest(req, res, req.body);
});

app.get('/mcp', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
    await handleStatelessMcpRequest(req, res);
});

// -----------------------------------------------------------------------------
// START SERVER & GRACEFUL SHUTDOWN (H8)
// -----------------------------------------------------------------------------
const httpServer = app.listen(PORT, () => {
    console.log(`🚀 Expense Tracker MCP Server listening on port ${PORT}`);
    console.log(`   Health Check: http://localhost:${PORT}/health`);
    console.log(`   MCP 2.0 Streamable HTTP: http://localhost:${PORT}/mcp`);
    console.log(`   Legacy SSE Endpoint: http://localhost:${PORT}/sse`);
    void getExpenseAgentApp().catch((err) => console.error('[Server] Warmup failed (will retry lazily):', err));
});

/**
 * @purpose Gracefully drains active HTTP connections on termination signals before exiting.
 */
const gracefulShutdown = (signal: string) => {
    console.log(`[Server] Received ${signal}. Starting graceful shutdown...`);
    httpServer.close((err) => {
        if (err) {
            console.error('[Server] Error during HTTP server close:', err);
            process.exit(1);
        }
        console.log('[Server] HTTP server closed gracefully.');
        process.exit(0);
    });

    // Force shutdown after 10s if connections hang
    setTimeout(() => {
        console.error('[Server] Graceful shutdown timed out after 10s. Forcing exit.');
        process.exit(1);
    }, 10000).unref();
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

