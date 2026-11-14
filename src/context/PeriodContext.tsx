/**
 * @purpose Accounting Period Selection and Temporal Boundary Context.
 *          Provides application-wide fiscal year and calendar month filtering,
 *          boundary timestamp calculation, and persistence across user sessions.
 *
 * @primitive AccountingPeriod (Domain: EXP)
 *
 * @invariant Start and end dates encapsulate the complete selected month or full year boundary.
 *
 * @sideEffects Reads and writes selected period state to browser localStorage under 'expense_tracker_accounting_period'.
 */

import React, { createContext, useContext, useState, useEffect, useMemo } from 'react';

/**
 * @purpose Accounting period context state and selector methods interface.
 */
export interface PeriodContextType {
    selectedYear: number;
    selectedMonth: number | null; // 1-12, or null for Full Year
    periodLabel: string;
    startDate: Date;
    endDate: Date;
    setSelectedYear: (year: number) => void;
    setSelectedMonth: (month: number | null) => void;
    setPeriod: (year: number, month: number | null) => void;
    isInPeriod: (date: Date | string | undefined | null) => boolean;
    availableYears: number[];
    monthNames: { num: number; short: string; full: string }[];
}

const STORAGE_KEY = 'expense_tracker_accounting_period';

const MONTH_NAMES = [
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

const PeriodContext = createContext<PeriodContextType | undefined>(undefined);

/**
 * @purpose React Context Provider supplying active accounting period dates and selection modifiers.
 */
export const PeriodProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    // Default to 2026 (matching stakeholder workbook cycle) and current active month or Jan
    const [selectedYear, setSelectedYearState] = useState<number>(() => {
        try {
            const saved = localStorage.getItem(STORAGE_KEY);
            if (saved) {
                const parsed = JSON.parse(saved);
                if (parsed.year) return parsed.year;
            }
        } catch (e) {
            void e;
        }
        return 2026;
    });

    const [selectedMonth, setSelectedMonthState] = useState<number | null>(() => {
        try {
            const saved = localStorage.getItem(STORAGE_KEY);
            if (saved) {
                const parsed = JSON.parse(saved);
                if (parsed.month !== undefined) return parsed.month;
            }
        } catch (e) {
            void e;
        }
        return 1; // Default to January (matching 01 - Jan 2026 workbook)
    });

    // Save to localStorage whenever period changes
    useEffect(() => {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({ year: selectedYear, month: selectedMonth }));
        } catch (e) {
            console.warn('Could not persist period to localStorage:', e);
        }
    }, [selectedYear, selectedMonth]);

    const setSelectedYear = (year: number) => {
        setSelectedYearState(year);
    };

    const setSelectedMonth = (month: number | null) => {
        setSelectedMonthState(month);
    };

    const setPeriod = (year: number, month: number | null) => {
        setSelectedYearState(year);
        setSelectedMonthState(month);
    };

    // Calculate start and end date of period
    const { startDate, endDate, periodLabel } = useMemo(() => {
        if (selectedMonth === null) {
            const start = new Date(selectedYear, 0, 1, 0, 0, 0, 0);
            const end = new Date(selectedYear, 11, 31, 23, 59, 59, 999);
            return {
                startDate: start,
                endDate: end,
                periodLabel: `Full Year ${selectedYear}`
            };
        }

        const monthIdx = selectedMonth - 1;
        const start = new Date(selectedYear, monthIdx, 1, 0, 0, 0, 0);
        const end = new Date(selectedYear, monthIdx + 1, 0, 23, 59, 59, 999);
        const monthName = MONTH_NAMES[monthIdx]?.full || `Month ${selectedMonth}`;
        return {
            startDate: start,
            endDate: end,
            periodLabel: `${monthName} ${selectedYear}`
        };
    }, [selectedYear, selectedMonth]);

    // Fast period membership check
    const isInPeriod = (date: Date | string | undefined | null): boolean => {
        if (!date) return false;
        const d = date instanceof Date ? date : new Date(date);
        const time = d.getTime();
        return time >= startDate.getTime() && time <= endDate.getTime();
    };

    const availableYears = useMemo(() => [2024, 2025, 2026, 2027], []);

    return (
        <PeriodContext.Provider
            value={{
                selectedYear,
                selectedMonth,
                periodLabel,
                startDate,
                endDate,
                setSelectedYear,
                setSelectedMonth,
                setPeriod,
                isInPeriod,
                availableYears,
                monthNames: MONTH_NAMES,
            }}
        >
            {children}
        </PeriodContext.Provider>
    );
};

/**
 * @purpose Hook to consume active accounting period parameters, date ranges, and period filter predicates.
 */
// eslint-disable-next-line react-refresh/only-export-components
export const usePeriod = (): PeriodContextType => {
    const context = useContext(PeriodContext);
    if (!context) {
        throw new Error('usePeriod must be used within a PeriodProvider');
    }
    return context;
};
