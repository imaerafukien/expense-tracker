/**
 * @purpose Pure, React-free Combobox browse-vs-search view-model, hierarchy header pruning,
 *          keyboard traversal math, and custom entry label formatting engine.
 *
 * @primitive ComboboxViewModel (Domain: EXP)
 *
 * @invariant 1. Browse mode (!isFiltering) always renders the full option list and suppresses inline creation.
 * @invariant 2. Search mode (isFiltering) prunes orphan group headers while respecting hierarchical depth boundaries.
 * @invariant 3. Empty-string root options (id: '') stay selectable in visibleOptions while keeping input displayValue empty when value === ''.
 *
 * @sideEffects Pure computation; zero DOM, React, or storage side effects.
 *
 * @whyNot Inline useMemo hooks inside Combobox.tsx: Decoupling view-model state transitions enables
 *         direct Node --test verification of keyboard wrapping, depth pruning, and create suppression without jsdom.
 */

/**
 * @purpose Structural option contract decoupled from React so Node unit tests run without DOM/JSX.
 */
export interface ComboboxOptionLike {
    id: string;
    label: string;
    sublabel?: string;
    ancestorPath?: string;
    depth?: number;
    color?: string;
    isDisabled?: boolean;
    isHeader?: boolean;
}

/**
 * @purpose Selectable item wrapper representing either an existing option or the inline "+ Create" action.
 */
export interface ComboboxSelectableItem<T extends ComboboxOptionLike = ComboboxOptionLike> {
    type: 'option' | 'create';
    option?: T;
}

/**
 * @purpose Input state required to derive the Combobox view-model for a render pass.
 */
export interface ComboboxViewModelParams<T extends ComboboxOptionLike> {
    options: readonly T[];
    value: string;
    inputValue: string;
    isFiltering: boolean;
    hasCreateAction: boolean;
}

/**
 * @purpose Derived view-model containing visible/filtered options, exact match status, create visibility,
 *          and flat keyboard-selectable item indices.
 */
export interface ComboboxViewModel<T extends ComboboxOptionLike> {
    selectedOption: T | null;
    displayValue: string;
    filteredOptions: T[];
    visibleOptions: T[];
    exactMatch: T | null;
    showCreateAction: boolean;
    selectableItems: ComboboxSelectableItem<T>[];
    selectableIndexById: Map<string, number>;
    selectedSelectableIndex: number;
}

/**
 * @purpose Capitalizes lowercase words while preserving all-caps acronyms (BDO, IBKR) and mixed-case brands (PayPal, GoTrade).
 */
function formatCustomWord(word: string): string {
    if (!word) return word;
    if (word === word.toUpperCase() || /[A-Z]/.test(word.slice(1))) {
        return word;
    }
    return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * @purpose Normalizes user-entered custom combobox text by trimming, collapsing whitespace, and title-casing lowercase words.
 *
 * @sideEffects Pure string transformation; zero mutations.
 */
export function formatCustomComboboxLabel(text: string): string {
    const trimmed = text.trim();
    if (!trimmed) return '';
    return trimmed
        .split(/\s+/)
        .map(formatCustomWord)
        .join(' ');
}

/**
 * @purpose Computes the complete Combobox view-model including browse-vs-search option filtering,
 *          depth-aware orphan header pruning, exact-match suppression, and selectable item mapping.
 *
 * @primitive ComboboxViewModel (Domain: EXP)
 * @invariant Browse mode (!isFiltering) or empty query returns all options intact and sets showCreateAction to false.
 * @sideEffects Pure transformation; zero mutations.
 */
export function computeComboboxViewModel<T extends ComboboxOptionLike>(
    params: ComboboxViewModelParams<T>
): ComboboxViewModel<T> {
    const { options, value, inputValue, isFiltering, hasCreateAction } = params;

    const selectedOption = !value
        ? null
        : options.find(
            (o) => !o.isHeader && (o.id === value || o.label.toLowerCase() === value.toLowerCase())
        ) ?? null;

    const displayValue = selectedOption ? selectedOption.label : value || '';

    const trimmedInput = inputValue.trim();
    const query = trimmedInput.toLowerCase();
    const normQuery = query.replace(/\s*>\s*/g, ' > ');

    let filteredOptions: T[];
    let visibleOptions: T[];

    if (!isFiltering || !query) {
        filteredOptions = [...options];
        visibleOptions = filteredOptions;
    } else {
        filteredOptions = options.filter((opt) => {
            if (opt.isHeader) return true;
            const labelMatches = opt.label.toLowerCase().includes(query);
            const sublabelMatches =
                (opt.sublabel?.toLowerCase().includes(query) ?? false) ||
                (opt.sublabel?.toLowerCase().includes(normQuery) ?? false);
            const ancestorMatches =
                (opt.ancestorPath?.toLowerCase().includes(query) ?? false) ||
                (opt.ancestorPath?.toLowerCase().includes(normQuery) ?? false);
            return labelMatches || sublabelMatches || ancestorMatches;
        });

        const pruned: T[] = [];
        for (let i = 0; i < filteredOptions.length; i++) {
            const item = filteredOptions[i];
            if (!item.isHeader) {
                pruned.push(item);
                continue;
            }

            const thisDepth = item.depth ?? 0;
            let hasMatchingOption = false;
            for (let j = i + 1; j < filteredOptions.length; j++) {
                const next = filteredOptions[j];
                if (next.isHeader && (next.depth ?? 0) <= thisDepth) {
                    break;
                }
                if (!next.isHeader && (next.depth ?? 0) < thisDepth) {
                    break;
                }
                if (!next.isHeader) {
                    hasMatchingOption = true;
                    break;
                }
            }
            if (hasMatchingOption) {
                pruned.push(item);
            }
        }
        visibleOptions = pruned;
    }

    const exactMatch = query
        ? options.find((o) => !o.isHeader && o.label.toLowerCase() === query) ?? null
        : null;

    const showCreateAction = Boolean(
        isFiltering && hasCreateAction && trimmedInput.length > 0 && !exactMatch
    );

    const selectableItems: ComboboxSelectableItem<T>[] = [];
    if (showCreateAction) {
        selectableItems.push({ type: 'create' });
    }
    for (const opt of visibleOptions) {
        if (!opt.isHeader && !opt.isDisabled) {
            selectableItems.push({ type: 'option', option: opt });
        }
    }

    const selectableIndexById = new Map<string, number>();
    selectableItems.forEach((item, index) => {
        if (item.option) {
            selectableIndexById.set(item.option.id, index);
        }
    });

    const selectedSelectableIndex = selectableItems.findIndex((item) => {
        if (item.type !== 'option' || !item.option) return false;
        return selectedOption ? item.option.id === selectedOption.id : item.option.id === value;
    });

    return {
        selectedOption,
        displayValue,
        filteredOptions,
        visibleOptions,
        exactMatch,
        showCreateAction,
        selectableItems,
        selectableIndexById,
        selectedSelectableIndex
    };
}

/**
 * @purpose Computes the next highlighted selectable index for ArrowDown / ArrowUp traversal
 *          starting from the active selection in browse mode or from list edges during search.
 *
 * @invariant Returns -1 when selectableCount <= 0; otherwise wraps cleanly modulo selectableCount.
 * @sideEffects Pure calculation; zero mutations.
 */
export function computeNextHighlightIndex(params: {
    direction: 'down' | 'up';
    highlightedIndex: number;
    selectableCount: number;
    selectedSelectableIndex: number;
    isFiltering: boolean;
}): number {
    const {
        direction,
        highlightedIndex,
        selectableCount,
        selectedSelectableIndex,
        isFiltering
    } = params;

    if (selectableCount <= 0) {
        return -1;
    }

    if (highlightedIndex >= 0 && highlightedIndex < selectableCount) {
        return direction === 'down'
            ? (highlightedIndex + 1) % selectableCount
            : (highlightedIndex - 1 + selectableCount) % selectableCount;
    }

    if (!isFiltering && selectedSelectableIndex >= 0 && selectedSelectableIndex < selectableCount) {
        return direction === 'down'
            ? (selectedSelectableIndex + 1) % selectableCount
            : (selectedSelectableIndex - 1 + selectableCount) % selectableCount;
    }

    return direction === 'down' ? 0 : selectableCount - 1;
}
