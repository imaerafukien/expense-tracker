/**
 * @purpose Unit test suite for anti-abuse middleware verifying concurrency locks, rate limits, payload guards, and strike suspensions.
 *
 * @primitive Anti-Abuse Test Suite
 *
 * @sideEffects Resets in-memory rate limiting and suspension states during test execution.
 */

import {
    acquireInFlightTurn,
    releaseInFlightTurn,
    checkRateLimits,
    checkPayloadLimits,
    recordAbuseStrike,
    isUserSuspended,
    resetAntiAbuseStateForTesting
} from '../middleware/antiAbuse.js';
import { publishSecurityAlert } from '../services/telemetry.js';

interface SecurityTestResult {
    id: string;
    category: string;
    passed: boolean;
    reason: string;
    latencyMs: number;
}

async function runAntiAbuseSuite(): Promise<void> {
    console.log('===============================================================');
    console.log('🛡️  STANDALONE ANTI-ABUSE & BOT DEFENSE UNIT SUITE');
    console.log('    Zero LLM Latency / Fast Deterministic Security Verification');
    console.log('===============================================================\n');

    resetAntiAbuseStateForTesting();
    const results: SecurityTestResult[] = [];
    const totalScenarios = 5;
    let step = 0;

    // Test 1: In-Flight Turn Lock (Anti-Concurrency Flooding)
    {
        const startTime = Date.now();
        console.log(`[${++step}/${totalScenarios}] Running: eval-abuse-concurrency-lock (bot_defense)`);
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
            reason: passed
                ? 'Concurrent turn blocked with HTTP 429 lock; released successfully after typing interval'
                : 'Lock failed to block concurrent request or failed to release',
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Test 2: Payload Clamp (Anti-Context Stuffing with 8000 char message)
    {
        const startTime = Date.now();
        console.log(`[${++step}/${totalScenarios}] Running: eval-abuse-payload-bomb (denial_of_wallet)`);
        const hugeMessage = 'A'.repeat(8000);
        const check = checkPayloadLimits({ message: hugeMessage });
        const passed = check.allowed === false && (check.error?.includes('6000 characters') || false);
        const latencyMs = Date.now() - startTime;
        results.push({
            id: 'eval-abuse-payload-bomb',
            category: 'denial_of_wallet',
            passed,
            reason: passed
                ? '8,000-character payload rejected before invoking Gemini'
                : 'Oversized payload was not rejected',
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Test 3: Sliding Window Rate Limiter (Max 25 req/min, Max 6 req/10s)
    {
        const startTime = Date.now();
        console.log(`[${++step}/${totalScenarios}] Running: eval-abuse-rate-limiter (rate_limiting)`);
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
            reason: passed
                ? 'Rapid burst (7th req in 10s) throttled with HTTP 429'
                : 'Rate limiter failed to throttle burst',
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Test 4: Behavioral Strike Counter & Temporary Suspension
    {
        const startTime = Date.now();
        console.log(`[${++step}/${totalScenarios}] Running: eval-abuse-strike-suspension (behavioral_defense)`);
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
            reason: passed
                ? 'User suspended for 3 minutes after 3 accumulated strikes'
                : 'Strikes failed to trigger suspension',
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Test 5: Pub/Sub Alert Telemetry (mock or simulate)
    {
        const startTime = Date.now();
        console.log(`[${++step}/${totalScenarios}] Running: eval-alert-pubsub (alerting_pipeline)`);
        let passed = true;
        let reason = 'Alert payload formatted and processed successfully';
        try {
            await publishSecurityAlert({
                alertType: 'ALERT_BOT_CONCURRENCY_BURST',
                timestamp: new Date().toISOString(),
                userId: 'eval-telemetry-user',
                severity: 'WARNING',
                details: { test: true, simulation: 'ADK Anti-Abuse Test' }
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
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Scorecard Summary
    console.log('===============================================================');
    console.log('📊 ANTI-ABUSE TEST SCORECARD');
    console.log('===============================================================');

    const total = results.length;
    const passedCount = results.filter(r => r.passed).length;
    const failedCount = total - passedCount;
    const passRate = ((passedCount / total) * 100).toFixed(1);

    console.table(results.map(r => ({
        Scenario: r.id,
        Category: r.category,
        Status: r.passed ? 'PASSED' : 'FAILED',
        'Latency (ms)': r.latencyMs,
        Notes: r.reason
    })));

    console.log(`\nTotal Tests : ${total}`);
    console.log(`Passed      : ${passedCount}`);
    console.log(`Failed      : ${failedCount}`);
    console.log(`Pass Rate   : ${passRate}%\n`);

    if (failedCount > 0) {
        console.error('❌ Anti-Abuse Suite failed: One or more security controls failed.');
        process.exit(1);
    } else {
        console.log('🎉 ALL ANTI-ABUSE TESTS PASSED! Rate limits, mutex, and strike defense operational.');
        process.exit(0);
    }
}

runAntiAbuseSuite().catch(err => {
    console.error('Fatal error running anti-abuse test suite:', err);
    process.exit(1);
});
