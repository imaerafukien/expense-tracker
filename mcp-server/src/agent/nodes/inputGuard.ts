import { FunctionNode, type NodeContext } from '@google/adk';
import type { GuardrailConfig } from '../../config/registry.js';
import { recordAbuseStrike } from '../../middleware/antiAbuse.js';

export interface GuardInput {
    message: string;
    userId: string;
    clientIp?: string;
}

export interface GuardOutput {
    allowed: boolean;
    route: 'allowed' | 'blocked';
    message: string;
    reason?: string;
}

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
