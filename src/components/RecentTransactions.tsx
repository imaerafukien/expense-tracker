import { useState, useRef, useEffect } from 'react';
import { ArrowUpRight, ArrowDownRight, ArrowRightLeft, MoreHorizontal, Edit2, Trash2 } from 'lucide-react';
import { format } from 'date-fns';
import { useAuth } from '../context/AuthContext';
import { deleteTransaction } from '../firebase/db';
import type { Transaction } from '../firebase/db';
import './RecentTransactions.css';

interface RecentTransactionsProps {
    transactions: Transaction[];
    onEditTransaction?: (tx: Transaction) => void;
    onViewAll?: () => void;
}

export default function RecentTransactions({ transactions, onEditTransaction, onViewAll }: RecentTransactionsProps) {
    const { user } = useAuth();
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

    const formatAmount = (amount: number) => {
        return new Intl.NumberFormat('en-PH', {
            style: 'currency',
            currency: 'PHP',
        }).format(amount);
    };

    const handleDelete = async (txId: string) => {
        if (!window.confirm('Are you sure you want to delete this transaction?')) return;

        setDeletingId(txId);
        try {
            await deleteTransaction(txId, user?.uid);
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

    return (
        <div className="transactions-container">
            <div className="transactions-header">
                <h3 className="transactions-title">Recent Transactions</h3>
                {onViewAll && (
                    <button className="view-all-btn" onClick={onViewAll}>
                        View All
                    </button>
                )}
            </div>

            <div className="transactions-list">
                {transactions.length === 0 ? (
                    <div className="empty-state text-muted" style={{ padding: 'var(--space-6)', textAlign: 'center' }}>
                        No transactions yet. Add one to get started!
                    </div>
                ) : transactions.map((tx) => (
                    <div key={tx.id} className="transaction-item">
                        <div className={`tx-icon ${tx.type === 'income' ? 'icon-income' : (tx.type === 'transfer' ? 'icon-transfer' : 'icon-expense')}`}>
                            {tx.type === 'income' ? (
                                <ArrowUpRight size={20} />
                            ) : tx.type === 'transfer' ? (
                                <ArrowRightLeft size={18} />
                            ) : (
                                <ArrowDownRight size={20} />
                            )}
                        </div>

                        <div className="tx-details">
                            <div className="tx-name">
                                {tx.merchant
                                    ? tx.merchant
                                    : (tx.type === 'transfer' ? `Transfer to ${tx.toAccount || 'Account'}` : tx.category)}
                            </div>
                            <div className="tx-meta">
                                {tx.type === 'transfer' ? (
                                    <span>{tx.account} &rarr; {tx.toAccount || 'Account'}</span>
                                ) : (
                                    <>
                                        <span>{tx.account}</span>
                                        {tx.merchant && <span className="dot-separator">•</span>}
                                        {tx.merchant && <span>{tx.category}</span>}
                                    </>
                                )}
                                {tx.note && <span className="dot-separator">•</span>}
                                {tx.note && <span className="tx-note-snippet" title={tx.note}>{tx.note}</span>}
                            </div>
                        </div>

                        <div className="tx-trailing">
                            <div className={`tx-amount ${tx.type === 'income' ? 'text-success' : (tx.type === 'transfer' ? 'text-transfer' : '')}`}>
                                {tx.type === 'income' ? '+' : (tx.type === 'expense' ? '-' : '')}{formatAmount(tx.amount)}
                            </div>
                            <div className="tx-date">{format(tx.date, 'MMM dd, yyyy')}</div>
                        </div>

                        <div className="tx-action-wrapper" ref={activeMenuId === tx.id ? menuRef : null}>
                            <button
                                className="tx-action"
                                onClick={() => setActiveMenuId(activeMenuId === tx.id ? null : (tx.id || null))}
                                aria-label="Transaction options"
                                disabled={deletingId === tx.id}
                            >
                                <MoreHorizontal size={18} />
                            </button>

                            {activeMenuId === tx.id && (
                                <div className="tx-dropdown-menu">
                                    <button className="dropdown-item" onClick={() => handleEdit(tx)}>
                                        <Edit2 size={14} className="mr-2" /> Edit
                                    </button>
                                    <button className="dropdown-item text-danger" onClick={() => tx.id && handleDelete(tx.id)}>
                                        <Trash2 size={14} className="mr-2" /> Delete
                                    </button>
                                </div>
                            )}
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}

