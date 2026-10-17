import React, { useState, useRef, useEffect, useMemo } from 'react';
import { Search, Sparkles, X, CornerDownLeft, Check, AlertCircle } from 'lucide-react';
import { parseQuickAddCommand, type ParsedActionPreview } from '../utils/quickAddParser';
import { useFinancialData } from '../context/FinancialDataContext';
import { VoiceInputButton } from './VoiceInputButton';
import { ReceiptCaptureButton } from './ReceiptCaptureButton';
import './FormulaBar.css';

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
 * FormulaBar Component
 * 
 * An Excel-inspired unified command & formula input bar that unambiguously differentiates
 * between local real-time sheet filtering and AI Copilot agentic operations.
 * 
 * - In 'filter' mode: Instant, zero-latency keystroke filtering across the active sheet.
 * - In 'copilot' mode: Natural language agentic execution with action preview confirmation cards.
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
    const inputRef = useRef<HTMLInputElement | null>(null);

    // Dynamic acoustic disambiguation hints from user's accounts and categories
    const hints = useMemo(() => {
        const accountNames = accounts.flatMap(a => {
            const names = [a.name];
            if (a.parentAccountId) {
                const parent = accounts.find(p => p.id === a.parentAccountId);
                if (parent) {
                    names.push(`${parent.name} - ${a.name}`);
                }
            }
            return names;
        });
        const categoryNames = categories.map(c => c.name);
        return Array.from(new Set([...accountNames, ...categoryNames]));
    }, [accounts, categories]);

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
        if (onReceiptCapture) {
            onReceiptCapture(file);
        }
    };

    // Global keyboard shortcut: Ctrl+K or Cmd+K focuses the formula bar
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                inputRef.current?.focus();
            }
            if (e.key === 'Escape') {
                if (actionPreview) {
                    setActionPreview(null);
                } else if (filterQuery) {
                    onFilterChange('');
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [actionPreview, filterQuery, onFilterChange]);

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
                            placeholder="Filter sheet by merchant, account, category, notes, or amount..."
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
