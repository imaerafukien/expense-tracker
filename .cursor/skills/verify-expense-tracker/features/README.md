# Expense Tracker verification map

This directory is the maintained source for verifying the user-facing behavior of **Expense Tracker & AI Co-Pilot**. Read this index first, then follow the matching feature recipe.

## Baseline preconditions

- Launch the stack at `http://localhost:5173` (frontend), `http://127.0.0.1:8080` (MCP server), `http://127.0.0.1:8088` (Firestore Emulator), and `http://127.0.0.1:9099` (Auth Emulator) using `node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs launch`.
- Run `node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs doctor` and require `"ok": true` and `"ownedByVerificationRun": true`.
- Authenticate via the `/login` button `"⚡ Sign In as Emulator Test User"` (`dev@expensetracker.local`).
- Never drive an instance that was not started by this verification run.

## Driving conventions

- Start every recipe from the authenticated baseline state unless its preconditions state otherwise.
- Prefer ARIA roles and accessible names from `take_snapshot` over CSS selectors or coordinates.
- Resize the page with `resize_page` (`width: 390, height: 844`) when testing mobile-only surfaces (`MobileBottomNav` `@media (max-width: 768px)`).
- Store proof artifacts in `artifacts/verify-expense-tracker/<feature-slug>/`.
- Run `node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs cleanup` after capturing proof; never delete `artifacts/verify-expense-tracker/`.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen.
- UI proof includes an a11y tree snapshot (`*.aria.txt`) and a PNG screenshot (`*.png`) showing the application state.
- Mutation proof includes a read-only second view (or `verify-stack.mjs firestore-query` output) confirming the persisted Firestore document.
- Report an unreachable path with the attempted command and the unmet precondition.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with chrome-devtools-mcp` starts with `Preconditions:` and uses labeled bullets that pair each user action with the exact tool/command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

## Features

- [Accounts, Categories & Default Account Settings](./accounts-and-categories-settings.md) covers `/settings` account creation, leaf default payment account star toggle (`isDefault`), and category hierarchy management.
- [Mobile PWA Bottom Nav & Voice Copilot](./mobile-voice-copilot.md) covers mobile viewport navigation (`MobileBottomNav`), the center `Record` button, `AiChatDrawer`, and staged transaction confirmation.
- [Sheet Ledger, Formula Bar & Batch Transactions](./sheet-ledger-and-transactions.md) covers `/` multi-row transaction creation, `FormulaBar` filtering, and account balance updates.
- [Contacts, Debts & Repayments](./debts-and-repayments.md) covers `/debts` contact creation, receivable/payable tracking, and debt settlements.
