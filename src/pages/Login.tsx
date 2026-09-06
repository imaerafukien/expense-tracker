import { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate, Navigate } from 'react-router-dom';

export default function Login() {
    const { loginWithGoogle, user } = useAuth();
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
            </div>
        </div>
    );
}
