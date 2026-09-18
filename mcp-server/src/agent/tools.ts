import { FunctionTool } from '@google/adk';
import {
    GetCategoriesSchema,
    GetAccountsSchema,
    AddTransactionSchema,
    GetUsageSchema,
    handleGetCategories,
    handleGetAccounts,
    handleAddTransaction,
    handleGetUsage
} from '../tools/index.js';

/**
 * Creates user-scoped ADK 2.0 FunctionTools for financial management.
 * All operations are strictly bound to the authenticated user ID.
 */
export function createCopilotTools(userId: string): FunctionTool[] {
    const getCategoriesTool = new FunctionTool({
        name: 'get_categories',
        description: 'Retrieve all available spending and income categories configured for the user. Useful for matching transactions to valid categories.',
        parameters: GetCategoriesSchema as any,
        execute: async (args) => {
            return await handleGetCategories(userId, args as any);
        }
    });

    const getAccountsTool = new FunctionTool({
        name: 'get_accounts',
        description: 'Retrieve all bank accounts, digital wallets, cash on hand, and credit cards with their running balances for the user.',
        parameters: GetAccountsSchema as any,
        execute: async () => {
            return await handleGetAccounts(userId);
        }
    });

    const getUsageTool = new FunctionTool({
        name: 'get_usage',
        description: 'Retrieve the user’s weekly AI token usage, receipt scans, and agent call quotas.',
        parameters: GetUsageSchema as any,
        execute: async () => {
            return await handleGetUsage(userId);
        }
    });

    const addTransactionTool = new FunctionTool({
        name: 'add_transaction',
        description: 'Persist a verified financial transaction to the user’s database. ONLY execute after confirming the amount, category, account, and date with the user.',
        parameters: AddTransactionSchema as any,
        execute: async (args) => {
            return await handleAddTransaction(userId, args as any);
        }
    });

    return [getCategoriesTool, getAccountsTool, getUsageTool, addTransactionTool];
}
