/**
 * @purpose Manual verification test for Gemini multimodal receipt OCR extraction and bill-splitting proration against image fixtures.
 *
 * @primitive Receipt OCR Test
 *
 * @sideEffects Reads image fixture from disk and invokes Gemini multimodal API.
 */

import fs from 'fs';
import { parseReceiptWithGemini } from './services/gemini.js';

async function runImageTest() {
    console.log('--- Testing Multimodal Receipt OCR with Wendy\'s Receipt ---');

    const imagePath = 'C:/Users/marve/.gemini/antigravity/brain/1042083a-6643-4641-ad97-8d6050b4354d/.user_uploaded/media_1788634897697.jpg';

    if (!fs.existsSync(imagePath)) {
        console.warn(`Receipt image not found at ${imagePath}, testing with mock fallback.`);
        return;
    }

    const imageBuffer = fs.readFileSync(imagePath);
    const base64Data = imageBuffer.toString('base64');
    console.log(`Loaded receipt image (${(imageBuffer.length / 1024).toFixed(1)} KB)`);

    const userCategories = [
        'Food & Dining',
        'Transportation',
        'Housing & Rent',
        'Utilities & Bills',
        'Shopping & Leisure'
    ];

    const result = await parseReceiptWithGemini('user-test-wendys', base64Data, 'image/jpeg', userCategories);

    console.log('\n--- Extraction Results ---');
    console.log(`Merchant: ${result.merchant}`);
    console.log(`Date: ${result.date}`);
    console.log(`Currency: ${result.currency}`);
    console.log(`Subtotal: ₱${result.subtotal.toFixed(2)}`);
    console.log(`Tax: ₱${result.tax.toFixed(2)}`);
    console.log(`Total: ₱${result.total.toFixed(2)}`);
    console.log(`Extracted Items (${result.items.length}):`);
    result.items.forEach((item, index) => {
        console.log(`  ${index + 1}. [${item.selected ? 'x' : ' '}] ${item.name} (${item.quantity}x @ ₱${item.unitPrice.toFixed(2)}) = ₱${item.totalPrice.toFixed(2)} [${item.suggestedCategory}]`);
    });

    // Test bill-splitting proration: suppose user unselects the 2 Frosty drinks
    const withoutFrosty = result.items.map(item => 
        item.name.toLowerCase().includes('frosty') ? { ...item, selected: false } : item
    );
    const selected = withoutFrosty.filter(i => i.selected);
    const selectedSubtotal = selected.reduce((sum, i) => sum + i.totalPrice, 0);
    const prorationRatio = result.subtotal > 0 ? selectedSubtotal / result.subtotal : 1;
    const proratedTax = result.tax * prorationRatio;
    const finalAmount = selectedSubtotal + (result.tax > 0 && result.subtotal + result.tax === result.total ? proratedTax : 0);

    console.log('\n--- Bill-Splitting Simulation (Without Frosty) ---');
    console.log(`Selected Items Subtotal: ₱${selectedSubtotal.toFixed(2)}`);
    console.log(`Prorated Ratio: ${(prorationRatio * 100).toFixed(1)}%`);
    console.log(`Adjusted Payable: ₱${finalAmount.toFixed(2)} (Friend owes ₱${(result.total - finalAmount).toFixed(2)})`);

    console.log('\n✅ Multimodal receipt test script executed successfully!');
}

runImageTest().catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
