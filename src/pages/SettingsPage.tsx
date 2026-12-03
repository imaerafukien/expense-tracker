/**
 * @purpose Application Configuration, Account Hierarchies, and Category Management Page.
 *          Provides configuration interfaces for managing accounts, category trees,
 *          sub-account parenting, and dev mock data emulator seeding.
 *
 * @primitive SettingsPage (Domain: EXP)
 *
 * @sideEffects Mutates accounts, categories, and seeds emulator database collections.
 */

import { useState, useEffect, useCallback, useMemo } from 'react';
import {
    Wallet,
    Tag,
    Plus,
    User,
    Edit2,
    Trash2,
    Check,
    X,
    Sparkles,
    RefreshCw,
    Building2,
    CreditCard,
    Banknote
} from 'lucide-react';

import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';

import {
    addAccount,
    updateAccount,
    deleteAccount,
    setDefaultAccount,
    addCategory,
    updateCategory,
    deleteCategory,
    type Account,
    type Category
} from '../firebase/db';
import { api, type UsageSummary } from '../services/api';

import { buildAccountHierarchy, getLeafAccounts } from '../utils/accountHierarchy';
import {
    buildCategoryTree,
    flattenCategoryTree,
    wouldCreateCycle,
    type FlattenedCategoryItem
} from '../utils/categoryTree';
import { formatCurrency, formatNumber } from '../utils/formatters';
import { evaluateMathExpression } from '../utils/mathExpression';
import { validateRequiredText, validatePositiveAmount } from '../utils/validators';
import { AI_MODEL_DISPLAY_NAME } from '../constants/ai';

import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import { Combobox, type ComboboxOption } from '../components/Combobox';
import { MathNumericInput } from '../components/MathNumericInput';
import { CategoryColorPicker } from '../components/CategoryColorPicker';
import { QuickAddSubAccountForm } from '../components/settings/QuickAddSubAccountForm';
import { AccountRowItem } from '../components/settings/AccountRowItem';
import { CategoryTreeSection } from '../components/settings/CategoryTreeSection';

import './SettingsPage.css';

function buildParentCategoryOptions(
    parents: FlattenedCategoryItem[],
    noneLabel: string = '── None (Make Top-Level Root) ──'
): ComboboxOption[] {
    return [
        { id: '', label: noneLabel },
        ...parents.map(p => ({
            id: p.id,
            label: p.name,
            sublabel: p.depth > 0 ? p.fullPath : undefined,
            depth: p.depth,
            color: p.category.color
        }))
    ];
}

function buildParentAccountOptions(
    parents: Account[],
    noneLabel: string,
    excludeId?: string
): ComboboxOption[] {
    return [
        { id: '', label: noneLabel },
        ...parents
            .filter(p => Boolean(p.id) && p.id !== excludeId)
            .map(p => ({
                id: p.id!,
                label: p.name,
                sublabel: p.type
            }))
    ];
}

/**
 * @purpose Main SettingsPage component rendering account configuration, category trees, and emulator tools.
 */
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
    const [editAccountBalance, setEditAccountBalance] = useState<string>('');
    const [editAccountCreditLimit, setEditAccountCreditLimit] = useState<string>('');
    const [editAccountError, setEditAccountError] = useState<string | null>(null);

    // Quick add child account state
    const [quickAddParentId, setQuickAddParentId] = useState<string | null>(null);
    const [quickAddSection, setQuickAddSection] = useState<'asset' | 'liability' | null>(null);
    const [quickAddName, setQuickAddName] = useState('');
    const [quickAddBalance, setQuickAddBalance] = useState('');
    const [quickAddCreditLimit, setQuickAddCreditLimit] = useState('');
    const [quickAddAccountError, setQuickAddAccountError] = useState<string | null>(null);

    const closeQuickAdd = () => {
        setQuickAddParentId(null);
        setQuickAddSection(null);
        setQuickAddName('');
        setQuickAddBalance('');
        setQuickAddCreditLimit('');
        setQuickAddAccountError(null);
    };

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
    const [editCategoryError, setEditCategoryError] = useState<string | null>(null);

    // Quick add child category state
    const [quickAddCategoryParentId, setQuickAddCategoryParentId] = useState<string | null>(null);
    const [quickAddCategoryName, setQuickAddCategoryName] = useState('');
    const [quickAddCategoryColor, setQuickAddCategoryColor] = useState<string>('#58A6FF');
    const [quickAddCategoryError, setQuickAddCategoryError] = useState<string | null>(null);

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
            const evalRes = evaluateMathExpression(newAccountBalance, { decimals: 2, allowNegative: true });
            if (!evalRes.ok) {
                setAccountError('Opening balance must be a valid number.');
                return;
            }
            initialBalance = evalRes.value;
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

    const handleStartAccountEdit = (account: Account) => {
        setEditingAccountId(account.id || null);
        setEditAccountName(account.name);
        setEditParentAccountId(account.parentAccountId || '');
        setEditAccountBalance(account.balance !== undefined ? String(account.balance) : '0');
        setEditAccountCreditLimit(account.creditLimit !== undefined ? String(account.creditLimit) : '');
        setEditAccountError(null);
    };

    const handleCancelAccountEdit = () => {
        setEditingAccountId(null);
        setEditAccountError(null);
    };

    const handleSaveAccountEdit = async (accountId: string) => {
        if (!user) return;
        setEditAccountError(null);

        const nameCheck = validateRequiredText(editAccountName, 'Account name', 2, 50);
        if (!nameCheck.isValid || !nameCheck.sanitizedText) {
            setEditAccountError(nameCheck.error || 'Please enter an account name.');
            return;
        }

        const targetAccount = accounts.find(a => a.id === accountId);
        if (!targetAccount) return;
        const hasChildren = accounts.some(a => a.parentAccountId === accountId);

        // Check for duplicate account name within the target parent group
        const targetParentId = editParentAccountId || null;
        const isDuplicate = accounts.some(a =>
            a.id !== accountId &&
            a.name.toLowerCase() === nameCheck.sanitizedText!.toLowerCase() &&
            (a.parentAccountId || null) === targetParentId
        );
        if (isDuplicate) {
            setEditAccountError('An account with this name already exists in this account group or category.');
            return;
        }

        const updates: Partial<Account> & { parentAccountId?: string | null } = {
            name: nameCheck.sanitizedText,
            parentAccountId: targetParentId
        };

        // Only update balance and creditLimit on non-parent accounts (leaf accounts)
        // because parent group balances are aggregated dynamically from children.
        if (!hasChildren) {
            if (editAccountBalance.trim() !== '') {
                const evalRes = evaluateMathExpression(editAccountBalance, { decimals: 2, allowNegative: true });
                if (!evalRes.ok) {
                    setEditAccountError('Opening balance must be a valid number.');
                    return;
                }
                updates.balance = evalRes.value;
            }

            if (targetAccount.type === 'credit') {
                if (editAccountCreditLimit.trim() !== '') {
                    const limitCheck = validatePositiveAmount(editAccountCreditLimit, 'Credit limit');
                    if (!limitCheck.isValid) {
                        setEditAccountError(limitCheck.error || 'Please enter a valid credit limit.');
                        return;
                    }
                    updates.creditLimit = limitCheck.parsedAmount;
                } else {
                    updates.creditLimit = undefined;
                }
            }
        }

        try {
            await updateAccount(user.uid, accountId, updates);
            setEditingAccountId(null);
            setEditAccountError(null);
            await refreshAccounts();
        } catch (err) {
            console.error('Error updating account:', err);
            setEditAccountError('Failed to save account changes.');
        }
    };

    const handleSetDefaultAccount = async (accountId: string) => {
        if (!user) return;
        try {
            await setDefaultAccount(user.uid, accountId);
            await refreshAccounts();
        } catch (err) {
            console.error('Error setting default account:', err);
            setAccountError(err instanceof Error ? err.message : 'Failed to set default account.');
        }
    };

    const handleStartQuickAddAccount = (parentAccount: Account, section: 'asset' | 'liability') => {
        setQuickAddParentId(parentAccount.id || null);
        setQuickAddSection(section);
        setQuickAddName('');
        setQuickAddBalance('');
        setQuickAddCreditLimit('');
        setQuickAddAccountError(null);
    };

    const handleQuickAddAccount = async (parentAccount: Account, section?: 'asset' | 'liability') => {
        const activeSection = section || quickAddSection || (parentAccount.type === 'credit' ? 'liability' : 'asset');
        if (!user || !parentAccount.id) return;
        setQuickAddAccountError(null);

        const nameCheck = validateRequiredText(quickAddName, 'Sub-account name', 2, 50);
        if (!nameCheck.isValid || !nameCheck.sanitizedText) {
            setQuickAddAccountError(nameCheck.error || 'Please enter a sub-account name.');
            return;
        }

        // Check for duplicate account name under this parent
        const isDuplicate = accounts.some(
            a => a.parentAccountId === parentAccount.id && a.name.toLowerCase() === nameCheck.sanitizedText!.toLowerCase()
        );
        if (isDuplicate) {
            setQuickAddAccountError('A sub-account with this name already exists in this group.');
            return;
        }

        let initialBalance = 0;
        if (quickAddBalance.trim()) {
            const evalRes = evaluateMathExpression(quickAddBalance, { decimals: 2, allowNegative: true });
            if (!evalRes.ok) {
                setQuickAddAccountError('Opening balance must be a valid number.');
                return;
            }
            initialBalance = evalRes.value;
        }

        let creditLimit: number | undefined = undefined;
        if (activeSection === 'liability' && quickAddCreditLimit.trim()) {
            const limitCheck = validatePositiveAmount(quickAddCreditLimit, 'Credit limit');
            if (!limitCheck.isValid) {
                setQuickAddAccountError(limitCheck.error || 'Please enter a valid credit limit.');
                return;
            }
            creditLimit = limitCheck.parsedAmount;
        }

        const targetType: Account['type'] = activeSection === 'liability'
            ? 'credit'
            : (parentAccount.type === 'credit' ? 'bank' : parentAccount.type);

        try {
            await addAccount({
                userId: user.uid,
                name: nameCheck.sanitizedText,
                type: targetType,
                balance: initialBalance,
                creditLimit,
                parentAccountId: parentAccount.id,
                color: parentAccount.color || (activeSection === 'liability' ? '#EF4444' : '#3B82F6')
            });

            closeQuickAdd();
            await refreshAccounts();
        } catch (err) {
            console.error('Error adding child account:', err);
            setQuickAddAccountError('Failed to create sub-account.');
        }
    };

    const handleQuickAddCategory = async (parentCategory: Category) => {
        if (!user || !parentCategory.id) return;
        setQuickAddCategoryError(null);

        const catCheck = validateRequiredText(quickAddCategoryName, 'Category name', 2, 50);
        if (!catCheck.isValid || !catCheck.sanitizedText) {
            setQuickAddCategoryError(catCheck.error || 'Please enter a category name.');
            return;
        }

        if (categories.some(c => c.name.toLowerCase() === catCheck.sanitizedText!.toLowerCase() && c.type === parentCategory.type)) {
            setQuickAddCategoryError('A category with this name already exists.');
            return;
        }

        try {
            await addCategory({
                userId: user.uid,
                name: catCheck.sanitizedText,
                type: parentCategory.type,
                parentCategoryId: parentCategory.id,
                color: quickAddCategoryColor
            });

            setQuickAddCategoryParentId(null);
            setQuickAddCategoryName('');
            setQuickAddCategoryError(null);
            await refreshCategories();
        } catch (err) {
            console.error('Error adding child category:', err);
            setQuickAddCategoryError('Failed to create child category.');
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

    const handleStartCategoryEdit = (category: Category) => {
        setEditingCategoryId(category.id || null);
        setEditCategoryName(category.name);
        setEditCategoryParentId(category.parentCategoryId || '');
        setEditCategoryColor(category.color || (category.type === 'income' ? '#3FB950' : '#58A6FF'));
        setEditCategoryError(null);
    };

    const handleCancelCategoryEdit = () => {
        setEditingCategoryId(null);
        setEditCategoryParentId('');
        setEditCategoryError(null);
    };

    const handleSaveCategoryEdit = async (categoryId: string) => {
        if (!user) return;
        setEditCategoryError(null);

        const nameCheck = validateRequiredText(editCategoryName, 'Category name', 2, 50);
        if (!nameCheck.isValid || !nameCheck.sanitizedText) {
            setEditCategoryError(nameCheck.error || 'Please enter a category name.');
            return;
        }

        const currentCat = categories.find(c => c.id === categoryId);
        const targetParentId = editCategoryParentId || null;

        if (targetParentId && wouldCreateCycle(categories, categoryId, targetParentId)) {
            setEditCategoryError('Cannot set this parent: it would create a circular dependency loop.');
            return;
        }

        const isDuplicate = categories.some(c =>
            c.id !== categoryId &&
            c.type === currentCat?.type &&
            c.name.toLowerCase() === nameCheck.sanitizedText!.toLowerCase() &&
            (c.parentCategoryId || null) === targetParentId
        );
        if (isDuplicate) {
            setEditCategoryError('A category with this name already exists at this level.');
            return;
        }

        try {
            await updateCategory(user.uid, categoryId, {
                name: nameCheck.sanitizedText,
                parentCategoryId: targetParentId,
                color: editCategoryColor
            });
            setEditingCategoryId(null);
            setEditCategoryParentId('');
            setEditCategoryError(null);
            await refreshCategories();
        } catch (err) {
            console.error('Error updating category:', err);
            setEditCategoryError('Failed to update category.');
        }
    };

    const handleStartQuickAddCategory = (parentCategory: Category) => {
        if (quickAddCategoryParentId === parentCategory.id) {
            setQuickAddCategoryParentId(null);
        } else {
            setQuickAddCategoryParentId(parentCategory.id || null);
            setQuickAddCategoryName('');
            setQuickAddCategoryColor(parentCategory.color || (parentCategory.type === 'income' ? '#3FB950' : '#58A6FF'));
            setQuickAddCategoryError(null);
        }
    };

    const handleCancelQuickAddCategory = () => {
        setQuickAddCategoryParentId(null);
        setQuickAddCategoryName('');
        setQuickAddCategoryError(null);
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

    const potentialAccountParents = useMemo(
        () => accounts.filter(a => !a.parentAccountId && (accounts.some(c => c.parentAccountId === a.id) || !a.balance)),
        [accounts]
    );

    const getParentAccountOptions = useCallback(
        (excludeId?: string) =>
            buildParentAccountOptions(
                potentialAccountParents,
                '── None (Make Standalone) ──',
                excludeId
            ),
        [potentialAccountParents]
    );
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

    const newCategoryParentOptions = useMemo<ComboboxOption[]>(() => {
        const list = newCategoryType === 'income' ? flattenedIncomeCategories : flattenedExpenseCategories;
        return buildParentCategoryOptions(list, '── Standalone / Top-Level Category ──');
    }, [newCategoryType, flattenedIncomeCategories, flattenedExpenseCategories]);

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
                                    <MathNumericInput
                                        allowNegative={true}
                                        placeholder={newAccountType === 'credit' ? "Current Debt Owed (₱)" : "Opening Balance (₱)"}
                                        value={newAccountBalance}
                                        onChange={(val) => {
                                            setNewAccountBalance(val);
                                            if (accountError) setAccountError(null);
                                        }}
                                        style={{ flex: 1 }}
                                    />
                                    {newAccountType === 'credit' ? (
                                        <MathNumericInput
                                            placeholder="Credit Limit (₱)"
                                            value={newCreditLimit}
                                            onChange={(val) => {
                                                setNewCreditLimit(val);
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

                            <div style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '1rem',
                                maxHeight: '420px',
                                overflowY: 'auto',
                                paddingBottom: (editingAccountId || quickAddParentId) ? '160px' : undefined
                            }}>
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
                                            <div key={group.account.id} className="settings-group-card">
                                                {/* Parent Group Header */}
                                                <div className="settings-group-header">
                                                    <div className="settings-group-title">
                                                        {getAccountTypeIcon(group.account.type)}
                                                        {editingAccountId === group.account.id ? (
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flex: 1 }}>
                                                                <input
                                                                    type="text"
                                                                    value={editAccountName}
                                                                    onChange={(e) => setEditAccountName(e.target.value)}
                                                                    autoFocus
                                                                    onKeyDown={(e) => {
                                                                        if (e.key === 'Enter') {
                                                                            e.preventDefault();
                                                                            if (group.account.id) handleSaveAccountEdit(group.account.id);
                                                                        } else if (e.key === 'Escape') {
                                                                            handleCancelAccountEdit();
                                                                        }
                                                                    }}
                                                                    style={{ padding: '0.2rem 0.4rem', fontSize: '0.85rem', flex: 1 }}
                                                                />
                                                                <button
                                                                    type="button"
                                                                    onClick={() => group.account.id && handleSaveAccountEdit(group.account.id)}
                                                                    className="settings-icon-btn success"
                                                                    title="Save"
                                                                >
                                                                    <Check size={16} />
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    onClick={handleCancelAccountEdit}
                                                                    className="settings-icon-btn"
                                                                    title="Cancel"
                                                                >
                                                                    <X size={16} />
                                                                </button>
                                                            </div>
                                                        ) : (
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap', minWidth: 0 }}>
                                                                <span className="settings-group-name" title={group.account.name}>
                                                                    {group.account.name}
                                                                </span>
                                                                <span className="settings-chip settings-chip-mono">
                                                                    {group.children.length} sub-account{group.children.length > 1 ? 's' : ''}
                                                                </span>
                                                            </div>
                                                        )}
                                                    </div>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
                                                        <span className="settings-group-total">
                                                            {formatCurrency(group.totalBalance)}
                                                        </span>
                                                        <div style={{ display: 'flex', gap: '0.2rem', alignItems: 'center' }}>
                                                            <button
                                                                type="button"
                                                                onClick={() => {
                                                                    if (quickAddParentId === group.account.id && quickAddSection === 'asset') {
                                                                        closeQuickAdd();
                                                                    } else {
                                                                        handleStartQuickAddAccount(group.account, 'asset');
                                                                    }
                                                                }}
                                                                className="settings-icon-btn success"
                                                                title="Quickly add sub-account to this group"
                                                            >
                                                                <Plus size={14} />
                                                            </button>
                                                            {editingAccountId !== group.account.id && (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => handleStartAccountEdit(group.account)}
                                                                    className="settings-icon-btn"
                                                                    title="Rename Account Group"
                                                                >
                                                                    <Edit2 size={13} />
                                                                </button>
                                                            )}
                                                            <button
                                                                type="button"
                                                                onClick={() => group.account.id && handleDeleteAccount(group.account.id)}
                                                                className="settings-icon-btn danger"
                                                                title="Delete Group and all sub-accounts"
                                                            >
                                                                <Trash2 size={13} />
                                                            </button>
                                                        </div>
                                                    </div>
                                                </div>

                                                {/* Sub-Accounts List */}
                                                <div className="settings-subaccount-list">
                                                    {group.children.map(child => (
                                                        <AccountRowItem
                                                            key={child.id}
                                                            account={child}
                                                            isChild={true}
                                                            section="asset"
                                                            isEditing={editingAccountId === child.id}
                                                            editName={editAccountName}
                                                            editParentId={editParentAccountId}
                                                            editBalance={editAccountBalance}
                                                            editCreditLimit={editAccountCreditLimit}
                                                            editError={editingAccountId === child.id ? editAccountError : null}
                                                            parentOptions={getParentAccountOptions(child.id)}
                                                            onStartEdit={handleStartAccountEdit}
                                                            onCancelEdit={handleCancelAccountEdit}
                                                            onSaveEdit={handleSaveAccountEdit}
                                                            onDelete={handleDeleteAccount}
                                                            onSetDefault={handleSetDefaultAccount}
                                                            onNameChange={setEditAccountName}
                                                            onParentChange={setEditParentAccountId}
                                                            onBalanceChange={setEditAccountBalance}
                                                            onCreditLimitChange={setEditAccountCreditLimit}
                                                        />
                                                    ))}

                                                    {/* Quick Add Sub-Account Form in Asset Group */}
                                                    {quickAddParentId === group.account.id && quickAddSection === 'asset' && (
                                                        <QuickAddSubAccountForm
                                                            parentAccount={group.account}
                                                            section="asset"
                                                            name={quickAddName}
                                                            balance={quickAddBalance}
                                                            creditLimit={quickAddCreditLimit}
                                                            error={quickAddAccountError}
                                                            onNameChange={setQuickAddName}
                                                            onBalanceChange={setQuickAddBalance}
                                                            onCreditLimitChange={setQuickAddCreditLimit}
                                                            onSave={handleQuickAddAccount}
                                                            onCancel={closeQuickAdd}
                                                        />
                                                    )}
                                                </div>
                                            </div>
                                        ))}

                                        {/* 2. Standalone Accounts */}
                                        {assetHierarchy.standaloneAccounts.map(acc => (
                                            <AccountRowItem
                                                key={acc.id}
                                                account={acc}
                                                isChild={false}
                                                section="asset"
                                                isEditing={editingAccountId === acc.id}
                                                editName={editAccountName}
                                                editParentId={editParentAccountId}
                                                editBalance={editAccountBalance}
                                                editCreditLimit={editAccountCreditLimit}
                                                editError={editingAccountId === acc.id ? editAccountError : null}
                                                parentOptions={getParentAccountOptions(acc.id)}
                                                onStartEdit={handleStartAccountEdit}
                                                onCancelEdit={handleCancelAccountEdit}
                                                onSaveEdit={handleSaveAccountEdit}
                                                onDelete={handleDeleteAccount}
                                                onSetDefault={handleSetDefaultAccount}
                                                onNameChange={setEditAccountName}
                                                onParentChange={setEditParentAccountId}
                                                onBalanceChange={setEditAccountBalance}
                                                onCreditLimitChange={setEditAccountCreditLimit}
                                            />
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
                                            <div key={group.account.id} className="settings-group-card">
                                                {/* Parent Group Header */}
                                                <div className="settings-group-header">
                                                    <div className="settings-group-title">
                                                        <CreditCard size={16} style={{ color: 'var(--danger-fg, #ff7b72)', flexShrink: 0 }} />
                                                        {editingAccountId === group.account.id ? (
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flex: 1 }}>
                                                                <input
                                                                    type="text"
                                                                    value={editAccountName}
                                                                    onChange={(e) => setEditAccountName(e.target.value)}
                                                                    autoFocus
                                                                    onKeyDown={(e) => {
                                                                        if (e.key === 'Enter') {
                                                                            e.preventDefault();
                                                                            if (group.account.id) handleSaveAccountEdit(group.account.id);
                                                                        } else if (e.key === 'Escape') {
                                                                            handleCancelAccountEdit();
                                                                        }
                                                                    }}
                                                                    style={{ padding: '0.2rem 0.4rem', fontSize: '0.85rem', flex: 1 }}
                                                                />
                                                                <button
                                                                    type="button"
                                                                    onClick={() => group.account.id && handleSaveAccountEdit(group.account.id)}
                                                                    className="settings-icon-btn success"
                                                                    title="Save"
                                                                >
                                                                    <Check size={16} />
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    onClick={handleCancelAccountEdit}
                                                                    className="settings-icon-btn"
                                                                    title="Cancel"
                                                                >
                                                                    <X size={16} />
                                                                </button>
                                                            </div>
                                                        ) : (
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap', minWidth: 0 }}>
                                                                <span className="settings-group-name" title={group.account.name}>
                                                                    {group.account.name}
                                                                </span>
                                                                <span className="settings-chip settings-chip-mono">
                                                                    {group.children.length} card{group.children.length > 1 ? 's' : ''}
                                                                </span>
                                                            </div>
                                                        )}
                                                    </div>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
                                                        <span className="settings-group-total debt">
                                                            {formatCurrency(group.totalBalance)} Owed
                                                        </span>
                                                        <div style={{ display: 'flex', gap: '0.2rem', alignItems: 'center' }}>
                                                            <button
                                                                type="button"
                                                                onClick={() => {
                                                                    if (quickAddParentId === group.account.id && quickAddSection === 'liability') {
                                                                        closeQuickAdd();
                                                                    } else {
                                                                        handleStartQuickAddAccount(group.account, 'liability');
                                                                    }
                                                                }}
                                                                className="settings-icon-btn success"
                                                                title="Quickly add sub-account to this group"
                                                            >
                                                                <Plus size={14} />
                                                            </button>
                                                            {editingAccountId !== group.account.id && (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => handleStartAccountEdit(group.account)}
                                                                    className="settings-icon-btn"
                                                                    title="Rename Group"
                                                                >
                                                                    <Edit2 size={13} />
                                                                </button>
                                                            )}
                                                            <button
                                                                type="button"
                                                                onClick={() => group.account.id && handleDeleteAccount(group.account.id)}
                                                                className="settings-icon-btn danger"
                                                                title="Delete Group and all sub-accounts"
                                                            >
                                                                <Trash2 size={13} />
                                                            </button>
                                                        </div>
                                                    </div>
                                                </div>

                                                {/* Sub-Cards List */}
                                                <div className="settings-subaccount-list">
                                                    {group.children.map(child => (
                                                        <AccountRowItem
                                                            key={child.id}
                                                            account={child}
                                                            isChild={true}
                                                            section="liability"
                                                            isEditing={editingAccountId === child.id}
                                                            editName={editAccountName}
                                                            editParentId={editParentAccountId}
                                                            editBalance={editAccountBalance}
                                                            editCreditLimit={editAccountCreditLimit}
                                                            editError={editingAccountId === child.id ? editAccountError : null}
                                                            parentOptions={getParentAccountOptions(child.id)}
                                                            onStartEdit={handleStartAccountEdit}
                                                            onCancelEdit={handleCancelAccountEdit}
                                                            onSaveEdit={handleSaveAccountEdit}
                                                            onDelete={handleDeleteAccount}
                                                            onSetDefault={handleSetDefaultAccount}
                                                            onNameChange={setEditAccountName}
                                                            onParentChange={setEditParentAccountId}
                                                            onBalanceChange={setEditAccountBalance}
                                                            onCreditLimitChange={setEditAccountCreditLimit}
                                                        />
                                                    ))}

                                                    {/* Quick Add Sub-Account Form in Liability Group */}
                                                    {quickAddParentId === group.account.id && quickAddSection === 'liability' && (
                                                        <QuickAddSubAccountForm
                                                            parentAccount={group.account}
                                                            section="liability"
                                                            name={quickAddName}
                                                            balance={quickAddBalance}
                                                            creditLimit={quickAddCreditLimit}
                                                            error={quickAddAccountError}
                                                            onNameChange={setQuickAddName}
                                                            onBalanceChange={setQuickAddBalance}
                                                            onCreditLimitChange={setQuickAddCreditLimit}
                                                            onSave={handleQuickAddAccount}
                                                            onCancel={closeQuickAdd}
                                                        />
                                                    )}
                                                </div>
                                            </div>
                                        ))}

                                        {/* 2. Standalone Liabilities */}
                                        {liabilityHierarchy.standaloneAccounts.map(acc => (
                                            <AccountRowItem
                                                key={acc.id}
                                                account={acc}
                                                isChild={false}
                                                section="liability"
                                                isEditing={editingAccountId === acc.id}
                                                editName={editAccountName}
                                                editParentId={editParentAccountId}
                                                editBalance={editAccountBalance}
                                                editCreditLimit={editAccountCreditLimit}
                                                editError={editingAccountId === acc.id ? editAccountError : null}
                                                parentOptions={getParentAccountOptions(acc.id)}
                                                onStartEdit={handleStartAccountEdit}
                                                onCancelEdit={handleCancelAccountEdit}
                                                onSaveEdit={handleSaveAccountEdit}
                                                onDelete={handleDeleteAccount}
                                                onSetDefault={handleSetDefaultAccount}
                                                onNameChange={setEditAccountName}
                                                onParentChange={setEditParentAccountId}
                                                onBalanceChange={setEditAccountBalance}
                                                onCreditLimitChange={setEditAccountCreditLimit}
                                            />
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
                                <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                        <Combobox
                                            value={newCategoryParentId}
                                            onChange={(val) => setNewCategoryParentId(val)}
                                            options={newCategoryParentOptions}
                                            placeholder="Standalone / Top-Level Category"
                                            hasCreateAction={false}
                                        />
                                    </div>
                                    <button type="submit" className="btn-primary" style={{ padding: '0.5rem 1rem', flexShrink: 0, height: '38px' }}>
                                        <Plus size={16} />
                                    </button>
                                </div>
                                <CategoryColorPicker
                                    value={newCategoryColor}
                                    onChange={setNewCategoryColor}
                                    label="Color:"
                                />
                            </form>

                            <div style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '1rem',
                                maxHeight: '380px',
                                overflowY: 'auto',
                                paddingRight: '4px',
                                paddingBottom: (editingCategoryId || quickAddCategoryParentId) ? '160px' : undefined
                            }}>
                                {/* Expenses Section */}
                                <CategoryTreeSection
                                    title="Expenses"
                                    type="expense"
                                    categories={categories}
                                    flattenedItems={flattenedExpenseCategories}
                                    editingCategoryId={editingCategoryId}
                                    editCategoryName={editCategoryName}
                                    editCategoryParentId={editCategoryParentId}
                                    editCategoryColor={editCategoryColor}
                                    editCategoryError={editCategoryError}
                                    quickAddCategoryParentId={quickAddCategoryParentId}
                                    quickAddCategoryName={quickAddCategoryName}
                                    quickAddCategoryColor={quickAddCategoryColor}
                                    quickAddCategoryError={quickAddCategoryError}
                                    buildParentOptions={(validParents) => buildParentCategoryOptions(validParents, '── None (Make Top-Level Root) ──')}
                                    onStartEdit={handleStartCategoryEdit}
                                    onCancelEdit={handleCancelCategoryEdit}
                                    onSaveEdit={handleSaveCategoryEdit}
                                    onDelete={handleDeleteCategory}
                                    onEditNameChange={setEditCategoryName}
                                    onEditParentChange={setEditCategoryParentId}
                                    onEditColorChange={setEditCategoryColor}
                                    onStartQuickAdd={handleStartQuickAddCategory}
                                    onCancelQuickAdd={handleCancelQuickAddCategory}
                                    onSaveQuickAdd={handleQuickAddCategory}
                                    onQuickAddNameChange={setQuickAddCategoryName}
                                    onQuickAddColorChange={setQuickAddCategoryColor}
                                />

                                {/* Income Section */}
                                <CategoryTreeSection
                                    title="Income"
                                    type="income"
                                    categories={categories}
                                    flattenedItems={flattenedIncomeCategories}
                                    editingCategoryId={editingCategoryId}
                                    editCategoryName={editCategoryName}
                                    editCategoryParentId={editCategoryParentId}
                                    editCategoryColor={editCategoryColor}
                                    editCategoryError={editCategoryError}
                                    quickAddCategoryParentId={quickAddCategoryParentId}
                                    quickAddCategoryName={quickAddCategoryName}
                                    quickAddCategoryColor={quickAddCategoryColor}
                                    quickAddCategoryError={quickAddCategoryError}
                                    buildParentOptions={(validParents) => buildParentCategoryOptions(validParents, '── None (Make Top-Level Root) ──')}
                                    onStartEdit={handleStartCategoryEdit}
                                    onCancelEdit={handleCancelCategoryEdit}
                                    onSaveEdit={handleSaveCategoryEdit}
                                    onDelete={handleDeleteCategory}
                                    onEditNameChange={setEditCategoryName}
                                    onEditParentChange={setEditCategoryParentId}
                                    onEditColorChange={setEditCategoryColor}
                                    onStartQuickAdd={handleStartQuickAddCategory}
                                    onCancelQuickAdd={handleCancelQuickAddCategory}
                                    onSaveQuickAdd={handleQuickAddCategory}
                                    onQuickAddNameChange={setQuickAddCategoryName}
                                    onQuickAddColorChange={setQuickAddCategoryColor}
                                />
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
                                    {AI_MODEL_DISPLAY_NAME} (Multimodal OCR + Voice + Tool Calling)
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
