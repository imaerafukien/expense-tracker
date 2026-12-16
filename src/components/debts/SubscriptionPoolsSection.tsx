/**
 * @purpose Tab panel rendering shared recurring subscription pools, member runway badges, quick financing actions,
 *          and an expandable audit history drawer with 1-click transaction reversal.
 *
 * @primitive SubscriptionPool (Domain: EXP)
 *
 * @invariant 1. Member runway is calculated deterministically via calculateMemberRunwayMonths.
 * @invariant 2. History drawer allows reverting any escrow deposit, bill payment, or refund atomically.
 *
 * @sideEffects Subscribes to escrow entries when pool history accordion is expanded; triggers modal handles and deletions.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import {
    PlusCircle,
    CreditCard,
    PiggyBank,
    RotateCcw,
    ChevronDown,
    ChevronUp,
    Pencil,
    Trash2,
    CheckCircle2,
    X,
    Tag
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useFinancialData } from '../../context/FinancialDataContext';
import { formatCurrency } from '../../utils/formatters';
import { resolveCategoryHierarchyPath } from '../../utils/categoryTree';
import type { SubscriptionPool, EscrowMember, EscrowLedgerEntry } from '../../types/accounting';
import { calculateMemberRunwayMonths, isReservedPoolBillCategory, type BillPaidFeedback } from '../../utils/escrowAccounting';
import { getPoolEscrowEntries, revertEscrowEntry } from '../../firebase/subscriptionPools';

/**
 * @purpose Props for SubscriptionPoolsSection component.
 */
export interface SubscriptionPoolsSectionProps {
    isActive: boolean;
    pools: SubscriptionPool[];
    billPaidNotice?: BillPaidFeedback | null;
    onDismissBillPaidNotice?: () => void;
    onViewDebtRecords?: () => void;
    onNewPool: () => void;
    onEditPool: (pool: SubscriptionPool) => void;
    onDeposit: (pool: SubscriptionPool, member?: EscrowMember) => void;
    onPayBill: (pool: SubscriptionPool) => void;
    onRefund: (pool: SubscriptionPool, member?: EscrowMember) => void;
    onDeletePool: (pool: SubscriptionPool) => void;
    onChanged?: () => void;
}

/**
 * @purpose Helper to format runway badge color styling based on remaining prepaid months.
 */
function getRunwayBadgeClass(runwayMonths: number): string {
    if (runwayMonths >= 3) return 'runway-pill runway-good';
    if (runwayMonths >= 1) return 'runway-pill runway-warning';
    return 'runway-pill runway-danger';
}

/**
 * @purpose Single pool card rendering seats, runway, and quick actions.
 */
function PoolCard({
    pool,
    onEdit,
    onDeposit,
    onPayBill,
    onRefund,
    onDelete,
    onChanged
}: {
    pool: SubscriptionPool;
    onEdit: () => void;
    onDeposit: (member?: EscrowMember) => void;
    onPayBill: () => void;
    onRefund: (member?: EscrowMember) => void;
    onDelete: () => void;
    onChanged?: () => void;
}) {
    const { user } = useAuth();
    const { categories } = useFinancialData();
    const operatingExpenseCategories = categories.filter(
        c => c.type === 'expense' && !isReservedPoolBillCategory(c.name)
    );
    const resolvedCategoryPath = (pool.defaultCategory || pool.defaultCategoryId)
        ? (resolveCategoryHierarchyPath({
            categoryId: pool.defaultCategoryId,
            categoryName: pool.defaultCategory,
            preferredType: 'expense',
            categories: operatingExpenseCategories
        }).fullPath || pool.defaultCategory)
        : '';
    const [isHistoryExpanded, setIsHistoryExpanded] = useState(false);
    const [entries, setEntries] = useState<EscrowLedgerEntry[]>([]);
    const [isLoadingHistory, setIsLoadingHistory] = useState(false);
    const [revertingId, setRevertingId] = useState<string | null>(null);

    const loadHistory = useCallback(async () => {
        if (!user || !pool.id) return;
        setIsLoadingHistory(true);
        try {
            const list = await getPoolEscrowEntries(user.uid, pool.id);
            setEntries(list);
        } catch (err) {
            console.error('Error loading escrow history:', err);
        } finally {
            setIsLoadingHistory(false);
        }
    }, [user, pool.id]);

    const prevRefreshKeyRef = useRef<string>('');
    useEffect(() => {
        const refreshKey = `${String(pool.updatedAt ?? '')}|${pool.totalEscrowBalance ?? 0}`;
        if (!isHistoryExpanded) {
            prevRefreshKeyRef.current = refreshKey;
            return;
        }
        if (prevRefreshKeyRef.current && prevRefreshKeyRef.current !== refreshKey) {
            void loadHistory();
        }
        prevRefreshKeyRef.current = refreshKey;
    }, [isHistoryExpanded, pool.updatedAt, pool.totalEscrowBalance, loadHistory]);

    const toggleHistory = () => {
        const nextExpanded = !isHistoryExpanded;
        if (nextExpanded) {
            void loadHistory();
        }
        setIsHistoryExpanded(nextExpanded);
    };

    const handleRevert = async (entry: EscrowLedgerEntry) => {
        if (!user || !entry.id) return;
        const confirmMessage = entry.type === 'bill_drawdown' && (entry.totalShortfallReceivable || 0) > 0.005
            ? `Are you sure you want to revert this ${entry.type} of ${formatCurrency(entry.amount)}? This will reverse the account balance, restore member escrow credit, and delete any unsettled shortfall debt records.`
            : `Are you sure you want to revert this ${entry.type} of ${formatCurrency(entry.amount)}? This will reverse the account balance and restore member escrow credit.`;
        if (!window.confirm(confirmMessage)) {
            return;
        }

        setRevertingId(entry.id);
        try {
            await revertEscrowEntry(user.uid, entry.id);
            await loadHistory();
            if (onChanged) onChanged();
        } catch (err: unknown) {
            console.error('Error reverting escrow entry:', err);
            alert(err instanceof Error ? err.message : 'Failed to revert entry.');
        } finally {
            setRevertingId(null);
        }
    };

    return (
        <div className="pool-card">
            <div className="pool-card-header">
                <div>
                    <h3 className="pool-title">{pool.name}</h3>
                    <div className="pool-subtitle">
                        <span>{formatCurrency(pool.monthlyCost)}/mo total</span>
                        <span className="dot-divider">•</span>
                        <span>Host share: {formatCurrency(pool.hostMonthlyShare)}/mo</span>
                        {pool.billingDay && (
                            <>
                                <span className="dot-divider">•</span>
                                <span>Day {pool.billingDay}</span>
                            </>
                        )}
                    </div>
                </div>
                <div className="pool-header-actions">
                    <button className="btn-icon" onClick={onEdit} title="Edit Pool"><Pencil size={15} /></button>
                    <button className="btn-icon danger" onClick={onDelete} title="Delete Pool"><Trash2 size={15} /></button>
                </div>
            </div>

            <div className="pool-escrow-summary">
                <div className="summary-chip">
                    <PiggyBank size={16} />
                    <span>Held Escrow: <strong>{formatCurrency(pool.totalEscrowBalance || 0)}</strong></span>
                </div>
                {pool.defaultAccountName && (
                    <div className="summary-chip text-muted">
                        <CreditCard size={14} />
                        <span>{pool.defaultAccountName}</span>
                    </div>
                )}
                {resolvedCategoryPath && (
                    <div className="summary-chip text-muted">
                        <Tag size={14} />
                        <span>{resolvedCategoryPath}</span>
                    </div>
                )}
            </div>

            <div className="pool-members-list">
                <div className="members-header">
                    <span>Members ({pool.members?.length || 0})</span>
                    <span>Prepaid Runway</span>
                </div>
                {(pool.members || []).map(member => {
                    const runway = calculateMemberRunwayMonths(member.escrowBalance || 0, member.monthlyShare);
                    return (
                        <div key={member.contactId} className="pool-member-row">
                            <div className="member-info">
                                <span className="member-name">{member.contactName}</span>
                                <span className="member-share text-muted">{formatCurrency(member.monthlyShare)}/mo</span>
                            </div>
                            <div className="member-runway-group">
                                <span className="member-balance">{formatCurrency(member.escrowBalance || 0)}</span>
                                <span className={getRunwayBadgeClass(runway)}>
                                    {runway.toFixed(1)} mos
                                </span>
                                <div className="member-quick-actions">
                                    <button
                                        className="btn-tiny"
                                        onClick={() => onDeposit(member)}
                                        title={`Deposit advance for ${member.contactName}`}
                                    >
                                        + Deposit
                                    </button>
                                    {member.escrowBalance > 0 && (
                                        <button
                                            className="btn-tiny secondary"
                                            onClick={() => onRefund(member)}
                                            title={`Refund ${member.contactName}`}
                                        >
                                            Refund
                                        </button>
                                    )}
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>

            <div className="pool-card-footer">
                <button className="btn-primary btn-sm flex-center" onClick={onPayBill}>
                    <CreditCard size={14} /> Pay Monthly Bill
                </button>
                <button className="btn-secondary btn-sm flex-center" onClick={() => onDeposit()}>
                    <PiggyBank size={14} /> Advance Deposit
                </button>
                <button className="btn-ghost btn-sm flex-center" onClick={toggleHistory}>
                    {isHistoryExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                    History
                </button>
            </div>

            {isHistoryExpanded && (
                <div className="pool-history-drawer">
                    <div className="history-header">
                        <h4>Escrow Ledger & Reversals</h4>
                        <button className="btn-icon" onClick={loadHistory} title="Refresh History"><RotateCcw size={13} /></button>
                    </div>
                    {isLoadingHistory ? (
                        <div className="text-muted text-sm p-3">Loading history...</div>
                    ) : entries.length === 0 ? (
                        <div className="text-muted text-sm p-3">No ledger entries recorded yet.</div>
                    ) : (
                        <div className="history-table-wrap">
                            <table className="history-table">
                                <thead>
                                    <tr>
                                        <th>Date</th>
                                        <th>Type</th>
                                        <th>Amount</th>
                                        <th>Account</th>
                                        <th>Details</th>
                                        <th>Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {entries.map(entry => (
                                        <tr key={entry.id}>
                                            <td className="text-nowrap">{entry.date.toLocaleDateString()}</td>
                                            <td>
                                                <span className={`entry-badge badge-${entry.type}`}>
                                                    {entry.type === 'deposit' ? 'Deposit' : entry.type === 'bill_drawdown' ? 'Bill Pay' : 'Refund'}
                                                </span>
                                            </td>
                                            <td className="font-semibold">{formatCurrency(entry.amount)}</td>
                                            <td className="text-muted">{entry.accountName}</td>
                                            <td className="text-muted text-sm">
                                                {entry.contactName ? entry.contactName : (entry.note || 'Master bill payment')}
                                            </td>
                                            <td>
                                                <button
                                                    className="btn-tiny danger"
                                                    disabled={revertingId === entry.id}
                                                    onClick={() => handleRevert(entry)}
                                                    title="Revert entry and restore balances"
                                                >
                                                    {revertingId === entry.id ? 'Reverting...' : 'Revert'}
                                                </button>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}

/**
 * @purpose Standalone section component for the Shared Subscription Pools tab.
 */
export default function SubscriptionPoolsSection({
    isActive,
    pools,
    billPaidNotice,
    onDismissBillPaidNotice,
    onViewDebtRecords,
    onNewPool,
    onEditPool,
    onDeposit,
    onPayBill,
    onRefund,
    onDeletePool,
    onChanged
}: SubscriptionPoolsSectionProps) {
    if (!isActive) return null;

    return (
        <section className="subscription-pools-section">
            {billPaidNotice && (
                <div className="bill-paid-notice" role="status">
                    <div className="bill-paid-notice-content">
                        <CheckCircle2 size={18} className="bill-paid-notice-icon" />
                        <span>{billPaidNotice.message}</span>
                    </div>
                    <div className="bill-paid-notice-actions">
                        {billPaidNotice.shortfallCount > 0 && onViewDebtRecords && (
                            <button
                                type="button"
                                className="btn-secondary btn-sm"
                                onClick={onViewDebtRecords}
                            >
                                View Debt Records
                            </button>
                        )}
                        {onDismissBillPaidNotice && (
                            <button
                                type="button"
                                className="btn-action-icon"
                                aria-label="Dismiss payment notice"
                                title="Dismiss"
                                onClick={onDismissBillPaidNotice}
                            >
                                <X size={16} />
                            </button>
                        )}
                    </div>
                </div>
            )}

            <div className="section-toolbar">
                <div>
                    <h2 className="section-title">Shared Recurring Subscriptions & Escrow</h2>
                    <p className="text-muted">
                        Track master subscription bills (YouTube Family, Spotify, Prime), collect advance member escrow,
                        and automatically deduct shares while tracking shortfalls as receivables.
                    </p>
                </div>
                <button className="btn-primary flex-center" onClick={onNewPool}>
                    <PlusCircle size={16} className="mr-2" /> New Subscription Pool
                </button>
            </div>

            {pools.length === 0 ? (
                <div className="pools-empty-state">
                    <PiggyBank size={48} className="text-muted mb-3" />
                    <h3>No Subscription Pools Configured</h3>
                    <p className="text-muted mb-4">
                        Share recurring subscriptions with family and friends without messy manual calculations.
                        Collect advance deposits into your account, and let the system draw down prepaid escrow on every bill.
                    </p>
                    <button className="btn-primary flex-center" onClick={onNewPool}>
                        <PlusCircle size={16} className="mr-2" /> Create First Subscription Pool
                    </button>
                </div>
            ) : (
                <div className="subscription-pools-grid">
                    {pools.map(pool => (
                        <PoolCard
                            key={pool.id}
                            pool={pool}
                            onEdit={() => onEditPool(pool)}
                            onDeposit={(member) => onDeposit(pool, member)}
                            onPayBill={() => onPayBill(pool)}
                            onRefund={(member) => onRefund(pool, member)}
                            onDelete={() => onDeletePool(pool)}
                            onChanged={onChanged}
                        />
                    ))}
                </div>
            )}
        </section>
    );
}
