/**
 * @purpose Authentication Sign-In View Page.
 *          Renders user login interface supporting production Google OAuth sign-in and
 *          local Firebase Auth Emulator test user bypass.
 *
 * @primitive LoginPage (Domain: EXP)
 *
 * @invariant Authenticated users are immediately redirected to root dashboard ('/').
 */

import { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate, Navigate } from 'react-router-dom';

/**
 * @purpose Login page component rendering Google OAuth and dev test sign-in options.
 */
export default function Login() {
    const { loginWithGoogle, loginWithTestUser, user } = useAuth();
    const navigate = useNavigate();
    const [loginError, setLoginError] = useState<string | null>(null);

    if (user) {
        return <Navigate to="/" replace />;
    }

    const handleLogin = async () => {
        setLoginError(null);
        try {
            await loginWithGoogle();
            navigate('/');
        } catch (error: unknown) {
            console.error("Login failed", error);
            const msg = error instanceof Error ? error.message : 'Failed to sign in with Google.';
            setLoginError(msg);
        }
    };

    const handleDevLogin = async () => {
        setLoginError(null);
        try {
            await loginWithTestUser();
            navigate('/');
        } catch (error: unknown) {
            console.error("Emulator test login failed", error);
            const msg = error instanceof Error ? error.message : 'Failed to sign in to Auth Emulator.';
            setLoginError(msg);
        }
    };

    return (
        <div className="login-container">
            <div className="login-card">
                <h1 className="login-title">Expense Tracker</h1>
                <p className="login-subtitle">Manage your assets and liabilities seamlessly.</p>

                {loginError && (
                    <div style={{
                        background: 'rgba(239, 68, 68, 0.1)',
                        border: '1px solid rgba(239, 68, 68, 0.3)',
                        color: '#fca5a5',
                        padding: '0.75rem',
                        borderRadius: '0.75rem',
                        fontSize: '0.85rem',
                        marginBottom: '1rem',
                        textAlign: 'left'
                    }}>
                        {loginError}
                    </div>
                )}

                <button onClick={handleLogin} className="google-btn">
                    Sign in with Google
                </button>

                {import.meta.env.DEV && import.meta.env.VITE_USE_FIREBASE_EMULATOR === 'true' && (
                    <div style={{
                        marginTop: '1.5rem',
                        paddingTop: '1.25rem',
                        borderTop: '1px dashed rgba(255, 255, 255, 0.12)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '0.5rem'
                    }}>
                        <div style={{
                            fontSize: '0.72rem',
                            fontWeight: 600,
                            letterSpacing: '0.05em',
                            textTransform: 'uppercase',
                            color: '#38bdf8'
                        }}>
                            ⚡ Firebase Local Emulator Mode
                        </div>
                        <button
                            type="button"
                            onClick={handleDevLogin}
                            style={{
                                background: 'rgba(56, 189, 248, 0.12)',
                                border: '1px solid rgba(56, 189, 248, 0.35)',
                                color: '#38bdf8',
                                padding: '0.75rem 1rem',
                                borderRadius: '0.75rem',
                                fontSize: '0.88rem',
                                fontWeight: 600,
                                cursor: 'pointer',
                                transition: 'all 0.2s ease',
                                display: 'flex',
                                alignItems: 'center',
                                justifySelf: 'center',
                                justifyContent: 'center',
                                gap: '0.5rem'
                            }}
                        >
                            ⚡ Sign In as Emulator Test User
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
