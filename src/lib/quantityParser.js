/**
 * src/lib/quantityParser.js
 *
 * Deterministic parser for print run quantities in natural language and quote documents.
 * Handles:
 *  - Plain integers: 10000, "10000"
 *  - Space / NBSP / thin-space grouped thousands: "10 000", "10\u00A0000", "1 500", "100 000"
 *  - Dot / comma / apostrophe grouped thousands: "10.000", "10,000", "10'000"
 *  - Shorthand k/K notation (with or without space, dot or comma decimal):
 *    "10k", "10 k", "10K", "10 K", "2.5k", "2,5 k", "10k books", "10 k copies"
 */

/**
 * Parses a single quantity token or number into a strictly positive integer.
 * Returns null if the input cannot be parsed as a positive integer.
 *
 * @param {number|string|null|undefined} input
 * @returns {number|null}
 */
function parseRunQuantity(input) {
    if (input === null || input === undefined) return null;

    if (typeof input === 'number') {
        if (!Number.isFinite(input) || input <= 0) return null;
        return Math.round(input);
    }

    if (typeof input !== 'string') return null;

    // Normalize whitespace (including NBSP \u00A0, narrow NBSP \u202F, thin space \u2009)
    const raw = input.replace(/[\u00A0\u202F\u2009\u2007]/g, ' ').trim();
    if (!raw) return null;

    // 1. Shorthand "k" / "K" notation: e.g. "10k", "10 k", "2.5k", "2,5 k", "10 k books"
    const kMatch = raw.match(/^(\d+(?:[.,]\d+)?)\s*[kK]\b(?:\s*(?:books?|copies|copy|ex\.?|exemplare?|stück|stueck|pcs?|pc|units?|uds?\.?|ejemplares?|libros?|unidades?))?$/i);
    if (kMatch) {
        const base = parseFloat(kMatch[1].replace(',', '.'));
        if (Number.isFinite(base) && base > 0) {
            return Math.round(base * 1000);
        }
        return null;
    }

    // Strip optional trailing quantity unit words so "10 000 books" or "10.000 Stück" parses cleanly
    const stripped = raw
        .replace(/\s*(?:books?|copies|copy|ex\.?|exemplare?|stück|stueck|pcs?|pc|units?|uds?\.?|ejemplares?|libros?|unidades?)\s*$/i, '')
        .trim();

    if (!stripped) return null;

    // 2. Grouped thousands with spaces, dots, commas, or apostrophes: e.g. "10 000", "1 000 000", "10.000", "10,000", "10'000"
    if (/^\d{1,3}(?:[\s.,']\d{3})+$/.test(stripped)) {
        const digits = stripped.replace(/[\s.,']/g, '');
        const val = parseInt(digits, 10);
        return Number.isInteger(val) && val > 0 ? val : null;
    }

    // 3. Plain digits (e.g. "10000", "500")
    if (/^\d+$/.test(stripped)) {
        const val = parseInt(stripped, 10);
        return Number.isInteger(val) && val > 0 ? val : null;
    }

    // 4. Fallback: numeric string with trailing ".0" / ",00"
    if (/^\d+(?:[.,]0+)$/.test(stripped)) {
        const val = parseInt(stripped.split(/[.,]/)[0], 10);
        return Number.isInteger(val) && val > 0 ? val : null;
    }

    return null;
}

/**
 * Scans free text (e.g. manager prompt or quote snippet) to detect an explicit
 * run quantity written with thousands-grouping ("10 000 books") or "k" shorthand
 * ("10 k books", "10k copies", "Auflage 10 000", "tirada 10k").
 *
 * Used as a deterministic safeguard when an LLM misreads "10 000" or "10 k" as 10.
 *
 * @param {string|null|undefined} text
 * @returns {number|null}
 */
function extractExplicitRunQuantityFromText(text) {
    if (!text || typeof text !== 'string') return null;

    const normalized = text.replace(/[\u00A0\u202F\u2009\u2007]/g, ' ');

    // Pattern A: Shorthand k/K followed by book/copy unit OR preceded by run-length label
    const kWithUnit = normalized.match(
        /\b(\d+(?:[.,]\d+)?)\s*[kK]\s+(?:books?|copies|copy|ex\.?|exemplare?|stück|stueck|pcs?|pc|units?|uds?\.?|ejemplares?|libros?|unidades?)\b/i
    );
    if (kWithUnit) {
        const parsed = parseRunQuantity(`${kWithUnit[1]}k`);
        if (parsed) return parsed;
    }

    const labelWithK = normalized.match(
        /\b(?:auflage|quantity|qty|run|print\s*run|copies|tirada|cantidad|ejemplares?)\s*[:\-]?\s*(\d+(?:[.,]\d+)?)\s*[kK]\b/i
    );
    if (labelWithK) {
        const parsed = parseRunQuantity(`${labelWithK[1]}k`);
        if (parsed) return parsed;
    }

    // Pattern B: Space/dot/comma/apostrophe grouped thousands followed by book/copy unit
    // e.g. "10 000 books", "10 000 copies", "10.000 Stück", "10,000 books"
    const groupedWithUnit = normalized.match(
        /\b(\d{1,3}(?:[\s.,']\d{3})+)\s*(?:books?|copies|copy|ex\.?|exemplare?|stück|stueck|pcs?|pc|units?|uds?\.?|ejemplares?|libros?|unidades?)\b/i
    );
    if (groupedWithUnit) {
        const parsed = parseRunQuantity(groupedWithUnit[1]);
        if (parsed) return parsed;
    }

    // Pattern C: Label followed by space/dot/comma/apostrophe grouped thousands
    // e.g. "Auflage: 10 000", "Quantity: 10 000", "Copies 10 000"
    const labelWithGrouped = normalized.match(
        /\b(?:auflage|quantity|qty|run|print\s*run|copies|tirada|cantidad|ejemplares?)\s*[:\-]?\s*(\d{1,3}(?:[\s.,']\d{3})+)\b/i
    );
    if (labelWithGrouped) {
        const parsed = parseRunQuantity(labelWithGrouped[1]);
        if (parsed) return parsed;
    }

    // Pattern D: Standalone "10 k" or "10k" not followed by currency/weight/dimension units
    const standaloneK = normalized.match(
        /\b(\d+(?:[.,]\d+)?)\s*[kK]\b(?!\s*(?:€|eur|usd|gbp|chf|pln|kg|g\b|gsm|mm|cm|m\b|km|hz|px|dpi|bytes?|kb|mb))/i
    );
    if (standaloneK) {
        const parsed = parseRunQuantity(`${standaloneK[1]}k`);
        if (parsed) return parsed;
    }

    return null;
}

module.exports = {
    parseRunQuantity,
    extractExplicitRunQuantityFromText
};
