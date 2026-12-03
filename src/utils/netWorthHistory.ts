/**
 * @purpose Pure, React-free, Firebase-free Net Worth Historical Rollback Engine (#57 / AGE-50).
 *          Reconstructs historical Net Worth, Total Assets, Total Liabilities, and 6 sub-ledger
 *          breakdowns across 5 granularities (Daily/Weekly/Monthly/Quarterly/Yearly) and 5 horizons
 *          (3M/6M/YTD/1Y/ALL) by anchoring at today's live Statement of Financial Position and
 *          walking forward deltas backward in O(N log N + B) time.
 *
 * @primitive NetWorthHistoryProjection (Domain: EXP)
 *
 * @invariant 1. Zero-drift live anchor: Final bucket equals `buildBalanceSheetProjection` at `todayEnd`.
 * @invariant 2. GAAP identity: `Math.abs(netWorth - (assets - liabilities)) < 0.01` holds at every bucket.
 * @invariant 3. Leaf-Account invariant: Parent account group headers are excluded from anchor and Leg 1 deltas.
 * @invariant 4. Local-timezone calendar clamping: Never uses `.toISOString().split('T')[0]`.
 * @invariant 5. M1 non-destructive compatibility: Unlogged opening balances, legacy valuation updates,
 *               unlogged legacy settlements, and archived pools/orphans degrade deterministically with zero guess-linking.
 *
 * @sideEffects Pure in-memory calculation; zero DOM, network, or Firestore mutations.
 *
 * @whyNot Forward accumulation from day zero or persisted daily snapshot collections: Rollback from
 *         the live anchor guarantees zero drift even when legacy records omit opening balances or
 *         backdated splits carry `Timestamp.now()` creation timestamps.
 */

import type { Account } from '../firebase/accounts';
import type { Transaction } from '../firebase/transactions';
import type {
    Contact,
    DebtPayment,
    DebtRecord,
    EscrowLedgerEntry,
    InvestmentHolding,
    InvestmentLog,
    SubscriptionPool
} from '../types/accounting';
import { getTransactionAccountDeltas, isDebtRepaymentTransaction } from '../firebase/helpers.ts';
import { getTransactableLeafAccounts } from './balanceSheet.ts';

/**
 * @purpose Supported historical time bucket granularities for the Net Worth chart.
 */
export type NetWorthGranularity = 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly';

/**
 * @purpose Supported independent lookback horizons decoupled from global PeriodContext.
 */
export type NetWorthHorizon = '3M' | '6M' | 'YTD' | '1Y' | 'ALL';

/**
 * @purpose Deterministic Migration Tier M1 legacy notice codes surfaced when pre-subledger artifacts affect history.
 */
export type NetWorthLegacyNoticeCode =
    | 'UNLOGGED_OPENING_BASELINE'
    | 'LEGACY_VALUATION_NO_PREVIOUS'
    | 'LEGACY_SETTLED_DEBT_NO_PAYMENTS'
    | 'ARCHIVED_POOL_OR_ORPHAN_TX';

/**
 * @purpose Structured M1 legacy transparency notice describing non-destructive read fallbacks.
 */
export interface NetWorthLegacyNotice {
    code: NetWorthLegacyNoticeCode;
    count: number;
    message: string;
}

/**
 * @purpose Single time-bucket snapshot along the Net Worth historical trajectory.
 */
export interface NetWorthHistoryPoint {
    key: string;
    label: string;
    tooltipLabel: string;
    asOfDate: Date;
    isClampedCurrent: boolean;
    netWorth: number;
    assets: number;
    liabilities: number;
    breakdown: {
        cashAndBank: number;
        receivables: number;
        investments: number;
        creditCards: number;
        payables: number;
        unearnedRevenue: number;
    };
}

/**
 * @purpose Summary metrics and M1 legacy transparency metadata for a Net Worth trajectory query.
 */
export interface NetWorthHistorySummary {
    startNW: number;
    endNW: number;
    netChange: number;
    pctChange: number | null;
    impliedBaselineNW: number;
    hasImpliedBaseline: boolean;
    legacyNotices: NetWorthLegacyNotice[];
}

/**
 * @purpose Complete input dataset across all 4 Balance Sheet legs required by `buildNetWorthHistory`.
 */
export interface BuildNetWorthHistoryInput {
    accounts: Account[];
    contacts: Contact[];
    transactions: Transaction[];
    debtRecords: DebtRecord[];
    debtPayments: DebtPayment[];
    investments: InvestmentHolding[];
    investmentLogs: InvestmentLog[];
    subscriptionPools: SubscriptionPool[];
    escrowEntries: EscrowLedgerEntry[];
    granularity?: NetWorthGranularity;
    horizon?: NetWorthHorizon;
    now?: Date;
}

/**
 * @purpose Complete Net Worth historical projection result returned by `buildNetWorthHistory`.
 */
export interface NetWorthHistoryResult {
    points: NetWorthHistoryPoint[];
    summary: NetWorthHistorySummary;
    granularity: NetWorthGranularity;
    horizon: NetWorthHorizon;
    asOfNow: Date;
}

/**
 * @purpose UI option metadata for the 5 chart frequency pills (Monthly default).
 */
export const NET_WORTH_GRANULARITY_OPTIONS: readonly { value: NetWorthGranularity; label: string }[] = [
    { value: 'daily', label: 'Daily' },
    { value: 'weekly', label: 'Weekly' },
    { value: 'monthly', label: 'Monthly' },
    { value: 'quarterly', label: 'Quarterly' },
    { value: 'yearly', label: 'Yearly' }
] as const;

/**
 * @purpose UI option metadata for the 5 independent horizon pills (6M default).
 */
export const NET_WORTH_HORIZON_OPTIONS: readonly { value: NetWorthHorizon; label: string }[] = [
    { value: '3M', label: '3M' },
    { value: '6M', label: '6M' },
    { value: 'YTD', label: 'YTD' },
    { value: '1Y', label: '1Y' },
    { value: 'ALL', label: 'All' }
] as const;

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const FULL_MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
] as const;

const NOTICE_ORDER: readonly NetWorthLegacyNoticeCode[] = [
    'UNLOGGED_OPENING_BASELINE',
    'LEGACY_VALUATION_NO_PREVIOUS',
    'LEGACY_SETTLED_DEBT_NO_PAYMENTS',
    'ARCHIVED_POOL_OR_ORPHAN_TX'
] as const;

const NOTICE_MESSAGES: Record<NetWorthLegacyNoticeCode, string> = {
    UNLOGGED_OPENING_BASELINE:
        "Historical curve anchors at today's live balances and preserves unlogged opening balances or holdings prior to recorded sub-ledger events.",
    LEGACY_VALUATION_NO_PREVIOUS:
        'Some older investment valuation updates lack a prior-value snapshot and are treated as flat on the timeline.',
    LEGACY_SETTLED_DEBT_NO_PAYMENTS:
        'Some settled debts predate granular payment logs and use recorded repayment or settlement timestamps.',
    ARCHIVED_POOL_OR_ORPHAN_TX:
        'Entries from archived subscription pools or deleted accounts are excluded from historical deltas.'
};

type RollbackEvent =
    | { timestamp: number; kind: 'cashAndBank'; delta: number }
    | { timestamp: number; kind: 'creditCard'; delta: number }
    | { timestamp: number; kind: 'investment'; delta: number }
    | { timestamp: number; kind: 'contact'; contactId: string; delta: number }
    | { timestamp: number; kind: 'escrow'; delta: number };

interface BucketSpec {
    key: string;
    label: string;
    tooltipLabel: string;
    asOfDate: Date;
    isClampedCurrent: boolean;
}

/**
 * @purpose Rounds a numeric monetary value to 2 decimal places while normalizing signed -0 to 0.
 */
function round2(val: number): number {
    const rounded = Math.round(val * 100) / 100;
    return rounded === 0 ? 0 : rounded;
}

/**
 * @purpose Formats a non-negative integer as a 2-digit zero-padded string.
 */
function pad2(val: number): string {
    return String(val).padStart(2, '0');
}

/**
 * @purpose Formats a Date into `YYYY-MM-DD` using local calendar parts (never UTC ISO slicing).
 */
function formatLocalYMD(d: Date): string {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * @purpose Parses a Date, Firestore Timestamp-like `{ toDate() }`, string, or finite epoch number into a valid Date.
 */
function toValidDate(raw: unknown): Date | null {
    if (raw === undefined || raw === null) {
        return null;
    }
    if (raw instanceof Date) {
        return isNaN(raw.getTime()) ? null : raw;
    }
    if (typeof raw === 'object' && typeof (raw as { toDate?: unknown }).toDate === 'function') {
        const converted = (raw as { toDate: () => Date }).toDate();
        return converted instanceof Date && !isNaN(converted.getTime()) ? converted : null;
    }
    if (typeof raw === 'string') {
        if (!raw.trim()) return null;
        const parsed = new Date(raw);
        return isNaN(parsed.getTime()) ? null : parsed;
    }
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw)) return null;
        const parsed = new Date(raw);
        return isNaN(parsed.getTime()) ? null : parsed;
    }
    return null;
}

/**
 * @purpose Returns local midnight `00:00:00.000` for the given Date.
 */
function startOfLocalDay(d: Date): Date {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

/**
 * @purpose Returns local end-of-day `23:59:59.999` for the given Date.
 */
function endOfLocalDay(d: Date): Date {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

/**
 * @purpose Subtracts `months` local calendar months while clamping day-of-month to the target month's length
 *          (e.g., May 31 - 3M = Feb 28/29).
 */
function subtractLocalMonthsClamped(d: Date, months: number): Date {
    const targetStart = new Date(d.getFullYear(), d.getMonth() - months, 1);
    const maxDay = new Date(targetStart.getFullYear(), targetStart.getMonth() + 1, 0).getDate();
    const clampedDay = Math.min(d.getDate(), maxDay);
    return new Date(targetStart.getFullYear(), targetStart.getMonth(), clampedDay, 0, 0, 0, 0);
}

/**
 * @purpose Checks whether a transaction represents a debt repayment row (canonical or case-insensitive category).
 */
function isDebtRepaymentLike(tx: Partial<Transaction> | null | undefined): boolean {
    if (!tx) return false;
    if (isDebtRepaymentTransaction(tx)) return true;
    return typeof tx.category === 'string' && tx.category.trim().toLowerCase() === 'debt repayment';
}

/**
 * @purpose Resolves the local-timezone window start Date for the selected horizon.
 */
function resolveHorizonStart(
    horizon: NetWorthHorizon,
    asOfNow: Date,
    earliestEventMs: number | null
): Date {
    switch (horizon) {
        case '3M':
            return subtractLocalMonthsClamped(asOfNow, 3);
        case '6M':
            return subtractLocalMonthsClamped(asOfNow, 6);
        case 'YTD':
            return new Date(asOfNow.getFullYear(), 0, 1, 0, 0, 0, 0);
        case '1Y':
            return subtractLocalMonthsClamped(asOfNow, 12);
        case 'ALL':
            return earliestEventMs !== null
                ? startOfLocalDay(new Date(earliestEventMs))
                : startOfLocalDay(asOfNow);
    }
}

/**
 * @purpose Builds ordered local-timezone bucket specifications spanning `[windowStart .. todayEnd]`,
 *          clamping the final bucket's `asOfDate` at `todayEnd`.
 */
function buildBucketSpecs(
    windowStart: Date,
    asOfNow: Date,
    todayEndMs: number,
    granularity: NetWorthGranularity
): BucketSpec[] {
    const buckets: BucketSpec[] = [];
    const spansMultipleYears = windowStart.getFullYear() !== asOfNow.getFullYear();
    const currentShortDate = `${SHORT_MONTHS[asOfNow.getMonth()]} ${asOfNow.getDate()}`;

    if (granularity === 'daily') {
        let cursor = startOfLocalDay(windowStart);
        while (cursor.getTime() <= todayEndMs) {
            const naturalEnd = endOfLocalDay(cursor);
            const isClampedCurrent = naturalEnd.getTime() > todayEndMs;
            const asOfDate = isClampedCurrent ? new Date(todayEndMs) : naturalEnd;
            const mon = SHORT_MONTHS[cursor.getMonth()];
            const day = cursor.getDate();
            const yy = String(cursor.getFullYear()).slice(-2);

            buckets.push({
                key: formatLocalYMD(cursor),
                label: spansMultipleYears ? `${mon} ${day}, ${yy}` : `${mon} ${day}`,
                tooltipLabel: `${mon} ${day}, ${cursor.getFullYear()}`,
                asOfDate,
                isClampedCurrent
            });

            cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1, 0, 0, 0, 0);
        }
        return buckets;
    }

    if (granularity === 'weekly') {
        const dayOffset = (windowStart.getDay() + 6) % 7;
        let cursor = new Date(
            windowStart.getFullYear(),
            windowStart.getMonth(),
            windowStart.getDate() - dayOffset,
            0, 0, 0, 0
        );
        const weekSpansYears = cursor.getFullYear() !== asOfNow.getFullYear();

        while (cursor.getTime() <= todayEndMs) {
            const naturalEnd = new Date(
                cursor.getFullYear(),
                cursor.getMonth(),
                cursor.getDate() + 6,
                23, 59, 59, 999
            );
            const isClampedCurrent = naturalEnd.getTime() > todayEndMs;
            const asOfDate = isClampedCurrent ? new Date(todayEndMs) : naturalEnd;
            const mon = SHORT_MONTHS[cursor.getMonth()];
            const day = cursor.getDate();
            const yy = String(cursor.getFullYear()).slice(-2);
            const endMon = SHORT_MONTHS[asOfDate.getMonth()];
            const endDay = asOfDate.getDate();

            buckets.push({
                key: `W-${formatLocalYMD(cursor)}`,
                label: weekSpansYears ? `${mon} ${day}, ${yy}` : `${mon} ${day}`,
                tooltipLabel: `${mon} ${day} – ${endMon} ${endDay}, ${asOfDate.getFullYear()}`,
                asOfDate,
                isClampedCurrent
            });

            cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 7, 0, 0, 0, 0);
        }
        return buckets;
    }

    if (granularity === 'monthly') {
        let y = windowStart.getFullYear();
        let m = windowStart.getMonth();
        const endY = asOfNow.getFullYear();
        const endM = asOfNow.getMonth();

        while (y < endY || (y === endY && m <= endM)) {
            const naturalEnd = new Date(y, m + 1, 0, 23, 59, 59, 999);
            const isClampedCurrent = naturalEnd.getTime() > todayEndMs;
            const asOfDate = isClampedCurrent ? new Date(todayEndMs) : naturalEnd;

            buckets.push({
                key: `${y}-${pad2(m + 1)}`,
                label: `${SHORT_MONTHS[m]} ${String(y).slice(-2)}`,
                tooltipLabel: isClampedCurrent
                    ? `${FULL_MONTHS[m]} ${y} (to ${currentShortDate})`
                    : `${FULL_MONTHS[m]} ${y}`,
                asOfDate,
                isClampedCurrent
            });

            m += 1;
            if (m > 11) {
                m = 0;
                y += 1;
            }
        }
        return buckets;
    }

    if (granularity === 'quarterly') {
        let y = windowStart.getFullYear();
        let q = Math.floor(windowStart.getMonth() / 3);
        const endY = asOfNow.getFullYear();
        const endQ = Math.floor(asOfNow.getMonth() / 3);

        while (y < endY || (y === endY && q <= endQ)) {
            const naturalEnd = new Date(y, q * 3 + 3, 0, 23, 59, 59, 999);
            const isClampedCurrent = naturalEnd.getTime() > todayEndMs;
            const asOfDate = isClampedCurrent ? new Date(todayEndMs) : naturalEnd;

            buckets.push({
                key: `${y}-Q${q + 1}`,
                label: `Q${q + 1} ${String(y).slice(-2)}`,
                tooltipLabel: isClampedCurrent
                    ? `Q${q + 1} ${y} (to ${currentShortDate})`
                    : `Q${q + 1} ${y}`,
                asOfDate,
                isClampedCurrent
            });

            q += 1;
            if (q > 3) {
                q = 0;
                y += 1;
            }
        }
        return buckets;
    }

    // yearly
    const endY = asOfNow.getFullYear();
    for (let y = windowStart.getFullYear(); y <= endY; y++) {
        const naturalEnd = new Date(y, 11, 31, 23, 59, 59, 999);
        const isClampedCurrent = naturalEnd.getTime() > todayEndMs;
        const asOfDate = isClampedCurrent ? new Date(todayEndMs) : naturalEnd;

        buckets.push({
            key: String(y),
            label: String(y),
            tooltipLabel: isClampedCurrent ? `${y} (to ${currentShortDate})` : String(y),
            asOfDate,
            isClampedCurrent
        });
    }
    return buckets;
}

/**
 * @purpose Reconstructs historical Net Worth, Assets, Liabilities, and sub-ledger breakdowns across
 *          configurable granularities and horizons by rolling back all 4 Balance Sheet legs from today's live anchor.
 *
 * @primitive NetWorthHistoryProjection (Domain: EXP)
 *
 * @invariant 1. Live anchor matches `buildBalanceSheetProjection` across all 6 breakdown categories.
 * @invariant 2. Every returned point satisfies `Math.abs(netWorth - (assets - liabilities)) < 0.01`.
 * @invariant 3. Future-dated events (`> todayEnd`) are excluded so the current point has zero drift.
 *
 * @sideEffects Pure in-memory calculation; zero DOM, network, or database mutations.
 *
 * @param input Snapshot arrays across accounts, contacts, transactions, debts, payments, investments, logs, pools, and escrow entries.
 * @returns Deterministic `NetWorthHistoryResult` containing ordered `points` and `summary`.
 */
export function buildNetWorthHistory(input: BuildNetWorthHistoryInput): NetWorthHistoryResult {
    const {
        accounts,
        contacts,
        transactions,
        debtRecords,
        debtPayments,
        investments,
        investmentLogs,
        subscriptionPools,
        escrowEntries,
        granularity = 'monthly',
        horizon = '6M'
    } = input;

    const asOfNow = toValidDate(input.now) ?? new Date();
    const todayEnd = endOfLocalDay(asOfNow);
    const todayEndMs = todayEnd.getTime();

    const noticeCounts = new Map<NetWorthLegacyNoticeCode, number>();
    const flagNotice = (code: NetWorthLegacyNoticeCode) => {
        noticeCounts.set(code, (noticeCounts.get(code) ?? 0) + 1);
    };

    // -------------------------------------------------------------------------
    // 1. LIVE ANCHOR (at todayEnd)
    // -------------------------------------------------------------------------
    const leafAccounts = getTransactableLeafAccounts(accounts);
    const leafAccountMap = new Map<string, Account>();
    for (const acc of leafAccounts) {
        if (acc.id) {
            leafAccountMap.set(acc.id, acc);
        }
    }
    const nonLeafAccountIds = new Set<string>();
    for (const acc of accounts) {
        if (acc.id && !leafAccountMap.has(acc.id)) {
            nonLeafAccountIds.add(acc.id);
        }
    }

    let runningCashAndBank = round2(
        leafAccounts.reduce((sum, acc) => (acc.type !== 'credit' ? sum + (acc.balance || 0) : sum), 0)
    );
    let runningCreditCards = round2(
        leafAccounts.reduce((sum, acc) => (acc.type === 'credit' ? sum + (acc.balance || 0) : sum), 0)
    );

    const contactBalanceMap = new Map<string, number>();
    let runningReceivablesRaw = 0;
    let runningPayablesRaw = 0;
    for (const c of contacts) {
        const cid = c.id || c.name;
        if (!cid) continue;
        const bal = round2(c.currentBalance || 0);
        contactBalanceMap.set(cid, bal);
        if (bal > 0) runningReceivablesRaw += bal;
        else if (bal < 0) runningPayablesRaw += -bal;
    }
    let runningReceivables = round2(runningReceivablesRaw);
    let runningPayables = round2(runningPayablesRaw);

    const activeHoldingIds = new Set<string>();
    let runningInvestmentsRaw = 0;
    for (const h of investments) {
        if (h.id) activeHoldingIds.add(h.id);
        runningInvestmentsRaw += h.currentValue || 0;
    }
    let runningInvestments = round2(runningInvestmentsRaw);

    const activePoolIds = new Set<string>();
    const archivedPoolIds = new Set<string>();
    let runningEscrowRaw = 0;
    for (const p of subscriptionPools) {
        if (p.id) {
            if (p.isArchived) archivedPoolIds.add(p.id);
            else activePoolIds.add(p.id);
        }
        if (!p.isArchived) {
            runningEscrowRaw += Math.max(0, p.totalEscrowBalance || 0);
        }
    }
    let runningEscrowLiability = round2(runningEscrowRaw);

    // -------------------------------------------------------------------------
    // 2. 4-LEG FORWARD-DELTA EXTRACTION (eventDate <= todayEndMs only)
    // -------------------------------------------------------------------------
    const events: RollbackEvent[] = [];
    let earliestEventMs: number | null = null;
    const recordEventTimestamp = (ts: number) => {
        if (earliestEventMs === null || ts < earliestEventMs) {
            earliestEventMs = ts;
        }
    };

    // Leg 1: Cash & Credit Cards (transactions, tx.date)
    const txById = new Map<string, Transaction>();
    const txByLinkedDebtId = new Map<string, Transaction>();
    const explicitRepaymentTxsByDebtId = new Map<string, Transaction[]>();

    for (const tx of transactions) {
        if (tx.id) {
            txById.set(tx.id, tx);
        }
        if (Array.isArray(tx.linkedDebtRecordIds)) {
            for (const did of tx.linkedDebtRecordIds) {
                if (did && !txByLinkedDebtId.has(did)) {
                    txByLinkedDebtId.set(did, tx);
                }
            }
        }
        if (tx.debtRecordId) {
            if (!isDebtRepaymentLike(tx)) {
                if (!txByLinkedDebtId.has(tx.debtRecordId)) {
                    txByLinkedDebtId.set(tx.debtRecordId, tx);
                }
            } else if (!tx.debtPaymentId) {
                const list = explicitRepaymentTxsByDebtId.get(tx.debtRecordId) ?? [];
                list.push(tx);
                explicitRepaymentTxsByDebtId.set(tx.debtRecordId, list);
            }
        }

        const txDate = toValidDate(tx.date);
        if (!txDate) continue;
        const ts = txDate.getTime();
        if (ts > todayEndMs) continue;

        const deltas = getTransactionAccountDeltas(tx, (id) => leafAccountMap.get(id)?.type, false);
        for (const [accId, delta] of deltas.entries()) {
            const leafAcc = leafAccountMap.get(accId);
            if (!leafAcc) {
                if (!nonLeafAccountIds.has(accId)) {
                    flagNotice('ARCHIVED_POOL_OR_ORPHAN_TX');
                }
                continue;
            }
            recordEventTimestamp(ts);
            if (leafAcc.type === 'credit') {
                events.push({ timestamp: ts, kind: 'creditCard', delta });
            } else {
                events.push({ timestamp: ts, kind: 'cashAndBank', delta });
            }
        }
    }

    // Leg 2: Investments (investment_logs, log.date)
    for (const log of investmentLogs) {
        if (!activeHoldingIds.has(log.holdingId)) continue;
        const logDate = toValidDate(log.date);
        if (!logDate) continue;
        const ts = logDate.getTime();
        if (ts > todayEndMs) continue;

        recordEventTimestamp(ts);
        let delta = 0;
        if (log.type === 'contribution') {
            delta = round2(log.amount || 0);
        } else if (log.type === 'withdrawal') {
            delta = round2(-(log.amount || 0));
        } else if (log.type === 'dividend') {
            delta = log.reinvestIntoValue === true ? round2(log.amount || 0) : 0;
        } else if (log.type === 'valuation_update') {
            if (typeof log.previousCurrentValue === 'number' && Number.isFinite(log.previousCurrentValue)) {
                delta = round2((log.amount || 0) - log.previousCurrentValue);
            } else {
                delta = 0;
                flagNotice('LEGACY_VALUATION_NO_PREVIOUS');
            }
        }

        if (delta !== 0) {
            events.push({ timestamp: ts, kind: 'investment', delta });
        }
    }

    // Leg 3: Contacts (debt_records + debt_payments)
    const debtById = new Map<string, DebtRecord>();
    for (const debt of debtRecords) {
        if (debt.id) debtById.set(debt.id, debt);
    }

    const resolveDebtLinkedTx = (debt: DebtRecord): Transaction | undefined => {
        return (
            (debt.transactionId ? txById.get(debt.transactionId) : undefined) ??
            (debt.parentTransactionId ? txById.get(debt.parentTransactionId) : undefined) ??
            (debt.id ? txByLinkedDebtId.get(debt.id) : undefined)
        );
    };

    // 3a. Debt creations
    for (const debt of debtRecords) {
        if (!debt.contactId || !contactBalanceMap.has(debt.contactId)) continue;
        const linkedTx = resolveDebtLinkedTx(debt);
        const createDate =
            toValidDate(linkedTx?.date) ??
            toValidDate(debt.date) ??
            toValidDate(debt.createdAt);
        if (!createDate) continue;
        const ts = createDate.getTime();
        if (ts > todayEndMs) continue;

        const amt = round2(debt.amount || 0);
        const delta = debt.type === 'receivable' ? amt : -amt;
        recordEventTimestamp(ts);
        if (delta !== 0) {
            events.push({ timestamp: ts, kind: 'contact', contactId: debt.contactId, delta });
        }
    }

    // 3b. Granular debt_payments settlements
    const loggedPaymentSumByDebtId = new Map<string, number>();
    for (const p of debtPayments) {
        if (p.debtRecordId) {
            loggedPaymentSumByDebtId.set(
                p.debtRecordId,
                round2((loggedPaymentSumByDebtId.get(p.debtRecordId) ?? 0) + (p.amount || 0))
            );
        }

        const parent = p.debtRecordId ? debtById.get(p.debtRecordId) : undefined;
        const cid = p.contactId || parent?.contactId;
        if (!cid || !contactBalanceMap.has(cid)) continue;

        const linkedPayTx = p.transactionId ? txById.get(p.transactionId) : undefined;
        const debtType = parent?.type ?? linkedPayTx?.debtType;
        if (!debtType) continue;

        const payDate =
            toValidDate(p.date) ??
            toValidDate(linkedPayTx?.date) ??
            toValidDate(p.createdAt);
        if (!payDate) continue;
        const ts = payDate.getTime();
        if (ts > todayEndMs) continue;

        const amt = round2(p.amount || 0);
        const delta = debtType === 'receivable' ? -amt : amt;
        recordEventTimestamp(ts);
        if (delta !== 0) {
            events.push({ timestamp: ts, kind: 'contact', contactId: cid, delta });
        }
    }

    // 3c. Legacy settled debts without matching debt_payments (zero fuzzy matching)
    for (const debt of debtRecords) {
        if (!debt.contactId || !contactBalanceMap.has(debt.contactId)) continue;
        const loggedSum = debt.id ? (loggedPaymentSumByDebtId.get(debt.id) ?? 0) : 0;
        const unlogged = round2((debt.amountSettled || 0) - loggedSum);
        if (unlogged <= 0.005) continue;

        flagNotice('LEGACY_SETTLED_DEBT_NO_PAYMENTS');
        let remainingUnlogged = unlogged;

        const explicitTxs = debt.id ? (explicitRepaymentTxsByDebtId.get(debt.id) ?? []) : [];
        for (const repTx of explicitTxs) {
            if (remainingUnlogged <= 0.005) break;
            const repAmt = round2(Math.min(remainingUnlogged, repTx.amount || 0));
            if (repAmt <= 0.005) continue;

            const repDate = toValidDate(repTx.date);
            if (repDate && repDate.getTime() <= todayEndMs) {
                const repTs = repDate.getTime();
                const repDelta = debt.type === 'receivable' ? -repAmt : repAmt;
                recordEventTimestamp(repTs);
                if (repDelta !== 0) {
                    events.push({ timestamp: repTs, kind: 'contact', contactId: debt.contactId, delta: repDelta });
                }
            }
            remainingUnlogged = round2(remainingUnlogged - repAmt);
        }

        if (remainingUnlogged > 0.005) {
            const linkedTx = resolveDebtLinkedTx(debt);
            const createDate =
                toValidDate(linkedTx?.date) ??
                toValidDate(debt.date) ??
                toValidDate(debt.createdAt);
            const fallbackDate =
                toValidDate(debt.settledAt) ??
                toValidDate(debt.updatedAt) ??
                createDate;
            if (fallbackDate && fallbackDate.getTime() <= todayEndMs) {
                const fbTs = fallbackDate.getTime();
                const remDelta = debt.type === 'receivable' ? -remainingUnlogged : remainingUnlogged;
                recordEventTimestamp(fbTs);
                if (remDelta !== 0) {
                    events.push({ timestamp: fbTs, kind: 'contact', contactId: debt.contactId, delta: remDelta });
                }
            }
        }
    }

    // Leg 4: Escrow (escrow_entries, entry.date)
    for (const entry of escrowEntries) {
        if (archivedPoolIds.has(entry.poolId)) {
            flagNotice('ARCHIVED_POOL_OR_ORPHAN_TX');
            continue;
        }
        if (!activePoolIds.has(entry.poolId)) {
            continue;
        }

        const entryDate = toValidDate(entry.date);
        if (!entryDate) continue;
        const ts = entryDate.getTime();
        if (ts > todayEndMs) continue;

        recordEventTimestamp(ts);
        let delta = 0;
        if (entry.type === 'deposit') {
            delta = round2(entry.amount || 0);
        } else if (entry.type === 'refund') {
            delta = round2(-(entry.amount || 0));
        } else if (entry.type === 'bill_drawdown') {
            delta = round2(-(entry.totalEscrowDrawn || 0));
        }

        if (delta !== 0) {
            events.push({ timestamp: ts, kind: 'escrow', delta });
        }
    }

    // -------------------------------------------------------------------------
    // 3. SORT EVENTS DESCENDING & GENERATE BUCKETS
    // -------------------------------------------------------------------------
    events.sort((a, b) => b.timestamp - a.timestamp);

    const windowStart = resolveHorizonStart(horizon, asOfNow, earliestEventMs);
    const bucketSpecs = buildBucketSpecs(windowStart, asOfNow, todayEndMs, granularity);

    const applyRollback = (ev: RollbackEvent) => {
        switch (ev.kind) {
            case 'cashAndBank':
                runningCashAndBank = round2(runningCashAndBank - ev.delta);
                break;
            case 'creditCard':
                runningCreditCards = round2(runningCreditCards - ev.delta);
                break;
            case 'investment':
                runningInvestments = round2(runningInvestments - ev.delta);
                break;
            case 'contact': {
                const oldBal = contactBalanceMap.get(ev.contactId) ?? 0;
                const newBal = round2(oldBal - ev.delta);
                contactBalanceMap.set(ev.contactId, newBal);
                runningReceivables = round2(runningReceivables + (Math.max(0, newBal) - Math.max(0, oldBal)));
                runningPayables = round2(runningPayables + (Math.max(0, -newBal) - Math.max(0, -oldBal)));
                break;
            }
            case 'escrow':
                runningEscrowLiability = round2(runningEscrowLiability - ev.delta);
                break;
        }
    };

    const points: NetWorthHistoryPoint[] = new Array(bucketSpecs.length);
    let eventIdx = 0;

    for (let i = bucketSpecs.length - 1; i >= 0; i--) {
        const spec = bucketSpecs[i];
        const cutoffMs = spec.asOfDate.getTime();
        while (eventIdx < events.length && events[eventIdx].timestamp > cutoffMs) {
            applyRollback(events[eventIdx]);
            eventIdx++;
        }

        const assets = round2(runningCashAndBank + runningReceivables + runningInvestments);
        const liabilities = round2(runningCreditCards + runningPayables + runningEscrowLiability);
        const netWorth = round2(assets - liabilities);

        points[i] = {
            key: spec.key,
            label: spec.label,
            tooltipLabel: spec.tooltipLabel,
            asOfDate: spec.asOfDate,
            isClampedCurrent: spec.isClampedCurrent,
            netWorth,
            assets,
            liabilities,
            breakdown: {
                cashAndBank: runningCashAndBank,
                receivables: runningReceivables,
                investments: runningInvestments,
                creditCards: runningCreditCards,
                payables: runningPayables,
                unearnedRevenue: runningEscrowLiability
            }
        };
    }

    // -------------------------------------------------------------------------
    // 4. PRE-HISTORY BASELINE & SUMMARY
    // -------------------------------------------------------------------------
    while (eventIdx < events.length) {
        applyRollback(events[eventIdx]);
        eventIdx++;
    }

    const impliedBaselineAssets = round2(runningCashAndBank + runningReceivables + runningInvestments);
    const impliedBaselineLiabilities = round2(runningCreditCards + runningPayables + runningEscrowLiability);
    const impliedBaselineNW = round2(impliedBaselineAssets - impliedBaselineLiabilities);

    const hasAnyLiveEntity =
        leafAccounts.length > 0 ||
        contacts.length > 0 ||
        investments.length > 0 ||
        subscriptionPools.some((p) => !p.isArchived);

    const hasBaselineResidual =
        Math.abs(runningCashAndBank) > 0.01 ||
        Math.abs(runningReceivables) > 0.01 ||
        Math.abs(runningInvestments) > 0.01 ||
        Math.abs(runningCreditCards) > 0.01 ||
        Math.abs(runningPayables) > 0.01 ||
        Math.abs(runningEscrowLiability) > 0.01;

    const hasImpliedBaseline = hasAnyLiveEntity && hasBaselineResidual;
    if (hasImpliedBaseline) {
        flagNotice('UNLOGGED_OPENING_BASELINE');
    }

    const startNW = points[0]?.netWorth ?? 0;
    const endNW = points[points.length - 1]?.netWorth ?? 0;
    const netChange = round2(endNW - startNW);
    const pctChange = Math.abs(startNW) < 0.01 ? null : round2((netChange / Math.abs(startNW)) * 100);

    const legacyNotices: NetWorthLegacyNotice[] = [];
    for (const code of NOTICE_ORDER) {
        const count = noticeCounts.get(code) ?? 0;
        if (count > 0) {
            legacyNotices.push({
                code,
                count,
                message: NOTICE_MESSAGES[code]
            });
        }
    }

    return {
        points,
        summary: {
            startNW,
            endNW,
            netChange,
            pctChange,
            impliedBaselineNW,
            hasImpliedBaseline,
            legacyNotices
        },
        granularity,
        horizon,
        asOfNow
    };
}
