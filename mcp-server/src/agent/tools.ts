import { FunctionTool, type Context } from '@google/adk';
import {
    GetCategoriesSchema,
    CreateCategorySchema,
    GetAccountsSchema,
    AddTransactionSchema,
    GetUsageSchema,
    handleGetCategories,
    handleCreateCategory,
    handleGetAccounts,
    handleAddTransaction,
    handleGetUsage
} from '../tools/index.js';

/**
 * Default high-value transaction threshold in PHP.
 * Used as fallback when no policy config is provided.
 * This should match the default in registry.ts and standard.yaml.
 */
const DEFAULT_HITL_THRESHOLD_PHP = 25000;

/**
 * Creates user-scoped ADK 2.0 FunctionTools for financial management.
 * Leverages ToolContext for session state and confirmation tracking.
 *
 * @param userId - The authenticated user's Firebase UID.
 * @param policyCapPhp - The high-value transaction threshold from the resolved
 *   policy config. This eliminates the old hardcoded 5000 that conflicted with
 *   the 25000 in copilot.ts and the values in policy YAML files.
 */
export function createCopilotTools(userId: string, policyCapPhp?: number): FunctionTool[] {
    const cap = policyCapPhp ?? DEFAULT_HITL_THRESHOLD_PHP;

    const getCategoriesTool = new FunctionTool({
        name: 'get_categories',
        description: 'Retrieve all available spending and income categories configured for the user. Note: users can also specify custom or new categories not present in this list.',
        parameters: GetCategoriesSchema as any,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetCategories(effectiveUserId, args as any);
        }
    });

    const createCategoryTool = new FunctionTool({
        name: 'create_category',
        description: 'Explicitly create a new income or expense category in the user\'s account so it appears in their settings and dropdown lists.',
        parameters: CreateCategorySchema as any,
        execute: async (args: any, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleCreateCategory(effectiveUserId, args);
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
        description: 'Retrieve the user\'s weekly AI token usage, receipt scans, and agent call quotas.',
        parameters: GetUsageSchema as any,
        execute: async (_args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            return await handleGetUsage(effectiveUserId);
        }
    });

    const addTransactionTool = new FunctionTool({
        name: 'add_transaction',
        description: 'Persist a verified financial transaction to the user\'s database. Supports both existing categories and new custom categories (which will be automatically registered for the user). Only execute after confirming amount, category, account, and date.',
        parameters: AddTransactionSchema as any,
        execute: async (args: any, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;

            // Track high-value transactions in session state for audit visibility.
            // Uses the policy-driven cap instead of a hardcoded magic number.
            if (toolContext?.state) {
                if (args.confirmed) {
                    toolContext.state.set('pending_high_value_transaction', undefined);
                } else if (args.amount >= cap) {
                    toolContext.state.set('pending_high_value_transaction', {
                        amount: args.amount,
                        accountId: args.accountId,
                        categoryId: args.categoryId,
                        description: args.description,
                        date: args.date
                    });
                }
            }

            const result = await handleAddTransaction(effectiveUserId, args);

            if (toolContext?.state) {
                toolContext.state.set('last_created_transaction_id', result.transactionId);
            }

            return result;
        }
    });

    return [getCategoriesTool, createCategoryTool, getAccountsTool, getUsageTool, addTransactionTool];
}
