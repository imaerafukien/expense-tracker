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

import { Timestamp, FieldValue } from 'firebase-admin/firestore';
import { assertSafeContactFundedExpenseUpdate } from '../tools/transactionReversalHelpers.js';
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
    resetIndexFirestoreDbForTesting,
    getTransactionAccountDeltas,
    mergeAccountDeltas,
    assertLeafAccountDoc,
    isGroupHeaderAccount,
    handleGetAccounts,
    setAccountsDbForTesting,
    resetAccountsDbForTesting
} from '../tools/index.js';
import {
    enrichAccountsWithHierarchy,
    getDefaultLeafAccount,
    resolveAccountFromList,
    type AccountDoc
} from '../tools/accounts.js';
import { createTzDate } from '../analytics/timeframes.js';

interface TestResult {
    name: string;
    passed: boolean;
    details: string;
}

/**
 * @purpose Deep-clones mock Firestore payloads while preserving Firestore Timestamp instances.
 */
function cloneMockData<T>(value: T): T {
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    if (value instanceof Timestamp) {
        return new Timestamp(value.seconds, value.nanoseconds) as unknown as T;
    }
    if (value instanceof Date) {
        return new Date(value.getTime()) as unknown as T;
    }
    if (Array.isArray(value)) {
        return value.map(item => cloneMockData(item)) as unknown as T;
    }
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        copy[k] = cloneMockData(v);
    }
    return copy as T;
}

/**
 * @purpose Normalizes mock comparable values (Timestamp -> epoch ms, number, string) for query predicates & sorting.
 */
function toComparableValue(val: unknown): { kind: 'number' | 'string' | 'other'; value: number | string | unknown } {
    if (val instanceof Timestamp) {
        return { kind: 'number', value: val.toMillis() };
    }
    if (val instanceof Date) {
        return { kind: 'number', value: val.getTime() };
    }
    if (typeof val === 'number') {
        return { kind: 'number', value: val };
    }
    if (typeof val === 'string') {
        return { kind: 'string', value: val };
    }
    return { kind: 'other', value: val };
}

function matchesMockFilter(docVal: unknown, op: string, targetVal: unknown): boolean {
    if (op === '==') {
        const a = toComparableValue(docVal);
        const b = toComparableValue(targetVal);
        if (a.kind !== b.kind) return false;
        return a.value === b.value;
    }
    if (op === '>=' || op === '<=' || op === '>' || op === '<') {
        const a = toComparableValue(docVal);
        const b = toComparableValue(targetVal);
        // Firestore never matches Timestamp bounds against string values (T4)
        if (a.kind !== b.kind || (a.kind !== 'number' && a.kind !== 'string')) {
            return false;
        }
        if (op === '>=') return (a.value as number | string) >= (b.value as number | string);
        if (op === '<=') return (a.value as number | string) <= (b.value as number | string);
        if (op === '>') return (a.value as number | string) > (b.value as number | string);
        return (a.value as number | string) < (b.value as number | string);
    }
    return false;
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
            data: () => (data ? cloneMockData(data) : undefined),
            id: this.id,
            ref: this
        };
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async set(data: any) {
        this.store.set(this.id, cloneMockData(data));
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async update(partial: any) {
        const existing = this.store.get(this.id);
        if (!existing) throw new Error(`Document ${this.id} not found`);
        const deleteSentinel = FieldValue.delete();
        const updated = cloneMockData(existing);
        for (const [key, val] of Object.entries(partial)) {
            if (deleteSentinel.isEqual(val as FieldValue)) {
                delete updated[key];
            } else if (val && typeof val === 'object' && 'operand' in (val as Record<string, unknown>)) {
                const operand = Number((val as { operand: number }).operand);
                updated[key] = roundCentavos((Number(updated[key] || 0)) + operand);
            } else {
                updated[key] = cloneMockData(val);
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

    private buildQuery(
        filters: Array<{ field: string; op: string; value: unknown }> = [],
        orders: Array<{ field: string; dir: string }> = [],
        limitNum?: number
    ) {
        const execute = async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            let entries: Array<[string, any]> = [];
            for (const [id, data] of this.store.entries()) {
                let match = true;
                for (const filter of filters) {
                    if (!matchesMockFilter(data[filter.field], filter.op, filter.value)) {
                        match = false;
                        break;
                    }
                }
                if (match) {
                    entries.push([id, data]);
                }
            }
            if (orders.length > 0) {
                entries = [...entries].sort(([, aData], [, bData]) => {
                    for (const ord of orders) {
                        const aComp = toComparableValue(aData[ord.field]);
                        const bComp = toComparableValue(bData[ord.field]);
                        const aVal = aComp.kind === 'number' ? Number(aComp.value) : String(aComp.value ?? '');
                        const bVal = bComp.kind === 'number' ? Number(bComp.value) : String(bComp.value ?? '');
                        if (aVal < bVal) return ord.dir === 'desc' ? 1 : -1;
                        if (aVal > bVal) return ord.dir === 'desc' ? -1 : 1;
                    }
                    return 0;
                });
            }
            if (typeof limitNum === 'number') {
                entries = entries.slice(0, limitNum);
            }
            const docs = entries.map(([id, data]) => ({
                id,
                data: () => cloneMockData(data),
                ref: new MockDocRef(this.store, id)
            }));
            return { docs, empty: docs.length === 0 };
        };

        const queryObj = {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            where: (f: string, o: string, v: any) => this.buildQuery([...filters, { field: f, op: o, value: v }], orders, limitNum),
            orderBy: (f: string, d: string = 'asc') => this.buildQuery(filters, [...orders, { field: f, dir: d }], limitNum),
            limit: (n: number) => this.buildQuery(filters, orders, n),
            get: execute
        };
        return queryObj;
    }

    async get() {
        return this.buildQuery().get();
    }

    orderBy(field: string, dir: string = 'asc') {
        return this.buildQuery([], [{ field, dir }]);
    }

    limit(n: number) {
        return this.buildQuery([], [], n);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    where(field: string, op: string, value: any) {
        return this.buildQuery([{ field, op, value }]);
    }
}

function createMockLifecycleFirestore() {
    const collections = new Map<string, MockCollectionRef>();
    const updateCounts = new Map<string, number>();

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
                    updateCounts.set(ref.id, (updateCounts.get(ref.id) || 0) + 1);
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
        getCollection,
        updateCounts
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
                       updatedTxData.note === 'Updated lunch cost' &&
                       updatedTxData.notes === undefined;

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
            transactionId: 'tx_to_delete',
            confirmed: true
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
        const balancingTxData = balancingTx?.data();

        const passed = passedPartial &&
                       passedFull &&
                       !!balancingTxData &&
                       typeof balancingTxData.note === 'string' &&
                       balancingTxData.notes === undefined;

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
            date: Timestamp.fromDate(createTzDate(2026, 10, 15, 12, 0, 0, 0, 'Asia/Manila')),
            type: 'expense',
            amount: 35000,
            category: 'Electronics',
            account: 'BPI - Personal',
            merchant: 'Apple Store Power Mac',
            note: 'MacBook Pro M3 purchase'
        });
        txCol.doc('tx_disc_02').set({
            userId,
            date: Timestamp.fromDate(createTzDate(2026, 10, 14, 12, 0, 0, 0, 'Asia/Manila')),
            type: 'expense',
            amount: 450,
            category: 'Food & Dining',
            account: 'GCash',
            merchant: 'Starbucks',
            note: 'Morning coffee'
        });
        txCol.doc('tx_disc_03').set({
            userId,
            date: Timestamp.fromDate(createTzDate(2026, 10, 10, 12, 0, 0, 0, 'Asia/Manila')),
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

    // -------------------------------------------------------------------------
    // 15. AGE-54.1: STRICT LEAF-ACCOUNT & EMPTY-GROUP GUARDS
    // -------------------------------------------------------------------------
    try {
        const rawGroupAccounts: AccountDoc[] = [
            { id: 'acc_empty_grp', name: 'Empty Vault Group', type: 'bank', isGroupHeader: true, isDefault: true, balance: 0 },
            { id: 'acc_a0_leaf', name: 'Wallet A0', type: 'wallet', balance: 500 }
        ];
        const enriched = enrichAccountsWithHierarchy(rawGroupAccounts);
        const emptyGrpEnriched = enriched.find(a => a.id === 'acc_empty_grp');
        const a0LeafEnriched = enriched.find(a => a.id === 'acc_a0_leaf');

        const resEmptyByName = resolveAccountFromList(enriched, 'Empty Vault Group');
        const resA0Leaf = resolveAccountFromList(enriched, 'Wallet A0');

        const onlyGroups = enrichAccountsWithHierarchy([
            { id: 'acc_empty_only', name: 'Empty Only', type: 'bank', isGroupHeader: true }
        ]);
        const resNoLeaf = resolveAccountFromList(onlyGroups, 'Unknown');

        let assertLeafThrew = false;
        try {
            assertLeafAccountDoc({ id: 'acc_empty_grp', name: 'Empty Vault Group', isGroupHeader: true }, 'test transaction');
        } catch {
            assertLeafThrew = true;
        }

        const emptyDb = createMockLifecycleFirestore();
        setAccountsDbForTesting(emptyDb);
        const emptyGetAccounts = await handleGetAccounts(userId);
        resetAccountsDbForTesting();

        const passed =
            emptyGrpEnriched?.isParent === true &&
            emptyGrpEnriched?.isDefault === undefined &&
            isGroupHeaderAccount(emptyGrpEnriched) &&
            !isGroupHeaderAccount(a0LeafEnriched!) &&
            !resEmptyByName.account &&
            Boolean(resEmptyByName.error?.includes('empty parent group header')) &&
            resA0Leaf.account?.id === 'acc_a0_leaf' &&
            !resNoLeaf.account &&
            Boolean(resNoLeaf.error?.includes('No leaf accounts are configured')) &&
            assertLeafThrew &&
            Array.isArray(emptyGetAccounts) &&
            emptyGetAccounts.length === 0;

        results.push({
            name: 'AGE-54.1: Strict leaf-account & empty-group guards + empty get_accounts',
            passed,
            details: passed
                ? 'Blocked isGroupHeader shells, stripped isDefault, resolved A0 leaf, and returned [] on empty accounts'
                : `Failed leaf guard: emptyErr=${resEmptyByName.error}, emptyGetAccounts=${emptyGetAccounts.length}`
        });
    } catch (err) {
        resetAccountsDbForTesting();
        results.push({
            name: 'AGE-54.1: Strict leaf-account & empty-group guards + empty get_accounts',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    }

    // -------------------------------------------------------------------------
    // 16. AGE-54.2: IN-HANDLER CONFIRMATION & ACID INVARIANTS
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        await accountsCol.doc('acc_cash').set({ name: 'Cash', type: 'cash', balance: 5000 });
        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        await txCol.doc('tx_conf_01').set({ userId, type: 'expense', amount: 100, accountId: 'acc_cash' });

        let delOmittedRejected = false;
        try {
            await handleDeleteTransaction(userId, { transactionId: 'tx_conf_01' });
        } catch (e) {
            delOmittedRejected = String(e).includes('Confirmation required');
        }

        let delFalseRejected = false;
        try {
            await handleDeleteTransaction(userId, { transactionId: 'tx_conf_01', confirmed: false });
        } catch (e) {
            delFalseRejected = String(e).includes('Confirmation required');
        }

        let updFalseRejected = false;
        try {
            await handleUpdateTransaction(userId, { transactionId: 'tx_conf_01', amount: 150, confirmed: false });
        } catch (e) {
            updFalseRejected = String(e).includes('requires explicit user confirmation');
        }

        const delTrue = await handleDeleteTransaction(userId, { transactionId: 'tx_conf_01', confirmed: true });
        const cashAfter = (await accountsCol.doc('acc_cash').get()).data()?.balance;

        const passed = delOmittedRejected && delFalseRejected && updFalseRejected && delTrue.success && cashAfter === 5100;
        results.push({
            name: 'AGE-54.2: In-handler confirmation guards on delete & update',
            passed,
            details: passed
                ? 'Rejected omitted/false confirmed on delete, confirmed:false on update, and succeeded on confirmed:true'
                : `delOmitted=${delOmittedRejected}, delFalse=${delFalseRejected}, updFalse=${updFalseRejected}, cashAfter=${cashAfter}`
        });
    } catch (err) {
        results.push({
            name: 'AGE-54.2: In-handler confirmation guards on delete & update',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
    }

    // -------------------------------------------------------------------------
    // 17. AGE-54.3: 1-TO-N SPLIT TRANSFER DELTAS & <=1 UPDATE PER ACCOUNT
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        await accountsCol.doc('acc_bpi').set({ name: 'BPI', type: 'bank', balance: 9000 });
        await accountsCol.doc('acc_gcash').set({ name: 'GCash', type: 'wallet', balance: 600 });
        await accountsCol.doc('acc_cc').set({ name: 'Card', type: 'credit', balance: 1600 });

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        await txCol.doc('tx_split_xfer').set({
            userId,
            type: 'transfer',
            amount: 1000,
            accountId: 'acc_bpi',
            category: 'Transfer',
            categorySplits: [
                { category: 'Transfer', amount: 600, toAccountId: 'acc_gcash', toAccount: 'GCash' },
                { category: 'Transfer', amount: 400, toAccountId: 'acc_cc', toAccount: 'Card' }
            ]
        });

        // Update split transfer account from acc_bpi to acc_bpi? No, switch amount isn't allowed on splits, switch source? No splits have no linked debts -> source switch allowed!
        // Let's test update source on split transfer without linked debts, or test pure getTransactionAccountDeltas + delete!
        const pureDeltas = getTransactionAccountDeltas(
            {
                type: 'transfer',
                amount: 1000,
                accountId: 'acc_bpi',
                categorySplits: [
                    { toAccountId: 'acc_gcash', amount: 600 },
                    { toAccountId: 'acc_cc', amount: 400 }
                ]
            },
            id => (id === 'acc_cc' ? 'credit' : 'bank'),
            false
        );
        const mergedSelf = mergeAccountDeltas(
            new Map([['acc_bpi', -1000], ['acc_cc', -400]]),
            new Map([['acc_bpi', 200], ['acc_cc', 400]])
        );

        await handleDeleteTransaction(userId, { transactionId: 'tx_split_xfer', confirmed: true });

        const bpiBal = (await accountsCol.doc('acc_bpi').get()).data()?.balance;
        const gcashBal = (await accountsCol.doc('acc_gcash').get()).data()?.balance;
        const ccBal = (await accountsCol.doc('acc_cc').get()).data()?.balance;

        const passed =
            pureDeltas.get('acc_bpi') === -1000 &&
            pureDeltas.get('acc_gcash') === 600 &&
            pureDeltas.get('acc_cc') === -400 &&
            mergedSelf.get('acc_bpi') === -800 &&
            !mergedSelf.has('acc_cc') &&
            bpiBal === 10000 &&
            gcashBal === 0 &&
            ccBal === 2000 &&
            (mockDb.updateCounts.get('acc_bpi') || 0) <= 1 &&
            (mockDb.updateCounts.get('acc_gcash') || 0) <= 1 &&
            (mockDb.updateCounts.get('acc_cc') || 0) <= 1;

        results.push({
            name: 'AGE-54.3: 1-to-N split transfer GAAP deltas & <=1 update/account',
            passed,
            details: passed
                ? 'Verified 1-to-N split transfer reversal (incl. credit dest GAAP sign) with <=1 update per doc'
                : `bpi=${bpiBal}, gcash=${gcashBal}, cc=${ccBal}`
        });
    } catch (err) {
        results.push({
            name: 'AGE-54.3: 1-to-N split transfer GAAP deltas & <=1 update/account',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
    }

    // -------------------------------------------------------------------------
    // 18. AGE-54.4: TRANSFER+FEE PAIR DELETE, T2 MISSING SIBLING, LOCK & SYNC
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        await accountsCol.doc('acc_maya').set({ name: 'Maya', type: 'wallet', balance: 10000 });
        await accountsCol.doc('acc_bpi').set({ name: 'BPI', type: 'bank', balance: 15000 });
        await accountsCol.doc('acc_gcash').set({ name: 'GCash', type: 'wallet', balance: 5000 });

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        await txCol.doc('tx_p1').set({
            userId,
            type: 'transfer',
            amount: 1000,
            accountId: 'acc_maya',
            account: 'Maya',
            toAccountId: 'acc_bpi',
            toAccount: 'BPI',
            feeTransactionId: 'tx_f1',
            feeAmount: 15,
            feeCategory: 'Transaction Fees',
            date: Timestamp.fromDate(createTzDate(2026, 5, 1, 12, 0, 0, 0, 'Asia/Manila'))
        });
        await txCol.doc('tx_f1').set({
            userId,
            type: 'expense',
            amount: 15,
            category: 'Transaction Fees',
            accountId: 'acc_maya',
            account: 'Maya',
            transferFeeParentId: 'tx_p1',
            transferLegRole: 'fee',
            date: Timestamp.fromDate(createTzDate(2026, 5, 1, 12, 0, 0, 0, 'Asia/Manila'))
        });

        // 4a. Fee leg update blocks amount, allows notes
        let feeAmountBlocked = false;
        try {
            await handleUpdateTransaction(userId, { transactionId: 'tx_f1', amount: 500 });
        } catch (e) {
            feeAmountBlocked = String(e).includes('linked transfer fee');
        }
        await handleUpdateTransaction(userId, { transactionId: 'tx_f1', notes: 'InstaPay fee note' });

        // 4b. Parent source account switch syncs fee leg + updates balances cleanly
        await handleUpdateTransaction(userId, { transactionId: 'tx_p1', accountId: 'acc_gcash' });
        const mayaAfterSwitch = (await accountsCol.doc('acc_maya').get()).data()?.balance; // +1015 -> 11015
        const gcashAfterSwitch = (await accountsCol.doc('acc_gcash').get()).data()?.balance; // -1015 -> 3985
        const feeAfterSwitch = (await txCol.doc('tx_f1').get()).data();

        // 4c. Parent type -> 'expense' deletes fee leg, reverts fee, clears 4 FKs & toAccount FKs
        await handleUpdateTransaction(userId, { transactionId: 'tx_p1', type: 'expense', category: 'Food & Dining' });
        const gcashAfterExpense = (await accountsCol.doc('acc_gcash').get()).data()?.balance; // +15 fee reverted -> 4000
        const bpiAfterExpense = (await accountsCol.doc('acc_bpi').get()).data()?.balance; // -1000 dest reverted -> 14000
        const feeDeletedSnap = await txCol.doc('tx_f1').get();
        const p1AfterExpense = (await txCol.doc('tx_p1').get()).data();

        // 4d. Symmetric pair delete from fee leg + T2 missing sibling skips double-refund
        await txCol.doc('tx_p2').set({
            userId, type: 'transfer', amount: 500, accountId: 'acc_maya', toAccountId: 'acc_bpi',
            feeTransactionId: 'tx_f2', feeAmount: 10, feeCategory: 'Transaction Fees'
        });
        await txCol.doc('tx_f2').set({
            userId, type: 'expense', amount: 10, accountId: 'acc_maya',
            transferFeeParentId: 'tx_p2', transferLegRole: 'fee'
        });
        await handleDeleteTransaction(userId, { transactionId: 'tx_f2', confirmed: true });
        const p2Exists = (await txCol.doc('tx_p2').get()).exists;
        const f2Exists = (await txCol.doc('tx_f2').get()).exists;
        const mayaAfterPairDel = (await accountsCol.doc('acc_maya').get()).data()?.balance; // 11015 + 510 = 11525

        // T2: stale feeTransactionId (sibling missing)
        await txCol.doc('tx_p3_stale').set({
            userId, type: 'transfer', amount: 200, accountId: 'acc_maya', toAccountId: 'acc_bpi',
            feeTransactionId: 'tx_missing_fee', feeAmount: 25
        });
        await handleDeleteTransaction(userId, { transactionId: 'tx_p3_stale', confirmed: true });
        const mayaAfterT2 = (await accountsCol.doc('acc_maya').get()).data()?.balance; // 11525 + 200 (NO +25!) = 11725

        const passed =
            feeAmountBlocked &&
            mayaAfterSwitch === 11015 &&
            gcashAfterSwitch === 3985 &&
            feeAfterSwitch?.accountId === 'acc_gcash' &&
            gcashAfterExpense === 4000 &&
            bpiAfterExpense === 14000 &&
            !feeDeletedSnap.exists &&
            p1AfterExpense?.feeTransactionId === undefined &&
            p1AfterExpense?.feeAmount === undefined &&
            p1AfterExpense?.toAccountId === undefined &&
            !p2Exists &&
            !f2Exists &&
            mayaAfterPairDel === 11525 &&
            mayaAfterT2 === 11725;

        results.push({
            name: 'AGE-54.4: Transfer+Fee pair delete, T2 no double-refund, lock & sync',
            passed,
            details: passed
                ? 'Verified fee lock, parent source sync, transfer->expense fee delete + FK clear, symmetric delete & T2 guard'
                : `mayaSwitch=${mayaAfterSwitch}, gcashExp=${gcashAfterExpense}, mayaT2=${mayaAfterT2}`
        });
    } catch (err) {
        results.push({
            name: 'AGE-54.4: Transfer+Fee pair delete, T2 no double-refund, lock & sync',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
    }

    // -------------------------------------------------------------------------
    // 19. AGE-54.5: WHOLE & SPLIT DEBT GUARDS, REVERSALS & SYNC
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        await accountsCol.doc('acc_maya').set({ name: 'Maya', type: 'wallet', balance: 5000 });
        await accountsCol.doc('acc_bpi').set({ name: 'BPI', type: 'bank', balance: 8000 });

        const contactsCol = mockDb.getCollection(`users/${userId}/contacts`);
        await contactsCol.doc('c_elena').set({ name: 'Elena', currentBalance: 800 });
        await contactsCol.doc('c_sarah').set({ name: 'Sarah', currentBalance: 500 });

        const debtsCol = mockDb.getCollection(`users/${userId}/debt_records`);
        await debtsCol.doc('d_settled').set({
            userId, contactId: 'c_elena', contactName: 'Elena', type: 'receivable',
            amount: 800, amountSettled: 800, remainingAmount: 0, status: 'settled'
        });
        await debtsCol.doc('d_unsettled').set({
            userId, contactId: 'c_elena', contactName: 'Elena', type: 'receivable',
            amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending'
        });
        await debtsCol.doc('d_split_settled').set({
            userId, contactId: 'c_sarah', contactName: 'Sarah', type: 'receivable',
            amount: 300, amountSettled: 100, remainingAmount: 200, status: 'partial', isSplitItem: true
        });
        await debtsCol.doc('d_split_unsettled').set({
            userId, contactId: 'c_sarah', contactName: 'Sarah', type: 'receivable',
            amount: 200, amountSettled: 0, remainingAmount: 200, status: 'pending', isSplitItem: true
        });

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        await txCol.doc('tx_whole_settled').set({
            userId, type: 'expense', amount: 800, category: 'Debt / Receivable',
            accountId: 'acc_maya', debtRecordId: 'd_settled', debtType: 'receivable', contactId: 'c_elena'
        });
        await txCol.doc('tx_whole_unsettled').set({
            userId, type: 'expense', amount: 500, category: 'Debt / Receivable',
            accountId: 'acc_maya', debtRecordId: 'd_unsettled', debtType: 'receivable', contactId: 'c_elena', contactName: 'Elena'
        });
        await txCol.doc('tx_split_settled').set({
            userId, type: 'expense', amount: 600, category: 'Food & Dining', accountId: 'acc_maya',
            linkedDebtRecordIds: ['d_split_settled'],
            categorySplits: [{ category: 'Debt / Receivable', amount: 300, isReceivable: true, contactId: 'c_sarah', debtRecordId: 'd_split_settled' }]
        });
        await txCol.doc('tx_split_unsettled').set({
            userId, type: 'expense', amount: 400, category: 'Food & Dining', accountId: 'acc_maya',
            linkedDebtRecordIds: ['d_split_unsettled'],
            categorySplits: [{ category: 'Debt / Receivable', amount: 200, isReceivable: true, contactId: 'c_sarah', debtRecordId: 'd_split_unsettled' }]
        });

        // 5a. Settled whole debt delete blocked
        let settledDelBlocked = false;
        try {
            await handleDeleteTransaction(userId, { transactionId: 'tx_whole_settled', confirmed: true });
        } catch (e) {
            settledDelBlocked = String(e).includes('settlement payments');
        }

        // 5b. Settled whole debt update blocks amount, allows notes
        let settledUpdAmountBlocked = false;
        try {
            await handleUpdateTransaction(userId, { transactionId: 'tx_whole_settled', amount: 900 });
        } catch {
            settledUpdAmountBlocked = true;
        }
        await handleUpdateTransaction(userId, { transactionId: 'tx_whole_settled', notes: 'Verified settled' });

        // 5c. Unsettled whole debt -> 'Food & Dining' deletes debt, reverses contact, deletes 4 FKs
        await handleUpdateTransaction(userId, { transactionId: 'tx_whole_unsettled', category: 'Food & Dining' });
        const unsettledDebtExists = (await debtsCol.doc('d_unsettled').get()).exists;
        const elenaAfterUnsettleConvert = (await contactsCol.doc('c_elena').get()).data()?.currentBalance; // 800 - 500 = 300
        const wholeConvertedData = (await txCol.doc('tx_whole_unsettled').get()).data();

        // 5d. Settled split blocks type/accountId/amount, allows category/notes
        let splitSettledAccBlocked = false;
        try {
            await handleUpdateTransaction(userId, { transactionId: 'tx_split_settled', accountId: 'acc_bpi' });
        } catch {
            splitSettledAccBlocked = true;
        }
        let splitSettledAmtBlocked = false;
        try {
            await handleUpdateTransaction(userId, { transactionId: 'tx_split_settled', amount: 700 });
        } catch {
            splitSettledAmtBlocked = true;
        }
        await handleUpdateTransaction(userId, { transactionId: 'tx_split_settled', category: 'Travel', notes: 'Safe edit' });

        // 5e. Unsettled split accountId change syncs linked debt record
        await handleUpdateTransaction(userId, { transactionId: 'tx_split_unsettled', accountId: 'acc_bpi' });
        const syncedSplitDebt = (await debtsCol.doc('d_split_unsettled').get()).data();

        // 5f. Unsettled split delete removes debt & updates contact
        await handleDeleteTransaction(userId, { transactionId: 'tx_split_unsettled', confirmed: true });
        const sarahAfterDel = (await contactsCol.doc('c_sarah').get()).data()?.currentBalance; // 500 - 200 = 300

        const passed =
            settledDelBlocked &&
            settledUpdAmountBlocked &&
            !unsettledDebtExists &&
            elenaAfterUnsettleConvert === 300 &&
            wholeConvertedData?.debtRecordId === undefined &&
            wholeConvertedData?.debtType === undefined &&
            wholeConvertedData?.contactId === undefined &&
            wholeConvertedData?.contactName === undefined &&
            splitSettledAccBlocked &&
            splitSettledAmtBlocked &&
            syncedSplitDebt?.accountId === 'acc_bpi' &&
            sarahAfterDel === 300;

        results.push({
            name: 'AGE-54.5: Whole & Split debt guards, conversions, reversals & sync',
            passed,
            details: passed
                ? 'Verified settled blocks, whole->Food&Dining FK cleanup, settled split locks, and unsettled split sync/delete'
                : `elena=${elenaAfterUnsettleConvert}, sarah=${sarahAfterDel}, syncedAcc=${syncedSplitDebt?.accountId}`
        });
    } catch (err) {
        results.push({
            name: 'AGE-54.5: Whole & Split debt guards, conversions, reversals & sync',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
    }

    // -------------------------------------------------------------------------
    // 20. AGE-54.6: DEBT REPAYMENTS (T1 MISSING FK REJECT, LINKED EDIT & DELETE)
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        await accountsCol.doc('acc_bpi').set({ name: 'BPI', type: 'bank', balance: 5400 });
        const contactsCol = mockDb.getCollection(`users/${userId}/contacts`);
        await contactsCol.doc('c_dave').set({ name: 'Dave', currentBalance: 600 });
        const debtsCol = mockDb.getCollection(`users/${userId}/debt_records`);
        await debtsCol.doc('d_dave').set({
            userId, contactId: 'c_dave', contactName: 'Dave', type: 'receivable',
            amount: 1000, amountSettled: 400, remainingAmount: 600, status: 'partial'
        });
        const paymentsCol = mockDb.getCollection(`users/${userId}/debt_payments`);
        await paymentsCol.doc('pay_dave_1').set({
            userId, debtRecordId: 'd_dave', contactId: 'c_dave', amount: 400, accountId: 'acc_bpi', transactionId: 'tx_repay_ok'
        });
        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        await txCol.doc('tx_repay_t1').set({
            userId, type: 'income', amount: 200, category: 'Debt Repayment', accountId: 'acc_bpi'
        });
        await txCol.doc('tx_repay_ok').set({
            userId, type: 'income', amount: 400, category: 'Debt Repayment', accountId: 'acc_bpi',
            debtRecordId: 'd_dave', debtPaymentId: 'pay_dave_1', contactId: 'c_dave', debtType: 'receivable'
        });

        // T1: Reject update & delete missing debtRecordId
        let t1UpdBlocked = false;
        try {
            await handleUpdateTransaction(userId, { transactionId: 'tx_repay_t1', amount: 300 });
        } catch (e) {
            t1UpdBlocked = String(e).includes('/debts');
        }
        let t1DelBlocked = false;
        try {
            await handleDeleteTransaction(userId, { transactionId: 'tx_repay_t1', confirmed: true });
        } catch (e) {
            t1DelBlocked = String(e).includes('/debts');
        }

        // Over-headroom edit rejected
        let headroomBlocked = false;
        try {
            await handleUpdateTransaction(userId, { transactionId: 'tx_repay_ok', amount: 1200 });
        } catch (e) {
            headroomBlocked = String(e).includes('headroom');
        }

        // Valid edit 400 -> 1000 settles debt
        await handleUpdateTransaction(userId, { transactionId: 'tx_repay_ok', amount: 1000, accountId: 'acc_bpi' });
        const debtAfterEdit = (await debtsCol.doc('d_dave').get()).data();
        const payAfterEdit = (await paymentsCol.doc('pay_dave_1').get()).data();
        const daveAfterEdit = (await contactsCol.doc('c_dave').get()).data()?.currentBalance; // 600 - 600 = 0
        const bpiAfterEdit = (await accountsCol.doc('acc_bpi').get()).data()?.balance; // 5400 + 600 = 6000

        // Delete repayment reverses settled -> pending + deletes payment + restores contact & account
        await handleDeleteTransaction(userId, { transactionId: 'tx_repay_ok', confirmed: true });
        const debtAfterDel = (await debtsCol.doc('d_dave').get()).data();
        const payAfterDelExists = (await paymentsCol.doc('pay_dave_1').get()).exists;
        const daveAfterDel = (await contactsCol.doc('c_dave').get()).data()?.currentBalance; // 1000
        const bpiAfterDel = (await accountsCol.doc('acc_bpi').get()).data()?.balance; // 5000

        const passed =
            t1UpdBlocked &&
            t1DelBlocked &&
            headroomBlocked &&
            debtAfterEdit?.status === 'settled' &&
            debtAfterEdit?.remainingAmount === 0 &&
            payAfterEdit?.amount === 1000 &&
            payAfterEdit?.accountId === 'acc_bpi' &&
            payAfterEdit?.accountName === 'BPI' &&
            payAfterEdit?.paymentAccountId === undefined &&
            payAfterEdit?.paymentAccountName === undefined &&
            daveAfterEdit === 0 &&
            bpiAfterEdit === 6000 &&
            debtAfterDel?.status === 'pending' &&
            debtAfterDel?.amountSettled === 0 &&
            debtAfterDel?.remainingAmount === 1000 &&
            !payAfterDelExists &&
            daveAfterDel === 1000 &&
            bpiAfterDel === 5000;

        results.push({
            name: 'AGE-54.6: Debt repayments T1 reject, headroom edit & full reversal delete',
            passed,
            details: passed
                ? 'Verified T1 /debts reject, headroom guard, edit sync to settled, and delete reversal to pending'
                : `t1U=${t1UpdBlocked}, t1D=${t1DelBlocked}, daveDel=${daveAfterDel}, bpiDel=${bpiAfterDel}`
        });
    } catch (err) {
        results.push({
            name: 'AGE-54.6: Debt repayments T1 reject, headroom edit & full reversal delete',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
    }

    // -------------------------------------------------------------------------
    // 21. AGE-54.7: ESCROW CONSUMED-DEPOSIT GUARD, REVERSALS & UPDATE LOCKS
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        await accountsCol.doc('acc_bpi').set({ name: 'BPI', type: 'bank', balance: 10000 });
        const contactsCol = mockDb.getCollection(`users/${userId}/contacts`);
        await contactsCol.doc('c_sarah').set({ name: 'Sarah', currentBalance: 50 });

        const poolsCol = mockDb.getCollection(`users/${userId}/subscription_pools`);
        await poolsCol.doc('pool_yt').set({
            userId,
            name: 'YT Family',
            members: [
                { contactId: 'c_elena', contactName: 'Elena', monthlyShare: 64, escrowBalance: 64 },
                { contactId: 'c_sarah', contactName: 'Sarah', monthlyShare: 64, escrowBalance: 100 }
            ],
            totalEscrowBalance: 164
        });
        const entriesCol = mockDb.getCollection(`users/${userId}/escrow_entries`);
        await entriesCol.doc('ent_consumed').set({ type: 'deposit', amount: 128, contactId: 'c_elena' });
        await entriesCol.doc('ent_bill').set({
            type: 'bill_drawdown', amount: 100,
            memberDrawdowns: [{ contactId: 'c_sarah', escrowDrawn: 50 }]
        });
        const debtsCol = mockDb.getCollection(`users/${userId}/debt_records`);
        await debtsCol.doc('d_shortfall_unset').set({
            userId, contactId: 'c_sarah', contactName: 'Sarah', type: 'receivable',
            amount: 50, amountSettled: 0, remainingAmount: 50, status: 'pending'
        });
        await debtsCol.doc('d_shortfall_settled').set({
            userId, contactId: 'c_sarah', contactName: 'Sarah', type: 'receivable',
            amount: 50, amountSettled: 50, remainingAmount: 0, status: 'settled'
        });

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        await txCol.doc('tx_esc_consumed').set({
            userId, type: 'income', amount: 128, category: 'Subscription Escrow', accountId: 'acc_bpi',
            escrowPoolId: 'pool_yt', escrowEntryId: 'ent_consumed', escrowEntryType: 'deposit', contactId: 'c_elena'
        });
        await txCol.doc('tx_esc_bill_ok').set({
            userId, type: 'expense', amount: 300, category: 'Subscriptions', accountId: 'acc_bpi',
            escrowPoolId: 'pool_yt', escrowEntryId: 'ent_bill', escrowEntryType: 'bill_drawdown',
            linkedDebtRecordIds: ['d_shortfall_unset']
        });
        await txCol.doc('tx_esc_bill_locked').set({
            userId, type: 'expense', amount: 300, category: 'Subscriptions', accountId: 'acc_bpi',
            escrowPoolId: 'pool_yt', escrowEntryId: 'ent_bill', escrowEntryType: 'bill_drawdown',
            linkedDebtRecordIds: ['d_shortfall_settled']
        });

        // 7a. Consumed deposit delete throws with 0 writes
        let consumedBlocked = false;
        try {
            await handleDeleteTransaction(userId, { transactionId: 'tx_esc_consumed', confirmed: true });
        } catch (e) {
            consumedBlocked = String(e).includes('already consumed');
        }
        const bpiStill10k = (await accountsCol.doc('acc_bpi').get()).data()?.balance === 10000;

        // 7b. Escrow deposit update blocks category change, allows notes
        let depositCatBlocked = false;
        try {
            await handleUpdateTransaction(userId, { transactionId: 'tx_esc_consumed', category: 'Food & Dining' });
        } catch {
            depositCatBlocked = true;
        }
        await handleUpdateTransaction(userId, { transactionId: 'tx_esc_consumed', notes: 'Escrow note' });

        // 7c. Bill drawdown allows category edit, blocks delete if shortfall settled
        await handleUpdateTransaction(userId, { transactionId: 'tx_esc_bill_ok', category: 'Utilities & Bills' });
        let settledShortfallBlocked = false;
        try {
            await handleDeleteTransaction(userId, { transactionId: 'tx_esc_bill_locked', confirmed: true });
        } catch {
            settledShortfallBlocked = true;
        }

        // 7d. Unsettled bill_drawdown deletes cleanly, restores pool escrow & reverses shortfall debt/contact
        await handleDeleteTransaction(userId, { transactionId: 'tx_esc_bill_ok', confirmed: true });
        const poolAfterBillDel = (await poolsCol.doc('pool_yt').get()).data();
        const sarahAfterBillDel = (await contactsCol.doc('c_sarah').get()).data()?.currentBalance; // 50 - 50 = 0
        const bpiAfterBillDel = (await accountsCol.doc('acc_bpi').get()).data()?.balance; // 10300

        const passed =
            consumedBlocked &&
            bpiStill10k &&
            depositCatBlocked &&
            settledShortfallBlocked &&
            poolAfterBillDel?.totalEscrowBalance === 214 &&
            sarahAfterBillDel === 0 &&
            bpiAfterBillDel === 10300;

        results.push({
            name: 'AGE-54.7: Escrow consumed-deposit guard, bill_drawdown reversal & update locks',
            passed,
            details: passed
                ? 'Blocked consumed deposit & settled shortfall, verified deposit/bill update rules and atomic reversal'
                : `consumed=${consumedBlocked}, pool=${poolAfterBillDel?.totalEscrowBalance}, bpi=${bpiAfterBillDel}`
        });
    } catch (err) {
        results.push({
            name: 'AGE-54.7: Escrow consumed-deposit guard, bill_drawdown reversal & update locks',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
    }

    // -------------------------------------------------------------------------
    // 22. AGE-54.8: INVESTMENTS UPDATE LOCKS & BIDIRECTIONAL/T2/T3 DELETES
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        await accountsCol.doc('acc_bpi').set({ name: 'BPI', type: 'bank', balance: 49900 });
        const holdingsCol = mockDb.getCollection(`users/${userId}/investments`);
        await holdingsCol.doc('hold_btc').set({
            userId, name: 'Bitcoin', totalInvested: 50000, currentValue: 50000, quantity: 0.5
        });
        const logsCol = mockDb.getCollection(`users/${userId}/investment_logs`);
        await logsCol.doc('log_contrib').set({
            userId, holdingId: 'hold_btc', type: 'contribution', amount: 50000, fee: 100,
            quantityDelta: 0.5, sourceAccountId: 'acc_bpi', transactionId: 'tx_inv_prin', feeTransactionId: 'tx_inv_fee'
        });
        await logsCol.doc('log_neg_qty').set({
            userId, holdingId: 'hold_btc', type: 'contribution', amount: 60000,
            quantityDelta: 0.8, sourceAccountId: 'acc_bpi', transactionId: 'tx_inv_neg'
        });

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        await txCol.doc('tx_inv_prin').set({
            userId, type: 'expense', amount: 50000, category: 'Investments', accountId: 'acc_bpi',
            investmentLogId: 'log_contrib', investmentHoldingId: 'hold_btc'
        });
        await txCol.doc('tx_inv_fee').set({
            userId, type: 'expense', amount: 100, category: 'Transaction Fees', accountId: 'acc_bpi',
            investmentLogId: 'log_contrib', investmentHoldingId: 'hold_btc'
        });
        await txCol.doc('tx_inv_neg').set({
            userId, type: 'expense', amount: 60000, category: 'Investments', accountId: 'acc_bpi',
            investmentLogId: 'log_neg_qty', investmentHoldingId: 'hold_btc'
        });
        await txCol.doc('tx_inv_t3').set({
            userId, type: 'expense', amount: 250, category: 'Investments', accountId: 'acc_bpi'
        });
        await txCol.doc('tx_inv_t2').set({
            userId, type: 'expense', amount: 300, category: 'Investments', accountId: 'acc_bpi',
            investmentLogId: 'log_missing_id'
        });

        // 8a. Update locked on modern investment tx (notes allowed); non-FK tx_inv_t3 is editable
        let modLocked = false;
        try {
            await handleUpdateTransaction(userId, { transactionId: 'tx_inv_prin', amount: 1000, confirmed: true });
        } catch (e) {
            modLocked = String(e).includes('/investments');
        }
        let modCatLocked = false;
        try {
            await handleUpdateTransaction(userId, { transactionId: 'tx_inv_prin', category: 'Food & Dining', confirmed: true });
        } catch (e) {
            modCatLocked = String(e).includes('/investments');
        }
        await handleUpdateTransaction(userId, { transactionId: 'tx_inv_prin', notes: 'Modern inv note', confirmed: true });
        await handleUpdateTransaction(userId, { transactionId: 'tx_inv_t3', category: 'Food & Dining', notes: 'Unlinked note' });

        // 8b. Negative projected qty throws
        let negQtyBlocked = false;
        try {
            await handleDeleteTransaction(userId, { transactionId: 'tx_inv_neg', confirmed: true });
        } catch (e) {
            negQtyBlocked = String(e).includes('reduce holding quantity below 0');
        }

        // 8c. Bidirectional delete w/ fee reverses holding + log + tx pair + merged bank delta (+50100)
        await handleDeleteTransaction(userId, { transactionId: 'tx_inv_prin', confirmed: true });
        const holdAfterDel = (await holdingsCol.doc('hold_btc').get()).data();
        const logExists = (await logsCol.doc('log_contrib').get()).exists;
        const feeTxExists = (await txCol.doc('tx_inv_fee').get()).exists;
        const bpiAfterInvDel = (await accountsCol.doc('acc_bpi').get()).data()?.balance; // 49900 + 50100 = 100000

        // 8d. T2 missing log falls back cleanly to bank reversal only
        await handleDeleteTransaction(userId, { transactionId: 'tx_inv_t2', confirmed: true });
        const bpiAfterT2 = (await accountsCol.doc('acc_bpi').get()).data()?.balance; // 100300

        const passed =
            modLocked &&
            modCatLocked &&
            negQtyBlocked &&
            holdAfterDel?.totalInvested === 0 &&
            holdAfterDel?.quantity === 0 &&
            !logExists &&
            !feeTxExists &&
            bpiAfterInvDel === 100000 &&
            bpiAfterT2 === 100300;

        results.push({
            name: 'AGE-54.8: Investments update locks, qty guard, bidirectional & T2/T3 delete',
            passed,
            details: passed
                ? 'Verified modern investment locks (amount/category blocked, notes allowed), negative qty guard, paired fee+holding+log reversal, and T2 fallback'
                : `mod=${modLocked}, modCat=${modCatLocked}, neg=${negQtyBlocked}, bpi=${bpiAfterInvDel}, bpiT2=${bpiAfterT2}`
        });
    } catch (err) {
        results.push({
            name: 'AGE-54.8: Investments update locks, qty guard, bidirectional & T2/T3 delete',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
    }

    // -------------------------------------------------------------------------
    // 23. AGE-54.9: HANDLEGETTRANSACTIONS MANILA TIMESTAMP BOUNDS & CAP 500
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);
        const txCol = mockDb.getCollection(`users/${userId}/transactions`);

        // Seed 120 newer docs in Nov 2026
        for (let i = 0; i < 120; i++) {
            await txCol.doc(`tx_newer_${i}`).set({
                userId,
                type: 'expense',
                amount: 100 + i,
                category: 'Food & Dining',
                account: 'GCash',
                merchant: `Newer ${i}`,
                date: Timestamp.fromDate(createTzDate(2026, 11, (i % 28) + 1, 12, 0, 0, 0, 'Asia/Manila'))
            });
        }
        // Seed older in-range match at 2026-10-15 00:30+08:00 (2026-10-14T16:30:00.000Z!)
        await txCol.doc('tx_manila_midnight').set({
            userId,
            type: 'expense',
            amount: 420,
            category: 'Food & Dining',
            account: 'Cash on Hand',
            merchant: 'Ramen Nagi Manila',
            date: Timestamp.fromDate(new Date('2026-10-14T16:30:00.000Z'))
        });
        // Seed T4 string date
        await txCol.doc('tx_t4_string').set({
            userId,
            type: 'expense',
            amount: 55,
            category: 'Food & Dining',
            account: 'Cash on Hand',
            merchant: 'T4 String Bakery',
            date: '2026-10-15'
        });

        const bounded = await handleGetTransactions(userId, {
            startDate: '2026-10-15',
            endDate: '2026-10-15'
        });
        const unbounded = await handleGetTransactions(userId, {
            searchQuery: 'T4 String Bakery'
        });

        let invertedThrew = false;
        try {
            await handleGetTransactions(userId, {
                startDate: '2026-10-20',
                endDate: '2026-10-10'
            });
        } catch {
            invertedThrew = true;
        }

        const passed =
            bounded.transactions.length === 1 &&
            bounded.transactions[0].id === 'tx_manila_midnight' &&
            bounded.transactions[0].date === '2026-10-15' &&
            unbounded.transactions.length === 1 &&
            unbounded.transactions[0].id === 'tx_t4_string' &&
            invertedThrew;

        results.push({
            name: 'AGE-54.9: handleGetTransactions Manila Timestamp bounds (>100 docs, UTC midnight, T4, inverted)',
            passed,
            details: passed
                ? 'Bypassed >100 newer docs, formatted 10-14T16:30Z as 2026-10-15 Manila, handled T4 & inverted range'
                : `boundedLen=${bounded.transactions.length}, date=${bounded.transactions[0]?.date}, inv=${invertedThrew}`
        });
    } catch (err) {
        results.push({
            name: 'AGE-54.9: handleGetTransactions Manila Timestamp bounds (>100 docs, UTC midnight, T4, inverted)',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
    }

    // -------------------------------------------------------------------------
    // 24. AGE-54-R1 (P1-1, P1-2, P2-1, P2-2): OUTCOME REVIEW HARDENING TESTS
    // -------------------------------------------------------------------------
    try {
        // P2-2: resolveAccountFromList('default') & getDefaultLeafAccount(raw, parentIdSet)
        // must reject un-enriched legacy parent groups mistakenly flagged isDefault: true
        const rawUnenrichedWithParentDefault: AccountDoc[] = [
            { id: 'acc_parent_legacy', name: 'BPI', type: 'bank', isDefault: true },
            { id: 'acc_child_leaf', name: 'Personal', type: 'bank', parentAccountId: 'acc_parent_legacy' }
        ];
        const parentIdSetLegacy = new Set<string>(['acc_parent_legacy']);
        const defaultFromHelperWithParentSet = getDefaultLeafAccount(rawUnenrichedWithParentDefault, parentIdSetLegacy);
        const defaultResolvedUnenriched = resolveAccountFromList(rawUnenrichedWithParentDefault, 'default');
        const p22Passed =
            defaultFromHelperWithParentSet === undefined &&
            !defaultResolvedUnenriched.account &&
            Boolean(defaultResolvedUnenriched.error?.includes('no default account is configured'));

        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);

        const accountsCol = mockDb.getCollection(`users/${userId}/accounts`);
        await accountsCol.doc('acc_bpi_group').set({ name: 'BPI', type: 'bank', balance: 0, isGroupHeader: true });
        await accountsCol.doc('acc_bpi_personal').set({ name: 'Personal', parentAccountId: 'acc_bpi_group', type: 'bank', balance: 25000, isDefault: true });
        await accountsCol.doc('acc_bpi_savings').set({ name: 'Savings', parentAccountId: 'acc_bpi_group', type: 'bank', balance: 15000 });
        await accountsCol.doc('acc_maya').set({ name: 'Maya', type: 'wallet', balance: 10000 });
        await accountsCol.doc('acc_gcash').set({ name: 'GCash', type: 'wallet', balance: 5000 });

        const contactsCol = mockDb.getCollection(`users/${userId}/contacts`);
        await contactsCol.doc('c_elena').set({ name: 'Elena', currentBalance: 800 });
        await contactsCol.doc('c_sarah').set({ name: 'Sarah', currentBalance: 800 });

        const debtsCol = mockDb.getCollection(`users/${userId}/debt_records`);
        await debtsCol.doc('d_settled_disp').set({
            userId, contactId: 'c_elena', contactName: 'Elena', type: 'receivable',
            amount: 800, amountSettled: 800, remainingAmount: 0, status: 'settled'
        });
        await debtsCol.doc('d_split_unset_disp').set({
            userId, contactId: 'c_sarah', contactName: 'Sarah', type: 'receivable',
            amount: 300, amountSettled: 0, remainingAmount: 300, status: 'pending', isSplitItem: true,
            accountId: 'acc_maya', accountName: 'Maya'
        });
        await debtsCol.doc('d_whole_unset_disp').set({
            userId, contactId: 'c_sarah', contactName: 'Sarah', type: 'receivable',
            amount: 500, amountSettled: 0, remainingAmount: 500, status: 'pending'
        });

        const txCol = mockDb.getCollection(`users/${userId}/transactions`);
        await txCol.doc('tx_split_disp').set({
            userId, type: 'expense', amount: 900, category: 'Food & Dining',
            account: 'Maya', accountId: 'acc_maya',
            linkedDebtRecordIds: ['d_split_unset_disp'],
            categorySplits: [{ category: 'Debt / Receivable', amount: 300, isReceivable: true, contactId: 'c_sarah', debtRecordId: 'd_split_unset_disp' }]
        });
        await txCol.doc('tx_settled_disp').set({
            userId, type: 'expense', amount: 800, category: 'Debt / Receivable',
            account: 'Maya', accountId: 'acc_maya',
            debtRecordId: 'd_settled_disp', debtType: 'receivable', contactId: 'c_elena'
        });
        await txCol.doc('tx_xfer_disp').set({
            userId, type: 'transfer', amount: 1000, category: 'Transfer',
            account: 'Maya', accountId: 'acc_maya',
            toAccount: 'BPI - Savings', toAccountId: 'acc_bpi_savings',
            feeTransactionId: 'tx_fee_disp', feeAmount: 15, feeCategory: 'Transaction Fees'
        });
        await txCol.doc('tx_fee_disp').set({
            userId, type: 'expense', amount: 15, category: 'Transaction Fees',
            account: 'Maya', accountId: 'acc_maya',
            transferFeeParentId: 'tx_xfer_disp', transferLegRole: 'fee'
        });
        await txCol.doc('tx_whole_unset_disp').set({
            userId, type: 'expense', amount: 500, category: 'Debt / Receivable',
            account: 'Maya', accountId: 'acc_maya',
            debtRecordId: 'd_whole_unset_disp', debtType: 'receivable', contactId: 'c_sarah'
        });
        await txCol.doc('tx_1ton_split_xfer').set({
            userId, type: 'transfer', amount: 1000, category: 'Transfer',
            account: 'Maya', accountId: 'acc_maya',
            categorySplits: [
                { category: 'Transfer', amount: 600, toAccountId: 'acc_gcash', toAccount: 'GCash' },
                { category: 'Transfer', amount: 400, toAccountId: 'acc_bpi_savings', toAccount: 'BPI - Savings' }
            ]
        });

        // P1-1a: Move unsettled split receivable using display name 'BPI Personal'
        await handleUpdateTransaction(userId, {
            transactionId: 'tx_split_disp',
            accountId: 'BPI Personal'
        });
        const movedTx = (await txCol.doc('tx_split_disp').get()).data();
        const movedSplitDebt = (await debtsCol.doc('d_split_unset_disp').get()).data();
        const p11aPassed =
            movedTx?.accountId === 'acc_bpi_personal' &&
            movedSplitDebt?.accountId === 'acc_bpi_personal' &&
            movedSplitDebt?.accountName === 'BPI - Personal';

        // P1-1b: Echo unchanged account by display name ('Maya') on settled debt & fee leg during notes edit
        await handleUpdateTransaction(userId, {
            transactionId: 'tx_settled_disp',
            accountId: 'Maya',
            notes: 'Verified settled via display name'
        });
        await handleUpdateTransaction(userId, {
            transactionId: 'tx_fee_disp',
            accountId: 'Maya',
            notes: 'Fee verified via display name'
        });
        const settledAfterDisp = (await txCol.doc('tx_settled_disp').get()).data();
        const feeAfterDisp = (await txCol.doc('tx_fee_disp').get()).data();
        const p11bPassed =
            settledAfterDisp?.note === 'Verified settled via display name' &&
            settledAfterDisp?.notes === undefined &&
            feeAfterDisp?.note === 'Fee verified via display name' &&
            feeAfterDisp?.notes === undefined;

        // P1-2: Reject expense->income & expense->transfer on unsettled whole debt without changing category,
        // while allowing category:'Food & Dining' conversion
        let wholeIncomeBlocked = false;
        try {
            await handleUpdateTransaction(userId, {
                transactionId: 'tx_whole_unset_disp',
                type: 'income'
            });
        } catch (e) {
            wholeIncomeBlocked = String(e).includes("without changing its category");
        }
        let wholeTransferBlocked = false;
        try {
            await handleUpdateTransaction(userId, {
                transactionId: 'tx_whole_unset_disp',
                type: 'transfer',
                toAccountId: 'BPI Personal'
            });
        } catch (e) {
            wholeTransferBlocked = String(e).includes("without changing its category");
        }
        await handleUpdateTransaction(userId, {
            transactionId: 'tx_whole_unset_disp',
            category: 'Food & Dining'
        });
        const wholeConvertedExists = (await debtsCol.doc('d_whole_unset_disp').get()).exists;
        const p12Passed = wholeIncomeBlocked && wholeTransferBlocked && !wholeConvertedExists;

        // P2-1: Reject toAccountId update on a 1-to-N split transfer
        let splitTransferToAccBlocked = false;
        try {
            await handleUpdateTransaction(userId, {
                transactionId: 'tx_1ton_split_xfer',
                toAccountId: 'BPI Personal'
            });
        } catch (e) {
            splitTransferToAccBlocked = String(e).includes('1-to-N split transfer');
        }

        const passed = p22Passed && p11aPassed && p11bPassed && p12Passed && splitTransferToAccBlocked;
        results.push({
            name: 'AGE-54-R1: Display-name normalization, whole-debt type guard, split transfer toAccountId & leaf default',
            passed,
            details: passed
                ? 'Verified canonical ID sync on display names, echoed-name notes edits, whole-debt type lock, 1-to-N toAccountId lock & P2-2 leaf guard'
                : `p22=${p22Passed}, p11a=${p11aPassed} (debtAcc=${movedSplitDebt?.accountId}), p11b=${p11bPassed}, p12=${p12Passed} (inc=${wholeIncomeBlocked}, xfer=${wholeTransferBlocked}), p21=${splitTransferToAccBlocked}`
        });
    } catch (err) {
        results.push({
            name: 'AGE-54-R1: Display-name normalization, whole-debt type guard, split transfer toAccountId & leaf default',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
    }

    // -------------------------------------------------------------------------
    // AGE-65: Contact-Funded Expense Safe Update Guard & Delete Reversal Fallback
    // -------------------------------------------------------------------------
    try {
        const mockDb = createMockLifecycleFirestore();
        setTxDbForTesting(mockDb);
        const cfUserId = 'u_age65';
        const accountsCol = mockDb.getCollection(`users/${cfUserId}/accounts`);
        const contactsCol = mockDb.getCollection(`users/${cfUserId}/contacts`);
        const debtsCol = mockDb.getCollection(`users/${cfUserId}/debt_records`);
        const txsCol = mockDb.getCollection(`users/${cfUserId}/transactions`);

        // P2-2: Seed a leaf account whose name shares a token with 'Paid by Marven'
        await accountsCol.doc('acc_marven').set({
            userId: cfUserId,
            name: 'Marven',
            type: 'cash',
            balance: 1000,
        });
        await contactsCol.doc('c_marven').set({ name: 'Marven', currentBalance: -500 });
        await debtsCol.doc('d_cf_1').set({
            userId: cfUserId,
            contactId: '', // force fallback to tx.paidByContactId on delete
            contactName: 'Marven',
            transactionId: 'tx_cf_1',
            isExpensePaidByContact: true,
            type: 'payable',
            amount: 500,
            amountSettled: 0,
            remainingAmount: 500,
            status: 'pending',
        });
        await txsCol.doc('tx_cf_1').set({
            userId: cfUserId,
            type: 'expense',
            amount: 500,
            category: 'Transportation',
            account: 'Paid by Marven',
            paidByContactId: 'c_marven',
            paidByContactName: 'Marven',
            debtRecordId: 'd_cf_1',
            date: new Date('2026-06-01T00:00:00Z'),
        });

        // 1. Pure guard unit checks
        const cfTxLike = {
            type: 'expense' as const,
            amount: 500,
            account: 'Paid by Marven',
            paidByContactId: 'c_marven',
            paidByContactName: 'Marven',
            debtRecordId: 'd_cf_1',
        };
        const cfDebtLike = {
            contactId: 'c_marven',
            type: 'payable' as const,
            amount: 500,
            amountSettled: 0,
            isExpensePaidByContact: true,
        };
        let blockedType = false;
        try {
            assertSafeContactFundedExpenseUpdate(cfTxLike, cfDebtLike, { type: 'income' });
        } catch {
            blockedType = true;
        }
        let blockedAccount = false;
        try {
            assertSafeContactFundedExpenseUpdate(cfTxLike, cfDebtLike, { accountId: 'acc_gcash' });
        } catch {
            blockedAccount = true;
        }
        let blockedAmount = false;
        try {
            assertSafeContactFundedExpenseUpdate(cfTxLike, cfDebtLike, { amount: 600 });
        } catch {
            blockedAmount = true;
        }

        // Metadata/category/date edit allowed via handleUpdateTransaction (must NOT attach fuzzy-matched 'Marven' account)
        await handleUpdateTransaction(cfUserId, {
            transactionId: 'tx_cf_1',
            category: 'Food',
            notes: 'Updated memo',
            date: '2026-06-02',
        });
        const updatedTx = (await txsCol.doc('tx_cf_1').get()).data();
        const marvenAccAfterUpdate = (await accountsCol.doc('acc_marven').get()).data();
        const metadataAllowed = updatedTx?.category === 'Food' && updatedTx?.note === 'Updated memo';
        const noFuzzyAccountAttached =
            updatedTx?.accountId === undefined &&
            updatedTx?.account === 'Paid by Marven' &&
            marvenAccAfterUpdate?.balance === 1000;

        // Delete reversal uses paidByContactId fallback when debtData.contactId is empty (zero mutation on 'Marven' leaf account)
        await handleDeleteTransaction(cfUserId, { transactionId: 'tx_cf_1', confirmed: true });
        const deletedTxExists = (await txsCol.doc('tx_cf_1').get()).exists;
        const deletedDebtExists = (await debtsCol.doc('d_cf_1').get()).exists;
        const marvenAfterDelete = (await contactsCol.doc('c_marven').get()).data();
        const marvenAccAfterDelete = (await accountsCol.doc('acc_marven').get()).data();
        const deleteFallbackOk =
            !deletedTxExists &&
            !deletedDebtExists &&
            marvenAfterDelete?.currentBalance === 0 &&
            marvenAccAfterDelete?.balance === 1000;

        const passed = blockedType && blockedAccount && blockedAmount && metadataAllowed && noFuzzyAccountAttached && deleteFallbackOk;
        results.push({
            name: 'AGE-65: Contact-funded expense safe-update guard, zero fuzzy account attachment, & paidByContactId delete reversal fallback',
            passed,
            details: passed
                ? 'Verified type/accountId/amount blocked, metadata/category/date allowed with zero fuzzy accountId/account or balance mutation, and delete reversal credits contact via paidByContactId fallback'
                : `blockedType=${blockedType}, blockedAccount=${blockedAccount}, blockedAmount=${blockedAmount}, metadataAllowed=${metadataAllowed}, noFuzzyAccountAttached=${noFuzzyAccountAttached} (accountId=${String(updatedTx?.accountId)}, account=${String(updatedTx?.account)}, accBal=${String(marvenAccAfterUpdate?.balance)}), deleteFallbackOk=${deleteFallbackOk}`
        });
    } catch (err) {
        results.push({
            name: 'AGE-65: Contact-funded expense safe-update guard & paidByContactId delete reversal fallback',
            passed: false,
            details: `Exception: ${String(err)}`
        });
    } finally {
        resetTxDbForTesting();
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
