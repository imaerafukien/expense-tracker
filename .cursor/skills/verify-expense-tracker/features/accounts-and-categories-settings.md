# Accounts, Categories & Default Account Settings

Settings lets a user create standalone or grouped sub-accounts, designate any leaf account as their default payment account (`DEFAULT` badge + `isDefault: true`), and manage hierarchical income and expense categories.

## Sub-features

- `settings-navigate` opens `/settings` from desktop sidebar, topbar profile button, or mobile bottom nav.
- `settings-add-account` creates a new asset or credit card account and updates the live account hierarchy.
- `settings-set-default-account` marks a leaf account as the default payment account (`DEFAULT` badge) and clears `isDefault` on all other accounts.
- `settings-add-category` creates an income or expense category under the category tree.

## How to get to it (user POV)

- Click the `Settings` link in the desktop left `Sidebar` (`/settings`).
- Click the `Account & Profile Settings` profile button in the `Topbar`.
- Tap `Settings` in the `MobileBottomNav` on viewports `<= 768px`.

## Driving it with chrome-devtools-mcp

Preconditions:

- `node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs doctor` reports `"ok": true`.
- User is signed in via `"⚡ Sign In as Emulator Test User"` (`initializeUserData` provisions `BPI Personal`, `Cash on Hand`, `GCash`, and `Maya`).

- **Open Settings.** Navigate to `http://localhost:5173/settings` via `navigate_page`. Run `take_snapshot` and verify the heading `Settings & Preferences`, the user UID under `Profile Details`, and the `My Accounts & Wallets` panel are visible.
- **Set leaf account as default payment account.** Click the star button labeled `"Set GCash as default payment account"` on the `GCash` row. Run `take_snapshot` and confirm the `"DEFAULT"` badge appears next to `GCash` and its button label updates to `"Default payment account"`.
- **Confirm persistence in Firestore.** Copy the `User ID` (`<uid>`) shown in `Profile Details` and run `node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs firestore-query users/<uid>/accounts`. Confirm the `GCash` document contains `"isDefault": { "booleanValue": true }` and no other account document has `isDefault: true`.
- **Proof.** Save the a11y snapshot to `artifacts/verify-expense-tracker/settings/default-account.aria.txt`, the viewport screenshot to `artifacts/verify-expense-tracker/settings/default-account.png`, and the Firestore query output to `artifacts/verify-expense-tracker/settings/firestore-accounts.json`.

## Gotchas

- Parent account groups (cards with sub-accounts) are non-transactable headers and intentionally do not render a default-account star button; only leaf rows (`AccountRowItem`) can be marked as default.
- On a `390x844` mobile viewport, the fixed `MobileBottomNav` bar (`z-index: 950`) overlays the bottom 64px of the viewport; if targeting the last account row (`Maya`), scroll the page or target an upper visible row (`GCash`, `Cash on Hand`, `BPI Personal`) so the click does not hit `MobileBottomNav`.
- Call `take_snapshot` and `take_screenshot` without `filePath` and copy the resulting files into `artifacts/verify-expense-tracker/settings/`.
