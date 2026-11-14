/**
 * @purpose Financial metric summary card displaying title, formatted amount, icon, and month-over-month trend.
 */

import { type ReactNode } from 'react';
import { formatCurrency } from '../utils/formatters';
import './SummaryCard.css';

interface SummaryCardProps {
    title: string;
    amount: number;
    icon: ReactNode;
    trend?: {
        value: number;
        isPositive: boolean;
    };
    color?: 'primary' | 'success' | 'danger' | 'warning';
}

/**
 * @purpose Render high-level financial statistic with contextual color coding and trend indicators.
 * @primitive SummaryCard React component.
 */
export default function SummaryCard({ title, amount, icon, trend, color = 'primary' }: SummaryCardProps) {
    const formattedAmount = formatCurrency(amount);

    return (
        <div className={`summary-card card-${color}`}>
            <div className="card-header">
                <h3 className="card-title">{title}</h3>
                <div className="card-icon">{icon}</div>
            </div>
            <div className="card-body">
                <div className="card-amount">{formattedAmount}</div>
                {trend && (
                    <div className={`card-trend ${trend.isPositive ? 'trend-up' : 'trend-down'}`}>
                        <span>{trend.isPositive ? '+' : '-'}{trend.value}%</span>
                        <span className="trend-text">from last month</span>
                    </div>
                )}
            </div>
        </div>
    );
}
