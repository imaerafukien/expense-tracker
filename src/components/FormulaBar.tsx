/**
 * @purpose Unified spreadsheet formula and command bar providing dual-mode real-time filtering and AI copilot actions.
 */

import React, { useState, useRef, useEffect, useMemo, useCallback, useId } from 'react';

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

/**
 * @purpose Category branch suggestion item displayed in the FormulaBar filter dropdown.
 */
export interface FormulaCategoryBranchSuggestion {
    id: string;
    name: string;
    fullPath: string;
    color?: string;
    type?: 'expense' | 'income';
    depth?: number;
    txCount?: number;
}

/**
 * @purpose Active category branch filter pill metadata rendered inside the FormulaBar.
 */
export interface FormulaActiveCategoryBranch {
    id: string;
    fullPath: string;
    color?: string;
}

interface FormulaBarProps {
    mode: FormulaMode;
    onModeChange: (mode: FormulaMode) => void;
    filterQuery: string;
    onFilterChange: (query: string) => void;
    categorySuggestions?: FormulaCategoryBranchSuggestion[];
    selectedCategoryBranch?: FormulaActiveCategoryBranch | null;
    onSelectCategoryBranch?: (branchId: string | null) => void;
    onClearFilter?: () => void;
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
    categorySuggestions = [],
    selectedCategoryBranch = null,
    onSelectCategoryBranch,
    onClearFilter,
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
    const [isFilterFocused, setIsFilterFocused] = useState(false);
    const [isBranchDropdownDismissed, setIsBranchDropdownDismissed] = useState(false);
    const [highlightedBranchIdx, setHighlightedBranchIdx] = useState(-1);
    const pendingPreviewUrlRef = useRef<string | null>(null);
    const containerRef = useRef<HTMLDivElement | null>(null);
    const inputRef = useRef<HTMLInputElement | null>(null);
    const dropdownId = useId();
    const getBranchOptionId = useCallback((index: number) => `${dropdownId}-branch-${index}`, [dropdownId]);

    const hasBranchMatches = mode === 'filter' && Boolean(filterQuery.trim()) && categorySuggestions.length > 0;
    const showCategoryDropdown = isFilterFocused && hasBranchMatches && !isBranchDropdownDismissed;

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

    /**
     * @purpose Clears both the free-text filter query and active category branch chip, restoring focus.
     */
    const handleClearFilter = useCallback(() => {
        if (onClearFilter) {
            onClearFilter();
        } else {
            onFilterChange('');
            onSelectCategoryBranch?.(null);
        }
        setIsBranchDropdownDismissed(true);
        setHighlightedBranchIdx(-1);
        inputRef.current?.focus();
    }, [onClearFilter, onFilterChange, onSelectCategoryBranch]);

    /**
     * @purpose Applies a suggested category branch filter and closes the suggestion listbox.
     */
    const handlePickCategoryBranch = useCallback((branch: FormulaCategoryBranchSuggestion) => {
        onSelectCategoryBranch?.(branch.id);
        setIsBranchDropdownDismissed(true);
        setHighlightedBranchIdx(-1);
        inputRef.current?.focus();
    }, [onSelectCategoryBranch]);

    // Dismiss category suggestion dropdown when clicking outside FormulaBar
    useEffect(() => {
        if (!showCategoryDropdown) return;
        const handleClickOutside = (event: MouseEvent) => {
            if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
                setIsFilterFocused(false);
                setIsBranchDropdownDismissed(true);
                setHighlightedBranchIdx(-1);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [showCategoryDropdown]);

    // Global keyboard shortcut: Ctrl+K or Cmd+K focuses the formula bar
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                inputRef.current?.focus();
            }
            if (e.key === 'Escape') {
                if (e.defaultPrevented || showCategoryDropdown) {
                    return;
                }
                if (pendingReceipt) {
                    revokePendingPreview();
                    setPendingReceipt(null);
                } else if (actionPreview) {
                    setActionPreview(null);
                } else if (filterQuery || selectedCategoryBranch) {
                    handleClearFilter();
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [
        pendingReceipt,
        revokePendingPreview,
        actionPreview,
        filterQuery,
        selectedCategoryBranch,
        showCategoryDropdown,
        handleClearFilter
    ]);

    /**
     * @purpose Handles ArrowUp/ArrowDown, Enter selection, and two-stage Escape dismissal in the filter listbox.
     */
    const handleFilterKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'ArrowDown') {
            if (showCategoryDropdown) {
                e.preventDefault();
                setHighlightedBranchIdx(prev => (prev + 1) % categorySuggestions.length);
            } else if (hasBranchMatches) {
                e.preventDefault();
                setIsBranchDropdownDismissed(false);
                setHighlightedBranchIdx(0);
            }
        } else if (e.key === 'ArrowUp') {
            if (showCategoryDropdown) {
                e.preventDefault();
                setHighlightedBranchIdx(prev => (prev <= 0 ? categorySuggestions.length - 1 : prev - 1));
            }
        } else if (e.key === 'Enter') {
            if (e.nativeEvent.isComposing) return;
            if (showCategoryDropdown && highlightedBranchIdx >= 0 && highlightedBranchIdx < categorySuggestions.length) {
                e.preventDefault();
                handlePickCategoryBranch(categorySuggestions[highlightedBranchIdx]);
            }
        } else if (e.key === 'Escape') {
            if (showCategoryDropdown) {
                e.preventDefault();
                e.stopPropagation();
                setIsBranchDropdownDismissed(true);
                setHighlightedBranchIdx(-1);
            }
        }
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

    const isFiltered = Boolean((filterQuery && filterQuery.trim().length > 0) || selectedCategoryBranch);

    return (
        <div ref={containerRef} className="formula-bar-container">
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
                            setIsFilterFocused(false);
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
                    {mode === 'filter' && selectedCategoryBranch && (
                        <span
                            className="formula-category-branch-chip"
                            title={`Filtered by category branch: ${selectedCategoryBranch.fullPath}`}
                        >
                            {selectedCategoryBranch.color && (
                                <span
                                    className="formula-branch-dot"
                                    style={{ backgroundColor: selectedCategoryBranch.color }}
                                    aria-hidden="true"
                                />
                            )}
                            <span className="formula-branch-chip-label">{selectedCategoryBranch.fullPath}</span>
                            <button
                                type="button"
                                className="formula-branch-chip-remove"
                                onClick={() => {
                                    onSelectCategoryBranch?.(null);
                                    inputRef.current?.focus();
                                }}
                                aria-label={`Remove category filter ${selectedCategoryBranch.fullPath}`}
                                title="Clear category branch filter"
                            >
                                <X size={11} aria-hidden="true" />
                            </button>
                        </span>
                    )}
                    {mode === 'filter' ? (
                        <input
                            ref={inputRef}
                            type="text"
                            className="formula-input"
                            placeholder="Filter sheet by merchant, details, account, category, notes, or amount..."
                            value={filterQuery}
                            onChange={(e) => {
                                onFilterChange(e.target.value);
                                setIsBranchDropdownDismissed(false);
                                setHighlightedBranchIdx(-1);
                            }}
                            onFocus={() => {
                                setIsFilterFocused(true);
                                setIsBranchDropdownDismissed(false);
                            }}
                            onBlur={() => {
                                setIsFilterFocused(false);
                                setHighlightedBranchIdx(-1);
                            }}
                            onKeyDown={handleFilterKeyDown}
                            aria-expanded={showCategoryDropdown}
                            aria-autocomplete="list"
                            aria-controls={showCategoryDropdown ? dropdownId : undefined}
                            aria-activedescendant={
                                showCategoryDropdown && highlightedBranchIdx >= 0
                                    ? getBranchOptionId(highlightedBranchIdx)
                                    : undefined
                            }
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

            {/* Category Branch Suggestion Dropdown (Filter Mode) */}
            {showCategoryDropdown && (
                <div
                    id={dropdownId}
                    className="formula-category-dropdown"
                    role="listbox"
                    aria-label="Category branch filters"
                    onMouseDown={(e) => e.preventDefault()}
                >
                    <div className="formula-category-dropdown-header">
                        <span>Filter by category branch</span>
                        <span className="formula-category-dropdown-hint">Includes all subcategories</span>
                    </div>
                    {categorySuggestions.map((branch, idx) => {
                        const isHighlighted = idx === highlightedBranchIdx;
                        const isSelected = selectedCategoryBranch?.id === branch.id;
                        return (
                            <button
                                key={branch.id}
                                id={getBranchOptionId(idx)}
                                type="button"
                                role="option"
                                aria-selected={isSelected}
                                className={`formula-category-option ${isHighlighted ? 'is-highlighted' : ''} ${isSelected ? 'is-selected' : ''}`}
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => handlePickCategoryBranch(branch)}
                            >
                                <span className="formula-category-option-main">
                                    <span
                                        className="formula-branch-dot"
                                        style={{ backgroundColor: branch.color || '#58a6ff' }}
                                        aria-hidden="true"
                                    />
                                    <span className="formula-category-option-path" title={branch.fullPath}>
                                        {branch.fullPath}
                                    </span>
                                </span>
                                <span className="formula-category-option-meta">
                                    {branch.type && (
                                        <span className={`formula-category-type-tag is-${branch.type}`}>
                                            {branch.type}
                                        </span>
                                    )}
                                    {typeof branch.txCount === 'number' && (
                                        <span className="formula-category-option-count tabular-nums">
                                            {branch.txCount} {branch.txCount === 1 ? 'row' : 'rows'}
                                        </span>
                                    )}
                                </span>
                            </button>
                        );
                    })}
                </div>
            )}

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
