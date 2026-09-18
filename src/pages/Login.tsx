import { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate, Navigate } from 'react-router-dom';

export default function Login() {
    const { loginWithGoogle, loginWithDevMock, user } = useAuth();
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

    const handleDevLogin = () => {
        if (loginWithDevMock) {
            loginWithDevMock();
            navigate('/');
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

                {import.meta.env.DEV && (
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
                            color: '#f59e0b'
                        }}>
                            🛠️ Dev Mode Testing (Stripped in Prod)
                        </div>
                        <button
                            type="button"
                            onClick={handleDevLogin}
                            style={{
                                background: 'rgba(245, 158, 11, 0.12)',
                                border: '1px solid rgba(245, 158, 11, 0.35)',
                                color: '#fbbf24',
                                padding: '0.75rem 1rem',
                                borderRadius: '0.75rem',
                                fontSize: '0.88rem',
                                fontWeight: 600,
                                cursor: 'pointer',
                                transition: 'all 0.2s ease',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                gap: '0.5rem'
                            }}
                        >
                            Quick Sign In as Dev Tester
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
