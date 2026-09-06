import { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import { collection, query, where, orderBy, onSnapshot } from 'firebase/firestore';
import { db } from '../firebase/config';
import type { Transaction } from '../firebase/db';
import { PieChart, TrendingUp, TrendingDown, DollarSign } from 'lucide-react';

export default function InsightsPage() {
    const { user } = useAuth();
    const [transactions, setTransactions] = useState<Transaction[]>([]);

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

    // Calculate category breakdown for expenses
    const categoryTotals: Record<string, number> = {};
    let totalExpense = 0;
    let totalIncome = 0;

    transactions.forEach(tx => {
        if (tx.type === 'expense') {
            categoryTotals[tx.category] = (categoryTotals[tx.category] || 0) + tx.amount;
            totalExpense += tx.amount;
        } else if (tx.type === 'income') {
            totalIncome += tx.amount;
        }
    });

    const formatAmount = (amount: number) => {
        return new Intl.NumberFormat('en-PH', {
            style: 'currency',
            currency: 'PHP',
        }).format(amount);
    };

    const sortedCategories = Object.entries(categoryTotals).sort(([, a], [, b]) => b - a);

    return (
        <div className="app-container">
            <Sidebar />
            <div className="main-wrapper">
                <Topbar />
                <main className="dashboard-content">
                    <div className="page-header">
                        <div>
                            <h1>Financial Insights</h1>
                            <p className="text-muted">Analyze your spending habits and category breakdowns.</p>
                        </div>
                    </div>

                    <div className="dashboard-grid">
                        <div className="summary-cards-container">
                            <div className="summary-card card-primary">
                                <div className="card-header">
                                    <h3 className="card-title">Savings Rate</h3>
                                    <div className="card-icon"><DollarSign size={20} /></div>
                                </div>
                                <div className="card-body">
                                    <div className="card-amount">
                                        {totalIncome > 0 ? `${Math.round(((totalIncome - totalExpense) / totalIncome) * 100)}%` : '0%'}
                                    </div>
                                </div>
                            </div>
                            <div className="summary-card card-success">
                                <div className="card-header">
                                    <h3 className="card-title">Total Inflows</h3>
                                    <div className="card-icon"><TrendingUp size={20} /></div>
                                </div>
                                <div className="card-body">
                                    <div className="card-amount">{formatAmount(totalIncome)}</div>
                                </div>
                            </div>
                            <div className="summary-card card-danger">
                                <div className="card-header">
                                    <h3 className="card-title">Total Outflows</h3>
                                    <div className="card-icon"><TrendingDown size={20} /></div>
                                </div>
                                <div className="card-body">
                                    <div className="card-amount">{formatAmount(totalExpense)}</div>
                                </div>
                            </div>
                        </div>

                        <div style={{ background: 'var(--glass-bg)', border: 'var(--glass-border)', borderRadius: '1rem', padding: '1.5rem', marginTop: '1.5rem' }}>
                            <h3 style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '1.5rem' }}>
                                <PieChart size={20} /> Expense Breakdown by Category
                            </h3>

                            {sortedCategories.length === 0 ? (
                                <p className="text-muted">No expense data available to analyze.</p>
                            ) : (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                                    {sortedCategories.map(([category, amount]) => {
                                        const percentage = totalExpense > 0 ? Math.round((amount / totalExpense) * 100) : 0;
                                        return (
                                            <div key={category}>
                                                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px', fontSize: '0.9rem' }}>
                                                    <span style={{ fontWeight: 500 }}>{category}</span>
                                                    <span>{formatAmount(amount)} ({percentage}%)</span>
                                                </div>
                                                <div style={{ width: '100%', height: '8px', background: 'rgba(255,255,255,0.08)', borderRadius: '4px', overflow: 'hidden' }}>
                                                    <div style={{ width: `${percentage}%`, height: '100%', background: 'var(--accent-primary)', borderRadius: '4px' }} />
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    </div>
                </main>
            </div>
        </div>
    );
}
