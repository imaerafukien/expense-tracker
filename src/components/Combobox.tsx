import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { ChevronDown, X, Plus, Check } from 'lucide-react';
import './Combobox.css';

export interface ComboboxOption {
    id: string;
    label: string;
    sublabel?: string;          // Secondary path, account type, or subtitle
    group?: string;             // Optional group name (e.g. '🏦 Liquid Assets')
    depth?: number;             // Hierarchical indentation level (0, 1, 2)
    color?: string;             // Optional color swatch dot hex code
    icon?: React.ReactNode;     // Optional custom icon
    disabled?: boolean;         // If unselectable
    isHeader?: boolean;         // Non-selectable group separator
    data?: unknown;             // Original entity reference
}

export interface ComboboxProps {
    value: string;
    onChange: (value: string, selectedOption?: ComboboxOption) => void;
    options: ComboboxOption[];
    placeholder?: string;
    disabled?: boolean;
    hasError?: boolean;
    className?: string;
    id?: string;
    name?: string;
    autoFocus?: boolean;
    clearable?: boolean;

    // Creation functionality:
    canCreate?: boolean;
    onCreate?: (newLabel: string) => Promise<string | void> | string | void;
    createPromptPrefix?: string;
    emptyMessage?: string;
    ariaLabel?: string;
}

/**
 * Reusable Hybrid Combobox (Type + Select + Dynamic Item Creation)
 *
 * Designed to provide:
 * 1. Hybrid Type + Select: Users can either click to choose from a dropdown
 *    OR type directly to filter options in real time.
 * 2. Inline Creation: When `canCreate={true}` (e.g. for Categories), typing an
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
    disabled = false,
    hasError = false,
    className = '',
    id,
    name,
    autoFocus = false,
    clearable = false,
    canCreate = false,
    onCreate,
    createPromptPrefix = 'Create',
    emptyMessage = 'No options found.',
    ariaLabel
}) => {
    const [isOpen, setIsOpen] = useState(false);
    const [inputValue, setInputValue] = useState('');
    const [isCreating, setIsCreating] = useState(false);
    const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);

    const containerRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const listRef = useRef<HTMLDivElement>(null);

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

    // Remove group headers if no children in that group match the query
    const visibleOptions = useMemo(() => {
        const query = inputValue.trim().toLowerCase();
        if (!query) return filteredOptions;

        const results: ComboboxOption[] = [];
        for (let i = 0; i < filteredOptions.length; i++) {
            const item = filteredOptions[i];
            if (item.isHeader) {
                // Check if subsequent items before next header match
                const hasMatchingChildren = filteredOptions.slice(i + 1).some(
                    next => !next.isHeader && (next.group === item.group || !next.group)
                );
                if (hasMatchingChildren) {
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
        return canCreate && inputValue.trim().length > 0 && !exactMatch;
    }, [canCreate, inputValue, exactMatch]);

    // Selectable items list for arrow key navigation
    const selectableItems = useMemo(() => {
        const items: { type: 'option' | 'create'; option?: ComboboxOption }[] = [];
        if (showCreateAction) {
            items.push({ type: 'create' });
        }
        for (const opt of visibleOptions) {
            if (!opt.isHeader && !opt.disabled) {
                items.push({ type: 'option', option: opt });
            }
        }
        return items;
    }, [showCreateAction, visibleOptions]);

    // Scroll highlighted item into view automatically
    const scrollHighlightedIntoView = useCallback((index: number) => {
        if (!listRef.current) return;
        const items = listRef.current.querySelectorAll<HTMLElement>('.combobox-option, .combobox-create-btn');
        const target = items[index];
        if (target) {
            target.scrollIntoView({ block: 'nearest' });
        }
    }, []);

    // Handle clicks outside the combobox to safely close and revert unselected text
    useEffect(() => {
        if (!isOpen) return;

        const handleClickOutside = (event: MouseEvent) => {
            if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
                setIsOpen(false);
                // Revert input text back to currently selected item
                setInputValue(selectedOption ? selectedOption.label : value || '');
            }
        };

        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [isOpen, selectedOption, value]);

    // Open dropdown and select all text so user can immediately type
    const handleInputFocus = () => {
        if (disabled) return;
        setIsOpen(true);
        setHighlightedIndex(-1);
        setTimeout(() => inputRef.current?.select(), 10);
    };

    const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const val = e.target.value;
        setInputValue(val);
        setIsOpen(true);
        setHighlightedIndex(-1);
    };

    const handleSelectOption = (opt: ComboboxOption) => {
        if (opt.disabled || opt.isHeader) return;
        onChange(opt.id, opt);
        setInputValue(opt.label);
        setIsOpen(false);
        setHighlightedIndex(-1);
    };

    const handleCreateNew = async () => {
        const trimmed = inputValue.trim();
        if (!trimmed || isCreating) return;

        // Auto-alias if case-insensitive exact match exists
        if (exactMatch) {
            handleSelectOption(exactMatch);
            return;
        }

        // Clean title-casing (e.g. "car insurance" -> "Car Insurance")
        const formattedName = trimmed
            .split(/\s+/)
            .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
            .join(' ');

        if (onCreate) {
            setIsCreating(true);
            try {
                const resultId = await onCreate(formattedName);
                const finalId = typeof resultId === 'string' && resultId ? resultId : formattedName;
                onChange(finalId, { id: finalId, label: formattedName });
                setInputValue(formattedName);
            } catch (err) {
                console.error('Combobox failed to create entry:', err);
                onChange(formattedName, { id: formattedName, label: formattedName });
                setInputValue(formattedName);
            } finally {
                setIsCreating(false);
                setIsOpen(false);
                setHighlightedIndex(-1);
            }
        } else {
            onChange(formattedName, { id: formattedName, label: formattedName });
            setInputValue(formattedName);
            setIsOpen(false);
            setHighlightedIndex(-1);
        }
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (disabled) return;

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
            } else if (showCreateAction) {
                handleCreateNew();
            } else if (selectableItems.length === 1 && selectableItems[0].option) {
                handleSelectOption(selectableItems[0].option);
            }
        } else if (e.key === 'Escape') {
            e.preventDefault();
            setIsOpen(false);
            setInputValue(selectedOption ? selectedOption.label : value || '');
        } else if (e.key === 'Tab') {
            setIsOpen(false);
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
        if (disabled) return;
        if (isOpen) {
            setIsOpen(false);
        } else {
            setIsOpen(true);
            inputRef.current?.focus();
        }
    };

    // Track active item index for rendering is-highlighted class
    let currentSelectableIdx = showCreateAction ? 1 : 0;

    return (
        <div
            ref={containerRef}
            className={`combobox-container ${className}`}
            style={{ position: 'relative' }}
        >
            <div
                className={`combobox-control ${isOpen ? 'is-open' : ''} ${hasError ? 'has-error' : ''} ${disabled ? 'is-disabled' : ''}`}
                onClick={() => {
                    if (!disabled) {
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
                    disabled={disabled}
                    autoFocus={autoFocus}
                    className="combobox-input"
                    role="combobox"
                    aria-label={ariaLabel || placeholder}
                    aria-expanded={isOpen}
                    aria-autocomplete="list"
                    aria-haspopup="listbox"
                    autoComplete="off"
                />

                {/* Actions: Clear button and Chevron toggle */}
                <div className="combobox-actions">
                    {clearable && inputValue && !disabled && (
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
                        disabled={disabled}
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
                    ref={listRef}
                    className="combobox-dropdown"
                    role="listbox"
                    onClick={(e) => e.stopPropagation()}
                >
                    {/* Inline Create Option */}
                    {showCreateAction && (
                        <button
                            type="button"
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

                    {/* Options List */}
                    {visibleOptions.map((opt) => {
                        if (opt.isHeader) {
                            return (
                                <div key={opt.id} className="combobox-group-header">
                                    {opt.label}
                                </div>
                            );
                        }

                        const isSelected = selectedOption?.id === opt.id || opt.id === value;
                        const thisIdx = currentSelectableIdx++;
                        const isHighlighted = highlightedIndex === thisIdx;

                        return (
                            <div
                                key={opt.id}
                                className={`combobox-option ${isSelected ? 'is-selected' : ''} ${isHighlighted ? 'is-highlighted' : ''} ${opt.disabled ? 'disabled' : ''}`}
                                style={{
                                    paddingLeft: opt.depth && opt.depth > 0 ? `${10 + opt.depth * 14}px` : '10px'
                                }}
                                onClick={() => handleSelectOption(opt)}
                                role="option"
                                aria-selected={isSelected}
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
