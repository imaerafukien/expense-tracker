/**
 * @purpose Financial KPI Summary Ribbon Component.
 *          Renders institutional spreadsheet-style frozen metric cells (total inflow, total outflow,
 *          net cash flow, savings rate margin, credit liabilities) with tabular numerals.
 *
 * @primitive SheetSummaryRibbonComponent (Domain: EXP)
 */

import React from 'react';
import { formatCurrency } from '../utils/formatters';
import './SheetSummaryRibbon.css';

interface SheetSummaryRibbonProps {
    periodLabel: string;
    income: number;
    expenses: number;
    netSavings: number;
    creditCardDebt: number;
    transactionCount: number;
}

/**
 * @purpose SheetSummaryRibbon component rendering spreadsheet-style frozen KPI ribbons for inflows, outflows, and margin.
 */
export const SheetSummaryRibbon: React.FC<SheetSummaryRibbonProps> = ({
    periodLabel,
    income,
    expenses,
    netSavings,
    creditCardDebt,
    transactionCount
}) => {
    // Calculate operating margin / savings rate
    const savingsRate = income > 0 ? Math.round((netSavings / income) * 100) : 0;

    return (
        <div className="sheet-summary-ribbon" role="region" aria-label="Sheet Financial Summary Ribbon">
            {/* Cell 1: Total Inflow / Income */}
            <div className="ribbon-cell status-inflow">
                <div className="ribbon-cell-header">
                    <span className="ribbon-pip pip-inflow" />
                    <span className="ribbon-cell-title">TOTAL INFLOW</span>
                </div>
                <div className="ribbon-cell-value tabular-nums">
                    {formatCurrency(income)}
                </div>
                <div className="ribbon-cell-sub">
                    {periodLabel} Gross Income
                </div>
            </div>

            {/* Cell 2: Total Outflow / Expenses */}
            <div className="ribbon-cell status-outflow">
                <div className="ribbon-cell-header">
                    <span className="ribbon-pip pip-outflow" />
                    <span className="ribbon-cell-title">TOTAL OUTFLOW</span>
                </div>
                <div className="ribbon-cell-value tabular-nums">
                    {formatCurrency(expenses)}
                </div>
                <div className="ribbon-cell-sub">
                    {transactionCount} Reconciled Items
                </div>
            </div>

            {/* Cell 3: Net Cash Flow */}
            <div className={`ribbon-cell ${netSavings >= 0 ? 'status-net-positive' : 'status-net-negative'}`}>
                <div className="ribbon-cell-header">
                    <span className={`ribbon-pip ${netSavings >= 0 ? 'pip-net-positive' : 'pip-net-negative'}`} />
                    <span className="ribbon-cell-title">NET CASH FLOW</span>
                </div>
                <div className="ribbon-cell-value tabular-nums">
                    {netSavings >= 0 ? '+' : ''}{formatCurrency(netSavings)}
                </div>
                <div className="ribbon-cell-sub">
                    {savingsRate}% Savings Margin
                </div>
            </div>

            {/* Cell 4: Credit Liabilities / Debt */}
            <div className="ribbon-cell status-liabilities">
                <div className="ribbon-cell-header">
                    <span className="ribbon-pip pip-liabilities" />
                    <span className="ribbon-cell-title">LIABILITIES</span>
                </div>
                <div className="ribbon-cell-value tabular-nums">
                    {formatCurrency(creditCardDebt)}
                </div>
                <div className="ribbon-cell-sub">
                    Credit Card Payables
                </div>
            </div>
        </div>
    );
};
