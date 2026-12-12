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
