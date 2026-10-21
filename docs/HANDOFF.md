# 📋 Expense Tracker — Session Handoff: Staging Release `4f6d09b`

> **Date**: October 18, 2026
> **Repository**: `imaerafukien/expense-tracker`
> **Current Branches**: `staging` (`4f6d09b`, deployed to staging) & `main` (`1ca42c3`, live production)
> **Target Audience**: Junior Developer & Next AI Pair Programmer

---

## 0. TL;DR — Where We Left Off

- **Voice Input & Audio Transcription**: Added client-side audio recording with cross-browser Opus/WebM/MP4 fallback in `useAudioTranscription`, reusable `VoiceInputButton` on both Home `FormulaBar` and Copilot `AiChatDrawer`. Backend endpoint `POST /api/transcribe-voice` uses `gemini-3.5-flash-lite` with $T=0.0$ and dynamic Firestore account/category hints for Taglish/Filipino accent disambiguation. Review-first UX: transcribed words land in the input box, never auto-sent.
- **Receipt Image & Camera Capture**: Added `ReceiptCaptureButton` with environment camera fallback on both Home `FormulaBar` and Copilot `AiChatDrawer`, with inline preview and staging support.
- **Model Migration to Gemini 3.5 Flash-Lite**: Migrated all agent system prompts, persona configs, telemetry, and UI badges to `gemini-3.5-flash-lite`.
- **Firestore ACID Transaction Fix**: Resolved read-after-write crash in `handleUpdateTransaction` and `handleDeleteTransaction` by strictly separating Phase 1 (All Reads) from Phase 2 (All Writes). Hardened mock DB in unit tests to throw immediately upon any read-after-write attempt.
- **Self-Seeding Eval Fixtures**: Added `ensureEvalUserFixtures` to `test-evals.ts` ensuring tests are 100% self-contained across emulator restarts.
- **Hardened Voice Transcription**: Added weekly limits (50/week), fallback tracking, and server-side Firestore context hints.
- **Strict Action Staging**: Restricted POST /chat/stage-action strictly to add_transaction with Zod schema validation and leaf-account verification.
- **Copilot Receipt Staging**: Added mandatory leaf-account selection and category validation prior to staging, and fixed preview URL memory leaks.
- **FormulaBar Inline Receipt Preview**: Added inline thumbnail strip with Review & Scan and Esc cancellation.
- **Centralized Model Config**: Created mcp-server/src/config/models.ts and src/constants/ai.ts to eliminate scattered model strings.
- Passed all quality gates: 16/16 smoke eval cases (100% pass), 16/16 unit tests (100% pass), 0 ESLint errors, 0 TypeScript errors.

### Status & Deployments

1. **Committed to Staging**:
   - `staging`: Commit `4f6d09b` pushed to `origin/staging` ✅
2. **Deployed to Staging Environment Only**: `./deploy.ps1 -Environment staging` ✅
   - Preview Channel: [https://meowie-accounts-b85ee--staging-jjwbvn8h.web.app](https://meowie-accounts-b85ee--staging-jjwbvn8h.web.app)
   - Staging Cloud Run Backend: [https://expense-tracker-mcp-staging-hdfzn32zha-uc.a.run.app](https://expense-tracker-mcp-staging-hdfzn32zha-uc.a.run.app)
   - Staging Database: `staging-db`
3. **Live Verification**: Staging health check returning HTTP 200 OK ✅. Production (`main`) remained untouched as requested.


---

## 1. Review Findings (commit `c62beb2`)

Legend: ✅ fixed (uncommitted) · ⏳ open · ❌ false positive (dropped)

### Spec axis (vs `SPECS.md`)

| # | Severity | Finding | Status |
|---|---|---|---|
| S1 | 🔴 High | `/transactions` route redirected to `/` and sidebar link removed, leaving `TransactionsPage.tsx` unreachable while the same commit edited 239 lines of it. **User confirmed this was intentional** (Transactions merged into Home). | ✅ Page deleted after feature-parity check (8/8 capabilities exist on Home). SPECS/CONTRIBUTING updated. |
| S2 | 🔴 High | **Global search broken (regression found during fixes)**: Topbar navigated to `/transactions?q=…`; the redirect dropped `?q=`, and Home kept the filter only in local `useState`. Search silently did nothing. | ✅ Fixed — see §2. |
| S3 | 🟠 Medium | Quick-add (`FormulaBar` → `Dashboard.handleDirectActionCreate`) **assumed missing fields**: defaulted account to `accounts[0]` (could be a parent group like "BPI") and category to `'Food & Dining'`. Violates SPECS guardrails #3 (*Explicit Confirmation*) and #5 (*Account Hierarchy*). Mitigation: it only pre-filled the modal; user still had to confirm. | ✅ Fixed — see §2. |
| S4 | 🟡 Low | Scope creep: `src/firebase/users.ts` changed seeded colors and added `element` to default categories in a UI commit. `element` is a valid optional field on `Category`. | ⏳ Accepted as-is; just be aware it's a data change. |
| — | — | Claimed Dashboard lost hierarchical category breakdown / grouped accounts / "(Direct)" rows. | ❌ False positive — verified `HEAD~1:src/pages/Dashboard.tsx` never had them (they live in Insights/Settings). |
| — | — | Claimed `sortOrder` missing from category seeding. | ❌ Pre-existing, not introduced by this commit. |

### Standards axis (vs `CONTRIBUTING.md` + Fowler smell baseline)

| # | Type | Finding | Status |
|---|---|---|---|
| T1 | Hard | New `alert()` in `SheetLedger.tsx` (rule: UI errors display inline). | ✅ Replaced with dismissible inline banner (`role="alert"`). |
| T2 | Hard | New `alert()` + unsafe `as unknown as Transaction` cast in `TransactionsPage.tsx`. | ✅ Moot — file deleted. |
| T3 | Hard | New reusable components used `export default` (rule: named exports for reusable components). | ✅ `FormulaBar`, `SheetLedger`, `SheetSummaryRibbon` now named exports. |
| T4 | Hard | `Dashboard.tsx` imports not in the 7-group order. | ✅ Reordered. |
| T5 | Judgement | Possible Divergent Change: `parseQuickAddCommand` (pure parsing) lived inside a UI component. | ✅ Moved to `src/utils/quickAddParser.ts`. |
| T6 | Prod risk | `Topbar.tsx` statically imported `devMockData.ts` (~47 KB, grew in this commit) → shipped to prod. | ✅ Dynamic `import()` behind `import.meta.env.DEV` guard; verified absent from `dist/`. |

---

## 2. Uncommitted Changes (what the fixes did)

```
 M CONTRIBUTING.md                 # example path TransactionsPage.tsx -> InvestmentsPage.tsx
 M SPECS.md                        # "transaction page" -> "Home page"; merge note added
 M src/App.tsx                     # LegacyTransactionsRedirect preserves ?q= on /transactions
 M src/components/FormulaBar.tsx   # named export; parser moved out
 M src/components/SheetLedger.css  # inline error banner styles (existing tokens)
 M src/components/SheetLedger.tsx  # inline error banner; named export
 M src/components/SheetSummaryRibbon.tsx  # named export
 M src/components/Topbar.tsx       # search -> /?q=…; lazy devMockData import
 M src/pages/Dashboard.tsx         # URL ?q= is filter source of truth; strict quick-add resolution
 D src/pages/TransactionsPage.tsx
?? src/utils/quickAddParser.ts     # NEW
```

### Key design decisions (and why)

- **URL is the single source of truth for the ledger filter.** `Dashboard` reads `useSearchParams().get('q')`; `handleFilterChange` writes with `{ replace: true }` (no history spam). The bug existed because Topbar and Home each held their own copy of "the search". Bonus: searches survive reloads and are shareable. Known quirk: a whitespace-only filter clears `q`, so you can't type a *leading* space — harmless.
- **Quick-add never guesses.** `src/utils/quickAddParser.ts` exports:
  - `parseQuickAddCommand(text)` — same regex behaviour as before.
  - `resolveLeafAccountName(hint, accounts)` — uses `getLeafAccounts` (`src/utils/accountHierarchy.ts`); rejects parent-group names; exact match first, substring only if it yields exactly one leaf; else `''`.
  - `resolveCategoryName(hint, categories)` — exact case-insensitive single match; else `''`.
  - Empty strings are safe: `validateTransactionForm` (`src/utils/validators.ts`) rejects empty account/category, and `AddTransactionModal` renders `''` as the disabled "Select …" placeholder. A pre-filled quick-add has no `id`, so the modal **creates** (not updates).
- **Legacy route kept.** `/transactions` still redirects to `/` (with query string) so old bookmarks work.

---

## 3. Manual Smoke Test Checklist (do before committing)

Run `npm run emulators` + `npm run dev`, then:

- [ ] Topbar search "coffee" → lands on `/?q=coffee`, FormulaBar shows "coffee", ledger filtered.
- [ ] Visit `/transactions?q=coffee` directly → redirected to `/?q=coffee`, still filtered.
- [ ] Clear the filter → `q` removed from URL, full ledger shows.
- [ ] Quick-add `100 Coffee on BPI` (parent group) → modal opens, **Account blank**, Category blank; Save shows field errors.
- [ ] Quick-add `100 Coffee on <exact leaf account name>` → Account pre-selected; Save creates a **new** transaction.
- [ ] Delete a transaction with emulator stopped/offline → red inline banner appears; ✕ dismisses it.
- [ ] Sidebar has no "Transactions" link; "Home" works.
- [ ] (Dev only) "Seed emulator" button in Topbar still works.

---

## 4. Open Items / Backlog

### Completed cleanups
1. **Removed `src/components/RecentTransactions.tsx` (+ `.css`)**: dead code after Home switched to `SheetLedger`. Fully purged.

### Pre-existing issues found during review (not introduced by `c62beb2`, non-blocking)
2. `src/firebase/users.ts` — `initializeUserData` catches and **swallows** errors (CONTRIBUTING: Firebase helpers log and rethrow); also writes without `cleanFirestoreData()`.
3. `src/pages/SettingsPage.tsx` (~L192-205, ~L308-320) — queries Firestore `transactions` directly in UI handlers instead of via `src/firebase/*` service layer.
4. Remaining `alert()` usages: `RecentTransactions.tsx`, `Topbar.tsx` (dev seed success msg), `InvestmentsPage.tsx`, `SettingsPage.tsx`.
5. Component size: `SettingsPage.tsx` (~1,455 lines) and `InsightsPage.tsx` (~1,038 lines) exceed the ~300-line guideline.
6. Other reusable components (`Sidebar`, etc.) still use `export default` — only the three new ones were converted.
7. Default categories lack `sortOrder` (SPECS line ~77).

### Tooling gaps
8. **No automated tests.** `quickAddParser.ts` is pure and an ideal first target for Vitest unit tests (see the `tdd` skill).
9. `docs/agents/issue-tracker.md` is missing — needed by the `code-review` skill to link commits to issues (run `/setup-matt-pocock-skills`).

### Carried over from previous roadmap (Sept 30)
10. **Auth on MCP `POST /messages`**: add `authenticateToken` middleware to SSE JSON-RPC posting.
11. **CORS whitelist**: replace `cors({ origin: '*' })` in `mcp-server/src/server.ts` with a strict allowlist.
12. **Monthly financial closing**: one-click month-end roll-forward of balances.
13. **Investment analytics**: dividend yield + annualized ROI charts.

---

## 5. Environments & Live Endpoints

| Environment | Frontend URL | Backend MCP Server (Cloud Run) | Database |
| :--- | :--- | :--- | :--- |
| **Production** | [https://meowie-accounts-b85ee.web.app](https://meowie-accounts-b85ee.web.app) | `expense-tracker-mcp` (`us-central1`) | `(default)` |
| **Staging** | [https://meowie-accounts-b85ee--staging-kic28ltb.web.app](https://meowie-accounts-b85ee--staging-kic28ltb.web.app) | `expense-tracker-mcp-staging` (`us-central1`) | `staging-db` |
| **Local Emulators** | `http://localhost:5173` | `http://localhost:8080` | Local Emulators (`127.0.0.1:8088`) |

## 6. Local Development Quick-Start

```bash
# 1. Start Firebase Local Emulators
npm run emulators

# 2. In a second terminal, start MCP Server
cd mcp-server
npm run dev

# 3. In a third terminal, start Vite Frontend
npm run dev
```

Quality checks before pushing:
```bash
npm run check-all   # lint + typecheck
npm run build       # full production build
```

---

*Handoff updated October 3, 2026 after code review of `c62beb2`. Fixes are uncommitted — start at §0.*
