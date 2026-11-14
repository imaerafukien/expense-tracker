/**
 * @purpose Contact directory modals for the Debt Tracker: New Contact (with collapsible opening-debt
 *          2-column grid) and Manage Contacts (tabular directory with edit/delete actions).
 *          Each modal owns its open state and form state, exposing only an imperative `open()` handle.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant 1. A contact with an opening debt is created atomically together with that debt.
 * @invariant 2. New-contact form state persists across close/reopen and is cleared only after a successful save.
 *
 * @sideEffects Creates contacts (optionally with an opening debt record) via `firebase/db`.
 */

import React, { useState, useMemo, useImperativeHandle } from 'react';
import { UserPlus, Settings2, Pencil, Trash2, X, ChevronDown, ChevronRight } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useFinancialData } from '../../context/FinancialDataContext';
import { formatCurrency } from '../../utils/formatters';
import { validateContactForm, validateOpeningDebtForm } from '../../utils/validators';
import {
    addContact,
    addContactWithOpeningDebt,
    resolveMergedCategories,
    type Contact,
    type DebtRecord
} from '../../firebase/db';
import { DEFAULT_CONTACT_CATEGORIES } from '../../types/accounting';
import AccountHierarchyOptions from './AccountHierarchyOptions';

/**
 * @purpose Imperative handle for opening a parameterless modal.
 */
export interface OpenableModalHandle {
    open: () => void;
}

/**
 * @purpose Modal for creating a new contact with category, contact info, and an optional opening debt balance.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant Opening debt is validated independently and only persisted when enabled with amount > 0.
 *
 * @sideEffects Calls addContact or addContactWithOpeningDebt (atomic contact + debt + account write).
 */
export function NewContactModal({ ref, onSaved }: { ref: React.Ref<OpenableModalHandle>; onSaved: () => Promise<void> }) {
    const { user } = useAuth();
    const { contacts, accounts } = useFinancialData();
    const mergedCategories = useMemo(() => resolveMergedCategories(DEFAULT_CONTACT_CATEGORIES, contacts), [contacts]);
    const [isOpen, setIsOpen] = useState(false);
    const [contactError, setContactError] = useState<string | null>(null);
    const [contactName, setContactName] = useState('');
    const [contactEmail, setContactEmail] = useState('');
    const [contactPhone, setContactPhone] = useState('');
    const [contactNotes, setContactNotes] = useState('');
    const [contactCategory, setContactCategory] = useState<string>('Person');
    const [customCategory, setCustomCategory] = useState<string>('');
    const [isOpeningDebtExpanded, setIsOpeningDebtExpanded] = useState(false);
    const [openingDebtType, setOpeningDebtType] = useState<'receivable' | 'payable'>('receivable');
    const [openingDebtAmount, setOpeningDebtAmount] = useState('');
    const [openingDebtAccountId, setOpeningDebtAccountId] = useState('unlinked');
    const [openingDebtNotes, setOpeningDebtNotes] = useState('Opening Balance');
    const [openingDebtDueDate, setOpeningDebtDueDate] = useState('');
    const [isSubmitting, setIsSubmitting] = useState(false);

    useImperativeHandle(ref, () => ({ open: () => setIsOpen(true) }), []);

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
            setIsOpen(false);
            await onSaved();
        } catch (err: unknown) {
            console.error('Error adding contact:', err);
            const msg = err instanceof Error ? err.message : 'Failed to add contact. Please try again.';
            setContactError(msg);
        } finally {
            setIsSubmitting(false);
        }
    };

    if (!isOpen) return null;

    return (
        <div className="modal-backdrop" onClick={() => setIsOpen(false)}>
            <div className="modal-card" onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                    <h3><UserPlus size={18} color="var(--accent-primary)" /> New Contact</h3>
                    <button className="modal-close-btn" onClick={() => setIsOpen(false)}><X size={18} /></button>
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
                                                <AccountHierarchyOptions accounts={accounts} />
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
                        <button type="button" className="btn-secondary" onClick={() => { setIsOpen(false); setContactError(null); }}>Cancel</button>
                        <button type="submit" className="btn-primary" disabled={isSubmitting || !contactName.trim()}>
                            {isSubmitting ? 'Saving...' : 'Save Contact'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}

/**
 * @purpose Wide modal listing every contact with category, balance, active-debt count, and edit/delete actions.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant Active-debt count includes any non-settled debt or any debt with remainingAmount > 0.005.
 *
 * @sideEffects None directly; delegates edit/delete to the page via callbacks (edit closes this modal first).
 */
export function ManageContactsModal({
    ref,
    debts,
    onEditContact,
    onDeleteContact
}: {
    ref: React.Ref<OpenableModalHandle>;
    debts: DebtRecord[];
    onEditContact: (contact: Contact) => void;
    onDeleteContact: (contact: Contact) => void;
}) {
    const { contacts } = useFinancialData();
    const [isOpen, setIsOpen] = useState(false);

    useImperativeHandle(ref, () => ({ open: () => setIsOpen(true) }), []);

    if (!isOpen) return null;

    return (
        <div className="modal-backdrop" onClick={() => setIsOpen(false)}>
            <div className="modal-card wide-modal" onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                    <h3><Settings2 size={18} color="var(--accent-primary)" /> Manage Contacts</h3>
                    <button className="modal-close-btn" onClick={() => setIsOpen(false)}><X size={18} /></button>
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
                                                        setIsOpen(false);
                                                        onEditContact(contact);
                                                    }}
                                                >
                                                    <Pencil size={14} />
                                                </button>
                                                <button
                                                    type="button"
                                                    className="btn-action-icon text-danger"
                                                    title="Delete Contact"
                                                    onClick={() => onDeleteContact(contact)}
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
                    <button type="button" className="btn-secondary" onClick={() => setIsOpen(false)}>Close</button>
                </div>
            </div>
        </div>
    );
}
