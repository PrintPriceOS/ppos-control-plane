/**
 * src/api/services/logistics/freightMatrixFileParser.js
 *
 * Parses uploaded printhouse individual logistic cost files (CSV, XLSX, ODS, PDF)
 * into canonical freight_rate_matrices payloads compatible with
 * logisticsDatabaseService.upsertPrinthouseFreightMatrices().
 *
 * Reuses paperImportService (CSV/XLSX/ODS) and pdfQuoteExtractionService (PDF).
 */

const paperImportService = require('../paperImportService');

const ISO2_COUNTRIES = new Set([
    'DE', 'AT', 'CH', 'FR', 'ES', 'IT', 'NL', 'BE', 'LU', 'PL', 'CZ', 'DK', 'SE', 'NO', 'FI',
    'GB', 'UK', 'IE', 'PT', 'HU', 'SK', 'SI', 'HR', 'RO', 'BG', 'GR', 'EE', 'LV', 'LT', 'EU'
]);

const COUNTRY_NAME_TO_ISO2 = {
    germany: 'DE', deutschland: 'DE', alemania: 'DE', 'vācija': 'DE', vacija: 'DE', 'vāciju': 'DE', vaciju: 'DE',
    austria: 'AT', oesterreich: 'AT', 'österreich': 'AT', austrija: 'AT', austriju: 'AT',
    switzerland: 'CH', schweiz: 'CH', suiza: 'CH', 'šveice': 'CH', sveice: 'CH', 'šveici': 'CH',
    france: 'FR', frankreich: 'FR', francia: 'FR', francija: 'FR', franciju: 'FR',
    spain: 'ES', spanien: 'ES', 'españa': 'ES', espana: 'ES', 'spānija': 'ES', spanija: 'ES',
    italy: 'IT', italien: 'IT', italia: 'IT', 'itālija': 'IT', italija: 'IT', 'itāliju': 'IT',
    netherlands: 'NL', niederlande: 'NL', holland: 'NL', 'nīderlande': 'NL', niderlande: 'NL', 'nīderlandi': 'NL',
    belgium: 'BE', belgien: 'BE', 'bélgica': 'BE', 'beļģija': 'BE', belgija: 'BE', 'beļģiju': 'BE',
    poland: 'PL', polen: 'PL', polonia: 'PL', polija: 'PL', poliju: 'PL',
    denmark: 'DK', 'dänemark': 'DK', 'dānija': 'DK', danija: 'DK', 'dāniju': 'DK',
    sweden: 'SE', schweden: 'SE', zviedrija: 'SE', zviedriju: 'SE',
    norway: 'NO', norwegen: 'NO', 'norvēģija': 'NO', norvegija: 'NO', 'norvēģiju': 'NO',
    finland: 'FI', finnland: 'FI', somija: 'FI', somiju: 'FI',
    latvia: 'LV', lettland: 'LV', latvija: 'LV',
    lithuania: 'LT', litauen: 'LT', lietuva: 'LT',
    estonia: 'EE', estland: 'EE', igaunija: 'EE',
    portugal: 'PT', portugale: 'PT',
    czech: 'CZ', tschechien: 'CZ', 'čehija': 'CZ', cehija: 'CZ', 'čehiju': 'CZ',
    uk: 'GB', 'united kingdom': 'GB', 'großbritannien': 'GB', 'lielbritānija': 'GB', lielbritanija: 'GB'
};

function normalizeCountryCode(raw, { strictIsoCase = false } = {}) {
    if (!raw) return null;
    const cleaned = String(raw).trim();
    const upper = cleaned.toUpperCase();
    // Avoid matching lowercase common words like "no" (Latvian/Spanish/English) or "de" (Spanish/French) in free-text PDFs
    if (ISO2_COUNTRIES.has(upper) && (!strictIsoCase || cleaned === upper)) {
        return upper === 'UK' ? 'GB' : upper;
    }
    const lower = cleaned.toLowerCase();
    for (const [name, code] of Object.entries(COUNTRY_NAME_TO_ISO2)) {
        if (lower === name || (name.length >= 4 && lower.includes(name))) return code;
    }
    return null;
}

function parseNumeric(val) {
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    if (!val || typeof val !== 'string') return null;
    let s = val.replace(/[\u00A0\s€$£]|eur|usd|gbp|%/gi, '').trim();
    if (!s) return null;
    if (s.includes(',') && s.includes('.')) {
        s = s.replace(/\./g, '').replace(',', '.');
    } else if (s.includes(',')) {
        s = s.replace(',', '.');
    }
    const num = Number(s);
    return Number.isFinite(num) ? num : null;
}

function parsePalletRange(rawMin, rawMax) {
    if (rawMin !== undefined && rawMin !== null && String(rawMin).trim() !== '') {
        const s = String(rawMin).trim();
        const rangeMatch = s.match(/^(\d+)\s*[-–]\s*(\d+)/);
        if (rangeMatch) {
            return { minPallets: parseInt(rangeMatch[1], 10), maxPallets: parseInt(rangeMatch[2], 10) };
        }
        const plusMatch = s.match(/^(\d+)\s*\+/);
        if (plusMatch) {
            return { minPallets: parseInt(plusMatch[1], 10), maxPallets: 33 };
        }
        const nMin = parseInt(s.replace(/[^\d]/g, ''), 10);
        const nMax = rawMax !== undefined && rawMax !== null && String(rawMax).trim() !== ''
            ? parseInt(String(rawMax).replace(/[^\d]/g, ''), 10)
            : nMin;
        if (Number.isInteger(nMin) && nMin >= 1) {
            return { minPallets: nMin, maxPallets: Number.isInteger(nMax) && nMax >= nMin ? nMax : nMin };
        }
    }
    return { minPallets: 1, maxPallets: 33 };
}

/**
 * Extracts raw rows { headers, rows } from PDF text for freight tables.
 */
function parseFreightPdfText(combinedText) {
    const lines = String(combinedText || '')
        .split(/\r?\n/)
        .map(l => l.replace(/\u00A0/g, ' ').trim())
        .filter(Boolean);

    if (lines.length === 0) return { headers: [], rows: [] };

    // Strategy A: Delimited table with header
    const headerPattern = /\b(country|land|pais|país|destination|ziel|zone|plz|postal|carrier|spedition|transporte|pallet|palette|palet|rate|price|preis|precio|eur|cost|tarif|transit|fuel)\b/gi;
    const separators = [
        { test: l => l.includes('\t'), split: /\t+/ },
        { test: l => l.includes('|'), split: /\s*\|\s*/ },
        { test: l => (l.match(/;/g) || []).length >= 2, split: /\s*;\s*/ },
        { test: l => (l.match(/,/g) || []).length >= 2, split: /\s*,\s*/ },
        { test: l => /\s{2,}/.test(l), split: /\s{2,}/ }
    ];

    for (let i = 0; i < Math.min(lines.length, 25); i++) {
        const matches = lines[i].match(headerPattern) || [];
        const unique = new Set(matches.map(m => m.toLowerCase()));
        if (unique.size >= 2) {
            for (const sep of separators) {
                if (sep.test(lines[i])) {
                    const headers = lines[i].split(sep.split).map(c => c.trim()).filter(Boolean);
                    if (headers.length >= 2) {
                        const rows = [];
                        for (let j = i + 1; j < lines.length && rows.length < 500; j++) {
                            const cells = lines[j].split(sep.split).map(c => c.trim());
                            if (cells.length >= 2 && cells.some(Boolean)) {
                                rows.push({ cells });
                            }
                        }
                        if (rows.length > 0) return { headers, rows };
                    }
                }
            }
        }
    }

    // Strategy B: Free-form line matcher (e.g. "DE 0-9 DACHSER 1-2 pallets 85.00 EUR", "Germany 1 pallet 95 EUR")
    const rows = [];
    const priceRegex = /\b(\d+(?:[.,]\d{1,2})?)\s*(?:€|eur)\b/i;
    const rangeRegex = /\b(\d+\s*[-–]\s*\d+|\d+\+?)\s*(?:pallets?|paletten?|palets?|epal|plt)\b/i;
    const carrierRegex = /\b(dachser|schenker|db\s*schenker|raben|dhl|kuehne|kühne|nagel|dsv|geodis|dpd|ups|fedex|tnt|hellmann|custom)\b/i;

    for (const line of lines) {
        const priceMatch = line.match(priceRegex);
        if (!priceMatch) continue;

        // Detect destination country
        let country = null;
        const tokens = line.split(/[\s,;|:\-]+/).filter(Boolean);
        for (const tok of tokens) {
            const c = normalizeCountryCode(tok, { strictIsoCase: true });
            if (c) {
                country = c;
                break;
            }
        }
        if (!country) continue;

        const carrierMatch = line.match(carrierRegex);
        const carrier = carrierMatch ? carrierMatch[1].toUpperCase().replace(/\s+/g, ' ') : 'CUSTOM';
        const rangeMatch = line.match(rangeRegex);
        const palletSpec = rangeMatch ? rangeMatch[1] : '1-33';
        const zoneMatch = line.match(/\b(?:zone|plz|zip)\s*[:=]?\s*([A-Z0-9\-*]+)/i);
        const zone = zoneMatch ? zoneMatch[1] : '*';

        rows.push({
            cells: [country, zone, carrier, palletSpec, priceMatch[1]]
        });
    }

    return {
        headers: ['destination_country', 'destination_postal_zone', 'carrier_name', 'pallets', 'rate_per_pallet_eur'],
        rows
    };
}

/**
 * Parses multi-page European export freight PDFs (e.g. Dardedze export price lists)
 * where each page represents a destination country with stepped Euro-pallet rows
 * (`1 epll 700KG 244 € 252 € 288 € ...` or `1 pll 700kg 60€ 75€`).
 * Total shipment prices for N pallets are converted to `ratePerPalletEur = total / N`
 * so `N * ratePerPalletEur === total` in `PER_PALLET_STEPPED` mode.
 */
function parsePageBasedFreightPdf(pages, combinedText = '') {
    if (!Array.isArray(pages) || pages.length === 0) return [];
    const isLatvianDoc = /cenr[aā]dis|exporta\s+valsts|darba\s+dienas|dardedze|lo[gģ]istikas/i.test(combinedText);
    const defaultOrigin = isLatvianDoc ? 'LV' : 'DE';
    const byDest = new Map();

    const detectPageCountry = (text) => {
        const lower = text.toLowerCase();
        // Priority 1: Explicit export title ("CENRĀDIS EXPORTAM UZ VĀCIJU", "Exporta valsts: Vācija")
        const titleMatch = lower.match(/(?:exportam\s+uz|exporta\s+valsts\s*:?)\s*([a-zāčēģīķļņšūžäöüß]+)/i);
        if (titleMatch) {
            const c = normalizeCountryCode(titleMatch[1], { strictIsoCase: true });
            if (c) return c;
        }
        // Priority 2: Country name anywhere on the page (ordered by specificity, >= 4 chars)
        for (const [name, code] of Object.entries(COUNTRY_NAME_TO_ISO2)) {
            if (name.length >= 4 && lower.includes(name)) return code;
        }
        if (/\bdk\s*1\b|\bdk\s*5xxx/i.test(lower)) return 'DK';
        if (/\boslo\b/i.test(lower)) return 'NO';
        return null;
    };

    const detectPageCarrier = (text) => {
        // Ignore DHL parcel sub-table at the bottom when a pallet carrier is present
        const palletCarriers = [
            /ace\s*\/\s*goellner\s*\/\s*baltic\s*express/i,
            /baltic\s*expres[s]?[^\r\n]{0,40}/i,
            /hrx\s*\/\s*dsv(?:\s*\/\s*rts(?:\s*\/\s*img)?)?/i,
            /ace\s*\/\s*schenker/i,
            /\b(dachser|db\s*schenker|schenker|raben|goellner|hellmann|delamode|kuehne|dsv|geodis|hrx|ace)\b/i
        ];
        for (const rx of palletCarriers) {
            const m = text.match(rx);
            if (m) return m[0].replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 48);
        }
        return isLatvianDoc ? 'CUSTOM EXPORT' : 'CUSTOM';
    };

    const detectTransitDays = (text) => {
        const matches = [...text.matchAll(/(\d+)\s*[-–]\s*(\d+)\s*(?:darba\s+dienas|d\.d\.|dd|work(?:ing)?\s*days|werktage|d[ií]as)/gi)];
        // Prefer pallet transit windows (>= 3 days max) over DHL express parcel "1-2 darba dienas"
        let fallback = null;
        for (const m of matches) {
            const a = parseInt(m[1], 10);
            const b = parseInt(m[2], 10);
            if (a >= 1 && b >= a && b <= 30) {
                if (b >= 3 && a >= 2) return { min: a, max: b };
                if (!fallback) fallback = { min: a, max: b };
            }
        }
        return fallback || { min: 3, max: 6 };
    };

    for (const page of pages) {
        const text = String(page?.text || '');
        if (!text.trim()) continue;
        const destCountry = detectPageCountry(text);
        if (!destCountry) continue;

        const lines = text.split(/\r?\n|\t/).map(l => l.replace(/\u00A0/g, ' ').trim()).filter(Boolean);
        const tiersMap = new Map();

        for (const line of lines) {
            const palletMatch = line.match(/^(\d{1,2})\s*e?pll\b/i);
            if (!palletMatch) continue;
            const palletCount = parseInt(palletMatch[1], 10);
            if (!Number.isInteger(palletCount) || palletCount < 1 || palletCount > 33) continue;

            // Strip leading pallet count, LDM (e.g. "0,40"), and weight (e.g. "700KG", ">700kg", "1400 kg")
            let rest = line.slice(palletMatch[0].length)
                .replace(/\b\d+[.,]\d{2}\b(?=\s+\d+\s*kg)/gi, ' ')
                .replace(/[<>]?\s*\d+(?:[.,]\d+)?\s*kg\b/gi, ' ');

            // Extract EUR price values (prefer tokens with €; fallback to numbers >= 40)
            const euroMatches = [...rest.matchAll(/(?:€\s*(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)|(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*€)/g)];
            let prices = [];
            if (euroMatches.length > 0) {
                for (const em of euroMatches) {
                    const rawNum = em[1] || em[2];
                    // Handle thousand-separator commas like "1,130" or "1,050.50"
                    const cleaned = /^\d{1,2},\d{3}(?:\.\d+)?$/.test(rawNum)
                        ? rawNum.replace(/,/g, '')
                        : rawNum;
                    const p = parseNumeric(cleaned);
                    if (p !== null && p >= 25 && p <= 15000) prices.push(p);
                }
            } else {
                const numMatches = [...rest.matchAll(/\b(\d{2,5}(?:[.,]\d{1,2})?)\b/g)];
                for (const nm of numMatches) {
                    const p = parseNumeric(nm[1]);
                    if (p !== null && p >= 40 && p <= 15000) prices.push(p);
                }
            }

            if (prices.length === 0) continue;
            prices.sort((a, b) => a - b);
            const medianTotalEur = prices[Math.floor(prices.length / 2)];
            const ratePerPalletEur = Number((medianTotalEur / palletCount).toFixed(2));
            if (ratePerPalletEur > 0 && !tiersMap.has(palletCount)) {
                tiersMap.set(palletCount, {
                    minPallets: palletCount,
                    maxPallets: palletCount,
                    ratePerPalletEur
                });
            }
        }

        if (tiersMap.size === 0) continue;

        const carrierName = detectPageCarrier(text);
        const transit = detectTransitDays(text);
        const existing = byDest.get(destCountry);
        if (!existing || tiersMap.size > existing.rateTiers.tiers.length) {
            const sortedTiers = Array.from(tiersMap.values()).sort((a, b) => a.minPallets - b.minPallets);
            // Extend highest tier up to 33 pallets so larger orders still resolve cleanly
            if (sortedTiers.length > 0 && sortedTiers[sortedTiers.length - 1].maxPallets < 33) {
                sortedTiers[sortedTiers.length - 1] = {
                    ...sortedTiers[sortedTiers.length - 1],
                    maxPallets: 33
                };
            }
            byDest.set(destCountry, {
                originCountry: defaultOrigin,
                originPostalZone: '*',
                destinationCountry: destCountry,
                destinationPostalZone: '*',
                carrierName,
                transitDaysMin: transit.min,
                transitDaysMax: transit.max,
                pricingMode: 'PER_PALLET_STEPPED',
                fuelSurchargePercent: 0,
                tailLiftSurchargeEur: 0,
                rateTiers: { tiers: sortedTiers }
            });
        }
    }

    return Array.from(byDest.values());
}

/**
 * Parses a CSV, XLSX, ODS, or PDF buffer into canonical freight matrix objects
 * ready for logisticsDatabaseService.upsertPrinthouseFreightMatrices().
 */
async function parseFreightMatrixFile(buffer, fileName = 'logistics.csv') {
    const format = paperImportService.detectFormat(buffer);
    if (format === 'UNKNOWN') {
        const err = new Error('UNSUPPORTED_FORMAT: Supported formats for logistic costs are CSV, XLSX, ODS, and PDF.');
        err.code = 'UNSUPPORTED_FORMAT';
        err.statusCode = 422;
        throw err;
    }

    let sheet;
    if (format === 'PDF') {
        const pdfQuoteExtractionService = require('../pdfQuoteExtractionService');
        const extraction = await pdfQuoteExtractionService.extractPdfQuote(buffer, fileName, 'application/pdf');
        if (!extraction || extraction.status === 'OCR_REQUIRED') {
            const err = new Error('PDF_OCR_REQUIRED: Uploaded PDF contains no extractable text (scanned image). Please upload a text-based PDF, CSV, XLSX, or ODS.');
            err.code = 'PDF_OCR_REQUIRED';
            err.statusCode = 422;
            throw err;
        }
        const pageMatrices = parsePageBasedFreightPdf(extraction.pages, extraction.combinedText);
        if (pageMatrices.length > 0) {
            return {
                format,
                matrices: pageMatrices
            };
        }
        sheet = parseFreightPdfText(extraction.combinedText);
    } else {
        const parsed = paperImportService.parseSpreadsheetBuffer(buffer, format);
        sheet = (parsed.sheets && parsed.sheets[0]) || { headers: [], rows: [] };
    }

    const headers = (sheet.headers || []).map(h => String(h || '').trim().toLowerCase());
    const findIdx = (patterns, fallback = -1) => {
        for (let i = 0; i < headers.length; i++) {
            if (patterns.some(p => headers[i].includes(p))) return i;
        }
        return fallback;
    };

    const destCountryIdx = findIdx(['destination_country', 'dest_country', 'country', 'land', 'pais', 'país', 'destination', 'ziel'], 0);
    const destZoneIdx = findIdx(['destination_postal_zone', 'postal_zone', 'zone', 'plz', 'zip'], -1);
    const originCountryIdx = findIdx(['origin_country', 'origin', 'abgang'], -1);
    const carrierIdx = findIdx(['carrier', 'spedition', 'transporte', 'provider'], -1);
    const minPalletsIdx = findIdx(['min_pallet', 'pallets', 'palette', 'palet', 'tier', 'qty'], -1);
    const maxPalletsIdx = findIdx(['max_pallet'], -1);
    const rateIdx = findIdx(['rate_per_pallet', 'rate', 'price', 'preis', 'precio', 'cost', 'eur', 'tarif'], headers.length > 0 ? headers.length - 1 : 1);
    const fuelIdx = findIdx(['fuel', 'diesel', 'kraftstoff', 'combustible'], -1);
    const tailLiftIdx = findIdx(['tail_lift', 'hebebühne', 'hebebuehne', 'trampilla'], -1);
    const transitMinIdx = findIdx(['transit_days_min', 'transit_min', 'days_min', 'laufzeit'], -1);
    const transitMaxIdx = findIdx(['transit_days_max', 'transit_max', 'days_max'], -1);

    const grouped = new Map();

    for (const row of (sheet.rows || []).slice(0, 500)) {
        const cells = row.cells || [];
        const rawCountry = cells[destCountryIdx];
        const destCountry = normalizeCountryCode(rawCountry);
        if (!destCountry) continue;

        const rateEur = parseNumeric(cells[rateIdx]);
        if (rateEur === null || rateEur <= 0) continue;

        const originCountry = originCountryIdx >= 0 ? (normalizeCountryCode(cells[originCountryIdx]) || 'DE') : 'DE';
        const destZone = destZoneIdx >= 0 && cells[destZoneIdx] ? String(cells[destZoneIdx]).trim() : '*';
        const carrierName = carrierIdx >= 0 && cells[carrierIdx] ? String(cells[carrierIdx]).trim().toUpperCase() : 'CUSTOM';
        const fuelPct = fuelIdx >= 0 ? (parseNumeric(cells[fuelIdx]) || 0) : 0;
        const tailLiftEur = tailLiftIdx >= 0 ? (parseNumeric(cells[tailLiftIdx]) || 0) : 0;
        const transitMin = transitMinIdx >= 0 ? (parseInt(cells[transitMinIdx], 10) || 1) : 1;
        const transitMax = transitMaxIdx >= 0 ? (parseInt(cells[transitMaxIdx], 10) || Math.max(transitMin + 1, 3)) : Math.max(transitMin + 1, 3);

        const { minPallets, maxPallets } = parsePalletRange(
            minPalletsIdx >= 0 ? cells[minPalletsIdx] : undefined,
            maxPalletsIdx >= 0 ? cells[maxPalletsIdx] : undefined
        );

        const groupKey = `${originCountry}|${destCountry}|${destZone}|${carrierName}`;
        if (!grouped.has(groupKey)) {
            grouped.set(groupKey, {
                originCountry,
                originPostalZone: '*',
                destinationCountry: destCountry,
                destinationPostalZone: destZone,
                carrierName,
                transitDaysMin: transitMin,
                transitDaysMax: transitMax,
                pricingMode: 'PER_PALLET_STEPPED',
                fuelSurchargePercent: fuelPct,
                tailLiftSurchargeEur: tailLiftEur,
                rateTiers: { tiers: [] }
            });
        }

        grouped.get(groupKey).rateTiers.tiers.push({
            minPallets,
            maxPallets,
            ratePerPalletEur: Number(rateEur.toFixed(2))
        });
    }

    const matrices = Array.from(grouped.values()).map(m => {
        m.rateTiers.tiers.sort((a, b) => a.minPallets - b.minPallets);
        return m;
    });

    if (matrices.length === 0) {
        const err = new Error('NO_VALID_FREIGHT_ROWS: No valid destination country and pallet rate rows were found in the uploaded file.');
        err.code = 'NO_VALID_FREIGHT_ROWS';
        err.statusCode = 422;
        throw err;
    }

    return {
        format,
        matrices
    };
}

module.exports = {
    parseFreightMatrixFile,
    parseFreightPdfText,
    normalizeCountryCode
};
