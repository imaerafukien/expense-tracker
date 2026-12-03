/**
 * @purpose Reusable Fragment + createPortal numeric input supporting inline PEMDAS arithmetic,
 *          live preview evaluation, 2-Enter submit/save discipline, blur-race-free operator bar,
 *          and viewport-clamped popover placement across all monetary and 8dp unit fields (AGE-52).
 *
 * @primitive MathNumericInput (Domain: EXP)
 * @invariant 1. Returns a React Fragment (`<input />` + `createPortal(popover, document.body)`) so
 *               caller flex/grid direct-child selectors never break or shift layout.
 * @invariant 2. Uses `inputMode="decimal"` (never `type="number"`) so mobile keypads remain compact
 *               while the floating 7-key operator bar supplies `+ − × ÷ ( ) =`.
 * @invariant 3. 1st `Enter` evaluates an unevaluated expression (`preventDefault()` without bubbling
 *               to parent save/submit handlers); 2nd `Enter` on a plain number forwards `onKeyDown`.
 * @sideEffects Subscribes to window scroll/resize and visualViewport events only while focused.
 * @whyNot Wrapping `<input>` in a `<div>` breaks `.batch-cell > *` / `.split-item-row > *` grid tracks
 *         and inline `position: absolute` popovers clip inside `overflow-y: auto` debt/escrow modals.
 */

import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
    evaluateMathExpression,
    formatMathPreview,
    hasMathExpression
} from '../utils/mathExpression';
import './MathNumericInput.css';

/**
 * @purpose Props configuring MathNumericInput decimal precision, sign policy, preview prefix, and callbacks.
 */
export interface MathNumericInputProps extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    'type' | 'inputMode' | 'value' | 'onChange' | 'step' | 'min' | 'max'
> {
    value: string;
    onChange: (value: string) => void;
    decimals?: 2 | 8;
    allowNegative?: boolean;
    currencyPrefix?: string;
    onEvaluate?: (evaluatedNumber: number, formatted: string) => void;
    ref?: React.Ref<HTMLInputElement>;
}

const INLINE_MATH_ENABLED = import.meta.env.VITE_ENABLE_INLINE_MATH !== 'false';

const OPERATOR_KEYS: ReadonlyArray<{ label: string; insert: string; ariaLabel: string }> = [
    { label: '+', insert: '+', ariaLabel: 'Add' },
    { label: '−', insert: '-', ariaLabel: 'Subtract' },
    { label: '×', insert: '×', ariaLabel: 'Multiply' },
    { label: '÷', insert: '÷', ariaLabel: 'Divide' },
    { label: '(', insert: '(', ariaLabel: 'Open parenthesis' },
    { label: ')', insert: ')', ariaLabel: 'Close parenthesis' }
];

interface PopoverCoords {
    top: number;
    left: number;
    visible: boolean;
}

/**
 * @purpose Renders a decimal text input enhanced with inline math evaluation and a portal operator toolbar.
 */
export function MathNumericInput({
    value,
    onChange,
    decimals = 2,
    allowNegative = false,
    currencyPrefix,
    onEvaluate,
    onKeyDown,
    onFocus,
    onBlur,
    onSelect,
    onClick,
    onKeyUp,
    className,
    title,
    disabled,
    readOnly,
    ref,
    ...restProps
}: MathNumericInputProps) {
    const inputRef = useRef<HTMLInputElement | null>(null);
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const lastSelectionRef = useRef<{ start: number; end: number }>({
        start: value.length,
        end: value.length
    });

    const [isFocused, setIsFocused] = useState(false);
    const [commitError, setCommitError] = useState<{ value: string; message: string } | null>(null);
    const [coords, setCoords] = useState<PopoverCoords>({ top: 0, left: 0, visible: false });
    const previewId = useId();

    const setMergedInputRef = (node: HTMLInputElement | null) => {
        inputRef.current = node;
        if (typeof ref === 'function') {
            ref(node);
        } else if (ref && typeof ref === 'object') {
            (ref as React.MutableRefObject<HTMLInputElement | null>).current = node;
        }
    };

    const captureSelection = () => {
        const el = inputRef.current;
        if (!el) return;
        const start = el.selectionStart ?? value.length;
        const end = el.selectionEnd ?? start;
        lastSelectionRef.current = { start, end };
    };

    const resolvedPrefix = currencyPrefix ?? (decimals === 8 ? '' : '₱');
    const isExpression = INLINE_MATH_ENABLED && hasMathExpression(value);
    const liveEval = isExpression
        ? evaluateMathExpression(value, { decimals, allowNegative })
        : null;

    const previewText = liveEval && liveEval.ok
        ? formatMathPreview(liveEval.value, { decimals, currencyPrefix: resolvedPrefix })
        : '';

    const liveHardError = liveEval && !liveEval.ok && liveEval.errorCode !== 'SYNTAX' && liveEval.errorCode !== 'EMPTY'
        ? liveEval.error
        : null;

    const activeCommitError = commitError && commitError.value === value ? commitError.message : null;
    const visibleError = activeCommitError || liveHardError;

    const commitExpression = (): boolean => {
        if (!hasMathExpression(value)) {
            setCommitError(null);
            return true;
        }
        const res = evaluateMathExpression(value, { decimals, allowNegative });
        if (res.ok) {
            setCommitError(null);
            onChange(res.formatted);
            onEvaluate?.(res.value, res.formatted);
            lastSelectionRef.current = {
                start: res.formatted.length,
                end: res.formatted.length
            };
            return true;
        }
        setCommitError({ value, message: res.error });
        return false;
    };

    const handleInsertOperator = (opChar: string) => {
        const el = inputRef.current;
        const rawStart = el?.selectionStart ?? lastSelectionRef.current.start;
        const rawEnd = el?.selectionEnd ?? lastSelectionRef.current.end;
        const start = Math.max(0, Math.min(rawStart, value.length));
        const end = Math.max(start, Math.min(rawEnd, value.length));

        const nextValue = value.slice(0, start) + opChar + value.slice(end);
        const nextCaret = start + opChar.length;

        setCommitError(null);
        lastSelectionRef.current = { start: nextCaret, end: nextCaret };
        onChange(nextValue);

        requestAnimationFrame(() => {
            const target = inputRef.current;
            if (!target) return;
            target.focus();
            try {
                target.setSelectionRange(nextCaret, nextCaret);
            } catch {
                // Ignore selection errors on detached inputs
            }
        });
    };

    const handleEvaluateButton = () => {
        commitExpression();
        requestAnimationFrame(() => {
            const target = inputRef.current;
            if (!target) return;
            target.focus();
            const len = target.value.length;
            try {
                target.setSelectionRange(len, len);
            } catch {
                // Ignore selection errors on detached inputs
            }
        });
    };

    useLayoutEffect(() => {
        if (!INLINE_MATH_ENABLED || !isFocused || disabled || readOnly) {
            return;
        }

        const updatePosition = () => {
            const inputEl = inputRef.current;
            const popoverEl = popoverRef.current;
            if (!inputEl || !popoverEl) return;

            const rect = inputEl.getBoundingClientRect();
            const popRect = popoverEl.getBoundingClientRect();
            const vv = window.visualViewport;
            const visibleTop = vv ? vv.offsetTop : 0;
            const visibleHeight = vv ? vv.height : window.innerHeight;
            const visibleBottom = visibleTop + visibleHeight;
            const visibleLeft = vv ? vv.offsetLeft : 0;
            const visibleWidth = vv ? vv.width : window.innerWidth;
            const vwRight = visibleLeft + visibleWidth;

            const isOffScreen = rect.bottom < visibleTop || rect.top > visibleBottom;
            if (isOffScreen) {
                setCoords((prev) => (prev.visible ? { ...prev, visible: false } : prev));
                return;
            }

            const popoverW = popRect.width || 276;
            const popoverH = popRect.height || 44;

            const aboveTop = rect.top - popoverH - 6;
            const top = aboveTop >= visibleTop + 8
                ? aboveTop
                : Math.max(visibleTop + 8, Math.min(rect.bottom + 6, visibleBottom - popoverH - 8));

            const left = Math.max(
                visibleLeft + 8,
                Math.min(rect.left, vwRight - popoverW - 8)
            );

            setCoords((prev) => (prev.top === top && prev.left === left && prev.visible ? prev : { top, left, visible: true }));
        };

        updatePosition();

        window.addEventListener('scroll', updatePosition, true);
        window.addEventListener('resize', updatePosition);
        window.visualViewport?.addEventListener('resize', updatePosition);
        window.visualViewport?.addEventListener('scroll', updatePosition);

        return () => {
            window.removeEventListener('scroll', updatePosition, true);
            window.removeEventListener('resize', updatePosition);
            window.visualViewport?.removeEventListener('resize', updatePosition);
            window.visualViewport?.removeEventListener('scroll', updatePosition);
        };
    }, [isFocused, disabled, readOnly, value, previewText, visibleError]);

    if (!INLINE_MATH_ENABLED) {
        return (
            <input
                {...restProps}
                ref={setMergedInputRef}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                spellCheck={false}
                className={className}
                title={title}
                disabled={disabled}
                readOnly={readOnly}
                value={value}
                onChange={(e) => onChange(e.target.value)}
                onKeyDown={onKeyDown}
                onFocus={onFocus}
                onBlur={onBlur}
                onSelect={onSelect}
                onClick={onClick}
                onKeyUp={onKeyUp}
            />
        );
    }

    const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        setCommitError(null);
        lastSelectionRef.current = {
            start: e.target.selectionStart ?? e.target.value.length,
            end: e.target.selectionEnd ?? e.target.value.length
        };
        onChange(e.target.value);
    };

    const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') {
            if (hasMathExpression(value)) {
                e.preventDefault();
                commitExpression();
                return;
            }
            onKeyDown?.(e);
            return;
        }

        if (e.key === '=') {
            if (value.trim() === '') {
                return;
            }
            e.preventDefault();
            if (hasMathExpression(value)) {
                commitExpression();
            }
            return;
        }

        onKeyDown?.(e);
    };

    const handleInputFocus = (e: React.FocusEvent<HTMLInputElement>) => {
        setIsFocused(true);
        captureSelection();
        onFocus?.(e);
    };

    const handleInputBlur = (e: React.FocusEvent<HTMLInputElement>) => {
        const nextTarget = e.relatedTarget as Node | null;
        if (nextTarget && popoverRef.current?.contains(nextTarget)) {
            requestAnimationFrame(() => inputRef.current?.focus());
            return;
        }
        if (hasMathExpression(value)) {
            commitExpression();
        }
        setIsFocused(false);
        onBlur?.(e);
    };

    const preventBlur = (e: React.SyntheticEvent) => {
        e.preventDefault();
    };

    const mergedClassName = [className, activeCommitError ? 'math-input-error' : '']
        .filter(Boolean)
        .join(' ') || undefined;

    const showPopover = isFocused && !disabled && !readOnly && typeof document !== 'undefined';

    return (
        <>
            <input
                {...restProps}
                ref={setMergedInputRef}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                spellCheck={false}
                className={mergedClassName}
                title={activeCommitError || title}
                disabled={disabled}
                readOnly={readOnly}
                aria-invalid={activeCommitError ? true : restProps['aria-invalid']}
                aria-describedby={
                    isFocused && (previewText || visibleError)
                        ? previewId
                        : restProps['aria-describedby']
                }
                value={value}
                onChange={handleInputChange}
                onKeyDown={handleInputKeyDown}
                onFocus={handleInputFocus}
                onBlur={handleInputBlur}
                onSelect={(e) => {
                    captureSelection();
                    onSelect?.(e);
                }}
                onClick={(e) => {
                    captureSelection();
                    onClick?.(e);
                }}
                onKeyUp={(e) => {
                    captureSelection();
                    onKeyUp?.(e);
                }}
            />
            {showPopover &&
                createPortal(
                    <div
                        ref={popoverRef}
                        role="toolbar"
                        aria-label="Math operators"
                        className={`math-numeric-popover${coords.visible ? '' : ' is-hidden'}`}
                        style={{ top: `${coords.top}px`, left: `${coords.left}px` }}
                        onMouseDown={preventBlur}
                        onPointerDown={preventBlur}
                    >
                        {(visibleError || previewText) && (
                            <div
                                id={previewId}
                                className={`math-preview-row${visibleError ? ' is-error' : ''}`}
                                aria-live="polite"
                            >
                                {visibleError || previewText}
                            </div>
                        )}
                        <div className="math-op-bar">
                            {OPERATOR_KEYS.map((op) => (
                                <button
                                    key={op.label}
                                    type="button"
                                    tabIndex={-1}
                                    className="math-op-btn"
                                    aria-label={op.ariaLabel}
                                    onMouseDown={preventBlur}
                                    onPointerDown={preventBlur}
                                    onClick={() => handleInsertOperator(op.insert)}
                                >
                                    {op.label}
                                </button>
                            ))}
                            <button
                                type="button"
                                tabIndex={-1}
                                className="math-op-btn is-eval"
                                aria-label="Evaluate expression"
                                onMouseDown={preventBlur}
                                onPointerDown={preventBlur}
                                onClick={handleEvaluateButton}
                            >
                                =
                            </button>
                        </div>
                    </div>,
                    document.body
                )}
        </>
    );
}
