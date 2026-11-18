/**
 * @purpose TDD unit and regression tests for pure accounting period utilities,
 *          legacy localStorage cleanup, no-persistence context contract, and
 *          PeriodSelector responsive CSS / accessibility invariants (AGE-34).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    LEGACY_PERIOD_STORAGE_KEY,
    ACCOUNTING_PERIOD_MONTHS,
    getCurrentAccountingPeriod,
    computePeriodBounds,
    isDateInAccountingPeriod,
    buildAvailableFiscalYears,
    clearLegacyPeriodStorage
} from '../src/utils/accountingPeriod.ts';

function createMemoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        getItem(key) {
            return map.has(key) ? map.get(key) : null;
        },
        removeItem(key) {
            map.delete(key);
        }
    };
}

function extractCssRuleBlock(css, selector) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`, 'm'));
    return match ? match[1] : null;
}

test('1. Local calendar period resolution & UTC midnight rollover guard', () => {
    assert.strictEqual(ACCOUNTING_PERIOD_MONTHS.length, 12);
    assert.deepStrictEqual(ACCOUNTING_PERIOD_MONTHS[0], { num: 1, short: 'Jan', full: 'January' });
    assert.deepStrictEqual(ACCOUNTING_PERIOD_MONTHS[11], { num: 12, short: 'Dec', full: 'December' });

    const utcPlus8Midnight = new Date('2026-11-01T00:15:00+08:00');
    assert.deepStrictEqual(getCurrentAccountingPeriod(utcPlus8Midnight), {
        year: utcPlus8Midnight.getFullYear(),
        month: utcPlus8Midnight.getMonth() + 1
    });

    const novLocalStart = new Date(2026, 10, 1, 0, 15, 0);
    assert.deepStrictEqual(getCurrentAccountingPeriod(novLocalStart), { year: 2026, month: 11 });

    const novLocalEnd = new Date(2026, 10, 30, 23, 55, 0);
    assert.deepStrictEqual(getCurrentAccountingPeriod(novLocalEnd), { year: 2026, month: 11 });

    const janLocalStart = new Date(2026, 0, 1, 0, 5, 0);
    assert.deepStrictEqual(getCurrentAccountingPeriod(janLocalStart), { year: 2026, month: 1 });

    const invalidFallback = getCurrentAccountingPeriod(new Date('invalid-date'));
    assert.ok(Number.isInteger(invalidFallback.year));
    assert.ok(invalidFallback.month >= 1 && invalidFallback.month <= 12);

    const defaultNow = getCurrentAccountingPeriod();
    assert.ok(Number.isInteger(defaultNow.year));
    assert.ok(defaultNow.month >= 1 && defaultNow.month <= 12);
});

test('2. computePeriodBounds monthly, leap-year, full-year & clamping boundaries', () => {
    const nov2026 = computePeriodBounds(2026, 11);
    assert.strictEqual(nov2026.startDate.getTime(), new Date(2026, 10, 1, 0, 0, 0, 0).getTime());
    assert.strictEqual(nov2026.endDate.getTime(), new Date(2026, 10, 30, 23, 59, 59, 999).getTime());
    assert.strictEqual(nov2026.periodLabel, 'November 2026');

    const febLeap = computePeriodBounds(2024, 2);
    assert.strictEqual(febLeap.endDate.getDate(), 29);
    assert.strictEqual(febLeap.periodLabel, 'February 2024');

    const febNonLeap = computePeriodBounds(2026, 2);
    assert.strictEqual(febNonLeap.endDate.getDate(), 28);
    assert.strictEqual(febNonLeap.periodLabel, 'February 2026');

    const fullYear = computePeriodBounds(2026, null);
    assert.strictEqual(fullYear.startDate.getTime(), new Date(2026, 0, 1, 0, 0, 0, 0).getTime());
    assert.strictEqual(fullYear.endDate.getTime(), new Date(2026, 11, 31, 23, 59, 59, 999).getTime());
    assert.strictEqual(fullYear.periodLabel, 'Full Year 2026');

    const clampedHigh = computePeriodBounds(2026, 13);
    assert.strictEqual(clampedHigh.startDate.getMonth(), 11);
    assert.strictEqual(clampedHigh.endDate.getMonth(), 11);
    assert.strictEqual(clampedHigh.endDate.getDate(), 31);
    assert.strictEqual(clampedHigh.periodLabel, 'December 2026');

    const clampedLow = computePeriodBounds(2026, 0);
    assert.strictEqual(clampedLow.startDate.getMonth(), 0);
    assert.strictEqual(clampedLow.endDate.getMonth(), 0);
    assert.strictEqual(clampedLow.endDate.getDate(), 31);
    assert.strictEqual(clampedLow.periodLabel, 'January 2026');
});

test('3. isDateInAccountingPeriod inclusive bounds & invalid date safety', () => {
    const { startDate, endDate } = computePeriodBounds(2026, 11);

    assert.strictEqual(isDateInAccountingPeriod(new Date(2026, 10, 15, 12, 0, 0), startDate, endDate), true);
    assert.strictEqual(isDateInAccountingPeriod(new Date(2026, 10, 1, 0, 0, 0, 0), startDate, endDate), true);
    assert.strictEqual(isDateInAccountingPeriod(new Date(2026, 10, 30, 23, 59, 59, 999), startDate, endDate), true);

    assert.strictEqual(isDateInAccountingPeriod(new Date(2026, 9, 31, 23, 59, 59, 999), startDate, endDate), false);
    assert.strictEqual(isDateInAccountingPeriod(new Date(2026, 11, 1, 0, 0, 0, 0), startDate, endDate), false);

    assert.strictEqual(isDateInAccountingPeriod(null, startDate, endDate), false);
    assert.strictEqual(isDateInAccountingPeriod(undefined, startDate, endDate), false);
    assert.strictEqual(isDateInAccountingPeriod('', startDate, endDate), false);
    assert.strictEqual(isDateInAccountingPeriod('not-a-date', startDate, endDate), false);
    assert.strictEqual(isDateInAccountingPeriod(new Date('invalid'), startDate, endDate), false);
    assert.strictEqual(isDateInAccountingPeriod(new Date(2026, 10, 15), new Date('invalid'), endDate), false);

    assert.strictEqual(isDateInAccountingPeriod('2026-11-19T08:00:00', startDate, endDate), true);
});

test('4. buildAvailableFiscalYears dynamic window & empty/historical/future years', () => {
    assert.deepStrictEqual(
        buildAvailableFiscalYears([], new Date(2028, 0, 15)),
        [2026, 2027, 2028, 2029]
    );

    const mixedTransactions = [
        { date: new Date(2021, 5, 10) },
        { date: '2026-11-19T08:00:00' },
        { date: new Date(2031, 2, 1) },
        { date: null },
        { date: undefined },
        { date: 'bad-date' },
        {}
    ];
    assert.deepStrictEqual(
        buildAvailableFiscalYears(mixedTransactions, new Date(2026, 10, 19)),
        [2021, 2024, 2025, 2026, 2027, 2031]
    );
});

test('5. Legacy storage cleanup (clearLegacyPeriodStorage) & no-persistence contract', () => {
    const storage = createMemoryStorage({
        [LEGACY_PERIOD_STORAGE_KEY]: '{"year":2026,"month":8}',
        unrelated: 'keep'
    });

    clearLegacyPeriodStorage(storage);
    assert.strictEqual(storage.getItem(LEGACY_PERIOD_STORAGE_KEY), null);
    assert.strictEqual(storage.getItem('unrelated'), 'keep');

    const throwingStorage = {
        removeItem() {
            throw new Error('SecurityError');
        }
    };
    assert.doesNotThrow(() => clearLegacyPeriodStorage(throwingStorage));
    assert.doesNotThrow(() => clearLegacyPeriodStorage(null));

    const periodContextPath = path.resolve('src/context/PeriodContext.tsx');
    const periodContextSource = fs.readFileSync(periodContextPath, 'utf-8');
    assert.strictEqual(periodContextSource.includes('localStorage.getItem'), false);
    assert.strictEqual(periodContextSource.includes('localStorage.setItem'), false);
    assert.ok(periodContextSource.includes('getCurrentAccountingPeriod'));
    assert.ok(periodContextSource.includes('clearLegacyPeriodStorage'));
    assert.ok(periodContextSource.includes('useFinancialData'));
});

test('6. PeriodSelector class alignment & accessibility contract', () => {
    const tsxPath = path.resolve('src/components/PeriodSelector.tsx');
    const cssPath = path.resolve('src/components/PeriodSelector.css');
    const tsxContent = fs.readFileSync(tsxPath, 'utf-8');
    const cssContent = fs.readFileSync(cssPath, 'utf-8');

    assert.ok(tsxContent.includes('className="period-months-track"'));
    assert.strictEqual(tsxContent.includes('period-tabs-wrapper'), false);
    assert.ok(tsxContent.includes('aria-pressed={selectedMonth === null}'));
    assert.ok(tsxContent.includes('aria-pressed={isActive}'));
    assert.ok(tsxContent.includes("scrollIntoView({ block: 'nearest', inline: 'nearest' })"));

    const containerRule = extractCssRuleBlock(cssContent, '.period-selector-container');
    assert.ok(containerRule, 'Expected .period-selector-container rule in PeriodSelector.css');
    assert.ok(containerRule.includes('box-sizing: border-box'));

    const trackRule = extractCssRuleBlock(cssContent, '.period-months-track');
    assert.ok(trackRule, 'Expected .period-months-track rule in PeriodSelector.css');
    assert.ok(trackRule.includes('flex-wrap: nowrap'));
    assert.ok(trackRule.includes('overflow-x: auto'));
    assert.ok(trackRule.includes('min-width: 0'));

    const btnRule = extractCssRuleBlock(cssContent, '.period-tab-btn');
    assert.ok(btnRule, 'Expected .period-tab-btn rule in PeriodSelector.css');
    assert.ok(btnRule.includes('flex-shrink: 0'));
});
