import React, { createContext, useContext, useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import { signInWithPopup, signOut, onAuthStateChanged } from 'firebase/auth';
import { auth, googleProvider } from '../firebase/config';
import { initializeUserData } from '../firebase/db';

interface AuthContextType {
    user: User | null;
    loading: boolean;
    isDevMock: boolean;
    loginWithGoogle: () => Promise<void>;
    loginWithDevMock: () => void;
    logout: () => Promise<void>;
}

const DEV_MOCK_STORAGE_KEY = 'expense_tracker_dev_mock_auth';

function createMockUser(): User {
    return {
        uid: 'dev-test-user-001',
        email: 'dev@expensetracker.local',
        displayName: 'Dev Tester',
        photoURL: 'https://api.dicebear.com/7.x/bottts/svg?seed=dev',
        emailVerified: true,
        isAnonymous: false,
        metadata: {} as any,
        providerData: [],
        refreshToken: '',
        tenantId: null,
        delete: async () => {},
        getIdToken: async () => 'mock-dev-token',
        getIdTokenResult: async () => ({} as any),
        reload: async () => {},
        toJSON: () => ({}),
        phoneNumber: null,
        providerId: 'dev-mock',
    } as unknown as User;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [user, setUser] = useState<User | null>(null);
    const [loading, setLoading] = useState(true);
    const [isDevMock, setIsDevMock] = useState(false);

    useEffect(() => {
        // Fast-path for local development testing
        if (import.meta.env.DEV && localStorage.getItem(DEV_MOCK_STORAGE_KEY) === 'true') {
            const mock = createMockUser();
            setUser(mock);
            setIsDevMock(true);
            setLoading(false);
            initializeUserData(mock.uid).catch((err) => {
                console.warn('Non-blocking dev user init warning:', err);
            });
            return;
        }

        const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
            setUser(currentUser);
            setIsDevMock(false);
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

    const loginWithDevMock = () => {
        if (!import.meta.env.DEV) return;
        localStorage.setItem(DEV_MOCK_STORAGE_KEY, 'true');
        const mock = createMockUser();
        setUser(mock);
        setIsDevMock(true);
        setLoading(false);
        initializeUserData(mock.uid).catch((err) => {
            console.warn('Non-blocking dev user init warning:', err);
        });
    };

    const loginWithGoogle = async () => {
        try {
            await signInWithPopup(auth, googleProvider);
        } catch (error) {
            console.error("Error signing in with Google", error);
            throw error;
        }
    };

    const logout = async () => {
        if (import.meta.env.DEV && isDevMock) {
            localStorage.removeItem(DEV_MOCK_STORAGE_KEY);
            setUser(null);
            setIsDevMock(false);
            return;
        }
        try {
            await signOut(auth);
        } catch (error) {
            console.error("Error signing out", error);
        }
    };

    return (
        <AuthContext.Provider value={{ user, loading, isDevMock, loginWithGoogle, loginWithDevMock, logout }}>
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

// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = () => {
    const context = useContext(AuthContext);
    if (context === undefined) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
};

