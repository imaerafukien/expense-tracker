/**
 * @purpose Debt Tracker and Counterparty Receivables/Payables Management Page.
 *          Provides unified interface for contact directory, IOU records, partial debt settlements,
 *          settlement payment history, and payment reversibility.
 *
 * @primitive DebtTrackerPage (Domain: EXP)
 *
 * @sideEffects Mutates contacts, debt records, accounts, and debt payments in Firestore.
 */

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import SummaryCard from '../components/SummaryCard';
import { formatCurrency } from '../utils/formatters';
import {
    validateContactForm,
    validateDebtForm,
    validatePositiveAmount,
    validateOpeningDebtForm,
    validateEditDebtForm
} from '../utils/validators';
import {
    addContact,
    addContactWithOpeningDebt,
    updateContact,
    deleteContactSafely,
    getDebtRecords,
    subscribeToDebtRecords,
    addDebtRecord,
    updateDebtRecord,
    recordDebtPayment,
    revertDebtPayment,
    revertLegacySettlement,
    subscribeToDebtPayments,
    deleteDebtRecord,
    resolveMergedCategories,
    canDeleteContactSafely,
    type DebtRecord,
    type DebtPayment,
    type Contact
} from '../firebase/db';
import { DEFAULT_CONTACT_CATEGORIES } from '../types/accounting';
import { buildAccountHierarchy, getLeafAccounts } from '../utils/accountHierarchy';
import {
    Users,
    UserPlus,
    PlusCircle,
    ArrowDownLeft,
    ArrowUpRight,
    Scale,
    CheckCircle2,
    Clock,
    X,
    Receipt,
    Wallet,
    Trash2,
    Settings2,
    Filter,
    Pencil,
    ChevronDown,
    ChevronRight,
    RotateCcw,
    AlertCircle,
    History
} from 'lucide-react';
import './DebtTrackerPage.css';

// -----------------------------------------------------------------------------
// Subcomponent: Expandable Per-Payment History Drawer
// -----------------------------------------------------------------------------
function DebtPaymentHistoryDrawer({
    debt,
    userId,
    onRevertSuccess
}: {
    debt: DebtRecord;
    userId: string;
    onRevertSuccess: () => void;
}) {
    const [payments, setPayments] = useState<DebtPayment[]>([]);
    const [loading, setLoading] = useState(true);
    const [revertingId, setRevertingId] = useState<string | null>(null);

    useEffect(() => {
        if (!debt.id) return;
        const unsub = subscribeToDebtPayments(
            userId,
            debt.id,
            (list) => {
                setPayments(list);
                setLoading(false);
            },
            (err) => {
                console.error('Error fetching payments:', err);
                setLoading(false);
            }
        );
        return () => unsub();
    }, [userId, debt.id]);

    const handleRevert = async (payment: DebtPayment) => {
        if (!debt.id || !payment.id) return;
        const confirmMsg = `Revert payment of ${formatCurrency(payment.amount)}? This will restore remaining debt to ${formatCurrency((debt.remainingAmount || 0) + payment.amount)} and reverse account balance.`;
        if (!window.confirm(confirmMsg)) return;

        setRevertingId(payment.id);
        try {
            await revertDebtPayment(userId, debt.id, payment.id);
            onRevertSuccess();
        } catch (err) {
            console.error('Error reverting payment:', err);
            alert('Failed to revert payment.');
        } finally {
            setRevertingId(null);
        }
    };

    const handleRevertLegacy = async () => {
        if (!debt.id) return;
        const confirmMsg = `Revert settlement of ${formatCurrency(debt.amountSettled)}? This will restore remaining debt to ${formatCurrency(debt.amount)} and reset status to pending.`;
        if (!window.confirm(confirmMsg)) return;

        setRevertingId('legacy');
        try {
            await revertLegacySettlement(userId, debt.id);
            onRevertSuccess();
        } catch (err) {
            console.error('Error reverting legacy settlement:', err);
            alert('Failed to revert legacy settlement.');
        } finally {
            setRevertingId(null);
        }
    };

    return (
        <div className="payment-history-drawer">
            <div className="payment-history-header">
                <strong>Payment History</strong>
                <span className="text-muted" style={{ fontSize: '0.8rem' }}>
                    {formatCurrency(debt.amountSettled || 0)} of {formatCurrency(debt.amount)} settled
                </span>
            </div>
            {loading ? (
                <div style={{ padding: '0.75rem', fontSize: '0.85rem', color: 'var(--fg-muted)' }}>Loading payments...</div>
            ) : payments.length === 0 ? (
                <div className="payment-history-empty">
                    <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--fg-muted)' }}>
                        Legacy settlement recorded without individual payment breakdown ({formatCurrency(debt.amountSettled)}).
                    </p>
                    <button
                        type="button"
                        className="btn-revert-mini"
                        disabled={revertingId === 'legacy'}
                        onClick={handleRevertLegacy}
                    >
                        <RotateCcw size={12} className="mr-1" /> Revert Settlement
                    </button>
                </div>
            ) : (
                <table className="payment-history-table">
                    <thead>
                        <tr>
                            <th>Date</th>
                            <th>Amount</th>
                            <th>Account</th>
                            <th>Notes</th>
                            <th>Action</th>
                        </tr>
                    </thead>
                    <tbody>
                        {payments.map((p) => {
                            const dateStr = p.date ? new Date(p.date).toLocaleDateString() : 'N/A';
                            const accountLabel = p.accountName || p.paymentAccountName || 'Unlinked IOU';
                            return (
                                <tr key={p.id}>
                                    <td style={{ whiteSpace: 'nowrap' }}>{dateStr}</td>
                                    <td style={{ fontWeight: 600 }}>{formatCurrency(p.amount)}</td>
                                    <td>{accountLabel}</td>
                                    <td>{p.note || '—'}</td>
                                    <td>
                                        <button
                                            type="button"
                                            className="btn-revert-mini"
                                            disabled={revertingId === p.id}
                                            onClick={() => handleRevert(p)}
                                            title="1-click Revert Payment"
                                        >
                                            <RotateCcw size={12} className="mr-1" /> Revert
                                        </button>
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
        </div>
    );
}

// -----------------------------------------------------------------------------
// Main DebtTrackerPage Component
// -----------------------------------------------------------------------------
/**
 * @purpose Main DebtTrackerPage component rendering contacts directory, outstanding debt records, and settlement modals.
 */
export default function DebtTrackerPage() {
    const { user } = useAuth();
    const { contacts, accounts } = useFinancialData();
    const [debts, setDebts] = useState<DebtRecord[]>([]);
    const [activeTab, setActiveTab] = useState<'contacts' | 'records'>('contacts');

    // Settled contacts toggle (default FALSE: hides settled contacts)
    const [showSettledContacts, setShowSettledContacts] = useState(false);

    // Modals
    const [isAddContactOpen, setIsAddContactOpen] = useState(false);
    const [isAddDebtOpen, setIsAddDebtOpen] = useState(false);
    const [settlingDebt, setSettlingDebt] = useState<DebtRecord | null>(null);
    const [isManageContactsOpen, setIsManageContactsOpen] = useState(false);
    const [editingContact, setEditingContact] = useState<Contact | null>(null);
    const [editingDebt, setEditingDebt] = useState<DebtRecord | null>(null);

    // Payment Drawer Expanded State (Map of debt record ID -> boolean)
    const [expandedDebtIds, setExpandedDebtIds] = useState<Record<string, boolean>>({});

    // Validation & Error States
    const [contactError, setContactError] = useState<string | null>(null);
    const [debtError, setDebtError] = useState<string | null>(null);
    const [settleError, setSettleError] = useState<string | null>(null);
    const [editContactError, setEditContactError] = useState<string | null>(null);
    const [editDebtError, setEditDebtError] = useState<string | null>(null);

    // Form States: New Contact
    const [contactName, setContactName] = useState('');
    const [contactEmail, setContactEmail] = useState('');
    const [contactPhone, setContactPhone] = useState('');
    const [contactNotes, setContactNotes] = useState('');
    const [contactCategory, setContactCategory] = useState<string>('Person');
    const [customCategory, setCustomCategory] = useState<string>('');

    // Form States: Opening Debt (inside New Contact modal)
    const [isOpeningDebtExpanded, setIsOpeningDebtExpanded] = useState(false);
    const [openingDebtType, setOpeningDebtType] = useState<'receivable' | 'payable'>('receivable');
    const [openingDebtAmount, setOpeningDebtAmount] = useState('');
    const [openingDebtAccountId, setOpeningDebtAccountId] = useState('unlinked');
    const [openingDebtNotes, setOpeningDebtNotes] = useState('Opening Balance');
    const [openingDebtDueDate, setOpeningDebtDueDate] = useState('');

    // Form States: Add Debt
    const [debtContactId, setDebtContactId] = useState('');
    const [debtType, setDebtType] = useState<'receivable' | 'payable'>('receivable');
    const [debtAmount, setDebtAmount] = useState('');
    const [debtNotes, setDebtNotes] = useState('');
    const [debtAccountId, setDebtAccountId] = useState('');

    // Form States: Settle Debt
    const [paymentAmount, setPaymentAmount] = useState('');
    const [paymentAccountId, setPaymentAccountId] = useState('');
    const [paymentNote, setPaymentNote] = useState('');

    // Form States: Edit Contact
    const [editContactName, setEditContactName] = useState('');
    const [editContactEmail, setEditContactEmail] = useState('');
    const [editContactPhone, setEditContactPhone] = useState('');
    const [editContactCategory, setEditContactCategory] = useState<string>('Person');
    const [editCustomCategory, setEditCustomCategory] = useState<string>('');
    const [editContactNotes, setEditContactNotes] = useState('');

    // Form States: Edit Debt Record
    const [editDebtContactId, setEditDebtContactId] = useState('');
    const [editDebtAmount, setEditDebtAmount] = useState('');
    const [editDebtAccountId, setEditDebtAccountId] = useState('');
    const [editDebtNotes, setEditDebtNotes] = useState('');
    const [editDebtDueDate, setEditDebtDueDate] = useState('');

    const [isSubmitting, setIsSubmitting] = useState(false);
    const [deletingDebtId, setDeletingDebtId] = useState<string | null>(null);

    const leafAccounts = useMemo(() => getLeafAccounts(accounts), [accounts]);
    const defaultLeafAccount = useMemo(() => {
        return leafAccounts.find(acc => acc.isDefault) || leafAccounts.find(acc => acc.type === 'wallet') || leafAccounts[0] || accounts[0];
    }, [leafAccounts, accounts]);

    // Categories dynamically merged with presets and existing custom contact categories
    const mergedCategories = useMemo(() => {
        return resolveMergedCategories(DEFAULT_CONTACT_CATEGORIES, contacts);
    }, [contacts]);

    const loadData = useCallback(async () => {
        if (!user) return;
        try {
            const d = await getDebtRecords(user.uid);
            setDebts(d);
        } catch (error) {
            console.error('Error loading debt records:', error);
        }
    }, [user]);

    // Real-time subscription to debt records so AI co-pilot actions reflect immediately
    useEffect(() => {
        if (!user) return;
        const unsubscribe = subscribeToDebtRecords(
            user.uid,
            (d) => setDebts(d),
            (err) => console.error('Error in debt records subscription:', err)
        );
        return () => unsubscribe();
    }, [user]);

    // Initialize default payment account and debt account when accounts load
    useEffect(() => {
        if (accounts.length > 0) {
            if (!paymentAccountId && defaultLeafAccount?.id) {
                setPaymentAccountId(defaultLeafAccount.id);
            }
            if (!debtAccountId && defaultLeafAccount?.id) {
                setDebtAccountId(defaultLeafAccount.id);
            }
        }
    }, [accounts, paymentAccountId, debtAccountId, defaultLeafAccount]);

    // Financial Metrics
    const metrics = useMemo(() => {
        let totalReceivables = 0;
        let totalPayables = 0;

        debts.forEach((d) => {
            if (d.status !== 'settled') {
                const remaining = d.remainingAmount !== undefined ? d.remainingAmount : d.amount;
                if (d.type === 'receivable') {
                    totalReceivables += remaining;
                } else {
                    totalPayables += remaining;
                }
            }
        });

        const settledContactsCount = contacts.filter(c => Math.abs(c.currentBalance || 0) < 0.01).length;

        return {
            totalReceivables,
            totalPayables,
            netBalance: totalReceivables - totalPayables,
            activeCount: contacts.filter(c => Math.abs(c.currentBalance || 0) >= 0.01).length,
            settledCount: settledContactsCount
        };
    }, [debts, contacts]);

    // Filtered Contacts based on showSettledContacts toggle
    const visibleContacts = useMemo(() => {
        if (showSettledContacts) {
            return contacts;
        }
        return contacts.filter(c => Math.abs(c.currentBalance || 0) >= 0.01);
    }, [contacts, showSettledContacts]);

    // -------------------------------------------------------------------------
    // Actions: Contact Creation with Optional Opening Debt
    // -------------------------------------------------------------------------
    const handleCreateContact = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) return;
        setContactError(null);

        const resolvedCategory = contactCategory === '__custom__'
            ? (customCategory.trim() || 'Person')
            : contactCategory;

        const validation = validateContactForm({
            name: contactName,
            email: contactEmail,
            phone: contactPhone,
            category: resolvedCategory,
            notes: contactNotes
        });

        if (!validation.isValid || !validation.sanitizedData) {
            const firstErr = Object.values(validation.errors)[0];
            setContactError(firstErr || 'Please check contact information.');
            return;
        }

        const openingValidation = validateOpeningDebtForm({
            enabled: isOpeningDebtExpanded,
            type: openingDebtType,
            amount: openingDebtAmount,
            accountId: openingDebtAccountId,
            notes: openingDebtNotes,
            dueDate: openingDebtDueDate || undefined
        });

        if (!openingValidation.isValid) {
            const firstErr = Object.values(openingValidation.errors)[0];
            setContactError(firstErr || 'Please check opening debt details.');
            return;
        }

        setIsSubmitting(true);
        try {
            const cleanContact = validation.sanitizedData;
            const cleanOpening = openingValidation.sanitizedData;

            if (cleanOpening && cleanOpening.amount > 0) {
                const chosenAcc = accounts.find(a => a.id === cleanOpening.accountId);
                await addContactWithOpeningDebt({
                    contact: {
                        userId: user.uid,
                        name: cleanContact.name,
                        email: cleanContact.email,
                        phone: cleanContact.phone,
                        category: cleanContact.category,
                        notes: cleanContact.notes
                    },
                    openingDebt: {
                        type: cleanOpening.type,
                        amount: cleanOpening.amount,
                        accountId: cleanOpening.accountId || 'unlinked',
                        accountName: chosenAcc?.name,
                        notes: cleanOpening.notes,
                        dueDate: cleanOpening.dueDate
                    }
                });
            } else {
                await addContact({
                    userId: user.uid,
                    name: cleanContact.name,
                    email: cleanContact.email,
                    phone: cleanContact.phone,
                    category: cleanContact.category,
                    notes: cleanContact.notes,
                    currentBalance: 0
                });
            }

            setContactName('');
            setContactEmail('');
            setContactPhone('');
            setContactNotes('');
            setContactCategory('Person');
            setCustomCategory('');
            setIsOpeningDebtExpanded(false);
            setOpeningDebtAmount('');
            setOpeningDebtNotes('Opening Balance');
            setOpeningDebtDueDate('');
            setContactError(null);
            setIsAddContactOpen(false);
            await loadData();
        } catch (err: unknown) {
            console.error('Error adding contact:', err);
            const msg = err instanceof Error ? err.message : 'Failed to add contact. Please try again.';
            setContactError(msg);
        } finally {
            setIsSubmitting(false);
        }
    };

    // -------------------------------------------------------------------------
    // Actions: Edit Contact
    // -------------------------------------------------------------------------
    const handleOpenEditContact = (contact: Contact) => {
        setEditingContact(contact);
        setEditContactName(contact.name);
        setEditContactEmail(contact.email || '');
        setEditContactPhone(contact.phone || '');
        setEditContactNotes(contact.notes || '');
        const cat = contact.category || 'Person';
        if ((DEFAULT_CONTACT_CATEGORIES as readonly string[]).includes(cat) || mergedCategories.includes(cat)) {
            setEditContactCategory(cat);
            setEditCustomCategory('');
        } else {
            setEditContactCategory('__custom__');
            setEditCustomCategory(cat);
        }
        setEditContactError(null);
    };

    const handleSaveEditContact = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !editingContact || !editingContact.id) return;
        setEditContactError(null);

        const resolvedCategory = editContactCategory === '__custom__'
            ? (editCustomCategory.trim() || 'Person')
            : editContactCategory;

        const validation = validateContactForm({
            name: editContactName,
            email: editContactEmail,
            phone: editContactPhone,
            category: resolvedCategory,
            notes: editContactNotes
        });

        if (!validation.isValid || !validation.sanitizedData) {
            const firstErr = Object.values(validation.errors)[0];
            setEditContactError(firstErr || 'Please check contact information.');
            return;
        }

        setIsSubmitting(true);
        try {
            const clean = validation.sanitizedData;
            await updateContact(user.uid, editingContact.id, {
                name: clean.name,
                email: clean.email,
                phone: clean.phone,
                category: clean.category,
                notes: clean.notes
            });
            setEditingContact(null);
            await loadData();
        } catch (err: unknown) {
            console.error('Error updating contact:', err);
            const msg = err instanceof Error ? err.message : 'Failed to update contact. Please try again.';
            setEditContactError(msg);
        } finally {
            setIsSubmitting(false);
        }
    };

    // -------------------------------------------------------------------------
    // Actions: Delete Contact (Guarded Safely)
    // -------------------------------------------------------------------------
    const handleDeleteContact = async (contact: Contact) => {
        if (!user || !contact.id) return;
        const activeDebtsCount = debts.filter(
            d => d.contactId === contact.id && (d.status !== 'settled' || (d.remainingAmount && d.remainingAmount > 0.005))
        ).length;

        const check = canDeleteContactSafely(contact, activeDebtsCount);
        if (!check.canDelete) {
            alert(check.reason);
            return;
        }

        if (!window.confirm(`Are you sure you want to delete contact "${contact.name}"?`)) return;

        try {
            await deleteContactSafely(user.uid, contact.id);
            await loadData();
        } catch (err: unknown) {
            console.error('Error deleting contact safely:', err);
            const msg = err instanceof Error ? err.message : 'Failed to delete contact.';
            alert(msg);
        }
    };

    // -------------------------------------------------------------------------
    // Actions: Manual Debt Creation
    // -------------------------------------------------------------------------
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
            setIsAddDebtOpen(false);
            await loadData();
        } catch (err) {
            console.error('Error adding debt record:', err);
            setDebtError('Failed to record debt. Please try again.');
        } finally {
            setIsSubmitting(false);
        }
    };

    // -------------------------------------------------------------------------
    // Actions: Edit Debt Record
    // -------------------------------------------------------------------------
    const handleOpenEditDebt = (record: DebtRecord) => {
        setEditingDebt(record);
        setEditDebtContactId(record.contactId);
        setEditDebtAmount(record.amount.toString());
        setEditDebtAccountId(record.accountId || 'unlinked');
        setEditDebtNotes(record.notes || '');
        setEditDebtDueDate(
            record.dueDate ? new Date(record.dueDate).toISOString().split('T')[0] : ''
        );
        setEditDebtError(null);
    };

    const handleSaveEditDebt = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !editingDebt || !editingDebt.id) return;
        setEditDebtError(null);

        const isLocked = (editingDebt.amountSettled || 0) > 0.005;

        const validation = validateEditDebtForm({
            notes: editDebtNotes,
            dueDate: editDebtDueDate || null,
            contactId: editDebtContactId,
            amount: editDebtAmount,
            accountId: editDebtAccountId,
            isPrincipalLocked: isLocked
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
                contactId: clean.contactId,
                notes: clean.notes,
                dueDate: clean.dueDate,
                amount: isLocked ? undefined : clean.amount,
                accountId: isLocked ? undefined : clean.accountId,
                accountName: isLocked ? undefined : (chosenAccount?.name || undefined)
            });
            setEditingDebt(null);
            await loadData();
        } catch (err: unknown) {
            console.error('Error updating debt record:', err);
            const msg = err instanceof Error ? err.message : 'Failed to update debt record.';
            setEditDebtError(msg);
        } finally {
            setIsSubmitting(false);
        }
    };

    // -------------------------------------------------------------------------
    // Actions: Delete Debt Record
    // -------------------------------------------------------------------------
    const handleDeleteDebt = async (record: DebtRecord) => {
        if (!user || !record.id) return;
        const confirmMsg = record.transactionId
            ? `Delete this ${record.type === 'receivable' ? 'receivable' : 'payable'} of ${formatCurrency(record.amount)}? This will also revert the linked account balance.`
            : `Delete this ${record.type === 'receivable' ? 'receivable' : 'payable'} of ${formatCurrency(record.amount)}?`;
        if (!window.confirm(confirmMsg)) return;

        setDeletingDebtId(record.id);
        try {
            await deleteDebtRecord(user.uid, record.id);
            await loadData();
        } catch (err) {
            console.error('Error deleting debt record:', err);
            alert('Failed to delete debt record.');
        } finally {
            setDeletingDebtId(null);
        }
    };

    // -------------------------------------------------------------------------
    // Actions: Settle Debt
    // -------------------------------------------------------------------------
    const handleOpenSettle = (record: DebtRecord) => {
        setSettlingDebt(record);
        setPaymentAmount((record.remainingAmount !== undefined ? record.remainingAmount : record.amount).toString());
        setPaymentNote('');
        setSettleError(null);
    };

    const handleConfirmSettle = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user || !settlingDebt) return;
        setSettleError(null);

        const amountCheck = validatePositiveAmount(paymentAmount, 'Payment amount');
        if (!amountCheck.isValid || !amountCheck.parsedAmount) {
            setSettleError(amountCheck.error || 'Please enter a valid payment amount.');
            return;
        }

        const remaining = settlingDebt.remainingAmount !== undefined ? settlingDebt.remainingAmount : settlingDebt.amount;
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
                paymentAccountId: paymentAccountId || undefined,
                paymentAccountName: chosenAccount?.name,
                note: paymentNote.trim() || undefined
            });

            setSettlingDebt(null);
            setSettleError(null);
            await loadData();
        } catch (err) {
            console.error('Error settling debt:', err);
            setSettleError('Failed to record settlement. Please try again.');
        } finally {
            setIsSubmitting(false);
        }
    };

    // Toggle payment history drawer
    const togglePaymentHistory = (debtId: string) => {
        setExpandedDebtIds(prev => ({
            ...prev,
            [debtId]: !prev[debtId]
        }));
    };

    return (
        <div className="app-container">
            <Sidebar />
            <div className="main-wrapper">
                <Topbar />
                <main className="dashboard-content">
                    <div className="page-header header-with-action">
                        <div>
                            <h1>Debt & Receivables Tracker</h1>
                            <p className="text-muted">
                                Track who owes you money for shared bills, manage loans, and record settlements.
                            </p>
                        </div>
                        <div className="page-header-actions">
                            <button
                                className="btn-secondary flex-center"
                                onClick={() => setIsAddContactOpen(true)}
                            >
                                <UserPlus size={18} className="mr-2" /> Add Contact
                            </button>
                            <button
                                className="btn-primary flex-center"
                                onClick={() => {
                                    if (contacts.length > 0) setDebtContactId(contacts[0].id || '');
                                    setIsAddDebtOpen(true);
                                }}
                            >
                                <PlusCircle size={18} className="mr-2" /> Record Debt
                            </button>
                        </div>
                    </div>

                    {/* Summary Cards */}
                    <div className="debt-grid">
                        <SummaryCard
                            title="Owed to You (Receivables)"
                            amount={metrics.totalReceivables}
                            icon={<ArrowDownLeft size={20} />}
                            color="success"
                        />
                        <SummaryCard
                            title="You Owe (Payables)"
                            amount={metrics.totalPayables}
                            icon={<ArrowUpRight size={20} />}
                            color="danger"
                        />
                        <SummaryCard
                            title="Net Position"
                            amount={metrics.netBalance}
                            icon={<Scale size={20} />}
                            color="primary"
                        />
                    </div>

                    {/* Navigation Tabs */}
                    <div className="debt-nav-tabs">
                        <button
                            className={`debt-nav-btn ${activeTab === 'contacts' ? 'active' : ''}`}
                            onClick={() => setActiveTab('contacts')}
                        >
                            <Users size={16} /> Contacts Overview ({contacts.length})
                        </button>
                        <button
                            className={`debt-nav-btn ${activeTab === 'records' ? 'active' : ''}`}
                            onClick={() => setActiveTab('records')}
                        >
                            <Receipt size={16} /> Debt Records & Logs ({debts.length})
                        </button>
                    </div>

                    {/* View 1: Contacts Grid */}
                    {activeTab === 'contacts' && (
                        <div>
                            {/* Toolbar with Show Settled Filter and Manage Contacts */}
                            <div className="contacts-toolbar">
                                <div className="contacts-toolbar-actions">
                                    <button
                                        type="button"
                                        className="btn-secondary flex-center"
                                        onClick={() => setShowSettledContacts(!showSettledContacts)}
                                        title={showSettledContacts ? 'Hide settled contacts' : 'Show settled contacts'}
                                    >
                                        <Filter size={15} className="mr-1" />
                                        {showSettledContacts
                                            ? `Hide Settled (${metrics.settledCount})`
                                            : `Show Settled (${metrics.settledCount})`}
                                    </button>
                                </div>
                                <div className="contacts-toolbar-actions">
                                    <button
                                        type="button"
                                        className="btn-secondary flex-center"
                                        onClick={() => setIsManageContactsOpen(true)}
                                    >
                                        <Settings2 size={15} className="mr-1" /> Manage Contacts
                                    </button>
                                </div>
                            </div>

                            {visibleContacts.length === 0 ? (
                                <div className="card empty-state">
                                    <Users size={48} style={{ color: 'var(--text-muted)' }} />
                                    <h3>{contacts.length === 0 ? 'No contacts added yet' : 'All contacts are settled'}</h3>
                                    <p className="text-muted" style={{ maxWidth: '400px' }}>
                                        {contacts.length === 0
                                            ? 'Add friends, family, or institutions you frequently split expenses with.'
                                            : 'All active contacts have ₱0.00 balance. Click "Show Settled" to view settled contacts.'}
                                    </p>
                                    {contacts.length === 0 ? (
                                        <button className="btn-primary" onClick={() => setIsAddContactOpen(true)}>
                                            <UserPlus size={16} className="mr-2" /> Add Your First Contact
                                        </button>
                                    ) : (
                                        <button className="btn-secondary" onClick={() => setShowSettledContacts(true)}>
                                            <Filter size={16} className="mr-2" /> Show Settled ({metrics.settledCount})
                                        </button>
                                    )}
                                </div>
                            ) : (
                                <div className="contacts-grid">
                                    {visibleContacts.map((contact) => {
                                        const bal = contact.currentBalance || 0;
                                        const isOwed = bal > 0.01;
                                        const owes = bal < -0.01;
                                        const initials = contact.name.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase();

                                        return (
                                            <div key={contact.id} className="contact-card">
                                                <div>
                                                    <div className="contact-header">
                                                        <div className="contact-info">
                                                            <div className="contact-avatar">{initials}</div>
                                                            <div>
                                                                <div className="contact-name" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                                                    <span>{contact.name}</span>
                                                                    <span className="contact-category-badge">
                                                                        {contact.category || 'Person'}
                                                                    </span>
                                                                </div>
                                                                <div className="contact-meta">
                                                                    {contact.phone || contact.email || 'No contact info'}
                                                                </div>
                                                            </div>
                                                        </div>
                                                        <div style={{ display: 'flex', gap: '2px' }}>
                                                            <button
                                                                type="button"
                                                                className="btn-action-icon"
                                                                title="Edit Contact"
                                                                onClick={() => handleOpenEditContact(contact)}
                                                            >
                                                                <Pencil size={14} />
                                                            </button>
                                                            <button
                                                                type="button"
                                                                className="btn-action-icon text-danger"
                                                                title="Delete Contact"
                                                                onClick={() => handleDeleteContact(contact)}
                                                            >
                                                                <Trash2 size={14} />
                                                            </button>
                                                        </div>
                                                    </div>

                                                    <div className={`contact-balance-box ${isOwed ? 'positive' : owes ? 'negative' : 'zero'}`}>
                                                        <span className="contact-balance-label">
                                                            {isOwed ? 'Owes You' : owes ? 'You Owe' : 'All Settled'}
                                                        </span>
                                                        <span className="contact-balance-amount">
                                                            {formatCurrency(Math.abs(bal))}
                                                        </span>
                                                    </div>

                                                    {contact.notes && (
                                                        <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginBottom: '0.75rem' }}>
                                                            {contact.notes}
                                                        </div>
                                                    )}
                                                </div>

                                                <div className="contact-actions">
                                                    <button
                                                        className="btn-secondary"
                                                        style={{ flex: 1, padding: '0.4rem', fontSize: '0.85rem' }}
                                                        onClick={() => {
                                                            setDebtContactId(contact.id!);
                                                            setDebtType('receivable');
                                                            setIsAddDebtOpen(true);
                                                        }}
                                                    >
                                                        + Record Debt
                                                    </button>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    )}

                    {/* View 2: Debt Records Table */}
                    {activeTab === 'records' && (
                        <div className="debt-table-wrapper">
                            {debts.length === 0 ? (
                                <div style={{ padding: '3rem', textAlign: 'center' }}>
                                    <Receipt size={48} style={{ color: 'var(--text-muted)', marginBottom: '1rem' }} />
                                    <h3>No debt records recorded yet</h3>
                                    <p className="text-muted">When you split receipts or record debts, they will appear here.</p>
                                </div>
                            ) : (
                                <table className="debt-table">
                                    <thead>
                                        <tr>
                                            <th>Date</th>
                                            <th>Contact</th>
                                            <th>Description</th>
                                            <th>Type</th>
                                            <th>Total</th>
                                            <th>Remaining</th>
                                            <th>Status</th>
                                            <th>Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {debts.map((record) => {
                                            const remaining = record.remainingAmount !== undefined ? record.remainingAmount : record.amount;
                                            const dateStr = record.createdAt ? new Date(record.createdAt).toLocaleDateString() : 'Recent';
                                            const isExpanded = !!expandedDebtIds[record.id!];
                                            const hasPayments = (record.amountSettled || 0) > 0.005;

                                            return (
                                                <React.Fragment key={record.id}>
                                                    <tr>
                                                        <td style={{ whiteSpace: 'nowrap', color: 'var(--text-muted)' }}>{dateStr}</td>
                                                        <td style={{ fontWeight: 600 }}>{record.contactName}</td>
                                                        <td>{record.notes || 'Shared Bill / Item'}</td>
                                                        <td>
                                                            <span style={{
                                                                fontSize: '0.8rem',
                                                                color: record.type === 'receivable' ? 'var(--success)' : 'var(--danger)',
                                                                fontWeight: 600
                                                            }}>
                                                                {record.type === 'receivable' ? 'Receivable' : 'Payable'}
                                                            </span>
                                                        </td>
                                                        <td>{formatCurrency(record.amount)}</td>
                                                        <td style={{ fontWeight: 700, color: remaining > 0 ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                                                            {formatCurrency(remaining)}
                                                        </td>
                                                        <td>
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                                                <span className={`status-pill ${record.status}`}>
                                                                    {record.status === 'settled' ? <CheckCircle2 size={12} /> : <Clock size={12} />}
                                                                    {record.status}
                                                                </span>
                                                                {hasPayments && (
                                                                    <button
                                                                        type="button"
                                                                        className={`btn-history-toggle ${isExpanded ? 'active' : ''}`}
                                                                        onClick={() => togglePaymentHistory(record.id!)}
                                                                        title={isExpanded ? 'Hide payment history' : 'Show payment history'}
                                                                    >
                                                                        <History size={11} style={{ marginRight: '3px' }} />
                                                                        {isExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                                                                    </button>
                                                                )}
                                                            </div>
                                                        </td>
                                                        <td>
                                                            <div style={{ display: 'flex', gap: '0.35rem', alignItems: 'center' }}>
                                                                {record.status !== 'settled' && (
                                                                    <button
                                                                        className="btn-settle-mini"
                                                                        onClick={() => handleOpenSettle(record)}
                                                                    >
                                                                        Settle
                                                                    </button>
                                                                )}
                                                                <button
                                                                    type="button"
                                                                    className="btn-action-icon"
                                                                    title="Edit debt record"
                                                                    onClick={() => handleOpenEditDebt(record)}
                                                                >
                                                                    <Pencil size={14} />
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    className="btn-action-icon text-danger"
                                                                    title="Delete debt record"
                                                                    disabled={deletingDebtId === record.id}
                                                                    onClick={() => handleDeleteDebt(record)}
                                                                >
                                                                    <Trash2 size={14} />
                                                                </button>
                                                            </div>
                                                        </td>
                                                    </tr>
                                                    {isExpanded && record.id && (
                                                        <tr className="debt-payment-history-row">
                                                            <td colSpan={8} style={{ padding: 0 }}>
                                                                <DebtPaymentHistoryDrawer
                                                                    debt={record}
                                                                    userId={user!.uid}
                                                                    onRevertSuccess={loadData}
                                                                />
                                                            </td>
                                                        </tr>
                                                    )}
                                                </React.Fragment>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            )}
                        </div>
                    )}
                </main>
            </div>

            {/* MODAL 1: ADD CONTACT (with Category & Collapsible Opening Debt) */}
            {isAddContactOpen && (
                <div className="modal-backdrop" onClick={() => setIsAddContactOpen(false)}>
                    <div className="modal-card" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3><UserPlus size={18} color="var(--accent-primary)" /> New Contact</h3>
                            <button className="modal-close-btn" onClick={() => setIsAddContactOpen(false)}><X size={18} /></button>
                        </div>
                        <form onSubmit={handleCreateContact}>
                            <div className="modal-body">
                                {contactError && <div className="modal-error-banner">{contactError}</div>}
                                <div className="form-group">
                                    <label>Full Name *</label>
                                    <input
                                        type="text"
                                        placeholder="e.g. Marven Manzano"
                                        value={contactName}
                                        onChange={(e) => {
                                            setContactName(e.target.value);
                                            if (contactError) setContactError(null);
                                        }}
                                        required
                                    />
                                </div>
                                <div className="form-group">
                                    <label>Category</label>
                                    <select
                                        value={contactCategory}
                                        onChange={(e) => setContactCategory(e.target.value)}
                                    >
                                        {mergedCategories.map(cat => (
                                            <option key={cat} value={cat}>{cat}</option>
                                        ))}
                                        <option value="__custom__">+ Custom Category...</option>
                                    </select>
                                    {contactCategory === '__custom__' && (
                                        <input
                                            type="text"
                                            placeholder="Enter custom category (e.g. Landlord, Roommate)"
                                            value={customCategory}
                                            onChange={(e) => setCustomCategory(e.target.value)}
                                            style={{ marginTop: '0.4rem' }}
                                            required
                                        />
                                    )}
                                </div>
                                <div className="form-row-2col">
                                    <div className="form-group">
                                        <label>Phone Number (Optional)</label>
                                        <input
                                            type="tel"
                                            placeholder="e.g. 0917 123 4567"
                                            value={contactPhone}
                                            onChange={(e) => setContactPhone(e.target.value)}
                                        />
                                    </div>
                                    <div className="form-group">
                                        <label>Email (Optional)</label>
                                        <input
                                            type="email"
                                            placeholder="e.g. friend@example.com"
                                            value={contactEmail}
                                            onChange={(e) => {
                                                setContactEmail(e.target.value);
                                                if (contactError) setContactError(null);
                                            }}
                                        />
                                    </div>
                                </div>
                                <div className="form-group">
                                    <label>Notes</label>
                                    <input
                                        type="text"
                                        placeholder="e.g. Colleague, roommate"
                                        value={contactNotes}
                                        onChange={(e) => setContactNotes(e.target.value)}
                                    />
                                </div>

                                {/* Collapsible Opening Debt Section */}
                                <div className="collapsible-section">
                                    <button
                                        type="button"
                                        className="collapsible-section-toggle"
                                        onClick={() => setIsOpeningDebtExpanded(!isOpeningDebtExpanded)}
                                    >
                                        <span>Add Opening Debt (Optional)</span>
                                        {isOpeningDebtExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                                    </button>
                                    {isOpeningDebtExpanded && (
                                        <div className="collapsible-section-body">
                                            <div className="form-row-2col">
                                                <div className="form-group">
                                                    <label>Direction</label>
                                                    <select
                                                        value={openingDebtType}
                                                        onChange={(e) => setOpeningDebtType(e.target.value as 'receivable' | 'payable')}
                                                    >
                                                        <option value="receivable">They owe me (Receivable)</option>
                                                        <option value="payable">I owe them (Payable)</option>
                                                    </select>
                                                </div>
                                                <div className="form-group">
                                                    <label>Amount (PHP) *</label>
                                                    <input
                                                        type="number"
                                                        step="0.01"
                                                        placeholder="0.00"
                                                        value={openingDebtAmount}
                                                        onChange={(e) => setOpeningDebtAmount(e.target.value)}
                                                    />
                                                </div>
                                            </div>
                                            <div className="form-row-2col">
                                                <div className="form-group">
                                                    <label>Funding Account (Optional)</label>
                                                    <select
                                                        value={openingDebtAccountId}
                                                        onChange={(e) => setOpeningDebtAccountId(e.target.value)}
                                                    >
                                                        <option value="unlinked">Unlinked / Historical IOU (No account balance change)</option>
                                                        {(() => {
                                                            const hierarchy = buildAccountHierarchy(accounts);
                                                            return (
                                                                <React.Fragment>
                                                                    {hierarchy.parentGroups.map(group => (
                                                                        <React.Fragment key={group.account.id}>
                                                                            <option disabled value="">
                                                                                ── {group.account.name} ──
                                                                            </option>
                                                                            {group.children.map(child => (
                                                                                <option key={child.id} value={child.id}>
                                                                                    &nbsp;&nbsp;&nbsp;&nbsp;{child.name} ({child.type})
                                                                                </option>
                                                                            ))}
                                                                        </React.Fragment>
                                                                    ))}
                                                                    {hierarchy.standaloneAccounts.map(acc => (
                                                                        <option key={acc.id} value={acc.id}>
                                                                            {acc.name} ({acc.type})
                                                                        </option>
                                                                    ))}
                                                                </React.Fragment>
                                                            );
                                                        })()}
                                                    </select>
                                                </div>
                                                <div className="form-group">
                                                    <label>Due Date (Optional)</label>
                                                    <input
                                                        type="date"
                                                        value={openingDebtDueDate}
                                                        onChange={(e) => setOpeningDebtDueDate(e.target.value)}
                                                    />
                                                </div>
                                            </div>
                                            <div className="form-group">
                                                <label>Description</label>
                                                <input
                                                    type="text"
                                                    placeholder="Opening Balance"
                                                    value={openingDebtNotes}
                                                    onChange={(e) => setOpeningDebtNotes(e.target.value)}
                                                />
                                            </div>
                                        </div>
                                    )}
                                </div>
                            </div>
                            <div className="modal-footer">
                                <button type="button" className="btn-secondary" onClick={() => { setIsAddContactOpen(false); setContactError(null); }}>Cancel</button>
                                <button type="submit" className="btn-primary" disabled={isSubmitting || !contactName.trim()}>
                                    {isSubmitting ? 'Saving...' : 'Save Contact'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* MODAL 2: ADD MANUAL DEBT */}
            {isAddDebtOpen && (
                <div className="modal-backdrop" onClick={() => { setIsAddDebtOpen(false); setDebtError(null); }}>
                    <div className="modal-card" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3><PlusCircle size={18} color="var(--accent-primary)" /> Record Debt / Receivable</h3>
                            <button className="modal-close-btn" onClick={() => { setIsAddDebtOpen(false); setDebtError(null); }}><X size={18} /></button>
                        </div>
                        <form onSubmit={handleCreateDebt}>
                            <div className="modal-body">
                                {debtError && <div className="modal-error-banner">{debtError}</div>}
                                <div className="form-group">
                                    <label>Contact *</label>
                                    <select
                                        value={debtContactId}
                                        onChange={(e) => {
                                            setDebtContactId(e.target.value);
                                            if (debtError) setDebtError(null);
                                        }}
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
                                    <select
                                        value={debtType}
                                        onChange={(e) => setDebtType(e.target.value as 'receivable' | 'payable')}
                                    >
                                        <option value="receivable">They owe me (Receivable)</option>
                                        <option value="payable">I owe them (Payable)</option>
                                    </select>
                                </div>
                                <div className="form-group">
                                    <label>Amount (PHP) *</label>
                                    <input
                                        type="number"
                                        step="0.01"
                                        placeholder="0.00"
                                        value={debtAmount}
                                        onChange={(e) => {
                                            setDebtAmount(e.target.value);
                                            if (debtError) setDebtError(null);
                                        }}
                                        required
                                    />
                                </div>
                                <div className="form-group">
                                    <label>Linked Account / Wallet (Optional)</label>
                                    <select
                                        value={debtAccountId}
                                        onChange={(e) => setDebtAccountId(e.target.value)}
                                    >
                                        <option value="unlinked">Unlinked / Historical IOU (No account balance change)</option>
                                        {(() => {
                                            const hierarchy = buildAccountHierarchy(accounts);
                                            return (
                                                <React.Fragment>
                                                    {hierarchy.parentGroups.map(group => (
                                                        <React.Fragment key={group.account.id}>
                                                            <option disabled value="">
                                                                ── {group.account.name} ──
                                                            </option>
                                                            {group.children.map(child => (
                                                                <option key={child.id} value={child.id}>
                                                                    &nbsp;&nbsp;&nbsp;&nbsp;{child.name} ({child.type})
                                                                </option>
                                                            ))}
                                                        </React.Fragment>
                                                    ))}
                                                    {hierarchy.standaloneAccounts.map(acc => (
                                                        <option key={acc.id} value={acc.id}>
                                                            {acc.name} ({acc.type})
                                                        </option>
                                                    ))}
                                                </React.Fragment>
                                            );
                                        })()}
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
                                <button type="button" className="btn-secondary" onClick={() => { setIsAddDebtOpen(false); setDebtError(null); }}>Cancel</button>
                                <button type="submit" className="btn-primary" disabled={isSubmitting || !debtAmount}>
                                    {isSubmitting ? 'Saving...' : 'Record'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* MODAL 3: SETTLE DEBT / RECORD REPAYMENT */}
            {settlingDebt && (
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
                                        Remaining: <strong>{formatCurrency(settlingDebt.remainingAmount !== undefined ? settlingDebt.remainingAmount : settlingDebt.amount)}</strong>
                                    </div>
                                </div>

                                <div className="form-group">
                                    <label>Payment Amount (PHP) *</label>
                                    <input
                                        type="number"
                                        step="0.01"
                                        value={paymentAmount}
                                        onChange={(e) => setPaymentAmount(e.target.value)}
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
                                        {(() => {
                                            const hierarchy = buildAccountHierarchy(accounts);
                                            return (
                                                <React.Fragment>
                                                    {hierarchy.parentGroups.map(group => (
                                                        <React.Fragment key={group.account.id}>
                                                            <option disabled value="">
                                                                ── {group.account.name} ──
                                                            </option>
                                                            {group.children.map(child => (
                                                                <option key={child.id} value={child.id}>
                                                                    &nbsp;&nbsp;&nbsp;&nbsp;{child.name} ({child.type})
                                                                </option>
                                                            ))}
                                                        </React.Fragment>
                                                    ))}
                                                    {hierarchy.standaloneAccounts.map(acc => (
                                                        <option key={acc.id} value={acc.id}>
                                                            {acc.name} ({acc.type})
                                                        </option>
                                                    ))}
                                                </React.Fragment>
                                            );
                                        })()}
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
            )}

            {/* MODAL 4: EDIT DEBT RECORD */}
            {editingDebt && (
                <div className="modal-backdrop" onClick={() => { setEditingDebt(null); setEditDebtError(null); }}>
                    <div className="modal-card" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3><Pencil size={18} color="var(--accent-primary)" /> Edit Debt Record</h3>
                            <button className="modal-close-btn" onClick={() => { setEditingDebt(null); setEditDebtError(null); }}><X size={18} /></button>
                        </div>
                        <form onSubmit={handleSaveEditDebt}>
                            <div className="modal-body">
                                {editDebtError && <div className="modal-error-banner">{editDebtError}</div>}

                                {(editingDebt.amountSettled || 0) > 0.005 && (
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
                                        required
                                    >
                                        {contacts.map((c) => (
                                            <option key={c.id} value={c.id}>{c.name}</option>
                                        ))}
                                    </select>
                                    {editDebtContactId !== editingDebt.contactId && (
                                        <div style={{ fontSize: '0.75rem', color: 'var(--accent-fg)', marginTop: '4px' }}>
                                            Transferring will move the remaining balance ({formatCurrency(editingDebt.remainingAmount !== undefined ? editingDebt.remainingAmount : editingDebt.amount)}) to the newly selected contact.
                                        </div>
                                    )}
                                </div>

                                <div className="form-group">
                                    <label>Amount (PHP) *</label>
                                    <input
                                        type="number"
                                        step="0.01"
                                        value={editDebtAmount}
                                        onChange={(e) => setEditDebtAmount(e.target.value)}
                                        disabled={(editingDebt.amountSettled || 0) > 0.005}
                                        required
                                    />
                                </div>

                                <div className="form-group">
                                    <label>Linked Account / Wallet</label>
                                    <select
                                        value={editDebtAccountId}
                                        onChange={(e) => setEditDebtAccountId(e.target.value)}
                                        disabled={(editingDebt.amountSettled || 0) > 0.005}
                                    >
                                        <option value="unlinked">Unlinked / Historical IOU (No account balance change)</option>
                                        {(() => {
                                            const hierarchy = buildAccountHierarchy(accounts);
                                            return (
                                                <React.Fragment>
                                                    {hierarchy.parentGroups.map(group => (
                                                        <React.Fragment key={group.account.id}>
                                                            <option disabled value="">
                                                                ── {group.account.name} ──
                                                            </option>
                                                            {group.children.map(child => (
                                                                <option key={child.id} value={child.id}>
                                                                    &nbsp;&nbsp;&nbsp;&nbsp;{child.name} ({child.type})
                                                                </option>
                                                            ))}
                                                        </React.Fragment>
                                                    ))}
                                                    {hierarchy.standaloneAccounts.map(acc => (
                                                        <option key={acc.id} value={acc.id}>
                                                            {acc.name} ({acc.type})
                                                        </option>
                                                    ))}
                                                </React.Fragment>
                                            );
                                        })()}
                                    </select>
                                </div>

                                <div className="form-group">
                                    <label>Description / Notes</label>
                                    <input
                                        type="text"
                                        value={editDebtNotes}
                                        onChange={(e) => setEditDebtNotes(e.target.value)}
                                    />
                                </div>

                                <div className="form-group">
                                    <label>Due Date (Optional)</label>
                                    <input
                                        type="date"
                                        value={editDebtDueDate}
                                        onChange={(e) => setEditDebtDueDate(e.target.value)}
                                    />
                                </div>
                            </div>
                            <div className="modal-footer">
                                <button type="button" className="btn-secondary" onClick={() => { setEditingDebt(null); setEditDebtError(null); }}>Cancel</button>
                                <button type="submit" className="btn-primary" disabled={isSubmitting}>
                                    {isSubmitting ? 'Saving...' : 'Save Changes'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* MODAL 5: MANAGE CONTACTS */}
            {isManageContactsOpen && (
                <div className="modal-backdrop" onClick={() => setIsManageContactsOpen(false)}>
                    <div className="modal-card wide-modal" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3><Settings2 size={18} color="var(--accent-primary)" /> Manage Contacts</h3>
                            <button className="modal-close-btn" onClick={() => setIsManageContactsOpen(false)}><X size={18} /></button>
                        </div>
                        <div className="modal-body" style={{ maxHeight: '70vh', overflowY: 'auto' }}>
                            <table className="manage-contacts-table">
                                <thead>
                                    <tr>
                                        <th>Name</th>
                                        <th>Category</th>
                                        <th>Balance</th>
                                        <th>Active Debts</th>
                                        <th>Actions</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {contacts.map((contact) => {
                                        const bal = contact.currentBalance || 0;
                                        const activeDebtsCount = debts.filter(
                                            d => d.contactId === contact.id && (d.status !== 'settled' || (d.remainingAmount && d.remainingAmount > 0.005))
                                        ).length;
                                        return (
                                            <tr key={contact.id}>
                                                <td style={{ fontWeight: 600 }}>{contact.name}</td>
                                                <td>
                                                    <span className="contact-category-badge">
                                                        {contact.category || 'Person'}
                                                    </span>
                                                </td>
                                                <td style={{ fontWeight: 600, color: bal > 0.01 ? 'var(--success)' : bal < -0.01 ? 'var(--danger)' : 'var(--fg-muted)' }}>
                                                    {formatCurrency(bal)}
                                                </td>
                                                <td>{activeDebtsCount} active</td>
                                                <td>
                                                    <div style={{ display: 'flex', gap: '0.35rem' }}>
                                                        <button
                                                            type="button"
                                                            className="btn-action-icon"
                                                            title="Edit Contact"
                                                            onClick={() => {
                                                                setIsManageContactsOpen(false);
                                                                handleOpenEditContact(contact);
                                                            }}
                                                        >
                                                            <Pencil size={14} />
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className="btn-action-icon text-danger"
                                                            title="Delete Contact"
                                                            onClick={() => handleDeleteContact(contact)}
                                                        >
                                                            <Trash2 size={14} />
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                        <div className="modal-footer">
                            <button type="button" className="btn-secondary" onClick={() => setIsManageContactsOpen(false)}>Close</button>
                        </div>
                    </div>
                </div>
            )}

            {/* MODAL 6: EDIT CONTACT */}
            {editingContact && (
                <div className="modal-backdrop" onClick={() => { setEditingContact(null); setEditContactError(null); }}>
                    <div className="modal-card" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3><Pencil size={18} color="var(--accent-primary)" /> Edit Contact</h3>
                            <button className="modal-close-btn" onClick={() => { setEditingContact(null); setEditContactError(null); }}><X size={18} /></button>
                        </div>
                        <form onSubmit={handleSaveEditContact}>
                            <div className="modal-body">
                                {editContactError && <div className="modal-error-banner">{editContactError}</div>}
                                <div className="form-group">
                                    <label>Full Name *</label>
                                    <input
                                        type="text"
                                        value={editContactName}
                                        onChange={(e) => setEditContactName(e.target.value)}
                                        required
                                    />
                                </div>
                                <div className="form-group">
                                    <label>Category</label>
                                    <select
                                        value={editContactCategory}
                                        onChange={(e) => setEditContactCategory(e.target.value)}
                                    >
                                        {mergedCategories.map(cat => (
                                            <option key={cat} value={cat}>{cat}</option>
                                        ))}
                                        <option value="__custom__">+ Custom Category...</option>
                                    </select>
                                    {editContactCategory === '__custom__' && (
                                        <input
                                            type="text"
                                            placeholder="Enter custom category"
                                            value={editCustomCategory}
                                            onChange={(e) => setEditCustomCategory(e.target.value)}
                                            style={{ marginTop: '0.4rem' }}
                                            required
                                        />
                                    )}
                                </div>
                                <div className="form-row-2col">
                                    <div className="form-group">
                                        <label>Phone Number</label>
                                        <input
                                            type="tel"
                                            value={editContactPhone}
                                            onChange={(e) => setEditContactPhone(e.target.value)}
                                        />
                                    </div>
                                    <div className="form-group">
                                        <label>Email</label>
                                        <input
                                            type="email"
                                            value={editContactEmail}
                                            onChange={(e) => setEditContactEmail(e.target.value)}
                                        />
                                    </div>
                                </div>
                                <div className="form-group">
                                    <label>Notes</label>
                                    <input
                                        type="text"
                                        value={editContactNotes}
                                        onChange={(e) => setEditContactNotes(e.target.value)}
                                    />
                                </div>
                            </div>
                            <div className="modal-footer">
                                <button type="button" className="btn-secondary" onClick={() => { setEditingContact(null); setEditContactError(null); }}>Cancel</button>
                                <button type="submit" className="btn-primary" disabled={isSubmitting || !editContactName.trim()}>
                                    {isSubmitting ? 'Saving...' : 'Save Changes'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}
