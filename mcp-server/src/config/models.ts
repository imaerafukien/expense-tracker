/**
 * Central Gemini model identifiers for the MCP server.
 * Change models here only; personas may still override via their `model:` frontmatter.
 */

/** Primary model for the Copilot agent, receipt OCR, and voice transcription (chosen for cost). */
export const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';

/** Fallback model used when the primary model call fails (currently voice transcription only). */
export const GEMINI_FALLBACK_MODEL = 'gemini-2.5-flash';
