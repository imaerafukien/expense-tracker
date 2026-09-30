# Expense Tracker: System Architecture, AI Agent & Technical Roadmap

## 1. Executive Summary & Core Mission

The **Expense Tracker** is a cloud-native, AI-first personal finance platform. Originally envisioned as a basic receipt OCR utility, the project has evolved to match the rigor of the stakeholder's production **Double-Entry Personal Accounting System**.

### Core Value Proposition
1. **Consumer Simplicity, Institutional Rigor**: The user enters simple forms or scans receipts with Gemini 3.8 Flash; the system automatically records balanced double-entry journal entries (`Debit` and `Credit`) behind the scenes.
2. **First-Class Debt & Bill-Splitting Tracking**: When splitting group bills (staycations, dinners, utilities), unselected items automatically create **Accounts Receivable** records assigned to specific contacts with real-time balance tracking.
3. **True Liability Management**: Credit card expenses are recorded as liabilities, and bill payments clear that liability—preventing distorted cash flow reporting.
4. **GAAP-Aligned Financial Statements**: Generates monthly **Income Statements** (Revenue minus Expenses), **Statements of Owner's Equity**, and **Balance Sheets** (Assets = Liabilities + Equity).
5. **GCP & Firebase Standardization**: Zero external vendor friction. Auth, Database, Storage, and AI Compute live in one unified Google Cloud project.

---

## 2. Stakeholder Requirements & Gap Analysis

Based on analysis of the stakeholder's active workbooks (`00 - Year 2026 Overview.xlsx` and `01 - Jan 2026.xlsx`), the application addresses the following operational workflows:

```mermaid
flowchart TD
    subgraph RealWorldInput ["Real-World Financial Events"]
        Salary["Income / Side Hustles"]
        Receipt["Group Dinners & Receipts"]
        CC["Credit Card Purchases"]
        Bills["Monthly Utilities & Rent"]
        Invest["Investments (MP2, Stocks, Crypto)"]
    end

    subgraph CoreEngine ["App Core Engine"]
        OCR["Multimodal Gemini 3.8 OCR"]
        SplitEngine["Proportional Bill-Splitting (k)"]
        Journal["Double-Entry Ledger Engine"]
    end

    subgraph SubLedgers ["Specialized Sub-Ledgers"]
        Debt["Debt Tracker (A/R & A/P per Contact)"]
        CCLedger["Credit Card Liability Ledger"]
        BankLedger["Bank & E-Wallet Balances"]
        Portfolio["Investment Holdings & Dividends"]
    end

    subgraph Reports ["Monthly & Annual Statements"]
        IncomeStmt["Income Statement (Net Income)"]
        BalSheet["Balance Sheet (Assets = Liab + Equity)"]
        Annual["12-Month Year Overview"]
    end

    Receipt --> OCR --> SplitEngine
    SplitEngine -->|User's Share| Journal
    SplitEngine -->|Friends' Share| Debt
    CC --> Journal --> CCLedger
    Salary --> Journal --> BankLedger
    Bills --> Journal --> BankLedger
    Invest --> Journal --> Portfolio
    
    Journal --> IncomeStmt
    Journal --> BalSheet
    IncomeStmt --> Annual
    BalSheet --> Annual
```

---

## 3. Feature Prioritization (MoSCoW Framework)

To prevent scope creep and maintain development momentum, features are prioritized into strict engineering milestones:

### 3.1 Phase 1 (Completed ✅)
* **Debt Tracker & Accounts Receivable**:
  * [x] Contacts registry (`name`, `email`, `phone`, `currentBalance`).
  * [x] Seamless receipt scanner integration: assign deselected line items to contacts.
  * [x] Debt management view: who owes money, repayment logging, and one-click settlement.
* **Credit Card Liability Support**:
  * [x] Distinguish Asset accounts (Banks, Wallets, Cash) from Liability accounts (Credit Cards).
  * [x] Card charges increase debt; payments from bank decrease debt.
* **Receipt Scanner & OCR Co-Pilot**:
  * [x] Gemini 2.5 / 3.8 Flash itemized extraction with proportional tax/tip distribution.
  * [x] File System Access API lock (`showOpenFilePicker`) preventing drag-and-drop collisions.
  * [x] Inline category creation & smart bulk category token suggestions.
  * [x] Window-wide global drag-and-drop shield.
* **Double-Entry Journal Layer**:
  * [x] Under-the-hood balanced atomic updates for every transaction.

### 3.2 Phase 2 (In Progress)
* **Monthly Accounting Cycles**:
  * Filter dashboard and transactions by month (Jan–Dec).
  * Month-end closing: roll forward ending balances into beginning balances of the next month.
* **Monthly Financial Statements**:
  * Automated **Income Statement** (Revenue vs. Expenses = Net Income).
  * Automated **Balance Sheet** (Assets vs. Liabilities + Equity).

### 3.3 Could Have (Phase 3)
* **Investment Portfolio Sub-Ledger**:
  * Track holdings (Pag-IBIG MP2, COL Financial, One Metro Sec, Crypto).
  * Record capital invested, dividend yields, realized gains/losses, and withdrawals.
* **12-Month Annual Overview**:
  * Consolidated year-at-a-glance dashboard replacing Google Sheets `=IMPORTRANGE` links.

### 3.4 Won't Have Now (Out of Scope for Initial Launch)
* Automated bank API scraping (Plaid/Brankas).
* Direct BIR/tax form PDF generation.
* Real-time automated crypto price tickers.

---

## 4. Professional Data Modeling & Schema Design

### 4.1 Entity-Relationship Diagram (ERD)

```mermaid
erDiagram
    USERS ||--o{ ACCOUNTS : owns
    USERS ||--o{ CATEGORIES : owns
    USERS ||--o{ CONTACTS : manages
    USERS ||--o{ TRANSACTIONS : owns
    USERS ||--o{ DEBT_RECORDS : tracks
    USERS ||--o{ JOURNAL_ENTRIES : records

    CONTACTS ||--o{ DEBT_RECORDS : owes_or_owed
    TRANSACTIONS ||--o{ DEBT_RECORDS : generates
    TRANSACTIONS ||--o{ JOURNAL_ENTRIES : generates

    USERS {
        string uid PK
        string email
        string defaultCurrency "PHP"
        timestamp createdAt
    }

    ACCOUNTS {
        string id PK
        string userId FK
        string name "e.g. BPI Payroll, GCash, UnionBank CC"
        string class "asset | liability | equity"
        string type "bank | wallet | cash | credit"
        number balance
        string color
    }

    CATEGORIES {
        string id PK
        string userId FK
        string name "e.g. Food & Dining, Rent, Salary"
        string class "revenue | expense"
        string type "income | expense"
        string icon
        string color
    }

    CONTACTS {
        string id PK
        string userId FK
        string name "e.g. Marven Manzano"
        string email
        string phone
        number currentBalance "Positive = they owe you; Negative = you owe them"
        timestamp createdAt
    }

    DEBT_RECORDS {
        string id PK
        string userId FK
        string contactId FK
        string transactionId FK
        string type "receivable | payable"
        number amount
        string status "pending | partial | settled"
        string notes "e.g. Staycation share, Parking"
        timestamp dueDate
        timestamp createdAt
    }

    TRANSACTIONS {
        string id PK
        string userId FK
        string type "expense | income | transfer"
        number amount
        string categoryId FK
        string accountId FK
        string toAccountId FK "For transfers"
        string merchant
        string receiptUrl
        string note
        json itemizedBreakdown
        timestamp date
        timestamp createdAt
    }

    JOURNAL_ENTRIES {
        string id PK
        string userId FK
        string transactionId FK
        timestamp date
        string debitAccountId FK
        string creditAccountId FK
        number amount
        string memo
    }
```

### 4.2 Core Mathematical Invariants
Every financial transaction processed by the system must satisfy these mathematical guarantees:

1. **The Double-Entry Invariant**:
   For every financial mutation, debits must equal credits:
   $$\sum \text{Debits} - \sum \text{Credits} \equiv 0$$

2. **The Proportional Bill-Splitting Invariant**:
   When splitting receipts with tax/service fees, the Scaling Factor $k$ guarantees cent-level accuracy:
   $$k = \frac{\text{Receipt Grand Total}}{\text{Raw Items Subtotal}}$$
   $$\text{User's Share} = \sum_{i \in \text{Selected}} \text{round}(\text{price}_i \times k, 2)$$
   $$\text{Receivables Total} = \sum_{j \in \text{Friends}} \text{round}(\text{price}_j \times k, 2)$$
   $$\text{User's Share} + \text{Receivables Total} \equiv \text{Receipt Grand Total}$$

3. **The Balance Sheet Invariant**:
   $$\text{Total Assets} \equiv \text{Total Liabilities} + \text{Total Equity}$$

---

## 5. Software Engineering Discipline (Matt Pocock Skills Integration)

To ensure code quality, maintainability, and test reliability, all ongoing development strictly adopts **Matt Pocock's SWE workflow** (installed globally at `~/.agents/skills/`):

1. **Alignment & Grilling (`/grill-me`, `/grill-with-docs`)**:
   Before writing implementation code for a new module, we grill edge cases, user assumptions, and failure modes against the documentation.
2. **Spec-Driven Development (`/to-spec`)**:
   Features are designed and reviewed in written specs before implementation starts.
3. **Atomic Tickets (`/to-tickets`)**:
   Complex epics are split into small, independently verifiable tasks (1–2 files at a time).
4. **Test-Driven Development (`/tdd`, `/implement`)**:
   Financial calculations (double-entry balancing, debt amortization, proration) must have automated tests written *first* (Red), followed by implementation (Green) and refactoring.
5. **Code Review & Standards (`/code-review`)**:
   Changes are verified against TypeScript strictness and repository standards.

---

## 6. Phased Implementation Roadmap

```mermaid
gantt
    title Master Implementation Roadmap
    dateFormat  YYYY-MM-DD

    section Foundation & OCR (Complete)
    Initial Architecture & Setup       :done, f1, 2026-09-01, 3d
    Gemini 3.8 OCR & MCP Server        :done, f2, after f1, 3d
    Interactive Receipt Scanner        :done, f3, after f2, 3d

    section Phase 1: Debt Tracker & Contacts (In Progress)
    Contacts & Debt Data Models        :active, p1_1, 2026-09-10, 2d
    Receipt Scanner Contact Assignment :p1_2, after p1_1, 2d
    Debt Tracker UI & Repayments       :p1_3, after p1_2, 3d
    Credit Card Liability Integration  :p1_4, after p1_3, 2d

    section Phase 2: Monthly Cycles & Statements
    Month-End Closing & Period Filters :p2_1, after p1_4, 3d
    Income Statement & Balance Sheet   :p2_2, after p2_1, 3d

    section Phase 3: Investments & Annual Overview
    Investment Portfolio Sub-Ledger    :p3_1, after p2_2, 4d
    12-Month Year Overview Dashboard   :p3_2, after p3_1, 3d
```
