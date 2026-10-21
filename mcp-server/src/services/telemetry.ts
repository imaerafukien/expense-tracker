import { PubSub } from '@google-cloud/pubsub';
import { GEMINI_DEFAULT_MODEL } from '../config/models.js';

// -----------------------------------------------------------------------------
// CONFIGURATION
// -----------------------------------------------------------------------------
const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT || 'meowie-accounts-b85ee';
const PUBSUB_TOPIC_NAME = process.env.PUBSUB_ALERT_TOPIC || 'expense-tracker-api-usage';
const ENABLE_PUBSUB_ALERTS = process.env.ENABLE_PUBSUB_ALERTS !== 'false';

// Lazy-initialized PubSub client
let pubsubClient: PubSub | null = null;

function getPubSub(): PubSub | null {
    if (!ENABLE_PUBSUB_ALERTS) return null;
    if (!pubsubClient) {
        try {
            pubsubClient = new PubSub({ projectId: PROJECT_ID });
        } catch (err) {
            console.warn('[Telemetry] PubSub client initialization failed; alerts will fall back to stdout:', err);
            return null;
        }
    }
    return pubsubClient;
}

// -----------------------------------------------------------------------------
// TYPES
// -----------------------------------------------------------------------------

export type AlertType =
    | 'ALERT_USER_QUOTA_EXHAUSTED'
    | 'ALERT_PROJECT_CIRCUIT_BREAKER'
    | 'ALERT_BOT_CONCURRENCY_BURST'
    | 'ALERT_PROMPT_INJECTION_PROBE'
    | 'ALERT_RATE_LIMIT_EXCEEDED'
    | 'ALERT_MALICIOUS_PAYLOAD'
    | 'ALERT_TOOL_LOOP_DETECTED';

export interface SecurityAlertEvent {
    alertType: AlertType;
    timestamp: string;
    userId: string;
    details: Record<string, unknown>;
    clientIp?: string;
    severity: 'WARNING' | 'CRITICAL';
}

export interface StructuredTurnLog {
    severity: 'INFO' | 'WARNING' | 'ERROR';
    message: string;
    userId: string;
    action: string;
    model: string;
    promptTokens: number;
    candidatesTokens: number;
    totalTokens: number;
    hops: number;
    latencyMs: number;
    estimatedCostUsd: number;
    toolCallsExecuted?: string[];
    clientIp?: string;
}

// -----------------------------------------------------------------------------
// PRICING & ESTIMATION
// -----------------------------------------------------------------------------

/**
 * Calculates estimated cost in USD based on Gemini 3.5 Flash-Lite pricing.
 * Rates: $0.30 / 1M prompt tokens, $2.50 / 1M candidate tokens.
 */
export function estimateGeminiCost(
    promptTokens: number,
    candidatesTokens: number,
    _model: string = GEMINI_DEFAULT_MODEL
): number {
    const inputCost = (promptTokens / 1_000_000) * 0.30;
    const outputCost = (candidatesTokens / 1_000_000) * 2.50;
    return Number((inputCost + outputCost).toFixed(8));
}

// -----------------------------------------------------------------------------
// OBSERVABILITY: GOOGLE CLOUD LOGGING (stdout)
// -----------------------------------------------------------------------------

/**
 * Emits a structured JSON log entry to stdout.
 * On Google Cloud Run, stdout JSON payloads are automatically ingested
 * by Google Cloud Logging and parsed into indexed queryable fields for free.
 */
export function logStructured(entry: Record<string, unknown>): void {
    const payload = {
        timestamp: new Date().toISOString(),
        ...entry
    };
    console.log(JSON.stringify(payload));
}

// -----------------------------------------------------------------------------
// ALERTING: GOOGLE CLOUD PUB/SUB (High-Signal Exhaustion & Abuse Events)
// -----------------------------------------------------------------------------

/**
 * Publishes an actionable security or quota alert event to Google Cloud Pub/Sub.
 * Non-blocking: logs any publishing error to stdout without failing client requests.
 */
export async function publishSecurityAlert(alert: SecurityAlertEvent): Promise<void> {
    // 1. Always emit to Cloud Logging with structured severity
    logStructured({
        severity: alert.severity,
        message: `[SECURITY ALERT] ${alert.alertType}`,
        alert
    });

    // 2. Dispatch to Cloud Pub/Sub if enabled
    const pubsub = getPubSub();
    if (!pubsub) {
        return;
    }

    try {
        const topic = pubsub.topic(PUBSUB_TOPIC_NAME);
        const dataBuffer = Buffer.from(JSON.stringify(alert));
        const messageId = await topic.publishMessage({
            data: dataBuffer,
            attributes: {
                alertType: alert.alertType,
                severity: alert.severity,
                userId: alert.userId
            }
        });
        logStructured({
            severity: 'DEBUG',
            message: `Alert published to Pub/Sub topic ${PUBSUB_TOPIC_NAME}`,
            messageId,
            alertType: alert.alertType
        });
    } catch (err: unknown) {
        console.error(`[Telemetry] Failed to publish alert ${alert.alertType} to Pub/Sub:`, err);
    }
}
