/**
 * @purpose Expandable per-debt payment history drawer for the Debt Tracker ledger.
 *          Streams a debt record's settlement subledger in real time and offers 1-click reversal
 *          of individual payments (or of a legacy lump-sum settlement with no payment breakdown).
 *
 * @primitive DebtPayment (Domain: EXP)
 *
 * @invariant Every reversal is user-confirmed before mutating Firestore.
 *
 * @sideEffects Establishes a Firestore onSnapshot listener on mount; reverts payments via the settlement engine.
 */

import { useState, useEffect } from 'react';
import { RotateCcw } from 'lucide-react';
import { formatCurrency } from '../../utils/formatters';
import {
    revertDebtPayment,
    revertLegacySettlement,
    subscribeToDebtPayments,
    type DebtRecord,
    type DebtPayment
} from '../../firebase/db';

/**
 * @purpose Renders the payment history table (or legacy-settlement fallback) for a single debt record.
 *
 * @primitive DebtPayment (Domain: EXP)
 *
 * @sideEffects Subscribes to `debt_payments`; calls revertDebtPayment / revertLegacySettlement on confirm.
 */
export default function DebtPaymentHistoryDrawer({
    debt,
    userId,
    onRevertSuccess
}: {
    debt: DebtRecord;
    userId: string;
    onRevertSuccess: () => void;
}) {
    const [payments, setPayments] = useState<DebtPayment[]>([]);
    const [loading, setLoading] = useState(true);
    const [revertingId, setRevertingId] = useState<string | null>(null);

    useEffect(() => {
        if (!debt.id) return;
        const unsub = subscribeToDebtPayments(
            userId,
            debt.id,
            (list) => {
                setPayments(list);
                setLoading(false);
            },
            (err) => {
                console.error('Error fetching payments:', err);
                setLoading(false);
            }
        );
        return () => unsub();
    }, [userId, debt.id]);

    const handleRevert = async (payment: DebtPayment) => {
        if (!debt.id || !payment.id) return;
        const confirmMsg = `Revert payment of ${formatCurrency(payment.amount)}? This will restore remaining debt to ${formatCurrency((debt.remainingAmount || 0) + payment.amount)} and reverse account balance.`;
        if (!window.confirm(confirmMsg)) return;

        setRevertingId(payment.id);
        try {
            await revertDebtPayment(userId, debt.id, payment.id);
            onRevertSuccess();
        } catch (err) {
            console.error('Error reverting payment:', err);
            alert(err instanceof Error ? err.message : 'Failed to revert payment.');
        } finally {
            setRevertingId(null);
        }
    };

    const handleRevertLegacy = async () => {
        if (!debt.id) return;
        const confirmMsg = `Revert settlement of ${formatCurrency(debt.amountSettled)}? This will restore remaining debt to ${formatCurrency(debt.amount)} and reset status to pending.`;
        if (!window.confirm(confirmMsg)) return;

        setRevertingId('legacy');
        try {
            await revertLegacySettlement(userId, debt.id);
            onRevertSuccess();
        } catch (err) {
            console.error('Error reverting legacy settlement:', err);
            alert(err instanceof Error ? err.message : 'Failed to revert legacy settlement.');
        } finally {
            setRevertingId(null);
        }
    };

    return (
        <div className="payment-history-drawer">
            <div className="payment-history-header">
                <strong>Payment History</strong>
                <span className="text-muted" style={{ fontSize: '0.8rem' }}>
                    {formatCurrency(debt.amountSettled || 0)} of {formatCurrency(debt.amount)} settled
                </span>
            </div>
            {loading ? (
                <div style={{ padding: '0.75rem', fontSize: '0.85rem', color: 'var(--fg-muted)' }}>Loading payments...</div>
            ) : payments.length === 0 ? (
                <div className="payment-history-empty">
                    <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--fg-muted)' }}>
                        Legacy settlement recorded without individual payment breakdown ({formatCurrency(debt.amountSettled)}).
                    </p>
                    <button
                        type="button"
                        className="btn-revert-mini"
                        disabled={revertingId === 'legacy'}
                        onClick={handleRevertLegacy}
                    >
                        <RotateCcw size={12} className="mr-1" /> Revert Settlement
                    </button>
                </div>
            ) : (
                <table className="payment-history-table">
                    <thead>
                        <tr>
                            <th>Date</th>
                            <th>Amount</th>
                            <th>Account</th>
                            <th>Notes</th>
                            <th>Action</th>
                        </tr>
                    </thead>
                    <tbody>
                        {payments.map((p) => {
                            const dateStr = p.date ? new Date(p.date).toLocaleDateString() : 'N/A';
                            const accountLabel = p.accountName || p.paymentAccountName || 'Unlinked IOU';
                            return (
                                <tr key={p.id}>
                                    <td style={{ whiteSpace: 'nowrap' }}>{dateStr}</td>
                                    <td style={{ fontWeight: 600 }}>{formatCurrency(p.amount)}</td>
                                    <td>{accountLabel}</td>
                                    <td>{p.note || '—'}</td>
                                    <td>
                                        <button
                                            type="button"
                                            className="btn-revert-mini"
                                            disabled={revertingId === p.id}
                                            onClick={() => handleRevert(p)}
                                            title="1-click Revert Payment"
                                        >
                                            <RotateCcw size={12} className="mr-1" /> Revert
                                        </button>
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
        </div>
    );
}
