/**
 * Firebase Firestore Data Layer (Barrel / Facade)
 * 
 * This module re-exports all domain-specific database operations and data models.
 * It provides backwards compatibility for existing imports while keeping the
 * underlying codebase modular, maintainable, and decoupled.
 * 
 * Modules:
 * - helpers.ts: Data sanitization and GAAP balance delta math
 * - accounts.ts: Bank, cash, wallet, and credit card accounts
 * - categories.ts: Income and expense category taxonomy
 * - transactions.ts: Double-entry transactions and real-time subscriptions
 * - contacts.ts: People registry for accounts receivable / payable
 * - debts.ts: Debt tracking, bills, and partial settlements
 * - investments.ts: Investment portfolio holdings, categories, and capital logs
 * - users.ts: Default account and category seeding for new users
 */

export * from './helpers';
export * from './accounts';
export * from './categories';
export * from './transactions';
export * from './contacts';
export * from './debts';
export * from './investments';
export * from './users';
