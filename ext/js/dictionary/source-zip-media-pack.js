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
import {createDenseZipFilenameDecoder} from './dense-zip-filenames.js';
import {DictionarySourceIntegrityError} from './dictionary-source-integrity-error.js';
import {MEDIA_ZIP_BATCH_MAX_FILES, RAW_ZIP_BATCH_MAX_FILES} from './term-bank-source-limits.js';
import {RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES, RAW_ZIP_BATCH_MAX_RANGE_BYTES} from './term-bank-source-pipeline.js';
import {validateAndPackCompressedZipMediaBatchWasm, validateAndPackCompressedZipMediaBatchWebpCompactWasm, validateAndPackRawZipMediaBatchWasm, validateAndPackRawZipMediaBatchWebpCompactWasm, validateCompressedZipMediaBatchWasm, validateRawZipMediaBatchWasm} from './term-bank-wasm-parser.js';
// eslint-disable-next-line @stylistic/semi
import {createGenerationMediaCompactIndexWriter, createGenerationMediaIndexWriter, createGenerationMediaPathIndexWriter, createGenerationMediaV5IndexWriter} from './dictionary-generation-media-store.js'

export const MIN_SOURCE_ZIP_IMAGE_COUNT = 8192;

export const MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT = 2048;

export const PARALLEL_SOURCE_ZIP_MEDIA_MIN_COUNT = 32768;

export const PARALLEL_SOURCE_ZIP_PATH_MEDIA_MIN_COUNT = 4096;

const MIN_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MIN_EXTERNAL_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_PACKED_MEDIA_BYTES = 256 * 1024 * 1024;
const MAX_V3_PACKED_MEDIA_BYTES = 1024 * 1024 * 1024;
const MAX_EXTERNAL_PACKED_MEDIA_BYTES = 1024 * 1024 * 1024;
const MAX_LOCAL_EXTRA_GAP_BYTES = 256;
const PACKED_MEDIA_WINDOW_BYTES = 16 * 1024 * 1024;
const MAX_PARALLEL_SOURCE_ZIP_MEDIA_SLICES = 8;
const MAX_PREFETCH_MEDIA_WINDOWS_SINGLE = 3;
const MAX_PREFETCH_MEDIA_WINDOWS_PARALLEL = 2;
const ZIP_LOCAL_HEADER_BYTES = 30;
const ZIP_LOCAL_HEADER_SIGNATURE = 0x04034b50;
const MAX_RELATIVE_RANGE_OVERHEAD = 1 / 8;
const MIN_COMPACT_MEDIA_WASTE_BYTES = 2 * 1024 * 1024;
const MIN_COMPACT_MEDIA_WASTE_PERCENT = 3;
const COMPACT_STAGING_CAPACITY_BYTES = 16 * 1024 * 1024;
const V4_WORK_UNIT_TARGET_BYTES = 6 * 1024 * 1024;
const V3_WORK_UNIT_TARGET_MIN_BYTES = 4 * 1024 * 1024;
const V3_WORK_UNIT_MAX_COUNT = 48;
const V3_WORK_UNIT_MIN_TAIL_ENTRIES = 256;

/**
 * Parses the canonical positive decimal ID from an already-validated v4 media path.
 * @param {string} filename
 * @param {number} prefixLen
 * @param {number} suffixLen
 * @returns {number}
 */
function parseV4EntryId(filename, prefixLen, suffixLen) {
    let id = 0;
    const end = filename.length - suffixLen;
    for (let i = prefixLen; i < end; ++i) {
        id = (id * 10) + (filename.charCodeAt(i) - 48);
    }
    return id;
}

/**
 * @typedef {{
 *   ready?: () => Promise<boolean>,
 *   runUnit: (
 *     request: PackedSourceZipMediaSliceRequest,
 *     options?: {onValidatedRange?: EmitValidatedMediaRange, collectPayload?: boolean},
 *   ) => Promise<{result: PackedSourceZipMediaSliceResult|null, payloadChunks?: Uint8Array[]}>,
 *   dispose: () => void,
 * }} MediaHelperWorkerSession
 */

/**
 * @typedef {{
 *   maxWorkerCount: number,
 *   isBoosted: () => boolean,
 *   onBoost: (listener: () => void) => (() => void),
 *   createWorkerSession: (signal?: AbortSignal) => MediaHelperWorkerSession,
 *   v4UnitTargetBytes?: number,
 * }} MediaParallelScalingOptions
 */

/**
 * Returns the stored byte length of an entry when compact media packing chooses
 * the smaller of DEFLATE-compressed vs uncompressed payload for method 8.
 * @param {number} compressionMethod
 * @param {number} compressedSize
 * @param {number} uncompressedSize
 * @returns {number}
 */
function getCompactMediaEntryLength(compressionMethod, compressedSize, uncompressedSize) {
    return compressionMethod === 8 ? Math.min(compressedSize, uncompressedSize) : uncompressedSize;
}

/**
 * @typedef {{
 *   kind: 'compact-image-catalog',
 *   count: number,
 *   offsets: Float64Array<ArrayBuffer>,
 *   compressedSizes: Uint32Array<ArrayBuffer>,
 *   uncompressedSizes: Uint32Array<ArrayBuffer>,
 *   compressionMethods: Uint8Array<ArrayBuffer>,
 *   signatures: Uint32Array<ArrayBuffer>,
 *   rawFilenamesData: Uint8Array<ArrayBuffer>,
 *   rawFilenameOffsets: Uint32Array<ArrayBuffer>,
 *   getFilename: (index: number) => string,
 * }} CompactImageCatalog
 */

/**
 * Read only the final image's local header and name to bound a speculative
 * complete media span before payload CRC validation begins.
 * @param {Blob} archive
 * @param {number} offset
 * @param {Uint8Array} rawFilename
 * @param {number} compressedSize
 * @param {number} compressionMethod
 * @param {number} rangeStart
 * @param {number} maxSpan
 * @returns {Promise<number|null>}
 */
async function getEarlySourceMediaSpanEndFromRaw(archive, offset, rawFilename, compressedSize, compressionMethod, rangeStart, maxSpan) {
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
 * @param {Blob} archive
 * @param {import('@zip.js/zip.js').Entry} file
 * @param {number} rangeStart
 * @param {number} maxSpan
 * @returns {Promise<number|null>}
 */
async function getEarlySourceMediaSpanEnd(archive, file, rangeStart, maxSpan) {
    return await getEarlySourceMediaSpanEndFromRaw(
        archive,
        file.offset,
        file.rawFilename,
        file.compressedSize,
        file.compressionMethod,
        rangeStart,
        maxSpan,
    );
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
    while (end < limit && end - start < MEDIA_ZIP_BATCH_MAX_FILES) {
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
 * @param {Uint32Array|null} [blockIds=null]
 * @returns {{end: number, unpackedBytes: number}}
 */
function getNextPackedSliceBatchEnd(compressedSizes, uncompressedSizes, start, count, blockIds = null) {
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
 * @param {Uint32Array|null} [blockIds=null]
 * @returns {{endIndex: number, windowEnd: number}|null}
 */
function getCoalescedPackedSliceWindow(offsets, compressedSizes, uncompressedSizes, rawFilenameOffsets, start, count, isArchiveTail, earlySpanEnd, blockIds = null) {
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
 * Packs a contiguous slice directly from a flat CompactImageCatalog using
 * native TypedArray slicing (zero per-entry object allocation).
 * @param {Blob} archive
 * @param {CompactImageCatalog} catalog
 * @param {number} start
 * @param {number} end
 * @param {number} rangeStart
 * @param {number} earlySpanEnd
 * @param {number} maxSpan
 * @param {boolean} [compactPayloads=false]
 * @param {number} [compactBaseOffset=0]
 * @param {number} [compactTotalBytes=0]
 * @param {boolean} [elideWebpHeaders=false]
 * @param {Uint32Array|null} [blockIds=null]
 * @returns {PackedSourceZipMediaSliceRequest}
 */
function packSourceZipMediaSliceFromCatalog(archive, catalog, start, end, rangeStart, earlySpanEnd, maxSpan, compactPayloads = false, compactBaseOffset = 0, compactTotalBytes = 0, elideWebpHeaders = false, blockIds = null) {
    const count = end - start;
    const fnBase = catalog.rawFilenameOffsets[start];
    const fnEnd = catalog.rawFilenameOffsets[end];
    const rawFilenameOffsets = new Uint32Array(count + 1);
    for (let i = 0; i <= count; ++i) {
        rawFilenameOffsets[i] = catalog.rawFilenameOffsets[start + i] - fnBase;
    }
    return {
        archive,
        rangeStart,
        earlySpanEnd,
        maxSpan,
        isArchiveTail: end === catalog.count,
        offsets: catalog.offsets.slice(start, end),
        compressedSizes: catalog.compressedSizes.slice(start, end),
        uncompressedSizes: catalog.uncompressedSizes.slice(start, end),
        compressionMethods: catalog.compressionMethods.slice(start, end),
        signatures: catalog.signatures.slice(start, end),
        rawFilenamesData: catalog.rawFilenamesData.slice(fnBase, fnEnd),
        rawFilenameOffsets,
        ...(compactPayloads ? {compactPayloads: true, compactBaseOffset, compactTotalBytes} : {}),
        ...(elideWebpHeaders ? {elideWebpHeaders: true} : {}),
        ...(blockIds !== null ? {blockIds} : {}),
    };
}

/**
 * Packs a contiguous slice of pre-validated ZIP entries into transferable flat TypedArrays.
 * @param {Blob} archive
 * @param {import('@zip.js/zip.js').Entry[]} files
 * @param {number} start
 * @param {number} end
 * @param {number} rangeStart
 * @param {number} earlySpanEnd
 * @param {number} maxSpan
 * @param {boolean} [compactPayloads=false]
 * @param {number} [compactBaseOffset=0]
 * @param {number} [compactTotalBytes=0]
 * @param {boolean} [elideWebpHeaders=false]
 * @param {Uint32Array|null} [blockIds=null]
 * @returns {PackedSourceZipMediaSliceRequest}
 */
function packSourceZipMediaSlice(archive, files, start, end, rangeStart, earlySpanEnd, maxSpan, compactPayloads = false, compactBaseOffset = 0, compactTotalBytes = 0, elideWebpHeaders = false, blockIds = null) {
    const count = end - start;
    const offsets = new Float64Array(count);
    const compressedSizes = new Uint32Array(count);
    const uncompressedSizes = new Uint32Array(count);
    const compressionMethods = new Uint8Array(count);
    const signatures = new Uint32Array(count);
    const rawFilenameOffsets = new Uint32Array(count + 1);
    let totalNameBytes = 0;
    const firstRawFilename = count > 0 ? files[start].rawFilename : null;
    const firstBuffer = firstRawFilename !== null ? firstRawFilename.buffer : null;
    const firstByteOffset = firstRawFilename !== null ? firstRawFilename.byteOffset : 0;
    let contiguousFilenames = firstRawFilename !== null;
    for (let i = 0; i < count; ++i) {
        const file = files[start + i];
        offsets[i] = file.offset;
        compressedSizes[i] = file.compressedSize;
        uncompressedSizes[i] = file.uncompressedSize;
        compressionMethods[i] = file.compressionMethod;
        signatures[i] = file.signature >>> 0;
        rawFilenameOffsets[i] = totalNameBytes;
        const rf = file.rawFilename;
        if (contiguousFilenames && (rf.buffer !== firstBuffer || rf.byteOffset !== firstByteOffset + totalNameBytes)) {
            contiguousFilenames = false;
        }
        totalNameBytes += rf.byteLength;
    }
    rawFilenameOffsets[count] = totalNameBytes;
    const rawFilenamesData = new Uint8Array(totalNameBytes);
    if (contiguousFilenames && firstBuffer !== null && totalNameBytes > 0) {
        rawFilenamesData.set(new Uint8Array(firstBuffer, firstByteOffset, totalNameBytes), 0);
    } else {
        for (let i = 0; i < count; ++i) {
            rawFilenamesData.set(files[start + i].rawFilename, rawFilenameOffsets[i]);
        }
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
        ...(compactPayloads ? {compactPayloads: true, compactBaseOffset, compactTotalBytes} : {}),
        ...(elideWebpHeaders ? {elideWebpHeaders: true} : {}),
        ...(blockIds !== null ? {blockIds} : {}),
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

/** @typedef {{readMs: number, validationMs: number, rangeReadCount: number, rangeReadBytes: number, compressedBytes: number, uncompressedBytes: number}} SourceMediaMetrics */
/** @typedef {{blob: Blob, records: import('./dictionary-generation-media-store.js').SourceMediaRange[]} & SourceMediaMetrics} SourceMediaPack */
/** @typedef {{blob: Blob, filenames: string[], packedOffsets: Float64Array<ArrayBuffer>, packedLengths: Uint32Array<ArrayBuffer>, uncompressedLengths: Uint32Array<ArrayBuffer>, compressionMethods: Uint8Array<ArrayBuffer>} & SourceMediaMetrics} SourceMediaExternalPack */

/**
 * Returns `files` sorted by ZIP local header offset, avoiding allocation when already ordered.
 * @param {import('@zip.js/zip.js').Entry[]} files
 * @returns {import('@zip.js/zip.js').Entry[]}
 */
function sortEntriesByOffset(files) {
    for (let i = 1; i < files.length; ++i) {
        if (files[i].offset < files[i - 1].offset) {
            return [...files].sort((a, b) => a.offset - b.offset);
        }
    }
    return files;
}

/**
 * Returns `catalog` sorted by ZIP local header offset, avoiding allocation
 * when already non-decreasing (the common case).
 * @param {CompactImageCatalog} catalog
 * @returns {CompactImageCatalog}
 */
function sortCatalogByOffset(catalog) {
    const {count, offsets} = catalog;
    let sorted = true;
    for (let i = 1; i < count; ++i) {
        if (offsets[i] < offsets[i - 1]) {
            sorted = false;
            break;
        }
    }
    if (sorted) { return catalog; }
    const order = new Uint32Array(count);
    for (let i = 0; i < count; ++i) { order[i] = i; }
    order.sort((a, b) => offsets[a] - offsets[b]);
    const nextOffsets = new Float64Array(count);
    const nextCompressedSizes = new Uint32Array(count);
    const nextUncompressedSizes = new Uint32Array(count);
    const nextMethods = new Uint8Array(count);
    const nextSignatures = new Uint32Array(count);
    const nextNameOffsets = new Uint32Array(count + 1);
    const nextNameData = new Uint8Array(catalog.rawFilenamesData.byteLength);
    let nameCursor = 0;
    for (let i = 0; i < count; ++i) {
        const src = order[i];
        nextOffsets[i] = offsets[src];
        nextCompressedSizes[i] = catalog.compressedSizes[src];
        nextUncompressedSizes[i] = catalog.uncompressedSizes[src];
        nextMethods[i] = catalog.compressionMethods[src];
        nextSignatures[i] = catalog.signatures[src];
        const fnStart = catalog.rawFilenameOffsets[src];
        const fnEnd = catalog.rawFilenameOffsets[src + 1];
        nextNameOffsets[i] = nameCursor;
        nextNameData.set(catalog.rawFilenamesData.subarray(fnStart, fnEnd), nameCursor);
        nameCursor += fnEnd - fnStart;
    }
    nextNameOffsets[count] = nameCursor;
    const decodeFilename = createDenseZipFilenameDecoder(nextNameData);
    return {
        kind: 'compact-image-catalog',
        count,
        offsets: nextOffsets,
        compressedSizes: nextCompressedSizes,
        uncompressedSizes: nextUncompressedSizes,
        compressionMethods: nextMethods,
        signatures: nextSignatures,
        rawFilenamesData: nextNameData,
        rawFilenameOffsets: nextNameOffsets,
        getFilename: (index) => decodeFilename(nextNameOffsets[index], nextNameOffsets[index + 1]),
    };
}

/**
 * Verifies ASCII filename parity, bounds, and compression metadata for a raw ZIP entry.
 * Returns the lower-bound payload end offset, or -1 if invalid.
 * @param {import('@zip.js/zip.js').Entry} file
 * @param {string} path
 * @param {number} archiveSize
 * @returns {number}
 */
function getValidatedRawSourceEntryEnd(file, path, archiveSize) {
    const {offset, rawFilename, compressedSize, uncompressedSize, compressionMethod} = file;
    if (
        !Number.isSafeInteger(offset) || offset < 0 || offset >= archiveSize ||
        !Number.isSafeInteger(compressedSize) || compressedSize < 0 || compressedSize > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES ||
        !Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0 || uncompressedSize > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES ||
        (compressionMethod !== 0 && compressionMethod !== 8) ||
        file.encrypted ||
        !(rawFilename instanceof Uint8Array) ||
        rawFilename.byteLength !== path.length || rawFilename.byteLength > 0xffff
    ) {
        return -1;
    }
    // A normalized UTF-8 alias or Unicode extra field can describe a
    // different logical pathname. Leave either to the general resolver.
    for (let j = 0; j < rawFilename.byteLength; ++j) {
        if (rawFilename[j] > 0x7f || rawFilename[j] !== path.charCodeAt(j)) { return -1; }
    }
    const firstPossibleEnd = offset + ZIP_LOCAL_HEADER_BYTES + rawFilename.byteLength + compressedSize;
    return firstPossibleEnd <= archiveSize ? firstPossibleEnd : -1;
}

/**
 * Validates any contiguous span of ASCII-named ZIP images (supporting arbitrary
 * paths, mixed extensions, and spans up to 1 GiB) across parallel helper workers
 * so the importer can append the raw span directly to external OPFS media storage
 * and preserve DEFLATE payloads without single-threaded re-inflation.
 * @param {Blob} archive
 * @param {import('@zip.js/zip.js').Entry[]} files
 * @param {() => void} checkCancellation
 * @param {ValidateSourceZipMediaSlice} [validateSlice]
 * @param {number} [parallelSliceCount]
 * @returns {Promise<SourceMediaExternalPack|null>}
 */
export async function preparePackedExternalSourceZipMedia(archive, files, checkCancellation, validateSlice, parallelSliceCount = 4) {
    if (files.length < MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT || archive.size < MIN_EXTERNAL_ARCHIVE_BYTES) {
        return null;
    }
    const orderedFiles = sortEntriesByOffset(files);
    const fileCount = orderedFiles.length;
    /** @type {string[]} */
    const filenames = new Array(fileCount);
    const seenPaths = new Set();
    let previousOffset = -1;
    let rangeStart = Infinity;
    let rangeEndLowerBound = 0;
    let compressedTotal = 0;
    for (let i = 0; i < fileCount; ++i) {
        const file = orderedFiles[i];
        const path = file.filename;
        if (
            typeof path !== 'string' ||
            path.length === 0 ||
            path.startsWith('mdict-media/') ||
            getImageMediaTypeFromFileName(path) === null ||
            seenPaths.has(path)
        ) {
            return null;
        }
        const firstPossibleEnd = getValidatedRawSourceEntryEnd(file, path, archive.size);
        if (firstPossibleEnd < 0 || file.offset <= previousOffset) { return null; }
        previousOffset = file.offset;
        rangeStart = Math.min(rangeStart, file.offset);
        rangeEndLowerBound = Math.max(rangeEndLowerBound, firstPossibleEnd);
        compressedTotal += file.compressedSize;
        seenPaths.add(path);
        filenames[i] = path;
    }
    const maxSpan = Math.min(MAX_EXTERNAL_PACKED_MEDIA_BYTES, compressedTotal * (1 + MAX_RELATIVE_RANGE_OVERHEAD));
    if (rangeEndLowerBound - rangeStart > maxSpan) { return null; }

    checkCancellation();
    const lastFile = orderedFiles[fileCount - 1];
    const headerReadStart = Date.now();
    const earlySpanEnd = await getEarlySourceMediaSpanEnd(archive, lastFile, rangeStart, maxSpan);
    if (earlySpanEnd === null) { return null; }
    let readMs = Math.max(0, Date.now() - headerReadStart);
    let validationMs = 0;
    let rangeReadCount = 1;
    let rangeReadBytes = ZIP_LOCAL_HEADER_BYTES + lastFile.rawFilename.byteLength;
    let uncompressedBytes = 0;

    const requestedSlices = Number.isInteger(parallelSliceCount) ?
        Math.max(1, Math.min(MAX_PARALLEL_SOURCE_ZIP_MEDIA_SLICES, parallelSliceCount)) :
        1;
    const activeSliceCount = typeof validateSlice === 'function' ?
        Math.min(requestedSlices, Math.max(1, Math.floor(fileCount / 2048))) :
        1;
    const firstSliceEnd = activeSliceCount > 1 ? Math.floor(fileCount / activeSliceCount) : fileCount;

    const helperAbortController = typeof AbortController === 'function' ? new AbortController() : null;
    /** @type {Array<{start: number, end: number, promise: Promise<PackedSourceZipMediaSliceResult|null>}>} */
    const helperSlices = [];
    if (activeSliceCount > 1 && typeof validateSlice === 'function') {
        for (let s = 1; s < activeSliceCount; ++s) {
            const sliceStart = Math.floor((fileCount * s) / activeSliceCount);
            const sliceEnd = s + 1 === activeSliceCount ? fileCount : Math.floor((fileCount * (s + 1)) / activeSliceCount);
            if (sliceEnd <= sliceStart) { continue; }
            const sliceRequest = packSourceZipMediaSlice(archive, orderedFiles, sliceStart, sliceEnd, rangeStart, earlySpanEnd, maxSpan);
            const promise = Promise.resolve().then(() => validateSlice(sliceRequest, void 0, helperAbortController?.signal));
            void promise.catch(() => {});
            helperSlices.push({start: sliceStart, end: sliceEnd, promise});
        }
    }

    /** @type {PackedSourceZipMediaSliceResult|null} */
    let primaryResult = null;
    /** @type {unknown} */
    let primaryError = null;
    let hasPrimaryError = false;
    try {
        const primaryRequest = packSourceZipMediaSlice(archive, orderedFiles, 0, firstSliceEnd, rangeStart, earlySpanEnd, maxSpan);
        primaryResult = await validatePackedSourceZipMediaSlice(primaryRequest, checkCancellation);
    } catch (error) {
        primaryError = error;
        hasPrimaryError = true;
    }

    if (hasPrimaryError || primaryResult === null) {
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
    if (primaryResult === null) { return null; }
    for (let s = 0; s < helperResults.length; ++s) {
        if (helperResults[s].hasError) { throw helperResults[s].error; }
    }

    const packedOffsets = new Float64Array(fileCount);
    const packedLengths = new Uint32Array(fileCount);
    const uncompressedLengths = new Uint32Array(fileCount);
    const compressionMethods = new Uint8Array(fileCount);

    /**
     * @param {number} start
     * @param {number} end
     * @param {PackedSourceZipMediaSliceResult} sliceResult
     * @returns {boolean}
     */
    const applySlice = (start, end, sliceResult) => {
        const sliceCount = end - start;
        if (
            sliceResult.packedOffsets.length !== sliceCount ||
            sliceResult.packedLengths.length !== sliceCount ||
            sliceResult.uncompressedLengths.length !== sliceCount ||
            sliceResult.compressionMethods.length !== sliceCount ||
            sliceResult.rangeEnd - rangeStart > maxSpan
        ) {
            return false;
        }
        packedOffsets.set(sliceResult.packedOffsets, start);
        packedLengths.set(sliceResult.packedLengths, start);
        uncompressedLengths.set(sliceResult.uncompressedLengths, start);
        compressionMethods.set(sliceResult.compressionMethods, start);
        readMs += sliceResult.readMs;
        validationMs += sliceResult.validationMs;
        rangeReadCount += sliceResult.rangeReadCount;
        rangeReadBytes += sliceResult.rangeReadBytes;
        uncompressedBytes += sliceResult.uncompressedBytes;
        return true;
    };

    if (!applySlice(0, firstSliceEnd, primaryResult)) { return null; }
    let rangeEnd = primaryResult.rangeEnd;
    for (let s = 0; s < helperSlices.length; ++s) {
        const sliceInfo = helperSlices[s];
        let sliceResult = helperResults[s].result;
        if (sliceResult === null) {
            const retryReq = packSourceZipMediaSlice(archive, orderedFiles, sliceInfo.start, sliceInfo.end, rangeStart, earlySpanEnd, maxSpan);
            sliceResult = await validatePackedSourceZipMediaSlice(retryReq, checkCancellation);
            if (sliceResult === null) { return null; }
        }
        if (orderedFiles[sliceInfo.start].offset < rangeEnd) { return null; }
        if (!applySlice(sliceInfo.start, sliceInfo.end, sliceResult)) { return null; }
        rangeEnd = sliceResult.rangeEnd;
    }

    const blob = archive.slice(rangeStart, rangeEnd);
    if (blob.size !== rangeEnd - rangeStart) { return null; }
    return {
        blob,
        filenames,
        packedOffsets,
        packedLengths,
        uncompressedLengths,
        compressionMethods,
        readMs,
        validationMs,
        rangeReadCount,
        rangeReadBytes,
        compressedBytes: compressedTotal,
        uncompressedBytes,
    };
}

/** @typedef {{blob: Blob|null, plan: import('./dictionary-generation-media-store.js').GenerationMediaIndex} & SourceMediaMetrics} SourceMediaIndexPack */
/** @typedef {Array<{type: string, source: {path: string}}>|import('@zip.js/zip.js').Entry[]|CompactImageCatalog} SourceMediaFiles */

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
 * @param {import('@zip.js/zip.js').Entry[]|CompactImageCatalog} files
 * @param {import('./term-bank-source-pipeline.js').RawZipPayloadReader} reader
 * @param {() => void} checkCancellation
 * @param {(geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry, offset: number, data: Blob|Uint8Array, expectedTotalBytes?: number) => void} [onRangeReady]
 * @param {ValidateSourceZipMediaSlice} [validateSlice]
 * @param {boolean} [streamValidatedWindowBytes]
 * @param {number} [parallelSliceCount]
 * @param {MediaParallelScalingOptions} [parallelScaling]
 * @returns {Promise<SourceMediaIndexPack|null>}
 */
export async function preparePackedSourceZipMediaIndex(archive, files, reader, checkCancellation, onRangeReady, validateSlice, streamValidatedWindowBytes = false, parallelSliceCount = 2, parallelScaling = void 0) {
    const ordered = Array.isArray(files) ? sortEntriesByOffset(files) : sortCatalogByOffset(files)
    return await preparePackedSourceZipMediaFiles(archive, ordered, null, reader, checkCancellation, true, onRangeReady, validateSlice, streamValidatedWindowBytes, parallelSliceCount, parallelScaling)
}

/**
 * Write verified payload ranges directly into a sorted-path generation media
 * index (v3) for archives with arbitrary ASCII image paths, mixed extensions,
 * or payloads up to 1 GiB. Supports parallel validation and range streaming.
 * @param {Blob} archive
 * @param {import('@zip.js/zip.js').Entry[]|CompactImageCatalog} files
 * @param {import('./term-bank-source-pipeline.js').RawZipPayloadReader} reader
 * @param {() => void} checkCancellation
 * @param {(geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry, offset: number, data: Blob|Uint8Array, expectedTotalBytes?: number) => void} [onRangeReady]
 * @param {ValidateSourceZipMediaSlice} [validateSlice]
 * @param {boolean} [streamValidatedWindowBytes]
 * @param {number} [parallelSliceCount]
 * @param {MediaParallelScalingOptions} [parallelScaling]
 * @returns {Promise<SourceMediaIndexPack|null>}
 */
export async function preparePackedSourceZipMediaPathIndex(archive, files, reader, checkCancellation, onRangeReady, validateSlice, streamValidatedWindowBytes = false, parallelSliceCount = 4, parallelScaling = void 0) {
    const ordered = Array.isArray(files) ? sortEntriesByOffset(files) : sortCatalogByOffset(files)
    return await preparePackedSourceZipMediaFiles(archive, ordered, null, reader, checkCancellation, 'path-v3', onRangeReady, validateSlice, streamValidatedWindowBytes, parallelSliceCount, parallelScaling)
}

/* eslint-enable @stylistic/semi */

/**
 * @overload
 * @param {Blob} archive
 * @param {SourceMediaFiles} sources
 * @param {import('dictionary-importer').ArchiveFileMap|null} fileMap
 * @param {import('./term-bank-source-pipeline.js').RawZipPayloadReader} reader
 * @param {() => void} checkCancellation
 * @param {true|'path-v3'} indexOutput
 * @param {(geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry, offset: number, data: Blob|Uint8Array, expectedTotalBytes?: number) => void} [onRangeReady]
 * @param {ValidateSourceZipMediaSlice} [validateSlice]
 * @param {boolean} [streamValidatedWindowBytes]
 * @param {number} [parallelSliceCount]
 * @param {MediaParallelScalingOptions} [parallelScaling]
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
 * @param {boolean|'path-v3'} [indexOutput]
 * @param {(geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry, offset: number, data: Blob|Uint8Array, expectedTotalBytes?: number) => void} [onRangeReady]
 * @param {ValidateSourceZipMediaSlice} [validateSlice]
 * @param {boolean} [streamValidatedWindowBytes]
 * @param {number} [parallelSliceCount]
 * @param {MediaParallelScalingOptions} [parallelScaling]
 * @returns {Promise<SourceMediaPack|SourceMediaIndexPack|null>}
 */
async function preparePackedSourceZipMediaFiles(archive, sources, fileMap, reader, checkCancellation, indexOutput = false, onRangeReady, validateSlice, streamValidatedWindowBytes = false, parallelSliceCount = 2, parallelScaling = void 0) {
    /* eslint-disable @stylistic/semi */
    const isPathV3 = indexOutput === 'path-v3'
    const isCatalog = !Array.isArray(sources) && sources.kind === 'compact-image-catalog'
    const catalog = isCatalog ? /** @type {CompactImageCatalog} */ (sources) : null
    const sourceLength = catalog !== null ? catalog.count : /** @type {Array<unknown>} */ (sources).length
    const minImageCount = isPathV3 ? MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT : MIN_SOURCE_ZIP_IMAGE_COUNT
    const minArchiveBytes = isPathV3 ? MIN_EXTERNAL_ARCHIVE_BYTES : MIN_ARCHIVE_BYTES
    const maxPackedBytesLimit = isPathV3 ? MAX_V3_PACKED_MEDIA_BYTES : MAX_PACKED_MEDIA_BYTES
    const parallelMinCount = isPathV3 ? PARALLEL_SOURCE_ZIP_PATH_MEDIA_MIN_COUNT : PARALLEL_SOURCE_ZIP_MEDIA_MIN_COUNT
    if (sourceLength < minImageCount || archive.size <= minArchiveBytes || (!isPathV3 && !reader.supportsBatchReads())) { return null }

    if (catalog !== null) {
        for (let i = 1; i < catalog.count; ++i) {
            if (catalog.offsets[i] < catalog.offsets[i - 1]) {
                return null;
            }
        }
    }

    const indexFiles = (indexOutput !== false && catalog === null) ? /** @type {import('@zip.js/zip.js').Entry[]} */ (sources) : null
    const hasIndexOutput = indexOutput !== false
    const getIndexedOffset = (/** @type {number} */ i) => (catalog !== null ? catalog.offsets[i] : /** @type {import('@zip.js/zip.js').Entry[]} */ (indexFiles)[i].offset)
    const getIndexedCompressedSize = (/** @type {number} */ i) => (catalog !== null ? catalog.compressedSizes[i] : /** @type {import('@zip.js/zip.js').Entry[]} */ (indexFiles)[i].compressedSize)
    const getIndexedUncompressedSize = (/** @type {number} */ i) => (catalog !== null ? catalog.uncompressedSizes[i] : /** @type {import('@zip.js/zip.js').Entry[]} */ (indexFiles)[i].uncompressedSize)
    const getIndexedCompressionMethod = (/** @type {number} */ i) => (catalog !== null ? catalog.compressionMethods[i] : /** @type {import('@zip.js/zip.js').Entry[]} */ (indexFiles)[i].compressionMethod)
    const getIndexedRawFilename = (/** @type {number} */ i) => (
        catalog !== null ?
            catalog.rawFilenamesData.subarray(catalog.rawFilenameOffsets[i], catalog.rawFilenameOffsets[i + 1]) :
            /** @type {import('@zip.js/zip.js').Entry[]} */ (indexFiles)[i].rawFilename
    )
    const getIndexedFilename = (/** @type {number} */ i) => (catalog !== null ? catalog.getFilename(i) : /** @type {import('@zip.js/zip.js').Entry[]} */ (indexFiles)[i].filename)
    let useCompactV4 = false
    if (!isPathV3 && hasIndexOutput && onRangeReady !== void 0 && streamValidatedWindowBytes && sourceLength >= parallelMinCount) {
        let eligibleV4 = true
        let rawSum = 0
        for (let i = 0; i < sourceLength; ++i) {
            const uSize = getIndexedUncompressedSize(i)
            const cSize = getIndexedCompressedSize(i)
            const method = getIndexedCompressionMethod(i)
            if (
                uSize <= 0 ||
                uSize > 16383 ||
                (method !== 0 && !(method === 8 && uSize <= cSize))
            ) {
                eligibleV4 = false
                break
            }
            rawSum += uSize
            if (rawSum > MAX_PACKED_MEDIA_BYTES) {
                eligibleV4 = false
                break
            }
        }
        if (eligibleV4) { useCompactV4 = true }
    }
    const rawFilenamesArg = catalog !== null ? {data: catalog.rawFilenamesData, offsets: catalog.rawFilenameOffsets} : null
    const firstIsWebp = hasIndexOutput && (
        catalog !== null ?
            (() => {
                const start = catalog.rawFilenameOffsets[0];
                const end = catalog.rawFilenameOffsets[1];
                return (
                    end - start >= 5 &&
                    catalog.rawFilenamesData[end - 5] === 0x2e &&
                    (catalog.rawFilenamesData[end - 4] | 0x20) === 0x77 &&
                    (catalog.rawFilenamesData[end - 3] | 0x20) === 0x65 &&
                    (catalog.rawFilenamesData[end - 2] | 0x20) === 0x62 &&
                    (catalog.rawFilenamesData[end - 1] | 0x20) === 0x70
                );
            })() :
            /** @type {import('@zip.js/zip.js').Entry[]} */ (indexFiles)[0].filename.toLowerCase().endsWith('.webp')
    )
    const indexWriter = !hasIndexOutput ?
        null :
        (isPathV3 ?
            createGenerationMediaPathIndexWriter(sourceLength, getIndexedFilename, rawFilenamesArg) :
            ((useCompactV4 ?
                (firstIsWebp ?
                    createGenerationMediaV5IndexWriter(sourceLength, getIndexedFilename, rawFilenamesArg) :
                    createGenerationMediaCompactIndexWriter(sourceLength, getIndexedFilename, rawFilenamesArg)) :
                null) ??
                createGenerationMediaIndexWriter(sourceLength, getIndexedFilename, rawFilenamesArg)))
    if (hasIndexOutput && indexWriter === null) { return null }
    const indexGeometry = indexWriter?.geometry() ?? null
    if (indexGeometry !== null && (indexGeometry.version === 2 || indexGeometry.version === 4 || indexGeometry.version === 5) && indexGeometry.prefix.startsWith('mdict-media/')) { return null }
    const elideWebpHeaders = indexGeometry !== null && (indexGeometry.version === 4 || indexGeometry.version === 5) && indexGeometry.suffix.toLowerCase() === '.webp'
    const compactWebpBlockHeaders = elideWebpHeaders && indexGeometry.version === 5
    /** @type {Uint32Array|null} */
    let v5BlockIdsAll = null
    if (compactWebpBlockHeaders && indexWriter !== null && indexGeometry !== null && indexGeometry.version === 5 && 'getIds' in indexWriter && typeof indexWriter.getIds === 'function') {
        const ids = indexWriter.getIds();
        const firstId = indexGeometry.firstId
        v5BlockIdsAll = new Uint32Array(ids.length)
        for (let i = 0; i < ids.length; ++i) {
            v5BlockIdsAll[i] = (ids[i] - firstId) >>> 6
        }
    }
    /**
     * @param {number} start
     * @param {number} end
     * @returns {Uint32Array|null}
     */
    const makeV5BlockIds = (start, end) => {
        if (!compactWebpBlockHeaders || !hasIndexOutput || indexGeometry === null || indexGeometry.version !== 5) {
            return null;
        }
        if (v5BlockIdsAll !== null) {
            return v5BlockIdsAll.slice(start, end);
        }
        const count = end - start;
        const firstId = indexGeometry.firstId;
        const prefixLen = indexGeometry.prefix.length;
        const suffixLen = indexGeometry.suffix.length;
        const ids = new Uint32Array(count);
        for (let i = 0; i < count; ++i) {
            ids[i] = (parseV4EntryId(getIndexedFilename(start + i), prefixLen, suffixLen) - firstId) >>> 6;
        }
        return ids;
    };
    const packSlice = (/** @type {number} */ start, /** @type {number} */ end, /** @type {number} */ compactBaseOffset, /** @type {number} */ compactTotalBytes, /** @type {Uint32Array|null} */ blockIds) => {
        const spanEnd = Number(earlySpanEnd);
        return catalog !== null ?
            packSourceZipMediaSliceFromCatalog(archive, catalog, start, end, rangeStart, spanEnd, maxSpan, compactPayloads, compactBaseOffset, compactTotalBytes, elideWebpHeaders, blockIds) :
            packSourceZipMediaSlice(archive, /** @type {import('@zip.js/zip.js').Entry[]} */ (indexFiles), start, end, rangeStart, spanEnd, maxSpan, compactPayloads, compactBaseOffset, compactTotalBytes, elideWebpHeaders, blockIds);
    };
    /**
     * @param {PackedSourceZipMediaSliceResult} sliceResult
     * @returns {boolean}
     */
    const applyV5BlockTemplates = (sliceResult) => {
        if (!compactWebpBlockHeaders || indexWriter === null) { return true; }
        const tIds = sliceResult.blockTemplateIds;
        const tBytes = sliceResult.blockTemplates;
        if (!(tIds instanceof Uint32Array) || !(tBytes instanceof Uint8Array) || tIds.length === 0) { return true; }
        if (tBytes.byteLength !== tIds.length * 48) { return false; }
        const setTemplateFn = /** @type {unknown} */ (Reflect.get(indexWriter, 'setBlockTemplate'));
        if (typeof setTemplateFn !== 'function') { return false; }
        const callSetTemplate = /** @type {(blockIndex: number, templateBytes: Uint8Array) => boolean} */ (setTemplateFn);
        for (let t = 0; t < tIds.length; ++t) {
            if (!callSetTemplate(tIds[t], tBytes.subarray(t * 48, (t + 1) * 48))) {
                return false;
            }
        }
        return true;
    };
    const records = []
    const paths = hasIndexOutput ? null : new Set()
    let previousOffset = -1
    /* eslint-enable @stylistic/semi */
    let rangeStart = Infinity;
    let rangeEndLowerBound = 0;
    let compressedTotal = 0;
    let compactTotal = 0;
    if (catalog !== null) {
        const archiveSize = archive.size;
        for (let i = 0; i < catalog.count; ++i) {
            const offset = catalog.offsets[i];
            const compressedSize = catalog.compressedSizes[i];
            const uncompressedSize = catalog.uncompressedSizes[i];
            const compressionMethod = catalog.compressionMethods[i];
            const fnLen = catalog.rawFilenameOffsets[i + 1] - catalog.rawFilenameOffsets[i];
            if (
                !Number.isSafeInteger(offset) || offset < 0 || offset >= archiveSize ||
                !Number.isSafeInteger(compressedSize) || compressedSize < 0 || compressedSize > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES ||
                !Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0 || uncompressedSize > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES ||
                (compressionMethod !== 0 && compressionMethod !== 8) ||
                fnLen <= 0 || fnLen > 0xffff ||
                offset <= previousOffset
            ) {
                return null;
            }
            const firstPossibleEnd = offset + ZIP_LOCAL_HEADER_BYTES + fnLen + compressedSize;
            if (!Number.isSafeInteger(firstPossibleEnd) || firstPossibleEnd > archiveSize) { return null; }
            previousOffset = offset;
            if (offset < rangeStart) { rangeStart = offset; }
            if (firstPossibleEnd > rangeEndLowerBound) { rangeEndLowerBound = firstPossibleEnd; }
            compressedTotal += compressedSize;
            compactTotal += getCompactMediaEntryLength(compressionMethod, compressedSize, uncompressedSize);
        }
    } else {
        for (const source of /** @type {Array<unknown>} */ (sources)) {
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
            const firstPossibleEnd = getValidatedRawSourceEntryEnd(file, path, archive.size);
            if (firstPossibleEnd < 0) { return null; }
            const {offset, compressedSize, uncompressedSize, compressionMethod} = file;
            /* eslint-disable @stylistic/semi */
            if (indexFiles !== null && offset <= previousOffset) { return null }
            previousOffset = offset
            /* eslint-enable @stylistic/semi */
            rangeStart = Math.min(rangeStart, offset);
            rangeEndLowerBound = Math.max(rangeEndLowerBound, firstPossibleEnd);
            compressedTotal += compressedSize;
            compactTotal += getCompactMediaEntryLength(compressionMethod, compressedSize, uncompressedSize);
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
    }

    const maxSpan = Math.min(maxPackedBytesLimit, compressedTotal * (1 + MAX_RELATIVE_RANGE_OVERHEAD));
    if (rangeEndLowerBound - rangeStart > maxSpan) { return null; }

    /* eslint-disable @stylistic/semi */
    const byOffset = hasIndexOutput ? [] : [...records].sort((a, b) => a.offset - b.offset)
    const fileCount = hasIndexOutput ? sourceLength : byOffset.length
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
    /** @type {number|null} */
    let earlySpanEnd = null;
    let earlySpanBlob = null;
    let earlySpanReady = false;
    let streamValidatedWindows = false;
    let compactPayloads = false;
    let expectedTotalBytes = 0;
    if ((onRangeReady !== void 0 || isPathV3) && indexGeometry !== null && hasIndexOutput && fileCount > 0) {
        const lastIdx = fileCount - 1;
        const lastRawFn = getIndexedRawFilename(lastIdx);
        checkCancellation();
        const headerReadStart = Date.now();
        const earlySpan = await getEarlySourceMediaSpanEndFromRaw(
            archive,
            getIndexedOffset(lastIdx),
            lastRawFn,
            getIndexedCompressedSize(lastIdx),
            getIndexedCompressionMethod(lastIdx),
            rangeStart,
            maxSpan,
        );
        readMs += Math.max(0, Date.now() - headerReadStart);
        ++rangeReadCount;
        rangeReadBytes += ZIP_LOCAL_HEADER_BYTES + lastRawFn.byteLength;
        checkCancellation();
        if (earlySpan !== null) {
            const blob = archive.slice(rangeStart, earlySpan);
            if (blob.size === earlySpan - rangeStart) {
                earlySpanEnd = earlySpan;
                earlySpanBlob = blob;
                earlySpanReady = true;
                const rawSpanBytes = earlySpan - rangeStart;
                expectedTotalBytes = rawSpanBytes;
                streamValidatedWindows = (
                    onRangeReady !== void 0 &&
                    streamValidatedWindowBytes &&
                    fileCount >= parallelMinCount &&
                    expectedTotalBytes > PACKED_MEDIA_WINDOW_BYTES
                );
                const wasteBytes = rawSpanBytes - compactTotal;
                if (
                    streamValidatedWindows &&
                    !elideWebpHeaders &&
                    compactTotal > 0 &&
                    compactTotal <= maxPackedBytesLimit &&
                    wasteBytes >= MIN_COMPACT_MEDIA_WASTE_BYTES &&
                    wasteBytes * 100 >= rawSpanBytes * MIN_COMPACT_MEDIA_WASTE_PERCENT
                ) {
                    compactPayloads = true;
                    expectedTotalBytes = compactTotal;
                }
                if (onRangeReady !== void 0 && !streamValidatedWindows) {
                    onRangeReady(indexGeometry, 0, blob);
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
        hasIndexOutput &&
        earlySpanEnd !== null &&
        fileCount >= parallelMinCount
    );
    const sliceDivisor = isPathV3 ? 2048 : 16384;
    const activeSliceCount = useParallelSlice ? Math.min(requestedSlices, Math.max(2, Math.floor(fileCount / sliceDivisor))) : 1;
    /** @type {number[]} */
    const sliceBounds = new Array(activeSliceCount + 1);
    sliceBounds[0] = 0;
    sliceBounds[activeSliceCount] = fileCount;
    if (activeSliceCount > 1 && hasIndexOutput && parallelScaling === void 0) {
        const prefixBytes = new Float64Array(fileCount + 1);
        for (let i = 0; i < fileCount; ++i) {
            const weight = Math.max(1, getIndexedCompressedSize(i) || getIndexedUncompressedSize(i) || 1);
            prefixBytes[i + 1] = prefixBytes[i] + weight;
        }
        const totalSliceBytes = prefixBytes[fileCount];
        let cursor = 0;
        for (let s = 1; s < activeSliceCount; ++s) {
            const targetBytes = (totalSliceBytes * s) / activeSliceCount;
            const minBound = sliceBounds[s - 1] + 1;
            const maxBound = fileCount - (activeSliceCount - s);
            if (cursor < minBound) { cursor = minBound; }
            while (cursor < maxBound && prefixBytes[cursor] < targetBytes) {
                ++cursor;
            }
            sliceBounds[s] = cursor;
        }
        if (compactWebpBlockHeaders && indexGeometry !== null && indexGeometry.version === 5) {
            const firstId = indexGeometry.firstId;
            const prefixLen = indexGeometry.prefix.length;
            const suffixLen = indexGeometry.suffix.length;
            for (let s = 1; s < activeSliceCount; ++s) {
                let bound = sliceBounds[s];
                if (bound <= sliceBounds[s - 1]) { bound = sliceBounds[s - 1] + 1; }
                const maxBound = fileCount - (activeSliceCount - s);
                if (bound > maxBound) { bound = maxBound; }
                if (bound > 0 && bound < fileCount) {
                    const prevBlock = v5BlockIdsAll !== null ?
                        v5BlockIdsAll[bound - 1] :
                        (parseV4EntryId(getIndexedFilename(bound - 1), prefixLen, suffixLen) - firstId) >>> 6;
                    while (
                        bound < maxBound &&
                        (v5BlockIdsAll !== null ?
                            v5BlockIdsAll[bound] :
                            (parseV4EntryId(getIndexedFilename(bound), prefixLen, suffixLen) - firstId) >>> 6) === prevBlock
                    ) {
                        ++bound;
                    }
                }
                sliceBounds[s] = bound;
            }
        }
    }
    const firstSliceEnd = activeSliceCount > 1 ? sliceBounds[1] : fileCount;
    /** @type {Array<{start: number, end: number, compactStart: number, emittedRange: boolean, emittedEnd: number, bufferedChunks: Array<Blob|Uint8Array>, promise: Promise<PackedSourceZipMediaSliceResult|null>}>} */
    const helperSlices = [];
    const helperAbortController = typeof AbortController === 'function' ? new AbortController() : null;
    let helperRangeStopped = false;
    let sequentialCursor = 0;

    /**
     * @param {number} sliceStart
     * @param {number} sliceEnd
     * @param {PackedSourceZipMediaSliceResult} sliceResult
     * @param {number} baseOffset
     * @param {boolean} updateRangeEnd
     * @returns {boolean}
     */
    const applyIndexedSliceResultWithBase = (sliceStart, sliceEnd, sliceResult, baseOffset, updateRangeEnd) => {
        if (!hasIndexOutput || indexWriter === null) { return false; }
        const sliceCount = sliceEnd - sliceStart;
        if (
            sliceResult.packedOffsets.length !== sliceCount ||
            sliceResult.packedLengths.length !== sliceCount ||
            sliceResult.uncompressedLengths.length !== sliceCount ||
            sliceResult.compressionMethods.length !== sliceCount ||
            sliceResult.signatures.length !== sliceCount ||
            sliceResult.rangeEnd - rangeStart > maxSpan
        ) {
            return false;
        }
        if (!applyV5BlockTemplates(sliceResult)) { return false; }
        const writeTrustedFn = catalog !== null ?
            /** @type {((index: number, offset: number, length: number, outputLength: number, method: number, signature: number, webpMode?: number) => boolean)|undefined} */ (Reflect.get(indexWriter, 'writeTrustedIndex')) :
            void 0;
        const writeFn = /** @type {(index: number, path: string, offset: number, length: number, outputLength: number, method: number, signature: number, webpMode?: number) => boolean} */ (indexWriter.write);
        for (let i = 0; i < sliceCount; ++i) {
            const idx = sliceStart + i;
            const ok = typeof writeTrustedFn === 'function' ?
                (elideWebpHeaders ?
                    writeTrustedFn(idx, baseOffset + sliceResult.packedOffsets[i], sliceResult.packedLengths[i], sliceResult.uncompressedLengths[i], 0, sliceResult.signatures[i], sliceResult.webpModes?.[i] ?? 0) :
                    writeTrustedFn(idx, sliceResult.packedOffsets[i], sliceResult.packedLengths[i], sliceResult.uncompressedLengths[i], sliceResult.compressionMethods[i], sliceResult.signatures[i])) :
                (elideWebpHeaders ?
                    writeFn(idx, getIndexedFilename(idx), baseOffset + sliceResult.packedOffsets[i], sliceResult.packedLengths[i], sliceResult.uncompressedLengths[i], 0, sliceResult.signatures[i], sliceResult.webpModes?.[i] ?? 0) :
                    writeFn(idx, getIndexedFilename(idx), sliceResult.packedOffsets[i], sliceResult.packedLengths[i], sliceResult.uncompressedLengths[i], sliceResult.compressionMethods[i], sliceResult.signatures[i]));
            if (!ok) {
                return false;
            }
        }
        if (updateRangeEnd) {
            rangeEnd = sliceResult.rangeEnd;
        }
        readMs += sliceResult.readMs;
        validationMs += sliceResult.validationMs;
        rangeReadCount += sliceResult.rangeReadCount;
        rangeReadBytes += sliceResult.rangeReadBytes;
        uncompressedBytes += sliceResult.uncompressedBytes;
        return true;
    };

    if (
        useParallelSlice &&
        (isPathV3 || compactPayloads || elideWebpHeaders) &&
        parallelScaling !== void 0 &&
        typeof parallelScaling.createWorkerSession === 'function' &&
        hasIndexOutput &&
        indexWriter !== null &&
        indexGeometry !== null &&
        earlySpanEnd !== null
    ) {
        /** @type {Array<{start: number, end: number, compactStart: number}>} */
        const units = [];
        if (elideWebpHeaders && (indexGeometry.version === 4 || indexGeometry.version === 5)) {
            const firstId = indexGeometry.firstId;
            const prefixLen = indexGeometry.prefix.length;
            const suffixLen = indexGeometry.suffix.length;
            const v4UnitTargetBytes = (
                typeof parallelScaling.v4UnitTargetBytes === 'number' &&
                Number.isSafeInteger(parallelScaling.v4UnitTargetBytes) &&
                parallelScaling.v4UnitTargetBytes > 0
            ) ?
                parallelScaling.v4UnitTargetBytes :
                V4_WORK_UNIT_TARGET_BYTES;
            let unitStart = 0;
            let unitBytes = 0;
            let i = 0;
            while (i < fileCount) {
                const blockId = v5BlockIdsAll !== null ?
                    v5BlockIdsAll[i] :
                    (parseV4EntryId(getIndexedFilename(i), prefixLen, suffixLen) - firstId) >>> 6;
                let blockEnd = i;
                let blockBytes = 0;
                while (
                    blockEnd < fileCount &&
                    (v5BlockIdsAll !== null ?
                        v5BlockIdsAll[blockEnd] :
                        (parseV4EntryId(getIndexedFilename(blockEnd), prefixLen, suffixLen) - firstId) >>> 6) === blockId
                ) {
                    blockBytes += getIndexedUncompressedSize(blockEnd);
                    ++blockEnd;
                }
                if (unitBytes > 0 && unitBytes + blockBytes > v4UnitTargetBytes) {
                    units.push({start: unitStart, end: i, compactStart: 0});
                    unitStart = i;
                    unitBytes = 0;
                }
                unitBytes += blockBytes;
                i = blockEnd;
            }
            if (unitStart < fileCount) {
                units.push({start: unitStart, end: fileCount, compactStart: 0});
            }
        } else {
            let totalWeight = 0;
            for (let i = 0; i < fileCount; ++i) {
                totalWeight += Math.max(1, getIndexedCompressedSize(i) || getIndexedUncompressedSize(i) || 1);
            }
            const targetWeight = Math.max(V3_WORK_UNIT_TARGET_MIN_BYTES, Math.ceil(totalWeight / V3_WORK_UNIT_MAX_COUNT));
            let cursor = 0;
            let compactCursor = 0;
            while (cursor < fileCount) {
                const unitStart = cursor;
                const unitCompactStart = compactCursor;
                let unitWeight = 0;
                while (cursor < fileCount && (cursor === unitStart || unitWeight < targetWeight)) {
                    const cSize = getIndexedCompressedSize(cursor);
                    const uSize = getIndexedUncompressedSize(cursor);
                    unitWeight += Math.max(1, cSize || uSize || 1);
                    if (compactPayloads) {
                        compactCursor += getCompactMediaEntryLength(getIndexedCompressionMethod(cursor), cSize, uSize);
                    }
                    ++cursor;
                }
                if (units.length > 0 && cursor === fileCount && cursor - unitStart < V3_WORK_UNIT_MIN_TAIL_ENTRIES) {
                    units[units.length - 1].end = cursor;
                } else {
                    units.push({start: unitStart, end: cursor, compactStart: unitCompactStart});
                }
            }
        }

        if (units.length >= 2) {
            const unitCount = units.length;
            const unitDone = new Uint8Array(unitCount);
            const unitRangeEnds = new Float64Array(unitCount);
            /** @type {Array<PackedSourceZipMediaSliceResult|null>} */
            const unitResults = new Array(unitCount).fill(null);
            const unitEmitted = new Uint8Array(unitCount);
            const unitEmittedEnd = new Float64Array(unitCount);
            /** @type {number[]} */
            const fallbackUnits = [];
            let nextUnitIndex = 0;
            let aborted = false;
            let hasFatalError = false;
            /** @type {unknown} */
            let fatalError = null;
            let activeWorkers = 1;
            let spawnedHelperCount = 0;
            /** @type {MediaHelperWorkerSession[]} */
            const sessions = [];
            /** @type {() => void} */
            let resolveAllDone = () => {};
            /** @type {Promise<void>} */
            const allDone = new Promise((resolve) => { resolveAllDone = resolve; });

            /**
             * @param {unknown} error
             * @param {boolean} isFatal
             */
            const abortPool = (error, isFatal) => {
                if (isFatal && !hasFatalError) {
                    hasFatalError = true;
                    fatalError = error;
                }
                if (!aborted) {
                    aborted = true;
                    helperAbortController?.abort();
                }
            };

            /**
             * @param {number} u
             * @param {PackedSourceZipMediaSliceResult} result
             * @param {Array<Blob|Uint8Array>} payloadChunks
             * @returns {boolean}
             */
            const commitElidedUnit = (u, result, payloadChunks) => {
                const unit = units[u];
                const sliceCount = unit.end - unit.start;
                if (result.packedLengths.length !== sliceCount) { return false; }
                let expectedBytes = 0;
                for (let k = 0; k < sliceCount; ++k) {
                    expectedBytes += result.packedLengths[k];
                }
                let actualBytes = 0;
                for (const chunk of payloadChunks) {
                    actualBytes += chunk instanceof Uint8Array ? chunk.byteLength : chunk.size;
                }
                if (streamValidatedWindows && onRangeReady !== void 0 && actualBytes !== expectedBytes) {
                    return false;
                }
                let unitBaseOffset = 0;
                if (streamValidatedWindows && onRangeReady !== void 0) {
                    unitBaseOffset = sequentialCursor;
                    for (const chunk of payloadChunks) {
                        const len = chunk instanceof Uint8Array ? chunk.byteLength : chunk.size;
                        if (len <= 0) { continue; }
                        onRangeReady(indexGeometry, sequentialCursor, chunk);
                        sequentialCursor += len;
                    }
                }
                if (!applyIndexedSliceResultWithBase(unit.start, unit.end, result, unitBaseOffset, false)) {
                    return false;
                }
                unitRangeEnds[u] = result.rangeEnd;
                unitDone[u] = 1;
                return true;
            };

            /**
             * @param {number} u
             * @returns {PackedSourceZipMediaSliceRequest}
             */
            const buildUnitRequest = (u) => {
                const unit = units[u];
                return packSlice(
                    unit.start,
                    unit.end,
                    elideWebpHeaders ? 0 : unit.compactStart,
                    elideWebpHeaders ? 0 : compactTotal,
                    makeV5BlockIds(unit.start, unit.end),
                );
            };

            const finishWorker = () => {
                --activeWorkers;
                if (activeWorkers === 0) { resolveAllDone(); }
            };

            const runPrimaryWorker = () => {
                ++activeWorkers;
                void (async () => {
                    try {
                        while (!aborted) {
                            const u = nextUnitIndex++;
                            if (u >= unitCount) { break; }
                            const unit = units[u];
                            const request = buildUnitRequest(u);
                            /** @type {Array<Blob|Uint8Array>} */
                            const collected = [];
                            const onUnitRange = streamValidatedWindows && onRangeReady !== void 0 ?
                                (/** @type {number} */ offset, /** @type {Blob|Uint8Array} */ data, /** @type {number} */ total) => {
                                    if (aborted) { return; }
                                    if (elideWebpHeaders) {
                                        collected.push(data);
                                        return;
                                    }
                                    const dataLength = data instanceof Uint8Array ? data.byteLength : data.size;
                                    unitEmitted[u] = 1;
                                    unitEmittedEnd[u] = Math.max(
                                        unitEmittedEnd[u],
                                        (compactPayloads ? offset : (rangeStart + offset)) + dataLength,
                                    );
                                    onRangeReady(indexGeometry, offset, data, total);
                                } :
                                void 0;
                            const result = await validatePackedSourceZipMediaSlice(request, checkCancellation, onUnitRange);
                            if (aborted) { break; }
                            if (result === null) {
                                abortPool(null, false);
                                break;
                            }
                            if (elideWebpHeaders) {
                                if (!commitElidedUnit(u, result, collected)) {
                                    abortPool(null, false);
                                    break;
                                }
                            } else {
                                unitResults[u] = result;
                                unitRangeEnds[u] = result.rangeEnd;
                                unitDone[u] = 1;
                            }
                            void unit;
                        }
                    } catch (error) {
                        abortPool(error, true);
                    } finally {
                        finishWorker();
                    }
                })();
            };

            const maxHelpers = Math.max(0, Math.min(Math.max(activeSliceCount, parallelScaling.maxWorkerCount) - 1, unitCount - 1));
            const initialHelpers = Math.max(0, Math.min(activeSliceCount - 1, maxHelpers));

            const spawnHelperWorker = () => {
                if (aborted || spawnedHelperCount >= maxHelpers || nextUnitIndex >= unitCount) { return; }
                ++spawnedHelperCount;
                const session = parallelScaling.createWorkerSession(helperAbortController?.signal);
                sessions.push(session);
                ++activeWorkers;
                void (async () => {
                    try {
                        if (typeof session.ready === 'function') {
                            const ready = await session.ready();
                            if (!ready || aborted) { return; }
                        }
                        while (!aborted) {
                            const u = nextUnitIndex++;
                            if (u >= unitCount) { break; }
                            const request = buildUnitRequest(u);
                            const onUnitRange = !elideWebpHeaders && streamValidatedWindows && onRangeReady !== void 0 ?
                                (/** @type {number} */ offset, /** @type {Blob|Uint8Array} */ data, /** @type {number} */ total) => {
                                    if (aborted || helperAbortController?.signal.aborted === true) { return; }
                                    const dataLength = data instanceof Uint8Array ? data.byteLength : data.size;
                                    unitEmitted[u] = 1;
                                    unitEmittedEnd[u] = Math.max(
                                        unitEmittedEnd[u],
                                        (compactPayloads ? offset : (rangeStart + offset)) + dataLength,
                                    );
                                    onRangeReady(indexGeometry, offset, data, total);
                                } :
                                void 0;
                            const reply = await session.runUnit(request, {
                                onValidatedRange: onUnitRange,
                                collectPayload: elideWebpHeaders && streamValidatedWindows && onRangeReady !== void 0,
                            });
                            if (aborted) { break; }
                            const result = reply?.result ?? null;
                            if (result === null) {
                                fallbackUnits.push(u);
                                break;
                            }
                            if (elideWebpHeaders) {
                                const chunks = reply?.payloadChunks ?? [];
                                if (!commitElidedUnit(u, result, chunks)) {
                                    fallbackUnits.push(u);
                                    break;
                                }
                            } else {
                                unitResults[u] = result;
                                unitRangeEnds[u] = result.rangeEnd;
                                unitDone[u] = 1;
                            }
                        }
                    } catch (error) {
                        abortPool(error, true);
                    } finally {
                        finishWorker();
                    }
                })();
            };

            const spawnBoostHelpers = () => {
                const remainingUnits = unitCount - nextUnitIndex;
                const targetHelpers = Math.min(maxHelpers, spawnedHelperCount + Math.max(0, remainingUnits - 1));
                while (!aborted && spawnedHelperCount < targetHelpers && nextUnitIndex < unitCount) {
                    spawnHelperWorker();
                }
            };

            const unsubscribeBoost = parallelScaling.onBoost(spawnBoostHelpers);
            runPrimaryWorker();
            for (let h = 0; h < initialHelpers; ++h) {
                spawnHelperWorker();
            }
            if (parallelScaling.isBoosted()) {
                spawnBoostHelpers();
            }
            finishWorker();
            await allDone;
            unsubscribeBoost();
            for (const session of sessions) {
                session.dispose();
            }
            if (hasFatalError) { throw fatalError; }
            if (aborted) { return null; }

            if (fallbackUnits.length > 0) {
                fallbackUnits.sort((a, b) => a - b);
                for (const u of fallbackUnits) {
                    checkCancellation();
                    const unit = units[u];
                    const request = buildUnitRequest(u);
                    if (elideWebpHeaders) {
                        /** @type {Array<Blob|Uint8Array>} */
                        const collected = [];
                        const onFallbackRange = streamValidatedWindows && onRangeReady !== void 0 ?
                            (/** @type {number} */ _offset, /** @type {Blob|Uint8Array} */ data) => {
                                collected.push(data);
                            } :
                            void 0;
                        const fallbackResult = await validatePackedSourceZipMediaSlice(request, checkCancellation, onFallbackRange);
                        if (fallbackResult === null || !commitElidedUnit(u, fallbackResult, collected)) {
                            return null;
                        }
                    } else {
                        const skipBefore = unitEmitted[u] !== 0 ?
                            unitEmittedEnd[u] :
                            (compactPayloads ? unit.compactStart : getIndexedOffset(unit.start));
                        const onFallbackRange = streamValidatedWindows && onRangeReady !== void 0 ?
                            (/** @type {number} */ offset, /** @type {Blob|Uint8Array} */ data, /** @type {number} */ total) => {
                                const absStart = compactPayloads ? offset : (rangeStart + offset);
                                const dataLen = data instanceof Uint8Array ? data.byteLength : data.size;
                                const absEnd = absStart + dataLen;
                                if (absEnd <= skipBefore) { return; }
                                if (absStart < skipBefore) {
                                    const trim = skipBefore - absStart;
                                    const trimmed = data.slice(trim);
                                    onRangeReady(indexGeometry, compactPayloads ? skipBefore : (skipBefore - rangeStart), trimmed, total);
                                    return;
                                }
                                onRangeReady(indexGeometry, offset, data, total);
                            } :
                            void 0;
                        const fallbackResult = await validatePackedSourceZipMediaSlice(request, checkCancellation, onFallbackRange);
                        if (fallbackResult === null) { return null; }
                        unitResults[u] = fallbackResult;
                        unitRangeEnds[u] = fallbackResult.rangeEnd;
                        unitDone[u] = 1;
                    }
                }
            }

            for (let u = 0; u < unitCount; ++u) {
                if (unitDone[u] === 0) { return null; }
                if (u > 0 && getIndexedOffset(units[u].start) < unitRangeEnds[u - 1]) { return null; }
            }

            if (!elideWebpHeaders) {
                for (let u = 0; u < unitCount; ++u) {
                    const unit = units[u];
                    const result = unitResults[u];
                    if (result === null) { return null; }
                    const unitStartOffset = getIndexedOffset(unit.start);
                    if (
                        u > 0 &&
                        !compactPayloads &&
                        streamValidatedWindows &&
                        onRangeReady !== void 0 &&
                        unitStartOffset > unitRangeEnds[u - 1]
                    ) {
                        onRangeReady(
                            indexGeometry,
                            unitRangeEnds[u - 1] - rangeStart,
                            archive.slice(unitRangeEnds[u - 1], unitStartOffset),
                            expectedTotalBytes,
                        );
                    }
                    if (!applyIndexedSliceResultWithBase(unit.start, unit.end, result, 0, false)) {
                        return null;
                    }
                }
            }
            rangeEnd = unitRangeEnds[unitCount - 1];
            /* eslint-disable @stylistic/semi */
            const blob = (compactPayloads || elideWebpHeaders) ? null : (earlySpanBlob !== null && earlySpanEnd === rangeEnd ? earlySpanBlob : archive.slice(rangeStart, rangeEnd))
            const finalDataBytes = elideWebpHeaders ? sequentialCursor : (compactPayloads ? compactTotal : /** @type {Blob} */ (blob).size)
            const plan = indexWriter.finish(finalDataBytes)
            if (plan === null) { return null }
            return {
                blob,
                plan,
                readMs,
                validationMs,
                rangeReadCount,
                rangeReadBytes,
                compressedBytes: compressedTotal,
                uncompressedBytes,
            }
            /* eslint-enable @stylistic/semi */
        }
    }
    if (activeSliceCount > 1 && validateSlice !== void 0 && hasIndexOutput && earlySpanEnd !== null) {
        let runningCompactOffset = 0;
        let runningCompactIndex = 0;
        /**
         * @param {number} targetIndex
         * @returns {number}
         */
        const advanceCompactOffsetTo = (targetIndex) => {
            if (!compactPayloads) { return 0; }
            while (runningCompactIndex < targetIndex) {
                const idx = runningCompactIndex++;
                runningCompactOffset += getCompactMediaEntryLength(
                    getIndexedCompressionMethod(idx),
                    getIndexedCompressedSize(idx),
                    getIndexedUncompressedSize(idx),
                );
            }
            return runningCompactOffset;
        };
        for (let s = 1; s < activeSliceCount; ++s) {
            const sliceStart = sliceBounds[s];
            const sliceEnd = sliceBounds[s + 1];
            if (sliceEnd <= sliceStart) { continue; }
            const sliceCompactStart = advanceCompactOffsetTo(sliceStart);
            const sliceState = {
                start: sliceStart,
                end: sliceEnd,
                compactStart: sliceCompactStart,
                emittedRange: false,
                emittedEnd: compactPayloads ? sliceCompactStart : getIndexedOffset(sliceStart),
                bufferedChunks: /** @type {Array<Blob|Uint8Array>} */ ([]),
                promise: /** @type {Promise<PackedSourceZipMediaSliceResult|null>} */ (Promise.resolve(null)),
            };
            const sliceRequest = packSlice(
                sliceStart,
                sliceEnd,
                elideWebpHeaders ? 0 : sliceCompactStart,
                elideWebpHeaders ? 0 : compactTotal,
                makeV5BlockIds(sliceStart, sliceEnd),
            );
            const onSliceRange = streamValidatedWindows && onRangeReady !== void 0 && indexGeometry !== null ?
                (/** @type {number} */ offset, /** @type {Blob|Uint8Array} */ data, /** @type {number} */ total) => {
                    if (helperRangeStopped || helperAbortController?.signal.aborted === true) { return; }
                    if (elideWebpHeaders) {
                        sliceState.bufferedChunks.push(data);
                        sliceState.emittedRange = true;
                        return;
                    }
                    const dataLength = data instanceof Uint8Array ? data.byteLength : data.size;
                    sliceState.emittedRange = true;
                    sliceState.emittedEnd = Math.max(
                        sliceState.emittedEnd,
                        (compactPayloads ? offset : (rangeStart + offset)) + dataLength,
                    );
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
    /** @type {PackedSourceZipMediaSliceResult|null} */
    let primarySliceResult = null;
    /** @type {unknown} */
    let primaryError = null;
    let hasPrimaryError = false;
    try {
        if ((isPathV3 || compactPayloads || elideWebpHeaders) && hasIndexOutput && earlySpanEnd !== null) {
            const primaryRequest = packSlice(
                0,
                firstSliceEnd,
                0,
                elideWebpHeaders ? 0 : compactTotal,
                makeV5BlockIds(0, firstSliceEnd),
            );
            const onPrimaryRange = streamValidatedWindows && onRangeReady !== void 0 && indexGeometry !== null ?
                (/** @type {number} */ offset, /** @type {Blob|Uint8Array} */ data, /** @type {number} */ total) => {
                    if (elideWebpHeaders) {
                        const dataLen = data instanceof Uint8Array ? data.byteLength : data.size;
                        onRangeReady(indexGeometry, sequentialCursor, data);
                        sequentialCursor += dataLen;
                        return;
                    }
                    onRangeReady(indexGeometry, offset, data, total);
                } :
                void 0;
            primarySliceResult = await validatePackedSourceZipMediaSlice(primaryRequest, checkCancellation, onPrimaryRange);
            primaryOk = primarySliceResult !== null;
        } else {
            primaryOk = await processRange(0, firstSliceEnd);
        }
    } catch (error) {
        primaryError = error;
        hasPrimaryError = true;
    }

    if (hasPrimaryError || !primaryOk) {
        helperRangeStopped = true;
        helperAbortController?.abort();
        for (const s of helperSlices) { s.bufferedChunks.length = 0; }
    }

    /**
     * @param {number} sliceStart
     * @param {number} sliceEnd
     * @param {PackedSourceZipMediaSliceResult} sliceResult
     * @param {number} [baseOffset=0]
     * @returns {boolean}
     */
    const applyIndexedSliceResult = (sliceStart, sliceEnd, sliceResult, baseOffset = 0) => (
        applyIndexedSliceResultWithBase(sliceStart, sliceEnd, sliceResult, baseOffset, true)
    );

    const cleanupRemainingHelperSlices = async (/** @type {number} */ fromIndex) => {
        helperRangeStopped = true;
        helperAbortController?.abort();
        for (let k = fromIndex; k < helperSlices.length; ++k) {
            helperSlices[k].bufferedChunks.length = 0;
        }
        if (fromIndex < helperSlices.length) {
            await Promise.allSettled(helperSlices.slice(fromIndex).map((item) => item.promise));
        }
    };

    const streamElidedSlicesInOrder = elideWebpHeaders && !hasPrimaryError && primaryOk && helperSlices.length > 0;
    /** @type {Array<{result: PackedSourceZipMediaSliceResult|null, error: unknown, hasError: boolean}>} */
    const helperResults = new Array(helperSlices.length);
    if (!streamElidedSlicesInOrder && helperSlices.length > 0) {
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
    if (!streamElidedSlicesInOrder) {
        for (let s = 0; s < helperResults.length; ++s) {
            if (helperResults[s].hasError) { throw helperResults[s].error; }
        }
    }

    if (primarySliceResult !== null && !applyIndexedSliceResult(0, firstSliceEnd, primarySliceResult, 0)) {
        if (streamElidedSlicesInOrder) { await cleanupRemainingHelperSlices(0); }
        return null;
    }

    for (let s = 0; s < helperSlices.length; ++s) {
        const sliceInfo = helperSlices[s];
        /** @type {PackedSourceZipMediaSliceResult|null} */
        let sliceResult;
        if (streamElidedSlicesInOrder) {
            try {
                sliceResult = await sliceInfo.promise;
            } catch (error) {
                await cleanupRemainingHelperSlices(s + 1);
                throw error;
            }
        } else {
            sliceResult = helperResults[s].result;
        }
        if (sliceResult === null) {
            sliceInfo.bufferedChunks.length = 0;
            if ((isPathV3 || compactPayloads || elideWebpHeaders) && hasIndexOutput && earlySpanEnd !== null) {
                const sliceStartOffset = getIndexedOffset(sliceInfo.start);
                if (sliceStartOffset < rangeEnd) {
                    if (streamElidedSlicesInOrder) { await cleanupRemainingHelperSlices(s + 1); }
                    return null;
                }
                const sliceBaseOffset = sequentialCursor;
                if (
                    !compactPayloads &&
                    !elideWebpHeaders &&
                    streamValidatedWindows &&
                    onRangeReady !== void 0 &&
                    indexGeometry !== null &&
                    sliceStartOffset > rangeEnd
                ) {
                    onRangeReady(indexGeometry, rangeEnd - rangeStart, archive.slice(rangeEnd, sliceStartOffset), expectedTotalBytes);
                }
                const skipBefore = (!elideWebpHeaders && sliceInfo.emittedRange) ?
                    sliceInfo.emittedEnd :
                    (compactPayloads ? sliceInfo.compactStart : sliceStartOffset);
                const fallbackRequest = packSlice(
                    sliceInfo.start,
                    sliceInfo.end,
                    elideWebpHeaders ? 0 : sliceInfo.compactStart,
                    elideWebpHeaders ? 0 : compactTotal,
                    makeV5BlockIds(sliceInfo.start, sliceInfo.end),
                );
                const onFallbackRange = streamValidatedWindows && onRangeReady !== void 0 && indexGeometry !== null ?
                    (/** @type {number} */ offset, /** @type {Blob|Uint8Array} */ data, /** @type {number} */ total) => {
                        if (elideWebpHeaders) {
                            const dataLen = data instanceof Uint8Array ? data.byteLength : data.size;
                            onRangeReady(indexGeometry, sequentialCursor, data);
                            sequentialCursor += dataLen;
                            return;
                        }
                        const absStart = compactPayloads ? offset : (rangeStart + offset);
                        const dataLen = data instanceof Uint8Array ? data.byteLength : data.size;
                        const absEnd = absStart + dataLen;
                        if (absEnd <= skipBefore) { return; }
                        if (absStart < skipBefore) {
                            const trim = skipBefore - absStart;
                            const trimmed = data.slice(trim);
                            onRangeReady(indexGeometry, compactPayloads ? skipBefore : (skipBefore - rangeStart), trimmed, total);
                            return;
                        }
                        onRangeReady(indexGeometry, offset, data, total);
                    } :
                    void 0;
                const fallbackResult = await validatePackedSourceZipMediaSlice(fallbackRequest, checkCancellation, onFallbackRange);
                if (fallbackResult === null || !applyIndexedSliceResult(sliceInfo.start, sliceInfo.end, fallbackResult, sliceBaseOffset)) {
                    if (streamElidedSlicesInOrder) { await cleanupRemainingHelperSlices(s + 1); }
                    return null;
                }
                continue;
            }
            if (streamValidatedWindows && sliceInfo.emittedRange) {
                if (
                    onRangeReady !== void 0 &&
                    indexGeometry !== null &&
                    hasIndexOutput &&
                    getIndexedOffset(sliceInfo.start) > rangeEnd
                ) {
                    onRangeReady(indexGeometry, rangeEnd - rangeStart, archive.slice(rangeEnd, getIndexedOffset(sliceInfo.start)), expectedTotalBytes);
                }
                if (!(await processRange(sliceInfo.start, sliceInfo.end, true, sliceInfo.emittedEnd))) { return null; }
            } else if (!(await processRange(sliceInfo.start, sliceInfo.end, streamValidatedWindows))) {
                return null;
            }
            continue;
        }
        if (!hasIndexOutput || getIndexedOffset(sliceInfo.start) < rangeEnd) {
            if (streamElidedSlicesInOrder) { await cleanupRemainingHelperSlices(s + 1); }
            return null;
        }
        let sliceBaseOffset = 0;
        if (elideWebpHeaders && onRangeReady !== void 0 && indexGeometry !== null) {
            sliceBaseOffset = sequentialCursor;
            for (const chunk of sliceInfo.bufferedChunks) {
                const len = chunk instanceof Uint8Array ? chunk.byteLength : chunk.size;
                onRangeReady(indexGeometry, sequentialCursor, chunk);
                sequentialCursor += len;
            }
            sliceInfo.bufferedChunks.length = 0;
        }
        if (!compactPayloads && !elideWebpHeaders && streamValidatedWindows && onRangeReady !== void 0 && indexGeometry !== null && getIndexedOffset(sliceInfo.start) > rangeEnd) {
            onRangeReady(indexGeometry, rangeEnd - rangeStart, archive.slice(rangeEnd, getIndexedOffset(sliceInfo.start)), expectedTotalBytes);
        }
        if (!applyIndexedSliceResult(sliceInfo.start, sliceInfo.end, sliceResult, sliceBaseOffset)) {
            if (streamElidedSlicesInOrder) { await cleanupRemainingHelperSlices(s + 1); }
            return null;
        }
    }

    /* eslint-disable @stylistic/semi */
    const blob = (compactPayloads || elideWebpHeaders) ? null : (earlySpanBlob !== null && earlySpanEnd === rangeEnd ? earlySpanBlob : archive.slice(rangeStart, rangeEnd))
    const finalDataBytes = elideWebpHeaders ? sequentialCursor : (compactPayloads ? compactTotal : /** @type {Blob} */ (blob).size)
    const metrics = {
        readMs,
        validationMs,
        rangeReadCount,
        rangeReadBytes,
        compressedBytes: compressedTotal,
        uncompressedBytes,
    }
    if (indexWriter !== null) {
        const plan = indexWriter.finish(finalDataBytes)
        return plan === null ? null : {blob, plan, ...metrics}
    }
    return {blob: /** @type {Blob} */ (blob), records, ...metrics}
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
