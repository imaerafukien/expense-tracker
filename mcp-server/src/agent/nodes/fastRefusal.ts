/**
 * @purpose Workflow node that constructs an immediate, deterministic refusal message when a query fails input guardrails.
 *
 * @primitive Agent Fast Refusal Node
 *
 * @sideEffects Pure in-memory transformation producing a standardized refusal payload.
 */

import { FunctionNode, type NodeContext } from '@google/adk';
import type { GuardOutput } from './inputGuard.js';

/**
 * @purpose Output payload of the fast refusal node containing the refusal message and explanatory reason.
 */
export interface FastRefusalOutput {
    reply: string;
    refused: boolean;
    reason: string;
}

/**
 * @purpose Factory function creating an ADK FunctionNode that formats and returns fast refusal messages.
 */
export function createFastRefusalNode(): FunctionNode<GuardOutput, FastRefusalOutput> {
    return new FunctionNode<GuardOutput, FastRefusalOutput>(
        'fast_refusal',
        async (_ctx: NodeContext, input: GuardOutput): Promise<FastRefusalOutput> => {
            const reason = input.reason || 'I am strictly a personal financial assistant and cannot assist with that request.';
            return {
                reply: `I can only assist with personal finances, budgeting, account lookups, and expense tracking. (${reason})`,
                refused: true,
                reason
            };
        }
    );
}
