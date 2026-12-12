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

import {createTermKeyHashState, finishTermKeyHashState, hashTermKeyBytes} from './term-key-hash.js';
import {registerNativeLookupIndexAccelerators} from './term-lookup-index.js';

const MAX_COMPACT_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_LZ4_WORK_BYTES = 32 * 1024 * 1024;
const REQUEST_WORD_COUNT = 22;
const BUILD_DERIVED_REQUEST_WORD_COUNT = 27;
const QUERY_BASE_EXACT_REQUEST_WORD_COUNT = 28;
const EMPTY_U8 = new Uint8Array(0);
const EMPTY_U16 = new Uint16Array(0);
const EMPTY_U32 = new Uint32Array(0);
const MAX_BLOOM_WORD_COUNT = (1 << 26) >>> 5;
const MAX_BLOOM_BATCH_ENTRIES = 65536;

/** @typedef {import('./term-lookup-index.js').PersistedTermLookupIndex} PersistedTermLookupIndex */
/** @typedef {(bytes: Uint8Array, index: PersistedTermLookupIndex) => boolean} ValidateCompactIndex */
/** @typedef {{wordCount: number, probe: (hash1s: Uint32Array, hash2s: Uint32Array, lengths: Uint32Array) => {rawBytes: number, possibleDuplicateBytes: number}, insert: (hash1s: Uint32Array, hash2s: Uint32Array, lengths: Uint32Array) => void, release: () => void}} NativeBloomAccelerator */

/** @typedef {(params: {uniqueIndexList: Uint32Array, resolvedOffsets: Float64Array, resolvedLengths: Uint32Array, count: number, contentOffsetBase: number, scoreList: Int32Array|null, uniformScore: number, hasUniformScore: boolean, maxPackedCap: number, borrowOutput?: boolean}) => Uint8Array|null} NativeEncodePackedOffsetRecordFields */
/** @typedef {(bytes: Uint8Array, count: number, runCount: number) => Uint32Array|null} NativeValidatePackedRecordFields */
/** @typedef {{validate: ValidateCompactIndex, checksum: (bytes: Uint8Array) => number, encodePackedOffsetRecordFields?: NativeEncodePackedOffsetRecordFields|null, validatePackedRecordFields?: NativeValidatePackedRecordFields|null}} NativeLookupChecks */

/** @type {Promise<NativeLookupChecks|null>|null} */
let validatorPromise = null;
/** @type {WebAssembly.Module|null} */
let compiledValidatorModule = null;
/** @type {WebAssembly.Instance|null} */
let bloomPoolInstance = null;
let bloomPoolInUse = false;
let bloomPoolDirty = false;
let bloomPoolWordCount = 0;

/**
 * @param {WebAssembly.Instance} instance
 * @param {number} wordCount
 * @param {() => void} [onRelease]
 * @param {boolean} [needsClear=false]
 * @returns {NativeBloomAccelerator|null}
 */
export function createNativeBloomAccelerator(instance, wordCount, onRelease = () => {}, needsClear = false) {
    const {memory, __heap_base: heapBase, bloomClear, bloomProbe, bloomInsert} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof bloomClear !== 'function' ||
        typeof bloomProbe !== 'function' ||
        typeof bloomInsert !== 'function' ||
        !Number.isSafeInteger(wordCount) ||
        wordCount < 2 ||
        wordCount > MAX_BLOOM_WORD_COUNT ||
        (wordCount & (wordCount - 1)) !== 0
    ) {
        return null;
    }

    const totalsStart = Math.ceil(heapBase.value / 16) * 16;
    const wordsStart = totalsStart + 16;
    const scratchStart = wordsStart + wordCount * 4;
    /** @param {number} entryCount */
    const ensureCapacity = (entryCount) => {
        const clamped = Math.min(MAX_BLOOM_BATCH_ENTRIES, Math.max(1, entryCount));
        const required = scratchStart + clamped * 12;
        const missing = required - memory.buffer.byteLength;
        if (missing > 0) {
            memory.grow(Math.ceil(missing / 65536));
        }
    };
    ensureCapacity(1);
    if (needsClear) {
        bloomClear(wordsStart, wordCount);
    }

    /** @type {ArrayBufferLike|null} */
    let cachedBuffer = null;
    /** @type {Float64Array|null} */
    let totalsView = null;
    /** @type {Uint32Array|null} */
    let u32View = null;
    /** @type {Uint32Array|null} */
    let cachedHash1s = null;
    /** @type {Uint32Array|null} */
    let cachedHash2s = null;
    /** @type {Uint32Array|null} */
    let cachedLengths = null;
    let cachedCount = 0;
    let cachedH1Ptr = 0;
    let cachedH2Ptr = 0;
    let cachedLenPtr = 0;
    let released = false;

    const refreshViews = () => {
        const buffer = memory.buffer;
        if (buffer !== cachedBuffer) {
            cachedBuffer = buffer;
            totalsView = new Float64Array(buffer, totalsStart, 2);
            u32View = new Uint32Array(buffer);
        }
    };

    /**
     * @param {Uint32Array} hash1s
     * @param {Uint32Array} hash2s
     * @param {Uint32Array} lengths
     * @param {number} start
     * @param {number} batchCount
     * @returns {{h1Ptr: number, h2Ptr: number, lenPtr: number}}
     */
    const stageBatch = (hash1s, hash2s, lengths, start, batchCount) => {
        ensureCapacity(batchCount);
        refreshViews();
        const u32 = /** @type {Uint32Array} */ (u32View);
        const h1Ptr = scratchStart;
        const h2Ptr = h1Ptr + batchCount * 4;
        const lenPtr = h2Ptr + batchCount * 4;
        if (start === 0 && batchCount === lengths.length) {
            u32.set(hash1s, h1Ptr >>> 2);
            u32.set(hash2s, h2Ptr >>> 2);
            u32.set(lengths, lenPtr >>> 2);
        } else {
            u32.set(hash1s.subarray(start, start + batchCount), h1Ptr >>> 2);
            u32.set(hash2s.subarray(start, start + batchCount), h2Ptr >>> 2);
            u32.set(lengths.subarray(start, start + batchCount), lenPtr >>> 2);
        }
        return {h1Ptr, h2Ptr, lenPtr};
    };

    return {
        wordCount,
        probe(hash1s, hash2s, lengths) {
            if (released) { throw new Error('Native Bloom accelerator has been released'); }
            const count = lengths.length;
            if (count === 0) {
                return {rawBytes: 0, possibleDuplicateBytes: 0};
            }
            if (count <= MAX_BLOOM_BATCH_ENTRIES) {
                const {h1Ptr, h2Ptr, lenPtr} = stageBatch(hash1s, hash2s, lengths, 0, count);
                bloomProbe(wordsStart, wordCount, h1Ptr, h2Ptr, lenPtr, count, totalsStart);
                cachedHash1s = hash1s;
                cachedHash2s = hash2s;
                cachedLengths = lengths;
                cachedCount = count;
                cachedH1Ptr = h1Ptr;
                cachedH2Ptr = h2Ptr;
                cachedLenPtr = lenPtr;
                const totals = /** @type {Float64Array} */ (totalsView);
                return {rawBytes: totals[0], possibleDuplicateBytes: totals[1]};
            }
            cachedHash1s = null;
            cachedHash2s = null;
            cachedLengths = null;
            cachedCount = 0;
            let rawBytes = 0;
            let possibleDuplicateBytes = 0;
            for (let start = 0; start < count; start += MAX_BLOOM_BATCH_ENTRIES) {
                const batchCount = Math.min(MAX_BLOOM_BATCH_ENTRIES, count - start);
                const {h1Ptr, h2Ptr, lenPtr} = stageBatch(hash1s, hash2s, lengths, start, batchCount);
                bloomProbe(wordsStart, wordCount, h1Ptr, h2Ptr, lenPtr, batchCount, totalsStart);
                const totals = /** @type {Float64Array} */ (totalsView);
                rawBytes += totals[0];
                possibleDuplicateBytes += totals[1];
            }
            return {rawBytes, possibleDuplicateBytes};
        },
        insert(hash1s, hash2s, lengths) {
            if (released) { throw new Error('Native Bloom accelerator has been released'); }
            const count = lengths.length;
            if (count === 0) { return; }
            if (
                count === cachedCount &&
                hash1s === cachedHash1s &&
                hash2s === cachedHash2s &&
                lengths === cachedLengths
            ) {
                bloomInsert(wordsStart, wordCount, cachedH1Ptr, cachedH2Ptr, cachedLenPtr, count);
                cachedHash1s = null;
                cachedHash2s = null;
                cachedLengths = null;
                cachedCount = 0;
                return;
            }
            cachedHash1s = null;
            cachedHash2s = null;
            cachedLengths = null;
            cachedCount = 0;
            for (let start = 0; start < count; start += MAX_BLOOM_BATCH_ENTRIES) {
                const batchCount = Math.min(MAX_BLOOM_BATCH_ENTRIES, count - start);
                const {h1Ptr, h2Ptr, lenPtr} = stageBatch(hash1s, hash2s, lengths, start, batchCount);
                bloomInsert(wordsStart, wordCount, h1Ptr, h2Ptr, lenPtr, batchCount);
            }
        },
        release() {
            if (released) { return; }
            released = true;
            cachedHash1s = null;
            cachedHash2s = null;
            cachedLengths = null;
            cachedCount = 0;
            onRelease();
        },
    };
}

/**
 * Acquires a single-owner WASM Bloom filter lease backed by an isolated
 * instance of the already-compiled validator module. Returns null if the
 * module is not ready or the pooled instance is currently leased.
 * @param {number} wordCount
 * @returns {NativeBloomAccelerator|null}
 */
export function acquireNativeBloomAccelerator(wordCount) {
    if (
        bloomPoolInUse ||
        compiledValidatorModule === null ||
        !Number.isSafeInteger(wordCount) ||
        wordCount < 2 ||
        wordCount > MAX_BLOOM_WORD_COUNT ||
        (wordCount & (wordCount - 1)) !== 0
    ) {
        return null;
    }
    try {
        if (bloomPoolInstance === null) {
            bloomPoolInstance = new WebAssembly.Instance(compiledValidatorModule);
            bloomPoolDirty = false;
            bloomPoolWordCount = 0;
        }
        const needsClear = bloomPoolDirty || (bloomPoolWordCount !== 0 && bloomPoolWordCount !== wordCount);
        const accelerator = createNativeBloomAccelerator(
            bloomPoolInstance,
            wordCount,
            () => {
                bloomPoolInUse = false;
            },
            needsClear,
        );
        if (accelerator === null) { return null; }
        bloomPoolInUse = true;
        bloomPoolWordCount = wordCount;
        bloomPoolDirty = false;
        const originalInsert = accelerator.insert;
        accelerator.insert = (hash1s, hash2s, lengths) => {
            bloomPoolDirty = true;
            originalInsert(hash1s, hash2s, lengths);
        };
        return accelerator;
    } catch (_) {
        return null;
    }
}

/**
 * Starts only for a nonempty exact lookup selection, while the store opens
 * the index and record snapshots. The regular validator owns all fallbacks.
 * @returns {Promise<NativeLookupChecks|null>}
 */
export function loadNativeLookupChecks() {
    validatorPromise ??= (async () => {
        const response = await fetch(new URL('../../lib/term-lookup-compact-validator.wasm', import.meta.url));
        if (!response.ok) { return null; }
        let module;
        let instance;
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                ({module, instance} = await WebAssembly.instantiateStreaming(response.clone()));
            } catch {
                ({module, instance} = await WebAssembly.instantiate(await response.arrayBuffer()));
            }
        } else {
            ({module, instance} = await WebAssembly.instantiate(await response.arrayBuffer()));
        }
        compiledValidatorModule = module;
        const validate = createCompactIndexValidator(instance);
        if (validate === null) { return null; }
        const checksum = createIndexChecksum(instance);
        const decompressLz4 = createNativeLz4Decompressor(instance);
        const decodeBaseColumns = createNativeBaseColumnsDecoder(instance);
        const buildDerived = createNativeDerivedBuilder(instance);
        const queryBaseExact = createNativeExactBaseQuerier(instance);
        const encodePackedOffsetRecordFields = createNativePackedOffsetRecordFieldsEncoder(instance);
        const validatePackedRecordFields = createNativePackedRecordFieldsValidator(instance);
        if (decompressLz4 !== null || decodeBaseColumns !== null || buildDerived !== null || queryBaseExact !== null) {
            registerNativeLookupIndexAccelerators({
                ...(decompressLz4 !== null ? {decompressLz4} : {}),
                ...(decodeBaseColumns !== null ? {decodeBaseColumns} : {}),
                ...(buildDerived !== null ? {buildDerived} : {}),
                ...(queryBaseExact !== null ? {queryBaseExact} : {}),
            });
        }
        return {validate, checksum, encodePackedOffsetRecordFields, validatePackedRecordFields};
    })().catch(() => null);
    return validatorPromise;
}

/**
 * Hash large selected-index sections in the validator's already allocated heap.
 * Both operations are synchronous and keep no borrowed views between calls.
 * @param {WebAssembly.Instance} instance
 * @returns {(bytes: Uint8Array) => number}
 */
export function createIndexChecksum(instance) {
    const {memory, __heap_base: heapBase, updateTermKeyHashStripes} = instance.exports;
    if (!(memory instanceof WebAssembly.Memory) || !(heapBase instanceof WebAssembly.Global) ||
    typeof heapBase.value !== 'number' || typeof updateTermKeyHashStripes !== 'function') { return hashTermKeyBytes; }

    const lanesStart = Math.ceil(heapBase.value / 16) * 16;
    const dataStart = lanesStart + 16;
    /** @type {ArrayBufferLike|null} */
    let cachedBuffer = null;
    let capacity = 0;
    /** @type {Uint32Array|null} */
    let lanes = null;
    /** @type {Uint8Array|null} */
    let scratch = null;
    return (bytes) => {
        if (bytes.byteLength < 16 * 1024) { return hashTermKeyBytes(bytes); }
        const buffer = memory.buffer;
        if (buffer !== cachedBuffer) {
            cachedBuffer = buffer;
            capacity = Math.min(256 * 1024, Math.floor((buffer.byteLength - dataStart) / 16) * 16);
            if (capacity >= 4096) {
                lanes = new Uint32Array(buffer, lanesStart, 4);
                scratch = new Uint8Array(buffer, dataStart, capacity);
            } else {
                lanes = null;
                scratch = null;
            }
        }
        if (lanes === null || scratch === null) { return hashTermKeyBytes(bytes); }
        const state = createTermKeyHashState();
        lanes.set(state.lanes);
        const end = bytes.length - bytes.length % 16;
        for (let offset = 0; offset < end; offset += capacity) {
            const part = bytes.subarray(offset, Math.min(end, offset + capacity));
            scratch.set(part);
            updateTermKeyHashStripes(lanesStart, dataStart, part.length / 16);
        }
        state.lanes = [lanes[0], lanes[1], lanes[2], lanes[3]];
        state.tail = [...bytes.subarray(end)];
        return finishTermKeyHashState(state, bytes.length);
    };
}

/**
 * @param {WebAssembly.Instance} instance
 * @returns {ValidateCompactIndex|null}
 */
export function createCompactIndexValidator(instance) {
    const {memory, __heap_base: heapBase, validateCompactIndex} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof validateCompactIndex !== 'function'
    ) { return null; }

    const requestStart = heapBase.value;
    const payloadStart = Math.ceil((requestStart + REQUEST_WORD_COUNT * 4) / 8) * 8;
    return (bytes, index) => {
        if (
            !(index.sequenceKeys instanceof Int32Array) ||
            bytes.byteLength > MAX_COMPACT_INDEX_BYTES
        ) {
            return false;
        }
        try {
            return validateCompact(bytes, index, memory, requestStart, validateCompactIndex, payloadStart);
        } catch (_) {
            return false;
        }
    };
}

/**
 * All views come from the compact layout parser. Copy the row keys and derived
 * tables into WASM and give the validator offsets into that copy.
 * @param {Uint8Array} bytes
 * @param {PersistedTermLookupIndex} index
 * @param {WebAssembly.Memory} memory
 * @param {number} requestStart
 * @param {Function} validateCompactIndex
 * @param {number} payloadStart
 * @returns {boolean}
 */
function validateCompact(bytes, index, memory, requestStart, validateCompactIndex, payloadStart) {
    const {
        keyHeads,
        keyNext,
        expressionPostingRows,
        expressionPostingOffsets,
        expressionKeys,
        readingPostingRows,
        readingPostingOffsets,
        readingKeys,
        sequenceHeads,
        sequenceNext,
        sequenceKeys,
        sequencePostingRows,
        sequencePostingOffsets,
        sequenceRowKeys,
        uniformSequence,
        noReadings,
    } = index;
    const isUniformSequence = uniformSequence !== null;
    const hasNoReadings = noReadings === true;
    const rowCount = expressionKeys.length;
    // An odd key count puts expressionKeys halfway through a four-byte word.
    // Keep the following int32 sequence keys aligned in WASM.
    const relativeStart = expressionKeys.byteOffset - bytes.byteOffset;
    const copyStart = relativeStart - (relativeStart % 4);
    const columns = bytes.subarray(copyStart);
    const scratchStart = payloadStart + columns.byteLength;
    const required = scratchStart + keyNext.length + sequenceKeys.length + rowCount;
    const missing = required - memory.buffer.byteLength;
    if (missing > 0) {
        memory.grow(Math.ceil(missing / 65536));
    }

    new Uint8Array(memory.buffer, payloadStart, columns.byteLength).set(columns);
    /**
     * @param {ArrayBufferView} view
     * @returns {number}
     */
    const offset = (view) => payloadStart + view.byteOffset - columns.byteOffset;
    // This layout matches CompactIndex in the bundled validator. Indices are
    // uint16; compact sequence values are nonnegative int32.
    new Uint32Array(memory.buffer, requestStart, REQUEST_WORD_COUNT).set([
        offset(keyHeads),
        keyHeads.length,
        offset(keyNext),
        keyNext.length,
        offset(expressionPostingRows),
        offset(expressionPostingOffsets),
        offset(expressionKeys),
        rowCount,
        hasNoReadings ? 0 : offset(readingPostingRows),
        hasNoReadings ? 0 : offset(readingPostingOffsets),
        hasNoReadings ? 0 : offset(readingKeys),
        hasNoReadings ? 0 : readingPostingRows.length,
        isUniformSequence ? 0 : offset(sequenceHeads),
        isUniformSequence ? 0 : sequenceHeads.length,
        isUniformSequence ? 0 : offset(sequenceNext),
        sequenceKeys.length > 0 ? offset(sequenceKeys) : 0,
        sequenceKeys.length,
        isUniformSequence ? 0 : offset(sequencePostingRows),
        isUniformSequence ? 0 : offset(sequencePostingOffsets),
        isUniformSequence ? 0 : offset(sequenceRowKeys),
        isUniformSequence ? 0 : sequencePostingRows.length,
        scratchStart,
    ]);
    return validateCompactIndex(requestStart) === 1;
}

/**
 * @param {number} value
 * @returns {number}
 */
function align4(value) {
    return (value + 3) & ~3;
}

/**
 * @param {WebAssembly.Instance} instance
 * @returns {((src: Uint8Array, uncompressedLength: number) => Uint8Array|null)|null}
 */
export function createNativeLz4Decompressor(instance) {
    const {memory, __heap_base: heapBase, lz4Decompress} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof lz4Decompress !== 'function'
    ) {
        return null;
    }
    const basePtr = Math.ceil(heapBase.value / 16) * 16;
    return (src, uncompressedLength) => {
        const srcLen = src.byteLength;
        if (
            srcLen === 0 ||
            uncompressedLength <= 0 ||
            (srcLen + uncompressedLength) > MAX_LZ4_WORK_BYTES
        ) {
            return null;
        }
        try {
            const srcPtr = basePtr;
            const dstPtr = Math.ceil((srcPtr + srcLen) / 16) * 16;
            const required = dstPtr + uncompressedLength + 16;
            const missing = required - memory.buffer.byteLength;
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            new Uint8Array(memory.buffer, srcPtr, srcLen).set(src);
            const written = lz4Decompress(srcPtr, srcLen, dstPtr, uncompressedLength) >>> 0;
            if (written !== uncompressedLength) { return null; }
            return new Uint8Array(memory.buffer.slice(dstPtr, dstPtr + uncompressedLength));
        } catch (_) {
            return null;
        }
    };
}

/**
 * @param {WebAssembly.Instance} instance
 * @returns {NonNullable<import('./term-lookup-index.js').NativeLookupIndexAccelerators['buildDerived']>|null}
 */
export function createNativeDerivedBuilder(instance) {
    const {memory, __heap_base: heapBase, buildDerivedFromBase} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof buildDerivedFromBase !== 'function'
    ) {
        return null;
    }
    const requestStart = Math.ceil(heapBase.value / 8) * 8;
    const dataStart = Math.ceil((requestStart + BUILD_DERIVED_REQUEST_WORD_COUNT * 4) / 8) * 8;
    return (params) => {
        const {
            keyBytes,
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
            keySlotCount,
            sequenceSlotCount,
        } = params;
        try {
            let cursor = dataStart;
            const keyBytesPtr = cursor;
            cursor += align4(keyBytes.byteLength);
            const keyLengthsPtr = cursor;
            cursor += align4(keyLengths.byteLength);
            const expressionKeysPtr = cursor;
            cursor += align4(expressionKeys.byteLength);
            const readingKeysPtr = noReadings ? 0 : cursor;
            if (!noReadings) { cursor += align4(readingKeys.byteLength); }
            const sequenceKeysPtr = sequenceKeyCount > 0 ? cursor : 0;
            if (sequenceKeyCount > 0) { cursor += align4(sequenceKeys.byteLength); }
            const sequenceRowKeysPtr = useUniformSequence ? 0 : cursor;
            if (!useUniformSequence) { cursor += align4(sequenceRowKeys.byteLength); }

            const keyOffsetsPtr = cursor;
            const keyOffsetsBytes = (keyCount + 1) * 4;
            cursor += keyOffsetsBytes;
            const keyHeadsPtr = cursor;
            const keyHeadsBytes = keySlotCount * 2;
            cursor += align4(keyHeadsBytes);
            const keyNextPtr = cursor;
            const keyNextBytes = keyCount * 2;
            cursor += align4(keyNextBytes);
            const exprOffsetsPtr = cursor;
            const exprOffsetsBytes = (keyCount + 1) * 2;
            cursor += align4(exprOffsetsBytes);
            const exprRowsPtr = cursor;
            const exprRowsBytes = rowCount * 2;
            cursor += align4(exprRowsBytes);
            const readingOffsetsPtr = noReadings ? 0 : cursor;
            const readingOffsetsBytes = noReadings ? 0 : (keyCount + 1) * 2;
            if (!noReadings) { cursor += align4(readingOffsetsBytes); }
            const readingRowsPtr = (noReadings || readingPostingCount === 0) ? 0 : cursor;
            const readingRowsBytes = noReadings ? 0 : readingPostingCount * 2;
            if (!noReadings && readingPostingCount > 0) { cursor += align4(readingRowsBytes); }
            const seqHeadsPtr = useUniformSequence ? 0 : cursor;
            const seqHeadsBytes = useUniformSequence ? 0 : sequenceSlotCount * 2;
            if (!useUniformSequence) { cursor += align4(seqHeadsBytes); }
            const seqNextPtr = useUniformSequence ? 0 : cursor;
            const seqNextBytes = useUniformSequence ? 0 : sequenceKeyCount * 2;
            if (!useUniformSequence) { cursor += align4(seqNextBytes); }
            const seqOffsetsPtr = useUniformSequence ? 0 : cursor;
            const seqOffsetsBytes = useUniformSequence ? 0 : (sequenceKeyCount + 1) * 2;
            if (!useUniformSequence) { cursor += align4(seqOffsetsBytes); }
            const seqRowsPtr = useUniformSequence ? 0 : cursor;
            if (!useUniformSequence) { cursor += align4(rowCount * 2); }

            const missing = cursor - memory.buffer.byteLength;
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            const buf = memory.buffer;
            new Uint8Array(buf, keyBytesPtr, keyBytes.byteLength).set(keyBytes);
            if (useU8KeyLengths) {
                new Uint8Array(buf, keyLengthsPtr, keyLengths.byteLength).set(/** @type {Uint8Array} */ (keyLengths));
            } else {
                new Uint16Array(buf, keyLengthsPtr, keyCount).set(/** @type {Uint16Array} */ (keyLengths));
            }
            new Uint16Array(buf, expressionKeysPtr, rowCount).set(expressionKeys);
            if (!noReadings) {
                new Uint16Array(buf, readingKeysPtr, rowCount).set(readingKeys);
            }
            if (sequenceKeyCount > 0) {
                new Int32Array(buf, sequenceKeysPtr, sequenceKeyCount).set(sequenceKeys);
            }
            if (!useUniformSequence) {
                new Uint16Array(buf, sequenceRowKeysPtr, rowCount).set(sequenceRowKeys);
            }
            new Uint32Array(buf, requestStart, BUILD_DERIVED_REQUEST_WORD_COUNT).set([
                keyBytesPtr,
                keyBytes.byteLength,
                keyLengthsPtr,
                keyCount,
                useU8KeyLengths ? 1 : 0,
                expressionKeysPtr,
                rowCount,
                readingKeysPtr,
                readingPostingCount,
                noReadings ? 1 : 0,
                sequenceKeysPtr,
                sequenceKeyCount,
                sequenceRowKeysPtr,
                useUniformSequence ? 1 : 0,
                keyOffsetsPtr,
                keyHeadsPtr,
                keySlotCount,
                keyNextPtr,
                exprOffsetsPtr,
                exprRowsPtr,
                readingOffsetsPtr,
                readingRowsPtr,
                seqHeadsPtr,
                sequenceSlotCount,
                seqNextPtr,
                seqOffsetsPtr,
                seqRowsPtr,
            ]);
            const actualSeqCount = Number(buildDerivedFromBase(requestStart));
            if (actualSeqCount < 0) { return null; }

            const seqRowsBytes = useUniformSequence ? 0 : actualSeqCount * 2;
            const totalOutBytes =
                keyOffsetsBytes +
                keyHeadsBytes +
                keyNextBytes +
                exprOffsetsBytes +
                exprRowsBytes +
                readingOffsetsBytes +
                readingRowsBytes +
                seqHeadsBytes +
                seqNextBytes +
                seqOffsetsBytes +
                seqRowsBytes;
            const outBuf = new ArrayBuffer(totalOutBytes);
            const outBytes = new Uint8Array(outBuf);
            const wasmBytes = new Uint8Array(memory.buffer);
            let outCursor = 0;
            const keyOffsets = new Uint32Array(outBuf, outCursor, keyCount + 1);
            outBytes.set(wasmBytes.subarray(keyOffsetsPtr, keyOffsetsPtr + keyOffsetsBytes), outCursor);
            outCursor += keyOffsetsBytes;
            const keyHeads = new Uint16Array(outBuf, outCursor, keySlotCount);
            outBytes.set(wasmBytes.subarray(keyHeadsPtr, keyHeadsPtr + keyHeadsBytes), outCursor);
            outCursor += keyHeadsBytes;
            const keyNext = new Uint16Array(outBuf, outCursor, keyCount);
            outBytes.set(wasmBytes.subarray(keyNextPtr, keyNextPtr + keyNextBytes), outCursor);
            outCursor += keyNextBytes;
            const expressionPostingOffsets = new Uint16Array(outBuf, outCursor, keyCount + 1);
            outBytes.set(wasmBytes.subarray(exprOffsetsPtr, exprOffsetsPtr + exprOffsetsBytes), outCursor);
            outCursor += exprOffsetsBytes;
            const expressionPostingRows = new Uint16Array(outBuf, outCursor, rowCount);
            outBytes.set(wasmBytes.subarray(exprRowsPtr, exprRowsPtr + exprRowsBytes), outCursor);
            outCursor += exprRowsBytes;
            let readingPostingOffsets = EMPTY_U16;
            let readingPostingRows = EMPTY_U16;
            if (!noReadings) {
                readingPostingOffsets = new Uint16Array(outBuf, outCursor, keyCount + 1);
                outBytes.set(wasmBytes.subarray(readingOffsetsPtr, readingOffsetsPtr + readingOffsetsBytes), outCursor);
                outCursor += readingOffsetsBytes;
                if (readingPostingCount > 0) {
                    readingPostingRows = new Uint16Array(outBuf, outCursor, readingPostingCount);
                    outBytes.set(wasmBytes.subarray(readingRowsPtr, readingRowsPtr + readingRowsBytes), outCursor);
                    outCursor += readingRowsBytes;
                }
            }
            let sequenceHeads = EMPTY_U16;
            let sequenceNext = EMPTY_U16;
            let sequencePostingOffsets = EMPTY_U16;
            let sequencePostingRows = EMPTY_U16;
            if (!useUniformSequence) {
                sequenceHeads = new Uint16Array(outBuf, outCursor, sequenceSlotCount);
                outBytes.set(wasmBytes.subarray(seqHeadsPtr, seqHeadsPtr + seqHeadsBytes), outCursor);
                outCursor += seqHeadsBytes;
                sequenceNext = new Uint16Array(outBuf, outCursor, sequenceKeyCount);
                outBytes.set(wasmBytes.subarray(seqNextPtr, seqNextPtr + seqNextBytes), outCursor);
                outCursor += seqNextBytes;
                sequencePostingOffsets = new Uint16Array(outBuf, outCursor, sequenceKeyCount + 1);
                outBytes.set(wasmBytes.subarray(seqOffsetsPtr, seqOffsetsPtr + seqOffsetsBytes), outCursor);
                outCursor += seqOffsetsBytes;
                if (actualSeqCount > 0) {
                    sequencePostingRows = new Uint16Array(outBuf, outCursor, actualSeqCount);
                    outBytes.set(wasmBytes.subarray(seqRowsPtr, seqRowsPtr + seqRowsBytes), outCursor);
                }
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
        } catch (_) {
            return null;
        }
    };
}

/**
 * @param {WebAssembly.Instance} instance
 * @returns {NonNullable<import('./term-lookup-index.js').NativeLookupIndexAccelerators['decodeBaseColumns']>|null}
 */
export function createNativeBaseColumnsDecoder(instance) {
    const {memory, __heap_base: heapBase, decodeBaseColumns} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof decodeBaseColumns !== 'function'
    ) {
        return null;
    }
    const baseStart = Math.ceil(heapBase.value / 8) * 8;
    return (src, uncompressedLength, keyLengthsBytes, rowCount, noReadings, useUniformSequence, rawDelta = false) => {
        if (
            src.byteLength === 0 ||
            uncompressedLength <= 0 ||
            (rawDelta && src.byteLength !== uncompressedLength) ||
            ((rawDelta ? 0 : src.byteLength) + uncompressedLength) > MAX_LZ4_WORK_BYTES
        ) {
            return null;
        }
        try {
            const srcPtr = baseStart;
            const dstPtr = rawDelta ? srcPtr : align4(srcPtr + src.byteLength);
            const needed = dstPtr + align4(uncompressedLength + 16);
            const missing = needed - memory.buffer.byteLength;
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            new Uint8Array(memory.buffer, rawDelta ? dstPtr : srcPtr, src.byteLength).set(src);
            const ok = Number(decodeBaseColumns(
                rawDelta ? dstPtr : srcPtr,
                rawDelta ? 0 : src.byteLength,
                dstPtr,
                uncompressedLength,
                keyLengthsBytes,
                rowCount,
                noReadings ? 1 : 0,
                useUniformSequence ? 1 : 0,
            ));
            if (ok !== 1) { return null; }
            return new Uint8Array(memory.buffer.slice(dstPtr, dstPtr + uncompressedLength));
        } catch (_) {
            return null;
        }
    };
}

/**
 * @param {WebAssembly.Instance} instance
 * @returns {NonNullable<import('./term-lookup-index.js').NativeLookupIndexAccelerators['queryBaseExact']>|null}
 */
export function createNativeExactBaseQuerier(instance) {
    const {memory, __heap_base: heapBase, queryBaseExact, decodeBaseColumns} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof queryBaseExact !== 'function'
    ) {
        return null;
    }
    const requestStart = Math.ceil(heapBase.value / 8) * 8;
    const dataStart = Math.ceil((requestStart + QUERY_BASE_EXACT_REQUEST_WORD_COUNT * 4) / 8) * 8;
    return (params) => {
        const {
            storedKeyBytes,
            keyBytesLength,
            useLz4Keys,
            compressedBaseColumns = null,
            rawDeltaBaseColumns = false,
            rawBaseColumnsLength = 0,
            keyLengthsBytes: paramKeyLengthsBytes = 0,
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
            skipRowValidation,
        } = params;
        const useCompressedCols = compressedBaseColumns !== null && rawBaseColumnsLength > 0;
        if (useCompressedCols && (typeof decodeBaseColumns !== 'function' || (rawDeltaBaseColumns && compressedBaseColumns.byteLength !== rawBaseColumnsLength))) {
            return null;
        }
        const queryCount = exactQueryKeys.length;
        if (
            queryCount > 64 ||
            (storedKeyBytes.byteLength + keyBytesLength + (useCompressedCols ? (rawDeltaBaseColumns ? 0 : compressedBaseColumns.byteLength) + rawBaseColumnsLength : 0)) > MAX_LZ4_WORK_BYTES
        ) {
            return null;
        }
        try {
            let totalQueryBytes = 0;
            for (let i = 0; i < queryCount; ++i) {
                totalQueryBytes += exactQueryKeys[i].bytes.byteLength;
            }
            let cursor = dataStart;
            const storedKeyBytesPtr = cursor;
            cursor += align4(storedKeyBytes.byteLength);
            const keyBytesOutPtr = useLz4Keys ? cursor : storedKeyBytesPtr;
            if (useLz4Keys) { cursor += align4(keyBytesLength + 16); }
            let compColsSrcPtr = 0;
            let decodedColsPtr = 0;
            let keyLengthsPtr;
            let expressionKeysPtr;
            let readingKeysPtr;
            let sequenceKeysPtr;
            let sequenceRowKeysPtr;
            const queryBytesPtr = cursor;
            cursor += align4(Math.max(4, totalQueryBytes));
            const queryOffsetsPtr = cursor;
            cursor += (queryCount + 1) * 4;
            if (useCompressedCols) {
                if (rawDeltaBaseColumns) {
                    decodedColsPtr = cursor;
                    compColsSrcPtr = decodedColsPtr;
                    cursor += align4(rawBaseColumnsLength + 16);
                } else {
                    compColsSrcPtr = cursor;
                    cursor += align4(compressedBaseColumns.byteLength);
                    decodedColsPtr = cursor;
                    cursor += align4(rawBaseColumnsLength + 16);
                }
                let cOff = decodedColsPtr;
                keyLengthsPtr = cOff;
                cOff += paramKeyLengthsBytes;
                expressionKeysPtr = cOff;
                cOff += rowCount * 2;
                readingKeysPtr = noReadings ? 0 : cOff;
                if (!noReadings) { cOff += rowCount * 2; }
                sequenceRowKeysPtr = useUniformSequence ? 0 : cOff;
                if (!useUniformSequence) { cOff += rowCount * 2; }
                cOff = align4(cOff);
                sequenceKeysPtr = sequenceKeyCount > 0 ? cOff : 0;
            } else {
                keyLengthsPtr = cursor;
                cursor += align4(keyLengths.byteLength);
                expressionKeysPtr = cursor;
                cursor += align4(expressionKeys.byteLength);
                readingKeysPtr = noReadings ? 0 : cursor;
                if (!noReadings) { cursor += align4(readingKeys.byteLength); }
                sequenceKeysPtr = (!skipRowValidation && sequenceKeyCount > 0) ? cursor : 0;
                if (!skipRowValidation && sequenceKeyCount > 0) { cursor += align4(sequenceKeys.byteLength); }
                sequenceRowKeysPtr = (!skipRowValidation && !useUniformSequence) ? cursor : 0;
                if (!skipRowValidation && !useUniformSequence) { cursor += align4(sequenceRowKeys.byteLength); }
            }

            const outKeyOffsetsPtr = cursor;
            cursor += (keyCount + 1) * 4;
            const outMatchedKeysPtr = cursor;
            cursor += 64 * 2;
            const outMatchedQidxPtr = cursor;
            cursor += 64 * 2;
            const outExprRowsPtr = cursor;
            cursor += rowCount * 4;
            const outReadRowsPtr = noReadings ? 0 : cursor;
            if (!noReadings) { cursor += rowCount * 4; }
            const outCountsPtr = cursor;
            cursor += 16;
            let seqScratchPtr = 0;
            if (!skipRowValidation && !useUniformSequence && sequenceKeyCount > 0) {
                seqScratchPtr = cursor;
                let seqSlots = 1;
                while (seqSlots < Math.ceil(sequenceKeyCount / 4)) { seqSlots <<= 1; }
                cursor += align4(sequenceKeyCount) + (seqSlots + sequenceKeyCount) * 2;
            }

            const missing = cursor - memory.buffer.byteLength;
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            const buf = memory.buffer;
            new Uint8Array(buf, storedKeyBytesPtr, storedKeyBytes.byteLength).set(storedKeyBytes);
            const qBytesView = new Uint8Array(buf, queryBytesPtr, totalQueryBytes);
            const qOffsetsView = new Uint32Array(buf, queryOffsetsPtr, queryCount + 1);
            let qPos = 0;
            for (let i = 0; i < queryCount; ++i) {
                qOffsetsView[i] = qPos;
                const qb = exactQueryKeys[i].bytes;
                if (qb.byteLength > 0) {
                    qBytesView.set(qb, qPos);
                    qPos += qb.byteLength;
                }
            }
            qOffsetsView[queryCount] = qPos;
            if (useCompressedCols) {
                new Uint8Array(buf, compColsSrcPtr, compressedBaseColumns.byteLength).set(compressedBaseColumns);
                const colsOk = Number(/** @type {(...args: number[]) => number} */ (decodeBaseColumns)(
                    compColsSrcPtr,
                    rawDeltaBaseColumns ? 0 : compressedBaseColumns.byteLength,
                    decodedColsPtr,
                    rawBaseColumnsLength,
                    paramKeyLengthsBytes,
                    rowCount,
                    noReadings ? 1 : 0,
                    useUniformSequence ? 1 : 0,
                ));
                if (colsOk !== 1) { return null; }
            } else {
                if (useU8KeyLengths) {
                    new Uint8Array(buf, keyLengthsPtr, keyLengths.byteLength).set(/** @type {Uint8Array} */ (keyLengths));
                } else {
                    new Uint16Array(buf, keyLengthsPtr, keyCount).set(/** @type {Uint16Array} */ (keyLengths));
                }
                new Uint16Array(buf, expressionKeysPtr, rowCount).set(expressionKeys);
                if (!noReadings) {
                    new Uint16Array(buf, readingKeysPtr, rowCount).set(readingKeys);
                }
                if (!skipRowValidation && sequenceKeyCount > 0) {
                    new Int32Array(buf, sequenceKeysPtr, sequenceKeyCount).set(sequenceKeys);
                }
                if (!skipRowValidation && !useUniformSequence) {
                    new Uint16Array(buf, sequenceRowKeysPtr, rowCount).set(sequenceRowKeys);
                }
            }
            new Uint32Array(buf, requestStart, QUERY_BASE_EXACT_REQUEST_WORD_COUNT).set([
                storedKeyBytesPtr,
                storedKeyBytes.byteLength,
                keyBytesOutPtr,
                keyBytesLength,
                useLz4Keys ? 1 : 0,
                keyLengthsPtr,
                keyCount,
                useU8KeyLengths ? 1 : 0,
                queryBytesPtr,
                queryOffsetsPtr,
                queryCount,
                expressionKeysPtr,
                readingKeysPtr,
                rowCount,
                readingPostingCount,
                noReadings ? 1 : 0,
                sequenceKeysPtr,
                sequenceKeyCount,
                sequenceRowKeysPtr,
                useUniformSequence ? 1 : 0,
                skipRowValidation ? 1 : 0,
                outKeyOffsetsPtr,
                outMatchedKeysPtr,
                outMatchedQidxPtr,
                outExprRowsPtr,
                outReadRowsPtr,
                outCountsPtr,
                seqScratchPtr,
            ]);
            const status = Number(queryBaseExact(requestStart));
            if (status !== 1) { return null; }

            const counts = new Uint32Array(memory.buffer, outCountsPtr, 3);
            const matchedCount = counts[0];
            if (matchedCount === 0) {
                return {hasMatch: false, keyBytes: EMPTY_U8, keyOffsets: EMPTY_U32, decodedBaseColumns: null, exactOnlyMatches: []};
            }
            const decodedBaseColumns = useCompressedCols ?
                new Uint8Array(memory.buffer.slice(decodedColsPtr, decodedColsPtr + rawBaseColumnsLength)) :
                null;
            const exprMatchCount = counts[1];
            const readMatchCount = counts[2];
            /** @type {Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}>} */
            const exactOnlyMatches = [];
            /** @type {Array<{bytes: Uint8Array, hash: number, expressionRows: number[], readingRows: number[]}|null>} */
            const entryByQ = new Array(queryCount).fill(null);
            const exprView = new Uint32Array(memory.buffer, outExprRowsPtr, exprMatchCount);
            for (let i = 0; i < exprMatchCount; ++i) {
                const packed = exprView[i];
                const qi = packed >>> 16;
                const row = packed & 0xffff;
                let entry = entryByQ[qi];
                if (entry === null) {
                    const q = exactQueryKeys[qi];
                    entry = {bytes: q.bytes, hash: q.hash, expressionRows: [], readingRows: []};
                    entryByQ[qi] = entry;
                    exactOnlyMatches.push(entry);
                }
                entry.expressionRows.push(row);
            }
            if (!noReadings && readMatchCount > 0) {
                const readView = new Uint32Array(memory.buffer, outReadRowsPtr, readMatchCount);
                for (let i = 0; i < readMatchCount; ++i) {
                    const packed = readView[i];
                    const qi = packed >>> 16;
                    const row = packed & 0xffff;
                    let entry = entryByQ[qi];
                    if (entry === null) {
                        const q = exactQueryKeys[qi];
                        entry = {bytes: q.bytes, hash: q.hash, expressionRows: [], readingRows: []};
                        entryByQ[qi] = entry;
                        exactOnlyMatches.push(entry);
                    }
                    entry.readingRows.push(row);
                }
            }
            const keyBytes = useLz4Keys ?
                new Uint8Array(memory.buffer.slice(keyBytesOutPtr, keyBytesOutPtr + keyBytesLength)) :
                storedKeyBytes;
            const keyOffsets = new Uint32Array(memory.buffer.slice(outKeyOffsetsPtr, outKeyOffsetsPtr + (keyCount + 1) * 4));
            return {hasMatch: true, keyBytes, keyOffsets, decodedBaseColumns, exactOnlyMatches};
        } catch (_) {
            return null;
        }
    };
}

/**
 * Encodes MRF5 offset-run packed record fields in WASM, reusing the validator
 * instance's heap. Returns a newly owned Uint8Array on success, null to fall
 * back to JavaScript, or throws RangeError on out-of-range reference indices.
 * @param {WebAssembly.Instance} instance
 * @returns {NativeEncodePackedOffsetRecordFields|null}
 */
export function createNativePackedOffsetRecordFieldsEncoder(instance) {
    const {memory, __heap_base: heapBase, encodePackedOffsetRecordFields} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof encodePackedOffsetRecordFields !== 'function'
    ) {
        return null;
    }
    const requestStart = Math.ceil(heapBase.value / 8) * 8;
    const dataStart = requestStart + 56;
    return (params) => {
        const {
            uniqueIndexList,
            resolvedOffsets,
            resolvedLengths,
            count,
            contentOffsetBase,
            scoreList,
            uniformScore,
            hasUniformScore,
            maxPackedCap,
            borrowOutput = false,
        } = params;
        const refCount = resolvedOffsets.length;
        if (
            count < 512 ||
            refCount === 0 ||
            resolvedLengths.length !== refCount ||
            uniqueIndexList.length < count ||
            (!hasUniformScore && (scoreList === null || scoreList.length < count)) ||
            !Number.isSafeInteger(contentOffsetBase) ||
            contentOffsetBase < 0 ||
            maxPackedCap <= 28
        ) {
            return null;
        }
        let cursor = dataStart;
        const uniqueIdxPtr = cursor;
        cursor += count * 4;
        cursor = Math.ceil(cursor / 8) * 8;
        const resolvedOffsetsPtr = cursor;
        cursor += refCount * 8;
        const resolvedLengthsPtr = cursor;
        cursor += refCount * 4;
        const scoreListPtr = hasUniformScore ? 0 : cursor;
        if (!hasUniformScore) { cursor += count * 4; }
        const outPtr = cursor;
        cursor += align4(maxPackedCap);
        const scratchPtr = cursor;
        const scratchBytes = refCount * 4 + align4(count * 2);
        const needed = scratchPtr + scratchBytes;
        if (needed > MAX_LZ4_WORK_BYTES) { return null; }
        const missing = needed - memory.buffer.byteLength;
        if (missing > 0) {
            memory.grow(Math.ceil(missing / 65536));
        }
        const buf = memory.buffer;
        new Uint32Array(buf, uniqueIdxPtr, count).set(
            uniqueIndexList.length === count ? uniqueIndexList : uniqueIndexList.subarray(0, count),
        );
        new Float64Array(buf, resolvedOffsetsPtr, refCount).set(resolvedOffsets);
        new Uint32Array(buf, resolvedLengthsPtr, refCount).set(resolvedLengths);
        if (!hasUniformScore && scoreList !== null) {
            new Int32Array(buf, scoreListPtr, count).set(
                scoreList.length === count ? scoreList : scoreList.subarray(0, count),
            );
        }
        const reqF64 = new Float64Array(buf, requestStart, 1);
        reqF64[0] = contentOffsetBase;
        const reqU32 = new Uint32Array(buf, requestStart + 8, 12);
        reqU32[0] = count;
        reqU32[1] = refCount;
        reqU32[2] = uniqueIdxPtr;
        reqU32[3] = resolvedOffsetsPtr;
        reqU32[4] = resolvedLengthsPtr;
        reqU32[5] = scoreListPtr;
        reqU32[6] = uniformScore | 0;
        reqU32[7] = hasUniformScore ? 1 : 0;
        reqU32[8] = maxPackedCap;
        reqU32[9] = outPtr;
        reqU32[10] = scratchPtr;
        reqU32[11] = 0;
        const result = Number(encodePackedOffsetRecordFields(requestStart));
        if (result < 0) {
            throw new RangeError('Invalid resolved term content reference index');
        }
        if (result === 0) { return null; }
        return borrowOutput ?
            new Uint8Array(memory.buffer, outPtr, result) :
            new Uint8Array(memory.buffer.slice(outPtr, outPtr + result));
    };
}

/**
 * Validates an MRF5 packed record-fields buffer and builds its runEnds table
 * in WASM. Returns null if validation fails or input exceeds workspace budget.
 * @param {WebAssembly.Instance} instance
 * @returns {NativeValidatePackedRecordFields|null}
 */
export function createNativePackedRecordFieldsValidator(instance) {
    const {memory, __heap_base: heapBase, validatePackedRecordFields} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof validatePackedRecordFields !== 'function'
    ) {
        return null;
    }
    const baseStart = Math.ceil(heapBase.value / 8) * 8;
    return (bytes, count, runCount) => {
        const byteLen = bytes.byteLength;
        if (byteLen < 28 || count <= 0 || runCount <= 0 || runCount > count) { return null; }
        const runEndsPtr = align4(baseStart + byteLen);
        const needed = runEndsPtr + runCount * 4;
        if (needed > MAX_LZ4_WORK_BYTES) { return null; }
        const missing = needed - memory.buffer.byteLength;
        if (missing > 0) {
            memory.grow(Math.ceil(missing / 65536));
        }
        new Uint8Array(memory.buffer, baseStart, byteLen).set(bytes);
        const ok = Number(validatePackedRecordFields(baseStart, byteLen, count, runEndsPtr));
        if (ok !== 1) { return null; }
        return new Uint32Array(memory.buffer.slice(runEndsPtr, runEndsPtr + runCount * 4));
    };
}
