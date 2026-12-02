/**
 * @purpose Shared filterable, sortable Investment Event History workspace rendered across both the
 *          Portfolio-Wide Event History tab and the per-holding InvestmentHistoryModal.
 *
 * @primitive InvestmentHistoryList (Domain: EXP)
 * @invariant 1. Delegates filtering, sorting, and capability projection strictly to projectInvestmentHistory().
 * @invariant 2. Delegates summary totals and 8-decimal net unit calculations strictly to summarizeInvestmentHistory().
 * @invariant 3. Desktop table (> 768px) and mobile card list (<= 768px) share identical projected data and action handlers.
 * @sideEffects Pure presentation + callbacks; zero direct Firestore writes.
 */

import { useMemo, useState } from 'react';
import {
    ArrowUpDown,
    Edit2,
    History,
    Plus,
    RotateCcw,
    Search,
    Trash2
} from 'lucide-react';

import type {
    InvestmentHolding,
    InvestmentLog,
    InvestmentLogLinkageState
} from '../../types/accounting';
import {
    formatQuantity8,
    projectInvestmentHistory,
    summarizeInvestmentHistory,
    type InvestmentHistoryFilters,
    type ProjectedInvestmentHistoryItem
} from '../../utils/investmentLedger';
import { formatCurrency } from '../../utils/formatters';

/**
 * @purpose Props configuring InvestmentHistoryList for portfolio-wide or single-holding event history display.
 */
export interface InvestmentHistoryListProps {
    logs: InvestmentLog[];
    holdings: InvestmentHolding[];
    scopedHoldingId?: string;
    onEditLog: (item: ProjectedInvestmentHistoryItem) => void;
    onDeleteLog: (item: ProjectedInvestmentHistoryItem) => void;
    onLogNewForHolding?: (holding: InvestmentHolding) => void;
}

/**
 * @purpose Formats a Date into a concise locale date string for history rows.
 */
function formatHistoryDate(date: Date): string {
    return date.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
    });
}

/**
 * @purpose Maps a ProjectedInvestmentHistoryItem to its semantic sync pill modifier class.
 */
function getSyncPillClass(item: ProjectedInvestmentHistoryItem): string {
    if (item.type === 'valuation_update') return 'is-valuation';
    if (item.linkageState === 'bidirectionally_linked') return 'is-linked';
    if (item.linkageState === 'legacy_linked') return 'is-legacy';
    return 'is-holding-only';
}

/**
 * @purpose Maps an event type to its semantic event badge modifier class.
 */
function getEventBadgeClass(type: InvestmentLog['type']): string {
    if (type === 'contribution') return 'is-contribution';
    if (type === 'dividend') return 'is-dividend';
    if (type === 'withdrawal') return 'is-withdrawal';
    return 'is-valuation';
}

/**
 * @purpose Renders filter controls, summary strip, and responsive table/cards for investment event logs.
 */
export function InvestmentHistoryList({
    logs,
    holdings,
    scopedHoldingId,
    onEditLog,
    onDeleteLog,
    onLogNewForHolding
}: InvestmentHistoryListProps) {
    const [selectedHoldingId, setSelectedHoldingId] = useState<string>('');
    const [selectedEventType, setSelectedEventType] = useState<'all' | InvestmentLog['type']>('all');
    const [selectedSyncState, setSelectedSyncState] = useState<'all' | InvestmentLogLinkageState>('all');
    const [searchQuery, setSearchQuery] = useState<string>('');
    const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc');

    const scopedHolding = useMemo(
        () => (scopedHoldingId ? holdings.find(h => h.id === scopedHoldingId) ?? null : null),
        [holdings, scopedHoldingId]
    );

    const holdingFilterOptions = useMemo(() => {
        if (scopedHoldingId) return { active: [], archived: [] };
        const sortedHoldings = [...holdings]
            .filter(h => Boolean(h.id))
            .sort((a, b) => a.name.localeCompare(b.name));
        const activeIds = new Set(sortedHoldings.map(h => h.id!));
        const archivedMap = new Map<string, string>();
        for (const l of logs) {
            if (l.holdingId && !activeIds.has(l.holdingId) && !archivedMap.has(l.holdingId)) {
                archivedMap.set(l.holdingId, l.holdingName || 'Deleted Holding');
            }
        }
        const archived = Array.from(archivedMap.entries())
            .map(([id, name]) => ({ id, name }))
            .sort((a, b) => a.name.localeCompare(b.name));
        return { active: sortedHoldings, archived };
    }, [holdings, logs, scopedHoldingId]);

    const filters = useMemo<InvestmentHistoryFilters>(() => ({
        holdingId: scopedHoldingId || (selectedHoldingId || undefined),
        eventTypes: selectedEventType === 'all' ? undefined : [selectedEventType],
        linkageStates: selectedSyncState === 'all' ? undefined : [selectedSyncState],
        searchQuery: searchQuery.trim() || undefined,
        sortOrder
    }), [scopedHoldingId, selectedHoldingId, selectedEventType, selectedSyncState, searchQuery, sortOrder]);

    const items = useMemo(
        () => projectInvestmentHistory(logs, holdings, filters),
        [logs, holdings, filters]
    );

    const summary = useMemo(
        () => summarizeInvestmentHistory(items),
        [items]
    );

    const hasActiveFilters = Boolean(
        (!scopedHoldingId && selectedHoldingId !== '') ||
        selectedEventType !== 'all' ||
        selectedSyncState !== 'all' ||
        searchQuery.trim() !== '' ||
        sortOrder !== 'desc'
    );

    const handleResetFilters = () => {
        setSelectedHoldingId('');
        setSelectedEventType('all');
        setSelectedSyncState('all');
        setSearchQuery('');
        setSortOrder('desc');
    };

    const hasSourceLogs = useMemo(() => {
        if (scopedHoldingId) {
            return logs.some(l => l.holdingId === scopedHoldingId);
        }
        return logs.length > 0;
    }, [logs, scopedHoldingId]);

    const netUnitLabel = scopedHolding?.symbol?.trim() || items[0]?.holdingSymbol?.trim() || 'units';

    return (
        <div className="inv-history-workspace">
            {/* Filter Controls */}
            <div className="inv-history-filters">
                {!scopedHoldingId && (
                    <select
                        className="inv-history-select"
                        aria-label="Filter by holding"
                        value={selectedHoldingId}
                        onChange={e => setSelectedHoldingId(e.target.value)}
                    >
                        <option value="">All Holdings</option>
                        {holdingFilterOptions.active.map(h => (
                            <option key={h.id} value={h.id}>
                                {h.name}{h.symbol ? ` (${h.symbol})` : ''}
                            </option>
                        ))}
                        {holdingFilterOptions.archived.map(arch => (
                            <option key={arch.id} value={arch.id}>
                                {arch.name} (Deleted / Archived)
                            </option>
                        ))}
                    </select>
                )}

                <select
                    className="inv-history-select"
                    aria-label="Filter by event type"
                    value={selectedEventType}
                    onChange={e => setSelectedEventType(e.target.value as 'all' | InvestmentLog['type'])}
                >
                    <option value="all">All Types</option>
                    <option value="contribution">Contribution</option>
                    <option value="dividend">Dividend</option>
                    <option value="withdrawal">Withdrawal</option>
                    <option value="valuation_update">Valuation Update</option>
                </select>

                <select
                    className="inv-history-select"
                    aria-label="Filter by Home sync status"
                    value={selectedSyncState}
                    onChange={e => setSelectedSyncState(e.target.value as 'all' | InvestmentLogLinkageState)}
                >
                    <option value="all">All Sync States</option>
                    <option value="bidirectionally_linked">Synced to Home</option>
                    <option value="legacy_linked">Legacy Sync</option>
                    <option value="holding_only">Holding Only</option>
                </select>

                <div className="inv-history-search-wrap">
                    <Search size={14} className="inv-history-search-icon" aria-hidden="true" />
                    <input
                        type="search"
                        className="inv-history-search"
                        aria-label="Search event history"
                        value={searchQuery}
                        onChange={e => setSearchQuery(e.target.value)}
                        placeholder="Search holding, account, note..."
                    />
                </div>

                <div className="inv-history-filter-actions">
                    <button
                        type="button"
                        className="inv-history-sort-btn"
                        aria-pressed={sortOrder === 'asc'}
                        onClick={() => setSortOrder(prev => (prev === 'desc' ? 'asc' : 'desc'))}
                        title="Toggle date sort order"
                    >
                        <ArrowUpDown size={14} aria-hidden="true" />
                        <span>{sortOrder === 'desc' ? 'Newest' : 'Oldest'}</span>
                    </button>

                    {hasActiveFilters && (
                        <button
                            type="button"
                            className="inv-history-reset-btn"
                            onClick={handleResetFilters}
                        >
                            <RotateCcw size={13} aria-hidden="true" />
                            <span>Reset</span>
                        </button>
                    )}
                </div>
            </div>

            {/* Summary Strip */}
            <div className="inv-history-summary-strip">
                <div className="inv-history-stat">
                    <span className="inv-history-stat-label">Events</span>
                    <span className="inv-history-stat-val">{summary.totalCount}</span>
                </div>
                <div className="inv-history-stat">
                    <span className="inv-history-stat-label">Contributions</span>
                    <span className="inv-history-stat-val">{formatCurrency(summary.contributionTotal)}</span>
                </div>
                <div className="inv-history-stat">
                    <span className="inv-history-stat-label">Dividends</span>
                    <span className="inv-history-stat-val is-positive">{formatCurrency(summary.dividendTotal)}</span>
                </div>
                <div className="inv-history-stat">
                    <span className="inv-history-stat-label">Withdrawals</span>
                    <span className="inv-history-stat-val">{formatCurrency(summary.withdrawalTotal)}</span>
                </div>
                {summary.totalFees > 0 && (
                    <div className="inv-history-stat">
                        <span className="inv-history-stat-label">Fees</span>
                        <span className="inv-history-stat-val">{formatCurrency(summary.totalFees)}</span>
                    </div>
                )}
                {summary.netQuantityDelta !== null && (
                    <div className="inv-history-stat">
                        <span className="inv-history-stat-label">Net Units</span>
                        <span className="inv-history-stat-val">
                            {summary.netQuantityDelta >= 0 ? '+' : '-'}
                            {formatQuantity8(Math.abs(summary.netQuantityDelta))} {netUnitLabel}
                        </span>
                    </div>
                )}
            </div>

            {/* Empty States vs Table/Card Views */}
            {!hasSourceLogs ? (
                <div className="inv-history-empty">
                    <History size={28} className="inv-history-empty-icon" aria-hidden="true" />
                    <p>
                        {scopedHoldingId
                            ? `No events recorded for ${scopedHolding?.name || 'this holding'} yet.`
                            : 'No investment events recorded yet.'}
                    </p>
                    {scopedHoldingId && scopedHolding && onLogNewForHolding && (
                        <button
                            type="button"
                            className="btn-primary"
                            onClick={() => onLogNewForHolding(scopedHolding)}
                        >
                            <Plus size={15} aria-hidden="true" />
                            <span>Log First Event</span>
                        </button>
                    )}
                </div>
            ) : items.length === 0 ? (
                <div className="inv-history-empty">
                    <p>No investment events match your filters.</p>
                    <button
                        type="button"
                        className="btn-secondary"
                        onClick={handleResetFilters}
                    >
                        Clear Filters
                    </button>
                </div>
            ) : (
                <>
                    {/* Desktop & Tablet Hairline Table (> 768px) */}
                    <div className="inv-history-table-wrapper">
                        <table className="inv-history-table">
                            <thead>
                                <tr>
                                    <th>Date</th>
                                    {!scopedHoldingId && <th>Holding</th>}
                                    <th>Event</th>
                                    <th>Amount &amp; Fee</th>
                                    <th>Units &amp; Price</th>
                                    <th>Home Sync</th>
                                    <th>Notes</th>
                                    <th className="inv-history-actions-col">Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {items.map(item => (
                                    <tr key={item.id || `${item.holdingId}-${item.date.toISOString()}`}>
                                        <td className="inv-history-date-cell">
                                            {formatHistoryDate(item.date)}
                                        </td>

                                        {!scopedHoldingId && (
                                            <td className="inv-history-holding-cell">
                                                <div className="inv-history-holding-name">
                                                    {item.holdingName}
                                                    {item.holdingSymbol && (
                                                        <span className="inv-history-symbol">{item.holdingSymbol}</span>
                                                    )}
                                                </div>
                                                {!item.holdingExists && (
                                                    <span className="inv-history-subline">Deleted holding</span>
                                                )}
                                            </td>
                                        )}

                                        <td>
                                            <div className="inv-history-event-cell">
                                                <span className={`inv-event-badge ${getEventBadgeClass(item.type)}`}>
                                                    {item.typeLabel}
                                                </span>
                                                {item.reinvestIntoValue && (
                                                    <span className="inv-drip-chip" title="Reinvested into holding value (DRIP / Staking)">
                                                        DRIP
                                                    </span>
                                                )}
                                            </div>
                                        </td>

                                        <td className="inv-history-amount-cell">
                                            <div className="inv-history-mono-primary">
                                                {formatCurrency(item.amount)}
                                            </div>
                                            {item.fee > 0 && (
                                                <div className="inv-history-subline">
                                                    Fee: {formatCurrency(item.fee)}
                                                    {item.feeCategory ? ` • ${item.feeCategory}` : ''}
                                                </div>
                                            )}
                                            {item.netCashAmount !== null && item.fee > 0 && (
                                                <div className="inv-history-subline">
                                                    Net cash: {item.netCashAmount < 0 ? '-' : '+'}
                                                    {formatCurrency(Math.abs(item.netCashAmount))}
                                                </div>
                                            )}
                                            {item.type === 'valuation_update' && item.previousCurrentValue !== undefined && (
                                                <div className="inv-history-subline">
                                                    Prev: {formatCurrency(item.previousCurrentValue)}
                                                </div>
                                            )}
                                        </td>

                                        <td className="inv-history-units-cell">
                                            {item.quantityFormatted ? (
                                                <>
                                                    <div className="inv-history-mono-primary">
                                                        {item.quantityFormatted} {item.holdingSymbol || 'units'}
                                                    </div>
                                                    {item.impliedUnitPrice !== undefined && (
                                                        <div className="inv-history-subline">
                                                            @ {formatCurrency(item.impliedUnitPrice)}/{item.holdingSymbol || 'unit'}
                                                        </div>
                                                    )}
                                                </>
                                            ) : (
                                                <span className="inv-history-muted">—</span>
                                            )}
                                        </td>

                                        <td>
                                            <div className="inv-history-sync-cell">
                                                <span
                                                    className={`inv-sync-pill ${getSyncPillClass(item)}`}
                                                    title={item.legacyNotice?.message}
                                                >
                                                    {item.syncBadgeLabel}
                                                </span>
                                                {item.sourceAccountName && (
                                                    <span className="inv-history-subline">
                                                        {item.sourceAccountName}
                                                    </span>
                                                )}
                                            </div>
                                        </td>

                                        <td className="inv-history-note-cell">
                                            <span
                                                className="inv-history-note-text"
                                                title={item.log.note || undefined}
                                            >
                                                {item.log.note || '—'}
                                            </span>
                                        </td>

                                        <td className="inv-history-actions-col">
                                            <div className="inv-history-row-actions">
                                                <button
                                                    type="button"
                                                    className="inv-row-action-btn"
                                                    disabled={!item.capabilities.canEdit}
                                                    title={item.capabilities.editDisabledReason || 'Edit event'}
                                                    aria-label={`Edit ${item.typeLabel} for ${item.holdingName}`}
                                                    onClick={() => onEditLog(item)}
                                                >
                                                    <Edit2 size={14} aria-hidden="true" />
                                                </button>
                                                <button
                                                    type="button"
                                                    className="inv-row-action-btn is-danger"
                                                    disabled={!item.capabilities.canDelete}
                                                    title="Delete event"
                                                    aria-label={`Delete ${item.typeLabel} for ${item.holdingName}`}
                                                    onClick={() => onDeleteLog(item)}
                                                >
                                                    <Trash2 size={14} aria-hidden="true" />
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>

                    {/* Mobile Stacked Card List (<= 768px) */}
                    <div className="inv-history-card-list">
                        {items.map(item => (
                            <article
                                key={item.id || `${item.holdingId}-${item.date.toISOString()}`}
                                className="inv-history-mobile-card"
                            >
                                <div className="inv-history-card-header">
                                    <div className="inv-history-card-badges">
                                        <span className="inv-history-date-cell">
                                            {formatHistoryDate(item.date)}
                                        </span>
                                        <span className={`inv-event-badge ${getEventBadgeClass(item.type)}`}>
                                            {item.typeLabel}
                                        </span>
                                        {item.reinvestIntoValue && (
                                            <span className="inv-drip-chip">DRIP</span>
                                        )}
                                    </div>
                                    <span
                                        className={`inv-sync-pill ${getSyncPillClass(item)}`}
                                        title={item.legacyNotice?.message}
                                    >
                                        {item.syncBadgeLabel}
                                    </span>
                                </div>

                                <div className="inv-history-card-body">
                                    {!scopedHoldingId && (
                                        <div className="inv-history-holding-name">
                                            {item.holdingName}
                                            {item.holdingSymbol && (
                                                <span className="inv-history-symbol">{item.holdingSymbol}</span>
                                            )}
                                        </div>
                                    )}
                                    <div className="inv-history-card-metrics">
                                        <span className="inv-history-mono-primary">
                                            {formatCurrency(item.amount)}
                                        </span>
                                        {item.quantityFormatted && (
                                            <span className="inv-history-mono-units">
                                                {item.quantityFormatted} {item.holdingSymbol || 'units'}
                                            </span>
                                        )}
                                    </div>
                                    {(item.fee > 0 || item.impliedUnitPrice !== undefined || item.type === 'valuation_update') && (
                                        <div className="inv-history-card-submetrics">
                                            {item.fee > 0 && (
                                                <span>Fee: {formatCurrency(item.fee)}</span>
                                            )}
                                            {item.impliedUnitPrice !== undefined && (
                                                <span>
                                                    @ {formatCurrency(item.impliedUnitPrice)}/{item.holdingSymbol || 'unit'}
                                                </span>
                                            )}
                                            {item.type === 'valuation_update' && item.previousCurrentValue !== undefined && (
                                                <span>Prev: {formatCurrency(item.previousCurrentValue)}</span>
                                            )}
                                        </div>
                                    )}
                                </div>

                                <div className="inv-history-card-footer">
                                    <div className="inv-history-card-meta">
                                        {item.sourceAccountName && (
                                            <span className="inv-history-subline">{item.sourceAccountName}</span>
                                        )}
                                        {item.log.note && (
                                            <span className="inv-history-note-text">{item.log.note}</span>
                                        )}
                                    </div>
                                    <div className="inv-history-card-actions">
                                        <button
                                            type="button"
                                            className="btn-secondary inv-history-card-btn"
                                            disabled={!item.capabilities.canEdit}
                                            title={item.capabilities.editDisabledReason || 'Edit event'}
                                            onClick={() => onEditLog(item)}
                                        >
                                            <Edit2 size={14} aria-hidden="true" />
                                            <span>Edit</span>
                                        </button>
                                        <button
                                            type="button"
                                            className="btn-secondary inv-history-card-btn is-danger"
                                            disabled={!item.capabilities.canDelete}
                                            onClick={() => onDeleteLog(item)}
                                        >
                                            <Trash2 size={14} aria-hidden="true" />
                                            <span>Delete</span>
                                        </button>
                                    </div>
                                </div>
                            </article>
                        ))}
                    </div>
                </>
            )}
        </div>
    );
}
