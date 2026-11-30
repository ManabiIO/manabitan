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
import {createCompactIndexValidator} from '../ext/js/dictionary/term-lookup-native-validation.js';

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
