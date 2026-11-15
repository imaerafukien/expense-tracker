/**
 * @purpose Batch transaction entry and editing dialog supporting multi-row input, category splitting, transfers, and debt linkage.
 */

import React, { useState, useEffect, useMemo, useCallback, useRef, useId } from 'react';
import { X, Plus, Trash2, ChevronDown, Lock } from 'lucide-react';

import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';

import {
    addTransactionsBatch,
    updateTransaction,
    addCategory,
    addDebtRecord,
    addContact,
    isDebtRepaymentTransaction
} from '../firebase/db';
import type { Transaction, CategorySplit } from '../firebase/db';

import { buildAccountSelectOptions, getLeafAccounts } from '../utils/accountHierarchy';
import { buildCategoryTree, flattenCategoryTree } from '../utils/categoryTree';
import { formatLocalDateToInput } from '../utils/formatters';
import { validateTransactionForm, validatePositiveAmount, validateDateString } from '../utils/validators';

import { Combobox, type ComboboxOption } from './Combobox';

import './AddTransactionModal.css';

interface AddTransactionModalProps {
    isOpen: boolean;
    onClose: () => void;
    transactionToEdit?: Transaction | null;
}

/**
 * @purpose State representation for an individual split item within a multi-category split transaction.
 */
export interface SplitRowState {
    id: string;
    category: string;
    categoryId?: string;
    amount: string;
    isReceivable: boolean;
    contactId?: string;
    contactName?: string;
}

/**
 * @purpose Form state model for an individual transaction row in the batch creation grid.
 */
export interface TransactionRow {
    rowId: string;
    type: 'expense' | 'income' | 'transfer' | 'debt';
    debtType?: 'receivable' | 'payable';
    contactId?: string;
    contactName?: string;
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
    isSplitExpanded?: boolean;
    splits?: SplitRowState[];
}

function createEmptyRow(
    defaultDate = formatLocalDateToInput(),
    defaultAccountId = '',
    defaultAccountName = ''
): TransactionRow {
    const rowId = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2);
    return {
        rowId,
        type: 'expense',
        debtType: 'receivable',
        amount: '',
        category: '',
        categoryId: '',
        account: defaultAccountName,
        accountId: defaultAccountId,
        toAccount: '',
        toAccountId: '',
        merchant: '',
        note: '',
        date: defaultDate,
        errors: {},
        isSplitExpanded: false,
        splits: []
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
        !row.note.trim() &&
        !row.contactId &&
        (!row.splits || row.splits.length === 0)
    );
}

/**
 * @purpose Render batch transaction entry modal with real-time validation, category splitting, and debt generation.
 * @primitive AddTransactionModal React component.
 * @sideEffects Commits batch transaction mutations to Firestore and updates financial context.
 */
export default function AddTransactionModal({ isOpen, onClose, transactionToEdit }: AddTransactionModalProps) {
    const { user } = useAuth();
    const {
        accounts: accountsList,
        categories: categoriesList,
        contacts: contactsList,
        refreshCategories,
        refreshContacts
    } = useFinancialData();

    const isEditMode = Boolean(transactionToEdit && transactionToEdit.id);
    const isRepaymentEdit = isEditMode && Boolean(transactionToEdit && isDebtRepaymentTransaction(transactionToEdit));
    const modalTitleId = useId();

    const leafAccounts = useMemo(() => getLeafAccounts(accountsList), [accountsList]);
    const defaultLeaf = useMemo(() => {
        return leafAccounts.find(a => a.isDefault) || leafAccounts.find(a => a.type === 'wallet') || leafAccounts[0] || accountsList[0];
    }, [leafAccounts, accountsList]);

    const [rows, setRows] = useState<TransactionRow[]>(() =>
        isEditMode ? [] : [
            createEmptyRow(formatLocalDateToInput(), defaultLeaf?.id || '', defaultLeaf?.name || ''),
            createEmptyRow(formatLocalDateToInput(), defaultLeaf?.id || '', defaultLeaf?.name || '')
        ]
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

                const initialSplits: SplitRowState[] = (transactionToEdit.categorySplits || []).map(s => ({
                    id: s.id || Math.random().toString(36).slice(2),
                    category: s.category,
                    categoryId: s.categoryId,
                    amount: s.amount ? s.amount.toString() : '',
                    isReceivable: Boolean(s.isReceivable),
                    contactId: s.contactId,
                    contactName: s.contactName
                }));

                const isRepaymentTx = isDebtRepaymentTransaction(transactionToEdit);
                const isDebtTx = !isRepaymentTx && (transactionToEdit.category === 'Debt / Receivable' || Boolean(transactionToEdit.debtType));
                const repaymentType: 'income' | 'expense' = transactionToEdit.debtType === 'receivable' ? 'income' : transactionToEdit.debtType === 'payable' ? 'expense' : ((transactionToEdit.type as 'income' | 'expense') || 'income');

                setRows([{
                    rowId: transactionToEdit.id || 'edit-row',
                    type: isRepaymentTx ? repaymentType : (isDebtTx ? 'debt' : (transactionToEdit.type || 'expense')),
                    debtType: transactionToEdit.debtType || (transactionToEdit.type === 'income' ? 'payable' : 'receivable'),
                    contactId: transactionToEdit.contactId,
                    contactName: transactionToEdit.contactName,
                    amount: transactionToEdit.amount != null ? transactionToEdit.amount.toString() : '',
                    category: isRepaymentTx ? 'Debt Repayment' : (transactionToEdit.category || ''),
                    categoryId: resolvedCatId,
                    account: transactionToEdit.account || '',
                    accountId: resolvedAccId,
                    toAccount: transactionToEdit.toAccount || '',
                    toAccountId: resolvedToAccId,
                    merchant: transactionToEdit.merchant || '',
                    note: transactionToEdit.note || '',
                    date: formatLocalDateToInput(transactionToEdit.date),
                    errors: {},
                    isSplitExpanded: initialSplits.length > 0,
                    splits: initialSplits
                }]);
            } else {
                setRows([
                    createEmptyRow(formatLocalDateToInput(), defaultLeaf?.id || '', defaultLeaf?.name || ''),
                    createEmptyRow(formatLocalDateToInput(), defaultLeaf?.id || '', defaultLeaf?.name || '')
                ]);
            }

            initializedSessionRef.current = { wasOpen: true, editId: currentEditId };
        } else if (transactionToEdit) {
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
    }, [transactionToEdit, isOpen, accountsList, categoriesList, defaultLeaf]);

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

    // Precompute expense and income category options for comboboxes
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

    const contactOptions = useMemo<ComboboxOption[]>(() => {
        return (contactsList || []).map(c => ({
            id: c.id || '',
            label: c.name,
            sublabel: c.currentBalance !== undefined
                ? (c.currentBalance > 0 ? `Owes you ₱${c.currentBalance.toFixed(2)}` : c.currentBalance < 0 ? `You owe ₱${Math.abs(c.currentBalance).toFixed(2)}` : 'Settled')
                : undefined
        }));
    }, [contactsList]);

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

    // Inline contact creation
    const handleCreateContactInline = useCallback(async (newContactName: string): Promise<string | void> => {
        if (!user) throw new Error('You must be signed in to create a contact.');
        try {
            const id = await addContact({
                userId: user.uid,
                name: newContactName,
                currentBalance: 0
            });
            if (refreshContacts) {
                await refreshContacts();
            }
            return id;
        } catch (err) {
            console.error('Error creating contact inline:', err);
            throw err;
        }
    }, [user, refreshContacts]);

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

    const handleRowTypeChange = useCallback((rowId: string, newType: 'expense' | 'income' | 'transfer' | 'debt') => {
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            let newCategory = r.category;
            let newCategoryId = r.categoryId;
            let newToAccount = r.toAccount;
            let newToAccountId = r.toAccountId;
            let newMerchant = r.merchant;
            let newAccountId = r.accountId;
            let newAccount = r.account;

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
            } else if (newType === 'debt') {
                newCategory = 'Debt / Receivable';
                newCategoryId = '';
                newToAccount = '';
                newToAccountId = '';
                if (!newAccountId && defaultLeaf?.id) {
                    newAccountId = defaultLeaf.id;
                    newAccount = defaultLeaf.name;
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
                debtType: r.debtType || 'receivable',
                account: newAccount,
                accountId: newAccountId,
                category: newCategory,
                categoryId: newCategoryId,
                toAccount: newToAccount,
                toAccountId: newToAccountId,
                merchant: newMerchant,
                errors: updatedErrors
            };
        }));
    }, [expenseCategoryOptions, incomeCategoryOptions, defaultLeaf]);

    // Split Row Handlers
    const handleToggleSplit = useCallback((rowId: string) => {
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            const expanding = !r.isSplitExpanded;
            let initialSplits = r.splits || [];
            if (expanding && initialSplits.length === 0) {
                const totalAmt = parseFloat(r.amount);
                const split1Amt = !isNaN(totalAmt) && totalAmt > 0 ? (Math.round(totalAmt * 100) / 100).toString() : '';
                initialSplits = [
                    {
                        id: Math.random().toString(36).slice(2),
                        category: r.category || 'Food & Dining',
                        categoryId: r.categoryId || '',
                        amount: split1Amt,
                        isReceivable: false,
                        contactId: '',
                        contactName: ''
                    },
                    {
                        id: Math.random().toString(36).slice(2),
                        category: '',
                        categoryId: '',
                        amount: '',
                        isReceivable: false,
                        contactId: '',
                        contactName: ''
                    }
                ];
            }
            return {
                ...r,
                isSplitExpanded: expanding,
                splits: initialSplits
            };
        }));
    }, []);

    const handleUpdateSplit = useCallback((rowId: string, splitId: string, updates: Partial<SplitRowState>) => {
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            const updatedSplits = (r.splits || []).map(s => s.id === splitId ? { ...s, ...updates } : s);
            return { ...r, splits: updatedSplits };
        }));
    }, []);

    const handleAddSplitItem = useCallback((rowId: string) => {
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            const newSplit: SplitRowState = {
                id: Math.random().toString(36).slice(2),
                category: '',
                categoryId: '',
                amount: '',
                isReceivable: false,
                contactId: '',
                contactName: ''
            };
            return { ...r, splits: [...(r.splits || []), newSplit] };
        }));
    }, []);

    const handleRemoveSplitItem = useCallback((rowId: string, splitId: string) => {
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            const updated = (r.splits || []).filter(s => s.id !== splitId);
            return { ...r, splits: updated };
        }));
    }, []);

    const handleAddRow = useCallback(() => {
        setRows(prev => {
            const lastDate = prev.length > 0 ? prev[prev.length - 1].date : formatLocalDateToInput();
            return [...prev, createEmptyRow(lastDate, defaultLeaf?.id || '', defaultLeaf?.name || '')];
        });
    }, [defaultLeaf]);

    const handleRemoveOrClearRow = useCallback((rowId: string) => {
        setRows(prev => {
            if (prev.length <= 1) {
                const target = prev.find(r => r.rowId === rowId);
                return [createEmptyRow(target ? target.date : formatLocalDateToInput(), defaultLeaf?.id || '', defaultLeaf?.name || '')];
            }
            return prev.filter(r => r.rowId !== rowId);
        });
    }, [defaultLeaf]);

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
        }> = [];

        const regularTxPayloads: Transaction[] = [];
        const debtActions: Array<Parameters<typeof addDebtRecord>[0]> = [];

        for (const row of targetRows) {
            if (row.type === 'debt') {
                const amountCheck = validatePositiveAmount(row.amount, 'Amount');
                const rowErrors: Record<string, string> = {};
                if (!amountCheck.isValid) {
                    rowErrors.amount = amountCheck.error!;
                }
                if (!row.contactId) {
                    rowErrors.category = 'Please select a contact for this debt / receivable.';
                }
                const selectedAcc = accountsList.find(a => (row.accountId && a.id === row.accountId) || a.name === row.account);
                if (!selectedAcc && !row.account) {
                    rowErrors.account = 'Please select a leaf account.';
                }
                const dateCheck = validateDateString(row.date, 'Date');
                if (!dateCheck.isValid) {
                    rowErrors.date = dateCheck.error!;
                }

                if (Object.keys(rowErrors).length > 0) {
                    hasValidationErrors = true;
                    validationResults.push({
                        rowId: row.rowId,
                        isValid: false,
                        errors: rowErrors
                    });
                } else {
                    validationResults.push({
                        rowId: row.rowId,
                        isValid: true,
                        errors: {}
                    });
                    if (isEditMode) {
                        const isReceivable = (row.debtType || 'receivable') === 'receivable';
                        regularTxPayloads.push({
                            userId: user.uid,
                            type: isReceivable ? 'expense' : 'income',
                            amount: amountCheck.parsedAmount!,
                            category: 'Debt / Receivable',
                            debtType: row.debtType || 'receivable',
                            contactId: row.contactId,
                            contactName: row.contactName || contactsList.find(c => c.id === row.contactId)?.name || 'Contact',
                            account: selectedAcc?.name || row.account,
                            accountId: selectedAcc?.id || row.accountId,
                            merchant: row.merchant,
                            note: row.note || (row.debtType === 'payable' ? `Borrowed from ${row.contactName}` : `Lent to ${row.contactName}`),
                            date: dateCheck.parsedDate!,
                            debtRecordId: transactionToEdit?.debtRecordId
                        });
                    } else {
                        debtActions.push({
                            userId: user.uid,
                            contactId: row.contactId!,
                            contactName: row.contactName || contactsList.find(c => c.id === row.contactId)?.name || 'Contact',
                            accountId: selectedAcc?.id || row.accountId || undefined,
                            accountName: selectedAcc?.name || row.account || undefined,
                            type: row.debtType || 'receivable',
                            amount: amountCheck.parsedAmount!,
                            amountSettled: 0,
                            remainingAmount: amountCheck.parsedAmount!,
                            status: 'pending',
                            notes: row.note || row.merchant || (row.debtType === 'payable' ? `Borrowed from ${row.contactName}` : `Lent to ${row.contactName}`),
                            createdAt: dateCheck.parsedDate!
                        });
                    }
                }
                continue;
            }

            // Normal Expense / Income / Transfer row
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
                type: row.type as 'expense' | 'income' | 'transfer',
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

            const rowErrors: Record<string, string> = { ...validation.errors };

            // Check splits if expanded
            let convertedSplits: CategorySplit[] | undefined;
            if (row.isSplitExpanded && row.splits && row.splits.length > 0) {
                const totalAmt = parseFloat(row.amount);
                let splitSum = 0;
                let splitHasErrors = false;

                convertedSplits = [];
                for (const split of row.splits) {
                    const sAmt = parseFloat(split.amount);
                    if (isNaN(sAmt) || sAmt <= 0) {
                        splitHasErrors = true;
                    } else {
                        splitSum += sAmt;
                    }
                    if (!split.category.trim() && !split.isReceivable) {
                        splitHasErrors = true;
                    }
                    if (split.isReceivable && !split.contactId) {
                        splitHasErrors = true;
                        rowErrors.splits = 'Please select a contact for items marked as receivable.';
                    }
                    convertedSplits.push({
                        id: split.id,
                        category: split.isReceivable ? 'Account Receivable' : (split.category || 'General Expense'),
                        categoryId: split.categoryId,
                        amount: isNaN(sAmt) ? 0 : Math.round(sAmt * 100) / 100,
                        isReceivable: split.isReceivable,
                        contactId: split.contactId,
                        contactName: split.contactName
                    });
                }

                const diff = Math.abs(Math.round((splitSum - totalAmt) * 100) / 100);
                if (diff >= 0.01) {
                    splitHasErrors = true;
                    rowErrors.splits = `Sum of splits (₱${splitSum.toFixed(2)}) must equal transaction total (₱${totalAmt.toFixed(2)}).`;
                }
                if (splitHasErrors && !rowErrors.splits) {
                    rowErrors.splits = 'Please check split categories and amounts.';
                }
            }

            if (!validation.isValid || !validation.sanitizedData || Object.keys(rowErrors).length > 0) {
                hasValidationErrors = true;
                validationResults.push({
                    rowId: row.rowId,
                    isValid: false,
                    errors: rowErrors
                });
            } else {
                validationResults.push({
                    rowId: row.rowId,
                    isValid: true,
                    errors: {}
                });
                const clean = validation.sanitizedData;
                if (isRepaymentEdit) {
                    const canonicalRepaymentType: 'income' | 'expense' = transactionToEdit?.debtType === 'payable' ? 'expense' : 'income';
                    regularTxPayloads.push({
                        userId: user.uid,
                        type: canonicalRepaymentType,
                        amount: clean.amount,
                        category: 'Debt Repayment',
                        categoryId: clean.categoryId,
                        account: clean.account,
                        accountId: clean.accountId,
                        merchant: clean.merchant,
                        note: clean.note,
                        date: clean.date,
                        debtRecordId: transactionToEdit?.debtRecordId,
                        debtPaymentId: transactionToEdit?.debtPaymentId,
                        contactId: transactionToEdit?.contactId,
                        contactName: transactionToEdit?.contactName,
                        debtType: transactionToEdit?.debtType
                    });
                } else {
                    regularTxPayloads.push({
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
                        date: clean.date,
                        categorySplits: convertedSplits && convertedSplits.length > 0 ? convertedSplits : undefined
                    });
                }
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
            for (const debtAction of debtActions) {
                await addDebtRecord(debtAction);
            }

            if (isEditMode && transactionToEdit?.id) {
                await updateTransaction(user.uid, transactionToEdit.id, regularTxPayloads[0]);
            } else if (regularTxPayloads.length > 0) {
                await addTransactionsBatch(regularTxPayloads);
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
                            <span className="col-header">CATEGORY / CONTACT</span>
                            <span className="col-header">ACCOUNT / WALLET</span>
                            <span className="col-header">MERCHANT / PAYEE (OPT)</span>
                            <span className="col-header">DATE</span>
                            <span className="col-header">NOTES / MEMO (OPT)</span>
                            {!isEditMode && <span className="col-action-header" aria-hidden="true" />}
                        </div>

                        <div className="batch-rows-container">
                            {rows.map((row, index) => {
                                const isUntouched = index > 0 && isRowUntouched(row) && Object.keys(row.errors).length === 0;
                                const totalAmt = parseFloat(row.amount) || 0;
                                const allocatedSum = (row.splits || []).reduce((sum, s) => sum + (parseFloat(s.amount) || 0), 0);

                                return (
                                    <React.Fragment key={row.rowId}>
                                        <div
                                            className={`batch-tx-row ${isUntouched ? 'is-untouched' : ''}`}
                                        >
                                            {/* Cell 1: Type */}
                                            <div className="batch-cell cell-type">
                                                <span className="mobile-cell-label">Type</span>
                                                <div className="type-select-wrapper">
                                                    <select
                                                        value={row.type}
                                                        disabled={isRepaymentEdit}
                                                        onChange={(e) => handleRowTypeChange(row.rowId, e.target.value as 'expense' | 'income' | 'transfer' | 'debt')}
                                                        aria-label="Transaction Type"
                                                    >
                                                        <option value="expense">Expense</option>
                                                        <option value="income">Income</option>
                                                        <option value="transfer">Transfer</option>
                                                        <option value="debt">Debt / Receivable</option>
                                                    </select>
                                                    <ChevronDown size={14} className="type-select-chevron" aria-hidden="true" />
                                                </div>
                                                {isRepaymentEdit && (
                                                    <span className="repayment-locked-badge">Debt Repayment</span>
                                                )}
                                                {!isRepaymentEdit && row.type === 'debt' && (
                                                    <div style={{ marginTop: '0.35rem' }}>
                                                        <select
                                                            className="debt-direction-select"
                                                            value={row.debtType || 'receivable'}
                                                            onChange={(e) => updateRow(row.rowId, { debtType: e.target.value as 'receivable' | 'payable' })}
                                                            aria-label="Debt Direction"
                                                        >
                                                            <option value="receivable">Lent (They owe me)</option>
                                                            <option value="payable">Borrowed (I owe them)</option>
                                                        </select>
                                                    </div>
                                                )}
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
                                                {row.type === 'expense' && !isRepaymentEdit && (
                                                    <button
                                                        type="button"
                                                        className={`btn-split-toggle ${row.isSplitExpanded ? 'active' : ''}`}
                                                        onClick={() => handleToggleSplit(row.rowId)}
                                                    >
                                                        {row.isSplitExpanded ? 'Collapse Splits' : 'Split Transaction'}
                                                    </button>
                                                )}
                                            </div>

                                            {/* Cell 3: Category or Contact or From Account */}
                                            <div className="batch-cell cell-category">
                                                <span className="mobile-cell-label">
                                                    {isRepaymentEdit ? 'Category / Contact' : row.type === 'transfer' ? 'From Account' : row.type === 'debt' ? 'Contact' : 'Category'}
                                                </span>
                                                {isRepaymentEdit ? (
                                                    <div className="repayment-locked-field" title="Category and contact are locked for debt repayments">
                                                        <Lock size={12} className="mr-1 inline" />
                                                        <span className="truncate">Debt Repayment · {row.contactName || transactionToEdit?.contactName || 'Linked Contact'}</span>
                                                    </div>
                                                ) : row.type === 'transfer' ? (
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
                                                ) : row.type === 'debt' ? (
                                                    <Combobox
                                                        value={row.contactId || ''}
                                                        onChange={(val, opt) => {
                                                            const found = contactsList.find(c => c.id === val);
                                                            updateRow(row.rowId, {
                                                                contactId: val,
                                                                contactName: found ? found.name : (opt?.label || val),
                                                                category: 'Debt / Receivable',
                                                                errors: { ...row.errors, category: '' }
                                                            });
                                                        }}
                                                        options={contactOptions}
                                                        placeholder="Select contact..."
                                                        hasError={!!row.errors.category}
                                                        hasCreateAction={true}
                                                        onCreate={handleCreateContactInline}
                                                        createPromptPrefix="Add contact"
                                                        ariaLabel="Contact"
                                                    />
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
                                                {!isRepaymentEdit && (row.type === 'transfer'
                                                    ? row.errors.account && <span className="field-error-text">{row.errors.account}</span>
                                                    : row.errors.category && <span className="field-error-text">{row.errors.category}</span>
                                                )}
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

                                        {/* Split Transaction Sub-Panel */}
                                        {row.isSplitExpanded && (
                                            <div className="split-panel">
                                                <div className="split-panel-header">
                                                    <span>Itemized Breakdown & Receivables</span>
                                                    <div className="split-summary-badge">
                                                        Allocated: ₱{allocatedSum.toFixed(2)} / ₱{totalAmt.toFixed(2)}
                                                        {Math.abs(allocatedSum - totalAmt) >= 0.01 && (
                                                            <span className="split-diff-alert">
                                                                ({allocatedSum > totalAmt ? '+' : '-'}₱{Math.abs(allocatedSum - totalAmt).toFixed(2)})
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>

                                                {row.errors.splits && (
                                                    <div className="split-error-text">{row.errors.splits}</div>
                                                )}

                                                <div className="split-items-list">
                                                    {(row.splits || []).map((split, sIdx) => (
                                                        <div key={split.id} className="split-item-row">
                                                            <div className="split-col-cat">
                                                                {split.isReceivable ? (
                                                                    <span className="receivable-pill">Receivable</span>
                                                                ) : (
                                                                    <Combobox
                                                                        value={split.categoryId || split.category}
                                                                        onChange={(val, opt) => {
                                                                            const matchedCat = categoriesList.find(c => c.id === (opt?.id || val));
                                                                            handleUpdateSplit(row.rowId, split.id, {
                                                                                categoryId: matchedCat?.id || opt?.id || '',
                                                                                category: matchedCat?.name || opt?.label || val
                                                                            });
                                                                        }}
                                                                        options={expenseCategoryOptions}
                                                                        placeholder="Split category..."
                                                                        hasCreateAction={true}
                                                                        onCreate={(name) => handleCreateCategory(row.rowId, 'expense', name)}
                                                                        createPromptPrefix="Create category"
                                                                        ariaLabel={`Split ${sIdx + 1} Category`}
                                                                    />
                                                                )}
                                                            </div>
                                                            <div className="split-col-amount">
                                                                <div className="amount-input-wrapper">
                                                                    <span className="currency-symbol">₱</span>
                                                                    <input
                                                                        type="number"
                                                                        step="0.01"
                                                                        placeholder="0.00"
                                                                        value={split.amount}
                                                                        onChange={(e) => handleUpdateSplit(row.rowId, split.id, { amount: e.target.value })}
                                                                        aria-label={`Split ${sIdx + 1} Amount`}
                                                                    />
                                                                </div>
                                                            </div>
                                                            <div className="split-col-receivable">
                                                                <label className="split-receivable-checkbox">
                                                                    <input
                                                                        type="checkbox"
                                                                        checked={split.isReceivable}
                                                                        onChange={(e) => handleUpdateSplit(row.rowId, split.id, {
                                                                            isReceivable: e.target.checked,
                                                                            category: e.target.checked ? 'Account Receivable' : (row.category || 'Food & Dining')
                                                                        })}
                                                                    />
                                                                    <span>Paid for someone</span>
                                                                </label>
                                                            </div>
                                                            <div className="split-col-contact">
                                                                {split.isReceivable ? (
                                                                    <Combobox
                                                                        value={split.contactId || ''}
                                                                        onChange={(val, opt) => {
                                                                            const matched = contactsList.find(c => c.id === val);
                                                                            handleUpdateSplit(row.rowId, split.id, {
                                                                                contactId: val,
                                                                                contactName: matched?.name || opt?.label || val
                                                                            });
                                                                        }}
                                                                        options={contactOptions}
                                                                        placeholder="Select contact..."
                                                                        hasCreateAction={true}
                                                                        onCreate={handleCreateContactInline}
                                                                        createPromptPrefix="Add contact"
                                                                        ariaLabel={`Split ${sIdx + 1} Contact`}
                                                                    />
                                                                ) : (
                                                                    <div className="split-contact-placeholder">Personal expense</div>
                                                                )}
                                                            </div>
                                                            <button
                                                                type="button"
                                                                className="btn-remove-split"
                                                                onClick={() => handleRemoveSplitItem(row.rowId, split.id)}
                                                                aria-label="Remove split line"
                                                            >
                                                                <Trash2 size={13} />
                                                            </button>
                                                        </div>
                                                    ))}
                                                </div>

                                                <button
                                                    type="button"
                                                    className="btn-add-split-item"
                                                    onClick={() => handleAddSplitItem(row.rowId)}
                                                >
                                                    <Plus size={13} /> Add Split Line
                                                </button>
                                            </div>
                                        )}
                                    </React.Fragment>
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
