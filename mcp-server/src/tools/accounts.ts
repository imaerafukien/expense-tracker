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
    isDefault?: boolean;
}

/**
 * @purpose Zod schema for get_accounts tool input parameters.
 */
export const GetAccountsSchema = z.object({});

/**
 * @purpose Enriches a flat list of account documents with parent bank group names,
 *          composite display names (e.g. "BPI - Personal"), and parent flags.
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
        const isParent = parentIdSet.has(acc.id);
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
            isDefault: !isParent && acc.isDefault ? true : undefined
        };
    });
}

/**
 * @purpose Finds the configured default leaf account (isDefault === true and !isParent) from an enriched account list.
 */
export function getDefaultLeafAccount(enrichedAccounts: AccountDoc[]): AccountDoc | undefined {
    return enrichedAccounts.find(a => !a.isParent && a.isDefault === true);
}

/**
 * @purpose Resolves an account identifier or user-provided name string against
 *          the user's enriched account list with hierarchical tolerance.
 */
export function resolveAccountFromList(
    enrichedAccounts: AccountDoc[],
    query: string
): { account?: AccountDoc; error?: string } {
    const q = query.trim().toLowerCase();
    if (!q || q === 'default') {
        const defaultAcc = getDefaultLeafAccount(enrichedAccounts);
        if (defaultAcc) {
            return { account: defaultAcc };
        }
        return { error: 'No account specified and no default account is configured.' };
    }

    // 1. Direct ID match
    const byId = enrichedAccounts.find(a => a.id === query);
    if (byId) {
        if (byId.isParent) {
            const children = enrichedAccounts
                .filter(a => a.parentAccountId === byId.id)
                .map(a => a.name)
                .filter(Boolean);
            return {
                error: `Account '${byId.name}' is an account group with sub-accounts: ${children.join(', ')}. Please specify which sub-account to use (e.g. '${byId.name} - ${children[0]}').`
            };
        }
        return { account: byId };
    }

    // 2. Exact fullName match (e.g. "BPI - Personal")
    const byFullName = enrichedAccounts.find(a => a.fullName?.toLowerCase() === q);
    if (byFullName) {
        if (byFullName.isParent) {
            const children = enrichedAccounts
                .filter(a => a.parentAccountId === byFullName.id)
                .map(a => a.name)
                .filter(Boolean);
            return {
                error: `Account '${byFullName.name}' is an account group with sub-accounts: ${children.join(', ')}. Please specify which sub-account to use (e.g. '${byFullName.name} - ${children[0]}').`
            };
        }
        return { account: byFullName };
    }

    // 3. Normalized string match without dashes or punctuation (e.g. "BPI Personal" matching "BPI - Personal")
    const normalize = (s: string) => s.replace(/[^a-z0-9]/gi, '').toLowerCase();
    const qNorm = normalize(query);
    const byNormalized = enrichedAccounts.find(a => a.fullName && normalize(a.fullName) === qNorm);
    if (byNormalized) {
        if (byNormalized.isParent) {
            const children = enrichedAccounts
                .filter(a => a.parentAccountId === byNormalized.id)
                .map(a => a.name)
                .filter(Boolean);
            return {
                error: `Account '${byNormalized.name}' is an account group with sub-accounts: ${children.join(', ')}. Please specify which sub-account to use (e.g. '${byNormalized.name} - ${children[0]}').`
            };
        }
        return { account: byNormalized };
    }

    // 4. Case-insensitive leaf name match (e.g. "Personal" or "Rewards Card")
    const byName = enrichedAccounts.filter(a => a.name?.toLowerCase() === q);
    if (byName.length === 1) {
        const single = byName[0];
        if (single.isParent) {
            const children = enrichedAccounts
                .filter(a => a.parentAccountId === single.id)
                .map(a => a.name)
                .filter(Boolean);
            return {
                error: `Account '${single.name}' is an account group with sub-accounts: ${children.join(', ')}. Please specify which sub-account to use (e.g. '${single.name} - ${children[0]}').`
            };
        }
        return { account: single };
    } else if (byName.length > 1) {
        const candidates = byName.map(a => a.fullName || a.name).join(', ');
        return {
            error: `Multiple accounts matched '${query}': ${candidates}. Please specify the full name (e.g. '${byName[0].fullName}').`
        };
    }

    // 5. Parent + child token match on leaf accounts (e.g. "bpi personal account")
    const leafAccounts = enrichedAccounts.filter(a => !a.isParent);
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
 */
export async function handleGetAccounts(userId: string): Promise<AccountDoc[]> {
    const accountsRef = adminDb.collection('users').doc(userId).collection('accounts');
    const snapshot = await accountsRef.orderBy('name', 'asc').get();

    if (snapshot.empty) {
        // Return standard defaults if none exist in user document
        return [
            { id: 'default_cash', name: 'Cash on Hand', fullName: 'Cash on Hand', type: 'cash', balance: 0 },
            { id: 'default_bpi', name: 'BPI Personal', fullName: 'BPI Personal', type: 'bank', balance: 0 },
            { id: 'default_gcash', name: 'GCash', fullName: 'GCash', type: 'wallet', balance: 0 },
            { id: 'default_maya', name: 'Maya', fullName: 'Maya', type: 'wallet', balance: 0 },
        ];
    }

    const rawAccounts: AccountDoc[] = snapshot.docs.map(doc => ({
        id: doc.id,
        ...(doc.data() as Omit<AccountDoc, 'id'>)
    }));

    return enrichAccountsWithHierarchy(rawAccounts);
}
