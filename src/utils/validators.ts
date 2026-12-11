/**
 * @purpose Centralized Form Validation and Data Sanitization Engine.
 *          Provides boundary-level input cleaning, field-level error mapping, currency rounding,
 *          and domain schema invariants before Firestore persistence.
 *
 * @primitive ValidationResult (Domain: EXP)
 *
 * @invariant 1. Financial amounts must be finite, strictly positive, and rounded to two decimal places.
 * @invariant 2. Never trusts raw user input; strips leading/trailing whitespace and enforces maximum length ceilings.
 * @invariant 3. Transfer transactions require distinct source and destination accounts.
 *
 * @sideEffects Pure validation functions; zero mutations to database or global state.
 *
 * @whyNot Inline component validation: Decentralized validation in React components causes schema drift,
 *         unhandled NaN amounts, and inconsistent error messages across modals and drawers.
 */

import type {
    AccountType,
    CategorySplit,
    Contact,
    DebtRecord,
    DebtType,
    TransactionDraftMode
} from '../types/accounting';
import type { Transaction } from '../firebase/transactions';
import { isDebtRepaymentTransaction, calculateDebtSettlementEdit } from '../firebase/helpers.ts';
import { isInvestmentProtectedTransaction } from './investmentLedger.ts';
import {
    DEFAULT_TRANSFER_FEE_CATEGORY,
    isTransferFeeLeg,
    resolveTransferFeeCategory,
    validateTransferFeeInput
} from './transferFeeLedger.ts';
import { formatLocalDateToInput } from './formatters.ts';
import { evaluateMathExpression, resolveNumericDraft } from './mathExpression.ts';
import { resolveCategoryHierarchyPath } from './categoryTree.ts';

/**
 * @purpose Generic result container holding validation boolean state, field-level error messages, and sanitized payload.
 */
export interface ValidationResult<T> {
    isValid: boolean;
    errors: Record<string, string>;
    sanitizedData?: T;
}

// -----------------------------------------------------------------------------
// 1. PRIMITIVE VALIDATORS & SANITIZERS
// -----------------------------------------------------------------------------

/**
 * @purpose Trims whitespace and clamps string length to enforce boundary sanitization.
 *
 * @param value Raw input value to sanitize.
 * @param maxLength Upper character limit ceiling (default: 255).
 * @returns Sanitized and clamped string.
 */
export function sanitizeText(value: unknown, maxLength: number = 255): string {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, maxLength);
}

/**
 * @purpose Validates that a monetary input is a finite, positive number and rounds to two decimal places.
 *
 * @primitive CurrencyAmount (Domain: EXP)
 *
 * @invariant Input must be strictly greater than 0 and below maxLimit; fractional cents rounded to 2 decimals.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @param value String or numeric currency input.
 * @param fieldName Human-readable field label for error messages.
 * @param maxLimit Upper monetary boundary ceiling (default: 1,000,000,000).
 */
export function validatePositiveAmount(
    value: string | number | undefined | null,
    fieldName: string = 'Amount',
    maxLimit: number = 1_000_000_000
): { isValid: boolean; error?: string; parsedAmount?: number } {
    if (value === undefined || value === null || value === '') {
        return { isValid: false, error: `${fieldName} is required.` };
    }

    let num: number;
    if (typeof value === 'string') {
        const evalRes = evaluateMathExpression(value, { decimals: 2, allowNegative: true });
        if (!evalRes.ok) {
            if (evalRes.errorCode === 'EMPTY') {
                return { isValid: false, error: `${fieldName} is required.` };
            }
            if (evalRes.errorCode === 'DIV_ZERO') {
                return { isValid: false, error: `${fieldName} cannot divide by zero.` };
            }
            if (evalRes.errorCode === 'OVERFLOW') {
                return { isValid: false, error: `${fieldName} cannot exceed ₱${maxLimit.toLocaleString()}.` };
            }
            return { isValid: false, error: `Please enter a valid numeric ${fieldName.toLowerCase()}.` };
        }
        num = evalRes.value;
    } else {
        num = value;
    }

    if (isNaN(num) || !isFinite(num)) {
        return { isValid: false, error: `Please enter a valid numeric ${fieldName.toLowerCase()}.` };
    }

    if (num <= 0) {
        return { isValid: false, error: `${fieldName} must be greater than ₱0.` };
    }

    if (num > maxLimit) {
        return { isValid: false, error: `${fieldName} cannot exceed ₱${maxLimit.toLocaleString()}.` };
    }

    // Round to 2 decimal places to avoid floating point fractional cents (e.g. 10.9999999)
    const rounded = Math.round(num * 100) / 100;
    return { isValid: true, parsedAmount: rounded };
}

/**
 * @purpose Validates non-empty text within minimum and maximum length boundaries.
 *
 * @param value Input text value.
 * @param fieldName Label for error messages.
 * @param minLength Minimum character length (default: 1).
 * @param maxLength Maximum character length (default: 100).
 */
export function validateRequiredText(
    value: unknown,
    fieldName: string,
    minLength: number = 1,
    maxLength: number = 100
): { isValid: boolean; error?: string; sanitizedText?: string } {
    const text = sanitizeText(value, maxLength);

    if (text.length < minLength) {
        return {
            isValid: false,
            error: minLength === 1
                ? `${fieldName} is required.`
                : `${fieldName} must be at least ${minLength} characters.`
        };
    }

    return { isValid: true, sanitizedText: text };
}

/**
 * @purpose Validates YYYY-MM-DD ISO date format and verifies calendar date validity.
 *
 * @param dateStr Raw date string.
 * @param fieldName Label for error reporting.
 */
export function validateDateString(
    dateStr: unknown,
    fieldName: string = 'Date'
): { isValid: boolean; error?: string; parsedDate?: Date } {
    if (typeof dateStr !== 'string' || !dateStr.trim()) {
        return { isValid: false, error: `${fieldName} is required.` };
    }

    const trimmed = dateStr.trim();
    // Regex for YYYY-MM-DD
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        return { isValid: false, error: `${fieldName} must be in YYYY-MM-DD format.` };
    }

    const dateObj = new Date(`${trimmed}T12:00:00`);
    if (isNaN(dateObj.getTime())) {
        return { isValid: false, error: `Please provide a valid calendar ${fieldName.toLowerCase()}.` };
    }

    return { isValid: true, parsedDate: dateObj };
}

/**
 * @purpose Validates standard email address syntax if provided; permits empty/undefined values.
 *
 * @param email Raw email string.
 */
export function validateOptionalEmail(
    email: unknown
): { isValid: boolean; error?: string; sanitizedEmail?: string } {
    if (!email || typeof email !== 'string' || !email.trim()) {
        return { isValid: true, sanitizedEmail: undefined };
    }

    const trimmed = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (!emailRegex.test(trimmed)) {
        return { isValid: false, error: 'Please enter a valid email address.' };
    }

    return { isValid: true, sanitizedEmail: trimmed };
}

// -----------------------------------------------------------------------------
// 2. FORM-SPECIFIC VALIDATORS
// -----------------------------------------------------------------------------

/**
 * @purpose Raw input model for transaction creation and editing forms.
 */
export interface TransactionFormData {
    type: 'expense' | 'income' | 'transfer';
    amount: string | number;
    account: string;
    accountId?: string;
    toAccount?: string;
    toAccountId?: string;
    category?: string;
    categoryId?: string;
    merchant?: string;
    transactionDetails?: string;
    note?: string;
    date: string;
}

/**
 * @purpose Sanitized and typed transaction form data ready for Firestore persistence.
 */
export interface SanitizedTransactionData {
    type: 'expense' | 'income' | 'transfer';
    amount: number;
    account: string;
    accountId?: string;
    toAccount?: string;
    toAccountId?: string;
    category: string;
    categoryId?: string;
    merchant?: string;
    transactionDetails?: string;
    note?: string;
    date: Date;
}

/**
 * @purpose Validates and sanitizes transaction form inputs enforcing amount, account, and transfer invariants.
 *
 * @primitive Transaction (Domain: EXP)
 *
 * @invariant Transfer source and destination accounts must not be identical.
 *
 * @sideEffects Pure validation; zero mutations.
 *
 * @param data Raw transaction form data.
 */
export function validateTransactionForm(data: TransactionFormData): ValidationResult<SanitizedTransactionData> {
    const errors: Record<string, string> = {};

    // 1. Amount
    const amountCheck = validatePositiveAmount(data.amount, 'Amount');
    if (!amountCheck.isValid) {
        errors.amount = amountCheck.error!;
    }

    // 2. Source Account
    const accountCheck = validateRequiredText(data.account, 'Account');
    if (!accountCheck.isValid) {
        errors.account = accountCheck.error!;
    }

    // 3. Transfer destination account validation
    if (data.type === 'transfer') {
        const toAccountCheck = validateRequiredText(data.toAccount, 'Destination account');
        if (!toAccountCheck.isValid) {
            errors.toAccount = toAccountCheck.error!;
        } else if (
            (data.accountId && data.toAccountId && data.accountId.trim() === data.toAccountId.trim()) ||
            (data.account && data.toAccount && data.account.trim().toLowerCase() === data.toAccount.trim().toLowerCase())
        ) {
            errors.toAccount = 'Source and destination accounts must be different.';
        }
    }

    // 4. Category (for expense and income)
    let finalCategory = 'Transfer';
    if (data.type !== 'transfer') {
        const categoryCheck = validateRequiredText(data.category, 'Category');
        if (!categoryCheck.isValid) {
            errors.category = categoryCheck.error!;
        } else {
            finalCategory = categoryCheck.sanitizedText!;
        }
    }

    // 5. Date
    const dateCheck = validateDateString(data.date, 'Date');
    if (!dateCheck.isValid) {
        errors.date = dateCheck.error!;
    }

    const isValid = Object.keys(errors).length === 0;

    if (!isValid) {
        return { isValid: false, errors };
    }

    return {
        isValid: true,
        errors: {},
        sanitizedData: {
            type: data.type,
            amount: amountCheck.parsedAmount!,
            account: accountCheck.sanitizedText!,
            accountId: data.accountId,
            toAccount: data.type === 'transfer' ? sanitizeText(data.toAccount) : undefined,
            toAccountId: data.type === 'transfer' ? data.toAccountId : undefined,
            category: finalCategory,
            categoryId: data.categoryId,
            merchant: data.type !== 'transfer' ? sanitizeText(data.merchant, 100) || undefined : undefined,
            transactionDetails: sanitizeText(data.transactionDetails, 255) || undefined,
            note: sanitizeText(data.note, 255) || undefined,
            date: dateCheck.parsedDate!
        }
    };
}

// -----------------------------------------------------------------------------
// 3. DEBT & CONTACT VALIDATORS
// -----------------------------------------------------------------------------

/**
 * @purpose Raw form input model for debt obligation creation.
 */
export interface DebtFormData {
    contactId: string;
    contactName: string;
    type: 'receivable' | 'payable';
    amount: string | number;
    notes?: string;
}

/**
 * @purpose Sanitized debt data ready for debt record creation.
 */
export interface SanitizedDebtData {
    contactId: string;
    contactName: string;
    type: 'receivable' | 'payable';
    amount: number;
    notes?: string;
}

/**
 * @purpose Validates debt record creation form ensuring contact selection and positive amounts.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @param data Raw debt form inputs.
 */
export function validateDebtForm(data: DebtFormData): ValidationResult<SanitizedDebtData> {
    const errors: Record<string, string> = {};

    if (!data.contactId || !data.contactId.trim()) {
        errors.contactId = 'Please select a contact.';
    }

    const amountCheck = validatePositiveAmount(data.amount, 'Debt amount');
    if (!amountCheck.isValid) {
        errors.amount = amountCheck.error!;
    }

    const isValid = Object.keys(errors).length === 0;

    if (!isValid) {
        return { isValid: false, errors };
    }

    return {
        isValid: true,
        errors: {},
        sanitizedData: {
            contactId: data.contactId.trim(),
            contactName: sanitizeText(data.contactName, 100),
            type: data.type,
            amount: amountCheck.parsedAmount!,
            notes: sanitizeText(data.notes, 255) || undefined
        }
    };
}

/**
 * @purpose Raw form input model for contact creation and updates.
 */
export interface ContactFormData {
    name: string;
    email?: string;
    phone?: string;
    category?: string;
    notes?: string;
}

/**
 * @purpose Sanitized contact data ready for contact record persistence.
 */
export interface SanitizedContactData {
    name: string;
    email?: string;
    phone?: string;
    category?: string;
    notes?: string;
}

/**
 * @purpose Validates contact creation and editing form ensuring minimum name length and email formatting.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @param data Raw contact form inputs.
 */
export function validateContactForm(data: ContactFormData): ValidationResult<SanitizedContactData> {
    const errors: Record<string, string> = {};

    const nameCheck = validateRequiredText(data.name, 'Contact name', 2, 100);
    if (!nameCheck.isValid) {
        errors.name = nameCheck.error!;
    }

    const emailCheck = validateOptionalEmail(data.email);
    if (!emailCheck.isValid) {
        errors.email = emailCheck.error!;
    }

    const isValid = Object.keys(errors).length === 0;

    if (!isValid) {
        return { isValid: false, errors };
    }

    return {
        isValid: true,
        errors: {},
        sanitizedData: {
            name: nameCheck.sanitizedText!,
            email: emailCheck.sanitizedEmail,
            phone: sanitizeText(data.phone, 30) || undefined,
            category: sanitizeText(data.category, 50) || 'Person',
            notes: sanitizeText(data.notes, 255) || undefined
        }
    };
}

/**
 * @purpose Raw form inputs for optional opening balance debt during contact creation.
 */
export interface OpeningDebtFormData {
    enabled: boolean;
    type: 'receivable' | 'payable';
    amount: string | number;
    accountId?: string;
    notes?: string;
    dueDate?: string;
}

/**
 * @purpose Sanitized opening debt parameters ready for contact onboarding transaction.
 */
export interface SanitizedOpeningDebtData {
    type: 'receivable' | 'payable';
    amount: number;
    accountId?: string;
    notes?: string;
    dueDate?: Date | null;
}

/**
 * @purpose Validates optional opening debt form inputs during contact creation workflow.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @param data Raw opening debt form inputs.
 */
export function validateOpeningDebtForm(data: OpeningDebtFormData): ValidationResult<SanitizedOpeningDebtData | null> {
    if (!data.enabled) {
        return { isValid: true, errors: {}, sanitizedData: null };
    }

    const errors: Record<string, string> = {};
    const amountCheck = validatePositiveAmount(data.amount, 'Opening debt amount');
    if (!amountCheck.isValid) {
        errors.amount = amountCheck.error!;
    }

    let parsedDueDate: Date | null = null;
    if (data.dueDate && data.dueDate.trim()) {
        const dateCheck = validateDateString(data.dueDate, 'Due date');
        if (!dateCheck.isValid) {
            errors.dueDate = dateCheck.error!;
        } else {
            parsedDueDate = dateCheck.parsedDate!;
        }
    }

    if (Object.keys(errors).length > 0) {
        return { isValid: false, errors };
    }

    return {
        isValid: true,
        errors: {},
        sanitizedData: {
            type: data.type,
            amount: amountCheck.parsedAmount!,
            accountId: data.accountId?.trim() || undefined,
            notes: sanitizeText(data.notes, 255) || 'Opening Balance',
            dueDate: parsedDueDate
        }
    };
}

/**
 * @purpose Raw form inputs for modifying existing debt records.
 */
export interface EditDebtFormData {
    notes?: string;
    dueDate?: string | null;
    contactId: string;
    amount?: string | number;
    accountId?: string;
    isPrincipalLocked: boolean;
}

/**
 * @purpose Sanitized debt modification data ready for partial update operations.
 */
export interface SanitizedEditDebtData {
    notes?: string;
    dueDate?: Date | null;
    contactId: string;
    amount?: number;
    accountId?: string;
}

/**
 * @purpose Validates debt modification form respecting principal lock and due date formatting.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @param data Raw edit debt form inputs.
 */
export function validateEditDebtForm(data: EditDebtFormData): ValidationResult<SanitizedEditDebtData> {
    const errors: Record<string, string> = {};

    if (!data.contactId || !data.contactId.trim()) {
        errors.contactId = 'Contact is required.';
    }

    let parsedAmount: number | undefined;
    if (!data.isPrincipalLocked) {
        if (data.amount !== undefined && data.amount !== '') {
            const amountCheck = validatePositiveAmount(data.amount, 'Debt amount');
            if (!amountCheck.isValid) {
                errors.amount = amountCheck.error!;
            } else {
                parsedAmount = amountCheck.parsedAmount;
            }
        }
    }

    let parsedDueDate: Date | null = null;
    if (data.dueDate && data.dueDate.trim()) {
        const dateCheck = validateDateString(data.dueDate, 'Due date');
        if (!dateCheck.isValid) {
            errors.dueDate = dateCheck.error!;
        } else {
            parsedDueDate = dateCheck.parsedDate!;
        }
    }

    if (Object.keys(errors).length > 0) {
        return { isValid: false, errors };
    }

    return {
        isValid: true,
        errors: {},
        sanitizedData: {
            notes: sanitizeText(data.notes, 255) || undefined,
            dueDate: parsedDueDate,
            contactId: data.contactId.trim(),
            amount: parsedAmount,
            accountId: data.accountId?.trim() || undefined
        }
    };
}

// -----------------------------------------------------------------------------
// 4. 5-MODE TRANSACTION DRAFT & TYPED SPLIT VALIDATION ENGINE (AGE-23 / #15, #28, #29)
// -----------------------------------------------------------------------------

/**
 * @purpose Structural account reference compatible with Firestore Account, AccountEntity, and test fixtures.
 */
export interface AccountRefLike {
    id?: string;
    userId?: string;
    name: string;
    type: AccountType;
    balance?: number;
    parentAccountId?: string | null;
    isDefault?: boolean;
    isGroupHeader?: boolean;
    children?: unknown[];
}

/**
 * @purpose Structural category reference compatible with Firestore Category, CategoryEntity, and test fixtures.
 */
export interface CategoryRefLike {
    id?: string;
    userId?: string;
    name: string;
    type: 'expense' | 'income';
    color?: string;
    parentCategoryId?: string | null;
}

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
 * @purpose Input item contract for pre-save receipt category validation and dominant category resolution.
 */
export interface ReceiptSaveItemInput {
    name: string;
    price: number;
    proratedTotal: number;
    category?: string;
    categoryId?: string;
}

/**
 * @purpose Normalized personal receipt item with resolved category name and paired Firestore categoryId.
 */
export interface ResolvedReceiptItem {
    name: string;
    price: number;
    proratedTotal: number;
    category: string;
    categoryId?: string;
    isReceivable: false;
}

/**
 * @purpose Validation and aggregation output returned by resolveReceiptSaveCategories before Firestore persistence.
 */
export interface ReceiptSaveCategoryResolution {
    isValid: boolean;
    error?: string;
    itemsWithCategoryIds: ResolvedReceiptItem[];
    dominantCategoryName: string;
    dominantCategoryId?: string;
}

/**
 * @purpose Input line-item contract extracted from Copilot receipt OCR for strict auto-staging checks.
 */
export interface CopilotReceiptItemInput {
    name: string;
    totalPrice: number;
    suggestedCategory?: string;
}

/**
 * @purpose Normalized Copilot receipt staging decision ensuring every item resolves to a configured user category.
 */
export interface CopilotReceiptStagingResolution {
    canAutoStage: boolean;
    dominantCategoryName?: string;
    dominantCategoryId?: string;
    itemizedBreakdown: Array<{
        name: string;
        price: number;
        category: string;
        categoryId?: string;
    }>;
    unmatchedItemNames: string[];
}

/**
 * @purpose Generates a locally unique client identifier for draft rows and split lines.
 */
function generateDraftId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return Math.random().toString(36).slice(2);
}

/**
 * @purpose Rounds a numeric monetary amount to two decimal places.
 */
function roundCurrency(value: number): number {
    return Math.round(value * 100) / 100;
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
        !row.debtRecordId &&
        !(row.feeAmount || '').trim() &&
        (!row.splits || row.splits.length === 0)
    );
}

/**
 * @purpose Checks whether an account is a transactable leaf account (not a group header and has no child accounts).
 *
 * @primitive AccountHierarchy (Domain: EXP)
 * @invariant Returns false if account is missing, has isGroupHeader === true, has children array > 0,
 *            or is referenced as parentAccountId by any account in allAccounts.
 * @sideEffects Pure evaluation; zero mutations.
 */
export function isTransactableLeafAccount(
    account: AccountRefLike | undefined | null,
    allAccounts?: AccountRefLike[]
): boolean {
    if (!account) {
        return false;
    }
    if (account.isGroupHeader === true) {
        return false;
    }
    if (Array.isArray(account.children) && account.children.length > 0) {
        return false;
    }
    if (allAccounts && account.id) {
        const hasChild = allAccounts.some((candidate) => candidate.parentAccountId === account.id);
        if (hasChild) {
            return false;
        }
    }
    return true;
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

    const clonedSplits: CategorySplit[] | undefined = tx.categorySplits
        ? tx.categorySplits.map((split) => ({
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

    const clonedItems = tx.itemizedBreakdown
        ? tx.itemizedBreakdown.map((item) => ({
            name: item.name,
            price: item.price,
            proratedTotal: item.proratedTotal,
            category: item.category,
            categoryId: item.categoryId,
            assignedContactId: item.assignedContactId,
            assignedContactName: item.assignedContactName,
            isReceivable: item.isReceivable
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
        itemizedBreakdown: clonedItems,
        categorySplits: clonedSplits,
        contactId: isRepayment ? undefined : tx.contactId,
        contactName: isRepayment ? undefined : tx.contactName,
        debtType: isRepayment ? undefined : tx.debtType,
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
 * @purpose Resolves an account entity from a list by ID first, then case-insensitive exact name.
 */
function findMatchingAccount(
    accounts: AccountRefLike[],
    accountId?: string,
    accountName?: string
): AccountRefLike | undefined {
    if (accountId) {
        const byId = accounts.find((a) => a.id === accountId);
        if (byId) return byId;
    }
    if (accountName?.trim()) {
        const norm = accountName.trim().toLowerCase();
        return accounts.find((a) => a.name.trim().toLowerCase() === norm);
    }
    return undefined;
}

/**
 * @purpose Resolves a category entity from a list by ID first, then unambiguous type-matched leaf name or fullPath.
 *
 * @primitive ValidationResult (Domain: EXP)
 * @sideEffects Pure lookup; zero mutations.
 */
export function findMatchingCategory(
    categories: CategoryRefLike[],
    categoryId?: string,
    categoryName?: string,
    preferredType?: 'expense' | 'income'
): CategoryRefLike | undefined {
    return resolveCategoryHierarchyPath({
        categoryId,
        categoryName,
        preferredType,
        categories
    }).matchedCategory;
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

    const resolvedAcc = findMatchingAccount(accounts, sourceTx.accountId, sourceTx.account);
    const resolvedAccId = resolvedAcc?.id || sourceTx.accountId || (!sourceTx.account ? (defaultLeaf?.id || '') : '');
    const resolvedAccName = resolvedAcc?.name || sourceTx.account || (!sourceTx.accountId ? (defaultLeaf?.name || '') : '');

    const resolvedToAcc = findMatchingAccount(accounts, sourceTx.toAccountId, sourceTx.toAccount);
    const resolvedToAccId = resolvedToAcc?.id || sourceTx.toAccountId || '';
    const resolvedToAccName = resolvedToAcc?.name || sourceTx.toAccount || '';

    const preferredCatType: 'expense' | 'income' | undefined = sourceTx.type === 'income' ? 'income' : 'expense';
    const resolvedCat = (sourceTx.categoryId || sourceTx.category)
        ? findMatchingCategory(categories, sourceTx.categoryId, sourceTx.category, preferredCatType)
        : undefined;
    const resolvedCatId = resolvedCat?.id || sourceTx.categoryId || '';
    const resolvedCatName = resolvedCat?.name || sourceTx.category || '';

    const initialSplits: SplitRowState[] = (sourceTx.categorySplits || []).map((s) => {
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
 * @purpose Builds the initial 2-line split array when expanding Split Transaction on a row with no existing splits.
 * @primitive SplitDraftInitialization (Domain: EXP)
 * @invariant 1. Expense and income Split Line 1 carry over trimmed parent category + paired categoryId when present, else '' / '' (never hardcoded 'Food & Dining' or 'Salary / Income').
 * @invariant 2. Split Line 2 always starts blank for expense/income, and system labels ('Transfer', 'Account Receivable') apply exclusively to transfer/debt modes.
 * @sideEffects Pure computation; optional createId adapter injected for deterministic tests.
 */
export function createInitialSplitsForRow(
    row: Pick<
        TransactionRow,
        'type' | 'amount' | 'category' | 'categoryId' | 'toAccountId' | 'toAccount' | 'debtType' | 'contactId' | 'contactName'
    >,
    createId: () => string = generateDraftId
): SplitRowState[] {
    const totalAmt = resolveNumericDraft(row.amount, { decimals: 2, allowNegative: false }) ?? NaN;
    const split1Amt = !isNaN(totalAmt) && totalAmt > 0 ? roundCurrency(totalAmt).toString() : '';

    if (row.type === 'transfer') {
        return [
            {
                id: createId(),
                category: 'Transfer',
                amount: split1Amt,
                transactionDetails: '',
                notes: '',
                isReceivable: false,
                toAccountId: row.toAccountId || '',
                toAccount: row.toAccount || ''
            },
            {
                id: createId(),
                category: 'Transfer',
                amount: '',
                transactionDetails: '',
                notes: '',
                isReceivable: false,
                toAccountId: '',
                toAccount: ''
            }
        ];
    }

    if (row.type === 'debt') {
        const effectiveDebtType = row.debtType || 'receivable';
        return [
            {
                id: createId(),
                category: 'Account Receivable',
                amount: split1Amt,
                transactionDetails: '',
                notes: '',
                isReceivable: true,
                debtType: effectiveDebtType,
                contactId: row.contactId || '',
                contactName: row.contactName || ''
            },
            {
                id: createId(),
                category: 'Account Receivable',
                amount: '',
                transactionDetails: '',
                notes: '',
                isReceivable: true,
                debtType: effectiveDebtType,
                contactId: '',
                contactName: ''
            }
        ];
    }

    const parentCat = row.category.trim();
    const parentCatId = parentCat ? (row.categoryId || '').trim() : '';

    if (row.type === 'income') {
        return [
            {
                id: createId(),
                category: parentCat,
                categoryId: parentCatId,
                amount: split1Amt,
                transactionDetails: '',
                notes: '',
                isReceivable: false
            },
            {
                id: createId(),
                category: '',
                categoryId: '',
                amount: '',
                transactionDetails: '',
                notes: '',
                isReceivable: false
            }
        ];
    }

    return [
        {
            id: createId(),
            category: parentCat,
            categoryId: parentCatId,
            amount: split1Amt,
            transactionDetails: '',
            notes: '',
            isReceivable: false,
            contactId: '',
            contactName: ''
        },
        {
            id: createId(),
            category: '',
            categoryId: '',
            amount: '',
            transactionDetails: '',
            notes: '',
            isReceivable: false,
            contactId: '',
            contactName: ''
        }
    ];
}

/**
 * @purpose Produces the deterministic split-row state patch when toggling "Paid for someone" (receivable) on an expense split line.
 * @invariant Checking sets category='Account Receivable' and clears categoryId; unchecking clears category, categoryId, contactId, and contactName to '' (never falls back to 'Food & Dining').
 * @sideEffects Pure computation; zero mutations.
 */
export function buildSplitReceivableToggleUpdates(isReceivable: boolean): Partial<SplitRowState> {
    if (isReceivable) {
        return {
            isReceivable: true,
            category: 'Account Receivable',
            categoryId: ''
        };
    }
    return {
        isReceivable: false,
        category: '',
        categoryId: '',
        contactId: '',
        contactName: ''
    };
}

/**
 * @purpose Validates and resolves per-item and dominant receipt categories before saving an OCR receipt transaction.
 * @primitive ReceiptCategorySaveGuard (Domain: EXP)
 * @invariant 1. Every selected personal receipt item must resolve a non-empty category (item.category || selectedCategoryName); otherwise isValid=false with a user-facing error.
 * @invariant 2. Never defaults empty categories to 'Food & Dining'. All-receivable saves with zero personal items resolve dominantCategoryName = selectedCategoryName.trim() || 'Account Receivable'.
 * @sideEffects Pure validation and aggregation; zero mutations.
 */
export function resolveReceiptSaveCategories(params: {
    proratedSelectedItems: ReceiptSaveItemInput[];
    selectedCategoryName: string;
    categories: CategoryRefLike[];
    hasReceivableItems?: boolean;
}): ReceiptSaveCategoryResolution {
    const fallbackCat = params.selectedCategoryName.trim();
    const matchedFallback = fallbackCat
        ? findMatchingCategory(params.categories, undefined, fallbackCat, 'expense')
        : undefined;

    if (params.proratedSelectedItems.length === 0) {
        if (params.hasReceivableItems) {
            return {
                isValid: true,
                itemsWithCategoryIds: [],
                dominantCategoryName: fallbackCat ? (matchedFallback?.name || fallbackCat) : 'Account Receivable',
                dominantCategoryId: fallbackCat ? matchedFallback?.id : undefined
            };
        }
        if (!fallbackCat) {
            return {
                isValid: false,
                error: 'Please select a category before saving this receipt.',
                itemsWithCategoryIds: [],
                dominantCategoryName: ''
            };
        }
        return {
            isValid: true,
            itemsWithCategoryIds: [],
            dominantCategoryName: matchedFallback?.name || fallbackCat,
            dominantCategoryId: matchedFallback?.id
        };
    }

    let missingCount = 0;
    const itemsWithCategoryIds: ResolvedReceiptItem[] = [];

    for (const item of params.proratedSelectedItems) {
        const rawCat = (item.category || '').trim() || fallbackCat;
        const leafName = rawCat.includes('>') ? rawCat.split('>').pop()!.trim() : rawCat;
        if (!leafName) {
            missingCount += 1;
            continue;
        }

        const matchedCat =
            findMatchingCategory(params.categories, item.categoryId, rawCat, 'expense') ||
            (leafName !== rawCat ? findMatchingCategory(params.categories, undefined, leafName, 'expense') : undefined);

        itemsWithCategoryIds.push({
            ...item,
            category: matchedCat?.name || leafName,
            categoryId: matchedCat?.id,
            isReceivable: false
        });
    }

    if (missingCount > 0) {
        return {
            isValid: false,
            error: `Please select a category or assign a category to all selected items before saving (${missingCount} item${missingCount > 1 ? 's' : ''} uncategorized).`,
            itemsWithCategoryIds: [],
            dominantCategoryName: ''
        };
    }

    const dominant = pickDominantWeightedCategory(
        itemsWithCategoryIds.map((item) => ({
            category: item.category,
            categoryId: item.categoryId,
            weight: item.proratedTotal || item.price || 0
        })),
        params.categories,
        fallbackCat
    );

    return {
        isValid: true,
        itemsWithCategoryIds,
        dominantCategoryName: dominant.categoryName,
        dominantCategoryId: dominant.categoryId
    };
}

/**
 * @purpose Aggregates weighted item amounts to select the highest-value category and its paired Firestore ID.
 */
function pickDominantWeightedCategory(
    weightedItems: Array<{ category: string; categoryId?: string; weight: number }>,
    categories: CategoryRefLike[],
    fallbackName: string = ''
): { categoryName: string; categoryId?: string } {
    const catWeights: Record<string, { total: number; categoryId?: string }> = {};
    for (const item of weightedItems) {
        if (!item.category) continue;
        if (!catWeights[item.category]) {
            catWeights[item.category] = { total: 0, categoryId: item.categoryId };
        }
        catWeights[item.category].total += item.weight;
        if (!catWeights[item.category].categoryId && item.categoryId) {
            catWeights[item.category].categoryId = item.categoryId;
        }
    }

    const sortedDominant = Object.entries(catWeights).sort((a, b) => b[1].total - a[1].total);
    const categoryName = sortedDominant[0]?.[0] || fallbackName;
    const categoryId =
        sortedDominant[0]?.[1]?.categoryId ||
        (categoryName ? findMatchingCategory(categories, undefined, categoryName, 'expense')?.id : undefined);
    return { categoryName, categoryId };
}

/**
 * @purpose Resolves Copilot receipt line items strictly against the user's configured categories before auto-staging.
 * @primitive CopilotReceiptStagingGuard (Domain: EXP)
 * @invariant 1. Never auto-stages when items is empty, categories is empty, or any line item's suggestedCategory fails to match a configured category.
 * @invariant 2. When all items match, resolves dominantCategoryName by highest financial weight (totalPrice) rather than defaulting to items[0].
 * @sideEffects Pure validation and aggregation; zero mutations.
 */
export function resolveCopilotReceiptStaging(params: {
    items: CopilotReceiptItemInput[];
    categories: CategoryRefLike[];
}): CopilotReceiptStagingResolution {
    if (params.items.length === 0 || params.categories.length === 0) {
        return {
            canAutoStage: false,
            itemizedBreakdown: [],
            unmatchedItemNames: params.items.map((item) => item.name)
        };
    }

    const unmatchedItemNames: string[] = [];
    const itemizedBreakdown: CopilotReceiptStagingResolution['itemizedBreakdown'] = [];

    for (const item of params.items) {
        const rawSuggested = (item.suggestedCategory || '').trim();
        const leafName = rawSuggested.includes('>') ? rawSuggested.split('>').pop()!.trim() : rawSuggested;
        const matchedCat = rawSuggested
            ? (
                findMatchingCategory(params.categories, undefined, rawSuggested, 'expense') ||
                (leafName !== rawSuggested
                    ? findMatchingCategory(params.categories, undefined, leafName, 'expense')
                    : undefined)
            )
            : undefined;

        if (!matchedCat) {
            unmatchedItemNames.push(item.name);
            continue;
        }

        itemizedBreakdown.push({
            name: item.name,
            price: item.totalPrice,
            category: matchedCat.name,
            ...(matchedCat.id ? { categoryId: matchedCat.id } : {})
        });
    }

    if (unmatchedItemNames.length > 0 || itemizedBreakdown.length === 0) {
        return {
            canAutoStage: false,
            itemizedBreakdown: [],
            unmatchedItemNames
        };
    }

    const dominant = pickDominantWeightedCategory(
        itemizedBreakdown.map((item) => ({
            category: item.category,
            categoryId: item.categoryId,
            weight: item.price || 0
        })),
        params.categories
    );

    return {
        canAutoStage: true,
        dominantCategoryName: dominant.categoryName,
        dominantCategoryId: dominant.categoryId,
        itemizedBreakdown,
        unmatchedItemNames: []
    };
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
    let newContactId = row.contactId;
    let newContactName = row.contactName;
    let newDebtRecordId = row.debtRecordId;
    let newIsSplitExpanded = row.isSplitExpanded;
    let newSplits = row.splits;
    let newFeeAmount = row.feeAmount || '';
    let newFeeCategory = row.feeCategory || DEFAULT_TRANSFER_FEE_CATEGORY;
    let newFeeCategoryId = row.feeCategoryId || '';
    let newIsFeeExpanded = Boolean(row.isFeeExpanded);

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

    const selectedAcc = findMatchingAccount(context.accounts, row.accountId, row.account);
    if (!row.account.trim() && !row.accountId.trim()) {
        errors.account = 'Account is required.';
    } else if (context.accounts.length > 0 && !selectedAcc) {
        errors.account = 'Please select a valid leaf account.';
    } else if (selectedAcc && !isTransactableLeafAccount(selectedAcc, context.accounts)) {
        errors.account = 'Parent group headers cannot be selected. Please choose a leaf account.';
    }

    const cleanAccountName = selectedAcc?.name || sanitizeText(row.account);
    const cleanAccountId = selectedAcc?.id || (row.accountId.trim() || undefined);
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

    const hadOriginalSplits = Boolean(
        context.isEditMode &&
        context.originalTransaction?.categorySplits &&
        context.originalTransaction.categorySplits.length > 0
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
                debtRecordId: context.isEditMode ? (row.debtRecordId || context.originalTransaction?.debtRecordId) : undefined,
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
            accountId: cleanAccountId,
            merchant: cleanMerchant,
            transactionDetails: cleanTransactionDetails,
            note: cleanNote,
            date: dateCheck.parsedDate!,
            ...(hasSplits || hadOriginalSplits ? { categorySplits: convertedSplits } : {})
        }
    };
}
