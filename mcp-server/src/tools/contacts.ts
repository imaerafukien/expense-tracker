/**
 * @purpose Contacts management tool providing contact creation, directory retrieval, search filtering, and balance aggregation.
 *
 * @primitive Contacts Management Tool
 *
 * @invariant Contact names must be non-empty; duplicate names within a user's directory resolve to the existing contact document.
 *
 * @sideEffects Reads and creates contact documents in Firestore under users/{userId}/contacts.
 */

import { z } from 'zod';
import { adminDb } from '../firebase.js';
import { Timestamp } from 'firebase-admin/firestore';

// -----------------------------------------------------------------------------
// 1. ZOD VALIDATION SCHEMAS
// -----------------------------------------------------------------------------

/**
 * @purpose Zod validation schema for get_contacts tool inputs.
 */
export const GetContactsSchema = z.object({
    searchQuery: z.string().optional().describe("Optional substring search to filter contacts by name or notes."),
    hasBalance: z.boolean().optional().describe("If true, only return contacts with a non-zero balance (|balance| > 0.01)."),
    limit: z.number().optional().default(20).describe("Maximum number of contacts to return (default 20, max 100).")
});

/**
 * @purpose Zod validation schema for create_contact tool inputs.
 */
export const CreateContactSchema = z.object({
    name: z.string().min(1).describe("Full name or nickname of the contact (e.g. 'Marco', 'Sarah Connor')."),
    email: z.string().optional().refine(val => !val || z.string().email().safeParse(val).success, { message: "Invalid email address format." }).describe("Optional email address."),
    phone: z.string().optional().describe("Optional mobile or phone number."),
    notes: z.string().optional().describe("Optional notes or relationship context.")
});

// -----------------------------------------------------------------------------
// 2. HELPER FUNCTIONS
// -----------------------------------------------------------------------------

/**
 * @purpose Rounds a floating-point number to exact 2 decimal places (centavos).
 */
export function roundCentavos(amount: number): number {
    return Math.round((amount + Number.EPSILON) * 100) / 100;
}

// -----------------------------------------------------------------------------
// 3. TOOL HANDLERS
// -----------------------------------------------------------------------------

/**
 * @purpose Retrieves user contacts with optional substring searching, balance filtering, and receivable/payable totals.
 */
export async function handleGetContacts(userId: string, args: z.infer<typeof GetContactsSchema>) {
    const contactsRef = adminDb.collection('users').doc(userId).collection('contacts');
    const snapshot = await contactsRef.orderBy('name', 'asc').get();

    const queryLower = args.searchQuery?.trim().toLowerCase();
    const limit = Math.min(Math.max(1, args.limit ?? 20), 100);

    // Map documents to clean objects
    const allContacts = snapshot.docs.map(doc => {
        const data = doc.data();
        const currentBalance = Number(data.currentBalance || 0);
        return {
            id: doc.id,
            name: (data.name as string) || 'Unnamed Contact',
            email: data.email || undefined,
            phone: data.phone || undefined,
            currentBalance: roundCentavos(currentBalance),
            notes: data.notes || undefined,
            createdAt: data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : undefined
        };
    });

    // In-memory filtering: search query & balance filter
    const filtered = allContacts.filter(c => {
        if (queryLower) {
            const matchesName = c.name.toLowerCase().includes(queryLower);
            const matchesNotes = c.notes ? c.notes.toLowerCase().includes(queryLower) : false;
            if (!matchesName && !matchesNotes) {
                return false;
            }
        }

        if (args.hasBalance) {
            if (Math.abs(c.currentBalance) <= 0.01) {
                return false;
            }
        }

        return true;
    });

    // Compute aggregate receivable and payable sums over matching contacts
    let totalReceivable = 0;
    let totalPayable = 0;

    for (const c of filtered) {
        if (c.currentBalance > 0.01) {
            totalReceivable += c.currentBalance;
        } else if (c.currentBalance < -0.01) {
            totalPayable += Math.abs(c.currentBalance);
        }
    }

    return {
        contacts: filtered.slice(0, limit),
        totalCount: filtered.length,
        totalReceivable: roundCentavos(totalReceivable),
        totalPayable: roundCentavos(totalPayable)
    };
}

/**
 * @purpose Creates a new contact in Firestore, or returns the existing contact if a matching name already exists.
 */
export async function handleCreateContact(userId: string, args: z.infer<typeof CreateContactSchema>) {
    const contactsRef = adminDb.collection('users').doc(userId).collection('contacts');

    const cleanName = args.name.trim();
    const cleanEmail = args.email?.trim() || undefined;
    const cleanPhone = args.phone?.trim() || undefined;
    const cleanNotes = args.notes?.trim() || undefined;

    // Check if contact with same name exists (case-insensitive)
    const snapshot = await contactsRef.get();
    const existingDoc = snapshot.docs.find(doc => {
        const docName = (doc.data().name as string || '').trim().toLowerCase();
        return docName === cleanName.toLowerCase();
    });

    if (existingDoc) {
        const data = existingDoc.data();
        return {
            contactId: existingDoc.id,
            name: (data.name as string) || cleanName,
            alreadyExisted: true,
            currentBalance: roundCentavos(Number(data.currentBalance || 0))
        };
    }

    const payload: Record<string, unknown> = {
        userId,
        name: cleanName,
        email: cleanEmail || null,
        phone: cleanPhone || null,
        notes: cleanNotes || null,
        currentBalance: 0,
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now()
    };

    const docRef = await contactsRef.add(payload);

    return {
        contactId: docRef.id,
        name: cleanName,
        alreadyExisted: false,
        currentBalance: 0
    };
}
