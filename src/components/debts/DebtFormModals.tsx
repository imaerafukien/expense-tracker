/**
 * @purpose Debt record form modals for the Debt Tracker: Record Debt, Settle Payment, and Edit Debt.
 *          Each modal is a self-contained deep module that owns its open state, form state, validation,
 *          and Firestore mutation, exposing only a tiny imperative `open(...)` handle to the page.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant 1. Settlement payments can never exceed the debt's remaining balance (UI pre-check + engine guard).
 * @invariant 2. Principal amount and funding account are locked in the edit form once settlements exist.
 *
 * @sideEffects Creates, settles, and updates debt records via the debt engine (`firebase/db`).
 *
 * @whyNot Page-owned form state: lifting ~20 form fields into the page coupled every modal to the page
 *         and created a 1,500-line God component; modals now encapsulate their own form lifecycle.
 */

import React, { useState, useEffect, useMemo, useImperativeHandle } from 'react';
import { PlusCircle, Wallet, Pencil, X, AlertCircle, Lock } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useFinancialData } from '../../context/FinancialDataContext';
import { formatCurrency } from '../../utils/formatters';
import { validateDebtForm, validatePositiveAmount, validateEditDebtForm } from '../../utils/validators';
import { getLeafAccounts } from '../../utils/accountHierarchy';
import { isEscrowShortfallDebt } from '../../utils/escrowAccounting';
import { isContactFundedExpenseDebt } from '../../utils/contactFundedExpense';
import { addDebtRecord, updateDebtRecord, recordDebtPayment, type DebtRecord, type DebtType } from '../../firebase/db';
import AccountHierarchyOptions from './AccountHierarchyOptions';
import { MathNumericInput } from '../MathNumericInput';

/**
 * @purpose Optional pre-fill applied when opening the Record Debt modal (e.g. from a contact card).
 */
export interface RecordDebtPreset {
    contactId?: string;
    type?: DebtType;
}

/**
 * @purpose Imperative handle for opening the Record Debt modal with an optional preset.
 */
export interface RecordDebtModalHandle {
    open: (preset?: RecordDebtPreset) => void;
}

/**
 * @purpose Imperative handle for opening a debt-scoped modal (Settle / Edit) for a specific record.
 */
export interface DebtRecordModalHandle {
    open: (record: DebtRecord) => void;
}

interface DebtModalProps<THandle> {
    ref: React.Ref<THandle>;
    onSaved: () => Promise<void>;
}

/**
 * @purpose Resolves the default leaf account ID (default flag → first wallet → first leaf → first account).
 */
function useDefaultLeafAccountId(): string | undefined {
    const { accounts } = useFinancialData();
    return useMemo(() => {
        const leafAccounts = getLeafAccounts(accounts);
        const acc = leafAccounts.find(a => a.isDefault) || leafAccounts.find(a => a.type === 'wallet') || leafAccounts[0] || accounts[0];
        return acc?.id;
    }, [accounts]);
}

/**
 * @purpose Remaining balance of a debt record, falling back to the principal for legacy records.
 */
const remainingOf = (record: DebtRecord): number =>
    record.remainingAmount !== undefined ? record.remainingAmount : record.amount;

/**
 * @purpose Modal for manually recording a receivable or payable against a contact, optionally linked to an account.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Form state persists across close/reopen and is only cleared after a successful save.
 *
 * @sideEffects Calls addDebtRecord (atomic debt + contact + account + transaction write).
 */
export function RecordDebtModal({ ref, onSaved }: DebtModalProps<RecordDebtModalHandle>) {
    const { user } = useAuth();
    const { contacts, accounts } = useFinancialData();
    const defaultAccountId = useDefaultLeafAccountId();
    const [isOpen, setIsOpen] = useState(false);
    const [debtError, setDebtError] = useState<string | null>(null);
    const [debtContactId, setDebtContactId] = useState('');
    const [debtType, setDebtType] = useState<'receivable' | 'payable'>('receivable');
    const [debtAmount, setDebtAmount] = useState('');
    const [debtNotes, setDebtNotes] = useState('');
    const [debtAccountId, setDebtAccountId] = useState('');
    const [isSubmitting, setIsSubmitting] = useState(false);

    useImperativeHandle(ref, () => ({
        open: (preset: RecordDebtPreset = {}) => {
            if (preset.contactId !== undefined) setDebtContactId(preset.contactId);
            if (preset.type) setDebtType(preset.type);
            setIsOpen(true);
        }
    }), []);

    // Initialize default debt account when accounts load
    useEffect(() => {
        if (accounts.length > 0 && !debtAccountId && defaultAccountId) {
            setDebtAccountId(defaultAccountId);
        }
    }, [accounts, debtAccountId, defaultAccountId]);

    const close = () => { setIsOpen(false); setDebtError(null); };

    const handleCreateDebt = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) return;
        setDebtError(null);

        const targetContact = contacts.find(c => c.id === debtContactId);

        const validation = validateDebtForm({
            contactId: debtContactId,
            contactName: targetContact?.name || '',
            type: debtType,
            amount: debtAmount,
            notes: debtNotes
        });

        if (!validation.isValid || !validation.sanitizedData) {
            const firstErr = Object.values(validation.errors)[0];
            setDebtError(firstErr || 'Please enter valid debt details.');
            return;
        }

        setIsSubmitting(true);
        try {
            const clean = validation.sanitizedData;
            const chosenAccount = accounts.find(a => a.id === debtAccountId);
            await addDebtRecord({
                userId: user.uid,
                contactId: clean.contactId,
                contactName: clean.contactName,
                accountId: debtAccountId === 'unlinked' ? undefined : (debtAccountId || undefined),
                accountName: debtAccountId === 'unlinked' ? undefined : (chosenAccount?.name || undefined),
                type: clean.type,
                amount: clean.amount,
                amountSettled: 0,
                remainingAmount: clean.amount,
                status: 'pending',
                notes: clean.notes
            });

            setDebtAmount('');
            setDebtNotes('');
            setDebtError(null);
            setIsOpen(false);
            await onSaved();
        } catch (err) {
            console.error('Error adding debt record:', err);
            setDebtError('Failed to record debt. Please try again.');
        } finally {
            setIsSubmitting(false);
        }
    };

    if (!isOpen) return null;

    return (
        <div className="modal-backdrop" onClick={close}>
            <div className="modal-card" onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                    <h3><PlusCircle size={18} color="var(--accent-primary)" /> Record Debt / Receivable</h3>
                    <button className="modal-close-btn" onClick={close}><X size={18} /></button>
                </div>
                <form onSubmit={handleCreateDebt}>
                    <div className="modal-body">
                        {debtError && <div className="modal-error-banner">{debtError}</div>}
                        <div className="form-group">
                            <label>Contact *</label>
                            <select
                                value={debtContactId}
                                onChange={(e) => { setDebtContactId(e.target.value); if (debtError) setDebtError(null); }}
                                required
                            >
                                <option value="" disabled>Select a contact</option>
                                {contacts.map((c) => (
                                    <option key={c.id} value={c.id}>{c.name}</option>
                                ))}
                            </select>
                        </div>
                        <div className="form-group">
                            <label>Direction</label>
                            <select value={debtType} onChange={(e) => setDebtType(e.target.value as 'receivable' | 'payable')}>
                                <option value="receivable">They owe me (Receivable)</option>
                                <option value="payable">I owe them (Payable)</option>
                            </select>
                        </div>
                        <div className="form-group">
                            <label>Amount (PHP) *</label>
                            <MathNumericInput
                                placeholder="0.00"
                                value={debtAmount}
                                onChange={(val) => { setDebtAmount(val); if (debtError) setDebtError(null); }}
                                required
                            />
                        </div>
                        <div className="form-group">
                            <label>Linked Account / Wallet (Optional)</label>
                            <select value={debtAccountId} onChange={(e) => setDebtAccountId(e.target.value)}>
                                <option value="unlinked">Unlinked / Historical IOU (No account balance change)</option>
                                <AccountHierarchyOptions accounts={accounts} />
                            </select>
                            <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                                {debtType === 'receivable'
                                    ? 'Selecting an account will record money leaving your account to the contact.'
                                    : 'Selecting an account will record money entering your account from the contact.'}
                            </div>
                        </div>
                        <div className="form-group">
                            <label>Description / Notes</label>
                            <input
                                type="text"
                                placeholder="e.g. Dinner share, parking, loan"
                                value={debtNotes}
                                onChange={(e) => setDebtNotes(e.target.value)}
                            />
                        </div>
                    </div>
                    <div className="modal-footer">
                        <button type="button" className="btn-secondary" onClick={close}>Cancel</button>
                        <button type="submit" className="btn-primary" disabled={isSubmitting || !debtAmount}>
                            {isSubmitting ? 'Saving...' : 'Record'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}

/**
 * @purpose Modal for recording a partial or full settlement payment (collection or repayment) on a debt record.
 *
 * @primitive DebtPayment (Domain: EXP)
 *
 * @invariant Payment amount must be positive and cannot exceed the remaining balance (+0.01 tolerance).
 *
 * @sideEffects Calls recordDebtPayment (atomic debt + payment + contact + account + transaction write).
 */
export function SettleDebtModal({ ref, onSaved }: DebtModalProps<DebtRecordModalHandle>) {
    const { user } = useAuth();
    const { accounts } = useFinancialData();
    const defaultAccountId = useDefaultLeafAccountId();
    const [settlingDebt, setSettlingDebt] = useState<DebtRecord | null>(null);
    const [settleError, setSettleError] = useState<string | null>(null);
    const [paymentAmount, setPaymentAmount] = useState('');
    const [paymentAccountId, setPaymentAccountId] = useState('');
    const [paymentNote, setPaymentNote] = useState('');
    const [isSubmitting, setIsSubmitting] = useState(false);

    useImperativeHandle(ref, () => ({
        open: (record: DebtRecord) => {
            setSettlingDebt(record);
            setPaymentAmount(remainingOf(record).toString());
            setPaymentNote('');
            setSettleError(null);
        }
    }), []);

    // Initialize default payment account when accounts load
    useEffect(() => {
        if (accounts.length > 0 && !paymentAccountId && defaultAccountId) {
            setPaymentAccountId(defaultAccountId);
        }
    }, [accounts, paymentAccountId, defaultAccountId]);

    const handleConfirmSettle = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !settlingDebt) return;
        setSettleError(null);

        const amountCheck = validatePositiveAmount(paymentAmount, 'Payment amount');
        if (!amountCheck.isValid || !amountCheck.parsedAmount) {
            setSettleError(amountCheck.error || 'Please enter a valid payment amount.');
            return;
        }

        const remaining = remainingOf(settlingDebt);
        if (amountCheck.parsedAmount > remaining + 0.01) {
            setSettleError(`Payment cannot exceed remaining debt (${formatCurrency(remaining)}).`);
            return;
        }

        setIsSubmitting(true);
        try {
            const chosenAccount = accounts.find(a => a.id === paymentAccountId);
            await recordDebtPayment(user.uid, {
                debtRecordId: settlingDebt.id!,
                contactId: settlingDebt.contactId,
                amount: amountCheck.parsedAmount,
                accountId: paymentAccountId || undefined,
                accountName: chosenAccount?.name,
                note: paymentNote.trim() || undefined
            });

            setSettlingDebt(null);
            setSettleError(null);
            await onSaved();
        } catch (err) {
            console.error('Error settling debt:', err);
            const message = err instanceof Error ? err.message : 'Failed to record settlement. Please try again.';
            setSettleError(message);
        } finally {
            setIsSubmitting(false);
        }
    };

    if (!settlingDebt) return null;

    return (
        <div className="modal-backdrop" onClick={() => { setSettlingDebt(null); setSettleError(null); }}>
            <div className="modal-card" onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                    <h3>
                        <Wallet size={18} color="var(--success)" />
                        {settlingDebt.type === 'receivable' ? 'Collect Payment (Receivable)' : 'Pay Debt (Payable)'}
                    </h3>
                    <button className="modal-close-btn" onClick={() => { setSettlingDebt(null); setSettleError(null); }}><X size={18} /></button>
                </div>
                <form onSubmit={handleConfirmSettle}>
                    <div className="modal-body">
                        {settleError && <div className="modal-error-banner">{settleError}</div>}
                        <div style={{ marginBottom: '1rem', padding: '0.75rem', background: 'rgba(255,255,255,0.03)', borderRadius: '8px' }}>
                            <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>Contact</div>
                            <div style={{ fontWeight: 600, fontSize: '1rem' }}>{settlingDebt.contactName}</div>
                            <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                                Remaining: <strong>{formatCurrency(remainingOf(settlingDebt))}</strong>
                            </div>
                        </div>

                        <div className="form-group">
                            <label>Payment Amount (PHP) *</label>
                            <MathNumericInput
                                value={paymentAmount}
                                onChange={(val) => setPaymentAmount(val)}
                                required
                            />
                        </div>

                        <div className="form-group">
                            <label>
                                {settlingDebt.type === 'receivable' ? 'Deposit into Account (Optional)' : 'Pay from Account (Optional)'}
                            </label>
                            <select
                                value={paymentAccountId}
                                onChange={(e) => setPaymentAccountId(e.target.value)}
                            >
                                <option value="">Do not record bank balance change</option>
                                <AccountHierarchyOptions accounts={accounts} />
                            </select>
                            <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                                {settlingDebt.type === 'receivable'
                                    ? 'Selecting an account will automatically increment your account balance (+Balance).'
                                    : 'Selecting an account will automatically decrement your account balance (-Balance).'}
                            </div>
                        </div>

                        <div className="form-group">
                            <label>Note</label>
                            <input
                                type="text"
                                placeholder="e.g. Paid via GCash transfer"
                                value={paymentNote}
                                onChange={(e) => setPaymentNote(e.target.value)}
                            />
                        </div>
                    </div>
                    <div className="modal-footer">
                        <button type="button" className="btn-secondary" onClick={() => setSettlingDebt(null)}>Cancel</button>
                        <button type="submit" className="btn-primary" disabled={isSubmitting || !paymentAmount}>
                            {isSubmitting
                                ? 'Processing...'
                                : (settlingDebt.type === 'receivable' ? 'Confirm Collection (+Balance)' : 'Confirm Payment (-Balance)')}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}

/**
 * @purpose Modal for editing a debt record's contact, notes, due date, and (while unsettled) principal and funding account.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Principal amount and funding account inputs are disabled and omitted from the update once amountSettled > 0.005.
 *
 * @sideEffects Calls updateDebtRecord (atomic debt + contact + account + transaction rewrite).
 */
export function EditDebtModal({ ref, onSaved }: DebtModalProps<DebtRecordModalHandle>) {
    const { user } = useAuth();
    const { contacts, accounts } = useFinancialData();
    const [editingDebt, setEditingDebt] = useState<DebtRecord | null>(null);
    const [editDebtError, setEditDebtError] = useState<string | null>(null);
    const [editDebtContactId, setEditDebtContactId] = useState('');
    const [editDebtAmount, setEditDebtAmount] = useState('');
    const [editDebtAccountId, setEditDebtAccountId] = useState('');
    const [editDebtNotes, setEditDebtNotes] = useState('');
    const [editDebtDueDate, setEditDebtDueDate] = useState('');
    const [isSubmitting, setIsSubmitting] = useState(false);

    useImperativeHandle(ref, () => ({
        open: (record: DebtRecord) => {
            setEditingDebt(record);
            setEditDebtContactId(record.contactId);
            setEditDebtAmount(record.amount.toString());
            setEditDebtAccountId(record.accountId || 'unlinked');
            setEditDebtNotes(record.notes || '');
            setEditDebtDueDate(
                record.dueDate ? new Date(record.dueDate).toISOString().split('T')[0] : ''
            );
            setEditDebtError(null);
        }
    }), []);

    const close = () => { setEditingDebt(null); setEditDebtError(null); };

    const handleSaveEditDebt = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !editingDebt || !editingDebt.id) return;
        setEditDebtError(null);

        const isShortfallLocked = isEscrowShortfallDebt(editingDebt);
        const isContactExpenseLocked = isContactFundedExpenseDebt(editingDebt);
        const isSystemLocked = isShortfallLocked || isContactExpenseLocked;
        const isFinancialLocked = isSystemLocked || (editingDebt.amountSettled || 0) > 0.005;

        const validation = validateEditDebtForm({
            notes: editDebtNotes,
            dueDate: editDebtDueDate || null,
            contactId: editDebtContactId,
            amount: editDebtAmount,
            accountId: editDebtAccountId,
            isPrincipalLocked: isFinancialLocked
        });

        if (!validation.isValid || !validation.sanitizedData) {
            const firstErr = Object.values(validation.errors)[0];
            setEditDebtError(firstErr || 'Please check debt information.');
            return;
        }

        setIsSubmitting(true);
        try {
            const clean = validation.sanitizedData;
            const chosenAccount = accounts.find(a => a.id === clean.accountId);
            await updateDebtRecord(user.uid, editingDebt.id, {
                contactId: isSystemLocked ? undefined : clean.contactId,
                notes: clean.notes,
                dueDate: clean.dueDate,
                amount: isFinancialLocked ? undefined : clean.amount,
                accountId: isFinancialLocked ? undefined : clean.accountId,
                accountName: isFinancialLocked ? undefined : (chosenAccount?.name || undefined)
            });
            setEditingDebt(null);
            await onSaved();
        } catch (err: unknown) {
            console.error('Error updating debt record:', err);
            const msg = err instanceof Error ? err.message : 'Failed to update debt record.';
            setEditDebtError(msg);
        } finally {
            setIsSubmitting(false);
        }
    };

    if (!editingDebt) return null;
    const isShortfallLocked = isEscrowShortfallDebt(editingDebt);
    const isContactExpenseLocked = isContactFundedExpenseDebt(editingDebt);
    const isSystemLocked = isShortfallLocked || isContactExpenseLocked;
    const isSettlementLocked = (editingDebt.amountSettled || 0) > 0.005;
    const isFinancialLocked = isSystemLocked || isSettlementLocked;

    return (
        <div className="modal-backdrop" onClick={close}>
            <div className="modal-card" onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                    <h3><Pencil size={18} color="var(--accent-primary)" /> Edit Debt Record</h3>
                    <button className="modal-close-btn" onClick={close}><X size={18} /></button>
                </div>
                <form onSubmit={handleSaveEditDebt}>
                    <div className="modal-body">
                        {editDebtError && <div className="modal-error-banner">{editDebtError}</div>}

                        {isShortfallLocked ? (
                            <div className="modal-callout-warning">
                                <Lock size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
                                <span>
                                    System-locked subscription shortfall debt: contact, principal amount, and funding account are tied to the master subscription bill and cannot be modified here (notes and due date remain editable). Revert the master bill in Shared Pools -&gt; History or delete it in Home to undo.
                                </span>
                            </div>
                        ) : isContactExpenseLocked ? (
                            <div className="modal-callout-warning">
                                <Lock size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
                                <span>
                                    System-locked payable linked to a Home expense: contact, principal amount, and funding account cannot be modified here (notes and due date remain editable). Edit or delete the linked expense in Home instead.
                                </span>
                            </div>
                        ) : isSettlementLocked && (
                            <div className="modal-callout-warning">
                                <AlertCircle size={18} style={{ flexShrink: 0, marginTop: '2px' }} />
                                <span>
                                    Principal amount and funding account cannot be modified because {formatCurrency(editingDebt.amountSettled)} in settlement payments have already been recorded. Revert individual payments to modify principal.
                                </span>
                            </div>
                        )}

                        <div className="form-group">
                            <label>Contact *</label>
                            <select
                                value={editDebtContactId}
                                onChange={(e) => setEditDebtContactId(e.target.value)}
                                disabled={isSystemLocked}
                                required
                            >
                                {contacts.map((c) => (
                                    <option key={c.id} value={c.id}>{c.name}</option>
                                ))}
                            </select>
                            {!isSystemLocked && editDebtContactId !== editingDebt.contactId && (
                                <div style={{ fontSize: '0.75rem', color: 'var(--accent-fg)', marginTop: '4px' }}>
                                    Transferring will move the remaining balance ({formatCurrency(remainingOf(editingDebt))}) to the newly selected contact.
                                </div>
                            )}
                        </div>

                        <div className="form-group">
                            <label>Amount (PHP) *</label>
                            <MathNumericInput
                                value={editDebtAmount}
                                onChange={(val) => setEditDebtAmount(val)}
                                disabled={isFinancialLocked}
                                required
                            />
                        </div>

                        <div className="form-group">
                            <label>Linked Account / Wallet</label>
                            <select value={editDebtAccountId} onChange={(e) => setEditDebtAccountId(e.target.value)} disabled={isFinancialLocked}>
                                <option value="unlinked">Unlinked / Historical IOU (No account balance change)</option>
                                <AccountHierarchyOptions accounts={accounts} />
                            </select>
                        </div>

                        <div className="form-group">
                            <label>Description / Notes</label>
                            <input type="text" value={editDebtNotes} onChange={(e) => setEditDebtNotes(e.target.value)} />
                        </div>

                        <div className="form-group">
                            <label>Due Date (Optional)</label>
                            <input type="date" value={editDebtDueDate} onChange={(e) => setEditDebtDueDate(e.target.value)} />
                        </div>
                    </div>
                    <div className="modal-footer">
                        <button type="button" className="btn-secondary" onClick={close}>Cancel</button>
                        <button type="submit" className="btn-primary" disabled={isSubmitting}>
                            {isSubmitting ? 'Saving...' : 'Save Changes'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}
