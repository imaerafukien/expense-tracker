import { type ReactNode } from 'react';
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

export default function SummaryCard({ title, amount, icon, trend, color = 'primary' }: SummaryCardProps) {
    const formattedAmount = new Intl.NumberFormat('en-PH', {
        style: 'currency',
        currency: 'PHP',
    }).format(amount);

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
