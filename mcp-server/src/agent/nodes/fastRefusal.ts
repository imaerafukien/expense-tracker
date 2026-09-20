import { FunctionNode, type NodeContext } from '@google/adk';
import type { GuardOutput } from './inputGuard.js';

export interface FastRefusalOutput {
    reply: string;
    refused: boolean;
    reason: string;
}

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
