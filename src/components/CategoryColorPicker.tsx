/**
 * @purpose Dark-mode calibrated color swatch picker supporting curated palette selection and custom hex picking.
 */

import React, { useRef } from 'react';
import { PRIMER_CATEGORY_SWATCHES, isValidHexColor } from '../utils/categoryColors';
import './CategoryColorPicker.css';

/**
 * @purpose Component properties for CategoryColorPicker specifying active hex value, size, and change handler.
 */
export interface CategoryColorPickerProps {
    value: string;
    onChange: (colorHex: string) => void;
    size?: 'sm' | 'md';
    hasLabel?: boolean;
    label?: string;
    className?: string;
}

/**
 * @purpose Render color swatches and native color dialog trigger for assigning category display colors.
 *
 * Provides a curated grid of 30+ dark-mode calibrated colors, plus a custom
 * color picker trigger allowing developers and users to select any hex color code.
 *
 * Design choices explained for junior developers:
 * 1. Curated swatches guarantee dark-mode visual harmony & contrast compliance.
 * 2. The custom swatch uses a native hidden `<input type="color">` triggered programmatically,
 *    giving standard browser accessibility without needing heavy 3rd-party color picker libraries.
 * 3. Selected swatch displays a bright white ring and color glow (`box-shadow`) so users
 *    always have clear visual feedback on which color is active.
 */
export const CategoryColorPicker: React.FC<CategoryColorPickerProps> = ({
    value,
    onChange,
    size = 'md',
    hasLabel = true,
    label = 'Color:',
    className = ''
}) => {
    const hiddenColorInputRef = useRef<HTMLInputElement>(null);

    const isPreset = PRIMER_CATEGORY_SWATCHES.some(s => s.value.toLowerCase() === (value || '').toLowerCase());
    const isCustomActive = !isPreset && isValidHexColor(value);

    const handleCustomClick = () => {
        hiddenColorInputRef.current?.click();
    };

    const handleNativeColorChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        onChange(e.target.value.toUpperCase());
    };

    return (
        <div className={`category-color-picker ${className}`}>
            {hasLabel && (
                <span className="category-color-picker-label">{label}</span>
            )}

            <div className="category-color-swatches-grid">
                {PRIMER_CATEGORY_SWATCHES.map(swatch => {
                    const isSelected = swatch.value.toLowerCase() === (value || '').toLowerCase();
                    return (
                        <button
                            key={swatch.value}
                            type="button"
                            className={`category-color-swatch-btn size-${size} ${isSelected ? 'is-selected' : ''}`}
                            onClick={() => onChange(swatch.value)}
                            style={{
                                backgroundColor: swatch.value,
                                boxShadow: isSelected ? `0 0 6px ${swatch.value}` : 'none'
                            }}
                            title={`${swatch.label} (${swatch.value})`}
                            aria-label={`Select color ${swatch.label}`}
                            aria-pressed={isSelected}
                        />
                    );
                })}

                {/* Custom Color Pipette Swatch */}
                <button
                    type="button"
                    className={`category-color-swatch-btn category-color-swatch-custom size-${size} ${
                        isCustomActive ? 'is-selected' : 'not-custom-active'
                    }`}
                    onClick={handleCustomClick}
                    style={{
                        backgroundColor: isCustomActive ? value : undefined,
                        boxShadow: isCustomActive ? `0 0 6px ${value}` : 'none'
                    }}
                    title={isCustomActive ? `Custom color: ${value}` : 'Choose custom color...'}
                    aria-label="Choose custom color"
                />

                {/* Native hidden color input */}
                <input
                    ref={hiddenColorInputRef}
                    type="color"
                    value={isValidHexColor(value) ? value : '#58A6FF'}
                    onChange={handleNativeColorChange}
                    className="category-color-hidden-input"
                    aria-hidden="true"
                    tabIndex={-1}
                />
            </div>
        </div>
    );
};
