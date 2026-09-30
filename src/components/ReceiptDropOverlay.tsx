import React from 'react';
import { UploadCloud } from 'lucide-react';

interface ReceiptDropOverlayProps {
    isVisible: boolean;
}

/**
 * Visual drop overlay rendered when an image file is dragged over the page.
 * Uses `pointerEvents: 'none'` so dragging continues smoothly over the overlay itself.
 */
export const ReceiptDropOverlay: React.FC<ReceiptDropOverlayProps> = ({ isVisible }) => {
    if (!isVisible) return null;

    return (
        <div
            style={{
                position: 'fixed',
                inset: 0,
                backgroundColor: 'rgba(59, 130, 246, 0.16)',
                backdropFilter: 'blur(3px)',
                zIndex: 9998,
                border: '3px dashed var(--accent-primary)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                pointerEvents: 'none',
                boxSizing: 'border-box'
            }}
        >
            <div
                style={{
                    background: 'var(--bg-card, #1e293b)',
                    padding: '28px 40px',
                    borderRadius: '16px',
                    boxShadow: '0 20px 40px rgba(0, 0, 0, 0.45)',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    textAlign: 'center',
                    gap: '12px',
                    border: '1px solid rgba(59, 130, 246, 0.4)'
                }}
            >
                <div
                    style={{
                        width: '64px',
                        height: '64px',
                        borderRadius: '50%',
                        background: 'rgba(59, 130, 246, 0.15)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center'
                    }}
                >
                    <UploadCloud size={36} color="var(--accent-primary)" />
                </div>
                <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                    Drop receipt anywhere to scan with AI
                </h3>
                <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--text-muted)' }}>
                    Instant OCR, itemization & automated category assignment
                </p>
            </div>
        </div>
    );
};
