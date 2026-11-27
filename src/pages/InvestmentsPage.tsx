/**
 * @purpose Investment Portfolio Sub-Ledger and Asset Holdings Management Page.
 *          Provides real-time portfolio tracking, multi-broker allocations, capital contribution/withdrawal logs,
 *          and XIRR/ROI financial analytics.
 *
 * @primitive InvestmentsPage (Domain: EXP)
 *
 * @sideEffects Mutates investments, investment categories, investment logs, and account balances in Firestore.
 */

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
    TrendingUp,
    TrendingDown,
    Plus,
    Tag,
    Edit2,
    Trash2,
    X,
    Check,
    Wallet,
    Landmark,
    Building,
    Percent,
    Layers,
    AlertCircle
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';
import {
    addInvestmentHolding,
    updateInvestmentHolding,
    deleteInvestmentHolding,
    subscribeToInvestmentCategories,
    addInvestmentCategory,
    deleteInvestmentCategory,
    updateInvestmentCategoryWithCascade,
    subscribeToInvestmentLogs,
    recordInvestmentLog,
    addCategory
} from '../firebase/db';
import type { BrokerAllocation, InvestmentCategory, InvestmentHolding, InvestmentLog } from '../types/accounting';
import {
    calculateHoldingMetrics,
    calculatePortfolioMetrics,
    autoDistributeBrokerShares
} from '../utils/roiCalculator';
import {
    DEFAULT_INVESTMENT_FEE_CATEGORY,
    RESERVED_NON_OPERATING_CATEGORIES,
    formatInvestmentLogNetPreview,
    formatQuantity8,
    resolveInvestmentFeeCategory,
    validateInvestmentLogInput
} from '../utils/investmentLedger';
import { formatCurrency, formatLocalDateToInput } from '../utils/formatters';
import { buildAccountSelectOptions } from '../utils/accountHierarchy';
import { resolvePreferredLeafAccount, writeCachedDefaultAccountId } from '../utils/defaultAccountPreference';
import { buildCategoryTree, flattenCategoryTree } from '../utils/categoryTree';
import { isTransactableLeafAccount } from '../utils/validators';
import { PRIMER_CATEGORY_SWATCHES } from '../utils/categoryColors';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import { Combobox, type ComboboxOption } from '../components/Combobox';
import './InvestmentsPage.css';

const DEFAULT_INSTITUTIONS = [
    'Pag-IBIG Fund',
    'COL Financial',
    'One Metro Sec',
    'Investa',
    'Coins.ph',
    'Binance',
    'Maya',
    'GCash / GInvest',
    'BPI Trade',
    'FirstMetroSec',
    'DragonFi',
    'GoTrade',
    'Interactive Brokers'
];

const COLOR_PRESETS = PRIMER_CATEGORY_SWATCHES.map(s => s.value);

/**
 * @purpose Main InvestmentsPage component rendering investment portfolio metrics, holdings tables, and capital log modals.
 */
export default function InvestmentsPage() {
    const { user } = useAuth();

    // Data State
    const {
        accounts,
        categories: ledgerCategories,
        investments: holdings,
        refreshCategories
    } = useFinancialData();
    const [categories, setCategories] = useState<InvestmentCategory[]>([]);
    const [logs, setLogs] = useState<InvestmentLog[]>([]);
    const [selectedCategory, setSelectedCategory] = useState<string>('all');
    const [isLoading, setIsLoading] = useState<boolean>(true);
    const [pageError, setPageError] = useState<string | null>(null);

    // Modals State
    const [isHoldingModalOpen, setIsHoldingModalOpen] = useState(false);
    const [editingHolding, setEditingHolding] = useState<InvestmentHolding | null>(null);

    const [isLogModalOpen, setIsLogModalOpen] = useState(false);
    const [activeHoldingForLog, setActiveHoldingForLog] = useState<InvestmentHolding | null>(null);

    const [isValuationModalOpen, setIsValuationModalOpen] = useState(false);
    const [activeHoldingForVal, setActiveHoldingForVal] = useState<InvestmentHolding | null>(null);

    const [isCatModalOpen, setIsCatModalOpen] = useState(false);
    const [returnToHoldingModal, setReturnToHoldingModal] = useState(false);

    // Form States - Holding
    const [holdingName, setHoldingName] = useState('');
    const [holdingCategoryId, setHoldingCategoryId] = useState('');
    const [holdingInstitution, setHoldingInstitution] = useState('');
    const [holdingSymbol, setHoldingSymbol] = useState('');
    const [holdingQuantity, setHoldingQuantity] = useState('');
    const [holdingInvested, setHoldingInvested] = useState('');
    const [holdingCurrentVal, setHoldingCurrentVal] = useState('');
    const [holdingNotes, setHoldingNotes] = useState('');
    const [allocations, setAllocations] = useState<BrokerAllocation[]>([]);
    const [showMultiBroker, setShowMultiBroker] = useState(false);

    // Form States - Event Log
    const [logType, setLogType] = useState<'contribution' | 'withdrawal' | 'dividend'>('contribution');
    const [logAmount, setLogAmount] = useState('');
    const [logFee, setLogFee] = useState('0');
    const [logFeeCategory, setLogFeeCategory] = useState(DEFAULT_INVESTMENT_FEE_CATEGORY);
    const [logFeeCategoryId, setLogFeeCategoryId] = useState('');
    const [logDate, setLogDate] = useState(formatLocalDateToInput());
    const [logAccountId, setLogAccountId] = useState('');
    const [logNote, setLogNote] = useState('');
    const [logError, setLogError] = useState<string | null>(null);
    const [isSavingLog, setIsSavingLog] = useState(false);

    // Form States - Valuation
    const [newValuationAmount, setNewValuationAmount] = useState('');

    // Form States - Category Management
    const [newCatName, setNewCatName] = useState('');
    const [newCatColor, setNewCatColor] = useState(COLOR_PRESETS[0]);
    const [editingCatId, setEditingCatId] = useState<string | null>(null);
    const [editingCatName, setEditingCatName] = useState('');
    const [editingCatColor, setEditingCatColor] = useState(COLOR_PRESETS[0]);

    // Institution Combobox Options
    const institutionOptions: ComboboxOption[] = useMemo(() => {
        const seen = new Set<string>();
        const options: ComboboxOption[] = [];

        for (const name of DEFAULT_INSTITUTIONS) {
            const lower = name.toLowerCase().trim();
            if (lower && !seen.has(lower)) {
                seen.add(lower);
                options.push({ id: name, label: name });
            }
        }

        for (const h of holdings) {
            if (h.institution) {
                const trimmed = h.institution.trim();
                const lower = trimmed.toLowerCase();
                if (lower && !seen.has(lower)) {
                    seen.add(lower);
                    options.push({ id: trimmed, label: trimmed });
                }
            }
        }

        return options;
    }, [holdings]);

    const handleCloseCatModal = useCallback(() => {
        setIsCatModalOpen(false);
        if (returnToHoldingModal) {
            setIsHoldingModalOpen(true);
            setReturnToHoldingModal(false);
        }
    }, [returnToHoldingModal]);

    // Live real-time subscriptions for investment categories & logs (holdings live from FinancialDataContext)
    useEffect(() => {
        if (!user) {
            setCategories([]);
            setLogs([]);
            setIsLoading(false);
            return;
        }

        let catsLoaded = false;
        let logsLoaded = false;
        setIsLoading(true);

        const checkLoaded = () => {
            if (catsLoaded && logsLoaded) {
                setIsLoading(false);
            }
        };

        const unsubCats = subscribeToInvestmentCategories(
            user.uid,
            (cList) => {
                setCategories(cList);
                catsLoaded = true;
                checkLoaded();
            },
            (err) => {
                console.error('Error subscribing to investment categories:', err);
                catsLoaded = true;
                checkLoaded();
            }
        );

        const unsubLogs = subscribeToInvestmentLogs(
            user.uid,
            (lList) => {
                setLogs(lList);
                logsLoaded = true;
                checkLoaded();
            },
            (err) => {
                console.error('Error subscribing to investment logs:', err);
                logsLoaded = true;
                checkLoaded();
            }
        );

        return () => {
            unsubCats();
            unsubLogs();
        };
    }, [user]);

    // Non-credit leaf accounts & Combobox option projections for Log Event Modal
    const nonCreditLeafAccounts = useMemo(
        () => accounts.filter(a => a.type !== 'credit' && isTransactableLeafAccount(a, accounts)),
        [accounts]
    );

    const logAccountOptions = useMemo<ComboboxOption[]>(() => buildAccountSelectOptions(accounts, {
        includeCredit: false,
        showBalances: true,
        showSectionHeaders: false,
        prependOptions: [
            {
                id: '',
                label: '-- No Account Sync --',
                sublabel: 'Historical backfill or untracked account (no bank or fee sync)'
            }
        ]
    }), [accounts]);

    const feeCategoryOptions = useMemo<ComboboxOption[]>(() => {
        const flattened = flattenCategoryTree(
            buildCategoryTree(ledgerCategories, { filterType: 'expense' })
        ).filter(
            item => !RESERVED_NON_OPERATING_CATEGORIES.some(
                reserved => reserved.toLowerCase() === item.name.trim().toLowerCase()
            )
        );

        const options: ComboboxOption[] = flattened.map(item => ({
            id: item.id,
            label: item.name,
            sublabel: item.depth > 0 ? item.fullPath : undefined,
            depth: item.depth,
            color: item.category.color
        }));

        const hasDefaultFeeCategory = options.some(
            opt => opt.label.trim().toLowerCase() === DEFAULT_INVESTMENT_FEE_CATEGORY.toLowerCase()
        );
        if (!hasDefaultFeeCategory) {
            options.unshift({
                id: DEFAULT_INVESTMENT_FEE_CATEGORY,
                label: DEFAULT_INVESTMENT_FEE_CATEGORY,
                sublabel: 'Default investment fee expense category'
            });
        }
        return options;
    }, [ledgerCategories]);

    const selectedLogAccount = useMemo(
        () => nonCreditLeafAccounts.find(a => a.id === logAccountId),
        [nonCreditLeafAccounts, logAccountId]
    );
    const hasLinkedLogAccount = Boolean(logAccountId.trim());
    const parsedLogFee = useMemo(() => {
        const trimmed = logFee.trim();
        if (!trimmed) return 0;
        const num = Number(trimmed);
        return Number.isFinite(num) && num > 0 ? num : 0;
    }, [logFee]);
    const showFeeCategoryPicker = hasLinkedLogAccount && parsedLogFee > 0;

    const logNetPreview = useMemo(
        () => formatInvestmentLogNetPreview({
            type: logType,
            amount: logAmount,
            fee: hasLinkedLogAccount ? logFee : 0,
            accountName: selectedLogAccount?.name,
            feeCategory: logFeeCategory
        }),
        [logType, logAmount, hasLinkedLogAccount, logFee, selectedLogAccount, logFeeCategory]
    );

    // Unified Portfolio Metrics, XIRR, and Dividend Yield
    const portfolioRoi = useMemo(
        () => calculatePortfolioMetrics(holdings, logs),
        [holdings, logs]
    );

    // Filtered Holdings
    const filteredHoldings = useMemo(() => {
        if (selectedCategory === 'all') return holdings;
        return holdings.filter(h => h.categoryId === selectedCategory);
    }, [holdings, selectedCategory]);

    // Handlers - Open Add/Edit Holding
    const handleOpenAddHolding = () => {
        setEditingHolding(null);
        setHoldingName('');
        setHoldingCategoryId(categories[0]?.id || '');
        setHoldingInstitution('');
        setHoldingSymbol('');
        setHoldingQuantity('');
        setHoldingInvested('');
        setHoldingCurrentVal('');
        setHoldingNotes('');
        setAllocations([]);
        setShowMultiBroker(false);
        setIsHoldingModalOpen(true);
    };

    const handleOpenEditHolding = (h: InvestmentHolding) => {
        setEditingHolding(h);
        setHoldingName(h.name);
        setHoldingCategoryId(h.categoryId);
        setHoldingInstitution(h.institution);
        setHoldingSymbol(h.symbol || '');
        setHoldingQuantity(h.quantity !== undefined ? formatQuantity8(h.quantity) : '');
        setHoldingInvested(h.totalInvested.toString());
        setHoldingCurrentVal(h.currentValue.toString());
        setHoldingNotes(h.notes || '');
        const existingAllocs = h.brokerAllocations && h.brokerAllocations.length > 0 ? [...h.brokerAllocations] : [];
        setAllocations(existingAllocs);
        setShowMultiBroker(existingAllocs.length > 0);
        setIsHoldingModalOpen(true);
    };

    // Multi-Broker Handlers
    const handleAutoSplitShares = () => {
        const totalSharesNum = parseFloat(holdingQuantity) || 0;
        let totalInvestedNum = parseFloat(holdingInvested) || 0;
        if (totalInvestedNum <= 0 && allocations.length > 0) {
            totalInvestedNum = allocations.reduce((sum, a) => sum + (a.investedAmount || 0), 0);
            if (totalInvestedNum > 0 && !holdingInvested) {
                setHoldingInvested(totalInvestedNum.toString());
            }
        }
        if (totalSharesNum <= 0 || totalInvestedNum <= 0) return;
        const distributed = autoDistributeBrokerShares(allocations, totalSharesNum, totalInvestedNum);
        setAllocations(distributed);
    };

    const handleAddAllocationRow = () => {
        setAllocations(prev => [
            ...prev,
            { institution: '', investedAmount: 0, notes: '' }
        ]);
    };

    const handleUpdateAllocationRow = (index: number, field: keyof BrokerAllocation, value: string | number | undefined) => {
        setAllocations(prev => {
            const next = [...prev];
            next[index] = { ...next[index], [field]: value };
            return next;
        });
    };

    const handleRemoveAllocationRow = (index: number) => {
        setAllocations(prev => prev.filter((_, i) => i !== index));
    };

    // Save Holding
    const handleSaveHolding = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !holdingName.trim() || !holdingCategoryId) return;

        const cat = categories.find(c => c.id === holdingCategoryId);
        const investedNum = parseFloat(holdingInvested) || 0;
        const currentValNum = holdingCurrentVal ? parseFloat(holdingCurrentVal) : investedNum;
        const qtyNum = holdingQuantity ? parseFloat(holdingQuantity) : undefined;

        const validAllocs = showMultiBroker
            ? allocations.filter(a => a.institution.trim() && a.investedAmount > 0)
            : undefined;

        const payload: Omit<InvestmentHolding, 'id' | 'createdAt' | 'updatedAt'> = {
            userId: user.uid,
            name: holdingName.trim(),
            categoryId: holdingCategoryId,
            categoryName: cat?.name || 'Other Assets',
            institution: showMultiBroker && (!holdingInstitution.trim() || holdingInstitution.trim() === 'Direct')
                ? 'Multi-Broker'
                : (holdingInstitution.trim() || 'Direct'),
            brokerAllocations: validAllocs && validAllocs.length > 0 ? validAllocs : (editingHolding ? (null as unknown as BrokerAllocation[]) : undefined),
            symbol: holdingSymbol.trim().toUpperCase() || (editingHolding ? (null as unknown as string) : undefined),
            quantity: qtyNum ?? (editingHolding ? (null as unknown as number) : undefined),
            totalInvested: investedNum,
            currentValue: currentValNum,
            notes: holdingNotes.trim() || (editingHolding ? (null as unknown as string) : undefined),
        };

        try {
            if (editingHolding && editingHolding.id) {
                await updateInvestmentHolding(user.uid, editingHolding.id, payload);
            } else {
                await addInvestmentHolding(payload);
            }
            setIsHoldingModalOpen(false);
        } catch (err) {
            console.error('Error saving investment holding:', err);
        }
    };

    // Delete Holding
    const handleDeleteHolding = async (h: InvestmentHolding) => {
        if (!user || !h.id) return;
        setPageError(null);
        if (!window.confirm(`Are you sure you want to delete ${h.name}?`)) return;
        try {
            await deleteInvestmentHolding(user.uid, h.id);
        } catch (err) {
            console.error('Error deleting holding:', err);
            const message = err instanceof Error ? err.message : 'Failed to delete investment holding.';
            setPageError(message);
        }
    };

    // Handlers - Log Event (Contribution / Dividend / Withdrawal)
    const handleOpenLogModal = (h: InvestmentHolding) => {
        const preferredAccount = resolvePreferredLeafAccount(nonCreditLeafAccounts, {
            userId: user?.uid
        });
        const resolvedDefaultFeeCat = resolveInvestmentFeeCategory(
            DEFAULT_INVESTMENT_FEE_CATEGORY,
            undefined,
            ledgerCategories
        );
        setActiveHoldingForLog(h);
        setLogType('contribution');
        setLogAmount('');
        setLogFee('0');
        setLogFeeCategory(resolvedDefaultFeeCat.feeCategory);
        setLogFeeCategoryId(resolvedDefaultFeeCat.feeCategoryId || '');
        setLogDate(formatLocalDateToInput());
        setLogAccountId(preferredAccount?.id || '');
        setLogNote('');
        setLogError(null);
        setIsLogModalOpen(true);
    };

    const handleCreateFeeCategory = useCallback(async (newLabel: string): Promise<string | void> => {
        if (!user) throw new Error('You must be signed in to create a category.');
        const trimmed = newLabel.trim();
        if (
            RESERVED_NON_OPERATING_CATEGORIES.some(
                reserved => reserved.toLowerCase() === trimmed.toLowerCase()
            )
        ) {
            throw new Error(`"${trimmed}" is a reserved non-operating category.`);
        }
        const createdId = await addCategory({
            userId: user.uid,
            name: trimmed,
            type: 'expense'
        });
        await refreshCategories();
        setLogFeeCategory(trimmed);
        setLogFeeCategoryId(createdId);
        setLogError(null);
        return createdId;
    }, [user, refreshCategories]);

    const handleSaveLog = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !activeHoldingForLog?.id || isSavingLog) return;

        const validation = validateInvestmentLogInput(
            {
                userId: user.uid,
                holdingId: activeHoldingForLog.id,
                holdingName: activeHoldingForLog.name,
                type: logType,
                amount: logAmount,
                fee: logFee,
                feeCategory: showFeeCategoryPicker ? logFeeCategory : undefined,
                feeCategoryId: showFeeCategoryPicker ? (logFeeCategoryId || undefined) : undefined,
                sourceAccountId: logAccountId || undefined,
                sourceAccountName: selectedLogAccount?.name,
                accountType: selectedLogAccount?.type,
                date: logDate,
                note: logNote
            },
            {
                accounts,
                categories: ledgerCategories
            }
        );

        if (!validation.isValid || !validation.sanitizedData) {
            const firstError = Object.values(validation.errors)[0] || 'Please check the event details and try again.';
            setLogError(firstError);
            return;
        }

        const sanitized = validation.sanitizedData;
        setLogError(null);
        setIsSavingLog(true);

        try {
            await recordInvestmentLog(user.uid, {
                userId: user.uid,
                holdingId: sanitized.holdingId,
                holdingName: sanitized.holdingName,
                type: sanitized.type,
                amount: sanitized.amount,
                fee: sanitized.fee,
                feeCategory: sanitized.feeCategory,
                feeCategoryId: sanitized.feeCategoryId,
                sourceAccountId: sanitized.sourceAccountId,
                sourceAccountName: sanitized.sourceAccountName,
                date: sanitized.date,
                note: sanitized.note
            });
            if (sanitized.sourceAccountId) {
                writeCachedDefaultAccountId(user.uid, sanitized.sourceAccountId);
            }
            setIsLogModalOpen(false);
        } catch (err) {
            console.error('Error recording investment log:', err);
            setLogError(err instanceof Error ? err.message : 'Failed to record investment event.');
        } finally {
            setIsSavingLog(false);
        }
    };

    // Handlers - Update Valuation
    const handleOpenValuationModal = (h: InvestmentHolding) => {
        setActiveHoldingForVal(h);
        setNewValuationAmount(h.currentValue.toString());
        setIsValuationModalOpen(true);
    };

    const handleSaveValuation = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !activeHoldingForVal?.id || !newValuationAmount) return;

        const newAmount = parseFloat(newValuationAmount);
        if (isNaN(newAmount) || newAmount < 0) return;

        try {
            await recordInvestmentLog(user.uid, {
                userId: user.uid,
                holdingId: activeHoldingForVal.id,
                holdingName: activeHoldingForVal.name,
                type: 'valuation_update',
                amount: newAmount,
                date: new Date(),
                note: `Market valuation updated from ${formatCurrency(activeHoldingForVal.currentValue)} to ${formatCurrency(newAmount)}`,
            });
            setIsValuationModalOpen(false);
        } catch (err) {
            console.error('Error updating valuation:', err);
        }
    };

    // Handlers - Manage Categories
    const handleAddCategory = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !newCatName.trim()) return;

        try {
            const newCatId = await addInvestmentCategory({
                userId: user.uid,
                name: newCatName.trim(),
                color: newCatColor,
                icon: 'TrendingUp',
            });
            setNewCatName('');
            setHoldingCategoryId(newCatId);

            if (returnToHoldingModal) {
                setIsCatModalOpen(false);
                setIsHoldingModalOpen(true);
                setReturnToHoldingModal(false);
            }
        } catch (err) {
            console.error('Error adding category:', err);
        }
    };

    const handleSaveCategoryEdit = async (catId: string) => {
        if (!user || !editingCatName.trim()) return;
        try {
            await updateInvestmentCategoryWithCascade(user.uid, catId, {
                name: editingCatName.trim(),
                color: editingCatColor,
            });
            setEditingCatId(null);
        } catch (err) {
            console.error('Error updating category with cascade:', err);
        }
    };

    const handleDeleteCategory = async (catId: string) => {
        if (!user) return;
        if (!window.confirm('Delete this investment category? Existing holdings will retain their category name.')) return;
        try {
            await deleteInvestmentCategory(user.uid, catId);
            if (holdingCategoryId === catId) {
                const remaining = categories.filter(c => c.id !== catId);
                setHoldingCategoryId(remaining[0]?.id || '');
            }
        } catch (err) {
            console.error('Error deleting category:', err);
        }
    };

    return (
        <div className="investments-container">
            <Sidebar />
            <main className="investments-main">
                <Topbar />
                <div className="investments-content">
                    {/* Header */}
                    <div className="investments-header">
                        <div className="investments-title">
                            <h1>Investment Portfolio</h1>
                            <p>Multi-asset sub-ledger, capital contributions, and valuation updates.</p>
                        </div>
                        <div className="investments-actions">
                            <button
                                className="btn-secondary"
                                onClick={() => {
                                    setReturnToHoldingModal(false);
                                    setIsCatModalOpen(true);
                                }}
                                title="Manage custom asset categories"
                            >
                                <Tag size={16} />
                                Manage Categories
                            </button>
                            <button
                                className="btn-primary"
                                onClick={handleOpenAddHolding}
                            >
                                <Plus size={16} />
                                Add Holding
                            </button>
                        </div>
                    </div>

                    {pageError && (
                        <div className="inv-page-error-banner" role="alert">
                            <div className="inv-page-error-content">
                                <AlertCircle size={16} className="inv-page-error-icon" aria-hidden="true" />
                                <span className="inv-page-error-text">{pageError}</span>
                            </div>
                            <button
                                type="button"
                                className="inv-page-error-dismiss"
                                onClick={() => setPageError(null)}
                                aria-label="Dismiss error"
                            >
                                <X size={15} aria-hidden="true" />
                            </button>
                        </div>
                    )}

                    {/* Summary Metrics */}
                    <div className="investments-metrics-grid">
                        <div className="metric-card">
                            <div className="metric-card-header">
                                <span className="metric-label">Total Portfolio Value</span>
                                <div className="metric-icon-wrap">
                                    <Building size={18} />
                                </div>
                            </div>
                            <div className="metric-val">{formatCurrency(portfolioRoi.totalValue)}</div>
                            <div className="metric-sub">
                                <span>{holdings.length} active holding{holdings.length !== 1 ? 's' : ''}</span>
                            </div>
                        </div>

                        <div className="metric-card">
                            <div className="metric-card-header">
                                <span className="metric-label">Capital Invested (Cost Basis)</span>
                                <div className="metric-icon-wrap">
                                    <Wallet size={18} />
                                </div>
                            </div>
                            <div className="metric-val">{formatCurrency(portfolioRoi.totalInvested)}</div>
                            <div className="metric-sub">
                                <span>Cumulative capital deposited</span>
                            </div>
                        </div>

                        <div className="metric-card">
                            <div className="metric-card-header">
                                <span className="metric-label">Total Unrealized Gain / Loss</span>
                                <div className={`metric-icon-wrap ${portfolioRoi.unrealizedPL >= 0 ? 'success' : 'danger'}`}>
                                    {portfolioRoi.unrealizedPL >= 0 ? <TrendingUp size={18} /> : <TrendingDown size={18} />}
                                </div>
                            </div>
                            <div className="metric-val">
                                {portfolioRoi.unrealizedPL >= 0 ? '+' : ''}{formatCurrency(portfolioRoi.unrealizedPL)}
                            </div>
                            <div className={`metric-sub ${portfolioRoi.unrealizedPL >= 0 ? 'positive' : 'negative'}`}>
                                <span>
                                    {portfolioRoi.unrealizedPL >= 0 ? '+' : ''}
                                    {portfolioRoi.unrealizedPLPct.toFixed(2)}% all-time return
                                </span>
                            </div>
                        </div>

                        <div className="metric-card">
                            <div className="metric-card-header">
                                <span className="metric-label">Asset Allocation</span>
                                <div className="metric-icon-wrap warning">
                                    <Landmark size={18} />
                                </div>
                            </div>
                            <div className="metric-val">{categories.length} Categories</div>
                            <div className="metric-sub">
                                <span>Customizable multi-asset taxonomy</span>
                            </div>
                        </div>

                        <div className="metric-card" title="Money-weighted rate of return accounting for timing and amount of capital flows">
                            <div className="metric-card-header">
                                <span className="metric-label">Annualized Return (XIRR)</span>
                                <div className="metric-icon-wrap">
                                    <Percent size={18} />
                                </div>
                            </div>
                            <div className="metric-val">
                                {holdings.length === 0
                                    ? '—'
                                    : portfolioRoi.isXirrUnlocked && portfolioRoi.annualizedXirrPct !== null
                                    ? `${portfolioRoi.annualizedXirrPct >= 0 ? '+' : ''}${portfolioRoi.annualizedXirrPct.toFixed(2)}% p.a.`
                                    : `Unlocks in ${Math.max(1, 30 - portfolioRoi.portfolioAgeDays)}d`}
                            </div>
                            <div className={`metric-sub ${portfolioRoi.isXirrUnlocked && portfolioRoi.annualizedXirrPct !== null && portfolioRoi.annualizedXirrPct >= 0 ? 'positive' : ''}`}>
                                <span title={!portfolioRoi.isXirrUnlocked ? "Annualized XIRR requires at least 30 days of investment history for compounding accuracy" : undefined}>
                                    {holdings.length === 0
                                        ? 'Add holdings to begin tracking'
                                        : portfolioRoi.isXirrUnlocked && portfolioRoi.annualizedXirrPct !== null
                                        ? 'Money-weighted annual compound return'
                                        : 'Requires ≥30 days cash flow history'}
                                </span>
                            </div>
                        </div>

                        <div className="metric-card" title="Trailing 12-month cash dividends divided by current portfolio market value">
                            <div className="metric-card-header">
                                <span className="metric-label">12M Dividend Yield</span>
                                <div className="metric-icon-wrap success">
                                    <TrendingUp size={18} />
                                </div>
                            </div>
                            <div className="metric-val">
                                {portfolioRoi.trailing12mDividendYield.toFixed(2)}%
                            </div>
                            <div className="metric-sub positive">
                                <span>{formatCurrency(portfolioRoi.totalDividends)} all-time payouts</span>
                            </div>
                        </div>
                    </div>

                    {/* Category Filter Pills */}
                    <div className="category-filter-bar">
                        <button
                            className={`cat-filter-btn ${selectedCategory === 'all' ? 'active' : ''}`}
                            onClick={() => setSelectedCategory('all')}
                        >
                            All Asset Classes
                            <span className="cat-count">{holdings.length}</span>
                        </button>
                        {categories.map(cat => {
                            const count = holdings.filter(h => h.categoryId === cat.id).length;
                            return (
                                <button
                                    key={cat.id}
                                    className={`cat-filter-btn ${selectedCategory === cat.id ? 'active' : ''}`}
                                    onClick={() => setSelectedCategory(cat.id)}
                                >
                                    <span className="cat-dot" style={{ backgroundColor: cat.color || '#6366F1' }} />
                                    {cat.name}
                                    <span className="cat-count">{count}</span>
                                </button>
                            );
                        })}
                    </div>

                    {/* Holdings Grid */}
                    {isLoading ? (
                        <div style={{ textAlign: 'center', padding: '3rem', color: '#94A3B8', background: '#1E293B', borderRadius: 12 }}>
                            Loading investment portfolio...
                        </div>
                    ) : filteredHoldings.length === 0 ? (
                        <div style={{ textAlign: 'center', padding: '3rem', color: '#94A3B8', background: '#1E293B', borderRadius: 12 }}>
                            <p>No investment holdings found in this category.</p>
                            <button
                                className="btn-primary"
                                style={{ marginTop: '1rem' }}
                                onClick={handleOpenAddHolding}
                            >
                                <Plus size={16} /> Add First Holding
                            </button>
                        </div>
                    ) : (
                        <div className="holdings-grid">
                            {filteredHoldings.map(h => {
                                const cat = categories.find(c => c.id === h.categoryId);
                                const hMetrics = calculateHoldingMetrics(h, logs);
                                const pl = h.currentValue - h.totalInvested;
                                const plPct = h.totalInvested > 0 ? (pl / h.totalInvested) * 100 : 0;
                                const isProfitable = pl >= 0;

                                return (
                                    <div key={h.id} className="holding-card">
                                        <div className="holding-card-top">
                                            <div className="holding-meta">
                                                <div className="holding-name">{h.name}</div>
                                                <div className="holding-submeta">
                                                    <span>{h.institution}</span>
                                                    {h.symbol && <span>• {h.symbol}</span>}
                                                    {h.quantity !== undefined && <span>• {formatQuantity8(h.quantity)} units</span>}
                                                </div>
                                            </div>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                                <span className="holding-category-pill">
                                                    <span
                                                        className="holding-cat-dot"
                                                        style={{ backgroundColor: cat?.color || 'var(--accent-fg, #58a6ff)' }}
                                                    />
                                                    <span>{cat?.name || h.categoryName}</span>
                                                </span>
                                                <button
                                                    className="holding-menu-btn"
                                                    onClick={() => handleOpenEditHolding(h)}
                                                    title="Edit holding"
                                                >
                                                    <Edit2 size={14} />
                                                </button>
                                                <button
                                                    className="holding-menu-btn"
                                                    onClick={() => handleDeleteHolding(h)}
                                                    title="Delete holding"
                                                >
                                                    <Trash2 size={14} />
                                                </button>
                                            </div>
                                        </div>

                                        <div className="holding-values">
                                            <div className="holding-val-row">
                                                <div className="holding-current-price">
                                                    {formatCurrency(h.currentValue)}
                                                </div>
                                                <div className={`holding-pl ${isProfitable ? 'profit' : 'loss'}`}>
                                                    {isProfitable ? <TrendingUp size={14} /> : <TrendingDown size={14} />}
                                                    <span>
                                                        {isProfitable ? '+' : ''}{formatCurrency(pl)} ({isProfitable ? '+' : ''}{plPct.toFixed(2)}%)
                                                    </span>
                                                </div>
                                            </div>
                                            <div className="holding-val-row">
                                                <span className="holding-invested-label">Cost Basis (Capital Invested):</span>
                                                <span className="holding-invested-val">{formatCurrency(h.totalInvested)}</span>
                                            </div>

                                            <div className="roi-badges-group">
                                                {hMetrics.isXirrUnlocked && hMetrics.annualizedXirrPct !== null ? (
                                                    <span className="roi-pill xirr-pill" title="Annualized Extended Internal Rate of Return (XIRR)">
                                                        XIRR: {hMetrics.annualizedXirrPct >= 0 ? '+' : ''}{hMetrics.annualizedXirrPct.toFixed(2)}% p.a.
                                                    </span>
                                                ) : (
                                                    <span className="roi-pill xirr-locked-pill" title="Annualized XIRR requires at least 30 days of investment history for compounding accuracy">
                                                        XIRR in {Math.max(1, 30 - hMetrics.holdingAgeDays)}d
                                                    </span>
                                                )}
                                                {hMetrics.trailing12mDividendYield > 0 && (
                                                    <span className="roi-pill div-pill" title="Trailing 12-Month Cash Dividend Yield">
                                                        12M Yield: {hMetrics.trailing12mDividendYield.toFixed(2)}%
                                                    </span>
                                                )}
                                                {hMetrics.totalDividends > 0 && hMetrics.trailing12mDividendYield === 0 && (
                                                    <span className="roi-pill div-pill" title="Total all-time cash dividends">
                                                        Div: {formatCurrency(hMetrics.totalDividends)}
                                                    </span>
                                                )}
                                            </div>

                                            {h.brokerAllocations && h.brokerAllocations.length > 1 && (
                                                <div className="broker-allocations-badge-wrap">
                                                    <span
                                                        className="broker-allocations-pill"
                                                        title={h.brokerAllocations.map(a => `${a.institution}: ${formatCurrency(a.investedAmount)}${a.shares !== undefined ? ` (${a.shares} units)` : ''}${a.notes ? ` [${a.notes}]` : ''}`).join('\n')}
                                                    >
                                                        <Layers size={12} />
                                                        Multi-Broker ({h.brokerAllocations.length} institutions)
                                                    </span>
                                                </div>
                                            )}
                                        </div>

                                        {h.notes && <div className="holding-notes">{h.notes}</div>}

                                        <div className="holding-card-actions">
                                            <button
                                                className="btn-act-log"
                                                onClick={() => handleOpenLogModal(h)}
                                            >
                                                + Log Contribution / Dividend
                                            </button>
                                            <button
                                                className="btn-act-val"
                                                onClick={() => handleOpenValuationModal(h)}
                                            >
                                                Update Value
                                            </button>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </main>

            {/* MODAL 1: ADD / EDIT HOLDING */}
            {isHoldingModalOpen && (
                <div className="inv-modal-overlay" onClick={() => setIsHoldingModalOpen(false)}>
                    <div className="inv-modal-content" onClick={e => e.stopPropagation()}>
                        <div className="inv-modal-header">
                            <h2>{editingHolding ? 'Edit Investment Holding' : 'Add Investment Holding'}</h2>
                            <button className="inv-modal-close" onClick={() => setIsHoldingModalOpen(false)}>
                                <X size={20} />
                            </button>
                        </div>
                        <form onSubmit={handleSaveHolding} className="inv-form">
                            <div className="form-group-inv">
                                <label>Holding Name</label>
                                <input
                                    type="text"
                                    value={holdingName}
                                    onChange={e => setHoldingName(e.target.value)}
                                    placeholder="e.g. Pag-IBIG MP2, COL Financial - TEL, Bitcoin"
                                    required
                                    autoFocus
                                />
                            </div>

                            <div className="form-group-inv">
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                    <label>Asset Category</label>
                                    <button
                                        type="button"
                                        style={{ background: 'none', border: 'none', color: '#818CF8', cursor: 'pointer', fontSize: '0.75rem' }}
                                        onClick={() => {
                                            setReturnToHoldingModal(true);
                                            setIsHoldingModalOpen(false);
                                            setIsCatModalOpen(true);
                                        }}
                                    >
                                        + New Category
                                    </button>
                                </div>
                                <select
                                    value={holdingCategoryId}
                                    onChange={e => setHoldingCategoryId(e.target.value)}
                                    required
                                >
                                    {categories.length === 0 ? (
                                        <option value="" disabled>
                                            No categories yet — click "+ New Category" above
                                        </option>
                                    ) : (
                                        <>
                                            {!holdingCategoryId && (
                                                <option value="" disabled>
                                                    Select category...
                                                </option>
                                            )}
                                            {categories.map(c => (
                                                <option key={c.id} value={c.id}>
                                                    {c.name}
                                                </option>
                                            ))}
                                        </>
                                    )}
                                </select>
                            </div>

                            <div className="inv-form-row">
                                <div className="form-group-inv">
                                    <label>Institution / Broker</label>
                                    <Combobox
                                        value={holdingInstitution}
                                        onChange={(val) => setHoldingInstitution(val)}
                                        options={institutionOptions}
                                        placeholder="Select or type institution (e.g. Pag-IBIG, COL)..."
                                        hasCreateAction={true}
                                        allowCustomValueOnBlur={true}
                                        createPromptPrefix="Use broker"
                                        onCreate={(newBroker) => setHoldingInstitution(newBroker)}
                                        isClearable={true}
                                    />
                                </div>
                                <div className="form-group-inv">
                                    <label>Ticker / Symbol (Optional)</label>
                                    <input
                                        type="text"
                                        value={holdingSymbol}
                                        onChange={e => setHoldingSymbol(e.target.value)}
                                        placeholder="e.g. MP2, BTC, FMETF"
                                    />
                                </div>
                            </div>

                            {/* Multi-Broker Sub-Table Toggle & Allocations */}
                            <div className="multi-broker-container">
                                <button
                                    type="button"
                                    className="btn-toggle-multi-broker"
                                    onClick={() => {
                                        const nextVal = !showMultiBroker;
                                        setShowMultiBroker(nextVal);
                                        if (nextVal && allocations.length === 0) {
                                            setAllocations([
                                                {
                                                    institution: holdingInstitution.trim() || 'Direct',
                                                    investedAmount: parseFloat(holdingInvested) || 0,
                                                    shares: parseFloat(holdingQuantity) || undefined,
                                                    notes: ''
                                                }
                                            ]);
                                        }
                                    }}
                                >
                                    {showMultiBroker ? '− Collapse Multi-Broker Allocation' : '+ Distribute across Multiple Brokers / Institutions'}
                                </button>

                                {showMultiBroker && (
                                    <div className="multi-broker-section">
                                        <div className="multi-broker-header-actions">
                                            <span className="multi-broker-title">Broker Lots & Allocation Breakdown</span>
                                            <button
                                                type="button"
                                                className="btn-auto-split"
                                                onClick={handleAutoSplitShares}
                                                title="Auto-calculate proportional shares across brokers based on capital invested"
                                            >
                                                Auto-Split Shares
                                            </button>
                                        </div>
                                        <div className="broker-allocations-list">
                                            {allocations.map((alloc, idx) => (
                                                <div key={idx} className="broker-allocation-row">
                                                    <input
                                                        type="text"
                                                        placeholder="Institution (e.g. Coins.ph)"
                                                        value={alloc.institution}
                                                        onChange={e => handleUpdateAllocationRow(idx, 'institution', e.target.value)}
                                                        required
                                                    />
                                                    <input
                                                        type="number"
                                                        step="0.01"
                                                        placeholder="Amount (₱)"
                                                        value={alloc.investedAmount || ''}
                                                        onChange={e => handleUpdateAllocationRow(idx, 'investedAmount', parseFloat(e.target.value) || 0)}
                                                        required
                                                    />
                                                    <input
                                                        type="number"
                                                        step="any"
                                                        placeholder="Shares"
                                                        value={alloc.shares ?? ''}
                                                        onChange={e => handleUpdateAllocationRow(idx, 'shares', e.target.value ? parseFloat(e.target.value) : undefined)}
                                                    />
                                                    <input
                                                        type="text"
                                                        placeholder="Notes (optional)"
                                                        value={alloc.notes || ''}
                                                        onChange={e => handleUpdateAllocationRow(idx, 'notes', e.target.value)}
                                                    />
                                                    <button
                                                        type="button"
                                                        className="btn-remove-broker"
                                                        onClick={() => handleRemoveAllocationRow(idx)}
                                                        title="Remove broker allocation"
                                                    >
                                                        <Trash2 size={14} />
                                                    </button>
                                                </div>
                                            ))}
                                        </div>
                                        <button
                                            type="button"
                                            className="btn-add-broker-lot"
                                            onClick={handleAddAllocationRow}
                                        >
                                            + Add Broker Lot
                                        </button>
                                    </div>
                                )}
                            </div>

                            <div className="inv-form-row">
                                <div className="form-group-inv">
                                    <label>Capital Invested (₱)</label>
                                    <input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        value={holdingInvested}
                                        onChange={e => setHoldingInvested(e.target.value)}
                                        placeholder="0.00"
                                        required
                                    />
                                </div>
                                <div className="form-group-inv">
                                    <label>Current Value (₱)</label>
                                    <input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        value={holdingCurrentVal}
                                        onChange={e => setHoldingCurrentVal(e.target.value)}
                                        placeholder="Leave blank to match invested"
                                    />
                                </div>
                            </div>

                            <div className="form-group-inv">
                                <label>Quantity / Units (Optional)</label>
                                <input
                                    type="number"
                                    step="any"
                                    value={holdingQuantity}
                                    onChange={e => setHoldingQuantity(e.target.value)}
                                    placeholder="e.g. 0.05 BTC or 250 shares"
                                />
                            </div>

                            <div className="form-group-inv">
                                <label>Notes / Strategy (Optional)</label>
                                <textarea
                                    value={holdingNotes}
                                    onChange={e => setHoldingNotes(e.target.value)}
                                    placeholder="e.g. Maturity 2029, monthly auto-debit, cold storage"
                                    rows={2}
                                />
                            </div>

                            <div className="inv-form-actions">
                                <button type="button" className="btn-secondary" onClick={() => setIsHoldingModalOpen(false)}>
                                    Cancel
                                </button>
                                <button type="submit" className="btn-primary">
                                    {editingHolding ? 'Save Changes' : 'Create Holding'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* MODAL 2: LOG EVENT (CONTRIBUTION / DIVIDEND / WITHDRAWAL) */}
            {isLogModalOpen && activeHoldingForLog && (
                <div className="inv-modal-overlay" onClick={() => setIsLogModalOpen(false)}>
                    <div className="inv-modal-content" onClick={e => e.stopPropagation()}>
                        <div className="inv-modal-header">
                            <h2>Log Event for {activeHoldingForLog.name}</h2>
                            <button
                                type="button"
                                className="inv-modal-close"
                                onClick={() => setIsLogModalOpen(false)}
                                aria-label="Close modal"
                            >
                                <X size={20} />
                            </button>
                        </div>
                        <form onSubmit={handleSaveLog} className="inv-form" noValidate>
                            {logError && (
                                <div className="inv-form-error" role="alert">
                                    {logError}
                                </div>
                            )}

                            <div className="form-group-inv">
                                <label htmlFor="inv-log-type">Event Type</label>
                                <select
                                    id="inv-log-type"
                                    value={logType}
                                    onChange={e => {
                                        setLogType(e.target.value as 'contribution' | 'withdrawal' | 'dividend');
                                        setLogError(null);
                                    }}
                                >
                                    <option value="contribution">Deposit / Capital Contribution (+Invested, +Value)</option>
                                    <option value="dividend">Dividend / Yield Payout (+Cash)</option>
                                    <option value="withdrawal">Capital Withdrawal (-Value)</option>
                                </select>
                            </div>

                            <div className="inv-form-row">
                                <div className="form-group-inv">
                                    <label htmlFor="inv-log-amount">Amount (PHP)</label>
                                    <input
                                        id="inv-log-amount"
                                        type="number"
                                        step="0.01"
                                        min="0.01"
                                        value={logAmount}
                                        onChange={e => {
                                            setLogAmount(e.target.value);
                                            setLogError(null);
                                        }}
                                        placeholder="0.00"
                                        required
                                        autoFocus
                                    />
                                </div>
                                <div className="form-group-inv">
                                    <label htmlFor="inv-log-fee">Transaction Fee (PHP)</label>
                                    <input
                                        id="inv-log-fee"
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        value={hasLinkedLogAccount ? logFee : '0'}
                                        onChange={e => {
                                            setLogFee(e.target.value);
                                            setLogError(null);
                                        }}
                                        placeholder="0.00"
                                        disabled={!hasLinkedLogAccount}
                                    />
                                    {!hasLinkedLogAccount && (
                                        <p className="inv-fee-helper-text">
                                            Link a leaf account below to record a deducted transaction fee.
                                        </p>
                                    )}
                                </div>
                            </div>

                            <div className="inv-form-row">
                                <div className="form-group-inv">
                                    <label htmlFor="inv-log-date">Date</label>
                                    <input
                                        id="inv-log-date"
                                        type="date"
                                        value={logDate}
                                        onChange={e => {
                                            setLogDate(e.target.value);
                                            setLogError(null);
                                        }}
                                        required
                                    />
                                </div>
                                <div className="form-group-inv">
                                    <label htmlFor="inv-log-account">
                                        {logType === 'contribution'
                                            ? 'Deduct from Account'
                                            : logType === 'dividend'
                                            ? 'Deposit into Account'
                                            : 'Linked Account (Optional)'}
                                    </label>
                                    <Combobox
                                        id="inv-log-account"
                                        value={logAccountId}
                                        onChange={(val) => {
                                            setLogAccountId(val);
                                            if (!val) {
                                                setLogFee('0');
                                            }
                                            setLogError(null);
                                        }}
                                        options={logAccountOptions}
                                        placeholder="-- No Account Sync --"
                                        hasCreateAction={false}
                                        isClearable={true}
                                        ariaLabel="Linked Leaf Account"
                                    />
                                </div>
                            </div>

                            {showFeeCategoryPicker && (
                                <div className="form-group-inv">
                                    <label htmlFor="inv-log-fee-category">Fee Category</label>
                                    <Combobox
                                        id="inv-log-fee-category"
                                        value={logFeeCategoryId || logFeeCategory}
                                        onChange={(val, opt) => {
                                            setLogError(null);
                                            if (!val) {
                                                const resolvedDefault = resolveInvestmentFeeCategory(
                                                    DEFAULT_INVESTMENT_FEE_CATEGORY,
                                                    undefined,
                                                    ledgerCategories
                                                );
                                                setLogFeeCategory(resolvedDefault.feeCategory);
                                                setLogFeeCategoryId(resolvedDefault.feeCategoryId || '');
                                                return;
                                            }
                                            const matchedCat = ledgerCategories.find(
                                                c => c.type === 'expense' && (
                                                    (c.id && c.id === (opt?.id || val)) ||
                                                    c.name.trim().toLowerCase() === (opt?.label || val).trim().toLowerCase()
                                                )
                                            );
                                            if (matchedCat) {
                                                setLogFeeCategory(matchedCat.name);
                                                setLogFeeCategoryId(matchedCat.id || '');
                                                return;
                                            }
                                            if (opt?.id === DEFAULT_INVESTMENT_FEE_CATEGORY) {
                                                setLogFeeCategory(DEFAULT_INVESTMENT_FEE_CATEGORY);
                                                setLogFeeCategoryId('');
                                                return;
                                            }
                                            setLogFeeCategory(opt?.label || val);
                                            setLogFeeCategoryId(opt?.id && opt.id !== (opt?.label || '') ? opt.id : '');
                                        }}
                                        options={feeCategoryOptions}
                                        placeholder="Select fee expense category..."
                                        hasCreateAction={true}
                                        onCreate={handleCreateFeeCategory}
                                        createPromptPrefix="Create category"
                                        ariaLabel="Fee Category"
                                    />
                                </div>
                            )}

                            <div className={`inv-net-impact-banner is-${logNetPreview.direction}`} aria-live="polite">
                                <div className="inv-net-impact-summary">{logNetPreview.summaryText}</div>
                                <div className="inv-net-impact-detail">{logNetPreview.detailText}</div>
                            </div>

                            <div className="form-group-inv">
                                <label htmlFor="inv-log-note">Note / Remarks (Optional)</label>
                                <input
                                    id="inv-log-note"
                                    type="text"
                                    value={logNote}
                                    onChange={e => setLogNote(e.target.value)}
                                    placeholder="e.g. Monthly Pag-IBIG savings contribution"
                                />
                            </div>

                            <div className="inv-form-actions">
                                <button type="button" className="btn-secondary" onClick={() => setIsLogModalOpen(false)}>
                                    Cancel
                                </button>
                                <button type="submit" className="btn-primary" disabled={isSavingLog}>
                                    {isSavingLog ? 'Recording...' : 'Confirm & Record Event'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* MODAL 3: UPDATE VALUATION */}
            {isValuationModalOpen && activeHoldingForVal && (
                <div className="inv-modal-overlay" onClick={() => setIsValuationModalOpen(false)}>
                    <div className="inv-modal-content" onClick={e => e.stopPropagation()}>
                        <div className="inv-modal-header">
                            <h2>Update Valuation: {activeHoldingForVal.name}</h2>
                            <button className="inv-modal-close" onClick={() => setIsValuationModalOpen(false)}>
                                <X size={20} />
                            </button>
                        </div>
                        <form onSubmit={handleSaveValuation} className="inv-form">
                            <div className="form-group-inv">
                                <label>Previous Book Value</label>
                                <div style={{ fontSize: '1.125rem', color: '#94A3B8', padding: '0.5rem 0' }}>
                                    {formatCurrency(activeHoldingForVal.currentValue)}
                                </div>
                            </div>

                            <div className="form-group-inv">
                                <label>New Market / Book Value (PHP)</label>
                                <input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    value={newValuationAmount}
                                    onChange={e => setNewValuationAmount(e.target.value)}
                                    required
                                    autoFocus
                                />
                            </div>

                            <div className="inv-form-actions">
                                <button type="button" className="btn-secondary" onClick={() => setIsValuationModalOpen(false)}>
                                    Cancel
                                </button>
                                <button type="submit" className="btn-primary">
                                    Update Valuation
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* MODAL 4: MANAGE CATEGORIES (FULL DYNAMIC CRUD) */}
            {isCatModalOpen && (
                <div className="inv-modal-overlay" onClick={handleCloseCatModal}>
                    <div className="inv-modal-content" onClick={e => e.stopPropagation()}>
                        <div className="inv-modal-header">
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                                {returnToHoldingModal && (
                                    <button
                                        type="button"
                                        className="btn-secondary"
                                        onClick={handleCloseCatModal}
                                        title="Back to Holding form"
                                        style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', padding: '0.25rem 0.6rem', fontSize: '0.78rem' }}
                                    >
                                        ← Back to Holding
                                    </button>
                                )}
                                <h2>Manage Investment Categories</h2>
                            </div>
                            <button className="inv-modal-close" onClick={handleCloseCatModal}>
                                <X size={20} />
                            </button>
                        </div>
                        <div className="inv-form">
                            <div className="cat-manage-list">
                                {categories.map(cat => (
                                    <div key={cat.id} className="cat-manage-item">
                                        {editingCatId === cat.id ? (
                                            <div className="cat-inline-edit-row">
                                                <input
                                                    type="text"
                                                    value={editingCatName}
                                                    onChange={e => setEditingCatName(e.target.value)}
                                                    onKeyDown={e => {
                                                        if (e.key === 'Enter') {
                                                            e.preventDefault();
                                                            handleSaveCategoryEdit(cat.id);
                                                        } else if (e.key === 'Escape') {
                                                            e.preventDefault();
                                                            setEditingCatId(null);
                                                        }
                                                    }}
                                                    className="cat-inline-input"
                                                    placeholder="Category name"
                                                    autoFocus
                                                />
                                                <div className="color-dot-picker-sm">
                                                    {COLOR_PRESETS.slice(0, 6).map(color => (
                                                        <button
                                                            key={color}
                                                            type="button"
                                                            className={`color-option-btn-sm ${editingCatColor === color ? 'selected' : ''}`}
                                                            style={{ backgroundColor: color }}
                                                            onClick={() => setEditingCatColor(color)}
                                                        />
                                                    ))}
                                                </div>
                                                <div className="cat-inline-actions">
                                                    <button
                                                        type="button"
                                                        className="btn-icon-save"
                                                        onClick={() => handleSaveCategoryEdit(cat.id)}
                                                        title="Save changes"
                                                    >
                                                        <Check size={16} />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="btn-icon-cancel"
                                                        onClick={() => setEditingCatId(null)}
                                                        title="Cancel"
                                                    >
                                                        <X size={16} />
                                                    </button>
                                                </div>
                                            </div>
                                        ) : (
                                            <>
                                                <div className="cat-manage-left">
                                                    <span
                                                        className="cat-dot"
                                                        style={{ backgroundColor: cat.color || '#6366F1', width: 12, height: 12 }}
                                                    />
                                                    <span style={{ fontWeight: 500 }}>{cat.name}</span>
                                                </div>
                                                <div className="cat-manage-right-actions">
                                                    <button
                                                        type="button"
                                                        className="holding-menu-btn"
                                                        onClick={() => {
                                                            setEditingCatId(cat.id);
                                                            setEditingCatName(cat.name);
                                                            setEditingCatColor(cat.color || COLOR_PRESETS[0]);
                                                        }}
                                                        title="Edit category"
                                                    >
                                                        <Edit2 size={16} />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="holding-menu-btn"
                                                        onClick={() => handleDeleteCategory(cat.id)}
                                                        title="Delete category"
                                                    >
                                                        <Trash2 size={16} />
                                                    </button>
                                                </div>
                                            </>
                                        )}
                                    </div>
                                ))}
                            </div>

                            <form onSubmit={handleAddCategory} style={{ borderTop: '1px solid #334155', paddingTop: '1.25rem' }}>
                                <h3 style={{ fontSize: '1rem', marginBottom: '0.75rem', color: '#F8FAFC' }}>
                                    + Add New Asset Category
                                </h3>
                                <div className="form-group-inv" style={{ marginBottom: '1rem' }}>
                                    <label>Category Name</label>
                                    <input
                                        type="text"
                                        value={newCatName}
                                        onChange={e => setNewCatName(e.target.value)}
                                        placeholder="e.g. Real Estate, Angel Investments, Gold"
                                        required
                                    />
                                </div>

                                <div className="form-group-inv" style={{ marginBottom: '1.25rem' }}>
                                    <label>Badge Color</label>
                                    <div className="color-dot-picker">
                                        {COLOR_PRESETS.map(color => (
                                            <button
                                                key={color}
                                                type="button"
                                                className={`color-option-btn ${newCatColor === color ? 'selected' : ''}`}
                                                style={{ backgroundColor: color }}
                                                onClick={() => setNewCatColor(color)}
                                            />
                                        ))}
                                    </div>
                                </div>

                                <button type="submit" className="btn-primary" style={{ width: '100%', justifyContent: 'center' }}>
                                    Create Category
                                </button>
                            </form>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
