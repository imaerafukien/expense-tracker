/**
 * @purpose Contacts Overview tab panel for the Debt Tracker: settled-contacts filter toolbar,
 *          empty states, and the contact balance card grid with per-contact quick actions.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant A contact is "settled" when |currentBalance| < 0.01; settled contacts are hidden by default.
 *
 * @sideEffects None; all mutations are delegated to the page via callbacks.
 *
 * @whyNot Unmounting on tab switch: the panel stays mounted (rendering nothing while inactive) so the
 *         show-settled toggle survives tab switches exactly as it did when the state lived in the page.
 */

import { useState, useMemo } from 'react';
import { Users, UserPlus, Filter, Settings2, Pencil, Trash2 } from 'lucide-react';
import { useFinancialData } from '../../context/FinancialDataContext';
import { formatCurrency } from '../../utils/formatters';
import type { Contact } from '../../firebase/db';

/**
 * @purpose Callbacks and visibility for the Contacts Overview tab panel.
 */
export interface ContactsOverviewSectionProps {
    isActive: boolean;
    onAddContact: () => void;
    onManageContacts: () => void;
    onEditContact: (contact: Contact) => void;
    onDeleteContact: (contact: Contact) => void;
    onRecordDebt: (contactId: string) => void;
}

/**
 * @purpose Renders the contacts toolbar, empty state, or contact card grid for the active Contacts tab.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant Card balance label: > 0.01 "Owes You", < -0.01 "You Owe", otherwise "All Settled".
 *
 * @sideEffects None.
 */
export default function ContactsOverviewSection({
    isActive,
    onAddContact,
    onManageContacts,
    onEditContact,
    onDeleteContact,
    onRecordDebt
}: ContactsOverviewSectionProps) {
    const { contacts } = useFinancialData();
    // Settled contacts toggle (default FALSE: hides settled contacts)
    const [showSettledContacts, setShowSettledContacts] = useState(false);

    const settledCount = useMemo(
        () => contacts.filter(c => Math.abs(c.currentBalance || 0) < 0.01).length,
        [contacts]
    );

    const visibleContacts = useMemo(() => {
        if (showSettledContacts) {
            return contacts;
        }
        return contacts.filter(c => Math.abs(c.currentBalance || 0) >= 0.01);
    }, [contacts, showSettledContacts]);

    if (!isActive) return null;

    return (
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
                            ? `Hide Settled (${settledCount})`
                            : `Show Settled (${settledCount})`}
                    </button>
                </div>
                <div className="contacts-toolbar-actions">
                    <button
                        type="button"
                        className="btn-secondary flex-center"
                        onClick={onManageContacts}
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
                        <button className="btn-primary" onClick={onAddContact}>
                            <UserPlus size={16} className="mr-2" /> Add Your First Contact
                        </button>
                    ) : (
                        <button className="btn-secondary" onClick={() => setShowSettledContacts(true)}>
                            <Filter size={16} className="mr-2" /> Show Settled ({settledCount})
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
                                                onClick={() => onEditContact(contact)}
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
                                        onClick={() => onRecordDebt(contact.id!)}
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
    );
}
