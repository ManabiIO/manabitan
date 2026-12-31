/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {crc32, deflateRawSync, inflateRawSync} from 'node:zlib';
import {afterAll, beforeAll, describe, expect, test, vi} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {tryCollectStrictGlossaryImagePaths} from '../ext/js/dictionary/dictionary-image-references.js';
import {DictionaryImporter} from '../ext/js/dictionary/dictionary-importer.js';
import {DictionarySourceIntegrityError} from '../ext/js/dictionary/dictionary-source-integrity-error.js';
import {hashTermEntryContentBytesPair} from '../ext/js/dictionary/term-entry-content-hash.js';
import {hashTermKeyBytes} from '../ext/js/dictionary/term-key-hash.js';
import {prepareTermLookupIndexesFromPreinternedPlan} from '../ext/js/dictionary/term-lookup-index-preparation.js';
import {buildTermLookupFilterFromBase} from '../ext/js/dictionary/term-lookup-route.js';
import {
    copyTermLookupWriterPayload,
    encodePersistedTermLookupIndexFromPreinternedPlan,
    findExactRows,
    findPrefixRows,
    findSequenceRows,
    getNativeTermLookupEncoding,
    getPersistedTermKeyBytes,
    getPersistedTermSequence,
    hashTermLookupKeyBytes,
    inspectPersistedTermLookupSortedFcZstdJobs,
    inspectPersistedTermLookupZstdSections,
    parseChecksummedPersistedTermLookupIndex,
    parsePersistedTermLookupIndex,
    planSortedFcPairedBucketJobs,
    rebuildPersistedTermLookupIndexFromBase,
    splitPersistedTermLookupIndex,
    V9_FLAG_COMPACT_KANA_KEYS,
    V9_FLAG_DELTA_PLANES,
    V9_FLAG_DELTA_SEQUENCE_KEYS,
    V9_FLAG_OMIT_DERIVED,
    V9_FLAG_SORTED_FC_KEYS,
    V9_FLAG_ZSTD_BASE_COLUMNS,
    V9_FLAG_ZSTD_KEYS,
} from '../ext/js/dictionary/term-lookup-index.js';
import {loadNativeLookupChecks} from '../ext/js/dictionary/term-lookup-native-validation.js';
import {compressTermContentZstd, decompressTermContentZstd, initializeTermContentZstd} from '../ext/js/dictionary/zstd-term-content.js';
import {decodeRawTermContentTokenBinary, decodeRawTermContentTokenHeader} from '../ext/js/dictionary/raw-term-content.js';
import {encodePrecompressedPackedRecordFields} from '../ext/js/dictionary/term-record-packed-fields.js';
import {
    consumeLastTermBankWasmParseProfile,
    copyWasmBackedColumnChunk,
    copyWasmBackedColumnChunkForWorker,
    disposeParallelTermBankParser,
    encodePrecompressedPackedRecordFieldsNative,
    getParallelTermBankParserWorkerCount,
    inflateCompressedZipMediaBatchWasm,
    inflateCompressedTermBankSourcesWasm,
    parseTermBankWithWasmChunks,
    parseTermBankWithWasmColumnChunks,
    parseTermBankWithWasmColumnChunksParallel,
    parseTermBankWithWasmColumnChunksParallelCompressedLazy,
    parseTermBankWithWasmColumnChunksParallelDeferred,
    parseTermBankWithWasmColumnChunksParallelLazy,
    prewarmParallelTermBankParser,
    TermBankWasmResourceError,
} from '../ext/js/dictionary/term-bank-wasm-parser.js';
import {DictionaryImporterMediaLoader} from './mocks/dictionary-importer-media-loader.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const termBankParserWasmPath = path.resolve(__dirname, '../ext/lib/term-bank-parser.wasm');
const maybeTest = existsSync(termBankParserWasmPath) ? test : test.skip;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const nativeFetch = globalThis.fetch;
/** @typedef {{expression: string, reading: string, score: number, glossaryMayContainMedia?: boolean, termEntryContentHash1?: number, termEntryContentHash2?: number, termEntryContentBytes: Uint8Array, readingEqualsExpression?: boolean, readingBytes?: Uint8Array}} ParsedRow */
/** @typedef {Parameters<Parameters<typeof parseTermBankWithWasmColumnChunks>[2]>[0] & {useResolvedContentReferences?: boolean}} TermBankColumnChunk */
/** @typedef {Parameters<Parameters<typeof parseTermBankWithWasmColumnChunksParallel>[2]>[1]} TermBankParseProgress */
/** @typedef {{type: string, id?: number, [key: string]: unknown}} WorkerMessage */
/** @typedef {{addEventListener: (type: string, listener: (event: MessageEvent<unknown>) => void) => void, removeEventListener: (type: string, listener: (event: MessageEvent<unknown>) => void) => void, postMessage: (message: WorkerMessage, transfer?: Transferable[]) => void, terminate: () => void}} WorkerMock */

/**
 * @param {Map<string, Set<(event: MessageEvent<unknown>) => void>>} listenersByType
 * @param {string} type
 * @param {(event: MessageEvent<unknown>) => void} listener
 */
function addWorkerListener(listenersByType, type, listener) {
    const listeners = listenersByType.get(type) ?? new Set();
    listeners.add(listener);
    listenersByType.set(type, listeners);
}

/**
 * @param {Map<string, Set<(event: MessageEvent<unknown>) => void>>} listeners
 * @param {unknown} data
 */
function emitWorkerMessage(listeners, data) {
    for (const listener of listeners.get('message') ?? []) {
        listener(/** @type {MessageEvent<unknown>} */ ({data}));
    }
}

/**
 * @param {Map<string, Set<(event: MessageEvent<unknown>) => void>>} listeners
 * @param {number} id
 */
function emitSuccessfulWorkerResult(listeners, id) {
    emitWorkerMessage(listeners, {
        type: 'result',
        id,
        rowCount: 1,
        resultSentEpochMs: Date.now(),
        chunk: {rowCount: 1},
        profile: {chunkDispatchMs: 0},
    });
}

/**
 * @param {WorkerMessage} message
 * @returns {number}
 */
function getWorkerMessageId(message) {
    if (typeof message.id !== 'number') { throw new Error('Expected a worker message id'); }
    return message.id;
}
/** @typedef {{strings: string[], stringLengths: number[], stringHashes: number[], stringOffsets: number[], expressionIndexes: number[], readingIndexes: number[], readingEqualsExpressionList: number[]}} TermStringPlanSnapshot */

/**
 * @param {Array<unknown>} rows
 * @param {Parameters<typeof parseTermBankWithWasmChunks>[4]} [options]
 * @returns {Promise<ParsedRow[]>}
 */
async function parseRows(rows, options = {}) {
    /** @type {ParsedRow[]} */
    const parsedRows = [];
    await parseTermBankWithWasmChunks(
        textEncoder.encode(JSON.stringify(rows)),
        3,
        (chunk) => { parsedRows.push(...chunk); },
        2,
        {copyContentBytes: true, mediaHintFastScan: true, ...options},
    );
    return parsedRows;
}

/**
 * @param {string} json
 * @param {boolean} [validateGlossaryTypes]
 * @returns {Promise<ParsedRow[]>}
 */
async function parseRowsJson(json, validateGlossaryTypes = false) {
    /** @type {ParsedRow[]} */
    const parsedRows = [];
    await parseTermBankWithWasmChunks(
        textEncoder.encode(json),
        3,
        (chunk) => { parsedRows.push(...chunk); },
        2,
        {copyContentBytes: true, mediaHintFastScan: true, validateGlossaryTypes},
    );
    return parsedRows;
}

/**
 * @param {{termEntryContentBytes: Uint8Array}} row
 * @returns {string}
 */
function getContentString(row) {
    return textDecoder.decode(row.termEntryContentBytes);
}

/**
 * @param {Uint8Array} bytes
 * @returns {number[]}
 */
function getContentSignatures(bytes) {
    const read = (/** @type {number} */ offset) => (
        (bytes[offset] ?? 0) |
        ((bytes[offset + 1] ?? 0) << 8) |
        ((bytes[offset + 2] ?? 0) << 16) |
        ((bytes[offset + 3] ?? 0) << 24)
    ) >>> 0;
    const lastOffset = Math.max(0, bytes.byteLength - 4);
    return [read(0), read(Math.floor(lastOffset / 2)), read(lastOffset)];
}

/**
 * @param {Uint8Array} bytes
 * @returns {number}
 */
const hashBytes = hashTermKeyBytes;

/**
 * @param {string} json
 * @param {0|8} compressionMethod
 * @returns {{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number}}
 */
function createCompressedTermBankSource(json, compressionMethod) {
    const inflated = textEncoder.encode(json);
    const bytes = compressionMethod === 8 ? Uint8Array.from(deflateRawSync(inflated)) : Uint8Array.from(inflated);
    return {
        bytes,
        compressionMethod,
        compressedSize: bytes.byteLength,
        uncompressedSize: inflated.byteLength,
        signature: crc32(inflated) >>> 0,
    };
}

/**
 * @param {Uint8Array[]} sources
 * @param {Awaited<ReturnType<typeof inflateCompressedTermBankSourcesWasm>>|null} preloadedSource
 * @returns {Promise<{rowCount: number, expressions: string[], readings: string[], readingEqualsExpression: number[], scores: number[], sequences: number[], content: number[][], contentHash1: number[], contentHash2: number[], contentUniqueIndexes: number[]|null}|null>}
 */
async function parseColumnSnapshot(sources, preloadedSource = null) {
    /** @type {TermBankColumnChunk[]} */
    const copiedChunks = [];
    await parseTermBankWithWasmColumnChunks(
        preloadedSource === null ? sources : new Uint8Array(0),
        3,
        (chunk) => { copiedChunks.push(copyWasmBackedColumnChunk(chunk)); },
        2048,
        {
            computeContentHashes: true,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            singleChunk: true,
            ...(preloadedSource === null ? {} : {preloadedSource}),
        },
    );
    const chunk = copiedChunks.at(-1);
    if (typeof chunk === 'undefined') { return null; }
    return {
        rowCount: chunk.rowCount,
        expressions: chunk.expressionBytesList.map((bytes) => textDecoder.decode(bytes)),
        readings: chunk.readingBytesList.map((bytes) => textDecoder.decode(bytes)),
        readingEqualsExpression: [...chunk.readingEqualsExpressionList],
        scores: [...chunk.scoreList],
        sequences: [...chunk.sequenceList],
        content: chunk.contentBytesList.map((bytes) => [...bytes]),
        contentHash1: [...chunk.contentHash1List],
        contentHash2: [...chunk.contentHash2List],
        contentUniqueIndexes: chunk.contentUniqueIndexList === null ? null : [...chunk.contentUniqueIndexList],
    };
}

beforeAll(() => {
    vi.stubGlobal('fetch', async (/** @type {RequestInfo|URL} */ resource) => {
        const url = resource instanceof URL ? resource : new URL(String(resource));
        if (url.protocol === 'file:') {
            return new Response(await readFile(fileURLToPath(url)));
        }
        return await nativeFetch(resource);
    });
});

afterAll(() => {
    vi.unstubAllGlobals();
});

describe('term-bank WASM parser', () => {
    maybeTest('preserves compact singleton source bytes and normalizes other wrappers identically', async () => {
        const row = ['食べる', 'たべる', 'v1', 'v1', 5, ['to eat'], 101, 'common'];
        const compactJson = JSON.stringify([row]);
        const compactSource = createCompressedTermBankSource(compactJson, 8);
        const compact = await inflateCompressedTermBankSourcesWasm([compactSource]);
        const compactBytes = Uint8Array.from(new Uint8Array(compact.wasm.memory.buffer, compact.jsonPtr, compact.jsonLength));
        expect(textDecoder.decode(compactBytes)).toBe(compactJson);
        expect(await parseColumnSnapshot([], compact)).toEqual(await parseColumnSnapshot([textEncoder.encode(compactJson)]));

        for (const json of [` ${compactJson}`, `${compactJson} `, '[]']) {
            const source = createCompressedTermBankSource(json, 8);
            const result = await inflateCompressedTermBankSourcesWasm([source]);
            const actual = new Uint8Array(result.wasm.memory.buffer, result.jsonPtr, result.jsonLength);
            expect(actual[0]).toBe('['.charCodeAt(0));
            expect(textDecoder.decode(actual)).toBe(json.trim());
            expect(await parseColumnSnapshot([], result)).toEqual(await parseColumnSnapshot([textEncoder.encode(json)]));
        }
    });

    maybeTest('preserves canonical source rows across duplicate distributions and chunk boundaries', async () => {
        for (const uniqueCount of [1, 7, 101]) {
            const rows = Array.from({length: 101}, (_, i) => [
                'entry-' + i,
                '',
                '',
                '',
                i,
                ['definition-' + (i % uniqueCount)],
                i,
                '',
            ]);
            for (const skipFused of [false, true]) {
                let seen = 0;
                await parseTermBankWithWasmColumnChunks([
                    textEncoder.encode(JSON.stringify(rows.slice(0, 50))),
                    textEncoder.encode(JSON.stringify(rows.slice(50))),
                ], 3, (chunk) => {
                    if (chunk.contentDedupPlan === null || chunk.contentUniqueIndexList === null) {
                        throw new Error('Expected native dedupe projection');
                    }
                    expect([...chunk.contentDedupPlan.uniqueRowIndexes]).toEqual(
                        Array.from({length: uniqueCount}, (_, i) => i),
                    );
                    expect([...chunk.contentUniqueIndexList]).toEqual(
                        Array.from({length: chunk.rowCount}, (_, i) => (seen + i) % uniqueCount),
                    );
                    seen += chunk.rowCount;
                }, 13, {
                    emitContentSlab: true,
                    emitTokenBinaryContent: true,
                    experimentalSkipFusedParse: skipFused,
                });
                expect(seen).toBe(rows.length);
            }
        }
    });

    maybeTest('inflates and preserves mixed raw ZIP term-bank boundaries with exact sizes', async () => {
        const texts = [
            ' \n [["a","", "", "", 1, ["one"], 10, ""]] \r',
            '\t[]\n',
            '[["b","び", "tag", "v1", -2, [{"type":"text","text":"two"}], 11, "common"]]',
        ];
        const sources = texts.map((text, i) => createCompressedTermBankSource(text, i === 1 ? 0 : 8));
        const preloaded = await inflateCompressedTermBankSourcesWasm(sources);
        const joined = new Uint8Array(preloaded.wasm.memory.buffer, preloaded.jsonPtr, preloaded.jsonLength);

        expect(textDecoder.decode(joined)).toBe(texts.join(''));
        expect(preloaded.bankSpanCount).toBe(sources.length);
        expect([...new Uint32Array(preloaded.wasm.memory.buffer, preloaded.bankSpansPtr, sources.length * 2)]).toEqual([
            0,
            textEncoder.encode(texts[0]).length,
            textEncoder.encode(texts[0]).length,
            textEncoder.encode(texts[1]).length,
            textEncoder.encode(texts.slice(0, 2).join('')).length,
            textEncoder.encode(texts[2]).length,
        ]);
    });

    maybeTest.each([[2000, 0, 10000], [2600, 1, 40000]])(
        'sizes structured banks with %i rows and reports %i fused fallbacks',
        async (rowsPerBank, expectedFallbacks, expectedCapacity) => {
            const glossary = '[{"type": "structured-content", "content": {"tag": "div", "content": "' + 'x'.repeat(600) + '"}}]';
            const sources = Array.from({length: 4}, (_, bank) => {
                const rows = Array.from({length: rowsPerBank}, (_, row) => {
                    const sequence = bank * rowsPerBank + row + 1;
                    return `["term-${sequence}", "", "", "", -3, ${glossary}, ${sequence}, ""]`;
                });
                return createCompressedTermBankSource(`[${rows.join(', ')}]`, 8);
            });
            const preloadedSource = await inflateCompressedTermBankSourcesWasm(sources);
            let seen = 0;
            let scoreSum = 0;
            let sequenceSum = 0;
            await parseTermBankWithWasmColumnChunks(new Uint8Array(0), 3, (chunk) => {
                seen += chunk.rowCount;
                for (const score of chunk.scoreList) { scoreSum += score; }
                for (const sequence of chunk.sequenceList) { sequenceSum += sequence; }
            }, 8192, {emitContentSlab: true, emitTokenBinaryContent: true, validateGlossaryTypes: true, preloadedSource});

            const rows = 4 * rowsPerBank;
            expect(seen).toBe(rows);
            expect(scoreSum).toBe(-3 * rows);
            expect(sequenceSum).toBe(rows * (rows + 1) / 2);
            const profile = consumeLastTermBankWasmParseProfile();
            expect(profile?.fusedParseAttempts).toBe(1);
            expect(profile?.fusedParseFallbacks ?? 0).toBe(expectedFallbacks);
            expect(profile?.metaCapacity).toBe(expectedCapacity);
        },
    );

    maybeTest('inflates binary ZIP media with exact lengths and CRCs', async () => {
        const media = [
            createCompressedTermBankSource('PNG\u0000image bytes', 8),
            createCompressedTermBankSource('stored media payload', 0),
        ];
        const expected = media.map((source) => {
            return source.compressionMethod === 8 ?
                Uint8Array.from(inflateRawSync(source.bytes)) :
                source.bytes;
        });

        const result = await inflateCompressedZipMediaBatchWasm(media);

        expect(result.sources).toEqual(expected);
        expect(result.compressedBytes).toBe(media.reduce((sum, source) => sum + source.compressedSize, 0));
        expect(result.uncompressedBytes).toBe(expected.reduce((sum, bytes) => sum + bytes.byteLength, 0));
        result.sources[0].fill(0);
        expect(result.sources[1]).toEqual(expected[1]);
    });

    maybeTest('keeps empty and nonempty media bytes owned across later WASM calls', async () => {
        const sources = [
            createCompressedTermBankSource('', 0),
            createCompressedTermBankSource('', 8),
            createCompressedTermBankSource('first image bytes', 8),
        ];
        const first = await inflateCompressedZipMediaBatchWasm(sources);
        await inflateCompressedZipMediaBatchWasm([createCompressedTermBankSource('replacement bytes', 8)]);
        expect(first.sources.map((bytes) => textDecoder.decode(bytes))).toEqual(['', '', 'first image bytes']);
        for (const bytes of first.sources) {
            expect(bytes.buffer).toBeInstanceOf(ArrayBuffer);
            expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
        }
    });

    maybeTest('bounds metadata allocation even when every media entry is empty', async () => {
        const empty = createCompressedTermBankSource('', 0);
        const result = await inflateCompressedZipMediaBatchWasm(Array.from({length: 1024}, () => empty));
        expect(result.sources).toHaveLength(1024);
        await expect(inflateCompressedZipMediaBatchWasm(Array.from({length: 1025}, () => empty))).rejects.toThrow('source count budget');
    });

    maybeTest.each([
        {
            name: 'CRC mismatch',
            mutate: (/** @type {ReturnType<typeof createCompressedTermBankSource>} */ source) => ({...source, signature: (source.signature + 1) >>> 0}),
            message: 'CRC32',
        },
        {
            name: 'uncompressed-size mismatch',
            mutate: (/** @type {ReturnType<typeof createCompressedTermBankSource>} */ source) => ({...source, uncompressedSize: source.uncompressedSize + 1}),
            message: 'size does not match',
        },
        {
            name: 'truncated DEFLATE stream',
            mutate: (/** @type {ReturnType<typeof createCompressedTermBankSource>} */ source) => ({...source, bytes: source.bytes.slice(0, -2), compressedSize: source.compressedSize - 2}),
            message: 'DEFLATE decoding failed',
        },
        {
            name: 'trailing DEFLATE bytes',
            mutate: (/** @type {ReturnType<typeof createCompressedTermBankSource>} */ source) => {
                const bytes = new Uint8Array(source.bytes.byteLength + 1);
                bytes.set(source.bytes);
                bytes[bytes.length - 1] = 0xaa;
                return {...source, bytes, compressedSize: bytes.byteLength};
            },
            message: 'trailing bytes',
        },
    ])('rejects batched media with $name', async ({mutate, message}) => {
        const source = createCompressedTermBankSource('binary image payload', 8);
        await expect(inflateCompressedZipMediaBatchWasm([mutate(source)])).rejects.toMatchObject({
            name: 'DictionarySourceIntegrityError', message: expect.stringContaining(message),
        });
    });

    maybeTest('matches ordinary inflated parsing across every emitted column', async () => {
        const jsonSources = [
            JSON.stringify([
                ['食べる', 'たべる', 'v1', 'v1', 5, ['to eat'], 101, 'common'],
                ['同じ', '', '', '', 2, ['duplicate'], 102, ''],
            ]),
            '[]',
            JSON.stringify([
                ['同じ', '', '', '', 2, ['duplicate'], 102, ''],
                ['画像', 'がぞう', '', '', -1, [{type: 'image', path: 'image.png'}], 103, ''],
            ]),
        ];
        const inflated = jsonSources.map((json) => textEncoder.encode(json));
        const compressed = jsonSources.map((json, index) => createCompressedTermBankSource(json, index === 1 ? 0 : 8));
        const expected = await parseColumnSnapshot(inflated);
        const preloaded = await inflateCompressedTermBankSourcesWasm(compressed);
        const actual = await parseColumnSnapshot([], preloaded);

        expect(actual).toEqual(expected);
    });

    maybeTest.each([
        ['expression', '[123,"","","",0,["x"],1,""]'],
        ['reading', '["x",123,"","",0,["x"],1,""]'],
        ['definition tags', '["x","",123,"",0,["x"],1,""]'],
        ['rules', '["x","","",123,0,["x"],1,""]'],
        ['term tags', '["x","","","",0,["x"],1,123]'],
    ])('rejects a non-string $0 field before row materialization', async (_field, rowJson) => {
        await expect(parseRowsJson(`[${rowJson}]`)).rejects.toThrow();
    });

    maybeTest.each([
        {
            name: 'CRC mismatch',
            mutate: (/** @type {ReturnType<typeof createCompressedTermBankSource>} */ source) => ({...source, signature: (source.signature + 1) >>> 0}),
            message: 'CRC32',
        },
        {
            name: 'uncompressed size mismatch',
            mutate: (/** @type {ReturnType<typeof createCompressedTermBankSource>} */ source) => ({...source, uncompressedSize: source.uncompressedSize + 1}),
            message: 'size does not match',
        },
        {
            name: 'truncated DEFLATE stream',
            mutate: (/** @type {ReturnType<typeof createCompressedTermBankSource>} */ source) => ({...source, bytes: source.bytes.slice(0, -2), compressedSize: source.compressedSize - 2}),
            message: 'DEFLATE decoding failed',
        },
        {
            name: 'DEFLATE stream with trailing bytes',
            mutate: (/** @type {ReturnType<typeof createCompressedTermBankSource>} */ source) => {
                const bytes = new Uint8Array(source.bytes.byteLength + 2);
                bytes.set(source.bytes);
                bytes.set([0xde, 0xad], source.bytes.byteLength);
                return {...source, bytes, compressedSize: bytes.byteLength};
            },
            message: 'trailing bytes',
        },
    ])('rejects a $name', async ({mutate, message}) => {
        const source = createCompressedTermBankSource('[["a","","","",0,["x"],1,""]]', 8);
        await expect(inflateCompressedTermBankSourcesWasm([mutate(source)])).rejects.toMatchObject({
            name: 'DictionarySourceIntegrityError', message: expect.stringContaining(message),
        });
    });

    maybeTest('rejects inflated JSON which is not an array', async () => {
        const source = createCompressedTermBankSource('{"term":"a"}', 8);
        await expect(inflateCompressedTermBankSourcesWasm([source])).rejects.toThrow('not a JSON array');
    });

    test('copies every WASM-backed column before a parser heap can be reused', () => {
        const heap = new Uint8Array(512);
        const expressionBytesList = [heap.subarray(8, 11), heap.subarray(12, 15)];
        const readingBytesList = [heap.subarray(16, 19), heap.subarray(20, 23)];
        expressionBytesList[0].set([1, 2, 3]);
        expressionBytesList[1].set([4, 5, 6]);
        readingBytesList[0].set([7, 8, 9]);
        readingBytesList[1].set([10, 11, 12]);
        const readingEqualsExpressionList = new Uint8Array(heap.buffer, 24, 2);
        readingEqualsExpressionList.set([0, 1]);
        const scoreList = new Int32Array(heap.buffer, 28, 2);
        scoreList.set([-4, 8]);
        const sequenceList = new Int32Array(heap.buffer, 36, 2);
        sequenceList.set([100, 200]);
        const contentHash1List = new Uint32Array(heap.buffer, 44, 2);
        contentHash1List.set([101, 102]);
        const contentHash2List = new Uint32Array(heap.buffer, 52, 2);
        contentHash2List.set([201, 202]);
        const contentMetaList = new Uint32Array(heap.buffer, 60, 8);
        contentMetaList.set([0, 3, 101, 201, 3, 2, 102, 202]);
        const contentUniqueIndexList = new Uint32Array(heap.buffer, 92, 2);
        contentUniqueIndexList.set([0, 1]);
        const stringLengths = new Uint16Array(heap.buffer, 100, 2);
        stringLengths.set([3, 3]);
        const stringOffsets = new Uint32Array(heap.buffer, 104, 2);
        stringOffsets.set([0, 3]);
        const stringHashes = new Uint32Array(heap.buffer, 112, 2);
        stringHashes.set([301, 302]);
        const stringsBuffer = heap.subarray(120, 126);
        stringsBuffer.set([13, 14, 15, 16, 17, 18]);
        const expressionIndexes = new Uint32Array(heap.buffer, 128, 2);
        expressionIndexes.set([0, 1]);
        const readingIndexes = new Uint32Array(heap.buffer, 136, 2);
        readingIndexes.set([1, 0]);
        heap.set([31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42], 160);
        heap.set([21, 22, 23, 24, 25], 256);

        const copy = copyWasmBackedColumnChunk({
            rowCount: 2,
            expressionBytesList,
            readingBytesList,
            readingEqualsExpressionList,
            scoreList,
            sequenceList,
            contentBytesList: [heap.subarray(256, 259), heap.subarray(259, 261)],
            contentHash1List,
            contentHash2List,
            contentBytesBuffer: heap,
            contentBytesBaseOffset: 256,
            contentMetaList,
            contentUniqueIndexList,
            contentDedupPlan: null,
            termRecordPreinternedPlan: {
                stringLengths,
                stringOffsets,
                stringHashes,
                stringsBuffer,
                expressionIndexes,
                readingIndexes,
            },
            mediaRows: [{
                index: 1,
                row: {
                    expression: '',
                    reading: '',
                    expressionBytes: heap.subarray(160, 163),
                    readingBytes: heap.subarray(163, 166),
                    readingEqualsExpression: false,
                    definitionTags: '',
                    rules: '',
                    score: 0,
                    glossaryJson: '[]',
                    glossaryJsonBytes: heap.subarray(166, 169),
                    glossaryMayContainMedia: true,
                    sequence: null,
                    termTags: '',
                    termEntryContentBytes: heap.subarray(169, 172),
                },
            }],
        }, true);

        heap.fill(0);
        if (!(copy.contentBytesBuffer instanceof Uint8Array) || !(copy.contentMetaList instanceof Uint32Array) || !(copy.contentUniqueIndexList instanceof Uint32Array)) {
            throw new Error('Expected copied content metadata');
        }
        const {stringOffsets: copiedStringOffsets, stringHashes: copiedStringHashes} = copy.termRecordPreinternedPlan;
        if (!(copiedStringOffsets instanceof Uint32Array) || !(copiedStringHashes instanceof Uint32Array)) {
            throw new Error('Expected copied string metadata');
        }
        const mediaRow = copy.mediaRows[0];
        if (typeof mediaRow === 'undefined' || !(mediaRow.row.expressionBytes instanceof Uint8Array) || !(mediaRow.row.readingBytes instanceof Uint8Array) || !(mediaRow.row.glossaryJsonBytes instanceof Uint8Array)) {
            throw new Error('Expected copied media metadata');
        }
        const mediaContentBytes = mediaRow.row.termEntryContentBytes;
        expect(copy.contentBytesBuffer.buffer).toBeInstanceOf(SharedArrayBuffer);
        expect(copy.expressionBytesList.map((value) => [...value])).toStrictEqual([[1, 2, 3], [4, 5, 6]]);
        expect(copy.readingBytesList.map((value) => [...value])).toStrictEqual([[7, 8, 9], [10, 11, 12]]);
        expect([...copy.readingEqualsExpressionList]).toStrictEqual([0, 1]);
        expect([...copy.scoreList]).toStrictEqual([-4, 8]);
        expect([...copy.sequenceList]).toStrictEqual([100, 200]);
        expect(copy.contentBytesList.map((value) => [...value])).toStrictEqual([[21, 22, 23], [24, 25]]);
        expect([...copy.contentHash1List]).toStrictEqual([101, 102]);
        expect([...copy.contentHash2List]).toStrictEqual([201, 202]);
        expect([...copy.contentBytesBuffer]).toStrictEqual([21, 22, 23, 24, 25]);
        expect([...copy.contentMetaList]).toStrictEqual([0, 3, 101, 201, 3, 2, 102, 202]);
        expect([...copy.contentUniqueIndexList]).toStrictEqual([0, 1]);
        expect([...copy.termRecordPreinternedPlan.stringLengths]).toStrictEqual([3, 3]);
        expect([...copiedStringOffsets]).toStrictEqual([0, 3]);
        expect([...copiedStringHashes]).toStrictEqual([301, 302]);
        expect([...copy.termRecordPreinternedPlan.stringsBuffer]).toStrictEqual([13, 14, 15, 16, 17, 18]);
        expect([...copy.termRecordPreinternedPlan.expressionIndexes]).toStrictEqual([0, 1]);
        expect([...copy.termRecordPreinternedPlan.readingIndexes]).toStrictEqual([1, 0]);
        expect(copy.mediaRows).toHaveLength(1);
        expect([...mediaRow.row.expressionBytes]).toStrictEqual([31, 32, 33]);
        expect([...mediaRow.row.readingBytes]).toStrictEqual([34, 35, 36]);
        expect([...mediaRow.row.glossaryJsonBytes]).toStrictEqual([37, 38, 39]);
        expect([...mediaContentBytes]).toStrictEqual([40, 41, 42]);
    });

    test('borrows an exact shared content span while copying mutable metadata', () => {
        const heap = new Uint8Array(new SharedArrayBuffer(128));
        heap.set([1, 2, 3, 4], 64);
        const contentMetaList = new Uint32Array(heap.buffer, 8, 8);
        contentMetaList.set([0, 2, 11, 12, 2, 2, 13, 14]);
        const result = copyWasmBackedColumnChunk({
            rowCount: 2,
            expressionBytesList: [],
            readingBytesList: [],
            readingEqualsExpressionList: new Uint8Array(2),
            scoreList: new Int32Array(2),
            sequenceList: new Int32Array(2),
            contentBytesList: [],
            contentHash1List: new Uint32Array(0),
            contentHash2List: new Uint32Array(0),
            contentBytesBuffer: heap,
            contentBytesBaseOffset: 64,
            contentMetaList,
            contentUniqueIndexList: new Uint32Array([0, 1]),
            contentDedupPlan: null,
            termRecordPreinternedPlan: {
                stringLengths: new Uint16Array(0),
                stringOffsets: new Uint32Array(0),
                stringHashes: new Uint32Array(0),
                stringsBuffer: new Uint8Array(0),
                expressionIndexes: new Uint32Array(2),
                readingIndexes: new Uint32Array(2),
            },
            mediaRows: [],
        }, true);

        expect(result.contentBytesBuffer?.buffer).toBe(heap.buffer);
        expect(result.contentBytesBuffer?.byteOffset).toBe(64);
        if (!(result.contentBytesBuffer instanceof Uint8Array)) { throw new Error('Expected borrowed content buffer'); }
        expect([...result.contentBytesBuffer]).toStrictEqual([1, 2, 3, 4]);
        expect(result.contentMetaList?.buffer).not.toBe(heap.buffer);
    });

    maybeTest('uses the native slab extent for a complete group and row extents for partial chunks', async () => {
        const bank = (/** @type {string} */ glossary) => textEncoder.encode(JSON.stringify([
            ['語', 'ご', '', '', 0, [glossary], 1, ''],
        ]));
        // The final row repeats the first definition; the last new payload
        // belongs to an earlier row.
        const sources = [bank('short'), bank('longer definition'), bank('short')];
        const options = {emitContentSlab: true, emitTokenBinaryContent: true};
        /** @type {number[]} */
        const chunkLengths = [];
        await parseTermBankWithWasmColumnChunks(sources, 3, (chunk) => {
            if (chunk.contentMetaList === undefined) { throw new Error('Missing slab metadata'); }
            let extent = 0;
            for (let i = 0; i < chunk.contentMetaList.length; i += 4) {
                extent = Math.max(extent, chunk.contentMetaList[i] + chunk.contentMetaList[i + 1]);
            }
            expect(chunk.contentBytesLength).toBe(extent);
            const useRowExtents = {...chunk, contentBytesLength: undefined};
            expect(copyWasmBackedColumnChunk(chunk).contentBytesBuffer).toEqual(
                copyWasmBackedColumnChunk(useRowExtents).contentBytesBuffer,
            );
        }, 16, options);
        await parseTermBankWithWasmColumnChunks(sources, 3, (chunk) => {
            expect(chunk.contentBytesLength).toBeUndefined();
            const copied = copyWasmBackedColumnChunk(chunk).contentBytesBuffer;
            if (copied === undefined) { throw new Error('Missing copied slab'); }
            chunkLengths.push(copied.byteLength);
        }, 1, options);
        expect(chunkLengths).toHaveLength(3);
        expect(chunkLengths[0]).toBe(chunkLengths[2]);
        expect(chunkLengths[0]).toBeLessThan(chunkLengths[1]);
    });

    test('owns record metadata while borrowing only the explicitly fenced content slab', () => {
        const heap = new Uint8Array(new SharedArrayBuffer(256));
        heap.set([1, 2, 3, 4], 192);
        const contentMetaList = new Uint32Array(heap.buffer, 8, 8);
        contentMetaList.set([0, 2, 11, 12, 2, 2, 13, 14]);
        const readingEqualsExpressionList = new Uint8Array(heap.buffer, 48, 2);
        const scoreList = new Int32Array(heap.buffer, 52, 2);
        const sequenceList = new Int32Array(heap.buffer, 60, 2);
        const contentUniqueIndexList = new Uint32Array(heap.buffer, 68, 2);
        const stringLengths = new Uint16Array(heap.buffer, 76, 2);
        const stringOffsets = new Uint32Array(heap.buffer, 80, 2);
        const stringHashes = new Uint32Array(heap.buffer, 88, 2);
        const stringsBuffer = heap.subarray(96, 100);
        const expressionIndexes = new Uint32Array(heap.buffer, 100, 2);
        const readingIndexes = new Uint32Array(heap.buffer, 108, 2);
        readingEqualsExpressionList.set([0, 1]);
        scoreList.set([-123456789, 987654321]);
        sequenceList.set([101, -1]);
        contentUniqueIndexList.set([7, 8]);
        stringLengths.set([1, 3]);
        stringOffsets.set([0, 1]);
        stringHashes.set([0x11223344, 0xaabbccdd]);
        stringsBuffer.set([10, 20, 30, 40]);
        expressionIndexes.set([0, 1]);
        readingIndexes.set([1, 0]);
        const result = copyWasmBackedColumnChunk({
            rowCount: 2,
            expressionBytesList: [],
            readingBytesList: [],
            readingEqualsExpressionList,
            scoreList,
            sequenceList,
            contentBytesList: [],
            contentHash1List: new Uint32Array(0),
            contentHash2List: new Uint32Array(0),
            contentBytesBuffer: heap,
            contentBytesBaseOffset: 192,
            contentMetaList,
            contentUniqueIndexList,
            contentDedupPlan: null,
            termRecordPreinternedPlan: {
                stringLengths,
                stringOffsets,
                stringHashes,
                stringsBuffer,
                expressionIndexes,
                readingIndexes,
            },
            mediaRows: [],
        }, true);

        for (const view of [
            result.contentMetaList,
            result.readingEqualsExpressionList,
            result.scoreList,
            result.sequenceList,
            result.contentUniqueIndexList,
            result.termRecordPreinternedPlan.stringLengths,
            result.termRecordPreinternedPlan.stringOffsets,
            result.termRecordPreinternedPlan.stringHashes,
            result.termRecordPreinternedPlan.stringsBuffer,
            result.termRecordPreinternedPlan.expressionIndexes,
            result.termRecordPreinternedPlan.readingIndexes,
        ]) {
            expect(view?.buffer).not.toBe(heap.buffer);
        }
        heap.fill(0xff);
        if (!(result.contentBytesBuffer instanceof Uint8Array) || !(result.contentMetaList instanceof Uint32Array) || !(result.contentUniqueIndexList instanceof Uint32Array)) {
            throw new Error('Expected copied content metadata');
        }
        const copiedPlan = result.termRecordPreinternedPlan;
        if (!(copiedPlan.stringOffsets instanceof Uint32Array) || !(copiedPlan.stringHashes instanceof Uint32Array)) { throw new Error('Expected copied string metadata'); }
        expect([...result.contentBytesBuffer]).toStrictEqual([255, 255, 255, 255]);
        expect([...result.contentMetaList]).toStrictEqual([0, 2, 11, 12, 2, 2, 13, 14]);
        expect([...result.readingEqualsExpressionList]).toStrictEqual([0, 1]);
        expect([...result.scoreList]).toStrictEqual([-123456789, 987654321]);
        expect([...result.sequenceList]).toStrictEqual([101, -1]);
        expect([...result.contentUniqueIndexList]).toStrictEqual([7, 8]);
        expect([...result.termRecordPreinternedPlan.stringLengths]).toStrictEqual([1, 3]);
        expect([...copiedPlan.stringOffsets]).toStrictEqual([0, 1]);
        expect([...copiedPlan.stringHashes]).toStrictEqual([0x11223344, 0xaabbccdd]);
        expect([...result.termRecordPreinternedPlan.stringsBuffer]).toStrictEqual([10, 20, 30, 40]);
        expect([...result.termRecordPreinternedPlan.expressionIndexes]).toStrictEqual([0, 1]);
        expect([...result.termRecordPreinternedPlan.readingIndexes]).toStrictEqual([1, 0]);
    });

    test('copies fenced metadata from an unrelated shared buffer', () => {
        const contentHeap = new Uint8Array(new SharedArrayBuffer(128));
        contentHeap.set([1, 2, 3, 4], 96);
        const metadataHeap = new Uint8Array(new SharedArrayBuffer(128));
        const contentMetaList = new Uint32Array(metadataHeap.buffer, 8, 8);
        contentMetaList.set([0, 2, 11, 12, 2, 2, 13, 14]);
        const readingEqualsExpressionList = new Uint8Array(metadataHeap.buffer, 48, 2);
        readingEqualsExpressionList.set([0, 1]);
        const result = copyWasmBackedColumnChunk({
            rowCount: 2,
            expressionBytesList: [],
            readingBytesList: [],
            readingEqualsExpressionList,
            scoreList: new Int32Array(metadataHeap.buffer, 52, 2),
            sequenceList: new Int32Array(metadataHeap.buffer, 60, 2),
            contentBytesList: [],
            contentHash1List: new Uint32Array(0),
            contentHash2List: new Uint32Array(0),
            contentBytesBuffer: contentHeap,
            contentBytesBaseOffset: 96,
            contentMetaList,
            contentUniqueIndexList: new Uint32Array(metadataHeap.buffer, 68, 2),
            contentDedupPlan: null,
            termRecordPreinternedPlan: {
                stringLengths: new Uint16Array(metadataHeap.buffer, 76, 2),
                stringOffsets: new Uint32Array(metadataHeap.buffer, 80, 2),
                stringHashes: new Uint32Array(metadataHeap.buffer, 88, 2),
                stringsBuffer: metadataHeap.subarray(96, 100),
                expressionIndexes: new Uint32Array(metadataHeap.buffer, 100, 2),
                readingIndexes: new Uint32Array(metadataHeap.buffer, 108, 2),
            },
            mediaRows: [],
        }, true);

        expect(result.contentBytesBuffer?.buffer).toBe(contentHeap.buffer);
        for (const view of [
            result.contentMetaList,
            result.readingEqualsExpressionList,
            result.scoreList,
            result.sequenceList,
            result.contentUniqueIndexList,
            result.termRecordPreinternedPlan.stringLengths,
            result.termRecordPreinternedPlan.stringOffsets,
            result.termRecordPreinternedPlan.stringHashes,
            result.termRecordPreinternedPlan.stringsBuffer,
            result.termRecordPreinternedPlan.expressionIndexes,
            result.termRecordPreinternedPlan.readingIndexes,
        ]) {
            expect(view?.buffer).not.toBe(metadataHeap.buffer);
        }
        contentMetaList[0] = 1;
        readingEqualsExpressionList[0] = 1;
        expect(result.contentMetaList?.[0]).toBe(0);
        expect(result.readingEqualsExpressionList[0]).toBe(0);
    });

    test.each([
        [{hardwareConcurrency: 12, deviceMemory: 8}, 10],
        [{hardwareConcurrency: 12, deviceMemory: 4}, 2],
        [{hardwareConcurrency: 4, deviceMemory: 8}, 4],
        [{}, 2],
    ])('selects parser worker count from browser capability: %j', (navigatorValue, expected) => {
        const originalNavigator = globalThis.navigator;
        try {
            vi.stubGlobal('navigator', navigatorValue);
            expect(getParallelTermBankParserWorkerCount()).toBe(expected);
        } finally {
            vi.stubGlobal('navigator', originalNavigator);
        }
    });

    maybeTest('deduplicates concurrent parallel parser prewarm calls', async () => {
        const workerCount = getParallelTermBankParserWorkerCount();
        let constructionCount = 0;
        let terminateCount = 0;
        let warmups = 0;
        /** @implements {WorkerMock} */
        class ReadyWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
                ++constructionCount;
            }

            /**
             * @param {string} type
             * @param {(event: MessageEvent<unknown>) => void} listener
             */
            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            /**
             * @param {string} type
             * @param {(event: MessageEvent<unknown>) => void} listener
             */
            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            /** @param {{type: string, id?: number}} message */
            postMessage(/** @type {WorkerMessage} */ message) {
                if (message.type === 'warm-first-import') { ++warmups; }
                if (message.type !== 'initialize') { return; }
                queueMicrotask(() => emitWorkerMessage(this.listeners, {type: 'ready'}));
            }

            terminate() { ++terminateCount; }
        }

        vi.stubGlobal('Worker', ReadyWorker);
        try {
            await expect(Promise.all([
                prewarmParallelTermBankParser({}, {firstImport: true}),
                prewarmParallelTermBankParser({}, {firstImport: true}),
                prewarmParallelTermBankParser(),
            ])).resolves.toStrictEqual([true, true, true]);
            expect(constructionCount).toBe(workerCount);
            await vi.waitFor(() => expect(warmups).toBe(Math.min(10, workerCount)));
            await disposeParallelTermBankParser();
            expect(terminateCount).toBe(workerCount);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('does not recreate a prewarm generation ordered before a later disposal', async () => {
        const workerCount = getParallelTermBankParserWorkerCount();
        let constructionCount = 0;
        let terminateCount = 0;
        /** @type {(value?: void|PromiseLike<void>) => void} */
        let markInitialWorkersCreated = () => {};
        const initialWorkersCreated = new Promise((resolve) => { markInitialWorkersCreated = resolve; });
        /** @implements {WorkerMock} */
        class GenerationWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
                this.generation = Math.floor(constructionCount / workerCount);
                ++constructionCount;
                if (constructionCount === workerCount) { markInitialWorkersCreated(); }
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                if (message.type === 'initialize' && this.generation > 0) {
                    queueMicrotask(() => emitWorkerMessage(this.listeners, {type: 'ready'}));
                }
            }

            terminate() { ++terminateCount; }
        }

        vi.stubGlobal('Worker', GenerationWorker);
        try {
            const obsoletePrewarm = prewarmParallelTermBankParser();
            await initialWorkersCreated;
            const firstDisposal = disposeParallelTermBankParser();
            const stalePrewarm = prewarmParallelTermBankParser();
            const laterDisposal = disposeParallelTermBankParser();

            await expect(obsoletePrewarm).resolves.toBe(false);
            await Promise.all([firstDisposal, laterDisposal]);
            await expect(stalePrewarm).resolves.toBe(false);
            expect(constructionCount).toBe(workerCount);
            expect(terminateCount).toBe(workerCount);

            await expect(prewarmParallelTermBankParser()).resolves.toBe(true);
            expect(constructionCount).toBe(workerCount * 2);
            await disposeParallelTermBankParser();
            expect(terminateCount).toBe(workerCount * 2);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest.each(['TermBankWasmResourceError', 'DictionarySourceIntegrityError'])('preserves the parallel parser failure policy for %s', async (errorName) => {
        /** @implements {WorkerMock} */
        class FailingWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                let listeners = this.listeners.get(type);
                if (typeof listeners === 'undefined') {
                    listeners = new Set();
                    this.listeners.set(type, listeners);
                }
                listeners.add(listener);
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                const listeners = this.listeners.get(type);
                if (typeof listeners !== 'undefined') { listeners.delete(listener); }
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                queueMicrotask(() => {
                    if (message.type === 'initialize') {
                        this.emit('message', {type: 'ready'});
                    } else if (message.type === 'parse') {
                        this.emit('message', {
                            type: 'parse-error',
                            id: message.id,
                            error: {name: errorName, message: 'mock worker failure'},
                        });
                    }
                });
            }

            terminate() {}

            /** @param {string} type @param {unknown} data */
            emit(type, data) {
                for (const listener of this.listeners.get(type) ?? []) {
                    listener(/** @type {MessageEvent<unknown>} */ ({data}));
                }
            }
        }

        vi.stubGlobal('Worker', FailingWorker);
        try {
            const sourceBanks = Array.from({length: 4}, () => textEncoder.encode('[]'));
            let sinkCalls = 0;
            const result = parseTermBankWithWasmColumnChunksParallel(
                sourceBanks,
                3,
                () => { ++sinkCalls; },
                {emitContentSlab: true},
            );
            await expect(result).rejects.toSatisfy((error) => (
                errorName === 'DictionarySourceIntegrityError' ?
                    error instanceof DictionarySourceIntegrityError && error.message === 'mock worker failure' :
                    error instanceof Error &&
                    !(error instanceof TermBankWasmResourceError) &&
                    /Parallel term-bank parser exceeded its resource budget/.test(error.message)
            ));
            expect(sinkCalls).toBe(0);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('reuses successful parser workers until import cleanup', async () => {
        const workerCount = getParallelTermBankParserWorkerCount();
        let constructionCount = 0;
        let parseCount = 0;
        let terminateCount = 0;
        /** @implements {WorkerMock} */
        class SuccessfulWorker {
            constructor() {
                ++constructionCount;
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                const listeners = this.listeners.get(type);
                if (typeof listeners !== 'undefined') { listeners.delete(listener); }
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                queueMicrotask(() => {
                    if (message.type === 'initialize') {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                        return;
                    }
                    ++parseCount;
                    emitWorkerMessage(this.listeners, {
                        type: 'result',
                        id: message.id,
                        rowCount: 0,
                        resultSentEpochMs: Date.now(),
                        chunk: {rowCount: 0},
                        profile: {chunkDispatchMs: 0},
                    });
                });
            }

            terminate() { ++terminateCount; }
        }

        vi.stubGlobal('Worker', SuccessfulWorker);
        try {
            for (let batch = 0; batch < 2; ++batch) {
                const sourceBanks = Array.from({length: 4}, () => textEncoder.encode('[]'));
                await expect(parseTermBankWithWasmColumnChunksParallel(
                    sourceBanks,
                    3,
                    () => {},
                    {emitContentSlab: true},
                )).resolves.toBe(true);
            }
            expect(constructionCount).toBe(workerCount);
            expect(parseCount).toBe(8);
            expect(terminateCount).toBe(0);
            await disposeParallelTermBankParser();
            expect(terminateCount).toBe(workerCount);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('uses shallower parallel grouping for media-aware term banks', async () => {
        const originalNavigator = globalThis.navigator;
        let parseCount = 0;
        /** @implements {WorkerMock} */
        class SuccessfulWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            /**
             * @param {string} type
             * @param {(event: MessageEvent<unknown>) => void} listener
             */
            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            /**
             * @param {string} type
             * @param {(event: MessageEvent<unknown>) => void} listener
             */
            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            /** @param {{type: string, id?: number}} message */
            postMessage(/** @type {WorkerMessage} */ message) {
                queueMicrotask(() => {
                    if (message.type === 'initialize') {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                        return;
                    }
                    ++parseCount;
                    emitWorkerMessage(this.listeners, {
                        type: 'result',
                        id: message.id,
                        rowCount: 1,
                        resultSentEpochMs: Date.now(),
                        chunk: {rowCount: 1},
                        profile: {chunkDispatchMs: 0},
                    });
                });
            }

            terminate() {}
        }

        vi.stubGlobal('navigator', {hardwareConcurrency: 12, deviceMemory: 8});
        vi.stubGlobal('Worker', SuccessfulWorker);
        try {
            const workerCount = getParallelTermBankParserWorkerCount();
            const sourceBanks = Array.from({length: workerCount * 4}, () => textEncoder.encode('[]'));
            await expect(parseTermBankWithWasmColumnChunksParallel(
                sourceBanks.map((bytes) => new Uint8Array(bytes)),
                3,
                () => {},
                {emitContentSlab: true},
            )).resolves.toBe(true);
            const plainProfile = consumeLastTermBankWasmParseProfile();
            expect(plainProfile).toMatchObject({
                parallelWorkerCount: workerCount,
                parallelPipelineGroupsPerWorker: 4,
                parallelGroupCount: workerCount * 4,
            });
            expect(parseCount).toBe(workerCount * 4);

            await expect(parseTermBankWithWasmColumnChunksParallel(
                sourceBanks.map((bytes) => new Uint8Array(bytes)),
                3,
                () => {},
                {emitContentSlab: true, mediaHintFastScan: true},
            )).resolves.toBe(true);
            const mediaProfile = consumeLastTermBankWasmParseProfile();
            expect(mediaProfile).toMatchObject({
                parallelWorkerCount: workerCount,
                parallelPipelineGroupsPerWorker: 3,
                parallelGroupCount: workerCount * 3,
            });
            expect(parseCount).toBe(workerCount * 7);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('navigator', originalNavigator);
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('assigns the next parser group to the first idle worker', async () => {
        const originalNavigator = globalThis.navigator;
        let workerIndex = 0;
        let nextAssignmentWorker = -1;
        let releaseFirstWorker = () => {};
        let forcedRelease = false;
        /** @type {ReturnType<typeof setTimeout>|null} */
        let releaseTimeout = null;
        /** @type {number[]} */
        const parseCounts = [];
        /** @implements {WorkerMock} */
        class SkewedWorker {
            constructor() {
                this.index = workerIndex++;
                parseCounts[this.index] = 0;
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                if (message.type === 'initialize') {
                    queueMicrotask(() => { emitWorkerMessage(this.listeners, {type: 'ready'}); });
                    return;
                }
                ++parseCounts[this.index];
                const complete = () => { emitSuccessfulWorkerResult(this.listeners, getWorkerMessageId(message)); };
                if (this.index === 0 && parseCounts[this.index] === 1) {
                    // Hold the first worker until an idle peer receives a new
                    // group. Timer delays do not guarantee this under CI load.
                    releaseFirstWorker = complete;
                    // A broken scheduler must fail without stranding the live
                    // pool until its much longer production job timeout.
                    releaseTimeout = setTimeout(() => {
                        forcedRelease = true;
                        releaseFirstWorker();
                        releaseFirstWorker = () => {};
                    }, 1000);
                    return;
                }
                if (parseCounts[this.index] === 2 && nextAssignmentWorker === -1) {
                    nextAssignmentWorker = this.index;
                    releaseFirstWorker();
                    releaseFirstWorker = () => {};
                }
                queueMicrotask(complete);
            }

            terminate() {}
        }

        vi.stubGlobal('navigator', {hardwareConcurrency: 12, deviceMemory: 8});
        vi.stubGlobal('Worker', SkewedWorker);
        try {
            const sourceBanks = Array.from({length: 12}, () => textEncoder.encode('[]'));
            await expect(parseTermBankWithWasmColumnChunksParallel(
                sourceBanks,
                3,
                () => {},
                {emitContentSlab: true},
            )).resolves.toBe(true);
            expect(parseCounts.reduce((sum, count) => sum + count, 0)).toBe(12);
            expect(forcedRelease).toBe(false);
            expect(nextAssignmentWorker).toBeGreaterThan(0);
        } finally {
            if (releaseTimeout !== null) { clearTimeout(releaseTimeout); }
            releaseFirstWorker();
            await disposeParallelTermBankParser();
            vi.stubGlobal('navigator', originalNavigator);
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('defers disposal until an active parallel run releases ownership', async () => {
        const workerCount = getParallelTermBankParserWorkerCount();
        let terminateCount = 0;
        /** @implements {WorkerMock} */
        class SuccessfulWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                queueMicrotask(() => {
                    if (message.type === 'initialize') {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                        return;
                    }
                    emitSuccessfulWorkerResult(this.listeners, getWorkerMessageId(message));
                });
            }

            terminate() { ++terminateCount; }
        }

        vi.stubGlobal('Worker', SuccessfulWorker);
        /** @type {(value?: void|PromiseLike<void>) => void} */
        let releaseSink = () => {};
        const sinkGate = new Promise((resolve) => { releaseSink = resolve; });
        /** @type {(value?: void|PromiseLike<void>) => void} */
        let markSinkStarted = () => {};
        const sinkStarted = new Promise((resolve) => { markSinkStarted = resolve; });
        try {
            const sourceBanks = Array.from({length: workerCount * 2}, () => textEncoder.encode('[]'));
            const parsing = parseTermBankWithWasmColumnChunksParallel(
                sourceBanks,
                3,
                async (_chunk, progress) => {
                    if (progress.chunkIndex !== 1) { return; }
                    markSinkStarted();
                    await sinkGate;
                },
                {emitContentSlab: true},
            );
            await sinkStarted;
            const stalePrewarm = prewarmParallelTermBankParser();
            let disposalSettled = false;
            const disposal = disposeParallelTermBankParser().then(() => { disposalSettled = true; });
            const nextPrewarm = prewarmParallelTermBankParser();
            await Promise.resolve();
            expect(disposalSettled).toBe(false);
            expect(terminateCount).toBe(0);

            releaseSink();
            await expect(parsing).resolves.toBe(true);
            await expect(stalePrewarm).resolves.toBe(false);
            await disposal;
            await expect(nextPrewarm).resolves.toBe(true);
            expect(disposalSettled).toBe(true);
            expect(terminateCount).toBe(workerCount);
            await disposeParallelTermBankParser();
            expect(terminateCount).toBe(workerCount * 2);
        } finally {
            releaseSink();
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('creates a fresh worker pool after a failed parallel run', async () => {
        const workerCount = getParallelTermBankParserWorkerCount();
        let constructionCount = 0;
        let failNextParse = true;
        /** @implements {WorkerMock} */
        class FailOnceWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
                constructionCount += 1;
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                queueMicrotask(() => {
                    if (message.type === 'initialize') {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                        return;
                    }
                    if (failNextParse) {
                        failNextParse = false;
                        emitWorkerMessage(this.listeners, {
                            type: 'parse-error',
                            id: message.id,
                            error: {message: 'injected one-time parse failure'},
                        });
                        return;
                    }
                    emitWorkerMessage(this.listeners, {
                        type: 'result',
                        id: message.id,
                        rowCount: 0,
                        resultSentEpochMs: Date.now(),
                        chunk: {rowCount: 0},
                        profile: {chunkDispatchMs: 0},
                    });
                });
            }

            terminate() {}
        }

        vi.stubGlobal('Worker', FailOnceWorker);
        try {
            const sourceBanks = Array.from({length: 4}, () => textEncoder.encode('[]'));
            await expect(parseTermBankWithWasmColumnChunksParallel(
                sourceBanks,
                3,
                () => {},
                {emitContentSlab: true},
            )).rejects.toThrow('injected one-time parse failure');
            await expect(parseTermBankWithWasmColumnChunksParallel(
                sourceBanks,
                3,
                () => {},
                {emitContentSlab: true},
            )).resolves.toBe(true);
            expect(constructionCount).toBe(workerCount * 2);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('rejects malformed single-result worker metadata without stalling peers', async () => {
        const cases = [
            {
                result: {rowCount: -1, resultSentEpochMs: Date.now(), chunk: {rowCount: 0}},
                error: 'invalid row count',
            },
            {
                result: {rowCount: 0, resultSentEpochMs: null, chunk: {rowCount: 0}},
                error: 'invalid result timestamp',
            },
            {
                result: {rowCount: 2, resultSentEpochMs: Date.now(), chunk: {rowCount: 1}},
                error: 'row count changed during result transfer',
            },
        ];
        for (const {result, error} of cases) {
            /** @implements {WorkerMock} */
            class MalformedWorker {
                constructor() {
                    /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                    this.listeners = new Map();
                }

                addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
                }

                removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                    this.listeners.get(type)?.delete(listener);
                }

                postMessage(/** @type {WorkerMessage} */ message) {
                    queueMicrotask(() => {
                        if (message.type === 'initialize') {
                            emitWorkerMessage(this.listeners, {type: 'ready'});
                            return;
                        }
                        emitWorkerMessage(this.listeners, {
                            type: 'result',
                            id: message.id,
                            ...result,
                            profile: {chunkDispatchMs: 0},
                        });
                    });
                }

                terminate() {}
            }

            vi.stubGlobal('Worker', MalformedWorker);
            try {
                const sourceBanks = Array.from({length: 4}, () => textEncoder.encode('[]'));
                await expect(parseTermBankWithWasmColumnChunksParallel(
                    sourceBanks,
                    3,
                    () => {},
                    {emitContentSlab: true},
                )).rejects.toThrow(error);
            } finally {
                await disposeParallelTermBankParser();
                vi.stubGlobal('Worker', void 0);
            }
        }
    });

    maybeTest('streams archive-ordered results while later workers finish output', async () => {
        let workerIndex = 0;
        /** @type {(value?: void|PromiseLike<void>) => void} */
        let releaseSecondResult = () => {};
        const secondResultGate = new Promise((resolve) => { releaseSecondResult = resolve; });
        let fallbackReleasedSecondResult = false;
        let firstSinkPrecededSecondParse = false;
        const fallbackTimeout = setTimeout(() => {
            fallbackReleasedSecondResult = true;
            releaseSecondResult();
        }, 100);
        /** @implements {WorkerMock} */
        class StagedWorker {
            constructor() {
                this.index = workerIndex++;
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message, /** @type {Transferable[]} */ transfer = []) {
                const dispatchedMessage = structuredClone(message, {transfer});
                queueMicrotask(() => {
                    if (dispatchedMessage.type === 'initialize') {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                        return;
                    }
                    if (this.index === 0) {
                        emitSuccessfulWorkerResult(this.listeners, getWorkerMessageId(dispatchedMessage));
                    } else {
                        void secondResultGate.then(() => {
                            emitSuccessfulWorkerResult(this.listeners, getWorkerMessageId(dispatchedMessage));
                        });
                    }
                });
            }

            terminate() {}
        }

        vi.stubGlobal('Worker', StagedWorker);
        try {
            /** @type {TermBankParseProgress[]} */
            const progress = [];
            const sourceBanks = Array.from({length: 4}, () => textEncoder.encode('[]'));
            await expect(parseTermBankWithWasmColumnChunksParallel(
                sourceBanks,
                3,
                (_chunk, value) => {
                    progress.push(value);
                    if (value.chunkIndex === 1) {
                        firstSinkPrecededSecondParse = !fallbackReleasedSecondResult;
                        releaseSecondResult();
                    }
                },
                {emitContentSlab: true},
            )).resolves.toBe(true);
            expect(firstSinkPrecededSecondParse).toBe(true);
            expect(progress).toStrictEqual([
                {processedRows: 1, totalRows: 4, chunkIndex: 1, chunkCount: 4},
                {processedRows: 2, totalRows: 4, chunkIndex: 2, chunkCount: 4},
                {processedRows: 3, totalRows: 4, chunkIndex: 3, chunkCount: 4},
                {processedRows: 4, totalRows: 4, chunkIndex: 4, chunkCount: 4},
            ]);
        } finally {
            clearTimeout(fallbackTimeout);
            releaseSecondResult();
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('streams early groups while later ZIP sources are unresolved', async () => {
        /** @implements {WorkerMock} */
        class SuccessfulWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                queueMicrotask(() => {
                    if (message.type === 'initialize') {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                        return;
                    }
                    emitWorkerMessage(this.listeners, {
                        type: 'result',
                        id: message.id,
                        rowCount: 1,
                        resultSentEpochMs: Date.now(),
                        chunk: {rowCount: 1},
                        profile: {chunkDispatchMs: 0},
                    });
                });
            }

            terminate() {}
        }

        vi.stubGlobal('Worker', SuccessfulWorker);
        /** @type {(value?: void|PromiseLike<void>) => void} */
        let releaseLaterSources = () => {};
        const laterSources = new Promise((resolve) => { releaseLaterSources = resolve; });
        /** @type {(value?: void|PromiseLike<void>) => void} */
        let resolveFirstSink = () => {};
        const firstSink = new Promise((resolve) => { resolveFirstSink = resolve; });
        try {
            const emptyBank = textEncoder.encode('[]');
            const sourcePromises = [
                Promise.resolve(new Uint8Array(emptyBank)),
                Promise.resolve(new Uint8Array(emptyBank)),
                laterSources.then(() => new Uint8Array(emptyBank)),
                laterSources.then(() => new Uint8Array(emptyBank)),
            ];
            /** @type {number[]} */
            const sinkIndexes = [];
            const parsing = parseTermBankWithWasmColumnChunksParallelDeferred(
                sourcePromises,
                sourcePromises.map(() => emptyBank.byteLength),
                3,
                (_chunk, progress) => {
                    sinkIndexes.push(progress.chunkIndex);
                    resolveFirstSink();
                },
                {emitContentSlab: true},
            );
            await firstSink;
            expect(sinkIndexes.length).toBeGreaterThan(0);
            expect(Math.max(...sinkIndexes)).toBeLessThanOrEqual(2);
            releaseLaterSources();
            await expect(parsing).resolves.toBe(true);
            expect(sinkIndexes).toStrictEqual([1, 2, 3, 4]);
        } finally {
            releaseLaterSources();
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest.each([
        {ownership: 'borrowed', media: false, cancel: false},
        {ownership: 'owned', media: false, cancel: false},
        {ownership: 'owned', media: true, cancel: false},
        {ownership: 'owned', media: true, cancel: true},
        {ownership: 'conflicting', media: false, cancel: false},
        {ownership: 'partial', media: false, cancel: false},
    ])('bounds parser lead with $ownership ownership, media=$media, cancel=$cancel', async ({ownership, media, cancel}) => {
        const workerCount = getParallelTermBankParserWorkerCount();
        let parseCount = 0;
        let cancelled = false;
        const sharedContent = new Uint8Array(new SharedArrayBuffer(1));
        /** @implements {WorkerMock} */
        class BorrowingWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                const respond = () => {
                    if (message.type === 'initialize') {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                        return;
                    }
                    ++parseCount;
                    const content = ownership === 'owned' ?
                        new Uint8Array(new SharedArrayBuffer(1)) :
                        (ownership === 'partial' ? new Uint8Array(new SharedArrayBuffer(2)).subarray(1) : sharedContent);
                    content[0] = parseCount;
                    emitWorkerMessage(this.listeners, {
                        type: 'result',
                        id: message.id,
                        rowCount: 1,
                        resultSentEpochMs: Date.now(),
                        borrowsWorkerMemory: ownership === 'conflicting',
                        ownsContentBytes: ownership !== 'borrowed',
                        chunk: {rowCount: 1, contentBytesBuffer: content},
                        profile: {chunkDispatchMs: 0},
                    });
                };
                queueMicrotask(respond);
            }

            terminate() {}
        }

        vi.stubGlobal('Worker', BorrowingWorker);
        /** @type {(value?: void|PromiseLike<void>) => void} */
        let releaseFirstSink = () => {};
        const firstSinkGate = new Promise((resolve) => { releaseFirstSink = resolve; });
        /** @type {(value?: void|PromiseLike<void>) => void} */
        let firstSinkStarted = () => {};
        const firstSinkStart = new Promise((resolve) => { firstSinkStarted = resolve; });
        try {
            const sourceBanks = Array.from({length: workerCount * 6}, () => textEncoder.encode('[]'));
            const parsing = parseTermBankWithWasmColumnChunksParallelLazy(
                sourceBanks.map((source) => async () => source),
                sourceBanks.map(() => 24 * 1024 * 1024),
                3,
                async (_chunk, progress) => {
                    if (progress.chunkIndex !== 1) { return; }
                    firstSinkStarted();
                    await firstSinkGate;
                },
                {emitContentSlab: true, mediaHintFastScan: media},
                () => cancelled,
            );
            await firstSinkStart;
            const leadGroups = workerCount * (media ? 3 : 4);
            await vi.waitFor(() => { expect(parseCount).toBe(ownership === 'owned' ? leadGroups : workerCount); });
            cancelled = cancel;
            releaseFirstSink();
            if (cancel) {
                await expect(parsing).rejects.toThrow(/cancel/i);
                expect(parseCount).toBe(leadGroups);
            } else {
                await expect(parsing).resolves.toBe(true);
                expect(parseCount).toBe(workerCount * 6);
                const profile = consumeLastTermBankWasmParseProfile();
                expect(profile?.parallelOwnedContentBytes).toBe(ownership === 'owned' ? workerCount * 6 : 0);
                expect(profile?.parallelPeakQueuedOwnedContentBytes).toBe(ownership === 'owned' ? leadGroups : 0);
            }
        } finally {
            releaseFirstSink();
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest.each([
        {sourceCount: 8, outcome: 'complete'},
        {sourceCount: 9, outcome: 'complete'},
        {sourceCount: 9, outcome: 'read-error'},
        {sourceCount: 10, outcome: 'cancel'},
        {sourceCount: 31, outcome: 'complete'},
        {sourceCount: 32, outcome: 'complete'},
        {sourceCount: 33, outcome: 'cancel'},
        {sourceCount: 33, outcome: 'read-error'},
    ])('keeps lazy source activation bounded across $sourceCount groups on $outcome', async ({sourceCount, outcome}) => {
        /** @implements {WorkerMock} */
        class SuccessfulWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                if (typeof message?.type !== 'string') { return; }
                queueMicrotask(() => {
                    if (message.type === 'initialize') {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                        return;
                    }
                    emitWorkerMessage(this.listeners, {
                        type: 'result',
                        id: message.id,
                        rowCount: 1,
                        resultSentEpochMs: Date.now(),
                        borrowsWorkerMemory: true,
                        chunk: {rowCount: 1},
                        profile: {chunkDispatchMs: 0},
                    });
                });
            }

            terminate() {}
        }

        const originalNavigator = globalThis.navigator;
        vi.stubGlobal('navigator', {hardwareConcurrency: 2, deviceMemory: 8});
        vi.stubGlobal('Worker', SuccessfulWorker);
        /** @type {PromiseWithResolvers<void>} */
        const firstSink = Promise.withResolvers();
        /** @type {PromiseWithResolvers<void>} */
        const secondSink = Promise.withResolvers();
        const initialLead = 8;
        const sourceOrder = Array.from({length: sourceCount}, (_, index) => index);
        const readError = new DictionarySourceIntegrityError('Newly admitted ZIP read failed');
        const emptyBank = textEncoder.encode('[]');
        /** @type {number[]} */
        const loadedSources = [];
        let sinkIndex = 0;
        let cancelled = false;
        const parsing = parseTermBankWithWasmColumnChunksParallelLazy(
            sourceOrder.map((index) => async () => {
                loadedSources.push(index);
                if (outcome === 'read-error' && index === initialLead) { throw readError; }
                return new Uint8Array(emptyBank);
            }),
            Array.from({length: sourceCount}, () => 24 * 1024 * 1024),
            3,
            async (_chunk, progress) => {
                sinkIndex = progress.chunkIndex;
                if (sinkIndex === 1) { await firstSink.promise; }
                if (sinkIndex === 2) { await secondSink.promise; }
            },
            {emitContentSlab: true},
            () => cancelled,
        );
        void parsing.catch(() => {});
        try {
            await vi.waitFor(() => { expect(sinkIndex).toBe(1); });
            expect(loadedSources).toEqual(sourceOrder.slice(0, initialLead));

            firstSink.resolve();
            await vi.waitFor(() => { expect(sinkIndex).toBe(2); });
            expect(loadedSources).toEqual(sourceOrder.slice(0, initialLead + 1));

            cancelled = outcome === 'cancel';
            secondSink.resolve();
            if (outcome === 'cancel') {
                await expect(parsing).rejects.toThrow(/cancel/i);
                expect(loadedSources).toEqual(sourceOrder.slice(0, initialLead + 1));
            } else if (outcome === 'read-error') {
                await expect(parsing).rejects.toMatchObject({name: readError.name, message: readError.message});
                expect(sinkIndex).toBeLessThanOrEqual(initialLead);
            } else {
                await expect(parsing).resolves.toBe(true);
                expect(loadedSources).toEqual(sourceOrder);
                expect(consumeLastTermBankWasmParseProfile()?.parallelGroupCount).toBe(sourceCount);
            }
        } finally {
            cancelled = true;
            firstSink.resolve();
            secondSink.resolve();
            await parsing.catch(() => {});
            await disposeParallelTermBankParser();
            vi.stubGlobal('navigator', originalNavigator);
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('transfers compressed sources with aligned metadata in deterministic order', async () => {
        /** @typedef {{sourceBuffers: Uint8Array[], sourceMetadata: Array<{filename: string, compressedSize: number}>}} ParseMessage */
        /** @type {ParseMessage[]} */
        const parseMessages = [];
        /** @implements {WorkerMock} */
        class SuccessfulWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message, /** @type {Transferable[]} */ transfer = []) {
                queueMicrotask(() => {
                    if (message.type === 'initialize') {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                        return;
                    }
                    const delivered = structuredClone(message, {transfer});
                    parseMessages.push(/** @type {ParseMessage} */ (/** @type {unknown} */ (delivered)));
                    emitWorkerMessage(this.listeners, {
                        type: 'result',
                        id: delivered.id,
                        rowCount: 1,
                        resultSentEpochMs: Date.now(),
                        chunk: {rowCount: 1},
                        profile: {chunkDispatchMs: 0},
                    });
                });
            }

            terminate() {}
        }

        vi.stubGlobal('Worker', SuccessfulWorker);
        /** @type {Array<ReturnType<typeof createCompressedTermBankSource>>} */
        const loadedSources = [];
        try {
            const sourceCount = 4;
            /** @type {number[]} */
            const sinkIndexes = [];
            await expect(parseTermBankWithWasmColumnChunksParallelCompressedLazy(
                Array.from({length: sourceCount}, (_, index) => async () => {
                    const source = createCompressedTermBankSource('[]', index === 0 ? 0 : 8);
                    loadedSources.push(source);
                    return {...source, filename: `term_bank_${index + 1}.json`};
                }),
                Array.from({length: sourceCount}, () => 2),
                3,
                (_chunk, progress) => { sinkIndexes.push(progress.chunkIndex); },
                {emitContentSlab: true},
            )).resolves.toBe(true);

            expect(parseMessages).toHaveLength(sourceCount);
            expect(parseMessages.map(({sourceMetadata}) => sourceMetadata[0].filename)).toEqual(
                Array.from({length: sourceCount}, (_, index) => `term_bank_${index + 1}.json`),
            );
            expect(parseMessages.every(({sourceBuffers, sourceMetadata}) => (
                sourceBuffers.length === 1 &&
                sourceMetadata.length === 1 &&
                sourceBuffers[0].byteLength === sourceMetadata[0].compressedSize
            ))).toBe(true);
            expect(loadedSources.every(({bytes}) => bytes.byteLength === 0)).toBe(true);
            expect(sinkIndexes).toEqual([1, 2, 3, 4]);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('rejects promptly when a later pipelined group fails', async () => {
        await disposeParallelTermBankParser();
        const originalNavigator = globalThis.navigator;
        vi.stubGlobal('navigator', {hardwareConcurrency: 12, deviceMemory: 8});
        const workerCount = getParallelTermBankParserWorkerCount();
        let workerIndex = 0;
        let firstSinkStarted = false;
        /** @type {() => void} */
        let reportFailure = () => {};
        /** @implements {WorkerMock} */
        class LaterFailingWorker {
            constructor() {
                this.index = workerIndex++;
                this.parseCount = 0;
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                queueMicrotask(() => {
                    if (message.type === 'initialize') {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                        return;
                    }
                    ++this.parseCount;
                    if (message.id === 2) {
                        reportFailure = () => {
                            reportFailure = () => {};
                            emitWorkerMessage(this.listeners, {
                                type: 'parse-error',
                                id: message.id,
                                error: {name: 'Error', message: 'injected later pipeline failure'},
                            });
                        };
                        if (firstSinkStarted) { reportFailure(); }
                        return;
                    }
                    emitWorkerMessage(this.listeners, {
                        type: 'result',
                        id: message.id,
                        rowCount: 1,
                        resultSentEpochMs: Date.now(),
                        borrowsWorkerMemory: true,
                        chunk: {rowCount: 1},
                        profile: {chunkDispatchMs: 0},
                    });
                });
            }

            terminate() {}
        }

        vi.stubGlobal('Worker', LaterFailingWorker);
        try {
            /** @type {number[]} */
            const sinkIndexes = [];
            const sourceBanks = Array.from({length: 4}, () => textEncoder.encode('[]'));
            await expect(parseTermBankWithWasmColumnChunksParallel(
                sourceBanks,
                3,
                (_chunk, progress) => {
                    sinkIndexes.push(progress.chunkIndex);
                    // Make the failure genuinely later than the first sink,
                    // rather than requiring work after an already-known error.
                    firstSinkStarted = true;
                    reportFailure();
                },
                {emitContentSlab: true},
            )).rejects.toThrow('injected later pipeline failure');
            expect(sinkIndexes).toStrictEqual([1]);
            expect(sinkIndexes.length).toBeGreaterThan(0);
            expect(sinkIndexes.length).toBeLessThanOrEqual(workerCount);
            expect(sinkIndexes).toStrictEqual(
                Array.from({length: sinkIndexes.length}, (_, index) => index + 1),
            );
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('navigator', originalNavigator);
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('terminates parser workers promptly when import is cancelled', async () => {
        let terminateCount = 0;
        /** @implements {WorkerMock} */
        class HangingWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                const listeners = this.listeners.get(type);
                if (typeof listeners === 'undefined') {
                    this.listeners.set(type, new Set([listener]));
                    return;
                }
                listeners.add(listener);
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                if (message.type !== 'initialize') { return; }
                queueMicrotask(() => {
                    for (const listener of this.listeners.get('message') ?? []) {
                        listener(/** @type {MessageEvent<unknown>} */ ({data: {type: 'ready'}}));
                    }
                });
            }

            terminate() { ++terminateCount; }
        }

        vi.stubGlobal('Worker', HangingWorker);
        let cancelled = false;
        const cancelTimer = setTimeout(() => { cancelled = true; }, 10);
        try {
            const sourceBanks = Array.from({length: 4}, () => textEncoder.encode('[]'));
            let sinkCalls = 0;
            await expect(parseTermBankWithWasmColumnChunksParallel(
                sourceBanks,
                3,
                () => { ++sinkCalls; },
                {emitContentSlab: true},
                () => cancelled,
            )).rejects.toMatchObject({name: 'AbortError'});
            expect(sinkCalls).toBe(0);
            expect(terminateCount).toBeGreaterThanOrEqual(2);
        } finally {
            clearTimeout(cancelTimer);
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest.each(['cancel', 'shared-prewarm', 'callback-error', 'ready-race', 'source-error', 'startup-error', 'oversize'])(
        'settles compressed startup overlap and cleanup: %s',
        async (mode) => {
            /** @type {StartupWorker[]} */
            const instances = [];
            let initialized = () => {};
            const initializationStarted = new Promise((resolve) => { initialized = () => resolve(void 0); });
            let ready = false;
            let startupFailureOnce = true;
            let cancelled = false;
            let sourceLoads = 0;
            let sinkCalls = 0;
            let settled = false;
            /** @type {unknown} */
            let failure = null;
            const callbackError = new Error('Cancellation callback failed');
            /** @implements {WorkerMock} */
            class StartupWorker {
                constructor() {
                    /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                    this.listeners = new Map();
                    this.terminated = false;
                    instances.push(this);
                }

                addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                    addWorkerListener(this.listeners, type, listener);
                }

                removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                    this.listeners.get(type)?.delete(listener);
                }

                postMessage(/** @type {WorkerMessage} */ message) {
                    if (message.type !== 'initialize') { throw new Error('Dispatched parse before startup finished'); }
                    initialized();
                    if (mode === 'startup-error' && startupFailureOnce) {
                        queueMicrotask(() => {
                            startupFailureOnce = false;
                            emitWorkerMessage(this.listeners, {type: 'initialization-error', error: {message: 'Injected startup failure'}});
                        });
                        return;
                    }
                    if (ready || mode === 'ready-race' || mode === 'source-error') {
                        queueMicrotask(() => {
                            emitWorkerMessage(this.listeners, {type: 'ready'});
                            if (mode === 'ready-race') { cancelled = true; }
                        });
                    }
                }

                terminate() { this.terminated = true; }
            }

            vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
            vi.stubGlobal('Worker', StartupWorker);
            const prewarm = mode === 'shared-prewarm' ? prewarmParallelTermBankParser() : null;
            const parse = parseTermBankWithWasmColumnChunksParallelCompressedLazy(
                Array.from({length: 4}, () => async () => {
                    ++sourceLoads;
                    if (mode === 'source-error') { throw new Error('Prefetched source failed'); }
                    return {
                        bytes: textEncoder.encode('[]'),
                        compressionMethod: 0,
                        compressedSize: 2,
                        uncompressedSize: 2,
                        signature: 0,
                        filename: 'term_bank_1.json',
                    };
                }),
                [mode === 'oversize' ? 25 * 1024 * 1024 : 2, 2, 2, 2],
                3,
                () => { ++sinkCalls; },
                {emitContentSlab: true},
                () => {
                    if (cancelled && mode === 'callback-error') { throw callbackError; }
                    return cancelled;
                },
            ).then(() => { settled = true; }, (error) => {
                settled = true;
                failure = error;
            });
            try {
                await initializationStarted;
                if (mode === 'oversize') {
                    expect(sourceLoads).toBe(0);
                } else {
                    expect(sourceLoads).toBeGreaterThan(0);
                    expect(sourceLoads).toBeLessThan(4);
                }
                if (mode === 'source-error') {
                    await parse;
                } else {
                    cancelled = true;
                    await vi.advanceTimersByTimeAsync(250);
                }
                expect(settled).toBe(true);
                switch (mode) {
                    case 'source-error':
                        expect(failure).toMatchObject({message: 'Prefetched source failed'});
                        break;
                    case 'startup-error':
                        expect(failure).toBeInstanceOf(Error);
                        break;
                    case 'callback-error':
                        expect(failure).toMatchObject({message: callbackError.message});
                        break;
                    default:
                        expect(failure).toMatchObject({name: 'AbortError'});
                        break;
                }
                await parse;
                if (prewarm !== null) { await expect(prewarm).resolves.toBe(false); }
                // Cancellation prevents parse dispatch and sink calls. An
                // oversized group has not started reading during startup.
                if (mode === 'oversize') { expect(sourceLoads).toBe(0); }
                expect(sinkCalls).toBe(0);
                expect(instances.length).toBeGreaterThanOrEqual(2);
                expect(instances.every((worker) => worker.terminated)).toBe(true);
                expect(instances.every((worker) => [...worker.listeners.values()].every((listeners) => listeners.size === 0))).toBe(true);
                expect(vi.getTimerCount()).toBe(0);
                ready = true;
                await expect(prewarmParallelTermBankParser()).resolves.toBe(true);
                await disposeParallelTermBankParser();
                expect(instances.every((worker) => worker.terminated)).toBe(true);
                expect(vi.getTimerCount()).toBe(0);
            } finally {
                // Release the original implementation too, so a red test leaves no startup timers.
                for (const worker of instances) {
                    emitWorkerMessage(worker.listeners, {type: 'initialization-error', error: {message: 'Test cleanup'}});
                }
                await parse;
                if (prewarm !== null) { await prewarm; }
                await disposeParallelTermBankParser();
                vi.clearAllTimers();
                vi.useRealTimers();
                vi.stubGlobal('Worker', void 0);
            }
        },
    );

    maybeTest('cancels while deferred ZIP sources are unresolved', async () => {
        let terminateCount = 0;
        /** @implements {WorkerMock} */
        class ReadyWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                if (message.type === 'initialize') {
                    queueMicrotask(() => {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                    });
                }
            }

            terminate() { ++terminateCount; }
        }

        vi.stubGlobal('Worker', ReadyWorker);
        let cancellationChecks = 0;
        try {
            const never = new Promise(() => {});
            await expect(parseTermBankWithWasmColumnChunksParallelDeferred(
                Array.from({length: 4}, () => never),
                Array.from({length: 4}, () => 2),
                3,
                () => {},
                {emitContentSlab: true},
                () => ++cancellationChecks >= 3,
            )).rejects.toMatchObject({name: 'AbortError'});
            expect(terminateCount).toBeGreaterThanOrEqual(2);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('settles active worker jobs when the chunk sink rejects', async () => {
        let terminateCount = 0;
        /** @implements {WorkerMock} */
        class HangingAfterFirstWorker {
            constructor() {
                this.parseCount = 0;
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                queueMicrotask(() => {
                    if (message.type === 'initialize') {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                        return;
                    }
                    ++this.parseCount;
                    if (this.parseCount > 1) { return; }
                    emitWorkerMessage(this.listeners, {
                        type: 'result',
                        id: message.id,
                        rowCount: 1,
                        resultSentEpochMs: Date.now(),
                        borrowsWorkerMemory: true,
                        chunk: {rowCount: 1},
                        profile: {chunkDispatchMs: 0},
                    });
                });
            }

            terminate() { ++terminateCount; }
        }

        vi.stubGlobal('Worker', HangingAfterFirstWorker);
        try {
            const sourceBanks = Array.from({length: 4}, () => Promise.resolve(textEncoder.encode('[]')));
            await expect(parseTermBankWithWasmColumnChunksParallelDeferred(
                sourceBanks,
                sourceBanks.map(() => 2),
                3,
                () => { throw new Error('injected sink failure'); },
                {emitContentSlab: true},
            )).rejects.toThrow('injected sink failure');
            expect(terminateCount).toBeGreaterThanOrEqual(2);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('settles peer jobs when a worker result cannot be transferred', async () => {
        let workerIndex = 0;
        let terminateCount = 0;
        /** @implements {WorkerMock} */
        class TransferFailingWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
                this.index = workerIndex++;
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                queueMicrotask(() => {
                    if (message.type === 'initialize') {
                        emitWorkerMessage(this.listeners, {type: 'ready'});
                        return;
                    }
                    if (this.index !== 0) { return; }
                    for (const listener of this.listeners.get('messageerror') ?? []) {
                        listener(/** @type {MessageEvent<unknown>} */ ({}));
                    }
                });
            }

            terminate() { ++terminateCount; }
        }

        vi.stubGlobal('Worker', TransferFailingWorker);
        try {
            const sourceBanks = Array.from({length: 4}, () => textEncoder.encode('[]'));
            await expect(parseTermBankWithWasmColumnChunksParallel(
                sourceBanks,
                3,
                () => {},
                {emitContentSlab: true},
            )).rejects.toThrow('returned an invalid message');
            expect(terminateCount).toBeGreaterThanOrEqual(2);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('normalizes a null deferred-source rejection', async () => {
        /** @implements {WorkerMock} */
        class ReadyWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) { this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener)); }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) { this.listeners.get(type)?.delete(listener); }

            postMessage(/** @type {WorkerMessage} */ message) {
                if (message.type !== 'initialize') { return; }
                queueMicrotask(() => emitWorkerMessage(this.listeners, {type: 'ready'}));
            }

            terminate() {}
        }

        vi.stubGlobal('Worker', ReadyWorker);
        try {
            const rejectedSource = Promise.reject(null);
            void rejectedSource.catch(() => {});
            await expect(parseTermBankWithWasmColumnChunksParallelDeferred(
                [rejectedSource, ...Array.from({length: 3}, () => Promise.resolve(textEncoder.encode('[]')))],
                Array.from({length: 4}, () => 2),
                3,
                () => {},
                {emitContentSlab: true},
            )).rejects.toThrow('null');
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('fails parser prewarm promptly on initialization message errors', async () => {
        let terminateCount = 0;
        /** @implements {WorkerMock} */
        class MessageErrorWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                addWorkerListener(this.listeners, type, listener);
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                if (message.type !== 'initialize') { return; }
                queueMicrotask(() => {
                    for (const listener of this.listeners.get('messageerror') ?? []) {
                        listener(/** @type {MessageEvent<unknown>} */ ({}));
                    }
                });
            }

            terminate() { ++terminateCount; }
        }

        vi.stubGlobal('Worker', MessageErrorWorker);
        try {
            await expect(prewarmParallelTermBankParser()).resolves.toBe(false);
            expect(terminateCount).toBeGreaterThanOrEqual(2);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest.each(['constructor', 'post-message', 'initialization-error', 'messageerror', 'worker-error'])(
        'settles every startup waiter when one parser worker fails: %s',
        async (failure) => {
            /** @type {StartupWorker[]} */
            const instances = [];
            let constructionCount = 0;
            let failStartup = true;
            /** @implements {WorkerMock} */
            class StartupWorker {
                constructor() {
                    ++constructionCount;
                    if (failStartup && failure === 'constructor' && constructionCount === 2) {
                        throw new Error('Worker constructor failed');
                    }
                    /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                    this.listeners = new Map();
                    this.terminated = false;
                    instances.push(this);
                }

                addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                    addWorkerListener(this.listeners, type, listener);
                }

                removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                    this.listeners.get(type)?.delete(listener);
                }

                postMessage(/** @type {WorkerMessage} */ message) {
                    if (message.type !== 'initialize') { return; }
                    if (!failStartup) {
                        queueMicrotask(() => emitWorkerMessage(this.listeners, {type: 'ready'}));
                        return;
                    }
                    // One failure must settle peers that never acknowledge readiness.
                    if (instances.length !== 1) { return; }
                    if (failure === 'post-message') { throw new Error('Initialize dispatch failed'); }
                    queueMicrotask(() => {
                        if (failure === 'initialization-error') {
                            emitWorkerMessage(this.listeners, {type: 'initialization-error', error: {message: 'Initialization failed'}});
                        } else if (failure === 'messageerror' || failure === 'worker-error') {
                            for (const listener of this.listeners.get(failure === 'worker-error' ? 'error' : failure) ?? []) {
                                listener(/** @type {MessageEvent<unknown>} */ (/** @type {unknown} */ ({message: 'Initialization failed'})));
                            }
                        }
                    });
                }

                terminate() { this.terminated = true; }
            }

            vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
            vi.stubGlobal('Worker', StartupWorker);
            try {
                await expect(prewarmParallelTermBankParser()).resolves.toBe(false);
                expect(instances.length).toBeGreaterThan(0);
                expect(instances.every((worker) => worker.terminated)).toBe(true);
                expect(vi.getTimerCount()).toBe(0);
                for (const worker of instances) {
                    expect([...worker.listeners.values()].every((listeners) => listeners.size === 0)).toBe(true);
                }
                // The failed generation cannot interfere with the next import.
                failStartup = false;
                await expect(prewarmParallelTermBankParser()).resolves.toBe(true);
                await disposeParallelTermBankParser();
                expect(instances.every((worker) => worker.terminated)).toBe(true);
                expect(vi.getTimerCount()).toBe(0);
            } finally {
                await disposeParallelTermBankParser();
                vi.clearAllTimers();
                vi.useRealTimers();
                vi.stubGlobal('Worker', void 0);
            }
        },
    );

    maybeTest('aborts a hung parser prewarm during import cleanup', async () => {
        let terminateCount = 0;
        /** @implements {WorkerMock} */
        class NeverReadyWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                addWorkerListener(this.listeners, type, listener);
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage() {}
            terminate() { ++terminateCount; }
        }

        vi.stubGlobal('Worker', NeverReadyWorker);
        try {
            const prewarm = prewarmParallelTermBankParser();
            await new Promise((resolve) => { setTimeout(resolve, 0); });
            let timeoutId;
            const timeout = new Promise((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error('Parser prewarm disposal timed out')), 250);
            });
            try {
                await Promise.race([disposeParallelTermBankParser(), timeout]);
            } finally {
                clearTimeout(timeoutId);
            }
            await expect(prewarm).resolves.toBe(false);
            expect(terminateCount).toBeGreaterThanOrEqual(2);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('Worker', void 0);
        }
    });

    test('uses the serial path for large imports on low-memory devices', async () => {
        const originalNavigator = globalThis.navigator;
        let workerConstructionCount = 0;
        class UnexpectedWorker {
            constructor() { ++workerConstructionCount; }
        }
        vi.stubGlobal('navigator', {deviceMemory: 4});
        vi.stubGlobal('Worker', UnexpectedWorker);
        try {
            const sharedBytes = new Uint8Array(16 * 1024 * 1024);
            const usedParallel = await parseTermBankWithWasmColumnChunksParallel(
                Array.from({length: 5}, () => sharedBytes),
                3,
                () => {},
                {emitContentSlab: true},
            );
            expect(usedParallel).toBe(false);
            expect(workerConstructionCount).toBe(0);
        } finally {
            vi.stubGlobal('navigator', originalNavigator);
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('keeps text-object glossary dedup equivalent to plain text glossary', async () => {
        const textFirstObject = {text: 'shared text', type: 'text'};
        const rows = await parseRows([
            ['plain', 'plain', '', '', 0, ['shared text'], 1, ''],
            ['object', 'object', '', '', 0, [{type: 'text', text: 'shared text'}], 2, ''],
            ['text-first-object', 'text-first-object', '', '', 0, [textFirstObject], 3, ''],
        ]);

        expect(rows).toHaveLength(3);
        expect(getContentString(rows[0])).toBe('{"rules":"","definitionTags":"","termTags":"","glossary":["shared text"]}');
        expect(getContentString(rows[1])).toBe(getContentString(rows[0]));
        expect(getContentString(rows[2])).toBe(getContentString(rows[0]));
        expect(rows[1].termEntryContentHash1).toBe(rows[0].termEntryContentHash1);
        expect(rows[1].termEntryContentHash2).toBe(rows[0].termEntryContentHash2);
        expect(rows[2].termEntryContentHash1).toBe(rows[0].termEntryContentHash1);
        expect(rows[2].termEntryContentHash2).toBe(rows[0].termEntryContentHash2);
    });

    maybeTest('keeps source-identical duplicates canonical after a normalized match', async () => {
        /** @type {TermBankColumnChunk[]} */
        const chunks = [];
        await parseTermBankWithWasmColumnChunks(
            textEncoder.encode(JSON.stringify([
                ['object', '', '', '', 0, [{type: 'text', text: 'same'}], 1, ''],
                ['plain', '', '', '', 0, ['same'], 2, ''],
                ['plain-duplicate', '', '', '', 0, ['same'], 3, ''],
            ])),
            3,
            (chunk) => { chunks.push(chunk); },
            8,
            {emitContentSlab: true, emitTokenBinaryContent: true},
        );

        const [chunk] = chunks;
        if (!(chunk.contentMetaList instanceof Uint32Array)) { throw new Error('Expected dedup content metadata'); }
        expect(chunk.contentUniqueIndexList).toStrictEqual(new Uint32Array([0, 0, 0]));
        expect(chunk.contentDedupPlan?.uniqueCount).toBe(1);
        expect(chunk.contentDedupPlan?.sourceRowCount).toBe(3);
        expect(chunk.contentDedupPlan?.uniqueRowIndexes).toStrictEqual(new Uint32Array([0]));
        expect(chunk.contentDedupPlan?.resolvedDictNames).toBeNull();
        expect(chunk.contentDedupPlan?.resolvedUniformDictName).toBeUndefined();
        expect(chunk.useResolvedContentReferences).toBe(true);
        expect(chunk.contentMetaList[0]).toBe(chunk.contentMetaList[4]);
        expect(chunk.contentMetaList[0]).toBe(chunk.contentMetaList[8]);
        expect(chunk.contentMetaList[1]).toBe(chunk.contentMetaList[5]);
        expect(chunk.contentMetaList[1]).toBe(chunk.contentMetaList[9]);
    });

    maybeTest('preserves compact plain glossaries while normalizing equivalent object and spaced forms', async () => {
        const rows = await parseRows([
            ['compact', 'compact', '', '', 0, ['brace { and spaces', 'escaped "quote"'], 1, ''],
            ['object', 'object', '', '', 0, [{type: 'text', text: 'same'}], 2, ''],
            ['plain', 'plain', '', '', 0, ['same'], 3, ''],
        ]);

        expect(getContentString(rows[0])).toBe(
            '{"rules":"","definitionTags":"","termTags":"","glossary":["brace { and spaces","escaped \\"quote\\""]}',
        );
        expect(getContentString(rows[1])).toBe(getContentString(rows[2]));
    });

    maybeTest('scans escaped strings correctly at every wide-word alignment', async () => {
        const glossary = Array.from({length: 16}, (_, index) => (
            `${'x'.repeat(index)}-"quoted"-\\-${'y'.repeat(257 - index)}-終`
        ));
        const [row] = await parseRows([
            ['alignment', 'alignment', '', '', 0, glossary, 1, ''],
        ]);

        const content = JSON.parse(getContentString(row));
        expect(content.glossary).toStrictEqual(glossary);
    });

    maybeTest('keeps string boundaries exact across short lengths and SIMD marker offsets', async () => {
        const boundaryPositions = [7, 8, 9, 15, 16, 17, 31, 32, 33, 47, 48, 49];
        const glossary = [
            ...Array.from({length: 65}, (_, length) => 's'.repeat(length)),
            ...boundaryPositions.flatMap((length) => [
                `${'x'.repeat(length)}終`,
                `${'x'.repeat(length)}\\`,
                `${'x'.repeat(length)}"`,
            ]),
        ];
        const rowSource = JSON.stringify([['boundaries', '', '', '', 0, glossary, 1, '']]);
        const [row] = await parseRowsJson(rowSource);
        expect(JSON.parse(getContentString(row)).glossary).toStrictEqual(glossary);

        const unicodeRows = boundaryPositions.map((length, index) => (
            `["unicode-${index}","","","",0,["${'x'.repeat(length)}\\u65e5"],${index + 1},""]`
        ));
        const unicodeParsed = await parseRowsJson(`[${unicodeRows.join(',')}]`);
        expect(unicodeParsed.map((value) => JSON.parse(getContentString(value)).glossary[0])).toStrictEqual(
            boundaryPositions.map((length) => `${'x'.repeat(length)}日`),
        );

        const column = await parseColumnSnapshot([textEncoder.encode(rowSource)]);
        expect(column?.rowCount).toBe(1);
        expect(column?.expressions).toStrictEqual(['boundaries']);
    });

    maybeTest.each([7, 8, 9, 15, 16, 17, 31, 32, 33, 47, 48, 49])('rejects raw controls and truncated escapes at offset %i', async (offset) => {
        const prefix = 'x'.repeat(offset);
        const invalidControl = `[["entry","","","",0,["${prefix}\u0001"],1,""]]`;
        await expect(parseRowsJson(invalidControl)).rejects.toThrow(/term-bank parser failed/);

        const invalidUnicode = `[["entry","","","",0,["${prefix}\\u12xz"],1,""]]`;
        await expect(parseRowsJson(invalidUnicode)).rejects.toThrow(/term-bank parser failed/);

        for (const suffix of ['\\', '\\u', '\\u0', '\\u00', '\\u000']) {
            const truncatedEscape = `[["entry","","","",0,["${prefix}${suffix}`;
            await expect(parseRowsJson(truncatedEscape)).rejects.toThrow(/term-bank parser failed/);
        }
    });

    maybeTest('keeps string endings exact when another physical source bank follows', async () => {
        const sources = [
            textEncoder.encode(JSON.stringify([
                ['long', '', '', '', 0, ['x'.repeat(79) + '終\\"'], 1, ''],
            ])),
            textEncoder.encode('[["valid","","","",0,["definition"],1,""]]'),
        ];
        const snapshot = await parseColumnSnapshot(sources);
        expect(snapshot?.rowCount).toBe(2);
        expect(snapshot?.expressions).toStrictEqual(['long', 'valid']);
        expect(snapshot?.sequences).toStrictEqual([1, 1]);
    });

    maybeTest('rejects an unterminated string ending at a word boundary', async () => {
        const malformed = `[["entry","entry","","",0,["${'x'.repeat(64)}]`;
        await expect(parseRowsJson(malformed)).rejects.toThrow(/term-bank parser failed/);
    });

    maybeTest('rejects mismatched nested glossary containers before dispatch', async () => {
        let chunkCount = 0;
        await expect(parseTermBankWithWasmChunks(
            textEncoder.encode('[["entry","","","",0,[{"value":[1,2}}],1,""]]'),
            3,
            () => { ++chunkCount; },
            1,
        )).rejects.toThrow(/term-bank parser failed/);
        expect(chunkCount).toBe(0);
    });

    maybeTest.each([
        ['missing field comma', '[["entry" "", "", "", 0, ["definition"], 1, ""]]'],
        ['trailing field comma', '[["entry", "", "", "", 0, ["definition"], 1, "",]]'],
        ['missing row comma', '[["first", "", "", "", 0, ["definition"], 1, ""] ["second", "", "", "", 0, ["definition"], 2, ""]]'],
        ['trailing row comma', '[["entry", "", "", "", 0, ["definition"], 1, ""],]'],
        ['trailing content', '[["entry", "", "", "", 0, ["definition"], 1, ""]] false'],
        ['invalid escape', '[["entry\\x", "", "", "", 0, ["definition"], 1, ""]]'],
        ['invalid unicode escape', '[["entry\\u12xz", "", "", "", 0, ["definition"], 1, ""]]'],
        ['leading-zero score', '[["entry", "", "", "", 01, ["definition"], 1, ""]]'],
        ['invalid glossary literal', '[["entry", "", "", "", 0, [nonsense], 1, ""]]'],
        ['invalid nested literal', '[["entry", "", "", "", 0, [{"value":truth}], 1, ""]]'],
        ['leading-zero glossary number', '[["entry", "", "", "", 0, [01], 1, ""]]'],
        ['missing fractional digits', '[["entry", "", "", "", 0, [1.], 1, ""]]'],
        ['missing exponent digits', '[["entry", "", "", "", 0, [1e+], 1, ""]]'],
        ['nested missing comma', '[["entry", "", "", "", 0, ["first" "second"], 1, ""]]'],
        ['object missing colon', '[["entry", "", "", "", 0, [{"value" "text"}], 1, ""]]'],
        ['nested trailing comma', '[["entry", "", "", "", 0, ["value",], 1, ""]]'],
        ['non-string object key', '[["entry", "", "", "", 0, [{1:"value"}], 1, ""]]'],
    ])('rejects malformed JSON syntax: %s', async (_name, malformed) => {
        await expect(parseRowsJson(malformed)).rejects.toThrow(/term-bank parser failed/);
    });

    maybeTest('accepts every valid JSON scalar form in glossary content', async () => {
        const glossary = [true, false, null, 0, -0, 12, -12, 1.25, 1e20, 1e-20];
        const [row] = await parseRows([
            ['scalars', '', '', '', 0, glossary, 1, ''],
        ]);

        expect(JSON.parse(getContentString(row)).glossary).toStrictEqual(JSON.parse(JSON.stringify(glossary)));
    });

    maybeTest('preserves valid deeply mixed glossary containers', async () => {
        /** @type {unknown} */
        let nested = 'leaf';
        for (let i = 0; i < 32; ++i) {
            nested = {content: [nested], tag: 'span'};
        }
        const [row] = await parseRows([
            ['nested', '', '', '', 0, [nested], 1, ''],
        ]);
        expect(JSON.parse(getContentString(row)).glossary[0]).toStrictEqual(nested);
    });

    maybeTest('grows the metadata buffer in place without dropping rows', async () => {
        const rowCount = 9000;
        const source = textEncoder.encode(JSON.stringify(
            Array.from({length: rowCount}, (_, index) => [
                `entry-${index}`,
                '',
                '',
                '',
                index,
                ['definition'],
                index,
                '',
            ]),
        ));
        let processedRows = 0;
        await parseTermBankWithWasmChunks(
            source,
            3,
            (chunk) => { processedRows += chunk.length; },
            4096,
            {includeContentMetadata: false, minimalDecode: true},
        );
        const profile = consumeLastTermBankWasmParseProfile();

        expect(processedRows).toBe(rowCount);
        expect(profile?.rowCount).toBe(rowCount);
        expect(profile?.metaCapacity).toBeGreaterThanOrEqual(rowCount);
        expect(profile?.metaCapacity).toBeLessThan(20000);
        expect(profile?.metaAllocatedBytes).toBe((profile?.metaCapacity ?? 0) * 17 * 4);
    });

    maybeTest('grows past an unaligned metadata capacity without losing row fields or content', async () => {
        const rowCount = 95_000;
        const source = textEncoder.encode(JSON.stringify(
            Array.from({length: rowCount}, (_, index) => [
                `entry-${index}`,
                `reading-${index}`,
                'tag',
                'rule',
                index,
                [`definition-${index}`],
                index,
                'term-tag',
            ]),
        ));
        let processedRows = 0;
        await parseTermBankWithWasmChunks(
            source,
            3,
            (chunk) => {
                for (let i = 0; i < chunk.length; ++i) {
                    const index = processedRows + i;
                    const row = chunk[i];
                    if (
                        row.expression !== `entry-${index}` ||
                        row.reading !== `reading-${index}` ||
                        row.definitionTags !== 'tag' ||
                        row.rules !== 'rule' ||
                        row.termTags !== 'term-tag' ||
                        row.score !== index ||
                        row.sequence !== index ||
                        getContentString(row) !== `{"rules":"rule","definitionTags":"tag","termTags":"term-tag","glossary":["definition-${index}"]}`
                    ) {
                        throw new Error(`Parsed row ${index} did not preserve its complete metadata and content`);
                    }
                }
                processedRows += chunk.length;
            },
            4096,
            {copyContentBytes: true},
        );
        const profile = consumeLastTermBankWasmParseProfile();

        expect(processedRows).toBe(rowCount);
        expect(profile?.rowCount).toBe(rowCount);
        expect(profile?.metaCapacity).toBeGreaterThanOrEqual(rowCount);
    });

    maybeTest('grows the content buffer while preserving a large row', async () => {
        const definition = 'x'.repeat(2 * 1024 * 1024);
        const [row] = await parseRows([
            ['large-content', '', '', '', 0, [definition], 1, ''],
        ]);
        const profile = consumeLastTermBankWasmParseProfile();

        expect(JSON.parse(getContentString(row)).glossary).toStrictEqual([definition]);
        expect(profile?.encodedContentBytes).toBe(row.termEntryContentBytes.byteLength);
        expect(profile?.initialContentBytesPerRow).toBe(48);
        expect(profile?.contentCapacity).toBeGreaterThanOrEqual(row.termEntryContentBytes.byteLength);
        expect(profile?.contentCapacity).toBeLessThan(4 * 1024 * 1024);
    });

    maybeTest('reports the normalized initial content capacity hint', async () => {
        await parseRows(
            [['capacity-hint', '', '', '', 0, ['definition'], 1, '']],
            {initialContentBytesPerRow: 768},
        );
        const profile = consumeLastTermBankWasmParseProfile();

        expect(profile?.initialContentBytesPerRow).toBe(512);
        expect(profile?.encodedContentBytes).toBeGreaterThan(0);
        expect(profile?.contentCapacity).toBeGreaterThanOrEqual(profile?.encodedContentBytes ?? Infinity);
    });

    maybeTest('falls back to normalization for formatted glossary JSON', async () => {
        const rows = await parseRowsJson(`[
            ["formatted", "formatted", "", "", 0, [ "same", { "type" : "text", "text" : "wrapped" } ], 1, ""],
            ["canonical", "canonical", "", "", 0, ["same", "wrapped"], 2, ""]
        ]`);

        expect(rows).toHaveLength(2);
        expect(getContentString(rows[0])).toBe(getContentString(rows[1]));
        expect(rows[0].termEntryContentHash1).toBe(rows[1].termEntryContentHash1);
        expect(rows[0].termEntryContentHash2).toBe(rows[1].termEntryContentHash2);
    });

    maybeTest('uses the same dedup hash pair as every JavaScript fallback path', async () => {
        const [row] = await parseRows([
            ['hash', 'hash', 'tag', 'rule', 7, ['hash definition'], 1, 'term-tag'],
        ]);
        const importer = new DictionaryImporter(new DictionaryImporterMediaLoader());
        const database = new DictionaryDatabase();
        const hashEntryContentBytesPair = /** @type {(this: DictionaryImporter, bytes: Uint8Array) => [number, number]} */ (
            Reflect.get(importer, '_hashEntryContentBytesPair')
        );
        const hashEntryContent = /** @type {(this: DictionaryDatabase, contentJson: string) => string} */ (
            Reflect.get(database, '_hashEntryContent')
        );
        const contentString = getContentString(row);
        const expectedHashPair = [
            row.termEntryContentHash1,
            row.termEntryContentHash2,
        ];

        expect(hashTermEntryContentBytesPair(row.termEntryContentBytes)).toEqual(expectedHashPair);
        expect(hashEntryContentBytesPair.call(importer, row.termEntryContentBytes)).toEqual(expectedHashPair);
        expect(hashEntryContent.call(database, contentString)).toBe(
            `${(row.termEntryContentHash1 ?? 0).toString(16).padStart(8, '0')}` +
            `${(row.termEntryContentHash2 ?? 0).toString(16).padStart(8, '0')}`,
        );
    });

    maybeTest('does not collapse structured-content objects into text glossary content', async () => {
        const structuredGlossary = {
            content: [{tag: 'span', content: 'structured definition'}],
            type: 'structured-content',
        };
        const [row] = await parseRows([
            ['structured', 'structured', '', '', 0, [structuredGlossary], 1, ''],
        ]);

        const content = getContentString(row);
        expect(content).toContain('"type":"structured-content"');
        expect(content).toContain('"structured definition"');
        expect(content).not.toBe('{"rules":"","definitionTags":"","termTags":"","glossary":["structured definition"]}');
    });

    maybeTest('preserves the first compact glossary list and later structured siblings', async () => {
        const structuredGlossary = [{
            type: 'structured-content',
            content: [
                {
                    content: [
                        {content: 'plain glossary', tag: 'li'},
                        {content: 'escaped "quote" and あ', tag: 'li'},
                    ],
                    data: {content: 'glossary'},
                    lang: 'en',
                    style: {listStyleType: 'circle'},
                    tag: 'ul',
                },
                {content: 'later sibling', tag: 'span'},
            ],
        }];
        const [row] = await parseRows([
            ['structured', 'structured', '', '', 0, structuredGlossary, 1, ''],
        ], {validateGlossaryTypes: true});

        expect(JSON.parse(getContentString(row)).glossary).toEqual(structuredGlossary);
        expect(row.glossaryMayContainMedia).toBe(false);
    });

    maybeTest('resumes generic validation after a long compact-list prefix with a changed late style', async () => {
        const glossary = [{
            type: 'structured-content',
            content: [
                {
                    content: Array.from({length: 1024}, (_, index) => ({content: `near miss ${index}`, tag: 'li'})),
                    data: {content: 'glossary'},
                    lang: 'en',
                    style: {listStyleType: 'disc'},
                    tag: 'ul',
                },
                {content: 'later sibling', tag: 'span'},
            ],
        }];
        const [row] = await parseRows([
            ['late-style', 'late-style', '', '', 0, glossary, 1, ''],
        ], {validateGlossaryTypes: true});

        expect(JSON.parse(getContentString(row)).glossary).toEqual(glossary);
        expect(row.glossaryMayContainMedia).toBe(false);
    });

    maybeTest('keeps media markers and whitespace on the general structured-content path', async () => {
        const mediaGlossary = [{
            type: 'structured-content',
            content: [{
                content: [{content: 'image', tag: 'li'}],
                data: {content: 'glossary'},
                lang: 'en',
                style: {listStyleType: 'circle'},
                tag: 'ul',
            }],
        }];
        const mediaRow = (await parseRows([
            ['media', 'media', '', '', 0, mediaGlossary, 1, ''],
        ], {validateGlossaryTypes: true}))[0];
        expect(mediaRow.glossaryMayContainMedia).toBe(true);

        const spaced = '[ ["space","space","","",0,[{"type":"structured-content","content":[ {"content":[{"content":"plain","tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},{"content":"sibling","tag":"span"}]}],1,""] ]';
        const [spacedRow] = await parseRowsJson(spaced, true);
        expect(JSON.parse(getContentString(spacedRow)).glossary).toEqual([{
            type: 'structured-content',
            content: [
                {
                    content: [{content: 'plain', tag: 'li'}],
                    data: {content: 'glossary'},
                    lang: 'en',
                    style: {listStyleType: 'circle'},
                    tag: 'ul',
                },
                {content: 'sibling', tag: 'span'},
            ],
        }]);

        // Pretty-printed multiline CRLF structured-content JSON minifies & tokenizes round-trip.
        const prettyGlossary = [
            {
                type: 'structured-content',
                content: [
                    {
                        tag: 'div',
                        data: {content: 'sense'},
                        content: [
                            {tag: 'span', content: 'literal   spaces  and "quotes" and \u65e5\u672c'},
                            {tag: 'div', content: [{tag: 'span', content: 'nested detail'}]},
                        ],
                    },
                ],
            },
        ];
        const prettyBank = JSON.stringify([['pretty', 'ぷりてぃ', '', '', 0, prettyGlossary, 1, '']], null, 4).replace(/\n/g, '\r\n');
        const [prettyRow] = await parseRowsJson(prettyBank, true);
        expect(JSON.parse(getContentString(prettyRow)).glossary).toEqual(prettyGlossary);
        expect(prettyRow.glossaryMayContainMedia).toBe(false);

        // Pretty-printed content-first structured-content (mode 2) must not alias SIMD128 stores.
        const prettyContentFirst = [
            {
                content: [
                    {tag: 'div', content: 'prefix-text-before-brace'},
                    {tag: 'span', content: 'second-span-value-with-日本語'},
                    {tag: 'div', content: [{tag: 'span', content: 'deeply nested item'}]},
                ],
                type: 'structured-content',
            },
        ];
        const prettyCfBank = JSON.stringify([['pretty-cf', 'ぷりてぃ', '', '', 0, prettyContentFirst, 2, '']], null, 4).replace(/\n/g, '\r\n');
        const [prettyCfRow] = await parseRowsJson(prettyCfBank, true);
        expect(JSON.parse(getContentString(prettyCfRow)).glossary).toEqual(prettyContentFirst);

        // Pretty-printed structured-content that does not shrink under tokenization keeps exact minified JSON.
        const prettyNoShrink = [{
            type: 'structured-content',
            content: 'x'.repeat(80),
        }];
        const prettyNoShrinkBank = JSON.stringify([['pretty-ns', '', '', '', 0, prettyNoShrink, 3, '']], null, 4);
        const [prettyNoShrinkRow] = await parseRowsJson(prettyNoShrinkBank, true);
        expect(JSON.parse(getContentString(prettyNoShrinkRow)).glossary).toEqual(prettyNoShrink);

        const changedStyle = [{
            type: 'structured-content',
            content: [{
                content: [{content: 'changed style', tag: 'li'}],
                data: {content: 'glossary'},
                lang: 'en',
                style: {listStyleType: 'disc'},
                tag: 'ul',
            }],
        }];
        const [changedStyleRow] = await parseRows([
            ['changed-style', 'changed-style', '', '', 0, changedStyle, 1, ''],
        ], {validateGlossaryTypes: true});
        expect(JSON.parse(getContentString(changedStyleRow)).glossary).toEqual(changedStyle);
    });

    maybeTest('rejects malformed compact-list leaves and later siblings before dispatching a chunk', async () => {
        const malformed = '[ ["term","term","","",0,[{"type":"structured-content","content":[{"content":[{"content":"leaf" "tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},{"content":"sibling","tag":"span"}]}],1,""] ]';
        await expect(parseRowsJson(malformed, true)).rejects.toThrow(/term-bank parser failed/);

        const malformedSibling = '[ ["term","term","","",0,[{"type":"structured-content","content":[{"content":[{"content":"leaf","tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},{"content":"sibling" "tag":"span"}]}],1,""] ]';
        await expect(parseRowsJson(malformedSibling, true)).rejects.toThrow(/term-bank parser failed/);

        const invalidLaterType = String.raw`[["term","term","","",0,[{"type":"structured-content","content":[{"content":[{"content":"leaf","tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"}],"type":"text"}],1,""]]`;
        await expect(parseRowsJson(invalidLaterType, true)).rejects.toThrow(/term-bank parser failed/);

        const invalidLaterContent = String.raw`[["term","term","","",0,[{"type":"structured-content","content":[{"content":[{"content":"leaf","tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"}],"content":null}],1,""]]`;
        await expect(parseRowsJson(invalidLaterContent, true)).rejects.toThrow(/term-bank parser failed/);

        const escapedImageMarker = String.raw`[["image","image","","",0,[{"type":"structured-content","content":[{"content":[{"content":"\u0069mage","tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"}]}],1,""]]`;
        const [escapedImageRow] = await parseRowsJson(escapedImageMarker, true);
        expect(escapedImageRow.glossaryMayContainMedia).toBe(true);
    });

    maybeTest('preserves strict compact table-cell glossary shapes and near misses', async () => {
        /**
         * @param {string} textAlign
         * @param {string} tag
         * @param {unknown} content
         * @returns {Array<unknown>}
         */
        const makeCellGlossary = (textAlign, tag, content) => [{
            type: 'structured-content',
            content: [{
                tag: 'table',
                content: [{
                    tag: 'tr',
                    content: [{style: {textAlign}, tag, content}],
                }],
            }],
        }];
        const leftCell = makeCellGlossary('left', 'td', [{tag: 'div', content: ['literal "quote" and あ']}]);
        const centerHeader = makeCellGlossary('center', 'th', ['header']);
        const rows = await parseRows([
            ['left-cell', 'left-cell', '', '', 0, leftCell, 1, ''],
            ['center-header', 'center-header', '', '', 0, centerHeader, 2, ''],
        ], {validateGlossaryTypes: true});

        expect(rows).toHaveLength(2);
        expect(JSON.parse(getContentString(rows[0])).glossary).toEqual(leftCell);
        expect(JSON.parse(getContentString(rows[1])).glossary).toEqual(centerHeader);
        expect(rows.every((row) => row.glossaryMayContainMedia === false)).toBe(true);

        const nearMisses = await parseRows([
            ['right-alignment', 'right-alignment', '', '', 0, makeCellGlossary('right', 'td', ['near miss']), 3, ''],
            ['other-tag', 'other-tag', '', '', 0, makeCellGlossary('left', 'span', ['near miss']), 4, ''],
        ], {validateGlossaryTypes: true});
        expect(JSON.parse(getContentString(nearMisses[0])).glossary).toEqual(makeCellGlossary('right', 'td', ['near miss']));
        expect(JSON.parse(getContentString(nearMisses[1])).glossary).toEqual(makeCellGlossary('left', 'span', ['near miss']));

        const whitespace = String.raw`[["space","space","","",0,[{"type":"structured-content","content":[{"style": {"textAlign":"left"},"tag":"td","content":["whitespace"]}]}],5,""]]`;
        const [whitespaceRow] = await parseRowsJson(whitespace, true);
        expect(JSON.parse(getContentString(whitespaceRow)).glossary[0].content[0].style.textAlign).toBe('left');

        const duplicateTag = String.raw`[["duplicate-tag","duplicate-tag","","",0,[{"type":"structured-content","content":[{"style":{"textAlign":"left"},"tag":"td","content":["first"],"tag":"span"}]}],6,""]]`;
        const [duplicateTagRow] = await parseRowsJson(duplicateTag, true);
        expect(JSON.parse(getContentString(duplicateTagRow)).glossary[0].content[0].tag).toBe('span');

        const duplicateType = String.raw`[["duplicate-type","duplicate-type","","",0,[{"type":"structured-content","content":[{"style":{"textAlign":"left"},"tag":"td","content":["text"]}],"type":"structured-content"}],7,""]]`;
        const [duplicateTypeRow] = await parseRowsJson(duplicateType, true);
        expect(JSON.parse(getContentString(duplicateTypeRow)).glossary[0].type).toBe('structured-content');

        const mediaAfterCell = [{
            type: 'structured-content',
            content: [
                {style: {textAlign: 'left'}, tag: 'td', content: ['before image']},
                {tag: 'img', path: 'img/table-cell.png'},
            ],
        }];
        const [mediaRow] = await parseRows([
            ['media-after-cell', 'media-after-cell', '', '', 0, mediaAfterCell, 8, ''],
        ], {validateGlossaryTypes: true});
        expect(JSON.parse(getContentString(mediaRow)).glossary).toEqual(mediaAfterCell);
        expect(mediaRow.glossaryMayContainMedia).toBe(true);

        const malformedAfterCell = String.raw`[["malformed","malformed","","",0,[{"type":"structured-content","content":[{"style":{"textAlign":"left"},"tag":"td","content":["text"],}]}],9,""]]`;
        await expect(parseRowsJson(malformedAfterCell, true)).rejects.toThrow(/term-bank parser failed/);
    });

    maybeTest('respects maximum nesting around compact table-cell recognition', async () => {
        /**
         * @param {number} depth
         * @returns {unknown[]}
         */
        const makeRowAtNestedDepth = (depth) => {
            /** @type {unknown} */
            let cell = {style: {textAlign: 'left'}, tag: 'td', content: 'nested'};
            for (let i = 0; i < depth; ++i) { cell = [cell]; }
            return ['nested-cell', 'nested-cell', '', '', 0, [{
                type: 'structured-content',
                content: [cell],
            }], 1, ''];
        };

        const [atLimit] = await parseRows([makeRowAtNestedDepth(251)], {validateGlossaryTypes: true});
        expect(JSON.parse(getContentString(atLimit)).glossary[0].type).toBe('structured-content');
        await expect(parseRows([makeRowAtNestedDepth(252)], {validateGlossaryTypes: true})).rejects.toThrow(/term-bank parser failed/);
    });

    maybeTest('preserves structured string, data and ruby fields, image hints and following keys', /** @returns {Promise<void>} */ async () => {
        const cases = [
            {node: '{"content": "left"},{"content": "right"}', media: false},
            {node: '{"content": "\\u0069mg", "content": "next"}', media: true},
            {node: '{"content": {"content": "child"},"tag":"span"}', media: false},
            {node: '{"content":"unchanged","tag":"span"}', media: false},
            {node: '{"data": {"content": "sense-group"}, "tag": "span", "content": "語"}', media: false},
            {node: '{"tag": "span", "data": {"content": "sense-group"}}', media: false},
            {node: '{"data": {"content": "sense-group"}, "data": {"content": "second"}}', media: false},
            {node: '{"data": {"content": "\\u0069mg"}, "tag": "span"}', media: true},
            {node: '{"data": {"content": "' + 'a'.repeat(32) + '"}, "tag": "span"}', media: false},
            {node: '{"data": {"content": "' + 'a'.repeat(33) + '"}, "tag": "span"}', media: false},
            {node: '{"tag": "ruby", "content": ["語", {"tag": "rt", "content": "ご"}]}', media: false},
            {node: '{"tag": "ruby", "content": ["img", {"tag": "rt", "content": "ご"}]}', media: true},
            {node: '{"tag": "ruby", "content": ["語", {"tag": "rt", "content": "\\u0069mage"}]}', media: true},
            {node: '{"tag": "ruby", "content": ["語", {"tag": "rt", "content": "ご"}], "tag": "span", "content": "last"}', media: false},
            {node: '{"tag": "ruby", "content": ["' + 'a'.repeat(94) + '", {"tag": "rt", "content": "x"}]}', media: false},
            {node: '{"tag": "ruby", "content": ["' + 'a'.repeat(95) + '", {"tag": "rt", "content": "x"}]}', media: false},
        ];
        for (const {node, media} of cases) {
            const glossary = '[{"type":"structured-content","content":[' + node + ']}]';
            const [row] = await parseRowsJson('[["term","","","",0,' + glossary + ',1,""]]', true);
            expect(JSON.parse(getContentString(row)).glossary).toEqual(JSON.parse(glossary));
            expect(row.glossaryMayContainMedia).toBe(media);
        }
    });

    maybeTest('validates delimiters and nesting around structured string, data and ruby fields', /** @returns {Promise<void>} */ async () => {
        /**
         * @param {string} node
         * @returns {string}
         */
        const bank = (node) => '[["term","","","",0,[{"type":"structured-content","content":[' + node + ']}],1,""]]';
        for (const node of [
            '{"content": "bad\\u00xy"}',
            '{"content": "a",}',
            '{"content": "a"} ,',
            '{"content": "a"} {"content": "b"}',
            '{"data": {"content": "sense-group"},}',
            '{"tag": "ruby", "content": ["語", {"tag": "rt", "content": "ご"}],}',
            '{"tag": "ruby", "content": ["語", {"tag": "rt", "content": "ご"},]}',
            '{"tag": "ruby", "content": ["語", {"tag": "rt", "content": "\\u00zz"}]}',
        ]) {
            await expect(parseRowsJson(bank(node), true)).rejects.toThrow(/term-bank parser failed/);
        }
        for (const {node, depth} of [
            {node: '{"content": "leaf"}', depth: 252},
            {node: '{"data": {"content": "sense-group"}, "tag": "span"}', depth: 251},
            {node: '{"tag": "ruby", "content": ["語", {"tag": "rt", "content": "ご"}]}', depth: 250},
        ]) {
            const atLimit = '['.repeat(depth) + node + ']'.repeat(depth);
            expect(await parseRowsJson(bank(atLimit), true)).toHaveLength(1);
            await expect(parseRowsJson(bank('[' + atLimit + ']'), true)).rejects.toThrow(/term-bank parser failed/);
        }
    });

    maybeTest('does not dispatch a buffered valid row before malformed data and ruby fast paths reject', async () => {
        const malformedNodes = [
            '{"data": {"content": "sense-group",}, "tag": "span"}',
            '{"data": {"content": "bad\\u00xy"}, "tag": "span"}',
            '{"data": {"content": "sense-group" "extra": 1}, "tag": "span"}',
            '{"tag": "ruby", "content": ["語", {"tag": "rt", "content": "ご"},]}',
            '{"tag": "ruby", "content": ["語", {"tag": "rt", "content": "bad\\u00zz"}]}',
            '{"tag": "ruby", "content": ["語", {"tag": "rt" "content": "ご"}]}',
        ];
        const validRow = '["buffered-valid","","","",0,[{"type":"structured-content","content":[{"data":{"content":"sense-group"},"tag":"span"}]}],1,""]';
        for (const [index, node] of malformedNodes.entries()) {
            const malformedRow = '["malformed-' + index + '","","","",0,[{"type":"structured-content","content":[' + node + ']}],2,""]';
            let chunkCount = 0;
            await expect(parseTermBankWithWasmColumnChunks(
                textEncoder.encode('[' + validRow + ',' + malformedRow + ']'),
                3,
                () => { ++chunkCount; },
                1,
                {validateGlossaryTypes: true},
            )).rejects.toThrow(/term-bank parser failed/);
            expect(chunkCount).toBe(0);
        }
    });

    maybeTest('reports exact image media markers without matching ordinary words', async () => {
        const rows = await parseRows([
            ['image-row', 'image-row', '', '', 0, [{type: 'image', path: 'image-row.png'}], 1, ''],
            ['img-row', 'img-row', '', '', 0, [{tag: 'div', content: [{tag: 'img', path: 'nested.png'}]}], 2, ''],
            ['word-row', 'word-row', '', '', 0, ['imagination and imagery'], 2, ''],
            ['quoted-row', 'quoted-row', '', '', 0, ['The literal token "image" is not media'], 3, ''],
        ]);

        expect(rows[0].glossaryMayContainMedia).toBe(true);
        expect(rows[1].glossaryMayContainMedia).toBe(true);
        expect(rows[2].glossaryMayContainMedia).toBe(false);
        expect(rows[3].glossaryMayContainMedia).toBe(false);
    });

    maybeTest('recognizes escaped glossary markers after checking their first byte', async () => {
        const rows = await parseRowsJson(String.raw`[
            ["escaped-first","", "", "", 0, [{"type":"\u0069mage","path":"one.png"}], 1, ""],
            ["escaped-later","", "", "", 0, [{"tag":"i\u006dg","path":"two.png"}], 2, ""],
            ["plain","", "", "", 0, ["", "other", "im\u0061gery"], 3, ""],
            ["text","", "", "", 0, [{"\u0074ype":"t\u0065xt","text":"wrapped"}], 4, ""]
        ]`);
        expect(rows.map(({glossaryMayContainMedia}) => glossaryMayContainMedia)).toStrictEqual([true, true, false, false]);
        expect(JSON.parse(getContentString(rows[3])).glossary).toStrictEqual(['wrapped']);
    });

    maybeTest('does not dispatch partial chunks when parsing malformed term-bank JSON', async () => {
        let chunkCount = 0;
        await expect(parseTermBankWithWasmChunks(
            textEncoder.encode('[["ok","ok","","",0,["ok"],1,""],not-json]'),
            3,
            () => { ++chunkCount; },
            1,
            {copyContentBytes: true},
        )).rejects.toThrow(/term-bank parser failed/);
        expect(chunkCount).toBe(0);
    });

    maybeTest.each([
        [2147483648, 2147483648],
        [-2147483649, -1],
    ])('preserves the safe-integer sequence domain beyond int32: %i', async (sequence, expected) => {
        let actual = null;
        await parseTermBankWithWasmColumnChunks(
            textEncoder.encode(JSON.stringify([['wide', 'wide', '', '', 0, ['definition'], sequence, '']])),
            3,
            (chunk) => { actual = chunk.sequenceList[0]; },
        );
        expect(actual).toBe(expected);
    });

    maybeTest.each([2147483648, -2147483649])('preserves finite score %i outside int32', async (score) => {
        const rows = await parseRows([['wide-score', '', '', '', score, ['definition'], 1, '']]);
        expect(rows).toHaveLength(1);
        expect(rows[0].score).toBe(score);
    });

    maybeTest.each([
        ['int32 endpoints', '-2147483648', '2147483647', -2147483648, 2147483647, 0],
        ['score overflow', '2147483648', '1', 2147483648, 1, 1],
        ['sequence overflow', '1', '2147483648', 1, 2147483648, 1],
        ['negative zero score', '-0', '0', -0, 0, 1],
        ['negative zero sequence', '0', '-0', 0, 0, 0],
        ['null sequence', '0', 'null', 0, -1, 0],
        ['missing sequence', '0', null, 0, -1, 0],
        ['decimal and exponent', '1.0', '1e0', 1, 1, 1],
    ])('preserves numeric semantics through an attempted fused parse: %s', async (_name, scoreToken, sequenceToken, score, sequence, fallbacks) => {
        const sequenceField = sequenceToken === null ? '' : ',' + sequenceToken + ',""';
        const source = '[["numeric","","","",' + scoreToken + ',["definition"]' + sequenceField + ']]';
        let rows = 0;
        await parseTermBankWithWasmColumnChunks(textEncoder.encode(source), 3, (chunk) => {
            rows += chunk.rowCount;
            expect([...chunk.scoreList]).toStrictEqual([score]);
            expect([...chunk.sequenceList]).toStrictEqual([sequence]);
        }, 64, {
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            computeContentHashes: true,
            prepareLookupIndexes: true,
            experimentalFusedSingleBank: true,
        });
        expect(rows).toBe(1);
        const profile = consumeLastTermBankWasmParseProfile();
        expect(profile?.fusedParseAttempts).toBe(1);
        expect(profile?.fusedParseFallbacks).toBe(fallbacks);
    });

    maybeTest('bounds and serializes pipelined chunk dispatch', async () => {
        /** @type {number[]} */
        const calls = [];
        /** @type {(value?: void|PromiseLike<void>) => void} */
        let releaseFirst = () => {};
        const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
        let active = 0;
        let maxActive = 0;
        const parsePromise = parseTermBankWithWasmChunks(
            textEncoder.encode(JSON.stringify([
                ['a', 'a', '', '', 0, ['a'], 1, ''],
                ['b', 'b', '', '', 0, ['b'], 2, ''],
                ['c', 'c', '', '', 0, ['c'], 3, ''],
            ])),
            3,
            async (_chunk, progress) => {
                ++active;
                maxActive = Math.max(maxActive, active);
                calls.push(progress.chunkIndex);
                if (progress.chunkIndex === 1) { await firstGate; }
                --active;
            },
            1,
            {copyContentBytes: true, maxPendingChunks: 2},
        );
        await vi.waitFor(() => { expect(calls).toStrictEqual([1]); });
        releaseFirst();
        await parsePromise;

        expect(calls).toStrictEqual([1, 2, 3]);
        expect(maxActive).toBe(1);
        expect(consumeLastTermBankWasmParseProfile()?.maxPendingChunks).toBe(2);
    });

    maybeTest.each([
        ['row', parseTermBankWithWasmChunks],
        ['column', parseTermBankWithWasmColumnChunks],
    ])('observes queued %s dispatch rejections after an earlier chunk fails', async (_kind, parseChunks) => {
        const source = textEncoder.encode(JSON.stringify([
            ['a', 'a', '', '', 0, ['a'], 1, ''],
            ['b', 'b', '', '', 0, ['b'], 2, ''],
            ['c', 'c', '', '', 0, ['c'], 3, ''],
        ]));
        const failure = new Error('chunk write failed');
        /** @type {number[]} */
        const calls = [];
        /** @type {unknown[]} */
        const unhandledRejections = [];
        /** @param {unknown} reason */
        const onUnhandledRejection = (reason) => { unhandledRejections.push(reason); };
        process.on('unhandledRejection', onUnhandledRejection);
        try {
            await expect(parseChunks(
                source,
                3,
                async (_chunk, progress) => {
                    calls.push(progress.chunkIndex);
                    if (progress.chunkIndex === 1) { throw failure; }
                },
                1,
                {copyContentBytes: true, maxPendingChunks: 2},
            )).rejects.toBe(failure);
            await new Promise((resolve) => { setTimeout(resolve, 0); });
            expect(calls).toStrictEqual([1]);
            expect(unhandledRejections).toStrictEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandledRejection);
        }
    });

    maybeTest('combines source arrays directly in WASM input memory', async () => {
        /** @type {ParsedRow[]} */
        const chunks = [];
        await parseTermBankWithWasmChunks(
            [
                textEncoder.encode(JSON.stringify([['a', 'a', '', '', 0, ['first'], 1, '']])),
                textEncoder.encode(JSON.stringify([['b', 'b', '', '', 0, ['second'], 2, '']])),
            ],
            3,
            (rows) => { chunks.push(...rows); },
            1,
            {copyContentBytes: true},
        );

        expect(chunks.map((row) => row.expression)).toStrictEqual(['a', 'b']);
        expect(chunks.map(getContentString)).toStrictEqual([
            '{"rules":"","definitionTags":"","termTags":"","glossary":["first"]}',
            '{"rules":"","definitionTags":"","termTags":"","glossary":["second"]}',
        ]);
    });

    maybeTest('fuses multi-bank parsing, content dedup, and lookup projection', async () => {
        const sources = [
            textEncoder.encode(JSON.stringify([
                ['first', '', '', '', 2, ['shared'], 11, ''],
                ['first', '', '', '', 3, ['shared'], 12, ''],
            ])),
            textEncoder.encode(JSON.stringify([
                ['second', 'reading', '', '', 4, ['distinct'], 13, ''],
            ])),
        ];
        /** @type {TermBankColumnChunk[]} */
        const chunks = [];
        await parseTermBankWithWasmColumnChunks(
            sources,
            3,
            (chunk) => { chunks.push(chunk); },
            8,
            {emitContentSlab: true, emitTokenBinaryContent: true, emitTermByteLists: false, singleChunk: true},
        );

        const [chunk] = chunks;
        expect(chunks).toHaveLength(1);
        if (typeof chunk.contentBytesBaseOffset !== 'number' || !(chunk.contentMetaList instanceof Uint32Array) || !(chunk.contentBytesBuffer instanceof Uint8Array)) {
            throw new Error('Expected fused content metadata');
        }
        const {contentBytesBaseOffset, contentMetaList, contentBytesBuffer} = chunk;
        expect(chunk.rowCount).toBe(3);
        expect(chunk.contentUniqueIndexList).toStrictEqual(new Uint32Array([0, 0, 1]));
        expect(chunk.contentDedupPlan?.uniqueRowIndexes).toStrictEqual(new Uint32Array([0, 2]));
        const uniqueSignatures = [0, 2].flatMap((rowIndex) => {
            const metaOffset = rowIndex * 4;
            const offset = contentBytesBaseOffset + contentMetaList[metaOffset];
            const length = contentMetaList[metaOffset + 1];
            return getContentSignatures(contentBytesBuffer.subarray(offset, offset + length));
        });
        expect(chunk.contentDedupPlan?.uniqueSignatures).toStrictEqual(Uint32Array.from(uniqueSignatures));
        expect(chunk.readingEqualsExpressionList).toStrictEqual(new Uint8Array([1, 1, 0]));
        expect(chunk.scoreList).toStrictEqual(new Int32Array([2, 3, 4]));
        expect(chunk.sequenceList).toStrictEqual(new Int32Array([11, 12, 13]));
        const plan = chunk.termRecordPreinternedPlan;
        const wasmBuffer = contentBytesBuffer.buffer;
        expect(wasmBuffer).toBeInstanceOf(SharedArrayBuffer);
        const sharedViews = /** @type {Array<[string, {buffer: ArrayBufferLike}|null]>} */ ([
            ['readingEqualsExpressionList', chunk.readingEqualsExpressionList],
            ['scoreList', chunk.scoreList],
            ['sequenceList', chunk.sequenceList],
            ['contentMetaList', contentMetaList],
            ['contentUniqueIndexList', chunk.contentUniqueIndexList],
            ['stringLengths', plan.stringLengths],
            ['stringOffsets', plan.stringOffsets ?? null],
            ['stringHashes', plan.stringHashes ?? null],
            ['stringsBuffer', plan.stringsBuffer],
            ['expressionIndexes', plan.expressionIndexes],
            ['readingIndexes', plan.readingIndexes],
        ]);
        for (const [name, view] of sharedViews) {
            expect(view?.buffer, name).toBe(wasmBuffer);
        }
        expect(chunk.contentDedupPlan?.uniqueRowIndexes.buffer).toBeInstanceOf(ArrayBuffer);
        expect(chunk.contentDedupPlan?.uniqueSignatures.buffer).toBeInstanceOf(ArrayBuffer);
        expect(plan.expressionIndexes[0]).toBe(plan.expressionIndexes[1]);
        expect(plan.readingIndexes[0]).toBe(plan.expressionIndexes[0]);
        expect(plan.readingIndexes[2]).not.toBe(plan.expressionIndexes[2]);
        const cloned = structuredClone(chunk);
        expect(cloned.contentBytesBaseOffset).toBe(contentBytesBaseOffset);
        if (!(cloned.contentBytesBuffer instanceof Uint8Array)) { throw new Error('Expected cloned content buffer'); }
        expect(cloned.contentBytesBuffer.buffer).toBeInstanceOf(SharedArrayBuffer);
        expect(cloned.termRecordPreinternedPlan.stringsBuffer.buffer).toBeInstanceOf(SharedArrayBuffer);
        const originalScore = chunk.scoreList[0];
        chunk.scoreList[0] = 123456;
        expect(cloned.scoreList[0]).toBe(123456);
        chunk.scoreList[0] = originalScore;
        expect(cloned.contentDedupPlan.uniqueSignatures).toStrictEqual(chunk.contentDedupPlan.uniqueSignatures);
        const profile = consumeLastTermBankWasmParseProfile();
        expect(profile?.rowDecodeMs).toBe(0);
        expect(profile?.nativeStringPlanMs).toBe(0);
        expect(profile?.recentContentDedupHitCount).toBe(1);

        /** @type {TermBankColumnChunk[]} */
        const version1Chunks = [];
        await parseTermBankWithWasmColumnChunks(
            sources,
            1,
            (version1Chunk) => { version1Chunks.push(version1Chunk); },
            8,
            {emitContentSlab: true, emitTokenBinaryContent: true, emitTermByteLists: false, singleChunk: true},
        );
        expect(version1Chunks[0].sequenceList).toStrictEqual(new Int32Array([-1, -1, -1]));
    });

    maybeTest.each([false, true])('compacts whole-group content metadata without changing row references (fallback=%s)', async (fallback) => {
        const rows = Array.from({length: 18}, (_, i) => [
            `word-${i}`,
i % 2 === 0 ? '' : `reading-${i}`,
'',
'',
fallback ? i + 0.5 : i,
            i % 3 === 0 ? [{type: 'image', path: 'image.png', width: 10, height: 20}] : [`meaning-${i % 3}`],
            i + 100,
            '',
        ]);
        const sources = [textEncoder.encode(JSON.stringify(rows.slice(0, 9))), textEncoder.encode(JSON.stringify(rows.slice(9)))];
        /**
         * @param {boolean} compactContentMetadata
         * @param {boolean} [singleChunk]
         * @returns {Promise<TermBankColumnChunk[]>}
         */
        const parse = async (compactContentMetadata, singleChunk = true) => {
            /** @type {TermBankColumnChunk[]} */
            const chunks = [];
            await parseTermBankWithWasmColumnChunks(sources, 3, (chunk) => {
                chunks.push(copyWasmBackedColumnChunk(chunk));
            }, 6, {
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                emitTermByteLists: false,
                mediaHintFastScan: true,
                singleChunk,
                compactContentMetadata,
                prepareLookupIndexes: true,
            });
            return chunks;
        };
        const [baseline] = await parse(false);
        const [compact] = await parse(true);
        const profile = consumeLastTermBankWasmParseProfile();
        expect(compact.contentMetaByUniqueIndex).toBe(true);
        expect(compact.contentMetaList).toHaveLength(3 * 4);
        expect(compact.contentDedupPlan.pendingEpochs).toBeNull();
        expect(compact.contentDedupPlan.pendingIndexes).toBeNull();
        expect(compact.contentDedupPlan.pendingSpanOffsetsScratch).toBeUndefined();
        expect(compact.contentDedupPlan.pendingSpanLengthsScratch).toBeUndefined();
        expect(profile?.compactContentMetadataGroups).toBe(1);
        expect(profile?.compactContentMetadataBytesAvoided).toBe((18 - 3) * 16);
        expect(profile?.fusedParseFallbacks).toBe(fallback ? 1 : 0);
        for (const field of ['rowCount', 'scoreList', 'sequenceList', 'readingEqualsExpressionList', 'contentUniqueIndexList', 'contentBytesBuffer', 'mediaRows', 'termRecordPreinternedPlan', 'preparedLookupIndexes']) {
            expect(Reflect.get(compact, field), field).toStrictEqual(Reflect.get(baseline, field));
        }
        const compactMetas = compact.contentMetaList;
        const baselineMetas = baseline.contentMetaList;
        const ids = compact.contentUniqueIndexList;
        if (!(compactMetas instanceof Uint32Array) || !(baselineMetas instanceof Uint32Array) || ids === null) {
            throw new Error('Missing content metadata');
        }
        for (let row = 0; row < rows.length; ++row) {
            expect(compactMetas.subarray(ids[row] * 4, ids[row] * 4 + 4)).toStrictEqual(baselineMetas.subarray(row * 4, row * 4 + 4));
        }
        const expected = new Uint32Array(compactMetas);
        // Worker transfer and the next parse must not retain the reusable heap.
        const transferred = structuredClone(compact, {transfer: [(compactMetas.buffer)]});
        expect(compactMetas.byteLength).toBe(0);
        expect(transferred.contentMetaByUniqueIndex).toBe(true);
        const split = await parse(true, false);
        expect(split).toHaveLength(3);
        for (const chunk of split) {
            expect(chunk.contentMetaByUniqueIndex).not.toBe(true);
            expect(chunk.contentMetaList).toHaveLength(chunk.rowCount * 4);
        }
        expect(transferred.contentMetaList).toStrictEqual(expected);
    });

    maybeTest('keeps dense content metadata row-indexed when compacting would save less than half', async () => {
        const source = textEncoder.encode(JSON.stringify([
            ['first', '', '', '', 0, ['one'], 1, ''],
            ['second', '', '', '', 0, ['two'], 2, ''],
            ['third', '', '', '', 0, ['one'], 3, ''],
        ]));
        await parseTermBankWithWasmColumnChunks([source, source], 3, (chunk) => {
            expect(chunk.contentMetaByUniqueIndex).toBe(true);
        }, 10, {emitContentSlab: true, emitTokenBinaryContent: true, compactContentMetadata: true, singleChunk: true});
        await parseTermBankWithWasmColumnChunks(source, 3, (chunk) => {
            expect(chunk.contentMetaByUniqueIndex).not.toBe(true);
            expect(chunk.contentMetaList).toHaveLength(12);
        }, 10, {emitContentSlab: true, emitTokenBinaryContent: true, compactContentMetadata: true, singleChunk: true});
        expect(consumeLastTermBankWasmParseProfile()?.compactContentMetadataGroups).toBe(0);
    });

    maybeTest('encodes parser-owned lookup sidecars byte-identically in WASM', async () => {
        const sources = [
            textEncoder.encode(JSON.stringify([
                ['first', '', '', '', 1, ['one'], 10, ''],
                ['first', 'reading', '', '', 2, ['two'], 10, ''],
            ])),
            textEncoder.encode(JSON.stringify([
                ['second', 'reading', '', '', 3, ['three'], 11, ''],
                ['third', '', '', '', 4, ['four'], -1, ''],
            ])),
        ];
        let result = null;
        await parseTermBankWithWasmColumnChunks(
            sources,
            3,
            (chunk) => { result = copyWasmBackedColumnChunk(chunk); },
            8,
            {
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                emitTermByteLists: false,
                prepareLookupIndexes: true,
                singleChunk: true,
            },
        );
        const chunk = /** @type {ReturnType<typeof copyWasmBackedColumnChunk>} */ (/** @type {unknown} */ (result));
        const nativeBytes = chunk.preparedLookupIndexes?.get(`0:${chunk.rowCount}`)?.bytes;
        const javascriptBytes = encodePersistedTermLookupIndexFromPreinternedPlan(
            chunk.termRecordPreinternedPlan,
            chunk.readingEqualsExpressionList,
            chunk.sequenceList,
            chunk.rowCount,
        );

        expect(nativeBytes).toStrictEqual(javascriptBytes);
        if (typeof nativeBytes === 'undefined') { throw new Error('Expected native lookup bytes'); }
        const {base, derived} = splitPersistedTermLookupIndex(nativeBytes);
        expect(getNativeTermLookupEncoding(nativeBytes)).toStrictEqual({
            baseLength: base.byteLength,
            derivedLength: derived.byteLength,
            baseHash: hashTermKeyBytes(base),
            derivedHash: hashTermKeyBytes(derived),
        });
        expect(chunk.preparedLookupIndexes?.get(`0:${chunk.rowCount}`)?.preinternedPlan).toBe(
            chunk.termRecordPreinternedPlan,
        );
        expect(chunk.termRecordPreinternedPlan.stringOffsets).toBeUndefined();
        expect(chunk.termRecordPreinternedPlan.stringHashes).toBeUndefined();
        expect(consumeLastTermBankWasmParseProfile()?.lookupIndexEncodeMs).toBeGreaterThanOrEqual(0);
    });

    maybeTest('encodes single-source native plans and leaves escaped plans to the fallback', async () => {
        /**
         * @param {string} expression
         * @returns {Promise<ReturnType<typeof copyWasmBackedColumnChunk>>}
         */
        const parsePrepared = async (expression) => {
            let result = null;
            await parseTermBankWithWasmColumnChunks(
                textEncoder.encode(JSON.stringify([
                    [expression, '', '', '', 1, ['one'], 10, ''],
                    ['second', 'reading', '', '', 2, ['two'], 11, ''],
                ])),
                3,
                (chunk) => { result = copyWasmBackedColumnChunk(chunk); },
                8,
                {
                    emitContentSlab: true,
                    emitTokenBinaryContent: true,
                    emitTermByteLists: false,
                    prepareLookupIndexes: true,
                    singleChunk: true,
                },
            );
            return /** @type {ReturnType<typeof copyWasmBackedColumnChunk>} */ (/** @type {unknown} */ (result));
        };
        const nativeChunk = await parsePrepared('first');
        const nativeBytes = nativeChunk.preparedLookupIndexes?.get('0:2')?.bytes;
        expect(nativeBytes).toStrictEqual(encodePersistedTermLookupIndexFromPreinternedPlan(
            nativeChunk.termRecordPreinternedPlan,
            nativeChunk.readingEqualsExpressionList,
            nativeChunk.sequenceList,
            nativeChunk.rowCount,
        ));

        const escapedChunk = await parsePrepared('escaped\\expression');
        expect(escapedChunk.preparedLookupIndexes?.get('0:2')?.bytes).toStrictEqual(
            encodePersistedTermLookupIndexFromPreinternedPlan(
                escapedChunk.termRecordPreinternedPlan,
                escapedChunk.readingEqualsExpressionList,
                escapedChunk.sequenceList,
                escapedChunk.rowCount,
            ),
        );
    });

    maybeTest('keeps native lookup encoding byte-identical across dense mixed columns', async () => {
        const rows = Array.from({length: 2048}, (_, row) => {
            const expression = `term-${row % 317}`;
            const reading = row % 5 === 0 ? '' : `reading-${row % 193}`;
            const sequence = row % 7 === 0 ? -1 : row % 251;
            return [expression, reading, '', '', row - 1024, [`definition-${row % 127}`], sequence, ''];
        });
        let result = null;
        await parseTermBankWithWasmColumnChunks(
            textEncoder.encode(JSON.stringify(rows)),
            3,
            (chunk) => { result = copyWasmBackedColumnChunk(chunk); },
            rows.length,
            {
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                emitTermByteLists: false,
                prepareLookupIndexes: true,
                singleChunk: true,
            },
        );
        const chunk = /** @type {ReturnType<typeof copyWasmBackedColumnChunk>} */ (/** @type {unknown} */ (result));
        expect(chunk.preparedLookupIndexes?.get(`0:${rows.length}`)?.bytes).toStrictEqual(
            encodePersistedTermLookupIndexFromPreinternedPlan(
                chunk.termRecordPreinternedPlan,
                chunk.readingEqualsExpressionList,
                chunk.sequenceList,
                chunk.rowCount,
            ),
        );
    });

    maybeTest('checks full content on recent signature collisions and ring wrap', async () => {
        // The varying byte is outside the sampled first, middle and last words.
        const ids = [0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7, 8, 0];
        const rows = ids.map((id, i) => [`term-${i}`, '', '', '', 0, [`prefix-${id}-abcdefghijklmnopqrstuv`], i, '']);
        const sources = [rows.slice(0, 8), rows.slice(8)].map((bank) => textEncoder.encode(JSON.stringify(bank)));
        /** @type {TermBankColumnChunk[]} */
        const chunks = [];
        await parseTermBankWithWasmColumnChunks(
            sources,
            3,
            (chunk) => { chunks.push(chunk); },
            rows.length,
            {emitContentSlab: true, emitTokenBinaryContent: true, singleChunk: true, experimentalValidatedGlossaryReuse: false},
        );
        expect(chunks).toHaveLength(1);
        expect(chunks[0].contentUniqueIndexList).toStrictEqual(Uint32Array.from(ids));
        // The last entry is nine rows away and must use the main dedup table.
        expect(consumeLastTermBankWasmParseProfile()?.recentContentDedupHitCount).toBe(8);
    });

    maybeTest('keeps recent exact matches on a normalized duplicate canonical', async () => {
        const objectGlossary = {type: 'text', text: 'same'};
        const sources = [
            textEncoder.encode(JSON.stringify([
                ['plain', '', '', '', 0, ['same'], 1, ''],
                ['object', '', '', '', 0, [objectGlossary], 2, ''],
            ])),
            textEncoder.encode(JSON.stringify([
                ['object-copy', '', '', '', 0, [objectGlossary], 3, ''],
            ])),
        ];
        /** @type {TermBankColumnChunk[]} */
        const chunks = [];
        await parseTermBankWithWasmColumnChunks(
            sources,
            3,
            (chunk) => { chunks.push(chunk); },
            8,
            {emitContentSlab: true, emitTokenBinaryContent: true, emitTermByteLists: false, singleChunk: true},
        );

        const [chunk] = chunks;
        if (!(chunk.contentMetaList instanceof Uint32Array)) { throw new Error('Expected content metadata'); }
        expect(chunk.contentUniqueIndexList).toStrictEqual(new Uint32Array([0, 0, 0]));
        expect(chunk.contentDedupPlan?.uniqueCount).toBe(1);
        expect(chunk.contentMetaList[0]).toBe(chunk.contentMetaList[4]);
        expect(chunk.contentMetaList[0]).toBe(chunk.contentMetaList[8]);
        expect(consumeLastTermBankWasmParseProfile()?.recentContentDedupHitCount).toBe(1);
    });

    maybeTest('keeps fused multi-bank columns equivalent to the established single-buffer path', async () => {
        const rows = [
            ['日本語', '', 'common tag', 'v1', -2147483648, ['plain', {type: 'text', text: 'normalized'}], null, 'tag-a'],
            ['escaped\\expression', 'escaped\\reading', '', '', 2147483647, ['slashes \\ and "quotes"'], 2147483647, ''],
            ['duplicate-a', '', '', '', 0, ['same'], 3, ''],
            ['duplicate-b', 'duplicate-b', '', '', 0, [{type: 'text', text: 'same'}], 4, ''],
            ['supplementary-𠮷', 'よし', '', '', -1, [true, false, null, 1.25], 5, ''],
        ];
        const sources = [
            textEncoder.encode(JSON.stringify(rows.slice(0, 2))),
            textEncoder.encode('[]'),
            textEncoder.encode(JSON.stringify(rows.slice(2))),
        ];
        /**
         * @param {Uint8Array|Uint8Array[]} source
         * @returns {Promise<ReturnType<typeof copyWasmBackedColumnChunk>>}
         */
        const parseStableChunk = async (source) => {
            /** @type {ReturnType<typeof copyWasmBackedColumnChunk>|null} */
            let result = null;
            await parseTermBankWithWasmColumnChunks(
                source,
                3,
                (chunk) => { result = copyWasmBackedColumnChunk(chunk); },
                16,
                {
                    emitContentSlab: true,
                    emitTokenBinaryContent: true,
                    emitTermByteLists: false,
                    singleChunk: true,
                },
            );
            if (result === null) { throw new Error('Expected a parsed column chunk'); }
            return result;
        };
        /**
         * @param {TermBankColumnChunk} chunk
         * @returns {number[][]}
         */
        const getContentRows = (chunk) => {
            if (!(chunk.contentMetaList instanceof Uint32Array) || !(chunk.contentBytesBuffer instanceof Uint8Array)) {
                throw new Error('Expected shared content metadata');
            }
            const result = [];
            for (let i = 0; i < chunk.rowCount; ++i) {
                const metaOffset = i * 4;
                const offset = chunk.contentMetaList[metaOffset];
                const length = chunk.contentMetaList[metaOffset + 1];
                result.push([...chunk.contentBytesBuffer.subarray(offset, offset + length)]);
            }
            return result;
        };
        /**
         * @param {TermBankColumnChunk} chunk
         * @returns {number[][]}
         */
        const getPlanStrings = (chunk) => {
            const {stringLengths, stringOffsets, stringsBuffer} = chunk.termRecordPreinternedPlan;
            if (!(stringOffsets instanceof Uint32Array)) { throw new Error('Expected string offsets'); }
            return Array.from(stringLengths, (length, index) => (
                [...stringsBuffer.subarray(stringOffsets[index] ?? 0, (stringOffsets[index] ?? 0) + length)]
            ));
        };

        const fused = await parseStableChunk(sources);
        const established = await parseStableChunk(textEncoder.encode(JSON.stringify(rows)));
        expect(fused.rowCount).toBe(established.rowCount);
        expect(fused.readingEqualsExpressionList).toStrictEqual(established.readingEqualsExpressionList);
        expect(fused.scoreList).toStrictEqual(established.scoreList);
        expect(fused.sequenceList).toStrictEqual(established.sequenceList);
        expect(fused.contentHash1List).toStrictEqual(established.contentHash1List);
        expect(fused.contentHash2List).toStrictEqual(established.contentHash2List);
        expect(fused.contentUniqueIndexList).toStrictEqual(established.contentUniqueIndexList);
        expect(getContentRows(fused)).toStrictEqual(getContentRows(established));
        expect(getPlanStrings(fused)).toStrictEqual(getPlanStrings(established));
        expect(fused.termRecordPreinternedPlan.stringHashes).toStrictEqual(established.termRecordPreinternedPlan.stringHashes);
        expect(fused.termRecordPreinternedPlan.expressionIndexes).toStrictEqual(established.termRecordPreinternedPlan.expressionIndexes);
        expect(fused.termRecordPreinternedPlan.readingIndexes).toStrictEqual(established.termRecordPreinternedPlan.readingIndexes);
    });

    maybeTest.each([[false, false], [true, false], [false, true], [true, true]])('preserves term fields when projecting only media hints (hints=%s, escaped=%s)', async (mediaHintFastScan, escapedReading) => {
        const sources = [
            textEncoder.encode(escapedReading ?
                '[["plain","\\u0070lain","","",1,["definition"],10,""]]' :
                '[["plain","plain","","",1,["definition"],10,""]]'),
            textEncoder.encode(JSON.stringify([
                ['image', '', '', '', -2, [{type: 'image', path: 'test.png'}], -1, ''],
                ['other', 'reading', '', 'v1', 3, ['other definition'], 12, ''],
                ['image copy', 'different', '', '', 4, [{type: 'image', path: 'test.png'}], 13, ''],
            ])),
        ];
        /**
         * @param {boolean} emitTermByteLists
         * @returns {Promise<ReturnType<typeof copyWasmBackedColumnChunk>>}
         */
        const parseStableChunk = async (emitTermByteLists) => {
            let result = null;
            await parseTermBankWithWasmColumnChunks(sources, 3, (chunk) => {
                result = copyWasmBackedColumnChunk(chunk);
            }, 8, {
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                emitTermByteLists,
                mediaHintFastScan,
                prepareLookupIndexes: true,
                singleChunk: true,
            });
            expect(consumeLastTermBankWasmParseProfile()?.fusedParseFallbacks ?? 0).toBe(escapedReading ? 1 : 0);
            return /** @type {ReturnType<typeof copyWasmBackedColumnChunk>} */ (/** @type {unknown} */ (result));
        };
        const projected = await parseStableChunk(true);
        const mediaOnly = await parseStableChunk(false);
        for (const key of /** @type {const} */ ([
            'rowCount',
            'readingEqualsExpressionList',
            'scoreList',
            'sequenceList',
            'contentBytesBuffer',
            'contentMetaList',
            'contentUniqueIndexList',
            'termRecordPreinternedPlan',
            'mediaRows',
        ])) {
            expect(mediaOnly[key]).toStrictEqual(projected[key]);
        }
        expect(mediaOnly.preparedLookupIndexes?.get('0:4')?.bytes).toStrictEqual(
            projected.preparedLookupIndexes?.get('0:4')?.bytes,
        );
        expect(mediaOnly.readingEqualsExpressionList).toStrictEqual(new Uint8Array([escapedReading ? 0 : 1, 1, 0, 0]));
        expect(mediaOnly.mediaRows).toHaveLength(mediaHintFastScan ? 1 : 0);
    });

    maybeTest('preserves media hints in the fused multi-bank path', async () => {
        const sources = [
            textEncoder.encode(JSON.stringify([
                ['plain', '', '', '', 1, ['definition'], 1, ''],
                ['image', '', '', '', 2, [{type: 'image', path: 'test.png'}], 2, ''],
            ])),
            textEncoder.encode(JSON.stringify([
                ['other', '', '', '', 3, ['other definition'], 3, ''],
            ])),
        ];
        /** @type {TermBankColumnChunk[]} */
        const chunks = [];
        await parseTermBankWithWasmColumnChunks(
            sources,
            3,
            (chunk) => { chunks.push(chunk); },
            8,
            {
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                emitTermByteLists: false,
                mediaHintFastScan: true,
                singleChunk: true,
            },
        );

        const [chunk] = chunks;
        expect(chunk.rowCount).toBe(3);
        expect(chunk.mediaRows).toHaveLength(1);
        expect(chunk.mediaRows[0].index).toBe(1);
        expect(chunk.mediaRows[0].row.glossaryMayContainMedia).toBe(true);
        expect(chunk.contentUniqueIndexList).toStrictEqual(new Uint32Array([0, 1, 2]));
        const profile = consumeLastTermBankWasmParseProfile();
        expect(profile?.nativeStringPlanMs).toBe(0);
        expect(profile?.nativeStringPlanFallbackChunkCount).toBe(0);
    });

    maybeTest.each([false, true])('projects media once per exact content across chunks without dropping term rows (dedupe=%s)', async (dedupe) => {
        const imageA = [{type: 'image', path: 'a.png'}];
        const imageB = [{type: 'image', path: 'b.png'}];
        const rows = [
            ['first', '', '', '', 1, imageA, 1, ''],
            ['second', '', '', '', 2, imageA, 2, ''],
            ['third', '', '', '', 3, imageB, 3, ''],
            ['fourth', '', '', 'v1', 4, imageA, 4, ''],
            ['plain', '', '', '', 5, ['plain'], 5, ''],
            ['sixth', '', '', '', 6, imageB, 6, ''],
        ];
        /** @type {string[]} */
        const projected = [];
        /** @type {number[]} */
        const scores = [];
        /** @type {string[]} */
        const content = [];
        await parseTermBankWithWasmColumnChunks(textEncoder.encode(JSON.stringify(rows)), 3, (chunk) => {
            scores.push(...chunk.scoreList);
            const metas = chunk.contentMetaList;
            const bytes = chunk.contentBytesBuffer;
            if (!(metas instanceof Uint32Array) || !(bytes instanceof Uint8Array)) { throw new Error('Expected content slab'); }
            for (let i = 0; i < chunk.rowCount; ++i) {
                const offset = (chunk.contentBytesBaseOffset ?? 0) + metas[i * 4];
                content.push(getContentString({termEntryContentBytes: bytes.subarray(offset, offset + metas[i * 4 + 1])}));
            }
            for (const {row} of chunk.mediaRows) { projected.push(getContentString(row)); }
        }, 2, {
            emitContentSlab: true,
            emitTokenBinaryContent: dedupe,
            emitTermByteLists: false,
            mediaHintFastScan: true,
        });
        expect(scores).toEqual([1, 2, 3, 4, 5, 6]);
        expect(content).toHaveLength(6);
        expect(content[0]).toBe(content[1]);
        expect(content[2]).toBe(content[5]);
        expect(content[3]).not.toBe(content[0]);
        expect(projected).toHaveLength(dedupe ? 3 : 5);
        expect(projected.filter((value) => value.includes('a.png'))).toHaveLength(dedupe ? 2 : 3);
        expect(projected.filter((value) => value.includes('b.png'))).toHaveLength(dedupe ? 1 : 2);
    });

    maybeTest('treats an empty reading as the expression in minimal and columnar paths', async () => {
        const source = textEncoder.encode(JSON.stringify([
            ['expression', '', '', '', 4, ['definition'], 12, ''],
        ]));
        /** @type {ParsedRow[]} */
        const rows = [];
        await parseTermBankWithWasmChunks(
            source,
            3,
            (chunk) => { rows.push(...chunk); },
            1,
            {minimalDecode: true, reuseExpressionForReadingDecode: true},
        );
        /** @type {Array<Parameters<Parameters<typeof parseTermBankWithWasmColumnChunks>[2]>[0]>} */
        const columns = [];
        await parseTermBankWithWasmColumnChunks(source, 3, (chunk) => { columns.push(chunk); }, 1);

        expect(rows[0].readingEqualsExpression).toBe(true);
        expect(textDecoder.decode(rows[0].readingBytes)).toBe('expression');
        expect(columns[0].readingEqualsExpressionList[0]).toBe(1);
        expect(columns[0].readingBytesList[0]).toHaveLength(0);
        expect(columns[0].termRecordPreinternedPlan.readingIndexes[0]).toBe(
            columns[0].termRecordPreinternedPlan.expressionIndexes[0],
        );
    });

    maybeTest('builds native string plans equivalent to the JavaScript fallback across duplicates', async () => {
        const source = textEncoder.encode(JSON.stringify([
            ['003pwu', '00a5fa', '', '', 1, ['first collision'], 1, ''],
            ['00a5fa', '003pwu', '', '', 2, ['second collision'], 2, ''],
            ['same', 'same', '', '', 3, ['same token'], 3, ''],
            ['same', '', '', '', 4, ['empty reading'], 4, ''],
            ['other', 'same', '', '', 5, ['shared reading'], 5, ''],
        ]));

        /**
         * @param {boolean} useNativeStringPlan
         * @returns {Promise<TermStringPlanSnapshot>}
         */
        const parsePlan = async (useNativeStringPlan) => {
            /** @type {TermStringPlanSnapshot|null} */
            let snapshot = null;
            await parseTermBankWithWasmColumnChunks(
                source,
                3,
                (chunk) => {
                    const plan = chunk.termRecordPreinternedPlan;
                    if (plan.stringOffsets === undefined || plan.stringHashes === undefined) {
                        throw new Error('Expected complete preinterned string metadata');
                    }
                    const stringOffsets = plan.stringOffsets;
                    const stringHashes = plan.stringHashes;
                    snapshot = {
                        strings: Array.from(plan.stringLengths, (length, index) => {
                            const offset = stringOffsets[index];
                            if (offset === undefined) { throw new Error('Missing string offset'); }
                            return textDecoder.decode(plan.stringsBuffer.subarray(offset, offset + length));
                        }),
                        stringLengths: [...plan.stringLengths],
                        stringHashes: [...stringHashes],
                        stringOffsets: [...stringOffsets],
                        expressionIndexes: [...plan.expressionIndexes],
                        readingIndexes: [...plan.readingIndexes],
                        readingEqualsExpressionList: [...chunk.readingEqualsExpressionList],
                    };
                },
                8,
                {emitTermByteLists: false, useNativeStringPlan},
            );
            if (snapshot === null) { throw new Error('Expected a string plan'); }
            return snapshot;
        };

        const nativePlan = await parsePlan(true);
        const nativeProfile = consumeLastTermBankWasmParseProfile();
        const fallbackPlan = await parsePlan(false);
        const fallbackProfile = consumeLastTermBankWasmParseProfile();

        expect(nativePlan).toStrictEqual(fallbackPlan);
        expect(nativeProfile?.nativeStringPlanChunkCount).toBe(1);
        expect(nativeProfile?.nativeStringPlanFallbackChunkCount).toBe(0);
        expect(fallbackProfile?.nativeStringPlanChunkCount).toBe(0);
        expect(nativePlan?.strings).toContain('003pwu');
        expect(nativePlan?.strings).toContain('00a5fa');
        for (const value of ['003pwu', '00a5fa', 'same', 'other']) {
            const index = nativePlan.strings.indexOf(value);
            expect(index).toBeGreaterThanOrEqual(0);
            expect(nativePlan.stringHashes[index]).toBe(hashBytes(textEncoder.encode(value)));
        }
    });

    maybeTest('normalizes malformed unescaped expression and reading keys before indexing', async () => {
        const rawKeys = [
            {expression: [0x64, 0x75, 0x70], reading: [0x72, 0x65, 0x61, 0x64]},
            {expression: [0x64, 0x75, 0x70], reading: [0x72, 0x65, 0x61, 0x64]},
            {expression: [0x65, 0xff, 0x78], reading: [0x72, 0xe2, 0x82]},
            {expression: [0x80], reading: [0xc0, 0xaf]},
            {expression: [0xf0, 0x28, 0x8c, 0x28], reading: [0xed, 0xa0, 0x80]},
            {expression: [0x65, 0xef, 0xbf, 0xbd, 0x78], reading: []},
        ];
        /**
         * @param {string} value
         * @returns {Uint8Array}
         */
        const ascii = (value) => textEncoder.encode(value);
        const sourceParts = [ascii('[')];
        for (let i = 0; i < rawKeys.length; ++i) {
            const {expression, reading} = /** @type {typeof rawKeys[number]} */ (rawKeys[i]);
            if (i > 0) { sourceParts.push(ascii(',')); }
            sourceParts.push(
                ascii('["'),
                Uint8Array.from(expression),
                ascii('","'),
                Uint8Array.from(reading),
                ascii('","","",0,["row"],'),
                ascii(String(i + 1)),
                ascii(',""]'),
            );
        }
        sourceParts.push(ascii(']'));
        const source = new Uint8Array(sourceParts.reduce((total, part) => total + part.byteLength, 0));
        let sourceOffset = 0;
        for (const part of sourceParts) {
            source.set(part, sourceOffset);
            sourceOffset += part.byteLength;
        }
        const expectedExpressions = rawKeys.map(({expression}) => textEncoder.encode(textDecoder.decode(Uint8Array.from(expression))));
        const expectedReadings = rawKeys.map(({reading}) => textEncoder.encode(textDecoder.decode(Uint8Array.from(reading))));

        /**
         * @param {boolean} useNativeStringPlan
         * @param {boolean} fused
         * @returns {Promise<ReturnType<typeof copyWasmBackedColumnChunk>>}
         */
        const parsePlan = async (useNativeStringPlan, fused) => {
            let result = null;
            await parseTermBankWithWasmColumnChunks(
                source,
                3,
                (chunk) => { result = copyWasmBackedColumnChunk(chunk); },
                8,
                {
                    emitContentSlab: true,
                    emitTokenBinaryContent: true,
                    emitTermByteLists: true,
                    prepareLookupIndexes: true,
                    singleChunk: true,
                    useNativeStringPlan,
                    ...(fused ? {experimentalFusedSingleBank: true} : {}),
                },
            );
            return /** @type {ReturnType<typeof copyWasmBackedColumnChunk>} */ (/** @type {unknown} */ (result));
        };

        /** @type {Uint8Array|null} */
        let expectedLookupIndexBytes = null;
        for (const [native, fused] of [[true, false], [false, false], [true, true]]) {
            const chunk = await parsePlan(native, fused);
            const profile = consumeLastTermBankWasmParseProfile();
            if (fused) {
                expect(profile?.fusedParseAttempts).toBe(1);
                expect(profile?.fusedParseFallbacks).toBe(1);
            } else if (native) {
                expect(profile?.nativeStringPlanFallbackChunkCount).toBe(1);
            } else {
                expect(profile?.nativeStringPlanChunkCount).toBe(0);
            }
            expect(chunk.expressionBytesList).toStrictEqual(expectedExpressions);
            expect(chunk.readingBytesList).toStrictEqual(expectedReadings);
            expect(chunk.readingEqualsExpressionList).toStrictEqual(new Uint8Array([0, 0, 0, 0, 0, 1]));
            expect(chunk.termRecordPreinternedPlan.expressionIndexes[0]).toBe(chunk.termRecordPreinternedPlan.expressionIndexes[1]);
            expect(chunk.termRecordPreinternedPlan.readingIndexes[0]).toBe(chunk.termRecordPreinternedPlan.readingIndexes[1]);
            expect(chunk.termRecordPreinternedPlan.expressionIndexes[2]).toBe(chunk.termRecordPreinternedPlan.expressionIndexes[5]);
            const indexBytes = encodePersistedTermLookupIndexFromPreinternedPlan(
                chunk.termRecordPreinternedPlan,
                chunk.readingEqualsExpressionList,
                chunk.sequenceList,
                chunk.rowCount,
            );
            if (expectedLookupIndexBytes === null) {
                expectedLookupIndexBytes = indexBytes;
            } else {
                expect(indexBytes).toStrictEqual(expectedLookupIndexBytes);
            }
            const index = parsePersistedTermLookupIndex(indexBytes);
            expect(findExactRows(index, /** @type {Uint8Array} */ (expectedExpressions[2]), 'expression')).toStrictEqual([2, 5]);
            for (let i = 0; i < rawKeys.length; ++i) {
                expect(findExactRows(index, /** @type {Uint8Array} */ (expectedExpressions[i]), 'expression')).toContain(i);
                if (expectedReadings[i]?.byteLength) {
                    expect(findExactRows(index, /** @type {Uint8Array} */ (expectedReadings[i]), 'reading')).toContain(i);
                }
            }
        }
    });

    maybeTest('emits equivalent import columns and decodes only media compatibility rows', async () => {
        const source = textEncoder.encode(JSON.stringify([
            ['escaped\\value', 'reading', '', '', -2, ['plain'], null, ''],
            ['image', '', '', '', 7, [{type: 'image', path: 'test.png'}], 8, ''],
            ['minimum-score', '', '', '', -2147483648, ['minimum'], 9, ''],
            ['maximum-values', '', '', '', 2147483647, ['maximum'], 2147483647, ''],
        ]));
        /** @type {TermBankColumnChunk[]} */
        const chunks = [];
        await parseTermBankWithWasmColumnChunks(
            source,
            3,
            (chunk) => { chunks.push(chunk); },
            8,
            {mediaHintFastScan: true},
        );
        const [chunk] = chunks;
        const plan = chunk.termRecordPreinternedPlan;
        if (!(plan.stringHashes instanceof Uint32Array)) { throw new Error('Expected string hashes'); }
        /** @type {number[]} */
        const stringOffsets = [];
        let offset = 0;
        for (const length of plan.stringLengths) {
            stringOffsets.push(offset);
            offset += length;
        }
        /**
         * @param {number} index
         * @returns {string}
         */
        const getPlanString = (index) => textDecoder.decode(
            plan.stringsBuffer.subarray(stringOffsets[index], stringOffsets[index] + plan.stringLengths[index]),
        );

        expect(chunk.rowCount).toBe(4);
        expect(chunk.scoreList).toStrictEqual(new Float64Array([-2, 7, -2147483648, 2147483647]));
        expect(chunk.sequenceList).toStrictEqual(new Int32Array([-1, 8, 9, 2147483647]));
        expect(getPlanString(plan.expressionIndexes[0])).toBe('escaped\\value');
        expect(getPlanString(plan.readingIndexes[0])).toBe('reading');
        expect(getPlanString(plan.expressionIndexes[1])).toBe('image');
        expect(plan.readingIndexes[1]).toBe(plan.expressionIndexes[1]);
        expect(chunk.mediaRows).toHaveLength(1);
        expect(chunk.mediaRows[0].index).toBe(1);
        expect(chunk.mediaRows[0].row.glossaryMayContainMedia).toBe(true);
        expect(getContentString({termEntryContentBytes: chunk.contentBytesList[0]})).toContain('"plain"');
        expect(plan.stringHashes[plan.expressionIndexes[0]]).toBe(hashBytes(textEncoder.encode('escaped\\value')));
        expect(plan.stringHashes[plan.expressionIndexes[1]]).toBe(hashBytes(textEncoder.encode('image')));
        const profile = consumeLastTermBankWasmParseProfile();
        expect(profile?.nativeStringPlanChunkCount).toBe(1);
        expect(profile?.nativeStringPlanFallbackChunkCount).toBe(0);
    });

    maybeTest('emits shared content slabs without allocating per-row content views', async () => {
        const source = textEncoder.encode(JSON.stringify([
            ['first', '', '', '', 1, ['same'], 1, ''],
            ['second', '', '', '', 2, ['same'], 2, ''],
            ['third', '', '', '', 3, ['different'], 3, ''],
            ['fourth', '', '', '', 4, ['different'], 4, ''],
        ]));
        /** @type {TermBankColumnChunk[]} */
        const chunks = [];
        await parseTermBankWithWasmColumnChunks(
            source,
            3,
            (chunk) => { chunks.push(chunk); },
            8,
            {emitContentSlab: true, emitTermByteLists: false},
        );

        const [chunk] = chunks;
        expect(chunk.contentBytesList).toHaveLength(0);
        expect(chunk.expressionBytesList).toHaveLength(0);
        expect(chunk.readingBytesList).toHaveLength(0);
        expect(chunk.contentHash1List).toHaveLength(0);
        expect(chunk.contentHash2List).toHaveLength(0);
        expect(chunk.contentMetaList).toBeInstanceOf(Uint32Array);
        expect(chunk.contentMetaList).toHaveLength(16);
        expect(chunk.contentBytesBuffer).toBeInstanceOf(Uint8Array);
        if (typeof chunk.contentBytesBaseOffset !== 'number' || !(chunk.contentMetaList instanceof Uint32Array) || !(chunk.contentBytesBuffer instanceof Uint8Array)) {
            throw new Error('Expected shared content slab metadata');
        }
        const {contentBytesBaseOffset, contentMetaList, contentBytesBuffer} = chunk;
        const contentStrings = [0, 1, 2, 3].map((index) => {
            const metaOffset = index * 4;
            const offset = contentBytesBaseOffset + contentMetaList[metaOffset];
            const length = contentMetaList[metaOffset + 1];
            return textDecoder.decode(contentBytesBuffer.subarray(offset, offset + length));
        });
        expect(contentStrings[0]).toBe(contentStrings[1]);
        expect(contentStrings[0]).toContain('"same"');
        expect(contentStrings[2]).toBe(contentStrings[3]);
        expect(contentStrings[2]).toContain('"different"');
        expect(contentStrings[2]).not.toBe(contentStrings[0]);
        expect(contentMetaList[2]).toBe(contentMetaList[6]);
        expect(contentMetaList[3]).toBe(contentMetaList[7]);
        expect(contentMetaList[10]).toBe(contentMetaList[14]);
        expect(contentMetaList[11]).toBe(contentMetaList[15]);
        expect(contentMetaList[0]).not.toBe(contentMetaList[4]);
        expect(contentMetaList[8]).not.toBe(contentMetaList[12]);
        expect(contentMetaList[8]).toBeGreaterThan(contentMetaList[0]);
        expect(chunk.contentUniqueIndexList).toBeNull();
        expect(chunk.contentDedupPlan).toBeNull();
        expect(chunk.useResolvedContentReferences).toBe(false);
    });

    maybeTest('keeps content hash pairs exact at SIMD dispatch and vector tail boundaries', async () => {
        const lengths = [17, 31, 32, 33, 63, 64, 65, 127, 128, 129, 255, 256, 257, 383, 384, 385, 511, 512, 513, 1023, 1024, 1025, 4095, 4096, 4097];
        const source = textEncoder.encode(JSON.stringify(lengths.map((length, index) => (
            ['hash-boundary-' + String(index), '', '', '', 0, ['x'.repeat(length - 17)], index, '']
        ))));
        /** @type {TermBankColumnChunk[]} */
        const chunks = [];
        await parseTermBankWithWasmColumnChunks(
            source,
            3,
            (chunk) => { chunks.push(chunk); },
            64,
            {emitContentSlab: true, emitTokenBinaryContent: true},
        );
        expect(chunks).toHaveLength(1);
        const [chunk] = chunks;
        if (typeof chunk.contentBytesBaseOffset !== 'number' || !(chunk.contentMetaList instanceof Uint32Array) || !(chunk.contentBytesBuffer instanceof Uint8Array)) {
            throw new Error('Expected token-binary hash metadata');
        }
        const {contentBytesBaseOffset, contentMetaList, contentBytesBuffer} = chunk;
        for (let index = 0; index < lengths.length; ++index) {
            const metaOffset = index * 4;
            const start = contentBytesBaseOffset + contentMetaList[metaOffset];
            const length = contentMetaList[metaOffset + 1];
            expect(length).toBe(lengths[index]);
            const bytes = contentBytesBuffer.subarray(start, start + length);
            expect(hashTermEntryContentBytesPair(bytes)).toEqual([
                contentMetaList[metaOffset + 2],
                contentMetaList[metaOffset + 3],
            ]);
        }
    });

    maybeTest('emits compact token-binary content with strict round-trip decoding', async () => {
        const source = textEncoder.encode(JSON.stringify([
            ['first', '', 'tag\\value', 'rule\\value', 1, ['same', {type: 'text', text: 'wrapped'}], 1, 'term-tag'],
            ['second', '', 'tag\\value', 'rule\\value', 2, ['same', 'wrapped'], 2, 'term-tag'],
            ['third', '', 'tag\\value', 'rule\\value', 3, ['different'], 3, 'term-tag'],
            ['fourth', '', 'tag\\value', 'rule\\value', 4, [{type: 'text', text: 'different'}], 4, 'term-tag'],
        ]));
        /** @type {TermBankColumnChunk[]} */
        const chunks = [];
        await parseTermBankWithWasmColumnChunks(
            source,
            3,
            (chunk) => { chunks.push(chunk); },
            8,
            {emitContentSlab: true, emitTokenBinaryContent: true},
        );

        const [chunk] = chunks;
        if (typeof chunk.contentBytesBaseOffset !== 'number' || !(chunk.contentMetaList instanceof Uint32Array) || !(chunk.contentBytesBuffer instanceof Uint8Array)) {
            throw new Error('Expected token-binary content metadata');
        }
        const {contentBytesBaseOffset, contentMetaList, contentBytesBuffer} = chunk;
        const contents = [0, 1].map((index) => {
            const metaOffset = index * 4;
            const offset = contentBytesBaseOffset + contentMetaList[metaOffset];
            const length = contentMetaList[metaOffset + 1];
            const bytes = contentBytesBuffer.subarray(offset, offset + length);
            return {bytes, decoded: decodeRawTermContentTokenBinary(bytes, textDecoder)};
        });
        expect(contents[0].decoded).toStrictEqual({
            rules: 'rule\\value',
            definitionTags: 'tag\\value',
            termTags: 'term-tag',
            glossaryJson: '["same","wrapped"]',
        });
        expect(contents[1].decoded).toStrictEqual(contents[0].decoded);
        expect(contentMetaList[2]).toBe(contentMetaList[6]);
        expect(contentMetaList[3]).toBe(contentMetaList[7]);
        expect(contentMetaList[0]).toBe(contentMetaList[4]);
        expect(contentMetaList[8]).toBe(contentMetaList[12]);
        expect(contentMetaList[8]).toBeGreaterThan(contentMetaList[0]);
        expect(chunk.contentUniqueIndexList).toStrictEqual(new Uint32Array([0, 0, 1, 1]));
        expect(chunk.contentDedupPlan?.uniqueCount).toBe(2);
        expect(hashTermEntryContentBytesPair(contents[0].bytes)).toEqual([
            contentMetaList[2],
            contentMetaList[3],
        ]);

        const malformed = Uint8Array.from(contents[0].bytes.filter((/** @type {number} */ value) => value !== 0));
        expect(decodeRawTermContentTokenBinary(malformed, textDecoder)).toBeNull();

        /** @type {TermBankColumnChunk[]} */
        const formattedChunks = [];
        await parseTermBankWithWasmColumnChunks(
            textEncoder.encode(`[
                ["formatted", "", "", "", 0, [ "same", { "type" : "text", "text" : "wrapped" } ], 1, ""],
                ["canonical", "", "", "", 0, ["same","wrapped"], 2, ""]
            ]`),
            3,
            (chunk2) => { formattedChunks.push(chunk2); },
            8,
            {emitContentSlab: true, emitTokenBinaryContent: true},
        );
        const [formattedChunk] = formattedChunks;
        if (!(formattedChunk.contentMetaList instanceof Uint32Array)) { throw new Error('Expected formatted content metadata'); }
        expect(formattedChunk.contentMetaList[2]).toBe(formattedChunk.contentMetaList[6]);
        expect(formattedChunk.contentMetaList[3]).toBe(formattedChunk.contentMetaList[7]);
        expect(formattedChunk.contentMetaList[1]).toBe(formattedChunk.contentMetaList[5]);
    });

    maybeTest('preserves MBR6 header bytes across fast rows, fallbacks, and content growth', async () => {
        const longText = 'x'.repeat(4096);
        const source = textEncoder.encode(JSON.stringify([
            ['quoted-empty', '', 'n', '', 0, ['meaning'], 1, ''],
            ['escaped-tag', '', 'ta"g', '', 0, ['escaped'], 2, ''],
            ['null-definition-tags', '', null, 'n', 0, ['null fallback'], 3, ''],
            ['normalized-text', '', 'n', '', 0, ['same', {type: 'text', text: 'wrapped'}], 4, ''],
            ['large', '', 'n', '', 0, [longText], 5, ''],
        ]));
        /**
         * @param {number} initialContentBytesPerRow
         * @returns {Promise<{contents: Uint8Array[], offsets: number[], profile: ReturnType<typeof consumeLastTermBankWasmParseProfile>}>}
         */
        async function parse(initialContentBytesPerRow) {
            /** @type {Uint8Array[]} */
            const contents = [];
            /** @type {number[]} */
            const offsets = [];
            await parseTermBankWithWasmColumnChunks(
                source,
                3,
                (chunk) => {
                    if (
                        typeof chunk.contentBytesBaseOffset !== 'number' ||
                        !(chunk.contentMetaList instanceof Uint32Array) ||
                        !(chunk.contentBytesBuffer instanceof Uint8Array)
                    ) { throw new Error('Expected token-binary content metadata'); }
                    for (let index = 0; index < chunk.rowCount; ++index) {
                        const metaOffset = index * 4;
                        const start = chunk.contentBytesBaseOffset + chunk.contentMetaList[metaOffset];
                        const length = chunk.contentMetaList[metaOffset + 1];
                        offsets.push(chunk.contentMetaList[metaOffset]);
                        contents.push(Uint8Array.from(chunk.contentBytesBuffer.subarray(start, start + length)));
                    }
                },
                8,
                {emitContentSlab: true, emitTokenBinaryContent: true, initialContentBytesPerRow},
            );
            return {contents, offsets, profile: consumeLastTermBankWasmParseProfile()};
        }

        const ample = await parse(512);
        const limited = await parse(16);
        expect(ample.contents).toHaveLength(5);
        expect(limited.contents).toEqual(ample.contents);
        expect(limited.offsets).toEqual(ample.offsets);
        const decoded = ample.contents.map((bytes) => decodeRawTermContentTokenBinary(bytes, textDecoder));
        expect(decoded).toEqual([
            {rules: '', definitionTags: 'n', termTags: '', glossaryJson: '["meaning"]'},
            {rules: '', definitionTags: 'ta"g', termTags: '', glossaryJson: '["escaped"]'},
            {rules: 'n', definitionTags: '', termTags: '', glossaryJson: '["null fallback"]'},
            {rules: '', definitionTags: 'n', termTags: '', glossaryJson: '["same","wrapped"]'},
            {rules: '', definitionTags: 'n', termTags: '', glossaryJson: `[${JSON.stringify(longText)}]`},
        ]);
        expect(ample.profile?.encodedContentBytes).toBeGreaterThan(0);
        expect(limited.profile?.encodedContentBytes).toBe(ample.profile?.encodedContentBytes);
        expect(limited.profile?.contentCapacity).toBeGreaterThan(5 * 16);
        expect(limited.profile?.contentCapacity).toBeGreaterThanOrEqual(limited.profile?.encodedContentBytes ?? Infinity);
    });
});


describe('term bank score number parity', () => {
    const scoreSpellings = ['1.5', '-2.25', '0.1', '1099511627776.5', '-0', '2147483648', '-2147483649', '1e0', '1.25e2', '5e-1'];
    const expectedScores = scoreSpellings.map(Number);
    const scoreRows = scoreSpellings.map((score, index) => (
        `["term-${String(index)}","","","",${score},["g"],${String(index)},""]`
    ));
    const scoreBank = () => textEncoder.encode(`[${scoreRows.join(',')}]`);

    /**
     * @param {number[]} actual
     */
    function expectScoreParity(actual) {
        expect(actual.slice(0, 4)).toStrictEqual(expectedScores.slice(0, 4));
        expect(Object.is(actual[4], -0)).toBe(true);
        expect(actual.slice(5)).toStrictEqual(expectedScores.slice(5));
    }

    maybeTest('preserves fractional and non-int32 scores in row parsing', async () => {
        /** @type {number[]} */
        const actual = [];
        await parseTermBankWithWasmChunks(
            scoreBank(),
            3,
            (chunk) => { actual.push(...chunk.map(({score}) => score)); },
            64,
            {},
        );
        expectScoreParity(actual);
    });

    maybeTest('preserves fractional and non-int32 scores in column parsing', async () => {
        /** @type {number[]} */
        const actual = [];
        await parseTermBankWithWasmColumnChunks(
            scoreBank(),
            3,
            (chunk) => { actual.push(...chunk.scoreList); },
            64,
            {prepareLookupIndexes: true},
        );
        expectScoreParity(actual);
    });

    maybeTest('falls back from fused parsing only when scores exceed int32 representation', async () => {
        const nonInt32Banks = [
            textEncoder.encode(`[${scoreRows.slice(0, 5).join(',')}]`),
            textEncoder.encode(`[${scoreRows.slice(5).join(',')}]`),
        ];
        /** @type {number[]} */
        const actual = [];
        await parseTermBankWithWasmColumnChunks(
            nonInt32Banks,
            3,
            (chunk) => { actual.push(...chunk.scoreList); },
            64,
            {
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                prepareLookupIndexes: true,
            },
        );
        expectScoreParity(actual);
        const nonInt32Profile = consumeLastTermBankWasmParseProfile();
        expect(nonInt32Profile?.fusedParseAttempts).toBe(1);
        expect(nonInt32Profile?.fusedParseFallbacks).toBe(1);

        const int32Banks = [
            textEncoder.encode('[["a","","","",1,["g"],1,""]]'),
            textEncoder.encode('[["b","","","",2,["g"],2,""]]'),
        ];
        await parseTermBankWithWasmColumnChunks(
            int32Banks,
            3,
            () => {},
            64,
            {
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                prepareLookupIndexes: true,
            },
        );
        const int32Profile = consumeLastTermBankWasmParseProfile();
        expect(int32Profile?.fusedParseAttempts).toBe(1);
        expect(int32Profile?.fusedParseFallbacks).toBe(0);
    });

    maybeTest.each(['"1.5"', 'null', 'true', '[]', '{}', '1e309', '-1e309'])(
        'rejects invalid score token %s',
        async (scoreToken) => {
            const sourceBytes = textEncoder.encode(
                `[["bad","","","",${scoreToken},["g"],1,""]]`,
            );
            await expect(parseTermBankWithWasmChunks(sourceBytes, 3, () => {})).rejects.toThrow();
        },
    );
});


describe('term bank wide sequence parity', () => {
    const wideSequences = [0x80000000, 0x100000001, 2 ** 40, Number.MAX_SAFE_INTEGER];
    const sequenceRows = wideSequences.map((sequence, index) => (
        `["sequence-${String(index)}","","","",1,["g"],${String(sequence)},""]`
    ));
    const sequenceBank = () => textEncoder.encode(`[${sequenceRows.join(',')}]`);

    maybeTest.each([
        {
            name: 'monotone repeats with missing rows',
            sequences: [10, 10, -1, 10, 11, 11, 13, -1, 13, 17],
            digest: '9c52c1f58e4c2e86944f7e6317d4b36db2b7b0bc6238479262e45e23e87ea05f',
            byteLength: 624,
        },
        {
            name: 'first decrease after a monotone prefix',
            sequences: [10, 10, 11, 14, -1, 14, 20, 20, 4, 4, -1, 14, 7, 20],
            digest: 'e71591382e385e65c71e4954a43f3e466d8530feb3ba5594b928ea3b65f51c2a',
            byteLength: 848,
        },
        {
            name: 'shuffled sequence IDs',
            sequences: [7, 2, 9, 7, -1, 2, 4, 9, 7, 1, 8, 1],
            digest: '75a76894a54a7a23a5b0ea16a27a96f378073c2a26d374654626b28c614aef43',
            byteLength: 744,
        },
    ])('preserves exact lookup index bytes for $name', async ({sequences, digest, byteLength}) => {
        const rows = sequences.map((sequence, index) => [
            `expression-${index}`,
            `reading-${index}`,
            '',
            '',
            1,
            [`glossary-${index % 3}`],
            sequence,
            '',
        ]);
        const splitIndex = Math.ceil(rows.length / 2);
        /** @type {Array<Map<string, import('../ext/js/dictionary/term-lookup-index-preparation.js').PreparedTermLookupIndex>>} */
        const preparedIndexesList = [];
        await parseTermBankWithWasmColumnChunks([
            textEncoder.encode(JSON.stringify(rows.slice(0, splitIndex))),
            textEncoder.encode(JSON.stringify(rows.slice(splitIndex))),
        ], 3, (chunk) => {
            expect(chunk.sequenceList).toStrictEqual(new Int32Array(sequences));
            const prepared = chunk.preparedLookupIndexes ??
            prepareTermLookupIndexesFromPreinternedPlan(chunk, null, {});
            if (prepared === null) { throw new Error('Expected prepared lookup indexes'); }
            preparedIndexesList.push(prepared instanceof Map ? prepared : prepared.indexes);
        }, 64, {
            singleChunk: true,
            emitTermByteLists: false,
            computeContentHashes: true,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            mediaHintFastScan: true,
            prepareLookupIndexes: true,
        });
        const preparedIndexes = preparedIndexesList[0];
        if (!preparedIndexes) { throw new Error('Expected prepared lookup indexes'); }
        const hash = createHash('sha256');
        let actualByteLength = 0;
        for (const [key, entry] of preparedIndexes) {
            hash.update(key);
            hash.update(entry.bytes);
            actualByteLength += entry.bytes.byteLength;
        }
        expect(actualByteLength).toBe(byteLength);
        expect(hash.digest('hex')).toBe(digest);
    });

    maybeTest('preserves safe sequences beyond int32 in row parsing', async () => {
        /** @type {(number|null)[]} */
        const actual = [];
        await parseTermBankWithWasmChunks(
            sequenceBank(),
            3,
            (chunk) => { actual.push(...chunk.map(({sequence}) => sequence)); },
            64,
            {},
        );
        expect(actual).toStrictEqual(wideSequences);
    });

    maybeTest('preserves safe sequences beyond int32 in column parsing', async () => {
        /** @type {number[]} */
        const actual = [];
        await parseTermBankWithWasmColumnChunks(
            sequenceBank(),
            3,
            (chunk) => {
                expect(chunk.sequenceList).toBeInstanceOf(Float64Array);
                actual.push(...chunk.sequenceList);
            },
            64,
            {prepareLookupIndexes: true},
        );
        expect(actual).toStrictEqual(wideSequences);
    });

    maybeTest('falls back from fused parsing only for sequences outside int32', async () => {
        const wideBanks = [
            textEncoder.encode(`[${sequenceRows.slice(0, 2).join(',')}]`),
            textEncoder.encode(`[${sequenceRows.slice(2).join(',')}]`),
        ];
        /** @type {number[]} */
        const actual = [];
        await parseTermBankWithWasmColumnChunks(
            wideBanks,
            3,
            (chunk) => { actual.push(...chunk.sequenceList); },
            64,
            {
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                prepareLookupIndexes: true,
            },
        );
        expect(actual).toStrictEqual(wideSequences);
        const wideProfile = consumeLastTermBankWasmParseProfile();
        expect(wideProfile?.fusedParseAttempts).toBe(1);
        expect(wideProfile?.fusedParseFallbacks).toBe(1);

        const int32Banks = [
            textEncoder.encode('[["a","","","",1,["g"],1,""]]'),
            textEncoder.encode('[["b","","","",1,["g"],2,""]]'),
        ];
        await parseTermBankWithWasmColumnChunks(
            int32Banks,
            3,
            () => {},
            64,
            {
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                prepareLookupIndexes: true,
            },
        );
        const int32Profile = consumeLastTermBankWasmParseProfile();
        expect(int32Profile?.fusedParseAttempts).toBe(1);
        expect(int32Profile?.fusedParseFallbacks).toBe(0);
    });

    maybeTest.each(['1.5', String(Number.MAX_SAFE_INTEGER + 1), '01', '-01', '0x10', '1.', '1e', '--1'])(
        'rejects invalid JSON or unsafe sequence values across parser routes: %s',
        async (sequenceToken) => {
            const sourceBytes = textEncoder.encode(
                `[["bad","","","",1,["g"],${sequenceToken},""]]`,
            );
            await expect(parseTermBankWithWasmChunks(sourceBytes, 3, () => {})).rejects.toThrow();
            await expect(parseTermBankWithWasmColumnChunks(sourceBytes, 3, () => {})).rejects.toThrow();
            await expect(parseTermBankWithWasmColumnChunks(
                [textEncoder.encode('[["ok","","","",1,["g"],1,""]]'), sourceBytes],
                3,
                () => {},
                64,
                {emitContentSlab: true, emitTokenBinaryContent: true, prepareLookupIndexes: true},
            )).rejects.toThrow();
        },
    );

    maybeTest.each(['1e2', '100.0', '1E+2'])(
        'preserves valid JSON integer-valued sequence syntax: %s',
        async (sequenceToken) => {
            const sourceBytes = textEncoder.encode(`[["ok","","","",1,["g"],${sequenceToken},""]]`);
            /** @type {number[]} */
            const actual = [];
            await parseTermBankWithWasmColumnChunks(sourceBytes, 3, (chunk) => {
                actual.push(...chunk.sequenceList);
            });
            expect(actual).toStrictEqual([100]);
        },
    );

    maybeTest('round-trips compact and spaced structured-content glossaries through raw-v6 tokenization', async () => {
        const compactGlossary = '[{"type":"structured-content","content":[{"tag":"div","style":{"fontWeight":"bold"},"content":[{"tag":"div","data":{"content":"preamble"},"content":[{"tag":"details","data":{"content":"details-entry"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"Grammar"},{"tag":"span","title":"figurative","lang":"en","data":{"content":"tag","category":"usage"},"content":"fig"},{"tag":"ol","data":{"content":"glosses"},"content":[{"tag":"li","data":{"content":"item"},"content":[{"content":"nested"},{"tag":"ul","data":{"content":"sub"},"content":[{"tag":"li","content":"日本\\t日本語"},{"tag":"a","href":"?query=日本","content":"link"}]}]}]}]}]}]}]},{"type":"structured-content","content":"tail"}]';
        const spacedGlossary = '[{"type": "structured-content", "content": [{"tag": "div", "data": {"class": "entry"}, "content": [{"tag": "div", "lang": "en", "content": [{"tag": "span", "title": "noun", "content": "n"}, {"tag": "ul", "content": [{"tag": "li", "content": "Japan"}, {"tag": "ruby", "content": ["日本", {"tag": "rt", "content": "にほん"}]}]}, {"tag": "table", "content": [{"tag": "tr", "content": [{"tag": "th", "content": "H"}, {"tag": "td", "data": {"class": "cell"}, "content": {"class": "inner", "content": "V"}}]}]}, {"tag": "img", "path": "img/a.webp"}]}]}]}]';
        const sourceBytes = textEncoder.encode(`[
            ["日本","にほん","n","v5",0,${compactGlossary},1,"P"],
            ["日本","にっぽん","","",0,${spacedGlossary},2,""]
        ]`);
        /** @type {TermBankColumnChunk[]} */
        const chunks = [];
        await parseTermBankWithWasmColumnChunks(
            sourceBytes,
            3,
            (chunk) => { chunks.push(chunk); },
            8,
            {emitContentSlab: true, emitTokenBinaryContent: true},
        );
        const [chunk] = chunks;
        if (typeof chunk.contentBytesBaseOffset !== 'number' || !(chunk.contentMetaList instanceof Uint32Array) || !(chunk.contentBytesBuffer instanceof Uint8Array)) {
            throw new Error('Expected token-binary content metadata');
        }
        const {contentBytesBaseOffset, contentMetaList, contentBytesBuffer} = chunk;
        const readEntry = (/** @type {number} */ rowIndex) => {
            const o = rowIndex * 4;
            const start = contentBytesBaseOffset + contentMetaList[o];
            const len = contentMetaList[o + 1];
            return contentBytesBuffer.subarray(start, start + len);
        };
        const compactBytes = readEntry(0);
        const spacedBytes = readEntry(1);
        expect(compactBytes.byteLength).toBeLessThan(textEncoder.encode(compactGlossary).byteLength);
        expect(spacedBytes.byteLength).toBeLessThan(textEncoder.encode(spacedGlossary).byteLength);
        expect(decodeRawTermContentTokenBinary(compactBytes, textDecoder)).toStrictEqual({
            rules: 'v5',
            definitionTags: 'n',
            termTags: 'P',
            glossaryJson: compactGlossary,
        });
        expect(decodeRawTermContentTokenBinary(spacedBytes, textDecoder)).toStrictEqual({
            rules: '',
            definitionTags: '',
            termTags: '',
            glossaryJson: spacedGlossary,
        });
    });

    maybeTest('batch-projects fused single-image media rows identically to standard projection and falls back on multi-image rows', async () => {
        const g1 = '[{"type": "structured-content", "content": [{"tag": "div", "content": "One"}, {"tag": "img", "path": "img/c1.webp"}]}]';
        const g2 = '[{"type": "structured-content", "content": [{"tag": "div", "content": "Two"}, {"tag": "img", "path": "img/c2.webp"}]}]';
        const gDupPath = '[{"type": "structured-content", "content": [{"tag": "div", "content": "Dup"}, {"tag": "img", "path": "img/c1.webp"}]}]';
        const gMulti = '[{"type": "structured-content", "content": [{"tag": "img", "path": "img/m1.webp"}, {"tag": "img", "path": "img/m2.webp"}]}]';
        const singleSource = [
            textEncoder.encode(`[
                ["キャラA","きゃらA","name","",10,${g1},1,""],
                ["キャラA2","きゃらA2","name","",10,${g1},2,""]
            ]`),
            textEncoder.encode(`[
                ["キャラB","きゃらB","name","",10,${g2},3,""],
                ["キャラC","きゃらC","name","",10,${gDupPath},4,""]
            ]`),
        ];
        /** @type {Array<ReturnType<typeof copyWasmBackedColumnChunkForWorker>>} */
        const batchedChunks = [];
        await parseTermBankWithWasmColumnChunks(singleSource, 3, (chunk) => {
            expect(chunk.batchProjectedMedia).toBeDefined();
            expect(chunk.mediaRows).toHaveLength(0);
            batchedChunks.push(copyWasmBackedColumnChunkForWorker(chunk, false, true, false, void 0, true, false, true, false));
        }, 16, {
            singleChunk: true,
            emitTermByteLists: false,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            mediaHintFastScan: true,
            projectImagePaths: true,
            deduplicateProjectedMedia: true,
            batchProjectFusedMedia: true,
        });
        /** @type {Array<ReturnType<typeof copyWasmBackedColumnChunkForWorker>>} */
        const baselineChunks = [];
        await parseTermBankWithWasmColumnChunks(singleSource, 3, (chunk) => {
            expect(chunk.batchProjectedMedia).toBeUndefined();
            baselineChunks.push(copyWasmBackedColumnChunkForWorker(chunk, false, true, false, void 0, true, false, true, false));
        }, 16, {
            singleChunk: true,
            emitTermByteLists: false,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            mediaHintFastScan: true,
            projectImagePaths: true,
            deduplicateProjectedMedia: true,
            batchProjectFusedMedia: false,
        });
        expect(batchedChunks[0]?.projectedMedia?.paths).toStrictEqual(['img/c1.webp', 'img/c2.webp']);
        expect(batchedChunks[0]?.projectedMedia).toStrictEqual(baselineChunks[0]?.projectedMedia);

        // Multi-image rows, validated zero-image rows, escaped keys, and escaped
        // image paths batch-project cleanly without dropping any path or diagnostic key.
        const gZero = JSON.stringify([{type: 'structured-content', content: [{tag: 'div', content: 'mentions img text without image tag'}]}]);
        const gEscapedPath = '[{"type":"structured-content","content":[{"tag":"img","path":"img\\/c3.webp"}]}]';
        const multiSource = [
            textEncoder.encode(`[["単","たん","name","",10,${g1},1,""],["無","む","name","",10,${gZero},2,""]]`),
            textEncoder.encode(`[["複\\"語","ふく\\u3054","name","",10,${gMulti},3,""],["逃","にげ","name","",10,${gEscapedPath},4,""]]`),
        ];
        /** @type {Array<ReturnType<typeof copyWasmBackedColumnChunkForWorker>>} */
        const multiChunks = [];
        await parseTermBankWithWasmColumnChunks(multiSource, 3, (chunk) => {
            expect(chunk.batchProjectedMedia).toBeDefined();
            expect(chunk.mediaRows).toHaveLength(0);
            multiChunks.push(copyWasmBackedColumnChunkForWorker(chunk, false, true, false, void 0, true, false, true, false));
        }, 16, {
            singleChunk: true,
            emitTermByteLists: false,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            mediaHintFastScan: true,
            projectImagePaths: true,
            deduplicateProjectedMedia: true,
            batchProjectFusedMedia: true,
            experimentalNativeEscapedKeys: true,
        });
        expect(multiChunks[0]?.projectedMedia?.paths).toStrictEqual(['img/c1.webp', 'img/m1.webp', 'img/m2.webp', 'img/c3.webp']);

        // Unsupported image extensions and unhandled glossary item types still
        // fall back to full JS media row projection.
        const gUnsafe = JSON.stringify([{type: 'unknown-type', note: 'image'}]);
        const gBadExt = JSON.stringify([{type: 'image', path: 'img/x.bin'}]);
        for (const badGlossary of [gUnsafe, gBadExt]) {
            const unsafeSource = [
                textEncoder.encode(`[["単","たん","name","",10,${g1},1,""]]`),
                textEncoder.encode(`[["危","き","name","",10,${badGlossary},2,""]]`),
            ];
            await parseTermBankWithWasmColumnChunks(unsafeSource, 3, (chunk) => {
                expect(chunk.batchProjectedMedia).toBeUndefined();
                expect(chunk.mediaRows.length).toBeGreaterThan(0);
            }, 16, {
                singleChunk: true,
                emitTermByteLists: false,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                mediaHintFastScan: true,
                projectImagePaths: true,
                deduplicateProjectedMedia: true,
                batchProjectFusedMedia: true,
            });
        }
    });

    maybeTest('handles nested compact li inside spaced li without stale cursor bypass or false rejection, and preserves media hints on lang and data keys', async () => {
        const validNested = textEncoder.encode('[["x","x","","",0,[{"type":"structured-content","content":{"tag":"ul","content":[{"tag": "li", "content": {"content":"a","tag":"li"}}]}}],0,""]]');
        /** @type {number[]} */
        const validCounts = [];
        await parseTermBankWithWasmColumnChunks(validNested, 3, (chunk) => { validCounts.push(chunk.rowCount); });
        expect(validCounts).toStrictEqual([1]);

        const malformedNested = textEncoder.encode('[["x","x","","",0,[{"type":"structured-content","content":{"tag":"ul","content":[{"tag": "li", "content": {"content":"a","tag":"li"}]}}],0,""]]');
        await expect(parseTermBankWithWasmColumnChunks(malformedNested, 3, () => {})).rejects.toThrow();

        const mediaInLangAndData = textEncoder.encode(`[
            ["a","a","","",0,[{"type":"structured-content","content":{"tag":"span","lang":"img","content":"x"}}],0,""],
            ["b","b","","",0,[{"type":"structured-content","content":{"tag":"span","data":{"content":"x","img":"y"},"content":"z"}}],0,""]
        ]`);
        /** @type {boolean[]} */
        const hints = [];
        await parseTermBankWithWasmChunks(mediaInLangAndData, 3, (rows) => {
            for (const row of rows) { hints.push(row.glossaryMayContainMedia === true); }
        }, 16, {mediaHintFastScan: true});
        expect(hints).toStrictEqual([true, true]);
    });

    maybeTest('splits tail groups on large precompressed parallel imports while preserving exact bank order', async () => {
        await disposeParallelTermBankParser();
        const originalNavigator = globalThis.navigator;
        vi.stubGlobal('navigator', {hardwareConcurrency: 12, deviceMemory: 8});
        /** @type {Array<{groupIndex: number, filenames: string[]}>} */
        const receivedGroups = [];
        /** @implements {WorkerMock} */
        class TailSplitWorker {
            constructor() {
                /** @type {Map<string, Set<(event: MessageEvent<unknown>) => void>>} */
                this.listeners = new Map();
            }

            addEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
            }

            removeEventListener(/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) {
                this.listeners.get(type)?.delete(listener);
            }

            postMessage(/** @type {WorkerMessage} */ message) {
                if (message.type === 'initialize') {
                    queueMicrotask(() => { emitWorkerMessage(this.listeners, {type: 'ready'}); });
                    return;
                }
                const delivered = /** @type {{id: number, sourceMetadata?: Array<{filename?: string}>}} */ (/** @type {unknown} */ (message));
                receivedGroups.push({
                    groupIndex: delivered.id,
                    filenames: (delivered.sourceMetadata ?? []).map(({filename}) => filename ?? ''),
                });
                queueMicrotask(() => {
                    emitWorkerMessage(this.listeners, {
                        type: 'result',
                        id: delivered.id,
                        rowCount: 1,
                        resultSentEpochMs: Date.now(),
                        chunk: {rowCount: 1},
                        profile: {chunkDispatchMs: 0},
                    });
                });
            }

            terminate() {}
        }

        vi.stubGlobal('Worker', TailSplitWorker);
        try {
            const workerCount = getParallelTermBankParserWorkerCount();
            const sourceCount = 160;
            // ~320 MiB estimated total (> 256 MiB threshold) with smaller banks at the tail
            const estimatedBytes = Array.from({length: sourceCount}, (_, index) => (
                index < 120 ? 2_400_000 : 1_200_000
            ));
            await expect(parseTermBankWithWasmColumnChunksParallelCompressedLazy(
                Array.from({length: sourceCount}, (_, index) => async () => ({
                    ...createCompressedTermBankSource('[]', 0),
                    filename: `term_bank_${index + 1}.json`,
                })),
                estimatedBytes,
                3,
                () => {},
                {emitContentSlab: true, precompressTermContentBlocks: true},
            )).resolves.toBe(true);

            const profile = consumeLastTermBankWasmParseProfile();
            const baseGroupCount = workerCount * 5 + 1;
            expect(profile?.parallelGroupCount ?? 0).toBeGreaterThan(baseGroupCount);
            receivedGroups.sort((a, b) => a.groupIndex - b.groupIndex);
            const allFilenames = receivedGroups.flatMap(({filenames}) => filenames);
            expect(allFilenames).toEqual(
                Array.from({length: sourceCount}, (_, index) => `term_bank_${index + 1}.json`),
            );
            expect(receivedGroups[receivedGroups.length - 1].filenames.length).toBeGreaterThan(0);
        } finally {
            await disposeParallelTermBankParser();
            vi.stubGlobal('navigator', originalNavigator);
            vi.stubGlobal('Worker', void 0);
        }
    });

    maybeTest('round-trips content-first structured-content glossaries with tokens near exact suffix boundaries', async () => {
        const glossary = [{
            content: {
                content: 'entry with exact tail markers: ,"data":{"content":" and ,"style":{" and more text to exceed 64 bytes',
                tag: 'span',
            },
            type: 'structured-content',
        }];
        const rows = await parseRows([
            ['境界', 'きょうかい', 'n', '', 0, glossary, 1, ''],
        ]);
        expect(rows).toHaveLength(1);
        expect(JSON.parse(getContentString(rows[0])).glossary).toEqual(glossary);
    });

    maybeTest('round-trips compact extended (0x05) Wiktionary structured-content tokens and compound fast paths', async () => {
        const glossary = [{
            type: 'structured-content',
            content: [
                {
                    tag: 'div',
                    data: {content: 'preamble'},
                    content: [{
                        tag: 'details',
                        data: {content: 'details-entry-Grammar'},
                        content: [
                            {tag: 'summary', data: {content: 'summary-entry'}, content: 'Grammar'},
                            {tag: 'div', data: {content: 'Grammar-content'}, content: 'countable'},
                        ],
                    }],
                },
                {
                    tag: 'ol',
                    data: {content: 'glosses'},
                    lang: 'en',
                    content: [{
                        tag: 'li',
                        content: [{
                            tag: 'div',
                            content: [
                                {tag: 'div', data: {content: 'tags'}, content: [{tag: 'span', title: 'common', content: 'common'}]},
                                'A reference work.',
                                {
                                    tag: 'details',
                                    data: {content: 'details-entry-examples'},
                                    content: [
                                        {tag: 'summary', data: {content: 'summary-entry'}, content: '1 example'},
                                        {
                                            tag: 'div',
                                            data: {content: 'extra-info'},
                                            content: {
                                                tag: 'div',
                                                data: {content: 'example-sentence'},
                                                content: [{
                                                    tag: 'div',
                                                    data: {content: 'example-sentence-a'},
                                                    lang: 'en',
                                                    content: ['Use a ', {tag: 'span', data: {content: 'bold-text'}, content: 'dictionary'}, '.'],
                                                }],
                                            },
                                        },
                                    ],
                                },
                            ],
                        }],
                    }],
                },
                {
                    tag: 'div',
                    data: {content: 'backlink'},
                    content: [
                        {tag: 'a', href: 'https://en.wiktionary.org/wiki/dictionary', content: 'Wiktionary'},
                        ' | ',
                        {tag: 'a', href: 'https://kaikki.org/dictionary/English/meaning/d/di/dictionary.html', content: 'Kaikki'},
                    ],
                },
            ],
        }];
        const compactSource = textEncoder.encode(JSON.stringify([
            ['dictionary', '', 'n', 'n', 0, glossary, 1, ''],
            ['lexicon', '', 'n', 'n', 0, glossary, 2, ''],
        ]));
        /** @type {Uint8Array[]} */
        const encodedRecords = [];
        await parseTermBankWithWasmColumnChunks([compactSource, compactSource], 3, (chunk) => {
            const slab = chunk.contentBytesBuffer;
            const metas = chunk.contentMetaList;
            expect(slab).toBeDefined();
            expect(metas).toBeDefined();
            if (typeof slab !== 'undefined' && typeof metas !== 'undefined') {
                const off = (chunk.contentBytesBaseOffset ?? 0) + metas[0];
                const len = metas[1];
                encodedRecords.push(slab.slice(off, off + len));
            }
        }, 16, {
            singleChunk: true,
            emitTermByteLists: false,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            prepareLookupIndexes: true,
        });
        expect(encodedRecords).toHaveLength(1);
        const decoded = decodeRawTermContentTokenBinary(encodedRecords[0], new TextDecoder());
        expect(decoded).not.toBeNull();
        expect(JSON.parse(decoded?.glossaryJson ?? 'null')).toStrictEqual(glossary);
        // Verify compact-ext marker 0x05 was emitted and significantly compacted the glossary payload.
        const markerIndex = encodedRecords[0].indexOf(0x05, 8);
        expect(markerIndex).toBeGreaterThan(0);
        expect(encodedRecords[0].byteLength).toBeLessThan(JSON.stringify(glossary).length * 0.5);
    });

    test('compact-ext 0x05 preserves escaped quotes in Wiktionary backlink slugs', async () => {
        const glossary = [{
            type: 'structured-content',
            content: [{
                tag: 'div',
                data: {content: 'backlink'},
                content: [
                    {tag: 'a', href: 'https://en.wiktionary.org/wiki/say_"hi"#English', content: 'Wiktionary'},
                    ' | ',
                    {tag: 'a', href: 'https://kaikki.org/dictionary/English/meaning/s/sa/say.html', content: 'Kaikki'},
                ],
            }],
        }];
        const source = textEncoder.encode(JSON.stringify([
            ['say', '', 'n', 'n', 0, glossary, 1, ''],
            ['say2', '', 'n', 'n', 0, glossary, 2, ''],
        ]));
        /** @type {Uint8Array[]} */
        const encodedRecords = [];
        await parseTermBankWithWasmColumnChunks([source, source], 3, (chunk) => {
            const slab = chunk.contentBytesBuffer;
            const metas = chunk.contentMetaList;
            if (typeof slab !== 'undefined' && typeof metas !== 'undefined') {
                const off = (chunk.contentBytesBaseOffset ?? 0) + metas[0];
                encodedRecords.push(slab.slice(off, off + metas[1]));
            }
        }, 16, {
            singleChunk: true,
            emitTermByteLists: false,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            prepareLookupIndexes: true,
        });
        expect(encodedRecords).toHaveLength(1);
        const decoded = decodeRawTermContentTokenBinary(encodedRecords[0], new TextDecoder());
        expect(decoded).not.toBeNull();
        expect(JSON.parse(decoded?.glossaryJson ?? 'null')).toStrictEqual(glossary);
    });

    test('batchProjectFusedMedia deduplicates duplicate paths within a single media row and rejects malformed non-object glossary items', async () => {
        const dupGlossary = [
            {type: 'image', path: 'img/a.png'},
            {type: 'image', path: 'img/a.png'},
            {type: 'image', path: 'img/b.png'},
        ];
        const dupSource = textEncoder.encode(JSON.stringify([
            ['alpha', '', 'n', 'n', 0, dupGlossary, 1, ''],
        ]));
        const plainSource = textEncoder.encode(JSON.stringify([
            ['beta', '', 'n', 'n', 0, ['plain definition'], 2, ''],
        ]));
        /** @type {Array<{paths: string[], rowIndexes: Uint32Array}>} */
        const batchResults = [];
        const nativeDecode = TextDecoder.prototype.decode;
        const decodeSpy = vi.spyOn(TextDecoder.prototype, 'decode').mockImplementation(
            /**
             * @this {TextDecoder}
             * @param {AllowSharedBufferSource} [input]
             * @param {TextDecodeOptions} [options]
             * @returns {string}
             */
            function decodeNoShared(input, options) {
                if (typeof SharedArrayBuffer === 'function' && ArrayBuffer.isView(input) && input.buffer instanceof SharedArrayBuffer) {
                    throw new TypeError("Failed to execute 'decode' on 'TextDecoder': The provided ArrayBufferView value must not be shared.");
                }
                return nativeDecode.call(this, input, options);
            },
        );
        try {
            await parseTermBankWithWasmColumnChunks([dupSource, plainSource], 3, (chunk) => {
                if (typeof chunk.batchProjectedMedia !== 'undefined') {
                    batchResults.push({
                        paths: chunk.batchProjectedMedia.paths,
                        rowIndexes: chunk.batchProjectedMedia.rowIndexes,
                    });
                }
            }, 16, {
                singleChunk: true,
                emitTermByteLists: false,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                mediaHintFastScan: true,
                projectImagePaths: true,
                deduplicateProjectedMedia: true,
                batchProjectFusedMedia: true,
                prepareLookupIndexes: true,
            });
        } finally {
            decodeSpy.mockRestore();
        }
        expect(batchResults).toHaveLength(1);
        expect(batchResults[0].paths).toEqual(['img/a.png', 'img/b.png']);
        expect([...batchResults[0].rowIndexes]).toEqual([0]);

        // Verify project_glossary_image_paths_batch returns unsafe (0x20000000) for non-string/non-object glossary items like [123] or [null].
        const wasmBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
        const instance = await WebAssembly.instantiate(await WebAssembly.compile(wasmBytes), {});
        const w = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (/** @type {unknown} */ (instance.exports));
        const badSource = textEncoder.encode('[["bad1","",null,"",0,[123],1,""],["bad2","",null,"",0,[null],2,""],["bad3","",null,"",0,[[]],3,""]]');
        w.wasm_reset_heap();
        const jsonPtr = w.wasm_alloc(badSource.byteLength);
        new Uint8Array(w.memory.buffer, jsonPtr, badSource.byteLength).set(badSource);
        const metasPtr = w.wasm_alloc(16 * 16 * 4);
        const rowCount = w.parse_term_bank(jsonPtr, badSource.byteLength, metasPtr, 16);
        expect(rowCount).toBe(3);
        const rowsPtr = /** @type {() => number} */ (w.get_media_batch_rows_ptr)();
        const spansPtr = /** @type {() => number} */ (w.get_media_batch_spans_ptr)();
        new Uint32Array(w.memory.buffer, rowsPtr, 3).set([0, 1, 2]);
        const batchProject = /** @type {NonNullable<typeof w.project_glossary_image_paths_batch>} */ (w.project_glossary_image_paths_batch);
        const ok = batchProject(jsonPtr, badSource.byteLength, metasPtr, rowCount, rowsPtr, 3, spansPtr);
        expect(ok).toBe(1);
        const spans = new Uint32Array(w.memory.buffer, spansPtr, 6);
        expect(spans[1]).toBe(0x20000000);
        expect(spans[3]).toBe(0x20000000);
        expect(spans[5]).toBe(0x20000000);

        // A multi-image row mixing a valid image with an unsupported extension must abort fast
        // batch projection (falling back to general mediaRows) instead of silently dropping it.
        const mixedSource = textEncoder.encode(JSON.stringify([
            ['mixed', '', '', '', 0, [{type: 'structured-content', content: [{tag: 'img', path: 'img/a.png'}, {tag: 'img', path: 'img/bad.xyz'}]}], 1, ''],
        ]));
        let mixedBatchProjected = false;
        let mixedMediaRows = 0;
        await parseTermBankWithWasmColumnChunks([mixedSource], 3, (chunk) => {
            if (typeof chunk.batchProjectedMedia !== 'undefined') { mixedBatchProjected = true; }
            mixedMediaRows += chunk.mediaRows.length;
        }, 16, {
            singleChunk: true,
            emitTermByteLists: false,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            mediaHintFastScan: true,
            projectImagePaths: true,
            deduplicateProjectedMedia: true,
            batchProjectFusedMedia: true,
            prepareLookupIndexes: true,
        });
        expect(mixedBatchProjected).toBe(false);
        expect(mixedMediaRows).toBe(1);

        // Strict image path collection rejects non-string/non-object items and unknown object types.
        expect(tryCollectStrictGlossaryImagePaths(JSON.stringify([{type: 'image', path: 'img/a.png'}, {type: 'text', text: 'ok'}, 'plain']))).toEqual(['img/a.png']);
        expect(tryCollectStrictGlossaryImagePaths(JSON.stringify([{type: 'image', path: 'img/a.png'}, {type: 'unknown'}]))).toBeNull();
        expect(tryCollectStrictGlossaryImagePaths(JSON.stringify([{type: 'image', path: 'img/a.png'}, 123]))).toBeNull();
        expect(tryCollectStrictGlossaryImagePaths(JSON.stringify([{type: 'image', path: 'img/a.png'}, null]))).toBeNull();
        expect(tryCollectStrictGlossaryImagePaths(JSON.stringify([{type: 'image', path: 'img/a.png'}, []]))).toBeNull();
    });

    test('captures Pass-1 single-image spaced SC paths and packs unescaped spans in WASM', async () => {
        const wasmBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
        const instance = await WebAssembly.instantiate(await WebAssembly.compile(wasmBytes), {});
        const w = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (/** @type {unknown} */ (instance.exports));
        expect(typeof w.pack_media_batch_unescaped_paths).toBe('function');

        const makeImg = (/** @type {string} */ p) => `{"tag": "img", "path": "${p}", "width": 80, "height": 100, "sizeUnits": "px", "collapsible": false, "collapsed": false, "background": false}`;
        const makeRow = (/** @type {string} */ gloss, /** @type {number} */ seq) => `["t${seq}","r${seq}","n","",1,${gloss},${seq},""]`;
        const source = textEncoder.encode('[' + [
            makeRow(`[{"type": "structured-content", "content": [${makeImg('img/cc1.webp')}]}]`, 1),
            makeRow(`[{"type": "structured-content", "content": [${makeImg('img/cc1.webp')}]}]`, 2), // reuse
            makeRow(`[{"type": "structured-content", "content": [${makeImg('img/a.webp')}, ${makeImg('img/b.webp')}]}]`, 3), // multi-img
            makeRow(`[{"type": "structured-content", "content": [{"tag": "div", "content": [${makeImg('img/nested.webp')}]}]}]`, 4), // non-root
            makeRow(`[{"type": "structured-content", "content": [${makeImg('img/t.webp')}, "img"]}]`, 5), // "img" string
            makeRow(`[{"type": "structured-content", "content": [${makeImg('img/e.webp')}, "\\u0069mg"]}]`, 6), // escaped
            makeRow(`[{"type": "structured-content", "content": [${makeImg('img/x.webp')}]}, "extra"]`, 7), // extra outer item
            makeRow(`[{"type": "structured-content", "content": [${makeImg('img/esc\\\\.webp')}]}]`, 8), // escaped path
        ].join(',') + ']');

        w.wasm_reset_heap();
        const jsonPtr = w.wasm_alloc(source.byteLength + 16);
        const spansPtr = w.wasm_alloc(8);
        new Uint8Array(w.memory.buffer, jsonPtr, source.byteLength).set(source);
        new Uint32Array(w.memory.buffer, spansPtr, 2).set([0, source.byteLength]);
        const cap = 16;
        const metasPtr = w.wasm_alloc(cap * 17 * 4);
        const outPtr = w.wasm_alloc(64 * 1024);
        const rowMetaPtr = w.wasm_alloc(cap * 16);
        const htPtr = w.wasm_alloc(64 * 4);
        const uniqIdxPtr = w.wasm_alloc(cap * 4);
        const uniqCntPtr = w.wasm_alloc(4);
        const rowCntPtr = w.wasm_alloc(4);
        const strPtr = w.wasm_alloc(4096);
        const strLenPtr = w.wasm_alloc(cap * 2);
        const strOffPtr = w.wasm_alloc(cap * 4);
        const strHashPtr = w.wasm_alloc(cap * 4);
        const exprIdxPtr = w.wasm_alloc(cap * 4);
        const readIdxPtr = w.wasm_alloc(cap * 4);
        const strHtPtr = w.wasm_alloc(64 * 4);
        const strUniqCntPtr = w.wasm_alloc(4);
        const strBytesCntPtr = w.wasm_alloc(4);
        const readEqPtr = w.wasm_alloc(cap);
        const scoresPtr = w.wasm_alloc(cap * 4);
        const seqsPtr = w.wasm_alloc(cap * 4);
        const recentPtr = w.wasm_alloc(4);
        const mediaPresPtr = w.wasm_alloc(4);
        const uniqRowIdxPtr = w.wasm_alloc(cap * 4);
        new Uint32Array(w.memory.buffer, htPtr, 64).fill(0);
        new Uint32Array(w.memory.buffer, strHtPtr, 64).fill(0);
        new Uint32Array(w.memory.buffer, uniqRowIdxPtr, 1)[0] = 0xffffffff;
        const encLen = w.parse_and_encode_term_bank_token_binary_dedup(jsonPtr, source.byteLength, metasPtr, cap, outPtr, 64 * 1024, rowMetaPtr, htPtr, 64, uniqIdxPtr, uniqCntPtr, 0, rowCntPtr, strPtr, 4096, strLenPtr, strOffPtr, strHashPtr, exprIdxPtr, readIdxPtr, strHtPtr, 64, strUniqCntPtr, strBytesCntPtr, readEqPtr, scoresPtr, seqsPtr, recentPtr, 1, 1 | 2 | 4 | 16, spansPtr, 1, 0, 0, 0, 0, 1, 0, mediaPresPtr, 0, 0, uniqRowIdxPtr);
        expect(encLen).toBeGreaterThan(0);
        const rc = new Uint32Array(w.memory.buffer, rowCntPtr, 1)[0];
        expect(rc).toBe(8);
        expect(new Uint32Array(w.memory.buffer, mediaPresPtr, 1)[0]).toBe(5);
        const metas = new Uint32Array(w.memory.buffer, metasPtr, rc * 17);
        // Rows 0 and 1 (reuse) carry Pass-1 single-image bit; complex/unsafe rows fall back cleanly.
        expect((metas[0 * 17 + 14] & 2)).toBe(2);
        expect((metas[1 * 17 + 14] & 2)).toBe(2);
        for (let r = 2; r < 8; ++r) {
            expect((metas[r * 17 + 14] & 2)).toBe(0);
        }
        const rowsPtr = /** @type {() => number} */ (w.get_media_batch_rows_ptr)();
        const outSpansPtr = /** @type {() => number} */ (w.get_media_batch_spans_ptr)();
        new Uint32Array(w.memory.buffer, rowsPtr, 8).set([0, 1, 2, 3, 4, 5, 6, 7]);
        const batchProject = /** @type {NonNullable<typeof w.project_glossary_image_paths_batch>} */ (w.project_glossary_image_paths_batch);
        expect(batchProject(jsonPtr, source.byteLength, metasPtr, rc, rowsPtr, 8, outSpansPtr)).toBe(1);
        const packOutPtr = w.wasm_alloc(1024);
        const packFn = /** @type {NonNullable<typeof w.pack_media_batch_unescaped_paths>} */ (w.pack_media_batch_unescaped_paths);
        const packedLen = packFn(jsonPtr, source.byteLength, outSpansPtr, 8, packOutPtr, 1024);
        expect(packedLen).toBeGreaterThan(0);
        const decoded = new TextDecoder().decode(new Uint8Array(w.memory.buffer, packOutPtr, packedLen - 1)).split('\0');
        expect(decoded).toEqual(['img/cc1.webp', 'img/cc1.webp', 'img/nested.webp', 'img/t.webp', 'img/e.webp', 'img/x.webp']);
        // Overflow guard returns -2.
        expect(packFn(jsonPtr, source.byteLength, outSpansPtr, 8, packOutPtr, 4)).toBe(-2);

        // End-to-end batchProjectFusedMedia check on a spaced SC single-image bank
        // (guards SharedArrayBuffer-safe TextDecoder handling).
        const spacedSource = textEncoder.encode('[' + [
            makeRow(`[{"type": "structured-content", "content": [${makeImg('img/sab1.webp')}]}]`, 1),
            makeRow(`[{"type": "structured-content", "content": [${makeImg('img/sab2.webp')}]}]`, 2),
        ].join(',') + ']');
        const plainSource = textEncoder.encode('[["p","","","",0,["plain"],3,""]]');
        /** @type {string[]} */
        const e2ePaths = [];
        const origDecode = TextDecoder.prototype.decode;
        const sabSpy = vi.spyOn(TextDecoder.prototype, 'decode').mockImplementation(
            /**
             * @this {TextDecoder}
             * @param {AllowSharedBufferSource} [input]
             * @param {TextDecodeOptions} [options]
             * @returns {string}
             */
            function mockDecode(input, options) {
                if (typeof SharedArrayBuffer === 'function' && input instanceof Uint8Array && input.buffer instanceof SharedArrayBuffer) {
                    throw new TypeError("Failed to execute 'decode' on 'TextDecoder': The provided ArrayBufferView value must not be shared.");
                }
                return origDecode.call(this, input, options);
            },
        );
        try {
            await parseTermBankWithWasmColumnChunks([spacedSource, plainSource], 3, (chunk) => {
                if (typeof chunk.batchProjectedMedia !== 'undefined') {
                    e2ePaths.push(...chunk.batchProjectedMedia.paths);
                }
            }, 16, {
                singleChunk: true,
                emitTermByteLists: false,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                mediaHintFastScan: true,
                projectImagePaths: true,
                deduplicateProjectedMedia: true,
                batchProjectFusedMedia: true,
                prepareLookupIndexes: true,
            });
        } finally {
            sabSpy.mockRestore();
        }
        expect(e2ePaths).toEqual(['img/sab1.webp', 'img/sab2.webp']);
    });

    test('pre-encodes bit-identical MRF5_FLAG_REF_RUNS in native WASM and JS for high-dedup chunks', async () => {
        const testDir = path.dirname(fileURLToPath(import.meta.url));
        const wasmBytes = await readFile(path.join(testDir, '..', 'ext', 'lib', 'term-bank-parser.wasm'));
        const {instance} = await WebAssembly.instantiate(wasmBytes, {});
        const wasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (/** @type {unknown} */ (instance.exports));
        const rowCount = 1024;
        const uniqueCount = 128;
        const uniqueIndexList = new Uint32Array(rowCount);
        for (let i = 0; i < rowCount; ++i) {
            // Mix repeat runs and stride-1 runs across 128 unique entries.
            uniqueIndexList[i] = i < 256 ? (i >> 3) : (i % uniqueCount);
        }
        const uniqueLengths = new Uint32Array(uniqueCount);
        let totalLen = 0;
        for (let u = 0; u < uniqueCount; ++u) {
            uniqueLengths[u] = 48 + (u % 19);
            totalLen += uniqueLengths[u];
        }
        const blockStartIndexes = new Uint32Array([0, uniqueCount]);
        const blockUncompressedLengths = new Uint32Array([totalLen]);
        const scoreList = new Int32Array(rowCount);
        for (let i = 0; i < rowCount; ++i) { scoreList[i] = (i & 3) * 10; }
        const params = {rowCount, uniqueIndexList, uniqueLengths, blockStartIndexes, blockUncompressedLengths, scoreList};
        const jsEncoded = encodePrecompressedPackedRecordFields(params);
        const nativeMrf5 = encodePrecompressedPackedRecordFieldsNative(
            {...wasm, encode_precompressed_packed_record_fields_lz4: void 0},
            params,
        );
        const nativeLz4 = encodePrecompressedPackedRecordFieldsNative(wasm, params);
        expect(jsEncoded).not.toBeNull();
        expect(nativeMrf5).not.toBeNull();
        expect(nativeLz4).not.toBeNull();
        if (jsEncoded === null || nativeMrf5 === null || nativeLz4 === null) { return; }
        expect(nativeMrf5.format).toBe(jsEncoded.format);
        expect(nativeMrf5.hash).toBe(jsEncoded.hash);
        expect([...nativeMrf5.bytes]).toEqual([...jsEncoded.bytes]);
        // Flags word at header[4] must carry MRF5_FLAG_REF_RUNS (4).
        expect((new Uint32Array(jsEncoded.bytes.buffer, jsEncoded.bytes.byteOffset, 7)[4] & 4)).toBe(4);
        expect(nativeLz4.format).toBe(7);
        expect(nativeLz4.bytes.byteLength).toBeLessThan(jsEncoded.bytes.byteLength);
    });

    test('pre-encodes bit-identical MRF5_FLAG_INLINE_BLOCK_RUNS in native WASM and JS for raw-block-v4', async () => {
        const testDir = path.dirname(fileURLToPath(import.meta.url));
        const wasmBytes = await readFile(path.join(testDir, '..', 'ext', 'lib', 'term-bank-parser.wasm'));
        const {instance} = await WebAssembly.instantiate(wasmBytes, {});
        const wasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (/** @type {unknown} */ (instance.exports));
        // > 256 consecutive entries in block 0 so the encoder exercises the 256-entry run cap,
        // plus block 1 with a trailing empty entry and a repeat run.
        const uniqueCount = 700;
        const rowCount = 720;
        const uniqueIndexList = new Uint32Array(rowCount);
        for (let i = 0; i < uniqueCount; ++i) { uniqueIndexList[i] = i; }
        for (let i = uniqueCount; i < rowCount; ++i) { uniqueIndexList[i] = 10; }
        const uniqueLengths = new Uint32Array(uniqueCount);
        let b0Len = 0;
        let b1Len = 0;
        for (let u = 0; u < 400; ++u) {
            uniqueLengths[u] = 40 + (u % 17);
            b0Len += uniqueLengths[u];
        }
        for (let u = 400; u < uniqueCount - 1; ++u) {
            uniqueLengths[u] = 300 + (u % 23);
            b1Len += uniqueLengths[u];
        }
        uniqueLengths[uniqueCount - 1] = 0; // trailing empty entry in block 1
        const blockStartIndexes = new Uint32Array([0, 400, uniqueCount]);
        const blockUncompressedLengths = new Uint32Array([b0Len, b1Len]);
        const scoreList = new Int32Array(rowCount);
        for (let i = 0; i < rowCount; ++i) { scoreList[i] = (i % 5) * 10; }
        const params = {
            rowCount,
            uniqueIndexList,
            uniqueLengths,
            blockStartIndexes,
            blockUncompressedLengths,
            scoreList,
            inlineBlockOffsets: true,
        };
        const jsEncoded = encodePrecompressedPackedRecordFields(params);
        const nativeMrf5 = encodePrecompressedPackedRecordFieldsNative(
            {...wasm, encode_precompressed_packed_record_fields_lz4: void 0},
            params,
        );
        const nativeLz4 = encodePrecompressedPackedRecordFieldsNative(wasm, params);
        expect(jsEncoded).not.toBeNull();
        expect(nativeMrf5).not.toBeNull();
        expect(nativeLz4).not.toBeNull();
        if (jsEncoded === null || nativeMrf5 === null || nativeLz4 === null) { return; }
        expect(jsEncoded.inlineBlockOffsets).toBe(true);
        expect(nativeMrf5.inlineBlockOffsets).toBe(true);
        expect(nativeLz4.inlineBlockOffsets).toBe(true);
        expect(nativeMrf5.format).toBe(jsEncoded.format);
        expect(nativeMrf5.hash).toBe(jsEncoded.hash);
        expect([...nativeMrf5.bytes]).toEqual([...jsEncoded.bytes]);
        // Flags word at header[4] must carry MRF5_FLAG_OFFSET_RUNS (8) | MRF5_FLAG_INLINE_BLOCK_RUNS (32).
        const flags = new Uint32Array(jsEncoded.bytes.buffer, jsEncoded.bytes.byteOffset, 7)[4];
        expect((flags & 40)).toBe(40);
        expect(nativeLz4.format).toBe(7);
    });

    test('round-trips extended Daijirin4 compact and VNDB spaced structured-content tokens', async () => {
        const daijirinGlossary = [
            {
                type: 'structured-content',
                content: [
                    {tag: 'span', data: {name: '見出部'}, content: {tag: 'span', style: {fontWeight: 'bold'}, data: {name: '見出仮名'}, content: 'あ'}},
                    {tag: 'span', style: {fontSize: '0.6em'}, data: {name: '歴史仮名'}, content: 'あ'},
                    {tag: 'span', style: {fontSize: '0.7em', verticalAlign: 'super', marginRight: 0.25, marginLeft: 0.25}, data: {name: 'アクセントG'}, content: {tag: 'span', data: {name: 'アクセント'}, content: {tag: 'span', data: {name: 'accent'}, content: '0'}}},
                    {tag: 'span', data: {name: '表記G'}, content: [{tag: 'span', data: {name: '標準表記'}, content: '阿'}]},
                    {tag: 'div', data: {name: '解説部'}, content: {tag: 'div', data: {name: '大語義'}, content: {tag: 'div', data: {name: '準大語義'}, content: {tag: 'div', data: {name: '中語義'}, content: [{tag: 'div', data: {name: '語義G'}, content: [{tag: 'span', data: {name: '語釈'}, content: '説明'}, {tag: 'span', style: {fontWeight: 'normal', fontSize: '0.6em', verticalAlign: 'super'}, data: {name: 'ルビG'}, content: '(るび)'}, {tag: 'div', data: {name: '用例'}, content: '例文'}]}]}}}},
                ],
            },
        ];
        const vndbGlossary = '[{"type": "structured-content", "content": [{"tag": "div", "style": {"fontWeight": "bold", "fontSize": "1.2em"}, "content": "フォーニ"}, {"tag": "div", "style": {"fontStyle": "italic", "color": "#666", "marginBottom": "8px"}, "content": "Phorni"}, {"tag": "img", "path": "img/cc1.webp", "width": 80, "height": 100, "sizeUnits": "px", "collapsible": false, "collapsed": false, "background": false}, {"tag": "span", "style": {"background": "#2196F3", "color": "white", "padding": "2px 6px", "borderRadius": "3px", "fontSize": "0.85em", "marginTop": "4px"}, "content": "Main"}, {"tag": "span", "style": {"background": "#FF9800", "color": "white", "padding": "2px 6px", "borderRadius": "3px", "fontSize": "0.85em", "marginTop": "4px"}, "content": "Side"}, {"tag": "span", "style": {"background": "#4CAF50", "color": "white", "padding": "2px 6px", "borderRadius": "3px", "fontSize": "0.85em", "marginTop": "4px"}, "content": "Appears"}]}]';
        const daijirinJson = JSON.stringify(daijirinGlossary);
        const bankBytes = new TextEncoder().encode(`[["阿","あ","","",0,${daijirinJson},1,""],["フォーニ","ふぉーに","name","",75,${vndbGlossary},2,""]]`);
        const decoder = new TextDecoder('utf-8');
        /** @type {string[]} */
        const decodedGlossaries = [];
        /** @type {number[]} */
        const encodedLengths = [];
        await parseTermBankWithWasmColumnChunks([bankBytes], 3, (chunk) => {
            const slab = chunk.contentBytesBuffer;
            const meta = chunk.contentMetaList;
            expect(slab).toBeInstanceOf(Uint8Array);
            expect(meta).toBeInstanceOf(Uint32Array);
            if (!(slab instanceof Uint8Array) || !(meta instanceof Uint32Array)) { return; }
            const baseOffset = chunk.contentBytesBaseOffset ?? 0;
            for (let i = 0; i < chunk.rowCount; ++i) {
                const offset = meta[i * 4];
                const length = meta[i * 4 + 1];
                encodedLengths.push(length);
                const parsed = decodeRawTermContentTokenBinary(slab.subarray(baseOffset + offset, baseOffset + offset + length), decoder);
                expect(parsed).not.toBeNull();
                if (parsed !== null) { decodedGlossaries.push(parsed.glossaryJson); }
            }
        }, 16, {
            singleChunk: true,
            emitTermByteLists: false,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
        });
        expect(decodedGlossaries).toEqual([daijirinJson, vndbGlossary]);
        expect(encodedLengths[0]).toBeLessThan(new TextEncoder().encode(daijirinJson).byteLength / 3);
        expect(encodedLengths[1]).toBeLessThan(new TextEncoder().encode(vndbGlossary).byteLength / 4);
    });

    test('matches and round-trips all content-first structured-content comma tokens without OOB literal reads', async () => {
        const contentFirstGlossary = JSON.stringify([{
            content: [
                {content: [{content: 'meaning', tag: 'li'}], data: {content: 'glossary'}, lang: 'en', style: {listStyleType: 'circle'}, tag: 'ul'},
                {content: [{content: 'ref', tag: 'li'}], data: {content: 'references'}, lang: 'en', style: {listStyleType: "'➡️ '"}, tag: 'ul'},
                {content: 'gloss', data: {content: 'refGlosses'}, style: {fontSize: '65%', verticalAlign: 'middle'}, tag: 'span'},
                {content: [{content: 'note', tag: 'li'}], data: {content: 'notes'}, lang: 'en', style: {listStyleType: "'📝 '"}, tag: 'ul'},
                {content: [{content: 'lang', tag: 'li'}], data: {content: 'sourceLanguages'}, lang: 'en', style: {listStyleType: "'🌐 '"}, tag: 'ul'},
            ],
            type: 'structured-content',
        }]);
        const bankBytes = new TextEncoder().encode(`[["語","ご","","",0,${contentFirstGlossary},1,""]]`);
        const decoder = new TextDecoder('utf-8');
        /** @type {Uint8Array|null} */
        let encodedRow = null;
        await parseTermBankWithWasmColumnChunks([bankBytes], 3, (chunk) => {
            const slab = chunk.contentBytesBuffer;
            const meta = chunk.contentMetaList;
            if (!(slab instanceof Uint8Array) || !(meta instanceof Uint32Array)) { return; }
            const baseOffset = chunk.contentBytesBaseOffset ?? 0;
            encodedRow = slab.slice(baseOffset + meta[0], baseOffset + meta[0] + meta[1]);
        }, 16, {
            singleChunk: true,
            emitTermByteLists: false,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
        });
        expect(encodedRow).not.toBeNull();
        if (encodedRow === null) { return; }
        const parsed = decodeRawTermContentTokenBinary(encodedRow, decoder);
        expect(parsed?.glossaryJson).toBe(contentFirstGlossary);
        // Verify all five content-first comma token codes were emitted (mode 0x03).
        for (const tokenCode of [0x06, 0x16, 0x17, 0x19, 0x1a]) {
            expect(encodedRow).toContain(tokenCode);
        }
    });

    maybeTest('round-trips V9_FLAG_SORTED_FC_KEYS across buckets, >=255-byte shared prefixes, tie-runs, and rejects corruption', async () => {
        const zstdWasmBytes = await readFile(path.resolve(__dirname, '../ext/lib/zstd.wasm'));
        const zstdModule = await WebAssembly.compile(zstdWasmBytes);
        await initializeTermContentZstd({module: zstdModule, dictionary: new Uint8Array(0)}, {prewarmWorkers: false});

        // Build >= 512 KiB of keys with avg key length >= 14 bytes so V9_FLAG_SORTED_FC_KEYS
        // triggers naturally, including:
        //  - keys sharing >= 255 bytes (exercising shared === 255 monotonicity + >96-byte prefix fallback)
        //  - >32 keys sharing the exact same 12-byte prefix (exercising recursive 6-byte packed sort)
        //  - short (<6 byte) keys & UTF-8 Japanese character names
        //  - paired readings living in completely different sorted buckets
        const longPrefix270 = 'L'.repeat(270);
        const tiePrefix12 = 'TIE_PREFIX12';
        /** @type {Array<[string, string, string, string, number, string[], number, string]>} */
        const rows = [
            [`${longPrefix270}_alpha`, 'short', '', '', 10, ['long-a'], 101, ''],
            [`${longPrefix270}_beta`, `${longPrefix270}_beta_reading`, '', '', 20, ['long-b'], 102, ''],
            [`${longPrefix270}_beta_longer`, 'z', '', '', 30, ['long-c'], 101, ''],
            ['日本', 'にほん', '', '', 50, ['japan'], 200, ''],
            ['a', 'b', '', '', 5, ['short-pair'], 201, ''],
        ];
        for (let i = 0; i < 40; ++i) {
            rows.push([
                `${tiePrefix12}_${String(39 - i).padStart(3, '0')}_entry`,
                `read_tie_${String(i).padStart(3, '0')}`,
                '',
                '',
                i,
                ['tie'],
                300 + (i % 7),
                '',
            ]);
        }
        // Add enough ~36-byte keys to exceed 512 KiB across multiple 96 KiB sorted buckets.
        for (let i = 0; i < 10000; ++i) {
            const rev = 9999 - i;
            const bucketTag = String.fromCharCode(65 + (rev % 26));
            const expr = `${bucketTag}_character_name_${String(rev).padStart(5, '0')}_padding_data_xyz`;
            const read = i % 3 === 0 ? '' : `${String.fromCharCode(97 + (i % 26))}_reading_${String(i).padStart(5, '0')}_padding_read_xyz`;
            rows.push([expr, read, '', '', i % 100, ['g'], 1000 + (i % 50), '']);
        }
        // The bytes after a short key can match the rest of the next sorted
        // key. Only bytes inside the shorter key count towards its prefix.
        const shortStart = rows.length;
        rows.push(
            ['x', 'yz', '', '', 0, ['short'], 700, ''],
            ['xyz', 'xyz12345', '', '', 0, ['prefix'], 701, ''],
            ['xyz123456', 'xyz12345678901234', '', '', 0, ['suffix'], 702, ''],
            ['zz', 'zq', '', '', 0, ['slab tail'], 703, ''],
        );
        const sourceBytes = textEncoder.encode(JSON.stringify(rows));
        /** @type {{bytes: Uint8Array|null, routeFilter: Uint32Array|null}} */
        const captured = {bytes: null, routeFilter: null};
        await parseTermBankWithWasmColumnChunks([sourceBytes], 3, (chunk) => {
            const first = chunk.preparedLookupIndexes?.values().next().value;
            if (first) {
                captured.bytes = first.bytes;
                captured.routeFilter = first.routeFilter ?? null;
            }
        }, 65534, {
            singleChunk: true,
            emitTermByteLists: false,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            prepareLookupIndexes: true,
            omitPreparedPlanStrings: true,
            compressLookupKeys: (buf, _dict, level) => compressTermContentZstd(buf, null, level ?? 1),
        });
        expect(captured.bytes).toBeInstanceOf(Uint8Array);
        const encoded = captured.bytes;
        const routeFilter = captured.routeFilter;
        if (encoded === null) { return; }
        const {base, derived} = splitPersistedTermLookupIndex(encoded);
        expect(derived.byteLength).toBe(0);
        const baseHeader = new Uint32Array(base.buffer, base.byteOffset, 8);
        const v9Flags = baseHeader[6];
        const expectedFlags = (
            V9_FLAG_SORTED_FC_KEYS | V9_FLAG_OMIT_DERIVED | V9_FLAG_ZSTD_KEYS |
            V9_FLAG_ZSTD_BASE_COLUMNS | V9_FLAG_DELTA_SEQUENCE_KEYS | V9_FLAG_DELTA_PLANES
        );
        expect(v9Flags & expectedFlags).toBe(expectedFlags);
        // Stored key container should be strictly smaller than raw key bytes.
        expect(baseHeader[7]).toBeLessThan(baseHeader[2]);

        // 1) Full decode (decodeAllSortedFcBuckets) round-trips every row, prefix, and sequence.
        const full = parsePersistedTermLookupIndex(encoded);
        expect(full.expressionKeys.length).toBe(rows.length);
        for (const rowIdx of [0, 1, 2, 3, 4, 5, 44, 100, 3500, shortStart, shortStart + 1, shortStart + 2, rows.length - 1]) {
            const row = rows[rowIdx];
            const expr = row[0];
            const read = row[1];
            const seq = row[6];
            expect(textDecoder.decode(/** @type {Uint8Array} */ (getPersistedTermKeyBytes(full, rowIdx, 'expression')))).toBe(expr);
            const expectedRead = read.length === 0 || read === expr ? null : read;
            const actualRead = getPersistedTermKeyBytes(full, rowIdx, 'reading');
            expect(actualRead === null ? null : textDecoder.decode(actualRead)).toBe(expectedRead);
            expect(getPersistedTermSequence(full, rowIdx)).toBe(seq);
        }
        expect(findPrefixRows(full, textEncoder.encode(`${longPrefix270}_beta`), 'expression').map((r) => r.row).sort((a, b) => a - b)).toEqual([1, 2]);
        expect(findSequenceRows(full, 101).sort((a, b) => a - b)).toEqual([0, 2]);

        // 2) Exact lazy bucket query (querySortedFcBaseExact) matches full decode for hits,
        //    misses, paired cross-bucket readings, and >=255-byte prefix keys.
        const queryTerms = [
            `${longPrefix270}_alpha`,
            `${longPrefix270}_beta_longer`,
            '日本',
            'にほん',
            `${tiePrefix12}_015_entry`,
            'read_tie_010',
            'a',
            'x',
            'xyz',
            'xyz12345',
            'xyz123456',
            'xyz12345678901234',
            'zz',
            'zq',
            'not-present-anywhere',
            '\u0000', // lexicographically before all keys (bucket < 0 path)
        ];
        const exactQueries = queryTerms.map((t) => {
            const b = textEncoder.encode(t);
            return {bytes: b, hash: hashTermLookupKeyBytes(b)};
        });
        const baseHash = hashTermLookupKeyBytes(base);
        const exact = parseChecksummedPersistedTermLookupIndex(encoded, null, null, exactQueries, {
            compactMatchedRowsOnly: true,
            expectedBaseHash: baseHash,
            baseChecksumFn: hashTermLookupKeyBytes,
        });
        for (let i = 0; i < queryTerms.length; ++i) {
            const q = exactQueries[i];
            expect(findExactRows(exact, q.bytes, 'expression', q.hash).sort((a, b) => a - b))
                .toEqual(findExactRows(full, q.bytes, 'expression', q.hash).sort((a, b) => a - b));
            expect(findExactRows(exact, q.bytes, 'reading', q.hash).sort((a, b) => a - b))
                .toEqual(findExactRows(full, q.bytes, 'reading', q.hash).sort((a, b) => a - b));
        }
        // Paired key bytes for matched rows must survive compact lazy lookup.
        expect(textDecoder.decode(/** @type {Uint8Array} */ (getPersistedTermKeyBytes(exact, 0, 'reading')))).toBe('short');
        expect(textDecoder.decode(/** @type {Uint8Array} */ (getPersistedTermKeyBytes(exact, 3, 'reading')))).toBe('にほん');
        expect(getPersistedTermSequence(exact, 3)).toBe(200);

        // 3) rebuildPersistedTermLookupIndexFromBase & buildTermLookupFilterFromBase work cleanly.
        const rebuilt = rebuildPersistedTermLookupIndexFromBase(base);
        const rebuiltParsed = parsePersistedTermLookupIndex(rebuilt);
        expect(findExactRows(rebuiltParsed, textEncoder.encode('日本'), 'expression')).toEqual([3]);
        expect(findExactRows(rebuiltParsed, textEncoder.encode(`${longPrefix270}_beta`), 'expression')).toEqual([1]);
        expect(getPersistedTermSequence(rebuiltParsed, 3)).toBe(200);
        expect(buildTermLookupFilterFromBase(base, routeFilter)).toBe(routeFilter);
        expect(buildTermLookupFilterFromBase(base, null)).toBeNull();

        // 4) Corruption & integrity rejections.
        // 4a) Bad expectedBaseHash rejected.
        expect(() => parseChecksummedPersistedTermLookupIndex(encoded, null, null, exactQueries, {
            compactMatchedRowsOnly: true,
            expectedBaseHash: (baseHash ^ 1) >>> 0,
            baseChecksumFn: hashTermLookupKeyBytes,
        })).toThrow('Lookup index authoritative base checksum failed');

        // 4b) Corrupt bucketCount = 0 rejected.
        const badBucketCount = new Uint8Array(encoded);
        new DataView(badBucketCount.buffer, badBucketCount.byteOffset + 48, 8).setUint32(0, 0, true);
        expect(() => parsePersistedTermLookupIndex(badBucketCount)).toThrow();
        expect(() => parseChecksummedPersistedTermLookupIndex(badBucketCount, null, null, exactQueries)).toThrow();

        // 4c) Corrupt firstKey byte in directory breaks sorted-order / first-key parity.
        const badFirstKey = new Uint8Array(encoded);
        const bucketCount = new DataView(encoded.buffer, encoded.byteOffset + 48, 8).getUint32(0, true);
        const idsBytes = ((bucketCount + 1) * 2 + 3) & ~3;
        const fkBytesStart = 48 + 8 + idsBytes + (bucketCount + 1) * 8 + bucketCount * 4;
        badFirstKey[fkBytesStart] ^= 0xff;
        expect(() => parsePersistedTermLookupIndex(badFirstKey)).toThrow();
        expect(() => parseChecksummedPersistedTermLookupIndex(badFirstKey, null, null, exactQueries)).toThrow();

        // 4d) Corrupt compressed bucket payload rejected.
        const badBucketPayload = new Uint8Array(encoded);
        const fkLen = new DataView(encoded.buffer, encoded.byteOffset + 48, 8).getUint32(4, true);
        const compStart = fkBytesStart + ((fkLen + 3) & ~3);
        badBucketPayload[compStart] ^= 0xff;
        badBucketPayload[compStart + 1] ^= 0xff;
        expect(() => parsePersistedTermLookupIndex(badBucketPayload)).toThrow();

        // 4e) Corrupt compressed base columns rejected.
        const badCols = new Uint8Array(encoded);
        const storedKeyLen = baseHeader[7];
        const colsStart = 48 + ((storedKeyLen + 3) & ~3) + 4;
        badCols[colsStart] ^= 0xff;
        badCols[colsStart + 1] ^= 0xff;
        expect(() => parsePersistedTermLookupIndex(badCols)).toThrow();

        // 4f) Invalid flag combination (V9_FLAG_SORTED_FC_KEYS without V9_FLAG_ZSTD_KEYS) rejected.
        const badFlags = new Uint8Array(encoded);
        new DataView(badFlags.buffer, badFlags.byteOffset + 16 + 24, 4).setUint32(0, v9Flags & ~V9_FLAG_ZSTD_KEYS, true);
        expect(() => parsePersistedTermLookupIndex(badFlags)).toThrow();

        // Start with only the expression bucket so the native planner finds the paired reading bucket.
        expect(await loadNativeLookupChecks()).not.toBeNull();
        const proof = getNativeTermLookupEncoding(encoded);
        if (proof === null) { throw new Error('Expected native lookup writer proof'); }
        const retained = new Uint8Array(40 + encoded.byteLength);
        copyTermLookupWriterPayload(retained, 40, encoded, proof);
        const payload = retained.subarray(40);
        const writerEvidence = {chunk: retained, baseHash, derivedHash: 0};
        const [query] = exactQueries;
        const pairedQueries = [query];
        const jobs = inspectPersistedTermLookupSortedFcZstdJobs(payload, pairedQueries);
        expect(jobs?.buckets).toHaveLength(1);
        if (!jobs?.baseColumns) { throw new Error('Expected compressed sorted lookup columns'); }
        const predecodedColumns = decompressTermContentZstd(jobs.baseColumns.src, null, {maxOutputSize: jobs.baseColumns.maxOutputSize});
        const originalColumns = new Uint8Array(predecodedColumns);
        const predecodedBuckets = new Map(jobs.buckets.map(({bucketIndex, src, maxOutputSize}) => [
            bucketIndex, decompressTermContentZstd(src, null, {maxOutputSize}),
        ]));
        const plan = planSortedFcPairedBucketJobs({
            payload,
            exactQueryKeys: pairedQueries,
            predecodedBaseColumns: predecodedColumns,
            predecodedBuckets,
            skipRowValidation: true,
        });
        expect(plan?.pairedBuckets).toHaveLength(1);
        const badUniform = new Uint8Array(payload);
        new DataView(badUniform.buffer).setUint32(40, v9Flags | 2, true);
        expect(planSortedFcPairedBucketJobs({
            payload: badUniform,
            exactQueryKeys: pairedQueries,
            predecodedBaseColumns: predecodedColumns.subarray(0, (rows.length + baseHeader[4]) * 4),
            predecodedBuckets,
            skipRowValidation: true,
        })).toBeNull();
        if (!plan?.precomputedColumns?.nativeResult) { throw new Error('Expected native precomputed sorted lookup columns'); }
        for (const {bucketIndex, src, maxOutputSize} of plan.pairedBuckets) {
            predecodedBuckets.set(bucketIndex, decompressTermContentZstd(src, null, {maxOutputSize}));
        }
        for (const precomputed of [plan.precomputedColumns, null]) {
            const matched = parseChecksummedPersistedTermLookupIndex(payload, null, writerEvidence, pairedQueries, {
                compactMatchedRowsOnly: true,
                predecodedZstdBaseColumns: predecodedColumns,
                predecodedSortedFcBuckets: predecodedBuckets,
                precomputedSortedFcColumns: precomputed,
            });
            expect(findExactRows(matched, query.bytes, 'expression', query.hash)).toEqual([0]);
            expect(getPersistedTermKeyBytes(matched, 0, 'reading')).toEqual(getPersistedTermKeyBytes(full, 0, 'reading'));
            expect(getPersistedTermSequence(matched, 0)).toBe(getPersistedTermSequence(full, 0));
            expect(predecodedColumns).toEqual(originalColumns);
        }
    });

    maybeTest('round-trips compact Zstd delta planes with odd rows, no readings, and large sequence IDs', async () => {
        const zstdWasmBytes = await readFile(path.resolve(__dirname, '../ext/lib/zstd.wasm'));
        const zstdModule = await WebAssembly.compile(zstdWasmBytes);
        await initializeTermContentZstd({module: zstdModule, dictionary: new Uint8Array(0)}, {prewarmWorkers: false});

        const sequenceIds = [2_147_483_647, 13, 2_147_000_000, 0, 1_073_741_824, -1];
        const expressions = Array.from({length: 1025}, (_, i) => `term_${String(i).padStart(4, '0')}_entry`);
        const rows = expressions.map((expression, i) => [expression, '', '', '', 0, ['definition'], sequenceIds[i % sequenceIds.length], '']);
        /** @type {{bytes: Uint8Array|null}} */
        const captured = {bytes: null};
        await parseTermBankWithWasmColumnChunks([textEncoder.encode(JSON.stringify(rows))], 3, (chunk) => {
            captured.bytes = chunk.preparedLookupIndexes?.values().next().value?.bytes ?? null;
        }, 65534, {
            singleChunk: true,
            emitTermByteLists: false,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            prepareLookupIndexes: true,
            omitPreparedPlanStrings: true,
            compactStorageTarget: true,
            compressLookupKeys: (buf, _dict, level) => compressTermContentZstd(buf, null, level ?? 1),
        });
        const encoded = captured.bytes;
        if (encoded === null) { throw new Error('Expected native compact lookup bytes'); }
        expect(getNativeTermLookupEncoding(encoded)).not.toBeNull();
        const v9Flags = new DataView(encoded.buffer, encoded.byteOffset).getUint32(40, true);
        const expectedFlags = V9_FLAG_ZSTD_KEYS | V9_FLAG_ZSTD_BASE_COLUMNS | V9_FLAG_DELTA_SEQUENCE_KEYS | V9_FLAG_DELTA_PLANES;
        expect(v9Flags & expectedFlags).toBe(expectedFlags);
        expect(v9Flags & V9_FLAG_SORTED_FC_KEYS).toBe(0);

        const full = parsePersistedTermLookupIndex(encoded);
        const {base} = splitPersistedTermLookupIndex(encoded);
        const rebuilt = parsePersistedTermLookupIndex(rebuildPersistedTermLookupIndexFromBase(base));
        for (const result of [full, rebuilt]) {
            expect(result.expressionKeys).toHaveLength(rows.length);
            expect(result.noReadings).toBe(true);
            for (const i of [0, 1, 2, 3, 4, 5, rows.length - 1]) {
                const sequence = sequenceIds[i % sequenceIds.length];
                expect(getPersistedTermKeyBytes(result, i, 'expression')).toEqual(textEncoder.encode(expressions[i]));
                expect(getPersistedTermSequence(result, i)).toBe(sequence < 0 ? null : sequence);
            }
        }

        const sections = inspectPersistedTermLookupZstdSections(encoded);
        if (!sections?.keyBytes || !sections.baseColumns) { throw new Error('Expected compressed compact lookup keys and columns'); }
        const {keyBytes, baseColumns} = sections;
        const predecodedKeys = decompressTermContentZstd(keyBytes.src, null, {maxOutputSize: keyBytes.maxOutputSize});
        const predecodedColumns = decompressTermContentZstd(baseColumns.src, null, {maxOutputSize: baseColumns.maxOutputSize});
        const originalKeys = new Uint8Array(predecodedKeys);
        const originalColumns = new Uint8Array(predecodedColumns);
        const queryRows = [0, rows.length - 1];
        const exactQueries = queryRows.map((i) => {
            const bytes = textEncoder.encode(expressions[i]);
            return {bytes, hash: hashTermLookupKeyBytes(bytes)};
        });
        expect(await loadNativeLookupChecks()).not.toBeNull();
        for (let attempt = 0; attempt < 2; ++attempt) {
            const exact = parseChecksummedPersistedTermLookupIndex(encoded, null, null, exactQueries, {
                compactMatchedRowsOnly: true,
                predecodedZstdKeyBytes: predecodedKeys,
                predecodedZstdBaseColumns: predecodedColumns,
            });
            for (const [queryIndex, {bytes, hash}] of exactQueries.entries()) {
                const row = queryRows[queryIndex];
                expect(findExactRows(exact, bytes, 'expression', hash)).toEqual([row]);
                expect(getPersistedTermKeyBytes(exact, row, 'reading')).toBeNull();
                expect(getPersistedTermSequence(exact, row)).toBe(sequenceIds[row % sequenceIds.length]);
            }
            expect(predecodedKeys).toEqual(originalKeys);
            expect(predecodedColumns).toEqual(originalColumns);
        }

        for (const requiredFlag of [V9_FLAG_DELTA_SEQUENCE_KEYS, V9_FLAG_ZSTD_BASE_COLUMNS]) {
            const badFlags = new Uint8Array(encoded);
            new DataView(badFlags.buffer, badFlags.byteOffset).setUint32(40, v9Flags & ~requiredFlag, true);
            expect(() => parsePersistedTermLookupIndex(badFlags)).toThrow('Invalid persisted term lookup index dimensions');
            expect(() => rebuildPersistedTermLookupIndexFromBase(splitPersistedTermLookupIndex(badFlags).base))
                .toThrow('Invalid persisted term lookup base dimensions');
        }
    });

    maybeTest('keeps paired variant keys searchable across large uniform and mixed sequence runs', async () => {
        const zstdWasmBytes = await readFile(path.resolve(__dirname, '../ext/lib/zstd.wasm'));
        const zstdModule = await WebAssembly.compile(zstdWasmBytes);
        await initializeTermContentZstd({module: zstdModule, dictionary: new Uint8Array(0)}, {prewarmWorkers: false});

        const count = 10001;
        const rows = Array.from({length: count}, (_, i) => {
            const suffix = String((i * 997) % count).padStart(5, '0');
            return [`共通表記かな${suffix}`, `きょうつうよみ${suffix}`, '', '', 0, ['d'], 42, ''];
        });
        for (const uniform of [true, false]) {
            if (!uniform) { rows[count - 1][6] = 43; }
            /** @type {{bytes: Uint8Array|null}} */
            const captured = {bytes: null};
            await parseTermBankWithWasmColumnChunks([rows.slice(0, 5000), rows.slice(5000)].map((bank) => textEncoder.encode(JSON.stringify(bank))), 3, (chunk) => {
                const bytes = chunk.preparedLookupIndexes?.get(`0:${count}`)?.bytes;
                if (bytes instanceof Uint8Array) { captured.bytes = Uint8Array.from(bytes); }
            }, count, {
                emitTermByteLists: false,
                omitPreparedPlanStrings: true,
                prepareLookupIndexes: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                singleChunk: true,
                compressLookupKeys: (bytes, _dict, level) => compressTermContentZstd(bytes, null, level ?? 1),
            });
            const encoded = captured.bytes;
            if (encoded === null) { throw new Error('Missing paired lookup index'); }
            const {base} = splitPersistedTermLookupIndex(encoded);
            const flags = new DataView(base.buffer, base.byteOffset).getUint32(24, true);
            expect(flags & V9_FLAG_SORTED_FC_KEYS).toBe(V9_FLAG_SORTED_FC_KEYS);
            expect(Boolean(flags & V9_FLAG_COMPACT_KANA_KEYS)).toBe(!uniform);
            const full = parsePersistedTermLookupIndex(encoded);
            const queries = [0, 5000, count - 1].map((i) => {
                const bytes = textEncoder.encode(String(rows[i][1]));
                return {bytes, hash: hashTermLookupKeyBytes(bytes)};
            });
            const exact = parseChecksummedPersistedTermLookupIndex(encoded, null, null, queries, {
                compactMatchedRowsOnly: true,
                expectedBaseHash: hashTermLookupKeyBytes(base),
                baseChecksumFn: hashTermLookupKeyBytes,
            });
            for (const [q, i] of [0, 5000, count - 1].entries()) {
                expect(findExactRows(exact, queries[q].bytes, 'reading', queries[q].hash)).toEqual([i]);
                for (const index of [full, exact]) {
                    expect(getPersistedTermKeyBytes(index, i, 'expression')).toEqual(textEncoder.encode(String(rows[i][0])));
                    expect(getPersistedTermSequence(index, i)).toBe(rows[i][6]);
                }
            }
            expect(findPrefixRows(full, textEncoder.encode('共通表記かな0000'), 'expression')).toHaveLength(10);
        }
    });

    maybeTest('keeps native lookup index capacity sufficient for high-key-ratio sorted-FC and <512-row tail chunks', async () => {
        // 1) Non-fused multi-chunk run with chunkSize=512 and 511-row tail chunk must encode native lookup index for both chunks.
        const tailRows = Array.from({length: 1023}, (_, i) => [
            `term_${i}`,
            `read_${i}`,
            'n',
            '',
            i,
            [`def_${i}`],
            i,
            '',
        ]);
        /** @type {Array<{rowCount: number, preparedLookupIndexes: Map<string, unknown>|undefined}>} */
        const chunks = [];
        await parseTermBankWithWasmColumnChunks(
            [textEncoder.encode(JSON.stringify(tailRows))],
            3,
            (chunk) => {
                chunks.push({rowCount: chunk.rowCount, preparedLookupIndexes: chunk.preparedLookupIndexes});
            },
            512,
            {
                experimentalSkipFusedParse: true,
                prepareLookupIndexes: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
            },
        );
        expect(chunks.map((c) => c.rowCount)).toEqual([512, 511]);
        expect(chunks[0].preparedLookupIndexes?.size).toBe(1);
        expect(chunks[1].preparedLookupIndexes?.size).toBe(1);

        // 2) High key/row ratio (15000 rows, 30000 distinct 25-byte keys, distinct sequences) must succeed with v9 sorted FC.
        const rowCount = 15000;
        const denseRows = Array.from({length: rowCount}, (_, i) => {
            const tag = String(i).padStart(6, '0');
            const rev = [...String(i)].reverse()
                .join('')
                .padStart(6, '0');
            return [
                `e${rev}_${tag}_abcdefghij`,
                `r${tag}_${rev}_klmnopqrst`,
                '',
                '',
                1,
                ['d'],
                i + 1,
                '',
            ];
        });
        /** @type {Uint8Array|null} */
        let preparedBytes = null;
        await parseTermBankWithWasmColumnChunks(
            [textEncoder.encode(JSON.stringify(denseRows))],
            3,
            (chunk) => {
                const entry = chunk.preparedLookupIndexes?.get(`0:${rowCount}`);
                if (entry?.bytes instanceof Uint8Array) {
                    preparedBytes = Uint8Array.from(entry.bytes);
                }
            },
            rowCount,
            {
                prepareLookupIndexes: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                singleChunk: true,
                compressLookupKeys: (bytes) => compressTermContentZstd(bytes, null, 1),
            },
        );
        expect(preparedBytes).not.toBeNull();
        const verifiedBytes = /** @type {Uint8Array|null} */ (preparedBytes);
        if (verifiedBytes !== null) {
            const flags = new DataView(verifiedBytes.buffer, verifiedBytes.byteOffset + 16 + 24, 4).getUint32(0, true);
            expect((flags & V9_FLAG_SORTED_FC_KEYS) !== 0).toBe(true);
        }
    });

    test('round-trips Jitendex spaced-ext structured-content tags including div/span/a/attribution/xref', async () => {
        const glossary = [{
            type: 'structured-content',
            content: [{
                tag: 'div',
                data: {content: 'sense-group'},
                content: [{
                    tag: 'div',
                    data: {content: 'sense'},
                    content: [
                        {tag: 'span', title: 'noun (common) (futsuumeishi)', data: {class: 'tag', code: 'n', content: 'part-of-speech-info'}, content: 'noun'},
                        {tag: 'div', data: {content: 'extra-info'}, content: 'note'},
                        {tag: 'div', data: {content: 'example-sentence-a'}, content: {tag: 'span', data: {content: 'example-keyword'}, content: '日本'}},
                        {tag: 'div', data: {content: 'example-sentence-b'}, content: 'Japan'},
                        {tag: 'div', data: {content: 'forms'}, content: [{tag: 'div', content: ['form']}]},
                        {tag: 'div', data: {content: 'attribution'}, content: 'attr'},
                        {tag: 'div', data: {content: 'xref-glossary'}, content: 'see'},
                        {tag: 'span', content: 'plain'},
                        {tag: 'span', data: {content: 'attribution-footnote'}, content: 'fn'},
                        {tag: 'a', href: '?query=日本', content: 'link'},
                        {tag: 'a', href: 'https://www.edrdg.org/jmwsgi/entr.py?svc=jmdict&q=123', content: 'jm'},
                    ],
                }],
            }],
        }];
        const spacedJson = JSON.stringify(glossary)
            .replace(/:/g, ': ')
            .replace(/,/g, ', ');
        const bankBytes = textEncoder.encode(`[["日本","にほん","n","n",10,${spacedJson},1,""]]`);
        /** @type {Uint8Array|null} */
        let rowBytes = null;
        await parseTermBankWithWasmColumnChunks(
            [bankBytes],
            3,
            (chunk) => {
                const meta = chunk.contentMetaList;
                const slab = chunk.contentBytesBuffer;
                if (meta instanceof Uint32Array && slab instanceof Uint8Array) {
                    const base = chunk.contentBytesBaseOffset ?? 0;
                    rowBytes = Uint8Array.from(slab.subarray(base + meta[0], base + meta[0] + meta[1]));
                }
            },
            1,
            {
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                singleChunk: true,
            },
        );
        expect(rowBytes).not.toBeNull();
        if (rowBytes === null) { return; }
        const decoded = decodeRawTermContentTokenBinary(rowBytes, textDecoder);
        expect(decoded).not.toBeNull();
        expect(decoded?.glossaryJson).toBe(spacedJson);
    });

    maybeTest('copies short token fields without changing adjacent bytes or deduplication', async () => {
        const lengths = [0, 1, 2, 3, 4, 5, 7, 8, 9, 14, 15, 16, 17, 30, 31, 32, 33, 63, 64, 127, 128, 255, 256, 257];
        const cases = lengths.flatMap((length) => {
            const value = 'aB3'.repeat(Math.ceil(length / 3)).slice(0, length);
            return [
                {rules: '', definitionTags: value, termTags: '', glossary: [value]},
                {rules: value, definitionTags: '日本', termTags: value, glossary: [value + '"']},
            ];
        });
        const rows = cases.flatMap(({rules, definitionTags, termTags, glossary}, index) => {
            const row = [`key-${index}`, '', definitionTags, rules, 0, glossary, index, termTags];
            return [row, row];
        });
        let checked = 0;
        await parseTermBankWithWasmColumnChunks(
            textEncoder.encode(JSON.stringify(rows)),
            3,
            ({rowCount, contentMetaList, contentBytesBuffer, contentBytesBaseOffset}) => {
                if (!(contentMetaList instanceof Uint32Array) || !(contentBytesBuffer instanceof Uint8Array)) {
                    throw new Error('Expected token-binary content metadata');
                }
                for (let i = 0; i < rowCount; i += 2) {
                    const {rules, definitionTags, termTags, glossary} = cases[i / 2];
                    const fields = [rules, definitionTags, termTags, glossary].map((field) => JSON.stringify(field));
                    const expected = textEncoder.encode('MBR6' + fields.join('\0'));
                    const start = (contentBytesBaseOffset ?? 0) + contentMetaList[i * 4];
                    expect(contentMetaList[i * 4 + 1]).toBe(expected.length);
                    expect(Uint8Array.from(contentBytesBuffer.subarray(start, start + expected.length))).toEqual(expected);
                    expect(contentMetaList.slice(i * 4, i * 4 + 4)).toEqual(contentMetaList.slice(i * 4 + 4, i * 4 + 8));
                    ++checked;
                }
            },
            rows.length,
            {validateGlossaryTypes: true, computeContentHashes: true, emitContentSlab: true, emitTokenBinaryContent: true, singleChunk: true},
        );
        expect(checked).toBe(cases.length);
    });

    maybeTest('preserves spaced-ext followup tokens at byte limits and on near misses', async () => {
        /** @type {Array<{node: string, codes: number[]}>} */
        const cases = [];
        /**
         * @param {string} suffix
         * @param {string|string[]} content
         * @param {number[]} codes
         */
        const link = (suffix, content, codes) => {
            cases.push({node: `{"tag": "a", "href": ${JSON.stringify('?query=' + suffix)}, "content": ${JSON.stringify(content)}}`, codes});
        };
        for (const length of [0, 15, 16, 17, 191, 192, 193]) {
            link('a'.repeat(length), '日本', length < 192 ? [0x43] : []);
        }
        link('a'.repeat(185) + '日本', ['日本'], [0x44]);
        link('a'.repeat(186) + '日本', ['日本'], []);
        link('a'.repeat(15) + '"quoted"', '日本', []);
        link('a'.repeat(16) + '\\backslash', ['日本'], []);

        /**
         * @param {number} length
         * @param {number} width
         * @param {number[]} codes
         */
        const image = (length, width, codes) => {
            const path = 'a'.repeat(length - 5) + '.webp';
            cases.push({
                node: `{"tag": "img", "path": ${JSON.stringify(path)}, "width": ${width}, "height": 100, "sizeUnits": "px", "collapsible": false, "collapsed": false, "background": false}`,
                codes,
            });
        };
        image(63, 80, [0x42]);
        image(64, 80, []);
        image(65, 80, []);
        image(63, 81, []);

        /**
         * @param {string} code
         * @param {string} type
         * @param {number[]} codes
         */
        const span = (code, type, codes) => {
            cases.push({
                node: `{"tag": "span", "title": "日本語", "data": {"class": "tag", "code": ${JSON.stringify(code)}, "content": ${JSON.stringify(type)}}, "content": "日本"}`,
                codes,
            });
        };
        span('n'.repeat(31), 'part-of-speech-info', [0x45, 0x46]);
        span('n'.repeat(32), 'part-of-speech-info', [0x45]);
        span('n'.repeat(15) + '"n', 'part-of-speech-info', [0x45]);
        span('n'.repeat(16) + '\\n', 'part-of-speech-info', [0x45]);
        span('n', 'part-of-speech-notice', [0x45]);

        const glossaries = cases.map(({node}, i) => {
            const content = i % 2 === 0 ? node : `"prefix", ${node}`;
            return `[{"type": "structured-content", "content": [${content}]}]`;
        });
        const rows = glossaries.map((glossary, i) => `["term-${i}","","","",0,${glossary},${i + 1},""]`);
        /** @type {Uint8Array[]} */
        const encoded = [];
        await parseTermBankWithWasmColumnChunks(
            textEncoder.encode(`[${rows.join(',')}]`),
            3,
            ({rowCount, contentMetaList, contentBytesBuffer, contentBytesBaseOffset}) => {
                if (!(contentMetaList instanceof Uint32Array) || !(contentBytesBuffer instanceof Uint8Array)) {
                    throw new Error('Expected token-binary content metadata');
                }
                for (let i = 0; i < rowCount; ++i) {
                    const offset = (contentBytesBaseOffset ?? 0) + contentMetaList[i * 4];
                    encoded.push(Uint8Array.from(contentBytesBuffer.subarray(offset, offset + contentMetaList[i * 4 + 1])));
                }
            },
            cases.length,
            {emitContentSlab: true, emitTokenBinaryContent: true, singleChunk: true},
        );
        expect(encoded).toHaveLength(cases.length);
        for (const [i, bytes] of encoded.entries()) {
            const header = decodeRawTermContentTokenHeader(bytes, textDecoder);
            if (header === null) { throw new Error('Expected a raw-v6 record'); }
            const payload = bytes.subarray(header.glossaryJsonOffset);
            expect(payload[0]).toBe(0x04);
            const codes = [];
            for (let j = 1; j < payload.length; ++j) {
                if (payload[j] === 0x1f) {
                    const code = payload[++j];
                    if (code >= 0x42 && code <= 0x49) { codes.push(code); }
                }
            }
            expect(codes, cases[i].node).toEqual(cases[i].codes);
            expect(decodeRawTermContentTokenBinary(bytes, textDecoder)?.glossaryJson).toBe(glossaries[i]);
        }
    });

    maybeTest('fused structured glossaries preserve strict validation, media hints and the token cutoff', async () => {
        const parse = async (/** @type {string} */ glossary, /** @type {boolean} */ fused) => {
            const input = '[["foo","","","",0,' + glossary + ',1,""],["bar","","","",0,["more data after the first glossary"],2,""]]';
            /** @type {Array<{bytes: Uint8Array, media: boolean}>} */
            const rows = [];
            await parseTermBankWithWasmColumnChunks(
                [textEncoder.encode(input)],
                3,
                ({contentMetaList, contentBytesBuffer, contentBytesBaseOffset, mediaRows}) => {
                    if (!contentMetaList || !contentBytesBuffer) { throw new Error('Missing encoded content'); }
                    const offset = (contentBytesBaseOffset ?? 0) + contentMetaList[0];
                    rows.push({
                        bytes: Uint8Array.from(contentBytesBuffer.subarray(offset, offset + contentMetaList[1])),
                        media: mediaRows.some(({index}) => index === 0),
                    });
                },
                1024,
                {
                    experimentalFusedSingleBank: fused,
                    validateGlossaryTypes: true,
                    mediaHintFastScan: true,
                    emitContentSlab: true,
                    emitTokenBinaryContent: true,
                    singleChunk: true,
                },
            );
            return rows;
        };
        const missing = '[{"content":["' + 'a'.repeat(80) + '"]}]';
        const extra = '[{"type": "structured-content", "content": []}, {"tag": "span", "content": "untyped"}]';
        const truncatedWildcard = '[{"content":[{"content":"x","href":"?query=x\\u0026wildcards=off","lang":"ja","tag":"a"}]';
        for (const glossary of [missing, extra, truncatedWildcard]) {
            await expect(parse(glossary, false)).rejects.toThrow();
            await expect(parse(glossary, true)).rejects.toThrow();
        }
        // WTY v2 can consume the opening quote as part of a token, bypassing ordinary string parsing.
        for (const {node, media} of [
            {node: '{"tag":"img","path":"img/1.png"}', media: true},
            {node: '{"path":"img/1.png","tag":"img"}', media: true},
            {node: '{"tag":"div","content":[{"tag":"i\\u006dg","path":"img/2.png"}]}', media: true},
            {node: '{"tag":"\\u0069mage","path":"img/3.png"}', media: true},
            {node: '{"tag":"div","data":{"content":"note"},"content":"img"}', media: true},
            {node: '{"tag":"span","title":"test","data":{"content":"tag","category":"topic"},"content":"image"}', media: true},
            {node: '{"tag":"a","href":"https://en.wiktionary.org/wiki/img","content":"images"}', media: false},
        ]) {
            const glossary = '[{"type":"structured-content","content":[{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":[{"tag":"li","content":[' + node + ']}]}]}]';
            const [reference] = await parse(glossary, false);
            const [fused] = await parse(glossary, true);
            expect(reference.media, node).toBe(media);
            expect(fused.media, node).toBe(media);
            const header = decodeRawTermContentTokenHeader(fused.bytes, textDecoder);
            if (header === null) { throw new Error('Expected a raw-v6 record'); }
            expect(fused.bytes[header.glossaryJsonOffset], node).toBe(0x08);
            expect(decodeRawTermContentTokenBinary(fused.bytes, textDecoder)?.glossaryJson).toBe(glossary);
        }
        for (const glossary of [
            '[{"type": "structured-content", "content": []}]',
            '[{"type": "structured-content", "content": [{"tag": "a", "href": "?query=x", "content": "img"}]}]',
            '[{"type": "structured-content", "content": {"tag": "div", "lang": "ja", "data": {"content": "redirect-glossary"}, "content": ["⟶", {"tag": "a", "href": "?query=x&wildcards=off&primary_reading=y", "content": [{"tag": "ruby", "content": ["労", {"tag": "rt", "content": "ろう"}]}]}]}}, ["労働相", ["redirected from 勞働相"]]]',
            '[{"content":["' + 'a'.repeat(80) + '"],"type":"structured-content"}]',
            '[{"content":{"content":[{"content":"sense-a","tag":"li"},{"content":{"content":[{"content":"x","href":"?query=foo\\u0026wildcards=off","lang":"ja","tag":"a"}],"tag":"span"},"tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}]',
            '[{"content":{"content":[{"content":"sense-a","tag":"li"},{"content":{"content":[{"content":"x","href":"?query=foo\\\\u0026wildcards=off","lang":"ja","tag":"a"}],"tag":"span"},"tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}]',
            '[{"content":{"content":{"content":{"content":"sense-b","href":"?query=foo\\u0026wildcards=off","tag":"a"},"tag":"li"},"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}]',
            '[{"content":{"content":{"content":{"content":"sense-b","href":"?query=foo\\\\u0026wildcards=off","tag":"a"},"tag":"li"},"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}]',
            '[{"content":{"content":[{"content":"img","tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}]',
        ]) {
            expect(await parse(glossary, true)).toEqual(await parse(glossary, false));
        }
    });

    maybeTest('single-pass fused validate+tokenize rejects malformed structured content and preserves tags, guards, and media hints', async () => {
        const parseSinglePass = async (/** @type {string} */ json) => {
            /** @type {Array<{bytes: Uint8Array, glossaryMayContainMedia: boolean}>} */
            const out = [];
            await parseTermBankWithWasmColumnChunks(
                [textEncoder.encode(json)],
                3,
                ({rowCount, contentMetaList, contentBytesBuffer, contentBytesBaseOffset, mediaRows}) => {
                    if (!(contentMetaList instanceof Uint32Array) || !(contentBytesBuffer instanceof Uint8Array)) {
                        throw new Error('Expected token-binary content metadata');
                    }
                    const mediaIndexes = new Set((mediaRows ?? []).map((entry) => entry.index));
                    for (let i = 0; i < rowCount; ++i) {
                        const offset = (contentBytesBaseOffset ?? 0) + contentMetaList[i * 4];
                        out.push({
                            bytes: Uint8Array.from(contentBytesBuffer.subarray(offset, offset + contentMetaList[i * 4 + 1])),
                            glossaryMayContainMedia: mediaIndexes.has(i),
                        });
                    }
                },
                1024,
                {emitContentSlab: true, emitTokenBinaryContent: true, mediaHintFastScan: true, singleChunk: true},
            );
            return out;
        };

        // 1. Malformed JSON inside both single-pass structured-content prefixes must reject.
        const malformedCases = [
            '[["日本","にほん","n","n",10,[{"type": "structured-content", "content": [{"tag": "div", "content": "unterminated}]}],1,""]]',
            '[["日本","にほん","n","n",10,[{"type": "structured-content", "content": [{"tag": "div", "content": "ok"}]]}],1,""]]',
            '[["日本","にほん","n","n",10,[{"content":{"type":"structured-content","content":[{"tag":"span","content":"ok"}]],1,""]]',
            '[["日本","にほん","n","n",10,[{"content":[{"tag":"ul","content":[{"tag":"li","content":"x",}]}]}],1,""]]',
        ];
        for (const badJson of malformedCases) {
            await expect(parseSinglePass(badJson)).rejects.toThrow();
        }

        // 2. Non-empty termTags (fitting and forcing overlap-safe memmove + buffer growth) with pre-encoded glossaries.
        const shortTagGlossary = '[{"type": "structured-content", "content": [{"tag": "div", "data": {"content": "sense"}, "content": "mean-a"}]}]';
        const longTag = 'uk P spec '.repeat(12000).trim();
        const growthGlossary = `[{"type": "structured-content", "content": [{"tag": "div", "data": {"content": "sense"}, "content": "${'g'.repeat(4000)}"}]}]`;
        const tagRows = [
            `["語1","ご1","n","n",1,${shortTagGlossary},1,"P"]`,
            `["語2","ご2","n","n",1,${growthGlossary},2,${JSON.stringify(longTag)}]`,
            '["語3","ご3","n","n",1,[{"content":[{"tag":"ul","content":[{"tag":"li","content":"circle-item"}]}]}],3,"uk"]',
        ];
        const tagParsed = await parseSinglePass(`[${tagRows.join(',')}]`);
        expect(tagParsed).toHaveLength(3);
        expect(decodeRawTermContentTokenBinary(tagParsed[0].bytes, textDecoder)?.glossaryJson).toBe(shortTagGlossary);
        expect(decodeRawTermContentTokenHeader(tagParsed[0].bytes, textDecoder)?.termTags).toBe('P');
        expect(decodeRawTermContentTokenBinary(tagParsed[1].bytes, textDecoder)?.glossaryJson).toBe(growthGlossary);
        expect(decodeRawTermContentTokenHeader(tagParsed[1].bytes, textDecoder)?.termTags).toBe(longTag);
        expect(decodeRawTermContentTokenBinary(tagParsed[2].bytes, textDecoder)?.glossaryJson)
            .toBe('[{"content":[{"tag":"ul","content":[{"tag":"li","content":"circle-item"}]}]}]');
        expect(decodeRawTermContentTokenHeader(tagParsed[2].bytes, textDecoder)?.termTags).toBe('uk');

        // 3. Embedded bailout markers inside string literals and {"type":"text","text":"..."} normalization.
        const embeddedGuardGlossaries = [
            '[{"type": "structured-content", "content": [{"tag": "div", "content": "literal {\\"tag\\": \\"x\\"} braces"}]}]',
            '[{"content":[{"type":"structured-content","content":[{"tag":"a","href":"?query=foo\\u0026wildcards=off","content":"link"}]}]}]',
            '[{"content":{"type":"structured-content","content":[{"tag":"span","content":"{\\"a\\":1}"}]}}]',
            '[{"type": "structured-content", "content": [{"tag": "div", "content": [{"type": "text", "text": "normalized"}]}]}]',
            '[{"content":[{"type":"text","text":"legacy-text"}]}]',
        ];
        const guardRows = embeddedGuardGlossaries.map((g, i) => `["g${i}","","","",0,${g},${i + 1},""]`);
        const guardParsed = await parseSinglePass(`[${guardRows.join(',')}]`);
        expect(guardParsed).toHaveLength(embeddedGuardGlossaries.length);
        for (let i = 0; i < embeddedGuardGlossaries.length; ++i) {
            expect(decodeRawTermContentTokenBinary(guardParsed[i].bytes, textDecoder)?.glossaryJson)
                .toBe(embeddedGuardGlossaries[i]);
        }

        // 4. Media hints inside single-pass Mode 1 (0x3E img token, 0x1E style/img, plain "image" string).
        const mediaGlossaries = [
            {
                glossary: '[{"type": "structured-content", "content": [{"tag": "img", "path": "assets/pic.webp", "width": 100, "height": 100, "sizeUnits": "px", "collapsible": false, "collapsed": false, "background": false}]}]',
                expectedMedia: true,
            },
            {
                glossary: '[{"type": "structured-content", "content": [{"tag": "span", "style": {"fontSize": "80%"}, "content": {"tag": "img", "path": "a.png"}}]}]',
                expectedMedia: true,
            },
            {
                glossary: '[{"type": "structured-content", "content": [{"tag": "div", "data": {"content": "sense"}, "content": "image"}]}]',
                expectedMedia: true,
            },
            {
                glossary: '[{"type": "structured-content", "content": [{"tag": "div", "data": {"content": "sense"}, "content": "plain definition without media"}]}]',
                expectedMedia: false,
            },
        ];
        const mediaRows = mediaGlossaries.map(({glossary}, i) => `["m${i}","","","",0,${glossary},${i + 1},""]`);
        const mediaParsed = await parseSinglePass(`[${mediaRows.join(',')}]`);
        expect(mediaParsed).toHaveLength(mediaGlossaries.length);
        for (let i = 0; i < mediaGlossaries.length; ++i) {
            expect(decodeRawTermContentTokenBinary(mediaParsed[i].bytes, textDecoder)?.glossaryJson)
                .toBe(mediaGlossaries[i].glossary);
            expect(mediaParsed[i].glossaryMayContainMedia, mediaGlossaries[i].glossary)
                .toBe(mediaGlossaries[i].expectedMedia);
        }
    });
});
