/**
 * Curated GitHub Primer Color Palette for Categories
 *
 * Calibrated specifically for dark mode luminance to maintain
 * WCAG-compliant contrast and prevent jarring neon colors.
 */
export interface CategoryColorSwatch {
    label: string;
    value: string;
}

export const PRIMER_CATEGORY_SWATCHES: CategoryColorSwatch[] = [
    { label: 'Blue (Tech/SaaS)', value: '#58A6FF' },
    { label: 'Green (Groceries/Income)', value: '#3FB950' },
    { label: 'Purple (Entertainment)', value: '#BC8CFF' },
    { label: 'Amber (Dining/Food)', value: '#D29922' },
    { label: 'Coral (Rent/Bills)', value: '#FF7B72' },
    { label: 'Teal (Travel/Transit)', value: '#39C5CF' },
    { label: 'Pink (Health/Fitness)', value: '#F778BA' },
    { label: 'Orange (Shopping)', value: '#F0883E' },
    { label: 'Indigo (Education)', value: '#79C0FF' },
    { label: 'Gray (General)', value: '#8B949E' }
];

export const DEFAULT_CATEGORY_COLOR = '#58A6FF';
