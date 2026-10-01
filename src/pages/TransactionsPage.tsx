import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import RecentTransactions from '../components/RecentTransactions';
import AddTransactionModal from '../components/AddTransactionModal';
import ReceiptScannerModal from '../components/ReceiptScannerModal';
import { ReceiptDropOverlay } from '../components/ReceiptDropOverlay';
import { useReceiptDropZone } from '../hooks/useReceiptDropZone';
import { Plus, Search, Filter, Sparkles } from 'lucide-react';
import { usePeriod } from '../context/PeriodContext';
import PeriodSelector from '../components/PeriodSelector';
import type { Transaction } from '../firebase/db';
import { useFinancialData } from '../context/FinancialDataContext';
import { getCategoryFullPath } from '../utils/categoryTree';

export default function TransactionsPage() {
    const { isInPeriod } = usePeriod();
    const { transactions, categories } = useFinancialData();
    const [searchParams] = useSearchParams();
    const urlQuery = searchParams.get('q') || '';

    const [userSearchTerm, setUserSearchTerm] = useState<string | null>(null);
    const searchTerm = userSearchTerm !== null ? userSearchTerm : urlQuery;
    const [selectedType, setSelectedType] = useState<'all' | 'income' | 'expense' | 'transfer'>('all');
    const [isAddModalOpen, setIsAddModalOpen] = useState(false);
    const [isReceiptModalOpen, setIsReceiptModalOpen] = useState(false);
    const [droppedReceiptFile, setDroppedReceiptFile] = useState<File | null>(null);
    const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);

    // Page-level drag and drop: dropping a receipt image anywhere on Transactions launches scanner immediately
    const { isDragging: isPageDragging, dragProps } = useReceiptDropZone({
        disabled: isAddModalOpen || isReceiptModalOpen,
        onFileDropped: (file) => {
            setDroppedReceiptFile(file);
            setIsReceiptModalOpen(true);
        }
    });


    const filteredTransactions = transactions.filter((tx) => {
        const matchesPeriod = isInPeriod(tx.date);
        const matchesType = selectedType === 'all' || tx.type === selectedType;
        const catObj = tx.categoryId ? categories.find(c => c.id === tx.categoryId) : categories.find(c => c.name.toLowerCase() === tx.category?.toLowerCase());
        const fullCatPath = catObj?.id ? getCategoryFullPath(catObj.id, categories) : '';
        const lowerSearch = searchTerm.toLowerCase();

        const matchesSearch =
            (tx.category?.toLowerCase() || '').includes(lowerSearch) ||
            fullCatPath.toLowerCase().includes(lowerSearch) ||
            (tx.merchant?.toLowerCase() || '').includes(lowerSearch) ||
            (tx.note?.toLowerCase() || '').includes(lowerSearch) ||
            (tx.account?.toLowerCase() || '').includes(lowerSearch);
        return matchesPeriod && matchesType && matchesSearch;
    });

    const handleEdit = (tx: Transaction) => {
        setEditingTransaction(tx);
        setIsAddModalOpen(true);
    };

    return (
        <div className="app-container" {...dragProps}>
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

                    <PeriodSelector />

                    <div style={{ display: 'flex', gap: '1rem', marginBottom: '1.5rem', flexWrap: 'wrap' }}>
                        <div style={{ position: 'relative', flex: 1, minWidth: '220px' }}>
                            <Search size={18} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                            <input
                                type="text"
                                placeholder="Search by merchant, category, account, or note..."
                                value={searchTerm}
                                onChange={(e) => setUserSearchTerm(e.target.value)}
                                style={{ width: '100%', paddingLeft: '2.5rem' }}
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

            <ReceiptDropOverlay isVisible={isPageDragging && !isReceiptModalOpen} />
            <AddTransactionModal
                isOpen={isAddModalOpen}
                onClose={() => { setIsAddModalOpen(false); setEditingTransaction(null); }}
                transactionToEdit={editingTransaction}
            />
            <ReceiptScannerModal
                isOpen={isReceiptModalOpen}
                onClose={() => {
                    setIsReceiptModalOpen(false);
                    setDroppedReceiptFile(null);
                }}
                onTransactionAdded={() => {
                    setIsReceiptModalOpen(false);
                    setDroppedReceiptFile(null);
                }}
                initialFile={droppedReceiptFile}
            />
        </div>
    );
}
