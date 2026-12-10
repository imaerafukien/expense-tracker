/**
 * @purpose Debt Records & Logs tab panel for the Debt Tracker: the debt ledger table with status pills,
 *          per-row Settle / Edit / Delete actions, and expandable per-debt payment history drawers.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant 1. Settle is offered only for non-settled debts; history toggle only when amountSettled > 0.005.
 * @invariant 2. Deletion is user-confirmed and warns when a linked account balance will be reverted.
 *
 * @sideEffects Deletes debt records via deleteDebtRecord; payment drawers stream/revert payments.
 *
 * @whyNot Unmounting on tab switch: the panel stays mounted (rendering nothing while inactive) so
 *         expanded payment drawers survive tab switches exactly as when the state lived in the page.
 */

import React, { useState } from 'react';
import { Receipt, CheckCircle2, Clock, History, ChevronDown, ChevronRight, Pencil, Trash2, Lock } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { formatCurrency } from '../../utils/formatters';
import { isEscrowShortfallDebt } from '../../utils/escrowAccounting';
import { deleteDebtRecord, type DebtRecord } from '../../firebase/db';
import DebtPaymentHistoryDrawer from './DebtPaymentHistoryDrawer';

/**
 * @purpose Data, visibility, and action callbacks for the debt ledger tab panel.
 */
export interface DebtLedgerSectionProps {
    isActive: boolean;
    debts: DebtRecord[];
    onSettle: (record: DebtRecord) => void;
    onEdit: (record: DebtRecord) => void;
    onChanged: () => Promise<void>;
}

/**
 * @purpose Renders the debt ledger table (or empty state) and owns row expansion and deletion state.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Remaining amount falls back to principal for legacy records without remainingAmount.
 *
 * @sideEffects Calls deleteDebtRecord on confirmed deletion, then onChanged.
 */
export default function DebtLedgerSection({ isActive, debts, onSettle, onEdit, onChanged }: DebtLedgerSectionProps) {
    const { user } = useAuth();
    // Payment Drawer Expanded State (Map of debt record ID -> boolean)
    const [expandedDebtIds, setExpandedDebtIds] = useState<Record<string, boolean>>({});
    const [deletingDebtId, setDeletingDebtId] = useState<string | null>(null);

    const handleDeleteDebt = async (record: DebtRecord) => {
        if (!user || !record.id) return;
        if (isEscrowShortfallDebt(record)) {
            alert('Cannot directly delete a subscription shortfall debt. Revert the master bill in Shared Pools -> History or delete the master subscription bill transaction in Home to undo it atomically.');
            return;
        }
        const confirmMsg = record.transactionId
            ? `Delete this ${record.type === 'receivable' ? 'receivable' : 'payable'} of ${formatCurrency(record.amount)}? This will also revert the linked account balance.`
            : `Delete this ${record.type === 'receivable' ? 'receivable' : 'payable'} of ${formatCurrency(record.amount)}?`;
        if (!window.confirm(confirmMsg)) return;

        setDeletingDebtId(record.id);
        try {
            await deleteDebtRecord(user.uid, record.id);
            await onChanged();
        } catch (err) {
            console.error('Error deleting debt record:', err);
            alert(err instanceof Error ? err.message : 'Failed to delete debt record.');
        } finally {
            setDeletingDebtId(null);
        }
    };

    // Toggle payment history drawer
    const togglePaymentHistory = (debtId: string) => {
        setExpandedDebtIds(prev => ({
            ...prev,
            [debtId]: !prev[debtId]
        }));
    };

    if (!isActive) return null;

    return (
        <div className="debt-table-wrapper">
            {debts.length === 0 ? (
                <div style={{ padding: '3rem', textAlign: 'center' }}>
                    <Receipt size={48} style={{ color: 'var(--text-muted)', marginBottom: '1rem' }} />
                    <h3>No debt records recorded yet</h3>
                    <p className="text-muted">When you split receipts or record debts, they will appear here.</p>
                </div>
            ) : (
                <table className="debt-table">
                    <thead>
                        <tr>
                            <th>Date</th>
                            <th>Contact</th>
                            <th>Description</th>
                            <th>Type</th>
                            <th>Total</th>
                            <th>Remaining</th>
                            <th>Status</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        {debts.map((record) => {
                            const remaining = record.remainingAmount !== undefined ? record.remainingAmount : record.amount;
                            const dateStr = record.createdAt ? new Date(record.createdAt).toLocaleDateString() : 'Recent';
                            const isExpanded = !!expandedDebtIds[record.id!];
                            const hasPayments = (record.amountSettled || 0) > 0.005;
                            const isShortfall = isEscrowShortfallDebt(record);

                            return (
                                <React.Fragment key={record.id}>
                                    <tr>
                                        <td style={{ whiteSpace: 'nowrap', color: 'var(--text-muted)' }}>{dateStr}</td>
                                        <td style={{ fontWeight: 600 }}>{record.contactName}</td>
                                        <td>
                                            <div>{record.notes || 'Shared Bill / Item'}</div>
                                            {isShortfall && (
                                                <span
                                                    className="shortfall-lock-pill"
                                                    title="System-locked subscription pool shortfall. Revert master bill to undo."
                                                >
                                                    <Lock size={11} /> Pool Shortfall
                                                </span>
                                            )}
                                        </td>
                                        <td>
                                            <span style={{
                                                fontSize: '0.8rem',
                                                color: record.type === 'receivable' ? 'var(--success)' : 'var(--danger)',
                                                fontWeight: 600
                                            }}>
                                                {record.type === 'receivable' ? 'Receivable' : 'Payable'}
                                            </span>
                                        </td>
                                        <td>{formatCurrency(record.amount)}</td>
                                        <td style={{ fontWeight: 700, color: remaining > 0 ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                                            {formatCurrency(remaining)}
                                        </td>
                                        <td>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                                <span className={`status-pill ${record.status}`}>
                                                    {record.status === 'settled' ? <CheckCircle2 size={12} /> : <Clock size={12} />}
                                                    {record.status}
                                                </span>
                                                {hasPayments && (
                                                    <button
                                                        type="button"
                                                        className={`btn-history-toggle ${isExpanded ? 'active' : ''}`}
                                                        onClick={() => togglePaymentHistory(record.id!)}
                                                        title={isExpanded ? 'Hide payment history' : 'Show payment history'}
                                                    >
                                                        <History size={11} style={{ marginRight: '3px' }} />
                                                        {isExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                                                    </button>
                                                )}
                                            </div>
                                        </td>
                                        <td>
                                            <div style={{ display: 'flex', gap: '0.35rem', alignItems: 'center' }}>
                                                {record.status !== 'settled' && (
                                                    <button
                                                        className="btn-settle-mini"
                                                        onClick={() => onSettle(record)}
                                                    >
                                                        Settle
                                                    </button>
                                                )}
                                                <button
                                                    type="button"
                                                    className="btn-action-icon"
                                                    title={isShortfall ? 'Edit notes / due date (amount & contact locked to pool bill)' : 'Edit debt record'}
                                                    onClick={() => onEdit(record)}
                                                >
                                                    <Pencil size={14} />
                                                </button>
                                                <button
                                                    type="button"
                                                    className={isShortfall ? 'btn-action-icon is-locked' : 'btn-action-icon text-danger'}
                                                    title={isShortfall
                                                        ? 'System-locked: revert the master bill in Shared Pools -> History or delete it in Home to remove this shortfall debt.'
                                                        : 'Delete debt record'}
                                                    aria-disabled={isShortfall}
                                                    disabled={deletingDebtId === record.id}
                                                    onClick={() => handleDeleteDebt(record)}
                                                >
                                                    <Trash2 size={14} />
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                    {isExpanded && record.id && (
                                        <tr className="debt-payment-history-row">
                                            <td colSpan={8} style={{ padding: 0 }}>
                                                <DebtPaymentHistoryDrawer
                                                    debt={record}
                                                    userId={user!.uid}
                                                    onRevertSuccess={onChanged}
                                                />
                                            </td>
                                        </tr>
                                    )}
                                </React.Fragment>
                            );
                        })}
                    </tbody>
                </table>
            )}
        </div>
    );
}
