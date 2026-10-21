import { useState, useRef, useEffect } from 'react';

import { useNavigate, useLocation } from 'react-router-dom';
import { LogOut, Bell, Sparkles, Search, CheckCircle2 } from 'lucide-react';

import { useAuth } from '../context/AuthContext';

import { AI_MODEL_DISPLAY_NAME } from '../constants/ai';

import AiChatDrawer from './AiChatDrawer';

import './Topbar.css';

export default function Topbar() {
    const { user, logout } = useAuth();
    const navigate = useNavigate();
    const location = useLocation();
    const [isAiOpen, setIsAiOpen] = useState(false);
    const [initialAiPrompt, setInitialAiPrompt] = useState<string | undefined>(undefined);
    const [isSeeding, setIsSeeding] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [isNotificationsOpen, setIsNotificationsOpen] = useState(false);
    const [hasUnreadNotifications, setHasUnreadNotifications] = useState(true);
    const notificationRef = useRef<HTMLDivElement | null>(null);

    // Global listener so any component (e.g. FormulaBar) can open the copilot with a prompt
    useEffect(() => {
        const handleOpenCopilot = (e: Event) => {
            const customEvent = e as CustomEvent<{ prompt?: string }>;
            if (customEvent.detail?.prompt) {
                setInitialAiPrompt(customEvent.detail.prompt);
            }
            setIsAiOpen(true);
        };

        window.addEventListener('open-ai-copilot', handleOpenCopilot);
        return () => window.removeEventListener('open-ai-copilot', handleOpenCopilot);
    }, []);

    // Close notifications when clicking outside
    useEffect(() => {
        const handleClickOutside = (e: MouseEvent) => {
            if (notificationRef.current && !notificationRef.current.contains(e.target as Node)) {
                setIsNotificationsOpen(false);
            }
        };

        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const handleSearch = (e: React.FormEvent) => {
        e.preventDefault();
        if (searchQuery.trim()) {
            navigate(`/?q=${encodeURIComponent(searchQuery.trim())}`);
        }
    };

    const toggleNotifications = () => {
        setIsNotificationsOpen(!isNotificationsOpen);
        if (hasUnreadNotifications) {
            setHasUnreadNotifications(false);
        }
    };

    const handleSeedEmulator = async () => {
        if (!import.meta.env.DEV) return;
        if (!user || isSeeding) return;
        setIsSeeding(true);
        try {
            const { seedFirestoreUserData } = await import('../utils/devMockData');
            const res = await seedFirestoreUserData(user.uid);
            alert(`✓ Successfully seeded ${res.transactionCount} transactions across 2025-2026 into Firestore Emulator!`);
        } catch (err: unknown) {
            console.error('Failed to seed emulator:', err);
            alert('Failed to seed emulator: ' + (err instanceof Error ? err.message : String(err)));
        } finally {
            setIsSeeding(false);
        }
    };

    return (
        <>
            <header className="topbar">
                <form className="topbar-search" onSubmit={handleSearch}>
                    <Search size={16} className="topbar-search-icon" />
                    <input
                        type="text"
                        className="topbar-search-input"
                        placeholder="Search transactions (press Enter)..."
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                    />
                </form>

                <div className="topbar-actions">
                    <button
                        type="button"
                        className="topbar-copilot-btn"
                        onClick={() => setIsAiOpen(true)}
                        title="Open Financial Copilot"
                    >
                        <Sparkles size={15} className="topbar-copilot-icon" />
                        <span>AI Co-Pilot</span>
                    </button>

                    <div className="notification-wrapper" ref={notificationRef}>
                        <button
                            className="icon-btn"
                            onClick={toggleNotifications}
                            aria-label="Notifications"
                        >
                            <Bell size={20} />
                            {hasUnreadNotifications && <span className="notification-badge" />}
                        </button>

                        {isNotificationsOpen && (
                            <div className="notification-dropdown">
                                <div className="notification-header">
                                    <span>Notifications</span>
                                    <span style={{ fontSize: '0.75rem', color: 'var(--accent-primary)', cursor: 'pointer' }} onClick={() => setIsNotificationsOpen(false)}>Close</span>
                                </div>
                                <div className="notification-item">
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontWeight: 500, color: 'var(--text-primary)' }}>
                                        <CheckCircle2 size={12} color="#10B981" /> {AI_MODEL_DISPLAY_NAME} Online
                                    </div>
                                    <div>AI receipt OCR and interactive financial co-pilot ready.</div>
                                </div>
                                <div className="notification-item">
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontWeight: 500, color: 'var(--text-primary)' }}>
                                        <CheckCircle2 size={12} color="#10B981" /> Proportional Scaling
                                    </div>
                                    <div>Tax & service charge bill proration enabled.</div>
                                </div>
                            </div>
                        )}
                    </div>

                    {import.meta.env.DEV && import.meta.env.VITE_USE_FIREBASE_EMULATOR === 'true' && (
                        <button
                            type="button"
                            onClick={handleSeedEmulator}
                            disabled={isSeeding}
                            title="Click to seed multi-year sample transactions & accounts into Firestore Emulator"
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: '4px',
                                padding: '0.3rem 0.65rem',
                                borderRadius: '9999px',
                                background: 'rgba(56, 189, 248, 0.15)',
                                border: '1px solid rgba(56, 189, 248, 0.45)',
                                color: '#38bdf8',
                                fontSize: '0.72rem',
                                fontWeight: 700,
                                letterSpacing: '0.04em',
                                cursor: isSeeding ? 'wait' : 'pointer',
                                transition: 'all 0.2s ease'
                            }}
                        >
                            {isSeeding ? '⏳ SEEDING...' : '⚡ SEED EMULATOR'}
                        </button>
                    )}

                    <button
                        type="button"
                        className={`user-profile ${location.pathname === '/settings' ? 'active' : ''}`}
                        onClick={() => navigate('/settings')}
                        title="Account & Profile Settings"
                        aria-label="Account & Profile Settings"
                    >
                        <img src={user?.photoURL || 'https://via.placeholder.com/32'} alt="Profile" className="avatar" />
                        <span className="user-name">{user?.displayName?.split(' ')[0] || 'User'}</span>
                    </button>

                    <button onClick={logout} className="logout-btn" title="Logout">
                        <LogOut size={18} />
                    </button>
                </div>
            </header>

            <AiChatDrawer
                isOpen={isAiOpen}
                onClose={() => {
                    setIsAiOpen(false);
                    setInitialAiPrompt(undefined);
                }}
                initialPrompt={initialAiPrompt}
                onPromptConsumed={() => setInitialAiPrompt(undefined)}
            />
        </>
    );
}
