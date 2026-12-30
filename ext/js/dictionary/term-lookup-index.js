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
//# allFunctionsCalledOnLoad

import {hashTermKeyByteRange, hashTermKeyBytes} from './term-key-hash.js';
import {getValidatedStringOffsets} from './term-record-preinterned-plan.js';
import {decompressTermContentZstd} from './zstd-term-content.js';

const CONTAINER_HEADER_U32_COUNT = 4;
const CONTAINER_HEADER_BYTES = CONTAINER_HEADER_U32_COUNT * 4;
const BASE_HEADER_U32_COUNT = 8;
const BASE_HEADER_BYTES = BASE_HEADER_U32_COUNT * 4;
const DERIVED_HEADER_U32_COUNT = 8;
const DERIVED_HEADER_BYTES = DERIVED_HEADER_U32_COUNT * 4;
const CONTAINER_MAGIC = 0x37494c4d;
const RADIX_SIZE = 257;
const U16_NULL = 0xffff;
const READING_EQUALS_EXPRESSION_U32 = 0xffffffff;
const COMPACT_INDEX_FORMAT_VERSION = 7;
const WIDE_SEQUENCE_INDEX_FORMAT_VERSION = 8;
const COMPACT_V9_INDEX_FORMAT_VERSION = 9;
const V9_FLAG_UNIFORM_SEQUENCE = 2;
const V9_FLAG_NO_READINGS = 4;
const V9_FLAG_U8_KEY_LENGTHS = 8;

export const V9_FLAG_LZ4_KEYS = 16;

export const V9_FLAG_OMIT_DERIVED = 32;

export const V9_FLAG_LZ4_BASE_COLUMNS = 64;

export const V9_FLAG_ZSTD_KEYS = 128;

export const V9_FLAG_ZSTD_BASE_COLUMNS = 256;

export const V9_FLAG_SORTED_FC_KEYS = 512;

export const V9_FLAG_DELTA_SEQUENCE_KEYS = 1024;

export const V9_FLAG_COMPACT_KANA_KEYS = 2048;

export const V9_FLAG_DELTA_PLANES = 4096;

const V9_VALID_FLAGS_MASK = V9_FLAG_UNIFORM_SEQUENCE | V9_FLAG_NO_READINGS | V9_FLAG_U8_KEY_LENGTHS | V9_FLAG_LZ4_KEYS | V9_FLAG_OMIT_DERIVED | V9_FLAG_LZ4_BASE_COLUMNS | V9_FLAG_ZSTD_KEYS | V9_FLAG_ZSTD_BASE_COLUMNS | V9_FLAG_SORTED_FC_KEYS | V9_FLAG_DELTA_SEQUENCE_KEYS | V9_FLAG_COMPACT_KANA_KEYS | V9_FLAG_DELTA_PLANES;
const MAX_SORTED_FC_KEY_BUCKETS = 4096;
const MAX_SORTED_FC_BUCKET_RAW_BYTES = 524288;
const MIN_V9_COMPACT_ROWS = 64;
const MIN_V9_OMIT_DERIVED_ROWS = 512;
const MIN_V9_LZ4_KEY_BYTES = 4096;
const MIN_V9_LZ4_COLUMNS_BYTES = 4096;
const EMPTY_U16 = new Uint16Array(0);
const EMPTY_U32 = new Uint32Array(0);
const EMPTY_U8 = new Uint8Array(0);
const HASH_SLOT_TARGET_LOAD = 4;

/**
 * @typedef {{
 *   decompressLz4?: (src: Uint8Array, uncompressedLength: number) => Uint8Array|null,
 *   decodeBaseColumns?: (
 *     src: Uint8Array,
 *     uncompressedLength: number,
 *     keyLengthsBytes: number,
 *     rowCount: number,
 *     noReadings: boolean,
 *     useUniformSequence: boolean,
 *     rawDelta?: boolean,
 *     deltaSequenceKeys?: boolean,
 *     deltaPlanes?: boolean,
 *   ) => Uint8Array|null,
 *   buildDerived?: (params: {
 *     keyBytes: Uint8Array,
 *     keyLengths: Uint8Array|Uint16Array,
 *     useU8KeyLengths: boolean,
 *     keyCount: number,
 *     expressionKeys: Uint16Array,
 *     rowCount: number,
 *     readingKeys: Uint16Array,
 *     readingPostingCount: number,
 *     noReadings: boolean,
 *     sequenceKeys: Int32Array,
 *     sequenceKeyCount: number,
 *     sequenceRowKeys: Uint16Array,
 *     useUniformSequence: boolean,
 *     keySlotCount: number,
 *     sequenceSlotCount: number,
 *   }) => {
 *     keyOffsets: Uint32Array,
 *     keyHeads: Uint16Array,
 *     keyNext: Uint16Array,
 *     expressionPostingOffsets: Uint16Array,
 *     expressionPostingRows: Uint16Array,
 *     readingPostingOffsets: Uint16Array,
 *     readingPostingRows: Uint16Array,
 *     sequenceHeads: Uint16Array,
 *     sequenceNext: Uint16Array,
 *     sequencePostingOffsets: Uint16Array,
 *     sequencePostingRows: Uint16Array,
 *   }|null,
 *   queryBaseExact?: (params: {
 *     storedKeyBytes: Uint8Array,
 *     keyBytesLength: number,
 *     useLz4Keys: boolean,
 *     useCompactKanaKeys?: boolean,
 *     compressedBaseColumns?: Uint8Array|null,
 *     rawDeltaBaseColumns?: boolean,
 *     deltaPlanes?: boolean,
 *     rawBaseColumnsLength?: number,
 *     keyLengthsBytes?: number,
 *     keyLengths: Uint8Array|Uint16Array,
 *     useU8KeyLengths: boolean,
 *     keyCount: number,
 *     expressionKeys: Uint16Array,
 *     rowCount: number,
 *     readingKeys: Uint16Array,
 *     readingPostingCount: number,
 *     noReadings: boolean,
 *     sequenceKeys: Int32Array,
 *     sequenceKeyCount: number,
 *     sequenceRowKeys: Uint16Array,
 *     useUniformSequence: boolean,
 *     deltaSequenceKeys?: boolean,
 *     exactQueryKeys: Array<{bytes: Uint8Array, hash: number}>,
 *     skipRowValidation: boolean,
 *     baseSection?: Uint8Array|null,
 *     baseSectionKeysOffset?: number,
 *     baseSectionCompColsOffset?: number,
 *     expectedBaseHash?: number|null,
 *     compactMatchedRowsOnly?: boolean,
 *   }) => {
 *     hasMatch: boolean,
 *     baseChecksumMismatch?: boolean,
 *     keyBytes: Uint8Array,
 *     keyOffsets: Uint32Array,
 *     decodedBaseColumns?: Uint8Array|null,
 *     exactOnlyMatches: Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>,
 *     exactMatchedRows?: Map<number, {expressionBytes: Uint8Array, readingBytes: Uint8Array|null, sequence: number|null}>|null,
 *   }|null,
 *   decodeSortedFcBucket?: (params: {
 *     fc: Uint8Array,
 *     bucketKeyCount: number,
 *     maxKeyLen: number,
 *     maxTotalKeyBytes: number,
 *     expectedFirstKey: Uint8Array,
 *     nextFirstKey: Uint8Array|null,
 *   }) => {keyBytes: Uint8Array, keyOffsets: Uint32Array}|null,
 *   querySortedFcBucketExact?: (params: {
 *     fc: Uint8Array,
 *     bucketKeyCount: number,
 *     maxKeyLen: number,
 *     expectedFirstKey: Uint8Array,
 *     nextFirstKey: Uint8Array|null,
 *     sortedQueries: Uint8Array[],
 *     skipValidation: boolean,
 *   }) => {matched: number, localIds: Uint32Array}|null,
 *   extractSortedFcKeysByLocalIds?: (params: {
 *     fc: Uint8Array,
 *     bucketKeyCount: number,
 *     maxKeyLen: number,
 *     expectedFirstKey: Uint8Array,
 *     nextFirstKey: Uint8Array|null,
 *     sortedLocalIds: number[],
 *     skipValidation: boolean,
 *   }) => {keyBytes: Uint8Array, offsets: Uint32Array}|null,
 *   decodeCompactKana?: (src: Uint8Array, expectedUtf8Length: number) => Uint8Array|null,
 *   querySortedFcColumns?: (params: {
 *     rawDeltaBaseColumns: Uint8Array,
 *     deltaPlanes?: boolean,
 *     rowCount: number,
 *     keyCount: number,
 *     readingPostingCount: number,
 *     noReadings: boolean,
 *     sequenceKeyCount: number,
 *     useUniformSequence: boolean,
 *     deltaSequenceKeys?: boolean,
 *     matchedKeys: Array<{keyId: number, queryIndex: number}>,
 *     skipRowValidation: boolean,
 *     compactMatchedRowsOnly?: boolean,
 *   }) => {
 *     exprRows: number[][],
 *     readRows: number[][],
 *     matchedRowMeta: Map<number, {expressionKey: number, readingKey: number, sequence: number|null}>|null,
 *     decodedBaseColumns: Uint8Array|null,
 *   }|null
 * }} NativeLookupIndexAccelerators
 */
/** @type {NativeLookupIndexAccelerators|null} */
let nativeLookupAccelerators = null;

/**
 * Registers optional native WASM LZ4 and derived-table accelerators once
 * `term-lookup-compact-validator.wasm` is loaded. Pure-JS fallbacks remain
 * active whenever native accelerators are absent.
 * @param {NativeLookupIndexAccelerators|null} accelerators
 */
export function registerNativeLookupIndexAccelerators(accelerators) {
    nativeLookupAccelerators = accelerators;
}

/** @typedef {Readonly<{baseLength: number, derivedLength: number, baseHash: number, derivedHash: number}>} NativeTermLookupEncodingProof */
/** @typedef {{keyBytes: Uint8Array, keyOffsets: Uint32Array, firstKeyId: number}} DecodedSortedFcBucket */
/** @type {WeakMap<Uint8Array, NativeTermLookupEncodingProof>} */
const nativeTermLookupEncodings = new WeakMap();
/** @type {WeakMap<Uint8Array, {offset: number, length: number, proof: NativeTermLookupEncodingProof}>} */
const nativeTermLookupWriterPayloads = new WeakMap();

/**
 * The bundled native encoder validates its inputs and writes all v7 key,
 * posting, and sequence columns by construction. The supplied checksums were
 * computed on the encoder's output before it was exposed. A worker transfer
 * or internal copy must carry those original checksums, without rehashing.
 * @param {Uint8Array} bytes
 * @param {NativeTermLookupEncodingProof} proof
 */
export function rememberNativeTermLookupEncoding(bytes, proof) {
    if (
        bytes instanceof Uint8Array && bytes.buffer instanceof ArrayBuffer &&
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength &&
        Number.isSafeInteger(proof?.baseLength) && proof.baseLength >= BASE_HEADER_BYTES &&
        Number.isSafeInteger(proof.derivedLength) && (proof.derivedLength === 0 || proof.derivedLength >= DERIVED_HEADER_BYTES) &&
        CONTAINER_HEADER_BYTES + proof.baseLength + proof.derivedLength === bytes.byteLength &&
        Number.isInteger(proof.baseHash) && (proof.baseHash >>> 0) === proof.baseHash &&
        Number.isInteger(proof.derivedHash) && (proof.derivedHash >>> 0) === proof.derivedHash &&
        (proof.derivedLength !== 0 || proof.derivedHash === 0)
    ) {
        nativeTermLookupEncodings.set(bytes, Object.freeze({...proof}));
    }
}

/**
 * @param {Uint8Array} bytes
 * @returns {NativeTermLookupEncodingProof|null}
 */
export function getNativeTermLookupEncoding(bytes) {
    return nativeTermLookupEncodings.get(bytes) ?? null;
}

/**
 * Copies the payload into the same private writer chunk that is used both for
 * the durable index and for the retained route. The proof covers only this
 * copied range; it never attaches to a disk read or a borrowed buffer.
 * @param {Uint8Array} chunk
 * @param {number} offset
 * @param {Uint8Array} bytes
 * @param {NativeTermLookupEncodingProof|null} nativeProof
 */
export function copyTermLookupWriterPayload(chunk, offset, bytes, nativeProof) {
    chunk.set(bytes, offset);
    if (nativeProof !== null && nativeTermLookupEncodings.get(bytes) === nativeProof) {
        nativeTermLookupWriterPayloads.set(chunk, {offset, length: bytes.byteLength, proof: nativeProof});
    } else {
        nativeTermLookupWriterPayloads.delete(chunk);
    }
}

/**
 * @typedef {object} PersistedTermLookupIndex
 * @property {Uint8Array} keyBytes
 * @property {Uint32Array} keyOffsets
 * @property {Uint16Array} keyHeads
 * @property {Uint16Array} keyNext
 * @property {Uint16Array} expressionKeys
 * @property {Uint16Array} readingKeys
 * @property {Int32Array|Float64Array} sequenceKeys
 * @property {Uint16Array} expressionPostingOffsets
 * @property {Uint16Array} expressionPostingRows
 * @property {Uint16Array} readingPostingOffsets
 * @property {Uint16Array} readingPostingRows
 * @property {Uint16Array} sequenceHeads
 * @property {Uint16Array} sequenceNext
 * @property {Uint16Array} sequencePostingOffsets
 * @property {Uint16Array} sequencePostingRows
 * @property {Uint16Array} sequenceRowKeys
 * @property {number|null} uniformSequence
 * @property {boolean} noReadings
 * @property {Uint16Array|null} keyOrder
 * @property {Uint16Array|null} keyReverseOrder
 * @property {Uint32Array|null} keyRadix
 * @property {Uint32Array|null} keyReverseRadix
 * @property {boolean} forwardReady
 * @property {boolean} reverseReady
 * @property {Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>|null} [exactOnlyMatches]
 * @property {Map<number, {expressionBytes: Uint8Array, readingBytes: Uint8Array|null, sequence: number|null}>|null} [exactMatchedRows]
 */

/**
 * @typedef {object} PersistedTermLookupIndexSections
 * @property {Uint8Array} base
 * @property {Uint8Array} derived
 */

/**
 * Builds the lookup index directly from the parser's interned record plan.
 * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan} plan
 * @param {boolean[]|Uint8Array} readingEqualsExpressionList
 * @param {(number|undefined)[]|Int32Array|Float64Array} sequenceList
 * @param {number} rowCount
 * @param {boolean} [directArena=false]
 * @returns {Uint8Array}
 * @throws {Error} If the preinterned plan is malformed.
 */
export function encodePersistedTermLookupIndexFromPreinternedPlan(
    plan,
    readingEqualsExpressionList,
    sequenceList,
    rowCount,
    directArena = false,
) {
    return encodePersistedTermLookupIndexFromPreinternedPlanInternal(
        plan,
        readingEqualsExpressionList,
        sequenceList,
        rowCount,
        null,
        directArena === true,
    );
}

/**
 * Builds the lookup index after the caller has validated every row key and
 * counted non-expression reading postings in the same traversal.
 * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan} plan
 * @param {boolean[]|Uint8Array} readingEqualsExpressionList
 * @param {(number|undefined)[]|Int32Array|Float64Array} sequenceList
 * @param {number} rowCount
 * @param {number} readingPostingCount
 * @param {boolean} [directArena=false]
 * @returns {Uint8Array}
 * @throws {Error} If the validated count or preinterned plan is malformed.
 */
export function encodePersistedTermLookupIndexFromValidatedPreinternedPlan(
    plan,
    readingEqualsExpressionList,
    sequenceList,
    rowCount,
    readingPostingCount,
    directArena = false,
) {
    if (
        !Number.isSafeInteger(readingPostingCount) ||
        readingPostingCount < 0 ||
        readingPostingCount > rowCount
    ) {
        throw new Error('Invalid validated reading posting count');
    }
    return encodePersistedTermLookupIndexFromPreinternedPlanInternal(
        plan,
        readingEqualsExpressionList,
        sequenceList,
        rowCount,
        readingPostingCount,
        directArena === true,
    );
}

/**
 * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan} plan
 * @param {boolean[]|Uint8Array} readingEqualsExpressionList
 * @param {(number|undefined)[]|Int32Array|Float64Array} sequenceList
 * @param {number} rowCount
 * @param {number|null} validatedReadingPostingCount
 * @param {boolean} directArena
 * @returns {Uint8Array}
 * @throws {Error} If the preinterned plan is malformed.
 */
function encodePersistedTermLookupIndexFromPreinternedPlanInternal(
    plan,
    readingEqualsExpressionList,
    sequenceList,
    rowCount,
    validatedReadingPostingCount,
    directArena,
) {
    const {stringLengths, stringHashes, stringsBuffer, expressionIndexes, readingIndexes} = plan;
    if (!Number.isSafeInteger(rowCount) || rowCount >= U16_NULL) {
        throw new RangeError('Term lookup index has too many rows for one chunk');
    }
    if (stringLengths.length >= U16_NULL) {
        throw new RangeError('Term lookup index has too many keys for one chunk');
    }
    if (
        rowCount <= 0 ||
        stringLengths.length === 0 ||
        expressionIndexes.length < rowCount ||
        readingIndexes.length < rowCount ||
        readingEqualsExpressionList.length < rowCount ||
        sequenceList.length < rowCount
    ) {
        throw new Error('Invalid preinterned term-record plan for lookup index');
    }
    // Both entry points validate every key boundary, not only the arena's end.
    let keyOffsets;
    try {
        keyOffsets = getValidatedStringOffsets(plan);
    } catch (error) {
        throw new Error('Invalid preinterned term-record string arena', {cause: error});
    }
    const expressionKeys = expressionIndexes.subarray(0, rowCount);
    const readingKeys = readingIndexes.subarray(0, rowCount);
    const sequenceValues = normalizeSequenceValues(sequenceList, rowCount);
    let readingPostingCount = validatedReadingPostingCount;
    if (readingPostingCount === null) {
        readingPostingCount = 0;
        for (let row = 0; row < rowCount; ++row) {
            const expressionKey = expressionKeys[row];
            const readingEqualsExpression = (
                readingEqualsExpressionList[row] === true ||
                readingEqualsExpressionList[row] === 1
            );
            const readingKey = readingEqualsExpression ? READING_EQUALS_EXPRESSION_U32 : readingIndexes[row];
            if (
                expressionKey >= stringLengths.length ||
                (!readingEqualsExpression && readingKey >= stringLengths.length)
            ) {
                throw new Error('Invalid preinterned term-record key reference');
            }
            if (!readingEqualsExpression) { ++readingPostingCount; }
        }
    }
    return encodeIndexPlan({
        keyBytes: stringsBuffer,
        keyOffsets,
        keyCount: stringLengths.length,
        expressionKeys,
        readingKeys,
        readingEqualsExpressionList,
        sequenceValues,
        readingPostingCount,
        keyHashes: stringHashes,
    }, directArena);
}

/**
 * Test and fallback entry point for row-oriented input.
 * @param {Array<{expressionBytes: Uint8Array, readingBytes: Uint8Array|null, sequence: number|null}>} rows
 * @returns {Uint8Array}
 * @throws {RangeError} If a row contains an invalid string length.
 * @throws {Error} If the generated index plan is invalid.
 */
export function encodePersistedTermLookupIndex(rows) {
    if (rows.length === 0) { throw new RangeError('Term lookup index requires at least one row'); }
    if (rows.length >= U16_NULL) {
        throw new RangeError('Term lookup index has too many rows for one chunk');
    }
    /** @type {Uint8Array[]} */
    const keys = [];
    /** @type {Map<number, number[]>} */
    const keyIndexesByHash = new Map();
    const expressionKeys = new Uint32Array(rows.length);
    const readingKeys = new Uint32Array(rows.length);
    const sequenceInput = new Array(rows.length);
    let readingPostingCount = 0;
    /**
     * @param {Uint8Array} bytes
     * @returns {number}
     * @throws {RangeError} If the key cannot be represented by the record format.
     */
    const intern = (bytes) => {
        if (bytes.byteLength === 0 || bytes.byteLength > U16_NULL) {
            throw new RangeError('Invalid term lookup index string length');
        }
        const hash = hashBytes(bytes);
        const candidates = keyIndexesByHash.get(hash);
        if (typeof candidates !== 'undefined') {
            for (const index of candidates) {
                if (bytesEqual(keys[index], bytes)) { return index; }
            }
        }
        const index = keys.length;
        keys.push(bytes);
        if (typeof candidates === 'undefined') {
            keyIndexesByHash.set(hash, [index]);
        } else {
            candidates.push(index);
        }
        return index;
    };
    for (let row = 0; row < rows.length; ++row) {
        const value = rows[row];
        expressionKeys[row] = intern(value.expressionBytes);
        if (value.readingBytes === null) {
            readingKeys[row] = READING_EQUALS_EXPRESSION_U32;
        } else {
            readingKeys[row] = intern(value.readingBytes);
            ++readingPostingCount;
        }
        sequenceInput[row] = value.sequence ?? -1;
    }
    const sequenceValues = normalizeSequenceValues(sequenceInput, rows.length);
    const keyOffsets = new Uint32Array(keys.length + 1);
    let totalKeyBytes = 0;
    for (let i = 0; i < keys.length; ++i) {
        keyOffsets[i] = totalKeyBytes;
        totalKeyBytes += keys[i].byteLength;
    }
    keyOffsets[keys.length] = totalKeyBytes;
    const keyBytes = new Uint8Array(totalKeyBytes);
    for (let i = 0; i < keys.length; ++i) { keyBytes.set(keys[i], keyOffsets[i]); }
    return encodeIndexPlan({
        keyBytes,
        keyOffsets,
        expressionKeys,
        readingKeys,
        sequenceValues,
        readingPostingCount,
    });
}

/**
 * @param {{keyBytes: Uint8Array, keyOffsets: Uint32Array, keyCount?: number, expressionKeys: Uint16Array|Uint32Array, readingKeys: Uint16Array|Uint32Array, readingEqualsExpressionList?: boolean[]|Uint8Array, sequenceValues: Int32Array|Float64Array, readingPostingCount: number, keyHashes?: Uint32Array}} plan
 * @param {boolean} [directArena=false]
 * @returns {Uint8Array}
 * @throws {RangeError} If one chunk cannot represent all interned keys.
 */
function encodeIndexPlan(plan, directArena = false) {
    const {keyBytes, keyOffsets, expressionKeys, readingKeys, readingEqualsExpressionList, sequenceValues, readingPostingCount, keyHashes} = plan;
    const rowCount = expressionKeys.length;
    const keyCount = typeof plan.keyCount === 'number' ? plan.keyCount : keyOffsets.length - 1;
    const sequencePlan = createSequencePlan(sequenceValues);
    const sequenceKeyCount = sequencePlan.keys.length;
    const isWideSequence = sequencePlan.keys instanceof Float64Array;
    const sequencePostingCount = sequencePlan.postingCount;
    if (
        !Number.isSafeInteger(keyCount) ||
        keyCount <= 0 ||
        rowCount <= 0 ||
        rowCount >= U16_NULL ||
        (keyOffsets.length !== keyCount && keyOffsets.length !== keyCount + 1)
    ) {
        throw new Error('Invalid term lookup index key offsets');
    }
    if (
        readingKeys.length !== rowCount ||
        sequenceValues.length !== rowCount ||
        !Number.isSafeInteger(readingPostingCount) ||
        readingPostingCount < 0 ||
        readingPostingCount > rowCount ||
        (
            typeof readingEqualsExpressionList !== 'undefined' &&
            readingEqualsExpressionList.length < rowCount
        )
    ) {
        throw new Error('Invalid term lookup index row columns');
    }
    if (keyCount >= U16_NULL) {
        throw new RangeError('Term lookup index has too many keys for one chunk');
    }
    let expectedKeyStart = 0;
    let maxKeyLength = 0;
    for (let key = 0; key < keyCount; ++key) {
        const start = keyOffsets[key];
        const end = key === keyCount - 1 ? keyBytes.byteLength : keyOffsets[key + 1];
        if (start !== expectedKeyStart || start >= end || end > keyBytes.byteLength) {
            throw new Error('Invalid term lookup index key boundary');
        }
        const length = end - start;
        if (length > 0xffff) {
            throw new RangeError('Term lookup index key is too long');
        }
        if (length > maxKeyLength) { maxKeyLength = length; }
        expectedKeyStart = end;
    }
    let v9Flags = 0;
    /** @type {Uint8Array} */
    let storedKeyBytes = keyBytes;
    let lz4CompressedLength = 0;
    if (!isWideSequence && rowCount >= MIN_V9_COMPACT_ROWS) {
        if (sequenceKeyCount === 0 || (sequenceKeyCount === 1 && sequencePostingCount === rowCount)) {
            v9Flags |= V9_FLAG_UNIFORM_SEQUENCE;
        }
        if (readingPostingCount === 0) {
            v9Flags |= V9_FLAG_NO_READINGS;
        }
        if (maxKeyLength <= 255) {
            v9Flags |= V9_FLAG_U8_KEY_LENGTHS;
        }
        if (rowCount >= MIN_V9_OMIT_DERIVED_ROWS) {
            v9Flags |= V9_FLAG_OMIT_DERIVED;
        }
        if (keyBytes.byteLength >= MIN_V9_LZ4_KEY_BYTES) {
            const compressed = lz4CompressLookupKeys(keyBytes);
            if (
                compressed !== null &&
                compressed.byteLength + 64 < keyBytes.byteLength &&
                compressed.byteLength * 10 <= keyBytes.byteLength * 9
            ) {
                v9Flags |= V9_FLAG_LZ4_KEYS;
                storedKeyBytes = compressed;
                lz4CompressedLength = compressed.byteLength;
            }
        }
    }
    const formatVersion = isWideSequence ?
        WIDE_SEQUENCE_INDEX_FORMAT_VERSION :
        (v9Flags !== 0 ? COMPACT_V9_INDEX_FORMAT_VERSION : COMPACT_INDEX_FORMAT_VERSION);
    const useUniformSequence = (v9Flags & V9_FLAG_UNIFORM_SEQUENCE) !== 0;
    const noReadings = (v9Flags & V9_FLAG_NO_READINGS) !== 0;
    const useU8KeyLengths = (v9Flags & V9_FLAG_U8_KEY_LENGTHS) !== 0;
    const omitDerived = (v9Flags & V9_FLAG_OMIT_DERIVED) !== 0;
    const sequenceKeyBytes = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ? 8 : 4;
    const keySlotCount = getHashSlotCount(keyCount);
    const sequenceSlotCount = useUniformSequence ? 1 : getHashSlotCount(sequenceKeyCount);
    const alignedKeyBytesLength = align4(storedKeyBytes.byteLength);
    const baseRowColumns = 1 + (noReadings ? 0 : 1) + (useUniformSequence ? 0 : 1);
    const keyLengthsBytes = useU8KeyLengths ? align4(keyCount) : (keyCount * 2);
    const baseU16BytesLength = align4(keyLengthsBytes + (rowCount * baseRowColumns * 2));
    const sequenceKeysOffset = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
        align8(BASE_HEADER_BYTES + alignedKeyBytesLength + baseU16BytesLength) :
        BASE_HEADER_BYTES + alignedKeyBytesLength + baseU16BytesLength;
    const baseByteLength = sequenceKeysOffset + (sequenceKeyCount * sequenceKeyBytes);
    const derivedU16Count = omitDerived ?
        0 :
        (
            keySlotCount +
            keyCount +
            (keyCount + 1) +
            rowCount +
            (noReadings ? 0 : ((keyCount + 1) + readingPostingCount)) +
            (useUniformSequence ?
                0 :
                (sequenceSlotCount + sequenceKeyCount + (sequenceKeyCount + 1) + sequencePostingCount))
        );
    const derivedByteLength = omitDerived ? 0 : (DERIVED_HEADER_BYTES + align4(derivedU16Count * 2));
    // Build both persisted sections in their final owning container. Neither
    // section escapes before validation finishes; the wire format is unchanged.
    const directOutput = directArena ? new Uint8Array(CONTAINER_HEADER_BYTES + baseByteLength + derivedByteLength) : null;
    const base = directOutput === null ? new Uint8Array(baseByteLength) : directOutput.subarray(CONTAINER_HEADER_BYTES, CONTAINER_HEADER_BYTES + baseByteLength);
    const baseHeader = new Uint32Array(base.buffer, base.byteOffset, BASE_HEADER_U32_COUNT);
    baseHeader[0] = rowCount;
    baseHeader[1] = keyCount;
    baseHeader[2] = keyBytes.byteLength;
    baseHeader[3] = formatVersion;
    baseHeader[4] = sequenceKeyCount;
    baseHeader[5] = readingPostingCount;
    baseHeader[6] = v9Flags;
    baseHeader[7] = lz4CompressedLength;
    base.set(storedKeyBytes, BASE_HEADER_BYTES);
    let baseCursor = BASE_HEADER_BYTES + alignedKeyBytesLength;
    /**
     * @param {number} length
     * @returns {Uint16Array}
     */
    const takeBaseU16 = (length) => {
        const value = new Uint16Array(base.buffer, base.byteOffset + baseCursor, length);
        baseCursor += length * 2;
        return value;
    };
    let persistedKeyLengths;
    if (useU8KeyLengths) {
        persistedKeyLengths = new Uint8Array(base.buffer, base.byteOffset + baseCursor, keyCount);
        baseCursor += align4(keyCount);
    } else {
        persistedKeyLengths = takeBaseU16(keyCount);
    }
    const persistedExpressionKeys = takeBaseU16(rowCount);
    const persistedReadingKeys = noReadings ? null : takeBaseU16(rowCount);
    const persistedSequenceRowKeys = useUniformSequence ? null : takeBaseU16(rowCount);
    baseCursor = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ? align8(baseCursor) : align4(baseCursor);
    const persistedSequenceKeys = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
        new Float64Array(base.buffer, base.byteOffset + baseCursor, sequenceKeyCount) :
        new Int32Array(base.buffer, base.byteOffset + baseCursor, sequenceKeyCount);
    persistedSequenceKeys.set(sequencePlan.keys);
    for (let key = 0; key < keyCount; ++key) {
        const start = keyOffsets[key];
        const end = key === keyCount - 1 ? keyBytes.byteLength : keyOffsets[key + 1];
        persistedKeyLengths[key] = end - start;
    }
    let actualReadingPostings = 0;
    for (let row = 0; row < rowCount; ++row) {
        const expressionKey = expressionKeys[row];
        const readingKey =
            isReadingEqualToExpression(readingEqualsExpressionList, row) ||
            readingKeys[row] === READING_EQUALS_EXPRESSION_U32 ?
                U16_NULL :
                readingKeys[row];
        if (
            expressionKey >= keyCount ||
            (readingKey !== U16_NULL && (noReadings || readingKey >= keyCount))
        ) {
            throw new Error('Invalid term lookup index row key');
        }
        if (readingKey !== U16_NULL) { ++actualReadingPostings; }
        persistedExpressionKeys[row] = expressionKey;
        if (persistedReadingKeys !== null) {
            persistedReadingKeys[row] = readingKey;
        }
        if (persistedSequenceRowKeys !== null) {
            persistedSequenceRowKeys[row] = sequencePlan.keyByRow[row];
        }
    }
    if (actualReadingPostings !== readingPostingCount) {
        throw new Error('Invalid term lookup index reading posting count');
    }

    if (omitDerived) {
        const colsStartInBase = BASE_HEADER_BYTES + alignedKeyBytesLength;
        const rawColsLen = base.byteLength - colsStartInBase;
        if (rawColsLen >= MIN_V9_LZ4_COLUMNS_BYTES) {
            const deltaCols = new Uint8Array(rawColsLen);
            const klBytes = useU8KeyLengths ? align4(keyCount) : (keyCount * 2);
            deltaCols.set(base.subarray(colsStartInBase, colsStartInBase + klBytes), 0);
            let dc = klBytes;
            const dExpr = new Uint16Array(deltaCols.buffer, dc, rowCount);
            dc += rowCount * 2;
            let prevExpr = 0;
            for (let row = 0; row < rowCount; ++row) {
                const cur = persistedExpressionKeys[row];
                dExpr[row] = row === 0 ? cur : ((cur - prevExpr) & 0xffff);
                prevExpr = cur;
            }
            if (persistedReadingKeys !== null) {
                const dRead = new Uint16Array(deltaCols.buffer, dc, rowCount);
                dc += rowCount * 2;
                let prevRead = 0;
                for (let row = 0; row < rowCount; ++row) {
                    const cur = persistedReadingKeys[row];
                    if (cur !== U16_NULL) {
                        dRead[row] = cur >= prevRead ? (cur - prevRead) : (65535 + cur - prevRead);
                        prevRead = cur;
                    } else {
                        dRead[row] = U16_NULL;
                    }
                }
            }
            if (persistedSequenceRowKeys !== null) {
                const dSeq = new Uint16Array(deltaCols.buffer, dc, rowCount);
                dc += rowCount * 2;
                let prevSeq = 0;
                for (let row = 0; row < rowCount; ++row) {
                    const cur = persistedSequenceRowKeys[row];
                    dSeq[row] = row === 0 ? cur : ((cur - prevSeq) & 0xffff);
                    prevSeq = cur;
                }
            }
            dc = align4(dc);
            if (sequenceKeyCount > 0) {
                new Int32Array(deltaCols.buffer, dc, sequenceKeyCount).set(/** @type {Int32Array} */ (persistedSequenceKeys));
            }
            const compressedCols = lz4CompressLookupKeys(deltaCols);
            if (
                compressedCols !== null &&
                compressedCols.byteLength + 68 < rawColsLen &&
                (compressedCols.byteLength + 4) * 10 <= rawColsLen * 9
            ) {
                const alignedCompCols = align4(compressedCols.byteLength);
                const newBaseLength = colsStartInBase + 4 + alignedCompCols;
                const output = new Uint8Array(CONTAINER_HEADER_BYTES + newBaseLength);
                const containerHeader = new Uint32Array(output.buffer, 0, CONTAINER_HEADER_U32_COUNT);
                containerHeader[0] = CONTAINER_MAGIC;
                containerHeader[1] = formatVersion;
                containerHeader[2] = newBaseLength;
                containerHeader[3] = 0;
                output.set(base.subarray(0, colsStartInBase), CONTAINER_HEADER_BYTES);
                const outBaseHeader = new Uint32Array(output.buffer, CONTAINER_HEADER_BYTES, BASE_HEADER_U32_COUNT);
                outBaseHeader[6] = v9Flags | V9_FLAG_LZ4_BASE_COLUMNS;
                const colsOutOff = CONTAINER_HEADER_BYTES + colsStartInBase;
                new DataView(output.buffer, colsOutOff, 4).setUint32(0, compressedCols.byteLength, true);
                output.set(compressedCols, colsOutOff + 4);
                return output;
            }
        }
        const output = directOutput ?? new Uint8Array(CONTAINER_HEADER_BYTES + base.byteLength);
        const containerHeader = new Uint32Array(output.buffer, output.byteOffset, CONTAINER_HEADER_U32_COUNT);
        containerHeader[0] = CONTAINER_MAGIC;
        containerHeader[1] = formatVersion;
        containerHeader[2] = base.byteLength;
        containerHeader[3] = 0;
        if (directOutput === null) {
            output.set(base, CONTAINER_HEADER_BYTES);
        }
        return output;
    }

    const derived = directOutput === null ? new Uint8Array(derivedByteLength) : directOutput.subarray(CONTAINER_HEADER_BYTES + baseByteLength);
    const derivedHeader = new Uint32Array(derived.buffer, derived.byteOffset, DERIVED_HEADER_U32_COUNT);
    derivedHeader[0] = rowCount;
    derivedHeader[1] = keyCount;
    derivedHeader[2] = keySlotCount;
    derivedHeader[3] = sequenceSlotCount;
    derivedHeader[4] = readingPostingCount;
    derivedHeader[5] = sequenceKeyCount;
    derivedHeader[6] = sequencePostingCount;
    derivedHeader[7] = formatVersion;
    let cursor = DERIVED_HEADER_BYTES;
    /**
     * @param {number} length
     * @returns {Uint16Array}
     */
    const takeCompact = (length) => {
        const value = new Uint16Array(derived.buffer, derived.byteOffset + cursor, length);
        cursor += length * 2;
        return value;
    };
    const keyHeads = takeCompact(keySlotCount);
    const keyNext = takeCompact(keyCount);
    keyHeads.fill(U16_NULL);
    keyNext.fill(U16_NULL);
    const expressionPostingOffsets = takeCompact(keyCount + 1);
    const expressionPostingRows = takeCompact(rowCount);
    const readingPostingOffsets = noReadings ? EMPTY_U16 : takeCompact(keyCount + 1);
    const readingPostingRows = noReadings ? EMPTY_U16 : takeCompact(readingPostingCount);
    let sequenceHeads = EMPTY_U16;
    let sequenceNext = EMPTY_U16;
    let sequencePostingOffsets = EMPTY_U16;
    let sequencePostingRows = EMPTY_U16;
    if (!useUniformSequence) {
        sequenceHeads = takeCompact(sequenceSlotCount); sequenceHeads.fill(U16_NULL);
        sequenceNext = takeCompact(sequenceKeyCount); sequenceNext.fill(U16_NULL);
        sequencePostingOffsets = takeCompact(sequenceKeyCount + 1);
        sequencePostingRows = takeCompact(sequencePostingCount);
    }

    for (let key = 0; key < keyCount; ++key) {
        insertHash(
            keyHeads,
            keyNext,
            key,
            keyHashes instanceof Uint32Array && keyHashes.length === keyCount ?
                keyHashes[key] :
                hashByteRange(
                    keyBytes,
                    keyOffsets[key],
                    key === keyCount - 1 ? keyBytes.byteLength : keyOffsets[key + 1],
                ),
        );
    }
    fillPostingAndSequenceTables(
        expressionPostingOffsets,
        expressionPostingRows,
        persistedExpressionKeys,
        readingPostingOffsets,
        readingPostingRows,
        persistedReadingKeys,
        void 0,
        sequenceHeads,
        sequenceNext,
        persistedSequenceKeys,
        sequencePostingOffsets,
        sequencePostingRows,
        persistedSequenceRowKeys,
    );
    const output = directOutput ?? new Uint8Array(CONTAINER_HEADER_BYTES + base.byteLength + derived.byteLength);
    const containerHeader = new Uint32Array(output.buffer, output.byteOffset, CONTAINER_HEADER_U32_COUNT);
    containerHeader[0] = CONTAINER_MAGIC;
    containerHeader[1] = formatVersion;
    containerHeader[2] = base.byteLength;
    containerHeader[3] = derived.byteLength;
    if (directOutput === null) {
        output.set(base, CONTAINER_HEADER_BYTES);
        output.set(derived, CONTAINER_HEADER_BYTES + base.byteLength);
    }
    return output;
}

/**
 * Interns non-negative row sequences with typed chained metadata.
 * @param {Int32Array|Float64Array} sequenceValues
 * @returns {{keys: Int32Array|Float64Array, keyByRow: Uint16Array, postingCount: number}}
 */
function createSequencePlan(sequenceValues) {
    const rowCount = sequenceValues.length;
    const keys = sequenceValues instanceof Float64Array ? new Float64Array(rowCount) : new Int32Array(rowCount);
    const keyByRow = new Uint16Array(rowCount);
    const slots = new Uint16Array(getSequenceInternSlotCount(rowCount));
    const slotMask = slots.length - 1;
    let keyCount = 0;
    let postingCount = 0;
    for (let row = 0; row < rowCount; ++row) {
        const sequence = sequenceValues[row];
        if (sequence < 0) {
            keyByRow[row] = U16_NULL;
            continue;
        }
        let slot = hashSequence(sequence) & slotMask;
        let key;
        while (true) {
            const entry = slots[slot];
            if (entry === 0) {
                key = keyCount++;
                keys[key] = sequence;
                slots[slot] = key + 1;
                break;
            }
            key = entry - 1;
            if (keys[key] === sequence) { break; }
            slot = (slot + 1) & slotMask;
        }
        keyByRow[row] = key;
        ++postingCount;
    }
    return {keys: keys.subarray(0, keyCount), keyByRow, postingCount};
}

/**
 * Returns the independently persistable authoritative and derived sections.
 * @param {Uint8Array} bytes
 * @returns {PersistedTermLookupIndexSections}
 * @throws {Error} If the container framing is malformed.
 */
export function splitPersistedTermLookupIndex(bytes) {
    if (bytes.byteLength < CONTAINER_HEADER_BYTES || (bytes.byteOffset & 3) !== 0) {
        throw new Error('Invalid persisted term lookup index container');
    }
    const header = new Uint32Array(bytes.buffer, bytes.byteOffset, CONTAINER_HEADER_U32_COUNT);
    const formatVersion = header[1];
    const baseLength = header[2];
    const derivedLength = header[3];
    if (
        header[0] !== CONTAINER_MAGIC ||
        !isSupportedIndexFormat(formatVersion) ||
        baseLength < BASE_HEADER_BYTES ||
        CONTAINER_HEADER_BYTES + baseLength + derivedLength !== bytes.byteLength
    ) {
        throw new Error('Invalid persisted term lookup index container');
    }
    if (derivedLength === 0) {
        if (formatVersion !== COMPACT_V9_INDEX_FORMAT_VERSION) {
            throw new Error('Invalid persisted term lookup index container');
        }
        const baseHeader = new Uint32Array(bytes.buffer, bytes.byteOffset + CONTAINER_HEADER_BYTES, BASE_HEADER_U32_COUNT);
        if ((baseHeader[6] & V9_FLAG_OMIT_DERIVED) === 0) {
            throw new Error('Invalid persisted term lookup index container');
        }
    } else if (derivedLength < DERIVED_HEADER_BYTES) {
        throw new Error('Invalid persisted term lookup index container');
    }
    return {
        base: bytes.subarray(CONTAINER_HEADER_BYTES, CONTAINER_HEADER_BYTES + baseLength),
        derived: bytes.subarray(CONTAINER_HEADER_BYTES + baseLength),
    };
}

/**
 * Extracts the independently checksummed base using outer-container metadata.
 * This remains usable when only the derived framing bytes are damaged.
 * @param {Uint8Array} bytes
 * @param {number} baseLength
 * @returns {Uint8Array}
 * @throws {Error} If the authoritative base framing is invalid.
 */
export function getPersistedTermLookupBaseBytes(bytes, baseLength) {
    if (
        !Number.isSafeInteger(baseLength) ||
        baseLength < BASE_HEADER_BYTES ||
        bytes.byteLength < CONTAINER_HEADER_BYTES + baseLength
    ) {
        throw new Error('Invalid persisted term lookup base framing');
    }
    return bytes.subarray(CONTAINER_HEADER_BYTES, CONTAINER_HEADER_BYTES + baseLength);
}

/**
 * Rebuilds derived hash/posting tables from an independently validated base.
 * This path is intentionally allocation-heavier than normal lookup because it
 * only runs as bounded background repair after derived-byte corruption.
 * @param {Uint8Array} base
 * @returns {Uint8Array}
 */
export function rebuildPersistedTermLookupIndexFromBase(base) {
    const {keyBytes, keyOffsets, expressionKeys, readingKeys, sequenceKeys, sequenceRowKeys, uniformSequence, noReadings} = parsePersistedTermLookupBase(base);
    /** @type {Array<{expressionBytes: Uint8Array, readingBytes: Uint8Array|null, sequence: number|null}>} */
    const rows = new Array(expressionKeys.length);
    for (let row = 0; row < rows.length; ++row) {
        const expressionKey = expressionKeys[row];
        const readingKey = noReadings ? U16_NULL : readingKeys[row];
        let sequence;
        if (uniformSequence !== null) {
            sequence = uniformSequence < 0 ? null : uniformSequence;
        } else {
            const sequenceKey = sequenceRowKeys[row];
            sequence = sequenceKey === U16_NULL ? null : sequenceKeys[sequenceKey];
        }
        rows[row] = {
            expressionBytes: getKeyBytes(keyBytes, keyOffsets, expressionKey),
            readingBytes: readingKey === U16_NULL ? null : getKeyBytes(keyBytes, keyOffsets, readingKey),
            sequence,
        };
    }
    return encodePersistedTermLookupIndex(rows);
}

/**
 * @param {Uint8Array} base
 * @returns {{keyBytes: Uint8Array, keyOffsets: Uint32Array, expressionKeys: Uint16Array, readingKeys: Uint16Array, sequenceKeys: Int32Array|Float64Array, sequenceRowKeys: Uint16Array, uniformSequence: number|null, noReadings: boolean}}
 * @throws {Error} If the authoritative base is malformed.
 */
function parsePersistedTermLookupBase(base) {
    if (base.byteLength < BASE_HEADER_BYTES || (base.byteOffset & 3) !== 0) {
        throw new Error('Invalid persisted term lookup base header');
    }
    const header = new Uint32Array(base.buffer, base.byteOffset, BASE_HEADER_U32_COUNT);
    const rowCount = header[0];
    const keyCount = header[1];
    const keyBytesLength = header[2];
    const formatVersion = header[3];
    const sequenceKeyCount = header[4];
    const readingPostingCount = header[5];
    const v9Flags = formatVersion === COMPACT_V9_INDEX_FORMAT_VERSION ? header[6] : 0;
    const useUniformSequence = (v9Flags & V9_FLAG_UNIFORM_SEQUENCE) !== 0;
    const noReadings = (v9Flags & V9_FLAG_NO_READINGS) !== 0;
    const useU8KeyLengths = (v9Flags & V9_FLAG_U8_KEY_LENGTHS) !== 0;
    const useLz4Keys = (v9Flags & V9_FLAG_LZ4_KEYS) !== 0;
    const useZstdKeys = (v9Flags & V9_FLAG_ZSTD_KEYS) !== 0;
    const useSortedFcKeys = (v9Flags & V9_FLAG_SORTED_FC_KEYS) !== 0;
    const useCompactKanaKeys = (v9Flags & V9_FLAG_COMPACT_KANA_KEYS) !== 0;
    const useCompressedKeys = useLz4Keys || useZstdKeys;
    const omitDerived = (v9Flags & V9_FLAG_OMIT_DERIVED) !== 0;
    const useLz4BaseColumns = (v9Flags & V9_FLAG_LZ4_BASE_COLUMNS) !== 0;
    const useZstdBaseColumns = (v9Flags & V9_FLAG_ZSTD_BASE_COLUMNS) !== 0;
    const deltaSequenceKeys = (v9Flags & V9_FLAG_DELTA_SEQUENCE_KEYS) !== 0;
    const deltaPlanes = (v9Flags & V9_FLAG_DELTA_PLANES) !== 0;
    const useCompressedBaseColumns = useLz4BaseColumns || useZstdBaseColumns;
    const storedKeyBytesLength = useCompressedKeys ? header[7] : keyBytesLength;
    const alignedKeyBytesLength = align4(storedKeyBytesLength);
    const baseRowColumns = 1 + (noReadings ? 0 : 1) + (useUniformSequence ? 0 : 1);
    const keyLengthsBytes = useSortedFcKeys ? 0 : (useU8KeyLengths ? align4(keyCount) : (keyCount * 2));
    const baseU16BytesLength = align4(keyLengthsBytes + (rowCount * baseRowColumns * 2));
    const colsStartInBase = BASE_HEADER_BYTES + alignedKeyBytesLength;
    const sequenceKeysOffset = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
        align8(colsStartInBase + baseU16BytesLength) :
        colsStartInBase + baseU16BytesLength;
    const sequenceKeyBytes = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ? 8 : 4;
    const rawColsByteLength = (sequenceKeysOffset - colsStartInBase) + (sequenceKeyCount * sequenceKeyBytes);
    let compressedColsLength = 0;
    if (useCompressedBaseColumns) {
        if (!omitDerived || colsStartInBase + 4 > base.byteLength) {
            throw new Error('Invalid persisted term lookup base dimensions');
        }
        compressedColsLength = new DataView(base.buffer, base.byteOffset + colsStartInBase, 4).getUint32(0, true);
    }
    const expectedBaseLength = useCompressedBaseColumns ?
        colsStartInBase + 4 + align4(compressedColsLength) :
        sequenceKeysOffset + (sequenceKeyCount * sequenceKeyBytes);
    if (
        rowCount === 0 ||
        rowCount >= U16_NULL ||
        keyCount === 0 ||
        keyCount >= U16_NULL ||
        sequenceKeyCount >= U16_NULL ||
        readingPostingCount > rowCount ||
        !isSupportedIndexFormat(formatVersion) ||
        (formatVersion === COMPACT_V9_INDEX_FORMAT_VERSION && (v9Flags === 0 || (v9Flags & ~V9_VALID_FLAGS_MASK) !== 0)) ||
        (useUniformSequence && sequenceKeyCount > 1) ||
        (noReadings && readingPostingCount !== 0) ||
        (useLz4Keys && useZstdKeys) ||
        (useCompactKanaKeys && !useZstdKeys) ||
        (useLz4BaseColumns && useZstdBaseColumns) ||
        (useSortedFcKeys && (!omitDerived || !useZstdKeys || !useZstdBaseColumns || useLz4Keys || useLz4BaseColumns)) ||
        (deltaSequenceKeys && (!useCompressedBaseColumns || useUniformSequence)) ||
        (deltaPlanes && (!deltaSequenceKeys || !useZstdBaseColumns)) ||
        (useCompressedKeys && (storedKeyBytesLength === 0 || storedKeyBytesLength >= keyBytesLength)) ||
        (!useCompressedKeys && formatVersion === COMPACT_V9_INDEX_FORMAT_VERSION && header[7] !== 0) ||
        (useCompressedBaseColumns && (compressedColsLength === 0 || compressedColsLength >= rawColsByteLength)) ||
        base.byteLength !== expectedBaseLength
    ) {
        throw new Error('Invalid persisted term lookup base dimensions');
    }
    const storedKeyBytes = base.subarray(BASE_HEADER_BYTES, BASE_HEADER_BYTES + storedKeyBytesLength);
    const decodedSortedFc = useSortedFcKeys ?
        decodeAllSortedFcBuckets(storedKeyBytes, keyCount, keyBytesLength, useU8KeyLengths, useCompactKanaKeys) :
        null;
    const keyBytes = decodedSortedFc !== null ?
        decodedSortedFc.keyBytes :
        (useCompressedKeys ? decodeCompressedLookupKeys(storedKeyBytes, keyBytesLength, useZstdKeys, useCompactKanaKeys) : storedKeyBytes);
    const colsSource = useCompressedBaseColumns ?
        decodeV9BaseColumns(
            base.subarray(colsStartInBase + 4, colsStartInBase + 4 + compressedColsLength),
            rawColsByteLength,
            keyLengthsBytes,
            rowCount,
            noReadings,
            useUniformSequence,
            useZstdBaseColumns,
            false,
            deltaSequenceKeys,
            deltaPlanes,
        ) :
        base.subarray(colsStartInBase, base.byteLength);
    let cursor = 0;
    /**
     * @param {number} length
     * @returns {Uint16Array}
     */
    const takeU16 = (length) => {
        const value = new Uint16Array(colsSource.buffer, colsSource.byteOffset + cursor, length);
        cursor += length * 2;
        return value;
    };
    const keyLengths = decodedSortedFc !== null ?
        decodedSortedFc.keyLengths :
        (useU8KeyLengths ?
            new Uint8Array(colsSource.buffer, colsSource.byteOffset + cursor, keyCount) :
            takeU16(keyCount));
    if (decodedSortedFc === null && useU8KeyLengths) { cursor += align4(keyCount); }
    const expressionKeys = takeU16(rowCount);
    const readingKeys = noReadings ? EMPTY_U16 : takeU16(rowCount);
    const sequenceRowKeys = useUniformSequence ? EMPTY_U16 : takeU16(rowCount);
    cursor = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
        (sequenceKeysOffset - colsStartInBase) :
        align4(cursor);
    const sequenceKeys = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
        readFloat64Values(colsSource.buffer, colsSource.byteOffset + cursor, sequenceKeyCount) :
        new Int32Array(colsSource.buffer, colsSource.byteOffset + cursor, sequenceKeyCount);
    const keyOffsets = decodedSortedFc !== null ? decodedSortedFc.keyOffsets : reconstructKeyOffsets(keyLengths, keyBytesLength);
    let actualReadingPostingCount = 0;
    const usedSequenceKeys = useUniformSequence ? null : new Uint8Array(sequenceKeyCount);
    for (let row = 0; row < rowCount; ++row) {
        if (
            expressionKeys[row] >= keyCount ||
            (!noReadings && readingKeys[row] !== U16_NULL && readingKeys[row] >= keyCount) ||
            (!useUniformSequence && sequenceRowKeys[row] !== U16_NULL && sequenceRowKeys[row] >= sequenceKeyCount)
        ) {
            throw new Error('Invalid persisted term lookup base row reference');
        }
        if (!noReadings && readingKeys[row] !== U16_NULL) { ++actualReadingPostingCount; }
        if (usedSequenceKeys !== null && sequenceRowKeys[row] !== U16_NULL) { usedSequenceKeys[sequenceRowKeys[row]] = 1; }
    }
    if (actualReadingPostingCount !== readingPostingCount) {
        throw new Error('Invalid persisted term lookup base reading count');
    }
    const seenSequences = new Set();
    for (let key = 0; key < sequenceKeyCount; ++key) {
        const value = sequenceKeys[key];
        if (!Number.isSafeInteger(value) || value < 0 || (usedSequenceKeys !== null && usedSequenceKeys[key] === 0) || seenSequences.has(value)) {
            throw new Error('Invalid persisted term lookup base sequence key');
        }
        seenSequences.add(value);
    }
    const uniformSequence = useUniformSequence ? (sequenceKeyCount === 0 ? -1 : sequenceKeys[0]) : null;
    return {keyBytes, keyOffsets, expressionKeys, readingKeys, sequenceKeys, sequenceRowKeys, uniformSequence, noReadings};
}

/**
 * Reject exact misses when no query starts at a character boundary. Matches
 * may still span keys, so the index must confirm them.
 * @param {Uint8Array} keyBytes
 * @param {Array<{bytes: Uint8Array, hash: number}>} exactQueryKeys
 * @param {boolean} [compactKana=false]
 * @returns {boolean}
 */
export function anyExactQueryKeyBytesPresent(keyBytes, exactQueryKeys, compactKana = false) {
    const haystackLen = keyBytes.byteLength;
    for (let q = 0; q < exactQueryKeys.length; ++q) {
        const needle = exactQueryKeys[q].bytes;
        const needleLen = needle.byteLength;
        if (needleLen === 0) { return true; }
        if (needleLen > haystackLen) { continue; }
        const first = needle[0];
        const checkStart = compactKana && (first & 0xc0) === 0x80;
        if (needleLen === 1 && !checkStart) {
            if (keyBytes.includes(first)) { return true; }
            continue;
        }
        // Scan by the final byte (much lower collision rate on multi-byte UTF-8
        // lead bytes such as 0xE3/0xE6 in Japanese keys) and verify the first
        // byte before comparing middle bytes.
        const lastOffset = needleLen - 1;
        const last = needle[lastOffset];
        let endPos = keyBytes.indexOf(last, lastOffset);
        while (endPos !== -1) {
            const start = endPos - lastOffset;
            // A one-byte kana can also be a continuation byte. A preceding
            // lead byte tells us how far its character extends, including
            // the two-byte compact kana forms starting with 0xc0 and 0xc1.
            const insideCharacter = checkStart && (
                (start >= 1 && keyBytes[start - 1] >= 0xc0) ||
                (start >= 2 && keyBytes[start - 2] >= 0xe0) ||
                (start >= 3 && keyBytes[start - 3] >= 0xf0)
            );
            if (!insideCharacter && keyBytes[start] === first) {
                let match = true;
                for (let j = 1; j < lastOffset; ++j) {
                    if (keyBytes[start + j] !== needle[j]) {
                        match = false;
                        break;
                    }
                }
                if (match) { return true; }
            }
            endPos = keyBytes.indexOf(last, endPos + 1);
        }
    }
    return false;
}

/**
 * @param {Uint8Array} bytes
 * @returns {PersistedTermLookupIndex}
 * @throws {Error} If the persisted index is malformed.
 */
export function parsePersistedTermLookupIndex(bytes) {
    return parsePersistedTermLookupIndexInternal(bytes, true);
}

/**
 * Returns true when `bytes` is the exact retained writer payload range whose
 * base and derived checksums match the native encoding proof.
 * @param {Uint8Array} bytes
 * @param {Uint8Array} chunk
 * @param {number} baseHash
 * @param {number} derivedHash
 * @returns {boolean}
 */
export function hasPersistedTermLookupWriterProof(bytes, chunk, baseHash, derivedHash) {
    const writerRange = nativeTermLookupWriterPayloads.get(chunk);
    return (
        typeof writerRange !== 'undefined' &&
        bytes.buffer === chunk.buffer &&
        bytes.byteOffset === chunk.byteOffset + writerRange.offset &&
        bytes.byteLength === writerRange.length &&
        baseHash === writerRange.proof.baseHash &&
        derivedHash === writerRange.proof.derivedHash
    );
}

/** @typedef {Map<number, {payload: Uint8Array, queryKeysRef: Array<{bytes: Uint8Array, hash: number}>, matches: Array<{qIdx: number, localId: number}>}>} SortedFcBucketMatchCache */
/**
 * @typedef {object} PrecomputedSortedFcColumns
 * @property {Uint8Array} payload
 * @property {boolean} skipRowValidation
 * @property {boolean} hasMatch
 * @property {Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>} exactOnlyMatches
 * @property {Map<number, {bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>} matchedKeyMap
 * @property {{exprRows: number[][], readRows: number[][], matchedRowMeta: Map<number, {expressionKey: number, readingKey: number, sequence: number|null}>|null, decodedBaseColumns: Uint8Array|null}|null} nativeResult
 * @property {Array<{bytes: Uint8Array, hash: number}>} queryKeysRef
 */

/**
 * Read and planning phases can create separate views of the same immutable chunk.
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean}
 */
function sameLookupPayload(a, b) {
    return a.buffer === b.buffer && a.byteOffset === b.byteOffset && a.byteLength === b.byteLength;
}

/**
 * Parses an index whose complete byte payload has already passed its persisted
 * checksum. Structural validation remains strict, but recalculating every key
 * hash would duplicate the immediately preceding full-payload integrity pass.
 * @param {Uint8Array} bytes
 * @param {((bytes: Uint8Array, index: PersistedTermLookupIndex) => boolean)|null} [validateCompact=null]
 * @param {{chunk: Uint8Array, baseHash: number, derivedHash: number}|null} [writerEvidence=null] The retained writer range and both independently verified payload checksums.
 * @param {Array<{bytes: Uint8Array, hash: number}>|null} [exactQueryKeys=null] Optional exact query set for single-use exact lookup views.
 * @param {{compactMatchedRowsOnly?: boolean, expectedBaseHash?: number|null, baseChecksumFn?: ((bytes: Uint8Array) => number)|null, predecodedZstdKeyBytes?: Uint8Array|null, predecodedZstdBaseColumns?: Uint8Array|null, predecodedSortedFcBuckets?: Map<number, Uint8Array|DecodedSortedFcBucket>|null, sortedFcBucketMatchCache?: SortedFcBucketMatchCache|null, precomputedSortedFcColumns?: PrecomputedSortedFcColumns|null}|null} [exactOptions=null]
 * @returns {PersistedTermLookupIndex}
 * @throws {Error} If the persisted index is malformed.
 */
export function parseChecksummedPersistedTermLookupIndex(bytes, validateCompact = null, writerEvidence = null, exactQueryKeys = null, exactOptions = null) {
    const hasNativeWriterProof = writerEvidence !== null && hasPersistedTermLookupWriterProof(
        bytes,
        writerEvidence.chunk,
        writerEvidence.baseHash,
        writerEvidence.derivedHash,
    );
    return parsePersistedTermLookupIndexInternal(bytes, false, validateCompact, hasNativeWriterProof, exactQueryKeys, exactOptions);
}

/**
 * Builds a minimal PersistedTermLookupIndex shell for exact-only query paths
 * where derived lookup tables are omitted.
 * @param {{
 *   noReadings: boolean,
 *   exactOnlyMatches: Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>,
 *   exactMatchedRows?: Map<number, {expressionBytes: Uint8Array, readingBytes: Uint8Array|null, sequence: number|null}>|null,
 *   keyBytes?: Uint8Array,
 *   keyOffsets?: Uint32Array,
 *   expressionKeys?: Uint16Array,
 *   readingKeys?: Uint16Array,
 *   sequenceKeys?: Int32Array|Float64Array,
 *   sequenceRowKeys?: Uint16Array,
 *   uniformSequence?: number|null,
 * }} params
 * @returns {PersistedTermLookupIndex}
 */
function createExactOnlyPersistedTermLookupIndex({
    noReadings,
    exactOnlyMatches,
    exactMatchedRows = null,
    keyBytes = EMPTY_U8,
    keyOffsets = EMPTY_U32,
    expressionKeys = EMPTY_U16,
    readingKeys = EMPTY_U16,
    sequenceKeys = new Int32Array(0),
    sequenceRowKeys = EMPTY_U16,
    uniformSequence = null,
}) {
    return {
        keyBytes,
        keyOffsets,
        keyHeads: EMPTY_U16,
        keyNext: EMPTY_U16,
        expressionKeys,
        readingKeys,
        sequenceKeys,
        expressionPostingOffsets: EMPTY_U16,
        expressionPostingRows: EMPTY_U16,
        readingPostingOffsets: EMPTY_U16,
        readingPostingRows: EMPTY_U16,
        sequenceHeads: EMPTY_U16,
        sequenceNext: EMPTY_U16,
        sequencePostingOffsets: EMPTY_U16,
        sequencePostingRows: EMPTY_U16,
        sequenceRowKeys,
        uniformSequence,
        noReadings,
        keyOrder: null,
        keyReverseOrder: null,
        keyRadix: null,
        keyReverseRadix: null,
        forwardReady: false,
        reverseReady: false,
        exactOnlyMatches,
        exactMatchedRows,
    };
}

/**
 * Reverses in-place V9 base-column delta encoding for expression, reading,
 * sequence-row, and optional sequence-key columns.
 * @param {Uint16Array} expressionKeys
 * @param {Uint16Array|null} readingKeys
 * @param {Uint16Array|null} sequenceRowKeys
 * @param {Int32Array|null} sequenceKeys
 * @param {number} rowCount
 */
function undoV9BaseColumnDeltas(expressionKeys, readingKeys, sequenceRowKeys, sequenceKeys, rowCount) {
    for (let i = 1; i < rowCount; ++i) {
        expressionKeys[i] = (expressionKeys[i] + expressionKeys[i - 1]) & 0xffff;
    }
    if (readingKeys !== null) {
        let prev = 0;
        for (let i = 0; i < rowCount; ++i) {
            const v = readingKeys[i];
            if (v !== U16_NULL) {
                let next = prev + v;
                if (next >= U16_NULL) { next -= U16_NULL; }
                prev = next;
                readingKeys[i] = prev;
            }
        }
    }
    if (sequenceRowKeys !== null) {
        for (let i = 1; i < rowCount; ++i) {
            sequenceRowKeys[i] = (sequenceRowKeys[i] + sequenceRowKeys[i - 1]) & 0xffff;
        }
    }
    if (sequenceKeys !== null) {
        let acc = 0;
        for (let k = 0; k < sequenceKeys.length; ++k) {
            acc = (acc + sequenceKeys[k]) | 0;
            sequenceKeys[k] = acc;
        }
    }
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} validateKeyHashBuckets
 * @param {((bytes: Uint8Array, index: PersistedTermLookupIndex) => boolean)|null} [validateCompact=null]
 * @param {boolean} [hasNativeWriterProof=false]
 * @param {Array<{bytes: Uint8Array, hash: number}>|null} [exactQueryKeys=null]
 * @param {{compactMatchedRowsOnly?: boolean, expectedBaseHash?: number|null, baseChecksumFn?: ((bytes: Uint8Array) => number)|null, predecodedZstdKeyBytes?: Uint8Array|null, predecodedZstdBaseColumns?: Uint8Array|null, predecodedSortedFcBuckets?: Map<number, Uint8Array|DecodedSortedFcBucket>|null, sortedFcBucketMatchCache?: SortedFcBucketMatchCache|null, precomputedSortedFcColumns?: PrecomputedSortedFcColumns|null}|null} [exactOptions=null]
 * @returns {PersistedTermLookupIndex}
 * @throws {Error} If the persisted index is malformed.
 */
function parsePersistedTermLookupIndexInternal(bytes, validateKeyHashBuckets, validateCompact = null, hasNativeWriterProof = false, exactQueryKeys = null, exactOptions = null) {
    if (bytes.byteLength < (CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES) || (bytes.byteOffset & 3) !== 0) {
        throw new Error('Invalid persisted term lookup index header');
    }
    const containerHeader = new Uint32Array(bytes.buffer, bytes.byteOffset, CONTAINER_HEADER_U32_COUNT);
    const formatVersion = containerHeader[1];
    const baseLength = containerHeader[2];
    const derivedLength = containerHeader[3];
    if (
        containerHeader[0] !== CONTAINER_MAGIC ||
        !isSupportedIndexFormat(formatVersion) ||
        baseLength < BASE_HEADER_BYTES ||
        (baseLength & 3) !== 0 ||
        (derivedLength & 3) !== 0 ||
        (derivedLength !== 0 && derivedLength < DERIVED_HEADER_BYTES) ||
        CONTAINER_HEADER_BYTES + baseLength + derivedLength !== bytes.byteLength
    ) {
        throw new Error('Invalid persisted term lookup index container');
    }
    const baseOffset = CONTAINER_HEADER_BYTES;
    const derivedOffset = baseOffset + baseLength;
    const baseHeader = new Uint32Array(bytes.buffer, bytes.byteOffset + baseOffset, BASE_HEADER_U32_COUNT);
    const rowCount = baseHeader[0];
    const keyCount = baseHeader[1];
    const keyBytesLength = baseHeader[2];
    const sequenceKeyCount = baseHeader[4];
    const readingPostingCount = baseHeader[5];
    const v9Flags = formatVersion === COMPACT_V9_INDEX_FORMAT_VERSION ? baseHeader[6] : 0;
    const useUniformSequence = (v9Flags & V9_FLAG_UNIFORM_SEQUENCE) !== 0;
    const noReadings = (v9Flags & V9_FLAG_NO_READINGS) !== 0;
    const useU8KeyLengths = (v9Flags & V9_FLAG_U8_KEY_LENGTHS) !== 0;
    const useLz4Keys = (v9Flags & V9_FLAG_LZ4_KEYS) !== 0;
    const useZstdKeys = (v9Flags & V9_FLAG_ZSTD_KEYS) !== 0;
    const useSortedFcKeys = (v9Flags & V9_FLAG_SORTED_FC_KEYS) !== 0;
    const useCompactKanaKeys = (v9Flags & V9_FLAG_COMPACT_KANA_KEYS) !== 0;
    const useCompressedKeys = useLz4Keys || useZstdKeys;
    const omitDerived = (v9Flags & V9_FLAG_OMIT_DERIVED) !== 0;
    const useLz4BaseColumns = (v9Flags & V9_FLAG_LZ4_BASE_COLUMNS) !== 0;
    const useZstdBaseColumns = (v9Flags & V9_FLAG_ZSTD_BASE_COLUMNS) !== 0;
    const deltaSequenceKeys = (v9Flags & V9_FLAG_DELTA_SEQUENCE_KEYS) !== 0;
    const deltaPlanes = (v9Flags & V9_FLAG_DELTA_PLANES) !== 0;
    const useCompressedBaseColumns = useLz4BaseColumns || useZstdBaseColumns;
    const storedKeyBytesLength = useCompressedKeys ? baseHeader[7] : keyBytesLength;
    if (omitDerived !== (derivedLength === 0)) {
        throw new Error('Invalid persisted term lookup index dimensions');
    }
    const derivedHeader = omitDerived ? null : new Uint32Array(bytes.buffer, bytes.byteOffset + derivedOffset, DERIVED_HEADER_U32_COUNT);
    const derivedKeySlotCount = derivedHeader === null ? 0 : derivedHeader[2];
    const derivedSequenceSlotCount = derivedHeader === null ? 0 : derivedHeader[3];
    const derivedSequencePostingCount = derivedHeader === null ? 0 : derivedHeader[6];
    if (
        rowCount === 0 ||
        rowCount >= U16_NULL ||
        keyCount === 0 ||
        keyCount >= U16_NULL ||
        readingPostingCount > rowCount ||
        sequenceKeyCount >= U16_NULL ||
        baseHeader[3] !== formatVersion ||
        (formatVersion === COMPACT_V9_INDEX_FORMAT_VERSION && (v9Flags === 0 || (v9Flags & ~V9_VALID_FLAGS_MASK) !== 0)) ||
        (useUniformSequence && sequenceKeyCount > 1) ||
        (noReadings && readingPostingCount !== 0) ||
        (useLz4Keys && useZstdKeys) ||
        (useCompactKanaKeys && !useZstdKeys) ||
        (useLz4BaseColumns && useZstdBaseColumns) ||
        (useSortedFcKeys && (!omitDerived || !useZstdKeys || !useZstdBaseColumns || useLz4Keys || useLz4BaseColumns)) ||
        (deltaSequenceKeys && (!useCompressedBaseColumns || useUniformSequence)) ||
        (deltaPlanes && (!deltaSequenceKeys || !useZstdBaseColumns)) ||
        (useCompressedKeys && (storedKeyBytesLength === 0 || storedKeyBytesLength >= keyBytesLength)) ||
        (!useCompressedKeys && formatVersion === COMPACT_V9_INDEX_FORMAT_VERSION && baseHeader[7] !== 0) ||
        (useCompressedBaseColumns && !omitDerived) ||
        (omitDerived !== (derivedLength === 0)) ||
        (derivedHeader !== null && (
            derivedSequencePostingCount > rowCount ||
            sequenceKeyCount > derivedSequencePostingCount ||
            derivedHeader[0] !== rowCount ||
            derivedHeader[1] !== keyCount ||
            derivedHeader[4] !== readingPostingCount ||
            derivedHeader[5] !== sequenceKeyCount ||
            derivedHeader[7] !== formatVersion ||
            !isPowerOfTwo(derivedKeySlotCount) ||
            !isPowerOfTwo(derivedSequenceSlotCount) ||
            (useUniformSequence && (derivedSequenceSlotCount !== 1 || derivedSequencePostingCount !== (sequenceKeyCount === 0 ? 0 : rowCount)))
        ))
    ) {
        throw new Error('Invalid persisted term lookup index dimensions');
    }
    const alignedKeyBytesLength = align4(storedKeyBytesLength);
    const baseRowColumns = 1 + (noReadings ? 0 : 1) + (useUniformSequence ? 0 : 1);
    const keyLengthsBytes = useSortedFcKeys ? 0 : (useU8KeyLengths ? align4(keyCount) : (keyCount * 2));
    const baseU16BytesLength = align4(keyLengthsBytes + (rowCount * baseRowColumns * 2));
    const colsStartRelative = BASE_HEADER_BYTES + alignedKeyBytesLength;
    const sequenceKeysRelativeOffset = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
        align8(colsStartRelative + baseU16BytesLength) :
        colsStartRelative + baseU16BytesLength;
    const sequenceKeyBytes = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ? 8 : 4;
    const rawColsByteLength = (sequenceKeysRelativeOffset - colsStartRelative) + (sequenceKeyCount * sequenceKeyBytes);
    /** @type {Uint8Array|null} */
    let compressedBaseColumns = null;
    if (useCompressedBaseColumns) {
        if (colsStartRelative + 4 > baseLength) {
            throw new Error('Invalid persisted term lookup base length');
        }
        const compressedColsLength = new DataView(bytes.buffer, bytes.byteOffset + baseOffset + colsStartRelative, 4).getUint32(0, true);
        if (
            compressedColsLength === 0 ||
            compressedColsLength >= rawColsByteLength ||
            baseLength !== colsStartRelative + 4 + align4(compressedColsLength)
        ) {
            throw new Error('Invalid persisted term lookup base length');
        }
        compressedBaseColumns = bytes.subarray(
            baseOffset + colsStartRelative + 4,
            baseOffset + colsStartRelative + 4 + compressedColsLength,
        );
    } else if (baseLength !== sequenceKeysRelativeOffset + (sequenceKeyCount * sequenceKeyBytes)) {
        throw new Error('Invalid persisted term lookup base length');
    }
    const storedKeyBytes = bytes.subarray(baseOffset + BASE_HEADER_BYTES, baseOffset + BASE_HEADER_BYTES + storedKeyBytesLength);
    /**
     * @param {Uint8Array} colsBuf
     * @returns {{keyLengths: Uint8Array|Uint16Array, expressionKeys: Uint16Array, readingKeys: Uint16Array, sequenceRowKeys: Uint16Array, sequenceKeys: Int32Array|Float64Array, uniformSequence: number|null}}
     */
    const sliceBaseColumns = (colsBuf) => {
        let c = 0;
        /**
         * @param {number} len
         * @returns {Uint16Array}
         */
        const takeU16 = (len) => {
            const v = new Uint16Array(colsBuf.buffer, colsBuf.byteOffset + c, len);
            c += len * 2;
            return v;
        };
        const kl = useSortedFcKeys ?
            EMPTY_U8 :
            (useU8KeyLengths ?
                new Uint8Array(colsBuf.buffer, colsBuf.byteOffset + c, keyCount) :
                takeU16(keyCount));
        if (!useSortedFcKeys && useU8KeyLengths) { c += align4(keyCount); }
        const ek = takeU16(rowCount);
        const rk = noReadings ? EMPTY_U16 : takeU16(rowCount);
        const srk = useUniformSequence ? EMPTY_U16 : takeU16(rowCount);
        c = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
            (sequenceKeysRelativeOffset - colsStartRelative) :
            align4(c);
        const sk = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
            readFloat64Values(colsBuf.buffer, colsBuf.byteOffset + c, sequenceKeyCount) :
            new Int32Array(colsBuf.buffer, colsBuf.byteOffset + c, sequenceKeyCount);
        const us = useUniformSequence ? (sequenceKeyCount === 0 ? -1 : sk[0]) : null;
        return {keyLengths: kl, expressionKeys: ek, readingKeys: rk, sequenceRowKeys: srk, sequenceKeys: sk, uniformSequence: us};
    };
    const compactMatchedRowsOnly = exactOptions?.compactMatchedRowsOnly === true;
    const expectedBaseHash = typeof exactOptions?.expectedBaseHash === 'number' ? exactOptions.expectedBaseHash : null;
    const baseChecksumFn = typeof exactOptions?.baseChecksumFn === 'function' ? exactOptions.baseChecksumFn : null;
    const baseSection = bytes.subarray(baseOffset, baseOffset + baseLength);
    let baseChecksumVerified = expectedBaseHash === null;
    const ensureBaseChecksumVerified = () => {
        if (baseChecksumVerified) { return; }
        if (baseChecksumFn === null || baseChecksumFn(baseSection) !== expectedBaseHash) {
            throw new Error('Lookup index authoritative base checksum failed');
        }
        baseChecksumVerified = true;
    };
    // Predecode workers return the Zstd output before expanding compact kana.
    const predecodedKeyBytes = exactOptions?.predecodedZstdKeyBytes;
    let decodedZstdKeyBytes = (
        !useCompactKanaKeys &&
        predecodedKeyBytes instanceof Uint8Array &&
        predecodedKeyBytes.byteLength === keyBytesLength
    ) ?
        predecodedKeyBytes :
        null;
    let compactKanaKeyBytes = (
        useCompactKanaKeys &&
        !useSortedFcKeys &&
        predecodedKeyBytes instanceof Uint8Array &&
        predecodedKeyBytes.byteLength > 0 &&
        predecodedKeyBytes.byteLength <= keyBytesLength
    ) ?
        predecodedKeyBytes :
        null;
    const getNativeKeyBytes = () => {
        if (!useZstdKeys) { return storedKeyBytes; }
        decodedZstdKeyBytes ??= compactKanaKeyBytes === null ?
            decodeCompressedLookupKeys(storedKeyBytes, keyBytesLength, true, useCompactKanaKeys) :
            decodeCompactKanaLookupKeys(compactKanaKeyBytes, keyBytesLength);
        return decodedZstdKeyBytes;
    };
    if (useSortedFcKeys && exactQueryKeys !== null && compressedBaseColumns !== null) {
        ensureBaseChecksumVerified();
        const predecodedBaseColumns = (
            exactOptions?.predecodedZstdBaseColumns instanceof Uint8Array &&
            exactOptions.predecodedZstdBaseColumns.byteLength === rawColsByteLength
        ) ?
            exactOptions.predecodedZstdBaseColumns :
            null;
        const sortedExact = querySortedFcBaseExact({
            payload: bytes,
            storedKeyBytes,
            keyCount,
            keyBytesLength,
            useU8KeyLengths,
            useCompactKanaKeys,
            compressedBaseColumns,
            rawColsByteLength,
            rowCount,
            readingPostingCount,
            noReadings,
            sequenceKeyCount,
            useUniformSequence,
            deltaSequenceKeys,
            deltaPlanes,
            exactQueryKeys,
            skipRowValidation: hasNativeWriterProof,
            compactMatchedRowsOnly: true,
            sliceBaseColumns,
            predecodedBaseColumns,
            predecodedBuckets: exactOptions?.predecodedSortedFcBuckets ?? null,
            bucketMatchCache: exactOptions?.sortedFcBucketMatchCache ?? null,
            precomputedSortedFcColumns: exactOptions?.precomputedSortedFcColumns ?? null,
        });
        return createExactOnlyPersistedTermLookupIndex({
            noReadings,
            exactOnlyMatches: sortedExact.exactOnlyMatches,
            exactMatchedRows: sortedExact.exactMatchedRows,
        });
    }
    /** @type {Uint8Array|null} */
    let decodedZstdBaseColumns = (
        exactOptions?.predecodedZstdBaseColumns instanceof Uint8Array &&
        exactOptions.predecodedZstdBaseColumns.byteLength === rawColsByteLength
    ) ?
        exactOptions.predecodedZstdBaseColumns :
        null;
    if (!useSortedFcKeys && omitDerived && exactQueryKeys !== null && useCompressedBaseColumns && compressedBaseColumns !== null && typeof nativeLookupAccelerators?.queryBaseExact === 'function') {
        const canFuseBaseChecksum = !baseChecksumVerified && !useZstdKeys && !useZstdBaseColumns;
        if (!canFuseBaseChecksum) { ensureBaseChecksumVerified(); }
        /** @type {Uint8Array|null} */
        let nativeCompactKanaKeys = null;
        if (
            useZstdKeys &&
            useCompactKanaKeys &&
            useZstdBaseColumns &&
            !useLz4Keys &&
            hasNativeWriterProof &&
            exactQueryKeys.length <= 64 &&
            decodedZstdKeyBytes === null
        ) {
            const rawCompactKanaBytes = compactKanaKeyBytes ?? decompressTermContentZstd(storedKeyBytes, null, {maxOutputSize: keyBytesLength});
            if (rawCompactKanaBytes.byteLength === 0 || rawCompactKanaBytes.byteLength > keyBytesLength) {
                throw new Error('Invalid Zstd lookup key block');
            }
            /** @type {Array<{bytes: Uint8Array, hash: number}>} */
            const compactQueryKeys = [];
            for (let q = 0; q < exactQueryKeys.length; ++q) {
                const enc = encodeCompactKanaUtf8(exactQueryKeys[q].bytes);
                if (enc !== null) {
                    compactQueryKeys.push({bytes: enc, hash: exactQueryKeys[q].hash});
                }
            }
            if (!anyExactQueryKeyBytesPresent(rawCompactKanaBytes, compactQueryKeys, true)) {
                return createExactOnlyPersistedTermLookupIndex({
                    noReadings,
                    exactOnlyMatches: [],
                });
            }
            compactKanaKeyBytes = rawCompactKanaBytes;
            // Exact row queries only copy out matched keys, so expand into the
            // query's WASM scratch. Its canonical-byte miss check still runs there.
            nativeCompactKanaKeys = compactMatchedRowsOnly ? rawCompactKanaBytes : null;
        }
        const nativeKeyBytes = nativeCompactKanaKeys ?? getNativeKeyBytes();
        if (
            nativeCompactKanaKeys === null &&
            useZstdBaseColumns &&
            !useLz4Keys &&
            hasNativeWriterProof &&
            exactQueryKeys.length <= 64 &&
            !anyExactQueryKeyBytesPresent(nativeKeyBytes, exactQueryKeys)
        ) {
            return createExactOnlyPersistedTermLookupIndex({
                noReadings,
                exactOnlyMatches: [],
            });
        }
        const nativeBaseColumns = useZstdBaseColumns ?
            (decodedZstdBaseColumns ??= decodeCompressedLookupKeys(compressedBaseColumns, rawColsByteLength, true)) :
            compressedBaseColumns;
        const nativeExact = nativeLookupAccelerators.queryBaseExact({
            storedKeyBytes: nativeKeyBytes,
            keyBytesLength,
            useLz4Keys,
            useCompactKanaKeys: nativeCompactKanaKeys !== null,
            compressedBaseColumns: nativeBaseColumns,
            rawDeltaBaseColumns: useZstdBaseColumns,
            deltaPlanes,
            rawBaseColumnsLength: rawColsByteLength,
            keyLengthsBytes,
            keyLengths: EMPTY_U8,
            useU8KeyLengths,
            keyCount,
            expressionKeys: EMPTY_U16,
            rowCount,
            readingKeys: EMPTY_U16,
            readingPostingCount,
            noReadings,
            sequenceKeys: new Int32Array(0),
            sequenceKeyCount,
            sequenceRowKeys: EMPTY_U16,
            useUniformSequence,
            deltaSequenceKeys,
            exactQueryKeys,
            skipRowValidation: hasNativeWriterProof,
            ...(canFuseBaseChecksum ?
                {
                    baseSection,
                    baseSectionKeysOffset: BASE_HEADER_BYTES,
                    baseSectionCompColsOffset: colsStartRelative + 4,
                    expectedBaseHash,
                } :
                {}),
            compactMatchedRowsOnly,
        });
        if (nativeExact?.baseChecksumMismatch === true) {
            throw new Error('Lookup index authoritative base checksum failed');
        }
        if (nativeExact !== null && canFuseBaseChecksum) {
            baseChecksumVerified = true;
        }
        if (nativeExact !== null && (!nativeExact.hasMatch || nativeExact.decodedBaseColumns instanceof Uint8Array || nativeExact.exactMatchedRows instanceof Map)) {
            const cols = nativeExact.decodedBaseColumns instanceof Uint8Array ?
                sliceBaseColumns(nativeExact.decodedBaseColumns) :
                null;
            return createExactOnlyPersistedTermLookupIndex({
                noReadings,
                exactOnlyMatches: nativeExact.exactOnlyMatches,
                exactMatchedRows: nativeExact.exactMatchedRows ?? null,
                keyBytes: nativeExact.hasMatch ? nativeExact.keyBytes : EMPTY_U8,
                keyOffsets: nativeExact.keyOffsets,
                expressionKeys: cols === null ? EMPTY_U16 : cols.expressionKeys,
                readingKeys: cols === null ? EMPTY_U16 : cols.readingKeys,
                sequenceKeys: cols === null ? new Int32Array(0) : cols.sequenceKeys,
                sequenceRowKeys: cols === null ? EMPTY_U16 : cols.sequenceRowKeys,
                uniformSequence: cols === null ? null : cols.uniformSequence,
            });
        }
    }
    ensureBaseChecksumVerified();
    const colsBuf = compressedBaseColumns !== null ?
        decodeV9BaseColumns(
            decodedZstdBaseColumns ?? compressedBaseColumns,
            rawColsByteLength,
            keyLengthsBytes,
            rowCount,
            noReadings,
            useUniformSequence,
            useZstdBaseColumns,
            decodedZstdBaseColumns !== null,
            deltaSequenceKeys,
            deltaPlanes,
        ) :
        bytes.subarray(baseOffset + colsStartRelative, baseOffset + baseLength);
    const {keyLengths, expressionKeys, readingKeys, sequenceRowKeys, sequenceKeys, uniformSequence} = sliceBaseColumns(colsBuf);
    if (omitDerived) {
        if (exactQueryKeys !== null) {
            const nativeExact = (
                sequenceKeys instanceof Int32Array &&
                typeof nativeLookupAccelerators?.queryBaseExact === 'function'
            ) ?
                nativeLookupAccelerators.queryBaseExact({
                    storedKeyBytes: getNativeKeyBytes(),
                    keyBytesLength,
                    useLz4Keys,
                    keyLengths,
                    useU8KeyLengths,
                    keyCount,
                    expressionKeys,
                    rowCount,
                    readingKeys,
                    readingPostingCount,
                    noReadings,
                    sequenceKeys,
                    sequenceKeyCount,
                    sequenceRowKeys,
                    useUniformSequence,
                    exactQueryKeys,
                    skipRowValidation: hasNativeWriterProof,
                    compactMatchedRowsOnly,
                }) :
                null;
            if (nativeExact !== null) {
                return createExactOnlyPersistedTermLookupIndex({
                    noReadings,
                    exactOnlyMatches: nativeExact.exactOnlyMatches,
                    exactMatchedRows: nativeExact.exactMatchedRows ?? null,
                    keyBytes: nativeExact.hasMatch ? nativeExact.keyBytes : EMPTY_U8,
                    keyOffsets: nativeExact.keyOffsets,
                    expressionKeys,
                    readingKeys,
                    sequenceKeys,
                    sequenceRowKeys,
                    uniformSequence,
                });
            }
            const keyBytes = useZstdKeys ? getNativeKeyBytes() : (useLz4Keys ? decodeLz4LookupKeys(storedKeyBytes, keyBytesLength) : storedKeyBytes);
            const exact = queryBaseExactJs(
                keyBytes,
                keyLengths,
                keyCount,
                expressionKeys,
                rowCount,
                readingKeys,
                readingPostingCount,
                noReadings,
                sequenceKeys,
                sequenceKeyCount,
                sequenceRowKeys,
                useUniformSequence,
                exactQueryKeys,
                hasNativeWriterProof,
            );
            return createExactOnlyPersistedTermLookupIndex({
                noReadings,
                exactOnlyMatches: exact.exactOnlyMatches,
                keyBytes: exact.hasMatch ? keyBytes : EMPTY_U8,
                keyOffsets: exact.keyOffsets,
                expressionKeys,
                readingKeys,
                sequenceKeys,
                sequenceRowKeys,
                uniformSequence,
            });
        }
        const decodedSortedFcFull = useSortedFcKeys ?
            decodeAllSortedFcBuckets(storedKeyBytes, keyCount, keyBytesLength, useU8KeyLengths, useCompactKanaKeys) :
            null;
        let keyBytes;
        if (decodedSortedFcFull !== null) {
            keyBytes = decodedSortedFcFull.keyBytes;
        } else if (useZstdKeys) {
            keyBytes = getNativeKeyBytes();
        } else if (useLz4Keys) {
            keyBytes = decodeLz4LookupKeys(storedKeyBytes, keyBytesLength);
        } else {
            keyBytes = storedKeyBytes;
        }
        const effectiveKeyLengths = decodedSortedFcFull !== null ? decodedSortedFcFull.keyLengths : keyLengths;
        const keySlotCount = getHashSlotCount(keyCount);
        const sequenceSlotCount = useUniformSequence ? 1 : getHashSlotCount(sequenceKeyCount);
        const nativeDerived = (
            sequenceKeys instanceof Int32Array &&
            typeof nativeLookupAccelerators?.buildDerived === 'function'
        ) ?
            nativeLookupAccelerators.buildDerived({
                keyBytes,
                keyLengths: effectiveKeyLengths,
                useU8KeyLengths,
                keyCount,
                expressionKeys,
                rowCount,
                readingKeys,
                readingPostingCount,
                noReadings,
                sequenceKeys,
                sequenceKeyCount,
                sequenceRowKeys,
                useUniformSequence,
                keySlotCount,
                sequenceSlotCount,
            }) :
            null;
        const built = nativeDerived ?? buildDerivedFromBaseJs(
            keyBytes,
            effectiveKeyLengths,
            keyCount,
            expressionKeys,
            rowCount,
            readingKeys,
            readingPostingCount,
            noReadings,
            sequenceKeys,
            sequenceKeyCount,
            sequenceRowKeys,
            useUniformSequence,
            keySlotCount,
            sequenceSlotCount,
        );
        return {
            keyBytes,
            keyOffsets: built.keyOffsets,
            keyHeads: built.keyHeads,
            keyNext: built.keyNext,
            expressionKeys,
            readingKeys,
            sequenceKeys,
            expressionPostingOffsets: built.expressionPostingOffsets,
            expressionPostingRows: built.expressionPostingRows,
            readingPostingOffsets: built.readingPostingOffsets,
            readingPostingRows: built.readingPostingRows,
            sequenceHeads: built.sequenceHeads,
            sequenceNext: built.sequenceNext,
            sequencePostingOffsets: built.sequencePostingOffsets,
            sequencePostingRows: built.sequencePostingRows,
            sequenceRowKeys,
            uniformSequence,
            noReadings,
            keyOrder: null,
            keyReverseOrder: null,
            keyRadix: null,
            keyReverseRadix: null,
            forwardReady: false,
            reverseReady: false,
        };
    }
    const keySlotCount = derivedKeySlotCount;
    const sequenceSlotCount = derivedSequenceSlotCount;
    const sequencePostingCount = derivedSequencePostingCount;
    const derivedU16Count =
        keySlotCount +
        keyCount +
        (keyCount + 1) +
        rowCount +
        (noReadings ? 0 : ((keyCount + 1) + readingPostingCount)) +
        (useUniformSequence ?
            0 :
            (sequenceSlotCount + sequenceKeyCount + (sequenceKeyCount + 1) + sequencePostingCount));
    if (derivedLength !== DERIVED_HEADER_BYTES + align4(derivedU16Count * 2)) {
        throw new Error('Invalid persisted term lookup derived length');
    }
    const keyBytes = useZstdKeys ? getNativeKeyBytes() : (useLz4Keys ? decodeLz4LookupKeys(storedKeyBytes, keyBytesLength) : storedKeyBytes);
    const keyOffsets = reconstructKeyOffsets(keyLengths, keyBytesLength);
    let cursor = derivedOffset + DERIVED_HEADER_BYTES;
    /**
     * @param {number} length
     * @returns {Uint16Array}
     */
    const takeCompact = (length) => {
        const value = new Uint16Array(bytes.buffer, bytes.byteOffset + cursor, length);
        cursor += length * 2;
        return value;
    };
    const keyHeads = takeCompact(keySlotCount);
    const keyNext = takeCompact(keyCount);
    const expressionPostingOffsets = takeCompact(keyCount + 1);
    const expressionPostingRows = takeCompact(rowCount);
    const readingPostingOffsets = noReadings ? EMPTY_U16 : takeCompact(keyCount + 1);
    const readingPostingRows = noReadings ? EMPTY_U16 : takeCompact(readingPostingCount);
    const sequenceHeads = useUniformSequence ? EMPTY_U16 : takeCompact(sequenceSlotCount);
    const sequenceNext = useUniformSequence ? EMPTY_U16 : takeCompact(sequenceKeyCount);
    const sequencePostingOffsets = useUniformSequence ? EMPTY_U16 : takeCompact(sequenceKeyCount + 1);
    const sequencePostingRows = useUniformSequence ? EMPTY_U16 : takeCompact(sequencePostingCount);
    const index = {
        keyBytes,
        keyOffsets,
        keyHeads,
        keyNext,
        expressionKeys,
        readingKeys,
        sequenceKeys,
        expressionPostingOffsets,
        expressionPostingRows,
        readingPostingOffsets,
        readingPostingRows,
        sequenceHeads,
        sequenceNext,
        sequencePostingOffsets,
        sequencePostingRows,
        sequenceRowKeys,
        uniformSequence,
        noReadings,
        keyOrder: null,
        keyReverseOrder: null,
        keyRadix: null,
        keyReverseRadix: null,
        forwardReady: false,
        reverseReady: false,
    };
    if (
        (!hasNativeWriterProof || (formatVersion !== COMPACT_INDEX_FORMAT_VERSION && formatVersion !== COMPACT_V9_INDEX_FORMAT_VERSION)) &&
        (validateCompact === null || !validateCompact(bytes, index))
    ) {
        validateIndex(index, validateKeyHashBuckets);
    }
    return index;
}

/**
 * @param {PersistedTermLookupIndex} index
 * @param {Uint8Array} query
 * @param {'expression'|'reading'} field
 * @param {number} [queryHash]
 * @returns {number[]}
 */
export function findExactRows(index, query, field, queryHash = hashBytes(query)) {
    if (index.exactOnlyMatches !== null && typeof index.exactOnlyMatches !== 'undefined') {
        for (let i = 0; i < index.exactOnlyMatches.length; ++i) {
            const entry = index.exactOnlyMatches[i];
            if (entry.hash === queryHash && entry.bytes.byteLength === query.byteLength) {
                let eq = true;
                for (let b = 0; b < query.byteLength; ++b) {
                    if (entry.bytes[b] !== query[b]) {
                        eq = false;
                        break;
                    }
                }
                if (eq) {
                    return field === 'reading' ? [...entry.readingRows] : [...entry.expressionRows];
                }
            }
        }
        return [];
    }
    const key = findKey(index, query, queryHash);
    if (key < 0) { return []; }
    return getPostingRows(index, key, field);
}

/**
 * Returns the chunk-local key ID for an exact byte match, or -1 on a miss.
 * Key IDs can be compared with validated per-row expression/reading columns.
 * @param {PersistedTermLookupIndex} index
 * @param {Uint8Array} query
 * @param {number} [queryHash]
 * @returns {number}
 */
export function findExactKey(index, query, queryHash = hashBytes(query)) {
    return findKey(index, query, queryHash);
}

/**
 * Probes the key table of a complete, writer-owned index payload without reading
 * postings or validating file snapshots. Never use this to route persisted input.
 * @param {Uint8Array} bytes
 * @param {Array<{bytes: Uint8Array, hash: number}>} queries
 * @param {Uint32Array} keyOffsetScratch
 * @returns {boolean}
 * @throws {Error} If the encoded key layout is invalid.
 */
export function ownedTermLookupIndexHasAnyKey(bytes, queries, keyOffsetScratch) {
    const {base, derived} = splitPersistedTermLookupIndex(bytes);
    if (derived.byteLength < DERIVED_HEADER_BYTES) {
        throw new Error('Invalid owned term lookup key table');
    }
    const baseHeader = new Uint32Array(base.buffer, base.byteOffset, BASE_HEADER_U32_COUNT);
    const derivedHeader = new Uint32Array(derived.buffer, derived.byteOffset, DERIVED_HEADER_U32_COUNT);
    const keyCount = baseHeader[1];
    const keyBytesLength = baseHeader[2];
    const formatVersion = baseHeader[3];
    const v9Flags = formatVersion === COMPACT_V9_INDEX_FORMAT_VERSION ? baseHeader[6] : 0;
    const useU8KeyLengths = (v9Flags & V9_FLAG_U8_KEY_LENGTHS) !== 0;
    const useLz4Keys = (v9Flags & V9_FLAG_LZ4_KEYS) !== 0;
    const useZstdKeys = (v9Flags & V9_FLAG_ZSTD_KEYS) !== 0;
    const useCompactKanaKeys = (v9Flags & V9_FLAG_COMPACT_KANA_KEYS) !== 0;
    const useCompressedKeys = useLz4Keys || useZstdKeys;
    const storedKeyBytesLength = useCompressedKeys ? baseHeader[7] : keyBytesLength;
    const keySlotCount = derivedHeader[2];
    const lengthsStart = BASE_HEADER_BYTES + align4(storedKeyBytesLength);
    const lengthsBytes = useU8KeyLengths ? align4(keyCount) : (keyCount * 2);
    if (
        keyCount === 0 || keyCount >= U16_NULL || derivedHeader[1] !== keyCount ||
        !isPowerOfTwo(keySlotCount) || lengthsStart + lengthsBytes > base.byteLength ||
        (useLz4Keys && useZstdKeys) ||
        (useCompactKanaKeys && !useZstdKeys) ||
        (useCompressedKeys && (storedKeyBytesLength === 0 || storedKeyBytesLength >= keyBytesLength)) ||
        DERIVED_HEADER_BYTES + (keySlotCount + keyCount) * 2 > derived.byteLength
    ) {
        throw new Error('Invalid owned term lookup key table');
    }
    const keyHeads = new Uint16Array(derived.buffer, derived.byteOffset + DERIVED_HEADER_BYTES, keySlotCount);
    const slotMask = keySlotCount - 1;
    const keyNext = new Uint16Array(derived.buffer, keyHeads.byteOffset + keyHeads.byteLength, keyCount);
    const keyLengths = useU8KeyLengths ?
        new Uint8Array(base.buffer, base.byteOffset + lengthsStart, keyCount) :
        new Uint16Array(base.buffer, base.byteOffset + lengthsStart, keyCount);
    // Filter each short hash bucket (~4 keys) by length before summing keyLengths,
    // avoiding a full keyCount offset scan on chunks with no same-length candidate.
    /** @type {number[]} */
    const candidateKeys = [];
    /** @type {Uint8Array[]} */
    const candidateQueries = [];
    let maxCandidateKey = -1;
    for (let q = 0; q < queries.length; ++q) {
        const {bytes: query, hash} = queries[q];
        const queryLength = query.length;
        if (queryLength === 0) { continue; }
        let key = keyHeads[hash & slotMask];
        let steps = 0;
        while (key !== U16_NULL) {
            if (key >= keyCount || ++steps > keyCount) {
                throw new Error('Invalid owned term lookup key chain');
            }
            if (keyLengths[key] === queryLength) {
                candidateKeys.push(key);
                candidateQueries.push(query);
                if (key > maxCandidateKey) { maxCandidateKey = key; }
            }
            key = keyNext[key];
        }
    }
    if (maxCandidateKey < 0) { return false; }
    const storedKeyBytes = base.subarray(BASE_HEADER_BYTES, BASE_HEADER_BYTES + storedKeyBytesLength);
    const keyBytes = useCompressedKeys ? decodeCompressedLookupKeys(storedKeyBytes, keyBytesLength, useZstdKeys, useCompactKanaKeys) : storedKeyBytes;
    let offset = 0;
    for (let k = 0; k <= maxCandidateKey; ++k) {
        keyOffsetScratch[k] = offset;
        const length = keyLengths[k];
        if (length === 0 || offset + length > keyBytesLength) {
            throw new Error('Invalid owned term lookup key length');
        }
        offset += length;
    }
    for (let c = 0; c < candidateKeys.length; ++c) {
        const start = keyOffsetScratch[candidateKeys[c]];
        const query = candidateQueries[c];
        const length = query.length;
        let equal = true;
        for (let i = 0; i < length; ++i) {
            if (keyBytes[start + i] !== query[i]) {
                equal = false;
                break;
            }
        }
        if (equal) { return true; }
    }
    return false;
}

/**
 * Appends both exact-match posting lists after a single key hash-table probe.
 * @param {PersistedTermLookupIndex} index
 * @param {Uint8Array} query
 * @param {number[]} expressionRows
 * @param {number[]} readingRows
 * @param {number} [rowOffset=0]
 * @param {number} [queryHash]
 */
export function appendExactRowMatches(
    index,
    query,
    expressionRows,
    readingRows,
    rowOffset = 0,
    queryHash = hashBytes(query),
) {
    if (index.exactOnlyMatches !== null && typeof index.exactOnlyMatches !== 'undefined') {
        for (let i = 0; i < index.exactOnlyMatches.length; ++i) {
            const entry = index.exactOnlyMatches[i];
            if (entry.hash === queryHash && entry.bytes.byteLength === query.byteLength) {
                let eq = true;
                for (let b = 0; b < query.byteLength; ++b) {
                    if (entry.bytes[b] !== query[b]) {
                        eq = false;
                        break;
                    }
                }
                if (eq) {
                    for (let r = 0; r < entry.expressionRows.length; ++r) {
                        expressionRows.push(rowOffset + entry.expressionRows[r]);
                    }
                    for (let r = 0; r < entry.readingRows.length; ++r) {
                        readingRows.push(rowOffset + entry.readingRows[r]);
                    }
                    return;
                }
            }
        }
        return;
    }
    const key = findKey(index, query, queryHash);
    if (key < 0) { return; }
    appendPostingRows(index, key, 'expression', expressionRows, rowOffset);
    appendPostingRows(index, key, 'reading', readingRows, rowOffset);
}

/**
 * Re-queries an already-decoded exact-lookup chunk without re-reading OPFS,
 * re-checksumming, or re-decompressing its keyBytes/baseColumns.
 * @param {PersistedTermLookupIndex} decoded
 * @param {Array<{bytes: Uint8Array, hash: number}>} exactQueryKeys
 * @returns {PersistedTermLookupIndex}
 */
export function queryDecodedExactLookupIndex(decoded, exactQueryKeys) {
    const {keyBytes, keyOffsets, expressionKeys, readingKeys, noReadings} = decoded;
    const keyCount = keyOffsets.length > 0 ? keyOffsets.length - 1 : 0;
    const rowCount = expressionKeys.length;
    /** @type {Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>} */
    const exactOnlyMatches = [];
    if (keyCount === 0 || rowCount === 0 || exactQueryKeys.length === 0) {
        return {...decoded, exactOnlyMatches};
    }
    /** @type {Map<number, {bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>} */
    const matchedByKeyId = new Map();
    let minMatchedKey = U16_NULL;
    let maxMatchedKey = -1;
    if (exactQueryKeys.length === 1) {
        const query = exactQueryKeys[0];
        const qBytes = query.bytes;
        const qLen = qBytes.byteLength;
        if (qLen > 0) {
            const firstByte = qBytes[0];
            for (let k = 0; k < keyCount; ++k) {
                const start = keyOffsets[k];
                const end = keyOffsets[k + 1];
                if (end - start !== qLen || keyBytes[start] !== firstByte) { continue; }
                let eq = true;
                for (let b = 1; b < qLen; ++b) {
                    if (keyBytes[start + b] !== qBytes[b]) {
                        eq = false;
                        break;
                    }
                }
                if (eq) {
                    const entry = {bytes: qBytes, hash: query.hash, expressionRows: [], readingRows: []};
                    matchedByKeyId.set(k, entry);
                    exactOnlyMatches.push(entry);
                    minMatchedKey = k;
                    maxMatchedKey = k;
                    break;
                }
            }
        }
    } else {
        let lenMaskLo = 0;
        let lenMaskHi = 0;
        let hasLongQuery = false;
        /** @type {Array<{bytes: Uint8Array, hash: number}>} */
        const activeQueries = [];
        for (let q = 0; q < exactQueryKeys.length; ++q) {
            const query = exactQueryKeys[q];
            const qLen = query.bytes.byteLength;
            if (qLen === 0) { continue; }
            activeQueries.push(query);
            if (qLen < 32) {
                lenMaskLo |= (1 << qLen);
            } else if (qLen < 64) {
                lenMaskHi |= (1 << (qLen - 32));
            } else {
                hasLongQuery = true;
            }
        }
        const activeCount = activeQueries.length;
        /** @type {Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}|null>} */
        const entryByQuery = new Array(activeCount).fill(null);
        for (let k = 0; k < keyCount; ++k) {
            const start = keyOffsets[k];
            const len = keyOffsets[k + 1] - start;
            const candidate = len < 32 ?
                ((lenMaskLo & (1 << len)) !== 0) :
                (len < 64 ? ((lenMaskHi & (1 << (len - 32))) !== 0) : hasLongQuery);
            if (!candidate) { continue; }
            const firstByte = keyBytes[start];
            for (let qi = 0; qi < activeCount; ++qi) {
                const query = activeQueries[qi];
                const qBytes = query.bytes;
                if (qBytes.byteLength !== len || qBytes[0] !== firstByte) { continue; }
                let eq = true;
                for (let b = 1; b < len; ++b) {
                    if (keyBytes[start + b] !== qBytes[b]) {
                        eq = false;
                        break;
                    }
                }
                if (eq) {
                    let entry = entryByQuery[qi];
                    if (entry === null) {
                        entry = {bytes: qBytes, hash: query.hash, expressionRows: [], readingRows: []};
                        entryByQuery[qi] = entry;
                        exactOnlyMatches.push(entry);
                    }
                    if (!matchedByKeyId.has(k)) {
                        matchedByKeyId.set(k, entry);
                        if (k < minMatchedKey) { minMatchedKey = k; }
                        if (k > maxMatchedKey) { maxMatchedKey = k; }
                    }
                    break;
                }
            }
        }
    }
    if (matchedByKeyId.size === 1) {
        const onlyKey = minMatchedKey;
        const onlyEntry = /** @type {{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}} */ (matchedByKeyId.get(onlyKey));
        if (noReadings) {
            for (let row = 0; row < rowCount; ++row) {
                if (expressionKeys[row] === onlyKey) { onlyEntry.expressionRows.push(row); }
            }
        } else {
            for (let row = 0; row < rowCount; ++row) {
                if (expressionKeys[row] === onlyKey) { onlyEntry.expressionRows.push(row); }
                if (readingKeys[row] === onlyKey) { onlyEntry.readingRows.push(row); }
            }
        }
    } else if (matchedByKeyId.size > 1) {
        for (let row = 0; row < rowCount; ++row) {
            const ek = expressionKeys[row];
            if (ek >= minMatchedKey && ek <= maxMatchedKey) {
                const eMatch = matchedByKeyId.get(ek);
                if (typeof eMatch !== 'undefined') {
                    eMatch.expressionRows.push(row);
                }
            }
            if (!noReadings) {
                const rKey = readingKeys[row];
                if (rKey !== U16_NULL && rKey >= minMatchedKey && rKey <= maxMatchedKey) {
                    const rMatch = matchedByKeyId.get(rKey);
                    if (typeof rMatch !== 'undefined') {
                        rMatch.readingRows.push(row);
                    }
                }
            }
        }
    }
    return {...decoded, exactOnlyMatches};
}

/**
 * @param {Uint8Array} query
 * @returns {number}
 */
export function hashTermLookupKeyBytes(query) {
    return hashBytes(query);
}

/**
 * @param {PersistedTermLookupIndex} index
 * @param {number} sequence
 * @returns {number[]}
 * @throws {Error} If a persisted hash chain is cyclic.
 */
export function findSequenceRows(index, sequence) {
    if (!Number.isInteger(sequence) || sequence < 0) { return []; }
    if (index.uniformSequence !== null) {
        if (index.uniformSequence < 0 || sequence !== index.uniformSequence) { return []; }
        const rowCount = index.expressionKeys.length;
        const result = new Array(rowCount);
        for (let i = 0; i < rowCount; ++i) { result[i] = rowCount - 1 - i; }
        return result;
    }
    let visited = 0;
    for (let key = index.sequenceHeads[hashSequence(sequence) & (index.sequenceHeads.length - 1)]; key !== U16_NULL; key = index.sequenceNext[key]) {
        if (++visited > index.sequenceNext.length) { throw new Error('Cyclic persisted sequence lookup hash chain'); }
        if (index.sequenceKeys[key] === sequence) {
            const start = index.sequencePostingOffsets[key];
            const end = index.sequencePostingOffsets[key + 1];
            const result = new Array(end - start);
            for (let i = start; i < end; ++i) { result[i - start] = index.sequencePostingRows[i]; }
            return result;
        }
    }
    return [];
}

/**
 * @param {PersistedTermLookupIndex} index
 * @param {Uint8Array} query
 * @param {'expression'|'reading'} field
 * @param {boolean} reverse
 * @returns {Array<{row: number, exact: boolean}>}
 */
export function findPrefixRows(index, query, field, reverse = false) {
    if (query.byteLength === 0 || (field === 'reading' && index.noReadings)) { return []; }
    if (reverse) {
        ensureReverseIndex(index);
    } else {
        ensureForwardIndex(index);
    }
    const order = reverse ?
        /** @type {Uint16Array} */ (index.keyReverseOrder) :
        /** @type {Uint16Array} */ (index.keyOrder);
    const radix = reverse ?
        /** @type {Uint32Array} */ (index.keyReverseRadix) :
        /** @type {Uint32Array} */ (index.keyRadix);
    const radixKey = reverse ? query[query.byteLength - 1] : query[0];
    let low = radix[radixKey];
    let high = radix[radixKey + 1];
    while (low < high) {
        const middle = (low + high) >>> 1;
        const comparison = compareKeyBytes(
            index.keyBytes,
            index.keyOffsets,
            order[middle],
            query,
            reverse,
        );
        if (comparison < 0) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    const result = [];
    const postingOffsets = field === 'reading' ? index.readingPostingOffsets : index.expressionPostingOffsets;
    const postingRows = field === 'reading' ? index.readingPostingRows : index.expressionPostingRows;
    for (let i = low; i < radix[radixKey + 1]; ++i) {
        const key = order[i];
        if (!keyBytesHavePrefix(index.keyBytes, index.keyOffsets, key, query, reverse)) { break; }
        const exact = (index.keyOffsets[key + 1] - index.keyOffsets[key]) === query.byteLength;
        for (let posting = postingOffsets[key]; posting < postingOffsets[key + 1]; ++posting) {
            result.push({row: postingRows[posting], exact});
        }
    }
    return result;
}

/**
 * Appends expression and reading IDs directly after one key-range search.
 * The owning record store supplies the chunk base, avoiding per-chunk result
 * arrays and a second object allocation for every posting.
 * @param {PersistedTermLookupIndex} index
 * @param {Uint8Array} query
 * @param {Array<{id: number, exact: boolean}>} expression
 * @param {Array<{id: number, exact: boolean}>} reading
 * @param {number} rowOffset
 * @param {boolean} [reverse=false]
 */
export function appendPrefixIdMatches(index, query, expression, reading, rowOffset, reverse = false) {
    if (query.byteLength === 0) { return; }
    if (reverse) {
        ensureReverseIndex(index);
    } else {
        ensureForwardIndex(index);
    }
    const order = reverse ?
        /** @type {Uint16Array} */ (index.keyReverseOrder) :
        /** @type {Uint16Array} */ (index.keyOrder);
    const radix = reverse ?
        /** @type {Uint32Array} */ (index.keyReverseRadix) :
        /** @type {Uint32Array} */ (index.keyRadix);
    const radixKey = reverse ? query[query.byteLength - 1] : query[0];
    let low = radix[radixKey];
    let high = radix[radixKey + 1];
    while (low < high) {
        const middle = (low + high) >>> 1;
        const comparison = compareKeyBytes(index.keyBytes, index.keyOffsets, order[middle], query, reverse);
        if (comparison < 0) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    for (let i = low; i < radix[radixKey + 1]; ++i) {
        const key = order[i];
        if (!keyBytesHavePrefix(index.keyBytes, index.keyOffsets, key, query, reverse)) { break; }
        const exact = (index.keyOffsets[key + 1] - index.keyOffsets[key]) === query.byteLength;
        for (let posting = index.expressionPostingOffsets[key]; posting < index.expressionPostingOffsets[key + 1]; ++posting) {
            expression.push({id: rowOffset + index.expressionPostingRows[posting], exact});
        }
        if (!index.noReadings) {
            for (let posting = index.readingPostingOffsets[key]; posting < index.readingPostingOffsets[key + 1]; ++posting) {
                reading.push({id: rowOffset + index.readingPostingRows[posting], exact});
            }
        }
    }
}

/**
 * Builds the transient forward prefix order during background prewarm.
 * @param {PersistedTermLookupIndex} index
 */
export function warmPersistedTermPrefixIndex(index) {
    ensureForwardIndex(index);
}

/**
 * @param {PersistedTermLookupIndex} index
 * @param {number} row
 * @param {'expression'|'reading'} field
 * @returns {Uint8Array|null}
 */
export function getPersistedTermKeyBytes(index, row, field) {
    const exactRow = index.exactMatchedRows?.get(row);
    if (typeof exactRow !== 'undefined') {
        return field === 'reading' ? exactRow.readingBytes : exactRow.expressionBytes;
    }
    if (!Number.isInteger(row) || row < 0 || row >= index.expressionKeys.length) { return null; }
    if (field === 'reading' && index.noReadings) { return null; }
    const key = field === 'reading' ? index.readingKeys[row] : index.expressionKeys[row];
    if (key === U16_NULL) { return null; }
    return getKeyBytes(index.keyBytes, index.keyOffsets, key);
}

/**
 * Reconstructs the optional row sequence column lazily from its persisted
 * posting lists. Most lookups never materialize records from most chunks, so
 * paying this linear cost only for a matching chunk keeps cold misses cheap.
 * @param {PersistedTermLookupIndex} index
 * @param {number} row
 * @returns {number|null}
 */
export function getPersistedTermSequence(index, row) {
    const exactRow = index.exactMatchedRows?.get(row);
    if (typeof exactRow !== 'undefined') {
        return exactRow.sequence;
    }
    if (!Number.isInteger(row) || row < 0 || row >= index.expressionKeys.length) { return null; }
    if (index.uniformSequence !== null) {
        return index.uniformSequence < 0 ? null : index.uniformSequence;
    }
    const key = index.sequenceRowKeys[row];
    return key === U16_NULL ? null : index.sequenceKeys[key];
}

/**
 * @param {Pick<PersistedTermLookupIndex, 'keyBytes'|'keyOffsets'|'keyHeads'|'keyNext'>} index
 * @param {Uint8Array} query
 * @param {number} [queryHash]
 * @returns {number}
 * @throws {Error} If a persisted key hash chain is invalid.
 */
function findKey(index, query, queryHash = hashBytes(query)) {
    if (query.byteLength === 0) { return -1; }
    let visited = 0;
    for (
        let key = index.keyHeads[queryHash & (index.keyHeads.length - 1)];
        key !== U16_NULL;
        key = index.keyNext[key]
    ) {
        if (++visited > index.keyNext.length) { throw new Error('Cyclic persisted term lookup hash chain'); }
        if (key >= index.keyNext.length) { throw new Error('Invalid persisted term lookup hash key'); }
        if (keyBytesEqual(index.keyBytes, index.keyOffsets, key, query)) { return key; }
    }
    return -1;
}

/**
 * @param {PersistedTermLookupIndex} index
 * @param {number} key
 * @param {'expression'|'reading'} field
 * @returns {number[]}
 */
function getPostingRows(index, key, field) {
    if (field === 'reading' && index.noReadings) { return []; }
    const offsets = field === 'reading' ? index.readingPostingOffsets : index.expressionPostingOffsets;
    const rows = field === 'reading' ? index.readingPostingRows : index.expressionPostingRows;
    return [...rows.subarray(offsets[key], offsets[key + 1])];
}

/**
 * @param {PersistedTermLookupIndex} index
 * @param {number} key
 * @param {'expression'|'reading'} field
 * @param {number[]} output
 * @param {number} rowOffset
 */
function appendPostingRows(index, key, field, output, rowOffset) {
    if (field === 'reading' && index.noReadings) { return; }
    const offsets = field === 'reading' ? index.readingPostingOffsets : index.expressionPostingOffsets;
    const rows = field === 'reading' ? index.readingPostingRows : index.expressionPostingRows;
    for (let i = offsets[key]; i < offsets[key + 1]; ++i) {
        output.push(rowOffset + rows[i]);
    }
}

/**
 * Checks the lookup tables after the parser has established all dimensions and
 * key boundaries.
 * @param {PersistedTermLookupIndex} index
 * @param {boolean} validateKeyHashBuckets
 * @throws {Error} If a posting has an invalid, missing or duplicate row reference.
 */
function validateIndex(index, validateKeyHashBuckets) {
    validateKeyHashChains(
        index.keyHeads,
        index.keyNext,
        index.keyBytes,
        index.keyOffsets,
        validateKeyHashBuckets,
    );
    const rowCount = index.expressionKeys.length;
    const rowSeen = new Uint8Array(rowCount);
    validatePostingRows(
        index.expressionPostingOffsets,
        index.expressionPostingRows,
        index.expressionKeys,
        rowSeen,
        1,
    );
    if (!index.noReadings) {
        validatePostingRows(
            index.readingPostingOffsets,
            index.readingPostingRows,
            index.readingKeys,
            rowSeen,
            2,
        );
    }
    if (index.uniformSequence === null) {
        validateSequenceIndex(
            index.sequenceHeads,
            index.sequenceNext,
            index.sequenceKeys,
            index.sequencePostingOffsets,
            index.sequencePostingRows,
            index.sequenceRowKeys,
            rowSeen,
            3,
        );
    } else if (
        (index.uniformSequence < 0 && index.sequenceKeys.length > 0) ||
        (index.uniformSequence >= 0 && (
            index.sequenceKeys.length !== 1 ||
            !Number.isSafeInteger(index.sequenceKeys[0]) ||
            index.sequenceKeys[0] !== index.uniformSequence
        ))
    ) {
        throw new Error('Invalid persisted uniform sequence lookup key');
    }
    // Every posting has a distinct row with the corresponding key. Expression
    // postings already number exactly one per row. For optional columns, check
    // that the posting counts cover every row where the key is present.
    let readingKeyCount = 0;
    let sequenceKeyCount = 0;
    if (!index.noReadings || index.uniformSequence === null) {
        for (let row = 0; row < rowCount; ++row) {
            if (!index.noReadings && index.readingKeys[row] !== U16_NULL) { ++readingKeyCount; }
            if (index.uniformSequence === null && index.sequenceRowKeys[row] !== U16_NULL) { ++sequenceKeyCount; }
        }
    }
    if (!index.noReadings && readingKeyCount !== index.readingPostingRows.length) {
        throw new Error('Incomplete persisted term lookup posting rows');
    }
    if (index.uniformSequence === null && sequenceKeyCount !== index.sequencePostingRows.length) {
        throw new Error('Incomplete persisted sequence lookup postings');
    }
}

/**
 * Reconstructs cumulative key offsets from compact persisted UTF-8 lengths.
 * @param {Uint8Array|Uint16Array} lengths
 * @param {number} keyBytesLength
 * @param {Uint32Array} [scratch]
 * @returns {Uint32Array}
 * @throws {Error} If a key is empty or lengths do not cover the key arena.
 */
function reconstructKeyOffsets(lengths, keyBytesLength, scratch = void 0) {
    const offsets = typeof scratch !== 'undefined' && scratch.length > lengths.length ?
        scratch.subarray(0, lengths.length + 1) :
        new Uint32Array(lengths.length + 1);
    let offset = 0;
    for (let key = 0; key < lengths.length; ++key) {
        offsets[key] = offset;
        const length = lengths[key];
        if (length === 0 || (offset + length) > keyBytesLength) {
            throw new Error('Invalid persisted term lookup key boundary');
        }
        offset += length;
    }
    offsets[lengths.length] = offset;
    if (offset !== keyBytesLength) {
        throw new Error('Invalid persisted term lookup key arena');
    }
    return offsets;
}

/**
 * @param {Uint16Array} heads
 * @param {Uint16Array} next
 * @param {Uint8Array} keyBytes
 * @param {Uint32Array} keyOffsets
 * @param {boolean} validateHashBuckets
 * @throws {Error} If a key is missing, duplicated, or part of a cycle.
 */
function validateKeyHashChains(heads, next, keyBytes, keyOffsets, validateHashBuckets) {
    const keyCount = keyOffsets.length - 1;
    const seen = new Uint8Array(keyCount);
    let seenCount = 0;
    for (let slot = 0; slot < heads.length; ++slot) {
        const head = heads[slot];
        for (let key = head; key !== U16_NULL; key = next[key]) {
            if (key >= keyCount) {
                throw new Error('Invalid persisted 16-bit term lookup reference');
            }
            if (seen[key] !== 0) {
                throw new Error('Cyclic or duplicated persisted term lookup hash chain');
            }
            if (
                validateHashBuckets &&
                (hashByteRange(keyBytes, keyOffsets[key], keyOffsets[key + 1]) & (heads.length - 1)) !== slot
            ) {
                throw new Error('Invalid persisted term lookup hash bucket');
            }
            seen[key] = 1;
            ++seenCount;
        }
    }
    if (seenCount !== keyCount) {
        throw new Error('Incomplete persisted term lookup hash chains');
    }
}

/**
 * @param {Uint16Array|Uint32Array} offsets
 * @param {Uint16Array|Uint32Array} rows
 * @param {Uint16Array|Uint32Array} keys
 * @param {Uint8Array} seen
 * @param {number} marker
 * @throws {Error} If a posting is duplicated, missing, or assigned to the wrong key.
 */
function validatePostingRows(offsets, rows, keys, seen, marker) {
    const end = rows.length;
    if (offsets[0] !== 0 || offsets[offsets.length - 1] !== end) {
        throw new Error('Invalid persisted term lookup posting offsets');
    }
    let start = 0;
    for (let key = 0; key < offsets.length - 1; ++key) {
        const stop = offsets[key + 1];
        // Check each range before reading its postings.
        if (stop < start || stop > end) {
            throw new Error('Invalid persisted term lookup posting order');
        }
        for (let i = start; i < stop; ++i) {
            const row = rows[i];
            if (keys[row] !== key || seen[row] === marker) {
                throw new Error('Invalid persisted term lookup posting row');
            }
            seen[row] = marker;
        }
        start = stop;
    }
}

/**
 * @param {Uint16Array} heads
 * @param {Uint16Array} next
 * @param {Int32Array|Float64Array} keys
 * @param {Uint16Array} postingOffsets
 * @param {Uint16Array} postingRows
 * @param {Uint16Array} rowKeys
 * @param {Uint8Array} seen
 * @param {number} marker
 * @throws {Error} If a sequence key or posting is invalid, duplicated, or missing.
 */
function validateSequenceIndex(heads, next, keys, postingOffsets, postingRows, rowKeys, seen, marker) {
    if (postingOffsets[0] !== 0 || postingOffsets[postingOffsets.length - 1] !== postingRows.length) {
        throw new Error('Invalid persisted term lookup posting offsets');
    }
    const keySeen = new Uint8Array(keys.length);
    let seenKeyCount = 0;
    for (let slot = 0; slot < heads.length; ++slot) {
        for (let key = heads[slot]; key !== U16_NULL; key = next[key]) {
            if (key >= keys.length) {
                throw new Error('Invalid persisted 16-bit term lookup reference');
            }
            const value = keys[key];
            if (
                !Number.isSafeInteger(value) ||
                value < 0 ||
                keySeen[key] !== 0 ||
                (hashSequence(value) & (heads.length - 1)) !== slot
            ) {
                throw new Error('Invalid persisted sequence lookup hash chain');
            }
            for (let other = heads[slot]; other !== key; other = next[other]) {
                if (keys[other] === value) {
                    throw new Error('Duplicate persisted sequence lookup key');
                }
            }
            keySeen[key] = 1;
            ++seenKeyCount;
        }
    }
    if (seenKeyCount !== keys.length) {
        throw new Error('Incomplete persisted sequence lookup hash chains');
    }
    for (let key = 0; key < keys.length; ++key) {
        const start = postingOffsets[key];
        const stop = postingOffsets[key + 1];
        if (stop < start || stop > postingRows.length) {
            throw new Error('Invalid persisted term lookup posting order');
        }
        if (start >= stop) {
            throw new Error('Incomplete persisted sequence lookup postings');
        }
        for (let i = start; i < stop; ++i) {
            const row = postingRows[i];
            if (row >= seen.length || seen[row] === marker || rowKeys[row] !== key) {
                throw new Error('Invalid persisted sequence lookup posting row');
            }
            seen[row] = marker;
        }
    }
}

/**
 * Builds the forward-key order only for explicit prefix search.
 * @param {PersistedTermLookupIndex} index
 */
function ensureForwardIndex(index) {
    if (index.forwardReady) { return; }
    // Parsed chunks have fewer than U16_NULL keys, so key IDs fit in uint16.
    const keyOrder = new Uint16Array(index.keyOffsets.length - 1);
    const keyRadix = new Uint32Array(RADIX_SIZE);
    const scratch = new Uint16Array(keyOrder.length);
    radixSortKeysInto(keyOrder, scratch, index.keyBytes, index.keyOffsets, false);
    fillRadix(keyRadix, keyOrder, index.keyBytes, index.keyOffsets, false);
    index.keyOrder = keyOrder;
    index.keyRadix = keyRadix;
    index.forwardReady = true;
}

/**
 * Builds the reverse-key order only for the uncommon suffix-search path.
 * @param {PersistedTermLookupIndex} index
 */
function ensureReverseIndex(index) {
    if (index.reverseReady) { return; }
    const keyReverseOrder = new Uint16Array(index.keyOffsets.length - 1);
    const keyReverseRadix = new Uint32Array(RADIX_SIZE);
    const scratch = new Uint16Array(keyReverseOrder.length);
    radixSortKeysInto(keyReverseOrder, scratch, index.keyBytes, index.keyOffsets, true);
    fillRadix(keyReverseRadix, keyReverseOrder, index.keyBytes, index.keyOffsets, true);
    index.keyReverseOrder = keyReverseOrder;
    index.keyReverseRadix = keyReverseRadix;
    index.reverseReady = true;
}

/**
 * @param {Uint16Array} expressionOffsets
 * @param {Uint16Array} expressionRows
 * @param {Uint16Array|Uint32Array} expressionKeys
 * @param {Uint16Array} readingOffsets
 * @param {Uint16Array} readingRows
 * @param {Uint16Array|Uint32Array|null} readingKeys
 * @param {boolean[]|Uint8Array|undefined} readingEqualsExpressionList
 * @param {Uint16Array} heads
 * @param {Uint16Array} next
 * @param {Int32Array|Float64Array} keys
 * @param {Uint16Array} postingOffsets
 * @param {Uint16Array} postingRows
 * @param {Uint16Array|null} keyByRow
 */
function fillPostingAndSequenceTables(
    expressionOffsets,
    expressionRows,
    expressionKeys,
    readingOffsets,
    readingRows,
    readingKeys,
    readingEqualsExpressionList,
    heads,
    next,
    keys,
    postingOffsets,
    postingRows,
    keyByRow,
) {
    if (keyByRow !== null) {
        for (let key = 0; key < keys.length; ++key) {
            insertHash(heads, next, key, hashSequence(keys[key]));
        }
    }
    const rowCount = expressionKeys.length;
    const hasReadings = readingKeys !== null;
    for (let row = 0; row < rowCount; ++row) {
        ++expressionOffsets[expressionKeys[row] + 1];
        if (hasReadings) {
            const readingKey = isReadingEqualToExpression(readingEqualsExpressionList, row) ? U16_NULL : readingKeys[row];
            if (readingKey !== U16_NULL) { ++readingOffsets[readingKey + 1]; }
        }
        if (keyByRow !== null) {
            const sequenceKey = keyByRow[row];
            if (sequenceKey !== U16_NULL) { ++postingOffsets[sequenceKey + 1]; }
        }
    }
    for (let key = 1; key < expressionOffsets.length; ++key) {
        expressionOffsets[key] += expressionOffsets[key - 1];
        if (hasReadings) { readingOffsets[key] += readingOffsets[key - 1]; }
    }
    if (keyByRow !== null) {
        for (let key = 1; key < postingOffsets.length; ++key) {
            postingOffsets[key] += postingOffsets[key - 1];
        }
    }
    for (let row = rowCount - 1; row >= 0; --row) {
        const expressionKey = expressionKeys[row];
        expressionRows[--expressionOffsets[expressionKey + 1]] = row;
        if (hasReadings) {
            const readingKey = isReadingEqualToExpression(readingEqualsExpressionList, row) ? U16_NULL : readingKeys[row];
            if (readingKey !== U16_NULL) {
                readingRows[--readingOffsets[readingKey + 1]] = row;
            }
        }
        if (keyByRow !== null) {
            const sequenceKey = keyByRow[row];
            if (sequenceKey !== U16_NULL) {
                // Forward filling while rows descend preserves the previous
                // row-chained index's newest-first sequence result order.
                postingRows[postingOffsets[sequenceKey]++] = row;
            }
        }
    }
    const keyCount = expressionOffsets.length - 1;
    for (let key = 1; key < keyCount; ++key) {
        expressionOffsets[key] = expressionOffsets[key + 1];
        if (hasReadings) { readingOffsets[key] = readingOffsets[key + 1]; }
    }
    expressionOffsets[keyCount] = expressionRows.length;
    if (hasReadings) { readingOffsets[keyCount] = readingRows.length; }
    if (keyByRow !== null) {
        for (let key = keys.length; key > 0; --key) {
            postingOffsets[key] = postingOffsets[key - 1];
        }
        postingOffsets[0] = 0;
    }
}

/**
 * @param {boolean[]|Uint8Array|undefined} values
 * @param {number} row
 * @returns {boolean}
 */
function isReadingEqualToExpression(values, row) {
    return typeof values !== 'undefined' && (values[row] === true || values[row] === 1);
}

/**
 * @param {ArrayBufferLike} buffer
 * @param {number} byteOffset
 * @param {number} count
 * @returns {Float64Array}
 */
function readFloat64Values(buffer, byteOffset, count) {
    if ((byteOffset & 7) === 0) {
        return new Float64Array(buffer, byteOffset, count);
    }
    const values = new Float64Array(count);
    const view = new DataView(buffer, byteOffset, count * 8);
    for (let i = 0; i < count; ++i) {
        values[i] = view.getFloat64(i * 8, true);
    }
    return values;
}

/**
 * @param {(number|undefined)[]|Int32Array|Float64Array} values
 * @param {number} rowCount
 * @returns {Int32Array|Float64Array}
 * @throws {RangeError} If a sequence is not a safe integer.
 */
function normalizeSequenceValues(values, rowCount) {
    if (values instanceof Int32Array) { return values.subarray(0, rowCount); }
    let wide = false;
    const normalized = new Array(rowCount);
    for (let row = 0; row < rowCount; ++row) {
        const raw = values[row];
        const value = typeof raw === 'number' ? raw : -1;
        if (!Number.isSafeInteger(value)) {
            throw new RangeError('Term lookup sequence must be a safe integer');
        }
        const normalizedValue = value < 0 ? -1 : value;
        if (normalizedValue > 0x7fffffff) { wide = true; }
        normalized[row] = normalizedValue;
    }
    return wide ? Float64Array.from(normalized) : Int32Array.from(normalized);
}

/**
 * @param {number} value
 * @returns {boolean}
 */
function isSupportedIndexFormat(value) {
    return (
        value === COMPACT_INDEX_FORMAT_VERSION ||
        value === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ||
        value === COMPACT_V9_INDEX_FORMAT_VERSION
    );
}

/**
 * @param {number} value
 * @returns {number}
 */
function align8(value) {
    return Math.ceil(value / 8) * 8;
}

/**
 * @param {number} value
 * @returns {number}
 */
function align4(value) {
    return Math.ceil(value / 4) * 4;
}

/**
 * @param {number} value
 * @returns {boolean}
 */
function isPowerOfTwo(value) {
    return value > 0 && (value & (value - 1)) === 0;
}

/**
 * @param {number} count
 * @returns {number}
 */
function getHashSlotCount(count) {
    const target = Math.ceil(count / HASH_SLOT_TARGET_LOAD);
    let value = 1;
    while (value < target) { value *= 2; }
    return value;
}

/**
 * @param {number} rowCount
 * @returns {number}
 */
function getSequenceInternSlotCount(rowCount) {
    let value = 1;
    while (value < rowCount) { value *= 2; }
    return value;
}

/**
 * @param {Uint16Array|Uint32Array} heads
 * @param {Uint16Array|Uint32Array} next
 * @param {number} value
 * @param {number} hash
 */
function insertHash(heads, next, value, hash) {
    const slot = hash & (heads.length - 1);
    next[value] = heads[slot];
    heads[slot] = value;
}

/**
 * @param {Uint8Array} bytes
 * @returns {number}
 */
function hashBytes(bytes) {
    return hashTermKeyBytes(bytes);
}

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {number}
 */
function hashByteRange(bytes, start, end) {
    return hashTermKeyByteRange(bytes, start, end);
}

/**
 * @param {number} value
 * @returns {number}
 */
function hashSequence(value) {
    let hash = 0x811c9dc5;
    for (let shift = 0; shift < 32; shift += 8) {
        hash = Math.imul(hash ^ ((value >>> shift) & 0xff), 0x01000193);
    }
    if (value > 0x7fffffff) {
        let high = Math.floor(value / 0x100000000);
        for (let i = 0; i < 3; ++i) {
            hash = Math.imul(hash ^ (high & 0xff), 0x01000193);
            high = Math.floor(high / 0x100);
        }
    }
    return hash >>> 0;
}

/**
 * @param {Uint8Array} bytes
 * @param {Uint32Array} offsets
 * @param {number} key
 * @returns {Uint8Array}
 */
function getKeyBytes(bytes, offsets, key) {
    return bytes.subarray(offsets[key], offsets[key + 1]);
}

/**
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @param {boolean} reverse
 * @returns {number}
 */
function compareBytes(a, b, reverse) {
    const count = Math.min(a.byteLength, b.byteLength);
    for (let i = 0; i < count; ++i) {
        const aIndex = reverse ? a.byteLength - 1 - i : i;
        const bIndex = reverse ? b.byteLength - 1 - i : i;
        if (a[aIndex] !== b[bIndex]) { return a[aIndex] - b[bIndex]; }
    }
    return a.byteLength - b.byteLength;
}

/**
 * @param {Uint32Array} radix
 * @param {Uint16Array} order
 * @param {Uint8Array} bytes
 * @param {Uint32Array} offsets
 * @param {boolean} reverse
 */
function fillRadix(radix, order, bytes, offsets, reverse) {
    let cursor = 0;
    for (let value = 0; value < 256; ++value) {
        radix[value] = cursor;
        while (cursor < order.length) {
            const key = order[cursor];
            const first = reverse ? bytes[offsets[key + 1] - 1] : bytes[offsets[key]];
            if (first !== value) { break; }
            ++cursor;
        }
    }
    radix[256] = order.length;
}

/**
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean}
 */
function bytesEqual(a, b) {
    return compareBytes(a, b, false) === 0;
}

/**
 * @param {Uint8Array} bytes
 * @param {Uint32Array} offsets
 * @param {number} key
 * @param {Uint8Array} query
 * @returns {boolean}
 */
function keyBytesEqual(bytes, offsets, key, query) {
    const start = offsets[key];
    const end = offsets[key + 1];
    const length = end - start;
    if (length !== query.byteLength) { return false; }
    for (let i = 0; i < length; ++i) {
        if (bytes[start + i] !== query[i]) { return false; }
    }
    return true;
}

/**
 * @param {Uint8Array} bytes
 * @param {Uint32Array} offsets
 * @param {number} aKey
 * @param {number} bKey
 * @param {boolean} reverse
 * @param {number} [depth=0]
 * @returns {number}
 */
function compareKeyRanges(bytes, offsets, aKey, bKey, reverse, depth = 0) {
    const aStart = offsets[aKey];
    const aEnd = offsets[aKey + 1];
    const bStart = offsets[bKey];
    const bEnd = offsets[bKey + 1];
    const aLength = aEnd - aStart;
    const bLength = bEnd - bStart;
    const count = Math.min(aLength, bLength);
    for (let i = depth; i < count; ++i) {
        const aIndex = reverse ? aEnd - 1 - i : aStart + i;
        const bIndex = reverse ? bEnd - 1 - i : bStart + i;
        if (bytes[aIndex] !== bytes[bIndex]) { return bytes[aIndex] - bytes[bIndex]; }
    }
    return aLength - bLength;
}

/**
 * @param {Uint8Array} bytes
 * @param {Uint32Array} offsets
 * @param {number} key
 * @param {Uint8Array} query
 * @param {boolean} reverse
 * @returns {number}
 */
function compareKeyBytes(bytes, offsets, key, query, reverse) {
    const start = offsets[key];
    const end = offsets[key + 1];
    const length = end - start;
    const count = Math.min(length, query.byteLength);
    for (let i = 0; i < count; ++i) {
        const keyIndex = reverse ? end - 1 - i : start + i;
        const queryIndex = reverse ? query.byteLength - 1 - i : i;
        if (bytes[keyIndex] !== query[queryIndex]) { return bytes[keyIndex] - query[queryIndex]; }
    }
    return length - query.byteLength;
}

/**
 * @param {Uint8Array} bytes
 * @param {Uint32Array} offsets
 * @param {number} key
 * @param {Uint8Array} query
 * @param {boolean} reverse
 * @returns {boolean}
 */
function keyBytesHavePrefix(bytes, offsets, key, query, reverse) {
    const start = offsets[key];
    const end = offsets[key + 1];
    const length = end - start;
    if (query.byteLength > length) { return false; }
    const offset = reverse ? end - query.byteLength : start;
    for (let i = 0; i < query.byteLength; ++i) {
        if (bytes[offset + i] !== query[i]) { return false; }
    }
    return true;
}

/**
 * @param {Uint16Array} sorted
 * @param {Uint16Array} scratch
 * @param {Uint8Array} bytes
 * @param {Uint32Array} offsets
 * @param {boolean} reverse
 */
function radixSortKeysInto(sorted, scratch, bytes, offsets, reverse) {
    for (let key = 0; key < sorted.length; ++key) { sorted[key] = key; }
    if (sorted.length < 2) { return; }
    /** @type {Array<{start: number, end: number, depth: number}>} */
    const pending = [{start: 0, end: sorted.length, depth: 0}];
    const counts = new Uint32Array(257);
    const positions = new Uint32Array(257);
    while (pending.length > 0) {
        const range = pending.pop();
        if (typeof range === 'undefined') { break; }
        const {start, end, depth} = range;
        if ((end - start) < 2) { continue; }
        // Small groups do not justify another 257-bucket radix partition.
        if ((end - start) <= 16) {
            for (let i = start + 1; i < end; ++i) {
                const key = sorted[i];
                let j = i;
                while (j > start && compareKeyRanges(bytes, offsets, sorted[j - 1], key, reverse, depth) > 0) {
                    sorted[j] = sorted[j - 1];
                    --j;
                }
                sorted[j] = key;
            }
            continue;
        }
        counts.fill(0);
        for (let i = start; i < end; ++i) {
            const key = sorted[i];
            const length = offsets[key + 1] - offsets[key];
            const value = depth >= length ?
                0 :
                1 + bytes[reverse ? offsets[key + 1] - 1 - depth : offsets[key] + depth];
            ++counts[value];
        }
        // A shared byte leaves this range in the same stable order. Advance
        // without scattering it into scratch and copying it straight back.
        const firstKey = sorted[start];
        const firstLength = offsets[firstKey + 1] - offsets[firstKey];
        const firstValue = depth >= firstLength ?
            0 :
            1 + bytes[reverse ? offsets[firstKey + 1] - 1 - depth : offsets[firstKey] + depth];
        if (counts[firstValue] === (end - start)) {
            if (firstValue !== 0) { pending.push({start, end, depth: depth + 1}); }
            continue;
        }
        let position = start;
        for (let value = 0; value < counts.length; ++value) {
            positions[value] = position;
            position += counts[value];
        }
        for (let i = start; i < end; ++i) {
            const key = sorted[i];
            const length = offsets[key + 1] - offsets[key];
            const value = depth >= length ?
                0 :
                1 + bytes[reverse ? offsets[key + 1] - 1 - depth : offsets[key] + depth];
            scratch[positions[value]++] = key;
        }
        sorted.set(scratch.subarray(start, end), start);
        position = start + counts[0];
        for (let value = 1; value < counts.length; ++value) {
            const next = position + counts[value];
            if ((next - position) > 1) { pending.push({start: position, end: next, depth: depth + 1}); }
            position = next;
        }
    }
}

const LZ4_HASH_LOG = 14;
const LZ4_HASH_SIZE = 1 << LZ4_HASH_LOG;

/**
 * @param {Uint8Array} src
 * @param {number} i
 * @returns {number}
 */
function lz4Load32(src, i) {
    return (src[i] | (src[i + 1] << 8) | (src[i + 2] << 16) | (src[i + 3] << 24)) >>> 0;
}

/**
 * @param {number} v
 * @returns {number}
 */
function lz4Hash4(v) {
    return (Math.imul(v, 2654435761) >>> (32 - LZ4_HASH_LOG));
}

/**
 * @param {Uint8Array} src
 * @param {number} ip
 * @param {number} match
 * @param {number} matchlimit
 * @returns {number}
 */
function lz4MatchLen(src, ip, match, matchlimit) {
    let p = ip + 4;
    let m = match + 4;
    while (p < matchlimit && src[p] === src[m]) {
        p++;
        m++;
    }
    return p - ip;
}

/**
 * Byte-identical JS mirror of `term_lookup_lz4_compress` in `term-bank-parser.c`.
 * Returns null if the input does not compress strictly smaller than `src.byteLength`.
 * @param {Uint8Array} src
 * @returns {Uint8Array|null}
 */
function lz4CompressLookupKeys(src) {
    const srcLen = src.byteLength;
    const dstCap = srcLen - 1;
    if (srcLen < 13 || dstCap < 16) { return null; }
    const htable = new Uint32Array(LZ4_HASH_SIZE * 2);
    const dst = new Uint8Array(dstCap);
    const mflimit = srcLen - 12;
    const matchlimit = srcLen - 5;
    let ip = 0;
    let anchor = 0;
    let op = 0;

    htable[lz4Hash4(lz4Load32(src, 0)) << 1] = 0;
    ip = 1;
    let forwardH = lz4Hash4(lz4Load32(src, 1));
    let done = false;
    while (!done) {
        let match = 0;
        let forwardIp = ip;
        let step = 1;
        let searchMatchNb = 128;
        for (;;) {
            const h = forwardH;
            ip = forwardIp;
            forwardIp += step;
            step = searchMatchNb >>> 7;
            searchMatchNb++;
            if (forwardIp > mflimit) {
                done = true;
                break;
            }
            const v = lz4Load32(src, ip);
            const bucket = h << 1;
            const off0 = htable[bucket];
            const off1 = htable[bucket + 1];
            htable[bucket + 1] = off0;
            htable[bucket] = ip;
            forwardH = lz4Hash4(lz4Load32(src, forwardIp));
            const ok0 = ip > off0 && (ip - off0) <= 65535 && lz4Load32(src, off0) === v;
            const ok1 = ip > off1 && (ip - off1) <= 65535 && lz4Load32(src, off1) === v;
            if (ok0) {
                match = off0;
                if (ok1 && lz4MatchLen(src, ip, off1, matchlimit) > lz4MatchLen(src, ip, match, matchlimit)) {
                    match = off1;
                }
                break;
            }
            if (ok1) {
                match = off1;
                break;
            }
        }
        if (done) { break; }
        while (ip > anchor && match > 0 && src[ip - 1] === src[match - 1]) {
            ip--;
            match--;
        }
        const litLen = ip - anchor;
        const litExt = litLen >= 15 ? (Math.floor((litLen - 15) / 255) + 1) : 0;
        if (op + 1 + litExt + litLen + 2 > dstCap) { return null; }
        let tokenPos = op++;
        if (litLen >= 15) {
            dst[tokenPos] = 0xf0;
            let len = litLen - 15;
            while (len >= 255) {
                dst[op++] = 255;
                len -= 255;
            }
            dst[op++] = len;
        } else {
            dst[tokenPos] = litLen << 4;
        }
        if (litLen > 0) {
            dst.set(src.subarray(anchor, anchor + litLen), op);
            op += litLen;
        }
        for (;;) {
            const offset = ip - match;
            dst[op++] = offset & 0xff;
            dst[op++] = (offset >>> 8) & 0xff;
            ip += 4;
            match += 4;
            const matchStart = ip;
            while (ip < matchlimit && src[ip] === src[match]) {
                ip++;
                match++;
            }
            const matchLen = ip - matchStart;
            const matchExt = matchLen >= 15 ? (Math.floor((matchLen - 15) / 255) + 1) : 0;
            if (op + matchExt > dstCap) { return null; }
            if (matchLen >= 15) {
                dst[tokenPos] |= 0x0f;
                let len = matchLen - 15;
                while (len >= 255) {
                    dst[op++] = 255;
                    len -= 255;
                }
                dst[op++] = len;
            } else {
                dst[tokenPos] |= matchLen;
            }
            anchor = ip;
            if (ip >= mflimit) {
                done = true;
                break;
            }
            const b2 = lz4Hash4(lz4Load32(src, ip - 2)) << 1;
            htable[b2 + 1] = htable[b2];
            htable[b2] = ip - 2;
            const v = lz4Load32(src, ip);
            const bucket = lz4Hash4(v) << 1;
            const off0 = htable[bucket];
            const off1 = htable[bucket + 1];
            htable[bucket + 1] = off0;
            htable[bucket] = ip;
            const ok0 = ip > off0 && (ip - off0) <= 65535 && lz4Load32(src, off0) === v;
            const ok1 = ip > off1 && (ip - off1) <= 65535 && lz4Load32(src, off1) === v;
            if (ok0 || ok1) {
                match = ok0 ? off0 : off1;
                if (ok0 && ok1 && lz4MatchLen(src, ip, off1, matchlimit) > lz4MatchLen(src, ip, match, matchlimit)) {
                    match = off1;
                }
                if (op + 3 > dstCap) { return null; }
                tokenPos = op++;
                dst[tokenPos] = 0;
                continue;
            }
            ip++;
            forwardH = lz4Hash4(lz4Load32(src, ip));
            break;
        }
    }
    const lastRun = srcLen - anchor;
    const lastExt = lastRun >= 15 ? (Math.floor((lastRun - 15) / 255) + 1) : 0;
    if (op + 1 + lastExt + lastRun > dstCap) { return null; }
    if (lastRun >= 15) {
        dst[op++] = 0xf0;
        let len = lastRun - 15;
        while (len >= 255) {
            dst[op++] = 255;
            len -= 255;
        }
        dst[op++] = len;
    } else {
        dst[op++] = lastRun << 4;
    }
    if (lastRun > 0) {
        dst.set(src.subarray(anchor, srcLen), op);
        op += lastRun;
    }
    return dst.subarray(0, op);
}

/**
 * Pure-JS fallback for LZ4 block decompression.
 * @param {Uint8Array} src
 * @param {number} uncompressedLength
 * @returns {Uint8Array|null}
 */
function lz4DecompressLookupKeysJs(src, uncompressedLength) {
    const srcLen = src.byteLength;
    const dst = new Uint8Array(uncompressedLength);
    let ip = 0;
    let op = 0;
    while (ip < srcLen) {
        const token = src[ip++];
        let litLen = token >>> 4;
        if (litLen === 15) {
            let s = 255;
            while (s === 255) {
                if (ip >= srcLen) { return null; }
                s = src[ip++];
                litLen += s;
                if (litLen > uncompressedLength - op) { return null; }
            }
        }
        if (litLen > srcLen - ip || litLen > uncompressedLength - op) { return null; }
        if (litLen > 0) {
            dst.set(src.subarray(ip, ip + litLen), op);
            ip += litLen;
            op += litLen;
        }
        if (ip >= srcLen) { break; }
        if (srcLen - ip < 2) { return null; }
        const offset = src[ip] | (src[ip + 1] << 8);
        ip += 2;
        if (offset === 0 || offset > op) { return null; }
        let matchLen = (token & 0x0f) + 4;
        if ((token & 0x0f) === 15) {
            let s = 255;
            while (s === 255) {
                if (ip >= srcLen) { return null; }
                s = src[ip++];
                matchLen += s;
                if (matchLen > uncompressedLength - op) { return null; }
            }
        }
        if (matchLen > uncompressedLength - op) { return null; }
        let match = op - offset;
        if (offset >= matchLen) {
            dst.set(dst.subarray(match, match + matchLen), op);
            op += matchLen;
        } else {
            for (let i = 0; i < matchLen; ++i) {
                dst[op++] = dst[match++];
            }
        }
    }
    return op === uncompressedLength ? dst : null;
}

/**
 * Inspects a `V9_FLAG_SORTED_FC_KEYS` chunk payload and returns the compressed
 * slices for the exact-query key buckets and base columns so callers can batch
 * decompress them in parallel across decode workers.
 * @param {Uint8Array} bytes
 * @param {Array<{bytes: Uint8Array, hash: number}>} exactQueryKeys
 * @param {boolean} [skipBaseColumnsIfNoBuckets=false]
 * @returns {{buckets: Array<{bucketIndex: number, src: Uint8Array, maxOutputSize: number}>, baseColumns: {src: Uint8Array, maxOutputSize: number}|null}|null}
 */
export function inspectPersistedTermLookupSortedFcZstdJobs(bytes, exactQueryKeys, skipBaseColumnsIfNoBuckets = false) {
    if (
        exactQueryKeys.length === 0 ||
        bytes.byteLength < CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES ||
        (bytes.byteOffset & 3) !== 0
    ) {
        return null;
    }
    const containerHeader = new Uint32Array(bytes.buffer, bytes.byteOffset, CONTAINER_HEADER_U32_COUNT);
    const baseLength = containerHeader[2];
    const derivedLength = containerHeader[3];
    if (
        containerHeader[0] !== CONTAINER_MAGIC ||
        containerHeader[1] !== COMPACT_V9_INDEX_FORMAT_VERSION ||
        baseLength < BASE_HEADER_BYTES ||
        (baseLength & 3) !== 0 ||
        (derivedLength & 3) !== 0 ||
        CONTAINER_HEADER_BYTES + baseLength + derivedLength !== bytes.byteLength
    ) {
        return null;
    }
    const baseOffset = CONTAINER_HEADER_BYTES;
    const baseHeader = new Uint32Array(bytes.buffer, bytes.byteOffset + baseOffset, BASE_HEADER_U32_COUNT);
    const rowCount = baseHeader[0];
    const keyCount = baseHeader[1];
    const keyBytesLength = baseHeader[2];
    const sequenceKeyCount = baseHeader[4];
    const v9Flags = baseHeader[6];
    if (
        baseHeader[3] !== COMPACT_V9_INDEX_FORMAT_VERSION ||
        (v9Flags & V9_FLAG_SORTED_FC_KEYS) === 0
    ) {
        return null;
    }
    const useUniformSequence = (v9Flags & V9_FLAG_UNIFORM_SEQUENCE) !== 0;
    const noReadings = (v9Flags & V9_FLAG_NO_READINGS) !== 0;
    const useU8KeyLengths = (v9Flags & V9_FLAG_U8_KEY_LENGTHS) !== 0;
    const useCompactKanaKeys = (v9Flags & V9_FLAG_COMPACT_KANA_KEYS) !== 0;
    const storedKeyBytesLength = baseHeader[7];
    const alignedKeyBytesLength = align4(storedKeyBytesLength);
    if (BASE_HEADER_BYTES + alignedKeyBytesLength > baseLength) { return null; }
    const storedKeyBytes = bytes.subarray(baseOffset + BASE_HEADER_BYTES, baseOffset + BASE_HEADER_BYTES + storedKeyBytesLength);
    /** @type {ReturnType<typeof parseSortedFcKeyContainer>} */
    let container;
    try {
        container = parseSortedFcKeyContainer(storedKeyBytes, keyCount, keyBytesLength);
    } catch {
        return null;
    }
    const maxKeyLen = useU8KeyLengths ? 255 : (U16_NULL - 1);
    /** @type {Set<number>} */
    const neededBuckets = new Set();
    /** @type {Array<{bucketIndex: number, src: Uint8Array, maxOutputSize: number}>} */
    const buckets = [];
    for (let q = 0; q < exactQueryKeys.length; ++q) {
        const rawBytes = exactQueryKeys[q].bytes;
        if (rawBytes.byteLength === 0 || rawBytes.byteLength > maxKeyLen) { continue; }
        const qBytes = useCompactKanaKeys ? encodeCompactKanaUtf8(rawBytes) : rawBytes;
        if (qBytes === null) { continue; }
        const b = findSortedFcBucketForQuery(container, qBytes);
        if (b < 0 || neededBuckets.has(b)) { continue; }
        neededBuckets.add(b);
        buckets.push({
            bucketIndex: b,
            src: container.compPayload.subarray(container.bucketCompOffsets[b], container.bucketCompOffsets[b + 1]),
            maxOutputSize: container.bucketRawLengths[b],
        });
    }
    if (skipBaseColumnsIfNoBuckets && buckets.length === 0) {
        return null;
    }
    /** @type {{src: Uint8Array, maxOutputSize: number}|null} */
    let baseColumns = null;
    if ((v9Flags & V9_FLAG_ZSTD_BASE_COLUMNS) !== 0) {
        const baseRowColumns = 1 + (noReadings ? 0 : 1) + (useUniformSequence ? 0 : 1);
        // `V9_FLAG_SORTED_FC_KEYS` never stores `keyLengths` inside `baseColumns`.
        const rawColsByteLength = align4(rowCount * baseRowColumns * 2) + (sequenceKeyCount * 4);
        const colsStartRelative = BASE_HEADER_BYTES + alignedKeyBytesLength;
        if (colsStartRelative + 4 <= baseLength) {
            const compressedColsLength = new DataView(bytes.buffer, bytes.byteOffset + baseOffset + colsStartRelative, 4).getUint32(0, true);
            if (
                compressedColsLength > 0 &&
                compressedColsLength < rawColsByteLength &&
                baseLength === colsStartRelative + 4 + align4(compressedColsLength)
            ) {
                baseColumns = {
                    src: bytes.subarray(baseOffset + colsStartRelative + 4, baseOffset + colsStartRelative + 4 + compressedColsLength),
                    maxOutputSize: rawColsByteLength,
                };
            }
        }
    }
    return buckets.length === 0 && baseColumns === null ? null : {buckets, baseColumns};
}

/**
 * Extracts Zstd-compressed keyBytes and delta baseColumns slices from a
 * validated non-`SORTED_FC` v9 persisted lookup index payload so callers can
 * decompress multiple cached chunks in parallel across decode workers.
 * @param {Uint8Array} bytes
 * @returns {{keyBytes: {src: Uint8Array, maxOutputSize: number, isCompactKana?: boolean}|null, baseColumns: {src: Uint8Array, maxOutputSize: number}|null}|null}
 */
export function inspectPersistedTermLookupZstdSections(bytes) {
    if (bytes.byteLength < CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES || (bytes.byteOffset & 3) !== 0) {
        return null;
    }
    const containerHeader = new Uint32Array(bytes.buffer, bytes.byteOffset, CONTAINER_HEADER_U32_COUNT);
    const formatVersion = containerHeader[1];
    const baseLength = containerHeader[2];
    const derivedLength = containerHeader[3];
    if (
        containerHeader[0] !== CONTAINER_MAGIC ||
        formatVersion !== COMPACT_V9_INDEX_FORMAT_VERSION ||
        baseLength < BASE_HEADER_BYTES ||
        (baseLength & 3) !== 0 ||
        (derivedLength & 3) !== 0 ||
        CONTAINER_HEADER_BYTES + baseLength + derivedLength !== bytes.byteLength
    ) {
        return null;
    }
    const baseOffset = CONTAINER_HEADER_BYTES;
    const baseHeader = new Uint32Array(bytes.buffer, bytes.byteOffset + baseOffset, BASE_HEADER_U32_COUNT);
    const rowCount = baseHeader[0];
    const keyCount = baseHeader[1];
    const keyBytesLength = baseHeader[2];
    const sequenceKeyCount = baseHeader[4];
    const v9Flags = baseHeader[6];
    if (
        baseHeader[3] !== COMPACT_V9_INDEX_FORMAT_VERSION ||
        (v9Flags & V9_FLAG_SORTED_FC_KEYS) !== 0 ||
        (v9Flags & (V9_FLAG_ZSTD_KEYS | V9_FLAG_ZSTD_BASE_COLUMNS)) === 0
    ) {
        return null;
    }
    const useUniformSequence = (v9Flags & V9_FLAG_UNIFORM_SEQUENCE) !== 0;
    const noReadings = (v9Flags & V9_FLAG_NO_READINGS) !== 0;
    const useU8KeyLengths = (v9Flags & V9_FLAG_U8_KEY_LENGTHS) !== 0;
    const useLz4Keys = (v9Flags & V9_FLAG_LZ4_KEYS) !== 0;
    const useZstdKeys = (v9Flags & V9_FLAG_ZSTD_KEYS) !== 0;
    const useCompactKanaKeys = (v9Flags & V9_FLAG_COMPACT_KANA_KEYS) !== 0;
    const useZstdBaseColumns = (v9Flags & V9_FLAG_ZSTD_BASE_COLUMNS) !== 0;
    const storedKeyBytesLength = (useLz4Keys || useZstdKeys) ? baseHeader[7] : keyBytesLength;
    const alignedKeyBytesLength = align4(storedKeyBytesLength);
    if (BASE_HEADER_BYTES + alignedKeyBytesLength > baseLength) { return null; }
    /** @type {{src: Uint8Array, maxOutputSize: number, isCompactKana?: boolean}|null} */
    let keyBytes = null;
    if (useZstdKeys && storedKeyBytesLength > 0 && storedKeyBytesLength < keyBytesLength) {
        keyBytes = {
            src: bytes.subarray(baseOffset + BASE_HEADER_BYTES, baseOffset + BASE_HEADER_BYTES + storedKeyBytesLength),
            maxOutputSize: keyBytesLength,
            ...(useCompactKanaKeys ? {isCompactKana: true} : {}),
        };
    }
    /** @type {{src: Uint8Array, maxOutputSize: number}|null} */
    let baseColumns = null;
    if (useZstdBaseColumns) {
        const baseRowColumns = 1 + (noReadings ? 0 : 1) + (useUniformSequence ? 0 : 1);
        const keyLengthsBytes = useU8KeyLengths ? align4(keyCount) : (keyCount * 2);
        const rawColsByteLength = align4(keyLengthsBytes + (rowCount * baseRowColumns * 2)) + (sequenceKeyCount * 4);
        const colsStartRelative = BASE_HEADER_BYTES + alignedKeyBytesLength;
        if (colsStartRelative + 4 <= baseLength) {
            const compressedColsLength = new DataView(bytes.buffer, bytes.byteOffset + baseOffset + colsStartRelative, 4).getUint32(0, true);
            if (
                compressedColsLength > 0 &&
                compressedColsLength < rawColsByteLength &&
                baseLength === colsStartRelative + 4 + align4(compressedColsLength)
            ) {
                baseColumns = {
                    src: bytes.subarray(
                        baseOffset + colsStartRelative + 4,
                        baseOffset + colsStartRelative + 4 + compressedColsLength,
                    ),
                    maxOutputSize: rawColsByteLength,
                };
            }
        }
    }
    return (keyBytes !== null || baseColumns !== null) ? {keyBytes, baseColumns} : null;
}

/**
 * Checks whether a persisted v9 lookup index base uses Zstd-compressed keys
 * or columns so callers can ensure the Zstd decoder is initialized first.
 * @param {Uint8Array} base
 * @returns {boolean}
 */
export function persistedTermLookupBaseUsesZstdKeys(base) {
    if (base.byteLength < BASE_HEADER_BYTES) { return false; }
    const view = new DataView(base.buffer, base.byteOffset, BASE_HEADER_BYTES);
    return (
        view.getUint32(12, true) === COMPACT_V9_INDEX_FORMAT_VERSION &&
        (view.getUint32(24, true) & (V9_FLAG_ZSTD_KEYS | V9_FLAG_ZSTD_BASE_COLUMNS)) !== 0
    );
}

/**
 * Encodes canonical UTF-8 bytes into lossless Compact UTF-8 Kana.
 * Returns null if `bytes` contains invalid or truncated UTF-8.
 * @param {Uint8Array} bytes
 * @returns {Uint8Array|null}
 */
export function encodeCompactKanaUtf8(bytes) {
    const len = bytes.byteLength;
    let outLen = 0;
    for (let i = 0; i < len;) {
        const b0 = bytes[i];
        if (b0 < 0x80) {
            ++outLen;
            ++i;
        } else if (b0 === 0xe3) {
            if (len - i < 3) { return null; }
            const b1 = bytes[i + 1];
            const b2 = bytes[i + 2];
            if ((b2 & 0xc0) !== 0x80) { return null; }
            if (b1 === 0x81) {
                ++outLen;
            } else if (b1 === 0x82 || b1 === 0x83) {
                outLen += 2;
            } else if ((b1 & 0xc0) === 0x80) {
                outLen += 3;
            } else {
                return null;
            }
            i += 3;
        } else if (b0 >= 0xe0 && b0 <= 0xef) {
            if (len - i < 3) { return null; }
            const b1 = bytes[i + 1];
            const b2 = bytes[i + 2];
            if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b0 === 0xe0 && b1 < 0xa0) || (b0 === 0xed && b1 > 0x9f)) { return null; }
            outLen += 3;
            i += 3;
        } else if (b0 >= 0xc2 && b0 <= 0xdf) {
            if (len - i < 2 || (bytes[i + 1] & 0xc0) !== 0x80) { return null; }
            outLen += 2;
            i += 2;
        } else if (b0 >= 0xf0 && b0 <= 0xf4) {
            if (len - i < 4) { return null; }
            const b1 = bytes[i + 1];
            const b2 = bytes[i + 2];
            const b3 = bytes[i + 3];
            if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80 || (b0 === 0xf0 && b1 < 0x90) || (b0 === 0xf4 && b1 > 0x8f)) { return null; }
            outLen += 4;
            i += 4;
        } else {
            return null;
        }
    }
    if (outLen === len) { return bytes; }
    const out = new Uint8Array(outLen);
    let wp = 0;
    for (let i = 0; i < len;) {
        const b0 = bytes[i];
        if (b0 < 0x80) {
            out[wp++] = b0;
            ++i;
        } else if (b0 === 0xe3 && bytes[i + 1] === 0x81) {
            out[wp++] = bytes[i + 2];
            i += 3;
        } else if (b0 === 0xe3 && (bytes[i + 1] === 0x82 || bytes[i + 1] === 0x83)) {
            out[wp++] = bytes[i + 1] === 0x82 ? 0xc0 : 0xc1;
            out[wp++] = bytes[i + 2];
            i += 3;
        } else if (b0 <= 0xdf) {
            out[wp++] = b0;
            out[wp++] = bytes[i + 1];
            i += 2;
        } else if (b0 <= 0xef) {
            out[wp++] = b0;
            out[wp++] = bytes[i + 1];
            out[wp++] = bytes[i + 2];
            i += 3;
        } else {
            out[wp++] = b0;
            out[wp++] = bytes[i + 1];
            out[wp++] = bytes[i + 2];
            out[wp++] = bytes[i + 3];
            i += 4;
        }
    }
    return out;
}

/**
 * Strictly expands Compact UTF-8 Kana bytes back into canonical UTF-8.
 * @param {Uint8Array} src
 * @param {number|null} [expectedUtf8Length=null]
 * @returns {Uint8Array|null}
 */
function decodeCompactKanaUtf8(src, expectedUtf8Length = null) {
    if (
        expectedUtf8Length !== null &&
        src.byteLength >= 1024 &&
        typeof nativeLookupAccelerators?.decodeCompactKana === 'function'
    ) {
        return nativeLookupAccelerators.decodeCompactKana(src, expectedUtf8Length);
    }
    const len = src.byteLength;
    let outLen = 0;
    for (let i = 0; i < len;) {
        const b0 = src[i];
        if (b0 < 0x80) {
            ++outLen;
            ++i;
        } else if (b0 < 0xc0) {
            outLen += 3;
            ++i;
        } else if (b0 === 0xc0 || b0 === 0xc1) {
            if (len - i < 2 || (src[i + 1] & 0xc0) !== 0x80) { return null; }
            outLen += 3;
            i += 2;
        } else if (b0 >= 0xc2 && b0 <= 0xdf) {
            if (len - i < 2 || (src[i + 1] & 0xc0) !== 0x80) { return null; }
            outLen += 2;
            i += 2;
        } else if (b0 >= 0xe0 && b0 <= 0xef) {
            if (len - i < 3) { return null; }
            const b1 = src[i + 1];
            const b2 = src[i + 2];
            if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b0 === 0xe0 && b1 < 0xa0) || (b0 === 0xed && b1 > 0x9f)) { return null; }
            outLen += 3;
            i += 3;
        } else if (b0 >= 0xf0 && b0 <= 0xf4) {
            if (len - i < 4) { return null; }
            const b1 = src[i + 1];
            const b2 = src[i + 2];
            const b3 = src[i + 3];
            if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80 || (b0 === 0xf0 && b1 < 0x90) || (b0 === 0xf4 && b1 > 0x8f)) { return null; }
            outLen += 4;
            i += 4;
        } else {
            return null;
        }
    }
    if (expectedUtf8Length !== null && outLen !== expectedUtf8Length) { return null; }
    if (outLen === len) { return src; }
    const out = new Uint8Array(outLen);
    let wp = 0;
    for (let i = 0; i < len;) {
        const b0 = src[i];
        if (b0 < 0x80) {
            out[wp++] = b0;
            ++i;
        } else if (b0 < 0xc0) {
            out[wp++] = 0xe3;
            out[wp++] = 0x81;
            out[wp++] = b0;
            ++i;
        } else if (b0 === 0xc0 || b0 === 0xc1) {
            out[wp++] = 0xe3;
            out[wp++] = b0 === 0xc0 ? 0x82 : 0x83;
            out[wp++] = src[i + 1];
            i += 2;
        } else if (b0 <= 0xdf) {
            out[wp++] = b0;
            out[wp++] = src[i + 1];
            i += 2;
        } else if (b0 <= 0xef) {
            out[wp++] = b0;
            out[wp++] = src[i + 1];
            out[wp++] = src[i + 2];
            i += 3;
        } else {
            out[wp++] = b0;
            out[wp++] = src[i + 1];
            out[wp++] = src[i + 2];
            out[wp++] = src[i + 3];
            i += 4;
        }
    }
    return out;
}

/**
 * Expands Zstd-decompressed Compact UTF-8 Kana lookup keys back to canonical UTF-8.
 * @param {Uint8Array} src
 * @param {number} expectedUtf8Length
 * @returns {Uint8Array}
 * @throws {Error} If decoding or exact length verification fails.
 */
export function decodeCompactKanaLookupKeys(src, expectedUtf8Length) {
    const decoded = decodeCompactKanaUtf8(src, expectedUtf8Length);
    if (decoded === null || decoded.byteLength !== expectedUtf8Length) {
        throw new Error('Invalid Zstd lookup key block');
    }
    return decoded;
}

/**
 * Decodes LZ4- or Zstd-compressed key bytes stored in a v9 lookup index.
 * @param {Uint8Array} src
 * @param {number} uncompressedLength
 * @param {boolean} useZstd
 * @param {boolean} [isCompactKana=false]
 * @returns {Uint8Array}
 * @throws {Error}
 */
export function decodeCompressedLookupKeys(src, uncompressedLength, useZstd, isCompactKana = false) {
    if (!useZstd) {
        return decodeLz4LookupKeys(src, uncompressedLength);
    }
    const decoded = decompressTermContentZstd(src, null, {maxOutputSize: uncompressedLength});
    if (isCompactKana) {
        if (decoded.byteLength === 0 || decoded.byteLength > uncompressedLength) {
            throw new Error('Invalid Zstd lookup key block');
        }
        return decodeCompactKanaLookupKeys(decoded, uncompressedLength);
    }
    if (decoded.byteLength !== uncompressedLength) {
        throw new Error('Invalid Zstd lookup key block');
    }
    return decoded;
}

/**
 * Recompresses the keyBytes and/or delta-encoded baseColumns sections of a v9
 * persisted lookup index using Zstd1 when they shrink relative to the current
 * stored sections, updating the header and preserving any attached native proof.
 * @param {Uint8Array} bytes
 * @param {Uint8Array} rawKeyBytes
 * @param {(content: Uint8Array, dictName: string|null, compressionLevel?: number) => Uint8Array} compressFn
 * @param {boolean} [attachProof=false]
 * @param {Uint8Array|null} [rawDeltaBaseColumns=null]
 * @returns {Uint8Array|null}
 */
export function recompressTermLookupIndexKeysWithZstd(bytes, rawKeyBytes, compressFn, attachProof = false, rawDeltaBaseColumns = null) {
    if (bytes.byteLength < CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES) { return null; }
    const headerView = new DataView(bytes.buffer, bytes.byteOffset, CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES);
    if (
        headerView.getUint32(0, true) !== CONTAINER_MAGIC ||
        headerView.getUint32(4, true) !== COMPACT_V9_INDEX_FORMAT_VERSION
    ) { return null; }
    const oldBaseLength = headerView.getUint32(8, true);
    const derivedLength = headerView.getUint32(12, true);
    if (
        CONTAINER_HEADER_BYTES + oldBaseLength + derivedLength !== bytes.byteLength ||
        headerView.getUint32(CONTAINER_HEADER_BYTES + 12, true) !== COMPACT_V9_INDEX_FORMAT_VERSION
    ) { return null; }
    const keyBytesLength = headerView.getUint32(CONTAINER_HEADER_BYTES + 8, true);
    if (keyBytesLength !== rawKeyBytes.byteLength) { return null; }
    const oldV9Flags = headerView.getUint32(CONTAINER_HEADER_BYTES + 24, true);
    if ((oldV9Flags & (V9_FLAG_SORTED_FC_KEYS | V9_FLAG_COMPACT_KANA_KEYS)) !== 0) { return null; }
    const oldUseLz4Keys = (oldV9Flags & V9_FLAG_LZ4_KEYS) !== 0;
    const oldUseZstdKeys = (oldV9Flags & V9_FLAG_ZSTD_KEYS) !== 0;
    const oldStoredKeyBytesLength = (oldUseLz4Keys || oldUseZstdKeys) ? headerView.getUint32(CONTAINER_HEADER_BYTES + 28, true) : keyBytesLength;
    const oldAlignedKeyBytesLength = align4(oldStoredKeyBytesLength);
    const tailOffset = CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES + oldAlignedKeyBytesLength;
    if (tailOffset > CONTAINER_HEADER_BYTES + oldBaseLength) { return null; }

    /** @type {Uint8Array|null} */
    let zstdKeyBytes = null;
    if (!oldUseZstdKeys && rawKeyBytes.byteLength >= 4096) {
        try {
            const keyCompressionLevel = rawKeyBytes.byteLength <= 768 * 1024 ? 5 : 3;
            const compressed = compressFn(rawKeyBytes, null, keyCompressionLevel);
            if (
                compressed.byteLength > 0 &&
                compressed.byteLength < keyBytesLength &&
                align4(compressed.byteLength) < oldAlignedKeyBytesLength
            ) {
                zstdKeyBytes = compressed;
            }
        } catch (_) {
            zstdKeyBytes = null;
        }
    }

    const oldColsLength = (CONTAINER_HEADER_BYTES + oldBaseLength) - tailOffset;
    const omitDerived = (oldV9Flags & V9_FLAG_OMIT_DERIVED) !== 0 && derivedLength === 0;
    const canCompressBaseColumns = (
        omitDerived &&
        (oldV9Flags & (V9_FLAG_LZ4_BASE_COLUMNS | V9_FLAG_ZSTD_BASE_COLUMNS)) === 0 &&
        rawDeltaBaseColumns instanceof Uint8Array &&
        rawDeltaBaseColumns.byteLength === oldColsLength &&
        oldColsLength >= MIN_V9_LZ4_COLUMNS_BYTES
    );
    /** @type {Uint8Array|null} */
    let zstdColsBytes = null;
    if (canCompressBaseColumns) {
        try {
            const colsCompressionLevel = rawDeltaBaseColumns.byteLength <= 768 * 1024 ? 5 : 3;
            const compressed = compressFn(rawDeltaBaseColumns, null, colsCompressionLevel);
            if (
                compressed.byteLength > 0 &&
                compressed.byteLength + 68 < oldColsLength &&
                (compressed.byteLength + 4) * 10 <= oldColsLength * 9
            ) {
                zstdColsBytes = compressed;
            }
        } catch (_) {
            zstdColsBytes = null;
        }
    }

    if (zstdKeyBytes === null && zstdColsBytes === null) { return null; }

    const newStoredKeyBytesLength = zstdKeyBytes !== null ? zstdKeyBytes.byteLength : oldStoredKeyBytesLength;
    const newAlignedKeyBytesLength = zstdKeyBytes !== null ? align4(newStoredKeyBytesLength) : oldAlignedKeyBytesLength;
    const newColsSectionLength = zstdColsBytes !== null ? (4 + align4(zstdColsBytes.byteLength)) : oldColsLength;
    const newBaseLength = BASE_HEADER_BYTES + newAlignedKeyBytesLength + newColsSectionLength;
    const out = new Uint8Array(CONTAINER_HEADER_BYTES + newBaseLength + derivedLength);
    out.set(bytes.subarray(0, CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES), 0);
    const outView = new DataView(out.buffer, out.byteOffset, CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES);
    let newV9Flags = oldV9Flags;
    if (zstdKeyBytes !== null) {
        newV9Flags = (newV9Flags & ~V9_FLAG_LZ4_KEYS) | V9_FLAG_ZSTD_KEYS;
        outView.setUint32(CONTAINER_HEADER_BYTES + 28, newStoredKeyBytesLength, true);
        out.set(zstdKeyBytes, CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES);
    } else {
        out.set(
            bytes.subarray(CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES, tailOffset),
            CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES,
        );
    }
    const newColsOffset = CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES + newAlignedKeyBytesLength;
    if (zstdColsBytes !== null) {
        newV9Flags |= V9_FLAG_ZSTD_BASE_COLUMNS;
        new DataView(out.buffer, out.byteOffset + newColsOffset, 4).setUint32(0, zstdColsBytes.byteLength, true);
        out.set(zstdColsBytes, newColsOffset + 4);
    } else {
        out.set(bytes.subarray(tailOffset, tailOffset + oldColsLength), newColsOffset);
    }
    if (derivedLength > 0) {
        out.set(
            bytes.subarray(CONTAINER_HEADER_BYTES + oldBaseLength, CONTAINER_HEADER_BYTES + oldBaseLength + derivedLength),
            CONTAINER_HEADER_BYTES + newBaseLength,
        );
    }
    outView.setUint32(8, newBaseLength, true);
    outView.setUint32(CONTAINER_HEADER_BYTES + 24, newV9Flags, true);

    const oldProof = getNativeTermLookupEncoding(bytes);
    if (oldProof !== null || attachProof) {
        const derivedHash = oldProof !== null ?
            oldProof.derivedHash :
            (derivedLength === 0 ? 0 : hashTermLookupKeyBytes(out.subarray(CONTAINER_HEADER_BYTES + newBaseLength)));
        rememberNativeTermLookupEncoding(out, {
            baseLength: newBaseLength,
            derivedLength,
            baseHash: hashTermLookupKeyBytes(out.subarray(CONTAINER_HEADER_BYTES, CONTAINER_HEADER_BYTES + newBaseLength)),
            derivedHash,
        });
    }
    return out;
}

/**
 * Decodes LZ4-compressed lookup key bytes using the native WASM accelerator
 * when loaded, falling back to pure JavaScript.
 * @param {Uint8Array} src
 * @param {number} uncompressedLength
 * @returns {Uint8Array}
 * @throws {Error} If the compressed key block is invalid or truncated.
 */
export function decodeLz4LookupKeys(src, uncompressedLength) {
    if (!Number.isSafeInteger(uncompressedLength) || uncompressedLength <= 0) {
        throw new Error('Invalid persisted term lookup LZ4 key length');
    }
    const nativeResult = typeof nativeLookupAccelerators?.decompressLz4 === 'function' ?
        nativeLookupAccelerators.decompressLz4(src, uncompressedLength) :
        null;
    if (nativeResult !== null) { return nativeResult; }
    const jsResult = lz4DecompressLookupKeysJs(src, uncompressedLength);
    if (jsResult === null) {
        throw new Error('Invalid persisted term lookup LZ4 key block');
    }
    return jsResult;
}

/**
 * Zigzag the signed row and sequence deltas, keeping like-significance
 * bytes together for Zstd. The key-length prefix stays directly readable
 * by the import route. The native writer's scratch remains untouched.
 * @param {Uint8Array} src
 * @param {number} flags
 * @param {number} rowCount
 * @param {number} keyCount Zero for sorted keys, which omit key lengths.
 * @returns {Uint8Array}
 */
export function encodeV9DeltaPlanes(src, flags, rowCount, keyCount) {
    const start = (flags & V9_FLAG_U8_KEY_LENGTHS) !== 0 ? align4(keyCount) : keyCount * 2;
    const n = rowCount * ((flags & V9_FLAG_NO_READINGS) !== 0 ? 2 : 3);
    const seqStart = align4(start + n * 2);
    const out = new Uint8Array(src.byteLength);
    out.set(src.subarray(0, start));
    const rows = new Int16Array(src.buffer, src.byteOffset + start, n);
    for (let i = 0; i < n; ++i) {
        const v = (rows[i] << 1) ^ (rows[i] >> 15);
        out[start + i] = v;
        out[start + n + i] = v >>> 8;
    }
    const m = (src.byteLength - seqStart) / 4;
    const sequences = new Int32Array(src.buffer, src.byteOffset + seqStart, m);
    for (let i = 0; i < m; ++i) {
        const v = (sequences[i] << 1) ^ (sequences[i] >> 31);
        out[seqStart + i] = v;
        out[seqStart + m + i] = v >>> 8;
        out[seqStart + 2 * m + i] = v >>> 16;
        out[seqStart + 3 * m + i] = v >>> 24;
    }
    return out;
}

/**
 * JS fallback when the native decoder cannot restore planes in its scratch.
 * A predecoded frame may be shared by a planner and several exact queries.
 * @param {Uint8Array} src
 * @param {number} start
 * @param {number} rowCount
 * @param {boolean} noReadings
 * @returns {Uint8Array}
 */
function restoreV9DeltaPlanes(src, start, rowCount, noReadings) {
    const n = rowCount * (noReadings ? 2 : 3);
    const seqStart = align4(start + n * 2);
    const out = new Uint8Array(src.byteLength);
    out.set(src.subarray(0, start));
    const rows = new Int16Array(out.buffer, start, n);
    for (let i = 0; i < n; ++i) {
        const v = src[start + i] | (src[start + n + i] << 8);
        rows[i] = (v >>> 1) ^ -(v & 1);
    }
    const m = (src.byteLength - seqStart) / 4;
    const sequences = new Int32Array(out.buffer, seqStart, m);
    for (let i = 0; i < m; ++i) {
        const v = (
            src[seqStart + i] | (src[seqStart + m + i] << 8) |
            (src[seqStart + 2 * m + i] << 16) | (src[seqStart + 3 * m + i] << 24)
        );
        sequences[i] = (v >>> 1) ^ -(v & 1);
    }
    return out;
}

/**
 * Decodes LZ4- or Zstd-delta compressed v9 base columns using native WASM
 * when loaded (for LZ4), falling back to pure JavaScript delta reconstruction.
 * @param {Uint8Array} src
 * @param {number} uncompressedLength
 * @param {number} keyLengthsBytes
 * @param {number} rowCount
 * @param {boolean} noReadings
 * @param {boolean} useUniformSequence
 * @param {boolean} [useZstd=false]
 * @param {boolean} [alreadyDecompressed=false]
 * @param {boolean} [deltaSequenceKeys=false]
 * @param {boolean} [deltaPlanes=false]
 * @returns {Uint8Array}
 * @throws {Error} If the compressed columns block is invalid or truncated.
 */
export function decodeV9BaseColumns(
    src,
    uncompressedLength,
    keyLengthsBytes,
    rowCount,
    noReadings,
    useUniformSequence,
    useZstd = false,
    alreadyDecompressed = false,
    deltaSequenceKeys = false,
    deltaPlanes = false,
) {
    if (!Number.isSafeInteger(uncompressedLength) || uncompressedLength <= 0) {
        throw new Error('Invalid persisted term lookup compressed base columns length');
    }
    const zstdDecoded = useZstd ?
        (alreadyDecompressed ? src : decodeCompressedLookupKeys(src, uncompressedLength, true)) :
        null;
    if (typeof nativeLookupAccelerators?.decodeBaseColumns === 'function') {
        const nativeResult = nativeLookupAccelerators.decodeBaseColumns(
            zstdDecoded ?? src,
            uncompressedLength,
            keyLengthsBytes,
            rowCount,
            noReadings,
            useUniformSequence,
            useZstd,
            deltaSequenceKeys,
            deltaPlanes,
        );
        if (nativeResult !== null) { return nativeResult; }
    }
    const decoded = zstdDecoded !== null ?
        (deltaPlanes ? restoreV9DeltaPlanes(zstdDecoded, keyLengthsBytes, rowCount, noReadings) : new Uint8Array(zstdDecoded)) :
        lz4DecompressLookupKeysJs(src, uncompressedLength);
    if (decoded === null) {
        throw new Error('Invalid persisted term lookup compressed base columns block');
    }
    let cur = keyLengthsBytes;
    const expr = new Uint16Array(decoded.buffer, decoded.byteOffset + cur, rowCount);
    cur += rowCount * 2;
    let read = null;
    if (!noReadings) {
        read = new Uint16Array(decoded.buffer, decoded.byteOffset + cur, rowCount);
        cur += rowCount * 2;
    }
    let seq = null;
    let seqKeys = null;
    if (!useUniformSequence) {
        seq = new Uint16Array(decoded.buffer, decoded.byteOffset + cur, rowCount);
        cur += rowCount * 2;
        if (deltaSequenceKeys) {
            const alignedCur = align4(cur);
            if (alignedCur < decoded.byteLength) {
                if (((decoded.byteLength - alignedCur) & 3) !== 0) {
                    throw new Error('Invalid persisted term lookup delta sequence keys');
                }
                seqKeys = new Int32Array(decoded.buffer, decoded.byteOffset + alignedCur, (decoded.byteLength - alignedCur) >>> 2);
            }
        }
    }
    undoV9BaseColumnDeltas(expr, read, seq, seqKeys, rowCount);
    return decoded;
}

/**
 * Reconstructs and validates derived hash/posting tables from an authoritative
 * base section when V9_FLAG_OMIT_DERIVED is set. Pure-JS fallback for when the
 * native WASM builder is unavailable.
 * @param {Uint8Array} keyBytes
 * @param {Uint8Array|Uint16Array} keyLengths
 * @param {number} keyCount
 * @param {Uint16Array} expressionKeys
 * @param {number} rowCount
 * @param {Uint16Array} readingKeys
 * @param {number} readingPostingCount
 * @param {boolean} noReadings
 * @param {Int32Array|Float64Array} sequenceKeys
 * @param {number} sequenceKeyCount
 * @param {Uint16Array} sequenceRowKeys
 * @param {boolean} useUniformSequence
 * @param {number} keySlotCount
 * @param {number} sequenceSlotCount
 * @returns {{keyOffsets: Uint32Array, keyHeads: Uint16Array, keyNext: Uint16Array, expressionPostingOffsets: Uint16Array, expressionPostingRows: Uint16Array, readingPostingOffsets: Uint16Array, readingPostingRows: Uint16Array, sequenceHeads: Uint16Array, sequenceNext: Uint16Array, sequencePostingOffsets: Uint16Array, sequencePostingRows: Uint16Array}}
 * @throws {Error} If any base column invariant is violated.
 */
function buildDerivedFromBaseJs(
    keyBytes,
    keyLengths,
    keyCount,
    expressionKeys,
    rowCount,
    readingKeys,
    readingPostingCount,
    noReadings,
    sequenceKeys,
    sequenceKeyCount,
    sequenceRowKeys,
    useUniformSequence,
    keySlotCount,
    sequenceSlotCount,
) {
    const keyBytesLength = keyBytes.byteLength;
    const keyOffsets = new Uint32Array(keyCount + 1);
    const keyHeads = new Uint16Array(keySlotCount);
    keyHeads.fill(U16_NULL);
    const keyNext = new Uint16Array(keyCount);
    const keySlotMask = keySlotCount - 1;
    let byteOff = 0;
    for (let k = 0; k < keyCount; ++k) {
        const len = keyLengths[k];
        if (len === 0 || byteOff + len > keyBytesLength) {
            throw new Error('Invalid persisted term lookup key boundary');
        }
        keyOffsets[k] = byteOff;
        const slot = hashByteRange(keyBytes, byteOff, byteOff + len) & keySlotMask;
        keyNext[k] = keyHeads[slot];
        keyHeads[slot] = k;
        byteOff += len;
    }
    if (byteOff !== keyBytesLength) {
        throw new Error('Invalid persisted term lookup key arena');
    }
    keyOffsets[keyCount] = byteOff;

    const expressionPostingOffsets = new Uint16Array(keyCount + 1);
    const expressionPostingRows = new Uint16Array(rowCount);
    const readingPostingOffsets = noReadings ? EMPTY_U16 : new Uint16Array(keyCount + 1);
    const readingPostingRows = noReadings ? EMPTY_U16 : new Uint16Array(readingPostingCount);
    const sequenceHeads = useUniformSequence ? EMPTY_U16 : new Uint16Array(sequenceSlotCount);
    const sequenceNext = useUniformSequence ? EMPTY_U16 : new Uint16Array(sequenceKeyCount);
    const sequencePostingOffsets = useUniformSequence ? EMPTY_U16 : new Uint16Array(sequenceKeyCount + 1);

    if (useUniformSequence) {
        if (sequenceKeyCount > 1 || (sequenceKeyCount === 1 && (!Number.isSafeInteger(sequenceKeys[0]) || sequenceKeys[0] < 0))) {
            throw new Error('Invalid persisted uniform sequence lookup key');
        }
    } else {
        sequenceHeads.fill(U16_NULL);
        const seqSlotMask = sequenceSlotCount - 1;
        for (let k = 0; k < sequenceKeyCount; ++k) {
            const value = sequenceKeys[k];
            if (!Number.isSafeInteger(value) || value < 0) {
                throw new Error('Invalid persisted term lookup sequence key');
            }
            const slot = hashSequence(value) & seqSlotMask;
            for (let prev = sequenceHeads[slot]; prev !== U16_NULL; prev = sequenceNext[prev]) {
                if (sequenceKeys[prev] === value) {
                    throw new Error('Duplicate persisted term lookup sequence key');
                }
            }
            sequenceNext[k] = sequenceHeads[slot];
            sequenceHeads[slot] = k;
        }
    }

    let actualReadingCount = 0;
    let actualSeqCount = 0;
    for (let row = 0; row < rowCount; ++row) {
        const ek = expressionKeys[row];
        if (ek >= keyCount) {
            throw new Error('Invalid persisted term lookup expression key');
        }
        ++expressionPostingOffsets[ek + 1];
        if (!noReadings) {
            const rk = readingKeys[row];
            if (rk !== U16_NULL) {
                if (rk >= keyCount) {
                    throw new Error('Invalid persisted term lookup reading key');
                }
                ++readingPostingOffsets[rk + 1];
                ++actualReadingCount;
            }
        }
        if (!useUniformSequence) {
            const sk = sequenceRowKeys[row];
            if (sk !== U16_NULL) {
                if (sk >= sequenceKeyCount) {
                    throw new Error('Invalid persisted term lookup sequence row key');
                }
                ++sequencePostingOffsets[sk + 1];
                ++actualSeqCount;
            }
        }
    }
    if (actualReadingCount !== readingPostingCount) {
        throw new Error('Incomplete persisted term lookup posting rows');
    }
    for (let k = 1; k <= keyCount; ++k) {
        expressionPostingOffsets[k] += expressionPostingOffsets[k - 1];
    }
    if (!noReadings && actualReadingCount > 0) {
        for (let k = 1; k <= keyCount; ++k) {
            readingPostingOffsets[k] += readingPostingOffsets[k - 1];
        }
    }
    const sequencePostingRows = useUniformSequence ? EMPTY_U16 : new Uint16Array(actualSeqCount);
    if (!useUniformSequence) {
        for (let k = 0; k < sequenceKeyCount; ++k) {
            if (sequencePostingOffsets[k + 1] === 0) {
                throw new Error('Unused persisted term lookup sequence key');
            }
        }
        for (let k = 1; k <= sequenceKeyCount; ++k) {
            sequencePostingOffsets[k] += sequencePostingOffsets[k - 1];
        }
    }
    for (let row = rowCount - 1; row >= 0; --row) {
        const ek = expressionKeys[row];
        expressionPostingRows[--expressionPostingOffsets[ek + 1]] = row;
        if (!noReadings) {
            const rk = readingKeys[row];
            if (rk !== U16_NULL) {
                readingPostingRows[--readingPostingOffsets[rk + 1]] = row;
            }
        }
        if (!useUniformSequence) {
            const sk = sequenceRowKeys[row];
            if (sk !== U16_NULL) {
                sequencePostingRows[sequencePostingOffsets[sk]++] = row;
            }
        }
    }
    for (let k = 0; k < keyCount; ++k) { expressionPostingOffsets[k] = expressionPostingOffsets[k + 1]; }
    expressionPostingOffsets[keyCount] = rowCount;
    if (!noReadings && actualReadingCount > 0) {
        for (let k = 0; k < keyCount; ++k) { readingPostingOffsets[k] = readingPostingOffsets[k + 1]; }
        readingPostingOffsets[keyCount] = actualReadingCount;
    }
    if (!useUniformSequence && actualSeqCount > 0) {
        for (let k = sequenceKeyCount; k > 0; --k) { sequencePostingOffsets[k] = sequencePostingOffsets[k - 1]; }
        sequencePostingOffsets[0] = 0;
    }
    return {
        keyOffsets,
        keyHeads,
        keyNext,
        expressionPostingOffsets,
        expressionPostingRows,
        readingPostingOffsets,
        readingPostingRows,
        sequenceHeads,
        sequenceNext,
        sequencePostingOffsets,
        sequencePostingRows,
    };
}

/**
 * Resolves a bounded batch of exact queries directly against an omit-derived
 * v9 base section without hashing every key or building full posting tables.
 * @param {Uint8Array} keyBytes
 * @param {Uint8Array|Uint16Array} keyLengths
 * @param {number} keyCount
 * @param {Uint16Array} expressionKeys
 * @param {number} rowCount
 * @param {Uint16Array} readingKeys
 * @param {number} readingPostingCount
 * @param {boolean} noReadings
 * @param {Int32Array|Float64Array} sequenceKeys
 * @param {number} sequenceKeyCount
 * @param {Uint16Array} sequenceRowKeys
 * @param {boolean} useUniformSequence
 * @param {Array<{bytes: Uint8Array, hash: number}>} exactQueryKeys
 * @param {boolean} hasNativeWriterProof
 * @returns {{hasMatch: boolean, keyOffsets: Uint32Array, exactOnlyMatches: Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>}}
 * @throws {Error} If any base column invariant is violated.
 */
function queryBaseExactJs(
    keyBytes,
    keyLengths,
    keyCount,
    expressionKeys,
    rowCount,
    readingKeys,
    readingPostingCount,
    noReadings,
    sequenceKeys,
    sequenceKeyCount,
    sequenceRowKeys,
    useUniformSequence,
    exactQueryKeys,
    hasNativeWriterProof,
) {
    const keyBytesLength = keyBytes.byteLength;
    let lenMaskLo = 0;
    let lenMaskHi = 0;
    let hasLongQuery = false;
    /** @type {Array<{bytes: Uint8Array, hash: number}>} */
    const activeQueries = [];
    for (let i = 0; i < exactQueryKeys.length; ++i) {
        const q = exactQueryKeys[i];
        const qLen = q.bytes.byteLength;
        if (qLen === 0) { continue; }
        activeQueries.push(q);
        if (qLen < 32) {
            lenMaskLo |= (1 << qLen);
        } else if (qLen < 64) {
            lenMaskHi |= (1 << (qLen - 32));
        } else {
            hasLongQuery = true;
        }
    }

    /** @type {Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>} */
    const exactOnlyMatches = [];
    /** @type {Map<number, {bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>|null} */
    let matchedKeyMap = null;
    let singleMatchedKey = -1;
    /** @type {{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}|null} */
    let singleMatchedEntry = null;
    let minMatchedKey = 0xffff;
    let maxMatchedKey = -1;

    let byteOff = 0;
    const activeCount = activeQueries.length;
    if (activeCount === 1) {
        const q0 = activeQueries[0];
        const q0Bytes = q0.bytes;
        const q0Len = q0Bytes.byteLength;
        const q0First = q0Bytes[0];
        for (let k = 0; k < keyCount; ++k) {
            const len = keyLengths[k];
            if (len === 0 || byteOff + len > keyBytesLength) {
                throw new Error('Invalid persisted term lookup key boundary');
            }
            if (len === q0Len && keyBytes[byteOff] === q0First) {
                let eq = true;
                for (let b = 1; b < q0Len; ++b) {
                    if (keyBytes[byteOff + b] !== q0Bytes[b]) {
                        eq = false;
                        break;
                    }
                }
                if (eq) {
                    if (singleMatchedEntry === null) {
                        const created = {bytes: q0Bytes, hash: q0.hash, expressionRows: [], readingRows: []};
                        exactOnlyMatches.push(created);
                        singleMatchedKey = k;
                        singleMatchedEntry = created;
                        minMatchedKey = k;
                        maxMatchedKey = k;
                    } else {
                        if (matchedKeyMap === null) {
                            matchedKeyMap = new Map([[singleMatchedKey, singleMatchedEntry]]);
                            singleMatchedKey = -1;
                        }
                        matchedKeyMap.set(k, singleMatchedEntry);
                        if (k < minMatchedKey) { minMatchedKey = k; }
                        if (k > maxMatchedKey) { maxMatchedKey = k; }
                    }
                }
            }
            byteOff += len;
        }
    } else if (activeCount > 1) {
        /** @type {Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}|null>} */
        const entryByQuery = new Array(activeCount).fill(null);
        for (let k = 0; k < keyCount; ++k) {
            const len = keyLengths[k];
            if (len === 0 || byteOff + len > keyBytesLength) {
                throw new Error('Invalid persisted term lookup key boundary');
            }
            const candidate = len < 32 ?
                ((lenMaskLo & (1 << len)) !== 0) :
                (len < 64 ? ((lenMaskHi & (1 << (len - 32))) !== 0) : hasLongQuery);
            if (candidate) {
                const firstByte = keyBytes[byteOff];
                for (let qi = 0; qi < activeCount; ++qi) {
                    const q = activeQueries[qi];
                    const qBytes = q.bytes;
                    if (qBytes.byteLength !== len || qBytes[0] !== firstByte) { continue; }
                    let eq = true;
                    for (let b = 1; b < len; ++b) {
                        if (keyBytes[byteOff + b] !== qBytes[b]) {
                            eq = false;
                            break;
                        }
                    }
                    if (eq) {
                        let entry = entryByQuery[qi];
                        if (entry === null) {
                            entry = {bytes: qBytes, hash: q.hash, expressionRows: [], readingRows: []};
                            entryByQuery[qi] = entry;
                            exactOnlyMatches.push(entry);
                        }
                        if (matchedKeyMap === null && singleMatchedEntry === null) {
                            singleMatchedKey = k;
                            singleMatchedEntry = entry;
                            minMatchedKey = k;
                            maxMatchedKey = k;
                        } else {
                            if (matchedKeyMap === null && singleMatchedEntry !== null) {
                                matchedKeyMap = new Map([[singleMatchedKey, singleMatchedEntry]]);
                                singleMatchedKey = -1;
                            }
                            matchedKeyMap?.set(k, entry);
                            if (k < minMatchedKey) { minMatchedKey = k; }
                            if (k > maxMatchedKey) { maxMatchedKey = k; }
                        }
                        break;
                    }
                }
            }
            byteOff += len;
        }
    } else {
        for (let k = 0; k < keyCount; ++k) {
            const len = keyLengths[k];
            if (len === 0 || byteOff + len > keyBytesLength) {
                throw new Error('Invalid persisted term lookup key boundary');
            }
            byteOff += len;
        }
    }
    if (byteOff !== keyBytesLength) {
        throw new Error('Invalid persisted term lookup key arena');
    }

    const hasMatch = exactOnlyMatches.length > 0;
    if (!hasNativeWriterProof) {
        if (useUniformSequence) {
            if (sequenceKeyCount > 1 || (sequenceKeyCount === 1 && (!Number.isSafeInteger(sequenceKeys[0]) || sequenceKeys[0] < 0))) {
                throw new Error('Invalid persisted uniform sequence lookup key');
            }
        } else {
            const seenSeq = new Set();
            for (let k = 0; k < sequenceKeyCount; ++k) {
                const value = sequenceKeys[k];
                if (!Number.isSafeInteger(value) || value < 0 || seenSeq.has(value)) {
                    throw new Error('Invalid persisted term lookup sequence key');
                }
                seenSeq.add(value);
            }
        }
    }

    if (!hasMatch) {
        if (!hasNativeWriterProof) {
            let actualReadingCount = 0;
            const usedSeq = useUniformSequence ? null : new Uint8Array(sequenceKeyCount);
            for (let row = 0; row < rowCount; ++row) {
                if (expressionKeys[row] >= keyCount) {
                    throw new Error('Invalid persisted term lookup expression key');
                }
                if (!noReadings) {
                    const rk = readingKeys[row];
                    if (rk !== U16_NULL) {
                        if (rk >= keyCount) { throw new Error('Invalid persisted term lookup reading key'); }
                        ++actualReadingCount;
                    }
                }
                if (usedSeq !== null) {
                    const sk = sequenceRowKeys[row];
                    if (sk !== U16_NULL) {
                        if (sk >= sequenceKeyCount) { throw new Error('Invalid persisted term lookup sequence row key'); }
                        usedSeq[sk] = 1;
                    }
                }
            }
            if (!noReadings && actualReadingCount !== readingPostingCount) {
                throw new Error('Incomplete persisted term lookup posting rows');
            }
            if (usedSeq !== null) {
                for (let k = 0; k < sequenceKeyCount; ++k) {
                    if (usedSeq[k] === 0) { throw new Error('Unused persisted term lookup sequence key'); }
                }
            }
        }
        return {hasMatch: false, keyOffsets: EMPTY_U32, exactOnlyMatches};
    }

    let actualReadingCount = 0;
    const usedSeq = (!useUniformSequence && !hasNativeWriterProof) ? new Uint8Array(sequenceKeyCount) : null;
    if (matchedKeyMap === null && singleMatchedEntry !== null) {
        const targetKey = singleMatchedKey;
        const exprOut = singleMatchedEntry.expressionRows;
        const readOut = singleMatchedEntry.readingRows;
        if (hasNativeWriterProof) {
            for (let row = 0; row < rowCount; ++row) {
                if (expressionKeys[row] === targetKey) { exprOut.push(row); }
            }
            if (!noReadings) {
                for (let row = 0; row < rowCount; ++row) {
                    if (readingKeys[row] === targetKey) { readOut.push(row); }
                }
            }
        } else {
            for (let row = 0; row < rowCount; ++row) {
                const ek = expressionKeys[row];
                if (ek >= keyCount) { throw new Error('Invalid persisted term lookup expression key'); }
                if (ek === targetKey) { exprOut.push(row); }
                if (!noReadings) {
                    const rk = readingKeys[row];
                    if (rk !== U16_NULL) {
                        if (rk >= keyCount) { throw new Error('Invalid persisted term lookup reading key'); }
                        ++actualReadingCount;
                        if (rk === targetKey) { readOut.push(row); }
                    }
                }
                if (usedSeq !== null) {
                    const sk = sequenceRowKeys[row];
                    if (sk !== U16_NULL) {
                        if (sk >= sequenceKeyCount) { throw new Error('Invalid persisted term lookup sequence row key'); }
                        usedSeq[sk] = 1;
                    }
                }
            }
        }
    } else if (matchedKeyMap !== null) {
        for (let row = 0; row < rowCount; ++row) {
            const ek = expressionKeys[row];
            if (!hasNativeWriterProof && ek >= keyCount) {
                throw new Error('Invalid persisted term lookup expression key');
            }
            if (ek >= minMatchedKey && ek <= maxMatchedKey) {
                const entry = matchedKeyMap.get(ek);
                if (typeof entry !== 'undefined') { entry.expressionRows.push(row); }
            }
            if (!noReadings) {
                const rk = readingKeys[row];
                if (rk !== U16_NULL) {
                    if (!hasNativeWriterProof) {
                        if (rk >= keyCount) { throw new Error('Invalid persisted term lookup reading key'); }
                        ++actualReadingCount;
                    }
                    if (rk >= minMatchedKey && rk <= maxMatchedKey) {
                        const entry = matchedKeyMap.get(rk);
                        if (typeof entry !== 'undefined') { entry.readingRows.push(row); }
                    }
                }
            }
            if (usedSeq !== null) {
                const sk = sequenceRowKeys[row];
                if (sk !== U16_NULL) {
                    if (sk >= sequenceKeyCount) { throw new Error('Invalid persisted term lookup sequence row key'); }
                    usedSeq[sk] = 1;
                }
            }
        }
    }
    if (!hasNativeWriterProof) {
        if (!noReadings && actualReadingCount !== readingPostingCount) {
            throw new Error('Incomplete persisted term lookup posting rows');
        }
        if (usedSeq !== null) {
            for (let k = 0; k < sequenceKeyCount; ++k) {
                if (usedSeq[k] === 0) { throw new Error('Unused persisted term lookup sequence key'); }
            }
        }
    }
    const keyOffsets = reconstructKeyOffsets(keyLengths, keyBytesLength);
    return {hasMatch: true, keyOffsets, exactOnlyMatches};
}

/**
 * Compares two unsigned byte spans lexicographically.
 * @param {Uint8Array} a
 * @param {number} aStart
 * @param {number} aEnd
 * @param {Uint8Array} b
 * @param {number} bStart
 * @param {number} bEnd
 * @returns {number}
 */
function compareByteRanges(a, aStart, aEnd, b, bStart, bEnd) {
    const aLen = aEnd - aStart;
    const bLen = bEnd - bStart;
    const minLen = aLen < bLen ? aLen : bLen;
    for (let i = 0; i < minLen; ++i) {
        const diff = a[aStart + i] - b[bStart + i];
        if (diff !== 0) { return diff; }
    }
    return aLen - bLen;
}

/**
 * Parses and strictly validates the bucket directory of a `V9_FLAG_SORTED_FC_KEYS` container.
 * @param {Uint8Array} storedKeyBytes
 * @param {number} keyCount
 * @param {number} keyBytesLength
 * @returns {{
 *   bucketCount: number,
 *   bucketFirstKeyIds: Uint16Array,
 *   bucketFirstKeyByteOffsets: Uint32Array,
 *   bucketCompOffsets: Uint32Array,
 *   bucketRawLengths: Uint32Array,
 *   firstKeysBytes: Uint8Array,
 *   compPayload: Uint8Array,
 * }}
 * @throws {Error} If the sorted front-coded key container header or tables are malformed.
 */
function parseSortedFcKeyContainer(storedKeyBytes, keyCount, keyBytesLength) {
    if (storedKeyBytes.byteLength < 8 || (storedKeyBytes.byteOffset & 3) !== 0) {
        throw new Error('Invalid sorted front-coded lookup key container');
    }
    const header = new Uint32Array(storedKeyBytes.buffer, storedKeyBytes.byteOffset, 2);
    const bucketCount = header[0];
    const firstKeysBytesLength = header[1];
    if (
        bucketCount === 0 ||
        bucketCount > keyCount ||
        bucketCount > MAX_SORTED_FC_KEY_BUCKETS ||
        firstKeysBytesLength === 0 ||
        firstKeysBytesLength > keyBytesLength
    ) {
        throw new Error('Invalid sorted front-coded lookup key bucket dimensions');
    }
    let cursor = 8;
    const idsBytes = align4((bucketCount + 1) * 2);
    const fkOffBytes = (bucketCount + 1) * 4;
    const compOffBytes = (bucketCount + 1) * 4;
    const rawLenBytes = bucketCount * 4;
    const alignedFirstKeysBytes = align4(firstKeysBytesLength);
    const compPayloadStart = cursor + idsBytes + fkOffBytes + compOffBytes + rawLenBytes + alignedFirstKeysBytes;
    if (compPayloadStart >= storedKeyBytes.byteLength) {
        throw new Error('Truncated sorted front-coded lookup key directory');
    }
    const bucketFirstKeyIds = new Uint16Array(storedKeyBytes.buffer, storedKeyBytes.byteOffset + cursor, bucketCount + 1);
    cursor += idsBytes;
    const bucketFirstKeyByteOffsets = new Uint32Array(storedKeyBytes.buffer, storedKeyBytes.byteOffset + cursor, bucketCount + 1);
    cursor += fkOffBytes;
    const bucketCompOffsets = new Uint32Array(storedKeyBytes.buffer, storedKeyBytes.byteOffset + cursor, bucketCount + 1);
    cursor += compOffBytes;
    const bucketRawLengths = new Uint32Array(storedKeyBytes.buffer, storedKeyBytes.byteOffset + cursor, bucketCount);
    cursor += rawLenBytes;
    const firstKeysBytes = storedKeyBytes.subarray(cursor, cursor + firstKeysBytesLength);
    const compPayload = storedKeyBytes.subarray(compPayloadStart);
    if (
        bucketFirstKeyIds[0] !== 0 ||
        bucketFirstKeyIds[bucketCount] !== keyCount ||
        bucketFirstKeyByteOffsets[0] !== 0 ||
        bucketFirstKeyByteOffsets[bucketCount] !== firstKeysBytesLength ||
        bucketCompOffsets[0] !== 0 ||
        bucketCompOffsets[bucketCount] !== compPayload.byteLength
    ) {
        throw new Error('Invalid sorted front-coded lookup key sentinels');
    }
    for (let b = 0; b < bucketCount; ++b) {
        if (
            bucketFirstKeyIds[b + 1] <= bucketFirstKeyIds[b] ||
            bucketFirstKeyByteOffsets[b + 1] <= bucketFirstKeyByteOffsets[b] ||
            bucketCompOffsets[b + 1] <= bucketCompOffsets[b] ||
            bucketRawLengths[b] === 0 ||
            bucketRawLengths[b] > MAX_SORTED_FC_BUCKET_RAW_BYTES
        ) {
            throw new Error('Invalid sorted front-coded lookup key bucket bounds');
        }
        if (
            b > 0 &&
            compareByteRanges(
                firstKeysBytes,
                bucketFirstKeyByteOffsets[b - 1],
                bucketFirstKeyByteOffsets[b],
                firstKeysBytes,
                bucketFirstKeyByteOffsets[b],
                bucketFirstKeyByteOffsets[b + 1],
            ) >= 0
        ) {
            throw new Error('Unsorted front-coded lookup key bucket directory');
        }
    }
    return {
        bucketCount,
        bucketFirstKeyIds,
        bucketFirstKeyByteOffsets,
        bucketCompOffsets,
        bucketRawLengths,
        firstKeysBytes,
        compPayload,
    };
}

/**
 * Checks whether any `exactQueryKeys` exist inside already-decompressed
 * `SORTED_FC` buckets, replacing raw `Uint8Array` entries in
 * `predecodedBuckets` with decoded bucket objects so `querySortedFcBaseExact`
 * reuses them without decoding twice.
 * Returns `false` only when every needed bucket was cleanly decoded and zero
 * query keys matched; returns `true` conservatively on any missing/parse error.
 * @param {Uint8Array} bytes
 * @param {Array<{bytes: Uint8Array, hash: number}>} exactQueryKeys
 * @param {Map<number, Uint8Array|DecodedSortedFcBucket>} predecodedBuckets
 * @param {SortedFcBucketMatchCache|null} [bucketMatchCache=null]
 * @returns {boolean}
 */
export function checkPredecodedSortedFcBucketMatch(bytes, exactQueryKeys, predecodedBuckets, bucketMatchCache = null) {
    if (
        exactQueryKeys.length === 0 ||
        bytes.byteLength < CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES ||
        (bytes.byteOffset & 3) !== 0
    ) {
        return true;
    }
    const containerHeader = new Uint32Array(bytes.buffer, bytes.byteOffset, CONTAINER_HEADER_U32_COUNT);
    const baseLength = containerHeader[2];
    const derivedLength = containerHeader[3];
    if (
        containerHeader[0] !== CONTAINER_MAGIC ||
        containerHeader[1] !== COMPACT_V9_INDEX_FORMAT_VERSION ||
        baseLength < BASE_HEADER_BYTES ||
        (baseLength & 3) !== 0 ||
        (derivedLength & 3) !== 0 ||
        CONTAINER_HEADER_BYTES + baseLength + derivedLength !== bytes.byteLength
    ) {
        return true;
    }
    const baseOffset = CONTAINER_HEADER_BYTES;
    const baseHeader = new Uint32Array(bytes.buffer, bytes.byteOffset + baseOffset, BASE_HEADER_U32_COUNT);
    const keyCount = baseHeader[1];
    const keyBytesLength = baseHeader[2];
    const v9Flags = baseHeader[6];
    if (
        baseHeader[3] !== COMPACT_V9_INDEX_FORMAT_VERSION ||
        (v9Flags & V9_FLAG_SORTED_FC_KEYS) === 0
    ) {
        return true;
    }
    const useU8KeyLengths = (v9Flags & V9_FLAG_U8_KEY_LENGTHS) !== 0;
    const useCompactKanaKeys = (v9Flags & V9_FLAG_COMPACT_KANA_KEYS) !== 0;
    const storedKeyBytesLength = baseHeader[7];
    const alignedKeyBytesLength = align4(storedKeyBytesLength);
    if (BASE_HEADER_BYTES + alignedKeyBytesLength > baseLength) { return true; }
    const storedKeyBytes = bytes.subarray(baseOffset + BASE_HEADER_BYTES, baseOffset + BASE_HEADER_BYTES + storedKeyBytesLength);
    /** @type {ReturnType<typeof parseSortedFcKeyContainer>} */
    let container;
    try {
        container = parseSortedFcKeyContainer(storedKeyBytes, keyCount, keyBytesLength);
    } catch {
        return true;
    }
    const maxKeyLen = useU8KeyLengths ? 255 : (U16_NULL - 1);
    /** @type {Map<number, Array<{qIdx: number, qBytes: Uint8Array}>>} */
    const bucketQueries = new Map();
    for (let q = 0; q < exactQueryKeys.length; ++q) {
        const rawBytes = exactQueryKeys[q].bytes;
        if (rawBytes.byteLength === 0 || rawBytes.byteLength > maxKeyLen) { continue; }
        const qBytes = useCompactKanaKeys ? encodeCompactKanaUtf8(rawBytes) : rawBytes;
        if (qBytes === null) { continue; }
        const b = findSortedFcBucketForQuery(container, qBytes);
        if (b < 0) { continue; }
        let list = bucketQueries.get(b);
        if (typeof list === 'undefined') {
            list = [];
            bucketQueries.set(b, list);
        }
        list.push({qIdx: q, qBytes});
    }
    for (const [b, qList] of bucketQueries) {
        const cached = predecodedBuckets.get(b);
        if (typeof cached === 'undefined') { return true; }
        if (cached instanceof Uint8Array && typeof nativeLookupAccelerators?.querySortedFcBucketExact === 'function') {
            const rawLen = container.bucketRawLengths[b];
            if (cached.byteLength === rawLen) {
                const sorted = [...qList].sort((a, c) => compareByteRanges(a.qBytes, 0, a.qBytes.byteLength, c.qBytes, 0, c.qBytes.byteLength));
                /** @type {Uint8Array[]} */
                const deduped = [];
                /** @type {number[]} */
                const itemToUnique = new Array(sorted.length);
                for (let i = 0; i < sorted.length; ++i) {
                    if (i === 0 || compareByteRanges(sorted[i - 1].qBytes, 0, sorted[i - 1].qBytes.byteLength, sorted[i].qBytes, 0, sorted[i].qBytes.byteLength) !== 0) {
                        deduped.push(sorted[i].qBytes);
                    }
                    itemToUnique[i] = deduped.length - 1;
                }
                const expectedFkStart = container.bucketFirstKeyByteOffsets[b];
                const expectedFkEnd = container.bucketFirstKeyByteOffsets[b + 1];
                const hasNext = b + 1 < container.bucketCount;
                const nextFkStart = hasNext ? container.bucketFirstKeyByteOffsets[b + 1] : 0;
                const nextFkEnd = hasNext ? container.bucketFirstKeyByteOffsets[b + 2] : 0;
                const streamed = nativeLookupAccelerators.querySortedFcBucketExact({
                    fc: cached,
                    bucketKeyCount: container.bucketFirstKeyIds[b + 1] - container.bucketFirstKeyIds[b],
                    maxKeyLen,
                    expectedFirstKey: container.firstKeysBytes.subarray(expectedFkStart, expectedFkEnd),
                    nextFirstKey: hasNext ? container.firstKeysBytes.subarray(nextFkStart, nextFkEnd) : null,
                    sortedQueries: deduped,
                    skipValidation: true,
                });
                if (streamed !== null) {
                    if (bucketMatchCache !== null) {
                        /** @type {Array<{qIdx: number, localId: number}>} */
                        const matches = [];
                        for (let i = 0; i < sorted.length; ++i) {
                            const localId = streamed.localIds[itemToUnique[i]];
                            if (localId !== 0xffffffff) {
                                matches.push({qIdx: sorted[i].qIdx, localId});
                            }
                        }
                        bucketMatchCache.set(b, {payload: bytes, queryKeysRef: exactQueryKeys, matches});
                    }
                    if (streamed.matched > 0) { return true; }
                    continue;
                }
            }
        }
        /** @type {DecodedSortedFcBucket} */
        let decoded;
        if (cached instanceof Uint8Array) {
            try {
                decoded = decodeSortedFcBucket(container, b, maxKeyLen, keyBytesLength, cached);
            } catch {
                return true;
            }
            predecodedBuckets.set(b, decoded);
        } else {
            decoded = cached;
        }
        for (let i = 0; i < qList.length; ++i) {
            if (findKeyInDecodedSortedBucket(decoded.keyBytes, decoded.keyOffsets, qList[i].qBytes) >= 0) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Decompresses and decodes a single front-coded key bucket, strictly validating
 * prefix lengths, key bounds, first-key parity, and strict ascending order.
 * @param {ReturnType<typeof parseSortedFcKeyContainer>} container
 * @param {number} bucketIndex
 * @param {number} maxKeyLen
 * @param {number} maxTotalKeyBytes
 * @param {Uint8Array|DecodedSortedFcBucket|null} [predecodedFc]
 * @returns {DecodedSortedFcBucket}
 * @throws {Error} If the bucket payload is malformed or unsorted.
 */
function decodeSortedFcBucket(container, bucketIndex, maxKeyLen, maxTotalKeyBytes, predecodedFc = null) {
    if (predecodedFc !== null && !(predecodedFc instanceof Uint8Array)) {
        return predecodedFc;
    }
    const firstKeyId = container.bucketFirstKeyIds[bucketIndex];
    const bucketKeyCount = container.bucketFirstKeyIds[bucketIndex + 1] - firstKeyId;
    const rawLen = container.bucketRawLengths[bucketIndex];
    const fc = (predecodedFc instanceof Uint8Array && predecodedFc.byteLength === rawLen) ?
        predecodedFc :
        decodeCompressedLookupKeys(
            container.compPayload.subarray(
                container.bucketCompOffsets[bucketIndex],
                container.bucketCompOffsets[bucketIndex + 1],
            ),
            rawLen,
            true,
        );
    const expectedFkStart = container.bucketFirstKeyByteOffsets[bucketIndex];
    const expectedFkEnd = container.bucketFirstKeyByteOffsets[bucketIndex + 1];
    const expectedFkLen = expectedFkEnd - expectedFkStart;
    if (typeof nativeLookupAccelerators?.decodeSortedFcBucket === 'function') {
        const hasNext = bucketIndex + 1 < container.bucketCount;
        const nextFkStart = hasNext ? container.bucketFirstKeyByteOffsets[bucketIndex + 1] : 0;
        const nextFkEnd = hasNext ? container.bucketFirstKeyByteOffsets[bucketIndex + 2] : 0;
        const native = nativeLookupAccelerators.decodeSortedFcBucket({
            fc,
            bucketKeyCount,
            maxKeyLen,
            maxTotalKeyBytes,
            expectedFirstKey: container.firstKeysBytes.subarray(expectedFkStart, expectedFkEnd),
            nextFirstKey: hasNext ? container.firstKeysBytes.subarray(nextFkStart, nextFkEnd) : null,
        });
        if (native !== null) {
            return {keyBytes: native.keyBytes, keyOffsets: native.keyOffsets, firstKeyId};
        }
    }
    const keyOffsets = new Uint32Array(bucketKeyCount + 1);
    let outCap = Math.min(maxTotalKeyBytes, Math.max(4096, rawLen * 2));
    let out = new Uint8Array(outCap);
    let outPos = 0;
    let fcPos = 0;
    let prevStart = 0;
    let prevLen = 0;
    for (let i = 0; i < bucketKeyCount; ++i) {
        if (fcPos >= rawLen) {
            throw new Error('Truncated front-coded lookup key bucket');
        }
        const shared = fc[fcPos++];
        if (i === 0 ? shared !== 0 : shared > prevLen) {
            throw new Error('Invalid front-coded lookup key prefix length');
        }
        let suffixLen = 0;
        let shift = 0;
        for (;;) {
            if (fcPos >= rawLen || shift > 21) {
                throw new Error('Invalid front-coded lookup key suffix varint');
            }
            const byte = fc[fcPos++];
            suffixLen |= (byte & 0x7f) << shift;
            if ((byte & 0x80) === 0) { break; }
            shift += 7;
        }
        const keyLen = shared + suffixLen;
        if (keyLen === 0 || keyLen > maxKeyLen || suffixLen > rawLen - fcPos || keyLen > maxTotalKeyBytes - outPos) {
            throw new Error('Invalid front-coded lookup key length');
        }
        if (outPos + keyLen > outCap) {
            let nextCap = outCap;
            while (nextCap < outPos + keyLen) { nextCap = Math.min(maxTotalKeyBytes, nextCap * 2); }
            const grown = new Uint8Array(nextCap);
            grown.set(out.subarray(0, outPos), 0);
            out = grown;
            outCap = nextCap;
        }
        keyOffsets[i] = outPos;
        if (shared > 0) {
            if (shared <= 64) {
                for (let p = 0; p < shared; ++p) {
                    out[outPos + p] = out[prevStart + p];
                }
            } else {
                out.copyWithin(outPos, prevStart, prevStart + shared);
            }
        }
        if (suffixLen > 0) {
            const dstBase = outPos + shared;
            if (suffixLen <= 64) {
                for (let p = 0; p < suffixLen; ++p) {
                    out[dstBase + p] = fc[fcPos + p];
                }
            } else {
                out.set(fc.subarray(fcPos, fcPos + suffixLen), dstBase);
            }
            fcPos += suffixLen;
        }
        if (i === 0) {
            if (
                keyLen !== expectedFkLen ||
                compareByteRanges(out, outPos, outPos + keyLen, container.firstKeysBytes, expectedFkStart, expectedFkEnd) !== 0
            ) {
                throw new Error('Front-coded lookup key bucket first key mismatch');
            }
        } else {
            let strictlyGreater;
            if (shared === 255) {
                strictlyGreater = compareByteRanges(out, prevStart, prevStart + prevLen, out, outPos, outPos + keyLen) < 0;
            } else if (shared === prevLen) {
                strictlyGreater = suffixLen > 0;
            } else {
                strictlyGreater = suffixLen > 0 && out[outPos + shared] > out[prevStart + shared];
            }
            if (!strictlyGreater) {
                throw new Error('Unsorted front-coded lookup key bucket');
            }
        }
        prevStart = outPos;
        prevLen = keyLen;
        outPos += keyLen;
    }
    if (fcPos !== rawLen) {
        throw new Error('Trailing bytes in front-coded lookup key bucket');
    }
    if (bucketIndex + 1 < container.bucketCount) {
        const nextFirstStart = container.bucketFirstKeyByteOffsets[bucketIndex + 1];
        const nextFirstEnd = container.bucketFirstKeyByteOffsets[bucketIndex + 2];
        if (compareByteRanges(out, prevStart, prevStart + prevLen, container.firstKeysBytes, nextFirstStart, nextFirstEnd) >= 0) {
            throw new Error('Unsorted boundary between front-coded lookup key buckets');
        }
    }
    keyOffsets[bucketKeyCount] = outPos;
    return {keyBytes: out.subarray(0, outPos), keyOffsets, firstKeyId};
}

/**
 * Decodes every bucket in a sorted front-coded key container into contiguous
 * `keyBytes`, `keyOffsets`, and `keyLengths` arrays for full derived-table builds.
 * @param {Uint8Array} storedKeyBytes
 * @param {number} keyCount
 * @param {number} keyBytesLength
 * @param {boolean} useU8KeyLengths
 * @param {boolean} [useCompactKanaKeys=false]
 * @returns {{keyBytes: Uint8Array, keyOffsets: Uint32Array, keyLengths: Uint8Array|Uint16Array}}
 * @throws {Error} If any bucket or cross-bucket boundary is malformed.
 */
function decodeAllSortedFcBuckets(storedKeyBytes, keyCount, keyBytesLength, useU8KeyLengths, useCompactKanaKeys = false) {
    const container = parseSortedFcKeyContainer(storedKeyBytes, keyCount, keyBytesLength);
    const maxKeyLen = useU8KeyLengths ? 255 : (U16_NULL - 1);
    const keyBytes = new Uint8Array(keyBytesLength);
    const keyOffsets = new Uint32Array(keyCount + 1);
    const keyLengths = useU8KeyLengths ? new Uint8Array(keyCount) : new Uint16Array(keyCount);
    let totalPos = 0;
    /** @type {Uint8Array|null} */
    let prevLastCompact = null;
    for (let b = 0; b < container.bucketCount; ++b) {
        const decoded = decodeSortedFcBucket(container, b, maxKeyLen, keyBytesLength);
        const bKeyCount = decoded.keyOffsets.length - 1;
        const bBytes = decoded.keyBytes;
        if (
            prevLastCompact !== null &&
            compareByteRanges(prevLastCompact, 0, prevLastCompact.byteLength, bBytes, 0, decoded.keyOffsets[1]) >= 0
        ) {
            throw new Error('Unsorted boundary between front-coded lookup key buckets');
        }
        prevLastCompact = bBytes.subarray(decoded.keyOffsets[bKeyCount - 1], bBytes.byteLength);
        const firstKeyId = decoded.firstKeyId;
        if (!useCompactKanaKeys) {
            if (bBytes.byteLength > keyBytesLength - totalPos) {
                throw new Error('Sorted front-coded lookup keys exceed declared byte length');
            }
            keyBytes.set(bBytes, totalPos);
            for (let i = 0; i < bKeyCount; ++i) {
                const start = decoded.keyOffsets[i];
                const len = decoded.keyOffsets[i + 1] - start;
                keyOffsets[firstKeyId + i] = totalPos + start;
                keyLengths[firstKeyId + i] = len;
            }
            totalPos += bBytes.byteLength;
        } else {
            for (let i = 0; i < bKeyCount; ++i) {
                const start = decoded.keyOffsets[i];
                const end = decoded.keyOffsets[i + 1];
                const expanded = decodeCompactKanaUtf8(bBytes.subarray(start, end));
                if (expanded === null || expanded.byteLength === 0 || expanded.byteLength > maxKeyLen || expanded.byteLength > keyBytesLength - totalPos) {
                    throw new Error('Sorted front-coded compact kana lookup key is invalid');
                }
                keyBytes.set(expanded, totalPos);
                keyOffsets[firstKeyId + i] = totalPos;
                keyLengths[firstKeyId + i] = expanded.byteLength;
                totalPos += expanded.byteLength;
            }
        }
    }
    if (totalPos !== keyBytesLength) {
        throw new Error('Sorted front-coded lookup key byte length mismatch');
    }
    keyOffsets[keyCount] = totalPos;
    return {keyBytes, keyOffsets, keyLengths};
}

/**
 * Finds the unique bucket index whose range `[firstKey[b], firstKey[b+1])` can
 * contain `queryBytes`, or `-1` if `queryBytes < firstKey[0]`.
 * @param {ReturnType<typeof parseSortedFcKeyContainer>} container
 * @param {Uint8Array} queryBytes
 * @returns {number}
 */
function findSortedFcBucketForQuery(container, queryBytes) {
    const {bucketCount, bucketFirstKeyByteOffsets, firstKeysBytes} = container;
    if (compareByteRanges(queryBytes, 0, queryBytes.byteLength, firstKeysBytes, bucketFirstKeyByteOffsets[0], bucketFirstKeyByteOffsets[1]) < 0) {
        return -1;
    }
    let lo = 0;
    let hi = bucketCount - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        const cmp = compareByteRanges(
            firstKeysBytes,
            bucketFirstKeyByteOffsets[mid],
            bucketFirstKeyByteOffsets[mid + 1],
            queryBytes,
            0,
            queryBytes.byteLength,
        );
        if (cmp <= 0) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    return lo;
}

/**
 * Binary-searches a decoded sorted key bucket for an exact match to `queryBytes`.
 * @param {Uint8Array} keyBytes
 * @param {Uint32Array} keyOffsets
 * @param {Uint8Array} queryBytes
 * @returns {number} Local key index within the bucket, or `-1` if absent.
 */
function findKeyInDecodedSortedBucket(keyBytes, keyOffsets, queryBytes) {
    let lo = 0;
    let hi = keyOffsets.length - 2;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const cmp = compareByteRanges(keyBytes, keyOffsets[mid], keyOffsets[mid + 1], queryBytes, 0, queryBytes.byteLength);
        if (cmp === 0) { return mid; }
        if (cmp < 0) {
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return -1;
}

/**
 * Finds the bucket index containing sorted `keyId`.
 * @param {Uint16Array} bucketFirstKeyIds
 * @param {number} bucketCount
 * @param {number} keyId
 * @returns {number}
 */
function findSortedFcBucketForKeyId(bucketFirstKeyIds, bucketCount, keyId) {
    let lo = 0;
    let hi = bucketCount - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (bucketFirstKeyIds[mid] <= keyId) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    return lo;
}

/**
 * Runs query-bucket matching and native `querySortedFcColumns` once on
 * already-predecoded `SORTED_FC` query buckets + `baseColumns` so callers can
 * dispatch all missing paired reading/expression buckets to Zstd decode workers
 * in parallel and reuse the computed column scan without running it twice.
 * Returns `null` conservatively when prerequisites are missing or bailout occurs.
 * @param {{
 *   payload: Uint8Array,
 *   exactQueryKeys: Array<{bytes: Uint8Array, hash: number}>,
 *   predecodedBaseColumns: Uint8Array,
 *   predecodedBuckets: Map<number, Uint8Array|DecodedSortedFcBucket>,
 *   bucketMatchCache?: SortedFcBucketMatchCache|null,
 *   skipRowValidation: boolean,
 * }} options
 * @returns {{pairedBuckets: Array<{bucketIndex: number, src: Uint8Array, maxOutputSize: number}>, precomputedColumns: PrecomputedSortedFcColumns|null}|null}
 */
export function planSortedFcPairedBucketJobs({
    payload,
    exactQueryKeys,
    predecodedBaseColumns,
    predecodedBuckets,
    bucketMatchCache = null,
    skipRowValidation,
}) {
    if (
        exactQueryKeys.length === 0 ||
        payload.byteLength < CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES ||
        (payload.byteOffset & 3) !== 0 ||
        typeof nativeLookupAccelerators?.querySortedFcBucketExact !== 'function' ||
        typeof nativeLookupAccelerators?.querySortedFcColumns !== 'function'
    ) {
        return null;
    }
    const containerHeader = new Uint32Array(payload.buffer, payload.byteOffset, CONTAINER_HEADER_U32_COUNT);
    const baseLength = containerHeader[2];
    const derivedLength = containerHeader[3];
    if (
        containerHeader[0] !== CONTAINER_MAGIC ||
        containerHeader[1] !== COMPACT_V9_INDEX_FORMAT_VERSION ||
        baseLength < BASE_HEADER_BYTES ||
        (baseLength & 3) !== 0 ||
        (derivedLength & 3) !== 0 ||
        CONTAINER_HEADER_BYTES + baseLength + derivedLength !== payload.byteLength
    ) {
        return null;
    }
    const baseOffset = CONTAINER_HEADER_BYTES;
    const baseHeader = new Uint32Array(payload.buffer, payload.byteOffset + baseOffset, BASE_HEADER_U32_COUNT);
    const rowCount = baseHeader[0];
    const keyCount = baseHeader[1];
    const keyBytesLength = baseHeader[2];
    const sequenceKeyCount = baseHeader[4];
    const readingPostingCount = baseHeader[5];
    const v9Flags = baseHeader[6];
    if (
        baseHeader[3] !== COMPACT_V9_INDEX_FORMAT_VERSION ||
        (v9Flags & V9_FLAG_SORTED_FC_KEYS) === 0
    ) {
        return null;
    }
    const useUniformSequence = (v9Flags & V9_FLAG_UNIFORM_SEQUENCE) !== 0;
    const noReadings = (v9Flags & V9_FLAG_NO_READINGS) !== 0;
    const useU8KeyLengths = (v9Flags & V9_FLAG_U8_KEY_LENGTHS) !== 0;
    const deltaSequenceKeys = (v9Flags & V9_FLAG_DELTA_SEQUENCE_KEYS) !== 0;
    const useCompactKanaKeys = (v9Flags & V9_FLAG_COMPACT_KANA_KEYS) !== 0;
    const deltaPlanes = (v9Flags & V9_FLAG_DELTA_PLANES) !== 0;
    if (deltaPlanes && (useUniformSequence || !deltaSequenceKeys || (v9Flags & V9_FLAG_ZSTD_BASE_COLUMNS) === 0)) { return null; }
    const baseRowColumns = 1 + (noReadings ? 0 : 1) + (useUniformSequence ? 0 : 1);
    const rawColsByteLength = align4(rowCount * baseRowColumns * 2) + (sequenceKeyCount * 4);
    if (predecodedBaseColumns.byteLength !== rawColsByteLength) { return null; }
    const storedKeyBytesLength = baseHeader[7];
    const alignedKeyBytesLength = align4(storedKeyBytesLength);
    if (BASE_HEADER_BYTES + alignedKeyBytesLength > baseLength) { return null; }
    const storedKeyBytes = payload.subarray(baseOffset + BASE_HEADER_BYTES, baseOffset + BASE_HEADER_BYTES + storedKeyBytesLength);
    /** @type {ReturnType<typeof parseSortedFcKeyContainer>} */
    let container;
    try {
        container = parseSortedFcKeyContainer(storedKeyBytes, keyCount, keyBytesLength);
    } catch {
        return null;
    }
    const maxKeyLen = useU8KeyLengths ? 255 : (U16_NULL - 1);
    /** @type {Map<number, Array<{qIdx: number, q: {bytes: Uint8Array, hash: number}, keyBytes: Uint8Array}>>} */
    const queriesByBucket = new Map();
    for (let qIdx = 0; qIdx < exactQueryKeys.length; ++qIdx) {
        const rawBytes = exactQueryKeys[qIdx].bytes;
        if (rawBytes.byteLength === 0 || rawBytes.byteLength > maxKeyLen) { continue; }
        const qKeyBytes = useCompactKanaKeys ? encodeCompactKanaUtf8(rawBytes) : rawBytes;
        if (qKeyBytes === null) { continue; }
        const b = findSortedFcBucketForQuery(container, qKeyBytes);
        if (b < 0) { continue; }
        let list = queriesByBucket.get(b);
        if (typeof list === 'undefined') {
            list = [];
            queriesByBucket.set(b, list);
        }
        list.push({qIdx, q: exactQueryKeys[qIdx], keyBytes: qKeyBytes});
    }
    /** @type {Map<number, {bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>} */
    const matchedKeyMap = new Map();
    /** @type {Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>} */
    const exactOnlyMatches = [];
    for (const [b, qItems] of queriesByBucket) {
        if (skipRowValidation && bucketMatchCache !== null) {
            const cachedMatch = bucketMatchCache.get(b);
            if (typeof cachedMatch !== 'undefined' && cachedMatch.queryKeysRef === exactQueryKeys && sameLookupPayload(cachedMatch.payload, payload)) {
                const firstKeyId = container.bucketFirstKeyIds[b];
                for (let i = 0; i < cachedMatch.matches.length; ++i) {
                    const {qIdx, localId} = cachedMatch.matches[i];
                    const keyId = firstKeyId + localId;
                    if (!matchedKeyMap.has(keyId)) {
                        const q = exactQueryKeys[qIdx];
                        const entry = {bytes: q.bytes, hash: q.hash, expressionRows: [], readingRows: []};
                        matchedKeyMap.set(keyId, entry);
                        exactOnlyMatches.push(entry);
                    }
                }
                continue;
            }
        }
        const predecoded = predecodedBuckets.get(b);
        const rawLen = container.bucketRawLengths[b];
        if (!(predecoded instanceof Uint8Array) || predecoded.byteLength !== rawLen) {
            return null;
        }
        const sortedItems = [...qItems].sort((a, c) => compareByteRanges(a.keyBytes, 0, a.keyBytes.byteLength, c.keyBytes, 0, c.keyBytes.byteLength));
        /** @type {Uint8Array[]} */
        const uniqueSortedQueries = [];
        /** @type {number[]} */
        const itemToUnique = new Array(sortedItems.length);
        for (let i = 0; i < sortedItems.length; ++i) {
            if (
                i === 0 ||
                compareByteRanges(
                    sortedItems[i - 1].keyBytes,
                    0,
                    sortedItems[i - 1].keyBytes.byteLength,
                    sortedItems[i].keyBytes,
                    0,
                    sortedItems[i].keyBytes.byteLength,
                ) !== 0
            ) {
                uniqueSortedQueries.push(sortedItems[i].keyBytes);
            }
            itemToUnique[i] = uniqueSortedQueries.length - 1;
        }
        const firstKeyId = container.bucketFirstKeyIds[b];
        const bucketKeyCount = container.bucketFirstKeyIds[b + 1] - firstKeyId;
        const expectedFkStart = container.bucketFirstKeyByteOffsets[b];
        const expectedFkEnd = container.bucketFirstKeyByteOffsets[b + 1];
        const hasNext = b + 1 < container.bucketCount;
        const nextFkStart = hasNext ? container.bucketFirstKeyByteOffsets[b + 1] : 0;
        const nextFkEnd = hasNext ? container.bucketFirstKeyByteOffsets[b + 2] : 0;
        const streamed = nativeLookupAccelerators.querySortedFcBucketExact({
            fc: predecoded,
            bucketKeyCount,
            maxKeyLen,
            expectedFirstKey: container.firstKeysBytes.subarray(expectedFkStart, expectedFkEnd),
            nextFirstKey: hasNext ? container.firstKeysBytes.subarray(nextFkStart, nextFkEnd) : null,
            sortedQueries: uniqueSortedQueries,
            skipValidation: skipRowValidation,
        });
        if (streamed === null) { return null; }
        for (let i = 0; i < sortedItems.length; ++i) {
            const local = streamed.localIds[itemToUnique[i]];
            if (local === 0xffffffff) { continue; }
            const keyId = firstKeyId + local;
            if (!matchedKeyMap.has(keyId)) {
                const {q} = sortedItems[i];
                const entry = {bytes: q.bytes, hash: q.hash, expressionRows: [], readingRows: []};
                matchedKeyMap.set(keyId, entry);
                exactOnlyMatches.push(entry);
            }
        }
    }
    if (exactOnlyMatches.length === 0) {
        return {
            pairedBuckets: [],
            precomputedColumns: skipRowValidation ?
                {payload, skipRowValidation, hasMatch: false, exactOnlyMatches, matchedKeyMap, nativeResult: null, queryKeysRef: exactQueryKeys} :
                null,
        };
    }
    const matchedKeys = [];
    let queryIndex = 0;
    for (const keyId of matchedKeyMap.keys()) {
        matchedKeys.push({keyId, queryIndex: queryIndex++});
    }
    const nativeResult = nativeLookupAccelerators.querySortedFcColumns({
        rawDeltaBaseColumns: predecodedBaseColumns,
        deltaPlanes,
        rowCount,
        keyCount,
        readingPostingCount,
        noReadings,
        sequenceKeyCount,
        useUniformSequence,
        deltaSequenceKeys,
        matchedKeys,
        skipRowValidation,
        compactMatchedRowsOnly: true,
    });
    if (nativeResult === null || nativeResult.matchedRowMeta === null) {
        return null;
    }
    /** @type {Set<number>} */
    const missingBucketSet = new Set();
    /** @type {Array<{bucketIndex: number, src: Uint8Array, maxOutputSize: number}>} */
    const pairedBuckets = [];
    /** @param {number} keyId */
    const enqueueKeyBucket = (keyId) => {
        if (keyId < 0 || keyId === U16_NULL || matchedKeyMap.has(keyId)) { return; }
        const b = findSortedFcBucketForKeyId(container.bucketFirstKeyIds, container.bucketCount, keyId);
        if (predecodedBuckets.has(b) || missingBucketSet.has(b)) { return; }
        missingBucketSet.add(b);
        pairedBuckets.push({
            bucketIndex: b,
            src: container.compPayload.subarray(container.bucketCompOffsets[b], container.bucketCompOffsets[b + 1]),
            maxOutputSize: container.bucketRawLengths[b],
        });
    };
    for (const meta of nativeResult.matchedRowMeta.values()) {
        enqueueKeyBucket(meta.expressionKey);
        if (meta.readingKey !== U16_NULL) { enqueueKeyBucket(meta.readingKey); }
    }
    return {
        pairedBuckets,
        precomputedColumns: {
            payload,
            skipRowValidation,
            hasMatch: true,
            exactOnlyMatches,
            matchedKeyMap,
            nativeResult,
            queryKeysRef: exactQueryKeys,
        },
    };
}

/**
 * Exact lookup over a `V9_FLAG_SORTED_FC_KEYS` chunk that decompresses only the
 * 1-2 key buckets matching the query terms (and any matched rows' paired keys).
 * @param {{
 *   payload: Uint8Array,
 *   storedKeyBytes: Uint8Array,
 *   keyCount: number,
 *   keyBytesLength: number,
 *   useU8KeyLengths: boolean,
 *   useCompactKanaKeys?: boolean,
 *   compressedBaseColumns: Uint8Array,
 *   rawColsByteLength: number,
 *   rowCount: number,
 *   readingPostingCount: number,
 *   noReadings: boolean,
 *   sequenceKeyCount: number,
 *   useUniformSequence: boolean,
 *   deltaSequenceKeys?: boolean,
 *   deltaPlanes: boolean,
 *   exactQueryKeys: Array<{bytes: Uint8Array, hash: number}>,
 *   skipRowValidation: boolean,
 *   compactMatchedRowsOnly: boolean,
 *   sliceBaseColumns: (colsBuf: Uint8Array) => {keyLengths: Uint8Array|Uint16Array, expressionKeys: Uint16Array, readingKeys: Uint16Array, sequenceRowKeys: Uint16Array, sequenceKeys: Int32Array|Float64Array, uniformSequence: number|null},
 *   predecodedBaseColumns?: Uint8Array|null,
 *   predecodedBuckets?: Map<number, Uint8Array|DecodedSortedFcBucket>|null,
 *   bucketMatchCache?: SortedFcBucketMatchCache|null,
 *   precomputedSortedFcColumns?: PrecomputedSortedFcColumns|null,
 * }} params
 * @returns {{
 *   hasMatch: boolean,
 *   exactOnlyMatches: Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>,
 *   exactMatchedRows: Map<number, {expressionBytes: Uint8Array, readingBytes: Uint8Array|null, sequence: number|null}>|null,
 *   cols: {keyLengths: Uint8Array|Uint16Array, expressionKeys: Uint16Array, readingKeys: Uint16Array, sequenceRowKeys: Uint16Array, sequenceKeys: Int32Array|Float64Array, uniformSequence: number|null}|null,
 * }}
 * @throws {Error} If any container table, bucket, or column fails validation.
 */
function querySortedFcBaseExact({
    payload,
    storedKeyBytes,
    keyCount,
    keyBytesLength,
    useU8KeyLengths,
    useCompactKanaKeys = false,
    compressedBaseColumns,
    rawColsByteLength,
    rowCount,
    readingPostingCount,
    noReadings,
    sequenceKeyCount,
    useUniformSequence,
    deltaSequenceKeys = false,
    deltaPlanes,
    exactQueryKeys,
    skipRowValidation,
    compactMatchedRowsOnly,
    sliceBaseColumns,
    predecodedBaseColumns = null,
    predecodedBuckets = null,
    bucketMatchCache = null,
    precomputedSortedFcColumns = null,
}) {
    const container = parseSortedFcKeyContainer(storedKeyBytes, keyCount, keyBytesLength);
    const maxKeyLen = useU8KeyLengths ? 255 : (U16_NULL - 1);
    /** @type {Map<number, {keyBytes: Uint8Array, keyOffsets: Uint32Array, firstKeyId: number}>} */
    const decodedBuckets = new Map();
    /** @type {Map<number, Uint8Array>} */
    const extractedKeyBytesById = new Map();
    const usePrecomputedColumns = (
        precomputedSortedFcColumns !== null &&
        compactMatchedRowsOnly &&
        precomputedSortedFcColumns.queryKeysRef === exactQueryKeys &&
        (!precomputedSortedFcColumns.skipRowValidation || skipRowValidation) &&
        sameLookupPayload(precomputedSortedFcColumns.payload, payload)
    );
    /** @type {Map<number, {bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>} */
    const matchedKeyMap = usePrecomputedColumns ? precomputedSortedFcColumns.matchedKeyMap : new Map();
    /**
     * @param {number} b
     * @returns {{keyBytes: Uint8Array, keyOffsets: Uint32Array, firstKeyId: number}}
     */
    const getBucket = (b) => {
        let decoded = decodedBuckets.get(b);
        if (typeof decoded === 'undefined') {
            const predecoded = predecodedBuckets?.get(b) ?? null;
            decoded = (predecoded !== null && !(predecoded instanceof Uint8Array)) ?
                predecoded :
                decodeSortedFcBucket(container, b, maxKeyLen, keyBytesLength, predecoded);
            decodedBuckets.set(b, decoded);
        }
        return decoded;
    };
    /**
     * @param {number} keyId
     * @returns {Uint8Array}
     * @throws {Error} If a compact kana key fails validation.
     */
    const getKeyBytesById = (keyId) => {
        const matched = matchedKeyMap.get(keyId);
        if (typeof matched !== 'undefined') { return matched.bytes; }
        const extracted = extractedKeyBytesById.get(keyId);
        if (typeof extracted !== 'undefined') { return extracted; }
        const b = findSortedFcBucketForKeyId(container.bucketFirstKeyIds, container.bucketCount, keyId);
        const bucket = getBucket(b);
        const local = keyId - bucket.firstKeyId;
        const slice = bucket.keyBytes.subarray(bucket.keyOffsets[local], bucket.keyOffsets[local + 1]);
        if (!useCompactKanaKeys) { return slice; }
        const expanded = decodeCompactKanaUtf8(slice);
        if (expanded === null) {
            throw new Error('Invalid compact kana sorted front-coded lookup key');
        }
        return expanded;
    };

    /** @type {Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>} */
    const exactOnlyMatches = usePrecomputedColumns ?
        precomputedSortedFcColumns.exactOnlyMatches.map(({bytes, hash}) => ({bytes, hash, expressionRows: [], readingRows: []})) :
        [];
    let minMatchedKey = U16_NULL;
    let maxMatchedKey = -1;

    if (!usePrecomputedColumns) {
    /** @type {Map<number, Array<{q: {bytes: Uint8Array, hash: number}, keyBytes: Uint8Array}>>} */
        const queriesByBucket = new Map();
        for (let q = 0; q < exactQueryKeys.length; ++q) {
            const rawBytes = exactQueryKeys[q].bytes;
            if (rawBytes.byteLength === 0 || rawBytes.byteLength > maxKeyLen) { continue; }
            const qKeyBytes = useCompactKanaKeys ? encodeCompactKanaUtf8(rawBytes) : rawBytes;
            if (qKeyBytes === null) { continue; }
            const b = findSortedFcBucketForQuery(container, qKeyBytes);
            if (b < 0) { continue; }
            let list = queriesByBucket.get(b);
            if (typeof list === 'undefined') {
                list = [];
                queriesByBucket.set(b, list);
            }
            list.push({q: exactQueryKeys[q], keyBytes: qKeyBytes});
        }

        for (const [b, qItems] of queriesByBucket) {
            if (skipRowValidation && bucketMatchCache !== null) {
                const cachedMatch = bucketMatchCache.get(b);
                if (typeof cachedMatch !== 'undefined' && cachedMatch.queryKeysRef === exactQueryKeys && sameLookupPayload(cachedMatch.payload, payload)) {
                    const firstKeyId = container.bucketFirstKeyIds[b];
                    for (let i = 0; i < cachedMatch.matches.length; ++i) {
                        const {qIdx, localId} = cachedMatch.matches[i];
                        const keyId = firstKeyId + localId;
                        if (!matchedKeyMap.has(keyId)) {
                            const q = exactQueryKeys[qIdx];
                            const entry = {bytes: q.bytes, hash: q.hash, expressionRows: [], readingRows: []};
                            matchedKeyMap.set(keyId, entry);
                            exactOnlyMatches.push(entry);
                            if (keyId < minMatchedKey) { minMatchedKey = keyId; }
                            if (keyId > maxMatchedKey) { maxMatchedKey = keyId; }
                        }
                    }
                    continue;
                }
            }
            const predecoded = predecodedBuckets?.get(b) ?? null;
            if (
                (predecoded === null || predecoded instanceof Uint8Array) &&
                !decodedBuckets.has(b) &&
                typeof nativeLookupAccelerators?.querySortedFcBucketExact === 'function'
            ) {
                const rawLen = container.bucketRawLengths[b];
                const fc = (predecoded instanceof Uint8Array && predecoded.byteLength === rawLen) ?
                predecoded :
                decodeCompressedLookupKeys(
                    container.compPayload.subarray(
                        container.bucketCompOffsets[b],
                        container.bucketCompOffsets[b + 1],
                    ),
                    rawLen,
                    true,
                );
                const sortedItems = [...qItems].sort((a, c) => compareByteRanges(a.keyBytes, 0, a.keyBytes.byteLength, c.keyBytes, 0, c.keyBytes.byteLength));
                /** @type {Uint8Array[]} */
                const uniqueSortedQueries = [];
                /** @type {number[]} */
                const itemToUnique = new Array(sortedItems.length);
                for (let i = 0; i < sortedItems.length; ++i) {
                    if (
                        i === 0 ||
                        compareByteRanges(
                            sortedItems[i - 1].keyBytes,
                            0,
                            sortedItems[i - 1].keyBytes.byteLength,
                            sortedItems[i].keyBytes,
                            0,
                            sortedItems[i].keyBytes.byteLength,
                        ) !== 0
                    ) {
                        uniqueSortedQueries.push(sortedItems[i].keyBytes);
                    }
                    itemToUnique[i] = uniqueSortedQueries.length - 1;
                }
                const firstKeyId = container.bucketFirstKeyIds[b];
                const bucketKeyCount = container.bucketFirstKeyIds[b + 1] - firstKeyId;
                const expectedFkStart = container.bucketFirstKeyByteOffsets[b];
                const expectedFkEnd = container.bucketFirstKeyByteOffsets[b + 1];
                const hasNext = b + 1 < container.bucketCount;
                const nextFkStart = hasNext ? container.bucketFirstKeyByteOffsets[b + 1] : 0;
                const nextFkEnd = hasNext ? container.bucketFirstKeyByteOffsets[b + 2] : 0;
                const streamed = nativeLookupAccelerators.querySortedFcBucketExact({
                    fc,
                    bucketKeyCount,
                    maxKeyLen,
                    expectedFirstKey: container.firstKeysBytes.subarray(expectedFkStart, expectedFkEnd),
                    nextFirstKey: hasNext ? container.firstKeysBytes.subarray(nextFkStart, nextFkEnd) : null,
                    sortedQueries: uniqueSortedQueries,
                    skipValidation: skipRowValidation,
                });
                if (streamed !== null) {
                    for (let i = 0; i < sortedItems.length; ++i) {
                        const local = streamed.localIds[itemToUnique[i]];
                        if (local === 0xffffffff) { continue; }
                        const keyId = firstKeyId + local;
                        if (!matchedKeyMap.has(keyId)) {
                            const {q} = sortedItems[i];
                            const entry = {bytes: q.bytes, hash: q.hash, expressionRows: [], readingRows: []};
                            matchedKeyMap.set(keyId, entry);
                            exactOnlyMatches.push(entry);
                            if (keyId < minMatchedKey) { minMatchedKey = keyId; }
                            if (keyId > maxMatchedKey) { maxMatchedKey = keyId; }
                        }
                    }
                    continue;
                }
                // Fall through using the already-decompressed fc slice on native bailout.
                predecodedBuckets?.set(b, fc);
            }
            const bucket = getBucket(b);
            for (const {q, keyBytes} of qItems) {
                const local = findKeyInDecodedSortedBucket(bucket.keyBytes, bucket.keyOffsets, keyBytes);
                if (local < 0) { continue; }
                const keyId = bucket.firstKeyId + local;
                if (!matchedKeyMap.has(keyId)) {
                    const entry = {bytes: q.bytes, hash: q.hash, expressionRows: [], readingRows: []};
                    matchedKeyMap.set(keyId, entry);
                    exactOnlyMatches.push(entry);
                    if (keyId < minMatchedKey) { minMatchedKey = keyId; }
                    if (keyId > maxMatchedKey) { maxMatchedKey = keyId; }
                }
            }
        }
    }

    if (exactOnlyMatches.length === 0 && (skipRowValidation || (usePrecomputedColumns && !precomputedSortedFcColumns.hasMatch))) {
        return {hasMatch: false, exactOnlyMatches, exactMatchedRows: null, cols: null};
    }

    const rawDeltaBaseColumns = usePrecomputedColumns ?
        EMPTY_U8 :
        (predecodedBaseColumns !== null ?
            predecodedBaseColumns :
            decodeCompressedLookupKeys(compressedBaseColumns, rawColsByteLength, true));
    if (usePrecomputedColumns || typeof nativeLookupAccelerators?.querySortedFcColumns === 'function') {
        const nativeResult = usePrecomputedColumns ?
            precomputedSortedFcColumns.nativeResult :
            (nativeLookupAccelerators?.querySortedFcColumns?.({
                rawDeltaBaseColumns,
                deltaPlanes,
                rowCount,
                keyCount,
                readingPostingCount,
                noReadings,
                sequenceKeyCount,
                useUniformSequence,
                deltaSequenceKeys,
                matchedKeys: [...matchedKeyMap.keys()].map((keyId, queryIndex) => ({keyId, queryIndex})),
                skipRowValidation,
                compactMatchedRowsOnly,
            }) ?? null);
        if (nativeResult !== null) {
            for (let m = 0; m < exactOnlyMatches.length; ++m) {
                const match = exactOnlyMatches[m];
                const er = nativeResult.exprRows[m];
                const rr = nativeResult.readRows[m];
                if (typeof er !== 'undefined') { match.expressionRows.push(...er); }
                if (typeof rr !== 'undefined') { match.readingRows.push(...rr); }
            }
            if (exactOnlyMatches.length === 0) {
                return {hasMatch: false, exactOnlyMatches, exactMatchedRows: null, cols: null};
            }
            /** @type {Map<number, {expressionBytes: Uint8Array, readingBytes: Uint8Array|null, sequence: number|null}>|null} */
            let exactMatchedRows = null;
            if (compactMatchedRowsOnly && nativeResult.matchedRowMeta !== null) {
                if (typeof nativeLookupAccelerators?.extractSortedFcKeysByLocalIds === 'function') {
                    /** @type {Map<number, Set<number>>} */
                    const idsByBucket = new Map();
                    /** @param {number} keyId */
                    const enqueueKeyId = (keyId) => {
                        if (keyId < 0 || keyId === U16_NULL || matchedKeyMap.has(keyId) || extractedKeyBytesById.has(keyId)) { return; }
                        const b = findSortedFcBucketForKeyId(container.bucketFirstKeyIds, container.bucketCount, keyId);
                        if (decodedBuckets.has(b)) { return; }
                        let set = idsByBucket.get(b);
                        if (typeof set === 'undefined') {
                            set = new Set();
                            idsByBucket.set(b, set);
                        }
                        set.add(keyId - container.bucketFirstKeyIds[b]);
                    };
                    for (const meta of nativeResult.matchedRowMeta.values()) {
                        enqueueKeyId(meta.expressionKey);
                        if (meta.readingKey !== U16_NULL) { enqueueKeyId(meta.readingKey); }
                    }
                    for (const [b, localIdSet] of idsByBucket) {
                        const predecoded = predecodedBuckets?.get(b) ?? null;
                        if (predecoded !== null && !(predecoded instanceof Uint8Array)) { continue; }
                        const rawLen = container.bucketRawLengths[b];
                        const fc = (predecoded instanceof Uint8Array && predecoded.byteLength === rawLen) ?
                            predecoded :
                            decodeCompressedLookupKeys(
                                container.compPayload.subarray(
                                    container.bucketCompOffsets[b],
                                    container.bucketCompOffsets[b + 1],
                                ),
                                rawLen,
                                true,
                            );
                        const sortedLocalIds = [...localIdSet].sort((a, c) => a - c);
                        const firstKeyId = container.bucketFirstKeyIds[b];
                        const bucketKeyCount = container.bucketFirstKeyIds[b + 1] - firstKeyId;
                        const expectedFkStart = container.bucketFirstKeyByteOffsets[b];
                        const expectedFkEnd = container.bucketFirstKeyByteOffsets[b + 1];
                        const hasNext = b + 1 < container.bucketCount;
                        const nextFkStart = hasNext ? container.bucketFirstKeyByteOffsets[b + 1] : 0;
                        const nextFkEnd = hasNext ? container.bucketFirstKeyByteOffsets[b + 2] : 0;
                        const extracted = nativeLookupAccelerators.extractSortedFcKeysByLocalIds({
                            fc,
                            bucketKeyCount,
                            maxKeyLen,
                            expectedFirstKey: container.firstKeysBytes.subarray(expectedFkStart, expectedFkEnd),
                            nextFirstKey: hasNext ? container.firstKeysBytes.subarray(nextFkStart, nextFkEnd) : null,
                            sortedLocalIds,
                            skipValidation: skipRowValidation,
                        });
                        if (extracted !== null) {
                            for (let t = 0; t < sortedLocalIds.length; ++t) {
                                const slice = extracted.keyBytes.subarray(extracted.offsets[t], extracted.offsets[t + 1]);
                                let expanded = slice;
                                if (useCompactKanaKeys) {
                                    const decodedKana = decodeCompactKanaUtf8(slice);
                                    if (decodedKana === null) {
                                        throw new Error('Invalid compact kana sorted front-coded lookup key');
                                    }
                                    expanded = decodedKana;
                                }
                                extractedKeyBytesById.set(firstKeyId + sortedLocalIds[t], expanded);
                            }
                        }
                        // Keep the paired bucket for fallback and subsequent lookups,
                        // including when native key extraction succeeded.
                        if (predecoded !== fc) { predecodedBuckets?.set(b, fc); }
                    }
                }
                exactMatchedRows = new Map();
                for (const [row, meta] of nativeResult.matchedRowMeta) {
                    exactMatchedRows.set(row, {
                        expressionBytes: getKeyBytesById(meta.expressionKey),
                        readingBytes: meta.readingKey === U16_NULL ? null : getKeyBytesById(meta.readingKey),
                        sequence: meta.sequence,
                    });
                }
            }
            return {
                hasMatch: true,
                exactOnlyMatches,
                exactMatchedRows,
                cols: compactMatchedRowsOnly ?
                    null :
                    (nativeResult.decodedBaseColumns !== null ? sliceBaseColumns(nativeResult.decodedBaseColumns) : null),
            };
        }
    }

    // Never undo deltas in a caller-supplied predecoded buffer.
    const colsBuf = deltaPlanes ?
        restoreV9DeltaPlanes(rawDeltaBaseColumns, 0, rowCount, noReadings) :
        (predecodedBaseColumns !== null ? new Uint8Array(predecodedBaseColumns) : rawDeltaBaseColumns);
    const cols = sliceBaseColumns(colsBuf);
    const {expressionKeys, readingKeys, sequenceRowKeys, sequenceKeys, uniformSequence} = cols;
    undoV9BaseColumnDeltas(
        expressionKeys,
        noReadings ? null : readingKeys,
        useUniformSequence ? null : sequenceRowKeys,
        !useUniformSequence && deltaSequenceKeys && sequenceKeys instanceof Int32Array ? sequenceKeys : null,
        rowCount,
    );

    if (!skipRowValidation) {
        if (useUniformSequence) {
            if (sequenceKeyCount === 1 && sequenceKeys[0] < 0) {
                throw new Error('Invalid persisted term lookup uniform sequence key');
            }
        } else {
            let strictlyIncreasing = sequenceKeyCount > 0 && sequenceKeys[0] >= 0;
            if (strictlyIncreasing && deltaSequenceKeys) {
                for (let k = 1; k < sequenceKeyCount; ++k) {
                    if (sequenceKeys[k] <= sequenceKeys[k - 1]) {
                        strictlyIncreasing = false;
                        break;
                    }
                }
            } else {
                strictlyIncreasing = false;
            }
            if (!strictlyIncreasing) {
                /** @type {Set<number>} */
                const seenSeq = new Set();
                for (let k = 0; k < sequenceKeyCount; ++k) {
                    const value = sequenceKeys[k];
                    if (value < 0 || seenSeq.has(value)) {
                        throw new Error('Invalid persisted term lookup sequence key');
                    }
                    seenSeq.add(value);
                }
            }
        }
    }

    let actualReadingCount = 0;
    const usedSeq = (!skipRowValidation && !useUniformSequence) ? new Uint8Array(sequenceKeyCount) : null;
    if (exactOnlyMatches.length === 0) {
        for (let row = 0; row < rowCount; ++row) {
            if (expressionKeys[row] >= keyCount) {
                throw new Error('Invalid persisted term lookup expression key');
            }
            if (!noReadings) {
                const rk = readingKeys[row];
                if (rk !== U16_NULL) {
                    if (rk >= keyCount) { throw new Error('Invalid persisted term lookup reading key'); }
                    ++actualReadingCount;
                }
            }
            if (usedSeq !== null) {
                const sk = sequenceRowKeys[row];
                if (sk !== U16_NULL) {
                    if (sk >= sequenceKeyCount) { throw new Error('Invalid persisted term lookup sequence row key'); }
                    usedSeq[sk] = 1;
                }
            }
        }
        if (!noReadings && actualReadingCount !== readingPostingCount) {
            throw new Error('Incomplete persisted term lookup posting rows');
        }
        if (usedSeq !== null) {
            for (let k = 0; k < sequenceKeyCount; ++k) {
                if (usedSeq[k] === 0) { throw new Error('Unused persisted term lookup sequence key'); }
            }
        }
        return {hasMatch: false, exactOnlyMatches, exactMatchedRows: null, cols: null};
    }

    if (exactOnlyMatches.length === 1 && skipRowValidation) {
        const onlyKey = minMatchedKey;
        const onlyEntry = /** @type {{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}} */ (matchedKeyMap.get(onlyKey));
        if (noReadings) {
            for (let row = 0; row < rowCount; ++row) {
                if (expressionKeys[row] === onlyKey) { onlyEntry.expressionRows.push(row); }
            }
        } else {
            for (let row = 0; row < rowCount; ++row) {
                if (expressionKeys[row] === onlyKey) { onlyEntry.expressionRows.push(row); }
                if (readingKeys[row] === onlyKey) { onlyEntry.readingRows.push(row); }
            }
        }
    } else {
        for (let row = 0; row < rowCount; ++row) {
            const ek = expressionKeys[row];
            if (!skipRowValidation && ek >= keyCount) {
                throw new Error('Invalid persisted term lookup expression key');
            }
            if (ek >= minMatchedKey && ek <= maxMatchedKey) {
                const entry = matchedKeyMap.get(ek);
                if (typeof entry !== 'undefined') { entry.expressionRows.push(row); }
            }
            if (!noReadings) {
                const rk = readingKeys[row];
                if (rk !== U16_NULL) {
                    if (!skipRowValidation) {
                        if (rk >= keyCount) { throw new Error('Invalid persisted term lookup reading key'); }
                        ++actualReadingCount;
                    }
                    if (rk >= minMatchedKey && rk <= maxMatchedKey) {
                        const entry = matchedKeyMap.get(rk);
                        if (typeof entry !== 'undefined') { entry.readingRows.push(row); }
                    }
                }
            }
            if (usedSeq !== null) {
                const sk = sequenceRowKeys[row];
                if (sk !== U16_NULL) {
                    if (sk >= sequenceKeyCount) { throw new Error('Invalid persisted term lookup sequence row key'); }
                    usedSeq[sk] = 1;
                }
            }
        }
        if (!skipRowValidation) {
            if (!noReadings && actualReadingCount !== readingPostingCount) {
                throw new Error('Incomplete persisted term lookup posting rows');
            }
            if (usedSeq !== null) {
                for (let k = 0; k < sequenceKeyCount; ++k) {
                    if (usedSeq[k] === 0) { throw new Error('Unused persisted term lookup sequence key'); }
                }
            }
        }
    }

    /** @type {Map<number, {expressionBytes: Uint8Array, readingBytes: Uint8Array|null, sequence: number|null}>|null} */
    let exactMatchedRows = null;
    if (compactMatchedRowsOnly) {
        exactMatchedRows = new Map();
        const addRow = (/** @type {number} */ row) => {
            if (exactMatchedRows === null || exactMatchedRows.has(row)) { return; }
            const ek = expressionKeys[row];
            const rk = noReadings ? U16_NULL : readingKeys[row];
            const expressionBytes = getKeyBytesById(ek);
            const readingBytes = rk === U16_NULL ? null : getKeyBytesById(rk);
            let sequence = null;
            if (useUniformSequence) {
                sequence = uniformSequence !== null && uniformSequence >= 0 ? uniformSequence : null;
            } else {
                const sk = sequenceRowKeys[row];
                sequence = sk === U16_NULL ? null : sequenceKeys[sk];
            }
            exactMatchedRows.set(row, {expressionBytes, readingBytes, sequence});
        };
        for (let m = 0; m < exactOnlyMatches.length; ++m) {
            const match = exactOnlyMatches[m];
            for (let i = 0; i < match.expressionRows.length; ++i) { addRow(match.expressionRows[i]); }
            for (let i = 0; i < match.readingRows.length; ++i) { addRow(match.readingRows[i]); }
        }
    }

    return {
        hasMatch: true,
        exactOnlyMatches,
        exactMatchedRows,
        cols: compactMatchedRowsOnly ? null : cols,
    };
}
