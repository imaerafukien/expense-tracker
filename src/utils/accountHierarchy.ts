/**
 * @purpose Hierarchical Account Organization Engine.
 *          Structures flat Firestore accounts into multi-tier parent-child trees and selects,
 *          preventing double-counting in net worth calculations.
 *
 * @primitive AccountHierarchy (Domain: EXP)
 *
 * @invariant 1. Parent accounts display aggregated balances of children; only leaf accounts are transactable.
 * @invariant 2. Net worth and asset calculations must strictly aggregate leaf accounts to eliminate double-counting.
 *
 * @sideEffects Pure calculation functions; zero mutations to account state.
 *
 * @whyNot Direct recursive tree in Firestore: Flat account collections simplify queries and indexed updates,
 *         while computing the hierarchy in memory maintains sub-millisecond UI rendering speeds.
 */

import type { Account } from '../firebase/accounts';
import type { Contact } from '../types/accounting';
import { formatPaidByAccountLabel, formatPaidByContactOptionId } from './contactFundedExpense.ts';
import { formatCurrency } from './formatters.ts';

/**
 * @purpose Represents a parent account node containing child sub-accounts and their aggregated balance.
 */
export interface AccountGroupNode {
    account: Account;
    children: Account[];
    totalBalance: number;
}

/**
 * @purpose Structural representation of organized accounts categorized into parent groups, standalone accounts, and transactable leaves.
 */
export interface AccountHierarchy {
    /** Parent accounts / groups that contain one or more sub-accounts */
    parentGroups: AccountGroupNode[];
    /** Standalone accounts that have no parent and have no children */
    standaloneAccounts: Account[];
    /** All accounts that can hold transactions (children + standalone accounts) */
    transactableAccounts: Account[];
}

/**
 * @purpose Organizes a flat list of accounts into a hierarchical structure of parent groups, standalone accounts, and transactable leaves.
 *
 * @primitive AccountHierarchy (Domain: EXP)
 *
 * @invariant 1. Accounts with children become parent groups; accounts without parent or children become standalone accounts.
 * @invariant 2. Children balances aggregate into parent group totalBalance without mutating child records.
 *
 * @sideEffects Pure in-memory transformation; zero filesystem or database side effects.
 *
 * @whyNot Dynamic subcollections in Firestore: Resolving subcollections requires N+1 roundtrips. In-memory grouping scales across hundreds of accounts instantly.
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
 * @purpose Returns only the leaf/transactable accounts to prevent double-counting parent balances in net worth calculations.
 *
 * @primitive Account (Domain: EXP)
 *
 * @invariant Only accounts whose IDs do not appear as parentAccountId in the account set are returned.
 *
 * @sideEffects Pure filter operation; zero side effects.
 *
 * @whyNot Boolean isParent flag on document: Derived hierarchy prevents desynchronization when child accounts are deleted or reparented.
 *
 * @param accounts Account list to filter.
 * @param allAccounts Optional context account list to identify parent IDs.
 */
export function getLeafAccounts(accounts: Account[], allAccounts?: Account[]): Account[] {
    const context = allAccounts || accounts;
    const parentIds = new Set(context.map(a => a.parentAccountId).filter(Boolean));
    return accounts.filter(a => !a.id || !parentIds.has(a.id));
}

/**
 * @purpose Formatted option model for combobox and select dropdowns supporting visual hierarchy indentation and disabling.
 */
export interface AccountSelectOption {
    id: string;
    label: string;
    sublabel?: string;
    depth?: number;
    isDisabled?: boolean;
    isHeader?: boolean;
}

/**
 * @purpose Configuration options for formatting account selection dropdown options including exclusions, credit filtering, balance sublabels, and header visibility.
 */
export interface AccountSelectOptionsConfig {
    excludeAccountId?: string;      // shown disabled with sublabel '(Source)'
    isTransferDestination?: boolean; // liabilities header/labels say 'Credit Card Payment'
    hasTypeSublabels?: boolean;      // assets: TYPE uppercased; liabilities: 'Credit Card'
    includeCredit?: boolean;         // default true; set false to omit credit liability accounts
    showBalances?: boolean;          // default false; formats sublabel as `TYPE • ₱X,XXX.XX`
    showSectionHeaders?: boolean;    // default true; hides top 'Liquid Assets'/'Liabilities' headers when false
    prependOptions?: AccountSelectOption[]; // optional leading options (e.g. '-- No Account Sync --')
    paidByContacts?: Contact[];             // optional contacts for Expense "Paid by Someone (Contact / A/P)" section
    includePaidByContacts?: boolean;        // default false; set true in Expense mode to append contact funding options
    pinnedPaidByContact?: { id: string; name: string; category?: string } | null; // ensures archived contact remains selectable when editing
}

function pushAccountOption(
    options: AccountSelectOption[],
    account: Account,
    depth: number,
    isLiability: boolean,
    config: AccountSelectOptionsConfig
): void {
    const id = account.id || account.name;
    const isExcluded = Boolean(config.excludeAccountId && id === config.excludeAccountId);
    const label = isLiability && config.isTransferDestination
        ? `${account.name} (Credit Card Payment)`
        : account.name;

    const typeLabel = isLiability ? 'Credit Card' : (account.type || 'BANK').toUpperCase();
    const sublabel = isExcluded
        ? '(Source)'
        : config.showBalances
            ? `${typeLabel} • ${formatCurrency(account.balance || 0)}`
            : config.hasTypeSublabels
                ? typeLabel
                : undefined;

    const option: AccountSelectOption = {
        id,
        label,
        depth,
    };

    if (isExcluded) {
        option.isDisabled = true;
    }
    if (sublabel !== undefined) {
        option.sublabel = sublabel;
    }

    options.push(option);
}

/**
 * @purpose Builds flat combobox options for account selection from accounts, partitioned into Liquid Assets and Liabilities sections with hierarchy indentation.
 *
 * @primitive AccountSelectOption (Domain: EXP)
 *
 * @invariant 1. Group headers are non-selectable (isHeader: true); excluded source accounts are disabled.
 * @invariant 2. Asset and liability group headers use distinct ID prefixes (account-group-asset-* vs account-group-liability-*) to prevent duplicate React keys on cross-type parent groups.
 *
 * @sideEffects Pure in-memory projection; zero side effects.
 *
 * @whyNot Native optgroup: HTML optgroup lacks styling flexibility, nesting depth, and searchability required by institutional finance comboboxes.
 *
 * @param accounts The list of all available accounts.
 * @param config Optional configuration for exclusions, transfer destination formatting, balance sublabels, and credit filtering.
 * @returns Array of AccountSelectOption formatted for combobox dropdowns.
 */
export function buildAccountSelectOptions(
    accounts: Account[],
    config: AccountSelectOptionsConfig = {}
): AccountSelectOption[] {
    const includeCredit = config.includeCredit !== false;
    const showSectionHeaders = config.showSectionHeaders !== false;

    const assetHierarchy = buildAccountHierarchy(accounts.filter(a => a.type !== 'credit'), accounts);
    const liabilityHierarchy = includeCredit
        ? buildAccountHierarchy(accounts.filter(a => a.type === 'credit'), accounts)
        : null;

    const options: AccountSelectOption[] = config.prependOptions ? [...config.prependOptions] : [];

    // 1. Assets
    if (showSectionHeaders) {
        options.push({
            id: 'header-liquid',
            label: '🏦 Liquid Assets (Banks, Wallets, Cash)',
            isHeader: true,
            depth: 0,
        });
    }

    for (const group of assetHierarchy.parentGroups) {
        options.push({
            id: `account-group-asset-${group.account.id || group.account.name}`,
            label: `── ${group.account.name} ──`,
            isHeader: true,
            depth: 1,
        });
        for (const child of group.children) {
            pushAccountOption(options, child, 1, false, config);
        }
    }

    for (const acc of assetHierarchy.standaloneAccounts) {
        if ((acc as Account & { isGroupHeader?: boolean }).isGroupHeader) continue;
        pushAccountOption(options, acc, 0, false, config);
    }

    // 2. Liabilities
    if (includeCredit && liabilityHierarchy) {
        if (showSectionHeaders) {
            options.push({
                id: 'header-liabilities',
                label: config.isTransferDestination
                    ? '💳 Liabilities (Pay Credit Card Bill)'
                    : '💳 Liabilities (Credit Cards)',
                isHeader: true,
                depth: 0,
            });
        }

        for (const group of liabilityHierarchy.parentGroups) {
            options.push({
                id: `account-group-liability-${group.account.id || group.account.name}`,
                label: `── ${group.account.name} ──`,
                isHeader: true,
                depth: 1,
            });
            for (const child of group.children) {
                pushAccountOption(options, child, 1, true, config);
            }
        }

        for (const acc of liabilityHierarchy.standaloneAccounts) {
            if ((acc as Account & { isGroupHeader?: boolean }).isGroupHeader) continue;
            pushAccountOption(options, acc, 0, true, config);
        }
    }

    // 3. Paid by Someone (Contact / A/P) — Expense mode only
    if (config.includePaidByContacts) {
        const activeContacts = (config.paidByContacts || [])
            .filter(c => Boolean(c.id) && !c.isArchived)
            .slice()
            .sort((a, b) => a.name.localeCompare(b.name));

        const seenContactIds = new Set<string>();
        const contactEntries: Array<{ id: string; name: string; category?: string }> = [];

        if (config.pinnedPaidByContact?.id) {
            seenContactIds.add(config.pinnedPaidByContact.id);
            contactEntries.push({
                id: config.pinnedPaidByContact.id,
                name: config.pinnedPaidByContact.name,
                category: config.pinnedPaidByContact.category,
            });
        }

        for (const contact of activeContacts) {
            if (!contact.id || seenContactIds.has(contact.id)) continue;
            seenContactIds.add(contact.id);
            contactEntries.push({
                id: contact.id,
                name: contact.name,
                category: contact.category,
            });
        }

        if (showSectionHeaders) {
            options.push({
                id: 'header-paid-by-contact',
                label: '👤 Paid by Someone (Contact / A/P)',
                isHeader: true,
                depth: 0,
            });
        }

        for (const entry of contactEntries) {
            options.push({
                id: formatPaidByContactOptionId(entry.id),
                label: formatPaidByAccountLabel(entry.name),
                sublabel: `${entry.category || 'Person'} • A/P`,
                depth: 0,
            });
        }
    }

    return options;
}
