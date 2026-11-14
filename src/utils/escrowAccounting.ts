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
    EscrowMember,
    EscrowMemberDrawdown,
    EscrowLedgerEntry,
    SubscriptionPool
} from '../types/accounting';
import type { Transaction } from '../firebase/transactions';
import { getLeafAccounts } from './accountHierarchy.ts';

/**
 * @purpose Default transaction category name for advance subscription escrow financing deposits and refunds.
 */
export const ESCROW_CATEGORY_NAME = 'Subscription Escrow';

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
    account: (Account & { isGroupHeader?: boolean; children?: unknown[] }) | undefined | null,
    allAccounts?: Account[]
): asserts account is Account {
    if (!account) {
        throw new Error('Account does not exist or is missing.');
    }

    if (account.isGroupHeader) {
        throw new Error('Group headers cannot be selected for transactions; select a leaf account.');
    }

    if (Array.isArray(account.children) && account.children.length > 0) {
        throw new Error('Parent accounts with children cannot be selected for transactions; select a leaf account.');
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
