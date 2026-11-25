/**
 * @purpose Structural TDD and layout regression tests for the Home-only Mobile PWA
 *          Quick-Add Transaction FAB (AGE-45 / GitHub #43), verifying page isolation,
 *          Create Mode wiring, responsive geometry, overlay suppression, scroll
 *          clearance, interaction states, and SPECS.md documentation alignment.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const DASHBOARD_PATH = path.resolve('src/pages/Dashboard.tsx');
const INDEX_CSS_PATH = path.resolve('src/index.css');
const SPECS_PATH = path.resolve('SPECS.md');

const SUBPAGE_PATHS = [
    'src/App.tsx',
    'src/pages/InsightsPage.tsx',
    'src/pages/DebtTrackerPage.tsx',
    'src/pages/InvestmentsPage.tsx',
    'src/pages/SettingsPage.tsx',
];

const dashboardContent = fs.readFileSync(DASHBOARD_PATH, 'utf-8');
const indexCssContent = fs.readFileSync(INDEX_CSS_PATH, 'utf-8');
const specsContent = fs.readFileSync(SPECS_PATH, 'utf-8');

/**
 * @purpose Extracts the body of a specific @media block from CSS using balanced braces.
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

/**
 * @purpose Strips all @media blocks from CSS using balanced braces so top-level rules can be inspected.
 */
function stripMediaQueryBlocks(css) {
    let result = '';
    let i = 0;

    while (i < css.length) {
        if (css.startsWith('@media', i)) {
            const openBrace = css.indexOf('{', i);
            if (openBrace === -1) {
                result += css.slice(i);
                break;
            }
            let depth = 1;
            let curr = openBrace + 1;
            while (curr < css.length && depth > 0) {
                if (css[curr] === '{') depth++;
                else if (css[curr] === '}') depth--;
                curr++;
            }
            i = curr;
        } else {
            result += css[i];
            i++;
        }
    }

    return result;
}

/**
 * @purpose Extracts the declaration block for a CSS selector inside a CSS chunk using balanced braces.
 */
function extractRuleBody(css, selectorPattern) {
    const match = selectorPattern.exec(css);
    if (!match) return null;

    const openBrace = css.indexOf('{', match.index);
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

test('1. Home-Only Mount & Subpage Isolation: FAB and .dashboard-content--home exist only in Dashboard.tsx', () => {
    assert.ok(
        dashboardContent.includes('<main className="dashboard-content dashboard-content--home">'),
        'Dashboard.tsx <main> must include dashboard-content--home modifier class'
    );

    const fabMatch = dashboardContent.match(/<button[\s\S]*?className="mobile-quick-add-fab"[\s\S]*?>[\s\S]*?<\/button>/);
    assert.ok(fabMatch, 'Dashboard.tsx must render button.mobile-quick-add-fab');

    const fabJsx = fabMatch[0];
    assert.ok(fabJsx.includes('type="button"'), 'FAB button must specify type="button"');
    assert.ok(fabJsx.includes('onClick={handleOpenCreate}'), 'FAB must invoke handleOpenCreate');
    assert.ok(fabJsx.includes('aria-label="Add transaction"'), 'FAB must provide aria-label="Add transaction"');
    assert.ok(fabJsx.includes('data-testid="mobile-quick-add-fab"'), 'FAB must provide data-testid="mobile-quick-add-fab"');
    assert.match(fabJsx, /<Plus[^>]*aria-hidden="true"/, 'FAB <Plus /> icon must set aria-hidden="true"');

    for (const relPath of SUBPAGE_PATHS) {
        const content = fs.readFileSync(path.resolve(relPath), 'utf-8');
        assert.strictEqual(
            content.includes('mobile-quick-add-fab'),
            false,
            `${relPath} must not contain mobile-quick-add-fab`
        );
        assert.strictEqual(
            content.includes('dashboard-content--home'),
            false,
            `${relPath} must not contain dashboard-content--home`
        );
    }
});

test('2. Create-Mode Reuse & Dashboard Overlay Unmount Guard: FAB clears edit/draft state and unmounts during Dashboard modals', () => {
    const createHandlerMatch = dashboardContent.match(/const handleOpenCreate\s*=\s*\(\)\s*=>\s*\{([\s\S]*?)\};/);
    assert.ok(createHandlerMatch, 'Expected handleOpenCreate in Dashboard.tsx');
    const handlerBody = createHandlerMatch[1];

    assert.ok(handlerBody.includes('setEditingTransaction(null)'), 'handleOpenCreate must reset editingTransaction to null');
    assert.ok(handlerBody.includes('setInitialDraft(null)'), 'handleOpenCreate must reset initialDraft to null');
    assert.ok(handlerBody.includes('setIsAddModalOpen(true)'), 'handleOpenCreate must set isAddModalOpen to true');

    assert.match(
        dashboardContent,
        /\{!isAddModalOpen\s*&&\s*!isReceiptModalOpen\s*&&\s*!isPageDragging\s*&&\s*\([\s\S]*?className="mobile-quick-add-fab"/,
        'FAB must be conditionally unmounted when isAddModalOpen, isReceiptModalOpen, or isPageDragging is true'
    );
});

test('3. Desktop Hidden & Mobile Breakpoint Geometry: hidden > 768px, fixed 52x52px circular touch target at z-index 940 on <= 768px', () => {
    const topLevelCss = stripMediaQueryBlocks(indexCssContent);
    const desktopFabBody = extractRuleBody(topLevelCss, /\.mobile-quick-add-fab\s*\{/);
    assert.ok(desktopFabBody, 'Expected top-level .mobile-quick-add-fab rule outside @media blocks');
    assert.match(desktopFabBody, /display:\s*none;/, 'Top-level .mobile-quick-add-fab must hide FAB on desktop (> 768px)');

    const mobile768Block = extractMediaQueryBlock(indexCssContent, '@media (max-width: 768px)');
    assert.ok(mobile768Block, 'Expected @media (max-width: 768px) block in src/index.css');

    const mobileFabBody = extractRuleBody(mobile768Block, /\.mobile-quick-add-fab\s*\{/);
    assert.ok(mobileFabBody, 'Expected .mobile-quick-add-fab rule inside @media (max-width: 768px)');

    assert.match(mobileFabBody, /display:\s*inline-flex;/);
    assert.match(mobileFabBody, /position:\s*fixed;/);
    assert.match(mobileFabBody, /right:\s*max\(1rem,\s*env\(safe-area-inset-right,\s*0px\)\);/);
    assert.match(mobileFabBody, /bottom:\s*calc\(64px\s*\+\s*0\.85rem\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\);/);

    const widthMatch = mobileFabBody.match(/width:\s*(\d+)px;/);
    const heightMatch = mobileFabBody.match(/height:\s*(\d+)px;/);
    assert.ok(widthMatch && Number(widthMatch[1]) === 52, 'Expected width: 52px');
    assert.ok(heightMatch && Number(heightMatch[1]) === 52, 'Expected height: 52px');
    assert.ok(Number(widthMatch[1]) >= 44 && Number(heightMatch[1]) >= 44, 'Touch target must be >= 44px');

    assert.match(mobileFabBody, /border-radius:\s*9999px;/);
    assert.match(mobileFabBody, /z-index:\s*940;/);
    assert.match(mobileFabBody, /touch-action:\s*manipulation;/);
});

test('4. Overlay Auto-Hide Contract: .app-container:has(...) hides FAB via display: none when any modal, drawer, or mobile sidebar is open', () => {
    const mobile768Block = extractMediaQueryBlock(indexCssContent, '@media (max-width: 768px)');
    assert.ok(mobile768Block, 'Expected @media (max-width: 768px) block in src/index.css');

    const hasRuleMatch = mobile768Block.match(/\.app-container:has\(([\s\S]*?)\)\s*\.mobile-quick-add-fab\s*\{([\s\S]*?)\}/);
    assert.ok(hasRuleMatch, 'Expected .app-container:has(...) .mobile-quick-add-fab rule inside @media (max-width: 768px)');

    const hasArgs = hasRuleMatch[1];
    const hasBody = hasRuleMatch[2];

    const requiredOverlaySelectors = [
        '.modal-overlay',
        '.receipt-modal-backdrop',
        '.ai-drawer-backdrop',
        '.sidebar.mobile-open',
        '.sidebar-backdrop',
        '[role="dialog"][aria-modal="true"]',
    ];

    for (const selector of requiredOverlaySelectors) {
        assert.ok(
            hasArgs.includes(selector),
            `Expected :has(...) overlay selector list to include ${selector}`
        );
    }

    assert.match(hasBody, /display:\s*none;/, 'Overlay suppression rule must set display: none;');
});

test('5. Home-Scoped Mobile Scroll Clearance: Home uses 8.75rem + scroll-padding-bottom while other pages keep 5.25rem', () => {
    const mobile768Block = extractMediaQueryBlock(indexCssContent, '@media (max-width: 768px)');
    assert.ok(mobile768Block, 'Expected @media (max-width: 768px) block in src/index.css');

    const baseDashboardBody768 = extractRuleBody(mobile768Block, /(?:^|\n)\s*\.dashboard-content\s*\{/);
    assert.ok(baseDashboardBody768, 'Expected base .dashboard-content in @media (max-width: 768px)');
    assert.match(
        baseDashboardBody768,
        /padding-bottom:\s*calc\(5\.25rem\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\);/,
        'Base .dashboard-content in @media (max-width: 768px) must keep 5.25rem bottom padding'
    );

    const homeDashboardBody768 = extractRuleBody(mobile768Block, /\.dashboard-content\.dashboard-content--home\s*\{/);
    assert.ok(homeDashboardBody768, 'Expected .dashboard-content.dashboard-content--home in @media (max-width: 768px)');
    assert.match(
        homeDashboardBody768,
        /padding-bottom:\s*calc\(8\.75rem\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\);/,
        'Home .dashboard-content--home in @media (max-width: 768px) must set 8.75rem bottom padding'
    );

    const htmlHomeScrollPadBody = extractRuleBody(mobile768Block, /html:has\(\.dashboard-content--home\)\s*\{/);
    assert.ok(htmlHomeScrollPadBody, 'Expected html:has(.dashboard-content--home) in @media (max-width: 768px)');
    assert.match(
        htmlHomeScrollPadBody,
        /scroll-padding-bottom:\s*calc\(8\.75rem\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\);/,
        'html:has(.dashboard-content--home) must set scroll-padding-bottom to 8.75rem'
    );

    const mobile480Block = extractMediaQueryBlock(indexCssContent, '@media (max-width: 480px)');
    assert.ok(mobile480Block, 'Expected @media (max-width: 480px) block in src/index.css');

    const baseDashboardBody480 = extractRuleBody(mobile480Block, /(?:^|\n)\s*\.dashboard-content\s*\{/);
    assert.ok(baseDashboardBody480, 'Expected base .dashboard-content in @media (max-width: 480px)');
    assert.match(
        baseDashboardBody480,
        /padding-bottom:\s*calc\(5\.25rem\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\);/,
        'Base .dashboard-content in @media (max-width: 480px) must keep 5.25rem bottom padding'
    );

    const homeDashboardBody480 = extractRuleBody(mobile480Block, /\.dashboard-content\.dashboard-content--home\s*\{/);
    assert.ok(homeDashboardBody480, 'Expected .dashboard-content.dashboard-content--home in @media (max-width: 480px)');
    assert.match(
        homeDashboardBody480,
        /padding-bottom:\s*calc\(8\.75rem\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\);/,
        'Home .dashboard-content--home in @media (max-width: 480px) must preserve 8.75rem bottom padding'
    );
});

test('6. Interaction Feedback, Focus Ring & Reduced Motion: hover, active, focus-visible, and prefers-reduced-motion rules exist', () => {
    const mobile768Block = extractMediaQueryBlock(indexCssContent, '@media (max-width: 768px)');
    assert.ok(mobile768Block, 'Expected @media (max-width: 768px) block in src/index.css');

    const hoverBody = extractRuleBody(mobile768Block, /\.mobile-quick-add-fab:hover\s*\{/);
    assert.ok(hoverBody, 'Expected .mobile-quick-add-fab:hover inside @media (max-width: 768px)');
    assert.match(hoverBody, /transform:/);

    const activeBody = extractRuleBody(mobile768Block, /\.mobile-quick-add-fab:active\s*\{/);
    assert.ok(activeBody, 'Expected .mobile-quick-add-fab:active inside @media (max-width: 768px)');
    assert.match(activeBody, /scale\(0\.95\)/);

    const focusBody = extractRuleBody(mobile768Block, /\.mobile-quick-add-fab:focus-visible\s*\{/);
    assert.ok(focusBody, 'Expected .mobile-quick-add-fab:focus-visible inside @media (max-width: 768px)');
    assert.match(focusBody, /outline:/);
    assert.match(focusBody, /outline-offset:\s*3px;/);

    const reducedMotionBlock = extractMediaQueryBlock(indexCssContent, '@media (prefers-reduced-motion: reduce)');
    assert.ok(reducedMotionBlock, 'Expected @media (prefers-reduced-motion: reduce) block in src/index.css');

    const reducedFabBody = extractRuleBody(reducedMotionBlock, /\.mobile-quick-add-fab\s*\{/);
    assert.ok(reducedFabBody, 'Expected .mobile-quick-add-fab inside prefers-reduced-motion');
    assert.match(reducedFabBody, /transition:\s*none;/);

    const reducedHoverActiveBody = extractRuleBody(
        reducedMotionBlock,
        /\.mobile-quick-add-fab:hover,\s*\.mobile-quick-add-fab:active\s*\{/
    );
    assert.ok(reducedHoverActiveBody, 'Expected .mobile-quick-add-fab:hover, .mobile-quick-add-fab:active inside prefers-reduced-motion');
    assert.match(reducedHoverActiveBody, /transform:\s*none;/);
});

test('7. Spec Hygiene: SPECS.md documents F14 Mobile PWA & Home-only Quick-Add FAB', () => {
    assert.ok(
        specsContent.includes('### F14: Mobile PWA & Quick Transaction Entry'),
        'SPECS.md must contain ### F14: Mobile PWA & Quick Transaction Entry'
    );
    assert.ok(
        specsContent.includes('#43') && specsContent.includes('AGE-45'),
        'SPECS.md F14 must reference #43 and AGE-45'
    );
    assert.ok(specsContent.includes('MobileBottomNav'), 'SPECS.md F14 must reference MobileBottomNav');
    assert.ok(specsContent.includes('AddTransactionModal'), 'SPECS.md F14 must reference AddTransactionModal');
    assert.ok(specsContent.includes('8.75rem'), 'SPECS.md F14 must document 8.75rem scroll clearance');
});
