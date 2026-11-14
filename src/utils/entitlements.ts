/**
 * @purpose Entitlements and Freemium Policy Engine.
 *          Decouples subscription tiers from feature limits, quotas, and storage allowances,
 *          providing deterministic access enforcement without tight coupling to UI components.
 *
 * @primitive UserEntitlements (Domain: EXP)
 *
 * @invariant Tiers default safely to 'free' when unspecified or unrecognized.
 *
 * @sideEffects Pure deterministic rule mapping; zero side effects.
 *
 * @whyNot Hardcoded checks in UI: Decoupling limits into a centralized policy table allows adding tiers
 *         or promotional quotas without modifying component rendering or OCR scanners.
 */

/**
 * @purpose Supported subscription billing tiers ('free' or 'pro').
 */
export type SubscriptionTier = 'free' | 'pro';

/**
 * @purpose Feature allowance and storage quota limits assigned to a user subscription tier.
 */
export interface UserEntitlements {
    tier: SubscriptionTier;
    maxStoredReceipts: number;
    maxWeeklyScans: number;
    maxWeeklyCopilotCalls: number;
    canAutoPurge: boolean;
    maxFileSizeBytes: number;
}

/**
 * @purpose Canonical policy table defining quota limits per subscription tier.
 */
export const TIER_ENTITLEMENTS: Record<SubscriptionTier, UserEntitlements> = {
    free: {
        tier: 'free',
        maxStoredReceipts: 50,
        maxWeeklyScans: 30,
        maxWeeklyCopilotCalls: 100,
        canAutoPurge: true,
        maxFileSizeBytes: 2.5 * 1024 * 1024 // 2.5MB
    },
    pro: {
        tier: 'pro',
        maxStoredReceipts: 2000,
        maxWeeklyScans: 250,
        maxWeeklyCopilotCalls: 1000,
        canAutoPurge: false, // Pro users don't need to auto-purge
        maxFileSizeBytes: 2.5 * 1024 * 1024 // 2.5MB (aligned with Cloud Storage rules)
    }
};

/**
 * @purpose Returns the effective entitlements for a user based on their subscription tier, safely defaulting to free.
 *
 * @param tier Optional tier identifier.
 * @returns Resolved UserEntitlements object.
 */
export function getUserEntitlements(tier?: string | null): UserEntitlements {
    if (tier === 'pro') {
        return TIER_ENTITLEMENTS.pro;
    }
    return TIER_ENTITLEMENTS.free;
}
