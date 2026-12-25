/**
 * @purpose Statement of Accounts (SOA) tabular spreadsheet ledger component rendering the 9-column
 *          financial grid (No. | Date | Name | Transaction Details | Category | Accounts | Debit | Credit | Notes),
 *          Transaction Date vs Created Date sorting (#15), 1-click row duplication, and GAAP operating status bar.
 *
 * @primitive SheetLedger (Domain: EXP)
 * @sideEffects Manages local menu/sort UI state; delegates row edits, duplication, and atomic deletions to parent callbacks.
 */

import React, { useState, useRef, useEffect, useMemo, useId } from 'react';
import {
    MoreHorizontal,
    Edit2,
    Copy,
    Trash2,
    Receipt as ReceiptIcon,
    ArrowDownRight,
    ArrowUpRight,
    ArrowLeftRight,
    ArrowUpDown,
    AlertCircle,
    ChevronRight,
    X
} from 'lucide-react';
import type { Transaction } from '../firebase/db';
import type { LedgerSortBy } from '../types/accounting';
import { formatCurrency } from '../utils/formatters';
import { summarizeOperatingCashFlow } from '../utils/categoryAggregation';
import { sortLedgerTransactions, projectSoaLedgerRow } from '../utils/ledgerProjection';
import { isTransferFeeLeg } from '../utils/transferFeeLedger';
import { useFinancialData } from '../context/FinancialDataContext';
import './SheetLedger.css';

/**
 * @purpose Props contract for the 9-column Statement of Accounts SheetLedger component.
 */
export interface SheetLedgerProps {
    transactions: Transaction[];
    onEditTransaction?: (tx: Transaction) => void;
    onDuplicateTransaction?: (tx: Transaction) => void;
    onDeleteTransaction?: (txId: string) => Promise<void>;
    periodLabel?: string;
    filterQuery?: string;
    activeBranchLabel?: string;
    onClearFilter?: () => void;
    sortBy?: LedgerSortBy;
    onSortByChange?: (sortBy: LedgerSortBy) => void;
}

/**
 * @purpose Render high-density 9-column Statement of Accounts spreadsheet grid with sort mode toggle,
 *          1-click duplication, category Primer dots with click-to-expand nested hierarchy, Debit/Credit alignment, and GAAP status bar.
 */
export const SheetLedger: React.FC<SheetLedgerProps> = ({
    transactions,
    onEditTransaction,
    onDuplicateTransaction,
    onDeleteTransaction,
    periodLabel,
    filterQuery,
    activeBranchLabel,
    onClearFilter,
    sortBy,
    onSortByChange
}) => {
    const { categories } = useFinancialData();
    const [activeMenuId, setActiveMenuId] = useState<string | null>(null);
    const [deletingId, setDeletingId] = useState<string | null>(null);
    const [deleteError, setDeleteError] = useState<string | null>(null);
    const [internalSortBy, setInternalSortBy] = useState<LedgerSortBy>('date');
    const [sortAnnouncement, setSortAnnouncement] = useState('');
    const [expandedCategoryRowIds, setExpandedCategoryRowIds] = useState<Set<string>>(() => new Set());
    const [expandedSplitRowIds, setExpandedSplitRowIds] = useState<Set<string>>(() => new Set());
    const menuRef = useRef<HTMLDivElement | null>(null);
    const tableCaptionId = useId();

    const activeSortBy: LedgerSortBy = sortBy ?? internalSortBy;

    // Close action dropdown when clicking outside
    useEffect(() => {
        const handleClickOutside = (e: MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
                setActiveMenuId(null);
            }
        };

        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const handleSortModeChange = (nextSortBy: LedgerSortBy) => {
        if (sortBy === undefined) {
            setInternalSortBy(nextSortBy);
        }
        onSortByChange?.(nextSortBy);
        const label = nextSortBy === 'createdAt' ? 'Created Date' : 'Transaction Date';
        setSortAnnouncement(`Sorted by ${label}, descending, ${transactions.length} rows`);
    };

    const handleDelete = async (tx: Transaction) => {
        if (!tx.id) return;
        setDeleteError(null);
        const confirmMessage = tx.investmentLogId
            ? 'Delete this investment event? This will atomically reverse your investment holding, linked account balance, and any paired fee transaction.'
            : isTransferFeeLeg(tx)
                ? 'Delete this Transfer Fee? This will atomically delete BOTH this Transfer Fee and its paired parent Fund Transfer, and reverse both account balances. To remove only the fee, edit the parent transfer instead.'
                : tx.type === 'transfer' && Boolean(tx.feeTransactionId)
                    ? 'Delete this Fund Transfer? This will atomically delete BOTH this transfer and its linked Transfer Fee, and reverse all associated account balances.'
                    : 'Delete this transaction from ledger?';
        if (!window.confirm(confirmMessage)) return;
        if (!onDeleteTransaction) return;

        setDeletingId(tx.id);
        try {
            await onDeleteTransaction(tx.id);
            setActiveMenuId(null);
        } catch (err) {
            console.error('Failed to delete transaction:', err);
            const message = err instanceof Error ? err.message : 'Failed to delete transaction. Please try again.';
            setDeleteError(message);
        } finally {
            setDeletingId(null);
        }
    };

    /**
     * @purpose Toggles in-place ancestor path wrapping for a nested Category pill in the SOA grid.
     */
    const toggleCategoryExpansion = (rowKey: string) => {
        setExpandedCategoryRowIds(prev => {
            const next = new Set(prev);
            if (next.has(rowKey)) {
                next.delete(rowKey);
            } else {
                next.add(rowKey);
            }
            return next;
        });
    };

    /**
     * @purpose Toggles inline visibility of aligned per-leg split breakdown sub-rows beneath a split parent row.
     */
    const toggleSplitRowExpansion = (rowKey: string) => {
        setExpandedSplitRowIds(prev => {
            const next = new Set(prev);
            if (next.has(rowKey)) {
                next.delete(rowKey);
            } else {
                next.add(rowKey);
            }
            return next;
        });
    };

    const hasActiveFilter = Boolean(filterQuery?.trim() || activeBranchLabel);
    const activeFilterSummary = [
        activeBranchLabel ? `Category: ${activeBranchLabel}` : '',
        filterQuery?.trim() ? `"${filterQuery.trim()}"` : ''
    ].filter(Boolean).join(' + ');

    // Deterministic sorting and 9-column SOA projection
    const projectedRows = useMemo(() => {
        const sorted = sortLedgerTransactions(transactions, activeSortBy, 'desc');
        return sorted.map((tx, idx) => ({
            tx,
            row: projectSoaLedgerRow(tx, idx, categories)
        }));
    }, [transactions, activeSortBy, categories]);

    // Summary calculations for the bottom status bar (consolidated GAAP operating cash flows)
    const {
        operatingIncome: totalInflow,
        operatingExpense: totalOutflow,
        netSavings
    } = useMemo(() => summarizeOperatingCashFlow(transactions), [transactions]);

    return (
        <div className="sheet-ledger-container" role="region" aria-label="Sheet Ledger Grid">
            {/* SOA Header Toolbar with Sort Mode Toggle (#15) */}
            <div className="sheet-ledger-toolbar">
                <div className="sheet-ledger-title-group">
                    <span className="sheet-ledger-kicker">Statement of Accounts</span>
                    {periodLabel && <span className="sheet-ledger-period">{periodLabel}</span>}
                </div>
                <div className="sheet-sort-control" role="group" aria-label="Sort ledger rows by">
                    <span className="sheet-sort-label">
                        <ArrowUpDown size={12} aria-hidden="true" />
                        <span>Sort</span>
                    </span>
                    <div className="sheet-sort-pill">
                        <button
                            type="button"
                            className={`sheet-sort-btn ${activeSortBy === 'date' ? 'active' : ''}`}
                            aria-pressed={activeSortBy === 'date'}
                            onClick={() => handleSortModeChange('date')}
                        >
                            Transaction Date
                        </button>
                        <button
                            type="button"
                            className={`sheet-sort-btn ${activeSortBy === 'createdAt' ? 'active' : ''}`}
                            aria-pressed={activeSortBy === 'createdAt'}
                            onClick={() => handleSortModeChange('createdAt')}
                        >
                            Created Date
                        </button>
                    </div>
                </div>
            </div>

            <div className="sheet-sr-only" role="status" aria-live="polite">
                {sortAnnouncement}
            </div>

            {deleteError && (
                <div className="sheet-ledger-error-banner error-banner" role="alert">
                    <div className="sheet-ledger-error-content">
                        <AlertCircle size={15} className="sheet-ledger-error-icon" aria-hidden="true" />
                        <span className="sheet-ledger-error-text">{deleteError}</span>
                    </div>
                    <button
                        type="button"
                        className="sheet-ledger-error-dismiss"
                        onClick={() => setDeleteError(null)}
                        aria-label="Dismiss error"
                    >
                        <X size={14} aria-hidden="true" />
                    </button>
                </div>
            )}

            {/* 9-Column Statement of Accounts Ledger Table */}
            <div className="sheet-grid-wrapper" tabIndex={0} role="region" aria-labelledby={tableCaptionId}>
                <table className="sheet-table">
                    <caption id={tableCaptionId} className="sheet-sr-only">
                        Statement of Accounts transaction ledger sorted by {activeSortBy === 'createdAt' ? 'Created Date' : 'Transaction Date'}
                    </caption>
                    <thead>
                        <tr className="sheet-header-row">
                            <th scope="col" className="col-index">No.</th>
                            <th scope="col" className="col-date" aria-sort="descending">Date</th>
                            <th scope="col" className="col-name">Name</th>
                            <th scope="col" className="col-desc">Transaction Details</th>
                            <th scope="col" className="col-category">Category</th>
                            <th scope="col" className="col-account">Accounts</th>
                            <th scope="col" className="col-debit">Debit</th>
                            <th scope="col" className="col-credit">Credit</th>
                            <th scope="col" className="col-notes">Notes</th>
                            <th scope="col" className="col-actions"><span className="sheet-sr-only">Actions</span></th>
                        </tr>
                    </thead>
                    <tbody>
                        {projectedRows.length === 0 ? (
                            <tr className="sheet-empty-row">
                                <td colSpan={10} className="sheet-empty-cell">
                                    <div className="empty-message">
                                        <span>No transactions found in this sheet view.</span>
                                        {hasActiveFilter && (
                                            <button
                                                type="button"
                                                className="empty-clear-btn"
                                                onClick={onClearFilter}
                                            >
                                                Clear filter {activeFilterSummary}
                                            </button>
                                        )}
                                    </div>
                                </td>
                            </tr>
                        ) : (
                            projectedRows.map(({ tx, row }, idx) => {
                                const isIncome = tx.type === 'income';
                                const isTransfer = tx.type === 'transfer';
                                const isMenuOpen = activeMenuId === tx.id;
                                const rowKey = tx.id || row.id;
                                const isSplitExpanded = row.splitSubRows.length > 0 && expandedSplitRowIds.has(rowKey);

                                return (
                                    <React.Fragment key={tx.id || `${row.id}-${idx}`}>
                                        <tr
                                            className={`sheet-row ${row.statusClass} ${deletingId === tx.id ? 'row-deleting' : ''}`}
                                        >
                                            {/* 1. No. */}
                                            <td className="col-index tabular-nums">
                                                {row.rowNumber}
                                            </td>

                                            {/* 2. Date */}
                                            <td
                                                className="col-date tabular-nums"
                                                title={row.createdAtFormatted ? `Created: ${row.createdAtFormatted}` : undefined}
                                            >
                                                <div className="date-cell-stack">
                                                    <span>{row.dateFormatted}</span>
                                                    {activeSortBy === 'createdAt' && row.createdAtFormatted && (
                                                        <span className="created-at-sub">{row.createdAtFormatted}</span>
                                                    )}
                                                </div>
                                            </td>

                                            {/* 3. Name */}
                                            <td className="col-name">
                                                <div className="name-cell-content">
                                                    {isIncome ? (
                                                        <ArrowUpRight size={13} className="type-icon type-income" aria-hidden="true" />
                                                    ) : isTransfer ? (
                                                        <ArrowLeftRight size={13} className="type-icon type-transfer" aria-hidden="true" />
                                                    ) : (
                                                        <ArrowDownRight size={13} className="type-icon type-expense" aria-hidden="true" />
                                                    )}
                                                    <span className="merchant-name" title={row.name}>{row.name}</span>
                                                </div>
                                            </td>

                                            {/* 4. Transaction Details */}
                                            <td className="col-desc">
                                                <div className="desc-content">
                                                    <span
                                                        className={`details-text ${row.transactionDetails === '—' ? 'details-empty' : ''}`}
                                                        title={row.transactionDetails !== '—' ? row.transactionDetails : undefined}
                                                    >
                                                        {row.transactionDetails}
                                                    </span>
                                                    {row.splitSubRows.length > 0 && (
                                                        <button
                                                            type="button"
                                                            className={`split-expand-toggle ${isSplitExpanded ? 'is-expanded' : ''}`}
                                                            aria-expanded={isSplitExpanded}
                                                            title={isSplitExpanded ? 'Hide split breakdown' : `Show ${row.badges.splitCount} split lines`}
                                                            onClick={() => toggleSplitRowExpansion(rowKey)}
                                                        >
                                                            <ChevronRight size={11} className="split-expand-chevron" aria-hidden="true" />
                                                            <span>{row.badges.splitCount} splits</span>
                                                        </button>
                                                    )}
                                                    {row.badges.hasReceipt && (
                                                        <span className="receipt-chip" title="Receipt image attached">
                                                            <ReceiptIcon size={11} aria-hidden="true" />
                                                            <span>Receipt</span>
                                                        </span>
                                                    )}
                                                    {row.badges.itemizedCount > 0 && row.splitSubRows.length === 0 && (
                                                        <span className="itemized-chip" title={`${row.badges.itemizedCount} itemized items`}>
                                                            {row.badges.itemizedCount} items
                                                        </span>
                                                    )}
                                                    {row.badges.debtBadgeLabel && row.badges.splitReceivableCount === 0 && (
                                                        <span
                                                            className="itemized-chip debt-chip"
                                                            title={tx.contactName ? `Linked to ${tx.contactName}` : 'Linked Debt'}
                                                        >
                                                            {row.badges.debtBadgeLabel}
                                                        </span>
                                                    )}
                                                    {row.badges.contactFundedBadgeLabel && (
                                                        <span
                                                            className="itemized-chip debt-chip contact-funded-chip"
                                                            title={tx.paidByContactName ? `Expense paid by ${tx.paidByContactName} (Accounts Payable)` : 'Expense paid by contact (Accounts Payable)'}
                                                        >
                                                            {row.badges.contactFundedBadgeLabel}
                                                        </span>
                                                    )}
                                                    {row.badges.splitReceivableCount > 0 && (() => {
                                                        const isPayableSplit = tx.debtType === 'payable' ||
                                                            (row.splitSubRows.some((s) => s.isReceivable) && row.splitSubRows.filter((s) => s.isReceivable).every((s) => s.debtType === 'payable'));
                                                        return (
                                                            <span
                                                                className="itemized-chip debt-chip"
                                                                title={`${row.badges.splitReceivableCount} ${isPayableSplit ? 'payable' : 'receivable'} split(s)`}
                                                            >
                                                                {row.badges.splitReceivableCount} {isPayableSplit ? 'Split A/P' : 'Split A/R'}
                                                            </span>
                                                        );
                                                    })()}
                                                    {row.badges.escrowBadgeLabel && (
                                                        <span
                                                            className="itemized-chip escrow-chip"
                                                            title={tx.escrowPoolName ? `Pool: ${tx.escrowPoolName}` : 'Subscription Escrow'}
                                                        >
                                                            {row.badges.escrowBadgeLabel}
                                                        </span>
                                                    )}
                                                    {row.badges.investmentBadgeLabel && (
                                                        <span
                                                            className="itemized-chip investment-chip"
                                                            title={tx.investmentHoldingName ? `Investment: ${tx.investmentHoldingName}` : 'Investment Event'}
                                                        >
                                                            {row.badges.investmentBadgeLabel}
                                                        </span>
                                                    )}
                                                    {row.badges.transferFeeBadgeLabel && (
                                                        <span
                                                            className="itemized-chip transfer-fee-chip"
                                                            title="Linked to parent fund transfer"
                                                        >
                                                            {row.badges.transferFeeBadgeLabel}
                                                        </span>
                                                    )}
                                                </div>
                                            </td>

                                            {/* 5. Category */}
                                            <td className="col-category">
                                                {row.categoryAncestors.length > 0 ? (
                                                    (() => {
                                                        const isExpanded = expandedCategoryRowIds.has(rowKey);
                                                        return (
                                                            <button
                                                                type="button"
                                                                className={`category-badge is-nested ${isExpanded ? 'is-expanded' : ''}`}
                                                                aria-expanded={isExpanded}
                                                                title={row.categoryFullPath}
                                                                onClick={() => toggleCategoryExpansion(rowKey)}
                                                            >
                                                                <span className="category-ancestors">
                                                                    {row.categoryAncestorPath}
                                                                </span>
                                                                <span className="category-leaf-row">
                                                                    {row.categoryColor && (
                                                                        <span
                                                                            className="category-swatch-dot"
                                                                            style={{ backgroundColor: row.categoryColor }}
                                                                            aria-hidden="true"
                                                                        />
                                                                    )}
                                                                    <span className="category-label">{row.categoryLeaf}</span>
                                                                </span>
                                                            </button>
                                                        );
                                                    })()
                                                ) : (
                                                    <span className="category-badge" title={row.categoryFullPath}>
                                                        {row.categoryColor && (
                                                            <span
                                                                className="category-swatch-dot"
                                                                style={{ backgroundColor: row.categoryColor }}
                                                                aria-hidden="true"
                                                            />
                                                        )}
                                                        <span className="category-label">{row.category}</span>
                                                    </span>
                                                )}
                                            </td>

                                            {/* 6. Accounts */}
                                            <td className="col-account">
                                                <span
                                                    className={`account-badge ${row.isContactFunded ? 'is-contact-funded' : ''}`}
                                                    title={row.accountsLabel}
                                                >
                                                    {row.accountsLabel}
                                                </span>
                                            </td>

                                            {/* 7. Debit */}
                                            <td className="col-debit tabular-nums">
                                                {row.debitAmount !== null ? (
                                                    <span className={`amount-value ${isTransfer ? 'amount-transfer' : 'amount-income'}`}>
                                                        {formatCurrency(row.debitAmount)}
                                                    </span>
                                                ) : (
                                                    <span className="amount-empty">—</span>
                                                )}
                                            </td>

                                            {/* 8. Credit */}
                                            <td className="col-credit tabular-nums">
                                                {row.creditAmount !== null ? (
                                                    <span className={`amount-value ${isTransfer ? 'amount-transfer' : 'amount-expense'}`}>
                                                        {formatCurrency(row.creditAmount)}
                                                    </span>
                                                ) : (
                                                    <span className="amount-empty">—</span>
                                                )}
                                            </td>

                                            {/* 9. Notes */}
                                            <td className="col-notes">
                                                <span
                                                    className={`notes-cell-text ${row.notes === '—' ? 'notes-empty' : ''}`}
                                                    title={row.notes !== '—' ? row.notes : undefined}
                                                >
                                                    {row.notes}
                                                </span>
                                            </td>

                                            {/* 10. Actions */}
                                            <td className="col-actions">
                                                <div className="row-actions-group">
                                                    {onDuplicateTransaction && (
                                                        <button
                                                            type="button"
                                                            className="sheet-duplicate-btn"
                                                            onClick={() => onDuplicateTransaction(tx)}
                                                            aria-label="Duplicate transaction"
                                                            title="Duplicate transaction"
                                                        >
                                                            <Copy size={13} aria-hidden="true" />
                                                        </button>
                                                    )}
                                                    <div className="action-wrapper" ref={isMenuOpen ? menuRef : null}>
                                                        <button
                                                            type="button"
                                                            className="sheet-action-trigger"
                                                            onClick={() => setActiveMenuId(isMenuOpen ? null : (tx.id || null))}
                                                            title="Row actions"
                                                            aria-label="Row actions"
                                                            aria-expanded={isMenuOpen}
                                                        >
                                                            <MoreHorizontal size={14} aria-hidden="true" />
                                                        </button>

                                                        {isMenuOpen && (
                                                            <div className="sheet-action-dropdown">
                                                                {onDuplicateTransaction && (
                                                                    <button
                                                                        type="button"
                                                                        className="dropdown-item"
                                                                        onClick={() => {
                                                                            onDuplicateTransaction(tx);
                                                                            setActiveMenuId(null);
                                                                        }}
                                                                    >
                                                                        <Copy size={12} aria-hidden="true" />
                                                                        <span>Duplicate Row</span>
                                                                    </button>
                                                                )}
                                                                {onEditTransaction && (
                                                                    <button
                                                                        type="button"
                                                                        className="dropdown-item"
                                                                        onClick={() => {
                                                                            onEditTransaction(tx);
                                                                            setActiveMenuId(null);
                                                                        }}
                                                                    >
                                                                        <Edit2 size={12} aria-hidden="true" />
                                                                        <span>Edit Row</span>
                                                                    </button>
                                                                )}
                                                                {onDeleteTransaction && tx.id && (
                                                                    <button
                                                                        type="button"
                                                                        className="dropdown-item delete-item"
                                                                        onClick={() => handleDelete(tx)}
                                                                    >
                                                                        <Trash2 size={12} aria-hidden="true" />
                                                                        <span>Delete Row</span>
                                                                    </button>
                                                                )}
                                                            </div>
                                                        )}
                                                    </div>
                                                </div>
                                            </td>
                                        </tr>

                                        {isSplitExpanded && row.splitSubRows.map((sub) => (
                                            <tr
                                                key={`${rowKey}-sub-${sub.id}`}
                                                className={`sheet-split-subrow ${row.statusClass}`}
                                            >
                                                <td className="col-index tabular-nums">
                                                    <span className="split-subrow-arrow" aria-hidden="true">↳</span>
                                                </td>
                                                <td className="col-date tabular-nums">
                                                    <span className="split-subrow-index">Split {sub.indexLabel}</span>
                                                </td>
                                                <td className="col-name">
                                                    <span
                                                        className={`split-subrow-name ${sub.name === '—' ? 'details-empty' : ''}`}
                                                        title={sub.name !== '—' ? sub.name : undefined}
                                                    >
                                                        {sub.name}
                                                    </span>
                                                </td>
                                                <td className="col-desc">
                                                    <div className="desc-content">
                                                        <span
                                                            className={`details-text ${sub.transactionDetails === '—' ? 'details-empty' : ''}`}
                                                            title={sub.transactionDetails !== '—' ? sub.transactionDetails : undefined}
                                                        >
                                                            {sub.transactionDetails}
                                                        </span>
                                                        {sub.isReceivable && (
                                                            <span
                                                                className="itemized-chip debt-chip"
                                                                title={sub.contactName ? `Linked to ${sub.contactName}` : 'Linked split debt'}
                                                            >
                                                                {sub.debtType === 'payable' ? 'A/P' : 'A/R'}
                                                            </span>
                                                        )}
                                                    </div>
                                                </td>
                                                <td className="col-category">
                                                    <span className="category-badge" title={sub.categoryFullPath}>
                                                        {sub.categoryColor && (
                                                            <span
                                                                className="category-swatch-dot"
                                                                style={{ backgroundColor: sub.categoryColor }}
                                                                aria-hidden="true"
                                                            />
                                                        )}
                                                        <span className="category-label">{sub.categoryLeaf}</span>
                                                    </span>
                                                </td>
                                                <td className="col-account">
                                                    <span className="account-badge" title={sub.accountsLabel}>
                                                        {sub.accountsLabel}
                                                    </span>
                                                </td>
                                                <td className="col-debit tabular-nums">
                                                    {sub.debitAmount !== null ? (
                                                        <span className={`amount-value ${isTransfer ? 'amount-transfer' : 'amount-income'}`}>
                                                            {formatCurrency(sub.debitAmount)}
                                                        </span>
                                                    ) : (
                                                        <span className="amount-empty">—</span>
                                                    )}
                                                </td>
                                                <td className="col-credit tabular-nums">
                                                    {sub.creditAmount !== null ? (
                                                        <span className={`amount-value ${isTransfer ? 'amount-transfer' : 'amount-expense'}`}>
                                                            {formatCurrency(sub.creditAmount)}
                                                        </span>
                                                    ) : (
                                                        <span className="amount-empty">—</span>
                                                    )}
                                                </td>
                                                <td className="col-notes">
                                                    <span
                                                        className={`notes-cell-text ${sub.notes === '—' ? 'notes-empty' : ''}`}
                                                        title={sub.notes !== '—' ? sub.notes : undefined}
                                                    >
                                                        {sub.notes}
                                                    </span>
                                                </td>
                                                <td className="col-actions" />
                                            </tr>
                                        ))}
                                    </React.Fragment>
                                );
                            })
                        )}
                    </tbody>
                </table>
            </div>

            {/* Excel-style Spreadsheet Status Bar */}
            <div className="sheet-status-bar">
                <div className="status-bar-left">
                    <span className="status-pill status-ready">READY</span>
                    <span>{projectedRows.length} rows in workbook</span>
                    {periodLabel && <span>· {periodLabel}</span>}
                </div>
                <div className="status-bar-right tabular-nums">
                    <span>Inflow: <strong>+{formatCurrency(totalInflow)}</strong></span>
                    <span className="status-divider">|</span>
                    <span>Outflow: <strong>-{formatCurrency(totalOutflow)}</strong></span>
                    <span className="status-divider">|</span>
                    <span>Net: <strong className={netSavings >= 0 ? 'net-pos' : 'net-neg'}>
                        {netSavings >= 0 ? '+' : ''}{formatCurrency(netSavings)}
                    </strong></span>
                </div>
            </div>
        </div>
    );
};
