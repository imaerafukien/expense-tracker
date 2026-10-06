/**
 * Curated Dark Mode Color Palette for Categories
 *
 * Calibrated specifically for dark mode luminance (WCAG AA compliant contrast)
 * to prevent jarring neon colors while ensuring distinct, easily recognizable
 * category color dots and badges across the application.
 */
export interface CategoryColorSwatch {
    label: string;
    value: string;
}

export const PRIMER_CATEGORY_SWATCHES: CategoryColorSwatch[] = [
    // Blues & Cyans
    { label: 'Blue (Tech / Software)', value: '#58A6FF' },
    { label: 'Sky Blue (Cloud / Subscriptions)', value: '#38BDF8' },
    { label: 'Cyan (Utilities / Water)', value: '#22D3EE' },
    { label: 'Teal (Travel / Transit)', value: '#39C5CF' },
    { label: 'Ocean Blue (Services)', value: '#0EA5E9' },
    { label: 'Deep Blue (Banking / Bills)', value: '#3B82F6' },

    // Greens & Limes
    { label: 'Green (Groceries / Income)', value: '#3FB950' },
    { label: 'Emerald (Savings / Wealth)', value: '#10B981' },
    { label: 'Mint (Health / Personal Care)', value: '#34D399' },
    { label: 'Lime (Food / Fresh)', value: '#A3E635' },
    { label: 'Olive (Home / Garden)', value: '#84CC16' },

    // Ambers & Yellows
    { label: 'Yellow (Electricity / Solar)', value: '#FACC15' },
    { label: 'Gold (Luxury / Rewards)', value: '#EAB308' },
    { label: 'Amber (Dining / Cafe)', value: '#D29922' },
    { label: 'Warm Honey (Snacks / Treats)', value: '#F59E0B' },

    // Oranges & Corals
    { label: 'Orange (Shopping / Retail)', value: '#F0883E' },
    { label: 'Tangerine (Delivery / Courier)', value: '#FB923C' },
    { label: 'Terracotta (Hardware / Maintenance)', value: '#EA580C' },
    { label: 'Coral (Rent / Housing)', value: '#FF7B72' },

    // Reds & Pinks
    { label: 'Ruby (Emergency / Urgent)', value: '#F43F5E' },
    { label: 'Crimson (Debt / Taxes)', value: '#EF4444' },
    { label: 'Rose (Family / Kids)', value: '#FB7185' },
    { label: 'Pink (Fitness / Sports)', value: '#F778BA' },
    { label: 'Hot Pink (Beauty / Apparel)', value: '#E879F9' },
    { label: 'Magenta (Gifts / Social)', value: '#D946EF' },

    // Purples & Violets
    { label: 'Purple (Entertainment / Streaming)', value: '#BC8CFF' },
    { label: 'Violet (Gaming / Hobbies)', value: '#A855F7' },
    { label: 'Lavender (Books / Culture)', value: '#C084FC' },
    { label: 'Indigo (Education / Courses)', value: '#818CF8' },

    // Neutrals & Grays
    { label: 'Slate (Office / Work)', value: '#94A3B8' },
    { label: 'Steel (Tools / Supplies)', value: '#64748B' },
    { label: 'Gray (General / Miscellaneous)', value: '#8B949E' }
];

export const DEFAULT_CATEGORY_COLOR = '#58A6FF';

/**
 * Validates whether a given string is a valid 6-character or 3-character hex color code.
 */
export function isValidHexColor(color: string): boolean {
    return /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/.test(color);
}

/**
 * Returns the provided category color if valid, otherwise falls back to DEFAULT_CATEGORY_COLOR.
 */
export function getCategoryColorOrDefault(color?: string | null): string {
    if (color && isValidHexColor(color)) {
        return color;
    }
    return DEFAULT_CATEGORY_COLOR;
}
