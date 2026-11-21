/**
 * @purpose Unified spreadsheet formula and command bar providing dual-mode real-time filtering and AI copilot actions.
 */

import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';

import { Search, Sparkles, X, CornerDownLeft, Check, AlertCircle } from 'lucide-react';

import { useFinancialData } from '../context/FinancialDataContext';

import { parseQuickAddCommand, type ParsedActionPreview } from '../utils/quickAddParser';
import { buildVoiceHints } from '../utils/voiceHints';

import { VoiceInputButton } from './VoiceInputButton';
import { ReceiptCaptureButton } from './ReceiptCaptureButton';

import './FormulaBar.css';

/**
 * @purpose Operational mode for the FormulaBar distinguishing sheet-local search from copilot interaction.
 */
export type FormulaMode = 'filter' | 'copilot';
export type { ParsedActionPreview };

interface FormulaBarProps {
    mode: FormulaMode;
    onModeChange: (mode: FormulaMode) => void;
    filterQuery: string;
    onFilterChange: (query: string) => void;
    onCopilotSubmit: (prompt: string) => void;
    onDirectTransactionCreate?: (parsed: { merchant: string; amount: number; accountName?: string; categoryName?: string }) => void;
    onReceiptCapture?: (file: File) => void;
    filteredCount?: number;
    totalCount?: number;
}

/**
 * @purpose Render Excel-style formula bar with live filter indexing, quick natural language parser, and voice triggers.
 * 
 * An Excel-inspired unified command & formula input bar that unambiguously differentiates
 * between local real-time sheet filtering and AI Copilot agentic operations.
 * 
 * - In 'filter' mode: Instant, zero-latency keystroke filtering across the active sheet.
 * - In 'copilot' mode: Natural language agentic execution with action preview confirmation cards.
 * - Inline receipt preview strip: Staging preview for captured receipts before launching the scanner modal.
 */
export const FormulaBar: React.FC<FormulaBarProps> = ({
    mode,
    onModeChange,
    filterQuery,
    onFilterChange,
    onCopilotSubmit,
    onDirectTransactionCreate,
    onReceiptCapture,
    filteredCount,
    totalCount
}) => {
    const { accounts, categories } = useFinancialData();
    const [copilotInput, setCopilotInput] = useState('');
    const [actionPreview, setActionPreview] = useState<ParsedActionPreview | null>(null);
    const [pendingReceipt, setPendingReceipt] = useState<{ file: File; previewUrl: string } | null>(null);
    const pendingPreviewUrlRef = useRef<string | null>(null);
    const inputRef = useRef<HTMLInputElement | null>(null);

    const revokePendingPreview = useCallback(() => {
        if (pendingPreviewUrlRef.current) {
            URL.revokeObjectURL(pendingPreviewUrlRef.current);
            pendingPreviewUrlRef.current = null;
        }
    }, []);

    // Clean up any pending object URL when component unmounts
    useEffect(() => {
        return () => {
            if (pendingPreviewUrlRef.current) {
                URL.revokeObjectURL(pendingPreviewUrlRef.current);
                pendingPreviewUrlRef.current = null;
            }
        };
    }, []);

    // Dynamic acoustic disambiguation hints from user's accounts and categories
    const hints = useMemo(() => buildVoiceHints(accounts, categories), [accounts, categories]);

    const handleVoiceTranscribed = (text: string) => {
        if (!text.trim()) return;
        if (mode === 'copilot') {
            setCopilotInput(prev => (prev ? `${prev} ${text}` : text));
        } else {
            onFilterChange(filterQuery ? `${filterQuery} ${text}` : text);
        }
        inputRef.current?.focus();
    };

    const handleReceiptCaptured = (file: File) => {
        revokePendingPreview();
        const previewUrl = URL.createObjectURL(file);
        pendingPreviewUrlRef.current = previewUrl;
        setPendingReceipt({ file, previewUrl });
    };

    const handleRemovePendingReceipt = () => {
        revokePendingPreview();
        setPendingReceipt(null);
    };

    const handleReviewAndScan = () => {
        if (!pendingReceipt || !onReceiptCapture) return;
        const { file } = pendingReceipt;
        onReceiptCapture(file);
        revokePendingPreview();
        setPendingReceipt(null);
    };

    // Global keyboard shortcut: Ctrl+K or Cmd+K focuses the formula bar
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                inputRef.current?.focus();
            }
            if (e.key === 'Escape') {
                if (pendingReceipt) {
                    revokePendingPreview();
                    setPendingReceipt(null);
                } else if (actionPreview) {
                    setActionPreview(null);
                } else if (filterQuery) {
                    onFilterChange('');
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [pendingReceipt, revokePendingPreview, actionPreview, filterQuery, onFilterChange]);

    const handleClearFilter = () => {
        onFilterChange('');
        inputRef.current?.focus();
    };

    const handleCopilotKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            const trimmed = copilotInput.trim();
            if (!trimmed) return;

            // Check if it's a direct transaction creation command
            const preview = parseQuickAddCommand(trimmed);
            if (preview) {
                setActionPreview(preview);
            } else {
                // Analytical question or general chat (e.g. "How much did I spend on dining?")
                onCopilotSubmit(trimmed);
                setCopilotInput('');
            }
        }
    };

    const handleConfirmActionPreview = () => {
        if (!actionPreview) return;
        if (onDirectTransactionCreate) {
            onDirectTransactionCreate({
                merchant: actionPreview.merchant,
                amount: actionPreview.amount,
                accountName: actionPreview.accountHint
            });
        } else {
            onCopilotSubmit(actionPreview.rawPrompt);
        }
        setActionPreview(null);
        setCopilotInput('');
    };

    const isFiltered = Boolean(filterQuery && filterQuery.trim().length > 0);

    return (
        <div className="formula-bar-container">
            <div className={`formula-bar ${mode === 'copilot' ? 'mode-copilot' : 'mode-filter'}`}>
                {/* Segmented Mode Selector */}
                <div className="formula-mode-switch" role="tablist" aria-label="Formula Bar Mode">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={mode === 'filter'}
                        className={`mode-btn ${mode === 'filter' ? 'active' : ''}`}
                        onClick={() => {
                            onModeChange('filter');
                            inputRef.current?.focus();
                        }}
                        title="Filter rows in the current sheet ledger"
                    >
                        <Search size={13} className="mode-icon" />
                        <span>⌕ Filter</span>
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={mode === 'copilot'}
                        className={`mode-btn ${mode === 'copilot' ? 'active' : ''}`}
                        onClick={() => {
                            onModeChange('copilot');
                            inputRef.current?.focus();
                        }}
                        title="Ask AI Copilot or run natural language transaction commands"
                    >
                        <Sparkles size={13} className="mode-icon" />
                        <span>✦ fx Copilot</span>
                    </button>
                </div>

                <div className="formula-divider" />

                {/* Primary Input */}
                <div className="formula-input-wrapper">
                    <span className="formula-prefix-label tabular-nums">fx</span>
                    {mode === 'filter' ? (
                        <input
                            ref={inputRef}
                            type="text"
                            className="formula-input"
                            placeholder="Filter sheet by merchant, details, account, category, notes, or amount..."
                            value={filterQuery}
                            onChange={(e) => onFilterChange(e.target.value)}
                        />
                    ) : (
                        <input
                            ref={inputRef}
                            type="text"
                            className="formula-input copilot-input"
                            placeholder='Ask Copilot (e.g. "Add ₱1,850 Wildflour on BPI Visa" or "What did I spend on groceries?")...'
                            value={copilotInput}
                            onChange={(e) => setCopilotInput(e.target.value)}
                            onKeyDown={handleCopilotKeyDown}
                        />
                    )}
                </div>

                {/* Trailing Controls & Indicators */}
                <div className="formula-trailing">
                    {mode === 'filter' && isFiltered && (
                        <div className="filter-badge">
                            <span>{filteredCount ?? 0} / {totalCount ?? 0} rows</span>
                            <button
                                type="button"
                                className="clear-btn"
                                onClick={handleClearFilter}
                                title="Clear filter (Esc)"
                            >
                                <X size={12} />
                            </button>
                        </div>
                    )}

                    {mode === 'copilot' && copilotInput.trim() && (
                        <button
                            type="button"
                            className="copilot-submit-btn"
                            onClick={() => {
                                const trimmed = copilotInput.trim();
                                if (!trimmed) return;
                                const preview = parseQuickAddCommand(trimmed);
                                if (preview) {
                                    setActionPreview(preview);
                                } else {
                                    onCopilotSubmit(trimmed);
                                    setCopilotInput('');
                                }
                            }}
                        >
                            <span>Send</span>
                            <CornerDownLeft size={12} />
                        </button>
                    )}

                    <ReceiptCaptureButton
                        onImageCaptured={handleReceiptCaptured}
                        title="Scan or upload receipt image"
                    />

                    <VoiceInputButton
                        onTranscribed={handleVoiceTranscribed}
                        hints={hints}
                        title="Dictate filter query or Copilot command"
                    />

                    <div className="kbd-shortcut" title="Press Ctrl+K or Cmd+K to focus">
                        <span>⌘K</span>
                    </div>
                </div>
            </div>

            {/* Inline Receipt Preview Strip */}
            {pendingReceipt && (
                <div className="formula-receipt-strip" role="group" aria-label="Pending receipt">
                    <img
                        src={pendingReceipt.previewUrl}
                        alt="Receipt preview"
                        className="formula-receipt-thumb"
                    />
                    <div className="formula-receipt-info">
                        <span className="formula-receipt-name" title={pendingReceipt.file.name}>
                            {pendingReceipt.file.name}
                        </span>
                        <span className="formula-receipt-size">
                            {(pendingReceipt.file.size / 1024).toFixed(1)} KB
                        </span>
                    </div>
                    <div className="formula-receipt-actions">
                        <button
                            type="button"
                            className="formula-receipt-scan-btn"
                            onClick={handleReviewAndScan}
                            disabled={!onReceiptCapture}
                        >
                            <Sparkles size={13} />
                            <span>Review & Scan</span>
                        </button>
                        <button
                            type="button"
                            className="formula-receipt-remove-btn"
                            onClick={handleRemovePendingReceipt}
                            aria-label="Remove receipt"
                            title="Remove receipt (Esc)"
                        >
                            <X size={14} />
                        </button>
                    </div>
                </div>
            )}

            {/* Transient Action Confirmation Card */}
            {actionPreview && (
                <div className="copilot-action-card">
                    <div className="action-card-header">
                        <div className="action-card-title">
                            <Sparkles size={14} color="#bc8cff" />
                            <span>PROPOSED TRANSACTION (AI COPILOT)</span>
                        </div>
                        <button
                            type="button"
                            className="action-card-close"
                            onClick={() => setActionPreview(null)}
                            title="Dismiss (Esc)"
                        >
                            <X size={14} />
                        </button>
                    </div>

                    <div className="action-card-body">
                        <div className="action-card-field">
                            <span className="field-label">MERCHANT</span>
                            <span className="field-value">{actionPreview.merchant}</span>
                        </div>
                        <div className="action-card-field">
                            <span className="field-label">AMOUNT</span>
                            <span className="field-value tabular-nums status-expense">-₱{actionPreview.amount.toFixed(2)}</span>
                        </div>
                        {actionPreview.accountHint && (
                            <div className="action-card-field">
                                <span className="field-label">TARGET ACCOUNT</span>
                                <span className="field-value">{actionPreview.accountHint}</span>
                            </div>
                        )}
                    </div>

                    <div className="action-card-footer">
                        <div className="action-card-hint">
                            <AlertCircle size={12} />
                            <span>Press Enter to confirm and record directly to ledger</span>
                        </div>
                        <div className="action-card-btns">
                            <button
                                type="button"
                                className="action-cancel-btn"
                                onClick={() => setActionPreview(null)}
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                className="action-confirm-btn"
                                onClick={handleConfirmActionPreview}
                            >
                                <Check size={13} />
                                <span>Confirm & Record</span>
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};
