/**
 * @purpose End-to-end integration test suite verifying transaction, split, and balance lifecycle invariants.
 *
 * @primitive Transaction Lifecycle Test Suite
 *
 * @invariant Account balances, debt remaining balances, and category aggregations must remain consistent across create, update, delete, and split operations.
 *
 * @sideEffects In-memory mock Firestore operations; sets and resets testing hooks across transactions, staging, and index tools.
 *
 * @whyNot decompose: End-to-end integration test suite verifying transaction, split, and balance lifecycle invariants.
 */

import { Timestamp } from 'firebase-admin/firestore';
import {
    GetTransactionsSchema,
    UpdateTransactionSchema,
    DeleteTransactionSchema,
    RecordDebtPaymentSchema,
    calculateAccountBalanceDelta,
    handleGetTransactions,
    handleUpdateTransaction,
    handleDeleteTransaction,
    handleRecordDebtPayment,
    setFirestoreDbForTesting as setTxDbForTesting,
    resetFirestoreDbForTesting as resetTxDbForTesting
} from '../tools/transactions.js';
import {
    stageAction,
    getStagedAction,
    confirmStagedAction,
    cancelStagedAction,
    formatDefaultDescription,
    resolvePendingStagedActionsForTool,
    setFirestoreDbForTesting as setStagingDbForTesting,
    setExecutorsForTesting,
    resetFirestoreDbForTesting as resetStagingDbForTesting
} from '../services/staging.js';
import { roundCentavos } from '../tools/contacts.js';
import {
    handleAddTransaction,
    setIndexFirestoreDbForTesting,
    resetIndexFirestoreDbForTesting
} from '../tools/index.js';
import {
    enrichAccountsWithHierarchy,
    getDefaultLeafAccount,
    resolveAccountFromList,
    type AccountDoc
} from '../tools/accounts.js';

interface TestResult {
    name: string;
    passed: boolean;
    details: string;
}

// -----------------------------------------------------------------------------
// In-Memory Firestore Mock for Transactions & Staging Testing
// -----------------------------------------------------------------------------
class MockDocRef {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(public store: Map<string, any>, public id: string) {}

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
        this.store.set(this.id, JSON.parse(JSON.stringify(data)));
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async update(partial: any) {
        const existing = this.store.get(this.id);
        if (!existing) throw new Error(`Document ${this.id} not found`);
        const updated = { ...existing };
        for (const [key, val] of Object.entries(partial)) {
            if (val && typeof val === 'object' && 'operand' in (val as Record<string, unknown>)) {
                const operand = Number((val as { operand: number }).operand);
                updated[key] = roundCentavos((Number(updated[key] || 0)) + operand);
            } else {
                updated[key] = val;
            }
        }
        this.store.set(this.id, updated);
    }

    async delete() {
        this.store.delete(this.id);
    }
}

class MockCollectionRef {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    public store = new Map<string, any>();

    doc(id?: string) {
        const docId = id || `mock_doc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        return new MockDocRef(this.store, docId);
    }

    async get() {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const docs: any[] = [];
        for (const [id, data] of this.store.entries()) {
            docs.push({
                id,
                data: () => JSON.parse(JSON.stringify(data)),
                ref: new MockDocRef(this.store, id)
            });
        }
        return { docs, empty: docs.length === 0 };
    }

    orderBy(_field?: string, _dir?: string) {
        return {
            orderBy: (f?: string, d?: string) => this.orderBy(f, d),
            limit: (n?: number) => ({
                get: async () => {
                    const snap = await this.get();
                    return { ...snap, docs: typeof n === 'number' ? snap.docs.slice(0, n) : snap.docs };
                }
            }),
            get: () => this.get()
        };
    }

    limit(n?: number) {
        return {
            get: async () => {
                const snap = await this.get();
                return { ...snap, docs: typeof n === 'number' ? snap.docs.slice(0, n) : snap.docs };
            }
        };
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
}

function createMockLifecycleFirestore() {
    const collections = new Map<string, MockCollectionRef>();

    const getCollection = (path: string): MockCollectionRef => {
        if (!collections.has(path)) {
            collections.set(path, new MockCollectionRef());
        }
        return collections.get(path)!;
    };

    const mockDb = {
        collection: (col: string) => {
            if (col === 'users') {
                return {
                    doc: (userId: string) => ({
                        collection: (subCol: string) => {
                            return getCollection(`users/${userId}/${subCol}`);
                        }
                    })
                };
            }
            return getCollection(col);
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        runTransaction: async (updateFunction: (txn: any) => Promise<any>) => {
            let hasWritten = false;
            const txn = {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                get: async (ref: any) => {
                    if (hasWritten) {
                        throw new Error('Firestore transactions require all reads to be executed before all writes.');
                    }
                    return ref.get();
                },
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                set: (ref: any, data: any) => {
                    hasWritten = true;
                    return ref.set(data);
                },
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                update: (ref: any, partial: any) => {
                    hasWritten = true;
                    return ref.update(partial);
                },
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                delete: (ref: any) => {
                    hasWritten = true;
                    return ref.delete();
                }
            };
            return await updateFunction(txn);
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
        getCollection
    };

    return mockDb;
}

// -----------------------------------------------------------------------------
// TEST SUITE EXECUTION
// -----------------------------------------------------------------------------

async function runTransactionsLifecycleTests() {
    console.log('===============================================================');
    console.log('🧪 UNIT TESTS: Transactions Lifecycle & Debt Settlements (Phase 4)');
    console.log('    Updates, Deletions, Account Balance Reversals, Debt Repayments');
    console.log('===============================================================\n');

    const results: TestResult[] = [];
    const userId = 'user_lifecycle_test';

    // -------------------------------------------------------------------------
    // 1. ZOD SCHEMAS VALIDATION
    // -------------------------------------------------------------------------
    try {
        const validUpdate = UpdateTransactionSchema.safeParse({
            transactionId: 'tx_123',
            amount: 500,
            type: 'expense'
        });
        const invalidUpdateAmount = UpdateTransactionSchema.safeParse({
            transactionId: 'tx_123',
            amount: -50
        });
        const validDelete = DeleteTransactionSchema.safeParse({
            transactionId: 'tx_123',
            confirmed: true
        });
        const invalidDelete = DeleteTransactionSchema.safeParse({});
        const validDebtPayment = RecordDebtPaymentSchema.safeParse({
            debtId: 'debt_123',
            amount: 750,
            accountId: 'acc_bpi'
        });
        const invalidDebtPayment = RecordDebtPaymentSchema.safeParse({
            debtId: 'debt_123',
            amount: 0,
            accountId: 'acc_bpi'
        });
        const validGetTransactions = GetTransactionsSchema.safeParse({
            searchQuery: 'Groceries',
            limit: 10
        });
        const invalidGetTransactionsType = GetTransactionsSchema.safeParse({
            type: 'invalid_type'
        });

        const passed = validUpdate.success && !invalidUpdateAmount.success &&
                       validDelete.success && !invalidDelete.success &&
                       validDebtPayment.success && !invalidDebtPayment.success &&
                       validGetTransactions.success && !invalidGetTransactionsType.success;

        results.push({
            name: 'Zod Schemas: Update, Delete, RecordDebtPayment validation',
            passed,
            details: passed
                ? 'Enforced non-positive amount rejection and required identifier presence'
                : 'Zod validation constraints failed'
        });
    } catch (err) {
        results.push({
            name: 'Zod Schemas: Update, Delete, RecordDebtPayment validation',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    }

    // -------------------------------------------------------------------------
    // 2. BALANCE DELTA CALCULATION & ASSET VS CREDIT CARD MATH
    // -------------------------------------------------------------------------
    try {
        // Asset (Bank / Wallet / Cash)
        const assetIncome = calculateAccountBalanceDelta('bank', 'income', 1000); // +1000
        const assetExpense = calculateAccountBalanceDelta('wallet', 'expense', 400); // -400
        const assetTransferSource = calculateAccountBalanceDelta('cash', 'transfer', 500, false); // -500
        const assetTransferDest = calculateAccountBalanceDelta('bank', 'transfer', 500, true); // +500

        // Liability (Credit Card)
        const creditCardExpense = calculateAccountBalanceDelta('credit', 'expense', 1500); // +1500 (more debt)
        const creditCardPayment = calculateAccountBalanceDelta('credit', 'income', 1500); // -1500 (pays debt)
        const creditCardTransferDest = calculateAccountBalanceDelta('credit', 'transfer', 1000, true); // -1000 (pays down card)
        const creditCardCashAdvance = calculateAccountBalanceDelta('credit', 'transfer', 1000, false); // +1000 (card debt increases)

        const passed = assetIncome === 1000 &&
                       assetExpense === -400 &&
                       assetTransferSource === -500 &&
                       assetTransferDest === 500 &&
                       creditCardExpense === 1500 &&
                       creditCardPayment === -1500 &&
                       creditCardTransferDest === -1000 &&
                       creditCardCashAdvance === 1000;

        results.push({
            name: 'calculateAccountBalanceDelta: Asset vs Liability (Credit Card) math',
            passed,
            details: passed
                ? 'Asset inflows (+)/outflows (-) and Credit card charges (+ debt)/payments (- debt) verified'
                : 'Accounting delta calculations deviated from GAAP rules'
        });
    } catch (err) {
        results.push({
            name: 'calculateAccountBalanceDelta: Asset vs Liability (Credit Card) math',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    }

    // -------------------------------------------------------------------------
    // 3. UPDATE_TRANSACTION: BALANCE ADJUSTMENT ON SAME ACCOUNT
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        accountsCol.doc('acc_gcash').set({
            name: 'GCash',
            type: 'wallet',
            balance: 800 // Had 1000, spent 200
        });

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        txCol.doc('tx_001').set({
            userId,
            type: 'expense',
            amount: 200,
            accountId: 'acc_gcash',
            account: 'GCash',
            category: 'Food & Dining',
            date: Timestamp.now()
        });

        // Update amount from 200 to 300 (should subtract 100 more from GCash -> balance 700)
        const updateRes = await handleUpdateTransaction(userId, {
            transactionId: 'tx_001',
            amount: 300,
            notes: 'Updated lunch cost'
        });

        const gcashSnap = await accountsCol.doc('acc_gcash').get();
        const updatedGcashBal = gcashSnap.data()?.balance;

        const updatedTxSnap = await txCol.doc('tx_001').get();
        const updatedTxData = updatedTxSnap.data();

        const passed = updateRes.success &&
                       updatedGcashBal === 700 &&
                       updatedTxData.amount === 300 &&
                       updatedTxData.note === 'Updated lunch cost';

        results.push({
            name: 'update_transaction: amount change balance reversal & application',
            passed,
            details: passed
                ? `GCash balance correctly adjusted from 800 to ${updatedGcashBal} (reverted 200, applied 300)`
                : `GCash balance mismatch: expected 700, got ${updatedGcashBal}`
        });
    } catch (err) {
        results.push({
            name: 'update_transaction: amount change balance reversal & application',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    }

    // -------------------------------------------------------------------------
    // 4. UPDATE_TRANSACTION: ACCOUNT SWITCHING (GCASH -> BPI)
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        accountsCol.doc('acc_gcash').set({
            name: 'GCash',
            type: 'wallet',
            balance: 700 // Spent 300 on GCash
        });
        accountsCol.doc('acc_bpi').set({
            name: 'BPI Personal',
            fullName: 'BPI - Personal',
            type: 'bank',
            balance: 5000
        });

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        txCol.doc('tx_002').set({
            userId,
            type: 'expense',
            amount: 300,
            accountId: 'acc_gcash',
            account: 'GCash',
            category: 'Groceries'
        });

        // Switch payment account to BPI Personal
        const switchRes = await handleUpdateTransaction(userId, {
            transactionId: 'tx_002',
            accountId: 'acc_bpi'
        });

        const gcashSnap = await accountsCol.doc('acc_gcash').get();
        const bpiSnap = await accountsCol.doc('acc_bpi').get();
        const txSnap = await txCol.doc('tx_002').get();

        const gcashBal = gcashSnap.data()?.balance;
        const bpiBal = bpiSnap.data()?.balance;
        const txData = txSnap.data();

        const passed = switchRes.success &&
                       gcashBal === 1000 && // Reverted +300
                       bpiBal === 4700 &&   // Deducted -300
                       txData.accountId === 'acc_bpi' &&
                       txData.account === 'BPI - Personal';

        results.push({
            name: 'update_transaction: account switching (GCash -> BPI) cross-account reversal',
            passed,
            details: passed
                ? `GCash restored to 1000 (+300) and BPI decremented to 4700 (-300)`
                : `Account balances mismatch: GCash=${gcashBal}, BPI=${bpiBal}`
        });
    } catch (err) {
        results.push({
            name: 'update_transaction: account switching (GCash -> BPI) cross-account reversal',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    }

    // -------------------------------------------------------------------------
    // 5. UPDATE_TRANSACTION: SWITCHING FROM ASSET TO CREDIT CARD
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        accountsCol.doc('acc_cash').set({
            name: 'Cash on Hand',
            type: 'cash',
            balance: 500 // Had 1000, spent 500
        });
        accountsCol.doc('acc_card').set({
            name: 'BPI Rewards Card',
            type: 'credit',
            balance: 2000 // 2000 existing debt liability
        });

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        txCol.doc('tx_003').set({
            userId,
            type: 'expense',
            amount: 500,
            accountId: 'acc_cash',
            account: 'Cash on Hand'
        });

        // Switch from Cash to Credit Card
        await handleUpdateTransaction(userId, {
            transactionId: 'tx_003',
            accountId: 'acc_card'
        });

        const cashBal = (await accountsCol.doc('acc_cash').get()).data()?.balance;
        const cardBal = (await accountsCol.doc('acc_card').get()).data()?.balance;

        const passed = cashBal === 1000 && cardBal === 2500;

        results.push({
            name: 'update_transaction: switch from Asset (Cash) to Liability (Credit Card)',
            passed,
            details: passed
                ? `Cash restored to 1000, Credit Card debt increased to 2500`
                : `Balances mismatch: cash=${cashBal}, card=${cardBal}`
        });
    } catch (err) {
        results.push({
            name: 'update_transaction: switch from Asset (Cash) to Liability (Credit Card)',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    }

    // -------------------------------------------------------------------------
    // 6. DELETE_TRANSACTION: RESTORES BALANCE & DELETES DOCUMENT
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        accountsCol.doc('acc_bpi').set({
            name: 'BPI Personal',
            type: 'bank',
            balance: 4500 // Spent 500
        });

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        txCol.doc('tx_to_delete').set({
            userId,
            type: 'expense',
            amount: 500,
            accountId: 'acc_bpi'
        });

        const delRes = await handleDeleteTransaction(userId, {
            transactionId: 'tx_to_delete'
        });

        const bpiBal = (await accountsCol.doc('acc_bpi').get()).data()?.balance;
        const txDocSnap = await txCol.doc('tx_to_delete').get();

        const passed = delRes.success &&
                       bpiBal === 5000 &&
                       !txDocSnap.exists;

        results.push({
            name: 'delete_transaction: restores account balance and removes document',
            passed,
            details: passed
                ? `BPI balance restored to 5000 (+500) and transaction document removed`
                : `Delete verification failed: BPI=${bpiBal}, docExists=${txDocSnap.exists}`
        });
    } catch (err) {
        results.push({
            name: 'delete_transaction: restores account balance and removes document',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    }

    // -------------------------------------------------------------------------
    // 7. RECORD_DEBT_PAYMENT: PARTIAL AND FULL SETTLEMENT
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const contactsCol = mockDb.getCollection(`users/${userId}/contacts`);
        contactsCol.doc('contact_dave').set({
            userId,
            name: 'Dave',
            currentBalance: 1000 // Dave owes user 1000
        });

        const debtsCol = mockDb.getCollection(`users/${userId}/debt_records`);
        debtsCol.doc('debt_dinner').set({
            userId,
            contactId: 'contact_dave',
            contactName: 'Dave',
            type: 'receivable',
            amount: 1000,
            amountSettled: 0,
            remainingAmount: 1000,
            status: 'pending'
        });

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        accountsCol.doc('acc_bpi').set({
            name: 'BPI Personal',
            type: 'bank',
            balance: 5000
        });

        // 1. Partial payment: Dave pays 400 into BPI
        const partialRes = await handleRecordDebtPayment(userId, {
            debtId: 'debt_dinner',
            amount: 400,
            accountId: 'acc_bpi',
            notes: 'Dave sent GCash to BPI'
        });

        const daveSnap1 = await contactsCol.doc('contact_dave').get();
        const debtSnap1 = await debtsCol.doc('debt_dinner').get();
        const bpiSnap1 = await accountsCol.doc('acc_bpi').get();

        const passedPartial = partialRes.success &&
                              debtSnap1.data()?.status === 'partial' &&
                              debtSnap1.data()?.remainingAmount === 600 &&
                              debtSnap1.data()?.amountSettled === 400 &&
                              daveSnap1.data()?.currentBalance === 600 &&
                              bpiSnap1.data()?.balance === 5400;

        // 2. Full settlement: Dave pays remaining 600 into BPI
        const fullRes = await handleRecordDebtPayment(userId, {
            debtId: 'debt_dinner',
            amount: 600,
            accountId: 'acc_bpi',
            notes: 'Dave paid final balance'
        });

        const daveSnap2 = await contactsCol.doc('contact_dave').get();
        const debtSnap2 = await debtsCol.doc('debt_dinner').get();
        const bpiSnap2 = await accountsCol.doc('acc_bpi').get();

        const passedFull = fullRes.success &&
                           debtSnap2.data()?.status === 'settled' &&
                           debtSnap2.data()?.remainingAmount === 0 &&
                           debtSnap2.data()?.amountSettled === 1000 &&
                           daveSnap2.data()?.currentBalance === 0 &&
                           bpiSnap2.data()?.balance === 6000;

        // Verify balancing transaction created in transactions collection
        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        const txDocs = (await txCol.get()).docs;
        const balancingTx = txDocs.find((d: { data: () => Record<string, unknown> }) => d.data().category === 'Debt Repayment');

        const passed = passedPartial && passedFull && !!balancingTx;

        results.push({
            name: 'record_debt_payment: partial vs settled, contact & account balance update',
            passed,
            details: passed
                ? 'Partial (400) left 600 remaining; Final (600) settled debt and balanced contact (0) & account (6000)'
                : `Debt settlement calculation mismatch`
        });
    } catch (err) {
        results.push({
            name: 'record_debt_payment: partial vs settled, contact & account balance update',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    }

    // -------------------------------------------------------------------------
    // 8. RECORD_DEBT_PAYMENT: OVERPAYMENT GUARDS
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        mockDb.getCollection(`users/${userId}/contacts`).doc('contact_sarah').set({
            name: 'Sarah',
            currentBalance: 500
        });

        mockDb.getCollection(`users/${userId}/debt_records`).doc('debt_sarah').set({
            userId,
            contactId: 'contact_sarah',
            contactName: 'Sarah',
            type: 'receivable',
            amount: 500,
            remainingAmount: 500,
            status: 'pending'
        });

        mockDb.getCollection(`users/${userId}/accounts`).doc('acc_cash').set({
            name: 'Cash',
            type: 'cash',
            balance: 100
        });

        let threwError = false;
        try {
            await handleRecordDebtPayment(userId, {
                debtId: 'debt_sarah',
                amount: 600, // Exceeds 500 remaining
                accountId: 'acc_cash'
            });
        } catch {
            threwError = true;
        }

        results.push({
            name: 'record_debt_payment: overpayment rejection (> remaining amount)',
            passed: threwError,
            details: threwError
                ? 'Correctly threw error when payment exceeded remaining debt balance'
                : 'Failed to block overpayment'
        });
    } catch (err) {
        results.push({
            name: 'record_debt_payment: overpayment rejection (> remaining amount)',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    }

    // -------------------------------------------------------------------------
    // 9. STAGING PIPELINE: LIFECYCLE TOOLS CONFIRMATION & CANCELLATION
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setStagingDbForTesting(mockDb);

        let executedAction: string | null = null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let executedPayload: any = null;

        setExecutorsForTesting({
            updateTransaction: async (_uid, input) => {
                executedAction = 'update_transaction';
                executedPayload = input;
                return { success: true };
            },
            deleteTransaction: async (_uid, input) => {
                executedAction = 'delete_transaction';
                executedPayload = input;
                return { success: true };
            },
            recordDebtPayment: async (_uid, input) => {
                executedAction = 'record_debt_payment';
                executedPayload = input;
                return { success: true };
            }
        });

        // 1. Stage update_transaction
        const stagedUpdate = await stageAction(userId, 'update_transaction', {
            transactionId: 'tx_update_stage',
            amount: 35000
        });

        const updateDesc = formatDefaultDescription('update_transaction', stagedUpdate.payload);
        const confirmUpdateRes = await confirmStagedAction(userId, stagedUpdate.id);

        const updatePassed = confirmUpdateRes.success &&
                             executedAction === 'update_transaction' &&
                             executedPayload?.confirmed === true &&
                             updateDesc.includes('tx_update_stage');

        // 2. Stage delete_transaction & cancel
        const stagedDelete = await stageAction(userId, 'delete_transaction', {
            transactionId: 'tx_delete_stage'
        });
        const cancelDeleteRes = await cancelStagedAction(userId, stagedDelete.id);
        const getDeletedAction = await getStagedAction(userId, stagedDelete.id);

        const deletePassed = cancelDeleteRes.success &&
                             getDeletedAction?.status === 'cancelled';

        // 3. Stage record_debt_payment & auto-resolve via chat
        const stagedPayment = await stageAction(userId, 'record_debt_payment', {
            debtId: 'debt_payment_stage',
            amount: 50000
        });
        const resolvedIds = await resolvePendingStagedActionsForTool(userId, 'record_debt_payment', {
            debtId: 'debt_payment_stage',
            amount: 50000
        });

        const paymentPassed = resolvedIds.includes(stagedPayment.id);

        const passed = updatePassed && deletePassed && paymentPassed;

        results.push({
            name: 'staging: confirmation, cancellation, and auto-resolution for lifecycle tools',
            passed,
            details: passed
                ? 'update_transaction confirmed, delete_transaction cancelled, record_debt_payment auto-resolved'
                : 'Staging lifecycle flow failed'
        });
    } catch (err) {
        results.push({
            name: 'staging: confirmation, cancellation, and auto-resolution for lifecycle tools',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
        resetStagingDbForTesting();
    }

    // -------------------------------------------------------------------------
    // 10. GET_TRANSACTIONS: DISCOVERY TOOL (SEARCH, CATEGORY, DATE, LIMIT)
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        txCol.doc('tx_disc_01').set({
            userId,
            date: '2026-10-15',
            type: 'expense',
            amount: 35000,
            category: 'Electronics',
            account: 'BPI - Personal',
            merchant: 'Apple Store Power Mac',
            note: 'MacBook Pro M3 purchase'
        });
        txCol.doc('tx_disc_02').set({
            userId,
            date: '2026-10-14',
            type: 'expense',
            amount: 450,
            category: 'Food & Dining',
            account: 'GCash',
            merchant: 'Starbucks',
            note: 'Morning coffee'
        });
        txCol.doc('tx_disc_03').set({
            userId,
            date: '2026-10-10',
            type: 'income',
            amount: 75000,
            category: 'Salary',
            account: 'BPI - Personal',
            merchant: 'Employer Corp',
            note: 'Monthly salary'
        });

        // Query 1: Search for MacBook
        const searchRes = await handleGetTransactions(userId, {
            searchQuery: 'MacBook'
        });

        // Query 2: Filter by category Food & Dining
        const categoryRes = await handleGetTransactions(userId, {
            category: 'Food & Dining'
        });

        // Query 3: Filter by type income
        const incomeRes = await handleGetTransactions(userId, {
            type: 'income'
        });

        // Query 4: Filter by date range (10-14 to 10-16)
        const dateRes = await handleGetTransactions(userId, {
            startDate: '2026-10-14',
            endDate: '2026-10-16'
        });

        const passed = searchRes.transactions.length === 1 &&
                       searchRes.transactions[0].id === 'tx_disc_01' &&
                       searchRes.transactions[0].amount === 35000 &&
                       categoryRes.transactions.length === 1 &&
                       categoryRes.transactions[0].merchant === 'Starbucks' &&
                       incomeRes.transactions.length === 1 &&
                       incomeRes.transactions[0].id === 'tx_disc_03' &&
                       dateRes.transactions.length === 2;

        results.push({
            name: 'get_transactions: filtering by searchQuery, category, type, and date range',
            passed,
            details: passed
                ? 'Discovered transactions accurately with search query, category, type, and date bounds'
                : `Discovery failed: searchCount=${searchRes.transactions.length}, catCount=${categoryRes.transactions.length}, incCount=${incomeRes.transactions.length}, dateCount=${dateRes.transactions.length}`
        });
    } catch (err) {
        results.push({
            name: 'get_transactions: filtering by searchQuery, category, type, and date range',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
    }

    // -------------------------------------------------------------------------
    // 11. HIERARCHICAL ACCOUNT RESOLUTION & PARENT GROUP REJECTION
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        accountsCol.doc('acc_bpi_parent').set({
            name: 'BPI',
            type: 'bank',
            balance: 60000
        });
        accountsCol.doc('acc_bpi_personal').set({
            name: 'Personal',
            parentAccountId: 'acc_bpi_parent',
            type: 'bank',
            balance: 40000
        });
        accountsCol.doc('acc_bpi_payroll').set({
            name: 'Payroll',
            parentAccountId: 'acc_bpi_parent',
            type: 'bank',
            balance: 20000
        });

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        txCol.doc('tx_hier_01').set({
            userId,
            type: 'expense',
            amount: 500,
            accountId: 'acc_bpi_personal',
            account: 'BPI - Personal',
            category: 'Food & Dining'
        });

        // 1. Updating with parent account name 'BPI' should fail asking for sub-account
        let parentRejected = false;
        let parentRejectMsg = '';
        try {
            await handleUpdateTransaction(userId, {
                transactionId: 'tx_hier_01',
                accountId: 'BPI'
            });
        } catch (e: unknown) {
            parentRejected = true;
            parentRejectMsg = e instanceof Error ? e.message : String(e);
        }

        // 2. Updating with hierarchical sub-account name 'BPI Payroll' should resolve correctly to acc_bpi_payroll
        const updateSubRes = await handleUpdateTransaction(userId, {
            transactionId: 'tx_hier_01',
            accountId: 'BPI Payroll'
        });
        const updatedTx = (await txCol.doc('tx_hier_01').get()).data();

        const passed = parentRejected &&
                       parentRejectMsg.includes('account group with sub-accounts') &&
                       updateSubRes.success &&
                       updatedTx.accountId === 'acc_bpi_payroll' &&
                       updatedTx.account === 'BPI - Payroll';

        results.push({
            name: 'hierarchical account resolution & parent group rejection in update_transaction',
            passed,
            details: passed
                ? 'Parent group "BPI" correctly rejected, hierarchical name "BPI Payroll" resolved to child account'
                : `Hierarchy test failed: parentRejected=${parentRejected}, accountId=${updatedTx?.accountId}`
        });
    } catch (err) {
        results.push({
            name: 'hierarchical account resolution & parent group rejection in update_transaction',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
    }

    // -------------------------------------------------------------------------
    // 12. HIGH-VALUE POLICY GUARD IN HANDLEUPDATETRANSACTION
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        accountsCol.doc('acc_bpi').set({
            name: 'BPI Personal',
            type: 'bank',
            balance: 100000
        });

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        // High-value existing transaction: ₱35,000
        txCol.doc('tx_high_val').set({
            userId,
            type: 'expense',
            amount: 35000,
            accountId: 'acc_bpi',
            account: 'BPI Personal'
        });
        // Low-value existing transaction: ₱500
        txCol.doc('tx_low_val').set({
            userId,
            type: 'expense',
            amount: 500,
            accountId: 'acc_bpi',
            account: 'BPI Personal'
        });

        // 1. Lowering high-value tx from 35,000 to 500 without confirmation should throw policy error
        let oldHighValBlocked = false;
        let oldHighValMsg = '';
        try {
            await handleUpdateTransaction(userId, {
                transactionId: 'tx_high_val',
                amount: 500
            });
        } catch (e: unknown) {
            oldHighValBlocked = true;
            oldHighValMsg = e instanceof Error ? e.message : String(e);
        }

        // 2. Raising low-value tx from 500 to 40,000 without confirmation should throw policy error
        let newHighValBlocked = false;
        let newHighValMsg = '';
        try {
            await handleUpdateTransaction(userId, {
                transactionId: 'tx_low_val',
                amount: 40000
            });
        } catch (e: unknown) {
            newHighValBlocked = true;
            newHighValMsg = e instanceof Error ? e.message : String(e);
        }

        // 3. Updating high-value tx with confirmed: true should succeed
        const confirmedUpdateRes = await handleUpdateTransaction(userId, {
            transactionId: 'tx_high_val',
            amount: 32000,
            confirmed: true
        });

        const passed = oldHighValBlocked &&
                       oldHighValMsg.includes('exceeds the policy confirmation threshold') &&
                       newHighValBlocked &&
                       newHighValMsg.includes('exceeds the policy confirmation threshold') &&
                       confirmedUpdateRes.success;

        results.push({
            name: 'high-value policy guard on existing or new amount in handleUpdateTransaction',
            passed,
            details: passed
                ? 'Correctly threw policy threshold error for both oldAmount >= 25k and newAmount >= 25k without confirmed: true, and succeeded when confirmed: true'
                : `High-value update guard failed: oldBlocked=${oldHighValBlocked}, newBlocked=${newHighValBlocked}, confirmedSuccess=${confirmedUpdateRes?.success}`
        });
    } catch (err) {
        results.push({
            name: 'high-value policy guard on existing or new amount in handleUpdateTransaction',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
    }

    // -------------------------------------------------------------------------
    // SCORECARD DISPLAY
    // -------------------------------------------------------------------------
    try {
        const rawAccounts: AccountDoc[] = [
            { id: 'acc_bpi_group', name: 'BPI', type: 'bank', isDefault: true },
            { id: 'acc_bpi_personal', name: 'Personal', type: 'bank', parentAccountId: 'acc_bpi_group' },
            { id: 'acc_maya', name: 'Maya Wallet', type: 'wallet', isDefault: true },
            { id: 'acc_gcash', name: 'GCash', type: 'wallet' }
        ];
        const enriched = enrichAccountsWithHierarchy(rawAccounts);
        const parentGroup = enriched.find(a => a.id === 'acc_bpi_group');
        const defaultLeaf = getDefaultLeafAccount(enriched);
        const resolvedEmpty = resolveAccountFromList(enriched, '');
        const resolvedDefault = resolveAccountFromList(enriched, 'default');

        const noDefaultEnriched = enrichAccountsWithHierarchy([
            { id: 'acc_gcash', name: 'GCash', type: 'wallet' }
        ]);
        const resolvedNoDefault = resolveAccountFromList(noDefaultEnriched, '');

        const passed = parentGroup?.isParent === true &&
                       parentGroup?.isDefault === undefined &&
                       defaultLeaf?.id === 'acc_maya' &&
                       resolvedEmpty.account?.id === 'acc_maya' &&
                       resolvedDefault.account?.id === 'acc_maya' &&
                       !resolvedNoDefault.account &&
                       Boolean(resolvedNoDefault.error);

        results.push({
            name: 'Default leaf account enrichment & resolution (Issue #10)',
            passed,
            details: passed
                ? 'Correctly stripped isDefault from parent groups, resolved default leaf account for empty/default queries, and rejected when no default exists'
                : `Default resolution failed: defaultLeaf=${defaultLeaf?.id}, resolvedEmpty=${resolvedEmpty.account?.id}`
        });
    } catch (err) {
        results.push({
            name: 'Default leaf account enrichment & resolution (Issue #10)',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    }

    try {
        const mockDb = createMockLifecycleFirestore();
        setIndexFirestoreDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        await accountsCol.doc('acc_cash').set({ name: 'Cash on Hand', type: 'cash', balance: 1000 });
        await accountsCol.doc('acc_gcash').set({ name: 'GCash', type: 'wallet', balance: 2000 });

        const categoriesCol = mockDb.getCollection(`users/${userId}/categories`);
        await categoriesCol.doc('cat_transpo').set({ name: 'Transportation', type: 'expense' });

        let unconfirmedRejected = false;
        try {
            await handleAddTransaction(userId, {
                type: 'expense',
                amount: 180,
                category: 'Transportation',
                account: 'GCash',
                date: '2026-10-29',
                confirmed: false
            });
        } catch (err) {
            unconfirmedRejected = String(err).includes('requires explicit user confirmation');
        }

        let noDefaultRejected = false;
        let noDefaultError = '';
        try {
            await handleAddTransaction(userId, {
                type: 'expense',
                amount: 180,
                category: 'Transportation',
                date: '2026-10-29',
                confirmed: true
            });
        } catch (err) {
            noDefaultRejected = true;
            noDefaultError = String(err);
        }

        const cashSnapBeforeDefault = await accountsCol.doc('acc_cash').get();
        const cashUntouched = cashSnapBeforeDefault.data()?.balance === 1000;

        await accountsCol.doc('acc_gcash').update({ isDefault: true });
        const defaultAddRes = await handleAddTransaction(userId, {
            type: 'expense',
            amount: 180,
            category: 'Transportation',
            date: '2026-10-29',
            confirmed: true
        });
        const gcashSnapAfter = await accountsCol.doc('acc_gcash').get();

        const passed = unconfirmedRejected &&
                       noDefaultRejected &&
                       noDefaultError.includes('No account specified and no default account is configured') &&
                       cashUntouched &&
                       defaultAddRes.success === true &&
                       defaultAddRes.account === 'GCash' &&
                       gcashSnapAfter.data()?.balance === 1820;

        results.push({
            name: 'handleAddTransaction confirmed:false guard & default leaf account resolution (Issue #10)',
            passed,
            details: passed
                ? 'Rejected confirmed:false, rejected missing account without default (leaving Cash on Hand untouched), and charged default leaf account when isDefault:true'
                : `unconfirmedRejected=${unconfirmedRejected}, noDefaultRejected=${noDefaultRejected} (${noDefaultError}), cashUntouched=${cashUntouched}, account=${defaultAddRes?.account}`
        });
    } catch (err) {
        results.push({
            name: 'handleAddTransaction confirmed:false guard & default leaf account resolution (Issue #10)',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetIndexFirestoreDbForTesting();
    }

    console.table(results.map((r, idx) => ({
        '#': idx + 1,
        'Test Case': r.name,
        'Status': r.passed ? '✅ PASS' : '❌ FAIL',
        'Details': r.details
    })));

    const passedCount = results.filter(r => r.passed).length;
    const totalCount = results.length;
    console.log(`\nTotal Tests : ${totalCount}`);
    console.log(`Passed      : ${passedCount}`);
    console.log(`Failed      : ${totalCount - passedCount}`);
    console.log(`Pass Rate   : ${((passedCount / totalCount) * 100).toFixed(1)}%\n`);

    if (passedCount !== totalCount) {
        process.exit(1);
    }
}

runTransactionsLifecycleTests().catch(err => {
    console.error('Test execution fatal error:', err);
    process.exit(1);
});
