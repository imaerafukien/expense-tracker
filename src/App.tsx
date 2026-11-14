/**
 * @purpose Root Application Component and Client Router.
 *          Configures top-level React Router routes, global ErrorBoundary, authenticated ProtectedRoute wrapper,
 *          lazy-loaded view pages, and window drag-and-drop navigation prevention shield.
 *
 * @primitive ApplicationRoot (Domain: EXP)
 *
 * @invariant Protected routes strictly require active Firebase user authentication session.
 *
 * @sideEffects Registers global window dragover and drop listeners to prevent accidental page navigations.
 */

import React, { Suspense, lazy, useEffect } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from './context/AuthContext';
import { PeriodProvider } from './context/PeriodContext';
import { FinancialDataProvider } from './context/FinancialDataContext';
import ErrorBoundary from './components/ErrorBoundary';
import MobileBottomNav from './components/MobileBottomNav';

const Login = lazy(() => import('./pages/Login'));
const Dashboard = lazy(() => import('./pages/Dashboard'));
const InsightsPage = lazy(() => import('./pages/InsightsPage'));
const DebtTrackerPage = lazy(() => import('./pages/DebtTrackerPage'));
const InvestmentsPage = lazy(() => import('./pages/InvestmentsPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));

function LegacyTransactionsRedirect() {
  const location = useLocation();
  return <Navigate to={{ pathname: '/', search: location.search }} replace />;
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();

  if (loading) return <div className="loading-screen">Loading...</div>;
  if (!user) return <Navigate to="/login" replace />;

  return (
    <FinancialDataProvider>
      <PeriodProvider>
        {children}
        <MobileBottomNav />
      </PeriodProvider>
    </FinancialDataProvider>
  );
}

function App() {
  const isStaging = import.meta.env.VITE_APP_ENV === 'staging';

  // Global Drag-and-Drop Safety Shield:
  // By default, browsers (Chrome, Edge, Firefox) treat dropped files as a navigation event,
  // opening the file in a new tab or navigating the current page away, which wipes unsaved state.
  // Calling preventDefault on window dragover and drop ensures dropped files never navigate away.
  useEffect(() => {
    const preventWindowDrop = (e: DragEvent) => {
      e.preventDefault();
    };

    window.addEventListener('dragover', preventWindowDrop);
    window.addEventListener('drop', preventWindowDrop);

    return () => {
      window.removeEventListener('dragover', preventWindowDrop);
      window.removeEventListener('drop', preventWindowDrop);
    };
  }, []);

  return (
    <Router>
      {isStaging && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          zIndex: 99999,
          backgroundColor: '#ff9800',
          color: '#1a1a1a',
          fontSize: '11px',
          fontWeight: 700,
          textAlign: 'center',
          padding: '2px 0',
          letterSpacing: '0.05em',
          pointerEvents: 'none',
          boxShadow: '0 1px 4px rgba(0,0,0,0.2)'
        }}>
          🧪 STAGING ENVIRONMENT &bull; Isolated Database (staging-db)
        </div>
      )}
      <ErrorBoundary>
        <Suspense fallback={<div className="loading-screen">Loading application...</div>}>
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route
              path="/*"
              element={
                <ProtectedRoute>
                  <ErrorBoundary>
                    <Routes>
                      <Route path="/" element={<Dashboard />} />
                      {/* Legacy route: Transactions was merged into Home */}
                      <Route path="/transactions" element={<LegacyTransactionsRedirect />} />
                      <Route path="/debts" element={<DebtTrackerPage />} />
                      <Route path="/investments" element={<InvestmentsPage />} />
                      <Route path="/insights" element={<InsightsPage />} />
                      <Route path="/settings" element={<SettingsPage />} />
                      <Route path="*" element={<Navigate to="/" replace />} />
                    </Routes>
                  </ErrorBoundary>
                </ProtectedRoute>
              }
            />
          </Routes>
        </Suspense>
      </ErrorBoundary>
    </Router>
  );
}

export default App;

