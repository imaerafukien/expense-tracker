/**
 * @purpose Pure, React-free domain module for accounting period resolution, local calendar
 *          boundary calculation, date membership predicates, dynamic fiscal year aggregation,
 *          and legacy period localStorage cleanup.
 *
 * @primitive AccountingPeriod (Domain: EXP)
 *
 * @invariant 1. Current period resolution uses local Date getters (never .toISOString()) so UTC midnight offsets never shift months.
 * @invariant 2. Computed bounds span local 00:00:00.000 through 23:59:59.999 inclusively for any valid month or full year.
 * @invariant 3. Available fiscal years always include at least [currentYear - 2 .. currentYear + 1] sorted ascending.
 *
 * @sideEffects clearLegacyPeriodStorage() removes the legacy 'expense_tracker_accounting_period' key from injected or browser localStorage inside a try/catch guard.
 *
 * @whyNot Embedding temporal logic inside PeriodContext.tsx: Decoupling pure calendar math from React hooks enables fast, dependency-free Node --test verification without jsdom or React rendering overhead.
 */

/**
 * @purpose Legacy localStorage key previously used to persist accounting period across reloads.
 */
export const LEGACY_PERIOD_STORAGE_KEY = 'expense_tracker_accounting_period';

/**
 * @purpose Calendar month metadata used by PeriodContext and PeriodSelector tabs.
 */
export interface AccountingPeriodMonth {
    num: number;
    short: string;
    full: string;
}

/**
 * @purpose Ordered 12-month calendar table (1 = January through 12 = December).
 */
export const ACCOUNTING_PERIOD_MONTHS: AccountingPeriodMonth[] = [
    { num: 1, short: 'Jan', full: 'January' },
    { num: 2, short: 'Feb', full: 'February' },
    { num: 3, short: 'Mar', full: 'March' },
    { num: 4, short: 'Apr', full: 'April' },
    { num: 5, short: 'May', full: 'May' },
    { num: 6, short: 'Jun', full: 'June' },
    { num: 7, short: 'Jul', full: 'July' },
    { num: 8, short: 'Aug', full: 'August' },
    { num: 9, short: 'Sep', full: 'September' },
    { num: 10, short: 'Oct', full: 'October' },
    { num: 11, short: 'Nov', full: 'November' },
    { num: 12, short: 'Dec', full: 'December' },
];

/**
 * @purpose Active accounting period pair representing local fiscal year and optional 1-based month.
 */
export interface AccountingPeriodSelection {
    year: number;
    month: number | null; // 1-12, or null for Full Year
}

/**
 * @purpose Resolved current local calendar year and 1-based month (1-12).
 */
export interface CurrentAccountingPeriod {
    year: number;
    month: number;
}

/**
 * @purpose Computed inclusive local Date boundaries and human-readable label for a period.
 */
export interface AccountingPeriodBounds {
    startDate: Date;
    endDate: Date;
    periodLabel: string;
}

/**
 * @purpose Structural transaction slice needed to extract distinct fiscal years without Firebase coupling.
 */
export interface PeriodTransactionLike {
    date?: Date | string | null;
}

/**
 * @purpose Minimal Web Storage adapter contract enabling dependency injection in Node tests without DOM globals.
 */
export interface PeriodStorageLike {
    removeItem(key: string): void;
}

/**
 * @purpose Parses a Date or date string into a validated Date instance, returning null when missing or invalid.
 */
function parseValidDate(date: Date | string | undefined | null): Date | null {
    if (!date) {
        return null;
    }
    const parsed = date instanceof Date ? date : new Date(date);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * @purpose Safely resolves the storage adapter from an explicit injection or globalThis.localStorage.
 */
function resolvePeriodStorage(storage?: PeriodStorageLike | null): PeriodStorageLike | null {
    if (storage !== undefined) {
        return storage;
    }
    try {
        return typeof globalThis !== 'undefined' && 'localStorage' in globalThis
            ? (globalThis.localStorage ?? null)
            : null;
    } catch {
        return null;
    }
}

/**
 * @purpose Resolves the current local calendar year and 1-based month (1-12) without UTC timezone shift.
 *
 * @invariant Never calls .toISOString(); always returns an integer year and month in 1..12.
 */
export function getCurrentAccountingPeriod(now?: Date): CurrentAccountingPeriod {
    const candidate = now ?? new Date();
    const safeNow = Number.isNaN(candidate.getTime()) ? new Date() : candidate;
    return {
        year: safeNow.getFullYear(),
        month: safeNow.getMonth() + 1,
    };
}

/**
 * @purpose Computes inclusive local start/end Date timestamps (00:00:00.000 to 23:59:59.999) and display periodLabel for a selected year and month (1-12 or null).
 */
export function computePeriodBounds(year: number, month: number | null): AccountingPeriodBounds {
    const safeYear = Number.isFinite(year) ? Math.trunc(year) : getCurrentAccountingPeriod().year;

    if (month === null || !Number.isFinite(month)) {
        return {
            startDate: new Date(safeYear, 0, 1, 0, 0, 0, 0),
            endDate: new Date(safeYear, 11, 31, 23, 59, 59, 999),
            periodLabel: `Full Year ${safeYear}`,
        };
    }

    const safeMonth = Math.min(12, Math.max(1, Math.trunc(month)));
    const monthIdx = safeMonth - 1;
    const monthName = ACCOUNTING_PERIOD_MONTHS[monthIdx]?.full ?? `Month ${safeMonth}`;

    return {
        startDate: new Date(safeYear, monthIdx, 1, 0, 0, 0, 0),
        endDate: new Date(safeYear, monthIdx + 1, 0, 23, 59, 59, 999),
        periodLabel: `${monthName} ${safeYear}`,
    };
}

/**
 * @purpose Evaluates whether a transaction date falls inclusively within [startDate, endDate], safely returning false for missing or invalid dates.
 */
export function isDateInAccountingPeriod(
    date: Date | string | undefined | null,
    startDate: Date,
    endDate: Date
): boolean {
    const parsed = parseValidDate(date);
    if (!parsed) {
        return false;
    }

    const time = parsed.getTime();
    const startTime = startDate.getTime();
    const endTime = endDate.getTime();

    if (Number.isNaN(startTime) || Number.isNaN(endTime)) {
        return false;
    }

    return time >= startTime && time <= endTime;
}

/**
 * @purpose Builds a sorted ascending list of selectable fiscal years combining the baseline 4-year window [currentYear - 2 .. currentYear + 1] with all distinct valid years present in transactions.
 *
 * @invariant Always returns at least 4 ascending years including currentYear, even when transactions is empty.
 */
export function buildAvailableFiscalYears(
    transactions: ReadonlyArray<PeriodTransactionLike>,
    now?: Date
): number[] {
    const { year: currentYear } = getCurrentAccountingPeriod(now);
    const years = new Set<number>([currentYear - 2, currentYear - 1, currentYear, currentYear + 1]);

    for (const tx of transactions) {
        const parsed = parseValidDate(tx?.date);
        if (!parsed) {
            continue;
        }
        years.add(parsed.getFullYear());
    }

    return Array.from(years).sort((a, b) => a - b);
}

/**
 * @purpose Removes any legacy 'expense_tracker_accounting_period' browser localStorage entry inside a try/catch guard so stale persisted months never linger.
 *
 * @sideEffects Calls removeItem(LEGACY_PERIOD_STORAGE_KEY) on injected or global localStorage inside try/catch; never throws.
 */
export function clearLegacyPeriodStorage(storage?: PeriodStorageLike | null): void {
    const targetStorage = resolvePeriodStorage(storage);
    if (!targetStorage) {
        return;
    }
    try {
        targetStorage.removeItem(LEGACY_PERIOD_STORAGE_KEY);
    } catch {
        // Ignore storage security errors in restricted browser contexts
    }
}
