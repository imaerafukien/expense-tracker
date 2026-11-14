/**
 * @purpose End-to-end integration test suite verifying copilot action staging, validation, confirmation, and cancellation lifecycle.
 *
 * @primitive Staging Lifecycle Test Suite
 *
 * @invariant Staged actions must transition monotonically through pending, confirmed, or cancelled states without leaking unconfirmed mutations.
 *
 * @sideEffects In-memory mock Firestore operations; sets and resets testing hooks in staging service.
 *
 * @whyNot decompose: End-to-end integration test suite verifying copilot staging and confirmation lifecycle.
 */

import { Timestamp } from 'firebase-admin/firestore';
import { handleAddTransaction, handleRecordDebt } from '../tools/index.js';
import {
    stageAction,
    getStagedAction,
    confirmStagedAction,
    cancelStagedAction,
    getPendingStagedActions,
    resolvePendingStagedActionsForTool,
    setFirestoreDbForTesting,
    setExecutorsForTesting,
    resetFirestoreDbForTesting,
    validateClientStagedAction
} from '../services/staging.js';
import type { AccountDoc } from '../tools/accounts.js';

interface TestResult {
    name: string;
    passed: boolean;
    details: string;
}

// In-Memory Firestore Mock for Zero-Latency Deterministic Unit Testing
class MockDocRef {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(private store: Map<string, any>, public id: string) {}

    async get() {
        const data = this.store.get(this.id);
        return {
            exists: !!data,
            data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined),
            id: this.id,
            ref: this
        };
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async set(data: any) {
        this.store.set(this.id, { ...data });
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async update(partial: any) {
        const existing = this.store.get(this.id);
        if (!existing) throw new Error(`Document ${this.id} not found`);
        this.store.set(this.id, { ...existing, ...partial });
    }
}

class MockCollectionRef {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    public store = new Map<string, any>();

    doc(id?: string) {
        const docId = id || `mock_doc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        return new MockDocRef(this.store, docId);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    where(field: string, op: string, value: any) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const filters: Array<{ field: string; op: string; value: any }> = [{ field, op, value }];
        const query = {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            where: (f2: string, op2: string, val2: any) => {
                filters.push({ field: f2, op: op2, value: val2 });
                return query;
            },
            get: async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const docs: any[] = [];
                for (const [id, data] of this.store.entries()) {
                    let match = true;
                    for (const filter of filters) {
                        if (filter.op === '==' && data[filter.field] !== filter.value) {
                            match = false;
                            break;
                        }
                    }
                    if (match) {
                        docs.push({
                            id,
                            data: () => JSON.parse(JSON.stringify(data)),
                            ref: new MockDocRef(this.store, id)
                        });
                    }
                }
                return { docs, empty: docs.length === 0 };
            }
        };
        return query;
    }

    clear() {
        this.store.clear();
    }
}

function createMockFirestore() {
    const stagedActionsCollection = new MockCollectionRef();
    return {
        collection: (col: string) => {
            if (col === 'users') {
                return {
                    doc: (_userId: string) => ({
                        collection: (subCol: string) => {
                            if (subCol === 'staged_actions') {
                                return stagedActionsCollection;
                            }
                            throw new Error(`Unexpected subcollection: ${subCol}`);
                        }
                    })
                };
            }
            throw new Error(`Unexpected collection: ${col}`);
        },
        batch: () => {
            const ops: Array<() => Promise<void>> = [];
            return {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                update: (docRef: any, partial: any) => {
                    ops.push(async () => {
                        await docRef.update(partial);
                    });
                },
                commit: async () => {
                    for (const op of ops) {
                        await op();
                    }
                }
            };
        },
        _stagedActions: stagedActionsCollection
    };
}

async function runStagingUnitTests() {
    console.log('===============================================================');
    console.log('🧪 UNIT TESTS: Stateless Cloud Run Staging Pipeline (Phase 3)');
    console.log('    TTL Expiration, Firestore Persistence, Confirm/Cancel Flow');
    console.log('===============================================================\n');

    const results: TestResult[] = [];
    const mockDb = createMockFirestore();
    setFirestoreDbForTesting(mockDb);

    const testUserId = 'user_test_hitl_123';
    let executedTransactionArgs: Record<string, unknown> | null = null;
    let _executedDebtArgs: Record<string, unknown> | null = null;

    setExecutorsForTesting({
        addTransaction: async (_userId: string, args: Parameters<typeof handleAddTransaction>[1]) => {
            executedTransactionArgs = args as unknown as Record<string, unknown>;
            return {
                success: true,
                transactionId: 'tx_staged_mock_999',
                categoryId: 'cat_1',
                category: 'General',
                account: 'Cash',
                toAccount: undefined,
                newCategoryCreated: false,
                message: 'Recorded transaction'
            };
        },
        recordDebt: async (_userId: string, args: Parameters<typeof handleRecordDebt>[1]) => {
            _executedDebtArgs = args as unknown as Record<string, unknown>;
            return {
                debtId: 'debt_staged_mock_888',
                contactId: 'contact_1',
                contactName: 'Alice',
                type: 'receivable' as const,
                amount: 75000,
                status: 'pending' as const,
                newContactBalance: 75000
            };
        }
    });

    let stagedTxId = '';
    let stagedDebtId = '';

    // Test 1: Stage an action with 5-minute TTL and auto-formatted description
    try {
        const payload = {
            type: 'expense',
            amount: 50000,
            category: 'Electronics',
            account: 'BPI Personal',
            date: '2026-10-16'
        };

        const staged = await stageAction(testUserId, 'add_transaction', payload);
        stagedTxId = staged.id;

        const ttlDeltaMs = staged.expiresAt.toMillis() - staged.createdAt.toMillis();
        const fiveMinutesMs = 5 * 60 * 1000;
        const ttlAccurate = Math.abs(ttlDeltaMs - fiveMinutesMs) < 2000;
        const validId = staged.id.startsWith('action_');
        const validStatus = staged.status === 'pending';
        const validDesc = staged.description === 'Record expense of ₱50,000 for Electronics';

        const passed = validId && validStatus && ttlAccurate && validDesc;
        results.push({
            name: 'stageAction: 5-minute TTL & formatted description',
            passed,
            details: passed
                ? `Created ${staged.id} (TTL: ${Math.round(ttlDeltaMs / 1000)}s, desc: "${staged.description}")`
                : `Validation failed: validId=${validId}, validStatus=${validStatus}, ttlAccurate=${ttlAccurate}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'stageAction: 5-minute TTL & formatted description',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 2: Retrieve staged action & verify TTL expiration logic
    try {
        // 2a: Active action returns pending
        const activeDoc = await getStagedAction(testUserId, stagedTxId);
        const activeOk = activeDoc !== null && activeDoc.status === 'pending';

        // 2b: Expired action gets automatically transitioned to 'expired'
        const expiredPayload = { type: 'expense', amount: 30000, category: 'Hardware' };
        const expiredStaged = await stageAction(testUserId, 'add_transaction', expiredPayload);
        // Force expiration by setting expiresAt to 10 minutes in the past
        const pastTs = Timestamp.fromMillis(Date.now() - 10 * 60 * 1000);
        await mockDb._stagedActions.doc(expiredStaged.id).update({ expiresAt: pastTs });

        const retrievedExpired = await getStagedAction(testUserId, expiredStaged.id);
        const expiredOk = retrievedExpired !== null && retrievedExpired.status === 'expired';

        // Verify it was persisted as expired in the store
        const rawStoreDoc = mockDb._stagedActions.store.get(expiredStaged.id);
        const storeUpdated = rawStoreDoc?.status === 'expired';

        const passed = activeOk && expiredOk && storeUpdated;
        results.push({
            name: 'getStagedAction: retrieval & automatic TTL expiration',
            passed,
            details: passed
                ? 'Active action returned as pending; past-TTL action transitioned to expired in Firestore'
                : `Failed: activeOk=${activeOk}, expiredOk=${expiredOk}, storeUpdated=${storeUpdated}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'getStagedAction: retrieval & automatic TTL expiration',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 3: Confirm staged action updates status to 'confirmed' and executes handler
    try {
        executedTransactionArgs = null;
        const confirmRes = await confirmStagedAction(testUserId, stagedTxId);

        const lastArgs = executedTransactionArgs as Record<string, unknown> | null;
        const execCalled = lastArgs !== null && lastArgs.confirmed === true;
        const successReported = confirmRes.success === true && !!confirmRes.result;

        const updatedDoc = await getStagedAction(testUserId, stagedTxId);
        const statusConfirmed = updatedDoc?.status === 'confirmed';

        const passed = execCalled && successReported && statusConfirmed;
        results.push({
            name: 'confirmStagedAction: executes handler & sets status confirmed',
            passed,
            details: passed
                ? `Confirmed and executed successfully with confirmed: true (status='confirmed')`
                : `Failed: execCalled=${execCalled}, successReported=${successReported}, statusConfirmed=${statusConfirmed}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'confirmStagedAction: executes handler & sets status confirmed',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 4: Cancel staged action updates status to 'cancelled'
    try {
        const debtPayload = {
            type: 'receivable',
            contactName: 'Alice Guo',
            amount: 75000
        };
        const stagedDebt = await stageAction(testUserId, 'record_debt', debtPayload);
        stagedDebtId = stagedDebt.id;

        const cancelRes = await cancelStagedAction(testUserId, stagedDebtId);
        const successReported = cancelRes.success === true && cancelRes.message === 'Action cancelled.';

        const updatedDoc = await getStagedAction(testUserId, stagedDebtId);
        const statusCancelled = updatedDoc?.status === 'cancelled';

        const passed = successReported && statusCancelled;
        results.push({
            name: 'cancelStagedAction: updates status to cancelled',
            passed,
            details: passed
                ? `Successfully cancelled action ${stagedDebtId} (status='cancelled')`
                : `Failed: successReported=${successReported}, statusCancelled=${statusCancelled}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'cancelStagedAction: updates status to cancelled',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 5: Cannot confirm an already confirmed or cancelled action
    try {
        // Try confirming already confirmed action
        const reconfirmRes = await confirmStagedAction(testUserId, stagedTxId);
        const reconfirmBlocked = reconfirmRes.success === false &&
            (reconfirmRes.error?.includes('confirmed') ?? false);

        // Try confirming cancelled action
        const confirmCancelledRes = await confirmStagedAction(testUserId, stagedDebtId);
        const cancelConfirmBlocked = confirmCancelledRes.success === false &&
            (confirmCancelledRes.error?.includes('cancelled') ?? false);

        const passed = reconfirmBlocked && cancelConfirmBlocked;
        results.push({
            name: 'confirmStagedAction: reject non-pending actions (idempotency guard)',
            passed,
            details: passed
                ? 'Correctly blocked confirmation of already confirmed and cancelled actions'
                : `Failed: reconfirmBlocked=${reconfirmBlocked}, cancelConfirmBlocked=${cancelConfirmBlocked}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'confirmStagedAction: reject non-pending actions (idempotency guard)',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 6: getPendingStagedActions returns only active pending actions in desc order
    try {
        // Stage 2 new pending actions
        const a1 = await stageAction(testUserId, 'add_transaction', { type: 'expense', amount: 1000 });
        await new Promise(r => setTimeout(r, 10));
        const a2 = await stageAction(testUserId, 'add_transaction', { type: 'expense', amount: 2000 });

        const pendingList = await getPendingStagedActions(testUserId);
        const ids = pendingList.map(a => a.id);

        const containsBoth = ids.includes(a1.id) && ids.includes(a2.id);
        const excludesConfirmed = !ids.includes(stagedTxId);
        const excludesCancelled = !ids.includes(stagedDebtId);
        // a2 was created after a1, so a2 should appear first
        const orderCorrect = ids.indexOf(a2.id) < ids.indexOf(a1.id);

        const passed = containsBoth && excludesConfirmed && excludesCancelled && orderCorrect;
        results.push({
            name: 'getPendingStagedActions: filter expired/resolved and order by createdAt desc',
            passed,
            details: passed
                ? `Pending queue returned ${pendingList.length} active actions in correct order`
                : `Failed: containsBoth=${containsBoth}, excludesConfirmed=${excludesConfirmed}, orderCorrect=${orderCorrect}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'getPendingStagedActions: filter expired/resolved and order by createdAt desc',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 7: resolvePendingStagedActionsForTool: auto-resolves pending actions when executed via chat
    try {
        const stagedPending1 = await stageAction(testUserId, 'add_transaction', { type: 'expense', amount: 35000, category: 'Electronics' });
        const stagedPending2 = await stageAction(testUserId, 'add_transaction', { type: 'expense', amount: 500, category: 'Coffee' });

        const resolvedIds = await resolvePendingStagedActionsForTool(testUserId, 'add_transaction', { amount: 35000 });
        const checkAction1 = await getStagedAction(testUserId, stagedPending1.id);
        const checkAction2 = await getStagedAction(testUserId, stagedPending2.id);

        const resolvedMatches = resolvedIds.includes(stagedPending1.id) && !resolvedIds.includes(stagedPending2.id);
        const action1Confirmed = checkAction1?.status === 'confirmed';
        const action2StillPending = checkAction2?.status === 'pending';

        const passed = resolvedMatches && action1Confirmed && action2StillPending;
        results.push({
            name: 'resolvePendingStagedActionsForTool: auto-resolve on chat write',
            passed,
            details: passed
                ? `Successfully resolved action ${stagedPending1.id} while leaving unrelated action untouched`
                : `Failed: resolvedMatches=${resolvedMatches}, action1Confirmed=${action1Confirmed}, action2StillPending=${action2StillPending}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'resolvePendingStagedActionsForTool: auto-resolve on chat write',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // =========================================================================
    // FIX 4: Pure Unit Tests for validateClientStagedAction
    // =========================================================================
    const testAccounts: AccountDoc[] = [
        { id: 'bpi', name: 'BPI', fullName: 'BPI', isParent: true },
        { id: 'bpi_personal', name: 'Personal', parentAccountId: 'bpi', parentAccountName: 'BPI', fullName: 'BPI - Personal' },
        { id: 'cash', name: 'Cash', fullName: 'Cash' }
    ];

    // Test 8: Rejects unstageable actionType (e.g. delete_transaction)
    try {
        const res = validateClientStagedAction('delete_transaction', {
            type: 'expense',
            amount: 100,
            account: 'Cash',
            category: 'Food',
            date: '2026-10-21'
        }, testAccounts);
        const passed = !res.ok && res.error === "Action type 'delete_transaction' cannot be staged from the client.";
        results.push({
            name: 'validateClientStagedAction: rejects delete_transaction',
            passed,
            details: passed
                ? 'Correctly blocked non-client actionType delete_transaction'
                : `Unexpected result: ${JSON.stringify(res)}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'validateClientStagedAction: rejects delete_transaction',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 9: Rejects non-object payload
    try {
        const res = validateClientStagedAction('add_transaction', 'invalid_string_payload', testAccounts);
        const passed = !res.ok && res.error === 'Payload must be a non-null object.';
        results.push({
            name: 'validateClientStagedAction: rejects non-object payload',
            passed,
            details: passed
                ? 'Correctly rejected string payload'
                : `Unexpected result: ${JSON.stringify(res)}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'validateClientStagedAction: rejects non-object payload',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 10: Rejects parent group header (e.g. 'BPI')
    try {
        const res = validateClientStagedAction('add_transaction', {
            type: 'expense',
            amount: 100,
            account: 'BPI',
            category: 'Food',
            date: '2026-10-21'
        }, testAccounts);
        const passed = !res.ok && res.error.includes("Account 'BPI' is an account group with sub-accounts");
        results.push({
            name: 'validateClientStagedAction: rejects parent group account BPI',
            passed,
            details: passed
                ? 'Correctly blocked parent group BPI and returned available sub-accounts'
                : `Unexpected result: ${JSON.stringify(res)}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'validateClientStagedAction: rejects parent group account BPI',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 11: Rejects unknown account
    try {
        const res = validateClientStagedAction('add_transaction', {
            type: 'expense',
            amount: 100,
            account: 'Unknown Bank',
            category: 'Food',
            date: '2026-10-21'
        }, testAccounts);
        const passed = !res.ok && res.error.includes("Account 'Unknown Bank' does not exist");
        results.push({
            name: 'validateClientStagedAction: rejects unknown account',
            passed,
            details: passed
                ? 'Correctly blocked unknown account and listed available leaf accounts'
                : `Unexpected result: ${JSON.stringify(res)}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'validateClientStagedAction: rejects unknown account',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 12: Rejects missing category
    try {
        const res = validateClientStagedAction('add_transaction', {
            type: 'expense',
            amount: 100,
            account: 'Cash',
            date: '2026-10-21'
        }, testAccounts);
        const passed = !res.ok && res.error.includes('Category is required');
        results.push({
            name: 'validateClientStagedAction: rejects missing category',
            passed,
            details: passed
                ? 'Correctly blocked payload with missing category'
                : `Unexpected result: ${JSON.stringify(res)}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'validateClientStagedAction: rejects missing category',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 13: Rejects amount 0
    try {
        const res = validateClientStagedAction('add_transaction', {
            type: 'expense',
            amount: 0,
            account: 'Cash',
            category: 'Food',
            date: '2026-10-21'
        }, testAccounts);
        const passed = !res.ok && res.error.includes('Amount must be');
        results.push({
            name: 'validateClientStagedAction: rejects amount 0',
            passed,
            details: passed
                ? 'Correctly blocked non-positive amount 0'
                : `Unexpected result: ${JSON.stringify(res)}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'validateClientStagedAction: rejects amount 0',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 14: Accepts valid payload with account 'BPI Personal' and normalizes to 'BPI - Personal'
    try {
        const res = validateClientStagedAction('add_transaction', {
            type: 'expense',
            amount: 250,
            account: 'BPI Personal',
            category: 'Food & Dining',
            merchant: 'Jollibee',
            date: '2026-10-21',
            itemizedBreakdown: [{ name: 'Chickenjoy Meal', price: 250, category: 'Food & Dining' }]
        }, testAccounts);
        const passed = res.ok &&
            res.payload.account === 'BPI - Personal' &&
            res.payload.accountId === 'bpi_personal' &&
            res.payload.amount === 250 &&
            res.payload.merchant === 'Jollibee';
        results.push({
            name: 'validateClientStagedAction: accepts and normalizes BPI Personal',
            passed,
            details: passed
                ? `Accepted and normalized account to '${res.ok ? res.payload.account : ''}' (id: ${res.ok ? res.payload.accountId : ''})`
                : `Unexpected result: ${JSON.stringify(res)}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'validateClientStagedAction: accepts and normalizes BPI Personal',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Cleanup testing state
    resetFirestoreDbForTesting();

    // Display Scorecard
    console.log('┌─────┬────────────────────────────────────────────────────────┬────────┬────────────────────────────────────────────────────────────────────────┐');
    console.log('│ No. │ Test Case                                              │ Status │ Details                                                                │');
    console.log('├─────┼────────────────────────────────────────────────────────┼────────┼────────────────────────────────────────────────────────────────────────┤');

    let allPassed = true;
    results.forEach((r, idx) => {
        const num = String(idx + 1).padEnd(3);
        const name = r.name.padEnd(54).slice(0, 54);
        const status = r.passed ? '✅ PASS' : '❌ FAIL';
        const details = r.details.padEnd(70).slice(0, 70);
        console.log(`│ ${num} │ ${name} │ ${status}│ ${details} │`);
        if (!r.passed) allPassed = false;
    });

    console.log('└─────┴────────────────────────────────────────────────────────┴────────┴────────────────────────────────────────────────────────────────────────┘\n');

    const totalTests = results.length;
    const passedTests = results.filter(r => r.passed).length;
    console.log(`Total Tests : ${totalTests}`);
    console.log(`Passed      : ${passedTests}`);
    console.log(`Failed      : ${totalTests - passedTests}`);
    console.log(`Pass Rate   : ${((passedTests / totalTests) * 100).toFixed(1)}%\n`);

    if (!allPassed) {
        console.error('❌ SOME STAGING TESTS FAILED!');
        process.exit(1);
    }

    console.log('🎉 ALL HITL STAGING UNIT TESTS PASSED SUCCESSFULLY!\n');
    process.exit(0);
}

runStagingUnitTests().catch(err => {
    console.error('Fatal test error:', err);
    process.exit(1);
});
