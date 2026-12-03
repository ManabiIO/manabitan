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
import {RAW_ZIP_BATCH_MAX_FILES, RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES} from './term-bank-source-pipeline.js';
import {validateCompressedZipMediaBatchWasm} from './term-bank-wasm-parser.js';
// eslint-disable-next-line @stylistic/semi
import {createGenerationMediaIndexWriter} from './dictionary-generation-media-store.js'

export const MIN_SOURCE_ZIP_IMAGE_COUNT = 8192;

const MIN_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_PACKED_MEDIA_BYTES = 256 * 1024 * 1024;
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
 * Bounds two full adjacent logical batches (the archive tail may be shorter).
 * The first logical batch has already passed its normal planning limits.
 * @param {import('@zip.js/zip.js').Entry[]} files
 * @param {number} start
 * @param {number} end
 * @param {number} earlySpanEnd
 * @returns {number|null}
 */
function getPairedMediaWindowEnd(files, start, end, earlySpanEnd) {
    const startOffset = files[start].offset;
    let nextOffset = startOffset;
    let uncompressedBytes = 0;
    for (let i = start; i < end; ++i) {
        const {offset, rawFilename, compressedSize, uncompressedSize} = files[i];
        if (offset !== nextOffset) { return null; }
        nextOffset += ZIP_LOCAL_HEADER_BYTES + rawFilename.byteLength + compressedSize;
        uncompressedBytes += uncompressedSize;
        if (
            nextOffset - startOffset > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES ||
            uncompressedBytes > RAW_ZIP_BATCH_MAX_PAYLOAD_BYTES
        ) { return null; }
    }
    // The final local header is already known. Keep its ordinary extra-field
    // retry without first attempting a window known to omit those extra bytes.
    if (end === files.length && nextOffset !== earlySpanEnd) { return null; }
    return nextOffset;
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
 * @param {(geometry: Omit<import('./dictionary-generation-media-store.js').GenerationMediaDescriptor, 'dataBytes'>, offset: number, blob: Blob) => void} [onRangeReady]
 * @returns {Promise<SourceMediaIndexPack|null>}
 */
export async function preparePackedSourceZipMediaIndex(archive, files, reader, checkCancellation, onRangeReady) {
    let orderedFiles = files
    for (let i = 1; i < files.length; ++i) {
        if (files[i].offset < files[i - 1].offset) {
            orderedFiles = [...files].sort((a, b) => a.offset - b.offset)
            break
        }
    }
    return await preparePackedSourceZipMediaFiles(archive, orderedFiles, null, reader, checkCancellation, true, onRangeReady)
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
 * @param {(geometry: Omit<import('./dictionary-generation-media-store.js').GenerationMediaDescriptor, 'dataBytes'>, offset: number, blob: Blob) => void} [onRangeReady]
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
 * @param {(geometry: Omit<import('./dictionary-generation-media-store.js').GenerationMediaDescriptor, 'dataBytes'>, offset: number, blob: Blob) => void} [onRangeReady]
 * @returns {Promise<SourceMediaPack|SourceMediaIndexPack|null>}
 */
async function preparePackedSourceZipMediaFiles(archive, sources, fileMap, reader, checkCancellation, indexOutput = false, onRangeReady) {
    // eslint-disable-next-line @stylistic/semi
    if (sources.length < MIN_SOURCE_ZIP_IMAGE_COUNT || archive.size <= MIN_ARCHIVE_BYTES || !reader.supportsBatchReads()) { return null }

    /* eslint-disable @stylistic/semi */
    const indexFiles = indexOutput ? /** @type {import('@zip.js/zip.js').Entry[]} */ (sources) : null
    const indexWriter = indexFiles === null ? null : createGenerationMediaIndexWriter(indexFiles.length, (i) => indexFiles[i].filename)
    if (indexFiles !== null && indexWriter === null) { return null }
    const indexGeometry = indexWriter?.geometry() ?? null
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
        const mediaType = getImageMediaTypeFromFileName(path);
        if (
            mediaType === null ||
            path.startsWith('mdict-media/') ||
            typeof entry === 'undefined' ||
            entry.filename !== path ||
            Reflect.has(entry, 'bytes') ||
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
    let stagedRangeStart = null;
    let stagedRangeEnd = null;
    let earlySpanEnd = null;
    let earlySpanBlob = null;
    let earlySpanReady = false;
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
                    onRangeReady(indexGeometry, 0, blob);
                }
            }
        }
    }
    const checkRawReadCancelled = () => {
        checkCancellation();
        return false;
    };
    /** @type {object|null} */
    let nextBatchWindow = null;
    for (let start = 0; start < fileCount;) {
        checkCancellation();
        let end = start;
        let packedBytes = 0;
        let unpackedBytes = 0;
        while (end < fileCount && end - start < RAW_ZIP_BATCH_MAX_FILES) {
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
        /** @type {object|null} */
        let batchWindow = nextBatchWindow;
        nextBatchWindow = null;
        if (
            batchWindow === null && indexFiles !== null && earlySpanEnd !== null &&
            end - start === RAW_ZIP_BATCH_MAX_FILES && end < fileCount
        ) {
            const position = indexFiles[start].offset;
            const stop = Math.min(fileCount, end + RAW_ZIP_BATCH_MAX_FILES);
            const windowEnd = getPairedMediaWindowEnd(indexFiles, start, stop, earlySpanEnd);
            if (windowEnd !== null) {
                const prepared = /** @type {{window: object|null, requestedBytes: number}} */ (
                    /** @type {unknown} */ (await reader.createPackedMediaWindow(archive, position, windowEnd - position, checkCancellation))
                );
                if (prepared.requestedBytes > 0) {
                    ++rangeReadCount;
                    rangeReadBytes += prepared.requestedBytes;
                }
                batchWindow = prepared.window;
                nextBatchWindow = batchWindow;
            }
        }
        let batch = await reader.readBatch(files, void 0, checkRawReadCancelled, true, batchWindow);
        if (batch === null && batchWindow !== null) {
            // Discard the window before repeating the same logical batch. Its
            // physical attempt has already been recorded, even on a miss.
            batchWindow = null;
            nextBatchWindow = null;
            checkCancellation();
            batch = await reader.readBatch(files, void 0, checkRawReadCancelled, true);
        }
        if (batch === null || batch.sources.length !== files.length) { return null; }
        readMs += Math.max(0, Date.now() - readStart);
        rangeReadCount += batch.rangeReadCount;
        rangeReadBytes += batch.rangeReadBytes;
        if (!earlySpanReady && onRangeReady !== void 0 && indexGeometry !== null) {
            const first = batch.sources[0];
            const last = batch.sources[batch.sources.length - 1];
            if (first === void 0 || last === void 0 || (stagedRangeEnd !== null && first.archiveOffset < stagedRangeEnd)) { return null; }
            if (stagedRangeStart === null) {
                stagedRangeStart = rangeStart;
                stagedRangeEnd = rangeStart;
            }
            const rangePosition = stagedRangeEnd;
            if (rangePosition === null) { return null; }
            const nextRangeEnd = last.archiveOffset + last.compressedSize;
            if (
                !Number.isSafeInteger(nextRangeEnd) || nextRangeEnd <= rangePosition || nextRangeEnd > archive.size ||
                nextRangeEnd - rangeStart > maxSpan
            ) { return null; }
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
            if (source.file !== files[i] || (offsets === null ? byOffset[start + i].offset : offsets[i]) < rangeEnd) { return null }
            rangeEnd = source.archiveOffset + source.compressedSize;
            if (rangeEnd - rangeStart > maxSpan) { return null; }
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
                if (indexWriter === null || !indexWriter.write(start + i, source.filename, packedOffset, packedLength, uncompressedLength, compressionMethod, source.signature)) { return null }
            } else {
                record.packedOffset = packedOffset
                record.packedLength = packedLength
                record.compressionMethod = compressionMethod
            }
            /* eslint-enable @stylistic/semi */
        }
        start = end;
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
