/**
 * @purpose Thin Re-Export Barrel for the Deep Investment Event Lifecycle, Math, and Projection Engine (AGE-62).
 *          Preserves 100% backwards-compatible import parity for all 44 public investment ledger symbols
 *          without holding local implementations or circular imports.
 *
 * @primitive InvestmentLedgerBarrel (Domain: EXP)
 *
 * @invariant 1. Pure re-export facade only; zero local declarations or runtime side effects.
 * @invariant 2. Re-exports the exact 24 runtime values and 20 TypeScript types across L2/L3 sub-modules.
 *
 * @sideEffects None (compile-time and static ES module re-exports only).
 *
 * @whyNot Monolithic investmentLedger.ts: Decomposing into L2 investmentMath, L3 investmentLifecyclePlans,
 *         and L3 investmentProjections eliminates circular imports with validators.ts and transferFeeLedger.ts
 *         while keeping all external callers untouched.
 */

export {
    DEFAULT_INVESTMENT_FEE_CATEGORY,
    RESERVED_NON_OPERATING_CATEGORIES,
    MAX_INVESTMENT_AMOUNT,
    MAX_INVESTMENT_QUANTITY,
    roundCurrency2,
    roundQuantity8,
    formatQuantity8,
    computeImpliedUnitPrice,
    classifyInvestmentLogLinkage,
    isInvestmentLinkedTransaction,
    isInvestmentProtectedTransaction,
    formatInvestmentTransactionDetails,
    resolveInvestmentFeeCategory,
    validateInvestmentLogInput
} from './investmentMath.ts';

export type {
    RawInvestmentLogInput,
    InvestmentLogValidationContext,
    SanitizedInvestmentLogInput
} from './investmentMath.ts';

export {
    planInvestmentLogCreate,
    planInvestmentLogEdit,
    planInvestmentLogDelete,
    planInvestmentHoldingDeleteGuard,
    assertSafeInvestmentTransactionUpdate
} from './investmentLifecyclePlans.ts';

export type {
    PlannedLedgerTransaction,
    PlannedHoldingUpdate,
    PlannedAccountDelta,
    PlannedTransactionMutation,
    InvestmentHoldingDelta,
    InvestmentAccountDelta,
    CreateInvestmentPlanIds,
    InvestmentLogCreatePlan,
    PlanInvestmentLogEditOptions,
    InvestmentLogEditPlan,
    PlanInvestmentLogDeleteOptions,
    InvestmentLogDeletePlan
} from './investmentLifecyclePlans.ts';

export {
    findLatestValueAffectingLogId,
    projectInvestmentHistory,
    formatInvestmentLogNetPreview,
    summarizeInvestmentHistory,
    buildInvestmentDeleteConfirmation
} from './investmentProjections.ts';

export type {
    InvestmentHistoryFilters,
    ProjectedInvestmentHistoryItem,
    InvestmentLogNetPreview,
    InvestmentHistorySummary,
    InvestmentDeleteConfirmationModel
} from './investmentProjections.ts';
