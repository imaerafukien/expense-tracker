/**
 * @purpose Financial balance trajectory chart visualizing cumulative net balance across selectable time horizons.
 */

import { useState, useMemo } from 'react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { format, isSameYear, isSameMonth, getMonth, subMonths, startOfMonth } from 'date-fns';
import { usePeriod } from '../context/PeriodContext';
import type { Transaction } from '../firebase/db';
import { formatCurrency, formatCompactCurrency } from '../utils/formatters';
import './BalanceChart.css';

interface BalanceChartProps {
    transactions: Transaction[];
}

/**
 * @purpose Render responsive area chart plotting cumulative balance over 6 months, year-to-date, or all time.
 * @primitive BalanceChart React component using Recharts.
 */
export default function BalanceChart({ transactions }: BalanceChartProps) {
    const { selectedYear } = usePeriod();
    const [timeRange, setTimeRange] = useState<'year' | '6m' | 'all'>('year');
    const currentYear = new Date().getFullYear();
    const targetYear = selectedYear || currentYear;

    const chartData = useMemo(() => {
        const now = new Date();

        // Sort ascending by date to calculate running balance over time properly
        const sorted = [...transactions].sort((a, b) => a.date.getTime() - b.date.getTime());

        if (timeRange === '6m') {
            const buckets: { name: string; date: Date; balance: number }[] = [];
            for (let i = 5; i >= 0; i--) {
                const d = subMonths(now, i);
                buckets.push({
                    name: format(d, 'MMM yy'),
                    date: d,
                    balance: 0
                });
            }

            const startDate = startOfMonth(buckets[0].date);

            // Carryover balance before this 6-month window
            let startBalance = 0;
            sorted.forEach(tx => {
                if (tx.date < startDate) {
                    if (tx.type === 'income') startBalance += tx.amount;
                    if (tx.type === 'expense') startBalance -= tx.amount;
                }
            });

            const hasMonthData = new Array(buckets.length).fill(false);
            let running = startBalance;

            sorted.forEach(tx => {
                if (tx.date >= startDate && tx.date <= now) {
                    if (tx.type === 'income') running += tx.amount;
                    if (tx.type === 'expense') running -= tx.amount;

                    const idx = buckets.findIndex(b => isSameMonth(b.date, tx.date));
                    if (idx !== -1) {
                        buckets[idx].balance = running;
                        hasMonthData[idx] = true;
                    }
                }
            });

            let carry = startBalance;
            for (let i = 0; i < buckets.length; i++) {
                if (hasMonthData[i]) {
                    carry = buckets[i].balance;
                } else {
                    buckets[i].balance = carry;
                }
            }

            return buckets;
        }

        if (timeRange === 'all') {
            if (sorted.length === 0) {
                return [{ name: format(now, 'MMM yy'), balance: 0 }];
            }

            const earliestDate = sorted[0].date;
            const buckets: { name: string; date: Date; balance: number }[] = [];
            let cursor = startOfMonth(earliestDate);
            const end = startOfMonth(now);

            while (cursor <= end) {
                buckets.push({
                    name: format(cursor, 'MMM yy'),
                    date: new Date(cursor),
                    balance: 0
                });
                cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
            }

            const hasMonthData = new Array(buckets.length).fill(false);
            let running = 0;

            sorted.forEach(tx => {
                if (tx.type === 'income') running += tx.amount;
                if (tx.type === 'expense') running -= tx.amount;

                const idx = buckets.findIndex(b => isSameMonth(b.date, tx.date));
                if (idx !== -1) {
                    buckets[idx].balance = running;
                    hasMonthData[idx] = true;
                }
            });

            let carry = 0;
            for (let i = 0; i < buckets.length; i++) {
                if (hasMonthData[i]) {
                    carry = buckets[i].balance;
                } else {
                    buckets[i].balance = carry;
                }
            }

            return buckets;
        }

        // Default: 'year' (Jan - Dec of targetYear)
        const buckets = Array.from({ length: 12 }, (_, i) => ({
            name: format(new Date(targetYear, i, 1), 'MMM'),
            date: new Date(targetYear, i, 1),
            balance: 0
        }));

        const yearStart = new Date(targetYear, 0, 1);
        let startBalance = 0;

        sorted.forEach(tx => {
            if (tx.date < yearStart) {
                if (tx.type === 'income') startBalance += tx.amount;
                if (tx.type === 'expense') startBalance -= tx.amount;
            }
        });

        const hasMonthData = new Array(12).fill(false);
        let running = startBalance;

        sorted.forEach(tx => {
            if (isSameYear(tx.date, yearStart)) {
                if (tx.type === 'income') running += tx.amount;
                if (tx.type === 'expense') running -= tx.amount;

                const m = getMonth(tx.date);
                buckets[m].balance = running;
                hasMonthData[m] = true;
            }
        });

        let carry = startBalance;
        for (let i = 0; i < 12; i++) {
            if (hasMonthData[i]) {
                carry = buckets[i].balance;
            } else {
                buckets[i].balance = carry;
            }
        }

        return buckets;
    }, [transactions, timeRange, targetYear]);

    return (
        <div className="chart-container">
            <div className="chart-header">
                <h3 className="chart-title">Balance Overview</h3>
                <select
                    className="chart-filter"
                    value={timeRange}
                    onChange={(e) => setTimeRange(e.target.value as 'year' | '6m' | 'all')}
                    aria-label="Filter chart time range"
                >
                    <option value="year">{targetYear === currentYear ? 'This Year' : `Year ${targetYear}`}</option>
                    <option value="6m">Last 6 Months</option>
                    <option value="all">All Time</option>
                </select>
            </div>

            <div className="chart-body">
                <ResponsiveContainer width="100%" height="100%" minWidth={1} minHeight={1}>
                    <AreaChart data={chartData} margin={{ top: 10, right: 15, left: 10, bottom: 0 }}>
                        <defs>
                            <linearGradient id="colorBalance" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="5%" stopColor="var(--accent-primary)" stopOpacity={0.3} />
                                <stop offset="95%" stopColor="var(--accent-primary)" stopOpacity={0} />
                            </linearGradient>
                        </defs>
                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--border-color)" />
                        <XAxis
                            dataKey="name"
                            axisLine={false}
                            tickLine={false}
                            tick={{ fill: 'var(--text-secondary)', fontSize: 12 }}
                            dy={10}
                        />
                        <YAxis
                            width={65}
                            axisLine={false}
                            tickLine={false}
                            tick={{ fill: 'var(--text-secondary)', fontSize: 12 }}
                            tickFormatter={(val: number) => formatCompactCurrency(val)}
                        />
                        <Tooltip
                            contentStyle={{
                                backgroundColor: 'var(--bg-surface-elevated)',
                                border: 'var(--glass-border)',
                                borderRadius: '8px',
                                color: 'var(--text-primary)'
                            }}
                            itemStyle={{ color: 'var(--accent-primary)' }}
                            formatter={(value: unknown) => [
                                formatCurrency(typeof value === 'number' ? value : Number(value) || 0),
                                'Balance'
                            ]}
                        />
                        <Area
                            type="monotone"
                            dataKey="balance"
                            stroke="var(--accent-primary)"
                            strokeWidth={3}
                            fillOpacity={1}
                            fill="url(#colorBalance)"
                        />
                    </AreaChart>
                </ResponsiveContainer>
            </div>
        </div>
    );
}
