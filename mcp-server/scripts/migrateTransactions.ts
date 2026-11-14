/**
 * @purpose Migration utility for moving root-level Firestore transactions into per-user subcollections (users/{userId}/transactions).
 *          Safeguards user isolation and supports optional cleanup of legacy root documents.
 *
 * @primitive Transaction Migration Utility
 *
 * @sideEffects Reads from root /transactions collection and batch-writes to users/{userId}/transactions; optionally deletes source documents.
 */

import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import * as fs from 'fs';
import * as path from 'path';
import dotenv from 'dotenv';

dotenv.config();

// Ensure script connects to Google Cloud Firestore (not local emulators)
if (process.env.USE_FIREBASE_EMULATORS !== 'true') {
    delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    delete process.env.FIRESTORE_EMULATOR_HOST;
}

const rawProjectId = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCP_PROJECT || 'meowie-accounts-b85ee';

if (getApps().length === 0) {
    initializeApp({
        projectId: rawProjectId
    });
}

// Parse command line arguments: e.g. --database=staging-db or --database=(default)
const args = process.argv.slice(2);
let targetDb = 'staging-db';
let cleanup = false;

for (const arg of args) {
    if (arg.startsWith('--database=')) {
        targetDb = arg.split('=')[1];
    } else if (arg === '--cleanup') {
        cleanup = true;
    }
}

async function runMigration() {
    console.log(`\n===============================================================`);
    console.log(`📦 FIRESTORE SUBCOLLECTION MIGRATION TOOL`);
    console.log(`   Target Project:  ${rawProjectId}`);
    console.log(`   Target Database: ${targetDb}`);
    console.log(`   Cleanup Old:     ${cleanup ? 'YES (--cleanup enabled)' : 'NO (Preserving source docs for safety)'}`);
    console.log(`===============================================================\n`);

    const db = getFirestore(targetDb);
    const rootTransactionsRef = db.collection('transactions');
    const snapshot = await rootTransactionsRef.get();

    console.log(`[1/4] Found ${snapshot.size} transaction documents in root collection '/transactions'.`);

    if (snapshot.empty) {
        console.log(`No documents to migrate in ${targetDb}. Done!`);
        return;
    }

    // -------------------------------------------------------------------------
    // STEP 1: BACKUP TO DISK
    // -------------------------------------------------------------------------
    const backupDir = path.resolve('backups');
    if (!fs.existsSync(backupDir)) {
        fs.mkdirSync(backupDir, { recursive: true });
    }

    const timestampStr = new Date().toISOString().replace(/[:.]/g, '-');
    const safeDbName = targetDb.replace(/[^a-zA-Z0-9_-]/g, '_');
    const backupFilePath = path.join(backupDir, `backup-transactions-${safeDbName}-${timestampStr}.json`);

    const rawDataToBackup = snapshot.docs.map(doc => {
        const data = doc.data();
        return {
            id: doc.id,
            ...data,
            _raw: data,
            _exportedAt: new Date().toISOString()
        };
    });

    fs.writeFileSync(backupFilePath, JSON.stringify(rawDataToBackup, null, 2), 'utf-8');
    console.log(`[2/4] ✅ BACKUP CREATED successfully:`);
    console.log(`      File: ${backupFilePath}`);
    console.log(`      Records Backed Up: ${rawDataToBackup.length}`);

    // -------------------------------------------------------------------------
    // STEP 2: COPY TO /users/{userId}/transactions/{id}
    // -------------------------------------------------------------------------
    console.log(`\n[3/4] Copying documents into user subcollections...`);
    let copiedCount = 0;

    for (const doc of snapshot.docs) {
        const data = doc.data();
        const userId = data.userId;

        if (!userId) {
            console.warn(`      ⚠️ Skipping doc ${doc.id}: No userId found on document.`);
            continue;
        }

        const targetDocRef = db.collection('users').doc(userId).collection('transactions').doc(doc.id);

        // Preserve exact document content
        await targetDocRef.set(data);
        copiedCount++;
        console.log(`      ✓ Migrated: /transactions/${doc.id} -> /users/${userId}/transactions/${doc.id}`);
    }

    console.log(`\n[4/4] Verification check:`);
    console.log(`      Successfully copied ${copiedCount}/${snapshot.size} documents.`);

    // -------------------------------------------------------------------------
    // STEP 3: OPTIONAL CLEANUP
    // -------------------------------------------------------------------------
    if (cleanup) {
        console.log(`\n🧹 Purging root collection documents (--cleanup requested)...`);
        for (const doc of snapshot.docs) {
            await doc.ref.delete();
            console.log(`      Deleted old root doc: /transactions/${doc.id}`);
        }
        console.log(`✅ Old root documents removed.`);
    } else {
        console.log(`\n💡 Source documents preserved in '/transactions'. (Run with --cleanup after verifying UI to delete).`);
    }

    console.log(`\n===============================================================`);
    console.log(`🎉 MIGRATION COMPLETE for ${targetDb}`);
    console.log(`===============================================================\n`);
}

runMigration().catch(err => {
    console.error('Migration failed:', err);
    process.exit(1);
});
