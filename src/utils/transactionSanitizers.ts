/**
 * @purpose Leaf Boundary Sanitizers, Primitive Validators, Form-Level Validators, and Account/Category Reference Guards.
 *          Provides strict boundary-level input cleaning, currency rounding, leaf-account enforcement,
 *          and reference resolution before draft hydration, ledger planning, or Firestore persistence.
 *
 * @primitive ValidationResult (Domain: EXP)
 *
 * @invariant 1. Financial amounts must be finite, strictly positive, and rounded to two decimal places.
 * @invariant 2. Never trusts raw user input; strips leading/trailing whitespace and enforces maximum length ceilings.
 * @invariant 3. Leaf-account validation forbids parent group headers and any account referenced as parentAccountId.
 *
 * @sideEffects Pure validation and lookup functions; zero mutations to database or global state.
 *
 * @whyNot Monolithic validators.ts: Separating L1 leaf sanitizers, form validators, and account/category ref
 *         types from L4/L5 draft row state breaks circular dependencies with investmentLedger.ts and transferFeeLedger.ts.
 */

import type { AccountType } from '../types/accounting';
import { evaluateMathExpression } from './mathExpression.ts';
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
// 4. SHARED REFERENCE MODELS & LEAF GUARDS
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
 * @purpose Generates a locally unique client identifier for draft rows and split lines.
 */
export function generateDraftId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return Math.random().toString(36).slice(2);
}

/**
 * @purpose Rounds a numeric monetary amount to two decimal places.
 */
export function roundCurrency(value: number): number {
    return Math.round(value * 100) / 100;
}

/**
 * @purpose Checks whether an account is a transactable leaf account (not a group header and has no child accounts).
 *
 * @primitive AccountHierarchy (Domain: EXP)
 * @invariant Returns false if account is missing, has isGroupHeader === true,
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
    if (allAccounts && account.id) {
        const hasChild = allAccounts.some((candidate) => candidate.parentAccountId === account.id);
        if (hasChild) {
            return false;
        }
    }
    return true;
}

/**
 * @purpose Resolves an account entity from a list by ID first, then case-insensitive exact name.
 */
export function findMatchingAccount(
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
