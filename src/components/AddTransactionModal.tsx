import React, { useState, useEffect, useMemo, useCallback } from 'react';

import { X } from 'lucide-react';

import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';

import { addTransaction, updateTransaction, addCategory } from '../firebase/db';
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

export default function AddTransactionModal({ isOpen, onClose, transactionToEdit }: AddTransactionModalProps) {
    const { user } = useAuth();
    const { accounts: accountsList, categories: categoriesList, refreshCategories } = useFinancialData();

    const [type, setType] = useState<'expense' | 'income' | 'transfer'>('expense');
    const [amount, setAmount] = useState('');
    const [category, setCategory] = useState('');
    const [account, setAccount] = useState('');
    const [accountId, setAccountId] = useState('');
    const [toAccount, setToAccount] = useState('');
    const [toAccountId, setToAccountId] = useState('');
    const [merchant, setMerchant] = useState('');
    const [note, setNote] = useState('');
    const [date, setDate] = useState(formatLocalDateToInput());
    const [formError, setFormError] = useState<string | null>(null);
    const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
    const [isSubmitting, setIsSubmitting] = useState(false);

    // Populate form if in Edit mode, or reset if in Create mode
    useEffect(() => {
        setFormError(null);
        setFieldErrors({});
        if (transactionToEdit) {
            setType(transactionToEdit.type || 'expense');
            setAmount(transactionToEdit.amount?.toString() || '');
            setCategory(transactionToEdit.category || '');
            setAccount(transactionToEdit.account || '');
            setAccountId(transactionToEdit.accountId || accountsList.find(a => a.name === transactionToEdit.account)?.id || '');
            setToAccount(transactionToEdit.toAccount || '');
            setToAccountId(transactionToEdit.toAccountId || accountsList.find(a => a.name === transactionToEdit.toAccount)?.id || '');
            setMerchant(transactionToEdit.merchant || '');
            setNote(transactionToEdit.note || '');
            setDate(formatLocalDateToInput(transactionToEdit.date));
        } else {
            setType('expense');
            setAmount('');
            setCategory('');
            setAccount('');
            setAccountId('');
            setToAccount('');
            setToAccountId('');
            setMerchant('');
            setNote('');
            setDate(formatLocalDateToInput());
        }
    }, [transactionToEdit, isOpen, accountsList]);

    const filteredCategories = flattenCategoryTree(
        buildCategoryTree(categoriesList, { filterType: type === 'income' ? 'income' : 'expense' })
    );
    const handleCreateCategory = useCallback(async (newCategoryName: string): Promise<string | void> => {
        if (!user) throw new Error('You must be signed in to create a category.');
        try {
            const id = await addCategory({
                userId: user.uid,
                name: newCategoryName,
                type: type === 'income' ? 'income' : 'expense'
            });
            if (refreshCategories) {
                await refreshCategories();
            }
            return id;
        } catch (err) {
            console.error('Error creating category inline in AddTransactionModal:', err);
            setFieldErrors(prev => ({ ...prev, category: `Could not create "${newCategoryName}". Please try again.` }));
            throw err;
        }
    }, [user, type, refreshCategories]);

    const categoryOptions = useMemo<ComboboxOption[]>(() => {
        if (filteredCategories.length === 0) {
            return [
                { id: 'Food & Dining', label: 'Food & Dining' },
                { id: 'Transportation', label: 'Transportation' },
                { id: 'Housing & Rent', label: 'Housing & Rent' },
                { id: 'Utilities & Bills', label: 'Utilities & Bills' },
                { id: 'Salary / Income', label: 'Salary / Income' }
            ];
        }
        return filteredCategories.map(catItem => ({
            id: catItem.name,
            label: catItem.name,
            sublabel: catItem.depth > 0 ? catItem.fullPath : undefined,
            depth: catItem.depth,
            color: catItem.category.color
        }));
    }, [filteredCategories]);

    const accountOptions = useMemo(() => buildAccountSelectOptions(accountsList), [accountsList]);
    const toAccountOptions = useMemo(
        () => buildAccountSelectOptions(accountsList, {
            excludeAccountId: accountId || accountsList.find(a => a.name === account)?.id,
            isTransferDestination: true
        }),
        [accountsList, accountId, account]
    );

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) return;

        setFormError(null);

        const selectedAcc = accountsList.find(a => (accountId && a.id === accountId) || a.name === account);
        const selectedToAcc = type === 'transfer' ? accountsList.find(a => (toAccountId && a.id === toAccountId) || a.name === toAccount) : undefined;
        const selectedCat = type !== 'transfer' ? categoriesList.find(c => c.name === category) : undefined;

        // Run centralized validation & sanitization
        const validation = validateTransactionForm({
            type,
            amount,
            account: selectedAcc?.name || account,
            accountId: selectedAcc?.id,
            toAccount: selectedToAcc?.name || toAccount,
            toAccountId: selectedToAcc?.id,
            category,
            categoryId: selectedCat?.id,
            merchant,
            note,
            date
        });

        if (!validation.isValid || !validation.sanitizedData) {
            setFieldErrors(validation.errors);
            return;
        }

        setFieldErrors({});
        setIsSubmitting(true);
        try {
            const clean = validation.sanitizedData;
            const txPayload: Omit<Transaction, 'id' | 'createdAt'> = {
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
            };

            if (transactionToEdit && transactionToEdit.id) {
                await updateTransaction(user.uid, transactionToEdit.id, txPayload);
                console.log('Transaction updated successfully!');
            } else {
                await addTransaction(txPayload as Transaction);
                console.log('Transaction added successfully!');
            }

            onClose();
        } catch (error) {
            console.error("Failed to save transaction:", error);
            const message = error instanceof Error ? error.message : 'An error occurred while saving the transaction.';
            setFormError(message);
        } finally {
            setIsSubmitting(false);
        }
    };

    if (!isOpen) return null;

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div className="modal-content" onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                    <h2>{transactionToEdit ? 'Edit Transaction' : 'Add Transaction'}</h2>
                    <button className="close-btn" onClick={onClose} aria-label="Close modal">
                        <X size={24} />
                    </button>
                </div>

                <form onSubmit={handleSubmit} className="transaction-form">
                    {formError && (
                        <div style={{
                            background: 'rgba(239, 68, 68, 0.1)',
                            border: '1px solid rgba(239, 68, 68, 0.3)',
                            color: '#fca5a5',
                            padding: '0.75rem 1rem',
                            borderRadius: '0.75rem',
                            fontSize: '0.875rem'
                        }}>
                            {formError}
                        </div>
                    )}

                    <div className="type-selector">
                        <button
                            type="button"
                            className={`type-btn ${type === 'expense' ? 'active-expense' : ''}`}
                            onClick={() => setType('expense')}
                        >
                            Expense
                        </button>
                        <button
                            type="button"
                            className={`type-btn ${type === 'income' ? 'active-income' : ''}`}
                            onClick={() => setType('income')}
                        >
                            Income
                        </button>
                        <button
                            type="button"
                            className={`type-btn ${type === 'transfer' ? 'active-transfer' : ''}`}
                            onClick={() => setType('transfer')}
                        >
                            Transfer
                        </button>
                    </div>

                    <div className="form-group amount-group">
                        <label>Amount (PHP)</label>
                        <div className={`amount-input-wrapper ${fieldErrors.amount ? 'has-error' : ''}`}>
                            <span className="currency-symbol">₱</span>
                            <input
                                type="number"
                                value={amount}
                                onChange={(e) => {
                                    setAmount(e.target.value);
                                    if (fieldErrors.amount) setFieldErrors(prev => ({ ...prev, amount: '' }));
                                }}
                                placeholder="0.00"
                                step="0.01"
                                autoFocus
                            />
                        </div>
                        {fieldErrors.amount && <span className="field-error-text">{fieldErrors.amount}</span>}
                    </div>

                    {type === 'transfer' ? (
                        <div className="form-row">
                            <div className="form-group">
                                <label>From Account</label>
                                <Combobox
                                    value={accountId || accountsList.find(a => a.name === account)?.id || ''}
                                    onChange={(val, opt) => {
                                        const found = accountsList.find(a => a.id === val);
                                        setAccountId(val);
                                        setAccount(found ? found.name : (opt?.label || ''));
                                        if (fieldErrors.account) setFieldErrors(prev => ({ ...prev, account: '' }));
                                    }}
                                    options={accountOptions}
                                    placeholder="Select source account..."
                                    hasError={!!fieldErrors.account}
                                    hasCreateAction={false}
                                />
                                {fieldErrors.account && <span className="field-error-text">{fieldErrors.account}</span>}
                            </div>
                            <div className="form-group">
                                <label>To Account</label>
                                <Combobox
                                    value={toAccountId || accountsList.find(a => a.name === toAccount)?.id || ''}
                                    onChange={(val, opt) => {
                                        const found = accountsList.find(a => a.id === val);
                                        setToAccountId(val);
                                        setToAccount(found ? found.name : (opt?.label || ''));
                                        if (fieldErrors.toAccount) setFieldErrors(prev => ({ ...prev, toAccount: '' }));
                                    }}
                                    options={toAccountOptions}
                                    placeholder="Select destination account..."
                                    hasError={!!fieldErrors.toAccount}
                                    hasCreateAction={false}
                                />
                                {fieldErrors.toAccount && <span className="field-error-text">{fieldErrors.toAccount}</span>}
                            </div>
                        </div>
                    ) : (
                        <div className="form-row">
                            <div className="form-group">
                                <label>Category</label>
                                <Combobox
                                    value={category}
                                    onChange={(val, opt) => {
                                        setCategory(opt?.label || val);
                                        if (fieldErrors.category) setFieldErrors(prev => ({ ...prev, category: '' }));
                                    }}
                                    options={categoryOptions}
                                    placeholder="Select or type category..."
                                    hasError={!!fieldErrors.category}
                                    hasCreateAction={true}
                                    onCreate={handleCreateCategory}
                                    createPromptPrefix="Create category"
                                />
                                {fieldErrors.category && <span className="field-error-text">{fieldErrors.category}</span>}
                            </div>

                            <div className="form-group">
                                <label>Account / Wallet</label>
                                <Combobox
                                    value={accountId || accountsList.find(a => a.name === account)?.id || ''}
                                    onChange={(val, opt) => {
                                        const found = accountsList.find(a => a.id === val);
                                        setAccountId(val);
                                        setAccount(found ? found.name : (opt?.label || ''));
                                        if (fieldErrors.account) setFieldErrors(prev => ({ ...prev, account: '' }));
                                    }}
                                    options={accountOptions}
                                    placeholder="Select account..."
                                    hasError={!!fieldErrors.account}
                                    hasCreateAction={false}
                                />
                                {fieldErrors.account && <span className="field-error-text">{fieldErrors.account}</span>}
                            </div>
                        </div>
                    )}

                    <div className="form-row">
                        {type !== 'transfer' && (
                            <div className="form-group">
                                <label>Merchant / Payee (Optional)</label>
                                <input
                                    type="text"
                                    value={merchant}
                                    onChange={(e) => setMerchant(e.target.value)}
                                    placeholder="e.g. Starbucks, Jollibee, Meralco"
                                />
                            </div>
                        )}

                        <div className="form-group">
                            <label>Date</label>
                            <input
                                type="date"
                                value={date}
                                onChange={(e) => {
                                    setDate(e.target.value);
                                    if (fieldErrors.date) setFieldErrors(prev => ({ ...prev, date: '' }));
                                }}
                                className={fieldErrors.date ? 'input-has-error' : ''}
                            />
                            {fieldErrors.date && <span className="field-error-text">{fieldErrors.date}</span>}
                        </div>
                    </div>

                    <div className="form-group">
                        <label>Notes / Memo (Optional)</label>
                        <input
                            type="text"
                            value={note}
                            onChange={(e) => setNote(e.target.value)}
                            placeholder="Add details, remarks, or tags"
                        />
                    </div>

                    <div className="form-actions">
                        <button type="button" className="btn-secondary" onClick={onClose} disabled={isSubmitting}>Cancel</button>
                        <button type="submit" className="btn-primary" disabled={isSubmitting}>
                            {isSubmitting ? 'Saving...' : (transactionToEdit ? 'Update Transaction' : 'Save Transaction')}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}

