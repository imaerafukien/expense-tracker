/**
 * @purpose Accessible Migration Tier M1 delete confirmation dialog for InvestmentLog entries,
 *          rendering deterministic L1/L2/L3/L5/modern-valuation reversal previews via buildInvestmentDeleteConfirmation()
 *          and executing atomic reversals through deleteInvestmentLog().
 *
 * @primitive InvestmentDeleteConfirmModal (Domain: EXP)
 * @invariant 1. Never computes reversal deltas inline; binds 1-to-1 to buildInvestmentDeleteConfirmation() and deleteInvestmentLog().
 * @invariant 2. Surfaces explicit warning/info banners for L2 legacy_linked and L5 audit-only valuations.
 * @sideEffects Calls deleteInvestmentLog() and surfaces inline Firestore/guard errors without swallowing them.
 */

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Info, X } from 'lucide-react';

import {
    deleteInvestmentLog,
    type InvestmentLogMutationResult
} from '../../firebase/db';
import type { InvestmentHolding } from '../../types/accounting';
import {
    buildInvestmentDeleteConfirmation,
    type ProjectedInvestmentHistoryItem
} from '../../utils/investmentLedger';
import { formatCurrency } from '../../utils/formatters';

/**
 * @purpose Props configuring InvestmentDeleteConfirmModal for M1-safe event deletion confirmation.
 */
export interface InvestmentDeleteConfirmModalProps {
    isOpen: boolean;
    userId: string;
    item: ProjectedInvestmentHistoryItem | null;
    currentHolding?: InvestmentHolding | null;
    onClose: () => void;
    onDeleted: (result: InvestmentLogMutationResult) => void;
}

/**
 * @purpose Renders an accessible alertdialog confirming deletion and atomic reversal of an investment event.
 */
export function InvestmentDeleteConfirmModal({
    isOpen,
    userId,
    item,
    currentHolding = null,
    onClose,
    onDeleted
}: InvestmentDeleteConfirmModalProps) {
    const [isDeleting, setIsDeleting] = useState(false);
    const [deleteError, setDeleteError] = useState<string | null>(null);

    useEffect(() => {
        setDeleteError(null);
        setIsDeleting(false);
    }, [isOpen, item?.id]);

    useEffect(() => {
        if (!isOpen) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !isDeleting) {
                onClose();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isOpen, isDeleting, onClose]);

    const model = useMemo(() => {
        if (!item) return null;
        return buildInvestmentDeleteConfirmation(item, currentHolding);
    }, [item, currentHolding]);

    if (!isOpen || !item || !model) return null;

    const handleConfirmDelete = async () => {
        if (!userId || !item.id || isDeleting) return;
        setDeleteError(null);
        setIsDeleting(true);

        try {
            const result = await deleteInvestmentLog(userId, item.id);
            onDeleted(result);
        } catch (err) {
            console.error('Error deleting investment log:', err);
            setDeleteError(
                err instanceof Error ? err.message : 'Failed to delete investment event.'
            );
        } finally {
            setIsDeleting(false);
        }
    };

    const confirmBtnClass =
        model.tone === 'danger'
            ? 'btn-danger'
            : model.tone === 'warning'
                ? 'btn-warning-confirm'
                : 'btn-primary';

    const syncPillClass =
        item.type === 'valuation_update'
            ? 'is-valuation'
            : item.linkageState === 'bidirectionally_linked'
                ? 'is-linked'
                : item.linkageState === 'legacy_linked'
                    ? 'is-legacy'
                    : 'is-holding-only';

    const formattedDate = item.date.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
    });

    return (
        <div
            className="inv-modal-overlay"
            onClick={() => {
                if (!isDeleting) onClose();
            }}
        >
            <div
                className="inv-modal-content"
                role="alertdialog"
                aria-modal="true"
                aria-labelledby="inv-delete-confirm-title"
                aria-describedby="inv-delete-confirm-impacts"
                onClick={e => e.stopPropagation()}
            >
                <div className="inv-modal-header">
                    <h2 id="inv-delete-confirm-title">{model.title}</h2>
                    <button
                        type="button"
                        className="inv-modal-close"
                        onClick={() => {
                            if (!isDeleting) onClose();
                        }}
                        aria-label="Close delete confirmation"
                    >
                        <X size={20} aria-hidden="true" />
                    </button>
                </div>

                <div className="inv-form">
                    <div className="inv-delete-summary-card">
                        <div className="inv-delete-summary-top">
                            <strong>{item.holdingName}</strong>
                            <span className={`inv-sync-pill ${syncPillClass}`}>
                                {item.syncBadgeLabel}
                            </span>
                        </div>
                        <div className="inv-delete-summary-meta">
                            <span>{item.typeLabel}</span>
                            <span>•</span>
                            <span>{formattedDate}</span>
                            <span>•</span>
                            <span className="inv-history-mono-primary">{formatCurrency(item.amount)}</span>
                            {item.quantityFormatted && (
                                <>
                                    <span>•</span>
                                    <span className="inv-history-mono-units">
                                        {item.quantityFormatted} {item.holdingSymbol || 'units'}
                                    </span>
                                </>
                            )}
                        </div>
                    </div>

                    {model.legacyBanner && (
                        <div
                            className={`inv-legacy-notice-banner is-${model.legacyBanner.severity}`}
                            role="status"
                        >
                            {model.legacyBanner.severity === 'warning' ? (
                                <AlertTriangle size={16} className="inv-notice-icon" aria-hidden="true" />
                            ) : (
                                <Info size={16} className="inv-notice-icon" aria-hidden="true" />
                            )}
                            <div className="inv-notice-body">
                                <strong>{model.legacyBanner.title}</strong>
                                <p>{model.legacyBanner.message}</p>
                            </div>
                        </div>
                    )}

                    <ul id="inv-delete-confirm-impacts" className="inv-delete-impact-list">
                        {model.impactBullets.map((bullet, idx) => (
                            <li key={idx}>{bullet}</li>
                        ))}
                    </ul>

                    {deleteError && (
                        <div className="inv-form-error" role="alert">
                            {deleteError}
                        </div>
                    )}

                    <div className="inv-form-actions">
                        <button
                            type="button"
                            className="btn-secondary"
                            onClick={onClose}
                            disabled={isDeleting}
                        >
                            Cancel
                        </button>
                        <button
                            type="button"
                            className={confirmBtnClass}
                            onClick={handleConfirmDelete}
                            disabled={isDeleting}
                        >
                            {isDeleting ? 'Deleting...' : model.confirmLabel}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}
