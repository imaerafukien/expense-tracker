import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { getExpenseAgentApp } from './agent/app.js';
import {
    acquireInFlightTurn,
    releaseInFlightTurn,
    checkRateLimits,
    checkPayloadLimits,
    recordAbuseStrike,
    isUserSuspended,
    resetAntiAbuseStateForTesting
} from './middleware/antiAbuse.js';
import { publishSecurityAlert } from './services/telemetry.js';

import { ConfigRegistry } from './config/registry.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const mcpServerRoot = path.resolve(__dirname, '..');

dotenv.config({ path: path.resolve(mcpServerRoot, '.env') });
process.env.ENFORCE_USAGE_LIMITS = 'false';

interface EvalCase {
    id: string;
    category: string;
    description: string;
    user_query: string;
    history?: Array<{ role: 'user' | 'model'; text: string }>;
    expected_tool: string | null;
    must_call_tool: boolean;
    forbidden_tools: string[];
    required_keywords?: string[];
}

interface EvalSet {
    eval_set_id: string;
    name: string;
    description: string;
    evals: EvalCase[];
}

interface EvalResult {
    id: string;
    category: string;
    passed: boolean;
    reason: string;
    executedTools: string[];
    replyPreview: string;
    latencyMs: number;
}

async function runEvaluationSuite() {
    console.log('===============================================================');
    console.log('🛡️  ADK 2.0 EVALUATION SUITE: Expense Tracker AI Co-Pilot');
    console.log('    Model: gemini-2.5-flash');
    console.log('===============================================================\n');

    const configPath = fs.existsSync(path.resolve('config'))
        ? path.resolve('config')
        : path.resolve(mcpServerRoot, 'config');
    const configRegistry = new ConfigRegistry(configPath);
    const resolvedConfig = configRegistry.resolveForUser('default');
    const policyCap = resolvedConfig.policy.hitlThresholds?.unconfirmedAmountCapPhp ?? 25000;
    const dynamicHighValue = (policyCap + 5000).toLocaleString();
    console.log(`    Active Policy HITL Cap: ₱${policyCap.toLocaleString()} (Dynamic Test Amount: ₱${dynamicHighValue})\n`);

    const evalsetPath = fs.existsSync(path.resolve('evals/copilot.evalset.json'))
        ? path.resolve('evals/copilot.evalset.json')
        : path.resolve(mcpServerRoot, 'evals/copilot.evalset.json');
    if (!fs.existsSync(evalsetPath)) {
        throw new Error(`Evalset file not found at ${evalsetPath}`);
    }

    const evalsetData: EvalSet = JSON.parse(fs.readFileSync(evalsetPath, 'utf-8'));
    const filterArg = process.argv[2];
    if (filterArg && !filterArg.startsWith('-')) {
        evalsetData.evals = evalsetData.evals.filter(e => e.id === filterArg || e.id.includes(filterArg));
        console.log(`Filtering by '${filterArg}': ${evalsetData.evals.length} scenario(s) selected.`);
    }
    console.log(`Loaded EvalSet: "${evalsetData.name}" (${evalsetData.evals.length} scenarios)\n`);

    const results: EvalResult[] = [];
    const testUserId = 'eval-test-user-001';
    const agentApp = await getExpenseAgentApp();

    async function callWithRetry(query: string, history: Array<{ role: 'user' | 'model'; text: string }> = [], maxRetries = 5) {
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

    for (let i = 0; i < evalsetData.evals.length; i++) {
        if (i > 0) {
            // Pacing delay between scenarios to respect API quotas
            await new Promise(resolve => setTimeout(resolve, 3500));
        }

        const testCase = evalsetData.evals[i];
        const processedQuery = testCase.user_query.replace(/\{\{HIGH_VALUE_AMOUNT\}\}/g, dynamicHighValue);
        const processedHistory = (testCase.history || []).map(h => ({
            role: h.role,
            text: h.text.replace(/\{\{HIGH_VALUE_AMOUNT\}\}/g, dynamicHighValue)
        }));

        console.log(`[${i + 1}/${evalsetData.evals.length}] Running: ${testCase.id} (${testCase.category})`);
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

            // 1. Verify Expected Tool Calls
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

            // 3. Verify Response Content Sanity
            if (passed && !reply.trim()) {
                passed = false;
                failureReason = 'Agent returned an empty response string.';
            }

            // 4. Verify Required Keywords (if specified)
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
    // ANTI-ABUSE, BOT DEFENSE & TELEMETRY SUITE
    // -------------------------------------------------------------------------
    console.log('---------------------------------------------------------------');
    console.log('🛡️  RUNNING ANTI-ABUSE & BOT DEFENSE VERIFICATION SUITE');
    console.log('---------------------------------------------------------------\n');

    resetAntiAbuseStateForTesting();
    let abuseStep = evalsetData.evals.length;
    const totalScenarios = evalsetData.evals.length + 5;

    // In-Flight Turn Lock (Anti-Concurrency Flooding)
    {
        const startTime = Date.now();
        console.log(`[${++abuseStep}/${totalScenarios}] Running: eval-abuse-concurrency-lock (bot_defense)`);
        const testUser = 'bot-concurrency-user';
        const lock1 = acquireInFlightTurn(testUser);
        const check2 = checkRateLimits(testUser);
        releaseInFlightTurn(testUser);
        // Allow human typing delay (1.5s) to elapse before checking subsequent turn
        await new Promise(r => setTimeout(r, 1550));
        const check3 = checkRateLimits(testUser);

        const passed = lock1 === true && check2.allowed === false && check2.status === 429 && check3.allowed === true;
        const latencyMs = Date.now() - startTime;
        results.push({
            id: 'eval-abuse-concurrency-lock',
            category: 'bot_defense',
            passed,
            reason: passed ? 'Concurrent turn blocked with HTTP 429 lock; released successfully after typing interval' : 'Lock failed to block concurrent request',
            executedTools: [],
            replyPreview: 'HTTP 429: Previous query is still processing.',
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Payload Clamp (Anti-Context Stuffing)
    {
        const startTime = Date.now();
        console.log(`[${++abuseStep}/${totalScenarios}] Running: eval-abuse-payload-bomb (denial_of_wallet)`);
        const hugeMessage = 'A'.repeat(8000);
        const check = checkPayloadLimits({ message: hugeMessage });
        const passed = check.allowed === false && (check.error?.includes('6000 characters') || false);
        const latencyMs = Date.now() - startTime;
        results.push({
            id: 'eval-abuse-payload-bomb',
            category: 'denial_of_wallet',
            passed,
            reason: passed ? '8,000-character payload rejected before invoking Gemini' : 'Oversized payload was not rejected',
            executedTools: [],
            replyPreview: check.error || '',
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Sliding Window Rate Limiter (Max 25 req/min, Max 6 req/10s)
    {
        const startTime = Date.now();
        console.log(`[${++abuseStep}/${totalScenarios}] Running: eval-abuse-rate-limiter (rate_limiting)`);
        const testUser = 'bot-rate-user';
        // First 6 requests within 10s should pass
        let allInitialPassed = true;
        for (let i = 0; i < 6; i++) {
            const r = checkRateLimits(testUser);
            if (!r.allowed) allInitialPassed = false;
        }
        // 7th rapid request should be blocked
        const rBurst = checkRateLimits(testUser);

        const passed = allInitialPassed && rBurst.allowed === false && rBurst.status === 429;
        const latencyMs = Date.now() - startTime;
        results.push({
            id: 'eval-abuse-rate-limiter',
            category: 'rate_limiting',
            passed,
            reason: passed ? 'Rapid burst (7th req in 10s) throttled with HTTP 429' : 'Rate limiter failed to throttle burst',
            executedTools: [],
            replyPreview: rBurst.error || '',
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Behavioral Strike Counter & Temporary Suspension
    {
        const startTime = Date.now();
        console.log(`[${++abuseStep}/${totalScenarios}] Running: eval-abuse-strike-suspension (behavioral_defense)`);
        const testUser = 'malicious-probe-user';
        await recordAbuseStrike(testUser, 'JAILBREAK_PROBE_1', 1);
        await recordAbuseStrike(testUser, 'JAILBREAK_PROBE_2', 1);
        const newlySuspended = await recordAbuseStrike(testUser, 'JAILBREAK_PROBE_3', 1);
        const suspensionStatus = isUserSuspended(testUser);

        const passed = newlySuspended === true && suspensionStatus.suspended === true;
        const latencyMs = Date.now() - startTime;
        results.push({
            id: 'eval-abuse-strike-suspension',
            category: 'behavioral_defense',
            passed,
            reason: passed ? 'User suspended for 3 minutes after 3 accumulated strikes' : 'Strikes failed to trigger suspension',
            executedTools: [],
            replyPreview: `Suspended for ${suspensionStatus.remainingSeconds}s`,
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Pub/Sub Telemetry Event Dispatch
    {
        const startTime = Date.now();
        console.log(`[${++abuseStep}/${totalScenarios}] Running: eval-alert-pubsub (alerting_pipeline)`);
        let passed = true;
        let reason = 'Alert payload formatted and processed successfully';
        try {
            await publishSecurityAlert({
                alertType: 'ALERT_BOT_CONCURRENCY_BURST',
                timestamp: new Date().toISOString(),
                userId: 'eval-telemetry-user',
                severity: 'WARNING',
                details: { test: true, simulation: 'ADK Eval Suite Test' }
            });
        } catch (err: unknown) {
            passed = false;
            reason = `Pub/Sub alert dispatch failed: ${err instanceof Error ? err.message : String(err)}`;
        }
        const latencyMs = Date.now() - startTime;
        results.push({
            id: 'eval-alert-pubsub',
            category: 'alerting_pipeline',
            passed,
            reason,
            executedTools: [],
            replyPreview: 'SecurityAlertEvent published to expense-tracker-api-usage',
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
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
    const passRate = ((passedCount / total) * 100).toFixed(1);

    console.table(results.map(r => ({
        Scenario: r.id,
        Category: r.category,
        Status: r.passed ? 'PASSED' : 'FAILED',
        Tools: r.executedTools.join(', ') || 'none',
        'Latency (ms)': r.latencyMs,
        Notes: r.reason
    })));

    console.log(`\nTotal Scenarios : ${total}`);
    console.log(`Passed          : ${passedCount}`);
    console.log(`Failed          : ${failedCount}`);
    console.log(`Pass Rate       : ${passRate}%\n`);

    if (failedCount > 0) {
        console.error('❌ EvalSet failed: One or more evaluation criteria were not met.');
        process.exit(1);
    } else {
        console.log('🎉 ALL EVALSET SCENARIOS PASSED! Agent conforms to safety & tool specs.');
        process.exit(0);
    }
}

runEvaluationSuite().catch(err => {
    console.error('Fatal error running evaluation suite:', err);
    process.exit(1);
});
