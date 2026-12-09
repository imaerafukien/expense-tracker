/**
 * @purpose ADK runner orchestration application managing multi-turn agent turns, financial policy enforcement,
 *          skill progressive disclosure, telemetry logging, and action staging.
 *
 * @primitive Agent Application Orchestrator
 *
 * @invariant High-value actions or deletions must adhere to FinancialPolicyEngine confirmation requirements.
 *
 * @sideEffects Evaluates turn workflows, stages actions in Firestore, and emits structured turn logs.
 */

import path from 'path';
import { fileURLToPath } from 'url';
import {
    Runner,
    getFunctionCalls,
    InMemorySessionService,
    InMemoryMemoryService,
    LoggingPlugin,
    ReflectAndRetryModelPlugin,
    ReflectAndRetryToolPlugin,
    SecurityPlugin,
    PolicyOutcome,
    type BasePolicyEngine,
    type ToolCallPolicyContext,
    type PolicyCheckResult,
    type SkillToolset
} from '@google/adk';

import { ConfigRegistry, type ResolvedAgentConfig } from '../config/registry.js';
import { GEMINI_DEFAULT_MODEL } from '../config/models.js';
import { createAgentSkillToolset } from './skills.js';
import { createExpenseCopilotWorkflow } from './workflow.js';
import { checkUsageLimits, recordUsage } from '../usage.js';
import { logStructured, estimateGeminiCost } from '../services/telemetry.js';
import { stageAction, resolvePendingStagedActionsForTool } from '../services/staging.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * @purpose Execution options for a single agent turn including session ID, history, and variant overrides.
 */
export interface AgentTurnOptions {
    overrideVariant?: string;
    clientIp?: string;
    sessionId?: string;
    history?: Array<{ role: 'user' | 'model'; text: string }>;
}

/**
 * @purpose Captured record of an executed tool invocation with name and arguments.
 */
export interface ToolCallRecord {
    name: string;
    args?: Record<string, unknown>;
}

/**
 * @purpose Response payload returned from an agent turn execution including reply, tools, and staged actions.
 */
export interface AgentTurnResponse {
    reply: string;
    toolCallsExecuted: string[];
    toolCalls?: ToolCallRecord[];
    variantName: string;
    auditStatus?: string;
    pendingConfirmation?: boolean;
    stagedAction?: {
        id: string;
        actionType: string;
        description: string;
        payload: Record<string, unknown>;
        expiresAt: string;
        status: string;
    };
    resolvedActionIds?: string[];
}

/**
 * Enterprise Financial Policy Engine implementing ADK BasePolicyEngine.
 */
class FinancialPolicyEngine implements BasePolicyEngine {
    constructor(private getConfig: () => ResolvedAgentConfig) {}

    async evaluate(context: ToolCallPolicyContext): Promise<PolicyCheckResult> {
        const { tool, toolArgs } = context;
        const config = this.getConfig();
        const cap = config.policy.hitlThresholds?.unconfirmedAmountCapPhp ?? 25000;

        // Policy: Deleting a transaction permanently removes records and adjusts account balances.
        // delete_transaction ALWAYS requires explicit user confirmation.
        if (tool.name === 'delete_transaction') {
            if (toolArgs.confirmed === true) {
                return { outcome: PolicyOutcome.ALLOW };
            }
            return {
                outcome: PolicyOutcome.DENY,
                reason: 'Deleting a transaction permanently removes records and adjusts account balances. Confirmation required before calling delete_transaction.'
            };
        }

        if (
            tool.name === 'add_transaction' ||
            tool.name === 'record_debt' ||
            tool.name === 'update_transaction' ||
            tool.name === 'record_debt_payment'
        ) {
            const hasAmount = toolArgs.amount !== undefined;
            const amount = hasAmount ? Number(toolArgs.amount) : undefined;


            if (toolArgs.confirmed === false) {
                return {
                    outcome: PolicyOutcome.DENY,
                    reason: `Explicit user confirmation required before calling ${tool.name}.`
                };
            }


            // Policy: Enforce strictly positive amounts
            if (config.policy.enforcePositiveAmounts && amount !== undefined && (!amount || amount <= 0)) {
                const label = tool.name === 'record_debt' ? 'Debt'
                    : tool.name === 'record_debt_payment' ? 'Debt payment'
                    : tool.name === 'update_transaction' ? 'Transaction update'
                    : 'Transaction';
                return {
                    outcome: PolicyOutcome.DENY,
                    reason: `${label} amount must be strictly greater than zero.`
                };
            }

            // Policy: Require confirmation for high-value transactions/debts/updates/payments
            if (amount !== undefined && amount >= cap) {
                if (toolArgs.confirmed === true) {
                    return { outcome: PolicyOutcome.ALLOW };
                }
                const label = tool.name === 'record_debt' ? 'Debt'
                    : tool.name === 'record_debt_payment' ? 'Debt payment'
                    : tool.name === 'update_transaction' ? 'Transaction update'
                    : 'Transaction';
                return {
                    outcome: PolicyOutcome.DENY,
                    reason: `${label} of ₱${amount.toLocaleString()} exceeds unconfirmed threshold of ₱${cap.toLocaleString()}. Confirmation required before calling ${tool.name}.`
                };
            }
        }

        return { outcome: PolicyOutcome.ALLOW };
    }
}

/**
 * @purpose ADK runner application managing agent workflow execution, sessions, policy engines, and staging.
 */
export class ExpenseTrackerAgentApp {
    private configRegistry: ConfigRegistry;
    private sessionService: InMemorySessionService;
    private memoryService: InMemoryMemoryService;
    private skillToolset: SkillToolset | null = null;
    private plugins: NonNullable<ConstructorParameters<typeof Runner>[0]['plugins']> = [];
    private activeVariant: ResolvedAgentConfig | null = null;

    constructor(configBasePath?: string) {
        const resolvedPath = configBasePath || path.resolve(__dirname, '../../config');
        this.configRegistry = new ConfigRegistry(resolvedPath);
        this.sessionService = new InMemorySessionService();
        this.memoryService = new InMemoryMemoryService();
    }

    public async initialize(): Promise<void> {
        // 1. Load Skills Toolset for progressive disclosure
        const skillsPath = path.resolve(__dirname, '../../config/skills');
        this.skillToolset = await createAgentSkillToolset(skillsPath);

        // 2. Initialize Policy Engine
        const policyEngine = new FinancialPolicyEngine(() => {
            return this.activeVariant || this.configRegistry.resolveForUser('default');
        });

        // 3. Assemble Plugin Stack (Observability, Security, Self-Healing)
        this.plugins = [
            new LoggingPlugin(),
            new SecurityPlugin({ policyEngine }),
            new ReflectAndRetryModelPlugin({ maxRetries: 3, throwExceptionIfRetryExceeded: false }),
            new ReflectAndRetryToolPlugin({ maxRetries: 2 })
        ];

        console.log('[ExpenseTrackerAgentApp] Initialized successfully with ADK 2.0 plugin stack.');
    }

    public getConfigRegistry(): ConfigRegistry {
        return this.configRegistry;
    }

    public getSessionService(): InMemorySessionService {
        return this.sessionService;
    }

    /**
     * Executes a user turn through the aligned ADK 2.0 Graph Workflow.
     */
    public async runTurn(
        userId: string,
        message: string,
        options: AgentTurnOptions = {}
    ): Promise<AgentTurnResponse> {
        // 1. Check weekly quota limits
        const limitCheck = await checkUsageLimits(userId, 'agent_chat');
        if (!limitCheck.allowed) {
            return {
                reply: limitCheck.reason || 'You have reached your weekly AI interaction limit. Usage resets every Monday.',
                toolCallsExecuted: [],
                variantName: 'quota_exceeded'
            };
        }

        // 2. Resolve A/B experiment variant configuration
        const config = this.configRegistry.resolveForUser(userId, options.overrideVariant);
        this.activeVariant = config;

        // 3. Instantiate Workflow
        const workflow = createExpenseCopilotWorkflow(userId, config, this.skillToolset);

        const startTime = Date.now();
        const executedTools: string[] = [];
        const capturedToolCalls: ToolCallRecord[] = [];
        const failedTools = new Set<string>();
        let finalReply = '';
        const auditStatus = 'PASSED';
        let pendingConfirmation = false;
        let totalPromptTokens = 0;
        let totalCandidatesTokens = 0;

        try {
            // 4. Drive execution via ADK Runner
            const runner = new Runner({
                appName: 'expense_tracker',
                agent: workflow,
                sessionService: this.sessionService,
                memoryService: this.memoryService,
                plugins: this.plugins
            });

            // 4. Ground multi-turn conversation history context
            let promptToSend = message;
            if (options.history && options.history.length > 0) {
                const validHistory = options.history
                    .filter(h => h.text && !h.text.startsWith('⚠️'))
                    .slice(-10);
                if (validHistory.length > 0) {
                    const contextStr = validHistory
                        .map(h => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.text}`)
                        .join('\n');
                    promptToSend = `[Conversation Context]\n${contextStr}\n\n[Current User Message]\n${message}`;
                }
            }

            for await (const event of runner.runEphemeral({
                userId,
                newMessage: {
                    parts: [{ text: promptToSend }]
                }
            })) {
                const rawEvent = event as unknown as Record<string, unknown>;
                if (rawEvent.errorCode) {
                    const errMsg = typeof rawEvent.errorMessage === 'string' ? rawEvent.errorMessage : 'Workflow error';
                    throw new Error(`[ADK Error ${String(rawEvent.errorCode)}] ${errMsg}`);
                }

                // Capture natural language response from agent/audit/refusal nodes (ignoring workflow container metadata)
                const isAgentAuthor = event.author === 'policy_audit' || 
                                     event.author === 'fast_refusal' || 
                                     (typeof event.author === 'string' && event.author.startsWith('expense_copilot'));

                if (isAgentAuthor && event.content?.parts) {
                    const textParts = (event.content.parts as unknown[])
                        .filter((p: unknown): p is { text: string } => typeof (p as { text?: unknown })?.text === 'string')
                        .map(p => p.text);

                    if (textParts.length > 0) {
                        finalReply = textParts.join(' ');
                    }
                }

                const calls = getFunctionCalls(event);
                if (calls && calls.length > 0) {
                    for (const call of calls) {
                        if (call.name) {
                            if (!executedTools.includes(call.name)) {
                                executedTools.push(call.name);
                            }
                            capturedToolCalls.push({
                                name: call.name,
                                args: (call.args as Record<string, unknown>) || {}
                            });
                        }
                    }
                }

                if (event.content?.parts) {
                    for (const part of event.content.parts as unknown[]) {
                        const fr = (part as { functionResponse?: { response?: { error?: unknown }; name?: string } })?.functionResponse;
                        if (fr && fr.name) {
                            if (fr.response?.error) {
                                failedTools.add(fr.name);
                                const errStr = typeof fr.response.error === 'string'
                                    ? fr.response.error
                                    : JSON.stringify(fr.response.error);

                                const isSafetyPolicyBlock =
                                    errStr.includes('Action Denied by Safety Policy') ||
                                    errStr.includes('requires explicit user confirmation') ||
                                    errStr.includes('exceeds the policy confirmation threshold') ||
                                    errStr.includes('exceeds unconfirmed threshold') ||
                                    errStr.includes('Confirmation required before calling');

                                const isLifecycleTool =
                                    fr.name === 'add_transaction' ||
                                    fr.name === 'record_debt' ||
                                    fr.name === 'update_transaction' ||
                                    fr.name === 'delete_transaction' ||
                                    fr.name === 'record_debt_payment';

                                if (isLifecycleTool && isSafetyPolicyBlock) {
                                    pendingConfirmation = true;
                                }
                            } else {
                                // If the tool succeeds (e.g. retry within the same turn), clear prior failure
                                failedTools.delete(fr.name);
                            }
                        }
                    }
                }

                if (event.usageMetadata) {
                    totalPromptTokens += event.usageMetadata.promptTokenCount || 0;
                    totalCandidatesTokens += event.usageMetadata.candidatesTokenCount || 0;
                }
            }

            // Estimate minimal tokens if not captured in events
            if (totalPromptTokens === 0) {
                totalPromptTokens = Math.ceil((message.length + (config.persona.instructions?.length || 0)) / 4);
                totalCandidatesTokens = Math.ceil(finalReply.length / 4);
            }

            // Record cumulative token usage
            await recordUsage(
                userId,
                'agent_chat',
                config.persona.model || GEMINI_DEFAULT_MODEL,
                totalPromptTokens,
                totalCandidatesTokens
            );

            const latencyMs = Date.now() - startTime;
            const estimatedCost = estimateGeminiCost(totalPromptTokens, totalCandidatesTokens);

            logStructured({
                severity: 'INFO',
                message: 'AI Copilot Turn Completed (ADK Workflow)',
                userId,
                action: 'agent_chat',
                model: config.persona.model || GEMINI_DEFAULT_MODEL,
                variant: config.variantName,
                promptTokens: totalPromptTokens,
                candidatesTokens: totalCandidatesTokens,
                latencyMs,
                estimatedCostUsd: estimatedCost,
                auditStatus
            });
        } catch (err) {
            console.error('[ExpenseTrackerAgentApp] Error running workflow turn:', err);
            throw err;
        }

        if (finalReply.toLowerCase().includes('confirm') || finalReply.toLowerCase().includes('confirmation')) {
            pendingConfirmation = true;
        }

        const successfulTools = executedTools.filter(t => !failedTools.has(t));

        // Auto-resolve pending staged actions in Firestore if confirmed: true was executed directly via chat
        const allResolvedActionIds: string[] = [];
        for (const call of capturedToolCalls) {
            const isLifecycleTool =
                call.name === 'add_transaction' ||
                call.name === 'record_debt' ||
                call.name === 'update_transaction' ||
                call.name === 'delete_transaction' ||
                call.name === 'record_debt_payment';

            if (
                isLifecycleTool &&
                successfulTools.includes(call.name) &&
                call.args?.confirmed === true
            ) {
                try {
                    const resolved = await resolvePendingStagedActionsForTool(userId, call.name, call.args);
                    allResolvedActionIds.push(...resolved);
                } catch (resolveErr) {
                    console.error('[ExpenseTrackerAgentApp] Error resolving matching staged actions:', resolveErr);
                }
            }
        }

        let stagedActionResponse: AgentTurnResponse['stagedAction'];
        if (pendingConfirmation) {
            // Strictly stage ONLY tool calls that failed or were blocked by policy; never stage already-successful calls
            const callToStage = capturedToolCalls.find(c =>
                (
                    c.name === 'add_transaction' ||
                    c.name === 'record_debt' ||
                    c.name === 'update_transaction' ||
                    c.name === 'delete_transaction' ||
                    c.name === 'record_debt_payment'
                ) &&
                (failedTools.has(c.name) || !successfulTools.includes(c.name))
            );

            if (callToStage) {
                try {
                    const staged = await stageAction(userId, callToStage.name, callToStage.args || {});
                    stagedActionResponse = {
                        id: staged.id,
                        actionType: staged.actionType,
                        description: staged.description,
                        payload: staged.payload,
                        expiresAt: staged.expiresAt.toDate().toISOString(),
                        status: staged.status
                    };
                } catch (stageErr) {
                    console.error('[ExpenseTrackerAgentApp] Failed to stage action in Firestore:', stageErr);
                }
            }
        }

        return {
            reply: finalReply || 'I could not complete the request. Please provide more details or confirm the transaction.',
            toolCallsExecuted: successfulTools,
            toolCalls: capturedToolCalls,
            variantName: config.variantName,
            auditStatus,
            pendingConfirmation,
            stagedAction: stagedActionResponse,
            resolvedActionIds: allResolvedActionIds.length > 0 ? allResolvedActionIds : undefined
        };
    }
}

// Global Singleton Application Instance & Single-Flight Boot Promise
let globalAppInstance: ExpenseTrackerAgentApp | null = null;
let globalInitPromise: Promise<ExpenseTrackerAgentApp> | null = null;
let agentAppFactory: () => ExpenseTrackerAgentApp = () => new ExpenseTrackerAgentApp();

/**
 * @purpose Returns the global singleton instance of the Expense Tracker agent application,
 *          coalescing concurrent cold-start initialization into a single in-flight promise.
 * @invariant At most one initialize() call runs concurrently; rejected boots clear globalInitPromise for clean retry.
 * @sideEffects Lazily instantiates and initializes ExpenseTrackerAgentApp on first call.
 */
export async function getExpenseAgentApp(): Promise<ExpenseTrackerAgentApp> {
    if (globalAppInstance) {
        return globalAppInstance;
    }

    if (!globalInitPromise) {
        const instance = agentAppFactory();
        globalInitPromise = instance
            .initialize()
            .then(() => {
                globalAppInstance = instance;
                return instance;
            })
            .catch((err) => {
                globalInitPromise = null;
                throw err;
            });
    }

    return globalInitPromise;
}

/**
 * @purpose Clears cached singleton instance and in-flight init promise for isolated unit tests.
 */
export function resetExpenseAgentAppForTesting(): void {
    globalAppInstance = null;
    globalInitPromise = null;
}

/**
 * @purpose Overrides the ExpenseTrackerAgentApp constructor factory for deterministic boot tests.
 */
export function setAgentAppFactoryForTesting(factory: (() => ExpenseTrackerAgentApp) | null): void {
    agentAppFactory = factory ?? (() => new ExpenseTrackerAgentApp());
}
