/**
 * @purpose Imperative modal suite for managing shared subscription escrow pools and member balances:
 *          PoolFormModal (create/edit pool & member seats), EscrowDepositModal (advance member deposits with runway presets),
 *          PayPoolBillModal (master bill drawdown with shortfall preview), and EscrowRefundModal (early exit refunds).
 *
 * @primitive SubscriptionEscrow (Domain: EXP)
 *
 * @invariant 1. Account selectors reuse AccountHierarchyOptions and pre-select pool.defaultAccountId falling back
 *              to the user's global isDefault leaf account. Parent group headers are strictly disabled.
 * @invariant 2. Advance deposits create Unearned Revenue transactions without generating operating income.
 * @invariant 3. Master bill drawdowns auto-create shortfall Accounts Receivable DebtRecords for underfunded seats.
 *
 * @sideEffects Commits Firestore mutations to `subscription_pools`, `escrow_entries`, `transactions`, `debt_records`,
 *              `accounts`, and `contacts` collections.
 */

import { useState, useImperativeHandle, useMemo, useEffect, useId, useCallback, type Ref, type ReactNode } from 'react';
import { X, Trash2, AlertCircle } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useFinancialData } from '../../context/FinancialDataContext';
import { formatCurrency } from '../../utils/formatters';
import type { SubscriptionPool, EscrowMember } from '../../types/accounting';
import { addCategory } from '../../firebase/db';
import {
    createSubscriptionPool,
    updateSubscriptionPool,
    recordEscrowDeposit,
    paySubscriptionPoolBill,
    refundEscrowMember
} from '../../firebase/subscriptionPools';
import {
    resolveDefaultPoolLeafAccountId,
    calculateMasterBillDrawdown,
    formatBillPaidFeedback,
    buildPoolExpenseCategoryOptions,
    resolvePoolCategorySelection,
    validatePoolBillCategorySelection,
    isReservedPoolBillCategory,
    getActiveSubscriptionPools,
    resolveInitialModalPool,
    formatLocalDateInputValue,
    type BillPaidFeedback,
    type PoolCategoryHydrationResult
} from '../../utils/escrowAccounting';
import { evaluateMathExpression, resolveNumericDraft } from '../../utils/mathExpression';
import AccountHierarchyOptions from './AccountHierarchyOptions';
import { MathNumericInput } from '../MathNumericInput';
import { Combobox } from '../Combobox';
import '../../pages/DebtTrackerPage.css';

/**
 * @purpose Imperative handle for opening the Pool creation/edit modal.
 */
export interface PoolFormModalHandle {
    open: (pool?: SubscriptionPool) => void;
}

/**
 * @purpose Imperative handle for opening the Escrow Deposit modal.
 */
export interface EscrowDepositModalHandle {
    open: (pool?: SubscriptionPool, member?: EscrowMember) => void;
}

/**
 * @purpose Imperative handle for opening the Pay Pool Bill modal.
 */
export interface PayPoolBillModalHandle {
    open: (pool?: SubscriptionPool) => void;
}

/**
 * @purpose Imperative handle for opening the Escrow Refund modal.
 */
export interface EscrowRefundModalHandle {
    open: (pool?: SubscriptionPool, member?: EscrowMember) => void;
}

/**
 * @purpose Reusable dialog wrapper for escrow modals providing accessible dialog semantics, Escape close, and backdrop chrome.
 */
function EscrowModalDialog({
    isOpen,
    onClose,
    title,
    children,
    isLarge,
    disableClose = false
}: {
    isOpen: boolean;
    onClose: () => void;
    title: string;
    children: ReactNode;
    isLarge?: boolean;
    disableClose?: boolean;
}) {
    const titleId = useId();

    useEffect(() => {
        if (!isOpen) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !event.defaultPrevented && !disableClose) {
                onClose();
            }
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [isOpen, onClose, disableClose]);

    if (!isOpen) return null;
    return (
        <div className="modal-backdrop" onClick={() => { if (!disableClose) onClose(); }}>
            <div
                className={`modal-card ${isLarge ? 'wide-modal' : ''}`}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                onClick={(e) => e.stopPropagation()}
            >
                <div className="modal-header">
                    <h3 id={titleId}>{title}</h3>
                    <button
                        type="button"
                        className="modal-close-btn"
                        onClick={() => { if (!disableClose) onClose(); }}
                        disabled={disableClose}
                        aria-label="Close"
                    >
                        <X size={18} />
                    </button>
                </div>
                {children}
            </div>
        </div>
    );
}

/**
 * @purpose Modal for creating or editing a shared subscription pool, setting seat costs and member contacts.
 */
export function PoolFormModal({ ref, onSaved }: { ref: Ref<PoolFormModalHandle>; onSaved?: () => Promise<void> | void }) {
    const { user } = useAuth();
    const { accounts, contacts, categories, refreshCategories } = useFinancialData();
    const [isOpen, setIsOpen] = useState(false);
    const [editingPool, setEditingPool] = useState<SubscriptionPool | null>(null);
    const [name, setName] = useState('');
    const [monthlyCost, setMonthlyCost] = useState('384');
    const [hostMonthlyShare, setHostMonthlyShare] = useState('64');
    const [defaultCategoryId, setDefaultCategoryId] = useState('');
    const [defaultCategoryName, setDefaultCategoryName] = useState('');
    const [categoryHydration, setCategoryHydration] = useState<PoolCategoryHydrationResult | null>(null);
    const [defaultAccountId, setDefaultAccountId] = useState('');
    const [billingDay, setBillingDay] = useState('1');
    const [notes, setNotes] = useState('');
    const [members, setMembers] = useState<EscrowMember[]>([]);
    const [memberShareDrafts, setMemberShareDrafts] = useState<Record<string, string>>({});
    const [error, setError] = useState<string | null>(null);
    const [isSubmitting, setIsSubmitting] = useState(false);

    const categoryOptions = useMemo(
        () => buildPoolExpenseCategoryOptions(categories),
        [categories]
    );

    useImperativeHandle(ref, () => ({
        open: (pool?: SubscriptionPool) => {
            setError(null);
            setEditingPool(pool || null);
            setName(pool?.name || '');
            setMonthlyCost(pool ? pool.monthlyCost.toString() : '384');
            setHostMonthlyShare(pool ? pool.hostMonthlyShare.toString() : '64');
            if (pool) {
                const hydration = resolvePoolCategorySelection(pool, categories);
                setCategoryHydration(hydration);
                setDefaultCategoryId(hydration.categoryId);
                setDefaultCategoryName(hydration.categoryName);
            } else {
                setCategoryHydration(null);
                setDefaultCategoryId('');
                setDefaultCategoryName('');
            }
            setDefaultAccountId(pool?.defaultAccountId || resolveDefaultPoolLeafAccountId(accounts) || '');
            setBillingDay(pool?.billingDay ? pool.billingDay.toString() : '1');
            setNotes(pool?.notes || '');
            const initialMembers = pool?.members ? [...pool.members] : [];
            setMembers(initialMembers);
            setMemberShareDrafts(
                Object.fromEntries(initialMembers.map((m) => [m.contactId, m.monthlyShare.toString()]))
            );
            setIsOpen(true);
        }
    }), [accounts, categories]);

    const handleCreateCategory = async (newLabel: string): Promise<string> => {
        if (!user) {
            throw new Error('You must be signed in to create a category.');
        }
        const trimmed = newLabel.trim();
        if (!trimmed) {
            throw new Error('Category name cannot be empty.');
        }
        if (isReservedPoolBillCategory(trimmed)) {
            const msg = `"${trimmed}" is a reserved non-operating category and cannot be created for subscription pools.`;
            setError(msg);
            throw new Error(msg);
        }
        try {
            const createdId = await addCategory({
                userId: user.uid,
                name: trimmed,
                type: 'expense'
            });
            await refreshCategories();
            setDefaultCategoryId(createdId);
            setDefaultCategoryName(trimmed);
            setCategoryHydration(null);
            setError(null);
            return createdId;
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : 'Failed to create category.';
            setError(msg);
            throw err instanceof Error ? err : new Error(msg);
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) return;
        setError(null);
        const costRes = evaluateMathExpression(monthlyCost, { decimals: 2, allowNegative: false });
        if (!costRes.ok) return setError(costRes.error);
        const costNum = costRes.value;
        const hostShareRes = evaluateMathExpression(hostMonthlyShare, { decimals: 2, allowNegative: false });
        if (!hostShareRes.ok) return setError(hostShareRes.error);
        const hostShareNum = hostShareRes.value;
        if (!name.trim()) return setError('Pool name is required.');
        if (costNum <= 0) return setError('Monthly cost must be greater than zero.');

        const catValidation = validatePoolBillCategorySelection({
            categoryId: defaultCategoryId,
            categoryName: defaultCategoryName,
            categories
        });
        if (!catValidation.isValid || !catValidation.category || !catValidation.categoryId) {
            return setError(catValidation.error || 'Please select an operating expense category.');
        }

        const resolvedMembers: EscrowMember[] = [];
        for (const m of members) {
            const draftVal = memberShareDrafts[m.contactId] ?? m.monthlyShare.toString();
            const shareRes = evaluateMathExpression(draftVal, { decimals: 2, allowNegative: false });
            if (!shareRes.ok) {
                return setError(`Invalid share for ${m.contactName}: ${shareRes.error}`);
            }
            resolvedMembers.push({ ...m, monthlyShare: shareRes.value });
        }

        setIsSubmitting(true);
        try {
            const selectedAccount = accounts.find(a => a.id === defaultAccountId);
            const payload = {
                name: name.trim(),
                monthlyCost: costNum,
                hostMonthlyShare: hostShareNum,
                defaultCategory: catValidation.category,
                defaultCategoryId: catValidation.categoryId,
                defaultAccountId: defaultAccountId || undefined,
                defaultAccountName: selectedAccount?.name,
                billingDay: billingDay ? Number(billingDay) : undefined,
                notes: notes.trim() || undefined,
                members: resolvedMembers
            };
            if (editingPool?.id) {
                await updateSubscriptionPool(user.uid, editingPool.id, payload);
            } else {
                await createSubscriptionPool({ userId: user.uid, ...payload });
            }
            if (onSaved) await onSaved();
            setIsOpen(false);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : 'Failed to save pool.');
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <EscrowModalDialog isOpen={isOpen} onClose={() => setIsOpen(false)} title={editingPool ? 'Edit Subscription Pool' : 'New Shared Subscription Pool'} isLarge disableClose={isSubmitting}>
            <form onSubmit={handleSubmit}>
                <div className="modal-body">
                    {error && <div className="modal-error-banner">{error}</div>}
                    <div className="form-group"><label>Pool Name *</label><input type="text" value={name} onChange={e => setName(e.target.value)} placeholder="e.g. YouTube Family" required /></div>
                    <div className="form-row-2col">
                        <div className="form-group"><label>Full Monthly Bill (₱) *</label><MathNumericInput value={monthlyCost} onChange={setMonthlyCost} required /></div>
                        <div className="form-group"><label>Host Monthly Share (₱) *</label><MathNumericInput value={hostMonthlyShare} onChange={setHostMonthlyShare} required /></div>
                    </div>
                    <div className="form-row-2col">
                        <div className="form-group"><label>Billing Day of Month (1-31)</label><input type="number" min="1" max="31" value={billingDay} onChange={e => setBillingDay(e.target.value)} /></div>
                        <div className="form-group">
                            <label>Expense Category *</label>
                            <Combobox
                                value={defaultCategoryId}
                                onChange={(val, opt) => {
                                    setDefaultCategoryId(val);
                                    setDefaultCategoryName(opt?.label || '');
                                    if (val) setCategoryHydration(null);
                                }}
                                options={categoryOptions}
                                placeholder="Select expense category..."
                                hasCreateAction
                                onCreate={handleCreateCategory}
                                createPromptPrefix="Create expense category"
                                ariaLabel="Pool expense category"
                            />
                            {categoryHydration?.isLegacyUnlinked && (
                                <div className="pool-legacy-category-hint" role="note">
                                    Previous category &ldquo;{categoryHydration.legacyLabel}&rdquo; could not be linked automatically. Please choose an expense category.
                                </div>
                            )}
                        </div>
                    </div>
                    <div className="form-group">
                        <label>Default Payment Account</label>
                        <select value={defaultAccountId} onChange={e => setDefaultAccountId(e.target.value)}>
                            <option value="">Auto-fallback to Default Leaf Account</option>
                            <AccountHierarchyOptions accounts={accounts} />
                        </select>
                    </div>
                    <div className="form-group">
                        <label>Pool Members ({members.length})</label>
                        <select onChange={e => {
                            const c = contacts.find(x => x.id === e.target.value);
                            if (c && !members.some(m => m.contactId === c.id)) {
                                const hostRes = evaluateMathExpression(hostMonthlyShare, { decimals: 2, allowNegative: false });
                                const seedShare = hostRes.ok && hostRes.value > 0 ? hostRes.value : 64;
                                const seedText = hostRes.ok && hostRes.value > 0 ? hostRes.formatted : '64';
                                setMembers([...members, { contactId: c.id!, contactName: c.name, monthlyShare: seedShare, escrowBalance: 0, isActive: true }]);
                                setMemberShareDrafts(prev => ({ ...prev, [c.id!]: seedText }));
                            }
                            e.target.value = '';
                        }} defaultValue="">
                            <option value="" disabled>+ Add Contact as Pool Member...</option>
                            {contacts.filter(c => !members.some(m => m.contactId === c.id)).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                        </select>
                        {members.length > 0 && (
                            <div className="members-table-wrap">
                                <table className="members-form-table">
                                    <thead><tr><th>Member</th><th>Share (₱)</th><th>Current Escrow</th><th>Action</th></tr></thead>
                                    <tbody>
                                        {members.map(m => (
                                            <tr key={m.contactId}>
                                                <td>{m.contactName}</td>
                                                <td>
                                                    <MathNumericInput
                                                        value={memberShareDrafts[m.contactId] ?? m.monthlyShare.toString()}
                                                        onChange={(val) => {
                                                            setMemberShareDrafts(prev => ({ ...prev, [m.contactId]: val }));
                                                            const resolved = resolveNumericDraft(val, { decimals: 2, allowNegative: false });
                                                            if (resolved !== null) {
                                                                setMembers(prev => prev.map(x => x.contactId === m.contactId ? { ...x, monthlyShare: resolved } : x));
                                                            }
                                                        }}
                                                        aria-label={`${m.contactName} monthly share`}
                                                    />
                                                </td>
                                                <td>{formatCurrency(m.escrowBalance || 0)}</td>
                                                <td>
                                                    <button
                                                        type="button"
                                                        className="btn-icon danger"
                                                        onClick={() => {
                                                            setMembers(members.filter(x => x.contactId !== m.contactId));
                                                            setMemberShareDrafts(prev => {
                                                                const next = { ...prev };
                                                                delete next[m.contactId];
                                                                return next;
                                                            });
                                                        }}
                                                    >
                                                        <Trash2 size={14} />
                                                    </button>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>
                </div>
                <div className="modal-footer">
                    <button type="button" className="btn-secondary" onClick={() => setIsOpen(false)}>Cancel</button>
                    <button type="submit" className="btn-primary" disabled={isSubmitting}>{isSubmitting ? 'Saving...' : (editingPool ? 'Update Pool' : 'Create Pool')}</button>
                </div>
            </form>
        </EscrowModalDialog>
    );
}

/**
 * @purpose Modal for recording advance member escrow deposits with quick month-runway presets.
 */
export function EscrowDepositModal({ ref, onSaved }: { ref: Ref<EscrowDepositModalHandle>; onSaved?: () => Promise<void> | void }) {
    const { user } = useAuth();
    const { accounts, subscriptionPools } = useFinancialData();
    const [isOpen, setIsOpen] = useState(false);
    const [lockedPool, setLockedPool] = useState<SubscriptionPool | null>(null);
    const [selectedPoolId, setSelectedPoolId] = useState('');
    const [contactId, setContactId] = useState('');
    const [amount, setAmount] = useState('');
    const [accountId, setAccountId] = useState('');
    const [date, setDate] = useState('');
    const [note, setNote] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [isSubmitting, setIsSubmitting] = useState(false);

    const activePools = useMemo(() => getActiveSubscriptionPools(subscriptionPools), [subscriptionPools]);
    const pool = useMemo(
        () => subscriptionPools.find(p => p.id === selectedPoolId) || lockedPool,
        [subscriptionPools, selectedPoolId, lockedPool]
    );

    const syncForPool = useCallback((nextPool: SubscriptionPool | null, member?: EscrowMember) => {
        const m = member || (nextPool?.members && nextPool.members[0]);
        setContactId(m?.contactId || '');
        setAmount(m ? (m.monthlyShare || 64).toString() : '');
        setAccountId(resolveDefaultPoolLeafAccountId(accounts, nextPool?.defaultAccountId) || '');
    }, [accounts]);

    useImperativeHandle(ref, () => ({
        open: (targetPool?: SubscriptionPool, member?: EscrowMember) => {
            setError(null);
            const initialPool = resolveInitialModalPool({
                targetPool,
                pools: subscriptionPools,
                preferredAction: 'deposit'
            });
            setLockedPool(targetPool || null);
            setSelectedPoolId(initialPool?.id || '');
            syncForPool(initialPool, member);
            setDate(formatLocalDateInputValue());
            setNote('');
            setIsOpen(true);
        }
    }), [subscriptionPools, syncForPool]);

    const activeMember = pool?.members?.find(m => m.contactId === contactId);
    const share = activeMember?.monthlyShare || 64;
    const hasMembers = Boolean(pool?.members && pool.members.length > 0);

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !pool?.id) return;
        setError(null);
        if (!contactId) return setError('Please select a pool member.');
        const depRes = evaluateMathExpression(amount, { decimals: 2, allowNegative: false });
        if (!depRes.ok) return setError(depRes.error);
        const dep = depRes.value;
        if (dep <= 0) return setError('Deposit amount must be greater than zero.');
        if (!accountId) return setError('Please select a leaf account.');

        setIsSubmitting(true);
        try {
            await recordEscrowDeposit(user.uid, { poolId: pool.id, contactId, amount: dep, accountId, date: date ? new Date(`${date}T12:00:00`) : undefined, note: note.trim() || undefined });
            if (onSaved) await onSaved();
            setIsOpen(false);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : 'Failed to record deposit.');
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <EscrowModalDialog isOpen={isOpen} onClose={() => setIsOpen(false)} title={`Record Deposit${pool?.name ? ` — ${pool.name}` : ''}`} disableClose={isSubmitting}>
            <form onSubmit={handleSubmit}>
                <div className="modal-body">
                    {error && <div className="modal-error-banner">{error}</div>}
                    {!lockedPool && (
                        <div className="form-group">
                            <label>Subscription Pool *</label>
                            <select
                                value={selectedPoolId}
                                onChange={e => {
                                    const nextId = e.target.value;
                                    setSelectedPoolId(nextId);
                                    const nextPool = activePools.find(p => p.id === nextId) || null;
                                    syncForPool(nextPool);
                                }}
                                required
                            >
                                {activePools.map(p => (
                                    <option key={p.id} value={p.id}>{p.name} (Held: {formatCurrency(p.totalEscrowBalance || 0)})</option>
                                ))}
                            </select>
                        </div>
                    )}
                    <div className="form-group">
                        <label>Member *</label>
                        {hasMembers ? (
                            <select value={contactId} onChange={e => {
                                setContactId(e.target.value);
                                const m = pool?.members.find(x => x.contactId === e.target.value);
                                if (m) setAmount(m.monthlyShare.toString());
                            }}>
                                {pool?.members.map(m => <option key={m.contactId} value={m.contactId}>{m.contactName} (Held: {formatCurrency(m.escrowBalance || 0)})</option>)}
                            </select>
                        ) : (
                            <div className="modal-error-banner">This pool has no members yet. Add members under Debts &gt; Shared Pools first.</div>
                        )}
                    </div>
                    <div className="form-group">
                        <label>Deposit Amount (₱) *</label>
                        <MathNumericInput value={amount} onChange={setAmount} required />
                        <div className="preset-pill-row">
                            {[1, 3, 6, 12].map(mult => (
                                <button key={mult} type="button" className="preset-pill" onClick={() => setAmount((share * mult).toString())}>
                                    {mult === 12 ? '1 Yr' : `${mult} Mos`} ({formatCurrency(share * mult)})
                                </button>
                            ))}
                        </div>
                    </div>
                    <div className="form-group"><label>Destination Leaf Account *</label><select value={accountId} onChange={e => setAccountId(e.target.value)} required><AccountHierarchyOptions accounts={accounts} /></select></div>
                    <div className="form-group"><label>Date</label><input type="date" value={date} onChange={e => setDate(e.target.value)} /></div>
                    <div className="form-group"><label>Notes (Optional)</label><input type="text" value={note} onChange={e => setNote(e.target.value)} placeholder="e.g. Paid via GCash" /></div>
                </div>
                <div className="modal-footer">
                    <button type="button" className="btn-secondary" onClick={() => setIsOpen(false)}>Cancel</button>
                    <button type="submit" className="btn-primary" disabled={isSubmitting || !hasMembers || !pool?.id}>{isSubmitting ? 'Recording...' : 'Record Deposit'}</button>
                </div>
            </form>
        </EscrowModalDialog>
    );
}

/**
 * @purpose Modal for paying a pool's master recurring bill and drawing down held member escrow balances.
 */
export function PayPoolBillModal({
    ref,
    onSaved,
    onBillPaid
}: {
    ref: Ref<PayPoolBillModalHandle>;
    onSaved?: () => Promise<void> | void;
    onBillPaid?: (feedback: BillPaidFeedback) => void;
}) {
    const { user } = useAuth();
    const { accounts, categories, subscriptionPools } = useFinancialData();
    const [isOpen, setIsOpen] = useState(false);
    const [lockedPool, setLockedPool] = useState<SubscriptionPool | null>(null);
    const [selectedPoolId, setSelectedPoolId] = useState('');
    const [categoryId, setCategoryId] = useState('');
    const [categoryName, setCategoryName] = useState('');
    const [categoryHydration, setCategoryHydration] = useState<PoolCategoryHydrationResult | null>(null);
    const [accountId, setAccountId] = useState('');
    const [date, setDate] = useState('');
    const [note, setNote] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [isSubmitting, setIsSubmitting] = useState(false);

    const activePools = useMemo(() => getActiveSubscriptionPools(subscriptionPools), [subscriptionPools]);
    const pool = useMemo(
        () => subscriptionPools.find(p => p.id === selectedPoolId) || lockedPool,
        [subscriptionPools, selectedPoolId, lockedPool]
    );
    const categoryOptions = useMemo(
        () => buildPoolExpenseCategoryOptions(categories),
        [categories]
    );

    const syncForPool = useCallback((nextPool: SubscriptionPool | null) => {
        setAccountId(resolveDefaultPoolLeafAccountId(accounts, nextPool?.defaultAccountId) || '');
        const hydration = resolvePoolCategorySelection(nextPool, categories);
        setCategoryHydration(hydration);
        setCategoryId(hydration.categoryId);
        setCategoryName(hydration.categoryName);
    }, [accounts, categories]);

    useImperativeHandle(ref, () => ({
        open: (targetPool?: SubscriptionPool) => {
            setError(null);
            const initialPool = resolveInitialModalPool({
                targetPool,
                pools: subscriptionPools,
                preferredAction: 'pay_bill'
            });
            setLockedPool(targetPool || null);
            setSelectedPoolId(initialPool?.id || '');
            syncForPool(initialPool);
            setDate(formatLocalDateInputValue());
            setNote('');
            setIsOpen(true);
        }
    }), [subscriptionPools, syncForPool]);

    const preview = pool ? calculateMasterBillDrawdown({ monthlyCost: pool.monthlyCost, hostMonthlyShare: pool.hostMonthlyShare, members: pool.members || [] }) : null;
    const shortfallMembers = preview ? preview.memberDrawdowns.filter(dd => dd.shortfallAmount > 0.005) : [];

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !pool?.id) return;
        setError(null);
        if (!accountId) return setError('Please select a leaf payment account.');

        const catValidation = validatePoolBillCategorySelection({
            categoryId,
            categoryName,
            categories
        });
        if (!catValidation.isValid || !catValidation.category || !catValidation.categoryId) {
            return setError(catValidation.error || 'Please select an operating expense category.');
        }

        setIsSubmitting(true);
        try {
            const result = await paySubscriptionPoolBill(user.uid, {
                poolId: pool.id,
                accountId,
                category: catValidation.category,
                categoryId: catValidation.categoryId,
                date: date ? new Date(`${date}T12:00:00`) : undefined,
                note: note.trim() || undefined
            });
            if (onSaved) await onSaved();
            onBillPaid?.(formatBillPaidFeedback(result.poolName, result.billAmount, result.drawdown));
            setIsOpen(false);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : 'Failed to pay bill.');
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <EscrowModalDialog isOpen={isOpen} onClose={() => setIsOpen(false)} title={`Pay Master Bill${pool?.name ? ` — ${pool.name}` : ''}`} isLarge disableClose={isSubmitting}>
            <form onSubmit={handleSubmit}>
                <div className="modal-body">
                    {error && <div className="modal-error-banner">{error}</div>}
                    {!lockedPool && (
                        <div className="form-group">
                            <label>Subscription Pool *</label>
                            <select
                                value={selectedPoolId}
                                onChange={e => {
                                    const nextId = e.target.value;
                                    setSelectedPoolId(nextId);
                                    const nextPool = activePools.find(p => p.id === nextId) || null;
                                    syncForPool(nextPool);
                                }}
                                required
                            >
                                {activePools.map(p => (
                                    <option key={p.id} value={p.id}>{p.name} ({formatCurrency(p.monthlyCost)}/mo)</option>
                                ))}
                            </select>
                        </div>
                    )}
                    {preview && (
                        <>
                            <div className="bill-summary-banner">
                                <div className="summary-stat"><span className="stat-label">Master Bill</span><span className="stat-val">{formatCurrency(pool?.monthlyCost || 0)}</span></div>
                                <div className="summary-stat"><span className="stat-label">Prepaid Drawn</span><span className="stat-val text-success">-{formatCurrency(preview.totalEscrowDrawn)}</span></div>
                                <div className="summary-stat"><span className="stat-label">Shortfall A/R</span><span className="stat-val text-warning">+{formatCurrency(preview.totalShortfallReceivable)}</span></div>
                                <div className="summary-stat"><span className="stat-label">Host Net Expense</span><span className="stat-val text-primary">{formatCurrency(preview.hostOperatingShare)}</span></div>
                            </div>
                            {preview.totalShortfallReceivable > 0.005 && shortfallMembers.length > 0 && (
                                <div className="modal-callout-warning">
                                    <AlertCircle size={18} style={{ flexShrink: 0, marginTop: '2px' }} />
                                    <span>
                                        Paying this bill will automatically register {shortfallMembers.length}{' '}
                                        {shortfallMembers.length === 1 ? 'shortfall receivable' : 'shortfall receivables'}{' '}
                                        ({formatCurrency(preview.totalShortfallReceivable)}) in Debt Records for{' '}
                                        {shortfallMembers.map(m => m.contactName).join(', ')}. Shortfall debts are system-locked to this bill and can be settled under Debt Records.
                                    </span>
                                </div>
                            )}
                            <div className="drawdown-breakdown-wrap">
                                <h3>Member Drawdown Breakdown</h3>
                                <table className="members-form-table">
                                    <thead><tr><th>Member</th><th>Share</th><th>Escrow Drawn</th><th>Shortfall</th></tr></thead>
                                    <tbody>
                                        {preview.memberDrawdowns.map(dd => (
                                            <tr key={dd.contactId}>
                                                <td>{dd.contactName}</td><td>{formatCurrency(dd.shareAmount)}</td>
                                                <td className="text-success">{formatCurrency(dd.escrowDrawn)}</td>
                                                <td className={dd.shortfallAmount > 0 ? 'text-warning font-semibold' : ''}>
                                                    {formatCurrency(dd.shortfallAmount)}
                                                    {dd.shortfallAmount > 0.005 && (
                                                        <span className="shortfall-inline-tag">
                                                            {dd.escrowDrawn <= 0.005 ? '0 mo · Auto-Debt' : 'Partial · Auto-Debt'}
                                                        </span>
                                                    )}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </>
                    )}
                    <div className="form-group">
                        <label>Expense Category *</label>
                        <Combobox
                            value={categoryId}
                            onChange={(val, opt) => {
                                setCategoryId(val);
                                setCategoryName(opt?.label || '');
                                if (val) setCategoryHydration(null);
                            }}
                            options={categoryOptions}
                            placeholder="Select expense category..."
                            ariaLabel="Master bill expense category"
                        />
                        {categoryHydration?.isLegacyUnlinked && (
                            <div className="pool-legacy-category-hint" role="note">
                                Previous category &ldquo;{categoryHydration.legacyLabel}&rdquo; could not be linked automatically. Please choose an expense category.
                            </div>
                        )}
                    </div>
                    <div className="form-group"><label>Payment Leaf Account *</label><select value={accountId} onChange={e => setAccountId(e.target.value)} required><AccountHierarchyOptions accounts={accounts} /></select></div>
                    <div className="form-group"><label>Billing Date</label><input type="date" value={date} onChange={e => setDate(e.target.value)} /></div>
                    <div className="form-group"><label>Notes (Optional)</label><input type="text" value={note} onChange={e => setNote(e.target.value)} placeholder={`Monthly payment for ${pool?.name || ''}`} /></div>
                </div>
                <div className="modal-footer">
                    <button type="button" className="btn-secondary" onClick={() => setIsOpen(false)}>Cancel</button>
                    <button type="submit" className="btn-primary" disabled={isSubmitting || !pool?.id}>{isSubmitting ? 'Processing...' : `Pay ${formatCurrency(pool?.monthlyCost || 0)}`}</button>
                </div>
            </form>
        </EscrowModalDialog>
    );
}

/**
 * @purpose Modal for refunding unused prepaid escrow credit to a pool member upon early exit or cancellation.
 */
export function EscrowRefundModal({ ref, onSaved }: { ref: Ref<EscrowRefundModalHandle>; onSaved?: () => Promise<void> | void }) {
    const { user } = useAuth();
    const { accounts, subscriptionPools } = useFinancialData();
    const [isOpen, setIsOpen] = useState(false);
    const [lockedPool, setLockedPool] = useState<SubscriptionPool | null>(null);
    const [selectedPoolId, setSelectedPoolId] = useState('');
    const [contactId, setContactId] = useState('');
    const [amount, setAmount] = useState('');
    const [accountId, setAccountId] = useState('');
    const [date, setDate] = useState('');
    const [note, setNote] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [isSubmitting, setIsSubmitting] = useState(false);

    const activePools = useMemo(() => getActiveSubscriptionPools(subscriptionPools), [subscriptionPools]);
    const pool = useMemo(
        () => subscriptionPools.find(p => p.id === selectedPoolId) || lockedPool,
        [subscriptionPools, selectedPoolId, lockedPool]
    );

    const syncForPool = useCallback((nextPool: SubscriptionPool | null, member?: EscrowMember) => {
        const m = member || nextPool?.members?.find(x => x.escrowBalance > 0) || nextPool?.members?.[0];
        setContactId(m?.contactId || '');
        setAmount((m?.escrowBalance || 0).toString());
        setAccountId(resolveDefaultPoolLeafAccountId(accounts, nextPool?.defaultAccountId) || '');
    }, [accounts]);

    useImperativeHandle(ref, () => ({
        open: (targetPool?: SubscriptionPool, member?: EscrowMember) => {
            setError(null);
            const initialPool = resolveInitialModalPool({
                targetPool,
                pools: subscriptionPools,
                preferredAction: 'refund'
            });
            setLockedPool(targetPool || null);
            setSelectedPoolId(initialPool?.id || '');
            syncForPool(initialPool, member);
            setDate(formatLocalDateInputValue());
            setNote('');
            setIsOpen(true);
        }
    }), [subscriptionPools, syncForPool]);

    const activeMember = pool?.members?.find(m => m.contactId === contactId);
    const maxRefund = activeMember?.escrowBalance || 0;
    const hasMembers = Boolean(pool?.members && pool.members.length > 0);

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !pool?.id) return;
        setError(null);
        if (!contactId) return setError('Please select a pool member.');
        const refRes = evaluateMathExpression(amount, { decimals: 2, allowNegative: false });
        if (!refRes.ok) return setError(refRes.error);
        const refAmount = refRes.value;
        if (refAmount <= 0) return setError('Refund amount must be greater than zero.');
        if (refAmount > maxRefund + 0.005) return setError(`Cannot refund more than held balance (${formatCurrency(maxRefund)}).`);
        if (!accountId) return setError('Please select a leaf account.');

        setIsSubmitting(true);
        try {
            await refundEscrowMember(user.uid, { poolId: pool.id, contactId, amount: refAmount, accountId, date: date ? new Date(`${date}T12:00:00`) : undefined, note: note.trim() || undefined });
            if (onSaved) await onSaved();
            setIsOpen(false);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : 'Failed to refund escrow.');
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <EscrowModalDialog isOpen={isOpen} onClose={() => setIsOpen(false)} title={`Refund Escrow${pool?.name ? ` — ${pool.name}` : ''}`} disableClose={isSubmitting}>
            <form onSubmit={handleSubmit}>
                <div className="modal-body">
                    {error && <div className="modal-error-banner">{error}</div>}
                    {!lockedPool && (
                        <div className="form-group">
                            <label>Subscription Pool *</label>
                            <select
                                value={selectedPoolId}
                                onChange={e => {
                                    const nextId = e.target.value;
                                    setSelectedPoolId(nextId);
                                    const nextPool = activePools.find(p => p.id === nextId) || null;
                                    syncForPool(nextPool);
                                }}
                                required
                            >
                                {activePools.map(p => (
                                    <option key={p.id} value={p.id}>{p.name} (Held: {formatCurrency(p.totalEscrowBalance || 0)})</option>
                                ))}
                            </select>
                        </div>
                    )}
                    <div className="form-group">
                        <label>Member *</label>
                        {hasMembers ? (
                            <select value={contactId} onChange={e => {
                                setContactId(e.target.value);
                                const m = pool?.members.find(x => x.contactId === e.target.value);
                                if (m) setAmount((m.escrowBalance || 0).toString());
                            }}>
                                {pool?.members.map(m => <option key={m.contactId} value={m.contactId}>{m.contactName} (Held: {formatCurrency(m.escrowBalance || 0)})</option>)}
                            </select>
                        ) : (
                            <div className="modal-error-banner">This pool has no members yet. Add members under Debts &gt; Shared Pools first.</div>
                        )}
                    </div>
                    <div className="form-group">
                        <label>Refund Amount (₱) *</label>
                        <MathNumericInput value={amount} onChange={setAmount} required />
                        <div className="text-muted text-sm mt-1">Available credit: <strong>{formatCurrency(maxRefund)}</strong></div>
                    </div>
                    <div className="form-group"><label>Refund From Leaf Account *</label><select value={accountId} onChange={e => setAccountId(e.target.value)} required><AccountHierarchyOptions accounts={accounts} /></select></div>
                    <div className="form-group"><label>Date</label><input type="date" value={date} onChange={e => setDate(e.target.value)} /></div>
                    <div className="form-group"><label>Notes (Optional)</label><input type="text" value={note} onChange={e => setNote(e.target.value)} placeholder="e.g. Early exit refund" /></div>
                </div>
                <div className="modal-footer">
                    <button type="button" className="btn-secondary" onClick={() => setIsOpen(false)}>Cancel</button>
                    <button type="submit" className="btn-primary" disabled={isSubmitting || !hasMembers || maxRefund <= 0 || !pool?.id}>{isSubmitting ? 'Refunding...' : 'Process Refund'}</button>
                </div>
            </form>
        </EscrowModalDialog>
    );
}
