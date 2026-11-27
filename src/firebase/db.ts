/**
 * @purpose Firebase Firestore Data Layer Facade and Re-export Barrel.
 *          Unifies modular domain services (accounts, categories, transactions, contacts, debts, investments, users)
 *          behind a consolidated interface for backward-compatible consumption.
 *
 * @primitive FirestoreDataLayer (Domain: EXP)
 *
 * @whyNot Monolithic db.ts: Breaking database operations into cohesive domain modules maintains single-responsibility
 *         while this facade prevents breakages across existing application imports.
 */

export * from './helpers';
export * from './accounts';
export * from './categories';
export * from './transactions';
export * from './contacts';
export * from './debts';
export * from './investments';
export * from './subscriptionPools';
export * from './users';

export {
    isDebtRepaymentTransaction,
    calculateDebtSettlementEdit,
    calculateContactBalanceAfterPaymentEdit,
    hydrateTransactionData,
    getTransactionAccountDeltas
} from './helpers';

export {
    prepareDebtPaymentRecordInTx,
    applyDebtPaymentRecordInTx,
    prepareDebtPaymentReversalInTx,
    applyDebtPaymentReversalInTx,
    prepareDebtPaymentUpdateInTx,
    applyDebtPaymentUpdateInTx
} from './debtSettlements';
export type {
    PreparedDebtPaymentRecord,
    PreparedDebtSettlementReversal,
    PreparedDebtSettlementUpdate
} from './debtSettlements';

export {
    prepareInvestmentReversalInTx,
    applyInvestmentReversalInTx
} from './investments';
export type {
    InvestmentLogMutationResult,
    PreparedInvestmentReversal
} from './investments';
