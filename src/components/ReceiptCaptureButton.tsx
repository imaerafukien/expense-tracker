/**
 * @purpose Reusable camera shutter button and file picker trigger for uploading receipt images.
 */

import React, { useRef } from 'react';
import { Camera } from 'lucide-react';
import './ReceiptCaptureButton.css';

/**
 * @purpose Component properties for ReceiptCaptureButton configuring capture callbacks and compact styling.
 */
export interface ReceiptCaptureButtonProps {
    /** Callback invoked when user selects or captures a receipt image */
    onImageCaptured: (file: File) => void;
    /** Whether to render in compact (icon-only) mode */
    compact?: boolean;
    /** Disabled state */
    disabled?: boolean;
    /** Optional custom CSS classes */
    className?: string;
    /** Optional tooltip title */
    title?: string;
}

/**
 * @purpose Render camera button triggering native camera capture or file selection for expense receipts.
 * 
 * Reusable Receipt Camera / File Capture Button
 * 
 * Embeds a hidden file input with capture="environment" to trigger the device camera
 * on mobile/tablets or standard file picker on desktop.
 */
export const ReceiptCaptureButton: React.FC<ReceiptCaptureButtonProps> = ({
    onImageCaptured,
    compact = true,
    disabled = false,
    className = '',
    title = 'Scan receipt with camera'
}) => {
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
        e.preventDefault();
        e.stopPropagation();
        if (disabled) return;
        fileInputRef.current?.click();
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (file) {
            onImageCaptured(file);
        }
        // Reset input value so the same image can be re-selected if needed
        if (e.target) {
            e.target.value = '';
        }
    };

    const buttonClass = [
        'receipt-capture-btn',
        compact ? 'compact' : '',
        className
    ].filter(Boolean).join(' ');

    return (
        <>
            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="receipt-capture-hidden-input"
                onChange={handleFileChange}
                disabled={disabled}
                aria-hidden="true"
                tabIndex={-1}
            />
            <button
                type="button"
                className={buttonClass}
                onClick={handleClick}
                disabled={disabled}
                title={title}
                aria-label={title}
            >
                <Camera size={15} />
                {!compact && <span>Scan Receipt</span>}
            </button>
        </>
    );
};
