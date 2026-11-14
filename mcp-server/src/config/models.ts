/**
 * @purpose Central Gemini model identifiers and fallback definitions for the MCP server.
 *
 * @primitive Model Configuration
 */

/**
 * @purpose Primary model identifier for the Copilot agent, receipt OCR, and voice transcription.
 */
export const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';

/**
 * @purpose Fallback model identifier used when the primary model call fails.
 */
export const GEMINI_FALLBACK_MODEL = 'gemini-2.5-flash';
