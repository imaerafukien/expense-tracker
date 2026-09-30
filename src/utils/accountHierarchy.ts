import type { Account } from '../firebase/accounts';

export interface AccountGroupNode {
    account: Account;
    children: Account[];
    totalBalance: number;
}

export interface AccountHierarchy {
    /** Parent accounts / groups that contain one or more sub-accounts */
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
 * - Parent Account / Group: An account with `parentAccountId === undefined` that has one or more children.
 * - Sub-Account: An account with `parentAccountId` pointing to its parent account group.
 *   Sub-accounts can be of any type (e.g. Bank, Wallet, Credit Card, Cash).
 * - Standalone: An account with no parent and no children (e.g. "Cash on Hand" or standalone "GCash").
 *
 * @param accounts The target set of accounts to organize (e.g. all accounts, or filtered asset/liability accounts)
 * @param allAccounts Optional complete accounts list used to resolve cross-type parent groups
 */
export function buildAccountHierarchy(accounts: Account[], allAccounts?: Account[]): AccountHierarchy {
    const contextAccounts = allAccounts || accounts;

    // All potential parent accounts across the context (accounts with no parentAccountId)
    const rootAccountsMap = new Map<string, Account>();
    for (const acc of contextAccounts) {
        if (!acc.parentAccountId && acc.id) {
            rootAccountsMap.set(acc.id, acc);
        }
    }

    const childAccounts: Account[] = [];
    const standaloneAccounts: Account[] = [];

    // Separate accounts in the target set into children vs standalone
    for (const acc of accounts) {
        if (acc.parentAccountId && rootAccountsMap.has(acc.parentAccountId)) {
            childAccounts.push(acc);
        } else {
            // Check if this account itself has children in the context
            const hasChildrenInContext = contextAccounts.some(c => c.parentAccountId === acc.id);
            if (!hasChildrenInContext) {
                standaloneAccounts.push(acc);
            }
        }
    }

    // Group children by their parent
    const childrenByParent = new Map<string, Account[]>();
    for (const child of childAccounts) {
        const pId = child.parentAccountId!;
        const list = childrenByParent.get(pId) || [];
        list.push(child);
        childrenByParent.set(pId, list);
    }

    const parentGroups: AccountGroupNode[] = [];
    for (const [parentId, children] of childrenByParent.entries()) {
        const parentAcc = rootAccountsMap.get(parentId);
        if (!parentAcc) continue;

        children.sort((a, b) => a.name.localeCompare(b.name));
        const totalBalance = children.reduce((sum, c) => sum + (c.balance || 0), 0);

        parentGroups.push({
            account: parentAcc,
            children,
            totalBalance
        });
    }

    // Sort parent groups and standalone accounts alphabetically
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
export function getLeafAccounts(accounts: Account[], allAccounts?: Account[]): Account[] {
    const context = allAccounts || accounts;
    const parentIds = new Set(context.map(a => a.parentAccountId).filter(Boolean));
    return accounts.filter(a => !a.id || !parentIds.has(a.id));
}
