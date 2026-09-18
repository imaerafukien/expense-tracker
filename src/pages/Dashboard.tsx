import { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { usePeriod } from '../context/PeriodContext';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import PeriodSelector from '../components/PeriodSelector';
import SummaryCard from '../components/SummaryCard';
import BalanceChart from '../components/BalanceChart';
import RecentTransactions from '../components/RecentTransactions';
import AddTransactionModal from '../components/AddTransactionModal';
import ReceiptScannerModal from '../components/ReceiptScannerModal';
import { Wallet, TrendingUp, TrendingDown, CreditCard, Plus, Sparkles } from 'lucide-react';
import { getAccounts, subscribeToTransactions } from '../firebase/db';
import type { Transaction, Account } from '../firebase/db';

export default function Dashboard() {
    const { user } = useAuth();
    const { isInPeriod, periodLabel, selectedMonth } = usePeriod();
    const navigate = useNavigate();
    const [isAddModalOpen, setIsAddModalOpen] = useState(false);
    const [isReceiptModalOpen, setIsReceiptModalOpen] = useState(false);
    const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);
    const [transactions, setTransactions] = useState<Transaction[]>([]);
    const [accounts, setAccounts] = useState<Account[]>([]);

    const loadAccounts = useCallback(async () => {
        if (!user) return;
        try {
            const accs = await getAccounts(user.uid);
            setAccounts(accs);
        } catch (e) {
            console.error('Error fetching accounts:', e);
        }
    }, [user]);

    useEffect(() => {
        if (!user) return;

        loadAccounts();
        const unsubscribe = subscribeToTransactions(user.uid, (txs) => {
            setTransactions(txs);
            loadAccounts();
        });

        return () => unsubscribe();
    }, [user, loadAccounts]);

    // Period filtered transactions
    const periodTransactions = useMemo(() => {
        return transactions.filter(tx => isInPeriod(tx.date));
    }, [transactions, isInPeriod]);

    // Period metrics
    const { periodIncome, periodExpenses, periodNetSavings } = useMemo(() => {
        let income = 0;
        let expense = 0;
        periodTransactions.forEach(tx => {
            if (tx.type === 'income') income += tx.amount;
            if (tx.type === 'expense') expense += tx.amount;
        });
        return {
            periodIncome: income,
            periodExpenses: expense,
            periodNetSavings: income - expense,
        };
    }, [periodTransactions]);

    // Credit Card Liabilities total (GAAP Liability)
    const creditCardDebt = useMemo(() => {
        return accounts
            .filter(a => a.type === 'credit')
            .reduce((sum, a) => sum + Math.abs(a.balance || 0), 0);
    }, [accounts]);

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
        loadAccounts();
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

                    <PeriodSelector />

                    <div className="dashboard-grid">
                        <div className="summary-cards-container">
                            <SummaryCard
                                title={selectedMonth ? `${periodLabel} Savings` : "Net Cash Flow"}
                                amount={periodNetSavings}
                                icon={<Wallet size={20} />}
                                color={periodNetSavings >= 0 ? "primary" : "danger"}
                            />
                            <SummaryCard
                                title={selectedMonth ? `${periodLabel} Income` : "Total Income"}
                                amount={periodIncome}
                                icon={<TrendingUp size={20} />}
                                color="success"
                            />
                            <SummaryCard
                                title={selectedMonth ? `${periodLabel} Expenses` : "Total Expenses"}
                                amount={periodExpenses}
                                icon={<TrendingDown size={20} />}
                                color="danger"
                            />
                            <SummaryCard
                                title="Credit Card Debt"
                                amount={creditCardDebt}
                                icon={<CreditCard size={20} />}
                                color="warning"
                            />
                        </div>

                        <div className="main-content-row">
                            <div className="main-chart">
                                <BalanceChart transactions={transactions} />
                            </div>
                            <div className="main-transactions">
                                <RecentTransactions
                                    transactions={periodTransactions.slice(0, 5)}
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
                onClose={() => {
                    setIsReceiptModalOpen(false);
                    loadAccounts();
                }}
                onTransactionAdded={() => {
                    loadAccounts();
                }}
            />
        </div>
    );
}

