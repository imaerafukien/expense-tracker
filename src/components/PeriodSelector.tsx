import React from 'react';
import { usePeriod } from '../context/PeriodContext';
import { Calendar, Layers } from 'lucide-react';
import './PeriodSelector.css';

interface PeriodSelectorProps {
    compact?: boolean;
}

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

    return (
        <div className={`period-selector-container ${compact ? 'compact' : ''}`}>
            <div className="period-year-wrapper">
                <Calendar size={15} color="var(--accent-primary, #3b82f6)" />
                <select
                    className="period-year-select"
                    value={selectedYear}
                    onChange={(e) => setSelectedYear(Number(e.target.value))}
                    aria-label="Select Accounting Year"
                >
                    {availableYears.map((yr) => (
                        <option key={yr} value={yr}>
                            {yr}
                        </option>
                    ))}
                </select>
            </div>

            <div className="period-months-track">
                <button
                    type="button"
                    className={`period-tab-btn full-year ${selectedMonth === null ? 'active' : ''}`}
                    onClick={() => setSelectedMonth(null)}
                >
                    Full Year
                </button>

                {monthNames.map((m) => {
                    const isActive = selectedMonth === m.num;
                    return (
                        <button
                            key={m.num}
                            type="button"
                            className={`period-tab-btn ${isActive ? 'active' : ''}`}
                            onClick={() => setSelectedMonth(m.num)}
                            title={`${m.full} ${selectedYear}`}
                        >
                            {m.short}
                        </button>
                    );
                })}
            </div>

            <div className="period-badge-info">
                <Layers size={13} />
                <span>Period: <strong>{periodLabel}</strong></span>
            </div>
        </div>
    );
};

export default PeriodSelector;
