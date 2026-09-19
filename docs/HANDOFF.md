# 📋 Expense Tracker — Cross-Device Session Handoff & Pending Fixes

> **Date**: September 19, 2026  
> **Repository**: `imaerafukien/expense-tracker`  
> **Current Branch**: `main` (Latest commit: `cf1721e`)  
> **Target Audience**: Junior Developer & Next AI Pair Programmer

---

## 1. Executive Summary & Session Recap

During this session, we performed a full-scale codebase audit and implemented major architectural, security, and financial integrity upgrades across the frontend and the ADK 2.0 MCP server.

### What Was Completed & Verified (Commits 19–21)
1. **Google ADK 2.0 & Gemini 2.5 Flash Migration** ([`Commit db67441`](file:///c:/Users/marve/.antigravity/projects/expense-tracker)):
   - Replaced the 340-line manual Gemini loop with a declarative `LlmAgent` in `mcp-server/src/agent/copilot.ts`.
   - Wrapped backend MCP tools (`get_categories`, `get_accounts`, `get_usage`, `add_transaction`) into ADK `FunctionTool` definitions.
   - Built a 6-scenario Evaluation Suite (`mcp-server/evals/copilot.evalset.json`) and automated test runner (`npm run evals`) with 100% pass rate.
   - Fixed Gemini OpenAPI schema compatibility (removed unsupported `exclusiveMinimum`).
2. **Security Hardening & Quota Protection** ([`Commit 7d07bc9`](file:///c:/Users/marve/.antigravity/projects/expense-tracker)):
   - **Completely removed `x-dev-user-id` backdoor** from `mcp-server/src/middleware/auth.ts` and `src/services/api.ts`. All requests now authenticate using standard Firebase Auth Bearer tokens.
   - Made local emulator connections strictly opt-in (`USE_FIREBASE_EMULATORS=true`), preventing Cloud Run deployments from trying to reach `127.0.0.1:8088`.
   - **Hardened Firestore Security Rules (`firestore.rules`)**:
     - Blocked client-side writes to `/usage_summary/**` and `/usage_logs/**` so users cannot reset their own weekly AI token quotas.
     - Enforced `userId` immutability on `transactions` updates to prevent cross-user document ownership hijacking.
   - **Hardened Storage Rules (`storage.rules`)**: Enforced 15MB file size limit and valid image MIME types (`jpeg|png|webp|heic`).
   - Added missing composite index for `investment_logs` (`holdingId` ASC, `date` DESC) in `firestore.indexes.json`.
   - Added finite number bounds (`!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000`) in `handleAddTransaction`.
3. **Core Financial Integrity & Local Timezone Fixes** ([`Commit cf1721e`](file:///c:/Users/marve/.antigravity/projects/expense-tracker)):
   - Wrapped `addTransaction`, `updateTransaction`, and `deleteTransaction` in atomic Firestore `runTransaction()` blocks.
   - Implemented double-entry balance delta reconciliation on `updateTransaction` (reverting old transaction impact and applying new transaction impact) so editing an amount or account adjusts bank balances accurately.
   - Fixed `snap?.exists()` typo in `deleteTransaction`.
   - Resolved the Manila Timezone (UTC+8) date shifting bug by replacing `.toISOString().split('T')[0]` with `formatLocalDateToInput()` in `src/utils/formatters.ts`.

---

## 2. Setup Guide: Resuming on a New Device

When you pull this repository on your other device, follow these steps to get everything running:

### Step 1: Clone or Pull
```bash
git pull origin main
```

### Step 2: Install Dependencies
```bash
# 1. Root frontend dependencies
npm install

# 2. MCP backend dependencies
cd mcp-server
npm install
cd ..
```

### Step 3: Configure Environment Files

#### Frontend (`.env.local` in project root):
```env
VITE_FIREBASE_API_KEY=AIzaSyDPPJ-2S0gUzslGpRxvjw7BkF0uey7yfj4
VITE_FIREBASE_AUTH_DOMAIN=meowie-accounts-b85ee.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=meowie-accounts-b85ee
VITE_FIREBASE_STORAGE_BUCKET=meowie-accounts-b85ee.appspot.com
VITE_FIREBASE_MESSAGING_SENDER_ID=804561817441
VITE_FIREBASE_APP_ID=1:804561817441:web:ca4dae4b2d5f0e340cfd88
VITE_USE_FIREBASE_EMULATOR=true
VITE_MCP_SERVER_URL=http://localhost:8080
```

#### MCP Server (`mcp-server/.env`):
```env
PORT=8080
GOOGLE_CLOUD_PROJECT=meowie-accounts-b85ee
GOOGLE_CLOUD_LOCATION=global
NODE_ENV=development
FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099
FIRESTORE_EMULATOR_HOST=127.0.0.1:8088
USE_FIREBASE_EMULATORS=true
```

### Step 4: Authorize Application Default Credentials (ADC)
The ADK 2.0 agent talks to Gemini on Google Cloud Vertex AI:
```bash
gcloud auth application-default login
```

### Step 5: Start Development Services (3 Terminals)
```bash
# Terminal 1: Firebase Local Emulators
npx firebase emulators:start --only firestore,auth,storage

# Terminal 2: MCP Backend Server
cd mcp-server
npm run dev

# Terminal 3: Vite React Frontend
npm run dev
```

### Step 6: Verify Health & Evals
```bash
# Run backend evals (evalset suite with 6 scenarios)
cd mcp-server
npm run evals

# Run frontend build check
cd ..
npm run build
```

---

## 3. Pending Tasks & Fixes Inventory (Next Steps)

The following items were identified in the audit and are ready to be tackled in the next session:

### 🟢 Priority Group A: Security & MCP Architecture

#### 1. Finding C2: Authenticate MCP `POST /messages` Endpoint
* **Location**: [`mcp-server/src/server.ts:190-200`](file:///c:/Users/marve/.antigravity/projects/expense-tracker/mcp-server/src/server.ts#L190-L200)
* **Status**: **On hold for research by user request**.
* **Problem**: In MCP over SSE, clients connect via `GET /sse` (authenticated) and execute tools by posting JSON-RPC to `POST /messages?sessionId=...`. Currently, `POST /messages` lacks authentication middleware, meaning anyone with an active `sessionId` can trigger tools.
* **Recommended Next Action**: 
  1. Add `authenticateToken` middleware to `POST /messages`.
  2. In the handler, check:
     ```typescript
     const session = transports.get(sessionId);
     if (!session || session.userId !== req.userId) {
         res.status(403).json({ error: 'Session does not match authenticated user.' });
         return;
     }
     ```
  3. Verify client SSE transport still connects smoothly.

#### 2. Finding H2: Mixed Content Blocker for Production HTTPS
* **Location**: [`src/services/api.ts:4`](file:///c:/Users/marve/.antigravity/projects/expense-tracker/src/services/api.ts#L4)
* **Problem**: `export const API_BASE_URL = import.meta.env.VITE_MCP_SERVER_URL || 'http://localhost:8080';`
* When deployed over HTTPS (Firebase Hosting), browsers block calls to `http://localhost:8080` or any unencrypted HTTP endpoint under Mixed Content policies.
* **Fix**: Validate that in production builds (`import.meta.env.PROD`), `VITE_MCP_SERVER_URL` must start with `https://`, or default to empty string `/` for relative reverse-proxy routing.

#### 3. Wildcard CORS Restriction
* **Location**: [`mcp-server/src/server.ts:30`](file:///c:/Users/marve/.antigravity/projects/expense-tracker/mcp-server/src/server.ts#L30)
* **Problem**: `app.use(cors({ origin: '*' }));` allows any website to make cross-origin requests.
* **Fix**: Replace with an origin whitelist reading from `process.env.ALLOWED_ORIGINS` (defaulting to `http://localhost:5173`, `http://127.0.0.1:5173`, and Firebase Hosting domain).

---

### 🟡 Priority Group B: Frontend Reliability & State Architecture

#### 4. Finding H3: Infinite Loading Deadlock in `FinancialDataContext.tsx`
* **Location**: [`src/context/FinancialDataContext.tsx:57-85`](file:///c:/Users/marve/.antigravity/projects/expense-tracker/src/context/FinancialDataContext.tsx#L57-L85)
* **Problem**: `loading` is set to `false` only when all 3 subscriptions (`accountsLoaded && categoriesLoaded && contactsLoaded`) succeed. If any subscription throws an error or user is offline, the error callback is swallowed in `accounts.ts` and `checkLoaded()` never fires, leaving the user permanently stuck on the loading spinner.
* **Fix**:
  1. Pass `onError` callbacks to `subscribeToAccounts`, `subscribeToCategories`, and `subscribeToContacts`.
  2. Add a fallback error state in `FinancialDataContext` with a 10-second timeout to display an error alert with a retry button instead of a frozen screen.

#### 5. Finding M5: Stack Trace Exposure in Production Error Boundary
* **Location**: [`src/components/ErrorBoundary.tsx:111-121`](file:///c:/Users/marve/.antigravity/projects/expense-tracker/src/components/ErrorBoundary.tsx#L111-L121)
* **Problem**: The error boundary renders full technical error messages and React component stacks in production.
* **Fix**: Gate the `<details>` technical stack trace accordion with `{import.meta.env.DEV && ...}`.

#### 6. Finding H7: Remove Test User Credentials from Production Bundle
* **Location**: [`src/context/AuthContext.tsx:57-74`](file:///c:/Users/marve/.antigravity/projects/expense-tracker/src/context/AuthContext.tsx#L57-L74)
* **Problem**: `dev@expensetracker.local` and `dev-password-123` are bundled into the production JavaScript artifact.
* **Fix**: Add a guard `if (!import.meta.env.DEV) throw new Error('Test login disabled in production');`.

#### 7. Finding L3: Unify State Queries with `FinancialDataContext`
* **Locations**:
  - [`src/pages/DebtTrackerPage.tsx:71-75`](file:///c:/Users/marve/.antigravity/projects/expense-tracker/src/pages/DebtTrackerPage.tsx#L71-L75)
  - [`src/pages/InvestmentsPage.tsx:95-99`](file:///c:/Users/marve/.antigravity/projects/expense-tracker/src/pages/InvestmentsPage.tsx#L95-L99)
  - [`src/pages/InsightsPage.tsx:54-61`](file:///c:/Users/marve/.antigravity/projects/expense-tracker/src/pages/InsightsPage.tsx#L54-L61)
  - [`src/pages/SettingsPage.tsx:53-56`](file:///c:/Users/marve/.antigravity/projects/expense-tracker/src/pages/SettingsPage.tsx#L53-L56)
* **Problem**: These pages bypass `useFinancialData()`, manually issuing one-off `getAccounts()` and `getContacts()` Firestore queries on every mount and on every transaction change. This creates duplicate network traffic and unnecessary Firestore billing.
* **Fix**: Replace local manual fetching with `const { accounts, categories, contacts } = useFinancialData();`.

---

### 🔵 Priority Group C: Backend & Cloud Run Deployment

#### 8. Finding H8: Add Graceful Shutdown (`SIGTERM`)
* **Location**: [`mcp-server/src/server.ts:312`](file:///c:/Users/marve/.antigravity/projects/expense-tracker/mcp-server/src/server.ts#L312)
* **Problem**: Cloud Run scales down container instances by sending `SIGTERM`. Without a listener, in-flight SSE streams and active requests are terminated abruptly.
* **Fix**:
  ```typescript
  const server = app.listen(PORT, () => ...);
  const shutdown = (signal: string) => {
      console.log(`[mcp-server] Received ${signal}. Draining SSE streams...`);
      for (const [_, s] of transports.entries()) {
          try { s.transport.close(); } catch (_) {}
      }
      transports.clear();
      server.close(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  ```

#### 9. Finding M1: Clean Dead Code in `gemini.ts`
* **Location**: [`mcp-server/src/services/gemini.ts:166-345`](file:///c:/Users/marve/.antigravity/projects/expense-tracker/mcp-server/src/services/gemini.ts#L166-L345)
* **Problem**: `runAgentChat` was the legacy function-calling loop before migrating to ADK 2.0. It is completely unused and orphaned.
* **Fix**: Delete `runAgentChat` and its 8 unused schema/handler imports.

#### 10. Finding M2: Clean Test Files from Production Build
* **Files**: `src/test-evals.ts`, `src/test-receipt-image.ts`, `src/test-receipt-schema.ts`, `src/test-server.ts`.
* **Problem**: Compiled into `mcp-server/dist/` during `npm run build`.
* **Fix**: Move them to `mcp-server/tests/` or add `"exclude": ["src/test-*.ts"]` in `mcp-server/tsconfig.json`.

---

## 4. Key Architectural Insights for Junior SWEs

1. **Transactions & Invariants**: In double-entry systems, mutating an event record (transaction) always impacts state counters (account balances). Always calculate the net adjustment:
   $$\Delta_{\text{Net}} = -\text{Impact}_{\text{Old}} + \text{Impact}_{\text{New}}$$
   and execute inside `runTransaction()`.
2. **Timezones vs Civil Dates**: When dealing with form date pickers, always format with local calendar getters (`getFullYear()`, `getMonth()`, `getDate()`) instead of `.toISOString()`.
3. **Defense in Depth**: Frontend validation is for user experience; backend validation (`Zod` + runtime guards) and database security rules (`firestore.rules`) are for security and data integrity. Never rely on the client to protect quotas or document ownership.

---

*Handoff document ready. Run `git pull origin main` on the next device to continue seamlessly.*
