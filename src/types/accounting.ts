/**
 * Accounting & Financial Data Models
 *
 * Designed for institutional double-entry integrity while preserving
 * backward-compatibility with existing Firestore collections.
 */

// -----------------------------------------------------------------------------
// 1. CORE ACCOUNTING CLASSIFICATIONS (GAAP / IFRS Aligned)
// -----------------------------------------------------------------------------

export type AccountClass = 'asset' | 'liability' | 'equity';
export type CategoryClass = 'revenue' | 'expense';

export type AccountType = 'bank' | 'wallet' | 'cash' | 'credit';

export interface AccountEntity {
    id?: string;
    userId: string;
    name: string;
    type: AccountType;
    class: AccountClass;
    balance: number;
    color?: string;
    creditLimit?: number; // For credit cards: spending limit
    statementClosingDay?: number; // e.g. 15th of the month
    paymentDueDay?: number; // e.g. 5th of next month
    accountNumber?: string;
    institution?: string; // e.g. BPI, CIMB, Tonik, GCash
    parentAccountId?: string;
    isDefault?: boolean;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface CategoryEntity {
    id?: string;
    userId: string;
    name: string;
    type: 'expense' | 'income';
    class: CategoryClass;
    group?: string; // e.g. "Purchases", "Bills", "Fees", "Service Revenue"
    icon?: string;
    color?: string;
    parentCategoryId?: string;
    createdAt?: Date;
}

// -----------------------------------------------------------------------------
// 2. CONTACTS & ACCOUNTS RECEIVABLE / PAYABLE (DEBT TRACKING)
// -----------------------------------------------------------------------------

export const DEFAULT_CONTACT_CATEGORIES = [
    'Person',
    'Bank',
    'Merchant',
    'Institution',
    'Other'
] as const;

export type DefaultContactCategory = typeof DEFAULT_CONTACT_CATEGORIES[number];

export interface Contact {
    id?: string;
    userId: string;
    name: string;
    email?: string;
    phone?: string;
    avatarUrl?: string;
    category?: string;       // Default 'Person'. Allows freeform string for user custom categories.
    isArchived?: boolean;    // Soft-archive flag for hide/restore workflows
    // Positive balance = Contact owes the user (Accounts Receivable)
    // Negative balance = User owes the contact (Accounts Payable)
    currentBalance: number;
    notes?: string;
    createdAt?: Date;
    updatedAt?: Date;
}

export type DebtType = 'receivable' | 'payable';
export type DebtStatus = 'pending' | 'partial' | 'settled';

// -----------------------------------------------------------------------------
// CategorySplit: Itemized breakdown line with Accounts Receivable attribution
// -----------------------------------------------------------------------------
export interface CategorySplit {
    id?: string;
    category: string;
    categoryId?: string;
    amount: number;
    notes?: string;
    isReceivable?: boolean;        // True if this line item was paid for someone else
    contactId?: string;           // Target contact who owes the user money
    contactName?: string;         // Cached display name
    debtRecordId?: string;        // Linked debt_records document ID
}

export interface DebtRecord {
    id?: string;
    userId: string;
    contactId: string;
    contactName: string;
    transactionId?: string; // Linked source expense/receipt transaction
    accountId?: string; // Linked leaf account ID (null if unlinked IOU)
    accountName?: string; // Cached leaf account name
    isSplitItem?: boolean; // True if created from a split expense line item
    isOpeningBalance?: boolean; // True if created as opening balance during contact onboarding
    type: DebtType;
    amount: number;
    amountSettled: number;
    remainingAmount: number;
    status: DebtStatus;
    notes?: string; // e.g. "Staycation share", "Parking fee"
    dueDate?: Date | null;
    settledAt?: Date | null;
    createdAt: Date;
    updatedAt?: Date;
}

export interface DebtPayment {
    id?: string;
    userId: string;
    debtRecordId: string;
    contactId: string;
    amount: number;
    accountId?: string;        // Canonical leaf account ID (undefined if unlinked IOU)
    paymentAccountId?: string; // Backward compatibility alias
    accountName?: string;      // Leaf account display name
    paymentAccountName?: string;
    transactionId?: string;    // Linked Transaction document ID in users/{userId}/transactions
    date: Date;
    note?: string;
    createdAt?: Date;
}

// -----------------------------------------------------------------------------
// 3. DOUBLE-ENTRY JOURNAL ENTRIES
// -----------------------------------------------------------------------------

export interface JournalLine {
    accountId: string;
    accountName: string;
    accountClass: AccountClass | CategoryClass;
    type: 'debit' | 'credit';
    amount: number;
}

export interface JournalEntry {
    id?: string;
    userId: string;
    transactionId?: string;
    date: Date;
    description: string;
    lines: JournalLine[]; // Must satisfy: sum(debit.amount) === sum(credit.amount)
    totalAmount: number;
    createdAt: Date;
}

// -----------------------------------------------------------------------------
// 4. RECEIPT BILL-SPLIT ASSIGNMENT
// -----------------------------------------------------------------------------

export interface SplitItemAssignment {
    itemId: string;
    itemName: string;
    rawPrice: number;
    proratedPrice: number;
    assignedToContactId?: string; // If undefined, belongs to the current user
    assignedToContactName?: string;
}

// -----------------------------------------------------------------------------
// 5. ACCOUNTING PERIODS & REPORTING
// -----------------------------------------------------------------------------

export interface AccountingPeriod {
    year: number;
    month: number | null; // 1-12, or null for Full Year
    label: string; // e.g. "January 2026" or "Full Year 2026"
    startDate: Date;
    endDate: Date;
}

// -----------------------------------------------------------------------------
// 6. GAAP-ALIGNED FINANCIAL STATEMENTS
// -----------------------------------------------------------------------------

export interface IncomeStatementItem {
    category: string;
    amount: number;
    percentage: number;
}

export interface IncomeStatementData {
    periodLabel: string;
    revenues: IncomeStatementItem[];
    totalRevenue: number;
    expenses: IncomeStatementItem[];
    totalExpense: number;
    netIncome: number;
    savingsRate: number; // (netIncome / totalRevenue) * 100
}

export interface BalanceSheetData {
    asOfDate: Date;
    periodLabel: string;
    assets: {
        cashAndBank: { id: string; name: string; type: string; balance: number }[];
        totalCashAndBank: number;
        receivables: { contactId: string; contactName: string; balance: number }[];
        totalReceivables: number;
        investments: { id: string; name: string; categoryName: string; currentValue: number; totalInvested: number }[];
        totalInvestments: number;
        totalAssets: number;
    };
    liabilities: {
        creditCards: { id: string; name: string; balance: number; creditLimit?: number }[];
        totalCreditCards: number;
        payables: { contactId: string; contactName: string; balance: number }[];
        totalPayables: number;
        totalLiabilities: number;
    };
    equity: {
        netWorth: number; // totalAssets - totalLiabilities
    };
    isBalanced: boolean; // totalAssets === totalLiabilities + netWorth
}

// -----------------------------------------------------------------------------
// 7. INVESTMENT PORTFOLIO SUB-LEDGER
// -----------------------------------------------------------------------------

export interface InvestmentCategory {
    id: string;
    userId: string;
    name: string;             // e.g. "Stocks & Equities", "Pag-IBIG MP2", "Crypto"
    color?: string;           // Custom badge hex color (e.g. "#6366F1")
    icon?: string;            // Icon identifier
    isDefault?: boolean;
    createdAt?: Date;
}

export interface BrokerAllocation {
    institution: string;     // e.g. "Coins.ph", "Direct", "COL Financial", "Binance"
    investedAmount: number;  // PHP amount invested in this institution
    shares?: number;         // Automatically or manually set shares/units
    notes?: string;          // Optional notes (e.g. "Payroll auto-debit")
}

export interface InvestmentHolding {
    id?: string;
    userId: string;
    name: string;             // e.g. "Pag-IBIG MP2", "COL Financial - TEL", "Bitcoin"
    categoryId: string;       // Foreign key to dynamic InvestmentCategory
    categoryName: string;     // Cached name for fast filtering & display
    institution: string;      // Primary broker or "Multi-Broker"
    brokerAllocations?: BrokerAllocation[]; // Sub-lot allocations across institutions
    symbol?: string;          // e.g. "MP2", "BTC", "TEL"
    quantity?: number;        // Total units / shares across all brokers
    totalInvested: number;    // Cost basis / capital contributed (PHP)
    currentValue: number;     // Current market / book value (PHP)
    notes?: string;
    updatedAt?: Date;
    createdAt?: Date;
}

export interface InvestmentLog {
    id?: string;
    userId: string;
    holdingId: string;
    holdingName: string;
    type: 'contribution' | 'withdrawal' | 'dividend' | 'valuation_update';
    amount: number;           // Monetary value change (PHP)
    sourceAccountId?: string; // Leaf account ID
    sourceAccountName?: string;
    date: Date;
    note?: string;
    createdAt?: Date;
}

export interface CashFlow {
    amount: number; // Negative for capital outflows (cost basis), positive for inflows (dividends/valuation)
    date: Date;
}

export interface HoldingRoiMetrics {
    simpleRoiAmount: number;          // currentValue - totalInvested
    simpleRoiPct: number;             // (currentValue - totalInvested) / totalInvested * 100
    annualizedXirrPct: number | null; // null if holding history < 30 days or non-convergent
    isXirrUnlocked: boolean;          // holdingAgeDays >= 30
    holdingAgeDays: number;
    trailing12mDividendYield: number; // sum(dividends last 365.25d) / currentValue * 100
    totalDividends: number;           // All-time dividends received (PHP)
}

// -----------------------------------------------------------------------------
// 8. 12-MONTH ANNUAL OVERVIEW DATA MODELS
// -----------------------------------------------------------------------------

export interface MonthSummary {
    monthIndex: number; // 0 = Jan, 11 = Dec
    monthName: string;  // "Jan", "Feb", ...
    income: number;
    expense: number;
    netSavings: number;
    savingsRate: number;
}

export interface AnnualOverviewData {
    year: number;
    months: MonthSummary[];
    totalIncome: number;
    totalExpense: number;
    totalNetSavings: number;
    averageSavingsRate: number;
    categoryTotals: {
        categoryName: string;
        categoryType: 'income' | 'expense';
        group?: string;
        monthlyAmounts: number[]; // 12 elements for Jan-Dec
        totalAmount: number;
    }[];
}

