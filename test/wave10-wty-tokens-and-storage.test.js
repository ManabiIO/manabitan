/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {readFile} from 'node:fs/promises';
import {beforeAll, describe, expect, test} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {wrapCompressedTermContentBlock} from '../ext/js/dictionary/term-content-block-envelope.js';
import {createTermContentOptimizationCheckpoint} from '../ext/js/dictionary/term-content-optimization-controller.js';
import {TermContentOptimizationReplacement} from '../ext/js/dictionary/term-content-optimization-replacement.js';
import {
    decodeRawTermContentTokenBinary,
    decodeRawTermContentTokenGlossaryJson,
    decodeRawTermContentTokenHeader,
} from '../ext/js/dictionary/raw-term-content.js';
import {
    parseTermBankWithWasmColumnChunks,
    setTermBankWasmModule,
} from '../ext/js/dictionary/term-bank-wasm-parser.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', {fatal: true});

const GRAMMAR_ROOT = '[{"type":"structured-content","content":[{"tag":"div","content":[{"tag":"div","data":{"content":"preamble"},"content":[{"tag":"details","data":{"content":"details-entry-Grammar"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"Grammar"},{"tag":"div","data":{"content":"Grammar-content"},"content":"';
const SC_OPEN = '[{"type":"structured-content","content":[';
const BACKLINK_OPEN = '{"tag":"div","data":{"content":"backlink"},"content":[{"tag":"a","href":"https://en.wiktionary.org/wiki/';
const BACKLINK_MID = '#English","content":"Wiktionary"}," | ",{"tag":"a","href":"https://kaikki.org/dictionary/English/meaning/';
const BACKLINK_END = '.html","content":"Kaikki"}]}]}]';

/**
 * Builds a Wiktionary backlink snippet from a word/slug.
 * @param {string} word
 * @returns {string}
 */
function buildBacklink(word) {
    const slug = word.replaceAll(' ', '%20');
    const dir = word.length >= 2 ? `${word[0]}/${word[0]}${word[1]}/` : `${word[0]}/${word[0]}/`;
    return `${BACKLINK_OPEN}${slug}${BACKLINK_MID}${dir}${word}${BACKLINK_END}`;
}

/**
 * Encodes term bank rows through the real WASM parser and returns raw token records.
 * @param {Array<unknown[]>} rows
 * @returns {Promise<Uint8Array[]>}
 */
async function encodeRows(rows) {
    const jsonBytes = textEncoder.encode(JSON.stringify(rows));
    /** @type {Uint8Array[]} */
    const records = [];
    await parseTermBankWithWasmColumnChunks(
        jsonBytes,
        3,
        (chunk) => {
            const slab = /** @type {Uint8Array} */ (chunk.contentBytesBuffer);
            const baseOffset = chunk.contentBytesBaseOffset ?? 0;
            const meta = /** @type {Uint32Array} */ (chunk.contentMetaList);
            const uniqIdx = chunk.contentUniqueIndexList;
            const useUniqMeta = chunk.contentMetaByUniqueIndex === true;
            for (let i = 0; i < chunk.rowCount; ++i) {
                const u = uniqIdx !== null ? uniqIdx[i] : i;
                const mo = (useUniqMeta ? u : i) * 4;
                const off = meta[mo];
                const len = meta[mo + 1];
                records.push(Uint8Array.from(slab.subarray(baseOffset + off, baseOffset + off + len)));
            }
        },
        2048,
        {
            computeContentHashes: true,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            emitTermByteLists: false,
            useNativeStringPlan: true,
            singleChunk: true,
            ownContentBytes: true,
            experimentalFusedSingleBank: true,
            mediaHintFastScan: false,
        },
    );
    return records;
}

/**
 * Checks whether a byte slice contains a 2-byte `0x1f` extension escape.
 * @param {Uint8Array} bytes
 * @param {number} code2
 * @returns {boolean}
 */
function hasExtByte(bytes, code2) {
    for (let i = 0; i + 1 < bytes.length; ++i) {
        if (bytes[i] === 0x1f && bytes[i + 1] === code2) { return true; }
    }
    return false;
}

beforeAll(async () => {
    const wasmBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
    const wasmModule = await WebAssembly.compile(wasmBytes);
    setTermBankWasmModule(wasmModule);
});

describe('WTY v2 (0x08) glossary token codec', () => {
    test('roundtrips Grammar root, auto backlink (normal/spaced/1-char), echoes, tags div, closings, templates, and braces', async () => {
        const glosses = [
            // Normal word with Grammar/Etymology templates, word echo, stem echo, tag pill, tags div, and 0x16 backlink
            JSON.parse(`${GRAMMAR_ROOT}dictionary (countable and uncountable, plural dictionaries, {test})"}]},{"tag":"details","data":{"content":"details-entry-Etymology"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"Etymology"},{"tag":"div","data":{"content":"Etymology-content"},"content":"From Middle English dictionarie, from Latin dictionary and dictionari."}]}]},{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[{"tag":"li","content":[{"tag":"div","content":[{"tag":"div","data":{"content":"tags"},"content":[{"tag":"span","title":"noun","data":{"content":"tag","category":"partOfSpeech"},"content":"noun"},{"tag":"span","title":"archaic","data":{"content":"tag","category":"archaism"},"content":"archaic"}]},{"tag":"div","content":["Alternative form of dictionary with dictionari {braces}"]}]}]}]}]},${buildBacklink('dictionary')}`),
            // Spaced multi-word phrase with %20 auto backlink
            JSON.parse(`${GRAMMAR_ROOT}ice cream (usually uncountable, plural ice creams)"}]}]},{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[{"tag":"li","content":[{"tag":"div","content":["A frozen dessert like ice cream"]}]}]}]},${buildBacklink('ice cream')}`),
            // 1-char word auto backlink (c/c/c directory layout)
            JSON.parse(`${GRAMMAR_ROOT}a (not comparable)"}]}]},{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[{"tag":"li","content":[{"tag":"div","content":["First letter"]}]}]}]},${buildBacklink('a')}`),
            // Non-Grammar root with 0x17 slug backlink
            JSON.parse(`${SC_OPEN}{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[{"tag":"li","content":[{"tag":"div","content":["Pertaining to testing"]}]}]},${buildBacklink('my slug')}`),
            // Closing run 0x1f 0x4c ("]},) and 0x1c ("]}]}]},) and extra-info example sentence
            JSON.parse(`${SC_OPEN}{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[{"tag":"li","content":[{"tag":"div","content":[{"tag":"div","data":{"content":"tags"},"content":[{"tag":"span","title":"slang","data":{"content":"tag","category":"register"},"content":"slang"}]},{"tag":"span","data":{"content":"bold-text"},"content":"head"},{"tag":"details","data":{"content":"details-entry-examples"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"1 example"},{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":["Example sentence."]}]}}]}]}]}]},${buildBacklink('example')}`),
        ];
        const rows = glosses.map((g, i) => [`w${i}`, '', '', '', 0, g, 0, '']);
        const records = await encodeRows(rows);
        expect(records.length).toBe(rows.length);

        for (let i = 0; i < records.length; ++i) {
            const rec = records[i];
            const hdr = decodeRawTermContentTokenHeader(rec, textDecoder);
            expect(hdr).not.toBeNull();
            const gStart = /** @type {NonNullable<typeof hdr>} */ (hdr).glossaryJsonOffset;
            const gLen = /** @type {NonNullable<typeof hdr>} */ (hdr).glossaryJsonLength;
            const gBytes = rec.subarray(gStart, gStart + gLen);
            expect(gBytes[0]).toBe(0x08);
            const decoded = decodeRawTermContentTokenBinary(rec, textDecoder);
            expect(decoded?.glossaryJson).toBe(JSON.stringify(glosses[i]));
        }

        // Confirm specific v2 tokens actually fired
        const g0 = records[0].subarray(/** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(records[0], textDecoder)).glossaryJsonOffset);
        expect(g0.includes(0x01)).toBe(true); // Grammar root
        expect(g0.includes(0x08)).toBe(true); // tags div (swapped into 1-byte 0x08)
        expect(g0.includes(0x16)).toBe(true); // auto backlink
        expect(g0.includes(0x18)).toBe(true); // word echo
        expect(g0.includes(0x19)).toBe(true); // stem echo
        expect(g0.includes(0x1d)).toBe(true); // "}]}, after Grammar-content
        expect(hasExtByte(g0, 0x40)).toBe(true); // partOfSpeech pill
        expect(hasExtByte(g0, 0x55)).toBe(true); // countable and uncountable, plural
        expect(hasExtByte(g0, 0x5c)).toBe(true); // From Middle English

        const g1 = records[1].subarray(/** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(records[1], textDecoder)).glossaryJsonOffset);
        expect(g1.includes(0x16)).toBe(true);

        const g2 = records[2].subarray(/** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(records[2], textDecoder)).glossaryJsonOffset);
        expect(g2.includes(0x16)).toBe(true);

        const g3 = records[3].subarray(/** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(records[3], textDecoder)).glossaryJsonOffset);
        expect(g3.includes(0x02)).toBe(true);
        expect(g3.includes(0x17)).toBe(true);
    });

    test('preserves category codes and resumes parsing siblings after title and category fallbacks', async () => {
        const categories = ['topic', 'partOfSpeech', 'grammar', 'register', 'archaism', 'variety', 'usage', 'morphology', 'custom'];
        const cases = [
            ...categories.map((category, index) => ({category, title: 'tag', code: 0x3f + index})),
            {category: 'topic', title: 'x'.repeat(63), code: 0x3f},
            {category: 'topic', title: 'x'.repeat(64), code: null},
            {category: 'topic', title: 'escaped "title"', code: null},
        ];
        const rows = cases.map(({category, title}, index) => {
            const span = {tag: 'span', title, data: {content: 'tag', category}, content: 'label'};
            const list = {tag: 'ol', data: {content: 'glosses'}, lang: 'en', content: [{tag: 'li', content: [span, {tag: 'img', path: 'next.png'}]}]};
            return [`word${index}`, '', '', '', 0, [{type: 'structured-content', content: [list]}], index, ''];
        });
        const records = await encodeRows(rows);
        expect(records).toHaveLength(cases.length);
        for (const [index, record] of records.entries()) {
            const header = decodeRawTermContentTokenHeader(record, textDecoder);
            if (header === null) { throw new Error('Missing token header'); }
            const bytes = record.subarray(header.glossaryJsonOffset, header.glossaryJsonOffset + header.glossaryJsonLength);
            expect(bytes[0]).toBe(0x08);
            const {code} = cases[index];
            const codes = categories.map((_, i) => 0x3f + i).filter((value) => hasExtByte(bytes, value));
            expect(codes).toEqual(code === null ? [] : [code]);
            expect(decodeRawTermContentTokenBinary(record, textDecoder)?.glossaryJson).toBe(JSON.stringify(rows[index][5]));
        }
    });

    test('non-ASCII leading characters in backlink slug stay UTF-8 safe and roundtrip identically', async () => {
        const gloss = JSON.parse(`${SC_OPEN}{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[{"tag":"li","content":[{"tag":"div","content":["Emoji entry"]}]}]},${BACKLINK_OPEN}🔑${BACKLINK_MID}🔑/🔑/🔑${BACKLINK_END}`);
        const accented = JSON.parse(`${SC_OPEN}{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[{"tag":"li","content":[{"tag":"div","content":["Accented entry"]}]}]},${BACKLINK_OPEN}élan${BACKLINK_MID}é/él/élan${BACKLINK_END}`);
        const records = await encodeRows([
            ['🔑', '', '', '', 0, gloss, 0, ''],
            ['élan', '', '', '', 0, accented, 0, ''],
        ]);
        for (let i = 0; i < 2; ++i) {
            const rec = records[i];
            const hdr = /** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(rec, textDecoder));
            const gBytes = rec.subarray(hdr.glossaryJsonOffset, hdr.glossaryJsonOffset + hdr.glossaryJsonLength);
            expect(gBytes.includes(0x17)).toBe(false);
            expect(gBytes.includes(0x16)).toBe(false);
            const expected = i === 0 ? gloss : accented;
            expect(decodeRawTermContentTokenBinary(rec, textDecoder)?.glossaryJson).toBe(JSON.stringify(expected));
        }
    });

    test('non-WTY compact structured-content stays on marker 0x05', async () => {
        const nonWty = [{
            type: 'structured-content',
            content: [
                {tag: 'div', data: {content: 'custom'}, content: 'This is a non-WTY structured content dictionary entry that should stay on 0x05.'},
            ],
        }];
        const [rec] = await encodeRows([['テスト', 'てすと', '', '', 0, nonWty, 0, '']]);
        const hdr = /** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(rec, textDecoder));
        expect(rec[hdr.glossaryJsonOffset]).not.toBe(0x08);
        expect(decodeRawTermContentTokenBinary(rec, textDecoder)?.glossaryJson).toBe(JSON.stringify(nonWty));
    });

    test('rejects malformed or truncated 0x08 streams', () => {
        const badCases = [
            new Uint8Array([0x08]),
            new Uint8Array([0x08, 0x16]), // auto backlink without Grammar root word
            new Uint8Array([0x08, 0x17]), // slug tail without preceding 0x0c
            new Uint8Array([0x08, 0x0c, 0xc3, 0xa9, 0x17]), // non-ASCII leading byte in 0x17 slug
            new Uint8Array([0x08, 0x1f]), // truncated extension escape
            new Uint8Array([0x08, 0x1f, 0x7f]), // out-of-range extension index
            new Uint8Array([0x08, 0x18]), // word echo without Grammar root word
        ];
        for (const payload of badCases) {
            expect(decodeRawTermContentTokenGlossaryJson(payload, 0, payload.byteLength, textDecoder)).toBeNull();
        }
    });
});

describe('Inflection token codec (0x0b v2)', () => {
    test('roundtrips single-pair, multi-pair repeat-lemma (0x02), new-lemma (0x01), top-63 forms, literal fallback (0x7f), and JSON escapes', async () => {
        const cases = [
            [['dictionary', ['plural']]],
            [['run', ['third-person singular present indicative simple']], ['run', ['present gerund participle and']], ['run', ['past past participle simple and']]],
            [['colour', ['alternative']], ['color', ['US']], ['colour', ['deliberate']]],
            [['weird', ['rare-custom-inflection-label']], ['weird', ['plural']], ['weird', ['another-rare-label']], ['other', ['quoted "form" \\u00e9']]],
            [['foo "bar"', ['alt-of']], ['foo "bar"', ['alternative Northumbria']], ['foo "bar"', ['second-person singular past indicative simple']]],
        ];
        const rows = cases.map((g, i) => [`inf${i}`, '', '', '', 0, g, 0, '']);
        const records = await encodeRows(rows);
        for (let i = 0; i < records.length; ++i) {
            const rec = records[i];
            const hdr = /** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(rec, textDecoder));
            const gBytes = rec.subarray(hdr.glossaryJsonOffset, hdr.glossaryJsonOffset + hdr.glossaryJsonLength);
            expect(gBytes[0]).toBe(0x0b);
            expect(decodeRawTermContentTokenBinary(rec, textDecoder)?.glossaryJson).toBe(JSON.stringify(cases[i]));
        }
        // Verify 0x02 repeat-lemma fired on case 1 and 0x7f literal form fired on case 3
        const g1Hdr = /** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(records[1], textDecoder));
        expect(records[1].subarray(g1Hdr.glossaryJsonOffset, g1Hdr.glossaryJsonOffset + g1Hdr.glossaryJsonLength).includes(0x02)).toBe(true);
        const g3Hdr = /** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(records[3], textDecoder));
        expect(records[3].subarray(g3Hdr.glossaryJsonOffset, g3Hdr.glossaryJsonOffset + g3Hdr.glossaryJsonLength).includes(0x7f)).toBe(true);
    });

    test('rejects malformed or truncated 0x0b streams', () => {
        const badCases = [
            new Uint8Array([0x0b, 0x20]), // too short
            new Uint8Array([0x0b, 0x20, 0x61, 0x02, 0x7f]), // repeat with empty literal form
            new Uint8Array([0x0b, 0x7f, 0x61, 0x62]), // missing 0x03 separator on non-repeat literal form
            new Uint8Array([0x0b, 0x60, 0x61]), // out-of-range form code
            new Uint8Array([0x0b, 0x20, 0x61, 0x01]), // trailing separator
        ];
        for (const payload of badCases) {
            expect(decodeRawTermContentTokenGlossaryJson(payload, 0, payload.byteLength, textDecoder)).toBeNull();
        }
    });
});

describe('legacy token markers backward compatibility', () => {
    test('markers 0x01 through 0x06 still decode expected prefixes', () => {
        const samples = [
            new Uint8Array([0x01, 0x01, 0x22, 0x68, 0x69, 0x22]),
            new Uint8Array([0x02, 0x01, 0x22, 0x68, 0x69, 0x22]),
            new Uint8Array([0x03, 0x03, 0x68, 0x69, 0x22]),
            new Uint8Array([0x04, 0x03, 0x68, 0x69, 0x22]),
            new Uint8Array([0x05, 0x02, 0x22, 0x68, 0x69, 0x22]),
            new Uint8Array([0x06, 0x03, 0x68, 0x69, 0x22]),
        ];
        for (const payload of samples) {
            const decoded = decodeRawTermContentTokenGlossaryJson(payload, 0, payload.byteLength, textDecoder);
            expect(typeof decoded).toBe('string');
            expect(decoded?.includes('hi')).toBe(true);
        }
    });
});

describe('SQLite freelist reclamation after terminal maintenance', () => {
    /**
     * Builds a minimal fake DictionaryDatabase instance exercising the terminal checkpoint path.
     * @param {number} freelistCount
     * @param {boolean} [failVacuum]
     * @returns {{instance: DictionaryDatabase, executed: string[]}}
     */
    function createDbHarness(freelistCount, failVacuum = false) {
        /** @type {string[]} */
        const executed = [];
        const db = {
            pointer: 1,
            exec(/** @type {string|{sql: string}} */ stmt) {
                executed.push(typeof stmt === 'string' ? stmt : stmt.sql);
                if (failVacuum && stmt === 'VACUUM') { throw new Error('Compaction unavailable'); }
            },
            selectValue(/** @type {string} */ sql) {
                if (sql === 'PRAGMA freelist_count') { return freelistCount; }
                return 0;
            },
            selectObject() {
                return {
                    dictionaryTitle: 'wty-en-en',
                    dictionaryGeneration: 'g1',
                    strategyVersion: 'v1',
                    phase: 'recompress',
                    checkpointVersion: 1,
                };
            },
        };
        const instance = Object.create(DictionaryDatabase.prototype);
        instance._sqlite3 = {capi: {sqlite3_get_autocommit: () => 1}};
        instance._textEncoder = textEncoder;
        instance._requireDb = () => db;
        instance._assertOnlineContentMutationReady = () => {};
        instance._asNumber = (/** @type {unknown} */ value, /** @type {number} */ fallback) => (typeof value === 'number' ? value : fallback);
        instance._getOnlineContentOptimizationTarget = () => ({generationId: 'g1'});
        instance.saveOnlineContentOptimizationJob = () => 2;
        instance.reserveOnlineContentStorageFile = () => {};
        instance.sealOnlineContentStorageFile = () => {};
        return {instance, executed};
    }

    test.each([false, true])('attempts WAL truncate after terminal VACUUM (failure %s)', (failVacuum) => {
        const {instance, executed} = createDbHarness(218, failVacuum);
        instance.checkpointOnlineContentOptimizationJob({
            job: {
                jobId: 'job-1',
                dictionaryTitle: 'wty-en-en',
                dictionaryGeneration: 'g1',
                strategyVersion: 'v1',
                phase: 'completed',
                cursor: {},
                checkpoint: {},
                expectedCheckpointVersion: 1,
            },
            frames: [],
        });
        expect(executed).toContain('VACUUM');
        expect(executed.indexOf('VACUUM')).toBeLessThan(executed.indexOf('PRAGMA wal_checkpoint(TRUNCATE)'));
    });

    test('skips VACUUM when freelist_count < 16 on terminal phase', () => {
        const {instance, executed} = createDbHarness(4);
        instance.checkpointOnlineContentOptimizationJob({
            job: {
                jobId: 'job-1',
                dictionaryTitle: 'wty-en-en',
                dictionaryGeneration: 'g1',
                strategyVersion: 'v1',
                phase: 'completed',
                cursor: {},
                checkpoint: {},
                expectedCheckpointVersion: 1,
            },
            frames: [],
        });
        expect(executed).not.toContain('VACUUM');
        expect(executed).toContain('PRAGMA wal_checkpoint(TRUNCATE)');
    });
});

describe('WTY v2 extra tokens (0x07, etymology 0x6a..0x74, closings 0x75..0x77)', () => {
    test('roundtrips 0x07, etymology newline-language prefixes, and extended closings', async () => {
        const etym =
            'Etymology tree\\n' +
            'Latin x\\n' +
            'Proto-Indo-European *bher-\\n' +
            'Proto-Italic *fero\\n' +
            'Latin fero\\n' +
            'Proto-Germanic *berana\\n' +
            'Proto-West Germanic *beran\\n' +
            'Proto-Hellenic *phero\\n' +
            'Ancient Greek phero\\n' +
            'Old French ber\\n' +
            'Old English beran\\n' +
            'Middle English beren\\n' +
            'English bear';
        const gloss = JSON.parse(
            `${GRAMMAR_ROOT}bear (plural bears)"}]},` +
            '{"tag":"details","data":{"content":"details-entry-Etymology"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"Etymology"},{"tag":"div","data":{"content":"Etymology-content"},"content":"' +
            `${etym}"}]}]},` +
            '{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[{"tag":"li","content":[{"tag":"div","content":[{"tag":"span","data":{"content":"bold-text"},"content":"lead"}," following text"]}]}]}]},' +
            buildBacklink('bear'),
        );
        const OL_OPEN = '[{"type":"structured-content","content":[{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[';
        const closing75 = JSON.parse(`${OL_OPEN}{"tag":"li","content":[{"tag":"div","content":[{"tag":"div","content":{"tag":"div","content":[{"tag":"span","content":"ex"}]}}]}]},{"tag":"li","content":"n"}]},${buildBacklink('bear')}`);
        const closing76 = JSON.parse(`${OL_OPEN}{"tag":"li","content":[{"tag":"div","content":[{"tag":"div","content":[{"tag":"div","content":{"tag":"div","content":[{"tag":"div","content":[{"tag":"span","content":"ex"}]}]}}]}]}]},{"tag":"li","content":"n"}]},${buildBacklink('bear')}`);
        const closing77 = JSON.parse(`${OL_OPEN}{"tag":"li","content":{"tag":"div","content":[{"tag":"div","content":[{"tag":"span","content":"x"}]}]}},{"tag":"li","content":"n"}]},${buildBacklink('bear')}`);
        const rows = [
            ['bear', '', '', '', 0, gloss, 0, ''],
            ['bear2', '', '', '', 0, closing75, 0, ''],
            ['bear3', '', '', '', 0, closing76, 0, ''],
            ['bear4', '', '', '', 0, closing77, 0, ''],
        ];
        const records = await encodeRows(rows);
        for (let i = 0; i < records.length; ++i) {
            expect(decodeRawTermContentTokenBinary(records[i], textDecoder, String(rows[i][0]))?.glossaryJson).toBe(JSON.stringify(rows[i][5]));
        }
        const h0 = /** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(records[0], textDecoder));
        const g0 = records[0].subarray(h0.glossaryJsonOffset, h0.glossaryJsonOffset + h0.glossaryJsonLength);
        expect(g0[0]).toBe(0x0e);
        expect(g0.includes(0x07)).toBe(true); // '"},\"'
        for (let code = 0x6a; code <= 0x74; ++code) {
            expect(hasExtByte(g0, code)).toBe(true);
        }
        const h1 = /** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(records[1], textDecoder));
        const g1 = records[1].subarray(h1.glossaryJsonOffset, h1.glossaryJsonOffset + h1.glossaryJsonLength);
        const h2 = /** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(records[2], textDecoder));
        const g2 = records[2].subarray(h2.glossaryJsonOffset, h2.glossaryJsonOffset + h2.glossaryJsonLength);
        const h3 = /** @type {NonNullable<ReturnType<typeof decodeRawTermContentTokenHeader>>} */ (decodeRawTermContentTokenHeader(records[3], textDecoder));
        const g3 = records[3].subarray(h3.glossaryJsonOffset, h3.glossaryJsonOffset + h3.glossaryJsonLength);
        expect(hasExtByte(g1, 0x75)).toBe(true);
        expect(hasExtByte(g2, 0x76)).toBe(true);
        expect(hasExtByte(g3, 0x77)).toBe(true);
    });
});

describe('TermContentOptimizationReplacement adaptive level', () => {
    /**
     * Runs recompress with mocked codec/reader and returns the requested compression level.
     * @param {number} frameBytes
     * @param {number} dictBytes
     * @returns {Promise<number>}
     */
    async function captureLevel(frameBytes, dictBytes) {
        const canonical = new Uint8Array(frameBytes).fill(65);
        const dictionary = new Uint8Array(dictBytes).fill(7);
        const staged = wrapCompressedTermContentBlock(new Uint8Array([1, 2, 3, 4]));
        /** @type {Array<{level?: number}>} */
        const requests = [];
        const replacement = new TermContentOptimizationReplacement({
            reader: {readFrame: async () => canonical},
            createCodec: () => ({
                run: async (req) => {
                    requests.push(req);
                    return staged;
                },
                close: () => {},
            }),
        });
        const job = {
            jobId: 'job',
            dictionaryTitle: 'Dictionary',
            dictionaryGeneration: 'gen',
            strategyVersion: 'v1',
            phase: /** @type {const} */ ('recompress'),
            checkpointVersion: 0,
            retryAfter: null,
            checkpoint: createTermContentOptimizationCheckpoint('gen:v1', {dictionaryCapacity: 16384, strategy: 2, level: 3}),
        };
        const source = {
            identity: {
                kind: /** @type {const} */ ('block'),
                logicalOffset: 0,
                recordLength: 64,
                sourceStoredLength: 64,
                originalCodecId: null,
                expectedDecodedLength: canonical.byteLength,
                originalEnvelope: /** @type {const} */ ('mbc2'),
            },
            physicalKey: 'src',
            storedLength: 64,
            codecId: null,
            envelope: /** @type {const} */ ('mbc2'),
            decodedLength: canonical.byteLength,
            decodedDigest: null,
        };
        await replacement.recompress(job, source, dictionary, {fileId: 'pack', physicalOffset: 0}, new AbortController().signal);
        return /** @type {number} */ (requests[0].level);
    }

    test('preserves level 3 for standard <= 1 MiB frames and <= 32 KiB dicts', async () => {
        expect(await captureLevel(1024, 16384)).toBe(3);
        expect(await captureLevel(1024 * 1024, 32768)).toBe(3);
    });

    test('upgrades to level 15 for > 1 MiB frames and level 19 for > 32 KiB dictionaries', async () => {
        expect(await captureLevel(1024 * 1024 + 1, 16384)).toBe(15);
        expect(await captureLevel(1024, 65536)).toBe(19);
    });
});
