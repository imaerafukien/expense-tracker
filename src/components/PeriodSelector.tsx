/**
 * @purpose Accounting Period Selector Widget.
 *          Renders interactive fiscal year dropdown, 12-month tab buttons, full-year toggle,
 *          and active period badge for filtering ledger views.
 *
 * @primitive PeriodSelectorComponent (Domain: EXP)
 *
 * @sideEffects Mutates PeriodContext active year and month state and scrolls the active period button into view.
 */

import React, { useEffect, useRef } from 'react';
import { usePeriod } from '../context/PeriodContext';
import { Calendar, Layers } from 'lucide-react';
import './PeriodSelector.css';

interface PeriodSelectorProps {
    compact?: boolean;
}

/**
 * @purpose PeriodSelector component rendering year dropdown, full-year button, and 12-month selection tabs.
 */
export const PeriodSelector: React.FC<PeriodSelectorProps> = ({ compact = false }) => {
    const {
        selectedYear,
        selectedMonth,
        setSelectedYear,
        setSelectedMonth,
        availableYears,
        monthNames,
        periodLabel
    } = usePeriod();
    const activeTabRef = useRef<HTMLButtonElement | null>(null);

    useEffect(() => {
        const activeButton = activeTabRef.current;
        if (activeButton && typeof activeButton.scrollIntoView === 'function') {
            activeButton.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
    }, [selectedMonth]);

    return (
        <div className={`period-selector-container ${compact ? 'compact' : ''}`}>
            <div className="period-year-wrapper">
                <Calendar size={15} color="var(--accent-primary, #3b82f6)" aria-hidden="true" />
                <select
                    className="period-year-select"
                    value={selectedYear}
                    onChange={(e) => setSelectedYear(Number(e.target.value))}
                    aria-label="Select Accounting Year"
                >
                    {availableYears.map((yr) => (
                        <option key={yr} value={yr}>
                            FY {yr}
                        </option>
                    ))}
                </select>
            </div>

            <div className="period-months-track">
                <button
                    type="button"
                    ref={selectedMonth === null ? activeTabRef : undefined}
                    className={`period-tab-btn full-year ${selectedMonth === null ? 'active' : ''}`}
                    aria-pressed={selectedMonth === null}
                    onClick={() => setSelectedMonth(null)}
                    title={`View entire financial year ${selectedYear}`}
                >
                    All Year
                </button>

                {monthNames.map((m) => {
                    const isActive = selectedMonth === m.num;
                    return (
                        <button
                            key={m.num}
                            type="button"
                            ref={isActive ? activeTabRef : undefined}
                            className={`period-tab-btn ${isActive ? 'active' : ''}`}
                            aria-pressed={isActive}
                            onClick={() => setSelectedMonth(m.num)}
                            title={`${m.full} ${selectedYear}`}
                        >
                            {m.short}
                        </button>
                    );
                })}
            </div>

            <div className="period-badge-info">
                <Layers size={13} aria-hidden="true" />
                <span>Period: <strong>{periodLabel}</strong></span>
            </div>
        </div>
    );
};

export default PeriodSelector;
