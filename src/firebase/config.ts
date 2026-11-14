/**
 * @purpose Firebase Client SDK Initialization and Emulator Routing Configuration.
 *          Initializes Firebase App, Auth, Firestore, and Cloud Storage instances with
 *          automatic local emulator loopback connections during development.
 *
 * @primitive FirebaseClients (Domain: EXP)
 *
 * @invariant Emulators are hooked automatically in DEV mode unless explicitly disabled via VITE_USE_FIREBASE_EMULATOR.
 *
 * @sideEffects Initializes Firebase network connections and configures storage retry timeouts.
 */

import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, connectAuthEmulator } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator } from 'firebase/firestore';
import { getStorage, connectStorageEmulator } from 'firebase/storage';

const firebaseConfig = {
    apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
    authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
    projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
    storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
    messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
    appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);

/**
 * @purpose Firebase Authentication client instance.
 */
export const auth = getAuth(app);

const firestoreDatabaseId = import.meta.env.VITE_FIRESTORE_DATABASE_ID || '(default)';

/**
 * @purpose Cloud Firestore database instance configured with project environment database ID.
 */
export const db = getFirestore(app, firestoreDatabaseId);

/**
 * @purpose Cloud Storage client instance configured with 25s timeout retry limits.
 */
export const storage = getStorage(app);
storage.maxUploadRetryTime = 25000; // 25s timeout instead of Firebase default 10 minutes
storage.maxOperationRetryTime = 25000;

/**
 * @purpose Google OAuth provider instance for user authentication sign-in flows.
 */
export const googleProvider = new GoogleAuthProvider();

// Connect to Firebase Local Emulators during local development
if (import.meta.env.DEV && import.meta.env.VITE_USE_FIREBASE_EMULATOR !== 'false') {
    connectAuthEmulator(auth, 'http://localhost:9099', { disableWarnings: true });
    connectFirestoreEmulator(db, 'localhost', 8088);
    connectStorageEmulator(storage, 'localhost', 9199);
    console.log('⚡ Connected to Firebase Emulators (Auth: 9099, Firestore: 8088, Storage: 9199)');
}
