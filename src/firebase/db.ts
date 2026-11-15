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
    calculateContactBalanceAfterPaymentEdit
} from './helpers';

export {
    prepareDebtPaymentReversalInTx,
    applyDebtPaymentReversalInTx,
    prepareDebtPaymentUpdateInTx,
    applyDebtPaymentUpdateInTx
} from './debtSettlements';
export type {
    PreparedDebtSettlementReversal,
    PreparedDebtSettlementUpdate
} from './debtSettlements';
