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

import {hashTermKeyByteRange, hashTermKeyBytes} from './term-key-hash.js';
import {getValidatedStringOffsets} from './term-record-preinterned-plan.js';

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
const HASH_SLOT_TARGET_LOAD = 4;

/** @typedef {Readonly<{baseLength: number, derivedLength: number, baseHash: number, derivedHash: number}>} NativeTermLookupEncodingProof */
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
        Number.isSafeInteger(proof.derivedLength) && proof.derivedLength >= DERIVED_HEADER_BYTES &&
        CONTAINER_HEADER_BYTES + proof.baseLength + proof.derivedLength === bytes.byteLength &&
        Number.isInteger(proof.baseHash) && (proof.baseHash >>> 0) === proof.baseHash &&
        Number.isInteger(proof.derivedHash) && (proof.derivedHash >>> 0) === proof.derivedHash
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
 * @property {Uint16Array|null} keyOrder
 * @property {Uint16Array|null} keyReverseOrder
 * @property {Uint32Array|null} keyRadix
 * @property {Uint32Array|null} keyReverseRadix
 * @property {boolean} forwardReady
 * @property {boolean} reverseReady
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
                (readingKey !== READING_EQUALS_EXPRESSION_U32 && readingKey >= stringLengths.length)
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
    const formatVersion = sequencePlan.keys instanceof Float64Array ?
        WIDE_SEQUENCE_INDEX_FORMAT_VERSION :
        COMPACT_INDEX_FORMAT_VERSION;
    const sequenceKeyBytes = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ? 8 : 4;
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
    const keySlotCount = getHashSlotCount(keyCount);
    const sequenceSlotCount = getHashSlotCount(sequenceKeyCount);
    const alignedKeyBytesLength = align4(keyBytes.byteLength);
    const baseU16Count = keyCount + (rowCount * 3);
    const baseU16BytesLength = align4(baseU16Count * 2);
    const sequenceKeysOffset = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
        align8(BASE_HEADER_BYTES + alignedKeyBytesLength + baseU16BytesLength) :
        BASE_HEADER_BYTES + alignedKeyBytesLength + baseU16BytesLength;
    const baseByteLength = sequenceKeysOffset + (sequenceKeyCount * sequenceKeyBytes);
    const derivedU16Count =
        keySlotCount +
        keyCount +
        (keyCount + 1) +
        rowCount +
        (keyCount + 1) +
        readingPostingCount +
        sequenceSlotCount +
        sequenceKeyCount +
        (sequenceKeyCount + 1) +
        sequencePostingCount;
    const derivedByteLength = DERIVED_HEADER_BYTES + align4(derivedU16Count * 2);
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
    base.set(keyBytes, BASE_HEADER_BYTES);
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
    const persistedKeyLengths = takeBaseU16(keyCount);
    const persistedExpressionKeys = takeBaseU16(rowCount);
    const persistedReadingKeys = takeBaseU16(rowCount);
    const persistedSequenceRowKeys = takeBaseU16(rowCount);
    baseCursor = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ? align8(baseCursor) : align4(baseCursor);
    const persistedSequenceKeys = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
        new Float64Array(base.buffer, base.byteOffset + baseCursor, sequenceKeyCount) :
        new Int32Array(base.buffer, base.byteOffset + baseCursor, sequenceKeyCount);
    persistedSequenceKeys.set(sequencePlan.keys);
    let expectedKeyStart = 0;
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
        persistedKeyLengths[key] = length;
        expectedKeyStart = end;
    }
    for (let row = 0; row < rowCount; ++row) {
        const expressionKey = expressionKeys[row];
        const readingKey =
            isReadingEqualToExpression(readingEqualsExpressionList, row) ||
            readingKeys[row] === READING_EQUALS_EXPRESSION_U32 ?
                U16_NULL :
                readingKeys[row];
        if (
            expressionKey >= keyCount ||
            (readingKey !== U16_NULL && readingKey >= keyCount)
        ) {
            throw new Error('Invalid term lookup index row key');
        }
        persistedExpressionKeys[row] = expressionKey;
        persistedReadingKeys[row] = readingKey;
        persistedSequenceRowKeys[row] = sequencePlan.keyByRow[row];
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
    const readingPostingOffsets = takeCompact(keyCount + 1);
    const readingPostingRows = takeCompact(readingPostingCount);
    const sequenceHeads = takeCompact(sequenceSlotCount); sequenceHeads.fill(U16_NULL);
    const sequenceNext = takeCompact(sequenceKeyCount); sequenceNext.fill(U16_NULL);
    const sequencePostingOffsets = takeCompact(sequenceKeyCount + 1);
    const sequencePostingRows = takeCompact(sequencePostingCount);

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
    const baseLength = header[2];
    const derivedLength = header[3];
    if (
        header[0] !== CONTAINER_MAGIC ||
        !isSupportedIndexFormat(header[1]) ||
        baseLength < BASE_HEADER_BYTES ||
        derivedLength < DERIVED_HEADER_BYTES ||
        CONTAINER_HEADER_BYTES + baseLength + derivedLength !== bytes.byteLength
    ) {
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
    const {keyBytes, keyOffsets, expressionKeys, readingKeys, sequenceKeys, sequenceRowKeys} = parsePersistedTermLookupBase(base);
    /** @type {Array<{expressionBytes: Uint8Array, readingBytes: Uint8Array|null, sequence: number|null}>} */
    const rows = new Array(expressionKeys.length);
    for (let row = 0; row < rows.length; ++row) {
        const expressionKey = expressionKeys[row];
        const readingKey = readingKeys[row];
        const sequenceKey = sequenceRowKeys[row];
        rows[row] = {
            expressionBytes: getKeyBytes(keyBytes, keyOffsets, expressionKey),
            readingBytes: readingKey === U16_NULL ? null : getKeyBytes(keyBytes, keyOffsets, readingKey),
            sequence: sequenceKey === U16_NULL ? null : sequenceKeys[sequenceKey],
        };
    }
    return encodePersistedTermLookupIndex(rows);
}

/**
 * @param {Uint8Array} base
 * @returns {{keyBytes: Uint8Array, keyOffsets: Uint32Array, expressionKeys: Uint16Array, readingKeys: Uint16Array, sequenceKeys: Int32Array|Float64Array, sequenceRowKeys: Uint16Array}}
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
    const alignedKeyBytesLength = align4(keyBytesLength);
    const baseU16BytesLength = align4((keyCount + (rowCount * 3)) * 2);
    const sequenceKeysOffset = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
        align8(BASE_HEADER_BYTES + alignedKeyBytesLength + baseU16BytesLength) :
        BASE_HEADER_BYTES + alignedKeyBytesLength + baseU16BytesLength;
    const sequenceKeyBytes = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ? 8 : 4;
    if (
        rowCount === 0 ||
        rowCount >= U16_NULL ||
        keyCount === 0 ||
        keyCount >= U16_NULL ||
        sequenceKeyCount >= U16_NULL ||
        readingPostingCount > rowCount ||
        !isSupportedIndexFormat(formatVersion) ||
        base.byteLength !== sequenceKeysOffset + (sequenceKeyCount * sequenceKeyBytes)
    ) {
        throw new Error('Invalid persisted term lookup base dimensions');
    }
    const keyBytes = base.subarray(BASE_HEADER_BYTES, BASE_HEADER_BYTES + keyBytesLength);
    let cursor = BASE_HEADER_BYTES + alignedKeyBytesLength;
    /**
     * @param {number} length
     * @returns {Uint16Array}
     */
    const takeU16 = (length) => {
        const value = new Uint16Array(base.buffer, base.byteOffset + cursor, length);
        cursor += length * 2;
        return value;
    };
    const keyLengths = takeU16(keyCount);
    const expressionKeys = takeU16(rowCount);
    const readingKeys = takeU16(rowCount);
    const sequenceRowKeys = takeU16(rowCount);
    cursor = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ? align8(cursor) : align4(cursor);
    const sequenceKeys = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
        readFloat64Values(base.buffer, base.byteOffset + cursor, sequenceKeyCount) :
        new Int32Array(base.buffer, base.byteOffset + cursor, sequenceKeyCount);
    const keyOffsets = reconstructKeyOffsets(keyLengths, keyBytesLength);
    let actualReadingPostingCount = 0;
    const usedSequenceKeys = new Uint8Array(sequenceKeyCount);
    for (let row = 0; row < rowCount; ++row) {
        if (
            expressionKeys[row] >= keyCount ||
            (readingKeys[row] !== U16_NULL && readingKeys[row] >= keyCount) ||
            (sequenceRowKeys[row] !== U16_NULL && sequenceRowKeys[row] >= sequenceKeyCount)
        ) {
            throw new Error('Invalid persisted term lookup base row reference');
        }
        if (readingKeys[row] !== U16_NULL) { ++actualReadingPostingCount; }
        if (sequenceRowKeys[row] !== U16_NULL) { usedSequenceKeys[sequenceRowKeys[row]] = 1; }
    }
    if (actualReadingPostingCount !== readingPostingCount) {
        throw new Error('Invalid persisted term lookup base reading count');
    }
    const seenSequences = new Set();
    for (let key = 0; key < sequenceKeyCount; ++key) {
        const value = sequenceKeys[key];
        if (!Number.isSafeInteger(value) || value < 0 || usedSequenceKeys[key] === 0 || seenSequences.has(value)) {
            throw new Error('Invalid persisted term lookup base sequence key');
        }
        seenSequences.add(value);
    }
    return {keyBytes, keyOffsets, expressionKeys, readingKeys, sequenceKeys, sequenceRowKeys};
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
 * Parses an index whose complete byte payload has already passed its persisted
 * checksum. Structural validation remains strict, but recalculating every key
 * hash would duplicate the immediately preceding full-payload integrity pass.
 * @param {Uint8Array} bytes
 * @param {((bytes: Uint8Array, index: PersistedTermLookupIndex) => boolean)|null} [validateCompact=null]
 * @param {{chunk: Uint8Array, baseHash: number, derivedHash: number}|null} [writerEvidence=null] The retained writer range and both independently verified payload checksums.
 * @returns {PersistedTermLookupIndex}
 * @throws {Error} If the persisted index is malformed.
 */
export function parseChecksummedPersistedTermLookupIndex(bytes, validateCompact = null, writerEvidence = null) {
    const writerRange = writerEvidence === null ? void 0 : nativeTermLookupWriterPayloads.get(writerEvidence.chunk);
    const hasNativeWriterProof = (
        typeof writerRange !== 'undefined' && writerEvidence !== null &&
        bytes.buffer === writerEvidence.chunk.buffer &&
        bytes.byteOffset === writerEvidence.chunk.byteOffset + writerRange.offset &&
        bytes.byteLength === writerRange.length &&
        writerEvidence.baseHash === writerRange.proof.baseHash &&
        writerEvidence.derivedHash === writerRange.proof.derivedHash
    );
    return parsePersistedTermLookupIndexInternal(bytes, false, validateCompact, hasNativeWriterProof);
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} validateKeyHashBuckets
 * @param {((bytes: Uint8Array, index: PersistedTermLookupIndex) => boolean)|null} [validateCompact=null]
 * @returns {PersistedTermLookupIndex}
 * @param {boolean} [hasNativeWriterProof=false]
 * @throws {Error} If the persisted index is malformed.
 */
function parsePersistedTermLookupIndexInternal(bytes, validateKeyHashBuckets, validateCompact = null, hasNativeWriterProof = false) {
    if (bytes.byteLength < (CONTAINER_HEADER_BYTES + BASE_HEADER_BYTES + DERIVED_HEADER_BYTES) || (bytes.byteOffset & 3) !== 0) {
        throw new Error('Invalid persisted term lookup index header');
    }
    const containerHeader = new Uint32Array(bytes.buffer, bytes.byteOffset, CONTAINER_HEADER_U32_COUNT);
    const baseLength = containerHeader[2];
    const derivedLength = containerHeader[3];
    if (
        containerHeader[0] !== CONTAINER_MAGIC ||
        !isSupportedIndexFormat(containerHeader[1]) ||
        baseLength < BASE_HEADER_BYTES ||
        derivedLength < DERIVED_HEADER_BYTES ||
        CONTAINER_HEADER_BYTES + baseLength + derivedLength !== bytes.byteLength
    ) {
        throw new Error('Invalid persisted term lookup index container');
    }
    const baseOffset = CONTAINER_HEADER_BYTES;
    const derivedOffset = baseOffset + baseLength;
    const baseHeader = new Uint32Array(bytes.buffer, bytes.byteOffset + baseOffset, BASE_HEADER_U32_COUNT);
    const derivedHeader = new Uint32Array(bytes.buffer, bytes.byteOffset + derivedOffset, DERIVED_HEADER_U32_COUNT);
    const formatVersion = containerHeader[1];
    const rowCount = baseHeader[0];
    const keyCount = baseHeader[1];
    const keyBytesLength = baseHeader[2];
    const sequenceKeyCount = baseHeader[4];
    const readingPostingCount = baseHeader[5];
    const keySlotCount = derivedHeader[2];
    const sequenceSlotCount = derivedHeader[3];
    const sequencePostingCount = derivedHeader[6];
    if (
        rowCount === 0 ||
        rowCount >= U16_NULL ||
        keyCount === 0 ||
        readingPostingCount > rowCount ||
        sequenceKeyCount >= U16_NULL ||
        sequencePostingCount > rowCount ||
        sequenceKeyCount > sequencePostingCount ||
        baseHeader[3] !== formatVersion ||
        derivedHeader[0] !== rowCount ||
        derivedHeader[1] !== keyCount ||
        derivedHeader[4] !== readingPostingCount ||
        derivedHeader[5] !== sequenceKeyCount ||
        derivedHeader[7] !== formatVersion ||
        keyCount >= U16_NULL ||
        !isPowerOfTwo(keySlotCount) ||
        !isPowerOfTwo(sequenceSlotCount)
    ) {
        throw new Error('Invalid persisted term lookup index dimensions');
    }
    const alignedKeyBytesLength = align4(keyBytesLength);
    const baseU16BytesLength = align4((keyCount + (rowCount * 3)) * 2);
    const sequenceKeysRelativeOffset = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
        align8(BASE_HEADER_BYTES + alignedKeyBytesLength + baseU16BytesLength) :
        BASE_HEADER_BYTES + alignedKeyBytesLength + baseU16BytesLength;
    const sequenceKeyBytes = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ? 8 : 4;
    if (baseLength !== sequenceKeysRelativeOffset + (sequenceKeyCount * sequenceKeyBytes)) {
        throw new Error('Invalid persisted term lookup base length');
    }
    const derivedU16Count =
        keySlotCount +
        keyCount +
        (keyCount + 1) +
        rowCount +
        (keyCount + 1) +
        readingPostingCount +
        sequenceSlotCount +
        sequenceKeyCount +
        (sequenceKeyCount + 1) +
        sequencePostingCount;
    if (derivedLength !== DERIVED_HEADER_BYTES + align4(derivedU16Count * 2)) {
        throw new Error('Invalid persisted term lookup derived length');
    }
    const keyBytes = bytes.subarray(baseOffset + BASE_HEADER_BYTES, baseOffset + BASE_HEADER_BYTES + keyBytesLength);
    let baseCursor = baseOffset + BASE_HEADER_BYTES + alignedKeyBytesLength;
    /**
     * @param {number} length
     * @returns {Uint16Array}
     */
    const takeBaseU16 = (length) => {
        const value = new Uint16Array(bytes.buffer, bytes.byteOffset + baseCursor, length);
        baseCursor += length * 2;
        return value;
    };
    const keyLengths = takeBaseU16(keyCount);
    const expressionKeys = takeBaseU16(rowCount);
    const readingKeys = takeBaseU16(rowCount);
    const sequenceRowKeys = takeBaseU16(rowCount);
    baseCursor = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ? align8(baseCursor) : align4(baseCursor);
    const sequenceKeys = formatVersion === WIDE_SEQUENCE_INDEX_FORMAT_VERSION ?
        readFloat64Values(bytes.buffer, bytes.byteOffset + baseCursor, sequenceKeyCount) :
        new Int32Array(bytes.buffer, bytes.byteOffset + baseCursor, sequenceKeyCount);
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
    const readingPostingOffsets = takeCompact(keyCount + 1);
    const readingPostingRows = takeCompact(readingPostingCount);
    const sequenceHeads = takeCompact(sequenceSlotCount);
    const sequenceNext = takeCompact(sequenceKeyCount);
    const sequencePostingOffsets = takeCompact(sequenceKeyCount + 1);
    const sequencePostingRows = takeCompact(sequencePostingCount);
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
        keyOrder: null,
        keyReverseOrder: null,
        keyRadix: null,
        keyReverseRadix: null,
        forwardReady: false,
        reverseReady: false,
    };
    if (
        (!hasNativeWriterProof || formatVersion !== COMPACT_INDEX_FORMAT_VERSION) &&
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
    const baseHeader = new Uint32Array(base.buffer, base.byteOffset, BASE_HEADER_U32_COUNT);
    const derivedHeader = new Uint32Array(derived.buffer, derived.byteOffset, DERIVED_HEADER_U32_COUNT);
    const keyCount = baseHeader[1];
    const keyBytesLength = baseHeader[2];
    const keySlotCount = derivedHeader[2];
    const lengthsStart = BASE_HEADER_BYTES + align4(keyBytesLength);
    if (
        keyCount === 0 || keyCount >= U16_NULL || derivedHeader[1] !== keyCount ||
        !isPowerOfTwo(keySlotCount) || lengthsStart + keyCount * 2 > base.byteLength ||
        DERIVED_HEADER_BYTES + (keySlotCount + keyCount) * 2 > derived.byteLength
    ) {
        throw new Error('Invalid owned term lookup key table');
    }
    const keyHeads = new Uint16Array(derived.buffer, derived.byteOffset + DERIVED_HEADER_BYTES, keySlotCount);
    if (!queries.some(({bytes: query, hash}) => query.length > 0 && keyHeads[hash & (keySlotCount - 1)] !== U16_NULL)) { return false; }
    const keyNext = new Uint16Array(derived.buffer, keyHeads.byteOffset + keyHeads.byteLength, keyCount);
    const keyBytes = base.subarray(BASE_HEADER_BYTES, BASE_HEADER_BYTES + keyBytesLength);
    const keyLengths = new Uint16Array(base.buffer, base.byteOffset + lengthsStart, keyCount);
    const keyOffsets = reconstructKeyOffsets(keyLengths, keyBytesLength, keyOffsetScratch);
    const keyTable = {keyBytes, keyOffsets, keyHeads, keyNext};
    return queries.some(({bytes: query, hash}) => findKey(keyTable, query, hash) >= 0);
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
    const key = findKey(index, query, queryHash);
    if (key < 0) { return; }
    appendPostingRows(index, key, 'expression', expressionRows, rowOffset);
    appendPostingRows(index, key, 'reading', readingRows, rowOffset);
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
    if (query.byteLength === 0) { return []; }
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
        for (let posting = index.readingPostingOffsets[key]; posting < index.readingPostingOffsets[key + 1]; ++posting) {
            reading.push({id: rowOffset + index.readingPostingRows[posting], exact});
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
    if (!Number.isInteger(row) || row < 0 || row >= index.expressionKeys.length) { return null; }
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
    if (!Number.isInteger(row) || row < 0 || row >= index.expressionKeys.length) { return null; }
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
    validatePostingRows(
        index.readingPostingOffsets,
        index.readingPostingRows,
        index.readingKeys,
        rowSeen,
        2,
    );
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
    // Every posting has a distinct row with the corresponding key. Expression
    // postings already number exactly one per row. For optional columns, check
    // that the posting counts cover every row where the key is present.
    let readingKeyCount = 0;
    let sequenceKeyCount = 0;
    for (let row = 0; row < rowCount; ++row) {
        if (index.readingKeys[row] !== U16_NULL) { ++readingKeyCount; }
        if (index.sequenceRowKeys[row] !== U16_NULL) { ++sequenceKeyCount; }
    }
    if (readingKeyCount !== index.readingPostingRows.length) {
        throw new Error('Incomplete persisted term lookup posting rows');
    }
    if (sequenceKeyCount !== index.sequencePostingRows.length) {
        throw new Error('Incomplete persisted sequence lookup postings');
    }
}

/**
 * Reconstructs cumulative key offsets from compact persisted UTF-8 lengths.
 * @param {Uint16Array} lengths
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
 * @param {Uint16Array|Uint32Array} readingKeys
 * @param {boolean[]|Uint8Array|undefined} readingEqualsExpressionList
 * @param {Uint16Array} heads
 * @param {Uint16Array} next
 * @param {Int32Array|Float64Array} keys
 * @param {Uint16Array} postingOffsets
 * @param {Uint16Array} postingRows
 * @param {Uint16Array} keyByRow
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
    for (let key = 0; key < keys.length; ++key) {
        insertHash(heads, next, key, hashSequence(keys[key]));
    }
    const rowCount = expressionKeys.length;
    for (let row = 0; row < rowCount; ++row) {
        ++expressionOffsets[expressionKeys[row] + 1];
        const readingKey = isReadingEqualToExpression(readingEqualsExpressionList, row) ? U16_NULL : readingKeys[row];
        if (readingKey !== U16_NULL) { ++readingOffsets[readingKey + 1]; }
        const sequenceKey = keyByRow[row];
        if (sequenceKey !== U16_NULL) { ++postingOffsets[sequenceKey + 1]; }
    }
    for (let key = 1; key < expressionOffsets.length; ++key) {
        expressionOffsets[key] += expressionOffsets[key - 1];
        readingOffsets[key] += readingOffsets[key - 1];
    }
    for (let key = 1; key < postingOffsets.length; ++key) {
        postingOffsets[key] += postingOffsets[key - 1];
    }
    for (let row = rowCount - 1; row >= 0; --row) {
        const expressionKey = expressionKeys[row];
        expressionRows[--expressionOffsets[expressionKey + 1]] = row;
        const readingKey = isReadingEqualToExpression(readingEqualsExpressionList, row) ? U16_NULL : readingKeys[row];
        if (readingKey !== U16_NULL) {
            readingRows[--readingOffsets[readingKey + 1]] = row;
        }
        const sequenceKey = keyByRow[row];
        if (sequenceKey !== U16_NULL) {
            // Forward filling while rows descend preserves the previous
            // row-chained index's newest-first sequence result order.
            postingRows[postingOffsets[sequenceKey]++] = row;
        }
    }
    const keyCount = expressionOffsets.length - 1;
    for (let key = 1; key < keyCount; ++key) {
        expressionOffsets[key] = expressionOffsets[key + 1];
        readingOffsets[key] = readingOffsets[key + 1];
    }
    expressionOffsets[keyCount] = expressionRows.length;
    readingOffsets[keyCount] = readingRows.length;
    for (let key = keys.length; key > 0; --key) {
        postingOffsets[key] = postingOffsets[key - 1];
    }
    postingOffsets[0] = 0;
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
    return value === COMPACT_INDEX_FORMAT_VERSION || value === WIDE_SEQUENCE_INDEX_FORMAT_VERSION;
}

/**
 * @param {number} value
 * @returns {number}
 */
function align8(value) {
    return (value + 7) & ~7;
}

/**
 * @param {number} value
 * @returns {number}
 */
function align4(value) {
    return (value + 3) & ~3;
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
