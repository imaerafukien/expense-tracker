import { FunctionNode, type NodeContext } from '@google/adk';
import type { PolicyConfig } from '../../config/registry.js';

export interface AuditInput {
    reply: string;
    [key: string]: unknown;
}

export interface AuditOutput {
    reply: string;
    auditStatus: 'PASSED' | 'FLAGGED';
    pendingConfirmation?: boolean;
    confirmationDetails?: Record<string, unknown>;
}

export function createPolicyAuditNode(policy: PolicyConfig): FunctionNode<AuditInput, AuditOutput> {
    return new FunctionNode<AuditInput, AuditOutput>(
        'policy_audit',
        async (ctx: NodeContext, input: any): Promise<any> => {
            let reply = '';
            if (typeof input === 'string') {
                reply = input;
            } else if (input?.content?.parts) {
                reply = input.content.parts
                    .filter((p: any) => typeof p?.text === 'string')
                    .map((p: any) => p.text)
                    .join(' ');
            } else if (input?.parts) {
                reply = input.parts
                    .filter((p: any) => typeof p?.text === 'string')
                    .map((p: any) => p.text)
                    .join(' ');
            } else if (input?.reply) {
                reply = input.reply;
            } else if (input?.output) {
                reply = typeof input.output === 'string' ? input.output : JSON.stringify(input.output);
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
