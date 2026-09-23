/**
 * Category Matcher & Disambiguation Utility
 * Detects whether a requested category is an abbreviation, synonym, typo, or partial
 * match of an existing category so the agent can clarify before creating duplicates.
 */

const SYNONYM_MAP: Record<string, string[]> = {
    'transportation': ['transpo', 'gas', 'gasoline', 'fuel', 'fare', 'commute', 'commuting', 'uber', 'grab', 'taxi', 'jeep', 'jeepney', 'mrt', 'lrt', 'bus', 'toll', 'parking'],
    'food & dining': ['food', 'dining', 'dine out', 'restaurant', 'resto', 'groceries', 'grocery', 'lunch', 'dinner', 'breakfast', 'snack', 'snacks', 'fast food', 'takeout', 'coffee', 'cafe'],
    'utilities & bills': ['utilities', 'utility', 'bills', 'bill', 'electric', 'electricity', 'meralco', 'water', 'internet', 'wifi', 'pldt', 'globe', 'phone', 'load', 'mobile'],
    'housing & rent': ['rent', 'rental', 'housing', 'house', 'apartment', 'condo', 'mortgage'],
    'shopping & leisure': ['shopping', 'clothes', 'clothing', 'apparel', 'leisure', 'entertainment', 'movies', 'games', 'gaming'],
    'salary / income': ['salary', 'income', 'sweldo', 'sahod', 'payroll', 'paycheck', 'bonus'],
    'investments': ['investment', 'invest', 'stocks', 'crypto', 'funds', 'savings', 'dividends']
};

function levenshteinDistance(a: string, b: string): number {
    const matrix: number[][] = [];
    for (let i = 0; i <= b.length; i++) {
        matrix[i] = [i];
    }
    for (let j = 0; j <= a.length; j++) {
        matrix[0][j] = j;
    }
    for (let i = 1; i <= b.length; i++) {
        for (let j = 1; j <= a.length; j++) {
            if (b.charAt(i - 1) === a.charAt(j - 1)) {
                matrix[i][j] = matrix[i - 1][j - 1];
            } else {
                matrix[i][j] = Math.min(
                    matrix[i - 1][j - 1] + 1,
                    matrix[i][j - 1] + 1,
                    matrix[i - 1][j] + 1
                );
            }
        }
    }
    return matrix[b.length][a.length];
}

/**
 * Checks whether a requested category is similar to an existing category.
 * Returns the matched existing category name if similar (requiring user clarification).
 * Returns null if the category is an exact match (case-insensitive) OR completely novel.
 */
export function findSimilarCategory(
    requestedName: string,
    existingCategories: Array<{ name?: string }>
): string | null {
    const rawReq = requestedName.trim().toLowerCase();
    if (!rawReq) return null;

    // 1. Exact match check (case-insensitive) -> no disambiguation needed
    const hasExactMatch = existingCategories.some(c => (c.name || '').trim().toLowerCase() === rawReq);
    if (hasExactMatch) return null;

    for (const cat of existingCategories) {
        const catName = (cat.name || '').trim();
        const catLower = catName.toLowerCase();
        if (!catLower) continue;

        // Prefix / Substring match (e.g. "transpo" -> "transportation")
        if (rawReq.length >= 3) {
            if (catLower.startsWith(rawReq) || rawReq.startsWith(catLower)) {
                return catName;
            }
        }

        // Word-level match in compound categories (e.g. "Utilities" in "Utilities & Bills")
        const words = catLower.split(/[\s/&]+/).filter(w => w.length >= 3);
        if (words.some(w => w === rawReq || (rawReq.length >= 4 && w.startsWith(rawReq)))) {
            return catName;
        }

        // Typo check via Levenshtein distance (e.g. "Transportaton" vs "Transportation")
        if (catLower.length >= 5 && Math.abs(catLower.length - rawReq.length) <= 2) {
            const dist = levenshteinDistance(rawReq, catLower);
            if (dist <= 2) {
                return catName;
            }
        }

        // Synonym / Abbreviation map check
        for (const [standardKey, synonyms] of Object.entries(SYNONYM_MAP)) {
            if (catLower.includes(standardKey) || standardKey.includes(catLower)) {
                if (synonyms.includes(rawReq)) {
                    return catName;
                }
            }
        }
    }

    return null;
}
