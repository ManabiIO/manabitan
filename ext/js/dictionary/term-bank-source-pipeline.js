/*
 * Copyright (C) 2026  Yomitan Authors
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

import {deferPromise} from '../core/utilities.js';
import {DictionarySourceIntegrityError} from './dictionary-source-integrity-error.js';
import {RAW_ZIP_BATCH_MAX_FILES} from './term-bank-source-limits.js';

const SOURCE_TERM_BANK_BATCH_MAX_FILES = 80;
const SOURCE_TERM_BANK_BATCH_MAX_BYTES = 192 * 1024 * 1024;
const SOURCE_TERM_BANK_LOW_MEMORY_BATCH_MAX_BYTES = 64 * 1024 * 1024;
const SOURCE_TERM_BANK_PREFETCH_MAX_BYTES = 96 * 1024 * 1024;
const SOURCE_TERM_BANK_LOW_MEMORY_PREFETCH_MAX_BYTES = 24 * 1024 * 1024;
const SOURCE_TERM_BANK_UNKNOWN_SIZE_PREFETCH_MAX_FILES = 8;
const SOURCE_READ_CANCELLATION_POLL_MS = 25;
const ZIP_LOCAL_FILE_HEADER_LENGTH = 30;
const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES = 128 * 1024 * 1024;
const CHUNKED_ARCHIVE_MIN_BYTES = 8 * 1024 * 1024;
const CHUNKED_ARCHIVE_SLICE_BYTES = 4 * 1024 * 1024;
const CHUNKED_ARCHIVE_HIGH_CAPABILITY_PREFETCH_CONCURRENCY = 8;
const CHUNKED_ARCHIVE_LOW_CAPABILITY_PREFETCH_CONCURRENCY = 2;

export const RAW_ZIP_BATCH_MAX_RANGE_BYTES = 16 * 1024 * 1024;

const RAW_ZIP_BATCH_MAX_GAP_BYTES = 256 * 1024;
const ORDERED_TERM_WINDOW_MAX_FILES = 96;
// Eight concurrent windows are capped at nine MiB each on high-core hosts (2 on low-capability hosts).
const ORDERED_TERM_WINDOW_MAX_BYTES = 9 * 1024 * 1024;
const ORDERED_TERM_WINDOW_MIN_ARCHIVE_BYTES = 64 * 1024 * 1024;
const ORDERED_TERM_WINDOW_HIGH_CAPABILITY_MAX_IN_FLIGHT = 8;
const ORDERED_TERM_WINDOW_LOW_CAPABILITY_MAX_IN_FLIGHT = 2;
const WORKER_DIRECT_BLOB_MIN_ARCHIVE_BYTES = 64 * 1024 * 1024;
const WORKER_DIRECT_BLOB_MIN_AVG_BANK_BYTES = 512 * 1024;
const WORKER_DIRECT_BLOB_MIN_TOTAL_COMPRESSED_BYTES = 16 * 1024 * 1024;
const WORKER_DIRECT_BLOB_MIN_COALESCED_AVG_BANK_BYTES = 64 * 1024;

/** @returns {boolean} */
function isLowCapabilityHost() {
    const nav = /** @type {{hardwareConcurrency?: unknown, deviceMemory?: unknown}|undefined} */ (globalThis.navigator);
    return (
        (typeof nav?.hardwareConcurrency === 'number' && nav.hardwareConcurrency <= 2) ||
        (typeof nav?.deviceMemory === 'number' && nav.deviceMemory <= 4)
    );
}

export {RAW_ZIP_BATCH_MAX_FILES} from './term-bank-source-limits.js';

export const RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

/** @typedef {import('@zip.js/zip.js').Entry|{filename: string}} TermBankSourceFile */
/** @typedef {{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename: string}} CompressedTermBankSource */
/** @typedef {{offset: number, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename: string, rawFilename: Uint8Array|null}} DirectTermBankBlobEntry */
/** @typedef {{archive: Blob, entries: DirectTermBankBlobEntry[]}} DirectTermBankBlobSource */

/**
 * Returns true when `value` is a native, unpatched Blob/File safe for
 * structured-cloned worker-direct range reads.
 * @param {unknown} value
 * @returns {value is Blob}
 */
export function isNativeReadableBlob(value) {
    return (
        value instanceof Blob &&
        (
            Object.getPrototypeOf(value) === Blob.prototype ||
            (typeof File === 'function' && Object.getPrototypeOf(value) === File.prototype)
        ) &&
        !Object.hasOwn(value, 'arrayBuffer') &&
        !Object.hasOwn(value, 'slice') &&
        !Object.hasOwn(value, 'size') &&
        Number.isSafeInteger(value.size) &&
        value.size >= ZIP_LOCAL_FILE_HEADER_LENGTH
    );
}

/** @typedef {{promises: Promise<Uint8Array>[], estimatedByteLengths: number[], readAll: () => Promise<Uint8Array[]>}} DeferredTermBankSourceBatch */
/** @typedef {{bytes: Uint8Array, shared: boolean}} ZipRangeRead */
/** @typedef {{offset: number, length: number, signal: AbortSignal, resolve: (range: ZipRangeRead) => void, reject: (error: unknown) => void}} PendingZipRangeRead */

/** @type {WeakMap<object, {reader: RawZipPayloadReader, offset: number, bytes: Uint8Array}>} */
const packedMediaWindows = new WeakMap();

/** Reads validated raw payloads directly from the already-owned source ZIP. */
export class RawZipPayloadReader {
    /** @param {ArrayBuffer|Blob} archiveContent */
    constructor(archiveContent) {
        if (!RawZipPayloadReader.supportsArchive(archiveContent)) {
            throw new RangeError('Raw ZIP archive size is invalid');
        }
        /** @type {ArrayBuffer|Blob} */
        this._archiveContent = archiveContent;
        /** @type {Promise<Uint8Array>|null} */
        this._archiveBytesPromise = null;
        /** @type {Array<Promise<Uint8Array>|null>|null} */
        this._chunkedArchiveSlices = null;
        /** @type {Array<Uint8Array|null>|null} */
        this._chunkedArchiveResolved = null;
        /** @type {number} */
        this._chunkedArchiveNextPrefetch = 0;
        /** @type {number} */
        this._chunkedArchiveActivePrefetches = 0;
        /** @type {number} */
        this._chunkedArchiveMaxPrefetch = CHUNKED_ARCHIVE_HIGH_CAPABILITY_PREFETCH_CONCURRENCY;
        /** @type {boolean} */
        this._chunkedArchivePrefetchStopped = false;
        /** @type {Map<TermBankSourceFile, {offset: number, compressedSize: number, filenameBytes: number}>|null} */
        this._orderedTermZipWindows = null;
        /** @type {number} */
        this._orderedTermZipPhysicalReads = 0;
        /** @type {Array<() => void>} */
        this._orderedTermZipPhysicalWaiters = [];
        /** @type {[PendingZipRangeRead[], PendingZipRangeRead[]]} */
        this._pendingRangeReads = [[], []];
        /** @type {number} */
        this._coalescedLogicalRangeReads = 0;
        /** @type {number} */
        this._coalescedPhysicalRangeReads = 0;
        /** @type {Array<{startOffset: number, length: number, remaining: number, promise: Promise<Uint8Array>|null, started: boolean, physicalSettled: boolean, released: boolean, suppressPump: boolean}>|null} */
        this._contiguousTermWindows = null;
        /** @type {Map<TermBankSourceFile, {windowIndex: number, offset: number, compressedSize: number, filenameBytes: number, consumed: boolean}>|null} */
        this._contiguousTermWindowsByFile = null;
        /** @type {number} */
        this._contiguousTermWindowMaxPrefetch = 2;
        /** @type {number} */
        this._contiguousTermWindowActiveCount = 0;
        /** @type {number} */
        this._contiguousTermWindowNextStart = 0;
        /** @type {number} */
        this._observedLocalExtraBytes = 0;
    }

    /**
     * @param {ArrayBuffer|Blob} archiveContent
     * @returns {boolean}
     */
    static supportsArchive(archiveContent) {
        const size = archiveContent instanceof Blob ? archiveContent.size : archiveContent.byteLength;
        return Number.isSafeInteger(size) && size >= ZIP_LOCAL_FILE_HEADER_LENGTH &&
        (archiveContent instanceof Blob || size <= RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES);
    }

    /**
     * Reports whether this reader owns the supplied archive instance.
     * @param {ArrayBuffer|Blob} archiveContent
     * @returns {boolean}
     */
    matchesArchive(archiveContent) {
        return this._archiveContent === archiveContent;
    }

    /** @returns {boolean} */
    supportsBatchReads() {
        return this.supportsCachedBatchReads() || (
            this._archiveContent instanceof Blob &&
            this._archiveContent.size > RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES
        );
    }

    /**
     * Automatic media batching must not materialize a previously unread Blob.
     * Owned buffers and the small archive cache populated by term reads are free
     * to reuse; large Blobs retain their existing ranged-read/prefetch policy.
     * @returns {boolean}
     */
    supportsCachedBatchReads() {
        if (!(this._archiveContent instanceof Blob)) { return true; }
        return this._archiveContent.size <= RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES && (
            this._archiveBytesPromise !== null ||
            this._chunkedArchiveSlices !== null
        );
    }

    /**
     * Starts caching a native small Blob archive before the first term-bank
     * read so storage setup overlaps with archive I/O. Only called once the
     * compressed term-bank fast path has already been selected.
     */
    prewarmWholeArchiveBytes() {
        const archive = this._archiveContent;
        if (
            this._chunkedArchivePrefetchStopped ||
            !(archive instanceof Blob) ||
            this._archiveBytesPromise !== null ||
            this._chunkedArchiveSlices !== null ||
            this._orderedTermZipWindows !== null ||
            archive.size > RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES ||
            (Object.getPrototypeOf(archive) !== Blob.prototype &&
            (typeof File !== 'function' || Object.getPrototypeOf(archive) !== File.prototype)) ||
            Object.hasOwn(archive, 'arrayBuffer') ||
            Object.hasOwn(archive, 'size')
        ) {
            return;
        }
        if (archive.size >= CHUNKED_ARCHIVE_MIN_BYTES && !Object.hasOwn(archive, 'slice')) {
            const nav = /** @type {{hardwareConcurrency?: unknown, deviceMemory?: unknown}|undefined} */ (globalThis.navigator);
            const lowCapability = (
                (typeof nav?.hardwareConcurrency === 'number' && nav.hardwareConcurrency <= 2) ||
                (typeof nav?.deviceMemory === 'number' && nav.deviceMemory <= 4)
            );
            const sliceCount = Math.ceil(archive.size / CHUNKED_ARCHIVE_SLICE_BYTES);
            this._chunkedArchiveSlices = new Array(sliceCount).fill(null);
            this._chunkedArchiveResolved = new Array(sliceCount).fill(null);
            this._chunkedArchiveNextPrefetch = 0;
            this._chunkedArchiveActivePrefetches = 0;
            this._chunkedArchiveMaxPrefetch = lowCapability ?
                CHUNKED_ARCHIVE_LOW_CAPABILITY_PREFETCH_CONCURRENCY :
                CHUNKED_ARCHIVE_HIGH_CAPABILITY_PREFETCH_CONCURRENCY;
            this._pumpChunkedArchivePrefetch();
            return;
        }
        void this._getArchiveBytes().catch(() => {});
    }

    /** Stops scheduling additional background archive prefetch slices. */
    stopPrefetch() {
        this._chunkedArchivePrefetchStopped = true;
    }

    /** Stops background prefetching and releases cached archive slice buffers. */
    dispose() {
        this._chunkedArchivePrefetchStopped = true;
        this._chunkedArchiveSlices = null;
        this._chunkedArchiveResolved = null;
        this._archiveBytesPromise = null;
        if (this._contiguousTermWindows !== null) {
            for (const win of this._contiguousTermWindows) {
                win.promise = null;
            }
        }
        this._contiguousTermWindows = null;
        this._contiguousTermWindowsByFile = null;
        this._contiguousTermWindowActiveCount = 0;
        this._contiguousTermWindowNextStart = 0;
    }

    /** Pumps bounded concurrent 4 MiB Blob slice reads across the archive. */
    _pumpChunkedArchivePrefetch() {
        const slices = this._chunkedArchiveSlices;
        if (this._chunkedArchivePrefetchStopped || slices === null) { return; }
        while (
            !this._chunkedArchivePrefetchStopped &&
            this._chunkedArchiveActivePrefetches < this._chunkedArchiveMaxPrefetch &&
            this._chunkedArchiveNextPrefetch < slices.length
        ) {
            const sliceIndex = this._chunkedArchiveNextPrefetch++;
            if (slices[sliceIndex] !== null) { continue; }
            ++this._chunkedArchiveActivePrefetches;
            const promise = this._ensureChunkedArchiveSlice(sliceIndex);
            void promise.then(
                () => {
                    if (this._chunkedArchiveActivePrefetches > 0) { --this._chunkedArchiveActivePrefetches; }
                    this._pumpChunkedArchivePrefetch();
                },
                () => {
                    if (this._chunkedArchiveActivePrefetches > 0) { --this._chunkedArchiveActivePrefetches; }
                    this._chunkedArchivePrefetchStopped = true;
                },
            );
        }
    }

    /**
     * @param {number} sliceIndex
     * @returns {Promise<Uint8Array>}
     */
    _ensureChunkedArchiveSlice(sliceIndex) {
        const slices = this._chunkedArchiveSlices;
        const resolved = this._chunkedArchiveResolved;
        if (slices === null || resolved === null) {
            return Promise.reject(new DictionarySourceIntegrityError('Raw ZIP archive reader has been disposed'));
        }
        if (!Number.isInteger(sliceIndex) || sliceIndex < 0 || sliceIndex >= slices.length) {
            return Promise.reject(new DictionarySourceIntegrityError('Raw ZIP archive slice index is out of bounds'));
        }
        const existingResolved = resolved[sliceIndex];
        if (existingResolved !== null) { return Promise.resolve(existingResolved); }
        const existingPromise = slices[sliceIndex];
        if (existingPromise !== null) { return existingPromise; }
        const archive = /** @type {Blob} */ (this._archiveContent);
        const start = sliceIndex * CHUNKED_ARCHIVE_SLICE_BYTES;
        const end = Math.min(archive.size, start + CHUNKED_ARCHIVE_SLICE_BYTES);
        const expectedLength = end - start;
        const promise = archive.slice(start, end).arrayBuffer().then((buffer) => {
            if (buffer.byteLength !== expectedLength) {
                throw new DictionarySourceIntegrityError('Raw ZIP archive slice read is incomplete');
            }
            const bytes = new Uint8Array(buffer);
            resolved[sliceIndex] = bytes;
            return bytes;
        }, (error) => {
            if (slices[sliceIndex] === promise) { slices[sliceIndex] = null; }
            throw error;
        });
        slices[sliceIndex] = promise;
        void promise.catch(() => {});
        return promise;
    }

    /**
     * @param {number} startOffset
     * @param {number} length
     * @returns {Promise<Uint8Array>}
     */
    async _readChunkedArchiveSpan(startOffset, length) {
        const archive = /** @type {Blob} */ (this._archiveContent);
        if (
            !Number.isSafeInteger(startOffset) || startOffset < 0 ||
            !Number.isSafeInteger(length) || length < 0 ||
            startOffset > archive.size || length > archive.size - startOffset
        ) {
            throw new DictionarySourceIntegrityError('Raw ZIP archive span is out of bounds');
        }
        if (length === 0) { return new Uint8Array(0); }
        const firstSlice = Math.floor(startOffset / CHUNKED_ARCHIVE_SLICE_BYTES);
        const lastSlice = Math.floor((startOffset + length - 1) / CHUNKED_ARCHIVE_SLICE_BYTES);
        if (firstSlice === lastSlice) {
            const slice = this._chunkedArchiveResolved?.[firstSlice] ?? await this._ensureChunkedArchiveSlice(firstSlice);
            const rel = startOffset - (firstSlice * CHUNKED_ARCHIVE_SLICE_BYTES);
            return slice.subarray(rel, rel + length);
        }
        /** @type {Promise<Uint8Array>[]} */
        const slicePromises = [];
        for (let s = firstSlice; s <= lastSlice; ++s) {
            slicePromises.push(this._ensureChunkedArchiveSlice(s));
        }
        const sliceBuffers = await Promise.all(slicePromises);
        const out = new Uint8Array(length);
        let dst = 0;
        for (let i = 0; i < sliceBuffers.length; ++i) {
            const sliceIndex = firstSlice + i;
            const sliceStart = sliceIndex * CHUNKED_ARCHIVE_SLICE_BYTES;
            const copyStart = Math.max(0, startOffset - sliceStart);
            const copyLength = Math.min(sliceBuffers[i].byteLength - copyStart, length - dst);
            out.set(sliceBuffers[i].subarray(copyStart, copyStart + copyLength), dst);
            dst += copyLength;
        }
        return out;
    }

    /**
     * Certifies that central records in the actual term-loader order describe
     * almost the whole small ZIP as a contiguous stream. Local headers and CRC
     * remain authoritative for every bank. This does not start a Blob read.
     * @param {TermBankSourceFile[]} files
     * @returns {boolean}
     */
    admitOrderedTermZipWindows(files) {
        const archive = this._archiveContent;
        if (
            !(archive instanceof Blob) || this._archiveBytesPromise !== null || this._chunkedArchiveSlices !== null || this._orderedTermZipWindows !== null ||
            archive.size < ORDERED_TERM_WINDOW_MIN_ARCHIVE_BYTES || archive.size > RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES ||
            // Bound central-catalog scanning and keep each owned read below nine MiB.
            files.length === 0 || files.length > ORDERED_TERM_WINDOW_MAX_FILES ||
            (Object.getPrototypeOf(archive) !== Blob.prototype &&
            (typeof File !== 'function' || Object.getPrototypeOf(archive) !== File.prototype)) ||
            Object.hasOwn(archive, 'arrayBuffer') || Object.hasOwn(archive, 'slice') ||
            Object.hasOwn(archive, 'size')
        ) { return false; }
        const proof = new Map();
        let start = 0;
        let end = 0;
        for (const file of files) {
            const offset = /** @type {unknown} */ (Reflect.get(file, 'offset'));
            const compressedSize = /** @type {unknown} */ (Reflect.get(file, 'compressedSize'));
            const rawFilename = /** @type {unknown} */ (Reflect.get(file, 'rawFilename'));
            const flag = /** @type {unknown} */ (Reflect.get(file, 'bitFlag'));
            const hasDataDescriptor = typeof flag === 'object' && flag !== null && Reflect.get(flag, 'dataDescriptor') === true;
            if (
                typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > archive.size ||
                typeof compressedSize !== 'number' || !Number.isSafeInteger(compressedSize) || compressedSize <= 0 ||
                Reflect.get(file, 'compressionMethod') !== 8 || Reflect.get(file, 'encrypted') === true ||
                hasDataDescriptor || !(rawFilename instanceof Uint8Array) ||
                rawFilename.byteLength !== file.filename.length || rawFilename.byteLength === 0 || rawFilename.byteLength > 128 ||
                (proof.size > 0 && offset !== end) || proof.has(file)
            ) { return false; }
            for (let i = 0; i < rawFilename.length; ++i) {
                if (rawFilename[i] > 0x7f || rawFilename[i] !== file.filename.charCodeAt(i)) { return false; }
            }
            const length = ZIP_LOCAL_FILE_HEADER_LENGTH + rawFilename.byteLength + compressedSize;
            if (length > ORDERED_TERM_WINDOW_MAX_BYTES || length > archive.size - offset) { return false; }
            if (proof.size === 0) { start = offset; }
            end = offset + length;
            proof.set(file, {offset, compressedSize, filenameBytes: rawFilename.byteLength});
        }
        if (end - start < archive.size * 0.95) { return false; }
        this._orderedTermZipWindows = proof;
        return true;
    }

    /**
     * Admits strictly contiguous term banks inside a large Blob/File archive
     * (`> RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES`) to bounded 2-deep sequential
     * 8–16 MiB prefetched read windows, replacing dozens of small range reads.
     * Local headers, filenames, and CRCs are still checked for every bank.
     * @param {TermBankSourceFile[]} files
     * @returns {boolean}
     */
    admitContiguousTermBankPrefetch(files) {
        const archive = this._archiveContent;
        if (
            this._chunkedArchivePrefetchStopped ||
            !(archive instanceof Blob) ||
            this._archiveBytesPromise !== null ||
            this._chunkedArchiveSlices !== null ||
            this._orderedTermZipWindows !== null ||
            this._contiguousTermWindows !== null ||
            archive.size <= RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES ||
            files.length < 8 ||
            (Object.getPrototypeOf(archive) !== Blob.prototype &&
            (typeof File !== 'function' || Object.getPrototypeOf(archive) !== File.prototype)) ||
            Object.hasOwn(archive, 'arrayBuffer') || Object.hasOwn(archive, 'slice') ||
            Object.hasOwn(archive, 'size')
        ) {
            return false;
        }
        const lowCapability = isLowCapabilityHost();
        const maxWindowTargetBytes = lowCapability ? 4 * 1024 * 1024 : 16 * 1024 * 1024;
        // Start with a 2 MiB leading window for fast first-worker startup, then
        // scale to 8 MiB (8-deep on high-capability hosts) to keep parallel
        // parser workers fed alongside concurrent media validation.
        const getWindowTargetBytes = (/** @type {number} */ index) => (
            index === 0 ? 2 * 1024 * 1024 : maxWindowTargetBytes
        );
        /** @type {Array<{startOffset: number, length: number, remaining: number, promise: Promise<Uint8Array>|null, started: boolean, physicalSettled: boolean, released: boolean, suppressPump: boolean}>} */
        const windows = [];
        /** @type {Map<TermBankSourceFile, {windowIndex: number, offset: number, compressedSize: number, filenameBytes: number, consumed: boolean}>} */
        const byFile = new Map();
        const maxLocalExtraGapBytes = 256;
        let prevEnd = 0;
        let currentStart = 0;
        let currentLength = 0;
        let currentCount = 0;
        let sawExtraGap = false;
        let isArchiveOrdered = true;
        let prevInputOffset = -1;
        for (let i = 0; i < files.length; ++i) {
            const ao = /** @type {unknown} */ (Reflect.get(files[i], 'offset'));
            if (typeof ao === 'number' && Number.isFinite(ao)) {
                if (ao < prevInputOffset) {
                    isArchiveOrdered = false;
                    break;
                }
                prevInputOffset = ao;
            }
        }
        const orderedFiles = isArchiveOrdered ?
            files :
            [...files].sort((a, b) => {
                const ao = /** @type {unknown} */ (Reflect.get(a, 'offset'));
                const bo = /** @type {unknown} */ (Reflect.get(b, 'offset'));
                const an = typeof ao === 'number' && Number.isFinite(ao) ? ao : 0;
                const bn = typeof bo === 'number' && Number.isFinite(bo) ? bo : 0;
                return an - bn;
            });
        let totalCompressedBytes = 0;
        for (let i = 0; i < orderedFiles.length; ++i) {
            const file = orderedFiles[i];
            const offset = /** @type {unknown} */ (Reflect.get(file, 'offset'));
            const compressedSize = /** @type {unknown} */ (Reflect.get(file, 'compressedSize'));
            const compressionMethod = /** @type {unknown} */ (Reflect.get(file, 'compressionMethod'));
            const rawFilename = /** @type {unknown} */ (Reflect.get(file, 'rawFilename'));
            const flag = /** @type {unknown} */ (Reflect.get(file, 'bitFlag'));
            const hasDataDescriptor = typeof flag === 'object' && flag !== null && Reflect.get(flag, 'dataDescriptor') === true;
            if (
                typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > archive.size ||
                typeof compressedSize !== 'number' || !Number.isSafeInteger(compressedSize) || compressedSize <= 0 ||
                (compressionMethod !== 0 && compressionMethod !== 8) ||
                Reflect.get(file, 'encrypted') === true ||
                hasDataDescriptor ||
                !(rawFilename instanceof Uint8Array) ||
                rawFilename.byteLength !== file.filename.length || rawFilename.byteLength === 0 || rawFilename.byteLength > 128 ||
                (i > 0 && offset < prevEnd) ||
                byFile.has(file)
            ) {
                return false;
            }
            for (let j = 0; j < rawFilename.length; ++j) {
                if (rawFilename[j] > 0x7f || rawFilename[j] !== file.filename.charCodeAt(j)) { return false; }
            }
            const gapFromPrev = i > 0 ? offset - prevEnd : 0;
            const isGapBreak = i > 0 && gapFromPrev > maxLocalExtraGapBytes;
            if (gapFromPrev > 0 && !isGapBreak) { sawExtraGap = true; }
            const entryLength = ZIP_LOCAL_FILE_HEADER_LENGTH + rawFilename.byteLength + compressedSize;
            const currentTargetBytes = getWindowTargetBytes(windows.length);
            if (entryLength > maxWindowTargetBytes || entryLength > archive.size - offset) { return false; }
            if (currentCount > 0 && isGapBreak) {
                // Close the run without spanning an inter-run gap (e.g. embedded media).
                const tailSlack = Math.min(maxLocalExtraGapBytes, archive.size - (currentStart + currentLength));
                windows.push({startOffset: currentStart, length: currentLength + tailSlack, remaining: currentCount, promise: null, started: false, physicalSettled: false, released: false, suppressPump: false});
                currentStart = offset;
                currentLength = 0;
                currentCount = 0;
            } else if (currentCount > 0 && (offset - currentStart) + entryLength > currentTargetBytes) {
                // Include any local extra field on the final entry of the closing window up to the next entry's offset.
                windows.push({startOffset: currentStart, length: offset - currentStart, remaining: currentCount, promise: null, started: false, physicalSettled: false, released: false, suppressPump: false});
                currentStart = offset;
                currentLength = 0;
                currentCount = 0;
            } else if (currentCount === 0) {
                currentStart = offset;
            }
            const windowIndex = windows.length;
            byFile.set(file, {windowIndex, offset, compressedSize, filenameBytes: rawFilename.byteLength, consumed: false});
            currentLength = (offset - currentStart) + entryLength;
            totalCompressedBytes += compressedSize;
            ++currentCount;
            prevEnd = offset + entryLength;
        }
        if (currentCount > 0) {
            const tailSlack = sawExtraGap ? Math.min(maxLocalExtraGapBytes, archive.size - (currentStart + currentLength)) : 0;
            windows.push({startOffset: currentStart, length: currentLength + tailSlack, remaining: currentCount, promise: null, started: false, physicalSettled: false, released: false, suppressPump: false});
        }
        const maxPrefetch = lowCapability ? 1 : 8;
        const maxShuffledWindows = lowCapability ? 2 : 24;
        const maxShuffledCompressedBytes = lowCapability ? 8 * 1024 * 1024 : 96 * 1024 * 1024;
        if (
            windows.length === 0 ||
            windows.length * 2 > orderedFiles.length ||
            (!isArchiveOrdered && (totalCompressedBytes > maxShuffledCompressedBytes || windows.length > maxShuffledWindows))
        ) {
            return false;
        }
        this._contiguousTermWindows = windows;
        this._contiguousTermWindowsByFile = byFile;
        this._contiguousTermWindowMaxPrefetch = maxPrefetch;
        this._contiguousTermWindowActiveCount = 0;
        this._contiguousTermWindowNextStart = 0;
        this._pumpContiguousTermWindows();
        return true;
    }

    /**
     * @param {{startOffset: number, length: number, remaining: number, promise: Promise<Uint8Array>|null, started: boolean, physicalSettled: boolean, released: boolean, suppressPump: boolean}} win
     */
    _startContiguousTermWindow(win) {
        if (win.started || !(this._archiveContent instanceof Blob)) { return; }
        win.started = true;
        ++this._contiguousTermWindowActiveCount;
        ++this._coalescedPhysicalRangeReads;
        const len = win.length;
        const promise = this._archiveContent.slice(win.startOffset, win.startOffset + len).arrayBuffer().then((buf) => {
            if (buf.byteLength !== len) {
                throw new DictionarySourceIntegrityError('Raw ZIP range read is incomplete');
            }
            return new Uint8Array(buf);
        });
        const onPhysicalSettled = () => {
            win.physicalSettled = true;
            if (win.remaining === 0 && !win.released) {
                win.released = true;
                if (this._contiguousTermWindowActiveCount > 0) {
                    --this._contiguousTermWindowActiveCount;
                }
                if (!win.suppressPump && !this._chunkedArchivePrefetchStopped) {
                    this._pumpContiguousTermWindows();
                }
            }
        };
        promise.then(onPhysicalSettled, () => {
            this._chunkedArchivePrefetchStopped = true;
            onPhysicalSettled();
        });
        win.promise = promise;
    }

    /** Starts sequential prefetches up to the bounded in-flight window limit. */
    _pumpContiguousTermWindows() {
        const windows = this._contiguousTermWindows;
        if (this._chunkedArchivePrefetchStopped || windows === null || !(this._archiveContent instanceof Blob)) { return; }
        while (
            !this._chunkedArchivePrefetchStopped &&
            this._contiguousTermWindowActiveCount < this._contiguousTermWindowMaxPrefetch &&
            this._contiguousTermWindowNextStart < windows.length
        ) {
            const win = windows[this._contiguousTermWindowNextStart++];
            if (win.started || win.remaining <= 0) { continue; }
            this._startContiguousTermWindow(win);
        }
    }

    /**
     * @param {number} windowIndex
     * @param {number} offset
     * @param {number} readLength
     * @param {AbortSignal} signal
     * @returns {Promise<Uint8Array>}
     */
    async _readFromContiguousTermWindow(windowIndex, offset, readLength, signal) {
        const windows = this._contiguousTermWindows;
        if (windows === null) {
            return await this._readBlobRange(offset, readLength, signal);
        }
        const win = windows[windowIndex];
        let succeeded = false;
        let decremented = false;
        try {
            if (!win.started) {
                if (this._chunkedArchivePrefetchStopped || !(this._archiveContent instanceof Blob)) {
                    if (win.remaining > 0) {
                        --win.remaining;
                        decremented = true;
                    }
                    return await this._readBlobRange(offset, readLength, signal);
                }
                this._startContiguousTermWindow(win);
            }
            const winPromise = win.promise;
            if (winPromise === null) {
                return await this._readBlobRange(offset, readLength, signal);
            }
            ++this._coalescedLogicalRangeReads;
            // Blob.arrayBuffer cannot be interrupted; join its completion before
            // throwing cancellation so callers observe full I/O shutdown.
            let winBytes;
            try {
                winBytes = await winPromise;
            } catch (error) {
                if (signal.aborted) { signal.throwIfAborted(); }
                throw error;
            }
            signal.throwIfAborted();
            const rel = offset - win.startOffset;
            succeeded = true;
            return winBytes.subarray(rel, rel + Math.min(readLength, winBytes.byteLength - rel));
        } finally {
            if (!succeeded || signal.aborted) {
                win.suppressPump = true;
            }
            if (!decremented && win.remaining > 0) {
                --win.remaining;
            }
            if (win.remaining === 0) {
                win.promise = null;
                if (win.physicalSettled && !win.released) {
                    win.released = true;
                    if (this._contiguousTermWindowActiveCount > 0) {
                        --this._contiguousTermWindowActiveCount;
                    }
                    if (!win.suppressPump && !this._chunkedArchivePrefetchStopped) {
                        this._pumpContiguousTermWindows();
                    }
                }
            }
        }
    }

    /**
     * Counts only started Blob range requests from the coalescing path. Cached
     * whole-archive reads and queued requests cancelled before I/O remain zero.
     * @returns {{logicalRequests: number, physicalRanges: number}}
     */
    getCoalescedRangeReadCounts() {
        return {logicalRequests: this._coalescedLogicalRangeReads, physicalRanges: this._coalescedPhysicalRangeReads};
    }

    /**
     * @param {TermBankSourceFile} file
     * @param {AbortSignal} signal
     * @param {boolean} [coalesceRanges=false]
     * @param {boolean} [forceRanged=false]
     * @returns {Promise<Uint8Array>}
     */
    async read(file, signal, coalesceRanges = false, forceRanged = false) {
        signal.throwIfAborted();
        const archiveSize = this._archiveContent instanceof Blob ? this._archiveContent.size : this._archiveContent.byteLength;
        const offset = /** @type {unknown} */ (Reflect.get(file, 'offset'));
        const compressedSize = /** @type {unknown} */ (Reflect.get(file, 'compressedSize'));
        const compressionMethod = /** @type {unknown} */ (Reflect.get(file, 'compressionMethod'));
        if (
            typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
            typeof compressedSize !== 'number' || !Number.isSafeInteger(compressedSize) || compressedSize < 0 ||
            compressedSize > RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES ||
            (compressionMethod !== 0 && compressionMethod !== 8) ||
            offset > archiveSize - ZIP_LOCAL_FILE_HEADER_LENGTH
        ) {
            throw new DictionarySourceIntegrityError(`Raw ZIP metadata is invalid for '${file.filename}'`);
        }
        // Keep the existing small-archive path. Large Files/Blobs read only
        // validated entry ranges; an already-owned ArrayBuffer needs no copy.
        const rawFilename = /** @type {unknown} */ (Reflect.get(file, 'rawFilename'));
        const expectedFilenameLength = rawFilename instanceof Uint8Array && rawFilename.byteLength <= 0xffff ? rawFilename.byteLength : 0;
        // Include a bounded payload in the header read for entries without a
        // local extra field. A larger payload or extra field uses the exact read.
        const proof = this._orderedTermZipWindows?.get(file);
        const provedWindow = proof?.offset === offset && proof.compressedSize === compressedSize &&
        proof.filenameBytes === expectedFilenameLength && compressionMethod === 8;
        const contiguousEntry = this._contiguousTermWindowsByFile?.get(file);
        const useContiguousWindow = (
            typeof contiguousEntry !== 'undefined' &&
            !contiguousEntry.consumed &&
            contiguousEntry.offset === offset &&
            contiguousEntry.compressedSize === compressedSize &&
            contiguousEntry.filenameBytes === expectedFilenameLength
        );
        if (useContiguousWindow) {
            contiguousEntry.consumed = true;
        }
        const chunkedSliceIndex = this._chunkedArchiveSlices !== null ? Math.floor(offset / CHUNKED_ARCHIVE_SLICE_BYTES) : -1;
        const chunkedSliceReady = chunkedSliceIndex >= 0 && (this._chunkedArchiveResolved?.[chunkedSliceIndex] ?? null) !== null;
        const ranged = this._archiveContent instanceof Blob && (
            (forceRanged && this._archiveBytesPromise === null && (this._chunkedArchiveSlices === null || !chunkedSliceReady)) ||
            provedWindow ||
            useContiguousWindow ||
            archiveSize > RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES
        );
        const useChunkedArchive = !ranged && this._chunkedArchiveSlices !== null;
        const prefetchedPayloadLength =
            (ranged || useChunkedArchive) && expectedFilenameLength > 0 && (provedWindow || useContiguousWindow || useChunkedArchive || compressedSize <= RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES) ?
                compressedSize :
                0;
        let extraSlack = 0;
        if (useContiguousWindow) {
            extraSlack = 256;
        } else if ((ranged || useChunkedArchive) && !provedWindow && prefetchedPayloadLength > 0) {
            extraSlack = this._observedLocalExtraBytes;
        } else if (forceRanged && archiveSize <= RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES && compressedSize <= 64 * 1024) {
            extraSlack = 64;
        }
        const readLength = Math.min(archiveSize - offset, ZIP_LOCAL_FILE_HEADER_LENGTH + expectedFilenameLength + prefetchedPayloadLength + extraSlack);
        /** @type {Uint8Array} */
        let archiveBytes;
        if (useContiguousWindow) {
            archiveBytes = await this._readFromContiguousTermWindow(contiguousEntry.windowIndex, offset, readLength, signal);
        } else if (useChunkedArchive) {
            archiveBytes = await this._readChunkedArchiveSpan(offset, readLength);
        } else if (!ranged) {
            archiveBytes = await this._getArchiveBytes();
        } else if (coalesceRanges) {
            archiveBytes = (await this._readCoalescedBlobRange(offset, readLength, signal, provedWindow)).bytes;
        } else {
            archiveBytes = await this._issueBlobRange(offset, readLength, signal, 0, provedWindow);
        }
        signal.throwIfAborted();
        const headerOffset = (ranged || useChunkedArchive) ? 0 : offset;
        const view = new DataView(archiveBytes.buffer, archiveBytes.byteOffset, archiveBytes.byteLength);
        if (view.getUint32(headerOffset, true) !== ZIP_LOCAL_FILE_HEADER_SIGNATURE) {
            throw new DictionarySourceIntegrityError(`Raw ZIP local header is invalid for '${file.filename}'`);
        }
        const localFlags = view.getUint16(headerOffset + 6, true);
        const localCompressionMethod = view.getUint16(headerOffset + 8, true);
        if ((localFlags & 0x1) !== 0 || localCompressionMethod !== compressionMethod) {
            throw new DictionarySourceIntegrityError(`Raw ZIP local header disagrees with central metadata for '${file.filename}'`);
        }
        const filenameLength = view.getUint16(headerOffset + 26, true);
        const extraFieldLength = view.getUint16(headerOffset + 28, true);
        if (extraFieldLength > this._observedLocalExtraBytes && extraFieldLength <= 256) {
            this._observedLocalExtraBytes = extraFieldLength;
        }
        const dataOffset = offset + ZIP_LOCAL_FILE_HEADER_LENGTH + filenameLength + extraFieldLength;
        if (!Number.isSafeInteger(dataOffset) || dataOffset > archiveSize || compressedSize > archiveSize - dataOffset) {
            throw new DictionarySourceIntegrityError(`Raw ZIP payload is out of bounds for '${file.filename}'`);
        }
        if (rawFilename instanceof Uint8Array) {
            if (filenameLength !== rawFilename.byteLength) {
                throw new DictionarySourceIntegrityError(`Raw ZIP local filename disagrees with central metadata for '${file.filename}'`);
            }
            const localFilenameOffset = headerOffset + ZIP_LOCAL_FILE_HEADER_LENGTH;
            for (let i = 0; i < filenameLength; ++i) {
                if (archiveBytes[localFilenameOffset + i] !== rawFilename[i]) {
                    throw new DictionarySourceIntegrityError(`Raw ZIP local filename disagrees with central metadata for '${file.filename}'`);
                }
            }
        }
        if (useChunkedArchive) {
            const relativeDataOffset = dataOffset - offset;
            if (relativeDataOffset <= archiveBytes.byteLength - compressedSize) {
                return archiveBytes.slice(relativeDataOffset, relativeDataOffset + compressedSize);
            }
            const payload = await this._readChunkedArchiveSpan(dataOffset, compressedSize);
            signal.throwIfAborted();
            if (compressedSize === 0) { return payload; }
            const singleSlice = (
                Math.floor(dataOffset / CHUNKED_ARCHIVE_SLICE_BYTES) ===
                Math.floor((dataOffset + compressedSize - 1) / CHUNKED_ARCHIVE_SLICE_BYTES)
            );
            return singleSlice ? Uint8Array.from(payload) : payload;
        }
        if (ranged) {
            const relativeDataOffset = dataOffset - offset;
            if (relativeDataOffset <= archiveBytes.byteLength - compressedSize) {
                return archiveBytes.slice(relativeDataOffset, relativeDataOffset + compressedSize);
            }
            // A final local extra field can extend beyond its planned window.
            // Its now-validated payload extent is a bounded single read.
            if (provedWindow) { return await this._readOrderedTermZipWindow(dataOffset, compressedSize, signal, 0); }
            // An exact payload read can share a range with a different parser
            // group. Retain independently transferable ownership for each bank.
            if (coalesceRanges) {
                const {bytes, shared} = await this._readCoalescedBlobRange(dataOffset, compressedSize, signal);
                return shared ? Uint8Array.from(bytes) : bytes;
            }
            return await this._readBlobRange(dataOffset, compressedSize, signal);
        }
        return archiveBytes.slice(dataOffset, dataOffset + compressedSize);
    }

    /**
     * Owns a bounded physical read for contiguous stock media batches. The opaque
     * window is usable only by this reader and never starts another read.
     * @param {Blob} archive
     * @param {number} offset
     * @param {number} length
     * @param {() => void} checkCancellation
     * @returns {Promise<{window: object|null, requestedBytes: number}>}
     */
    async createPackedMediaWindow(archive, offset, length, checkCancellation) {
        checkCancellation();
        if (
            archive !== this._archiveContent || archive.size <= RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES ||
            !Number.isSafeInteger(offset) || offset < 0 ||
            !Number.isSafeInteger(length) || length <= 0 || length > RAW_ZIP_BATCH_MAX_RANGE_BYTES ||
            offset > archive.size - length
        ) { return {window: null, requestedBytes: 0}; }

        let bytes;
        try {
            bytes = await this._readBlobRange(offset, length, new AbortController().signal);
        } catch (_) {
            checkCancellation();
            return {window: null, requestedBytes: length};
        }
        checkCancellation();
        const window = {};
        packedMediaWindows.set(window, {reader: this, offset, bytes});
        return {window, requestedBytes: length};
    }

    /**
     * Releases and returns the owned backing bytes of a packed media window so
     * validated bytes can be transferred once without re-reading the archive.
     * @param {object} window
     * @returns {{offset: number, bytes: Uint8Array}|null}
     */
    takePackedMediaWindowBytes(window) {
        const entry = packedMediaWindows.get(window);
        if (typeof entry === 'undefined' || entry.reader !== this) { return null; }
        packedMediaWindows.delete(window);
        return {offset: entry.offset, bytes: entry.bytes};
    }

    /* eslint-disable @stylistic/semi */
    /**
     * Reads nearby ZIP entries through a bounded number of coalesced archive
     * ranges. Returned byte arrays own their storage unless the media pack
     * requests views into a bounded large-Blob range or its existing small-Blob snapshot.
     * @param {TermBankSourceFile[]} files
     * @param {AbortSignal} [signal]
     * @param {() => boolean} [isCancelled]
     * @param {boolean|'cached-media'} [borrowPayloadViews]
     * @param {object|null} [packedMediaWindow]
     * @returns {Promise<{sources: Array<{file: TermBankSourceFile, bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename: string, archiveOffset: number}>, rangeReadCount: number, rangeReadBytes: number}|null>}
     */
    async readBatch(files, signal = new AbortController().signal, isCancelled = () => false, borrowPayloadViews = false, packedMediaWindow = null) {
        if (!Array.isArray(files) || files.length === 0) { return {sources: [], rangeReadCount: 0, rangeReadBytes: 0}; }
        if (files.length > RAW_ZIP_BATCH_MAX_FILES) { return null; }
        const window = packedMediaWindow === null ? null : (packedMediaWindows.get(packedMediaWindow) ?? null);
        if (packedMediaWindow !== null && (window?.reader !== this || borrowPayloadViews !== true)) { return null; }
        const archiveSize = this._archiveContent instanceof Blob ? this._archiveContent.size : this._archiveContent.byteLength;
        const borrowRange = borrowPayloadViews === true;
        if (borrowRange && (!(this._archiveContent instanceof Blob) || archiveSize <= RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES)) { return null; }
        // The inflater copies these views into its own arena before decoding. Only
        // borrow an existing immutable-file snapshot, never a caller-owned buffer.
        const borrowCachedMedia = borrowPayloadViews === 'cached-media' &&
        this._archiveContent instanceof Blob && this.supportsCachedBatchReads();
        // Snapshot directly into the eventual result objects. Keep local-header
        // positions and filename views in bounded side columns so retries never
        // reread mutable file metadata or retain a second record per payload.
        /** @type {Array<{file: TermBankSourceFile, bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename: string, archiveOffset: number}>} */
        const entries = []
        const emptyBytes = new Uint8Array(0)
        /** @type {number[]} */
        const offsets = []
        /** @type {Uint8Array[]} */
        const rawFilenames = []
        /** @type {number[]} */
        const order = []
        let ordered = true
        let previousOffset = -1
        let compressedBytes = 0;
        let uncompressedBytes = 0;
        for (const file of files) {
            const fileRecord = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (file));
            const offset = fileRecord.offset;
            const compressedSize = fileRecord.compressedSize;
            const uncompressedSize = fileRecord.uncompressedSize;
            const compressionMethod = fileRecord.compressionMethod;
            const signature = fileRecord.signature;
            const rawFilename = fileRecord.rawFilename;
            if (
                typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
                typeof compressedSize !== 'number' || !Number.isSafeInteger(compressedSize) || compressedSize < 0 ||
                typeof uncompressedSize !== 'number' || !Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0 ||
                (compressionMethod !== 0 && compressionMethod !== 8) ||
                typeof signature !== 'number' || !Number.isInteger(signature) || signature < 0 || signature > 0xffffffff ||
                !(rawFilename instanceof Uint8Array) || rawFilename.byteLength === 0 || rawFilename.byteLength > 0xffff ||
                typeof file.filename !== 'string' || offset > archiveSize - ZIP_LOCAL_FILE_HEADER_LENGTH
            ) {
                return null;
            }
            compressedBytes += compressedSize;
            uncompressedBytes += uncompressedSize;
            if (compressedBytes > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES || uncompressedBytes > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES) { return null; }
            const index = entries.length
            offsets.push(offset)
            rawFilenames.push(rawFilename)
            order.push(index)
            if (offset < previousOffset) { ordered = false }
            previousOffset = offset
            entries.push({file, archiveOffset: 0, bytes: emptyBytes, compressionMethod, compressedSize, uncompressedSize, signature, filename: file.filename})
        }

        if (!ordered) { order.sort((a, b) => offsets[a] - offsets[b]) }
        /** @type {Array<{file: TermBankSourceFile, bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename: string, archiveOffset: number}>} */
        const result = [];
        let rangeReadCount = 0;
        let rangeReadBytes = 0;
        const useRangedBlob = this._archiveContent instanceof Blob && archiveSize > RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES;
        /** @type {Uint8Array|null} */
        let cachedArchiveBytes = null;
        for (let startIndex = 0; startIndex < entries.length;) {
            signal.throwIfAborted();
            if (isCancelled()) { throw new Error('Dictionary import was cancelled'); }
            const firstOffset = offsets[order[startIndex]]
            let endIndex = startIndex;
            let rangeEnd = firstOffset;
            let minimumRangeEnd = firstOffset
            let contiguousMedia = borrowRange
            while (endIndex < entries.length) {
                const index = order[endIndex]
                const entry = entries[index]
                const offset = offsets[index]
                // The local name must match the known central name. Only the
                // extra field needs its maximum legal size in this read bound.
                const entryUpperLength = ZIP_LOCAL_FILE_HEADER_LENGTH + rawFilenames[index].byteLength + 0xffff + entry.compressedSize
                const entryUpperEnd = offset + Math.min(archiveSize - offset, entryUpperLength)
                const rangeLength = Math.min(archiveSize, entryUpperEnd) - firstOffset;
                const gap = endIndex === startIndex ? 0 : offset - rangeEnd
                if (
                    endIndex > startIndex &&
                    (gap > RAW_ZIP_BATCH_MAX_GAP_BYTES || rangeLength > RAW_ZIP_BATCH_MAX_RANGE_BYTES)
                ) {
                    break;
                }
                if (rangeLength > RAW_ZIP_BATCH_MAX_RANGE_BYTES) {
                    // Decline rather than allocate beyond the range budget.
                    return null;
                }
                rangeEnd = Math.max(rangeEnd, entryUpperEnd);
                if (borrowRange) {
                    if (endIndex > startIndex && offset !== minimumRangeEnd) { contiguousMedia = false }
                    minimumRangeEnd = Math.max(minimumRangeEnd, offset + Math.min(archiveSize - offset, entryUpperLength - 0xffff))
                }
                ++endIndex;
            }
            const boundedEnd = Math.min(archiveSize, rangeEnd);
            const rangeLength = boundedEnd - firstOffset;
            // Isolated or nonadjacent media retain the original single read.
            // Adjacency supplies evidence for omitting unused tail slack; an
            // exceptional extra field on the last member can still retry.
            const tightRange = contiguousMedia && endIndex - startIndex >= 2
            const initialLength = tightRange ? minimumRangeEnd - firstOffset : rangeLength
            let bytes
            if (window === null) {
                if (useRangedBlob) {
                    bytes = await this._readBlobRange(firstOffset, initialLength, signal)
                } else if (this._chunkedArchiveSlices !== null) {
                    bytes = await this._readChunkedArchiveSpan(firstOffset, boundedEnd - firstOffset)
                } else {
                    cachedArchiveBytes ??= await this._getArchiveBytes()
                    bytes = cachedArchiveBytes.subarray(firstOffset, boundedEnd)
                }
                ++rangeReadCount
                rangeReadBytes += bytes.byteLength
            } else {
                const offsetInWindow = firstOffset - window.offset
                if (offsetInWindow < 0 || initialLength > window.bytes.byteLength - offsetInWindow) { return null }
                bytes = window.bytes.subarray(offsetInWindow, offsetInWindow + initialLength)
            }
            signal.throwIfAborted()
            if (isCancelled()) { throw new Error('Dictionary import was cancelled') }
            const rangeResultStart = result.length
            for (;;) {
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                let retry = false
                for (let i = startIndex; i < endIndex; ++i) {
                    const index = order[i]
                    const entry = entries[index]
                    const offset = offsets[index]
                    const headerOffset = offset - firstOffset
                    if (headerOffset < 0 || headerOffset > bytes.byteLength - ZIP_LOCAL_FILE_HEADER_LENGTH || view.getUint32(headerOffset, true) !== ZIP_LOCAL_FILE_HEADER_SIGNATURE) {
                        throw new DictionarySourceIntegrityError(`Raw ZIP local header is invalid for '${entry.filename}'`)
                    }
                    const localFlags = view.getUint16(headerOffset + 6, true)
                    const localCompressionMethod = view.getUint16(headerOffset + 8, true)
                    if ((localFlags & 0x1) !== 0 || localCompressionMethod !== entry.compressionMethod) {
                        throw new DictionarySourceIntegrityError(`Raw ZIP local header disagrees with central metadata for '${entry.filename}'`)
                    }
                    const filenameLength = view.getUint16(headerOffset + 26, true)
                    const extraFieldLength = view.getUint16(headerOffset + 28, true)
                    const rawFilename = rawFilenames[index]
                    if (filenameLength !== rawFilename.byteLength) {
                        throw new DictionarySourceIntegrityError(`Raw ZIP local filename disagrees with central metadata for '${entry.filename}'`)
                    }
                    const localFilenameOffset = headerOffset + ZIP_LOCAL_FILE_HEADER_LENGTH
                    const dataOffset = localFilenameOffset + filenameLength + extraFieldLength
                    const payloadEnd = dataOffset + entry.compressedSize
                    const absoluteDataOffset = offset + ZIP_LOCAL_FILE_HEADER_LENGTH + filenameLength + extraFieldLength
                    if (
                        !Number.isSafeInteger(payloadEnd) || payloadEnd > rangeLength || (!borrowRange && payloadEnd > bytes.byteLength) ||
                        !Number.isSafeInteger(absoluteDataOffset) || absoluteDataOffset > archiveSize ||
                        entry.compressedSize > archiveSize - absoluteDataOffset
                    ) {
                        throw new DictionarySourceIntegrityError(`Raw ZIP payload is out of bounds for '${entry.filename}'`)
                    }
                    for (let j = 0; j < filenameLength; ++j) {
                        if (bytes[localFilenameOffset + j] !== rawFilename[j]) {
                            throw new DictionarySourceIntegrityError(`Raw ZIP local filename disagrees with central metadata for '${entry.filename}'`)
                        }
                    }
                    if (payloadEnd > bytes.byteLength) {
                        retry = true
                        break
                    }
                    entry.archiveOffset = absoluteDataOffset
                    entry.bytes = borrowRange || borrowCachedMedia ? bytes.subarray(dataOffset, payloadEnd) : bytes.slice(dataOffset, payloadEnd)
                    result.push(entry)
                }
                if (!retry) { break }
                if (window !== null) { return null }
                // Only an actual local extra field can exceed the minimum
                // media span. Retry the original bounded range once, dropping
                // provisional views and revalidating every entry afterward.
                for (let i = rangeResultStart; i < result.length; ++i) { result[i].bytes = emptyBytes }
                result.length = rangeResultStart
                bytes = await this._readBlobRange(firstOffset, rangeLength, signal)
                ++rangeReadCount
                rangeReadBytes += rangeLength
                if (isCancelled()) { throw new Error('Dictionary import was cancelled') }
            }
            startIndex = endIndex;
        }
        return {sources: result, rangeReadCount, rangeReadBytes};
    }
    /* eslint-enable @stylistic/semi */

    /**
     * Blob.arrayBuffer cannot be interrupted. Join its completion and check
     * cancellation before exposing bytes or starting the next bounded read.
     * @param {number} offset
     * @param {number} length
     * @param {AbortSignal} signal
     * @param {number} coalescedLogicalRequests
     * @param {boolean} provedWindow
     * @returns {Promise<Uint8Array>}
     */
    _issueBlobRange(offset, length, signal, coalescedLogicalRequests, provedWindow) {
        return provedWindow ?
            this._readOrderedTermZipWindow(offset, length, signal, coalescedLogicalRequests) :
            this._readBlobRange(offset, length, signal, coalescedLogicalRequests);
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @param {AbortSignal} signal
     * @param {number} coalescedLogicalRequests
     * @returns {Promise<Uint8Array>}
     */
    async _readOrderedTermZipWindow(offset, length, signal, coalescedLogicalRequests) {
        signal.throwIfAborted();
        if (length > ORDERED_TERM_WINDOW_MAX_BYTES) {
            throw new Error('Ordered term ZIP window exceeds its range limit');
        }
        const maxInFlight = isLowCapabilityHost() ?
            ORDERED_TERM_WINDOW_LOW_CAPABILITY_MAX_IN_FLIGHT :
            ORDERED_TERM_WINDOW_HIGH_CAPABILITY_MAX_IN_FLIGHT;
        if (this._orderedTermZipPhysicalReads >= maxInFlight) {
            await new Promise((resolve) => {
                this._orderedTermZipPhysicalWaiters.push(() => { resolve(void 0); });
            });
        } else {
            ++this._orderedTermZipPhysicalReads;
        }
        try {
            return await this._readBlobRange(offset, length, signal, coalescedLogicalRequests);
        } finally {
            const wake = this._orderedTermZipPhysicalWaiters.shift();
            if (wake === void 0) {
                --this._orderedTermZipPhysicalReads;
            } else {
                wake();
            }
        }
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @param {AbortSignal} signal
     * @param {number} [coalescedLogicalRequests=0]
     * @returns {Promise<Uint8Array>}
     */
    async _readBlobRange(offset, length, signal, coalescedLogicalRequests = 0) {
        signal.throwIfAborted();
        if (coalescedLogicalRequests > 0) {
            this._coalescedLogicalRangeReads += coalescedLogicalRequests;
            ++this._coalescedPhysicalRangeReads;
        }
        const bytes = new Uint8Array(await /** @type {Blob} */ (this._archiveContent).slice(offset, offset + length).arrayBuffer());
        signal.throwIfAborted();
        if (bytes.byteLength !== length) { throw new DictionarySourceIntegrityError('Raw ZIP range read is incomplete'); }
        return bytes;
    }

    /**
     * Coalesces only overlapping or adjacent reads already admitted by the
     * parser's source window. It neither prefetches another entry nor reads a
     * gap. Merged requests cannot exceed the existing 4 MiB payload bound.
     * Local-header validation remains owned by each original entry read.
     * @param {number} offset
     * @param {number} length
     * @param {AbortSignal} signal
     * @param {boolean} [provedWindow=false]
     * @returns {Promise<ZipRangeRead>}
     */
    _readCoalescedBlobRange(offset, length, signal, provedWindow = false) {
        signal.throwIfAborted();
        const {promise, resolve, reject} = /** @type {import('core').DeferredPromiseDetails<ZipRangeRead>} */ (deferPromise());
        const pending = this._pendingRangeReads[provedWindow ? 1 : 0];
        pending.push({offset, length, signal, resolve, reject});
        if (pending.length === 1) {
            queueMicrotask(() => { this._flushCoalescedBlobRanges(provedWindow); });
        }
        return promise;
    }

    /**
     * Starts bounded physical reads without serializing unrelated ranges.
     * @param {boolean} provedWindow
     */
    _flushCoalescedBlobRanges(provedWindow) {
        const index = provedWindow ? 1 : 0;
        const pending = this._pendingRangeReads[index];
        this._pendingRangeReads[index] = [];
        const active = pending.filter(({signal, reject}) => {
            if (!signal.aborted) { return true; }
            reject(signal.reason);
            return false;
        });
        active.sort((a, b) => a.offset - b.offset);
        const limit = provedWindow ? ORDERED_TERM_WINDOW_MAX_BYTES : RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES;
        for (let start = 0; start < active.length;) {
            const first = active[start];
            let end = start + 1;
            let rangeEnd = first.offset + first.length;
            while (end < active.length) {
                const next = active[end];
                const nextEnd = Math.max(rangeEnd, next.offset + next.length);
                if (next.offset > rangeEnd || nextEnd - first.offset > limit) { break; }
                rangeEnd = nextEnd;
                ++end;
            }
            if (end === start + 1) {
                void this._issueBlobRange(first.offset, first.length, first.signal, 1, provedWindow).then(
                    (bytes) => { first.resolve({bytes, shared: false}); },
                    first.reject,
                );
            } else {
                void this._readSharedBlobRange(active.slice(start, end), first.offset, rangeEnd - first.offset, provedWindow);
            }
            start = end;
        }
    }

    /**
     * A shared non-interruptible Blob read stays owned until it settles. One
     * cancelled entry does not abort peers; cancelling every owner still stops
     * validation and exposure of the returned bytes.
     * @param {PendingZipRangeRead[]} requests
     * @param {number} offset
     * @param {number} length
     * @param {boolean} provedWindow
     * @returns {Promise<void>}
     */
    async _readSharedBlobRange(requests, offset, length, provedWindow) {
        const controller = new AbortController();
        const abortIfUnused = () => {
            if (requests.every(({signal}) => signal.aborted)) { controller.abort(); }
        };
        for (const {signal} of requests) { signal.addEventListener('abort', abortIfUnused); }
        try {
            abortIfUnused();
            const bytes = await this._issueBlobRange(offset, length, controller.signal, requests.length, provedWindow);
            for (const request of requests) {
                if (request.signal.aborted) {
                    request.reject(request.signal.reason);
                } else {
                    const start = request.offset - offset;
                    request.resolve({bytes: bytes.subarray(start, start + request.length), shared: true});
                }
            }
        } catch (error) {
            for (const {signal, reject} of requests) { reject(signal.aborted ? signal.reason : error); }
        } finally {
            for (const {signal} of requests) { signal.removeEventListener('abort', abortIfUnused); }
        }
    }

    /** @returns {Promise<Uint8Array>} */
    _getArchiveBytes() {
        if (this._archiveBytesPromise === null && this._chunkedArchiveSlices !== null && this._archiveContent instanceof Blob) {
            const archiveSize = this._archiveContent.size;
            const sliceCount = this._chunkedArchiveSlices.length;
            const promise = Promise.all(
                Array.from({length: sliceCount}, (_, i) => this._ensureChunkedArchiveSlice(i)),
            ).then((sliceBuffers) => {
                const full = new Uint8Array(archiveSize);
                let offset = 0;
                for (const buf of sliceBuffers) {
                    if (offset + buf.byteLength > archiveSize) {
                        throw new DictionarySourceIntegrityError('Raw ZIP archive slice size exceeded archive length');
                    }
                    full.set(buf, offset);
                    offset += buf.byteLength;
                }
                if (offset !== archiveSize) {
                    throw new DictionarySourceIntegrityError('Raw ZIP archive slice assembly is incomplete');
                }
                return full;
            }, (error) => {
                if (this._archiveBytesPromise === promise) { this._archiveBytesPromise = null; }
                throw error;
            });
            this._archiveBytesPromise = promise;
            return promise;
        }
        if (this._archiveBytesPromise === null) {
            if (this._archiveContent instanceof Blob) {
                const expectedSize = this._archiveContent.size;
                /** @type {Promise<Uint8Array>} */
                const promise = this._archiveContent.arrayBuffer().then((buffer) => {
                    if (buffer.byteLength !== expectedSize) {
                        throw new DictionarySourceIntegrityError('Raw ZIP archive read is incomplete');
                    }
                    return new Uint8Array(buffer);
                }, (error) => {
                    if (this._archiveBytesPromise === promise) { this._archiveBytesPromise = null; }
                    throw error;
                });
                this._archiveBytesPromise = promise;
            } else {
                this._archiveBytesPromise = Promise.resolve(new Uint8Array(this._archiveContent));
            }
        }
        return this._archiveBytesPromise;
    }
}

/** Owns entry-identity-keyed, independently abortable ZIP reads. */
/** @template T @template [File=TermBankSourceFile] */
export class AbortableZipReadPool {
    /**
     * @param {(file: File, signal: AbortSignal) => Promise<T>} read
     */
    constructor(read) {
        /** @type {(file: File, signal: AbortSignal) => Promise<T>} */
        this._read = read;
        /** @type {Map<File, {promise: Promise<T>, abortController: AbortController}>} */
        this._reads = new Map();
        // Cache eviction does not end a read's lifetime. In particular, a
        // released Blob read can still be running when disposal begins.
        /** @type {Set<{promise: Promise<T>, abortController: AbortController}>} */
        this._pendingReads = new Set();
        /** @type {Set<Promise<void>>} */
        this._pendingJoins = new Set();
        /** @type {Promise<void>|null} */
        this._disposePromise = null;
        /** @type {boolean} */
        this._disposed = false;
    }

    /**
     * @param {File} file
     * @returns {Promise<T>}
     * @throws {Error} If the pool has been disposed.
     */
    read(file) {
        if (this._disposed) {
            throw new Error('Term bank ZIP read pool is disposed');
        }
        let read = this._reads.get(file);
        if (typeof read === 'undefined') {
            const abortController = new AbortController();
            const {promise, resolve, reject} = /** @type {import('core').DeferredPromiseDetails<T>} */ (deferPromise());
            const pendingRead = {promise, abortController};
            read = pendingRead;
            this._reads.set(file, pendingRead);
            this._pendingReads.add(pendingRead);
            const settled = () => { this._pendingReads.delete(pendingRead); };
            void promise.then(settled, settled);
            // Register ownership before invoking callbacks which may release,
            // replace, or cancel this read synchronously. Keep reader timing eager.
            try {
                void this._read(file, abortController.signal).then(resolve, reject);
            } catch (error) {
                reject(error);
            }
        }
        return read.promise;
    }

    /**
     * @param {File} file
     */
    release(file) {
        this._reads.delete(file);
    }

    /** Aborts every obsolete inflation and waits for all prior abort joins. */
    async abortAndJoin() {
        const activeReads = [...new Set([...this._reads.values(), ...this._pendingReads])];
        this._reads.clear();
        for (const {abortController} of activeReads) {
            abortController.abort();
        }
        const join = Promise.allSettled(activeReads.map(({promise}) => promise)).then(() => {});
        this._pendingJoins.add(join);
        void join.finally(() => { this._pendingJoins.delete(join); });
        await Promise.all(this._pendingJoins);
    }

    /** @returns {Promise<void>} */
    dispose() {
        this._disposed = true;
        if (this._disposePromise === null) {
            const {promise, resolve, reject} = /** @type {import('core').DeferredPromiseDetails<void>} */ (deferPromise());
            // Aborting dispatches listeners synchronously. Publish disposal
            // ownership before those listeners can reenter dispose().
            this._disposePromise = promise;
            void this.abortAndJoin().then(resolve, reject);
        }
        return this._disposePromise;
    }
}

/** Owns source term-bank batching and the lifetime of prefetched ZIP bytes. */
export class TermBankSourcePipeline {
    /**
     * @param {{
     *   termFiles: TermBankSourceFile[],
     *   enabled: boolean,
     *   read: (file: TermBankSourceFile, signal: AbortSignal) => Promise<Uint8Array>,
     *   readCompressed?: (file: TermBankSourceFile, signal: AbortSignal) => Promise<Uint8Array>,
     *   deviceMemory?: number,
     *   directArchive?: ArrayBuffer|Blob,
     * }} options
     */
    constructor({termFiles, enabled, read, readCompressed = void 0, deviceMemory = TermBankSourcePipeline.getDeviceMemory(), directArchive = void 0}) {
        /** @type {TermBankSourceFile[]} */
        this._termFiles = termFiles;
        /** @type {boolean} */
        this._enabled = enabled;
        /** @type {Blob|null} */
        this._directArchive = isNativeReadableBlob(directArchive) ? directArchive : null;
        /** @type {AbortableZipReadPool<Uint8Array>} */
        this._readPool = new AbortableZipReadPool(read);
        /** @type {AbortableZipReadPool<Uint8Array>|null} */
        this._compressedReadPool = typeof readCompressed === 'function' ? new AbortableZipReadPool(readCompressed) : null;
        /** @type {number} */
        this._batchMaxBytes = (
            typeof deviceMemory === 'number' &&
            Number.isFinite(deviceMemory) &&
            deviceMemory <= 4
        ) ?
            SOURCE_TERM_BANK_LOW_MEMORY_BATCH_MAX_BYTES :
            SOURCE_TERM_BANK_BATCH_MAX_BYTES;
        /** @type {number} */
        this._prefetchMaxBytes = this._batchMaxBytes === SOURCE_TERM_BANK_LOW_MEMORY_BATCH_MAX_BYTES ?
            SOURCE_TERM_BANK_LOW_MEMORY_PREFETCH_MAX_BYTES :
            SOURCE_TERM_BANK_PREFETCH_MAX_BYTES;
        /** @type {boolean} */
        this._lowMemory = this._batchMaxBytes === SOURCE_TERM_BANK_LOW_MEMORY_BATCH_MAX_BYTES;
    }

    /** @returns {number} */
    get batchMaxBytes() {
        return this._batchMaxBytes;
    }

    /** @returns {number} */
    get prefetchMaxBytes() {
        return this._prefetchMaxBytes;
    }

    /**
     * @param {TermBankSourceFile} file
     * @returns {boolean}
     */
    canPrefetch(file) {
        return (
            this._enabled &&
            typeof file === 'object' &&
            file !== null &&
            typeof file.filename === 'string' &&
            /\.json$/i.test(file.filename) &&
            'getData' in file
        );
    }

    /**
     * @param {number} startIndex
     * @returns {TermBankSourceFile[]}
     */
    getBatch(startIndex) {
        return this.getBatchPlan(startIndex).files;
    }

    /**
     * Returns the batch and the size information used to bound it. The first
     * source file is always admitted so an oversized bank can still make
     * progress, therefore callers must inspect `estimatedBytes` before
     * treating a one-batch import as small.
     * @param {number} startIndex
     * @returns {{files: TermBankSourceFile[], estimatedBytes: number, unknownSizeCount: number}}
     */
    getBatchPlan(startIndex) {
        /** @type {TermBankSourceFile[]} */
        const batch = [];
        let estimatedBytes = 0;
        let unknownSizeCount = 0;
        for (let i = startIndex; i < this._termFiles.length; ++i) {
            const candidate = this._termFiles[i];
            if (!this.canPrefetch(candidate)) { break; }
            const candidateBytes = this._getEstimatedBytes(candidate);
            if (
                batch.length > 0 &&
                candidateBytes > 0 &&
                estimatedBytes + candidateBytes > this._batchMaxBytes
            ) {
                break;
            }
            if (
                candidateBytes === 0 &&
                unknownSizeCount >= SOURCE_TERM_BANK_UNKNOWN_SIZE_PREFETCH_MAX_FILES
            ) {
                break;
            }
            batch.push(candidate);
            if (candidateBytes > 0) {
                estimatedBytes += candidateBytes;
            } else {
                ++unknownSizeCount;
            }
            if (batch.length >= SOURCE_TERM_BANK_BATCH_MAX_FILES) { break; }
        }
        return {files: batch, estimatedBytes, unknownSizeCount};
    }

    /**
     * @param {TermBankSourceFile[]} batch
     * @param {() => void} [checkCancellation]
     * @returns {Promise<Uint8Array|Uint8Array[]|DeferredTermBankSourceBatch|null>}
     */
    async readBatch(batch, checkCancellation) {
        if (batch.length <= 1) {
            return batch.length === 1 && this.canPrefetch(batch[0]) ? await this.read(batch[0], checkCancellation) : null;
        }
        const promises = batch.map((candidate) => this._readPool.read(candidate));
        const estimatedByteLengths = batch.map((candidate) => {
            const uncompressedSize = /** @type {unknown} */ (Reflect.get(candidate, 'uncompressedSize'));
            return typeof uncompressedSize === 'number' && Number.isSafeInteger(uncompressedSize) && uncompressedSize > 0 ? uncompressedSize : 0;
        });
        // Parallel parsing owns cancellation after accepting the deferred plan.
        // Its fallback must take ownership only if that parser declines the job.
        const readAll = () => {
            const reads = Promise.all(promises);
            return typeof checkCancellation === 'function' ? this._awaitRead(reads, checkCancellation) : reads;
        };
        if (batch.length >= 4 && estimatedByteLengths.every((length) => length > 0)) {
            return {promises, estimatedByteLengths, readAll};
        }
        const byteArrays = await readAll();
        return byteArrays.every((bytes) => this._getJsonArrayContentSpan(bytes) !== null) ? byteArrays : null;
    }

    /**
     * @param {TermBankSourceFile} file
     * @param {() => void} [checkCancellation]
     * @returns {Promise<Uint8Array>}
     */
    read(file, checkCancellation) {
        const promise = this._readPool.read(file);
        return typeof checkCancellation === 'function' ? this._awaitRead(promise, checkCancellation) : promise;
    }

    /**
     * Serial source reads have no parser job polling cancellation yet. Abort
     * their owned reads and join decoder cleanup before returning the failure.
     * Deferred parallel plans retain their existing parser cancellation owner.
     * @template T
     * @param {Promise<T>} promise
     * @param {() => void} checkCancellation
     * @returns {Promise<T>}
     */
    async _awaitRead(promise, checkCancellation) {
        const cancellation = {
            active: false,
            error: /** @type {unknown} */ (void 0),
            join: /** @type {Promise<void>|null} */ (null),
        };
        const poll = () => {
            if (cancellation.active) { return; }
            try {
                checkCancellation();
            } catch (error) {
                cancellation.active = true;
                cancellation.error = error;
                cancellation.join = this.abortAndJoin();
                void cancellation.join.catch(() => {});
            }
        };
        const timer = setInterval(poll, SOURCE_READ_CANCELLATION_POLL_MS);
        try {
            poll();
            const result = await promise;
            poll();
            if (cancellation.active) { throw cancellation.error; }
            return result;
        } catch (error) {
            if (!cancellation.active) { throw error; }
            if (cancellation.join !== null) { await cancellation.join; }
            throw cancellation.error;
        } finally {
            clearInterval(timer);
        }
    }

    /**
     * @param {number} startIndex
     * @returns {{fileCount: number, estimatedBytes: number}}
     */
    prefetchNext(startIndex) {
        const batch = this.getBatchPlan(startIndex).files;
        let estimatedBytes = 0;
        let unknownSizeCount = 0;
        let prefetchedCount = 0;
        for (const candidate of batch) {
            const candidateBytes = this._getEstimatedBytes(candidate);
            if (
                candidateBytes > 0 &&
                estimatedBytes + candidateBytes > this._prefetchMaxBytes
            ) {
                break;
            }
            if (
                candidateBytes === 0 &&
                unknownSizeCount >= SOURCE_TERM_BANK_UNKNOWN_SIZE_PREFETCH_MAX_FILES
            ) {
                break;
            }
            // Prefetch owns no immediate consumer, so observe failures here to
            // avoid a transient global unhandled rejection. The cached promise
            // itself remains rejected and the eventual consumer still receives it.
            void this._readPool.read(candidate).catch(() => {});
            ++prefetchedCount;
            if (candidateBytes > 0) {
                estimatedBytes += candidateBytes;
            } else {
                ++unknownSizeCount;
            }
        }
        return {fileCount: prefetchedCount, estimatedBytes};
    }

    /**
     * Builds a lazy import-wide source plan only when ordinary batching would
     * require more than one pass. Reads start when parser workers claim a
     * bounded source group, while any initial prefetch remains shared through
     * the identity-keyed read pool.
     * @param {number} startIndex
     * @returns {{files: TermBankSourceFile[], loaders: Array<() => Promise<Uint8Array>>, estimatedByteLengths: number[]}|null}
     */
    createImportRunPlan(startIndex) {
        if (!this._enabled || this._lowMemory) { return null; }
        const firstBatch = this.getBatchPlan(startIndex).files;
        if (firstBatch.length === 0 || startIndex + firstBatch.length >= this._termFiles.length) {
            return null;
        }
        const files = this._termFiles.slice(startIndex);
        const estimatedByteLengths = [];
        for (const file of files) {
            if (!this.canPrefetch(file)) { return null; }
            const estimatedBytes = this._getEstimatedBytes(file);
            if (!Number.isSafeInteger(estimatedBytes) || estimatedBytes <= 0) { return null; }
            estimatedByteLengths.push(estimatedBytes);
        }
        const loaders = files.map((file) => async () => await this._readPool.read(file));
        return {files, loaders, estimatedByteLengths};
    }

    /**
     * Builds a lazy raw-ZIP plan with complete validation metadata. On a
     * low-memory device, preserve ordinary single-batch imports and admit only
     * the current batch of multi-batch imports. The parser's independent source-size guard still applies.
     * @param {number} startIndex
     * @returns {{files: TermBankSourceFile[], loaders: Array<() => Promise<CompressedTermBankSource>>, estimatedByteLengths: number[], directBlobSource?: DirectTermBankBlobSource}|null}
     */
    createCompressedImportRunPlan(startIndex) {
        if (!this._enabled || this._compressedReadPool === null) { return null; }
        // Keep the established transport when the archive needs only one
        // ordinary batch. Inspect the whole import even after a fallback;
        // small final batches of genuinely multi-batch imports remain eligible.
        if (this._lowMemory && this.getBatchPlan(0).files.length === this._termFiles.length) { return null; }
        const boundedBatch = this._lowMemory ? this.getBatchPlan(startIndex) : null;
        if (boundedBatch !== null && (
            boundedBatch.unknownSizeCount !== 0 ||
            boundedBatch.estimatedBytes > this._batchMaxBytes
        )) { return null; }
        const files = boundedBatch === null ? this._termFiles.slice(startIndex) : boundedBatch.files;
        if (files.length < 4) { return null; }
        /** @type {Array<{compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number}>} */
        const metadata = [];
        /** @type {DirectTermBankBlobEntry[]|null} */
        let directEntries = this._directArchive !== null ? [] : null;
        let compressedBytes = 0;
        for (const file of files) {
            const value = this._getCompressedSourceMetadata(file);
            if (value === null) { return null; }
            // Preserve the old 128 MiB archive ceiling as a compressed-source
            // budget, independently of decoded sizes or overlapping entries.
            // Large media/unused entries need not disqualify small term banks.
            const compressedBudget = this._lowMemory ? this._batchMaxBytes : RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES;
            if (value.compressedSize > compressedBudget - compressedBytes) { return null; }
            compressedBytes += value.compressedSize;
            metadata.push(value);
            if (directEntries !== null && this._directArchive !== null) {
                const rawOffset = /** @type {unknown} */ (Reflect.get(file, 'offset'));
                const offset = typeof rawOffset === 'number' ? rawOffset : -1;
                const rawFilenameValue = /** @type {unknown} */ (Reflect.get(file, 'rawFilename'));
                const rawFilename = rawFilenameValue instanceof Uint8Array ? rawFilenameValue : null;
                if (
                    offset <= this._directArchive.size - ZIP_LOCAL_FILE_HEADER_LENGTH &&
                    value.compressedSize <= RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES &&
                    (rawFilename === null || rawFilename.byteLength <= 0xffff)
                ) {
                    directEntries.push({
                        offset,
                        ...value,
                        filename: file.filename,
                        rawFilename,
                    });
                } else {
                    directEntries = null;
                }
            }
        }
        const estimatedByteLengths = metadata.map(({uncompressedSize}) => uncompressedSize);
        const loaders = files.map((file, index) => async () => {
            const bytes = await /** @type {AbortableZipReadPool<Uint8Array>} */ (this._compressedReadPool).read(file);
            const sourceMetadata = metadata[index];
            if (!(bytes instanceof Uint8Array) || bytes.byteLength !== sourceMetadata.compressedSize) {
                throw new DictionarySourceIntegrityError(`Compressed term-bank ZIP size mismatch in '${file.filename}'`);
            }
            return {bytes, ...sourceMetadata, filename: file.filename};
        });
        if (
            directEntries !== null &&
            this._directArchive !== null &&
            this._directArchive.size >= WORKER_DIRECT_BLOB_MIN_ARCHIVE_BYTES &&
            (
                compressedBytes >= files.length * WORKER_DIRECT_BLOB_MIN_AVG_BANK_BYTES ||
                (
                    compressedBytes >= WORKER_DIRECT_BLOB_MIN_TOTAL_COMPRESSED_BYTES &&
                    compressedBytes >= files.length * WORKER_DIRECT_BLOB_MIN_COALESCED_AVG_BANK_BYTES
                )
            )
        ) {
            return {
                files,
                loaders,
                estimatedByteLengths,
                directBlobSource: {archive: this._directArchive, entries: directEntries},
            };
        }
        return {files, loaders, estimatedByteLengths};
    }

    /**
     * @param {TermBankSourceFile[]} batch
     */
    releaseBatch(batch) {
        for (const file of batch) {
            this._readPool.release(file);
            this._compressedReadPool?.release(file);
        }
    }

    /** @returns {Promise<void>} */
    async abortAndJoin() {
        await Promise.all([
            this._readPool.abortAndJoin(),
            this._compressedReadPool?.abortAndJoin(),
        ]);
    }

    /** @returns {Promise<void>} */
    async dispose() {
        await Promise.all([
            this._readPool.dispose(),
            this._compressedReadPool?.dispose(),
        ]);
    }

    /**
     * @param {TermBankSourceFile} file
     * @returns {number}
     */
    _getEstimatedBytes(file) {
        const uncompressedSize = /** @type {unknown} */ (Reflect.get(file, 'uncompressedSize'));
        if (typeof uncompressedSize === 'number' && Number.isFinite(uncompressedSize) && uncompressedSize > 0) {
            return Math.trunc(uncompressedSize);
        }
        const size = /** @type {unknown} */ (Reflect.get(file, 'size'));
        return (typeof size === 'number' && Number.isFinite(size) && size > 0) ? Math.trunc(size) : 0;
    }

    /**
     * @param {TermBankSourceFile} file
     * @returns {{compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number}|null}
     */
    _getCompressedSourceMetadata(file) {
        if (!this.canPrefetch(file) || Reflect.get(file, 'encrypted') === true) { return null; }
        const offset = /** @type {unknown} */ (Reflect.get(file, 'offset'));
        const compressionMethod = /** @type {unknown} */ (Reflect.get(file, 'compressionMethod'));
        const compressedSize = /** @type {unknown} */ (Reflect.get(file, 'compressedSize'));
        const uncompressedSize = /** @type {unknown} */ (Reflect.get(file, 'uncompressedSize'));
        const signature = /** @type {unknown} */ (Reflect.get(file, 'signature'));
        const rawFilename = /** @type {unknown} */ (Reflect.get(file, 'rawFilename'));
        if (
            (compressionMethod !== 0 && compressionMethod !== 8) ||
            typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
            typeof compressedSize !== 'number' || !Number.isSafeInteger(compressedSize) || compressedSize < 0 ||
            typeof uncompressedSize !== 'number' || !Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0 ||
            typeof signature !== 'number' || !Number.isInteger(signature) || signature < 0 || signature > 0xffffffff ||
            ('rawFilename' in file && !(rawFilename instanceof Uint8Array))
        ) {
            return null;
        }
        if (compressionMethod === 0 && compressedSize !== uncompressedSize) { return null; }
        return {compressionMethod, compressedSize, uncompressedSize, signature};
    }

    /**
     * @param {Uint8Array} bytes
     * @returns {{start: number, end: number}|null}
     */
    _getJsonArrayContentSpan(bytes) {
        let start = 0;
        while (start < bytes.length && this._isJsonWhitespaceByte(bytes[start])) { ++start; }
        if (start >= bytes.length || bytes[start] !== 0x5b) { return null; }
        let end = bytes.length;
        while (end > start && this._isJsonWhitespaceByte(bytes[end - 1])) { --end; }
        return end > start && bytes[end - 1] === 0x5d ? {start: start + 1, end: end - 1} : null;
    }

    /**
     * @param {number} value
     * @returns {boolean}
     */
    _isJsonWhitespaceByte(value) {
        return value === 0x20 || value === 0x09 || value === 0x0a || value === 0x0d;
    }

    /** @returns {number|undefined} */
    static getDeviceMemory() {
        const deviceMemory = /** @type {unknown} */ (
            typeof navigator === 'undefined' ? void 0 : Reflect.get(navigator, 'deviceMemory')
        );
        return typeof deviceMemory === 'number' ? deviceMemory : void 0;
    }
}
