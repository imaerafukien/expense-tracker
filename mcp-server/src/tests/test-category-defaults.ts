/**
 * @purpose Unit tests for AGE-56 / GitHub #67: OCR receipt category strict matching
 *          (resolveReceiptSuggestedCategory) and empty/populated handleGetCategories behavior.
 *
 * @primitive CategoryDefaultsTestSuite
 *
 * @sideEffects Uses in-memory mock Firestore DB via setIndexFirestoreDbForTesting; always resets in finally.
 */

import { resolveReceiptSuggestedCategory } from '../services/gemini.js';
import {
    handleGetCategories,
    setIndexFirestoreDbForTesting,
    resetIndexFirestoreDbForTesting
} from '../tools/index.js';

interface TestResult {
    name: string;
    passed: boolean;
    details: string;
}

interface MockCategoryRecord {
    id: string;
    name: string;
    type: 'expense' | 'income';
    parentCategoryId?: string | null;
}

function createMockCategoryDb(records: MockCategoryRecord[]) {
    return {
        collection(colName: string) {
            if (colName !== 'users') throw new Error(`Unexpected root collection: ${colName}`);
            return {
                doc(_userId: string) {
                    return {
                        collection(subName: string) {
                            if (subName !== 'categories') throw new Error(`Unexpected subcollection: ${subName}`);
                            return {
                                orderBy(field: string, direction: 'asc' | 'desc' = 'asc') {
                                    return {
                                        async get() {
                                            const sorted = [...records].sort((a, b) => {
                                                const av = String((a as unknown as Record<string, unknown>)[field] ?? '');
                                                const bv = String((b as unknown as Record<string, unknown>)[field] ?? '');
                                                return direction === 'asc'
                                                    ? av.localeCompare(bv)
                                                    : bv.localeCompare(av);
                                            });
                                            return {
                                                empty: sorted.length === 0,
                                                docs: sorted.map((rec) => ({
                                                    id: rec.id,
                                                    data: () => ({
                                                        name: rec.name,
                                                        type: rec.type,
                                                        ...(rec.parentCategoryId !== undefined
                                                            ? { parentCategoryId: rec.parentCategoryId }
                                                            : {})
                                                    })
                                                }))
                                            };
                                        }
                                    };
                                }
                            };
                        }
                    };
                }
            };
        }
    };
}

async function runCategoryDefaultTests() {
    console.log('===============================================================');
    console.log('🧪 UNIT TESTS: Category Defaults & OCR Resolution (AGE-56 / #67)');
    console.log('===============================================================\n');

    const results: TestResult[] = [];

    // Test 1: resolveReceiptSuggestedCategory — Empty userCategories
    try {
        const res1 = resolveReceiptSuggestedCategory('Food & Dining', []);
        const res2 = resolveReceiptSuggestedCategory('Groceries', []);
        const res3 = resolveReceiptSuggestedCategory('Groceries');
        const passed = res1 === '' && res2 === '' && res3 === '';
        results.push({
            name: '1. resolveReceiptSuggestedCategory returns "" when userCategories is empty',
            passed,
            details: `res1="${res1}", res2="${res2}", res3="${res3}"`
        });
    } catch (err) {
        results.push({
            name: '1. resolveReceiptSuggestedCategory returns "" when userCategories is empty',
            passed: false,
            details: String(err)
        });
    }

    // Test 2: resolveReceiptSuggestedCategory — Hallucinated 'Food & Dining' rejected
    try {
        const userCats = ['Food & Drinks', 'Transportation'];
        const res = resolveReceiptSuggestedCategory('Food & Dining', userCats);
        const passed = res === '';
        results.push({
            name: '2. resolveReceiptSuggestedCategory rejects hallucinated "Food & Dining" without fallback',
            passed,
            details: `result="${res}"`
        });
    } catch (err) {
        results.push({
            name: '2. resolveReceiptSuggestedCategory rejects hallucinated "Food & Dining" without fallback',
            passed: false,
            details: String(err)
        });
    }

    // Test 3: resolveReceiptSuggestedCategory — Exact, case-insensitive, & leaf match
    try {
        const r1 = resolveReceiptSuggestedCategory('food & drinks', ['Food & Drinks', 'Transportation']);
        const r2 = resolveReceiptSuggestedCategory('Coffee', ['Food & Drinks > Coffee', 'Transportation']);
        const r3 = resolveReceiptSuggestedCategory('Food & Drinks > Coffee', ['Coffee', 'Transportation']);
        const passed =
            r1 === 'Food & Drinks' &&
            r2 === 'Food & Drinks > Coffee' &&
            r3 === 'Coffee';
        results.push({
            name: '3. resolveReceiptSuggestedCategory matches exact, case-insensitive, and leaf segments',
            passed,
            details: `r1="${r1}", r2="${r2}", r3="${r3}"`
        });
    } catch (err) {
        results.push({
            name: '3. resolveReceiptSuggestedCategory matches exact, case-insensitive, and leaf segments',
            passed: false,
            details: String(err)
        });
    }

    // Test 4: resolveReceiptSuggestedCategory — Null/empty inputs
    try {
        const userCats = ['Food & Drinks'];
        const inputs: unknown[] = ['', '   ', 'null', 'NULL', 'Food & Drinks >', '   >   ', undefined, null];
        const outputs = inputs.map((val) => resolveReceiptSuggestedCategory(val, userCats));
        const passed = outputs.every((out) => out === '');
        results.push({
            name: '4. resolveReceiptSuggestedCategory normalizes empty/null inputs to ""',
            passed,
            details: `outputs=${JSON.stringify(outputs)}`
        });
    } catch (err) {
        results.push({
            name: '4. resolveReceiptSuggestedCategory normalizes empty/null inputs to ""',
            passed: false,
            details: String(err)
        });
    }

    // Test 5: handleGetCategories — Empty Firestore snapshot (L4)
    try {
        setIndexFirestoreDbForTesting(createMockCategoryDb([]));
        const allCats = await handleGetCategories('user_empty', { type: 'all' });
        const expCats = await handleGetCategories('user_empty', { type: 'expense' });
        const incCats = await handleGetCategories('user_empty', { type: 'income' });
        const passed =
            Array.isArray(allCats) && allCats.length === 0 &&
            Array.isArray(expCats) && expCats.length === 0 &&
            Array.isArray(incCats) && incCats.length === 0;
        results.push({
            name: '5. handleGetCategories returns [] on empty Firestore collection (zero synthetic ghost defaults)',
            passed,
            details: `lengths: all=${allCats.length}, expense=${expCats.length}, income=${incCats.length}`
        });
    } catch (err) {
        results.push({
            name: '5. handleGetCategories returns [] on empty Firestore collection (zero synthetic ghost defaults)',
            passed: false,
            details: String(err)
        });
    } finally {
        resetIndexFirestoreDbForTesting();
    }

    // Test 6: handleGetCategories — Populated Firestore snapshot
    try {
        setIndexFirestoreDbForTesting(createMockCategoryDb([
            { id: 'c_fd', name: 'Food & Drinks', type: 'expense' },
            { id: 'c_cof', name: 'Coffee', type: 'expense', parentCategoryId: 'c_fd' },
            { id: 'c_inc', name: 'Consulting', type: 'income' }
        ]));
        const allCats = await handleGetCategories('user_pop', { type: 'all' });
        const expCats = await handleGetCategories('user_pop', { type: 'expense' });
        const incCats = await handleGetCategories('user_pop', { type: 'income' });

        const coffee = expCats.find((c) => c.id === 'c_cof');
        const passed =
            allCats.length === 3 &&
            expCats.length === 2 &&
            incCats.length === 1 &&
            incCats[0].name === 'Consulting' &&
            coffee?.fullPath === 'Food & Drinks > Coffee' &&
            !JSON.stringify(allCats).includes('Food & Dining') &&
            !JSON.stringify(allCats).includes('Salary / Income');

        results.push({
            name: '6. handleGetCategories returns enriched user categories and respects type filter',
            passed,
            details: `all=${allCats.length}, expense=${expCats.length}, income=${incCats.length}, coffeePath=${coffee?.fullPath}`
        });
    } catch (err) {
        results.push({
            name: '6. handleGetCategories returns enriched user categories and respects type filter',
            passed: false,
            details: String(err)
        });
    } finally {
        resetIndexFirestoreDbForTesting();
    }

    // Summary
    let passedCount = 0;
    for (const r of results) {
        const icon = r.passed ? '✅' : '❌';
        console.log(`${icon} ${r.name}`);
        console.log(`   -> ${r.details}\n`);
        if (r.passed) passedCount++;
    }

    console.log(`Summary: ${passedCount}/${results.length} tests passed.`);
    if (passedCount !== results.length) {
        process.exit(1);
    }
}

runCategoryDefaultTests();
