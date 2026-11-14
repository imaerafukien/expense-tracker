/**
 * @purpose Main application sidebar providing primary navigation links and mobile drawer integration.
 */

import { useState, useEffect } from 'react';

import { NavLink, useLocation } from 'react-router-dom';
import { Home, Settings, PieChart, Users, TrendingUp, X } from 'lucide-react';

import './Sidebar.css';

/**
 * @purpose Render desktop and mobile navigation links with active state indicator and keyboard dismiss support.
 * @primitive Sidebar React functional component.
 * @sideEffects Listens to global 'toggle-mobile-sidebar' and Escape key events.
 */
export default function Sidebar() {
    const location = useLocation();
    const [openOnPath, setOpenOnPath] = useState<string | null>(null);
    const isMobileOpen = openOnPath === location.pathname;

    useEffect(() => {
        const handleToggleSidebar = () => {
            setOpenOnPath((prev) => (prev === location.pathname ? null : location.pathname));
        };

        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                setOpenOnPath(null);
            }
        };

        window.addEventListener('toggle-mobile-sidebar', handleToggleSidebar);
        window.addEventListener('keydown', handleKeyDown);
        return () => {
            window.removeEventListener('toggle-mobile-sidebar', handleToggleSidebar);
            window.removeEventListener('keydown', handleKeyDown);
        };
    }, [location.pathname]);

    const handleCloseMobile = () => {
        setOpenOnPath(null);
    };

    const navItems = [
        { name: 'Home', path: '/', icon: Home },
        { name: 'Debts & Receivables', path: '/debts', icon: Users },
        { name: 'Investments', path: '/investments', icon: TrendingUp },
        { name: 'Insights', path: '/insights', icon: PieChart },
        { name: 'Settings', path: '/settings', icon: Settings },
    ];

    return (
        <>
            {isMobileOpen && (
                <div
                    className="sidebar-backdrop"
                    onClick={handleCloseMobile}
                    aria-hidden="true"
                />
            )}
            <aside className={`sidebar ${isMobileOpen ? 'mobile-open' : ''}`}>
                <div className="sidebar-header">
                    <div className="sidebar-brand">
                        <div className="logo-icon">ET</div>
                        <span className="logo-text">ExpenseTracker</span>
                    </div>
                    <button
                        type="button"
                        className="sidebar-close-btn"
                        onClick={handleCloseMobile}
                        aria-label="Close navigation menu"
                    >
                        <X size={18} />
                    </button>
                </div>
                <nav className="sidebar-nav">
                    {navItems.map((item) => (
                        <NavLink
                            key={item.name}
                            to={item.path}
                            onClick={handleCloseMobile}
                            className={({ isActive }) =>
                                `nav-item ${isActive ? 'active' : ''}`
                            }
                        >
                            <item.icon className="nav-icon" size={20} />
                            <span className="nav-label">{item.name}</span>
                        </NavLink>
                    ))}
                </nav>
            </aside>
        </>
    );
}
