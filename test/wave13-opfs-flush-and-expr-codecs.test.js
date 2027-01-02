/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {readFile} from 'node:fs/promises';
import {beforeAll, describe, expect, test, vi} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {
    decodeRawTermContentTokenBinary,
    decodeRawTermContentTokenGlossaryJson,
    decodeRawTermContentTokenHeader,
    isExpressionDependentTokenGlossary,
    RAW_TERM_CONTENT_TOKEN_DICT_NAME,
} from '../ext/js/dictionary/raw-term-content.js';
import {
    parseTermBankWithWasmColumnChunks,
    setTermBankWasmModule,
} from '../ext/js/dictionary/term-bank-wasm-parser.js';
import {wrapCompressedTermContentBlock} from '../ext/js/dictionary/term-content-block-envelope.js';
import {TermContentFrameCodecWorkerOwner} from '../ext/js/dictionary/term-content-frame-codec-worker-owner.js';
import {createTermContentOptimizationCheckpoint} from '../ext/js/dictionary/term-content-optimization-controller.js';
import {TermContentOptimizationReplacement} from '../ext/js/dictionary/term-content-optimization-replacement.js';
import {openSyncImportIndexWriter} from '../ext/js/dictionary/term-record-import-index-writer.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', {fatal: true});

const GRAMMAR_ROOT = '[{"type":"structured-content","content":[{"tag":"div","content":[{"tag":"div","data":{"content":"preamble"},"content":[{"tag":"details","data":{"content":"details-entry-Grammar"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"Grammar"},{"tag":"div","data":{"content":"Grammar-content"},"content":"';
const SC_OPEN = '[{"type":"structured-content","content":[';
const BACKLINK_OPEN = '{"tag":"div","data":{"content":"backlink"},"content":[{"tag":"a","href":"https://en.wiktionary.org/wiki/';
const BACKLINK_MID = '#English","content":"Wiktionary"}," | ",{"tag":"a","href":"https://kaikki.org/dictionary/English/meaning/';
const BACKLINK_END = '.html","content":"Kaikki"}]}]}]';

/**
 * @param {string} word
 * @returns {string}
 */
function buildBacklink(word) {
    const slug = word.replaceAll(' ', '%20');
    const dir = word.length >= 2 ? `${word[0]}/${word[0]}${word[1]}/` : `${word[0]}/${word[0]}/`;
    return `${BACKLINK_OPEN}${slug}${BACKLINK_MID}${dir}${word}${BACKLINK_END}`;
}

/**
 * @param {Array<unknown[]>} rows
 * @returns {Promise<{records: Uint8Array[], uniqueIndexes: number[], chunk: import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankColumnChunk}>}
 */
async function encodeRows(rows) {
    const jsonBytes = textEncoder.encode(JSON.stringify(rows));
    /** @type {Uint8Array[]} */
    const records = [];
    /** @type {number[]} */
    const uniqueIndexes = [];
    /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankColumnChunk|null} */
    let capturedChunk = null;
    await parseTermBankWithWasmColumnChunks(
        jsonBytes,
        3,
        (chunk) => {
            capturedChunk = chunk;
            const slab = /** @type {Uint8Array} */ (chunk.contentBytesBuffer);
            const baseOffset = chunk.contentBytesBaseOffset ?? 0;
            const meta = /** @type {Uint32Array} */ (chunk.contentMetaList);
            const uniqIdx = chunk.contentUniqueIndexList;
            const useUniqMeta = chunk.contentMetaByUniqueIndex === true;
            for (let i = 0; i < chunk.rowCount; ++i) {
                const u = uniqIdx !== null ? uniqIdx[i] : i;
                uniqueIndexes.push(u);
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
    if (capturedChunk === null) { throw new Error('Expected parsed chunk'); }
    return {records, uniqueIndexes, chunk: capturedChunk};
}

/**
 * @param {number} capacity
 * @returns {{access: import('../ext/js/dictionary/term-record-import-index-writer.js').SyncAccessHandle, flushes: number, bytes: Uint8Array}}
 */
function createFlushCountingFile(capacity) {
    const storage = new Uint8Array(capacity);
    let size = 0;
    let flushes = 0;
    const access = {
        /**
         * @param {Uint8Array} view
         * @param {{at?: number}} [position]
         * @returns {number}
         */
        write(view, {at = 0} = {}) {
            storage.set(view, at);
            size = Math.max(size, at + view.byteLength);
            return view.byteLength;
        },
        /** @param {number} length */
        truncate(length) {
            storage.fill(0, Math.min(size, length), Math.max(size, length));
            size = length;
        },
        flush() { ++flushes; },
        close() {},
    };
    return {
        access,
        get flushes() { return flushes; },
        get bytes() { return storage.subarray(0, size); },
    };
}

beforeAll(async () => {
    const wasmBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
    const wasmModule = await WebAssembly.compile(wasmBytes);
    setTermBankWasmModule(wasmModule);
});

describe('Wave 13 OPFS finalize flush deduplication', () => {
    test('finalizeWithChunks calls flush once even when payload exceeds 2x periodicFlushBytes', async () => {
        const flushBytes = 1024 * 1024;
        const file = createFlushCountingFile(3 * flushBytes);
        const writer = await openSyncImportIndexWriter({async createSyncAccessHandle() { return file.access; }}, true, flushBytes, 4 * flushBytes);
        if (writer === null) { throw new Error('Expected sync writer'); }
        const body = new Uint8Array(2 * flushBytes + 123).fill(0x5a);
        await writer.finalizeWithChunks([body], false);
        expect(file.flushes).toBe(1);
        expect(Buffer.compare(file.bytes, body)).toBe(0);
    });

    test('finalizeWithChunksAndHeader calls flush once even when payload exceeds 2x periodicFlushBytes', async () => {
        const flushBytes = 1024 * 1024;
        const file = createFlushCountingFile(3 * flushBytes);
        const writer = await openSyncImportIndexWriter({async createSyncAccessHandle() { return file.access; }}, true, flushBytes, 4 * flushBytes);
        if (writer === null) { throw new Error('Expected sync writer'); }
        const body = new Uint8Array(2 * flushBytes + 123).fill(0x33);
        const header = new Uint8Array(16).fill(0x7e);
        await writer.finalizeWithChunksAndHeader([header, body], header, false);
        expect(file.flushes).toBe(1);
        expect(Buffer.compare(file.bytes.subarray(0, header.byteLength), header)).toBe(0);
        expect(Buffer.compare(file.bytes.subarray(header.byteLength), body)).toBe(0);
    });
});

describe('Wave 13 headword-relative inflection codec (0x0c)', () => {
    test('round-trips single, multi-pair repeat, literal form, UTF-8 multibyte, and keeps short 0x0c runs monotonic', async () => {
        const rows = [
            ['walked', '', 'non-lemma', 'v', 0, [['walk', ['past']]], 0, ''],
            ['carried', '', 'non-lemma', 'v', 0, [['carry', ['past']]], 0, ''],
            ['running', '', 'non-lemma', 'v', 0, [['run', ['present participle']], ['run', ['custom gerund']]], 0, ''],
            ['cafés', '', 'non-lemma', 'n', 0, [['café', ['plural']]], 0, ''],
            ['walked', '', 'non-lemma', 'v', 0, [['walk', ['past']]], 0, ''],
            ['went', '', 'non-lemma', 'v', 0, [['go', ['past']]], 0, ''],
            ['a"b', '', 'non-lemma', 'n', 0, [['a"bc', ['plural']]], 0, ''],
        ];
        const {records, uniqueIndexes} = await encodeRows(rows);
        for (let i = 0; i < rows.length; ++i) {
            const expr = String(rows[i][0]);
            const expectedGloss = JSON.stringify(rows[i][5]);
            const rec = records[i];
            const header = decodeRawTermContentTokenHeader(rec, textDecoder);
            if (header === null) { throw new Error('Expected token header'); }
            const marker = rec[header.glossaryJsonOffset];
            if (i <= 4) {
                expect(marker).toBe(0x0c);
                expect(isExpressionDependentTokenGlossary(rec, header.glossaryJsonOffset, header.glossaryJsonLength)).toBe(true);
                expect(decodeRawTermContentTokenGlossaryJson(rec, header.glossaryJsonOffset, header.glossaryJsonLength, textDecoder, '')).toBeNull();
            } else {
                expect(marker).toBe(0x0b);
                expect(isExpressionDependentTokenGlossary(rec, header.glossaryJsonOffset, header.glossaryJsonLength)).toBe(false);
            }
            const decoded = decodeRawTermContentTokenBinary(rec, textDecoder, expr);
            if (decoded === null) { throw new Error('Expected decoded token binary'); }
            expect(decoded.glossaryJson).toBe(expectedGloss);
        }
        // Duplicate short 0x0c row (index 4 matches index 0) must stay monotonic on both fallback (with 'a"b') and fused paths.
        expect(uniqueIndexes[4]).toBeGreaterThan(uniqueIndexes[0]);
        const fusedRows = rows.slice(0, 6);
        const fusedResult = await encodeRows(fusedRows);
        expect(fusedResult.uniqueIndexes[4]).toBeGreaterThan(fusedResult.uniqueIndexes[0]);
    });

    test('isolates shared-span DictionaryDatabase cache across distinct expressions for 0x0c payloads', async () => {
        const rows = [['cats', '', 'non-lemma', 'n', 0, [['cat', ['plural']]], 0, '']];
        const {records} = await encodeRows(rows);
        const raw0c = records[0];
        const db = new DictionaryDatabase();
        const readSpy = vi.spyOn(db, '_readTermEntryContentBytesDetailed').mockResolvedValue({status: 'ok', bytes: raw0c});
        const row1 = {id: 1, dictionary: 'TestDict', expression: 'cats', reading: 'cats', expressionReverse: 'stac', readingReverse: 'stac', score: 0, sequence: 0, entryContentOffset: 100, entryContentLength: raw0c.byteLength, entryContentDictName: RAW_TERM_CONTENT_TOKEN_DICT_NAME};
        const row2 = {...row1, id: 2, expression: 'dogs', reading: 'dogs', expressionReverse: 'sgod', readingReverse: 'sgod'};
        const entry1 = await db._deserializeTermRow(row1);
        const entry2 = await db._deserializeTermRow(row2);
        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(entry1.glossary).toEqual([['cat', ['plural']]]);
        expect(entry2.glossary).toEqual([['dog', ['plural']]]);
    });
});

describe('Wave 13 headword-relative WTY v2 codec (0x0e)', () => {
    test('round-trips Grammar root 0x01 0x18, short 2-char word, non-Grammar 0x02 auto backlink, and isolates adjacent different expressions', async () => {
        const sharedGloss = JSON.parse(`${SC_OPEN}{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[{"tag":"li","content":[{"tag":"div","data":{"content":"tags"},"content":[{"tag":"span","title":"n","data":{"content":"tag","category":"partOfSpeech"},"content":"n"}]},"A small domestic feline kept as a companion animal across the world."]}]},${buildBacklink('cat')}`);
        const rows = [
            [
                'go',
                'go',
                'v',
                '',
                0,
                JSON.parse(`${GRAMMAR_ROOT}go (third-person singular simple present goes, present participle going)"}]}]},{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[{"tag":"li","content":"To move from one place to another."}]}]},${buildBacklink('go')}`),
                0,
                '',
            ],
            ['cat', 'cat', 'n', '', 0, sharedGloss, 0, ''],
            ['cats', 'cats', 'n', '', 0, sharedGloss, 0, ''],
            ['cat', 'cat', 'n', '', 0, sharedGloss, 0, ''],
            ['café', 'café', 'n', '', 0, JSON.parse(`${GRAMMAR_ROOT}café"}]}]},{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[{"tag":"li","content":"A coffeehouse serving drinks."}]}]},${buildBacklink('café')}`), 0, ''],
        ];
        const {records} = await encodeRows(rows);
        // Row 0: Grammar root matching 2-char expression -> 0x0e with 0x01 0x18
        const h0 = decodeRawTermContentTokenHeader(records[0], textDecoder);
        if (h0 === null) { throw new Error('Expected h0'); }
        expect(records[0][h0.glossaryJsonOffset]).toBe(0x0e);
        expect(records[0][h0.glossaryJsonOffset + 1]).toBe(0x01);
        expect(records[0][h0.glossaryJsonOffset + 2]).toBe(0x18);
        expect(decodeRawTermContentTokenBinary(records[0], textDecoder, 'go')?.glossaryJson).toBe(JSON.stringify(rows[0][5]));

        // Row 1: non-Grammar 0x02 matching expression 'cat' backlink -> 0x0e
        const h1 = decodeRawTermContentTokenHeader(records[1], textDecoder);
        if (h1 === null) { throw new Error('Expected h1'); }
        expect(records[1][h1.glossaryJsonOffset]).toBe(0x0e);
        expect(decodeRawTermContentTokenBinary(records[1], textDecoder, 'cat')?.glossaryJson).toBe(JSON.stringify(sharedGloss));

        // Row 2: SAME raw glossary JSON but DIFFERENT expression 'cats' -> MUST NOT reuse row 1's 0x0e!
        const h2 = decodeRawTermContentTokenHeader(records[2], textDecoder);
        if (h2 === null) { throw new Error('Expected h2'); }
        expect(records[2][h2.glossaryJsonOffset]).toBe(0x08);
        expect(decodeRawTermContentTokenBinary(records[2], textDecoder, 'cats')?.glossaryJson).toBe(JSON.stringify(sharedGloss));

        // Row 3: back to expression 'cat' -> decodes identically
        expect(decodeRawTermContentTokenBinary(records[3], textDecoder, 'cat')?.glossaryJson).toBe(JSON.stringify(sharedGloss));

        // Row 4: non-ASCII expression falls back to 0x08 (expression-independent)
        const h4 = decodeRawTermContentTokenHeader(records[4], textDecoder);
        if (h4 === null) { throw new Error('Expected h4'); }
        expect(records[4][h4.glossaryJsonOffset]).toBe(0x08);
        expect(decodeRawTermContentTokenBinary(records[4], textDecoder, 'café')?.glossaryJson).toBe(JSON.stringify(rows[4][5]));
    });
});

describe('Wave 13 replacement compression level and codec timeout', () => {
    test('keeps level 19 for > 8 MiB frames with large dictionaries and sets codec operationTimeoutMs >= 90000', async () => {
        const owner = new TermContentFrameCodecWorkerOwner({
            createWorker: () => /** @type {Worker} */ (/** @type {unknown} */ ({})),
        });
        expect(owner._operationTimeoutMs).toBeGreaterThanOrEqual(90000);
        owner.close();
        for (const [byteLength, expectedLevel] of [[8 * 1024 * 1024, 19], [15 * 1024 * 1024, 19]]) {
            const canonical = new Uint8Array(byteLength);
            const dictionary = new Uint8Array(40 * 1024).fill(7);
            const staged = wrapCompressedTermContentBlock(new Uint8Array([1, 2, 3, 4]));
            const run = vi.fn(
                /**
                 * @param {{level?: number}} _req
                 * @returns {Promise<Uint8Array>}
                 */
                async (_req) => new Uint8Array(staged),
            );
            const replacement = new TermContentOptimizationReplacement({
                reader: {readFrame: vi.fn(async () => canonical)},
                createCodec: () => ({run, close: vi.fn()}),
            });
            /** @type {import('../ext/js/dictionary/term-content-optimization-controller.js').OptimizationJob} */
            const job = {
                jobId: 'j',
                dictionaryTitle: 'WTY',
                dictionaryGeneration: 'g',
                strategyVersion: 'v',
                phase: 'recompress',
                checkpointVersion: 0,
                retryAfter: null,
                checkpoint: createTermContentOptimizationCheckpoint('g:v', {dictionaryCapacity: 112 * 1024, strategy: 0, level: 3}),
            };
            /** @type {import('../ext/js/dictionary/term-content-optimization-checkpoint.js').OnlineContentFrameDescriptor} */
            const source = {
                identity: {
                    kind: 'block',
                    logicalOffset: 0,
                    recordLength: 64,
                    sourceStoredLength: 64,
                    originalCodecId: null,
                    expectedDecodedLength: byteLength,
                    originalEnvelope: 'mbc2',
                },
                physicalKey: 'k',
                storedLength: 64,
                codecId: null,
                envelope: 'mbc2',
                decodedLength: byteLength,
                decodedDigest: null,
            };
            await replacement.recompress(job, source, dictionary, {fileId: 'p', physicalOffset: 0}, new AbortController().signal);
            expect(run).toHaveBeenCalledTimes(1);
            expect(run.mock.calls[0][0].level).toBe(expectedLevel);
        }
    });
});
