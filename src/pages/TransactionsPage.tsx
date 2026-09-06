import { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import RecentTransactions from '../components/RecentTransactions';
import AddTransactionModal from '../components/AddTransactionModal';
import ReceiptScannerModal from '../components/ReceiptScannerModal';
import { Plus, Search, Filter, Sparkles } from 'lucide-react';
import { collection, query, where, orderBy, onSnapshot } from 'firebase/firestore';
import { db } from '../firebase/config';
import type { Transaction } from '../firebase/db';

export default function TransactionsPage() {
    const { user } = useAuth();
    const [searchParams] = useSearchParams();
    const urlQuery = searchParams.get('q') || '';

    const [transactions, setTransactions] = useState<Transaction[]>([]);
    const [userSearchTerm, setUserSearchTerm] = useState<string | null>(null);
    const searchTerm = userSearchTerm !== null ? userSearchTerm : urlQuery;
    const [selectedType, setSelectedType] = useState<'all' | 'income' | 'expense' | 'transfer'>('all');
    const [isAddModalOpen, setIsAddModalOpen] = useState(false);
    const [isReceiptModalOpen, setIsReceiptModalOpen] = useState(false);
    const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);

    useEffect(() => {
        if (!user) return;

        const q = query(
            collection(db, 'transactions'),
            where('userId', '==', user.uid),
            orderBy('date', 'desc')
        );

        const unsubscribe = onSnapshot(q, (snapshot) => {
            const txs: Transaction[] = [];
            snapshot.forEach((docSnapshot) => {
                const data = docSnapshot.data();
                txs.push({
                    id: docSnapshot.id,
                    ...data,
                    date: data.date.toDate(),
                } as Transaction);
            });
            setTransactions(txs);
        });

        return () => unsubscribe();
    }, [user]);

    const filteredTransactions = transactions.filter((tx) => {
        const matchesType = selectedType === 'all' || tx.type === selectedType;
        const matchesSearch =
            (tx.category?.toLowerCase() || '').includes(searchTerm.toLowerCase()) ||
            (tx.merchant?.toLowerCase() || '').includes(searchTerm.toLowerCase()) ||
            (tx.note?.toLowerCase() || '').includes(searchTerm.toLowerCase()) ||
            (tx.account?.toLowerCase() || '').includes(searchTerm.toLowerCase());
        return matchesType && matchesSearch;
    });

    const handleEdit = (tx: Transaction) => {
        setEditingTransaction(tx);
        setIsAddModalOpen(true);
    };

    return (
        <div className="app-container">
            <Sidebar />
            <div className="main-wrapper">
                <Topbar />
                <main className="dashboard-content">
                    <div className="page-header header-with-action">
                        <div>
                            <h1>All Transactions</h1>
                            <p className="text-muted">Manage, search, edit, and organize all your financial transactions.</p>
                        </div>
                        <div style={{ display: 'flex', gap: '0.75rem' }}>
                            <button
                                className="btn-secondary flex-center"
                                onClick={() => setIsReceiptModalOpen(true)}
                                style={{
                                    borderColor: 'rgba(59, 130, 246, 0.4)',
                                    color: 'var(--accent-primary)',
                                    background: 'rgba(59, 130, 246, 0.08)'
                                }}
                            >
                                <Sparkles size={18} className="mr-2" /> Scan Receipt (AI)
                            </button>
                            <button className="btn-primary flex-center" onClick={() => { setEditingTransaction(null); setIsAddModalOpen(true); }}>
                                <Plus size={18} className="mr-2" /> Add Transaction
                            </button>
                        </div>
                    </div>

                    <div style={{ display: 'flex', gap: '1rem', marginBottom: '1.5rem', flexWrap: 'wrap' }}>
                        <div style={{ position: 'relative', flex: 1, minWidth: '220px' }}>
                            <Search size={18} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                            <input
                                type="text"
                                placeholder="Search by merchant, category, account, or note..."
                                value={searchTerm}
                                onChange={(e) => setUserSearchTerm(e.target.value)}
                                style={{ paddingLeft: '2.5rem' }}
                            />
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                            <Filter size={18} style={{ color: 'var(--text-muted)' }} />
                            <select
                                value={selectedType}
                                onChange={(e) => setSelectedType(e.target.value as 'all' | 'income' | 'expense' | 'transfer')}
                                style={{ padding: '0.6rem 1rem' }}
                            >
                                <option value="all">All Types</option>
                                <option value="expense">Expenses Only</option>
                                <option value="income">Income Only</option>
                                <option value="transfer">Transfers Only</option>
                            </select>
                        </div>
                    </div>

                    <RecentTransactions
                        transactions={filteredTransactions}
                        onEditTransaction={handleEdit}
                    />
                </main>
            </div>

            <AddTransactionModal
                isOpen={isAddModalOpen}
                onClose={() => { setIsAddModalOpen(false); setEditingTransaction(null); }}
                transactionToEdit={editingTransaction}
            />
            <ReceiptScannerModal
                isOpen={isReceiptModalOpen}
                onClose={() => setIsReceiptModalOpen(false)}
                onTransactionAdded={() => {}}
            />
        </div>
    );
}
