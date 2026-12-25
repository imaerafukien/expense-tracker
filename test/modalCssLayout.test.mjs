/**
 * @purpose Structural CSS invariant and layout regression tests for AddTransactionModal,
 *          ensuring responsive grid tracks, modal width bounds, and specificity parity
 *          prevent layout overflow blowout on mobile/tablet viewports in Edit Mode.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const CSS_PATH = path.resolve('src/components/AddTransactionModal.css');
const cssContent = fs.readFileSync(CSS_PATH, 'utf-8');
const SHEET_CSS_PATH = path.resolve('src/components/SheetLedger.css');
const sheetCssContent = fs.readFileSync(SHEET_CSS_PATH, 'utf-8');
const COMBOBOX_CSS_PATH = path.resolve('src/components/Combobox.css');
const comboboxCssContent = fs.readFileSync(COMBOBOX_CSS_PATH, 'utf-8');

/**
 * Extracts the body of a specific @media block from CSS.
 */
function extractMediaQueryBlock(css, mediaQuery) {
    const mediaIndex = css.indexOf(mediaQuery);
    if (mediaIndex === -1) return null;

    const openBrace = css.indexOf('{', mediaIndex);
    if (openBrace === -1) return null;

    let depth = 1;
    let curr = openBrace + 1;
    while (curr < css.length && depth > 0) {
        if (css[curr] === '{') depth++;
        else if (css[curr] === '}') depth--;
        curr++;
    }

    return css.slice(openBrace + 1, curr - 1);
}

test('1. Desktop Grid Isolation: .is-edit-mode multi-column tracks are scoped to @media (min-width: 1200px)', () => {
    // Assert desktop media query exists
    const desktopBlock = extractMediaQueryBlock(cssContent, '@media (min-width: 1200px)');
    assert.ok(desktopBlock, 'Expected @media (min-width: 1200px) block in AddTransactionModal.css');

    // Assert that multi-column .is-edit-mode definition is scoped inside desktop block
    assert.ok(
        desktopBlock.includes('.batch-table.is-edit-mode .batch-tx-row'),
        '.is-edit-mode row definition must reside inside @media (min-width: 1200px)'
    );

    // Assert no unconstrained top-level .batch-table.is-edit-mode .batch-tx-row rule exists outside media queries
    const outsideOfMedia = cssContent.replace(/@media[^{]+\{([\s\S]+?\n\})/g, '');
    assert.strictEqual(
        outsideOfMedia.includes('.batch-table.is-edit-mode .batch-tx-row'),
        false,
        'Found unconstrained global .is-edit-mode row rule outside @media query'
    );
});

test('2. Tablet Override: @media (max-width: 1199px) enforces specificity parity and 2-column field pairing', () => {
    const tabletBlock = extractMediaQueryBlock(cssContent, '@media (max-width: 1199px)');
    assert.ok(tabletBlock, 'Expected @media (max-width: 1199px) block in AddTransactionModal.css');

    // Must explicitly match .batch-table.is-edit-mode .batch-tx-row to defeat desktop specificity (0, 3, 0)
    assert.ok(
        tabletBlock.includes('.batch-table.is-edit-mode .batch-tx-row'),
        'Tablet media query must explicitly match .batch-table.is-edit-mode .batch-tx-row'
    );

    // Must use minmax(0, 1fr) for grid columns to prevent blowout
    assert.match(
        tabletBlock,
        /grid-template-columns:\s*minmax\(0,\s*1fr\)\s*minmax\(0,\s*1fr\)/,
        'Tablet grid tracks must use minmax(0, 1fr) minmax(0, 1fr)'
    );

    // Must explicitly pair SOA-aligned 4x2 grid in exact DOM order:
    // Row 1: Date (1/2) | Merchant (2/3)
    // Row 2: Transaction Details (1/2) | Type (2/3)
    // Row 3: Category / Contact (1/2) | Account / Wallet (2/3)
    // Row 4: Amount (1/2) | Notes (2/3)
    assert.match(tabletBlock, /\.cell-date\s*\{[^}]*grid-column:\s*1\s*\/\s*2;[^}]*\}/);
    assert.match(tabletBlock, /\.cell-merchant\s*\{[^}]*grid-column:\s*2\s*\/\s*3;[^}]*\}/);
    assert.match(tabletBlock, /\.cell-details\s*\{[^}]*grid-column:\s*1\s*\/\s*2;[^}]*\}/);
    assert.match(tabletBlock, /\.cell-type\s*\{[^}]*grid-column:\s*2\s*\/\s*3;[^}]*\}/);
    assert.match(tabletBlock, /\.cell-category\s*\{[^}]*grid-column:\s*1\s*\/\s*2;[^}]*\}/);
    assert.match(tabletBlock, /\.cell-account\s*\{[^}]*grid-column:\s*2\s*\/\s*3;[^}]*\}/);
    assert.match(tabletBlock, /\.cell-amount\s*\{[^}]*grid-column:\s*1\s*\/\s*2;[^}]*\}/);
    assert.match(tabletBlock, /\.cell-note\s*\{[^}]*grid-column:\s*2\s*\/\s*3;[^}]*\}/);
});

test('3. Mobile Override: @media (max-width: 540px) enforces single-column .is-edit-mode layout including .cell-details', () => {
    const mobileBlock = extractMediaQueryBlock(cssContent, '@media (max-width: 540px)');
    assert.ok(mobileBlock, 'Expected @media (max-width: 540px) block in AddTransactionModal.css');

    // Must explicitly match .batch-table.is-edit-mode .batch-tx-row
    assert.ok(
        mobileBlock.includes('.batch-table.is-edit-mode .batch-tx-row'),
        'Mobile media query must explicitly match .batch-table.is-edit-mode .batch-tx-row'
    );

    // Must set single-column grid
    assert.match(
        mobileBlock,
        /grid-template-columns:\s*minmax\(0,\s*1fr\)/,
        'Mobile grid tracks must use minmax(0, 1fr)'
    );

    // Must stack all 8 cells full width on mobile in DOM order and keep compact padding above MobileBottomNav
    assert.match(
        mobileBlock,
        /\.cell-date,\s*\.cell-merchant,\s*\.cell-details,\s*\.cell-type,\s*\.cell-category,\s*\.cell-account,\s*\.cell-amount,\s*\.cell-note\s*\{\s*grid-column:\s*1\s*\/\s*-1;\s*\}/,
        '@media (max-width: 540px) must stack all 8 cells in exact 1..8 DOM order with grid-column: 1 / -1'
    );
    assert.match(
        mobileBlock,
        /\.modal-overlay\s*\{[^}]*padding:\s*0\.5rem\s+0\.5rem\s+4\.75rem;/,
        '@media (max-width: 540px) .modal-overlay must include bottom clearance padding above MobileBottomNav'
    );
});

test('4. Viewport Overflow Prevention: @media (max-width: 540px) avoids width: 100vw', () => {
    const mobileBlock = extractMediaQueryBlock(cssContent, '@media (max-width: 540px)');
    assert.ok(mobileBlock);

    // 100vw inside padded container causes horizontal scrollbar
    assert.strictEqual(
        mobileBlock.includes('width: 100vw'),
        false,
        '@media (max-width: 540px) must not use width: 100vw on modal content'
    );

    // Must use width: 100% with box-sizing: border-box
    assert.ok(
        mobileBlock.includes('width: 100%'),
        'Mobile modal content must specify width: 100%'
    );
    assert.ok(
        mobileBlock.includes('box-sizing: border-box'),
        'Mobile modal content must specify box-sizing: border-box'
    );
});

test('5. Split Rows: @media (max-width: 860px) uses minmax(0, 1fr) to prevent blowout', () => {
    const splitBlock = extractMediaQueryBlock(cssContent, '@media (max-width: 860px)');
    assert.ok(splitBlock, 'Expected @media (max-width: 860px) block in AddTransactionModal.css');

    assert.match(
        splitBlock,
        /grid-template-columns:\s*minmax\(0,\s*1fr\)/,
        '.split-item-row on narrow viewports must use minmax(0, 1fr)'
    );
});

test('6. Control Clamping: Form controls and locked repayment fields enforce min-width: 0 and box-sizing', () => {
    // Assert .batch-cell > *
    assert.match(
        cssContent,
        /\.batch-cell\s*>\s*\*[\s\S]*?min-width:\s*0/,
        '.batch-cell > * must specify min-width: 0'
    );

    // Assert .split-item-row > *
    assert.match(
        cssContent,
        /\.split-item-row\s*>\s*\*[\s\S]*?min-width:\s*0/,
        '.split-item-row > * must specify min-width: 0'
    );

    // Extract .repayment-locked-field block
    const repaymentFieldMatch = cssContent.match(/\.repayment-locked-field\s*\{([^}]+)\}/);
    assert.ok(repaymentFieldMatch, '.repayment-locked-field rule must exist');
    const repaymentBody = repaymentFieldMatch[1];

    assert.match(repaymentBody, /min-width:\s*0/, '.repayment-locked-field must specify min-width: 0');
    assert.match(repaymentBody, /max-width:\s*100%/, '.repayment-locked-field must specify max-width: 100%');
    assert.match(repaymentBody, /box-sizing:\s*border-box/, '.repayment-locked-field must specify box-sizing: border-box');
    assert.match(repaymentBody, /min-height:\s*38px/, '.repayment-locked-field must specify min-height: 38px');
    assert.match(repaymentBody, /height:\s*auto/, '.repayment-locked-field must specify height: auto');
});

test('7. Action Cell Clamping: @media (max-width: 1199px) clamps .cell-action to width: auto', () => {
    const tabletBlock = extractMediaQueryBlock(cssContent, '@media (max-width: 1199px)');
    assert.ok(tabletBlock, 'Expected @media (max-width: 1199px) block');
    assert.match(
        tabletBlock,
        /\.cell-action\s*\{[^}]*width:\s*auto;?[^}]*\}/,
        '.cell-action in narrow media query must specify width: auto to prevent overflowing row container'
    );
});

test('8. SheetLedger Containment: .sheet-grid-wrapper and .col-actions anchor .sheet-sr-only, .sheet-table uses table-layout: fixed, and .details-empty muted tone exists', () => {
    const wrapperMatch = sheetCssContent.match(/\.sheet-grid-wrapper\s*\{([^}]+)\}/);
    assert.ok(wrapperMatch, '.sheet-grid-wrapper rule must exist');
    assert.match(wrapperMatch[1], /position:\s*relative/, '.sheet-grid-wrapper must specify position: relative so position: absolute .sheet-sr-only never escapes overflow-x: auto');

    const srOnlyMatch = sheetCssContent.match(/\.sheet-sr-only\s*\{([^}]+)\}/);
    assert.ok(srOnlyMatch, '.sheet-sr-only rule must exist');
    assert.match(srOnlyMatch[1], /left:\s*0/, '.sheet-sr-only must anchor left: 0');

    const tableMatch = sheetCssContent.match(/\.sheet-table\s*\{([^}]+)\}/);
    assert.ok(tableMatch, '.sheet-table rule must exist');
    assert.match(tableMatch[1], /table-layout:\s*fixed/, '.sheet-table must specify table-layout: fixed so all 9 SOA columns fit Desktop 1440x900 without horizontal clipping');

    const accountBadgeMatch = sheetCssContent.match(/\.account-badge\s*\{([^}]+)\}/);
    assert.ok(accountBadgeMatch, '.account-badge rule must exist');
    assert.match(accountBadgeMatch[1], /max-width:\s*100%/, '.account-badge must specify max-width: 100% so long transfer labels truncate inside the Accounts column');

    const categoryBadgeMatch = sheetCssContent.match(/\.category-badge\s*\{([^}]+)\}/);
    assert.ok(categoryBadgeMatch, '.category-badge rule must exist');
    assert.match(categoryBadgeMatch[1], /max-width:\s*100%/, '.category-badge must specify max-width: 100% so long labels truncate inside the Category column');

    const detailsEmptyMatch = sheetCssContent.match(/\.details-text\.details-empty\s*\{([^}]+)\}/);
    assert.ok(detailsEmptyMatch, '.details-text.details-empty rule must exist');
    assert.match(detailsEmptyMatch[1], /color:/, '.details-text.details-empty must style muted placeholder dash');

    // AGE-41: Nested category 2-line badge & click-to-expand wrapping containment
    const nestedBadgeMatch = sheetCssContent.match(/\.category-badge\.is-nested\s*\{([^}]+)\}/);
    assert.ok(nestedBadgeMatch, '.category-badge.is-nested rule must exist');
    assert.match(nestedBadgeMatch[1], /max-width:\s*100%/, '.category-badge.is-nested must clamp max-width: 100%');

    const ancestorsMatch = sheetCssContent.match(/\.category-ancestors\s*\{([^}]+)\}/);
    assert.ok(ancestorsMatch, '.category-ancestors rule must exist');
    assert.match(ancestorsMatch[1], /max-width:\s*100%/, '.category-ancestors must clamp max-width: 100%');
    assert.match(ancestorsMatch[1], /text-overflow:\s*ellipsis/, '.category-ancestors must truncate with ellipsis when collapsed');

    const expandedBadgeMatch = sheetCssContent.match(/\.category-badge\.is-nested\.is-expanded\s*\{([^}]+)\}/);
    assert.ok(expandedBadgeMatch, '.category-badge.is-nested.is-expanded rule must exist');
    assert.match(expandedBadgeMatch[1], /max-width:\s*100%/, '.category-badge.is-nested.is-expanded must keep max-width: 100%');
    assert.match(expandedBadgeMatch[1], /white-space:\s*normal/, '.category-badge.is-nested.is-expanded must allow wrapping');

    const expandedAncestorsMatch = sheetCssContent.match(/\.category-badge\.is-nested\.is-expanded\s+\.category-ancestors[\s\S]*?\{([^}]+)\}/);
    assert.ok(expandedAncestorsMatch, '.category-badge.is-nested.is-expanded .category-ancestors rule must exist');
    assert.match(expandedAncestorsMatch[1], /white-space:\s*normal/, 'Expanded .category-ancestors must wrap with white-space: normal');
});

test('9. Desktop Create & Edit Mode Grid Budgets: @media (min-width: 1200px) 9 Create tracks & 8 Edit tracks fit within 1094px inside 1320px modal', () => {
    const modalContentMatch = cssContent.match(/\.modal-content\.batch-modal-content\s*\{([^}]+)\}/);
    assert.ok(modalContentMatch, '.modal-content.batch-modal-content rule must exist');
    assert.match(modalContentMatch[1], /max-width:\s*1320px;/, 'Widened modal max-width must be 1320px');

    const desktopBlock = extractMediaQueryBlock(cssContent, '@media (min-width: 1200px)');
    assert.ok(desktopBlock, 'Expected @media (min-width: 1200px) block in AddTransactionModal.css');

    const createRuleMatch = desktopBlock.match(/\.batch-table-header,\s*\.batch-tx-row\s*\{([^}]+)\}/);
    assert.ok(createRuleMatch, 'Expected .batch-table-header, .batch-tx-row rule inside @media (min-width: 1200px)');

    const createColsMatch = createRuleMatch[1].match(/grid-template-columns:\s*([^;]+);/);
    assert.ok(createColsMatch, 'Expected grid-template-columns declaration on desktop .batch-tx-row');

    const createTracks = createColsMatch[1].trim().match(/minmax\([^)]+\)|[^\s]+/g) || [];
    assert.strictEqual(createTracks.length, 9, `Expected 9 grid columns for Create Mode .batch-tx-row, got ${createTracks.length}`);
    assert.deepStrictEqual(createTracks, [
        '130px',
        'minmax(112px, 1fr)',
        'minmax(130px, 1.2fr)',
        '104px',
        'minmax(124px, 1.15fr)',
        'minmax(124px, 1.15fr)',
        '112px',
        'minmax(120px, 1.05fr)',
        '32px'
    ]);

    const createMinSum = createTracks.reduce((sum, track) => {
        const minMatch = track.match(/(\d+(?:\.\d+)?)px/);
        assert.ok(minMatch, `Expected pixel minimum width in track "${track}"`);
        return sum + parseFloat(minMatch[1]);
    }, 0);

    const createGapsPx = 8 * 10.4; // 8 * 0.65rem at 16px root font-size
    const createTotalMinWidth = createMinSum + createGapsPx;
    assert.ok(
        createTotalMinWidth <= 1094,
        `Desktop Create Mode .batch-tx-row minimum width (${createMinSum}px tracks + ${createGapsPx.toFixed(1)}px gaps = ${createTotalMinWidth.toFixed(1)}px) exceeds 1094px modal inner width at 1200px viewport`
    );

    const editRuleMatch = desktopBlock.match(/\.batch-table\.is-edit-mode\s+\.batch-table-header,\s*\.batch-table\.is-edit-mode\s+\.batch-tx-row\s*\{([^}]+)\}/);
    assert.ok(editRuleMatch, 'Expected .batch-table.is-edit-mode .batch-tx-row rule inside @media (min-width: 1200px)');

    const editColsMatch = editRuleMatch[1].match(/grid-template-columns:\s*([^;]+);/);
    assert.ok(editColsMatch, 'Expected grid-template-columns declaration on desktop Edit Mode .batch-tx-row');

    const editTracks = editColsMatch[1].trim().match(/minmax\([^)]+\)|[^\s]+/g) || [];
    assert.strictEqual(editTracks.length, 8, `Expected 8 grid columns for Edit Mode .batch-tx-row, got ${editTracks.length}`);
    assert.deepStrictEqual(editTracks, [
        '134px',
        'minmax(118px, 1fr)',
        'minmax(136px, 1.2fr)',
        '110px',
        'minmax(130px, 1.15fr)',
        'minmax(130px, 1.15fr)',
        '118px',
        'minmax(126px, 1.05fr)'
    ]);

    const editMinSum = editTracks.reduce((sum, track) => {
        const minMatch = track.match(/(\d+(?:\.\d+)?)px/);
        assert.ok(minMatch, `Expected pixel minimum width in edit track "${track}"`);
        return sum + parseFloat(minMatch[1]);
    }, 0);

    const editGapsPx = 7 * 10.4; // 7 * 0.65rem at 16px root font-size
    const editTotalMinWidth = editMinSum + editGapsPx;
    assert.ok(
        editTotalMinWidth <= 1094,
        `Desktop Edit Mode .batch-tx-row minimum width (${editMinSum}px tracks + ${editGapsPx.toFixed(1)}px gaps = ${editTotalMinWidth.toFixed(1)}px) exceeds 1094px modal inner width at 1200px viewport`
    );

    // AGE-41: Modal combobox controls allow 2-line ancestor eyebrow while clamping dropdowns on mobile
    const modalComboboxMatch = cssContent.match(/\.batch-cell\s+\.combobox-control,\s*\.split-item-row\s+\.combobox-control\s*\{([^}]+)\}/);
    assert.ok(modalComboboxMatch, 'Expected .batch-cell .combobox-control, .split-item-row .combobox-control rule');
    assert.match(modalComboboxMatch[1], /min-height:\s*38px/, 'Modal combobox control must keep min-height: 38px');
    assert.match(modalComboboxMatch[1], /height:\s*auto/, 'Modal combobox control must use height: auto for ancestor eyebrow');

    const selectedAncestorsMatch = comboboxCssContent.match(/\.combobox-selected-ancestors\s*\{([^}]+)\}/);
    assert.ok(selectedAncestorsMatch, '.combobox-selected-ancestors rule must exist in Combobox.css');
    assert.match(selectedAncestorsMatch[1], /text-overflow:\s*ellipsis/, '.combobox-selected-ancestors must truncate with ellipsis');

    const desktopDropdownMatch = comboboxCssContent.match(/\.combobox-dropdown\s*\{([^}]+)\}/);
    assert.ok(desktopDropdownMatch, '.combobox-dropdown rule must exist in Combobox.css');
    assert.match(desktopDropdownMatch[1], /width:\s*max\(100%,\s*240px\)/, '.combobox-dropdown must widen cleanly on desktop');
    assert.match(desktopDropdownMatch[1], /max-width:\s*min\(320px,\s*calc\(100vw - 2rem\)\)/, '.combobox-dropdown must cap desktop max-width');

    const mobileComboboxBlock = extractMediaQueryBlock(comboboxCssContent, '@media (max-width: 540px)');
    assert.ok(mobileComboboxBlock, 'Expected @media (max-width: 540px) block in Combobox.css');
    assert.match(mobileComboboxBlock, /\.combobox-dropdown\s*\{[^}]*width:\s*100%/, 'Mobile .combobox-dropdown must clamp width: 100%');
    assert.match(mobileComboboxBlock, /\.combobox-dropdown\s*\{[^}]*max-width:\s*100%/, 'Mobile .combobox-dropdown must clamp max-width: 100%');
});

test('10. Transfer Fee Strip & Lock Banner CSS Cascade Order, Containment, and SOA Chip Styling (AGE-49 / #54)', () => {
    // .transfer-fee-panel base containment & Combobox z-index layering
    const feePanelMatch = cssContent.match(/\.transfer-fee-panel\s*\{([^}]+)\}/);
    assert.ok(feePanelMatch, '.transfer-fee-panel rule must exist in AddTransactionModal.css');
    assert.match(feePanelMatch[1], /grid-column:\s*1\s*\/\s*-1/, '.transfer-fee-panel must span full grid width (1 / -1)');
    assert.match(feePanelMatch[1], /overflow:\s*visible/, '.transfer-fee-panel must keep overflow: visible for Combobox popovers');
    assert.match(feePanelMatch[1], /box-sizing:\s*border-box/, '.transfer-fee-panel must specify box-sizing: border-box');
    assert.match(
        cssContent,
        /\.transfer-fee-panel:has\(\.combobox-dropdown\)\s*\{[^}]*z-index:\s*30/,
        '.transfer-fee-panel:has(.combobox-dropdown) must elevate z-index: 30'
    );

    // Base .transfer-fee-controls must appear BEFORE the transfer-fee @media (max-width: 860px) override
    const baseControlsRegex = /\.transfer-fee-controls\s*\{([^}]+)\}/;
    const baseControlsMatch = cssContent.match(baseControlsRegex);
    assert.ok(baseControlsMatch, '.transfer-fee-controls base rule must exist');
    assert.match(
        baseControlsMatch[1],
        /grid-template-columns:\s*minmax\(140px,\s*180px\)\s*minmax\(0,\s*1fr\)\s*32px/,
        'Base .transfer-fee-controls must use minmax(140px, 180px) minmax(0, 1fr) 32px'
    );

    const baseControlsIndex = cssContent.indexOf('.transfer-fee-controls');
    const feeMedia860Match = cssContent.match(/@media\s*\(max-width:\s*860px\)\s*\{(?:[^{}]|\{[^{}]*\})*\.transfer-fee-controls[\s\S]*?\n\}/);
    assert.ok(feeMedia860Match, 'Expected @media (max-width: 860px) block overriding .transfer-fee-controls');
    const feeMedia860Index = cssContent.indexOf(feeMedia860Match[0]);
    assert.ok(
        baseControlsIndex < feeMedia860Index,
        'Base .transfer-fee-controls rule MUST precede its @media (max-width: 860px) override'
    );
    assert.match(
        feeMedia860Match[0],
        /\.transfer-fee-controls\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/,
        'Narrow @media (max-width: 860px) .transfer-fee-controls must stack with minmax(0, 1fr)'
    );
    assert.match(
        feeMedia860Match[0],
        /\.transfer-fee-panel-header/,
        '@media (max-width: 860px) must stack .transfer-fee-panel-header'
    );
    assert.match(
        feeMedia860Match[0],
        /\.transfer-fee-lock-banner/,
        '@media (max-width: 860px) must stack .transfer-fee-lock-banner'
    );

    // .transfer-fee-amount-col .amount-input-wrapper flex containment & input clamping before @media (max-width: 860px)
    const feeAmountWrapperMatch = cssContent.match(/\.transfer-fee-amount-col\s+\.amount-input-wrapper\s*\{([^}]+)\}/);
    assert.ok(feeAmountWrapperMatch, '.transfer-fee-amount-col .amount-input-wrapper rule must exist in AddTransactionModal.css');
    assert.match(feeAmountWrapperMatch[1], /display:\s*flex/, '.transfer-fee-amount-col .amount-input-wrapper must use display: flex');
    assert.match(feeAmountWrapperMatch[1], /align-items:\s*center/, '.transfer-fee-amount-col .amount-input-wrapper must align-items: center');
    assert.match(feeAmountWrapperMatch[1], /width:\s*100%/, '.transfer-fee-amount-col .amount-input-wrapper must use width: 100%');
    assert.match(feeAmountWrapperMatch[1], /min-width:\s*0/, '.transfer-fee-amount-col .amount-input-wrapper must use min-width: 0');
    assert.match(feeAmountWrapperMatch[1], /max-width:\s*100%/, '.transfer-fee-amount-col .amount-input-wrapper must use max-width: 100%');
    assert.match(feeAmountWrapperMatch[1], /box-sizing:\s*border-box/, '.transfer-fee-amount-col .amount-input-wrapper must use box-sizing: border-box');

    const feeCurrencyMatch = cssContent.match(/\.transfer-fee-amount-col\s+\.amount-input-wrapper\s+\.currency-symbol\s*\{([^}]+)\}/);
    assert.ok(feeCurrencyMatch, '.transfer-fee-amount-col .amount-input-wrapper .currency-symbol rule must exist');
    assert.match(feeCurrencyMatch[1], /flex-shrink:\s*0/, '.transfer-fee-amount-col .currency-symbol must not shrink');

    const feeInputMatch = cssContent.match(/\.transfer-fee-amount-col\s+\.amount-input-wrapper\s+input\s*\{([^}]+)\}/);
    assert.ok(feeInputMatch, '.transfer-fee-amount-col .amount-input-wrapper input rule must exist');
    assert.match(feeInputMatch[1], /width:\s*100%/, '.transfer-fee-amount-col input must use width: 100%');
    assert.match(feeInputMatch[1], /min-width:\s*0/, '.transfer-fee-amount-col input must use min-width: 0');
    assert.match(feeInputMatch[1], /flex:\s*1\s+1\s+auto/, '.transfer-fee-amount-col input must use flex: 1 1 auto');
    assert.match(feeInputMatch[1], /box-sizing:\s*border-box/, '.transfer-fee-amount-col input must use box-sizing: border-box');

    assert.ok(
        cssContent.indexOf('.transfer-fee-amount-col .amount-input-wrapper') < feeMedia860Index,
        'Base .transfer-fee-amount-col .amount-input-wrapper rule MUST precede @media (max-width: 860px) override'
    );

    // Lock banner & mobile Edit Parent Transfer CTA override
    assert.ok(cssContent.includes('.transfer-fee-lock-banner'), 'Expected .transfer-fee-lock-banner rule');
    assert.ok(cssContent.includes('.btn-edit-parent-transfer'), 'Expected .btn-edit-parent-transfer rule');
    const feeMedia540Match = cssContent.match(/@media\s*\(max-width:\s*540px\)\s*\{(?:[^{}]|\{[^{}]*\})*\.btn-edit-parent-transfer[\s\S]*?\n\}/);
    assert.ok(feeMedia540Match, 'Expected @media (max-width: 540px) block overriding .btn-edit-parent-transfer');
    assert.match(
        feeMedia540Match[0],
        /\.btn-edit-parent-transfer\s*\{[^}]*width:\s*100%/,
        '@media (max-width: 540px) must make .btn-edit-parent-transfer width: 100%'
    );
    assert.ok(
        cssContent.indexOf('.btn-edit-parent-transfer') < cssContent.indexOf(feeMedia540Match[0]),
        'Base .btn-edit-parent-transfer must precede @media (max-width: 540px) override'
    );

    // SheetLedger SOA .itemized-chip.transfer-fee-chip containment
    const transferFeeChipMatch = sheetCssContent.match(/\.itemized-chip\.transfer-fee-chip\s*\{([^}]+)\}/);
    assert.ok(transferFeeChipMatch, '.itemized-chip.transfer-fee-chip rule must exist in SheetLedger.css');
    assert.match(transferFeeChipMatch[1], /max-width:\s*100%/, '.transfer-fee-chip must enforce max-width: 100%');
    assert.match(transferFeeChipMatch[1], /overflow:\s*hidden/, '.transfer-fee-chip must enforce overflow: hidden');
    assert.match(transferFeeChipMatch[1], /text-overflow:\s*ellipsis/, '.transfer-fee-chip must enforce text-overflow: ellipsis');
    assert.match(transferFeeChipMatch[1], /white-space:\s*nowrap/, '.transfer-fee-chip must enforce white-space: nowrap');
});

test('11. Inline Math Popover Containment & Zero Stale Number-Spinner Selectors (AGE-52 / #60)', () => {
    // Zero stale input[type=number] selectors in AddTransactionModal.css
    assert.strictEqual(
        /input\[type=['"]?number['"]?\]/i.test(cssContent),
        false,
        'AddTransactionModal.css must not retain stale input[type=number] rules after MathNumericInput migration'
    );

    const mathCssPath = path.resolve('src/components/MathNumericInput.css');
    assert.ok(fs.existsSync(mathCssPath), 'Expected src/components/MathNumericInput.css to exist');
    const mathCss = fs.readFileSync(mathCssPath, 'utf-8');

    const popoverMatch = mathCss.match(/\.math-numeric-popover\s*\{([^}]+)\}/);
    assert.ok(popoverMatch, '.math-numeric-popover rule must exist in MathNumericInput.css');
    assert.match(popoverMatch[1], /position:\s*fixed/, '.math-numeric-popover must use position: fixed');
    assert.match(popoverMatch[1], /z-index:\s*1200/, '.math-numeric-popover must use z-index: 1200');
    assert.match(popoverMatch[1], /max-width:\s*calc\(100vw - 16px\)/, '.math-numeric-popover must clamp max-width: calc(100vw - 16px)');
    assert.match(popoverMatch[1], /box-sizing:\s*border-box/, '.math-numeric-popover must use box-sizing: border-box');

    const opBarMatch = mathCss.match(/\.math-op-bar\s*\{([^}]+)\}/);
    assert.ok(opBarMatch, '.math-op-bar rule must exist in MathNumericInput.css');
    assert.match(opBarMatch[1], /display:\s*flex/, '.math-op-bar must use display: flex');
    assert.match(opBarMatch[1], /flex-wrap:\s*nowrap/, '.math-op-bar must use flex-wrap: nowrap');

    const opBtnMatch = mathCss.match(/\.math-op-btn\s*\{([^}]+)\}/);
    assert.ok(opBtnMatch, '.math-op-btn rule must exist in MathNumericInput.css');
    assert.match(opBtnMatch[1], /min-width:\s*32px/, '.math-op-btn base rule must enforce min-width: 32px');
    assert.match(opBtnMatch[1], /min-height:\s*30px/, '.math-op-btn base rule must enforce min-height: 30px');
    assert.match(opBtnMatch[1], /box-sizing:\s*border-box/, '.math-op-btn must use box-sizing: border-box');

    const mobileMathBlock = extractMediaQueryBlock(mathCss, '@media (max-width: 540px)');
    assert.ok(mobileMathBlock, 'Expected @media (max-width: 540px) block in MathNumericInput.css');
    assert.ok(
        mathCss.indexOf('.math-op-btn') < mathCss.indexOf('@media (max-width: 540px)'),
        'Base .math-op-btn rule MUST precede @media (max-width: 540px) override'
    );
    assert.match(mobileMathBlock, /\.math-op-btn\s*\{[^}]*min-height:\s*34px/, '@media (max-width: 540px) .math-op-btn must enforce min-height: 34px');
    assert.match(mobileMathBlock, /\.math-op-btn\s*\{[^}]*min-width:\s*36px/, '@media (max-width: 540px) .math-op-btn must enforce min-width: 36px');
});

test('12. Split Card 2-Row Responsive Grid Cascade, Track Budget, Z-Index & SOA Sub-Row Containment (AGE-58 / #68)', () => {
    // (a) .split-panel containment & Combobox z-index layering
    const splitPanelMatch = cssContent.match(/\.split-panel\s*\{([^}]+)\}/);
    assert.ok(splitPanelMatch, '.split-panel rule must exist');
    assert.match(splitPanelMatch[1], /overflow:\s*visible/, '.split-panel must keep overflow: visible for Combobox popovers');
    assert.match(splitPanelMatch[1], /box-sizing:\s*border-box/, '.split-panel must enforce box-sizing: border-box');
    assert.match(splitPanelMatch[1], /width:\s*100%/, '.split-panel must enforce width: 100%');
    assert.match(splitPanelMatch[1], /max-width:\s*100%/, '.split-panel must enforce max-width: 100%');
    assert.match(
        cssContent,
        /\.split-panel:has\(\.combobox-dropdown\)\s*\{[^}]*z-index:\s*30/,
        '.split-panel:has(.combobox-dropdown) must elevate z-index: 30'
    );
    assert.match(
        cssContent,
        /\.split-item-row:has\(\.combobox-dropdown\)\s*\{[^}]*z-index:\s*25/,
        '.split-item-row:has(.combobox-dropdown) must elevate z-index: 25'
    );

    // (b) 2-row card base rules must appear BEFORE @media (max-width: 860px)
    const splitMedia860Index = cssContent.search(/@media\s*\(max-width:\s*860px\)\s*\{[\s\S]*?\.split-item-primary/);
    assert.ok(splitMedia860Index !== -1, 'Expected @media (max-width: 860px) block overriding .split-item-primary');

    const basePrimaryMatch = cssContent.match(/\.split-item-primary\s*\{([^}]+)\}/);
    assert.ok(basePrimaryMatch, 'Base .split-item-primary rule must exist');
    const primaryColsMatch = basePrimaryMatch[1].match(/grid-template-columns:\s*([^;]+);/);
    assert.ok(primaryColsMatch, 'Expected grid-template-columns on .split-item-primary');

    const primaryTracks = primaryColsMatch[1].trim().match(/minmax\([^)]+\)|[^\s]+/g) || [];
    assert.strictEqual(primaryTracks.length, 5, `Expected 5 tracks on Expense .split-item-primary, got ${primaryTracks.length}`);
    // Sum min widths (auto treated as ~138px checkbox label) + 4 * 0.55rem (35.2px) <= 721px inside .split-panel at 861px
    const primaryMinSum = primaryTracks.reduce((sum, track) => {
        if (track === 'auto') return sum + 138;
        const minMatch = track.match(/(\d+(?:\.\d+)?)px/);
        assert.ok(minMatch, `Expected pixel minimum width in track "${track}"`);
        return sum + parseFloat(minMatch[1]);
    }, 0);
    const primaryTotalMinWidth = primaryMinSum + 4 * 8.8;
    assert.ok(
        primaryTotalMinWidth <= 721,
        `Expense .split-item-primary min-track sum (${primaryTotalMinWidth.toFixed(1)}px) must fit <= 721px at 861px viewport`
    );

    const compactPrimaryMatch = cssContent.match(/\.split-item-row\.split-item-compact\s+\.split-item-primary\s*\{([^}]+)\}/);
    assert.ok(compactPrimaryMatch, 'Base .split-item-row.split-item-compact .split-item-primary rule must exist');
    const compactColsMatch = compactPrimaryMatch[1].match(/grid-template-columns:\s*([^;]+);/);
    assert.ok(compactColsMatch, 'Expected grid-template-columns on compact .split-item-primary');
    const compactTracks = compactColsMatch[1].trim().match(/minmax\([^)]+\)|[^\s]+/g) || [];
    assert.strictEqual(compactTracks.length, 3, `Expected 3 tracks on compact .split-item-primary, got ${compactTracks.length}`);

    const metaMatch = cssContent.match(/\.split-item-meta\s*\{([^}]+)\}/);
    assert.ok(metaMatch, 'Base .split-item-meta rule must exist');
    assert.match(metaMatch[1], /grid-template-columns:\s*minmax\(0,\s*1\.15fr\)\s*minmax\(0,\s*1fr\)/, '.split-item-meta must use minmax(0, 1.15fr) minmax(0, 1fr)');

    assert.ok(cssContent.indexOf('.split-item-primary') < splitMedia860Index, 'Base .split-item-primary must precede @media (max-width: 860px)');
    assert.ok(cssContent.indexOf('.split-item-meta') < splitMedia860Index, 'Base .split-item-meta must precede @media (max-width: 860px)');

    // Child clamping on both row containers
    assert.match(
        cssContent,
        /\.split-item-row\s*>\s*\*[\s\S]*?\.split-item-primary\s*>\s*\*[\s\S]*?\.split-item-meta\s*>\s*\*[\s\S]*?min-width:\s*0/,
        '.split-item-row > *, .split-item-primary > *, .split-item-meta > * must clamp min-width: 0'
    );

    // Narrow @media (max-width: 860px) collapses primary & meta to single-column minmax(0, 1fr)
    const media860Slice = cssContent.slice(splitMedia860Index);
    const media860End = media860Slice.indexOf('\n}\n') !== -1 ? media860Slice.indexOf('\n}\n') + 3 : media860Slice.length;
    const media860Block = media860Slice.slice(0, media860End);
    assert.ok(media860Block.includes('.split-item-primary'), '@media (max-width: 860px) must collapse .split-item-primary');
    assert.ok(media860Block.includes('.split-item-meta'), '@media (max-width: 860px) must collapse .split-item-meta');
    assert.match(media860Block, /grid-template-columns:\s*minmax\(0,\s*1fr\)/, '@media (max-width: 860px) must use minmax(0, 1fr)');

    // (c) SheetLedger SOA expandable split sub-rows containment & mobile border
    assert.ok(sheetCssContent.includes('.split-expand-toggle'), 'SheetLedger.css must define .split-expand-toggle');
    assert.ok(sheetCssContent.includes('.sheet-split-subrow'), 'SheetLedger.css must define .sheet-split-subrow');
    assert.match(
        sheetCssContent,
        /\.sheet-split-subrow\.status-expense\s*>\s*td:first-child/,
        'SheetLedger.css must mirror 3px left accent on .sheet-split-subrow > td:first-child'
    );
    const sheetMobileBlock = extractMediaQueryBlock(sheetCssContent, '@media (max-width: 768px)');
    assert.ok(sheetMobileBlock, 'Expected @media (max-width: 768px) block in SheetLedger.css');
    assert.match(
        sheetMobileBlock,
        /\.sheet-split-subrow\.status-expense\s*>\s*td\.col-date/,
        'Mobile SheetLedger.css must mirror 3px left accent onto .sheet-split-subrow > td.col-date when .col-index is hidden'
    );

    // (d) Col 4 .desc-content multi-chip wrapping & redundant Receivable/Debt omission (AGE-58 Stage 5 fix)
    const descContentMatch = sheetCssContent.match(/\.desc-content\s*\{([^}]+)\}/);
    assert.ok(descContentMatch, '.desc-content rule must exist in SheetLedger.css');
    assert.match(descContentMatch[1], /flex-wrap:\s*wrap/, '.desc-content must use flex-wrap: wrap so multi-chip rows never clip internally');
    assert.match(descContentMatch[1], /row-gap:\s*3px/, '.desc-content must specify row-gap: 3px');

    const detailsTextMatch = sheetCssContent.match(/\.details-text\s*\{([^}]+)\}/);
    assert.ok(detailsTextMatch, '.details-text rule must exist in SheetLedger.css');
    assert.match(detailsTextMatch[1], /flex:\s*1\s+1\s+80px/, '.details-text must keep readable flex-basis (1 1 80px) so chips wrap before collapsing details');
    assert.match(detailsTextMatch[1], /min-width:\s*0/, '.details-text must keep min-width: 0');

    const sheetTsxContent = fs.readFileSync(path.resolve('src/components/SheetLedger.tsx'), 'utf-8');
    assert.match(
        sheetTsxContent,
        /row\.badges\.debtBadgeLabel\s*&&\s*row\.badges\.splitReceivableCount\s*===\s*0/,
        'SheetLedger.tsx must omit redundant Receivable/Debt badge when {n} Split A/R (or Split A/P) chip is rendered'
    );
});

test('13. Debt Ledger Filters CSS Cascade, Combobox Overflow, Search Width Bound & JSX Nesting (AGE-59)', () => {
    const debtCss = fs.readFileSync(path.resolve('src/pages/DebtTrackerPage.css'), 'utf-8');
    const debtLedgerTsx = fs.readFileSync(path.resolve('src/components/debts/DebtLedgerSection.tsx'), 'utf-8');

    // (a) Base rules: overflow: visible, min-width: 0, max-width: 100%, z-index: 20, search bounds
    const workspaceMatch = debtCss.match(/\.debt-ledger-workspace\s*\{([^}]+)\}/);
    assert.ok(workspaceMatch, '.debt-ledger-workspace rule must exist in DebtTrackerPage.css');
    assert.match(workspaceMatch[1], /overflow:\s*visible/, '.debt-ledger-workspace must set overflow: visible');
    assert.match(workspaceMatch[1], /min-width:\s*0/, '.debt-ledger-workspace must set min-width: 0');
    assert.match(workspaceMatch[1], /max-width:\s*100%/, '.debt-ledger-workspace must set max-width: 100%');

    const filtersMatch = debtCss.match(/\.debt-ledger-filters\s*\{([^}]+)\}/);
    assert.ok(filtersMatch, '.debt-ledger-filters rule must exist in DebtTrackerPage.css');
    assert.match(filtersMatch[1], /overflow:\s*visible/, '.debt-ledger-filters must set overflow: visible');
    assert.match(filtersMatch[1], /min-width:\s*0/, '.debt-ledger-filters must set min-width: 0');
    assert.match(filtersMatch[1], /max-width:\s*100%/, '.debt-ledger-filters must set max-width: 100%');

    assert.match(
        debtCss,
        /\.debt-ledger-filters:has\(\.combobox-dropdown\)\s*\{[^}]*z-index:\s*20/,
        '.debt-ledger-filters:has(.combobox-dropdown) must elevate z-index: 20'
    );

    const searchWrapMatch = debtCss.match(/\.debt-filter-search-wrap\s*\{([^}]+)\}/);
    assert.ok(searchWrapMatch, '.debt-filter-search-wrap rule must exist in DebtTrackerPage.css');
    assert.match(searchWrapMatch[1], /min-width:\s*180px/, '.debt-filter-search-wrap must enforce min-width: 180px');
    assert.match(searchWrapMatch[1], /max-width:\s*280px/, '.debt-filter-search-wrap must enforce max-width: 280px');

    // (b) Strict cascade order: base < @media (max-width: 768px) < @media (max-width: 540px)
    const baseFiltersIdx = debtCss.indexOf('.debt-ledger-filters');
    const media768Idx = debtCss.indexOf('@media (max-width: 768px)');
    const media540Idx = debtCss.indexOf('@media (max-width: 540px)');
    assert.ok(baseFiltersIdx !== -1, 'Expected base .debt-ledger-filters rule');
    assert.ok(media768Idx !== -1, 'Expected @media (max-width: 768px) block in DebtTrackerPage.css');
    assert.ok(media540Idx !== -1, 'Expected @media (max-width: 540px) block in DebtTrackerPage.css');
    assert.ok(
        baseFiltersIdx < media768Idx && media768Idx < media540Idx,
        'Debt filter CSS cascade must preserve base < @media (max-width: 768px) < @media (max-width: 540px)'
    );

    const media768Block = extractMediaQueryBlock(debtCss, '@media (max-width: 768px)');
    assert.ok(media768Block, 'Expected extractable @media (max-width: 768px) block');
    assert.match(
        media768Block,
        /\.debt-ledger-filters[\s\S]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
        '@media (max-width: 768px) must set .debt-ledger-filters to repeat(2, minmax(0, 1fr))'
    );

    const media540Block = extractMediaQueryBlock(debtCss, '@media (max-width: 540px)');
    assert.ok(media540Block, 'Expected extractable @media (max-width: 540px) block');
    assert.match(
        media540Block,
        /\.debt-filter-contact[\s\S]*\.debt-filter-search-wrap[\s\S]*grid-column:\s*1\s*\/\s*-1/,
        '@media (max-width: 540px) must span .debt-filter-contact and .debt-filter-search-wrap across 1 / -1'
    );

    // (c) JSX nesting contract: .debt-ledger-filters strictly outside & before .debt-table-wrapper
    const filtersTsxIdx = debtLedgerTsx.indexOf('className="debt-ledger-filters"');
    const wrapperTsxIdx = debtLedgerTsx.indexOf('className="debt-table-wrapper"');
    assert.ok(filtersTsxIdx !== -1, 'DebtLedgerSection.tsx must render className="debt-ledger-filters"');
    assert.ok(wrapperTsxIdx !== -1, 'DebtLedgerSection.tsx must render className="debt-table-wrapper"');
    assert.ok(
        filtersTsxIdx < wrapperTsxIdx,
        'className="debt-ledger-filters" must appear strictly outside and before className="debt-table-wrapper"'
    );
});

test('14. Escrow Modal Overlay Scrolling, Combobox Popover Containment & Home Pool Menu Cascade (AGE-63 / #79)', () => {
    const debtCssPath = path.resolve('src/pages/DebtTrackerPage.css');
    const indexCssPath = path.resolve('src/index.css');
    const debtCss = fs.readFileSync(debtCssPath, 'utf-8');
    const indexCss = fs.readFileSync(indexCssPath, 'utf-8');

    // (a) DebtTrackerPage.css base modal overlay scroll + card overflow: visible
    const backdropMatch = debtCss.match(/\.modal-backdrop\s*\{([^}]+)\}/);
    assert.ok(backdropMatch, 'Base .modal-backdrop rule must exist in DebtTrackerPage.css');
    assert.match(backdropMatch[1], /overflow-y:\s*auto/, '.modal-backdrop must set overflow-y: auto');
    assert.match(backdropMatch[1], /overscroll-behavior:\s*contain/, '.modal-backdrop must set overscroll-behavior: contain');

    const cardMatch = debtCss.match(/\.modal-backdrop\s+\.modal-card\s*\{([^}]+)\}/);
    assert.ok(cardMatch, 'Base .modal-backdrop .modal-card rule must exist in DebtTrackerPage.css');
    assert.match(cardMatch[1], /overflow:\s*visible/, '.modal-backdrop .modal-card must set overflow: visible');
    assert.match(cardMatch[1], /max-height:\s*none/, '.modal-backdrop .modal-card must set max-height: none');
    assert.match(cardMatch[1], /margin:\s*auto/, '.modal-backdrop .modal-card must set margin: auto');
    assert.match(cardMatch[1], /box-sizing:\s*border-box/, '.modal-backdrop .modal-card must set box-sizing: border-box');
    assert.strictEqual(/overflow-y:\s*auto/.test(cardMatch[1]), false, '.modal-backdrop .modal-card must not clip with overflow-y: auto');

    const bodyMatch = debtCss.match(/\.modal-backdrop\s+\.modal-body\s*\{([^}]+)\}/);
    assert.ok(bodyMatch, 'Base .modal-backdrop .modal-body rule must exist');
    assert.match(bodyMatch[1], /overflow:\s*visible/, '.modal-backdrop .modal-body must set overflow: visible');

    assert.match(
        debtCss,
        /\.modal-backdrop\s+\.form-group:has\(\.combobox-dropdown\)\s*\{[^}]*z-index:\s*30/,
        '.modal-backdrop .form-group:has(.combobox-dropdown) must elevate z-index: 30'
    );

    const media540Idx = debtCss.indexOf('@media (max-width: 540px)');
    assert.ok(media540Idx !== -1, 'Expected @media (max-width: 540px) in DebtTrackerPage.css');
    assert.ok(debtCss.indexOf('.modal-backdrop {') < media540Idx, 'Base .modal-backdrop must precede @media (max-width: 540px)');

    const media540Block = extractMediaQueryBlock(debtCss, '@media (max-width: 540px)');
    assert.ok(media540Block, 'Expected extractable @media (max-width: 540px) block in DebtTrackerPage.css');
    assert.match(
        media540Block,
        /\.modal-backdrop\s*\{[^}]*calc\(5\.5rem \+ env\(safe-area-inset-bottom, 0px\)\)/,
        '@media (max-width: 540px) .modal-backdrop must reserve bottom padding for MobileBottomNav'
    );
    assert.match(media540Block, /width:\s*100%/, '@media (max-width: 540px) modal card must set width: 100%');
    assert.match(media540Block, /max-width:\s*100%/, '@media (max-width: 540px) modal card must set max-width: 100%');
    assert.match(media540Block, /max-height:\s*none/, '@media (max-width: 540px) modal card must set max-height: none');
    assert.match(media540Block, /overflow:\s*visible/, '@media (max-width: 540px) modal card must set overflow: visible');
    assert.strictEqual(/100vw/.test(media540Block), false, '@media (max-width: 540px) must not use 100vw');

    // (b) src/index.css Home Subscription Pool menu cascade
    const baseWrapIdx = indexCss.indexOf('.home-pool-menu-wrap');
    const baseMenuIdx = indexCss.indexOf('.home-pool-menu {');
    const media768Idx = indexCss.indexOf('@media (max-width: 768px)');
    const media640Idx = indexCss.indexOf('@media (max-width: 640px)');
    assert.ok(baseWrapIdx !== -1 && baseMenuIdx !== -1, 'Base .home-pool-menu-wrap and .home-pool-menu must exist in src/index.css');
    assert.ok(
        baseWrapIdx < media768Idx && baseMenuIdx < media768Idx && media768Idx < media640Idx,
        'Home pool menu CSS cascade must preserve base < @media (max-width: 768px) < @media (max-width: 640px)'
    );

    const media640Block = extractMediaQueryBlock(indexCss, '@media (max-width: 640px)');
    assert.ok(media640Block, 'Expected extractable @media (max-width: 640px) block in src/index.css');
    assert.match(media640Block, /\.home-pool-menu\s*\{[^}]*width:\s*100%/, '@media (max-width: 640px) .home-pool-menu must set width: 100%');
    assert.match(media640Block, /\.home-pool-menu\s*\{[^}]*max-width:\s*100%/, '@media (max-width: 640px) .home-pool-menu must set max-width: 100%');
    assert.match(media640Block, /\.home-pool-menu\s*\{[^}]*box-sizing:\s*border-box/, '@media (max-width: 640px) .home-pool-menu must set box-sizing: border-box');
});

test('15. ReceiptScannerModal.css Containment, Overlay-Scroll & Mobile Bottom Clearance (AGE-64 / #73)', () => {
    const receiptCssPath = path.resolve(process.cwd(), 'src/components/ReceiptScannerModal.css');
    const receiptCss = fs.readFileSync(receiptCssPath, 'utf8');

    assert.doesNotMatch(receiptCss, /100vw/, 'ReceiptScannerModal.css must never use 100vw');

    const backdropMatch = receiptCss.match(/\.receipt-modal-backdrop\s*\{([^}]+)\}/);
    assert.ok(backdropMatch, 'Expected .receipt-modal-backdrop rule');
    assert.match(backdropMatch[1], /overflow-y:\s*auto;/, 'Backdrop must scroll vertically (overflow-y: auto)');

    const containerMatch = receiptCss.match(/\.receipt-modal-container\s*\{([^}]+)\}/);
    assert.ok(containerMatch, 'Expected .receipt-modal-container rule');
    assert.match(containerMatch[1], /overflow:\s*visible;/, 'Container must use overflow: visible so Combobox popovers are unclipped');
    assert.match(containerMatch[1], /margin:\s*auto;/, 'Container must center via margin: auto');

    const baseContainerIdx = receiptCss.indexOf('.receipt-modal-container');
    const media640Idx = receiptCss.indexOf('@media (max-width: 640px)');
    const media540Idx = receiptCss.indexOf('@media (max-width: 540px)');
    assert.ok(baseContainerIdx !== -1 && media640Idx !== -1 && media540Idx !== -1);
    assert.ok(
        baseContainerIdx < media640Idx && media640Idx < media540Idx,
        'ReceiptScannerModal.css cascade must preserve base < @media (max-width: 640px) < @media (max-width: 540px)'
    );

    const media540Block = extractMediaQueryBlock(receiptCss, '@media (max-width: 540px)');
    assert.ok(media540Block, 'Expected @media (max-width: 540px) block');
    const padMatch = media540Block.match(/padding:\s*[^;]*?(\d+(?:\.\d+)?)rem\s*;/);
    assert.ok(padMatch && parseFloat(padMatch[1]) >= 4.5, 'Mobile @media (max-width: 540px) must clear MobileBottomNav with >= 4.5rem bottom padding');
});

test('16. AddTransactionModal.css .debt-borrowed-expense-hint Containment & Cascade (AGE-65 / #82)', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8');
    const baseHintIdx = css.indexOf('.debt-borrowed-expense-hint {');
    const media540Idx = css.indexOf('@media (max-width: 540px)');
    assert.ok(baseHintIdx !== -1, 'Expected base .debt-borrowed-expense-hint rule in AddTransactionModal.css');
    assert.ok(media540Idx !== -1, 'Expected @media (max-width: 540px) in AddTransactionModal.css');
    assert.ok(
        baseHintIdx < media540Idx,
        'Base .debt-borrowed-expense-hint rule must precede @media (max-width: 540px)'
    );

    const baseRuleMatch = css.match(/\.debt-borrowed-expense-hint\s*\{([^}]+)\}/);
    assert.ok(baseRuleMatch, 'Expected extractable .debt-borrowed-expense-hint block');
    assert.match(baseRuleMatch[1], /width:\s*100%;/, 'Base .debt-borrowed-expense-hint must set width: 100%');
    assert.match(baseRuleMatch[1], /max-width:\s*100%;/, 'Base .debt-borrowed-expense-hint must set max-width: 100%');
    assert.match(baseRuleMatch[1], /box-sizing:\s*border-box;/, 'Base .debt-borrowed-expense-hint must set box-sizing: border-box');

    // Verify @media (max-width: 540px) stacks the hint cleanly
    const media540Matches = [...css.matchAll(/@media\s*\(max-width:\s*540px\)/g)];
    const hasMobileStack = media540Matches.some((m) => {
        const block = extractMediaQueryBlock(css.slice(m.index), '@media (max-width: 540px)');
        return Boolean(block && /\.debt-borrowed-expense-hint/.test(block) && /flex-direction:\s*column/.test(block));
    });
    assert.equal(hasMobileStack, true, 'Expected @media (max-width: 540px) stack rule (flex-direction: column) for .debt-borrowed-expense-hint');
});


