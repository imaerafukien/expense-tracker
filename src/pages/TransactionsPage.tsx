import { useState, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import SheetLedger from '../components/SheetLedger';
import FormulaBar, { type FormulaMode } from '../components/FormulaBar';
import { PeriodSelector } from '../components/PeriodSelector';
import AddTransactionModal from '../components/AddTransactionModal';
import ReceiptScannerModal from '../components/ReceiptScannerModal';
import { ReceiptDropOverlay } from '../components/ReceiptDropOverlay';
import AiChatDrawer from '../components/AiChatDrawer';
import { useReceiptDropZone } from '../hooks/useReceiptDropZone';
import { Plus, Sparkles } from 'lucide-react';
import { usePeriod } from '../context/PeriodContext';
import { useAuth } from '../context/AuthContext';
import { deleteTransaction, type Transaction } from '../firebase/db';
import { useFinancialData } from '../context/FinancialDataContext';
import { getCategoryFullPath } from '../utils/categoryTree';

/**
 * TransactionsPage Component
 * 
 * Re-architected to follow the Modern Sheet Ledger design philosophy:
 * - Unified FormulaBar (Filter / Copilot modes)
 * - Workbook Cycle Tabs (PeriodSelector)
 * - Micro Type-Filter Segmented Controls (All, Expenses, Income, Transfers)
 * - Continuous High-Density SheetLedger (36px rows, monospaced tabular numerals, Primer color badges)
 * - Frictionless drag-and-drop receipt scanning
 */
export default function TransactionsPage() {
    const { user } = useAuth();
    const { isInPeriod, periodLabel } = usePeriod();
    const { transactions, categories, accounts } = useFinancialData();
    const [searchParams, setSearchParams] = useSearchParams();

    // Formula bar mode and search query
    const [formulaMode, setFormulaMode] = useState<FormulaMode>('filter');
    const urlQuery = searchParams.get('q') || '';
    const [localSearchTerm, setLocalSearchTerm] = useState<string | null>(null);
    const searchTerm = localSearchTerm !== null ? localSearchTerm : urlQuery;

    const handleSearchChange = (q: string) => {
        setLocalSearchTerm(q);
        if (q) {
            setSearchParams({ q }, { replace: true });
        } else {
            setSearchParams({}, { replace: true });
        }
    };

    const [selectedType, setSelectedType] = useState<'all' | 'expense' | 'income' | 'transfer'>('all');
    const [isAddModalOpen, setIsAddModalOpen] = useState(false);
    const [isReceiptModalOpen, setIsReceiptModalOpen] = useState(false);
    const [isCopilotOpen, setIsCopilotOpen] = useState(false);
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

    // 1. Transactions matching the current active accounting period
    const periodTransactions = useMemo(() => {
        return transactions.filter(tx => isInPeriod(tx.date));
    }, [transactions, isInPeriod]);

    // 2. Count breakdown by transaction type within this period
    const counts = useMemo(() => {
        let expense = 0;
        let income = 0;
        let transfer = 0;
        for (const tx of periodTransactions) {
            if (tx.type === 'expense') expense++;
            else if (tx.type === 'income') income++;
            else if (tx.type === 'transfer') transfer++;
        }
        return {
            all: periodTransactions.length,
            expense,
            income,
            transfer
        };
    }, [periodTransactions]);

    // 3. Transactions matching both type filter and formula search filter
    const filteredTransactions = useMemo(() => {
        return periodTransactions.filter((tx) => {
            const matchesType = selectedType === 'all' || tx.type === selectedType;
            if (!matchesType) return false;

            if (!searchTerm || !searchTerm.trim()) return true;

            const catObj = tx.categoryId
                ? categories.find(c => c.id === tx.categoryId)
                : categories.find(c => c.name.toLowerCase() === tx.category?.toLowerCase());
            const fullCatPath = catObj?.id ? getCategoryFullPath(catObj.id, categories) : '';
            const lowerSearch = searchTerm.toLowerCase();

            return (
                (tx.category?.toLowerCase() || '').includes(lowerSearch) ||
                fullCatPath.toLowerCase().includes(lowerSearch) ||
                (tx.merchant?.toLowerCase() || '').includes(lowerSearch) ||
                (tx.note?.toLowerCase() || '').includes(lowerSearch) ||
                (tx.account?.toLowerCase() || '').includes(lowerSearch) ||
                (tx.amount?.toString() || '').includes(lowerSearch)
            );
        });
    }, [periodTransactions, selectedType, searchTerm, categories]);

    const handleEdit = (tx: Transaction) => {
        setEditingTransaction(tx);
        setIsAddModalOpen(true);
    };

    const handleDelete = async (txId: string) => {
        if (!user) return;
        try {
            await deleteTransaction(user.uid, txId);
        } catch (error) {
            console.error('Error deleting transaction:', error);
            alert('Failed to delete transaction.');
        }
    };

    // Quick add via FormulaBar Copilot command
    const handleDirectTransactionCreate = (preview: { merchant: string; amount: number; accountName?: string }) => {
        const matchingAccount = preview.accountName
            ? accounts.find(a => a.name.toLowerCase().includes(preview.accountName!.toLowerCase()))
            : undefined;

        setEditingTransaction({
            id: '',
            userId: user?.uid || '',
            merchant: preview.merchant,
            amount: preview.amount,
            account: matchingAccount ? matchingAccount.name : (accounts[0]?.name || ''),
            accountId: matchingAccount ? matchingAccount.id : (accounts[0]?.id || ''),
            type: 'expense',
            category: '',
            date: new Date().toISOString(),
            note: `Added via Formula Bar`,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        } as unknown as Transaction);
        setIsAddModalOpen(true);
    };

    return (
        <div className="app-container" {...dragProps}>
            <Sidebar />
            <div className="main-wrapper">
                <Topbar />
                <main className="dashboard-content">
                    {/* Header with Title and Quick Action Controls */}
                    <div className="page-header header-with-action">
                        <div>
                            <h1>All Transactions</h1>
                            <p className="text-muted">Continuous double-entry financial register and itemized journal records.</p>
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
                            <button
                                className="btn-primary flex-center"
                                onClick={() => { setEditingTransaction(null); setIsAddModalOpen(true); }}
                            >
                                <Plus size={18} className="mr-2" /> Add Transaction
                            </button>
                        </div>
                    </div>

                    {/* Unified Formula Bar (Filter & Natural Language Copilot) */}
                    <FormulaBar
                        mode={formulaMode}
                        onModeChange={setFormulaMode}
                        filterQuery={searchTerm}
                        onFilterChange={handleSearchChange}
                        filteredCount={filteredTransactions.length}
                        totalCount={periodTransactions.length}
                        onCopilotSubmit={(_prompt) => setIsCopilotOpen(true)}
                        onDirectTransactionCreate={handleDirectTransactionCreate}
                    />

                    {/* Workbook Cycle Tabs */}
                    <PeriodSelector />

                    {/* Sheet Type Filter Sub-toolbar */}
                    <div className="sheet-type-toolbar">
                        <div className="sheet-type-tabs" role="tablist" aria-label="Transaction Type Filter">
                            <button
                                type="button"
                                role="tab"
                                aria-selected={selectedType === 'all'}
                                className={`sheet-type-tab ${selectedType === 'all' ? 'active' : ''}`}
                                onClick={() => setSelectedType('all')}
                            >
                                All <span className="tab-count">{counts.all}</span>
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={selectedType === 'expense'}
                                className={`sheet-type-tab ${selectedType === 'expense' ? 'active' : ''}`}
                                onClick={() => setSelectedType('expense')}
                            >
                                Expenses <span className="tab-count">{counts.expense}</span>
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={selectedType === 'income'}
                                className={`sheet-type-tab ${selectedType === 'income' ? 'active' : ''}`}
                                onClick={() => setSelectedType('income')}
                            >
                                Income <span className="tab-count">{counts.income}</span>
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={selectedType === 'transfer'}
                                className={`sheet-type-tab ${selectedType === 'transfer' ? 'active' : ''}`}
                                onClick={() => setSelectedType('transfer')}
                            >
                                Transfers <span className="tab-count">{counts.transfer}</span>
                            </button>
                        </div>
                    </div>

                    {/* Sheet Ledger Grid */}
                    <SheetLedger
                        transactions={filteredTransactions}
                        onEditTransaction={handleEdit}
                        onDeleteTransaction={handleDelete}
                        periodLabel={periodLabel}
                        filterQuery={searchTerm}
                        onClearFilter={() => handleSearchChange('')}
                    />
                </main>
            </div>

            {/* AI Co-Pilot Slide-over Drawer */}
            <AiChatDrawer
                isOpen={isCopilotOpen}
                onClose={() => setIsCopilotOpen(false)}
            />

            {/* Modals & Dropzone Overlays */}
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
