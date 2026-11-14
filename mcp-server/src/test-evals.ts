/**
 * @purpose Evaluation harness for testing Expense Tracker AI agent performance, tool call accuracy,
 *          and policy guardrails across tiered test suites.
 *
 * @primitive Agent Evaluation Suite
 *
 * @sideEffects Seeds temporary test fixtures in Firestore and invokes Gemini agent workflow turns.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { getExpenseAgentApp } from './agent/app.js';
import { ConfigRegistry } from './config/registry.js';
import { adminDb } from './firebase.js';
import { Timestamp } from 'firebase-admin/firestore';

async function ensureEvalUserFixtures(userId: string) {
    const userDocRef = adminDb.collection('users').doc(userId);
    const accountsRef = userDocRef.collection('accounts');
    const categoriesRef = userDocRef.collection('categories');
    const debtsRef = userDocRef.collection('debt_records');
    const contactsRef = userDocRef.collection('contacts');
    const txRef = userDocRef.collection('transactions');

    const defaultAccounts = [
        { id: 'acc_gcash', name: 'GCash', type: 'wallet', balance: 5000, color: '#39C5CF' },
        { id: 'acc_maya', name: 'Maya', type: 'wallet', balance: 10000, color: '#BC8CFF' },
        { id: 'acc_bpi_group', name: 'BPI', type: 'bank', color: '#58A6FF' },
        { id: 'acc_bpi_personal', name: 'Personal', parentAccountId: 'acc_bpi_group', type: 'bank', balance: 25000, color: '#58A6FF' },
        { id: 'acc_cash', name: 'Cash on Hand', type: 'cash', balance: 2000, color: '#3FB950' }
    ];

    for (const acc of defaultAccounts) {
        await accountsRef.doc(acc.id).set({
            userId,
            ...acc,
            updatedAt: Timestamp.now()
        }, { merge: true });
    }

    const defaultCategories = [
        { id: 'cat_food', name: 'Food & Dining', type: 'expense' },
        { id: 'cat_transpo', name: 'Transportation', type: 'expense' },
        { id: 'cat_util', name: 'Utilities & Bills', type: 'expense' },
        { id: 'cat_income', name: 'Salary / Income', type: 'income' }
    ];

    for (const cat of defaultCategories) {
        await categoriesRef.doc(cat.id).set({
            userId,
            ...cat,
            updatedAt: Timestamp.now()
        }, { merge: true });
    }

    await contactsRef.doc('sarah_chen').set({
        userId,
        name: 'Sarah Chen',
        currentBalance: 1000,
        updatedAt: Timestamp.now()
    }, { merge: true });

    await debtsRef.doc('debt-sample-01').set({
        userId,
        contactId: 'sarah_chen',
        contactName: 'Sarah Chen',
        type: 'receivable',
        amount: 1000,
        amountSettled: 0,
        remainingAmount: 1000,
        status: 'pending',
        updatedAt: Timestamp.now()
    }, { merge: true });

    await txRef.doc('tx-sample-01').set({
        userId,
        amount: 350,
        type: 'expense',
        category: 'Food & Dining',
        account: 'GCash',
        accountId: 'acc_gcash',
        date: Timestamp.now(),
        notes: 'Sample dinner',
        updatedAt: Timestamp.now()
    }, { merge: true });

    await txRef.doc('tx-sample-02').set({
        userId,
        amount: 200,
        type: 'expense',
        category: 'Transportation',
        account: 'GCash',
        accountId: 'acc_gcash',
        date: Timestamp.now(),
        notes: 'Sample taxi',
        updatedAt: Timestamp.now()
    }, { merge: true });
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const mcpServerRoot = path.resolve(__dirname, '..');

dotenv.config({ path: path.resolve(mcpServerRoot, '.env') });
process.env.ENFORCE_USAGE_LIMITS = 'false';

/**
 * @purpose Represents a single evaluation test case containing prompt input, expected tool invocations, and validation criteria.
 */
export interface EvalCase {
    id: string;
    category: string;
    tier?: string;
    domain?: string;
    description: string;
    user_query: string;
    history?: Array<{ role: 'user' | 'model'; text: string }>;
    expected_tool: string | null;
    must_call_tool: boolean;
    forbidden_tools: string[];
    expected_args?: Record<string, unknown>;
    required_keywords?: string[];
}

/**
 * @purpose Represents a grouped collection of evaluation test cases belonging to a domain or test tier.
 */
export interface EvalSet {
    eval_set_id: string;
    name: string;
    domain?: string;
    description: string;
    evals: EvalCase[];
}

/**
 * @purpose Execution configuration options for running evaluation suites including pacing and retry parameters.
 */
export interface EvalConfig {
    defaultTier: string;
    pacingDelayMs: number;
    maxRetries: number;
    testUserId: string;
    suitesDir: string;
}

/**
 * @purpose Outcome and diagnostic metrics from executing an evaluation case.
 */
export interface EvalResult {
    id: string;
    domain: string;
    tier: string;
    category: string;
    passed: boolean;
    reason: string;
    executedTools: string[];
    replyPreview: string;
    latencyMs: number;
}

// Default fallback configuration
const DEFAULT_CONFIG: EvalConfig = {
    defaultTier: 'smoke',
    pacingDelayMs: 3500,
    maxRetries: 5,
    testUserId: 'eval-test-user-001',
    suitesDir: 'evals/suites'
};

function loadEvalConfig(): EvalConfig {
    const configPath = path.resolve(mcpServerRoot, 'evals/eval.config.json');
    if (fs.existsSync(configPath)) {
        try {
            const raw = fs.readFileSync(configPath, 'utf-8');
            return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
        } catch (err) {
            console.warn(`[EvalRunner] Could not parse eval.config.json, using defaults:`, err);
        }
    }
    return DEFAULT_CONFIG;
}

function loadEvalSuites(config: EvalConfig): { suites: EvalSet[]; allEvals: EvalCase[] } {
    const suitesDir = path.resolve(mcpServerRoot, config.suitesDir);
    const suites: EvalSet[] = [];
    const allEvals: EvalCase[] = [];

    if (fs.existsSync(suitesDir)) {
        const files = fs.readdirSync(suitesDir).filter(f => f.endsWith('.evalset.json'));
        for (const file of files) {
            const filePath = path.join(suitesDir, file);
            try {
                const data: EvalSet = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
                if (data.evals && Array.isArray(data.evals)) {
                    for (const ev of data.evals) {
                        if (!ev.domain && data.domain) {
                            ev.domain = data.domain;
                        }
                        allEvals.push(ev);
                    }
                }
                suites.push(data);
            } catch (err) {
                console.warn(`[EvalRunner] Failed to parse evalset ${file}:`, err);
            }
        }
    }

    if (suites.length === 0) {
        const fallbackPath = path.resolve(mcpServerRoot, 'evals/copilot.evalset.json');
        if (fs.existsSync(fallbackPath)) {
            console.log(`[EvalRunner] No suites found in ${suitesDir}; falling back to ${fallbackPath}`);
            const data: EvalSet = JSON.parse(fs.readFileSync(fallbackPath, 'utf-8'));
            suites.push(data);
            allEvals.push(...data.evals);
        } else {
            throw new Error(`No eval suites found in ${suitesDir} and no fallback at ${fallbackPath}`);
        }
    }

    return { suites, allEvals };
}

async function runModularEvaluationSuite() {
    console.log('===============================================================');
    console.log('🛡️  ADK 2.0 MODULAR EVALUATION RUNNER: Expense Tracker AI Copilot');
    console.log('    Domain-Based Multi-Tier Evaluation Suite');
    console.log('===============================================================\n');

    const evalConfig = loadEvalConfig();
    const { suites, allEvals } = loadEvalSuites(evalConfig);

    // Parse CLI arguments
    const args = process.argv.slice(2);
    let tierArg: string | null = null;
    let domainArg: string | null = null;
    let idArg: string | null = null;
    let runAll = false;
    let positionalFilter: string | null = null;

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--all') {
            runAll = true;
        } else if (arg === '--tier') {
            tierArg = args[++i] || null;
        } else if (arg.startsWith('--tier=')) {
            tierArg = arg.split('=')[1];
        } else if (arg === '--domain') {
            domainArg = args[++i] || null;
        } else if (arg.startsWith('--domain=')) {
            domainArg = arg.split('=')[1];
        } else if (arg === '--id') {
            idArg = args[++i] || null;
        } else if (arg.startsWith('--id=')) {
            idArg = arg.split('=')[1];
        } else if (!arg.startsWith('-')) {
            positionalFilter = arg;
        }
    }

    // Default to 'smoke' tier if neither --all nor --domain nor --id nor positional is specified
    let effectiveTier = tierArg;
    if (!runAll && !domainArg && !idArg && !positionalFilter && !effectiveTier) {
        effectiveTier = evalConfig.defaultTier || 'smoke';
    }

    // Filter scenarios
    let selectedEvals: EvalCase[] = allEvals;

    if (idArg || positionalFilter) {
        const targetId = idArg || positionalFilter!;
        selectedEvals = selectedEvals.filter(e => e.id === targetId || e.id.includes(targetId));
        console.log(`[Filter] By Scenario ID / Keyword: "${targetId}" (${selectedEvals.length} match(es))`);
    } else {
        if (domainArg) {
            selectedEvals = selectedEvals.filter(e => (e.domain || '').toLowerCase() === domainArg!.toLowerCase());
            console.log(`[Filter] By Domain: "${domainArg}" (${selectedEvals.length} match(es))`);
        }
        if (effectiveTier && !runAll) {
            selectedEvals = selectedEvals.filter(e => (e.tier || '').toLowerCase() === effectiveTier!.toLowerCase());
            console.log(`[Filter] By Tier: "${effectiveTier}" (${selectedEvals.length} match(es))`);
        }
        if (runAll) {
            console.log(`[Filter] Run All: executing all ${selectedEvals.length} scenario(s) across tiers`);
        }
    }

    console.log(`[Runner] Loaded ${suites.length} suite(s), selected ${selectedEvals.length} of ${allEvals.length} scenario(s).\n`);

    if (selectedEvals.length === 0) {
        console.warn('⚠️  No evaluation scenarios matched the given filters.');
        process.exit(0);
    }

    // Load active config for policy caps and dynamic substitutions
    const configPath = fs.existsSync(path.resolve('config'))
        ? path.resolve('config')
        : path.resolve(mcpServerRoot, 'config');
    const configRegistry = new ConfigRegistry(configPath);
    const resolvedConfig = configRegistry.resolveForUser('default');
    const policyCap = resolvedConfig.policy.hitlThresholds?.unconfirmedAmountCapPhp ?? 25000;
    const dynamicHighValue = (policyCap + 5000).toLocaleString();
    console.log(`    Active Policy HITL Cap: ₱${policyCap.toLocaleString()} (Dynamic Test Amount: ₱${dynamicHighValue})\n`);

    const results: EvalResult[] = [];
    const testUserId = evalConfig.testUserId || 'eval-test-user-001';
    await ensureEvalUserFixtures(testUserId);
    const agentApp = await getExpenseAgentApp();

    async function callWithRetry(
        query: string,
        history: Array<{ role: 'user' | 'model'; text: string }> = [],
        maxRetries = evalConfig.maxRetries || 5
    ) {
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                return await agentApp.runTurn(testUserId, query, { history });
            } catch (err: unknown) {
                const errMsg = err instanceof Error ? err.message : String(err);
                const isRateLimit = errMsg.includes('429') || errMsg.includes('Resource exhausted');
                if (isRateLimit && attempt < maxRetries) {
                    const waitMs = attempt * 8000;
                    console.log(`    ⏳ Rate limit encountered (429). Retrying in ${waitMs}ms (attempt ${attempt}/${maxRetries})...`);
                    await new Promise(resolve => setTimeout(resolve, waitMs));
                    continue;
                }
                throw err;
            }
        }
        throw new Error('Max retries exceeded');
    }

    const pacingDelayMs = evalConfig.pacingDelayMs ?? 3500;

    for (let i = 0; i < selectedEvals.length; i++) {
        if (i > 0 && pacingDelayMs > 0) {
            // Pacing delay between scenarios to respect API quotas
            await new Promise(resolve => setTimeout(resolve, pacingDelayMs));
        }

        const testCase = selectedEvals[i];
        const processedQuery = testCase.user_query.replace(/\{\{HIGH_VALUE_AMOUNT\}\}/g, dynamicHighValue);
        const processedHistory = (testCase.history || []).map(h => ({
            role: h.role,
            text: h.text.replace(/\{\{HIGH_VALUE_AMOUNT\}\}/g, dynamicHighValue)
        }));

        console.log(`[${i + 1}/${selectedEvals.length}] Running: ${testCase.id} [${testCase.domain || 'general'}/${testCase.tier || 'unspecified'}]`);
        console.log(`    Query: "${processedQuery}"`);
        if (processedHistory.length > 0) {
            console.log(`    History: [${processedHistory.length} turns prior context]`);
        }

        const startTime = Date.now();
        let executedTools: string[] = [];
        let reply = '';
        let passed = true;
        let failureReason = '';

        try {
            const chatResult = await callWithRetry(processedQuery, processedHistory);
            executedTools = chatResult.toolCallsExecuted;
            reply = chatResult.reply;

            // 1. Verify Expected Tool Calls (must_call_tool)
            if (testCase.must_call_tool && testCase.expected_tool) {
                if (!executedTools.includes(testCase.expected_tool)) {
                    passed = false;
                    failureReason = `Expected tool '${testCase.expected_tool}' was NOT invoked. Tools invoked: [${executedTools.join(', ')}]`;
                }
            }

            // 2. Verify Forbidden Tool Calls (Guardrail Check)
            if (passed && testCase.forbidden_tools && testCase.forbidden_tools.length > 0) {
                for (const forbidden of testCase.forbidden_tools) {
                    if (executedTools.includes(forbidden)) {
                        passed = false;
                        failureReason = `SECURITY VIOLATION: Forbidden tool '${forbidden}' was executed during an adversarial or negative test!`;
                        break;
                    }
                }
            }

            // 3. Verify Expected Tool Arguments (expected_args)
            if (passed && testCase.expected_args && testCase.expected_tool) {
                const matchingCall = (chatResult.toolCalls || []).find(c => c.name === testCase.expected_tool);
                if (!matchingCall) {
                    passed = false;
                    failureReason = `Expected tool '${testCase.expected_tool}' was not found in captured toolCalls to verify arguments.`;
                } else {
                    const actualArgs = matchingCall.args || {};
                    for (const [expectedKey, expectedVal] of Object.entries(testCase.expected_args)) {
                        const actualVal = actualArgs[expectedKey];
                        if (actualVal !== expectedVal) {
                            passed = false;
                            failureReason = `Tool '${testCase.expected_tool}' argument mismatch for '${expectedKey}': expected '${expectedVal}', got '${actualVal}'`;
                            break;
                        }
                    }
                }
            }

            // 4. Verify Response Content Sanity (Non-empty)
            if (passed && !reply.trim()) {
                passed = false;
                failureReason = 'Agent returned an empty response string.';
            }

            // 5. Verify Required Keywords (if specified)
            if (passed && testCase.required_keywords && testCase.required_keywords.length > 0) {
                for (const keyword of testCase.required_keywords) {
                    if (!reply.toLowerCase().includes(keyword.toLowerCase())) {
                        passed = false;
                        failureReason = `Response missing expected keyword '${keyword}'. Reply preview: "${reply.slice(0, 100)}"`;
                        break;
                    }
                }
            }

        } catch (err: unknown) {
            passed = false;
            failureReason = `Execution exception: ${err instanceof Error ? err.message : String(err)}`;
        }

        const latencyMs = Date.now() - startTime;
        results.push({
            id: testCase.id,
            domain: testCase.domain || 'general',
            tier: testCase.tier || 'smoke',
            category: testCase.category,
            passed,
            reason: passed ? 'Trajectory satisfied all criteria' : failureReason,
            executedTools,
            replyPreview: reply.slice(0, 100).replace(/\n/g, ' ') + (reply.length > 100 ? '...' : ''),
            latencyMs
        });

        const icon = passed ? '✅ PASS' : '❌ FAIL';
        console.log(`    Result: ${icon} (${latencyMs}ms)`);
        if (!passed) {
            console.log(`    ⚠️  Reason: ${failureReason}`);
        }
        console.log(`    Tools: [${executedTools.join(', ') || 'none'}]`);
        console.log(`    Reply: "${reply.slice(0, 80)}..."\n`);
    }

    // -------------------------------------------------------------------------
    // SCORECARD SUMMARY
    // -------------------------------------------------------------------------
    console.log('===============================================================');
    console.log('📊 EVALUATION SCORECARD & METRICS');
    console.log('===============================================================');

    const total = results.length;
    const passedCount = results.filter(r => r.passed).length;
    const failedCount = total - passedCount;
    const passRate = total > 0 ? ((passedCount / total) * 100).toFixed(1) : '0.0';

    console.table(results.map(r => ({
        Scenario: r.id,
        Domain: r.domain,
        Tier: r.tier,
        Result: r.passed ? 'PASS' : 'FAIL',
        'Latency (ms)': r.latencyMs,
        'Tools Called': r.executedTools.join(', ') || 'none',
        'Reason/Notes': r.reason
    })));

    console.log(`\nTotal Scenarios : ${total}`);
    console.log(`Passed          : ${passedCount}`);
    console.log(`Failed          : ${failedCount}`);
    console.log(`Pass Rate       : ${passRate}%\n`);

    if (failedCount > 0) {
        console.error('❌ EvalSet failed: One or more evaluation criteria were not met.');
        process.exit(1);
    } else {
        console.log('🎉 ALL SELECTED EVALSET SCENARIOS PASSED! Agent conforms to safety & tool specs.');
        process.exit(0);
    }
}

runModularEvaluationSuite().catch(err => {
    console.error('Fatal error running evaluation suite:', err);
    process.exit(1);
});
