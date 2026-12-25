/**
 * @purpose TDD architectural contract suite for AGE-62 ([ARCH-SPLIT 3]), verifying strip-types
 *          sub-module importability, 100% barrel export reference identity parity, zero static
 *          or runtime dependency cycles across all 10 utils modules, `.ts` relative specifier
 *          discipline, tiered module docstrings, and thin-barrel line/declaration caps.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UTILS_DIR = path.resolve(__dirname, '../src/utils');

const SUB_MODULES = [
    'transactionSanitizers.ts',
    'transactionDraftHydration.ts',
    'receiptSplitValidation.ts',
    'transactionRowValidation.ts',
    'investmentMath.ts',
    'investmentLifecyclePlans.ts',
    'investmentProjections.ts'
];

const BARRELS = ['validators.ts', 'investmentLedger.ts'];
const ALL_TRACKED_FILES = [...SUB_MODULES, ...BARRELS, 'transferFeeLedger.ts'];

const VALIDATORS_EXPORTS_BY_MODULE = {
    'transactionSanitizers.ts': [
        'sanitizeText',
        'validatePositiveAmount',
        'validateRequiredText',
        'validateDateString',
        'validateOptionalEmail',
        'validateTransactionForm',
        'validateDebtForm',
        'validateContactForm',
        'validateOpeningDebtForm',
        'validateEditDebtForm',
        'isTransactableLeafAccount',
        'findMatchingCategory'
    ],
    'transactionDraftHydration.ts': [
        'buildDefaultTransactionDetails',
        'syncUntouchedTransactionDetails',
        'createEmptyDraftRow',
        'isDraftRowUntouched',
        'sanitizeDuplicateTransactionDraft',
        'hydrateTransactionDraftRows',
        'transitionDraftRowType',
        'switchBorrowedDebtToContactExpense'
    ],
    'receiptSplitValidation.ts': [
        'createInitialSplitsForRow',
        'buildSplitReceivableToggleUpdates',
        'resolveReceiptSaveCategories',
        'resolveCopilotReceiptStaging'
    ],
    'transactionRowValidation.ts': [
        'validateDraftRow'
    ]
};

const VALIDATORS_EXCLUDED_HELPERS = [
    'generateDraftId',
    'roundCurrency',
    'findMatchingAccount'
];

const INVESTMENT_EXPORTS_BY_MODULE = {
    'investmentMath.ts': [
        'DEFAULT_INVESTMENT_FEE_CATEGORY',
        'RESERVED_NON_OPERATING_CATEGORIES',
        'MAX_INVESTMENT_AMOUNT',
        'MAX_INVESTMENT_QUANTITY',
        'roundCurrency2',
        'roundQuantity8',
        'formatQuantity8',
        'computeImpliedUnitPrice',
        'classifyInvestmentLogLinkage',
        'isInvestmentLinkedTransaction',
        'isInvestmentProtectedTransaction',
        'formatInvestmentTransactionDetails',
        'resolveInvestmentFeeCategory',
        'validateInvestmentLogInput'
    ],
    'investmentLifecyclePlans.ts': [
        'planInvestmentLogCreate',
        'planInvestmentLogEdit',
        'planInvestmentLogDelete',
        'planInvestmentHoldingDeleteGuard',
        'assertSafeInvestmentTransactionUpdate'
    ],
    'investmentProjections.ts': [
        'findLatestValueAffectingLogId',
        'projectInvestmentHistory',
        'formatInvestmentLogNetPreview',
        'summarizeInvestmentHistory',
        'buildInvestmentDeleteConfirmation'
    ]
};

const INVESTMENT_EXCLUDED_HELPERS = [
    'toValidDate',
    'toCalendarDateKey',
    'parsePreviewNumericValue'
];

test('Test 1: Direct Sub-Module Strip-Types Importability', async () => {
    for (const fileName of SUB_MODULES) {
        const mod = await import(`../src/utils/${fileName}`);
        assert.ok(mod && typeof mod === 'object', `${fileName} should resolve as an ES module`);
        assert.ok(Object.keys(mod).length > 0, `${fileName} should export at least one runtime symbol`);
    }
});

test('Test 2: validators.ts Barrel Export Identity Parity', async () => {
    const validatorsBarrel = await import('../src/utils/validators.ts');
    const expectedKeys = Object.values(VALIDATORS_EXPORTS_BY_MODULE).flat().sort();
    assert.equal(expectedKeys.length, 25, 'Expected 25 runtime exports on validators.ts');

    const actualKeys = Object.keys(validatorsBarrel).sort();
    assert.deepEqual(actualKeys, expectedKeys);

    for (const [subFile, symbols] of Object.entries(VALIDATORS_EXPORTS_BY_MODULE)) {
        const subMod = await import(`../src/utils/${subFile}`);
        for (const sym of symbols) {
            assert.strictEqual(
                validatorsBarrel[sym],
                subMod[sym],
                `validators.${sym} must strictly equal ${subFile}.${sym}`
            );
        }
    }

    for (const internalSym of VALIDATORS_EXCLUDED_HELPERS) {
        assert.equal(
            Object.prototype.hasOwnProperty.call(validatorsBarrel, internalSym),
            false,
            `Internal helper ${internalSym} must NOT be re-exported on validators.ts barrel`
        );
    }
});

test('Test 3: investmentLedger.ts Barrel Export Identity Parity', async () => {
    const investmentBarrel = await import('../src/utils/investmentLedger.ts');
    const expectedKeys = Object.values(INVESTMENT_EXPORTS_BY_MODULE).flat().sort();
    assert.equal(expectedKeys.length, 24, 'Expected 24 runtime exports on investmentLedger.ts');

    const actualKeys = Object.keys(investmentBarrel).sort();
    assert.deepEqual(actualKeys, expectedKeys);

    for (const [subFile, symbols] of Object.entries(INVESTMENT_EXPORTS_BY_MODULE)) {
        const subMod = await import(`../src/utils/${subFile}`);
        for (const sym of symbols) {
            assert.strictEqual(
                investmentBarrel[sym],
                subMod[sym],
                `investmentLedger.${sym} must strictly equal ${subFile}.${sym}`
            );
        }
    }

    for (const internalSym of INVESTMENT_EXCLUDED_HELPERS) {
        assert.equal(
            Object.prototype.hasOwnProperty.call(investmentBarrel, internalSym),
            false,
            `Internal helper ${internalSym} must NOT be re-exported on investmentLedger.ts barrel`
        );
    }
});

test('Test 4: Static Zero-Cycle DFS & .ts Extension Guard across all 10 modules', () => {
    const importExportFromRegex = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
    const graph = new Map();

    for (const fileName of ALL_TRACKED_FILES) {
        const fullPath = path.join(UTILS_DIR, fileName);
        const source = fs.readFileSync(fullPath, 'utf8');
        const deps = [];

        let match;
        while ((match = importExportFromRegex.exec(source)) !== null) {
            const specifier = match[1];
            if (specifier.startsWith('./')) {
                assert.ok(
                    specifier.endsWith('.ts'),
                    `${fileName} has relative './' specifier "${specifier}" missing .ts extension`
                );
                const targetFile = specifier.slice(2);
                if (SUB_MODULES.includes(fileName)) {
                    assert.ok(
                        targetFile !== 'validators.ts' && targetFile !== 'investmentLedger.ts',
                        `Sub-module ${fileName} must not import barrel ${targetFile}`
                    );
                }
                if (ALL_TRACKED_FILES.includes(targetFile)) {
                    deps.push(targetFile);
                }
            } else {
                // Non-'./' relative imports within src/ (e.g. ../firebase/helpers.ts)
                if (specifier.includes('/firebase/') || specifier.includes('/utils/')) {
                    const resolved = path.basename(specifier);
                    assert.ok(
                        !SUB_MODULES.includes(fileName) || (resolved !== 'validators.ts' && resolved !== 'validators' && resolved !== 'investmentLedger.ts' && resolved !== 'investmentLedger'),
                        `Sub-module ${fileName} must not import barrel via ${specifier}`
                    );
                }
            }
        }

        graph.set(fileName, deps);
    }

    // DFS cycle detection across all tracked files
    const WHITE = 0;
    const GRAY = 1;
    const BLACK = 2;
    const color = new Map(ALL_TRACKED_FILES.map((f) => [f, WHITE]));
    const stack = [];

    function dfs(node) {
        color.set(node, GRAY);
        stack.push(node);
        for (const dep of graph.get(node) || []) {
            const depColor = color.get(dep);
            if (depColor === GRAY) {
                const cycleStart = stack.indexOf(dep);
                const cyclePath = [...stack.slice(cycleStart), dep].join(' -> ');
                assert.fail(`Dependency cycle detected: ${cyclePath}`);
            }
            if (depColor === WHITE) {
                dfs(dep);
            }
        }
        stack.pop();
        color.set(node, BLACK);
    }

    for (const fileName of ALL_TRACKED_FILES) {
        if (color.get(fileName) === WHITE) {
            dfs(fileName);
        }
    }
});

test('Test 5: Tiered Docstring & Thin-Barrel Guard', () => {
    const requiredTags = ['@purpose', '@primitive', '@invariant', '@sideEffects', '@whyNot'];

    for (const fileName of [...SUB_MODULES, ...BARRELS]) {
        const fullPath = path.join(UTILS_DIR, fileName);
        const source = fs.readFileSync(fullPath, 'utf8');
        const headerMatch = source.match(/^\s*\/\*\*([\s\S]*?)\*\//);
        assert.ok(headerMatch, `${fileName} must start with a leading JSDoc header block`);
        const headerBody = headerMatch[1];

        for (const tag of requiredTags) {
            assert.ok(
                headerBody.includes(tag),
                `${fileName} leading JSDoc header must include ${tag}`
            );
        }
    }

    for (const barrelName of BARRELS) {
        const fullPath = path.join(UTILS_DIR, barrelName);
        const source = fs.readFileSync(fullPath, 'utf8');
        const lines = source.split(/\r?\n/);
        assert.ok(
            lines.length <= 120,
            `${barrelName} must be <= 120 lines (found ${lines.length})`
        );

        const bodyWithoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        const localDeclRegex = /^\s*(?:export\s+)?(?:function|const|let|var|interface|type|class|enum)\s+[A-Za-z_$]/m;
        assert.equal(
            localDeclRegex.test(bodyWithoutComments),
            false,
            `${barrelName} must contain zero local declarations (pure re-export facade only)`
        );
    }
});
