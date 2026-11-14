/**
 * @purpose Inline interactive category selector popover with live search filtering and on-the-fly category creation.
 */

import React, { useState, useRef, useEffect, useMemo } from 'react';
import { Edit2, Plus, Search, Check, X } from 'lucide-react';
import type { Category } from '../firebase/categories';
import { buildCategoryTree, flattenCategoryTree } from '../utils/categoryTree';
import './CategoryPicker.css';

/**
 * @purpose Component properties for CategoryPicker configuring active selection, tree options, and create callbacks.
 */
export interface CategoryPickerProps {
    currentCategory: string;
    categories: Category[];
    onSelectCategory: (categoryName: string, categoryId?: string) => void;
    onCreateCategory?: (newCategoryName: string, parentCategoryId?: string) => Promise<string | void>;
    title?: string;
    align?: 'left' | 'right';
}

/**
 * @purpose Render accessible pill badge and search dropdown for quick hierarchical category assignment.
 *
 * Provides:
 * 1. An interactive pill badge displaying the category name with a subtle pencil icon (✏️).
 * 2. An anchored popover with instant real-time search filtering.
 * 3. An inline "➕ Create [Category]" action when typing a new category name.
 * 4. Case-insensitive auto-aliasing so typing an existing category selects it instead of duplicating.
 */
export const CategoryPicker: React.FC<CategoryPickerProps> = ({
    currentCategory,
    categories,
    onSelectCategory,
    onCreateCategory,
    title = 'Change category',
    align = 'left'
}) => {
    const [isOpen, setIsOpen] = useState(false);
    const [searchTerm, setSearchTerm] = useState('');
    const [isCreating, setIsCreating] = useState(false);
    const [createError, setCreateError] = useState<string | null>(null);
    const popoverRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    // Auto-focus search input whenever popover opens
    useEffect(() => {
        if (isOpen) {
            setSearchTerm('');
            setIsCreating(false);
            setCreateError(null);
            setTimeout(() => inputRef.current?.focus(), 50);
        } else {
            setCreateError(null);
        }
    }, [isOpen]);

    // Handle click outside to dismiss popover
    useEffect(() => {
        if (!isOpen) return;

        const handleClickOutside = (event: MouseEvent) => {
            if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
                setIsOpen(false);
            }
        };

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setIsOpen(false);
            }
        };

        document.addEventListener('mousedown', handleClickOutside);
        document.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
            document.removeEventListener('keydown', handleKeyDown);
        };
    }, [isOpen]);

    // Build tree and flattened pre-order items for hierarchical display
    const flattenedExpenseItems = useMemo(() => {
        const tree = buildCategoryTree(categories, { filterType: 'expense' });
        return flattenCategoryTree(tree);
    }, [categories]);

    // Filter available categories matching the search term
    const filteredTreeItems = useMemo(() => {
        if (!searchTerm.trim()) {
            return flattenedExpenseItems;
        }
        const term = searchTerm.toLowerCase().trim();
        return flattenedExpenseItems.filter(item =>
            item.name.toLowerCase().includes(term) || item.fullPath.toLowerCase().includes(term)
        );
    }, [flattenedExpenseItems, searchTerm]);

    // Check if the typed term already matches an existing category exactly
    const exactMatch = useMemo(() => {
        const term = searchTerm.toLowerCase().trim();
        if (!term) return null;
        return categories.find(c => c.name.toLowerCase() === term);
    }, [categories, searchTerm]);

    const activeCategoryObj = useMemo(() => {
        return categories.find(c => c.name.toLowerCase() === (currentCategory || '').toLowerCase());
    }, [categories, currentCategory]);

    const handleSelectExisting = (cat: Category, e: React.MouseEvent) => {
        e.stopPropagation();
        onSelectCategory(cat.name, cat.id);
        setIsOpen(false);
    };

    const handleCreateNew = async (e: React.MouseEvent | React.FormEvent) => {
        e.stopPropagation();
        e.preventDefault();
        setCreateError(null);
        const trimmed = searchTerm.trim();
        if (!trimmed || isCreating) return;

        // If it already matches an existing category (case-insensitive), reuse it to avoid duplicate sprawl
        if (exactMatch) {
            onSelectCategory(exactMatch.name, exactMatch.id);
            setIsOpen(false);
            return;
        }

        // Format into clean title casing (e.g. "household cleaning" -> "Household Cleaning")
        const formattedName = trimmed
            .split(/\s+/)
            .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
            .join(' ');

        if (onCreateCategory) {
            setIsCreating(true);
            try {
                const newId = await onCreateCategory(formattedName);
                onSelectCategory(formattedName, typeof newId === 'string' ? newId : undefined);
                setIsOpen(false);
            } catch (err) {
                console.error('Failed to create new category:', err);
                setCreateError(`Couldn't create "${formattedName}". Please try again.`);
            } finally {
                setIsCreating(false);
            }
        } else {
            onSelectCategory(formattedName);
            setIsOpen(false);
        }
    };

    return (
        <div
            className="category-picker-wrapper"
            style={{ position: 'relative', display: 'inline-block' }}
            onClick={(e) => e.stopPropagation()}
        >
            {/* Interactive Pill Badge */}
            <button
                type="button"
                className="category-pill-btn"
                onClick={(e) => {
                    e.stopPropagation();
                    setIsOpen(prev => !prev);
                }}
                title={title}
                aria-haspopup="dialog"
                aria-expanded={isOpen}
            >
                {activeCategoryObj?.color && (
                    <span
                        className="category-color-dot"
                        style={{ backgroundColor: activeCategoryObj.color }}
                    />
                )}
                <span className="category-pill-text">{currentCategory || 'Uncategorized'}</span>
                <Edit2 size={11} className="category-pill-icon" />
            </button>

            {/* Anchored Popover */}
            {isOpen && (
                <div
                    ref={popoverRef}
                    className="category-picker-popover"
                    style={{
                        position: 'absolute',
                        top: 'calc(100% + 4px)',
                        [align === 'right' ? 'right' : 'left']: 0,
                        zIndex: 1000
                    }}
                    onClick={(e) => e.stopPropagation()}
                >
                    {/* Search & Input Header */}
                    <div className="category-picker-search-bar">
                        <Search size={13} className="category-picker-search-icon" />
                        <input
                            ref={inputRef}
                            type="text"
                            value={searchTerm}
                            onChange={(e) => {
                                setSearchTerm(e.target.value);
                                setCreateError(null);
                            }}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                    handleCreateNew(e);
                                }
                            }}
                            placeholder="Search or add category..."
                            className="category-picker-search-input"
                        />
                        {searchTerm && (
                            <button
                                type="button"
                                onClick={() => setSearchTerm('')}
                                className="category-picker-clear-btn"
                                title="Clear search"
                            >
                                <X size={12} />
                            </button>
                        )}
                    </div>

                    {/* Scrollable Category Options */}
                    <div className="category-picker-list">
                        {/* Option to create a new category if search term does not exactly match */}
                        {searchTerm.trim().length > 0 && !exactMatch && (
                            <button
                                type="button"
                                className="category-picker-create-btn"
                                onClick={handleCreateNew}
                                disabled={isCreating}
                            >
                                <Plus size={13} color="var(--accent-primary)" />
                                <span>
                                    {isCreating ? 'Creating...' : `Create "${searchTerm.trim()}"`}
                                </span>
                            </button>
                        )}

                        {createError && (
                            <div className="category-picker-create-error" role="alert">
                                {createError}
                            </div>
                        )}

                        {filteredTreeItems.map(item => {
                            const isCurrent = item.name.toLowerCase() === (currentCategory || '').toLowerCase();
                            const hasSearch = searchTerm.trim().length > 0;
                            return (
                                <button
                                    key={item.id || item.name}
                                    type="button"
                                    className={`category-picker-item ${isCurrent ? 'selected' : ''}`}
                                    onClick={(e) => handleSelectExisting(item.category, e)}
                                    style={{
                                        paddingLeft: !hasSearch && item.depth > 0 ? `${0.75 + item.depth * 0.85}rem` : '0.75rem',
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        width: '100%',
                                        textAlign: 'left'
                                    }}
                                >
                                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', overflow: 'hidden', flex: 1, minWidth: 0 }}>
                                        <span className="category-item-name" style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                            {!hasSearch && item.depth > 0 && (
                                                <span style={{ opacity: 0.45, fontSize: '0.75rem' }}>↳</span>
                                            )}
                                            {item.category.color && (
                                                <span
                                                    className="category-color-dot"
                                                    style={{ backgroundColor: item.category.color }}
                                                />
                                            )}
                                            {item.name}
                                        </span>
                                        {hasSearch && item.depth > 0 && (
                                            <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '1px', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap', maxWidth: '100%' }}>
                                                {item.fullPath}
                                            </span>
                                        )}
                                    </div>
                                    {isCurrent && <Check size={13} color="#10b981" style={{ flexShrink: 0, marginLeft: '0.5rem' }} />}
                                </button>
                            );
                        })}

                        {filteredTreeItems.length === 0 && !searchTerm.trim() && (
                            <div className="category-picker-empty">
                                No categories found.
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
};
