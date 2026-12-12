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

import {getImageMediaTypeFromFileName} from '../media/media-util.js';
import {DictionarySourceIntegrityError} from './dictionary-source-integrity-error.js';
import {RAW_ZIP_BATCH_MAX_FILES, RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES, RAW_ZIP_BATCH_MAX_RANGE_BYTES} from './term-bank-source-pipeline.js';
import {validateCompressedZipMediaBatchWasm} from './term-bank-wasm-parser.js';
// eslint-disable-next-line @stylistic/semi
import {createGenerationMediaIndexWriter} from './dictionary-generation-media-store.js'

export const MIN_SOURCE_ZIP_IMAGE_COUNT = 8192;

export const PARALLEL_SOURCE_ZIP_MEDIA_MIN_COUNT = 32768;

const MIN_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_PACKED_MEDIA_BYTES = 256 * 1024 * 1024;
const PACKED_MEDIA_WINDOW_BYTES = 16 * 1024 * 1024;
const MAX_PARALLEL_SOURCE_ZIP_MEDIA_SLICES = 4;
const MAX_PREFETCH_MEDIA_WINDOWS_SINGLE = 3;
const MAX_PREFETCH_MEDIA_WINDOWS_PARALLEL = 2;
const ZIP_LOCAL_HEADER_BYTES = 30;
const ZIP_LOCAL_HEADER_SIGNATURE = 0x04034b50;
const MAX_RELATIVE_RANGE_OVERHEAD = 1 / 8;

/**
 * Read only the final image's local header and name to bound a speculative
 * complete media span before payload CRC validation begins.
 * @param {Blob} archive
 * @param {import('@zip.js/zip.js').Entry} file
 * @param {number} rangeStart
 * @param {number} maxSpan
 * @returns {Promise<number|null>}
 */
async function getEarlySourceMediaSpanEnd(archive, file, rangeStart, maxSpan) {
    const {offset, rawFilename, compressedSize, compressionMethod} = file;
    if (!(rawFilename instanceof Uint8Array)) { return null; }
    const headerEnd = offset + ZIP_LOCAL_HEADER_BYTES + rawFilename.byteLength;
    if (!Number.isSafeInteger(headerEnd) || headerEnd > archive.size) { return null; }
    let headerBuffer;
    try {
        headerBuffer = await archive.slice(offset, headerEnd).arrayBuffer();
    } catch (_) {
        return null;
    }
    if (headerBuffer.byteLength !== headerEnd - offset) { return null; }
    const header = new DataView(headerBuffer);
    if (
        header.getUint32(0, true) !== ZIP_LOCAL_HEADER_SIGNATURE ||
        (header.getUint16(6, true) & 0x1) !== 0 ||
        header.getUint16(8, true) !== compressionMethod
    ) {
        return null;
    }
    const filenameLength = header.getUint16(26, true);
    const extraFieldLength = header.getUint16(28, true);
    if (filenameLength !== rawFilename.byteLength) { return null; }
    const filename = new Uint8Array(headerBuffer, ZIP_LOCAL_HEADER_BYTES, filenameLength);
    for (let i = 0; i < filenameLength; ++i) {
        if (filename[i] !== rawFilename[i]) { return null; }
    }
    const end = offset + ZIP_LOCAL_HEADER_BYTES + filenameLength + extraFieldLength + compressedSize;
    if (!Number.isSafeInteger(end) || end <= rangeStart || end > archive.size || end - rangeStart > maxSpan) { return null; }
    return end;
}

/**
 * Computes the exclusive end index of the next logical media batch starting at
 * `start`. Shared by window coalescing and batch consumption so coalesced
 * physical read windows always end on exact logical batch boundaries.
 * @param {import('@zip.js/zip.js').Entry[]} files
 * @param {number} start
 * @param {number} limit
 * @returns {{end: number, unpackedBytes: number}}
 */
function getNextMediaBatchEnd(files, start, limit) {
    let end = start;
    let packedBytes = 0;
    let unpackedBytes = 0;
    while (end < limit && end - start < RAW_ZIP_BATCH_MAX_FILES) {
        const compressedSize = files[end].compressedSize;
        const uncompressedLength = files[end].uncompressedSize;
        if (
            packedBytes + compressedSize > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES ||
            unpackedBytes + uncompressedLength > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES
        ) {
            break;
        }
        packedBytes += compressedSize;
        unpackedBytes += uncompressedLength;
        ++end;
    }
    return {end, unpackedBytes};
}

/**
 * Computes the exclusive end index of the next logical media batch for a packed
 * TypedArray slice.
 * @param {Uint32Array} compressedSizes
 * @param {Uint32Array} uncompressedSizes
 * @param {number} start
 * @param {number} count
 * @returns {{end: number, unpackedBytes: number}}
 */
function getNextPackedSliceBatchEnd(compressedSizes, uncompressedSizes, start, count) {
    let end = start;
    let packedBytes = 0;
    let unpackedBytes = 0;
    while (end < count && end - start < RAW_ZIP_BATCH_MAX_FILES) {
        const cSize = compressedSizes[end];
        const uSize = uncompressedSizes[end];
        if (
            packedBytes + cSize > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES ||
            unpackedBytes + uSize > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES
        ) {
            break;
        }
        packedBytes += cSize;
        unpackedBytes += uSize;
        ++end;
    }
    return {end, unpackedBytes};
}

/**
 * Bounds a contiguous physical media read window covering two or more complete
 * logical batches up to PACKED_MEDIA_WINDOW_BYTES (10 MiB).
 * @param {import('@zip.js/zip.js').Entry[]} files
 * @param {number} start
 * @param {number} limit
 * @param {number} earlySpanEnd
 * @returns {{endIndex: number, windowEnd: number}|null}
 */
function getCoalescedMediaWindow(files, start, limit, earlySpanEnd) {
    const startOffset = files[start].offset;
    let nextOffset = startOffset;
    let endIndex = start;
    let batchCount = 0;
    while (endIndex < limit) {
        const {end: batchEnd} = getNextMediaBatchEnd(files, endIndex, limit);
        if (batchEnd <= endIndex) { break; }
        let batchNextOffset = nextOffset;
        let fits = true;
        for (let i = endIndex; i < batchEnd; ++i) {
            const {offset, rawFilename, compressedSize} = files[i];
            if (offset !== batchNextOffset) {
                fits = false;
                break;
            }
            batchNextOffset += ZIP_LOCAL_HEADER_BYTES + rawFilename.byteLength + compressedSize;
            if (batchNextOffset - startOffset > PACKED_MEDIA_WINDOW_BYTES) {
                fits = false;
                break;
            }
        }
        if (!fits) { break; }
        // The final local header is already known. Exclude the final batch when
        // its computed span omits a local extra field so ordinary retry handles it.
        if (batchEnd === files.length && batchNextOffset !== earlySpanEnd) {
            break;
        }
        nextOffset = batchNextOffset;
        endIndex = batchEnd;
        ++batchCount;
    }
    if (batchCount < 2) { return null; }
    return {endIndex, windowEnd: nextOffset};
}

/**
 * Bounds a contiguous physical media read window covering two or more complete
 * logical batches for a packed TypedArray slice.
 * @param {Float64Array} offsets
 * @param {Uint32Array} compressedSizes
 * @param {Uint32Array} uncompressedSizes
 * @param {Uint32Array} rawFilenameOffsets
 * @param {number} start
 * @param {number} count
 * @param {boolean} isArchiveTail
 * @param {number} earlySpanEnd
 * @returns {{endIndex: number, windowEnd: number}|null}
 */
function getCoalescedPackedSliceWindow(offsets, compressedSizes, uncompressedSizes, rawFilenameOffsets, start, count, isArchiveTail, earlySpanEnd) {
    const startOffset = offsets[start];
    let nextOffset = startOffset;
    let endIndex = start;
    let batchCount = 0;
    while (endIndex < count) {
        const {end: batchEnd} = getNextPackedSliceBatchEnd(compressedSizes, uncompressedSizes, endIndex, count);
        if (batchEnd <= endIndex) { break; }
        let batchNextOffset = nextOffset;
        let fits = true;
        for (let i = endIndex; i < batchEnd; ++i) {
            const offset = offsets[i];
            if (offset !== batchNextOffset) {
                fits = false;
                break;
            }
            const fnLen = rawFilenameOffsets[i + 1] - rawFilenameOffsets[i];
            batchNextOffset += ZIP_LOCAL_HEADER_BYTES + fnLen + compressedSizes[i];
            if (batchNextOffset - startOffset > PACKED_MEDIA_WINDOW_BYTES) {
                fits = false;
                break;
            }
        }
        if (!fits) { break; }
        if (batchEnd === count && isArchiveTail && batchNextOffset !== earlySpanEnd) {
            break;
        }
        nextOffset = batchNextOffset;
        endIndex = batchEnd;
        ++batchCount;
    }
    if (batchCount < 2) { return null; }
    return {endIndex, windowEnd: nextOffset};
}

/**
 * @typedef {{
 *     archive: Blob,
 *     rangeStart: number,
 *     earlySpanEnd: number,
 *     maxSpan: number,
 *     isArchiveTail: boolean,
 *     offsets: Float64Array,
 *     compressedSizes: Uint32Array,
 *     uncompressedSizes: Uint32Array,
 *     compressionMethods: Uint8Array,
 *     signatures: Uint32Array,
 *     rawFilenamesData: Uint8Array,
 *     rawFilenameOffsets: Uint32Array,
 * }} PackedSourceZipMediaSliceRequest
 */
/**
 * @typedef {{
 *     packedOffsets: Float64Array,
 *     packedLengths: Uint32Array,
 *     uncompressedLengths: Uint32Array,
 *     compressionMethods: Uint8Array,
 *     signatures: Uint32Array,
 *     rangeEnd: number,
 *     readMs: number,
 *     validationMs: number,
 *     rangeReadCount: number,
 *     rangeReadBytes: number,
 *     uncompressedBytes: number,
 * }} PackedSourceZipMediaSliceResult
 */
/** @typedef {(offset: number, data: Blob|Uint8Array, expectedTotalBytes: number) => void} EmitValidatedMediaRange */
/** @typedef {(request: PackedSourceZipMediaSliceRequest, onValidatedRange?: EmitValidatedMediaRange, signal?: AbortSignal) => Promise<PackedSourceZipMediaSliceResult|null>} ValidateSourceZipMediaSlice */

/**
 * Packs a contiguous slice of pre-validated ZIP entries into transferable flat TypedArrays.
 * @param {Blob} archive
 * @param {import('@zip.js/zip.js').Entry[]} files
 * @param {number} start
 * @param {number} end
 * @param {number} rangeStart
 * @param {number} earlySpanEnd
 * @param {number} maxSpan
 * @returns {PackedSourceZipMediaSliceRequest}
 */
function packSourceZipMediaSlice(archive, files, start, end, rangeStart, earlySpanEnd, maxSpan) {
    const count = end - start;
    const offsets = new Float64Array(count);
    const compressedSizes = new Uint32Array(count);
    const uncompressedSizes = new Uint32Array(count);
    const compressionMethods = new Uint8Array(count);
    const signatures = new Uint32Array(count);
    const rawFilenameOffsets = new Uint32Array(count + 1);
    let totalNameBytes = 0;
    for (let i = 0; i < count; ++i) {
        const file = files[start + i];
        offsets[i] = file.offset;
        compressedSizes[i] = file.compressedSize;
        uncompressedSizes[i] = file.uncompressedSize;
        compressionMethods[i] = file.compressionMethod;
        signatures[i] = file.signature >>> 0;
        rawFilenameOffsets[i] = totalNameBytes;
        totalNameBytes += file.rawFilename.byteLength;
    }
    rawFilenameOffsets[count] = totalNameBytes;
    const rawFilenamesData = new Uint8Array(totalNameBytes);
    for (let i = 0; i < count; ++i) {
        rawFilenamesData.set(files[start + i].rawFilename, rawFilenameOffsets[i]);
    }
    return {
        archive,
        rangeStart,
        earlySpanEnd,
        maxSpan,
        isArchiveTail: end === files.length,
        offsets,
        compressedSizes,
        uncompressedSizes,
        compressionMethods,
        signatures,
        rawFilenamesData,
        rawFilenameOffsets,
    };
}

/**
 * Drains and ignores errors from queued window-prefetch promises.
 * @param {Array<{promise: Promise<unknown>}>} queue
 * @returns {Promise<void>}
 */
async function drainWindowPrefetchQueue(queue) {
    while (queue.length > 0) {
        const item = queue.shift();
        if (item !== void 0) {
            await item.promise.catch(() => {});
        }
    }
}

/**
 * Validates ZIP local headers, filenames, lengths, and WASM DEFLATE+CRC32 for a
 * flat-packed entry slice using 3-deep 8 MiB coalesced window prefetching.
 * @param {PackedSourceZipMediaSliceRequest} request
 * @param {() => void} [checkCancellation]
 * @param {EmitValidatedMediaRange} [onValidatedRange]
 * @returns {Promise<PackedSourceZipMediaSliceResult|null>}
 */
export async function validatePackedSourceZipMediaSlice(request, checkCancellation = () => {}, onValidatedRange) {
    const {
        archive,
        rangeStart,
        earlySpanEnd,
        maxSpan,
        isArchiveTail,
        offsets,
        compressedSizes,
        uncompressedSizes,
        compressionMethods,
        signatures,
        rawFilenamesData,
        rawFilenameOffsets,
    } = request;
    const count = offsets.length;
    if (count === 0) { return null; }

    const packedOffsets = new Float64Array(count);
    const packedLengths = new Uint32Array(count);
    const uncompressedLengths = new Uint32Array(count);
    const outMethods = new Uint8Array(count);
    const outSignatures = new Uint32Array(count);

    let sliceRangeEnd = offsets[0];
    let emittedUpTo = offsets[0];
    const expectedTotalBytes = earlySpanEnd - rangeStart;
    let readMs = 0;
    let validationMs = 0;
    let rangeReadCount = 0;
    let rangeReadBytes = 0;
    let uncompressedBytes = 0;

    /** @type {{offset: number, endIndex: number, bytes: Uint8Array}|null} */
    let activeWindow = null;
    /** @type {Array<{startIndex: number, endIndex: number, offset: number, requestedBytes: number, promise: Promise<Uint8Array|null>}>} */
    const prefetchQueue = [];
    let prefetchCursor = 0;
    let prefetchEnabled = true;

    const drainPrefetchQueue = () => drainWindowPrefetchQueue(prefetchQueue);

    const fillPrefetchQueue = () => {
        if (!prefetchEnabled) { return; }
        while (prefetchQueue.length < MAX_PREFETCH_MEDIA_WINDOWS_PARALLEL && prefetchCursor < count) {
            checkCancellation();
            const plan = getCoalescedPackedSliceWindow(
                offsets,
                compressedSizes,
                uncompressedSizes,
                rawFilenameOffsets,
                prefetchCursor,
                count,
                isArchiveTail,
                earlySpanEnd,
            );
            if (plan === null) {
                prefetchEnabled = false;
                break;
            }
            const pos = offsets[prefetchCursor];
            const len = plan.windowEnd - pos;
            if (!Number.isSafeInteger(pos) || pos < 0 || !Number.isSafeInteger(len) || len <= 0 || pos > archive.size - len) {
                prefetchEnabled = false;
                break;
            }
            const promise = archive.slice(pos, pos + len).arrayBuffer()
                .then((buf) => (buf.byteLength === len ? new Uint8Array(buf) : null))
                .catch(() => null);
            void promise.catch(() => {});
            prefetchQueue.push({
                startIndex: prefetchCursor,
                endIndex: plan.endIndex,
                offset: pos,
                requestedBytes: len,
                promise,
            });
            prefetchCursor = plan.endIndex;
        }
    };

    /**
     * @param {number} idx
     * @returns {string}
     */
    const decodeEntryName = (idx) => new TextDecoder().decode(
        rawFilenamesData.subarray(rawFilenameOffsets[idx], rawFilenameOffsets[idx + 1]),
    );

    const archiveSize = archive.size;
    try {
        fillPrefetchQueue();
        for (let start = 0; start < count;) {
            checkCancellation();
            const {end, unpackedBytes} = getNextPackedSliceBatchEnd(compressedSizes, uncompressedSizes, start, count);
            if (end === start) { return null; }

            const readStart = Date.now();
            if (activeWindow !== null && end > activeWindow.endIndex) {
                activeWindow = null;
            }
            if (activeWindow === null && prefetchQueue.length > 0 && prefetchQueue[0].startIndex === start) {
                const nextItem = prefetchQueue.shift();
                if (nextItem !== void 0) {
                    const bytes = await nextItem.promise;
                    if (nextItem.requestedBytes > 0) {
                        ++rangeReadCount;
                        rangeReadBytes += nextItem.requestedBytes;
                    }
                    if (bytes !== null && end <= nextItem.endIndex) {
                        activeWindow = {offset: nextItem.offset, endIndex: nextItem.endIndex, bytes};
                    }
                    if (activeWindow !== null) {
                        fillPrefetchQueue();
                    }
                }
            }

            const firstOffset = offsets[start];
            let baseOffset = firstOffset;
            /** @type {Uint8Array|null} */
            let batchBytes = null;
            let usedWindow = false;
            if (activeWindow !== null) {
                const offsetInWindow = firstOffset - activeWindow.offset;
                if (offsetInWindow >= 0 && offsetInWindow <= activeWindow.bytes.byteLength) {
                    batchBytes = activeWindow.bytes.subarray(offsetInWindow);
                    usedWindow = true;
                }
            }
            if (batchBytes === null) {
                let maxUpperEnd = firstOffset;
                for (let i = start; i < end; ++i) {
                    const fnLen = rawFilenameOffsets[i + 1] - rawFilenameOffsets[i];
                    const upperEnd = offsets[i] + Math.min(archiveSize - offsets[i], ZIP_LOCAL_HEADER_BYTES + fnLen + 0xffff + compressedSizes[i]);
                    if (upperEnd > maxUpperEnd) { maxUpperEnd = upperEnd; }
                }
                const boundedEnd = Math.min(archiveSize, maxUpperEnd);
                const rangeLen = boundedEnd - firstOffset;
                if (!Number.isSafeInteger(rangeLen) || rangeLen <= 0 || rangeLen > RAW_ZIP_BATCH_MAX_RANGE_BYTES) {
                    return null;
                }
                const buf = await archive.slice(firstOffset, boundedEnd).arrayBuffer();
                if (buf.byteLength !== rangeLen) { return null; }
                batchBytes = new Uint8Array(buf);
                ++rangeReadCount;
                rangeReadBytes += rangeLen;
            }

            const batchLen = end - start;
            /** @type {Array<{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number}>} */
            const batchSources = new Array(batchLen);
            const batchArchiveOffsets = new Float64Array(batchLen);

            for (;;) {
                const view = new DataView(batchBytes.buffer, batchBytes.byteOffset, batchBytes.byteLength);
                let retry = false;
                for (let k = 0; k < batchLen; ++k) {
                    const idx = start + k;
                    const offset = offsets[idx];
                    const headerOffset = offset - baseOffset;
                    if (
                        headerOffset < 0 ||
                        headerOffset > batchBytes.byteLength - ZIP_LOCAL_HEADER_BYTES ||
                        view.getUint32(headerOffset, true) !== ZIP_LOCAL_HEADER_SIGNATURE
                    ) {
                        throw new DictionarySourceIntegrityError(`Raw ZIP local header is invalid for '${decodeEntryName(idx)}'`);
                    }
                    const localFlags = view.getUint16(headerOffset + 6, true);
                    const localCompressionMethod = view.getUint16(headerOffset + 8, true);
                    const method = /** @type {0|8} */ (compressionMethods[idx]);
                    if ((localFlags & 0x1) !== 0 || localCompressionMethod !== method) {
                        throw new DictionarySourceIntegrityError(`Raw ZIP local header disagrees with central metadata for '${decodeEntryName(idx)}'`);
                    }
                    const filenameLength = view.getUint16(headerOffset + 26, true);
                    const extraFieldLength = view.getUint16(headerOffset + 28, true);
                    const fnStart = rawFilenameOffsets[idx];
                    const fnLen = rawFilenameOffsets[idx + 1] - fnStart;
                    if (filenameLength !== fnLen) {
                        throw new DictionarySourceIntegrityError(`Raw ZIP local filename disagrees with central metadata for '${decodeEntryName(idx)}'`);
                    }
                    const localFilenameOffset = headerOffset + ZIP_LOCAL_HEADER_BYTES;
                    const dataOffset = localFilenameOffset + filenameLength + extraFieldLength;
                    const cSize = compressedSizes[idx];
                    const payloadEnd = dataOffset + cSize;
                    const absoluteDataOffset = offset + ZIP_LOCAL_HEADER_BYTES + filenameLength + extraFieldLength;
                    if (
                        !Number.isSafeInteger(payloadEnd) ||
                        !Number.isSafeInteger(absoluteDataOffset) ||
                        absoluteDataOffset > archiveSize ||
                        cSize > archiveSize - absoluteDataOffset
                    ) {
                        throw new DictionarySourceIntegrityError(`Raw ZIP payload is out of bounds for '${decodeEntryName(idx)}'`);
                    }
                    if (localFilenameOffset + filenameLength > batchBytes.byteLength) {
                        if (usedWindow) {
                            retry = true;
                            break;
                        }
                        throw new DictionarySourceIntegrityError(`Raw ZIP payload is out of bounds for '${decodeEntryName(idx)}'`);
                    }
                    for (let j = 0; j < filenameLength; ++j) {
                        if (batchBytes[localFilenameOffset + j] !== rawFilenamesData[fnStart + j]) {
                            throw new DictionarySourceIntegrityError(`Raw ZIP local filename disagrees with central metadata for '${decodeEntryName(idx)}'`);
                        }
                    }
                    if (payloadEnd > batchBytes.byteLength) {
                        if (usedWindow) {
                            retry = true;
                            break;
                        }
                        throw new DictionarySourceIntegrityError(`Raw ZIP payload is out of bounds for '${decodeEntryName(idx)}'`);
                    }
                    batchArchiveOffsets[k] = absoluteDataOffset;
                    batchSources[k] = {
                        bytes: batchBytes.subarray(dataOffset, payloadEnd),
                        compressionMethod: method,
                        compressedSize: cSize,
                        uncompressedSize: uncompressedSizes[idx],
                        signature: signatures[idx],
                    };
                }
                if (!retry) { break; }
                // Local extra field extended past the coalesced window; drop
                // prefetched windows and reread this batch with bounded slack.
                usedWindow = false;
                activeWindow = null;
                prefetchEnabled = false;
                await drainPrefetchQueue();
                checkCancellation();
                let maxUpperEnd = firstOffset;
                for (let i = start; i < end; ++i) {
                    const fnLen = rawFilenameOffsets[i + 1] - rawFilenameOffsets[i];
                    const upperEnd = offsets[i] + Math.min(archiveSize - offsets[i], ZIP_LOCAL_HEADER_BYTES + fnLen + 0xffff + compressedSizes[i]);
                    if (upperEnd > maxUpperEnd) { maxUpperEnd = upperEnd; }
                }
                const boundedEnd = Math.min(archiveSize, maxUpperEnd);
                const rangeLen = boundedEnd - firstOffset;
                if (!Number.isSafeInteger(rangeLen) || rangeLen <= 0 || rangeLen > RAW_ZIP_BATCH_MAX_RANGE_BYTES) {
                    return null;
                }
                const buf = await archive.slice(firstOffset, boundedEnd).arrayBuffer();
                if (buf.byteLength !== rangeLen) { return null; }
                baseOffset = firstOffset;
                batchBytes = new Uint8Array(buf);
                ++rangeReadCount;
                rangeReadBytes += rangeLen;
            }
            readMs += Math.max(0, Date.now() - readStart);

            const validationStart = Date.now();
            await validateCompressedZipMediaBatchWasm(batchSources);
            checkCancellation();
            validationMs += Math.max(0, Date.now() - validationStart);
            uncompressedBytes += unpackedBytes;

            for (let k = 0; k < batchLen; ++k) {
                const idx = start + k;
                if (offsets[idx] < sliceRangeEnd) { return null; }
                const source = batchSources[k];
                sliceRangeEnd = batchArchiveOffsets[k] + source.compressedSize;
                if (sliceRangeEnd - rangeStart > maxSpan) { return null; }
                let packedOffset = batchArchiveOffsets[k] - rangeStart;
                let packedLength = source.compressedSize;
                let method = source.compressionMethod;
                const uncompressedLength = source.uncompressedSize;
                const bodyOffset = getSingleStoredDeflateBodyOffset(source);
                if (bodyOffset !== 0) {
                    packedOffset += bodyOffset;
                    packedLength = uncompressedLength;
                    method = 0;
                }
                packedOffsets[idx] = packedOffset;
                packedLengths[idx] = packedLength;
                uncompressedLengths[idx] = uncompressedLength;
                outMethods[idx] = method;
                outSignatures[idx] = source.signature;
            }
            if (typeof onValidatedRange === 'function') {
                if (activeWindow !== null && usedWindow) {
                    if (end === activeWindow.endIndex) {
                        const winOffset = activeWindow.offset;
                        const winBytes = activeWindow.bytes;
                        activeWindow = null;
                        if (winOffset === emittedUpTo && winOffset + winBytes.byteLength === sliceRangeEnd) {
                            onValidatedRange(emittedUpTo - rangeStart, winBytes, expectedTotalBytes);
                            emittedUpTo = sliceRangeEnd;
                        } else if (sliceRangeEnd > emittedUpTo) {
                            const relStart = emittedUpTo - winOffset;
                            const relEnd = sliceRangeEnd - winOffset;
                            const payload = relStart >= 0 && relEnd <= winBytes.byteLength ?
                                winBytes.slice(relStart, relEnd) :
                                archive.slice(emittedUpTo, sliceRangeEnd);
                            onValidatedRange(emittedUpTo - rangeStart, payload, expectedTotalBytes);
                            emittedUpTo = sliceRangeEnd;
                        }
                    }
                } else if (sliceRangeEnd > emittedUpTo) {
                    const relStart = emittedUpTo - baseOffset;
                    const relEnd = sliceRangeEnd - baseOffset;
                    const payload = (
                        relStart === 0 &&
                        relEnd === batchBytes.byteLength &&
                        batchBytes.byteOffset === 0 &&
                        batchBytes.buffer instanceof ArrayBuffer &&
                        batchBytes.byteLength === batchBytes.buffer.byteLength
                    ) ?
                        batchBytes :
                        (relStart >= 0 && relEnd <= batchBytes.byteLength ?
                            batchBytes.slice(relStart, relEnd) :
                            archive.slice(emittedUpTo, sliceRangeEnd));
                    onValidatedRange(emittedUpTo - rangeStart, payload, expectedTotalBytes);
                    emittedUpTo = sliceRangeEnd;
                }
            }
            start = end;
        }
        if (typeof onValidatedRange === 'function' && sliceRangeEnd > emittedUpTo) {
            onValidatedRange(emittedUpTo - rangeStart, archive.slice(emittedUpTo, sliceRangeEnd), expectedTotalBytes);
            emittedUpTo = sliceRangeEnd;
        }
    } finally {
        await drainPrefetchQueue();
    }

    return {
        packedOffsets,
        packedLengths,
        uncompressedLengths,
        compressionMethods: outMethods,
        signatures: outSignatures,
        rangeEnd: sliceRangeEnd,
        readMs,
        validationMs,
        rangeReadCount,
        rangeReadBytes,
        uncompressedBytes,
    };
}

/** @typedef {{readMs: number, validationMs: number, rangeReadCount: number, rangeReadBytes: number, compressedBytes: number, uncompressedBytes: number}} SourceMediaMetrics */
/** @typedef {{blob: Blob, records: import('./dictionary-generation-media-store.js').SourceMediaRange[]} & SourceMediaMetrics} SourceMediaPack */
/** @typedef {{blob: Blob, plan: import('./dictionary-generation-media-store.js').GenerationMediaIndex} & SourceMediaMetrics} SourceMediaIndexPack */
/** @typedef {Array<{type: string, source: {path: string}}>|import('@zip.js/zip.js').Entry[]} SourceMediaFiles */

/* eslint-disable @stylistic/semi */
/**
 * Admit only a dense run of referenced, exact-name ZIP images. The output
 * keeps the request order and points into an immutable span of the original
 * archive. Optional journal-owned range staging can overlap payload validation;
 * publication still waits for validation and the final exact range plan.
 * @param {Blob} archive
 * @param {Array<{type: string, source: {path: string}}>} requirements
 * @param {import('dictionary-importer').ArchiveFileMap} fileMap
 * @param {import('./term-bank-source-pipeline.js').RawZipPayloadReader} reader
 * @param {() => void} checkCancellation
 * @returns {Promise<{blob: Blob, records: import('./dictionary-generation-media-store.js').SourceMediaRange[], readMs: number, validationMs: number, rangeReadCount: number, rangeReadBytes: number, compressedBytes: number, uncompressedBytes: number}|null>}
 */
export async function preparePackedSourceZipMedia(archive, requirements, fileMap, reader, checkCancellation) {
    return await preparePackedSourceZipMediaFiles(archive, requirements, fileMap, reader, checkCancellation)
}

/**
 * Pack entries already selected from the ZIP directory without constructing a
 * second path map or a requirement/source wrapper pair for every image.
 * The common packer still checks duplicate paths, metadata and every ZIP CRC.
 * @param {Blob} archive
 * @param {import('@zip.js/zip.js').Entry[]} files
 * @param {import('./term-bank-source-pipeline.js').RawZipPayloadReader} reader
 * @param {() => void} checkCancellation
 * @returns {ReturnType<typeof preparePackedSourceZipMedia>}
 */
export async function preparePackedSourceZipMediaEntries(archive, files, reader, checkCancellation) {
    return await preparePackedSourceZipMediaFiles(archive, files, null, reader, checkCancellation)
}

/**
 * Write verified payload ranges directly into the fixed numeric index instead
 * of retaining a second object per image until packing finishes. Dense entry
 * catalogs already have physical order; other inputs sort only references.
 * Unsupported namespaces leave the ordinary resolver available.
 * @param {Blob} archive
 * @param {import('@zip.js/zip.js').Entry[]} files
 * @param {import('./term-bank-source-pipeline.js').RawZipPayloadReader} reader
 * @param {() => void} checkCancellation
 * @param {(geometry: Omit<import('./dictionary-generation-media-store.js').GenerationMediaDescriptor, 'dataBytes'>, offset: number, data: Blob|Uint8Array, expectedTotalBytes?: number) => void} [onRangeReady]
 * @param {ValidateSourceZipMediaSlice} [validateSlice]
 * @param {boolean} [streamValidatedWindowBytes]
 * @param {number} [parallelSliceCount]
 * @returns {Promise<SourceMediaIndexPack|null>}
 */
export async function preparePackedSourceZipMediaIndex(archive, files, reader, checkCancellation, onRangeReady, validateSlice, streamValidatedWindowBytes = false, parallelSliceCount = 2) {
    let orderedFiles = files
    for (let i = 1; i < files.length; ++i) {
        if (files[i].offset < files[i - 1].offset) {
            orderedFiles = [...files].sort((a, b) => a.offset - b.offset)
            break
        }
    }
    return await preparePackedSourceZipMediaFiles(archive, orderedFiles, null, reader, checkCancellation, true, onRangeReady, validateSlice, streamValidatedWindowBytes, parallelSliceCount)
}

/* eslint-enable @stylistic/semi */

/**
 * @overload
 * @param {Blob} archive
 * @param {SourceMediaFiles} sources
 * @param {import('dictionary-importer').ArchiveFileMap|null} fileMap
 * @param {import('./term-bank-source-pipeline.js').RawZipPayloadReader} reader
 * @param {() => void} checkCancellation
 * @param {true} indexOutput
 * @param {(geometry: Omit<import('./dictionary-generation-media-store.js').GenerationMediaDescriptor, 'dataBytes'>, offset: number, data: Blob|Uint8Array, expectedTotalBytes?: number) => void} [onRangeReady]
 * @param {ValidateSourceZipMediaSlice} [validateSlice]
 * @param {boolean} [streamValidatedWindowBytes]
 * @param {number} [parallelSliceCount]
 * @returns {Promise<SourceMediaIndexPack|null>}
 */
/**
 * @overload
 * @param {Blob} archive
 * @param {SourceMediaFiles} sources
 * @param {import('dictionary-importer').ArchiveFileMap|null} fileMap
 * @param {import('./term-bank-source-pipeline.js').RawZipPayloadReader} reader
 * @param {() => void} checkCancellation
 * @param {false} [indexOutput]
 * @returns {Promise<SourceMediaPack|null>}
 */
/**
 * @param {Blob} archive
 * @param {SourceMediaFiles} sources
 * @param {import('dictionary-importer').ArchiveFileMap|null} fileMap
 * @param {import('./term-bank-source-pipeline.js').RawZipPayloadReader} reader
 * @param {() => void} checkCancellation
 * @param {boolean} [indexOutput]
 * @param {(geometry: Omit<import('./dictionary-generation-media-store.js').GenerationMediaDescriptor, 'dataBytes'>, offset: number, data: Blob|Uint8Array, expectedTotalBytes?: number) => void} [onRangeReady]
 * @param {ValidateSourceZipMediaSlice} [validateSlice]
 * @param {boolean} [streamValidatedWindowBytes]
 * @param {number} [parallelSliceCount]
 * @returns {Promise<SourceMediaPack|SourceMediaIndexPack|null>}
 */
async function preparePackedSourceZipMediaFiles(archive, sources, fileMap, reader, checkCancellation, indexOutput = false, onRangeReady, validateSlice, streamValidatedWindowBytes = false, parallelSliceCount = 2) {
    // eslint-disable-next-line @stylistic/semi
    if (sources.length < MIN_SOURCE_ZIP_IMAGE_COUNT || archive.size <= MIN_ARCHIVE_BYTES || !reader.supportsBatchReads()) { return null }

    /* eslint-disable @stylistic/semi */
    const indexFiles = indexOutput ? /** @type {import('@zip.js/zip.js').Entry[]} */ (sources) : null
    const indexWriter = indexFiles === null ? null : createGenerationMediaIndexWriter(indexFiles.length, (i) => indexFiles[i].filename)
    if (indexFiles !== null && indexWriter === null) { return null }
    const indexGeometry = indexWriter?.geometry() ?? null
    if (indexGeometry !== null && indexGeometry.prefix.startsWith('mdict-media/')) { return null }
    const records = []
    const paths = indexFiles === null ? new Set() : null
    let previousOffset = -1
    /* eslint-enable @stylistic/semi */
    let rangeStart = Infinity;
    let rangeEndLowerBound = 0;
    let compressedTotal = 0;
    for (const source of sources) {
        /* eslint-disable @stylistic/semi */
        let entry
        let path
        if (fileMap === null) {
            entry = /** @type {import('@zip.js/zip.js').Entry} */ (source)
            path = entry.filename
        } else {
            const requirement = /** @type {{type: string, source: {path: string}}} */ (source)
            if (requirement.type !== 'image' && requirement.type !== 'structured-content-image' && requirement.type !== 'image-reference') { return null }
            path = requirement.source.path
            entry = fileMap.get(path)
        }
        /* eslint-enable @stylistic/semi */
        const mediaType = indexGeometry !== null ? 'image' : getImageMediaTypeFromFileName(path);
        if (
            mediaType === null ||
            (indexGeometry === null && path.startsWith('mdict-media/')) ||
            typeof entry === 'undefined' ||
            entry.filename !== path ||
            'bytes' in entry ||
            paths?.has(path)
        ) {
            return null;
        }
        const file = /** @type {import('@zip.js/zip.js').Entry} */ (entry);
        const {offset, rawFilename, compressedSize, uncompressedSize, compressionMethod} = file;
        if (
            !Number.isSafeInteger(offset) || offset < 0 || offset >= archive.size ||
            !Number.isSafeInteger(compressedSize) || compressedSize < 0 || compressedSize > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES ||
            !Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0 || uncompressedSize > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES ||
            (compressionMethod !== 0 && compressionMethod !== 8) ||
            file.encrypted ||
            !(rawFilename instanceof Uint8Array) ||
            rawFilename.byteLength !== path.length || rawFilename.byteLength > 0xffff
        ) {
            return null;
        }
        /* eslint-disable @stylistic/semi */
        if (indexFiles !== null && offset <= previousOffset) { return null }
        previousOffset = offset
        /* eslint-enable @stylistic/semi */
        // A normalized UTF-8 alias or Unicode extra field can describe a
        // different logical pathname. Leave either to the general resolver.
        for (let i = 0; i < rawFilename.byteLength; ++i) {
            if (rawFilename[i] > 0x7f || rawFilename[i] !== path.charCodeAt(i)) { return null; }
        }
        const firstPossibleEnd = offset + ZIP_LOCAL_HEADER_BYTES + rawFilename.byteLength + compressedSize;
        if (firstPossibleEnd > archive.size) { return null; }
        rangeStart = Math.min(rangeStart, offset);
        rangeEndLowerBound = Math.max(rangeEndLowerBound, firstPossibleEnd);
        compressedTotal += compressedSize;
        /* eslint-disable @stylistic/semi */
        paths?.add(path)
        if (indexFiles === null) {
            records.push({
                path,
                mediaType,
                file,
                offset,
                compressedSize,
                uncompressedLength: uncompressedSize,
                compressionMethod,
                packedOffset: 0,
                packedLength: compressedSize,
                signature: file.signature,
            })
        }
        /* eslint-enable @stylistic/semi */
    }

    const maxSpan = Math.min(MAX_PACKED_MEDIA_BYTES, compressedTotal * (1 + MAX_RELATIVE_RANGE_OVERHEAD));
    if (rangeEndLowerBound - rangeStart > maxSpan) { return null; }

    /* eslint-disable @stylistic/semi */
    const byOffset = indexFiles === null ? [...records].sort((a, b) => a.offset - b.offset) : []
    const fileCount = indexFiles === null ? byOffset.length : indexFiles.length
    /* eslint-enable @stylistic/semi */
    let rangeEnd = rangeStart;
    let readMs = 0;
    let validationMs = 0;
    let rangeReadCount = 0;
    let rangeReadBytes = 0;
    let uncompressedBytes = 0;
    /** @type {number|null} */
    let stagedRangeStart = null;
    /** @type {number|null} */
    let stagedRangeEnd = null;
    let earlySpanEnd = null;
    let earlySpanBlob = null;
    let earlySpanReady = false;
    let streamValidatedWindows = false;
    let expectedTotalBytes = 0;
    if (onRangeReady !== void 0 && indexGeometry !== null && indexFiles !== null) {
        const lastFile = indexFiles[indexFiles.length - 1];
        if (lastFile !== void 0) {
            checkCancellation();
            const headerReadStart = Date.now();
            const earlySpan = await getEarlySourceMediaSpanEnd(archive, lastFile, rangeStart, maxSpan);
            readMs += Math.max(0, Date.now() - headerReadStart);
            ++rangeReadCount;
            rangeReadBytes += ZIP_LOCAL_HEADER_BYTES + lastFile.rawFilename.byteLength;
            checkCancellation();
            if (earlySpan !== null) {
                const blob = archive.slice(rangeStart, earlySpan);
                if (blob.size === earlySpan - rangeStart) {
                    earlySpanEnd = earlySpan;
                    earlySpanBlob = blob;
                    earlySpanReady = true;
                    expectedTotalBytes = earlySpan - rangeStart;
                    streamValidatedWindows = (
                        streamValidatedWindowBytes &&
                        fileCount >= PARALLEL_SOURCE_ZIP_MEDIA_MIN_COUNT &&
                        expectedTotalBytes > PACKED_MEDIA_WINDOW_BYTES
                    );
                    if (!streamValidatedWindows) {
                        onRangeReady(indexGeometry, 0, blob);
                    }
                }
            }
        }
    }
    const checkRawReadCancelled = () => {
        checkCancellation();
        return false;
    };
    const requestedSlices = Number.isInteger(parallelSliceCount) ?
        Math.max(2, Math.min(MAX_PARALLEL_SOURCE_ZIP_MEDIA_SLICES, parallelSliceCount)) :
        2;
    const useParallelSlice = (
        validateSlice !== void 0 &&
        indexFiles !== null &&
        earlySpanEnd !== null &&
        fileCount >= PARALLEL_SOURCE_ZIP_MEDIA_MIN_COUNT
    );
    const activeSliceCount = useParallelSlice ? Math.min(requestedSlices, Math.max(2, Math.floor(fileCount / 16384))) : 1;
    const firstSliceEnd = activeSliceCount > 1 ? Math.floor(fileCount / activeSliceCount) : fileCount;
    /** @type {Array<{start: number, end: number, emittedRange: boolean, emittedEnd: number, promise: Promise<PackedSourceZipMediaSliceResult|null>}>} */
    const helperSlices = [];
    const helperAbortController = typeof AbortController === 'function' ? new AbortController() : null;
    let helperRangeStopped = false;
    if (activeSliceCount > 1 && validateSlice !== void 0 && indexFiles !== null && earlySpanEnd !== null) {
        for (let s = 1; s < activeSliceCount; ++s) {
            const sliceStart = Math.floor((fileCount * s) / activeSliceCount);
            const sliceEnd = s + 1 === activeSliceCount ? fileCount : Math.floor((fileCount * (s + 1)) / activeSliceCount);
            if (sliceEnd <= sliceStart) { continue; }
            const sliceState = {
                start: sliceStart,
                end: sliceEnd,
                emittedRange: false,
                emittedEnd: indexFiles[sliceStart].offset,
                promise: /** @type {Promise<PackedSourceZipMediaSliceResult|null>} */ (Promise.resolve(null)),
            };
            const sliceRequest = packSourceZipMediaSlice(archive, indexFiles, sliceStart, sliceEnd, rangeStart, earlySpanEnd, maxSpan);
            const onSliceRange = streamValidatedWindows && onRangeReady !== void 0 && indexGeometry !== null ?
                (/** @type {number} */ offset, /** @type {Blob|Uint8Array} */ data, /** @type {number} */ total) => {
                    if (helperRangeStopped || helperAbortController?.signal.aborted === true) { return; }
                    const dataLength = data instanceof Uint8Array ? data.byteLength : data.size;
                    sliceState.emittedRange = true;
                    sliceState.emittedEnd = Math.max(sliceState.emittedEnd, rangeStart + offset + dataLength);
                    onRangeReady(indexGeometry, offset, data, total);
                } :
                void 0;
            sliceState.promise = Promise.resolve().then(() => validateSlice(sliceRequest, onSliceRange, helperAbortController?.signal));
            void sliceState.promise.catch(() => {});
            helperSlices.push(sliceState);
        }
    }
    /**
     * Processes a contiguous index range [rangeBegin..rangeLimit) using 3-deep
     * 16 MiB coalesced window prefetching when earlySpanEnd is available.
     * @param {number} rangeBegin
     * @param {number} rangeLimit
     * @param {boolean} [emitValidatedWindows]
     * @param {number|null} [initialEmittedUpTo]
     * @returns {Promise<boolean>}
     */
    const processRange = async (rangeBegin, rangeLimit, emitValidatedWindows = streamValidatedWindows, initialEmittedUpTo = null) => {
        /** @type {{endIndex: number, window: object}|null} */
        let activeWindow = null;
        let emittedUpTo = initialEmittedUpTo ?? (rangeBegin === 0 ? rangeStart : rangeEnd);
        /** @type {Array<{startIndex: number, endIndex: number, promise: Promise<{window: object|null, requestedBytes: number}>}>} */
        const prefetchQueue = [];
        let prefetchCursor = rangeBegin;
        let prefetchEnabled = indexFiles !== null && earlySpanEnd !== null;
        const drainPrefetchQueue = () => drainWindowPrefetchQueue(prefetchQueue);
        const maxPrefetchWindows = useParallelSlice ? MAX_PREFETCH_MEDIA_WINDOWS_PARALLEL : MAX_PREFETCH_MEDIA_WINDOWS_SINGLE;
        const fillPrefetchQueue = () => {
            if (!prefetchEnabled || indexFiles === null || earlySpanEnd === null) { return; }
            while (prefetchQueue.length < maxPrefetchWindows && prefetchCursor < rangeLimit) {
                checkCancellation();
                const plan = getCoalescedMediaWindow(indexFiles, prefetchCursor, rangeLimit, earlySpanEnd);
                if (plan === null) {
                    prefetchEnabled = false;
                    break;
                }
                const position = indexFiles[prefetchCursor].offset;
                const promise = /** @type {Promise<{window: object|null, requestedBytes: number}>} */ (
                    /** @type {unknown} */ (reader.createPackedMediaWindow(archive, position, plan.windowEnd - position, checkCancellation))
                );
                void promise.catch(() => {});
                prefetchQueue.push({startIndex: prefetchCursor, endIndex: plan.endIndex, promise});
                prefetchCursor = plan.endIndex;
            }
        };
        try {
            fillPrefetchQueue();
            for (let start = rangeBegin; start < rangeLimit;) {
                checkCancellation();
                let end = start;
                let packedBytes = 0;
                let unpackedBytes = 0;
                while (end < rangeLimit && end - start < RAW_ZIP_BATCH_MAX_FILES) {
                    /* eslint-disable @stylistic/semi */
                    const compressedSize = indexFiles === null ? byOffset[end].compressedSize : indexFiles[end].compressedSize
                    const uncompressedLength = indexFiles === null ? byOffset[end].uncompressedLength : indexFiles[end].uncompressedSize
                    /* eslint-enable @stylistic/semi */
                    if (
                        packedBytes + compressedSize > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES ||
                        unpackedBytes + uncompressedLength > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES
                    ) {
                        break;
                    }
                    packedBytes += compressedSize;
                    unpackedBytes += uncompressedLength;
                    ++end;
                }

                const readStart = Date.now();
                // eslint-disable-next-line @stylistic/semi
                const files = indexFiles === null ? byOffset.slice(start, end).map(({file}) => file) : indexFiles.slice(start, end)
                // eslint-disable-next-line @stylistic/semi
                const offsets = indexFiles === null ? null : files.map(({offset}) => offset)
                // Large-Blob reads use bounded coalesced ranges. Keep payload subviews
                // into that range through validation instead of allocating one owned
                // byte array per image; the validator copies bytes into its WASM arena.
                if (activeWindow !== null && end > activeWindow.endIndex) {
                    activeWindow = null;
                }
                if (activeWindow === null && indexFiles !== null && earlySpanEnd !== null) {
                    if (prefetchQueue.length > 0 && prefetchQueue[0].startIndex === start) {
                        const pending = prefetchQueue.shift();
                        if (pending !== void 0) {
                            const prepared = await pending.promise;
                            if (prepared.requestedBytes > 0) {
                                ++rangeReadCount;
                                rangeReadBytes += prepared.requestedBytes;
                            }
                            if (prepared.window !== null && end <= pending.endIndex) {
                                activeWindow = {endIndex: pending.endIndex, window: prepared.window};
                            }
                            if (activeWindow !== null) {
                                fillPrefetchQueue();
                            }
                        }
                    } else if (prefetchEnabled && end < rangeLimit) {
                        await drainPrefetchQueue();
                        prefetchCursor = start;
                        const plan = getCoalescedMediaWindow(indexFiles, start, rangeLimit, earlySpanEnd);
                        if (plan !== null && end <= plan.endIndex) {
                            const position = indexFiles[start].offset;
                            const prepared = /** @type {{window: object|null, requestedBytes: number}} */ (
                                /** @type {unknown} */ (await reader.createPackedMediaWindow(archive, position, plan.windowEnd - position, checkCancellation))
                            );
                            if (prepared.requestedBytes > 0) {
                                ++rangeReadCount;
                                rangeReadBytes += prepared.requestedBytes;
                            }
                            if (prepared.window !== null) {
                                activeWindow = {endIndex: plan.endIndex, window: prepared.window};
                                prefetchCursor = plan.endIndex;
                                fillPrefetchQueue();
                            }
                        }
                    }
                }
                let batchWindow = activeWindow?.window ?? null;
                let batch = await reader.readBatch(files, void 0, checkRawReadCancelled, true, batchWindow);
                if (batch === null && batchWindow !== null) {
                    // Discard the window before repeating the same logical batch. Its
                    // physical attempt has already been recorded, even on a miss.
                    batchWindow = null;
                    activeWindow = null;
                    prefetchEnabled = false;
                    await drainPrefetchQueue();
                    checkCancellation();
                    batch = await reader.readBatch(files, void 0, checkRawReadCancelled, true);
                }
                if (batch === null || batch.sources.length !== files.length) { return false; }
                readMs += Math.max(0, Date.now() - readStart);
                rangeReadCount += batch.rangeReadCount;
                rangeReadBytes += batch.rangeReadBytes;
                if (!earlySpanReady && onRangeReady !== void 0 && indexGeometry !== null) {
                    const first = batch.sources[0];
                    const last = batch.sources[batch.sources.length - 1];
                    if (first === void 0 || last === void 0 || (stagedRangeEnd !== null && first.archiveOffset < stagedRangeEnd)) { return false; }
                    if (stagedRangeStart === null) {
                        stagedRangeStart = rangeStart;
                        stagedRangeEnd = rangeStart;
                    }
                    const rangePosition = stagedRangeEnd;
                    if (rangePosition === null) { return false; }
                    const nextRangeEnd = last.archiveOffset + last.compressedSize;
                    if (
                        !Number.isSafeInteger(nextRangeEnd) || nextRangeEnd <= rangePosition || nextRangeEnd > archive.size ||
                        nextRangeEnd - rangeStart > maxSpan
                    ) { return false; }
                    const offset = rangePosition - stagedRangeStart;
                    onRangeReady(indexGeometry, offset, archive.slice(rangePosition, nextRangeEnd));
                    stagedRangeEnd = nextRangeEnd;
                }
                const validationStart = Date.now();
                await validateCompressedZipMediaBatchWasm(batch.sources);
                checkCancellation();
                validationMs += Math.max(0, Date.now() - validationStart);
                uncompressedBytes += unpackedBytes;

                for (let i = 0; i < batch.sources.length; ++i) {
                    /* eslint-disable @stylistic/semi */
                    const record = indexFiles === null ? byOffset[start + i] : null
                    const source = batch.sources[i];
                    if (source.file !== files[i] || (offsets === null ? byOffset[start + i].offset : offsets[i]) < rangeEnd) { return false }
                    rangeEnd = source.archiveOffset + source.compressedSize;
                    if (rangeEnd - rangeStart > maxSpan) { return false; }
                    let packedOffset = source.archiveOffset - rangeStart
                    let packedLength = record === null ? source.compressedSize : record.packedLength
                    let compressionMethod = record === null ? source.compressionMethod : record.compressionMethod
                    const uncompressedLength = record === null ? source.uncompressedSize : record.uncompressedLength
                    const bodyOffset = getSingleStoredDeflateBodyOffset(source);
                    if (bodyOffset !== 0) {
                        // The validator verified the real decoded bytes and CRC. One
                        // exact stored block is already byte-identical to its output.
                        packedOffset += bodyOffset
                        packedLength = uncompressedLength
                        compressionMethod = 0
                    }
                    if (record === null) {
                        if (indexWriter === null || !indexWriter.write(start + i, source.filename, packedOffset, packedLength, uncompressedLength, compressionMethod, source.signature)) { return false }
                    } else {
                        record.packedOffset = packedOffset
                        record.packedLength = packedLength
                        record.compressionMethod = compressionMethod
                    }
                    /* eslint-enable @stylistic/semi */
                }
                if (emitValidatedWindows && onRangeReady !== void 0 && indexGeometry !== null) {
                    if (activeWindow !== null && batchWindow !== null) {
                        if (end === activeWindow.endIndex) {
                            const taken = reader.takePackedMediaWindowBytes(activeWindow.window);
                            activeWindow = null;
                            if (taken !== null && taken.offset === emittedUpTo && taken.offset + taken.bytes.byteLength === rangeEnd) {
                                onRangeReady(indexGeometry, emittedUpTo - rangeStart, taken.bytes, expectedTotalBytes);
                                emittedUpTo = rangeEnd;
                            } else if (rangeEnd > emittedUpTo) {
                                const relStart = taken === null ? -1 : emittedUpTo - taken.offset;
                                const relEnd = taken === null ? -1 : rangeEnd - taken.offset;
                                const payload = taken !== null && relStart >= 0 && relEnd <= taken.bytes.byteLength ?
                                    taken.bytes.slice(relStart, relEnd) :
                                    archive.slice(emittedUpTo, rangeEnd);
                                onRangeReady(indexGeometry, emittedUpTo - rangeStart, payload, expectedTotalBytes);
                                emittedUpTo = rangeEnd;
                            }
                        }
                    } else if (rangeEnd > emittedUpTo) {
                        onRangeReady(indexGeometry, emittedUpTo - rangeStart, archive.slice(emittedUpTo, rangeEnd), expectedTotalBytes);
                        emittedUpTo = rangeEnd;
                    }
                }
                start = end;
            }
            if (emitValidatedWindows && onRangeReady !== void 0 && indexGeometry !== null && rangeEnd > emittedUpTo) {
                onRangeReady(indexGeometry, emittedUpTo - rangeStart, archive.slice(emittedUpTo, rangeEnd), expectedTotalBytes);
                emittedUpTo = rangeEnd;
            }
            return true;
        } finally {
            await drainPrefetchQueue();
        }
    };

    let primaryOk = false;
    /** @type {unknown} */
    let primaryError = null;
    let hasPrimaryError = false;
    try {
        primaryOk = await processRange(0, firstSliceEnd);
    } catch (error) {
        primaryError = error;
        hasPrimaryError = true;
    }

    if (hasPrimaryError || !primaryOk) {
        helperRangeStopped = true;
        helperAbortController?.abort();
    }

    /** @type {Array<{result: PackedSourceZipMediaSliceResult|null, error: unknown, hasError: boolean}>} */
    const helperResults = new Array(helperSlices.length);
    if (helperSlices.length > 0) {
        const settled = await Promise.allSettled(helperSlices.map((item) => item.promise));
        for (let s = 0; s < settled.length; ++s) {
            const entry = settled[s];
            helperResults[s] = entry.status === 'fulfilled' ?
                {result: entry.value, error: null, hasError: false} :
                {result: null, error: entry.reason, hasError: true};
        }
    }
    if (hasPrimaryError) { throw primaryError; }
    if (!primaryOk) { return null; }
    for (let s = 0; s < helperResults.length; ++s) {
        if (helperResults[s].hasError) { throw helperResults[s].error; }
    }

    for (let s = 0; s < helperSlices.length; ++s) {
        const sliceInfo = helperSlices[s];
        const sliceResult = helperResults[s].result;
        if (sliceResult === null) {
            if (streamValidatedWindows && sliceInfo.emittedRange) {
                if (
                    onRangeReady !== void 0 &&
                    indexGeometry !== null &&
                    indexFiles !== null &&
                    indexFiles[sliceInfo.start].offset > rangeEnd
                ) {
                    onRangeReady(indexGeometry, rangeEnd - rangeStart, archive.slice(rangeEnd, indexFiles[sliceInfo.start].offset), expectedTotalBytes);
                }
                if (!(await processRange(sliceInfo.start, sliceInfo.end, true, sliceInfo.emittedEnd))) { return null; }
            } else if (!(await processRange(sliceInfo.start, sliceInfo.end, streamValidatedWindows))) {
                return null;
            }
            continue;
        }
        if (indexFiles === null || indexWriter === null) { return null; }
        if (indexFiles[sliceInfo.start].offset < rangeEnd) { return null; }
        if (streamValidatedWindows && onRangeReady !== void 0 && indexGeometry !== null && indexFiles[sliceInfo.start].offset > rangeEnd) {
            onRangeReady(indexGeometry, rangeEnd - rangeStart, archive.slice(rangeEnd, indexFiles[sliceInfo.start].offset), expectedTotalBytes);
        }
        const sliceCount = sliceInfo.end - sliceInfo.start;
        if (
            sliceResult.packedOffsets.length !== sliceCount ||
            sliceResult.packedLengths.length !== sliceCount ||
            sliceResult.uncompressedLengths.length !== sliceCount ||
            sliceResult.compressionMethods.length !== sliceCount ||
            sliceResult.signatures.length !== sliceCount ||
            sliceResult.rangeEnd - rangeStart > maxSpan
        ) {
            return null;
        }
        for (let i = 0; i < sliceCount; ++i) {
            if (!indexWriter.write(
                sliceInfo.start + i,
                indexFiles[sliceInfo.start + i].filename,
                sliceResult.packedOffsets[i],
                sliceResult.packedLengths[i],
                sliceResult.uncompressedLengths[i],
                sliceResult.compressionMethods[i],
                sliceResult.signatures[i],
            )) {
                return null;
            }
        }
        rangeEnd = sliceResult.rangeEnd;
        readMs += sliceResult.readMs;
        validationMs += sliceResult.validationMs;
        rangeReadCount += sliceResult.rangeReadCount;
        rangeReadBytes += sliceResult.rangeReadBytes;
        uncompressedBytes += sliceResult.uncompressedBytes;
    }

    /* eslint-disable @stylistic/semi */
    const blob = earlySpanBlob !== null && earlySpanEnd === rangeEnd ? earlySpanBlob : archive.slice(rangeStart, rangeEnd)
    const metrics = {
        readMs,
        validationMs,
        rangeReadCount,
        rangeReadBytes,
        compressedBytes: compressedTotal,
        uncompressedBytes,
    }
    if (indexWriter !== null) {
        const plan = indexWriter.finish(blob.size)
        return plan === null ? null : {blob, plan, ...metrics}
    }
    return {blob, records, ...metrics}
    /* eslint-enable @stylistic/semi */
}

/**
 * @param {{bytes: Uint8Array, compressionMethod: number, uncompressedSize: number}} source
 * @returns {number}
 */
function getSingleStoredDeflateBodyOffset({bytes, compressionMethod, uncompressedSize}) {
    if (
        compressionMethod !== 8 ||
        bytes.length < 5 ||
        bytes.length - 5 !== uncompressedSize ||
        uncompressedSize > 0xffff ||
        (bytes[0] & 7) !== 1
    ) {
        return 0;
    }
    const length = bytes[1] | (bytes[2] << 8);
    const invertedLength = bytes[3] | (bytes[4] << 8);
    return length === uncompressedSize && invertedLength === (length ^ 0xffff) ? 5 : 0;
}
