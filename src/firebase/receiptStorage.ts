/**
 * @purpose Receipt Storage Lifecycle and Quota Management Engine.
 *          Enforces tier storage limits, conducts 404-tolerant idempotent photographic blob purges,
 *          and uploads optimized receipt images while strictly preserving financial ledger entries.
 *
 * @primitive ReceiptStorageQuota (Domain: EXP)
 *
 * @invariant 1. Auto-purge never deletes financial transaction records; only clears receiptUrl and marks receiptPurged: true.
 * @invariant 2. Storage blob deletion is idempotent; 404 storage/object-not-found errors are treated as success.
 *
 * @sideEffects Mutates Cloud Storage blobs and updates Firestore transaction documents in atomic batches.
 *
 * @whyNot Hard delete transactions: Ledger consistency requires financial data to remain immutable even when
 *         ephemeral receipt photos are pruned to respect storage quotas.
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

/**
 * @purpose Storage quota status representing allowed state, current count, and purge requirement.
 */
export interface QuotaStatus {
    allowed: boolean;
    currentCount: number;
    maxCount: number;
    requiresPurge: boolean;
}

/**
 * @purpose Result metrics of a receipt storage purge operation.
 */
export interface PurgeResult {
    purgedCount: number;
    transactionIds: string[];
}

/**
 * @purpose Checks whether a user can store additional receipt photos under their entitlement tier.
 *
 * @param userId User UID.
 * @param tier Subscription tier (default: 'free').
 * @returns QuotaStatus indicating current usage and capacity.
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
 * @purpose Purges the oldest N receipt photos to reclaim storage quota while preserving financial ledger rows.
 *
 * @primitive PurgeResult (Domain: EXP)
 *
 * @invariant Preserves all transaction accounting data (amount, items, split) while nullifying receiptUrl.
 *
 * @sideEffects Deletes files from Cloud Storage and updates Firestore transaction documents.
 *
 * @param userId Target user UID.
 * @param countToPurge Number of oldest receipt photos to remove (default: 5).
 * @returns PurgeResult detailing purged count and affected transaction IDs.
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
 * @purpose Uploads an optimized receipt photo to Firebase Storage under user-isolated path.
 *
 * @param userId User UID.
 * @param transactionId Transaction entity ID.
 * @param file File or Blob to upload.
 * @returns Download URL and storage reference path.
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
