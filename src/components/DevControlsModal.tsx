import { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { getDevStore } from '../firebase/db';
import type { Transaction, Account, Contact, DebtRecord, InvestmentHolding } from '../firebase/db';
import { seedAllDevData, clearAllDevData, addQuickDevTransaction } from '../utils/devMockData';
import { RefreshCw, Trash2, PlusCircle, X, Calendar, Database } from 'lucide-react';
import './DevControlsModal.css';

interface DevControlsModalProps {
    isOpen: boolean;
    onClose: () => void;
}

export default function DevControlsModal({ isOpen, onClose }: DevControlsModalProps) {
    const { user } = useAuth();
    const [statusMessage, setStatusMessage] = useState<string | null>(null);
    const [counts, setCounts] = useState({
        totalTxs: 0,
        txs2025: 0,
        txs2026: 0,
        accounts: 0,
        contacts: 0,
        debts: 0,
        investments: 0
    });

    const updateCounts = useCallback(() => {
        if (!user) return;
        const txs = getDevStore<Transaction[]>(`transactions_${user.uid}`, []);
        const accs = getDevStore<Account[]>(`accounts_${user.uid}`, []);
        const conts = getDevStore<Contact[]>(`contacts_${user.uid}`, []);
        const debts = getDevStore<DebtRecord[]>(`debts_${user.uid}`, []);
        const invs = getDevStore<InvestmentHolding[]>(`investments_${user.uid}`, []);

        let count2025 = 0;
        let count2026 = 0;
        txs.forEach(t => {
            const y = new Date(t.date).getFullYear();
            if (y === 2025) count2025++;
            if (y === 2026) count2026++;
        });

        setCounts({
            totalTxs: txs.length,
            txs2025: count2025,
            txs2026: count2026,
            accounts: accs.length,
            contacts: conts.length,
            debts: debts.length,
            investments: invs.length
        });
    }, [user]);

    useEffect(() => {
        if (isOpen) {
            updateCounts();
        }
    }, [isOpen, updateCounts]);

    if (!isOpen || !user) return null;

    const handleSeedMultiYear = () => {
        const res = seedAllDevData(user.uid, { include2025: true, include2026: true, clearFirst: true });
        updateCounts();
        setStatusMessage(`Successfully seeded ${res.transactionCount} transactions across 2025 & 2026!`);
        setTimeout(() => setStatusMessage(null), 3500);
    };

    const handleSeed2026Only = () => {
        const res = seedAllDevData(user.uid, { include2025: false, include2026: true, clearFirst: true });
        updateCounts();
        setStatusMessage(`Successfully seeded ${res.transactionCount} transactions for 2026 YTD only.`);
        setTimeout(() => setStatusMessage(null), 3500);
    };

    const handleQuickTx = () => {
        const tx = addQuickDevTransaction(user.uid);
        updateCounts();
        setStatusMessage(`Added transaction: ₱${tx.amount} at ${tx.merchant}!`);
        setTimeout(() => setStatusMessage(null), 3500);
    };

    const handleClearAll = () => {
        if (!window.confirm('Reset all mock data to an empty state? This will clear transactions, accounts, contacts, and investments for testing blank states.')) {
            return;
        }
        clearAllDevData(user.uid);
        updateCounts();
        setStatusMessage('Cleared all dev mock data. All views are now in initial blank state.');
        setTimeout(() => setStatusMessage(null), 3500);
    };

    return (
        <div className="dev-modal-overlay" onClick={onClose}>
            <div className="dev-modal-card" onClick={(e) => e.stopPropagation()}>
                <div className="dev-modal-header">
                    <div className="dev-modal-title">
                        <Database size={18} />
                        Dev Mock Store Controls
                    </div>
                    <button className="dev-close-btn" onClick={onClose} aria-label="Close Dev Controls">
                        <X size={20} />
                    </button>
                </div>

                <div className="dev-modal-body">
                    {statusMessage && (
                        <div className="dev-feedback-toast">
                            ✓ {statusMessage}
                        </div>
                    )}

                    <div className="dev-stats-grid">
                        <div className="dev-stat-badge">
                            <div className="dev-stat-value">{counts.totalTxs}</div>
                            <div className="dev-stat-label">Total Txs</div>
                        </div>
                        <div className="dev-stat-badge">
                            <div className="dev-stat-value">{counts.txs2025}</div>
                            <div className="dev-stat-label">2025 Txs</div>
                        </div>
                        <div className="dev-stat-badge">
                            <div className="dev-stat-value">{counts.txs2026}</div>
                            <div className="dev-stat-label">2026 Txs</div>
                        </div>
                        <div className="dev-stat-badge">
                            <div className="dev-stat-value">{counts.accounts}</div>
                            <div className="dev-stat-label">Accounts</div>
                        </div>
                        <div className="dev-stat-badge">
                            <div className="dev-stat-value">{counts.contacts}</div>
                            <div className="dev-stat-label">Contacts</div>
                        </div>
                        <div className="dev-stat-badge">
                            <div className="dev-stat-value">{counts.debts}</div>
                            <div className="dev-stat-label">Debt Records</div>
                        </div>
                    </div>

                    <div className="dev-actions-list">
                        <button className="dev-action-btn dev-btn-primary" onClick={handleSeedMultiYear}>
                            <RefreshCw size={18} />
                            <div>
                                <div>Re-seed Multi-Year Data (2025 + 2026)</div>
                                <div style={{ fontSize: '0.74rem', opacity: 0.8, fontWeight: 400 }}>
                                    Full 12-month 2025 closed year + 2026 YTD (~125 transactions)
                                </div>
                            </div>
                        </button>

                        <button className="dev-action-btn dev-btn-secondary" onClick={handleSeed2026Only}>
                            <Calendar size={18} />
                            <div>
                                <div>Seed Current Year Only (2026 YTD)</div>
                                <div style={{ fontSize: '0.74rem', opacity: 0.8, fontWeight: 400 }}>
                                    Lightweight setup: Jan–Sep 2026 with recent bill splits
                                </div>
                            </div>
                        </button>

                        <button className="dev-action-btn dev-btn-accent" onClick={handleQuickTx}>
                            <PlusCircle size={18} />
                            <div>
                                <div>Add Quick Transaction Today</div>
                                <div style={{ fontSize: '0.74rem', opacity: 0.8, fontWeight: 400 }}>
                                    Instantly inserts a 7-Eleven snack expense to test live reactivity
                                </div>
                            </div>
                        </button>

                        <button className="dev-action-btn dev-btn-danger" onClick={handleClearAll}>
                            <Trash2 size={18} />
                            <div>
                                <div>Reset to Blank / Empty State</div>
                                <div style={{ fontSize: '0.74rem', opacity: 0.8, fontWeight: 400 }}>
                                    Wipes all mock storage to verify empty state fallbacks
                                </div>
                            </div>
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}
