/**
 * @purpose 5-Mode Draft Row Validation Engine & Protected Transaction Edit-Lock Guard.
 *          Validates single and 1-to-N split TransactionRow drafts across expense, income, transfer,
 *          debt, and inline settlement modes while enforcing leaf-account and protected leg invariants.
 *
 * @primitive DraftValidationContext (Domain: EXP)
 *
 * @invariant 1. Enforces Leaf-Account Default Invariant on source, destination, and all split destination accounts.
 * @invariant 2. Enforces sum(splits) === amount (within ₱0.01) across expense, income, transfer, and debt splits.
 * @invariant 3. Protected investment and transfer-fee leg edits preserve original structural fields and allow only details/notes updates.
 *
 * @sideEffects Pure validation returning normalized Transaction payloads; zero Firestore or DOM side effects.
 *
 * @whyNot Keeping validateDraftRow inside validators.ts: Separating L5 draft row validation from L1 sanitizers
 *         and L4 hydration eliminates circular dependencies with investmentLedger.ts and transferFeeLedger.ts.
 */

import type { CategorySplit, Contact, DebtRecord, DebtType } from '../types/accounting';
import type { Transaction } from '../firebase/transactions';
import { calculateDebtSettlementEdit } from '../firebase/helpers.ts';
import { isInvestmentProtectedTransaction } from './investmentMath.ts';
import { isTransferFeeLeg, validateTransferFeeInput } from './transferFeeLedger.ts';
import {
    findMatchingAccount,
    findMatchingCategory,
    isTransactableLeafAccount,
    roundCurrency,
    sanitizeText,
    validateDateString,
    validatePositiveAmount,
    type AccountRefLike,
    type CategoryRefLike,
    type ValidationResult
} from './transactionSanitizers.ts';
import type { TransactionRow } from './transactionDraftHydration.ts';
import {
    formatPaidByAccountLabel,
    isContactFundedExpense
} from './contactFundedExpense.ts';

/**
 * @purpose Context required by validateDraftRow to validate leaf accounts, categories, contacts, and debt headroom.
 */
export interface DraftValidationContext {
    userId: string;
    accounts: AccountRefLike[];
    categories: CategoryRefLike[];
    contacts: Contact[];
    debtRecords: DebtRecord[];
    isEditMode?: boolean;
    isRepaymentEdit?: boolean;
    originalTransaction?: Transaction | null;
}

/**
 * @purpose Converts a stored transaction date value (Date, Firestore Timestamp-like, or string/number)
 *          into its exact original Date instant for protected edit-lock preservation.
 *
 * @param rawDate Stored transaction date field from originalTransaction.
 * @returns Preserved Date instance.
 */
function toOriginalTransactionDate(rawDate: unknown): Date {
    if (rawDate instanceof Date) return rawDate;
    if (rawDate && typeof (rawDate as { toDate?: unknown }).toDate === 'function') {
        return (rawDate as { toDate: () => Date }).toDate();
    }
    return new Date(rawDate as string | number);
}

/**
 * @purpose Validates a single 5-mode TransactionRow (including 4-type splits #28 and inline debt settlement #29)
 *          and produces a normalized Transaction payload ready for addTransactionsBatch or updateTransaction.
 *
 * @primitive ValidationResult (Domain: EXP)
 * @invariant 1. Enforces Leaf-Account Default Invariant on source, destination, and all split destination accounts.
 * @invariant 2. Enforces sum(splits) === amount (within ₱0.01) across expense, income, transfer, and debt splits.
 * @invariant 3. Enforces payment headroom <= remainingAmount (or remainingAmount + oldAmount in edit mode) for settlements.
 * @sideEffects Pure validation; zero mutations.
 */
export function validateDraftRow(
    row: TransactionRow,
    context: DraftValidationContext
): ValidationResult<Transaction> {
    const errors: Record<string, string> = {};

    const amountCheck = validatePositiveAmount(row.amount, 'Amount');
    if (!amountCheck.isValid) {
        errors.amount = amountCheck.error!;
    }

    const dateCheck = validateDateString(row.date, 'Date');
    if (!dateCheck.isValid) {
        errors.date = dateCheck.error!;
    }

    const isContactFundedRow = row.type === 'expense' && Boolean(row.paidByContactId && row.paidByContactId.trim().length > 0);
    const matchedPaidByContact = isContactFundedRow
        ? context.contacts.find((c) => c.id === row.paidByContactId)
        : undefined;

    const selectedAcc = isContactFundedRow
        ? undefined
        : findMatchingAccount(context.accounts, row.accountId, row.account);

    if (isContactFundedRow) {
        if (context.contacts.length > 0 && !matchedPaidByContact) {
            const isPreservedOriginalContact = Boolean(
                context.isEditMode &&
                context.originalTransaction &&
                context.originalTransaction.paidByContactId === row.paidByContactId
            );
            if (!isPreservedOriginalContact) {
                errors.account = 'Please select a valid contact for "Paid by Someone".';
            }
        }
    } else if (!row.account.trim() && !row.accountId.trim()) {
        errors.account = 'Account is required.';
    } else if (context.accounts.length > 0 && !selectedAcc) {
        errors.account = 'Please select a valid leaf account.';
    } else if (selectedAcc && !isTransactableLeafAccount(selectedAcc, context.accounts)) {
        errors.account = 'Parent group headers cannot be selected. Please choose a leaf account.';
    }

    const resolvedPaidByContactName = isContactFundedRow
        ? (matchedPaidByContact?.name || sanitizeText(row.paidByContactName || '', 100) || 'Contact')
        : undefined;
    const cleanAccountName = isContactFundedRow
        ? formatPaidByAccountLabel(resolvedPaidByContactName)
        : (selectedAcc?.name || sanitizeText(row.account));
    const cleanAccountId = isContactFundedRow
        ? undefined
        : (selectedAcc?.id || (row.accountId.trim() || undefined));
    const cleanMerchant = sanitizeText(row.merchant, 100) || undefined;
    const cleanTransactionDetails = sanitizeText(row.transactionDetails, 255) || undefined;
    const cleanNote = sanitizeText(row.note, 255) || undefined;

    // -------------------------------------------------------------------------
    // PROTECTED INVESTMENT TRANSACTION EDIT LOCK (AGE-47)
    // -------------------------------------------------------------------------
    if (context.isEditMode && context.originalTransaction && isInvestmentProtectedTransaction(context.originalTransaction)) {
        const orig = context.originalTransaction;
        const origDate = toOriginalTransactionDate(orig.date);
        return {
            isValid: true,
            errors: {},
            sanitizedData: {
                userId: orig.userId || context.userId,
                type: orig.type,
                amount: orig.amount,
                category: orig.category,
                ...(orig.categoryId !== undefined ? { categoryId: orig.categoryId } : {}),
                account: orig.account,
                ...(orig.accountId !== undefined ? { accountId: orig.accountId } : {}),
                ...(orig.merchant !== undefined ? { merchant: orig.merchant } : {}),
                transactionDetails: cleanTransactionDetails,
                note: cleanNote,
                date: origDate,
                ...(orig.investmentLogId !== undefined ? { investmentLogId: orig.investmentLogId } : {}),
                ...(orig.investmentHoldingId !== undefined ? { investmentHoldingId: orig.investmentHoldingId } : {}),
                ...(orig.investmentHoldingName !== undefined ? { investmentHoldingName: orig.investmentHoldingName } : {}),
                ...(orig.investmentEventType !== undefined ? { investmentEventType: orig.investmentEventType } : {}),
                ...(orig.investmentLegRole !== undefined ? { investmentLegRole: orig.investmentLegRole } : {}),
                ...(orig.investmentQuantityDelta !== undefined ? { investmentQuantityDelta: orig.investmentQuantityDelta } : {})
            }
        };
    }

    // -------------------------------------------------------------------------
    // PROTECTED TRANSFER FEE LEG EDIT LOCK (AGE-49 / 4A-1)
    // -------------------------------------------------------------------------
    if (context.isEditMode && context.originalTransaction && isTransferFeeLeg(context.originalTransaction)) {
        const orig = context.originalTransaction;
        const origDate = toOriginalTransactionDate(orig.date);
        return {
            isValid: true,
            errors: {},
            sanitizedData: {
                userId: orig.userId || context.userId,
                type: orig.type,
                amount: orig.amount,
                category: orig.category,
                ...(orig.categoryId !== undefined ? { categoryId: orig.categoryId } : {}),
                account: orig.account,
                ...(orig.accountId !== undefined ? { accountId: orig.accountId } : {}),
                ...(orig.merchant !== undefined ? { merchant: orig.merchant } : {}),
                transactionDetails: cleanTransactionDetails,
                note: cleanNote,
                date: origDate,
                ...(orig.transferFeeParentId !== undefined ? { transferFeeParentId: orig.transferFeeParentId } : {}),
                ...(orig.transferLegRole !== undefined ? { transferLegRole: orig.transferLegRole } : {})
            }
        };
    }

    const orig = context.originalTransaction;
    const wasOrigContactFunded = Boolean(context.isEditMode && orig && isContactFundedExpense(orig));
    if (wasOrigContactFunded && orig) {
        const linkedContactDebt = orig.debtRecordId
            ? context.debtRecords.find((d) => d.id === orig.debtRecordId)
            : undefined;
        const settledAmount = linkedContactDebt?.amountSettled || 0;
        if (settledAmount > 0.001) {
            if (row.type !== 'expense') {
                errors.type = 'Cannot change transaction type after settlements have been recorded. Revert settlements in Debt Tracker first.';
            } else if (!isContactFundedRow) {
                errors.account = 'Cannot switch a settled contact-funded expense back to an owned account. Revert settlements in Debt Tracker first.';
            } else {
                const origContactId = linkedContactDebt?.contactId || orig.paidByContactId;
                if (row.paidByContactId !== origContactId) {
                    errors.account = 'Cannot change who paid for this expense after settlements have been recorded. Revert settlements in Debt Tracker first.';
                }
            }
            if (amountCheck.isValid && amountCheck.parsedAmount! < settledAmount - 0.005) {
                errors.amount = `Amount cannot be less than the already settled amount (₱${settledAmount.toFixed(2)}).`;
            }
        }
    }

    const hadOriginalSplits = Boolean(
        context.isEditMode &&
        !orig?.escrowEntryType &&
        (((orig?.categorySplits?.length ?? 0) > 0) || ((orig?.itemizedBreakdown?.length ?? 0) > 0))
    );

    // -------------------------------------------------------------------------
    // MODE 1: INLINE DEBT SETTLEMENT (#29)
    // -------------------------------------------------------------------------
    if (row.type === 'settlement') {
        if (!row.debtRecordId) {
            errors.category = 'Please select a debt record to settle.';
        }

        const targetDebt = row.debtRecordId
            ? context.debtRecords.find((d) => d.id === row.debtRecordId)
            : undefined;

        if (row.debtRecordId && !targetDebt) {
            errors.category = 'Selected debt record was not found.';
        } else if (targetDebt) {
            const remaining = targetDebt.remainingAmount !== undefined
                ? targetDebt.remainingAmount
                : Math.max(0, targetDebt.amount - (targetDebt.amountSettled || 0));

            if (targetDebt.status === 'settled' || remaining <= 0.005) {
                errors.category = 'This debt record is already settled.';
            } else if (amountCheck.isValid && amountCheck.parsedAmount! > remaining + 0.001) {
                errors.amount = `Payment amount (₱${amountCheck.parsedAmount!.toFixed(2)}) cannot exceed remaining debt balance (₱${remaining.toFixed(2)}).`;
            }
        }

        if (Object.keys(errors).length > 0 || !targetDebt) {
            return { isValid: false, errors };
        }

        return {
            isValid: true,
            errors: {},
            sanitizedData: {
                userId: context.userId,
                type: targetDebt.type === 'payable' ? 'expense' : 'income',
                amount: amountCheck.parsedAmount!,
                category: 'Debt Repayment',
                account: cleanAccountName,
                accountId: cleanAccountId,
                merchant: cleanMerchant,
                transactionDetails: cleanTransactionDetails,
                note: cleanNote,
                date: dateCheck.parsedDate!,
                debtRecordId: targetDebt.id,
                contactId: targetDebt.contactId,
                contactName: targetDebt.contactName,
                debtType: targetDebt.type
            }
        };
    }

    // -------------------------------------------------------------------------
    // MODE 2: DEBT / RECEIVABLE (Whole or 1-to-N Split #28)
    // -------------------------------------------------------------------------
    if (row.type === 'debt') {
        const effectiveDebtType: DebtType = row.debtType || 'receivable';
        const canonicalTxType: 'expense' | 'income' = effectiveDebtType === 'payable' ? 'income' : 'expense';
        const hasSplits = Boolean(row.isSplitExpanded && row.splits && row.splits.length > 0);
        let convertedSplits: CategorySplit[] | undefined;

        if (hasSplits) {
            const splits = row.splits!;
            let splitSum = 0;
            convertedSplits = [];

            for (const split of splits) {
                const splitAmtCheck = validatePositiveAmount(split.amount, 'Split amount');
                if (!splitAmtCheck.isValid) {
                    errors.splits = splitAmtCheck.error!;
                    continue;
                }
                splitSum += splitAmtCheck.parsedAmount!;

                if (!split.contactId) {
                    errors.splits = 'Please select a contact for every split debt allocation.';
                    continue;
                }
                const matchedContact = context.contacts.find((c) => c.id === split.contactId);
                const splitDebtType: DebtType = split.debtType || effectiveDebtType;

                convertedSplits.push({
                    id: split.id,
                    category: 'Account Receivable',
                    amount: splitAmtCheck.parsedAmount!,
                    transactionDetails: sanitizeText(split.transactionDetails, 255) || undefined,
                    notes: sanitizeText(split.notes, 255) || undefined,
                    isReceivable: true,
                    debtType: splitDebtType,
                    contactId: split.contactId,
                    contactName: matchedContact?.name || split.contactName || 'Contact',
                    debtRecordId: context.isEditMode ? split.debtRecordId : undefined
                });
            }

            if (amountCheck.isValid && !errors.splits) {
                const diff = Math.abs(roundCurrency(splitSum - amountCheck.parsedAmount!));
                if (diff >= 0.01) {
                    errors.splits = `Sum of splits (₱${splitSum.toFixed(2)}) must equal transaction total (₱${amountCheck.parsedAmount!.toFixed(2)}).`;
                }
            }
        } else if (!row.contactId) {
            errors.category = 'Please select a contact for this debt / receivable.';
        }

        if (Object.keys(errors).length > 0) {
            return { isValid: false, errors };
        }

        const matchedContact = row.contactId
            ? context.contacts.find((c) => c.id === row.contactId)
            : undefined;
        const resolvedContactName = matchedContact?.name || row.contactName || 'Contact';

        return {
            isValid: true,
            errors: {},
            sanitizedData: {
                userId: context.userId,
                type: canonicalTxType,
                amount: amountCheck.parsedAmount!,
                category: 'Debt / Receivable',
                debtType: effectiveDebtType,
                contactId: hasSplits ? undefined : row.contactId,
                contactName: hasSplits ? undefined : resolvedContactName,
                account: cleanAccountName,
                accountId: cleanAccountId,
                merchant: cleanMerchant,
                transactionDetails: cleanTransactionDetails,
                note: cleanNote,
                date: dateCheck.parsedDate!,
                debtRecordId: (context.isEditMode && !wasOrigContactFunded) ? (row.debtRecordId || context.originalTransaction?.debtRecordId) : undefined,
                ...(wasOrigContactFunded ? { paidByContactId: undefined, paidByContactName: undefined } : {}),
                ...(hasSplits || hadOriginalSplits ? { categorySplits: convertedSplits } : {})
            }
        };
    }

    // -------------------------------------------------------------------------
    // MODE 3: TRANSFER (1-to-1 or 1-to-N Split Transfer #28 + Optional Fee #54)
    // -------------------------------------------------------------------------
    if (row.type === 'transfer') {
        const feeValidation = validateTransferFeeInput({
            rawFeeAmount: row.feeAmount,
            rawFeeCategory: row.feeCategory,
            rawFeeCategoryId: row.feeCategoryId,
            categories: context.categories
        });
        if (!feeValidation.isValid) {
            if (feeValidation.errors.feeAmount) {
                errors.feeAmount = feeValidation.errors.feeAmount;
            }
            if (feeValidation.errors.feeCategory) {
                errors.feeCategory = feeValidation.errors.feeCategory;
            }
        }

        const feePayload: Partial<Transaction> = feeValidation.isValid && feeValidation.feeAmount > 0
            ? {
                feeAmount: feeValidation.feeAmount,
                feeCategory: feeValidation.feeCategory,
                ...(feeValidation.feeCategoryId ? { feeCategoryId: feeValidation.feeCategoryId } : {})
            }
            : context.isEditMode
                ? {
                    feeAmount: 0,
                    feeCategory: undefined,
                    feeCategoryId: undefined
                }
                : {};

        const hasSplits = Boolean(row.isSplitExpanded && row.splits && row.splits.length > 0);
        let convertedSplits: CategorySplit[] | undefined;

        if (hasSplits) {
            const splits = row.splits!;
            let splitSum = 0;
            convertedSplits = [];

            for (const split of splits) {
                const splitAmtCheck = validatePositiveAmount(split.amount, 'Split amount');
                if (!splitAmtCheck.isValid) {
                    errors.splits = splitAmtCheck.error!;
                    continue;
                }
                splitSum += splitAmtCheck.parsedAmount!;

                const destAcc = findMatchingAccount(context.accounts, split.toAccountId, split.toAccount);
                if (!split.toAccountId && !split.toAccount) {
                    errors.splits = 'Please select a destination leaf account for every transfer split.';
                    continue;
                }
                if (context.accounts.length > 0 && !destAcc) {
                    errors.splits = 'Please select a valid destination leaf account for every transfer split.';
                    continue;
                }
                if (destAcc && !isTransactableLeafAccount(destAcc, context.accounts)) {
                    errors.splits = 'Parent group headers cannot be selected as transfer destinations.';
                    continue;
                }
                const isSameAsSource = Boolean(
                    (selectedAcc?.id && destAcc?.id && selectedAcc.id === destAcc.id) ||
                    (cleanAccountName && (destAcc?.name || split.toAccount) &&
                        cleanAccountName.toLowerCase() === (destAcc?.name || split.toAccount || '').trim().toLowerCase())
                );
                if (isSameAsSource) {
                    errors.splits = 'Split destination accounts must differ from the source account.';
                    continue;
                }

                convertedSplits.push({
                    id: split.id,
                    category: 'Transfer',
                    amount: splitAmtCheck.parsedAmount!,
                    transactionDetails: sanitizeText(split.transactionDetails, 255) || undefined,
                    notes: sanitizeText(split.notes, 255) || undefined,
                    toAccountId: destAcc?.id || split.toAccountId,
                    toAccount: destAcc?.name || sanitizeText(split.toAccount)
                });
            }

            if (amountCheck.isValid && !errors.splits) {
                const diff = Math.abs(roundCurrency(splitSum - amountCheck.parsedAmount!));
                if (diff >= 0.01) {
                    errors.splits = `Sum of splits (₱${splitSum.toFixed(2)}) must equal transaction total (₱${amountCheck.parsedAmount!.toFixed(2)}).`;
                }
            }

            if (Object.keys(errors).length > 0) {
                return { isValid: false, errors };
            }

            return {
                isValid: true,
                errors: {},
                sanitizedData: {
                    userId: context.userId,
                    type: 'transfer',
                    amount: amountCheck.parsedAmount!,
                    category: 'Transfer',
                    account: cleanAccountName,
                    accountId: cleanAccountId,
                    merchant: undefined,
                    transactionDetails: cleanTransactionDetails,
                    note: cleanNote,
                    date: dateCheck.parsedDate!,
                    toAccount: undefined,
                    toAccountId: undefined,
                    ...(wasOrigContactFunded ? { paidByContactId: undefined, paidByContactName: undefined } : {}),
                    categorySplits: convertedSplits,
                    ...feePayload
                }
            };
        }

        // Standard 1-to-1 Transfer
        const selectedToAcc = findMatchingAccount(context.accounts, row.toAccountId, row.toAccount);
        if (!row.toAccount.trim() && !row.toAccountId.trim()) {
            errors.toAccount = 'Destination account is required.';
        } else if (context.accounts.length > 0 && !selectedToAcc) {
            errors.toAccount = 'Please select a valid destination leaf account.';
        } else if (selectedToAcc && !isTransactableLeafAccount(selectedToAcc, context.accounts)) {
            errors.toAccount = 'Parent group headers cannot be selected. Please choose a leaf account.';
        } else if (
            (cleanAccountId && (selectedToAcc?.id || row.toAccountId) && cleanAccountId === (selectedToAcc?.id || row.toAccountId)) ||
            (cleanAccountName && (selectedToAcc?.name || row.toAccount) &&
                cleanAccountName.toLowerCase() === (selectedToAcc?.name || row.toAccount).trim().toLowerCase())
        ) {
            errors.toAccount = 'Source and destination accounts must be different.';
        }

        if (Object.keys(errors).length > 0) {
            return { isValid: false, errors };
        }

        return {
            isValid: true,
            errors: {},
            sanitizedData: {
                userId: context.userId,
                type: 'transfer',
                amount: amountCheck.parsedAmount!,
                category: 'Transfer',
                account: cleanAccountName,
                accountId: cleanAccountId,
                toAccount: selectedToAcc?.name || sanitizeText(row.toAccount),
                toAccountId: selectedToAcc?.id || (row.toAccountId.trim() || undefined),
                merchant: undefined,
                transactionDetails: cleanTransactionDetails,
                note: cleanNote,
                date: dateCheck.parsedDate!,
                ...(wasOrigContactFunded ? { paidByContactId: undefined, paidByContactName: undefined } : {}),
                ...(hadOriginalSplits ? { categorySplits: undefined } : {}),
                ...feePayload
            }
        };
    }

    // -------------------------------------------------------------------------
    // MODE 4 & 5: EXPENSE / INCOME (Standard, Split #28, or Repayment Edit)
    // -------------------------------------------------------------------------
    if (context.isRepaymentEdit && context.originalTransaction) {
        const parentDebtId = context.originalTransaction.debtRecordId;
        const parentDebt = parentDebtId ? context.debtRecords.find((d) => d.id === parentDebtId) : undefined;
        if (parentDebt && amountCheck.isValid) {
            const editCheck = calculateDebtSettlementEdit(
                parentDebt,
                context.originalTransaction.amount,
                amountCheck.parsedAmount!
            );
            if (!editCheck.isValid) {
                errors.amount = editCheck.error || 'Payment amount exceeds remaining debt headroom.';
            }
        }

        if (Object.keys(errors).length > 0) {
            return { isValid: false, errors };
        }

        const canonicalRepaymentType: 'income' | 'expense' = context.originalTransaction.debtType === 'payable'
            ? 'expense'
            : 'income';

        return {
            isValid: true,
            errors: {},
            sanitizedData: {
                userId: context.userId,
                type: canonicalRepaymentType,
                amount: amountCheck.parsedAmount!,
                category: 'Debt Repayment',
                account: cleanAccountName,
                accountId: cleanAccountId,
                merchant: cleanMerchant,
                transactionDetails: cleanTransactionDetails,
                note: cleanNote,
                date: dateCheck.parsedDate!,
                debtRecordId: context.originalTransaction.debtRecordId,
                debtPaymentId: context.originalTransaction.debtPaymentId,
                contactId: context.originalTransaction.contactId,
                contactName: context.originalTransaction.contactName,
                debtType: context.originalTransaction.debtType
            }
        };
    }

    const txDirection: 'expense' | 'income' = row.type === 'income' ? 'income' : 'expense';
    const hasSplits = Boolean(row.isSplitExpanded && row.splits && row.splits.length > 0);
    let convertedSplits: CategorySplit[] | undefined;

    if (hasSplits) {
        const splits = row.splits!;
        let splitSum = 0;
        let splitHasError = false;
        convertedSplits = [];

        for (const split of splits) {
            const splitAmtCheck = validatePositiveAmount(split.amount, 'Split amount');
            if (!splitAmtCheck.isValid) {
                splitHasError = true;
            } else {
                splitSum += splitAmtCheck.parsedAmount!;
            }

            const isReceivableSplit = txDirection === 'expense' && split.isReceivable;
            if (isContactFundedRow && isReceivableSplit) {
                splitHasError = true;
                errors.splits = 'Contact-funded ("Paid by Someone") expenses cannot include "Paid for someone" receivable splits.';
            }
            if (!split.category.trim() && !isReceivableSplit) {
                splitHasError = true;
            }
            if (isReceivableSplit && !split.contactId) {
                splitHasError = true;
                errors.splits = 'Please select a contact for items marked as receivable.';
            }

            const matchedSplitCat = !isReceivableSplit
                ? findMatchingCategory(context.categories, split.categoryId, split.category, txDirection)
                : undefined;
            const matchedContact = isReceivableSplit && split.contactId
                ? context.contacts.find((c) => c.id === split.contactId)
                : undefined;

            convertedSplits.push({
                id: split.id,
                category: isReceivableSplit
                    ? 'Account Receivable'
                    : (matchedSplitCat?.name || sanitizeText(split.category) || (txDirection === 'income' ? 'Income' : 'General Expense')),
                categoryId: isReceivableSplit ? undefined : (matchedSplitCat?.id || split.categoryId || undefined),
                amount: splitAmtCheck.isValid ? splitAmtCheck.parsedAmount! : 0,
                transactionDetails: sanitizeText(split.transactionDetails, 255) || undefined,
                notes: sanitizeText(split.notes, 255) || undefined,
                isReceivable: isReceivableSplit,
                debtType: isReceivableSplit ? 'receivable' : undefined,
                contactId: isReceivableSplit ? split.contactId : undefined,
                contactName: isReceivableSplit ? (matchedContact?.name || split.contactName || 'Contact') : undefined,
                debtRecordId: context.isEditMode && isReceivableSplit ? split.debtRecordId : undefined
            });
        }

        if (amountCheck.isValid) {
            const diff = Math.abs(roundCurrency(splitSum - amountCheck.parsedAmount!));
            if (diff >= 0.01) {
                splitHasError = true;
                errors.splits = `Sum of splits (₱${splitSum.toFixed(2)}) must equal transaction total (₱${amountCheck.parsedAmount!.toFixed(2)}).`;
            }
        }

        if (splitHasError && !errors.splits) {
            errors.splits = 'Please check split categories and amounts.';
        }
    }

    const matchedTopCat = findMatchingCategory(context.categories, row.categoryId, row.category, txDirection);
    let finalCategory = matchedTopCat?.name || sanitizeText(row.category);
    let finalCategoryId = matchedTopCat?.id || (row.categoryId.trim() || undefined);

    if (!finalCategory) {
        if (hasSplits && convertedSplits && convertedSplits.length > 0) {
            if (!errors.splits) {
                const dominantOperatingSplit = convertedSplits
                    .filter((s) => !s.isReceivable && s.category)
                    .sort((a, b) => b.amount - a.amount)[0];
                if (dominantOperatingSplit) {
                    finalCategory = dominantOperatingSplit.category;
                    finalCategoryId = dominantOperatingSplit.categoryId;
                } else {
                    finalCategory = txDirection === 'income' ? 'Split Income' : 'Split Expense';
                }
            }
        } else {
            errors.category = 'Category is required.';
        }
    }

    if (Object.keys(errors).length > 0) {
        return { isValid: false, errors };
    }

    return {
        isValid: true,
        errors: {},
        sanitizedData: {
            userId: context.userId,
            type: txDirection,
            amount: amountCheck.parsedAmount!,
            category: finalCategory,
            categoryId: finalCategoryId,
            account: cleanAccountName,
            ...(isContactFundedRow
                ? {
                    accountId: undefined,
                    paidByContactId: row.paidByContactId!.trim(),
                    paidByContactName: resolvedPaidByContactName,
                }
                : {
                    accountId: cleanAccountId,
                    ...(wasOrigContactFunded
                        ? { paidByContactId: undefined, paidByContactName: undefined }
                        : {}),
                }),
            merchant: cleanMerchant,
            transactionDetails: cleanTransactionDetails,
            note: cleanNote,
            date: dateCheck.parsedDate!,
            ...(hasSplits || hadOriginalSplits ? { categorySplits: convertedSplits } : {})
        }
    };
}
