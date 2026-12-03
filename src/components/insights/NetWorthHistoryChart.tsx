/**
 * @purpose Interactive Net Worth Historical Line/Area Chart component for Insights -> Balance Sheet (#57 / AGE-50).
 *          Lazily subscribes to the 3 historical sub-ledgers (`investment_logs`, `debt_payments`, `escrow_entries`)
 *          only while mounted in the Balance Sheet tab, and renders the pure `buildNetWorthHistory` trajectory
 *          with 5 granularities, 5 independent horizons, toggleable Assets/Liabilities overlays, and M1 legacy transparency.
 *
 * @primitive NetWorthHistoryChart (Domain: EXP)
 *
 * @invariant 1. Mounted exclusively inside the `balance_sheet` tab -> 0 extra Firestore reads on other tabs/routes.
 * @invariant 2. Independent horizon & granularity controls are strictly decoupled from `PeriodContext`.
 * @invariant 3. Final plotted bucket always anchors to today's live Statement of Financial Position.
 *
 * @sideEffects Establishes 3 real-time Firestore `onSnapshot` listeners scoped to `userId` with clean unmount teardown.
 *
 * @whyNot Subscribing in FinancialDataContext: Keeping sub-ledger listeners lazy inside this tab-scoped component
 *         avoids unnecessary Firestore reads across Dashboard, Debts, and non-Balance-Sheet Insights tabs.
 */

import { useState, useEffect, useMemo } from 'react';
import {
    Area,
    CartesianGrid,
    ComposedChart,
    Line,
    ReferenceLine,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis
} from 'recharts';
import { Info, Loader2, TrendingDown, TrendingUp } from 'lucide-react';
import {
    subscribeToAllDebtPayments,
    subscribeToAllEscrowEntries,
    subscribeToInvestmentLogs,
    type Account,
    type Contact,
    type DebtPayment,
    type DebtRecord,
    type EscrowLedgerEntry,
    type InvestmentHolding,
    type InvestmentLog,
    type SubscriptionPool,
    type Transaction
} from '../../firebase/db';
import { formatCompactCurrency, formatCurrency, formatPercentage } from '../../utils/formatters';
import {
    buildNetWorthHistory,
    NET_WORTH_GRANULARITY_OPTIONS,
    NET_WORTH_HORIZON_OPTIONS,
    type NetWorthGranularity,
    type NetWorthHistoryPoint,
    type NetWorthHorizon
} from '../../utils/netWorthHistory';
import './NetWorthHistoryChart.css';

/**
 * @purpose Props accepted by NetWorthHistoryChart from InsightsPage live context state.
 */
export interface NetWorthHistoryChartProps {
    userId?: string;
    accounts: Account[];
    contacts: Contact[];
    transactions: Transaction[];
    debtRecords: DebtRecord[];
    investments: InvestmentHolding[];
    subscriptionPools: SubscriptionPool[];
}

interface NetWorthTooltipProps {
    active?: boolean;
    payload?: ReadonlyArray<{ payload?: NetWorthHistoryPoint }>;
    showAssets: boolean;
    showLiabilities: boolean;
}

/**
 * @purpose Custom Recharts tooltip rendering point-in-time Net Worth, Assets, Liabilities, and sub-ledger breakdowns.
 */
function NetWorthTooltip({ active, payload, showAssets, showLiabilities }: NetWorthTooltipProps) {
    if (!active || !payload || payload.length === 0) {
        return null;
    }

    const point = payload[0]?.payload;
    if (!point) {
        return null;
    }

    const { breakdown } = point;

    return (
        <div className="nw-tooltip">
            <div className="nw-tooltip-title">
                {point.tooltipLabel}
            </div>
            <div className="nw-tooltip-row primary">
                <span>Net Worth</span>
                <span className="nw-tooltip-val">{formatCurrency(point.netWorth)}</span>
            </div>
            <div className={`nw-tooltip-row ${showAssets ? 'assets' : ''}`}>
                <span>Assets</span>
                <span className="nw-tooltip-val">{formatCurrency(point.assets)}</span>
            </div>
            <div className={`nw-tooltip-row ${showLiabilities ? 'liabilities' : ''}`}>
                <span>Liabilities</span>
                <span className="nw-tooltip-val">{formatCurrency(point.liabilities)}</span>
            </div>
            <div className="nw-tooltip-divider" />
            <div className="nw-tooltip-row nw-tooltip-sub">
                <span>Cash &amp; Bank</span>
                <span className="nw-tooltip-val">{formatCurrency(breakdown.cashAndBank)}</span>
            </div>
            {breakdown.investments !== 0 && (
                <div className="nw-tooltip-row nw-tooltip-sub">
                    <span>Investments</span>
                    <span className="nw-tooltip-val">{formatCurrency(breakdown.investments)}</span>
                </div>
            )}
            {breakdown.receivables !== 0 && (
                <div className="nw-tooltip-row nw-tooltip-sub">
                    <span>Receivables</span>
                    <span className="nw-tooltip-val">{formatCurrency(breakdown.receivables)}</span>
                </div>
            )}
            {breakdown.creditCards !== 0 && (
                <div className="nw-tooltip-row nw-tooltip-sub">
                    <span>Credit Cards</span>
                    <span className="nw-tooltip-val">{formatCurrency(breakdown.creditCards)}</span>
                </div>
            )}
            {breakdown.payables !== 0 && (
                <div className="nw-tooltip-row nw-tooltip-sub">
                    <span>Payables</span>
                    <span className="nw-tooltip-val">{formatCurrency(breakdown.payables)}</span>
                </div>
            )}
            {breakdown.unearnedRevenue !== 0 && (
                <div className="nw-tooltip-row nw-tooltip-sub">
                    <span>Held Escrow</span>
                    <span className="nw-tooltip-val">{formatCurrency(breakdown.unearnedRevenue)}</span>
                </div>
            )}
        </div>
    );
}

/**
 * @purpose Renders the Net Worth History card with frequency/horizon selectors, Assets/Liabilities overlays,
 *          Recharts ComposedChart, and M1 legacy transparency caption.
 *
 * @primitive NetWorthHistoryChart (Domain: EXP)
 */
export default function NetWorthHistoryChart({
    userId,
    accounts,
    contacts,
    transactions,
    debtRecords,
    investments,
    subscriptionPools
}: NetWorthHistoryChartProps) {
    const [granularity, setGranularity] = useState<NetWorthGranularity>('monthly');
    const [horizon, setHorizon] = useState<NetWorthHorizon>('6M');
    const [showAssets, setShowAssets] = useState<boolean>(false);
    const [showLiabilities, setShowLiabilities] = useState<boolean>(false);

    const [prevUserId, setPrevUserId] = useState<string | undefined>(userId);
    const [investmentLogs, setInvestmentLogs] = useState<InvestmentLog[]>([]);
    const [debtPayments, setDebtPayments] = useState<DebtPayment[]>([]);
    const [escrowEntries, setEscrowEntries] = useState<EscrowLedgerEntry[]>([]);
    const [logsLoaded, setLogsLoaded] = useState<boolean>(!userId);
    const [paymentsLoaded, setPaymentsLoaded] = useState<boolean>(!userId);
    const [escrowLoaded, setEscrowLoaded] = useState<boolean>(!userId);

    if (userId !== prevUserId) {
        setPrevUserId(userId);
        setInvestmentLogs([]);
        setDebtPayments([]);
        setEscrowEntries([]);
        setLogsLoaded(!userId);
        setPaymentsLoaded(!userId);
        setEscrowLoaded(!userId);
    }

    useEffect(() => {
        if (!userId) return;

        let cancelled = false;

        const unsubLogs = subscribeToInvestmentLogs(
            userId,
            (logs) => {
                if (!cancelled) {
                    setInvestmentLogs(logs);
                    setLogsLoaded(true);
                }
            },
            (err) => {
                console.error('Error subscribing to investment logs for net worth history:', err);
                if (!cancelled) setLogsLoaded(true);
            }
        );

        const unsubPayments = subscribeToAllDebtPayments(
            userId,
            (payments) => {
                if (!cancelled) {
                    setDebtPayments(payments);
                    setPaymentsLoaded(true);
                }
            },
            (err) => {
                console.error('Error subscribing to debt payments for net worth history:', err);
                if (!cancelled) setPaymentsLoaded(true);
            }
        );

        const unsubEscrow = subscribeToAllEscrowEntries(
            userId,
            (entries) => {
                if (!cancelled) {
                    setEscrowEntries(entries);
                    setEscrowLoaded(true);
                }
            },
            (err) => {
                console.error('Error subscribing to escrow entries for net worth history:', err);
                if (!cancelled) setEscrowLoaded(true);
            }
        );

        return () => {
            cancelled = true;
            unsubLogs();
            unsubPayments();
            unsubEscrow();
        };
    }, [userId]);

    const isSyncing = Boolean(userId) && (!logsLoaded || !paymentsLoaded || !escrowLoaded);

    const history = useMemo(() => {
        return buildNetWorthHistory({
            accounts,
            contacts,
            transactions,
            debtRecords,
            debtPayments,
            investments,
            investmentLogs,
            subscriptionPools,
            escrowEntries,
            granularity,
            horizon
        });
    }, [
        accounts,
        contacts,
        transactions,
        debtRecords,
        debtPayments,
        investments,
        investmentLogs,
        subscriptionPools,
        escrowEntries,
        granularity,
        horizon
    ]);

    const { netChange, pctChange, legacyNotices } = history.summary;
    const deltaTone = netChange > 0.005 ? 'positive' : netChange < -0.005 ? 'negative' : 'neutral';
    const deltaPrefix = netChange > 0.005 ? '+' : '';
    const pctSuffix = pctChange !== null ? ` (${formatPercentage(pctChange, 1, true)})` : '';

    const hasNegative = useMemo(() => {
        return history.points.some(
            (pt) =>
                pt.netWorth < 0 ||
                (showAssets && pt.assets < 0) ||
                (showLiabilities && pt.liabilities < 0)
        );
    }, [history.points, showAssets, showLiabilities]);

    return (
        <section className="nw-history-card" aria-label="Net Worth History">
            <div className="nw-history-header">
                <div className="nw-title-block">
                    <div className="nw-title-row">
                        <h2>Net Worth History</h2>
                        <span className={`nw-delta-badge ${deltaTone}`} data-testid="nw-delta-badge">
                            {deltaTone === 'positive' && <TrendingUp size={13} aria-hidden="true" />}
                            {deltaTone === 'negative' && <TrendingDown size={13} aria-hidden="true" />}
                            <span>{`${deltaPrefix}${formatCurrency(netChange)}${pctSuffix}`}</span>
                        </span>
                        {isSyncing && (
                            <span className="nw-sync-badge" role="status">
                                <Loader2 size={12} className="spin" aria-hidden="true" />
                                <span>Syncing sub-ledgers...</span>
                            </span>
                        )}
                    </div>
                </div>

                <div className="nw-control-group" role="group" aria-label="Overlay series">
                    <button
                        type="button"
                        className="nw-pill-btn nw-overlay-btn"
                        data-overlay="assets"
                        aria-pressed={showAssets}
                        onClick={() => setShowAssets((prev) => !prev)}
                    >
                        <span className="nw-swatch" style={{ backgroundColor: '#3fb950' }} aria-hidden="true" />
                        <span>Assets</span>
                    </button>
                    <button
                        type="button"
                        className="nw-pill-btn nw-overlay-btn"
                        data-overlay="liabilities"
                        aria-pressed={showLiabilities}
                        onClick={() => setShowLiabilities((prev) => !prev)}
                    >
                        <span className="nw-swatch" style={{ backgroundColor: '#ff7b72' }} aria-hidden="true" />
                        <span>Liabilities</span>
                    </button>
                </div>
            </div>

            <div className="nw-controls-row">
                <div className="nw-control-group" role="group" aria-label="Time horizon">
                    {NET_WORTH_HORIZON_OPTIONS.map((opt) => (
                        <button
                            key={opt.value}
                            type="button"
                            className="nw-pill-btn"
                            data-horizon={opt.value}
                            aria-pressed={horizon === opt.value}
                            onClick={() => setHorizon(opt.value)}
                        >
                            {opt.label}
                        </button>
                    ))}
                </div>

                <div className="nw-control-group" role="group" aria-label="Chart frequency">
                    {NET_WORTH_GRANULARITY_OPTIONS.map((opt) => (
                        <button
                            key={opt.value}
                            type="button"
                            className="nw-pill-btn"
                            data-granularity={opt.value}
                            aria-pressed={granularity === opt.value}
                            onClick={() => setGranularity(opt.value)}
                        >
                            {opt.label}
                        </button>
                    ))}
                </div>
            </div>

            <div className="nw-chart-canvas">
                <ResponsiveContainer width="100%" height="100%" minWidth={1} minHeight={1}>
                    <ComposedChart data={history.points} margin={{ top: 10, right: 12, left: 4, bottom: 0 }}>
                        <defs>
                            <linearGradient id="nwAreaGrad" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="5%" stopColor="#58a6ff" stopOpacity={0.28} />
                                <stop offset="95%" stopColor="#58a6ff" stopOpacity={0} />
                            </linearGradient>
                        </defs>
                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#21262d" />
                        <XAxis
                            dataKey="label"
                            minTickGap={24}
                            axisLine={false}
                            tickLine={false}
                            tick={{ fill: '#8b949e', fontSize: 11 }}
                            dy={6}
                        />
                        <YAxis
                            width={60}
                            axisLine={false}
                            tickLine={false}
                            tick={{ fill: '#8b949e', fontSize: 11 }}
                            tickFormatter={(v: number) => formatCompactCurrency(v)}
                        />
                        {hasNegative && (
                            <ReferenceLine y={0} stroke="#6e7681" strokeDasharray="3 3" />
                        )}
                        <Tooltip
                            content={
                                <NetWorthTooltip
                                    showAssets={showAssets}
                                    showLiabilities={showLiabilities}
                                />
                            }
                        />
                        <Area
                            type="monotone"
                            dataKey="netWorth"
                            name="Net Worth"
                            stroke="#58a6ff"
                            strokeWidth={2.5}
                            fill="url(#nwAreaGrad)"
                            fillOpacity={1}
                            dot={history.points.length <= 24 ? { r: 2.5, fill: '#58a6ff' } : false}
                            isAnimationActive={false}
                        />
                        {showAssets && (
                            <Line
                                type="monotone"
                                dataKey="assets"
                                name="Assets"
                                stroke="#3fb950"
                                strokeWidth={2}
                                dot={history.points.length === 1 ? { r: 3, fill: '#3fb950' } : false}
                                isAnimationActive={false}
                            />
                        )}
                        {showLiabilities && (
                            <Line
                                type="monotone"
                                dataKey="liabilities"
                                name="Liabilities"
                                stroke="#ff7b72"
                                strokeWidth={2}
                                strokeDasharray="5 3"
                                dot={history.points.length === 1 ? { r: 3, fill: '#ff7b72' } : false}
                                isAnimationActive={false}
                            />
                        )}
                    </ComposedChart>
                </ResponsiveContainer>
            </div>

            {legacyNotices.length > 0 && (
                <div className="nw-legacy-caption" data-testid="nw-legacy-caption">
                    <Info size={14} aria-hidden="true" />
                    <span>{legacyNotices.map((n) => n.message).join(' ')}</span>
                </div>
            )}
        </section>
    );
}
