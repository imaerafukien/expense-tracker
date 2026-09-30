import React, { useState, useEffect } from 'react';
import { X } from 'lucide-react';
import { addTransaction, updateTransaction } from '../firebase/db';
import type { Transaction } from '../firebase/db';
import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';
import { validateTransactionForm } from '../utils/validators';
import { formatLocalDateToInput } from '../utils/formatters';
import { buildAccountHierarchy } from '../utils/accountHierarchy';
import { buildCategoryTree, flattenCategoryTree } from '../utils/categoryTree';
import './AddTransactionModal.css';

interface AddTransactionModalProps {
    isOpen: boolean;
    onClose: () => void;
    transactionToEdit?: Transaction | null;
}

export default function AddTransactionModal({ isOpen, onClose, transactionToEdit }: AddTransactionModalProps) {
    const { user } = useAuth();
    const { accounts: accountsList, categories: categoriesList } = useFinancialData();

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

    if (!isOpen) return null;

    const filteredCategories = flattenCategoryTree(
        buildCategoryTree(categoriesList, { filterType: type === 'income' ? 'income' : 'expense' })
    );
    const assetHierarchy = buildAccountHierarchy(accountsList.filter(a => a.type !== 'credit'), accountsList);
    const liabilityHierarchy = buildAccountHierarchy(accountsList.filter(a => a.type === 'credit'), accountsList);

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
                        <div className="amount-input-wrapper">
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
                                className={fieldErrors.amount ? 'input-has-error' : ''}
                                autoFocus
                            />
                        </div>
                        {fieldErrors.amount && <span className="field-error-text">{fieldErrors.amount}</span>}
                    </div>

                    {type === 'transfer' ? (
                        <div className="form-row">
                            <div className="form-group">
                                <label>From Account</label>
                                <select
                                    value={accountId || accountsList.find(a => a.name === account)?.id || ''}
                                    onChange={(e) => {
                                        const id = e.target.value;
                                        const found = accountsList.find(a => a.id === id);
                                        setAccountId(id);
                                        setAccount(found ? found.name : '');
                                        if (fieldErrors.account) setFieldErrors(prev => ({ ...prev, account: '' }));
                                    }}
                                    className={fieldErrors.account ? 'input-has-error' : ''}
                                >
                                    <option value="" disabled>Select source account</option>
                                    <optgroup label="🏦 Liquid Assets (Banks, Wallets, Cash)">
                                        {assetHierarchy.parentGroups.map(group => (
                                            <React.Fragment key={group.account.id}>
                                                <option disabled value="">
                                                    ── {group.account.name} ──
                                                </option>
                                                {group.children.map(child => (
                                                    <option key={child.id} value={child.id}>
                                                        &nbsp;&nbsp;&nbsp;&nbsp;{child.name}
                                                    </option>
                                                ))}
                                            </React.Fragment>
                                        ))}
                                        {assetHierarchy.standaloneAccounts.map(acc => (
                                            <option key={acc.id} value={acc.id}>
                                                {acc.name}
                                            </option>
                                        ))}
                                    </optgroup>
                                    <optgroup label="💳 Liabilities (Credit Cards)">
                                        {liabilityHierarchy.parentGroups.map(group => (
                                            <React.Fragment key={group.account.id}>
                                                <option disabled value="">
                                                    ── {group.account.name} ──
                                                </option>
                                                {group.children.map(child => (
                                                    <option key={child.id} value={child.id}>
                                                        &nbsp;&nbsp;&nbsp;&nbsp;{child.name}
                                                    </option>
                                                ))}
                                            </React.Fragment>
                                        ))}
                                        {liabilityHierarchy.standaloneAccounts.map(acc => (
                                            <option key={acc.id} value={acc.id}>
                                                {acc.name}
                                            </option>
                                        ))}
                                    </optgroup>
                                </select>
                                {fieldErrors.account && <span className="field-error-text">{fieldErrors.account}</span>}
                            </div>
                            <div className="form-group">
                                <label>To Account</label>
                                <select
                                    value={toAccountId || accountsList.find(a => a.name === toAccount)?.id || ''}
                                    onChange={(e) => {
                                        const id = e.target.value;
                                        const found = accountsList.find(a => a.id === id);
                                        setToAccountId(id);
                                        setToAccount(found ? found.name : '');
                                        if (fieldErrors.toAccount) setFieldErrors(prev => ({ ...prev, toAccount: '' }));
                                    }}
                                    className={fieldErrors.toAccount ? 'input-has-error' : ''}
                                >
                                    <option value="" disabled>Select destination account</option>
                                    <optgroup label="🏦 Liquid Assets (Banks, Wallets, Cash)">
                                        {assetHierarchy.parentGroups.map(group => (
                                            <React.Fragment key={group.account.id}>
                                                <option disabled value="">
                                                    ── {group.account.name} ──
                                                </option>
                                                {group.children.map(child => {
                                                    const isSource = child.id === accountId || child.name === account;
                                                    return (
                                                        <option key={child.id} value={child.id} disabled={isSource}>
                                                            &nbsp;&nbsp;&nbsp;&nbsp;{child.name} {isSource ? '(Source)' : ''}
                                                        </option>
                                                    );
                                                })}
                                            </React.Fragment>
                                        ))}
                                        {assetHierarchy.standaloneAccounts.map(acc => {
                                            const isSource = acc.id === accountId || acc.name === account;
                                            return (
                                                <option key={acc.id} value={acc.id} disabled={isSource}>
                                                    {acc.name} {isSource ? '(Source)' : ''}
                                                </option>
                                            );
                                        })}
                                    </optgroup>
                                    <optgroup label="💳 Liabilities (Pay Credit Card Bill)">
                                        {liabilityHierarchy.parentGroups.map(group => (
                                            <React.Fragment key={group.account.id}>
                                                <option disabled value="">
                                                    ── {group.account.name} ──
                                                </option>
                                                {group.children.map(child => {
                                                    const isSource = child.id === accountId || child.name === account;
                                                    return (
                                                        <option key={child.id} value={child.id} disabled={isSource}>
                                                            &nbsp;&nbsp;&nbsp;&nbsp;{child.name} (Credit Card Payment) {isSource ? '(Source)' : ''}
                                                        </option>
                                                    );
                                                })}
                                            </React.Fragment>
                                        ))}
                                        {liabilityHierarchy.standaloneAccounts.map(acc => {
                                            const isSource = acc.id === accountId || acc.name === account;
                                            return (
                                                <option key={acc.id} value={acc.id} disabled={isSource}>
                                                    {acc.name} (Credit Card Payment) {isSource ? '(Source)' : ''}
                                                </option>
                                            );
                                        })}
                                    </optgroup>
                                </select>
                                {fieldErrors.toAccount && <span className="field-error-text">{fieldErrors.toAccount}</span>}
                            </div>
                        </div>
                    ) : (
                        <div className="form-row">
                            <div className="form-group">
                                <label>Category</label>
                                <select
                                    value={category}
                                    onChange={(e) => {
                                        setCategory(e.target.value);
                                        if (fieldErrors.category) setFieldErrors(prev => ({ ...prev, category: '' }));
                                    }}
                                    className={fieldErrors.category ? 'input-has-error' : ''}
                                >
                                    <option value="" disabled>Select category</option>
                                    {filteredCategories.length > 0 ? (
                                        filteredCategories.map(catItem => {
                                            const prefix = catItem.depth > 0 ? `${'\u00A0\u00A0'.repeat(catItem.depth)}↳ ` : '';
                                            return (
                                                <option key={catItem.id || catItem.name} value={catItem.name}>
                                                    {prefix}{catItem.name}
                                                </option>
                                            );
                                        })
                                    ) : (
                                        <>
                                            <option value="Food & Dining">Food & Dining</option>
                                            <option value="Transportation">Transportation</option>
                                            <option value="Housing & Rent">Housing & Rent</option>
                                            <option value="Utilities & Bills">Utilities & Bills</option>
                                            <option value="Salary / Income">Salary / Income</option>
                                        </>
                                    )}
                                </select>
                                {fieldErrors.category && <span className="field-error-text">{fieldErrors.category}</span>}
                            </div>

                            <div className="form-group">
                                <label>Account / Wallet</label>
                                <select
                                    value={accountId || accountsList.find(a => a.name === account)?.id || ''}
                                    onChange={(e) => {
                                        const id = e.target.value;
                                        const found = accountsList.find(a => a.id === id);
                                        setAccountId(id);
                                        setAccount(found ? found.name : '');
                                        if (fieldErrors.account) setFieldErrors(prev => ({ ...prev, account: '' }));
                                    }}
                                    className={fieldErrors.account ? 'input-has-error' : ''}
                                >
                                    <option value="" disabled>Select account</option>
                                    {accountsList.length > 0 ? (
                                        <>
                                            <optgroup label="🏦 Liquid Assets (Banks, Wallets, Cash)">
                                                {assetHierarchy.parentGroups.map(group => (
                                                    <React.Fragment key={group.account.id}>
                                                        <option disabled value="">
                                                            ── {group.account.name} ──
                                                        </option>
                                                        {group.children.map(child => (
                                                            <option key={child.id} value={child.id}>
                                                                &nbsp;&nbsp;&nbsp;&nbsp;{child.name}
                                                            </option>
                                                        ))}
                                                    </React.Fragment>
                                                ))}
                                                {assetHierarchy.standaloneAccounts.map(acc => (
                                                    <option key={acc.id} value={acc.id}>
                                                        {acc.name}
                                                    </option>
                                                ))}
                                            </optgroup>
                                            <optgroup label="💳 Liabilities (Credit Cards)">
                                                {liabilityHierarchy.parentGroups.map(group => (
                                                    <React.Fragment key={group.account.id}>
                                                        <option disabled value="">
                                                            ── {group.account.name} ──
                                                        </option>
                                                        {group.children.map(child => (
                                                            <option key={child.id} value={child.id}>
                                                                &nbsp;&nbsp;&nbsp;&nbsp;{child.name}
                                                            </option>
                                                        ))}
                                                    </React.Fragment>
                                                ))}
                                                {liabilityHierarchy.standaloneAccounts.map(acc => (
                                                    <option key={acc.id} value={acc.id}>
                                                        {acc.name}
                                                    </option>
                                                ))}
                                            </optgroup>
                                        </>
                                    ) : (
                                        <>
                                            <option value="Cash on Hand">Cash on Hand</option>
                                            <option value="BPI Personal">BPI Personal</option>
                                            <option value="GCash">GCash</option>
                                            <option value="Maya">Maya</option>
                                        </>
                                    )}
                                </select>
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

