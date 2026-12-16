/**
 * @purpose Financial Dashboard and Modern Sheet Ledger Page.
 *          Integrates real-time frozen KPI summary ribbons, unified formula bar filtering,
 *          period-scoped transactions ledger, balance charts, and receipt drop overlays.
 *
 * @primitive DashboardPage (Domain: EXP)
 *
 * @sideEffects Intercepts drag-and-drop receipt files; triggers modal dialogs and transaction mutations.
 */

import { useState, useMemo, useRef, useEffect } from 'react';

import { useSearchParams, useNavigate } from 'react-router-dom';
import { Plus, Sparkles, LineChart, Layers, ChevronDown, CreditCard, PiggyBank, RotateCcw, CheckCircle2, X } from 'lucide-react';

import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';
import { usePeriod } from '../context/PeriodContext';
import { useReceiptDropZone } from '../hooks/useReceiptDropZone';

import { deleteTransaction, type Transaction } from '../firebase/db';

import { resolveLeafAccountName, resolveCategoryName } from '../utils/quickAddParser';
import { summarizeOperatingCashFlow } from '../utils/categoryAggregation';
import {
    getCategoryFullPath,
    matchCategorySearchBranches,
    matchesCategoryBranchFilter,
    matchesTransactionSearchQuery
} from '../utils/categoryTree';
import { sanitizeDuplicateTransactionDraft } from '../utils/validators';
import { getActiveSubscriptionPools, type BillPaidFeedback } from '../utils/escrowAccounting';

import AddTransactionModal from '../components/AddTransactionModal';
import BalanceChart from '../components/BalanceChart';
import {
    EscrowDepositModal,
    PayPoolBillModal,
    EscrowRefundModal,
    type EscrowDepositModalHandle,
    type PayPoolBillModalHandle,
    type EscrowRefundModalHandle
} from '../components/debts/EscrowModals';
import { FormulaBar, type FormulaMode } from '../components/FormulaBar';
import { PeriodSelector } from '../components/PeriodSelector';
import { ReceiptDropOverlay } from '../components/ReceiptDropOverlay';
import ReceiptScannerModal from '../components/ReceiptScannerModal';
import { SheetLedger } from '../components/SheetLedger';
import { SheetSummaryRibbon } from '../components/SheetSummaryRibbon';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';

/**
 * @purpose Primary Financial Dashboard view component implementing the Modern Sheet Ledger interface.
 * 
 * Re-architected around the "Modern Sheet Ledger" philosophy:
 * 1. Single Coordinate Plane: Replaces disjointed floating cards with an integrated
 *    frozen KPI ribbon and full-width compact financial grid.
 * 2. Unified Formula Bar (fx): Eliminates mode ambiguity with explicit toggling between
 *    local sheet filtering and AI Copilot agentic operations.
 * 3. Atmospheric Linear Gradients: Replaces harsh solid-color boxes with gentle 90°
 *    gradient washes on row state.
 */
export default function Dashboard() {
    const { user } = useAuth();
    const navigate = useNavigate();
    const { isInPeriod, periodLabel } = usePeriod();
    const { accounts, categories, transactions, subscriptionPools } = useFinancialData();

    // Modals & Drawers
    const [isAddModalOpen, setIsAddModalOpen] = useState(false);
    const [isReceiptModalOpen, setIsReceiptModalOpen] = useState(false);
    const [droppedReceiptFile, setDroppedReceiptFile] = useState<File | null>(null);
    const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);
    const [initialDraft, setInitialDraft] = useState<Partial<Transaction> | null>(null);
    const [isPoolMenuOpen, setIsPoolMenuOpen] = useState(false);
    const [billPaidNotice, setBillPaidNotice] = useState<BillPaidFeedback | null>(null);

    const poolMenuRef = useRef<HTMLDivElement>(null);
    const escrowDepositModalRef = useRef<EscrowDepositModalHandle>(null);
    const payPoolBillModalRef = useRef<PayPoolBillModalHandle>(null);
    const escrowRefundModalRef = useRef<EscrowRefundModalHandle>(null);

    const activeSubscriptionPools = useMemo(
        () => getActiveSubscriptionPools(subscriptionPools),
        [subscriptionPools]
    );
    const showHomePoolActions =
        import.meta.env.VITE_ENABLE_HOME_POOL_ACTIONS !== 'false' &&
        activeSubscriptionPools.length > 0;

    useEffect(() => {
        if (!isPoolMenuOpen) return;
        const handleOutsideClick = (event: MouseEvent) => {
            if (poolMenuRef.current && !poolMenuRef.current.contains(event.target as Node)) {
                setIsPoolMenuOpen(false);
            }
        };
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setIsPoolMenuOpen(false);
            }
        };
        document.addEventListener('mousedown', handleOutsideClick);
        document.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('mousedown', handleOutsideClick);
            document.removeEventListener('keydown', handleKeyDown);
        };
    }, [isPoolMenuOpen]);

    // URL Search Params (source of truth for ledger filter)
    const [searchParams, setSearchParams] = useSearchParams();
    const filterQuery = searchParams.get('q') ?? '';
    const selectedCategoryBranchId = searchParams.get('catBranch') ?? '';

    // Formula Bar & Filter State
    const [formulaMode, setFormulaMode] = useState<FormulaMode>('filter');
    const [selectedType, setSelectedType] = useState<'all' | 'expense' | 'income' | 'transfer'>('all');
    const [showTrendChart, setShowTrendChart] = useState(false);

    // Page-level drag and drop: dropping a receipt image anywhere launches scanner
    const { isDragging: isPageDragging, dragProps } = useReceiptDropZone({
        disabled: isAddModalOpen || isReceiptModalOpen,
        onFileDropped: (file) => {
            setDroppedReceiptFile(file);
            setIsReceiptModalOpen(true);
        }
    });

    // Period-filtered transactions
    const periodTransactions = useMemo(() => {
        return transactions.filter(tx => isInPeriod(tx.date));
    }, [transactions, isInPeriod]);

    // Breakdown count by transaction type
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

    const selectedCategoryBranch = useMemo(() => {
        if (!selectedCategoryBranchId) return null;
        const matched = categories.find(c => c.id === selectedCategoryBranchId);
        if (!matched) return null;
        const fullPath = getCategoryFullPath(matched.id, categories) || matched.name;
        return {
            id: matched.id || selectedCategoryBranchId,
            fullPath,
            color: matched.color
        };
    }, [selectedCategoryBranchId, categories]);

    // Matching category branch suggestions for FormulaBar listbox
    const categoryBranchSuggestions = useMemo(() => {
        if (formulaMode !== 'filter' || !filterQuery.trim()) return [];
        return matchCategorySearchBranches(filterQuery, categories).map(item => ({
            id: item.id,
            name: item.name,
            fullPath: item.fullPath,
            color: item.category.color,
            type: item.category.type,
            depth: item.depth,
            txCount: periodTransactions.filter(tx => matchesCategoryBranchFilter(tx, item.id, categories)).length
        }));
    }, [formulaMode, filterQuery, categories, periodTransactions]);

    // Live search, category branch, and type filter applied on top of period transactions
    const filteredTransactions = useMemo(() => {
        const activeBranchId = selectedCategoryBranch ? selectedCategoryBranch.id : '';
        const trimmedQuery = filterQuery.trim();

        return periodTransactions.filter(tx => {
            const matchesType = selectedType === 'all' || tx.type === selectedType;
            if (!matchesType) return false;

            if (activeBranchId && !matchesCategoryBranchFilter(tx, activeBranchId, categories)) {
                return false;
            }

            if (!trimmedQuery) return true;
            return matchesTransactionSearchQuery(tx, filterQuery, categories);
        });
    }, [periodTransactions, selectedType, selectedCategoryBranch, filterQuery, categories]);

    // Period KPI metrics (consolidated GAAP cash-flow classifier)
    const { periodIncome, periodExpenses, periodNetSavings } = useMemo(() => {
        const summary = summarizeOperatingCashFlow(periodTransactions);
        return {
            periodIncome: summary.operatingIncome,
            periodExpenses: summary.operatingExpense,
            periodNetSavings: summary.netSavings
        };
    }, [periodTransactions]);

    // Credit Card Liabilities total (GAAP Liability)
    const creditCardDebt = useMemo(() => {
        return accounts
            .filter(a => a.type === 'credit')
            .reduce((sum, a) => sum + Math.abs(a.balance || 0), 0);
    }, [accounts]);

    /**
     * @purpose Opens AddTransactionModal in clean Create Mode by clearing any edit or duplicate draft state.
     * @invariant Guarantees AddTransactionModal resolves the preferred leaf account via resolvePreferredLeafAccount().
     */
    const handleOpenCreate = () => {
        setEditingTransaction(null);
        setInitialDraft(null);
        setIsAddModalOpen(true);
    };

    const handleEditTransaction = (tx: Transaction) => {
        setInitialDraft(null);
        setEditingTransaction(tx);
        setIsAddModalOpen(true);
    };

    const handleDuplicateTransaction = (tx: Transaction) => {
        setEditingTransaction(null);
        setInitialDraft(sanitizeDuplicateTransactionDraft(tx));
        setIsAddModalOpen(true);
    };

    const handleDeleteTransaction = async (txId: string) => {
        if (!user) return;
        await deleteTransaction(user.uid, txId);
    };

    const handleCloseModal = () => {
        setIsAddModalOpen(false);
        setEditingTransaction(null);
        setInitialDraft(null);
    };

    const handleCopilotSubmit = (prompt: string) => {
        // Dispatches global event to open AI Copilot with the query
        window.dispatchEvent(new CustomEvent('open-ai-copilot', { detail: { prompt } }));
    };

    const handleDirectActionCreate = (parsed: { merchant: string; amount: number; accountName?: string; categoryName?: string }) => {
        // Pre-populates the create modal from the formula bar quick command
        setEditingTransaction(null);
        setInitialDraft({
            userId: user?.uid || '',
            type: 'expense',
            amount: parsed.amount,
            merchant: parsed.merchant,
            account: resolveLeafAccountName(parsed.accountName, accounts),
            category: resolveCategoryName(parsed.categoryName, categories),
            date: new Date()
        });
        setIsAddModalOpen(true);
    };

    const handleFilterChange = (value: string) => {
        setSearchParams(prev => {
            const next = new URLSearchParams(prev);
            if (value.trim()) {
                next.set('q', value);
            } else {
                next.delete('q');
            }
            return next;
        }, { replace: true });
    };

    /**
     * @purpose Activates or clears the URL-synced category branch filter (`catBranch`), clearing `q` on selection.
     */
    const handleSelectCategoryBranch = (branchId: string | null) => {
        setSearchParams(prev => {
            const next = new URLSearchParams(prev);
            if (branchId && branchId.trim()) {
                next.set('catBranch', branchId.trim());
                next.delete('q');
            } else {
                next.delete('catBranch');
            }
            return next;
        }, { replace: true });
    };

    /**
     * @purpose Clears both free-text query (`q`) and active category branch (`catBranch`) URL parameters.
     */
    const handleClearFilter = () => {
        setSearchParams(prev => {
            const next = new URLSearchParams(prev);
            next.delete('q');
            next.delete('catBranch');
            return next;
        }, { replace: true });
    };

    return (
        <div className="app-container" {...dragProps}>
            <Sidebar />
            <div className="main-wrapper">
                <Topbar />
                <main className="dashboard-content dashboard-content--home">
                    {/* Header with Title and Primary Actions */}
                    <div className="page-header header-with-action">
                        <div>
                            <h1>Home</h1>
                            <p className="text-muted">Continuous double-entry financial ledger and operating cash flow metrics.</p>
                        </div>
                        <div className="page-header-actions">
                            <button
                                className="btn-secondary flex-center"
                                onClick={() => setShowTrendChart(!showTrendChart)}
                                title="Toggle visual balance trend chart"
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.4rem',
                                    padding: '0.45rem 0.85rem',
                                    fontSize: '0.82rem',
                                    background: showTrendChart ? 'rgba(88, 166, 255, 0.15)' : 'transparent',
                                    borderColor: showTrendChart ? '#58a6ff' : 'var(--border-default)',
                                    color: showTrendChart ? '#58a6ff' : 'var(--fg-muted)'
                                }}
                            >
                                <LineChart size={15} />
                                <span>{showTrendChart ? 'Hide Trend' : 'View Trend'}</span>
                            </button>

                            <button
                                className="btn-secondary flex-center"
                                onClick={() => setIsReceiptModalOpen(true)}
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.4rem',
                                    padding: '0.45rem 0.85rem',
                                    fontSize: '0.82rem',
                                    borderColor: 'rgba(88, 166, 255, 0.3)',
                                    color: 'var(--accent-fg, #58a6ff)',
                                    background: 'rgba(88, 166, 255, 0.08)'
                                }}
                            >
                                <Sparkles size={15} />
                                <span>Scan Receipt (AI)</span>
                            </button>

                            {showHomePoolActions && (
                                <div className="home-pool-menu-wrap" ref={poolMenuRef}>
                                    <button
                                        type="button"
                                        className="btn-secondary flex-center home-pool-action-btn"
                                        data-testid="home-pool-action-btn"
                                        aria-haspopup="menu"
                                        aria-expanded={isPoolMenuOpen}
                                        onClick={() => setIsPoolMenuOpen(prev => !prev)}
                                    >
                                        <Layers size={15} />
                                        <span>Subscription Pool</span>
                                        <ChevronDown size={14} />
                                    </button>
                                    {isPoolMenuOpen && (
                                        <div className="home-pool-menu" role="menu" aria-label="Subscription Pool Actions">
                                            <button
                                                type="button"
                                                role="menuitem"
                                                className="home-pool-menu-item"
                                                onClick={() => {
                                                    setIsPoolMenuOpen(false);
                                                    payPoolBillModalRef.current?.open();
                                                }}
                                            >
                                                <CreditCard size={15} />
                                                <span>Pay Master Bill</span>
                                            </button>
                                            <button
                                                type="button"
                                                role="menuitem"
                                                className="home-pool-menu-item"
                                                onClick={() => {
                                                    setIsPoolMenuOpen(false);
                                                    escrowDepositModalRef.current?.open();
                                                }}
                                            >
                                                <PiggyBank size={15} />
                                                <span>Record Deposit</span>
                                            </button>
                                            <button
                                                type="button"
                                                role="menuitem"
                                                className="home-pool-menu-item"
                                                onClick={() => {
                                                    setIsPoolMenuOpen(false);
                                                    escrowRefundModalRef.current?.open();
                                                }}
                                            >
                                                <RotateCcw size={15} />
                                                <span>Refund Member</span>
                                            </button>
                                        </div>
                                    )}
                                </div>
                            )}

                            <button
                                className="btn-primary flex-center"
                                onClick={handleOpenCreate}
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.4rem',
                                    padding: '0.45rem 0.95rem',
                                    fontSize: '0.82rem',
                                    fontWeight: 600
                                }}
                            >
                                <Plus size={16} />
                                <span>Add Transaction</span>
                            </button>
                        </div>
                    </div>

                    {billPaidNotice && (
                        <div className="bill-paid-notice" role="status">
                            <div className="bill-paid-notice-content">
                                <CheckCircle2 size={18} className="bill-paid-notice-icon" />
                                <span>{billPaidNotice.message}</span>
                            </div>
                            <div className="bill-paid-notice-actions">
                                {billPaidNotice.shortfallCount > 0 && (
                                    <button
                                        type="button"
                                        className="btn-secondary btn-sm"
                                        onClick={() => {
                                            setBillPaidNotice(null);
                                            navigate('/debts?tab=records');
                                        }}
                                    >
                                        View Debt Records
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="btn-icon"
                                    aria-label="Dismiss notification"
                                    onClick={() => setBillPaidNotice(null)}
                                >
                                    <X size={16} />
                                </button>
                            </div>
                        </div>
                    )}

                    {/* Unified Formula / Command Bar (fx) */}
                    <FormulaBar
                        mode={formulaMode}
                        onModeChange={setFormulaMode}
                        filterQuery={filterQuery}
                        onFilterChange={handleFilterChange}
                        categorySuggestions={categoryBranchSuggestions}
                        selectedCategoryBranch={selectedCategoryBranch}
                        onSelectCategoryBranch={handleSelectCategoryBranch}
                        onClearFilter={handleClearFilter}
                        onCopilotSubmit={handleCopilotSubmit}
                        onDirectTransactionCreate={handleDirectActionCreate}
                        onReceiptCapture={(file) => {
                            setDroppedReceiptFile(file);
                            setIsReceiptModalOpen(true);
                        }}
                        filteredCount={filteredTransactions.length}
                        totalCount={periodTransactions.length}
                    />

                    {/* Spreadsheet Workbook Tabs (Period Selector) */}
                    <PeriodSelector />

                    {/* Optional Collapsible Trend View */}
                    {showTrendChart && (
                        <div style={{ marginBottom: '1rem', animation: 'fadeIn 0.2s ease-out' }}>
                            <BalanceChart transactions={transactions} />
                        </div>
                    )}

                    {/* Integrated Sheet KPI Ribbon (Frozen Summary Band) */}
                    <SheetSummaryRibbon
                        periodLabel={periodLabel}
                        income={periodIncome}
                        expenses={periodExpenses}
                        netSavings={periodNetSavings}
                        creditCardDebt={creditCardDebt}
                        transactionCount={periodTransactions.length}
                    />

                    {/* Sheet Type Filter Sub-toolbar */}
                    <div className="sheet-type-toolbar" style={{ marginTop: '0.75rem', marginBottom: '0.75rem' }}>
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

                    {/* The Full-Width Modern Sheet Ledger Grid (Hero Component) */}
                    <SheetLedger
                        transactions={filteredTransactions}
                        onEditTransaction={handleEditTransaction}
                        onDuplicateTransaction={handleDuplicateTransaction}
                        onDeleteTransaction={handleDeleteTransaction}
                        periodLabel={periodLabel}
                        filterQuery={filterQuery}
                        activeBranchLabel={selectedCategoryBranch?.fullPath}
                        onClearFilter={handleClearFilter}
                    />
                </main>
            </div>

            {/* Mobile Home Quick-Add FAB (<= 768px; unmounted when Dashboard overlays are active) */}
            {!isAddModalOpen && !isReceiptModalOpen && !isPageDragging && (
                <button
                    type="button"
                    className="mobile-quick-add-fab"
                    onClick={handleOpenCreate}
                    aria-label="Add transaction"
                    title="Add transaction"
                    data-testid="mobile-quick-add-fab"
                >
                    <Plus size={24} strokeWidth={2.5} aria-hidden="true" />
                </button>
            )}

            {/* Modals & Drawers */}
            <ReceiptDropOverlay isVisible={isPageDragging && !isReceiptModalOpen} />
            <AddTransactionModal
                isOpen={isAddModalOpen}
                onClose={handleCloseModal}
                transactionToEdit={editingTransaction}
                initialDraft={initialDraft}
                onSelectTransactionToEdit={handleEditTransaction}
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
            <EscrowDepositModal ref={escrowDepositModalRef} />
            <PayPoolBillModal ref={payPoolBillModalRef} onBillPaid={setBillPaidNotice} />
            <EscrowRefundModal ref={escrowRefundModalRef} />
        </div>
    );
}
