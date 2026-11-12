# Sheet Ledger, Formula Bar & Batch Transactions

The Dashboard (`/` Modern Sheet Ledger) lets a user view KPI summaries, filter transactions in real time via the `FormulaBar`, and record single or multi-row batch transactions (`AddTransactionModal`) with atomic account balance updates.

## Sub-features

- `ledger-batch-add` opens `AddTransactionModal`, validates rows, and saves one or more transactions atomically.
- `ledger-formula-filter` filters the sheet ledger rows in real time as the user types in `FormulaBar` (`filter` mode).
- `ledger-type-tabs` filters ledger rows by `All`, `Expenses`, `Income`, and `Transfers`.

## How to get to it (user POV)

- Navigate to `/` (`Home` in `Sidebar` or `MobileBottomNav`).
- Click `+ Add Transaction` in the Dashboard header to open `AddTransactionModal`.
- Focus the `FormulaBar` input (or press `Ctrl+K` / `Cmd+K`) to filter or switch to `AI Copilot` mode.

## Driving it with chrome-devtools-mcp

Preconditions:

- `node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs doctor` reports `"ok": true`.
- User is signed in at `http://localhost:5173/` and has at least one leaf account and expense category.

- **Open Add Transaction Modal.** Click the button `"Add Transaction"` on `/`. Run `take_snapshot` and confirm the modal dialog opens with multi-row batch entry inputs.
- **Populate transaction row.** Enter an amount (e.g. `"180"`), select an existing category and leaf account via their comboboxes, enter `"Parking"` in the merchant/note input, and click the submit button.
- **Verify ledger update and KPI ribbon.** Run `take_snapshot` on `/` and confirm `"Parking"` and `"₱180.00"` appear in the `SheetLedger` table and the `SheetSummaryRibbon` expense total updates.
- **Filter via FormulaBar.** Fill the `FormulaBar` filter input with `"Parking"`. Confirm the filtered count updates and non-matching rows are hidden.
- **Proof.** Save `artifacts/verify-expense-tracker/ledger/transaction-recorded.aria.txt` and `artifacts/verify-expense-tracker/ledger/transaction-recorded.png`.

## Gotchas

- `AddTransactionModal` initializes with 2 blank rows for batch entry; untouched blank rows are automatically ignored on submit as long as at least one row is filled.
- Parent account groups cannot be selected as transaction payment accounts; only leaf accounts appear as selectable options in the account combobox.
