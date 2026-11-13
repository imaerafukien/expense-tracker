import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import SummaryCard from '../components/SummaryCard';
import { formatCurrency } from '../utils/formatters';
import { validateContactForm, validateDebtForm, validatePositiveAmount } from '../utils/validators';
import {
    addContact,
    getDebtRecords,
    subscribeToDebtRecords,
    addDebtRecord,
    recordDebtPayment,
    deleteDebtRecord,
    type DebtRecord
} from '../firebase/db';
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
    Trash2
} from 'lucide-react';
import './DebtTrackerPage.css';

export default function DebtTrackerPage() {
    const { user } = useAuth();
    const { contacts, accounts } = useFinancialData();
    const [debts, setDebts] = useState<DebtRecord[]>([]);
    const [activeTab, setActiveTab] = useState<'contacts' | 'records'>('contacts');

    // Modals
    const [isAddContactOpen, setIsAddContactOpen] = useState(false);
    const [isAddDebtOpen, setIsAddDebtOpen] = useState(false);
    const [settlingDebt, setSettlingDebt] = useState<DebtRecord | null>(null);

    // Validation & Error States
    const [contactError, setContactError] = useState<string | null>(null);
    const [debtError, setDebtError] = useState<string | null>(null);
    const [settleError, setSettleError] = useState<string | null>(null);

    // Form States
    const [contactName, setContactName] = useState('');
    const [contactEmail, setContactEmail] = useState('');
    const [contactPhone, setContactPhone] = useState('');
    const [contactNotes, setContactNotes] = useState('');

    const [debtContactId, setDebtContactId] = useState('');
    const [debtType, setDebtType] = useState<'receivable' | 'payable'>('receivable');
    const [debtAmount, setDebtAmount] = useState('');
    const [debtNotes, setDebtNotes] = useState('');
    const [debtAccountId, setDebtAccountId] = useState('');

    const [paymentAmount, setPaymentAmount] = useState('');
    const [paymentAccountId, setPaymentAccountId] = useState('');
    const [paymentNote, setPaymentNote] = useState('');

    const [isSubmitting, setIsSubmitting] = useState(false);
    const [deletingDebtId, setDeletingDebtId] = useState<string | null>(null);

    const leafAccounts = useMemo(() => getLeafAccounts(accounts), [accounts]);
    const defaultLeafAccount = useMemo(() => {
        return leafAccounts.find(acc => acc.isDefault) || leafAccounts.find(acc => acc.type === 'wallet') || leafAccounts[0] || accounts[0];
    }, [leafAccounts, accounts]);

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

        return {
            totalReceivables,
            totalPayables,
            netBalance: totalReceivables - totalPayables,
            activeCount: contacts.filter(c => Math.abs(c.currentBalance || 0) > 0.01).length
        };
    }, [debts, contacts]);

    // Actions
    const handleCreateContact = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) return;
        setContactError(null);

        const validation = validateContactForm({
            name: contactName,
            email: contactEmail,
            phone: contactPhone,
            notes: contactNotes
        });

        if (!validation.isValid || !validation.sanitizedData) {
            const firstErr = Object.values(validation.errors)[0];
            setContactError(firstErr || 'Please check contact information.');
            return;
        }

        setIsSubmitting(true);
        try {
            const clean = validation.sanitizedData;
            await addContact({
                userId: user.uid,
                name: clean.name,
                email: clean.email,
                phone: clean.phone,
                notes: clean.notes,
                currentBalance: 0
            });

            setContactName('');
            setContactEmail('');
            setContactPhone('');
            setContactNotes('');
            setContactError(null);
            setIsAddContactOpen(false);
            await loadData();
        } catch (err) {
            console.error('Error adding contact:', err);
            setContactError('Failed to add contact. Please try again.');
        } finally {
            setIsSubmitting(false);
        }
    };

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

    const handleOpenSettle = (record: DebtRecord) => {
        setSettlingDebt(record);
        setPaymentAmount((record.remainingAmount || record.amount).toString());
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
                            {contacts.length === 0 ? (
                                <div className="card empty-state" style={{ padding: '3rem', textAlign: 'center' }}>
                                    <Users size={48} style={{ color: 'var(--text-muted)', marginBottom: '1rem' }} />
                                    <h3>No contacts added yet</h3>
                                    <p className="text-muted" style={{ maxWidth: '400px', margin: '0 auto 1.5rem auto' }}>
                                        Add friends, family, or colleagues you frequently split expenses with.
                                    </p>
                                    <button className="btn-primary" onClick={() => setIsAddContactOpen(true)}>
                                        <UserPlus size={16} className="mr-2" /> Add Your First Contact
                                    </button>
                                </div>
                            ) : (
                                <div className="contacts-grid">
                                    {contacts.map((contact) => {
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
                                                                <div className="contact-name">{contact.name}</div>
                                                                <div className="contact-meta">
                                                                    {contact.phone || contact.email || 'No contact info'}
                                                                </div>
                                                            </div>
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

                                            return (
                                                <tr key={record.id}>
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
                                                        <span className={`status-pill ${record.status}`}>
                                                            {record.status === 'settled' ? <CheckCircle2 size={12} /> : <Clock size={12} />}
                                                            {record.status}
                                                        </span>
                                                    </td>
                                                    <td>
                                                        <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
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
                                                                className="btn-delete-mini"
                                                                style={{
                                                                    background: 'transparent',
                                                                    border: 'none',
                                                                    color: 'var(--text-muted)',
                                                                    cursor: 'pointer',
                                                                    padding: '4px',
                                                                    borderRadius: '4px',
                                                                    display: 'inline-flex',
                                                                    alignItems: 'center'
                                                                }}
                                                                title="Delete debt record"
                                                                disabled={deletingDebtId === record.id}
                                                                onClick={() => handleDeleteDebt(record)}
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
                            )}
                        </div>
                    )}
                </main>
            </div>

            {/* MODAL 1: ADD CONTACT */}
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
                                <div className="form-group">
                                    <label>Notes</label>
                                    <input
                                        type="text"
                                        placeholder="e.g. Colleague, roommate"
                                        value={contactNotes}
                                        onChange={(e) => setContactNotes(e.target.value)}
                                    />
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
                                        Remaining: <strong>{formatCurrency(settlingDebt.remainingAmount || settlingDebt.amount)}</strong>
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
        </div>
    );
}
