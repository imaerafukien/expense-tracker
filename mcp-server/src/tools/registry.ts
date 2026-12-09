/**
 * @purpose Single-source-of-truth 17-tool registry unifying MCP JSON-RPC, REST HTTP,
 *          and ADK FunctionTool schemas, descriptions, execution handlers, and ADK state hooks.
 *
 * @primitive Unified Tool Registry
 *
 * @invariant 1. All 17 tool names are unique and stay in strict parity across MCP, REST, and ADK.
 * @invariant 2. MCP input schemas strip $schema and additionalProperties while enforcing type: 'object'.
 *
 * @sideEffects Executes registered domain tool handlers that read/write Firestore and update ADK session state.
 *
 * @whyNot Separate per-transport switch statements: Duplicating schemas across server.ts and agent/tools.ts
 *         caused schema drift (missing optional fields and REST routes).
 */

import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Context } from '@google/adk';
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
} from './index.js';

/**
 * @purpose JSON Schema shape compatible with MCP ToolSchema.inputSchema.
 */
export interface McpToolInputSchema {
    type: 'object';
    properties: Record<string, object>;
    required?: string[];
    [key: string]: unknown;
}

/**
 * @purpose Execution context passed to optional ADK-specific tool hooks (e.g. high-value session state tracking).
 */
export interface AdkExecuteHookContext<TArgs = unknown> {
    userId: string;
    args: TArgs;
    toolContext?: Context;
    policyCapPhp: number;
    executeDefault: () => Promise<unknown>;
}

/**
 * @purpose Canonical definition binding a tool's name, prompt description, Zod schema, handler, and optional ADK hook.
 */
export interface ToolDefinition<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
    name: string;
    description: string;
    schema: TSchema;
    handler: (userId: string, args: z.infer<TSchema>) => Promise<unknown>;
    adkExecuteHook?: (ctx: AdkExecuteHookContext<z.infer<TSchema>>) => Promise<unknown>;
}

/**
 * @purpose Error thrown when dispatch requests a tool name absent from TOOL_REGISTRY.
 */
export class UnknownToolError extends Error {
    readonly toolName: string;

    constructor(toolName: string) {
        super(`Unknown tool name: ${toolName}`);
        this.name = 'UnknownToolError';
        this.toolName = toolName;
        Object.setPrototypeOf(this, UnknownToolError.prototype);
    }
}

/**
 * @purpose Helper preserving exact Zod schema inference per tool definition before storing in the heterogeneous registry array.
 */
function defineTool<TSchema extends z.ZodTypeAny>(def: ToolDefinition<TSchema>): ToolDefinition<z.ZodTypeAny> {
    return def as unknown as ToolDefinition<z.ZodTypeAny>;
}

/**
 * @purpose Recursively removes JSON Schema additionalProperties keys that MCP clients may reject.
 */
function stripAdditionalProperties(node: unknown): unknown {
    if (Array.isArray(node)) {
        return node.map(stripAdditionalProperties);
    }
    if (node && typeof node === 'object') {
        const cleaned: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
            if (key === 'additionalProperties') continue;
            cleaned[key] = stripAdditionalProperties(val);
        }
        return cleaned;
    }
    return node;
}

/**
 * @purpose Canonical registry of all 17 Expense Tracker tools shared across MCP, REST, and ADK.
 */
export const TOOL_REGISTRY: readonly ToolDefinition<z.ZodTypeAny>[] = [
    defineTool({
        name: 'get_categories',
        description: 'Retrieve all available spending and income categories configured for the user. Note: users can also specify custom or new categories not present in this list.',
        schema: GetCategoriesSchema,
        handler: (userId, args) => handleGetCategories(userId, args)
    }),
    defineTool({
        name: 'create_category',
        description: 'Explicitly create a new income or expense category in the user\'s account so it appears in their settings and dropdown lists.',
        schema: CreateCategorySchema,
        handler: (userId, args) => handleCreateCategory(userId, args)
    }),
    defineTool({
        name: 'get_accounts',
        description: 'Retrieve all bank accounts, digital wallets, cash on hand, and credit cards with their running balances, hierarchy, and default account flag (isDefault) for the user.',
        schema: GetAccountsSchema,
        handler: (userId) => handleGetAccounts(userId)
    }),
    defineTool({
        name: 'get_usage',
        description: 'Retrieve the user\'s weekly AI token usage, receipt scans, and agent call quotas.',
        schema: GetUsageSchema,
        handler: (userId) => handleGetUsage(userId)
    }),
    defineTool({
        name: 'add_transaction',
        description: 'Persist a verified financial transaction to the user\'s database. Supports both existing categories and new custom categories (which will be automatically registered for the user). For unconfirmed high-value requests (>= ₱25,000) or when proposing a transaction using an inferred category or default account, invoke with confirmed: false so the safety policy can intercept and stage an interactive confirmation card for the user. When explicitly confirmed by the user or when all fields were explicitly specified below the threshold, invoke with confirmed: true.',
        schema: AddTransactionSchema,
        handler: (userId, args) => handleAddTransaction(userId, args),
        adkExecuteHook: async ({ args, toolContext, policyCapPhp, executeDefault }) => {
            if (toolContext?.state) {
                if (args.confirmed) {
                    toolContext.state.set('pending_high_value_transaction', undefined);
                } else if (args.amount >= policyCapPhp) {
                    toolContext.state.set('pending_high_value_transaction', {
                        amount: args.amount,
                        accountId: args.accountId,
                        categoryId: args.categoryId,
                        category: args.category,
                        date: args.date
                    });
                }
            }

            const result = await executeDefault() as { transactionId?: string };

            if (toolContext?.state) {
                toolContext.state.set('last_created_transaction_id', result.transactionId);
            }

            return result;
        }
    }),
    defineTool({
        name: 'get_spending_summary',
        description: 'Calculate exact mathematical spending and income summaries for a specified timeframe (e.g. today, yesterday, this_week, last_week, this_month, last_month, past_30_days, this_year, or custom range) with category breakdowns and top merchants. Prorates itemized receipts and excludes debt principal repayments.',
        schema: GetSpendingSummarySchema,
        handler: (userId, args) => handleGetSpendingSummary(userId, args)
    }),
    defineTool({
        name: 'compare_spending_periods',
        description: 'Compare spending between two distinct timeframes (e.g. this_month vs last_month, this_week vs last_week, or custom date ranges) with exact delta amounts, percentage changes, and trend analysis. Supports isolating a specific category.',
        schema: CompareSpendingPeriodsSchema,
        handler: (userId, args) => handleCompareSpendingPeriods(userId, args)
    }),
    defineTool({
        name: 'get_balance_sheet_summary',
        description: 'Retrieve an institutional GAAP Balance Sheet summary (Assets = Liabilities + Equity) for the user, computing total cash/bank balances, receivables from contacts, investment values, credit card liabilities, payables, and net worth.',
        schema: GetBalanceSheetSummarySchema,
        handler: (userId, args) => handleGetBalanceSheetSummary(userId, args)
    }),
    defineTool({
        name: 'get_debt_summary',
        description: 'Retrieve a high-level aggregate summary of outstanding debt totals across contacts (overall receivables vs payables). For specific debt records, pending debts, or IOUs, use get_debts.',
        schema: GetDebtSummarySchema,
        handler: (userId, args) => handleGetDebtSummary(userId, args)
    }),
    defineTool({
        name: 'get_contacts',
        description: 'Retrieve all contacts for the user with their current running balance (receivables vs payables). Supports searching by name or notes, and filtering for contacts with active balances.',
        schema: GetContactsSchema,
        handler: (userId, args) => handleGetContacts(userId, args)
    }),
    defineTool({
        name: 'create_contact',
        description: 'Create a new contact person in the user\'s address book. If a contact with the same name already exists, returns the existing contact.',
        schema: CreateContactSchema,
        handler: (userId, args) => handleCreateContact(userId, args)
    }),
    defineTool({
        name: 'get_debts',
        description: 'Retrieve individual pending or unsettled debt records, IOUs, and receivable/payable ledger items. Use when the user asks to see pending debts, what people owe them, or what they owe others.',
        schema: GetDebtsSchema,
        handler: (userId, args) => handleGetDebts(userId, args)
    }),
    defineTool({
        name: 'record_debt',
        description: 'Record a new debt record or IOU. Sets the debt principal, creates the contact if needed, and atomically updates the contact\'s current balance. For unconfirmed high-value requests (>= ₱25,000), invoke with confirmed: false (or omit confirmed) so the safety policy can intercept and stage an interactive confirmation card for the user. When explicitly confirmed, invoke with confirmed: true.',
        schema: RecordDebtSchema,
        handler: (userId, args) => handleRecordDebt(userId, args)
    }),
    defineTool({
        name: 'get_transactions',
        description: 'Query and discover past transactions with optional filters (search query, category, account, type, date range, limit). Use when the user asks to find, list, update, or delete a transaction but has not provided its exact transactionId.',
        schema: GetTransactionsSchema,
        handler: (userId, args) => handleGetTransactions(userId, args)
    }),
    defineTool({
        name: 'update_transaction',
        description: 'Update an existing financial transaction (e.g. change amount, category, account, date, merchant, or notes). For unconfirmed high-value requests (>= ₱25,000), invoke with confirmed: false (or omit confirmed) so the safety policy can intercept and stage an interactive confirmation card for the user. When explicitly confirmed, invoke with confirmed: true.',
        schema: UpdateTransactionSchema,
        handler: (userId, args) => handleUpdateTransaction(userId, args)
    }),
    defineTool({
        name: 'delete_transaction',
        description: 'Permanently delete an existing transaction and reverse its effect on account balances. This is a high-risk destructive action and ALWAYS requires explicit user confirmation before executing. For unconfirmed requests, invoke with confirmed: false (or omit confirmed) so the safety policy can intercept and stage an interactive confirmation card. When confirmed, invoke with confirmed: true.',
        schema: DeleteTransactionSchema,
        handler: (userId, args) => handleDeleteTransaction(userId, args)
    }),
    defineTool({
        name: 'record_debt_payment',
        description: 'Record a payment or settlement towards an existing debt record. Atomically updates the remaining debt balance, adjusts the contact\'s running balance, applies the payment to the user\'s account, and creates a balancing transaction. For unconfirmed high-value requests (>= ₱25,000), invoke with confirmed: false (or omit confirmed) so the safety policy can intercept and stage an interactive confirmation card. When confirmed, invoke with confirmed: true.',
        schema: RecordDebtPaymentSchema,
        handler: (userId, args) => handleRecordDebtPayment(userId, args)
    })
];

const TOOL_BY_NAME = new Map<string, ToolDefinition<z.ZodTypeAny>>(
    TOOL_REGISTRY.map(def => [def.name, def])
);

/**
 * @purpose Converts a Zod object schema into an MCP-compatible JSON Schema 7 object without $schema or additionalProperties.
 */
export function toMcpInputSchema(schema: z.ZodTypeAny): McpToolInputSchema {
    const generated = zodToJsonSchema(schema, {
        target: 'jsonSchema7',
        $refStrategy: 'none'
    }) as Record<string, unknown>;

    const { $schema: _omitRootSchema, ...withoutDollarSchema } = generated;
    const sanitized = stripAdditionalProperties(withoutDollarSchema) as Record<string, unknown>;
    const properties = (
        sanitized.properties &&
        typeof sanitized.properties === 'object' &&
        !Array.isArray(sanitized.properties)
    )
        ? (sanitized.properties as Record<string, object>)
        : {};

    return {
        ...sanitized,
        type: 'object',
        properties
    };
}

/**
 * @purpose Looks up a registered tool definition by its exact canonical name.
 */
export function getToolDefinition(name: string): ToolDefinition<z.ZodTypeAny> | undefined {
    return TOOL_BY_NAME.get(name);
}

/**
 * @purpose Generates the MCP ListTools payload directly from TOOL_REGISTRY.
 */
export function getMcpToolDefinitions(): Array<{ name: string; description: string; inputSchema: McpToolInputSchema }> {
    return TOOL_REGISTRY.map(def => ({
        name: def.name,
        description: def.description,
        inputSchema: toMcpInputSchema(def.schema)
    }));
}

/**
 * @purpose Validates raw tool arguments with Zod and executes the registered tool handler for a user.
 * @invariant Throws UnknownToolError when name is not in TOOL_REGISTRY.
 */
export async function executeRegisteredTool(name: string, userId: string, rawArgs: unknown): Promise<unknown> {
    const def = getToolDefinition(name);
    if (!def) {
        throw new UnknownToolError(name);
    }
    const parsed = def.schema.parse(rawArgs ?? {});
    return await def.handler(userId, parsed);
}
