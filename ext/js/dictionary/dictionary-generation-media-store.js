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
import {deferPromise} from '../core/utilities.js';
import {safePerformance} from '../core/safe-performance.js';
import {createImportIndexWorkerClient} from './term-record-import-index-worker-client.js';

const MEDIA_WORKER_PERIODIC_FLUSH_BYTES = 512 * 1024 * 1024;
const MEDIA_WORKER_MAX_WRITE_BYTES = 16 * 1024 * 1024;

const DIRECTORY = 'manabitan-dictionary-media-v1';
const GENERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PACK_FILE_PATTERN = /^(.*)[.]bin$/;
const HEADER_BYTES = 512;
const HEADER_MAGIC = new TextEncoder().encode('manabitan-generation-media-2');
const ROW_BYTES = 24;
const ROW_ID_OFFSET = 16;
const ROW_CRC_OFFSET = 20;
const MAX_ROWS = 300000;
const MAX_DATA_BYTES = 256 * 1024 * 1024;
const MAX_V3_DATA_BYTES = 1024 * 1024 * 1024;
const V3_ROW_BYTES = 28;
const V3_ROW_PATH_OFFSET = 16;
const V3_ROW_PATH_LENGTH_OFFSET = 20;
const V3_ROW_CRC_OFFSET = 24;
const MAX_V3_PATH_BYTES = 512;
const MAX_V3_INDEX_BYTES = 32 * 1024 * 1024;
const V4_SLOTS_PER_BLOCK = 64;
const V4_BLOCK_HEADER_BYTES = 12;
const V4_ROW_BYTES = 6;
const V4_BLOCK_STRIDE_BYTES = V4_BLOCK_HEADER_BYTES + (V4_SLOTS_PER_BLOCK * V4_ROW_BYTES);
const V4_LENGTH_MASK = 0x3fff;
const V4_MODE_RAW = 0;
const V4_MODE_WEBP_VP8_EVEN = 1;
const V4_MODE_WEBP_VP8_ODD_PAD = 2;
const V4_MODE_DROPPED = 3;
const V5_HEADER_PREFIX_BYTES = 24;
const V5_TEMPLATE_BYTES = 48;
const V5_BLOCK_HEADER_BYTES = 60;
const V5_BLOCK_STRIDE_BYTES = V5_BLOCK_HEADER_BYTES + (V4_SLOTS_PER_BLOCK * V4_ROW_BYTES);
const V5_TEMPLATE_FLAG_BITPACK = 1;
const MAX_CONTENT_BYTES = 4 * 1024 * 1024;
const SYNC_RANGE_SLICE_BYTES = 8 * 1024 * 1024;
const DEFLATE_FLAG = 0x80000000;

/**
 * @param {FileSystemSyncAccessHandle} access
 * @param {Uint8Array} bytes
 * @param {number} position
 * @throws {Error} If the synchronous access handle stops making progress.
 */
function writeAllSync(access, bytes, position) {
    let written = 0;
    while (written < bytes.byteLength) {
        const view = written === 0 ? bytes : bytes.subarray(written);
        const count = access.write(view, {at: position + written});
        if (count <= 0) {
            throw new Error('Short synchronous generation media write');
        }
        written += count;
    }
}

/**
 * Streams a Blob in double-buffered SYNC_RANGE_SLICE_BYTES slices, invoking
 * `onChunk` for each verified slice unless `isAborted()` returns true.
 * @param {Blob} blobData
 * @param {() => boolean} isAborted
 * @param {(chunk: Uint8Array, sliceOffset: number) => void|Promise<void>} onChunk
 * @returns {Promise<boolean>} True if all slices completed; false if aborted.
 */
async function streamBlobSlices(blobData, isAborted, onChunk) {
    const totalSize = blobData.size;
    let pos = 0;
    /** @type {Promise<ArrayBuffer>|null} */
    let nextSlice = totalSize <= SYNC_RANGE_SLICE_BYTES ?
        blobData.arrayBuffer() :
        blobData.slice(0, SYNC_RANGE_SLICE_BYTES).arrayBuffer();
    try {
        while (nextSlice !== null) {
            const currentPos = pos;
            const currentEnd = Math.min(totalSize, currentPos + SYNC_RANGE_SLICE_BYTES);
            const currentPromise = nextSlice;
            pos = currentEnd;
            nextSlice = pos < totalSize ?
                blobData.slice(pos, Math.min(totalSize, pos + SYNC_RANGE_SLICE_BYTES)).arrayBuffer() :
                null;
            if (nextSlice !== null) { void nextSlice.catch(() => {}); }
            const buffer = await currentPromise;
            if (isAborted()) { return false; }
            const chunk = new Uint8Array(buffer);
            if (chunk.byteLength !== currentEnd - currentPos) {
                throw new Error('Incomplete generation media source range read');
            }
            await onChunk(chunk, currentPos);
        }
        return true;
    } finally {
        if (nextSlice !== null) { await nextSlice.catch(() => {}); }
    }
}

/** @typedef {import('dictionary-importer').GenerationMediaV2Descriptor} GenerationMediaV2Descriptor */
/** @typedef {import('dictionary-importer').GenerationMediaV3Descriptor} GenerationMediaV3Descriptor */
/** @typedef {import('dictionary-importer').GenerationMediaV4Descriptor} GenerationMediaV4Descriptor */
/** @typedef {import('dictionary-importer').GenerationMediaV5Descriptor} GenerationMediaV5Descriptor */
/** @typedef {import('dictionary-importer').GenerationMediaDescriptor} GenerationMediaDescriptor */
/** @typedef {import('dictionary-importer').GenerationMediaGeometry} GenerationMediaGeometry */
/** @typedef {{path: string, packedOffset: number, packedLength: number, compressionMethod: number, uncompressedLength: number, signature: number}} SourceMediaRange */
/** @typedef {{descriptor: GenerationMediaV2Descriptor, index: Uint8Array<ArrayBuffer>}} GenerationMediaV2Index */
/** @typedef {{descriptor: GenerationMediaV3Descriptor, index: Uint8Array<ArrayBuffer>}} GenerationMediaV3Index */
/** @typedef {{descriptor: GenerationMediaV4Descriptor, index: Uint8Array<ArrayBuffer>}} GenerationMediaV4Index */
/** @typedef {{descriptor: GenerationMediaV5Descriptor, index: Uint8Array<ArrayBuffer>}} GenerationMediaV5Index */
/** @typedef {{descriptor: GenerationMediaDescriptor, index: Uint8Array<ArrayBuffer>}} GenerationMediaIndex */
/** @typedef {{descriptor: GenerationMediaDescriptor, descriptorKey: string, prefixBytes: Uint8Array<ArrayBuffer>}} GenerationMediaPrefix */
/** @typedef {{promise: Promise<void>, select: (plan: GenerationMediaIndex) => string, cancel: () => void}} StagedGenerationMediaWrite */

/**
 * @param {number} slotCount
 * @returns {number}
 */
function getGenerationMediaV4IndexBytes(slotCount) {
    return (Math.ceil(slotCount / V4_SLOTS_PER_BLOCK) * V4_BLOCK_HEADER_BYTES) + (slotCount * V4_ROW_BYTES);
}

/**
 * @param {number} slotCount
 * @returns {number}
 */
function getGenerationMediaV5IndexBytes(slotCount) {
    return (Math.ceil(slotCount / V4_SLOTS_PER_BLOCK) * V5_BLOCK_HEADER_BYTES) + (slotCount * V4_ROW_BYTES);
}

/**
 * Counts the number of set bits in a 24-byte `varMask` slice.
 * @param {Uint8Array} bytes
 * @param {number} maskOffset
 * @returns {number}
 */
function countTemplateVarBits(bytes, maskOffset) {
    let bits = 0;
    for (let j = 0; j < V5_HEADER_PREFIX_BYTES; ++j) {
        let v = bytes[maskOffset + j];
        while (v !== 0) {
            v &= v - 1;
            ++bits;
        }
    }
    return bits;
}

/**
 * @param {GenerationMediaDescriptor|GenerationMediaGeometry} descriptor
 * @returns {number}
 */
function getGenerationMediaIndexBytes(descriptor) {
    if (descriptor.version === 3) { return descriptor.indexBytes; }
    if (descriptor.version === 4) { return getGenerationMediaV4IndexBytes(descriptor.slotCount); }
    if (descriptor.version === 5) { return getGenerationMediaV5IndexBytes(descriptor.slotCount); }
    return descriptor.slotCount * ROW_BYTES;
}

/**
 * @param {GenerationMediaDescriptor|GenerationMediaGeometry} descriptor
 * @returns {number}
 */
function getGenerationMediaMaxDataBytes(descriptor) {
    return descriptor.version === 3 ? MAX_V3_DATA_BYTES : MAX_DATA_BYTES;
}

/**
 * @param {unknown} value
 * @returns {value is GenerationMediaGeometry}
 */
function isGenerationMediaGeometry(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) { return false; }
    const version = /** @type {unknown} */ (Reflect.get(value, 'version'));
    if (version === 2 || version === 4 || version === 5) {
        const geometry = /** @type {Partial<import('dictionary-importer').GenerationMediaV2Descriptor|import('dictionary-importer').GenerationMediaV4Descriptor|import('dictionary-importer').GenerationMediaV5Descriptor>} */ (value);
        const {prefix, suffix, firstId, slotCount, count} = geometry;
        return typeof prefix === 'string' && prefix.length > 0 && prefix.length <= 128 && isPrintableAscii(prefix) &&
        typeof suffix === 'string' && suffix.length >= 2 && suffix.length <= 16 &&
        /^\.[A-Za-z0-9]+$/.test(suffix) && getImageMediaTypeFromFileName(prefix + '1' + suffix) !== null &&
        typeof firstId === 'number' && Number.isInteger(firstId) && firstId > 0 &&
        typeof slotCount === 'number' && Number.isInteger(slotCount) && slotCount > 0 && slotCount <= MAX_ROWS &&
        firstId + slotCount - 1 <= 0xffffffff &&
        typeof count === 'number' && Number.isInteger(count) && count > 0 && count <= slotCount;
    }
    if (version === 3) {
        const geometry = /** @type {Partial<import('dictionary-importer').GenerationMediaV3Descriptor>} */ (value);
        const {slotCount, count, indexBytes} = geometry;
        return typeof slotCount === 'number' && Number.isInteger(slotCount) && slotCount > 0 && slotCount <= MAX_ROWS &&
        typeof count === 'number' && Number.isInteger(count) && count > 0 && count <= slotCount &&
        typeof indexBytes === 'number' && Number.isInteger(indexBytes) &&
        indexBytes >= slotCount * (V3_ROW_BYTES + 1) && indexBytes <= MAX_V3_INDEX_BYTES;
    }
    return false;
}

/**
 * @param {GenerationMediaGeometry} geometry
 * @param {GenerationMediaDescriptor} next
 * @returns {boolean}
 */
function isMatchingGenerationMediaGeometry(geometry, next) {
    if (next.version !== geometry.version || next.slotCount !== geometry.slotCount || next.count > geometry.count) {
        return false;
    }
    if (
        (geometry.version === 2 && next.version === 2) ||
        (geometry.version === 4 && next.version === 4) ||
        (geometry.version === 5 && next.version === 5)
    ) {
        return next.prefix === geometry.prefix && next.suffix === geometry.suffix && next.firstId === geometry.firstId;
    }
    if (geometry.version === 3 && next.version === 3) {
        return next.indexBytes === geometry.indexBytes;
    }
    return false;
}

/**
 * Admit only one canonical decimal path namespace with bounded holes. A missing
 * offset slot is distinct from a valid path with zero as its first data offset.
 * @param {SourceMediaRange[]} records
 * @param {number} dataBytes
 * @returns {GenerationMediaV2Index|null}
 */
export function createGenerationMediaIndex(records, dataBytes) {
    if (records.length === 0 || records.length > MAX_ROWS || !Number.isSafeInteger(dataBytes) || dataBytes <= 0 || dataBytes > MAX_DATA_BYTES) {
        return null;
    }
    /* eslint-disable @stylistic/semi */
    const layout = createGenerationMediaIndexLayout(records.length, (i) => records[i].path)
    if (layout === null) { return null }
    const {prefix, suffix, ids, firstId, slotCount, index} = layout
    /* eslint-enable @stylistic/semi */
    const view = new DataView(index.buffer);
    for (let i = 0; i < records.length; ++i) {
        const {packedOffset, packedLength, compressionMethod, uncompressedLength, signature} = records[i];
        if (
            !isMediaRange(packedOffset, packedLength, uncompressedLength, compressionMethod, dataBytes) ||
            !Number.isInteger(signature) || signature < 0 || signature > 0xffffffff
        ) {
            return null;
        }
        const row = (ids[i] - firstId) * ROW_BYTES;
        if (view.getUint32(row, true) !== 0) { return null; }
        view.setUint32(row, packedOffset + 1, true);
        view.setUint32(row + 4, packedLength | (compressionMethod === 8 ? DEFLATE_FLAG : 0), true);
        view.setUint32(row + 8, uncompressedLength, true);
        view.setUint32(row + 12, signature, true);
    }
    // Empty slots carry an ID and CRC too. A zeroed or relocated occupied
    // slot cannot masquerade as an ordinary miss under another image ID.
    for (let i = 0; i < slotCount; ++i) {
        const row = i * ROW_BYTES;
        view.setUint32(row + ROW_ID_OFFSET, firstId + i, true);
        view.setUint32(row + ROW_CRC_OFFSET, computeGenerationMediaCrc(index, row, row + ROW_CRC_OFFSET), true);
    }
    return {index, descriptor: {version: 2, prefix, suffix, firstId, slotCount, count: records.length, dataBytes}};
}

/* eslint-disable @stylistic/semi */
/** @typedef {{data: Uint8Array, offsets: Uint32Array}} RawMediaFilenames */

/**
 * Parses strictly increasing or arbitrary canonical numeric image IDs directly
 * from packed ASCII filename bytes without allocating per-entry JS strings.
 * @param {number} count
 * @param {Uint8Array} rawData
 * @param {Uint32Array} rawOffsets
 * @param {boolean} requireStrictlyIncreasing
 * @returns {{prefix: string, suffix: string, ids: Uint32Array<ArrayBuffer>, firstId: number, slotCount: number}|null}
 */
function parseNumericImageIdsFromRawFilenames(count, rawData, rawOffsets, requireStrictlyIncreasing) {
    if (
        !Number.isInteger(count) || count <= 0 || count > MAX_ROWS ||
        rawOffsets.length < count + 1 || rawOffsets[count] > rawData.byteLength
    ) {
        return null;
    }
    const firstStart = rawOffsets[0];
    const firstEnd = rawOffsets[1];
    if (firstEnd <= firstStart || firstEnd > rawData.byteLength) { return null; }
    const firstPath = new TextDecoder().decode(rawData.subarray(firstStart, firstEnd));
    const match = /^(.*[^0-9])([1-9][0-9]*)(\.[A-Za-z0-9]+)$/.exec(firstPath);
    if (match === null) { return null; }
    const [, prefix, , suffix] = match;
    if (prefix.length > 128 || !isPrintableAscii(prefix) || suffix.length > 16 || getImageMediaTypeFromFileName(firstPath) === null) {
        return null;
    }
    const prefixLen = prefix.length;
    const suffixLen = suffix.length;
    const ids = new Uint32Array(count);
    let firstId = Infinity;
    let lastId = 0;
    let prevId = 0;
    for (let i = 0; i < count; ++i) {
        const start = rawOffsets[i];
        const end = rawOffsets[i + 1];
        if (end < start || end > rawData.byteLength || end - start <= prefixLen + suffixLen) {
            return null;
        }
        for (let j = 0; j < prefixLen; ++j) {
            if (rawData[start + j] !== prefix.charCodeAt(j)) { return null; }
        }
        const suffixStart = end - suffixLen;
        for (let j = 0; j < suffixLen; ++j) {
            if (rawData[suffixStart + j] !== suffix.charCodeAt(j)) { return null; }
        }
        const firstDigit = rawData[start + prefixLen];
        if (firstDigit < 0x31 || firstDigit > 0x39) { return null; }
        let id = firstDigit - 0x30;
        for (let p = start + prefixLen + 1; p < suffixStart; ++p) {
            const c = rawData[p];
            if (c < 0x30 || c > 0x39) { return null; }
            id = (id * 10) + (c - 0x30);
            if (id > 0xffffffff) { return null; }
        }
        if (requireStrictlyIncreasing && id <= prevId) { return null; }
        ids[i] = id;
        prevId = id;
        if (id < firstId) { firstId = id; }
        if (id > lastId) { lastId = id; }
    }
    const slotCount = lastId - firstId + 1;
    if (slotCount > Math.min(MAX_ROWS, count * 1.25)) { return null; }
    return {prefix, suffix, ids, firstId, slotCount};
}

/**
 * Checks common ASCII image extensions case-insensitively without decoding a string.
 * @param {Uint8Array} rawData
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function isFastImageExtensionBytes(rawData, start, end) {
    const len = end - start;
    if (len < 5) { return false; }
    const last = rawData[end - 1] | 0x20;
    if (last === 0x67) { // g (.png, .jpg, .jpeg, .svg)
        const c4 = rawData[end - 4] | 0x20;
        if (c4 === 0x2e) {
            const c3 = rawData[end - 3] | 0x20;
            const c2 = rawData[end - 2] | 0x20;
            return (c3 === 0x70 && c2 === 0x6e) || (c3 === 0x6a && c2 === 0x70) || (c3 === 0x73 && c2 === 0x76);
        }
        return (
            len >= 6 &&
            rawData[end - 5] === 0x2e &&
            c4 === 0x6a &&
            (rawData[end - 3] | 0x20) === 0x70 &&
            (rawData[end - 2] | 0x20) === 0x65
        );
    }
    if (last === 0x70) { // p (.webp)
        return (
            len >= 6 &&
            rawData[end - 5] === 0x2e &&
            (rawData[end - 4] | 0x20) === 0x77 &&
            (rawData[end - 3] | 0x20) === 0x65 &&
            (rawData[end - 2] | 0x20) === 0x62
        );
    }
    if (last === 0x66) { // f (.gif, .avif)
        if (rawData[end - 4] === 0x2e) {
            return (rawData[end - 3] | 0x20) === 0x67 && (rawData[end - 2] | 0x20) === 0x69;
        }
        return (
            len >= 6 &&
            rawData[end - 5] === 0x2e &&
            (rawData[end - 4] | 0x20) === 0x61 &&
            (rawData[end - 3] | 0x20) === 0x76 &&
            (rawData[end - 2] | 0x20) === 0x69
        );
    }
    return false;
}

const MDICT_MEDIA_PREFIX_BYTES = [0x6d, 0x64, 0x69, 0x63, 0x74, 0x2d, 0x6d, 0x65, 0x64, 0x69, 0x61, 0x2f];

/**
 * Builds a sorted-path v3 index layout directly from packed ASCII filename bytes
 * with zero per-entry JS string allocations.
 * @param {number} count
 * @param {Uint8Array} rawData
 * @param {Uint32Array} rawOffsets
 * @returns {{slotCount: number, indexBytes: number, slotByInputIndex: Uint32Array<ArrayBuffer>, index: Uint8Array<ArrayBuffer>}|null}
 */
function createGenerationMediaPathIndexLayoutFromRawFilenames(count, rawData, rawOffsets) {
    if (
        !Number.isInteger(count) || count <= 0 || count > MAX_ROWS ||
        rawOffsets.length < count + 1 || rawOffsets[count] > rawData.byteLength
    ) {
        return null;
    }
    /** @type {TextDecoder|null} */
    let fallbackDecoder = null;
    let totalPathBytes = 0;
    for (let i = 0; i < count; ++i) {
        const start = rawOffsets[i];
        const end = rawOffsets[i + 1];
        const pathLen = end - start;
        if (pathLen <= 0 || pathLen > MAX_V3_PATH_BYTES || end > rawData.byteLength) { return null; }
        if (pathLen >= MDICT_MEDIA_PREFIX_BYTES.length) {
            let isMdict = true;
            for (let j = 0; j < MDICT_MEDIA_PREFIX_BYTES.length; ++j) {
                if (rawData[start + j] !== MDICT_MEDIA_PREFIX_BYTES[j]) {
                    isMdict = false;
                    break;
                }
            }
            if (isMdict) { return null; }
        }
        for (let p = start; p < end; ++p) {
            const c = rawData[p];
            if (c < 0x20 || c > 0x7e) { return null; }
        }
        if (!isFastImageExtensionBytes(rawData, start, end)) {
            fallbackDecoder ??= new TextDecoder();
            if (getImageMediaTypeFromFileName(fallbackDecoder.decode(rawData.subarray(start, end))) === null) {
                return null;
            }
        }
        totalPathBytes += pathLen;
    }
    const pathTableStart = count * V3_ROW_BYTES;
    const indexBytes = pathTableStart + totalPathBytes;
    if (indexBytes > MAX_V3_INDEX_BYTES) { return null; }
    const order = new Uint32Array(count);
    let alreadySorted = true;
    for (let i = 0; i < count; ++i) {
        order[i] = i;
        if (alreadySorted && i > 0) {
            const aStart = rawOffsets[i - 1];
            const aEnd = rawOffsets[i];
            const bStart = rawOffsets[i];
            const bEnd = rawOffsets[i + 1];
            const aLen = aEnd - aStart;
            const bLen = bEnd - bStart;
            const minLen = aLen < bLen ? aLen : bLen;
            let cmp = 0;
            for (let j = 0; j < minLen; ++j) {
                const diff = rawData[aStart + j] - rawData[bStart + j];
                if (diff !== 0) {
                    cmp = diff;
                    break;
                }
            }
            if (cmp === 0) { cmp = aLen - bLen; }
            if (cmp === 0) { return null; }
            if (cmp > 0) { alreadySorted = false; }
        }
    }
    if (!alreadySorted) {
        order.sort((a, b) => {
            const aStart = rawOffsets[a];
            const aEnd = rawOffsets[a + 1];
            const bStart = rawOffsets[b];
            const bEnd = rawOffsets[b + 1];
            const minLen = Math.min(aEnd - aStart, bEnd - bStart);
            for (let j = 0; j < minLen; ++j) {
                const diff = rawData[aStart + j] - rawData[bStart + j];
                if (diff !== 0) { return diff; }
            }
            return (aEnd - aStart) - (bEnd - bStart);
        });
        for (let slot = 1; slot < count; ++slot) {
            const a = order[slot - 1];
            const b = order[slot];
            const aStart = rawOffsets[a];
            const aEnd = rawOffsets[a + 1];
            const bStart = rawOffsets[b];
            const bEnd = rawOffsets[b + 1];
            const aLen = aEnd - aStart;
            if (aLen === bEnd - bStart) {
                let eq = true;
                for (let j = 0; j < aLen; ++j) {
                    if (rawData[aStart + j] !== rawData[bStart + j]) {
                        eq = false;
                        break;
                    }
                }
                if (eq) { return null; }
            }
        }
    }
    const index = new Uint8Array(indexBytes);
    const view = new DataView(index.buffer);
    const slotByInputIndex = new Uint32Array(count);
    let pathCursor = 0;
    for (let slot = 0; slot < count; ++slot) {
        const inputIndex = order[slot];
        const start = rawOffsets[inputIndex];
        const end = rawOffsets[inputIndex + 1];
        const pathLen = end - start;
        slotByInputIndex[inputIndex] = slot;
        const row = slot * V3_ROW_BYTES;
        view.setUint32(row + V3_ROW_PATH_OFFSET, pathCursor, true);
        view.setUint32(row + V3_ROW_PATH_LENGTH_OFFSET, pathLen, true);
        index.set(rawData.subarray(start, end), pathTableStart + pathCursor);
        pathCursor += pathLen;
    }
    return {slotCount: count, indexBytes, slotByInputIndex, index};
}

/**
 * Reserve a bounded index before ZIP reads. Canonical paths are identified by
 * their shared namespace and IDs; the caller's callback is never retained.
 * The caller supplies each verified payload range exactly once, then seals
 * the index against the actual immutable source span.
 * @param {number} count
 * @param {(index: number) => string} getPath
 * @param {RawMediaFilenames|null} [rawFilenames=null]
 * @returns {{geometry: () => GenerationMediaGeometry, write: (index: number, path: string, offset: number, length: number, outputLength: number, method: number, signature: number) => boolean, writeTrustedIndex: (index: number, offset: number, length: number, outputLength: number, method: number, signature: number) => boolean, finish: (dataBytes: number) => GenerationMediaV2Index|null}|null}
 */
export function createGenerationMediaIndexWriter(count, getPath, rawFilenames = null) {
    const rawLayout = rawFilenames !== null ?
        parseNumericImageIdsFromRawFilenames(count, rawFilenames.data, rawFilenames.offsets, false) :
        null;
    const layout = rawLayout !== null ?
        {...rawLayout, index: new Uint8Array(rawLayout.slotCount * ROW_BYTES)} :
        (rawFilenames !== null ? null : createGenerationMediaIndexLayout(count, getPath))
    if (layout === null) { return null }
    const {prefix, suffix, ids, firstId, slotCount, index} = layout
    const view = new DataView(index.buffer)
    for (const id of ids) {
        const row = (id - firstId) * ROW_BYTES
        if (view.getUint32(row, true) !== 0) { return null }
        // A reservation rejects duplicate paths before any payload is read.
        view.setUint32(row, 1, true)
    }
    let written = 0
    let end = 0
    let settled = false
    const writeCore = (/** @type {number} */ i, /** @type {number} */ offset, /** @type {number} */ length, /** @type {number} */ outputLength, /** @type {number} */ method, /** @type {number} */ signature) => {
        if (settled || !Number.isInteger(i) || i < 0 || i >= count ||
        !isMediaRange(offset, length, outputLength, method, MAX_DATA_BYTES) ||
        !Number.isInteger(signature) || signature < 0 || signature > 0xffffffff) {
            settled = true
            return false
        }
        const row = (ids[i] - firstId) * ROW_BYTES
        // CRC slots are private completion markers until finish seals all
        // occupied and empty rows with their final identity and checksum.
        if (view.getUint32(row + ROW_CRC_OFFSET, true) !== 0) {
            settled = true
            return false
        }
        view.setUint32(row, offset + 1, true)
        view.setUint32(row + 4, length | (method === 8 ? DEFLATE_FLAG : 0), true)
        view.setUint32(row + 8, outputLength, true)
        view.setUint32(row + 12, signature, true)
        view.setUint32(row + ROW_CRC_OFFSET, 1, true)
        end = Math.max(end, offset + length)
        ++written
        return true
    }
    return {
        geometry() {
            return {version: 2, prefix, suffix, firstId, slotCount, count};
        },
        write(i, path, offset, length, outputLength, method, signature) {
            if (settled || !Number.isInteger(i) || i < 0 || i >= count || typeof path !== 'string' || getPathId(path, prefix, suffix) !== ids[i]) {
                settled = true
                return false
            }
            return writeCore(i, offset, length, outputLength, method, signature)
        },
        writeTrustedIndex(i, offset, length, outputLength, method, signature) {
            return writeCore(i, offset, length, outputLength, method, signature)
        },
        finish(dataBytes) {
            if (settled) { return null }
            settled = true
            if (written !== count || !Number.isSafeInteger(dataBytes) || dataBytes < end || dataBytes <= 0 || dataBytes > MAX_DATA_BYTES) { return null }
            for (let i = 0; i < slotCount; ++i) {
                const row = i * ROW_BYTES
                view.setUint32(row + ROW_ID_OFFSET, firstId + i, true)
                view.setUint32(row + ROW_CRC_OFFSET, computeGenerationMediaCrc(index, row, row + ROW_CRC_OFFSET), true)
            }
            return {index, descriptor: {version: 2, prefix, suffix, firstId, slotCount, count, dataBytes}}
        },
    }
}

/**
 * @param {number} count
 * @param {(index: number) => string} getPath
 * @returns {{prefix: string, suffix: string, ids: Uint32Array<ArrayBuffer>, firstId: number, slotCount: number, index: Uint8Array<ArrayBuffer>}|null}
 */
function createGenerationMediaIndexLayout(count, getPath) {
    if (!Number.isInteger(count) || count <= 0 || count > MAX_ROWS) { return null }
    const match = /^(.*[^0-9])([1-9][0-9]*)(\.[A-Za-z0-9]+)$/.exec(getPath(0))
    if (match === null) { return null }
    const [, prefix, , suffix] = match
    if (prefix.length > 128 || !isPrintableAscii(prefix) || suffix.length > 16 || getImageMediaTypeFromFileName(getPath(0)) === null) { return null }
    const ids = new Uint32Array(count)
    let firstId = Infinity
    let lastId = 0
    for (let i = 0; i < count; ++i) {
        const id = getPathId(getPath(i), prefix, suffix)
        if (id === null || id > 0xffffffff) { return null }
        ids[i] = id
        firstId = Math.min(firstId, id)
        lastId = Math.max(lastId, id)
    }
    const slotCount = lastId - firstId + 1
    if (slotCount > Math.min(MAX_ROWS, count * 1.25)) { return null }
    return {prefix, suffix, ids, firstId, slotCount, index: new Uint8Array(slotCount * ROW_BYTES)}
}
/* eslint-enable @stylistic/semi */

/**
 * Reserves a compact block-indexed generation media index (v4) for strictly
 * increasing canonical integer IDs and contiguous small uncompressed/WebP
 * payloads (6 bytes/slot + 12 bytes per 64-slot block).
 * @param {number} count
 * @param {(index: number) => string} getPath
 * @param {RawMediaFilenames|null} [rawFilenames=null]
 * @returns {{geometry: () => GenerationMediaGeometry, getIds: () => Uint32Array, write: (index: number, path: string, offset: number, length: number, outputLength: number, method: number, signature: number, webpMode?: number) => boolean, writeTrustedIndex: (index: number, offset: number, length: number, outputLength: number, method: number, signature: number, webpMode?: number) => boolean, finish: (dataBytes: number) => GenerationMediaV4Index|null}|null}
 */
export function createGenerationMediaCompactIndexWriter(count, getPath, rawFilenames = null) {
    let prefix = '';
    let suffix = '';
    /** @type {Uint32Array} */
    let ids;
    let firstId = 0;
    let slotCount = 0;
    if (rawFilenames !== null) {
        const parsed = parseNumericImageIdsFromRawFilenames(count, rawFilenames.data, rawFilenames.offsets, true);
        if (parsed === null) { return null; }
        ({prefix, suffix, ids, firstId, slotCount} = parsed);
    } else {
        if (!Number.isInteger(count) || count <= 0 || count > MAX_ROWS) { return null; }
        const match = /^(.*[^0-9])([1-9][0-9]*)(\.[A-Za-z0-9]+)$/.exec(getPath(0));
        if (match === null) { return null; }
        [, prefix, , suffix] = match;
        if (prefix.length > 128 || !isPrintableAscii(prefix) || suffix.length > 16 || getImageMediaTypeFromFileName(getPath(0)) === null) { return null; }
        ids = new Uint32Array(count);
        let prevId = 0;
        for (let i = 0; i < count; ++i) {
            const id = getPathId(getPath(i), prefix, suffix);
            if (id === null || id > 0xffffffff || id <= prevId) { return null; }
            ids[i] = id;
            prevId = id;
        }
        firstId = ids[0];
        slotCount = prevId - firstId + 1;
        if (slotCount > Math.min(MAX_ROWS, count * 1.25)) { return null; }
    }
    const index = new Uint8Array(getGenerationMediaV4IndexBytes(slotCount));
    const view = new DataView(index.buffer);
    const blockCount = Math.ceil(slotCount / V4_SLOTS_PER_BLOCK);
    const slotWritten = new Uint8Array(count);
    const blockBaseOffset = new Float64Array(blockCount).fill(-1);
    const blockNextOffset = new Float64Array(blockCount).fill(-1);
    const blockLastLocalSlot = new Int16Array(blockCount).fill(-1);
    const blockDataBytes = new Uint32Array(blockCount);
    let written = 0;
    let settled = false;
    /**
     * @param {number} i
     * @param {number} offset
     * @param {number} length
     * @param {number} outputLength
     * @param {number} method
     * @param {number} signature
     * @param {number} [webpMode=0]
     * @returns {boolean}
     */
    const writeCore = (i, offset, length, outputLength, method, signature, webpMode = V4_MODE_RAW) => {
        if (
            settled || !Number.isInteger(i) || i < 0 || i >= count || slotWritten[i] !== 0 ||
            method !== 0 ||
            (webpMode !== V4_MODE_RAW && webpMode !== V4_MODE_WEBP_VP8_EVEN && webpMode !== V4_MODE_WEBP_VP8_ODD_PAD) ||
            !Number.isInteger(length) || length < (webpMode === V4_MODE_RAW ? 1 : 3) || length > V4_LENGTH_MASK ||
            outputLength !== length + (webpMode === V4_MODE_WEBP_VP8_EVEN ? 23 : (webpMode === V4_MODE_WEBP_VP8_ODD_PAD ? 24 : 0)) ||
            !Number.isInteger(signature) || signature < 0 || signature > 0xffffffff ||
            !Number.isSafeInteger(offset) || offset < 0 || offset > 0xffffffff || offset + length > MAX_DATA_BYTES
        ) {
            settled = true;
            return false;
        }
        const slot = ids[i] - firstId;
        const blockIndex = slot >>> 6;
        const localSlot = slot & 63;
        if (blockBaseOffset[blockIndex] < 0) {
            blockBaseOffset[blockIndex] = offset;
            blockNextOffset[blockIndex] = offset + length;
            blockLastLocalSlot[blockIndex] = localSlot;
            blockDataBytes[blockIndex] = length;
        } else {
            if (localSlot <= blockLastLocalSlot[blockIndex] || offset !== blockNextOffset[blockIndex]) {
                settled = true;
                return false;
            }
            blockNextOffset[blockIndex] = offset + length;
            blockLastLocalSlot[blockIndex] = localSlot;
            blockDataBytes[blockIndex] += length;
        }
        const row = (blockIndex * V4_BLOCK_STRIDE_BYTES) + V4_BLOCK_HEADER_BYTES + (localSlot * V4_ROW_BYTES);
        view.setUint16(row, (webpMode << 14) | length, true);
        view.setUint32(row + 2, signature, true);
        slotWritten[i] = 1;
        ++written;
        return true;
    };
    return {
        geometry() {
            return {version: 4, prefix, suffix, firstId, slotCount, count};
        },
        getIds() {
            return ids;
        },
        write(i, path, offset, length, outputLength, method, signature, webpMode = V4_MODE_RAW) {
            if (settled || !Number.isInteger(i) || i < 0 || i >= count || typeof path !== 'string' || getPathId(path, prefix, suffix) !== ids[i]) {
                settled = true;
                return false;
            }
            return writeCore(i, offset, length, outputLength, method, signature, webpMode);
        },
        writeTrustedIndex(i, offset, length, outputLength, method, signature, webpMode = V4_MODE_RAW) {
            return writeCore(i, offset, length, outputLength, method, signature, webpMode);
        },
        finish(dataBytes) {
            if (settled) { return null; }
            settled = true;
            if (
                written !== count ||
                !Number.isSafeInteger(dataBytes) ||
                dataBytes <= 0 ||
                dataBytes > MAX_DATA_BYTES
            ) {
                return null;
            }
            /** @type {number[]} */
            const nonEmptyBlocks = [];
            for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
                const base = blockBaseOffset[blockIndex];
                if (base < 0) { continue; }
                if (base + blockDataBytes[blockIndex] > dataBytes) { return null; }
                nonEmptyBlocks.push(blockIndex);
            }
            nonEmptyBlocks.sort((a, b) => blockBaseOffset[a] - blockBaseOffset[b]);
            let cursor = 0;
            for (const blockIndex of nonEmptyBlocks) {
                if (blockBaseOffset[blockIndex] !== cursor) { return null; }
                cursor += blockDataBytes[blockIndex];
            }
            if (cursor !== dataBytes) { return null; }
            for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
                const blockByteStart = blockIndex * V4_BLOCK_STRIDE_BYTES;
                const blockSlots = Math.min(V4_SLOTS_PER_BLOCK, slotCount - (blockIndex * V4_SLOTS_PER_BLOCK));
                const blockFirstId = firstId + (blockIndex * V4_SLOTS_PER_BLOCK);
                const base = blockBaseOffset[blockIndex] >= 0 ? blockBaseOffset[blockIndex] : 0;
                view.setUint32(blockByteStart, base, true);
                view.setUint32(blockByteStart + 4, 0, true);
                view.setUint32(
                    blockByteStart + 8,
                    computeGenerationMediaV4BlockCrc(index, blockByteStart, blockFirstId, blockSlots),
                    true,
                );
            }
            return {index, descriptor: {version: 4, prefix, suffix, firstId, slotCount, count, dataBytes}};
        },
    };
}

/**
 * Reserves a compact block-indexed generation media index (v5) with optional
 * per-64-slot-block constant-bit VP8 header templates (6 bytes/slot + 60 bytes
 * per 64-slot block).
 * @param {number} count
 * @param {(index: number) => string} getPath
 * @param {RawMediaFilenames|null} [rawFilenames=null]
 * @returns {{geometry: () => GenerationMediaGeometry, getIds: () => Uint32Array, setBlockTemplate: (blockIndex: number, templateBytes: Uint8Array) => boolean, write: (index: number, path: string, offset: number, length: number, outputLength: number, method: number, signature: number, webpMode?: number) => boolean, writeTrustedIndex: (index: number, offset: number, length: number, outputLength: number, method: number, signature: number, webpMode?: number) => boolean, finish: (dataBytes: number) => GenerationMediaV5Index|null}|null}
 */
export function createGenerationMediaV5IndexWriter(count, getPath, rawFilenames = null) {
    let prefix = '';
    let suffix = '';
    /** @type {Uint32Array} */
    let ids;
    let firstId = 0;
    let slotCount = 0;
    if (rawFilenames !== null) {
        const parsed = parseNumericImageIdsFromRawFilenames(count, rawFilenames.data, rawFilenames.offsets, true);
        if (parsed === null) { return null; }
        ({prefix, suffix, ids, firstId, slotCount} = parsed);
    } else {
        if (!Number.isInteger(count) || count <= 0 || count > MAX_ROWS) { return null; }
        const match = /^(.*[^0-9])([1-9][0-9]*)(\.[A-Za-z0-9]+)$/.exec(getPath(0));
        if (match === null) { return null; }
        [, prefix, , suffix] = match;
        if (prefix.length > 128 || !isPrintableAscii(prefix) || suffix.length > 16 || getImageMediaTypeFromFileName(getPath(0)) === null) { return null; }
        ids = new Uint32Array(count);
        let prevId = 0;
        for (let i = 0; i < count; ++i) {
            const id = getPathId(getPath(i), prefix, suffix);
            if (id === null || id > 0xffffffff || id <= prevId) { return null; }
            ids[i] = id;
            prevId = id;
        }
        firstId = ids[0];
        slotCount = prevId - firstId + 1;
        if (slotCount > Math.min(MAX_ROWS, count * 1.25)) { return null; }
    }
    const index = new Uint8Array(getGenerationMediaV5IndexBytes(slotCount));
    const view = new DataView(index.buffer);
    const blockCount = Math.ceil(slotCount / V4_SLOTS_PER_BLOCK);
    const slotWritten = new Uint8Array(count);
    const blockBaseOffset = new Float64Array(blockCount).fill(-1);
    const blockNextOffset = new Float64Array(blockCount).fill(-1);
    const blockLastLocalSlot = new Int16Array(blockCount).fill(-1);
    const blockDataBytes = new Uint32Array(blockCount);
    const blockHasTemplate = new Uint8Array(blockCount);
    const blockHeaderReduction = new Uint8Array(blockCount);
    let written = 0;
    let settled = false;
    /**
     * @param {number} i
     * @param {number} offset
     * @param {number} length
     * @param {number} outputLength
     * @param {number} method
     * @param {number} signature
     * @param {number} [webpMode=0]
     * @returns {boolean}
     */
    const writeCore = (i, offset, length, outputLength, method, signature, webpMode = V4_MODE_RAW) => {
        if (
            settled || !Number.isInteger(i) || i < 0 || i >= count || slotWritten[i] !== 0 ||
            method !== 0 ||
            (webpMode !== V4_MODE_RAW && webpMode !== V4_MODE_WEBP_VP8_EVEN && webpMode !== V4_MODE_WEBP_VP8_ODD_PAD) ||
            !Number.isInteger(length) || length < 1 || length > V4_LENGTH_MASK ||
            !Number.isInteger(signature) || signature < 0 || signature > 0xffffffff ||
            !Number.isSafeInteger(offset) || offset < 0 || offset > 0xffffffff || offset + length > MAX_DATA_BYTES
        ) {
            settled = true;
            return false;
        }
        const slot = ids[i] - firstId;
        const blockIndex = slot >>> 6;
        const localSlot = slot & 63;
        const reduction = webpMode === V4_MODE_RAW ? 0 : blockHeaderReduction[blockIndex];
        const minLen = webpMode === V4_MODE_RAW ? 1 : (blockHasTemplate[blockIndex] !== 0 ? (V5_HEADER_PREFIX_BYTES - reduction + 1) : 3);
        const expectedOutputLen = length + reduction + (webpMode === V4_MODE_WEBP_VP8_EVEN ? 23 : (webpMode === V4_MODE_WEBP_VP8_ODD_PAD ? 24 : 0));
        if (length < minLen || outputLength !== expectedOutputLen) {
            settled = true;
            return false;
        }
        if (blockBaseOffset[blockIndex] < 0) {
            blockBaseOffset[blockIndex] = offset;
            blockNextOffset[blockIndex] = offset + length;
            blockLastLocalSlot[blockIndex] = localSlot;
            blockDataBytes[blockIndex] = length;
        } else {
            if (localSlot <= blockLastLocalSlot[blockIndex] || offset !== blockNextOffset[blockIndex]) {
                settled = true;
                return false;
            }
            blockNextOffset[blockIndex] = offset + length;
            blockLastLocalSlot[blockIndex] = localSlot;
            blockDataBytes[blockIndex] += length;
        }
        const row = (blockIndex * V5_BLOCK_STRIDE_BYTES) + V5_BLOCK_HEADER_BYTES + (localSlot * V4_ROW_BYTES);
        view.setUint16(row, (webpMode << 14) | length, true);
        view.setUint32(row + 2, signature, true);
        slotWritten[i] = 1;
        ++written;
        return true;
    };
    return {
        geometry() {
            return {version: 5, prefix, suffix, firstId, slotCount, count};
        },
        getIds() {
            return ids;
        },
        setBlockTemplate(blockIndex, templateBytes) {
            if (
                settled ||
                !Number.isInteger(blockIndex) ||
                blockIndex < 0 ||
                blockIndex >= blockCount ||
                blockHasTemplate[blockIndex] !== 0 ||
                blockLastLocalSlot[blockIndex] >= 0 ||
                !(templateBytes instanceof Uint8Array) ||
                templateBytes.byteLength !== V5_TEMPLATE_BYTES
            ) {
                settled = true;
                return false;
            }
            for (let j = 0; j < V5_HEADER_PREFIX_BYTES; ++j) {
                if ((templateBytes[j] & templateBytes[V5_HEADER_PREFIX_BYTES + j]) !== 0) {
                    settled = true;
                    return false;
                }
            }
            const varBits = countTemplateVarBits(templateBytes, V5_HEADER_PREFIX_BYTES);
            const packedBytes = (varBits + 7) >>> 3;
            if (packedBytes >= V5_HEADER_PREFIX_BYTES) {
                settled = true;
                return false;
            }
            const blockByteStart = blockIndex * V5_BLOCK_STRIDE_BYTES;
            view.setUint32(blockByteStart + 4, V5_TEMPLATE_FLAG_BITPACK, true);
            index.set(templateBytes, blockByteStart + V4_BLOCK_HEADER_BYTES);
            blockHasTemplate[blockIndex] = 1;
            blockHeaderReduction[blockIndex] = V5_HEADER_PREFIX_BYTES - packedBytes;
            return true;
        },
        write(i, path, offset, length, outputLength, method, signature, webpMode = V4_MODE_RAW) {
            if (settled || !Number.isInteger(i) || i < 0 || i >= count || typeof path !== 'string' || getPathId(path, prefix, suffix) !== ids[i]) {
                settled = true;
                return false;
            }
            return writeCore(i, offset, length, outputLength, method, signature, webpMode);
        },
        writeTrustedIndex(i, offset, length, outputLength, method, signature, webpMode = V4_MODE_RAW) {
            return writeCore(i, offset, length, outputLength, method, signature, webpMode);
        },
        finish(dataBytes) {
            if (settled) { return null; }
            settled = true;
            if (
                written !== count ||
                !Number.isSafeInteger(dataBytes) ||
                dataBytes <= 0 ||
                dataBytes > MAX_DATA_BYTES
            ) {
                return null;
            }
            /** @type {number[]} */
            const nonEmptyBlocks = [];
            for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
                const base = blockBaseOffset[blockIndex];
                if (base < 0) {
                    if (blockHasTemplate[blockIndex] !== 0) { return null; }
                    continue;
                }
                if (base + blockDataBytes[blockIndex] > dataBytes) { return null; }
                nonEmptyBlocks.push(blockIndex);
            }
            nonEmptyBlocks.sort((a, b) => blockBaseOffset[a] - blockBaseOffset[b]);
            let cursor = 0;
            for (const blockIndex of nonEmptyBlocks) {
                if (blockBaseOffset[blockIndex] !== cursor) { return null; }
                cursor += blockDataBytes[blockIndex];
            }
            if (cursor !== dataBytes) { return null; }
            for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
                const blockByteStart = blockIndex * V5_BLOCK_STRIDE_BYTES;
                const blockSlots = Math.min(V4_SLOTS_PER_BLOCK, slotCount - (blockIndex * V4_SLOTS_PER_BLOCK));
                const blockFirstId = firstId + (blockIndex * V4_SLOTS_PER_BLOCK);
                const base = blockBaseOffset[blockIndex] >= 0 ? blockBaseOffset[blockIndex] : 0;
                view.setUint32(blockByteStart, base, true);
                view.setUint32(
                    blockByteStart + 8,
                    computeGenerationMediaV5BlockCrc(index, blockByteStart, blockFirstId, blockSlots),
                    true,
                );
            }
            return {index, descriptor: {version: 5, prefix, suffix, firstId, slotCount, count, dataBytes}};
        },
    };
}

/**
 * @param {number} count
 * @param {(index: number) => string} getPath
 * @returns {{slotCount: number, indexBytes: number, slotByInputIndex: Uint32Array<ArrayBuffer>, index: Uint8Array<ArrayBuffer>}|null}
 */
function createGenerationMediaPathIndexLayout(count, getPath) {
    if (!Number.isInteger(count) || count <= 0 || count > MAX_ROWS) { return null; }
    /** @type {string[]} */
    const paths = new Array(count);
    let totalPathBytes = 0;
    for (let i = 0; i < count; ++i) {
        const path = getPath(i);
        if (
            typeof path !== 'string' ||
            path.length === 0 ||
            path.length > MAX_V3_PATH_BYTES ||
            path.startsWith('mdict-media/') ||
            !isPrintableAscii(path) ||
            getImageMediaTypeFromFileName(path) === null
        ) {
            return null;
        }
        paths[i] = path;
        totalPathBytes += path.length;
    }
    const pathTableStart = count * V3_ROW_BYTES;
    const indexBytes = pathTableStart + totalPathBytes;
    if (indexBytes > MAX_V3_INDEX_BYTES) { return null; }
    /** @type {number[]} */
    const order = new Array(count);
    for (let i = 0; i < count; ++i) { order[i] = i; }
    order.sort((a, b) => (paths[a] < paths[b] ? -1 : (paths[a] > paths[b] ? 1 : 0)));
    for (let slot = 1; slot < count; ++slot) {
        if (paths[order[slot]] === paths[order[slot - 1]]) { return null; }
    }
    const index = new Uint8Array(indexBytes);
    const view = new DataView(index.buffer);
    const slotByInputIndex = new Uint32Array(count);
    let pathCursor = 0;
    for (let slot = 0; slot < count; ++slot) {
        const inputIndex = order[slot];
        const path = paths[inputIndex];
        const pathLen = path.length;
        slotByInputIndex[inputIndex] = slot;
        const row = slot * V3_ROW_BYTES;
        view.setUint32(row + V3_ROW_PATH_OFFSET, pathCursor, true);
        view.setUint32(row + V3_ROW_PATH_LENGTH_OFFSET, pathLen, true);
        const dstBase = pathTableStart + pathCursor;
        for (let j = 0; j < pathLen; ++j) {
            index[dstBase + j] = path.charCodeAt(j);
        }
        pathCursor += pathLen;
    }
    return {slotCount: count, indexBytes, slotByInputIndex, index};
}

/**
 * @param {Uint8Array} index
 * @param {DataView} view
 * @param {number} slotCount
 */
function sealGenerationMediaV3Index(index, view, slotCount) {
    const pathTableStart = slotCount * V3_ROW_BYTES;
    for (let slot = 0; slot < slotCount; ++slot) {
        const row = slot * V3_ROW_BYTES;
        const pathOffset = view.getUint32(row + V3_ROW_PATH_OFFSET, true);
        const pathLength = view.getUint32(row + V3_ROW_PATH_LENGTH_OFFSET, true);
        const pathStart = pathTableStart + pathOffset;
        view.setUint32(row + V3_ROW_CRC_OFFSET, computeGenerationMediaV3RowCrc(index, row, pathStart, pathStart + pathLength), true);
    }
}

/**
 * Builds a sorted-path generation media index (v3) supporting arbitrary
 * printable ASCII image paths, mixed extensions, and payloads up to 1 GiB.
 * @param {SourceMediaRange[]} records
 * @param {number} dataBytes
 * @returns {GenerationMediaV3Index|null}
 */
export function createGenerationMediaPathIndex(records, dataBytes) {
    if (
        records.length === 0 ||
        records.length > MAX_ROWS ||
        !Number.isSafeInteger(dataBytes) ||
        dataBytes <= 0 ||
        dataBytes > MAX_V3_DATA_BYTES
    ) {
        return null;
    }
    const layout = createGenerationMediaPathIndexLayout(records.length, (i) => records[i].path);
    if (layout === null) { return null; }
    const {slotCount, indexBytes, slotByInputIndex, index} = layout;
    const view = new DataView(index.buffer);
    for (let i = 0; i < records.length; ++i) {
        const {packedOffset, packedLength, compressionMethod, uncompressedLength, signature} = records[i];
        if (
            !isMediaRange(packedOffset, packedLength, uncompressedLength, compressionMethod, dataBytes) ||
            !Number.isInteger(signature) || signature < 0 || signature > 0xffffffff
        ) {
            return null;
        }
        const row = slotByInputIndex[i] * V3_ROW_BYTES;
        if (view.getUint32(row, true) !== 0) { return null; }
        view.setUint32(row, packedOffset + 1, true);
        view.setUint32(row + 4, packedLength | (compressionMethod === 8 ? DEFLATE_FLAG : 0), true);
        view.setUint32(row + 8, uncompressedLength, true);
        view.setUint32(row + 12, signature, true);
    }
    sealGenerationMediaV3Index(index, view, slotCount);
    return {index, descriptor: {version: 3, slotCount, count: records.length, indexBytes, dataBytes}};
}

/**
 * Reserves a sorted-path generation media index (v3) before ZIP reads so
 * validated media ranges can stream directly into OPFS during import.
 * @param {number} count
 * @param {(index: number) => string} getPath
 * @param {RawMediaFilenames|null} [rawFilenames=null]
 * @returns {{geometry: () => GenerationMediaGeometry, write: (index: number, path: string, offset: number, length: number, outputLength: number, method: number, signature: number) => boolean, writeTrustedIndex: (index: number, offset: number, length: number, outputLength: number, method: number, signature: number) => boolean, finish: (dataBytes: number) => GenerationMediaV3Index|null}|null}
 */
export function createGenerationMediaPathIndexWriter(count, getPath, rawFilenames = null) {
    const layout = rawFilenames !== null ?
        createGenerationMediaPathIndexLayoutFromRawFilenames(count, rawFilenames.data, rawFilenames.offsets) :
        createGenerationMediaPathIndexLayout(count, getPath);
    if (layout === null) { return null; }
    const {slotCount, indexBytes, slotByInputIndex, index} = layout;
    const view = new DataView(index.buffer);
    const pathTableStart = slotCount * V3_ROW_BYTES;
    let written = 0;
    let end = 0;
    let settled = false;
    /**
     * @param {number} i
     * @param {number} offset
     * @param {number} length
     * @param {number} outputLength
     * @param {number} method
     * @param {number} signature
     * @returns {boolean}
     */
    const writeCore = (i, offset, length, outputLength, method, signature) => {
        if (
            settled || !Number.isInteger(i) || i < 0 || i >= count ||
            !isMediaRange(offset, length, outputLength, method, MAX_V3_DATA_BYTES) ||
            !Number.isInteger(signature) || signature < 0 || signature > 0xffffffff
        ) {
            settled = true;
            return false;
        }
        const slot = slotByInputIndex[i];
        const row = slot * V3_ROW_BYTES;
        if (view.getUint32(row + V3_ROW_CRC_OFFSET, true) !== 0) {
            settled = true;
            return false;
        }
        view.setUint32(row, offset + 1, true);
        view.setUint32(row + 4, length | (method === 8 ? DEFLATE_FLAG : 0), true);
        view.setUint32(row + 8, outputLength, true);
        view.setUint32(row + 12, signature, true);
        view.setUint32(row + V3_ROW_CRC_OFFSET, 1, true);
        end = Math.max(end, offset + length);
        ++written;
        return true;
    };
    return {
        geometry() {
            return {version: 3, slotCount, count, indexBytes};
        },
        write(i, path, offset, length, outputLength, method, signature) {
            if (settled || !Number.isInteger(i) || i < 0 || i >= count || typeof path !== 'string') {
                settled = true;
                return false;
            }
            const slot = slotByInputIndex[i];
            const row = slot * V3_ROW_BYTES;
            const pathOffset = view.getUint32(row + V3_ROW_PATH_OFFSET, true);
            const pathLength = view.getUint32(row + V3_ROW_PATH_LENGTH_OFFSET, true);
            if (compareAsciiStringToSlice(path, index, pathTableStart + pathOffset, pathLength) !== 0) {
                settled = true;
                return false;
            }
            return writeCore(i, offset, length, outputLength, method, signature);
        },
        writeTrustedIndex(i, offset, length, outputLength, method, signature) {
            return writeCore(i, offset, length, outputLength, method, signature);
        },
        finish(dataBytes) {
            if (settled) { return null; }
            settled = true;
            if (
                written !== count ||
                !Number.isSafeInteger(dataBytes) ||
                dataBytes < end ||
                dataBytes <= 0 ||
                dataBytes > MAX_V3_DATA_BYTES
            ) {
                return null;
            }
            sealGenerationMediaV3Index(index, view, slotCount);
            return {index, descriptor: {version: 3, slotCount, count, indexBytes, dataBytes}};
        },
    };
}

/**
 * @param {string} path
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} length
 * @returns {number}
 */
function compareAsciiStringToSlice(path, bytes, start, length) {
    const minLen = path.length < length ? path.length : length;
    for (let i = 0; i < minLen; ++i) {
        const diff = path.charCodeAt(i) - bytes[start + i];
        if (diff !== 0) { return diff; }
    }
    return path.length - length;
}

/**
 * Binary searches a v3 sorted path index for `path`. Returns slot index, `-1`
 * if absent, `-2` if the index bounds are corrupted, or `-3` if `verifyCrc`
 * detects a row/path checksum mismatch on any probed slot.
 * @param {Uint8Array} index
 * @param {DataView} view
 * @param {number} slotCount
 * @param {number} pathTableStart
 * @param {number} pathTableBytes
 * @param {string} path
 * @param {boolean} [verifyCrc=false]
 * @returns {number}
 */
function findV3PathSlot(index, view, slotCount, pathTableStart, pathTableBytes, path, verifyCrc = false) {
    let low = 0;
    let high = slotCount - 1;
    while (low <= high) {
        const mid = (low + high) >>> 1;
        const row = mid * V3_ROW_BYTES;
        const pathOffset = view.getUint32(row + V3_ROW_PATH_OFFSET, true);
        const pathLength = view.getUint32(row + V3_ROW_PATH_LENGTH_OFFSET, true);
        if (pathLength === 0 || pathLength > MAX_V3_PATH_BYTES || pathOffset > pathTableBytes - pathLength) {
            return -2;
        }
        const pathStart = pathTableStart + pathOffset;
        if (verifyCrc && view.getUint32(row + V3_ROW_CRC_OFFSET, true) !== computeGenerationMediaV3RowCrc(index, row, pathStart, pathStart + pathLength)) {
            return -3;
        }
        const cmp = compareAsciiStringToSlice(path, index, pathStart, pathLength);
        if (cmp === 0) { return mid; }
        if (cmp < 0) {
            high = mid - 1;
        } else {
            low = mid + 1;
        }
    }
    return -1;
}

/**
 * Restrict a worker's verified index to the actual glossary references. Keep
 * the same slot range and its validated holes. Only dropped occupied slots
 * need their empty marker checksum recomputed.
 * @param {GenerationMediaIndex} plan
 * @param {Iterable<string>} paths
 * @param {boolean} [allowDuplicates=false]
 * @returns {GenerationMediaIndex|null}
 */
export function restrictGenerationMediaIndex({descriptor, index}, paths, allowDuplicates = false) {
    if (!isGenerationMediaDescriptor(descriptor) || index.length !== getGenerationMediaIndexBytes(descriptor)) { return null; }
    const source = new DataView(index.buffer, index.byteOffset, index.byteLength);
    const keep = new Uint8Array(descriptor.slotCount);
    let count = 0;
    if (descriptor.version === 3) {
        const pathTableStart = descriptor.slotCount * V3_ROW_BYTES;
        const pathTableBytes = descriptor.indexBytes - pathTableStart;
        for (const path of paths) {
            if (typeof path !== 'string' || path.length === 0 || path.length > MAX_V3_PATH_BYTES || !isPrintableAscii(path)) {
                return null;
            }
            const slot = findV3PathSlot(index, source, descriptor.slotCount, pathTableStart, pathTableBytes, path);
            if (slot < 0) { return null; }
            const row = slot * V3_ROW_BYTES;
            if (source.getUint32(row, true) === 0) { return null; }
            if (keep[slot] !== 0) {
                if (allowDuplicates) { continue; }
                return null;
            }
            keep[slot] = 1;
            ++count;
        }
        if (count === 0 || count > descriptor.count) { return null; }
        if (count === descriptor.slotCount) {
            return {descriptor: {...descriptor, count}, index};
        }
        let selected = index;
        let target = source;
        for (let slot = 0; slot < keep.length; ++slot) {
            const row = slot * V3_ROW_BYTES;
            if (keep[slot] !== 0 || source.getUint32(row, true) === 0) { continue; }
            if (selected === index) {
                selected = new Uint8Array(index);
                target = new DataView(selected.buffer);
            }
            selected.fill(0, row, row + V3_ROW_PATH_OFFSET);
            const pathOffset = target.getUint32(row + V3_ROW_PATH_OFFSET, true);
            const pathLength = target.getUint32(row + V3_ROW_PATH_LENGTH_OFFSET, true);
            if (pathLength === 0 || pathLength > MAX_V3_PATH_BYTES || pathOffset > pathTableBytes - pathLength) {
                return null;
            }
            const pathStart = pathTableStart + pathOffset;
            target.setUint32(row + V3_ROW_CRC_OFFSET, computeGenerationMediaV3RowCrc(selected, row, pathStart, pathStart + pathLength), true);
        }
        return {descriptor: {...descriptor, count}, index: selected};
    }
    if (descriptor.version === 4 || descriptor.version === 5) {
        const isV5 = descriptor.version === 5;
        const blockHeaderBytes = isV5 ? V5_BLOCK_HEADER_BYTES : V4_BLOCK_HEADER_BYTES;
        const blockStrideBytes = isV5 ? V5_BLOCK_STRIDE_BYTES : V4_BLOCK_STRIDE_BYTES;
        const {prefix, suffix, firstId, slotCount} = descriptor;
        const prefixLen = prefix.length;
        const suffixLen = suffix.length;
        const minLen = prefixLen + suffixLen + 1;
        const idEnd = firstId + slotCount;
        for (const path of paths) {
            const id = parseMediaPathIdFast(path, prefix, prefixLen, suffix, suffixLen, minLen);
            if (id === null || id < firstId || id >= idEnd) { return null; }
            const slot = id - firstId;
            if (keep[slot] !== 0) {
                if (allowDuplicates) { continue; }
                return null;
            }
            const blockIndex = slot >>> 6;
            const localSlot = slot & 63;
            const row = (blockIndex * blockStrideBytes) + blockHeaderBytes + (localSlot * V4_ROW_BYTES);
            const modeAndLen = index[row] | (index[row + 1] << 8);
            const storedLen = modeAndLen & V4_LENGTH_MASK;
            const mode = modeAndLen >>> 14;
            if (storedLen === 0 || mode === V4_MODE_DROPPED) { return null; }
            keep[slot] = 1;
            ++count;
        }
        if (count === 0 || count > descriptor.count) { return null; }
        if (count === slotCount) {
            return {descriptor: {...descriptor, count}, index};
        }
        let selected = index;
        let target = source;
        /** @type {Set<number>|null} */
        let dirtyBlocks = null;
        for (let slot = 0; slot < keep.length; ++slot) {
            if (keep[slot] !== 0) { continue; }
            const blockIndex = slot >>> 6;
            const localSlot = slot & 63;
            const row = (blockIndex * blockStrideBytes) + blockHeaderBytes + (localSlot * V4_ROW_BYTES);
            const modeAndLen = index[row] | (index[row + 1] << 8);
            const storedLen = modeAndLen & V4_LENGTH_MASK;
            const mode = modeAndLen >>> 14;
            if (storedLen === 0 || mode === V4_MODE_DROPPED) { continue; }
            if (selected === index) {
                selected = new Uint8Array(index);
                target = new DataView(selected.buffer);
                dirtyBlocks = new Set();
            }
            // Preserve storedLen so subsequent slots in the same 64-slot block
            // retain exact cumulative offsets while marking this slot dropped.
            target.setUint16(row, (V4_MODE_DROPPED << 14) | storedLen, true);
            target.setUint32(row + 2, 0, true);
            dirtyBlocks?.add(blockIndex);
        }
        if (dirtyBlocks !== null) {
            for (const blockIndex of dirtyBlocks) {
                const blockByteStart = blockIndex * blockStrideBytes;
                const blockSlots = Math.min(V4_SLOTS_PER_BLOCK, slotCount - (blockIndex * V4_SLOTS_PER_BLOCK));
                const blockFirstId = firstId + (blockIndex * V4_SLOTS_PER_BLOCK);
                target.setUint32(
                    blockByteStart + 8,
                    isV5 ?
                        computeGenerationMediaV5BlockCrc(selected, blockByteStart, blockFirstId, blockSlots) :
                        computeGenerationMediaV4BlockCrc(selected, blockByteStart, blockFirstId, blockSlots),
                    true,
                );
            }
        }
        return {descriptor: {...descriptor, count}, index: selected};
    }
    for (const path of paths) {
        const id = getPathId(path, descriptor.prefix, descriptor.suffix);
        if (id === null || id < descriptor.firstId || id >= descriptor.firstId + descriptor.slotCount) { return null; }
        const slot = id - descriptor.firstId;
        const row = slot * ROW_BYTES;
        if (source.getUint32(row, true) === 0 || source.getUint32(row + ROW_ID_OFFSET, true) !== id) { return null; }
        if (keep[slot] !== 0) {
            if (allowDuplicates) { continue; }
            return null;
        }
        keep[slot] = 1;
        ++count;
    }
    if (count === 0 || count > descriptor.count) { return null; }
    if (count === descriptor.slotCount) {
        return {descriptor: {...descriptor, count}, index};
    }
    // Reuse the immutable index when all occupied slots remain. Copy only
    // before dropping the first occupied slot so the prepared source stays
    // unchanged while avoiding an unnecessary full-index allocation.
    let selected = index;
    let target = source;
    for (let slot = 0; slot < keep.length; ++slot) {
        const row = slot * ROW_BYTES;
        if (keep[slot] !== 0 || source.getUint32(row, true) === 0) { continue; }
        if (selected === index) {
            selected = new Uint8Array(index);
            target = new DataView(selected.buffer);
        }
        selected.fill(0, row, row + ROW_ID_OFFSET);
        target.setUint32(row + ROW_CRC_OFFSET, computeGenerationMediaCrc(selected, row, row + ROW_CRC_OFFSET), true);
    }
    return {descriptor: {...descriptor, count}, index: selected};
}

/**
 * @param {unknown} value
 * @returns {value is GenerationMediaDescriptor}
 */
export function isGenerationMediaDescriptor(value) {
    if (!isGenerationMediaGeometry(value)) { return false; }
    const dataBytes = /** @type {unknown} */ (Reflect.get(value, 'dataBytes'));
    const maxDataBytes = getGenerationMediaMaxDataBytes(value);
    return typeof dataBytes === 'number' && Number.isInteger(dataBytes) && dataBytes > 0 && dataBytes <= maxDataBytes;
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isPrintableAscii(value) {
    for (let i = 0; i < value.length; ++i) {
        const code = value.charCodeAt(i);
        if (code < 0x20 || code > 0x7e) { return false; }
    }
    return true;
}

/**
 * Encode only the format-owned fields in a fixed order. The SQLite summary
 * supplies the expected descriptor and generation on every open.
 * @param {GenerationMediaDescriptor} descriptor
 * @returns {string}
 */
export function encodeGenerationMediaDescriptor(descriptor) {
    if (descriptor.version === 3) {
        return JSON.stringify([descriptor.version, descriptor.slotCount, descriptor.count, descriptor.indexBytes, descriptor.dataBytes]);
    }
    return JSON.stringify([descriptor.version, descriptor.prefix, descriptor.suffix, descriptor.firstId, descriptor.slotCount, descriptor.count, descriptor.dataBytes]);
}

/**
 * @param {string} generationId
 * @param {string} descriptorKey
 * @returns {Uint8Array<ArrayBuffer>}
 * @throws {Error} If the identity exceeds the fixed header size.
 */
function createHeader(generationId, descriptorKey) {
    const header = new Uint8Array(HEADER_BYTES);
    header.set(HEADER_MAGIC);
    const identity = new TextEncoder().encode(generationId + descriptorKey);
    const metadataOffset = HEADER_MAGIC.byteLength + 4;
    if (identity.length > HEADER_BYTES - metadataOffset) { throw new Error('Generation media header is too long'); }
    new DataView(header.buffer).setUint32(HEADER_MAGIC.byteLength, identity.length, true);
    header.set(identity, metadataOffset);
    return header;
}

/**
 * Fast canonical positive decimal ID parser matching `getPathId` strictly.
 * @param {string} path
 * @param {string} prefix
 * @param {number} prefixLen
 * @param {string} suffix
 * @param {number} suffixLen
 * @param {number} minLen
 * @returns {number|null}
 */
function parseMediaPathIdFast(path, prefix, prefixLen, suffix, suffixLen, minLen) {
    if (
        typeof path !== 'string' ||
        suffixLen === 0 ||
        path.length < minLen ||
        !path.startsWith(prefix) ||
        !path.endsWith(suffix)
    ) {
        return null;
    }
    const end = path.length - suffixLen;
    const length = end - prefixLen;
    if (length < 1 || length > 16) { return null; }
    let id = path.charCodeAt(prefixLen) - 0x30;
    if (id < 1 || id > 9) { return null; }
    for (let i = prefixLen + 1; i < end; ++i) {
        const digit = path.charCodeAt(i) - 0x30;
        if (digit < 0 || digit > 9) { return null; }
        id = (id * 10) + digit;
    }
    return Number.isSafeInteger(id) ? id : null;
}

/**
 * Incrementally collects referenced v4/v5 media slot indices as term chunks
 * arrive, avoiding a post-terms generator walk over 100k+ path strings.
 * @param {GenerationMediaGeometry} geometry
 * @param {boolean} [allowDuplicates=false]
 * @returns {{addPaths: (paths: ArrayLike<string>) => boolean, finalize: (plan: GenerationMediaIndex) => GenerationMediaIndex|null}|null}
 */
export function createIncrementalGenerationMediaRestrictor(geometry, allowDuplicates = false) {
    if (
        geometry === null ||
        typeof geometry !== 'object' ||
        (geometry.version !== 4 && geometry.version !== 5) ||
        !Number.isSafeInteger(geometry.slotCount) || geometry.slotCount <= 0 ||
        !Number.isSafeInteger(geometry.firstId) || geometry.firstId <= 0 ||
        typeof geometry.prefix !== 'string' ||
        typeof geometry.suffix !== 'string' ||
        geometry.suffix.length === 0
    ) {
        return null;
    }
    const {version, prefix, suffix, firstId, slotCount} = geometry;
    const prefixLen = prefix.length;
    const suffixLen = suffix.length;
    const minLen = prefixLen + suffixLen + 1;
    const idEnd = firstId + slotCount;
    const isV5 = version === 5;
    const blockHeaderBytes = isV5 ? V5_BLOCK_HEADER_BYTES : V4_BLOCK_HEADER_BYTES;
    const blockStrideBytes = isV5 ? V5_BLOCK_STRIDE_BYTES : V4_BLOCK_STRIDE_BYTES;
    const keep = new Uint8Array(slotCount);
    let count = 0;
    let invalid = false;

    return {
        /**
         * @param {ArrayLike<string>} paths
         * @returns {boolean}
         */
        addPaths(paths) {
            if (invalid) { return false; }
            for (let i = 0; i < paths.length; ++i) {
                const id = parseMediaPathIdFast(paths[i], prefix, prefixLen, suffix, suffixLen, minLen);
                if (id === null || id < firstId || id >= idEnd) {
                    invalid = true;
                    return false;
                }
                const slot = id - firstId;
                if (keep[slot] !== 0) {
                    if (allowDuplicates) { continue; }
                    invalid = true;
                    return false;
                }
                keep[slot] = 1;
                ++count;
            }
            return true;
        },
        /**
         * @param {GenerationMediaIndex} plan
         * @returns {GenerationMediaIndex|null}
         */
        finalize({descriptor, index}) {
            if (
                invalid ||
                !isGenerationMediaDescriptor(descriptor) ||
                descriptor.version !== version ||
                descriptor.prefix !== prefix ||
                descriptor.suffix !== suffix ||
                descriptor.firstId !== firstId ||
                descriptor.slotCount !== slotCount ||
                index.length !== getGenerationMediaIndexBytes(descriptor) ||
                count === 0 ||
                count > descriptor.count
            ) {
                return null;
            }
            let selected = index;
            /** @type {DataView|null} */
            let target = null;
            /** @type {Set<number>|null} */
            let dirtyBlocks = null;
            for (let slot = 0; slot < slotCount; ++slot) {
                const blockIndex = slot >>> 6;
                const localSlot = slot & 63;
                const row = (blockIndex * blockStrideBytes) + blockHeaderBytes + (localSlot * V4_ROW_BYTES);
                const modeAndLen = index[row] | (index[row + 1] << 8);
                const storedLen = modeAndLen & V4_LENGTH_MASK;
                const mode = modeAndLen >>> 14;
                const occupied = storedLen !== 0 && mode !== V4_MODE_DROPPED;
                if (keep[slot] !== 0) {
                    if (!occupied) { return null; }
                    continue;
                }
                if (!occupied) { continue; }
                if (selected === index) {
                    selected = new Uint8Array(index);
                    target = new DataView(selected.buffer);
                    dirtyBlocks = new Set();
                }
                // Preserve storedLen so subsequent slots in the same 64-slot block
                // retain exact cumulative offsets while marking this slot dropped.
                /** @type {DataView} */ (target).setUint16(row, (V4_MODE_DROPPED << 14) | storedLen, true);
                /** @type {DataView} */ (target).setUint32(row + 2, 0, true);
                dirtyBlocks?.add(blockIndex);
            }
            if (dirtyBlocks !== null && target !== null) {
                for (const blockIndex of dirtyBlocks) {
                    const blockByteStart = blockIndex * blockStrideBytes;
                    const blockSlots = Math.min(V4_SLOTS_PER_BLOCK, slotCount - (blockIndex * V4_SLOTS_PER_BLOCK));
                    const blockFirstId = firstId + (blockIndex * V4_SLOTS_PER_BLOCK);
                    target.setUint32(
                        blockByteStart + 8,
                        isV5 ?
                            computeGenerationMediaV5BlockCrc(selected, blockByteStart, blockFirstId, blockSlots) :
                            computeGenerationMediaV4BlockCrc(selected, blockByteStart, blockFirstId, blockSlots),
                        true,
                    );
                }
            }
            return {descriptor: {...descriptor, count}, index: selected};
        },
    };
}

/**
 * @param {string} path
 * @param {string} prefix
 * @param {string} suffix
 * @returns {number|null}
 */
function getPathId(path, prefix, suffix) {
    /* eslint-disable @stylistic/semi */
    if (!path.startsWith(prefix) || !path.endsWith(suffix)) { return null }
    const start = prefix.length
    const end = path.length - suffix.length
    const length = end - start
    if (suffix.length === 0 || length < 1 || length > 16) { return null }
    // The namespace uses canonical positive integer IDs. Scan those digits in
    // place so index construction, selection and reads need no temporary
    // substring or numeric string for every image path.
    let id = path.charCodeAt(start) - 0x30
    if (id < 1 || id > 9) { return null }
    for (let i = start + 1; i < end; ++i) {
        const digit = path.charCodeAt(i) - 0x30
        if (digit < 0 || digit > 9) { return null }
        id = id * 10 + digit
    }
    return Number.isSafeInteger(id) ? id : null
    /* eslint-enable @stylistic/semi */
}

/**
 * @param {number} offset
 * @param {number} length
 * @param {number} outputLength
 * @param {number} method
 * @param {number} dataBytes
 * @returns {boolean}
 */
function isMediaRange(offset, length, outputLength, method, dataBytes) {
    return Number.isSafeInteger(offset) && offset >= 0 &&
    Number.isSafeInteger(length) && length > 0 && length <= MAX_CONTENT_BYTES && offset <= dataBytes - length &&
    Number.isSafeInteger(outputLength) && outputLength > 0 && outputLength <= MAX_CONTENT_BYTES &&
    (method === 8 || (method === 0 && length === outputLength));
}

const crcTable0 = Uint32Array.from({length: 256}, (_, byte) => {
    let value = byte;
    for (let bit = 0; bit < 8; ++bit) {
        value = (value >>> 1) ^ ((value & 1) === 0 ? 0 : 0xedb88320);
    }
    return value;
});
const crcTable1 = Uint32Array.from({length: 256}, (_, i) => (crcTable0[i] >>> 8) ^ crcTable0[crcTable0[i] & 0xff]);
const crcTable2 = Uint32Array.from({length: 256}, (_, i) => (crcTable1[i] >>> 8) ^ crcTable0[crcTable1[i] & 0xff]);
const crcTable3 = Uint32Array.from({length: 256}, (_, i) => (crcTable2[i] >>> 8) ^ crcTable0[crcTable2[i] & 0xff]);

/**
 * @param {number} crc
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {number}
 */
function updateGenerationMediaCrc(crc, bytes, start, end) {
    let i = start;
    const end4 = end - 3;
    for (; i < end4; i += 4) {
        crc ^= bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
        crc = (
            crcTable3[crc & 0xff] ^
            crcTable2[(crc >>> 8) & 0xff] ^
            crcTable1[(crc >>> 16) & 0xff] ^
            crcTable0[crc >>> 24]
        );
    }
    for (; i < end; ++i) { crc = (crc >>> 8) ^ crcTable0[(crc ^ bytes[i]) & 0xff]; }
    return crc;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} [start]
 * @param {number} [end]
 * @returns {number}
 */
export function computeGenerationMediaCrc(bytes, start = 0, end = bytes.length) {
    return (~updateGenerationMediaCrc(0xffffffff, bytes, start, end)) >>> 0;
}

/**
 * @param {Uint8Array} index
 * @param {number} row
 * @param {number} pathStart
 * @param {number} pathEnd
 * @returns {number}
 */
function computeGenerationMediaV3RowCrc(index, row, pathStart, pathEnd) {
    let crc = updateGenerationMediaCrc(0xffffffff, index, row, row + V3_ROW_CRC_OFFSET);
    crc = updateGenerationMediaCrc(crc, index, pathStart, pathEnd);
    return (~crc) >>> 0;
}

const V4_BLOCK_CRC_META = new Uint8Array(8);
const V4_BLOCK_CRC_META_VIEW = new DataView(V4_BLOCK_CRC_META.buffer);

/**
 * Computes CRC32 over `[blockFirstId, blockSlots, baseOffset, reserved, slotRecords]`.
 * @param {Uint8Array} index
 * @param {number} blockByteStart
 * @param {number} blockFirstId
 * @param {number} blockSlots
 * @returns {number}
 */
function computeGenerationMediaV4BlockCrc(index, blockByteStart, blockFirstId, blockSlots) {
    V4_BLOCK_CRC_META_VIEW.setUint32(0, blockFirstId >>> 0, true);
    V4_BLOCK_CRC_META_VIEW.setUint32(4, blockSlots >>> 0, true);
    let crc = updateGenerationMediaCrc(0xffffffff, V4_BLOCK_CRC_META, 0, 8);
    crc = updateGenerationMediaCrc(crc, index, blockByteStart, blockByteStart + 8);
    const recordsStart = blockByteStart + V4_BLOCK_HEADER_BYTES;
    crc = updateGenerationMediaCrc(crc, index, recordsStart, recordsStart + (blockSlots * V4_ROW_BYTES));
    return (~crc) >>> 0;
}

/**
 * Computes CRC32 over `[blockFirstId, blockSlots, baseOffset, templateFlags, templateBytes, slotRecords]`.
 * @param {Uint8Array} index
 * @param {number} blockByteStart
 * @param {number} blockFirstId
 * @param {number} blockSlots
 * @returns {number}
 */
function computeGenerationMediaV5BlockCrc(index, blockByteStart, blockFirstId, blockSlots) {
    V4_BLOCK_CRC_META_VIEW.setUint32(0, blockFirstId >>> 0, true);
    V4_BLOCK_CRC_META_VIEW.setUint32(4, blockSlots >>> 0, true);
    let crc = updateGenerationMediaCrc(0xffffffff, V4_BLOCK_CRC_META, 0, 8);
    crc = updateGenerationMediaCrc(crc, index, blockByteStart, blockByteStart + 8);
    crc = updateGenerationMediaCrc(crc, index, blockByteStart + V4_BLOCK_HEADER_BYTES, blockByteStart + V5_BLOCK_HEADER_BYTES);
    const recordsStart = blockByteStart + V5_BLOCK_HEADER_BYTES;
    crc = updateGenerationMediaCrc(crc, index, recordsStart, recordsStart + (blockSlots * V4_ROW_BYTES));
    return (~crc) >>> 0;
}

/** Media data and its fixed-width path index are immutable after publication. */
export class DictionaryGenerationMediaStore {
    constructor() {
        /** @type {Map<string, {descriptorKey: string, promise: Promise<File>}>} */
        this._files = new Map();
        /** @type {Map<string, {file: File, promise: Promise<Uint8Array>}>} */
        this._v3Indexes = new Map();
        /** @type {Promise<import('./term-record-import-index-worker-client.js').ImportIndexWorkerClient|null>|null} */
        this._prewarmedWorkerClientPromise = null;
        /** @type {FileSystemDirectoryHandle|null} */
        this._cachedDirectory = null;
        /** @type {Promise<FileSystemDirectoryHandle|null>|null} */
        this._cachedDirectoryPromise = null;
    }

    /**
     * Prewarms the dedicated OPFS I/O worker client while media validation is
     * still running so staging avoids cold worker startup overhead.
     */
    prewarmImportWorker() {
        if (this._prewarmedWorkerClientPromise !== null) { return; }
        if (typeof Worker !== 'function' || typeof FileSystemFileHandle !== 'function') { return; }
        this._prewarmedWorkerClientPromise = createImportIndexWorkerClient().catch(() => null);
    }

    /** @returns {boolean} */
    static supportsWrite() {
        return typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function' &&
        typeof FileSystemFileHandle !== 'undefined' && typeof FileSystemFileHandle.prototype.createWritable === 'function';
    }

    /**
     * @param {string} generationId
     * @param {Blob} blob
     * @param {GenerationMediaIndex} plan
     */
    async write(generationId, blob, {descriptor, index}) {
        if (
            !GENERATION_ID.test(generationId) ||
            !isGenerationMediaDescriptor(descriptor) ||
            blob.size !== descriptor.dataBytes ||
            index.byteLength !== getGenerationMediaIndexBytes(descriptor)
        ) {
            throw new Error('Invalid generation media publication');
        }
        const descriptorKey = encodeGenerationMediaDescriptor(descriptor);
        const header = createHeader(generationId, descriptorKey);
        const packed = new Blob([header, index, blob]);
        const directory = await this._getDirectory(true);
        if (directory === null) { throw new Error('Dictionary media requires OPFS'); }
        const handle = await directory.getFileHandle(generationId + '.bin', {create: true});
        const writable = await handle.createWritable();
        try {
            // Keep the original source span as a Blob. Copy it through OPFS
            // without first allocating an archive-sized JS ArrayBuffer.
            await writable.write(packed);
            await writable.close();
        } catch (error) {
            try {
                await writable.abort(error);
            } catch (abortError) {
                throw new AggregateError([error, abortError], 'Generation media write and abort failed');
            }
            throw error;
        }
        this._invalidateSnapshot(generationId);
        await this._validateFile(await handle.getFile(), generationId, descriptor, descriptorKey);
    }

    /**
     * Settle the selection gate even when the source pipeline never picks an
     * index. The database owns cancellation, joining, and unlinking this file.
     * @param {string} generationId
     * @param {Blob} blob
     * @param {GenerationMediaIndex} plan
     * @returns {StagedGenerationMediaWrite}
     * @throws {Error} If the initial payload layout does not match the descriptor.
     */
    stage(generationId, blob, {descriptor, index}) {
        if (
            !GENERATION_ID.test(generationId) || !isGenerationMediaDescriptor(descriptor) ||
            blob.size !== descriptor.dataBytes || index.byteLength !== getGenerationMediaIndexBytes(descriptor)
        ) {
            throw new Error('Invalid generation media staging geometry');
        }
        const geometry = {...descriptor};
        const expectedIndexBytes = getGenerationMediaIndexBytes(geometry);
        const payloadOffset = HEADER_BYTES + expectedIndexBytes;
        const selection = /** @type {import('core').DeferredPromiseDetails<GenerationMediaPrefix|null>} */ (deferPromise());
        let cancelled = false;
        let selected = false;
        // The caller can register the operation under its journal before any
        // OPFS request starts.
        const promise = Promise.resolve().then(async () => await this._writeStaged(generationId, blob, payloadOffset, selection.promise, () => cancelled));
        const select = (/** @type {GenerationMediaIndex} */ plan) => {
            if (selected || cancelled) { throw new Error('Generation media staging is already settled'); }
            const next = plan.descriptor;
            if (
                !isGenerationMediaDescriptor(next) ||
                !isMatchingGenerationMediaGeometry(geometry, next) ||
                next.dataBytes !== geometry.dataBytes ||
                plan.index.byteLength !== expectedIndexBytes
            ) {
                throw new Error('Selected index does not match staged generation media geometry');
            }
            const descriptorKey = encodeGenerationMediaDescriptor(next);
            const header = createHeader(generationId, descriptorKey);
            const prefixBytes = new Uint8Array(header.byteLength + plan.index.byteLength);
            prefixBytes.set(header, 0);
            prefixBytes.set(plan.index, header.byteLength);
            selected = true;
            selection.resolve({descriptor: {...next}, descriptorKey, prefixBytes});
            return descriptorKey;
        };
        return {
            promise,
            select,
            cancel: () => {
                cancelled = true;
                selection.resolve(null);
            },
        };
    }

    /**
     * Stage consecutive source spans before their bytes have been validated.
     * The generation remains journal-owned and unpublished until select() is
     * called with the completed, CRC-checked index. Full-buffer `ArrayBuffer`-backed
     * `Uint8Array` inputs passed to `appendRange()` may be transferred when the
     * dedicated I/O worker writer is active.
     * @param {string} generationId
     * @param {GenerationMediaGeometry} requestedGeometry
     * @returns {{promise: Promise<void>, appendRange: (offset: number, data: Blob|Uint8Array, expectedTotalBytes?: number) => Promise<void>, acquireDirectWritePort: () => ({port: MessagePort, payloadOffset: number, maxDataBytes: number}|null), recordDirectRange: (offset: number, size: number, expectedTotalBytes?: number) => void, select: (plan: GenerationMediaIndex) => string, cancel: () => void, getTimings: () => Record<string, number>}}
     * @throws {Error} If the staging geometry is invalid.
     */
    stageRanges(generationId, requestedGeometry) {
        const geometry = {...requestedGeometry};
        if (!GENERATION_ID.test(generationId) || !isGenerationMediaGeometry(geometry)) {
            throw new Error('Invalid generation media range staging geometry');
        }
        const expectedIndexBytes = getGenerationMediaIndexBytes(geometry);
        const maxDataBytes = getGenerationMediaMaxDataBytes(geometry);
        const payloadOffset = HEADER_BYTES + expectedIndexBytes;
        const selection = /** @type {import('core').DeferredPromiseDetails<GenerationMediaPrefix|null>} */ (deferPromise());
        let cancelled = false;
        let selected = false;
        let expectedOffset = 0;
        let preallocatedTotalBytes = 0;
        /** @type {Array<{start: number, end: number}>} */
        const writtenRanges = [];
        const metrics = {setupMs: 0, payloadWriteMs: 0, indexWriteMs: 0, closeMs: 0, fileSnapshotMs: 0, headerValidationMs: 0, totalMs: 0};
        const startedAt = safePerformance.now();
        let writable = /** @type {FileSystemWritableFileStream|null} */ (null);
        let syncAccess = /** @type {FileSystemSyncAccessHandle|null} */ (null);
        let workerClient = /** @type {import('./term-record-import-index-worker-client.js').ImportIndexWorkerClient|null} */ (null);
        let workerWriter = /** @type {import('./term-record-import-index-worker-client.js').WorkerImportIndexWriter|null} */ (null);
        let workerTruncatedSize = 0;
        let closed = false;
        let directPortAcquired = false;
        let directPortForWorker = /** @type {MessagePort|null} */ (null);
        let directWriteAttachedToWorker = false;
        let directWriteCount = 0;
        let fallbackDirectReceived = 0;
        let fallbackDirectEnded = false;
        let fallbackDirectError = /** @type {Error|null} */ (null);
        let wakeFallbackDirect = /** @type {(() => void)|null} */ (null);
        const closeUnboundDirectPort = () => {
            if (directPortForWorker === null) { return; }
            const port = directPortForWorker;
            directPortForWorker = null;
            port.onmessage = null;
            try { port.close(); } catch (_) { /* ignore */ }
        };
        const abortWriter = async (/** @type {unknown} */ reason) => {
            cancelled = true;
            closeUnboundDirectPort();
            fallbackDirectEnded = true;
            wakeFallbackDirect?.();
            if (closed) { return; }
            if (workerWriter !== null) {
                closed = true;
                const writer = workerWriter;
                const client = workerClient;
                workerWriter = null;
                workerClient = null;
                try {
                    await writer.abort();
                } finally {
                    client?.dispose();
                }
                return;
            }
            if (workerClient !== null) {
                workerClient.dispose();
                workerClient = null;
            }
            if (syncAccess !== null) {
                closed = true;
                try { syncAccess.truncate(0); } catch (_) { /* Rollback unlinks this unpublished file. */ }
                syncAccess.close();
                return;
            }
            if (writable !== null) {
                closed = true;
                await (typeof reason === 'undefined' ? writable.abort() : writable.abort(reason));
            }
        };
        let setupDone = false;
        /** @type {{handle: FileSystemFileHandle|null}} */
        const openedHandleState = {handle: null};
        let workerCursor = 0;
        const setupPromise = Promise.resolve().then(async () => {
            if (cancelled) { return; }
            const canTryWorker = typeof Worker === 'function' && typeof FileSystemFileHandle === 'function';
            const prewarmedClientPromise = this._prewarmedWorkerClientPromise;
            this._prewarmedWorkerClientPromise = null;
            const clientPromise = prewarmedClientPromise !== null ?
                prewarmedClientPromise :
                (canTryWorker ? createImportIndexWorkerClient() : Promise.resolve(null));
            let handle;
            try {
                const directory = await this._getDirectory(true);
                if (cancelled) {
                    (await clientPromise)?.dispose();
                    return;
                }
                if (directory === null) {
                    throw new Error('Dictionary media requires OPFS');
                }
                handle = await directory.getFileHandle(generationId + '.bin', {create: true});
                openedHandleState.handle = handle;
            } catch (error) {
                (await clientPromise)?.dispose();
                throw error;
            }
            if (cancelled) {
                (await clientPromise)?.dispose();
                return;
            }
            const client = await clientPromise;
            if (cancelled) {
                client?.dispose();
                return;
            }
            if (
                client !== null &&
                handle instanceof FileSystemFileHandle &&
                typeof handle.createSyncAccessHandle === 'function'
            ) {
                workerClient = client;
                const opened = await client.open(handle, MEDIA_WORKER_PERIODIC_FLUSH_BYTES, MEDIA_WORKER_MAX_WRITE_BYTES);
                if (opened !== null) {
                    if (cancelled) {
                        closed = true;
                        workerClient = null;
                        try {
                            await opened.abort();
                        } finally {
                            client.dispose();
                        }
                        return;
                    }
                    workerWriter = opened;
                    setupDone = true;
                    bindDirectPortToWorker();
                    metrics.setupMs = safePerformance.now() - startedAt;
                    return;
                }
                workerClient = null;
                client.dispose();
            } else {
                client?.dispose();
            }
            if (cancelled) { return; }
            if (typeof handle.createSyncAccessHandle === 'function') {
                try {
                    syncAccess = await handle.createSyncAccessHandle();
                } catch (error) {
                    if (!(error instanceof Error) || error.name !== 'NotSupportedError') { throw error; }
                }
                if (cancelled && syncAccess !== null) {
                    const opened = syncAccess;
                    syncAccess = null;
                    closed = true;
                    opened.close();
                    return;
                }
            }
            if (cancelled) { return; }
            if (syncAccess === null) {
                const opened = await handle.createWritable();
                if (cancelled) {
                    closed = true;
                    await opened.abort().catch(() => {});
                    return;
                }
                writable = opened;
            }
            setupDone = true;
            bindDirectPortFallback();
            metrics.setupMs = safePerformance.now() - startedAt;
        });
        // Setup starts before callers know whether range staging is usable. Keep
        // a failed setup handled even if every attempted append is rejected
        // before it can join the write chain.
        setupPromise.catch(() => {});
        let dispatchChain = setupPromise;
        let writeChain = setupPromise;
        let pendingQueuedDispatches = 0;
        /**
         * Joins two write-chain promises without fail-fast short-circuiting so
         * cancellation/abort always waits for every in-flight range write.
         * @param {Promise<void>} previous
         * @param {Promise<void>} next
         * @returns {Promise<void>}
         */
        const joinWriteChain = (previous, next) => Promise.allSettled([previous, next]).then((results) => {
            for (const result of results) {
                if (result.status === 'rejected') { throw result.reason; }
            }
        });
        /**
         * Transfers the direct-write MessagePort to the OPFS I/O worker once open.
         */
        function bindDirectPortToWorker() {
            if (!setupDone || workerWriter === null || directPortForWorker === null || cancelled || closed) { return; }
            const port = directPortForWorker;
            directPortForWorker = null;
            directWriteAttachedToWorker = true;
            const attached = workerWriter.attachDirectWritePort(port, payloadOffset, payloadOffset + maxDataBytes);
            void attached.catch(() => {});
            const previousChain = writeChain;
            writeChain = joinWriteChain(previousChain, attached);
            void writeChain.catch(() => {});
        }
        /**
         * Fallback receiver when SyncAccessHandle worker is unavailable (e.g.
         * WritableFileStream or test doubles). Writes stay ordered on writeChain.
         */
        function bindDirectPortFallback() {
            if (!setupDone || workerWriter !== null || directPortForWorker === null || cancelled || closed) { return; }
            const port = directPortForWorker;
            port.onmessage = (event) => {
                const raw = /** @type {unknown} */ (event.data);
                if (raw === null || typeof raw !== 'object') {
                    fallbackDirectError ??= new TypeError('Invalid direct generation media write message');
                    wakeFallbackDirect?.();
                    return;
                }
                const msgType = /** @type {unknown} */ (Reflect.get(raw, 'type'));
                if (msgType === 'direct-write-end') {
                    fallbackDirectEnded = true;
                    closeUnboundDirectPort();
                    wakeFallbackDirect?.();
                    return;
                }
                if (msgType !== 'writeAt') { return; }
                const absOffset = /** @type {unknown} */ (Reflect.get(raw, 'offset'));
                const chunk = /** @type {unknown} */ (Reflect.get(raw, 'chunk'));
                const rawMinSize = /** @type {unknown} */ (Reflect.get(raw, 'minSize'));
                const minSize = typeof rawMinSize === 'number' ? rawMinSize : 0;
                const maxEnd = payloadOffset + maxDataBytes;
                if (
                    typeof absOffset !== 'number' || !Number.isSafeInteger(absOffset) || absOffset < payloadOffset ||
                    !(chunk instanceof Uint8Array) || chunk.byteLength <= 0 || absOffset + chunk.byteLength > maxEnd ||
                    !Number.isSafeInteger(minSize) || (minSize !== 0 && (minSize < payloadOffset || minSize > maxEnd))
                ) {
                    fallbackDirectError ??= new RangeError('Invalid direct generation media write range');
                    wakeFallbackDirect?.();
                    return;
                }
                ++fallbackDirectReceived;
                ++pendingQueuedDispatches;
                const queued = dispatchChain.then(async () => {
                    try {
                        if (cancelled || closed) { return; }
                        if (syncAccess !== null) {
                            const start = safePerformance.now();
                            const desiredEnd = Math.max(absOffset + chunk.byteLength, minSize, payloadOffset + preallocatedTotalBytes);
                            if (syncAccess.getSize() < desiredEnd) {
                                syncAccess.truncate(desiredEnd);
                            }
                            writeAllSync(syncAccess, chunk, absOffset);
                            metrics.payloadWriteMs += safePerformance.now() - start;
                            return;
                        }
                        if (writable === null) { throw new Error('Generation media range writer is unavailable'); }
                        const start = safePerformance.now();
                        await writable.write({type: 'write', position: absOffset, data: chunk});
                        metrics.payloadWriteMs += safePerformance.now() - start;
                    } catch (error) {
                        fallbackDirectError ??= error instanceof Error ? error : new Error(String(error));
                        throw error;
                    } finally {
                        --pendingQueuedDispatches;
                    }
                });
                dispatchChain = queued;
                const previousChain = writeChain;
                writeChain = joinWriteChain(previousChain, queued);
                void writeChain.catch(() => {});
                wakeFallbackDirect?.();
            };
            port.start?.();
        }
        /**
         * Validates and merges a byte interval into `writtenRanges`.
         * @param {number} offset
         * @param {number} size
         * @param {number} [expectedTotalBytes]
         * @param {boolean} [allowOutOfOrderDirect=false]
         * @returns {{end: number, allowDisjoint: boolean, payloadComplete: boolean}}
         * @throws {Error} If the source range is invalid or overlaps an existing range.
         */
        const registerWrittenRange = (offset, size, expectedTotalBytes, allowOutOfOrderDirect = false) => {
            const hasExpectedTotal = typeof expectedTotalBytes === 'number' && Number.isSafeInteger(expectedTotalBytes) && expectedTotalBytes > 0 && expectedTotalBytes <= maxDataBytes;
            const allowDisjoint = hasExpectedTotal || allowOutOfOrderDirect;
            if (
                cancelled || selected || !Number.isSafeInteger(offset) || offset < 0 ||
                size <= 0 || offset + size > maxDataBytes ||
                (!allowDisjoint && offset !== expectedOffset) ||
                (hasExpectedTotal && offset + size > expectedTotalBytes)
            ) {
                throw new Error('Invalid generation media source range');
            }
            const end = offset + size;
            let insertAt = writtenRanges.length;
            for (let i = 0; i < writtenRanges.length; ++i) {
                if (end <= writtenRanges[i].start) {
                    insertAt = i;
                    break;
                }
                if (offset < writtenRanges[i].end) {
                    throw new Error('Invalid generation media source range');
                }
            }
            const mergePrev = insertAt > 0 && writtenRanges[insertAt - 1].end === offset;
            const mergeNext = insertAt < writtenRanges.length && writtenRanges[insertAt].start === end;
            if (mergePrev && mergeNext) {
                writtenRanges[insertAt - 1].end = writtenRanges[insertAt].end;
                writtenRanges.splice(insertAt, 1);
            } else if (mergePrev) {
                writtenRanges[insertAt - 1].end = end;
            } else if (mergeNext) {
                writtenRanges[insertAt].start = offset;
            } else {
                writtenRanges.splice(insertAt, 0, {start: offset, end});
            }
            if (!allowDisjoint) {
                expectedOffset = end;
            } else if (hasExpectedTotal && expectedTotalBytes > preallocatedTotalBytes) {
                preallocatedTotalBytes = expectedTotalBytes;
            }
            const payloadComplete = (
                hasExpectedTotal &&
                writtenRanges.length === 1 &&
                writtenRanges[0].start === 0 &&
                writtenRanges[0].end === preallocatedTotalBytes
            );
            return {end, allowDisjoint, payloadComplete};
        };
        /**
         * Dispatches a single Uint8Array range directly onto the active workerWriter FIFO.
         * @param {number} offset
         * @param {number} end
         * @param {Uint8Array} bytes
         * @param {boolean} _payloadComplete
         * @returns {Promise<void>}
         */
        const dispatchWorkerBytes = (offset, end, bytes, _payloadComplete) => {
            const writer = /** @type {import('./term-record-import-index-worker-client.js').WorkerImportIndexWriter} */ (workerWriter);
            const start = safePerformance.now();
            const targetPosition = payloadOffset + offset;
            const truncateTarget = preallocatedTotalBytes > 0 ?
                (payloadOffset + preallocatedTotalBytes) :
                (offset === 0 ? 0 : targetPosition);
            const minSize = truncateTarget > workerTruncatedSize ? truncateTarget : 0;
            if (minSize > 0) {
                workerTruncatedSize = minSize;
            }
            const buffer = bytes.buffer instanceof ArrayBuffer ?
                /** @type {ArrayBuffer & {resizable?: boolean, detached?: boolean}} */ (bytes.buffer) :
                null;
            const owned = (
                buffer !== null &&
                buffer.resizable !== true &&
                buffer.detached !== true &&
                bytes.byteOffset === 0 &&
                bytes.byteLength === buffer.byteLength
            ) ?
                bytes :
                Uint8Array.from(bytes);
            const writePromise = writer.writeOwnedChunksAt(targetPosition, [owned], minSize, false);
            workerCursor = payloadOffset + end;
            if (workerCursor > workerTruncatedSize) {
                workerTruncatedSize = workerCursor;
            }
            void writePromise.catch(() => {});
            const completion = writePromise.then(() => {
                metrics.payloadWriteMs += safePerformance.now() - start;
            });
            void completion.catch(() => {});
            return completion;
        };
        /**
         * @param {number} offset
         * @param {Blob|Uint8Array} data
         * @param {number} [expectedTotalBytes]
         * @returns {Promise<void>}
         * @throws {Error} If this range is invalid or the writer fails.
         */
        const appendRange = (offset, data, expectedTotalBytes) => {
            const isBlob = data instanceof Blob;
            const isBytes = data instanceof Uint8Array && data.buffer instanceof ArrayBuffer && Reflect.get(data.buffer, 'resizable') !== true;
            const size = isBlob ? data.size : (isBytes ? data.byteLength : 0);
            if (!isBlob && !isBytes) {
                return Promise.reject(new Error('Invalid generation media source range'));
            }
            let registered;
            try {
                registered = registerWrittenRange(offset, size, expectedTotalBytes);
            } catch (error) {
                return Promise.reject(error);
            }
            const {end, payloadComplete} = registered;
            if (isBytes && setupDone && workerWriter !== null && pendingQueuedDispatches === 0) {
                const completion = dispatchWorkerBytes(offset, end, data, payloadComplete);
                const previousChain = writeChain;
                writeChain = joinWriteChain(previousChain, completion);
                void writeChain.catch(() => {});
                return completion;
            }
            ++pendingQueuedDispatches;
            if (isBytes) {
                /** @type {Promise<void>|null} */
                let writeCompletion = null;
                const dispatched = dispatchChain.then(async () => {
                    try {
                        if (cancelled || closed) { return; }
                        if (workerWriter !== null) {
                            writeCompletion = dispatchWorkerBytes(offset, end, data, payloadComplete);
                            return;
                        }
                        if (syncAccess !== null) {
                            const start = safePerformance.now();
                            const desiredEnd = payloadOffset + Math.max(end, preallocatedTotalBytes);
                            if (syncAccess.getSize() < desiredEnd) {
                                syncAccess.truncate(desiredEnd);
                            }
                            writeAllSync(syncAccess, data, payloadOffset + offset);
                            metrics.payloadWriteMs += safePerformance.now() - start;
                            return;
                        }
                        if (writable === null) { throw new Error('Generation media range writer is unavailable'); }
                        const start = safePerformance.now();
                        await writable.write({type: 'write', position: payloadOffset + offset, data});
                        metrics.payloadWriteMs += safePerformance.now() - start;
                    } finally {
                        --pendingQueuedDispatches;
                    }
                });
                dispatchChain = dispatched;
                const completion = dispatched.then(() => writeCompletion ?? void 0);
                const previousChain = writeChain;
                writeChain = joinWriteChain(previousChain, completion);
                void writeChain.catch(() => {});
                return completion;
            }
            const queued = dispatchChain.then(async () => {
                try {
                    if (cancelled || closed) { return; }
                    if (workerWriter !== null) {
                        const writer = workerWriter;
                        const start = safePerformance.now();
                        const desiredEnd = payloadOffset + Math.max(end, preallocatedTotalBytes);
                        /** @type {Promise<void>|null} */
                        let truncPromise = null;
                        if (desiredEnd > workerTruncatedSize) {
                            workerTruncatedSize = desiredEnd;
                            truncPromise = writer.truncate(desiredEnd);
                            void truncPromise.catch(() => {});
                        }
                        workerCursor = -1;
                        const completed = await streamBlobSlices(
                            /** @type {Blob} */ (data),
                            () => cancelled || closed || workerWriter !== writer,
                            async (chunk, sliceOffset) => {
                                const seekPromise = writer.seek(payloadOffset + offset + sliceOffset);
                                void seekPromise.catch(() => {});
                                await writer.writeOwnedChunks([chunk], false);
                                await seekPromise;
                            },
                        );
                        if (!completed) { return; }
                        if (truncPromise !== null) { await truncPromise; }
                        if (cancelled || closed || workerWriter !== writer) { return; }
                        metrics.payloadWriteMs += safePerformance.now() - start;
                        return;
                    }
                    if (syncAccess !== null) {
                        const access = syncAccess;
                        const start = safePerformance.now();
                        const desiredEnd = payloadOffset + Math.max(end, preallocatedTotalBytes);
                        if (access.getSize() < desiredEnd) {
                            access.truncate(desiredEnd);
                        }
                        const completed = await streamBlobSlices(
                            /** @type {Blob} */ (data),
                            () => cancelled || closed || syncAccess !== access,
                            (chunk, sliceOffset) => {
                                writeAllSync(access, chunk, payloadOffset + offset + sliceOffset);
                            },
                        );
                        if (!completed) { return; }
                        metrics.payloadWriteMs += safePerformance.now() - start;
                        return;
                    }
                    if (writable === null) { throw new Error('Generation media range writer is unavailable'); }
                    const start = safePerformance.now();
                    await writable.write({type: 'write', position: payloadOffset + offset, data});
                    metrics.payloadWriteMs += safePerformance.now() - start;
                } finally {
                    --pendingQueuedDispatches;
                }
            });
            dispatchChain = queued;
            const previousChain = writeChain;
            writeChain = joinWriteChain(previousChain, queued);
            void writeChain.catch(() => {});
            return queued;
        };
        const promise = (async () => {
            try {
                const selectedPrefix = await selection.promise;
                if (selectedPrefix === null || cancelled) {
                    await writeChain.catch(() => {});
                    throw new DOMException('Generation media range staging cancelled', 'AbortError');
                }
                await writeChain;
                if (cancelled) { throw new DOMException('Generation media range staging cancelled', 'AbortError'); }
                if (directWriteAttachedToWorker && workerWriter !== null) {
                    const drained = await workerWriter.drainDirectWrites(directWriteCount);
                    if (drained.knownSize > workerTruncatedSize) {
                        workerTruncatedSize = drained.knownSize;
                    }
                } else if (directWriteCount > 0) {
                    while (
                        !cancelled &&
                        fallbackDirectError === null &&
                        fallbackDirectReceived < directWriteCount &&
                        !fallbackDirectEnded
                    ) {
                        await new Promise((resolve) => { wakeFallbackDirect = () => resolve(void 0); });
                        wakeFallbackDirect = null;
                    }
                    closeUnboundDirectPort();
                    if (cancelled) { throw new DOMException('Generation media range staging cancelled', 'AbortError'); }
                    if (fallbackDirectError !== null) { throw fallbackDirectError; }
                    if (fallbackDirectReceived < directWriteCount) {
                        throw new Error('Direct generation media write stream ended before all ranges arrived');
                    }
                    await writeChain;
                }
                if (cancelled) { throw new DOMException('Generation media range staging cancelled', 'AbortError'); }
                const coversExactSpan = (
                    writtenRanges.length === 1 &&
                    writtenRanges[0].start === 0 &&
                    writtenRanges[0].end === selectedPrefix.descriptor.dataBytes
                );
                if ((writable === null && syncAccess === null && workerWriter === null) || !coversExactSpan) {
                    throw new Error('Generation media source ranges do not match the validated span');
                }
                if (workerWriter !== null) {
                    const t = safePerformance.now();
                    const prefixBytes = selectedPrefix.prefixBytes;
                    if (cancelled) { throw new DOMException('Generation media range staging cancelled', 'AbortError'); }
                    const finalSize = payloadOffset + selectedPrefix.descriptor.dataBytes;
                    const truncateSize = workerTruncatedSize !== finalSize ? finalSize : -1;
                    if (truncateSize >= 0) { workerTruncatedSize = finalSize; }
                    const writer = workerWriter;
                    const client = workerClient;
                    workerWriter = null;
                    workerClient = null;
                    closed = true;
                    try {
                        await writer.finalizeWithOwnedHeader(prefixBytes, truncateSize);
                    } finally {
                        client?.dispose();
                    }
                    metrics.indexWriteMs = safePerformance.now() - t;
                    metrics.closeMs = 0;
                } else if (syncAccess !== null) {
                    let t = safePerformance.now();
                    const prefixBytes = selectedPrefix.prefixBytes;
                    if (cancelled) { throw new DOMException('Generation media range staging cancelled', 'AbortError'); }
                    syncAccess.truncate(payloadOffset + selectedPrefix.descriptor.dataBytes);
                    writeAllSync(syncAccess, prefixBytes, 0);
                    metrics.indexWriteMs = safePerformance.now() - t;
                    t = safePerformance.now();
                    syncAccess.flush();
                    syncAccess.close();
                    metrics.closeMs = safePerformance.now() - t;
                    closed = true;
                } else if (writable !== null) {
                    let t = safePerformance.now();
                    if (cancelled) { throw new DOMException('Generation media range staging cancelled', 'AbortError'); }
                    await writable.truncate(payloadOffset + selectedPrefix.descriptor.dataBytes);
                    if (cancelled) { throw new DOMException('Generation media range staging cancelled', 'AbortError'); }
                    await writable.write({type: 'write', position: 0, data: new Blob([selectedPrefix.prefixBytes])});
                    if (cancelled) { throw new DOMException('Generation media range staging cancelled', 'AbortError'); }
                    metrics.indexWriteMs = safePerformance.now() - t;
                    t = safePerformance.now();
                    await writable.close();
                    metrics.closeMs = safePerformance.now() - t;
                    closed = true;
                }
                // Register the pending validation now. A later clear or removal
                // must win even if this File takes longer to validate.
                const {descriptor, descriptorKey} = selectedPrefix;
                const snapshot = Promise.resolve().then(() => this._openFile(generationId, descriptor, descriptorKey, openedHandleState.handle, metrics));
                await this._cacheSnapshot(generationId, descriptorKey, snapshot);
                metrics.totalMs = safePerformance.now() - startedAt;
            } catch (error) {
                if ((writable !== null || syncAccess !== null || workerWriter !== null || workerClient !== null) && !closed) {
                    try {
                        await abortWriter(error);
                    } catch (abortError) {
                        if (abortError === error) { throw error; }
                        if (abortError instanceof AggregateError && abortError.errors.includes(error)) {
                            throw abortError;
                        }
                        throw new AggregateError([error, abortError], 'Generation media range write and abort failed');
                    }
                }
                throw error;
            } finally {
                if ((writable !== null || syncAccess !== null || workerWriter !== null || workerClient !== null) && !closed) {
                    await abortWriter(void 0);
                }
            }
        })();
        void promise.catch(() => {});
        /**
         * @param {GenerationMediaIndex} plan
         * @returns {string}
         * @throws {Error} If the selected plan does not match the staged geometry.
         */
        const select = (plan) => {
            if (selected || cancelled) { throw new Error('Generation media range staging is already settled'); }
            const next = plan.descriptor;
            if (
                !isGenerationMediaDescriptor(next) ||
                !isMatchingGenerationMediaGeometry(geometry, next) ||
                plan.index.byteLength !== expectedIndexBytes
            ) {
                throw new Error('Validated generation media index does not match staged geometry');
            }
            const descriptorKey = encodeGenerationMediaDescriptor(next);
            const header = createHeader(generationId, descriptorKey);
            const prefixBytes = new Uint8Array(header.byteLength + plan.index.byteLength);
            prefixBytes.set(header, 0);
            prefixBytes.set(plan.index, header.byteLength);
            selected = true;
            selection.resolve({descriptor: {...next}, descriptorKey, prefixBytes});
            return descriptorKey;
        };
        /**
         * Creates a MessageChannel pair so validated Uint8Array media ranges can
         * transfer directly from the preparation worker to the OPFS I/O worker.
         * @returns {{port: MessagePort, payloadOffset: number, maxDataBytes: number}|null}
         */
        const acquireDirectWritePort = () => {
            if (directPortAcquired || cancelled || selected || typeof MessageChannel !== 'function') { return null; }
            directPortAcquired = true;
            const channel = new MessageChannel();
            directPortForWorker = channel.port1;
            if (setupDone && !cancelled && !closed) {
                if (workerWriter !== null) {
                    bindDirectPortToWorker();
                } else {
                    bindDirectPortFallback();
                }
            }
            return {port: channel.port2, payloadOffset, maxDataBytes};
        };
        /**
         * Records metadata for a validated range delivered over the direct write port.
         * @param {number} offset
         * @param {number} size
         * @param {number} [expectedTotalBytes]
         */
        const recordDirectRange = (offset, size, expectedTotalBytes) => {
            registerWrittenRange(offset, size, expectedTotalBytes, geometry.version === 5);
            ++directWriteCount;
        };
        return {
            promise,
            appendRange,
            acquireDirectWritePort,
            recordDirectRange,
            select,
            getTimings: () => ({...metrics}),
            cancel: () => {
                cancelled = true;
                closeUnboundDirectPort();
                fallbackDirectEnded = true;
                wakeFallbackDirect?.();
                selection.resolve(null);
            },
        };
    }

    /**
     * Use one writable and write the source span once. Keeping the writable
     * open lets the checked index patch avoid copying the large temporary file.
     * @param {string} generationId
     * @param {Blob} blob
     * @param {number} payloadOffset
     * @param {Promise<GenerationMediaPrefix|null>} selection
     * @param {() => boolean} isCancelled
     */
    async _writeStaged(generationId, blob, payloadOffset, selection, isCancelled) {
        if (isCancelled()) { return; }
        const directory = await this._getDirectory(true);
        if (isCancelled()) { return; }
        if (directory === null) { throw new Error('Dictionary media requires OPFS'); }
        const handle = await directory.getFileHandle(generationId + '.bin', {create: true});
        if (isCancelled()) { return; }
        const writable = await handle.createWritable();
        let closed = false;
        try {
            if (isCancelled()) { return; }
            await writable.write({type: 'write', position: payloadOffset, data: blob});
            if (isCancelled()) { return; }
            const selected = await selection;
            if (selected === null || isCancelled()) { return; }
            await writable.write({type: 'write', position: 0, data: new Blob([selected.prefixBytes])});
            if (isCancelled()) { return; }
            await writable.close();
            closed = true;
            this._invalidateSnapshot(generationId);
            await this._validateFile(await handle.getFile(), generationId, selected.descriptor, selected.descriptorKey);
        } catch (error) {
            if (!closed) {
                closed = true;
                try {
                    await writable.abort(error);
                } catch (abortError) {
                    throw new AggregateError([error, abortError], 'Staged generation media write and abort failed');
                }
            }
            throw error;
        } finally {
            if (!closed) { await writable.abort(); }
        }
    }

    /**
     * @param {string} generationId
     * @param {GenerationMediaDescriptor} descriptor
     * @param {string} path
     * @returns {Promise<{content: ArrayBuffer, method: 0|8, outputLength: number, signature: number}|null>}
     */
    async read(generationId, descriptor, path) {
        if (!GENERATION_ID.test(generationId)) { return null; }
        if (descriptor.version === 3) {
            if (typeof path !== 'string' || path.length === 0 || path.length > MAX_V3_PATH_BYTES || !isPrintableAscii(path)) {
                return null;
            }
            const filePromise = this._getFile(generationId, descriptor);
            try {
                const file = await filePromise;
                const index = await this._getV3Index(generationId, descriptor, file, filePromise);
                const view = new DataView(index.buffer, index.byteOffset, index.byteLength);
                const pathTableStart = descriptor.slotCount * V3_ROW_BYTES;
                const pathTableBytes = descriptor.indexBytes - pathTableStart;
                const slot = findV3PathSlot(index, view, descriptor.slotCount, pathTableStart, pathTableBytes, path, true);
                if (slot === -2) { throw new Error('Generation media path index entry is out of bounds'); }
                if (slot === -3) { throw new Error('Generation media index row identity mismatch'); }
                if (slot === -1) { return null; }
                const row = slot * V3_ROW_BYTES;
                const offset = view.getUint32(row, true);
                const flagsAndLength = view.getUint32(row + 4, true);
                const outputLength = view.getUint32(row + 8, true);
                const signature = view.getUint32(row + 12, true);
                if (offset === 0) {
                    if (flagsAndLength !== 0 || outputLength !== 0 || signature !== 0) {
                        throw new Error('Generation media empty slot has payload metadata');
                    }
                    return null;
                }
                const length = flagsAndLength & ~DEFLATE_FLAG;
                const method = (flagsAndLength & DEFLATE_FLAG) === 0 ? 0 : 8;
                if (!isMediaRange(offset - 1, length, outputLength, method, descriptor.dataBytes)) {
                    throw new Error('Generation media index points outside its data');
                }
                const start = HEADER_BYTES + descriptor.indexBytes + offset - 1;
                const content = await file.slice(start, start + length).arrayBuffer();
                if (content.byteLength !== length) { throw new Error('Generation media payload length mismatch'); }
                return {content, method, outputLength, signature};
            } catch (error) {
                if (this._files.get(generationId)?.promise === filePromise) { this._invalidateSnapshot(generationId); }
                throw error;
            }
        }
        if (descriptor.version === 4) {
            const id = getPathId(path, descriptor.prefix, descriptor.suffix);
            if (id === null || id < descriptor.firstId || id >= descriptor.firstId + descriptor.slotCount) { return null; }
            const filePromise = this._getFile(generationId, descriptor);
            try {
                const file = await filePromise;
                const slot = id - descriptor.firstId;
                const blockIndex = slot >>> 6;
                const localSlot = slot & 63;
                const blockFirstId = descriptor.firstId + (blockIndex * V4_SLOTS_PER_BLOCK);
                const blockSlots = Math.min(V4_SLOTS_PER_BLOCK, descriptor.slotCount - (blockIndex * V4_SLOTS_PER_BLOCK));
                const blockFileStart = HEADER_BYTES + (blockIndex * V4_BLOCK_STRIDE_BYTES);
                const blockByteLen = V4_BLOCK_HEADER_BYTES + (blockSlots * V4_ROW_BYTES);
                const blockBuffer = await file.slice(blockFileStart, blockFileStart + blockByteLen).arrayBuffer();
                if (blockBuffer.byteLength !== blockByteLen) { throw new Error('Generation media v4 block length mismatch'); }
                const blockBytes = new Uint8Array(blockBuffer);
                const blockView = new DataView(blockBuffer);
                if (
                    blockView.getUint32(4, true) !== 0 ||
                    blockView.getUint32(8, true) !== computeGenerationMediaV4BlockCrc(blockBytes, 0, blockFirstId, blockSlots)
                ) {
                    throw new Error('Generation media v4 block checksum mismatch');
                }
                let offset = blockView.getUint32(0, true);
                for (let k = 0; k < localSlot; ++k) {
                    offset += blockView.getUint16(V4_BLOCK_HEADER_BYTES + (k * V4_ROW_BYTES), true) & V4_LENGTH_MASK;
                }
                const targetRow = V4_BLOCK_HEADER_BYTES + (localSlot * V4_ROW_BYTES);
                const modeAndLen = blockView.getUint16(targetRow, true);
                const signature = blockView.getUint32(targetRow + 2, true);
                const mode = modeAndLen >>> 14;
                const storedLen = modeAndLen & V4_LENGTH_MASK;
                if (storedLen === 0) {
                    if (mode !== V4_MODE_RAW || signature !== 0) {
                        throw new Error('Generation media empty slot has payload metadata');
                    }
                    return null;
                }
                if (mode === V4_MODE_DROPPED) { return null; }
                if (!Number.isSafeInteger(offset) || offset < 0 || offset + storedLen > descriptor.dataBytes) {
                    throw new Error('Generation media index points outside its data');
                }
                const indexBytes = getGenerationMediaV4IndexBytes(descriptor.slotCount);
                const payloadStart = HEADER_BYTES + indexBytes + offset;
                const content = await file.slice(payloadStart, payloadStart + storedLen).arrayBuffer();
                if (content.byteLength !== storedLen) { throw new Error('Generation media payload length mismatch'); }
                if (mode === V4_MODE_RAW) {
                    return {content, method: 0, outputLength: storedLen, signature};
                }
                if (storedLen < 3) {
                    throw new Error('Generation media v4 WebP payload is truncated');
                }
                const pad = mode === V4_MODE_WEBP_VP8_ODD_PAD ? 1 : 0;
                const vp8Len = storedLen + 3;
                const origLen = vp8Len + 20 + pad;
                const out = new Uint8Array(origLen);
                const outView = new DataView(out.buffer);
                const src = new Uint8Array(content);
                outView.setUint32(0, 0x46464952, true); // RIFF
                outView.setUint32(4, origLen - 8, true);
                outView.setUint32(8, 0x50424557, true); // WEBP
                outView.setUint32(12, 0x20385056, true); // VP8 chunk
                outView.setUint32(16, vp8Len, true);
                out[20] = src[0];
                out[21] = src[1];
                out[22] = src[2];
                out[23] = 0x9d;
                out[24] = 0x01;
                out[25] = 0x2a;
                out.set(src.subarray(3), 26);
                return {content: out.buffer, method: 0, outputLength: origLen, signature};
            } catch (error) {
                if (this._files.get(generationId)?.promise === filePromise) { this._files.delete(generationId); }
                throw error;
            }
        }
        if (descriptor.version === 5) {
            const id = getPathId(path, descriptor.prefix, descriptor.suffix);
            if (id === null || id < descriptor.firstId || id >= descriptor.firstId + descriptor.slotCount) { return null; }
            const filePromise = this._getFile(generationId, descriptor);
            try {
                const file = await filePromise;
                const slot = id - descriptor.firstId;
                const blockIndex = slot >>> 6;
                const localSlot = slot & 63;
                const blockFirstId = descriptor.firstId + (blockIndex * V4_SLOTS_PER_BLOCK);
                const blockSlots = Math.min(V4_SLOTS_PER_BLOCK, descriptor.slotCount - (blockIndex * V4_SLOTS_PER_BLOCK));
                const blockFileStart = HEADER_BYTES + (blockIndex * V5_BLOCK_STRIDE_BYTES);
                const blockByteLen = V5_BLOCK_HEADER_BYTES + (blockSlots * V4_ROW_BYTES);
                const blockBuffer = await file.slice(blockFileStart, blockFileStart + blockByteLen).arrayBuffer();
                if (blockBuffer.byteLength !== blockByteLen) { throw new Error('Generation media v5 block length mismatch'); }
                const blockBytes = new Uint8Array(blockBuffer);
                const blockView = new DataView(blockBuffer);
                const templateFlags = blockView.getUint32(4, true);
                if (
                    (templateFlags !== 0 && templateFlags !== V5_TEMPLATE_FLAG_BITPACK) ||
                    blockView.getUint32(8, true) !== computeGenerationMediaV5BlockCrc(blockBytes, 0, blockFirstId, blockSlots)
                ) {
                    throw new Error('Generation media v5 block checksum mismatch');
                }
                const templateStart = V4_BLOCK_HEADER_BYTES;
                const maskStart = templateStart + V5_HEADER_PREFIX_BYTES;
                let packedPrefixBytes = V5_HEADER_PREFIX_BYTES;
                if (templateFlags === 0) {
                    for (let j = 0; j < V5_TEMPLATE_BYTES; ++j) {
                        if (blockBytes[templateStart + j] !== 0) {
                            throw new Error('Generation media v5 unused template bytes are non-zero');
                        }
                    }
                } else {
                    for (let j = 0; j < V5_HEADER_PREFIX_BYTES; ++j) {
                        if ((blockBytes[templateStart + j] & blockBytes[maskStart + j]) !== 0) {
                            throw new Error('Generation media v5 template fixed/variable masks overlap');
                        }
                    }
                    const varBits = countTemplateVarBits(blockBytes, maskStart);
                    packedPrefixBytes = (varBits + 7) >>> 3;
                    if (packedPrefixBytes >= V5_HEADER_PREFIX_BYTES) {
                        throw new Error('Generation media v5 template does not reduce header size');
                    }
                }
                let offset = blockView.getUint32(0, true);
                for (let k = 0; k < localSlot; ++k) {
                    offset += blockView.getUint16(V5_BLOCK_HEADER_BYTES + (k * V4_ROW_BYTES), true) & V4_LENGTH_MASK;
                }
                const targetRow = V5_BLOCK_HEADER_BYTES + (localSlot * V4_ROW_BYTES);
                const modeAndLen = blockView.getUint16(targetRow, true);
                const signature = blockView.getUint32(targetRow + 2, true);
                const mode = modeAndLen >>> 14;
                const storedLen = modeAndLen & V4_LENGTH_MASK;
                if (storedLen === 0) {
                    if (mode !== V4_MODE_RAW || signature !== 0) {
                        throw new Error('Generation media empty slot has payload metadata');
                    }
                    return null;
                }
                if (mode === V4_MODE_DROPPED) { return null; }
                if (!Number.isSafeInteger(offset) || offset < 0 || offset + storedLen > descriptor.dataBytes) {
                    throw new Error('Generation media index points outside its data');
                }
                const indexBytes = getGenerationMediaV5IndexBytes(descriptor.slotCount);
                const payloadStart = HEADER_BYTES + indexBytes + offset;
                const content = await file.slice(payloadStart, payloadStart + storedLen).arrayBuffer();
                if (content.byteLength !== storedLen) { throw new Error('Generation media payload length mismatch'); }
                if (mode === V4_MODE_RAW) {
                    return {content, method: 0, outputLength: storedLen, signature};
                }
                const src = new Uint8Array(content);
                const pad = mode === V4_MODE_WEBP_VP8_ODD_PAD ? 1 : 0;
                if (templateFlags === 0) {
                    if (storedLen < 3) {
                        throw new Error('Generation media v5 WebP payload is truncated');
                    }
                    const vp8Len = storedLen + 3;
                    const origLen = vp8Len + 20 + pad;
                    const out = new Uint8Array(origLen);
                    const outView = new DataView(out.buffer);
                    outView.setUint32(0, 0x46464952, true); // RIFF
                    outView.setUint32(4, origLen - 8, true);
                    outView.setUint32(8, 0x50424557, true); // WEBP
                    outView.setUint32(12, 0x20385056, true); // VP8 chunk
                    outView.setUint32(16, vp8Len, true);
                    out[20] = src[0];
                    out[21] = src[1];
                    out[22] = src[2];
                    out[23] = 0x9d;
                    out[24] = 0x01;
                    out[25] = 0x2a;
                    out.set(src.subarray(3), 26);
                    return {content: out.buffer, method: 0, outputLength: origLen, signature};
                }
                if (storedLen < packedPrefixBytes + 1) {
                    throw new Error('Generation media v5 templated WebP payload is truncated');
                }
                const v4Len = storedLen - packedPrefixBytes + V5_HEADER_PREFIX_BYTES;
                const vp8Len = v4Len + 3;
                const origLen = vp8Len + 20 + pad;
                const out = new Uint8Array(origLen);
                const outView = new DataView(out.buffer);
                outView.setUint32(0, 0x46464952, true); // RIFF
                outView.setUint32(4, origLen - 8, true);
                outView.setUint32(8, 0x50424557, true); // WEBP
                outView.setUint32(12, 0x20385056, true); // VP8 chunk
                outView.setUint32(16, vp8Len, true);
                out[23] = 0x9d;
                out[24] = 0x01;
                out[25] = 0x2a;
                let inBit = 0;
                for (let j = 0; j < V5_HEADER_PREFIX_BYTES; ++j) {
                    let val = blockBytes[templateStart + j];
                    let mask = blockBytes[maskStart + j];
                    while (mask !== 0) {
                        const lsb = mask & -mask;
                        if (((src[inBit >>> 3] >>> (inBit & 7)) & 1) !== 0) {
                            val |= lsb;
                        }
                        ++inBit;
                        mask ^= lsb;
                    }
                    out[j < 3 ? 20 + j : 23 + j] = val;
                }
                out.set(src.subarray(packedPrefixBytes), 47);
                return {content: out.buffer, method: 0, outputLength: origLen, signature};
            } catch (error) {
                if (this._files.get(generationId)?.promise === filePromise) { this._files.delete(generationId); }
                throw error;
            }
        }
        const id = getPathId(path, descriptor.prefix, descriptor.suffix);
        if (id === null || id < descriptor.firstId || id >= descriptor.firstId + descriptor.slotCount) { return null; }
        const filePromise = this._getFile(generationId, descriptor);
        try {
            const file = await filePromise;
            const indexBytes = descriptor.slotCount * ROW_BYTES;
            const rowStart = HEADER_BYTES + (id - descriptor.firstId) * ROW_BYTES;
            const rowBytes = await file.slice(rowStart, rowStart + ROW_BYTES).arrayBuffer();
            if (rowBytes.byteLength !== ROW_BYTES) { throw new Error('Generation media index row length mismatch'); }
            const row = new DataView(rowBytes);
            if (
                row.getUint32(ROW_ID_OFFSET, true) !== id ||
                row.getUint32(ROW_CRC_OFFSET, true) !== computeGenerationMediaCrc(new Uint8Array(rowBytes), 0, ROW_CRC_OFFSET)
            ) {
                throw new Error('Generation media index row identity mismatch');
            }
            const offset = row.getUint32(0, true);
            const flagsAndLength = row.getUint32(4, true);
            const outputLength = row.getUint32(8, true);
            const signature = row.getUint32(12, true);
            if (offset === 0) {
                if (flagsAndLength !== 0 || outputLength !== 0 || signature !== 0) {
                    throw new Error('Generation media empty slot has payload metadata');
                }
                return null;
            }
            const length = flagsAndLength & ~DEFLATE_FLAG;
            const method = (flagsAndLength & DEFLATE_FLAG) === 0 ? 0 : 8;
            if (!isMediaRange(offset - 1, length, outputLength, method, descriptor.dataBytes)) {
                throw new Error('Generation media index points outside its data');
            }
            const start = HEADER_BYTES + indexBytes + offset - 1;
            const content = await file.slice(start, start + length).arrayBuffer();
            if (content.byteLength !== length) { throw new Error('Generation media payload length mismatch'); }
            return {content, method, outputLength, signature};
        } catch (error) {
            // A File snapshot can become unreadable even when the directory
            // and generation are intact. Allow a later request to reopen it.
            if (this._files.get(generationId)?.promise === filePromise) { this._files.delete(generationId); }
            throw error;
        }
    }

    /**
     * @param {string} generationId
     * @param {import('dictionary-importer').GenerationMediaV3Descriptor} descriptor
     * @param {File} file
     * @param {Promise<File>} filePromise
     * @returns {Promise<Uint8Array>}
     */
    _getV3Index(generationId, descriptor, file, filePromise) {
        // Equal descriptor dimensions do not imply equal path tables.
        const previous = this._v3Indexes.get(generationId);
        if (previous?.file === file) { return previous.promise; }
        const promise = file.slice(HEADER_BYTES, HEADER_BYTES + descriptor.indexBytes).arrayBuffer().then((buffer) => {
            if (buffer.byteLength !== descriptor.indexBytes) {
                throw new Error('Generation media path index length mismatch');
            }
            return new Uint8Array(buffer);
        });
        // Reads already in flight may finish after invalidation, but must
        // never install their old index in the replacement snapshot.
        if (this._files.get(generationId)?.promise !== filePromise) { return promise; }
        const entry = {file, promise};
        if (this._v3Indexes.size >= 8) { this._v3Indexes.clear(); }
        this._v3Indexes.set(generationId, entry);
        void promise.catch(() => {
            if (this._v3Indexes.get(generationId) === entry) { this._v3Indexes.delete(generationId); }
        });
        return promise;
    }

    /**
     * Inspect only the small header. The first lookup can reuse this already
     * validated immutable File without reading the whole index.
     * @param {string} generationId
     * @param {GenerationMediaDescriptor} descriptor
     */
    async inspect(generationId, descriptor) {
        await this._getFile(generationId, descriptor);
    }

    /**
     *
     */
    clearReadSnapshots() {
        this._files.clear();
        this._v3Indexes.clear();
    }

    /**
     * @param {string} generationId
     * @param {GenerationMediaDescriptor} descriptor
     * @returns {Promise<File>}
     */
    _getFile(generationId, descriptor) {
        if (!GENERATION_ID.test(generationId) || !isGenerationMediaDescriptor(descriptor)) {
            return Promise.reject(new Error('Invalid generation media identity'));
        }
        const descriptorKey = encodeGenerationMediaDescriptor(descriptor);
        const previous = this._files.get(generationId);
        if (previous?.descriptorKey === descriptorKey) { return previous.promise; }
        return this._cacheSnapshot(generationId, descriptorKey, this._openFile(generationId, descriptor, descriptorKey));
    }

    /**
     * @param {string} generationId
     * @param {string} descriptorKey
     * @param {Promise<File>} promise
     * @returns {Promise<File>}
     */
    _cacheSnapshot(generationId, descriptorKey, promise) {
        const snapshot = {descriptorKey, promise};
        this._v3Indexes.delete(generationId);
        this._files.set(generationId, snapshot);
        void promise.catch(() => {
            if (this._files.get(generationId) === snapshot) { this._files.delete(generationId); }
        });
        return promise;
    }

    /**
     * @param {string} generationId
     * @param {GenerationMediaDescriptor} descriptor
     * @param {string} descriptorKey
     * @param {FileSystemFileHandle|null} [handle]
     * @param {{fileSnapshotMs: number, headerValidationMs: number}} [metrics]
     * @returns {Promise<File>}
     */
    async _openFile(generationId, descriptor, descriptorKey, handle = null, metrics) {
        if (handle === null) {
            const directory = await this._getDirectory(false);
            if (directory === null) { throw new Error('Missing generation media directory'); }
            handle = await directory.getFileHandle(generationId + '.bin');
        }
        const start = metrics ? safePerformance.now() : 0;
        const file = await handle.getFile();
        const validationStart = metrics ? safePerformance.now() : 0;
        await this._validateFile(file, generationId, descriptor, descriptorKey);
        if (metrics) {
            metrics.fileSnapshotMs = validationStart - start;
            metrics.headerValidationMs = safePerformance.now() - validationStart;
        }
        return file;
    }

    /**
     * @param {File} file
     * @param {string} generationId
     * @param {GenerationMediaDescriptor} descriptor
     * @param {string} descriptorKey
     */
    async _validateFile(file, generationId, descriptor, descriptorKey) {
        if (file.size !== HEADER_BYTES + getGenerationMediaIndexBytes(descriptor) + descriptor.dataBytes) {
            throw new Error('Generation media file length mismatch');
        }
        const header = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
        const expected = createHeader(generationId, descriptorKey);
        if (header.byteLength !== HEADER_BYTES || expected.some((byte, i) => byte !== header[i])) {
            throw new Error('Generation media file identity mismatch');
        }
    }

    /** @param {string} generationId */
    _invalidateSnapshot(generationId) {
        this._files.delete(generationId);
        this._v3Indexes.delete(generationId);
    }

    /** @param {string} generationId */
    async remove(generationId) {
        if (!GENERATION_ID.test(generationId)) { return; }
        this._invalidateSnapshot(generationId);
        const directory = await this._getDirectory(false);
        if (directory === null) { return; }
        try {
            await directory.removeEntry(generationId + '.bin');
        } catch (error) {
            if (!isNotFound(error)) { throw error; }
        } finally {
            this._invalidateSnapshot(generationId);
        }
    }

    /** @param {Set<string>} referencedGenerations */
    async removeOrphans(referencedGenerations) {
        const directory = await this._getDirectory(false);
        if (directory === null) { return; }
        const entriesMethod = /** @type {unknown} */ (Reflect.get(directory, 'entries'));
        if (typeof entriesMethod !== 'function') { return; }
        const entries = /** @type {() => AsyncIterable<[string, FileSystemHandle]>} */ (entriesMethod).call(directory);
        for await (const [name, entry] of entries) {
            const match = PACK_FILE_PATTERN.exec(name);
            if (
                entry.kind !== 'file' || match === null || !GENERATION_ID.test(match[1]) ||
                referencedGenerations.has(match[1])
            ) {
                continue;
            }
            try {
                await directory.removeEntry(name);
            } catch (error) {
                if (!isNotFound(error)) { throw error; }
            }
            this._invalidateSnapshot(match[1]);
        }
    }

    /**
     *
     */
    async reset() {
        this.clearReadSnapshots();
        if (this._prewarmedWorkerClientPromise !== null) {
            const clientPromise = this._prewarmedWorkerClientPromise;
            this._prewarmedWorkerClientPromise = null;
            try {
                (await clientPromise)?.dispose();
            } catch (_) {
                // Ignore prewarm disposal errors during reset.
            }
        }
        const directory = await this._getDirectory(false);
        this._cachedDirectory = null;
        this._cachedDirectoryPromise = null;
        if (directory === null) { return; }
        const root = await this._getRoot();
        if (root === null) { return; }
        try {
            await root.removeEntry(DIRECTORY, {recursive: true});
        } catch (error) {
            if (!isNotFound(error)) { throw error; }
        } finally {
            this.clearReadSnapshots();
            this._cachedDirectory = null;
            this._cachedDirectoryPromise = null;
        }
    }

    /**
     * @param {boolean} create
     * @returns {Promise<FileSystemDirectoryHandle|null>}
     */
    async _getDirectory(create) {
        if (this._cachedDirectory !== null) {
            return this._cachedDirectory;
        }
        if (this._cachedDirectoryPromise !== null && !create) {
            return await this._cachedDirectoryPromise;
        }
        const promise = this._openDirectory(create);
        this._cachedDirectoryPromise = promise;
        try {
            const handle = await promise;
            if (this._cachedDirectoryPromise === promise) { this._cachedDirectory = handle; }
            return handle;
        } finally {
            if (this._cachedDirectoryPromise === promise) { this._cachedDirectoryPromise = null; }
        }
    }

    /**
     * @param {boolean} create
     * @returns {Promise<FileSystemDirectoryHandle|null>}
     */
    async _openDirectory(create) {
        const root = await this._getRoot();
        if (root === null || typeof root.getDirectoryHandle !== 'function') { return null; }
        try {
            return await root.getDirectoryHandle(DIRECTORY, {create});
        } catch (error) {
            if (!isNotFound(error) || create) { throw error; }
            return null;
        }
    }

    /** @returns {Promise<FileSystemDirectoryHandle|null>} */
    async _getRoot() {
        if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') { return null; }
        return await navigator.storage.getDirectory();
    }
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isNotFound(error) {
    return typeof error === 'object' && error !== null && Reflect.get(error, 'name') === 'NotFoundError';
}
