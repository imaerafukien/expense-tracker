/**
 * @purpose Debt Tracker and Counterparty Receivables/Payables Management Page.
 *          Consumes the shared debt cache from FinancialDataContext, renders receivable/payable summary metrics,
 *          tab navigation between the Contacts Overview, Debt Ledger, and Shared Pools sections, and coordinates
 *          contact, debt, and escrow lifecycle modals.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Contacts with active unsettled debts or non-zero balances cannot be deleted (enforced via canDeleteContactSafely).
 *
 * @sideEffects Subscribes to `subscription_pools` in Firestore and deletes contacts/pools via Firebase services;
 *              all contact, debt, and settlement mutations refresh shared context state.
 */

import { useState, useEffect, useMemo, useRef } from 'react';
import {
    Users,
    UserPlus,
    PlusCircle,
    ArrowDownLeft,
    ArrowUpRight,
    Scale,
    Receipt,
    Layers,
    PiggyBank
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';
import Sidebar from '../components/Sidebar';
import Topbar from '../components/Topbar';
import SummaryCard from '../components/SummaryCard';
import {
    deleteContactSafely,
    canDeleteContactSafely,
    subscribeToSubscriptionPools,
    deleteSubscriptionPool,
    type Contact,
    type SubscriptionPool,
    type EscrowMember
} from '../firebase/db';
import ContactsOverviewSection from '../components/debts/ContactsOverviewSection';
import DebtLedgerSection from '../components/debts/DebtLedgerSection';
import SubscriptionPoolsSection from '../components/debts/SubscriptionPoolsSection';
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
import {
    PoolFormModal,
    EscrowDepositModal,
    PayPoolBillModal,
    EscrowRefundModal,
    type PoolFormModalHandle,
    type EscrowDepositModalHandle,
    type PayPoolBillModalHandle,
    type EscrowRefundModalHandle
} from '../components/debts/EscrowModals';
import type { BillPaidFeedback } from '../utils/escrowAccounting';
import './DebtTrackerPage.css';

/**
 * @purpose Main DebtTrackerPage component rendering summary metrics, contacts directory, debt ledger, and modals.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Summary metrics sum only unsettled debt remaining amounts across the shared FinancialDataContext debt cache.
 *
 * @sideEffects Establishes a Firestore `subscription_pools` listener on mount and invokes `deleteContactSafely` on confirmed contact deletion.
 */
export default function DebtTrackerPage() {
    const { user } = useAuth();
    const { contacts, debtRecords: debts, refreshDebtRecords } = useFinancialData();
    const [pools, setPools] = useState<SubscriptionPool[]>([]);
    const [activeTab, setActiveTab] = useState<'contacts' | 'records' | 'pools'>('contacts');
    const [billPaidNotice, setBillPaidNotice] = useState<BillPaidFeedback | null>(null);

    const newContactModalRef = useRef<OpenableModalHandle>(null);
    const manageContactsModalRef = useRef<OpenableModalHandle>(null);
    const editContactModalRef = useRef<EditContactModalHandle>(null);
    const recordDebtModalRef = useRef<RecordDebtModalHandle>(null);
    const settleDebtModalRef = useRef<DebtRecordModalHandle>(null);
    const editDebtModalRef = useRef<DebtRecordModalHandle>(null);
    const poolFormModalRef = useRef<PoolFormModalHandle>(null);
    const escrowDepositModalRef = useRef<EscrowDepositModalHandle>(null);
    const payPoolBillModalRef = useRef<PayPoolBillModalHandle>(null);
    const escrowRefundModalRef = useRef<EscrowRefundModalHandle>(null);

    const loadData = refreshDebtRecords;

    // Real-time subscription to subscription pools (debts live in shared FinancialDataContext)
    useEffect(() => {
        if (!user) return;
        const unsubPools = subscribeToSubscriptionPools(
            user.uid,
            (p) => setPools(p),
            (err) => console.error('Error in subscription pools subscription:', err)
        );
        return () => {
            unsubPools();
        };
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

        const totalEscrow = pools
            .filter(p => !p.isArchived)
            .reduce((sum, p) => sum + (p.totalEscrowBalance || 0), 0);

        return {
            totalReceivables,
            totalPayables,
            netBalance: totalReceivables - totalPayables,
            totalEscrow
        };
    }, [debts, pools]);

    // Guarded contact deletion shared by the Contacts Overview cards and Manage Contacts table
    const handleDeleteContact = async (contact: Contact) => {
        if (!user || !contact.id) return;
        const activeDebtsCount = debts.filter(
            d => d.contactId === contact.id && (d.status !== 'settled' || (d.remainingAmount && d.remainingAmount > 0.005))
        ).length;

        const activePoolEscrow = pools
            .filter(p => !p.isArchived)
            .reduce((sum, p) => sum + (p.members?.find((m: EscrowMember) => m.contactId === contact.id)?.escrowBalance || 0), 0);

        const check = canDeleteContactSafely(contact, activeDebtsCount, activePoolEscrow);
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

    const handleDeletePool = async (pool: SubscriptionPool) => {
        if (!user || !pool.id) return;
        if (!window.confirm(`Are you sure you want to delete subscription pool "${pool.name}"?`)) return;
        try {
            await deleteSubscriptionPool(user.uid, pool.id);
        } catch (err: unknown) {
            console.error('Error deleting pool:', err);
            alert(err instanceof Error ? err.message : 'Failed to delete pool.');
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
                        <SummaryCard
                            title="Held Escrow (Unearned)"
                            amount={metrics.totalEscrow}
                            icon={<PiggyBank size={20} />}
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
                        <button
                            className={`debt-nav-btn ${activeTab === 'pools' ? 'active' : ''}`}
                            onClick={() => setActiveTab('pools')}
                        >
                            <Layers size={16} /> Shared Pools / Escrow ({pools.length})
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

                    {/* View 3: Shared Subscription Pools */}
                    <SubscriptionPoolsSection
                        isActive={activeTab === 'pools'}
                        pools={pools}
                        billPaidNotice={billPaidNotice}
                        onDismissBillPaidNotice={() => setBillPaidNotice(null)}
                        onViewDebtRecords={() => {
                            setBillPaidNotice(null);
                            setActiveTab('records');
                        }}
                        onNewPool={() => poolFormModalRef.current?.open()}
                        onEditPool={(pool) => poolFormModalRef.current?.open(pool)}
                        onDeposit={(pool, member) => escrowDepositModalRef.current?.open(pool, member)}
                        onPayBill={(pool) => payPoolBillModalRef.current?.open(pool)}
                        onRefund={(pool, member) => escrowRefundModalRef.current?.open(pool, member)}
                        onDeletePool={handleDeletePool}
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
            <PoolFormModal ref={poolFormModalRef} onSaved={loadData} />
            <EscrowDepositModal ref={escrowDepositModalRef} onSaved={loadData} />
            <PayPoolBillModal
                ref={payPoolBillModalRef}
                onSaved={loadData}
                onBillPaid={(feedback) => setBillPaidNotice(feedback)}
            />
            <EscrowRefundModal ref={escrowRefundModalRef} onSaved={loadData} />
        </div>
    );
}
