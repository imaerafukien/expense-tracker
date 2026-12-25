/**
 * @purpose Debt Records & Logs tab panel for the Debt Tracker: local tab-persistent multi-filter toolbar
 *          (Contact Combobox, Type, Status, Description/Contact search), filtered summary strip,
 *          debt ledger table with status pills, per-row Settle / Edit / Delete actions, and
 *          expandable per-debt payment history drawers.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant 1. Settle is offered only for non-settled debts; history toggle only when amountSettled > 0.005.
 * @invariant 2. Deletion is user-confirmed and warns when a linked account balance will be reverted.
 * @invariant 3. Filter toolbar sits outside .debt-table-wrapper so Combobox popovers are never clipped;
 *               expandedDebtIds survives filter changes and resets.
 *
 * @sideEffects Deletes debt records via deleteDebtRecord; payment drawers stream/revert payments.
 *
 * @whyNot Unmounting on tab switch: the panel stays mounted (rendering nothing while inactive) so
 *         both active filters and expanded payment drawers survive tab switches.
 */

import React, { useMemo, useState } from 'react';
import {
    Receipt,
    CheckCircle2,
    Clock,
    History,
    ChevronDown,
    ChevronRight,
    Pencil,
    Trash2,
    Lock,
    Search,
    RotateCcw
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useFinancialData } from '../../context/FinancialDataContext';
import { formatCurrency } from '../../utils/formatters';
import { isEscrowShortfallDebt } from '../../utils/escrowAccounting';
import { isContactFundedExpenseDebt } from '../../utils/contactFundedExpense';
import {
    DEFAULT_DEBT_FILTERS,
    buildDebtContactFilterOptions,
    filterDebtRecords,
    hasActiveDebtFilters,
    summarizeFilteredDebts,
    type DebtFilterCriteria,
    type DebtStatusFilter,
    type DebtTypeFilter
} from '../../utils/debtFilters';
import { deleteDebtRecord, type DebtRecord } from '../../firebase/db';
import { Combobox } from '../Combobox';
import DebtPaymentHistoryDrawer from './DebtPaymentHistoryDrawer';

/**
 * @purpose Data, visibility, and action callbacks for the debt ledger tab panel.
 */
export interface DebtLedgerSectionProps {
    isActive: boolean;
    debts: DebtRecord[];
    onSettle: (record: DebtRecord) => void;
    onEdit: (record: DebtRecord) => void;
    onChanged: () => Promise<void>;
}

/**
 * @purpose Renders the debt ledger filter bar, summary strip, and table (or empty states),
 *          owning tab-persistent filter state, row expansion, and deletion state.
 *
 * @primitive DebtRecord (Domain: EXP)
 *
 * @invariant Remaining amount falls back to principal for legacy records without remainingAmount;
 *            filter mutations never clear expandedDebtIds.
 *
 * @sideEffects Calls deleteDebtRecord on confirmed deletion, then onChanged.
 */
export default function DebtLedgerSection({ isActive, debts, onSettle, onEdit, onChanged }: DebtLedgerSectionProps) {
    const { user } = useAuth();
    const { contacts } = useFinancialData();

    // Local tab-persistent filter state
    const [selectedContactId, setSelectedContactId] = useState<string>(DEFAULT_DEBT_FILTERS.contactId);
    const [selectedType, setSelectedType] = useState<DebtTypeFilter>(DEFAULT_DEBT_FILTERS.type);
    const [selectedStatus, setSelectedStatus] = useState<DebtStatusFilter>(DEFAULT_DEBT_FILTERS.status);
    const [searchQuery, setSearchQuery] = useState<string>(DEFAULT_DEBT_FILTERS.searchQuery);

    // Payment Drawer Expanded State (Map of debt record ID -> boolean)
    const [expandedDebtIds, setExpandedDebtIds] = useState<Record<string, boolean>>({});
    const [deletingDebtId, setDeletingDebtId] = useState<string | null>(null);

    const contactOptions = useMemo(
        () => buildDebtContactFilterOptions(contacts, debts),
        [contacts, debts]
    );

    const filters = useMemo<DebtFilterCriteria>(
        () => ({
            contactId: selectedContactId,
            type: selectedType,
            status: selectedStatus,
            searchQuery
        }),
        [selectedContactId, selectedType, selectedStatus, searchQuery]
    );

    const filteredDebts = useMemo(
        () => filterDebtRecords(debts, filters),
        [debts, filters]
    );

    const summary = useMemo(
        () => summarizeFilteredDebts(filteredDebts, debts.length),
        [filteredDebts, debts.length]
    );

    const hasActiveFilters = useMemo(
        () => hasActiveDebtFilters(filters),
        [filters]
    );

    const handleClearFilters = () => {
        setSelectedContactId(DEFAULT_DEBT_FILTERS.contactId);
        setSelectedType(DEFAULT_DEBT_FILTERS.type);
        setSelectedStatus(DEFAULT_DEBT_FILTERS.status);
        setSearchQuery(DEFAULT_DEBT_FILTERS.searchQuery);
    };

    const handleDeleteDebt = async (record: DebtRecord) => {
        if (!user || !record.id) return;
        if (isEscrowShortfallDebt(record)) {
            alert('Cannot directly delete a subscription shortfall debt. Revert the master bill in Shared Pools -> History or delete the master subscription bill transaction in Home to undo it atomically.');
            return;
        }
        if (isContactFundedExpenseDebt(record)) {
            alert('Cannot directly delete a contact-funded expense payable here. Delete the linked expense transaction in Home to undo it atomically.');
            return;
        }
        const confirmMsg = record.transactionId
            ? `Delete this ${record.type === 'receivable' ? 'receivable' : 'payable'} of ${formatCurrency(record.amount)}? This will also revert the linked account balance.`
            : `Delete this ${record.type === 'receivable' ? 'receivable' : 'payable'} of ${formatCurrency(record.amount)}?`;
        if (!window.confirm(confirmMsg)) return;

        setDeletingDebtId(record.id);
        try {
            await deleteDebtRecord(user.uid, record.id);
            await onChanged();
        } catch (err) {
            console.error('Error deleting debt record:', err);
            alert(err instanceof Error ? err.message : 'Failed to delete debt record.');
        } finally {
            setDeletingDebtId(null);
        }
    };

    // Toggle payment history drawer
    const togglePaymentHistory = (debtId: string) => {
        setExpandedDebtIds(prev => ({
            ...prev,
            [debtId]: !prev[debtId]
        }));
    };

    if (!isActive) return null;

    return (
        <div className="debt-ledger-workspace">
            {debts.length > 0 && (
                <>
                    <div className="debt-ledger-filters" role="region" aria-label="Debt record filters">
                        <div className="debt-filter-contact">
                            <Combobox
                                value={selectedContactId}
                                onChange={(val) => setSelectedContactId(val)}
                                options={contactOptions}
                                placeholder="All Contacts"
                                ariaLabel="Filter by contact"
                                isClearable
                                hasCreateAction={false}
                                emptyMessage="No contacts found."
                            />
                        </div>

                        <select
                            className="debt-filter-select"
                            aria-label="Filter by debt type"
                            value={selectedType}
                            onChange={(e) => setSelectedType(e.target.value as DebtTypeFilter)}
                        >
                            <option value="all">All Types</option>
                            <option value="receivable">Receivable</option>
                            <option value="payable">Payable</option>
                        </select>

                        <select
                            className="debt-filter-select"
                            aria-label="Filter by debt status"
                            value={selectedStatus}
                            onChange={(e) => setSelectedStatus(e.target.value as DebtStatusFilter)}
                        >
                            <option value="all">All Statuses</option>
                            <option value="pending">Pending</option>
                            <option value="partial">Partial</option>
                            <option value="settled">Settled</option>
                        </select>

                        <div className="debt-filter-search-wrap">
                            <Search size={14} className="debt-filter-search-icon" aria-hidden="true" />
                            <input
                                type="search"
                                className="debt-filter-search"
                                aria-label="Search description or contact"
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                                placeholder="Search description or contact..."
                            />
                        </div>

                        {hasActiveFilters && (
                            <button
                                type="button"
                                className="debt-filter-clear-btn"
                                onClick={handleClearFilters}
                            >
                                <RotateCcw size={13} aria-hidden="true" />
                                <span>Clear</span>
                            </button>
                        )}
                    </div>

                    <div className="debt-ledger-summary-strip" aria-live="polite">
                        <div className="debt-ledger-stat">
                            <span className="debt-ledger-stat-label">
                                Records
                                {hasActiveFilters && (
                                    <span className="debt-ledger-filter-badge">Filtered</span>
                                )}
                            </span>
                            <span className="debt-ledger-stat-val">
                                Showing {summary.shownCount} of {summary.totalCount}
                            </span>
                        </div>
                        <div className="debt-ledger-stat">
                            <span className="debt-ledger-stat-label">Receivables Remaining</span>
                            <span className={`debt-ledger-stat-val${summary.receivableRemaining > 0 ? ' is-positive' : ''}`}>
                                {formatCurrency(summary.receivableRemaining)}
                            </span>
                        </div>
                        <div className="debt-ledger-stat">
                            <span className="debt-ledger-stat-label">Payables Remaining</span>
                            <span className={`debt-ledger-stat-val${summary.payableRemaining > 0 ? ' is-negative' : ''}`}>
                                {formatCurrency(summary.payableRemaining)}
                            </span>
                        </div>
                    </div>
                </>
            )}

            {debts.length === 0 ? (
                <div className="debt-table-wrapper">
                    <div style={{ padding: '3rem', textAlign: 'center' }}>
                        <Receipt size={48} style={{ color: 'var(--text-muted)', marginBottom: '1rem' }} />
                        <h3>No debt records recorded yet</h3>
                        <p className="text-muted">When you split receipts or record debts, they will appear here.</p>
                    </div>
                </div>
            ) : filteredDebts.length === 0 ? (
                <div className="debt-ledger-empty">
                    <Receipt size={32} className="debt-ledger-empty-icon" aria-hidden="true" />
                    <h3>No debt records match your filters</h3>
                    <p className="text-muted">Try adjusting or clearing your active filter criteria.</p>
                    <button
                        type="button"
                        className="btn-secondary"
                        onClick={handleClearFilters}
                    >
                        Clear Filters
                    </button>
                </div>
            ) : (
                <div className="debt-table-wrapper">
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
                            {filteredDebts.map((record) => {
                                const remaining = record.remainingAmount !== undefined ? record.remainingAmount : record.amount;
                                const dateStr = record.createdAt ? new Date(record.createdAt).toLocaleDateString() : 'Recent';
                                const isExpanded = !!expandedDebtIds[record.id!];
                                const hasPayments = (record.amountSettled || 0) > 0.005;
                                const isShortfall = isEscrowShortfallDebt(record);
                                const isContactExpenseDebt = isContactFundedExpenseDebt(record);
                                const isSystemLocked = isShortfall || isContactExpenseDebt;

                                return (
                                    <React.Fragment key={record.id}>
                                        <tr>
                                            <td style={{ whiteSpace: 'nowrap', color: 'var(--text-muted)' }}>{dateStr}</td>
                                            <td style={{ fontWeight: 600 }}>{record.contactName}</td>
                                            <td>
                                                <div>{record.notes || 'Shared Bill / Item'}</div>
                                                {isShortfall && (
                                                    <span
                                                        className="shortfall-lock-pill"
                                                        title="System-locked subscription pool shortfall. Revert master bill to undo."
                                                    >
                                                        <Lock size={11} /> Pool Shortfall
                                                    </span>
                                                )}
                                                {isContactExpenseDebt && (
                                                    <span
                                                        className="shortfall-lock-pill"
                                                        title="System-locked payable linked to an Expense in Home. Edit or delete the expense in Home."
                                                    >
                                                        <Lock size={11} /> Paid Expense
                                                    </span>
                                                )}
                                            </td>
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
                                                            onClick={() => onSettle(record)}
                                                        >
                                                            Settle
                                                        </button>
                                                    )}
                                                    <button
                                                        type="button"
                                                        className="btn-action-icon"
                                                        title={
                                                            isShortfall
                                                                ? 'Edit notes / due date (amount & contact locked to pool bill)'
                                                                : isContactExpenseDebt
                                                                    ? 'Edit notes / due date (amount & contact locked to Home expense)'
                                                                    : 'Edit debt record'
                                                        }
                                                        onClick={() => onEdit(record)}
                                                    >
                                                        <Pencil size={14} />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className={isSystemLocked ? 'btn-action-icon is-locked' : 'btn-action-icon text-danger'}
                                                        title={
                                                            isShortfall
                                                                ? 'System-locked: revert the master bill in Shared Pools -> History or delete it in Home to remove this shortfall debt.'
                                                                : isContactExpenseDebt
                                                                    ? 'System-locked: delete the linked expense transaction in Home to remove this payable.'
                                                                    : 'Delete debt record'
                                                        }
                                                        aria-disabled={isSystemLocked}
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
                                                        onRevertSuccess={onChanged}
                                                    />
                                                </td>
                                            </tr>
                                        )}
                                    </React.Fragment>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}
