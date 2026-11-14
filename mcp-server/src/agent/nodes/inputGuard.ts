/**
 * @purpose ADK workflow input guard node evaluating prompt length and security guardrail patterns before LLM execution.
 *
 * @primitive Agent Input Guard Node
 *
 * @invariant Messages exceeding length limits or matching disallowed prompt injection regexes must be routed to 'blocked'.
 *
 * @sideEffects Records abuse strikes via antiAbuse middleware when guardrail patterns are violated.
 */

import { FunctionNode, type NodeContext } from '@google/adk';
import type { GuardrailConfig } from '../../config/registry.js';
import { recordAbuseStrike } from '../../middleware/antiAbuse.js';

/**
 * @purpose Input payload for the input guard node containing user message, ID, and client IP.
 */
export interface GuardInput {
    message: string;
    userId: string;
    clientIp?: string;
}

/**
 * @purpose Output routing decision produced by the input guard node ('allowed' or 'blocked').
 */
export interface GuardOutput {
    allowed: boolean;
    route: 'allowed' | 'blocked';
    message: string;
    reason?: string;
}

/**
 * @purpose Factory function creating an ADK FunctionNode that validates incoming prompts against guardrail rules.
 */
export function createInputGuardNode(guardrails: GuardrailConfig): FunctionNode<GuardInput, GuardOutput> {
    return new FunctionNode<GuardInput, GuardOutput>(
        'input_guard',
        async (ctx: NodeContext, input: GuardInput): Promise<GuardOutput> => {
            const text = input.message || '';

            // Check message length clamp
            if (text.length > guardrails.maxMessageLength) {
                return {
                    allowed: false,
                    route: 'blocked',
                    message: text,
                    reason: `Message length exceeds maximum allowable limit of ${guardrails.maxMessageLength} characters.`
                };
            }

            // Check compiled disallowed patterns
            for (const pattern of guardrails.disallowedPatterns) {
                if (pattern.compiled.test(text)) {
                    // Record strike in anti-abuse system if configured
                    if (input.userId && pattern.strikePoints > 0) {
                        await recordAbuseStrike(
                            input.userId,
                            `GUARDRAIL_TRIGGER_${pattern.id}`,
                            pattern.strikePoints,
                            input.clientIp
                        );
                    }

                    return {
                        allowed: false,
                        route: 'blocked',
                        message: text,
                        reason: pattern.reason || 'Query rejected: disallowed prompt pattern or jailbreak signature detected.'
                    };
                }
            }

            // Store message into session state
            ctx.state.set('last_user_prompt', text);

            return {
                allowed: true,
                route: 'allowed',
                message: text
            };
        }
    );
}
