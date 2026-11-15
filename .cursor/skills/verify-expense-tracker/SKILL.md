---
name: verify-expense-tracker
description: "Drive and verify the Expense Tracker & AI Co-Pilot web/mobile PWA, Express/ADK MCP server, and Firebase Local Emulators end-to-end. Use when verifying UI changes, mobile PWA voice/chat flows, account/category settings, ledger transactions, or debt workflows."
---

# Verify Expense Tracker

This skill launches, checks, drives, and tears down the full local **Expense Tracker & AI Co-Pilot** stack (Firebase Auth/Firestore/Storage Emulators + Express/ADK MCP Backend + React 19 Vite Web/Mobile PWA) and captures proof artifacts in `artifacts/verify-expense-tracker/`.

Read [`.cursor/skills/verify-expense-tracker/features/README.md`](features/README.md) before driving the app, then follow the matching feature recipe in `.cursor/skills/verify-expense-tracker/features/`.

## 1. Launch

Start the full 3-service local verification stack from a clean emulator state using the shipped helper script:

```powershell
node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs launch
```

What `launch` starts and verifies before returning `0`:
1. **Firebase Local Emulators** (`npx firebase emulators:start --only firestore,auth,storage --project meowie-accounts-b85ee`):
   - Auth Emulator on `http://127.0.0.1:9099/`
   - Firestore Emulator on `http://127.0.0.1:8088/`
   - Storage Emulator on `http://127.0.0.1:9199/`
2. **MCP Backend Server** (`npm --prefix mcp-server run dev` with `USE_FIREBASE_EMULATORS=true`):
   - Express + Google ADK 2.0 server on `http://127.0.0.1:8080/health` returning `{"status":"ok","service":"expense-tracker-mcp"}`
3. **Vite Frontend Server** (`npx vite --port 5173 --strictPort`):
   - React 19 + TypeScript web/mobile PWA on `http://localhost:5173` proxying `/api/*` to `http://localhost:8080`

On Windows, `verify-stack.mjs launch` spawns detached service processes via WMI `Win32_Process.Create` so they survive across separate command tool invocations. You can also pass `--keep-alive` if running `launch` inside a daemon task.

### Isolation Contract
The stack binds fixed ports (`5173`, `8080`, `8088`, `9099`). Two instances cannot run side-by-side in the same checkout. If any required port is already bound by a process not recorded in `.verify-runtime/pids.json`, `launch` exits `1` and refuses to double-drive or corrupt the user's running session.

## 2. Doctor

Run the read-only health check before driving or whenever anything looks off:

```powershell
node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs doctor
```

Require `"ok": true` and `"ownedByVerificationRun": true` in the JSON output before driving the browser.

## 3. Drive

Drive the web and mobile PWA surface through the `chrome-devtools-mcp` browser tools (`list_pages`, `new_page`, `navigate_page`, `resize_page`, `take_snapshot`, `click`, `fill`, `press_key`, `take_screenshot`) using the accessibility tree `uid`s returned by `take_snapshot`.

### Baseline Sign-In & Seed Recipe
1. Call `list_pages` first so `chrome-devtools-mcp` refreshes active page IDs, then navigate to `http://localhost:5173/login` with `navigate_page`.
2. Take an a11y snapshot with `take_snapshot`. On `/login`, click the button named `"⚡ Sign In as Emulator Test User"`.
   - This signs in `dev@expensetracker.local` against the local Auth Emulator (`127.0.0.1:9099`) and runs `initializeUserData(uid)` automatically (provisioning `BPI Personal`, `Cash on Hand`, `GCash`, `Maya`, and default categories).
3. To populate the multi-year 2025-2026 fixture dataset, click the topbar button `"⚡ SEED EMULATOR"` or create records directly through the UI under test.
4. For mobile PWA verification (such as [`MobileBottomNav`](../../../src/components/MobileBottomNav.tsx)), resize the viewport to mobile dimensions (`width: 390, height: 844`) using `resize_page`.

## 4. Evidence

Store all proof artifacts under `artifacts/verify-expense-tracker/<feature-slug>/`:
- **UI Action & Resulting State**:
  - Call `take_snapshot` and `take_screenshot` **without** the `filePath` argument (because `chrome-devtools-mcp` sandboxes `filePath` to its own binary directory), then copy the offloaded snapshot/screenshot file from the step output into `artifacts/verify-expense-tracker/<feature-slug>/<step>.aria.txt` and `artifacts/verify-expense-tracker/<feature-slug>/<step>.png`.
- **Database / Side-Effect Proof**:
  - Verify persisted Firestore state independently of the React UI by querying the Firestore Emulator REST endpoint (`Authorization: Bearer owner`) with the helper script:
    ```powershell
    node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs firestore-query users/<uid>/accounts
    ```
  - Or inspect `users/<uid>/transactions`, `users/<uid>/staged_actions`, or `users/<uid>/debts`.
- **Proof Standards**:
  - Always exercise the real user controls (buttons, inputs, comboboxes, drawers) rather than calling internal state setters.
  - Capture both the action trigger and the resulting state.
  - Confirm mutations from a second view or via `firestore-query`.

### Programmatic DOM Layout & Container Overflow Telemetry Gate

Never mark clipped or overflowing UI as PASS. During UI verification across **Desktop (`1440x900`)**, **Tablet (`768x1024`)**, and **Mobile (`390x844`)** viewports in **BOTH Create AND Edit modes**, execute the following `evaluate_script` telemetry snippet to verify that the viewport document does not suffer horizontal blowout and that all controls stay strictly within container boundaries:

```javascript
(() => {
  const rootOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
  const containers = document.querySelectorAll('[role="dialog"], .modal-content, .batch-tx-row');
  const violations = [];

  containers.forEach(container => {
    const parentRect = container.getBoundingClientRect();
    if (parentRect.width === 0 || parentRect.height === 0) return;

    const children = container.querySelectorAll('*');
    children.forEach(el => {
      // Check visible interactive and form elements
      if (el.offsetWidth === 0 && el.offsetHeight === 0) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;

      const clippedRight = rect.right > parentRect.right + 1.5;
      const clippedLeft = rect.left < parentRect.left - 1.5;

      if (clippedRight || clippedLeft) {
        violations.push({
          container: container.className || container.tagName,
          element: el.className || el.tagName,
          rect: { left: rect.left, right: rect.right, width: rect.width },
          parentRect: { left: parentRect.left, right: parentRect.right, width: parentRect.width },
          issue: clippedRight ? 'overflow-right' : 'overflow-left'
        });
      }
    });
  });

  return {
    rootOverflow,
    violationsCount: violations.length,
    violations: violations.slice(0, 10),
    pass: !rootOverflow && violations.length === 0
  };
})();
```

**Telemetry Gate Standards**:
- Assert `document.documentElement.scrollWidth <= window.innerWidth + 1` across Desktop (`1440x900`), Tablet (`768x1024`), and Mobile (`390x844`).
- Assert visible children within `[role="dialog"], .modal-content, .batch-tx-row` obey `right <= parentRight + 1.5 && left >= parentLeft - 1.5`.
- If `violationsCount > 0` or `rootOverflow === true`, the layout fails the gate — never mark clipped UI as PASS!

## 5. Cleanup

Always tear down the verification stack when finished (and after any failed iteration):

```powershell
node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs cleanup
```

`cleanup` reads `.verify-runtime/pids.json`, terminates only the process trees started by `launch`, deletes `.verify-runtime/`, and preserves all proof files inside `artifacts/verify-expense-tracker/`.

## 6. Helpers

[`scripts/verify-stack.mjs`](scripts/verify-stack.mjs) supports four subcommands:
- `node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs launch [--keep-alive]`
- `node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs doctor`
- `node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs firestore-query [collectionPath]`
- `node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs cleanup`
