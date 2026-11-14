/**
 * @purpose Authentication Context and Session Provider.
 *          Manages Firebase user authentication lifecycles, Google OAuth sign-in,
 *          local emulator dev test users, and automatic user profile seeding.
 *
 * @primitive AuthSession (Domain: EXP)
 *
 * @invariant Authenticated user sessions trigger asynchronous default account/category provisioning.
 *
 * @sideEffects Listens to Firebase onAuthStateChanged and triggers Firestore user profile initialization.
 */

import React, { createContext, useContext, useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import {
    signInWithPopup,
    signOut,
    onAuthStateChanged,
    signInWithEmailAndPassword,
    createUserWithEmailAndPassword,
    updateProfile
} from 'firebase/auth';
import { auth, googleProvider } from '../firebase/config';
import { initializeUserData } from '../firebase/db';

interface AuthContextType {
    user: User | null;
    loading: boolean;
    loginWithGoogle: () => Promise<void>;
    loginWithTestUser: () => Promise<void>;
    logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

/**
 * @purpose React Context Provider wrapping the component tree with active Firebase authentication state.
 */
export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [user, setUser] = useState<User | null>(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
            setUser(currentUser);
            if (currentUser) {
                // Ensure default accounts and categories are provisioned asynchronously
                initializeUserData(currentUser.uid).catch((err) => {
                    console.warn('Non-blocking user init warning:', err);
                });
            }
            setLoading(false);
        });

        return () => unsubscribe();
    }, []);

    const loginWithGoogle = async () => {
        try {
            await signInWithPopup(auth, googleProvider);
        } catch (error) {
            console.error("Error signing in with Google", error);
            throw error;
        }
    };

    /**
     * Local Dev / Emulator test login:
     * Signs in or creates a real Firebase Auth test user against the local Auth Emulator.
     * Generates a real cryptographic ID token without needing Google OAuth popups.
     */
    const loginWithTestUser = async () => {
        if (!import.meta.env.DEV) {
            throw new Error('Test user login is disabled in production.');
        }
        const testEmail = 'dev@expensetracker.local';
        const testPassword = 'dev-password-123';
        try {
            await signInWithEmailAndPassword(auth, testEmail, testPassword);
        } catch (err: unknown) {
            const errorCode = (err as { code?: string })?.code;
            if (errorCode === 'auth/user-not-found' || errorCode === 'auth/invalid-credential') {
                const cred = await createUserWithEmailAndPassword(auth, testEmail, testPassword);
                await updateProfile(cred.user, {
                    displayName: 'Dev Tester',
                    photoURL: 'https://api.dicebear.com/7.x/bottts/svg?seed=dev'
                });
            } else {
                throw err;
            }
        }
    };

    const logout = async () => {
        try {
            await signOut(auth);
        } catch (error) {
            console.error("Error signing out", error);
        }
    };

    return (
        <AuthContext.Provider value={{ user, loading, loginWithGoogle, loginWithTestUser, logout }}>
            {loading ? (
                <div className="loading-screen">
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1rem' }}>
                        <div style={{ width: '32px', height: '32px', border: '3px solid rgba(255,255,255,0.1)', borderTopColor: 'var(--accent-primary)', borderRadius: '50%', animation: 'spin 1s linear infinite' }} />
                        <span style={{ fontSize: '0.95rem', color: 'var(--text-secondary)' }}>Loading Expense Tracker...</span>
                    </div>
                </div>
            ) : (
                children
            )}
        </AuthContext.Provider>
    );
};

/**
 * @purpose Hook to access current authentication state, user session, and login/logout methods.
 */
// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = () => {
    const context = useContext(AuthContext);
    if (context === undefined) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
};
