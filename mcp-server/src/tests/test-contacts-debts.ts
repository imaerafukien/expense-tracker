/**
 * @purpose Unit test suite for contacts and debt management schemas, debt records, and centavo rounding.
 *
 * @primitive Contacts & Debts Test Suite
 *
 * @sideEffects Pure in-memory schema validation tests and debt calculation assertions.
 */

import {
    GetContactsSchema,
    CreateContactSchema,
    GetDebtsSchema,
    RecordDebtSchema,
    roundCentavos,
    calculateSettlementReversal,
    calculateDebtSettlementEdit
} from '../tools/index.js';

interface TestResult {
    name: string;
    passed: boolean;
    details: string;
}

async function runContactsDebtsTests() {
    console.log('===============================================================');
    console.log('🧪 UNIT TESTS: Contacts & Debt Management Parity (Phase 2)');
    console.log('    Zod Schemas, Balance Delta Math, and Centavo Precision');
    console.log('===============================================================\n');

    const results: TestResult[] = [];

    // Test 1: RecordDebtSchema rejects zero and negative amounts
    try {
        const testZero = RecordDebtSchema.safeParse({
            contactName: 'Dave',
            type: 'receivable',
            amount: 0
        });
        const testNeg = RecordDebtSchema.safeParse({
            contactName: 'Dave',
            type: 'receivable',
            amount: -500
        });
        const testPos = RecordDebtSchema.safeParse({
            contactName: 'Dave',
            type: 'receivable',
            amount: 1500
        });

        const passed = !testZero.success && !testNeg.success && testPos.success;
        results.push({
            name: 'RecordDebtSchema: reject non-positive amounts',
            passed,
            details: passed
                ? 'Correctly rejected amount <= 0 and accepted positive amount'
                : 'Failed to enforce positive amount constraint'
        });
    } catch (err: unknown) {
        results.push({
            name: 'RecordDebtSchema: reject non-positive amounts',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 2: RecordDebtSchema strictly validates type enum
    try {
        const testReceivable = RecordDebtSchema.safeParse({
            contactName: 'John',
            type: 'receivable',
            amount: 500
        });
        const testPayable = RecordDebtSchema.safeParse({
            contactName: 'John',
            type: 'payable',
            amount: 500
        });
        const testInvalidType = RecordDebtSchema.safeParse({
            contactName: 'John',
            type: 'borrowed', // Invalid
            amount: 500
        });

        const passed = testReceivable.success && testPayable.success && !testInvalidType.success;
        results.push({
            name: 'RecordDebtSchema: strict debt type enum validation',
            passed,
            details: passed
                ? 'Correctly validated receivable/payable and rejected arbitrary strings'
                : 'Failed strict enum validation'
        });
    } catch (err: unknown) {
        results.push({
            name: 'RecordDebtSchema: strict debt type enum validation',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 3: CreateContactSchema validates name and email
    try {
        const testEmptyName = CreateContactSchema.safeParse({
            name: ''
        });
        const testValidContact = CreateContactSchema.safeParse({
            name: 'Maria Santos',
            phone: '09171234567'
        });
        const testInvalidEmail = CreateContactSchema.safeParse({
            name: 'Maria Santos',
            email: 'not-an-email'
        });
        const testEmptyEmail = CreateContactSchema.safeParse({
            name: 'Maria Santos',
            email: ''
        });
        const testValidEmail = CreateContactSchema.safeParse({
            name: 'Maria Santos',
            email: 'maria@example.com'
        });

        const passed = !testEmptyName.success &&
            testValidContact.success &&
            !testInvalidEmail.success &&
            testEmptyEmail.success &&
            testValidEmail.success;

        results.push({
            name: 'CreateContactSchema: name presence & email format',
            passed,
            details: passed
                ? 'Enforced name requirement and RFC email syntax (allowing empty string)'
                : 'Failed email/name validation criteria'
        });
    } catch (err: unknown) {
        results.push({
            name: 'CreateContactSchema: name presence & email format',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 4: GetDebtsSchema defaults and enums
    try {
        const parsed = GetDebtsSchema.parse({});
        const passed = parsed.type === 'all' && parsed.status === 'unsettled' && parsed.limit === 20;

        results.push({
            name: 'GetDebtsSchema: defaults configuration',
            passed,
            details: passed
                ? 'Defaults resolved to type=all, status=unsettled, limit=20'
                : `Unexpected defaults: ${JSON.stringify(parsed)}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'GetDebtsSchema: defaults configuration',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 5: GetContactsSchema defaults and optional filters
    try {
        const parsed = GetContactsSchema.parse({ searchQuery: 'Marco', hasBalance: true });
        const passed = parsed.searchQuery === 'Marco' && parsed.hasBalance === true && parsed.limit === 20;

        results.push({
            name: 'GetContactsSchema: filters and limit parsing',
            passed,
            details: passed
                ? 'Successfully parsed searchQuery, hasBalance, and default limit'
                : 'Failed to parse filters'
        });
    } catch (err: unknown) {
        results.push({
            name: 'GetContactsSchema: filters and limit parsing',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 6: Centavo precision rounding (IEEE 754 floating point guard)
    try {
        const sum1 = roundCentavos(0.1 + 0.2); // Usually 0.30000000000000004 in raw JS
        const sum2 = roundCentavos(123.456);
        const sum3 = roundCentavos(10.005); // Half-up edge case

        const passed = sum1 === 0.3 && sum2 === 123.46 && sum3 === 10.01;
        results.push({
            name: 'roundCentavos: 2-decimal institutional rounding',
            passed,
            details: passed
                ? 'Centavo rounding eliminates floating-point drift (0.1+0.2=0.30, 123.456=123.46)'
                : `Rounding mismatch: sum1=${sum1}, sum2=${sum2}, sum3=${sum3}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'roundCentavos: 2-decimal institutional rounding',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 7: Balance delta math for receivable and payable
    try {
        const initialBalance = 100.00;

        // Receivable: Contact owes user money -> increases contact's balance towards positive
        const recAmount = 50.25;
        const balanceAfterRec = roundCentavos(initialBalance + recAmount);

        // Payable: User owes contact money -> decreases contact's balance towards negative
        const payAmount = 75.50;
        const balanceAfterPay = roundCentavos(initialBalance - payAmount);

        const passed = balanceAfterRec === 150.25 && balanceAfterPay === 24.50;
        results.push({
            name: 'Balance Delta: Receivable (+amount) vs Payable (-amount)',
            passed,
            details: passed
                ? 'Receivable correctly increments balance; Payable correctly decrements balance'
                : `Balance calculation error: rec=${balanceAfterRec}, pay=${balanceAfterPay}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'Balance Delta: Receivable (+amount) vs Payable (-amount)',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 8: calculateSettlementReversal status transitions (settled -> partial -> pending)
    try {
        const revToPartial = calculateSettlementReversal(
            { amount: 1000, amountSettled: 1000, remainingAmount: 0 },
            400
        );
        const revToPending = calculateSettlementReversal(
            { amount: 1000, amountSettled: 400, remainingAmount: 600 },
            400
        );
        const revClamped = calculateSettlementReversal(
            { amount: 500, amountSettled: 200, remainingAmount: 300 },
            250
        );

        const passed =
            revToPartial.newAmountSettled === 600 &&
            revToPartial.newRemainingAmount === 400 &&
            revToPartial.newStatus === 'partial' &&
            revToPending.newAmountSettled === 0 &&
            revToPending.newRemainingAmount === 1000 &&
            revToPending.newStatus === 'pending' &&
            revClamped.newAmountSettled === 0 &&
            revClamped.newRemainingAmount === 500 &&
            revClamped.newStatus === 'pending';

        results.push({
            name: 'calculateSettlementReversal: settled->partial->pending',
            passed,
            details: passed
                ? 'Verified settled->partial, partial->pending, and clamped reversal bounds'
                : `Unexpected reversal: partial=${JSON.stringify(revToPartial)}, pending=${JSON.stringify(revToPending)}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'calculateSettlementReversal: settled->partial->pending',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Test 9: calculateDebtSettlementEdit headroom validation & status sync
    try {
        const validIncrease = calculateDebtSettlementEdit(
            { amount: 1000, amountSettled: 400, remainingAmount: 600 },
            400,
            1000
        );
        const validDecrease = calculateDebtSettlementEdit(
            { amount: 1000, amountSettled: 1000, remainingAmount: 0 },
            600,
            250
        );
        const overHeadroom = calculateDebtSettlementEdit(
            { amount: 1000, amountSettled: 700, remainingAmount: 300 },
            400,
            701
        );
        const nonPositive = calculateDebtSettlementEdit(
            { amount: 1000, amountSettled: 400, remainingAmount: 600 },
            400,
            0
        );

        const passed =
            validIncrease.isValid &&
            validIncrease.newAmountSettled === 1000 &&
            validIncrease.newRemainingAmount === 0 &&
            validIncrease.newStatus === 'settled' &&
            validIncrease.maxAllowablePayment === 1000 &&
            validDecrease.isValid &&
            validDecrease.newAmountSettled === 650 &&
            validDecrease.newRemainingAmount === 350 &&
            validDecrease.newStatus === 'partial' &&
            !overHeadroom.isValid &&
            overHeadroom.maxAllowablePayment === 700 &&
            Boolean(overHeadroom.error?.includes('headroom')) &&
            !nonPositive.isValid;

        results.push({
            name: 'calculateDebtSettlementEdit: headroom & status sync',
            passed,
            details: passed
                ? 'Verified valid increase/decrease, headroom rejection, and non-positive rejection'
                : `Unexpected edit result: inc=${JSON.stringify(validIncrease)}, over=${JSON.stringify(overHeadroom)}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'calculateDebtSettlementEdit: headroom & status sync',
            passed: false,
            details: `Exception: ${err instanceof Error ? err.message : String(err)}`
        });
    }

    // Display Scorecard
    console.log('┌─────┬────────────────────────────────────────────────────────┬────────┬────────────────────────────────────────────────────────────────────────┐');
    console.log('│ No. │ Test Case                                              │ Status │ Details                                                                │');
    console.log('├─────┼────────────────────────────────────────────────────────┼────────┼────────────────────────────────────────────────────────────────────────┤');

    let allPassed = true;
    results.forEach((r, idx) => {
        const num = String(idx + 1).padEnd(3);
        const name = r.name.padEnd(54).slice(0, 54);
        const status = r.passed ? '✅ PASS' : '❌ FAIL';
        const details = r.details.padEnd(70).slice(0, 70);
        console.log(`│ ${num} │ ${name} │ ${status}│ ${details} │`);
        if (!r.passed) allPassed = false;
    });

    console.log('└─────┴────────────────────────────────────────────────────────┴────────┴────────────────────────────────────────────────────────────────────────┘\n');

    const totalTests = results.length;
    const passedTests = results.filter(r => r.passed).length;
    console.log(`Total Tests : ${totalTests}`);
    console.log(`Passed      : ${passedTests}`);
    console.log(`Failed      : ${totalTests - passedTests}`);
    console.log(`Pass Rate   : ${((passedTests / totalTests) * 100).toFixed(1)}%\n`);

    if (!allPassed) {
        console.error('❌ SOME TESTS FAILED!');
        process.exit(1);
    }

    console.log('🎉 ALL CONTACTS & DEBTS TESTS PASSED SUCCESSFULLY!\n');
    process.exit(0);
}

runContactsDebtsTests().catch(err => {
    console.error('Fatal test error:', err);
    process.exit(1);
});
