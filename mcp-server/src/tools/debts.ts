/**
 * @purpose Debt records management tool providing atomic creation, status tracking, and query filtering for receivables and payables.
 *
 * @primitive Debt Records Domain Tool
 *
 * @invariant Debt amounts must be strictly positive; contact balances and debt records update atomically in a Firestore transaction.
 *
 * @sideEffects Reads, creates, and updates debt_records and contacts documents in Firestore.
 */

import { z } from 'zod';
import { adminDb } from '../firebase.js';
import { Timestamp } from 'firebase-admin/firestore';
import { roundCentavos } from './contacts.js';

// -----------------------------------------------------------------------------
// 1. ZOD VALIDATION SCHEMAS
// -----------------------------------------------------------------------------

/**
 * @purpose Zod validation schema for get_debts tool query parameters.
 */
export const GetDebtsSchema = z.object({
    contactId: z.string().optional().describe("Filter debts for a specific contact ID."),
    contactName: z.string().optional().describe("Filter debts by contact name substring."),
    type: z.enum(['receivable', 'payable', 'all']).optional().default('all').describe("Filter by debt type: 'receivable' (they owe user), 'payable' (user owes them), or 'all'."),
    status: z.enum(['pending', 'partial', 'settled', 'unsettled']).optional().default('unsettled').describe("Filter by status. 'unsettled' returns pending and partial debts (default)."),
    limit: z.number().optional().default(20).describe("Maximum number of debt records to return (default 20, max 100).")
});

/**
 * @purpose Zod validation schema for record_debt tool mutation parameters.
 */
export const RecordDebtSchema = z.object({
    contactId: z.string().optional().describe("ID of the contact. If omitted, contactName must be provided to find or create the contact."),
    contactName: z.string().optional().describe("Name of the contact if contactId is not known."),
    type: z.enum(['receivable', 'payable']).describe("'receivable' if the contact owes the user money; 'payable' if the user owes the contact money."),
    amount: z.number().refine(val => val > 0, { message: "The debt principal amount in PHP must be strictly greater than 0." }).describe("The debt principal amount in PHP (must be strictly greater than 0)."),
    notes: z.string().optional().describe("Optional description or purpose of the debt (e.g. 'Dinner share at Wildflour')."),
    dueDate: z.string().optional().describe("Optional due date in ISO 8601 format (YYYY-MM-DD)."),
    confirmed: z.boolean().optional().describe("Set to true if user has explicitly confirmed a high-value debt transaction exceeding the policy threshold.")
});

// -----------------------------------------------------------------------------
// 2. TOOL HANDLERS
// -----------------------------------------------------------------------------

/**
 * @purpose Formatted representation of an unsettled or settled debt record.
 */
export interface DebtRecordFormatted {
    id: string;
    contactId: string;
    contactName: string;
    type: 'receivable' | 'payable';
    amount: number;
    amountSettled: number;
    remainingAmount: number;
    status: 'pending' | 'partial' | 'settled';
    notes?: string;
    dueDate?: string;
    createdAt?: string;
    settledAt?: string;
}

/**
 * @purpose Retrieves debt records with contact filtering, type scoping (receivable/payable), and status matching.
 */
export async function handleGetDebts(userId: string, args: z.infer<typeof GetDebtsSchema>) {
    const debtsRef = adminDb.collection('users').doc(userId).collection('debt_records');
    const snapshot = await debtsRef.orderBy('createdAt', 'desc').limit(100).get();

    const limit = Math.min(Math.max(1, args.limit ?? 20), 100);
    const filterNameLower = args.contactName?.trim().toLowerCase();

    // Map documents to clean objects
    const allDebts: DebtRecordFormatted[] = snapshot.docs.map(doc => {
        const data = doc.data();
        const amount = Number(data.amount || 0);
        const amountSettled = Number(data.amountSettled || 0);
        const remainingAmount = data.remainingAmount !== undefined
            ? Number(data.remainingAmount)
            : Math.max(0, amount - amountSettled);

        let dueDateStr: string | undefined;
        if (data.dueDate?.toDate) {
            dueDateStr = data.dueDate.toDate().toISOString().split('T')[0];
        } else if (data.dueDate instanceof Date) {
            dueDateStr = data.dueDate.toISOString().split('T')[0];
        }

        return {
            id: doc.id,
            contactId: data.contactId || '',
            contactName: data.contactName || 'Unnamed Contact',
            type: data.type as 'receivable' | 'payable',
            amount: roundCentavos(amount),
            amountSettled: roundCentavos(amountSettled),
            remainingAmount: roundCentavos(remainingAmount),
            status: data.status as 'pending' | 'partial' | 'settled',
            notes: data.notes || undefined,
            dueDate: dueDateStr,
            createdAt: data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : undefined,
            settledAt: data.settledAt?.toDate ? data.settledAt.toDate().toISOString() : undefined
        };
    });

    // In-memory filtering
    const filtered = allDebts.filter(d => {
        if (args.contactId && d.contactId !== args.contactId) {
            return false;
        }

        if (filterNameLower && !d.contactName.toLowerCase().includes(filterNameLower)) {
            return false;
        }

        if (args.type && args.type !== 'all' && d.type !== args.type) {
            return false;
        }

        if (args.status === 'unsettled') {
            if (d.status !== 'pending' && d.status !== 'partial') {
                return false;
            }
        } else if (args.status && args.status !== d.status) {
            return false;
        }

        return true;
    });

    const totalOutstanding = roundCentavos(
        filtered.reduce((sum, d) => sum + d.remainingAmount, 0)
    );

    return {
        debts: filtered.slice(0, limit),
        totalCount: filtered.length,
        totalOutstanding
    };
}

/**
 * @purpose Records a new receivable or payable debt atomically updating contact balance and debt status in Firestore.
 */
export async function handleRecordDebt(userId: string, args: z.infer<typeof RecordDebtSchema>) {
    if (!Number.isFinite(args.amount) || args.amount <= 0) {
        throw new Error('Debt amount must be a positive number greater than 0.');
    }

    let targetContactId = args.contactId?.trim();
    let targetContactName = args.contactName?.trim();

    let isNewContact = false;

    // Contact Resolution
    if (targetContactId) {
        const contactSnap = await adminDb.collection('users').doc(userId).collection('contacts').doc(targetContactId).get();
        if (!contactSnap.exists) {
            throw new Error(`Contact not found with ID ${targetContactId}`);
        }
        targetContactName = (contactSnap.data()?.name as string) || targetContactName || 'Contact';
    } else if (targetContactName) {
        const cleanName = targetContactName;
        const contactsRef = adminDb.collection('users').doc(userId).collection('contacts');
        const contactsSnap = await contactsRef.get();

        const existing = contactsSnap.docs.find(d => {
            const docName = (d.data().name as string || '').trim().toLowerCase();
            return docName === cleanName.toLowerCase();
        });

        if (existing) {
            targetContactId = existing.id;
            targetContactName = (existing.data().name as string) || cleanName;
        } else {
            // Allocate contact document reference for 100% atomic creation inside transaction
            const newContactDoc = contactsRef.doc();
            targetContactId = newContactDoc.id;
            targetContactName = cleanName;
            isNewContact = true;
        }
    } else {
        throw new Error("Either contactId or contactName must be specified.");
    }

    // Parse dueDate if provided
    let dueDateTimestamp: Timestamp | null = null;
    if (args.dueDate) {
        const dateStr = args.dueDate.includes('T') ? args.dueDate : `${args.dueDate}T12:00:00`;
        const parsed = new Date(dateStr);
        if (!isNaN(parsed.getTime())) {
            dueDateTimestamp = Timestamp.fromDate(parsed);
        }
    }

    const roundedAmount = roundCentavos(args.amount);
    const balanceDelta = args.type === 'receivable' ? roundedAmount : -roundedAmount;

    // ATOMIC FIRESTORE TRANSACTION: Ensure contact balance & debt record are updated simultaneously
    const result = await adminDb.runTransaction(async (txn) => {
        const contactRef = adminDb.collection('users').doc(userId).collection('contacts').doc(targetContactId!);
        let newBalance: number;

        if (isNewContact) {
            // Set new contact document atomically inside this single transaction
            newBalance = balanceDelta;
            txn.set(contactRef, {
                userId,
                name: targetContactName,
                email: null,
                phone: null,
                notes: null,
                currentBalance: newBalance,
                createdAt: Timestamp.now(),
                updatedAt: Timestamp.now()
            });
        } else {
            const contactSnap = await txn.get(contactRef);
            if (!contactSnap.exists) {
                throw new Error(`Contact not found with ID ${targetContactId}`);
            }

            const contactData = contactSnap.data() || {};
            const existingBalance = Number(contactData.currentBalance || 0);
            newBalance = roundCentavos(existingBalance + balanceDelta);

            txn.update(contactRef, {
                currentBalance: newBalance,
                updatedAt: Timestamp.now()
            });
        }

        const debtRef = adminDb.collection('users').doc(userId).collection('debt_records').doc();
        const debtData = {
            userId,
            contactId: targetContactId,
            contactName: targetContactName,
            type: args.type,
            amount: roundedAmount,
            amountSettled: 0,
            remainingAmount: roundedAmount,
            status: 'pending' as const,
            notes: args.notes?.trim() || null,
            dueDate: dueDateTimestamp,
            createdAt: Timestamp.now(),
            updatedAt: Timestamp.now()
        };

        txn.set(debtRef, debtData);

        return {
            debtId: debtRef.id,
            contactId: targetContactId!,
            contactName: targetContactName!,
            type: args.type,
            amount: roundedAmount,
            status: 'pending' as const,
            newContactBalance: newBalance
        };
    });

    return result;
}
