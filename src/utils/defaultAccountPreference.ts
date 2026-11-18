/**
 * @purpose User-scoped local browser preference cache and 5-tier leaf-account default resolver
 *          shared across AddTransactionModal, ReceiptScannerModal, and Settings default updates.
 *
 * @primitive DefaultAccountPreference (Domain: EXP)
 *
 * @invariant 1. Only transactable leaf accounts passing isTransactableLeafAccount() may ever be returned or cached.
 * @invariant 2. Precedence is strictly: explicit draft > validated cached leaf > Settings isDefault leaf > first wallet leaf > first leaf.
 * @invariant 3. Cache keys are strictly isolated per userId and never read/written when userId is blank.
 *
 * @sideEffects Reads, writes, and removes a single string key in injected or browser localStorage inside try/catch guards.
 *
 * @whyNot Storing cached default in Firestore: Per-device quick-entry stickiness should feel instantaneous
 *         across modal opens without adding Firestore write latency, while Settings isDefault remains canonical across devices.
 */

import { isTransactableLeafAccount, type AccountRefLike } from './validators.ts';

/**
 * @purpose Key prefix for user-scoped localStorage entries caching the last-used leaf account ID.
 */
export const DEFAULT_ACCOUNT_STORAGE_PREFIX = 'expense_tracker_last_account_';

/**
 * @purpose Minimal Web Storage adapter contract enabling dependency injection in Node tests without DOM globals.
 */
export interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

/**
 * @purpose Options configuring 5-tier default leaf-account resolution.
 */
export interface ResolvePreferredLeafAccountOptions {
    userId?: string | null;
    cachedAccountId?: string | null;
    explicitAccountId?: string | null;
    explicitAccountName?: string | null;
    storage?: StorageLike | null;
}

/**
 * @purpose Safely resolves the storage adapter from an explicit injection or globalThis.localStorage.
 */
function resolveStorage(storage?: StorageLike | null): StorageLike | null {
    if (storage !== undefined) {
        return storage;
    }
    try {
        return typeof globalThis !== 'undefined' && 'localStorage' in globalThis
            ? (globalThis.localStorage ?? null)
            : null;
    } catch {
        return null;
    }
}

/**
 * @purpose Builds the user-scoped localStorage key for storing the last-used leaf account ID.
 */
export function getDefaultAccountStorageKey(userId: string): string {
    return `${DEFAULT_ACCOUNT_STORAGE_PREFIX}${userId.trim()}`;
}

/**
 * @purpose Reads the user's cached default account ID from localStorage with strict blank-user and error guards.
 *
 * @sideEffects Reads from StorageLike inside try/catch; never throws.
 */
export function readCachedDefaultAccountId(
    userId?: string | null,
    storage?: StorageLike | null
): string | null {
    const trimmedUserId = userId?.trim();
    const targetStorage = resolveStorage(storage);
    if (!trimmedUserId || !targetStorage) {
        return null;
    }
    try {
        const raw = targetStorage.getItem(getDefaultAccountStorageKey(trimmedUserId));
        const trimmed = raw?.trim();
        return trimmed ? trimmed : null;
    } catch {
        return null;
    }
}

/**
 * @purpose Persists the user's explicitly chosen Create-mode leaf account ID to user-scoped localStorage.
 *
 * @sideEffects Writes plain account ID string to StorageLike inside try/catch; never throws.
 */
export function writeCachedDefaultAccountId(
    userId?: string | null,
    accountId?: string | null,
    storage?: StorageLike | null
): void {
    const trimmedUserId = userId?.trim();
    const trimmedAccountId = accountId?.trim();
    const targetStorage = resolveStorage(storage);
    if (!trimmedUserId || !trimmedAccountId || !targetStorage) {
        return;
    }
    try {
        targetStorage.setItem(getDefaultAccountStorageKey(trimmedUserId), trimmedAccountId);
    } catch {
        // Ignore storage quota / private-browsing security errors
    }
}

/**
 * @purpose Clears the user's cached default account ID so canonical Settings isDefault takes effect immediately.
 *
 * @sideEffects Removes the user-scoped key from StorageLike inside try/catch; never throws.
 */
export function clearCachedDefaultAccountId(
    userId?: string | null,
    storage?: StorageLike | null
): void {
    const trimmedUserId = userId?.trim();
    const targetStorage = resolveStorage(storage);
    if (!trimmedUserId || !targetStorage) {
        return;
    }
    try {
        targetStorage.removeItem(getDefaultAccountStorageKey(trimmedUserId));
    } catch {
        // Ignore storage security errors
    }
}

/**
 * @purpose Resolves the preferred transactable leaf account using exact 5-tier precedence:
 *          explicit draft > validated cached leaf > Settings isDefault leaf > first 'wallet' leaf > first leaf.
 *
 * @primitive AccountHierarchy (Domain: EXP)
 * @invariant Strictly rejects deleted accounts, group headers, and accounts with children via isTransactableLeafAccount().
 * @sideEffects Reads user-scoped localStorage only when options.cachedAccountId is undefined.
 */
export function resolvePreferredLeafAccount<T extends AccountRefLike>(
    accounts: T[],
    options?: ResolvePreferredLeafAccountOptions
): T | undefined {
    const leafAccounts = accounts.filter((acc) => isTransactableLeafAccount(acc, accounts));
    if (leafAccounts.length === 0) {
        return undefined;
    }

    // Tier 1: Explicit draft account (Edit Mode or Duplicate Row #15)
    const explicitId = options?.explicitAccountId?.trim();
    const explicitName = options?.explicitAccountName?.trim().toLowerCase();
    if (explicitId || explicitName) {
        const matched =
            (explicitId ? accounts.find((acc) => acc.id === explicitId) : undefined) ??
            (explicitName
                ? accounts.find((acc) => acc.name.trim().toLowerCase() === explicitName)
                : undefined);
        if (matched && isTransactableLeafAccount(matched, accounts)) {
            return matched;
        }
    }

    // Tier 2: Validated cached last-used leaf account
    const cachedId =
        options?.cachedAccountId !== undefined
            ? options.cachedAccountId
            : readCachedDefaultAccountId(options?.userId, options?.storage);
    const trimmedCachedId = cachedId?.trim();
    if (trimmedCachedId) {
        const cachedAcc = accounts.find((acc) => acc.id === trimmedCachedId);
        if (cachedAcc && isTransactableLeafAccount(cachedAcc, accounts)) {
            return cachedAcc;
        }
    }

    // Tier 3: Settings canonical isDefault leaf account
    const defaultLeaf = leafAccounts.find((acc) => acc.isDefault === true);
    if (defaultLeaf) {
        return defaultLeaf;
    }

    // Tier 4: First 'wallet' leaf account
    const walletLeaf = leafAccounts.find((acc) => acc.type === 'wallet');
    if (walletLeaf) {
        return walletLeaf;
    }

    // Tier 5: First available leaf account
    return leafAccounts[0];
}
