/**
 * @purpose Audio Microphone Capture and Voice Transcription Hook.
 *          Manages browser MediaRecorder audio stream capture, pre-warming microphone streams,
 *          base64 audio encoding, and dispatching speech-to-text queries to Gemini STT backend.
 *
 * @primitive VoiceTranscription (Domain: EXP)
 *
 * @invariant 1. Pre-warmed microphone stream auto-terminates after 5 seconds if not consumed.
 * @invariant 2. Recordings under 512 bytes are discarded to prevent empty network dispatches.
 *
 * @sideEffects Accesses browser navigator.mediaDevices audio hardware; dispatches transcription HTTP queries.
 */

import { useState, useRef, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { api, ApiError } from '../services/api';

/**
 * @purpose Options configuration for the useAudioTranscription hook.
 */
export interface UseAudioTranscriptionOptions {
    /** Callback invoked when audio has been successfully transcribed into verbatim text */
    onTranscribed: (text: string) => void;
    /** Optional context hints for proper nouns (e.g. user accounts, categories, contacts) */
    hints?: string[];
}

/**
 * @purpose Return state and control actions for microphone capture and speech transcription.
 */
export interface UseAudioTranscriptionReturn {
    isRecording: boolean;
    isTranscribing: boolean;
    recordingDuration: number;
    error: string | null;
    startRecording: () => Promise<void>;
    stopRecording: () => void;
    cancelRecording: () => void;
}

/**
 * Probes browser capabilities to select the optimal audio MIME type.
 * Prefers Opus in WebM, falling back to MP4 (Safari/iOS), Ogg, or default.
 */
function getSupportedAudioMimeType(): string {
    if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
        return '';
    }

    const candidateTypes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg;codecs=opus',
        'audio/ogg'
    ];

    for (const candidate of candidateTypes) {
        if (MediaRecorder.isTypeSupported(candidate)) {
            return candidate;
        }
    }

    return '';
}

let primedStreamPromise: Promise<MediaStream | null> | null = null;
let primedStreamCleanupTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * @purpose Pre-warms the browser microphone stream on hover/focus to eliminate capture startup latency.
 */
export function primeMicrophoneStream(): void {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return;
    }
    if (primedStreamCleanupTimer) {
        clearTimeout(primedStreamCleanupTimer);
        primedStreamCleanupTimer = null;
    }
    const requestPromise = navigator.mediaDevices
        .getUserMedia({
            audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true
            }
        })
        .catch(() => null);
    primedStreamPromise = requestPromise;
    primedStreamCleanupTimer = setTimeout(() => {
        if (primedStreamPromise === requestPromise) {
            primedStreamPromise = null;
            void requestPromise.then(stream => {
                stream?.getTracks().forEach(track => track.stop());
            });
        }
    }, 5000);
}

async function consumePrimedMicrophoneStream(): Promise<MediaStream | null> {
    if (!primedStreamPromise) return null;
    const pending = primedStreamPromise;
    primedStreamPromise = null;
    if (primedStreamCleanupTimer) {
        clearTimeout(primedStreamCleanupTimer);
        primedStreamCleanupTimer = null;
    }
    return pending;
}

/**
 * @purpose Custom hook managing microphone capture via Web MediaRecorder API, base64 audio serialization, and Gemini Flash transcription.
 *
 * @param options Transcription callback and phonetic hints.
 * @returns State and controller methods for audio recording.
 */
export function useAudioTranscription({
    onTranscribed,
    hints
}: UseAudioTranscriptionOptions): UseAudioTranscriptionReturn {
    const { user } = useAuth();

    const [isRecording, setIsRecording] = useState<boolean>(false);
    const [isTranscribing, setIsTranscribing] = useState<boolean>(false);
    const [recordingDuration, setRecordingDuration] = useState<number>(0);
    const [error, setError] = useState<string | null>(null);

    // Keep stable references for MediaRecorder, Stream, Timer, and Chunks
    const mediaRecorderRef = useRef<MediaRecorder | null>(null);
    const streamRef = useRef<MediaStream | null>(null);
    const chunksRef = useRef<Blob[]>([]);
    const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const isCancelledRef = useRef<boolean>(false);
    const selectedMimeTypeRef = useRef<string>('');
    const isStartingRef = useRef<boolean>(false);
    const isMountedRef = useRef<boolean>(true);

    // Keep latest options references
    const onTranscribedRef = useRef(onTranscribed);
    onTranscribedRef.current = onTranscribed;

    const hintsRef = useRef(hints);
    hintsRef.current = hints;

    /**
     * Stops all active microphone tracks and releases media devices.
     */
    const cleanupStream = useCallback(() => {
        if (streamRef.current) {
            streamRef.current.getTracks().forEach((track) => {
                track.stop();
            });
            streamRef.current = null;
        }
    }, []);

    /**
     * Clears duration timer interval.
     */
    const clearTimer = useCallback(() => {
        if (timerIntervalRef.current) {
            clearInterval(timerIntervalRef.current);
            timerIntervalRef.current = null;
        }
    }, []);

    /**
     * Cancels the active recording without triggering transcription.
     */
    const cancelRecording = useCallback(() => {
        isCancelledRef.current = true;
        clearTimer();

        if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
            try {
                mediaRecorderRef.current.stop();
            } catch (err) {
                console.warn('[useAudioTranscription] Error stopping recorder on cancel:', err);
            }
        }

        cleanupStream();
        setIsRecording(false);
        setIsTranscribing(false);
        setRecordingDuration(0);
        chunksRef.current = [];
    }, [cleanupStream, clearTimer]);

    /**
     * Starts microphone capture.
     */
    const startRecording = useCallback(async () => {
        if (isStartingRef.current || streamRef.current || mediaRecorderRef.current?.state === 'recording') {
            return;
        }
        isStartingRef.current = true;

        try {
            setError(null);
            isCancelledRef.current = false;
            chunksRef.current = [];

            // Check browser Web Audio API support
            if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
                const msg = 'Microphone audio recording is not supported in this browser.';
                setError(msg);
                return;
            }

            try {
                // Request user microphone access
                const primed = await consumePrimedMicrophoneStream();
                const stream = primed ?? await navigator.mediaDevices.getUserMedia({
                    audio: {
                        echoCancellation: true,
                        noiseSuppression: true,
                        autoGainControl: true
                    }
                });

                if (!isMountedRef.current || isCancelledRef.current) {
                    stream.getTracks().forEach((track) => {
                        track.stop();
                    });
                    return;
                }

                streamRef.current = stream;

                // Determine optimal MIME type
                const mimeType = getSupportedAudioMimeType();
                selectedMimeTypeRef.current = mimeType;

                const recorderOptions: MediaRecorderOptions = {};
                if (mimeType) {
                    recorderOptions.mimeType = mimeType;
                }

                const mediaRecorder = new MediaRecorder(stream, recorderOptions);
                mediaRecorderRef.current = mediaRecorder;

                mediaRecorder.ondataavailable = (event: BlobEvent) => {
                    if (event.data && event.data.size > 0) {
                        chunksRef.current.push(event.data);
                    }
                };

                mediaRecorder.onstop = async () => {
                    cleanupStream();
                    clearTimer();
                    setIsRecording(false);

                    if (isCancelledRef.current) {
                        chunksRef.current = [];
                        return;
                    }

                    const recordedChunks = [...chunksRef.current];
                    chunksRef.current = [];

                    if (recordedChunks.length === 0) {
                        return;
                    }

                    const mime = selectedMimeTypeRef.current || 'audio/webm';
                    const audioBlob = new Blob(recordedChunks, { type: mime });

                    // If recording is empty or near-empty (less than 1KB), skip transcription
                    if (audioBlob.size < 512) {
                        return;
                    }

                    setIsTranscribing(true);

                    try {
                        // Convert audio Blob to base64 Data URL via FileReader
                        const base64DataUrl = await new Promise<string>((resolve, reject) => {
                            const reader = new FileReader();
                            reader.onloadend = () => {
                                if (typeof reader.result === 'string') {
                                    resolve(reader.result);
                                } else {
                                    reject(new Error('Failed to encode audio as base64 string.'));
                                }
                            };
                            reader.onerror = () => reject(reader.error || new Error('FileReader error'));
                            reader.readAsDataURL(audioBlob);
                        });

                        // Send audio payload to backend Gemini STT endpoint
                        const res = await api.transcribeVoice(
                            {
                                audioBase64: base64DataUrl,
                                mimeType: mime,
                                hints: hintsRef.current
                            },
                            user
                        );

                        if (res.success && res.text && res.text.trim()) {
                            onTranscribedRef.current(res.text.trim());
                        }
                    } catch (err: unknown) {
                        console.error('[useAudioTranscription] Transcription failed:', err);
                        let errMessage = 'Failed to transcribe voice input.';
                        if (err instanceof ApiError) {
                            errMessage = err.message;
                        } else if (err instanceof Error) {
                            errMessage = err.message;
                        }
                        setError(errMessage);
                    } finally {
                        setIsTranscribing(false);
                        setRecordingDuration(0);
                    }
                };

                mediaRecorder.onerror = (e) => {
                    console.error('[useAudioTranscription] MediaRecorder error:', e);
                    setError('MediaRecorder encountered an unexpected hardware error.');
                    cancelRecording();
                };

                // Start recording in 250ms chunks to ensure continuous data buffering
                mediaRecorder.start(250);
                setIsRecording(true);
                setRecordingDuration(0);

                // Start timer counting duration in seconds
                timerIntervalRef.current = setInterval(() => {
                    setRecordingDuration((prev) => prev + 1);
                }, 1000);
            } catch (err: unknown) {
                console.error('[useAudioTranscription] Could not start recording:', err);
                let msg = 'Could not access microphone.';
                if (err instanceof DOMException) {
                    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
                        msg = 'Microphone permission was denied. Please allow microphone access in your browser settings.';
                    } else if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
                        msg = 'No microphone device was detected on your system.';
                    }
                }
                setError(msg);
                setIsRecording(false);
                cleanupStream();
                clearTimer();
            }
        } finally {
            isStartingRef.current = false;
        }
    }, [user, cleanupStream, clearTimer, cancelRecording]);

    /**
     * Gracefully stops recording and triggers transcription on recorded chunks.
     */
    const stopRecording = useCallback(() => {
        if (!mediaRecorderRef.current || mediaRecorderRef.current.state === 'inactive') {
            return;
        }

        try {
            mediaRecorderRef.current.stop();
        } catch (err) {
            console.warn('[useAudioTranscription] Error stopping MediaRecorder:', err);
            cancelRecording();
        }
    }, [cancelRecording]);

    // Safety cleanup on unmount
    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            isCancelledRef.current = true;
            clearTimer();
            if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
                try {
                    mediaRecorderRef.current.stop();
                } catch {
                    // ignore during unmount
                }
            }
            cleanupStream();
        };
    }, [cleanupStream, clearTimer]);

    return {
        isRecording,
        isTranscribing,
        recordingDuration,
        error,
        startRecording,
        stopRecording,
        cancelRecording
    };
}
