/**
 * @purpose Pure deterministic accounting engine for shared subscription escrow pools and unearned revenue liabilities.
 *          Calculates leaf account resolution, deposit allocation, member runway, master bill drawdowns with
 *          shortfall receivables, early exit refunds, atomic reversal deltas, and GAAP P&L/Balance Sheet aggregations.
 *
 * @primitive SubscriptionEscrow (Domain: EXP)
 *
 * @invariant 1. Total pool escrow equals the sum of individual non-negative member escrow balances.
 * @invariant 2. Advance escrow deposits yield 0 operating revenue and are classified as Unearned Revenue liabilities.
 * @invariant 3. Master bill payments offset operating expense by member escrow drawdowns and shortfall receivables,
 *              ensuring host net operating expense strictly equals the host's personal seat share.
 * @invariant 4. Reversing an escrow deposit is prohibited if subsequent drawdowns have consumed the funds.
 *
 * @sideEffects Pure mathematical transformations; zero DOM, network, or database mutations.
 *
 * @whyNot Embedded in UI/Firestore hooks: Pure deterministic calculation functions guarantee 100% unit-testable
 *         financial invariant guarantees decoupled from Firebase SDK lifecycle.
 */

import type { Account } from '../firebase/accounts';
import type {
    DebtRecord,
    EscrowMember,
    EscrowMemberDrawdown,
    EscrowLedgerEntry,
    SubscriptionPool
} from '../types/accounting';
import type { Transaction } from '../firebase/transactions';
import { isContactFundedExpenseDebt } from './contactFundedExpense.ts';
import { calculateAccountBalanceDelta } from '../firebase/helpers.ts';
import { getLeafAccounts } from './accountHierarchy.ts';
import { formatCurrency } from './formatters.ts';
import { RESERVED_NON_OPERATING_CATEGORIES } from './investmentMath.ts';
import {
    buildCategoryTree,
    flattenCategoryTree,
    resolveCategoryHierarchyPath,
    type CategoryHierarchyRef
} from './categoryTree.ts';

/**
 * @purpose Default transaction category name for advance subscription escrow financing deposits and refunds.
 */
export const ESCROW_CATEGORY_NAME = 'Subscription Escrow';

const RESERVED_POOL_BILL_CATEGORY_SET = new Set<string>(
    RESERVED_NON_OPERATING_CATEGORIES.map(c => c.trim().toLowerCase())
);

/**
 * @purpose Flattened hierarchical expense category option rendered inside Subscription Pool Combobox selectors.
 */
export interface PoolExpenseCategoryOption {
    id: string;
    label: string;
    sublabel?: string;
    ancestorPath?: string;
    depth: number;
    color?: string;
}

/**
 * @purpose Hydration classification for a subscription pool's persisted default category (M1 backward compatibility).
 */
export type PoolCategoryHydrationStatus =
    | 'matched_by_id'
    | 'matched_legacy_name'
    | 'unresolved_legacy'
    | 'stale_deleted_id'
    | 'blank';

/**
 * @purpose Deterministic result of hydrating a subscription pool's default category into an operating expense selection.
 */
export interface PoolCategoryHydrationResult {
    categoryId: string;
    categoryName: string;
    status: PoolCategoryHydrationStatus;
    isLegacyUnlinked: boolean;
    legacyLabel?: string;
}

/**
 * @purpose Validation result for a selected or submitted Subscription Pool operating expense category.
 */
export interface PoolCategoryValidationResult {
    isValid: boolean;
    category?: string;
    categoryId?: string;
    error?: string;
}

/**
 * @purpose Checks whether a category label matches a reserved non-operating system category (case-insensitive).
 *
 * @primitive SubscriptionEscrow (Domain: EXP)
 * @invariant Operating subscription pool bills may never post to reserved non-operating categories such as 'Subscription Escrow' or 'Investments'.
 * @sideEffects Pure string predicate; zero side effects.
 */
export function isReservedPoolBillCategory(name?: string | null): boolean {
    const normalized = (name || '').trim().toLowerCase();
    if (!normalized) return false;
    return RESERVED_POOL_BILL_CATEGORY_SET.has(normalized);
}

/**
 * @purpose Builds flattened hierarchical operating expense category options for Subscription Pool Combobox pickers.
 *
 * @primitive SubscriptionEscrow (Domain: EXP)
 * @invariant Excludes income categories and all RESERVED_NON_OPERATING_CATEGORIES entries.
 * @sideEffects Pure tree transformation; zero side effects.
 */
export function buildPoolExpenseCategoryOptions(
    categories: readonly CategoryHierarchyRef[] = []
): PoolExpenseCategoryOption[] {
    const operatingExpense = categories.filter(
        c => Boolean(c.id) && c.type === 'expense' && !isReservedPoolBillCategory(c.name)
    );
    if (operatingExpense.length === 0) return [];

    // Cast to satisfy buildCategoryTree's Category[] parameter while preserving structural CategoryHierarchyRef fields.
    const tree = buildCategoryTree(operatingExpense as unknown as Parameters<typeof buildCategoryTree>[0]);
    const flattened = flattenCategoryTree(tree);
    const byId = new Map<string, CategoryHierarchyRef>();
    for (const c of operatingExpense) {
        if (c.id) byId.set(c.id, c);
    }

    return flattened
        .filter(node => Boolean(node.id))
        .map(node => {
            const id = node.id as string;
            const resolved = resolveCategoryHierarchyPath({
                categoryId: id,
                categoryName: node.name,
                preferredType: 'expense',
                categories: operatingExpense
            });
            const ancestorPath = resolved.ancestorPath || undefined;
            const sublabel = ancestorPath ? `${ancestorPath} > ${node.name}` : undefined;
            const raw = byId.get(id);
            return {
                id,
                label: node.name,
                sublabel,
                ancestorPath,
                depth: node.depth,
                color: raw?.color
            };
        });
}

/**
 * @purpose Deterministically hydrates a subscription pool's persisted defaultCategory / defaultCategoryId into an operating expense selection.
 *
 * @primitive SubscriptionEscrow (Domain: EXP)
 * @invariant Zero guess-linking: ambiguous or unmatched legacy names and stale/deleted IDs return blank categoryId with isLegacyUnlinked: true.
 * @sideEffects Pure lookup; zero database writes.
 */
export function resolvePoolCategorySelection(
    pool: Pick<SubscriptionPool, 'defaultCategory' | 'defaultCategoryId'> | null | undefined,
    categories: readonly CategoryHierarchyRef[] = []
): PoolCategoryHydrationResult {
    if (!pool) {
        return {
            categoryId: '',
            categoryName: '',
            status: 'blank',
            isLegacyUnlinked: false
        };
    }

    const rawId = (pool.defaultCategoryId || '').trim();
    const rawName = (pool.defaultCategory || '').trim();

    if (!rawId && !rawName) {
        return {
            categoryId: '',
            categoryName: '',
            status: 'blank',
            isLegacyUnlinked: false
        };
    }

    const operatingExpense = categories.filter(
        c => Boolean(c.id) && c.type === 'expense' && !isReservedPoolBillCategory(c.name)
    );

    // Pass 1: Explicit defaultCategoryId takes precedence
    if (rawId) {
        const matched = operatingExpense.find(c => c.id === rawId);
        if (matched && matched.id) {
            return {
                categoryId: matched.id,
                categoryName: matched.name,
                status: 'matched_by_id',
                isLegacyUnlinked: false
            };
        }
        return {
            categoryId: '',
            categoryName: '',
            status: 'stale_deleted_id',
            isLegacyUnlinked: true,
            legacyLabel: rawName || rawId
        };
    }

    // Pass 2 [ARCH-SUNSET]: Legacy name-only pool (defaultCategoryId === undefined)
    if (isReservedPoolBillCategory(rawName)) {
        return {
            categoryId: '',
            categoryName: '',
            status: 'unresolved_legacy',
            isLegacyUnlinked: true,
            legacyLabel: rawName
        };
    }

    const resolved = resolveCategoryHierarchyPath({
        categoryName: rawName,
        preferredType: 'expense',
        categories: operatingExpense
    });

    if (resolved.matchedCategory?.id) {
        return {
            categoryId: resolved.matchedCategory.id,
            categoryName: resolved.matchedCategory.name,
            status: 'matched_legacy_name',
            isLegacyUnlinked: false
        };
    }

    return {
        categoryId: '',
        categoryName: '',
        status: 'unresolved_legacy',
        isLegacyUnlinked: true,
        legacyLabel: rawName
    };
}

/**
 * @purpose Validates that a Subscription Pool or Pay Master Bill category selection resolves to a valid operating expense category.
 *
 * @primitive SubscriptionEscrow (Domain: EXP)
 * @invariant Rejects blank, reserved non-operating, income, and unmatched/ambiguous category selections.
 * @sideEffects Pure validation; zero side effects.
 */
export function validatePoolBillCategorySelection(params: {
    categoryId?: string | null;
    categoryName?: string | null;
    categories?: readonly CategoryHierarchyRef[];
}): PoolCategoryValidationResult {
    const { categoryId, categoryName, categories = [] } = params;
    const trimmedId = (categoryId || '').trim();
    const trimmedName = (categoryName || '').trim();

    if (!trimmedId && !trimmedName) {
        return { isValid: false, error: 'Please select an operating expense category.' };
    }

    if (trimmedName && isReservedPoolBillCategory(trimmedName)) {
        return {
            isValid: false,
            error: `"${trimmedName}" is a reserved non-operating category and cannot be used for subscription pool bills.`
        };
    }

    const operatingExpense = categories.filter(
        c => Boolean(c.id) && c.type === 'expense' && !isReservedPoolBillCategory(c.name)
    );

    if (trimmedId) {
        const anyMatch = categories.find(c => c.id === trimmedId);
        if (anyMatch && anyMatch.type === 'income') {
            return {
                isValid: false,
                error: `"${anyMatch.name}" is an income category. Select an operating expense category instead.`
            };
        }
        if (anyMatch && isReservedPoolBillCategory(anyMatch.name)) {
            return {
                isValid: false,
                error: `"${anyMatch.name}" is a reserved non-operating category and cannot be used for subscription pool bills.`
            };
        }
        const matched = operatingExpense.find(c => c.id === trimmedId);
        if (!matched || !matched.id) {
            return {
                isValid: false,
                error: 'Selected category could not be found. Please choose an active expense category.'
            };
        }
        return {
            isValid: true,
            category: matched.name,
            categoryId: matched.id
        };
    }

    const resolved = resolveCategoryHierarchyPath({
        categoryName: trimmedName,
        preferredType: 'expense',
        categories: operatingExpense
    });

    if (!resolved.matchedCategory?.id) {
        return {
            isValid: false,
            error: `Category "${trimmedName}" does not match a unique operating expense category.`
        };
    }

    return {
        isValid: true,
        category: resolved.matchedCategory.name,
        categoryId: resolved.matchedCategory.id
    };
}

/**
 * @purpose Returns active (non-archived, persisted) subscription pools suitable for quick-action modals.
 *
 * @primitive SubscriptionEscrow (Domain: EXP)
 * @sideEffects Pure filter; zero side effects.
 */
export function getActiveSubscriptionPools(
    pools: readonly SubscriptionPool[] = []
): SubscriptionPool[] {
    return pools.filter(p => !p.isArchived && Boolean(p.id));
}

/**
 * @purpose Resolves the initial subscription pool when opening an EscrowModal from Home or Debts.
 *
 * @primitive SubscriptionEscrow (Domain: EXP)
 * @invariant For 'refund' action without a targetPool, prefers the first active pool holding positive escrow balance (> 0.005).
 * @sideEffects Pure selection; zero side effects.
 */
export function resolveInitialModalPool(params: {
    targetPool?: SubscriptionPool | null;
    pools?: readonly SubscriptionPool[];
    preferredAction?: 'pay_bill' | 'deposit' | 'refund';
}): SubscriptionPool | null {
    const { targetPool, pools = [], preferredAction } = params;
    if (targetPool) return targetPool;

    const activePools = getActiveSubscriptionPools(pools);
    if (activePools.length === 0) return null;

    if (preferredAction === 'refund') {
        const funded = activePools.find(p => (p.totalEscrowBalance || 0) > 0.005);
        if (funded) return funded;
    }

    return activePools[0];
}

/**
 * @purpose Formats a Date as a local calendar YYYY-MM-DD string using local Date getters (zero UTC rollover drift).
 *
 * @primitive SubscriptionEscrow (Domain: EXP)
 * @sideEffects Pure date formatting; zero side effects.
 */
export function formatLocalDateInputValue(date: Date = new Date()): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/**
 * @purpose Input parameters for computing master bill payment drawdowns across pool members.
 */
export interface MasterBillDrawdownInput {
    monthlyCost: number;
    hostMonthlyShare?: number;
    members: EscrowMember[];
    includedContactIds?: string[];
    customShares?: Record<string, number>;
}

/**
 * @purpose Result output of a master bill payment drawdown calculation.
 */
export interface MasterBillDrawdownResult {
    updatedMembers: EscrowMember[];
    memberDrawdowns: EscrowMemberDrawdown[];
    totalEscrowDrawn: number;
    totalShortfallReceivable: number;
    hostOperatingShare: number;
    newPoolTotalEscrow: number;
}

/**
 * @purpose Summary of Unearned Revenue liabilities aggregated across all active subscription pools.
 */
export interface UnearnedRevenueSummary {
    items: { poolId: string; poolName: string; balance: number }[];
    totalUnearnedRevenue: number;
}

/**
 * @purpose Minimal document reference handle decoupled from Firebase SDK types for transactional testing.
 */
export interface EscrowDocRef {
    id: string;
    path: string;
}

/**
 * @purpose Minimal document snapshot interface returned inside EscrowTx.get().
 */
export interface EscrowDocSnap<T = unknown> {
    exists(): boolean;
    data(): T | undefined;
}

/**
 * @purpose Transactional read/write surface enforcing Firestore read-before-write semantics.
 */
export interface EscrowTx {
    get<T = unknown>(ref: EscrowDocRef): Promise<EscrowDocSnap<T>>;
    set(ref: EscrowDocRef, data: Record<string, unknown>): void;
    update(ref: EscrowDocRef, data: Record<string, unknown>): void;
}

/**
 * @purpose Persistence adapter seam separating escrow bill execution from Firebase SDK globals.
 */
export interface EscrowBillStoreAdapter {
    docRef(col: 'subscription_pools' | 'accounts' | 'contacts', docId: string): EscrowDocRef;
    newDocRef(col: 'transactions' | 'escrow_entries' | 'debt_records'): EscrowDocRef;
    incrementValue(delta: number): unknown;
    timestampFromDate(date: Date): unknown;
    timestampNow(): unknown;
    cleanData<T extends Record<string, unknown>>(obj: T): T;
    runTransaction<T>(fn: (txn: EscrowTx) => Promise<T>): Promise<T>;
}

/**
 * @purpose Input parameters for executing a subscription pool master bill payment transaction.
 */
export interface ExecutePayPoolBillInput {
    poolId: string;
    amount?: number;
    accountId: string;
    category?: string;
    categoryId?: string;
    includedContactIds?: string[];
    customShares?: Record<string, number>;
    date?: Date;
    note?: string;
}

/**
 * @purpose Output summary returned after atomically committing a subscription pool master bill payment.
 */
export interface ExecutePayPoolBillResult {
    entryId: string;
    transactionId: string;
    shortfallDebtIds: string[];
    billAmount: number;
    poolName: string;
    drawdown: MasterBillDrawdownResult;
}

/**
 * @purpose User-facing summary payload for post-payment UI notice banners and CTA routing.
 */
export interface BillPaidFeedback {
    poolName: string;
    billAmount: number;
    shortfallCount: number;
    totalShortfallAmount: number;
    shortfallMemberNames: string[];
    message: string;
}

/**
 * @purpose Helper to round a floating point number to 2 decimal places.
 *
 * @primitive CurrencyPrecision (Domain: EXP)
 *
 * @invariant Result has at most two decimal digits.
 */
function round2(val: number): number {
    return Math.round(val * 100) / 100;
}

/**
 * @purpose Resolves the default leaf account ID for a subscription pool operation, preferring
 *          pool.defaultAccountId (if valid leaf) and falling back to the user's global isDefault leaf,
 *          first wallet leaf, or first available leaf account.
 *
 * @primitive AccountHierarchy (Domain: EXP)
 *
 * @invariant Only leaf accounts are transactable; parent group headers are never returned.
 *
 * @sideEffects Pure lookup; zero side effects.
 *
 * @whyNot Direct ID fallback: Prevents transactions from corrupting parent group rollup balances.
 */
export function resolveDefaultPoolLeafAccountId(
    accounts: Account[],
    poolDefaultAccountId?: string | null
): string | undefined {
    if (!accounts || accounts.length === 0) {
        return undefined;
    }

    const leafAccounts = getLeafAccounts(accounts);
    if (leafAccounts.length === 0) {
        return undefined;
    }

    if (poolDefaultAccountId) {
        const poolLeaf = leafAccounts.find(a => a.id === poolDefaultAccountId);
        if (poolLeaf?.id) {
            return poolLeaf.id;
        }
    }

    const defaultLeaf = leafAccounts.find(a => a.isDefault);
    if (defaultLeaf?.id) {
        return defaultLeaf.id;
    }

    const walletLeaf = leafAccounts.find(a => a.type === 'wallet');
    if (walletLeaf?.id) {
        return walletLeaf.id;
    }

    return leafAccounts[0]?.id;
}

/**
 * @purpose Validates that a target account exists and is a transactable leaf account.
 *          Throws an Error if the account is missing, flagged isGroupHeader, or has child accounts.
 *
 * @primitive AccountHierarchy (Domain: EXP)
 *
 * @invariant Parent accounts and group headers are rejected with descriptive errors.
 *
 * @sideEffects Asserts account type or throws Error.
 *
 * @whyNot Silent fallback: Transaction writers must fail fast if passed a non-transactable parent.
 */
export function assertLeafAccount(
    account: (Account & { isGroupHeader?: boolean }) | undefined | null,
    allAccounts?: Account[]
): asserts account is Account {
    if (!account) {
        throw new Error('Account does not exist or is missing.');
    }

    if (account.isGroupHeader) {
        throw new Error('Group headers cannot be selected for transactions; select a leaf account.');
    }

    if (allAccounts && account.id) {
        const hasChildren = allAccounts.some(a => a.parentAccountId === account.id);
        if (hasChildren) {
            throw new Error('Parent accounts with children cannot be selected for transactions; select a leaf account.');
        }
    }
}

/**
 * @purpose Computes the remaining subscription runway in months for a member given their held escrow and monthly share.
 *
 * @primitive SubscriptionRunway (Domain: EXP)
 *
 * @invariant Runway is non-negative and rounded to one decimal place.
 *
 * @sideEffects Pure calculation; zero side effects.
 *
 * @whyNot Displaying raw balance: Months of runway immediately communicates expiration to the host and member.
 */
export function calculateMemberRunwayMonths(
    escrowBalance: number,
    monthlyShare: number
): number {
    if (!monthlyShare || monthlyShare <= 0 || !escrowBalance || escrowBalance <= 0) {
        return 0;
    }
    return Math.round((escrowBalance / monthlyShare) * 10) / 10;
}

/**
 * @purpose Sums all non-negative member escrow balances in a pool rounded to 2 decimal places.
 *
 * @primitive EscrowBalance (Domain: EXP)
 *
 * @invariant Result is non-negative and rounded to 2 decimal places.
 *
 * @sideEffects Pure calculation; zero side effects.
 *
 * @whyNot Maintaining balance solely on root document: Computing from members guarantees reconciliation.
 */
export function calculatePoolTotalEscrow(members: EscrowMember[]): number {
    if (!members || members.length === 0) {
        return 0;
    }
    const total = members.reduce((sum, m) => sum + (m.escrowBalance > 0 ? m.escrowBalance : 0), 0);
    return round2(total);
}

/**
 * @purpose Computes updated pool member balances after recording an advance escrow deposit for a specific member.
 *
 * @primitive EscrowDeposit (Domain: EXP)
 *
 * @invariant Member balance increases by depositAmount; pool total escrow increases by depositAmount.
 *
 * @sideEffects Pure calculation; returns fresh array copies.
 *
 * @whyNot In-place mutation: Functional immutability prevents React state synchronization bugs.
 */
export function calculateDepositAllocation(
    members: EscrowMember[],
    contactId: string,
    depositAmount: number
): {
    updatedMembers: EscrowMember[];
    member: EscrowMember;
    newMemberBalance: number;
    newPoolTotalEscrow: number;
} {
    if (depositAmount <= 0) {
        throw new Error('Deposit amount must be greater than zero.');
    }

    const memberIndex = members.findIndex(m => m.contactId === contactId);
    if (memberIndex === -1) {
        throw new Error('Member not found in pool.');
    }

    const targetMember = members[memberIndex];
    const newMemberBalance = round2((targetMember.escrowBalance || 0) + depositAmount);
    const updatedMember: EscrowMember = {
        ...targetMember,
        escrowBalance: newMemberBalance
    };

    const updatedMembers = [...members];
    updatedMembers[memberIndex] = updatedMember;

    const newPoolTotalEscrow = calculatePoolTotalEscrow(updatedMembers);

    return {
        updatedMembers,
        member: updatedMember,
        newMemberBalance,
        newPoolTotalEscrow
    };
}

/**
 * @purpose Computes per-member escrow drawdowns, automatic Accounts Receivable shortfalls for unpaid members,
 *          and the host's net operating expense share when paying a pool's master bill.
 *
 * @primitive BillDrawdown (Domain: EXP)
 *
 * @invariant monthlyCost === hostOperatingShare + totalEscrowDrawn + totalShortfallReceivable.
 *
 * @sideEffects Pure calculation; zero mutations.
 *
 * @whyNot Host absorbing unpaid seats: Shortfall receivables hold non-paying members accountable.
 */
export function calculateMasterBillDrawdown(
    input: MasterBillDrawdownInput
): MasterBillDrawdownResult {
    const { monthlyCost, members, includedContactIds, customShares } = input;

    const includedMap = includedContactIds ? new Set(includedContactIds) : null;
    const memberDrawdowns: EscrowMemberDrawdown[] = [];
    let totalEscrowDrawn = 0;
    let totalShortfallReceivable = 0;

    const updatedMembers = members.map(member => {
        const isIncluded = includedMap ? includedMap.has(member.contactId) : member.isActive !== false;
        if (!isIncluded) {
            return { ...member };
        }

        const shareAmount = customShares?.[member.contactId] !== undefined
            ? customShares[member.contactId]
            : member.monthlyShare;

        if (shareAmount <= 0) {
            memberDrawdowns.push({
                contactId: member.contactId,
                contactName: member.contactName,
                shareAmount: 0,
                escrowDrawn: 0,
                shortfallAmount: 0
            });
            return { ...member };
        }

        const currentBalance = member.escrowBalance || 0;
        let escrowDrawn = 0;
        let shortfallAmount = 0;
        let newBalance = 0;

        if (currentBalance >= shareAmount) {
            escrowDrawn = shareAmount;
            shortfallAmount = 0;
            newBalance = round2(currentBalance - shareAmount);
        } else {
            escrowDrawn = Math.max(0, currentBalance);
            shortfallAmount = round2(shareAmount - escrowDrawn);
            newBalance = 0;
        }

        totalEscrowDrawn = round2(totalEscrowDrawn + escrowDrawn);
        totalShortfallReceivable = round2(totalShortfallReceivable + shortfallAmount);

        memberDrawdowns.push({
            contactId: member.contactId,
            contactName: member.contactName,
            shareAmount,
            escrowDrawn,
            shortfallAmount
        });

        return {
            ...member,
            escrowBalance: newBalance
        };
    });

    const hostOperatingShare = Math.max(0, round2(monthlyCost - totalEscrowDrawn - totalShortfallReceivable));
    const newPoolTotalEscrow = calculatePoolTotalEscrow(updatedMembers);

    return {
        updatedMembers,
        memberDrawdowns,
        totalEscrowDrawn,
        totalShortfallReceivable,
        hostOperatingShare,
        newPoolTotalEscrow
    };
}

/**
 * @purpose Computes updated pool member balances after refunding unused prepaid escrow credit to a member.
 *
 * @primitive EscrowRefund (Domain: EXP)
 *
 * @invariant Refund amount must not exceed the member's current held escrow balance.
 *
 * @sideEffects Pure calculation; throws Error if over-refunded.
 *
 * @whyNot Allowing negative escrow: Escrow is a held liability; negative escrow creates phantom liabilities.
 */
export function calculateRefundAllocation(
    members: EscrowMember[],
    contactId: string,
    refundAmount: number
): {
    updatedMembers: EscrowMember[];
    member: EscrowMember;
    newMemberBalance: number;
    newPoolTotalEscrow: number;
} {
    if (refundAmount <= 0) {
        throw new Error('Refund amount must be greater than zero.');
    }

    const memberIndex = members.findIndex(m => m.contactId === contactId);
    if (memberIndex === -1) {
        throw new Error('Member not found in pool.');
    }

    const targetMember = members[memberIndex];
    const currentBalance = targetMember.escrowBalance || 0;

    if (refundAmount > currentBalance + 0.005) {
        throw new Error(
            `Cannot refund ₱${refundAmount.toFixed(2)}; member only holds ₱${currentBalance.toFixed(2)} in escrow.`
        );
    }

    const newMemberBalance = Math.max(0, round2(currentBalance - refundAmount));
    const updatedMember: EscrowMember = {
        ...targetMember,
        escrowBalance: newMemberBalance
    };

    const updatedMembers = [...members];
    updatedMembers[memberIndex] = updatedMember;

    const newPoolTotalEscrow = calculatePoolTotalEscrow(updatedMembers);

    return {
        updatedMembers,
        member: updatedMember,
        newMemberBalance,
        newPoolTotalEscrow
    };
}

/**
 * @purpose Reverses the member escrow balance impact of a deposit, bill_drawdown, or refund entry.
 *
 * @primitive EscrowReversal (Domain: EXP)
 *
 * @invariant Reversing a deposit cannot drive member escrow balance below 0.
 *
 * @sideEffects Pure calculation; throws Error if reversal creates negative balance.
 *
 * @whyNot Permitting consumed deposit reversal: Prevents retroactive overdrafts after bills are paid.
 */
export function reverseEscrowLedgerEffect(
    members: EscrowMember[],
    entry: Pick<EscrowLedgerEntry, 'type' | 'amount' | 'contactId' | 'memberDrawdowns'>
): {
    updatedMembers: EscrowMember[];
    newPoolTotalEscrow: number;
} {
    const updatedMembers = members.map(m => ({ ...m }));

    if (entry.type === 'deposit') {
        const member = updatedMembers.find(m => m.contactId === entry.contactId);
        if (!member) {
            throw new Error('Member not found in pool.');
        }

        if (member.escrowBalance - entry.amount < -0.005) {
            throw new Error(
                `Cannot reverse deposit: member's remaining escrow balance (₱${member.escrowBalance.toFixed(2)}) is less than deposit amount (₱${entry.amount.toFixed(2)}). Escrow was already consumed by bill payments.`
            );
        }

        member.escrowBalance = Math.max(0, round2(member.escrowBalance - entry.amount));
    } else if (entry.type === 'refund') {
        const member = updatedMembers.find(m => m.contactId === entry.contactId);
        if (!member) {
            throw new Error('Member not found in pool.');
        }

        member.escrowBalance = round2(member.escrowBalance + entry.amount);
    } else if (entry.type === 'bill_drawdown') {
        const drawdowns = entry.memberDrawdowns || [];
        for (const dd of drawdowns) {
            const member = updatedMembers.find(m => m.contactId === dd.contactId);
            if (member && dd.escrowDrawn > 0) {
                member.escrowBalance = round2(member.escrowBalance + dd.escrowDrawn);
            }
        }
    }

    const newPoolTotalEscrow = calculatePoolTotalEscrow(updatedMembers);

    return {
        updatedMembers,
        newPoolTotalEscrow
    };
}

/**
 * @purpose Identifies whether a transaction is a non-operating subscription escrow deposit or refund flow.
 *
 * @primitive EscrowClassification (Domain: EXP)
 *
 * @invariant Escrow financing transactions are excluded from operating income and operating expenses.
 *
 * @sideEffects Pure evaluation; zero side effects.
 *
 * @whyNot Treating deposits as income: Advance escrow is unearned revenue, not operating revenue.
 */
export function isEscrowFinancingTransaction(
    tx: Partial<Pick<Transaction, 'category' | 'escrowEntryType'>>
): boolean {
    if (tx.escrowEntryType === 'deposit' || tx.escrowEntryType === 'refund') {
        return true;
    }
    return tx.category === ESCROW_CATEGORY_NAME;
}

/**
 * @purpose Returns the non-operating portion of a master bill transaction covered by member escrow and shortfalls.
 *
 * @primitive EscrowOffset (Domain: EXP)
 *
 * @invariant Returns non-negative sum of escrow drawdown and shortfall amounts.
 *
 * @sideEffects Pure calculation; zero side effects.
 *
 * @whyNot Hardcoding share count: Dynamic offset adapts to partial payments and varying member shares.
 */
export function getEscrowBillOffsetAmount(
    tx: Partial<Pick<Transaction, 'escrowDrawdownAmount' | 'escrowShortfallAmount'>>
): number {
    const drawdown = tx.escrowDrawdownAmount || 0;
    const shortfall = tx.escrowShortfallAmount || 0;
    return round2(drawdown + shortfall);
}

/**
 * @purpose Aggregates active Unearned Revenue liabilities across all non-archived subscription pools.
 *
 * @primitive UnearnedRevenue (Domain: EXP)
 *
 * @invariant Only non-archived pools with positive held balances are listed on the balance sheet.
 *
 * @sideEffects Pure calculation; zero side effects.
 *
 * @whyNot Omitting pools with 0 balance: Zero-balance pools clutter the balance sheet with empty rows.
 */
export function aggregateUnearnedRevenueLiability(
    pools: SubscriptionPool[]
): UnearnedRevenueSummary {
    if (!pools || pools.length === 0) {
        return { items: [], totalUnearnedRevenue: 0 };
    }

    const items = pools
        .filter(p => !p.isArchived)
        .map(p => ({
            poolId: p.id || '',
            poolName: p.name,
            balance: round2(p.totalEscrowBalance || 0)
        }))
        .filter(item => item.balance > 0);

    const totalUnearnedRevenue = round2(items.reduce((sum, item) => sum + item.balance, 0));

    return {
        items,
        totalUnearnedRevenue
    };
}

/**
 * @purpose Determines whether a DebtRecord is a system-managed subscription pool shortfall receivable.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Identifies both legacy shortfall records (`parentTransactionId` only) and post-fix records (`poolId` + `parentTransactionId`) without fragile text-matching on `notes`.
 *
 * @sideEffects Pure predicate; zero side effects.
 *
 * @whyNot Matching on notes prefix: Users can edit debt notes, so structural foreign keys are the sole reliable discriminator.
 */
export function isEscrowShortfallDebt(
    debt: Pick<DebtRecord, 'poolId' | 'parentTransactionId'> | null | undefined
): boolean {
    return Boolean(debt && (debt.poolId || debt.parentTransactionId));
}

/**
 * @purpose Enforces deletion invariants on debt records, blocking direct deletion of system-locked
 *          subscription shortfall debts and settled debt records.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Shortfall debts can only be removed atomically by reverting/deleting their master subscription bill;
 *            ordinary settled debts require reverting settlement payments first.
 *
 * @sideEffects Throws descriptive Error when deletion is prohibited.
 *
 * @whyNot Allowing direct deletion of shortfall rows: Direct deletion would orphan master transaction `escrowShortfallAmount` and distort P&L/Balance Sheet parity.
 */
export function assertDebtRecordDeletable(
    debt: Pick<DebtRecord, 'poolId' | 'parentTransactionId' | 'amountSettled' | 'isExpensePaidByContact'>
): void {
    const settled = debt.amountSettled || 0;
    if (isContactFundedExpenseDebt(debt)) {
        if (settled > 0.001) {
            throw new Error(
                'Cannot directly delete a contact-funded expense payable. Revert its settlement payments first, then delete the expense transaction in Home.'
            );
        }
        throw new Error(
            'Cannot directly delete a contact-funded expense payable. Delete the linked expense transaction in Home to undo it atomically.'
        );
    }

    if (isEscrowShortfallDebt(debt)) {
        if (settled > 0.001) {
            throw new Error(
                'Cannot directly delete a subscription shortfall debt. Revert its settlement payments first, then revert the master bill in Shared Pools -> History or delete the master subscription bill in Home.'
            );
        }
        throw new Error(
            'Cannot directly delete a subscription shortfall debt. Revert the master bill in Shared Pools -> History or delete the master subscription bill transaction in Home to undo it atomically.'
        );
    }

    if (settled > 0.001) {
        throw new Error(
            'Cannot delete a debt record that has recorded settlements. Please delete or revert the settlement payments first.'
        );
    }
}

/**
 * @purpose Enforces edit immutability invariants on debt records, restricting subscription shortfall debts
 *          to metadata-only edits (`notes`, `dueDate`) and restricting settled debts from principal/account changes.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant 1. Subscription shortfall debts cannot alter `contactId`, `amount`, or `accountId`.
 * @invariant 2. Ordinary settled debts (`amountSettled > 0.005`) cannot alter `amount` or `accountId`.
 *
 * @sideEffects Throws descriptive Error when a prohibited field mutation is attempted.
 *
 * @whyNot Allowing financial edits on shortfall debts: Changing principal, contact, or funding account would desynchronize the master bill's `hostOperatingShare` and `totalReceivables`.
 */
export function assertDebtRecordUpdateAllowed(
    debt: Pick<DebtRecord, 'poolId' | 'parentTransactionId' | 'contactId' | 'amount' | 'accountId' | 'amountSettled' | 'isExpensePaidByContact'>,
    updates: { contactId?: string; amount?: number; accountId?: string }
): void {
    const normAcc = (id?: string) => (!id || id === 'unlinked') ? undefined : id;

    if (isContactFundedExpenseDebt(debt)) {
        if (updates.contactId !== undefined && updates.contactId !== debt.contactId) {
            throw new Error(
                'Cannot change the contact of a contact-funded expense payable here. Edit the linked expense transaction in Home instead.'
            );
        }
        if (updates.amount !== undefined && Math.abs(updates.amount - debt.amount) > 0.005) {
            throw new Error(
                'Cannot modify the principal amount of a contact-funded expense payable here. Edit the linked expense transaction in Home instead.'
            );
        }
        if (updates.accountId !== undefined && normAcc(updates.accountId) !== normAcc(debt.accountId)) {
            throw new Error(
                'Cannot link a funding account to a contact-funded expense payable here. Edit the linked expense transaction in Home instead.'
            );
        }
        return;
    }

    if (isEscrowShortfallDebt(debt)) {
        if (updates.contactId !== undefined && updates.contactId !== debt.contactId) {
            throw new Error(
                'Cannot change the contact of a subscription shortfall debt. Revert the master bill in Shared Pools -> History or delete the master subscription bill in Home instead.'
            );
        }
        if (updates.amount !== undefined && Math.abs(updates.amount - debt.amount) > 0.005) {
            throw new Error(
                'Cannot modify the principal amount of a subscription shortfall debt. Revert the master bill in Shared Pools -> History or delete the master subscription bill in Home instead.'
            );
        }
        if (updates.accountId !== undefined && normAcc(updates.accountId) !== normAcc(debt.accountId)) {
            throw new Error(
                'Cannot link or modify the funding account of a subscription shortfall debt. Its cash outflow is tracked on the master subscription bill transaction.'
            );
        }
        return;
    }

    if ((debt.amountSettled || 0) > 0.005) {
        if (updates.amount !== undefined && Math.abs(updates.amount - debt.amount) > 0.005) {
            throw new Error('Cannot modify principal amount of a debt record with recorded settlements.');
        }
        if (updates.accountId !== undefined && normAcc(updates.accountId) !== normAcc(debt.accountId)) {
            throw new Error('Cannot modify funding account of a debt record with recorded settlements.');
        }
    }
}

/**
 * @purpose Atomically executes a subscription pool's master bill payment through an EscrowBillStoreAdapter,
 *          validating leaf accounts and shortfall contacts in Phase 1 before writing shortfall debt records,
 *          contact balance increments, master transaction, escrow ledger entry, account balance, and pool escrow in Phase 2.
 *
 * @primitive BillDrawdown (Domain: EXP)
 *
 * @invariant 1. Strict Phase 1 reads before Phase 2 writes: all pool, account, and shortfall contact docs are read before any mutation.
 * @invariant 2. Missing shortfall contacts abort in Phase 1 with zero writes so `contacts.currentBalance` stays in parity with `debt_records`.
 * @invariant 3. `billAmount === drawdown.hostOperatingShare + drawdown.totalEscrowDrawn + drawdown.totalShortfallReceivable`.
 *
 * @sideEffects Executes an atomic `runTransaction` via the injected `EscrowBillStoreAdapter`.
 *
 * @whyNot Embedding Firebase SDK calls directly: Injecting `EscrowBillStoreAdapter` makes the full transactional read/write sequence deterministic and runnable in Node unit tests without Vite or network emulators.
 */
export async function executePaySubscriptionPoolBill(
    adapter: EscrowBillStoreAdapter,
    userId: string,
    params: ExecutePayPoolBillInput
): Promise<ExecutePayPoolBillResult> {
    const { poolId, accountId, category, categoryId, includedContactIds, customShares, date, note } = params;

    return await adapter.runTransaction(async txn => {
        const poolRef = adapter.docRef('subscription_pools', poolId);
        const poolSnap = await txn.get<SubscriptionPool>(poolRef);
        if (!poolSnap.exists()) {
            throw new Error(`Subscription pool ${poolId} not found.`);
        }
        const pool = poolSnap.data() as SubscriptionPool;

        const accRef = adapter.docRef('accounts', accountId);
        const accSnap = await txn.get<Account>(accRef);
        if (!accSnap.exists()) {
            throw new Error(`Account ${accountId} not found.`);
        }
        const accData = accSnap.data() as Account;
        assertLeafAccount(accData);

        const billAmount = params.amount ?? pool.monthlyCost;
        const drawdown = calculateMasterBillDrawdown({
            monthlyCost: billAmount,
            hostMonthlyShare: pool.hostMonthlyShare,
            members: pool.members || [],
            includedContactIds,
            customShares
        });

        const txRef = adapter.newDocRef('transactions');
        const entryRef = adapter.newDocRef('escrow_entries');
        const txDate = adapter.timestampFromDate(date || new Date());
        const now = adapter.timestampNow();
        const trimmedOverrideCategory = category?.trim();
        const effectiveCategory = trimmedOverrideCategory || pool.defaultCategory || 'Subscriptions';
        const effectiveCategoryId = trimmedOverrideCategory
            ? (categoryId?.trim() || undefined)
            : (categoryId?.trim() || pool.defaultCategoryId);

        if (isReservedPoolBillCategory(effectiveCategory)) {
            throw new Error(
                `Cannot pay subscription pool bill under reserved non-operating category "${effectiveCategory}". Select an operating expense category instead.`
            );
        }

        const shortfallDebtIds: string[] = [];
        const enrichedDrawdowns = [...drawdown.memberDrawdowns];

        // Phase 1 (Reads): Pre-fetch and validate all shortfall contacts before any writes
        const shortfallItems: {
            index: number;
            dd: EscrowMemberDrawdown;
            debtRef: EscrowDocRef;
            contactRef: EscrowDocRef;
        }[] = [];

        for (let i = 0; i < enrichedDrawdowns.length; i++) {
            const dd = enrichedDrawdowns[i];
            if (dd.shortfallAmount > 0.005) {
                const contactRef = adapter.docRef('contacts', dd.contactId);
                const contactSnap = await txn.get(contactRef);
                if (!contactSnap.exists()) {
                    throw new Error(
                        `Cannot register subscription shortfall for "${dd.contactName}": linked contact no longer exists. Edit the subscription pool to remove or reassign this member seat before paying the bill.`
                    );
                }
                const debtRef = adapter.newDocRef('debt_records');
                shortfallItems.push({ index: i, dd, debtRef, contactRef });
            }
        }

        // Phase 2 (Writes): Commit shortfall debt records, contact increments, tx, entry, account, and pool
        for (const item of shortfallItems) {
            txn.set(item.debtRef, adapter.cleanData({
                userId,
                contactId: item.dd.contactId,
                contactName: item.dd.contactName,
                type: 'receivable',
                amount: item.dd.shortfallAmount,
                remainingAmount: item.dd.shortfallAmount,
                amountSettled: 0,
                status: 'pending',
                category: effectiveCategory,
                categoryId: effectiveCategoryId,
                notes: `Subscription shortfall for ${pool.name} (${item.dd.contactName})`,
                date: txDate,
                isSplitItem: true,
                parentTransactionId: txRef.id,
                poolId,
                createdAt: now,
                updatedAt: now
            }));
            txn.update(item.contactRef, {
                currentBalance: adapter.incrementValue(item.dd.shortfallAmount),
                updatedAt: now
            });

            shortfallDebtIds.push(item.debtRef.id);
            enrichedDrawdowns[item.index] = { ...item.dd, debtRecordId: item.debtRef.id };
        }

        txn.set(txRef, adapter.cleanData({
            userId,
            type: 'expense',
            amount: billAmount,
            accountId,
            account: accData.name,
            category: effectiveCategory,
            categoryId: effectiveCategoryId,
            date: txDate,
            merchant: pool.name,
            note: note || `Monthly master bill for ${pool.name}`,
            escrowPoolId: poolId,
            escrowPoolName: pool.name,
            escrowEntryId: entryRef.id,
            escrowEntryType: 'bill_drawdown',
            escrowDrawdownAmount: drawdown.totalEscrowDrawn,
            escrowShortfallAmount: drawdown.totalShortfallReceivable,
            linkedDebtRecordIds: shortfallDebtIds.length > 0 ? shortfallDebtIds : undefined,
            createdAt: now
        }));

        txn.set(entryRef, adapter.cleanData({
            userId,
            poolId,
            poolName: pool.name,
            type: 'bill_drawdown',
            amount: billAmount,
            accountId,
            accountName: accData.name,
            transactionId: txRef.id,
            hostShareAmount: drawdown.hostOperatingShare,
            totalEscrowDrawn: drawdown.totalEscrowDrawn,
            totalShortfallReceivable: drawdown.totalShortfallReceivable,
            memberDrawdowns: enrichedDrawdowns,
            linkedDebtRecordIds: shortfallDebtIds.length > 0 ? shortfallDebtIds : undefined,
            date: txDate,
            note,
            createdAt: now
        }));

        const balDelta = calculateAccountBalanceDelta(accData.type, 'expense', billAmount, false);
        txn.update(accRef, { balance: adapter.incrementValue(balDelta) });
        txn.update(poolRef, {
            members: drawdown.updatedMembers,
            totalEscrowBalance: drawdown.newPoolTotalEscrow,
            updatedAt: now
        });

        return {
            entryId: entryRef.id,
            transactionId: txRef.id,
            shortfallDebtIds,
            billAmount,
            poolName: pool.name,
            drawdown
        };
    });
}

/**
 * @purpose Formats a structured post-payment feedback banner summarizing master bill payment
 *          and any auto-registered shortfall receivables for immediate user visibility.
 *
 * @primitive BillDrawdown (Domain: EXP)
 *
 * @invariant Reflects exact shortfall count, total amount, and member names from the drawdown result.
 *
 * @sideEffects Pure formatting; zero side effects.
 *
 * @whyNot Toast-only inline copy in modal: Centralizing message formatting ensures consistent pluralization and testable feedback payloads.
 */
export function formatBillPaidFeedback(
    poolName: string,
    billAmount: number,
    drawdown: MasterBillDrawdownResult
): BillPaidFeedback {
    const shortfallMembers = (drawdown.memberDrawdowns || []).filter(dd => dd.shortfallAmount > 0.005);
    const shortfallCount = shortfallMembers.length;
    const totalShortfallAmount = round2(drawdown.totalShortfallReceivable || 0);
    const shortfallMemberNames = shortfallMembers.map(dd => dd.contactName);

    let message: string;
    if (shortfallCount === 0) {
        message = `Paid ${formatCurrency(billAmount)} master bill for ${poolName}. All active member shares were covered by held escrow.`;
    } else if (shortfallCount === 1) {
        message = `Paid ${formatCurrency(billAmount)} for ${poolName}. Auto-registered 1 shortfall receivable (${formatCurrency(totalShortfallAmount)}) for ${shortfallMemberNames[0]} in Debt Records.`;
    } else {
        message = `Paid ${formatCurrency(billAmount)} for ${poolName}. Auto-registered ${shortfallCount} shortfall receivables (${formatCurrency(totalShortfallAmount)}) for ${shortfallMemberNames.join(', ')} in Debt Records.`;
    }

    return {
        poolName,
        billAmount,
        shortfallCount,
        totalShortfallAmount,
        shortfallMemberNames,
        message
    };
}

/**
 * @purpose Enforces structural immutability on updates targeting subscription escrow transactions
 *          (advance deposits, early-exit refunds, and master bill drawdowns).
 *
 * @primitive SubscriptionEscrow (Domain: EXP)
 *
 * @invariant 1. Escrow-linked transactions cannot alter `type`, `amount` (>0.005), `accountId`, `toAccountId`, or `categorySplits`.
 * @invariant 2. Deposit and refund financing transactions cannot change `category` or `categoryId` away from `'Subscription Escrow'`.
 *
 * @sideEffects Pure validation guard; throws descriptive Error directing users to Shared Pools reversal.
 *
 * @whyNot Allowing direct Home edits to escrow cash legs: Home transaction updates do not synchronize `subscription_pools`,
 *         `escrow_entries`, or shortfall `debt_records`, which would break GAAP Unearned Revenue and Receivables parity.
 */
export function assertSafeEscrowTransactionUpdate(
    oldTx: Partial<Pick<Transaction, 'type' | 'amount' | 'accountId' | 'toAccountId' | 'category' | 'categoryId' | 'escrowPoolId' | 'escrowEntryId' | 'escrowEntryType'>>,
    updates: {
        type?: string;
        amount?: number;
        accountId?: string;
        toAccountId?: string;
        category?: string;
        categoryId?: string;
        categorySplits?: unknown[];
    }
): void {
    const isEscrowLinked = Boolean(
        oldTx.escrowPoolId ||
        oldTx.escrowEntryId ||
        oldTx.escrowEntryType ||
        oldTx.category === ESCROW_CATEGORY_NAME
    );
    if (!isEscrowLinked) {
        return;
    }

    if (updates.type !== undefined && updates.type !== oldTx.type) {
        throw new Error(
            'Cannot change the transaction type of a subscription escrow transaction. Revert and re-record via Shared Pools instead.'
        );
    }
    if (
        updates.amount !== undefined &&
        Math.abs(round2(updates.amount) - round2(Number(oldTx.amount || 0))) > 0.005
    ) {
        throw new Error(
            'Cannot change the amount of a subscription escrow transaction. Revert and re-record via Shared Pools instead.'
        );
    }
    if (updates.accountId !== undefined && (updates.accountId || '') !== (oldTx.accountId || '')) {
        throw new Error(
            'Cannot change the account of a subscription escrow transaction. Revert and re-record via Shared Pools instead.'
        );
    }
    if (updates.toAccountId !== undefined && (updates.toAccountId || '') !== (oldTx.toAccountId || '')) {
        throw new Error(
            'Cannot change the destination account of a subscription escrow transaction. Revert and re-record via Shared Pools instead.'
        );
    }
    if (updates.categorySplits !== undefined && updates.categorySplits.length > 0) {
        throw new Error(
            'Cannot add category splits to a subscription escrow transaction. Revert and re-record via Shared Pools instead.'
        );
    }

    const isDepositOrRefund =
        oldTx.escrowEntryType === 'deposit' ||
        oldTx.escrowEntryType === 'refund' ||
        (!oldTx.escrowEntryType && oldTx.category === ESCROW_CATEGORY_NAME);

    if (isDepositOrRefund) {
        if (updates.category !== undefined && updates.category !== ESCROW_CATEGORY_NAME) {
            throw new Error(
                "Cannot change the category of an escrow deposit or refund transaction from 'Subscription Escrow'."
            );
        }
        if (updates.categoryId !== undefined && (updates.categoryId || '') !== (oldTx.categoryId || '')) {
            throw new Error('Cannot change the category of an escrow deposit or refund transaction.');
        }
    } else if (
        oldTx.escrowEntryType === 'bill_drawdown' &&
        updates.category !== undefined &&
        isReservedPoolBillCategory(updates.category)
    ) {
        throw new Error(
            `Cannot change a subscription pool master bill category to reserved non-operating category "${updates.category}".`
        );
    }
}
