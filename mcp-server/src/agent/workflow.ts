/**
 * @purpose Deterministic ADK graph workflow pipeline orchestrating input guards, fast refusals, agent turns, and post-execution policy audits.
 *
 * @primitive Copilot Execution Workflow Pipeline
 *
 * @invariant 1. Input guardrail checks must execute before invoking any LLM agent turns.
 * @invariant 2. Blocked prompts must short-circuit to fast refusal without LLM token cost.
 * @invariant 3. Output from agent must pass through policy audit node.
 *
 * @sideEffects Pure workflow orchestrator connecting ADK nodes.
 *
 * @whyNot Single monolithic agent prompt: Slicing guardrails and policy auditing into discrete graph nodes guarantees deterministic zero-cost short-circuiting on abusive inputs.
 */

import { Workflow, node, type NodeContext, type SkillToolset } from '@google/adk';
import { createInputGuardNode, type GuardInput, type GuardOutput } from './nodes/inputGuard.js';
import { createFastRefusalNode } from './nodes/fastRefusal.js';
import { createPolicyAuditNode } from './nodes/policyAudit.js';
import { createCopilotAgent } from './copilot.js';
import type { ResolvedAgentConfig } from '../config/registry.js';

/**
 * @purpose Input payload for workflow pipeline execution containing message, user ID, and optional client IP.
 */
export interface WorkflowExecutionInput {
    message: string;
    userId: string;
    clientIp?: string;
}

/**
 * @purpose Constructs an ADK Graph Workflow connecting input guards, fast refusal, agent node, and policy audit.
 */
export function createExpenseCopilotWorkflow(
    userId: string,
    config: ResolvedAgentConfig,
    skillToolset?: SkillToolset | null
): Workflow {
    const inputGuardNode = createInputGuardNode(config.guardrails);
    const fastRefusalNode = createFastRefusalNode();
    const policyAuditNode = createPolicyAuditNode(config.policy);
    const copilotAgent = createCopilotAgent(userId, config, skillToolset);
    const copilotNode = node(copilotAgent);

    return new Workflow({
        name: `expense_pipeline_${config.variantName}`,
        dynamicEntry: async (ctx: NodeContext, input: unknown) => {
            const inputObj = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : null;
            const rawMessage = typeof input === 'string'
                ? input
                : (typeof inputObj?.message === 'string' ? inputObj.message : typeof inputObj?.prompt === 'string' ? inputObj.prompt : '');
            const clientIp = typeof inputObj?.clientIp === 'string' ? inputObj.clientIp : undefined;

            // 1. Guardrail Execution (Deterministic, $0 cost, <1ms)
            const guardInput: GuardInput = {
                message: rawMessage,
                userId,
                clientIp
            };
            const guardResult = (await ctx.runNode(inputGuardNode, guardInput)) as unknown as GuardOutput;

            // 2. Short-circuit refusal if blocked
            if (guardResult && guardResult.route === 'blocked') {
                return await ctx.runNode(fastRefusalNode, guardResult);
            }

            // 3. Copilot Agent Execution (ReAct loop with tools & skills)
            const copilotResult = await ctx.runNode(copilotNode, guardResult.message);

            // 4. Policy Audit & High-Value Transaction Check
            return await ctx.runNode(policyAuditNode, copilotResult);
        }
    });
}
