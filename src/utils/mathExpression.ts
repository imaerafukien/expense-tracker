/**
 * @purpose Pure, zero-dependency recursive-descent mathematical expression evaluator and preview
 *          formatter for inline arithmetic across numeric input fields (AGE-52 / GitHub #60).
 *
 * @primitive MathExpression (Domain: EXP)
 * @invariant Strictly prohibits `eval`, `new Function`, scientific notation (`1e5`), hex literals,
 *            and identifiers; enforces bounded length (120), paren depth (32), result ceiling (1e12),
 *            and deterministic 2dp/8dp rounding without scientific-notation stringification.
 * @sideEffects Pure computation; zero DOM, network, or mutable global state.
 * @whyNot Using `eval()` or `new Function()` violates CSP and risks arbitrary code execution;
 *         a dedicated recursive-descent parser guarantees exact PEMDAS and strict character allowlisting.
 */

export type MathExpressionErrorCode = 'EMPTY' | 'SYNTAX' | 'DIV_ZERO' | 'OVERFLOW' | 'NEGATIVE_NOT_ALLOWED';

/**
 * @purpose Options configuring decimal precision, negative-result allowance, and max expression length.
 */
export interface MathEvalOptions {
    decimals?: 2 | 8;
    allowNegative?: boolean;
    maxLength?: number;
}

/**
 * @purpose Discriminated union outcome returned by `evaluateMathExpression`.
 */
export type MathEvalResult =
    | { ok: true; value: number; formatted: string }
    | { ok: false; errorCode: MathExpressionErrorCode; error: string };

/**
 * @purpose Maximum allowed character length for an inline math expression input.
 */
export const MAX_MATH_EXPRESSION_LENGTH = 120;

/**
 * @purpose Maximum allowed absolute numeric magnitude during intermediate and final evaluation.
 */
export const MAX_MATH_RESULT = 1e12;

/**
 * @purpose Maximum allowed nested parenthesis depth inside a math expression.
 */
export const MAX_PAREN_DEPTH = 32;

type Token =
    | { kind: 'num'; value: number }
    | { kind: 'op'; value: '+' | '-' | '*' | '/' }
    | { kind: 'lparen' }
    | { kind: 'rparen' };

type ParseFailure = { ok: false; errorCode: MathExpressionErrorCode; error: string };
type ParseOutcome<T> = { ok: true; value: T } | ParseFailure;

const PH_CURRENCY_FORMATTER = new Intl.NumberFormat('en-PH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
});

/**
 * @purpose Rounds a finite number to 2 or 8 decimals and normalizes negative zero to positive zero.
 * @invariant Never emits scientific notation in `formatted`; strips insignificant trailing decimal zeros.
 */
function roundAndFormatValue(raw: number, decimals: 2 | 8): { value: number; formatted: string } {
    if (decimals === 8) {
        const rounded = Number(raw.toFixed(8));
        const clean = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
        const formatted = clean === 0
            ? '0'
            : clean.toFixed(8).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
        return { value: clean, formatted };
    }

    const rounded = Math.round(raw * 100) / 100;
    const clean = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
    const formatted = clean === 0
        ? '0'
        : clean.toFixed(2).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
    return { value: clean, formatted };
}

/**
 * @purpose Normalizes currency symbols, grouping commas, optional leading `=`, and Unicode math operators.
 */
function preprocessExpression(raw: string): ParseOutcome<string> {
    let work = raw.trim();
    if (work.startsWith('=')) {
        work = work.slice(1);
    }
    if (work.includes('=')) {
        return { ok: false, errorCode: 'SYNTAX', error: 'Unexpected "=" in expression.' };
    }
    work = work
        .replace(/[,₱]/g, '')
        .replace(/×/g, '*')
        .replace(/÷/g, '/')
        .replace(/[−–]/g, '-');
    return { ok: true, value: work };
}

/**
 * @purpose Tokenizes a preprocessed arithmetic string using a strict character allowlist.
 * @invariant Rejects letters (`e`, `E`, `x`), extra decimal points, and non-arithmetic symbols.
 */
function tokenizeExpression(expr: string): ParseOutcome<Token[]> {
    const tokens: Token[] = [];
    let i = 0;

    while (i < expr.length) {
        const ch = expr[i];
        if (/\s/.test(ch)) {
            i++;
            continue;
        }

        if ((ch >= '0' && ch <= '9') || ch === '.') {
            const start = i;
            let dotCount = 0;
            let digitCount = 0;
            while (i < expr.length) {
                const c = expr[i];
                if (c >= '0' && c <= '9') {
                    digitCount++;
                    i++;
                } else if (c === '.') {
                    dotCount++;
                    i++;
                } else {
                    break;
                }
            }
            if (dotCount > 1 || digitCount === 0) {
                return { ok: false, errorCode: 'SYNTAX', error: 'Invalid number format in expression.' };
            }
            const num = Number(expr.slice(start, i));
            if (!Number.isFinite(num)) {
                return { ok: false, errorCode: 'SYNTAX', error: 'Invalid number in expression.' };
            }
            if (Math.abs(num) > MAX_MATH_RESULT) {
                return { ok: false, errorCode: 'OVERFLOW', error: 'Number exceeds maximum allowed magnitude.' };
            }
            tokens.push({ kind: 'num', value: num });
            continue;
        }

        if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
            tokens.push({ kind: 'op', value: ch });
            i++;
            continue;
        }

        if (ch === '(') {
            tokens.push({ kind: 'lparen' });
            i++;
            continue;
        }

        if (ch === ')') {
            tokens.push({ kind: 'rparen' });
            i++;
            continue;
        }

        return { ok: false, errorCode: 'SYNTAX', error: 'Unsupported character in math expression.' };
    }

    return { ok: true, value: tokens };
}

/**
 * @purpose Parses and evaluates a token stream using recursive-descent PEMDAS with overflow,
 *          division-by-zero, and parenthesis nesting depth guards.
 */
function evaluateTokens(tokens: Token[]): ParseOutcome<number> {
    if (tokens.length === 0) {
        return { ok: false, errorCode: 'SYNTAX', error: 'Incomplete math expression.' };
    }

    let pos = 0;
    let parenDepth = 0;

    function checkMagnitude(val: number): ParseOutcome<number> {
        if (!Number.isFinite(val) || Math.abs(val) > MAX_MATH_RESULT) {
            return { ok: false, errorCode: 'OVERFLOW', error: 'Calculated result exceeds maximum allowed limit.' };
        }
        return { ok: true, value: val };
    }

    function parseAddSub(): ParseOutcome<number> {
        const leftRes = parseMulDiv();
        if (!leftRes.ok) return leftRes;
        let acc = leftRes.value;

        while (pos < tokens.length) {
            const tok = tokens[pos];
            if (tok.kind !== 'op' || (tok.value !== '+' && tok.value !== '-')) {
                break;
            }
            pos++;
            const rightRes = parseMulDiv();
            if (!rightRes.ok) return rightRes;
            const next = tok.value === '+' ? acc + rightRes.value : acc - rightRes.value;
            const checked = checkMagnitude(next);
            if (!checked.ok) return checked;
            acc = checked.value;
        }

        return { ok: true, value: acc };
    }

    function parseMulDiv(): ParseOutcome<number> {
        const leftRes = parseUnary();
        if (!leftRes.ok) return leftRes;
        let acc = leftRes.value;

        while (pos < tokens.length) {
            const tok = tokens[pos];
            if (tok.kind !== 'op' || (tok.value !== '*' && tok.value !== '/')) {
                break;
            }
            pos++;
            const rightRes = parseUnary();
            if (!rightRes.ok) return rightRes;
            if (tok.value === '/' && rightRes.value === 0) {
                return { ok: false, errorCode: 'DIV_ZERO', error: 'Cannot divide by zero.' };
            }
            const next = tok.value === '*' ? acc * rightRes.value : acc / rightRes.value;
            const checked = checkMagnitude(next);
            if (!checked.ok) return checked;
            acc = checked.value;
        }

        return { ok: true, value: acc };
    }

    function parseUnary(): ParseOutcome<number> {
        if (pos < tokens.length) {
            const tok = tokens[pos];
            if (tok.kind === 'op' && (tok.value === '+' || tok.value === '-')) {
                pos++;
                const innerRes = parseUnary();
                if (!innerRes.ok) return innerRes;
                const val = tok.value === '-' ? -innerRes.value : innerRes.value;
                return checkMagnitude(val);
            }
        }
        return parsePrimary();
    }

    function parsePrimary(): ParseOutcome<number> {
        if (pos >= tokens.length) {
            return { ok: false, errorCode: 'SYNTAX', error: 'Unexpected end of math expression.' };
        }
        const tok = tokens[pos];
        if (tok.kind === 'num') {
            pos++;
            return { ok: true, value: tok.value };
        }
        if (tok.kind === 'lparen') {
            parenDepth++;
            if (parenDepth > MAX_PAREN_DEPTH) {
                return { ok: false, errorCode: 'OVERFLOW', error: 'Parentheses nesting exceeds maximum depth.' };
            }
            pos++;
            const innerRes = parseAddSub();
            if (!innerRes.ok) return innerRes;
            if (pos >= tokens.length || tokens[pos].kind !== 'rparen') {
                return { ok: false, errorCode: 'SYNTAX', error: 'Unclosed parenthesis in expression.' };
            }
            pos++;
            parenDepth--;
            return innerRes;
        }
        return { ok: false, errorCode: 'SYNTAX', error: 'Invalid syntax in math expression.' };
    }

    const result = parseAddSub();
    if (!result.ok) return result;
    if (pos !== tokens.length) {
        return { ok: false, errorCode: 'SYNTAX', error: 'Unexpected trailing token in math expression.' };
    }
    return result;
}

/**
 * @purpose Returns true when a raw input string contains an arithmetic operator, parenthesis,
 *          leading `=`, currency formatting, or non-plain-decimal syntax that should trigger live preview or evaluation.
 *
 * @primitive MathExpression (Domain: EXP)
 * @sideEffects Pure predicate; zero mutations.
 */
export function hasMathExpression(raw: string): boolean {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === '-' || trimmed === '.') {
        return false;
    }
    return !/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed);
}

/**
 * @purpose Safely evaluates a raw numeric or inline arithmetic string using PEMDAS precedence,
 *          normalization, precision rounding, and boundary guards.
 *
 * @primitive MathEvalResult (Domain: EXP)
 * @invariant Evaluates `allowNegative === false` strictly against the final rounded value so
 *            expressions like `100+(50-70)` succeed as `80` while `50-70` returns `NEGATIVE_NOT_ALLOWED`.
 * @sideEffects Pure computation; zero mutations.
 */
export function evaluateMathExpression(raw: string, options?: MathEvalOptions): MathEvalResult {
    const trimmed = raw.trim();
    if (trimmed === '') {
        return { ok: false, errorCode: 'EMPTY', error: 'Value is required.' };
    }

    const maxLength = options?.maxLength ?? MAX_MATH_EXPRESSION_LENGTH;
    if (trimmed.length > maxLength) {
        return { ok: false, errorCode: 'OVERFLOW', error: `Expression cannot exceed ${maxLength} characters.` };
    }

    const preprocessed = preprocessExpression(trimmed);
    if (!preprocessed.ok) return preprocessed;

    const tokenized = tokenizeExpression(preprocessed.value);
    if (!tokenized.ok) return tokenized;

    const evaluated = evaluateTokens(tokenized.value);
    if (!evaluated.ok) return evaluated;

    const decimals: 2 | 8 = options?.decimals === 8 ? 8 : 2;
    const { value, formatted } = roundAndFormatValue(evaluated.value, decimals);

    if (Math.abs(value) > MAX_MATH_RESULT) {
        return { ok: false, errorCode: 'OVERFLOW', error: 'Calculated result exceeds maximum allowed limit.' };
    }

    if (options?.allowNegative === false && value < 0) {
        return { ok: false, errorCode: 'NEGATIVE_NOT_ALLOWED', error: 'Result cannot be negative.' };
    }

    return { ok: true, value, formatted };
}

/**
 * @purpose Resolves a live numeric or expression draft to a rounded finite number, or `null` when
 *          empty, incomplete, invalid, or violating `allowNegative: false`. Never throws.
 *
 * @primitive MathExpression (Domain: EXP)
 * @sideEffects Pure computation; zero mutations.
 */
export function resolveNumericDraft(
    raw: string | number | null | undefined,
    options?: MathEvalOptions
): number | null {
    if (raw === null || raw === undefined) {
        return null;
    }
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw) || Math.abs(raw) > MAX_MATH_RESULT) {
            return null;
        }
        const decimals: 2 | 8 = options?.decimals === 8 ? 8 : 2;
        const { value } = roundAndFormatValue(raw, decimals);
        if (options?.allowNegative === false && value < 0) {
            return null;
        }
        return value;
    }
    const res = evaluateMathExpression(raw, options);
    return res.ok ? res.value : null;
}

/**
 * @purpose Formats an evaluated numeric value into a live inline preview string (e.g. `= ₱1,590.00` or `= 0.00375`).
 *
 * @primitive MathExpression (Domain: EXP)
 * @sideEffects Pure formatting; zero mutations.
 */
export function formatMathPreview(
    value: number,
    options?: { decimals?: 2 | 8; currencyPrefix?: string }
): string {
    const decimals: 2 | 8 = options?.decimals === 8 ? 8 : 2;
    const currencyPrefix = options?.currencyPrefix ?? (decimals === 8 ? '' : '₱');
    const { value: clean, formatted } = roundAndFormatValue(value, decimals);
    const sign = clean < 0 ? '-' : '';
    const abs = Math.abs(clean);

    if (decimals === 8) {
        const absFormatted = clean < 0 ? formatted.slice(1) : formatted;
        return `= ${sign}${currencyPrefix}${absFormatted}`;
    }

    return `= ${sign}${currencyPrefix}${PH_CURRENCY_FORMATTER.format(abs)}`;
}
