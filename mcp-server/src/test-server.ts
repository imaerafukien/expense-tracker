/**
 * @purpose Schema validation test suite verifying input/output contracts for MCP tools including transactions, categories, and accounts.
 *
 * @primitive MCP Schema Verification Test
 *
 * @sideEffects Pure in-memory schema validation tests; exits process on error.
 */

import {
    GetCategoriesSchema,
    GetAccountsSchema,
    AddTransactionSchema,
    GetUsageSchema
} from './tools/index.js';

console.log('Testing MCP Tool Schemas...');

// Test 1: GetCategoriesSchema
const catResult = GetCategoriesSchema.safeParse({ type: 'expense' });
if (!catResult.success) {
    console.error('❌ GetCategoriesSchema test failed');
    process.exit(1);
}
console.log('✅ GetCategoriesSchema validated successfully.');

// Test 2: GetAccountsSchema
const accResult = GetAccountsSchema.safeParse({});
if (!accResult.success) {
    console.error('❌ GetAccountsSchema test failed');
    process.exit(1);
}
console.log('✅ GetAccountsSchema validated successfully.');

// Test 3: AddTransactionSchema
const txResult = AddTransactionSchema.safeParse({
    type: 'expense',
    amount: 150.50,
    category: 'Food & Dining',
    account: 'BPI Personal',
    date: '2026-08-26',
    merchant: 'Jollibee',
    note: 'Lunch with team',
    itemizedBreakdown: [
        { name: 'Chickenjoy Meal', price: 150.50, proratedTotal: 150.50 }
    ]
});
if (!txResult.success) {
    console.error('❌ AddTransactionSchema test failed', txResult.error);
    process.exit(1);
}
console.log('✅ AddTransactionSchema validated successfully.');

// Test 3b: AddTransactionSchema for Transfer
const transferResult = AddTransactionSchema.safeParse({
    type: 'transfer',
    amount: 500,
    account: 'BPI Personal',
    toAccount: 'GCash',
    date: '2026-08-26',
    note: 'Fund GCash wallet'
});
if (!transferResult.success) {
    console.error('❌ AddTransactionSchema transfer test failed', transferResult.error);
    process.exit(1);
}
console.log('✅ AddTransactionSchema transfer validated successfully.');

// Test 4: GetUsageSchema
const usageResult = GetUsageSchema.safeParse({});
if (!usageResult.success) {
    console.error('❌ GetUsageSchema test failed');
    process.exit(1);
}
console.log('✅ GetUsageSchema validated successfully.');

// Test 5: Week key generator
import { getCurrentWeekKey } from './usage.js';
const weekKey = getCurrentWeekKey();
console.log(`✅ Current ISO week key generated: ${weekKey}`);

console.log('\n🎉 All MCP Tool Schema checks passed!');

