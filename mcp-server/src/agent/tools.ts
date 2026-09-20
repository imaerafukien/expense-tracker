import { FunctionTool, type Context } from '@google/adk';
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
 * Leverages ToolContext for session state and confirmation tracking.
 */
export function createCopilotTools(userId: string): FunctionTool[] {
    const getCategoriesTool = new FunctionTool({
        name: 'get_categories',
        description: 'Retrieve all available spending and income categories configured for the user. Useful for matching transactions to valid categories.',
        parameters: GetCategoriesSchema as any,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetCategories(effectiveUserId, args as any);
        }
    });

    const getAccountsTool = new FunctionTool({
        name: 'get_accounts',
        description: 'Retrieve all bank accounts, digital wallets, cash on hand, and credit cards with their running balances for the user.',
        parameters: GetAccountsSchema as any,
        execute: async (_args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetAccounts(effectiveUserId);
        }
    });

    const getUsageTool = new FunctionTool({
        name: 'get_usage',
        description: 'Retrieve the user’s weekly AI token usage, receipt scans, and agent call quotas.',
        parameters: GetUsageSchema as any,
        execute: async (_args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetUsage(effectiveUserId);
        }
    });

    const addTransactionTool = new FunctionTool({
        name: 'add_transaction',
        description: 'Persist a verified financial transaction to the user’s database. ONLY execute after confirming the amount, category, account, and date with the user.',
        parameters: AddTransactionSchema as any,
        execute: async (args: any, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;

            // Track high value transactions in state for audit / confirmation
            if (args.amount >= 5000 && toolContext?.state) {
                toolContext.state.set('pending_high_value_transaction', {
                    amount: args.amount,
                    accountId: args.accountId,
                    categoryId: args.categoryId,
                    description: args.description,
                    date: args.date
                });
            }

            const result = await handleAddTransaction(effectiveUserId, args);

            if (toolContext?.state) {
                toolContext.state.set('last_created_transaction_id', result.transactionId);
            }

            return result;
        }
    });

    return [getCategoriesTool, getAccountsTool, getUsageTool, addTransactionTool];
}
