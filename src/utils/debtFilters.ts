/**
 * @purpose Pure, React-free, Firebase-free Debt Records & Logs filtering, contact filter option
 *          synthesis, and filtered remaining-balance summarization engine (AGE-59 / #70).
 *
 * @primitive DebtFilterEngine (Domain: EXP)
 *
 * @invariant 1. Filtering is strictly read-only, preserves input ordering, and never matches internal IDs
 *               or the synthetic 'Shared Bill / Item' UI placeholder unless literally persisted in notes/contactName.
 * @invariant 2. Contact option synthesis prepends { id: '', label: 'All Contacts' }, deduplicates IDs,
 *               and surfaces orphaned debt contactIds with sublabel 'Deleted / Archived'.
 * @invariant 3. Summarization skips 'settled' obligations, falls back to principal amount when
 *               remainingAmount is undefined (M1 legacy), clamps invalid/negative values to 0, and rounds to 2 decimals.
 *
 * @sideEffects Pure in-memory calculation; zero DOM, React, storage, or Firestore side effects.
 *
 * @whyNot Inline filter/reduce callbacks inside DebtLedgerSection.tsx: Isolating pure filter logic here
 *         allows sub-millisecond Node --experimental-strip-types unit tests without jsdom or Firebase mocks.
 */

import type { Contact, DebtRecord, DebtStatus, DebtType } from '../types/accounting';
import type { ComboboxOptionLike } from './comboboxState';

/**
 * @purpose Allowed values for the debt direction filter dropdown.
 */
export type DebtTypeFilter = 'all' | DebtType;

/**
 * @purpose Allowed values for the debt lifecycle status filter dropdown.
 */
export type DebtStatusFilter = 'all' | DebtStatus;

/**
 * @purpose Multi-dimensional filter criteria for Debt Records & Logs.
 */
export interface DebtFilterCriteria {
    contactId?: string;        // '' | undefined => all contacts
    type?: DebtTypeFilter;     // 'all' | undefined => all types
    status?: DebtStatusFilter; // 'all' | undefined => all statuses
    searchQuery?: string;      // trimmed case-insensitive substring on notes & contactName
}

/**
 * @purpose Filtered debt count and remaining receivable/payable totals for the ledger summary strip.
 */
export interface FilteredDebtsSummary {
    shownCount: number;
    totalCount: number;
    receivableRemaining: number;
    payableRemaining: number;
    netRemaining: number;
}

/**
 * @purpose Canonical unfiltered baseline state for Debt Records & Logs.
 */
export const DEFAULT_DEBT_FILTERS: Readonly<Required<DebtFilterCriteria>> = Object.freeze({
    contactId: '',
    type: 'all',
    status: 'all',
    searchQuery: ''
});

/**
 * @purpose Rounds a numeric currency value to 2 decimal places (centavos) and normalizes -0 to 0.
 *
 * @sideEffects Pure math; zero mutations.
 */
function round2(value: number): number {
    const rounded = Math.round(value * 100) / 100;
    return rounded === 0 ? 0 : rounded;
}

/**
 * @purpose Determines whether any debt filter dimension deviates from the unfiltered default state.
 *
 * @primitive DebtFilterEngine (Domain: EXP)
 * @sideEffects Pure predicate; zero mutations.
 */
export function hasActiveDebtFilters(filters: DebtFilterCriteria): boolean {
    const contactId = (filters.contactId ?? '').trim();
    const searchQuery = (filters.searchQuery ?? '').trim();
    const hasType = Boolean(filters.type && filters.type !== 'all');
    const hasStatus = Boolean(filters.status && filters.status !== 'all');
    return contactId !== '' || hasType || hasStatus || searchQuery !== '';
}

/**
 * @purpose Synthesizes Contact Combobox options by prepending 'All Contacts', appending alphabetically
 *          sorted active contacts, and appending deduplicated orphaned debt contacts under 'Deleted / Archived'.
 *
 * @primitive DebtFilterEngine (Domain: EXP)
 * @invariant Never emits duplicate IDs or mutates input arrays; skips empty/missing debt contactIds.
 * @sideEffects Pure transformation; zero mutations.
 */
export function buildDebtContactFilterOptions(
    contacts: readonly Contact[],
    debts: readonly DebtRecord[]
): ComboboxOptionLike[] {
    const options: ComboboxOptionLike[] = [{ id: '', label: 'All Contacts' }];
    const seenIds = new Set<string>(['']);

    const activeContacts = contacts
        .filter((contact): contact is Contact & { id: string } => Boolean(contact.id && contact.id.trim() !== ''))
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    for (const contact of activeContacts) {
        if (seenIds.has(contact.id)) continue;
        seenIds.add(contact.id);
        options.push({
            id: contact.id,
            label: contact.name,
            sublabel: contact.category || undefined
        });
    }

    const orphanById = new Map<string, string>();
    for (const debt of debts) {
        const contactId = debt.contactId?.trim();
        if (!contactId || seenIds.has(contactId)) continue;
        const candidateName = debt.contactName?.trim() || '';
        if (!orphanById.has(contactId)) {
            orphanById.set(contactId, candidateName || 'Deleted Contact');
        } else if (orphanById.get(contactId) === 'Deleted Contact' && candidateName) {
            orphanById.set(contactId, candidateName);
        }
    }

    const sortedOrphans = Array.from(orphanById.entries()).sort((a, b) =>
        a[1].localeCompare(b[1], undefined, { sensitivity: 'base' })
    );

    for (const [id, label] of sortedOrphans) {
        seenIds.add(id);
        options.push({
            id,
            label,
            sublabel: 'Deleted / Archived'
        });
    }

    return options;
}

/**
 * @purpose Filters debt records using AND-composition across contactId, type, status, and
 *          case-insensitive trimmed substring matching on notes and contactName.
 *
 * @primitive DebtFilterEngine (Domain: EXP)
 * @invariant Preserves input order, returns a new array, and never matches internal IDs or synthetic UI fallbacks.
 * @sideEffects Pure filter; zero mutations.
 */
export function filterDebtRecords(
    debts: readonly DebtRecord[],
    filters: DebtFilterCriteria
): DebtRecord[] {
    if (!hasActiveDebtFilters(filters)) {
        return [...debts];
    }

    const contactId = (filters.contactId ?? '').trim();
    const typeFilter = filters.type && filters.type !== 'all' ? filters.type : null;
    const statusFilter = filters.status && filters.status !== 'all' ? filters.status : null;
    const query = (filters.searchQuery ?? '').trim().toLowerCase();

    return debts.filter((record) => {
        if (contactId && record.contactId !== contactId) {
            return false;
        }
        if (typeFilter && record.type !== typeFilter) {
            return false;
        }
        if (statusFilter && record.status !== statusFilter) {
            return false;
        }
        if (query) {
            const notesText = (record.notes ?? '').toLowerCase();
            const contactText = (record.contactName ?? '').toLowerCase();
            if (!notesText.includes(query) && !contactText.includes(query)) {
                return false;
            }
        }
        return true;
    });
}

/**
 * @purpose Aggregates filtered debt count and remaining receivable, payable, and net balances
 *          with M1 legacy fallback for missing remainingAmount and centavo-safe rounding.
 *
 * @primitive DebtFilterEngine (Domain: EXP)
 * @invariant Skips 'settled' obligations, clamps non-finite/negative amounts to 0, and never emits -0.
 * @sideEffects Pure aggregation; zero mutations.
 */
export function summarizeFilteredDebts(
    filteredDebts: readonly DebtRecord[],
    totalCount: number
): FilteredDebtsSummary {
    let receivableSum = 0;
    let payableSum = 0;

    for (const record of filteredDebts) {
        if (record.status === 'settled') continue;
        const raw = record.remainingAmount !== undefined ? record.remainingAmount : record.amount;
        const safeAmount = Number.isFinite(raw) && raw > 0 ? raw : 0;

        if (record.type === 'receivable') {
            receivableSum += safeAmount;
        } else if (record.type === 'payable') {
            payableSum += safeAmount;
        }
    }

    const receivableRemaining = round2(receivableSum);
    const payableRemaining = round2(payableSum);
    const netRemaining = round2(receivableRemaining - payableRemaining);

    return {
        shownCount: filteredDebts.length,
        totalCount,
        receivableRemaining,
        payableRemaining,
        netRemaining
    };
}
