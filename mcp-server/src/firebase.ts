/**
 * @purpose Firebase Admin SDK initialization and service export module for Authentication and Firestore.
 *          Supports Application Default Credentials (ADC), service account keys, and local emulator routing.
 *
 * @primitive Firebase Infrastructure Layer
 *
 * @sideEffects Initializes Firebase Admin SDK singleton; sets emulator host environment variables when enabled.
 */

import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import dotenv from 'dotenv';

dotenv.config();

// Connect Firebase Admin to local emulators when explicitly requested
if (process.env.USE_FIREBASE_EMULATORS === 'true') {
    if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
        process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
    }
    if (!process.env.FIRESTORE_EMULATOR_HOST) {
        process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8088';
    }
} else {
    delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    delete process.env.FIRESTORE_EMULATOR_HOST;
}

const rawProjectId = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCP_PROJECT;
const resolvedProjectId = rawProjectId ? rawProjectId.trim().split(/\s+/)[0] : undefined;

// Initialize Firebase Admin SDK
// On Google Cloud Run, it automatically picks up Application Default Credentials (ADC)
// In local development, it can use serviceAccountKey.json or GOOGLE_APPLICATION_CREDENTIALS
if (getApps().length === 0) {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
        try {
            const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY);
            initializeApp({
                credential: cert(serviceAccount),
                projectId: resolvedProjectId || serviceAccount.project_id
            });
        } catch (e) {
            console.warn("Could not parse FIREBASE_SERVICE_ACCOUNT_KEY JSON, falling back to default credentials.", e);
            initializeApp({
                projectId: resolvedProjectId
            });
        }
    } else {
        initializeApp({
            projectId: resolvedProjectId
        });
    }
}

/**
 * @purpose Firebase Admin Auth service instance for validating user ID tokens and managing sessions.
 */
export const adminAuth = getAuth();
const firestoreDbId = process.env.FIRESTORE_DATABASE_ID || '(default)';

/**
 * @purpose Firebase Admin Firestore database instance connected to the configured target database ID.
 */
export const adminDb = getFirestore(firestoreDbId);
