/**
 * @purpose Reusable accessible hybrid combobox widget providing typeahead filtering, hierarchical groups, and inline creation.
 * @whyNot decompose: Cohesive reusable accessible Combobox widget (504 code lines); splitting keyboard navigation, portal positioning, and hierarchical group rendering would create shallow micro-files.
 */

import React, { useState, useRef, useEffect, useMemo, useCallback, useId } from 'react';
import { ChevronDown, X, Plus, Check } from 'lucide-react';
import './Combobox.css';

/**
 * @purpose Data structure defining an individual option item, header divider, or hierarchical child within a Combobox.
 */
export interface ComboboxOption {
    id: string;
    label: string;
    sublabel?: string;          // Secondary path, account type, or subtitle
    depth?: number;             // Hierarchical indentation level (0, 1, 2)
    color?: string;             // Optional color swatch dot hex code
    icon?: React.ReactNode;     // Optional custom icon
    isDisabled?: boolean;       // If unselectable
    isHeader?: boolean;         // Non-selectable group separator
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

function formatCustomWord(word: string): string {
    if (!word) return word;
    // If word is all-caps (e.g. "BDO", "IBKR", "HSBC") or has internal uppercase (e.g. "PayPal", "GoTrade"), preserve it
    if (word === word.toUpperCase() || /[A-Z]/.test(word.slice(1))) {
        return word;
    }
    // Only capitalize the first character if it was lowercase
    return word.charAt(0).toUpperCase() + word.slice(1);
}

function formatCustomLabel(text: string): string {
    return text
        .trim()
        .split(/\s+/)
        .map(formatCustomWord)
        .join(' ');
}

/**
 * @purpose Render accessible ARIA combobox supporting typeahead search, keyboard traversal, and dynamic option synthesis.
 *
 * Reusable Hybrid Combobox (Type + Select + Dynamic Item Creation)
 *
 * Designed to provide:
 * 1. Hybrid Type + Select: Users can either click to choose from a dropdown
 *    OR type directly to filter options in real time.
 * 2. Inline Creation: When `hasCreateAction` (e.g. for Categories), typing an
 *    unrecognized value displays a prominent "+ Create [Name]" action.
 * 3. Accessibility & Keyboard Navigation: Full support for Arrow keys, Enter,
 *    and Escape with ARIA combobox semantics.
 * 4. Rich Presentation: Supports hierarchy indentation (`↳`), color dots,
 *    icons, and section group dividers.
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
    const [inputValue, setInputValue] = useState('');
    const [isCreating, setIsCreating] = useState(false);
    const [createError, setCreateError] = useState<string | null>(null);
    const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);

    const baseId = useId();
    const listboxId = `${baseId}-listbox`;
    const getItemDomId = useCallback((selectableIndex: number) => `${baseId}-item-${selectableIndex}`, [baseId]);

    const containerRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    // Resolve currently selected option by ID or label
    const selectedOption = useMemo(() => {
        if (!value) return null;
        return options.find(o => !o.isHeader && (o.id === value || o.label.toLowerCase() === value.toLowerCase())) || null;
    }, [options, value]);

    // Keep input display synchronized with selected option when dropdown is closed
    useEffect(() => {
        if (!isOpen) {
            setInputValue(selectedOption ? selectedOption.label : value || '');
        }
    }, [selectedOption, value, isOpen]);

    // Filter available options based on current input text
    const filteredOptions = useMemo(() => {
        const query = inputValue.trim().toLowerCase();
        if (!query) return options;

        return options.filter(opt => {
            if (opt.isHeader) return true; // Keep headers; we filter orphan headers below
            const labelMatches = opt.label.toLowerCase().includes(query);
            const sublabelMatches = opt.sublabel?.toLowerCase().includes(query) ?? false;
            return labelMatches || sublabelMatches;
        });
    }, [options, inputValue]);

    // Keep headers only if at least one non-header option exists under that header's hierarchy scope
    const visibleOptions = useMemo(() => {
        const query = inputValue.trim().toLowerCase();
        if (!query) return filteredOptions;

        const results: ComboboxOption[] = [];
        for (let i = 0; i < filteredOptions.length; i++) {
            const item = filteredOptions[i];
            if (item.isHeader) {
                const thisDepth = item.depth ?? 0;
                let hasMatchingOption = false;
                for (let j = i + 1; j < filteredOptions.length; j++) {
                    const next = filteredOptions[j];
                    if (next.isHeader && (next.depth ?? 0) <= thisDepth) {
                        break;
                    }
                    // A shallower option (e.g. a depth-0 standalone account after a
                    // depth-1 group heading) means we've left this header's scope.
                    if (!next.isHeader && (next.depth ?? 0) < thisDepth) {
                        break;
                    }
                    if (!next.isHeader) {
                        hasMatchingOption = true;
                        break;
                    }
                }
                if (hasMatchingOption) {
                    results.push(item);
                }
            } else {
                results.push(item);
            }
        }
        return results;
    }, [filteredOptions, inputValue]);

    // Check if what the user typed matches an existing option exactly
    const exactMatch = useMemo(() => {
        const query = inputValue.trim().toLowerCase();
        if (!query) return null;
        return options.find(o => !o.isHeader && o.label.toLowerCase() === query);
    }, [options, inputValue]);

    // Determine if the "+ Create" button should be shown
    const showCreateAction = useMemo(() => {
        return hasCreateAction && inputValue.trim().length > 0 && !exactMatch;
    }, [hasCreateAction, inputValue, exactMatch]);

    // Selectable items list for arrow key navigation
    const selectableItems = useMemo(() => {
        const items: { type: 'option' | 'create'; option?: ComboboxOption }[] = [];
        if (showCreateAction) {
            items.push({ type: 'create' });
        }
        for (const opt of visibleOptions) {
            if (!opt.isHeader && !opt.isDisabled) {
                items.push({ type: 'option', option: opt });
            }
        }
        return items;
    }, [showCreateAction, visibleOptions]);

    const selectableIndexById = useMemo(() => {
        const map = new Map<string, number>();
        selectableItems.forEach((item, index) => {
            if (item.option) map.set(item.option.id, index);
        });
        return map;
    }, [selectableItems]);

    // Scroll highlighted item into view automatically
    const scrollHighlightedIntoView = useCallback((index: number) => {
        document.getElementById(getItemDomId(index))?.scrollIntoView({ block: 'nearest' });
    }, [getItemDomId]);

    const handleSelectOption = useCallback((opt: ComboboxOption) => {
        if (opt.isDisabled || opt.isHeader) return;
        onChange(opt.id, opt);
        setInputValue(opt.label);
        setIsOpen(false);
        setHighlightedIndex(-1);
    }, [onChange]);

    const commitCustomValue = useCallback(async (customText?: string) => {
        const textToCommit = (customText ?? inputValue).trim();
        if (!textToCommit) {
            setInputValue(selectedOption ? selectedOption.label : value || '');
            setIsOpen(false);
            setHighlightedIndex(-1);
            return;
        }

        // Auto-alias if case-insensitive exact match exists
        if (exactMatch) {
            handleSelectOption(exactMatch);
            return;
        }

        const formattedName = formatCustomLabel(textToCommit);
        if (onCreate) {
            setIsCreating(true);
            try {
                const resultId = await onCreate(formattedName);
                const finalId = typeof resultId === 'string' && resultId ? resultId : formattedName;
                onChange(finalId, { id: finalId, label: formattedName });
                setInputValue(formattedName);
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
            setIsOpen(false);
            setHighlightedIndex(-1);
        }
    }, [inputValue, exactMatch, onCreate, onChange, selectedOption, value, handleSelectOption]);

    // Handle clicks outside the combobox to safely close and revert unselected text
    useEffect(() => {
        if (!isOpen) return;

        const handleClickOutside = (event: MouseEvent) => {
            if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
                if (allowCustomValueOnBlur && inputValue.trim()) {
                    void commitCustomValue();
                } else {
                    setIsOpen(false);
                    setCreateError(null);
                    // Revert input text back to currently selected item
                    setInputValue(selectedOption ? selectedOption.label : value || '');
                }
            }
        };

        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [isOpen, selectedOption, value, allowCustomValueOnBlur, inputValue, commitCustomValue]);

    // Clear create error whenever dropdown closes
    useEffect(() => {
        if (!isOpen) {
            setCreateError(null);
        }
    }, [isOpen]);

    // Open dropdown and select all text so user can immediately type
    const handleInputFocus = () => {
        if (isDisabled) return;
        setIsOpen(true);
        setHighlightedIndex(-1);
        setTimeout(() => inputRef.current?.select(), 10);
    };

    const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const val = e.target.value;
        setInputValue(val);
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
                return;
            }
            if (selectableItems.length === 0) return;
            const next = highlightedIndex + 1 >= selectableItems.length ? 0 : highlightedIndex + 1;
            setHighlightedIndex(next);
            scrollHighlightedIntoView(next);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (!isOpen) {
                setIsOpen(true);
                return;
            }
            if (selectableItems.length === 0) return;
            const prev = highlightedIndex - 1 < 0 ? selectableItems.length - 1 : highlightedIndex - 1;
            setHighlightedIndex(prev);
            scrollHighlightedIntoView(prev);
        } else if (e.key === 'Enter') {
            if (!isOpen) {
                setIsOpen(true);
                return;
            }
            e.preventDefault();
            if (highlightedIndex >= 0 && highlightedIndex < selectableItems.length) {
                const target = selectableItems[highlightedIndex];
                if (target.type === 'create') {
                    handleCreateNew();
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
                    handleCreateNew();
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
                setCreateError(null);
                setInputValue(selectedOption ? selectedOption.label : value || '');
            }
        } else if (e.key === 'Tab') {
            if (allowCustomValueOnBlur && inputValue.trim()) {
                void commitCustomValue();
            } else {
                setIsOpen(false);
                setCreateError(null);
                setInputValue(selectedOption ? selectedOption.label : value || '');
            }
        }
    };

    const handleClear = (e: React.MouseEvent) => {
        e.stopPropagation();
        setInputValue('');
        onChange('', undefined);
        setIsOpen(true);
        inputRef.current?.focus();
    };

    const handleToggleChevron = (e: React.MouseEvent) => {
        e.stopPropagation();
        if (isDisabled) return;
        if (isOpen) {
            setIsOpen(false);
            setCreateError(null);
        } else {
            setIsOpen(true);
            inputRef.current?.focus();
        }
    };

    return (
        <div
            ref={containerRef}
            className={`combobox-container ${className}`}
            style={{ position: 'relative' }}
        >
            <div
                className={`combobox-control ${isOpen ? 'is-open' : ''} ${hasError ? 'has-error' : ''} ${isDisabled ? 'is-disabled' : ''}`}
                onClick={() => {
                    if (!isDisabled) {
                        inputRef.current?.focus();
                    }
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

                {/* Search / Text Input */}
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
                    autoComplete="off"
                />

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
                            <X size={13} />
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
                        <ChevronDown size={15} className={`combobox-chevron-icon ${isOpen ? 'rotate-180' : ''}`} />
                    </button>
                </div>
            </div>

            {/* Dropdown Options List */}
            {isOpen && (
                <div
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
                            <Plus size={14} />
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
                                    <Check size={14} className="combobox-check-icon" />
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
