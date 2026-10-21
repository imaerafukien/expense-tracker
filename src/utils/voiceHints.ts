import type { Account, Category } from '../firebase/db';

/**
 * Builds acoustic disambiguation hints (account names, "Parent - Child" composite
 * account names, and category names) for voice transcription.
 */
export function buildVoiceHints(accounts: Account[], categories: Category[]): string[] {
    const accountNames = accounts.flatMap(a => {
        const names = [a.name];
        if (a.parentAccountId) {
            const parent = accounts.find(p => p.id === a.parentAccountId);
            if (parent) {
                names.push(`${parent.name} - ${a.name}`);
            }
        }
        return names;
    });
    const categoryNames = categories.map(c => c.name);
    return Array.from(new Set([...accountNames, ...categoryNames]));
}
