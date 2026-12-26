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
import {MEDIA_ZIP_BATCH_MAX_FILES, RAW_ZIP_BATCH_MAX_FILES, RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES} from './term-bank-source-limits.js';
import {validateCompressedZipMediaBatchWasm} from './zip-media-wasm-validator.js';
import {
    MAX_PREFETCH_MEDIA_WINDOWS_PARALLEL,
    PACKED_MEDIA_WINDOW_BYTES,
    ZIP_LOCAL_HEADER_BYTES,
    ZIP_LOCAL_HEADER_SIGNATURE,
    drainWindowPrefetchQueue,
    getCompactMediaEntryLength,
    getSingleStoredDeflateBodyOffset,
    validatePackedSourceZipMediaSlice,
} from './source-zip-media-slice-validator.js';

// eslint-disable-next-line unicorn/prefer-export-from
export {validatePackedSourceZipMediaSlice};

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
const MAX_PARALLEL_SOURCE_ZIP_MEDIA_SLICES = 8;
const MAX_PREFETCH_MEDIA_WINDOWS_SINGLE = 3;
const MAX_RELATIVE_RANGE_OVERHEAD = 1 / 8;
const MIN_COMPACT_MEDIA_WASTE_BYTES = 2 * 1024 * 1024;
const MIN_COMPACT_MEDIA_WASTE_PERCENT = 3;
const V4_WORK_UNIT_TARGET_BYTES = 5 * 1024 * 1024;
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
 *   attachDirectSubPort?: (subPort: MessagePort, payloadOffset: number, maxDataBytes: number, appendMode?: boolean) => boolean,
 *   hasDirectSubPort?: () => boolean,
 *   runUnit: (
 *     request: PackedSourceZipMediaSliceRequest,
 *     options?: {
 *       onValidatedRange?: EmitValidatedMediaRange,
 *       onDirectRange?: (offset: number, size: number, expectedTotalBytes?: number) => void,
 *       collectPayload?: boolean,
 *       allowDirectSubPort?: boolean,
 *     },
 *   ) => Promise<{result: PackedSourceZipMediaSliceResult|null, payloadChunks?: Uint8Array[], directBaseOffset?: number, directByteLength?: number}>,
 *   dispose: () => void,
 * }} MediaHelperWorkerSession
 */

/**
 * @typedef {{
 *   maxWorkerCount: number,
 *   isBoosted: () => boolean,
 *   onBoost: (listener: () => void) => (() => void),
 *   createWorkerSession: (signal?: AbortSignal) => MediaHelperWorkerSession,
 *   onDirectRangeEmitted?: (geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry, offset: number, size: number, expectedTotalBytes?: number) => void,
 *   appendElidedChunksDirect?: (geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry, chunks: Array<Blob|Uint8Array>) => Promise<{offset: number, byteLength: number}|null>,
 *   v4UnitTargetBytes?: number,
 * }} MediaParallelScalingOptions
 */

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
 *   compressedTotal?: number,
 *   sortedByOffset?: boolean,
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

/** @typedef {import('./source-zip-media-slice-validator.js').PackedSourceZipMediaSliceRequest} PackedSourceZipMediaSliceRequest */
/** @typedef {import('./source-zip-media-slice-validator.js').PackedSourceZipMediaSliceResult} PackedSourceZipMediaSliceResult */
/** @typedef {import('./source-zip-media-slice-validator.js').EmitValidatedMediaRange} EmitValidatedMediaRange */
/** @typedef {import('./source-zip-media-slice-validator.js').ValidateSourceZipMediaSlice} ValidateSourceZipMediaSlice */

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
 * @param {(geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry) => void} [onGeometryReady]
 * @returns {Promise<SourceMediaIndexPack|null>}
 */
export async function preparePackedSourceZipMediaIndex(archive, files, reader, checkCancellation, onRangeReady, validateSlice, streamValidatedWindowBytes = false, parallelSliceCount = 2, parallelScaling = void 0, onGeometryReady = void 0) {
    const ordered = Array.isArray(files) ? sortEntriesByOffset(files) : sortCatalogByOffset(files)
    return await preparePackedSourceZipMediaFiles(archive, ordered, null, reader, checkCancellation, true, onRangeReady, validateSlice, streamValidatedWindowBytes, parallelSliceCount, parallelScaling, onGeometryReady)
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
 * @param {(geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry) => void} [onGeometryReady]
 * @returns {Promise<SourceMediaIndexPack|null>}
 */
export async function preparePackedSourceZipMediaPathIndex(archive, files, reader, checkCancellation, onRangeReady, validateSlice, streamValidatedWindowBytes = false, parallelSliceCount = 4, parallelScaling = void 0, onGeometryReady = void 0) {
    const ordered = Array.isArray(files) ? sortEntriesByOffset(files) : sortCatalogByOffset(files)
    return await preparePackedSourceZipMediaFiles(archive, ordered, null, reader, checkCancellation, 'path-v3', onRangeReady, validateSlice, streamValidatedWindowBytes, parallelSliceCount, parallelScaling, onGeometryReady)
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
 * @param {(geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry) => void} [onGeometryReady]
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
 * @param {(geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry) => void} [onGeometryReady]
 * @returns {Promise<SourceMediaPack|SourceMediaIndexPack|null>}
 */
async function preparePackedSourceZipMediaFiles(archive, sources, fileMap, reader, checkCancellation, indexOutput = false, onRangeReady, validateSlice, streamValidatedWindowBytes = false, parallelSliceCount = 2, parallelScaling = void 0, onGeometryReady = void 0) {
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

    if (catalog !== null && catalog.sortedByOffset !== true) {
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
                if (streamValidatedWindows && typeof onGeometryReady === 'function') {
                    onGeometryReady(indexGeometry);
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
             * @param {{baseOffset: number, byteLength: number}|null} [directWrite=null]
             * @returns {Promise<boolean>}
             */
            const commitElidedUnit = async (u, result, payloadChunks, directWrite = null) => {
                const unit = units[u];
                const sliceCount = unit.end - unit.start;
                if (result.packedLengths.length !== sliceCount) { return false; }
                let expectedBytes = 0;
                for (let k = 0; k < sliceCount; ++k) {
                    expectedBytes += result.packedLengths[k];
                }
                let unitBaseOffset = 0;
                if (directWrite !== null) {
                    if (streamValidatedWindows && onRangeReady !== void 0 && directWrite.byteLength !== expectedBytes) {
                        return false;
                    }
                    unitBaseOffset = directWrite.baseOffset;
                    sequentialCursor = Math.max(sequentialCursor, directWrite.baseOffset + directWrite.byteLength);
                } else {
                    let actualBytes = 0;
                    for (const chunk of payloadChunks) {
                        actualBytes += chunk instanceof Uint8Array ? chunk.byteLength : chunk.size;
                    }
                    if (streamValidatedWindows && onRangeReady !== void 0 && actualBytes !== expectedBytes) {
                        return false;
                    }
                    if (streamValidatedWindows && onRangeReady !== void 0) {
                        const directAck = (typeof parallelScaling.appendElidedChunksDirect === 'function' && payloadChunks.length > 0) ?
                            await parallelScaling.appendElidedChunksDirect(indexGeometry, payloadChunks) :
                            null;
                        if (directAck !== null) {
                            if (directAck.byteLength !== expectedBytes) { return false; }
                            unitBaseOffset = directAck.offset;
                            sequentialCursor = Math.max(sequentialCursor, directAck.offset + directAck.byteLength);
                        } else {
                            unitBaseOffset = sequentialCursor;
                            for (const chunk of payloadChunks) {
                                const len = chunk instanceof Uint8Array ? chunk.byteLength : chunk.size;
                                if (len <= 0) { continue; }
                                onRangeReady(indexGeometry, sequentialCursor, chunk);
                                sequentialCursor += len;
                            }
                        }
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
                                if (!(await commitElidedUnit(u, result, collected))) {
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

            const maxScaleWorkers = Math.max(activeSliceCount, parallelScaling.maxWorkerCount);
            const usePureCoordinator = maxScaleWorkers >= 2 && unitCount >= 2;
            const maxHelpers = usePureCoordinator ?
                Math.max(0, Math.min(maxScaleWorkers, unitCount)) :
                Math.max(0, Math.min(maxScaleWorkers - 1, unitCount - 1));
            const initialHelpers = usePureCoordinator ?
                Math.max(0, Math.min(activeSliceCount, maxHelpers)) :
                Math.max(0, Math.min(activeSliceCount - 1, maxHelpers));
            const PIPELINE_DEPTH = 2;
            let primaryStarted = false;
            const ensurePrimaryFallback = () => {
                if (primaryStarted || aborted || nextUnitIndex >= unitCount) { return; }
                primaryStarted = true;
                runPrimaryWorker();
            };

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
                            if (!ready || aborted) {
                                if (!aborted && usePureCoordinator && activeWorkers === 1 && !primaryStarted) {
                                    ensurePrimaryFallback();
                                }
                                return;
                            }
                        }
                        let stopWorker = false;
                        /** @type {Set<Promise<void>>} */
                        const inFlight = new Set();
                        const dispatchOne = () => {
                            if (aborted || stopWorker) { return false; }
                            const u = nextUnitIndex++;
                            if (u >= unitCount) { return false; }
                            const request = buildUnitRequest(u);
                            const canStream = !elideWebpHeaders && streamValidatedWindows && onRangeReady !== void 0;
                            const allowDirectSubPort = (
                                streamValidatedWindows &&
                                onRangeReady !== void 0 &&
                                (indexGeometry.version === 3 || indexGeometry.version === 5) &&
                                typeof parallelScaling.onDirectRangeEmitted === 'function'
                            );
                            const onUnitRange = canStream ?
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
                            const onDirectRange = allowDirectSubPort ?
                                (/** @type {number} */ offset, /** @type {number} */ size, /** @type {number|undefined} */ expectedTotal) => {
                                    if (aborted || helperAbortController?.signal.aborted === true) { return; }
                                    unitEmitted[u] = 1;
                                    unitEmittedEnd[u] = Math.max(
                                        unitEmittedEnd[u],
                                        (compactPayloads ? offset : (rangeStart + offset)) + size,
                                    );
                                    parallelScaling.onDirectRangeEmitted?.(indexGeometry, offset, size, expectedTotal);
                                } :
                                void 0;
                            const task = session.runUnit(request, {
                                onValidatedRange: onUnitRange,
                                onDirectRange,
                                allowDirectSubPort,
                                collectPayload: elideWebpHeaders && streamValidatedWindows && onRangeReady !== void 0,
                            }).then(async (reply) => {
                                if (aborted) { return; }
                                const result = reply?.result ?? null;
                                if (result === null) {
                                    fallbackUnits.push(u);
                                    stopWorker = true;
                                    return;
                                }
                                if (elideWebpHeaders) {
                                    const chunks = reply?.payloadChunks ?? [];
                                    const directWrite = (
                                        typeof reply?.directBaseOffset === 'number' &&
                                        typeof reply?.directByteLength === 'number'
                                    ) ?
                                        {baseOffset: reply.directBaseOffset, byteLength: reply.directByteLength} :
                                        null;
                                    if (!(await commitElidedUnit(u, result, chunks, directWrite))) {
                                        fallbackUnits.push(u);
                                        stopWorker = true;
                                        return;
                                    }
                                } else {
                                    unitResults[u] = result;
                                    unitRangeEnds[u] = result.rangeEnd;
                                    unitDone[u] = 1;
                                }
                            }, (error) => {
                                abortPool(error, true);
                                stopWorker = true;
                            });
                            inFlight.add(task);
                            void task.finally(() => { inFlight.delete(task); });
                            return true;
                        };
                        while (inFlight.size < PIPELINE_DEPTH && dispatchOne()) { /* prime pipeline */ }
                        while (inFlight.size > 0) {
                            await Promise.race(inFlight);
                            while (!aborted && !stopWorker && inFlight.size < PIPELINE_DEPTH && dispatchOne()) { /* refill */ }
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
                const extraNeeded = usePureCoordinator ? remainingUnits : Math.max(0, remainingUnits - 1);
                const targetHelpers = Math.min(maxHelpers, spawnedHelperCount + extraNeeded);
                while (!aborted && spawnedHelperCount < targetHelpers && nextUnitIndex < unitCount) {
                    spawnHelperWorker();
                }
            };

            const unsubscribeBoost = parallelScaling.onBoost(spawnBoostHelpers);
            if (!usePureCoordinator) {
                primaryStarted = true;
                runPrimaryWorker();
            }
            for (let h = 0; h < initialHelpers; ++h) {
                spawnHelperWorker();
            }
            if (parallelScaling.isBoosted()) {
                spawnBoostHelpers();
            }
            if (usePureCoordinator && spawnedHelperCount === 0) {
                ensurePrimaryFallback();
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
                        if (fallbackResult === null || !(await commitElidedUnit(u, fallbackResult, collected))) {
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
