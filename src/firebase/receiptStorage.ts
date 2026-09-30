/**
 * Receipt Storage Lifecycle & Quota Management
 * 
 * SWE Architectural Rationale:
 * 1. Financial Ledger Preservation:
 *    Auto-purge NEVER deletes financial records. It only removes the photographic
 *    attachment (`receiptUrl: null`) and marks `receiptPurged: true`.
 * 
 * 2. Idempotent 404-Tolerant Storage Deletion:
 *    Distributed systems hazard: If a file in Cloud Storage was already deleted,
 *    `deleteObject` throws `storage/object-not-found`. This routine treats 404 as
 *    an idempotent success so stale references never block the purge loop.
 * 
 * 3. Atomic Batching:
 *    Firestore updates are committed in batch, ensuring ledger pointers are updated
 *    consistently.
 */

import { db, storage } from './config';
import {
    collection,
    query,
    where,
    orderBy,
    limit,
    getDocs,
    writeBatch,
    doc,
    Timestamp
} from 'firebase/firestore';
import { ref, uploadBytes, getDownloadURL, deleteObject } from 'firebase/storage';
import { getUserEntitlements } from '../utils/entitlements';

export interface QuotaStatus {
    allowed: boolean;
    currentCount: number;
    maxCount: number;
    requiresPurge: boolean;
}

export interface PurgeResult {
    purgedCount: number;
    transactionIds: string[];
}

/**
 * Checks whether a user can store additional receipt photos under their entitlement tier.
 */
export async function checkReceiptStorageQuota(
    userId: string,
    tier: string = 'free'
): Promise<QuotaStatus> {
    const entitlements = getUserEntitlements(tier);
    
    // Count transactions that currently hold an active receipt image
    const q = query(
        collection(db, 'users', userId, 'transactions'),
        where('receiptUrl', '!=', null)
    );
    
    const snapshot = await getDocs(q);
    const currentCount = snapshot.size;

    return {
        allowed: currentCount < entitlements.maxStoredReceipts,
        currentCount,
        maxCount: entitlements.maxStoredReceipts,
        requiresPurge: currentCount >= entitlements.maxStoredReceipts
    };
}

/**
 * Purges the oldest N receipt photos to reclaim storage quota.
 * Removes the Cloud Storage blob and sets `receiptUrl: null` on the transaction document.
 * The core transaction details (amount, items, merchant, split) remain 100% intact.
 */
export async function purgeOldestReceiptPhotos(
    userId: string,
    countToPurge: number = 5
): Promise<PurgeResult> {
    // 1. Find the oldest transactions with active receipt images
    const q = query(
        collection(db, 'users', userId, 'transactions'),
        where('receiptUrl', '!=', null),
        orderBy('date', 'asc'),
        limit(countToPurge)
    );

    const snapshot = await getDocs(q);
    if (snapshot.empty) {
        return { purgedCount: 0, transactionIds: [] };
    }

    const batch = writeBatch(db);
    const targets: Array<{ id: string; receiptUrl: string; storagePath?: string }> = [];

    snapshot.forEach((docSnap) => {
        const data = docSnap.data();
        targets.push({
            id: docSnap.id,
            receiptUrl: data.receiptUrl,
            storagePath: data.storagePath
        });

        // 2. Mark in Firestore: clear receiptUrl, preserve transaction
        batch.update(doc(db, 'users', userId, 'transactions', docSnap.id), {
            receiptUrl: null,
            receiptPurged: true,
            receiptPurgedAt: Timestamp.now()
        });
    });

    // Commit Firestore updates first
    await batch.commit();

    // 3. Delete physical blobs from Cloud Storage with 404 tolerance
    let purgedCount = 0;
    const transactionIds: string[] = [];

    for (const target of targets) {
        transactionIds.push(target.id);
        try {
            // Either use stored path or infer standard path
            const fileRef = target.storagePath
                ? ref(storage, target.storagePath)
                : ref(storage, `receipts/${userId}/${target.id}_receipt.webp`);

            await deleteObject(fileRef);
            purgedCount++;
        } catch (error: unknown) {
            const storageError = error as { code?: string };
            // If the file was already missing (e.g. emulator reset), treat as idempotent success
            if (storageError?.code === 'storage/object-not-found') {
                purgedCount++;
            } else {
                console.warn(`[AutoPurge] Non-fatal storage deletion failure for ${target.id}:`, error);
            }
        }
    }

    return { purgedCount, transactionIds };
}

/**
 * Uploads an optimized receipt photo to Firebase Storage.
 * Generates an isolated path scoped to the user: `receipts/{userId}/{transactionId}_receipt.{ext}`.
 */
export async function uploadReceiptPhoto(
    userId: string,
    transactionId: string,
    file: File | Blob
): Promise<{ downloadUrl: string; storagePath: string }> {
    const ext = file.type === 'image/webp' ? 'webp' : 'jpg';
    const storagePath = `receipts/${userId}/${transactionId}_receipt.${ext}`;
    const storageRef = ref(storage, storagePath);

    const snapshot = await uploadBytes(storageRef, file, {
        contentType: file.type || 'image/webp'
    });

    const downloadUrl = await getDownloadURL(snapshot.ref);
    return { downloadUrl, storagePath };
}
