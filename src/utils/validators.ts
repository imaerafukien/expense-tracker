/**
 * @purpose Thin Re-Export Barrel for the EXP Validation & Draft Hydration Engine (AGE-62).
 *          Preserves 100% backwards-compatible import parity for all 45 public validation, hydration,
 *          and receipt-split guard symbols without holding local implementations or circular imports.
 *
 * @primitive ValidatorsBarrel (Domain: EXP)
 *
 * @invariant 1. Pure re-export facade only; zero local declarations or runtime side effects.
 * @invariant 2. Re-exports the exact 25 runtime values and 21 TypeScript types across L1/L4/L5 sub-modules.
 *
 * @sideEffects None (compile-time and static ES module re-exports only).
 *
 * @whyNot Monolithic validators.ts: Decomposing into L1 transactionSanitizers, L4 transactionDraftHydration,
 *         L5 receiptSplitValidation, and L5 transactionRowValidation breaks cycles while keeping external imports untouched.
 */

export {
    sanitizeText,
    validatePositiveAmount,
    validateRequiredText,
    validateDateString,
    validateOptionalEmail,
    validateTransactionForm,
    validateDebtForm,
    validateContactForm,
    validateOpeningDebtForm,
    validateEditDebtForm,
    isTransactableLeafAccount,
    findMatchingCategory
} from './transactionSanitizers.ts';

export type {
    ValidationResult,
    TransactionFormData,
    SanitizedTransactionData,
    DebtFormData,
    SanitizedDebtData,
    ContactFormData,
    SanitizedContactData,
    OpeningDebtFormData,
    SanitizedOpeningDebtData,
    EditDebtFormData,
    SanitizedEditDebtData,
    AccountRefLike,
    CategoryRefLike
} from './transactionSanitizers.ts';

export {
    buildDefaultTransactionDetails,
    syncUntouchedTransactionDetails,
    createEmptyDraftRow,
    isDraftRowUntouched,
    sanitizeDuplicateTransactionDraft,
    hydrateTransactionDraftRows,
    transitionDraftRowType,
    switchBorrowedDebtToContactExpense
} from './transactionDraftHydration.ts';

export type {
    SplitRowState,
    TransactionRow
} from './transactionDraftHydration.ts';

export {
    createInitialSplitsForRow,
    buildSplitReceivableToggleUpdates,
    resolveReceiptSaveCategories,
    resolveCopilotReceiptStaging
} from './receiptSplitValidation.ts';

export type {
    ReceiptSaveItemInput,
    ResolvedReceiptItem,
    ReceiptSaveCategoryResolution,
    CopilotReceiptItemInput,
    CopilotReceiptStagingResolution
} from './receiptSplitValidation.ts';

export {
    validateDraftRow
} from './transactionRowValidation.ts';

export type {
    DraftValidationContext
} from './transactionRowValidation.ts';
