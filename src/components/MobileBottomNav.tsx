/**
 * @purpose Mobile bottom navigation bar providing quick tab switching and one-touch AI voice recording trigger.
 */

import { NavLink } from 'react-router-dom';
import { Home, LineChart, Mic, HandCoins, Settings } from 'lucide-react';
import { primeMicrophoneStream } from '../hooks/useAudioTranscription';
import './MobileBottomNav.css';

/**
 * @purpose Render responsive bottom bar with quick routes and mic activator for voice expense logging.
 * @primitive MobileBottomNav React component.
 * @sideEffects Primes audio stream and dispatches 'open-ai-copilot' custom event on record click.
 */
export default function MobileBottomNav() {
    const handleQuickRecord = () => {
        primeMicrophoneStream();
        window.dispatchEvent(
            new CustomEvent('open-ai-copilot', {
                detail: {
                    autoRecordVoice: true,
                    autoSubmitVoice: true
                }
            })
        );
    };

    return (
        <nav className="mobile-bottom-nav" aria-label="Mobile quick navigation">
            <NavLink
                to="/"
                end
                className={({ isActive }) => `mobile-bottom-nav-item ${isActive ? 'active' : ''}`}
            >
                <Home size={19} />
                <span>Home</span>
            </NavLink>

            <NavLink
                to="/insights"
                className={({ isActive }) => `mobile-bottom-nav-item ${isActive ? 'active' : ''}`}
            >
                <LineChart size={19} />
                <span>Insights</span>
            </NavLink>

            <button
                type="button"
                className="mobile-bottom-nav-record-btn"
                onClick={handleQuickRecord}
                aria-label="Record expense with voice assistant"
                title="Tap to speak an expense to Financial Copilot"
            >
                <span className="mobile-bottom-nav-record-circle">
                    <Mic size={20} />
                </span>
                <span className="mobile-bottom-nav-record-label">Record</span>
            </button>

            <NavLink
                to="/debts"
                className={({ isActive }) => `mobile-bottom-nav-item ${isActive ? 'active' : ''}`}
            >
                <HandCoins size={19} />
                <span>Debts</span>
            </NavLink>

            <NavLink
                to="/settings"
                className={({ isActive }) => `mobile-bottom-nav-item ${isActive ? 'active' : ''}`}
            >
                <Settings size={19} />
                <span>Settings</span>
            </NavLink>
        </nav>
    );
}
