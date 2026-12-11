/**
 * @purpose Investment History Projection, Live Net-Impact Preview, Summary Rollup, and Delete Confirmation Model Engine.
 *          Projects raw InvestmentLog entries into filtered UI history rows with capability flags,
 *          computes live modal previews, aggregates cash/unit totals, and generates delete confirmation models.
 *
 * @primitive ProjectedInvestmentHistoryItem (Domain: EXP)
 *
 * @invariant 1. Computes isLatestValueAffectingLog across all logs per holding BEFORE applying user filters.
 * @invariant 2. Delete confirmation model mirrors planInvestmentLogDelete() semantics 1-to-1 across L1-L6 and valuation states.
 * @invariant 3. Summary rollups round currency via roundCurrency2 and units via roundQuantity8, returning null netQuantityDelta across mixed holdings.
 *
 * @sideEffects Pure projections, aggregations, and string formatting; zero Firestore or React side effects.
 *
 * @whyNot Keeping projections inside investmentLedger.ts: Separating read-only UI projections and formatters
 *         from mutation planners keeps each module focused and prevents UI concerns from coupling to write plans.
 */

import type {
    InvestmentHolding,
    InvestmentLog,
    InvestmentLogLinkageState
} from '../types/accounting';
import { formatCurrency } from './formatters.ts';
import { sanitizeText } from './transactionSanitizers.ts';
import {
    classifyInvestmentLogLinkage,
    computeImpliedUnitPrice,
    DEFAULT_INVESTMENT_FEE_CATEGORY,
    formatQuantity8,
    parsePreviewNumericValue,
    roundCurrency2,
    roundQuantity8,
    toValidDate
} from './investmentMath.ts';

/**
 * @purpose Filter and sort criteria for projecting per-holding or portfolio-wide investment event history.
 */
export interface InvestmentHistoryFilters {
    holdingId?: string;
    eventTypes?: Array<InvestmentLog['type']>;
    linkageStates?: InvestmentLogLinkageState[];
    searchQuery?: string;
    sortOrder?: 'desc' | 'asc';
}

/**
 * @purpose UI-ready projected history row including linkage classification, unit economics, capabilities, and legacy notices.
 */
export interface ProjectedInvestmentHistoryItem {
    log: InvestmentLog;
    id: string;
    holdingId: string;
    holdingName: string;
    holdingSymbol?: string;
    holdingExists: boolean;
    type: InvestmentLog['type'];
    typeLabel: 'Contribution' | 'Dividend' | 'Withdrawal' | 'Valuation Update';
    amount: number;
    fee: number;
    feeCategory?: string;
    netCashAmount: number | null;
    quantityDelta?: number;
    quantityFormatted?: string;
    impliedUnitPrice?: number;
    reinvestIntoValue: boolean;
    previousCurrentValue?: number;
    date: Date;
    createdAt?: Date;
    sourceAccountId?: string;
    sourceAccountName?: string;
    linkageState: InvestmentLogLinkageState;
    syncBadgeLabel: 'Synced to Home' | 'Holding Only' | 'Valuation';
    isLatestValueAffectingLog: boolean;
    capabilities: {
        canEdit: boolean;
        canEditAccountLink: boolean;
        canEditType: boolean;
        canEditFee: boolean;
        canDelete: boolean;
        deleteReversesAccount: boolean;
        deleteReversesHoldingValue: boolean;
        editDisabledReason?: string;
    };
}

/**
 * @purpose Deterministic descending comparator for InvestmentLog entries (date DESC -> createdAt DESC -> id DESC).
 */
function compareInvestmentLogsDesc(a: InvestmentLog, b: InvestmentLog): number {
    const aDate = toValidDate(a.date)?.getTime() ?? 0;
    const bDate = toValidDate(b.date)?.getTime() ?? 0;
    if (bDate !== aDate) return bDate - aDate;
    const aCreated = toValidDate(a.createdAt)?.getTime() ?? aDate;
    const bCreated = toValidDate(b.createdAt)?.getTime() ?? bDate;
    if (bCreated !== aCreated) return bCreated - aCreated;
    return (b.id || '').localeCompare(a.id || '');
}

/**
 * @purpose Returns the document ID of the strictly newest value-affecting log in a holding's log array,
 *          ensuring valuation_update reversals only alter holding.currentValue when not superseded.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant Evaluates contribution, withdrawal, valuation_update, and reinvested dividend logs ordered by date DESC, createdAt DESC, id DESC.
 * @sideEffects Pure lookup; zero mutations.
 */
export function findLatestValueAffectingLogId(logs: InvestmentLog[]): string | undefined {
    const valueAffecting = logs
        .filter(
            l =>
                l.type === 'contribution' ||
                l.type === 'withdrawal' ||
                l.type === 'valuation_update' ||
                (l.type === 'dividend' && l.reinvestIntoValue === true)
        )
        .sort(compareInvestmentLogsDesc);
    return valueAffecting[0]?.id || undefined;
}

/**
 * @purpose Projects raw InvestmentLog entries into a filtered, deterministically sorted history view with capability flags
 *          and pre-filter latest-value-affecting classification.
 *
 * @primitive ProjectedInvestmentHistoryItem (Domain: EXP)
 * @invariant Computes isLatestValueAffectingLog across all logs per holding BEFORE applying user filters.
 * @sideEffects Pure projection; zero mutations.
 */
export function projectInvestmentHistory(
    logs: InvestmentLog[],
    holdings: InvestmentHolding[],
    filters: InvestmentHistoryFilters = {}
): ProjectedInvestmentHistoryItem[] {
    const holdingById = new Map<string, InvestmentHolding>();
    for (const h of holdings) {
        if (h.id) holdingById.set(h.id, h);
    }

    // Determine strictly latest value-affecting log per holding BEFORE filters
    const latestValueLogIdByHolding = new Map<string, string>();
    const logsByHolding = new Map<string, InvestmentLog[]>();
    for (const log of logs) {
        const list = logsByHolding.get(log.holdingId) || [];
        list.push(log);
        logsByHolding.set(log.holdingId, list);
    }

    for (const [holdingId, hLogs] of logsByHolding.entries()) {
        const latestId = findLatestValueAffectingLogId(hLogs);
        if (latestId) {
            latestValueLogIdByHolding.set(holdingId, latestId);
        }
    }

    const sortOrder = filters.sortOrder ?? 'desc';
    const sorted = [...logs].sort((a, b) => (sortOrder === 'asc' ? -compareInvestmentLogsDesc(a, b) : compareInvestmentLogsDesc(a, b)));

    const projected: ProjectedInvestmentHistoryItem[] = [];
    const searchLower = filters.searchQuery?.trim().toLowerCase() || '';

    for (const log of sorted) {
        if (filters.holdingId && log.holdingId !== filters.holdingId) {
            continue;
        }
        if (filters.eventTypes && filters.eventTypes.length > 0 && !filters.eventTypes.includes(log.type)) {
            continue;
        }

        const linkageState = classifyInvestmentLogLinkage(log);
        if (filters.linkageStates && filters.linkageStates.length > 0 && !filters.linkageStates.includes(linkageState)) {
            continue;
        }

        const holding = holdingById.get(log.holdingId);
        const holdingExists = Boolean(holding);
        const holdingName = holding?.name || log.holdingName || 'Holding';
        const holdingSymbol = holding?.symbol;

        if (searchLower) {
            const haystack = [
                holdingName,
                holdingSymbol || '',
                log.note || '',
                log.sourceAccountName || '',
                log.feeCategory || '',
                log.type
            ].join(' ').toLowerCase();
            if (!haystack.includes(searchLower)) {
                continue;
            }
        }

        const isValuation = log.type === 'valuation_update';
        const typeLabel: ProjectedInvestmentHistoryItem['typeLabel'] =
            log.type === 'contribution'
                ? 'Contribution'
                : log.type === 'dividend'
                    ? 'Dividend'
                    : log.type === 'withdrawal'
                        ? 'Withdrawal'
                        : 'Valuation Update';

        const syncBadgeLabel: ProjectedInvestmentHistoryItem['syncBadgeLabel'] = isValuation
            ? 'Valuation'
            : linkageState === 'bidirectionally_linked'
                ? 'Synced to Home'
                : 'Holding Only';

        const amount = roundCurrency2(log.amount || 0);
        const fee = isValuation ? 0 : roundCurrency2(log.fee || 0);
        const netCashAmount = isValuation || !log.sourceAccountId
            ? null
            : log.type === 'contribution'
                ? roundCurrency2(-(amount + fee))
                : roundCurrency2(amount - fee);

        const isLatestValueAffectingLog = Boolean(
            log.id && latestValueLogIdByHolding.get(log.holdingId) === log.id
        );

        const deleteReversesHoldingValue = isValuation
            ? Boolean(
                holding &&
                isLatestValueAffectingLog &&
                typeof log.previousCurrentValue === 'number' &&
                Number.isFinite(log.previousCurrentValue) &&
                Math.abs(roundCurrency2(holding.currentValue || 0) - amount) < 0.01
            )
            : log.type === 'contribution' || log.type === 'withdrawal'
                ? holdingExists
                : holdingExists && Boolean(log.reinvestIntoValue);

        const quantityFormatted =
            log.quantityDelta !== undefined && log.quantityDelta !== 0
                ? `${log.quantityDelta > 0 ? '+' : '-'}${formatQuantity8(Math.abs(log.quantityDelta))}`
                : undefined;

        const impliedUnitPrice = log.unitPrice ?? computeImpliedUnitPrice(amount, log.quantityDelta);

        const editDisabledReason = isValuation
            ? 'Valuation updates are point-in-time snapshots and cannot be edited. Record a new valuation update instead.'
            : !holdingExists
                ? 'The parent holding for this event no longer exists.'
                : undefined;

        projected.push({
            log,
            id: log.id || '',
            holdingId: log.holdingId,
            holdingName,
            holdingSymbol,
            holdingExists,
            type: log.type,
            typeLabel,
            amount,
            fee,
            feeCategory: log.feeCategory,
            netCashAmount,
            quantityDelta: log.quantityDelta,
            quantityFormatted,
            impliedUnitPrice,
            reinvestIntoValue: Boolean(log.reinvestIntoValue),
            previousCurrentValue: log.previousCurrentValue,
            date: toValidDate(log.date) || new Date(),
            createdAt: toValidDate(log.createdAt) ?? undefined,
            sourceAccountId: log.sourceAccountId,
            sourceAccountName: log.sourceAccountName,
            linkageState,
            syncBadgeLabel,
            isLatestValueAffectingLog,
            capabilities: {
                canEdit: !isValuation && holdingExists,
                canEditAccountLink: !isValuation,
                canEditType: !isValuation,
                canEditFee: !isValuation,
                canDelete: true,
                deleteReversesAccount: !isValuation && linkageState === 'bidirectionally_linked',
                deleteReversesHoldingValue,
                ...(editDisabledReason ? { editDisabledReason } : {})
            }
        });
    }

    return projected;
}

/**
 * @purpose Live net-impact preview model for the Log Event modal summary callout across cash, fee, and unit dimensions.
 */
export interface InvestmentLogNetPreview {
    hasAccount: boolean;
    principalAmount: number;
    feeAmount: number;
    netAccountAmount: number;
    direction: 'outflow' | 'inflow' | 'none';
    summaryText: string;
    detailText: string;
    quantityDelta?: number;
    impliedUnitPrice?: number;
    unitPreviewText?: string;
}

/**
 * @purpose Formats the live net-impact preview banner text, account cash deltas, and optional 8-decimal unit preview for the Log Event modal.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant Preserves exact summaryText and detailText for non-reinvested events when quantityDelta and reinvestIntoValue are omitted.
 * @sideEffects Pure calculation; zero mutations.
 */
export function formatInvestmentLogNetPreview(params: {
    type: 'contribution' | 'withdrawal' | 'dividend';
    amount: string | number;
    fee?: string | number | null;
    accountName?: string | null;
    feeCategory?: string | null;
    quantityDelta?: string | number | null;
    holdingSymbol?: string | null;
    reinvestIntoValue?: boolean;
}): InvestmentLogNetPreview {
    const cleanAccountName = sanitizeText(params.accountName, 120);
    const hasAccount = cleanAccountName.length > 0;
    const principalAmount = roundCurrency2(parsePreviewNumericValue(params.amount, 2));
    const feeAmount = hasAccount ? roundCurrency2(parsePreviewNumericValue(params.fee, 2)) : 0;
    const cleanFeeCategory = sanitizeText(params.feeCategory, 100) || DEFAULT_INVESTMENT_FEE_CATEGORY;

    const rawQty = roundQuantity8(parsePreviewNumericValue(params.quantityDelta, 8));
    const signedQty = rawQty > 0
        ? (params.type === 'withdrawal' ? roundQuantity8(-rawQty) : rawQty)
        : undefined;
    const impliedUnitPrice = signedQty !== undefined
        ? computeImpliedUnitPrice(principalAmount, signedQty)
        : undefined;
    const trimmedSymbol = params.holdingSymbol?.trim() || '';
    const unitLabel = trimmedSymbol || 'units';
    const priceSuffix = impliedUnitPrice !== undefined
        ? ` • Implied price: ${formatCurrency(impliedUnitPrice)}/${trimmedSymbol || 'unit'}`
        : '';
    const unitPreviewText = signedQty !== undefined
        ? `${signedQty > 0 ? '+' : '-'}${formatQuantity8(Math.abs(signedQty))} ${unitLabel}${priceSuffix}`
        : undefined;

    const unitExtra = {
        ...(signedQty !== undefined ? { quantityDelta: signedQty } : {}),
        ...(impliedUnitPrice !== undefined ? { impliedUnitPrice } : {}),
        ...(unitPreviewText !== undefined ? { unitPreviewText } : {})
    };

    if (!hasAccount) {
        if (params.type === 'dividend' && params.reinvestIntoValue) {
            return {
                hasAccount: false,
                principalAmount,
                feeAmount: 0,
                netAccountAmount: 0,
                direction: 'none',
                summaryText: 'Reinvested dividend (+Holding Value, no bank sync)',
                detailText: 'Reinvested dividend (DRIP / staking) increases holding value without altering any cash account.',
                ...unitExtra
            };
        }

        return {
            hasAccount: false,
            principalAmount,
            feeAmount: 0,
            netAccountAmount: 0,
            direction: 'none',
            summaryText: 'Holding-only update (no account or fee sync)',
            detailText:
                'Best for historical backfills or untracked accounts. No bank balance or ledger transaction is recorded (log standalone fees via Home → Add Transaction).',
            ...unitExtra
        };
    }

    const principalLabel = params.type === 'contribution'
        ? 'capital contribution'
        : params.type === 'dividend'
            ? 'dividend payout'
            : 'capital withdrawal';

    if (params.type === 'contribution') {
        const netAccountAmount = roundCurrency2(principalAmount + feeAmount);
        const detailText = feeAmount > 0
            ? `${formatCurrency(principalAmount)} ${principalLabel} + ${formatCurrency(feeAmount)} fee • ${cleanFeeCategory}`
            : `${formatCurrency(principalAmount)} ${principalLabel} (no transaction fee)`;

        return {
            hasAccount: true,
            principalAmount,
            feeAmount,
            netAccountAmount,
            direction: 'outflow',
            summaryText: `Total deducted from ${cleanAccountName}: ${formatCurrency(netAccountAmount)}`,
            detailText,
            ...unitExtra
        };
    }

    const netAccountAmount = roundCurrency2(principalAmount - feeAmount);
    const detailText = feeAmount > 0
        ? `${formatCurrency(principalAmount)} ${principalLabel} − ${formatCurrency(feeAmount)} fee • ${cleanFeeCategory}`
        : `${formatCurrency(principalAmount)} ${principalLabel} (no transaction fee)`;

    return {
        hasAccount: true,
        principalAmount,
        feeAmount,
        netAccountAmount,
        direction: 'inflow',
        summaryText: `Net credited to ${cleanAccountName}: ${formatCurrency(netAccountAmount)}`,
        detailText,
        ...unitExtra
    };
}

/**
 * @purpose Aggregated cash-flow and unit summary across a projected (and optionally filtered) investment history slice.
 */
export interface InvestmentHistorySummary {
    totalCount: number;
    contributionTotal: number;
    dividendTotal: number;
    withdrawalTotal: number;
    totalFees: number;
    netQuantityDelta: number | null;
}

/**
 * @purpose Computes deterministic summary totals over projected investment history rows for the History summary strip.
 *
 * @primitive ProjectedInvestmentHistoryItem (Domain: EXP)
 * @invariant Rounds currency sums via roundCurrency2 and unit sums via roundQuantity8; returns netQuantityDelta: null across mixed holdings.
 * @sideEffects Pure calculation; zero mutations.
 */
export function summarizeInvestmentHistory(
    items: ProjectedInvestmentHistoryItem[]
): InvestmentHistorySummary {
    let contributionTotal = 0;
    let dividendTotal = 0;
    let withdrawalTotal = 0;
    let totalFees = 0;
    let rawUnitSum = 0;
    let hasUnitDelta = false;

    const firstHoldingId = items.length > 0 ? items[0].holdingId : null;
    let isSingleHolding = firstHoldingId !== null;

    for (const item of items) {
        if (item.holdingId !== firstHoldingId) {
            isSingleHolding = false;
        }
        if (item.type === 'contribution') {
            contributionTotal += item.amount;
        } else if (item.type === 'dividend') {
            dividendTotal += item.amount;
        } else if (item.type === 'withdrawal') {
            withdrawalTotal += item.amount;
        }
        totalFees += item.fee || 0;

        if (item.quantityDelta !== undefined && item.quantityDelta !== 0) {
            hasUnitDelta = true;
            rawUnitSum += item.quantityDelta;
        }
    }

    return {
        totalCount: items.length,
        contributionTotal: roundCurrency2(contributionTotal),
        dividendTotal: roundCurrency2(dividendTotal),
        withdrawalTotal: roundCurrency2(withdrawalTotal),
        totalFees: roundCurrency2(totalFees),
        netQuantityDelta: isSingleHolding && hasUnitDelta ? roundQuantity8(rawUnitSum) : null
    };
}

/**
 * @purpose Deterministic UI descriptor for the Investment Event Delete confirmation modal across L1, L2, L3, L5, and modern valuation states.
 */
export interface InvestmentDeleteConfirmationModel {
    title: string;
    confirmLabel: string;
    tone: 'danger' | 'warning' | 'info';
    impactBullets: string[];
    legacyBanner?: {
        severity: 'warning' | 'info';
        title: string;
        message: string;
    };
}

/**
 * @purpose Formats a holding-level reversal impact bullet for a non-valuation investment history item.
 */
function buildHoldingReversalImpactBullet(
    item: ProjectedInvestmentHistoryItem,
    currentHolding?: Pick<InvestmentHolding, 'currentValue' | 'quantity' | 'symbol'> | null
): string {
    const unitLabel = currentHolding?.symbol?.trim() || item.holdingSymbol?.trim() || 'units';
    const hasUnits = item.quantityDelta !== undefined && item.quantityDelta !== 0;
    const unitText = hasUnits
        ? `${item.type === 'withdrawal' ? '+' : '-'}${formatQuantity8(Math.abs(item.quantityDelta!))} ${unitLabel}`
        : '';

    if (item.type === 'contribution') {
        return `Reverses ${formatCurrency(item.amount)} cost basis and market value from ${item.holdingName}${unitText ? ` (${unitText})` : ''}.`;
    }
    if (item.type === 'withdrawal') {
        return `Restores ${formatCurrency(item.amount)} back to ${item.holdingName} market value${unitText ? ` (${unitText})` : ''}.`;
    }
    if (item.reinvestIntoValue) {
        return `Reverses ${formatCurrency(item.amount)} reinvested dividend from ${item.holdingName} market value${unitText ? ` (${unitText})` : ''}.`;
    }
    if (unitText) {
        return `Removes dividend payout log and removes ${formatQuantity8(Math.abs(item.quantityDelta!))} ${unitLabel} from ${item.holdingName} (holding value unchanged).`;
    }
    return 'Dividend payout log removed (holding value unchanged).';
}

/**
 * @purpose Builds an unambiguous delete confirmation model matching planInvestmentLogDelete() semantics 1-to-1.
 *
 * @primitive InvestmentLog (Domain: EXP)
 * @invariant 1. Superseded/drifted/audit-only valuation_update always emits a severity:'info' legacyBanner stating holding.currentValue remains untouched.
 * @invariant 2. L3 (bidirectionally_linked) explicitly lists paired Home principal (+ fee if > 0) deletion and leaf account reversal.
 * @sideEffects Pure formatting; zero mutations.
 */
export function buildInvestmentDeleteConfirmation(
    item: ProjectedInvestmentHistoryItem,
    currentHolding?: Pick<InvestmentHolding, 'currentValue' | 'quantity' | 'symbol'> | null
): InvestmentDeleteConfirmationModel {
    const validDate = toValidDate(item.date);
    const formattedDate = validDate
        ? validDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
        : 'recorded date';

    if (item.type === 'valuation_update') {
        if (!item.capabilities.deleteReversesHoldingValue) {
            return {
                title: 'Remove Valuation Log?',
                confirmLabel: 'Remove Valuation Log',
                tone: 'info',
                legacyBanner: {
                    severity: 'info',
                    title: 'Audit-Only Valuation Entry',
                    message: `Removing this valuation entry deletes the audit record only and will NOT change ${item.holdingName}'s current market value${currentHolding ? ` (${formatCurrency(currentHolding.currentValue)})` : ''}.`
                },
                impactBullets: [
                    `Deletes valuation log dated ${formattedDate} (${formatCurrency(item.amount)}).`,
                    'Holding current value and bank accounts remain unchanged.'
                ]
            };
        }

        return {
            title: 'Delete Valuation & Restore Previous Value?',
            confirmLabel: 'Delete & Restore Value',
            tone: 'danger',
            impactBullets: [
                `Restores ${item.holdingName} current value from ${formatCurrency(item.amount)} back to ${formatCurrency(item.previousCurrentValue ?? 0)}.`,
                'No bank account or Home transaction is affected.'
            ]
        };
    }

    const holdingBullet = buildHoldingReversalImpactBullet(item, currentHolding);
    const accountLabel = item.sourceAccountName || 'linked account';

    if (item.linkageState === 'bidirectionally_linked') {
        const accountBullet = item.type === 'contribution'
            ? `Refunds ${formatCurrency(roundCurrency2(item.amount + item.fee))} to ${accountLabel}.`
            : `Reverses ${formatCurrency(Math.max(0, roundCurrency2(item.amount - item.fee)))} credit from ${accountLabel}.`;

        return {
            title: 'Delete & Reverse Synced Event?',
            confirmLabel: 'Delete & Reverse Sync',
            tone: 'danger',
            impactBullets: [
                holdingBullet,
                accountBullet,
                `Deletes paired Home ledger transaction${item.fee > 0 ? 's (principal + fee)' : ''}.`
            ]
        };
    }

    return {
        title: 'Delete Holding Event?',
        confirmLabel: 'Delete Event',
        tone: 'danger',
        impactBullets: [
            holdingBullet,
            'Holding-only event — no bank account or Home transaction will be affected.'
        ]
    };
}
