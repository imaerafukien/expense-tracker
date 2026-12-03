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
    AlertCircle,
    History,
    AlertTriangle,
    Info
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
    type InvestmentLogMutationResult
} from '../firebase/db';
import type {
    BrokerAllocation,
    InvestmentCategory,
    InvestmentHolding,
    InvestmentLegacyNotice,
    InvestmentLog
} from '../types/accounting';
import {
    calculateHoldingMetrics,
    calculatePortfolioMetrics,
    autoDistributeBrokerShares
} from '../utils/roiCalculator';
import {
    formatQuantity8,
    roundQuantity8,
    type ProjectedInvestmentHistoryItem
} from '../utils/investmentLedger';
import { formatCurrency } from '../utils/formatters';
import { evaluateMathExpression, resolveNumericDraft } from '../utils/mathExpression';
import { PRIMER_CATEGORY_SWATCHES } from '../utils/categoryColors';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import { Combobox, type ComboboxOption } from '../components/Combobox';
import { MathNumericInput } from '../components/MathNumericInput';
import { InvestmentLogModal } from '../components/investments/InvestmentLogModal';
import { InvestmentHistoryList } from '../components/investments/InvestmentHistoryList';
import { InvestmentHistoryModal } from '../components/investments/InvestmentHistoryModal';
import { InvestmentDeleteConfirmModal } from '../components/investments/InvestmentDeleteConfirmModal';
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

interface BrokerAllocationDraft extends BrokerAllocation {
    sharesText?: string;
    investedAmountText?: string;
}

/**
 * @purpose Main InvestmentsPage component rendering investment portfolio metrics, holdings & event history tabs,
 *          and cohesive capital event / history / delete / valuation modals.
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
    const [rawCategories, setRawCategories] = useState<InvestmentCategory[]>([]);
    const [rawLogs, setRawLogs] = useState<InvestmentLog[]>([]);
    const [loadedUid, setLoadedUid] = useState<string | null>(null);
    const [activeTab, setActiveTab] = useState<'holdings' | 'history'>('holdings');
    const [selectedCategory, setSelectedCategory] = useState<string>('all');
    const [pageError, setPageError] = useState<string | null>(null);
    const [legacyNotice, setLegacyNotice] = useState<InvestmentLegacyNotice | null>(null);

    // Modals State (live holding IDs so open modals always reflect live FinancialDataContext updates)
    const [isHoldingModalOpen, setIsHoldingModalOpen] = useState(false);
    const [editingHolding, setEditingHolding] = useState<InvestmentHolding | null>(null);

    const [historyModalHoldingId, setHistoryModalHoldingId] = useState<string | null>(null);
    const [returnToHistoryHoldingId, setReturnToHistoryHoldingId] = useState<string | null>(null);
    const [logModalHoldingId, setLogModalHoldingId] = useState<string | null>(null);
    const [editingLog, setEditingLog] = useState<InvestmentLog | null>(null);
    const [deletingHistoryItem, setDeletingHistoryItem] = useState<ProjectedInvestmentHistoryItem | null>(null);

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
    const [allocations, setAllocations] = useState<BrokerAllocationDraft[]>([]);
    const [showMultiBroker, setShowMultiBroker] = useState(false);
    const [holdingFormError, setHoldingFormError] = useState<string | null>(null);

    // Form States - Valuation
    const [newValuationAmount, setNewValuationAmount] = useState('');
    const [valuationError, setValuationError] = useState<string | null>(null);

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
        if (!user) return;

        let catsLoaded = false;
        let logsLoaded = false;

        const checkLoaded = () => {
            if (catsLoaded && logsLoaded) {
                setLoadedUid(user.uid);
            }
        };

        const unsubCats = subscribeToInvestmentCategories(
            user.uid,
            (cList) => {
                setRawCategories(cList);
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
                setRawLogs(lList);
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

    const isLoading = Boolean(user && loadedUid !== user.uid);
    const categories = useMemo(() => (user ? rawCategories : []), [user, rawCategories]);
    const logs = useMemo(() => (user ? rawLogs : []), [user, rawLogs]);

    // Derived live holding targets from FinancialDataContext.investments
    const activeHistoryHolding = useMemo(
        () => (historyModalHoldingId ? holdings.find(h => h.id === historyModalHoldingId) ?? null : null),
        [holdings, historyModalHoldingId]
    );
    const activeLogHolding = useMemo(
        () => (logModalHoldingId ? holdings.find(h => h.id === logModalHoldingId) ?? null : null),
        [holdings, logModalHoldingId]
    );
    const activeDeleteHolding = useMemo(
        () => (deletingHistoryItem ? holdings.find(h => h.id === deletingHistoryItem.holdingId) ?? null : null),
        [holdings, deletingHistoryItem]
    );

    const holdingLogCounts = useMemo(() => {
        const counts = new Map<string, number>();
        for (const l of logs) {
            if (l.holdingId) {
                counts.set(l.holdingId, (counts.get(l.holdingId) || 0) + 1);
            }
        }
        return counts;
    }, [logs]);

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

    const brokerLotMismatch = useMemo(() => {
        if (!showMultiBroker || allocations.length === 0) return null;
        const parsedTotal = resolveNumericDraft(holdingQuantity, { decimals: 8, allowNegative: false }) ?? NaN;
        if (!Number.isFinite(parsedTotal) || parsedTotal <= 0) return null;
        if (!allocations.some(a => a.shares !== undefined)) return null;
        const totalQty = roundQuantity8(parsedTotal);
        const sumShares = roundQuantity8(allocations.reduce((s, a) => s + (a.shares || 0), 0));
        if (Math.abs(sumShares - totalQty) <= 1e-8) return null;
        return { sumShares, totalQty };
    }, [showMultiBroker, allocations, holdingQuantity]);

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
        setHoldingFormError(null);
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
        const existingAllocs: BrokerAllocationDraft[] = h.brokerAllocations && h.brokerAllocations.length > 0
            ? h.brokerAllocations.map(alloc => ({
                ...alloc,
                investedAmountText: alloc.investedAmount > 0 ? alloc.investedAmount.toString() : '',
                sharesText: alloc.shares !== undefined ? formatQuantity8(alloc.shares) : ''
            }))
            : [];
        setAllocations(existingAllocs);
        setShowMultiBroker(existingAllocs.length > 0);
        setHoldingFormError(null);
        setIsHoldingModalOpen(true);
    };

    // Multi-Broker Handlers
    const handleAutoSplitShares = () => {
        const totalSharesNum = resolveNumericDraft(holdingQuantity, { decimals: 8, allowNegative: false }) ?? 0;
        let totalInvestedNum = resolveNumericDraft(holdingInvested, { decimals: 2, allowNegative: false }) ?? 0;
        if (totalInvestedNum <= 0 && allocations.length > 0) {
            totalInvestedNum = allocations.reduce(
                (sum, a) => sum + (resolveNumericDraft(a.investedAmountText ?? a.investedAmount, { decimals: 2, allowNegative: false }) ?? 0),
                0
            );
            if (totalInvestedNum > 0 && !holdingInvested) {
                setHoldingInvested(totalInvestedNum.toString());
            }
        }
        if (totalSharesNum <= 0 || totalInvestedNum <= 0) return;
        const distributed = autoDistributeBrokerShares(allocations, totalSharesNum, totalInvestedNum);
        setAllocations(
            distributed.map((d, idx) => ({
                ...d,
                investedAmountText: allocations[idx]?.investedAmountText ?? (d.investedAmount > 0 ? d.investedAmount.toString() : ''),
                sharesText: d.shares !== undefined ? formatQuantity8(d.shares) : ''
            }))
        );
    };

    const handleAddAllocationRow = () => {
        setAllocations(prev => [
            ...prev,
            { institution: '', investedAmount: 0, investedAmountText: '', sharesText: '', notes: '' }
        ]);
    };

    const handleUpdateAllocationRow = (
        index: number,
        field: keyof BrokerAllocationDraft,
        value: string | number | undefined
    ) => {
        setAllocations(prev => {
            const next = [...prev];
            next[index] = { ...next[index], [field]: value };
            return next;
        });
    };

    const handleUpdateAllocationAmount = (index: number, rawText: string) => {
        const resolved = resolveNumericDraft(rawText, { decimals: 2, allowNegative: false });
        setHoldingFormError(null);
        setAllocations(prev => {
            const next = [...prev];
            next[index] = {
                ...next[index],
                investedAmountText: rawText,
                investedAmount: resolved ?? 0
            };
            return next;
        });
    };

    const handleUpdateAllocationShares = (index: number, rawText: string) => {
        const parsed = resolveNumericDraft(rawText, { decimals: 8, allowNegative: false });
        const normalized = parsed !== null && parsed >= 0 ? roundQuantity8(parsed) : undefined;
        setHoldingFormError(null);
        setAllocations(prev => {
            const next = [...prev];
            next[index] = {
                ...next[index],
                sharesText: rawText,
                shares: normalized
            };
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
        const investedRes = evaluateMathExpression(holdingInvested, { decimals: 2, allowNegative: false });
        if (!investedRes.ok) {
            setHoldingFormError(investedRes.error);
            return;
        }
        const investedNum = investedRes.value;

        let currentValNum = investedNum;
        if (holdingCurrentVal.trim() !== '') {
            const valRes = evaluateMathExpression(holdingCurrentVal, { decimals: 2, allowNegative: false });
            if (!valRes.ok) {
                setHoldingFormError(valRes.error);
                return;
            }
            currentValNum = valRes.value;
        }

        const trimmedQty = holdingQuantity.trim();
        let qtyNum: number | undefined;
        if (trimmedQty !== '') {
            const qtyRes = evaluateMathExpression(trimmedQty, { decimals: 8, allowNegative: false });
            if (!qtyRes.ok) {
                setHoldingFormError('Please enter a valid non-negative numeric Quantity / Units.');
                return;
            }
            qtyNum = roundQuantity8(qtyRes.value);
        }

        const resolvedAllocations: BrokerAllocationDraft[] = [];
        if (showMultiBroker) {
            for (const alloc of allocations) {
                const rawAmt = (alloc.investedAmountText ?? (alloc.investedAmount > 0 ? alloc.investedAmount.toString() : '')).trim();
                let resolvedInvested = alloc.investedAmount;
                if (rawAmt !== '') {
                    const amtRes = evaluateMathExpression(rawAmt, { decimals: 2, allowNegative: false });
                    if (!amtRes.ok) {
                        setHoldingFormError(
                            `Please enter a valid non-negative numeric amount for ${alloc.institution.trim() || 'broker lot'}.`
                        );
                        return;
                    }
                    resolvedInvested = amtRes.value;
                }

                const rawShares = (alloc.sharesText ?? '').trim();
                let resolvedShares = alloc.shares;
                if (rawShares !== '') {
                    const sharesRes = evaluateMathExpression(rawShares, { decimals: 8, allowNegative: false });
                    if (!sharesRes.ok) {
                        setHoldingFormError(
                            `Please enter a valid non-negative numeric share count for ${alloc.institution.trim() || 'broker lot'}.`
                        );
                        return;
                    }
                    resolvedShares = roundQuantity8(sharesRes.value);
                }

                resolvedAllocations.push({
                    ...alloc,
                    investedAmount: resolvedInvested,
                    shares: resolvedShares
                });
            }
        }
        setHoldingFormError(null);

        const validAllocs: BrokerAllocation[] | undefined = showMultiBroker
            ? resolvedAllocations
                .filter(a => a.institution.trim() && a.investedAmount > 0)
                .map(({ sharesText: _st, investedAmountText: _iat, ...rest }) => {
                    void _st;
                    void _iat;
                    return {
                        ...rest,
                        ...(rest.shares !== undefined ? { shares: roundQuantity8(rest.shares) } : {})
                    };
                })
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
            setHoldingFormError(err instanceof Error ? err.message : 'Failed to save investment holding.');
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

    // Handlers - Single-Overlay Modal Swap for Log / History / Delete Modals
    const handleOpenLogModal = (h: InvestmentHolding) => {
        if (!h.id) return;
        setReturnToHistoryHoldingId(null);
        setEditingLog(null);
        setLogModalHoldingId(h.id);
    };

    const handleOpenHistoryModal = (h: InvestmentHolding) => {
        if (!h.id) return;
        setHistoryModalHoldingId(h.id);
    };

    const handleLogNewFromHistory = (h: InvestmentHolding) => {
        if (!h.id) return;
        setReturnToHistoryHoldingId(historyModalHoldingId);
        setHistoryModalHoldingId(null);
        setEditingLog(null);
        setLogModalHoldingId(h.id);
    };

    const handleEditHistoryLog = (item: ProjectedInvestmentHistoryItem) => {
        if (!item.capabilities.canEdit) return;
        if (historyModalHoldingId) {
            setReturnToHistoryHoldingId(historyModalHoldingId);
            setHistoryModalHoldingId(null);
        } else {
            setReturnToHistoryHoldingId(null);
        }
        setEditingLog(item.log);
        setLogModalHoldingId(item.holdingId);
    };

    const handleDeleteHistoryLog = (item: ProjectedInvestmentHistoryItem) => {
        if (historyModalHoldingId) {
            setReturnToHistoryHoldingId(historyModalHoldingId);
            setHistoryModalHoldingId(null);
        } else {
            setReturnToHistoryHoldingId(null);
        }
        setDeletingHistoryItem(item);
    };

    const handleCloseLogModal = useCallback(() => {
        setLogModalHoldingId(null);
        setEditingLog(null);
        if (returnToHistoryHoldingId) {
            setHistoryModalHoldingId(returnToHistoryHoldingId);
            setReturnToHistoryHoldingId(null);
        }
    }, [returnToHistoryHoldingId]);

    const handleLogSaved = useCallback((result?: InvestmentLogMutationResult) => {
        if (result?.legacyNotice) {
            setLegacyNotice(result.legacyNotice);
        }
        handleCloseLogModal();
    }, [handleCloseLogModal]);

    const handleCloseDeleteModal = useCallback(() => {
        setDeletingHistoryItem(null);
        if (returnToHistoryHoldingId) {
            setHistoryModalHoldingId(returnToHistoryHoldingId);
            setReturnToHistoryHoldingId(null);
        }
    }, [returnToHistoryHoldingId]);

    const handleLogDeleted = useCallback((result: InvestmentLogMutationResult) => {
        if (result.legacyNotice) {
            setLegacyNotice(result.legacyNotice);
        }
        handleCloseDeleteModal();
    }, [handleCloseDeleteModal]);

    // Handlers - Update Valuation
    const handleOpenValuationModal = (h: InvestmentHolding) => {
        setActiveHoldingForVal(h);
        setNewValuationAmount(h.currentValue.toString());
        setValuationError(null);
        setIsValuationModalOpen(true);
    };

    const handleSaveValuation = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !activeHoldingForVal?.id || !newValuationAmount.trim()) return;

        const valRes = evaluateMathExpression(newValuationAmount, { decimals: 2, allowNegative: false });
        if (!valRes.ok) {
            setValuationError(valRes.error);
            return;
        }
        const newAmount = valRes.value;
        setValuationError(null);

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
            setValuationError(err instanceof Error ? err.message : 'Failed to update valuation.');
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

                    {/* Dismissible Page-Level Legacy Notice Banner (shown when History modal is closed) */}
                    {legacyNotice && !historyModalHoldingId && (
                        <div className={`inv-legacy-notice-banner inv-page-notice-banner is-${legacyNotice.severity}`} role="status">
                            {legacyNotice.severity === 'warning' ? (
                                <AlertTriangle size={16} className="inv-notice-icon" aria-hidden="true" />
                            ) : (
                                <Info size={16} className="inv-notice-icon" aria-hidden="true" />
                            )}
                            <div className="inv-notice-body">
                                <strong>{legacyNotice.title}</strong>
                                <p>{legacyNotice.message}</p>
                            </div>
                            <button
                                type="button"
                                className="inv-notice-dismiss"
                                onClick={() => setLegacyNotice(null)}
                                aria-label="Dismiss notice"
                            >
                                <X size={15} aria-hidden="true" />
                            </button>
                        </div>
                    )}

                    {/* Navigation Tabs: Holdings vs Event History */}
                    <div className="inv-nav-tabs" role="tablist" aria-label="Investments views">
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'holdings'}
                            className={`inv-nav-btn ${activeTab === 'holdings' ? 'active' : ''}`}
                            onClick={() => setActiveTab('holdings')}
                        >
                            <Layers size={15} aria-hidden="true" />
                            <span>Holdings</span>
                            <span className="cat-count">{holdings.length}</span>
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'history'}
                            className={`inv-nav-btn ${activeTab === 'history' ? 'active' : ''}`}
                            onClick={() => setActiveTab('history')}
                        >
                            <History size={15} aria-hidden="true" />
                            <span>Event History</span>
                            <span className="cat-count">{logs.length}</span>
                        </button>
                    </div>

                    {activeTab === 'history' ? (
                        <InvestmentHistoryList
                            logs={logs}
                            holdings={holdings}
                            onEditLog={handleEditHistoryLog}
                            onDeleteLog={handleDeleteHistoryLog}
                        />
                    ) : (
                        <>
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
                                                        title={h.brokerAllocations.map(a => `${a.institution}: ${formatCurrency(a.investedAmount)}${a.shares !== undefined ? ` (${formatQuantity8(a.shares)} units)` : ''}${a.notes ? ` [${a.notes}]` : ''}`).join('\n')}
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
                                                type="button"
                                                className="btn-act-log"
                                                onClick={() => handleOpenLogModal(h)}
                                            >
                                                + Log Event
                                            </button>
                                            <button
                                                type="button"
                                                className="btn-act-val"
                                                onClick={() => handleOpenValuationModal(h)}
                                            >
                                                Update Value
                                            </button>
                                            <button
                                                type="button"
                                                className="btn-act-history"
                                                onClick={() => handleOpenHistoryModal(h)}
                                                aria-label={`View event history for ${h.name}`}
                                            >
                                                <History size={14} aria-hidden="true" />
                                                <span>History</span>
                                                {(holdingLogCounts.get(h.id || '') || 0) > 0 && (
                                                    <span className="inv-history-count-chip">
                                                        ({holdingLogCounts.get(h.id || '')})
                                                    </span>
                                                )}
                                            </button>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                        </>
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
                            {holdingFormError && (
                                <div className="inv-form-error" role="alert">
                                    {holdingFormError}
                                </div>
                            )}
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
                                            const parsedQty = resolveNumericDraft(holdingQuantity, { decimals: 8, allowNegative: false });
                                            const initialShares = parsedQty !== null && parsedQty >= 0
                                                ? roundQuantity8(parsedQty)
                                                : undefined;
                                            const parsedInv = resolveNumericDraft(holdingInvested, { decimals: 2, allowNegative: false }) ?? 0;
                                            setAllocations([
                                                {
                                                    institution: holdingInstitution.trim() || 'Direct',
                                                    investedAmount: parsedInv,
                                                    investedAmountText: parsedInv > 0 ? parsedInv.toString() : '',
                                                    shares: initialShares,
                                                    sharesText: initialShares !== undefined ? formatQuantity8(initialShares) : '',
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
                                                    <MathNumericInput
                                                        placeholder="Amount (₱)"
                                                        value={alloc.investedAmountText ?? (alloc.investedAmount > 0 ? alloc.investedAmount.toString() : '')}
                                                        onChange={val => handleUpdateAllocationAmount(idx, val)}
                                                        required
                                                    />
                                                    <MathNumericInput
                                                        decimals={8}
                                                        currencyPrefix=""
                                                        placeholder="Shares"
                                                        value={alloc.sharesText ?? (alloc.shares !== undefined ? formatQuantity8(alloc.shares) : '')}
                                                        onChange={val => handleUpdateAllocationShares(idx, val)}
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
                                        {brokerLotMismatch && (
                                            <div className="inv-broker-mismatch-hint" role="status">
                                                Broker lot shares total {formatQuantity8(brokerLotMismatch.sumShares)} vs. holding total {formatQuantity8(brokerLotMismatch.totalQty)} — click Auto-Split Shares or adjust lots.
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>

                            <div className="inv-form-row">
                                <div className="form-group-inv">
                                    <label>Capital Invested (₱)</label>
                                    <MathNumericInput
                                        value={holdingInvested}
                                        onChange={setHoldingInvested}
                                        placeholder="0.00"
                                        required
                                    />
                                </div>
                                <div className="form-group-inv">
                                    <label>Current Value (₱)</label>
                                    <MathNumericInput
                                        value={holdingCurrentVal}
                                        onChange={setHoldingCurrentVal}
                                        placeholder="Leave blank to match invested"
                                    />
                                </div>
                            </div>

                            <div className="form-group-inv">
                                <label>Quantity / Units (Optional)</label>
                                <MathNumericInput
                                    decimals={8}
                                    currencyPrefix=""
                                    value={holdingQuantity}
                                    onChange={(val) => {
                                        setHoldingQuantity(val);
                                        setHoldingFormError(null);
                                    }}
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

            {/* MODAL 2: LOG / EDIT CAPITAL EVENT (CONTRIBUTION / DIVIDEND / WITHDRAWAL) */}
            <InvestmentLogModal
                isOpen={Boolean(activeLogHolding)}
                userId={user?.uid || ''}
                holding={activeLogHolding}
                editingLog={editingLog}
                accounts={accounts}
                ledgerCategories={ledgerCategories}
                onClose={handleCloseLogModal}
                onSaved={handleLogSaved}
                onCategoryCreated={refreshCategories}
            />

            {/* MODAL 2B: PER-HOLDING EVENT HISTORY */}
            <InvestmentHistoryModal
                isOpen={Boolean(activeHistoryHolding)}
                holding={activeHistoryHolding}
                logs={logs}
                holdings={holdings}
                notice={legacyNotice}
                onDismissNotice={() => setLegacyNotice(null)}
                onClose={() => setHistoryModalHoldingId(null)}
                onLogNew={handleLogNewFromHistory}
                onEditLog={handleEditHistoryLog}
                onDeleteLog={handleDeleteHistoryLog}
            />

            {/* MODAL 2C: DELETE EVENT CONFIRMATION */}
            <InvestmentDeleteConfirmModal
                isOpen={Boolean(deletingHistoryItem)}
                userId={user?.uid || ''}
                item={deletingHistoryItem}
                currentHolding={activeDeleteHolding}
                onClose={handleCloseDeleteModal}
                onDeleted={handleLogDeleted}
            />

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
                            {valuationError && (
                                <div className="inv-form-error" role="alert">
                                    {valuationError}
                                </div>
                            )}
                            <div className="form-group-inv">
                                <label>Previous Book Value</label>
                                <div style={{ fontSize: '1.125rem', color: '#94A3B8', padding: '0.5rem 0' }}>
                                    {formatCurrency(activeHoldingForVal.currentValue)}
                                </div>
                            </div>

                            <div className="form-group-inv">
                                <label>New Market / Book Value (PHP)</label>
                                <MathNumericInput
                                    value={newValuationAmount}
                                    onChange={(val) => {
                                        setNewValuationAmount(val);
                                        setValuationError(null);
                                    }}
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
