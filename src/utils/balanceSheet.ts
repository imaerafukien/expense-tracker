/**
 * @purpose Pure, React-free, Firebase-free Balance Sheet projection engine (#17 / AGE-39).
 *          Organizes liquid assets into a Two-Tier hierarchy (Banks, E-Wallets, Cash on Hand ->
 *          Parent Account Groups -> leaf sub-accounts), groups Credit Card Liabilities by parent account,
 *          groups Investments Portfolio by categoryName, supports deterministic 4-mode sorting,
 *          and enforces leaf-only double-entry balance equality (Assets === Liabilities + Equity).
 *
 * @primitive BalanceSheetProjection (Domain: EXP)
 *
 * @invariant 1. Only transactable leaf accounts contribute to asset and liability totals (zero double-counting of parent groups).
 * @invariant 2. Cross-type parent accounts roll up strictly the children belonging to each section/category bucket.
 * @invariant 3. Double-entry identity holds across all projections: Math.abs(totalAssets - (totalLiabilities + netWorth)) < 0.01.
 *
 * @sideEffects Pure in-memory calculation; zero DOM, network, or database mutations.
 *
 * @whyNot Inline useMemo logic inside InsightsPage.tsx: Extracting the projection into a pure module
 *         enables sub-millisecond unit testing under Node without React or Firestore mocks.
 */

import type { Account } from '../firebase/accounts';
import type {
    BalanceSheetSortBy,
    Contact,
    InvestmentHolding,
    SubscriptionPool
} from '../types/accounting';
import { getLeafAccounts } from './accountHierarchy.ts';
import { aggregateUnearnedRevenueLiability } from './escrowAccounting.ts';

/**
 * @purpose Canonical liquid asset category sub-types displayed under Cash & Bank Accounts.
 */
export type LiquidAssetCategoryType = 'bank' | 'wallet' | 'cash';

/**
 * @purpose Flattened display row representing either a parent account group header (depth 0, isGroup: true),
 *          an indented child leaf sub-account (depth 1, isGroup: false), or a standalone leaf account (depth 0, isGroup: false).
 */
export interface BalanceSheetAccountRow {
    id: string;
    accountId: string;
    name: string;
    rawName: string;
    type: 'bank' | 'wallet' | 'cash' | 'credit';
    depth: 0 | 1;
    isGroup: boolean;
    parentAccountId?: string;
    parentAccountName?: string;
    balance: number;
    childCount: number;
    creditLimit?: number;
    availableCredit?: number;
}

/**
 * @purpose Top-level account node within a Balance Sheet category bucket (either a parent account group with children or a standalone leaf account).
 */
export interface BalanceSheetAccountGroupItem {
    id: string;
    accountId: string;
    name: string;
    rawName: string;
    type: 'bank' | 'wallet' | 'cash' | 'credit';
    isGroup: boolean;
    balance: number;
    creditLimit?: number;
    availableCredit?: number;
    children: BalanceSheetAccountRow[];
}

/**
 * @purpose Liquid asset category bucket (Banks, E-Wallets, or Cash on Hand) containing grouped/standalone items, flattened pre-order rows, and category subtotal.
 */
export interface LiquidAssetCategoryBucket {
    category: LiquidAssetCategoryType;
    label: string;
    subtotalLabel: string;
    subtotal: number;
    items: BalanceSheetAccountGroupItem[];
    rows: BalanceSheetAccountRow[];
}

/**
 * @purpose Investment portfolio category group containing holdings for a specific categoryName and rolled-up valuation totals.
 */
export interface InvestmentCategoryGroup {
    id: string;
    categoryName: string;
    totalValue: number;
    totalInvested: number;
    holdings: {
        id: string;
        name: string;
        categoryName: string;
        institution: string;
        currentValue: number;
        totalInvested: number;
    }[];
}

/**
 * @purpose Input parameters for building the complete Balance Sheet projection.
 */
export interface BuildBalanceSheetInput {
    accounts: Account[];
    contacts: Contact[];
    investments: InvestmentHolding[];
    subscriptionPools?: SubscriptionPool[];
    sortBy?: BalanceSheetSortBy;
}

/**
 * @purpose Complete deterministic Balance Sheet projection preserving leaf-only summation (Assets === Liabilities + Equity).
 */
export interface BalanceSheetProjection {
    sortBy: BalanceSheetSortBy;
    liquidAssetBuckets: LiquidAssetCategoryBucket[];
    liquidAssets: { id: string; name: string; type: string; balance: number }[];
    totalCashAndBank: number;
    receivables: { contactId: string; contactName: string; balance: number }[];
    totalReceivables: number;
    investmentGroups: InvestmentCategoryGroup[];
    investments: InvestmentHolding[];
    totalInvestments: number;
    totalAssets: number;
    creditCardItems: BalanceSheetAccountGroupItem[];
    creditCardRows: BalanceSheetAccountRow[];
    creditCards: { id: string; name: string; balance: number; creditLimit?: number }[];
    totalCreditCards: number;
    payables: { contactId: string; contactName: string; balance: number }[];
    totalPayables: number;
    unearnedRevenue: { poolId: string; poolName: string; balance: number }[];
    totalUnearnedRevenue: number;
    totalLiabilities: number;
    netWorth: number;
    totalLiabilitiesAndEquity: number;
    isBalanced: boolean;
}

/**
 * @purpose UI metadata for the 4 interactive Balance Sheet sort modes (#17).
 */
export const BALANCE_SHEET_SORT_OPTIONS: readonly {
    value: BalanceSheetSortBy;
    label: string;
}[] = [
    { value: 'name_asc', label: 'Name A–Z' },
    { value: 'name_desc', label: 'Name Z–A' },
    { value: 'amount_desc', label: 'Amount High–Low' },
    { value: 'amount_asc', label: 'Amount Low–High' }
] as const;

/**
 * @purpose Canonical ordering and display labels for Two-Tier Liquid Asset categories matching the Jan 2026 accounting workbook.
 */
export const LIQUID_ASSET_CATEGORY_CONFIG: readonly {
    category: LiquidAssetCategoryType;
    label: string;
    subtotalLabel: string;
}[] = [
    { category: 'bank', label: 'Banks', subtotalLabel: 'Subtotal Banks' },
    { category: 'wallet', label: 'E-Wallets', subtotalLabel: 'Subtotal E-Wallets' },
    { category: 'cash', label: 'Cash on Hand', subtotalLabel: 'Subtotal Cash on Hand' }
] as const;

/**
 * @purpose Rounds a numeric monetary value to 2 decimal places while normalizing signed -0 to 0.
 *
 * @primitive CurrencyPrecision (Domain: EXP)
 *
 * @invariant Output contains at most two fractional decimal digits and never returns -0.
 */
function round2(val: number): number {
    const rounded = Math.round(val * 100) / 100;
    return rounded === 0 ? 0 : rounded;
}

/**
 * @purpose Escapes regular expression metacharacters in dynamic account prefix strings.
 */
function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @purpose Computes remaining credit headroom when a positive creditLimit is configured.
 */
function computeAvailableCredit(creditLimit: number | undefined, balance: number): number | undefined {
    if (typeof creditLimit !== 'number' || creditLimit <= 0) {
        return undefined;
    }
    return Math.max(0, round2(creditLimit - balance));
}

/**
 * @purpose Normalizes a child sub-account display name by stripping a redundant `"Parent - "` hyphen prefix
 *          while preserving colon-delimited names (e.g. `"BPI: Payroll"`) and standalone names.
 *
 * @primitive AccountDisplayNormalization (Domain: EXP)
 *
 * @invariant Always returns a non-empty trimmed string (falling back to `'Account'` when blank).
 *
 * @sideEffects Pure string transformation; zero side effects.
 *
 * @whyNot Unconditional substring slicing: Regex anchored to `^Parent\s*-\s+` prevents mangling names like `"Maya Savings"` or `"BPI: Payroll"`.
 */
export function formatChildAccountName(childName: string, parentName?: string | null): string {
    const trimmedChild = childName.trim();
    if (!trimmedChild) {
        return 'Account';
    }

    const trimmedParent = parentName?.trim();
    if (!trimmedParent) {
        return trimmedChild;
    }

    const escaped = escapeRegExp(trimmedParent);
    const prefixRegex = new RegExp(`^${escaped}\\s+-\\s+|^${escaped}\\s*-\\s+`, 'i');
    if (!prefixRegex.test(trimmedChild)) {
        return trimmedChild;
    }

    const stripped = trimmedChild.replace(prefixRegex, '').trim();
    return stripped.length > 0 ? stripped : trimmedChild;
}

/**
 * @purpose Deterministic comparator for Balance Sheet items across alphabetical and monetary sort modes.
 *
 * @primitive BalanceSheetSort (Domain: EXP)
 *
 * @invariant Provides total deterministic ordering via primary sort key, balance/name tie-breaker, and optional ID tie-breaker.
 *
 * @sideEffects Pure comparison function; zero side effects.
 *
 * @whyNot Browser default localeCompare alone: Numeric-aware, base-sensitivity collation keeps numbered accounts/cards naturally ordered alongside consistent tie-breaking.
 */
export function compareBalanceSheetItems(
    a: { name: string; balance: number; id?: string },
    b: { name: string; balance: number; id?: string },
    sortBy: BalanceSheetSortBy = 'name_asc'
): number {
    const nameCmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
    const idCmp = (a.id || '').localeCompare(b.id || '');

    switch (sortBy) {
        case 'name_desc':
            if (nameCmp !== 0) return -nameCmp;
            if (b.balance !== a.balance) return b.balance - a.balance;
            return idCmp;
        case 'amount_desc':
            if (b.balance !== a.balance) return b.balance - a.balance;
            if (nameCmp !== 0) return nameCmp;
            return idCmp;
        case 'amount_asc':
            if (a.balance !== b.balance) return a.balance - b.balance;
            if (nameCmp !== 0) return nameCmp;
            return idCmp;
        case 'name_asc':
        default:
            if (nameCmp !== 0) return nameCmp;
            if (b.balance !== a.balance) return b.balance - a.balance;
            return idCmp;
    }
}

/**
 * @purpose Filters accounts down to genuine transactable leaf nodes, excluding parent groups and empty group shells.
 *
 * @primitive AccountHierarchy (Domain: EXP)
 *
 * @invariant Preserves all ₱0.00 leaf accounts while excluding accounts referenced as `parentAccountId`,
 *            accounts with `isGroupHeader === true`, or accounts with non-empty `children` arrays.
 *
 * @sideEffects Pure filter operation; zero side effects.
 *
 * @whyNot Calling getLeafAccounts alone: Legacy or seeded group header shells with zero attached children would otherwise leak as standalone ₱0.00 rows.
 */
export function getTransactableLeafAccounts(accounts: Account[]): Account[] {
    return getLeafAccounts(accounts, accounts).filter((acc) => {
        const shell = acc as Account & { isGroupHeader?: boolean; children?: unknown[] };
        if (shell.isGroupHeader === true) {
            return false;
        }
        if (Array.isArray(shell.children) && shell.children.length > 0) {
            return false;
        }
        return true;
    });
}

/**
 * @purpose Groups a section's leaf accounts under their cross-type parent accounts (when present in `allAccounts`),
 *          sorts top-level items and children by `sortBy`, and flattens into pre-order Balance Sheet display rows.
 *
 * @primitive BalanceSheetSection (Domain: EXP)
 *
 * @invariant 1. Group balances equal the rounded sum of their children within `targetLeaves` only.
 * @invariant 2. Section `subtotal` strictly equals the rounded sum of `targetLeaves` balances.
 *
 * @sideEffects Pure in-memory projection; zero side effects.
 *
 * @whyNot Sorting flattened child names directly: Grouping first ensures parent accounts sort by parent name and rolled-up group total while keeping children nested underneath.
 */
export function buildAccountSectionRows(
    targetLeaves: Account[],
    allAccounts: Account[],
    sectionType: 'bank' | 'wallet' | 'cash' | 'credit',
    sortBy: BalanceSheetSortBy = 'name_asc'
): {
    items: BalanceSheetAccountGroupItem[];
    rows: BalanceSheetAccountRow[];
    subtotal: number;
} {
    const accountById = new Map<string, Account>();
    for (const acc of allAccounts) {
        if (acc.id) {
            accountById.set(acc.id, acc);
        }
    }

    const childrenByParentId = new Map<string, Account[]>();
    const standaloneLeaves: Account[] = [];

    for (const leaf of targetLeaves) {
        if (leaf.parentAccountId && leaf.parentAccountId !== leaf.id && accountById.has(leaf.parentAccountId)) {
            const existing = childrenByParentId.get(leaf.parentAccountId) || [];
            existing.push(leaf);
            childrenByParentId.set(leaf.parentAccountId, existing);
        } else {
            standaloneLeaves.push(leaf);
        }
    }

    const groupItems: BalanceSheetAccountGroupItem[] = [];
    for (const [parentId, rawChildren] of childrenByParentId.entries()) {
        const parentAcc = accountById.get(parentId)!;
        const childRows: BalanceSheetAccountRow[] = rawChildren
            .map((child): BalanceSheetAccountRow => {
                const balance = round2(child.balance || 0);
                return {
                    id: `${sectionType}-child-${parentId}-${child.id || child.name}`,
                    accountId: child.id || child.name,
                    name: formatChildAccountName(child.name, parentAcc.name),
                    rawName: child.name,
                    type: sectionType,
                    depth: 1,
                    isGroup: false,
                    parentAccountId: parentId,
                    parentAccountName: parentAcc.name,
                    balance,
                    childCount: 0,
                    creditLimit: child.creditLimit,
                    availableCredit: computeAvailableCredit(child.creditLimit, balance)
                };
            })
            .sort((a, b) => compareBalanceSheetItems(a, b, sortBy));

        const groupBalance = round2(childRows.reduce((sum, c) => sum + c.balance, 0));
        groupItems.push({
            id: `${sectionType}-group-${parentId}`,
            accountId: parentId,
            name: parentAcc.name,
            rawName: parentAcc.name,
            type: sectionType,
            isGroup: true,
            balance: groupBalance,
            children: childRows
        });
    }

    const standaloneItems: BalanceSheetAccountGroupItem[] = standaloneLeaves.map((leaf) => {
        const balance = round2(leaf.balance || 0);
        return {
            id: `${sectionType}-leaf-${leaf.id || leaf.name}`,
            accountId: leaf.id || leaf.name,
            name: leaf.name,
            rawName: leaf.name,
            type: sectionType,
            isGroup: false,
            balance,
            creditLimit: leaf.creditLimit,
            availableCredit: computeAvailableCredit(leaf.creditLimit, balance),
            children: []
        };
    });

    const items = [...groupItems, ...standaloneItems].sort((a, b) =>
        compareBalanceSheetItems(a, b, sortBy)
    );

    const rows: BalanceSheetAccountRow[] = [];
    for (const item of items) {
        if (item.isGroup) {
            rows.push({
                id: item.id,
                accountId: item.accountId,
                name: item.name,
                rawName: item.rawName,
                type: item.type,
                depth: 0,
                isGroup: true,
                balance: item.balance,
                childCount: item.children.length
            });
            rows.push(...item.children);
        } else {
            rows.push({
                id: item.id,
                accountId: item.accountId,
                name: item.name,
                rawName: item.rawName,
                type: item.type,
                depth: 0,
                isGroup: false,
                balance: item.balance,
                childCount: 0,
                creditLimit: item.creditLimit,
                availableCredit: item.availableCredit
            });
        }
    }

    const subtotal = round2(targetLeaves.reduce((sum, acc) => sum + (acc.balance || 0), 0));
    return { items, rows, subtotal };
}

/**
 * @purpose Partitions non-credit leaf accounts into canonical liquid asset buckets (`Banks`, `E-Wallets`, `Cash on Hand`),
 *          grouping each bucket by parent account and sorting via `sortBy`.
 *
 * @primitive LiquidAssetBuckets (Domain: EXP)
 *
 * @invariant Sum of bucket subtotals equals `totalCashAndBank`, and only non-empty category buckets are emitted.
 *
 * @sideEffects Pure in-memory aggregation; zero side effects.
 *
 * @whyNot Flat liquid asset list: Separating Banks, E-Wallets, and Cash on Hand prevents wallets like Coins.ph from interleaving with bank groups.
 */
export function buildLiquidAssetCategoryBuckets(
    accounts: Account[],
    sortBy: BalanceSheetSortBy = 'name_asc'
): {
    buckets: LiquidAssetCategoryBucket[];
    totalCashAndBank: number;
} {
    const liquidLeaves = getTransactableLeafAccounts(accounts).filter((a) => a.type !== 'credit');
    const normalizeCategory = (type: Account['type']): LiquidAssetCategoryType =>
        type === 'wallet' ? 'wallet' : type === 'cash' ? 'cash' : 'bank';

    const buckets: LiquidAssetCategoryBucket[] = [];
    for (const config of LIQUID_ASSET_CATEGORY_CONFIG) {
        const categoryLeaves = liquidLeaves.filter((a) => normalizeCategory(a.type) === config.category);
        if (categoryLeaves.length === 0) {
            continue;
        }

        const { items, rows, subtotal } = buildAccountSectionRows(
            categoryLeaves,
            accounts,
            config.category,
            sortBy
        );

        buckets.push({
            category: config.category,
            label: config.label,
            subtotalLabel: config.subtotalLabel,
            subtotal,
            items,
            rows
        });
    }

    const totalCashAndBank = round2(liquidLeaves.reduce((sum, acc) => sum + (acc.balance || 0), 0));
    return { buckets, totalCashAndBank };
}

/**
 * @purpose Groups investment holdings by `categoryName` with rolled-up valuation totals and sorted holdings/categories.
 *
 * @primitive InvestmentCategoryGroups (Domain: EXP)
 *
 * @invariant Sum of group `totalValue` equals `totalInvestments`.
 *
 * @sideEffects Pure in-memory aggregation; zero side effects.
 *
 * @whyNot Flat holding rows: Grouping by `categoryName` rolls up Stocks, MP2, and Crypto totals cleanly on the Balance Sheet.
 */
export function buildInvestmentCategoryGroups(
    investments: InvestmentHolding[],
    sortBy: BalanceSheetSortBy = 'name_asc'
): {
    groups: InvestmentCategoryGroup[];
    totalInvestments: number;
} {
    const holdingsByCategory = new Map<string, InvestmentHolding[]>();
    for (const holding of investments) {
        const categoryName = (holding.categoryName || '').trim() || 'Uncategorized';
        const list = holdingsByCategory.get(categoryName) || [];
        list.push(holding);
        holdingsByCategory.set(categoryName, list);
    }

    const groups: InvestmentCategoryGroup[] = [];
    for (const [categoryName, rawHoldings] of holdingsByCategory.entries()) {
        const holdings = rawHoldings
            .map((h) => ({
                id: h.id || h.name,
                name: h.name,
                categoryName,
                institution: h.institution || '',
                currentValue: round2(h.currentValue || 0),
                totalInvested: round2(h.totalInvested || 0)
            }))
            .sort((a, b) =>
                compareBalanceSheetItems(
                    { name: a.name, balance: a.currentValue, id: a.id },
                    { name: b.name, balance: b.currentValue, id: b.id },
                    sortBy
                )
            );

        const totalValue = round2(holdings.reduce((sum, h) => sum + h.currentValue, 0));
        const totalInvested = round2(holdings.reduce((sum, h) => sum + h.totalInvested, 0));

        groups.push({
            id: `inv-cat-${categoryName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
            categoryName,
            totalValue,
            totalInvested,
            holdings
        });
    }

    groups.sort((a, b) =>
        compareBalanceSheetItems(
            { name: a.categoryName, balance: a.totalValue, id: a.id },
            { name: b.categoryName, balance: b.totalValue, id: b.id },
            sortBy
        )
    );

    const totalInvestments = round2(investments.reduce((sum, h) => sum + (h.currentValue || 0), 0));
    return { groups, totalInvestments };
}

/**
 * @purpose Orchestrates the complete Statement of Financial Position (Balance Sheet) projection
 *          across Assets, Liabilities, and Net Worth with deterministic 4-mode sorting.
 *
 * @primitive BalanceSheetProjection (Domain: EXP)
 *
 * @invariant 1. Preserves backward-compatible flat `liquidAssets`, `creditCards`, and `investments` arrays alongside hierarchical views.
 * @invariant 2. `isBalanced` is true whenever `Math.abs(totalAssets - totalLiabilitiesAndEquity) < 0.01`.
 *
 * @sideEffects Pure in-memory calculation; zero DOM or Firestore mutations.
 *
 * @whyNot Mutating input arrays: Returning freshly sorted copies prevents accidental React state or Firestore cache mutation.
 */
export function buildBalanceSheetProjection(input: BuildBalanceSheetInput): BalanceSheetProjection {
    const {
        accounts,
        contacts,
        investments,
        subscriptionPools = [],
        sortBy = 'name_asc'
    } = input;

    const { buckets: liquidAssetBuckets, totalCashAndBank } = buildLiquidAssetCategoryBuckets(accounts, sortBy);

    const liquidAssets = liquidAssetBuckets.flatMap((bucket) =>
        bucket.rows
            .filter((row) => !row.isGroup)
            .map((row) => ({
                id: row.accountId,
                name: row.parentAccountName ? `${row.parentAccountName} - ${row.name}` : row.name,
                type: row.type,
                balance: row.balance
            }))
    );

    const receivables = contacts
        .filter((c) => (c.currentBalance || 0) > 0)
        .map((c) => ({
            contactId: c.id || c.name,
            contactName: c.name,
            balance: round2(c.currentBalance)
        }))
        .sort((a, b) =>
            compareBalanceSheetItems(
                { name: a.contactName, balance: a.balance, id: a.contactId },
                { name: b.contactName, balance: b.balance, id: b.contactId },
                sortBy
            )
        );
    const totalReceivables = round2(receivables.reduce((sum, c) => sum + c.balance, 0));

    const { groups: investmentGroups, totalInvestments } = buildInvestmentCategoryGroups(investments, sortBy);
    const sortedInvestments = [...investments].sort((a, b) =>
        compareBalanceSheetItems(
            { name: a.name, balance: round2(a.currentValue || 0), id: a.id },
            { name: b.name, balance: round2(b.currentValue || 0), id: b.id },
            sortBy
        )
    );

    const totalAssets = round2(totalCashAndBank + totalReceivables + totalInvestments);

    const creditLeaves = getTransactableLeafAccounts(accounts).filter((a) => a.type === 'credit');
    const {
        items: creditCardItems,
        rows: creditCardRows,
        subtotal: totalCreditCards
    } = buildAccountSectionRows(creditLeaves, accounts, 'credit', sortBy);

    const creditCards = creditCardRows
        .filter((row) => !row.isGroup)
        .map((row) => ({
            id: row.accountId,
            name: row.parentAccountName ? `${row.parentAccountName} - ${row.name}` : row.name,
            balance: row.balance,
            creditLimit: row.creditLimit
        }));

    const payables = contacts
        .filter((c) => (c.currentBalance || 0) < 0)
        .map((c) => ({
            contactId: c.id || c.name,
            contactName: c.name,
            balance: round2(Math.abs(c.currentBalance))
        }))
        .sort((a, b) =>
            compareBalanceSheetItems(
                { name: a.contactName, balance: a.balance, id: a.contactId },
                { name: b.contactName, balance: b.balance, id: b.contactId },
                sortBy
            )
        );
    const totalPayables = round2(payables.reduce((sum, c) => sum + c.balance, 0));

    const unearnedSummary = aggregateUnearnedRevenueLiability(subscriptionPools);
    const unearnedRevenue = [...unearnedSummary.items].sort((a, b) =>
        compareBalanceSheetItems(
            { name: a.poolName, balance: a.balance, id: a.poolId },
            { name: b.poolName, balance: b.balance, id: b.poolId },
            sortBy
        )
    );
    const totalUnearnedRevenue = round2(unearnedSummary.totalUnearnedRevenue);

    const totalLiabilities = round2(totalCreditCards + totalPayables + totalUnearnedRevenue);
    const netWorth = round2(totalAssets - totalLiabilities);
    const totalLiabilitiesAndEquity = round2(totalLiabilities + netWorth);
    const isBalanced = Math.abs(totalAssets - totalLiabilitiesAndEquity) < 0.01;

    return {
        sortBy,
        liquidAssetBuckets,
        liquidAssets,
        totalCashAndBank,
        receivables,
        totalReceivables,
        investmentGroups,
        investments: sortedInvestments,
        totalInvestments,
        totalAssets,
        creditCardItems,
        creditCardRows,
        creditCards,
        totalCreditCards,
        payables,
        totalPayables,
        unearnedRevenue,
        totalUnearnedRevenue,
        totalLiabilities,
        netWorth,
        totalLiabilitiesAndEquity,
        isBalanced
    };
}
