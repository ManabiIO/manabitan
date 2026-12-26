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

import {DictionarySourceIntegrityError} from './dictionary-source-integrity-error.js';
import {MEDIA_ZIP_BATCH_MAX_FILES, RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES, RAW_ZIP_BATCH_MAX_RANGE_BYTES} from './term-bank-source-limits.js';
import {
    validateAndPackCompressedZipMediaBatchWasm,
    validateAndPackCompressedZipMediaBatchWebpCompactWasm,
    validateAndPackRawZipMediaBatchWasm,
    validateAndPackRawZipMediaBatchWebpCompactWasm,
    validateCompressedZipMediaBatchWasm,
    validateRawZipMediaBatchWasm,
} from './zip-media-wasm-validator.js';

export const MAX_LOCAL_EXTRA_GAP_BYTES = 256;

export const PACKED_MEDIA_WINDOW_BYTES = 16 * 1024 * 1024;

export const MAX_PREFETCH_MEDIA_WINDOWS_PARALLEL = 2;

export const ZIP_LOCAL_HEADER_BYTES = 30;

export const ZIP_LOCAL_HEADER_SIGNATURE = 0x04034b50;

const COMPACT_STAGING_CAPACITY_BYTES = 16 * 1024 * 1024;

/**
 * Returns the stored byte length of an entry when compact media packing chooses
 * the smaller of DEFLATE-compressed vs uncompressed payload for method 8.
 * @param {number} compressionMethod
 * @param {number} compressedSize
 * @param {number} uncompressedSize
 * @returns {number}
 */
export function getCompactMediaEntryLength(compressionMethod, compressedSize, uncompressedSize) {
    return compressionMethod === 8 ? Math.min(compressedSize, uncompressedSize) : uncompressedSize;
}

/**
 * @param {{bytes: Uint8Array, compressionMethod: number, uncompressedSize: number}} source
 * @returns {number}
 */
export function getSingleStoredDeflateBodyOffset({bytes, compressionMethod, uncompressedSize}) {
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

/**
 * Drains and ignores errors from queued window-prefetch promises.
 * @param {Array<{promise: Promise<unknown>}>} queue
 * @returns {Promise<void>}
 */
export async function drainWindowPrefetchQueue(queue) {
    while (queue.length > 0) {
        const item = queue.shift();
        if (item !== void 0) {
            await item.promise.catch(() => {});
        }
    }
}

/**
 * Computes the exclusive end index of the next logical media batch for a packed
 * TypedArray slice.
 * @param {Uint32Array} compressedSizes
 * @param {Uint32Array} uncompressedSizes
 * @param {number} start
 * @param {number} count
 * @param {Uint32Array|null} [blockIds=null]
 * @returns {{end: number, unpackedBytes: number}}
 */
export function getNextPackedSliceBatchEnd(compressedSizes, uncompressedSizes, start, count, blockIds = null) {
    let end = start;
    let packedBytes = 0;
    let unpackedBytes = 0;
    if (blockIds === null) {
        while (end < count && end - start < MEDIA_ZIP_BATCH_MAX_FILES) {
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
    while (end < count && end - start < MEDIA_ZIP_BATCH_MAX_FILES) {
        const blockId = blockIds[end];
        let blockEnd = end;
        let blockPacked = 0;
        let blockUnpacked = 0;
        while (blockEnd < count && blockIds[blockEnd] === blockId) {
            blockPacked += compressedSizes[blockEnd];
            blockUnpacked += uncompressedSizes[blockEnd];
            ++blockEnd;
        }
        const fits = (
            blockEnd - start <= MEDIA_ZIP_BATCH_MAX_FILES &&
            packedBytes + blockPacked <= RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES &&
            unpackedBytes + blockUnpacked <= RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES
        );
        if (!fits) {
            if (end === start) {
                // Single block exceeds batch cap: split it normally as fallback.
                while (end < blockEnd && end - start < MEDIA_ZIP_BATCH_MAX_FILES) {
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
            }
            break;
        }
        packedBytes += blockPacked;
        unpackedBytes += blockUnpacked;
        end = blockEnd;
    }
    return {end, unpackedBytes};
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
 * @param {Uint32Array|null} [blockIds=null]
 * @returns {{endIndex: number, windowEnd: number}|null}
 */
export function getCoalescedPackedSliceWindow(offsets, compressedSizes, uncompressedSizes, rawFilenameOffsets, start, count, isArchiveTail, earlySpanEnd, blockIds = null) {
    const startOffset = offsets[start];
    let nextOffset = startOffset;
    let endIndex = start;
    let batchCount = 0;
    let sawExtraGap = false;
    while (endIndex < count) {
        const {end: batchEnd} = getNextPackedSliceBatchEnd(compressedSizes, uncompressedSizes, endIndex, count, blockIds);
        if (batchEnd <= endIndex) { break; }
        let batchNextOffset = nextOffset;
        let fits = true;
        for (let i = endIndex; i < batchEnd; ++i) {
            const offset = offsets[i];
            if (offset < batchNextOffset || offset - batchNextOffset > MAX_LOCAL_EXTRA_GAP_BYTES) {
                fits = false;
                break;
            }
            if (offset > batchNextOffset) { sawExtraGap = true; }
            const fnLen = rawFilenameOffsets[i + 1] - rawFilenameOffsets[i];
            batchNextOffset = offset + ZIP_LOCAL_HEADER_BYTES + fnLen + compressedSizes[i];
            if (batchNextOffset - startOffset > PACKED_MEDIA_WINDOW_BYTES) {
                fits = false;
                break;
            }
        }
        if (!fits) { break; }
        let batchWindowEnd = batchNextOffset;
        if (batchEnd < count) {
            const nextEntryOffset = offsets[batchEnd];
            if (nextEntryOffset < batchNextOffset || nextEntryOffset - batchNextOffset > MAX_LOCAL_EXTRA_GAP_BYTES) {
                break;
            }
            if (nextEntryOffset > batchNextOffset) { sawExtraGap = true; }
            batchWindowEnd = nextEntryOffset;
        } else if (isArchiveTail) {
            if (earlySpanEnd < batchNextOffset || earlySpanEnd - batchNextOffset > MAX_LOCAL_EXTRA_GAP_BYTES) {
                break;
            }
            batchWindowEnd = earlySpanEnd;
        } else if (sawExtraGap) {
            // Non-tail slices with local extra fields leave their final batch to the exact header-bounded read.
            break;
        }
        if (batchWindowEnd - startOffset > PACKED_MEDIA_WINDOW_BYTES) {
            break;
        }
        nextOffset = batchWindowEnd;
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
 *     compactPayloads?: boolean,
 *     compactBaseOffset?: number,
 *     compactTotalBytes?: number,
 *     elideWebpHeaders?: boolean,
 *     blockIds?: Uint32Array,
 * }} PackedSourceZipMediaSliceRequest
 */
/**
 * @typedef {{
 *     packedOffsets: Float64Array,
 *     packedLengths: Uint32Array,
 *     uncompressedLengths: Uint32Array,
 *     compressionMethods: Uint8Array,
 *     signatures: Uint32Array,
 *     webpModes?: Uint8Array,
 *     blockTemplateIds?: Uint32Array,
 *     blockTemplates?: Uint8Array,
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
 * Validates ZIP local headers, filenames, lengths, and WASM DEFLATE+CRC32 for a
 * flat-packed entry slice using 2-deep 16 MiB coalesced window prefetching.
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
        compactPayloads = false,
        compactBaseOffset = 0,
        compactTotalBytes = 0,
        elideWebpHeaders = false,
        blockIds = null,
    } = request;
    const count = offsets.length;
    if (count === 0) { return null; }

    const packedOffsets = new Float64Array(count);
    const packedLengths = new Uint32Array(count);
    const uncompressedLengths = new Uint32Array(count);
    const outMethods = new Uint8Array(count);
    const outSignatures = new Uint32Array(count);
    const webpModes = elideWebpHeaders ? new Uint8Array(count) : null;
    const activeBlockIds = (elideWebpHeaders && blockIds instanceof Uint32Array && blockIds.length === count) ? blockIds : null;
    /** @type {number[]} */
    const collectedTemplateIds = [];
    /** @type {Uint8Array[]} */
    const collectedTemplates = [];

    let sliceRangeEnd = offsets[0];
    let emittedUpTo = offsets[0];
    let compactCursor = compactBaseOffset;
    const expectedTotalBytes = compactPayloads ? compactTotalBytes : (earlySpanEnd - rangeStart);
    let stagingCapacity = COMPACT_STAGING_CAPACITY_BYTES;
    if ((compactPayloads || elideWebpHeaders) && typeof onValidatedRange === 'function') {
        let sliceMaxOutputBytes = 0;
        for (let i = 0; i < count; ++i) {
            sliceMaxOutputBytes += elideWebpHeaders ?
                uncompressedSizes[i] :
                getCompactMediaEntryLength(compressionMethods[i], compressedSizes[i], uncompressedSizes[i]);
            if (sliceMaxOutputBytes >= COMPACT_STAGING_CAPACITY_BYTES) {
                sliceMaxOutputBytes = COMPACT_STAGING_CAPACITY_BYTES;
                break;
            }
        }
        stagingCapacity = Math.min(COMPACT_STAGING_CAPACITY_BYTES, Math.max(0, sliceMaxOutputBytes));
    }
    /** @type {Uint8Array|null} */
    let compactStagingBuffer = null;
    let compactStagingOffset = -1;
    let compactStagingLength = 0;
    const flushPendingCompactRange = () => {
        if (compactStagingBuffer === null || compactStagingLength <= 0 || typeof onValidatedRange !== 'function') {
            compactStagingBuffer = null;
            compactStagingOffset = -1;
            compactStagingLength = 0;
            return;
        }
        const stagingBuf = compactStagingBuffer.buffer;
        const transferFn = /** @type {unknown} */ (stagingBuf instanceof ArrayBuffer ? Reflect.get(stagingBuf, 'transfer') : null);
        /** @type {Uint8Array} */
        let payload;
        if (compactStagingLength === compactStagingBuffer.byteLength) {
            payload = compactStagingBuffer;
        } else if (stagingBuf instanceof ArrayBuffer && typeof transferFn === 'function') {
            const transferred = /** @type {unknown} */ (Reflect.apply(transferFn, stagingBuf, [compactStagingLength]));
            payload = new Uint8Array(/** @type {ArrayBuffer} */ (transferred));
        } else {
            payload = compactStagingBuffer.slice(0, compactStagingLength);
        }
        const offset = compactStagingOffset;
        compactStagingBuffer = null;
        compactStagingOffset = -1;
        compactStagingLength = 0;
        onValidatedRange(offset, payload, expectedTotalBytes);
    };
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
                activeBlockIds,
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
            const {end, unpackedBytes} = getNextPackedSliceBatchEnd(compressedSizes, uncompressedSizes, start, count, activeBlockIds);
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
            const rereadBatchWithoutWindow = async () => {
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
                    return false;
                }
                const buf = await archive.slice(firstOffset, boundedEnd).arrayBuffer();
                if (buf.byteLength !== rangeLen) { return false; }
                baseOffset = firstOffset;
                batchBytes = new Uint8Array(buf);
                ++rangeReadCount;
                rangeReadBytes += rangeLen;
                return true;
            };
            if (elideWebpHeaders || compactPayloads) {
                let fusedDone = false;
                for (let attempt = 0; attempt < 2 && !fusedDone; ++attempt) {
                    let batchUpperEnd = firstOffset;
                    if (usedWindow && end < count && offsets[end] > firstOffset) {
                        batchUpperEnd = offsets[end];
                    } else {
                        for (let i = start; i < end; ++i) {
                            const fnLen = rawFilenameOffsets[i + 1] - rawFilenameOffsets[i];
                            const upperEnd = offsets[i] + Math.min(archiveSize - offsets[i], ZIP_LOCAL_HEADER_BYTES + fnLen + 0xffff + compressedSizes[i]);
                            if (upperEnd > batchUpperEnd) { batchUpperEnd = upperEnd; }
                        }
                    }
                    const rawSpanLen = Math.min(batchBytes.byteLength, Math.max(0, Math.min(archiveSize, batchUpperEnd) - firstOffset));
                    const rawSpan = rawSpanLen > 0 ? batchBytes.subarray(0, rawSpanLen) : batchBytes;
                    if (elideWebpHeaders) {
                        const batchCompactStart = compactCursor;
                        let batchMaxBytes = 0;
                        for (let i = start; i < end; ++i) {
                            batchMaxBytes += uncompressedSizes[i];
                        }
                        /** @type {Uint8Array|null} */
                        let stagingTarget = null;
                        let stagingWriteOffset = 0;
                        if (typeof onValidatedRange === 'function' && batchMaxBytes > 0) {
                            if (
                                compactStagingBuffer !== null &&
                                (compactStagingOffset + compactStagingLength !== batchCompactStart ||
                                compactStagingLength + batchMaxBytes > compactStagingBuffer.byteLength)
                            ) {
                                flushPendingCompactRange();
                            }
                            if (batchMaxBytes <= stagingCapacity) {
                                if (compactStagingBuffer === null) {
                                    compactStagingBuffer = new Uint8Array(new ArrayBuffer(stagingCapacity));
                                    compactStagingOffset = batchCompactStart;
                                    compactStagingLength = 0;
                                }
                                stagingTarget = compactStagingBuffer;
                                stagingWriteOffset = compactStagingLength;
                            }
                        }
                        const validationStart = Date.now();
                        const fused = await validateAndPackRawZipMediaBatchWebpCompactWasm({
                            rawBytes: rawSpan,
                            baseOffset,
                            offsets,
                            compressedSizes,
                            uncompressedSizes,
                            compressionMethods,
                            signatures,
                            rawFilenamesData,
                            rawFilenameOffsets,
                            start,
                            end,
                            targetBuffer: stagingTarget,
                            targetOffset: stagingWriteOffset,
                            blockIds: activeBlockIds,
                        });
                        checkCancellation();
                        if (fused.status === 'retry-window' && usedWindow && attempt === 0) {
                            if (!await rereadBatchWithoutWindow()) { return null; }
                            continue;
                        }
                        if (fused.status === 'ok') {
                            readMs += Math.max(0, validationStart - readStart);
                            validationMs += Math.max(0, Date.now() - validationStart);
                            uncompressedBytes += unpackedBytes;
                            if (fused.blockTemplateIds instanceof Uint32Array && fused.blockTemplates instanceof Uint8Array) {
                                for (let t = 0; t < fused.blockTemplateIds.length; ++t) {
                                    collectedTemplateIds.push(fused.blockTemplateIds[t]);
                                }
                                collectedTemplates.push(fused.blockTemplates);
                            }
                            for (let k = 0; k < batchLen; ++k) {
                                const idx = start + k;
                                if (offsets[idx] < sliceRangeEnd) { return null; }
                                const absDataOffset = baseOffset + fused.dataOffsets[k];
                                sliceRangeEnd = absDataOffset + compressedSizes[idx];
                                if (sliceRangeEnd - rangeStart > maxSpan) { return null; }
                                const ml = fused.modesAndLengths[k];
                                const mode = ml >>> 14;
                                const storedLen = ml & 0x3fff;
                                packedOffsets[idx] = compactCursor;
                                packedLengths[idx] = storedLen;
                                uncompressedLengths[idx] = uncompressedSizes[idx];
                                outMethods[idx] = 0;
                                outSignatures[idx] = signatures[idx];
                                if (webpModes !== null) { webpModes[idx] = mode; }
                                compactCursor += storedLen;
                            }
                            if (activeWindow !== null && usedWindow && end === activeWindow.endIndex) {
                                activeWindow = null;
                            }
                            if (typeof onValidatedRange === 'function' && fused.bytes.byteLength > 0) {
                                if (stagingTarget !== null) {
                                    compactStagingLength += fused.bytes.byteLength;
                                    if (compactStagingLength >= stagingCapacity) {
                                        flushPendingCompactRange();
                                    }
                                } else {
                                    onValidatedRange(batchCompactStart, fused.bytes, expectedTotalBytes);
                                }
                            }
                            fusedDone = true;
                        }
                        break;
                    }
                    const batchCompactStart = compactCursor;
                    let batchCompactBytes = 0;
                    for (let i = start; i < end; ++i) {
                        batchCompactBytes += getCompactMediaEntryLength(compressionMethods[i], compressedSizes[i], uncompressedSizes[i]);
                    }
                    /** @type {Uint8Array|null} */
                    let stagingTarget = null;
                    let stagingWriteOffset = 0;
                    if (typeof onValidatedRange === 'function' && batchCompactBytes > 0) {
                        if (
                            compactStagingBuffer !== null &&
                            (compactStagingOffset + compactStagingLength !== batchCompactStart ||
                            compactStagingLength + batchCompactBytes > compactStagingBuffer.byteLength)
                        ) {
                            flushPendingCompactRange();
                        }
                        if (batchCompactBytes <= stagingCapacity) {
                            if (compactStagingBuffer === null) {
                                compactStagingBuffer = new Uint8Array(new ArrayBuffer(stagingCapacity));
                                compactStagingOffset = batchCompactStart;
                                compactStagingLength = 0;
                            }
                            stagingTarget = compactStagingBuffer;
                            stagingWriteOffset = compactStagingLength;
                        }
                    }
                    const validationStart = Date.now();
                    const fused = await validateAndPackRawZipMediaBatchWasm({
                        rawBytes: rawSpan,
                        baseOffset,
                        offsets,
                        compressedSizes,
                        uncompressedSizes,
                        compressionMethods,
                        signatures,
                        rawFilenamesData,
                        rawFilenameOffsets,
                        start,
                        end,
                        targetBuffer: stagingTarget,
                        targetOffset: stagingWriteOffset,
                    });
                    checkCancellation();
                    if (fused.status === 'retry-window' && usedWindow && attempt === 0) {
                        if (!await rereadBatchWithoutWindow()) { return null; }
                        continue;
                    }
                    if (fused.status === 'ok') {
                        readMs += Math.max(0, validationStart - readStart);
                        validationMs += Math.max(0, Date.now() - validationStart);
                        uncompressedBytes += unpackedBytes;
                        for (let k = 0; k < batchLen; ++k) {
                            const idx = start + k;
                            if (offsets[idx] < sliceRangeEnd) { return null; }
                            const absDataOffset = baseOffset + fused.dataOffsets[k];
                            sliceRangeEnd = absDataOffset + compressedSizes[idx];
                            if (sliceRangeEnd - rangeStart > maxSpan) { return null; }
                            const method = compressionMethods[idx];
                            const storedLen = getCompactMediaEntryLength(method, compressedSizes[idx], uncompressedSizes[idx]);
                            const storedMethod = method === 8 && uncompressedSizes[idx] <= compressedSizes[idx] ? 0 : method;
                            packedOffsets[idx] = compactCursor;
                            packedLengths[idx] = storedLen;
                            uncompressedLengths[idx] = uncompressedSizes[idx];
                            outMethods[idx] = storedMethod;
                            outSignatures[idx] = signatures[idx];
                            compactCursor += storedLen;
                        }
                        if (activeWindow !== null && usedWindow && end === activeWindow.endIndex) {
                            activeWindow = null;
                        }
                        if (typeof onValidatedRange === 'function' && fused.bytes.byteLength > 0) {
                            if (stagingTarget !== null) {
                                compactStagingLength += fused.bytes.byteLength;
                                if (compactStagingLength >= stagingCapacity) {
                                    flushPendingCompactRange();
                                }
                            } else {
                                onValidatedRange(batchCompactStart, fused.bytes, expectedTotalBytes);
                            }
                        }
                        fusedDone = true;
                    }
                    break;
                }
                if (fusedDone) {
                    start = end;
                    continue;
                }
            } else {
                let rawValidatedDone = false;
                for (let attempt = 0; attempt < 2 && !rawValidatedDone; ++attempt) {
                    let batchUpperEnd = firstOffset;
                    if (usedWindow && end < count && offsets[end] > firstOffset) {
                        batchUpperEnd = offsets[end];
                    } else {
                        for (let i = start; i < end; ++i) {
                            const fnLen = rawFilenameOffsets[i + 1] - rawFilenameOffsets[i];
                            const upperEnd = offsets[i] + Math.min(archiveSize - offsets[i], ZIP_LOCAL_HEADER_BYTES + fnLen + 0xffff + compressedSizes[i]);
                            if (upperEnd > batchUpperEnd) { batchUpperEnd = upperEnd; }
                        }
                    }
                    const rawSpanLen = Math.min(batchBytes.byteLength, Math.max(0, Math.min(archiveSize, batchUpperEnd) - firstOffset));
                    const rawSpan = rawSpanLen > 0 ? batchBytes.subarray(0, rawSpanLen) : batchBytes;
                    const validationStart = Date.now();
                    const validated = await validateRawZipMediaBatchWasm({
                        rawBytes: rawSpan,
                        baseOffset,
                        offsets,
                        compressedSizes,
                        uncompressedSizes,
                        compressionMethods,
                        signatures,
                        rawFilenamesData,
                        rawFilenameOffsets,
                        start,
                        end,
                    });
                    checkCancellation();
                    if (validated.status === 'retry-window' && usedWindow && attempt === 0) {
                        if (!await rereadBatchWithoutWindow()) { return null; }
                        continue;
                    }
                    if (validated.status === 'ok') {
                        readMs += Math.max(0, validationStart - readStart);
                        validationMs += Math.max(0, Date.now() - validationStart);
                        uncompressedBytes += unpackedBytes;
                        for (let k = 0; k < batchLen; ++k) {
                            const idx = start + k;
                            if (offsets[idx] < sliceRangeEnd) { return null; }
                            const absDataOffset = baseOffset + validated.dataOffsets[k];
                            const cSize = compressedSizes[idx];
                            const uSize = uncompressedSizes[idx];
                            const method = compressionMethods[idx];
                            sliceRangeEnd = absDataOffset + cSize;
                            if (sliceRangeEnd - rangeStart > maxSpan) { return null; }
                            let packedOffset = absDataOffset - rangeStart;
                            let packedLength = cSize;
                            let storedMethod = method;
                            if (method === 8) {
                                const relData = validated.dataOffsets[k];
                                const bodyOffset = getSingleStoredDeflateBodyOffset({
                                    bytes: rawSpan.subarray(relData, relData + cSize),
                                    compressionMethod: method,
                                    uncompressedSize: uSize,
                                });
                                if (bodyOffset !== 0) {
                                    packedOffset += bodyOffset;
                                    packedLength = uSize;
                                    storedMethod = 0;
                                }
                            }
                            packedOffsets[idx] = packedOffset;
                            packedLengths[idx] = packedLength;
                            uncompressedLengths[idx] = uSize;
                            outMethods[idx] = storedMethod;
                            outSignatures[idx] = signatures[idx];
                        }
                        if (typeof onValidatedRange === 'function') {
                            if (activeWindow !== null && usedWindow) {
                                if (end === activeWindow.endIndex) {
                                    const winOffset = activeWindow.offset;
                                    const winBytes = activeWindow.bytes;
                                    activeWindow = null;
                                    const winEnd = winOffset + winBytes.byteLength;
                                    const nextAlignedEnd = end < count ? offsets[end] : sliceRangeEnd;
                                    if (
                                        winOffset === emittedUpTo &&
                                        winEnd <= earlySpanEnd &&
                                        (winEnd === sliceRangeEnd || (end < count && winEnd === nextAlignedEnd))
                                    ) {
                                        onValidatedRange(emittedUpTo - rangeStart, winBytes, expectedTotalBytes);
                                        emittedUpTo = winEnd;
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
                        rawValidatedDone = true;
                    }
                    break;
                }
                if (rawValidatedDone) {
                    start = end;
                    continue;
                }
            }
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
            if (elideWebpHeaders) {
                const batchCompactStart = compactCursor;
                let batchMaxBytes = 0;
                for (let k = 0; k < batchLen; ++k) {
                    batchMaxBytes += batchSources[k].uncompressedSize;
                }
                /** @type {Uint8Array|null} */
                let stagingTarget = null;
                let stagingWriteOffset = 0;
                if (typeof onValidatedRange === 'function' && batchMaxBytes > 0) {
                    if (
                        compactStagingBuffer !== null &&
                        (compactStagingOffset + compactStagingLength !== batchCompactStart ||
                        compactStagingLength + batchMaxBytes > compactStagingBuffer.byteLength)
                    ) {
                        flushPendingCompactRange();
                    }
                    if (batchMaxBytes <= stagingCapacity) {
                        if (compactStagingBuffer === null) {
                            compactStagingBuffer = new Uint8Array(new ArrayBuffer(stagingCapacity));
                            compactStagingOffset = batchCompactStart;
                            compactStagingLength = 0;
                        }
                        stagingTarget = compactStagingBuffer;
                        stagingWriteOffset = compactStagingLength;
                    }
                }
                const batchBlockIds = activeBlockIds !== null ? activeBlockIds.subarray(start, end) : null;
                const packed = await validateAndPackCompressedZipMediaBatchWebpCompactWasm(batchSources, stagingTarget, stagingWriteOffset, batchBlockIds);
                checkCancellation();
                validationMs += Math.max(0, Date.now() - validationStart);
                uncompressedBytes += unpackedBytes;
                if (packed.blockTemplateIds instanceof Uint32Array && packed.blockTemplates instanceof Uint8Array) {
                    for (let t = 0; t < packed.blockTemplateIds.length; ++t) {
                        collectedTemplateIds.push(packed.blockTemplateIds[t]);
                    }
                    collectedTemplates.push(packed.blockTemplates);
                }
                for (let k = 0; k < batchLen; ++k) {
                    const idx = start + k;
                    if (offsets[idx] < sliceRangeEnd) { return null; }
                    const source = batchSources[k];
                    sliceRangeEnd = batchArchiveOffsets[k] + source.compressedSize;
                    if (sliceRangeEnd - rangeStart > maxSpan) { return null; }
                    const ml = packed.modesAndLengths[k];
                    const mode = ml >>> 14;
                    const storedLen = ml & 0x3fff;
                    packedOffsets[idx] = compactCursor;
                    packedLengths[idx] = storedLen;
                    uncompressedLengths[idx] = source.uncompressedSize;
                    outMethods[idx] = 0;
                    outSignatures[idx] = source.signature;
                    if (webpModes !== null) { webpModes[idx] = mode; }
                    compactCursor += storedLen;
                }
                if (activeWindow !== null && usedWindow && end === activeWindow.endIndex) {
                    activeWindow = null;
                }
                if (typeof onValidatedRange === 'function' && packed.bytes.byteLength > 0) {
                    if (stagingTarget !== null) {
                        compactStagingLength += packed.bytes.byteLength;
                        if (compactStagingLength >= stagingCapacity) {
                            flushPendingCompactRange();
                        }
                    } else {
                        onValidatedRange(batchCompactStart, packed.bytes, expectedTotalBytes);
                    }
                }
                start = end;
                continue;
            }
            if (compactPayloads) {
                const batchCompactStart = compactCursor;
                let batchCompactBytes = 0;
                for (let k = 0; k < batchLen; ++k) {
                    const source = batchSources[k];
                    batchCompactBytes += getCompactMediaEntryLength(source.compressionMethod, source.compressedSize, source.uncompressedSize);
                }
                /** @type {Uint8Array|null} */
                let stagingTarget = null;
                let stagingWriteOffset = 0;
                if (typeof onValidatedRange === 'function' && batchCompactBytes > 0) {
                    if (
                        compactStagingBuffer !== null &&
                        (compactStagingOffset + compactStagingLength !== batchCompactStart ||
                        compactStagingLength + batchCompactBytes > compactStagingBuffer.byteLength)
                    ) {
                        flushPendingCompactRange();
                    }
                    if (batchCompactBytes <= stagingCapacity) {
                        if (compactStagingBuffer === null) {
                            compactStagingBuffer = new Uint8Array(new ArrayBuffer(stagingCapacity));
                            compactStagingOffset = batchCompactStart;
                            compactStagingLength = 0;
                        }
                        stagingTarget = compactStagingBuffer;
                        stagingWriteOffset = compactStagingLength;
                    }
                }
                const packed = await validateAndPackCompressedZipMediaBatchWasm(batchSources, stagingTarget, stagingWriteOffset);
                checkCancellation();
                validationMs += Math.max(0, Date.now() - validationStart);
                uncompressedBytes += unpackedBytes;
                for (let k = 0; k < batchLen; ++k) {
                    const idx = start + k;
                    if (offsets[idx] < sliceRangeEnd) { return null; }
                    const source = batchSources[k];
                    sliceRangeEnd = batchArchiveOffsets[k] + source.compressedSize;
                    if (sliceRangeEnd - rangeStart > maxSpan) { return null; }
                    const storedLen = getCompactMediaEntryLength(source.compressionMethod, source.compressedSize, source.uncompressedSize);
                    const storedMethod = source.compressionMethod === 8 && source.uncompressedSize <= source.compressedSize ?
                        0 :
                        source.compressionMethod;
                    packedOffsets[idx] = compactCursor;
                    packedLengths[idx] = storedLen;
                    uncompressedLengths[idx] = source.uncompressedSize;
                    outMethods[idx] = storedMethod;
                    outSignatures[idx] = source.signature;
                    compactCursor += storedLen;
                }
                if (activeWindow !== null && usedWindow && end === activeWindow.endIndex) {
                    activeWindow = null;
                }
                if (typeof onValidatedRange === 'function' && packed.bytes.byteLength > 0) {
                    if (stagingTarget !== null) {
                        compactStagingLength += packed.bytes.byteLength;
                        if (compactStagingLength >= stagingCapacity) {
                            flushPendingCompactRange();
                        }
                    } else {
                        onValidatedRange(batchCompactStart, packed.bytes, expectedTotalBytes);
                    }
                }
                start = end;
                continue;
            }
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
                        const winEnd = winOffset + winBytes.byteLength;
                        const nextAlignedEnd = end < count ? offsets[end] : sliceRangeEnd;
                        if (
                            winOffset === emittedUpTo &&
                            winEnd <= earlySpanEnd &&
                            (winEnd === sliceRangeEnd || (end < count && winEnd === nextAlignedEnd))
                        ) {
                            onValidatedRange(emittedUpTo - rangeStart, winBytes, expectedTotalBytes);
                            emittedUpTo = winEnd;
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
        if (compactPayloads || elideWebpHeaders) {
            flushPendingCompactRange();
        } else if (typeof onValidatedRange === 'function' && sliceRangeEnd > emittedUpTo) {
            onValidatedRange(emittedUpTo - rangeStart, archive.slice(emittedUpTo, sliceRangeEnd), expectedTotalBytes);
            emittedUpTo = sliceRangeEnd;
        }
    } finally {
        await drainPrefetchQueue();
    }

    /** @type {Uint32Array|null} */
    let blockTemplateIds = null;
    /** @type {Uint8Array|null} */
    let blockTemplates = null;
    if (collectedTemplateIds.length > 0) {
        blockTemplateIds = Uint32Array.from(collectedTemplateIds);
        blockTemplates = new Uint8Array(collectedTemplateIds.length * 48);
        let tOff = 0;
        for (const chunk of collectedTemplates) {
            blockTemplates.set(chunk, tOff);
            tOff += chunk.byteLength;
        }
    }

    return {
        packedOffsets,
        packedLengths,
        uncompressedLengths,
        compressionMethods: outMethods,
        signatures: outSignatures,
        ...(webpModes !== null ? {webpModes} : {}),
        ...(blockTemplateIds !== null && blockTemplates !== null ? {blockTemplateIds, blockTemplates} : {}),
        rangeEnd: sliceRangeEnd,
        readMs,
        validationMs,
        rangeReadCount,
        rangeReadBytes,
        uncompressedBytes,
    };
}
