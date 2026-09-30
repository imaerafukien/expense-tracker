import { useState, useCallback } from 'react';

interface UseReceiptDropZoneOptions {
    onFileDropped: (file: File) => void;
    disabled?: boolean;
}

/**
 * Custom hook to handle drag-and-drop receipt upload across whole pages or containers.
 *
 * Rationale for junior devs:
 * 1. HTML5 Drag and Drop events (dragenter, dragover, dragleave, drop) bubble through child nodes.
 *    By checking `!e.currentTarget.contains(e.relatedTarget as Node)`, we prevent false `dragleave`
 *    triggers when the cursor hovers over nested children.
 * 2. `e.preventDefault()` must be called on `dragover` so the browser permits dropping files.
 * 3. We validate mime type and extension before invoking `onFileDropped`.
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
