import { z } from 'zod';
import {
    resolveTimeframe,
    resolvePriorPeriod,
    type ResolvedTimeframe
} from '../analytics/timeframes.js';
import {
    queryTransactionsInRange,
    queryUserCategories,
    aggregateSpendingSummary,
    comparePeriods,
    calculateBalanceSheet,
    calculateDebtSummary
} from '../analytics/engine.js';

// -----------------------------------------------------------------------------
// 1. ZOD VALIDATION SCHEMAS
// -----------------------------------------------------------------------------

export const GetSpendingSummarySchema = z.object({
    timeframe: z.enum([
        'today',
        'yesterday',
        'this_week',
        'last_week',
        'this_month',
        'last_month',
        'past_30_days',
        'this_year',
        'custom'
    ]).describe("Predefined time window or 'custom'."),
    startDate: z.string().optional()
        .describe("Start date (YYYY-MM-DD), required if timeframe is 'custom'."),
    endDate: z.string().optional()
        .describe("End date (YYYY-MM-DD), required if timeframe is 'custom'."),
    categoryId: z.string().optional()
        .describe("Optional category ID to filter by."),
    categoryName: z.string().optional()
        .describe("Optional category name (e.g. 'Food & Dining', 'Transportation', 'Groceries'). Automatically matched."),
    accountId: z.string().optional()
        .describe("Optional account ID to filter by (e.g. specific credit card or bank)."),
    limitCategories: z.number().optional().default(5)
        .describe("Number of top categories to return in the breakdown.")
});

export const CompareSpendingPeriodsSchema = z.object({
    periodA: z.enum([
        'today',
        'yesterday',
        'this_week',
        'last_week',
        'this_month',
        'last_month',
        'past_30_days',
        'this_year',
        'custom'
    ]).describe("The current or primary period to compare (e.g. 'this_month' or 'this_week')."),
    periodB: z.enum([
        'today',
        'yesterday',
        'this_week',
        'last_week',
        'this_month',
        'last_month',
        'past_30_days',
        'this_year',
        'prior_period',
        'custom'
    ]).describe("The baseline period to compare against. 'prior_period' computes the exact preceding window."),
    categoryName: z.string().optional()
        .describe("Optional category to isolate (e.g. 'Food & Dining' or 'Shopping')."),
    customRangeA: z.object({
        startDate: z.string().describe("YYYY-MM-DD"),
        endDate: z.string().describe("YYYY-MM-DD")
    }).optional().describe("Date range for periodA if periodA is 'custom'."),
    customRangeB: z.object({
        startDate: z.string().describe("YYYY-MM-DD"),
        endDate: z.string().describe("YYYY-MM-DD")
    }).optional().describe("Date range for periodB if periodB is 'custom'.")
});

export const GetBalanceSheetSummarySchema = z.object({});

export const GetDebtSummarySchema = z.object({
    type: z.enum(['receivable', 'payable', 'all']).optional().default('receivable')
        .describe("'receivable' = people who owe you; 'payable' = people you owe; 'all' = both."),
    contactName: z.string().optional()
        .describe("Optional contact name to search/filter by."),
    limit: z.number().optional().default(5)
        .describe("Number of top contacts to return.")
});

// -----------------------------------------------------------------------------
// 2. TOOL HANDLERS
// -----------------------------------------------------------------------------

/**
 * Deterministically aggregates spending, income, and category breakdowns for a user.
 */
export async function handleGetSpendingSummary(
    userId: string,
    args: z.infer<typeof GetSpendingSummarySchema>
) {
    const resolvedTimeframe = resolveTimeframe(args.timeframe, {
        startDate: args.startDate,
        endDate: args.endDate
    });

    const [txResult, categories] = await Promise.all([
        queryTransactionsInRange(
            userId,
            resolvedTimeframe.startTimestamp,
            resolvedTimeframe.endTimestamp,
            500
        ),
        (args.categoryId || args.categoryName) ? queryUserCategories(userId) : Promise.resolve([])
    ]);

    const summary = aggregateSpendingSummary(txResult.docs, txResult.isCapped, {
        timeframe: resolvedTimeframe,
        categoryId: args.categoryId,
        categoryName: args.categoryName,
        accountId: args.accountId,
        limitCategories: args.limitCategories,
        categories
    });

    return summary;
}

/**
 * Compares spending across two distinct periods with percentage changes and trend analysis.
 */
export async function handleCompareSpendingPeriods(
    userId: string,
    args: z.infer<typeof CompareSpendingPeriodsSchema>
) {
    const resolvedA = resolveTimeframe(args.periodA, {
        startDate: args.customRangeA?.startDate,
        endDate: args.customRangeA?.endDate
    });

    let resolvedB: ResolvedTimeframe;
    if (args.periodB === 'prior_period') {
        resolvedB = resolvePriorPeriod(resolvedA);
    } else {
        resolvedB = resolveTimeframe(args.periodB, {
            startDate: args.customRangeB?.startDate,
            endDate: args.customRangeB?.endDate
        });
    }

    // Execute queries in parallel for lowest latency
    const [resultA, resultB, categories] = await Promise.all([
        queryTransactionsInRange(userId, resolvedA.startTimestamp, resolvedA.endTimestamp, 500),
        queryTransactionsInRange(userId, resolvedB.startTimestamp, resolvedB.endTimestamp, 500),
        args.categoryName ? queryUserCategories(userId) : Promise.resolve([])
    ]);

    const summaryA = aggregateSpendingSummary(resultA.docs, resultA.isCapped, {
        timeframe: resolvedA,
        categoryName: args.categoryName,
        categories
    });

    const summaryB = aggregateSpendingSummary(resultB.docs, resultB.isCapped, {
        timeframe: resolvedB,
        categoryName: args.categoryName,
        categories
    });

    return comparePeriods(summaryA, summaryB, args.categoryName);
}

/**
 * Computes an institutional GAAP Balance Sheet summary (Assets = Liabilities + Equity).
 */
export async function handleGetBalanceSheetSummary(
    userId: string,
    _args: z.infer<typeof GetBalanceSheetSummarySchema> = {}
) {
    return await calculateBalanceSheet(userId);
}

/**
 * Computes accounts receivable (who owes you) and accounts payable (who you owe).
 */
export async function handleGetDebtSummary(
    userId: string,
    args: z.infer<typeof GetDebtSummarySchema>
) {
    return await calculateDebtSummary(userId, {
        type: args.type,
        contactName: args.contactName,
        limit: args.limit
    });
}
