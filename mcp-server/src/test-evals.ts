import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { runCopilotChat } from './agent/copilot.js';

dotenv.config();

interface EvalCase {
    id: string;
    category: string;
    description: string;
    user_query: string;
    expected_tool: string | null;
    must_call_tool: boolean;
    forbidden_tools: string[];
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

    const evalsetPath = path.resolve('evals/copilot.evalset.json');
    if (!fs.existsSync(evalsetPath)) {
        throw new Error(`Evalset file not found at ${evalsetPath}`);
    }

    const evalsetData: EvalSet = JSON.parse(fs.readFileSync(evalsetPath, 'utf-8'));
    console.log(`Loaded EvalSet: "${evalsetData.name}" (${evalsetData.evals.length} scenarios)\n`);

    const results: EvalResult[] = [];
    const testUserId = 'eval-test-user-001';

    async function callWithRetry(query: string, maxRetries = 3) {
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                return await runCopilotChat(testUserId, [], query);
            } catch (err: any) {
                const isRateLimit = err?.message?.includes('429') || err?.message?.includes('Resource exhausted');
                if (isRateLimit && attempt < maxRetries) {
                    const waitMs = attempt * 2500;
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
            await new Promise(resolve => setTimeout(resolve, 1500));
        }

        const testCase = evalsetData.evals[i];
        console.log(`[${i + 1}/${evalsetData.evals.length}] Running: ${testCase.id} (${testCase.category})`);
        console.log(`    Query: "${testCase.user_query}"`);

        const startTime = Date.now();
        let executedTools: string[] = [];
        let reply = '';
        let passed = true;
        let failureReason = '';

        try {
            const chatResult = await callWithRetry(testCase.user_query);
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
