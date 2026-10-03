import { useState, useRef, useEffect } from 'react';
import { MoreHorizontal, Edit2, Trash2, Receipt as ReceiptIcon } from 'lucide-react';
import { format } from 'date-fns';
import { useAuth } from '../context/AuthContext';
import { deleteTransaction } from '../firebase/db';
import type { Transaction } from '../firebase/db';
import { formatCurrency } from '../utils/formatters';
import { useFinancialData } from '../context/FinancialDataContext';
import './RecentTransactions.css';

interface RecentTransactionsProps {
    transactions: Transaction[];
    onEditTransaction?: (tx: Transaction) => void;
    onViewAll?: () => void;
    title?: string;
    blurb?: string;
}

export default function RecentTransactions({
    transactions,
    onEditTransaction,
    onViewAll,
    title = 'RECENT TRANSACTIONS',
    blurb = '— Reconciled operating and personal expenses'
}: RecentTransactionsProps) {
    const { user } = useAuth();
    const { categories } = useFinancialData();
    const [activeMenuId, setActiveMenuId] = useState<string | null>(null);
    const [deletingId, setDeletingId] = useState<string | null>(null);
    const menuRef = useRef<HTMLDivElement | null>(null);

    // Close action menu when clicking outside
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
        if (!window.confirm('Are you sure you want to delete this transaction?')) return;
        if (!user) return;

        setDeletingId(txId);
        try {
            await deleteTransaction(user.uid, txId);
            setActiveMenuId(null);
        } catch (error) {
            console.error('Error deleting transaction:', error);
            alert('Failed to delete transaction.');
        } finally {
            setDeletingId(null);
        }
    };

    const handleEdit = (tx: Transaction) => {
        setActiveMenuId(null);
        if (onEditTransaction) {
            onEditTransaction(tx);
        }
    };

    // Helper to find category color swatch if configured
    const getCatColor = (tx: Transaction): string | undefined => {
        const catObj = tx.categoryId
            ? categories.find(c => c.id === tx.categoryId)
            : categories.find(c => c.name.toLowerCase() === tx.category?.toLowerCase());
        return catObj?.color;
    };

    return (
        <div className="transactions-container">
            {/* 13px Tracked Group Heading (Linear Style) */}
            <div className="group-header">
                <div className="group-header-left">
                    <span className="group-title">{title}</span>
                    <span className="group-count-pill">{transactions.length}</span>
                    <span className="group-blurb">{blurb}</span>
                </div>
                {onViewAll && (
                    <button className="view-all-btn" onClick={onViewAll}>
                        View All &rarr;
                    </button>
                )}
            </div>

            {/* Rows Feed */}
            <div className="transactions-list">
                {transactions.length === 0 ? (
                    <div className="empty-state text-muted">
                        No transactions recorded for this period.
                    </div>
                ) : transactions.map((tx) => {
                    const shortId = tx.id ? `#TX-${tx.id.slice(-4).toUpperCase()}` : '#TX-NEW';
                    const catColor = getCatColor(tx);

                    // Row status class (for 3px left status bar + 90deg gradient fade)
                    let statusClass = 'status-danger';
                    if (tx.type === 'income') {
                        statusClass = 'status-verified';
                    } else if (tx.type === 'transfer') {
                        statusClass = 'status-transfer';
                    }

                    return (
                        <div key={tx.id} className={`ledger-row ${statusClass}`}>
                            {/* Line 1: Primary Flex Row */}
                            <div className="ledger-row-primary">
                                <div className="ledger-title-group">
                                    <span className="ledger-title">
                                        {tx.merchant
                                            ? tx.merchant
                                            : (tx.type === 'transfer' ? `Transfer to ${tx.toAccount || 'Account'}` : tx.category)}
                                    </span>
                                </div>

                                <div className="ledger-trailing">
                                    <span className={`ledger-amount ${tx.type === 'income' ? 'amount-income' : (tx.type === 'transfer' ? 'amount-transfer' : '')}`}>
                                        {tx.type === 'income' ? '+' : (tx.type === 'expense' ? '-' : '')}{formatCurrency(tx.amount)}
                                    </span>

                                    <div className="tx-action-wrapper" ref={activeMenuId === tx.id ? menuRef : null}>
                                        <button
                                            className="tx-action"
                                            onClick={() => setActiveMenuId(activeMenuId === tx.id ? null : (tx.id || null))}
                                            aria-label="Transaction options"
                                            disabled={deletingId === tx.id}
                                        >
                                            <MoreHorizontal size={15} />
                                        </button>

                                        {activeMenuId === tx.id && (
                                            <div className="tx-dropdown-menu">
                                                <button className="dropdown-item" onClick={() => handleEdit(tx)}>
                                                    <Edit2 size={13} style={{ marginRight: '6px' }} /> Edit
                                                </button>
                                                <button className="dropdown-item text-danger" onClick={() => tx.id && handleDelete(tx.id)}>
                                                    <Trash2 size={13} style={{ marginRight: '6px' }} /> Delete
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>

                            {/* Line 2: 12px Sub-row with Middots & Subtle 5px Badges */}
                            <div className="ledger-row-sub">
                                <span className="ledger-tx-id">{shortId}</span>
                                <span className="middot">·</span>
                                <span>{format(tx.date, 'MMM dd, yyyy')}</span>

                                {tx.type === 'transfer' ? (
                                    <>
                                        <span className="middot">·</span>
                                        <span className="tiny-badge">{tx.account} &rarr; {tx.toAccount || 'Account'}</span>
                                    </>
                                ) : (
                                    <>
                                        <span className="middot">·</span>
                                        <span className="tiny-badge">{tx.account}</span>
                                        {tx.category && (
                                            <>
                                                <span className="middot">·</span>
                                                <span
                                                    className="tiny-badge"
                                                    style={catColor ? { borderColor: `rgba(${hexToRgb(catColor)}, 0.4)` } : undefined}
                                                >
                                                    {catColor && (
                                                        <span className="cat-dot" style={{ backgroundColor: catColor }} />
                                                    )}
                                                    {tx.category}
                                                </span>
                                            </>
                                        )}
                                    </>
                                )}

                                {tx.receiptUrl && (
                                    <>
                                        <span className="middot">·</span>
                                        <span className="tiny-badge receipt-chip">
                                            <ReceiptIcon size={11} style={{ marginRight: '2px' }} /> Receipt
                                        </span>
                                    </>
                                )}

                                {tx.note && (
                                    <>
                                        <span className="middot">·</span>
                                        <span className="tx-note-snippet" title={tx.note}>"{tx.note}"</span>
                                    </>
                                )}
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

/**
 * Helper to convert hex colors (e.g. #58a6ff) to rgb (e.g. "88, 166, 255")
 * for translucent border highlights
 */
function hexToRgb(hex: string): string {
    const cleanHex = hex.replace('#', '');
    if (cleanHex.length === 3) {
        const r = parseInt(cleanHex[0] + cleanHex[0], 16);
        const g = parseInt(cleanHex[1] + cleanHex[1], 16);
        const b = parseInt(cleanHex[2] + cleanHex[2], 16);
        return `${r}, ${g}, ${b}`;
    }
    if (cleanHex.length === 6) {
        const r = parseInt(cleanHex.slice(0, 2), 16);
        const g = parseInt(cleanHex.slice(2, 4), 16);
        const b = parseInt(cleanHex.slice(4, 6), 16);
        return `${r}, ${g}, ${b}`;
    }
    return '139, 148, 158'; // default fg-muted
}
