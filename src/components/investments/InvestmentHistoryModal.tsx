/**
 * @purpose Per-holding Event History modal displaying live holding KPIs, dismissible M1 legacy notices,
 *          a quick "+ Log Event" trigger, and a scoped InvestmentHistoryList.
 *
 * @primitive InvestmentHistoryModal (Domain: EXP)
 * @invariant 1. Receives live holding derived from FinancialDataContext.investments by holding ID so KPIs refresh immediately after mutations.
 * @invariant 2. Uses .inv-modal-overlay + .inv-modal-content.inv-modal-wide while keeping overlay scroll ownership intact.
 * @sideEffects Pure presentation + callbacks; zero direct Firestore writes.
 */

import { useEffect } from 'react';
import { AlertTriangle, Info, Plus, X } from 'lucide-react';

import type {
    InvestmentHolding,
    InvestmentLegacyNotice,
    InvestmentLog
} from '../../types/accounting';
import {
    formatQuantity8,
    type ProjectedInvestmentHistoryItem
} from '../../utils/investmentLedger';
import { formatCurrency } from '../../utils/formatters';
import { InvestmentHistoryList } from './InvestmentHistoryList';

/**
 * @purpose Props configuring InvestmentHistoryModal for displaying a single holding's live event history and notices.
 */
export interface InvestmentHistoryModalProps {
    isOpen: boolean;
    holding: InvestmentHolding | null;
    logs: InvestmentLog[];
    holdings: InvestmentHolding[];
    notice?: InvestmentLegacyNotice | null;
    onDismissNotice?: () => void;
    onClose: () => void;
    onLogNew: (holding: InvestmentHolding) => void;
    onEditLog: (item: ProjectedInvestmentHistoryItem) => void;
    onDeleteLog: (item: ProjectedInvestmentHistoryItem) => void;
}

/**
 * @purpose Renders the scoped per-holding Event History modal dialog.
 */
export function InvestmentHistoryModal({
    isOpen,
    holding,
    logs,
    holdings,
    notice,
    onDismissNotice,
    onClose,
    onLogNew,
    onEditLog,
    onDeleteLog
}: InvestmentHistoryModalProps) {
    useEffect(() => {
        if (!isOpen) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                onClose();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isOpen, onClose]);

    if (!isOpen || !holding) return null;

    return (
        <div className="inv-modal-overlay" onClick={onClose}>
            <div
                className="inv-modal-content inv-modal-wide"
                role="dialog"
                aria-modal="true"
                aria-labelledby="inv-history-modal-title"
                onClick={e => e.stopPropagation()}
            >
                <div className="inv-modal-header inv-history-modal-header">
                    <div className="inv-history-modal-title-group">
                        <div className="inv-history-modal-title-row">
                            <h2 id="inv-history-modal-title">{holding.name} — Event History</h2>
                            {holding.symbol && (
                                <span className="inv-history-symbol-pill">{holding.symbol}</span>
                            )}
                        </div>
                        <div className="inv-history-kpi-strip">
                            <span>
                                Current Value: <strong>{formatCurrency(holding.currentValue)}</strong>
                            </span>
                            <span>
                                Cost Basis: <strong>{formatCurrency(holding.totalInvested)}</strong>
                            </span>
                            {holding.quantity !== undefined && (
                                <span>
                                    Units: <strong>{formatQuantity8(holding.quantity)} {holding.symbol || 'units'}</strong>
                                </span>
                            )}
                        </div>
                    </div>

                    <div className="inv-history-modal-header-actions">
                        <button
                            type="button"
                            className="btn-primary inv-history-log-btn"
                            onClick={() => onLogNew(holding)}
                        >
                            <Plus size={15} aria-hidden="true" />
                            <span>Log Event</span>
                        </button>
                        <button
                            type="button"
                            className="inv-modal-close"
                            onClick={onClose}
                            aria-label="Close history modal"
                        >
                            <X size={20} aria-hidden="true" />
                        </button>
                    </div>
                </div>

                <div className="inv-history-modal-body">
                    {notice && (
                        <div className={`inv-legacy-notice-banner is-${notice.severity}`} role="status">
                            {notice.severity === 'warning' ? (
                                <AlertTriangle size={16} className="inv-notice-icon" aria-hidden="true" />
                            ) : (
                                <Info size={16} className="inv-notice-icon" aria-hidden="true" />
                            )}
                            <div className="inv-notice-body">
                                <strong>{notice.title}</strong>
                                <p>{notice.message}</p>
                            </div>
                            {onDismissNotice && (
                                <button
                                    type="button"
                                    className="inv-notice-dismiss"
                                    onClick={onDismissNotice}
                                    aria-label="Dismiss notice"
                                >
                                    <X size={15} aria-hidden="true" />
                                </button>
                            )}
                        </div>
                    )}

                    <InvestmentHistoryList
                        logs={logs}
                        holdings={holdings}
                        scopedHoldingId={holding.id}
                        onEditLog={onEditLog}
                        onDeleteLog={onDeleteLog}
                        onLogNewForHolding={onLogNew}
                    />
                </div>
            </div>
        </div>
    );
}
