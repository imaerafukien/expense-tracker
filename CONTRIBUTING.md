# Contributing to Expense Tracker

> **Purpose**: This document defines the coding standards and conventions for this project. It serves as the source of truth for both human developers and AI agents working on the codebase. Follow these rules when writing or reviewing code.

---

## Project Structure

```
src/
├── components/       # Reusable UI widgets (modals, pickers, cards)
├── contexts/         # React context providers (auth, theme)
├── firebase/         # Firestore data access layer (one file per entity)
├── pages/            # Route-level page components
├── types/            # Shared TypeScript type definitions
└── utils/            # Pure utility functions (no React, no Firebase)

mcp-server/
├── config/
│   ├── personas/     # Copilot personality definitions (markdown)
│   └── skills/       # Copilot skill instructions (markdown)
├── evals/            # Evaluation test sets (JSON)
└── src/              # Server source code
    ├── agent/        # Copilot agent logic
    └── tools/        # MCP tool definitions
```

### Where does new code go?

| What you're adding | Where it goes |
|---|---|
| A new page/route | `src/pages/<Feature>Page.tsx` |
| A reusable widget | `src/components/<Feature><Widget>.tsx` |
| Firestore CRUD for a new entity | `src/firebase/<entity>.ts` |
| Pure logic (no React/Firebase) | `src/utils/<domain>.ts` |
| Shared types/interfaces | `src/types/<domain>.ts` |
| A new MCP tool | `mcp-server/src/tools/index.ts` |
| A new copilot skill | `mcp-server/config/skills/<skill-name>/SKILL.md` |

---

## Naming Conventions

### Files

| Type | Convention | Example |
|---|---|---|
| Page component | `<Feature>Page.tsx` | `InvestmentsPage.tsx` |
| UI component | `<Feature><Widget>.tsx` | `CategoryPicker.tsx`, `AddTransactionModal.tsx` |
| Firebase helper | `<entity>.ts` (camelCase) | `categories.ts`, `accounts.ts` |
| Utility module | `<domain>.ts` (camelCase) | `categoryTree.ts`, `accountHierarchy.ts` |
| Type definitions | `<domain>.ts` (camelCase) | `accounting.ts` |

### Code Identifiers

| Type | Convention | Example |
|---|---|---|
| Components | PascalCase | `CategoryPicker`, `SettingsPage` |
| Interfaces / Types | PascalCase, no `I` prefix | `Category`, `AccountGroup` |
| Functions | camelCase, `verbNoun` pattern | `addCategory`, `buildCategoryTree` |
| Firebase subscriptions | `subscribeTo<Entity>` | `subscribeToCategories` |
| CRUD operations | `add*`, `update*`, `delete*` | `addTransaction`, `updateAccount` |
| Boolean variables | `is*` or `has*` prefix | `isOpen`, `hasChildren` |
| Event handlers | `handle<Action>` | `handleSaveCategoryEdit`, `handleDeleteCategory` |
| MCP tool names | `snake_case` | `add_transaction`, `get_spending_summary` |

---

## React Patterns

### Components

- **Functional components only.** No class components.
- Export with `export default` for pages, named export for reusable components.
- Type props with a dedicated interface at the top of the file:

```tsx
interface CategoryPickerProps {
  categories: Category[];
  selectedCategoryId?: string;
  onSelect: (categoryId: string) => void;
  filterType?: 'expense' | 'income';
}

export function CategoryPicker({ categories, selectedCategoryId, onSelect, filterType }: CategoryPickerProps) {
  // ...
}
```

### State Management

- **Local UI state**: `useState` (modals, forms, filters, selections)
- **Real-time data**: Firestore `onSnapshot` subscriptions in `useEffect`, results stored in local state
- **Auth**: `useAuth()` context hook from `src/contexts/AuthContext.tsx`

```tsx
// Standard pattern for real-time Firestore data
const [categories, setCategories] = useState<Category[]>([]);

useEffect(() => {
  if (!user) return;
  const unsubscribe = subscribeToCategories(user.uid, (cats) => {
    setCategories(cats);
  });
  return () => unsubscribe();
}, [user]);
```

### Modals

Modals receive `isOpen` and `onClose` props. The parent controls visibility:

```tsx
// Parent
const [isModalOpen, setIsModalOpen] = useState(false);
<AddTransactionModal isOpen={isModalOpen} onClose={() => setIsModalOpen(false)} />

// Modal component
interface AddTransactionModalProps {
  isOpen: boolean;
  onClose: () => void;
  // ...other props
}
```

---

## Firebase / Firestore Patterns

### Service Layer

Each domain entity has its own file in `src/firebase/` exporting:
1. CRUD functions (`add*`, `update*`, `delete*`)
2. A real-time subscription (`subscribeTo*`)

All functions take `userId` as the first parameter for multi-tenant data isolation.

### Collection Paths

All user data lives under user-scoped subcollections:

```
users/{userId}/transactions/
users/{userId}/accounts/
users/{userId}/categories/
users/{userId}/debts/
users/{userId}/investments/
```

### Error Handling

- **Firebase helpers log and rethrow** — they do not swallow errors. This lets the caller decide how to handle them:

```tsx
// In src/firebase/categories.ts
} catch (error) {
    console.error("Error fetching categories: ", error);
    throw error;
}
```

- **UI components catch and display inline** — show the error in the form, not just in console:

```tsx
// In page/component handlers
try {
  await deleteCategory(user.uid, categoryId);
} catch (error) {
  console.error('Failed to delete category:', error);
  const message = error instanceof Error ? error.message : 'An error occurred.';
  setFormError(message);  // Display in UI
}
```

### Data Sanitization

**Always sanitize before writing to Firestore.** Use `cleanFirestoreData()` from `src/firebase/helpers.ts` to strip `undefined` fields (which crash Firestore) while preserving `FieldValue` sentinels:

```typescript
import { cleanFirestoreData } from './helpers';

await addDoc(collectionRef, cleanFirestoreData(payload));
```

### Barrel Exports

All Firebase helpers are re-exported from `src/firebase/db.ts`. **UI code should import from the barrel**, not from individual files:

```typescript
// ✅ Correct
import { addTransaction, subscribeToCategories } from '../firebase/db';

// ❌ Avoid
import { addTransaction } from '../firebase/transactions';
```

### Batch Operations

Use Firestore `writeBatch` for atomic multi-document operations (no transactional reads needed):

```tsx
const batch = writeBatch(db);
batch.update(childRef, { parentCategoryId: newParentId });
batch.delete(categoryRef);
await batch.commit();
```

Use `runTransaction` when you need to read-then-write atomically. **All reads must come before all writes:**

```typescript
await runTransaction(db, async (txn) => {
  // 1. ALL READS FIRST
  const snap = await txn.get(accountRef);

  // 2. ALL WRITES AFTER
  txn.set(newDocRef, cleanFirestoreData(payload));
  txn.update(accountRef, { balance: increment(delta) });
});
```

---

## MCP Server Patterns

### Tool Definitions

Tools are registered using the MCP SDK with Zod schemas for parameter validation:

```typescript
server.tool(
  'add_transaction',                              // snake_case name
  'Add a new financial transaction...',            // Natural language description
  {
    description: z.string().describe('What the transaction is for'),
    amount: z.number().describe('Transaction amount'),
    type: z.enum(['expense', 'income']).describe('Transaction type'),
  },
  async (params, extra) => {
    // Validate → Firestore operation → return result
    return { content: [{ type: 'text', text: 'Transaction added.' }] };
  }
);
```

**Rules for new tools:**
1. Use `snake_case` for tool names
2. Every parameter must have a `.describe()` annotation — the copilot LLM reads these
3. Return results as `{ content: [{ type: 'text', text: '...' }] }`
4. Add corresponding eval cases in `mcp-server/evals/copilot.evalset.json`

### Personas & Skills

- Personas define the copilot's personality and are markdown files in `mcp-server/config/personas/`
- Skills define step-by-step instructions for tasks in `mcp-server/config/skills/<name>/SKILL.md`
- Both are loaded at runtime and injected into the Gemini system prompt

---

## Styling

- **Plain CSS with colocated stylesheets** — every component has a dedicated `.css` file with the same base name (e.g., `AddTransactionModal.tsx` + `AddTransactionModal.css`).
- **No CSS modules, Tailwind, or styled-components.**
- **CSS custom properties (design tokens)** are defined globally in `src/index.css` under `:root`:

```css
:root {
  /* Core colors */
  --bg-base: #0f172a;
  --bg-surface: #1e293b;
  --text-primary: #f8fafc;
  --accent-primary: #6366f1;

  /* Semantic colors */
  --success: #10b981;
  --danger: #ef4444;
  --warning: #f59e0b;

  /* Spacing scale */
  --space-1: 0.25rem;
  --space-2: 0.5rem;
  --space-4: 1rem;
  --space-6: 1.5rem;
}
```

- **Class naming**: Use BEM-like or descriptive hyphenated names (`.modal-overlay`, `.summary-card`, `.tx-action-wrapper`)
- **Colocated CSS import is always the last import** in a component file:

```typescript
import './AddTransactionModal.css';
```

- Global utility classes (`.btn-primary`, `.btn-secondary`, `.btn-danger`) and form input styles are defined in `src/index.css`.

---

## Import Order

Organize imports in this order, separated by blank lines. **Colocated CSS is always the last import.**

```typescript
// 1. React & framework
import React, { useState, useEffect, useMemo } from 'react';

// 2. Third-party libraries (router, icons, charts, date-fns)
import { X } from 'lucide-react';

// 3. Contexts & hooks
import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';

// 4. Firebase service layer (import from barrel: ../firebase/db)
import { addTransaction, updateTransaction } from '../firebase/db';
import type { Transaction } from '../firebase/db';

// 5. Utils & types
import { buildCategoryTree } from '../utils/categoryTree';
import { formatCurrency } from '../utils/formatters';
import { validateTransactionForm } from '../utils/validators';

// 6. Child components
import CategoryPicker from '../components/CategoryPicker';

// 7. Colocated stylesheet (ALWAYS LAST)
import './AddTransactionModal.css';
```

---

## Code Quality

### Automated Checks

- **ESLint**: Enforces syntax and best practices. Config in `eslint.config.js`.
- **TypeScript**: Strict mode enabled. Run `npm run typecheck` to verify.
- **Pre-commit**: Husky + lint-staged runs `check-all` before every commit.
- **CI**: GitHub Actions runs lint + typecheck on every push/PR to `main` and `staging`.

### Before Committing

Always run:
```bash
npm run check-all
```

### Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat(categories): add circular reference validation
fix(receipt): prevent drop while file picker is open
docs: update architecture roadmap
ci: add staging deployment workflow
```

Format: `<type>(<scope>): <description>`

Types: `feat`, `fix`, `docs`, `ci`, `refactor`, `test`, `chore`

---

## Module Design & Architecture (`codebase-design`)

- **Design Deep Modules**: Aim for modules with small, simple **interfaces** that hide substantial internal **implementation** at clean **seams**, maximizing **leverage** for callers and **locality** for maintainers.
- **No Arbitrary Line Caps**: Do not split cohesive files just to stay under a numeric line count (e.g., 300 or 500 lines). Splitting a cohesive module into shallow pass-through sub-files widens interfaces and scatters locality.
- **The Deletion Test**: Before extracting a helper or sub-module, ask whether deleting it would concentrate complexity or merely remove a pass-through layer.
- **The Interface is the Test Surface**: Place pure domain and ledger calculations behind clean module interfaces in `src/utils/` or `src/firebase/` so tests assert on observable outcomes at the module's interface rather than internal implementation state.

---

## Data Integrity Rules

When working with hierarchical data (categories, accounts):

1. **Always validate parent references** before saving — use `wouldCreateCycle()` from `categoryTree.ts`.
2. **Re-parent children atomically** when deleting a parent — use `writeBatch` to update children and delete parent in one commit.
3. **Never leave dangling references** — if a parent is deleted, children must be explicitly re-parented or promoted to root.
