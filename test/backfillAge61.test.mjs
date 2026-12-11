/**
 * @purpose TDD verification suite for scripts/backfill-age-61.mjs (AGE-61 13-doc + 1 category typo backfill).
 *          Covers T1 (14 exact mutations + raw REST type preservation), T2 (idempotency -> 14 noop),
 *          T3 (--prod --apply without --confirm-prod exit-2 lock & dry-run GET-only), and T4 (REST round-trip).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import {
    PROD_PROJECT_ID,
    UID_NWS7,
    UID_LALR,
    BACKFILL_SETTLED_DEBT_IDS,
    decodeFirestoreFields,
    planAge61Backfill,
    verifyAge61Invariants,
    executeAge61Backfill
} from '../scripts/backfill-age-61.mjs';

function makeRawDoc(uid, col, id, fields, updateTime = '2026-12-01T00:00:00.000Z') {
    return {
        id,
        name: `projects/${PROD_PROJECT_ID}/databases/(default)/documents/users/${uid}/${col}/${id}`,
        updateTime,
        createTime: '2026-11-01T00:00:00.000Z',
        fields
    };
}

function buildPreBackfillSnapshot() {
    const itemizedValues = Array.from({ length: 16 }, (_, idx) => ({
        mapValue: {
            fields: {
                name: { stringValue: `Item ${idx + 1}` },
                quantity: { integerValue: String(idx + 1) },
                price: { doubleValue: 490.62 },
                proratedTotal: { doubleValue: 490.62 }
            }
        }
    }));

    const debtRecords = [
        { id: 'OsdW4yWL7FzcB3JS88fN', contactId: 'c_1', amount: 1500, amountSettled: 1500, settledAt: '2026-09-10T08:00:00Z' },
        { id: 'U0zqwHQwIJTzG3vd7Mpi', contactId: 'c_2', amount: 2200.5, amountSettled: 2200.5, settledAt: '2026-09-15T09:30:00Z' },
        { id: 'WoAoNZdGrMldzTIKIs5x', contactId: 'c_3', amount: 800, amountSettled: 800, settledAt: '2026-10-01T12:00:00Z' },
        { id: 'rNXuZ3aRE0CpR2qNOTpK', contactId: 'c_4', amount: 3100, amountSettled: 3100, settledAt: '2026-10-12T15:45:00Z' },
        { id: 's9JA3T1ymKjB0iEIAkce', contactId: 'c_5', amount: 450, amountSettled: 450, settledAt: '2026-11-02T10:15:00Z' }
    ].map(d =>
        makeRawDoc(UID_NWS7, 'debt_records', d.id, {
            userId: { stringValue: UID_NWS7 },
            contactId: { stringValue: d.contactId },
            type: { stringValue: 'receivable' },
            amount: { doubleValue: d.amount },
            amountSettled: { doubleValue: d.amountSettled },
            remainingAmount: { integerValue: '0' },
            status: { stringValue: 'settled' },
            settledAt: { timestampValue: d.settledAt }
        })
    );

    return {
        [UID_NWS7]: {
            investment_logs: [
                makeRawDoc(UID_NWS7, 'investment_logs', '6hVo3q5179xmvdr6DM5r', {
                    userId: { stringValue: UID_NWS7 },
                    holdingId: { stringValue: 'hold_mp2' },
                    holdingName: { stringValue: 'Pag-IBIG MP2' },
                    type: { stringValue: 'contribution' },
                    amount: { integerValue: '67' },
                    sourceAccountId: { stringValue: 'acc_gsave' },
                    sourceAccountName: { stringValue: 'GSave' },
                    date: { timestampValue: '2026-11-10T04:00:00Z' },
                    note: { stringValue: 'Test deposit' }
                }),
                makeRawDoc(UID_NWS7, 'investment_logs', 'nnCy3rv61IWXdqrkePAb', {
                    userId: { stringValue: UID_NWS7 },
                    holdingId: { stringValue: 'hold_btc' },
                    holdingName: { stringValue: 'Bitcoin' },
                    type: { stringValue: 'contribution' },
                    amount: { integerValue: '6965' },
                    fee: { integerValue: '35' },
                    sourceAccountId: { stringValue: 'acc_netbank' },
                    sourceAccountName: { stringValue: 'Netbank' },
                    date: { timestampValue: '2026-11-12T04:00:00Z' }
                }),
                makeRawDoc(UID_NWS7, 'investment_logs', 'c5K4zxT8db1LzQVUrNxh', {
                    userId: { stringValue: UID_NWS7 },
                    holdingId: { stringValue: 'hold_btc' },
                    holdingName: { stringValue: 'Bitcoin' },
                    type: { stringValue: 'contribution' },
                    amount: { integerValue: '9050' },
                    sourceAccountId: { stringValue: 'acc_netbank' },
                    sourceAccountName: { stringValue: 'Netbank' },
                    date: { timestampValue: '2026-11-15T04:00:00Z' }
                }),
                makeRawDoc(UID_NWS7, 'investment_logs', 'aiTT4SGd8EElyGuE4oeU', {
                    userId: { stringValue: UID_NWS7 },
                    holdingId: { stringValue: 'hold_btc' },
                    holdingName: { stringValue: 'Bitcoin' },
                    type: { stringValue: 'valuation_update' },
                    amount: { doubleValue: 315817.75 },
                    date: { timestampValue: '2026-11-20T04:00:00Z' },
                    note: { stringValue: 'Market drop from 435561.26' }
                })
            ],
            transactions: [
                makeRawDoc(UID_NWS7, 'transactions', '7JfTaNI9sllo8IdwTbOz', {
                    userId: { stringValue: UID_NWS7 },
                    type: { stringValue: 'expense' },
                    amount: { integerValue: '6965' },
                    category: { stringValue: 'Investments' },
                    accountId: { stringValue: 'acc_netbank' },
                    account: { stringValue: 'Netbank' },
                    date: { timestampValue: '2026-11-12T04:00:00Z' }
                }),
                makeRawDoc(UID_NWS7, 'transactions', 'ROadOaoDqLbU6YHs69ee', {
                    userId: { stringValue: UID_NWS7 },
                    type: { stringValue: 'expense' },
                    amount: { integerValue: '35' },
                    category: { stringValue: 'Transaction Fees' },
                    accountId: { stringValue: 'acc_netbank' },
                    account: { stringValue: 'Netbank' },
                    date: { timestampValue: '2026-11-12T04:00:00Z' }
                }),
                makeRawDoc(UID_NWS7, 'transactions', 'Yr7CbWcH2lp3D0NNT4fY', {
                    userId: { stringValue: UID_NWS7 },
                    type: { stringValue: 'expense' },
                    amount: { integerValue: '9050' },
                    category: { stringValue: 'Investments' },
                    categoryId: { stringValue: '5z3hvQ4c91FpaWUwtZ2p' },
                    accountId: { stringValue: 'acc_netbank' },
                    account: { stringValue: 'Netbank' },
                    date: { timestampValue: '2026-11-16T04:00:00Z' }
                })
            ],
            debt_records: debtRecords,
            debt_payments: [],
            categories: [
                makeRawDoc(UID_NWS7, 'categories', '5z3hvQ4c91FpaWUwtZ2p', {
                    userId: { stringValue: UID_NWS7 },
                    name: { stringValue: 'Investment Gains' },
                    type: { stringValue: 'income' }
                })
            ]
        },
        [UID_LALR]: {
            investment_logs: [],
            transactions: [
                makeRawDoc(UID_LALR, 'transactions', 'xzVDPktNtPl78hKHvtYN', {
                    userId: { stringValue: UID_LALR },
                    type: { stringValue: 'expense' },
                    amount: { doubleValue: 7849.94 },
                    category: { stringValue: 'Food & Dinin' },
                    accountId: { stringValue: 'acc_bpi' },
                    account: { stringValue: 'BPI' },
                    date: { timestampValue: '2026-11-18T08:00:00Z' },
                    itemizedBreakdown: { arrayValue: { values: itemizedValues } }
                })
            ],
            debt_records: [],
            debt_payments: [],
            categories: [
                makeRawDoc(UID_LALR, 'categories', 'K3XRRSePThCpXJquFetP', {
                    userId: { stringValue: UID_LALR },
                    name: { stringValue: 'Food & Dinin' },
                    type: { stringValue: 'expense' }
                })
            ]
        }
    };
}

function applyMutationsInMemory(snapshot, mutations) {
    const cloned = structuredClone(snapshot);
    for (const m of mutations) {
        if (m.op === 'noop') continue;
        const list = cloned[m.uid][m.collection];
        if (m.op === 'create') {
            list.push(makeRawDoc(m.uid, m.collection, m.docId, structuredClone(m.restFields), '2026-12-02T00:00:00.000Z'));
            continue;
        }
        const doc = list.find(d => d.id === m.docId);
        assert.ok(doc, `Missing target doc ${m.collection}/${m.docId}`);
        for (const fp of m.fieldPaths) {
            if (Object.prototype.hasOwnProperty.call(m.restFields, fp)) {
                doc.fields[fp] = structuredClone(m.restFields[fp]);
            } else {
                delete doc.fields[fp];
            }
        }
        doc.updateTime = '2026-12-02T00:00:00.000Z';
    }
    return cloned;
}

test('T1. Planner emits 14 exact mutations with field deletions, bidirectional FKs, debt_payments, and raw REST preservation', () => {
    const snapshot = buildPreBackfillSnapshot();

    // Assert pre-backfill state
    const nws7Logs = new Map(snapshot[UID_NWS7].investment_logs.map(d => [d.id, decodeFirestoreFields(d.fields)]));
    const nws7Txs = new Map(snapshot[UID_NWS7].transactions.map(d => [d.id, decodeFirestoreFields(d.fields)]));
    const lalrTxs = new Map(snapshot[UID_LALR].transactions.map(d => [d.id, decodeFirestoreFields(d.fields)]));

    assert.strictEqual(nws7Txs.get('7JfTaNI9sllo8IdwTbOz').investmentLogId, undefined);
    assert.strictEqual(nws7Logs.get('nnCy3rv61IWXdqrkePAb').transactionId, undefined);
    assert.strictEqual(nws7Logs.get('aiTT4SGd8EElyGuE4oeU').previousCurrentValue, undefined);
    assert.strictEqual(lalrTxs.get('xzVDPktNtPl78hKHvtYN').categoryId, undefined);
    assert.strictEqual(verifyAge61Invariants(snapshot).ok, false);

    const plan = planAge61Backfill(snapshot);
    assert.strictEqual(plan.length, 14);
    assert.strictEqual(plan.filter(m => m.op === 'patch').length, 9);
    assert.strictEqual(plan.filter(m => m.op === 'create').length, 5);
    assert.strictEqual(plan.filter(m => m.op === 'noop').length, 0);

    const byDoc = new Map(plan.map(m => [`${m.uid}/${m.collection}/${m.docId}`, m]));

    // 1. 6hVo -> holding_only + 'Originally GSave'
    const m1 = byDoc.get(`${UID_NWS7}/investment_logs/6hVo3q5179xmvdr6DM5r`);
    assert.strictEqual(m1.op, 'patch');
    assert.ok(m1.fieldPaths.includes('sourceAccountId'));
    assert.ok(m1.fieldPaths.includes('sourceAccountName'));
    assert.strictEqual('sourceAccountId' in m1.restFields, false);
    assert.strictEqual('sourceAccountName' in m1.restFields, false);
    assert.strictEqual(m1.after.sourceAccountId, undefined);
    assert.strictEqual(m1.after.sourceAccountName, undefined);
    assert.strictEqual(m1.after.note, 'Test deposit (Originally GSave)');

    // 2-4. nnCy + 7Jf + ROad bidirectional principal & fee FKs
    const m2 = byDoc.get(`${UID_NWS7}/investment_logs/nnCy3rv61IWXdqrkePAb`);
    assert.strictEqual(m2.after.transactionId, '7JfTaNI9sllo8IdwTbOz');
    assert.strictEqual(m2.after.feeTransactionId, 'ROadOaoDqLbU6YHs69ee');

    const m3 = byDoc.get(`${UID_NWS7}/transactions/7JfTaNI9sllo8IdwTbOz`);
    assert.strictEqual(m3.after.investmentLogId, 'nnCy3rv61IWXdqrkePAb');
    assert.strictEqual(m3.after.investmentHoldingId, 'hold_btc');
    assert.strictEqual(m3.after.investmentHoldingName, 'Bitcoin');
    assert.strictEqual(m3.after.investmentEventType, 'contribution');
    assert.strictEqual(m3.after.investmentLegRole, 'principal');

    const m4 = byDoc.get(`${UID_NWS7}/transactions/ROadOaoDqLbU6YHs69ee`);
    assert.strictEqual(m4.after.investmentLogId, 'nnCy3rv61IWXdqrkePAb');
    assert.strictEqual(m4.after.investmentHoldingId, 'hold_btc');
    assert.strictEqual(m4.after.investmentEventType, 'contribution');
    assert.strictEqual(m4.after.investmentLegRole, 'fee');

    // 5-6. c5K4 + Yr7C date alignment & invalid categoryId delete
    const m5 = byDoc.get(`${UID_NWS7}/investment_logs/c5K4zxT8db1LzQVUrNxh`);
    assert.strictEqual(m5.after.transactionId, 'Yr7CbWcH2lp3D0NNT4fY');

    const m6 = byDoc.get(`${UID_NWS7}/transactions/Yr7CbWcH2lp3D0NNT4fY`);
    assert.strictEqual(m6.after.investmentLogId, 'c5K4zxT8db1LzQVUrNxh');
    assert.strictEqual(m6.after.investmentHoldingId, 'hold_btc');
    assert.strictEqual(m6.after.investmentLegRole, 'principal');
    assert.strictEqual(m6.after.date, '2026-11-15T04:00:00Z');
    assert.ok(m6.fieldPaths.includes('categoryId'));
    assert.strictEqual('categoryId' in m6.restFields, false);
    assert.strictEqual(m6.after.categoryId, undefined);

    // 7. aiTT previousCurrentValue doubleValue
    const m7 = byDoc.get(`${UID_NWS7}/investment_logs/aiTT4SGd8EElyGuE4oeU`);
    assert.strictEqual(m7.restFields.previousCurrentValue.doubleValue, 435561.26);
    assert.strictEqual(m7.after.previousCurrentValue, 435561.26);

    // 8-12. 5 deterministic debt_payments docs
    for (const debtId of BACKFILL_SETTLED_DEBT_IDS) {
        const md = byDoc.get(`${UID_NWS7}/debt_payments/backfill-debt-pay-${debtId}`);
        assert.ok(md, `Expected create mutation for ${debtId}`);
        assert.strictEqual(md.op, 'create');
        assert.strictEqual(md.after.debtRecordId, debtId);
        assert.strictEqual(md.after.accountId, undefined);
        assert.strictEqual(md.after.accountName, undefined);
        assert.strictEqual(md.after.paymentAccountId, undefined);
        assert.strictEqual(md.after.paymentAccountName, undefined);
        assert.strictEqual(md.after.transactionId, undefined);
        assert.strictEqual(md.after.createdAt, md.after.date);
        assert.strictEqual(md.after.note, 'Historical settlement backfill (AGE-61)');
    }

    // 13. xzVDPktNtPl78hKHvtYN + 16 OCR items with raw REST integerValue/doubleValue preservation
    const m13 = byDoc.get(`${UID_LALR}/transactions/xzVDPktNtPl78hKHvtYN`);
    assert.strictEqual(m13.after.categoryId, 'K3XRRSePThCpXJquFetP');
    assert.strictEqual(m13.after.category, 'Food & Dining');
    const rawItems = m13.restFields.itemizedBreakdown.arrayValue.values;
    assert.strictEqual(rawItems.length, 16);
    for (let i = 0; i < rawItems.length; i++) {
        const f = rawItems[i].mapValue.fields;
        assert.strictEqual(f.categoryId.stringValue, 'K3XRRSePThCpXJquFetP');
        assert.strictEqual(f.category.stringValue, 'Food & Dining');
        assert.strictEqual(f.quantity.integerValue, String(i + 1));
        assert.strictEqual(f.price.doubleValue, 490.62);
    }

    // 14. Category typo fix
    const m14 = byDoc.get(`${UID_LALR}/categories/K3XRRSePThCpXJquFetP`);
    assert.strictEqual(m14.after.name, 'Food & Dining');
});

test('T2. Idempotency: 2nd pass emits 14 noop and verifyAge61Invariants passes with 0 violations', () => {
    const pre = buildPreBackfillSnapshot();
    const firstPlan = planAge61Backfill(pre);
    const post = applyMutationsInMemory(pre, firstPlan);

    const verification = verifyAge61Invariants(post);
    assert.strictEqual(verification.ok, true);
    assert.deepStrictEqual(verification.violations, []);

    const secondPlan = planAge61Backfill(post);
    assert.strictEqual(secondPlan.length, 14);
    assert.strictEqual(secondPlan.filter(m => m.op === 'noop').length, 14);
    assert.strictEqual(secondPlan.filter(m => m.op !== 'noop').length, 0);

    // Also verify debt_payments external coverage produces noop even without deterministic ID
    const externalCovered = buildPreBackfillSnapshot();
    externalCovered[UID_NWS7].debt_payments.push(
        makeRawDoc(UID_NWS7, 'debt_payments', 'existing_pay_1', {
            debtRecordId: { stringValue: BACKFILL_SETTLED_DEBT_IDS[0] },
            amount: { doubleValue: 1500 },
            date: { timestampValue: '2026-09-10T08:00:00Z' }
        })
    );
    const extPlan = planAge61Backfill(externalCovered);
    const d0 = extPlan.find(m => m.docId === `backfill-debt-pay-${BACKFILL_SETTLED_DEBT_IDS[0]}`);
    assert.strictEqual(d0.op, 'noop');
});

test('T3. Safety Guards: --prod --apply without --confirm-prod exits 2 with 0 HTTP writes; --dry-run emits GET only', async () => {
    const requests = [];
    const server = http.createServer((req, res) => {
        requests.push({ method: req.method, url: req.url });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}/v1/projects/${PROD_PROJECT_ID}/databases/(default)/documents`;

    try {
        await assert.rejects(
            () => executeAge61Backfill({
                baseUrl,
                authHeader: 'Bearer fake',
                apply: true,
                confirmProd: false,
                isEmulator: false,
                verifyOnly: false
            }),
            (err) => err.exitCode === 2 && /--confirm-prod/i.test(err.message)
        );
        assert.strictEqual(requests.length, 0);

        // CLI process exit code 2 check (--prod --apply without --confirm-prod)
        let cliExitCode = 0;
        try {
            execFileSync(process.execPath, ['scripts/backfill-age-61.mjs', '--prod', '--apply'], {
                encoding: 'utf8',
                stdio: 'pipe'
            });
        } catch (err) {
            cliExitCode = err.status;
        }
        assert.strictEqual(cliExitCode, 2);

        // CLI --help exits 0 with usage
        const helpOut = execFileSync(process.execPath, ['scripts/backfill-age-61.mjs', '--help'], {
            encoding: 'utf8',
            stdio: 'pipe'
        });
        assert.match(helpOut, /Usage:.*backfill-age-61\.mjs/i);
        assert.match(helpOut, /--confirm-prod/);

        // CLI unknown/contradictory flags exit 2 with clear error message
        for (const badArgs of [
            ['--unknown-flag'],
            ['--dry-run', '--apply', '--emulator'],
            ['--prod', '--emulator']
        ]) {
            let badCode = 0;
            let badStderr = '';
            try {
                execFileSync(process.execPath, ['scripts/backfill-age-61.mjs', ...badArgs], {
                    encoding: 'utf8',
                    stdio: 'pipe'
                });
            } catch (err) {
                badCode = err.status;
                badStderr = err.stderr || '';
            }
            assert.strictEqual(badCode, 2, `Expected exit code 2 for ${badArgs.join(' ')}`);
            assert.ok(badStderr.trim().length > 0, `Expected error output for ${badArgs.join(' ')}`);
        }
    } finally {
        server.close();
    }
});

test('T4. REST Round-Trip: dry-run (GET only) -> apply (POST :commit guards) -> verify (0 violations) -> dry-run (14 noop)', async () => {
    const pre = buildPreBackfillSnapshot();
    const store = new Map();
    for (const uid of [UID_NWS7, UID_LALR]) {
        for (const [col, docs] of Object.entries(pre[uid])) {
            for (const d of docs) {
                store.set(`users/${uid}/${col}/${d.id}`, structuredClone(d));
            }
        }
    }

    const methodLog = [];
    const commitWrites = [];
    const docResourcePrefix = `projects/${PROD_PROJECT_ID}/databases/(default)/documents/`;
    const server = http.createServer((req, res) => {
        methodLog.push(req.method);
        const parsed = new URL(req.url, 'http://127.0.0.1');
        const prefix = `/v1/projects/${PROD_PROJECT_ID}/databases/(default)/documents`;

        if (req.method === 'POST' && parsed.pathname === `${prefix}:commit`) {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                const json = JSON.parse(body || '{}');
                assert.ok(Array.isArray(json.writes) && json.writes.length === 1, 'Expected single-write :commit payload');
                const write = json.writes[0];
                commitWrites.push(structuredClone(write));

                const fullName = write.update?.name || '';
                assert.ok(fullName.startsWith(docResourcePrefix), `Invalid resource name: ${fullName}`);
                const relPath = fullName.slice(docResourcePrefix.length);
                const segments = relPath.split('/').filter(Boolean);
                assert.strictEqual(segments.length, 4);

                const existing = store.get(relPath);
                if (write.currentDocument?.exists === false) {
                    if (existing) {
                        res.writeHead(409, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: { message: 'ALREADY_EXISTS' } }));
                        return;
                    }
                    const created = makeRawDoc(segments[1], segments[2], segments[3], write.update.fields || {}, '2026-12-03T00:00:00.000Z');
                    store.set(relPath, created);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ writeResults: [{ updateTime: created.updateTime }] }));
                    return;
                }

                if (!existing) {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: 'NOT_FOUND' } }));
                    return;
                }
                const expectedUpdateTime = write.currentDocument?.updateTime;
                assert.ok(expectedUpdateTime, 'Expected currentDocument.updateTime on :commit patch');
                if (existing.updateTime !== expectedUpdateTime) {
                    res.writeHead(409, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: 'ABORTED updateTime mismatch' } }));
                    return;
                }
                const fieldPaths = write.updateMask?.fieldPaths || [];
                assert.ok(Array.isArray(fieldPaths) && fieldPaths.length > 0, 'Expected updateMask.fieldPaths on :commit patch');
                const incomingFields = write.update?.fields || {};
                for (const fp of fieldPaths) {
                    if (Object.prototype.hasOwnProperty.call(incomingFields, fp)) {
                        existing.fields[fp] = incomingFields[fp];
                    } else {
                        delete existing.fields[fp];
                    }
                }
                existing.updateTime = '2026-12-03T00:00:00.000Z';
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ writeResults: [{ updateTime: existing.updateTime }] }));
            });
            return;
        }

        const relPath = decodeURIComponent(parsed.pathname.slice(`${prefix}/`.length));
        const segments = relPath.split('/').filter(Boolean);

        if (req.method === 'GET' && segments.length === 3) {
            const colPrefix = `${segments.join('/')}/`;
            const matching = [...store.entries()]
                .filter(([k]) => k.startsWith(colPrefix))
                .map(([, v]) => v);
            // Exercise pagination with pageSize=2 in mock
            const pageToken = parsed.searchParams.get('pageToken');
            const start = pageToken ? Number(pageToken) : 0;
            const pageSize = Math.min(Number(parsed.searchParams.get('pageSize') || 300), 2);
            const slice = matching.slice(start, start + pageSize);
            const nextPageToken = start + pageSize < matching.length ? String(start + pageSize) : undefined;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ documents: slice, ...(nextPageToken ? { nextPageToken } : {}) }));
            return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unhandled ${req.method} ${parsed.pathname}` } }));
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}/v1/projects/${PROD_PROJECT_ID}/databases/(default)/documents`;

    try {
        // 1. Dry-run -> GET only, 14 pending
        const dry1 = await executeAge61Backfill({
            baseUrl,
            authHeader: 'Bearer owner',
            apply: false,
            confirmProd: false,
            isEmulator: true,
            verifyOnly: false
        });
        assert.ok(methodLog.every(m => m === 'GET'));
        assert.strictEqual(dry1.counts.patch, 9);
        assert.strictEqual(dry1.counts.create, 5);
        assert.strictEqual(dry1.counts.noop, 0);

        // 2. Apply on emulator -> 14 POST :commit writes with exact masks & preconditions
        methodLog.length = 0;
        const applied = await executeAge61Backfill({
            baseUrl,
            authHeader: 'Bearer owner',
            apply: true,
            confirmProd: false,
            isEmulator: true,
            verifyOnly: false
        });
        assert.ok(methodLog.includes('POST'));
        assert.strictEqual(methodLog.includes('PATCH'), false);
        assert.strictEqual(applied.counts.patch, 9);
        assert.strictEqual(applied.counts.create, 5);
        assert.strictEqual(commitWrites.length, 14);
        assert.strictEqual(commitWrites.filter(w => w.currentDocument?.updateTime && w.updateMask?.fieldPaths?.length > 0).length, 9);
        assert.strictEqual(commitWrites.filter(w => w.currentDocument?.exists === false).length, 5);

        // 3. Verify -> 0 violations, GET only
        methodLog.length = 0;
        const verifyRes = await executeAge61Backfill({
            baseUrl,
            authHeader: 'Bearer owner',
            apply: false,
            confirmProd: false,
            isEmulator: true,
            verifyOnly: true
        });
        assert.ok(methodLog.every(m => m === 'GET'));
        assert.strictEqual(verifyRes.verification.ok, true);
        assert.deepStrictEqual(verifyRes.verification.violations, []);

        // 4. 2nd Dry-run -> 14 noop, 0 diffs
        methodLog.length = 0;
        const dry2 = await executeAge61Backfill({
            baseUrl,
            authHeader: 'Bearer owner',
            apply: false,
            confirmProd: false,
            isEmulator: true,
            verifyOnly: false
        });
        assert.ok(methodLog.every(m => m === 'GET'));
        assert.strictEqual(dry2.counts.patch, 0);
        assert.strictEqual(dry2.counts.create, 0);
        assert.strictEqual(dry2.counts.noop, 14);
    } finally {
        server.close();
    }
});
