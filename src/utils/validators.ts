/**
 * Centralized Form Validation & Data Sanitization Engine
 *
 * First Principles:
 * 1. Never trust raw user input: Clean, trim, and normalize data at the application boundary.
 * 2. Field-level error mapping: Return specific error messages tied to field keys for clear UI feedback.
 * 3. Financial precision: Guard against NaN, zero, negatives (where prohibited), and floating-point fractional cents.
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
 * Strips whitespace and ensures string length constraints
 */
export function sanitizeText(value: unknown, maxLength: number = 255): string {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, maxLength);
}

/**
 * Validates and normalizes currency amounts:
 * - Must be a valid finite number
 * - Must be strictly greater than 0
 * - Rounded to 2 decimal places (cents)
 * - Has an upper ceiling to prevent overflow
 */
export function validatePositiveAmount(
    value: string | number | undefined | null,
    fieldName: string = 'Amount',
    maxLimit: number = 1_000_000_000
): { isValid: boolean; error?: string; parsedAmount?: number } {
    if (value === undefined || value === null || value === '') {
        return { isValid: false, error: `${fieldName} is required.` };
    }

    const num = typeof value === 'number' ? value : parseFloat(value);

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
 * Validates required text with min and max length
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
 * Validates ISO date format YYYY-MM-DD and ensures it is a real calendar date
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
 * Validates email format if provided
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
    note?: string;
    date: string;
}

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
    note?: string;
    date: Date;
}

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
            note: sanitizeText(data.note, 255) || undefined,
            date: dateCheck.parsedDate!
        }
    };
}

// -----------------------------------------------------------------------------
// 3. DEBT & CONTACT VALIDATORS
// -----------------------------------------------------------------------------

export interface DebtFormData {
    contactId: string;
    contactName: string;
    type: 'receivable' | 'payable';
    amount: string | number;
    notes?: string;
}

export interface SanitizedDebtData {
    contactId: string;
    contactName: string;
    type: 'receivable' | 'payable';
    amount: number;
    notes?: string;
}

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

export interface ContactFormData {
    name: string;
    email?: string;
    phone?: string;
    category?: string;
    notes?: string;
}

export interface SanitizedContactData {
    name: string;
    email?: string;
    phone?: string;
    category?: string;
    notes?: string;
}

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

export interface OpeningDebtFormData {
    enabled: boolean;
    type: 'receivable' | 'payable';
    amount: string | number;
    accountId?: string;
    notes?: string;
    dueDate?: string;
}

export interface SanitizedOpeningDebtData {
    type: 'receivable' | 'payable';
    amount: number;
    accountId?: string;
    notes?: string;
    dueDate?: Date | null;
}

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

export interface EditDebtFormData {
    notes?: string;
    dueDate?: string | null;
    contactId: string;
    amount?: string | number;
    accountId?: string;
    isPrincipalLocked: boolean;
}

export interface SanitizedEditDebtData {
    notes?: string;
    dueDate?: Date | null;
    contactId: string;
    amount?: number;
    accountId?: string;
}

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
