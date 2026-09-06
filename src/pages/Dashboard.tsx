import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import SummaryCard from '../components/SummaryCard';
import BalanceChart from '../components/BalanceChart';
import RecentTransactions from '../components/RecentTransactions';
import AddTransactionModal from '../components/AddTransactionModal';
import ReceiptScannerModal from '../components/ReceiptScannerModal';
import { Wallet, TrendingUp, TrendingDown, Plus, Sparkles } from 'lucide-react';
import { collection, query, where, orderBy, onSnapshot } from 'firebase/firestore';
import { db } from '../firebase/config';
import type { Transaction } from '../firebase/db';

export default function Dashboard() {
    const { user } = useAuth();
    const navigate = useNavigate();
    const [isAddModalOpen, setIsAddModalOpen] = useState(false);
    const [isReceiptModalOpen, setIsReceiptModalOpen] = useState(false);
    const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);
    const [transactions, setTransactions] = useState<Transaction[]>([]);

    // Derived state
    const [totalIncome, setTotalIncome] = useState(0);
    const [totalExpenses, setTotalExpenses] = useState(0);

    useEffect(() => {
        if (!user) return;

        const q = query(
            collection(db, 'transactions'),
            where('userId', '==', user.uid),
            orderBy('date', 'desc')
        );

        const unsubscribe = onSnapshot(q, (snapshot) => {
            const txs: Transaction[] = [];
            let income = 0;
            let expense = 0;

            snapshot.forEach((docSnapshot) => {
                const data = docSnapshot.data();
                const tx = {
                    id: docSnapshot.id,
                    ...data,
                    date: data.date.toDate(),
                } as Transaction;

                txs.push(tx);
                if (tx.type === 'income') income += tx.amount;
                if (tx.type === 'expense') expense += tx.amount;
            });

            setTransactions(txs);
            setTotalIncome(income);
            setTotalExpenses(expense);
        }, (error) => {
            console.error("Error fetching transactions loop: ", error);
        });

        return () => unsubscribe();
    }, [user]);

    const runningBalance = totalIncome - totalExpenses;

    const handleOpenCreate = () => {
        setEditingTransaction(null);
        setIsAddModalOpen(true);
    };

    const handleEditTransaction = (tx: Transaction) => {
        setEditingTransaction(tx);
        setIsAddModalOpen(true);
    };

    const handleCloseModal = () => {
        setIsAddModalOpen(false);
        setEditingTransaction(null);
    };

    return (
        <div className="app-container">
            <Sidebar />
            <div className="main-wrapper">
                <Topbar />
                <main className="dashboard-content">
                    <div className="page-header header-with-action">
                        <div>
                            <h1>Financial Overview</h1>
                            <p className="text-muted">Track your income, expenses, and running cash flow balance.</p>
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
                            <button className="btn-primary flex-center" onClick={handleOpenCreate}>
                                <Plus size={18} className="mr-2" /> Add Transaction
                            </button>
                        </div>
                    </div>

                    <div className="dashboard-grid">
                        <div className="summary-cards-container">
                            <SummaryCard
                                title="Net Balance"
                                amount={runningBalance}
                                icon={<Wallet size={20} />}
                                color="primary"
                            />
                            <SummaryCard
                                title="Total Income"
                                amount={totalIncome}
                                icon={<TrendingUp size={20} />}
                                color="success"
                            />
                            <SummaryCard
                                title="Total Expenses"
                                amount={totalExpenses}
                                icon={<TrendingDown size={20} />}
                                color="danger"
                            />
                        </div>

                        <div className="main-content-row">
                            <div className="main-chart">
                                <BalanceChart transactions={transactions} />
                            </div>
                            <div className="main-transactions">
                                <RecentTransactions
                                    transactions={transactions.slice(0, 5)}
                                    onEditTransaction={handleEditTransaction}
                                    onViewAll={() => navigate('/transactions')}
                                />
                            </div>
                        </div>
                    </div>
                </main>
            </div>
            <AddTransactionModal
                isOpen={isAddModalOpen}
                onClose={handleCloseModal}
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

