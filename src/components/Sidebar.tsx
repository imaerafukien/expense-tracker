import { NavLink } from 'react-router-dom';
import { LayoutDashboard, Receipt, Settings, PieChart, Users, TrendingUp } from 'lucide-react';
import './Sidebar.css';

export default function Sidebar() {
    const navItems = [
        { name: 'Dashboard', path: '/', icon: LayoutDashboard },
        { name: 'Transactions', path: '/transactions', icon: Receipt },
        { name: 'Debts & Receivables', path: '/debts', icon: Users },
        { name: 'Investments', path: '/investments', icon: TrendingUp },
        { name: 'Insights', path: '/insights', icon: PieChart },
        { name: 'Settings', path: '/settings', icon: Settings },
    ];

    return (
        <aside className="sidebar">
            <div className="sidebar-header">
                <div className="logo-icon">ET</div>
                <span className="logo-text">ExpenseTracker</span>
            </div>
            <nav className="sidebar-nav">
                {navItems.map((item) => (
                    <NavLink
                        key={item.name}
                        to={item.path}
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
    );
}
