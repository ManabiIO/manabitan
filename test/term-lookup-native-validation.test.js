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
    encodePersistedTermLookupIndex,
    findExactRows,
    findSequenceRows,
    parseChecksummedPersistedTermLookupIndex,
} from '../ext/js/dictionary/term-lookup-index.js';
import {hashTermKeyBytes} from '../ext/js/dictionary/term-key-hash.js';
import {createCompactIndexValidator, createIndexChecksum} from '../ext/js/dictionary/term-lookup-native-validation.js';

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
