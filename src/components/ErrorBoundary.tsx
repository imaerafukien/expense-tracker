/**
 * @purpose Production React error boundary catching render-phase exceptions and displaying recovery fallbacks.
 */

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw, Home, RotateCcw } from 'lucide-react';
import './ErrorBoundary.css';

interface ErrorBoundaryProps {
    children: ReactNode;
    fallback?: ReactNode | ((props: { error: Error; resetError: () => void }) => ReactNode);
    onReset?: () => void;
}

interface ErrorBoundaryState {
    hasError: boolean;
    error: Error | null;
    errorInfo: ErrorInfo | null;
}

/**
 * @purpose Intercept unhandled child component render errors, log diagnostics, and render an accessible recovery view.
 * 
 * Why a Class Component?
 * React 19 does not have an official hook for catching render-phase errors.
 * Error boundaries must implement `componentDidCatch` or `getDerivedStateFromError`.
 * 
 * Benefits:
 * 1. Prevents "White Screen of Death" by catching unhandled exceptions in any child component.
 * 2. Provides clear recovery actions: Try Again (in-memory reset), Reload, or Return Home.
 * 3. Keeps stack traces inspectable via an expandable details accordion for debugging.
 */
export default class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
    constructor(props: ErrorBoundaryProps) {
        super(props);
        this.state = {
            hasError: false,
            error: null,
            errorInfo: null,
        };
    }

    static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
        // Update state so the next render shows the fallback UI
        return { hasError: true, error };
    }

    componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
        this.setState({ errorInfo });
        // Log to browser console and ready for third-party monitoring (e.g. Sentry, Cloud Logging)
        console.error('[ErrorBoundary caught error]:', error, errorInfo);
    }

    handleReset = (): void => {
        this.setState({ hasError: false, error: null, errorInfo: null });
        this.props.onReset?.();
    };

    handleReload = (): void => {
        window.location.reload();
    };

    handleGoHome = (): void => {
        this.setState({ hasError: false, error: null, errorInfo: null });
        window.location.href = '/';
    };

    render(): ReactNode {
        const { hasError, error, errorInfo } = this.state;
        const { children, fallback } = this.props;

        if (hasError && error) {
            // Support custom fallback renderer or component
            if (typeof fallback === 'function') {
                return fallback({ error, resetError: this.handleReset });
            }
            if (fallback) {
                return fallback;
            }

            // Default user-friendly error screen
            return (
                <div className="error-boundary-container">
                    <div className="error-boundary-card">
                        <div className="error-boundary-icon-wrapper">
                            <AlertTriangle size={32} />
                        </div>
                        <h2 className="error-boundary-title">Something went wrong</h2>
                        <p className="error-boundary-message">
                            An unexpected error occurred in this part of the application.
                            You can try again, reload the page, or return to the dashboard.
                        </p>

                        <div className="error-boundary-actions">
                            <button
                                className="error-boundary-btn-primary"
                                onClick={this.handleReset}
                            >
                                <RotateCcw size={16} /> Try Again
                            </button>
                            <button
                                className="error-boundary-btn-secondary"
                                onClick={this.handleReload}
                            >
                                <RefreshCw size={16} /> Reload Page
                            </button>
                            <button
                                className="error-boundary-btn-secondary"
                                onClick={this.handleGoHome}
                            >
                                <Home size={16} /> Dashboard
                            </button>
                        </div>

                        {error && import.meta.env.DEV && (
                            <details className="error-boundary-details">
                                <summary>Technical Details & Stack Trace (Dev Only)</summary>
                                <div className="error-boundary-stack">
                                    <strong>{error.name}: {error.message}</strong>
                                    {errorInfo?.componentStack && (
                                        <div>{errorInfo.componentStack}</div>
                                    )}
                                </div>
                            </details>
                        )}
                    </div>
                </div>
            );
        }

        return children;
    }
}
