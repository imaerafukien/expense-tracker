import { adminDb } from './firebase.js';
import { Timestamp, FieldValue } from 'firebase-admin/firestore';

// -----------------------------------------------------------------------------
// CONFIGURATION FLAGS & THRESHOLDS
// -----------------------------------------------------------------------------

/**
 * Whether to enforce usage limits. Defaults to false (unlimited) during alpha/testing.
 * When true, the server will check weekly thresholds before allowing AI calls.
 */
const ENFORCE_USAGE_LIMITS = process.env.ENFORCE_USAGE_LIMITS === 'true';

/** Weekly token limit (input + output combined). Only enforced when ENFORCE_USAGE_LIMITS=true. */
const WEEKLY_TOKEN_LIMIT = parseInt(process.env.WEEKLY_TOKEN_LIMIT || '500000', 10);

/** Weekly agent interaction limit. Only enforced when ENFORCE_USAGE_LIMITS=true. */
const WEEKLY_AGENT_CALL_LIMIT = parseInt(process.env.WEEKLY_AGENT_CALL_LIMIT || '100', 10);

/** Weekly receipt scan limit. Only enforced when ENFORCE_USAGE_LIMITS=true. */
const WEEKLY_RECEIPT_SCAN_LIMIT = parseInt(process.env.WEEKLY_RECEIPT_SCAN_LIMIT || '30', 10);

// -----------------------------------------------------------------------------
// TYPES
// -----------------------------------------------------------------------------

export type UsageAction = 'receipt_scan' | 'agent_chat';

export interface UsageLogEntry {
    timestamp: Timestamp;
    action: UsageAction;
    model: string;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    weekKey: string;
}

export interface UsageSummary {
    weekKey: string;
    totalTokensThisWeek: number;
    agentCallsThisWeek: number;
    receiptScansThisWeek: number;
    lastUpdated: Timestamp;
}

export interface UsageLimitResult {
    allowed: boolean;
    reason?: string;
    currentUsage?: UsageSummary;
}

// -----------------------------------------------------------------------------
// HELPERS
// -----------------------------------------------------------------------------

/**
 * Returns an ISO week key like "2026-W35".
 * This is used to group usage by calendar week (Monday–Sunday).
 *
 * How it works:
 * 1. Find the Thursday of the current week (ISO weeks are defined by Thursday).
 * 2. Calculate which week number that Thursday falls in.
 * 3. Format as "YYYY-WNN".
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
 * Records a usage log entry and updates the weekly summary counters.
 *
 * This is called AFTER every successful Gemini API call. It:
 * 1. Writes a detailed log entry to `users/{userId}/usage_logs` (for audit trail).
 * 2. Atomically increments the weekly summary counters in `users/{userId}/usage_summary/current`.
 *    If the week has changed, it resets the counters for the new week.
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
        }
        await summaryRef.update(updates);
    }
}

// -----------------------------------------------------------------------------
// USAGE LIMIT CHECK
// -----------------------------------------------------------------------------

/**
 * Checks whether the user is within their weekly usage limits.
 *
 * When ENFORCE_USAGE_LIMITS=false (default during alpha), this always returns { allowed: true }.
 * Usage is still tracked — it's just never blocked.
 *
 * When ENFORCE_USAGE_LIMITS=true, it reads the user's current week summary and compares
 * against the configured thresholds.
 */
export async function checkUsageLimits(
    userId: string,
    action: UsageAction
): Promise<UsageLimitResult> {
    // Always allow if enforcement is disabled (alpha/testing mode)
    if (!ENFORCE_USAGE_LIMITS) {
        return { allowed: true };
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
        return {
            allowed: false,
            reason: `You've reached your weekly token limit (${WEEKLY_TOKEN_LIMIT.toLocaleString()} tokens). Resets every Monday.`,
            currentUsage: summary
        };
    }

    // Check action-specific limits
    if (action === 'agent_chat' && summary.agentCallsThisWeek >= WEEKLY_AGENT_CALL_LIMIT) {
        return {
            allowed: false,
            reason: `You've reached your weekly agent interaction limit (${WEEKLY_AGENT_CALL_LIMIT} calls). Resets every Monday.`,
            currentUsage: summary
        };
    }

    if (action === 'receipt_scan' && summary.receiptScansThisWeek >= WEEKLY_RECEIPT_SCAN_LIMIT) {
        return {
            allowed: false,
            reason: `You've reached your weekly receipt scan limit (${WEEKLY_RECEIPT_SCAN_LIMIT} scans). Resets every Monday.`,
            currentUsage: summary
        };
    }

    return { allowed: true, currentUsage: summary };
}

// -----------------------------------------------------------------------------
// GET USAGE FOR DISPLAY
// -----------------------------------------------------------------------------

/**
 * Retrieves the current week's usage summary for displaying in the Settings page.
 * Returns zeroed-out stats if no usage exists yet.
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
            lastUpdated: Timestamp.now()
        };
    }

    return summary;
}
