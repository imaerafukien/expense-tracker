import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import {
    TrendingUp,
    TrendingDown,
    Plus,
    Tag,
    Edit2,
    Trash2,
    X,
    Wallet,
    Landmark,
    Building
} from 'lucide-react';
import {
    getInvestments,
    addInvestmentHolding,
    updateInvestmentHolding,
    deleteInvestmentHolding,
    getInvestmentCategories,
    addInvestmentCategory,
    deleteInvestmentCategory,
    recordInvestmentLog
} from '../firebase/db';
import { useFinancialData } from '../context/FinancialDataContext';
import type { InvestmentCategory, InvestmentHolding } from '../types/accounting';
import { formatCurrency, formatLocalDateToInput } from '../utils/formatters';
import { buildAccountHierarchy, getLeafAccounts } from '../utils/accountHierarchy';
import { PRIMER_CATEGORY_SWATCHES } from '../utils/categoryColors';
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

export default function InvestmentsPage() {
    const { user } = useAuth();

    // Data State
    const { accounts } = useFinancialData();
    const [holdings, setHoldings] = useState<InvestmentHolding[]>([]);
    const [categories, setCategories] = useState<InvestmentCategory[]>([]);
    const [selectedCategory, setSelectedCategory] = useState<string>('all');
    const [isLoading, setIsLoading] = useState<boolean>(true);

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

    // Form States - Event Log
    const [logType, setLogType] = useState<'contribution' | 'withdrawal' | 'dividend'>('contribution');
    const [logAmount, setLogAmount] = useState('');
    const [logDate, setLogDate] = useState(formatLocalDateToInput());
    const [logAccountId, setLogAccountId] = useState('');
    const [logNote, setLogNote] = useState('');

    // Form States - Valuation
    const [newValuationAmount, setNewValuationAmount] = useState('');

    // Form States - Category Management
    const [newCatName, setNewCatName] = useState('');
    const [newCatColor, setNewCatColor] = useState(COLOR_PRESETS[0]);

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

    // Load Data
    const loadAllData = useCallback(async () => {
        if (!user) return;
        setIsLoading(true);
        try {
            const [hList, cList] = await Promise.all([
                getInvestments(user.uid),
                getInvestmentCategories(user.uid)
            ]);
            setHoldings(hList);
            setCategories(cList);
        } catch (err) {
            console.error('Error loading investments data:', err);
        } finally {
            setIsLoading(false);
        }
    }, [user]);

    useEffect(() => {
        loadAllData();
    }, [loadAllData]);

    // Summary Metrics
    const metrics = useMemo(() => {
        const totalValue = holdings.reduce((sum, h) => sum + (h.currentValue || 0), 0);
        const totalInvested = holdings.reduce((sum, h) => sum + (h.totalInvested || 0), 0);
        const unrealizedPL = totalValue - totalInvested;
        const unrealizedPLPct = totalInvested > 0 ? (unrealizedPL / totalInvested) * 100 : 0;

        return {
            totalValue,
            totalInvested,
            unrealizedPL,
            unrealizedPLPct,
            count: holdings.length,
        };
    }, [holdings]);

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
        setIsHoldingModalOpen(true);
    };

    const handleOpenEditHolding = (h: InvestmentHolding) => {
        setEditingHolding(h);
        setHoldingName(h.name);
        setHoldingCategoryId(h.categoryId);
        setHoldingInstitution(h.institution);
        setHoldingSymbol(h.symbol || '');
        setHoldingQuantity(h.quantity?.toString() || '');
        setHoldingInvested(h.totalInvested.toString());
        setHoldingCurrentVal(h.currentValue.toString());
        setHoldingNotes(h.notes || '');
        setIsHoldingModalOpen(true);
    };

    // Save Holding
    const handleSaveHolding = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !holdingName.trim() || !holdingCategoryId) return;

        const cat = categories.find(c => c.id === holdingCategoryId);
        const investedNum = parseFloat(holdingInvested) || 0;
        const currentValNum = holdingCurrentVal ? parseFloat(holdingCurrentVal) : investedNum;
        const qtyNum = holdingQuantity ? parseFloat(holdingQuantity) : undefined;

        const payload = {
            userId: user.uid,
            name: holdingName.trim(),
            categoryId: holdingCategoryId,
            categoryName: cat?.name || 'Other Assets',
            institution: holdingInstitution.trim() || 'Direct',
            symbol: holdingSymbol.trim().toUpperCase() || undefined,
            quantity: qtyNum,
            totalInvested: investedNum,
            currentValue: currentValNum,
            notes: holdingNotes.trim() || undefined,
        };

        try {
            if (editingHolding && editingHolding.id) {
                await updateInvestmentHolding(user.uid, editingHolding.id, payload);
            } else {
                await addInvestmentHolding(payload);
            }
            setIsHoldingModalOpen(false);
            await loadAllData();
        } catch (err) {
            console.error('Error saving investment holding:', err);
        }
    };

    // Delete Holding
    const handleDeleteHolding = async (h: InvestmentHolding) => {
        if (!user || !h.id) return;
        if (!window.confirm(`Are you sure you want to delete ${h.name}?`)) return;
        try {
            await deleteInvestmentHolding(user.uid, h.id);
            await loadAllData();
        } catch (err) {
            console.error('Error deleting holding:', err);
        }
    };

    // Handlers - Log Event (Contribution / Dividend)
    const handleOpenLogModal = (h: InvestmentHolding) => {
        setActiveHoldingForLog(h);
        setLogType('contribution');
        setLogAmount('');
        setLogDate(formatLocalDateToInput());
        setLogAccountId(getLeafAccounts(accounts)[0]?.id || accounts[0]?.id || '');
        setLogNote('');
        setIsLogModalOpen(true);
    };

    const handleSaveLog = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !activeHoldingForLog?.id || !logAmount) return;

        const amountNum = parseFloat(logAmount);
        if (isNaN(amountNum) || amountNum <= 0) return;

        try {
            const acc = accounts.find(a => a.id === logAccountId);
            await recordInvestmentLog(user.uid, {
                userId: user.uid,
                holdingId: activeHoldingForLog.id,
                holdingName: activeHoldingForLog.name,
                type: logType,
                amount: amountNum,
                sourceAccountId: logAccountId || undefined,
                sourceAccountName: acc?.name,
                date: new Date(`${logDate}T12:00:00`),
                note: logNote.trim() || undefined,
            });
            setIsLogModalOpen(false);
            await loadAllData();
        } catch (err) {
            console.error('Error recording investment log:', err);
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
            await loadAllData();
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
            const updated = await getInvestmentCategories(user.uid);
            setCategories(updated);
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

    const handleDeleteCategory = async (catId: string) => {
        if (!user) return;
        if (!window.confirm('Delete this investment category? Existing holdings will retain their category name.')) return;
        try {
            await deleteInvestmentCategory(user.uid, catId);
            const updated = await getInvestmentCategories(user.uid);
            setCategories(updated);
            if (holdingCategoryId === catId) {
                setHoldingCategoryId(updated[0]?.id || '');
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

                    {/* Summary Metrics */}
                    <div className="investments-metrics-grid">
                        <div className="metric-card">
                            <div className="metric-card-header">
                                <span className="metric-label">Total Portfolio Value</span>
                                <div className="metric-icon-wrap">
                                    <Building size={18} />
                                </div>
                            </div>
                            <div className="metric-val">{formatCurrency(metrics.totalValue)}</div>
                            <div className="metric-sub">
                                <span>{metrics.count} active holding{metrics.count !== 1 ? 's' : ''}</span>
                            </div>
                        </div>

                        <div className="metric-card">
                            <div className="metric-card-header">
                                <span className="metric-label">Capital Invested (Cost Basis)</span>
                                <div className="metric-icon-wrap">
                                    <Wallet size={18} />
                                </div>
                            </div>
                            <div className="metric-val">{formatCurrency(metrics.totalInvested)}</div>
                            <div className="metric-sub">
                                <span>Cumulative capital deposited</span>
                            </div>
                        </div>

                        <div className="metric-card">
                            <div className="metric-card-header">
                                <span className="metric-label">Total Unrealized Gain / Loss</span>
                                <div className={`metric-icon-wrap ${metrics.unrealizedPL >= 0 ? 'success' : 'danger'}`}>
                                    {metrics.unrealizedPL >= 0 ? <TrendingUp size={18} /> : <TrendingDown size={18} />}
                                </div>
                            </div>
                            <div className="metric-val">
                                {metrics.unrealizedPL >= 0 ? '+' : ''}{formatCurrency(metrics.unrealizedPL)}
                            </div>
                            <div className={`metric-sub ${metrics.unrealizedPL >= 0 ? 'positive' : 'negative'}`}>
                                <span>
                                    {metrics.unrealizedPL >= 0 ? '+' : ''}
                                    {metrics.unrealizedPLPct.toFixed(2)}% all-time return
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
                                                    {h.quantity !== undefined && <span>• {h.quantity} units</span>}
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
                            <button className="inv-modal-close" onClick={() => setIsLogModalOpen(false)}>
                                <X size={20} />
                            </button>
                        </div>
                        <form onSubmit={handleSaveLog} className="inv-form">
                            <div className="form-group-inv">
                                <label>Event Type</label>
                                <select
                                    value={logType}
                                    onChange={e => setLogType(e.target.value as 'contribution' | 'withdrawal' | 'dividend')}
                                >
                                    <option value="contribution">Deposit / Capital Contribution (+Invested, +Value)</option>
                                    <option value="dividend">Dividend / Yield Payout (+Cash)</option>
                                    <option value="withdrawal">Capital Withdrawal (-Value)</option>
                                </select>
                            </div>

                            <div className="form-group-inv">
                                <label>Amount (PHP)</label>
                                <input
                                    type="number"
                                    step="0.01"
                                    min="0.01"
                                    value={logAmount}
                                    onChange={e => setLogAmount(e.target.value)}
                                    placeholder="0.00"
                                    required
                                    autoFocus
                                />
                            </div>

                            <div className="inv-form-row">
                                <div className="form-group-inv">
                                    <label>Date</label>
                                    <input
                                        type="date"
                                        value={logDate}
                                        onChange={e => setLogDate(e.target.value)}
                                        required
                                    />
                                </div>
                                <div className="form-group-inv">
                                    <label>
                                        {logType === 'contribution'
                                            ? 'Deduct from Account'
                                            : logType === 'dividend'
                                            ? 'Deposit into Account'
                                            : 'Linked Account (Optional)'}
                                    </label>
                                    <select
                                        value={logAccountId}
                                        onChange={e => setLogAccountId(e.target.value)}
                                    >
                                        <option value="">-- No Account Sync --</option>
                                        {(() => {
                                            const hierarchy = buildAccountHierarchy(accounts.filter(a => a.type !== 'credit'));
                                            return (
                                                <React.Fragment>
                                                    {hierarchy.parentGroups.map(group => (
                                                        <React.Fragment key={group.account.id}>
                                                            <option disabled value="">
                                                                ── {group.account.name} ──
                                                            </option>
                                                            {group.children.map(child => (
                                                                <option key={child.id} value={child.id}>
                                                                    &nbsp;&nbsp;&nbsp;&nbsp;{child.name} ({formatCurrency(child.balance || 0)})
                                                                </option>
                                                            ))}
                                                        </React.Fragment>
                                                    ))}
                                                    {hierarchy.standaloneAccounts.map(a => (
                                                        <option key={a.id} value={a.id}>
                                                            {a.name} ({formatCurrency(a.balance || 0)})
                                                        </option>
                                                    ))}
                                                </React.Fragment>
                                            );
                                        })()}
                                    </select>
                                </div>
                            </div>

                            <div className="form-group-inv">
                                <label>Note / Remarks (Optional)</label>
                                <input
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
                                <button type="submit" className="btn-primary">
                                    Confirm & Record Event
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
                                        <div className="cat-manage-left">
                                            <span
                                                className="cat-dot"
                                                style={{ backgroundColor: cat.color || '#6366F1', width: 12, height: 12 }}
                                            />
                                            <span style={{ fontWeight: 500 }}>{cat.name}</span>
                                        </div>
                                        <button
                                            className="holding-menu-btn"
                                            onClick={() => handleDeleteCategory(cat.id)}
                                            title="Delete category"
                                        >
                                            <Trash2 size={16} />
                                        </button>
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
