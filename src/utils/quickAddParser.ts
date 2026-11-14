/**
 * @purpose Quick-Add Command Natural Language Parsing and Entity Resolution Engine.
 *          Extracts amounts, merchants, account hints, and categories from unstructured shorthand input
 *          and safely maps them to verified leaf accounts and categories.
 *
 * @primitive ParsedActionPreview (Domain: EXP)
 *
 * @invariant 1. Only resolves hints to leaf transactable accounts; parent groups are never charged.
 * @invariant 2. Ambiguous substring matches return empty string to prevent misallocations.
 *
 * @sideEffects Pure heuristic parsing; zero side effects.
 *
 * @whyNot Regex-only execution: Ambiguous matches could charge incorrect accounts. Strict leaf verification
 *         ensures high-confidence parsing before triggering database mutations.
 */

import type { Account, Category } from '../firebase/db';
import { getLeafAccounts } from './accountHierarchy';

/**
 * @purpose Preview container holding parsed financial transaction intent extracted from natural text.
 */
export interface ParsedActionPreview {
    rawPrompt: string;
    merchant: string;
    amount: number;
    accountHint?: string;
    categoryHint?: string;
}

/**
 * @purpose Simple client-side heuristic parser for quick "Add" commands providing an immediate local action confirmation preview.
 *
 * @param text Natural language quick-add string (e.g. "Add ₱1,850 Wildflour on BPI Visa").
 * @returns ParsedActionPreview or null if text does not match supported syntax.
 */
export function parseQuickAddCommand(text: string): ParsedActionPreview | null {
    const trimmed = text.trim();
    // Case 1: With explicit account delimiter (e.g. "Add ₱1,850 Wildflour on BPI Visa")
    const withAccountMatch = trimmed.match(
        /^(?:add|spend|spent|record)?\s*(?:₱|p|php)?\s*([\d,]+(?:\.\d{1,2})?)\s*(?:for|at)?\s+(.+?)\s+(?:on|via|using|from)\s+(.+)$/i
    );
    if (withAccountMatch) {
        const rawAmount = parseFloat(withAccountMatch[1].replace(/,/g, ''));
        const merchant = withAccountMatch[2]?.trim() || 'Expense';
        const accountHint = withAccountMatch[3]?.trim();
        if (!isNaN(rawAmount) && rawAmount > 0) {
            return {
                rawPrompt: trimmed,
                amount: rawAmount,
                merchant,
                accountHint
            };
        }
    }

    // Case 2: Simple amount + merchant (e.g. "Add ₱1,850 Wildflour" or "1850 Wildflour")
    const simpleMatch = trimmed.match(
        /^(?:add|spend|spent|record)?\s*(?:₱|p|php)?\s*([\d,]+(?:\.\d{1,2})?)\s*(?:for|at)?\s+(.+)$/i
    );
    if (simpleMatch) {
        const rawAmount = parseFloat(simpleMatch[1].replace(/,/g, ''));
        const merchant = simpleMatch[2]?.trim() || 'Expense';
        if (!isNaN(rawAmount) && rawAmount > 0) {
            return {
                rawPrompt: trimmed,
                amount: rawAmount,
                merchant
            };
        }
    }

    return null;
}

/**
 * @purpose Resolves an account name/hint strictly to a single leaf account.
 *
 * Rules:
 * - Empty or 'default' hints return the user's configured default leaf account name if one exists, otherwise empty string ('').
 * - Matches against leaf accounts only (using getLeafAccounts) so parent groups cannot be charged.
 * - If the hint matches a parent group header, returns empty string ('').
 * - Prefers an exact match (case-insensitive, trimmed).
 * - Falls back to substring matching only if it unambiguously resolves to exactly one leaf account.
 * - If zero or multiple matches exist, returns empty string ('') requiring user selection.
 */
export function resolveLeafAccountName(
    hint: string | undefined | null,
    accounts: Account[]
): string {
    const leafAccounts = getLeafAccounts(accounts);
    if (!hint || !hint.trim() || hint.trim().toLowerCase() === 'default') {
        const defaultLeaf = leafAccounts.find(acc => acc.isDefault);
        return defaultLeaf ? defaultLeaf.name : '';
    }
    const normalizedHint = hint.trim().toLowerCase();

    // Guardrail: Never charge parent group headers (e.g. "BPI")
    const isParentGroup = accounts.some(
        acc => !leafAccounts.includes(acc) && acc.name.trim().toLowerCase() === normalizedHint
    );
    if (isParentGroup) {
        return '';
    }

    // 1. Exact match against leaf accounts (case-insensitive, trimmed)
    const exactMatches = leafAccounts.filter(
        acc => acc.name.trim().toLowerCase() === normalizedHint
    );
    if (exactMatches.length === 1) {
        return exactMatches[0].name;
    }
    if (exactMatches.length > 1) {
        return '';
    }

    // 2. Substring match fallback (case-insensitive) - accept only if exactly one leaf matches
    const substringMatches = leafAccounts.filter(
        acc => acc.name.trim().toLowerCase().includes(normalizedHint)
    );
    if (substringMatches.length === 1) {
        return substringMatches[0].name;
    }

    return '';
}

/**
 * @purpose Resolves a category name/hint against existing categories.
 *
 * Rules:
 * - Empty or whitespace hints return empty string ('').
 * - Matches only if it matches exactly one existing category name (case-insensitive, trimmed).
 * - If zero or multiple matches exist, returns empty string ('') requiring user selection.
 */
export function resolveCategoryName(
    hint: string | undefined | null,
    categories: Category[]
): string {
    if (!hint || !hint.trim()) return '';
    const normalizedHint = hint.trim().toLowerCase();

    const matches = categories.filter(
        cat => cat.name.trim().toLowerCase() === normalizedHint
    );
    return matches.length === 1 ? matches[0].name : '';
}
