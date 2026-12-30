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

import {readFile} from 'node:fs/promises';
import {expect, test} from 'vitest';
import {
    appendExactRowMatches,
    encodePersistedTermLookupIndex,
    findExactRows,
    findSequenceRows,
    getPersistedTermKeyBytes,
    getPersistedTermSequence,
    parseChecksummedPersistedTermLookupIndex,
    parsePersistedTermLookupIndex,
    registerNativeLookupIndexAccelerators,
} from '../ext/js/dictionary/term-lookup-index.js';
import {hashTermKeyBytes} from '../ext/js/dictionary/term-key-hash.js';
import {
    createCompactIndexValidator,
    createIndexChecksum,
    createNativeBaseColumnsDecoder,
    createNativeBloomAccelerator,
    createNativeDerivedBuilder,
    createNativeExactBaseQuerier,
    createNativeLz4Decompressor,
    createNativePackedLz4RecordFieldsValidator,
    createNativePackedOffsetRecordFieldsEncoder,
    createNativePackedRecordFieldsValidator,
    createNativeSortedFcBucketKeyExtractor,
    createNativeSortedFcColumnsQuerier,
} from '../ext/js/dictionary/term-lookup-native-validation.js';

const encoder = new TextEncoder();
const validatorAsset = new URL('../dev/data/dictionary-wasm/term-lookup-compact-validator.wasm', import.meta.url);
const {instance} = await WebAssembly.instantiate(await readFile(validatorAsset));
const validate = createCompactIndexValidator(instance);
if (validate === null) { throw new Error('Compact index validator exports are unavailable'); }

/**
 * @param {number} [sequence]
 * @returns {Uint8Array}
 */
function encodeIndex(sequence = 54) {
    return encodePersistedTermLookupIndex([
        {expressionBytes: encoder.encode('日本語'), readingBytes: encoder.encode('にほんご'), sequence},
        {expressionBytes: encoder.encode('日本語'), readingBytes: encoder.encode('にっぽんご'), sequence},
        {expressionBytes: encoder.encode('日本'), readingBytes: null, sequence: null},
    ]);
}

test('validates zero-reading posting tables and checks their complete offsets and row keys', () => {
    const rows = [
        {expressionBytes: encoder.encode('日本語'), readingBytes: null, sequence: 54},
        {expressionBytes: encoder.encode('日本語'), readingBytes: null, sequence: 55},
        {expressionBytes: encoder.encode('日本'), readingBytes: null, sequence: null},
        {expressionBytes: encoder.encode('語彙'), readingBytes: null, sequence: 71},
        {expressionBytes: encoder.encode('語'), readingBytes: null, sequence: 72},
        {expressionBytes: encoder.encode('日本語'), readingBytes: null, sequence: null},
        {expressionBytes: encoder.encode('語彙'), readingBytes: null, sequence: 71},
    ];
    const payload = encodePersistedTermLookupIndex(rows);
    const reference = parseChecksummedPersistedTermLookupIndex(payload);
    expect(reference.readingPostingRows).toHaveLength(0);
    expect([...reference.readingPostingOffsets].every((value) => value === 0)).toBe(true);
    expect([...reference.readingKeys].every((value) => value === 0xffff)).toBe(true);
    expect(validate(payload, reference)).toBe(true);

    const parsed = parseChecksummedPersistedTermLookupIndex(payload, validate);
    expect(findExactRows(parsed, encoder.encode('日本語'), 'expression')).toEqual([0, 1, 5]);
    expect(findExactRows(parsed, encoder.encode('にほんご'), 'reading')).toEqual([]);
    expect(findSequenceRows(parsed, 71)).toEqual(findSequenceRows(reference, 71));

    reference.readingKeys[6] = 0;
    expect(validate(payload, reference)).toBe(false);
    reference.readingKeys[6] = 0xffff;
    expect(validate(payload, reference)).toBe(true);

    reference.readingPostingOffsets[reference.readingPostingOffsets.length - 1] = 1;
    expect(validate(payload, reference)).toBe(false);
});

test('validates compact postings in a payload view with a nonzero byte offset', () => {
    const encoded = encodeIndex();
    const prefixed = new Uint8Array(encoded.byteLength + 4);
    prefixed.set(encoded, 4);
    const payload = prefixed.subarray(4);
    const reference = parseChecksummedPersistedTermLookupIndex(payload);
    expect(validate(payload, reference)).toBe(true);
    const index = parseChecksummedPersistedTermLookupIndex(payload, validate);
    expect(findExactRows(index, encoder.encode('日本語'), 'expression')).toEqual([0, 1]);
    expect(findExactRows(index, encoder.encode('にっぽんご'), 'reading')).toEqual([1]);
    expect(findSequenceRows(index, 54)).toEqual(findSequenceRows(reference, 54));
});

test('falls back for wide sequences', () => {
    const payload = encodeIndex(Number.MAX_SAFE_INTEGER);
    const reference = parseChecksummedPersistedTermLookupIndex(payload);
    expect(validate(payload, reference)).toBe(false);
    const index = parseChecksummedPersistedTermLookupIndex(payload, validate);
    expect(findSequenceRows(index, Number.MAX_SAFE_INTEGER)).toEqual(findSequenceRows(reference, Number.MAX_SAFE_INTEGER));
});

test('rejects incomplete and cyclic derived data with the ordinary parser errors', () => {
    const missing = encodeIndex();
    const missingView = parseChecksummedPersistedTermLookupIndex(missing);
    missingView.readingPostingRows[0] = 0xffff;
    expect(validate(missing, missingView)).toBe(false);
    expect(() => parseChecksummedPersistedTermLookupIndex(missing, validate)).toThrow('Invalid persisted term lookup posting row');

    const cyclic = encodeIndex();
    const cyclicView = parseChecksummedPersistedTermLookupIndex(cyclic);
    cyclicView.sequenceNext[0] = 0;
    expect(validate(cyclic, cyclicView)).toBe(false);
    expect(() => parseChecksummedPersistedTermLookupIndex(cyclic, validate)).toThrow('Invalid persisted sequence lookup hash chain');
});

test('validates compact columns without growing WASM memory for long key text', async () => {
    const {instance: freshInstance} = await WebAssembly.instantiate(await readFile(validatorAsset));
    const validateIndex = createCompactIndexValidator(freshInstance);
    const {memory} = freshInstance.exports;
    if (validateIndex === null || !(memory instanceof WebAssembly.Memory)) { throw new Error('Missing compact validator'); }
    const initialBytes = memory.buffer.byteLength;
    const rows = [1, 2, 3].map((sequence) => ({
        expressionBytes: new Uint8Array(60000).fill(sequence),
        readingBytes: null,
        sequence,
    }));
    const encoded = encodePersistedTermLookupIndex(rows);
    const payload = new Uint8Array(encoded.byteLength + 4).subarray(4);
    payload.set(encoded);
    const index = parseChecksummedPersistedTermLookupIndex(payload);
    expect(payload.byteLength).toBeGreaterThan(initialBytes);
    expect((index.expressionKeys.byteOffset - payload.byteOffset) % 4).toBe(2);
    expect(validateIndex(payload, index)).toBe(true);
    expect(memory.buffer.byteLength).toBe(initialBytes);
    expect(findSequenceRows(index, 3)).toEqual([2]);
});

test('matches persisted checksums across stripe boundaries without growing the validator heap', () => {
    const checksum = createIndexChecksum(instance);
    const {memory} = instance.exports;
    if (!(memory instanceof WebAssembly.Memory)) { throw new Error('Missing validator memory'); }
    const initialBytes = memory.buffer.byteLength;
    const data = Uint8Array.from({length: 1024 * 1024 + 48}, (_, i) => (i * 73 + (i >>> 9)) & 255);
    for (const offset of [0, 1, 3, 15]) {
        for (const length of [0, 16383, 16384, 16399, 65535, 65536, 262145, 1024 * 1024, 1024 * 1024 + 15]) {
            const bytes = data.subarray(offset, offset + length);
            expect(checksum(bytes)).toBe(hashTermKeyBytes(bytes));
        }
    }
    expect(memory.buffer.byteLength).toBe(initialBytes);
});

test('refreshes checksum scratch views after wasm memory grows', () => {
    const checksum = createIndexChecksum(instance);
    const {memory} = instance.exports;
    if (!(memory instanceof WebAssembly.Memory)) { throw new Error('Missing validator memory'); }
    const data = Uint8Array.from({length: 32 * 1024 + 7}, (_, i) => (i * 41 + 13) & 255);
    const expected = hashTermKeyBytes(data);
    expect(checksum(data)).toBe(expected);
    memory.grow(2);
    expect(checksum(data)).toBe(expected);
});

test('matches blocked Bloom probe and insert semantics in an isolated validator instance', async () => {
    const {instance: bloomInstance} = await WebAssembly.instantiate(await readFile(validatorAsset));
    const wordCount = 1024;
    const bloom = createNativeBloomAccelerator(bloomInstance, wordCount);
    if (bloom === null) { throw new Error('Missing native Bloom accelerator'); }
    const h1 = new Uint32Array([10, 30, 50, 0xffffffff]);
    const h2 = new Uint32Array([20, 40, 60, 17]);
    const len = new Uint32Array([10000, 100, 500, 1]);
    expect(bloom.probe(h1, h2, len)).toEqual({rawBytes: 10601, possibleDuplicateBytes: 0});
    bloom.insert(h1, h2, len);
    expect(bloom.probe(h1, h2, len)).toEqual({rawBytes: 10601, possibleDuplicateBytes: 10601});
    const probeH1 = new Uint32Array([30, 999999]);
    const probeH2 = new Uint32Array([40, 888888]);
    const probeLen = new Uint32Array([100, 4096]);
    expect(bloom.probe(probeH1, probeH2, probeLen)).toEqual({rawBytes: 4196, possibleDuplicateBytes: 100});
    bloom.release();
});

test('accelerates v9 LZ4 decompression, derived rebuild, and exact base queries identically to JS', () => {
    const decompressLz4 = createNativeLz4Decompressor(instance);
    const buildDerived = createNativeDerivedBuilder(instance);
    const queryBaseExact = createNativeExactBaseQuerier(instance);
    if (decompressLz4 === null || buildDerived === null || queryBaseExact === null) {
        throw new Error('Missing native v9 lookup accelerators');
    }
    const rows = Array.from({length: 600}, (_, row) => ({
        expressionBytes: encoder.encode(`character-entry-namespace-${String(row % 300).padStart(4, '0')}`),
        readingBytes: row % 3 === 0 ? null : encoder.encode(`reading-entry-namespace-${String(row).padStart(4, '0')}`),
        sequence: row % 5 === 0 ? null : 1000 + (row % 200),
    }));
    const encoded = encodePersistedTermLookupIndex(rows);
    const q1 = encoder.encode('character-entry-namespace-0042');
    const q1Hash = hashTermKeyBytes(q1);
    const q2 = encoder.encode('reading-entry-namespace-0041');
    const q2Hash = hashTermKeyBytes(q2);
    const qMiss = encoder.encode('absent-query-value');
    const qMissHash = hashTermKeyBytes(qMiss);

    registerNativeLookupIndexAccelerators(null);
    const jsFull = parsePersistedTermLookupIndex(encoded);
    const jsExact = parseChecksummedPersistedTermLookupIndex(encoded, null, null, [
        {bytes: q1, hash: q1Hash},
        {bytes: q2, hash: q2Hash},
    ]);

    registerNativeLookupIndexAccelerators({decompressLz4, decodeBaseColumns: createNativeBaseColumnsDecoder(instance) ?? void 0, buildDerived, queryBaseExact});
    try {
        const wasmFull = parsePersistedTermLookupIndex(encoded);
        expect(wasmFull.keyBytes).toStrictEqual(jsFull.keyBytes);
        expect(wasmFull.keyOffsets).toStrictEqual(jsFull.keyOffsets);
        expect(wasmFull.keyHeads).toStrictEqual(jsFull.keyHeads);
        expect(wasmFull.keyNext).toStrictEqual(jsFull.keyNext);
        expect(wasmFull.expressionPostingOffsets).toStrictEqual(jsFull.expressionPostingOffsets);
        expect(wasmFull.expressionPostingRows).toStrictEqual(jsFull.expressionPostingRows);
        expect(wasmFull.readingPostingOffsets).toStrictEqual(jsFull.readingPostingOffsets);
        expect(wasmFull.readingPostingRows).toStrictEqual(jsFull.readingPostingRows);
        expect(wasmFull.sequenceHeads).toStrictEqual(jsFull.sequenceHeads);
        expect(wasmFull.sequenceNext).toStrictEqual(jsFull.sequenceNext);
        expect(wasmFull.sequencePostingOffsets).toStrictEqual(jsFull.sequencePostingOffsets);
        expect(wasmFull.sequencePostingRows).toStrictEqual(jsFull.sequencePostingRows);

        // Single-query SIMD128 path
        const wasmExactSingle = parseChecksummedPersistedTermLookupIndex(encoded, null, null, [{bytes: q1, hash: q1Hash}]);
        /** @type {number[]} */
        const exprOut = [];
        /** @type {number[]} */
        const readOut = [];
        appendExactRowMatches(wasmExactSingle, q1, exprOut, readOut, 500, q1Hash);
        expect(exprOut).toEqual([542, 842]);
        expect(readOut).toEqual([]);
        expect(getPersistedTermKeyBytes(wasmExactSingle, 42, 'expression')).toStrictEqual(q1);
        expect(getPersistedTermSequence(wasmExactSingle, 42)).toBe(1042);

        // Multi-query path matches JS
        const wasmExactMulti = parseChecksummedPersistedTermLookupIndex(encoded, null, null, [
            {bytes: q1, hash: q1Hash},
            {bytes: q2, hash: q2Hash},
        ]);
        expect(findExactRows(wasmExactMulti, q1, 'expression', q1Hash)).toEqual(findExactRows(jsExact, q1, 'expression', q1Hash));
        expect(findExactRows(wasmExactMulti, q2, 'reading', q2Hash)).toEqual(findExactRows(jsExact, q2, 'reading', q2Hash));

        // Bucketed multi-query path (query_count > 2, up to 64 queries including misses & duplicate query keys)
        const manyQueries = [
            {bytes: q1, hash: q1Hash},
            {bytes: qMiss, hash: qMissHash},
            {bytes: q2, hash: q2Hash},
            {bytes: q1, hash: q1Hash},
        ];
        for (let i = 0; i < 60; ++i) {
            const qb = encoder.encode(i % 3 === 0 ? `term-${String((i * 7) % 300).padStart(4, '0')}` : `missing-key-${i}`);
            manyQueries.push({bytes: qb, hash: hashTermKeyBytes(qb)});
        }
        const wasmExactMany = parseChecksummedPersistedTermLookupIndex(encoded, null, null, manyQueries);
        expect(findExactRows(wasmExactMany, q1, 'expression', q1Hash)).toEqual(findExactRows(jsExact, q1, 'expression', q1Hash));
        expect(findExactRows(wasmExactMany, q2, 'reading', q2Hash)).toEqual(findExactRows(jsExact, q2, 'reading', q2Hash));
        expect(findExactRows(wasmExactMany, qMiss, 'expression', qMissHash)).toEqual([]);
        const sampleTermBytes = encoder.encode('term-0021');
        const sampleTermHash = hashTermKeyBytes(sampleTermBytes);
        expect(findExactRows(wasmExactMany, sampleTermBytes, 'expression', sampleTermHash)).toEqual(
            findExactRows(jsExact, sampleTermBytes, 'expression', sampleTermHash),
        );

        // Zero-match path leaves keyBytes empty
        const wasmExactMiss = parseChecksummedPersistedTermLookupIndex(encoded, null, null, [{bytes: qMiss, hash: qMissHash}]);
        expect(wasmExactMiss.keyBytes.byteLength).toBe(0);
        expect(findExactRows(wasmExactMiss, qMiss, 'expression', qMissHash)).toEqual([]);

        // Corrupt sequence key is still rejected on the native path
        const corruptSeq = new Uint8Array(encoded);
        new DataView(corruptSeq.buffer).setInt32(corruptSeq.byteLength - 4, -5, true);
        expect(() => parsePersistedTermLookupIndex(corruptSeq)).toThrow();
        expect(() => parseChecksummedPersistedTermLookupIndex(corruptSeq, null, null, [{bytes: q1, hash: q1Hash}])).toThrow();

        // Native LZ4 base columns decoder + queryBaseExact parity with descending reading delta -1
        const descRows = [];
        for (let i = 0; i < 640; ++i) {
            const readIdx = i % 5 === 0 ? -1 : ((319 - (i % 320)) % 320);
            descRows.push({
                expressionBytes: encoder.encode(`desc-expr-${String(i % 320).padStart(4, '0')}`),
                readingBytes: readIdx < 0 ? null : encoder.encode(`desc-read-${String(readIdx).padStart(4, '0')}`),
                sequence: i % 4 === 0 ? null : 200 + (i % 32),
            });
        }
        const descEncoded = encodePersistedTermLookupIndex(descRows);
        const descHeader = new Uint32Array(descEncoded.buffer, descEncoded.byteOffset + 16, 8);
        expect((descHeader[6] & 64) !== 0).toBe(true);
        const descFull = parsePersistedTermLookupIndex(descEncoded);
        const dq = encoder.encode('desc-read-0318');
        const dqHash = hashTermKeyBytes(dq);
        const descExactHit = parseChecksummedPersistedTermLookupIndex(descEncoded, null, null, [{bytes: dq, hash: dqHash}]);
        expect(findExactRows(descExactHit, dq, 'reading', dqHash)).toEqual(findExactRows(descFull, dq, 'reading', dqHash));
        const descExactMiss = parseChecksummedPersistedTermLookupIndex(descEncoded, null, null, [{bytes: qMiss, hash: qMissHash}]);
        expect(descExactMiss.keyBytes.byteLength).toBe(0);
        expect(descExactMiss.expressionKeys.length).toBe(0);
    } finally {
        registerNativeLookupIndexAccelerators(null);
    }
});

test('encodes and validates MRF5 packed offset record fields in WASM across score, run, and error edge cases', () => {
    const encodePacked = createNativePackedOffsetRecordFieldsEncoder(instance);
    const validatePacked = createNativePackedRecordFieldsValidator(instance);
    if (encodePacked === null || validatePacked === null) {
        throw new Error('Missing native MRF5 packed record-field exports');
    }

    const count = 600;
    const refCount = 400;
    const contentOffsetBase = 1024;
    const resolvedOffsets = new Float64Array(refCount);
    const resolvedLengths = new Uint32Array(refCount);
    for (let u = 0; u < refCount; ++u) {
        if (u === 0) {
            resolvedOffsets[u] = -1;
            resolvedLengths[u] = 0;
        } else if (u < 20) {
            // +4 stride run source
            resolvedOffsets[u] = contentOffsetBase + (u - 1) * 4;
            resolvedLengths[u] = 4;
        } else {
            resolvedOffsets[u] = contentOffsetBase + 1000 + u * 128;
            resolvedLengths[u] = 100 + (u % 300);
        }
    }
    const uniqueIndexList = new Uint32Array(count);
    for (let i = 0; i < count; ++i) {
        if (i < 10) {
            uniqueIndexList[i] = 0; // repeat -1
        } else if (i < 25) {
            uniqueIndexList[i] = 1 + (i - 10); // +4 stride run
        } else if (i < 50) {
            uniqueIndexList[i] = 25; // repeat run
        } else {
            uniqueIndexList[i] = 25 + (Math.floor((i - 50) / 3) % (refCount - 25));
        }
    }

    // 1. Uniform score + u16 lengths + borrowed vs owned output
    const encodedUniform = encodePacked({
        uniqueIndexList,
        resolvedOffsets,
        resolvedLengths,
        count,
        contentOffsetBase,
        scoreList: null,
        uniformScore: -42,
        hasUniformScore: true,
        maxPackedCap: 192 * 1024,
    });
    expect(encodedUniform).not.toBeNull();
    const borrowedUniform = encodePacked({
        uniqueIndexList,
        resolvedOffsets,
        resolvedLengths,
        count,
        contentOffsetBase,
        scoreList: null,
        uniformScore: -42,
        hasUniformScore: true,
        maxPackedCap: 192 * 1024,
        borrowOutput: true,
    });
    expect(borrowedUniform).not.toBeNull();
    expect(Uint8Array.from(/** @type {Uint8Array} */ (borrowedUniform))).toStrictEqual(encodedUniform);
    const hdrUniform = new Uint32Array(
        /** @type {Uint8Array} */ (encodedUniform).buffer,
        /** @type {Uint8Array} */ (encodedUniform).byteOffset,
        7,
    );
    expect(hdrUniform[0]).toBe(0x3546524d);
    expect(hdrUniform[1]).toBe(count);
    expect(hdrUniform[2]).toBe(1);
    expect(hdrUniform[3]).toBe(5);
    expect(hdrUniform[4] & 1).toBe(1); // MRF5_FLAG_UNIFORM_SCORE
    expect(hdrUniform[4] & 8).toBe(8); // MRF5_FLAG_OFFSET_RUNS
    const runEndsUniform = validatePacked(/** @type {Uint8Array} */ (encodedUniform), count, hdrUniform[6]);
    expect(runEndsUniform).not.toBeNull();
    expect(/** @type {Uint32Array} */ (runEndsUniform)[hdrUniform[6] - 1]).toBe(count);

    // 2. Multi-score (u8 score keys) + u8 lengths
    const smallLengths = new Uint32Array(refCount).fill(64);
    const scoreList = new Int32Array(count);
    for (let i = 0; i < count; ++i) { scoreList[i] = ((i % 7) - 3) * 10; }
    const encodedMulti = encodePacked({
        uniqueIndexList,
        resolvedOffsets,
        resolvedLengths: smallLengths,
        count,
        contentOffsetBase,
        scoreList,
        uniformScore: 0,
        hasUniformScore: false,
        maxPackedCap: 192 * 1024,
    });
    expect(encodedMulti).not.toBeNull();
    const hdrMulti = new Uint32Array(
        /** @type {Uint8Array} */ (encodedMulti).buffer,
        /** @type {Uint8Array} */ (encodedMulti).byteOffset,
        7,
    );
    expect(hdrMulti[2]).toBe(7);
    expect(hdrMulti[4] & 2).toBe(2); // MRF5_FLAG_U8_SCORE_KEYS
    expect(hdrMulti[4] & 16).toBe(16); // MRF5_FLAG_U8_LENGTHS
    const runEndsMulti = validatePacked(/** @type {Uint8Array} */ (encodedMulti), count, hdrMulti[6]);
    expect(runEndsMulti).not.toBeNull();
    expect(/** @type {Uint32Array} */ (runEndsMulti)[hdrMulti[6] - 1]).toBe(count);

    // 3. Rejects corrupted score key and corrupted magic in native validator
    const badScoreKey = Uint8Array.from(/** @type {Uint8Array} */ (encodedMulti));
    badScoreKey[badScoreKey.byteLength - 4] = 99;
    expect(validatePacked(badScoreKey, count, hdrMulti[6])).toBeNull();
    const badMagic = Uint8Array.from(/** @type {Uint8Array} */ (encodedMulti));
    badMagic[0] = 0;
    expect(validatePacked(badMagic, count, hdrMulti[6])).toBeNull();

    // 4. Throws RangeError on out-of-range uniqueIndexList entry
    const badUnique = Uint32Array.from(uniqueIndexList);
    badUnique[count - 1] = refCount;
    expect(() => encodePacked({
        uniqueIndexList: badUnique,
        resolvedOffsets,
        resolvedLengths,
        count,
        contentOffsetBase,
        scoreList: null,
        uniformScore: 0,
        hasUniformScore: true,
        maxPackedCap: 192 * 1024,
    })).toThrow(RangeError);

    // 5. Falls back to null when distinct scores exceed 2048 hash table budget
    const manyCount = 2100;
    const manyUnique = new Uint32Array(manyCount);
    const manyOffsets = new Float64Array(manyCount);
    const manyLengths = new Uint32Array(manyCount).fill(32);
    const manyScores = new Int32Array(manyCount);
    for (let i = 0; i < manyCount; ++i) {
        manyUnique[i] = i;
        manyOffsets[i] = contentOffsetBase + i * 4;
        manyScores[i] = i;
    }
    expect(encodePacked({
        uniqueIndexList: manyUnique,
        resolvedOffsets: manyOffsets,
        resolvedLengths: manyLengths,
        count: manyCount,
        contentOffsetBase,
        scoreList: manyScores,
        uniformScore: 0,
        hasUniformScore: false,
        maxPackedCap: 192 * 1024,
    })).toBeNull();
});

test('verifies fused base checksum and extracts compact matched rows in native exact lookup', () => {
    const queryBaseExact = createNativeExactBaseQuerier(instance);
    const decodeBaseColumns = createNativeBaseColumnsDecoder(instance);
    const checksum = createIndexChecksum(instance);
    if (queryBaseExact === null || decodeBaseColumns === null || checksum === null) {
        throw new Error('Missing native exact-lookup accelerators');
    }
    registerNativeLookupIndexAccelerators({
        decompressLz4: createNativeLz4Decompressor(instance) ?? void 0,
        buildDerived: createNativeDerivedBuilder(instance) ?? void 0,
        queryBaseExact,
        decodeBaseColumns,
    });
    try {
        const rows = [];
        for (let i = 0; i < 640; ++i) {
            rows.push({
                expressionBytes: encoder.encode(`compact-expr-${String(i % 240).padStart(4, '0')}`),
                readingBytes: i % 3 === 0 ? null : encoder.encode(`compact-read-${String(i % 180).padStart(4, '0')}`),
                sequence: i % 4 === 0 ? null : 500 + (i % 40),
            });
        }
        const encoded = encodePersistedTermLookupIndex(rows);
        const containerHeader = new DataView(encoded.buffer, encoded.byteOffset, 16);
        const baseLength = containerHeader.getUint32(8, true);
        const derivedLength = containerHeader.getUint32(12, true);
        expect(derivedLength).toBe(0);
        const expectedBaseHash = checksum(encoded.subarray(16, 16 + baseLength));
        const full = parsePersistedTermLookupIndex(encoded);

        const qHit = encoder.encode('compact-expr-0042');
        const qHitHash = hashTermKeyBytes(qHit);
        const qRead = encoder.encode('compact-read-0019');
        const qReadHash = hashTermKeyBytes(qRead);
        const compactHit = parseChecksummedPersistedTermLookupIndex(
            encoded,
            null,
            null,
            [
                {bytes: qHit, hash: qHitHash},
                {bytes: qRead, hash: qReadHash},
            ],
            {compactMatchedRowsOnly: true, expectedBaseHash, baseChecksumFn: checksum},
        );
        expect(compactHit.exactMatchedRows).toBeInstanceOf(Map);
        expect(compactHit.keyBytes.byteLength).toBe(0);
        expect(compactHit.expressionKeys.length).toBe(0);

        const hitExprRows = findExactRows(compactHit, qHit, 'expression', qHitHash);
        expect(hitExprRows).toEqual(findExactRows(full, qHit, 'expression', qHitHash));
        expect(hitExprRows.length).toBeGreaterThan(0);
        for (const rowIndex of hitExprRows) {
            expect(getPersistedTermKeyBytes(compactHit, rowIndex, 'expression')).toEqual(getPersistedTermKeyBytes(full, rowIndex, 'expression'));
            expect(getPersistedTermKeyBytes(compactHit, rowIndex, 'reading')).toEqual(getPersistedTermKeyBytes(full, rowIndex, 'reading'));
            expect(getPersistedTermSequence(compactHit, rowIndex)).toBe(getPersistedTermSequence(full, rowIndex));
        }

        const hitReadRows = findExactRows(compactHit, qRead, 'reading', qReadHash);
        expect(hitReadRows).toEqual(findExactRows(full, qRead, 'reading', qReadHash));
        expect(hitReadRows.length).toBeGreaterThan(0);
        for (const rowIndex of hitReadRows) {
            expect(getPersistedTermKeyBytes(compactHit, rowIndex, 'expression')).toEqual(getPersistedTermKeyBytes(full, rowIndex, 'expression'));
            expect(getPersistedTermKeyBytes(compactHit, rowIndex, 'reading')).toEqual(getPersistedTermKeyBytes(full, rowIndex, 'reading'));
            expect(getPersistedTermSequence(compactHit, rowIndex)).toBe(getPersistedTermSequence(full, rowIndex));
        }

        // Mismatched fused base checksum must be rejected before returning matches.
        expect(() => parseChecksummedPersistedTermLookupIndex(
            encoded,
            null,
            null,
            [{bytes: qHit, hash: qHitHash}],
            {compactMatchedRowsOnly: true, expectedBaseHash: (expectedBaseHash ^ 1) >>> 0, baseChecksumFn: checksum},
        )).toThrow(/base checksum failed/i);

        // Single-bit corruption in base section must also be rejected.
        const corrupted = Uint8Array.from(encoded);
        corrupted[16 + Math.floor(baseLength / 2)] ^= 0x01;
        expect(() => parseChecksummedPersistedTermLookupIndex(
            corrupted,
            null,
            null,
            [{bytes: qHit, hash: qHitHash}],
            {compactMatchedRowsOnly: true, expectedBaseHash, baseChecksumFn: checksum},
        )).toThrow(/base checksum failed/i);

        // Two simultaneous queries matching two different keys in the same chunk
        // exercise the 2-query hoisted key scan and 2-key SIMD128 row scan.
        const q2 = encoder.encode('term-25');
        const q2Hash = hashTermKeyBytes(q2);
        const twoQuery = parseChecksummedPersistedTermLookupIndex(
            encoded,
            null,
            null,
            [{bytes: qHit, hash: qHitHash}, {bytes: q2, hash: q2Hash}],
            {compactMatchedRowsOnly: true, expectedBaseHash, baseChecksumFn: checksum},
        );
        expect(findExactRows(twoQuery, qHit, 'expression', qHitHash)).toEqual(findExactRows(full, qHit, 'expression', qHitHash));
        expect(findExactRows(twoQuery, q2, 'expression', q2Hash)).toEqual(findExactRows(full, q2, 'expression', q2Hash));

        // When updateTermKeyHashStripes is absent, createNativeExactBaseQuerier
        // must decline fused base-checksum requests rather than bypassing the checksum.
        const instanceWithoutHash = /** @type {WebAssembly.Instance} */ ({
            exports: {
                memory: instance.exports.memory,
                __heap_base: instance.exports.__heap_base,
                queryBaseExact: instance.exports.queryBaseExact,
                decodeBaseColumns: instance.exports.decodeBaseColumns,
            },
        });
        const noHashQueryBaseExact = createNativeExactBaseQuerier(instanceWithoutHash);
        expect(noHashQueryBaseExact).not.toBeNull();
        registerNativeLookupIndexAccelerators({
            decompressLz4: createNativeLz4Decompressor(instance) ?? void 0,
            buildDerived: createNativeDerivedBuilder(instance) ?? void 0,
            decodeBaseColumns,
            queryBaseExact: noHashQueryBaseExact ?? void 0,
        });
        expect(() => parseChecksummedPersistedTermLookupIndex(
            encoded,
            null,
            null,
            [{bytes: qHit, hash: qHitHash}],
            {compactMatchedRowsOnly: true, expectedBaseHash: (expectedBaseHash ^ 1) >>> 0, baseChecksumFn: checksum},
        )).toThrow(/base checksum failed/i);
    } finally {
        registerNativeLookupIndexAccelerators(null);
    }
});

test('fuses lazy base-column decode and SIMD query pre-check in queryBaseExact without bypassing untrusted validation', () => {
    const queryBaseExact = createNativeExactBaseQuerier(instance);
    if (queryBaseExact === null) {
        throw new Error('Missing queryBaseExact export');
    }

    const encoder = new TextEncoder();
    const rows = [];
    for (let i = 0; i < 640; ++i) {
        rows.push({
            expressionBytes: encoder.encode(`alpha-${String(i % 240).padStart(4, '0')}-omega`),
            readingBytes: i % 3 === 0 ? null : encoder.encode(`beta-${String((i * 5) % 240).padStart(4, '0')}`),
            sequence: i % 4 === 0 ? null : 500 + (i % 40),
        });
    }
    const encoded = encodePersistedTermLookupIndex(rows);
    const dv = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    const baseOff = 16;
    const rowCount = dv.getUint32(baseOff + 0, true);
    const keyCount = dv.getUint32(baseOff + 4, true);
    const keyBytesLength = dv.getUint32(baseOff + 8, true);
    const readingPostingCount = dv.getUint32(baseOff + 12, true);
    const sequenceKeyCount = dv.getUint32(baseOff + 16, true);
    const flags = dv.getUint32(baseOff + 24, true);
    const storedKeyBytesLen = dv.getUint32(baseOff + 28, true);
    const storedKeyBytes = encoded.subarray(baseOff + 32, baseOff + 32 + storedKeyBytesLen);
    const colsOff = baseOff + 32 + ((storedKeyBytesLen + 3) & ~3);
    const compColsLen = dv.getUint32(colsOff, true);
    const compressedBaseColumns = encoded.subarray(colsOff + 4, colsOff + 4 + compColsLen);
    const useLz4Keys = (flags & 8) !== 0;
    const useU8KeyLengths = (flags & 16) !== 0;
    const noReadings = (flags & 4) !== 0;
    const useUniformSequence = (flags & 2) !== 0;
    const keyLengthsBytes = useU8KeyLengths ? ((keyCount + 3) & ~3) : keyCount * 2;
    const colCount = 1 + (noReadings ? 0 : 1) + (useUniformSequence ? 0 : 1);
    const rawBaseColumnsLength = ((keyLengthsBytes + rowCount * 2 * colCount + 3) & ~3) + sequenceKeyCount * 4;

    const makeParams = (
        /** @type {Uint8Array[]} */ queries,
        /** @type {boolean} */ skipRowValidation,
        /** @type {Uint8Array} */ compCols = compressedBaseColumns,
    ) => ({
        storedKeyBytes,
        keyBytesLength,
        useLz4Keys,
        compressedBaseColumns: compCols,
        rawDeltaBaseColumns: false,
        rawBaseColumnsLength,
        keyLengthsBytes,
        keyLengths: new Uint8Array(0),
        useU8KeyLengths,
        keyCount,
        expressionKeys: new Uint16Array(0),
        rowCount,
        readingKeys: new Uint16Array(0),
        readingPostingCount,
        noReadings,
        sequenceKeys: new Int32Array(0),
        sequenceKeyCount,
        sequenceRowKeys: new Uint16Array(0),
        useUniformSequence,
        exactQueryKeys: queries.map((bytes) => ({bytes, hash: hashTermKeyBytes(bytes)})),
        skipRowValidation,
        compactMatchedRowsOnly: true,
    });

    // 1. Trusted SIMD fast-reject on absent 1-byte, 2-byte, and multi-byte queries
    for (const absent of ['Z', 'ZZ', 'nonexistent-term']) {
        const res = queryBaseExact(makeParams([encoder.encode(absent)], true));
        expect(res?.hasMatch).toBe(false);
        expect(res?.exactOnlyMatches).toEqual([]);
    }

    // 2. Trusted substring false-positive (bytes exist inside a key, but not as a whole key)
    // passes SIMD pre-check, scans key_lengths, finds 0 matches, and still returns clean miss.
    const subMiss = queryBaseExact(makeParams([encoder.encode('ha-0010-om')], true));
    expect(subMiss?.hasMatch).toBe(false);
    expect(subMiss?.exactOnlyMatches).toEqual([]);

    // 3. Trusted exact hit lazily decodes base columns and returns exact matched rows
    const hitBytes = encoder.encode('alpha-0015-omega');
    const hitRes = queryBaseExact(makeParams([hitBytes], true));
    expect(hitRes?.hasMatch).toBe(true);
    expect(hitRes?.exactOnlyMatches).toHaveLength(1);
    expect(hitRes?.exactOnlyMatches[0]?.expressionRows.length).toBeGreaterThan(0);
    expect(hitRes?.exactMatchedRows?.size).toBe(hitRes?.exactOnlyMatches[0]?.expressionRows.length);

    // 4. Untrusted query (skipRowValidation=false) MUST still decompress and reject
    // corrupted compressed base columns even when the query string is absent.
    const corruptCols = Uint8Array.from(compressedBaseColumns);
    corruptCols.fill(0xff, 0, Math.min(16, corruptCols.byteLength));
    expect(queryBaseExact(makeParams([encoder.encode('nonexistent-term')], false, corruptCols))).toBeNull();
});

test('packed record-field WASM encoder and validators return null on memory growth failure or trap', () => {
    const oomMemory = new WebAssembly.Memory({initial: 1, maximum: 1});
    const heapBase = new WebAssembly.Global({value: 'i32', mutable: false}, 65500);
    const fakeInstance = /** @type {WebAssembly.Instance} */ (/** @type {unknown} */ ({
        exports: {
            memory: oomMemory,
            __heap_base: heapBase,
            encodePackedOffsetRecordFields: () => 0,
            validatePackedRecordFields: () => { throw new WebAssembly.RuntimeError('trap'); },
            validatePackedLz4RecordFields: () => { throw new WebAssembly.RuntimeError('trap'); },
        },
    }));

    const encodePacked = createNativePackedOffsetRecordFieldsEncoder(fakeInstance);
    const validatePacked = createNativePackedRecordFieldsValidator(fakeInstance);
    const validateLz4 = createNativePackedLz4RecordFieldsValidator(fakeInstance);
    expect(encodePacked).not.toBeNull();
    expect(validatePacked).not.toBeNull();
    expect(validateLz4).not.toBeNull();

    // OOM on memory.grow must return null so callers fall back cleanly to JS.
    expect(encodePacked?.({
        uniqueIndexList: new Uint32Array(512),
        resolvedOffsets: new Float64Array(1),
        resolvedLengths: new Uint32Array([4]),
        count: 512,
        contentOffsetBase: 0,
        scoreList: null,
        uniformScore: 0,
        hasUniformScore: true,
        maxPackedCap: 4096,
    })).toBeNull();
    expect(validatePacked?.(new Uint8Array(64), 16, 4)).toBeNull();

    const mrf7Header = new Uint8Array(64);
    new DataView(mrf7Header.buffer).setUint32(8, 128, true);
    expect(validateLz4?.(mrf7Header, 16, null)).toBeNull();

    // Trap inside WASM validator with ample memory must also return null.
    const trappingInstance = /** @type {WebAssembly.Instance} */ (/** @type {unknown} */ ({
        exports: {
            memory: new WebAssembly.Memory({initial: 4, maximum: 4}),
            __heap_base: new WebAssembly.Global({value: 'i32', mutable: false}, 1024),
            validatePackedRecordFields: () => { throw new WebAssembly.RuntimeError('trap'); },
            validatePackedLz4RecordFields: () => { throw new WebAssembly.RuntimeError('trap'); },
        },
    }));
    expect(createNativePackedRecordFieldsValidator(trappingInstance)?.(new Uint8Array(64), 16, 4)).toBeNull();
    expect(createNativePackedLz4RecordFieldsValidator(trappingInstance)?.(mrf7Header, 16, null)).toBeNull();
});

test('MRF5 stride-+4 encoder does not wrap uint32 near 0xfffffffe boundary', () => {
    const encodePacked = createNativePackedOffsetRecordFieldsEncoder(instance);
    const validatePacked = createNativePackedRecordFieldsValidator(instance);
    if (encodePacked === null || validatePacked === null) {
        throw new Error('Missing native MRF5 packed record-field exports');
    }
    const count = 600;
    const contentOffsetBase = 1024;
    // Reference 0 has delta=0, ref 1 has delta=0xfffffff8, ref 2 has delta=0xfffffffc.
    // A 32-bit `start_delta + 8u` would wrap 0xfffffff8 + 8 -> 0 and falsely merge ref 0
    // into the stride-+4 run, producing an invalid MRF5 run exceeding 0xfffffffe.
    const resolvedOffsets = new Float64Array([
        contentOffsetBase,
        contentOffsetBase + 0xfffffff8,
        contentOffsetBase + 0xfffffffc,
    ]);
    const resolvedLengths = new Uint32Array([4, 4, 4]);
    const uniqueIndexList = new Uint32Array(count);
    uniqueIndexList[0] = 1;
    uniqueIndexList[1] = 2;
    uniqueIndexList[2] = 0;
    for (let i = 3; i < count; ++i) { uniqueIndexList[i] = 0; }

    const encoded = encodePacked({
        uniqueIndexList,
        resolvedOffsets,
        resolvedLengths,
        count,
        contentOffsetBase,
        scoreList: null,
        uniformScore: 0,
        hasUniformScore: true,
        maxPackedCap: 192 * 1024,
    });
    expect(encoded).not.toBeNull();
    const hdr = new Uint32Array(
        /** @type {Uint8Array} */ (encoded).buffer,
        /** @type {Uint8Array} */ (encoded).byteOffset,
        7,
    );
    const runEnds = validatePacked(/** @type {Uint8Array} */ (encoded), count, hdr[6]);
    expect(runEnds).not.toBeNull();
    expect(/** @type {Uint32Array} */ (runEnds)[0]).toBe(2);
    expect(/** @type {Uint32Array} */ (runEnds)[hdr[6] - 1]).toBe(count);
});

test('validatePackedRecordFields rejects uint32 length wraparound, ref-run cursor wraparound, and runCount mismatch', () => {
    const encodePacked = createNativePackedOffsetRecordFieldsEncoder(instance);
    const validatePacked = createNativePackedRecordFieldsValidator(instance);
    if (encodePacked === null || validatePacked === null) {
        throw new Error('Missing native MRF5 packed record-field exports');
    }

    // 1. 32-bit `count * 2u` wraparound: count = 0x80000000 with 40-byte buffer.
    const wrappedLenBuf = new Uint8Array(40);
    const wrappedView = new DataView(wrappedLenBuf.buffer);
    wrappedView.setUint32(0, 0x3546524d, true);
    wrappedView.setUint32(4, 0x80000000, true);
    wrappedView.setUint32(8, 1, true);
    wrappedView.setUint32(12, 5, true);
    wrappedView.setUint32(16, 1 | 8, true); // UNIFORM_SCORE | OFFSET_RUNS (u16 lengths)
    wrappedView.setUint32(20, 0, true);
    wrappedView.setUint32(24, 1, true);
    wrappedView.setInt32(28, 0, true);
    wrappedView.setUint32(32, 0, true);
    wrappedView.setUint32(36, 0x7fffffff, true);
    expect(validatePacked(wrappedLenBuf, 0x80000000, 1)).toBeNull();

    // 2. 32-bit `row_cursor += run_len` wraparound in MRF5_FLAG_REF_RUNS.
    const refRunCount = 262144;
    const refWrapBuf = new Uint8Array(28 + 4 + 4 + 4 + refRunCount * 4);
    const refView = new DataView(refWrapBuf.buffer);
    refView.setUint32(0, 0x3546524d, true);
    refView.setUint32(4, 0xffffffff, true);
    refView.setUint32(8, 1, true);
    refView.setUint32(12, 5, true);
    refView.setUint32(16, 1 | 4, true); // UNIFORM_SCORE | REF_RUNS
    refView.setUint32(20, 1, true);
    refView.setUint32(24, refRunCount, true);
    refView.setInt32(28, 0, true);
    refView.setUint32(32, 0, true);
    refView.setUint16(36, 10, true);
    for (let r = 0; r < refRunCount - 1; ++r) {
        refView.setUint32(40 + r * 4, (32767 << 17) >>> 0, true);
    }
    refView.setUint32(40 + (refRunCount - 1) * 4, (32766 << 17) >>> 0, true);
    expect(validatePacked(refWrapBuf, 0xffffffff, refRunCount)).toBeNull();

    // 3. Mismatched runCount (< header[6]) must return null rather than truncating or writing OOB.
    const count = 600;
    const resolvedOffsets = new Float64Array(count);
    const resolvedLengths = new Uint32Array(count);
    const uniqueIndexList = new Uint32Array(count);
    const scoreList = new Int32Array(count);
    for (let i = 0; i < count; ++i) {
        // 200 stride-+4 runs of length 3, 300 distinct scores, u16 lengths:
        // MRF5 size = 5228, strictly between compact(6 B/row)=4816 and compact(8 B/row)=6016.
        const group = Math.floor(i / 3);
        const within = i % 3;
        resolvedOffsets[i] = group * 100 + within * 4;
        resolvedLengths[i] = 300;
        uniqueIndexList[i] = i;
        scoreList[i] = i % 300;
    }
    const encoded = encodePacked({
        uniqueIndexList,
        resolvedOffsets,
        resolvedLengths,
        count,
        contentOffsetBase: 0,
        scoreList,
        uniformScore: 0,
        hasUniformScore: false,
        maxPackedCap: 192 * 1024,
    });
    expect(encoded).not.toBeNull();
    const encodedHdr = new Uint32Array(
        /** @type {Uint8Array} */ (encoded).buffer,
        /** @type {Uint8Array} */ (encoded).byteOffset,
        7,
    );
    expect(encodedHdr[6]).toBe(200);
    expect(validatePacked(/** @type {Uint8Array} */ (encoded), count, 1)).toBeNull();
    expect(validatePacked(/** @type {Uint8Array} */ (encoded), count, 200)?.[199]).toBe(count);
});

test('validatePackedRecordFields validates MRF5_FLAG_INLINE_BLOCK_RUNS and rejects corrupt inline runs', () => {
    const validatePacked = createNativePackedRecordFieldsValidator(instance);
    if (validatePacked === null) {
        throw new Error('Missing native MRF5 packed record-field validator export');
    }

    /**
     * Builds a minimal MRF5 buffer with uniform score, u16 lengths, and 1 run.
     * @param {number} count
     * @param {number} flags
     * @param {number} startDelta
     * @param {number} mode
     * @param {number} entryLength
     * @returns {Uint8Array}
     */
    const buildInlineMrf5 = (count, flags, startDelta, mode, entryLength) => {
        const lenBytes = Math.ceil((count * 2) / 4) * 4;
        const buf = new Uint8Array(28 + 4 + 8 + lenBytes);
        const dv = new DataView(buf.buffer);
        dv.setUint32(0, 0x3546524d, true);
        dv.setUint32(4, count, true);
        dv.setUint32(8, 1, true);
        dv.setUint32(12, 5, true);
        dv.setUint32(16, flags, true);
        dv.setUint32(20, 0, true);
        dv.setUint32(24, 1, true);
        dv.setInt32(28, 0, true);
        dv.setUint32(32, startDelta >>> 0, true);
        dv.setUint32(36, ((mode << 31) | (count - 1)) >>> 0, true);
        for (let i = 0; i < count; ++i) {
            dv.setUint16(40 + i * 2, entryLength, true);
        }
        return buf;
    };

    // Valid inline block run of 256 entries within block 0 (255 * 1000 = 255,000 <= 0xfffff).
    const valid = buildInlineMrf5(256, 1 | 8 | 32, 0, 1, 1000);
    const validRunEnds = validatePacked(valid, 256, 1);
    expect(validRunEnds).not.toBeNull();
    expect(/** @type {Uint32Array} */ (validRunEnds)[0]).toBe(256);

    // Reject MRF5_FLAG_INLINE_BLOCK_RUNS (32) without MRF5_FLAG_OFFSET_RUNS (8).
    const invalidFlagCombo = buildInlineMrf5(16, 1 | 4 | 32, 0, 0, 10);
    expect(validatePacked(invalidFlagCombo, 16, 1)).toBeNull();

    // Reject mode=1 run exceeding 256 entries.
    const tooLong = buildInlineMrf5(257, 1 | 8 | 32, 0, 1, 10);
    expect(validatePacked(tooLong, 257, 1)).toBeNull();

    // Reject mode=1 run overflowing 20-bit in-block offset (start 0xfffe0 + 3 * 16 = 0x100010 > 0xfffff).
    const blockOverflow = buildInlineMrf5(4, 1 | 8 | 32, (2 << 20) | 0xfffe0, 1, 16);
    expect(validatePacked(blockOverflow, 4, 1)).toBeNull();

    // Reject mode=1 run starting at U32_NULL.
    const nullStart = buildInlineMrf5(4, 1 | 8 | 32, 0xffffffff, 1, 16);
    expect(validatePacked(nullStart, 4, 1)).toBeNull();
});

test('reading deltas wrap at 65535 and preserve missing rows across SIMD lanes and scalar tails', () => {
    const decode = createNativeBaseColumnsDecoder(instance);
    if (decode === null) { throw new Error('Missing native base decoder'); }
    const missing = 0xffff;
    const deltas = [
        [missing, 65533, 2, missing, 65534, 65534, 1, missing],
        [missing, missing, missing, missing, missing, missing, missing, missing],
        [1, 0, missing, 32768, 32768, 65533, missing, 1],
        [65534, 2, missing, 0],
    ].flat();
    for (let n = 1; n <= deltas.length; ++n) {
        const input = new Uint16Array(n * 2);
        input.set(deltas.slice(0, n), n);
        const original = new Uint16Array(input);
        const result = decode(new Uint8Array(input.buffer), input.byteLength, 0, n, false, true, true);
        if (result === null) { throw new Error('Failed to decode reading column'); }
        let previous = 0;
        const expected = deltas.slice(0, n).map((delta) => {
            if (delta === missing) { return missing; }
            previous = (previous + delta) % missing;
            return previous;
        });
        expect([...new Uint16Array(result.buffer, result.byteOffset + n * 2, n)]).toEqual(expected);
        expect(input).toEqual(original);
    }
});

test('queryBaseExact and decodeBaseColumns reject empty compressed columns, short sequence buffers, and unaligned delta tails', () => {
    const queryBaseExact = createNativeExactBaseQuerier(instance);
    const decodeBaseColumns = createNativeBaseColumnsDecoder(instance);
    if (queryBaseExact === null || decodeBaseColumns === null) {
        throw new Error('Missing native lookup validator exports');
    }

    const encoder = new TextEncoder();
    const keyBytes = encoder.encode('alpha');
    const keyHash = hashTermKeyBytes(keyBytes);

    // 1) Empty compressedBaseColumns with rawDeltaBaseColumns=false must return null (never read stale heap).
    expect(queryBaseExact({
        storedKeyBytes: keyBytes,
        keyBytesLength: keyBytes.byteLength,
        useLz4Keys: false,
        compressedBaseColumns: new Uint8Array(0),
        rawDeltaBaseColumns: false,
        rawBaseColumnsLength: 16,
        keyLengthsBytes: 4,
        keyLengths: new Uint8Array(0),
        keyCount: 1,
        useU8KeyLengths: true,
        rowCount: 1,
        expressionKeys: new Uint16Array(0),
        readingKeys: new Uint16Array(0),
        noReadings: true,
        readingPostingCount: 0,
        sequenceKeys: new Int32Array(0),
        sequenceKeyCount: 0,
        sequenceRowKeys: new Uint16Array(0),
        useUniformSequence: true,
        exactQueryKeys: [{bytes: keyBytes, hash: keyHash}],
        skipRowValidation: false,
    })).toBeNull();

    // 2) rawBaseColumnsLength too small for aligned row columns + sequenceKeyCount * 4 must return null.
    expect(queryBaseExact({
        storedKeyBytes: keyBytes,
        keyBytesLength: keyBytes.byteLength,
        useLz4Keys: false,
        compressedBaseColumns: new Uint8Array(8),
        rawDeltaBaseColumns: true,
        rawBaseColumnsLength: 8,
        keyLengthsBytes: 4,
        keyLengths: new Uint8Array(0),
        keyCount: 1,
        useU8KeyLengths: true,
        rowCount: 1,
        expressionKeys: new Uint16Array(0),
        readingKeys: new Uint16Array(0),
        noReadings: true,
        readingPostingCount: 0,
        sequenceKeys: new Int32Array(0),
        sequenceKeyCount: 2,
        sequenceRowKeys: new Uint16Array(0),
        useUniformSequence: false,
        exactQueryKeys: [{bytes: keyBytes, hash: keyHash}],
        skipRowValidation: false,
        compactMatchedRowsOnly: true,
    })).toBeNull();

    // 3) decodeBaseColumns with deltaSequenceKeys=true must reject unaligned sequence tail (10 - 8 = 2 bytes).
    expect(decodeBaseColumns(new Uint8Array(10), 10, 4, 1, true, false, true, true)).toBeNull();
});

test('createNativeBloomAccelerator rejects mismatched hash1s/hash2s column lengths', async () => {
    const {instance: bloomInstance} = await WebAssembly.instantiate(await readFile(validatorAsset));
    const bloom = createNativeBloomAccelerator(bloomInstance, 1024);
    if (bloom === null) { throw new Error('Missing native Bloom accelerator'); }
    try {
        expect(() => bloom.probe(new Uint32Array([1]), new Uint32Array([2, 3]), new Uint32Array([10, 20]))).toThrow(RangeError);
        expect(() => bloom.insert(new Uint32Array([1, 2, 3]), new Uint32Array([2, 3]), new Uint32Array([10, 20]))).toThrow(RangeError);
    } finally {
        bloom.release();
    }
});

test('createNativeSortedFcColumnsQuerier matches 0/1/2/3+ keys across layouts without mutating caller buffers and rejects corrupted inputs', async () => {
    const {instance: qInstance} = await WebAssembly.instantiate(await readFile(validatorAsset));
    const querySortedFcColumns = createNativeSortedFcColumnsQuerier(qInstance);
    if (querySortedFcColumns === null) { throw new Error('Missing querySortedFcColumns export'); }

    /**
     * @param {{expr: number[], read: number[]|null, seqRow: number[]|null, seqKeys: number[], deltaSeqKeys: boolean}} spec
     * @returns {Uint8Array}
     */
    const encodeDeltaCols = ({expr, read, seqRow, seqKeys, deltaSeqKeys}) => {
        const rowCount = expr.length;
        const colCount = 1 + (read !== null ? 1 : 0) + (seqRow !== null ? 1 : 0);
        const u16Bytes = (rowCount * colCount * 2 + 3) & ~3;
        const out = new Uint8Array(u16Bytes + seqKeys.length * 4);
        const dv = new DataView(out.buffer);
        let prevE = 0;
        for (let r = 0; r < rowCount; ++r) {
            dv.setUint16(r * 2, (expr[r] - prevE) & 0xffff, true);
            prevE = expr[r];
        }
        let colOff = rowCount * 2;
        if (read !== null) {
            let prevR = 0;
            for (let r = 0; r < rowCount; ++r) {
                if (read[r] === 0xffff) {
                    dv.setUint16(colOff + r * 2, 0xffff, true);
                } else {
                    const cur = read[r];
                    const d = cur >= prevR ? (cur - prevR) : (65535 + cur - prevR);
                    dv.setUint16(colOff + r * 2, d, true);
                    prevR = cur;
                }
            }
            colOff += rowCount * 2;
        }
        if (seqRow !== null) {
            let prevS = 0;
            for (let r = 0; r < rowCount; ++r) {
                dv.setUint16(colOff + r * 2, (seqRow[r] - prevS) & 0xffff, true);
                prevS = seqRow[r];
            }
        }
        for (let k = 0; k < seqKeys.length; ++k) {
            const val = (deltaSeqKeys && k > 0) ? (seqKeys[k] - seqKeys[k - 1]) | 0 : seqKeys[k] | 0;
            dv.setInt32(u16Bytes + k * 4, val, true);
        }
        return out;
    };

    const rowCount = 18;
    const expr = Array.from({length: rowCount}, (_, i) => i % 6);
    const read = Array.from({length: rowCount}, (_, i) => (i % 3 === 0 ? 0xffff : ((i + 2) % 6)));
    const seqRow = Array.from({length: rowCount}, (_, i) => (i < 16 ? i % 3 : 0xffff));
    const seqKeys = [100, 200, 350];
    const readingPostingCount = read.filter((r) => r !== 0xffff).length;

    for (const noReadings of [false, true]) {
        for (const useUniformSequence of [false, true]) {
            for (const deltaSequenceKeys of (useUniformSequence ? [false] : [false, true])) {
                const rawDelta = encodeDeltaCols({
                    expr,
                    read: noReadings ? null : read,
                    seqRow: useUniformSequence ? null : seqRow,
                    seqKeys: useUniformSequence ? [777] : seqKeys,
                    deltaSeqKeys: deltaSequenceKeys,
                });
                const snapshot = new Uint8Array(rawDelta);
                for (const matchedKeys of [
                    [],
                    [{keyId: 2, queryIndex: 0}],
                    [{keyId: 1, queryIndex: 0}, {keyId: 4, queryIndex: 1}],
                    [{keyId: 0, queryIndex: 0}, {keyId: 2, queryIndex: 1}, {keyId: 5, queryIndex: 2}],
                ]) {
                    for (const compactMatchedRowsOnly of [true, false]) {
                        for (const skipRowValidation of [true, false]) {
                            const res = querySortedFcColumns({
                                rawDeltaBaseColumns: rawDelta,
                                rowCount,
                                keyCount: 6,
                                readingPostingCount: noReadings ? 0 : readingPostingCount,
                                noReadings,
                                sequenceKeyCount: useUniformSequence ? 1 : seqKeys.length,
                                useUniformSequence,
                                deltaSequenceKeys,
                                matchedKeys,
                                skipRowValidation,
                                compactMatchedRowsOnly,
                            });
                            expect(rawDelta).toEqual(snapshot);
                            expect(res).not.toBeNull();
                            if (res === null) { continue; }
                            for (const {keyId, queryIndex} of matchedKeys) {
                                const expExpr = expr.flatMap((k, r) => (k === keyId ? [r] : []));
                                const expRead = noReadings ? [] : read.flatMap((k, r) => (k === keyId ? [r] : []));
                                expect(res.exprRows[queryIndex]).toEqual(expExpr);
                                expect(res.readRows[queryIndex]).toEqual(expRead);
                                if (compactMatchedRowsOnly) {
                                    for (const r of [...expExpr, ...expRead]) {
                                        const meta = res.matchedRowMeta?.get(r);
                                        expect(meta).toEqual({
                                            expressionKey: expr[r],
                                            readingKey: noReadings ? 0xffff : read[r],
                                            sequence: useUniformSequence ? 777 : (seqRow[r] === 0xffff ? null : seqKeys[seqRow[r]]),
                                        });
                                    }
                                }
                            }
                            if (!compactMatchedRowsOnly && matchedKeys.length > 0) {
                                expect(res.decodedBaseColumns).not.toBeNull();
                                expect(res.decodedBaseColumns?.byteLength).toBe(rawDelta.byteLength);
                            } else {
                                expect(res.decodedBaseColumns).toBeNull();
                            }
                        }
                    }
                }
            }
        }
    }

    // Negative validation cases when skipRowValidation=false.
    const validFull = encodeDeltaCols({expr, read, seqRow, seqKeys, deltaSeqKeys: true});
    const baseOpts = {
        rawDeltaBaseColumns: validFull,
        rowCount,
        keyCount: 6,
        readingPostingCount,
        noReadings: false,
        sequenceKeyCount: seqKeys.length,
        useUniformSequence: false,
        deltaSequenceKeys: true,
        matchedKeys: [{keyId: 1, queryIndex: 0}],
        skipRowValidation: false,
        compactMatchedRowsOnly: true,
    };
    expect(querySortedFcColumns({...baseOpts, keyCount: 4})).toBeNull();
    expect(querySortedFcColumns({...baseOpts, readingPostingCount: readingPostingCount + 1})).toBeNull();
    expect(querySortedFcColumns({...baseOpts, rawDeltaBaseColumns: validFull.subarray(0, validFull.byteLength - 2)})).toBeNull();
    expect(querySortedFcColumns({...baseOpts, rawDeltaBaseColumns: encodeDeltaCols({expr, read, seqRow, seqKeys: [100, 100, 350], deltaSeqKeys: false}), deltaSequenceKeys: false})).toBeNull();
    expect(querySortedFcColumns({...baseOpts, rawDeltaBaseColumns: encodeDeltaCols({expr, read, seqRow: new Array(rowCount).fill(0), seqKeys: [100, 200], deltaSeqKeys: false}), sequenceKeyCount: 2, deltaSequenceKeys: false})).toBeNull();
    expect(querySortedFcColumns({...baseOpts, rawDeltaBaseColumns: encodeDeltaCols({expr, read, seqRow: new Array(rowCount).fill(0), seqKeys: [], deltaSeqKeys: false}), sequenceKeyCount: 0, deltaSequenceKeys: false})).toBeNull();
    expect(querySortedFcColumns({...baseOpts, rawDeltaBaseColumns: encodeDeltaCols({expr, read, seqRow: new Array(rowCount).fill(0xffff), seqKeys: [100], deltaSeqKeys: false}), sequenceKeyCount: 1, deltaSequenceKeys: false})).toBeNull();
    expect(querySortedFcColumns({...baseOpts, rawDeltaBaseColumns: encodeDeltaCols({expr, read, seqRow: null, seqKeys: [-1], deltaSeqKeys: false}), useUniformSequence: true, sequenceKeyCount: 1, deltaSequenceKeys: false})).toBeNull();
});

test('extracts expanded keys when repeated prefixes outgrow the front-coded source', () => {
    const extract = createNativeSortedFcBucketKeyExtractor(instance);
    const prefix = encoder.encode('あ'.repeat(70));
    const keys = [97, 98, 99].map((last) => Uint8Array.of(...prefix, last));
    const length = keys[0].length;
    const fc = Uint8Array.of(0, (length & 127) | 128, length >>> 7, ...keys[0], prefix.length, 1, 98, prefix.length, 1, 99);
    for (const skipValidation of [false, true]) {
        const params = {fc, bucketKeyCount: 3, maxKeyLen: 255, expectedFirstKey: keys[0], nextFirstKey: null, sortedLocalIds: [1, 2], skipValidation};
        const result = extract?.(params);
        expect(result?.keyBytes).toStrictEqual(Uint8Array.of(...keys[1], ...keys[2]));
        expect(result?.offsets).toStrictEqual(Uint32Array.of(0, length, length * 2));
        expect(extract?.({...params, fc: fc.subarray(0, -1)})).toBeNull();
    }
});
