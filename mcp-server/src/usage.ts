/**
 * @purpose AI usage metering, quota enforcement, and project-wide circuit breaker governance service.
 *          Tracks weekly token consumption, agent calls, receipt scans, and voice transcriptions per user.
 *
 * @primitive Usage & Quota Governance Layer
 *
 * @invariant 1. Operations exceeding weekly user limits or daily project token caps must be rejected.
 * @invariant 2. Token counts and action counters are incremented atomically using Firestore FieldValue.increment.
 *
 * @sideEffects Writes usage logs and summary counters to Firestore; dispatches Pub/Sub quota alerts.
 */

import { adminDb } from './firebase.js';
import { Timestamp, FieldValue } from 'firebase-admin/firestore';
import { publishSecurityAlert } from './services/telemetry.js';

// -----------------------------------------------------------------------------
// CONFIGURATION FLAGS & THRESHOLDS (1-5 User Freemium Scale)
// -----------------------------------------------------------------------------

/**
 * @purpose Evaluates whether AI usage quotas and circuit breakers are currently enforced.
 */
export const isUsageLimitsEnforced = (): boolean => process.env.ENFORCE_USAGE_LIMITS !== 'false';

/** Weekly token limit per user (input + output combined). Default: 100k tokens/week. */
const WEEKLY_TOKEN_LIMIT = parseInt(process.env.WEEKLY_TOKEN_LIMIT || '100000', 10);

/** Weekly agent interaction limit per user. Default: 50 calls/week. */
const WEEKLY_AGENT_CALL_LIMIT = parseInt(process.env.WEEKLY_AGENT_CALL_LIMIT || '50', 10);

/** Weekly receipt scan limit per user. Default: 20 scans/week. */
const WEEKLY_RECEIPT_SCAN_LIMIT = parseInt(process.env.WEEKLY_RECEIPT_SCAN_LIMIT || '20', 10);

/** Weekly voice transcription limit per user. Default: 50 transcriptions/week. */
const WEEKLY_VOICE_TRANSCRIPTION_LIMIT = parseInt(process.env.WEEKLY_VOICE_TRANSCRIPTION_LIMIT || '50', 10);

/** Daily project-wide safety circuit breaker across all users combined. Default: 500k tokens/day. */
const DAILY_PROJECT_TOKEN_CAP = parseInt(process.env.DAILY_PROJECT_TOKEN_CAP || '500000', 10);

// -----------------------------------------------------------------------------
// TYPES
// -----------------------------------------------------------------------------

/**
 * @purpose Supported action types subject to AI usage metering.
 */
export type UsageAction = 'receipt_scan' | 'agent_chat' | 'voice_transcription';

/**
 * @purpose Audit log record capturing individual AI interaction token counts and timestamps.
 */
export interface UsageLogEntry {
    timestamp: Timestamp;
    action: UsageAction;
    model: string;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    weekKey: string;
}

/**
 * @purpose Current weekly usage summary tracking aggregated tokens and action counts.
 */
export interface UsageSummary {
    weekKey: string;
    totalTokensThisWeek: number;
    agentCallsThisWeek: number;
    receiptScansThisWeek: number;
    voiceTranscriptionsThisWeek?: number;
    lastUpdated: Timestamp;
}

/**
 * @purpose Evaluation result indicating whether an action is permitted under usage quotas.
 */
export interface UsageLimitResult {
    allowed: boolean;
    reason?: string;
    currentUsage?: UsageSummary;
}

// -----------------------------------------------------------------------------
// HELPERS
// -----------------------------------------------------------------------------

/**
 * @purpose Returns an ISO week key like "2026-W35" representing the calendar week (Monday-Sunday).
 */
export function getCurrentWeekKey(date: Date = new Date()): string {
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    // Set to nearest Thursday: current date + 4 - current day number (Monday=1, Sunday=7)
    const dayNum = d.getUTCDay() || 7; // Convert Sunday from 0 to 7
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
    return `${d.getUTCFullYear()}-W${weekNo.toString().padStart(2, '0')}`;
}

// -----------------------------------------------------------------------------
// USAGE TRACKING
// -----------------------------------------------------------------------------

/**
 * @purpose Records a usage log entry and updates the weekly summary counters.
 *          Writes detailed audit log to users/{userId}/usage_logs and atomically increments counters.
 */
export async function recordUsage(
    userId: string,
    action: UsageAction,
    model: string,
    inputTokens: number,
    outputTokens: number
): Promise<void> {
    const weekKey = getCurrentWeekKey();
    const totalTokens = inputTokens + outputTokens;

    // 1. Write detailed log entry (for historical audit trail)
    const logEntry: UsageLogEntry = {
        timestamp: Timestamp.now(),
        action,
        model,
        inputTokens,
        outputTokens,
        totalTokens,
        weekKey
    };
    await adminDb
        .collection('users').doc(userId)
        .collection('usage_logs').add(logEntry);

    // 2. Update weekly summary (atomic increment using Firestore FieldValue)
    const summaryRef = adminDb
        .collection('users').doc(userId)
        .collection('usage_summary').doc('current');

    const summaryDoc = await summaryRef.get();
    const existingSummary = summaryDoc.data() as UsageSummary | undefined;

    if (!existingSummary || existingSummary.weekKey !== weekKey) {
        // New week — reset counters. Use set() to overwrite stale week data.
        // If two requests race here, the second set() wins, but since both are
        // starting from the same base values (1 or 0), data loss is at most
        // one increment — acceptable for a week-boundary edge case.
        const freshSummary: UsageSummary = {
            weekKey,
            totalTokensThisWeek: totalTokens,
            agentCallsThisWeek: action === 'agent_chat' ? 1 : 0,
            receiptScansThisWeek: action === 'receipt_scan' ? 1 : 0,
            voiceTranscriptionsThisWeek: action === 'voice_transcription' ? 1 : 0,
            lastUpdated: Timestamp.now()
        };
        await summaryRef.set(freshSummary);
    } else {
        // Same week — use FieldValue.increment() for truly atomic counter updates.
        // Unlike the old read-modify-write, this tells Firestore to perform the
        // addition server-side, so concurrent requests never clobber each other.
        const updates: Record<string, unknown> = {
            totalTokensThisWeek: FieldValue.increment(totalTokens),
            lastUpdated: Timestamp.now()
        };
        if (action === 'agent_chat') {
            updates.agentCallsThisWeek = FieldValue.increment(1);
        } else if (action === 'receipt_scan') {
            updates.receiptScansThisWeek = FieldValue.increment(1);
        } else if (action === 'voice_transcription') {
            updates.voiceTranscriptionsThisWeek = FieldValue.increment(1);
        }
        await summaryRef.update(updates);
    }

    // 3. Update daily project-wide governance circuit breaker counters
    try {
        const todayKey = new Date().toISOString().split('T')[0];
        const govRef = adminDb.collection('system').doc('ai_governance');
        const govDoc = await govRef.get();
        const govData = govDoc.data();
        if (!govData || govData.dateKey !== todayKey) {
            await govRef.set({
                dateKey: todayKey,
                totalTokensToday: totalTokens,
                lastUpdated: Timestamp.now()
            });
        } else {
            await govRef.update({
                totalTokensToday: FieldValue.increment(totalTokens),
                lastUpdated: Timestamp.now()
            });
        }
    } catch (err) {
        console.warn('[Usage] Non-blocking governance recording warning:', err);
    }
}

// -----------------------------------------------------------------------------
// USAGE LIMIT CHECK
// -----------------------------------------------------------------------------

/**
 * @purpose Checks whether the user is within their weekly usage limits and verifies global daily circuit breaker.
 */
export async function checkUsageLimits(
    userId: string,
    action: UsageAction
): Promise<UsageLimitResult> {
    // Always allow if enforcement is disabled
    if (!isUsageLimitsEnforced()) {
        return { allowed: true };
    }

    // 1. Check Global Project Daily Circuit Breaker (Owner Protection)
    try {
        const todayKey = new Date().toISOString().split('T')[0];
        const govRef = adminDb.collection('system').doc('ai_governance');
        const govDoc = await govRef.get();
        const govData = govDoc.data();
        if (govData && govData.dateKey === todayKey && (govData.totalTokensToday || 0) >= DAILY_PROJECT_TOKEN_CAP) {
            await publishSecurityAlert({
                alertType: 'ALERT_PROJECT_CIRCUIT_BREAKER',
                timestamp: new Date().toISOString(),
                userId,
                severity: 'CRITICAL',
                details: {
                    dateKey: todayKey,
                    totalTokensToday: govData.totalTokensToday,
                    cap: DAILY_PROJECT_TOKEN_CAP
                }
            });
            return {
                allowed: false,
                reason: 'AI Co-Pilot is temporarily paused at the platform safety limit. Usage resets at midnight UTC.'
            };
        }
    } catch (err) {
        console.warn('[Usage] Non-blocking project governance check warning:', err);
    }

    const weekKey = getCurrentWeekKey();
    const summaryRef = adminDb
        .collection('users').doc(userId)
        .collection('usage_summary').doc('current');

    const summaryDoc = await summaryRef.get();
    const summary = summaryDoc.data() as UsageSummary | undefined;

    // No usage yet this week — always allowed
    if (!summary || summary.weekKey !== weekKey) {
        return { allowed: true };
    }

    // Check token limit
    if (summary.totalTokensThisWeek >= WEEKLY_TOKEN_LIMIT) {
        await publishSecurityAlert({
            alertType: 'ALERT_USER_QUOTA_EXHAUSTED',
            timestamp: new Date().toISOString(),
            userId,
            severity: 'WARNING',
            details: {
                totalTokensThisWeek: summary.totalTokensThisWeek,
                weeklyLimit: WEEKLY_TOKEN_LIMIT
            }
        });

        return {
            allowed: false,
            reason: `You've reached your weekly token limit (${WEEKLY_TOKEN_LIMIT.toLocaleString()} tokens). Resets every Monday.`,
            currentUsage: summary
        };
    }

    // Check action-specific limits
    if (action === 'agent_chat' && summary.agentCallsThisWeek >= WEEKLY_AGENT_CALL_LIMIT) {
        await publishSecurityAlert({
            alertType: 'ALERT_USER_QUOTA_EXHAUSTED',
            timestamp: new Date().toISOString(),
            userId,
            severity: 'WARNING',
            details: {
                agentCallsThisWeek: summary.agentCallsThisWeek,
                weeklyLimit: WEEKLY_AGENT_CALL_LIMIT
            }
        });

        return {
            allowed: false,
            reason: `You've reached your weekly agent interaction limit (${WEEKLY_AGENT_CALL_LIMIT} calls). Resets every Monday.`,
            currentUsage: summary
        };
    }

    if (action === 'receipt_scan' && summary.receiptScansThisWeek >= WEEKLY_RECEIPT_SCAN_LIMIT) {
        await publishSecurityAlert({
            alertType: 'ALERT_USER_QUOTA_EXHAUSTED',
            timestamp: new Date().toISOString(),
            userId,
            severity: 'WARNING',
            details: {
                receiptScansThisWeek: summary.receiptScansThisWeek,
                weeklyLimit: WEEKLY_RECEIPT_SCAN_LIMIT
            }
        });

        return {
            allowed: false,
            reason: `You've reached your weekly receipt scan limit (${WEEKLY_RECEIPT_SCAN_LIMIT} scans). Resets every Monday.`,
            currentUsage: summary
        };
    }

    if (action === 'voice_transcription' && (summary.voiceTranscriptionsThisWeek ?? 0) >= WEEKLY_VOICE_TRANSCRIPTION_LIMIT) {
        await publishSecurityAlert({
            alertType: 'ALERT_USER_QUOTA_EXHAUSTED',
            timestamp: new Date().toISOString(),
            userId,
            severity: 'WARNING',
            details: {
                voiceTranscriptionsThisWeek: summary.voiceTranscriptionsThisWeek ?? 0,
                weeklyLimit: WEEKLY_VOICE_TRANSCRIPTION_LIMIT
            }
        });

        return {
            allowed: false,
            reason: `You've reached your weekly voice transcription limit (${WEEKLY_VOICE_TRANSCRIPTION_LIMIT} transcriptions). Resets every Monday.`,
            currentUsage: summary
        };
    }

    return { allowed: true, currentUsage: summary };
}

// -----------------------------------------------------------------------------
// GET USAGE FOR DISPLAY
// -----------------------------------------------------------------------------

/**
 * @purpose Retrieves the current week's usage summary for displaying in user settings or UI cards.
 */
export async function getUserUsageSummary(userId: string): Promise<UsageSummary> {
    const weekKey = getCurrentWeekKey();
    const summaryRef = adminDb
        .collection('users').doc(userId)
        .collection('usage_summary').doc('current');

    const summaryDoc = await summaryRef.get();
    const summary = summaryDoc.data() as UsageSummary | undefined;

    if (!summary || summary.weekKey !== weekKey) {
        return {
            weekKey,
            totalTokensThisWeek: 0,
            agentCallsThisWeek: 0,
            receiptScansThisWeek: 0,
            voiceTranscriptionsThisWeek: 0,
            lastUpdated: Timestamp.now()
        };
    }

    return summary;
}
