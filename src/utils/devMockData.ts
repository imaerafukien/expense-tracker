/**
 * Dev Mock Data Generator & Seeder
 * 
 * Provides realistic, multi-year (2025-2026) financial datasets for local developer testing.
 * Bypasses cloud Firestore and populates the browser's localStorage dev store.
 */

import type { Account, Category, Transaction, Contact, DebtRecord, DebtPayment, InvestmentHolding, InvestmentCategory, InvestmentLog } from '../firebase/db';
import { doc, writeBatch, Timestamp } from 'firebase/firestore';
import { db } from '../firebase/config';

// -----------------------------------------------------------------------------
// 1. ACCOUNTS FIXTURES
// -----------------------------------------------------------------------------

export function generateDevAccounts(userId: string): Account[] {
    return [
        {
            id: 'dev-acc-bpi',
            userId,
            name: 'BPI Personal Savings',
            type: 'bank',
            balance: 52400,
            color: '#3B82F6',
            createdAt: new Date('2025-01-01T00:00:00Z')
        },
        {
            id: 'dev-acc-gcash',
            userId,
            name: 'GCash Wallet',
            type: 'wallet',
            balance: 6850,
            color: '#0EA5E9',
            createdAt: new Date('2025-01-01T00:00:00Z')
        },
        {
            id: 'dev-acc-maya',
            userId,
            name: 'Maya Wallet & Savings',
            type: 'wallet',
            balance: 18500,
            color: '#8B5CF6',
            createdAt: new Date('2025-01-01T00:00:00Z')
        },
        {
            id: 'dev-acc-cash',
            userId,
            name: 'Cash on Hand',
            type: 'cash',
            balance: 4200,
            color: '#10B981',
            createdAt: new Date('2025-01-01T00:00:00Z')
        },
        {
            id: 'dev-acc-cc',
            userId,
            name: 'BPI Visa Signature',
            type: 'credit',
            balance: 14350, // Credit card debt
            creditLimit: 100000,
            statementClosingDay: 15,
            paymentDueDay: 5,
            color: '#EF4444',
            createdAt: new Date('2025-01-01T00:00:00Z')
        }
    ];
}

// -----------------------------------------------------------------------------
// 2. CATEGORIES FIXTURES
// -----------------------------------------------------------------------------

export function generateDevCategories(userId: string): Category[] {
    return [
        { id: 'dev-cat-food', userId, name: 'Food & Dining', type: 'expense', icon: 'Utensils', color: '#EF4444', createdAt: new Date('2025-01-01') },
        { id: 'dev-cat-trans', userId, name: 'Transportation', type: 'expense', icon: 'Car', color: '#F59E0B', createdAt: new Date('2025-01-01') },
        { id: 'dev-cat-rent', userId, name: 'Housing & Rent', type: 'expense', icon: 'Home', color: '#8B5CF6', createdAt: new Date('2025-01-01') },
        { id: 'dev-cat-util', userId, name: 'Utilities & Bills', type: 'expense', icon: 'Zap', color: '#3B82F6', createdAt: new Date('2025-01-01') },
        { id: 'dev-cat-shop', userId, name: 'Shopping & Leisure', type: 'expense', icon: 'ShoppingBag', color: '#EC4899', createdAt: new Date('2025-01-01') },
        { id: 'dev-cat-ent', userId, name: 'Entertainment & Subs', type: 'expense', icon: 'Tv', color: '#6366F1', createdAt: new Date('2025-01-01') },
        { id: 'dev-cat-health', userId, name: 'Healthcare & Meds', type: 'expense', icon: 'Heart', color: '#10B981', createdAt: new Date('2025-01-01') },
        { id: 'dev-cat-sal', userId, name: 'Salary / Income', type: 'income', icon: 'DollarSign', color: '#10B981', createdAt: new Date('2025-01-01') },
        { id: 'dev-cat-inv', userId, name: 'Investments', type: 'income', icon: 'TrendingUp', color: '#06B6D4', createdAt: new Date('2025-01-01') },
        { id: 'dev-cat-free', userId, name: 'Freelance & Side Gig', type: 'income', icon: 'Briefcase', color: '#8B5CF6', createdAt: new Date('2025-01-01') },
    ];
}

// -----------------------------------------------------------------------------
// 3. CONTACTS & DEBT TRACKER FIXTURES
// -----------------------------------------------------------------------------

export function generateDevContacts(userId: string): Contact[] {
    return [
        {
            id: 'dev-contact-sarah',
            userId,
            name: 'Sarah Chen',
            email: 'sarah.chen@example.com',
            phone: '+63 917 555 0192',
            avatarUrl: 'https://api.dicebear.com/7.x/bottts/svg?seed=sarah',
            currentBalance: 1250, // Sarah owes user ₱1,250
            notes: 'Roommate & foodie companion. Owes for Din Tai Fung dinner split.',
            createdAt: new Date('2025-02-10T12:00:00Z'),
            updatedAt: new Date('2026-09-03T20:00:00Z')
        },
        {
            id: 'dev-contact-alex',
            userId,
            name: 'Alex Rivera',
            email: 'alex.rivera@example.com',
            phone: '+63 918 555 0284',
            avatarUrl: 'https://api.dicebear.com/7.x/bottts/svg?seed=alex',
            currentBalance: 2000, // Alex owes user ₱2,000 (remaining of ₱4,500)
            notes: 'High school friend. Baguio Airbnb booking advance.',
            createdAt: new Date('2025-04-15T09:00:00Z'),
            updatedAt: new Date('2026-08-15T14:30:00Z')
        },
        {
            id: 'dev-contact-mark',
            userId,
            name: 'Mark Santos',
            email: 'mark.santos@example.com',
            phone: '+63 920 555 0371',
            avatarUrl: 'https://api.dicebear.com/7.x/bottts/svg?seed=mark',
            currentBalance: -850, // User owes Mark ₱850 (Account Payable)
            notes: 'Bandmate. Concert merchandise advance payment.',
            createdAt: new Date('2025-06-01T15:00:00Z'),
            updatedAt: new Date('2026-08-28T19:00:00Z')
        },
        {
            id: 'dev-contact-jessica',
            userId,
            name: 'Jessica Tan',
            email: 'jessica.tan@example.com',
            phone: '+63 917 555 0418',
            avatarUrl: 'https://api.dicebear.com/7.x/bottts/svg?seed=jessica',
            currentBalance: 0, // Fully settled
            notes: 'Brunch split settled in full.',
            createdAt: new Date('2025-03-20T11:00:00Z'),
            updatedAt: new Date('2025-04-01T10:00:00Z')
        }
    ];
}

export function generateDevDebts(userId: string): { debts: DebtRecord[]; payments: DebtPayment[] } {
    const debts: DebtRecord[] = [
        {
            id: 'dev-debt-din-tai-fung',
            userId,
            contactId: 'dev-contact-sarah',
            contactName: 'Sarah Chen',
            type: 'receivable',
            amount: 1250,
            amountSettled: 0,
            remainingAmount: 1250,
            status: 'pending',
            notes: 'Din Tai Fung dinner bill split (Xiao Long Bao & Truffle Dumplings)',
            dueDate: new Date('2026-09-25T00:00:00Z'),
            createdAt: new Date('2026-09-03T20:30:00Z'),
            updatedAt: new Date('2026-09-03T20:30:00Z')
        },
        {
            id: 'dev-debt-baguio-trip',
            userId,
            contactId: 'dev-contact-alex',
            contactName: 'Alex Rivera',
            type: 'receivable',
            amount: 4500,
            amountSettled: 2500,
            remainingAmount: 2000,
            status: 'partial',
            notes: 'Baguio vacation cabin share (Alex paid ₱2,500 on Aug 15)',
            dueDate: new Date('2026-09-30T00:00:00Z'),
            createdAt: new Date('2026-08-01T10:00:00Z'),
            updatedAt: new Date('2026-08-15T14:30:00Z')
        },
        {
            id: 'dev-debt-concert-merch',
            userId,
            contactId: 'dev-contact-mark',
            contactName: 'Mark Santos',
            type: 'payable',
            amount: 850,
            amountSettled: 0,
            remainingAmount: 850,
            status: 'pending',
            notes: 'Concert tour t-shirt advance bought by Mark',
            dueDate: new Date('2026-09-20T00:00:00Z'),
            createdAt: new Date('2026-08-28T19:00:00Z'),
            updatedAt: new Date('2026-08-28T19:00:00Z')
        },
        {
            id: 'dev-debt-jessica-brunch',
            userId,
            contactId: 'dev-contact-jessica',
            contactName: 'Jessica Tan',
            type: 'receivable',
            amount: 950,
            amountSettled: 950,
            remainingAmount: 0,
            status: 'settled',
            notes: 'Wildflour Cafe brunch bill split',
            settledAt: new Date('2025-04-01T10:00:00Z'),
            createdAt: new Date('2025-03-25T13:00:00Z'),
            updatedAt: new Date('2025-04-01T10:00:00Z')
        }
    ];

    const payments: DebtPayment[] = [
        {
            id: 'dev-payment-alex-part',
            userId,
            debtRecordId: 'dev-debt-baguio-trip',
            contactId: 'dev-contact-alex',
            amount: 2500,
            paymentAccountId: 'dev-acc-bpi',
            date: new Date('2026-08-15T14:30:00Z'),
            note: 'Alex GCash to BPI partial settlement',
            createdAt: new Date('2026-08-15T14:30:00Z')
        },
        {
            id: 'dev-payment-jessica-full',
            userId,
            debtRecordId: 'dev-debt-jessica-brunch',
            contactId: 'dev-contact-jessica',
            amount: 950,
            paymentAccountId: 'dev-acc-gcash',
            date: new Date('2025-04-01T10:00:00Z'),
            note: 'Jessica full GCash payment',
            createdAt: new Date('2025-04-01T10:00:00Z')
        }
    ];

    return { debts, payments };
}

// -----------------------------------------------------------------------------
// 4. INVESTMENT PORTFOLIO FIXTURES
// -----------------------------------------------------------------------------

export function generateDevInvestments(userId: string): {
    categories: InvestmentCategory[];
    holdings: InvestmentHolding[];
    logs: InvestmentLog[];
} {
    const categories: InvestmentCategory[] = [
        { id: 'dev-inv-cat-stocks', userId, name: 'Stocks & Equities', color: '#3B82F6', icon: 'TrendingUp', isDefault: true, createdAt: new Date('2025-01-01') },
        { id: 'dev-inv-cat-funds', userId, name: 'Mutual & Bond Funds', color: '#8B5CF6', icon: 'PieChart', isDefault: true, createdAt: new Date('2025-01-01') },
        { id: 'dev-inv-cat-mp2', userId, name: 'Voluntary Savings (Pag-IBIG MP2)', color: '#10B981', icon: 'Landmark', isDefault: true, createdAt: new Date('2025-01-01') },
        { id: 'dev-inv-cat-crypto', userId, name: 'Cryptocurrency', color: '#F59E0B', icon: 'Coins', isDefault: true, createdAt: new Date('2025-01-01') },
        { id: 'dev-inv-cat-re', userId, name: 'Real Estate & REITs', color: '#EC4899', icon: 'Building', isDefault: true, createdAt: new Date('2025-01-01') },
    ];

    const holdings: InvestmentHolding[] = [
        {
            id: 'dev-hold-mp2',
            userId,
            name: 'Pag-IBIG MP2 Account',
            categoryId: 'dev-inv-cat-mp2',
            categoryName: 'Voluntary Savings (Pag-IBIG MP2)',
            institution: 'Pag-IBIG Fund',
            symbol: 'MP2',
            totalInvested: 60000,
            currentValue: 64800, // +8.0% return
            notes: 'Government-guaranteed tax-free dividend fund (maturity 2029)',
            createdAt: new Date('2025-01-15T00:00:00Z'),
            updatedAt: new Date('2026-08-01T00:00:00Z')
        },
        {
            id: 'dev-hold-col',
            userId,
            name: 'COL Financial - FMETF',
            categoryId: 'dev-inv-cat-stocks',
            categoryName: 'Stocks & Equities',
            institution: 'COL Financial',
            symbol: 'FMETF',
            quantity: 250,
            totalInvested: 25000,
            currentValue: 31500, // +26% capital gain
            notes: 'First Metro Philippine Equity Exchange Traded Fund',
            createdAt: new Date('2025-02-01T00:00:00Z'),
            updatedAt: new Date('2026-08-15T00:00:00Z')
        },
        {
            id: 'dev-hold-btc',
            userId,
            name: 'Bitcoin (BTC)',
            categoryId: 'dev-inv-cat-crypto',
            categoryName: 'Cryptocurrency',
            institution: 'Coins.ph',
            symbol: 'BTC',
            quantity: 0.006,
            totalInvested: 20000,
            currentValue: 34200, // +71% return
            notes: 'Hardware-backed digital asset allocation',
            createdAt: new Date('2025-03-10T00:00:00Z'),
            updatedAt: new Date('2026-09-01T00:00:00Z')
        },
        {
            id: 'dev-hold-areit',
            userId,
            name: 'Ayala Land REIT (AREIT)',
            categoryId: 'dev-inv-cat-re',
            categoryName: 'Real Estate & REITs',
            institution: 'BPI Trade',
            symbol: 'AREIT',
            quantity: 600,
            totalInvested: 20000,
            currentValue: 19400, // -3% slight dip (good test for loss display)
            notes: 'Quarterly dividend yielding prime commercial properties',
            createdAt: new Date('2025-05-20T00:00:00Z'),
            updatedAt: new Date('2026-08-20T00:00:00Z')
        }
    ];

    const logs: InvestmentLog[] = [
        {
            id: 'dev-invlog-mp2-1',
            userId,
            holdingId: 'dev-hold-mp2',
            holdingName: 'Pag-IBIG MP2 Account',
            type: 'contribution',
            amount: 2000,
            sourceAccountId: 'dev-acc-bpi',
            sourceAccountName: 'BPI Personal Savings',
            date: new Date('2026-08-01T10:00:00Z'),
            note: 'Monthly scheduled MP2 savings contribution',
            createdAt: new Date('2026-08-01T10:00:00Z')
        },
        {
            id: 'dev-invlog-areit-div',
            userId,
            holdingId: 'dev-hold-areit',
            holdingName: 'Ayala Land REIT (AREIT)',
            type: 'dividend',
            amount: 340,
            sourceAccountId: 'dev-acc-bpi',
            sourceAccountName: 'BPI Personal Savings',
            date: new Date('2026-06-15T09:00:00Z'),
            note: 'Q2 Cash dividend payout credited to bank account',
            createdAt: new Date('2026-06-15T09:00:00Z')
        }
    ];

    return { categories, holdings, logs };
}

// -----------------------------------------------------------------------------
// 5. MULTI-YEAR TRANSACTIONS (2025 + 2026)
// -----------------------------------------------------------------------------

/**
 * Generates ~65 transactions for the closed calendar year 2025 (Jan - Dec 2025).
 * Guarantees a fully populated 12-month Annual Financial Matrix.
 */
export function generate2025Transactions(userId: string): Transaction[] {
    const txs: Transaction[] = [];

    // Monthly baseline for 12 months in 2025
    for (let month = 0; month < 12; month++) {
        const salaryDay1 = new Date(2025, month, 15, 9, 0, 0);
        const salaryDay2 = new Date(2025, month, 28, 9, 0, 0);
        const rentDay = new Date(2025, month, 1, 10, 0, 0);
        const meralcoDay = new Date(2025, month, 12, 14, 0, 0);
        const pldtDay = new Date(2025, month, 18, 11, 0, 0);
        const groceryDay = new Date(2025, month, 7, 16, 30, 0);
        const diningDay = new Date(2025, month, 21, 19, 0, 0);

        // 1. Semi-monthly Salary (₱40,000 x 2 = ₱80,000/mo)
        txs.push({
            id: `tx-2025-sal1-${month}`,
            userId,
            type: 'income',
            amount: 40000,
            category: 'Salary / Income',
            categoryId: 'dev-cat-sal',
            account: 'BPI Personal Savings',
            accountId: 'dev-acc-bpi',
            date: salaryDay1,
            merchant: 'TechCorp Solutions Inc.',
            note: 'Semi-monthly payroll direct deposit',
            createdAt: salaryDay1
        });

        txs.push({
            id: `tx-2025-sal2-${month}`,
            userId,
            type: 'income',
            amount: 40000,
            category: 'Salary / Income',
            categoryId: 'dev-cat-sal',
            account: 'BPI Personal Savings',
            accountId: 'dev-acc-bpi',
            date: salaryDay2,
            merchant: 'TechCorp Solutions Inc.',
            note: 'End-of-month payroll direct deposit',
            createdAt: salaryDay2
        });

        // 2. Fixed Housing & Rent (₱16,000/mo)
        txs.push({
            id: `tx-2025-rent-${month}`,
            userId,
            type: 'expense',
            amount: 16000,
            category: 'Housing & Rent',
            categoryId: 'dev-cat-rent',
            account: 'BPI Personal Savings',
            accountId: 'dev-acc-bpi',
            date: rentDay,
            merchant: 'Cityland Condominium Corp.',
            note: 'Monthly condo unit rental fee',
            createdAt: rentDay
        });

        // 3. Electricity & Utilities (Meralco ₱3,200 - ₱3,800)
        const meralcoAmount = 3200 + (month * 50) % 600;
        txs.push({
            id: `tx-2025-meralco-${month}`,
            userId,
            type: 'expense',
            amount: meralcoAmount,
            category: 'Utilities & Bills',
            categoryId: 'dev-cat-util',
            account: 'GCash Wallet',
            accountId: 'dev-acc-gcash',
            date: meralcoDay,
            merchant: 'Meralco',
            note: 'Monthly electricity bill payment',
            createdAt: meralcoDay
        });

        // 4. Fiber Internet (₱1,899 fixed)
        txs.push({
            id: `tx-2025-pldt-${month}`,
            userId,
            type: 'expense',
            amount: 1899,
            category: 'Utilities & Bills',
            categoryId: 'dev-cat-util',
            account: 'BPI Visa Signature',
            accountId: 'dev-acc-cc',
            date: pldtDay,
            merchant: 'PLDT Home Fiber',
            note: 'Plan 1899 200Mbps Home Internet',
            createdAt: pldtDay
        });

        // 5. Groceries (₱3,100 - ₱3,600)
        const groceryAmount = 3100 + (month * 70) % 500;
        txs.push({
            id: `tx-2025-groc-${month}`,
            userId,
            type: 'expense',
            amount: groceryAmount,
            category: 'Food & Dining',
            categoryId: 'dev-cat-food',
            account: 'BPI Visa Signature',
            accountId: 'dev-acc-cc',
            date: groceryDay,
            merchant: 'SM Supermarket',
            note: 'Bi-weekly family groceries & essentials',
            createdAt: groceryDay
        });

        // 6. Dining Out (₱850 - ₱1,400)
        const diningAmount = 850 + (month * 90) % 550;
        txs.push({
            id: `tx-2025-dine-${month}`,
            userId,
            type: 'expense',
            amount: diningAmount,
            category: 'Food & Dining',
            categoryId: 'dev-cat-food',
            account: 'GCash Wallet',
            accountId: 'dev-acc-gcash',
            date: diningDay,
            merchant: month % 2 === 0 ? 'Jollibee Food Corp' : 'Wildflour Cafe & Bakery',
            note: 'Weekend lunch & coffee',
            createdAt: diningDay
        });
    }

    // Special 2025 Year-End events:
    // 13th Month Pay Bonus on Dec 18, 2025
    txs.push({
        id: 'tx-2025-bonus-13th',
        userId,
        type: 'income',
        amount: 40000,
        category: 'Salary / Income',
        categoryId: 'dev-cat-sal',
        account: 'BPI Personal Savings',
        accountId: 'dev-acc-bpi',
        date: new Date(2025, 11, 18, 10, 0, 0),
        merchant: 'TechCorp Solutions Inc.',
        note: 'Statutory 13th-Month Pay Bonus',
        createdAt: new Date(2025, 11, 18)
    });

    // Christmas Shopping Spree on Dec 22, 2025
    txs.push({
        id: 'tx-2025-xmas-shop',
        userId,
        type: 'expense',
        amount: 6800,
        category: 'Shopping & Leisure',
        categoryId: 'dev-cat-shop',
        account: 'BPI Visa Signature',
        accountId: 'dev-acc-cc',
        date: new Date(2025, 11, 22, 17, 30, 0),
        merchant: 'Uniqlo & SM Department Store',
        note: 'Holiday gifts for family and friends',
        createdAt: new Date(2025, 11, 22)
    });

    return txs;
}

/**
 * Generates ~60 transactions for Year-to-Date 2026 (Jan - Sep 2026).
 * Includes higher salary (raise), freelance income, bill split with receipt breakdown,
 * and current month live expenses.
 */
export function generate2026Transactions(userId: string): Transaction[] {
    const txs: Transaction[] = [];

    // Jan 2026 through Aug 2026 (Months 0..7)
    for (let month = 0; month <= 7; month++) {
        const sal1 = new Date(2026, month, 15, 9, 0, 0);
        const sal2 = new Date(2026, month, 28, 9, 0, 0);
        const rent = new Date(2026, month, 1, 10, 0, 0);
        const elec = new Date(2026, month, 12, 14, 0, 0);
        const fiber = new Date(2026, month, 18, 11, 0, 0);
        const groc = new Date(2026, month, 6, 16, 0, 0);
        const trans = new Date(2026, month, 22, 8, 30, 0);

        // Raised 2026 Salary (₱45,000 x 2 = ₱90,000/mo)
        txs.push({
            id: `tx-2026-sal1-${month}`,
            userId,
            type: 'income',
            amount: 45000,
            category: 'Salary / Income',
            categoryId: 'dev-cat-sal',
            account: 'BPI Personal Savings',
            accountId: 'dev-acc-bpi',
            date: sal1,
            merchant: 'TechCorp Solutions Inc.',
            note: '2026 Adjusted Semi-monthly payroll',
            createdAt: sal1
        });

        txs.push({
            id: `tx-2026-sal2-${month}`,
            userId,
            type: 'income',
            amount: 45000,
            category: 'Salary / Income',
            categoryId: 'dev-cat-sal',
            account: 'BPI Personal Savings',
            accountId: 'dev-acc-bpi',
            date: sal2,
            merchant: 'TechCorp Solutions Inc.',
            note: 'End-of-month payroll direct deposit',
            createdAt: sal2
        });

        // 2026 Rent (₱18,000)
        txs.push({
            id: `tx-2026-rent-${month}`,
            userId,
            type: 'expense',
            amount: 18000,
            category: 'Housing & Rent',
            categoryId: 'dev-cat-rent',
            account: 'BPI Personal Savings',
            accountId: 'dev-acc-bpi',
            date: rent,
            merchant: 'Cityland Condominium Corp.',
            note: 'Monthly condo unit rental fee',
            createdAt: rent
        });

        // Meralco (₱3,800 - ₱4,400)
        const meralcoAmount = 3800 + (month * 80) % 600;
        txs.push({
            id: `tx-2026-elec-${month}`,
            userId,
            type: 'expense',
            amount: meralcoAmount,
            category: 'Utilities & Bills',
            categoryId: 'dev-cat-util',
            account: 'GCash Wallet',
            accountId: 'dev-acc-gcash',
            date: elec,
            merchant: 'Meralco',
            note: 'Electricity bill payment',
            createdAt: elec
        });

        // PLDT Fiber (₱1,899)
        txs.push({
            id: `tx-2026-pldt-${month}`,
            userId,
            type: 'expense',
            amount: 1899,
            category: 'Utilities & Bills',
            categoryId: 'dev-cat-util',
            account: 'BPI Visa Signature',
            accountId: 'dev-acc-cc',
            date: fiber,
            merchant: 'PLDT Home Fiber',
            note: 'Home broadband fiber connection',
            createdAt: fiber
        });

        // Groceries (₱3,400 - ₱4,000)
        txs.push({
            id: `tx-2026-groc-${month}`,
            userId,
            type: 'expense',
            amount: 3500 + (month * 60) % 500,
            category: 'Food & Dining',
            categoryId: 'dev-cat-food',
            account: 'BPI Visa Signature',
            accountId: 'dev-acc-cc',
            date: groc,
            merchant: 'Landers Superstore',
            note: 'Bulk groceries & pantry restock',
            createdAt: groc
        });

        // Grab / Transport (₱450 - ₱750)
        txs.push({
            id: `tx-2026-trans-${month}`,
            userId,
            type: 'expense',
            amount: 550,
            category: 'Transportation',
            categoryId: 'dev-cat-trans',
            account: 'GCash Wallet',
            accountId: 'dev-acc-gcash',
            date: trans,
            merchant: 'GrabCar Philippines',
            note: 'Client meeting roundtrip transport',
            createdAt: trans
        });

        // Monthly Transfer: BPI to GCash Allowance
        txs.push({
            id: `tx-2026-xfer-${month}`,
            userId,
            type: 'transfer',
            amount: 6000,
            category: 'Transfer',
            account: 'BPI Personal Savings',
            accountId: 'dev-acc-bpi',
            toAccount: 'GCash Wallet',
            toAccountId: 'dev-acc-gcash',
            date: new Date(2026, month, 2, 9, 0, 0),
            note: 'Monthly e-wallet allowance transfer',
            createdAt: new Date(2026, month, 2)
        });
    }

    // Extra Consulting Gig in May 2026
    txs.push({
        id: 'tx-2026-freelance-may',
        userId,
        type: 'income',
        amount: 15000,
        category: 'Freelance & Side Gig',
        categoryId: 'dev-cat-free',
        account: 'Maya Wallet & Savings',
        accountId: 'dev-acc-maya',
        date: new Date(2026, 4, 12, 14, 0, 0),
        merchant: 'NextWave Digital Studio',
        note: 'React / Node.js consulting milestone payment',
        createdAt: new Date(2026, 4, 12)
    });

    // -------------------------------------------------------------------------
    // CURRENT MONTH: SEPTEMBER 2026 (Live active transactions)
    // -------------------------------------------------------------------------
    const sepRent = new Date(2026, 8, 1, 10, 0, 0);
    txs.push({
        id: 'tx-2026-sep-rent',
        userId,
        type: 'expense',
        amount: 18000,
        category: 'Housing & Rent',
        categoryId: 'dev-cat-rent',
        account: 'BPI Personal Savings',
        accountId: 'dev-acc-bpi',
        date: sepRent,
        merchant: 'Cityland Condominium Corp.',
        note: 'September condo unit rent',
        createdAt: sepRent
    });

    // September 3: Din Tai Fung Group Dinner with itemized receipt split!
    const dtFungDate = new Date(2026, 8, 3, 19, 30, 0);
    txs.push({
        id: 'tx-2026-sep-dintaifung',
        userId,
        type: 'expense',
        amount: 3750,
        category: 'Food & Dining',
        categoryId: 'dev-cat-food',
        account: 'BPI Visa Signature',
        accountId: 'dev-acc-cc',
        date: dtFungDate,
        merchant: 'Din Tai Fung Philippines',
        note: 'Team celebration dinner split with Sarah and Alex',
        itemizedBreakdown: [
            { name: 'Pork Xiao Long Bao (10pcs)', price: 385, category: 'Food & Dining' },
            { name: 'Shrimp Fried Rice', price: 320, category: 'Food & Dining' },
            { name: 'House Iced Tea (x3)', price: 360, category: 'Food & Dining' },
            { name: 'Truffle & Pork Xiao Long Bao', price: 550, category: 'Food & Dining', assignedContactId: 'dev-contact-sarah', assignedContactName: 'Sarah Chen' },
            { name: 'Braised Beef Noodle Soup', price: 420, category: 'Food & Dining', assignedContactId: 'dev-contact-sarah', assignedContactName: 'Sarah Chen' },
            { name: 'Spicy Wontons & Noodles', price: 480, category: 'Food & Dining', assignedContactId: 'dev-contact-alex', assignedContactName: 'Alex Rivera' },
            { name: 'Golden Lava Buns', price: 290, category: 'Food & Dining', assignedContactId: 'dev-contact-alex', assignedContactName: 'Alex Rivera' },
        ],
        createdAt: dtFungDate
    });

    // September 5: Supermarket groceries
    const sepGroc = new Date(2026, 8, 5, 17, 0, 0);
    txs.push({
        id: 'tx-2026-sep-groc',
        userId,
        type: 'expense',
        amount: 3420,
        category: 'Food & Dining',
        categoryId: 'dev-cat-food',
        account: 'GCash Wallet',
        accountId: 'dev-acc-gcash',
        date: sepGroc,
        merchant: 'SM Supermarket Megamall',
        note: 'Weekly fruits, vegetables, and chicken breast',
        createdAt: sepGroc
    });

    // September 7: GrabCar ride
    const sepGrab = new Date(2026, 8, 7, 8, 45, 0);
    txs.push({
        id: 'tx-2026-sep-grab',
        userId,
        type: 'expense',
        amount: 380,
        category: 'Transportation',
        categoryId: 'dev-cat-trans',
        account: 'GCash Wallet',
        accountId: 'dev-acc-gcash',
        date: sepGrab,
        merchant: 'GrabCar',
        note: 'Grab ride to BGC office',
        createdAt: sepGrab
    });

    // September 9: Coffee & snacks
    const sepCoffee = new Date(2026, 8, 9, 15, 20, 0);
    txs.push({
        id: 'tx-2026-sep-coffee',
        userId,
        type: 'expense',
        amount: 245,
        category: 'Food & Dining',
        categoryId: 'dev-cat-food',
        account: 'Cash on Hand',
        accountId: 'dev-acc-cash',
        date: sepCoffee,
        merchant: 'Starbucks Reserve',
        note: 'Nitro Cold Brew & Blueberry Muffin',
        createdAt: sepCoffee
    });

    return txs;
}

// -----------------------------------------------------------------------------
// 6. MASTER SEEDER ORCHESTRATION FOR FIRESTORE EMULATOR
// -----------------------------------------------------------------------------

export interface SeedOptions {
    include2025?: boolean; // Default: true
    include2026?: boolean; // Default: true
}

/**
 * Seeds sample financial data directly into Firestore (for Local Emulator testing).
 * Uses batched writes for fast, atomic database seeding.
 */
export async function seedFirestoreUserData(userId: string, options: SeedOptions = {}): Promise<{
    transactionCount: number;
    accountCount: number;
    contactCount: number;
    debtCount: number;
    investmentCount: number;
}> {
    const { include2025 = true, include2026 = true } = options;

    const batch = writeBatch(db);

    // 1. User doc
    const userRef = doc(db, 'users', userId);
    batch.set(userRef, { uid: userId, defaultCurrency: 'PHP', updatedAt: Timestamp.now() }, { merge: true });

    // 2. Accounts
    const accounts = generateDevAccounts(userId);
    for (const acc of accounts) {
        const accRef = doc(db, 'users', userId, 'accounts', acc.id!);
        batch.set(accRef, {
            ...acc,
            createdAt: acc.createdAt ? Timestamp.fromDate(acc.createdAt) : Timestamp.now()
        });
    }

    // 3. Categories
    const categories = generateDevCategories(userId);
    for (const cat of categories) {
        const catRef = doc(db, 'users', userId, 'categories', cat.id!);
        batch.set(catRef, {
            ...cat,
            createdAt: cat.createdAt ? Timestamp.fromDate(cat.createdAt) : Timestamp.now()
        });
    }

    // 4. Contacts
    const contacts = generateDevContacts(userId);
    for (const c of contacts) {
        const cRef = doc(db, 'users', userId, 'contacts', c.id!);
        batch.set(cRef, {
            ...c,
            createdAt: c.createdAt ? Timestamp.fromDate(c.createdAt) : Timestamp.now(),
            updatedAt: c.updatedAt ? Timestamp.fromDate(c.updatedAt) : Timestamp.now()
        });
    }

    // 5. Debts & Payments
    const { debts, payments } = generateDevDebts(userId);
    for (const d of debts) {
        const dRef = doc(db, 'users', userId, 'debt_records', d.id!);
        batch.set(dRef, {
            ...d,
            dueDate: d.dueDate ? Timestamp.fromDate(d.dueDate) : null,
            settledAt: d.settledAt ? Timestamp.fromDate(d.settledAt) : null,
            createdAt: d.createdAt ? Timestamp.fromDate(d.createdAt) : Timestamp.now(),
            updatedAt: d.updatedAt ? Timestamp.fromDate(d.updatedAt) : Timestamp.now()
        });
    }
    for (const p of payments) {
        const pRef = doc(db, 'users', userId, 'debt_payments', p.id!);
        batch.set(pRef, {
            ...p,
            date: Timestamp.fromDate(p.date),
            createdAt: p.createdAt ? Timestamp.fromDate(p.createdAt) : Timestamp.now()
        });
    }

    // 6. Investments
    const { categories: invCats, holdings, logs } = generateDevInvestments(userId);
    for (const ic of invCats) {
        const icRef = doc(db, 'users', userId, 'investment_categories', ic.id!);
        batch.set(icRef, {
            ...ic,
            createdAt: ic.createdAt ? Timestamp.fromDate(ic.createdAt) : Timestamp.now()
        });
    }
    for (const h of holdings) {
        const hRef = doc(db, 'users', userId, 'investments', h.id!);
        batch.set(hRef, {
            ...h,
            createdAt: h.createdAt ? Timestamp.fromDate(h.createdAt) : Timestamp.now(),
            updatedAt: h.updatedAt ? Timestamp.fromDate(h.updatedAt) : Timestamp.now()
        });
    }
    for (const l of logs) {
        const lRef = doc(db, 'users', userId, 'investment_logs', l.id!);
        batch.set(lRef, {
            ...l,
            date: Timestamp.fromDate(l.date),
            createdAt: l.createdAt ? Timestamp.fromDate(l.createdAt) : Timestamp.now()
        });
    }

    // Commit definitions first (batch limit 500)
    await batch.commit();

    // 7. Transactions (commit in chunks of 400)
    let allTransactions: Transaction[] = [];
    if (include2025) {
        allTransactions = allTransactions.concat(generate2025Transactions(userId));
    }
    if (include2026) {
        allTransactions = allTransactions.concat(generate2026Transactions(userId));
    }

    allTransactions.sort((a, b) => b.date.getTime() - a.date.getTime());

    const chunkSize = 400;
    for (let i = 0; i < allTransactions.length; i += chunkSize) {
        const txBatch = writeBatch(db);
        const chunk = allTransactions.slice(i, i + chunkSize);
        for (const tx of chunk) {
            const txRef = doc(db, 'transactions', tx.id!);
            txBatch.set(txRef, {
                ...tx,
                date: Timestamp.fromDate(tx.date),
                createdAt: tx.createdAt ? Timestamp.fromDate(tx.createdAt) : Timestamp.now()
            });
        }
        await txBatch.commit();
    }

    return {
        transactionCount: allTransactions.length,
        accountCount: accounts.length,
        contactCount: contacts.length,
        debtCount: debts.length,
        investmentCount: holdings.length
    };
}

