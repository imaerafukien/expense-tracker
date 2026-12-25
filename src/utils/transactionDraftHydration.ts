/**
 * @purpose 5-Mode Transaction Draft State, Details Auto-Fill, Edit Hydration, Duplicate Sanitization,
 *          and Mode Transition Engine.
 *          Manages TransactionRow and SplitRowState lifecycle across create, edit, and duplicate modal flows.
 *
 * @primitive TransactionRow (Domain: EXP)
 *
 * @invariant 1. Duplicate drafts strip document IDs, debt settlement pointers, escrow links, and receipt storage pointers.
 * @invariant 2. syncUntouchedTransactionDetails never overwrites user-edited or hydrated transactionDetails (`transactionDetailsTouched === true`).
 * @invariant 3. Mode transitions clear incompatible fields (e.g., transfer fee fields outside transfer mode) while preserving valid context.
 *
 * @sideEffects Pure state transformations returning new draft objects; zero Firestore or DOM side effects.
 *
 * @whyNot Keeping hydration inside validators.ts: Separating L4 draft state modeling and UI row transitions
 *         from L1 leaf sanitizers and L5 validation lets receiptSplitValidation and transactionRowValidation share TransactionRow cleanly.
 */

import type { CategorySplit, Contact, DebtType, TransactionDraftMode } from '../types/accounting';
import type { Transaction } from '../firebase/transactions';
import { isDebtRepaymentTransaction } from '../firebase/helpers.ts';
import {
    formatPaidByAccountLabel,
    isContactFundedExpense
} from './contactFundedExpense.ts';
import {
    DEFAULT_TRANSFER_FEE_CATEGORY,
    isTransferFeeLeg,
    resolveTransferFeeCategory
} from './transferFeeLedger.ts';
import { formatLocalDateToInput } from './formatters.ts';
import { resolveNumericDraft } from './mathExpression.ts';
import {
    findMatchingAccount,
    findMatchingCategory,
    generateDraftId,
    type AccountRefLike,
    type CategoryRefLike
} from './transactionSanitizers.ts';
import { mapLegacyItemizedBreakdownToSplits } from './receiptToSplitsMapper.ts';

/**
 * @purpose State representation for an individual split allocation line across all 4 split-capable modes (#28).
 */
export interface SplitRowState {
    id: string;
    category: string;
    categoryId?: string;
    amount: string;
    transactionDetails?: string;
    notes?: string;
    isReceivable: boolean;
    debtType?: DebtType;
    contactId?: string;
    contactName?: string;
    debtRecordId?: string;
    toAccountId?: string;
    toAccount?: string;
}

/**
 * @purpose Form state model for an individual transaction row in the 5-mode batch entry/edit grid.
 */
export interface TransactionRow {
    rowId: string;
    type: TransactionDraftMode;
    debtType?: DebtType;
    debtRecordId?: string;
    contactId?: string;
    contactName?: string;
    amount: string;
    category: string;
    categoryId: string;
    account: string;
    accountId: string;
    paidByContactId?: string;
    paidByContactName?: string;
    toAccount: string;
    toAccountId: string;
    merchant: string;
    transactionDetails: string;
    transactionDetailsTouched?: boolean;
    note: string;
    date: string;
    errors: Record<string, string>;
    isSplitExpanded?: boolean;
    splits?: SplitRowState[];
    feeAmount?: string;
    feeCategory?: string;
    feeCategoryId?: string;
    isFeeExpanded?: boolean;
}

/**
 * @purpose Formats a positive numeric monetary amount as an inline Philippine Peso string (e.g., "₱1,250.00").
 */
function formatDraftInlineAmount(amount: number): string {
    return `₱${amount.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * @purpose Builds an editable pre-populated Transaction Details suggestion for structured draft modes
 *          (transfer, debt, settlement, and expanded multi-line splits) while untouched (#39 / AGE-40).
 *
 * @primitive TransactionDraft (Domain: EXP)
 * @invariant Returns '' for standard non-split expense and income rows, and returns '' when required
 *            structured endpoints (such as transfer destination or debt contact) are not yet selected.
 * @sideEffects Pure computation; zero mutations.
 */
export function buildDefaultTransactionDetails(
    row: Pick<
        TransactionRow,
        'type' | 'debtType' | 'debtRecordId' | 'contactName' | 'account' | 'toAccount' | 'isSplitExpanded' | 'splits'
    >
): string {
    const hasSplits = Boolean(row.isSplitExpanded && row.splits && row.splits.length > 0);

    if (row.type === 'transfer') {
        if (hasSplits) {
            const validTransferSplits = (row.splits || []).filter((s) => Boolean(s.toAccount?.trim()));
            if (validTransferSplits.length === 0) return '';
            const legs = validTransferSplits.map((s) => {
                const amt = resolveNumericDraft(s.amount, { decimals: 2, allowNegative: false }) ?? NaN;
                return Number.isFinite(amt) && amt > 0
                    ? `${s.toAccount!.trim()} (${formatDraftInlineAmount(amt)})`
                    : s.toAccount!.trim();
            });
            return row.account?.trim()
                ? `${row.account.trim()} → ${legs.join(' · ')}`
                : legs.join(' · ');
        }
        if (row.account?.trim() && row.toAccount?.trim()) {
            return `${row.account.trim()} → ${row.toAccount.trim()}`;
        }
        return '';
    }

    if (row.type === 'debt') {
        const effectiveDebtType: DebtType = row.debtType || 'receivable';
        const verb = effectiveDebtType === 'payable' ? 'Borrowed from' : 'Lent to';
        if (hasSplits) {
            const validDebtSplits = (row.splits || []).filter((s) => Boolean(s.contactName?.trim()));
            if (validDebtSplits.length === 0) return '';
            const legs = validDebtSplits.map((s) => {
                const amt = resolveNumericDraft(s.amount, { decimals: 2, allowNegative: false }) ?? NaN;
                return Number.isFinite(amt) && amt > 0
                    ? `${s.contactName!.trim()} (${formatDraftInlineAmount(amt)})`
                    : s.contactName!.trim();
            });
            return `${verb} ${legs.join(' · ')}`;
        }
        if (row.contactName?.trim()) {
            return `${verb} ${row.contactName.trim()}`;
        }
        return '';
    }

    if (row.type === 'settlement') {
        if (row.debtRecordId && row.contactName?.trim()) {
            const verb = row.debtType === 'payable' ? 'Repaid to' : 'Collected from';
            return `${verb} ${row.contactName.trim()}`;
        }
        return '';
    }

    // Standard or split expense / income
    if (hasSplits) {
        const validSplits = (row.splits || []).filter((s) =>
            s.isReceivable ? Boolean(s.contactName?.trim()) : Boolean(s.category?.trim())
        );
        if (validSplits.length === 0) return '';
        return validSplits
            .map((s) => {
                const label = s.isReceivable
                    ? `${s.contactName!.trim()} (A/R)`
                    : s.category!.trim();
                const amt = resolveNumericDraft(s.amount, { decimals: 2, allowNegative: false }) ?? NaN;
                return Number.isFinite(amt) && amt > 0
                    ? `${label} (${formatDraftInlineAmount(amt)})`
                    : label;
            })
            .join(' · ');
    }

    return '';
}

/**
 * @purpose Synchronizes `row.transactionDetails` with `buildDefaultTransactionDetails(row)` only when
 *          `!row.transactionDetailsTouched`. Once touched (edited or erased by user, or hydrated from
 *          an existing/duplicated transaction), `row.transactionDetails` is never overwritten.
 *
 * @primitive TransactionDraft (Domain: EXP)
 * @sideEffects Pure transformation; zero mutations.
 */
export function syncUntouchedTransactionDetails(row: TransactionRow): TransactionRow {
    if (row.transactionDetailsTouched) {
        return row;
    }
    const computed = buildDefaultTransactionDetails(row);
    if (computed === row.transactionDetails) {
        return row;
    }
    return {
        ...row,
        transactionDetails: computed
    };
}

/**
 * @purpose Creates a blank default TransactionRow pre-populated with default leaf account and date.
 */
export function createEmptyDraftRow(
    defaultDate: string = formatLocalDateToInput(),
    defaultAccountId: string = '',
    defaultAccountName: string = ''
): TransactionRow {
    return {
        rowId: generateDraftId(),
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
        transactionDetails: '',
        transactionDetailsTouched: false,
        note: '',
        date: defaultDate,
        errors: {},
        isSplitExpanded: false,
        splits: [],
        feeAmount: '',
        feeCategory: DEFAULT_TRANSFER_FEE_CATEGORY,
        feeCategoryId: '',
        isFeeExpanded: false
    };
}

/**
 * @purpose Checks whether a batch draft row still contains only default empty values and no user inputs.
 */
export function isDraftRowUntouched(row: TransactionRow): boolean {
    return (
        row.type === 'expense' &&
        !row.amount.trim() &&
        !row.category.trim() &&
        !row.categoryId.trim() &&
        !row.toAccount.trim() &&
        !row.toAccountId.trim() &&
        !row.merchant.trim() &&
        !(row.transactionDetails || '').trim() &&
        !row.note.trim() &&
        !row.contactId &&
        !row.paidByContactId &&
        !row.debtRecordId &&
        !(row.feeAmount || '').trim() &&
        (!row.splits || row.splits.length === 0)
    );
}

/**
 * @purpose Creates a deep-cloned, sanitized draft Transaction copy for duplicating an existing ledger row (#15),
 *          stripping document IDs and all foreign debt, settlement, escrow, and receipt storage pointers.
 *
 * @primitive TransactionDraft (Domain: EXP)
 * @invariant Strips id, createdAt, debtRecordId, debtPaymentId, linkedDebtRecordIds, escrow*, receiptUrl,
 *            storagePath, receiptPurged*, and split/item debtRecordId/debtPaymentId fields.
 *            If the source transaction was a 'Debt Repayment' or 'Subscription Escrow', resets category to ''
 *            so it cannot persist a dangling settlement or escrow entry.
 * @sideEffects Pure object clone; zero mutations.
 */
export function sanitizeDuplicateTransactionDraft(
    tx: Transaction,
    overrideDate: Date = new Date()
): Partial<Transaction> {
    const isRepayment = isDebtRepaymentTransaction(tx);
    const isEscrow = tx.category === 'Subscription Escrow' || Boolean(tx.escrowEntryType);
    const isInvestment = Boolean(tx.investmentLogId || tx.investmentHoldingId || tx.category === 'Investments');
    const isFeeLeg = isTransferFeeLeg(tx);
    const hasTransferFee = !isFeeLeg && tx.type === 'transfer' && typeof tx.feeAmount === 'number' && tx.feeAmount > 0;

    const sourceSplits: CategorySplit[] | undefined = tx.categorySplits && tx.categorySplits.length > 0
        ? tx.categorySplits
        : (tx.itemizedBreakdown && tx.itemizedBreakdown.length > 0
            ? mapLegacyItemizedBreakdownToSplits(tx)
            : undefined);

    const clonedSplits: CategorySplit[] | undefined = sourceSplits
        ? sourceSplits.map((split) => ({
            id: generateDraftId(),
            category: split.category,
            categoryId: split.categoryId,
            amount: split.amount,
            transactionDetails: split.transactionDetails,
            notes: split.notes,
            isReceivable: split.isReceivable,
            debtType: split.debtType,
            contactId: split.contactId,
            contactName: split.contactName,
            toAccountId: split.toAccountId,
            toAccount: split.toAccount
        }))
        : undefined;

    const draft: Partial<Transaction> = {
        userId: tx.userId,
        type: tx.type,
        amount: tx.amount,
        category: (isRepayment || isEscrow || isInvestment) ? '' : tx.category,
        categoryId: (isRepayment || isEscrow || isInvestment) ? undefined : tx.categoryId,
        account: tx.account,
        accountId: tx.accountId,
        toAccount: tx.toAccount,
        toAccountId: tx.toAccountId,
        date: overrideDate,
        merchant: tx.merchant,
        transactionDetails: tx.transactionDetails,
        note: tx.note,
        categorySplits: clonedSplits,
        contactId: isRepayment ? undefined : tx.contactId,
        contactName: isRepayment ? undefined : tx.contactName,
        debtType: isRepayment ? undefined : tx.debtType,
        paidByContactId: isRepayment ? undefined : tx.paidByContactId,
        paidByContactName: isRepayment ? undefined : tx.paidByContactName,
        ...(hasTransferFee
            ? {
                feeAmount: tx.feeAmount,
                feeCategory: tx.feeCategory || DEFAULT_TRANSFER_FEE_CATEGORY,
                ...(tx.feeCategoryId ? { feeCategoryId: tx.feeCategoryId } : {})
            }
            : {})
    };

    return draft;
}

/**
 * @purpose Hydrates initial TransactionRow[] array for AddTransactionModal from an edit transaction,
 *          a quick-add/duplicate draft (#15), or an empty batch session.
 *
 * @primitive TransactionDraft (Domain: EXP)
 * @sideEffects Pure transformation; zero mutations.
 */
export function hydrateTransactionDraftRows(params: {
    transactionToEdit?: Transaction | null;
    linkedFeeTransaction?: Transaction | null;
    initialDraft?: Partial<Transaction> | null;
    accounts: AccountRefLike[];
    categories: CategoryRefLike[];
    defaultLeaf?: AccountRefLike;
    defaultDate?: string;
}): TransactionRow[] {
    const {
        transactionToEdit,
        linkedFeeTransaction,
        initialDraft,
        accounts,
        categories,
        defaultLeaf,
        defaultDate
    } = params;
    const baseDate = defaultDate || formatLocalDateToInput();
    const sourceTx = transactionToEdit || initialDraft;

    if (!sourceTx) {
        return [
            createEmptyDraftRow(baseDate, defaultLeaf?.id || '', defaultLeaf?.name || ''),
            createEmptyDraftRow(baseDate, defaultLeaf?.id || '', defaultLeaf?.name || '')
        ];
    }

    const isSourceContactFunded = isContactFundedExpense(sourceTx);
    const resolvedAcc = isSourceContactFunded
        ? undefined
        : findMatchingAccount(accounts, sourceTx.accountId, sourceTx.account);
    const resolvedAccId = isSourceContactFunded
        ? ''
        : (resolvedAcc?.id || sourceTx.accountId || (!sourceTx.account ? (defaultLeaf?.id || '') : ''));
    const resolvedAccName = isSourceContactFunded
        ? (sourceTx.account || formatPaidByAccountLabel(sourceTx.paidByContactName))
        : (resolvedAcc?.name || sourceTx.account || (!sourceTx.accountId ? (defaultLeaf?.name || '') : ''));

    const resolvedToAcc = findMatchingAccount(accounts, sourceTx.toAccountId, sourceTx.toAccount);
    const resolvedToAccId = resolvedToAcc?.id || sourceTx.toAccountId || '';
    const resolvedToAccName = resolvedToAcc?.name || sourceTx.toAccount || '';

    const preferredCatType: 'expense' | 'income' | undefined = sourceTx.type === 'income' ? 'income' : 'expense';
    const resolvedCat = (sourceTx.categoryId || sourceTx.category)
        ? findMatchingCategory(categories, sourceTx.categoryId, sourceTx.category, preferredCatType)
        : undefined;
    const resolvedCatId = resolvedCat?.id || sourceTx.categoryId || '';
    const resolvedCatName = resolvedCat?.name || sourceTx.category || '';

    const effectiveSourceSplits: CategorySplit[] = sourceTx.categorySplits && sourceTx.categorySplits.length > 0
        ? sourceTx.categorySplits
        : mapLegacyItemizedBreakdownToSplits(sourceTx, categories);

    const initialSplits: SplitRowState[] = effectiveSourceSplits.map((s) => {
        const matchedSplitCat = !s.isReceivable && (s.categoryId || s.category)
            ? findMatchingCategory(categories, s.categoryId, s.category, preferredCatType)
            : undefined;
        return {
            id: s.id || generateDraftId(),
            category: matchedSplitCat?.name || s.category || '',
            categoryId: matchedSplitCat?.id || s.categoryId,
            amount: s.amount ? s.amount.toString() : '',
            transactionDetails: s.transactionDetails ?? '',
            notes: s.notes ?? '',
            isReceivable: Boolean(s.isReceivable),
            debtType: s.debtType,
            contactId: s.contactId,
            contactName: s.contactName,
            debtRecordId: s.debtRecordId,
            toAccountId: s.toAccountId,
            toAccount: s.toAccount
        };
    });

    const isEditingExistingRepayment = Boolean(transactionToEdit && transactionToEdit.id && isDebtRepaymentTransaction(sourceTx));
    const isInlineSettlementDraft = !isEditingExistingRepayment && Boolean(sourceTx.debtRecordId && isDebtRepaymentTransaction(sourceTx));
    const isWholeOrSplitDebt = !isEditingExistingRepayment && !isInlineSettlementDraft && (
        sourceTx.category === 'Debt / Receivable' ||
        Boolean(sourceTx.debtType)
    );

    let mode: TransactionDraftMode;
    if (isEditingExistingRepayment) {
        mode = sourceTx.debtType === 'receivable'
            ? 'income'
            : sourceTx.debtType === 'payable'
                ? 'expense'
                : ((sourceTx.type as 'income' | 'expense') || 'income');
    } else if (isInlineSettlementDraft) {
        mode = 'settlement';
    } else if (isWholeOrSplitDebt) {
        mode = 'debt';
    } else {
        mode = sourceTx.type || 'expense';
    }

    const defaultFeeResolved = resolveTransferFeeCategory(DEFAULT_TRANSFER_FEE_CATEGORY, undefined, categories);
    let hydratedFeeAmount = '';
    let hydratedFeeCategory = defaultFeeResolved.feeCategory;
    let hydratedFeeCategoryId = defaultFeeResolved.feeCategoryId || '';
    let hydratedIsFeeExpanded = false;

    if (transactionToEdit && transactionToEdit.id) {
        if (transactionToEdit.type === 'transfer' && !isTransferFeeLeg(transactionToEdit) && linkedFeeTransaction) {
            const feeCatResolved = resolveTransferFeeCategory(
                linkedFeeTransaction.category,
                linkedFeeTransaction.categoryId,
                categories
            );
            hydratedFeeAmount = linkedFeeTransaction.amount != null ? linkedFeeTransaction.amount.toString() : '';
            hydratedFeeCategory = feeCatResolved.feeCategory;
            hydratedFeeCategoryId = feeCatResolved.feeCategoryId || '';
            hydratedIsFeeExpanded = true;
        }
    } else if (initialDraft && initialDraft.type === 'transfer' && typeof initialDraft.feeAmount === 'number' && initialDraft.feeAmount > 0) {
        const feeCatResolved = resolveTransferFeeCategory(
            initialDraft.feeCategory,
            initialDraft.feeCategoryId,
            categories
        );
        hydratedFeeAmount = initialDraft.feeAmount.toString();
        hydratedFeeCategory = feeCatResolved.feeCategory;
        hydratedFeeCategoryId = feeCatResolved.feeCategoryId || '';
        hydratedIsFeeExpanded = true;
    }

    return [{
        rowId: sourceTx.id || generateDraftId(),
        type: mode,
        debtType: sourceTx.debtType || (sourceTx.type === 'income' ? 'payable' : 'receivable'),
        debtRecordId: sourceTx.debtRecordId,
        contactId: sourceTx.contactId,
        contactName: sourceTx.contactName,
        amount: sourceTx.amount != null ? sourceTx.amount.toString() : '',
        category: isEditingExistingRepayment ? 'Debt Repayment' : resolvedCatName,
        categoryId: resolvedCatId,
        account: resolvedAccName,
        accountId: resolvedAccId,
        paidByContactId: isSourceContactFunded ? sourceTx.paidByContactId : undefined,
        paidByContactName: isSourceContactFunded ? sourceTx.paidByContactName : undefined,
        toAccount: resolvedToAccName,
        toAccountId: resolvedToAccId,
        merchant: sourceTx.merchant || '',
        transactionDetails: sourceTx.transactionDetails || '',
        transactionDetailsTouched: true,
        note: sourceTx.note || '',
        date: sourceTx.date ? formatLocalDateToInput(sourceTx.date) : baseDate,
        errors: {},
        isSplitExpanded: initialSplits.length > 0,
        splits: initialSplits,
        feeAmount: hydratedFeeAmount,
        feeCategory: hydratedFeeCategory,
        feeCategoryId: hydratedFeeCategoryId,
        isFeeExpanded: hydratedIsFeeExpanded
    }];
}

/**
 * @purpose Pure state transition when changing a draft row's transaction mode across the 5 supported modes
 *          ('expense' | 'income' | 'transfer' | 'debt' | 'settlement').
 *
 * @primitive TransactionDraft (Domain: EXP)
 * @sideEffects Pure transformation returning a new TransactionRow; zero mutations.
 */
export function transitionDraftRowType(
    row: TransactionRow,
    newType: TransactionDraftMode,
    context: {
        accounts: AccountRefLike[];
        categories: CategoryRefLike[];
        defaultLeaf?: AccountRefLike;
    }
): TransactionRow {
    const { categories, defaultLeaf } = context;
    let newCategory = row.category;
    let newCategoryId = row.categoryId;
    let newToAccount = row.toAccount;
    let newToAccountId = row.toAccountId;
    let newMerchant = row.merchant;
    let newAccountId = row.accountId;
    let newAccount = row.account;
    let newPaidByContactId = row.paidByContactId;
    let newPaidByContactName = row.paidByContactName;
    let newContactId = row.contactId;
    let newContactName = row.contactName;
    let newDebtRecordId = row.debtRecordId;
    let newIsSplitExpanded = row.isSplitExpanded;
    let newSplits = row.splits;
    let newFeeAmount = row.feeAmount || '';
    let newFeeCategory = row.feeCategory || DEFAULT_TRANSFER_FEE_CATEGORY;
    let newFeeCategoryId = row.feeCategoryId || '';
    let newIsFeeExpanded = Boolean(row.isFeeExpanded);

    if (newType !== 'expense' && newPaidByContactId) {
        newPaidByContactId = undefined;
        newPaidByContactName = undefined;
        if (!newAccountId && defaultLeaf?.id) {
            newAccountId = defaultLeaf.id;
            newAccount = defaultLeaf.name;
        } else if (!newAccountId) {
            newAccount = '';
        }
    }

    if (newType !== 'settlement') {
        newDebtRecordId = undefined;
    }

    if (newType !== 'transfer') {
        newFeeAmount = '';
        newFeeCategory = '';
        newFeeCategoryId = '';
        newIsFeeExpanded = false;
    }

    if (newType === 'transfer') {
        newCategory = '';
        newCategoryId = '';
        newMerchant = '';
        newContactId = undefined;
        newContactName = undefined;
        if (
            (row.accountId && row.toAccountId && row.accountId === row.toAccountId) ||
            (row.account && row.toAccount && row.account.trim().toLowerCase() === row.toAccount.trim().toLowerCase())
        ) {
            newToAccount = '';
            newToAccountId = '';
        }
        if (row.type !== 'transfer') {
            newIsSplitExpanded = false;
            newSplits = [];
            const resolvedFeeCat = resolveTransferFeeCategory(
                DEFAULT_TRANSFER_FEE_CATEGORY,
                undefined,
                categories
            );
            newFeeAmount = '';
            newFeeCategory = resolvedFeeCat.feeCategory;
            newFeeCategoryId = resolvedFeeCat.feeCategoryId || '';
            newIsFeeExpanded = false;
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
        if (row.type !== 'debt') {
            newIsSplitExpanded = false;
            newSplits = [];
        }
    } else if (newType === 'settlement') {
        newCategory = 'Debt Repayment';
        newCategoryId = '';
        newToAccount = '';
        newToAccountId = '';
        newIsSplitExpanded = false;
        newSplits = [];
        if (!newAccountId && defaultLeaf?.id) {
            newAccountId = defaultLeaf.id;
            newAccount = defaultLeaf.name;
        }
    } else {
        newToAccount = '';
        newToAccountId = '';
        newContactId = undefined;
        newContactName = undefined;
        const matchedCat = findMatchingCategory(
            categories.filter((c) => c.type === newType),
            row.categoryId,
            row.category,
            newType
        );
        if (matchedCat) {
            newCategory = matchedCat.name;
            newCategoryId = matchedCat.id || '';
        } else {
            newCategory = '';
            newCategoryId = '';
        }
        if (row.type !== newType) {
            newIsSplitExpanded = false;
            newSplits = [];
        }
    }

    const updatedErrors = { ...row.errors };
    delete updatedErrors.category;
    delete updatedErrors.toAccount;
    delete updatedErrors.splits;
    delete updatedErrors.debtRecordId;
    delete updatedErrors.feeAmount;
    delete updatedErrors.feeCategory;

    return syncUntouchedTransactionDetails({
        ...row,
        type: newType,
        debtType: row.debtType || 'receivable',
        debtRecordId: newDebtRecordId,
        contactId: newContactId,
        contactName: newContactName,
        account: newAccount,
        accountId: newAccountId,
        paidByContactId: newPaidByContactId,
        paidByContactName: newPaidByContactName,
        category: newCategory,
        categoryId: newCategoryId,
        toAccount: newToAccount,
        toAccountId: newToAccountId,
        merchant: newMerchant,
        isSplitExpanded: newIsSplitExpanded,
        splits: newSplits,
        feeAmount: newFeeAmount,
        feeCategory: newFeeCategory,
        feeCategoryId: newFeeCategoryId,
        isFeeExpanded: newIsFeeExpanded,
        errors: updatedErrors
    });
}

/**
 * @purpose Transitions a `Debt -> Borrowed` draft row into a contact-funded `Expense` row ("Paid by Someone"),
 *          preserving the selected contact as `paidByContactId`/`paidByContactName` while clearing debt-specific
 *          fields (`debtType`, `contactId`, `accountId`, and `Debt / Receivable` category).
 *
 * @primitive TransactionRow (Domain: EXP)
 * @invariant Never retains `accountId`, `debtType`, `contactId`, or `Debt / Receivable` category on the returned expense row.
 * @sideEffects Pure transformation returning a new TransactionRow; zero mutations.
 */
export function switchBorrowedDebtToContactExpense(
    row: TransactionRow,
    context: {
        categories: CategoryRefLike[];
        contacts: Pick<Contact, 'id' | 'name'>[];
    }
): TransactionRow {
    const matchedContact = row.contactId
        ? context.contacts.find((c) => c.id === row.contactId)
        : undefined;
    const resolvedContactId = matchedContact?.id || row.contactId || undefined;
    const resolvedContactName = matchedContact?.name || row.contactName || undefined;

    const isReservedDebtCategory =
        !row.category ||
        row.category.trim().toLowerCase() === 'debt / receivable' ||
        row.category.trim().toLowerCase() === 'debt repayment';
    const matchedExpenseCat = !isReservedDebtCategory
        ? findMatchingCategory(context.categories.filter((c) => c.type === 'expense'), row.categoryId, row.category, 'expense')
        : undefined;

    const updatedErrors = { ...row.errors };
    delete updatedErrors.category;
    delete updatedErrors.account;
    delete updatedErrors.splits;
    delete updatedErrors.debtRecordId;

    return syncUntouchedTransactionDetails({
        ...row,
        type: 'expense',
        debtType: undefined,
        debtRecordId: undefined,
        contactId: undefined,
        contactName: undefined,
        paidByContactId: resolvedContactId,
        paidByContactName: resolvedContactName,
        accountId: '',
        account: resolvedContactId ? formatPaidByAccountLabel(resolvedContactName) : '',
        category: matchedExpenseCat?.name || '',
        categoryId: matchedExpenseCat?.id || '',
        toAccount: '',
        toAccountId: '',
        isSplitExpanded: false,
        splits: [],
        errors: updatedErrors,
    });
}
