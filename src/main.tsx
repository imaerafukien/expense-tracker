/**
 * @purpose Web Application Entry Point and DOM Bootstrap.
 *          Mounts the root React 18 component tree inside HTMLElement '#root' with StrictMode and AuthProvider.
 *
 * @primitive DOMBootstrap (Domain: EXP)
 *
 * @sideEffects Mounts React virtual DOM to document body element '#root'.
 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App.tsx';
import { AuthProvider } from './context/AuthContext.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthProvider>
      <App />
    </AuthProvider>
  </StrictMode>,
);
