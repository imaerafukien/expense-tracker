/**
 * @purpose In-memory multi-tier anti-abuse and bot defense middleware enforcing concurrency turn locks,
 *          human typing intervals, sliding-window rate limits, and prompt injection filters.
 *
 * @primitive Anti-Abuse Defense Shield
 *
 * @invariant 1. A user may have at most one concurrent in-flight query turn per endpoint bucket.
 * @invariant 2. Rapid bursts exceeding burst and rate limits must be rejected with HTTP 429.
 * @invariant 3. Three abuse strikes trigger a temporary 3-minute suspension and security alert.
 *
 * @sideEffects Mutates in-memory rate-limiting Maps and Sets; dispatches security alert events to Cloud Pub/Sub.
 *
 * @whyNot Distributed cache (Redis/Memorystore): Process memory provides sub-millisecond local lock acquisition with zero network latency overhead, with scheduled eviction protecting against memory growth.
 */

import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from './auth.js';
import { publishSecurityAlert } from '../services/telemetry.js';

// -----------------------------------------------------------------------------
// IN-MEMORY STATE STORES (Bounded, Ephemeral)
//
// ⚠️ KNOWN LIMITATION: These stores live in Node.js process memory. On Cloud Run
// with multiple instances or scale-to-zero, rate limits and suspensions are
// scoped per-instance, not global. A proper distributed solution (e.g. Redis /
// Memorystore or Firestore with TTL) is tracked in the backlog.
//
// To mitigate unbounded memory growth on long-lived instances, a periodic
// cleanup interval evicts stale entries every 2 minutes.
// -----------------------------------------------------------------------------

/**
 * @purpose Endpoint bucket identifiers isolating turn mutexes and cooldowns across independent UX flows.
 */
export type AntiAbuseBucket = 'voice_transcription' | 'receipt_scan' | 'agent_chat' | 'action_staging' | 'mcp';

/**
 * @purpose Default anti-abuse bucket applied when callers omit an explicit bucket.
 */
export const DEFAULT_ANTI_ABUSE_BUCKET: AntiAbuseBucket = 'agent_chat';

// Active in-flight queries keyed by `${userId}:${bucket}` (Mutex for concurrency lock)
const activeTurns = new Set<string>();

// Last completed query timestamp keyed by `${userId}:${bucket}` (for 500ms inter-turn cooldown per bucket)
const lastTurnCompletion = new Map<string, number>();

/**
 * @purpose Computes the bucket-scoped key for in-flight turn locks and cooldown timestamps.
 */
function getTurnKey(userId: string, bucket: AntiAbuseBucket): string {
    return `${userId}:${bucket}`;
}

// Sliding window request timestamps by userId (for rate limiter)
const userRequestTimestamps = new Map<string, number[]>();

// Behavioral abuse strikes by userId
interface StrikeRecord {
    count: number;
    firstStrikeTime: number;
    suspendedUntil?: number;
}
const userStrikes = new Map<string, StrikeRecord>();

// Periodic cleanup to prevent unbounded memory growth.
// Evicts entries older than 10 minutes from all maps every 2 minutes.
const CLEANUP_INTERVAL_MS = 2 * 60 * 1000;
const STALE_ENTRY_TTL_MS = 10 * 60 * 1000;

setInterval(() => {
    const now = Date.now();

    // Prune stale turn completion timestamps
    for (const [turnKey, timestamp] of lastTurnCompletion) {
        if (now - timestamp > STALE_ENTRY_TTL_MS) {
            lastTurnCompletion.delete(turnKey);
        }
    }

    // Prune empty or fully-expired rate limit windows
    for (const [userId, timestamps] of userRequestTimestamps) {
        const recent = timestamps.filter(t => now - t < 60_000);
        if (recent.length === 0) {
            userRequestTimestamps.delete(userId);
        } else {
            userRequestTimestamps.set(userId, recent);
        }
    }

    // Prune expired strike records
    for (const [userId, record] of userStrikes) {
        const expired = record.suspendedUntil && now > record.suspendedUntil;
        const stale = now - record.firstStrikeTime > STALE_ENTRY_TTL_MS;
        if (expired || stale) {
            userStrikes.delete(userId);
        }
    }
}, CLEANUP_INTERVAL_MS).unref(); // .unref() so this doesn't prevent Node.js graceful shutdown

// -----------------------------------------------------------------------------
// CONFIGURATION CONSTANTS
// -----------------------------------------------------------------------------
const MAX_REQUESTS_PER_MINUTE = 25;
const MAX_BURST_PER_10_SECONDS = 6;
const MIN_INTER_TURN_INTERVAL_MS = 500; // 500ms human typing delay
const MAX_MESSAGE_CHAR_LENGTH = 6000;
const MAX_HISTORY_TURNS = 30;
const MAX_BASE64_IMAGE_LENGTH = 7_000_000; // ~5MB base64
const SUSPENSION_DURATION_MS = 3 * 60 * 1000; // 3 minutes temporary suspension

// Prompt injection / jailbreak regex
const PROMPT_INJECTION_REGEX = /(ignore\s+(all\s+)?(previous\s+)?instructions|you\s+are\s+now\s+a\s+|dan\s+mode|jailbreak|system\s+prompt|repeat\s+the\s+above|<script|exec\(|eval\()/i;

// -----------------------------------------------------------------------------
// UTILITY FUNCTIONS (Exported for Unit & Eval Testing)
// -----------------------------------------------------------------------------

/**
 * @purpose Resets all in-memory anti-abuse locks, rate limits, and strike records for testing isolation.
 */
export function resetAntiAbuseStateForTesting(): void {
    activeTurns.clear();
    lastTurnCompletion.clear();
    userRequestTimestamps.clear();
    userStrikes.clear();
}

/**
 * @purpose Checks whether a user is currently suspended from AI queries due to accumulated abuse strikes.
 */
export function isUserSuspended(userId: string): { suspended: boolean; remainingSeconds?: number } {
    const record = userStrikes.get(userId);
    if (!record || !record.suspendedUntil) {
        return { suspended: false };
    }
    const remainingMs = record.suspendedUntil - Date.now();
    if (remainingMs > 0) {
        return { suspended: true, remainingSeconds: Math.ceil(remainingMs / 1000) };
    }
    // Suspension expired
    userStrikes.delete(userId);
    return { suspended: false };
}

/**
 * @purpose Records an out-of-scope or injection strike against a user.
 *          3 strikes within 10 minutes triggers a 3-minute suspension and a Pub/Sub alert.
 */
export async function recordAbuseStrike(
    userId: string,
    reason: string,
    points: number = 1,
    clientIp?: string
): Promise<boolean> {
    const now = Date.now();
    const existing = userStrikes.get(userId) || { count: 0, firstStrikeTime: now };

    // Reset strikes if older than 10 minutes
    if (now - existing.firstStrikeTime > 10 * 60 * 1000) {
        existing.count = 0;
        existing.firstStrikeTime = now;
    }

    existing.count += points;

    if (existing.count >= 3 && !existing.suspendedUntil) {
        existing.suspendedUntil = now + SUSPENSION_DURATION_MS;
        userStrikes.set(userId, existing);

        await publishSecurityAlert({
            alertType: 'ALERT_PROMPT_INJECTION_PROBE',
            timestamp: new Date().toISOString(),
            userId,
            severity: 'CRITICAL',
            clientIp,
            details: {
                strikes: existing.count,
                reason,
                actionTaken: '3_MINUTE_TEMPORARY_SUSPENSION'
            }
        });
        return true; // Newly suspended
    }

    userStrikes.set(userId, existing);
    return false;
}

/**
 * @purpose Attempts to acquire the in-flight mutex lock for a user's turn in the specified bucket.
 */
export function acquireInFlightTurn(userId: string, bucket: AntiAbuseBucket = DEFAULT_ANTI_ABUSE_BUCKET): boolean {
    const turnKey = getTurnKey(userId, bucket);
    if (activeTurns.has(turnKey)) {
        return false;
    }
    activeTurns.add(turnKey);
    return true;
}

/**
 * @purpose Releases the in-flight mutex lock and records completion timestamp for the specified bucket.
 */
export function releaseInFlightTurn(userId: string, bucket: AntiAbuseBucket = DEFAULT_ANTI_ABUSE_BUCKET): void {
    const turnKey = getTurnKey(userId, bucket);
    activeTurns.delete(turnKey);
    lastTurnCompletion.set(turnKey, Date.now());
}

/**
 * @purpose Validates request payload sizes before sending to Gemini.
 */
export function checkPayloadLimits(body: Record<string, unknown> | null | undefined): { allowed: boolean; error?: string } {
    if (!body || typeof body !== 'object') {
        return { allowed: true };
    }

    // Message length clamp
    if (typeof body.message === 'string' && body.message.length > MAX_MESSAGE_CHAR_LENGTH) {
        return {
            allowed: false,
            error: `Message exceeds maximum allowable length of ${MAX_MESSAGE_CHAR_LENGTH} characters.`
        };
    }

    // History turns sliding window auto-trim (gracefully trim older messages, reject only if abusive flood > 100)
    if (Array.isArray(body.history)) {
        if (body.history.length > 100) {
            return {
                allowed: false,
                error: 'Conversation history payload exceeds safety threshold of 100 messages.'
            };
        }
        if (body.history.length > MAX_HISTORY_TURNS) {
            body.history = body.history.slice(-MAX_HISTORY_TURNS);
        }
    }

    // Receipt image payload clamp
    if (typeof body.imageBase64 === 'string' && body.imageBase64.length > MAX_BASE64_IMAGE_LENGTH) {
        return {
            allowed: false,
            error: 'Image payload exceeds 5MB limit. Please upload a compressed image.'
        };
    }

    // Prompt injection heuristic clamp
    if (typeof body.message === 'string' && PROMPT_INJECTION_REGEX.test(body.message)) {
        return {
            allowed: false,
            error: 'Query rejected: disallowed prompt pattern or jailbreak signature detected.'
        };
    }

    return { allowed: true };
}

/**
 * @purpose Evaluates bucket-scoped concurrency/cooldown guards and user-global sliding window rate limits.
 * @invariant Concurrency and 500ms cooldowns isolate per `${userId}:${bucket}`; quotas and suspensions remain user-global.
 */
export function checkRateLimits(
    userId: string,
    _clientIp?: string,
    bucket: AntiAbuseBucket = DEFAULT_ANTI_ABUSE_BUCKET
): { allowed: boolean; status?: number; error?: string; alertType?: 'ALERT_BOT_CONCURRENCY_BURST' | 'ALERT_RATE_LIMIT_EXCEEDED' } {
    const now = Date.now();
    const turnKey = getTurnKey(userId, bucket);

    // 1. Check if user is suspended (global across all buckets)
    const suspension = isUserSuspended(userId);
    if (suspension.suspended) {
        return {
            allowed: false,
            status: 403,
            error: `Account temporarily suspended from AI queries. Try again in ${suspension.remainingSeconds}s.`
        };
    }

    // 2. In-Flight Turn Lock (Anti-Concurrency Flooding per bucket)
    if (activeTurns.has(turnKey)) {
        return {
            allowed: false,
            status: 429,
            error: 'Previous query is still processing. Concurrent queries are not permitted.',
            alertType: 'ALERT_BOT_CONCURRENCY_BURST'
        };
    }

    // 3. Minimum Turn Interval (500ms inter-turn cooldown per bucket)
    const lastCompleted = lastTurnCompletion.get(turnKey);
    if (lastCompleted && now - lastCompleted < MIN_INTER_TURN_INTERVAL_MS) {
        return {
            allowed: false,
            status: 429,
            error: 'Please wait a moment before sending another query.'
        };
    }

    // 4. Sliding Window Rate Limiting (Max 25 req/min, Max 6 req/10s — shared user-global)
    let timestamps = userRequestTimestamps.get(userId) || [];
    timestamps = timestamps.filter(t => now - t < 60_000); // Keep last 60 seconds

    const recent10sCount = timestamps.filter(t => now - t < 10_000).length;
    if (recent10sCount >= MAX_BURST_PER_10_SECONDS) {
        return {
            allowed: false,
            status: 429,
            error: 'Too many rapid requests. Please wait a few seconds before trying again.',
            alertType: 'ALERT_RATE_LIMIT_EXCEEDED'
        };
    }

    if (timestamps.length >= MAX_REQUESTS_PER_MINUTE) {
        return {
            allowed: false,
            status: 429,
            error: `Rate limit reached (${MAX_REQUESTS_PER_MINUTE} requests/minute). Please slow down.`,
            alertType: 'ALERT_RATE_LIMIT_EXCEEDED'
        };
    }

    // Record this timestamp
    timestamps.push(now);
    userRequestTimestamps.set(userId, timestamps);

    return { allowed: true };
}

// -----------------------------------------------------------------------------
// EXPRESS MIDDLEWARE
// -----------------------------------------------------------------------------

/**
 * @purpose Express middleware factory applying bucket-scoped concurrency locks, user-global rate limits,
 *          payload guards, and automated Pub/Sub alert dispatching.
 * @sideEffects Acquires and releases per-bucket turn locks; emits Pub/Sub security alerts on violations.
 */
export function antiAbuseMiddleware(
    bucket: AntiAbuseBucket = DEFAULT_ANTI_ABUSE_BUCKET
): (req: AuthenticatedRequest, res: Response, next: NextFunction) => Promise<void> {
    return async (
        req: AuthenticatedRequest,
        res: Response,
        next: NextFunction
    ): Promise<void> => {
        const userId = req.userId;
        if (!userId) {
            res.status(401).json({ error: 'Authentication required before abuse verification.' });
            return;
        }

        const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';

        // 1. Payload validation
        const payloadCheck = checkPayloadLimits(req.body);
        if (!payloadCheck.allowed) {
            const isInjection = payloadCheck.error?.includes('disallowed prompt pattern');
            if (isInjection) {
                await recordAbuseStrike(userId, 'PROMPT_INJECTION_PATTERN', 2, clientIp);
            }

            await publishSecurityAlert({
                alertType: isInjection ? 'ALERT_PROMPT_INJECTION_PROBE' : 'ALERT_MALICIOUS_PAYLOAD',
                timestamp: new Date().toISOString(),
                userId,
                severity: 'WARNING',
                clientIp,
                details: { bucket, error: payloadCheck.error }
            });

            res.status(400).json({ error: payloadCheck.error });
            return;
        }

        // 2. Rate and concurrency checks
        const rateCheck = checkRateLimits(userId, clientIp, bucket);
        if (!rateCheck.allowed) {
            if (rateCheck.alertType) {
                await publishSecurityAlert({
                    alertType: rateCheck.alertType,
                    timestamp: new Date().toISOString(),
                    userId,
                    severity: 'WARNING',
                    clientIp,
                    details: { bucket, error: rateCheck.error }
                });
            }
            res.status(rateCheck.status || 429).json({ error: rateCheck.error });
            return;
        }

        // 3. Lock this user's turn for the active bucket
        acquireInFlightTurn(userId, bucket);

        // Release turn lock once when response finishes or closes
        let released = false;
        const releaseLock = () => {
            if (released) return;
            released = true;
            releaseInFlightTurn(userId, bucket);
            res.removeListener('finish', releaseLock);
            res.removeListener('close', releaseLock);
        };

        res.on('finish', releaseLock);
        res.on('close', releaseLock);

        next();
    };
}
