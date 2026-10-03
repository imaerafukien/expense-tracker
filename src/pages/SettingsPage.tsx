import { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import {
    addAccount,
    updateAccount,
    deleteAccount,
    addCategory,
    updateCategory,
    deleteCategory,
    type Account,
    type Category
} from '../firebase/db';
import { api, type UsageSummary } from '../services/api';
import { formatCurrency, formatNumber } from '../utils/formatters';
import { validateRequiredText, validatePositiveAmount } from '../utils/validators';
import { Wallet, Tag, Plus, User, Edit2, Trash2, Check, X, Sparkles, RefreshCw, Building2, CornerDownRight, CreditCard, Banknote } from 'lucide-react';
import { buildAccountHierarchy, getLeafAccounts } from '../utils/accountHierarchy';
import {
    buildCategoryTree,
    flattenCategoryTree,
    wouldCreateCycle
} from '../utils/categoryTree';
import { PRIMER_CATEGORY_SWATCHES } from '../utils/categoryColors';
import './SettingsPage.css';

export default function SettingsPage() {
    const { user } = useAuth();
    const { accounts, categories, refreshAccounts, refreshCategories } = useFinancialData();
    const [usage, setUsage] = useState<UsageSummary | null>(null);
    const [isLoadingUsage, setIsLoadingUsage] = useState(false);

    // Form errors
    const [accountError, setAccountError] = useState<string | null>(null);
    const [categoryError, setCategoryError] = useState<string | null>(null);

    // New account form state
    const [newAccountName, setNewAccountName] = useState('');
    const [newAccountType, setNewAccountType] = useState<'bank' | 'wallet' | 'cash' | 'credit'>('bank');
    const [newAccountBalance, setNewAccountBalance] = useState('');
    const [newCreditLimit, setNewCreditLimit] = useState('');
    const [newParentAccountId, setNewParentAccountId] = useState('');
    const [newParentGroupName, setNewParentGroupName] = useState('');

    // Editing account state
    const [editingAccountId, setEditingAccountId] = useState<string | null>(null);
    const [editAccountName, setEditAccountName] = useState('');
    const [editParentAccountId, setEditParentAccountId] = useState<string>('');

    // New category form state
    const [newCategoryName, setNewCategoryName] = useState('');
    const [newCategoryType, setNewCategoryType] = useState<'expense' | 'income'>('expense');
    const [newCategoryParentId, setNewCategoryParentId] = useState<string>('');
    const [newCategoryColor, setNewCategoryColor] = useState<string>('#58A6FF');

    // Editing category state
    const [editingCategoryId, setEditingCategoryId] = useState<string | null>(null);
    const [editCategoryName, setEditCategoryName] = useState('');
    const [editCategoryParentId, setEditCategoryParentId] = useState<string>('');
    const [editCategoryColor, setEditCategoryColor] = useState<string>('#58A6FF');

    const loadUsage = useCallback(async () => {
        if (!user) return;
        setIsLoadingUsage(true);
        try {
            const res = await api.getUsage(user);
            setUsage(res.summary);
        } catch (err) {
            console.error('Error loading usage stats:', err);
        } finally {
            setIsLoadingUsage(false);
        }
    }, [user]);

    useEffect(() => {
        if (user) {
            loadUsage();
        }
    }, [user, loadUsage]);

    const handleAddAccount = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) return;
        setAccountError(null);

        const nameCheck = validateRequiredText(newAccountName, 'Account name', 2, 50);
        if (!nameCheck.isValid || !nameCheck.sanitizedText) {
            setAccountError(nameCheck.error || 'Please enter an account name.');
            return;
        }

        let targetParentId: string | undefined = newParentAccountId || undefined;

        // If user is creating a new parent account group inline
        if (newParentAccountId === '__NEW__') {
            const parentNameCheck = validateRequiredText(newParentGroupName, 'Account Group name', 2, 50);
            if (!parentNameCheck.isValid || !parentNameCheck.sanitizedText) {
                setAccountError(parentNameCheck.error || 'Please enter a valid group name.');
                return;
            }

            // Check if account group with this name already exists as a root account
            const existingParent = accounts.find(
                a => !a.parentAccountId && a.name.toLowerCase() === parentNameCheck.sanitizedText!.toLowerCase()
            );

            if (existingParent?.id) {
                targetParentId = existingParent.id;
            } else {
                targetParentId = await addAccount({
                    userId: user.uid,
                    name: parentNameCheck.sanitizedText,
                    type: newAccountType,
                    balance: 0,
                    color: newAccountType === 'credit' ? '#EF4444' : '#3B82F6'
                });
            }
        }

        // Check for duplicate account name under the same parent / level
        const isDuplicate = accounts.some(a => {
            if (a.name.toLowerCase() !== nameCheck.sanitizedText!.toLowerCase()) return false;
            if (targetParentId) {
                return a.parentAccountId === targetParentId;
            }
            return !a.parentAccountId;
        });

        if (isDuplicate) {
            setAccountError('An account with this name already exists in this account group or category.');
            return;
        }

        let initialBalance = 0;
        if (newAccountBalance.trim()) {
            const parsed = parseFloat(newAccountBalance);
            if (isNaN(parsed)) {
                setAccountError('Opening balance must be a valid number.');
                return;
            }
            initialBalance = Math.round(parsed * 100) / 100;
        }

        let creditLimit: number | undefined = undefined;
        if (newAccountType === 'credit' && newCreditLimit.trim()) {
            const limitCheck = validatePositiveAmount(newCreditLimit, 'Credit limit');
            if (!limitCheck.isValid) {
                setAccountError(limitCheck.error || 'Please enter a valid credit limit.');
                return;
            }
            creditLimit = limitCheck.parsedAmount;
        }

        await addAccount({
            userId: user.uid,
            name: nameCheck.sanitizedText,
            type: newAccountType,
            balance: initialBalance,
            creditLimit,
            parentAccountId: targetParentId,
            color: newAccountType === 'credit' ? '#EF4444' : '#3B82F6'
        });

        setNewAccountName('');
        setNewAccountBalance('');
        setNewCreditLimit('');
        setNewParentAccountId('');
        setNewParentGroupName('');
        setAccountError(null);
        await refreshAccounts();
    };

    const handleSaveAccountEdit = async (accountId: string) => {
        if (!user || !editAccountName.trim()) return;
        try {
            await updateAccount(user.uid, accountId, {
                name: editAccountName.trim(),
                parentAccountId: editParentAccountId || null
            });
            setEditingAccountId(null);
            await refreshAccounts();
        } catch (err) {
            console.error('Error updating account:', err);
        }
    };

    const handleDeleteAccount = async (accountId: string) => {
        if (!user) return;
        try {
            const { collection: col, query: q, where, getDocs, limit } = await import('firebase/firestore');
            const { db: firestoreDb } = await import('../firebase/config');

            // 1. If this account is a parent group with sub-accounts, check all sub-accounts first
            const childAccounts = accounts.filter(a => a.parentAccountId === accountId);
            if (childAccounts.length > 0) {
                for (const child of childAccounts) {
                    if (!child.id) continue;
                    const txQuery = q(
                        col(firestoreDb, 'users', user.uid, 'transactions'),
                        where('accountId', '==', child.id),
                        limit(1)
                    );
                    const txSnap = await getDocs(txQuery);
                    if (!txSnap.empty) {
                        const parentName = accounts.find(a => a.id === accountId)?.name || 'this account group';
                        alert(
                            `Cannot delete "${parentName}" because its sub-account "${child.name}" has existing transactions. ` +
                            `Please reassign or delete those transactions first.`
                        );
                        return;
                    }
                }

                const parentName = accounts.find(a => a.id === accountId)?.name || 'this account group';
                if (!window.confirm(`Are you sure you want to delete "${parentName}" and all ${childAccounts.length} of its sub-accounts (${childAccounts.map(c => c.name).join(', ')})?`)) {
                    return;
                }

                // Delete all children first, then parent
                for (const child of childAccounts) {
                    if (child.id) await deleteAccount(user.uid, child.id);
                }
                await deleteAccount(user.uid, accountId);
                await refreshAccounts();
                return;
            }

            // 2. Standalone or child account referential integrity check
            if (!window.confirm('Are you sure you want to delete this account?')) return;
            const txQuery = q(
                col(firestoreDb, 'users', user.uid, 'transactions'),
                where('accountId', '==', accountId),
                limit(1)
            );
            const txSnap = await getDocs(txQuery);
            if (!txSnap.empty) {
                const accountName = accounts.find(a => a.id === accountId)?.name || 'this account';
                alert(
                    `Cannot delete "${accountName}" because existing transactions reference it. ` +
                    `Please reassign or delete those transactions first.`
                );
                return;
            }

            await deleteAccount(user.uid, accountId);
            await refreshAccounts();
        } catch (err) {
            console.error('Error deleting account:', err);
        }
    };

    const handleAddCategory = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) return;
        setCategoryError(null);

        const catCheck = validateRequiredText(newCategoryName, 'Category name', 2, 50);
        if (!catCheck.isValid || !catCheck.sanitizedText) {
            setCategoryError(catCheck.error || 'Please enter a category name.');
            return;
        }

        if (categories.some(c => c.name.toLowerCase() === catCheck.sanitizedText!.toLowerCase() && c.type === newCategoryType)) {
            setCategoryError('A category with this name already exists.');
            return;
        }

        await addCategory({
            userId: user.uid,
            name: catCheck.sanitizedText,
            type: newCategoryType,
            parentCategoryId: newCategoryParentId || null,
            color: newCategoryColor
        });

        setNewCategoryName('');
        setNewCategoryParentId('');
        setCategoryError(null);
        await refreshCategories();
    };

    const handleSaveCategoryEdit = async (categoryId: string) => {
        if (!user || !editCategoryName.trim()) return;
        const targetParentId = editCategoryParentId || null;
        if (targetParentId && wouldCreateCycle(categories, categoryId, targetParentId)) {
            alert('Cannot set this parent: it would create a circular dependency loop.');
            return;
        }
        try {
            await updateCategory(user.uid, categoryId, {
                name: editCategoryName.trim(),
                parentCategoryId: targetParentId,
                color: editCategoryColor
            });
            setEditingCategoryId(null);
            setEditCategoryParentId('');
            await refreshCategories();
        } catch (err) {
            console.error('Error updating category:', err);
        }
    };

    const handleDeleteCategory = async (categoryId: string) => {
        if (!user) return;
        try {
            const { collection: col, query: q, where, getDocs, limit } = await import('firebase/firestore');
            const { db: firestoreDb } = await import('../firebase/config');

            const categoryToDelete = categories.find(c => c.id === categoryId);
            const categoryName = categoryToDelete?.name || 'this category';

            // Referential integrity check: check if existing transactions reference this category
            const txQuery = q(
                col(firestoreDb, 'users', user.uid, 'transactions'),
                where('categoryId', '==', categoryId),
                limit(1)
            );
            const txSnap = await getDocs(txQuery);
            if (!txSnap.empty) {
                alert(
                    `Cannot delete "${categoryName}" because existing transactions reference it. ` +
                    `Please reassign or delete those transactions first.`
                );
                return;
            }

            // Find direct children and the parent (grandparent of children) to re-parent to
            const directChildren = categories.filter(c => c.parentCategoryId === categoryId);
            const targetParentId = categoryToDelete?.parentCategoryId || null;
            const grandparent = targetParentId ? categories.find(c => c.id === targetParentId) : null;

            let confirmMsg = `Are you sure you want to delete "${categoryName}"?`;
            if (directChildren.length > 0) {
                if (grandparent) {
                    confirmMsg = `Are you sure you want to delete "${categoryName}"? Its ${directChildren.length} sub-category(ies) (${directChildren.map(c => c.name).join(', ')}) will be moved under "${grandparent.name}".`;
                } else {
                    confirmMsg = `Are you sure you want to delete "${categoryName}"? Its ${directChildren.length} sub-category(ies) (${directChildren.map(c => c.name).join(', ')}) will become top-level categories.`;
                }
            }

            if (!window.confirm(confirmMsg)) return;

            await deleteCategory(user.uid, categoryId, targetParentId);
            await refreshCategories();
        } catch (err) {
            console.error('Error deleting category:', err);
        }
    };

    const getAccountTypeIcon = (type: string, size = 16, style?: React.CSSProperties) => {
        switch (type) {
            case 'wallet':
                return <Wallet size={size} style={style || { color: '#10B981' }} />;
            case 'credit':
                return <CreditCard size={size} style={style || { color: '#EF4444' }} />;
            case 'cash':
                return <Banknote size={size} style={style || { color: '#F59E0B' }} />;
            case 'bank':
            default:
                return <Building2 size={size} style={style || { color: 'var(--accent-primary)' }} />;
        }
    };

    const potentialAccountParents = accounts.filter(a => !a.parentAccountId);
    const assetAccounts = accounts.filter(a => a.type !== 'credit');
    const assetHierarchy = buildAccountHierarchy(assetAccounts, accounts);
    const totalAssetBalance = getLeafAccounts(assetAccounts, accounts).reduce((sum, a) => sum + (a.balance || 0), 0);
    const liabilityAccounts = accounts.filter(a => a.type === 'credit');
    const liabilityHierarchy = buildAccountHierarchy(liabilityAccounts, accounts);
    const totalLiabilityDebt = getLeafAccounts(liabilityAccounts, accounts).reduce((sum, a) => sum + Math.abs(a.balance || 0), 0);

    const expenseCategoryTree = buildCategoryTree(categories.filter(c => c.type === 'expense'));
    const flattenedExpenseCategories = flattenCategoryTree(expenseCategoryTree);
    const incomeCategoryTree = buildCategoryTree(categories.filter(c => c.type === 'income'));
    const flattenedIncomeCategories = flattenCategoryTree(incomeCategoryTree);

    return (
        <div className="app-container">
            <Sidebar />
            <div className="main-wrapper">
                <Topbar />
                <main className="dashboard-content">
                    <div className="page-header">
                        <div>
                            <h1>Settings & Preferences</h1>
                            <p className="text-muted">Manage your accounts, categories, and AI quotas.</p>
                        </div>
                    </div>

                    <div className="settings-grid">
                        {/* Profile Info */}
                        <div className="settings-panel">
                            <h3>
                                <User size={18} /> Profile Details
                            </h3>
                            <p style={{ margin: '0.4rem 0', color: 'var(--fg-muted)' }}><strong>Name:</strong> {user?.displayName || 'User'}</p>
                            <p style={{ margin: '0.4rem 0', color: 'var(--fg-muted)' }}><strong>Email:</strong> {user?.email || 'N/A'}</p>
                            <p style={{ margin: '0.4rem 0', color: 'var(--fg-muted)' }}><strong>Default Currency:</strong> Philippine Peso (₱ PHP)</p>
                            <p style={{ margin: '0.4rem 0', color: 'var(--fg-muted)' }}><strong>User ID:</strong> <code style={{ fontSize: '0.8rem', color: 'var(--accent-fg)' }}>{user?.uid}</code></p>
                        </div>

                        {/* Custom Accounts */}
                        <div className="settings-panel">
                            <h3>
                                <Wallet size={18} /> My Accounts & Wallets
                            </h3>

                            <form onSubmit={handleAddAccount} style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginBottom: '1.25rem' }}>
                                {accountError && (
                                    <div style={{
                                        padding: '8px 12px',
                                        background: 'rgba(239, 68, 68, 0.12)',
                                        border: '1px solid rgba(239, 68, 68, 0.35)',
                                        borderRadius: '8px',
                                        color: '#fca5a5',
                                        fontSize: '0.82rem'
                                    }}>
                                        {accountError}
                                    </div>
                                )}
                                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                                    <input
                                        type="text"
                                        placeholder={newParentAccountId && newParentAccountId !== '__NEW__' ? "Sub-account name (e.g. GSave, UpSave, Rewards Card)" : "Account name (e.g. BPI, CIMB, GCash)"}
                                        value={newAccountName}
                                        onChange={(e) => {
                                            setNewAccountName(e.target.value);
                                            if (accountError) setAccountError(null);
                                        }}
                                        required
                                        style={{ flex: '2 1 180px' }}
                                    />
                                    <select
                                        value={newAccountType}
                                        onChange={(e) => setNewAccountType(e.target.value as Account['type'])}
                                        style={{ flex: '1 1 110px' }}
                                    >
                                        <option value="bank">Bank</option>
                                        <option value="wallet">Wallet</option>
                                        <option value="cash">Cash</option>
                                        <option value="credit">Credit Card</option>
                                    </select>
                                </div>

                                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                                    <select
                                        value={newParentAccountId}
                                        onChange={(e) => {
                                            setNewParentAccountId(e.target.value);
                                            if (accountError) setAccountError(null);
                                        }}
                                        style={{ flex: '1 1 180px' }}
                                    >
                                        <option value="">── Standalone (No Parent Group) ──</option>
                                        {potentialAccountParents.map(p => (
                                            <option key={p.id} value={p.id}>Under Group: {p.name} ({p.type})</option>
                                        ))}
                                        <option value="__NEW__">+ New Account Group...</option>
                                    </select>
                                    {newParentAccountId === '__NEW__' && (
                                        <input
                                            type="text"
                                            placeholder={
                                                newAccountType === 'bank' ? "New Group Name (e.g. BPI, CIMB, Tonik)" :
                                                newAccountType === 'wallet' ? "New Group Name (e.g. GCash, Maya, PayPal)" :
                                                newAccountType === 'credit' ? "New Group Name (e.g. BPI Credit, Citi, UnionBank)" :
                                                "New Group Name (e.g. Cash Envelopes)"
                                            }
                                            value={newParentGroupName}
                                            onChange={(e) => setNewParentGroupName(e.target.value)}
                                            style={{ flex: '1 1 180px' }}
                                            required
                                        />
                                    )}
                                </div>

                                <div style={{ display: 'flex', gap: '0.5rem' }}>
                                    <input
                                        type="number"
                                        step="0.01"
                                        placeholder={newAccountType === 'credit' ? "Current Debt Owed (₱)" : "Opening Balance (₱)"}
                                        value={newAccountBalance}
                                        onChange={(e) => {
                                            setNewAccountBalance(e.target.value);
                                            if (accountError) setAccountError(null);
                                        }}
                                        style={{ flex: 1 }}
                                    />
                                    {newAccountType === 'credit' ? (
                                        <input
                                            type="number"
                                            step="1000"
                                            placeholder="Credit Limit (₱)"
                                            value={newCreditLimit}
                                            onChange={(e) => {
                                                setNewCreditLimit(e.target.value);
                                                if (accountError) setAccountError(null);
                                            }}
                                            style={{ flex: 1 }}
                                        />
                                    ) : (
                                        <button type="submit" className="btn-primary" style={{ flex: 1, whiteSpace: 'nowrap', padding: '0.5rem 1rem' }}>
                                            <Plus size={16} /> Add Account
                                        </button>
                                    )}
                                </div>
                                {newAccountType === 'credit' && (
                                    <button type="submit" className="btn-primary flex-center" style={{ width: '100%', padding: '0.5rem 1rem' }}>
                                        <Plus size={16} /> Add Account
                                    </button>
                                )}
                            </form>

                            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', maxHeight: '420px', overflowY: 'auto' }}>
                                {/* Hierarchy Group 1: Liquid Assets */}
                                <div>
                                    <div className="settings-section-header">
                                        <span className="settings-section-title">
                                            Assets ({assetHierarchy.transactableAccounts.length})
                                        </span>
                                        <span className="settings-section-total">
                                            Total: <span>{formatCurrency(totalAssetBalance)}</span>
                                        </span>
                                    </div>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                                        {/* 1. Parent Account Groups with sub-accounts */}
                                        {assetHierarchy.parentGroups.map(group => (
                                            <div key={group.account.id} style={{ background: 'rgba(255,255,255,0.02)', borderRadius: '0.6rem', border: '1px solid rgba(255,255,255,0.06)', overflow: 'hidden' }}>
                                                {/* Parent Group Header */}
                                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.55rem 0.75rem', background: 'rgba(255,255,255,0.04)', borderBottom: '1px solid rgba(255,255,255,0.04)', gap: '0.75rem' }}>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0, flex: 1 }}>
                                                        {getAccountTypeIcon(group.account.type)}
                                                        {editingAccountId === group.account.id ? (
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flex: 1 }}>
                                                                <input
                                                                    type="text"
                                                                    value={editAccountName}
                                                                    onChange={(e) => setEditAccountName(e.target.value)}
                                                                    autoFocus
                                                                    style={{ padding: '0.2rem 0.4rem', fontSize: '0.85rem', flex: 1 }}
                                                                />
                                                                <button
                                                                    onClick={() => group.account.id && handleSaveAccountEdit(group.account.id)}
                                                                    style={{ color: 'var(--success)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                    title="Save"
                                                                >
                                                                    <Check size={16} />
                                                                </button>
                                                                <button
                                                                    onClick={() => setEditingAccountId(null)}
                                                                    style={{ color: 'var(--text-muted)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                    title="Cancel"
                                                                >
                                                                    <X size={16} />
                                                                </button>
                                                            </div>
                                                        ) : (
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap', minWidth: 0 }}>
                                                                <span style={{ fontWeight: 600, fontSize: '0.88rem', color: 'var(--fg-default, #f0f6fc)', wordBreak: 'break-word' }} title={group.account.name}>
                                                                    {group.account.name}
                                                                </span>
                                                                <span className="settings-chip settings-chip-mono">
                                                                    {group.children.length} sub-account{group.children.length > 1 ? 's' : ''}
                                                                </span>
                                                            </div>
                                                        )}
                                                    </div>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
                                                        <span style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--fg-default, #f0f6fc)', fontFamily: 'var(--font-mono, monospace)' }}>
                                                            {formatCurrency(group.totalBalance)}
                                                        </span>
                                                        <div style={{ display: 'flex', gap: '0.2rem' }}>
                                                            {editingAccountId !== group.account.id && (
                                                                <button
                                                                    onClick={() => {
                                                                        setEditingAccountId(group.account.id || null);
                                                                        setEditAccountName(group.account.name);
                                                                        setEditParentAccountId('');
                                                                    }}
                                                                    style={{ color: 'var(--text-muted)', padding: '3px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                    title="Rename Account Group"
                                                                >
                                                                    <Edit2 size={13} />
                                                                </button>
                                                            )}
                                                            <button
                                                                onClick={() => group.account.id && handleDeleteAccount(group.account.id)}
                                                                style={{ color: 'var(--danger)', padding: '3px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                title="Delete Group and all sub-accounts"
                                                            >
                                                                <Trash2 size={13} />
                                                            </button>
                                                        </div>
                                                    </div>
                                                </div>

                                                {/* Sub-Accounts List */}
                                                <div style={{ display: 'flex', flexDirection: 'column', padding: '0.25rem 0.5rem 0.4rem 0.5rem', gap: '0.25rem' }}>
                                                    {group.children.map(child => (
                                                        <div
                                                            key={child.id}
                                                            style={{
                                                                display: 'flex',
                                                                alignItems: 'center',
                                                                justifyContent: 'space-between',
                                                                padding: '0.4rem 0.6rem 0.4rem 1.4rem',
                                                                borderRadius: '0.4rem',
                                                                background: 'rgba(255,255,255,0.02)',
                                                                fontSize: '0.85rem',
                                                                position: 'relative'
                                                            }}
                                                        >
                                                            <div style={{ position: 'absolute', left: '0.45rem', top: '50%', transform: 'translateY(-50%)', color: 'rgba(255,255,255,0.2)' }}>
                                                                <CornerDownRight size={13} />
                                                            </div>
                                                            {editingAccountId === child.id ? (
                                                                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', width: '100%' }}>
                                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                                        <input
                                                                            type="text"
                                                                            value={editAccountName}
                                                                            onChange={(e) => setEditAccountName(e.target.value)}
                                                                            autoFocus
                                                                            style={{ flex: 1, padding: '0.2rem 0.4rem', fontSize: '0.8rem' }}
                                                                        />
                                                                        <button
                                                                            onClick={() => child.id && handleSaveAccountEdit(child.id)}
                                                                            style={{ color: 'var(--success)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                            title="Save"
                                                                        >
                                                                            <Check size={16} />
                                                                        </button>
                                                                        <button
                                                                            onClick={() => setEditingAccountId(null)}
                                                                            style={{ color: 'var(--text-muted)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                            title="Cancel"
                                                                        >
                                                                            <X size={16} />
                                                                        </button>
                                                                    </div>
                                                                    <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                                                                        <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Group:</span>
                                                                        <select
                                                                            value={editParentAccountId}
                                                                            onChange={(e) => setEditParentAccountId(e.target.value)}
                                                                            style={{ fontSize: '0.75rem', padding: '0.2rem', flex: 1 }}
                                                                        >
                                                                            <option value="">── None (Make Standalone) ──</option>
                                                                            {potentialAccountParents.filter(p => p.id !== child.id).map(p => (
                                                                                <option key={p.id} value={p.id}>{p.name} ({p.type})</option>
                                                                            ))}
                                                                        </select>
                                                                    </div>
                                                                </div>
                                                            ) : (
                                                                <>
                                                                    <div>
                                                                        <span style={{ fontWeight: 500 }}>{child.name}</span>
                                                                        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                                                                            {child.type.toUpperCase()} • {formatCurrency(child.balance || 0)}
                                                                        </div>
                                                                    </div>
                                                                    <div style={{ display: 'flex', gap: '0.2rem' }}>
                                                                        <button
                                                                            onClick={() => {
                                                                                setEditingAccountId(child.id || null);
                                                                                setEditAccountName(child.name);
                                                                                setEditParentAccountId(child.parentAccountId || '');
                                                                            }}
                                                                            style={{ color: 'var(--text-muted)', padding: '3px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                            title="Edit"
                                                                        >
                                                                            <Edit2 size={13} />
                                                                        </button>
                                                                        <button
                                                                            onClick={() => child.id && handleDeleteAccount(child.id)}
                                                                            style={{ color: 'var(--danger)', padding: '3px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                            title="Delete"
                                                                        >
                                                                            <Trash2 size={13} />
                                                                        </button>
                                                                    </div>
                                                                </>
                                                            )}
                                                        </div>
                                                    ))}
                                                </div>
                                            </div>
                                        ))}

                                        {/* 2. Standalone Accounts */}
                                        {assetHierarchy.standaloneAccounts.map(acc => (
                                            <div key={acc.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.5rem 0.75rem', background: 'rgba(255,255,255,0.03)', borderRadius: '0.5rem', fontSize: '0.9rem' }}>
                                                {editingAccountId === acc.id ? (
                                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', width: '100%' }}>
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                            <input
                                                                type="text"
                                                                value={editAccountName}
                                                                onChange={(e) => setEditAccountName(e.target.value)}
                                                                autoFocus
                                                                style={{ flex: 1, padding: '0.2rem 0.4rem', fontSize: '0.8rem' }}
                                                            />
                                                            <button
                                                                onClick={() => acc.id && handleSaveAccountEdit(acc.id)}
                                                                style={{ color: 'var(--success)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                title="Save"
                                                            >
                                                                <Check size={16} />
                                                            </button>
                                                            <button
                                                                onClick={() => setEditingAccountId(null)}
                                                                style={{ color: 'var(--text-muted)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                title="Cancel"
                                                            >
                                                                <X size={16} />
                                                            </button>
                                                        </div>
                                                        <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                                                            <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Group:</span>
                                                            <select
                                                                value={editParentAccountId}
                                                                onChange={(e) => setEditParentAccountId(e.target.value)}
                                                                style={{ fontSize: '0.75rem', padding: '0.2rem', flex: 1 }}
                                                            >
                                                                <option value="">── None (Standalone) ──</option>
                                                                {potentialAccountParents.filter(p => p.id !== acc.id).map(p => (
                                                                    <option key={p.id} value={p.id}>{p.name} ({p.type})</option>
                                                                ))}
                                                            </select>
                                                        </div>
                                                    </div>
                                                ) : (
                                                    <>
                                                        <div>
                                                            <span style={{ fontWeight: 500 }}>{acc.name}</span>
                                                            <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                                                                {acc.type.toUpperCase()} • {formatCurrency(acc.balance || 0)}
                                                            </div>
                                                        </div>
                                                        <div style={{ display: 'flex', gap: '0.25rem' }}>
                                                            <button
                                                                onClick={() => {
                                                                    setEditingAccountId(acc.id || null);
                                                                    setEditAccountName(acc.name);
                                                                    setEditParentAccountId(acc.parentAccountId || '');
                                                                }}
                                                                style={{ color: 'var(--text-muted)', padding: '4px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                title="Edit"
                                                            >
                                                                <Edit2 size={14} />
                                                            </button>
                                                            <button
                                                                onClick={() => acc.id && handleDeleteAccount(acc.id)}
                                                                style={{ color: 'var(--danger)', padding: '4px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                title="Delete account"
                                                            >
                                                                <Trash2 size={14} />
                                                            </button>
                                                        </div>
                                                    </>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                </div>

                                {/* Hierarchy Group 2: Liabilities */}
                                <div>
                                    <div className="settings-section-header">
                                        <span className="settings-section-title">
                                            Liabilities ({liabilityHierarchy.transactableAccounts.length})
                                        </span>
                                        <span className="settings-section-total">
                                            Total Debt: <span style={{ color: 'var(--danger-fg, #ff7b72)' }}>{formatCurrency(totalLiabilityDebt)}</span>
                                        </span>
                                    </div>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                                        {/* 1. Parent Groups for Liabilities */}
                                        {liabilityHierarchy.parentGroups.map(group => (
                                            <div key={group.account.id} style={{ background: 'rgba(255,255,255,0.02)', borderRadius: '0.6rem', border: '1px solid rgba(255,255,255,0.06)', overflow: 'hidden' }}>
                                                {/* Parent Group Header */}
                                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.55rem 0.75rem', background: 'rgba(255,255,255,0.04)', borderBottom: '1px solid rgba(255,255,255,0.04)', gap: '0.75rem' }}>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0, flex: 1 }}>
                                                        <CreditCard size={16} style={{ color: 'var(--danger-fg, #ff7b72)', flexShrink: 0 }} />
                                                        {editingAccountId === group.account.id ? (
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flex: 1 }}>
                                                                <input
                                                                    type="text"
                                                                    value={editAccountName}
                                                                    onChange={(e) => setEditAccountName(e.target.value)}
                                                                    autoFocus
                                                                    style={{ padding: '0.2rem 0.4rem', fontSize: '0.85rem', flex: 1 }}
                                                                />
                                                                <button
                                                                    onClick={() => group.account.id && handleSaveAccountEdit(group.account.id)}
                                                                    style={{ color: 'var(--success)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                    title="Save"
                                                                >
                                                                    <Check size={16} />
                                                                </button>
                                                                <button
                                                                    onClick={() => setEditingAccountId(null)}
                                                                    style={{ color: 'var(--text-muted)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                    title="Cancel"
                                                                >
                                                                    <X size={16} />
                                                                </button>
                                                            </div>
                                                        ) : (
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap', minWidth: 0 }}>
                                                                <span style={{ fontWeight: 600, fontSize: '0.88rem', color: 'var(--fg-default, #f0f6fc)', wordBreak: 'break-word' }} title={group.account.name}>
                                                                    {group.account.name}
                                                                </span>
                                                                <span className="settings-chip settings-chip-mono">
                                                                    {group.children.length} card{group.children.length > 1 ? 's' : ''}
                                                                </span>
                                                            </div>
                                                        )}
                                                    </div>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
                                                        <span style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--danger-fg, #ff7b72)', fontFamily: 'var(--font-mono, monospace)' }}>
                                                            {formatCurrency(group.totalBalance)} Owed
                                                        </span>
                                                        <div style={{ display: 'flex', gap: '0.2rem' }}>
                                                            {editingAccountId !== group.account.id && (
                                                                <button
                                                                    onClick={() => {
                                                                        setEditingAccountId(group.account.id || null);
                                                                        setEditAccountName(group.account.name);
                                                                        setEditParentAccountId('');
                                                                    }}
                                                                    style={{ color: 'var(--text-muted)', padding: '3px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                    title="Rename Group"
                                                                >
                                                                    <Edit2 size={13} />
                                                                </button>
                                                            )}
                                                            <button
                                                                onClick={() => group.account.id && handleDeleteAccount(group.account.id)}
                                                                style={{ color: 'var(--danger)', padding: '3px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                title="Delete Group and all sub-accounts"
                                                            >
                                                                <Trash2 size={13} />
                                                            </button>
                                                        </div>
                                                    </div>
                                                </div>

                                                {/* Sub-Cards List */}
                                                <div style={{ display: 'flex', flexDirection: 'column', padding: '0.25rem 0.5rem 0.4rem 0.5rem', gap: '0.25rem' }}>
                                                    {group.children.map(child => (
                                                        <div
                                                            key={child.id}
                                                            style={{
                                                                display: 'flex',
                                                                alignItems: 'center',
                                                                justifyContent: 'space-between',
                                                                padding: '0.4rem 0.6rem 0.4rem 1.4rem',
                                                                borderRadius: '0.4rem',
                                                                background: 'rgba(255,255,255,0.02)',
                                                                fontSize: '0.85rem',
                                                                position: 'relative'
                                                            }}
                                                        >
                                                            <div style={{ position: 'absolute', left: '0.45rem', top: '50%', transform: 'translateY(-50%)', color: 'rgba(255,255,255,0.2)' }}>
                                                                <CornerDownRight size={13} />
                                                            </div>
                                                            {editingAccountId === child.id ? (
                                                                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', width: '100%' }}>
                                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                                        <input
                                                                            type="text"
                                                                            value={editAccountName}
                                                                            onChange={(e) => setEditAccountName(e.target.value)}
                                                                            autoFocus
                                                                            style={{ flex: 1, padding: '0.2rem 0.4rem', fontSize: '0.8rem' }}
                                                                        />
                                                                        <button
                                                                            onClick={() => child.id && handleSaveAccountEdit(child.id)}
                                                                            style={{ color: 'var(--success)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                            title="Save"
                                                                        >
                                                                            <Check size={16} />
                                                                        </button>
                                                                        <button
                                                                            onClick={() => setEditingAccountId(null)}
                                                                            style={{ color: 'var(--text-muted)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                            title="Cancel"
                                                                        >
                                                                            <X size={16} />
                                                                        </button>
                                                                    </div>
                                                                    <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                                                                        <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Group:</span>
                                                                        <select
                                                                            value={editParentAccountId}
                                                                            onChange={(e) => setEditParentAccountId(e.target.value)}
                                                                            style={{ fontSize: '0.75rem', padding: '0.2rem', flex: 1 }}
                                                                        >
                                                                            <option value="">── None (Make Standalone) ──</option>
                                                                            {potentialAccountParents.filter(p => p.id !== child.id).map(p => (
                                                                                <option key={p.id} value={p.id}>{p.name} ({p.type})</option>
                                                                            ))}
                                                                        </select>
                                                                    </div>
                                                                </div>
                                                            ) : (
                                                                <>
                                                                    <div>
                                                                        <span style={{ fontWeight: 500 }}>{child.name}</span>
                                                                        <div style={{ fontSize: '0.72rem', color: '#f87171' }}>
                                                                            CREDIT CARD • {formatCurrency(child.balance || 0)} Owed
                                                                            {child.creditLimit ? ` • Limit: ${formatCurrency(child.creditLimit, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}` : ''}
                                                                        </div>
                                                                    </div>
                                                                    <div style={{ display: 'flex', gap: '0.2rem' }}>
                                                                        <button
                                                                            onClick={() => {
                                                                                setEditingAccountId(child.id || null);
                                                                                setEditAccountName(child.name);
                                                                                setEditParentAccountId(child.parentAccountId || '');
                                                                            }}
                                                                            style={{ color: 'var(--text-muted)', padding: '3px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                            title="Edit"
                                                                        >
                                                                            <Edit2 size={13} />
                                                                        </button>
                                                                        <button
                                                                            onClick={() => child.id && handleDeleteAccount(child.id)}
                                                                            style={{ color: 'var(--danger)', padding: '3px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                            title="Delete"
                                                                        >
                                                                            <Trash2 size={13} />
                                                                        </button>
                                                                    </div>
                                                                </>
                                                            )}
                                                        </div>
                                                    ))}
                                                </div>
                                            </div>
                                        ))}

                                        {/* 2. Standalone Liabilities */}
                                        {liabilityHierarchy.standaloneAccounts.map(acc => (
                                            <div key={acc.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.5rem 0.75rem', background: 'rgba(255,255,255,0.03)', borderRadius: '0.5rem', fontSize: '0.9rem' }}>
                                                {editingAccountId === acc.id ? (
                                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', width: '100%' }}>
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                            <input
                                                                type="text"
                                                                value={editAccountName}
                                                                onChange={(e) => setEditAccountName(e.target.value)}
                                                                autoFocus
                                                                style={{ flex: 1, padding: '0.2rem 0.4rem', fontSize: '0.8rem' }}
                                                            />
                                                            <button
                                                                onClick={() => acc.id && handleSaveAccountEdit(acc.id)}
                                                                style={{ color: 'var(--success)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                title="Save"
                                                            >
                                                                <Check size={16} />
                                                            </button>
                                                            <button
                                                                onClick={() => setEditingAccountId(null)}
                                                                style={{ color: 'var(--text-muted)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                title="Cancel"
                                                            >
                                                                <X size={16} />
                                                            </button>
                                                        </div>
                                                        <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                                                            <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Group:</span>
                                                            <select
                                                                value={editParentAccountId}
                                                                onChange={(e) => setEditParentAccountId(e.target.value)}
                                                                style={{ fontSize: '0.75rem', padding: '0.2rem', flex: 1 }}
                                                            >
                                                                <option value="">── None (Standalone) ──</option>
                                                                {potentialAccountParents.filter(p => p.id !== acc.id).map(p => (
                                                                    <option key={p.id} value={p.id}>{p.name} ({p.type})</option>
                                                                ))}
                                                            </select>
                                                        </div>
                                                    </div>
                                                ) : (
                                                    <>
                                                        <div>
                                                            <span style={{ fontWeight: 500 }}>{acc.name}</span>
                                                            <div style={{ fontSize: '0.75rem', color: '#f87171' }}>
                                                                CREDIT CARD LIABILITY • {formatCurrency(acc.balance || 0)} Owed
                                                                {acc.creditLimit ? ` • Limit: ${formatCurrency(acc.creditLimit, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}` : ''}
                                                            </div>
                                                        </div>
                                                        <div style={{ display: 'flex', gap: '0.25rem' }}>
                                                            <button
                                                                onClick={() => {
                                                                    setEditingAccountId(acc.id || null);
                                                                    setEditAccountName(acc.name);
                                                                    setEditParentAccountId(acc.parentAccountId || '');
                                                                }}
                                                                style={{ color: 'var(--text-muted)', padding: '4px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                title="Edit name"
                                                            >
                                                                <Edit2 size={14} />
                                                            </button>
                                                            <button
                                                                onClick={() => acc.id && handleDeleteAccount(acc.id)}
                                                                style={{ color: 'var(--danger)', padding: '4px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                title="Delete account"
                                                            >
                                                                <Trash2 size={14} />
                                                            </button>
                                                        </div>
                                                    </>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            </div>
                        </div>

                        {/* Custom Categories */}
                        <div className="settings-panel">
                            <h3>
                                <Tag size={18} /> Categories
                            </h3>

                            {categoryError && (
                                <div style={{
                                    padding: '8px 12px',
                                    background: 'rgba(239, 68, 68, 0.12)',
                                    border: '1px solid rgba(239, 68, 68, 0.35)',
                                    borderRadius: '8px',
                                    color: '#fca5a5',
                                    fontSize: '0.82rem',
                                    marginBottom: '0.75rem'
                                }}>
                                    {categoryError}
                                </div>
                            )}

                            <form onSubmit={handleAddCategory} style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginBottom: '1.25rem' }}>
                                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                                    <input
                                        type="text"
                                        placeholder="Category name (e.g. Fitness, Coffee, Electric)"
                                        value={newCategoryName}
                                        onChange={(e) => {
                                            setNewCategoryName(e.target.value);
                                            if (categoryError) setCategoryError(null);
                                        }}
                                        required
                                        style={{ flex: '2 1 160px' }}
                                    />
                                    <select
                                        value={newCategoryType}
                                        onChange={(e) => {
                                            setNewCategoryType(e.target.value as Category['type']);
                                            setNewCategoryParentId('');
                                        }}
                                        style={{ flex: '1 1 100px' }}
                                    >
                                        <option value="expense">Expense</option>
                                        <option value="income">Income</option>
                                    </select>
                                </div>
                                <div style={{ display: 'flex', gap: '0.5rem' }}>
                                    <select
                                        value={newCategoryParentId}
                                        onChange={(e) => setNewCategoryParentId(e.target.value)}
                                        style={{ flex: 1 }}
                                    >
                                        <option value="">── Standalone / Top-Level Category ──</option>
                                        {(newCategoryType === 'income' ? flattenedIncomeCategories : flattenedExpenseCategories).map(p => (
                                            <option key={p.id} value={p.id}>
                                                Under: {p.depth > 0 ? `${'\u00A0\u00A0'.repeat(p.depth)}↳ ` : ''}{p.name}
                                            </option>
                                        ))}
                                    </select>
                                    <button type="submit" className="btn-primary" style={{ padding: '0.5rem 1rem', flexShrink: 0 }}>
                                        <Plus size={16} />
                                    </button>
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '2px 0', flexWrap: 'wrap' }}>
                                    <span style={{ fontSize: '11px', color: 'var(--fg-muted)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Color:</span>
                                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                                        {PRIMER_CATEGORY_SWATCHES.map(swatch => (
                                            <button
                                                key={swatch.value}
                                                type="button"
                                                onClick={() => setNewCategoryColor(swatch.value)}
                                                style={{
                                                    width: '18px',
                                                    height: '18px',
                                                    borderRadius: '50%',
                                                    backgroundColor: swatch.value,
                                                    border: newCategoryColor === swatch.value ? '2px solid #ffffff' : '1px solid rgba(255,255,255,0.2)',
                                                    boxShadow: newCategoryColor === swatch.value ? `0 0 6px ${swatch.value}` : 'none',
                                                    cursor: 'pointer',
                                                    padding: 0
                                                }}
                                                title={swatch.label}
                                            />
                                        ))}
                                    </div>
                                </div>
                            </form>

                            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', maxHeight: '380px', overflowY: 'auto', paddingRight: '4px' }}>
                                {/* Expenses Section */}
                                <div>
                                    <div className="settings-section-header">
                                        <span className="settings-section-title">Expenses ({flattenedExpenseCategories.length})</span>
                                    </div>
                                    {flattenedExpenseCategories.length > 0 ? (
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                                            {flattenedExpenseCategories.map(catItem => {
                                                const isEditing = editingCategoryId === catItem.id;
                                                const validParents = flattenedExpenseCategories.filter(p => !wouldCreateCycle(categories, catItem.id, p.id));

                                                return (
                                                    <div
                                                        key={catItem.id}
                                                        style={{
                                                            display: 'flex',
                                                            alignItems: 'center',
                                                            justifyContent: 'space-between',
                                                            padding: '0.45rem 0.65rem',
                                                            background: 'rgba(255,255,255,0.025)',
                                                            borderRadius: '0.45rem',
                                                            fontSize: '0.88rem'
                                                        }}
                                                    >
                                                        {isEditing ? (
                                                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', width: '100%' }}>
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                                    <input
                                                                        type="text"
                                                                        value={editCategoryName}
                                                                        onChange={(e) => setEditCategoryName(e.target.value)}
                                                                        autoFocus
                                                                        style={{ flex: 1, padding: '0.2rem 0.4rem', fontSize: '0.85rem' }}
                                                                    />
                                                                    <button
                                                                        onClick={() => catItem.id && handleSaveCategoryEdit(catItem.id)}
                                                                        style={{ color: 'var(--success)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                        title="Save"
                                                                    >
                                                                        <Check size={16} />
                                                                    </button>
                                                                    <button
                                                                        onClick={() => setEditingCategoryId(null)}
                                                                        style={{ color: 'var(--text-muted)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                        title="Cancel"
                                                                    >
                                                                        <X size={16} />
                                                                    </button>
                                                                </div>
                                                                <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                                                                    <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Parent:</span>
                                                                    <select
                                                                        value={editCategoryParentId}
                                                                        onChange={(e) => setEditCategoryParentId(e.target.value)}
                                                                        style={{ fontSize: '0.75rem', padding: '0.2rem', flex: 1 }}
                                                                    >
                                                                        <option value="">── None (Make Top-Level Root) ──</option>
                                                                        {validParents.map(p => (
                                                                            <option key={p.id} value={p.id}>
                                                                                {p.depth > 0 ? `${'\u00A0\u00A0'.repeat(p.depth)}↳ ` : ''}{p.name}
                                                                            </option>
                                                                        ))}
                                                                    </select>
                                                                </div>
                                                                <div style={{ display: 'flex', gap: '4px', alignItems: 'center', marginTop: '2px', flexWrap: 'wrap' }}>
                                                                    <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Color:</span>
                                                                    {PRIMER_CATEGORY_SWATCHES.map(swatch => (
                                                                        <button
                                                                            key={swatch.value}
                                                                            type="button"
                                                                            onClick={() => setEditCategoryColor(swatch.value)}
                                                                            style={{
                                                                                width: '14px',
                                                                                height: '14px',
                                                                                borderRadius: '50%',
                                                                                backgroundColor: swatch.value,
                                                                                border: editCategoryColor === swatch.value ? '2px solid #ffffff' : '1px solid rgba(255,255,255,0.2)',
                                                                                cursor: 'pointer',
                                                                                padding: 0
                                                                            }}
                                                                            title={swatch.label}
                                                                        />
                                                                    ))}
                                                                </div>
                                                            </div>
                                                        ) : (
                                                            <>
                                                                <div style={{ display: 'flex', alignItems: 'center', paddingLeft: catItem.depth > 0 ? `${catItem.depth * 1.15}rem` : '0', gap: '0.45rem' }}>
                                                                    {catItem.depth > 0 && <span style={{ color: 'rgba(255,255,255,0.3)', fontSize: '0.75rem' }}>↳</span>}
                                                                    <span
                                                                        style={{
                                                                            width: '8px',
                                                                            height: '8px',
                                                                            borderRadius: '50%',
                                                                            backgroundColor: catItem.category.color || '#58A6FF',
                                                                            display: 'inline-block',
                                                                            flexShrink: 0
                                                                        }}
                                                                        title={catItem.category.color || '#58A6FF'}
                                                                    />
                                                                    <span style={{ fontWeight: catItem.depth === 0 ? 600 : 400 }}>{catItem.name}</span>
                                                                    {catItem.hasChildren && (
                                                                        <span className="settings-chip">
                                                                            group
                                                                        </span>
                                                                    )}
                                                                </div>
                                                                <div style={{ display: 'flex', gap: '0.25rem' }}>
                                                                    <button
                                                                        onClick={() => {
                                                                            setEditingCategoryId(catItem.id || null);
                                                                            setEditCategoryName(catItem.name);
                                                                            setEditCategoryParentId(catItem.category.parentCategoryId || '');
                                                                            setEditCategoryColor(catItem.category.color || '#58A6FF');
                                                                        }}
                                                                        style={{ color: 'var(--text-muted)', padding: '4px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                        title="Edit"
                                                                    >
                                                                        <Edit2 size={13} />
                                                                    </button>
                                                                    <button
                                                                        onClick={() => catItem.id && handleDeleteCategory(catItem.id)}
                                                                        style={{ color: 'var(--danger)', padding: '4px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                        title="Delete category"
                                                                    >
                                                                        <Trash2 size={13} />
                                                                    </button>
                                                                </div>
                                                            </>
                                                        )}
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    ) : (
                                        <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)', fontStyle: 'italic' }}>No expense categories yet.</div>
                                    )}
                                </div>

                                {/* Income Section */}
                                <div>
                                    <div className="settings-section-header">
                                        <span className="settings-section-title">Income ({flattenedIncomeCategories.length})</span>
                                    </div>
                                    {flattenedIncomeCategories.length > 0 ? (
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                                            {flattenedIncomeCategories.map(catItem => {
                                                const isEditing = editingCategoryId === catItem.id;
                                                const validParents = flattenedIncomeCategories.filter(p => !wouldCreateCycle(categories, catItem.id, p.id));

                                                return (
                                                    <div
                                                        key={catItem.id}
                                                        style={{
                                                            display: 'flex',
                                                            alignItems: 'center',
                                                            justifyContent: 'space-between',
                                                            padding: '0.45rem 0.65rem',
                                                            background: 'rgba(255,255,255,0.025)',
                                                            borderRadius: '0.45rem',
                                                            fontSize: '0.88rem'
                                                        }}
                                                    >
                                                        {isEditing ? (
                                                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', width: '100%' }}>
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                                    <input
                                                                        type="text"
                                                                        value={editCategoryName}
                                                                        onChange={(e) => setEditCategoryName(e.target.value)}
                                                                        autoFocus
                                                                        style={{ flex: 1, padding: '0.2rem 0.4rem', fontSize: '0.85rem' }}
                                                                    />
                                                                    <button
                                                                        onClick={() => catItem.id && handleSaveCategoryEdit(catItem.id)}
                                                                        style={{ color: 'var(--success)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                        title="Save"
                                                                    >
                                                                        <Check size={16} />
                                                                    </button>
                                                                    <button
                                                                        onClick={() => setEditingCategoryId(null)}
                                                                        style={{ color: 'var(--text-muted)', padding: '0.2rem', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                        title="Cancel"
                                                                    >
                                                                        <X size={16} />
                                                                    </button>
                                                                </div>
                                                                <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                                                                    <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Parent:</span>
                                                                    <select
                                                                        value={editCategoryParentId}
                                                                        onChange={(e) => setEditCategoryParentId(e.target.value)}
                                                                        style={{ fontSize: '0.75rem', padding: '0.2rem', flex: 1 }}
                                                                    >
                                                                        <option value="">── None (Make Top-Level Root) ──</option>
                                                                        {validParents.map(p => (
                                                                            <option key={p.id} value={p.id}>
                                                                                {p.depth > 0 ? `${'\u00A0\u00A0'.repeat(p.depth)}↳ ` : ''}{p.name}
                                                                            </option>
                                                                        ))}
                                                                    </select>
                                                                </div>
                                                                <div style={{ display: 'flex', gap: '4px', alignItems: 'center', marginTop: '2px', flexWrap: 'wrap' }}>
                                                                    <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Color:</span>
                                                                    {PRIMER_CATEGORY_SWATCHES.map(swatch => (
                                                                        <button
                                                                            key={swatch.value}
                                                                            type="button"
                                                                            onClick={() => setEditCategoryColor(swatch.value)}
                                                                            style={{
                                                                                width: '14px',
                                                                                height: '14px',
                                                                                borderRadius: '50%',
                                                                                backgroundColor: swatch.value,
                                                                                border: editCategoryColor === swatch.value ? '2px solid #ffffff' : '1px solid rgba(255,255,255,0.2)',
                                                                                cursor: 'pointer',
                                                                                padding: 0
                                                                            }}
                                                                            title={swatch.label}
                                                                        />
                                                                    ))}
                                                                </div>
                                                            </div>
                                                        ) : (
                                                            <>
                                                                <div style={{ display: 'flex', alignItems: 'center', paddingLeft: catItem.depth > 0 ? `${catItem.depth * 1.15}rem` : '0', gap: '0.45rem' }}>
                                                                    {catItem.depth > 0 && <span style={{ color: 'rgba(255,255,255,0.3)', fontSize: '0.75rem' }}>↳</span>}
                                                                    <span
                                                                        style={{
                                                                            width: '8px',
                                                                            height: '8px',
                                                                            borderRadius: '50%',
                                                                            backgroundColor: catItem.category.color || '#3FB950',
                                                                            display: 'inline-block',
                                                                            flexShrink: 0
                                                                        }}
                                                                        title={catItem.category.color || '#3FB950'}
                                                                    />
                                                                    <span style={{ fontWeight: catItem.depth === 0 ? 600 : 400 }}>{catItem.name}</span>
                                                                    {catItem.hasChildren && (
                                                                        <span className="settings-chip">
                                                                            group
                                                                        </span>
                                                                    )}
                                                                </div>
                                                                <div style={{ display: 'flex', gap: '0.25rem' }}>
                                                                    <button
                                                                        onClick={() => {
                                                                            setEditingCategoryId(catItem.id || null);
                                                                            setEditCategoryName(catItem.name);
                                                                            setEditCategoryParentId(catItem.category.parentCategoryId || '');
                                                                            setEditCategoryColor(catItem.category.color || '#3FB950');
                                                                        }}
                                                                        style={{ color: 'var(--text-muted)', padding: '4px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                        title="Edit"
                                                                    >
                                                                        <Edit2 size={13} />
                                                                    </button>
                                                                    <button
                                                                        onClick={() => catItem.id && handleDeleteCategory(catItem.id)}
                                                                        style={{ color: 'var(--danger)', padding: '4px', background: 'none', border: 'none', cursor: 'pointer' }}
                                                                        title="Delete category"
                                                                    >
                                                                        <Trash2 size={13} />
                                                                    </button>
                                                                </div>
                                                            </>
                                                        )}
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    ) : (
                                        <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)', fontStyle: 'italic' }}>No income categories yet.</div>
                                    )}
                                </div>
                            </div>
                        </div>

                        {/* AI Co-Pilot & Usage Status */}
                        <div className="settings-panel">
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
                                <h3 style={{ margin: 0 }}>
                                    <Sparkles size={18} color="var(--done-fg, #bc8cff)" /> AI Agent & Quota Status
                                </h3>
                                <button
                                    onClick={loadUsage}
                                    disabled={isLoadingUsage}
                                    style={{ color: 'var(--fg-muted)', padding: '4px', cursor: 'pointer' }}
                                    title="Refresh usage"
                                >
                                    <RefreshCw size={15} className={isLoadingUsage ? 'animate-spin' : ''} />
                                </button>
                            </div>

                            <p style={{ fontSize: '0.82rem', color: 'var(--fg-muted)', marginBottom: '1rem' }}>
                                Multimodal receipt parsing and financial co-pilot queries are processed via our Cloud Run proxy.
                            </p>

                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '0.5rem', marginBottom: '1rem' }}>
                                <div className="settings-stat-card">
                                    <div className="stat-value" style={{ color: 'var(--accent-fg)' }}>
                                        {usage ? formatNumber(usage.totalTokensThisWeek) : '0'}
                                    </div>
                                    <div className="stat-label">Tokens (Week)</div>
                                </div>
                                <div className="settings-stat-card">
                                    <div className="stat-value" style={{ color: 'var(--success-fg, #3fb950)' }}>
                                        {usage ? usage.receiptScansThisWeek : '0'}
                                    </div>
                                    <div className="stat-label">Receipts</div>
                                </div>
                                <div className="settings-stat-card">
                                    <div className="stat-value" style={{ color: 'var(--done-fg, #bc8cff)' }}>
                                        {usage ? usage.agentCallsThisWeek : '0'}
                                    </div>
                                    <div className="stat-label">Chat Calls</div>
                                </div>
                            </div>

                            <div style={{ marginBottom: '1rem' }}>
                                <label style={{ display: 'block', fontSize: '0.74rem', textTransform: 'uppercase', letterSpacing: '0.04em', fontWeight: 600, color: 'var(--fg-muted)', marginBottom: '4px' }}>
                                    Active Model
                                </label>
                                <div style={{ padding: '0.5rem 0.75rem', background: 'var(--canvas-inset, #010409)', border: '1px solid var(--border-default, #30363d)', borderRadius: '6px', fontSize: '0.85rem', color: 'var(--accent-fg)', fontWeight: 500 }}>
                                    Gemini 2.5 Flash (Multimodal OCR + Tool Calling)
                                </div>
                            </div>

                            <div style={{ padding: '0.65rem 0.85rem', background: 'var(--canvas-inset, #010409)', border: '1px solid var(--border-muted, #21262d)', borderRadius: '6px', fontSize: '0.78rem', color: 'var(--fg-muted)', lineHeight: '1.4' }}>
                                💡 <strong>Weekly Rollover:</strong> Usage resets each Monday at 00:00 UTC. Week key: <code>{usage?.weekKey || 'active'}</code>.
                            </div>
                        </div>
                    </div>
                </main>
            </div>
        </div>
    );
}
