/**
 * @purpose Batch transaction entry and editing dialog supporting 5 entry modes
 *          (expense, income, transfer, debt, inline debt settlement #29), 4-type splits (#28),
 *          and sanitized duplicate drafts (#15).
 *
 * @primitive AddTransactionModal (Domain: EXP)
 * @sideEffects Commits atomic batch transaction mutations to Firestore via addTransactionsBatch and updateTransaction.
 */

import React, { useState, useEffect, useMemo, useCallback, useRef, useId } from 'react';
import { X, Plus, Trash2, ChevronDown, Lock } from 'lucide-react';

import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';

import {
    addTransactionsBatch,
    updateTransaction,
    addCategory,
    addContact,
    isDebtRepaymentTransaction,
    type Transaction,
    type CategorySplit
} from '../firebase/db';
import type { DebtRecord, TransactionDraftMode } from '../types/accounting';
import { isDebtRecordSettled } from '../utils/splitDebtReconciliation';
import {
    isInvestmentProtectedTransaction,
    RESERVED_NON_OPERATING_CATEGORIES
} from '../utils/investmentLedger';
import {
    DEFAULT_TRANSFER_FEE_CATEGORY,
    formatTransferTotalDebitPreview,
    isTransferFeeLeg,
    resolveTransferFeeCategory
} from '../utils/transferFeeLedger';

import { buildAccountSelectOptions } from '../utils/accountHierarchy';
import {
    formatPaidByAccountLabel,
    formatPaidByContactOptionId,
    isContactFundedExpense,
    normalizeInlinePaidByContactName,
    parsePaidByContactOptionId
} from '../utils/contactFundedExpense';
import {
    buildCategoryTree,
    flattenCategoryTree,
    resolveCategoryHierarchyPath
} from '../utils/categoryTree';
import {
    resolvePreferredLeafAccount,
    writeCachedDefaultAccountId
} from '../utils/defaultAccountPreference';
import { formatCurrency, formatLocalDateToInput } from '../utils/formatters';
import { resolveNumericDraft } from '../utils/mathExpression';
import { MathNumericInput } from './MathNumericInput';
import {
    buildSplitReceivableToggleUpdates,
    createEmptyDraftRow,
    createInitialSplitsForRow,
    findMatchingCategory,
    isDraftRowUntouched,
    isTransactableLeafAccount,
    hydrateTransactionDraftRows,
    switchBorrowedDebtToContactExpense,
    syncUntouchedTransactionDetails,
    transitionDraftRowType,
    validateDraftRow,
    type SplitRowState,
    type TransactionRow
} from '../utils/validators';

import { Combobox, type ComboboxOption } from './Combobox';

import './AddTransactionModal.css';

export type { SplitRowState, TransactionRow };
export type { CategorySplit };

interface AddTransactionModalProps {
    isOpen: boolean;
    onClose: () => void;
    transactionToEdit?: Transaction | null;
    initialDraft?: Partial<Transaction> | null;
    onSelectTransactionToEdit?: (tx: Transaction) => void;
}

/**
 * @purpose Generates a locally unique client identifier for new split allocations.
 */
function generateClientId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return Math.random().toString(36).slice(2);
}

/**
 * @purpose Render batch transaction entry modal with 5 modes, 4-type splits (#28), inline debt settlement (#29),
 *          and duplicate draft hydration (#15).
 * @primitive AddTransactionModal React component.
 * @sideEffects Commits batch transaction mutations to Firestore and updates financial context.
 */
export default function AddTransactionModal({
    isOpen,
    onClose,
    transactionToEdit,
    initialDraft,
    onSelectTransactionToEdit
}: AddTransactionModalProps) {
    const { user } = useAuth();
    const {
        accounts: accountsList,
        categories: categoriesList,
        contacts: contactsList,
        debtRecords: debtRecordsList,
        transactions: transactionsList,
        refreshCategories,
        refreshContacts
    } = useFinancialData();

    const isEditMode = Boolean(transactionToEdit && transactionToEdit.id);
    const isRepaymentEdit = isEditMode && Boolean(transactionToEdit && isDebtRepaymentTransaction(transactionToEdit));
    const isInvestmentLinkedEdit = isEditMode && Boolean(transactionToEdit && isInvestmentProtectedTransaction(transactionToEdit));
    const isTransferFeeLegEdit = isEditMode && Boolean(transactionToEdit && isTransferFeeLeg(transactionToEdit));
    const isStructuralLockedEdit = isInvestmentLinkedEdit || isTransferFeeLegEdit;
    const modalTitleId = useId();
    const explicitAccountChosenRef = useRef<string | null>(null);

    const linkedFeeTransaction = useMemo(() => {
        if (
            !isEditMode ||
            !transactionToEdit ||
            transactionToEdit.type !== 'transfer' ||
            isTransferFeeLeg(transactionToEdit) ||
            !transactionToEdit.feeTransactionId
        ) {
            return null;
        }
        return transactionsList.find((t) => t.id === transactionToEdit.feeTransactionId) || null;
    }, [isEditMode, transactionToEdit, transactionsList]);

    const parentTransferTransaction = useMemo(() => {
        if (!isTransferFeeLegEdit || !transactionToEdit?.transferFeeParentId) {
            return null;
        }
        return transactionsList.find((t) => t.id === transactionToEdit.transferFeeParentId) || null;
    }, [isTransferFeeLegEdit, transactionToEdit, transactionsList]);

    const settledDebtById = useMemo(() => {
        const map = new Map<string, DebtRecord>();
        for (const debt of debtRecordsList || []) {
            if (debt.id && isDebtRecordSettled(debt)) {
                map.set(debt.id, debt);
            }
        }
        return map;
    }, [debtRecordsList]);

    const getPreferredDefaultLeaf = useCallback(
        (explicitId?: string, explicitName?: string) =>
            resolvePreferredLeafAccount(accountsList, {
                userId: user?.uid,
                explicitAccountId: explicitId,
                explicitAccountName: explicitName
            }),
        [accountsList, user?.uid]
    );

    const recordExplicitAccountChoice = useCallback((accountId: string) => {
        if (isEditMode) return;
        const found = accountsList.find(a => a.id === accountId);
        if (found?.id && isTransactableLeafAccount(found, accountsList)) {
            explicitAccountChosenRef.current = found.id;
            writeCachedDefaultAccountId(user?.uid, found.id);
        }
    }, [isEditMode, accountsList, user?.uid]);

    const [rows, setRows] = useState<TransactionRow[]>(() =>
        hydrateTransactionDraftRows({
            transactionToEdit,
            linkedFeeTransaction,
            initialDraft,
            accounts: accountsList,
            categories: categoriesList,
            defaultLeaf: getPreferredDefaultLeaf(
                transactionToEdit?.accountId || initialDraft?.accountId,
                transactionToEdit?.account || initialDraft?.account
            )
        })
    );
    const [formError, setFormError] = useState<string | null>(null);
    const [isSubmitting, setIsSubmitting] = useState(false);

    // Track modal session to avoid wiping form state when context lists update in real time
    const initializedSessionRef = useRef<{ wasOpen: boolean; sessionKey: string | null }>({
        wasOpen: false,
        sessionKey: null
    });

    // Populate row state when modal opens or edit/draft target changes
    useEffect(() => {
        if (!isOpen) {
            initializedSessionRef.current = { wasOpen: false, sessionKey: null };
            explicitAccountChosenRef.current = null;
            return;
        }

        const currentSessionKey = transactionToEdit?.id
            ? `edit:${transactionToEdit.id}`
            : initialDraft
                ? '__draft__'
                : transactionToEdit
                    ? '__legacy_draft__'
                    : '__create__';

        if (!initializedSessionRef.current.wasOpen || initializedSessionRef.current.sessionKey !== currentSessionKey) {
            explicitAccountChosenRef.current = null;
            setFormError(null);
            setRows(
                hydrateTransactionDraftRows({
                    transactionToEdit,
                    linkedFeeTransaction,
                    initialDraft,
                    accounts: accountsList,
                    categories: categoriesList,
                    defaultLeaf: getPreferredDefaultLeaf(
                        transactionToEdit?.accountId || initialDraft?.accountId,
                        transactionToEdit?.account || initialDraft?.account
                    )
                })
            );
            initializedSessionRef.current = { wasOpen: true, sessionKey: currentSessionKey };
        } else if (transactionToEdit || initialDraft) {
            setRows(prev => prev.map(r => {
                const resolvedAccId = r.accountId || (r.account ? accountsList.find(a => a.name === r.account)?.id || '' : '');
                const resolvedToAccId = r.toAccountId || (r.toAccount ? accountsList.find(a => a.name === r.toAccount)?.id || '' : '');
                const preferredCatType: 'expense' | 'income' = r.type === 'income' ? 'income' : 'expense';
                const matchedMainCat = (r.type === 'expense' || r.type === 'income') && (r.categoryId || r.category)
                    ? findMatchingCategory(categoriesList, r.categoryId, r.category, preferredCatType)
                    : undefined;
                const resolvedCatId = r.categoryId || matchedMainCat?.id || '';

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
        } else if (accountsList.length > 0) {
            const preferredLeaf = getPreferredDefaultLeaf();
            if (preferredLeaf?.id) {
                setRows(prev => {
                    let changed = false;
                    const next = prev.map(r => {
                        if (!r.accountId && !r.account && isDraftRowUntouched(r)) {
                            changed = true;
                            return {
                                ...r,
                                accountId: preferredLeaf.id!,
                                account: preferredLeaf.name
                            };
                        }
                        return r;
                    });
                    return changed ? next : prev;
                });
            }
        }
    }, [transactionToEdit, linkedFeeTransaction, initialDraft, isOpen, accountsList, categoriesList, getPreferredDefaultLeaf]);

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

    // Precompute expense, income, contact, and unsettled debt options for comboboxes
    const expenseCategoryOptions = useMemo<ComboboxOption[]>(() => {
        const flattened = flattenCategoryTree(
            buildCategoryTree(categoriesList, { filterType: 'expense' })
        );
        return flattened.map(catItem => {
            const hierarchy = catItem.depth > 0
                ? resolveCategoryHierarchyPath({
                    categoryId: catItem.id,
                    categoryName: catItem.name,
                    categories: categoriesList
                })
                : null;
            return {
                id: catItem.id,
                label: catItem.name,
                sublabel: catItem.depth > 0 ? catItem.fullPath : undefined,
                ancestorPath: hierarchy?.ancestorPath || undefined,
                depth: catItem.depth,
                color: catItem.category.color
            };
        });
    }, [categoriesList]);

    const transferFeeCategoryOptions = useMemo<ComboboxOption[]>(() => {
        const reservedSet = new Set(RESERVED_NON_OPERATING_CATEGORIES.map((c) => c.toLowerCase()));
        const operatingCategories = categoriesList.filter(
            (c) => c.type === 'expense' && !reservedSet.has(c.name.trim().toLowerCase())
        );
        const flattened = flattenCategoryTree(
            buildCategoryTree(operatingCategories, { filterType: 'expense' })
        );
        if (flattened.length === 0) {
            return [{ id: '', label: DEFAULT_TRANSFER_FEE_CATEGORY }];
        }
        return flattened.map((catItem) => {
            const hierarchy = catItem.depth > 0
                ? resolveCategoryHierarchyPath({
                    categoryId: catItem.id,
                    categoryName: catItem.name,
                    categories: operatingCategories
                })
                : null;
            return {
                id: catItem.id,
                label: catItem.name,
                sublabel: catItem.depth > 0 ? catItem.fullPath : undefined,
                ancestorPath: hierarchy?.ancestorPath || undefined,
                depth: catItem.depth,
                color: catItem.category.color
            };
        });
    }, [categoriesList]);

    const incomeCategoryOptions = useMemo<ComboboxOption[]>(() => {
        const flattened = flattenCategoryTree(
            buildCategoryTree(categoriesList, { filterType: 'income' })
        );
        return flattened.map(catItem => {
            const hierarchy = catItem.depth > 0
                ? resolveCategoryHierarchyPath({
                    categoryId: catItem.id,
                    categoryName: catItem.name,
                    categories: categoriesList
                })
                : null;
            return {
                id: catItem.id,
                label: catItem.name,
                sublabel: catItem.depth > 0 ? catItem.fullPath : undefined,
                ancestorPath: hierarchy?.ancestorPath || undefined,
                depth: catItem.depth,
                color: catItem.category.color
            };
        });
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

    const unsettledDebtOptions = useMemo<ComboboxOption[]>(() => {
        return (debtRecordsList || [])
            .map(d => {
                const remaining = d.remainingAmount !== undefined
                    ? d.remainingAmount
                    : Math.max(0, d.amount - (d.amountSettled || 0));
                return { debt: d, remaining };
            })
            .filter(({ debt, remaining }) => debt.status !== 'settled' && remaining > 0.005 && Boolean(debt.id))
            .map(({ debt, remaining }) => ({
                id: debt.id!,
                label: `${debt.contactName} · ${debt.type === 'receivable' ? 'Owes You' : 'You Owe'} ₱${remaining.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
                sublabel: debt.notes || (debt.accountName ? `Via ${debt.accountName}` : 'Unlinked IOU')
            }));
    }, [debtRecordsList]);

    // Inline category creation scoped to row
    const handleCreateCategory = useCallback(async (
        rowId: string,
        rowType: 'expense' | 'income',
        newCategoryName: string,
        errorKey: 'category' | 'feeCategory' = 'category'
    ): Promise<string | void> => {
        if (!user) throw new Error('You must be signed in to create a category.');
        const trimmedName = newCategoryName.trim();
        if (errorKey === 'feeCategory') {
            const isReserved = RESERVED_NON_OPERATING_CATEGORIES.some(
                (reserved) => reserved.toLowerCase() === trimmedName.toLowerCase()
            );
            if (isReserved) {
                const msg = `"${trimmedName}" is a reserved non-operating category and cannot be used for transfer fees.`;
                setRows(prev => prev.map(r => r.rowId === rowId ? {
                    ...r,
                    errors: { ...r.errors, feeCategory: msg }
                } : r));
                throw new Error(msg);
            }
        }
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
                errors: { ...r.errors, [errorKey]: `Could not create "${newCategoryName}". Please try again.` }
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

    // Inline contact creation for Expense "Paid by Someone (Contact / A/P)" Combobox
    const handleCreatePaidByContactInline = useCallback(async (rawName: string): Promise<string> => {
        if (!user) throw new Error('You must be signed in to create a contact.');
        const normalized = normalizeInlinePaidByContactName(rawName);
        if (!normalized) {
            throw new Error('Contact name is required.');
        }
        const existingActive = contactsList.find(
            c => !c.isArchived && c.id && c.name.trim().toLowerCase() === normalized.toLowerCase()
        );
        if (existingActive?.id) {
            return formatPaidByContactOptionId(existingActive.id);
        }
        try {
            const id = await addContact({
                userId: user.uid,
                name: normalized,
                currentBalance: 0
            });
            if (refreshContacts) {
                await refreshContacts();
            }
            return formatPaidByContactOptionId(id);
        } catch (err) {
            console.error('Error creating paid-by contact inline:', err);
            throw err;
        }
    }, [user, contactsList, refreshContacts]);

    // Account options for standard accounts (non-expense modes)
    const accountOptions = useMemo(() => buildAccountSelectOptions(accountsList), [accountsList]);

    // Account + Contact/A/P options for Expense mode (includes archived contact if pinned on edit)
    const getExpenseAccountOptions = useCallback((row: TransactionRow) => {
        const pinnedContact = row.paidByContactId
            ? (() => {
                const match = contactsList.find(c => c.id === row.paidByContactId);
                return {
                    id: row.paidByContactId,
                    name: match?.name || row.paidByContactName || 'Contact',
                    category: match?.category
                };
            })()
            : null;
        return buildAccountSelectOptions(accountsList, {
            paidByContacts: contactsList,
            includePaidByContacts: true,
            pinnedPaidByContact: pinnedContact
        });
    }, [accountsList, contactsList]);

    const handleSwitchBorrowedToContactExpense = useCallback((rowId: string) => {
        setRows(prev => prev.map(r => (
            r.rowId === rowId
                ? switchBorrowedDebtToContactExpense(r, { categories: categoriesList, contacts: contactsList })
                : r
        )));
    }, [categoriesList, contactsList]);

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
        setRows(prev => prev.map(r => r.rowId === rowId ? syncUntouchedTransactionDetails({ ...r, ...updates }) : r));
    }, []);

    const handleRowTypeChange = useCallback((rowId: string, newType: TransactionDraftMode) => {
        const defaultLeaf = getPreferredDefaultLeaf();
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            return transitionDraftRowType(r, newType, {
                accounts: accountsList,
                categories: categoriesList,
                defaultLeaf
            });
        }));
    }, [accountsList, categoriesList, getPreferredDefaultLeaf]);

    const handleSelectDebtToSettle = useCallback((rowId: string, debtId: string) => {
        const selectedDebt = debtRecordsList.find(d => d.id === debtId);
        if (!selectedDebt) {
            updateRow(rowId, {
                debtRecordId: debtId,
                errors: {}
            });
            return;
        }

        const remaining = selectedDebt.remainingAmount !== undefined
            ? selectedDebt.remainingAmount
            : Math.max(0, selectedDebt.amount - (selectedDebt.amountSettled || 0));

        const debtLinkedAcc = selectedDebt.accountId
            ? accountsList.find(a => a.id === selectedDebt.accountId)
            : undefined;
        const canUseDebtAcc = isTransactableLeafAccount(debtLinkedAcc, accountsList);
        const fallbackLeaf = getPreferredDefaultLeaf();

        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            const resolvedAccountId = canUseDebtAcc
                ? debtLinkedAcc!.id!
                : (r.accountId || fallbackLeaf?.id || '');
            const resolvedAccountName = canUseDebtAcc
                ? debtLinkedAcc!.name
                : (r.account || fallbackLeaf?.name || '');

            const updatedErrors = { ...r.errors };
            delete updatedErrors.category;
            delete updatedErrors.amount;

            return syncUntouchedTransactionDetails({
                ...r,
                debtRecordId: selectedDebt.id,
                contactId: selectedDebt.contactId,
                contactName: selectedDebt.contactName,
                debtType: selectedDebt.type,
                category: 'Debt Repayment',
                amount: !r.amount.trim() && remaining > 0 ? remaining.toFixed(2) : r.amount,
                accountId: resolvedAccountId,
                account: resolvedAccountName,
                errors: updatedErrors
            });
        }));
    }, [debtRecordsList, accountsList, getPreferredDefaultLeaf, updateRow]);

    const handleToggleFee = useCallback((rowId: string) => {
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            return {
                ...r,
                isFeeExpanded: !r.isFeeExpanded
            };
        }));
    }, []);

    const handleClearFee = useCallback((rowId: string) => {
        const defaultFeeResolved = resolveTransferFeeCategory(
            DEFAULT_TRANSFER_FEE_CATEGORY,
            undefined,
            categoriesList
        );
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            const updatedErrors = { ...r.errors };
            delete updatedErrors.feeAmount;
            delete updatedErrors.feeCategory;
            return {
                ...r,
                feeAmount: '',
                feeCategory: defaultFeeResolved.feeCategory,
                feeCategoryId: defaultFeeResolved.feeCategoryId || '',
                isFeeExpanded: false,
                errors: updatedErrors
            };
        }));
    }, [categoriesList]);

    // Split Row Handlers (supports expense, income, transfer 1-to-N, and debt 1-to-N)
    const handleToggleSplit = useCallback((rowId: string) => {
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            const expanding = !r.isSplitExpanded;
            if (isEditMode) {
                if (!expanding) {
                    const hasSettledSplit = (r.splits || []).some(s => Boolean(s.debtRecordId && settledDebtById.has(s.debtRecordId))) ||
                        (transactionToEdit?.linkedDebtRecordIds || []).some(id => settledDebtById.has(id));
                    if (hasSettledSplit) {
                        return r;
                    }
                } else if (!isRepaymentEdit && !isContactFundedExpense(transactionToEdit) && transactionToEdit?.debtRecordId && settledDebtById.has(transactionToEdit.debtRecordId)) {
                    return r;
                }
            }
            let initialSplits = r.splits || [];

            if (expanding && initialSplits.length === 0) {
                initialSplits = createInitialSplitsForRow(r, generateClientId);
            }

            const updatedErrors = { ...r.errors };
            delete updatedErrors.splits;
            delete updatedErrors.category;
            return syncUntouchedTransactionDetails({
                ...r,
                isSplitExpanded: expanding,
                splits: initialSplits,
                errors: updatedErrors
            });
        }));
    }, [isEditMode, isRepaymentEdit, settledDebtById, transactionToEdit]);

    const handleUpdateSplit = useCallback((rowId: string, splitId: string, updates: Partial<SplitRowState>) => {
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            const updatedSplits = (r.splits || []).map(s => {
                if (s.id !== splitId) return s;
                if (isEditMode && s.debtRecordId && settledDebtById.has(s.debtRecordId)) {
                    const safeUpdates: Partial<SplitRowState> = { ...updates };
                    delete safeUpdates.amount;
                    delete safeUpdates.contactId;
                    delete safeUpdates.contactName;
                    delete safeUpdates.isReceivable;
                    delete safeUpdates.debtType;
                    return { ...s, ...safeUpdates };
                }
                return { ...s, ...updates };
            });
            const updatedErrors = { ...r.errors };
            delete updatedErrors.splits;
            delete updatedErrors.category;
            return syncUntouchedTransactionDetails({ ...r, splits: updatedSplits, errors: updatedErrors });
        }));
    }, [isEditMode, settledDebtById]);

    const handleAddSplitItem = useCallback((rowId: string) => {
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            let newSplit: SplitRowState;
            if (r.type === 'transfer') {
                newSplit = {
                    id: generateClientId(),
                    category: 'Transfer',
                    amount: '',
                    transactionDetails: '',
                    notes: '',
                    isReceivable: false,
                    toAccountId: '',
                    toAccount: ''
                };
            } else if (r.type === 'debt') {
                newSplit = {
                    id: generateClientId(),
                    category: 'Account Receivable',
                    amount: '',
                    transactionDetails: '',
                    notes: '',
                    isReceivable: true,
                    debtType: r.debtType || 'receivable',
                    contactId: '',
                    contactName: ''
                };
            } else {
                newSplit = {
                    id: generateClientId(),
                    category: '',
                    categoryId: '',
                    amount: '',
                    transactionDetails: '',
                    notes: '',
                    isReceivable: false,
                    contactId: '',
                    contactName: ''
                };
            }
            return syncUntouchedTransactionDetails({ ...r, splits: [...(r.splits || []), newSplit] });
        }));
    }, []);

    const handleRemoveSplitItem = useCallback((rowId: string, splitId: string) => {
        setRows(prev => prev.map(r => {
            if (r.rowId !== rowId) return r;
            const targetSplit = (r.splits || []).find(s => s.id === splitId);
            if (isEditMode && targetSplit?.debtRecordId && settledDebtById.has(targetSplit.debtRecordId)) {
                return r;
            }
            const updated = (r.splits || []).filter(s => s.id !== splitId);
            return syncUntouchedTransactionDetails({ ...r, splits: updated });
        }));
    }, [isEditMode, settledDebtById]);

    /**
     * @purpose Renders the uniform Row 2 metadata inputs (Transaction Details & Notes) on every split card,
     *          remaining editable even when settled split financial controls are locked.
     */
    const renderSplitMetaRow = (rowId: string, split: SplitRowState, sIdx: number, notePlaceholder: string) => (
        <div className="split-item-meta">
            <div className="split-col-details">
                <span className="split-meta-label">Transaction Details</span>
                <input
                    type="text"
                    className="batch-text-input"
                    value={split.transactionDetails || ''}
                    onChange={(e) => handleUpdateSplit(rowId, split.id, { transactionDetails: e.target.value })}
                    placeholder="Split item details (optional)..."
                    aria-label={`Split ${sIdx + 1} Transaction Details`}
                />
            </div>
            <div className="split-col-note">
                <span className="split-meta-label">Notes</span>
                <input
                    type="text"
                    className="batch-text-input"
                    value={split.notes || ''}
                    onChange={(e) => handleUpdateSplit(rowId, split.id, { notes: e.target.value })}
                    placeholder={notePlaceholder}
                    aria-label={`Split ${sIdx + 1} Note`}
                />
            </div>
        </div>
    );

    const handleAddRow = useCallback(() => {
        const defaultLeaf = getPreferredDefaultLeaf();
        setRows(prev => {
            const lastDate = prev.length > 0 ? prev[prev.length - 1].date : formatLocalDateToInput();
            return [...prev, createEmptyDraftRow(lastDate, defaultLeaf?.id || '', defaultLeaf?.name || '')];
        });
    }, [getPreferredDefaultLeaf]);

    const handleRemoveOrClearRow = useCallback((rowId: string) => {
        const defaultLeaf = getPreferredDefaultLeaf();
        setRows(prev => {
            if (prev.length <= 1) {
                const target = prev.find(r => r.rowId === rowId);
                return [createEmptyDraftRow(target ? target.date : formatLocalDateToInput(), defaultLeaf?.id || '', defaultLeaf?.name || '')];
            }
            return prev.filter(r => r.rowId !== rowId);
        });
    }, [getPreferredDefaultLeaf]);

    // Unified 5-mode & 4-split-type validation + atomic Firestore persistence
    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) return;

        setFormError(null);

        let targetRows: TransactionRow[];
        if (isEditMode) {
            targetRows = rows.slice(0, 1);
        } else {
            const touched = rows.filter(r => !isDraftRowUntouched(r));
            targetRows = touched.length === 0 ? rows.slice(0, 1) : touched;
        }

        let hasValidationErrors = false;
        const validationResults: Array<{
            rowId: string;
            isValid: boolean;
            errors: Record<string, string>;
        }> = [];
        const payloads: Transaction[] = [];

        const validationContext = {
            userId: user.uid,
            accounts: accountsList,
            categories: categoriesList,
            contacts: contactsList,
            debtRecords: debtRecordsList,
            isEditMode,
            isRepaymentEdit,
            originalTransaction: transactionToEdit
        };

        for (const row of targetRows) {
            const res = validateDraftRow(row, validationContext);
            if (!res.isValid || !res.sanitizedData) {
                hasValidationErrors = true;
                validationResults.push({
                    rowId: row.rowId,
                    isValid: false,
                    errors: res.errors
                });
            } else {
                validationResults.push({
                    rowId: row.rowId,
                    isValid: true,
                    errors: {}
                });
                payloads.push(res.sanitizedData);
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
            if (isEditMode && transactionToEdit?.id) {
                await updateTransaction(user.uid, transactionToEdit.id, payloads[0]);
            } else if (payloads.length > 0) {
                await addTransactionsBatch(payloads);
                if (explicitAccountChosenRef.current) {
                    const chosenAcc = accountsList.find(a => a.id === explicitAccountChosenRef.current);
                    if (chosenAcc?.id && isTransactableLeafAccount(chosenAcc, accountsList)) {
                        writeCachedDefaultAccountId(user.uid, chosenAcc.id);
                    }
                }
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
                    <button type="button" className="close-btn" onClick={onClose} aria-label="Close modal">
                        <X size={20} />
                    </button>
                </div>

                <form onSubmit={handleSubmit} className="batch-transaction-form" noValidate>
                    {formError && (
                        <div className="batch-form-error-banner" role="alert">
                            {formError}
                        </div>
                    )}

                    {isTransferFeeLegEdit && (
                        <div className="transfer-fee-lock-banner" role="status">
                            <div className="transfer-fee-lock-copy">
                                <Lock size={14} aria-hidden="true" />
                                <span>
                                    {parentTransferTransaction
                                        ? 'This expense is a linked Transfer Fee. Structural fields are locked — edit Transaction Details or Notes here, or edit the parent transfer to change the amount, fee, account, or date.'
                                        : 'This expense is a linked Transfer Fee whose parent transfer record could not be found. Structural fields are locked; Transaction Details and Notes remain editable.'}
                                </span>
                            </div>
                            {parentTransferTransaction && onSelectTransactionToEdit && (
                                <button
                                    type="button"
                                    className="btn-edit-parent-transfer"
                                    onClick={() => onSelectTransactionToEdit(parentTransferTransaction)}
                                >
                                    Edit Parent Transfer
                                </button>
                            )}
                        </div>
                    )}

                    <div className={`batch-table ${isEditMode ? 'is-edit-mode' : ''}`}>
                        <div className="batch-table-header">
                            <span className="col-header">DATE</span>
                            <span className="col-header">MERCHANT / PAYEE (OPT)</span>
                            <span className="col-header">TRANSACTION DETAILS (OPT)</span>
                            <span className="col-header">TYPE</span>
                            <span className="col-header">CATEGORY / CONTACT</span>
                            <span className="col-header">ACCOUNT / WALLET</span>
                            <span className="col-header">AMOUNT (PHP)</span>
                            <span className="col-header">NOTES / MEMO (OPT)</span>
                            {!isEditMode && <span className="col-action-header" aria-hidden="true" />}
                        </div>

                        <div className="batch-rows-container">
                            {rows.map((row, index) => {
                                const isUntouched = index > 0 && isDraftRowUntouched(row) && Object.keys(row.errors).length === 0;
                                const totalAmt = resolveNumericDraft(row.amount, { decimals: 2, allowNegative: false }) ?? 0;
                                const allocatedSum = (row.splits || []).reduce(
                                    (sum, s) => sum + (resolveNumericDraft(s.amount, { decimals: 2, allowNegative: false }) ?? 0),
                                    0
                                );
                                const canSplit = !isRepaymentEdit && !isStructuralLockedEdit && (
                                    row.type === 'expense' ||
                                    row.type === 'income' ||
                                    row.type === 'transfer' ||
                                    row.type === 'debt'
                                );
                                const canAttachTransferFee = row.type === 'transfer' && !isStructuralLockedEdit;
                                const parsedFeeAmount = resolveNumericDraft(row.feeAmount, { decimals: 2, allowNegative: false }) ?? 0;
                                const hasPositiveFee = parsedFeeAmount > 0;
                                const destAccType = !row.isSplitExpanded
                                    ? accountsList.find(
                                        (a) => (row.toAccountId && a.id === row.toAccountId) || (row.toAccount && a.name === row.toAccount)
                                    )?.type
                                    : (row.splits || []).some((split) => {
                                        const splitAcc = accountsList.find(
                                            (a) => (split.toAccountId && a.id === split.toAccountId) || (split.toAccount && a.name === split.toAccount)
                                        );
                                        return splitAcc?.type === 'credit';
                                    })
                                        ? 'credit'
                                        : undefined;
                                const transferDebitPreview = canAttachTransferFee
                                    ? formatTransferTotalDebitPreview({
                                        principalAmount: totalAmt,
                                        feeAmount: row.feeAmount,
                                        fromAccountName: row.account,
                                        toAccountType: destAccType
                                    })
                                    : null;
                                const selectedSettlementDebt = row.type === 'settlement' && row.debtRecordId
                                    ? debtRecordsList.find(d => d.id === row.debtRecordId)
                                    : undefined;
                                const getSettledDebtForSplit = (split: SplitRowState): DebtRecord | undefined => {
                                    if (!isEditMode || !split.debtRecordId) return undefined;
                                    return settledDebtById.get(split.debtRecordId);
                                };
                                const hasSettledSplitDebt = isEditMode && (
                                    (row.splits || []).some(s => Boolean(s.debtRecordId && settledDebtById.has(s.debtRecordId))) ||
                                    (transactionToEdit?.linkedDebtRecordIds || []).some(id => settledDebtById.has(id))
                                );
                                const isSettledContactFundedExpense = isEditMode && !isRepaymentEdit && isContactFundedExpense(transactionToEdit) && Boolean(
                                    transactionToEdit?.debtRecordId && settledDebtById.has(transactionToEdit.debtRecordId)
                                );
                                const isSettledWholeDebt = isEditMode && !isRepaymentEdit && Boolean(
                                    transactionToEdit?.debtRecordId && settledDebtById.has(transactionToEdit.debtRecordId)
                                );
                                const isRowContactFunded = row.type === 'expense' && Boolean(row.paidByContactId);

                                return (
                                    <React.Fragment key={row.rowId}>
                                        <div
                                            className={`batch-tx-row ${isUntouched ? 'is-untouched' : ''}`}
                                        >
                                            {/* Cell 1: Date */}
                                            <div className="batch-cell cell-date">
                                                <span className="mobile-cell-label">Date</span>
                                                <input
                                                    type="date"
                                                    className={`batch-date-input ${row.errors.date ? 'input-has-error' : ''}`}
                                                    value={row.date}
                                                    disabled={isStructuralLockedEdit}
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

                                            {/* Cell 2: Merchant / Payee */}
                                            <div className="batch-cell cell-merchant">
                                                <span className="mobile-cell-label">Merchant / Payee</span>
                                                <input
                                                    type="text"
                                                    className="batch-text-input"
                                                    value={row.type === 'transfer' ? '' : row.merchant}
                                                    onChange={(e) => updateRow(row.rowId, { merchant: e.target.value })}
                                                    placeholder={row.type === 'transfer' ? '—' : 'e.g. Starbucks, Jollibee...'}
                                                    disabled={row.type === 'transfer' || isStructuralLockedEdit}
                                                    aria-label="Merchant or Payee"
                                                />
                                            </div>

                                            {/* Cell 3: Transaction Details */}
                                            <div className="batch-cell cell-details">
                                                <span className="mobile-cell-label">Transaction Details</span>
                                                <input
                                                    type="text"
                                                    className="batch-text-input"
                                                    value={row.transactionDetails}
                                                    onChange={(e) => updateRow(row.rowId, {
                                                        transactionDetails: e.target.value,
                                                        transactionDetailsTouched: true
                                                    })}
                                                    placeholder="e.g. Express, Electric Bill..."
                                                    aria-label="Transaction Details"
                                                />
                                            </div>

                                            {/* Cell 4: Type */}
                                            <div className="batch-cell cell-type">
                                                <span className="mobile-cell-label">Type</span>
                                                <div className="type-select-wrapper">
                                                    <select
                                                        value={row.type}
                                                        disabled={isRepaymentEdit || hasSettledSplitDebt || isSettledWholeDebt || isStructuralLockedEdit}
                                                        onChange={(e) => handleRowTypeChange(row.rowId, e.target.value as TransactionDraftMode)}
                                                        aria-label="Transaction Type"
                                                    >
                                                        <option value="expense">Expense</option>
                                                        <option value="income">Income</option>
                                                        <option value="transfer">Transfer</option>
                                                        <option value="debt">Debt / Receivable</option>
                                                        <option value="settlement" disabled={isEditMode}>Settle Debt</option>
                                                    </select>
                                                    <ChevronDown size={14} className="type-select-chevron" aria-hidden="true" />
                                                </div>
                                                {isRepaymentEdit && (
                                                    <span className="repayment-locked-badge">Debt Repayment</span>
                                                )}
                                                {!isRepaymentEdit && hasSettledSplitDebt && (
                                                    <span
                                                        className="repayment-locked-badge split-debt-locked-badge"
                                                        title="Transaction type and funding account are locked while a linked split debt has recorded settlements."
                                                    >
                                                        <Lock size={10} aria-hidden="true" /> Settled Split
                                                    </span>
                                                )}
                                                {!isRepaymentEdit && isInvestmentLinkedEdit && (
                                                    <span
                                                        className="repayment-locked-badge split-debt-locked-badge"
                                                        title="Synced investment event: manage structural changes in /investments."
                                                    >
                                                        <Lock size={10} aria-hidden="true" /> Investment Event
                                                    </span>
                                                )}
                                                {!isRepaymentEdit && isTransferFeeLegEdit && (
                                                    <span
                                                        className="repayment-locked-badge split-debt-locked-badge"
                                                        title="Linked transfer fee: edit structural fields on the parent transfer."
                                                    >
                                                        <Lock size={10} aria-hidden="true" /> Transfer Fee
                                                    </span>
                                                )}
                                                {!isRepaymentEdit && row.type === 'debt' && (
                                                    <div style={{ marginTop: '0.35rem' }}>
                                                        <select
                                                            className="debt-direction-select"
                                                            value={row.debtType || 'receivable'}
                                                            disabled={hasSettledSplitDebt || isSettledWholeDebt}
                                                            onChange={(e) => {
                                                                const nextDir = e.target.value as 'receivable' | 'payable';
                                                                updateRow(row.rowId, {
                                                                    debtType: nextDir,
                                                                    splits: (row.splits || []).map(s => ({ ...s, debtType: nextDir }))
                                                                });
                                                            }}
                                                            aria-label="Debt Direction"
                                                        >
                                                            <option value="receivable">Lent (They owe me)</option>
                                                            <option value="payable">Borrowed (I owe them)</option>
                                                        </select>
                                                    </div>
                                                )}
                                                {!isRepaymentEdit && row.type === 'settlement' && selectedSettlementDebt && (
                                                    <span className={`settlement-direction-badge ${selectedSettlementDebt.type === 'receivable' ? 'is-receivable' : 'is-payable'}`}>
                                                        {selectedSettlementDebt.type === 'receivable'
                                                            ? 'Collecting (A/R) → +Account'
                                                            : 'Paying (A/P) → -Account'}
                                                    </span>
                                                )}
                                            </div>

                                            {/* Cell 5: Category / Contact / Debt to Settle / From Account */}
                                            <div className="batch-cell cell-category">
                                                <span className="mobile-cell-label">
                                                    {isRepaymentEdit
                                                        ? 'Category / Contact'
                                                        : row.type === 'settlement'
                                                            ? 'Debt to Settle'
                                                            : row.type === 'transfer'
                                                                ? 'From Account'
                                                                : row.type === 'debt'
                                                                    ? (row.isSplitExpanded ? 'Contacts' : 'Contact')
                                                                    : 'Category'}
                                                </span>
                                                {isRepaymentEdit ? (
                                                    <div className="repayment-locked-field" title="Category and contact are locked for debt repayments">
                                                        <Lock size={12} className="mr-1 inline" />
                                                        <span className="truncate">Debt Repayment · {row.contactName || transactionToEdit?.contactName || 'Linked Contact'}</span>
                                                    </div>
                                                ) : isInvestmentLinkedEdit ? (
                                                    <div className="repayment-locked-field" title="Manage structural investment changes in /investments">
                                                        <Lock size={12} aria-hidden="true" />
                                                        <span className="truncate">
                                                            {row.category}{transactionToEdit?.investmentHoldingName ? ` · ${transactionToEdit.investmentHoldingName}` : ''}
                                                        </span>
                                                    </div>
                                                ) : isTransferFeeLegEdit ? (
                                                    <div className="repayment-locked-field" title="Edit fee category on the parent transfer">
                                                        <Lock size={12} aria-hidden="true" />
                                                        <span className="truncate">{row.category || DEFAULT_TRANSFER_FEE_CATEGORY}</span>
                                                    </div>
                                                ) : row.type === 'settlement' ? (
                                                    <Combobox
                                                        value={row.debtRecordId || ''}
                                                        onChange={(val) => handleSelectDebtToSettle(row.rowId, val)}
                                                        options={unsettledDebtOptions}
                                                        placeholder="Select unsettled debt..."
                                                        hasError={!!row.errors.category}
                                                        hasCreateAction={false}
                                                        emptyMessage="No unsettled debts found."
                                                        ariaLabel="Debt to Settle"
                                                    />
                                                ) : row.type === 'transfer' ? (
                                                    <div className="transfer-endpoint-wrapper">
                                                        <span className="transfer-dir-pill from">From</span>
                                                        <Combobox
                                                            value={row.accountId || accountsList.find(a => a.name === row.account)?.id || ''}
                                                            onChange={(val, opt) => {
                                                                const found = accountsList.find(a => a.id === val);
                                                                const newAccName = found ? found.name : (opt?.label || '');
                                                                const isSelfTransfer = (val && row.toAccountId === val) || (newAccName && row.toAccount === newAccName);
                                                                recordExplicitAccountChoice(val);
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
                                                ) : row.type === 'debt' && row.isSplitExpanded ? (
                                                    <div className="repayment-locked-field" title="Select contacts in the Split Debt panel below">
                                                        <span className="truncate">Split across {(row.splits || []).length} contacts</span>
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
                                                        placeholder="Select or type category..."
                                                        emptyMessage="No categories yet. Type a name to create one."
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

                                            {/* Cell 6: Account / Wallet or To Account */}
                                            <div className="batch-cell cell-account">
                                                <span className="mobile-cell-label">
                                                    {row.type === 'transfer'
                                                        ? (row.isSplitExpanded ? 'To Accounts' : 'To Account')
                                                        : 'Account / Wallet'}
                                                </span>
                                                {row.type === 'transfer' && row.isSplitExpanded ? (
                                                    <div className="repayment-locked-field" title="Select destination leaf accounts in the Split Transfer panel below">
                                                        <span className="truncate">Split across {(row.splits || []).length} destination accounts</span>
                                                    </div>
                                                ) : row.type === 'transfer' ? (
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
                                                ) : isInvestmentLinkedEdit ? (
                                                    <div className="repayment-locked-field" title="Manage structural investment changes in /investments">
                                                        <Lock size={12} aria-hidden="true" />
                                                        <span className="truncate">{row.account || transactionToEdit?.account || 'Account'}</span>
                                                    </div>
                                                ) : isTransferFeeLegEdit ? (
                                                    <div className="repayment-locked-field" title="Edit funding account on the parent transfer">
                                                        <Lock size={12} aria-hidden="true" />
                                                        <span className="truncate">{row.account || transactionToEdit?.account || 'Account'}</span>
                                                    </div>
                                                ) : (
                                                    <>
                                                        <Combobox
                                                            value={
                                                                isRowContactFunded && row.paidByContactId
                                                                    ? formatPaidByContactOptionId(row.paidByContactId)
                                                                    : (row.accountId || accountsList.find(a => a.name === row.account)?.id || '')
                                                            }
                                                            onChange={(val, opt) => {
                                                                const contactId = row.type === 'expense' ? parsePaidByContactOptionId(val) : null;
                                                                if (contactId) {
                                                                    const matchedContact = contactsList.find(c => c.id === contactId);
                                                                    const contactName = matchedContact?.name || normalizeInlinePaidByContactName(opt?.label || '') || 'Contact';
                                                                    const sanitizedSplits = (row.splits || []).map(s => (
                                                                        s.isReceivable
                                                                            ? { ...s, isReceivable: false, contactId: undefined, contactName: undefined, debtType: undefined, category: s.category === 'Account Receivable' ? '' : s.category }
                                                                            : s
                                                                    ));
                                                                    updateRow(row.rowId, {
                                                                        accountId: '',
                                                                        account: formatPaidByAccountLabel(contactName),
                                                                        paidByContactId: contactId,
                                                                        paidByContactName: contactName,
                                                                        ...(row.splits ? { splits: sanitizedSplits } : {}),
                                                                        errors: { ...row.errors, account: '', splits: '' }
                                                                    });
                                                                    return;
                                                                }
                                                                const found = accountsList.find(a => a.id === val);
                                                                recordExplicitAccountChoice(val);
                                                                updateRow(row.rowId, {
                                                                    accountId: val,
                                                                    account: found ? found.name : (opt?.label || ''),
                                                                    paidByContactId: undefined,
                                                                    paidByContactName: undefined,
                                                                    errors: { ...row.errors, account: '' }
                                                                });
                                                            }}
                                                            options={row.type === 'expense' ? getExpenseAccountOptions(row) : accountOptions}
                                                            placeholder={row.type === 'expense' ? 'Select account or who paid...' : 'Select account...'}
                                                            hasError={!!row.errors.account}
                                                            hasCreateAction={row.type === 'expense'}
                                                            onCreate={row.type === 'expense' ? handleCreatePaidByContactInline : undefined}
                                                            createPromptPrefix={row.type === 'expense' ? 'Add contact (Paid by)' : undefined}
                                                            isDisabled={hasSettledSplitDebt || isSettledWholeDebt}
                                                            ariaLabel="Account or Wallet"
                                                        />
                                                        {hasSettledSplitDebt && (
                                                            <span
                                                                className="repayment-locked-badge split-debt-locked-badge"
                                                                title="Funding account is locked because a linked split debt has recorded settlements."
                                                            >
                                                                <Lock size={10} aria-hidden="true" /> Account Locked
                                                            </span>
                                                        )}
                                                        {isSettledContactFundedExpense && (
                                                            <span
                                                                className="repayment-locked-badge split-debt-locked-badge"
                                                                title="Payer contact is locked because settlements have been recorded in Debt Tracker. You can still edit categories, notes, or increase the amount."
                                                            >
                                                                <Lock size={10} aria-hidden="true" /> A/P Settled
                                                            </span>
                                                        )}
                                                    </>
                                                )}
                                                {row.type === 'transfer'
                                                    ? row.errors.toAccount && <span className="field-error-text">{row.errors.toAccount}</span>
                                                    : row.errors.account && <span className="field-error-text">{row.errors.account}</span>
                                                }
                                            </div>

                                            {/* Cell 7: Amount */}
                                            <div className="batch-cell cell-amount">
                                                <span className="mobile-cell-label">Amount (PHP)</span>
                                                <div className={`amount-input-wrapper ${isStructuralLockedEdit ? 'is-locked' : ''} ${row.errors.amount ? 'has-error' : ''}`}>
                                                    <span className="currency-symbol">₱</span>
                                                    <MathNumericInput
                                                        value={row.amount}
                                                        disabled={isStructuralLockedEdit}
                                                        onChange={(val) => {
                                                            updateRow(row.rowId, {
                                                                amount: val,
                                                                errors: { ...row.errors, amount: '' }
                                                            });
                                                        }}
                                                        placeholder="0.00"
                                                        autoFocus={index === 0}
                                                        aria-label="Amount in PHP"
                                                    />
                                                </div>
                                                {row.errors.amount && <span className="field-error-text">{row.errors.amount}</span>}
                                                {(canSplit || canAttachTransferFee) && (
                                                    <div className="amount-sub-actions">
                                                        {canSplit && (
                                                            <button
                                                                type="button"
                                                                className={`btn-split-toggle ${row.isSplitExpanded ? 'active' : ''}`}
                                                                disabled={(row.isSplitExpanded && hasSettledSplitDebt) || (!row.isSplitExpanded && isSettledWholeDebt && !isSettledContactFundedExpense)}
                                                                title={
                                                                    row.isSplitExpanded && hasSettledSplitDebt
                                                                        ? 'Cannot collapse splits while a linked split debt has recorded settlements.'
                                                                        : !row.isSplitExpanded && isSettledWholeDebt && !isSettledContactFundedExpense
                                                                            ? 'Cannot split a debt transaction that already has recorded settlements.'
                                                                            : undefined
                                                                }
                                                                onClick={() => handleToggleSplit(row.rowId)}
                                                            >
                                                                {row.isSplitExpanded && hasSettledSplitDebt && <Lock size={11} aria-hidden="true" />}
                                                                {row.isSplitExpanded ? 'Collapse Splits' : 'Split Transaction'}
                                                            </button>
                                                        )}
                                                        {canAttachTransferFee && (
                                                            <button
                                                                type="button"
                                                                className={`btn-split-toggle btn-fee-toggle ${(row.isFeeExpanded || hasPositiveFee) ? 'active' : ''}`}
                                                                aria-expanded={Boolean(row.isFeeExpanded)}
                                                                onClick={() => handleToggleFee(row.rowId)}
                                                            >
                                                                {row.isFeeExpanded
                                                                    ? 'Hide Fee'
                                                                    : hasPositiveFee
                                                                        ? `Fee: ${formatCurrency(parsedFeeAmount)}`
                                                                        : '+ Fee'}
                                                            </button>
                                                        )}
                                                    </div>
                                                )}
                                            </div>

                                            {/* Cell 8: Notes / Memo */}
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

                                            {/* Cell 9: Action button (only if not edit mode) */}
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

                                        {/* Hint Strip: Debt -> Borrowed vs Contact-Funded Expense (AGE-65 / #82) */}
                                        {row.type === 'debt' && row.debtType === 'payable' && !isEditMode && (
                                            <div className="debt-borrowed-expense-hint" role="note">
                                                <span className="debt-borrowed-expense-hint-text">
                                                    Did someone pay for an expense of yours (instead of lending cash into your wallet)?
                                                </span>
                                                <button
                                                    type="button"
                                                    className="btn-switch-contact-expense"
                                                    onClick={() => handleSwitchBorrowedToContactExpense(row.rowId)}
                                                >
                                                    Switch to Expense (Paid by {row.contactName || 'Someone'})
                                                </button>
                                            </div>
                                        )}

                                        {/* Optional Transfer Fee Sub-Panel (AGE-49 / #54) */}
                                        {canAttachTransferFee && row.isFeeExpanded && transferDebitPreview && (
                                            <div className="transfer-fee-panel">
                                                <div className="transfer-fee-panel-header">
                                                    <span>Optional Transfer Fee (Operating Expense on From Account)</span>
                                                    <div className="transfer-fee-total-preview">
                                                        <span>{transferDebitPreview.summaryText}</span>
                                                        {transferDebitPreview.creditCardNote && (
                                                            <span className="transfer-fee-cc-note">{transferDebitPreview.creditCardNote}</span>
                                                        )}
                                                    </div>
                                                </div>
                                                <div className="transfer-fee-controls">
                                                    <div className="transfer-fee-amount-col">
                                                        <div className={`amount-input-wrapper ${row.errors.feeAmount ? 'has-error' : ''}`}>
                                                            <span className="currency-symbol">₱</span>
                                                            <MathNumericInput
                                                                value={row.feeAmount || ''}
                                                                onChange={(val) => updateRow(row.rowId, {
                                                                    feeAmount: val,
                                                                    errors: { ...row.errors, feeAmount: '' }
                                                                })}
                                                                placeholder="Fee 0.00"
                                                                aria-label="Transfer Fee Amount in PHP"
                                                            />
                                                        </div>
                                                        {row.errors.feeAmount && (
                                                            <span className="field-error-text">{row.errors.feeAmount}</span>
                                                        )}
                                                    </div>
                                                    <div className="transfer-fee-category-col">
                                                        <Combobox
                                                            value={row.feeCategoryId || row.feeCategory || DEFAULT_TRANSFER_FEE_CATEGORY}
                                                            onChange={(val, opt) => {
                                                                const matchedCat = categoriesList.find(
                                                                    (c) => c.type === 'expense' && c.id === (opt?.id || val)
                                                                );
                                                                const resolvedFeeCategory =
                                                                    matchedCat?.name || opt?.label || val || DEFAULT_TRANSFER_FEE_CATEGORY;
                                                                const resolvedFeeCategoryId = matchedCat?.id || (
                                                                    opt?.id && opt.id !== resolvedFeeCategory ? opt.id : ''
                                                                );
                                                                updateRow(row.rowId, {
                                                                    feeCategoryId: resolvedFeeCategoryId,
                                                                    feeCategory: resolvedFeeCategory,
                                                                    errors: { ...row.errors, feeCategory: '' }
                                                                });
                                                            }}
                                                            options={transferFeeCategoryOptions}
                                                            placeholder="Fee category (e.g. Transaction Fees)..."
                                                            hasError={Boolean(row.errors.feeCategory)}
                                                            hasCreateAction={true}
                                                            onCreate={(name) => handleCreateCategory(row.rowId, 'expense', name, 'feeCategory')}
                                                            createPromptPrefix="Create fee category"
                                                            ariaLabel="Transfer Fee Category"
                                                        />
                                                        {row.errors.feeCategory && (
                                                            <span className="field-error-text">{row.errors.feeCategory}</span>
                                                        )}
                                                    </div>
                                                    <button
                                                        type="button"
                                                        className="btn-clear-fee"
                                                        onClick={() => handleClearFee(row.rowId)}
                                                        title="Clear transfer fee"
                                                        aria-label="Clear transfer fee"
                                                    >
                                                        <X size={15} aria-hidden="true" />
                                                    </button>
                                                </div>
                                            </div>
                                        )}

                                        {/* Adaptive Split Sub-Panel (#28: expense, income, transfer 1-to-N, debt 1-to-N) */}
                                        {row.isSplitExpanded && canSplit && (
                                            <div className="split-panel">
                                                <div className="split-panel-header">
                                                    <span>
                                                        {row.type === 'income'
                                                            ? 'Split Income Allocations'
                                                            : row.type === 'transfer'
                                                                ? 'Split Transfer Destinations'
                                                                : row.type === 'debt'
                                                                    ? 'Split Debt / Receivable Allocations'
                                                                    : 'Itemized Breakdown & Receivables'}
                                                    </span>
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
                                                    {(row.splits || []).map((split, sIdx) => {
                                                        if (row.type === 'income') {
                                                            return (
                                                                <div key={split.id} className="split-item-row split-item-compact">
                                                                    <div className="split-item-primary">
                                                                        <div className="split-col-cat">
                                                                            <Combobox
                                                                                value={split.categoryId || split.category}
                                                                                onChange={(val, opt) => {
                                                                                    const matchedCat = categoriesList.find(c => c.id === (opt?.id || val));
                                                                                    handleUpdateSplit(row.rowId, split.id, {
                                                                                        categoryId: matchedCat?.id || opt?.id || '',
                                                                                        category: matchedCat?.name || opt?.label || val
                                                                                    });
                                                                                }}
                                                                                options={incomeCategoryOptions}
                                                                                placeholder="Select or type category..."
                                                                                emptyMessage="No categories yet. Type a name to create one."
                                                                                hasCreateAction={true}
                                                                                onCreate={(name) => handleCreateCategory(row.rowId, 'income', name)}
                                                                                createPromptPrefix="Create category"
                                                                                ariaLabel={`Split ${sIdx + 1} Income Category`}
                                                                            />
                                                                        </div>
                                                                        <div className="split-col-amount">
                                                                            <div className="amount-input-wrapper">
                                                                                <span className="currency-symbol">₱</span>
                                                                                <MathNumericInput
                                                                                    placeholder="0.00"
                                                                                    value={split.amount}
                                                                                    onChange={(val) => handleUpdateSplit(row.rowId, split.id, { amount: val })}
                                                                                    aria-label={`Split ${sIdx + 1} Amount`}
                                                                                />
                                                                            </div>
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
                                                                    {renderSplitMetaRow(row.rowId, split, sIdx, 'Split note (optional)...')}
                                                                </div>
                                                            );
                                                        }

                                                        if (row.type === 'transfer') {
                                                            return (
                                                                <div key={split.id} className="split-item-row split-item-compact">
                                                                    <div className="split-item-primary">
                                                                        <div className="split-col-cat">
                                                                            <Combobox
                                                                                value={split.toAccountId || accountsList.find(a => a.name === split.toAccount)?.id || ''}
                                                                                onChange={(val, opt) => {
                                                                                    const found = accountsList.find(a => a.id === val);
                                                                                    handleUpdateSplit(row.rowId, split.id, {
                                                                                        toAccountId: val,
                                                                                        toAccount: found ? found.name : (opt?.label || ''),
                                                                                        category: 'Transfer'
                                                                                    });
                                                                                }}
                                                                                options={getToAccountOptions(row)}
                                                                                placeholder="Destination leaf account..."
                                                                                hasCreateAction={false}
                                                                                ariaLabel={`Split ${sIdx + 1} Destination Account`}
                                                                            />
                                                                        </div>
                                                                        <div className="split-col-amount">
                                                                            <div className="amount-input-wrapper">
                                                                                <span className="currency-symbol">₱</span>
                                                                                <MathNumericInput
                                                                                    placeholder="0.00"
                                                                                    value={split.amount}
                                                                                    onChange={(val) => handleUpdateSplit(row.rowId, split.id, { amount: val })}
                                                                                    aria-label={`Split ${sIdx + 1} Amount`}
                                                                                />
                                                                            </div>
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
                                                                    {renderSplitMetaRow(row.rowId, split, sIdx, 'Transfer memo (optional)...')}
                                                                </div>
                                                            );
                                                        }

                                                        if (row.type === 'debt') {
                                                            const settledDebt = getSettledDebtForSplit(split);
                                                            const isSplitSettled = Boolean(settledDebt);
                                                            const settledTooltip = settledDebt
                                                                ? `Locked: ₱${(settledDebt.amountSettled || 0).toFixed(2)} settled (${settledDebt.status}). Personal lines and newly added splits remain editable.`
                                                                : undefined;

                                                            return (
                                                                <div key={split.id} className={`split-item-row split-item-compact ${isSplitSettled ? 'is-settled-locked' : ''}`}>
                                                                    <div className="split-item-primary">
                                                                        <div className="split-col-cat">
                                                                            <Combobox
                                                                                value={split.contactId || ''}
                                                                                onChange={(val, opt) => {
                                                                                    const matched = contactsList.find(c => c.id === val);
                                                                                    handleUpdateSplit(row.rowId, split.id, {
                                                                                        contactId: val,
                                                                                        contactName: matched?.name || opt?.label || val,
                                                                                        isReceivable: true,
                                                                                        debtType: row.debtType || 'receivable',
                                                                                        category: 'Account Receivable'
                                                                                    });
                                                                                }}
                                                                                options={contactOptions}
                                                                                placeholder="Select contact..."
                                                                                hasCreateAction={true}
                                                                                onCreate={handleCreateContactInline}
                                                                                createPromptPrefix="Add contact"
                                                                                isDisabled={isSplitSettled}
                                                                                ariaLabel={`Split ${sIdx + 1} Contact`}
                                                                            />
                                                                            {isSplitSettled && (
                                                                                <span className="split-settled-lock-pill split-debt-compact-pill" title={settledTooltip}>
                                                                                    <Lock size={11} aria-hidden="true" />
                                                                                    <span>Settled</span>
                                                                                </span>
                                                                            )}
                                                                        </div>
                                                                        <div className="split-col-amount">
                                                                            <div className={`amount-input-wrapper ${isSplitSettled ? 'is-locked' : ''}`} title={settledTooltip}>
                                                                                <span className="currency-symbol">₱</span>
                                                                                <MathNumericInput
                                                                                    placeholder="0.00"
                                                                                    value={split.amount}
                                                                                    disabled={isSplitSettled}
                                                                                    onChange={(val) => handleUpdateSplit(row.rowId, split.id, { amount: val })}
                                                                                    aria-label={`Split ${sIdx + 1} Amount`}
                                                                                />
                                                                            </div>
                                                                        </div>
                                                                        <button
                                                                            type="button"
                                                                            className="btn-remove-split"
                                                                            disabled={isSplitSettled}
                                                                            title={settledTooltip || 'Remove split line'}
                                                                            onClick={() => handleRemoveSplitItem(row.rowId, split.id)}
                                                                            aria-label={isSplitSettled ? 'Settled split line cannot be removed' : 'Remove split line'}
                                                                        >
                                                                            <Trash2 size={13} />
                                                                        </button>
                                                                    </div>
                                                                    {renderSplitMetaRow(row.rowId, split, sIdx, 'Debt note (optional)...')}
                                                                </div>
                                                            );
                                                        }

                                                        // Default: Expense Split (2-row card with optional "Paid for someone" A/R toggle + Details & Notes)
                                                        const settledDebt = getSettledDebtForSplit(split);
                                                        const isSplitSettled = Boolean(settledDebt);
                                                        const settledTooltip = settledDebt
                                                            ? `Locked: ₱${(settledDebt.amountSettled || 0).toFixed(2)} settled (${settledDebt.status}). Personal lines and newly added splits remain editable.`
                                                            : undefined;

                                                        return (
                                                            <div key={split.id} className={`split-item-row ${isSplitSettled ? 'is-settled-locked' : ''}`}>
                                                                <div className="split-item-primary">
                                                                    <div className="split-col-cat">
                                                                        {split.isReceivable ? (
                                                                            <span className={`receivable-pill ${isSplitSettled ? 'is-settled-locked' : ''}`} title={settledTooltip}>
                                                                                <span className="truncate">Receivable</span>
                                                                                {isSplitSettled && (
                                                                                    <span className="split-settled-lock-pill" title={settledTooltip}>
                                                                                        <Lock size={11} aria-hidden="true" />
                                                                                        <span>Settled</span>
                                                                                    </span>
                                                                                )}
                                                                            </span>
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
                                                                                placeholder="Select or type category..."
                                                                                emptyMessage="No categories yet. Type a name to create one."
                                                                                hasCreateAction={true}
                                                                                onCreate={(name) => handleCreateCategory(row.rowId, 'expense', name)}
                                                                                createPromptPrefix="Create category"
                                                                                ariaLabel={`Split ${sIdx + 1} Category`}
                                                                            />
                                                                        )}
                                                                    </div>
                                                                    <div className="split-col-amount">
                                                                        <div className={`amount-input-wrapper ${isSplitSettled ? 'is-locked' : ''}`} title={settledTooltip}>
                                                                            <span className="currency-symbol">₱</span>
                                                                            <MathNumericInput
                                                                                placeholder="0.00"
                                                                                value={split.amount}
                                                                                disabled={isSplitSettled}
                                                                                onChange={(val) => handleUpdateSplit(row.rowId, split.id, { amount: val })}
                                                                                aria-label={`Split ${sIdx + 1} Amount`}
                                                                            />
                                                                        </div>
                                                                    </div>
                                                                    <div className="split-col-receivable">
                                                                        <label
                                                                            className={`split-receivable-checkbox ${(isSplitSettled || isRowContactFunded) ? 'is-locked' : ''}`}
                                                                            title={
                                                                                isRowContactFunded
                                                                                    ? 'Not available when an expense is paid by someone else.'
                                                                                    : settledTooltip
                                                                            }
                                                                        >
                                                                            <input
                                                                                type="checkbox"
                                                                                checked={isRowContactFunded ? false : split.isReceivable}
                                                                                disabled={isSplitSettled || isRowContactFunded}
                                                                                onChange={(e) => handleUpdateSplit(
                                                                                    row.rowId,
                                                                                    split.id,
                                                                                    buildSplitReceivableToggleUpdates(e.target.checked)
                                                                                )}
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
                                                                                isDisabled={isSplitSettled}
                                                                                ariaLabel={`Split ${sIdx + 1} Contact`}
                                                                            />
                                                                        ) : (
                                                                            <div className="split-contact-placeholder">Personal expense</div>
                                                                        )}
                                                                    </div>
                                                                    <button
                                                                        type="button"
                                                                        className="btn-remove-split"
                                                                        disabled={isSplitSettled}
                                                                        title={settledTooltip || 'Remove split line'}
                                                                        onClick={() => handleRemoveSplitItem(row.rowId, split.id)}
                                                                        aria-label={isSplitSettled ? 'Settled split line cannot be removed' : 'Remove split line'}
                                                                    >
                                                                        <Trash2 size={13} />
                                                                    </button>
                                                                </div>
                                                                {renderSplitMetaRow(row.rowId, split, sIdx, 'Split note (optional)...')}
                                                            </div>
                                                        );
                                                    })}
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
