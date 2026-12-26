/*
 * Copyright (C) 2026  Manabitan authors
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

import {hashTermKeyByteRange} from './term-key-hash.js';
import {decodeCompressedLookupKeys, V9_FLAG_COMPACT_KANA_KEYS, V9_FLAG_SORTED_FC_KEYS, V9_FLAG_ZSTD_BASE_COLUMNS, V9_FLAG_ZSTD_KEYS} from './term-lookup-index.js';

export const MIN_EXACT_LOOKUP_SOURCE_BYTES = 128 * 1024 * 1024;

export const MIN_RETAINED_EXACT_LOOKUP_SOURCE_BYTES = 32 * 1024 * 1024;

const BITS_PER_KEY = 20;
const HASH_BUCKET_COUNT = 2 ** 20;
const BASE_HEADER_BYTES = 32;
const COMPACT_V9_INDEX_FORMAT_VERSION = 9;
const V9_FLAG_UNIFORM_SEQUENCE = 2;
const V9_FLAG_NO_READINGS = 4;
const V9_FLAG_U8_KEY_LENGTHS = 8;
const V9_FLAG_LZ4_KEYS = 16;
const V9_FLAG_LZ4_BASE_COLUMNS = 64;

/** @type {Uint32Array|null} */
let masks = null;

/**
 * Choose one bit from each octet using the upper twelve hash bits. The
 * remaining twenty bits select a word with no overlap between the choices.
 * @param {number} index
 * @returns {number}
 */
function hashMask(index) {
    return (1 << (index & 7)) |
    (1 << (8 + ((index >>> 3) & 7))) |
    (1 << (16 + ((index >>> 6) & 7))) |
    (1 << (24 + (index >>> 9)));
}

/**
 * @param {number} keyCount
 * @returns {number}
 */
function filterWordCount(keyCount) {
    return Math.ceil(keyCount * BITS_PER_KEY / 32);
}

/**
 * @param {Uint32Array|undefined} hashes
 * @returns {Uint32Array|null}
 */
export function buildTermLookupFilter(hashes) {
    if (!(hashes instanceof Uint32Array) || hashes.length === 0 || hashes.length >= 0xffff) { return null; }
    const wordCount = filterWordCount(hashes.length);
    const words = new Uint32Array(1 + wordCount);
    // Bind a transferred filter to its exact key count even when adjacent
    // counts round up to the same number of words.
    words[0] = hashes.length;
    const factor = wordCount / HASH_BUCKET_COUNT;
    const maskTable = masks ??= Uint32Array.from({length: 4096}, (_, index) => hashMask(index));
    for (let i = 0; i < hashes.length; ++i) {
        const hash = hashes[i];
        const word = ((hash & (HASH_BUCKET_COUNT - 1)) * factor) >>> 0;
        words[1 + word] |= maskTable[hash >>> 20];
        const h2 = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b) >>> 0;
        const word2 = ((h2 & (HASH_BUCKET_COUNT - 1)) * factor) >>> 0;
        words[1 + word2] |= (1 << ((h2 >>> 20) & 15)) | (1 << (16 + ((h2 >>> 24) & 7))) | (1 << (24 + ((h2 >>> 27) & 7)));
        const h3 = Math.imul(h2 ^ (h2 >>> 13), 0xc2b2ae35) >>> 0;
        const word3 = ((h3 & (HASH_BUCKET_COUNT - 1)) * factor) >>> 0;
        words[1 + word3] |= (1 << ((h3 >>> 20) & 15)) | (1 << (16 + ((h3 >>> 24) & 7))) | (1 << (24 + ((h3 >>> 27) & 7)));
        const h4 = Math.imul(h3 ^ (h3 >>> 16), 0x27d4eb2d) >>> 0;
        const word4 = ((h4 & (HASH_BUCKET_COUNT - 1)) * factor) >>> 0;
        words[1 + word4] |= (1 << ((h4 >>> 20) & 31)) | (1 << ((h4 >>> 25) & 31));
    }
    return words;
}

/**
 * Builds a 32-byte (256-bit) first-UTF8-byte presence mask over the unencoded
 * lookup keys of a chunk so multi-script query sets (e.g. ja-mode fullwidth and
 * kana variants on an English dictionary) skip irrelevant Bloom probes and
 * SORTED_FC buckets entirely.
 * @param {Uint8Array|undefined} stringsBuffer
 * @param {Uint32Array|undefined} stringOffsets
 * @param {Uint16Array|Uint32Array|undefined} stringLengths
 * @returns {Uint32Array|null}
 */
export function buildTermLookupLeadByteMask(stringsBuffer, stringOffsets, stringLengths) {
    if (
        !(stringsBuffer instanceof Uint8Array) ||
        !(stringOffsets instanceof Uint32Array) ||
        (!(stringLengths instanceof Uint16Array) && !(stringLengths instanceof Uint32Array)) ||
        stringLengths.length === 0 ||
        stringOffsets.length < stringLengths.length
    ) {
        return null;
    }
    const mask = new Uint32Array(8);
    const totalLen = stringsBuffer.byteLength;
    let hasAny = false;
    for (let i = 0; i < stringLengths.length; ++i) {
        const len = stringLengths[i];
        if (len === 0) { continue; }
        const off = stringOffsets[i];
        if (off >= totalLen) { return null; }
        const b = stringsBuffer[off];
        mask[b >>> 5] |= 1 << (b & 31);
        hasAny = true;
    }
    return hasAny ? mask : null;
}

/**
 * @param {Uint32Array} mask
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function termLookupLeadByteMaskMayContain(mask, bytes) {
    if (bytes.byteLength === 0) { return false; }
    const b = bytes[0];
    return (mask[b >>> 5] & (1 << (b & 31))) !== 0;
}

/**
 * Uses interned key bytes for the chunks whose writer has no parser hashes.
 * Runs on the base section of the just-encoded, owned lookup index.
 * @param {Uint8Array} base
 * @param {Uint32Array|null} [prepared=null]
 * @returns {Uint32Array|null}
 */
export function buildTermLookupFilterFromBase(base, prepared = null) {
    if (base.byteLength < BASE_HEADER_BYTES || (base.byteOffset & 3) !== 0) { return null; }
    const header = new DataView(base.buffer, base.byteOffset, BASE_HEADER_BYTES);
    const rowCount = header.getUint32(0, true);
    const keyCount = header.getUint32(4, true);
    const byteLength = header.getUint32(8, true);
    const formatVersion = header.getUint32(12, true);
    const sequenceKeyCount = header.getUint32(16, true);
    const v9Flags = formatVersion === COMPACT_V9_INDEX_FORMAT_VERSION ? header.getUint32(24, true) : 0;
    const useUniformSequence = (v9Flags & V9_FLAG_UNIFORM_SEQUENCE) !== 0;
    const noReadings = (v9Flags & V9_FLAG_NO_READINGS) !== 0;
    const useU8KeyLengths = (v9Flags & V9_FLAG_U8_KEY_LENGTHS) !== 0;
    const useLz4Keys = (v9Flags & V9_FLAG_LZ4_KEYS) !== 0;
    const useZstdKeys = (v9Flags & V9_FLAG_ZSTD_KEYS) !== 0;
    const useCompactKanaKeys = (v9Flags & V9_FLAG_COMPACT_KANA_KEYS) !== 0;
    const useCompressedKeys = useLz4Keys || useZstdKeys;
    const useLz4BaseColumns = (v9Flags & V9_FLAG_LZ4_BASE_COLUMNS) !== 0;
    const useZstdBaseColumns = (v9Flags & V9_FLAG_ZSTD_BASE_COLUMNS) !== 0;
    const useCompressedBaseColumns = useLz4BaseColumns || useZstdBaseColumns;
    const storedByteLength = useCompressedKeys ? header.getUint32(28, true) : byteLength;
    const lengthStart = BASE_HEADER_BYTES + (Math.ceil(storedByteLength / 4) * 4);
    const lengthsByteLength = useU8KeyLengths ? (Math.ceil(keyCount / 4) * 4) : (keyCount * 2);
    if (
        keyCount === 0 || keyCount >= 0xffff ||
        (useLz4Keys && useZstdKeys) ||
        (useCompactKanaKeys && !useZstdKeys) ||
        (useLz4BaseColumns && useZstdBaseColumns) ||
        (useCompressedKeys && (storedByteLength === 0 || storedByteLength >= byteLength)) ||
        (!useCompressedBaseColumns && lengthStart + lengthsByteLength > base.byteLength) ||
        (useCompressedBaseColumns && lengthStart + 4 > base.byteLength)
    ) { return null; }
    if (prepared instanceof Uint32Array && prepared[0] === keyCount && prepared.length === 1 + filterWordCount(keyCount)) { return prepared; }
    if ((v9Flags & V9_FLAG_SORTED_FC_KEYS) !== 0) { return null; }

    let keyBytes;
    if (useCompressedKeys) {
        try {
            keyBytes = decodeCompressedLookupKeys(base.subarray(BASE_HEADER_BYTES, BASE_HEADER_BYTES + storedByteLength), byteLength, useZstdKeys, useCompactKanaKeys);
        } catch (_) {
            return null;
        }
    } else {
        keyBytes = base.subarray(BASE_HEADER_BYTES, BASE_HEADER_BYTES + byteLength);
    }
    let lengths;
    if (useCompressedBaseColumns) {
        const compLen = new DataView(base.buffer, base.byteOffset + lengthStart, 4).getUint32(0, true);
        if (compLen === 0 || lengthStart + 4 + compLen > base.byteLength) { return null; }
        const baseRowColumns = 1 + (noReadings ? 0 : 1) + (useUniformSequence ? 0 : 1);
        const rawColsLen = (Math.ceil((lengthsByteLength + rowCount * baseRowColumns * 2) / 4) * 4) + (sequenceKeyCount * 4);
        let decodedCols;
        try {
            decodedCols = decodeCompressedLookupKeys(base.subarray(lengthStart + 4, lengthStart + 4 + compLen), rawColsLen, useZstdBaseColumns);
        } catch (_) {
            return null;
        }
        lengths = useU8KeyLengths ?
            new Uint8Array(decodedCols.buffer, decodedCols.byteOffset, keyCount) :
            new Uint16Array(decodedCols.buffer, decodedCols.byteOffset, keyCount);
    } else {
        lengths = useU8KeyLengths ?
            new Uint8Array(base.buffer, base.byteOffset + lengthStart, keyCount) :
            new Uint16Array(base.buffer, base.byteOffset + lengthStart, keyCount);
    }
    const hashes = new Uint32Array(keyCount);
    let start = 0;
    for (let i = 0; i < keyCount; ++i) {
        const end = start + lengths[i];
        if (start === end || end > keyBytes.length) { return null; }
        hashes[i] = hashTermKeyByteRange(keyBytes, start, end);
        start = end;
    }
    return start === keyBytes.length ? buildTermLookupFilter(hashes) : null;
}

/**
 * @param {Uint32Array} words
 * @param {number} hash
 * @returns {boolean}
 */
export function termLookupFilterMayContain(words, hash) {
    const factor = (words.length - 1) / HASH_BUCKET_COUNT;
    const word = ((hash & (HASH_BUCKET_COUNT - 1)) * factor) >>> 0;
    const mask = hashMask(hash >>> 20);
    if ((words[1 + word] & mask) !== mask) { return false; }
    const h2 = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b) >>> 0;
    const word2 = ((h2 & (HASH_BUCKET_COUNT - 1)) * factor) >>> 0;
    const mask2 = (1 << ((h2 >>> 20) & 15)) | (1 << (16 + ((h2 >>> 24) & 7))) | (1 << (24 + ((h2 >>> 27) & 7)));
    if ((words[1 + word2] & mask2) !== mask2) { return false; }
    const h3 = Math.imul(h2 ^ (h2 >>> 13), 0xc2b2ae35) >>> 0;
    const word3 = ((h3 & (HASH_BUCKET_COUNT - 1)) * factor) >>> 0;
    const mask3 = (1 << ((h3 >>> 20) & 15)) | (1 << (16 + ((h3 >>> 24) & 7))) | (1 << (24 + ((h3 >>> 27) & 7)));
    if ((words[1 + word3] & mask3) !== mask3) { return false; }
    const h4 = Math.imul(h3 ^ (h3 >>> 16), 0x27d4eb2d) >>> 0;
    const word4 = ((h4 & (HASH_BUCKET_COUNT - 1)) * factor) >>> 0;
    const mask4 = (1 << ((h4 >>> 20) & 31)) | (1 << ((h4 >>> 25) & 31));
    return (words[1 + word4] & mask4) === mask4;
}
