/**
 * @purpose Unit test suite for anti-abuse middleware verifying concurrency locks, rate limits, payload guards, and strike suspensions.
 *
 * @primitive Anti-Abuse Test Suite
 *
 * @sideEffects Resets in-memory rate limiting and suspension states during test execution.
 */

import { EventEmitter } from 'node:events';
import type { Response, NextFunction } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.js';
import {
    acquireInFlightTurn,
    releaseInFlightTurn,
    checkRateLimits,
    checkPayloadLimits,
    recordAbuseStrike,
    isUserSuspended,
    antiAbuseMiddleware,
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
    const totalScenarios = 11;
    let step = 0;

    // Test 1: In-Flight Turn Lock (Anti-Concurrency Flooding)
    {
        const startTime = Date.now();
        console.log(`[${++step}/${totalScenarios}] Running: eval-abuse-concurrency-lock (bot_defense)`);
        const testUser = 'bot-concurrency-user';
        const lock1 = acquireInFlightTurn(testUser);
        const check2 = checkRateLimits(testUser);
        releaseInFlightTurn(testUser);
        // Allow 500ms inter-turn cooldown to elapse before checking subsequent turn
        await new Promise(r => setTimeout(r, 550));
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

    // Test 6: Bucket Isolation (voice_transcription -> <50ms agent_chat allowed)
    {
        const startTime = Date.now();
        console.log(`[${++step}/${totalScenarios}] Running: eval-abuse-bucket-voice-to-chat (bucket_isolation)`);
        const testUser = 'bucket-voice-user';
        const lockVoice = acquireInFlightTurn(testUser, 'voice_transcription');
        releaseInFlightTurn(testUser, 'voice_transcription');
        await new Promise(r => setTimeout(r, 20));
        const checkChat = checkRateLimits(testUser, undefined, 'agent_chat');
        const passed = lockVoice === true && checkChat.allowed === true;
        const latencyMs = Date.now() - startTime;
        results.push({
            id: 'eval-abuse-bucket-voice-to-chat',
            category: 'bucket_isolation',
            passed,
            reason: passed
                ? 'agent_chat allowed immediately (<50ms) after voice_transcription completion'
                : `Expected agent_chat allowed, got status=${checkChat.status} error=${checkChat.error}`,
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Test 7: Bucket Isolation (receipt_scan -> <50ms action_staging allowed)
    {
        const startTime = Date.now();
        console.log(`[${++step}/${totalScenarios}] Running: eval-abuse-bucket-receipt-to-staging (bucket_isolation)`);
        const testUser = 'bucket-receipt-user';
        const lockScan = acquireInFlightTurn(testUser, 'receipt_scan');
        releaseInFlightTurn(testUser, 'receipt_scan');
        await new Promise(r => setTimeout(r, 20));
        const checkStage = checkRateLimits(testUser, undefined, 'action_staging');
        const passed = lockScan === true && checkStage.allowed === true;
        const latencyMs = Date.now() - startTime;
        results.push({
            id: 'eval-abuse-bucket-receipt-to-staging',
            category: 'bucket_isolation',
            passed,
            reason: passed
                ? 'action_staging allowed immediately (<50ms) after receipt_scan completion'
                : `Expected action_staging allowed, got status=${checkStage.status} error=${checkStage.error}`,
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Test 8: Same-Bucket Concurrency & <500ms Cooldown Returns 429
    {
        const startTime = Date.now();
        console.log(`[${++step}/${totalScenarios}] Running: eval-abuse-same-bucket-cooldown (bot_defense)`);
        const testUser = 'same-bucket-user';
        const lock1 = acquireInFlightTurn(testUser, 'agent_chat');
        const concurrentCheck = checkRateLimits(testUser, undefined, 'agent_chat');
        releaseInFlightTurn(testUser, 'agent_chat');
        await new Promise(r => setTimeout(r, 20));
        const cooldownCheck = checkRateLimits(testUser, undefined, 'agent_chat');
        const passed =
            lock1 === true &&
            concurrentCheck.allowed === false &&
            concurrentCheck.status === 429 &&
            cooldownCheck.allowed === false &&
            cooldownCheck.status === 429;
        const latencyMs = Date.now() - startTime;
        results.push({
            id: 'eval-abuse-same-bucket-cooldown',
            category: 'bot_defense',
            passed,
            reason: passed
                ? 'Same-bucket concurrent and <500ms cooldown requests both rejected with HTTP 429'
                : 'Same-bucket concurrency or <500ms cooldown failed to reject with 429',
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Test 9: Cross-Bucket User-Global 6/10s Quota (7th req across buckets returns 429)
    {
        const startTime = Date.now();
        console.log(`[${++step}/${totalScenarios}] Running: eval-abuse-cross-bucket-global-quota (rate_limiting)`);
        const testUser = 'cross-bucket-quota-user';
        const buckets = ['voice_transcription', 'agent_chat', 'receipt_scan', 'action_staging', 'mcp', 'voice_transcription'] as const;
        const checks = buckets.map(b => checkRateLimits(testUser, undefined, b));
        const allSixAllowed = checks.every(c => c.allowed === true);
        const seventh = checkRateLimits(testUser, undefined, 'agent_chat');
        const passed = allSixAllowed && seventh.allowed === false && seventh.status === 429;
        const latencyMs = Date.now() - startTime;
        results.push({
            id: 'eval-abuse-cross-bucket-global-quota',
            category: 'rate_limiting',
            passed,
            reason: passed
                ? '6 cross-bucket requests allowed, 7th request within 10s rejected with HTTP 429'
                : 'Cross-bucket 6/10s global quota did not enforce HTTP 429 on 7th request',
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Test 10: 3-Strike Suspension Blocks All Buckets with 403
    {
        const startTime = Date.now();
        console.log(`[${++step}/${totalScenarios}] Running: eval-abuse-suspension-all-buckets (behavioral_defense)`);
        const testUser = 'suspended-multi-bucket-user';
        await recordAbuseStrike(testUser, 'STRIKE_1', 1);
        await recordAbuseStrike(testUser, 'STRIKE_2', 1);
        await recordAbuseStrike(testUser, 'STRIKE_3', 1);
        const allBuckets = ['voice_transcription', 'receipt_scan', 'agent_chat', 'action_staging', 'mcp'] as const;
        const checks = allBuckets.map(b => checkRateLimits(testUser, undefined, b));
        const passed = checks.every(c => c.allowed === false && c.status === 403);
        const latencyMs = Date.now() - startTime;
        results.push({
            id: 'eval-abuse-suspension-all-buckets',
            category: 'behavioral_defense',
            passed,
            reason: passed
                ? '3-strike suspension blocked all 5 buckets with HTTP 403'
                : 'Suspension failed to block one or more buckets with HTTP 403',
            latencyMs
        });
        console.log(`    Result: ${passed ? '✅ PASS' : '❌ FAIL'} (${latencyMs}ms)\n`);
    }

    // Test 11: antiAbuseMiddleware(bucket) Express Wrapper & Double-Release Guard
    {
        const startTime = Date.now();
        console.log(`[${++step}/${totalScenarios}] Running: eval-abuse-middleware-factory (middleware_lifecycle)`);
        const testUser = 'middleware-factory-user';
        const mw = antiAbuseMiddleware('voice_transcription');

        const makeMockRes = () => {
            const emitter = new EventEmitter() as EventEmitter & {
                statusCode?: number;
                jsonBody?: unknown;
                status: (code: number) => { json: (body: unknown) => void };
            };
            emitter.status = (code: number) => {
                emitter.statusCode = code;
                return {
                    json: (body: unknown) => {
                        emitter.jsonBody = body;
                    }
                };
            };
            return emitter;
        };

        const req1 = {
            userId: testUser,
            body: { audioBase64: 'ZmFrZQ==' },
            headers: {},
            socket: { remoteAddress: '127.0.0.1' }
        } as unknown as AuthenticatedRequest;
        const res1 = makeMockRes();
        let next1Count = 0;
        await mw(req1, res1 as unknown as Response, (() => {
            next1Count += 1;
        }) as NextFunction);

        // Concurrent voice_transcription returns 429 via middleware; agent_chat stays allowed
        const res2 = makeMockRes();
        let next2Count = 0;
        await mw(req1, res2 as unknown as Response, (() => {
            next2Count += 1;
        }) as NextFunction);
        const chatDuringVoice = checkRateLimits(testUser, undefined, 'agent_chat');

        // Emit both 'finish' and 'close' to exercise double-release guard (should still set cooldown once, not crash, and remain released)
        res1.emit('finish');
        res1.emit('close');
        await new Promise(r => setTimeout(r, 550));
        const voiceAfterCooldown = checkRateLimits(testUser, undefined, 'voice_transcription');

        const passed =
            next1Count === 1 &&
            next2Count === 0 &&
            res2.statusCode === 429 &&
            chatDuringVoice.allowed === true &&
            voiceAfterCooldown.allowed === true;
        const latencyMs = Date.now() - startTime;
        results.push({
            id: 'eval-abuse-middleware-factory',
            category: 'middleware_lifecycle',
            passed,
            reason: passed
                ? 'antiAbuseMiddleware(bucket) isolated buckets, rejected concurrent 429, and guarded finish+close double-release'
                : 'antiAbuseMiddleware(bucket) failed isolation, 429 handling, or double-release cleanup',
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
