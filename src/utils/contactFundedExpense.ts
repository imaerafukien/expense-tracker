/**
 * @purpose Deep pure domain module for contact-funded expenses ("Paid by Someone", AGE-65 / #82).
 *          Provides contact option ID codec, display/note formatters, predicates, and atomic update/flip
 *          reconciliation planning between owned leaf accounts and counterparty Accounts Payable debts.
 *
 * @primitive ContactFundedExpense (Domain: EXP)
 *
 * @invariant 1. Contact-funded expenses omit `accountId`, `debtType`, `contactId`, and `contactName` on the
 *               Transaction and store `paidByContactId`, `paidByContactName`, `debtRecordId`, and `account: 'Paid by <Name>'`.
 * @invariant 2. Nested `isReceivable` splits/items are strictly forbidden on contact-funded expenses.
 * @invariant 3. Once `linkedDebt.amountSettled > 0.001`, changing `type`, flipping to an Account, swapping
 *               `paidByContactId`, or reducing `amount < amountSettled - 0.005` is blocked.
 *
 * @sideEffects Pure deterministic transformations; zero DOM, network, or database mutations.
 *
 * @whyNot Scattering contact-funded checks across modal/Firestore/MCP files: Centralizing codec, predicates,
 *         and reconciliation planning behind one deep module guarantees identical invariants across UI,
 *         Firestore persistence, and unit tests.
 */

import type { DebtRecord, DebtStatus } from '../types/accounting';
import type { Transaction } from '../firebase/transactions';

/**
 * @purpose Prefix distinguishing contact-funded A/P options from owned leaf account IDs in Account Comboboxes.
 */
export const PAID_BY_CONTACT_OPTION_PREFIX = 'contact:' as const;

/**
 * @purpose Round a financial amount to 2 decimal places (cent precision) avoiding floating-point drift.
 */
const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * @purpose Encodes a contact document ID into an Account Combobox option ID (`contact:<id>`).
 */
export function formatPaidByContactOptionId(contactId: string): string {
    return `${PAID_BY_CONTACT_OPTION_PREFIX}${contactId.trim()}`;
}

/**
 * @purpose Decodes an Account Combobox option ID into a contact document ID, returning null for owned accounts or empty IDs.
 */
export function parsePaidByContactOptionId(optionId?: string | null): string | null {
    if (!optionId || !optionId.startsWith(PAID_BY_CONTACT_OPTION_PREFIX)) {
        return null;
    }
    const id = optionId.slice(PAID_BY_CONTACT_OPTION_PREFIX.length).trim();
    return id.length > 0 ? id : null;
}

/**
 * @purpose Formats the canonical display label for a contact-funded expense's `account` field (`Paid by <Name>`).
 */
export function formatPaidByAccountLabel(contactName?: string | null): string {
    const trimmed = (contactName || '').trim();
    return `Paid by ${trimmed || 'Contact'}`;
}

/**
 * @purpose Normalizes inline contact creation input in the Expense Account Combobox by stripping any leading "Paid by" prefix and collapsing whitespace.
 */
export function normalizeInlinePaidByContactName(rawInput: string): string {
    return rawInput
        .trim()
        .replace(/^paid\s+by(?:\s+|$)/i, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * @purpose Predicate identifying whether a transaction is a contact-funded operating expense.
 */
export function isContactFundedExpense(
    tx?: Partial<Pick<Transaction, 'type' | 'paidByContactId'>> | null
): boolean {
    if (!tx) return false;
    return tx.type === 'expense' && Boolean(tx.paidByContactId && tx.paidByContactId.trim().length > 0);
}

/**
 * @purpose Predicate identifying whether a DebtRecord is a system-linked payable created by a contact-funded expense.
 */
export function isContactFundedExpenseDebt(
    debt?: Partial<Pick<DebtRecord, 'isExpensePaidByContact'>> | null
): boolean {
    return Boolean(debt && debt.isExpensePaidByContact === true);
}

/**
 * @purpose Formats human-readable notes for the payable DebtRecord linked to a contact-funded expense.
 */
export function formatContactFundedDebtNotes(
    tx: Pick<Transaction, 'category' | 'merchant' | 'transactionDetails' | 'note'>,
    contactName: string
): string {
    const parts: string[] = [];
    const detail = (tx.transactionDetails || '').trim();
    const merchant = (tx.merchant || '').trim();
    const category = (tx.category || '').trim();
    const note = (tx.note || '').trim();

    if (category) parts.push(category);
    if (merchant) parts.push(merchant);
    if (detail) parts.push(detail);
    else if (note) parts.push(note);

    const summary = parts.length > 0 ? parts.join(' • ') : 'Expense';
    const cleanContact = contactName.trim() || 'Contact';
    return `Paid by ${cleanContact}: ${summary}`;
}

/**
 * @purpose Structured atomic reconciliation plan emitted by `planContactFundedExpenseUpdate` for Firestore `updateTransaction`.
 */
export interface ContactFundedUpdatePlan {
    mode: 'noop' | 'stay_contact_funded' | 'flip_account_to_contact' | 'flip_contact_to_account';
    debtAction: 'none' | 'create' | 'update' | 'delete';
    debtUpdates?: {
        contactId: string;
        contactName: string;
        amount: number;
        remainingAmount: number;
        status: DebtStatus;
        category?: string;
        categoryId?: string;
        date?: Date;
        notes?: string;
    };
    debtCreatePayload?: {
        userId: string;
        contactId: string;
        contactName: string;
        transactionId: string;
        isExpensePaidByContact: true;
        type: 'payable';
        amount: number;
        amountSettled: number;
        remainingAmount: number;
        status: 'pending';
        category?: string;
        categoryId?: string;
        date?: Date;
        notes: string;
    };
    contactDeltas: Record<string, number>;
    deleteAccountIdField: boolean;
    deletePaidByFields: boolean;
    deleteDebtRecordIdField: boolean;
}

/**
 * @purpose Input contract for planning an atomic contact-funded expense update or Account <-> Contact flip.
 */
export interface PlanContactFundedExpenseUpdateInput {
    oldTx: Transaction;
    updates: Partial<Transaction>;
    newType: Transaction['type'];
    newAmount: number;
    nextPaidByContactId?: string;
    resolvedPaidByContactName?: string;
    linkedDebt?: DebtRecord | null;
}

/**
 * @purpose Accumulates a non-zero cent-rounded balance delta for a contact ID in a delta map.
 */
function addContactDelta(deltas: Record<string, number>, contactId: string | undefined, delta: number): void {
    if (!contactId) return;
    const next = round2((deltas[contactId] || 0) + delta);
    if (Math.abs(next) <= 0.0001) {
        delete deltas[contactId];
    } else {
        deltas[contactId] = next;
    }
}

/**
 * @purpose Pure reconciliation planner for editing a contact-funded expense or flipping between an owned Account and a Contact.
 *
 * @primitive ContactFundedUpdatePlan (Domain: EXP)
 * @invariant 1. Throws on nested `isReceivable` splits/items or non-expense `nextPaidByContactId`.
 * @invariant 2. Throws on settled (`amountSettled > 0.001`) type change, Account flip, contact swap, or `newAmount < amountSettled - 0.005`.
 * @invariant 3. Produces cent-rounded net `contactDeltas` matching `remainingAmount = max(0, round2(newAmount - amountSettled))`.
 * @sideEffects Throws descriptive Error on invariant violations; otherwise pure.
 */
export function planContactFundedExpenseUpdate(
    input: PlanContactFundedExpenseUpdateInput
): ContactFundedUpdatePlan {
    const {
        oldTx,
        updates,
        newType,
        newAmount,
        nextPaidByContactId,
        resolvedPaidByContactName,
        linkedDebt,
    } = input;

    const wasContactFunded = isContactFundedExpense(oldTx);
    const hasNextContact = Boolean(nextPaidByContactId && nextPaidByContactId.trim().length > 0);
    const isNextContactFunded = newType === 'expense' && hasNextContact;

    const effectiveSplits = 'categorySplits' in updates ? updates.categorySplits : oldTx.categorySplits;
    const effectiveItems = 'itemizedBreakdown' in updates ? updates.itemizedBreakdown : oldTx.itemizedBreakdown;

    const amountSettled = round2(linkedDebt?.amountSettled || 0);
    const hasSettlements = amountSettled > 0.001;

    // Guard: non-expense type cannot keep paidByContactId
    if (hasNextContact && newType !== 'expense') {
        if (wasContactFunded && hasSettlements) {
            throw new Error(
                'Cannot change the transaction type of a contact-funded expense that has recorded settlements. Revert its settlement payments in Debt Tracker first.'
            );
        }
        throw new Error('Contact-funded ("Paid by Someone") transactions are only supported for Expense transactions.');
    }

    // Guard: nested isReceivable splits/items are disallowed on contact-funded expenses
    if (isNextContactFunded) {
        const hasReceivableSplit = Array.isArray(effectiveSplits) && effectiveSplits.some(s => Boolean(s.isReceivable));
        const hasReceivableItem = Array.isArray(effectiveItems) && effectiveItems.some(i => Boolean(i.isReceivable));
        if (hasReceivableSplit || hasReceivableItem) {
            throw new Error(
                'Contact-funded ("Paid by Someone") expenses cannot include nested "Paid for someone" receivable splits.'
            );
        }
    }

    const contactDeltas: Record<string, number> = {};

    // Case 1: Neither old nor new is contact-funded
    if (!wasContactFunded && !isNextContactFunded) {
        return {
            mode: 'noop',
            debtAction: 'none',
            contactDeltas,
            deleteAccountIdField: false,
            deletePaidByFields: false,
            deleteDebtRecordIdField: false,
        };
    }

    const nextCategory = 'category' in updates && updates.category !== undefined ? updates.category : oldTx.category;
    const nextCategoryId = 'categoryId' in updates ? updates.categoryId : oldTx.categoryId;
    const nextMerchant = 'merchant' in updates ? updates.merchant : oldTx.merchant;
    const nextDetails = 'transactionDetails' in updates ? updates.transactionDetails : oldTx.transactionDetails;
    const nextNote = 'note' in updates ? updates.note : oldTx.note;
    const nextDate = 'date' in updates && updates.date !== undefined ? updates.date : oldTx.date;

    // Case 2: Stay contact-funded
    if (wasContactFunded && isNextContactFunded) {
        const oldContactId = linkedDebt?.contactId || oldTx.paidByContactId!;
        const targetContactId = nextPaidByContactId!;
        const targetContactName = (
            resolvedPaidByContactName ||
            ('paidByContactName' in updates ? updates.paidByContactName : undefined) ||
            oldTx.paidByContactName ||
            linkedDebt?.contactName ||
            'Contact'
        ).trim();

        const isContactSwapped = targetContactId !== oldContactId;

        if (hasSettlements) {
            if (isContactSwapped) {
                throw new Error(
                    'Cannot change who paid for this expense because settlements have already been recorded. Revert the settlement payments in Debt Tracker first.'
                );
            }
            if (newAmount < amountSettled - 0.005) {
                throw new Error(
                    `Expense amount cannot be less than the already settled amount (${amountSettled.toFixed(2)}).`
                );
            }
        }

        const oldDebtAmount = round2(linkedDebt ? linkedDebt.amount : oldTx.amount);
        const roundedNewAmount = round2(newAmount);
        const remainingAmount = Math.max(0, round2(roundedNewAmount - amountSettled));
        const status: DebtStatus = amountSettled <= 0.005
            ? 'pending'
            : remainingAmount <= 0.005
                ? 'settled'
                : 'partial';

        if (isContactSwapped) {
            // Unsettled swap: credit old contact back (+oldDebtAmount), debit new contact (-roundedNewAmount)
            addContactDelta(contactDeltas, oldContactId, oldDebtAmount);
            addContactDelta(contactDeltas, targetContactId, -roundedNewAmount);
        } else {
            // Same contact: payable increases when newAmount > oldDebtAmount => contact balance decreases
            const diff = round2(oldDebtAmount - roundedNewAmount);
            addContactDelta(contactDeltas, targetContactId, diff);
        }

        const notes = formatContactFundedDebtNotes(
            { category: nextCategory, merchant: nextMerchant, transactionDetails: nextDetails, note: nextNote },
            targetContactName
        );

        return {
            mode: 'stay_contact_funded',
            debtAction: linkedDebt ? 'update' : 'create',
            debtUpdates: linkedDebt ? {
                contactId: targetContactId,
                contactName: targetContactName,
                amount: roundedNewAmount,
                remainingAmount,
                status,
                category: nextCategory,
                categoryId: nextCategoryId,
                date: nextDate,
                notes,
            } : undefined,
            debtCreatePayload: !linkedDebt ? {
                userId: oldTx.userId,
                contactId: targetContactId,
                contactName: targetContactName,
                transactionId: oldTx.id || '',
                isExpensePaidByContact: true,
                type: 'payable',
                amount: roundedNewAmount,
                amountSettled: 0,
                remainingAmount: roundedNewAmount,
                status: 'pending',
                category: nextCategory,
                categoryId: nextCategoryId,
                date: nextDate,
                notes,
            } : undefined,
            contactDeltas,
            deleteAccountIdField: Boolean(oldTx.accountId),
            deletePaidByFields: false,
            deleteDebtRecordIdField: false,
        };
    }

    // Case 3: Flip Contact -> Account (or non-expense type)
    if (wasContactFunded && !isNextContactFunded) {
        if (hasSettlements) {
            if (newType !== 'expense') {
                throw new Error(
                    'Cannot change the transaction type of a contact-funded expense that has recorded settlements. Revert its settlement payments in Debt Tracker first.'
                );
            }
            throw new Error(
                'Cannot switch a settled contact-funded expense back to an owned account. Revert its settlement payments in Debt Tracker first.'
            );
        }

        const oldContactId = linkedDebt?.contactId || oldTx.paidByContactId;
        const oldDebtAmount = round2(linkedDebt ? linkedDebt.amount : oldTx.amount);
        addContactDelta(contactDeltas, oldContactId, oldDebtAmount);

        return {
            mode: 'flip_contact_to_account',
            debtAction: linkedDebt || oldTx.debtRecordId ? 'delete' : 'none',
            contactDeltas,
            deleteAccountIdField: false,
            deletePaidByFields: true,
            deleteDebtRecordIdField: true,
        };
    }

    // Case 4: Flip Account -> Contact
    const targetContactId = nextPaidByContactId!;
    const targetContactName = (
        resolvedPaidByContactName ||
        ('paidByContactName' in updates ? updates.paidByContactName : undefined) ||
        'Contact'
    ).trim();
    const roundedNewAmount = round2(newAmount);
    addContactDelta(contactDeltas, targetContactId, -roundedNewAmount);

    const notes = formatContactFundedDebtNotes(
        { category: nextCategory, merchant: nextMerchant, transactionDetails: nextDetails, note: nextNote },
        targetContactName
    );

    return {
        mode: 'flip_account_to_contact',
        debtAction: 'create',
        debtCreatePayload: {
            userId: oldTx.userId,
            contactId: targetContactId,
            contactName: targetContactName,
            transactionId: oldTx.id || '',
            isExpensePaidByContact: true,
            type: 'payable',
            amount: roundedNewAmount,
            amountSettled: 0,
            remainingAmount: roundedNewAmount,
            status: 'pending',
            category: nextCategory,
            categoryId: nextCategoryId,
            date: nextDate,
            notes,
        },
        contactDeltas,
        deleteAccountIdField: true,
        deletePaidByFields: false,
        deleteDebtRecordIdField: false,
    };
}
