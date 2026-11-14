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
import {
    GetCategoriesSchema,
    CreateCategorySchema,
    GetAccountsSchema,
    AddTransactionSchema,
    GetUsageSchema,
    GetSpendingSummarySchema,
    CompareSpendingPeriodsSchema,
    GetBalanceSheetSummarySchema,
    GetDebtSummarySchema,
    GetContactsSchema,
    CreateContactSchema,
    GetDebtsSchema,
    RecordDebtSchema,
    GetTransactionsSchema,
    UpdateTransactionSchema,
    DeleteTransactionSchema,
    RecordDebtPaymentSchema,
    handleGetCategories,
    handleCreateCategory,
    handleGetAccounts,
    handleAddTransaction,
    handleGetUsage,
    handleGetSpendingSummary,
    handleCompareSpendingPeriods,
    handleGetBalanceSheetSummary,
    handleGetDebtSummary,
    handleGetContacts,
    handleCreateContact,
    handleGetDebts,
    handleRecordDebt,
    handleGetTransactions,
    handleUpdateTransaction,
    handleDeleteTransaction,
    handleRecordDebtPayment
} from './tools/index.js';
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
 * Creates and configures an MCP Server instance scoped to a specific authenticated user.
 */
function createMcpServerForUser(userId: string) {
    const server = new Server(
        {
            name: 'expense-tracker-mcp',
            version: '1.0.0',
        },
        {
            capabilities: {
                tools: {},
            },
        }
    );

    // Register ListTools handler
    server.setRequestHandler(ListToolsRequestSchema, async () => {
        return {
            tools: [
                {
                    name: 'get_categories',
                    description: 'Retrieve all available spending and income categories for the authenticated user.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            type: {
                                type: 'string',
                                enum: ['income', 'expense', 'all'],
                                description: 'Filter categories by type. Default is all.'
                            }
                        }
                    }
                },
                {
                    name: 'create_category',
                    description: 'Create a new category in the user account so it appears in dropdowns and categories list.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            name: { type: 'string', description: 'Category name (e.g. Freelance / Gig)' },
                            type: { type: 'string', enum: ['income', 'expense'] }
                        },
                        required: ['name', 'type']
                    }
                },
                {
                    name: 'get_accounts',
                    description: 'Retrieve all financial accounts, digital wallets, and cards configured for the authenticated user, including account hierarchy (parent account groups, sub-accounts with parentAccountName and fullName).',
                    inputSchema: {
                        type: 'object',
                        properties: {}
                    }
                },
                {
                    name: 'add_transaction',
                    description: 'Create and persist a new financial transaction in Firestore for the authenticated user. Automatically registers new categories and supports account hierarchies and itemized breakdowns.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            type: { type: 'string', enum: ['income', 'expense', 'transfer'] },
                            amount: { type: 'number', description: 'Monetary amount in PHP' },
                            category: { type: 'string', description: 'Category name (e.g. Food & Dining, Freelance / Gig)' },
                            categoryId: { type: 'string', description: 'Category ID' },
                            account: { type: 'string', description: 'Account name or hierarchical name (e.g. BPI - Personal, CIMB - GSave, GCash)' },
                            accountId: { type: 'string', description: 'Account ID' },
                            toAccount: { type: 'string', description: 'Destination account name or hierarchical name for transfers (e.g. Maya, CIMB - GSave)' },
                            toAccountId: { type: 'string', description: 'Destination account ID for transfers' },
                            date: { type: 'string', description: 'ISO Date YYYY-MM-DD' },
                            merchant: { type: 'string', description: 'Store/Merchant name' },
                            note: { type: 'string', description: 'Optional notes' },
                            receiptUrl: { type: 'string', description: 'Storage URL of receipt' },
                            itemizedBreakdown: {
                                type: 'array',
                                description: 'Optional list of itemized receipt items with categories and prices.',
                                items: {
                                    type: 'object',
                                    properties: {
                                        name: { type: 'string', description: 'Item name' },
                                        price: { type: 'number', description: 'Line item price' },
                                        proratedTotal: { type: 'number', description: 'Prorated share of total' },
                                        category: { type: 'string', description: 'Item-level category name' },
                                        categoryId: { type: 'string', description: 'Item-level category ID' }
                                    },
                                    required: ['name', 'price']
                                }
                            },
                            confirmed: { type: 'boolean', description: 'Set to true if user has explicitly confirmed this high-value transaction in the conversation.' }
                        },
                        required: ['type', 'amount', 'date']
                    }
                },
                {
                    name: 'get_usage',
                    description: 'Retrieve current week AI usage stats (tokens, receipt scans, agent calls) for the authenticated user.',
                    inputSchema: {
                        type: 'object',
                        properties: {}
                    }
                },
                {
                    name: 'get_spending_summary',
                    description: 'Calculate exact mathematical spending and income summaries for a specified timeframe (e.g. today, yesterday, this_week, last_week, this_month, last_month, past_30_days, this_year, or custom range) with category breakdowns and top merchants. Prorates itemized receipts and excludes debt principal repayments.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            timeframe: {
                                type: 'string',
                                enum: ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'past_30_days', 'this_year', 'custom'],
                                description: 'Predefined time window or custom.'
                            },
                            startDate: { type: 'string', description: 'Start date (YYYY-MM-DD), required if timeframe is custom.' },
                            endDate: { type: 'string', description: 'End date (YYYY-MM-DD), required if timeframe is custom.' },
                            categoryId: { type: 'string', description: 'Optional category ID to filter by.' },
                            categoryName: { type: 'string', description: 'Optional category name (e.g. Food & Dining, Groceries).' },
                            accountId: { type: 'string', description: 'Optional account ID to filter by.' },
                            limitCategories: { type: 'number', description: 'Number of top categories to return (default 5).' }
                        },
                        required: ['timeframe']
                    }
                },
                {
                    name: 'compare_spending_periods',
                    description: 'Compare spending between two distinct timeframes (e.g. this_month vs last_month, this_week vs last_week, or custom date ranges) with exact delta amounts, percentage changes, and trend analysis.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            periodA: {
                                type: 'string',
                                enum: ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'past_30_days', 'this_year', 'custom'],
                                description: 'The current or primary period to compare.'
                            },
                            periodB: {
                                type: 'string',
                                enum: ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'past_30_days', 'this_year', 'prior_period', 'custom'],
                                description: 'The baseline period to compare against. prior_period computes the exact preceding window.'
                            },
                            categoryName: { type: 'string', description: 'Optional category to isolate.' },
                            customRangeA: {
                                type: 'object',
                                properties: {
                                    startDate: { type: 'string' },
                                    endDate: { type: 'string' }
                                },
                                required: ['startDate', 'endDate']
                            },
                            customRangeB: {
                                type: 'object',
                                properties: {
                                    startDate: { type: 'string' },
                                    endDate: { type: 'string' }
                                },
                                required: ['startDate', 'endDate']
                            }
                        },
                        required: ['periodA', 'periodB']
                    }
                },
                {
                    name: 'get_balance_sheet_summary',
                    description: 'Retrieve an institutional GAAP Balance Sheet summary (Assets = Liabilities + Equity) for the user, computing total cash/bank balances, receivables from contacts, investment values, credit card liabilities, payables, and net worth.',
                    inputSchema: {
                        type: 'object',
                        properties: {}
                    }
                },
                {
                    name: 'get_debt_summary',
                    description: 'Retrieve a summary of outstanding debts (accounts receivable: people who owe the user money; accounts payable: people the user owes money to) based on contact balances.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            type: {
                                type: 'string',
                                enum: ['receivable', 'payable', 'all'],
                                description: 'receivable = people who owe you; payable = people you owe; all = both.'
                            },
                            contactName: { type: 'string', description: 'Optional contact name to filter by.' },
                            limit: { type: 'number', description: 'Number of top contacts to return (default 5).' }
                        }
                    }
                },
                {
                    name: 'get_contacts',
                    description: 'Retrieve all contacts for the user with their current running balance (receivables vs payables). Supports searching by name or notes, and filtering for contacts with active balances.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            searchQuery: { type: 'string', description: 'Optional substring search to filter contacts by name or notes.' },
                            hasBalance: { type: 'boolean', description: 'If true, only return contacts with a non-zero balance.' },
                            limit: { type: 'number', description: 'Maximum number of contacts to return (default 20).' }
                        }
                    }
                },
                {
                    name: 'create_contact',
                    description: 'Create a new contact person in the user\'s address book. If a contact with the same name already exists, returns the existing contact.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            name: { type: 'string', description: 'Full name or nickname of the contact.' },
                            email: { type: 'string', description: 'Optional email address.' },
                            phone: { type: 'string', description: 'Optional mobile or phone number.' },
                            notes: { type: 'string', description: 'Optional notes or relationship context.' }
                        },
                        required: ['name']
                    }
                },
                {
                    name: 'get_debts',
                    description: 'Retrieve individual debt records and IOUs (receivables and payables) with remaining balances, contact details, and settlement statuses.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            contactId: { type: 'string', description: 'Filter debts for a specific contact ID.' },
                            contactName: { type: 'string', description: 'Filter debts by contact name substring.' },
                            type: { type: 'string', enum: ['receivable', 'payable', 'all'], description: 'Filter by debt type.' },
                            status: { type: 'string', enum: ['pending', 'partial', 'settled', 'unsettled'], description: 'Filter by status (default unsettled).' },
                            limit: { type: 'number', description: 'Maximum number of debt records to return (default 20).' }
                        }
                    }
                },
                {
                    name: 'record_debt',
                    description: 'Record a new debt record or IOU. Sets the debt principal, creates the contact if needed, and atomically updates the contact\'s current balance.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            contactId: { type: 'string', description: 'ID of the contact. If omitted, contactName must be provided.' },
                            contactName: { type: 'string', description: 'Name of the contact if contactId is not known.' },
                            type: { type: 'string', enum: ['receivable', 'payable'], description: 'receivable if contact owes user; payable if user owes contact.' },
                            amount: { type: 'number', description: 'The debt principal amount in PHP (must be strictly greater than 0).' },
                            notes: { type: 'string', description: 'Optional description or purpose of the debt.' },
                            dueDate: { type: 'string', description: 'Optional due date in ISO 8601 format (YYYY-MM-DD).' }
                        },
                        required: ['type', 'amount']
                    }
                },
                {
                    name: 'get_transactions',
                    description: 'Query and discover past transactions with optional filters (search query, category, account, type, date range, limit). Use when the user asks to find, list, update, or delete a transaction but has not provided its exact transactionId.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            searchQuery: { type: 'string', description: 'Optional search query to filter by merchant, category, notes, or account name.' },
                            type: { type: 'string', enum: ['income', 'expense', 'transfer', 'all'], description: 'Filter by transaction classification.' },
                            category: { type: 'string', description: 'Filter by category name.' },
                            account: { type: 'string', description: 'Filter by account name or ID.' },
                            startDate: { type: 'string', description: 'Filter transactions on or after this ISO date (YYYY-MM-DD).' },
                            endDate: { type: 'string', description: 'Filter transactions on or before this ISO date (YYYY-MM-DD).' },
                            limit: { type: 'number', description: 'Maximum number of transactions to return (default 20, max 100).' }
                        }
                    }
                },
                {
                    name: 'update_transaction',
                    description: 'Update an existing transaction (amount, category, account, date, merchant, notes) and adjust affected account balances atomically.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            transactionId: { type: 'string', description: 'The unique ID of the transaction to update.' },
                            amount: { type: 'number', description: 'Updated transaction amount in PHP (must be strictly greater than 0).' },
                            type: { type: 'string', enum: ['income', 'expense', 'transfer'], description: 'Updated transaction type.' },
                            accountId: { type: 'string', description: 'Updated source account ID or name.' },
                            toAccountId: { type: 'string', description: 'Updated destination account ID or name (for transfers).' },
                            categoryId: { type: 'string', description: 'Updated category ID.' },
                            category: { type: 'string', description: 'Updated category name.' },
                            merchant: { type: 'string', description: 'Updated merchant or store name.' },
                            date: { type: 'string', description: 'Updated ISO date (YYYY-MM-DD).' },
                            notes: { type: 'string', description: 'Updated notes or description.' },
                            confirmed: { type: 'boolean', description: 'Set to true if user has confirmed a high-value update.' }
                        },
                        required: ['transactionId']
                    }
                },
                {
                    name: 'delete_transaction',
                    description: 'Permanently delete an existing transaction and reverse its effect on account balances atomically.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            transactionId: { type: 'string', description: 'The unique ID of the transaction to delete.' },
                            confirmed: { type: 'boolean', description: 'Set to true if user has explicitly confirmed deletion.' }
                        },
                        required: ['transactionId']
                    }
                },
                {
                    name: 'record_debt_payment',
                    description: 'Record a payment or settlement towards an existing debt record. Atomically updates remaining debt balance, contact balance, and account balance.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            debtId: { type: 'string', description: 'The unique ID of the debt record being paid.' },
                            amount: { type: 'number', description: 'Payment amount in PHP (must be strictly greater than 0).' },
                            accountId: { type: 'string', description: 'Account used to pay or receive payment.' },
                            paymentDate: { type: 'string', description: 'Payment date in ISO format (YYYY-MM-DD).' },
                            notes: { type: 'string', description: 'Optional notes for this repayment.' },
                            confirmed: { type: 'boolean', description: 'Set to true if user has confirmed a high-value payment.' }
                        },
                        required: ['debtId', 'amount', 'accountId']
                    }
                }
            ]
        };
    });

    // Register CallTool handler
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;

        try {
            switch (name) {
                case 'get_categories': {
                    const parsed = GetCategoriesSchema.parse(args || {});
                    const result = await handleGetCategories(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'create_category': {
                    const parsed = CreateCategorySchema.parse(args || {});
                    const result = await handleCreateCategory(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'get_accounts': {
                    GetAccountsSchema.parse(args || {});
                    const result = await handleGetAccounts(userId);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'add_transaction': {
                    const parsed = AddTransactionSchema.parse(args);
                    const result = await handleAddTransaction(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'get_usage': {
                    GetUsageSchema.parse(args || {});
                    const result = await handleGetUsage(userId);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'get_spending_summary': {
                    const parsed = GetSpendingSummarySchema.parse(args || {});
                    const result = await handleGetSpendingSummary(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'compare_spending_periods': {
                    const parsed = CompareSpendingPeriodsSchema.parse(args || {});
                    const result = await handleCompareSpendingPeriods(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'get_balance_sheet_summary': {
                    const parsed = GetBalanceSheetSummarySchema.parse(args || {});
                    const result = await handleGetBalanceSheetSummary(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'get_debt_summary': {
                    const parsed = GetDebtSummarySchema.parse(args || {});
                    const result = await handleGetDebtSummary(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'get_contacts': {
                    const parsed = GetContactsSchema.parse(args || {});
                    const result = await handleGetContacts(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'create_contact': {
                    const parsed = CreateContactSchema.parse(args || {});
                    const result = await handleCreateContact(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'get_debts': {
                    const parsed = GetDebtsSchema.parse(args || {});
                    const result = await handleGetDebts(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'record_debt': {
                    const parsed = RecordDebtSchema.parse(args);
                    const result = await handleRecordDebt(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'get_transactions': {
                    const parsed = GetTransactionsSchema.parse(args || {});
                    const result = await handleGetTransactions(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'update_transaction': {
                    const parsed = UpdateTransactionSchema.parse(args);
                    const result = await handleUpdateTransaction(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'delete_transaction': {
                    const parsed = DeleteTransactionSchema.parse(args);
                    const result = await handleDeleteTransaction(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                case 'record_debt_payment': {
                    const parsed = RecordDebtPaymentSchema.parse(args);
                    const result = await handleRecordDebtPayment(userId, parsed);
                    return {
                        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                    };
                }
                default:
                    throw new Error(`Unknown tool name: ${name}`);
            }
        } catch (error: unknown) {
            console.error(`Error executing tool ${name}:`, error);
            const msg = error instanceof Error ? error.message : 'Unknown error';
            return {
                isError: true,
                content: [{ type: 'text', text: `Tool Error: ${msg}` }]
            };
        }
    });

    return server;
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

    try {
        switch (toolName) {
            case 'get_categories': {
                const parsed = GetCategoriesSchema.parse(bodyArgs || {});
                const result = await handleGetCategories(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'create_category': {
                const parsed = CreateCategorySchema.parse(bodyArgs || {});
                const result = await handleCreateCategory(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'get_accounts': {
                GetAccountsSchema.parse(bodyArgs || {});
                const result = await handleGetAccounts(userId);
                res.json({ success: true, result });
                break;
            }
            case 'add_transaction': {
                const parsed = AddTransactionSchema.parse(bodyArgs);
                const result = await handleAddTransaction(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'update_transaction': {
                const parsed = UpdateTransactionSchema.parse(bodyArgs);
                const result = await handleUpdateTransaction(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'delete_transaction': {
                const parsed = DeleteTransactionSchema.parse(bodyArgs);
                const result = await handleDeleteTransaction(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'record_debt_payment': {
                const parsed = RecordDebtPaymentSchema.parse(bodyArgs);
                const result = await handleRecordDebtPayment(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'get_usage': {
                GetUsageSchema.parse(bodyArgs || {});
                const result = await handleGetUsage(userId);
                res.json({ success: true, result });
                break;
            }
            case 'get_spending_summary': {
                const parsed = GetSpendingSummarySchema.parse(bodyArgs || {});
                const result = await handleGetSpendingSummary(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'compare_spending_periods': {
                const parsed = CompareSpendingPeriodsSchema.parse(bodyArgs || {});
                const result = await handleCompareSpendingPeriods(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'get_balance_sheet_summary': {
                const parsed = GetBalanceSheetSummarySchema.parse(bodyArgs || {});
                const result = await handleGetBalanceSheetSummary(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'get_debt_summary': {
                const parsed = GetDebtSummarySchema.parse(bodyArgs || {});
                const result = await handleGetDebtSummary(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'get_contacts': {
                const parsed = GetContactsSchema.parse(bodyArgs || {});
                const result = await handleGetContacts(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'create_contact': {
                const parsed = CreateContactSchema.parse(bodyArgs);
                const result = await handleCreateContact(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'get_debts': {
                const parsed = GetDebtsSchema.parse(bodyArgs || {});
                const result = await handleGetDebts(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'record_debt': {
                const parsed = RecordDebtSchema.parse(bodyArgs);
                const result = await handleRecordDebt(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            case 'get_transactions': {
                const parsed = GetTransactionsSchema.parse(bodyArgs || {});
                const result = await handleGetTransactions(userId, parsed);
                res.json({ success: true, result });
                break;
            }
            default:
                res.status(404).json({ error: `Tool '${toolName}' not found.` });
        }
    } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Invalid tool arguments.';
        res.status(400).json({ error: msg });
    }
});

// -----------------------------------------------------------------------------
// 5. USAGE SUMMARY REST ENDPOINT (For Settings UI)
// -----------------------------------------------------------------------------
app.get(['/usage', '/api/usage'], authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    try {
        const summary = await getUserUsageSummary(userId);
        res.json({
            success: true,
            summary: {
                ...summary,
                lastUpdated: summary.lastUpdated ? summary.lastUpdated.toDate().toISOString() : new Date().toISOString()
            }
        });
    } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Failed to fetch usage summary';
        res.status(500).json({ error: msg });
    }
});

// -----------------------------------------------------------------------------
// 6. AI AGENT RECEIPT INGESTION ENDPOINT (Shielded by Anti-Abuse)
// -----------------------------------------------------------------------------
app.post('/api/parse-receipt', authenticateToken, antiAbuseMiddleware, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    const { imageBase64, mimeType, userCategories } = req.body;

    if (!imageBase64) {
        res.status(400).json({ error: 'Missing required field: imageBase64' });
        return;
    }

    console.log(`[RECEIPT] Processing receipt OCR for user ${userId}, image payload size: ${imageBase64.length}`);
    const start = Date.now();
    try {
        const breakdown = await parseReceiptWithGemini(
            userId,
            imageBase64,
            mimeType || 'image/jpeg',
            userCategories || []
        );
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
        const msg = error instanceof Error ? error.message : 'Failed to parse receipt.';
        res.status(500).json({ error: msg });
    }
});

// -----------------------------------------------------------------------------
// 6b. AI AGENT VOICE TRANSCRIPTION ENDPOINT (Shielded by Anti-Abuse)
// -----------------------------------------------------------------------------
app.post(['/api/transcribe-voice', '/transcribe-voice'], authenticateToken, antiAbuseMiddleware, async (req: AuthenticatedRequest, res: Response) => {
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
        const text = await transcribeAudioWithGemini(
            userId,
            audioBase64,
            mimeType || 'audio/webm',
            voiceHints
        );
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
        const msg = error instanceof Error ? error.message : 'Failed to transcribe audio.';
        res.status(500).json({ error: msg });
    }
});

// -----------------------------------------------------------------------------
// 7. AI AGENT CHAT CO-PILOT ENDPOINT (Shielded by Anti-Abuse & ADK Workflow)
// -----------------------------------------------------------------------------
app.post('/api/chat', authenticateToken, antiAbuseMiddleware, async (req: AuthenticatedRequest, res: Response) => {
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

        const result = await agentApp.runTurn(userId, message, {
            clientIp,
            overrideVariant,
            history
        });

        res.json({ success: true, ...result });
    } catch (error: unknown) {
        console.error('Error in agent chat:', error);
        const msg = error instanceof Error ? error.message : 'Failed to run chat co-pilot.';
        res.status(500).json({ error: msg });
    }
});

// -----------------------------------------------------------------------------
// 7b. HUMAN-IN-THE-LOOP STATELESS STAGING ENDPOINTS (Cloud Run Resilient)
// -----------------------------------------------------------------------------
app.post(['/chat/confirm-action', '/api/chat/confirm-action'], authenticateToken, antiAbuseMiddleware, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    const { actionId } = req.body;

    if (!actionId || typeof actionId !== 'string') {
        res.status(400).json({ error: 'Missing required string field: actionId' });
        return;
    }

    try {
        const result = await confirmStagedAction(userId, actionId);
        if (!result.success) {
            res.status(400).json({ error: result.error || 'Failed to confirm staged action' });
            return;
        }

        res.json({
            success: true,
            result: result.result,
            message: 'Action confirmed and executed successfully.'
        });
    } catch (error: unknown) {
        console.error('[STAGING] Error confirming action:', error);
        const msg = error instanceof Error ? error.message : 'Internal error confirming action.';
        res.status(500).json({ error: msg });
    }
});

app.post(['/chat/cancel-action', '/api/chat/cancel-action'], authenticateToken, antiAbuseMiddleware, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    const { actionId } = req.body;

    if (!actionId || typeof actionId !== 'string') {
        res.status(400).json({ error: 'Missing required string field: actionId' });
        return;
    }

    try {
        const result = await cancelStagedAction(userId, actionId);
        if (!result.success) {
            res.status(400).json({ error: result.message || 'Failed to cancel staged action' });
            return;
        }

        res.json({
            success: true,
            message: result.message || 'Action cancelled.'
        });
    } catch (error: unknown) {
        console.error('[STAGING] Error cancelling action:', error);
        const msg = error instanceof Error ? error.message : 'Internal error cancelling action.';
        res.status(500).json({ error: msg });
    }
});

app.get(['/chat/staged-actions', '/api/chat/staged-actions'], authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    try {
        const stagedActions = await getPendingStagedActions(userId);
        const formatted = stagedActions.map(a => ({
            id: a.id,
            actionType: a.actionType,
            description: a.description,
            payload: a.payload,
            expiresAt: a.expiresAt?.toDate ? a.expiresAt.toDate().toISOString() : new Date(a.expiresAt as unknown as string).toISOString(),
            status: a.status
        }));
        res.json({ success: true, stagedActions: formatted });
    } catch (error: unknown) {
        console.error('[STAGING] Error fetching staged actions:', error);
        const msg = error instanceof Error ? error.message : 'Failed to fetch staged actions.';
        res.status(500).json({ error: msg });
    }
});

app.post(['/chat/stage-action', '/api/chat/stage-action'], authenticateToken, antiAbuseMiddleware, async (req: AuthenticatedRequest, res: Response) => {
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
        res.json({
            success: true,
            stagedAction: {
                id: staged.id,
                actionType: staged.actionType,
                description: staged.description,
                payload: staged.payload,
                expiresAt: staged.expiresAt.toDate().toISOString(),
                status: staged.status
            }
        });
    } catch (error: unknown) {
        console.error('[STAGING] Error staging action:', error);
        const msg = error instanceof Error ? error.message : 'Internal error staging action.';
        res.status(500).json({ error: msg });
    }
});

// -----------------------------------------------------------------------------
// 8. MCP 2.0 STREAMABLE HTTP ENDPOINT (Stateless, Cloud Run Native)
// -----------------------------------------------------------------------------
app.post('/mcp', authenticateToken, antiAbuseMiddleware, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    const server = createMcpServerForUser(userId);
    const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined // Stateless mode
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
});

app.get('/mcp', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.userId!;
    const server = createMcpServerForUser(userId);
    const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
});

// -----------------------------------------------------------------------------
// START SERVER & GRACEFUL SHUTDOWN (H8)
// -----------------------------------------------------------------------------
const httpServer = app.listen(PORT, () => {
    console.log(`🚀 Expense Tracker MCP Server listening on port ${PORT}`);
    console.log(`   Health Check: http://localhost:${PORT}/health`);
    console.log(`   MCP 2.0 Streamable HTTP: http://localhost:${PORT}/mcp`);
    console.log(`   Legacy SSE Endpoint: http://localhost:${PORT}/sse`);
});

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

