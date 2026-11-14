/**
 * @purpose Internationalization and Value Formatting Utilities.
 *          Provides high-performance cached currency, numeric, percentage, and localized date
 *          formatters with defensive null and NaN safeguards.
 *
 * @primitive FormatterUtilities (Domain: EXP)
 *
 * @invariant 1. Never throws on null, undefined, or NaN inputs; defaults safely to zero representations.
 * @invariant 2. formatLocalDateToInput uses local timezone parts to prevent UTC midnight rollover date shifts.
 *
 * @sideEffects Maintains in-memory Intl.NumberFormat instance caches for sub-millisecond repeated calls.
 */

const currencyFormatterCache = new Map<string, Intl.NumberFormat>();
const numberFormatterCache = new Map<string, Intl.NumberFormat>();

/**
 * @purpose Formatting options for currency representation including locale, currency code, and fraction digits.
 */
export interface FormatCurrencyOptions {
    currency?: string;
    locale?: string;
    minimumFractionDigits?: number;
    maximumFractionDigits?: number;
}

/**
 * @purpose Formats a numeric value into a localized currency string (default: PHP / ₱) using cached Intl formatters.
 * 
 * @example
 * formatCurrency(1250) // "₱1,250.00"
 * formatCurrency(null) // "₱0.00"
 * formatCurrency(1250, { minimumFractionDigits: 0 }) // "₱1,250"
 */
export function formatCurrency(
    value: number | string | null | undefined,
    options: FormatCurrencyOptions = {}
): string {
    const num = typeof value === 'number' ? value : Number(value);
    const safeAmount = isNaN(num) || num === null || num === undefined ? 0 : num;

    const currency = options.currency ?? 'PHP';
    const locale = options.locale ?? 'en-PH';
    const minDigits = options.minimumFractionDigits ?? 2;
    const maxDigits = options.maximumFractionDigits ?? 2;

    const cacheKey = `${locale}|${currency}|${minDigits}|${maxDigits}`;
    let formatter = currencyFormatterCache.get(cacheKey);

    if (!formatter) {
        formatter = new Intl.NumberFormat(locale, {
            style: 'currency',
            currency,
            minimumFractionDigits: minDigits,
            maximumFractionDigits: maxDigits,
        });
        currencyFormatterCache.set(cacheKey, formatter);
    }

    return formatter.format(safeAmount);
}

/**
 * @purpose Formats a numeric value with thousand separators and configurable fraction digits.
 * 
 * @example
 * formatNumber(1250000) // "1,250,000"
 * formatNumber(1250.456, 2) // "1,250.46"
 */
export function formatNumber(
    value: number | string | null | undefined,
    fractionDigits: number = 0,
    locale: string = 'en-PH'
): string {
    const num = typeof value === 'number' ? value : Number(value);
    const safeNum = isNaN(num) || num === null || num === undefined ? 0 : num;

    const cacheKey = `${locale}|${fractionDigits}`;
    let formatter = numberFormatterCache.get(cacheKey);

    if (!formatter) {
        formatter = new Intl.NumberFormat(locale, {
            minimumFractionDigits: fractionDigits,
            maximumFractionDigits: fractionDigits,
        });
        numberFormatterCache.set(cacheKey, formatter);
    }

    return formatter.format(safeNum);
}

/**
 * @purpose Formats large currency amounts into compact notation (e.g. ₱1.5M, ₱25k) for charts and summary ribbons.
 */
export function formatCompactCurrency(
    value: number | null | undefined,
    symbol: string = '₱'
): string {
    const num = typeof value === 'number' ? value : Number(value);
    const safeNum = isNaN(num) || num === null || num === undefined ? 0 : num;
    const abs = Math.abs(safeNum);
    const sign = safeNum < 0 ? '-' : '';

    if (abs >= 1_000_000) {
        return `${sign}${symbol}${(abs / 1_000_000).toFixed(1)}M`;
    }
    if (abs >= 1_000) {
        return `${sign}${symbol}${(abs / 1_000).toFixed(0)}k`;
    }
    return `${sign}${symbol}${abs.toFixed(0)}`;
}

/**
 * @purpose Formats numeric percentage values with configurable decimals and optional explicit +/- polarity prefix.
 * 
 * @example
 * formatPercentage(12.345, 1) // "12.3%"
 * formatPercentage(12.345, 2, true) // "+12.35%"
 * formatPercentage(-5.2, 1, true) // "-5.2%"
 */
export function formatPercentage(
    value: number | null | undefined,
    decimals: number = 1,
    includeSign: boolean = false
): string {
    const num = typeof value === 'number' ? value : Number(value);
    const safeNum = isNaN(num) || num === null || num === undefined ? 0 : num;

    const formatted = safeNum.toFixed(decimals);
    if (includeSign && safeNum > 0) {
        return `+${formatted}%`;
    }
    return `${formatted}%`;
}

/**
 * @purpose Formats a Date object or date string into an HTML date input value (YYYY-MM-DD) using LOCAL timezone parts.
 * 
 * Prevents the classic UTC boundary bug where early morning local timestamps (e.g. 7:00 AM UTC+8)
 * shift backward to yesterday when using `.toISOString().split('T')[0]`.
 * 
 * @example
 * formatLocalDateToInput(new Date()) // "2026-09-19" (in Manila local time)
 */
export function formatLocalDateToInput(date?: Date | string | null): string {
    const d = date instanceof Date 
        ? date 
        : (date ? new Date(date) : new Date());

    if (isNaN(d.getTime())) {
        const now = new Date();
        const year = now.getFullYear();
        const month = String(now.getMonth() + 1).padStart(2, '0');
        const day = String(now.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');

    return `${year}-${month}-${day}`;
}
