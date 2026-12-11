/**
 * @purpose Idempotent, dry-run-first Firestore REST backfill & invariant verifier for AGE-61
 *          (13 ledger documents + 1 category typo fix across UID_NWS7 and UID_LALR in meowie-accounts-b85ee),
 *          unlocking deletion of legacy_linked (L2), LEGACY_VALUATION_NO_PREVIOUS,
 *          revertLegacySettlement, and LEGACY_SETTLED_DEBT_NO_PAYMENTS.
 *
 * @primitive Age61BackfillPlan (Domain: EXP)
 * @invariant 1. Default mode is strictly read-only (--dry-run): zero HTTP writes unless --apply is passed.
 * @invariant 2. Prod write hard lock: --prod --apply without --confirm-prod exits with code 2 before any HTTP write.
 * @invariant 3. Concurrency & raw type safety: patch uses currentDocument.updateTime, create uses currentDocument.exists=false,
 *               and untouched itemizedBreakdown fields retain their original Firestore REST value types.
 * @sideEffects In --dry-run / --verify mode: HTTP GET only. In --apply mode: HTTP POST :commit writes to Firestore REST API.
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/**
 * @purpose Canonical Firebase/Firestore production project ID targeted by the AGE-61 backfill.
 */
export const PROD_PROJECT_ID = 'meowie-accounts-b85ee';

/**
 * @purpose Primary production user UID (`NWs7`) owning the 12 ledger documents targeted by AGE-61.
 */
export const UID_NWS7 = 'NWs7K26a9SMhHWfkkQTqZoyl22O2';

/**
 * @purpose Secondary production user UID (`lALr`) owning the operating tx and Food & Dining typo category targeted by AGE-61.
 */
export const UID_LALR = 'lALrrmY3tnfttKqwwvsAKCkFzol2';

/**
 * @purpose Exact 5 settled debt_records IDs for UID_NWS7 missing granular debt_payments documents.
 */
export const BACKFILL_SETTLED_DEBT_IDS = [
    'OsdW4yWL7FzcB3JS88fN',
    'U0zqwHQwIJTzG3vd7Mpi',
    'WoAoNZdGrMldzTIKIs5x',
    'rNXuZ3aRE0CpR2qNOTpK',
    's9JA3T1ymKjB0iEIAkce'
];

const TARGET_UIDS = [UID_NWS7, UID_LALR];
const TARGET_COLLECTIONS = [
    'investment_logs',
    'transactions',
    'debt_records',
    'debt_payments',
    'categories'
];

const SYNTHETIC_CATEGORIES = new Set([
    'transfer',
    'debt / receivable',
    'debt repayment',
    'account receivable',
    'investments',
    'subscription escrow',
    'split expense',
    'split income',
    'transaction fees',
    'dividends',
    'general expense',
    'general revenue',
    'salary / income'
]);

/**
 * @purpose Decodes a single Firestore REST typed value into a plain JavaScript value for diffing and inspection.
 */
function decodeFirestoreValue(val) {
    if (!val || typeof val !== 'object') return undefined;
    if ('stringValue' in val) return val.stringValue;
    if ('booleanValue' in val) return val.booleanValue;
    if ('nullValue' in val) return null;
    if ('integerValue' in val) return Number(val.integerValue);
    if ('doubleValue' in val) return Number(val.doubleValue);
    if ('timestampValue' in val) return val.timestampValue;
    if ('referenceValue' in val) return val.referenceValue;
    if ('bytesValue' in val) return val.bytesValue;
    if ('geoPointValue' in val) return val.geoPointValue;
    if ('arrayValue' in val) {
        const items = val.arrayValue?.values || [];
        return items.map(decodeFirestoreValue);
    }
    if ('mapValue' in val) {
        return decodeFirestoreFields(val.mapValue?.fields || {});
    }
    return undefined;
}

/**
 * @purpose Decodes a Firestore REST `fields` dictionary into a plain JavaScript object.
 */
export function decodeFirestoreFields(fields) {
    if (!fields || typeof fields !== 'object') return {};
    const out = {};
    for (const [k, v] of Object.entries(fields)) {
        const decoded = decodeFirestoreValue(v);
        if (decoded !== undefined) {
            out[k] = decoded;
        }
    }
    return out;
}

/**
 * @purpose Extracts the bare document ID from a raw Firestore document record or path.
 */
function getDocId(rawDoc) {
    if (rawDoc?.id) return rawDoc.id;
    if (typeof rawDoc?.name === 'string') {
        const parts = rawDoc.name.split('/');
        return parts[parts.length - 1] || '';
    }
    return '';
}

/**
 * @purpose Normalizes a collection input (Array or Map) into a Map keyed by document ID.
 */
function toDocMap(collectionInput) {
    const map = new Map();
    if (!collectionInput) return map;
    if (collectionInput instanceof Map) {
        for (const [k, v] of collectionInput.entries()) {
            const id = k || getDocId(v);
            if (id) map.set(id, v);
        }
        return map;
    }
    if (Array.isArray(collectionInput)) {
        for (const item of collectionInput) {
            const id = getDocId(item);
            if (id) map.set(id, item);
        }
    }
    return map;
}

/**
 * @purpose Safely parses an ISO timestamp or Date string into epoch milliseconds, returning null if invalid.
 */
function parseTimeMs(val) {
    if (typeof val !== 'string' || !val.trim()) return null;
    const ms = Date.parse(val);
    return Number.isFinite(ms) ? ms : null;
}

/**
 * @purpose Computes a human-readable projected `after` object from `before`, `fieldPaths`, and `restFields`.
 */
function buildProjectedAfter(before, fieldPaths, restFields) {
    const after = structuredClone(before);
    for (const fp of fieldPaths) {
        if (Object.prototype.hasOwnProperty.call(restFields, fp)) {
            after[fp] = decodeFirestoreValue(restFields[fp]);
        } else {
            delete after[fp];
        }
    }
    return after;
}

/**
 * @purpose Plans a single deterministic document patch, emitting `noop` when current fields already match desired state.
 */
function buildPatchMutation({ id, uid, collection, docId, rawDoc, updates, deletes = [], reason, isAlreadyAligned }) {
    const before = decodeFirestoreFields(rawDoc.fields || {});
    if (isAlreadyAligned(before, rawDoc)) {
        return {
            id,
            uid,
            collection,
            docId,
            op: 'noop',
            updateTime: rawDoc.updateTime,
            fieldPaths: [],
            restFields: {},
            before,
            after: structuredClone(before),
            reason
        };
    }

    const restFields = {};
    const fieldPaths = [];
    for (const [k, restVal] of Object.entries(updates)) {
        fieldPaths.push(k);
        restFields[k] = restVal;
    }
    for (const delKey of deletes) {
        if (Object.prototype.hasOwnProperty.call(rawDoc.fields || {}, delKey)) {
            fieldPaths.push(delKey);
        }
    }

    return {
        id,
        uid,
        collection,
        docId,
        op: 'patch',
        updateTime: rawDoc.updateTime,
        fieldPaths,
        restFields,
        before,
        after: buildProjectedAfter(before, fieldPaths, restFields),
        reason
    };
}

/**
 * @purpose Pure planner computing the exact 14 AGE-61 Firestore mutations (13 ledger docs + 1 category typo fix)
 *          with field-level invariants and full idempotency (`noop` when already backfilled).
 *
 * @primitive PlannedMutation (Domain: EXP)
 * @invariant Never modifies account balances or creates Home transactions; returns deterministic 14-item plan.
 * @sideEffects Pure calculation; zero network or database writes.
 */
export function planAge61Backfill(snapshot) {
    const nws7 = snapshot?.[UID_NWS7] || {};
    const lalr = snapshot?.[UID_LALR] || {};

    const nws7Logs = toDocMap(nws7.investment_logs);
    const nws7Txs = toDocMap(nws7.transactions);
    const nws7Debts = toDocMap(nws7.debt_records);
    const nws7Payments = toDocMap(nws7.debt_payments);
    const lalrTxs = toDocMap(lalr.transactions);
    const lalrCats = toDocMap(lalr.categories);

    const mutations = [];

    // 1. NWs7 investment_logs/6hVo3q5179xmvdr6DM5r -> holding_only + preserve 'Originally GSave' note
    const rawLog1 = nws7Logs.get('6hVo3q5179xmvdr6DM5r');
    if (!rawLog1) throw new Error('Missing required doc NWs7/investment_logs/6hVo3q5179xmvdr6DM5r');
    const log1 = decodeFirestoreFields(rawLog1.fields);
    if (log1.type !== 'contribution' || Math.abs((log1.amount ?? 0) - 67) >= 0.005 || log1.transactionId) {
        throw new Error(`Guard failed on 6hVo3q5179xmvdr6DM5r: type=${log1.type}, amount=${log1.amount}, transactionId=${log1.transactionId}`);
    }
    const rawNote1 = typeof log1.note === 'string' ? log1.note.trim() : '';
    const nextNote1 = rawNote1.includes('Originally GSave')
        ? log1.note
        : rawNote1
            ? `${rawNote1} (Originally GSave)`
            : 'Originally GSave';
    mutations.push(buildPatchMutation({
        id: '1-nws7-log-6hVo-unlinked',
        uid: UID_NWS7,
        collection: 'investment_logs',
        docId: '6hVo3q5179xmvdr6DM5r',
        rawDoc: rawLog1,
        updates: { note: { stringValue: nextNote1 } },
        deletes: ['sourceAccountId', 'sourceAccountName'],
        reason: 'Convert legacy test contribution 6hVo to holding_only without altering GSave balance',
        isAlreadyAligned: (b) =>
            b.sourceAccountId === undefined &&
            b.sourceAccountName === undefined &&
            typeof b.note === 'string' &&
            b.note.includes('Originally GSave')
    }));

    // 2. NWs7 investment_logs/nnCy3rv61IWXdqrkePAb -> wire principal + fee tx IDs
    const rawLog2 = nws7Logs.get('nnCy3rv61IWXdqrkePAb');
    if (!rawLog2) throw new Error('Missing required doc NWs7/investment_logs/nnCy3rv61IWXdqrkePAb');
    const log2 = decodeFirestoreFields(rawLog2.fields);
    if (log2.type !== 'contribution' || Math.abs((log2.amount ?? 0) - 6965) >= 0.005 || Math.abs((log2.fee ?? 0) - 35) >= 0.005) {
        throw new Error(`Guard failed on nnCy3rv61IWXdqrkePAb: type=${log2.type}, amount=${log2.amount}, fee=${log2.fee}`);
    }
    if (!log2.holdingId) throw new Error('Missing holdingId on nnCy3rv61IWXdqrkePAb');
    const log2HoldingName = log2.holdingName || 'Bitcoin';
    mutations.push(buildPatchMutation({
        id: '2-nws7-log-nnCy-links',
        uid: UID_NWS7,
        collection: 'investment_logs',
        docId: 'nnCy3rv61IWXdqrkePAb',
        rawDoc: rawLog2,
        updates: {
            transactionId: { stringValue: '7JfTaNI9sllo8IdwTbOz' },
            feeTransactionId: { stringValue: 'ROadOaoDqLbU6YHs69ee' }
        },
        reason: 'Wire bidirectional principal & fee transaction FKs on investment log nnCy',
        isAlreadyAligned: (b) =>
            b.transactionId === '7JfTaNI9sllo8IdwTbOz' &&
            b.feeTransactionId === 'ROadOaoDqLbU6YHs69ee'
    }));

    // 3. NWs7 transactions/7JfTaNI9sllo8IdwTbOz -> reciprocal principal FK
    const rawTx3 = nws7Txs.get('7JfTaNI9sllo8IdwTbOz');
    if (!rawTx3) throw new Error('Missing required doc NWs7/transactions/7JfTaNI9sllo8IdwTbOz');
    const tx3 = decodeFirestoreFields(rawTx3.fields);
    if (tx3.type !== 'expense' || Math.abs((tx3.amount ?? 0) - 6965) >= 0.005) {
        throw new Error(`Guard failed on 7JfTaNI9sllo8IdwTbOz: type=${tx3.type}, amount=${tx3.amount}`);
    }
    mutations.push(buildPatchMutation({
        id: '3-nws7-tx-7JfT-principal',
        uid: UID_NWS7,
        collection: 'transactions',
        docId: '7JfTaNI9sllo8IdwTbOz',
        rawDoc: rawTx3,
        updates: {
            investmentLogId: { stringValue: 'nnCy3rv61IWXdqrkePAb' },
            investmentHoldingId: { stringValue: log2.holdingId },
            investmentHoldingName: { stringValue: log2HoldingName },
            investmentEventType: { stringValue: 'contribution' },
            investmentLegRole: { stringValue: 'principal' }
        },
        reason: 'Wire reciprocal principal investment FKs on Home transaction 7JfT',
        isAlreadyAligned: (b) =>
            b.investmentLogId === 'nnCy3rv61IWXdqrkePAb' &&
            b.investmentHoldingId === log2.holdingId &&
            b.investmentHoldingName === log2HoldingName &&
            b.investmentEventType === 'contribution' &&
            b.investmentLegRole === 'principal'
    }));

    // 4. NWs7 transactions/ROadOaoDqLbU6YHs69ee -> reciprocal fee FK
    const rawTx4 = nws7Txs.get('ROadOaoDqLbU6YHs69ee');
    if (!rawTx4) throw new Error('Missing required doc NWs7/transactions/ROadOaoDqLbU6YHs69ee');
    const tx4 = decodeFirestoreFields(rawTx4.fields);
    if (tx4.type !== 'expense' || Math.abs((tx4.amount ?? 0) - 35) >= 0.005) {
        throw new Error(`Guard failed on ROadOaoDqLbU6YHs69ee: type=${tx4.type}, amount=${tx4.amount}`);
    }
    mutations.push(buildPatchMutation({
        id: '4-nws7-tx-ROad-fee',
        uid: UID_NWS7,
        collection: 'transactions',
        docId: 'ROadOaoDqLbU6YHs69ee',
        rawDoc: rawTx4,
        updates: {
            investmentLogId: { stringValue: 'nnCy3rv61IWXdqrkePAb' },
            investmentHoldingId: { stringValue: log2.holdingId },
            investmentHoldingName: { stringValue: log2HoldingName },
            investmentEventType: { stringValue: 'contribution' },
            investmentLegRole: { stringValue: 'fee' }
        },
        reason: 'Wire reciprocal fee investment FKs on Home transaction ROad',
        isAlreadyAligned: (b) =>
            b.investmentLogId === 'nnCy3rv61IWXdqrkePAb' &&
            b.investmentHoldingId === log2.holdingId &&
            b.investmentHoldingName === log2HoldingName &&
            b.investmentEventType === 'contribution' &&
            b.investmentLegRole === 'fee'
    }));

    // 5. NWs7 investment_logs/c5K4zxT8db1LzQVUrNxh -> wire transactionId
    const rawLog5 = nws7Logs.get('c5K4zxT8db1LzQVUrNxh');
    if (!rawLog5) throw new Error('Missing required doc NWs7/investment_logs/c5K4zxT8db1LzQVUrNxh');
    const log5 = decodeFirestoreFields(rawLog5.fields);
    if (log5.type !== 'contribution' || Math.abs((log5.amount ?? 0) - 9050) >= 0.005) {
        throw new Error(`Guard failed on c5K4zxT8db1LzQVUrNxh: type=${log5.type}, amount=${log5.amount}`);
    }
    if (!log5.holdingId) throw new Error('Missing holdingId on c5K4zxT8db1LzQVUrNxh');
    const log5HoldingName = log5.holdingName || 'Bitcoin';
    const log5RawDate = rawLog5.fields?.date?.timestampValue
        ? rawLog5.fields.date
        : { timestampValue: '2026-11-15T04:00:00Z' };
    const log5DateMs = parseTimeMs(log5RawDate.timestampValue);
    mutations.push(buildPatchMutation({
        id: '5-nws7-log-c5K4-link',
        uid: UID_NWS7,
        collection: 'investment_logs',
        docId: 'c5K4zxT8db1LzQVUrNxh',
        rawDoc: rawLog5,
        updates: {
            transactionId: { stringValue: 'Yr7CbWcH2lp3D0NNT4fY' }
        },
        reason: 'Wire bidirectional transactionId on investment log c5K4',
        isAlreadyAligned: (b) => b.transactionId === 'Yr7CbWcH2lp3D0NNT4fY'
    }));

    // 6. NWs7 transactions/Yr7CbWcH2lp3D0NNT4fY -> reciprocal FK + date align + delete invalid categoryId
    const rawTx6 = nws7Txs.get('Yr7CbWcH2lp3D0NNT4fY');
    if (!rawTx6) throw new Error('Missing required doc NWs7/transactions/Yr7CbWcH2lp3D0NNT4fY');
    const tx6 = decodeFirestoreFields(rawTx6.fields);
    if (tx6.type !== 'expense' || Math.abs((tx6.amount ?? 0) - 9050) >= 0.005) {
        throw new Error(`Guard failed on Yr7CbWcH2lp3D0NNT4fY: type=${tx6.type}, amount=${tx6.amount}`);
    }
    mutations.push(buildPatchMutation({
        id: '6-nws7-tx-Yr7C-principal',
        uid: UID_NWS7,
        collection: 'transactions',
        docId: 'Yr7CbWcH2lp3D0NNT4fY',
        rawDoc: rawTx6,
        updates: {
            investmentLogId: { stringValue: 'c5K4zxT8db1LzQVUrNxh' },
            investmentHoldingId: { stringValue: log5.holdingId },
            investmentHoldingName: { stringValue: log5HoldingName },
            investmentEventType: { stringValue: 'contribution' },
            investmentLegRole: { stringValue: 'principal' },
            date: log5RawDate
        },
        deletes: ['categoryId'],
        reason: 'Wire reciprocal investment FK, align 1-day date skew to log5.date, and clear invalid income categoryId',
        isAlreadyAligned: (b) =>
            b.investmentLogId === 'c5K4zxT8db1LzQVUrNxh' &&
            b.investmentHoldingId === log5.holdingId &&
            b.investmentHoldingName === log5HoldingName &&
            b.investmentEventType === 'contribution' &&
            b.investmentLegRole === 'principal' &&
            b.categoryId === undefined &&
            parseTimeMs(b.date) === log5DateMs
    }));

    // 7. NWs7 investment_logs/aiTT4SGd8EElyGuE4oeU -> previousCurrentValue = 435561.26
    const rawLog7 = nws7Logs.get('aiTT4SGd8EElyGuE4oeU');
    if (!rawLog7) throw new Error('Missing required doc NWs7/investment_logs/aiTT4SGd8EElyGuE4oeU');
    const log7 = decodeFirestoreFields(rawLog7.fields);
    if (log7.type !== 'valuation_update' || Math.abs((log7.amount ?? 0) - 315817.75) >= 0.005) {
        throw new Error(`Guard failed on aiTT4SGd8EElyGuE4oeU: type=${log7.type}, amount=${log7.amount}`);
    }
    mutations.push(buildPatchMutation({
        id: '7-nws7-log-aiTT-prev-val',
        uid: UID_NWS7,
        collection: 'investment_logs',
        docId: 'aiTT4SGd8EElyGuE4oeU',
        rawDoc: rawLog7,
        updates: {
            previousCurrentValue: { doubleValue: 435561.26 }
        },
        reason: 'Stamp recovered previousCurrentValue=435561.26 on valuation_update log aiTT',
        isAlreadyAligned: (b) =>
            typeof b.previousCurrentValue === 'number' &&
            Math.abs(b.previousCurrentValue - 435561.26) < 0.005
    }));

    // 8-12. NWs7 5 settled debts -> bare unlinked debt_payments/backfill-debt-pay-<debtId>
    const paymentSumByDebtId = new Map();
    for (const rawPay of nws7Payments.values()) {
        const pay = decodeFirestoreFields(rawPay.fields);
        if (pay.debtRecordId) {
            paymentSumByDebtId.set(
                pay.debtRecordId,
                (paymentSumByDebtId.get(pay.debtRecordId) || 0) + Number(pay.amount || 0)
            );
        }
    }

    BACKFILL_SETTLED_DEBT_IDS.forEach((debtId, idx) => {
        const rawDebt = nws7Debts.get(debtId);
        if (!rawDebt) throw new Error(`Missing required doc NWs7/debt_records/${debtId}`);
        const debt = decodeFirestoreFields(rawDebt.fields);
        const settledAmount = Number(debt.amountSettled || 0);
        if (settledAmount <= 0 || !debt.contactId || !rawDebt.fields?.settledAt) {
            throw new Error(`Guard failed on debt_records/${debtId}: amountSettled=${debt.amountSettled}, contactId=${debt.contactId}`);
        }

        const payDocId = `backfill-debt-pay-${debtId}`;
        const existingDoc = nws7Payments.get(payDocId);
        const existingSum = paymentSumByDebtId.get(debtId) || 0;
        const alreadyCovered = Boolean(existingDoc) || existingSum + 0.005 >= settledAmount;

        const restFields = {
            userId: { stringValue: UID_NWS7 },
            debtRecordId: { stringValue: debtId },
            contactId: { stringValue: debt.contactId },
            amount: { doubleValue: settledAmount },
            date: structuredClone(rawDebt.fields.settledAt),
            createdAt: structuredClone(rawDebt.fields.settledAt),
            note: { stringValue: 'Historical settlement backfill (AGE-61)' }
        };

        const before = existingDoc ? decodeFirestoreFields(existingDoc.fields) : null;
        const after = existingDoc ? structuredClone(before) : decodeFirestoreFields(restFields);

        mutations.push({
            id: `${8 + idx}-nws7-debt-pay-${debtId}`,
            uid: UID_NWS7,
            collection: 'debt_payments',
            docId: payDocId,
            op: alreadyCovered ? 'noop' : 'create',
            fieldPaths: alreadyCovered ? [] : Object.keys(restFields),
            restFields: alreadyCovered ? {} : restFields,
            before,
            after,
            reason: `Backfill bare unlinked debt_payments record for settled debt ${debtId}`
        });
    });

    // 13. lALr transactions/xzVDPktNtPl78hKHvtYN -> stamp categoryId + 'Food & Dining' on tx & 16 itemizedBreakdown items
    const rawTx13 = lalrTxs.get('xzVDPktNtPl78hKHvtYN');
    if (!rawTx13) throw new Error('Missing required doc lALr/transactions/xzVDPktNtPl78hKHvtYN');
    const tx13 = decodeFirestoreFields(rawTx13.fields);
    if (tx13.type !== 'expense' || Math.abs((tx13.amount ?? 0) - 7849.94) >= 0.005) {
        throw new Error(`Guard failed on xzVDPktNtPl78hKHvtYN: type=${tx13.type}, amount=${tx13.amount}`);
    }

    const rawBreakdown = rawTx13.fields?.itemizedBreakdown;
    const rawBreakdownValues = rawBreakdown?.arrayValue?.values;
    let nextBreakdownRest = null;
    let breakdownNeedsUpdate = false;

    if (Array.isArray(rawBreakdownValues)) {
        const clonedValues = rawBreakdownValues.map((itemVal) => {
            const clonedItem = structuredClone(itemVal);
            const itemFields = clonedItem?.mapValue?.fields;
            if (itemFields && !itemFields.categoryId?.stringValue?.trim()) {
                breakdownNeedsUpdate = true;
                itemFields.categoryId = { stringValue: 'K3XRRSePThCpXJquFetP' };
                itemFields.category = { stringValue: 'Food & Dining' };
            }
            return clonedItem;
        });
        nextBreakdownRest = { arrayValue: { values: clonedValues } };
    }

    const tx13Updates = {
        categoryId: { stringValue: 'K3XRRSePThCpXJquFetP' },
        category: { stringValue: 'Food & Dining' }
    };
    if (nextBreakdownRest) {
        tx13Updates.itemizedBreakdown = nextBreakdownRest;
    }

    mutations.push(buildPatchMutation({
        id: '13-lalr-tx-xzVD-category',
        uid: UID_LALR,
        collection: 'transactions',
        docId: 'xzVDPktNtPl78hKHvtYN',
        rawDoc: rawTx13,
        updates: tx13Updates,
        reason: 'Stamp Food & Dining categoryId on lALr tx xzVD and its itemizedBreakdown items while preserving raw REST types',
        isAlreadyAligned: (b) =>
            b.categoryId === 'K3XRRSePThCpXJquFetP' &&
            b.category === 'Food & Dining' &&
            !breakdownNeedsUpdate
    }));

    // 14. lALr categories/K3XRRSePThCpXJquFetP -> fix 'Food & Dinin' typo
    const rawCat14 = lalrCats.get('K3XRRSePThCpXJquFetP');
    if (!rawCat14) throw new Error('Missing required doc lALr/categories/K3XRRSePThCpXJquFetP');
    const cat14 = decodeFirestoreFields(rawCat14.fields);
    if (cat14.type !== 'expense') {
        throw new Error(`Guard failed on K3XRRSePThCpXJquFetP: type=${cat14.type}`);
    }
    mutations.push(buildPatchMutation({
        id: '14-lalr-cat-K3XR-typo',
        uid: UID_LALR,
        collection: 'categories',
        docId: 'K3XRRSePThCpXJquFetP',
        rawDoc: rawCat14,
        updates: {
            name: { stringValue: 'Food & Dining' }
        },
        reason: "Fix category name typo 'Food & Dinin' -> 'Food & Dining'",
        isAlreadyAligned: (b) => b.name === 'Food & Dining'
    }));

    return mutations;
}

/**
 * @purpose Verifies all 6 AGE-61 post-backfill data invariants across both users' 5 collections.
 *
 * @primitive Age61VerificationResult (Domain: EXP)
 * @invariant Checks: (1) no legacy_linked logs or missing feeTransactionId, (2) no unlinked Investments txs
 *            or broken log->tx FKs, (3) no valuation_update without previousCurrentValue,
 *            (4) no settled debt_records uncovered by debt_payments, (5) no operating non-synthetic tx
 *            or itemizedBreakdown item lacking same-type categoryId, (6) Food & Dining typo fixed.
 * @sideEffects Pure inspection; zero mutations.
 */
export function verifyAge61Invariants(collectionsByUid) {
    const violations = [];

    for (const uid of TARGET_UIDS) {
        const userCols = collectionsByUid?.[uid];
        if (!userCols) continue;

        const logsMap = toDocMap(userCols.investment_logs);
        const txsMap = toDocMap(userCols.transactions);
        const debtsMap = toDocMap(userCols.debt_records);
        const paymentsMap = toDocMap(userCols.debt_payments);
        const catsMap = toDocMap(userCols.categories);

        const decodedCats = new Map();
        for (const [id, raw] of catsMap.entries()) {
            decodedCats.set(id, raw?.fields ? decodeFirestoreFields(raw.fields) : raw);
        }

        const decodedTxs = new Map();
        for (const [id, raw] of txsMap.entries()) {
            decodedTxs.set(id, raw?.fields ? decodeFirestoreFields(raw.fields) : raw);
        }

        // Invariant 1 & 3: investment_logs checks
        for (const [logId, raw] of logsMap.entries()) {
            const log = raw?.fields ? decodeFirestoreFields(raw.fields) : raw;
            if (log.sourceAccountId && !log.transactionId) {
                violations.push({
                    code: 'LEGACY_LINKED_LOG',
                    uid,
                    collection: 'investment_logs',
                    docId: logId,
                    message: 'investment_logs doc has sourceAccountId without transactionId'
                });
            }
            if (log.sourceAccountId && Number(log.fee || 0) > 0 && !log.feeTransactionId) {
                violations.push({
                    code: 'MISSING_FEE_TRANSACTION_ID',
                    uid,
                    collection: 'investment_logs',
                    docId: logId,
                    message: 'Linked investment_logs doc with fee > 0 is missing feeTransactionId'
                });
            }
            if (log.type === 'valuation_update' && !(typeof log.previousCurrentValue === 'number' && Number.isFinite(log.previousCurrentValue))) {
                violations.push({
                    code: 'VALUATION_MISSING_PREVIOUS_VALUE',
                    uid,
                    collection: 'investment_logs',
                    docId: logId,
                    message: 'valuation_update log is missing finite previousCurrentValue'
                });
            }
            // Reciprocal FK check (part of Invariant 2)
            if (log.transactionId) {
                const pTx = decodedTxs.get(log.transactionId);
                if (!pTx || pTx.investmentLogId !== logId) {
                    violations.push({
                        code: 'BROKEN_RECIPROCAL_INVESTMENT_FK',
                        uid,
                        collection: 'investment_logs',
                        docId: logId,
                        message: `Principal transaction ${log.transactionId} missing or lacks investmentLogId=${logId}`
                    });
                }
            }
            if (log.feeTransactionId) {
                const fTx = decodedTxs.get(log.feeTransactionId);
                if (!fTx || fTx.investmentLogId !== logId) {
                    violations.push({
                        code: 'BROKEN_RECIPROCAL_FEE_FK',
                        uid,
                        collection: 'investment_logs',
                        docId: logId,
                        message: `Fee transaction ${log.feeTransactionId} missing or lacks investmentLogId=${logId}`
                    });
                }
            }
        }

        // Invariant 2 & 5: transactions checks
        for (const [txId, tx] of decodedTxs.entries()) {
            if (tx.category === 'Investments' && !tx.investmentLogId) {
                violations.push({
                    code: 'UNLINKED_HOME_INVESTMENT_TX',
                    uid,
                    collection: 'transactions',
                    docId: txId,
                    message: "Home 'Investments' transaction lacks investmentLogId"
                });
            }

            if (tx.categoryId && decodedCats.has(tx.categoryId)) {
                const targetCat = decodedCats.get(tx.categoryId);
                if (targetCat.type && tx.type && targetCat.type !== tx.type) {
                    violations.push({
                        code: 'CROSS_TYPE_CATEGORY_ID',
                        uid,
                        collection: 'transactions',
                        docId: txId,
                        message: `Transaction type (${tx.type}) mismatches category ${tx.categoryId} type (${targetCat.type})`
                    });
                }
            }

            const isOperatingType = tx.type === 'expense' || tx.type === 'income';
            const isSystemLinked = Boolean(
                tx.debtRecordId ||
                tx.debtType ||
                tx.investmentLogId ||
                tx.escrowPoolId ||
                tx.escrowEntryId ||
                tx.escrowEntryType ||
                (Array.isArray(tx.categorySplits) && tx.categorySplits.length > 0)
            );
            const catLower = typeof tx.category === 'string' ? tx.category.trim().toLowerCase() : '';
            const isSynthetic = SYNTHETIC_CATEGORIES.has(catLower);

            if (isOperatingType && !isSystemLinked && !isSynthetic) {
                if (!tx.categoryId) {
                    violations.push({
                        code: 'OPERATING_TX_MISSING_CATEGORY_ID',
                        uid,
                        collection: 'transactions',
                        docId: txId,
                        message: `Operating transaction (${tx.category || 'uncategorized'}) is missing categoryId`
                    });
                }
                if (Array.isArray(tx.itemizedBreakdown)) {
                    const missingItems = tx.itemizedBreakdown.filter(
                        item => item && !item.isReceivable && !item.categoryId
                    );
                    if (missingItems.length > 0) {
                        violations.push({
                            code: 'ITEMIZED_BREAKDOWN_MISSING_CATEGORY_ID',
                            uid,
                            collection: 'transactions',
                            docId: txId,
                            message: `${missingItems.length} itemizedBreakdown item(s) missing categoryId`
                        });
                    }
                }
            }
        }

        // Invariant 4: settled debts covered by debt_payments
        const paySumByDebtId = new Map();
        for (const rawPay of paymentsMap.values()) {
            const p = rawPay?.fields ? decodeFirestoreFields(rawPay.fields) : rawPay;
            if (p.debtRecordId) {
                paySumByDebtId.set(
                    p.debtRecordId,
                    (paySumByDebtId.get(p.debtRecordId) || 0) + Number(p.amount || 0)
                );
            }
        }
        for (const [debtId, rawDebt] of debtsMap.entries()) {
            const d = rawDebt?.fields ? decodeFirestoreFields(rawDebt.fields) : rawDebt;
            const settled = Number(d.amountSettled || 0);
            if (settled > 0.005) {
                const paid = paySumByDebtId.get(debtId) || 0;
                if (paid + 0.005 < settled) {
                    violations.push({
                        code: 'SETTLED_DEBT_UNCOVERED_BY_PAYMENTS',
                        uid,
                        collection: 'debt_records',
                        docId: debtId,
                        message: `Settled debt amountSettled=${settled} exceeds debt_payments sum=${paid}`
                    });
                }
            }
        }

        // Invariant 6: category typo K3XRRSePThCpXJquFetP fixed
        if (uid === UID_LALR && decodedCats.has('K3XRRSePThCpXJquFetP')) {
            const cat = decodedCats.get('K3XRRSePThCpXJquFetP');
            if (cat.name !== 'Food & Dining') {
                violations.push({
                    code: 'CATEGORY_TYPO_REMAINS',
                    uid,
                    collection: 'categories',
                    docId: 'K3XRRSePThCpXJquFetP',
                    message: `Expected category name 'Food & Dining', got '${cat.name}'`
                });
            }
        }
    }

    return {
        ok: violations.length === 0,
        violations
    };
}

/**
 * @purpose Fetches all documents in a Firestore collection via paginated REST GET (`pageSize=300`).
 */
async function fetchCollectionRest(baseUrl, authHeader, uid, collectionName) {
    const docs = [];
    let pageToken = '';
    while (true) {
        const params = new URLSearchParams({ pageSize: '300' });
        if (pageToken) params.set('pageToken', pageToken);
        const url = `${baseUrl}/users/${uid}/${collectionName}?${params.toString()}`;
        const res = await fetch(url, {
            method: 'GET',
            headers: {
                Authorization: authHeader,
                Accept: 'application/json'
            }
        });
        if (!res.ok) {
            const errText = await res.text();
            throw new Error(`GET ${url} failed (${res.status}): ${errText}`);
        }
        const json = await res.json();
        if (Array.isArray(json.documents)) {
            for (const doc of json.documents) {
                docs.push({
                    ...doc,
                    id: getDocId(doc)
                });
            }
        }
        if (!json.nextPageToken) break;
        pageToken = json.nextPageToken;
    }
    return docs;
}

/**
 * @purpose Loads all 5 target collections for both UID_NWS7 and UID_LALR using read-only paginated GET requests.
 */
async function fetchAllCollectionsRest(baseUrl, authHeader) {
    const snapshot = {};
    for (const uid of TARGET_UIDS) {
        snapshot[uid] = {};
        for (const col of TARGET_COLLECTIONS) {
            snapshot[uid][col] = await fetchCollectionRest(baseUrl, authHeader, uid, col);
        }
    }
    return snapshot;
}

/**
 * @purpose Resolves the full Firestore document resource name (`projects/<id>/databases/(default)/documents/users/<uid>/<col>/<docId>`) from baseUrl.
 */
function buildDocResourceName(baseUrl, mutation) {
    const match = baseUrl.match(/\/v1\/(projects\/[^/]+\/databases\/[^/]+\/documents)/);
    const docsPath = match ? match[1] : `projects/${PROD_PROJECT_ID}/databases/(default)/documents`;
    return `${docsPath}/users/${mutation.uid}/${mutation.collection}/${mutation.docId}`;
}

/**
 * @purpose Applies a single PlannedMutation via Firestore REST POST :commit using currentDocument.updateTime or currentDocument.exists=false.
 */
async function applyMutationRest(baseUrl, authHeader, mutation) {
    const fullDocResourceName = buildDocResourceName(baseUrl, mutation);
    const write = {
        update: {
            name: fullDocResourceName,
            fields: mutation.restFields
        },
        ...(mutation.op === 'patch'
            ? {
                updateMask: { fieldPaths: mutation.fieldPaths },
                ...(mutation.updateTime ? { currentDocument: { updateTime: mutation.updateTime } } : {})
            }
            : {
                currentDocument: { exists: false }
            })
    };

    const url = `${baseUrl}:commit`;
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            Authorization: authHeader,
            'Content-Type': 'application/json',
            Accept: 'application/json'
        },
        body: JSON.stringify({ writes: [write] })
    });
    if (!res.ok) {
        const errText = await res.text();
        throw new Error(`POST ${url} failed (${res.status}): ${errText}`);
    }
    return res.json();
}

/**
 * @purpose Orchestrates AGE-61 dry-run planning, invariant verification, or guarded REST mutation application.
 *
 * @primitive Age61ExecutionResult (Domain: EXP)
 * @invariant Enforces --confirm-prod lock (exitCode=2) BEFORE any HTTP request when targeting prod with apply=true.
 * @sideEffects Issues read-only GETs in dry-run/verify mode; issues guarded POST :commit writes only when apply=true.
 */
export async function executeAge61Backfill({
    baseUrl,
    authHeader,
    apply = false,
    confirmProd = false,
    isEmulator = false,
    verifyOnly = false
}) {
    if (apply && !isEmulator && !confirmProd) {
        const err = new Error(
            'Refusing --prod --apply without --confirm-prod. Run --prod --dry-run first and obtain L4 approval.'
        );
        err.exitCode = 2;
        throw err;
    }

    const snapshot = await fetchAllCollectionsRest(baseUrl, authHeader);

    if (verifyOnly) {
        const verification = verifyAge61Invariants(snapshot);
        return {
            mode: 'verify',
            target: isEmulator ? 'emulator' : 'prod',
            verification
        };
    }

    const mutations = planAge61Backfill(snapshot);
    const counts = {
        total: mutations.length,
        patch: mutations.filter(m => m.op === 'patch').length,
        create: mutations.filter(m => m.op === 'create').length,
        noop: mutations.filter(m => m.op === 'noop').length
    };

    if (apply) {
        for (const m of mutations) {
            if (m.op === 'noop') continue;
            await applyMutationRest(baseUrl, authHeader, m);
        }
    }

    return {
        mode: apply ? 'apply' : 'dry-run',
        target: isEmulator ? 'emulator' : 'prod',
        counts,
        mutations
    };
}

const ALLOWED_FLAGS = new Set([
    '--dry-run',
    '--apply',
    '--confirm-prod',
    '--prod',
    '--emulator',
    '--verify',
    '--json',
    '--help'
]);

const CLI_USAGE = [
    'Usage: node scripts/backfill-age-61.mjs [options]',
    '',
    'Options:',
    '  --dry-run       Read-only plan and diff preview (default)',
    '  --apply         Apply planned mutations (requires --confirm-prod for prod)',
    '  --confirm-prod  Explicit confirmation lock required with --prod --apply',
    '  --prod          Target production Firestore (default)',
    '  --emulator      Target local Firestore Emulator (FIRESTORE_EMULATOR_HOST or 127.0.0.1:8088)',
    '  --verify        Read-only 6-invariant check across both users',
    '  --json          Emit JSON output',
    '  --help          Show this help text and exit 0'
].join('\n');

/**
 * @purpose Emits a CLI usage/guard error with exit code 2 (JSON-formatted when --json is active).
 */
function failCli(message, asJson) {
    if (asJson) {
        console.error(JSON.stringify({ error: message, exitCode: 2 }, null, 2));
    } else {
        console.error(message);
    }
    process.exit(2);
}

/**
 * @purpose Resolves and validates CLI arguments, acquires auth token (owner for emulator, gcloud for prod), and runs executeAge61Backfill.
 */
async function runCli() {
    const rawArgs = process.argv.slice(2);
    const args = new Set(rawArgs);
    const asJson = args.has('--json');

    const unknownFlags = rawArgs.filter(a => !ALLOWED_FLAGS.has(a));
    if (unknownFlags.length > 0) {
        failCli(`Unknown flag(s): ${unknownFlags.join(', ')}. Run with --help for usage.`, asJson);
    }

    if (args.has('--help')) {
        console.log(CLI_USAGE);
        process.exit(0);
    }

    const dryRun = args.has('--dry-run');
    const apply = args.has('--apply');
    const confirmProd = args.has('--confirm-prod');
    const isProdFlag = args.has('--prod');
    const isEmulator = args.has('--emulator');
    const verifyOnly = args.has('--verify');

    if (dryRun && apply) {
        failCli('Contradictory flags: --dry-run cannot be combined with --apply.', asJson);
    }
    if (isProdFlag && isEmulator) {
        failCli('Contradictory flags: --prod cannot be combined with --emulator.', asJson);
    }

    // Enforce prod write hard lock immediately before spawning gcloud or making any HTTP call
    if (apply && !isEmulator && !confirmProd) {
        failCli(
            'Refusing --prod --apply without --confirm-prod. Run --prod --dry-run first and obtain L4 approval.',
            asJson
        );
    }

    const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8088';
    const baseUrl = isEmulator
        ? `http://${emulatorHost}/v1/projects/${PROD_PROJECT_ID}/databases/(default)/documents`
        : `https://firestore.googleapis.com/v1/projects/${PROD_PROJECT_ID}/databases/(default)/documents`;

    const authHeader = isEmulator
        ? 'Bearer owner'
        : `Bearer ${execFileSync('gcloud', ['auth', 'print-access-token'], {
            encoding: 'utf8',
            shell: process.platform === 'win32'
        }).trim()}`;

    const result = await executeAge61Backfill({
        baseUrl,
        authHeader,
        apply,
        confirmProd,
        isEmulator,
        verifyOnly
    });

    if (verifyOnly) {
        if (asJson) {
            console.log(JSON.stringify(result, null, 2));
        } else if (result.verification.ok) {
            console.log(`[AGE-61 verify:${result.target}] OK — 0 invariant violations across 6 invariants.`);
        } else {
            console.error(`[AGE-61 verify:${result.target}] FAILED — ${result.verification.violations.length} violation(s):`);
            for (const v of result.verification.violations) {
                console.error(`  - [${v.code}] ${v.uid}/${v.collection}/${v.docId}: ${v.message}`);
            }
        }
        process.exit(result.verification.ok ? 0 : 1);
    }

    if (asJson) {
        console.log(JSON.stringify(result, null, 2));
        return;
    }

    console.log(
        `[AGE-61 ${result.mode}:${result.target}] total=${result.counts.total} patch=${result.counts.patch} create=${result.counts.create} noop=${result.counts.noop}`
    );
    for (const m of result.mutations) {
        console.log(`\n[${m.op.toUpperCase()}] ${m.id} (${m.uid}/${m.collection}/${m.docId}) — ${m.reason}`);
        if (m.op !== 'noop') {
            console.log(`  before: ${JSON.stringify(m.before)}`);
            console.log(`  after:  ${JSON.stringify(m.after)}`);
        }
    }
}

const isMainModule = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
    runCli().catch((err) => {
        const code = err?.exitCode === 2 ? 2 : 1;
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(code);
    });
}
