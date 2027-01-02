/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {readFile} from 'node:fs/promises';
import {beforeAll, describe, expect, test} from 'vitest';
import {
    encodePrecompressedPackedRecordFieldsNative,
    pairLargePlainSingleBankGroups,
    parseTermBankWithWasmColumnChunks,
    setTermBankWasmModule,
} from '../ext/js/dictionary/term-bank-wasm-parser.js';
import {encodePrecompressedPackedRecordFields} from '../ext/js/dictionary/term-record-packed-fields.js';
import {createNativePackedLz4RecordFieldsValidator} from '../ext/js/dictionary/term-lookup-native-validation.js';
import {parseChecksummedPersistedTermLookupIndex} from '../ext/js/dictionary/term-lookup-index.js';
import {compressTermContentZstd, initializeTermContentZstd} from '../ext/js/dictionary/zstd-term-content.js';
import {
    compressUsingDict,
    createCCtx,
    createDCtx,
    decompressUsingDict,
    freeCCtx,
    freeDCtx,
    init as initZstd,
} from '../dev/lib/zstd-wasm.js';

const encoder = new TextEncoder();

beforeAll(async () => {
    const parserBytes = await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url));
    const parserModule = await WebAssembly.compile(parserBytes);
    setTermBankWasmModule(parserModule);
    const zstdBytes = await readFile(new URL('../ext/lib/zstd.wasm', import.meta.url));
    const zstdModule = await WebAssembly.compile(zstdBytes);
    const zstdDict = await readFile(new URL('../ext/lib/zstd-dicts/jmdict.zdict', import.meta.url));
    await initializeTermContentZstd({module: zstdModule, dictionary: new Uint8Array(zstdDict)}, {prewarmWorkers: false});
    await initZstd('/lib/zstd.wasm', zstdModule);
});

describe('Wave 15 native MRF7 LZ4 opt-in with Zstd initialized', () => {
    test('preferLz4RecordFields emits MRF7 (format 7) and validates identically to MRF5', async () => {
        const parserBytes = await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url));
        const {instance: parserInstance} = await WebAssembly.instantiate(parserBytes, {});
        const parserWasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (
            /** @type {unknown} */ (parserInstance.exports)
        );
        const validatorBytes = await readFile(new URL('../ext/lib/term-lookup-compact-validator.wasm', import.meta.url));
        const {instance: validatorInstance} = await WebAssembly.instantiate(validatorBytes, {});
        const validateLz4 = createNativePackedLz4RecordFieldsValidator(validatorInstance);
        expect(validateLz4).not.toBeNull();
        if (validateLz4 === null) { return; }

        const uniqueCount = 512;
        const rowCount = 1024;
        const uniqueIndexList = new Uint32Array(rowCount);
        for (let i = 0; i < rowCount; ++i) {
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
        for (let i = 0; i < rowCount; ++i) {
            scoreList[i] = (i & 3) * 10;
        }
        const params = {
            rowCount,
            uniqueIndexList,
            uniqueLengths,
            blockStartIndexes,
            blockUncompressedLengths,
            scoreList,
            preferLz4RecordFields: true,
        };
        const mrf6 = encodePrecompressedPackedRecordFields(params);
        const mrf7 = encodePrecompressedPackedRecordFieldsNative(parserWasm, params);
        expect(mrf6).not.toBeNull();
        expect(mrf7).not.toBeNull();
        if (mrf6 === null || mrf7 === null) { return; }

        expect(mrf6.format).toBe(6);
        expect(mrf7.format).toBe(7);

        const validated = validateLz4(mrf7.bytes, rowCount, mrf7.hash);
        expect(validated).not.toBeNull();
        if (validated === null || 'checksumMismatch' in validated) {
            throw new Error('Expected valid MRF7 LZ4 record fields');
        }
        expect(mrf7.bytes.byteLength).toBeLessThan(validated.mrf5Bytes.byteLength);
        const rawHdr = new Uint32Array(validated.mrf5Bytes.buffer, validated.mrf5Bytes.byteOffset, 7);
        expect(rawHdr[0]).toBe(0x3546524d);
        expect(rawHdr[1]).toBe(rowCount);
    });
});

describe('Wave 15 fast-Huffman negative Zstd sentinels (-102/-104/-108)', () => {
    test('round-trips and beats raw level -3 via RFC 8878 Huffman literal coding', () => {
        // Build a pseudorandom 4-symbol payload (entropy ~2 bits/byte) with no
        // long repeated matches so Huffman literal coding dominates directly.
        const payload = new Uint8Array(65536);
        const alphabet = [0x61, 0x62, 0x63, 0x64];
        let seed = 1234567;
        for (let i = 0; i < payload.byteLength; ++i) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            payload[i] = alphabet[(seed >>> 28) & 3];
        }
        const empty = new Uint8Array(0);
        const cctx = createCCtx();
        const dctx = createDCtx();
        try {
            const rawNeg3 = compressUsingDict(cctx, payload, empty, -3);
            for (const sentinel of [-102, -104, -108]) {
                const compressed = compressUsingDict(cctx, payload, empty, sentinel);
                expect(compressed.byteLength).toBeGreaterThan(0);
                expect(compressed.byteLength).toBeLessThan(rawNeg3.byteLength);
                const restored = decompressUsingDict(dctx, compressed, null, {maxOutputSize: payload.byteLength});
                expect(Buffer.from(restored).equals(payload)).toBe(true);
            }
        } finally {
            freeCCtx(cctx);
            freeDCtx(dctx);
        }
    });
});

describe('Wave 15 fastLookupZstd negative-Huffman Zstd levels and 256 KiB buckets', () => {
    test('non-uniform SORTED_FC uses -104 for compact and -108 for balanced with fastLookupZstd', async () => {
        const rowCount = 2400;
        const rows = Array.from({length: rowCount}, (_, i) => {
            const prefix = `w15-nonuni-${String(Math.floor(i / 24)).padStart(3, '0')}-segment-0123456789abcdef-`;
            return [
                `${prefix}e-${String(i % 24).padStart(2, '0')}`,
                `${prefix}r-${String(i % 24).padStart(2, '0')}`,
                '',
                '',
                i % 7,
                ['gloss'],
                100 + (i % 40),
                '',
            ];
        });
        const payload = encoder.encode(JSON.stringify(rows));
        /** @type {number[]} */
        const compactLevels = [];
        /** @type {Uint8Array|null} */
        let compactBytes = null;
        await parseTermBankWithWasmColumnChunks(
            [payload],
            3,
            (chunk) => {
                if (chunk.preparedLookupIndexes && chunk.preparedLookupIndexes.size > 0) {
                    compactBytes = [...chunk.preparedLookupIndexes.values()][0].bytes;
                }
            },
            rowCount,
            {
                singleChunk: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                prepareLookupIndexes: true,
                compactStorageTarget: true,
                balancedStorageTarget: false,
                fastLookupZstd: true,
                compressLookupKeys: (content, dictName, level) => {
                    compactLevels.push(level ?? 1);
                    return compressTermContentZstd(content, dictName, level);
                },
            },
        );
        expect(compactBytes).not.toBeNull();
        expect(compactLevels.length).toBeGreaterThanOrEqual(2);
        expect(compactLevels.every((level) => level === -104)).toBe(true);
        const resolvedCompact = /** @type {Uint8Array|null} */ (compactBytes);
        if (resolvedCompact !== null) {
            expect(parseChecksummedPersistedTermLookupIndex(resolvedCompact).expressionKeys.length).toBe(rowCount);
        }

        /** @type {number[]} */
        const balancedLevels = [];
        /** @type {Uint8Array|null} */
        let balancedBytes = null;
        await parseTermBankWithWasmColumnChunks(
            [payload],
            3,
            (chunk) => {
                if (chunk.preparedLookupIndexes && chunk.preparedLookupIndexes.size > 0) {
                    balancedBytes = [...chunk.preparedLookupIndexes.values()][0].bytes;
                }
            },
            rowCount,
            {
                singleChunk: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                prepareLookupIndexes: true,
                compactStorageTarget: false,
                balancedStorageTarget: true,
                fastLookupZstd: true,
                compressLookupKeys: (content, dictName, level) => {
                    balancedLevels.push(level ?? 1);
                    return compressTermContentZstd(content, dictName, level);
                },
            },
        );
        expect(balancedBytes).not.toBeNull();
        expect(balancedLevels.length).toBeGreaterThanOrEqual(2);
        expect(balancedLevels.every((level) => level === -108)).toBe(true);
        const resolvedBalanced = /** @type {Uint8Array|null} */ (balancedBytes);
        if (resolvedBalanced !== null) {
            expect(parseChecksummedPersistedTermLookupIndex(resolvedBalanced).expressionKeys.length).toBe(rowCount);
        }
    });

    test('uniform SORTED_FC uses level -102 with fastLookupZstd and level 9 with largePlainBalancedBlocks', async () => {
        const sharedPrefix = 'w15-uniform-shared-prefix-for-sorted-fc-bucket-compression-0123456789abcdef-';
        const rowCount = 2400;
        const rows = Array.from({length: rowCount}, (_, i) => [
            `${sharedPrefix}${String(i).padStart(4, '0')}`,
            `${sharedPrefix}r-${String(i).padStart(4, '0')}`,
            '',
            '',
            i % 10,
            ['gloss'],
            0,
            '',
        ]);
        const payload = encoder.encode(JSON.stringify(rows));

        /** @type {number[]} */
        const fastLevels = [];
        /** @type {Uint8Array|null} */
        let fastBytes = null;
        await parseTermBankWithWasmColumnChunks(
            [payload],
            3,
            (chunk) => {
                if (chunk.preparedLookupIndexes && chunk.preparedLookupIndexes.size > 0) {
                    fastBytes = [...chunk.preparedLookupIndexes.values()][0].bytes;
                }
            },
            rowCount,
            {
                singleChunk: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                prepareLookupIndexes: true,
                fastLookupZstd: true,
                compressLookupKeys: (content, dictName, level) => {
                    fastLevels.push(level ?? 1);
                    return compressTermContentZstd(content, dictName, level);
                },
            },
        );
        expect(fastBytes).not.toBeNull();
        expect(fastLevels.length).toBeGreaterThanOrEqual(2);
        expect(fastLevels.every((level) => level === -102)).toBe(true);
        const resolvedFast = /** @type {Uint8Array|null} */ (fastBytes);
        if (resolvedFast !== null) {
            expect(parseChecksummedPersistedTermLookupIndex(resolvedFast).expressionKeys.length).toBe(rowCount);
        }

        /** @type {number[]} */
        const largeLevels = [];
        /** @type {Uint8Array|null} */
        let largeBytes = null;
        await parseTermBankWithWasmColumnChunks(
            [payload],
            3,
            (chunk) => {
                if (chunk.preparedLookupIndexes && chunk.preparedLookupIndexes.size > 0) {
                    largeBytes = [...chunk.preparedLookupIndexes.values()][0].bytes;
                }
            },
            rowCount,
            {
                singleChunk: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                prepareLookupIndexes: true,
                largePlainBalancedBlocks: true,
                fastLookupZstd: true,
                compressLookupKeys: (content, dictName, level) => {
                    largeLevels.push(level ?? 1);
                    return compressTermContentZstd(content, dictName, level);
                },
            },
        );
        expect(largeBytes).not.toBeNull();
        expect(largeLevels.length).toBeGreaterThanOrEqual(2);
        expect(largeLevels.every((level) => level === 9)).toBe(true);
        const resolvedLarge = /** @type {Uint8Array|null} */ (largeBytes);
        if (resolvedLarge !== null) {
            expect(parseChecksummedPersistedTermLookupIndex(resolvedLarge).expressionKeys.length).toBe(rowCount);
        }
    });
});

describe('Wave 15 pairLargePlainSingleBankGroups 4-bank inflection coalescing', () => {
    test('coalesces up to 4 small <= 4 MiB banks capped at 16 MiB without mixing classes', () => {
        const MiB = 1024 * 1024;
        const groups = [
            [{estimatedBytes: 10 * MiB, id: 'm1'}],
            [{estimatedBytes: 2 * MiB, id: 's1'}],
            [{estimatedBytes: 2 * MiB, id: 's2'}],
            [{estimatedBytes: 2 * MiB, id: 's3'}],
            [{estimatedBytes: 2 * MiB, id: 's4'}],
            [{estimatedBytes: 2 * MiB, id: 's5'}],
            [{estimatedBytes: 2 * MiB, id: 's6'}],
            [{estimatedBytes: 10 * MiB, id: 'm2'}],
            [{estimatedBytes: 4 * MiB, id: 's7'}],
            [{estimatedBytes: 4 * MiB, id: 's8'}],
            [{estimatedBytes: 4 * MiB, id: 's9'}],
            [{estimatedBytes: 4 * MiB, id: 's10'}],
            [{estimatedBytes: 3 * MiB, id: 's11'}],
        ];
        const coalesced = pairLargePlainSingleBankGroups(groups);
        expect(coalesced.map((g) => g.map((x) => x.id))).toEqual([
            ['m1'],
            ['s1', 's2', 's3', 's4'],
            ['s5', 's6'],
            ['m2'],
            ['s7', 's8', 's9', 's10'],
            ['s11'],
        ]);
    });
});
