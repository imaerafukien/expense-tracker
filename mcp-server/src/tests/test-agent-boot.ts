/**
 * @purpose Unit tests for single-flight ExpenseTrackerAgentApp initialization and failure recovery.
 *
 * @primitive Agent Boot Concurrency Test Suite
 *
 * @sideEffects Temporarily swaps the agent app factory via test seams and restores it on completion.
 */

import assert from 'node:assert/strict';
import {
    getExpenseAgentApp,
    resetExpenseAgentAppForTesting,
    setAgentAppFactoryForTesting,
    type ExpenseTrackerAgentApp
} from '../agent/app.js';

/**
 * @purpose Verifies concurrent getExpenseAgentApp() calls coalesce into a single initialize()
 *          and rejected initialization clears globalInitPromise for clean retry.
 */
async function runAgentBootTests(): Promise<void> {
    console.log('===============================================================');
    console.log('🧪 UNIT TESTS: Single-Flight Agent Boot & Retry Recovery');
    console.log('===============================================================\n');

    try {
        // 1. Concurrent boot runs initialize() exactly once
        resetExpenseAgentAppForTesting();
        let initCalls = 0;
        const fakeApp = {
            initialize: async () => {
                initCalls += 1;
                await new Promise(resolve => setTimeout(resolve, 30));
            }
        } as unknown as ExpenseTrackerAgentApp;

        setAgentAppFactoryForTesting(() => fakeApp);

        const [a, b, c] = await Promise.all([
            getExpenseAgentApp(),
            getExpenseAgentApp(),
            getExpenseAgentApp()
        ]);
        const d = await getExpenseAgentApp();

        assert.equal(initCalls, 1, `Expected initialize() to run once, ran ${initCalls} times`);
        assert.strictEqual(a, fakeApp);
        assert.strictEqual(b, fakeApp);
        assert.strictEqual(c, fakeApp);
        assert.strictEqual(d, fakeApp);
        console.log('✅ 1. Concurrent Promise.all([getExpenseAgentApp() x3]) initialized once');

        // 2. Rejected init clears globalInitPromise and next call retries cleanly
        resetExpenseAgentAppForTesting();
        let attemptCount = 0;
        const recoveredApp = {
            initialize: async () => {
                attemptCount += 1;
            }
        } as unknown as ExpenseTrackerAgentApp;

        setAgentAppFactoryForTesting(() => {
            if (attemptCount === 0) {
                return {
                    initialize: async () => {
                        attemptCount += 1;
                        await new Promise(resolve => setTimeout(resolve, 10));
                        throw new Error('Transient boot failure');
                    }
                } as unknown as ExpenseTrackerAgentApp;
            }
            return recoveredApp;
        });

        await assert.rejects(() => getExpenseAgentApp(), /Transient boot failure/);
        const retried = await getExpenseAgentApp();
        assert.strictEqual(retried, recoveredApp);
        assert.equal(attemptCount, 2, `Expected 2 initialize attempts after retry, got ${attemptCount}`);
        console.log('✅ 2. Rejected init cleared globalInitPromise and subsequent call retried cleanly');

        console.log('\n🎉 ALL AGENT BOOT TESTS PASSED!');
    } finally {
        resetExpenseAgentAppForTesting();
        setAgentAppFactoryForTesting(null);
    }
}

runAgentBootTests().catch(err => {
    console.error('❌ Agent boot test failed:', err);
    process.exit(1);
});
