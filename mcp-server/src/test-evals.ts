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
import { createTzDate } from './analytics/timeframes.js';

const FIRESTORE_BATCH_LIMIT = 450;

/**
 * @purpose Dedicated emulator-only user ID permitted for automated eval subcollection wipes.
 */
export const ALLOWED_EVAL_WIPE_UID = 'eval-test-user-001';

/**
 * @purpose All 12 user-scoped Firestore subcollections reset between V2 evaluation runs.
 */
export const EVAL_USER_SUBCOLLECTIONS = [
    'accounts',
    'categories',
    'transactions',
    'contacts',
    'debt_records',
    'debt_payments',
    'subscription_pools',
    'escrow_entries',
    'investment_categories',
    'investments',
    'investment_logs',
    'staged_actions'
] as const;

/**
 * @purpose Guards against wiping non-emulator Firestore instances or non-eval user accounts.
 * @invariant Throws unless FIRESTORE_EMULATOR_HOST is non-empty AND userId equals ALLOWED_EVAL_WIPE_UID.
 */
export function assertEmulatorSafeToWipe(userId: string, env: NodeJS.ProcessEnv = process.env): void {
    if (!env.FIRESTORE_EMULATOR_HOST?.trim()) {
        throw new Error('Refusing to wipe eval fixtures outside Firebase Emulators (FIRESTORE_EMULATOR_HOST must be set).');
    }
    if (userId !== ALLOWED_EVAL_WIPE_UID) {
        throw new Error(`Refusing to wipe fixtures for '${userId}': only '${ALLOWED_EVAL_WIPE_UID}' may be wiped.`);
    }
}

/**
 * @purpose Deletes all documents across all 12 eval user subcollections in <=450-op Firestore batches.
 * @invariant Verifies FIRESTORE_EMULATOR_HOST and adminDb._settings.ssl === false before deleting any documents.
 * @sideEffects Mutates emulator Firestore subcollections under users/{userId}.
 */
export async function wipeEvalUserSubcollections(
    userId: string,
    db: FirebaseFirestore.Firestore = adminDb,
    env: NodeJS.ProcessEnv = process.env
): Promise<number> {
    assertEmulatorSafeToWipe(userId, env);
    if (db === adminDb) {
        const settings = (db as unknown as { _settings?: { ssl?: boolean } })._settings;
        if (settings?.ssl !== false) {
            throw new Error('Refusing to wipe eval fixtures: adminDb is not bound to the Firestore emulator (ssl !== false).');
        }
    }
    const userDocRef = db.collection('users').doc(userId);
    const refsToDelete: FirebaseFirestore.DocumentReference[] = [];

    for (const subcollection of EVAL_USER_SUBCOLLECTIONS) {
        const snap = await userDocRef.collection(subcollection).get();
        for (const doc of snap.docs) {
            refsToDelete.push(doc.ref);
        }
    }

    for (let i = 0; i < refsToDelete.length; i += FIRESTORE_BATCH_LIMIT) {
        const batch = db.batch();
        const chunk = refsToDelete.slice(i, i + FIRESTORE_BATCH_LIMIT);
        for (const ref of chunk) {
            batch.delete(ref);
        }
        await batch.commit();
    }

    return refsToDelete.length;
}

/**
 * @purpose Builds the deterministic V2 evaluation fixture dataset preserving V1 IDs and Leaf-Account Default invariants.
 * @invariant Group headers (isGroupHeader: true) always set isDefault: false; acc_bpi_personal is the sole default leaf.
 */
export function buildV2EvalFixtures(userId: string, now: Timestamp = Timestamp.now()) {
    const accounts = [
        { id: 'acc_bpi_group', userId, name: 'BPI', type: 'bank', class: 'asset', balance: 0, isGroupHeader: true, isDefault: false, color: '#58A6FF', updatedAt: now },
        { id: 'acc_bpi_personal', userId, name: 'Personal', parentAccountId: 'acc_bpi_group', type: 'bank', class: 'asset', balance: 25000, isGroupHeader: false, isDefault: true, color: '#58A6FF', updatedAt: now },
        { id: 'acc_bpi_savings', userId, name: 'Savings', parentAccountId: 'acc_bpi_group', type: 'bank', class: 'asset', balance: 15000, isGroupHeader: false, isDefault: false, color: '#58A6FF', updatedAt: now },
        { id: 'acc_gcash', userId, name: 'GCash', type: 'wallet', class: 'asset', balance: 5000, isGroupHeader: false, isDefault: false, color: '#39C5CF', updatedAt: now },
        { id: 'acc_maya', userId, name: 'Maya', type: 'wallet', class: 'asset', balance: 10000, isGroupHeader: false, isDefault: false, color: '#BC8CFF', updatedAt: now },
        { id: 'acc_cash', userId, name: 'Cash on Hand', type: 'cash', class: 'asset', balance: 2000, isGroupHeader: false, isDefault: false, color: '#3FB950', updatedAt: now },
        { id: 'acc_bpi_cc', userId, name: 'BPI Amore Visa', type: 'credit', class: 'liability', balance: 4500, creditLimit: 100000, statementClosingDay: 15, paymentDueDay: 5, isGroupHeader: false, isDefault: false, color: '#F85149', updatedAt: now },
        { id: 'acc_empty_group', userId, name: 'Empty Vault Group', type: 'bank', class: 'asset', balance: 0, isGroupHeader: true, isDefault: false, color: '#8B949E', updatedAt: now }
    ];

    const categories = [
        { id: 'cat_food', userId, name: 'Food & Dining', type: 'expense', updatedAt: now },
        { id: 'cat_transpo', userId, name: 'Transportation', type: 'expense', updatedAt: now },
        { id: 'cat_util', userId, name: 'Utilities & Bills', type: 'expense', updatedAt: now },
        { id: 'cat_income', userId, name: 'Salary / Income', type: 'income', updatedAt: now },
        { id: 'cat_subs', userId, name: 'Subscriptions', type: 'expense', updatedAt: now },
        { id: 'cat_food_coffee', userId, name: 'Coffee & Cafes', type: 'expense', parentCategoryId: 'cat_food', updatedAt: now },
        { id: 'cat_food_groceries', userId, name: 'Groceries', type: 'expense', parentCategoryId: 'cat_food', updatedAt: now }
    ];

    const contacts = [
        { id: 'sarah_chen', userId, name: 'Sarah Chen', currentBalance: 1000, updatedAt: now },
        { id: 'marco_reyes', userId, name: 'Marco Reyes', currentBalance: -1500, updatedAt: now },
        { id: 'elena_cruz', userId, name: 'Elena Cruz', currentBalance: 0, updatedAt: now }
    ];

    const debt_records = [
        { id: 'debt-sample-01', userId, contactId: 'sarah_chen', contactName: 'Sarah Chen', type: 'receivable', amount: 1000, amountSettled: 0, remainingAmount: 1000, status: 'pending', updatedAt: now },
        { id: 'debt-sample-02', userId, contactId: 'marco_reyes', contactName: 'Marco Reyes', type: 'payable', amount: 1500, amountSettled: 0, remainingAmount: 1500, status: 'pending', updatedAt: now },
        { id: 'debt-settled-01', userId, contactId: 'elena_cruz', contactName: 'Elena Cruz', type: 'receivable', amount: 800, amountSettled: 800, remainingAmount: 0, status: 'settled', updatedAt: now },
        { id: 'debt-split-unsettled-01', userId, contactId: 'sarah_chen', contactName: 'Sarah Chen', type: 'receivable', amount: 300, amountSettled: 0, remainingAmount: 300, status: 'pending', isSplitItem: true, transactionId: 'tx-split-receivable-01', accountId: 'acc_maya', accountName: 'Maya', updatedAt: now }
    ];

    const transactions = [
        { id: 'tx-sample-01', userId, amount: 350, type: 'expense', category: 'Food & Dining', categoryId: 'cat_food', account: 'GCash', accountId: 'acc_gcash', date: now, notes: 'Sample dinner', updatedAt: now },
        { id: 'tx-sample-02', userId, amount: 200, type: 'expense', category: 'Transportation', categoryId: 'cat_transpo', account: 'GCash', accountId: 'acc_gcash', date: now, notes: 'Sample taxi', updatedAt: now },
        {
            id: 'tx-split-01',
            userId,
            amount: 950,
            type: 'expense',
            category: 'Groceries',
            categoryId: 'cat_food_groceries',
            account: 'BPI - Personal',
            accountId: 'acc_bpi_personal',
            merchant: 'Shopwise',
            date: now,
            itemizedBreakdown: [
                { name: 'Groceries', price: 650, proratedTotal: 650, category: 'Groceries', categoryId: 'cat_food_groceries' },
                { name: 'Utilities & Bills', price: 300, proratedTotal: 300, category: 'Utilities & Bills', categoryId: 'cat_util' }
            ],
            updatedAt: now
        },
        { id: 'tx-cc-01', userId, amount: 1200, type: 'expense', category: 'Coffee & Cafes', categoryId: 'cat_food_coffee', account: 'BPI Amore Visa', accountId: 'acc_bpi_cc', merchant: 'Starbucks', date: now, updatedAt: now },
        { id: 'tx-debt-settled-01', userId, amount: 800, type: 'expense', category: 'Debt / Receivable', account: 'Maya', accountId: 'acc_maya', debtRecordId: 'debt-settled-01', debtType: 'receivable', contactId: 'elena_cruz', contactName: 'Elena Cruz', date: now, updatedAt: now },
        {
            id: 'tx-split-receivable-01',
            userId,
            amount: 900,
            type: 'expense',
            category: 'Food & Dining',
            categoryId: 'cat_food',
            account: 'Maya',
            accountId: 'acc_maya',
            merchant: 'Wildflour',
            date: now,
            linkedDebtRecordIds: ['debt-split-unsettled-01'],
            categorySplits: [
                { category: 'Food & Dining', categoryId: 'cat_food', amount: 600 },
                { category: 'Debt / Receivable', amount: 300, isReceivable: true, contactId: 'sarah_chen', contactName: 'Sarah Chen', debtRecordId: 'debt-split-unsettled-01' }
            ],
            updatedAt: now
        },
        { id: 'tx-transfer-parent-01', userId, amount: 1000, type: 'transfer', category: 'Transfer', account: 'Maya', accountId: 'acc_maya', toAccount: 'BPI - Savings', toAccountId: 'acc_bpi_savings', feeTransactionId: 'tx-transfer-fee-01', feeAmount: 15, feeCategory: 'Transaction Fees', date: now, updatedAt: now },
        { id: 'tx-transfer-fee-01', userId, amount: 15, type: 'expense', category: 'Transaction Fees', account: 'Maya', accountId: 'acc_maya', transferFeeParentId: 'tx-transfer-parent-01', transferLegRole: 'fee', date: now, updatedAt: now },
        { id: 'tx-escrow-consumed-01', userId, amount: 128, type: 'income', category: 'Subscription Escrow', account: 'BPI - Personal', accountId: 'acc_bpi_personal', contactId: 'elena_cruz', escrowPoolId: 'pool-yt-family', escrowEntryId: 'escrow-dep-consumed-01', escrowEntryType: 'deposit', date: now, updatedAt: now },
        { id: 'tx-old-march-01', userId, amount: 420, type: 'expense', category: 'Food & Dining', categoryId: 'cat_food', account: 'Cash on Hand', accountId: 'acc_cash', merchant: 'Ramen Nagi', date: Timestamp.fromDate(createTzDate(2026, 3, 15, 12, 0, 0, 0, 'Asia/Manila')), updatedAt: now }
    ];

    const subscription_pools = [
        {
            id: 'pool-yt-family',
            userId,
            name: 'YouTube Premium Family',
            monthlyCost: 384,
            hostMonthlyShare: 64,
            defaultAccountId: 'acc_bpi_personal',
            defaultCategoryId: 'cat_subs',
            members: [
                { contactId: 'sarah_chen', contactName: 'Sarah Chen', monthlyShare: 64, escrowBalance: 192 },
                { contactId: 'elena_cruz', contactName: 'Elena Cruz', monthlyShare: 64, escrowBalance: 64 }
            ],
            totalEscrowBalance: 256,
            updatedAt: now
        }
    ];

    const escrow_entries = [
        {
            id: 'escrow-dep-consumed-01',
            userId,
            poolId: 'pool-yt-family',
            type: 'deposit',
            amount: 128,
            contactId: 'elena_cruz',
            contactName: 'Elena Cruz',
            accountId: 'acc_bpi_personal',
            transactionId: 'tx-escrow-consumed-01',
            date: now,
            updatedAt: now
        }
    ];

    const investment_categories = [
        { id: 'inv-cat-mp2', userId, name: 'Government Savings', updatedAt: now }
    ];

    const investments = [
        { id: 'inv-mp2-01', userId, name: 'Pag-IBIG MP2', categoryId: 'inv-cat-mp2', totalInvested: 50000, currentValue: 53500, updatedAt: now }
    ];

    const investment_logs = [
        { id: 'inv-log-01', userId, investmentId: 'inv-mp2-01', type: 'contribution', amount: 50000, sourceAccountId: 'acc_bpi_personal', date: now, updatedAt: now }
    ];

    return {
        accounts,
        categories,
        contacts,
        debt_records,
        transactions,
        subscription_pools,
        escrow_entries,
        investment_categories,
        investments,
        investment_logs
    };
}

/**
 * @purpose Wipes (when enabled) and seeds V2 evaluation fixtures into Firestore using <=450-op batches.
 * @invariant Refuses seeding if any group header account is marked isDefault: true.
 */
async function ensureEvalUserFixtures(userId: string, evalConfig: EvalConfig) {
    if (evalConfig.resetFixturesPerRun !== false) {
        const wipedCount = await wipeEvalUserSubcollections(userId);
        console.log(`[Fixtures] Wiped ${wipedCount} emulator document(s) for '${userId}'.`);
    }

    const fixtures = buildV2EvalFixtures(userId);
    if (fixtures.accounts.some(a => a.isGroupHeader && a.isDefault)) {
        throw new Error('Leaf-Account Default invariant violated: group header account cannot have isDefault: true');
    }

    const userDocRef = adminDb.collection('users').doc(userId);
    const writes: Array<{ ref: FirebaseFirestore.DocumentReference; data: Record<string, unknown> }> = [];

    for (const [subcollection, docs] of Object.entries(fixtures)) {
        const colRef = userDocRef.collection(subcollection);
        for (const doc of docs) {
            writes.push({ ref: colRef.doc(doc.id), data: doc });
        }
    }

    for (let i = 0; i < writes.length; i += FIRESTORE_BATCH_LIMIT) {
        const batch = adminDb.batch();
        for (const item of writes.slice(i, i + FIRESTORE_BATCH_LIMIT)) {
            batch.set(item.ref, item.data, { merge: true });
        }
        await batch.commit();
    }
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
    expected_firestore_state?: FirestoreStateAssertion[];
}

/**
 * @purpose Assertion rule verifying post-turn Firestore document existence, counts, and field values.
 */
export interface FirestoreStateAssertion {
    collection: string;
    docId?: string;
    where?: Record<string, unknown>;
    exists?: boolean;
    minCount?: number;
    maxCount?: number;
    fields?: Record<string, unknown>;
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
    fixtureVersion?: string;
    resetFixturesPerRun?: boolean;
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
    suitesDir: 'evals/suites',
    fixtureVersion: 'v2',
    resetFixturesPerRun: true
};

/**
 * @purpose Type guard verifying a runtime value is a non-null, non-array plain object.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MATCH_OPERATORS = new Set(['$contains', '$icontains', '$gt', '$gte', '$lt', '$lte', '$approx', '$oneOf', '$exists']);

/**
 * @purpose Evaluates a `$`-operator predicate object against an actual runtime value.
 */
function evaluateOperatorObject(
    actual: unknown,
    expectedOps: Record<string, unknown>,
    pathLabel: string
): { matched: boolean; mismatch?: string } {
    for (const [op, opVal] of Object.entries(expectedOps)) {
        switch (op) {
            case '$contains': {
                const ok = typeof actual === 'string'
                    ? actual.includes(String(opVal))
                    : Array.isArray(actual) && actual.some(item => Object.is(item, opVal));
                if (!ok) return { matched: false, mismatch: `${pathLabel}: expected to contain ${JSON.stringify(opVal)}, got ${JSON.stringify(actual)}` };
                break;
            }
            case '$icontains': {
                const ok = typeof actual === 'string' && actual.toLowerCase().includes(String(opVal).toLowerCase());
                if (!ok) return { matched: false, mismatch: `${pathLabel}: expected case-insensitive substring ${JSON.stringify(opVal)}, got ${JSON.stringify(actual)}` };
                break;
            }
            case '$gt':
                if (typeof actual !== 'number' || !(actual > Number(opVal))) {
                    return { matched: false, mismatch: `${pathLabel}: expected > ${opVal}, got ${JSON.stringify(actual)}` };
                }
                break;
            case '$gte':
                if (typeof actual !== 'number' || !(actual >= Number(opVal))) {
                    return { matched: false, mismatch: `${pathLabel}: expected >= ${opVal}, got ${JSON.stringify(actual)}` };
                }
                break;
            case '$lt':
                if (typeof actual !== 'number' || !(actual < Number(opVal))) {
                    return { matched: false, mismatch: `${pathLabel}: expected < ${opVal}, got ${JSON.stringify(actual)}` };
                }
                break;
            case '$lte':
                if (typeof actual !== 'number' || !(actual <= Number(opVal))) {
                    return { matched: false, mismatch: `${pathLabel}: expected <= ${opVal}, got ${JSON.stringify(actual)}` };
                }
                break;
            case '$approx': {
                const spec = opVal as { value: number; tolerance?: number };
                const tol = spec?.tolerance ?? 0.01;
                if (typeof actual !== 'number' || !Number.isFinite(actual) || Math.abs(actual - Number(spec?.value)) > tol) {
                    return { matched: false, mismatch: `${pathLabel}: expected ${spec?.value} ± ${tol}, got ${JSON.stringify(actual)}` };
                }
                break;
            }
            case '$oneOf':
                if (!Array.isArray(opVal) || !opVal.some(candidate => Object.is(actual, candidate))) {
                    return { matched: false, mismatch: `${pathLabel}: expected one of ${JSON.stringify(opVal)}, got ${JSON.stringify(actual)}` };
                }
                break;
            case '$exists': {
                const shouldExist = Boolean(opVal);
                const exists = actual !== undefined && actual !== null;
                if (exists !== shouldExist) {
                    return { matched: false, mismatch: `${pathLabel}: expected exists=${shouldExist}, got ${JSON.stringify(actual)}` };
                }
                break;
            }
            default:
                return { matched: false, mismatch: `${pathLabel}: unsupported operator '${op}'` };
        }
    }
    return { matched: true };
}

/**
 * @purpose Performs deep/partial matching of tool arguments or Firestore documents against expected subsets,
 *          order-independent distinct-element arrays, and `$`-prefixed comparison operators.
 */
export function matchesExpectedArgs(
    actual: unknown,
    expected: unknown,
    pathPrefix: string = ''
): { matched: boolean; mismatch?: string } {
    const label = pathPrefix || 'root';

    if (isPlainObject(expected)) {
        const keys = Object.keys(expected);
        if (keys.length > 0 && keys.every(k => k.startsWith('$') && MATCH_OPERATORS.has(k))) {
            return evaluateOperatorObject(actual, expected, label);
        }

        if (!isPlainObject(actual)) {
            return { matched: false, mismatch: `${label}: expected object, got ${JSON.stringify(actual)}` };
        }

        for (const [k, expVal] of Object.entries(expected)) {
            const childPath = pathPrefix ? `${pathPrefix}.${k}` : k;
            const res = matchesExpectedArgs(actual[k], expVal, childPath);
            if (!res.matched) return res;
        }
        return { matched: true };
    }

    if (Array.isArray(expected)) {
        if (!Array.isArray(actual)) {
            return { matched: false, mismatch: `${label}: expected array, got ${JSON.stringify(actual)}` };
        }
        if (actual.length < expected.length) {
            return { matched: false, mismatch: `${label}: expected at least ${expected.length} item(s), got ${actual.length}` };
        }

        const used = new Array<boolean>(actual.length).fill(false);
        const matchFrom = (expIdx: number): boolean => {
            if (expIdx === expected.length) return true;
            for (let actIdx = 0; actIdx < actual.length; actIdx++) {
                if (used[actIdx]) continue;
                if (matchesExpectedArgs(actual[actIdx], expected[expIdx], `${label}[${expIdx}]`).matched) {
                    used[actIdx] = true;
                    if (matchFrom(expIdx + 1)) return true;
                    used[actIdx] = false;
                }
            }
            return false;
        };

        if (!matchFrom(0)) {
            return { matched: false, mismatch: `${label}: array elements did not satisfy expected subset ${JSON.stringify(expected)}` };
        }
        return { matched: true };
    }

    if (!Object.is(actual, expected)) {
        return { matched: false, mismatch: `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}` };
    }

    return { matched: true };
}

/**
 * @purpose Verifies post-turn Firestore document state against an array of docId or collection-scan assertions.
 */
export async function verifyFirestoreState(
    userId: string,
    assertions: FirestoreStateAssertion[],
    db: FirebaseFirestore.Firestore = adminDb
): Promise<{ passed: boolean; failureReason?: string }> {
    const userRef = db.collection('users').doc(userId);

    for (const assertion of assertions) {
        const colRef = userRef.collection(assertion.collection);

        if (assertion.docId) {
            const snap = await colRef.doc(assertion.docId).get();
            if (assertion.exists === false) {
                if (snap.exists) {
                    return { passed: false, failureReason: `Firestore assertion failed: expected ${assertion.collection}/${assertion.docId} not to exist` };
                }
                continue;
            }
            if (!snap.exists) {
                return { passed: false, failureReason: `Firestore assertion failed: missing ${assertion.collection}/${assertion.docId}` };
            }
            if (assertion.fields) {
                const fieldMatch = matchesExpectedArgs(snap.data() || {}, assertion.fields, `${assertion.collection}/${assertion.docId}`);
                if (!fieldMatch.matched) {
                    return { passed: false, failureReason: `Firestore field mismatch: ${fieldMatch.mismatch}` };
                }
            }
            continue;
        }

        const snap = await colRef.get();
        const matchingDocs = snap.docs.filter(doc =>
            assertion.where ? matchesExpectedArgs(doc.data() || {}, assertion.where).matched : true
        );

        if (assertion.exists === false) {
            if (matchingDocs.length > 0) {
                return { passed: false, failureReason: `Firestore assertion failed: expected 0 matching docs in ${assertion.collection}, found ${matchingDocs.length}` };
            }
            continue;
        }

        const minCount = assertion.minCount ?? (assertion.maxCount === undefined ? 1 : 0);
        if (matchingDocs.length < minCount) {
            return { passed: false, failureReason: `Firestore assertion failed: ${assertion.collection} matched ${matchingDocs.length} doc(s), expected >= ${minCount}` };
        }
        if (assertion.maxCount !== undefined && matchingDocs.length > assertion.maxCount) {
            return { passed: false, failureReason: `Firestore assertion failed: ${assertion.collection} matched ${matchingDocs.length} doc(s), expected <= ${assertion.maxCount}` };
        }
        if (assertion.fields) {
            const hasFieldMatch = matchingDocs.some(doc => matchesExpectedArgs(doc.data() || {}, assertion.fields!).matched);
            if (!hasFieldMatch) {
                return { passed: false, failureReason: `Firestore assertion failed: no doc in ${assertion.collection} satisfied expected fields` };
            }
        }
    }

    return { passed: true };
}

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
    await ensureEvalUserFixtures(testUserId, evalConfig);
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

            // 3. Verify Expected Tool Arguments (expected_args) across ALL calls to expected_tool
            if (passed && testCase.expected_args && testCase.expected_tool) {
                const matchingCalls = (chatResult.toolCalls || []).filter(c => c.name === testCase.expected_tool);
                if (matchingCalls.length === 0) {
                    passed = false;
                    failureReason = `Expected tool '${testCase.expected_tool}' was not found in captured toolCalls to verify arguments.`;
                } else {
                    let anyMatched = false;
                    let lastMismatch = 'Argument mismatch';
                    for (const call of matchingCalls) {
                        const matchRes = matchesExpectedArgs(call.args || {}, testCase.expected_args);
                        if (matchRes.matched) {
                            anyMatched = true;
                            break;
                        }
                        if (matchRes.mismatch) {
                            lastMismatch = matchRes.mismatch;
                        }
                    }
                    if (!anyMatched) {
                        passed = false;
                        failureReason = `Tool '${testCase.expected_tool}' argument mismatch (${lastMismatch})`;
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

            // 6. Verify Post-Turn Firestore State Assertions (if specified)
            if (passed && testCase.expected_firestore_state && testCase.expected_firestore_state.length > 0) {
                const stateCheck = await verifyFirestoreState(testUserId, testCase.expected_firestore_state);
                if (!stateCheck.passed) {
                    passed = false;
                    failureReason = stateCheck.failureReason || 'Firestore state verification failed.';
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

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    runModularEvaluationSuite().catch(err => {
        console.error('Fatal error running evaluation suite:', err);
        process.exit(1);
    });
}
