import React, { useState, useEffect, useMemo, useCallback, useRef, useId } from 'react';
import { X, Plus, Trash2, ChevronDown } from 'lucide-react';

import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';

import { addTransactionsBatch, updateTransaction, addCategory } from '../firebase/db';
import type { Transaction } from '../firebase/db';

import { buildAccountSelectOptions } from '../utils/accountHierarchy';
import { buildCategoryTree, flattenCategoryTree } from '../utils/categoryTree';
import { formatLocalDateToInput } from '../utils/formatters';
import { validateTransactionForm } from '../utils/validators';

import { Combobox, type ComboboxOption } from './Combobox';

import './AddTransactionModal.css';

interface AddTransactionModalProps {
    isOpen: boolean;
    onClose: () => void;
    transactionToEdit?: Transaction | null;
}

export interface TransactionRow {
    rowId: string;
    type: 'expense' | 'income' | 'transfer';
    amount: string;
    category: string;
    categoryId: string;
    account: string;
    accountId: string;
    toAccount: string;
    toAccountId: string;
    merchant: string;
    note: string;
    date: string;
    errors: Record<string, string>;
}

function createEmptyRow(defaultDate = formatLocalDateToInput()): TransactionRow {
    const rowId = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2);
    return {
        rowId,
        type: 'expense',
        amount: '',
        category: '',
        categoryId: '',
        account: '',
        accountId: '',
        toAccount: '',
        toAccountId: '',
        merchant: '',
        note: '',
        date: defaultDate,
        errors: {}
    };
}

function isRowUntouched(row: TransactionRow): boolean {
    return (
        !row.amount.trim() &&
        !row.category.trim() &&
        !row.categoryId.trim() &&
        !row.account.trim() &&
        !row.accountId.trim() &&
        !row.toAccount.trim() &&
        !row.toAccountId.trim() &&
        !row.merchant.trim() &&
        !row.note.trim()
    );
}

export default function AddTransactionModal({ isOpen, onClose, transactionToEdit }: AddTransactionModalProps) {
    const { user } = useAuth();
    const { accounts: accountsList, categories: categoriesList, refreshCategories } = useFinancialData();

    const isEditMode = Boolean(transactionToEdit && transactionToEdit.id);
    const modalTitleId = useId();

    const [rows, setRows] = useState<TransactionRow[]>(() =>
        isEditMode ? [] : [createEmptyRow(), createEmptyRow()]
    );
    const [formError, setFormError] = useState<string | null>(null);
    const [isSubmitting, setIsSubmitting] = useState(false);

    // Track modal session to avoid wiping form state when accountsList or categoriesList updates in real time
    const initializedSessionRef = useRef<{ wasOpen: boolean; editId: string | null }>({
        wasOpen: false,
        editId: null
    });

    // Populate row state when modal opens or edit transaction changes
    useEffect(() => {
        if (!isOpen) {
            initializedSessionRef.current = { wasOpen: false, editId: null };
            return;
        }

        const currentEditId = transactionToEdit ? (transactionToEdit.id || '__edit__') : null;

        if (!initializedSessionRef.current.wasOpen || initializedSessionRef.current.editId !== currentEditId) {
            setFormError(null);

            if (transactionToEdit) {
                const resolvedAccId = transactionToEdit.accountId || (transactionToEdit.account ? accountsList.find(a => a.name === transactionToEdit.account)?.id || '' : '');
                const resolvedToAccId = transactionToEdit.toAccountId || (transactionToEdit.toAccount ? accountsList.find(a => a.name === transactionToEdit.toAccount)?.id || '' : '');
                const resolvedCatId = transactionToEdit.categoryId || (transactionToEdit.category ? (
                    categoriesList.find(c => c.name === transactionToEdit.category && (transactionToEdit.type === 'income' ? c.type === 'income' : c.type !== 'income'))?.id ||
                    categoriesList.find(c => c.name === transactionToEdit.category)?.id || ''
                ) : '');

                setRows([{
                    rowId: transactionToEdit.id || 'edit-row',
                    type: transactionToEdit.type || 'expense',
                    amount: transactionToEdit.amount != null ? transactionToEdit.amount.toString() : '',
                    category: transactionToEdit.category || '',
                    categoryId: resolvedCatId,
                    account: transactionToEdit.account || '',
                    accountId: resolvedAccId,
                    toAccount: transactionToEdit.toAccount || '',
                    toAccountId: resolvedToAccId,
                    merchant: transactionToEdit.merchant || '',
                    note: transactionToEdit.note || '',
                    date: formatLocalDateToInput(transactionToEdit.date),
                    errors: {}
                }]);
            } else {
                setRows([createEmptyRow(), createEmptyRow()]);
            }

            initializedSessionRef.current = { wasOpen: true, editId: currentEditId };
        } else if (transactionToEdit) {
            // When accountsList or categoriesList finishes loading while edit mode is already open,
            // backfill missing IDs on the row without overwriting user-edited values.
            setRows(prev => prev.map(r => {
                const resolvedAccId = r.accountId || (r.account ? accountsList.find(a => a.name === r.account)?.id || '' : '');
                const resolvedToAccId = r.toAccountId || (r.toAccount ? accountsList.find(a => a.name === r.toAccount)?.id || '' : '');
                const resolvedCatId = r.categoryId || (r.category ? (
                    categoriesList.find(c => c.name === r.category && (r.type === 'income' ? c.type === 'income' : c.type !== 'income'))?.id ||
                    categoriesList.find(c => c.name === r.category)?.id || ''
                ) : '');

                if (resolvedAccId === r.accountId && resolvedToAccId === r.toAccountId && resolvedCatId === r.categoryId) {
                    return r;
                }

                return {
                    ...r,
                    accountId: resolvedAccId,
                    toAccountId: resolvedToAccId,
                    categoryId: resolvedCatId
                };
            }));
        }
    }, [transactionToEdit, isOpen, accountsList, categoriesList]);

    // Handle Escape key to close modal safely when not submitting
    useEffect(() => {
        if (!isOpen) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !e.defaultPrevented && !isSubmitting) {
                onClose();
            }
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [isOpen, isSubmitting, onClose]);

    // Precompute expense and income category options for comboboxes (keyed by unique category ID)
    const expenseCategoryOptions = useMemo<ComboboxOption[]>(() => {
        const flattened = flattenCategoryTree(
            buildCategoryTree(categoriesList, { filterType: 'expense' })
        );
        if (flattened.length === 0) {
            return [
                { id: 'Food & Dining', label: 'Food & Dining' },
                { id: 'Transportation', label: 'Transportation' },
                { id: 'Housing & Rent', label: 'Housing & Rent' },
                { id: 'Utilities & Bills', label: 'Utilities & Bills' },
            ];
        }
        return flattened.map(catItem => ({
            id: catItem.id,
            label: catItem.name,
            sublabel: catItem.depth > 0 ? catItem.fullPath : undefined,
            depth: catItem.depth,
            color: catItem.category.color
        }));
    }, [categoriesList]);

    const incomeCategoryOptions = useMemo<ComboboxOption[]>(() => {
        const flattened = flattenCategoryTree(
            buildCategoryTree(categoriesList, { filterType: 'income' })
        );
        if (flattened.length === 0) {
            return [
                { id: 'Salary / Income', label: 'Salary / Income' },
                { id: 'Freelance & Consulting', label: 'Freelance & Consulting' },
                { id: 'Investment Returns', label: 'Investment Returns' }
            ];
        }
        return flattened.map(catItem => ({
            id: catItem.id,
            label: catItem.name,
            sublabel: catItem.depth > 0 ? catItem.fullPath : undefined,
            depth: catItem.depth,
            color: catItem.category.color
        }));
    }, [categoriesList]);

    // Inline category creation scoped to row
    const handleCreateCategory = useCallback(async (rowId: string, rowType: 'expense' | 'income', newCategoryName: string): Promise<string | void> => {
        if (!user) throw new Error('You must be signed in to create a category.');
        try {
            const id = await addCategory({
                userId: user.uid,
                name: newCategoryName,
                type: rowType
            });
            if (refreshCategories) {
                await refreshCategories();
            }
            return id;
        } catch (err) {
            console.error('Error creating category inline in AddTransactionModal:', err);
            setRows(prev => prev.map(r => r.rowId === rowId ? {
                ...r,
                errors: { ...r.errors, category: `Could not create "${newCategoryName}". Please try again.` }
            } : r));
            throw err;
        }
    }, [user, refreshCategories]);

    // Account options for standard accounts
    const accountOptions = useMemo(() => buildAccountSelectOptions(accountsList), [accountsList]);

    // Account options for transfer destination (excluding source account)
    const getToAccountOptions = useCallback((row: TransactionRow) => {
        const excludeId = row.accountId || accountsList.find(a => a.name === row.account)?.id;
        return buildAccountSelectOptions(accountsList, {
            excludeAccountId: excludeId,
            isTransferDestination: true
        });
    }, [accountsList]);

    // Helpers to update individual row properties
    const updateRow = useCallback((rowId: string, updates: Partial<TransactionRow>) => {
        setRows(prev => prev.map(r => r.rowId === rowId ? { ...r, ...updates } : r));
    }, []);

    const handleRowTypeChange = useCallback((rowId: string, newType: 'expense' | 'income' | 'transfer') => {
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            let newCategory = r.category;
            let newCategoryId = r.categoryId;
            let newToAccount = r.toAccount;
            let newToAccountId = r.toAccountId;
            let newMerchant = r.merchant;

            if (newType === 'transfer') {
                newCategory = '';
                newCategoryId = '';
                newMerchant = '';
                if (
                    (r.accountId && r.toAccountId && r.accountId === r.toAccountId) ||
                    (r.account && r.toAccount && r.account.trim().toLowerCase() === r.toAccount.trim().toLowerCase())
                ) {
                    newToAccount = '';
                    newToAccountId = '';
                }
            } else {
                newToAccount = '';
                newToAccountId = '';
                const targetOptions = newType === 'income' ? incomeCategoryOptions : expenseCategoryOptions;
                const matchedOpt = targetOptions.find(opt =>
                    (r.categoryId && opt.id === r.categoryId) ||
                    opt.label.toLowerCase() === r.category.toLowerCase()
                );
                if (matchedOpt) {
                    newCategory = matchedOpt.label;
                    newCategoryId = matchedOpt.id;
                } else {
                    newCategory = '';
                    newCategoryId = '';
                }
            }

            const updatedErrors = { ...r.errors };
            delete updatedErrors.category;
            delete updatedErrors.toAccount;
            return {
                ...r,
                type: newType,
                category: newCategory,
                categoryId: newCategoryId,
                toAccount: newToAccount,
                toAccountId: newToAccountId,
                merchant: newMerchant,
                errors: updatedErrors
            };
        }));
    }, [expenseCategoryOptions, incomeCategoryOptions]);

    const handleAddRow = useCallback(() => {
        setRows(prev => {
            const lastDate = prev.length > 0 ? prev[prev.length - 1].date : formatLocalDateToInput();
            return [...prev, createEmptyRow(lastDate)];
        });
    }, []);

    const handleRemoveOrClearRow = useCallback((rowId: string) => {
        setRows(prev => {
            if (prev.length <= 1) {
                const target = prev.find(r => r.rowId === rowId);
                return [createEmptyRow(target ? target.date : formatLocalDateToInput())];
            }
            return prev.filter(r => r.rowId !== rowId);
        });
    }, []);

    // Form submission with unified batch support
    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) return;

        setFormError(null);

        // Determine which rows to validate
        let targetRows: TransactionRow[];
        if (isEditMode) {
            targetRows = rows.slice(0, 1);
        } else {
            const touched = rows.filter(r => !isRowUntouched(r));
            targetRows = touched.length === 0 ? rows.slice(0, 1) : touched;
        }

        let hasValidationErrors = false;
        const validationResults: Array<{
            rowId: string;
            isValid: boolean;
            errors: Record<string, string>;
            clean?: ReturnType<typeof validateTransactionForm>['sanitizedData'];
        }> = [];

        for (const row of targetRows) {
            const selectedAcc = accountsList.find(a => (row.accountId && a.id === row.accountId) || a.name === row.account);
            const selectedToAcc = row.type === 'transfer'
                ? accountsList.find(a => (row.toAccountId && a.id === row.toAccountId) || a.name === row.toAccount)
                : undefined;
            const selectedCat = row.type !== 'transfer'
                ? (categoriesList.find(c => Boolean(row.categoryId) && c.id === row.categoryId)
                   || categoriesList.find(c => c.name === row.category && (row.type === 'income' ? c.type === 'income' : c.type !== 'income'))
                   || categoriesList.find(c => c.name === row.category))
                : undefined;

            const validation = validateTransactionForm({
                type: row.type,
                amount: row.amount,
                account: selectedAcc?.name || row.account,
                accountId: selectedAcc?.id,
                toAccount: selectedToAcc?.name || row.toAccount,
                toAccountId: selectedToAcc?.id,
                category: selectedCat?.name || row.category,
                categoryId: selectedCat?.id || (row.categoryId || undefined),
                merchant: row.merchant,
                note: row.note,
                date: row.date
            });

            if (!validation.isValid || !validation.sanitizedData) {
                hasValidationErrors = true;
                validationResults.push({
                    rowId: row.rowId,
                    isValid: false,
                    errors: validation.errors
                });
            } else {
                validationResults.push({
                    rowId: row.rowId,
                    isValid: true,
                    errors: {},
                    clean: validation.sanitizedData
                });
            }
        }

        if (hasValidationErrors) {
            setRows(prev => prev.map(r => {
                const res = validationResults.find(v => v.rowId === r.rowId);
                return res ? { ...r, errors: res.errors } : { ...r, errors: {} };
            }));
            return;
        }

        setRows(prev => prev.map(r => ({ ...r, errors: {} })));
        setIsSubmitting(true);

        try {
            const txPayloads: Transaction[] = validationResults
                .filter((v): v is typeof v & { clean: NonNullable<typeof v.clean> } => Boolean(v.clean))
                .map(({ clean }) => ({
                    userId: user.uid,
                    type: clean.type,
                    amount: clean.amount,
                    category: clean.category,
                    categoryId: clean.categoryId,
                    account: clean.account,
                    accountId: clean.accountId,
                    toAccount: clean.toAccount,
                    toAccountId: clean.toAccountId,
                    merchant: clean.merchant,
                    note: clean.note,
                    date: clean.date
                }));

            if (isEditMode && transactionToEdit?.id) {
                await updateTransaction(user.uid, transactionToEdit.id, txPayloads[0]);
            } else if (txPayloads.length > 0) {
                await addTransactionsBatch(txPayloads);
            }

            onClose();
        } catch (error) {
            console.error('Failed to save transaction(s):', error);
            const message = error instanceof Error ? error.message : 'An error occurred while saving the transactions.';
            setFormError(message);
        } finally {
            setIsSubmitting(false);
        }
    };

    if (!isOpen) return null;

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div
                className="modal-content batch-modal-content"
                role="dialog"
                aria-modal="true"
                aria-labelledby={modalTitleId}
                onClick={(e) => e.stopPropagation()}
            >
                <div className="modal-header">
                    <h2 id={modalTitleId}>{isEditMode ? 'Edit Transaction' : 'Add Transactions'}</h2>
                    <button className="close-btn" onClick={onClose} aria-label="Close modal">
                        <X size={20} />
                    </button>
                </div>

                <form onSubmit={handleSubmit} className="batch-transaction-form" noValidate>
                    {formError && (
                        <div className="batch-form-error-banner" role="alert">
                            {formError}
                        </div>
                    )}

                    <div className={`batch-table ${isEditMode ? 'is-edit-mode' : ''}`}>
                        <div className="batch-table-header">
                            <span className="col-header">TYPE</span>
                            <span className="col-header">AMOUNT (PHP)</span>
                            <span className="col-header">CATEGORY</span>
                            <span className="col-header">ACCOUNT / WALLET</span>
                            <span className="col-header">MERCHANT / PAYEE (OPT)</span>
                            <span className="col-header">DATE</span>
                            <span className="col-header">NOTES / MEMO (OPT)</span>
                            {!isEditMode && <span className="col-action-header" aria-hidden="true" />}
                        </div>

                        <div className="batch-rows-container">
                            {rows.map((row, index) => {
                                const isUntouched = index > 0 && isRowUntouched(row) && Object.keys(row.errors).length === 0;
                                return (
                                    <div
                                        key={row.rowId}
                                        className={`batch-tx-row ${isUntouched ? 'is-untouched' : ''}`}
                                    >
                                        {/* Cell 1: Type */}
                                        <div className="batch-cell cell-type">
                                            <span className="mobile-cell-label">Type</span>
                                            <div className="type-select-wrapper">
                                                <select
                                                    value={row.type}
                                                    onChange={(e) => handleRowTypeChange(row.rowId, e.target.value as 'expense' | 'income' | 'transfer')}
                                                    aria-label="Transaction Type"
                                                >
                                                    <option value="expense">Expense</option>
                                                    <option value="income">Income</option>
                                                    <option value="transfer">Transfer</option>
                                                </select>
                                                <ChevronDown size={14} className="type-select-chevron" aria-hidden="true" />
                                            </div>
                                        </div>

                                        {/* Cell 2: Amount */}
                                        <div className="batch-cell cell-amount">
                                            <span className="mobile-cell-label">Amount (PHP)</span>
                                            <div className={`amount-input-wrapper ${row.errors.amount ? 'has-error' : ''}`}>
                                                <span className="currency-symbol">₱</span>
                                                <input
                                                    type="number"
                                                    value={row.amount}
                                                    onChange={(e) => {
                                                        const val = e.target.value;
                                                        updateRow(row.rowId, {
                                                            amount: val,
                                                            errors: { ...row.errors, amount: '' }
                                                        });
                                                    }}
                                                    placeholder="0.00"
                                                    step="0.01"
                                                    autoFocus={index === 0}
                                                    aria-label="Amount in PHP"
                                                />
                                            </div>
                                            {row.errors.amount && <span className="field-error-text">{row.errors.amount}</span>}
                                        </div>

                                        {/* Cell 3: Category or From Account */}
                                        <div className="batch-cell cell-category">
                                            <span className="mobile-cell-label">{row.type === 'transfer' ? 'From Account' : 'Category'}</span>
                                            {row.type === 'transfer' ? (
                                                <div className="transfer-endpoint-wrapper">
                                                    <span className="transfer-dir-pill from">From</span>
                                                    <Combobox
                                                        value={row.accountId || accountsList.find(a => a.name === row.account)?.id || ''}
                                                        onChange={(val, opt) => {
                                                            const found = accountsList.find(a => a.id === val);
                                                            const newAccName = found ? found.name : (opt?.label || '');
                                                            const isSelfTransfer = (val && row.toAccountId === val) || (newAccName && row.toAccount === newAccName);
                                                            updateRow(row.rowId, {
                                                                accountId: val,
                                                                account: newAccName,
                                                                toAccountId: isSelfTransfer ? '' : row.toAccountId,
                                                                toAccount: isSelfTransfer ? '' : row.toAccount,
                                                                errors: {
                                                                    ...row.errors,
                                                                    account: '',
                                                                    ...(isSelfTransfer ? { toAccount: '' } : {})
                                                                }
                                                            });
                                                        }}
                                                        options={accountOptions}
                                                        placeholder="From account..."
                                                        hasError={!!row.errors.account}
                                                        hasCreateAction={false}
                                                        ariaLabel="From Account"
                                                    />
                                                </div>
                                            ) : (
                                                <Combobox
                                                    value={row.categoryId || row.category}
                                                    onChange={(val, opt) => {
                                                        const matchedCat = categoriesList.find(c => c.id === (opt?.id || val));
                                                        updateRow(row.rowId, {
                                                            categoryId: matchedCat?.id || opt?.id || '',
                                                            category: matchedCat?.name || opt?.label || val,
                                                            errors: { ...row.errors, category: '' }
                                                        });
                                                    }}
                                                    options={row.type === 'income' ? incomeCategoryOptions : expenseCategoryOptions}
                                                    placeholder="Select category..."
                                                    hasError={!!row.errors.category}
                                                    hasCreateAction={true}
                                                    onCreate={(name) => handleCreateCategory(row.rowId, row.type === 'income' ? 'income' : 'expense', name)}
                                                    createPromptPrefix="Create category"
                                                    ariaLabel="Category"
                                                />
                                            )}
                                            {row.type === 'transfer'
                                                ? row.errors.account && <span className="field-error-text">{row.errors.account}</span>
                                                : row.errors.category && <span className="field-error-text">{row.errors.category}</span>
                                            }
                                        </div>

                                        {/* Cell 4: Account / Wallet or To Account */}
                                        <div className="batch-cell cell-account">
                                            <span className="mobile-cell-label">{row.type === 'transfer' ? 'To Account' : 'Account / Wallet'}</span>
                                            {row.type === 'transfer' ? (
                                                <div className="transfer-endpoint-wrapper">
                                                    <span className="transfer-dir-pill to">To</span>
                                                    <Combobox
                                                        value={row.toAccountId || accountsList.find(a => a.name === row.toAccount)?.id || ''}
                                                        onChange={(val, opt) => {
                                                            const found = accountsList.find(a => a.id === val);
                                                            updateRow(row.rowId, {
                                                                toAccountId: val,
                                                                toAccount: found ? found.name : (opt?.label || ''),
                                                                errors: { ...row.errors, toAccount: '' }
                                                            });
                                                        }}
                                                        options={getToAccountOptions(row)}
                                                        placeholder="To account..."
                                                        hasError={!!row.errors.toAccount}
                                                        hasCreateAction={false}
                                                        ariaLabel="To Account"
                                                    />
                                                </div>
                                            ) : (
                                                <Combobox
                                                    value={row.accountId || accountsList.find(a => a.name === row.account)?.id || ''}
                                                    onChange={(val, opt) => {
                                                        const found = accountsList.find(a => a.id === val);
                                                        updateRow(row.rowId, {
                                                            accountId: val,
                                                            account: found ? found.name : (opt?.label || ''),
                                                            errors: { ...row.errors, account: '' }
                                                        });
                                                    }}
                                                    options={accountOptions}
                                                    placeholder="Select account..."
                                                    hasError={!!row.errors.account}
                                                    hasCreateAction={false}
                                                    ariaLabel="Account or Wallet"
                                                />
                                            )}
                                            {row.type === 'transfer'
                                                ? row.errors.toAccount && <span className="field-error-text">{row.errors.toAccount}</span>
                                                : row.errors.account && <span className="field-error-text">{row.errors.account}</span>
                                            }
                                        </div>

                                        {/* Cell 5: Merchant / Payee */}
                                        <div className="batch-cell cell-merchant">
                                            <span className="mobile-cell-label">Merchant / Payee</span>
                                            <input
                                                type="text"
                                                className="batch-text-input"
                                                value={row.type === 'transfer' ? '' : row.merchant}
                                                onChange={(e) => updateRow(row.rowId, { merchant: e.target.value })}
                                                placeholder={row.type === 'transfer' ? '—' : 'e.g. Starbucks, Jollibee...'}
                                                disabled={row.type === 'transfer'}
                                                aria-label="Merchant or Payee"
                                            />
                                        </div>

                                        {/* Cell 6: Date */}
                                        <div className="batch-cell cell-date">
                                            <span className="mobile-cell-label">Date</span>
                                            <input
                                                type="date"
                                                className={`batch-date-input ${row.errors.date ? 'input-has-error' : ''}`}
                                                value={row.date}
                                                onChange={(e) => {
                                                    const val = e.target.value;
                                                    updateRow(row.rowId, {
                                                        date: val,
                                                        errors: { ...row.errors, date: '' }
                                                    });
                                                }}
                                                aria-label="Date"
                                            />
                                            {row.errors.date && <span className="field-error-text">{row.errors.date}</span>}
                                        </div>

                                        {/* Cell 7: Notes / Memo */}
                                        <div className="batch-cell cell-note">
                                            <span className="mobile-cell-label">Notes / Memo</span>
                                            <input
                                                type="text"
                                                className="batch-text-input"
                                                value={row.note}
                                                onChange={(e) => updateRow(row.rowId, { note: e.target.value })}
                                                placeholder="Add details, remarks, or tags"
                                                aria-label="Notes or Memo"
                                            />
                                        </div>

                                        {/* Cell 8: Action button (only if not edit mode) */}
                                        {!isEditMode && (
                                            <div className="batch-cell cell-action">
                                                <button
                                                    type="button"
                                                    className="row-action-btn"
                                                    onClick={() => handleRemoveOrClearRow(row.rowId)}
                                                    title={rows.length === 1 ? 'Clear row' : 'Remove row'}
                                                    aria-label={rows.length === 1 ? 'Clear row' : 'Remove row'}
                                                >
                                                    {rows.length === 1 ? <X size={16} /> : <Trash2 size={16} />}
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>

                    {!isEditMode && (
                        <div className="batch-add-row-bar">
                            <button
                                type="button"
                                className="btn-add-row"
                                onClick={handleAddRow}
                                disabled={isSubmitting}
                            >
                                <Plus size={15} />
                                <span>Add Row</span>
                            </button>
                        </div>
                    )}

                    <div className="form-actions">
                        <button
                            type="button"
                            className="btn-cancel-batch"
                            onClick={onClose}
                            disabled={isSubmitting}
                        >
                            Cancel
                        </button>
                        <button
                            type="submit"
                            className="btn-save-batch"
                            disabled={isSubmitting}
                        >
                            {isSubmitting ? 'Saving...' : (isEditMode ? 'Update Transaction' : 'Save Transactions')}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}
