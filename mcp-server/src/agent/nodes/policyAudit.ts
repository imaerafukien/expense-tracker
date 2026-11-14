/**
 * @purpose ADK workflow post-turn policy audit node enforcing human-in-the-loop (HITL) confirmation for high-value actions.
 *
 * @primitive Agent Policy Audit Node
 *
 * @invariant Unconfirmed transactions exceeding configured HITL caps must append confirmation warnings and flag audit status.
 *
 * @sideEffects Inspects and updates session state with audit status and pending confirmation flags.
 */

import { FunctionNode, type NodeContext } from '@google/adk';
import type { PolicyConfig } from '../../config/registry.js';

/**
 * @purpose Input payload for policy audit containing agent turn replies or tool outputs.
 */
export interface AuditInput {
    reply: string;
    [key: string]: unknown;
}

/**
 * @purpose Output payload of policy audit including flagged audit status and confirmation requirements.
 */
export interface AuditOutput {
    reply: string;
    auditStatus: 'PASSED' | 'FLAGGED';
    pendingConfirmation?: boolean;
    confirmationDetails?: Record<string, unknown>;
}

/**
 * @purpose Factory function creating an ADK FunctionNode that checks session state against financial policies.
 */
export function createPolicyAuditNode(policy: PolicyConfig): FunctionNode<AuditInput, string> {
    return new FunctionNode<AuditInput, string>(
        'policy_audit',
        async (ctx: NodeContext, input: unknown): Promise<string> => {
            let reply = '';
            const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : null;
            if (typeof input === 'string') {
                reply = input;
            } else if (raw?.content && typeof raw.content === 'object' && Array.isArray((raw.content as { parts?: unknown[] }).parts)) {
                reply = ((raw.content as { parts: unknown[] }).parts)
                    .filter((p: unknown): p is { text: string } => typeof (p as { text?: unknown })?.text === 'string')
                    .map(p => p.text)
                    .join(' ');
            } else if (Array.isArray(raw?.parts)) {
                reply = (raw.parts as unknown[])
                    .filter((p: unknown): p is { text: string } => typeof (p as { text?: unknown })?.text === 'string')
                    .map(p => p.text)
                    .join(' ');
            } else if (typeof raw?.reply === 'string') {
                reply = raw.reply;
            } else if (raw?.output) {
                reply = typeof raw.output === 'string' ? raw.output : JSON.stringify(raw.output);
            }

            // Check if a high-value transaction was logged in session state
            const pendingHighValue = ctx.state.get('pending_high_value_transaction') as Record<string, unknown> | undefined;

            let auditStatus: 'PASSED' | 'FLAGGED' = 'PASSED';
            let pendingConfirmation = false;

            if (pendingHighValue && !pendingHighValue.confirmed) {
                const amount = Number(pendingHighValue.amount || 0);
                if (amount >= policy.hitlThresholds.unconfirmedAmountCapPhp) {
                    reply = `${reply}\n\n⚠️ **High-Value Transaction Notice**: This transaction is ₱${amount.toLocaleString()} (≥ ₱${policy.hitlThresholds.unconfirmedAmountCapPhp.toLocaleString()}). Please confirm before proceeding.`;
                    auditStatus = 'FLAGGED';
                    pendingConfirmation = true;
                }
            }

            ctx.state.set('audit_status', auditStatus);
            ctx.state.set('pending_confirmation', pendingConfirmation);

            return reply || 'I could not complete the request. Please provide more details or confirm the transaction.';
        }
    );
}
