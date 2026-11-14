/**
 * @purpose Timeframe resolution and timezone math engine converting preset ranges and custom dates into deterministic UTC boundaries.
 *
 * @primitive Timeframe Resolution Engine
 *
 * @invariant Start date must precede or equal end date; all boundaries must map to exact local midnight and end-of-day instants.
 *
 * @sideEffects Pure in-memory date calculations; zero filesystem or database side effects.
 */

import { Timestamp } from 'firebase-admin/firestore';

/**
 * @purpose Supported timeframe preset identifiers for financial analytics querying.
 */
export type TimeframePreset =
    | 'today'
    | 'yesterday'
    | 'this_week'
    | 'last_week'
    | 'this_month'
    | 'last_month'
    | 'past_30_days'
    | 'this_year'
    | 'custom';

/**
 * @purpose Resolved date range with UTC Date objects, Firestore Timestamps, and ISO formatted strings.
 */
export interface ResolvedTimeframe {
    timeframe: string;
    startDate: Date;
    endDate: Date;
    startTimestamp: Timestamp;
    endTimestamp: Timestamp;
    formattedStart: string; // YYYY-MM-DD
    formattedEnd: string;   // YYYY-MM-DD
    label: string;
    timezone: string;
}

/**
 * @purpose Configuration options for timeframe resolution including timezone, reference date, and custom bounds.
 */
export interface ResolveTimeframeOptions {
    timeZone?: string;
    startDate?: string; // YYYY-MM-DD for 'custom'
    endDate?: string;   // YYYY-MM-DD for 'custom'
    referenceDate?: Date; // Defaults to current instant
}

/**
 * @purpose Creates an exact UTC Javascript Date representing a specific local calendar instant in a target IANA timezone.
 */
export function createTzDate(
    year: number,
    month: number, // 1-12
    day: number,
    hour: number,
    minute: number,
    second: number,
    ms: number,
    timeZone: string
): Date {
    const desiredLocal = Date.UTC(year, month - 1, day, hour, minute, second, ms);
    let utc = desiredLocal;

    for (let i = 0; i < 3; i++) {
        const d = new Date(utc);
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: 'numeric',
            minute: 'numeric',
            second: 'numeric',
            fractionalSecondDigits: 3,
            hour12: false
        }).formatToParts(d);

        const m: Record<string, number> = {};
        for (const p of parts) {
            if (p.type !== 'literal') m[p.type] = parseInt(p.value, 10);
        }
        if (m.hour === 24) m.hour = 0;

        const local = Date.UTC(m.year, m.month - 1, m.day, m.hour, m.minute, m.second, m.fractionalSecond || 0);
        const diff = local - desiredLocal;
        utc -= diff;
    }

    return new Date(utc);
}

/**
 * @purpose Formats a Date object as YYYY-MM-DD according to the specified timezone.
 */
export function formatDateIso(date: Date, timeZone: string): string {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(date);
}

/**
 * Deconstructs a Date into its local calendar parts in the given timezone.
 */
function getTzParts(date: Date, timeZone: string) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
        fractionalSecondDigits: 3,
        weekday: 'short',
        hour12: false
    }).formatToParts(date);

    const m: Record<string, string> = {};
    for (const p of parts) {
        if (p.type !== 'literal') m[p.type] = p.value;
    }

    const year = parseInt(m.year, 10);
    const month = parseInt(m.month, 10); // 1-12
    const day = parseInt(m.day, 10);
    let hour = parseInt(m.hour, 10);
    if (hour === 24) hour = 0;
    const minute = parseInt(m.minute, 10);
    const second = parseInt(m.second, 10);
    const ms = parseInt(m.fractionalSecond || '0', 10);
    const weekday = m.weekday; // 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'

    return { year, month, day, hour, minute, second, ms, weekday };
}

const MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

/**
 * @purpose Resolves predefined or custom timeframes into deterministic UTC start/end boundaries and Firestore Timestamps.
 */
export function resolveTimeframe(
    timeframe: TimeframePreset | string,
    options: ResolveTimeframeOptions = {}
): ResolvedTimeframe {
    const timeZone = options.timeZone || process.env.APP_TIMEZONE || 'Asia/Manila';
    const refDate = options.referenceDate || new Date();
    const parts = getTzParts(refDate, timeZone);

    const { year, month, day, weekday } = parts;

    let startDate: Date;
    let endDate: Date;
    let label: string;

    switch (timeframe) {
        case 'today': {
            startDate = createTzDate(year, month, day, 0, 0, 0, 0, timeZone);
            endDate = createTzDate(year, month, day, 23, 59, 59, 999, timeZone);
            const formatted = formatDateIso(startDate, timeZone);
            label = `Today (${formatted})`;
            break;
        }

        case 'yesterday': {
            const yesterdayDate = new Date(Date.UTC(year, month - 1, day - 1));
            const yY = yesterdayDate.getUTCFullYear();
            const yM = yesterdayDate.getUTCMonth() + 1;
            const yD = yesterdayDate.getUTCDate();
            startDate = createTzDate(yY, yM, yD, 0, 0, 0, 0, timeZone);
            endDate = createTzDate(yY, yM, yD, 23, 59, 59, 999, timeZone);
            const formatted = formatDateIso(startDate, timeZone);
            label = `Yesterday (${formatted})`;
            break;
        }

        case 'this_week': {
            // Monday = 0, Tuesday = 1, ..., Sunday = 6
            const weekdayMap: Record<string, number> = {
                Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6
            };
            const offset = weekdayMap[weekday] ?? 0;
            const monday = new Date(Date.UTC(year, month - 1, day - offset));
            const mY = monday.getUTCFullYear();
            const mM = monday.getUTCMonth() + 1;
            const mD = monday.getUTCDate();

            const sunday = new Date(Date.UTC(mY, mM - 1, mD + 6));
            const sY = sunday.getUTCFullYear();
            const sM = sunday.getUTCMonth() + 1;
            const sD = sunday.getUTCDate();

            startDate = createTzDate(mY, mM, mD, 0, 0, 0, 0, timeZone);
            endDate = createTzDate(sY, sM, sD, 23, 59, 59, 999, timeZone);
            label = `This Week (${formatDateIso(startDate, timeZone)} to ${formatDateIso(endDate, timeZone)})`;
            break;
        }

        case 'last_week': {
            const weekdayMap: Record<string, number> = {
                Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6
            };
            const offset = weekdayMap[weekday] ?? 0;
            // Previous Monday is current Monday - 7 days
            const prevMonday = new Date(Date.UTC(year, month - 1, day - offset - 7));
            const lmY = prevMonday.getUTCFullYear();
            const lmM = prevMonday.getUTCMonth() + 1;
            const lmD = prevMonday.getUTCDate();

            const prevSunday = new Date(Date.UTC(lmY, lmM - 1, lmD + 6));
            const lsY = prevSunday.getUTCFullYear();
            const lsM = prevSunday.getUTCMonth() + 1;
            const lsD = prevSunday.getUTCDate();

            startDate = createTzDate(lmY, lmM, lmD, 0, 0, 0, 0, timeZone);
            endDate = createTzDate(lsY, lsM, lsD, 23, 59, 59, 999, timeZone);
            label = `Last Week (${formatDateIso(startDate, timeZone)} to ${formatDateIso(endDate, timeZone)})`;
            break;
        }

        case 'this_month': {
            const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
            startDate = createTzDate(year, month, 1, 0, 0, 0, 0, timeZone);
            endDate = createTzDate(year, month, lastDay, 23, 59, 59, 999, timeZone);
            label = `This Month (${MONTH_NAMES[month - 1]} ${year})`;
            break;
        }

        case 'last_month': {
            const prevM = month === 1 ? 12 : month - 1;
            const prevY = month === 1 ? year - 1 : year;
            const lastDayPrev = new Date(Date.UTC(prevY, prevM, 0)).getUTCDate();

            startDate = createTzDate(prevY, prevM, 1, 0, 0, 0, 0, timeZone);
            endDate = createTzDate(prevY, prevM, lastDayPrev, 23, 59, 59, 999, timeZone);
            label = `Last Month (${MONTH_NAMES[prevM - 1]} ${prevY})`;
            break;
        }

        case 'past_30_days': {
            const past30 = new Date(Date.UTC(year, month - 1, day - 29));
            const pY = past30.getUTCFullYear();
            const pM = past30.getUTCMonth() + 1;
            const pD = past30.getUTCDate();

            startDate = createTzDate(pY, pM, pD, 0, 0, 0, 0, timeZone);
            endDate = createTzDate(year, month, day, 23, 59, 59, 999, timeZone);
            label = `Past 30 Days (${formatDateIso(startDate, timeZone)} to ${formatDateIso(endDate, timeZone)})`;
            break;
        }

        case 'this_year': {
            startDate = createTzDate(year, 1, 1, 0, 0, 0, 0, timeZone);
            endDate = createTzDate(year, 12, 31, 23, 59, 59, 999, timeZone);
            label = `This Year (${year})`;
            break;
        }

        case 'custom': {
            if (!options.startDate || !options.endDate) {
                throw new Error("Custom timeframe requires both 'startDate' and 'endDate' in YYYY-MM-DD format.");
            }
            const startParts = options.startDate.split('-').map(p => parseInt(p, 10));
            const endParts = options.endDate.split('-').map(p => parseInt(p, 10));

            if (startParts.length !== 3 || startParts.some(isNaN) || endParts.length !== 3 || endParts.some(isNaN)) {
                throw new Error(`Invalid custom date format. Expected YYYY-MM-DD, received startDate='${options.startDate}', endDate='${options.endDate}'.`);
            }

            startDate = createTzDate(startParts[0], startParts[1], startParts[2], 0, 0, 0, 0, timeZone);
            endDate = createTzDate(endParts[0], endParts[1], endParts[2], 23, 59, 59, 999, timeZone);

            if (startDate.getTime() > endDate.getTime()) {
                throw new Error(`startDate (${options.startDate}) must not be after endDate (${options.endDate}).`);
            }

            label = `Custom Range (${options.startDate} to ${options.endDate})`;
            break;
        }

        default:
            throw new Error(`Unknown timeframe preset: '${timeframe}'. Supported: 'today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'past_30_days', 'this_year', 'custom'.`);
    }

    return {
        timeframe,
        startDate,
        endDate,
        startTimestamp: Timestamp.fromDate(startDate),
        endTimestamp: Timestamp.fromDate(endDate),
        formattedStart: formatDateIso(startDate, timeZone),
        formattedEnd: formatDateIso(endDate, timeZone),
        label,
        timezone: timeZone
    };
}

/**
 * @purpose Computes the immediately preceding contiguous period of equal length for comparative analytics.
 */
export function resolvePriorPeriod(resolved: ResolvedTimeframe): ResolvedTimeframe {
    const durationMs = resolved.endDate.getTime() - resolved.startDate.getTime() + 1;
    const priorEnd = new Date(resolved.startDate.getTime() - 1);
    const priorStart = new Date(priorEnd.getTime() - durationMs + 1);

    const formattedStart = formatDateIso(priorStart, resolved.timezone);
    const formattedEnd = formatDateIso(priorEnd, resolved.timezone);

    return {
        timeframe: 'prior_period',
        startDate: priorStart,
        endDate: priorEnd,
        startTimestamp: Timestamp.fromDate(priorStart),
        endTimestamp: Timestamp.fromDate(priorEnd),
        formattedStart,
        formattedEnd,
        label: `Prior Period (${formattedStart} to ${formattedEnd})`,
        timezone: resolved.timezone
    };
}
