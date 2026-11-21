/**
 * @purpose Reusable accessible hybrid combobox widget binding browse-vs-search state,
 *          hierarchical group rendering, auto-scroll on open, and inline item creation to DOM/ARIA events.
 *
 * @primitive Combobox (Domain: EXP)
 * @invariant 1. Opening via focus, click, or chevron enters Browse Mode (isFiltering === false) showing all options.
 * @invariant 2. Typing sets isFiltering === true; Escape, Tab, selection, or idle blur resets isFiltering === false.
 * @whyNot decompose: Cohesive accessible Combobox DOM binding (pure filtering/traversal lives in src/utils/comboboxState.ts);
 *         splitting keyboard handlers, ARIA attributes, and listbox rendering across micro-files would scatter focus management.
 */

import React, { useState, useRef, useEffect, useMemo, useCallback, useId } from 'react';
import { ChevronDown, X, Plus, Check } from 'lucide-react';
import {
    computeComboboxViewModel,
    computeNextHighlightIndex,
    formatCustomComboboxLabel,
    type ComboboxOptionLike
} from '../utils/comboboxState';
import './Combobox.css';

/**
 * @purpose Data structure defining an individual option item, header divider, or hierarchical child within a Combobox.
 */
export interface ComboboxOption extends ComboboxOptionLike {
    icon?: React.ReactNode;     // Optional custom icon
}

/**
 * @purpose Component properties configuring Combobox values, options list, keyboard behaviors, and on-demand item creation.
 */
export interface ComboboxProps {
    value: string;
    onChange: (value: string, selectedOption?: ComboboxOption) => void;
    options: ComboboxOption[];
    placeholder?: string;
    isDisabled?: boolean;
    hasError?: boolean;
    className?: string;
    id?: string;
    name?: string;
    autoFocus?: boolean;
    isClearable?: boolean;

    // Creation functionality:
    hasCreateAction?: boolean;
    allowCustomValueOnBlur?: boolean;
    onCreate?: (newLabel: string) => Promise<string | void> | string | void;
    createPromptPrefix?: string;
    emptyMessage?: string;
    ariaLabel?: string;
}

/**
 * @purpose Render accessible ARIA combobox supporting browse-mode opening, typeahead filtering,
 *          keyboard traversal, and dynamic option synthesis.
 *
 * @primitive Combobox (Domain: EXP)
 * @sideEffects Manages dropdown open/filter state, DOM focus/selection, and optional async onCreate callbacks.
 */
export const Combobox: React.FC<ComboboxProps> = ({
    value,
    onChange,
    options,
    placeholder = 'Select an option...',
    isDisabled = false,
    hasError = false,
    className = '',
    id,
    name,
    autoFocus = false,
    isClearable = false,
    hasCreateAction = false,
    allowCustomValueOnBlur = false,
    onCreate,
    createPromptPrefix = 'Create',
    emptyMessage = 'No options found.',
    ariaLabel
}) => {
    const [isOpen, setIsOpen] = useState(false);
    const [isFiltering, setIsFiltering] = useState(false);
    const [inputValue, setInputValue] = useState('');
    const [isCreating, setIsCreating] = useState(false);
    const [createError, setCreateError] = useState<string | null>(null);
    const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);

    const baseId = useId();
    const listboxId = `${baseId}-listbox`;
    const getItemDomId = useCallback((selectableIndex: number) => `${baseId}-item-${selectableIndex}`, [baseId]);

    const containerRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const listboxRef = useRef<HTMLDivElement>(null);
    const wasOpenRef = useRef(false);

    const {
        selectedOption,
        displayValue,
        visibleOptions,
        exactMatch,
        showCreateAction,
        selectableItems,
        selectableIndexById,
        selectedSelectableIndex
    } = useMemo(
        () =>
            computeComboboxViewModel({
                options,
                value,
                inputValue,
                isFiltering,
                hasCreateAction
            }),
        [options, value, inputValue, isFiltering, hasCreateAction]
    );

    // Keep input display synchronized and reset active filtering whenever dropdown is closed
    useEffect(() => {
        if (!isOpen) {
            setInputValue(displayValue);
            setIsFiltering(false);
            setCreateError(null);
        }
    }, [displayValue, isOpen]);

    // Auto-scroll active selection into view when opening in browse mode (never fight typing)
    useEffect(() => {
        const justOpened = !wasOpenRef.current && isOpen;
        wasOpenRef.current = isOpen;
        if (!justOpened || isFiltering) {
            return;
        }
        const rafId = requestAnimationFrame(() => {
            const selectedEl = listboxRef.current?.querySelector('.combobox-option.is-selected') as HTMLElement | null;
            selectedEl?.scrollIntoView({ block: 'nearest' });
        });
        return () => cancelAnimationFrame(rafId);
    }, [isOpen, isFiltering]);

    // Scroll highlighted item into view automatically during keyboard traversal
    const scrollHighlightedIntoView = useCallback((index: number) => {
        document.getElementById(getItemDomId(index))?.scrollIntoView({ block: 'nearest' });
    }, [getItemDomId]);

    const handleSelectOption = useCallback((opt: ComboboxOption) => {
        if (opt.isDisabled || opt.isHeader) return;
        onChange(opt.id, opt);
        setInputValue(opt.id === '' ? '' : opt.label);
        setIsFiltering(false);
        setIsOpen(false);
        setHighlightedIndex(-1);
    }, [onChange]);

    const commitCustomValue = useCallback(async (customText?: string) => {
        const textToCommit = (customText ?? inputValue).trim();
        if (!textToCommit) {
            setInputValue(displayValue);
            setIsFiltering(false);
            setIsOpen(false);
            setHighlightedIndex(-1);
            return;
        }

        // Auto-alias if case-insensitive exact match exists
        if (exactMatch) {
            handleSelectOption(exactMatch);
            return;
        }

        const formattedName = formatCustomComboboxLabel(textToCommit);
        if (onCreate) {
            setIsCreating(true);
            try {
                const resultId = await onCreate(formattedName);
                const finalId = typeof resultId === 'string' && resultId ? resultId : formattedName;
                onChange(finalId, { id: finalId, label: formattedName });
                setInputValue(formattedName);
                setIsFiltering(false);
                setIsOpen(false);
                setHighlightedIndex(-1);
            } catch (err) {
                console.error('Combobox failed to create entry:', err);
                setCreateError(`Couldn't create "${formattedName}". Please try again.`);
            } finally {
                setIsCreating(false);
            }
        } else {
            onChange(formattedName, { id: formattedName, label: formattedName });
            setInputValue(formattedName);
            setIsFiltering(false);
            setIsOpen(false);
            setHighlightedIndex(-1);
        }
    }, [inputValue, displayValue, exactMatch, onCreate, onChange, handleSelectOption]);

    // Handle clicks outside the combobox to safely close and revert unselected text
    useEffect(() => {
        if (!isOpen) return;

        const handleClickOutside = (event: MouseEvent) => {
            if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
                if (isFiltering && allowCustomValueOnBlur && inputValue.trim()) {
                    void commitCustomValue();
                } else {
                    setIsOpen(false);
                    setIsFiltering(false);
                    setCreateError(null);
                    setHighlightedIndex(-1);
                    setInputValue(displayValue);
                }
            }
        };

        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [isOpen, isFiltering, displayValue, allowCustomValueOnBlur, inputValue, commitCustomValue]);

    // Open full scrollable list in browse mode; auto-select text on desktop pointers only
    const handleInputFocus = () => {
        if (isDisabled) return;
        setIsOpen(true);
        setIsFiltering(false);
        setHighlightedIndex(-1);
        const isCoarsePointer =
            typeof window !== 'undefined' &&
            typeof window.matchMedia === 'function' &&
            window.matchMedia('(pointer: coarse)').matches;
        if (!isCoarsePointer) {
            setTimeout(() => {
                if (document.activeElement === inputRef.current) {
                    inputRef.current?.select();
                }
            }, 10);
        }
    };

    const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const val = e.target.value;
        setInputValue(val);
        setIsFiltering(true);
        setIsOpen(true);
        setHighlightedIndex(-1);
        setCreateError(null);
    };

    const handleCreateNew = async () => {
        setCreateError(null);
        if (!inputValue.trim() || isCreating) return;
        await commitCustomValue();
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (isDisabled) return;

        if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (!isOpen) {
                setIsOpen(true);
                setIsFiltering(false);
                return;
            }
            if (selectableItems.length === 0) return;
            const next = computeNextHighlightIndex({
                direction: 'down',
                highlightedIndex,
                selectableCount: selectableItems.length,
                selectedSelectableIndex,
                isFiltering
            });
            setHighlightedIndex(next);
            scrollHighlightedIntoView(next);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (!isOpen) {
                setIsOpen(true);
                setIsFiltering(false);
                return;
            }
            if (selectableItems.length === 0) return;
            const prev = computeNextHighlightIndex({
                direction: 'up',
                highlightedIndex,
                selectableCount: selectableItems.length,
                selectedSelectableIndex,
                isFiltering
            });
            setHighlightedIndex(prev);
            scrollHighlightedIntoView(prev);
        } else if (e.key === 'Enter') {
            if (e.nativeEvent.isComposing) return;
            if (!isOpen) {
                setIsOpen(true);
                setIsFiltering(false);
                return;
            }
            e.preventDefault();
            if (highlightedIndex >= 0 && highlightedIndex < selectableItems.length) {
                const target = selectableItems[highlightedIndex];
                if (target.type === 'create') {
                    void handleCreateNew();
                } else if (target.option) {
                    handleSelectOption(target.option);
                }
            } else if (exactMatch && !exactMatch.isDisabled) {
                handleSelectOption(exactMatch);
            } else {
                const optionItems = selectableItems.filter(i => i.type === 'option');
                if (optionItems.length === 1) {
                    if (optionItems[0].option) {
                        handleSelectOption(optionItems[0].option);
                    }
                } else if (optionItems.length === 0 && showCreateAction) {
                    void handleCreateNew();
                } else if (optionItems.length > 1) {
                    const firstOptionIdx = selectableItems.findIndex(i => i.type === 'option');
                    if (firstOptionIdx !== -1) {
                        setHighlightedIndex(firstOptionIdx);
                        scrollHighlightedIntoView(firstOptionIdx);
                    }
                }
            }
        } else if (e.key === 'Escape') {
            if (isOpen) {
                e.preventDefault();
                setIsOpen(false);
                setIsFiltering(false);
                setCreateError(null);
                setHighlightedIndex(-1);
                setInputValue(displayValue);
            }
        } else if (e.key === 'Tab') {
            if (isFiltering && allowCustomValueOnBlur && inputValue.trim()) {
                void commitCustomValue();
            } else {
                setIsOpen(false);
                setIsFiltering(false);
                setCreateError(null);
                setHighlightedIndex(-1);
                setInputValue(displayValue);
            }
        }
    };

    const handleClear = (e: React.MouseEvent) => {
        e.stopPropagation();
        setInputValue('');
        onChange('', undefined);
        setIsFiltering(false);
        setIsOpen(true);
        setHighlightedIndex(-1);
        inputRef.current?.focus();
    };

    const handleToggleChevron = (e: React.MouseEvent) => {
        e.stopPropagation();
        if (isDisabled) return;
        if (isOpen) {
            setIsOpen(false);
            setIsFiltering(false);
            setCreateError(null);
            setHighlightedIndex(-1);
            setInputValue(displayValue);
        } else {
            setIsOpen(true);
            setIsFiltering(false);
            setHighlightedIndex(-1);
            inputRef.current?.focus();
        }
    };

    const showAncestorEyebrow = Boolean(!isFiltering && selectedOption?.ancestorPath);

    return (
        <div
            ref={containerRef}
            className={`combobox-container ${className}`}
            style={{ position: 'relative' }}
        >
            <div
                className={`combobox-control ${isOpen ? 'is-open' : ''} ${hasError ? 'has-error' : ''} ${isDisabled ? 'is-disabled' : ''} ${showAncestorEyebrow ? 'has-ancestors' : ''}`}
                onClick={() => {
                    if (isDisabled) return;
                    if (!isOpen) {
                        setIsOpen(true);
                        setIsFiltering(false);
                        setHighlightedIndex(-1);
                    }
                    inputRef.current?.focus();
                }}
            >
                {/* Prefix Area: Selected Color Dot or Custom Icon */}
                <div className="combobox-prefix-area">
                    {selectedOption?.color && (
                        <span
                            className="combobox-color-dot"
                            style={{ backgroundColor: selectedOption.color }}
                            title={`Color: ${selectedOption.color}`}
                        />
                    )}
                    {selectedOption?.icon && (
                        <span className="combobox-icon">{selectedOption.icon}</span>
                    )}
                </div>

                {/* Selected Ancestor Eyebrow + Search / Text Input */}
                <div className="combobox-value-stack">
                    {showAncestorEyebrow && selectedOption?.ancestorPath && (
                        <span
                            className="combobox-selected-ancestors"
                            title={`${selectedOption.ancestorPath} > ${selectedOption.label}`}
                        >
                            {selectedOption.ancestorPath}
                        </span>
                    )}
                    <input
                        ref={inputRef}
                        id={id}
                        name={name}
                        type="text"
                        value={inputValue}
                        onChange={handleInputChange}
                        onFocus={handleInputFocus}
                        onKeyDown={handleKeyDown}
                        placeholder={placeholder}
                        disabled={isDisabled}
                        autoFocus={autoFocus}
                        className="combobox-input"
                        role="combobox"
                        aria-label={ariaLabel || placeholder}
                        aria-expanded={isOpen}
                        aria-autocomplete="list"
                        aria-haspopup="listbox"
                        aria-controls={listboxId}
                        aria-activedescendant={isOpen && highlightedIndex >= 0 ? getItemDomId(highlightedIndex) : undefined}
                        aria-invalid={hasError || undefined}
                        autoComplete="off"
                    />
                </div>

                {/* Actions: Clear button and Chevron toggle */}
                <div className="combobox-actions">
                    {isClearable && inputValue && !isDisabled && (
                        <button
                            type="button"
                            className="combobox-clear-btn"
                            onClick={handleClear}
                            title="Clear input"
                            aria-label="Clear input"
                        >
                            <X size={13} aria-hidden="true" />
                        </button>
                    )}
                    <button
                        type="button"
                        className="combobox-chevron-btn"
                        onClick={handleToggleChevron}
                        disabled={isDisabled}
                        title={isOpen ? 'Close menu' : 'Open menu'}
                        aria-label="Toggle options menu"
                        tabIndex={-1}
                    >
                        <ChevronDown size={15} className={`combobox-chevron-icon ${isOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
                    </button>
                </div>
            </div>

            {/* Dropdown Options List */}
            {isOpen && (
                <div
                    ref={listboxRef}
                    id={listboxId}
                    className="combobox-dropdown"
                    role="listbox"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => e.stopPropagation()}
                >
                    {/* Inline Create Option */}
                    {showCreateAction && (
                        <button
                            type="button"
                            id={getItemDomId(0)}
                            role="option"
                            aria-selected={highlightedIndex === 0}
                            className={`combobox-create-btn ${highlightedIndex === 0 ? 'is-highlighted' : ''}`}
                            onClick={handleCreateNew}
                            disabled={isCreating}
                        >
                            <Plus size={14} aria-hidden="true" />
                            <span>
                                {isCreating ? 'Creating...' : `${createPromptPrefix} "${inputValue.trim()}"`}
                            </span>
                        </button>
                    )}

                    {createError && (
                        <div className="combobox-create-error" role="alert">
                            {createError}
                        </div>
                    )}

                    {/* Options List */}
                    {visibleOptions.map((opt) => {
                        if (opt.isHeader) {
                            return (
                                <div
                                    key={opt.id}
                                    role="presentation"
                                    className={`combobox-group-header ${(opt.depth ?? 0) > 0 ? 'is-subheader' : ''}`}
                                    style={{
                                        paddingLeft: (opt.depth ?? 0) > 0 ? `${10 + (opt.depth ?? 0) * 14}px` : '10px'
                                    }}
                                >
                                    {opt.label}
                                </div>
                            );
                        }

                        const isSelected = selectedOption?.id === opt.id || opt.id === value;
                        const selectableIndex = selectableIndexById.get(opt.id) ?? -1;
                        const isHighlighted = selectableIndex !== -1 && highlightedIndex === selectableIndex;

                        return (
                            <div
                                key={opt.id}
                                id={selectableIndex !== -1 ? getItemDomId(selectableIndex) : undefined}
                                className={`combobox-option ${isSelected ? 'is-selected' : ''} ${isHighlighted ? 'is-highlighted' : ''} ${opt.isDisabled ? 'disabled' : ''}`}
                                style={{
                                    paddingLeft: opt.depth && opt.depth > 0 ? `${10 + opt.depth * 14}px` : '10px'
                                }}
                                onClick={() => handleSelectOption(opt)}
                                role="option"
                                aria-selected={isSelected}
                                aria-disabled={opt.isDisabled || undefined}
                            >
                                <div className="combobox-option-content">
                                    {opt.color && (
                                        <span
                                            className="combobox-color-dot"
                                            style={{ backgroundColor: opt.color }}
                                        />
                                    )}
                                    {opt.icon && (
                                        <span className="combobox-icon">{opt.icon}</span>
                                    )}
                                    <div className="combobox-option-text">
                                        <span className="combobox-option-label">
                                            {opt.depth && opt.depth > 0 ? (
                                                <span className="combobox-depth-arrow">↳</span>
                                            ) : null}
                                            {opt.label}
                                        </span>
                                        {opt.sublabel && (
                                            <span className="combobox-option-sublabel">
                                                {opt.sublabel}
                                            </span>
                                        )}
                                    </div>
                                </div>
                                {isSelected && (
                                    <Check size={14} className="combobox-check-icon" aria-hidden="true" />
                                )}
                            </div>
                        );
                    })}

                    {/* Empty State */}
                    {visibleOptions.length === 0 && !showCreateAction && (
                        <div className="combobox-empty-msg">
                            {emptyMessage}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};
