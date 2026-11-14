/**
 * @purpose Debt Tracker and Counterparty Receivables/Payables Management Page.
 *          Orchestrates real-time debt subscriptions, top-level receivable/payable summary metrics,
 *          tab navigation between the Contacts Overview and Debt Ledger sections, and imperative
 *          coordination of the contact and debt lifecycle modals.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Contacts with active unsettled debts or non-zero balances cannot be deleted (enforced via canDeleteContactSafely).
 *
 * @sideEffects Subscribes to `debt_records` in Firestore and deletes contacts via `deleteContactSafely`;
 *              all other contact, debt, and settlement mutations are owned by the child modals and sections.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
    Users,
    UserPlus,
    PlusCircle,
    ArrowDownLeft,
    ArrowUpRight,
    Scale,
    Receipt
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import SummaryCard from '../components/SummaryCard';
import {
    deleteContactSafely,
    getDebtRecords,
    subscribeToDebtRecords,
    canDeleteContactSafely,
    type DebtRecord,
    type Contact
} from '../firebase/db';
import ContactsOverviewSection from '../components/debts/ContactsOverviewSection';
import DebtLedgerSection from '../components/debts/DebtLedgerSection';
import {
    NewContactModal,
    ManageContactsModal,
    type OpenableModalHandle
} from '../components/debts/ContactModals';
import EditContactModal, { type EditContactModalHandle } from '../components/debts/EditContactModal';
import {
    RecordDebtModal,
    SettleDebtModal,
    EditDebtModal,
    type RecordDebtModalHandle,
    type DebtRecordModalHandle
} from '../components/debts/DebtFormModals';
import './DebtTrackerPage.css';

/**
 * @purpose Main DebtTrackerPage component rendering summary metrics, contacts directory, debt ledger, and modals.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Summary metrics sum only unsettled debt remaining amounts across all subscribed records.
 *
 * @sideEffects Establishes a Firestore `debt_records` listener on mount and invokes `deleteContactSafely` on confirmed contact deletion.
 */
export default function DebtTrackerPage() {
    const { user } = useAuth();
    const { contacts } = useFinancialData();
    const [debts, setDebts] = useState<DebtRecord[]>([]);
    const [activeTab, setActiveTab] = useState<'contacts' | 'records'>('contacts');

    const newContactModalRef = useRef<OpenableModalHandle>(null);
    const manageContactsModalRef = useRef<OpenableModalHandle>(null);
    const editContactModalRef = useRef<EditContactModalHandle>(null);
    const recordDebtModalRef = useRef<RecordDebtModalHandle>(null);
    const settleDebtModalRef = useRef<DebtRecordModalHandle>(null);
    const editDebtModalRef = useRef<DebtRecordModalHandle>(null);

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
            netBalance: totalReceivables - totalPayables
        };
    }, [debts]);

    // Guarded contact deletion shared by the Contacts Overview cards and Manage Contacts table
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
                                onClick={() => newContactModalRef.current?.open()}
                            >
                                <UserPlus size={18} className="mr-2" /> Add Contact
                            </button>
                            <button
                                className="btn-primary flex-center"
                                onClick={() => recordDebtModalRef.current?.open(
                                    contacts.length > 0 ? { contactId: contacts[0].id || '' } : undefined
                                )}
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
                    <ContactsOverviewSection
                        isActive={activeTab === 'contacts'}
                        onAddContact={() => newContactModalRef.current?.open()}
                        onManageContacts={() => manageContactsModalRef.current?.open()}
                        onEditContact={(contact) => editContactModalRef.current?.open(contact)}
                        onDeleteContact={handleDeleteContact}
                        onRecordDebt={(contactId) => recordDebtModalRef.current?.open({ contactId, type: 'receivable' })}
                    />

                    {/* View 2: Debt Records Table */}
                    <DebtLedgerSection
                        isActive={activeTab === 'records'}
                        debts={debts}
                        onSettle={(record) => settleDebtModalRef.current?.open(record)}
                        onEdit={(record) => editDebtModalRef.current?.open(record)}
                        onChanged={loadData}
                    />
                </main>
            </div>

            <NewContactModal ref={newContactModalRef} onSaved={loadData} />
            <RecordDebtModal ref={recordDebtModalRef} onSaved={loadData} />
            <SettleDebtModal ref={settleDebtModalRef} onSaved={loadData} />
            <EditDebtModal ref={editDebtModalRef} onSaved={loadData} />
            <ManageContactsModal
                ref={manageContactsModalRef}
                debts={debts}
                onEditContact={(contact) => editContactModalRef.current?.open(contact)}
                onDeleteContact={handleDeleteContact}
            />
            <EditContactModal ref={editContactModalRef} onSaved={loadData} />
        </div>
    );
}
