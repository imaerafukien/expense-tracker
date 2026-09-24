/**
 * Entitlements & Freemium Policy Engine
 * 
 * SWE Architectural Rationale:
 * Decouples "Plans" (Free, Pro) from "Entitlements" (feature limits, quotas).
 * This allows adding new tiers, modifying limits, or granting promotional quotas
 * without modifying any UI components or scanner logic.
 */

export type SubscriptionTier = 'free' | 'pro';

export interface UserEntitlements {
    tier: SubscriptionTier;
    maxStoredReceipts: number;
    maxWeeklyScans: number;
    maxWeeklyCopilotCalls: number;
    canAutoPurge: boolean;
    maxFileSizeBytes: number;
}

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
 * Returns the effective entitlements for a user based on their tier.
 * Defaults safely to 'free' if no tier or an invalid tier is provided.
 */
export function getUserEntitlements(tier?: string | null): UserEntitlements {
    if (tier === 'pro') {
        return TIER_ENTITLEMENTS.pro;
    }
    return TIER_ENTITLEMENTS.free;
}
