/**
 * @purpose TDD unit and responsive CSS invariant test suite for the Balance Sheet
 *          projection engine (`src/utils/balanceSheet.ts`) and `InsightsPage.css`
 *          Two-Tier hierarchy, 4-mode sorting, cross-type grouping, and GAAP equality (#17).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    BALANCE_SHEET_SORT_OPTIONS,
    LIQUID_ASSET_CATEGORY_CONFIG,
    formatChildAccountName,
    compareBalanceSheetItems,
    getTransactableLeafAccounts,
    buildAccountSectionRows,
    buildLiquidAssetCategoryBuckets,
    buildInvestmentCategoryGroups,
    buildBalanceSheetProjection
} from '../src/utils/balanceSheet.ts';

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

function extractCssRuleBlock(css, selector) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`, 'm'));
    return match ? match[1] : null;
}

test('1. Two-Tier Liquid Assets Grouping & Broken Sort Fix (issue17.png Dataset)', () => {
    const accounts = [
        // Parents
        { id: 'p-bpi', userId: 'u1', name: 'BPI', type: 'bank', balance: 0 },
        { id: 'p-cimb', userId: 'u1', name: 'CIMB', type: 'bank', balance: 0 },
        { id: 'p-gotyme', userId: 'u1', name: 'GoTyme', type: 'bank', balance: 0 },
        { id: 'p-tonik', userId: 'u1', name: 'Tonik', type: 'bank', balance: 0 },
        { id: 'p-maya', userId: 'u1', name: 'Maya', type: 'wallet', balance: 0 },

        // BPI bank children
        { id: 'c-bpi-payroll', userId: 'u1', name: 'BPI: Payroll', type: 'bank', parentAccountId: 'p-bpi', balance: 40000 },
        { id: 'c-bpi-personal', userId: 'u1', name: 'BPI: Personal', type: 'bank', parentAccountId: 'p-bpi', balance: 12400 },

        // CIMB bank children (includes ₱0.00 Fast Account)
        { id: 'c-cimb-fast', userId: 'u1', name: 'Fast Account', type: 'bank', parentAccountId: 'p-cimb', balance: 0 },
        { id: 'c-cimb-gsave', userId: 'u1', name: 'GSave', type: 'bank', parentAccountId: 'p-cimb', balance: 8500 },
        { id: 'c-cimb-upsave', userId: 'u1', name: 'UpSave', type: 'bank', parentAccountId: 'p-cimb', balance: 15000 },

        // GoTyme bank children
        { id: 'c-gotyme-gosave', userId: 'u1', name: 'Go Save', type: 'bank', parentAccountId: 'p-gotyme', balance: 10000 },
        { id: 'c-gotyme-main', userId: 'u1', name: 'GoTyme', type: 'bank', parentAccountId: 'p-gotyme', balance: 2200 },

        // Tonik bank children ('Main' previously mis-sorted Tonik between LBP and Maribank)
        { id: 'c-tonik-main', userId: 'u1', name: 'Main', type: 'bank', parentAccountId: 'p-tonik', balance: 500 },
        { id: 'c-tonik-stashes', userId: 'u1', name: 'Stashes', type: 'bank', parentAccountId: 'p-tonik', balance: 4500 },
        { id: 'c-tonik-td', userId: 'u1', name: 'TD', type: 'bank', parentAccountId: 'p-tonik', balance: 20000 },

        // Standalone banks (including ₱0.00 accounts)
        { id: 's-lbp', userId: 'u1', name: 'LBP', type: 'bank', balance: 18000 },
        { id: 's-maribank', userId: 'u1', name: 'Maribank', type: 'bank', balance: 0 },
        { id: 's-netbank', userId: 'u1', name: 'Netbank', type: 'bank', balance: 0 },

        // Mixed-type Maya children
        { id: 'c-maya-savings', userId: 'u1', name: 'Maya Savings', type: 'bank', parentAccountId: 'p-maya', balance: 12000 },
        { id: 'c-maya-wallet', userId: 'u1', name: 'Maya Wallet', type: 'wallet', parentAccountId: 'p-maya', balance: 2545.29 },

        // Standalone wallets (including ₱0.00 accounts)
        { id: 's-coins', userId: 'u1', name: 'Coins.ph', type: 'wallet', balance: 0 },
        { id: 's-gcash', userId: 'u1', name: 'Gcash', type: 'wallet', balance: 3400 },
        { id: 's-lazada', userId: 'u1', name: 'Lazada Wallet', type: 'wallet', balance: 0 },
        { id: 's-shopee', userId: 'u1', name: 'ShopeePay', type: 'wallet', balance: 950 },

        // Standalone cash
        { id: 's-cash', userId: 'u1', name: 'Cash on Hand', type: 'cash', balance: 1850 }
    ];

    assert.deepStrictEqual(
        LIQUID_ASSET_CATEGORY_CONFIG.map(c => c.category),
        ['bank', 'wallet', 'cash']
    );

    const directBuckets = buildLiquidAssetCategoryBuckets(accounts, 'name_asc');
    assert.strictEqual(directBuckets.totalCashAndBank, 151845.29);
    assert.strictEqual(directBuckets.buckets.length, 3);

    const projection = buildBalanceSheetProjection({
        accounts,
        contacts: [],
        investments: [],
        sortBy: 'name_asc'
    });

    assert.deepStrictEqual(
        projection.liquidAssetBuckets.map(b => ({ category: b.category, label: b.label, subtotalLabel: b.subtotalLabel })),
        [
            { category: 'bank', label: 'Banks', subtotalLabel: 'Subtotal Banks' },
            { category: 'wallet', label: 'E-Wallets', subtotalLabel: 'Subtotal E-Wallets' },
            { category: 'cash', label: 'Cash on Hand', subtotalLabel: 'Subtotal Cash on Hand' }
        ]
    );

    const [banksBucket, walletsBucket, cashBucket] = projection.liquidAssetBuckets;

    // Coins.ph must be in E-Wallets, never above CIMB in Banks
    assert.strictEqual(banksBucket.rows.some(r => r.name === 'Coins.ph'), false);
    assert.strictEqual(walletsBucket.rows.some(r => r.name === 'Coins.ph'), true);

    // Tonik must be sorted by parent name ('Tonik') after 'Netbank', never by 'Main' between LBP & Maribank
    assert.deepStrictEqual(
        banksBucket.items.map(i => i.name),
        ['BPI', 'CIMB', 'GoTyme', 'LBP', 'Maribank', 'Maya', 'Netbank', 'Tonik']
    );

    // Verify rolled-up group balances per bucket
    const banksGroupTotals = Object.fromEntries(
        banksBucket.items.filter(i => i.isGroup).map(i => [i.name, i.balance])
    );
    assert.deepStrictEqual(banksGroupTotals, {
        BPI: 52400,
        CIMB: 23500,
        GoTyme: 12200,
        Maya: 12000,
        Tonik: 25000
    });

    assert.deepStrictEqual(
        walletsBucket.items.map(i => i.name),
        ['Coins.ph', 'Gcash', 'Lazada Wallet', 'Maya', 'ShopeePay']
    );
    const mayaWalletGroup = walletsBucket.items.find(i => i.name === 'Maya');
    assert.ok(mayaWalletGroup);
    assert.strictEqual(mayaWalletGroup.isGroup, true);
    assert.strictEqual(mayaWalletGroup.balance, 2545.29);

    assert.strictEqual(banksBucket.subtotal, 143100);
    assert.strictEqual(walletsBucket.subtotal, 6895.29);
    assert.strictEqual(cashBucket.subtotal, 1850);
    assert.strictEqual(
        Math.round((banksBucket.subtotal + walletsBucket.subtotal + cashBucket.subtotal) * 100) / 100,
        projection.totalCashAndBank
    );
    assert.strictEqual(projection.totalCashAndBank, 151845.29);

    // ₱0.00 leaf accounts remain visible
    const allRenderedNames = projection.liquidAssetBuckets.flatMap(b => b.rows.map(r => r.name));
    for (const zeroName of ['Fast Account', 'Maribank', 'Netbank', 'Coins.ph', 'Lazada Wallet']) {
        assert.ok(allRenderedNames.includes(zeroName), `Expected zero-balance account "${zeroName}" to remain visible`);
    }
});

test('2. Cross-Type Parent Groups (Maya Bank+Wallet, BPI Bank+Credit, Unionbank Credit-Only) & Empty Parent Shell Guard', () => {
    const accounts = [
        // Maya wallet parent with Bank + Wallet children
        { id: 'maya', userId: 'u1', name: 'Maya', type: 'wallet', balance: 99999 },
        { id: 'maya-sav', userId: 'u1', name: 'Maya Savings', type: 'bank', parentAccountId: 'maya', balance: 12000 },
        { id: 'maya-wal', userId: 'u1', name: 'Maya Wallet', type: 'wallet', parentAccountId: 'maya', balance: 2545.29 },

        // BPI bank parent with Bank + Credit children
        { id: 'bpi', userId: 'u1', name: 'BPI', type: 'bank', balance: 0 },
        { id: 'bpi-sav', userId: 'u1', name: 'BPI Personal Savings', type: 'bank', parentAccountId: 'bpi', balance: 52400 },
        { id: 'bpi-cc', userId: 'u1', name: 'BPI Visa Signature', type: 'credit', parentAccountId: 'bpi', balance: 14350, creditLimit: 100000 },

        // Unionbank bank parent with ONLY credit card child
        { id: 'ub', userId: 'u1', name: 'Unionbank', type: 'bank', balance: 0 },
        { id: 'ub-cc', userId: 'u1', name: 'Unionbank CC', type: 'credit', parentAccountId: 'ub', balance: 5000, creditLimit: 50000 },

        // Empty parent shells that must never leak as standalone leaf rows
        { id: 'empty-shell-flag', userId: 'u1', name: 'Empty Flag Shell', type: 'bank', balance: 500, isGroupHeader: true },
        { id: 'empty-shell-children', userId: 'u1', name: 'Empty Children Shell', type: 'wallet', balance: 300, children: [{}] }
    ];

    const leaves = getTransactableLeafAccounts(accounts);
    assert.deepStrictEqual(
        leaves.map(l => l.id).sort(),
        ['bpi-cc', 'bpi-sav', 'maya-sav', 'maya-wal', 'ub-cc']
    );

    const projection = buildBalanceSheetProjection({
        accounts,
        contacts: [],
        investments: [],
        sortBy: 'name_asc'
    });

    const banksBucket = projection.liquidAssetBuckets.find(b => b.category === 'bank');
    const walletsBucket = projection.liquidAssetBuckets.find(b => b.category === 'wallet');
    assert.ok(banksBucket);
    assert.ok(walletsBucket);

    // Maya appears as group in Banks (12000) and E-Wallets (2545.29) without double-counting parent balance
    const mayaInBanks = banksBucket.items.find(i => i.name === 'Maya');
    const mayaInWallets = walletsBucket.items.find(i => i.name === 'Maya');
    assert.strictEqual(mayaInBanks?.isGroup, true);
    assert.strictEqual(mayaInBanks?.balance, 12000);
    assert.strictEqual(mayaInWallets?.isGroup, true);
    assert.strictEqual(mayaInWallets?.balance, 2545.29);

    // BPI appears under Banks (52400) and Credit Card Liabilities (14350)
    const bpiInBanks = banksBucket.items.find(i => i.name === 'BPI');
    assert.strictEqual(bpiInBanks?.isGroup, true);
    assert.strictEqual(bpiInBanks?.balance, 52400);

    // Unionbank does NOT leak into Banks as a standalone row
    assert.strictEqual(banksBucket.items.some(i => i.name === 'Unionbank'), false);

    // Empty parent shells never appear in any bucket
    const allLiquidNames = projection.liquidAssetBuckets.flatMap(b => b.rows.map(r => r.name));
    assert.strictEqual(allLiquidNames.includes('Empty Flag Shell'), false);
    assert.strictEqual(allLiquidNames.includes('Empty Children Shell'), false);

    // Credit Card Liabilities groups BPI and Unionbank with availableCredit metadata on leaf rows
    assert.deepStrictEqual(
        projection.creditCardItems.map(i => ({ name: i.name, isGroup: i.isGroup, balance: i.balance })),
        [
            { name: 'BPI', isGroup: true, balance: 14350 },
            { name: 'Unionbank', isGroup: true, balance: 5000 }
        ]
    );
    const bpiCardLeaf = projection.creditCardRows.find(r => r.accountId === 'bpi-cc');
    assert.ok(bpiCardLeaf);
    assert.strictEqual(bpiCardLeaf.depth, 1);
    assert.strictEqual(bpiCardLeaf.creditLimit, 100000);
    assert.strictEqual(bpiCardLeaf.availableCredit, 85650);

    assert.strictEqual(projection.totalCashAndBank, 66945.29);
    assert.strictEqual(projection.totalCreditCards, 19350);
});

test('3. 4-Mode Interactive Sorting (name_asc, name_desc, amount_desc, amount_asc)', () => {
    assert.deepStrictEqual(
        BALANCE_SHEET_SORT_OPTIONS.map(o => o.value),
        ['name_asc', 'name_desc', 'amount_desc', 'amount_asc']
    );

    const accounts = [
        { id: 'p-alpha', userId: 'u1', name: 'Alpha Bank', type: 'bank', balance: 0 },
        { id: 'c-a1', userId: 'u1', name: 'Reserve', type: 'bank', parentAccountId: 'p-alpha', balance: 1000 },
        { id: 'c-a2', userId: 'u1', name: 'Checking', type: 'bank', parentAccountId: 'p-alpha', balance: 5000 },

        { id: 'p-zulu', userId: 'u1', name: 'Zulu Bank', type: 'bank', balance: 0 },
        { id: 'c-z1', userId: 'u1', name: 'Payroll', type: 'bank', parentAccountId: 'p-zulu', balance: 2000 },
        { id: 'c-z2', userId: 'u1', name: 'Dollar', type: 'bank', parentAccountId: 'p-zulu', balance: 500 },

        { id: 's-mid', userId: 'u1', name: 'Middle Bank', type: 'bank', balance: 4000 },

        { id: 'cc-1', userId: 'u1', name: 'Zeta Card', type: 'credit', balance: 300 },
        { id: 'cc-2', userId: 'u1', name: 'Beta Card', type: 'credit', balance: 1200 }
    ];

    const nameAsc = buildBalanceSheetProjection({ accounts, contacts: [], investments: [], sortBy: 'name_asc' });
    const nameDesc = buildBalanceSheetProjection({ accounts, contacts: [], investments: [], sortBy: 'name_desc' });
    const amtDesc = buildBalanceSheetProjection({ accounts, contacts: [], investments: [], sortBy: 'amount_desc' });
    const amtAsc = buildBalanceSheetProjection({ accounts, contacts: [], investments: [], sortBy: 'amount_asc' });

    // name_asc: Alpha Bank (6000) -> Middle Bank (4000) -> Zulu Bank (2500)
    assert.deepStrictEqual(
        nameAsc.liquidAssetBuckets[0].items.map(i => i.name),
        ['Alpha Bank', 'Middle Bank', 'Zulu Bank']
    );
    assert.deepStrictEqual(
        nameAsc.liquidAssetBuckets[0].items[0].children.map(c => c.name),
        ['Checking', 'Reserve']
    );

    // name_desc: Zulu Bank -> Middle Bank -> Alpha Bank; children Z->A
    assert.deepStrictEqual(
        nameDesc.liquidAssetBuckets[0].items.map(i => i.name),
        ['Zulu Bank', 'Middle Bank', 'Alpha Bank']
    );
    assert.deepStrictEqual(
        nameDesc.liquidAssetBuckets[0].items[2].children.map(c => c.name),
        ['Reserve', 'Checking']
    );

    // amount_desc: Alpha Bank (6000) -> Middle Bank (4000) -> Zulu Bank (2500); children High->Low
    assert.deepStrictEqual(
        amtDesc.liquidAssetBuckets[0].items.map(i => i.name),
        ['Alpha Bank', 'Middle Bank', 'Zulu Bank']
    );
    assert.deepStrictEqual(
        amtDesc.liquidAssetBuckets[0].items[0].children.map(c => c.name),
        ['Checking', 'Reserve']
    );
    assert.deepStrictEqual(
        amtDesc.liquidAssetBuckets[0].items[2].children.map(c => c.name),
        ['Payroll', 'Dollar']
    );

    // amount_asc: Zulu Bank (2500) -> Middle Bank (4000) -> Alpha Bank (6000); children Low->High
    assert.deepStrictEqual(
        amtAsc.liquidAssetBuckets[0].items.map(i => i.name),
        ['Zulu Bank', 'Middle Bank', 'Alpha Bank']
    );
    assert.deepStrictEqual(
        amtAsc.liquidAssetBuckets[0].items[2].children.map(c => c.name),
        ['Reserve', 'Checking']
    );
    assert.deepStrictEqual(
        amtAsc.liquidAssetBuckets[0].items[0].children.map(c => c.name),
        ['Dollar', 'Payroll']
    );

    // Sorting must never mutate financial totals
    for (const proj of [nameAsc, nameDesc, amtDesc, amtAsc]) {
        assert.strictEqual(proj.totalCashAndBank, 12500);
        assert.strictEqual(proj.totalCreditCards, 1500);
        assert.strictEqual(proj.totalInvestments, 0);
        assert.strictEqual(proj.totalReceivables, 0);
        assert.strictEqual(proj.totalPayables, 0);
        assert.strictEqual(proj.totalAssets, 12500);
        assert.strictEqual(proj.totalLiabilities, 1500);
        assert.strictEqual(proj.netWorth, 11000);
    }

    // Direct helper check for compareBalanceSheetItems & buildAccountSectionRows
    const bankOnly = buildAccountSectionRows(
        accounts.filter(a => a.type === 'bank' && a.id !== 'p-alpha' && a.id !== 'p-zulu'),
        accounts,
        'bank',
        'amount_asc'
    );
    assert.strictEqual(bankOnly.subtotal, 12500);
    assert.ok(compareBalanceSheetItems({ name: 'A', balance: 10 }, { name: 'B', balance: 20 }, 'amount_asc') < 0);
});

test('4. Investment Category Grouping & Flat Receivables/Payables/Escrow Sorting', () => {
    const investments = [
        { id: 'i1', userId: 'u1', name: 'TEL', categoryId: 'c1', categoryName: 'Stocks & Equities', institution: 'COL', totalInvested: 15000, currentValue: 18000 },
        { id: 'i2', userId: 'u1', name: 'AC', categoryId: 'c1', categoryName: 'Stocks & Equities', institution: 'COL', totalInvested: 10000, currentValue: 12000 },
        { id: 'i3', userId: 'u1', name: 'MP2 2025', categoryId: 'c2', categoryName: 'Pag-IBIG MP2', institution: 'Pag-IBIG', totalInvested: 50000, currentValue: 53500 },
        { id: 'i4', userId: 'u1', name: 'Bitcoin', categoryId: 'c3', categoryName: 'Crypto', institution: 'Coins.ph', totalInvested: 5000, currentValue: 7500 }
    ];

    const contacts = [
        { id: 'r1', userId: 'u1', name: 'Zoe', currentBalance: 250 },
        { id: 'r2', userId: 'u1', name: 'Alice', currentBalance: 900 },
        { id: 'p1', userId: 'u1', name: 'Bob', currentBalance: -400 },
        { id: 'p2', userId: 'u1', name: 'Charlie', currentBalance: -1200 }
    ];

    const subscriptionPools = [
        { id: 'pool1', userId: 'u1', name: 'YouTube Family', monthlyCost: 384, hostMonthlyShare: 64, members: [], totalEscrowBalance: 320 },
        { id: 'pool2', userId: 'u1', name: 'Apple One', monthlyCost: 500, hostMonthlyShare: 100, members: [], totalEscrowBalance: 800 }
    ];

    const directInv = buildInvestmentCategoryGroups(investments, 'name_asc');
    assert.strictEqual(directInv.totalInvestments, 91000);
    assert.deepStrictEqual(directInv.groups.map(g => g.categoryName), ['Crypto', 'Pag-IBIG MP2', 'Stocks & Equities']);

    const projAmtDesc = buildBalanceSheetProjection({
        accounts: [],
        contacts,
        investments,
        subscriptionPools,
        sortBy: 'amount_desc'
    });

    assert.deepStrictEqual(
        projAmtDesc.investmentGroups.map(g => ({ name: g.categoryName, totalValue: g.totalValue, totalInvested: g.totalInvested })),
        [
            { name: 'Pag-IBIG MP2', totalValue: 53500, totalInvested: 50000 },
            { name: 'Stocks & Equities', totalValue: 30000, totalInvested: 25000 },
            { name: 'Crypto', totalValue: 7500, totalInvested: 5000 }
        ]
    );
    assert.deepStrictEqual(projAmtDesc.investmentGroups[1].holdings.map(h => h.name), ['TEL', 'AC']);
    assert.strictEqual(
        projAmtDesc.investmentGroups.reduce((s, g) => s + g.totalValue, 0),
        projAmtDesc.totalInvestments
    );

    // Receivables, Payables, and Unearned Revenue remain flat lists sorted by sortBy
    assert.deepStrictEqual(projAmtDesc.receivables.map(r => r.contactName), ['Alice', 'Zoe']);
    assert.deepStrictEqual(projAmtDesc.payables.map(p => p.contactName), ['Charlie', 'Bob']);
    assert.deepStrictEqual(projAmtDesc.unearnedRevenue.map(u => u.poolName), ['Apple One', 'YouTube Family']);

    const projNameAsc = buildBalanceSheetProjection({
        accounts: [],
        contacts,
        investments,
        subscriptionPools,
        sortBy: 'name_asc'
    });
    assert.deepStrictEqual(projNameAsc.receivables.map(r => r.contactName), ['Alice', 'Zoe']);
    assert.deepStrictEqual(projNameAsc.payables.map(p => p.contactName), ['Bob', 'Charlie']);
    assert.deepStrictEqual(projNameAsc.unearnedRevenue.map(u => u.poolName), ['Apple One', 'YouTube Family']);
});

test('5. Child Account Display Name Prefix Normalization (formatChildAccountName)', () => {
    assert.strictEqual(formatChildAccountName('BPI - Personal', 'BPI'), 'Personal');
    assert.strictEqual(formatChildAccountName('Fast Account', 'CIMB'), 'Fast Account');
    assert.strictEqual(formatChildAccountName('BPI: Payroll', 'BPI'), 'BPI: Payroll');
    assert.strictEqual(formatChildAccountName('Maya Savings', 'Maya'), 'Maya Savings');
    assert.strictEqual(formatChildAccountName('bpi - Savings', 'BPI'), 'Savings');
    assert.strictEqual(formatChildAccountName('   ', 'BPI'), 'Account');
    assert.strictEqual(formatChildAccountName('BPI - ', 'BPI'), 'BPI -');
});

test('6. Double-Entry Balance Sheet Equality (Assets === Liabilities + Equity) & Responsive CSS Invariants', () => {
    // Positive net worth
    const pos = buildBalanceSheetProjection({
        accounts: [{ id: 'a1', userId: 'u1', name: 'BPI', type: 'bank', balance: 50000 }],
        contacts: [{ id: 'c1', userId: 'u1', name: 'Friend', currentBalance: 5000 }],
        investments: [],
        subscriptionPools: []
    });
    assert.strictEqual(pos.isBalanced, true);
    assert.strictEqual(pos.totalAssets, pos.totalLiabilities + pos.netWorth);

    // Zero net worth
    const zero = buildBalanceSheetProjection({
        accounts: [
            { id: 'a1', userId: 'u1', name: 'Cash', type: 'cash', balance: 1000 },
            { id: 'c1', userId: 'u1', name: 'Card', type: 'credit', balance: 1000 }
        ],
        contacts: [],
        investments: []
    });
    assert.strictEqual(zero.netWorth, 0);
    assert.strictEqual(zero.isBalanced, true);
    assert.strictEqual(zero.totalAssets, zero.totalLiabilities + zero.netWorth);

    // Negative net worth
    const neg = buildBalanceSheetProjection({
        accounts: [
            { id: 'a1', userId: 'u1', name: 'Cash', type: 'cash', balance: 1000 },
            { id: 'c1', userId: 'u1', name: 'Card', type: 'credit', balance: 12500.5 }
        ],
        contacts: [{ id: 'd1', userId: 'u1', name: 'Lender', currentBalance: -2500.25 }],
        investments: []
    });
    assert.ok(neg.netWorth < 0);
    assert.strictEqual(neg.isBalanced, true);
    assert.strictEqual(neg.totalAssets, Math.round((neg.totalLiabilities + neg.netWorth) * 100) / 100);

    // Responsive CSS invariants in src/pages/InsightsPage.css
    const cssPath = path.resolve('src/pages/InsightsPage.css');
    const cssContent = fs.readFileSync(cssPath, 'utf-8');

    const gridRule = extractCssRuleBlock(cssContent, '.balance-sheet-grid');
    assert.ok(gridRule, 'Expected .balance-sheet-grid rule in InsightsPage.css');
    assert.match(gridRule, /minmax\(0,\s*1fr\)/);

    const cardRule = extractCssRuleBlock(cssContent, '.balance-card');
    assert.ok(cardRule, 'Expected .balance-card rule in InsightsPage.css');
    assert.match(cardRule, /min-width:\s*0/);

    const mobileBlock = extractMediaQueryBlock(cssContent, '@media (max-width: 640px)');
    assert.ok(mobileBlock, 'Expected @media (max-width: 640px) block in InsightsPage.css');
    const mobilePillRule = extractCssRuleBlock(mobileBlock, '.balance-sort-pill');
    assert.ok(mobilePillRule, 'Expected .balance-sort-pill inside @media (max-width: 640px)');
    assert.match(mobilePillRule, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
});
