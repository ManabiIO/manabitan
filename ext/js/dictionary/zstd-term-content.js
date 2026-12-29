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

import {getLegacyTermContentZstdCodecId} from './term-content-zstd-codec.js';
import {snapshotTermBankExperiments} from './term-bank-experiments.js';
import {
    createCCtx,
    createDCtx,
    compressUsingDict,
    compressUsingDictWithPrefix,
    decompressUsingDict,
    finishPreparedBatchSpanCompression,
    finishPreparedSpanCompression,
    freeCCtx,
    freeDCtx,
    init,
    prepareBatchSpanCompression,
    prepareSpanCompression,
} from '../../lib/zstd-wasm.js';
import {log} from '../core/log.js';
import {TERM_CONTENT_BLOCK_ENVELOPE_BYTES, wrapCompressedTermContentBlock} from './term-content-block-envelope.js';

// Minimal real Huffman+FSE compressed Zstd frame (250 B -> 2282 B) used once
// during decode-worker initialization and route prewarm so V8 compiles the full
// ZSTD_decompressDCtx path (Huffman literals + FSE sequences) during idle settle.
/* eslint-disable @stylistic/array-element-newline */
export const ZSTD_DECODER_WARMUP_FRAME = new Uint8Array([
    0x28, 0xb5, 0x2f, 0xfd, 0x60, 0xea, 0x07, 0x85, 0x07, 0x00, 0x92, 0x0a, 0x1e, 0x1a, 0x70, 0x69,
    0x75, 0x26, 0x10, 0x22, 0x9a, 0x7d, 0xa2, 0x1a, 0xd2, 0x22, 0x55, 0x55, 0xac, 0x27, 0xdb, 0xbd,
    0x53, 0x12, 0x72, 0xd2, 0xff, 0x59, 0xef, 0x05, 0x45, 0x73, 0xd4, 0x51, 0x7f, 0xd4, 0xdf, 0xfd,
    0xee, 0x77, 0xbf, 0xbb, 0x9b, 0xdd, 0xec, 0x66, 0x33, 0x9b, 0xd9, 0xcc, 0x5e, 0xf6, 0xb2, 0x97,
    0xbd, 0x5c, 0xd5, 0xaa, 0x56, 0xb5, 0xa9, 0x4d, 0x6d, 0x6a, 0xdf, 0xbe, 0x7d, 0x1d, 0x73, 0x2d,
    0x35, 0x56, 0xb3, 0xd5, 0x96, 0x52, 0x55, 0xc9, 0x4d, 0x77, 0xf7, 0x72, 0xdf, 0xa4, 0x68, 0x0e,
    0xca, 0x01, 0x8c, 0x0c, 0x8c, 0x8c, 0x41, 0x70, 0x00, 0x07, 0x51, 0x38, 0x8e, 0x71, 0x90, 0x17,
    0x4f, 0x22, 0x51, 0xbe, 0xa8, 0xc0, 0x23, 0xdf, 0xb2, 0x3c, 0x24, 0x5f, 0x84, 0x81, 0x7c, 0x84,
    0x83, 0xf2, 0xd2, 0x40, 0x49, 0x69, 0xa8, 0x31, 0xec, 0x6b, 0xed, 0xbf, 0x01, 0x60, 0xa3, 0x82,
    0x14, 0x7c, 0x11, 0x70, 0x3c, 0x22, 0xfc, 0x6f, 0x99, 0x12, 0xd8, 0x1b, 0x7c, 0xe7, 0x27, 0x28,
    0x69, 0xf2, 0x26, 0x22, 0x34, 0xd2, 0x13, 0x80, 0xe0, 0xa8, 0x59, 0x00, 0x82, 0x23, 0xb7, 0x00,
    0x08, 0x4d, 0x0e, 0xb2, 0x0b, 0xe2, 0x40, 0x0d, 0x40, 0xe0, 0x0f, 0xd4, 0x4f, 0xf4, 0xa1, 0xf3,
    0x91, 0x7b, 0x8a, 0xf5, 0x78, 0x9e, 0x0e, 0x1e, 0xb9, 0x73, 0xec, 0xa0, 0x3a, 0x41, 0x47, 0xe7,
    0x7c, 0x39, 0xf0, 0xc7, 0x49, 0x00, 0x70, 0xac, 0xc0, 0x9b, 0xe7, 0x6e, 0xa0, 0x4d, 0xb3, 0x31,
    0x92, 0x63, 0xdc, 0x61, 0x7f, 0x76, 0x81, 0x57, 0x02, 0xef, 0xc1, 0x0c, 0xfe, 0x3f, 0xfb, 0x67,
    0xef, 0x1a, 0xf8, 0x06, 0xd0, 0x57, 0x65, 0xac, 0x51, 0x05,
]);

// Valid 147-byte Zstd RLE frame decompressing to 4,194,304 zero bytes so the
// coordinator and decode workers pre-grow their retained 4 MiB decode buffer
// during idle settle instead of reallocating on the first lookup.
export const ZSTD_DECODER_PREGROW_FRAME = new Uint8Array([
    0x28, 0xb5, 0x2f, 0xfd, 0x80, 0x48, 0x00, 0x00, 0x40, 0x00, 0x54, 0x00, 0x00, 0x10, 0x00, 0x00,
    0x01, 0x00, 0xfb, 0xff, 0x39, 0xc0, 0x02, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02,
    0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02,
    0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02,
    0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02,
    0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02,
    0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02,
    0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02,
    0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x02, 0x00, 0x10, 0x00, 0x03,
    0x00, 0x10, 0x00,
]);

// Minimal jmdict-dictionary-compressed frame (56 B) used during decoder
// initialization and route prewarm so ZSTD_createDDict and
// ZSTD_decompress_usingDDict compile ahead of timed first lookup.
export const ZSTD_JMDICT_DECODER_WARMUP_FRAME = new Uint8Array([
    0x28, 0xb5, 0x2f, 0xfd, 0x23, 0xb1, 0x93, 0x5f, 0x76, 0x46, 0x5d, 0x01, 0x00, 0x04, 0x02, 0x5b,
    0x22, 0xe6, 0x97, 0xa5, 0xe6, 0x9c, 0xac, 0x22, 0x2c, 0x22, 0xe3, 0x81, 0xab, 0xe3, 0x81, 0xbb,
    0xe3, 0x82, 0x93, 0x22, 0x2c, 0x7b, 0x2c, 0x4a, 0x61, 0x70, 0x61, 0x6e, 0x22, 0x7d, 0x5d, 0x02,
    0xcc, 0x55, 0x10, 0x82, 0xfb, 0xf7, 0x10, 0x3b,
]);
/* eslint-enable @stylistic/array-element-newline */

let isInitialized = false;
/** @type {Promise<void>|null} */
let initializePromise = null;
/** @type {Uint8Array|null} */
let jmdictDict = null;
/** @type {Map<string, Uint8Array>} Persisted dictionary identities loaded by the sole storage owner. */
const trainedDictionaryByName = new Map();
/** @type {WebAssembly.Module|null} */
// eslint-disable-next-line @stylistic/semi
let compiledModule = null
/** @type {number|null} */
let cctx = null;
/** @type {number|null} */
let dctx = null;
/** @type {TermContentCompressionPool|null} */
let compressionPool = null;
/** @type {Promise<TermContentCompressionPool|null>|null} */
let compressionPoolPromise = null;

const COMPRESSION_WORKER_COUNT = 4;
const COMPRESSION_WORKER_READY_TIMEOUT_MS = 30_000;
const COMPRESSION_JOB_TIMEOUT_MS = 60_000;
const JMDICT_COMPRESSION_LEVEL = 1;
const GENERIC_COMPRESSION_LEVEL = 1;
const MIN_PARALLEL_SPAN_BYTES = 384 * 1024;
const MIN_PARALLEL_SPAN_BYTES_LOW_CORE = 768 * 1024;
const EMPTY_COMPRESSION_DICTIONARY = new Uint8Array(0);

/**
 * @typedef {{
 *   compressionDictName: null,
 *   blockBatches: Uint8Array[],
 *   blockBatchCounts: Uint32Array,
 *   blockCompressedLengths: Uint32Array,
 *   blockUncompressedLengths: Uint32Array,
 *   blockStartIndexes: Uint32Array,
 *   uniqueLengths: Uint32Array,
 *   uniqueRawLengths?: Uint32Array,
 *   uniqueHash1s?: Uint32Array,
 *   uniqueHash2s?: Uint32Array,
 *   uncompressedBytes: number,
 *   compressedBytes: number,
 *   packMs: number,
 *   compressMs: number,
 *   envelopeMs: number,
 *   columnarBlocks?: boolean,
 *   rawZstdInitialWrite?: boolean,
 *   recordFields?: import('./term-record-packed-fields.js').PrecompressedPackedRecordFields,
 *   recordFieldsBySegment?: Map<string, import('./term-record-packed-fields.js').PrecompressedPackedRecordFields>,
 * }} PrecompressedTermContentBlocks
 */

export class ZstdDictionaryUnavailableError extends Error {
    /**
     * @param {string} message
     */
    constructor(message) {
        super(message);
        /**
         *
         */
        this.name = 'ZstdDictionaryUnavailableError';
    }
}

/**
 * Registers a privately owned, SHA-verified dictionary supplied by the
 * database codec loader. Registration is intentionally separate from lookup
 * module initialization and never fetches or prewarms import workers.
 * @param {string} name
 * @param {Uint8Array} dictionary
 * @throws {TypeError} If the verified dictionary identity or size is invalid.
 */
export function registerTermContentZstdDictionary(name, dictionary) {
    if (!/^manabitan-zstd-[a-f0-9]{64}$/.test(name) || !(dictionary instanceof Uint8Array) ||
    dictionary.byteLength < 8 || dictionary.byteLength > 112640) {
        throw new TypeError('Invalid trained Zstd dictionary identity or size');
    }
    trainedDictionaryByName.set(name, new Uint8Array(dictionary));
}

/**
 * @param {string} name
 */
export function unregisterTermContentZstdDictionary(name) {
    trainedDictionaryByName.delete(name);
}

/**
 * @param {string} name
 * @returns {Uint8Array}
 * @throws {ZstdDictionaryUnavailableError} If the codec loader has not registered its bytes.
 */
function getTrainedDictionary(name) {
    const dictionary = trainedDictionaryByName.get(name);
    if (typeof dictionary === 'undefined') {
        throw new ZstdDictionaryUnavailableError(`Trained Zstd dictionary is not ready: ${name}`);
    }
    return dictionary;
}

/**
 * @param {unknown} value
 * @returns {Uint8Array}
 * @throws {TypeError} If the generated Zstd wrapper returns invalid output.
 */
function requireCompressedBytes(value) {
    if (!(value instanceof Uint8Array)) {
        throw new TypeError('Zstd compression returned invalid bytes');
    }
    return value;
}

/**
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {Uint32Array} blockStartIndexes
 * @param {Uint32Array} blockLengths
 * @throws {RangeError} If the blocks do not partition the source spans.
 */
function validateTermContentCompressionBlockPlan(sourceOffsets, sourceLengths, blockStartIndexes, blockLengths) {
    const blockCount = blockLengths.length;
    if (
        blockCount === 0 ||
        sourceOffsets.length !== sourceLengths.length ||
        blockStartIndexes.length !== blockCount + 1 ||
        blockStartIndexes[0] !== 0 ||
        blockStartIndexes[blockCount] !== sourceOffsets.length
    ) {
        throw new RangeError('Term content compression block plan is invalid');
    }
    for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
        const start = blockStartIndexes[blockIndex];
        const end = blockStartIndexes[blockIndex + 1];
        if (end < start || end > sourceOffsets.length) {
            throw new RangeError('Term content compression block span is invalid');
        }
    }
}

export class TermContentCompressionPool {
    /**
     * @param {Worker[]} workers
     * @param {{batchSpans?: boolean}} [options]
     */
    constructor(workers, {batchSpans = false} = {}) {
        if (workers.length === 0) { throw new RangeError('Term content compression pool requires a worker'); }
        /** @type {Worker[]} */
        this._workers = workers;
        /** @type {boolean} */
        this._batchSpans = batchSpans;
        /** @type {Map<number, {resolve: (value: {bytes: Uint8Array, blockCompressedLengths?: Uint32Array, envelopeMs: number}) => void, reject: (reason?: unknown) => void, resolveSourceConsumed: (() => void)|null, rejectSourceConsumed: ((reason?: unknown) => void)|null, sourceConsumedSettled: boolean, timeoutId: ReturnType<typeof setTimeout>}>} */
        this._pending = new Map();
        /** @type {number} */
        this._nextId = 1;
        /** @type {number} */
        this._nextWorkerIndex = 0;
        /** @type {boolean} */
        this._failed = false;
        for (const worker of workers) {
            worker.addEventListener('message', (event) => { this._onMessage(event); });
            worker.addEventListener('error', (event) => {
                this._fail(new Error(event.message || 'Term content compression worker failed'));
            });
            worker.addEventListener('messageerror', () => {
                this._fail(new Error('Term content compression worker returned an invalid message'));
            });
        }
    }

    /**
     * @returns {boolean}
     */
    get failed() { return this._failed; }

    /**
     * @param {Uint8Array[]} contents
     * @param {string|null} dictName
     * @returns {Promise<Uint8Array[]>}
     */
    async compress(contents, dictName) {
        return (await this._compress(contents, dictName, false)).chunks;
    }

    /**
     * @param {Uint8Array[]} contents
     * @param {string|null} dictName
     * @param {import('dictionary-importer').ImportExperiments} [options]
     * @returns {Promise<{chunks: Uint8Array[], envelopeMs: number, wrapped: true}>}
     */
    async compressWrapped(contents, dictName, options = {}) {
        const {chunks, envelopeMs} = await this._compress(contents, dictName, true, options);
        return {
            chunks,
            envelopeMs,
            wrapped: true,
        };
    }

    /**
     * Creates each owned packing buffer immediately before dispatch, so the
     * workers can compress earlier blocks while later blocks are being packed.
     * The factory must produce a fresh complete ArrayBuffer for every block.
     * @param {Uint32Array} blockLengths
     * @param {(index: number) => Uint8Array} createBlock
     * @param {string|null} dictName
     * @param {import('dictionary-importer').ImportExperiments} [options]
     * @returns {Promise<{chunks: Uint8Array[], envelopeMs: number, wrapped: true}>}
     */
    async compressWrappedBlocks(blockLengths, createBlock, dictName, options = {}) {
        if (this._failed) { throw new Error('Term content compression pool is unavailable'); }
        const compressionExperiments = snapshotTermBankExperiments(options);
        const workerCount = this._workers.length;
        const envelopeMsByWorker = new Float64Array(workerCount);
        /** @type {Array<Promise<{bytes: Uint8Array, envelopeMs: number}>>} */
        const jobs = [];
        const noFailure = Symbol();
        /** @type {unknown} */
        let packingFailure = noFailure;
        try {
            for (let index = 0; index < blockLengths.length; ++index) {
                let content;
                try {
                    content = createOwnedCompressionBlock(createBlock, index, blockLengths[index]);
                } catch (error) {
                    if (error instanceof Error) { callerFactoryErrors.add(error); }
                    throw error;
                }
                const job = this._dispatch(
                    index % workerCount,
                    {content, dictName, wrap: true, compressionExperiments},
                    [content.buffer],
                );
                // A later factory call can throw before the aggregate is made.
                // Observe every already-dispatched rejection immediately.
                void job.catch(() => {});
                jobs.push(job);
            }
        } catch (error) {
            packingFailure = error;
        }
        // A partial factory failure must not leave live jobs behind when the
        // caller repacks. Keep all dispatched buffers owned by their workers
        // until completion (or pool failure) settles every job.
        const settled = await Promise.allSettled(jobs);
        if (packingFailure !== noFailure) { throw packingFailure; }
        /** @type {Uint8Array[]} */
        const chunks = new Array(settled.length);
        for (let index = 0; index < settled.length; ++index) {
            const result = settled[index];
            if (result.status === 'rejected') { throw result.reason; }
            chunks[index] = result.value.bytes;
            envelopeMsByWorker[index % workerCount] += result.value.envelopeMs;
        }
        return {chunks, envelopeMs: Math.max(0, ...envelopeMsByWorker), wrapped: true};
    }

    /**
     * @param {Uint8Array} source
     * @param {Uint32Array} sourceOffsets
     * @param {Uint32Array} sourceLengths
     * @param {Uint32Array} blockStartIndexes
     * @param {Uint32Array} blockLengths
     * @param {string|null} dictName
     * @param {import('dictionary-importer').ImportExperiments} [options]
     * @returns {Promise<{chunks: Uint8Array[], envelopeMs: number, wrapped: true}>}
     */
    async compressWrappedSpans(source, sourceOffsets, sourceLengths, blockStartIndexes, blockLengths, dictName, options = {}) {
        return await this.beginCompressWrappedSpans(
            source,
            sourceOffsets,
            sourceLengths,
            blockStartIndexes,
            blockLengths,
            dictName,
            options,
        ).completion;
    }

    /**
     * @param {Uint8Array} source
     * @param {Uint32Array} sourceOffsets
     * @param {Uint32Array} sourceLengths
     * @param {Uint32Array} blockStartIndexes
     * @param {Uint32Array} blockLengths
     * @param {string|null} dictName
     * @param {import('dictionary-importer').ImportExperiments} [options]
     * @returns {{sourceConsumed: Promise<void>, completion: Promise<{chunks: Uint8Array[], envelopeMs: number, wrapped: true}>}}
     * @throws {Error} If the pool, shared source, or block plan is invalid.
     */
    beginCompressWrappedSpans(source, sourceOffsets, sourceLengths, blockStartIndexes, blockLengths, dictName, options = {}) {
        if (this._failed) { throw new Error('Term content compression pool is unavailable'); }
        if (typeof SharedArrayBuffer !== 'function' || !(source.buffer instanceof SharedArrayBuffer)) {
            throw new TypeError('Parallel span compression requires shared source bytes');
        }
        validateTermContentCompressionBlockPlan(sourceOffsets, sourceLengths, blockStartIndexes, blockLengths);
        const compressionExperiments = snapshotTermBankExperiments(options);
        const envelopeMsByWorker = new Float64Array(this._workers.length);
        // Snapshot both columns before dispatch. The caller owns its scratch
        // arrays and each worker receives views of this batch's immutable copy.
        const metadata = new SharedArrayBuffer(sourceOffsets.byteLength + sourceLengths.byteLength);
        const offsets = new Uint32Array(metadata, 0, sourceOffsets.length);
        const lengths = new Uint32Array(metadata, sourceOffsets.byteLength, sourceLengths.length);
        offsets.set(sourceOffsets);
        lengths.set(sourceLengths);
        const baseWorkerIndex = blockLengths.length === 1 ?
            (this._nextWorkerIndex++ % this._workers.length) :
            0;
        if (this._batchSpans && blockLengths.length > this._workers.length) {
            return this._beginCompressWrappedSpansBatched(
                source,
                offsets,
                lengths,
                blockStartIndexes,
                blockLengths,
                dictName,
                compressionExperiments,
                envelopeMsByWorker,
                baseWorkerIndex,
            );
        }
        const jobs = Array.from(blockLengths, (contentBytes, blockIndex) => {
            const workerIndex = (baseWorkerIndex + blockIndex) % this._workers.length;
            const start = blockStartIndexes[blockIndex];
            const end = blockStartIndexes[blockIndex + 1];
            return this._dispatchWithSourceConsumed(
                workerIndex,
                {
                    source,
                    sourceOffsets: offsets.subarray(start, end),
                    sourceLengths: lengths.subarray(start, end),
                    contentBytes,
                    dictName,
                    wrap: true,
                    // Completion covers a non-tail input before the next job on this worker.
                    notifySourceConsumed: blockIndex + this._workers.length >= blockLengths.length,
                    compressionExperiments,
                },
            );
        });
        // A failed job does not stop other workers from reading the borrowed
        // source. Drain both barriers before rejection can trigger a fallback
        // or allow the caller to release/reuse that source.
        const noFailure = Symbol();
        /** @type {unknown} */
        let firstSourceFailure = noFailure;
        const sourceConsumed = Promise.all(jobs.map(({sourceConsumed: promise}) => promise.catch((error) => {
            if (firstSourceFailure === noFailure) { firstSourceFailure = error; }
        }))).then(() => {
            if (firstSourceFailure !== noFailure) { throw firstSourceFailure; }
        });
        /** @type {unknown} */
        let firstCompletionFailure = noFailure;
        const completion = Promise.all(jobs.map(({completion: promise}) => promise.catch((error) => {
            if (firstCompletionFailure === noFailure) { firstCompletionFailure = error; }
            return null;
        }))).then((results) => {
            if (firstCompletionFailure !== noFailure) { throw firstCompletionFailure; }
            const successfulResults = /** @type {Array<{bytes: Uint8Array, envelopeMs: number}>} */ (
                /** @type {unknown} */ (results)
            );
            const chunks = successfulResults.map((result, blockIndex) => {
                envelopeMsByWorker[(baseWorkerIndex + blockIndex) % this._workers.length] += result.envelopeMs;
                return result.bytes;
            });
            return {chunks, envelopeMs: Math.max(0, ...envelopeMsByWorker), wrapped: /** @type {true} */ (true)};
        });
        void sourceConsumed.catch(() => {});
        void completion.catch(() => {});
        return {sourceConsumed, completion};
    }

    /**
     * @param {Uint8Array} source
     * @param {Uint32Array} offsets
     * @param {Uint32Array} lengths
     * @param {Uint32Array} blockStartIndexes
     * @param {Uint32Array} blockLengths
     * @param {string|null} dictName
     * @param {ReturnType<typeof snapshotTermBankExperiments>} compressionExperiments
     * @param {Float64Array} envelopeMsByWorker
     * @param {number} baseWorkerIndex
     * @returns {{sourceConsumed: Promise<void>, completion: Promise<{chunks: Uint8Array[], envelopeMs: number, wrapped: true}>}}
     */
    _beginCompressWrappedSpansBatched(
        source,
        offsets,
        lengths,
        blockStartIndexes,
        blockLengths,
        dictName,
        compressionExperiments,
        envelopeMsByWorker,
        baseWorkerIndex,
    ) {
        const workerCount = Math.min(this._workers.length, blockLengths.length);
        /** @type {Array<{workerIndex: number, blockStart: number, blockEnd: number, job: {sourceConsumed: Promise<void>, completion: Promise<{bytes: Uint8Array, blockCompressedLengths?: Uint32Array, envelopeMs: number}>}}>} */
        const slices = [];
        let cursor = 0;
        for (let sliceIndex = 0; sliceIndex < workerCount; ++sliceIndex) {
            const remainingBlocks = blockLengths.length - cursor;
            const remainingWorkers = workerCount - sliceIndex;
            const count = Math.ceil(remainingBlocks / remainingWorkers);
            const blockStart = cursor;
            const blockEnd = cursor + count;
            cursor = blockEnd;
            const spanStart = blockStartIndexes[blockStart];
            const spanEnd = blockStartIndexes[blockEnd];
            const workerIndex = (baseWorkerIndex + sliceIndex) % this._workers.length;
            const sliceBlockLengths = blockLengths.slice(blockStart, blockEnd);
            const job = this._dispatchWithSourceConsumed(
                workerIndex,
                {
                    source,
                    sourceOffsets: offsets.subarray(spanStart, spanEnd),
                    sourceLengths: lengths.subarray(spanStart, spanEnd),
                    blockLengths: sliceBlockLengths,
                    dictName,
                    wrap: true,
                    notifySourceConsumed: true,
                    compressionExperiments,
                },
            );
            slices.push({workerIndex, blockStart, blockEnd, job});
        }
        const noFailure = Symbol();
        /** @type {unknown} */
        let firstSourceFailure = noFailure;
        const sourceConsumed = Promise.all(slices.map(({job}) => job.sourceConsumed.catch((error) => {
            if (firstSourceFailure === noFailure) { firstSourceFailure = error; }
        }))).then(() => {
            if (firstSourceFailure !== noFailure) { throw firstSourceFailure; }
        });
        /** @type {unknown} */
        let firstCompletionFailure = noFailure;
        const completion = Promise.all(slices.map(({job}) => job.completion.catch((error) => {
            if (firstCompletionFailure === noFailure) { firstCompletionFailure = error; }
            return null;
        }))).then((results) => {
            if (firstCompletionFailure !== noFailure) { throw firstCompletionFailure; }
            /** @type {Uint8Array[]} */
            const chunks = new Array(blockLengths.length);
            for (let sliceIndex = 0; sliceIndex < slices.length; ++sliceIndex) {
                const {workerIndex, blockStart, blockEnd} = slices[sliceIndex];
                const expectedCount = blockEnd - blockStart;
                const result = /** @type {{bytes: Uint8Array, blockCompressedLengths?: Uint32Array, envelopeMs: number}} */ (results[sliceIndex]);
                const compressedLengths = result.blockCompressedLengths;
                if (!(compressedLengths instanceof Uint32Array) || compressedLengths.length !== expectedCount) {
                    throw new Error('Term content compression worker returned invalid batch block lengths');
                }
                envelopeMsByWorker[workerIndex] += result.envelopeMs;
                let offset = 0;
                for (let i = 0; i < expectedCount; ++i) {
                    const length = compressedLengths[i];
                    if (offset + length > result.bytes.byteLength) {
                        throw new Error('Term content compression worker returned out-of-bounds batch slice');
                    }
                    chunks[blockStart + i] = result.bytes.subarray(offset, offset + length);
                    offset += length;
                }
                if (offset !== result.bytes.byteLength) {
                    throw new Error('Term content compression worker returned trailing batch bytes');
                }
            }
            return {chunks, envelopeMs: Math.max(0, ...envelopeMsByWorker), wrapped: /** @type {true} */ (true)};
        });
        void sourceConsumed.catch(() => {});
        void completion.catch(() => {});
        return {sourceConsumed, completion};
    }

    /**
     * @param {Uint8Array[]} contents
     * @param {string|null} dictName
     * @param {boolean} wrap
     * @param {import('dictionary-importer').ImportExperiments} [options]
     * @returns {Promise<{chunks: Uint8Array[], envelopeMs: number}>}
     */
    async _compress(contents, dictName, wrap, options = {}) {
        if (this._failed) { throw new Error('Term content compression pool is unavailable'); }
        if (contents.length === 0) { return {chunks: [], envelopeMs: 0}; }
        const seenBuffers = new Set();
        const sharedBuffers = new Set();
        for (const {buffer} of contents) {
            if (!(buffer instanceof ArrayBuffer)) { continue; }
            if (seenBuffers.has(buffer)) {
                sharedBuffers.add(buffer);
            } else {
                seenBuffers.add(buffer);
            }
        }
        const compressionExperiments = snapshotTermBankExperiments(options);
        const envelopeMsByWorker = new Float64Array(this._workers.length);
        const chunks = await Promise.all(contents.map(async (content, index) => {
            const workerIndex = index % this._workers.length;
            const {buffer} = content;
            /** @type {Transferable[]} */
            const transfer = [];
            if (
                buffer instanceof ArrayBuffer &&
                !sharedBuffers.has(buffer) &&
                content.byteOffset === 0 &&
                content.byteLength === buffer.byteLength
            ) {
                transfer.push(buffer);
            }
            const result = await this._dispatch(
                workerIndex,
                {content, dictName, wrap, compressionExperiments},
                transfer,
            );
            envelopeMsByWorker[workerIndex] += result.envelopeMs;
            return result.bytes;
        }));
        return {chunks, envelopeMs: Math.max(0, ...envelopeMsByWorker)};
    }

    /**
     * @param {number} workerIndex
     * @param {Record<string, unknown>} message
     * @param {Transferable[]} transfer
     * @returns {Promise<{bytes: Uint8Array, envelopeMs: number}>}
     */
    _dispatch(workerIndex, message, transfer) {
        return this._startDispatch(workerIndex, message, transfer, false).completion;
    }

    /**
     * @param {number} workerIndex
     * @param {Record<string, unknown>} message
     * @returns {{sourceConsumed: Promise<void>, completion: Promise<{bytes: Uint8Array, blockCompressedLengths?: Uint32Array, envelopeMs: number}>}}
     */
    _dispatchWithSourceConsumed(workerIndex, message) {
        const {sourceConsumed, completion} = this._startDispatch(workerIndex, message, [], true);
        return {sourceConsumed: /** @type {Promise<void>} */ (sourceConsumed), completion};
    }

    /**
     * @param {number} workerIndex
     * @param {Record<string, unknown>} message
     * @param {Transferable[]} transfer
     * @param {boolean} trackSourceConsumed
     * @returns {{sourceConsumed: Promise<void>|null, completion: Promise<{bytes: Uint8Array, blockCompressedLengths?: Uint32Array, envelopeMs: number}>}}
     */
    _startDispatch(workerIndex, message, transfer, trackSourceConsumed) {
        const id = this._nextId++;
        /** @type {((value?: void|PromiseLike<void>) => void)|null} */
        let resolveSourceConsumed = null;
        /** @type {((reason?: unknown) => void)|null} */
        let rejectSourceConsumed = null;
        const sourceConsumed = trackSourceConsumed ?
            new Promise((resolve, reject) => {
                resolveSourceConsumed = resolve;
                rejectSourceConsumed = reject;
            }) :
            null;
        /** @type {Promise<{bytes: Uint8Array, blockCompressedLengths?: Uint32Array, envelopeMs: number}>} */
        const completion = new Promise((resolve, reject) => {
            const timeoutId = setTimeout(() => {
                this._fail(new Error(`Term content compression worker timed out after ${COMPRESSION_JOB_TIMEOUT_MS}ms`));
            }, COMPRESSION_JOB_TIMEOUT_MS);
            this._pending.set(id, {resolve, reject, resolveSourceConsumed, rejectSourceConsumed, sourceConsumedSettled: false, timeoutId});
            try {
                this._workers[workerIndex].postMessage({id, ...message}, transfer);
            } catch (error) {
                clearTimeout(timeoutId);
                this._pending.delete(id);
                rejectSourceConsumed?.(error);
                reject(error);
            }
        });
        if (sourceConsumed !== null) { void sourceConsumed.catch(() => {}); }
        return {sourceConsumed, completion};
    }

    /** */
    close() {
        this._fail(new Error('Term content compression pool closed'));
    }

    /**
     * @param {MessageEvent} event
     */
    _onMessage(event) {
        const rawData = /** @type {unknown} */ (event.data);
        const data = /** @type {{type?: unknown, id?: unknown, compressed?: unknown, blockCompressedLengths?: unknown, envelopeMs?: unknown, error?: unknown, sourceConsumed?: unknown}} */ (rawData);
        const id = typeof data?.id === 'number' ? data.id : -1;
        const pending = this._pending.get(id);
        if (typeof pending === 'undefined') { return; }
        if (data.type === 'source-consumed') {
            if (!pending.sourceConsumedSettled) {
                pending.sourceConsumedSettled = true;
                pending.resolveSourceConsumed?.();
            }
            return;
        }
        this._pending.delete(id);
        clearTimeout(pending.timeoutId);
        if (typeof data.error === 'string') {
            const error = new Error(data.error);
            if (!pending.sourceConsumedSettled) {
                if (data.sourceConsumed === true) {
                    pending.sourceConsumedSettled = true;
                    pending.resolveSourceConsumed?.();
                } else {
                    pending.rejectSourceConsumed?.(error);
                }
            }
            pending.reject(error);
            return;
        }
        if (!(data.compressed instanceof ArrayBuffer)) {
            const error = new Error('Term content compression worker returned invalid bytes');
            if (!pending.sourceConsumedSettled) { pending.rejectSourceConsumed?.(error); }
            pending.reject(error);
            return;
        }
        if (!pending.sourceConsumedSettled) {
            pending.sourceConsumedSettled = true;
            pending.resolveSourceConsumed?.();
        }
        pending.resolve({
            bytes: new Uint8Array(data.compressed),
            ...(data.blockCompressedLengths instanceof Uint32Array ? {blockCompressedLengths: data.blockCompressedLengths} : {}),
            envelopeMs: typeof data.envelopeMs === 'number' && Number.isFinite(data.envelopeMs) && data.envelopeMs >= 0 ? data.envelopeMs : 0,
        });
    }

    /**
     * @param {Error} error
     */
    _fail(error) {
        if (this._failed) { return; }
        this._failed = true;
        for (const worker of this._workers) { worker.terminate(); }
        this._workers = [];
        for (const {reject, rejectSourceConsumed, sourceConsumedSettled, timeoutId} of this._pending.values()) {
            clearTimeout(timeoutId);
            if (!sourceConsumedSettled) { rejectSourceConsumed?.(error); }
            reject(error);
        }
        this._pending.clear();
    }
}

/* eslint-disable @stylistic/semi */
/**
 * @returns {Promise<Uint8Array>}
 * @throws {Error} If the dictionary cannot be loaded or is empty.
 */
async function loadTermContentZstdDictionary() {
    const response = await fetch(new URL('../../lib/zstd-dicts/jmdict.zdict', import.meta.url))
    if (!response.ok) {
        throw new Error(`Failed to load zstd dictionary: ${response.status}`)
    }
    const dictionary = new Uint8Array(await response.arrayBuffer())
    if (dictionary.byteLength === 0) {
        throw new Error('Loaded zstd dictionary is empty')
    }
    return dictionary
}
/* eslint-enable @stylistic/semi */

/**
 * @param {{module: WebAssembly.Module, dictionary: Uint8Array}} [assets]
 * @param {{prewarmWorkers?: boolean, initializeDecoder?: boolean, initializeEncoder?: boolean}} [options]
 * @returns {Promise<void>}
 */
export async function initializeTermContentZstd(assets, {prewarmWorkers = true, initializeDecoder = false, initializeEncoder = true} = {}) {
    await initializeCodec(assets, initializeDecoder, initializeEncoder);
    if (prewarmWorkers) {
        prewarmTermContentCompression();
    }
}

/** Prepare the shared pool only after its codec assets are ready. */
export function prewarmTermContentCompression() {
    if (isInitialized) { void initializeCompressionPool(); }
}

/**
 * Returns immutable compiled codec assets when Zstd is ready so parser workers
 * can instantiate their own native compressors without re-fetching or compiling.
 * @returns {{module: WebAssembly.Module, dictionary: Uint8Array}|null}
 */
export function getCompiledTermContentZstdAssets() {
    if (!isInitialized || compiledModule === null || jmdictDict === null) {
        return null;
    }
    return {module: compiledModule, dictionary: jmdictDict};
}

/**
 * @param {{module: WebAssembly.Module, dictionary: Uint8Array}} [assets]
 * @param {boolean} [forceInitializeDecoder]
 * @param {boolean} [initializeEncoder]
 * @returns {Promise<void>}
 */
async function initializeCodec(assets, forceInitializeDecoder = false, initializeEncoder = true) {
    if (isInitialized) { return; }
    if (initializePromise !== null) {
        await initializePromise;
        return;
    }
    initializePromise = (async () => {
        /* eslint-disable @stylistic/semi */
        // The immutable assets are independent. Join both loads before publishing
        // contexts or allowing a retry, including when either load fails first.
        const [moduleResult, dictionaryResult] = await Promise.allSettled([
            init(new URL('../../lib/zstd.wasm', import.meta.url).href, assets?.module),
            typeof assets === 'undefined' ? loadTermContentZstdDictionary() : assets.dictionary,
        ])
        if (moduleResult.status === 'rejected') { throw moduleResult.reason }
        if (dictionaryResult.status === 'rejected') { throw dictionaryResult.reason }
        const loadedJmdictDict = dictionaryResult.value
        /* eslint-enable @stylistic/semi */
        const nextCctx = initializeEncoder ? Number(createCCtx()) : 0;
        if (initializeEncoder && nextCctx === 0) {
            throw new Error('Failed to create zstd compression context');
        }
        let nextDctx = 0;
        try {
            // Compression workers never decode import blocks. Keep their native
            // decoder allocation lazy, while preserving ordinary initialization.
            /* eslint-disable @stylistic/semi */
            if (
                forceInitializeDecoder ||
                (
                    Reflect.get(globalThis, '__manabitanTermContentCompressionWorker') !== true &&
                    Reflect.get(globalThis, '__manabitanTermBankParserWorker') !== true
                )
            ) {
                nextDctx = Number(createDCtx())
                if (nextDctx === 0) {
                    throw new Error('Failed to create zstd decompression context')
                }
            }
            /* eslint-enable @stylistic/semi */
        } catch (error) {
            if (nextDctx !== 0) { freeDCtx(nextDctx); }
            if (nextCctx !== 0) { freeCCtx(nextCctx); }
            throw error;
        }
        // eslint-disable-next-line @stylistic/semi
        cctx = nextCctx === 0 ? null : nextCctx
        // eslint-disable-next-line @stylistic/semi
        dctx = nextDctx === 0 ? null : nextDctx
        jmdictDict = loadedJmdictDict;
        /* eslint-disable @stylistic/semi */
        const initializedModule = /** @type {unknown} */ (moduleResult.value)
        compiledModule = /** @type {WebAssembly.Module|null} */ (initializedModule)
        /* eslint-enable @stylistic/semi */
        isInitialized = true;
        if (forceInitializeDecoder && dctx !== null) {
            try {
                // Warm Huffman literals, FSE sequences, MBC2 envelope verification,
                // and grow the retained 4 MiB decode buffer during idle settle.
                const enveloped = wrapCompressedTermContentBlock(ZSTD_DECODER_WARMUP_FRAME);
                decompressTermContentZstd(ZSTD_DECODER_WARMUP_FRAME, null, {maxOutputSize: 4096});
                decompressEnvelopedTermContentZstd(enveloped, null, {maxOutputSize: 4096});
                decompressTermContentZstd(ZSTD_DECODER_PREGROW_FRAME, null, {maxOutputSize: 4 * 1024 * 1024});
                if (jmdictDict !== null) {
                    const envelopedJmdict = wrapCompressedTermContentBlock(ZSTD_JMDICT_DECODER_WARMUP_FRAME);
                    decompressEnvelopedTermContentZstd(envelopedJmdict, 'jmdict', {maxOutputSize: 4096});
                }
            } catch (_) {
                // Best-effort warmup; real calls surface errors normally.
            }
        }
    })();

    try {
        await initializePromise;
    } catch (e) {
        initializePromise = null;
        throw e;
    }
}

/**
 * Compresses independent blocks concurrently when module workers are
 * available. Packed input slabs are transferred to avoid structured-clone
 * copies; callers can reconstruct them from source entries after failure.
 * @param {Uint8Array[]} contents
 * @param {string|null} dictName
 * @returns {Promise<Uint8Array[]>}
 */
export async function compressTermContentZstdBatch(contents, dictName) {
    if (contents.length < 2) {
        return contents.map((content) => Uint8Array.from(compressTermContentZstd(content, dictName)));
    }
    /** @type {TermContentCompressionPool|null} */
    let pool = null;
    try {
        pool = await initializeCompressionPool();
        if (pool !== null && !pool.failed) {
            return await pool.compress(contents, dictName);
        }
    } catch (error) {
        log.warn(new Error(`Parallel term content compression failed; using synchronous compression: ${error}`));
        discardCompressionPool(pool);
        if (contents.some((content) => content.byteLength === 0)) {
            throw error;
        }
    }
    return contents.map((content) => Uint8Array.from(compressTermContentZstd(content, dictName)));
}

/**
 * Compresses and integrity-wraps blocks before they cross the worker boundary.
 * @param {Uint8Array[]} contents
 * @param {string|null} dictName
 * @param {import('dictionary-importer').ImportExperiments} [options]
 * @returns {Promise<{chunks: Uint8Array[], envelopeMs: number, wrapped: boolean}>}
 */
export async function compressWrappedTermContentZstdBatch(contents, dictName, options = {}) {
    options = snapshotTermBankExperiments(options);
    if (contents.length < 2) {
        let envelopeMs = 0;
        const chunks = contents.map((content) => {
            const result = compressWrappedTermContentZstd(content, dictName, options);
            envelopeMs += result.envelopeMs;
            return result.bytes;
        });
        return {chunks, envelopeMs, wrapped: true};
    }
    /** @type {TermContentCompressionPool|null} */
    let pool = null;
    try {
        pool = await initializeCompressionPool();
        if (pool !== null && !pool.failed) {
            return await pool.compressWrapped(contents, dictName, options);
        }
    } catch (error) {
        const hasDetachedInput = contents.some((content) => content.byteLength === 0);
        log.warn(new Error(
            hasDetachedInput ?
                `Parallel wrapped term content compression failed after input transfer; caller repack required: ${error}` :
                `Parallel wrapped term content compression failed; using synchronous compression: ${error}`,
        ));
        discardCompressionPool(pool);
        // A successful postMessage transfer detaches the sender's packed slab.
        // The block-store owner can reconstruct those slabs from stable source
        // bytes; attempting the local fallback here would only fail or encode an
        // empty block before that owner gets a chance to repack.
        if (hasDetachedInput) {
            throw error;
        }
    }
    let envelopeMs = 0;
    const chunks = contents.map((content) => {
        const result = compressWrappedTermContentZstd(content, dictName, options);
        envelopeMs += result.envelopeMs;
        return result.bytes;
    });
    return {chunks, envelopeMs, wrapped: true};
}

/**
 * Compresses a validated block plan while packing later blocks. Every factory
 * call happens before the first await, preserving the caller's source snapshot
 * boundary. A pool that is still starting uses the existing eager batch path.
 * @param {Uint32Array} blockLengths
 * @param {(index: number) => Uint8Array} createBlock
 * @param {string|null} dictName
 * @param {import('dictionary-importer').ImportExperiments} [options]
 * @returns {Promise<{chunks: Uint8Array[], envelopeMs: number, wrapped: boolean}>}
 */
export async function compressWrappedTermContentZstdBlocks(blockLengths, createBlock, dictName, options = {}) {
    options = snapshotTermBankExperiments(options);
    if (blockLengths.length >= 2) {
        const pool = compressionPool;
        if (pool !== null && !pool.failed) {
            try {
                return await pool.compressWrappedBlocks(blockLengths, createBlock, dictName, options);
            } catch (error) {
                if (error instanceof Error && callerFactoryErrors.has(error)) {
                    throw error;
                }
                log.warn(new Error(`Parallel packed term content compression failed; caller repack required: ${error}`));
                discardCompressionPool(pool);
                throw error;
            }
        }
        const contents = Array.from(blockLengths, (length, index) => createOwnedCompressionBlock(createBlock, index, length));
        return await compressWrappedTermContentZstdBatch(contents, dictName, options);
    }
    let envelopeMs = 0;
    const chunks = Array.from(blockLengths, (length, index) => {
        const content = createOwnedCompressionBlock(createBlock, index, length);
        const result = compressWrappedTermContentZstd(content, dictName, options);
        envelopeMs += result.envelopeMs;
        return result.bytes;
    });
    return {chunks, envelopeMs, wrapped: true};
}

/**
 * @param {(index: number) => Uint8Array} createBlock
 * @param {number} index
 * @param {number} length
 * @returns {Uint8Array<ArrayBuffer>}
 * @throws {TypeError|RangeError} If the factory did not create an owned block.
 */
function createOwnedCompressionBlock(createBlock, index, length) {
    const content = createBlock(index);
    if (!(content instanceof Uint8Array) || !(content.buffer instanceof ArrayBuffer)) {
        throw new TypeError('Packed compression block must own an ArrayBuffer');
    }
    if (content.byteOffset !== 0 || content.byteLength !== content.buffer.byteLength || content.byteLength !== length) {
        throw new RangeError(`Packed compression block ${index} has an invalid length or backing range`);
    }
    return /** @type {Uint8Array<ArrayBuffer>} */ (content);
}

/**
 * @param {Uint8Array} source
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {Uint32Array} blockStartIndexes
 * @param {Uint32Array} blockLengths
 * @param {string|null} dictName
 * @param {import('dictionary-importer').ImportExperiments} [options]
 * @returns {Promise<{chunks: Uint8Array[], envelopeMs: number, wrapped: true}>}
 */
export async function compressWrappedTermContentZstdSpansBatch(
    source,
    sourceOffsets,
    sourceLengths,
    blockStartIndexes,
    blockLengths,
    dictName,
    options = {},
) {
    return await beginCompressWrappedTermContentZstdSpansBatch(
        source,
        sourceOffsets,
        sourceLengths,
        blockStartIndexes,
        blockLengths,
        dictName,
        options,
    ).completion;
}

/**
 * @param {Uint8Array} source
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {Uint32Array} blockStartIndexes
 * @param {Uint32Array} blockLengths
 * @param {string|null} dictName
 * @param {import('dictionary-importer').ImportExperiments} [options]
 * @returns {{sourceConsumed: Promise<void>, completion: Promise<{chunks: Uint8Array[], envelopeMs: number, wrapped: true}>}}
 */
export function beginCompressWrappedTermContentZstdSpansBatch(
    source,
    sourceOffsets,
    sourceLengths,
    blockStartIndexes,
    blockLengths,
    dictName,
    options = {},
) {
    options = snapshotTermBankExperiments(options);
    let totalContentBytes = 0;
    for (let i = 0; i < blockLengths.length; ++i) { totalContentBytes += blockLengths[i]; }
    const hardwareConcurrency = globalThis.navigator?.hardwareConcurrency ?? 4;
    const minParallelSpanBytes = hardwareConcurrency <= 2 ? MIN_PARALLEL_SPAN_BYTES_LOW_CORE : MIN_PARALLEL_SPAN_BYTES;
    if (blockLengths.length === 1 || totalContentBytes < minParallelSpanBytes) {
        const completion = Promise.resolve().then(() => {
            validateTermContentCompressionBlockPlan(sourceOffsets, sourceLengths, blockStartIndexes, blockLengths);
            if (blockLengths.length === 1) {
                const result = compressWrappedTermContentZstdSpans(
                    source,
                    sourceOffsets,
                    sourceLengths,
                    blockLengths[0],
                    dictName,
                    options,
                );
                return {chunks: [result.bytes], envelopeMs: result.envelopeMs, wrapped: /** @type {true} */ (true)};
            }
            const prepared = prepareWrappedTermContentZstdSpansBatch(
                source,
                sourceOffsets,
                sourceLengths,
                blockLengths,
                dictName,
                options,
            );
            const {bytes, blockCompressedLengths, envelopeMs} = finishWrappedTermContentZstdSpansBatch(prepared);
            /** @type {Uint8Array[]} */
            const chunks = new Array(blockCompressedLengths.length);
            let offset = 0;
            for (let i = 0; i < blockCompressedLengths.length; ++i) {
                const length = blockCompressedLengths[i];
                chunks[i] = bytes.subarray(offset, offset + length);
                offset += length;
            }
            return {chunks, envelopeMs, wrapped: /** @type {true} */ (true)};
        });
        const sourceConsumed = completion.then(() => {});
        // Completion-only callers must not leave a rejected sibling promise
        // unobserved when synchronous compression fails.
        void sourceConsumed.catch(() => {});
        return {sourceConsumed, completion};
    }
    /** @type {TermContentCompressionPool|null} */
    let pool = null;
    const operation = (async () => {
        if (typeof SharedArrayBuffer !== 'function' || !(source.buffer instanceof SharedArrayBuffer)) {
            throw new TypeError('Parallel span compression requires shared source bytes');
        }
        validateTermContentCompressionBlockPlan(sourceOffsets, sourceLengths, blockStartIndexes, blockLengths);
        if (dictName !== 'jmdict' && options.experimentalGenericSpanCompression === false) {
            throw new Error('Term content zstd dictionary is unavailable');
        }
        pool = await initializeCompressionPool();
        if (pool === null || pool.failed) {
            throw new Error('Parallel span compression is unavailable');
        }
        return pool.beginCompressWrappedSpans(
            source,
            sourceOffsets,
            sourceLengths,
            blockStartIndexes,
            blockLengths,
            dictName,
            options,
        );
    })();
    const sourceConsumed = operation.then(({sourceConsumed: value}) => value);
    const completion = operation.then(({completion: value}) => value).catch((error) => {
        discardCompressionPool(pool);
        throw error;
    });
    void sourceConsumed.catch(() => {});
    void completion.catch(() => {});
    return {sourceConsumed, completion};
}

/** @type {WeakSet<Error>} */
const callerFactoryErrors = new WeakSet();

/**
 * A failed batch owns only the pool which accepted its jobs. Other batches
 * may already be starting a replacement; its startup promise belongs to the
 * initializer and must remain shared until all readiness waits settle.
 * @param {TermContentCompressionPool|null} pool
 */
function discardCompressionPool(pool) {
    if (pool === null) { return; }
    pool.close();
    if (compressionPool === pool) { compressionPool = null; }
}

/**
 * @returns {Promise<TermContentCompressionPool|null>}
 */
async function initializeCompressionPool() {
    if (compressionPool !== null && !compressionPool.failed) { return compressionPool; }
    if (compressionPoolPromise !== null) { return await compressionPoolPromise; }
    if (
        typeof Worker === 'undefined' ||
        Reflect.get(globalThis, '__manabitanTermContentCompressionWorker') === true ||
        Reflect.get(globalThis, '__manabitanTermBankParserWorker') === true
    ) {
        return null;
    }
    compressionPoolPromise = (async () => {
        const abortController = new AbortController();
        /** @type {Worker[]} */
        const workers = [];
        /** @type {Promise<void>[]} */
        const readyPromises = [];
        try {
            const workerCount = globalThis.navigator?.hardwareConcurrency === 2 ? 2 : COMPRESSION_WORKER_COUNT;
            for (let i = 0; i < workerCount; ++i) {
                const worker = new Worker(
                    new URL('zstd-term-content-compression-worker.js', import.meta.url),
                    {type: 'module'},
                );
                workers.push(worker);
                readyPromises.push(waitForCompressionWorkerReady(worker, abortController.signal));
                // Clone only immutable compiled code and the small dictionary.
                // Each worker still owns a separate native instance and heap.
                // eslint-disable-next-line @stylistic/semi
                worker.postMessage({type: 'initialize', module: compiledModule, dictionary: jmdictDict})
            }
            await Promise.all(readyPromises);
            compressionPool = new TermContentCompressionPool(workers, {batchSpans: true});
            return compressionPool;
        } catch (error) {
            // Terminating a worker does not settle its readiness wait. Join
            // every peer before fallback or a new pool can take ownership.
            abortController.abort();
            for (const worker of workers) { worker.terminate(); }
            await Promise.allSettled(readyPromises);
            log.warn(new Error(`Term content compression workers unavailable: ${error}`));
            return null;
        }
    })();
    try {
        return await compressionPoolPromise;
    } finally {
        compressionPoolPromise = null;
    }
}

/**
 * @param {Worker} worker
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
function waitForCompressionWorkerReady(worker, signal) {
    return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
            cleanup();
            reject(new Error(`Compression worker initialization timed out after ${COMPRESSION_WORKER_READY_TIMEOUT_MS}ms`));
        }, COMPRESSION_WORKER_READY_TIMEOUT_MS);
        /**
         * @param {MessageEvent<unknown>} event
         */
        const onMessage = (event) => {
            const rawData = /** @type {unknown} */ (event.data);
            const data = /** @type {{type?: unknown, error?: unknown}} */ (rawData);
            if (data?.type !== 'ready' && data?.type !== 'initialization-error') { return; }
            cleanup();
            if (data.type === 'ready') {
                resolve();
            } else {
                reject(new Error(typeof data.error === 'string' ? data.error : 'Compression worker initialization failed'));
            }
        };
        /**
         * @param {ErrorEvent} event
         */
        const onError = (event) => {
            cleanup();
            reject(new Error(event.message || 'Compression worker initialization failed'));
        };
        const onMessageError = () => {
            cleanup();
            reject(new Error('Compression worker initialization returned an invalid message'));
        };
        const onAbort = () => {
            cleanup();
            reject(new Error('Compression worker initialization was cancelled'));
        };
        const cleanup = () => {
            clearTimeout(timeoutId);
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onError);
            worker.removeEventListener('messageerror', onMessageError);
            signal.removeEventListener('abort', onAbort);
        };
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
        worker.addEventListener('messageerror', onMessageError);
        signal.addEventListener('abort', onAbort, {once: true});
        if (signal.aborted) { onAbort(); }
    });
}

/**
 * @param {string} dictionaryTitle
 * @returns {string|null}
 */
export function resolveTermContentZstdDictName(dictionaryTitle) {
    const normalized = dictionaryTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (normalized.includes('jmdict') || normalized.includes('jitendex')) {
        return 'jmdict';
    }
    return null;
}

/**
 * @returns {boolean}
 */
export function isTermContentZstdInitialized() {
    return isInitialized;
}

/**
 * @param {Uint8Array} content
 * @param {string|null} dictName
 * @param {number} [compressionLevel]
 * @returns {Uint8Array}
 * @throws {Error}
 */
export function compressTermContentZstd(content, dictName, compressionLevel) {
    if (!isInitialized || cctx === null) {
        throw new Error('Term content zstd not initialized');
    }
    if (dictName === 'jmdict' && jmdictDict !== null) {
        return compressUsingDict(cctx, content, jmdictDict, compressionLevel ?? JMDICT_COMPRESSION_LEVEL);
    }
    return compressUsingDict(cctx, content, EMPTY_COMPRESSION_DICTIONARY, compressionLevel ?? GENERIC_COMPRESSION_LEVEL);
}

/**
 * @param {Uint8Array} content
 * @param {string|null} dictName
 * @param {import('dictionary-importer').ImportExperiments} [_options]
 * @returns {{bytes: Uint8Array, envelopeMs: number}}
 * @throws {Error} If Zstd is unavailable or compression fails.
 */
export function compressWrappedTermContentZstd(content, dictName, _options = {}) {
    if (!isInitialized || cctx === null) {
        throw new Error('Term content zstd not initialized');
    }
    if (dictName === 'jmdict' && jmdictDict !== null) {
        const output = requireCompressedBytes(compressUsingDictWithPrefix(
            cctx,
            content,
            jmdictDict,
            TERM_CONTENT_BLOCK_ENVELOPE_BYTES,
            JMDICT_COMPRESSION_LEVEL,
            true,
        ));
        return {bytes: output, envelopeMs: 0};
    }
    const output = requireCompressedBytes(compressUsingDictWithPrefix(
        cctx,
        content,
        EMPTY_COMPRESSION_DICTIONARY,
        TERM_CONTENT_BLOCK_ENVELOPE_BYTES,
        GENERIC_COMPRESSION_LEVEL,
        true,
    ));
    return {bytes: output, envelopeMs: 0};
}

/**
 * @param {Uint8Array} source
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {number} contentBytes
 * @param {string|null} dictName
 * @param {import('dictionary-importer').ImportExperiments} [options]
 * @returns {{bytes: Uint8Array, envelopeMs: number}}
 * @throws {Error} If the dictionary is unavailable or compression fails.
 */
export function compressWrappedTermContentZstdSpans(source, sourceOffsets, sourceLengths, contentBytes, dictName, options = {}) {
    return finishWrappedTermContentZstdSpans(
        prepareWrappedTermContentZstdSpans(source, sourceOffsets, sourceLengths, contentBytes, dictName, options),
    );
}

/**
 * Validates availability and resolves the Zstd context, dictionary, and
 * compression level for wrapped term-content span compression.
 * @param {string|null} dictName
 * @param {import('dictionary-importer').ImportExperiments} options
 * @param {number|undefined} compressionLevel
 * @returns {{context: number, dictionary: Uint8Array, level: number}}
 * @throws {Error} If the dictionary is unavailable.
 */
function resolveWrappedSpanCompressionConfig(dictName, options, compressionLevel) {
    if (!isInitialized || cctx === null || (dictName === 'jmdict' && jmdictDict === null) || (dictName !== 'jmdict' && options.experimentalGenericSpanCompression === false)) {
        throw new Error('Term content zstd dictionary is unavailable');
    }
    const level = typeof compressionLevel === 'number' && Number.isInteger(compressionLevel) ?
        compressionLevel :
        (dictName === 'jmdict' ? JMDICT_COMPRESSION_LEVEL : GENERIC_COMPRESSION_LEVEL);
    const dictionary = dictName === 'jmdict' && jmdictDict !== null ? jmdictDict : EMPTY_COMPRESSION_DICTIONARY;
    return {context: cctx, dictionary, level};
}

/**
 * Copies span bytes into retained Zstd memory so the shared parser source can
 * be released before compression completes.
 * @param {Uint8Array} source
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {number} contentBytes
 * @param {string|null} dictName
 * @param {import('dictionary-importer').ImportExperiments} [options]
 * @param {number} [compressionLevel]
 * @returns {ReturnType<typeof prepareSpanCompression>}
 * @throws {Error} If the dictionary is unavailable or a span is invalid.
 */
export function prepareWrappedTermContentZstdSpans(source, sourceOffsets, sourceLengths, contentBytes, dictName, options = {}, compressionLevel = void 0) {
    const {context, dictionary, level} = resolveWrappedSpanCompressionConfig(dictName, options, compressionLevel);
    return prepareSpanCompression(
        context,
        source,
        sourceOffsets,
        sourceLengths,
        contentBytes,
        dictionary,
        TERM_CONTENT_BLOCK_ENVELOPE_BYTES,
        level,
        true,
    );
}

/**
 * Copies multiple blocks of span bytes into retained Zstd memory in one pass.
 * @param {Uint8Array} source
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {Uint32Array} blockLengths
 * @param {string|null} dictName
 * @param {import('dictionary-importer').ImportExperiments} [options]
 * @param {number} [compressionLevel]
 * @returns {ReturnType<typeof prepareBatchSpanCompression>}
 * @throws {Error} If the dictionary is unavailable or a span is invalid.
 */
export function prepareWrappedTermContentZstdSpansBatch(source, sourceOffsets, sourceLengths, blockLengths, dictName, options = {}, compressionLevel = void 0) {
    const {context, dictionary, level} = resolveWrappedSpanCompressionConfig(dictName, options, compressionLevel);
    return prepareBatchSpanCompression(
        context,
        source,
        sourceOffsets,
        sourceLengths,
        blockLengths,
        dictionary,
        TERM_CONTENT_BLOCK_ENVELOPE_BYTES,
        level,
        true,
    );
}

/**
 * Compresses multiple raw (unwrapped, dictless) spans in a single WASM batch
 * call, avoiding per-bucket JS-to-WASM round trips and slice allocations.
 * @param {Uint8Array} source
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {Uint32Array} blockLengths
 * @param {number} compressionLevel
 * @returns {{bytes: Uint8Array, blockCompressedLengths: Uint32Array}}
 * @throws {Error} If Zstd is uninitialized or compression fails.
 */
export function compressTermContentZstdSpansBatch(source, sourceOffsets, sourceLengths, blockLengths, compressionLevel) {
    if (!isInitialized || cctx === null) {
        throw new Error('Term content zstd not initialized');
    }
    const prepared = prepareBatchSpanCompression(
        cctx,
        source,
        sourceOffsets,
        sourceLengths,
        blockLengths,
        EMPTY_COMPRESSION_DICTIONARY,
        0,
        compressionLevel,
        false,
    );
    const rawResult = /** @type {{bytes: Uint8Array, blockCompressedLengths: Uint32Array}} */ (
        finishPreparedBatchSpanCompression(prepared)
    );
    const bytes = requireCompressedBytes(rawResult.bytes);
    const blockCompressedLengths = rawResult.blockCompressedLengths;
    if (!(blockCompressedLengths instanceof Uint32Array)) {
        throw new TypeError('Invalid Zstd batch block lengths output');
    }
    return {bytes, blockCompressedLengths};
}

/**
 * @param {ReturnType<typeof prepareSpanCompression>} prepared
 * @returns {{bytes: Uint8Array, envelopeMs: number}}
 */
export function finishWrappedTermContentZstdSpans(prepared) {
    const output = requireCompressedBytes(finishPreparedSpanCompression(prepared));
    return {bytes: output, envelopeMs: 0};
}

/**
 * @param {ReturnType<typeof prepareBatchSpanCompression>} prepared
 * @returns {{bytes: Uint8Array, blockCompressedLengths: Uint32Array, envelopeMs: number}}
 * @throws {TypeError} If the native output buffer or block lengths array is invalid.
 */
export function finishWrappedTermContentZstdSpansBatch(prepared) {
    const rawResult = /** @type {{bytes: Uint8Array, blockCompressedLengths: Uint32Array}} */ (
        finishPreparedBatchSpanCompression(prepared)
    );
    const bytes = requireCompressedBytes(rawResult.bytes);
    const blockCompressedLengths = rawResult.blockCompressedLengths;
    if (!(blockCompressedLengths instanceof Uint32Array)) {
        throw new TypeError('Invalid Zstd batch block lengths output');
    }
    return {bytes, blockCompressedLengths, envelopeMs: 0};
}

/**
 * @param {Uint8Array} content
 * @param {string|null} dictName
 * @param {{defaultHeapSize?: number, maxOutputSize?: number, codecSource?: 'immutable-layout'}} [options]
 * @returns {Uint8Array}
 * @throws {Error}
 */
export function decompressTermContentZstd(content, dictName, options = {}) {
    if (!isInitialized) {
        throw new Error('Term content zstd not initialized');
    }
    /* eslint-disable @stylistic/semi */
    if (dctx === null) {
        const context = Number(createDCtx())
        if (context === 0) {
            throw new Error('Failed to create zstd decompression context')
        }
        dctx = context
    }
    // A record selector remains opaque even if its text equals a registered
    // codec ID. Only the resolved immutable layout may choose that dictionary.
    const codecId = options.codecSource === 'immutable-layout' ? dictName : getLegacyTermContentZstdCodecId(dictName)
    const dictionary = codecId === 'jmdict' ?
jmdictDict :
        (codecId === null ? null : getTrainedDictionary(codecId))
    // A null dictionary clears any preceding dictionary in the shared context.
    return decompressUsingDict(dctx, content, dictionary, options)
    /* eslint-enable @stylistic/semi */
}

Reflect.set(decompressTermContentZstd, 'supportsEnvelopedDecode', true);

/**
 * Verifies the MBC2 checksum envelope and decompresses the enclosed Zstd frame
 * in a single WASM copy without hashing the payload in JavaScript.
 * @param {Uint8Array} storedBlock
 * @param {string|null} dictName
 * @param {{defaultHeapSize?: number, maxOutputSize?: number, codecSource?: 'immutable-layout'}} [options]
 * @returns {Uint8Array}
 * @throws {Error}
 */
export function decompressEnvelopedTermContentZstd(storedBlock, dictName, options = {}) {
    return decompressTermContentZstd(storedBlock, dictName, /** @type {Parameters<typeof decompressTermContentZstd>[2] & {verifyEnvelope?: boolean}} */ ({
        ...options,
        verifyEnvelope: true,
    }));
}

const DECODE_WORKER_COUNT = Math.min(
    7,
    Math.max(
        1,
        (typeof globalThis.navigator?.hardwareConcurrency === 'number' && globalThis.navigator.hardwareConcurrency > 0 ?
            Math.trunc(globalThis.navigator.hardwareConcurrency) :
            4) - 1,
    ),
);
/** @type {Array<{worker: Worker, ready: boolean, inFlightBytes: number, nextId: number, pending: Map<number, {resolve: (bytes: unknown) => void, reject: (error: Error) => void, workBytes: number, batchSize?: number}>}>} */
const decodeWorkers = [];
let decodeWorkersInitStarted = false;
let decodeWorkerRoundRobin = 0;

/**
 * Reconstructs a thrown error from a decode worker response, preserving
 * envelope checksum metadata so integrity reporting stays identical.
 * @param {Record<string, unknown>} data
 * @returns {Error}
 */
function createDecodeWorkerError(data) {
    const message = typeof data.error === 'string' ? data.error : 'Zstd decode worker failed';
    const error = data.errorName === 'RangeError' ? new RangeError(message) : new Error(message);
    if (typeof data.envelopeError === 'string') {
        Reflect.set(error, 'envelopeError', data.envelopeError);
        if (data.envelopeError === 'checksum-mismatch') {
            Reflect.set(error, 'expectedHash1', data.expectedHash1);
            Reflect.set(error, 'expectedHash2', data.expectedHash2);
            Reflect.set(error, 'actualHash1', data.actualHash1);
            Reflect.set(error, 'actualHash2', data.actualHash2);
        }
    }
    return error;
}

/**
 * Lazily spawns up to 3 lightweight Zstd-only decode workers reusing the
 * already-compiled WebAssembly.Module so multi-block first lookups can decode
 * cold blocks in parallel with zero import-time overhead.
 */
export function prewarmTermContentDecodeWorkers() {
    if (
        decodeWorkersInitStarted ||
        !isInitialized ||
        compiledModule === null ||
        jmdictDict === null ||
        typeof Worker !== 'function' ||
        Reflect.get(globalThis, '__manabitanTermContentCompressionWorker') === true ||
        Reflect.get(globalThis, '__manabitanTermBankParserWorker') === true
    ) {
        return;
    }
    decodeWorkersInitStarted = true;
    const workerUrl = new URL('zstd-term-content-compression-worker.js', import.meta.url);
    const dictCopy = new Uint8Array(jmdictDict);
    for (let i = 0; i < DECODE_WORKER_COUNT; ++i) {
        /** @type {Worker} */
        let worker;
        try {
            worker = new Worker(workerUrl, {type: 'module'});
        } catch (_) {
            break;
        }
        const entry = {
            worker,
            ready: false,
            inFlightBytes: 0,
            nextId: 1,
            /** @type {Map<number, {resolve: (bytes: unknown) => void, reject: (error: Error) => void, workBytes: number, batchSize?: number}>} */
            pending: new Map(),
        };
        let disposed = false;
        const failAll = (/** @type {Error} */ error) => {
            entry.ready = false;
            entry.inFlightBytes = 0;
            const pending = [...entry.pending.values()];
            entry.pending.clear();
            for (const item of pending) { item.reject(error); }
        };
        /**
         * @param {MessageEvent<unknown>} event
         */
        const onMessage = (event) => {
            const rawData = /** @type {unknown} */ (event.data);
            const data = /** @type {Record<string, unknown>|null} */ (rawData);
            if (data === null || typeof data !== 'object') { return; }
            if (data.type === 'ready') {
                if (!disposed) {
                    entry.ready = true;
                }
                return;
            }
            if (data.type === 'initialization-error') {
                disposeWorker(new Error(typeof data.error === 'string' ? data.error : 'Decode worker init failed'));
                return;
            }
            const id = typeof data.id === 'number' ? data.id : -1;
            const waiter = entry.pending.get(id);
            if (typeof waiter === 'undefined') { return; }
            entry.pending.delete(id);
            entry.inFlightBytes = Math.max(0, entry.inFlightBytes - waiter.workBytes);
            if (typeof waiter.batchSize === 'number') {
                if (Array.isArray(data.results) && data.results.length === waiter.batchSize) {
                    const rawItems = /** @type {unknown[]} */ (data.results);
                    /** @type {Array<PromiseSettledResult<Uint8Array>>} */
                    const batchResults = new Array(rawItems.length);
                    for (let r = 0; r < rawItems.length; ++r) {
                        const item = /** @type {Record<string, unknown>|null} */ (rawItems[r]);
                        batchResults[r] = item !== null && typeof item === 'object' && item.decoded instanceof ArrayBuffer ?
                            {status: 'fulfilled', value: new Uint8Array(item.decoded)} :
                            {status: 'rejected', reason: createDecodeWorkerError(item ?? {})};
                    }
                    waiter.resolve(batchResults);
                } else {
                    waiter.reject(createDecodeWorkerError(data));
                }
            } else if (data.decoded instanceof ArrayBuffer) {
                waiter.resolve(new Uint8Array(data.decoded));
            } else {
                waiter.reject(createDecodeWorkerError(data));
            }
        };
        /**
         * @param {ErrorEvent} event
         */
        const onError = (event) => {
            disposeWorker(new Error(event.message || 'Zstd decode worker crashed'));
        };
        const onMessageError = () => {
            disposeWorker(new Error('Zstd decode worker message decoding failed'));
        };
        /**
         * @param {Error} error
         */
        const disposeWorker = (error) => {
            if (disposed) { return; }
            disposed = true;
            failAll(error);
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onError);
            worker.removeEventListener('messageerror', onMessageError);
            const index = decodeWorkers.indexOf(entry);
            if (index >= 0) {
                decodeWorkers.splice(index, 1);
            }
            worker.terminate();
        };
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
        worker.addEventListener('messageerror', onMessageError);
        try {
            worker.postMessage({
                type: 'initialize',
                role: 'decode',
                module: compiledModule,
                dictionary: new Uint8Array(dictCopy),
            });
        } catch (error) {
            disposeWorker(error instanceof Error ? error : new Error(`${error}`));
            continue;
        }
        decodeWorkers.push(entry);
    }
}

/**
 * Picks the ready decode worker with the fewest queued in-flight bytes, using
 * round-robin as a tie-breaker so heavy blocks do not pile onto one worker.
 * @template {{inFlightBytes: number}} T
 * @param {T[]} readyWorkers
 * @returns {T}
 */
function pickLeastLoadedDecodeWorker(readyWorkers) {
    const len = readyWorkers.length;
    const start = decodeWorkerRoundRobin++ % len;
    let best = readyWorkers[start];
    let bestBytes = best.inFlightBytes;
    for (let k = 1; k < len; ++k) {
        const candidate = readyWorkers[(start + k) % len];
        if (candidate.inFlightBytes < bestBytes) {
            best = candidate;
            bestBytes = candidate.inFlightBytes;
        }
    }
    return best;
}

/**
 * @returns {number}
 */
export function getReadyTermContentDecodeWorkerCount() {
    let count = 0;
    for (let i = 0; i < decodeWorkers.length; ++i) {
        if (decodeWorkers[i].ready) { ++count; }
    }
    return count;
}

/**
 * With one worker, leaving every large frame on that worker serializes most
 * of the decode. Take up to half the work locally, bounded to avoid blocking
 * the caller on unusually large frames. Keep the smallest for wider pools.
 * @param {number[]} sizes
 * @param {number} readyWorkerCount
 * @returns {number}
 */
export function selectLocalDecodeIndex(sizes, readyWorkerCount) {
    let smallest = 0;
    let total = 0;
    for (let i = 0; i < sizes.length; ++i) {
        total += sizes[i];
        if (sizes[i] < sizes[smallest]) { smallest = i; }
    }
    if (readyWorkerCount !== 1 || sizes.length < 3) { return smallest; }
    const limit = Math.min(total / 2, 2 * 1024 * 1024);
    let local = smallest;
    for (let i = 0; i < sizes.length; ++i) {
        if (sizes[i] <= limit && sizes[i] > sizes[local]) { local = i; }
    }
    return local;
}

/**
 * Balances multi-block cold decodes across the calling thread and a single
 * decode worker using Longest Processing Time (LPT) partitioning, capped at
 * 2 MiB per local frame so unusually large blocks stay off the caller.
 * Wider pools keep only the smallest block locally.
 * @param {number[]} sizes
 * @param {number} readyWorkerCount
 * @returns {Set<number>}
 */
export function selectLocalDecodeIndices(sizes, readyWorkerCount) {
    if (sizes.length === 0) { return new Set(); }
    if (readyWorkerCount !== 1 || sizes.length < 3) {
        return new Set([selectLocalDecodeIndex(sizes, readyWorkerCount)]);
    }
    const order = sizes.map((_, i) => i).sort((a, b) => sizes[b] - sizes[a]);
    let workerLoad = 0;
    let localLoad = 0;
    /** @type {Set<number>} */
    const local = new Set();
    const maxLocalSingleFrame = 2 * 1024 * 1024;
    for (const i of order) {
        if (localLoad < workerLoad && sizes[i] <= maxLocalSingleFrame) {
            local.add(i);
            localLoad += sizes[i];
        } else {
            workerLoad += sizes[i];
        }
    }
    if (local.size === 0) {
        local.add(selectLocalDecodeIndex(sizes, 1));
    }
    return local;
}

/**
 * Assigns decode jobs to `1 + readyWorkerCount` lanes (lane 0 = local thread,
 * lanes 1..readyWorkerCount = ready workers) via Longest-Processing-Time greedy
 * load balancing so 2-core runners split 4 blocks 2-vs-2 instead of 1-vs-3.
 * @param {number[]} sizes
 * @param {number} readyWorkerCount
 * @returns {number[][]}
 */
export function assignLptDecodeLanes(sizes, readyWorkerCount) {
    const laneCount = 1 + Math.max(0, readyWorkerCount);
    /** @type {number[][]} */
    const lanes = Array.from({length: laneCount}, () => []);
    if (sizes.length === 0) { return lanes; }
    if (laneCount === 1) {
        for (let i = 0; i < sizes.length; ++i) { lanes[0].push(i); }
        return lanes;
    }
    const order = sizes.map((_, i) => i).sort((a, b) => sizes[b] - sizes[a]);
    /** @type {number[]} */
    const load = Array.from({length: laneCount}, () => 0);
    for (const idx of order) {
        let bestLane = 0;
        let bestLoad = load[0];
        for (let l = 1; l < laneCount; ++l) {
            if (load[l] < bestLoad) {
                bestLane = l;
                bestLoad = load[l];
            }
        }
        lanes[bestLane].push(idx);
        load[bestLane] += Math.max(1, sizes[idx]);
    }
    // Place the lightest non-empty lane on lane 0 (calling thread) and break
    // load ties by smaller max-item size, then lower index.
    let bestLocal = -1;
    let bestLocalLoad = Infinity;
    let bestLocalMax = Infinity;
    for (let l = 0; l < laneCount; ++l) {
        if (lanes[l].length === 0) { continue; }
        let laneMax = 0;
        for (let k = 0; k < lanes[l].length; ++k) {
            const sz = Math.max(1, sizes[lanes[l][k]]);
            if (sz > laneMax) { laneMax = sz; }
        }
        if (
            bestLocal < 0 ||
            load[l] < bestLocalLoad ||
            (load[l] === bestLocalLoad && laneMax < bestLocalMax)
        ) {
            bestLocal = l;
            bestLocalLoad = load[l];
            bestLocalMax = laneMax;
        }
    }
    if (bestLocal > 0) {
        const tmpLane = lanes[0];
        lanes[0] = lanes[bestLocal];
        lanes[bestLocal] = tmpLane;
        const tmpLoad = load[0];
        load[0] = load[bestLocal];
        load[bestLocal] = tmpLoad;
    }
    return lanes;
}

/**
 * Decode jobs in parallel across the calling thread and ready decode workers
 * using `selectLocalDecodeIndices` for local selection and a single LPT-balanced
 * `decompressBatch` postMessage per worker.
 * @param {Array<{content: Uint8Array, dictName: string|null, verifyEnvelope: boolean, defaultHeapSize?: number, maxOutputSize?: number, codecSource?: 'immutable-layout', transfer?: boolean}>} requests
 * @returns {Promise<Array<PromiseSettledResult<Uint8Array>>>}
 */
export async function decompressTermContentZstdBatchParallel(requests) {
    const count = requests.length;
    if (count === 0) { return []; }
    const readyWorkers = decodeWorkers.filter((w) => w.ready);
    if (count < 2 || readyWorkers.length === 0) {
        /** @type {Array<PromiseSettledResult<Uint8Array>>} */
        const localResults = new Array(count);
        for (let i = 0; i < count; ++i) {
            const req = requests[i];
            try {
                const opts = {
                    ...(typeof req.defaultHeapSize === 'number' ? {defaultHeapSize: req.defaultHeapSize} : {}),
                    ...(typeof req.maxOutputSize === 'number' ? {maxOutputSize: req.maxOutputSize} : {}),
                    ...(req.codecSource === 'immutable-layout' ? {codecSource: /** @type {'immutable-layout'} */ ('immutable-layout')} : {}),
                };
                const value = req.verifyEnvelope ?
                    decompressEnvelopedTermContentZstd(req.content, req.dictName, opts) :
                    decompressTermContentZstd(req.content, req.dictName, opts);
                localResults[i] = {status: 'fulfilled', value};
            } catch (error) {
                localResults[i] = {status: 'rejected', reason: error};
            }
        }
        return localResults;
    }
    const sizes = requests.map((req) => req.defaultHeapSize ?? req.maxOutputSize ?? (req.content.byteLength * 3));
    const localIndices = selectLocalDecodeIndices(sizes, readyWorkers.length);
    /** @type {number[]} */
    const remoteIndices = [];
    /** @type {number[]} */
    const localOrder = [];
    for (let i = 0; i < count; ++i) {
        if (localIndices.has(i)) {
            localOrder.push(i);
        } else {
            remoteIndices.push(i);
        }
    }
    remoteIndices.sort((a, b) => sizes[b] - sizes[a]);
    localOrder.sort((a, b) => sizes[b] - sizes[a]);
    /** @type {number[][]} */
    const workerBins = Array.from({length: readyWorkers.length}, () => []);
    /** @type {number[]} */
    const workerLoads = readyWorkers.map((w) => w.inFlightBytes);
    for (const idx of remoteIndices) {
        let best = 0;
        for (let w = 1; w < workerLoads.length; ++w) {
            if (workerLoads[w] < workerLoads[best]) { best = w; }
        }
        workerBins[best].push(idx);
        workerLoads[best] += Math.max(1, sizes[idx]);
    }
    /** @type {Array<{indices: number[], promise: Promise<Array<PromiseSettledResult<Uint8Array>>>}>} */
    const remoteBatches = [];
    // A transfer detaches every view, including aliases on the caller and
    // in other worker batches. Copy only the frames with shared ownership.
    const seenBuffers = new Set();
    const sharedBuffers = new Set();
    for (const {content} of requests) {
        if (seenBuffers.has(content.buffer)) { sharedBuffers.add(content.buffer); }
        seenBuffers.add(content.buffer);
    }
    for (let w = 0; w < workerBins.length; ++w) {
        const indices = workerBins[w];
        if (indices.length === 0) { continue; }
        const workerEntry = readyWorkers[w];
        const id = workerEntry.nextId++;
        let workBytes = 0;
        /** @type {Array<Record<string, unknown>>} */
        const items = new Array(indices.length);
        /** @type {Transferable[]} */
        const transfer = [];
        for (let k = 0; k < indices.length; ++k) {
            const req = requests[indices[k]];
            workBytes += sizes[indices[k]];
            const canTransferDirect = (
                req.transfer === true &&
                !sharedBuffers.has(req.content.buffer) &&
                req.content.buffer instanceof ArrayBuffer &&
                req.content.byteOffset === 0 &&
                req.content.byteLength === req.content.buffer.byteLength
            );
            const owned = canTransferDirect ? req.content : new Uint8Array(req.content);
            transfer.push(owned.buffer);
            items[k] = {
                content: owned,
                dictName: req.dictName,
                verifyEnvelope: req.verifyEnvelope,
                defaultHeapSize: req.defaultHeapSize,
                maxOutputSize: req.maxOutputSize,
                codecSource: req.codecSource,
            };
        }
        /** @type {Promise<Array<PromiseSettledResult<Uint8Array>>>} */
        const promise = new Promise((resolve) => {
            workerEntry.pending.set(id, {
                workBytes,
                batchSize: indices.length,
                resolve: (value) => resolve(/** @type {Array<PromiseSettledResult<Uint8Array>>} */ (value)),
                reject: (reason) => resolve(indices.map(() => ({status: /** @type {const} */ ('rejected'), reason}))),
            });
            workerEntry.inFlightBytes += workBytes;
            try {
                workerEntry.worker.postMessage({id, type: 'decompressBatch', items}, transfer);
            } catch (error) {
                workerEntry.pending.delete(id);
                workerEntry.inFlightBytes = Math.max(0, workerEntry.inFlightBytes - workBytes);
                const reason = error instanceof Error ? error : new Error(`${error}`);
                resolve(indices.map(() => ({status: /** @type {const} */ ('rejected'), reason})));
            }
        });
        remoteBatches.push({indices, promise});
    }
    /** @type {Array<PromiseSettledResult<Uint8Array>>} */
    const results = new Array(count);
    for (const localIndex of localOrder) {
        const reqLocal = requests[localIndex];
        try {
            const optsLocal = {
                ...(typeof reqLocal.defaultHeapSize === 'number' ? {defaultHeapSize: reqLocal.defaultHeapSize} : {}),
                ...(typeof reqLocal.maxOutputSize === 'number' ? {maxOutputSize: reqLocal.maxOutputSize} : {}),
                ...(reqLocal.codecSource === 'immutable-layout' ? {codecSource: /** @type {'immutable-layout'} */ ('immutable-layout')} : {}),
            };
            const value = reqLocal.verifyEnvelope ?
                decompressEnvelopedTermContentZstd(reqLocal.content, reqLocal.dictName, optsLocal) :
                decompressTermContentZstd(reqLocal.content, reqLocal.dictName, optsLocal);
            results[localIndex] = {status: 'fulfilled', value};
        } catch (error) {
            results[localIndex] = {status: 'rejected', reason: error};
        }
    }
    const settledBatches = await Promise.all(remoteBatches.map((b) => b.promise));
    for (let b = 0; b < remoteBatches.length; ++b) {
        const {indices} = remoteBatches[b];
        const batchRes = settledBatches[b];
        for (let k = 0; k < indices.length; ++k) {
            results[indices[k]] = batchRes[k];
        }
    }
    return results;
}

/**
 * Dispatches a single Zstd decode request immediately to the next ready decode
 * worker so pipelined OPFS reads overlap decompression instead of waiting for
 * the slowest read. Returns `null` if no decode worker is ready.
 * @param {{content: Uint8Array, dictName: string|null, verifyEnvelope: boolean, defaultHeapSize?: number, maxOutputSize?: number, codecSource?: 'immutable-layout', transfer?: boolean}} req
 * @returns {Promise<PromiseSettledResult<Uint8Array>>|null}
 */
export function dispatchTermContentZstdDecodeWorker(req) {
    const readyWorkers = decodeWorkers.filter((w) => w.ready);
    if (readyWorkers.length === 0) { return null; }
    const workBytes = req.defaultHeapSize ?? req.maxOutputSize ?? (req.content.byteLength * 3);
    const workerEntry = pickLeastLoadedDecodeWorker(readyWorkers);
    const id = workerEntry.nextId++;
    const canTransferDirect = (
        req.transfer === true &&
        req.content.buffer instanceof ArrayBuffer &&
        req.content.byteOffset === 0 &&
        req.content.byteLength === req.content.buffer.byteLength
    );
    const owned = canTransferDirect ? req.content : new Uint8Array(req.content);
    return new Promise((resolve) => {
        workerEntry.pending.set(id, {
            workBytes,
            resolve: (value) => resolve({status: 'fulfilled', value: /** @type {Uint8Array} */ (value)}),
            reject: (reason) => resolve({status: 'rejected', reason}),
        });
        workerEntry.inFlightBytes += workBytes;
        try {
            workerEntry.worker.postMessage({
                id,
                type: 'decompress',
                content: owned,
                dictName: req.dictName,
                verifyEnvelope: req.verifyEnvelope,
                defaultHeapSize: req.defaultHeapSize,
                maxOutputSize: req.maxOutputSize,
                codecSource: req.codecSource,
            }, [owned.buffer]);
        } catch (error) {
            workerEntry.pending.delete(id);
            workerEntry.inFlightBytes = Math.max(0, workerEntry.inFlightBytes - workBytes);
            resolve({status: 'rejected', reason: error instanceof Error ? error : new Error(`${error}`)});
        }
    });
}

/**
 * @param {unknown} error
 */
export function logTermContentZstdError(error) {
    log.error(error);
}
