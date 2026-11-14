/**
 * @purpose Edit Contact modal for the Debt Tracker: renames, re-categorizes (preset or custom category),
 *          and updates contact info/notes for an existing counterparty.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant Contact balances are never edited here; only descriptive fields are mutable.
 *
 * @sideEffects Calls updateContact in Firestore.
 */

import React, { useState, useMemo, useImperativeHandle } from 'react';
import { Pencil, X } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useFinancialData } from '../../context/FinancialDataContext';
import { validateContactForm } from '../../utils/validators';
import { updateContact, resolveMergedCategories, type Contact } from '../../firebase/db';
import { DEFAULT_CONTACT_CATEGORIES } from '../../types/accounting';

/**
 * @purpose Imperative handle for opening the Edit Contact modal pre-filled with a contact.
 */
export interface EditContactModalHandle {
    open: (contact: Contact) => void;
}

/**
 * @purpose Modal form for editing a contact's descriptive fields; unknown categories open in custom-category mode.
 *
 * @primitive Contact (Domain: EXP)
 *
 * @invariant Custom category falls back to 'Person' when left blank.
 *
 * @sideEffects Calls updateContact, then the onSaved refresh callback.
 */
export default function EditContactModal({ ref, onSaved }: { ref: React.Ref<EditContactModalHandle>; onSaved: () => Promise<void> }) {
    const { user } = useAuth();
    const { contacts } = useFinancialData();
    const mergedCategories = useMemo(() => resolveMergedCategories(DEFAULT_CONTACT_CATEGORIES, contacts), [contacts]);
    const [editingContact, setEditingContact] = useState<Contact | null>(null);
    const [editContactError, setEditContactError] = useState<string | null>(null);
    const [editContactName, setEditContactName] = useState('');
    const [editContactEmail, setEditContactEmail] = useState('');
    const [editContactPhone, setEditContactPhone] = useState('');
    const [editContactCategory, setEditContactCategory] = useState<string>('Person');
    const [editCustomCategory, setEditCustomCategory] = useState<string>('');
    const [editContactNotes, setEditContactNotes] = useState('');
    const [isSubmitting, setIsSubmitting] = useState(false);

    useImperativeHandle(ref, () => ({
        open: (contact: Contact) => {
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
        }
    }), [mergedCategories]);

    const close = () => { setEditingContact(null); setEditContactError(null); };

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
            await onSaved();
        } catch (err: unknown) {
            console.error('Error updating contact:', err);
            const msg = err instanceof Error ? err.message : 'Failed to update contact. Please try again.';
            setEditContactError(msg);
        } finally {
            setIsSubmitting(false);
        }
    };

    if (!editingContact) return null;

    return (
        <div className="modal-backdrop" onClick={close}>
            <div className="modal-card" onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                    <h3><Pencil size={18} color="var(--accent-primary)" /> Edit Contact</h3>
                    <button className="modal-close-btn" onClick={close}><X size={18} /></button>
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
                        <button type="button" className="btn-secondary" onClick={close}>Cancel</button>
                        <button type="submit" className="btn-primary" disabled={isSubmitting || !editContactName.trim()}>
                            {isSubmitting ? 'Saving...' : 'Save Changes'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}
