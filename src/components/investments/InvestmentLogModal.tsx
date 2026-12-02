/**
 * @purpose Cohesive Create & Edit modal for investment capital events (contribution, dividend, withdrawal),
 *          supporting 8-decimal unit inputs (#56), DRIP dividend reinvestment, live net-impact & unit price previews,
 *          and Migration Tier M1 legacy_linked field locking.
 *
 * @primitive InvestmentLogModal (Domain: EXP)
 * @invariant 1. Passes unsigned magnitude Math.abs(sanitized.quantityDelta) to recordInvestmentLog and updateInvestmentLog.
 * @invariant 2. Omits context.accounts on L2 legacy_linked edits so deleted historical accounts do not block edits.
 * @invariant 3. Never duplicates accounting math; delegates validation and net previews to investmentLedger.ts.
 * @sideEffects Calls recordInvestmentLog, updateInvestmentLog, addCategory, and writeCachedDefaultAccountId.
 */

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { X, Lock, AlertTriangle } from 'lucide-react';

import {
    recordInvestmentLog,
    updateInvestmentLog,
    addCategory,
    type Account,
    type Category,
    type InvestmentLogMutationResult
} from '../../firebase/db';
import type { InvestmentHolding, InvestmentLog } from '../../types/accounting';
import {
    DEFAULT_INVESTMENT_FEE_CATEGORY,
    RESERVED_NON_OPERATING_CATEGORIES,
    classifyInvestmentLogLinkage,
    formatInvestmentLogNetPreview,
    formatQuantity8,
    resolveInvestmentFeeCategory,
    roundQuantity8,
    validateInvestmentLogInput
} from '../../utils/investmentLedger';
import { formatLocalDateToInput } from '../../utils/formatters';
import { buildAccountSelectOptions } from '../../utils/accountHierarchy';
import { resolvePreferredLeafAccount, writeCachedDefaultAccountId } from '../../utils/defaultAccountPreference';
import { buildCategoryTree, flattenCategoryTree } from '../../utils/categoryTree';
import { isTransactableLeafAccount } from '../../utils/validators';
import { Combobox, type ComboboxOption } from '../Combobox';

/**
 * @purpose Props configuring InvestmentLogModal for creating or editing capital events on a holding.
 */
export interface InvestmentLogModalProps {
    isOpen: boolean;
    userId: string;
    holding: InvestmentHolding | null;
    editingLog?: InvestmentLog | null;
    accounts: Account[];
    ledgerCategories: Category[];
    onClose: () => void;
    onSaved: (result?: InvestmentLogMutationResult) => void;
    onCategoryCreated: () => Promise<void>;
}

/**
 * @purpose Renders the Create/Edit modal for investment contributions, dividends, and withdrawals.
 */
export function InvestmentLogModal({
    isOpen,
    userId,
    holding,
    editingLog = null,
    accounts,
    ledgerCategories,
    onClose,
    onSaved,
    onCategoryCreated
}: InvestmentLogModalProps) {
    const [logType, setLogType] = useState<'contribution' | 'withdrawal' | 'dividend'>('contribution');
    const [logAmount, setLogAmount] = useState('');
    const [logFee, setLogFee] = useState('0');
    const [logQuantity, setLogQuantity] = useState('');
    const [logReinvestIntoValue, setLogReinvestIntoValue] = useState(false);
    const [logFeeCategory, setLogFeeCategory] = useState(DEFAULT_INVESTMENT_FEE_CATEGORY);
    const [logFeeCategoryId, setLogFeeCategoryId] = useState('');
    const [logDate, setLogDate] = useState(formatLocalDateToInput());
    const [logAccountId, setLogAccountId] = useState('');
    const [logNote, setLogNote] = useState('');
    const [logError, setLogError] = useState<string | null>(null);
    const [isSaving, setIsSaving] = useState(false);

    const hydratedKeyRef = useRef<string | null>(null);

    const isLegacyLinkedEdit = Boolean(
        editingLog && classifyInvestmentLogLinkage(editingLog) === 'legacy_linked'
    );

    const nonCreditLeafAccounts = useMemo(
        () => accounts.filter(a => a.type !== 'credit' && isTransactableLeafAccount(a, accounts)),
        [accounts]
    );

    const logAccountOptions = useMemo<ComboboxOption[]>(() => {
        const baseOptions = buildAccountSelectOptions(accounts, {
            includeCredit: false,
            showBalances: true,
            showSectionHeaders: false,
            prependOptions: [
                {
                    id: '',
                    label: '-- No Account Sync --',
                    sublabel: 'Historical backfill or untracked account (no bank or fee sync)'
                }
            ]
        });

        if (
            editingLog?.sourceAccountId &&
            !baseOptions.some(opt => opt.id === editingLog.sourceAccountId)
        ) {
            baseOptions.push({
                id: editingLog.sourceAccountId,
                label: editingLog.sourceAccountName || 'Deleted Account (Legacy)',
                sublabel: isLegacyLinkedEdit ? 'Pre-upgrade linked account' : 'Deleted linked account'
            });
        }

        return baseOptions;
    }, [accounts, editingLog, isLegacyLinkedEdit]);

    const feeCategoryOptions = useMemo<ComboboxOption[]>(() => {
        const flattened = flattenCategoryTree(
            buildCategoryTree(ledgerCategories, { filterType: 'expense' })
        ).filter(
            item => !RESERVED_NON_OPERATING_CATEGORIES.some(
                reserved => reserved.toLowerCase() === item.name.trim().toLowerCase()
            )
        );

        const options: ComboboxOption[] = flattened.map(item => ({
            id: item.id,
            label: item.name,
            sublabel: item.depth > 0 ? item.fullPath : undefined,
            depth: item.depth,
            color: item.category.color
        }));

        const hasDefaultFeeCategory = options.some(
            opt => opt.label.trim().toLowerCase() === DEFAULT_INVESTMENT_FEE_CATEGORY.toLowerCase()
        );
        if (!hasDefaultFeeCategory) {
            options.unshift({
                id: DEFAULT_INVESTMENT_FEE_CATEGORY,
                label: DEFAULT_INVESTMENT_FEE_CATEGORY,
                sublabel: 'Default investment fee expense category'
            });
        }
        return options;
    }, [ledgerCategories]);

    // Hydrate form state once per (isOpen, holding?.id, editingLog?.id) open cycle
    useEffect(() => {
        const targetKey = isOpen && holding ? `${holding.id || ''}::${editingLog?.id || 'create'}` : null;
        if (!targetKey) {
            hydratedKeyRef.current = null;
            return;
        }
        if (hydratedKeyRef.current === targetKey) {
            return;
        }
        hydratedKeyRef.current = targetKey;

        if (editingLog) {
            const safeType = editingLog.type === 'valuation_update' ? 'contribution' : editingLog.type;
            const resolvedFeeCat = resolveInvestmentFeeCategory(
                editingLog.feeCategory || DEFAULT_INVESTMENT_FEE_CATEGORY,
                editingLog.feeCategoryId,
                ledgerCategories
            );
            setLogType(safeType);
            setLogAmount(String(editingLog.amount));
            setLogFee(String(editingLog.fee ?? 0));
            setLogQuantity(
                editingLog.quantityDelta !== undefined && editingLog.quantityDelta !== 0
                    ? formatQuantity8(Math.abs(editingLog.quantityDelta))
                    : ''
            );
            setLogReinvestIntoValue(Boolean(editingLog.reinvestIntoValue));
            setLogDate(formatLocalDateToInput(editingLog.date));
            setLogAccountId(editingLog.sourceAccountId || '');
            setLogFeeCategory(resolvedFeeCat.feeCategory);
            setLogFeeCategoryId(resolvedFeeCat.feeCategoryId || '');
            setLogNote(editingLog.note || '');
            setLogError(null);
            return;
        }

        const preferredAccount = resolvePreferredLeafAccount(nonCreditLeafAccounts, { userId });
        const resolvedDefaultFeeCat = resolveInvestmentFeeCategory(
            DEFAULT_INVESTMENT_FEE_CATEGORY,
            undefined,
            ledgerCategories
        );
        setLogType('contribution');
        setLogAmount('');
        setLogFee('0');
        setLogQuantity('');
        setLogReinvestIntoValue(false);
        setLogDate(formatLocalDateToInput());
        setLogAccountId(preferredAccount?.id || '');
        setLogFeeCategory(resolvedDefaultFeeCat.feeCategory);
        setLogFeeCategoryId(resolvedDefaultFeeCat.feeCategoryId || '');
        setLogNote('');
        setLogError(null);
    }, [isOpen, holding, editingLog, nonCreditLeafAccounts, ledgerCategories, userId]);

    // Close modal on Escape unless a Combobox popover is currently open or save is in flight
    useEffect(() => {
        if (!isOpen) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key !== 'Escape' || isSaving) return;
            if (e.defaultPrevented || document.querySelector('.inv-modal-content [role="listbox"]')) {
                return;
            }
            onClose();
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isOpen, isSaving, onClose]);

    const selectedLogAccount = useMemo(
        () => nonCreditLeafAccounts.find(a => a.id === logAccountId),
        [nonCreditLeafAccounts, logAccountId]
    );

    const effectiveAccountName = useMemo(() => {
        if (isLegacyLinkedEdit && editingLog) {
            return editingLog.sourceAccountName || selectedLogAccount?.name || undefined;
        }
        return selectedLogAccount?.name;
    }, [isLegacyLinkedEdit, editingLog, selectedLogAccount]);

    const hasLinkedLogAccount = Boolean(logAccountId.trim());
    const parsedLogFee = useMemo(() => {
        const trimmed = logFee.trim();
        if (!trimmed) return 0;
        const num = Number(trimmed);
        return Number.isFinite(num) && num > 0 ? num : 0;
    }, [logFee]);

    const showFeeCategoryPicker = !isLegacyLinkedEdit && hasLinkedLogAccount && parsedLogFee > 0;

    const availableUnitsForWithdrawal = useMemo(() => {
        if (!holding) return 0;
        return editingLog
            ? Math.max(0, roundQuantity8((holding.quantity ?? 0) - (editingLog.quantityDelta ?? 0)))
            : roundQuantity8(holding.quantity ?? 0);
    }, [holding, editingLog]);

    const logNetPreview = useMemo(
        () => formatInvestmentLogNetPreview({
            type: logType,
            amount: logAmount,
            fee: isLegacyLinkedEdit ? 0 : (hasLinkedLogAccount ? logFee : 0),
            accountName: isLegacyLinkedEdit ? undefined : effectiveAccountName,
            feeCategory: logFeeCategory,
            quantityDelta: logQuantity,
            holdingSymbol: holding?.symbol,
            reinvestIntoValue: isLegacyLinkedEdit ? false : logReinvestIntoValue
        }),
        [
            isLegacyLinkedEdit,
            logType,
            logAmount,
            hasLinkedLogAccount,
            logFee,
            effectiveAccountName,
            logFeeCategory,
            logQuantity,
            holding?.symbol,
            logReinvestIntoValue
        ]
    );

    const handleCreateFeeCategory = useCallback(async (newLabel: string): Promise<string | void> => {
        if (!userId) throw new Error('You must be signed in to create a category.');
        const trimmed = newLabel.trim();
        if (
            RESERVED_NON_OPERATING_CATEGORIES.some(
                reserved => reserved.toLowerCase() === trimmed.toLowerCase()
            )
        ) {
            throw new Error(`"${trimmed}" is a reserved non-operating category.`);
        }
        const createdId = await addCategory({
            userId,
            name: trimmed,
            type: 'expense'
        });
        await onCategoryCreated();
        setLogFeeCategory(trimmed);
        setLogFeeCategoryId(createdId);
        setLogError(null);
        return createdId;
    }, [userId, onCategoryCreated]);

    if (!isOpen || !holding) return null;

    const unitLabel = holding.symbol?.trim() || 'units';
    const hasBrokerAllocations = Boolean(holding.brokerAllocations && holding.brokerAllocations.length > 0);

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!userId || !holding.id || isSaving) return;

        const effectiveType = isLegacyLinkedEdit && editingLog && editingLog.type !== 'valuation_update'
            ? editingLog.type
            : logType;
        const effectiveFee = isLegacyLinkedEdit && editingLog
            ? (editingLog.fee ?? 0)
            : (hasLinkedLogAccount ? logFee : '0');
        const effectiveSourceAccountId = isLegacyLinkedEdit && editingLog
            ? (editingLog.sourceAccountId || undefined)
            : (logAccountId.trim() || undefined);
        const effectiveSourceAccountName = isLegacyLinkedEdit && editingLog
            ? editingLog.sourceAccountName
            : selectedLogAccount?.name;
        const effectiveFeeCat = isLegacyLinkedEdit && editingLog
            ? editingLog.feeCategory
            : (showFeeCategoryPicker ? logFeeCategory : undefined);
        const effectiveFeeCatId = isLegacyLinkedEdit && editingLog
            ? editingLog.feeCategoryId
            : (showFeeCategoryPicker ? (logFeeCategoryId || undefined) : undefined);
        const effectiveReinvest = !isLegacyLinkedEdit && effectiveType === 'dividend' && logReinvestIntoValue;

        const validation = validateInvestmentLogInput(
            {
                userId,
                holdingId: holding.id,
                holdingName: holding.name,
                type: effectiveType,
                amount: logAmount,
                fee: effectiveFee,
                feeCategory: effectiveFeeCat,
                feeCategoryId: effectiveFeeCatId,
                sourceAccountId: effectiveSourceAccountId,
                sourceAccountName: effectiveSourceAccountName,
                accountType: isLegacyLinkedEdit ? undefined : selectedLogAccount?.type,
                quantityDelta: logQuantity,
                reinvestIntoValue: effectiveReinvest,
                date: logDate,
                note: logNote
            },
            {
                accounts: isLegacyLinkedEdit ? undefined : accounts,
                categories: ledgerCategories,
                currentHolding: holding,
                previousLog: editingLog ?? undefined
            }
        );

        if (!validation.isValid || !validation.sanitizedData) {
            const firstError = Object.values(validation.errors)[0] || 'Please check the event details and try again.';
            setLogError(firstError);
            return;
        }

        const sanitized = validation.sanitizedData;
        const unsignedQuantity = sanitized.quantityDelta !== undefined
            ? Math.abs(sanitized.quantityDelta)
            : undefined;

        setLogError(null);
        setIsSaving(true);

        try {
            if (editingLog?.id) {
                const result = await updateInvestmentLog(
                    userId,
                    editingLog.id,
                    isLegacyLinkedEdit
                        ? {
                            holdingName: sanitized.holdingName,
                            type: editingLog.type,
                            amount: sanitized.amount,
                            fee: editingLog.fee ?? 0,
                            feeCategory: editingLog.feeCategory,
                            feeCategoryId: editingLog.feeCategoryId,
                            sourceAccountId: editingLog.sourceAccountId,
                            sourceAccountName: editingLog.sourceAccountName,
                            quantityDelta: unsignedQuantity,
                            reinvestIntoValue: false,
                            date: sanitized.date,
                            note: sanitized.note
                        }
                        : {
                            holdingName: sanitized.holdingName,
                            type: sanitized.type,
                            amount: sanitized.amount,
                            fee: sanitized.fee,
                            feeCategory: sanitized.feeCategory,
                            feeCategoryId: sanitized.feeCategoryId,
                            sourceAccountId: sanitized.sourceAccountId,
                            sourceAccountName: sanitized.sourceAccountName,
                            quantityDelta: unsignedQuantity,
                            reinvestIntoValue: sanitized.reinvestIntoValue,
                            date: sanitized.date,
                            note: sanitized.note
                        }
                );
                onSaved(result);
            } else {
                const createdId = await recordInvestmentLog(userId, {
                    userId,
                    holdingId: sanitized.holdingId,
                    holdingName: sanitized.holdingName,
                    type: sanitized.type,
                    amount: sanitized.amount,
                    fee: sanitized.fee,
                    feeCategory: sanitized.feeCategory,
                    feeCategoryId: sanitized.feeCategoryId,
                    sourceAccountId: sanitized.sourceAccountId,
                    sourceAccountName: sanitized.sourceAccountName,
                    quantityDelta: unsignedQuantity,
                    reinvestIntoValue: sanitized.reinvestIntoValue ? true : undefined,
                    date: sanitized.date,
                    note: sanitized.note
                });
                if (sanitized.sourceAccountId) {
                    writeCachedDefaultAccountId(userId, sanitized.sourceAccountId);
                }
                onSaved({
                    logId: createdId,
                    linkageState: sanitized.sourceAccountId ? 'bidirectionally_linked' : 'holding_only'
                });
            }
        } catch (err) {
            console.error('Error saving investment log:', err);
            setLogError(err instanceof Error ? err.message : 'Failed to save investment event.');
        } finally {
            setIsSaving(false);
        }
    };

    const isAccountDisabled = isLegacyLinkedEdit;
    const isFeeDisabled = isLegacyLinkedEdit || !hasLinkedLogAccount || (logType === 'dividend' && logReinvestIntoValue);

    return (
        <div
            className="inv-modal-overlay"
            onClick={() => {
                if (!isSaving) onClose();
            }}
        >
            <div
                className="inv-modal-content"
                role="dialog"
                aria-modal="true"
                aria-labelledby="inv-log-modal-title"
                onClick={e => e.stopPropagation()}
            >
                <div className="inv-modal-header">
                    <h2 id="inv-log-modal-title">
                        {editingLog ? `Edit Event — ${holding.name}` : `Log Event for ${holding.name}`}
                    </h2>
                    <button
                        type="button"
                        className="inv-modal-close"
                        onClick={() => {
                            if (!isSaving) onClose();
                        }}
                        aria-label="Close modal"
                    >
                        <X size={20} />
                    </button>
                </div>

                <form onSubmit={handleSubmit} className="inv-form" noValidate>
                    {isLegacyLinkedEdit && editingLog && (
                        <div className="inv-legacy-notice-banner is-warning" role="status">
                            <AlertTriangle size={16} className="inv-notice-icon" aria-hidden="true" />
                            <div className="inv-notice-body">
                                <strong>Pre-Upgrade Legacy Sync — Holding-Only Edit</strong>
                                <p>
                                    Event type, linked account ({editingLog.sourceAccountName || 'Account'}), and transaction fee are locked because this event predates bidirectional Home sync. Saving updates holding figures only and leaves your bank balance and old Home transaction untouched.
                                </p>
                            </div>
                        </div>
                    )}

                    {logError && (
                        <div className="inv-form-error" role="alert">
                            {logError}
                        </div>
                    )}

                    <div className="form-group-inv">
                        <label htmlFor="inv-log-type">
                            Event Type {isLegacyLinkedEdit && <Lock size={12} className="inv-lock-inline" aria-hidden="true" />}
                        </label>
                        <select
                            id="inv-log-type"
                            value={logType}
                            disabled={isLegacyLinkedEdit}
                            onChange={e => {
                                const nextType = e.target.value as 'contribution' | 'withdrawal' | 'dividend';
                                setLogType(nextType);
                                if (nextType !== 'dividend') {
                                    setLogReinvestIntoValue(false);
                                }
                                setLogError(null);
                            }}
                        >
                            <option value="contribution">Deposit / Capital Contribution (+Invested, +Value)</option>
                            <option value="dividend">Dividend / Yield Payout (+Cash)</option>
                            <option value="withdrawal">Capital Withdrawal (-Value)</option>
                        </select>
                    </div>

                    <div className="inv-form-row inv-form-row-pair">
                        <div className="form-group-inv">
                            <label htmlFor="inv-log-amount">Amount (PHP)</label>
                            <input
                                id="inv-log-amount"
                                type="number"
                                step="0.01"
                                min="0.01"
                                value={logAmount}
                                onChange={e => {
                                    setLogAmount(e.target.value);
                                    setLogError(null);
                                }}
                                placeholder="0.00"
                                required
                                autoFocus={!editingLog}
                            />
                        </div>
                        <div className="form-group-inv">
                            <label htmlFor="inv-log-fee">
                                Fee (PHP) {isLegacyLinkedEdit && <Lock size={12} className="inv-lock-inline" aria-hidden="true" />}
                            </label>
                            <input
                                id="inv-log-fee"
                                type="number"
                                step="0.01"
                                min="0"
                                value={isLegacyLinkedEdit ? logFee : (hasLinkedLogAccount ? logFee : '0')}
                                onChange={e => {
                                    setLogFee(e.target.value);
                                    setLogError(null);
                                }}
                                placeholder="0.00"
                                disabled={isFeeDisabled}
                            />
                        </div>
                    </div>

                    <div className="inv-form-row inv-form-row-pair">
                        <div className="form-group-inv">
                            <label htmlFor="inv-log-quantity">
                                Units{holding.symbol ? ` (${holding.symbol})` : ''} (Optional)
                            </label>
                            <input
                                id="inv-log-quantity"
                                type="text"
                                inputMode="decimal"
                                autoComplete="off"
                                value={logQuantity}
                                onChange={e => {
                                    setLogQuantity(e.target.value);
                                    setLogError(null);
                                }}
                                placeholder="e.g. 0.0025"
                            />
                            {logType === 'withdrawal' ? (
                                <p className="inv-fee-helper-text">
                                    Available: {formatQuantity8(availableUnitsForWithdrawal)} {unitLabel}
                                </p>
                            ) : holding.quantity !== undefined ? (
                                <p className="inv-fee-helper-text">
                                    Current balance: {formatQuantity8(holding.quantity)} {unitLabel}
                                </p>
                            ) : null}
                        </div>
                        <div className="form-group-inv">
                            <label htmlFor="inv-log-date">Date</label>
                            <input
                                id="inv-log-date"
                                type="date"
                                value={logDate}
                                onChange={e => {
                                    setLogDate(e.target.value);
                                    setLogError(null);
                                }}
                                required
                            />
                        </div>
                    </div>
                    {hasBrokerAllocations && (
                        <p className="inv-fee-helper-text">
                            Updates total holding units. Adjust per-broker lot shares in Edit Holding.
                        </p>
                    )}

                    {logType === 'dividend' && !isLegacyLinkedEdit && (
                        <label className="inv-reinvest-toggle" htmlFor="inv-log-reinvest">
                            <input
                                id="inv-log-reinvest"
                                type="checkbox"
                                checked={logReinvestIntoValue}
                                onChange={e => {
                                    const checked = e.target.checked;
                                    setLogReinvestIntoValue(checked);
                                    if (checked) {
                                        setLogAccountId('');
                                        setLogFee('0');
                                    }
                                    setLogError(null);
                                }}
                            />
                            <span>Reinvest dividend into holding value (+Value, DRIP / Staking)</span>
                        </label>
                    )}

                    <div className="form-group-inv">
                        <label htmlFor="inv-log-account">
                            {logType === 'contribution'
                                ? 'Deduct from Account'
                                : logType === 'dividend'
                                ? 'Deposit into Account'
                                : 'Linked Account (Optional)'}
                            {isLegacyLinkedEdit && <Lock size={12} className="inv-lock-inline" aria-hidden="true" />}
                        </label>
                        <Combobox
                            id="inv-log-account"
                            value={logAccountId}
                            isDisabled={isAccountDisabled}
                            onChange={(val) => {
                                setLogAccountId(val);
                                if (val) {
                                    setLogReinvestIntoValue(false);
                                } else {
                                    setLogFee('0');
                                }
                                setLogError(null);
                            }}
                            options={logAccountOptions}
                            placeholder="-- No Account Sync --"
                            hasCreateAction={false}
                            isClearable={!isLegacyLinkedEdit}
                            ariaLabel="Linked Leaf Account"
                        />
                        {!hasLinkedLogAccount && !isLegacyLinkedEdit && !(logType === 'dividend' && logReinvestIntoValue) && (
                            <p className="inv-fee-helper-text">
                                Link a leaf account above to sync cash &amp; fees with Home.
                            </p>
                        )}
                    </div>

                    {showFeeCategoryPicker && (
                        <div className="form-group-inv">
                            <label htmlFor="inv-log-fee-category">Fee Category</label>
                            <Combobox
                                id="inv-log-fee-category"
                                value={logFeeCategoryId || logFeeCategory}
                                onChange={(val, opt) => {
                                    setLogError(null);
                                    if (!val) {
                                        const resolvedDefault = resolveInvestmentFeeCategory(
                                            DEFAULT_INVESTMENT_FEE_CATEGORY,
                                            undefined,
                                            ledgerCategories
                                        );
                                        setLogFeeCategory(resolvedDefault.feeCategory);
                                        setLogFeeCategoryId(resolvedDefault.feeCategoryId || '');
                                        return;
                                    }
                                    const matchedCat = ledgerCategories.find(
                                        c => c.type === 'expense' && (
                                            (c.id && c.id === (opt?.id || val)) ||
                                            c.name.trim().toLowerCase() === (opt?.label || val).trim().toLowerCase()
                                        )
                                    );
                                    if (matchedCat) {
                                        setLogFeeCategory(matchedCat.name);
                                        setLogFeeCategoryId(matchedCat.id || '');
                                        return;
                                    }
                                    if (opt?.id === DEFAULT_INVESTMENT_FEE_CATEGORY) {
                                        setLogFeeCategory(DEFAULT_INVESTMENT_FEE_CATEGORY);
                                        setLogFeeCategoryId('');
                                        return;
                                    }
                                    setLogFeeCategory(opt?.label || val);
                                    setLogFeeCategoryId(opt?.id && opt.id !== (opt?.label || '') ? opt.id : '');
                                }}
                                options={feeCategoryOptions}
                                placeholder="Select fee expense category..."
                                hasCreateAction={true}
                                onCreate={handleCreateFeeCategory}
                                createPromptPrefix="Create category"
                                ariaLabel="Fee Category"
                            />
                        </div>
                    )}

                    <div className={`inv-net-impact-banner is-${isLegacyLinkedEdit ? 'none' : logNetPreview.direction}`} aria-live="polite">
                        <div className="inv-net-impact-summary">
                            {isLegacyLinkedEdit
                                ? `Legacy holding-only edit — ${effectiveAccountName || 'linked account'} balance & old Home row will not change`
                                : logNetPreview.summaryText}
                        </div>
                        <div className="inv-net-impact-detail">
                            {isLegacyLinkedEdit
                                ? 'Saving updates holding figures only (adjust your pre-upgrade Home transaction separately if cash changed).'
                                : logNetPreview.detailText}
                        </div>
                        {logNetPreview.unitPreviewText && (
                            <div className="inv-net-impact-units">{logNetPreview.unitPreviewText}</div>
                        )}
                    </div>

                    <div className="form-group-inv">
                        <label htmlFor="inv-log-note">Note / Remarks (Optional)</label>
                        <input
                            id="inv-log-note"
                            type="text"
                            value={logNote}
                            onChange={e => setLogNote(e.target.value)}
                            placeholder="e.g. Monthly Pag-IBIG savings contribution"
                        />
                    </div>

                    <div className="inv-form-actions">
                        <button
                            type="button"
                            className="btn-secondary"
                            onClick={onClose}
                            disabled={isSaving}
                        >
                            Cancel
                        </button>
                        <button type="submit" className="btn-primary" disabled={isSaving}>
                            {isSaving
                                ? 'Saving...'
                                : editingLog
                                    ? 'Save Event Changes'
                                    : 'Confirm & Record Event'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}
