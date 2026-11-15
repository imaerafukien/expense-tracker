/**
 * @purpose Tabular financial spreadsheet ledger component rendering transaction rows, status bars, and inline actions.
 */

import React, { useState, useRef, useEffect } from 'react';
import { format } from 'date-fns';
import {
    MoreHorizontal,
    Edit2,
    Trash2,
    Receipt as ReceiptIcon,
    ArrowDownRight,
    ArrowUpRight,
    ArrowLeftRight,
    AlertCircle,
    X
} from 'lucide-react';
import type { Transaction } from '../firebase/db';
import { formatCurrency } from '../utils/formatters';
import { getReceivableSplitAmount } from '../utils/categoryAggregation';
import { isEscrowFinancingTransaction, getEscrowBillOffsetAmount } from '../utils/escrowAccounting';
import { useFinancialData } from '../context/FinancialDataContext';
import './SheetLedger.css';

interface SheetLedgerProps {
    transactions: Transaction[];
    onEditTransaction?: (tx: Transaction) => void;
    onDeleteTransaction?: (txId: string) => Promise<void>;
    periodLabel?: string;
    filterQuery?: string;
    onClearFilter?: () => void;
}

/**
 * @purpose Render high-density spreadsheet grid with frozen headers, category Primer dots, and tabular monetary alignment.
 * 
 * Replaces disconnected floating transaction cards with a professional, high-density
 * spreadsheet data grid. Features:
 * - 36px compact rows with frozen column headers
 * - Monospace tabular alignment for row index (#), date, and financial figures
 * - 3px solid status indicator with subtle 90° horizontal linear gradient wash on hover
 * - Category badge with calibrated Primer swatch indicator dot
 * - Excel-style bottom workbook status bar
 */
export const SheetLedger: React.FC<SheetLedgerProps> = ({
    transactions,
    onEditTransaction,
    onDeleteTransaction,
    periodLabel,
    filterQuery,
    onClearFilter
}) => {
    const { categories } = useFinancialData();
    const [activeMenuId, setActiveMenuId] = useState<string | null>(null);
    const [deletingId, setDeletingId] = useState<string | null>(null);
    const [deleteError, setDeleteError] = useState<string | null>(null);
    const menuRef = useRef<HTMLDivElement | null>(null);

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

    const handleDelete = async (txId: string) => {
        setDeleteError(null);
        if (!window.confirm('Delete this transaction from ledger?')) return;
        if (!onDeleteTransaction) return;

        setDeletingId(txId);
        try {
            await onDeleteTransaction(txId);
            setActiveMenuId(null);
        } catch (err) {
            console.error('Failed to delete transaction:', err);
            const message = err instanceof Error ? err.message : 'Failed to delete transaction. Please try again.';
            setDeleteError(message);
        } finally {
            setDeletingId(null);
        }
    };

    // Category color lookup
    const getCatColor = (tx: Transaction): string | undefined => {
        const catObj = tx.categoryId
            ? categories.find(c => c.id === tx.categoryId)
            : categories.find(c => c.name.toLowerCase() === tx.category?.toLowerCase());
        return catObj?.color;
    };

    // Status type mapping
    const getStatusClass = (tx: Transaction): string => {
        if (tx.type === 'income') return 'status-income';
        if (tx.type === 'transfer') return 'status-transfer';
        return 'status-expense';
    };

    // Summary calculations for the bottom status bar (GAAP operating cash flows)
    const totalOutflow = transactions
        .filter(t => t.type === 'expense' && t.category !== 'Debt Repayment' && t.category !== 'Debt / Receivable' && !t.debtType && t.category !== 'Investments' && !isEscrowFinancingTransaction(t))
        .reduce((sum, t) => sum + Math.max(0, t.amount - getReceivableSplitAmount(t) - getEscrowBillOffsetAmount(t)), 0);

    const totalInflow = transactions
        .filter(t => t.type === 'income' && t.category !== 'Debt Repayment' && t.category !== 'Debt / Receivable' && !t.debtType && t.category !== 'Investments' && !isEscrowFinancingTransaction(t))
        .reduce((sum, t) => sum + t.amount, 0);

    return (
        <div className="sheet-ledger-container" role="region" aria-label="Sheet Ledger Grid">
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
                        <X size={14} />
                    </button>
                </div>
            )}

            {/* Sheet Ledger Table */}
            <div className="sheet-grid-wrapper">
                <table className="sheet-table" role="table">
                    <thead>
                        <tr className="sheet-header-row">
                            <th className="col-index">#</th>
                            <th className="col-status" title="Transaction Type / Status">ST</th>
                            <th className="col-date">DATE</th>
                            <th className="col-desc">DESCRIPTION & NOTES</th>
                            <th className="col-account">ACCOUNT</th>
                            <th className="col-category">CATEGORY</th>
                            <th className="col-amount">AMOUNT</th>
                            <th className="col-actions"></th>
                        </tr>
                    </thead>
                    <tbody>
                        {transactions.length === 0 ? (
                            <tr className="sheet-empty-row">
                                <td colSpan={8} className="sheet-empty-cell">
                                    <div className="empty-message">
                                        <span>No transactions found in this sheet view.</span>
                                        {filterQuery && (
                                            <button
                                                type="button"
                                                className="empty-clear-btn"
                                                onClick={onClearFilter}
                                            >
                                                Clear filter "{filterQuery}"
                                            </button>
                                        )}
                                    </div>
                                </td>
                            </tr>
                        ) : (
                            transactions.map((tx, idx) => {
                                const rowNumber = String(idx + 1).padStart(2, '0');
                                const catColor = getCatColor(tx);
                                const statusClass = getStatusClass(tx);
                                const isIncome = tx.type === 'income';
                                const isTransfer = tx.type === 'transfer';
                                const isMenuOpen = activeMenuId === tx.id;

                                return (
                                    <tr
                                        key={tx.id || idx}
                                        className={`sheet-row ${statusClass} ${deletingId === tx.id ? 'row-deleting' : ''}`}
                                    >
                                        {/* Row Index */}
                                        <td className="col-index tabular-nums">
                                            {rowNumber}
                                        </td>

                                        {/* 3px Solid Status Bar & Type Pip */}
                                        <td className="col-status">
                                            <div className="status-indicator-bar" />
                                            {isIncome ? (
                                                <ArrowUpRight size={13} className="type-icon type-income" />
                                            ) : isTransfer ? (
                                                <ArrowLeftRight size={13} className="type-icon type-transfer" />
                                            ) : (
                                                <ArrowDownRight size={13} className="type-icon type-expense" />
                                            )}
                                        </td>

                                        {/* Date */}
                                        <td className="col-date tabular-nums">
                                            {format(tx.date, 'MMM dd, yyyy')}
                                        </td>

                                        {/* Description + Notes */}
                                        <td className="col-desc">
                                            <div className="desc-content">
                                                <span className="merchant-name">{tx.merchant || tx.category || 'Transaction'}</span>
                                                {tx.note && (
                                                    <span className="note-snippet" title={tx.note}>
                                                        "{tx.note}"
                                                    </span>
                                                )}
                                                {Boolean(tx.receiptUrl || tx.storagePath) && (
                                                    <span className="receipt-chip" title="Receipt image attached">
                                                        <ReceiptIcon size={11} />
                                                        <span>Receipt</span>
                                                    </span>
                                                )}
                                                {Boolean(tx.itemizedBreakdown && tx.itemizedBreakdown.length > 0) && (
                                                    <span className="itemized-chip" title={`${tx.itemizedBreakdown!.length} itemized items`}>
                                                        {tx.itemizedBreakdown!.length} items
                                                    </span>
                                                )}
                                                {Boolean(tx.debtType || tx.category === 'Debt / Receivable') && (
                                                    <span className="itemized-chip" title={tx.contactName ? `Linked to ${tx.contactName}` : 'Linked Debt'} style={{ background: 'rgba(99, 102, 241, 0.15)', color: '#a5b4fc', border: '1px solid rgba(99, 102, 241, 0.3)' }}>
                                                        {tx.debtType === 'receivable' ? 'Receivable' : 'Debt'}
                                                    </span>
                                                )}
                                                {Boolean(tx.linkedDebtRecordIds && tx.linkedDebtRecordIds.length > 0) && (
                                                    <span className="itemized-chip" title={`${tx.linkedDebtRecordIds?.length || 0} receivable split(s)`} style={{ background: 'rgba(99, 102, 241, 0.15)', color: '#a5b4fc', border: '1px solid rgba(99, 102, 241, 0.3)' }}>
                                                        {tx.linkedDebtRecordIds?.length || 0} Split A/R
                                                    </span>
                                                )}
                                                {Boolean(tx.escrowEntryType) && (
                                                    <span className="itemized-chip" title={tx.escrowPoolName ? `Pool: ${tx.escrowPoolName}` : 'Subscription Escrow'} style={{ background: 'rgba(56, 189, 248, 0.15)', color: '#7dd3fc', border: '1px solid rgba(56, 189, 248, 0.3)' }}>
                                                        {tx.escrowEntryType === 'deposit' ? 'Escrow Deposit' : tx.escrowEntryType === 'bill_drawdown' ? 'Pool Bill' : 'Escrow Refund'}
                                                    </span>
                                                )}
                                            </div>
                                        </td>

                                        {/* Account Badge */}
                                        <td className="col-account">
                                            <span className="account-badge">
                                                {isTransfer && tx.toAccount
                                                    ? `${tx.account} → ${tx.toAccount}`
                                                    : tx.account}
                                            </span>
                                        </td>

                                        {/* Category Badge with Color Dot */}
                                        <td className="col-category">
                                            <span className="category-badge">
                                                {catColor && (
                                                    <span
                                                        className="category-swatch-dot"
                                                        style={{ backgroundColor: catColor }}
                                                    />
                                                )}
                                                <span className="category-label">{tx.category}</span>
                                            </span>
                                        </td>

                                        {/* Amount */}
                                        <td className="col-amount tabular-nums">
                                            <span className={`amount-value ${isIncome ? 'amount-income' : isTransfer ? 'amount-transfer' : 'amount-expense'}`}>
                                                {isIncome ? '+' : isTransfer ? '' : '-'}
                                                {formatCurrency(tx.amount)}
                                            </span>
                                        </td>

                                        {/* Actions */}
                                        <td className="col-actions">
                                            <div className="action-wrapper" ref={isMenuOpen ? menuRef : null}>
                                                <button
                                                    type="button"
                                                    className="sheet-action-trigger"
                                                    onClick={() => setActiveMenuId(isMenuOpen ? null : (tx.id || null))}
                                                    title="Row actions"
                                                    aria-label="Row actions"
                                                >
                                                    <MoreHorizontal size={14} />
                                                </button>

                                                {isMenuOpen && (
                                                    <div className="sheet-action-dropdown">
                                                        {onEditTransaction && (
                                                            <button
                                                                type="button"
                                                                className="dropdown-item"
                                                                onClick={() => {
                                                                    onEditTransaction(tx);
                                                                    setActiveMenuId(null);
                                                                }}
                                                            >
                                                                <Edit2 size={12} />
                                                                <span>Edit Row</span>
                                                            </button>
                                                        )}
                                                        {onDeleteTransaction && tx.id && (
                                                            <button
                                                                type="button"
                                                                className="dropdown-item delete-item"
                                                                onClick={() => handleDelete(tx.id!)}
                                                            >
                                                                <Trash2 size={12} />
                                                                <span>Delete Row</span>
                                                            </button>
                                                        )}
                                                    </div>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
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
                    <span>{transactions.length} rows in workbook</span>
                    {periodLabel && <span>· {periodLabel}</span>}
                </div>
                <div className="status-bar-right tabular-nums">
                    <span>Inflow: <strong>+{formatCurrency(totalInflow)}</strong></span>
                    <span className="status-divider">|</span>
                    <span>Outflow: <strong>-{formatCurrency(totalOutflow)}</strong></span>
                    <span className="status-divider">|</span>
                    <span>Net: <strong className={totalInflow >= totalOutflow ? 'net-pos' : 'net-neg'}>
                        {totalInflow >= totalOutflow ? '+' : ''}{formatCurrency(totalInflow - totalOutflow)}
                    </strong></span>
                </div>
            </div>
        </div>
    );
};
