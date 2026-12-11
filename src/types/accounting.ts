/**
 * @purpose Accounting & Financial Data Models.
 *          Designed for institutional double-entry integrity while preserving
 *          backward-compatibility with existing Firestore collections.
 *
 * @primitive AccountingModels (Domain: EXP)
 *
 * @invariant 1. Double-entry balance: Journal entries must satisfy sum(debit.amount) === sum(credit.amount).
 * @invariant 2. Balance sheet equality: Assets === Liabilities + Equity.
 */

// -----------------------------------------------------------------------------
// 1. CORE ACCOUNTING CLASSIFICATIONS (GAAP / IFRS Aligned)
// -----------------------------------------------------------------------------

/**
 * @purpose Fundamental balance sheet account classification (asset, liability, or equity).
 */
export type AccountClass = 'asset' | 'liability' | 'equity';

/**
 * @purpose Fundamental income statement classification (revenue or expense).
 */
export type CategoryClass = 'revenue' | 'expense';

/**
 * @purpose Supported account sub-types for operational tracking and UI categorization.
 */
export type AccountType = 'bank' | 'wallet' | 'cash' | 'credit';

/**
 * @purpose Account ledger entity representing financial repositories (bank accounts, wallets, credit lines).
 */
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

/**
 * @purpose Category ledger entity for classifying transactions into income and expense buckets.
 */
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

/**
 * @purpose Default predefined categories for classifying contacts and counterparty relationships.
 */
export const DEFAULT_CONTACT_CATEGORIES = [
    'Person',
    'Bank',
    'Merchant',
    'Institution',
    'Other'
] as const;

/**
 * @purpose Union type of predefined contact category literals.
 */
export type DefaultContactCategory = typeof DEFAULT_CONTACT_CATEGORIES[number];

/**
 * @purpose Counterparty contact entity representing debtors, creditors, merchants, or financial institutions.
 */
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

/**
 * @purpose Debt directional classification: receivable (owed to user) or payable (owed by user).
 */
export type DebtType = 'receivable' | 'payable';

/**
 * @purpose Lifecycle status of an individual debt obligation: pending, partially settled, or settled.
 */
export type DebtStatus = 'pending' | 'partial' | 'settled';

/**
 * @purpose Supported transaction entry modes in AddTransactionModal (including debt creation and inline debt settlement).
 */
export type TransactionDraftMode = 'expense' | 'income' | 'transfer' | 'debt' | 'settlement';

/**
 * @purpose Supported ledger sort keys for SOA transaction table (#15).
 */
export type LedgerSortBy = 'date' | 'createdAt';

/**
 * @purpose Sort direction for SOA transaction table (#15).
 */
export type LedgerSortOrder = 'desc' | 'asc';

/**
 * @purpose Supported sort modes for the Statement of Financial Position (Balance Sheet) (#17).
 */
export type BalanceSheetSortBy = 'name_asc' | 'name_desc' | 'amount_desc' | 'amount_asc';

// -----------------------------------------------------------------------------
// CategorySplit: Itemized breakdown line with multi-type split & A/R attribution
// -----------------------------------------------------------------------------
/**
 * @purpose Itemized breakdown line within a transaction supporting multi-category expense/income splits,
 *          1-to-N transfer destination splits (#28), and 1-to-N counterparty debt/receivable splits (#28).
 */
export interface CategorySplit {
    id?: string;
    category: string;
    categoryId?: string;
    amount: number;
    transactionDetails?: string;   // Optional item/leg summary (trimmed <= 255 chars; omitted when blank)
    notes?: string;
    isReceivable?: boolean;        // True if this line item creates a linked debt_record
    debtType?: DebtType;           // 'receivable' (default for expense splits) | 'payable' (for borrowed debt splits)
    contactId?: string;            // Target contact who owes or is owed money
    contactName?: string;          // Cached contact display name
    debtRecordId?: string;         // Linked debt_records document ID
    toAccountId?: string;          // Destination leaf account ID for transfer splits (#28)
    toAccount?: string;            // Destination leaf account display name for transfer splits (#28)
}

/**
 * @purpose Debt obligation ledger entity tracking outstanding receivables or payables against contacts.
 */
export interface DebtRecord {
    id?: string;
    userId: string;
    contactId: string;
    contactName: string;
    transactionId?: string; // Linked source expense/receipt transaction
    parentTransactionId?: string; // Linked master bill transaction for escrow shortfall debts
    poolId?: string; // Linked subscription_pools document ID for escrow shortfall debts
    category?: string; // Inherited bill category (e.g. 'Subscriptions') for escrow shortfall debts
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
    date?: Date; // Optional event date persisted on shortfall or dated debt records
    dueDate?: Date | null;
    settledAt?: Date | null;
    createdAt: Date;
    updatedAt?: Date;
}

/**
 * @purpose Debt settlement payment event linking an account cash movement to a debt obligation.
 */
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

/**
 * @purpose Granular debit or credit leg of a double-entry journal entry.
 */
export interface JournalLine {
    accountId: string;
    accountName: string;
    accountClass: AccountClass | CategoryClass;
    type: 'debit' | 'credit';
    amount: number;
}

/**
 * @purpose Double-entry transaction ledger entry containing balanced debit and credit lines.
 */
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

/**
 * @purpose Granular receipt line assignment allocating item costs to specific contacts for bill splitting.
 */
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

/**
 * @purpose Temporal reporting boundary specifying year, month, date ranges, and formatted period labels.
 */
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

/**
 * @purpose Line item within an income statement representing category total and relative percentage.
 */
export interface IncomeStatementItem {
    category: string;
    amount: number;
    percentage: number;
}

/**
 * @purpose Aggregated income statement statement dataset containing revenues, expenses, net income, and savings rate.
 */
export interface IncomeStatementData {
    periodLabel: string;
    revenues: IncomeStatementItem[];
    totalRevenue: number;
    expenses: IncomeStatementItem[];
    totalExpense: number;
    netIncome: number;
    savingsRate: number; // (netIncome / totalRevenue) * 100
}

/**
 * @purpose Balance sheet statement structure containing assets, liabilities, equity, and balance verification.
 */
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
        unearnedRevenue?: { poolId: string; poolName: string; balance: number }[];
        totalUnearnedRevenue?: number;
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

/**
 * @purpose Portfolio investment category definition (e.g. Stocks, Pag-IBIG MP2, Crypto) with UI styling metadata.
 */
export interface InvestmentCategory {
    id: string;
    userId: string;
    name: string;             // e.g. "Stocks & Equities", "Pag-IBIG MP2", "Crypto"
    color?: string;           // Custom badge hex color (e.g. "#6366F1")
    icon?: string;            // Icon identifier
    isDefault?: boolean;
    createdAt?: Date;
}

/**
 * @purpose Sub-lot institutional broker allocation specifying invested capital and shares per broker/platform.
 */
export interface BrokerAllocation {
    institution: string;     // e.g. "Coins.ph", "Direct", "COL Financial", "Binance"
    investedAmount: number;  // PHP amount invested in this institution
    shares?: number;         // Automatically or manually set shares/units
    notes?: string;          // Optional notes (e.g. "Payroll auto-debit")
}

/**
 * @purpose Investment asset holding representing a specific investment position, cost basis, and valuation.
 */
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

/**
 * @purpose Deterministic linkage classification for an InvestmentLog under Migration Tier M1.
 */
export type InvestmentLogLinkageState =
    | 'holding_only'
    | 'legacy_linked'
    | 'bidirectionally_linked';

/**
 * @purpose Structured non-destructive notice surfaced when operating on pre-AGE-47 legacy or audit-only investment records.
 */
export interface InvestmentLegacyNotice {
    code:
        | 'LEGACY_LINKED_LOG'
        | 'LEGACY_LINKED_EDIT'
        | 'LEGACY_LINKED_DELETE'
        | 'VALUATION_AUDIT_ONLY_DELETE'
        | 'LEGACY_HOLDING_NO_QUANTITY';
    severity: 'info' | 'warning';
    title: string;
    message: string;
}

/**
 * @purpose Audit log and cash flow entry tracking contributions, withdrawals, dividends, or valuation updates.
 */
export interface InvestmentLog {
    id?: string;
    userId: string;
    holdingId: string;
    holdingName: string;
    type: 'contribution' | 'withdrawal' | 'dividend' | 'valuation_update';
    amount: number;                 // Principal monetary value change (PHP, rounded 2 dec)
    fee?: number;                   // Optional transaction/broker/transfer fee deducted from linked leaf account (PHP, default 0)
    feeCategory?: string;           // Operating expense category name when fee > 0 (default 'Transaction Fees')
    feeCategoryId?: string;         // Optional linked Category document ID for fee operating expense
    sourceAccountId?: string;       // Linked non-credit leaf account ID
    sourceAccountName?: string;     // Cached leaf account display name
    // --- AGE-47 Additive Fields (all strictly optional) ---
    quantityDelta?: number;         // Signed 8-decimal unit delta: +units on contribution/dividend, -units on withdrawal
    unitPrice?: number;             // Derived implied PHP per unit = roundCurrency2(amount / |quantityDelta|)
    reinvestIntoValue?: boolean;    // True only for unlinked DRIP/staking dividends that also increment holding.currentValue
    previousCurrentValue?: number;  // Snapshot of holding.currentValue before a valuation_update (for safe reversal)
    transactionId?: string;         // Reciprocal FK to principal financing Transaction in users/{uid}/transactions
    feeTransactionId?: string;      // Reciprocal FK to separate operating fee Transaction (when fee > 0)
    date: Date;
    note?: string;
    createdAt?: Date;
}

/**
 * @purpose Temporal cash flow record utilized for XIRR calculation and performance tracking.
 */
export interface CashFlow {
    amount: number; // Negative for capital outflows (cost basis), positive for inflows (dividends/valuation)
    date: Date;
}

/**
 * @purpose Return on investment analytical metrics including simple ROI, annualized XIRR, and dividend yield.
 */
export interface HoldingRoiMetrics {
    simpleRoiAmount: number;          // currentValue - totalInvested
    simpleRoiPct: number;             // (currentValue - totalInvested) / totalInvested * 100
    annualizedXirrPct: number | null; // null if holding history < 30 days or non-convergent
    isXirrUnlocked: boolean;          // holdingAgeDays >= 30
    holdingAgeDays: number;
    trailing12mDividendYield: number; // sum(dividends last 365.25d) / currentValue * 100
    totalDividends: number;           // All-time dividends received (PHP)
}

/**
 * @purpose Consolidated portfolio-level ROI, XIRR, and dividend yield metrics across all holdings.
 */
export interface PortfolioRoiMetrics {
    totalValue: number;               // Sum of currentValue across all holdings (PHP)
    totalInvested: number;            // Sum of totalInvested across all holdings (PHP)
    unrealizedPL: number;             // totalValue - totalInvested (PHP)
    unrealizedPLPct: number;          // (unrealizedPL / totalInvested) * 100
    portfolioAgeDays: number;         // Days since earliest cash flow or holding creation
    isXirrUnlocked: boolean;          // holdings.length > 0 && portfolioAgeDays >= 30
    annualizedXirrPct: number | null; // Annualized money-weighted return (%) or null if locked/non-convergent
    trailing12mDividendYield: number; // Trailing 12-month dividends / totalValue * 100
    totalDividends: number;           // All-time dividends received across active holdings (PHP)
}

// -----------------------------------------------------------------------------
// 8. 12-MONTH ANNUAL OVERVIEW DATA MODELS
// -----------------------------------------------------------------------------

/**
 * @purpose Monthly financial aggregation summarizing income, expense, net savings, and savings rate.
 */
export interface MonthSummary {
    monthIndex: number; // 0 = Jan, 11 = Dec
    monthName: string;  // "Jan", "Feb", ...
    income: number;
    expense: number;
    netSavings: number;
    savingsRate: number;
}

/**
 * @purpose Annual financial overview dataset containing 12-month aggregations and category trend breakdowns.
 */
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

// -----------------------------------------------------------------------------
// 9. SHARED SUBSCRIPTION ESCROW & UNEARNED REVENUE SUB-LEDGER (AGE-19)
// -----------------------------------------------------------------------------

/**
 * @purpose Member seat allocation and held prepaid escrow balance within a shared subscription pool.
 */
export interface EscrowMember {
    contactId: string;
    contactName: string;
    monthlyShare: number;   // Fixed monthly seat cost (PHP), e.g. 64
    escrowBalance: number;  // Held prepaid credit (PHP, >= 0) — Unearned Revenue liability
    isActive?: boolean;     // Default true
}

/**
 * @purpose Shared recurring subscription pool tracking master billing cost, host share, and member prepaid escrow balances.
 *
 * @primitive SubscriptionPool (Domain: EXP)
 *
 * @invariant 1. totalEscrowBalance === round2(sum(members.map(m => m.escrowBalance))).
 * @invariant 2. defaultAccountId, when set, must reference a leaf account (never a parent group header).
 */
export interface SubscriptionPool {
    id?: string;
    userId: string;
    name: string;                  // e.g. "YouTube Premium Family", "Amazon Prime Video"
    monthlyCost: number;           // Full monthly master bill (PHP), e.g. 384
    hostMonthlyShare: number;      // Host personal share (PHP), e.g. 64
    defaultCategory?: string;      // Default expense category, e.g. "Subscriptions"
    defaultCategoryId?: string;
    defaultAccountId?: string;     // Optional default leaf account ID for deposits/payments
    defaultAccountName?: string;   // Cached leaf account display name
    members: EscrowMember[];       // Pool members and their individual held escrow balances
    totalEscrowBalance: number;    // Cached sum of all members' escrowBalance (>= 0)
    billingDay?: number;           // Optional day of month (1-31)
    isArchived?: boolean;
    notes?: string;
    createdAt?: Date;
    updatedAt?: Date;
}

/**
 * @purpose Event classification for subscription escrow sub-ledger entries.
 */
export type EscrowEntryType = 'deposit' | 'bill_drawdown' | 'refund';

/**
 * @purpose Per-member breakdown recorded on a master bill payment drawdown event.
 */
export interface EscrowMemberDrawdown {
    contactId: string;
    contactName: string;
    shareAmount: number;       // Member's target share for this billing cycle (e.g. 64)
    escrowDrawn: number;       // Amount deducted from member's prepaid escrowBalance
    shortfallAmount: number;   // Uncovered share converted into Accounts Receivable (shareAmount - escrowDrawn)
    debtRecordId?: string;     // Created DebtRecord ID when shortfallAmount > 0
}

/**
 * @purpose Immutable audit and reversal record for a subscription pool deposit, bill drawdown, or member refund.
 */
export interface EscrowLedgerEntry {
    id?: string;
    userId: string;
    poolId: string;
    poolName: string;
    type: EscrowEntryType;
    amount: number;            // Total cash movement: deposit amount, master bill total, or refund amount
    accountId: string;         // Leaf account ID where money entered or left
    accountName: string;
    transactionId: string;     // Linked Transaction document ID in /users/{userId}/transactions
    contactId?: string;        // Set on 'deposit' and 'refund'
    contactName?: string;      // Set on 'deposit' and 'refund'
    hostShareAmount?: number;           // Set on 'bill_drawdown'
    totalEscrowDrawn?: number;          // Set on 'bill_drawdown'
    totalShortfallReceivable?: number;  // Set on 'bill_drawdown'
    memberDrawdowns?: EscrowMemberDrawdown[]; // Set on 'bill_drawdown'
    linkedDebtRecordIds?: string[];     // Shortfall DebtRecord IDs created during 'bill_drawdown'
    date: Date;
    note?: string;
    createdAt?: Date;
}
