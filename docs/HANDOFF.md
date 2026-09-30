# 📋 Expense Tracker — Cross-Device Session Handoff & Architecture Status

> **Date**: September 30, 2026  
> **Repository**: `imaerafukien/expense-tracker`  
> **Current Branches**: `staging` & `main`  
> **Target Audience**: Junior Developer & Next AI Pair Programmer

---

## 1. Executive Summary & Latest Milestone Recap

During this milestone, we completely resolved the file upload and receipt processing architecture, introduced enterprise-grade CI/CD and linting safeguards, and established automated multi-environment deployments.

### Major Deliverables Completed

#### 1. Modern File System Access API Lock (`window.showOpenFilePicker`)
* **Problem Solved**: Standard `<input type="file">` is fire-and-forget; attempts to detect dialog closures via `window.onfocus` caused race conditions whenever the OS transferred focus mid-drag, causing dropzones to flicker and accept drops while the Windows Explorer dialog was still open.
* **Solution**: Implemented `handleBrowseFiles` in `src/components/ReceiptScannerModal.tsx` using `window.showOpenFilePicker()`.
  * Returns a true JavaScript `Promise` that remains pending until the user picks a file or dismisses the dialog (`AbortError`).
  * While pending, `isFilePickerOpen = true` cleanly locks out drag-and-drop events (`onDragOver`, `onDrop`) across both the modal and backdrop.
  * Dropzone renders a distinct pulsing blue badge (`● File browser open`) informing the user that selection is active.
  * Automatic graceful fallback to standard `<input type="file">` for browsers lacking File System Access API support (Firefox, Safari).

#### 2. Inline Category Creation & Smart Bulk Suggestions
* Added `CategoryPicker` component allowing instant search and persistent on-the-fly category creation directly in receipt line items.
* Integrated smart semantic token analysis that detects repeating words in receipt items (e.g. "Coffee", "Latte") and suggests bulk category assignments with one click.

#### 3. Global Drag-and-Drop & Window Shield
* Added window-level event interceptors in `App.tsx` preventing browsers from navigating away if a user drops an image outside designated dropzones.
* Implemented page-level receipt dropzone in `TransactionsPage.tsx` that auto-opens the scanner modal with the dropped file preloaded.

#### 4. Automated Multi-Environment Deployments (`deploy.ps1`)
* Created parameter-driven PowerShell deployment pipeline supporting `-Environment staging` and `-Environment prod`.
* Automates Cloud Run MCP container deployment, Vite production bundling, Firestore rules and index syncing, and Firebase Hosting deployment.
* Safely backs up `.env.local` prior to Vite builds and restores it immediately afterwards, ensuring local emulator dev workflows are never disrupted.

#### 5. Code Quality & Pre-Commit Protection
* Added full codebase ESLint configuration covering both frontend and backend (`mcp-server`).
* Added `npm run check-all` script (`npm run lint && npm run typecheck`).
* Installed **Husky** and **lint-staged** pre-commit hooks to guarantee only clean, lint-passing code can be committed.
* Added GitHub Actions CI workflow (`.github/workflows/ci.yml`).

---

## 2. Environments & Live Endpoints

| Environment | Frontend URL | Backend MCP Server (Cloud Run) | Database |
| :--- | :--- | :--- | :--- |
| **Production** | [https://meowie-accounts-b85ee.web.app](https://meowie-accounts-b85ee.web.app) | `expense-tracker-mcp` (`us-central1`) | `(default)` |
| **Staging** | [https://meowie-accounts-b85ee--staging-kic28ltb.web.app](https://meowie-accounts-b85ee--staging-kic28ltb.web.app) | `expense-tracker-mcp-staging` (`us-central1`) | `staging-db` |
| **Local Emulators** | `http://localhost:5173` | `http://localhost:8080` | Local Emulators (`127.0.0.1:8088`) |

---

## 3. Local Development Quick-Start

To resume development locally:

```bash
# 1. Start Firebase Local Emulators
npm run emulators

# 2. In a second terminal, start MCP Server
cd mcp-server
npm run dev

# 3. In a third terminal, start Vite Frontend
npm run dev
```

Run quality checks before pushing:
```bash
npm run check-all
```

---

## 4. Pending Roadmap & Next Opportunities

The following items are prioritized for future engineering sessions:

1. **Authentication on MCP `POST /messages` Endpoint**: Add `authenticateToken` middleware to SSE JSON-RPC message posting.
2. **CORS Whitelist Restriction**: Replace `cors({ origin: '*' })` in `mcp-server/src/server.ts` with strict origin allowlist.
3. **Monthly Financial Closing**: Add one-click month-end closure logic rolling forward ending balances into beginning balances of the next calendar month.
4. **Enhanced Investment Analytics**: Dividend yield calculation and annualized ROI charts.

---

*Handoff document updated September 30, 2026. Ready for seamless continuation.*
