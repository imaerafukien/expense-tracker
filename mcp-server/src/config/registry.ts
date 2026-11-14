/**
 * @purpose Declarative configuration registry for agent personas, guardrails, policy thresholds, and MCP servers.
 *          Loads YAML configs from disk with hot-reloading file watchers and deterministic experiment variant routing.
 *
 * @primitive Agent Configuration Registry
 *
 * @sideEffects Reads configuration files from disk; establishes filesystem watchers for hot-reloading.
 */

import fs from 'fs';
import path from 'path';
import * as yaml from 'js-yaml';
import { GEMINI_DEFAULT_MODEL } from './models.js';

/**
 * @purpose Configuration options and system instructions for an agent persona.
 */
export interface PersonaConfig {
    id: string;
    model: string;
    thinkingBudget?: number;
    temperature?: number;
    maxTurnOutputTokens?: number;
    tags?: string[];
    instructions: string;
}

/**
 * @purpose Compiled regex pattern and strike action for input security guardrails.
 */
export interface GuardrailPattern {
    id: string;
    regex: string;
    compiled: RegExp;
    strikePoints: number;
    action: 'REJECT' | 'SUSPEND' | 'WARN';
    reason?: string;
}

/**
 * @purpose Guardrail configuration defining message length limits, turn caps, and disallowed injection patterns.
 */
export interface GuardrailConfig {
    id: string;
    version: string;
    maxMessageLength: number;
    maxHistoryTurns: number;
    disallowedPatterns: GuardrailPattern[];
}

/**
 * @purpose Financial safety policies defining HITL confirmation caps and positive amount invariants.
 */
export interface PolicyConfig {
    id: string;
    version: string;
    enforcePositiveAmounts: boolean;
    hitlThresholds: {
        unconfirmedAmountCapPhp: number;
        creditCardCashAdvanceCapPhp: number;
    };
    rules: {
        maxTransactionsPerTurn: number;
        auditAllModifications: boolean;
    };
}

/**
 * @purpose Connection and tool authorization settings for an external MCP server transport.
 */
export interface McpServerConfig {
    id: string;
    transport: 'StreamableHTTP' | 'stdio';
    url: string;
    timeoutMs: number;
    headers: {
        forwardBearerToken: boolean;
    };
    tools: {
        allowed: string[];
        disabled: string[];
    };
}

interface PersonaYamlMeta {
    id?: string;
    model?: string;
    thinkingBudget?: number;
    temperature?: number;
    maxTurnOutputTokens?: number;
    tags?: string[];
}

interface GuardrailPatternYaml {
    id: string;
    regex: string;
    strikePoints?: number;
    action?: 'REJECT' | 'SUSPEND' | 'WARN';
    reason?: string;
}

interface GuardrailYaml {
    id?: string;
    version?: string;
    maxMessageLength?: number;
    maxHistoryTurns?: number;
    disallowedPatterns?: GuardrailPatternYaml[];
}

interface PolicyYaml {
    id?: string;
    version?: string;
    enforcePositiveAmounts?: boolean;
    hitlThresholds?: {
        unconfirmedAmountCapPhp?: number;
        creditCardCashAdvanceCapPhp?: number;
    };
    rules?: {
        maxTransactionsPerTurn?: number;
        auditAllModifications?: boolean;
    };
}

interface McpServerYaml {
    id?: string;
    transport?: 'StreamableHTTP' | 'stdio';
    url?: string;
    timeoutMs?: number;
    headers?: {
        forwardBearerToken?: boolean;
    };
    tools?: {
        allowed?: string[];
        disabled?: string[];
    };
}

/**
 * @purpose A/B testing variant configuration mapping traffic percentage to persona, guardrails, and policies.
 */
export interface ExperimentVariant {
    trafficPercentage: number;
    persona: string;
    guardrails: string;
    policy: string;
    mcp: string;
}

/**
 * @purpose Experiment routing configuration managing traffic splitting across variants.
 */
export interface ExperimentConfig {
    experimentId: string;
    enabled: boolean;
    splitStrategy: 'user_id_hash' | 'round_robin';
    variants: Record<string, ExperimentVariant>;
}

/**
 * @purpose Fully resolved agent configuration bundle combining persona, guardrails, policy, and MCP settings.
 */
export interface ResolvedAgentConfig {
    variantName: string;
    persona: PersonaConfig;
    guardrails: GuardrailConfig;
    policy: PolicyConfig;
    mcp: McpServerConfig;
}

/**
 * @purpose Central registry loading, caching, watching, and resolving declarative YAML agent configurations.
 */
export class ConfigRegistry {
    private basePath: string;
    private personas = new Map<string, PersonaConfig>();
    private guardrails = new Map<string, GuardrailConfig>();
    private policies = new Map<string, PolicyConfig>();
    private mcpServers = new Map<string, McpServerConfig>();
    private experimentConfig: ExperimentConfig | null = null;
    private watchers: fs.FSWatcher[] = [];

    constructor(basePath: string) {
        this.basePath = basePath;
        this.reloadAll();
        this.setupWatchers();
    }

    public reloadAll(): void {
        this.loadPersonas();
        this.loadGuardrails();
        this.loadPolicies();
        this.loadMcpServers();
        this.loadExperimentConfig();
        console.log(`[ConfigRegistry] Loaded ${this.personas.size} personas, ${this.guardrails.size} guardrails, ${this.policies.size} policies, ${this.mcpServers.size} mcp-configs.`);
    }

    private loadPersonas(): void {
        const dir = path.join(this.basePath, 'personas');
        if (!fs.existsSync(dir)) return;
        this.personas.clear();

        for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.md'))) {
            const raw = fs.readFileSync(path.join(dir, file), 'utf-8');
            const parts = raw.split(/^---$/m);
            if (parts.length >= 3) {
                const meta = (yaml.load(parts[1]) || {}) as PersonaYamlMeta;
                const instructions = parts.slice(2).join('---').trim();
                const id = meta.id || path.basename(file, '.md');
                this.personas.set(id, {
                    id,
                    model: meta.model || GEMINI_DEFAULT_MODEL,
                    thinkingBudget: meta.thinkingBudget ?? 0,
                    temperature: meta.temperature ?? 0.1,
                    maxTurnOutputTokens: meta.maxTurnOutputTokens ?? 1000,
                    tags: meta.tags || [],
                    instructions
                });
            }
        }
    }

    private loadGuardrails(): void {
        const dir = path.join(this.basePath, 'guardrails');
        if (!fs.existsSync(dir)) return;
        this.guardrails.clear();

        for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.yaml') || f.endsWith('.yml'))) {
            const raw = fs.readFileSync(path.join(dir, file), 'utf-8');
            const data = (yaml.load(raw) || {}) as GuardrailYaml;
            const id = data.id || path.basename(file, path.extname(file));

            const compiledPatterns: GuardrailPattern[] = (data.disallowedPatterns || []).map((p: GuardrailPatternYaml) => {
                let flags = '';
                let patternStr = p.regex;
                if (patternStr.startsWith('(?i)')) {
                    flags = 'i';
                    patternStr = patternStr.substring(4);
                }
                return {
                    id: p.id,
                    regex: p.regex,
                    compiled: new RegExp(patternStr, flags),
                    strikePoints: p.strikePoints ?? 1,
                    action: p.action || 'REJECT',
                    reason: p.reason
                };
            });

            this.guardrails.set(id, {
                id,
                version: data.version || '1.0.0',
                maxMessageLength: data.maxMessageLength ?? 2000,
                maxHistoryTurns: data.maxHistoryTurns ?? 10,
                disallowedPatterns: compiledPatterns
            });
        }
    }

    private loadPolicies(): void {
        const dir = path.join(this.basePath, 'policies');
        if (!fs.existsSync(dir)) return;
        this.policies.clear();

        for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.yaml') || f.endsWith('.yml'))) {
            const raw = fs.readFileSync(path.join(dir, file), 'utf-8');
            const data = (yaml.load(raw) || {}) as PolicyYaml;
            const id = data.id || path.basename(file, path.extname(file));

            this.policies.set(id, {
                id,
                version: data.version || '1.0.0',
                enforcePositiveAmounts: data.enforcePositiveAmounts ?? true,
                hitlThresholds: {
                    unconfirmedAmountCapPhp: data.hitlThresholds?.unconfirmedAmountCapPhp ?? 5000,
                    creditCardCashAdvanceCapPhp: data.hitlThresholds?.creditCardCashAdvanceCapPhp ?? 2000
                },
                rules: {
                    maxTransactionsPerTurn: data.rules?.maxTransactionsPerTurn ?? 3,
                    auditAllModifications: data.rules?.auditAllModifications ?? true
                }
            });
        }
    }

    private loadMcpServers(): void {
        const dir = path.join(this.basePath, 'mcp-servers');
        if (!fs.existsSync(dir)) return;
        this.mcpServers.clear();

        for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.yaml') || f.endsWith('.yml'))) {
            const raw = fs.readFileSync(path.join(dir, file), 'utf-8');
            const data = (yaml.load(raw) || {}) as McpServerYaml;
            const id = data.id || path.basename(file, path.extname(file));

            // Expand environment variables in URL
            let resolvedUrl = data.url || 'http://localhost:8080/mcp';
            resolvedUrl = resolvedUrl.replace(/\$\{([^}]+)\}/g, (_: string, expr: string) => {
                const [varName, defVal] = expr.split(':-');
                return process.env[varName] || defVal || '';
            });

            this.mcpServers.set(id, {
                id,
                transport: data.transport || 'StreamableHTTP',
                url: resolvedUrl,
                timeoutMs: data.timeoutMs ?? 15000,
                headers: {
                    forwardBearerToken: data.headers?.forwardBearerToken ?? true
                },
                tools: {
                    allowed: data.tools?.allowed || [],
                    disabled: data.tools?.disabled || []
                }
            });
        }
    }

    private loadExperimentConfig(): void {
        const expFile = path.join(this.basePath, 'experiments', 'active-experiments.yaml');
        if (fs.existsSync(expFile)) {
            const raw = fs.readFileSync(expFile, 'utf-8');
            this.experimentConfig = yaml.load(raw) as ExperimentConfig;
        }
    }

    private setupWatchers(): void {
        try {
            const watcher = fs.watch(this.basePath, { recursive: true }, (_eventType, filename) => {
                if (filename && (filename.endsWith('.yaml') || filename.endsWith('.yml') || filename.endsWith('.md'))) {
                    console.log(`[ConfigRegistry] Detected change in ${filename}, reloading config...`);
                    this.reloadAll();
                }
            });
            this.watchers.push(watcher);
        } catch (err) {
            console.warn('[ConfigRegistry] File watcher could not be started:', err);
        }
    }

    public close(): void {
        for (const w of this.watchers) w.close();
        this.watchers = [];
    }

    /**
     * Resolves the active configuration bundle for a given user.
     * Respects A/B testing splits or manual overrides.
     */
    public resolveForUser(userId: string, overrideVariant?: string): ResolvedAgentConfig {
        let variantName = 'control';

        if (overrideVariant && this.experimentConfig?.variants[overrideVariant]) {
            variantName = overrideVariant;
        } else if (this.experimentConfig?.enabled && this.experimentConfig.variants) {
            // Deterministic user hash (0-99)
            let hash = 0;
            for (let i = 0; i < userId.length; i++) {
                hash = (hash * 31 + userId.charCodeAt(i)) % 100;
            }

            let cumulative = 0;
            for (const [name, variant] of Object.entries(this.experimentConfig.variants)) {
                cumulative += variant.trafficPercentage || 0;
                if (hash < cumulative) {
                    variantName = name;
                    break;
                }
            }
        }

        const variant = this.experimentConfig?.variants[variantName] || {
            trafficPercentage: 100,
            persona: 'concise-v1',
            guardrails: 'strict-v1',
            policy: 'standard-policy-v1',
            mcp: 'local-expense-mcp'
        };

        const persona = this.personas.get(variant.persona) || this.personas.values().next().value;
        const guardrails = this.guardrails.get(variant.guardrails) || this.guardrails.values().next().value;
        const policy = this.policies.get(variant.policy) || this.policies.values().next().value;
        const mcp = this.mcpServers.get(variant.mcp) || this.mcpServers.values().next().value;

        if (!persona) throw new Error(`[ConfigRegistry] No valid persona found for variant: ${variantName}`);
        if (!guardrails) throw new Error(`[ConfigRegistry] No valid guardrails found for variant: ${variantName}`);
        if (!policy) throw new Error(`[ConfigRegistry] No valid policy found for variant: ${variantName}`);
        if (!mcp) throw new Error(`[ConfigRegistry] No valid MCP config found for variant: ${variantName}`);

        return {
            variantName,
            persona,
            guardrails,
            policy,
            mcp
        };
    }
}
