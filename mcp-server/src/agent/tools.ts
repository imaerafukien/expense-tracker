/**
 * @purpose User-scoped ADK FunctionTool factory binding financial domain operations (transactions, categories, accounts, analytics, debts) to the copilot agent.
 *
 * @primitive Copilot Financial Toolset
 *
 * @invariant 1. All tool invocations are strictly bound to the authenticated user's ID.
 * @invariant 2. High-value mutations exceeding the policy threshold require explicit user confirmation.
 * @invariant 3. Transaction and debt amounts must be positive numbers.
 * @invariant 4. Tool definitions and schemas derive exclusively from the shared 17-tool registry.
 *
 * @sideEffects Dispatches reads and writes to Firestore collections for transactions, accounts, categories, and debts.
 *
 * @whyNot Direct API routes: Packaging functions as ADK FunctionTools allows declarative schema enforcement, runtime validation, and transparent agent invocation.
 */

import { FunctionTool, type Context } from '@google/adk';
import { z } from 'zod';
import { TOOL_REGISTRY, type ToolDefinition } from '../tools/registry.js';

/**
 * Default high-value transaction threshold in PHP.
 * Used as fallback when no policy config is provided.
 * This should match the default in config/registry.ts and standard.yaml.
 */
const DEFAULT_HITL_THRESHOLD_PHP = 25000;

type ToolParams = ConstructorParameters<typeof FunctionTool>[0]['parameters'];

/**
 * @purpose Creates user-scoped ADK FunctionTools for financial management from the unified TOOL_REGISTRY.
 */
export function createCopilotTools(
    userId: string,
    policyCapPhp?: number,
    registry: readonly ToolDefinition<z.ZodTypeAny>[] = TOOL_REGISTRY
): FunctionTool[] {
    const cap = policyCapPhp ?? DEFAULT_HITL_THRESHOLD_PHP;

    return registry.map(def => new FunctionTool({
        name: def.name,
        description: def.description,
        parameters: def.schema as unknown as ToolParams,
        execute: async (args, toolContext?: Context) => {
            const effectiveUserId = (toolContext?.state?.get('userId') as string) || userId;
            const executeDefault = async () => await def.handler(effectiveUserId, args);

            if (def.adkExecuteHook) {
                return await def.adkExecuteHook({
                    userId: effectiveUserId,
                    args,
                    toolContext,
                    policyCapPhp: cap,
                    executeDefault
                });
            }

            return await executeDefault();
        }
    }));
}
