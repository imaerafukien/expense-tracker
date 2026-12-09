/**
 * @purpose Structural TDD tests for AiChatDrawer.tsx mobile voice bridge hardening,
 *          sync loading lock, duplicate transcript suppression, retryable 429/timeout UX,
 *          and SPECS.md F11 alignment (AGE-53 / GitHub #22).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const DRAWER_PATH = path.resolve('src/components/AiChatDrawer.tsx');
const SPECS_PATH = path.resolve('SPECS.md');

const drawerContent = fs.readFileSync(DRAWER_PATH, 'utf-8');
const specsContent = fs.readFileSync(SPECS_PATH, 'utf-8');

test('AiChatDrawer Message interface defines optional retryPrompt', () => {
    const match = drawerContent.match(/interface\s+Message\s*\{[\s\S]*?\}/);
    assert.ok(match, 'Message interface must exist in AiChatDrawer.tsx');
    assert.match(match[0], /retryPrompt\?:\s*string;/);
});

test('AiChatDrawer sets isLoadingRef.current synchronously and clears in finally', () => {
    const fnMatch = drawerContent.match(/const\s+sendUserMessage\s*=\s*useCallback\(async[\s\S]*?\n\s*\},\s*\[user,\s*autoSubmitVoice,\s*onAutoSubmitConsumed\]\);/);
    assert.ok(fnMatch, 'sendUserMessage callback must exist');
    const body = fnMatch[0];

    const guardIdx = body.indexOf('if (!userText || isLoadingRef.current) return;');
    const syncRefIdx = body.indexOf('isLoadingRef.current = true;');
    const setMessagesIdx = body.indexOf('setMessages(updatedMessages);');
    assert.ok(guardIdx !== -1 && syncRefIdx !== -1 && syncRefIdx > guardIdx, 'isLoadingRef.current = true must follow guard synchronously');
    assert.ok(syncRefIdx < setMessagesIdx, 'isLoadingRef.current = true must be set synchronously before state/network calls');
    assert.match(body, /if\s*\(autoSubmitVoice\)\s*\{\s*onAutoSubmitConsumed\?\.\(\);\s*\}/);
    assert.match(body, /finally\s*\{[\s\S]*?isLoadingRef\.current\s*=\s*false;/);
});

test('AiChatDrawer handleVoiceTranscribed consumes autoSubmitVoice unconditionally, guards manual mic, and deduplicates within 1500ms', () => {
    assert.match(drawerContent, /VOICE_DUPLICATE_WINDOW_MS\s*=\s*1500/);
    assert.match(drawerContent, /lastVoiceTranscriptRef\s*=\s*useRef<\{\s*text:\s*string;\s*timestamp:\s*number\s*\}\s*\|\s*null>\(null\)/);
    assert.match(drawerContent, /manualVoiceTriggerRef\s*=\s*useRef\(false\)/);
    assert.match(drawerContent, /if\s*\(!isOpen\)\s*\{[\s\S]*?lastVoiceTranscriptRef\.current\s*=\s*null;/);
    assert.match(drawerContent, /e\.key\s*===\s*'Escape'[\s\S]*?onAutoSubmitConsumed\?\.\(\)/);
    assert.match(drawerContent, /button\[aria-pressed="false"\]/);

    const fnMatch = drawerContent.match(/const\s+handleVoiceTranscribed\s*=[\s\S]*?\n\s*\};/);
    assert.ok(fnMatch, 'handleVoiceTranscribed must exist');
    const body = fnMatch[0];

    const consumeIdx = body.indexOf('onAutoSubmitConsumed?.()');
    const inputCheckIdx = body.indexOf('!input.trim()');
    assert.ok(consumeIdx !== -1, 'handleVoiceTranscribed must call onAutoSubmitConsumed?.()');
    assert.ok(inputCheckIdx !== -1 && consumeIdx < inputCheckIdx, 'onAutoSubmitConsumed?.() must run unconditionally before checking !input.trim() && !pendingReceipt');

    assert.match(body, /lastVoiceTranscriptRef\.current/);
    assert.match(body, /autoSubmitVoice\s*&&\s*!isManualTrigger\s*&&\s*!input\.trim\(\)\s*&&\s*!pendingReceipt\s*&&\s*!isLoadingRef\.current/);
});

test('AiChatDrawer handles 429 and timeout errors with single-use retryPrompt, orphaned turn cleanup, and Retry button', () => {
    assert.match(drawerContent, /error\.status\s*===\s*429/);
    assert.match(drawerContent, /error\.isTimeout/);
    assert.match(drawerContent, /retryPrompt\s*=\s*userText/);
    assert.match(drawerContent, /retryPrompt[,}]/);
    assert.match(drawerContent, /const\s+handleRetryMessage\s*=\s*useCallback\(/);
    assert.match(drawerContent, /hasOrphanedUserTurn/);
    assert.match(drawerContent, /retryPrompt:\s*undefined/);
    assert.match(
        drawerContent,
        /msg\.retryPrompt\s*&&\s*\([\s\S]*?className="ai-staged-actions"[\s\S]*?className="ai-starter-chip"[\s\S]*?disabled=\{isLoading\}[\s\S]*?handleRetryMessage\(index,\s*msg\.retryPrompt!\)/
    );
    assert.match(drawerContent, /<span>Retry message<\/span>/);
});

test('SPECS.md F11 aligns manual review-first UX with F14 single-use autoSubmitVoice', () => {
    const f11Match = specsContent.match(/### F11: Voice Input & Transcription[\s\S]*?---/);
    assert.ok(f11Match, 'SPECS.md must contain F11 section');
    const f11 = f11Match[0];
    assert.match(f11, /F14/);
    assert.match(f11, /autoSubmitVoice/);
});
