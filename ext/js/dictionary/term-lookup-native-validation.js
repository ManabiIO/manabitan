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
const QUERY_BASE_EXACT_REQUEST_WORD_COUNT = 33;
const QUERY_SORTED_FC_COLUMNS_REQUEST_WORD_COUNT = 16;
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
/** @typedef {(bytes: Uint8Array, count: number, runCount: number) => Uint32Array|null} NativeRestoreAndValidatePackedRecordFields */
/** @typedef {(bytes: Uint8Array, count: number, expectedHash?: number|null) => {checksumMismatch: true}|{mrf5Bytes: Uint8Array, runEnds: Uint32Array}|null} NativeValidatePackedLz4RecordFields */
/** @typedef {{restorePackedRuns?: NativeRestorePackedRuns|null, restoreAndValidatePackedRecordFields?: NativeRestoreAndValidatePackedRecordFields|null, validate: ValidateCompactIndex, checksum: (bytes: Uint8Array) => number, encodePackedOffsetRecordFields?: NativeEncodePackedOffsetRecordFields|null, validatePackedRecordFields?: NativeValidatePackedRecordFields|null, validatePackedLz4RecordFields?: NativeValidatePackedLz4RecordFields|null}} NativeLookupChecks */
/** @typedef {(planes: Uint8Array) => boolean} NativeRestorePackedRuns */

/** @type {Promise<NativeLookupChecks|null>|null} */
let validatorPromise = null;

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
            if (hash1s.length !== count || hash2s.length !== count) {
                throw new RangeError('Native Bloom accelerator input column lengths must match');
            }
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
            if (hash1s.length !== count || hash2s.length !== count) {
                throw new RangeError('Native Bloom accelerator input column lengths must match');
            }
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
 * Native Bloom batching copies hash/length columns into WASM memory on every
 * group and is slower than the zero-copy JS blocked Bloom filter; return null
 * so callers use the JS path while keeping `createNativeBloomAccelerator` exported.
 * @param {number} _wordCount
 * @returns {NativeBloomAccelerator|null}
 */
export function acquireNativeBloomAccelerator(_wordCount) {
    return null;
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
        let instance;
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                ({instance} = await WebAssembly.instantiateStreaming(response.clone()));
            } catch {
                ({instance} = await WebAssembly.instantiate(await response.arrayBuffer()));
            }
        } else {
            ({instance} = await WebAssembly.instantiate(await response.arrayBuffer()));
        }
        const validate = createCompactIndexValidator(instance);
        if (validate === null) { return null; }
        const checksum = createIndexChecksum(instance);
        const decompressLz4 = createNativeLz4Decompressor(instance);
        const decodeBaseColumns = createNativeBaseColumnsDecoder(instance);
        const buildDerived = createNativeDerivedBuilder(instance);
        const queryBaseExact = createNativeExactBaseQuerier(instance);
        const encodePackedOffsetRecordFields = createNativePackedOffsetRecordFieldsEncoder(instance);
        const restorePackedRuns = createNativePackedRunsRestorer(instance);
        const validatePackedRecordFields = createNativePackedRecordFieldsValidator(instance);
        const restoreAndValidatePackedRecordFields = createNativeRestoreAndValidatePackedRecordFields(instance);
        const validatePackedLz4RecordFields = createNativePackedLz4RecordFieldsValidator(instance);
        const decodeSortedFcBucket = createNativeSortedFcBucketDecoder(instance);
        const querySortedFcBucketExact = createNativeSortedFcBucketExactQuerier(instance);
        const extractSortedFcKeysByLocalIds = createNativeSortedFcBucketKeyExtractor(instance);
        const decodeCompactKana = createNativeCompactKanaDecoder(instance);
        const querySortedFcColumns = createNativeSortedFcColumnsQuerier(instance);
        if (
            decompressLz4 !== null ||
            decodeBaseColumns !== null ||
            buildDerived !== null ||
            queryBaseExact !== null ||
            decodeSortedFcBucket !== null ||
            querySortedFcBucketExact !== null ||
            extractSortedFcKeysByLocalIds !== null ||
            decodeCompactKana !== null ||
            querySortedFcColumns !== null
        ) {
            registerNativeLookupIndexAccelerators({
                ...(decompressLz4 !== null ? {decompressLz4} : {}),
                ...(decodeBaseColumns !== null ? {decodeBaseColumns} : {}),
                ...(buildDerived !== null ? {buildDerived} : {}),
                ...(queryBaseExact !== null ? {queryBaseExact} : {}),
                ...(decodeSortedFcBucket !== null ? {decodeSortedFcBucket} : {}),
                ...(querySortedFcBucketExact !== null ? {querySortedFcBucketExact} : {}),
                ...(extractSortedFcKeysByLocalIds !== null ? {extractSortedFcKeysByLocalIds} : {}),
                ...(decodeCompactKana !== null ? {decodeCompactKana} : {}),
                ...(querySortedFcColumns !== null ? {querySortedFcColumns} : {}),
            });
        }
        // Best-effort warmup of WASM exports so V8 Liftoff compiles hot exact-lookup
        // paths during background route prewarm instead of on the first user lookup.
        try {
            const mem = instance.exports.memory;
            if (mem instanceof WebAssembly.Memory && mem.buffer.byteLength < 4 * 1024 * 1024) {
                const prevBytes = mem.buffer.byteLength;
                const pagesNeeded = Math.ceil(((4 * 1024 * 1024) - prevBytes) / 65536);
                if (pagesNeeded > 0) {
                    mem.grow(pagesNeeded);
                    const touchView = new Uint8Array(mem.buffer);
                    for (let off = prevBytes; off < touchView.byteLength; off += 4096) {
                        touchView[off] = 0;
                    }
                }
            }
            const warmKey = new Uint8Array([0x61]);
            // Minimal valid 1-row MRF5 offset-run fixture (28B header + 4B score + 8B run + 4B u8 length).
            const warmMrf5 = new Uint8Array(44);
            const warmHdr = new Uint32Array(warmMrf5.buffer, 0, 10);
            warmHdr[0] = 0x3546524d;
            warmHdr[1] = 1;
            warmHdr[2] = 1;
            warmHdr[3] = 5;
            warmHdr[4] = 1 | 8 | 16;
            warmHdr[5] = 0;
            warmHdr[6] = 1;
            warmHdr[7] = 0;
            warmHdr[8] = 0;
            warmHdr[9] = 0;
            warmMrf5[40] = 1;
            for (let warmPass = 0; warmPass < 2; ++warmPass) {
                checksum(new Uint8Array(16 * 1024));
                decodeCompactKana?.(warmKey, 1);
                if (queryBaseExact !== null) {
                    queryBaseExact({
                        storedKeyBytes: warmKey,
                        keyBytesLength: 1,
                        useLz4Keys: false,
                        useCompactKanaKeys: true,
                        keyLengths: new Uint8Array([1]),
                        useU8KeyLengths: true,
                        keyCount: 1,
                        expressionKeys: new Uint16Array([0]),
                        readingKeys: new Uint16Array(0),
                        rowCount: 1,
                        readingPostingCount: 0,
                        noReadings: true,
                        sequenceKeys: new Int32Array(0),
                        sequenceKeyCount: 0,
                        sequenceRowKeys: new Uint16Array(0),
                        useUniformSequence: true,
                        exactQueryKeys: [{bytes: warmKey, hash: 0}],
                        skipRowValidation: true,
                        compactMatchedRowsOnly: true,
                    });
                }
                if (decodeSortedFcBucket !== null) {
                    decodeSortedFcBucket({
                        fc: new Uint8Array([0, 1, 0x61]),
                        bucketKeyCount: 1,
                        maxKeyLen: 1,
                        maxTotalKeyBytes: 1,
                        expectedFirstKey: warmKey,
                        nextFirstKey: null,
                    });
                }
                if (querySortedFcBucketExact !== null) {
                    querySortedFcBucketExact({
                        fc: new Uint8Array([0, 1, 0x61]),
                        bucketKeyCount: 1,
                        maxKeyLen: 1,
                        expectedFirstKey: warmKey,
                        nextFirstKey: null,
                        sortedQueries: [warmKey],
                        skipValidation: true,
                    });
                }
                if (extractSortedFcKeysByLocalIds !== null) {
                    extractSortedFcKeysByLocalIds({
                        fc: new Uint8Array([0, 1, 0x61]),
                        bucketKeyCount: 1,
                        maxKeyLen: 1,
                        expectedFirstKey: warmKey,
                        nextFirstKey: null,
                        sortedLocalIds: [0],
                        skipValidation: true,
                    });
                }
                if (querySortedFcColumns !== null) {
                    querySortedFcColumns({
                        rawDeltaBaseColumns: new Uint8Array(4),
                        rowCount: 1,
                        keyCount: 1,
                        readingPostingCount: 0,
                        noReadings: true,
                        sequenceKeyCount: 0,
                        useUniformSequence: true,
                        deltaSequenceKeys: false,
                        deltaPlanes: true,
                        matchedKeys: [{keyId: 0, queryIndex: 0}],
                        skipRowValidation: true,
                        compactMatchedRowsOnly: true,
                    });
                }
                if (restorePackedRuns !== null) {
                    restorePackedRuns(new Uint8Array(8));
                }
                if (validatePackedRecordFields !== null || restoreAndValidatePackedRecordFields !== null) {
                    validatePackedRecordFields?.(warmMrf5, 1, 1);
                    restoreAndValidatePackedRecordFields?.(warmMrf5, 1, 1);
                }
                validatePackedLz4RecordFields?.(new Uint8Array(0), 1, 1);
            }
        } catch (_) {
            // Ignore warmup errors; real lookups validate all inputs independently.
        }
        return {validate, checksum, restorePackedRuns, restoreAndValidatePackedRecordFields, encodePackedOffsetRecordFields, validatePackedRecordFields, validatePackedLz4RecordFields};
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
    const {memory, __heap_base: heapBase, decodeBaseColumns, restoreDeltaPlanes} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof decodeBaseColumns !== 'function'
    ) {
        return null;
    }
    const baseStart = Math.ceil(heapBase.value / 8) * 8;
    return (src, uncompressedLength, keyLengthsBytes, rowCount, noReadings, useUniformSequence, rawDelta = false, deltaSequenceKeys = false, deltaPlanes = false) => {
        const inPlace = rawDelta && !deltaPlanes;
        if (
            src.byteLength === 0 ||
            uncompressedLength <= 0 ||
            (rawDelta && src.byteLength !== uncompressedLength) ||
            (deltaPlanes && (!rawDelta || !deltaSequenceKeys || useUniformSequence)) ||
            ((inPlace ? 0 : src.byteLength) + uncompressedLength) > MAX_LZ4_WORK_BYTES
        ) {
            return null;
        }
        try {
            const srcPtr = baseStart;
            const dstPtr = inPlace ? srcPtr : align4(srcPtr + src.byteLength);
            const needed = dstPtr + align4(uncompressedLength + 16);
            const missing = needed - memory.buffer.byteLength;
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            new Uint8Array(memory.buffer, srcPtr, src.byteLength).set(src);
            if (deltaPlanes && (
                typeof restoreDeltaPlanes !== 'function' ||
                restoreDeltaPlanes(srcPtr, dstPtr, src.byteLength, keyLengthsBytes, rowCount * (noReadings ? 2 : 3)) !== 1
            )) { return null; }
            const ok = Number(decodeBaseColumns(
                rawDelta ? dstPtr : srcPtr,
                rawDelta ? 0 : src.byteLength,
                dstPtr,
                uncompressedLength,
                keyLengthsBytes,
                rowCount,
                noReadings ? 1 : 0,
                (useUniformSequence ? 1 : 0) | (deltaSequenceKeys ? 2 : 0),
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
    const {memory, __heap_base: heapBase, queryBaseExact, updateTermKeyHashStripes, decodeCompactKana, restoreDeltaPlanes} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof queryBaseExact !== 'function'
    ) {
        return null;
    }
    const requestStart = Math.ceil(heapBase.value / 8) * 8;
    const dataStart = Math.ceil((requestStart + QUERY_BASE_EXACT_REQUEST_WORD_COUNT * 4) / 16) * 16;
    return (params) => {
        const {
            storedKeyBytes,
            keyBytesLength,
            useLz4Keys,
            useCompactKanaKeys = false,
            compressedBaseColumns = null,
            rawDeltaBaseColumns = false,
            deltaPlanes = false,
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
            deltaSequenceKeys = false,
            exactQueryKeys,
            skipRowValidation,
            baseSection = null,
            baseSectionKeysOffset = 0,
            baseSectionCompColsOffset = 0,
            expectedBaseHash = null,
            compactMatchedRowsOnly = false,
        } = params;
        const expandCompactKana = useCompactKanaKeys && typeof decodeCompactKana === 'function' ? decodeCompactKana : null;
        if (useCompactKanaKeys && (
            expandCompactKana === null ||
            useLz4Keys ||
            !skipRowValidation ||
            !compactMatchedRowsOnly ||
            storedKeyBytes.byteLength === 0 ||
            storedKeyBytes.byteLength > keyBytesLength
        )) {
            return null;
        }
        const useCompressedCols = compressedBaseColumns !== null && rawBaseColumnsLength > 0;
        if (deltaPlanes && (!useCompressedCols || !rawDeltaBaseColumns || !deltaSequenceKeys || useUniformSequence)) { return null; }
        if (useCompressedCols) {
            if (rawDeltaBaseColumns) {
                if (compressedBaseColumns.byteLength !== rawBaseColumnsLength) { return null; }
            } else if (compressedBaseColumns.byteLength === 0) {
                return null;
            }
            const colCount = 1 + (noReadings ? 0 : 1) + (useUniformSequence ? 0 : 1);
            const usedColsBytes = paramKeyLengthsBytes + (rowCount * 2 * colCount);
            const alignedSeqOff = align4(usedColsBytes);
            if (
                (paramKeyLengthsBytes & 1) !== 0 ||
                alignedSeqOff > rawBaseColumnsLength ||
                (alignedSeqOff + (sequenceKeyCount * 4)) > rawBaseColumnsLength ||
                (deltaSequenceKeys && !useUniformSequence && (rawBaseColumnsLength - alignedSeqOff) !== (sequenceKeyCount * 4))
            ) {
                return null;
            }
        }
        const fuseBaseChecksum = (
            baseSection instanceof Uint8Array &&
            typeof expectedBaseHash === 'number' &&
            useCompressedCols &&
            !useCompactKanaKeys &&
            !rawDeltaBaseColumns &&
            typeof updateTermKeyHashStripes === 'function' &&
            baseSectionKeysOffset >= 0 &&
            baseSectionKeysOffset + storedKeyBytes.byteLength <= baseSection.byteLength &&
            baseSectionCompColsOffset >= 0 &&
            baseSectionCompColsOffset + compressedBaseColumns.byteLength <= baseSection.byteLength
        );
        if (typeof expectedBaseHash === 'number' && !fuseBaseChecksum) {
            return null;
        }
        const queryCount = exactQueryKeys.length;
        if (
            queryCount > 64 ||
            ((fuseBaseChecksum ? baseSection.byteLength : storedKeyBytes.byteLength) + keyBytesLength + (useCompressedCols ? (rawDeltaBaseColumns || fuseBaseChecksum ? 0 : compressedBaseColumns.byteLength) + rawBaseColumnsLength : 0)) > MAX_LZ4_WORK_BYTES
        ) {
            return null;
        }
        try {
            let totalQueryBytes = 0;
            for (let i = 0; i < queryCount; ++i) {
                totalQueryBytes += exactQueryKeys[i].bytes.byteLength;
            }
            let cursor = dataStart;
            let hashLanesPtr = 0;
            let baseSectionPtr = 0;
            let storedKeyBytesPtr = 0;
            if (fuseBaseChecksum) {
                hashLanesPtr = cursor;
                cursor += 16;
                baseSectionPtr = cursor;
                cursor += align4(baseSection.byteLength);
                storedKeyBytesPtr = baseSectionPtr + baseSectionKeysOffset;
            } else {
                storedKeyBytesPtr = cursor;
                cursor += align4(storedKeyBytes.byteLength);
            }
            const decodeKeys = useLz4Keys || useCompactKanaKeys;
            const keyBytesOutPtr = decodeKeys ? cursor : storedKeyBytesPtr;
            if (decodeKeys) { cursor += align4(keyBytesLength + 16); }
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
                } else if (fuseBaseChecksum) {
                    compColsSrcPtr = baseSectionPtr + baseSectionCompColsOffset;
                    decodedColsPtr = cursor;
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

            const planesPtr = cursor;
            if (deltaPlanes) { cursor += rawBaseColumnsLength; }
            if ((useCompactKanaKeys || deltaPlanes) && cursor - dataStart > MAX_LZ4_WORK_BYTES) { return null; }
            const missing = cursor - memory.buffer.byteLength;
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            const buf = memory.buffer;
            if (fuseBaseChecksum) {
                new Uint8Array(buf, baseSectionPtr, baseSection.byteLength).set(baseSection);
                let actualBaseHash;
                if (baseSection.byteLength < 16) {
                    actualBaseHash = hashTermKeyBytes(baseSection);
                } else {
                    const state = createTermKeyHashState();
                    const lanes = new Uint32Array(buf, hashLanesPtr, 4);
                    lanes.set(state.lanes);
                    const stripeCount = baseSection.byteLength >>> 4;
                    /** @type {(...args: number[]) => void} */ (updateTermKeyHashStripes)(hashLanesPtr, baseSectionPtr, stripeCount);
                    state.lanes = [lanes[0], lanes[1], lanes[2], lanes[3]];
                    const tailStart = stripeCount << 4;
                    state.tail = tailStart < baseSection.byteLength ? [...baseSection.subarray(tailStart)] : [];
                    actualBaseHash = finishTermKeyHashState(state, baseSection.byteLength);
                }
                if (actualBaseHash !== expectedBaseHash) {
                    return {
                        hasMatch: false,
                        baseChecksumMismatch: true,
                        keyBytes: EMPTY_U8,
                        keyOffsets: EMPTY_U32,
                        decodedBaseColumns: null,
                        exactOnlyMatches: [],
                    };
                }
            } else {
                new Uint8Array(buf, storedKeyBytesPtr, storedKeyBytes.byteLength).set(storedKeyBytes);
            }
            if (expandCompactKana !== null && Number(expandCompactKana(storedKeyBytesPtr, storedKeyBytes.byteLength, keyBytesOutPtr, keyBytesLength)) !== 1) {
                return null;
            }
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
                if (deltaPlanes) {
                    new Uint8Array(buf, planesPtr, rawBaseColumnsLength).set(compressedBaseColumns);
                    if (
                        typeof restoreDeltaPlanes !== 'function' ||
                        restoreDeltaPlanes(planesPtr, decodedColsPtr, rawBaseColumnsLength, paramKeyLengthsBytes, rowCount * (noReadings ? 2 : 3)) !== 1
                    ) {
                        return null;
                    }
                } else if (!fuseBaseChecksum) {
                    new Uint8Array(buf, compColsSrcPtr, compressedBaseColumns.byteLength).set(compressedBaseColumns);
                }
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
                useCompactKanaKeys ? keyBytesOutPtr : storedKeyBytesPtr,
                useCompactKanaKeys ? keyBytesLength : storedKeyBytes.byteLength,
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
                (useUniformSequence ? 1 : 0) | (deltaSequenceKeys ? 2 : 0),
                skipRowValidation ? 1 : 0,
                outKeyOffsetsPtr,
                outMatchedKeysPtr,
                outMatchedQidxPtr,
                outExprRowsPtr,
                outReadRowsPtr,
                outCountsPtr,
                seqScratchPtr,
                useCompressedCols ? compColsSrcPtr : 0,
                useCompressedCols ? (rawDeltaBaseColumns ? 0 : compressedBaseColumns.byteLength) : 0,
                useCompressedCols ? decodedColsPtr : 0,
                useCompressedCols ? rawBaseColumnsLength : 0,
                useCompressedCols ? paramKeyLengthsBytes : 0,
            ]);
            const status = Number(queryBaseExact(requestStart));
            if (status !== 1) { return null; }

            const counts = new Uint32Array(memory.buffer, outCountsPtr, 3);
            const matchedCount = counts[0];
            if (matchedCount === 0) {
                return {hasMatch: false, keyBytes: EMPTY_U8, keyOffsets: EMPTY_U32, decodedBaseColumns: null, exactOnlyMatches: []};
            }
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
            const readView = (!noReadings && readMatchCount > 0) ?
                new Uint32Array(memory.buffer, outReadRowsPtr, readMatchCount) :
                null;
            if (readView !== null) {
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
            if (compactMatchedRowsOnly) {
                /** @type {Map<number, {expressionBytes: Uint8Array, readingBytes: Uint8Array|null, sequence: number|null}>} */
                const exactMatchedRows = new Map();
                const keyBytesMem = new Uint8Array(memory.buffer, keyBytesOutPtr, keyBytesLength);
                const keyOffsetsMem = new Uint32Array(memory.buffer, outKeyOffsetsPtr, keyCount + 1);
                const exprKeysMem = new Uint16Array(memory.buffer, expressionKeysPtr, rowCount);
                const readKeysMem = noReadings ? null : new Uint16Array(memory.buffer, readingKeysPtr, rowCount);
                const seqRowKeysView = useUniformSequence ?
                    null :
                    (sequenceRowKeysPtr !== 0 ? new Uint16Array(memory.buffer, sequenceRowKeysPtr, rowCount) : sequenceRowKeys);
                const seqKeysView = sequenceKeyCount > 0 ?
                    (sequenceKeysPtr !== 0 ? new Int32Array(memory.buffer, sequenceKeysPtr, sequenceKeyCount) : sequenceKeys) :
                    null;
                let uniformSeq = null;
                if (useUniformSequence && sequenceKeyCount > 0 && seqKeysView !== null && seqKeysView[0] >= 0) {
                    uniformSeq = seqKeysView[0];
                }
                const extractRow = (/** @type {number} */ row) => {
                    if (exactMatchedRows.has(row)) { return; }
                    const exprKey = exprKeysMem[row];
                    const expressionBytes = keyBytesMem.slice(keyOffsetsMem[exprKey], keyOffsetsMem[exprKey + 1]);
                    const readKey = readKeysMem === null ? 0xffff : readKeysMem[row];
                    const readingBytes = readKey === 0xffff ?
                        null :
                        keyBytesMem.slice(keyOffsetsMem[readKey], keyOffsetsMem[readKey + 1]);
                    let sequence = uniformSeq;
                    if (!useUniformSequence) {
                        const seqKey = seqRowKeysView === null ? 0xffff : seqRowKeysView[row];
                        sequence = (seqKey === 0xffff || seqKeysView === null) ? null : seqKeysView[seqKey];
                    }
                    exactMatchedRows.set(row, {expressionBytes, readingBytes, sequence});
                };
                for (let i = 0; i < exprMatchCount; ++i) {
                    extractRow(exprView[i] & 0xffff);
                }
                if (readView !== null) {
                    for (let i = 0; i < readMatchCount; ++i) {
                        extractRow(readView[i] & 0xffff);
                    }
                }
                return {
                    hasMatch: true,
                    keyBytes: EMPTY_U8,
                    keyOffsets: EMPTY_U32,
                    decodedBaseColumns: null,
                    exactOnlyMatches,
                    exactMatchedRows,
                };
            }
            const decodedBaseColumns = useCompressedCols ?
                new Uint8Array(memory.buffer.slice(decodedColsPtr, decodedColsPtr + rawBaseColumnsLength)) :
                null;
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
            try {
                memory.grow(Math.ceil(missing / 65536));
            } catch (_) {
                return null;
            }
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
 * Restore only the run payload. A failed allocation or trap leaves the input
 * untouched for the JS fallback. Header and run validation stay in the reader.
 * @param {WebAssembly.Instance} instance
 * @returns {NativeRestorePackedRuns|null}
 */
export function createNativePackedRunsRestorer(instance) {
    const {memory, __heap_base: heapBase, restorePackedRuns} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) || !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' || typeof restorePackedRuns !== 'function'
    ) { return null; }
    const base = Math.ceil(heapBase.value / 8) * 8;
    return (planes) => {
        const size = planes.byteLength;
        if (size === 0 || size > 512 * 1024 || size % 8 !== 0 || planes.buffer === memory.buffer) { return false; }
        try {
            const missing = base + 2 * size - memory.buffer.byteLength;
            if (missing > 0) { memory.grow(Math.ceil(missing / 65536)); }
            new Uint8Array(memory.buffer, base, size).set(planes);
            restorePackedRuns(base, base + size, size / 8);
            planes.set(new Uint8Array(memory.buffer, base + size, size));
            return true;
        } catch (_) {
            return false;
        }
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
        const headerRunCount = new DataView(bytes.buffer, bytes.byteOffset, 28).getUint32(24, true);
        if (headerRunCount !== runCount) { return null; }
        const runEndsPtr = align4(baseStart + byteLen);
        const needed = runEndsPtr + runCount * 4;
        if (needed > MAX_LZ4_WORK_BYTES) { return null; }
        const missing = needed - memory.buffer.byteLength;
        try {
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            new Uint8Array(memory.buffer, baseStart, byteLen).set(bytes);
            const ok = Number(validatePackedRecordFields(baseStart, byteLen, count, runEndsPtr, runCount));
            if (ok !== 1) { return null; }
            return new Uint32Array(memory.buffer.slice(runEndsPtr, runEndsPtr + runCount * 4));
        } catch (_) {
            return null;
        }
    };
}

/**
 * Fuses MRF5 delta-run restoration (flag 128) and full structural validation
 * in a single WASM copy. On success, `bytes` holds the restored MRF5 payload
 * (flag 128 cleared) and returns its validated `runEnds` table; returns null
 * if invalid or over workspace budget so callers fall back cleanly.
 * @param {WebAssembly.Instance} instance
 * @returns {NativeRestoreAndValidatePackedRecordFields|null}
 */
export function createNativeRestoreAndValidatePackedRecordFields(instance) {
    const {memory, __heap_base: heapBase, restoreAndValidatePackedRecordFields} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof restoreAndValidatePackedRecordFields !== 'function'
    ) {
        return null;
    }
    const baseStart = Math.ceil(heapBase.value / 8) * 8;
    return (bytes, count, runCount) => {
        const byteLen = bytes.byteLength;
        if (byteLen < 28 || (byteLen & 3) !== 0 || count <= 0 || runCount <= 0 || runCount > count) { return null; }
        const headerRunCount = new DataView(bytes.buffer, bytes.byteOffset, 28).getUint32(24, true);
        if (headerRunCount !== runCount) { return null; }
        const runEndsPtr = align4(baseStart + byteLen);
        const scratchRunsPtr = align4(runEndsPtr + runCount * 4);
        const needed = scratchRunsPtr + runCount * 8;
        if (needed > MAX_LZ4_WORK_BYTES) { return null; }
        const missing = needed - memory.buffer.byteLength;
        try {
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            new Uint8Array(memory.buffer, baseStart, byteLen).set(bytes);
            const ok = Number(restoreAndValidatePackedRecordFields(baseStart, byteLen, count, runEndsPtr, runCount, scratchRunsPtr));
            if (ok !== 1) { return null; }
            if ((bytes[16] & 128) !== 0) {
                bytes.set(new Uint8Array(memory.buffer, baseStart, byteLen));
            }
            return new Uint32Array(memory.buffer.slice(runEndsPtr, runEndsPtr + runCount * 4));
        } catch (_) {
            return null;
        }
    };
}

/**
 * Fused XXH32 checksum + SIMD128 LZ4 decompress + MRF5 validation for MRF7
 * packed record fields in a single WASM call.
 * @param {WebAssembly.Instance} instance
 * @returns {NativeValidatePackedLz4RecordFields|null}
 */
export function createNativePackedLz4RecordFieldsValidator(instance) {
    const {memory, __heap_base: heapBase, validatePackedLz4RecordFields} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof validatePackedLz4RecordFields !== 'function'
    ) {
        return null;
    }
    const baseStart = Math.ceil(heapBase.value / 8) * 8;
    return (bytes, count, expectedHash = null) => {
        const srcLen = bytes.byteLength;
        if (srcLen < 20 || count <= 0) { return null; }
        const view = new DataView(bytes.buffer, bytes.byteOffset, 20);
        const rawLen = view.getUint32(8, true);
        if (rawLen <= 28 || rawLen > 512 * 1024) { return null; }
        const mrf5Ptr = align4(baseStart + srcLen);
        const runEndsPtr = align4(mrf5Ptr + rawLen);
        const needed = runEndsPtr + count * 4;
        if (needed > MAX_LZ4_WORK_BYTES) { return null; }
        const missing = needed - memory.buffer.byteLength;
        try {
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            new Uint8Array(memory.buffer, baseStart, srcLen).set(bytes);
            const hasExpectedHash = typeof expectedHash === 'number';
            const runCount = Number(validatePackedLz4RecordFields(
                baseStart,
                srcLen,
                hasExpectedHash ? (expectedHash >>> 0) : 0,
                hasExpectedHash ? 1 : 0,
                count,
                mrf5Ptr,
                rawLen,
                runEndsPtr,
                count,
            ));
            if (runCount === -1) { return {checksumMismatch: true}; }
            if (runCount <= 0 || runCount > count) { return null; }
            return {
                mrf5Bytes: new Uint8Array(memory.buffer.slice(mrf5Ptr, mrf5Ptr + rawLen)),
                runEnds: new Uint32Array(memory.buffer.slice(runEndsPtr, runEndsPtr + runCount * 4)),
            };
        } catch (_) {
            return null;
        }
    };
}

/**
 * Strictly expands Compact UTF-8 Kana into canonical UTF-8 in WASM memory.
 * @param {WebAssembly.Instance} instance
 * @returns {NonNullable<import('./term-lookup-index.js').NativeLookupIndexAccelerators['decodeCompactKana']>|null}
 */
export function createNativeCompactKanaDecoder(instance) {
    const {memory, __heap_base: heapBase, decodeCompactKana} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof decodeCompactKana !== 'function'
    ) {
        return null;
    }
    const baseStart = Math.ceil(heapBase.value / 8) * 8;
    return (src, expectedUtf8Length) => {
        const srcLen = src.byteLength;
        if (srcLen <= 0 || expectedUtf8Length <= 0 || srcLen > expectedUtf8Length) { return null; }
        const dstPtr = align4(baseStart + srcLen);
        const needed = dstPtr + expectedUtf8Length;
        if (needed > MAX_LZ4_WORK_BYTES) { return null; }
        try {
            const missing = needed - memory.buffer.byteLength;
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            new Uint8Array(memory.buffer, baseStart, srcLen).set(src);
            if (Number(decodeCompactKana(baseStart, srcLen, dstPtr, expectedUtf8Length)) !== 1) {
                return null;
            }
            return new Uint8Array(memory.buffer.slice(dstPtr, dstPtr + expectedUtf8Length));
        } catch (_) {
            return null;
        }
    };
}

/**
 * Streaming exact lookup inside one front-coded sorted key bucket using a
 * single prev_key buffer in WASM memory (zero full-bucket alloc, zero retries).
 * @param {WebAssembly.Instance} instance
 * @returns {NonNullable<import('./term-lookup-index.js').NativeLookupIndexAccelerators['querySortedFcBucketExact']>|null}
 */
export function createNativeSortedFcBucketExactQuerier(instance) {
    const {memory, __heap_base: heapBase, querySortedFcBucketExact} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof querySortedFcBucketExact !== 'function'
    ) {
        return null;
    }
    const requestStart = Math.ceil(heapBase.value / 8) * 8;
    const dataStart = Math.ceil((requestStart + 16 * 4) / 16) * 16;
    return (params) => {
        const {
            fc,
            bucketKeyCount,
            maxKeyLen,
            expectedFirstKey,
            nextFirstKey,
            sortedQueries,
            skipValidation,
        } = params;
        const fcLen = fc.byteLength;
        const expLen = expectedFirstKey.byteLength;
        const hasNext = nextFirstKey !== null;
        const nextLen = hasNext ? nextFirstKey.byteLength : 0;
        const queryCount = sortedQueries.length;
        if (bucketKeyCount <= 0 || maxKeyLen <= 0 || fcLen <= 0 || queryCount <= 0) { return null; }
        let totalQueryBytes = 0;
        for (let i = 0; i < queryCount; ++i) { totalQueryBytes += sortedQueries[i].byteLength; }
        let cursor = dataStart;
        const fcPtr = cursor; cursor = align4(cursor + fcLen);
        const expPtr = cursor; cursor = align4(cursor + expLen);
        const nextPtr = cursor; cursor = align4(cursor + nextLen);
        const queryBytesPtr = cursor; cursor = align4(cursor + Math.max(4, totalQueryBytes));
        const queryOffsetsPtr = cursor; cursor += (queryCount + 1) * 4;
        const outIdsPtr = cursor; cursor += queryCount * 4;
        const prevKeyPtr = cursor; cursor = align4(cursor + maxKeyLen);
        if (cursor - dataStart > MAX_LZ4_WORK_BYTES) { return null; }
        try {
            const missing = cursor - memory.buffer.byteLength;
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            const buf = memory.buffer;
            const u8 = new Uint8Array(buf);
            u8.set(fc, fcPtr);
            u8.set(expectedFirstKey, expPtr);
            if (hasNext) { u8.set(nextFirstKey, nextPtr); }
            const qOffsets = new Uint32Array(buf, queryOffsetsPtr, queryCount + 1);
            let qPos = 0;
            for (let i = 0; i < queryCount; ++i) {
                qOffsets[i] = qPos;
                u8.set(sortedQueries[i], queryBytesPtr + qPos);
                qPos += sortedQueries[i].byteLength;
            }
            qOffsets[queryCount] = qPos;
            new Uint32Array(buf, requestStart, 16).set([
                fcPtr,
                fcLen,
                bucketKeyCount,
                maxKeyLen,
                expPtr,
                expLen,
                nextPtr,
                nextLen,
                hasNext ? 1 : 0,
                queryBytesPtr,
                queryOffsetsPtr,
                queryCount,
                outIdsPtr,
                prevKeyPtr,
                maxKeyLen,
                skipValidation ? 1 : 0,
            ]);
            const matched = Number(querySortedFcBucketExact(requestStart));
            if (matched < 0) { return null; }
            return {
                matched,
                localIds: new Uint32Array(memory.buffer.slice(outIdsPtr, outIdsPtr + queryCount * 4)),
            };
        } catch (_) {
            return null;
        }
    };
}

/**
 * Streaming extraction of selected keys by strictly ascending local IDs inside
 * one front-coded sorted key bucket using a single prev_key buffer in WASM.
 * @param {WebAssembly.Instance} instance
 * @returns {NonNullable<import('./term-lookup-index.js').NativeLookupIndexAccelerators['extractSortedFcKeysByLocalIds']>|null}
 */
export function createNativeSortedFcBucketKeyExtractor(instance) {
    const {memory, __heap_base: heapBase, extractSortedFcKeysByLocalIds} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof extractSortedFcKeysByLocalIds !== 'function'
    ) {
        return null;
    }
    const requestStart = Math.ceil(heapBase.value / 8) * 8;
    const dataStart = Math.ceil((requestStart + 17 * 4) / 16) * 16;
    return (params) => {
        const {
            fc,
            bucketKeyCount,
            maxKeyLen,
            expectedFirstKey,
            nextFirstKey,
            sortedLocalIds,
            skipValidation,
        } = params;
        const fcLen = fc.byteLength;
        const expLen = expectedFirstKey.byteLength;
        const hasNext = nextFirstKey !== null;
        const nextLen = hasNext ? nextFirstKey.byteLength : 0;
        const targetCount = sortedLocalIds.length;
        if (bucketKeyCount <= 0 || maxKeyLen <= 0 || fcLen <= 0 || targetCount <= 0) { return null; }
        // The first selected key fits in the encoded stream. Each later key
        // can repeat up to 255 prefix bytes in addition to its stored suffix.
        const expandedLimit = fcLen + (targetCount - 1) * 255;
        const outBytesCap = Math.min(Math.floor(MAX_LZ4_WORK_BYTES / 2), expandedLimit, targetCount * maxKeyLen);
        let cursor = dataStart;
        const fcPtr = cursor; cursor = align4(cursor + fcLen);
        const expPtr = cursor; cursor = align4(cursor + expLen);
        const nextPtr = cursor; cursor = align4(cursor + nextLen);
        const idsPtr = cursor; cursor += targetCount * 4;
        const outBytesPtr = cursor; cursor = align4(cursor + outBytesCap);
        const outOffsetsPtr = cursor; cursor += (targetCount + 1) * 4;
        const prevKeyPtr = cursor; cursor = align4(cursor + maxKeyLen);
        if (cursor - dataStart > MAX_LZ4_WORK_BYTES) { return null; }
        try {
            const missing = cursor - memory.buffer.byteLength;
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            const buf = memory.buffer;
            const u8 = new Uint8Array(buf);
            u8.set(fc, fcPtr);
            u8.set(expectedFirstKey, expPtr);
            if (hasNext) { u8.set(nextFirstKey, nextPtr); }
            new Uint32Array(buf, idsPtr, targetCount).set(sortedLocalIds);
            new Uint32Array(buf, requestStart, 17).set([
                fcPtr,
                fcLen,
                bucketKeyCount,
                maxKeyLen,
                expPtr,
                expLen,
                nextPtr,
                nextLen,
                hasNext ? 1 : 0,
                idsPtr,
                targetCount,
                outBytesPtr,
                outBytesCap,
                outOffsetsPtr,
                prevKeyPtr,
                maxKeyLen,
                skipValidation ? 1 : 0,
            ]);
            const written = Number(extractSortedFcKeysByLocalIds(requestStart));
            if (written < 0) { return null; }
            return {
                keyBytes: new Uint8Array(memory.buffer.slice(outBytesPtr, outBytesPtr + written)),
                offsets: new Uint32Array(memory.buffer.slice(outOffsetsPtr, outOffsetsPtr + (targetCount + 1) * 4)),
            };
        } catch (_) {
            return null;
        }
    };
}

/**
 * Decodes and strictly validates one front-coded sorted key bucket in WASM.
 * Returns null if unavailable, malformed, or exceeding workspace budget so the
 * caller falls back to the JS path (preserving exact error messages).
 * @param {WebAssembly.Instance} instance
 * @returns {NonNullable<import('./term-lookup-index.js').NativeLookupIndexAccelerators['decodeSortedFcBucket']>|null}
 */
export function createNativeSortedFcBucketDecoder(instance) {
    const {memory, __heap_base: heapBase, decodeSortedFcBucket} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof decodeSortedFcBucket !== 'function'
    ) {
        return null;
    }
    const baseStart = Math.ceil(heapBase.value / 8) * 8;
    return (params) => {
        const {
            fc,
            bucketKeyCount,
            maxKeyLen,
            maxTotalKeyBytes,
            expectedFirstKey,
            nextFirstKey,
        } = params;
        const fcLen = fc.byteLength;
        const expLen = expectedFirstKey.byteLength;
        const hasNext = nextFirstKey !== null;
        const nextLen = hasNext ? nextFirstKey.byteLength : 0;
        if (bucketKeyCount <= 0 || maxKeyLen <= 0 || maxTotalKeyBytes <= 0 || fcLen <= 0) { return null; }
        let outCap = Math.min(maxTotalKeyBytes, Math.max(4096, fcLen * 3));
        for (let attempt = 0; attempt < 8; ++attempt) {
            const expPtr = baseStart + fcLen;
            const nextPtr = expPtr + expLen;
            const outKeysPtr = align4(nextPtr + nextLen);
            const outOffsetsPtr = align4(outKeysPtr + outCap);
            const needed = outOffsetsPtr + (bucketKeyCount + 1) * 4;
            if (needed > MAX_LZ4_WORK_BYTES) { return null; }
            try {
                const missing = needed - memory.buffer.byteLength;
                if (missing > 0) {
                    memory.grow(Math.ceil(missing / 65536));
                }
                const heapU8 = new Uint8Array(memory.buffer);
                heapU8.set(fc, baseStart);
                heapU8.set(expectedFirstKey, expPtr);
                if (hasNext) {
                    heapU8.set(nextFirstKey, nextPtr);
                }
                const written = Number(decodeSortedFcBucket(
                    baseStart,
                    fcLen,
                    bucketKeyCount,
                    maxKeyLen,
                    expPtr,
                    expLen,
                    nextPtr,
                    nextLen,
                    hasNext ? 1 : 0,
                    outKeysPtr,
                    outCap,
                    outOffsetsPtr,
                ));
                if (written === -2) {
                    if (outCap >= maxTotalKeyBytes) { return null; }
                    outCap = Math.min(maxTotalKeyBytes, outCap * 2);
                    continue;
                }
                if (written < 0) { return null; }
                return {
                    keyBytes: new Uint8Array(memory.buffer.slice(outKeysPtr, outKeysPtr + written)),
                    keyOffsets: new Uint32Array(memory.buffer.slice(outOffsetsPtr, outOffsetsPtr + (bucketKeyCount + 1) * 4)),
                };
            } catch (_) {
                return null;
            }
        }
        return null;
    };
}

/**
 * Decodes delta-encoded SORTED_FC base columns in WASM memory (never mutating
 * caller buffers) and matches pre-resolved unique keyIds with SIMD128 scans.
 * Returns null if unavailable, malformed, or exceeding workspace budget so the
 * caller falls back to JS and preserves exact validation error messages.
 * @param {WebAssembly.Instance} instance
 * @returns {NonNullable<import('./term-lookup-index.js').NativeLookupIndexAccelerators['querySortedFcColumns']>|null}
 */
export function createNativeSortedFcColumnsQuerier(instance) {
    const {memory, __heap_base: heapBase, querySortedFcColumns, restoreDeltaPlanes} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof querySortedFcColumns !== 'function'
    ) {
        return null;
    }
    const requestStart = Math.ceil(heapBase.value / 8) * 8;
    const dataStart = Math.ceil((requestStart + QUERY_SORTED_FC_COLUMNS_REQUEST_WORD_COUNT * 4) / 16) * 16;
    return (params) => {
        const {
            rawDeltaBaseColumns,
            deltaPlanes = false,
            rowCount,
            keyCount,
            readingPostingCount,
            noReadings,
            sequenceKeyCount,
            useUniformSequence,
            deltaSequenceKeys = false,
            matchedKeys,
            skipRowValidation,
            compactMatchedRowsOnly = true,
        } = params;
        const colsLen = rawDeltaBaseColumns.byteLength;
        const matchedCount = matchedKeys.length;
        if (
            colsLen <= 0 ||
            (deltaPlanes && (!deltaSequenceKeys || useUniformSequence)) ||
            rowCount <= 0 ||
            rowCount >= 0xffff ||
            keyCount <= 0 ||
            keyCount >= 0xffff ||
            matchedCount > 0xffff ||
            sequenceKeyCount < 0 ||
            sequenceKeyCount >= 0xffff
        ) {
            return null;
        }
        if (matchedCount === 0 && skipRowValidation) {
            return {exprRows: [], readRows: [], matchedRowMeta: null, decodedBaseColumns: null};
        }
        try {
            let cursor = dataStart;
            const colsPtr = cursor;
            cursor += align4(colsLen);
            const matchedKeysPtr = cursor;
            cursor += align4(matchedCount * 2);
            const matchedQidxPtr = cursor;
            cursor += align4(matchedCount * 2);
            const outExprPtr = cursor;
            cursor += matchedCount > 0 ? rowCount * 4 : 0;
            const outReadPtr = cursor;
            cursor += (matchedCount > 0 && !noReadings) ? rowCount * 4 : 0;
            const outCountsPtr = cursor;
            cursor += 16;
            let seqScratchPtr = 0;
            if (!useUniformSequence && !skipRowValidation && sequenceKeyCount > 0) {
                seqScratchPtr = cursor;
                let seqSlots = 1;
                while (seqSlots < Math.floor((sequenceKeyCount + 3) / 4)) { seqSlots <<= 1; }
                const headsOff = align4(sequenceKeyCount);
                cursor += headsOff + align4((seqSlots + sequenceKeyCount) * 2);
            } else if (skipRowValidation && matchedCount >= 3 && matchedCount <= 254 && keyCount <= 65535) {
                seqScratchPtr = cursor;
                cursor += align4(keyCount);
            }
            const planesPtr = cursor;
            if (deltaPlanes) { cursor += colsLen; }
            if (cursor - dataStart > MAX_LZ4_WORK_BYTES) { return null; }
            const missing = cursor - memory.buffer.byteLength;
            if (missing > 0) {
                memory.grow(Math.ceil(missing / 65536));
            }
            const buf = memory.buffer;
            new Uint8Array(buf, deltaPlanes ? planesPtr : colsPtr, colsLen).set(rawDeltaBaseColumns);
            if (deltaPlanes && (
                typeof restoreDeltaPlanes !== 'function' ||
                restoreDeltaPlanes(planesPtr, colsPtr, colsLen, 0, rowCount * (noReadings ? 2 : 3)) !== 1
            )) { return null; }
            let maxQueryIndex = -1;
            if (matchedCount > 0) {
                const mk = new Uint16Array(buf, matchedKeysPtr, matchedCount);
                const mq = new Uint16Array(buf, matchedQidxPtr, matchedCount);
                for (let i = 0; i < matchedCount; ++i) {
                    const {keyId, queryIndex} = matchedKeys[i];
                    if (keyId < 0 || keyId >= keyCount || queryIndex < 0 || queryIndex > 0xffff) {
                        return null;
                    }
                    mk[i] = keyId;
                    mq[i] = queryIndex;
                    if (queryIndex > maxQueryIndex) { maxQueryIndex = queryIndex; }
                }
            }
            const uniformFlags = (useUniformSequence ? 1 : 0) | (deltaSequenceKeys ? 2 : 0);
            new Uint32Array(buf, requestStart, QUERY_SORTED_FC_COLUMNS_REQUEST_WORD_COUNT).set([
                colsPtr,
                colsLen,
                rowCount,
                keyCount,
                readingPostingCount,
                noReadings ? 1 : 0,
                sequenceKeyCount,
                uniformFlags,
                skipRowValidation ? 1 : 0,
                matchedKeysPtr,
                matchedQidxPtr,
                matchedCount,
                outExprPtr,
                outReadPtr,
                outCountsPtr,
                seqScratchPtr,
            ]);
            if (Number(querySortedFcColumns(requestStart)) !== 1) { return null; }
            const liveBuf = memory.buffer;
            const outCounts = new Uint32Array(liveBuf, outCountsPtr, 3);
            const exprMatchCount = outCounts[1];
            const readMatchCount = outCounts[2];
            const bucketCount = maxQueryIndex + 1;
            /** @type {number[][]} */
            const exprRows = Array.from({length: bucketCount}, () => []);
            /** @type {number[][]} */
            const readRows = Array.from({length: bucketCount}, () => []);
            if (exprMatchCount > 0) {
                const exprOut = new Uint32Array(liveBuf, outExprPtr, exprMatchCount);
                for (let i = 0; i < exprMatchCount; ++i) {
                    const packed = exprOut[i];
                    exprRows[packed >>> 16].push(packed & 0xffff);
                }
            }
            if (readMatchCount > 0) {
                const readOut = new Uint32Array(liveBuf, outReadPtr, readMatchCount);
                for (let i = 0; i < readMatchCount; ++i) {
                    const packed = readOut[i];
                    readRows[packed >>> 16].push(packed & 0xffff);
                }
            }
            /** @type {Map<number, {expressionKey: number, readingKey: number, sequence: number|null}>|null} */
            let matchedRowMeta = null;
            if (compactMatchedRowsOnly && matchedCount > 0) {
                matchedRowMeta = new Map();
                const colCount = 1 + (noReadings ? 0 : 1) + (useUniformSequence ? 0 : 1);
                const seqOff = align4(rowCount * colCount * 2);
                const exprCol = new Uint16Array(liveBuf, colsPtr, rowCount);
                const readCol = noReadings ? null : new Uint16Array(liveBuf, colsPtr + rowCount * 2, rowCount);
                const seqRowCol = useUniformSequence ?
                    null :
                    new Uint16Array(liveBuf, colsPtr + (noReadings ? rowCount * 2 : rowCount * 4), rowCount);
                const seqKeysCol = sequenceKeyCount > 0 ?
                    new Int32Array(liveBuf, colsPtr + seqOff, sequenceKeyCount) :
                    null;
                const uniformSeqVal = useUniformSequence ?
                    ((seqKeysCol !== null && seqKeysCol[0] >= 0) ? seqKeysCol[0] : null) :
                    null;
                const addRowMeta = (/** @type {number} */ row) => {
                    if (matchedRowMeta === null || matchedRowMeta.has(row)) { return; }
                    const expressionKey = exprCol[row];
                    const readingKey = readCol === null ? 0xffff : readCol[row];
                    let sequence = null;
                    if (useUniformSequence) {
                        sequence = uniformSeqVal;
                    } else if (seqRowCol !== null) {
                        const sk = seqRowCol[row];
                        sequence = (sk === 0xffff || seqKeysCol === null) ? null : seqKeysCol[sk];
                    }
                    matchedRowMeta.set(row, {expressionKey, readingKey, sequence});
                };
                for (let q = 0; q < bucketCount; ++q) {
                    const er = exprRows[q];
                    for (let i = 0; i < er.length; ++i) { addRowMeta(er[i]); }
                    const rr = readRows[q];
                    for (let i = 0; i < rr.length; ++i) { addRowMeta(rr[i]); }
                }
            }
            const decodedBaseColumns = (!compactMatchedRowsOnly && matchedCount > 0) ?
                new Uint8Array(liveBuf.slice(colsPtr, colsPtr + colsLen)) :
                null;
            return {exprRows, readRows, matchedRowMeta, decodedBaseColumns};
        } catch (_) {
            return null;
        }
    };
}
