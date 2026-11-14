/**
 * @purpose Drag-and-Drop Receipt File Dropzone Hook.
 *          Handles HTML5 dragover, dragleave, and drop events across containers with child bubbling
 *          protection and image MIME type validation.
 *
 * @primitive DropZoneState (Domain: EXP)
 *
 * @sideEffects Intercepts browser drag-and-drop events and invokes upload callbacks.
 */

import { useState, useCallback } from 'react';

interface UseReceiptDropZoneOptions {
    onFileDropped: (file: File) => void;
    disabled?: boolean;
}

/**
 * @purpose Custom hook to handle drag-and-drop receipt upload across whole pages or containers with child event bubbling protection.
 *
 * @param options Drop callback and disabled flag.
 * @returns Object with isDragging flag and drag event listener props.
 */
export function useReceiptDropZone({ onFileDropped, disabled = false }: UseReceiptDropZoneOptions) {
    const [isDragging, setIsDragging] = useState(false);

    const handleDragOver = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        if (disabled) return;
        // Verify this drag contains files (not text selection)
        if (e.dataTransfer?.types?.includes('Files')) {
            setIsDragging(true);
        }
    }, [disabled]);

    const handleDragLeave = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        // Only mark drag inactive if leaving the current target container completely
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setIsDragging(false);
        }
    }, []);

    const handleDrop = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragging(false);
        if (disabled) return;

        const file = e.dataTransfer?.files?.[0];
        if (file && (file.type.startsWith('image/') || file.name.toLowerCase().match(/\.(jpe?g|png|webp|heic)$/))) {
            onFileDropped(file);
        }
    }, [disabled, onFileDropped]);

    return {
        isDragging,
        dragProps: {
            onDragOver: handleDragOver,
            onDragLeave: handleDragLeave,
            onDrop: handleDrop
        }
    };
}
