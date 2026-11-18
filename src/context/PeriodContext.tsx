/**
 * @purpose Accounting Period Selection and Temporal Boundary Context.
 *          Provides application-wide fiscal year and calendar month filtering,
 *          boundary timestamp calculation, and automatic current-month initialization
 *          on arrival, fresh login, and browser refresh.
 *
 * @primitive AccountingPeriod (Domain: EXP)
 *
 * @invariant 1. Initializes on every fresh mount to current local calendar month (1-12) and fiscal year.
 * @invariant 2. Start and end dates encapsulate the complete selected month or full year boundary.
 *
 * @sideEffects Clears legacy 'expense_tracker_accounting_period' key from browser localStorage once on mount; never persists period selections across reloads.
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useFinancialData } from './FinancialDataContext';
import {
    ACCOUNTING_PERIOD_MONTHS,
    buildAvailableFiscalYears,
    clearLegacyPeriodStorage,
    computePeriodBounds,
    getCurrentAccountingPeriod,
    isDateInAccountingPeriod,
    type AccountingPeriodSelection,
} from '../utils/accountingPeriod';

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

const PeriodContext = createContext<PeriodContextType | undefined>(undefined);

/**
 * @purpose React Context Provider supplying active accounting period dates and selection modifiers.
 */
export const PeriodProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const { transactions } = useFinancialData();
    const [period, setPeriodState] = useState<AccountingPeriodSelection>(() => getCurrentAccountingPeriod());

    useEffect(() => {
        clearLegacyPeriodStorage();
    }, []);

    const setSelectedYear = useCallback((year: number) => {
        setPeriodState((prev) => ({ ...prev, year }));
    }, []);

    const setSelectedMonth = useCallback((month: number | null) => {
        setPeriodState((prev) => ({ ...prev, month }));
    }, []);

    const setPeriod = useCallback((year: number, month: number | null) => {
        setPeriodState({ year, month });
    }, []);

    const { startDate, endDate, periodLabel } = useMemo(
        () => computePeriodBounds(period.year, period.month),
        [period.year, period.month]
    );

    const isInPeriod = useCallback(
        (date: Date | string | undefined | null): boolean => isDateInAccountingPeriod(date, startDate, endDate),
        [startDate, endDate]
    );

    const availableYears = useMemo(
        () => buildAvailableFiscalYears(transactions),
        [transactions]
    );

    const value = useMemo<PeriodContextType>(
        () => ({
            selectedYear: period.year,
            selectedMonth: period.month,
            periodLabel,
            startDate,
            endDate,
            setSelectedYear,
            setSelectedMonth,
            setPeriod,
            isInPeriod,
            availableYears,
            monthNames: ACCOUNTING_PERIOD_MONTHS,
        }),
        [
            period.year,
            period.month,
            periodLabel,
            startDate,
            endDate,
            setSelectedYear,
            setSelectedMonth,
            setPeriod,
            isInPeriod,
            availableYears,
        ]
    );

    return (
        <PeriodContext.Provider value={value}>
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
