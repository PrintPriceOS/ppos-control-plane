// @vitest-environment node
import { describe, it, expect } from 'vitest';

const { parseRunQuantity, extractExplicitRunQuantityFromText } = require('../src/lib/quantityParser');
const quoteDocumentInterpretationService = require('../src/api/services/quoteDocumentInterpretationService');
const calibrationAssistantService = require('../src/api/services/calibrationAssistantService');
const quoteEvidenceService = require('../src/api/services/quoteEvidenceService');
const paperImportService = require('../src/api/services/paperImportService');
const solver = require('../src/api/services/deterministicInversePricingSolver');
const reachability = require('../src/api/services/calibrationReachabilityService');
const { parseFreightMatrixFile } = require('../src/api/services/logistics/freightMatrixFileParser');

/**
 * Builds a minimal, spec-compliant PDF 1.4 buffer containing plain text lines
 * so pdf-parse extracts the exact text end-to-end without mocks.
 */
function buildMinimalTextPdf(lines) {
    const escaped = lines.map(l =>
        l.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
    );
    const streamLines = ['BT', '/F1 11 Tf', '50 750 Td', '14 TL'];
    escaped.forEach((line, idx) => {
        if (idx === 0) streamLines.push(`(${line}) Tj`);
        else streamLines.push(`T* (${line}) Tj`);
    });
    streamLines.push('ET');
    const streamContent = streamLines.join('\n');

    const objects = [
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
        '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
        `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
        '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
    ];

    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (const obj of objects) {
        offsets.push(Buffer.byteLength(pdf, 'utf8'));
        pdf += obj;
    }
    const xrefOffset = Buffer.byteLength(pdf, 'utf8');
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i++) {
        pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    return Buffer.from(pdf, 'utf8');
}

describe('Book Calibration Quantity Parsing (10 000 / 10 k / 10k)', () => {
    it('parses grouped thousands and k/K shorthand deterministically', () => {
        expect(parseRunQuantity('10 000')).toBe(10000);
        expect(parseRunQuantity('10\u00A0000')).toBe(10000);
        expect(parseRunQuantity('10.000')).toBe(10000);
        expect(parseRunQuantity('10,000')).toBe(10000);
        expect(parseRunQuantity("10'000")).toBe(10000);
        expect(parseRunQuantity('10k')).toBe(10000);
        expect(parseRunQuantity('10 k')).toBe(10000);
        expect(parseRunQuantity('10 K')).toBe(10000);
        expect(parseRunQuantity('10 k books')).toBe(10000);
        expect(parseRunQuantity('10 000 books')).toBe(10000);
        expect(parseRunQuantity('2.5k')).toBe(2500);
        expect(parseRunQuantity('2,5 k')).toBe(2500);
        expect(parseRunQuantity(10000)).toBe(10000);
        expect(parseRunQuantity('')).toBeNull();
        expect(parseRunQuantity('abc')).toBeNull();
    });

    it('extracts explicit run quantities from natural language prompts', () => {
        expect(extractExplicitRunQuantityFromText('Offer for 10 000 books, 170x240mm, 128p for 4800 EUR')).toBe(10000);
        expect(extractExplicitRunQuantityFromText('Printing 10 k books hardcover 200 pages')).toBe(10000);
        expect(extractExplicitRunQuantityFromText('Auflage: 10 000 Stück')).toBe(10000);
        expect(extractExplicitRunQuantityFromText('Tirada 2,5 k ejemplares')).toBe(2500);
    });

    it('interprets PDF quote lines with "10 000" and "10 k" quantities', () => {
        const resSpace = quoteDocumentInterpretationService.interpretDocument({
            documentSha256: 'sha-space',
            combinedText: 'Produkt: Test Book\n10 000 books 4500 Euro + 300 Euro = 4800 Euro',
            pages: [{ pageNumber: 1, text: 'Produkt: Test Book\n10 000 books 4500 Euro + 300 Euro = 4800 Euro' }]
        });
        expect(resSpace.offers.length).toBe(1);
        expect(resSpace.offers[0].quantity).toBe(10000);
        expect(resSpace.offers[0].validationStatus).toBe('CONSISTENT');

        const resK = quoteDocumentInterpretationService.interpretDocument({
            documentSha256: 'sha-k',
            combinedText: 'Produkt: Test Book\n10 k copies 4500 Euro + 300 Euro = 4800 Euro',
            pages: [{ pageNumber: 1, text: 'Produkt: Test Book\n10 k copies 4500 Euro + 300 Euro = 4800 Euro' }]
        });
        expect(resK.offers.length).toBe(1);
        expect(resK.offers[0].quantity).toBe(10000);
        expect(resK.offers[0].validationStatus).toBe('CONSISTENT');

        const resGlobal = quoteDocumentInterpretationService.interpretDocument({
            documentSha256: 'sha-global',
            combinedText: 'Produkt: Test Book\nAuflage: 10 000 pc\n4500 Euro + 300 Euro = 4800 Euro',
            pages: [{ pageNumber: 1, text: 'Produkt: Test Book\nAuflage: 10 000 pc\n4500 Euro + 300 Euro = 4800 Euro' }]
        });
        expect(resGlobal.offers.length).toBe(1);
        expect(resGlobal.offers[0].quantity).toBe(10000);
    });

    it('normalizes AI responses and corrects LLM misreads of "10 000" or "10 k" as 10', () => {
        const parsedString = calibrationAssistantService._validateAndNormalizeAIResponse(
            { intent: 'SPEC_EXTRACTION', specPatch: { copies: '10 000' } },
            '10 000 books'
        );
        expect(parsedString.specPatch.copies).toBe(10000);

        const parsedK = calibrationAssistantService._validateAndNormalizeAIResponse(
            { intent: 'SPEC_EXTRACTION', specPatch: { copies: '10 k' } },
            '10 k books'
        );
        expect(parsedK.specPatch.copies).toBe(10000);

        // Defense-in-depth: LLM mistakenly returns copies: 10 for "10 000 books"
        const misreadSpace = calibrationAssistantService._validateAndNormalizeAIResponse(
            { intent: 'SPEC_EXTRACTION', specPatch: { copies: 10, interior_pages: 128 } },
            'Uploading printer offer for 10 000 books, 170x240mm, 128 pages'
        );
        expect(misreadSpace.specPatch.copies).toBe(10000);

        // Defense-in-depth: LLM mistakenly returns copies: 10 for "10 k books"
        const misreadK = calibrationAssistantService._validateAndNormalizeAIResponse(
            { intent: 'SPEC_EXTRACTION', specPatch: { copies: 10, interior_pages: 128 } },
            'Uploading printer offer for 10 k books, 170x240mm, 128 pages'
        );
        expect(misreadK.specPatch.copies).toBe(10000);
    });

    it('validates offers with string "10 000" and "10 k" in quoteEvidenceService', () => {
        const v1 = quoteEvidenceService.validateOffer({
            quantity: '10 000',
            manufacturingPrice: 4500,
            transportPrice: 300,
            quotedTotalPrice: 4800
        });
        expect(v1.quantity).toBe(10000);
        expect(v1.validationStatus).toBe('CONSISTENT');

        const v2 = quoteEvidenceService.validateOffer({
            quantity: '10 k',
            manufacturingPrice: 4500,
            transportPrice: 300,
            quotedTotalPrice: 4800
        });
        expect(v2.quantity).toBe(10000);
        expect(v2.validationStatus).toBe('CONSISTENT');
    });
});

describe('Paper Database PDF Upload (Supplier Technical Importer & Printhouse Onboarding)', () => {
    it('detects PDF magic bytes in paperImportService.detectFormat', () => {
        expect(paperImportService.detectFormat(Buffer.from('%PDF-1.4\n...'))).toBe('PDF');
    });

    it('parses tabular and line-based paper catalogs from PDF text', () => {
        const tableRes = paperImportService.parsePdfTextToTable(
            'product_name | gsm | width_mm | height_mm | price\n' +
            'Munken Polar | 120 | 700 | 1000 | 1.45\n' +
            'G-Print | 115 | 640 | 900 | 1.22'
        );
        expect(tableRes.rows.length).toBe(2);
        expect(tableRes.headers).toContain('product_name');

        const lineRes = paperImportService.parsePdfTextToTable(
            'Paper Price List 2026\n' +
            'G-Print Matt 115g 70x100 cm 1.25 EUR/kg\n' +
            'Munken Lynx Rough 120 g/m2 640x900 mm 1.48 EUR/kg'
        );
        expect(lineRes.rows.length).toBe(2);
        expect(lineRes.rows[0].cells[0]).toBe('G-Print Matt');
        expect(lineRes.rows[0].cells[1]).toBe('115');
        expect(lineRes.rows[0].cells[3]).toBe('700');
        expect(lineRes.rows[0].cells[4]).toBe('1000');
    });

    it('processes a real PDF buffer end-to-end through processImportPreview and parseOnboardingPaperFile', async () => {
        const pdfBuffer = buildMinimalTextPdf([
            'G-Print Matt 115g 70x100 cm 1.25 EUR/kg',
            'Munken Polar 120g 640x900 mm 1.45 EUR/kg',
            'Invercote Creato 300g 72x102 cm 2.10 EUR/kg'
        ]);

        const preview = await paperImportService.processImportPreview({
            buffer: pdfBuffer,
            fileName: 'supplier_papers.pdf',
            tenantId: 'tenant-test',
            supplierId: 'sup-test',
            createdBy: 'tester@printprice.pro'
        });

        expect(preview.format).toBe('PDF');
        expect(preview.summary.totalRows).toBe(3);
        expect(preview.rows[0].normalized.gsm).toBe(115);
        expect(preview.rows[0].normalized.width_mm).toBe(700);
        expect(preview.rows[0].normalized.height_mm).toBe(1000);

        const onboardingRes = await paperImportService.parseOnboardingPaperFile(pdfBuffer, 'supplier_papers.pdf');
        expect(onboardingRes.format).toBe('PDF');
        expect(onboardingRes.materials.length).toBe(3);
        expect(onboardingRes.materials[0]).toMatchObject({
            material_type: 'PAPER',
            substrate_class: 'COATED',
            finish_type: 'MATT',
            gsm: 115,
            cost_per_unit: 1.25
        });
        expect(onboardingRes.materials[2].substrate_class).toBe('BOARD');
    }, 15000);
});

describe('Shareholder Regression: Space-Grouped Prices & Hardcover Endpaper Priors', () => {
    it('parses space-grouped manufacturing prices like "14 674 Euro" and "16 460 Euro" accurately', () => {
        const res = quoteDocumentInterpretationService.interpretDocument({
            documentSha256: 'sha-space-prices',
            combinedText: [
                'Produkt: Boyens Lernbuchformate',
                '10 000 Stück 14 674 Euro + 735 Euro (Transport) = 15 409 Euro / 1,54 Euro pro Stück',
                '10 000 Stück 16 460 Euro + 1045 Euro (Transport) = 17 505 Euro / 1,75 Euro pro Stück'
            ].join('\n'),
            pages: [{
                pageNumber: 1,
                text: [
                    'Produkt: Boyens Lernbuchformate',
                    '10 000 Stück 14 674 Euro + 735 Euro (Transport) = 15 409 Euro / 1,54 Euro pro Stück',
                    '10 000 Stück 16 460 Euro + 1045 Euro (Transport) = 17 505 Euro / 1,75 Euro pro Stück'
                ].join('\n')
            }]
        });

        expect(res.offers.length).toBe(2);
        expect(res.offers[0].quantity).toBe(10000);
        expect(res.offers[0].manufacturingPrice).toBe(14674);
        expect(res.offers[0].quotedTotalPrice).toBe(15409);
        expect(res.offers[0].validationStatus).toBe('CONSISTENT');

        expect(res.offers[1].quantity).toBe(10000);
        expect(res.offers[1].manufacturingPrice).toBe(16460);
        expect(res.offers[1].quotedTotalPrice).toBe(17505);
        expect(res.offers[1].validationStatus).toBe('CONSISTENT');
    });

    it('calibrates Hardcover with endpapers on a brand-new printhouse without MISSING_ACTIVE_RATE_NO_SAFE_PRIOR', () => {
        const bookSpec = {
            copies: 500,
            book_width_mm: 210,
            book_height_mm: 297,
            interior_pages: 96,
            interior_print: '1/1',
            cover_print: '4/0',
            paper_type_interior: 'mc',
            paper_weight_interior: 130,
            paper_type_cover: 'mc',
            paper_weight_cover: 115,
            binding_method: 'hardcover',
            block_binding_method: 'thread sewn',
            lamination: 'gloss',
            endpapers: '0/0',
            paper_type_endpapers: 'offset',
            paper_weight_endpapers: 140,
            delivery_country: 'DE'
        };

        const reach = reachability.analyzeReachability({
            bookSpec,
            currentRatesSnapshot: {},
            targetManufacturingPrice: 1584
        });
        expect(reach.blockingCode).toBeUndefined();

        const solveRes = solver.solve({
            bookSpec,
            currentRatesSnapshot: {},
            targetManufacturingPrice: 1584
        });
        expect(solveRes.status).toBe('SUCCEEDED');
        expect(Math.abs(solveRes.enginePriceAfter - 1584)).toBeLessThan(0.5);
    });

    it('detects self-cover Saddle-Stitch (Klammerheftung) and inherits cover paper/weight/colors without lamination error', () => {
        const res = quoteDocumentInterpretationService.interpretDocument({
            documentSha256: 'sha-sstich-selfcover',
            combinedText: [
                'Produkt: Boyens Lernbuchformate',
                'Format: 148 x 210 mm',
                'Inhalt: 96 Seiten',
                'Angaben: Klammerheftung, nicht eingeschweißt, lose auf Palette',
                'Lieferadresse: Königstraße 43, Rastede, Germany',
                '500 Stück 777 Euro + 205 Euro (Transport) = 982 Euro / 1,96 Euro pro Stück',
                'Inhalt\nSilk 130 g\nInhalt\n4+4'
            ].join('\n'),
            pages: [{
                pageNumber: 1,
                text: [
                    'Produkt: Boyens Lernbuchformate',
                    'Format: 148 x 210 mm',
                    'Inhalt: 96 Seiten',
                    'Angaben: Klammerheftung, nicht eingeschweißt, lose auf Palette',
                    'Lieferadresse: Königstraße 43, Rastede, Germany',
                    '500 Stück 777 Euro + 205 Euro (Transport) = 982 Euro / 1,96 Euro pro Stück',
                    'Inhalt\nSilk 130 g\nInhalt\n4+4'
                ].join('\n')
            }]
        });

        expect(res.specification.family).toBe('SADDLE_STITCH');
        expect(res.specification.bindingMethod).toBe('saddle stitch');
        expect(res.specification.isSelfCover).toBe(true);
        expect(res.specification.coverPaper).toBe('Silk');
        expect(res.specification.coverWeightGsm).toBe(130);
        expect(res.specification.coverColors).toBe('4/4');
        expect(res.specification.lamination).toBe('none');

        // Self-cover Saddle-Stitch must NOT double-charge cover_var from previously locked Softcover rates
        const lockedRates = {
            cover_fixed_by_colours: { '4': 21.0905 },
            cover_var_per_1000_by_colours: { '4': 421.8094 },
            interior_full_colour_fixed: { '16p': 42.3444 },
            interior_full_colour_var: { '16p': 4.2814 },
            paper_price_interior_by_kilo: { mc: 0.6601 },
            paper_price_cover_by_kilo: { mc: 2.0057 }
        };
        const ssSpec = {
            copies: 500, interior_pages: 96, book_width_mm: 148, book_height_mm: 210,
            interior_print: '4/4', cover_print: '4/4', paper_type_interior: 'mc', paper_weight_interior: 130,
            paper_type_cover: 'mc', paper_weight_cover: 130, binding_method: 'saddle stitch', lamination: null, delivery_country: 'DE'
        };
        const ssSolve = solver.solve({
            bookSpec: ssSpec,
            currentRatesSnapshot: lockedRates,
            targetManufacturingPrice: 777
        });
        expect(ssSolve.status).toBe('SUCCEEDED');
        expect(Math.abs(ssSolve.enginePriceAfter - 777)).toBeLessThan(0.5);
    });

    it('parses individual logistic cost files in both CSV and PDF formats', async () => {
        const csvBuf = Buffer.from(
            'destination_country,destination_postal_zone,carrier_name,pallets,rate_per_pallet_eur,fuel_surcharge_percent\n' +
            'DE,0-9,DACHSER,1-2,89.50,8.5\n' +
            'DE,0-9,DACHSER,3-5,72.00,8.5\n' +
            'AT,*,SCHENKER,1-33,115.00,6.0\n',
            'utf8'
        );
        const csvRes = await parseFreightMatrixFile(csvBuf, 'my_freight.csv');
        expect(csvRes.format).toBe('CSV');
        expect(csvRes.matrices.length).toBe(2);
        expect(csvRes.matrices[0].destinationCountry).toBe('DE');
        expect(csvRes.matrices[0].rateTiers.tiers.length).toBe(2);
        expect(csvRes.matrices[0].rateTiers.tiers[0].ratePerPalletEur).toBe(89.5);

        const pdfBuf = buildMinimalTextPdf([
            'Individual Pallet Freight Tariff 2026',
            'DE DACHSER 1-2 pallets 92.00 EUR',
            'FR SCHENKER 1-5 pallets 145.00 EUR'
        ]);
        const pdfRes = await parseFreightMatrixFile(pdfBuf, 'my_freight.pdf');
        expect(pdfRes.format).toBe('PDF');
        expect(pdfRes.matrices.length).toBe(2);
        expect(pdfRes.matrices[0].destinationCountry).toBe('DE');
        expect(pdfRes.matrices[0].rateTiers.tiers[0].ratePerPalletEur).toBe(92);
        expect(pdfRes.matrices[1].destinationCountry).toBe('FR');
    });
});
