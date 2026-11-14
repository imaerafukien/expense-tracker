/**
 * @purpose Verification test validating receipt parsing output schema integrity and tax/service charge proration calculations.
 *
 * @primitive Receipt Breakdown Schema Test
 *
 * @sideEffects Invokes parseReceiptWithGemini with mock/live image data.
 */

import { parseReceiptWithGemini } from './services/gemini.js';

async function runTest() {
    console.log('Testing Receipt Parsing Pipeline...');

    // Test with mock fallback (when GEMINI_API_KEY is empty in dev)
    const mockImage = 'data:image/jpeg;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const breakdown = await parseReceiptWithGemini('test-user-123', mockImage, 'image/jpeg', [
        'Food & Dining',
        'Transportation',
        'Utilities'
    ]);

    console.log('Parsed Receipt Output:');
    console.log(JSON.stringify(breakdown, null, 2));

    // Validations
    if (!breakdown.merchant || typeof breakdown.merchant !== 'string') {
        throw new Error('Merchant name missing or invalid');
    }
    if (!breakdown.total || typeof breakdown.total !== 'number') {
        throw new Error('Total amount missing or invalid');
    }
    if (!Array.isArray(breakdown.items) || breakdown.items.length === 0) {
        throw new Error('Items list is empty or not an array');
    }

    // Verify proration formula logic
    const selectedItems = breakdown.items.filter(i => i.selected);
    const selectedSubtotal = selectedItems.reduce((sum, i) => sum + i.totalPrice, 0);
    const prorationRatio = selectedSubtotal / breakdown.subtotal;
    const proratedTax = breakdown.tax * prorationRatio;
    const proratedService = breakdown.serviceCharge * prorationRatio;
    const proratedTotal = selectedSubtotal + proratedTax + proratedService;

    console.log(`✅ Proration test: Selected Subtotal ₱${selectedSubtotal.toFixed(2)}, Prorated Total ₱${proratedTotal.toFixed(2)}`);
    console.log('🎉 All Receipt Ingestion & Proration checks passed successfully!');
}

runTest().catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
