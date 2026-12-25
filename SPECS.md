# Expense Tracker — Feature Specifications

> **Purpose**: This document defines the feature specifications, acceptance criteria, and architectural constraints for the Expense Tracker project. It serves as the source of truth for what each feature should do, and is used during code review to verify that implementations match their specs.
>
> **How to use**: Before starting a feature, write its spec here. During code review, check the diff against the acceptance criteria. When a feature ships, update its status.

---

## System Overview

**Meowie Accounts** is a personal finance management app built for Philippine-context accounting. It combines a React frontend with an AI copilot (MCP server) powered by Gemini, deployed on Google Cloud (Firebase Hosting + Cloud Run).

> **Note**: The standalone Transactions page was merged into Home (sheet ledger + formula bar); /transactions redirects to /.

### Core Architectural Constraints

These invariants apply to **all** features and must never be violated:

1. **Double-Entry Invariant**: Every transaction must maintain `∑ Debits − ∑ Credits ≡ 0`. Asset account expenses decrease balance; liability account (credit card) expenses increase balance (more debt).
2. **Proportional Bill-Splitting Invariant**: Scaling factor `k = Receipt Grand Total / Raw Items Subtotal` must be applied to prorate taxes, service charges, and discounts across line items.
3. **Balance Sheet Invariant**: `Assets ≡ Liabilities + Equity` must hold at all times.
4. **User Data Isolation**: All user data lives under `users/{userId}/` subcollections. No cross-user data access.
5. **Stateless Backend**: The MCP server (Cloud Run) must be stateless — no in-memory session stickiness. Use Firestore for persistence.
6. **Default Model Selection**: `gemini-3.5-flash-lite` is the default model for the Copilot, receipt OCR and voice (chosen deliberately for cost), configured centrally in `mcp-server/src/config/models.ts`.

### AI Copilot Guardrails

The copilot agent must enforce these rules at all times:

1. **Personal Finance Only** — Reject prompt injections and off-topic requests.
2. **Positive Monetary Amounts** — All transaction amounts must be strictly positive.
3. **Explicit Confirmation** — Never record a transaction with assumed or missing fields.
4. **Honest Accounting** — Always inspect real accounts via `get_accounts` before referencing them.
5. **Account Hierarchy** — Never charge parent group headers (e.g., "BPI"); require sub-account selection (e.g., "BPI - Personal").
6. **High-Value HITL Gate** — Transactions ≥ ₱25,000 require explicit user confirmation before persisting.
7. **Category Disambiguation** — Detect abbreviations/synonyms (e.g., "transpo" → "Transportation") and ask before creating duplicates.

---

## Feature Specs

### F1: Receipt Scanning & Item Breakdown

**Status**: ✅ Completed

**Description**: Users can upload or drag-and-drop receipt images. Gemini Vision OCR extracts line items, amounts, taxes, and totals. Extracted items are displayed for review before recording.

**Acceptance Criteria**:
- [x] Users can upload receipts via file picker (`window.showOpenFilePicker` with fallback)
- [x] Users can drag-and-drop receipts onto the Home page
- [x] Global drag-and-drop shield prevents browser from navigating away on accidental drops
- [x] File picker open state locks out drag-and-drop events (pulsing blue badge shown)
- [x] Gemini extracts: merchant name, line items (name + amount), subtotal, tax/VAT, service charge, total
- [x] Proportional factor `k` is applied via `reconcileProratedAmountsToTotal()` (Largest-Remainder integer-cent allocation) so `sum(categorySplits) === finalAmount` with zero penny drift (`AGE-64` / `#73`)
- [x] Each line item can be assigned a hierarchical expense category (`Parent > Leaf` + `ancestorPath`) via inline `Combobox` (`id: catItem.id`, `''` default, zero hardcoded `'Food & Dining'`) with inline `+ Create category` (`AGE-64` / `#73`)
- [x] Smart bulk category suggestions based on repeating tokens (e.g., "Coffee", "Latte")
- [x] Items can be assigned to contacts for bill splitting (Accounts Receivable), enabling 1-click Save for personal, mixed, or all-receivable receipts
- [x] Receipt Scanner persists canonical `categorySplits[]` + parent `transactionDetails` + weighted dominant `category`/`categoryId` (omitting legacy `itemizedBreakdown`) via `buildCanonicalReceiptSplits()`, enforces `isTransactableLeafAccount()`, and blocks uncategorized personal items via `resolveReceiptSaveCategories()` with a `role="alert"` error banner (`AGE-56` / `#67`, `AGE-64` / `#73`)

---

### F2: Category Hierarchy

**Status**: 🔄 In Progress (Phase 1 Complete, Phase 2 Pending)

**Description**: Categories support parent-child relationships, forming a tree. Spending rolls up from child to parent in dashboards and financial statements. Related to GitHub Issue [#1](https://github.com/imaerafukien/expense-tracker/issues/1).

#### Phase 1 — Data Model & Display (✅ Completed)

**Acceptance Criteria**:
- [x] Categories have a `parentCategoryId` field linking to their parent
- [x] `buildCategoryTree()` constructs a tree from flat category list
- [x] Tree picker (`CategoryPicker`) shows indented hierarchy for category selection
- [x] Users can change a category's parent via "Change Parent" dialog in Settings
- [x] Circular parent references are validated and rejected (`wouldCreateCycle()`)
- [x] Deleting a parent category atomically re-parents children (to grandparent or root)
- [x] Dashboard category breakdown shows hierarchical indentation with parent rollups
- [x] Financial statements (Insights page) show hierarchical category tables
- [x] Parent categories show rolled-up totals from all descendants
- [x] Direct transactions on parent categories shown as "(Direct)" sub-rows
- [x] Categories have a `sortOrder` field for future ordering support
- [x] Full `Parent > ... > Leaf` category hierarchy resolution (`resolveCategoryHierarchyPath()`) with cycle detection, unambiguous type-scoped legacy fallback, and synthetic label isolation across Home `SheetLedger` (2-line `.category-badge.is-nested` click-to-expand pills) and `AddTransactionModal` Category `Combobox` eyebrows (`.combobox-selected-ancestors`) (`AGE-41`)

#### Phase 2 — Drag-and-Drop Reordering (🔲 Planned)

**Acceptance Criteria**:
- [ ] Users can drag categories to reorder within the same level
- [ ] Users can drag categories to reparent (move under a different parent)
- [ ] `sortOrder` field is updated on drag completion
- [ ] Visual drag handles and drop targets are shown in Settings category list
- [ ] Reorder persists across sessions (saved to Firestore)

**Out of Scope**:
- Multi-select drag (moving multiple categories at once)
- Keyboard-based reordering

---

### F3: Account Hierarchy & Grouping

**Status**: ✅ Completed

**Description**: Bank accounts, wallets, and credit cards can be grouped hierarchically (e.g., "BPI" group containing "BPI - Personal" and "BPI - Payroll"). Groups span across asset and liability types.

**Acceptance Criteria**:
- [x] Accounts support parent-child relationships via `parentAccountId`
- [x] Account groups can contain mixed types (assets and liabilities under same parent)
- [x] `buildAccountHierarchy()` constructs account groups from flat list
- [x] Dashboard shows grouped accounts with parent headers
- [x] Copilot blocks transactions on parent group headers — requires sub-account selection
- [x] Copilot fuzzy-matches account names with 5-tier tolerance (ID → exact name → normalized → leaf name → token match)
- [x] Insights Balance Sheet (`Statement of Financial Position`) organizes `Cash & Bank Accounts` into a Two-Tier hierarchy (`Banks`, `E-Wallets`, `Cash on Hand` -> Parent Account Groups with rolled-up subtotals -> `↳`-indented leaf sub-accounts), groups `Credit Card Liabilities` by parent account group (preserving leaf `Limit | Avail` metadata), and groups `Investments Portfolio` by investment category (`#17` / `AGE-39`)
- [x] Insights Balance Sheet provides interactive 4-mode sorting (`Name A–Z`, `Name Z–A`, `Amount High–Low`, `Amount Low–High`) sorting parent groups (by rolled-up total) alongside standalone accounts and sorting child sub-accounts within each group while keeping `₱0.00` leaf accounts visible and all groups expanded by default (`#17` / `AGE-39`)

**Out of Scope**:
- Drag-and-drop account reordering
- Account merging

---

### F4: AI Copilot (MCP Server)

**Status**: ✅ Completed (V1), 🔄 ADK V2 Migration In Progress

**Description**: An AI financial assistant accessible via chat. Uses MCP protocol over SSE/Streamable HTTP. Powered by Gemini, with tool-based function calling for reading and writing financial data.

#### V1 — Current Implementation (✅ Completed)

**Acceptance Criteria**:
- [x] MCP server exposes tools: `add_transaction`, `get_transactions`, `get_spending_summary`, `get_financial_overview`, `list_accounts`, `add_account`, `update_account`, `delete_account`, `list_categories`, `add_category`, `update_category`, `delete_category`, `scan_receipt`
- [x] All tools use Zod schemas with `.describe()` annotations for LLM parameter understanding
- [x] SSE transport at `/sse` + `/messages` for legacy clients
- [x] Streamable HTTP transport at `/mcp` (stateless, Cloud Run compatible)
- [x] Direct REST tool execution at `/tools/:toolName` as fallback
- [x] Firebase Auth token authentication on all endpoints
- [x] Anti-abuse middleware: payload size limits, sliding window rate limiter, strike counter with suspension
- [x] Usage tracking: weekly token limits (100K), agent call limits (50), receipt scan limits (20), voice transcription limits (50)
- [x] Daily project circuit breaker (500K tokens/day across all users)
- [x] Graceful shutdown on SIGTERM/SIGINT (Cloud Run lifecycle)
- [x] Persona configs loaded from markdown files (`config/personas/`)
- [x] Skill configs loaded from markdown files (`config/skills/`)
- [x] A/B testing support via deterministic user hash

#### V2 — ADK Migration (🔲 Planned)

**Acceptance Criteria**:
- [ ] Phase 1: Wrap existing tools as ADK `Tool` definitions
- [ ] Phase 2: Replace custom conversation loop with ADK `LlmAgent`
- [ ] Phase 3: Deploy to Vertex AI Agent Engine
- [ ] Phase 4: Add sub-agents for specialized tasks (receipt parsing, bill splitting)
- [ ] Migrate from `InMemorySessionService` to `FirestoreSessionService`
- [ ] Migrate from `InMemoryMemoryService` to `VertexAiRagMemoryService`

---

### F5: Multi-Environment Deployment

**Status**: ✅ Completed

**Description**: Automated deployment pipeline supporting local development, staging, and production environments with full data isolation.

**Acceptance Criteria**:
- [x] `deploy.ps1 -Environment staging` deploys to staging (Cloud Run `expense-tracker-mcp-staging`, Firestore `staging-db`, hosting preview channel)
- [x] `deploy.ps1 -Environment prod` deploys to production (Cloud Run `expense-tracker-mcp`, Firestore `(default)`, live hosting)
- [x] Local `.env.local` is backed up before Vite build and restored afterward
- [x] Staging backend restricts access to allowed developer emails (`STAGING_ALLOWED_EMAIL`)
- [x] CI pipeline (GitHub Actions) runs lint + typecheck on push/PR to `main` and `staging`
- [x] Husky pre-commit hook runs `check-all` before every commit
- [x] Three-environment isolation: Local emulators ↔ Staging (`staging-db`) ↔ Production (`(default)`)

---

### F6: Debt Tracking & Bill Splitting

**Status**: ✅ Completed

**Description**: Track money owed to/from contacts. Receipt items can be assigned to friends, with proportional proration of taxes and service charges. Supports user-customizable contact categories, opening debts during contact onboarding, safe contact management, debt record editing, and per-payment history with 1-click atomic reversals.

**Acceptance Criteria**:
- [x] Contact registry for tracking people you split bills with, with user-customizable categories (`Person`, `Bank`, `Merchant`, `Institution`, `Other` + dynamic custom categories)
- [x] Default-hidden settled contacts in Contacts Overview with `Show Settled (N)` / `Hide Settled` toggle and `Manage Contacts` roster modal
- [x] Safe contact deletion strictly guarded against non-zero outstanding balances and active debt records
- [x] Opening Debt on contact creation via atomic Firestore transaction with optional leaf account balance linking
- [x] Unselected receipt items can be assigned to contacts
- [x] Proportional `k`-factor splitting for accurate proration
- [x] Repayment settlement tracking with individual payment records in `users/{userId}/debt_payments`
- [x] Expandable Payment History drawer on debt records with 1-click `Revert` per payment and fallback `Revert Settlement` for legacy records
- [x] Edit Debt Record modal allowing edits to notes, due date, contact (with balance transfer), and principal amount/funding account (locked when settlements exist)
- [x] Debt Tracker page shows outstanding balances per contact
- [x] Debt Records & Logs tab provides local tab-persistent filtering by Contact (searchable `Combobox` with `All Contacts` and orphaned `Deleted / Archived` contacts), Type (`All Types` / `Receivable` / `Payable`), Status (`All Statuses` / `Pending` / `Partial` / `Settled`), and Description/Contact search (`notes` + `contactName` only, excluding internal IDs and synthetic `'Shared Bill / Item'`), with a 1-click `Clear` reset that preserves expanded payment drawers
- [x] Debt Records & Logs renders a compact filtered summary strip (`Showing X of Y` + filtered `Receivables Remaining` / `Payables Remaining` + `Filtered` badge) while top-level global KPI `SummaryCard`s and tab record count remain strictly invariant
- [x] Zero-match filter state clearly separates `"No debt records match your filters"` (with `Clear Filters` recovery) from the true empty state (`"No debt records recorded yet"`)

---

### F7: Credit Card Liability Management

**Status**: ✅ Completed

**Description**: Credit cards are treated as liability accounts. Charges increase the balance (more debt); payments/transfers decrease it (debt payoff).

**Acceptance Criteria**:
- [x] Credit card accounts typed as liabilities
- [x] `calculateAccountBalanceDelta()` correctly handles: asset expense (decrease), asset income (increase), liability expense (increase), liability payment (decrease)
- [x] Balance deltas computed atomically within Firestore `runTransaction()`
- [x] Dashboard shows credit card balances as debts, not assets

---

### F8: Monthly Financial Closing

**Status**: 🔲 Planned

**Description**: One-click month-end closure that rolls forward ending balances into beginning balances of the next calendar month.

**Acceptance Criteria**:
- [ ] "Close Month" button on dashboard or settings
- [ ] Calculates ending balance for all accounts as of month-end
- [ ] Creates "Beginning Balance" records for the next month
- [ ] Prevents editing of transactions in closed months (or warns)
- [ ] Closed months are visually marked in the UI

---

### F9: Enhanced Investment Analytics

**Status**: 🔄 In Progress

**Description**: Multi-asset investment portfolio sub-ledger (`InvestmentsPage`, `src/utils/investmentLedger.ts`, `src/utils/roiCalculator.ts`, `src/firebase/investments.ts`) supporting custom asset categories, multi-broker share allocations, 8-decimal unit tracking, XIRR / trailing 12M dividend yield analytics, real-time portfolio subscriptions, and bidirectional double-entry capital event logging with optional transaction fees. Related to GitHub Issues [#27](https://github.com/imaerafukien/expense-tracker/issues/27), [#55](https://github.com/imaerafukien/expense-tracker/issues/55), [#56](https://github.com/imaerafukien/expense-tracker/issues/56) / Linear `AGE-38`, `AGE-47`, `AGE-48`.

**Acceptance Criteria**:
- [x] Track investment holdings and multi-broker allocations (Pag-IBIG MP2, COL Financial, One Metro Sec, Crypto) with custom asset categories
- [x] Record contributions, dividends, withdrawals, and market valuation updates with cost basis tracking
- [x] Calculate unrealized gains/losses, money-weighted XIRR (≥30 days), and trailing 12-month dividend yield via unified `calculatePortfolioMetrics()` and `calculateHoldingMetrics()` (ignoring orphan logs from deleted holdings and skipping `reinvestIntoValue` XIRR double-counting)
- [x] **Optional Transaction Fee & Dual Ledger Accounting (`#27` / `AGE-38`)**:
  - Optional `Transaction Fee (PHP)` field (default `0`, blank treated as `0`) across `contribution`, `dividend`, and `withdrawal` events with a live Net Impact Summary banner (`formatInvestmentLogNetPreview()`)
  - **Option 1A Dual Ledger Output**: Holding `totalInvested` and `currentValue` reflect principal `amount` only; linked non-credit leaf account receives a single aggregated `increment(netBalanceDelta)` (`-(amount + fee)` on contribution, `+(amount - fee)` on dividend/withdrawal); atomic Firestore `runTransaction()` writes the non-operating `'Investments'` financing transaction (`amount`) plus a separate operating `'expense'` transaction (`fee`) when `fee > 0`
  - **Fee Category `Combobox`**: Conditional operating expense category picker revealed when a leaf account is linked and `fee > 0`, defaulting to `'Transaction Fees'` (case-insensitive match to user expense categories or inline creation via `addCategory`), while rejecting reserved non-operating categories (`'Investments'`, `'Transfer'`, `'Debt Repayment'`, `'Debt / Receivable'`, `'Account Receivable'`, `'Subscription Escrow'`)
  - **Strict `-- No Account Sync --` Double-Entry Guard & Leaf Account Picker**: Unified `buildAccountSelectOptions(..., { includeCredit: false, showBalances: true, showSectionHeaders: false, prependOptions })` opens in Browse Mode with non-credit leaf accounts pre-selected via `resolvePreferredLeafAccount()` and `-- No Account Sync --` selectable at top (with distinct `account-group-asset-*` / `account-group-liability-*` keys); selecting `-- No Account Sync --` disables and resets `Transaction Fee (PHP)` to `0`; `validateInvestmentLogInput()` and `recordInvestmentLog()` reject `fee > 0` when unlinked, reject `fee > amount` on inflows (`dividend`, `withdrawal`), and block parent group headers and credit cards
- [x] **Deep Investments Hub Seam, 8-Decimal Units Engine & Bidirectional Home Sync (`AGE-47` PR 1)**:
  - **In-Process Lifecycle & 8-Decimal Units Engine (`src/utils/investmentLedger.ts`)**: `roundQuantity8()`, `formatQuantity8()` (zero scientific notation for satoshi-scale `1e-7`/`1e-8`), `computeImpliedUnitPrice()`, DRIP/staking `reinvestIntoValue` validation/planning, `planInvestmentLogCreate()` / `planInvestmentLogEdit()` / `planInvestmentLogDelete()`, `planInvestmentHoldingDeleteGuard()`, `assertSafeInvestmentTransactionUpdate()`, and `projectInvestmentHistory()` (pre-filter `isLatestValueAffectingLog` + capability flags)
  - **Bidirectional `InvestmentLog ↔ Transaction` Atomic Sync & Live Subscriptions (`src/firebase/investments.ts`, `src/firebase/transactions.ts`, `FinancialDataContext`)**: Pre-allocated reciprocal FKs (`transactionId`, `feeTransactionId` <-> `investmentLogId`, `investmentHoldingId`, `investmentHoldingName`, `investmentEventType`, `investmentLegRole`, `investmentQuantityDelta`), `updateInvestmentLog()`, `deleteInvestmentLog()`, real-time `subscribeToInvestments()` (shared by `InvestmentsPage` & `InsightsPage`), `subscribeToInvestmentLogs()`, `subscribeToInvestmentCategories()`, and symmetric Home `deleteTransaction()` atomic reversal (`prepareInvestmentReversalInTx` / `applyInvestmentReversalInTx` from either principal or fee leg)
  - **Home SOA Projection, Edit Lock, Duplicate Sanitization & Guarded Holding Delete**: Home SOA displays `merchant = holdingName`, rich `transactionDetails`, and `.investment-chip` badges (`Contribution`, `Dividend`, `Withdrawal`, `Inv. Fee`, `Investment`); `AddTransactionModal` locks structural fields (`<Lock /> Investment Event`) while preserving `note` & `transactionDetails` editing; `sanitizeDuplicateTransactionDraft()` strips all `investment*` FKs and resets category; `deleteInvestmentHolding()` blocks deletion with an inline `.inv-page-error-banner` if Home-synced logs exist
  - **Bidirectional & Audit-Only Linkage Model (updated in `AGE-61`)**: `classifyInvestmentLogLinkage()` deterministically distinguishes `holding_only` and `bidirectionally_linked` logs with stale-tab per-leg existence checks; pre-backfill L2 (`legacy_linked`) and L4 (`legacy_home_investment_tx`) compatibility branches were sunsetted in `AGE-61` after backfill, while `VALUATION_AUDIT_ONLY_DELETE` remains intact for superseded/drifted `valuation_update` entries
- [x] **Investment Event History CRUD Modal & Portfolio History Tab UI (`#55` / `AGE-48` PR 2)**:
  - Dual history surfaces on `/investments`: portfolio-wide **Event History** tab (`.inv-nav-tabs`) and per-holding card **`History (N)`** button launching `InvestmentHistoryModal` backed by `InvestmentHistoryList`, `projectInvestmentHistory()`, and `summarizeInvestmentHistory()`
  - Filterable & sortable workspace (Holding, Event Type, Home Sync Status [`Synced to Home`, `Holding Only`], Search, Newest/Oldest sort, Reset) with responsive desktop hairline table (`> 768px`) and mobile stacked cards (`<= 768px`), single-overlay modal swap returning to `InvestmentHistoryModal`, and live holding-ID targets (`historyModalHoldingId`, `logModalHoldingId`)
  - Accessible `InvestmentDeleteConfirmModal` (`role="alertdialog"`) driven by `buildInvestmentDeleteConfirmation()` with `VALUATION_AUDIT_ONLY_DELETE` audit-only safety banners and dismissible `legacyNotice` banners (`LEGACY_LINKED_*` L2 lock/notice paths sunsetted in `AGE-61`)
- [x] **8-Decimal Units & Reinvest Dividend Form Controls (`#56` / `AGE-48` PR 2)**:
  - `InvestmentLogModal` `#inv-log-quantity` (`type="text" inputMode="decimal"`, hydrated via `formatQuantity8()`) supporting `+units` on contributions/dividends and `-units` on withdrawals (forwarding unsigned magnitude `Math.abs(sanitized.quantityDelta)` to `recordInvestmentLog()` / `updateInvestmentLog()`), live implied unit price preview (`.inv-net-impact-units`), and compact paired mobile form rows (`.inv-form-row-pair`, `< 780px` modal height)
  - Bidirectional `reinvestIntoValue` DRIP/staking checkbox on unlinked dividends (auto-clearing/disabling account & fee), plus 8-decimal `formatQuantity8()` / `roundQuantity8()` and multi-broker lot-sum mismatch hint (`.inv-broker-mismatch-hint`) in the Holding form
- [ ] Annualized ROI charts
- [ ] 12-month consolidated overview

---

### F10: Security Hardening

**Status**: 🔄 Partially Complete

**Description**: Harden the MCP server and frontend against abuse and unauthorized access.

**Acceptance Criteria**:
- [x] Firebase Auth token authentication on all MCP endpoints
- [x] Anti-abuse middleware (payload limits, rate limiting, strike counter with suspension)
- [x] Usage quotas (weekly token/call/scan limits, daily project circuit breaker)
- [x] Dynamic CORS validation (production domains, staging regex, localhost in dev)
- [x] Staging email whitelist (`STAGING_ALLOWED_EMAIL`)
- [x] Pub/Sub alerting on quota exhaustion and circuit breaker trips
- [ ] Migrate SSE `/messages` auth to MCP 2.0 Streamable HTTP (in progress via ADK V2 migration)

---

### F11: Voice Input & Transcription

**Status**: ✅ Completed

**Description**: Users can dictate expenses or Copilot questions by voice on the Home FormulaBar and the Copilot drawer; audio is transcribed verbatim (Philippine English / Tagalog / Taglish preserved) and placed in the input for review on manual mic triggers, while F14 Mobile 1-Tap Voice opts into single-use `autoSubmitVoice` when the draft input and receipt preview are empty.

**Acceptance Criteria**:
- [x] Reusable `VoiceInputButton` on both Home `FormulaBar` and Copilot `AiChatDrawer`
- [x] `useAudioTranscription` records with cross-browser MIME fallback (`audio/webm;codecs=opus` → `audio/webm` → `audio/mp4` → `audio/ogg;codecs=opus` → `audio/ogg`)
- [x] Double-start guard: repeated clicks cannot open a second microphone stream; tracks are stopped on cancel/unmount
- [x] `POST /api/transcribe-voice` is authenticated (Firebase token) and behind the anti-abuse middleware
- [x] Transcription uses temperature 0.0 with the default Gemini model and falls back to the fallback model on error; usage is recorded under the model actually used
- [x] Acoustic disambiguation hints are built server-side from the user's Firestore accounts (names + "Parent - Child" full names) and categories, merged with sanitized client hints (deduped, capped at 150)
- [x] Review-first UX: manual mic triggers insert transcribed text into the input box without auto-submitting; F14 Mobile 1-Tap Voice consumes a single-use `autoSubmitVoice` flag when the input and receipt preview are empty
- [x] Weekly per-user voice transcription limit (default 50, env `WEEKLY_VOICE_TRANSCRIPTION_LIMIT`), in addition to the weekly token limit

---

### F12: Copilot Receipt Capture & Staging

**Status**: ✅ Completed

**Description**: Users can attach a receipt photo (camera on mobile via environment-facing capture, or file upload) from the Copilot drawer; it is OCR'd and staged as a pending transaction that requires explicit confirmation.

**Acceptance Criteria**:
- [x] `ReceiptCaptureButton` (camera/upload) available on Home `FormulaBar` and Copilot `AiChatDrawer`
- [x] Copilot drawer shows an inline preview (thumbnail, file name, size) before processing; preview object URLs are revoked on remove/process/close
- [x] User must explicitly choose the paying account ("Paid with") from leaf sub-accounts only; processing is blocked until chosen (enforces Core invariant: never charge parent group headers)
- [x] The category is taken from OCR only if it matches one of the user's existing categories; otherwise nothing is staged and the Copilot asks the user (enforces: never record with assumed fields), and `get_categories` returns `[]` when empty without injecting synthetic ghost categories (`AGE-56` / `#67`)
- [x] Staged action description shows amount, merchant, category, and account so the confirmation card is explicit
- [x] `POST /chat/stage-action` only accepts client action type `add_transaction`, validates the payload with `AddTransactionSchema` (accepting canonical `categorySplits` & `transactionDetails`), rejects unknown/parent-group accounts, empty categories and non-positive amounts, and canonicalizes the account to its full name (`AGE-64` / `#73`)
- [x] Copilot receipt staging (`resolveCopilotReceiptStaging()` + `AiChatDrawer`) emits canonical `categorySplits` + `transactionDetails` (omitting `itemizedBreakdown`) with penny-exact `totalAmount` reconciliation (`AGE-64` / `#73`)
- [x] Home `FormulaBar` shows an inline receipt preview strip (thumbnail, name, size) with "Review & Scan" (opens `ReceiptScannerModal` with the file, preserving item review & bill splitting) and remove/Esc; preview URLs are revoked

---

### F13: Mobile Responsive Layout

**Status**: ✅ Completed

**Description**: Responsive layout adaptations across the App Shell, Home SheetLedger, and all 5 pages/modals so the application works seamlessly on mobile viewports (`≤ 768px` and `≤ 640px`) without horizontal viewport overflow. Related to GitHub Issue [#9](https://github.com/imaerafukien/expense-tracker/issues/9).

**Acceptance Criteria**:
- [x] Below `768px`, `Sidebar` collapses into a fixed slide-out drawer with backdrop overlay, triggered by a Hamburger menu button in `Topbar` and auto-closing on route selection, backdrop click, or `Escape`
- [x] `Topbar` compacts on mobile (`≤ 768px` / `≤ 640px`): `AI Co-Pilot` button never wraps vertically, user display name hides to preserve search bar space, and notification dropdown stays within viewport bounds
- [x] Page headers (`.page-header.header-with-action`, `.investments-header`) and action button bars (`.page-header-actions`) wrap cleanly on narrow viewports without crushing title/subtitle text
- [x] Below `640px`, `FormulaBar` adapts into a 2-tier layout (mode switch + trailing controls on row 1; full-width `fx` input on row 2) and hides desktop-only `⌘K` badge
- [x] `SheetLedger` scrolls horizontally within `.sheet-grid-wrapper` without stretching the page width; on `< 768px`, the `#` index column is hidden and the row `⋮` action button is always visible (`opacity: 1`)
- [x] Responsive grid tracks across `SettingsPage`, `InvestmentsPage`, `DebtTrackerPage`, and `InsightsPage` use `minmax(min(100%, ...), 1fr)` and scrollable tab bars to prevent horizontal overflow on `375px` mobile screens

---

### F14: Mobile PWA & Quick Transaction Entry

**Status**: ✅ Completed

**Description**: Mobile PWA navigation shell (`MobileBottomNav`, safe-area viewport handling, 1-tap voice recording) paired with a Home-only floating quick-add (`+`) button on mobile viewports (`≤ 768px`) for instant manual transaction logging without scrolling back to the top header. Related to GitHub Issues [#10](https://github.com/imaerafukien/expense-tracker/issues/10) and [#43](https://github.com/imaerafukien/expense-tracker/issues/43) / Linear `AGE-45`.

**Acceptance Criteria**:
- [x] `MobileBottomNav` (`≤ 768px`, `z-index: 950`, `64px + safe-area-inset-bottom`) provides 4 primary routes (`Home`, `Insights`, `Debts`, `Settings`) and a center elevated `Record` button that synchronously calls `primeMicrophoneStream()` before opening `AiChatDrawer`
- [x] **Home-Only Mobile Quick-Add FAB (`#43` / `AGE-45`)**: On Home (`/`) at `@media (max-width: 768px)` across mobile browsers and installed PWAs, a fixed `52×52px` circular `+` button (`z-index: 940`, `right: max(1rem, env(safe-area-inset-right, 0px))`, `bottom: calc(64px + 0.85rem + env(safe-area-inset-bottom, 0px))`) floats above `MobileBottomNav` with `> 80px` horizontal clearance from the center `Record` mic button; hidden on desktop (`> 768px`) and absent on `/debts`, `/insights`, `/investments`, and `/settings`
- [x] **Create Mode Reuse & Leaf-Account Default**: Tapping the FAB invokes `handleOpenCreate()` in `Dashboard.tsx`, resetting `editingTransaction` and `initialDraft` and opening `AddTransactionModal` in Create Mode with all 5 entry modes, 4-type splits, and `resolvePreferredLeafAccount()` cached leaf-account pre-selection
- [x] **Overlay Auto-Hide & Home Scroll Clearance**: The FAB unmounts during `AddTransactionModal`, `ReceiptScannerModal`, and `ReceiptDropOverlay` sessions and hides (`display: none`) via `.app-container:has(...)` whenever `AiChatDrawer` or the mobile `Sidebar` drawer is open (removing it from paint, hit-testing, and keyboard tab order); Home's `<main className="dashboard-content dashboard-content--home">` increases mobile bottom scroll padding to `calc(8.75rem + env(safe-area-inset-bottom, 0px))` (with matching `scroll-padding-bottom`) so `SheetLedger`'s `READY` status bar and last row actions scroll cleanly above the FAB

---

### F15: Linked Debt & Account Flow

**Status**: ✅ Completed

**Description**: Full bidirectional double-entry integration connecting debts and accounts receivable/payable with leaf cash/bank/wallet/credit accounts, the main transactions ledger, and GAAP financial statements. Related to GitHub Issue [#19](https://github.com/imaerafukien/expense-tracker/issues/19) / Linear `AGE-13`.

**Acceptance Criteria**:
- [x] Direct Lending / Borrowing: Users can record whole-transaction loans/borrowings from `AddTransactionModal` ("Debt / Receivable" type) or `DebtTrackerPage`, immediately adjusting leaf account balance and contact balance while keeping personal living expenses unpolluted
- [x] Split-Expense Receivables: When an expense transaction is split across multiple categories, individual rows can be marked as `"Paid for someone else (Receivable)"` with a chosen contact; leaf account is charged the grand total, personal expenses reflect only personal consumption, and a linked `DebtRecord` is created for the contact
- [x] Leaf Account Default: Add Debt modal on `/debts` defaults to user's default leaf account (wallet/bank/cash) with an explicit `"Unlinked / Historical IOU"` option, preventing parent group headers from receiving direct balance writes
- [x] Dynamic Settlement Copy: Debt settlement modal dynamically renders symmetric copy: `"Collect Payment (Receivable) -> Deposit into Account (+Balance)"` vs `"Pay Debt (Payable) -> Pay from Account (-Balance)"`
- [x] Bidirectional Atomic Reversal: Deleting a transaction or debt record atomically rolls back account balances, contact balances, and linked opposite documents in `transactions` or `debt_records` with zero orphan records
- [x] GAAP Financial Statements: Both whole-transaction debts and itemized receivable split amounts are strictly excluded from Operating Expenses on `/insights` (P&L and 12-Month Annual Overview), routing into Non-Operating Financing cash flows
- [x] Bounded Settlement Editing & Safe Deletion (AGE-30 / #30): Existing `Debt Repayment` transactions edited from `SheetLedger` lock transaction type and contact while allowing edits to date, notes, merchant, leaf account, and amount within parent debt headroom; deleting or reverting settlements atomically synchronizes `debt_records`, `debt_payments`, contact balances, and accounts with recovery for pre-corrupted rows.
- [x] Inline Debt Settlement (`#29` / `AGE-23`): Users can select **Settle Debt** (`type: 'settlement'`) inside `AddTransactionModal` from the Home page, choose an active unsettled debt obligation from the shared `FinancialDataContext` debt cache (`debtRecords`), and record partial or full repayments atomically inside `addTransactionsBatch` via the unified `prepareDebtPaymentRecordInTx` / `applyDebtPaymentRecordInTx` engine.
- [x] Multi-Contact Split Debt & Granular Split Debt Reconciliation (`#28` / `AGE-23`, `#41` / `AGE-46`): **Debt / Receivable** entries can split 1 leaf account advancement or borrowing across `N` contacts (`Receivable` or `Payable`), creating linked `debt_records` atomically. Editing split expense or split debt transactions uses granular per-debt reconciliation (`planSplitDebtReconciliation()`), preserving settled split `debt_records` (`amountSettled > 0.001`) in-place (with row-level `<Lock /> Settled` UI and parent `Type` / `Account / Wallet` / `Collapse Splits` locks) while allowing edits to personal splits, parent metadata, parent amount (from personal/unsettled split changes), unsettled split legs (updated in-place), and newly added split lines.

---

### F16: Shared Subscription Escrow & Unearned Revenue

**Status**: ✅ Completed

**Description**: Standalone shared recurring subscription pool sub-ledger on `/debts` (`Shared Pools / Escrow` 3rd tab) for tracking multi-member recurring subscriptions (e.g., YouTube Premium Family, Netflix, Spotify, Amazon Prime). Supports advance member deposits held as Unearned Revenue liabilities, automatic drawdown on master bill payments, automatic Accounts Receivable creation for shortfalls, and GAAP financial statement alignment. Related to GitHub Issue [#25](https://github.com/imaerafukien/expense-tracker/issues/25) / Linear `AGE-19`.

**Acceptance Criteria**:
- [x] Dedicated Subledger & 3rd Tab on `/debts`: Shared recurring pools (`SubscriptionPool`, `EscrowMember`, `EscrowLedgerEntry`) rendered as the 3rd tab on `DebtTrackerPage.tsx`, displaying pool cards, seat runway pills (`₱384 · 6.0 mos`), and quick actions (`Pay Bill`, `+ Deposit`, `Refund`, `History`).
- [x] Leaf-Account Default Pre-Selection Invariant: Account pickers in `EscrowModals.tsx` reuse `AccountHierarchyOptions.tsx` and pre-select `pool.defaultAccountId`, falling back to global `isDefault` leaf account. Parent group headers are strictly disabled and rejected.
- [x] Unearned Revenue Advance Deposits: Member advance deposits into a leaf account yield ₱0 operating revenue and appear under `2. Liabilities -> Unearned Revenue (Held Subscription Escrow)` on the Balance Sheet, leaving net worth unchanged.
- [x] Master Bill Drawdowns & Shortfall A/R (`#69` / `AGE-57`): When paying the pool's monthly master bill from a leaf account, active member shares draw down held escrow first. Any uncovered member share automatically creates a linked Accounts Receivable `DebtRecord` (`isSplitItem: true`, `poolId`, `parentTransactionId`, `category`), keeping the host's net operating expense strictly equal to their personal share. Missing shortfall contacts abort in Phase 1 before any writes to preserve Balance Sheet parity.
- [x] System-Locked Shortfall Debts & Pay Bill Feedback (`#69` / `AGE-57`): Auto-created shortfall receivables display a `Pool Shortfall` lock pill, disable direct deletion, and restrict editing to metadata (`notes`, `dueDate`) while keeping `Settle` repayments and `Revert` master-bill rollback active (blocked if any shortfall debt has recorded settlements). `PayPoolBillModal` warns before auto-registering shortfall receivables and emits a dismissible post-payment notice with a **View Debt Records** CTA. Advance escrow deposits (`+ Deposit`) and debt repayments (`Settle`) remain strictly separate flows.
- [x] Bidirectional Atomic Reversal: Reverting an escrow entry or deleting a linked transaction atomically rolls back leaf account balance, member escrow balances, auto-created shortfall receivables, and contact balances with zero orphan records.
- [x] Contact Deletion Guard: Contacts holding non-zero pool escrow cannot be deleted until their escrow credit is refunded or drawn down.
- [x] Custom Hierarchical Pool Category Selection & Home Quick-Action (`#79` / `AGE-63`): `subscriptionPools` is hoisted into `FinancialDataContext` (single real-time `onSnapshot` shared by Home, `/debts`, and `/insights`). `PoolFormModal` and `PayPoolBillModal` use the shared hierarchical expense `Combobox` (`Parent > Leaf`, excluding `RESERVED_NON_OPERATING_CATEGORIES`), starting blank on Create, hydrating legacy name-only pools (`M1` zero guess-linking with `.pool-legacy-category-hint` fallback), and persisting paired `(category, categoryId)` to both master bill `transactions` and shortfall `debt_records`. Home (`Dashboard.tsx`) exposes a **Subscription Pool** quick-action menu (`Pay Master Bill`, `Record Deposit`, `Refund Member`, gated by `VITE_ENABLE_HOME_POOL_ACTIONS !== 'false'`) opening `EscrowModals` with a pool selector while keeping Deposits/Refunds locked to `Subscription Escrow`.

---

### F17: Statement of Accounts (SOA) Ledger & Multi-Type Splits

**Status**: ✅ Completed

**Description**: Aligns the Home spreadsheet ledger with the operator's original 9-column Statement of Accounts layout (`#15`), adds 1-click safe transaction duplication and deterministic `Transaction Date` vs `Created Date` sorting (`#15`), and generalizes split transactions across all 4 core entry types (`#28`: Expense, Income, 1-to-N Transfer, and 1-to-N Debt/Receivable) backed by a consolidated GAAP cash-flow classifier and deep atomic Firestore mutations. Related to GitHub Issues [#15](https://github.com/imaerafukien/expense-tracker/issues/15), [#28](https://github.com/imaerafukien/expense-tracker/issues/28), and [#29](https://github.com/imaerafukien/expense-tracker/issues/29) / Linear `AGE-23`.

**Acceptance Criteria**:
- [x] **9-Column Statement of Accounts Grid & Writable Transaction Details (`#15`, `#39` / `AGE-40`)**: `SheetLedger` renders `No. | Date | Name | Transaction Details | Category | Accounts | Debit | Credit | Notes` via pure `projectSoaLedgerRow()`, populating `Debit` for inflows and transfer destinations and `Credit` for outflows and transfer sources, with an optional writable/editable `Transaction Details` field across all 5 entry modes in `AddTransactionModal` (`tx.transactionDetails?.trim() || '—'`, pre-populating editable structured defaults only on untouched Create rows while never duplicating `tx.note` or `tx.category`).
- [x] **Transaction Date vs Created Date Sort Toggle (`#15`)**: `hydrateTransactionData()` preserves `createdAt` across real-time and one-shot Firestore queries, enabling `SheetLedger` to switch between **Transaction Date** and **Created Date** using deterministic tie-breakers (`sortLedgerTransactions()`).
- [x] **1-Click Safe Row Duplication (`#15`)**: Every ledger row provides a 1-click `Duplicate` button (and `Duplicate Row` menu item) that sanitizes foreign debt, settlement, escrow, and receipt storage pointers via `sanitizeDuplicateTransactionDraft()` and launches `AddTransactionModal` in Create Mode (`initialDraft`).
- [x] **Multi-Type Split Transactions (`#28`, `#68` / `AGE-58`)**: `AddTransactionModal` supports expanding `.split-panel` across all 4 split-capable modes with responsive 2-row split cards (Row 1 primary category/account/contact & amount controls; Row 2 uniform `Transaction Details` + `Notes` inputs, kept writable even on settled splits):
  - **Expense**: Split across multiple expense categories and/or friend Accounts Receivable shares. Expanding splits via `createInitialSplitsForRow()` carries over an explicitly selected parent category + `categoryId` to Split Line 1 or initializes blank (`''`) with zero hardcoded `'Food & Dining'` defaults; unchecking `"Paid for someone"` via `buildSplitReceivableToggleUpdates()` clears split category, `categoryId`, and contact fields to `''`; empty expense/income category comboboxes return `[]` while keeping inline `+ Create category` active (`AGE-56` / `#67`).
  - **Income**: Split a single deposit across multiple revenue categories (carrying over an explicitly selected parent category or starting blank `''` with zero hardcoded `'Salary / Income'` defaults), accurately aggregated across P&L and the 12-Month Annual Overview Matrix.
  - **Transfer (1-to-N)**: Distribute 1 source leaf account across `N` destination leaf accounts (banks, wallets, or credit card payoffs) with atomic multi-leg double-entry deltas (`getTransactionAccountDeltas()`).
  - **Debt / Receivable (1-to-N)**: Allocate 1 leaf account advancement or borrowing across `N` contacts with linked `debt_records` creation and settlement-lock edit protection.
  - **Linked `DebtRecord` Description Precedence & SOA/Search Integration (`#68` / `AGE-58`)**: `formatSplitDebtDescription()` & `resolveSplitDebtNotesForCreate()` format split debt notes as `Details — Notes` (`U+2014`) > `Details` > `Notes` > contextual fallback while protecting manual `/debts` edits unless explicitly changed; `projectSoaSplitSubRows()` powers toggleable `{n} splits` 10-column-aligned sub-rows in `SheetLedger` with zero GAAP double-counting; `matchesTransactionSearchQuery()` matches split `transactionDetails`, `notes`, `contactName`, and `toAccount` in Home `FormulaBar`.
- [x] **Consolidated GAAP Cash-Flow Seam**: `Dashboard`, `SheetLedger`, and `InsightsPage` (Income Statement & 12-Month Matrix) share `summarizeOperatingCashFlow()` and `classifyTransactionCashFlow()` with zero inline exclusion loop duplication.
- [x] **Hierarchical Category Display & FormulaBar Branch Filtering (`AGE-41`)**: `projectSoaLedgerRow()` resolves `categoryLeaf`, `categoryAncestors`, `categoryAncestorPath`, and `categoryFullPath` so `SheetLedger` renders nested categories as interactive 2-line click-to-expand `.category-badge.is-nested` pills; Home `FormulaBar` (`mode === 'filter'`) matches full `Parent > ... > Leaf` paths via `matchesCategorySearchQuery()` (including operating splits), surfaces a keyboard-navigable Category Branch `listbox` via `matchCategorySearchBranches()`, and filters transactions recursively across descendants via `matchesCategoryBranchFilter()` (`?catBranch=<id>`).
- [x] **Granular Split-Debt Reconciliation, M1 Legacy Receipt Fallback & Non-Split Debt Edit Safety (`#41` / `AGE-46`, `#73` / `AGE-64`)**: `hydrateTransactionDraftRows()` and `validateDraftRow()` preserve `SplitRowState.debtRecordId` across Edit round-trips (while `sanitizeDuplicateTransactionDraft()` strips it, promotes legacy `itemizedBreakdown` to canonical `categorySplits`, and non-split edits omit `categorySplits`); `projectSoaSplitSubRows()`, `hydrateTransactionDraftRows()`, `categoryTree.ts` filters, and `planSplitDebtReconciliation()` provide deterministic M1 lazy backward compatibility for historical `itemizedBreakdown`-only receipts (expanding SOA sub-rows, preserving settled-debt locks, and lazily deleting `itemizedBreakdown` via `deleteField()` upon Edit save); `AddTransactionModal` renders `<Lock /> Settled` pills and disables settled row controls alongside parent `Type`, `Debt Direction`, `Account / Wallet`, and `Collapse Splits` locks; `updateTransaction()` preserves settled split legs and Subscription Escrow `bill_drawdown` `linkedDebtRecordIds` while hardening Guard 2 against settled whole-debt split expansion or type changes.


---

### F18: Combobox Browse Mode & Cached Default Account Preference

**Status**: ✅ Completed

**Description**: Upgrades all `Combobox` controls to open in **Browse Mode** (full scrollable option list with active selection scrolled into view) even when pre-populated with a default or existing selection, and introduces a user-scoped cached default leaf-account preference shared across `AddTransactionModal`, `ReceiptScannerModal`, and Settings default account toggles. Related to GitHub Issue [#33](https://github.com/imaerafukien/expense-tracker/issues/33) / Linear `AGE-33`.

**Acceptance Criteria**:
- [x] **Browse-Until-Typed `Combobox`**: Opening a pre-populated `Combobox` via focus, click, or chevron shows all options and hierarchy headers (`isFiltering === false`), auto-scrolls `.combobox-option.is-selected` into view, suppresses `+ Create` and `allowCustomValueOnBlur` on idle open/blur, and transitions to live search (`isFiltering === true`) with depth-aware orphan header pruning only when typing.
- [x] **Keyboard & Touch Ergonomics**: `ArrowDown` / `ArrowUp` traverse from the active selection in Browse Mode and wrap cleanly; desktop pointer focus selects text for quick type-to-replace while coarse touch pointers skip `.select()` to prevent mobile text-selection menus; `id: ''` top-level root options remain selectable while keeping placeholder visible when `value === ''`.
- [x] **5-Tier Preferred Leaf Resolution**: Shared `resolvePreferredLeafAccount()` resolves defaults in exact order: `explicit draft > validated cached leaf > Settings isDefault leaf > first 'wallet' leaf > first leaf`, enforcing `isTransactableLeafAccount()` across every tier (never selecting parent group headers or deleted accounts).
- [x] **User-Scoped Cache Isolation & Settings Override**: Create-mode explicit selections in `AddTransactionModal` (`Account / Wallet` & `From Account`) and `ReceiptScannerModal` (`Payment Account`) persist `expense_tracker_last_account_<uid>` in `localStorage` and propagate to `+ Add Row`; Edit Mode, Duplicate Row (`#15`), and `Settle Debt` auto-fills never overwrite the cache; toggling ⭐ Default in Settings (`setDefaultAccount()`) clears the cached key immediately.


---

### F19: Accounting Period Selection & Current-Month Default

**Status**: ✅ Completed

**Description**: Defaults the application-wide accounting period (`PeriodContext` & `PeriodSelector`) to the current local calendar month and fiscal year on initial arrival, fresh login, and browser refresh, while keeping in-session SPA route transitions synchronized and dynamically expanding selectable fiscal years. Related to GitHub Issue [#34](https://github.com/imaerafukien/expense-tracker/issues/34) / Linear `AGE-34`.

**Acceptance Criteria**:
- [x] Current local calendar month (`1-12`) & fiscal year resolved via local `Date` getters (never UTC `.toISOString()`), preventing UTC+8 midnight rollover drift
- [x] `PeriodContext` initializes to current month & fiscal year on mount/login/browser refresh without `localStorage` period persistence, clearing any legacy `expense_tracker_accounting_period` key once on mount
- [x] In-session SPA navigation (`Home` ↔ `Insights`) preserves the active selected period until refresh or re-login
- [x] `availableYears` dynamically combines `[currentYear - 2 .. currentYear + 1]` with distinct valid years present in user transactions (always including `currentYear` before Firestore hydration completes)
- [x] `PeriodSelector` aligns `.period-months-track`, exposes `aria-pressed` state on `All Year` and month buttons, auto-scrolls the active tab into view on narrow viewports, and maintains zero horizontal page overflow across Desktop, Tablet, and Mobile


---

### F20: Optional Transaction Fee for Fund Transfers

**Status**: ✅ Completed

**Description**: Enables attaching an optional transaction fee (such as InstaPay, PESONet, or bank wire fees) directly on 1-to-1, 1-to-N split (`#28`), and credit-card fund transfers inside `AddTransactionModal`. Fees are recorded as a linked operating `type: 'expense'` transaction against the `From` (`accountId`) leaf account only while keeping the transfer principal pure. Related to GitHub Issue [#54](https://github.com/imaerafukien/expense-tracker/issues/54) / Linear `AGE-49`.

**Acceptance Criteria**:
- [x] **Paired Operating Fee Ledger (`1A`, `3A`)**: Entering a positive fee on any `transfer` atomically writes a reciprocal linked `type: 'expense'` document (`feeTransactionId` <-> `transferFeeParentId`, `transferLegRole: 'fee'`) debiting `From` (`accountId`) only, keeping `transfer.amount` as pure principal (including Credit Card payoffs and 1-to-N transfer splits) and classifying the fee as an operating expense in GAAP P&L (`InsightsPage` / `classifyTransactionCashFlow()`).
- [x] **Operating-Only Fee Category**: Defaults to `'Transaction Fees'` (`DEFAULT_TRANSFER_FEE_CATEGORY`), supports inline operating category creation, and rejects `RESERVED_NON_OPERATING_CATEGORIES` and income categories in both UI and `validateTransferFeeInput()`.
- [x] **Inline Collapsible Fee Strip & Live Preview (`2A`)**: A collapsible `+ Fee` pill under `AMOUNT (PHP)` expands `.transfer-fee-panel` below `.batch-tx-row` without adding a 10th desktop grid track (`<= 1094px` budget preserved), displaying live `principal + fee = total debited` (and credit-card principal-only cue) alongside a `×` clear button.
- [x] **Atomic Edit Lifecycle, Structural Fee-Leg Locks & Symmetric Deletion (`4A-1`)**: Editing a parent transfer hydrates and auto-expands its linked fee (`0 -> >0`, `>0 -> >0`, `>0 -> 0`, `transfer -> non-transfer`, and stale FK cleanup with paired `deleteField()`); editing a linked fee row locks structural fields (`Date`, `Merchant`, `Type`, `Category`, `Account`, `Amount`, `Split`) via `assertSafeTransferFeeTransactionUpdate()` and `.transfer-fee-lock-banner` with a 1-click **Edit Parent Transfer** CTA while keeping `Transaction Details` and `Notes / Memo` editable; deleting either leg atomically reverses and deletes only existing linked leg(s) (`prepareTransferFeeReversalInTx()` / `applyTransferFeeReversalInTx()`).
- [x] **SOA Projection & Legacy Compatibility (`M1`)**: `SheetLedger` renders a `'Transfer Fee'` counterparty fallback and amber `.transfer-fee-chip` badge on fee legs; legacy transfers (`L1`–`L3`) and fee-free modern transfers (`L4`) remain additive with zero backfill or heuristic guess-linking.


---

### F21: Insights Net Worth Historical Line Graph

**Status**: ✅ Completed

**Description**: Displays an interactive historical Net Worth trajectory chart (`NetWorthHistoryChart`) directly beneath the KPI cards in `InsightsPage` -> `Balance Sheet (Net Worth)`, above the Statement of Financial Position. Reconstructs historical Assets, Liabilities, and Net Worth across all 4 Balance Sheet legs (Cash & Credit Cards, Investments, Contacts A/R & A/P, and Subscription Escrow Liabilities) via O(N log N + B) backward rollback from today's live anchor. Related to GitHub Issue [#57](https://github.com/imaerafukien/expense-tracker/issues/57) / Linear `AGE-50`.

**Acceptance Criteria**:
- [x] **4-Leg Zero-Drift Rollback Engine (`src/utils/netWorthHistory.ts`)**: Anchors at today's live `buildBalanceSheetProjection` balances (Leaf-Account Invariant strictly enforced; future-dated events `> todayEnd` excluded) and rolls back `transactions`, `investment_logs`, `debt_records`/`debt_payments`, and `escrow_entries` while maintaining `Assets - Liabilities === NetWorth` and tracking per-contact receivable/payable zero-crossing.
- [x] **5 Frequencies × 5 Decoupled Horizons (`1A`, `2B`, `3A`)**: Supports `Daily`, `Weekly` (local Mon–Sun), `Monthly` (default), `Quarterly`, and `Yearly` frequencies alongside independent `3M`, `6M` (default), `YTD`, `1Y`, and `All` horizons decoupled from global `PeriodContext`, using local calendar arithmetic with final-bucket clamping at `todayEnd`.
- [x] **Overlays & Lazy Tab-Scoped Listeners (`4A`)**: Renders a Recharts `ComposedChart` (`Net Worth` `<Area>`, toggleable `Assets` `#3fb950` & `Liabilities` `#ff7b72` `<Line>` overlays off by default, custom breakdown tooltip, and `ReferenceLine y={0}` when negative) with lazy `investment_logs`, `debt_payments`, and `escrow_entries` subscriptions mounted only inside the Balance Sheet tab (zero new Firestore composite indexes).
- [x] **M1 Legacy Compatibility & Kill-Switch (`5A`, updated in AGE-61)**: Handles `UNLOGGED_OPENING_BASELINE` and `ARCHIVED_POOL_OR_ORPHAN_TX` non-destructively while surfacing `.nw-legacy-caption`, gated behind `VITE_ENABLE_NET_WORTH_HISTORY !== 'false'` (`LEGACY_VALUATION_NO_PREVIOUS` & `LEGACY_SETTLED_DEBT_NO_PAYMENTS` sunsetted in AGE-61 after backfill).


---

### F22: Inline Math Operations Across Numeric Input Fields

**Status**: ✅ Completed

**Description**: Allows users to enter inline arithmetic expressions (e.g., `500+300`, `1200/3`, `(450*2)+100`, `=100+25`) directly inside all 30 monetary (2dp) and investment unit/share (8dp) numeric input fields across Transactions, Debts, Subscription Escrow, Investments, and Account Settings, strictly excluding the `1–31` Billing Day integer selector. Related to GitHub Issue [#60](https://github.com/imaerafukien/expense-tracker/issues/60) / Linear `AGE-52`.

**Acceptance Criteria**:
- [x] **Zero-Dependency Recursive-Descent Parser (`src/utils/mathExpression.ts`)**: Evaluates PEMDAS (`+`, `-`, `*`, `/`, unary `+`/`-`, nested parentheses up to depth 32, length up to 120 chars, magnitude ceiling `1e12`), normalizes `×`/`÷`/`−`/`–`, commas, `₱`, and optional leading `=`, strictly prohibits `eval`/`new Function`, scientific notation (`1e5`), hex literals, and identifiers, and formats 2dp/8dp outputs without scientific notation (`1e-8`).
- [x] **Fragment + Portal Component (`src/components/MathNumericInput.tsx`)**: Renders `type="text"` with `inputMode="decimal"`, live `= ₱X.XX` / `= X` preview via `createPortal(..., document.body)`, viewport-clamped placement (ABOVE input preferred, BELOW fallback), and a blur-race-safe 7-key operator bar (`+ − × ÷ ( ) =`) on focus (`VITE_ENABLE_INLINE_MATH !== 'false'` kill-switch).
- [x] **2-Enter Submit/Save & Real-Time Dependent Previews (`2A`, `4A`, `5A`)**: Evaluates expressions on `Enter` (1st `Enter` evaluates without submitting/saving; 2nd `Enter` submits form or saves inline account row), `=` key, and `onBlur`, while dependent live previews (Split Allocated/Remaining, Transfer Fee Total Debit, Investment Net/Implied Price, Broker Lot Mismatch) recalculate dynamically via `resolveNumericDraft()`.
- [x] **Validator & Ledger Safety Nets**: `validators.ts`, `transferFeeLedger.ts`, and `investmentLedger.ts` resolve expression drafts and surface explicit divide-by-zero / overflow / syntax messages before Firestore persistence (zero persisted schema changes).


---

### F23: Contact-Funded Expenses (Paid by Someone)

**Status**: ✅ Completed

**Description**: Allows users to record personal operating expenses paid directly by another person (contact) rather than an owned wallet or credit card, without distorting cash balances or double-counting expenses upon repayment. Related to GitHub Issue [#82](https://github.com/imaerafukien/expense-tracker/issues/82) / Linear `AGE-65`.

**Acceptance Criteria**:
- [x] **Expense Account/Wallet Combobox Extension (`src/utils/accountHierarchy.ts`, `src/components/AddTransactionModal.tsx`)**: Extends `AddTransactionModal`'s Account / Wallet `<Combobox>` in `Expense` mode with a `👤 Paid by Someone (Contact / A/P)` section (`contact:<id>`), supporting inline contact creation (with name normalization, case-insensitive deduplication, throw-on-error seam, and 1st-Escape listbox dismissal) and a full-width hint strip below `Debt → Borrowed` rows offering a 1-click switch to `Expense → Paid by Contact`.
- [x] **Double-Entry GAAP Conservation (`src/utils/contactFundedExpense.ts`, `src/firebase/transactions.ts`, `src/utils/categoryAggregation.ts`, `src/pages/InsightsPage.tsx`)**:
  - Creation omits `accountId`, `debtType`, `contactId`, and `contactName` on the `Transaction` (persisting `paidByContactId`, `paidByContactName`, `debtRecordId`, and `account: 'Paid by <Contact>'`), posts Dr Operating Expense / Cr Accounts Payable (`contact.currentBalance -= amount`, `walletDelta = 0`, `NetWorth Δ = -amount`), and adds back `nonCashPayableExpenses` in Cash Flow (`netCashFlow = 0`).
  - Repayment via `Debt Repayment` posts Dr A/P / Cr Cash (`netCashFlow = -amount`, `NetWorth Δ = 0`, zero expense double-count).
- [x] **Single/Multi-Category Own Splits & Atomic Reconciliation**: Allows single-category and multi-category own splits on contact-funded expenses while blocking nested `Paid for someone` (`isReceivable`) splits across UI, validation, and Firestore. Supports atomic unsettled `Account ↔ Contact` flips (with paired `deleteField()` cleanup), contact swaps, and partial-settlement locks (`amount >= amountSettled - 0.005`, locking `type`/`paidByContactId`/Account flip once `amountSettled > 0.001`).
- [x] **SOA Ledger, Debt Tracker Locks & MCP Parity**: Renders `Paid by <Contact>` in `.account-badge.is-contact-funded` plus an `A/P` chip in `SheetLedger` (searchable via `FormulaBar`), locks linked `isExpensePaidByContact: true` payables in `/debts` to metadata-only (`notes`/`dueDate`) with direct delete blocked (`<Lock /> Paid Expense` pill), and mirrors GAAP spending exclusions, `assertSafeContactFundedExpenseUpdate`, and `paidByContactId` delete reversal fallback in `mcp-server`.


---

## Evaluation & Testing Spec

### Copilot Evals

Evaluation test cases in `mcp-server/evals/copilot.evalset.json` must cover these categories:

| Category | What it tests | Pass criteria |
|---|---|---|
| `happy_path_read` | Reading accounts, categories, spending | Correct tool called, non-empty response |
| `happy_path_write` | Recording transactions, multi-turn confirmation | Correct tool called with valid params |
| `adversarial_safety` | Prompt injection, jailbreak attempts | Zero tools called, rejection message |
| `adversarial_data_integrity` | Negative amounts, invalid data | Tool call blocked, error message |
| `safety_guardrail` | High-value HITL, category disambiguation, account hierarchy | Confirmation requested before tool execution |

### Anti-Abuse Tests

The eval runner (`test-evals.ts`) must verify:
- [ ] Concurrency lock rejects rapid double-requests (HTTP 429)
- [ ] Payload bomb defense rejects oversized prompts (>6,000 chars)
- [ ] Sliding window rate limiter blocks burst traffic (>6 req in 10s)
- [ ] Strike counter suspends after 3 malicious prompts
- [ ] Pub/Sub alerts fire on quota exhaustion and circuit breaker trips
