/**
 * @purpose Financial accounts tool providing hierarchical account resolution, default leaf account detection, and Firestore retrieval.
 *
 * @primitive Account Management Domain Tool
 *
 * @invariant Only leaf accounts (non-parent account groups) can be linked directly to transactions.
 *
 * @sideEffects Reads user account collections from Firestore.
 */

import { z } from 'zod';
import { adminDb } from '../firebase.js';

/**
 * @purpose Document representation of a financial account including hierarchical parent/leaf metadata and balances.
 */
export interface AccountDoc {
    id: string;
    name?: string;
    type?: string;
    balance?: number;
    color?: string;
    parentAccountId?: string;
    parentAccountName?: string;
    fullName?: string;
    isParent?: boolean;
    isGroupHeader?: boolean;
    children?: unknown[];
    isDefault?: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accountsFirestoreDb: any = adminDb;

/**
 * @purpose Injects a custom Firestore mock database for account tool operations during unit testing.
 * @sideEffects Mutates module-scoped Firestore reference for isolated tests.
 */
export function setAccountsDbForTesting(customDb: unknown): void {
    accountsFirestoreDb = customDb;
}

/**
 * @purpose Resets the accounts Firestore database reference back to production adminDb.
 * @sideEffects Restores module-scoped Firestore reference.
 */
export function resetAccountsDbForTesting(): void {
    accountsFirestoreDb = adminDb;
}

/**
 * @purpose Determines whether an account document represents a non-transactable parent group header.
 * @primitive AccountHierarchy (Domain: EXP)
 * @invariant Returns true if isGroupHeader, isParent, non-empty children array, or parentIdSet membership holds.
 */
export function isGroupHeaderAccount(acc: AccountDoc, parentIdSet?: Set<string>): boolean {
    return Boolean(
        acc.isGroupHeader ||
        acc.isParent ||
        (Array.isArray(acc.children) && acc.children.length > 0) ||
        parentIdSet?.has(acc.id)
    );
}

/**
 * @purpose Enforces the leaf-account invariant by throwing if a target account is a parent group header.
 * @primitive AccountHierarchy (Domain: EXP)
 * @invariant Never permits linking transactions to group headers, including empty isGroupHeader shells.
 * @sideEffects Throws deterministic Error when acc is a group header.
 */
export function assertLeafAccountDoc(acc: AccountDoc, label: string, parentIdSet?: Set<string>): void {
    if (isGroupHeaderAccount(acc, parentIdSet)) {
        throw new Error(
            `Cannot link ${label} to a parent group header account ('${acc.fullName || acc.name || acc.id}'). Please select a leaf account.`
        );
    }
}

/**
 * @purpose Zod schema for get_accounts tool input parameters.
 */
export const GetAccountsSchema = z.object({});

/**
 * @purpose Enriches a flat list of account documents with parent bank group names,
 *          composite display names (e.g. "BPI - Personal"), and parent flags.
 * @invariant Parent group headers (including empty isGroupHeader shells and children arrays) have isParent: true and isDefault: undefined.
 */
export function enrichAccountsWithHierarchy(rawAccounts: AccountDoc[]): AccountDoc[] {
    const accountMap = new Map<string, AccountDoc>();
    const parentIdSet = new Set<string>();

    for (const acc of rawAccounts) {
        accountMap.set(acc.id, acc);
        if (acc.parentAccountId) {
            parentIdSet.add(acc.parentAccountId);
        }
    }

    return rawAccounts.map(acc => {
        const isParent = Boolean(
            acc.isGroupHeader ||
            parentIdSet.has(acc.id) ||
            (Array.isArray(acc.children) && acc.children.length > 0)
        );
        let parentAccountName: string | undefined;
        let fullName = acc.fullName || acc.name || 'Unnamed Account';

        if (acc.parentAccountId) {
            const parent = accountMap.get(acc.parentAccountId);
            if (parent?.name) {
                parentAccountName = parent.name;
                fullName = `${parent.name} - ${acc.name}`;
            }
        }

        return {
            ...acc,
            parentAccountName,
            fullName,
            isParent: isParent || undefined,
            isDefault: !isParent && acc.isDefault === true ? true : undefined
        };
    });
}

/**
 * @purpose Finds the configured default leaf account (isDefault === true and !isGroupHeaderAccount) from an account list.
 * @invariant Excludes group header accounts even when called on un-enriched raw account arrays if parentIdSet is supplied.
 */
export function getDefaultLeafAccount(enrichedAccounts: AccountDoc[], parentIdSet?: Set<string>): AccountDoc | undefined {
    return enrichedAccounts.find(a => !isGroupHeaderAccount(a, parentIdSet) && a.isDefault === true);
}

/**
 * @purpose Formats a user-facing error explaining why a parent group header account cannot hold transactions.
 */
function formatGroupHeaderError(group: AccountDoc, enrichedAccounts: AccountDoc[], parentIdSet: Set<string>): string {
    const name = group.name || group.fullName || group.id;
    const leafChildren = enrichedAccounts
        .filter(a => a.parentAccountId === group.id && !isGroupHeaderAccount(a, parentIdSet))
        .map(a => a.name)
        .filter((n): n is string => Boolean(n));

    if (leafChildren.length > 0) {
        return `Account '${name}' is an account group with sub-accounts: ${leafChildren.join(', ')}. Please specify which sub-account to use (e.g. '${name} - ${leafChildren[0]}').`;
    }

    return `Account '${name}' is an empty parent group header with no leaf sub-accounts and cannot hold transactions. Please create a leaf sub-account first or choose another leaf account.`;
}

/**
 * @purpose Resolves an account identifier or user-provided name string against
 *          the user's enriched account list with strict leaf-account enforcement.
 * @invariant Group headers (even empty shells) are always rejected across every lookup branch.
 */
export function resolveAccountFromList(
    enrichedAccounts: AccountDoc[],
    query: string
): { account?: AccountDoc; error?: string } {
    const parentIdSet = new Set<string>();
    for (const acc of enrichedAccounts) {
        if (acc.parentAccountId) {
            parentIdSet.add(acc.parentAccountId);
        }
    }
    const leafAccounts = enrichedAccounts.filter(a => !isGroupHeaderAccount(a, parentIdSet));

    const q = query.trim().toLowerCase();
    if (!q || q === 'default') {
        if (leafAccounts.length === 0) {
            return { error: 'No leaf accounts are configured for this user. Please create a leaf account in the app first.' };
        }
        const defaultAcc = getDefaultLeafAccount(leafAccounts, parentIdSet);
        if (defaultAcc) {
            return { account: defaultAcc };
        }
        return { error: 'No account specified and no default account is configured.' };
    }

    // 1. Direct ID match
    const byId = enrichedAccounts.find(a => a.id === query);
    if (byId) {
        if (isGroupHeaderAccount(byId, parentIdSet)) {
            return { error: formatGroupHeaderError(byId, enrichedAccounts, parentIdSet) };
        }
        return { account: byId };
    }

    // 2. Exact fullName match (e.g. "BPI - Personal")
    const byFullName = enrichedAccounts.find(a => a.fullName?.toLowerCase() === q);
    if (byFullName) {
        if (isGroupHeaderAccount(byFullName, parentIdSet)) {
            return { error: formatGroupHeaderError(byFullName, enrichedAccounts, parentIdSet) };
        }
        return { account: byFullName };
    }

    // 3. Normalized string match without dashes or punctuation (e.g. "BPI Personal" matching "BPI - Personal")
    const normalize = (s: string) => s.replace(/[^a-z0-9]/gi, '').toLowerCase();
    const qNorm = normalize(query);
    const byNormalized = enrichedAccounts.find(a => a.fullName && normalize(a.fullName) === qNorm);
    if (byNormalized) {
        if (isGroupHeaderAccount(byNormalized, parentIdSet)) {
            return { error: formatGroupHeaderError(byNormalized, enrichedAccounts, parentIdSet) };
        }
        return { account: byNormalized };
    }

    // 4. Case-insensitive leaf name match (e.g. "Personal" or "Rewards Card")
    const byName = enrichedAccounts.filter(a => a.name?.toLowerCase() === q);
    if (byName.length === 1) {
        const single = byName[0];
        if (isGroupHeaderAccount(single, parentIdSet)) {
            return { error: formatGroupHeaderError(single, enrichedAccounts, parentIdSet) };
        }
        return { account: single };
    } else if (byName.length > 1) {
        const leafMatches = byName.filter(a => !isGroupHeaderAccount(a, parentIdSet));
        if (leafMatches.length === 1) {
            return { account: leafMatches[0] };
        }
        const candidates = (leafMatches.length > 0 ? leafMatches : byName).map(a => a.fullName || a.name).join(', ');
        return {
            error: `Multiple accounts matched '${query}': ${candidates}. Please specify the full name (e.g. '${(leafMatches[0] || byName[0]).fullName}').`
        };
    }

    // 5. Parent + child token match on leaf accounts (e.g. "bpi personal account")
    if (leafAccounts.length === 0) {
        return {
            error: 'No leaf accounts are configured for this user. Please create a leaf account in the app first.'
        };
    }
    const tokenMatch = leafAccounts.filter(a => {
        if (!a.fullName) return false;
        const tokens = a.fullName.toLowerCase().split(/[\s-]+/).filter(Boolean);
        return tokens.every(tok => q.includes(tok));
    });
    if (tokenMatch.length === 1) {
        return { account: tokenMatch[0] };
    }

    // Not found - return list of available leaf accounts
    const available = leafAccounts
        .map(a => a.fullName || a.name)
        .filter(Boolean);

    return {
        error: `Account '${query}' does not exist. Available accounts: ${available.join(', ') || 'none'}. Please ask the user which account to use.`
    };
}

/**
 * @purpose Fetches and hierarchically enriches all accounts for a user from Firestore.
 * @invariant Returns [] when no accounts exist instead of synthesizing virtual default_* accounts.
 * @sideEffects Reads user accounts collection from Firestore.
 */
export async function handleGetAccounts(userId: string): Promise<AccountDoc[]> {
    const accountsRef = accountsFirestoreDb.collection('users').doc(userId).collection('accounts');
    const snapshot = await accountsRef.orderBy('name', 'asc').get();

    if (snapshot.empty) {
        return [];
    }

    const rawAccounts: AccountDoc[] = snapshot.docs.map((doc: { id: string; data: () => Omit<AccountDoc, 'id'> }) => ({
        id: doc.id,
        ...doc.data()
    }));

    return enrichAccountsWithHierarchy(rawAccounts);
}
