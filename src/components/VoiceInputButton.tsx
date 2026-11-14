/**
 * @purpose Audio recording button with duration counter and live feedback for Gemini voice transcription.
 */

import React, { useEffect } from 'react';
import { Mic, Square, Loader2, AlertCircle } from 'lucide-react';
import { useAudioTranscription } from '../hooks/useAudioTranscription';
import './VoiceInputButton.css';

/**
 * @purpose Component properties for VoiceInputButton configuring transcription callbacks, speech hints, and autostart.
 */
export interface VoiceInputButtonProps {
    /** Callback invoked with verbatim transcribed text from Gemini */
    onTranscribed: (text: string) => void;
    /** Dynamic context hints (e.g. user accounts, categories, merchants) */
    hints?: string[];
    /** Whether to render in compact (icon-only) mode when idle */
    compact?: boolean;
    /** Disabled state */
    disabled?: boolean;
    /** Optional custom CSS classes */
    className?: string;
    /** Optional tooltip title */
    title?: string;
    autoStart?: boolean;
    onAutoStartConsumed?: () => void;
}

/**
 * Formats seconds into MM:SS format.
 */
function formatDuration(seconds: number): string {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/**
 * @purpose Render accessible microphone trigger managing speech capture, elapsed timer, and transcription state.
 *
 * Provides one-tap speech-to-text recording with animated recording indicators,
 * live duration timer, loading spinner during Gemini transcription, and
 * keyboard accessibility.
 */
export const VoiceInputButton: React.FC<VoiceInputButtonProps> = ({
    onTranscribed,
    hints,
    compact = true,
    disabled = false,
    className = '',
    title,
    autoStart = false,
    onAutoStartConsumed
}) => {
    const {
        isRecording,
        isTranscribing,
        recordingDuration,
        error,
        startRecording,
        stopRecording,
        cancelRecording
    } = useAudioTranscription({
        onTranscribed,
        hints
    });

    useEffect(() => {
        if (autoStart && !isRecording && !isTranscribing && !disabled) {
            startRecording();
            onAutoStartConsumed?.();
        }
    }, [autoStart, isRecording, isTranscribing, disabled, startRecording, onAutoStartConsumed]);

    // Listen for Escape key to cancel recording
    useEffect(() => {
        if (!isRecording) return;

        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                cancelRecording();
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isRecording, cancelRecording]);

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
        e.preventDefault();
        e.stopPropagation();

        if (isRecording) {
            stopRecording();
        } else if (!isTranscribing && !disabled) {
            startRecording();
        }
    };

    // Determine tooltip text
    const computedTitle = title || (
        error
            ? `Microphone error: ${error}. Click to retry.`
            : isTranscribing
            ? 'Transcribing audio with Gemini...'
            : isRecording
            ? 'Recording... Click to stop (or Esc to cancel)'
            : 'Click to speak (Voice input)'
    );

    const buttonClass = [
        'voice-input-btn',
        compact ? 'compact' : '',
        isRecording ? 'recording' : '',
        isTranscribing ? 'transcribing' : '',
        error ? 'has-error' : '',
        className
    ].filter(Boolean).join(' ');

    return (
        <button
            type="button"
            className={buttonClass}
            onClick={handleClick}
            disabled={disabled || isTranscribing}
            title={computedTitle}
            aria-label={computedTitle}
            aria-pressed={isRecording}
        >
            {isTranscribing ? (
                <>
                    <Loader2 size={15} className="voice-spinner" />
                    {!compact && <span>Transcribing...</span>}
                </>
            ) : isRecording ? (
                <>
                    <span className="voice-rec-dot" />
                    <Square size={12} fill="currentColor" />
                    <span className="voice-rec-duration">{formatDuration(recordingDuration)}</span>
                </>
            ) : error ? (
                <>
                    <AlertCircle size={15} />
                    {!compact && <span>Mic Error</span>}
                </>
            ) : (
                <>
                    <Mic size={15} />
                    {!compact && <span>Voice</span>}
                </>
            )}
        </button>
    );
};
