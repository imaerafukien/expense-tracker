/**
 * @purpose User-scoped ADK FunctionTool factory binding financial domain operations (transactions, categories, accounts, analytics, debts) to the copilot agent.
 *
 * @primitive Copilot Financial Toolset
 *
 * @invariant 1. All tool invocations are strictly bound to the authenticated user's ID.
 * @invariant 2. High-value mutations exceeding the policy threshold require explicit user confirmation.
 * @invariant 3. Transaction and debt amounts must be positive numbers.
 *
 * @sideEffects Dispatches reads and writes to Firestore collections for transactions, accounts, categories, and debts.
 *
 * @whyNot Direct API routes: Packaging functions as ADK FunctionTools allows declarative schema enforcement, runtime validation, and transparent agent invocation.
 */

import { FunctionTool, type Context } from '@google/adk';
import { z } from 'zod';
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
} from '../tools/index.js';

/**
 * Default high-value transaction threshold in PHP.
 * Used as fallback when no policy config is provided.
 * This should match the default in registry.ts and standard.yaml.
 */
const DEFAULT_HITL_THRESHOLD_PHP = 25000;

type ToolParams = ConstructorParameters<typeof FunctionTool>[0]['parameters'];

/**
 * @purpose Creates user-scoped ADK FunctionTools for financial management including transactions, accounts, and analytics.
 */
export function createCopilotTools(userId: string, policyCapPhp?: number): FunctionTool[] {
    const cap = policyCapPhp ?? DEFAULT_HITL_THRESHOLD_PHP;

    const getCategoriesTool = new FunctionTool({
        name: 'get_categories',
        description: 'Retrieve all available spending and income categories configured for the user. Note: users can also specify custom or new categories not present in this list.',
        parameters: GetCategoriesSchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetCategories(effectiveUserId, args as z.infer<typeof GetCategoriesSchema>);
        }
    });

    const createCategoryTool = new FunctionTool({
        name: 'create_category',
        description: 'Explicitly create a new income or expense category in the user\'s account so it appears in their settings and dropdown lists.',
        parameters: CreateCategorySchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleCreateCategory(effectiveUserId, args as z.infer<typeof CreateCategorySchema>);
        }
    });

    const getAccountsTool = new FunctionTool({
        name: 'get_accounts',
        description: 'Retrieve all bank accounts, digital wallets, cash on hand, and credit cards with their running balances, hierarchy, and default account flag (isDefault) for the user.',
        parameters: GetAccountsSchema as unknown as ToolParams,
        execute: async (_args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetAccounts(effectiveUserId);
        }
    });

    const getUsageTool = new FunctionTool({
        name: 'get_usage',
        description: 'Retrieve the user\'s weekly AI token usage, receipt scans, and agent call quotas.',
        parameters: GetUsageSchema as unknown as ToolParams,
        execute: async (_args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetUsage(effectiveUserId);
        }
    });

    const addTransactionTool = new FunctionTool({
        name: 'add_transaction',
        description: 'Persist a verified financial transaction to the user\'s database. Supports both existing categories and new custom categories (which will be automatically registered for the user). For unconfirmed high-value requests (>= ₱25,000) or when proposing a transaction using an inferred category or default account, invoke with confirmed: false so the safety policy can intercept and stage an interactive confirmation card for the user. When explicitly confirmed by the user or when all fields were explicitly specified below the threshold, invoke with confirmed: true.',
        parameters: AddTransactionSchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            const typedArgs = args as z.infer<typeof AddTransactionSchema>;

            // Track high-value transactions in session state for audit visibility.
            // Uses the policy-driven cap instead of a hardcoded magic number.
            if (toolContext?.state) {
                if (typedArgs.confirmed) {
                    toolContext.state.set('pending_high_value_transaction', undefined);
                } else if (typedArgs.amount >= cap) {
                    toolContext.state.set('pending_high_value_transaction', {
                        amount: typedArgs.amount,
                        accountId: typedArgs.accountId,
                        categoryId: typedArgs.categoryId,
                        category: typedArgs.category,
                        date: typedArgs.date
                    });
                }
            }

            const result = await handleAddTransaction(effectiveUserId, typedArgs);

            if (toolContext?.state) {
                toolContext.state.set('last_created_transaction_id', result.transactionId);
            }

            return result;
        }
    });

    const getSpendingSummaryTool = new FunctionTool({
        name: 'get_spending_summary',
        description: 'Calculate exact mathematical spending and income summaries for a specified timeframe (e.g. today, yesterday, this_week, last_week, this_month, last_month, past_30_days, this_year, or custom range) with category breakdowns and top merchants. Prorates itemized receipts and excludes debt principal repayments.',
        parameters: GetSpendingSummarySchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetSpendingSummary(effectiveUserId, args as z.infer<typeof GetSpendingSummarySchema>);
        }
    });

    const compareSpendingPeriodsTool = new FunctionTool({
        name: 'compare_spending_periods',
        description: 'Compare spending between two distinct timeframes (e.g. this_month vs last_month, this_week vs last_week, or custom date ranges) with exact delta amounts, percentage changes, and trend analysis. Supports isolating a specific category.',
        parameters: CompareSpendingPeriodsSchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleCompareSpendingPeriods(effectiveUserId, args as z.infer<typeof CompareSpendingPeriodsSchema>);
        }
    });

    const getBalanceSheetSummaryTool = new FunctionTool({
        name: 'get_balance_sheet_summary',
        description: 'Retrieve an institutional GAAP Balance Sheet summary (Assets = Liabilities + Equity) for the user, computing total cash/bank balances, receivables from contacts, investment values, credit card liabilities, payables, and net worth.',
        parameters: GetBalanceSheetSummarySchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetBalanceSheetSummary(effectiveUserId, args as z.infer<typeof GetBalanceSheetSummarySchema>);
        }
    });

    const getDebtSummaryTool = new FunctionTool({
        name: 'get_debt_summary',
        description: 'Retrieve a high-level aggregate summary of outstanding debt totals across contacts (overall receivables vs payables). For specific debt records, pending debts, or IOUs, use get_debts.',
        parameters: GetDebtSummarySchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetDebtSummary(effectiveUserId, args as z.infer<typeof GetDebtSummarySchema>);
        }
    });

    const getContactsTool = new FunctionTool({
        name: 'get_contacts',
        description: 'Retrieve all contacts for the user with their current running balance (receivables vs payables). Supports searching by name or notes, and filtering for contacts with active balances.',
        parameters: GetContactsSchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetContacts(effectiveUserId, args as z.infer<typeof GetContactsSchema>);
        }
    });

    const createContactTool = new FunctionTool({
        name: 'create_contact',
        description: 'Create a new contact person in the user\'s address book. If a contact with the same name already exists, returns the existing contact.',
        parameters: CreateContactSchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleCreateContact(effectiveUserId, args as z.infer<typeof CreateContactSchema>);
        }
    });

    const getDebtsTool = new FunctionTool({
        name: 'get_debts',
        description: 'Retrieve individual pending or unsettled debt records, IOUs, and receivable/payable ledger items. Use when the user asks to see pending debts, what people owe them, or what they owe others.',
        parameters: GetDebtsSchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetDebts(effectiveUserId, args as z.infer<typeof GetDebtsSchema>);
        }
    });

    const recordDebtTool = new FunctionTool({
        name: 'record_debt',
        description: 'Record a new debt record or IOU. Sets the debt principal, creates the contact if needed, and atomically updates the contact\'s current balance. For unconfirmed high-value requests (>= ₱25,000), invoke with confirmed: false (or omit confirmed) so the safety policy can intercept and stage an interactive confirmation card for the user. When explicitly confirmed, invoke with confirmed: true.',
        parameters: RecordDebtSchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleRecordDebt(effectiveUserId, args as z.infer<typeof RecordDebtSchema>);
        }
    });

    const getTransactionsTool = new FunctionTool({
        name: 'get_transactions',
        description: 'Query and discover past transactions with optional filters (search query, category, account, type, date range, limit). Use when the user asks to find, list, update, or delete a transaction but has not provided its exact transactionId.',
        parameters: GetTransactionsSchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetTransactions(effectiveUserId, args as z.infer<typeof GetTransactionsSchema>);
        }
    });

    const updateTransactionTool = new FunctionTool({
        name: 'update_transaction',
        description: 'Update an existing financial transaction (e.g. change amount, category, account, date, merchant, or notes). For unconfirmed high-value requests (>= ₱25,000), invoke with confirmed: false (or omit confirmed) so the safety policy can intercept and stage an interactive confirmation card for the user. When explicitly confirmed, invoke with confirmed: true.',
        parameters: UpdateTransactionSchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleUpdateTransaction(effectiveUserId, args as z.infer<typeof UpdateTransactionSchema>);
        }
    });

    const deleteTransactionTool = new FunctionTool({
        name: 'delete_transaction',
        description: 'Permanently delete an existing transaction and reverse its effect on account balances. This is a high-risk destructive action and ALWAYS requires explicit user confirmation before executing. For unconfirmed requests, invoke with confirmed: false (or omit confirmed) so the safety policy can intercept and stage an interactive confirmation card. When confirmed, invoke with confirmed: true.',
        parameters: DeleteTransactionSchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleDeleteTransaction(effectiveUserId, args as z.infer<typeof DeleteTransactionSchema>);
        }
    });

    const recordDebtPaymentTool = new FunctionTool({
        name: 'record_debt_payment',
        description: 'Record a payment or settlement towards an existing debt record. Atomically updates the remaining debt balance, adjusts the contact\'s running balance, applies the payment to the user\'s account, and creates a balancing transaction. For unconfirmed high-value requests (>= ₱25,000), invoke with confirmed: false (or omit confirmed) so the safety policy can intercept and stage an interactive confirmation card. When confirmed, invoke with confirmed: true.',
        parameters: RecordDebtPaymentSchema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleRecordDebtPayment(effectiveUserId, args as z.infer<typeof RecordDebtPaymentSchema>);
        }
    });

    return [
        getCategoriesTool,
        createCategoryTool,
        getAccountsTool,
        getUsageTool,
        addTransactionTool,
        getSpendingSummaryTool,
        compareSpendingPeriodsTool,
        getBalanceSheetSummaryTool,
        getDebtSummaryTool,
        getContactsTool,
        createContactTool,
        getDebtsTool,
        recordDebtTool,
        getTransactionsTool,
        updateTransactionTool,
        deleteTransactionTool,
        recordDebtPaymentTool
    ];
}
