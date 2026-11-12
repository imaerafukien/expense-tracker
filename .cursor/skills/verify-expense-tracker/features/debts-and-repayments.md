# Contacts, Debts & Repayments

The Debt Tracker (`/debts`) lets a user register contacts, record accounts receivable (`They Owe Me`) and accounts payable (`I Owe Them`), and settle partial or full debt repayments into a leaf account.

## Sub-features

- `debts-add-contact` creates a contact in the user's people registry.
- `debts-record-iou` records a receivable or payable debt entry and updates the contact's net balance.
- `debts-settle-payment` records a repayment against an unsettled debt and updates the selected leaf account balance.

## How to get to it (user POV)

- Click `Debts` (`Debt Tracker`) in the desktop `Sidebar` (`/debts`).
- Tap `Debts` in the `MobileBottomNav` on mobile viewports (`<= 768px`).

## Driving it with chrome-devtools-mcp

Preconditions:

- `node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs doctor` reports `"ok": true`.
- User is signed in and at `http://localhost:5173/debts`.

- **Add a contact.** Click `"Add Contact"` on `/debts`, fill the contact name input with `"Dave Santos"`, and submit the form. Run `take_snapshot` and confirm `"Dave Santos"` appears in the contacts list.
- **Record a debt.** Click `"Record Debt"`, select `"Dave Santos"`, enter `"500"` for amount and `"Dinner share"` for notes, and submit. Confirm `Total Receivables` increases by `₱500.00`.
- **Settle a debt payment.** Switch to the debt records view or click `"Settle"` on the debt row, enter `"500"`, choose a leaf account, and confirm. Confirm the debt status updates to settled.
- **Proof.** Save `artifacts/verify-expense-tracker/debts/debt-lifecycle.aria.txt` and `artifacts/verify-expense-tracker/debts/debt-lifecycle.png`.

## Gotchas

- Debt amounts and repayment amounts must be strictly greater than zero (`> 0`).
- GAAP Debt Repayment transactions adjust the selected leaf account balance without inflating merchandise spending totals in `InsightsPage`.
