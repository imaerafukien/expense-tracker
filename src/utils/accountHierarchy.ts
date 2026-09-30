import type { Account } from '../firebase/accounts';

export interface AccountGroupNode {
    account: Account;
    children: Account[];
    totalBalance: number;
}

export interface AccountHierarchy {
    /** Parent accounts that contain one or more sub-accounts */
    parentGroups: AccountGroupNode[];
    /** Standalone accounts that have no parent and have no children */
    standaloneAccounts: Account[];
    /** All accounts that can hold transactions (children + standalone accounts) */
    transactableAccounts: Account[];
}

/**
 * Organizes a flat list of accounts into a hierarchical structure.
 *
 * Concepts:
 * - Parent Bank / Group: An account with `parentAccountId === undefined` that has one or more children.
 * - Sub-Account: An account with `parentAccountId` pointing to its parent bank.
 * - Standalone: An account with no parent and no children (e.g. "GCash" or "Cash on Hand").
 */
export function buildAccountHierarchy(accounts: Account[]): AccountHierarchy {
    const parentMap = new Map<string, AccountGroupNode>();
    const childAccounts: Account[] = [];
    const potentialParents: Account[] = [];

    // Separate accounts into children vs potential root accounts
    for (const acc of accounts) {
        if (acc.parentAccountId) {
            childAccounts.push(acc);
        } else {
            potentialParents.push(acc);
        }
    }

    // Identify which root accounts are actually parents of children
    const childParentIds = new Set(childAccounts.map(c => c.parentAccountId));

    const parentGroups: AccountGroupNode[] = [];
    const standaloneAccounts: Account[] = [];

    for (const root of potentialParents) {
        if (root.id && childParentIds.has(root.id)) {
            const children = childAccounts
                .filter(c => c.parentAccountId === root.id)
                .sort((a, b) => a.name.localeCompare(b.name));

            const totalBalance = children.reduce((sum, c) => sum + (c.balance || 0), root.balance || 0);

            const groupNode: AccountGroupNode = {
                account: root,
                children,
                totalBalance
            };
            parentMap.set(root.id, groupNode);
            parentGroups.push(groupNode);
        } else {
            standaloneAccounts.push(root);
        }
    }

    // Sort parent groups by name
    parentGroups.sort((a, b) => a.account.name.localeCompare(b.account.name));
    standaloneAccounts.sort((a, b) => a.name.localeCompare(b.name));

    // Transactable accounts = all children of parents + all standalone accounts
    const transactableAccounts: Account[] = [
        ...childAccounts,
        ...standaloneAccounts
    ].sort((a, b) => a.name.localeCompare(b.name));

    return {
        parentGroups,
        standaloneAccounts,
        transactableAccounts
    };
}

/**
 * Returns only the leaf/transactable accounts to prevent double-counting parent balances.
 * Parent groups display the aggregated total of their children, so only leaf accounts
 * are counted towards net worth and asset calculations.
 */
export function getLeafAccounts(accounts: Account[]): Account[] {
    const parentIds = new Set(accounts.map(a => a.parentAccountId).filter(Boolean));
    return accounts.filter(a => !a.id || !parentIds.has(a.id));
}
