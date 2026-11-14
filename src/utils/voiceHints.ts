/**
 * @purpose Acoustic Speech Hints Generation Engine.
 *          Builds contextual phoneme and vocabulary hint lists from user accounts and categories
 *          to guide Gemini multimodal voice transcription models.
 *
 * @primitive VoiceHints (Domain: EXP)
 *
 * @sideEffects Pure calculation; zero mutations.
 */

import type { Account, Category } from '../firebase/db';

/**
 * @purpose Builds acoustic disambiguation hints (account names, "Parent - Child" composite account names, and category names) for voice transcription.
 *
 * @param accounts User accounts list.
 * @param categories User categories list.
 * @returns Deduplicated array of string hints for speech recognition biasing.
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
