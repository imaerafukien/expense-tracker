/**
 * @purpose Hierarchical category management section displaying parent-child category trees with inline editing and color selection.
 */

import React from 'react';
import { Edit2, Trash2, Plus, Check, X } from 'lucide-react';
import type { Category } from '../../firebase/categories';
import type { FlattenedCategoryItem } from '../../utils/categoryTree';
import { wouldCreateCycle } from '../../utils/categoryTree';
import { CategoryColorPicker } from '../CategoryColorPicker';
import { Combobox, type ComboboxOption } from '../Combobox';

/**
 * @purpose Component properties for CategoryTreeSection configuring tree nodes, editing state, and mutating handlers.
 */
export interface CategoryTreeSectionProps {
    title: string;
    type: 'expense' | 'income';
    categories: Category[];
    flattenedItems: FlattenedCategoryItem[];
    editingCategoryId: string | null;
    editCategoryName: string;
    editCategoryParentId: string;
    editCategoryColor: string;
    editCategoryError: string | null;
    quickAddCategoryParentId: string | null;
    quickAddCategoryName: string;
    quickAddCategoryColor: string;
    quickAddCategoryError: string | null;
    buildParentOptions: (candidates: FlattenedCategoryItem[], selfId: string) => ComboboxOption[];
    onStartEdit: (category: Category) => void;
    onCancelEdit: () => void;
    onSaveEdit: (categoryId: string) => void;
    onDelete: (categoryId: string) => void;
    onEditNameChange: (val: string) => void;
    onEditParentChange: (val: string) => void;
    onEditColorChange: (val: string) => void;
    onStartQuickAdd: (parentCategory: Category) => void;
    onCancelQuickAdd: () => void;
    onSaveQuickAdd: (parentCategory: Category) => void;
    onQuickAddNameChange: (val: string) => void;
    onQuickAddColorChange: (val: string) => void;
}

/**
 * @purpose Render tree section for income or expense categories with cycle-prevention logic and quick child add.
 * @primitive CategoryTreeSection React component.
 */
export const CategoryTreeSection: React.FC<CategoryTreeSectionProps> = ({
    title,
    type,
    categories,
    flattenedItems,
    editingCategoryId,
    editCategoryName,
    editCategoryParentId,
    editCategoryColor,
    editCategoryError,
    quickAddCategoryParentId,
    quickAddCategoryName,
    quickAddCategoryColor,
    quickAddCategoryError,
    buildParentOptions,
    onStartEdit,
    onCancelEdit,
    onSaveEdit,
    onDelete,
    onEditNameChange,
    onEditParentChange,
    onEditColorChange,
    onStartQuickAdd,
    onCancelQuickAdd,
    onSaveQuickAdd,
    onQuickAddNameChange,
    onQuickAddColorChange
}) => {
    return (
        <div>
            <div className="settings-section-header">
                <span className="settings-section-title">{title} ({flattenedItems.length})</span>
            </div>
            {flattenedItems.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                    {flattenedItems.map(catItem => {
                        const isEditing = editingCategoryId === catItem.id;
                        const validParents = flattenedItems.filter(p => !wouldCreateCycle(categories, catItem.id, p.id));
                        const isQuickAdding = quickAddCategoryParentId === catItem.id;

                        return (
                            <div key={catItem.id} style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                                <div
                                    style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        padding: '0.45rem 0.65rem',
                                        background: 'rgba(255,255,255,0.025)',
                                        borderRadius: '0.45rem',
                                        fontSize: '0.88rem'
                                    }}
                                >
                                    {isEditing ? (
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', width: '100%' }}>
                                            {editCategoryError && (
                                                <div className="settings-inline-error" role="alert">
                                                    {editCategoryError}
                                                </div>
                                            )}
                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                <input
                                                    type="text"
                                                    value={editCategoryName}
                                                    onChange={(e) => onEditNameChange(e.target.value)}
                                                    autoFocus
                                                    onKeyDown={(e) => {
                                                        if (e.key === 'Enter') {
                                                            e.preventDefault();
                                                            if (catItem.id) onSaveEdit(catItem.id);
                                                        } else if (e.key === 'Escape') {
                                                            onCancelEdit();
                                                        }
                                                    }}
                                                    style={{ flex: 1, padding: '0.2rem 0.4rem', fontSize: '0.85rem' }}
                                                />
                                                <button
                                                    type="button"
                                                    onClick={() => catItem.id && onSaveEdit(catItem.id)}
                                                    className="settings-icon-btn success"
                                                    title="Save"
                                                >
                                                    <Check size={16} />
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={onCancelEdit}
                                                    className="settings-icon-btn"
                                                    title="Cancel"
                                                >
                                                    <X size={16} />
                                                </button>
                                            </div>
                                            <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                                                <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Parent:</span>
                                                <div style={{ flex: 1, minWidth: 0 }}>
                                                    <Combobox
                                                        value={editCategoryParentId}
                                                        onChange={(val) => onEditParentChange(val)}
                                                        options={buildParentOptions(validParents, catItem.id)}
                                                        placeholder="None (Top Level)"
                                                        hasCreateAction={false}
                                                    />
                                                </div>
                                            </div>
                                            <CategoryColorPicker
                                                value={editCategoryColor}
                                                onChange={onEditColorChange}
                                                size="sm"
                                                label="Color:"
                                            />
                                        </div>
                                    ) : (
                                        <>
                                            <div style={{ display: 'flex', alignItems: 'center', paddingLeft: catItem.depth > 0 ? `${catItem.depth * 1.15}rem` : '0', gap: '0.45rem' }}>
                                                {catItem.depth > 0 && <span style={{ color: 'rgba(255,255,255,0.3)', fontSize: '0.75rem' }}>↳</span>}
                                                <span
                                                    style={{
                                                        width: '8px',
                                                        height: '8px',
                                                        borderRadius: '50%',
                                                        backgroundColor: catItem.category.color || (type === 'income' ? '#3FB950' : '#58A6FF'),
                                                        display: 'inline-block',
                                                        flexShrink: 0
                                                    }}
                                                    title={catItem.category.color || '#3FB950'}
                                                />
                                                <span style={{ fontWeight: catItem.depth === 0 ? 600 : 400 }}>{catItem.name}</span>
                                                {catItem.hasChildren && (
                                                    <span className="settings-chip">
                                                        group
                                                    </span>
                                                )}
                                            </div>
                                            <div style={{ display: 'flex', gap: '0.25rem', alignItems: 'center' }}>
                                                {catItem.depth === 0 && (
                                                    <button
                                                        type="button"
                                                        onClick={() => onStartQuickAdd(catItem.category)}
                                                        className="settings-icon-btn success"
                                                        title={`Quickly add sub-category under ${catItem.name}`}
                                                    >
                                                        <Plus size={13} />
                                                    </button>
                                                )}
                                                <button
                                                    type="button"
                                                    onClick={() => onStartEdit(catItem.category)}
                                                    className="settings-icon-btn"
                                                    title="Edit"
                                                >
                                                    <Edit2 size={13} />
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => catItem.id && onDelete(catItem.id)}
                                                    className="settings-icon-btn danger"
                                                    title="Delete category"
                                                >
                                                    <Trash2 size={13} />
                                                </button>
                                            </div>
                                        </>
                                    )}
                                </div>

                                {/* Quick Add Sub-Category Form */}
                                {isQuickAdding && (
                                    <div
                                        className="settings-quick-add-box is-category"
                                        style={{ marginLeft: catItem.depth > 0 ? `${catItem.depth * 1.15}rem` : '0.5rem' }}
                                    >
                                        <div style={{ position: 'absolute', left: '0.6rem', top: '0.65rem', color: 'rgba(255,255,255,0.3)', fontSize: '0.75rem' }}>↳</div>
                                        {quickAddCategoryError && (
                                            <div className="settings-inline-error" role="alert">
                                                {quickAddCategoryError}
                                            </div>
                                        )}
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                            <input
                                                type="text"
                                                placeholder="Sub-category name..."
                                                value={quickAddCategoryName}
                                                onChange={(e) => onQuickAddNameChange(e.target.value)}
                                                autoFocus
                                                onKeyDown={(e) => {
                                                    if (e.key === 'Enter') {
                                                        e.preventDefault();
                                                        onSaveQuickAdd(catItem.category);
                                                    } else if (e.key === 'Escape') {
                                                        onCancelQuickAdd();
                                                    }
                                                }}
                                                style={{ flex: 1, padding: '0.2rem 0.4rem', fontSize: '0.85rem' }}
                                            />
                                            <button
                                                type="button"
                                                onClick={() => onSaveQuickAdd(catItem.category)}
                                                className="settings-icon-btn success"
                                                title="Save Sub-category"
                                            >
                                                <Check size={16} />
                                            </button>
                                            <button
                                                type="button"
                                                onClick={onCancelQuickAdd}
                                                className="settings-icon-btn"
                                                title="Cancel"
                                            >
                                                <X size={16} />
                                            </button>
                                        </div>
                                        <CategoryColorPicker
                                            value={quickAddCategoryColor}
                                            onChange={onQuickAddColorChange}
                                            size="sm"
                                            label="Color:"
                                        />
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
            ) : (
                <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)', fontStyle: 'italic' }}>No {type} categories yet.</div>
            )}
        </div>
    );
};
