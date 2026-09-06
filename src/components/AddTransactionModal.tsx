import React, { useState, useEffect } from 'react';
import { X } from 'lucide-react';
import { addTransaction, updateTransaction, getAccounts, getCategories } from '../firebase/db';
import type { Transaction, Account, Category } from '../firebase/db';
import { useAuth } from '../context/AuthContext';
import './AddTransactionModal.css';

interface AddTransactionModalProps {
    isOpen: boolean;
    onClose: () => void;
    transactionToEdit?: Transaction | null;
}

export default function AddTransactionModal({ isOpen, onClose, transactionToEdit }: AddTransactionModalProps) {
    const { user } = useAuth();

    const [type, setType] = useState<'expense' | 'income' | 'transfer'>('expense');
    const [amount, setAmount] = useState('');
    const [category, setCategory] = useState('');
    const [account, setAccount] = useState('');
    const [toAccount, setToAccount] = useState('');
    const [merchant, setMerchant] = useState('');
    const [note, setNote] = useState('');
    const [date, setDate] = useState(new Date().toISOString().split('T')[0]);
    const [formError, setFormError] = useState<string | null>(null);

    const [accountsList, setAccountsList] = useState<Account[]>([]);
    const [categoriesList, setCategoriesList] = useState<Category[]>([]);
    const [isSubmitting, setIsSubmitting] = useState(false);

    // Fetch dynamic accounts & categories whenever modal opens
    useEffect(() => {
        if (!user || !isOpen) return;

        const loadData = async () => {
            try {
                const [accs, cats] = await Promise.all([
                    getAccounts(user.uid),
                    getCategories(user.uid)
                ]);
                setAccountsList(accs);
                setCategoriesList(cats);
            } catch (err) {
                console.error("Error loading accounts/categories: ", err);
            }
        };

        loadData();
    }, [user, isOpen]);

    // Populate form if in Edit mode, or reset if in Create mode
    useEffect(() => {
        setFormError(null);
        if (transactionToEdit) {
            setType(transactionToEdit.type || 'expense');
            setAmount(transactionToEdit.amount?.toString() || '');
            setCategory(transactionToEdit.category || '');
            setAccount(transactionToEdit.account || '');
            setToAccount(transactionToEdit.toAccount || '');
            setMerchant(transactionToEdit.merchant || '');
            setNote(transactionToEdit.note || '');
            setDate(transactionToEdit.date ? transactionToEdit.date.toISOString().split('T')[0] : new Date().toISOString().split('T')[0]);
        } else {
            setType('expense');
            setAmount('');
            setCategory('');
            setAccount('');
            setToAccount('');
            setMerchant('');
            setNote('');
            setDate(new Date().toISOString().split('T')[0]);
        }
    }, [transactionToEdit, isOpen]);

    if (!isOpen) return null;

    const filteredCategories = categoriesList.filter(c => c.type === (type === 'income' ? 'income' : 'expense'));

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) return;

        setFormError(null);

        if (type === 'transfer') {
            if (!account || !toAccount) {
                setFormError('Please specify both source and destination accounts.');
                return;
            }
            if (account === toAccount) {
                setFormError('Source and destination accounts must be different.');
                return;
            }
        }

        setIsSubmitting(true);
        try {
            const selectedAcc = accountsList.find(a => a.name === account);
            const selectedToAcc = type === 'transfer' ? accountsList.find(a => a.name === toAccount) : undefined;
            const selectedCat = type !== 'transfer' ? categoriesList.find(c => c.name === category) : undefined;

            const txPayload: Omit<Transaction, 'id' | 'createdAt'> = {
                userId: user.uid,
                type,
                amount: parseFloat(amount),
                category: type === 'transfer' ? 'Transfer' : (category || (type === 'income' ? 'Salary / Income' : 'General Expense')),
                categoryId: selectedCat?.id,
                account: account || 'Cash on Hand',
                accountId: selectedAcc?.id,
                toAccount: type === 'transfer' ? toAccount : undefined,
                toAccountId: selectedToAcc?.id,
                merchant: type !== 'transfer' ? (merchant.trim() || undefined) : undefined,
                note: note.trim() || undefined,
                date: new Date(`${date}T12:00:00`)
            };

            if (transactionToEdit && transactionToEdit.id) {
                await updateTransaction(transactionToEdit.id, txPayload);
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
                                onChange={(e) => setAmount(e.target.value)}
                                placeholder="0.00"
                                step="0.01"
                                min="0.01"
                                required
                                autoFocus
                            />
                        </div>
                    </div>

                    {type === 'transfer' ? (
                        <div className="form-row">
                            <div className="form-group">
                                <label>From Account</label>
                                <select value={account} onChange={(e) => setAccount(e.target.value)} required>
                                    <option value="" disabled>Select source account</option>
                                    {accountsList.map(acc => (
                                        <option key={acc.id || acc.name} value={acc.name}>
                                            {acc.name}
                                        </option>
                                    ))}
                                </select>
                            </div>
                            <div className="form-group">
                                <label>To Account</label>
                                <select value={toAccount} onChange={(e) => setToAccount(e.target.value)} required>
                                    <option value="" disabled>Select destination account</option>
                                    {accountsList.map(acc => (
                                        <option key={acc.id || acc.name} value={acc.name} disabled={acc.name === account}>
                                            {acc.name} {acc.name === account ? '(Source)' : ''}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        </div>
                    ) : (
                        <div className="form-row">
                            <div className="form-group">
                                <label>Category</label>
                                <select value={category} onChange={(e) => setCategory(e.target.value)} required>
                                    <option value="" disabled>Select category</option>
                                    {filteredCategories.length > 0 ? (
                                        filteredCategories.map(cat => (
                                            <option key={cat.id || cat.name} value={cat.name}>
                                                {cat.name}
                                            </option>
                                        ))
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
                            </div>

                            <div className="form-group">
                                <label>Account / Wallet</label>
                                <select value={account} onChange={(e) => setAccount(e.target.value)} required>
                                    <option value="" disabled>Select account</option>
                                    {accountsList.length > 0 ? (
                                        accountsList.map(acc => (
                                            <option key={acc.id || acc.name} value={acc.name}>
                                                {acc.name}
                                            </option>
                                        ))
                                    ) : (
                                        <>
                                            <option value="Cash on Hand">Cash on Hand</option>
                                            <option value="BPI Personal">BPI Personal</option>
                                            <option value="GCash">GCash</option>
                                            <option value="Maya">Maya</option>
                                        </>
                                    )}
                                </select>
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
                                onChange={(e) => setDate(e.target.value)}
                                required
                            />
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

