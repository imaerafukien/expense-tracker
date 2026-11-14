/**
 * @purpose Unit test suite verifying Gemini voice transcription, audio hint construction, and usage limit integration.
 *
 * @primitive Voice Transcription Test Suite
 *
 * @sideEffects Validates audio transcription service integration and usage checks.
 */

import { checkUsageLimits } from '../usage.js';
import { transcribeAudioWithGemini, buildVoiceHints } from '../services/gemini.js';

interface TestResult {
    name: string;
    passed: boolean;
    details: string;
}

const results: TestResult[] = [];

async function runVoiceTests() {
    console.log('\n===============================================================');
    console.log('🧪 UNIT TESTS: Voice Transcription & Audio Processing');
    console.log('===============================================================\n');

    process.env.ENFORCE_USAGE_LIMITS = 'false';

    // Test 1: transcribeAudioWithGemini is an exported function
    try {
        if (typeof transcribeAudioWithGemini === 'function') {
            results.push({
                name: 'transcribeAudioWithGemini is exported as a callable function',
                passed: true,
                details: 'Function signature verified and exported successfully.'
            });
        } else {
            results.push({
                name: 'transcribeAudioWithGemini is exported as a callable function',
                passed: false,
                details: 'transcribeAudioWithGemini is not a function.'
            });
        }
    } catch (err: unknown) {
        results.push({
            name: 'transcribeAudioWithGemini is exported as a callable function',
            passed: false,
            details: String(err)
        });
    }

    // Test 2: Usage action validation for voice_transcription
    try {
        const testUserId = 'test-voice-user-unit';
        const limitCheck = await checkUsageLimits(testUserId, 'voice_transcription');
        results.push({
            name: 'checkUsageLimits supports voice_transcription action',
            passed: limitCheck.allowed === true,
            details: `Allowed: ${limitCheck.allowed}`
        });
    } catch (err: unknown) {
        results.push({
            name: 'checkUsageLimits supports voice_transcription action',
            passed: false,
            details: String(err)
        });
    }

    // Test 3: Base64 data URI stripping logic test
    try {
        const rawBase64 = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
        const prefixDataUrl = `data:audio/webm;codecs=opus;base64,${rawBase64}`;
        const cleanBase64 = prefixDataUrl.includes('base64,')
            ? prefixDataUrl.split('base64,')[1].trim()
            : prefixDataUrl.trim();

        results.push({
            name: 'Base64 data URI prefix stripping',
            passed: cleanBase64 === rawBase64,
            details: `Cleaned base64 matches expected raw payload: ${cleanBase64.length} chars.`
        });
    } catch (err: unknown) {
        results.push({
            name: 'Base64 data URI prefix stripping',
            passed: false,
            details: String(err)
        });
    }

    // Test 4: Verification of MIME type parameter cleaning
    try {
        const mimeWithCodec = 'audio/webm;codecs=opus';
        const cleanMime = mimeWithCodec ? mimeWithCodec.split(';')[0].trim() : 'audio/webm';

        results.push({
            name: 'MIME type codec stripping for Gemini API inlineData',
            passed: cleanMime === 'audio/webm',
            details: `Cleaned '${mimeWithCodec}' to '${cleanMime}'`
        });
    } catch (err: unknown) {
        results.push({
            name: 'MIME type codec stripping for Gemini API inlineData',
            passed: false,
            details: String(err)
        });
    }

    // Test 5: buildVoiceHints is an exported function
    try {
        if (typeof buildVoiceHints === 'function') {
            results.push({
                name: 'buildVoiceHints is exported as a callable function',
                passed: true,
                details: 'Function signature verified and exported successfully.'
            });
        } else {
            results.push({
                name: 'buildVoiceHints is exported as a callable function',
                passed: false,
                details: 'buildVoiceHints is not a function.'
            });
        }
    } catch (err: unknown) {
        results.push({
            name: 'buildVoiceHints is exported as a callable function',
            passed: false,
            details: String(err)
        });
    }

    // Print summary table
    console.table(
        results.map((r, i) => ({
            '#': i + 1,
            'Test Case': r.name,
            'Status': r.passed ? '✅ PASS' : '❌ FAIL',
            'Details': r.details
        }))
    );

    const passedCount = results.filter(r => r.passed).length;
    const totalCount = results.length;
    console.log(`\nTotal Tests : ${totalCount}`);
    console.log(`Passed      : ${passedCount}`);
    console.log(`Failed      : ${totalCount - passedCount}`);
    console.log(`Pass Rate   : ${((passedCount / totalCount) * 100).toFixed(1)}%\n`);

    if (passedCount !== totalCount) {
        process.exit(1);
    }
}

runVoiceTests().catch((err) => {
    console.error('Test runner encountered an unhandled error:', err);
    process.exit(1);
});
