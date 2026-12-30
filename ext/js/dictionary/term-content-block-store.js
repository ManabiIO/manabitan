/*
 * Copyright (C) 2023-2025  Yomitan Authors
 * Copyright (C) 2016-2022  Yomichan Authors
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
//# allFunctionsCalledOnLoad

import {getLegacyTermContentZstdCodecId} from './term-content-zstd-codec.js';
import {snapshotTermBankExperiments} from './term-bank-experiments.js';
import {reportDiagnostics} from '../core/diagnostics-reporter.js';
import {safePerformance} from '../core/safe-performance.js';
import {
    createRawTermContentColumnarBlockDictName,
    createRawTermContentCompactBlockDictName,
    createRawTermContentInlineBlockDictName,
    createRawTermContentPackedBlockDictName,
    decodeRawTermContentBlockReference,
    decodeRawTermContentCompactBlockReference,
    decodeRawTermContentInlineBlockOffset,
    decodeRawTermContentPackedBlockHeader,
    decodeRawTermContentPackedBlockReferenceWord,
    getRawTermContentBlockCompressionDictName,
    getRawTermContentBlockReferenceBytes,
    isRawTermContentColumnarBlockDictName,
    isRawTermContentInlineBlockDictName,
    isRawTermContentPackedBlockDictName,
    RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES,
    RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES,
    RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX,
    RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE,
    RAW_TERM_CONTENT_INLINE_BLOCK_MAX_BATCH_BLOCKS,
    RAW_TERM_CONTENT_INLINE_BLOCK_MAX_HEADER_SLOT,
    RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES,
    RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET,
    RAW_TERM_CONTENT_PACKED_BLOCK_MAX_GROUP_ENTRIES,
    RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES,
    writeRawTermContentCompactBlockReference,
    writeRawTermContentPackedBlockHeader,
} from './raw-term-content.js';
import {
    TERM_CONTENT_BLOCK_ENVELOPE_BYTES,
    TERM_CONTENT_BLOCK_ENVELOPE_MAGIC,
    wrapCompressedTermContentBlock,
} from './term-content-block-envelope.js';
import {TermContentIntegrityError} from './term-content-opfs-store.js';
import {hashTermEntryContentBytesPair} from './term-entry-content-hash.js';
import * as zstdTermContent from './zstd-term-content.js';
import {beginCompressWrappedTermContentZstdSpansBatch, compressTermContentZstd, compressWrappedTermContentZstdBatch, compressWrappedTermContentZstdBlocks, compressWrappedTermContentZstdSpansBatch, decompressTermContentZstd} from './zstd-term-content.js';
import {planContentSpansIntoSlabs} from './term-content-span-plan.js';
import {isZstdResourceError} from './zstd-resource-error.js';
import {advanceZstdFrameInspection, beginZstdFrameInspection, ZstdFrameInspectionError} from './term-content-zstd-frame-inspector.js';

export {wrapCompressedTermContentBlock} from './term-content-block-envelope.js';

/**
 * @typedef {import('./term-content-layout.js').FrameIdentity} TermContentFrameIdentity
 * @typedef {{bytes: Uint8Array, codecId: string|null, envelope: 'mbc2'|'none', decodedLength: number|null, physicalKey: string, release: () => void}} TermContentResolvedFrame
 * @typedef {{status: 'ok', bytes: Uint8Array}|{status: 'unavailable'}|{status: 'error', error: unknown}} TermContentSliceResult
 * @typedef {object} TermContentReadContext
 * @property {(offset: number, length: number) => Promise<Uint8Array|null>} readSlice
 * @property {(requests: Array<{offset: number, length: number}>) => Promise<TermContentSliceResult[]>} readSlicesDetailed
 * @property {(identity: TermContentFrameIdentity) => Promise<TermContentResolvedFrame|null>} resolveFrame
 * @property {number} [logicalHighWater] Committed end under the leased root.
 * @property {(query: {kind: 'legacy-entry'|'raw-entry', logicalOffset: number, recordLength: number, originalCodecId: string|null}) => Promise<TermContentFrameIdentity|null>} [findFrameOverride] Looks up replacement identity before reading retired source bytes.
 * @property {() => TermContentReadContext} fork
 * @property {() => void} release
 * @property {string} [rootKey] Stable immutable root identity for sharing pending I/O.
 * @property {(identity: TermContentFrameIdentity, physicalKey: string) => Promise<boolean>} [isCurrentFrame] Compares physical source, not merely root epoch.
 * @property {(identity: TermContentFrameIdentity, layoutId: string) => Promise<boolean>} [isCurrentFrameLayout] Compares the owner of a failed frame manifest.
 * @property {(offset: number, length: number) => Promise<boolean>} [isCurrentRange] Compares retained reference/header physical spans across roots.
 */

class TermContentReadError extends Error {
    /**
     * @param {'temporarilyUnavailable'|'corrupt'} status
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(status, message, options) {
        super(message, options);
        /** @type {string} */
        this.name = 'TermContentReadError';
        /** @type {'temporarilyUnavailable'|'corrupt'} */
        this.status = status;
    }
}

const DEFAULT_BLOCK_TARGET_BYTES = 768 * 1024;
const DEFAULT_REFERENCE_PACK_TARGET_BYTES = 4 * 1024 * 1024;
const DEFAULT_MIN_INPUT_BYTES = 512 * 1024;
const MIN_SMALL_BLOCK_PROBE_SOURCE_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MIN_SAVINGS_RATIO = 0.1;
const DEFAULT_CACHE_MAX_BYTES = 48 * 1024 * 1024;
const RAW_CONTENT_SELECTORS = new Set(['raw', 'raw-v2', 'raw-v3', 'raw-v4', 'raw-v6']);
const LEGACY_INSPECTION_MAX_BLOCKS = 1024;
const LEGACY_DECODE_MAX_BYTES = 128 * 1024 * 1024;
const EARLY_SELECTION_MAX_SAMPLES = 32 * 1024;
const EARLY_SELECTION_MAX_SPANS = 512;
const EARLY_SELECTION_SAVINGS_MARGIN = 0.08;
const ARRAY_BUFFER_BYTE_LENGTH_DESCRIPTOR = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength');
const TYPED_ARRAY_TAG_DESCRIPTOR = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag);
const COLUMNAR_BLOCK_MAGIC = 0x3543424d;
const COLUMNAR_BLOCK_HEADER_BYTES = 24;
const COLUMNAR_BLOCK_CHECKPOINT_STRIDE = 256;
const COLUMNAR_BLOCK_FLAG_GLOSS_BACKREFS = 0x80000000;
const COLUMNAR_BLOCK_FLAG_SPLIT_META = 0x40000000;
const COLUMNAR_BLOCK_FLAG_COMPACT_KANA = 0x20000000;
const COLUMNAR_BLOCK_FLAGS_MASK = 0xe0000000;

/**
 * @typedef {{
 *   entryCount: number,
 *   metaCount: number,
 *   metaStarts: Uint32Array,
 *   metaEnds: Uint32Array,
 *   metaIdsStart: number,
 *   metaIdsEnd: number,
 *   checkpointStride: number,
 *   checkpointStart: number,
 *   checkpointCount: number,
 *   glossPlaneStart: number,
 *   hasGlossBackrefs: boolean,
 *   compactKana: boolean,
 *   splitMeta: boolean,
 *   rCount: number,
 *   dCount: number,
 *   tCount: number,
 *   rStarts: Uint32Array|null,
 *   rEnds: Uint32Array|null,
 *   dStarts: Uint32Array|null,
 *   dEnds: Uint32Array|null,
 *   tStarts: Uint32Array|null,
 *   tEnds: Uint32Array|null,
 *   rIdsStart: number,
 *   rIdsEnd: number,
 *   dIdsStart: number,
 *   dIdsEnd: number,
 *   tIdsStart: number,
 *   tIdsEnd: number,
 * }} ParsedColumnarContentBlock
 */

/** @type {WeakMap<Uint8Array, ParsedColumnarContentBlock|null>} */
const parsedColumnarBlockCache = new WeakMap();

/**
 * Parses and caches the compact header and unique-meta table of one
 * decompressed MBC5 (`raw-block-v5`) block. Entry lookup jumps directly to the
 * 256-entry checkpoint without allocating or scanning the full block.
 * @param {Uint8Array} block
 * @returns {ParsedColumnarContentBlock|null}
 */
function getParsedColumnarContentBlock(block) {
    const cached = parsedColumnarBlockCache.get(block);
    if (typeof cached !== 'undefined') { return cached; }
    const parsed = parseColumnarContentBlock(block);
    parsedColumnarBlockCache.set(block, parsed);
    return parsed;
}

/**
 * @param {Uint8Array} block
 * @param {number} pos
 * @param {number} end
 * @param {number} count
 * @returns {{starts: Uint32Array, ends: Uint32Array, nextPos: number}|null}
 */
function parseNullTerminatedMetaTable(block, pos, end, count) {
    const starts = new Uint32Array(count);
    const ends = new Uint32Array(count);
    for (let i = 0; i < count; ++i) {
        starts[i] = pos;
        const nulPos = block.indexOf(0, pos);
        if (nulPos < 0 || nulPos >= end) { return null; }
        ends[i] = nulPos + 1;
        pos = nulPos + 1;
    }
    return {starts, ends, nextPos: pos};
}

/**
 * @param {Uint8Array} block
 * @returns {ParsedColumnarContentBlock|null}
 */
function parseColumnarContentBlock(block) {
    if (block.byteLength < COLUMNAR_BLOCK_HEADER_BYTES) { return null; }
    const view = new DataView(block.buffer, block.byteOffset, COLUMNAR_BLOCK_HEADER_BYTES);
    if (view.getUint32(0, true) !== COLUMNAR_BLOCK_MAGIC) { return null; }
    const entryCount = view.getUint32(4, true);
    const metaCount = view.getUint32(8, true);
    const metaTableBytes = view.getUint32(12, true);
    const metaIdsBytes = view.getUint32(16, true);
    const rawStride = view.getUint32(20, true);
    const flags = (rawStride & COLUMNAR_BLOCK_FLAGS_MASK) >>> 0;
    const checkpointStride = rawStride & 0x1fffffff;
    const hasGlossBackrefs = (flags & COLUMNAR_BLOCK_FLAG_GLOSS_BACKREFS) !== 0;
    const compactKana = (flags & COLUMNAR_BLOCK_FLAG_COMPACT_KANA) !== 0;
    const splitMeta = (flags & COLUMNAR_BLOCK_FLAG_SPLIT_META) !== 0;
    if (
        entryCount === 0 || entryCount > 65536 ||
        metaCount === 0 || metaCount > 65535 ||
        (checkpointStride !== 0 && checkpointStride !== COLUMNAR_BLOCK_CHECKPOINT_STRIDE)
    ) {
        return null;
    }
    const checkpointCount = checkpointStride !== 0 ? Math.ceil(entryCount / checkpointStride) : 0;
    const checkpointBytes = checkpointCount * (splitMeta ? 16 : 8);
    const metaTableEnd = COLUMNAR_BLOCK_HEADER_BYTES + metaTableBytes;
    const metaIdsEnd = metaTableEnd + metaIdsBytes;
    const glossPlaneStart = metaIdsEnd + checkpointBytes;
    if (glossPlaneStart >= block.byteLength) {
        return null;
    }
    if (splitMeta) {
        if (metaTableBytes < 12 || metaIdsBytes < 12) { return null; }
        const tblHdr = new DataView(block.buffer, block.byteOffset + COLUMNAR_BLOCK_HEADER_BYTES, 12);
        const rCount = tblHdr.getUint32(0, true);
        const dCount = tblHdr.getUint32(4, true);
        const tCount = tblHdr.getUint32(8, true);
        if (rCount === 0 || dCount === 0 || tCount === 0 || rCount + dCount + tCount !== metaCount) { return null; }
        const rTbl = parseNullTerminatedMetaTable(block, COLUMNAR_BLOCK_HEADER_BYTES + 12, metaTableEnd, rCount);
        if (rTbl === null) { return null; }
        const dTbl = parseNullTerminatedMetaTable(block, rTbl.nextPos, metaTableEnd, dCount);
        if (dTbl === null) { return null; }
        const tTbl = parseNullTerminatedMetaTable(block, dTbl.nextPos, metaTableEnd, tCount);
        if (tTbl === null || tTbl.nextPos !== metaTableEnd) { return null; }
        const idsHdr = new DataView(block.buffer, block.byteOffset + metaTableEnd, 12);
        const rIdsBytes = idsHdr.getUint32(0, true);
        const dIdsBytes = idsHdr.getUint32(4, true);
        const tIdsBytes = idsHdr.getUint32(8, true);
        if (12 + rIdsBytes + dIdsBytes + tIdsBytes !== metaIdsBytes) { return null; }
        const rIdsStart = metaTableEnd + 12;
        const rIdsEnd = rIdsStart + rIdsBytes;
        const dIdsEnd = rIdsEnd + dIdsBytes;
        const tIdsEnd = dIdsEnd + tIdsBytes;
        return {
            entryCount,
            metaCount,
            metaStarts: new Uint32Array(0),
            metaEnds: new Uint32Array(0),
            metaIdsStart: metaTableEnd,
            metaIdsEnd,
            checkpointStride,
            checkpointStart: metaIdsEnd,
            checkpointCount,
            glossPlaneStart,
            hasGlossBackrefs,
            compactKana,
            splitMeta: true,
            rCount,
            dCount,
            tCount,
            rStarts: rTbl.starts,
            rEnds: rTbl.ends,
            dStarts: dTbl.starts,
            dEnds: dTbl.ends,
            tStarts: tTbl.starts,
            tEnds: tTbl.ends,
            rIdsStart,
            rIdsEnd,
            dIdsStart: rIdsEnd,
            dIdsEnd,
            tIdsStart: dIdsEnd,
            tIdsEnd,
        };
    }
    const metaStarts = new Uint32Array(metaCount);
    const metaEnds = new Uint32Array(metaCount);
    let pos = COLUMNAR_BLOCK_HEADER_BYTES;
    for (let m = 0; m < metaCount; ++m) {
        metaStarts[m] = pos;
        let nuls = 0;
        while (pos < metaTableEnd) {
            if (block[pos++] === 0 && ++nuls === 3) { break; }
        }
        if (nuls !== 3) { return null; }
        metaEnds[m] = pos;
    }
    if (pos !== metaTableEnd) { return null; }

    return {
        entryCount,
        metaCount,
        metaStarts,
        metaEnds,
        metaIdsStart: metaTableEnd,
        metaIdsEnd,
        checkpointStride,
        checkpointStart: metaIdsEnd,
        checkpointCount,
        glossPlaneStart,
        hasGlossBackrefs,
        compactKana,
        splitMeta: false,
        rCount: 0,
        dCount: 0,
        tCount: 0,
        rStarts: null,
        rEnds: null,
        dStarts: null,
        dEnds: null,
        tStarts: null,
        tEnds: null,
        rIdsStart: 0,
        rIdsEnd: 0,
        dIdsStart: 0,
        dIdsEnd: 0,
        tIdsStart: 0,
        tIdsEnd: 0,
    };
}

/**
 * Resolves a single optional `0x07 + LEB128(delta)` glossary backreference
 * against the literal target entry in O(checkpointStride) time with no chaining.
 * @param {Uint8Array} block
 * @param {ParsedColumnarContentBlock} parsed
 * @param {number} entryIndex
 * @param {number} gPos
 * @param {number} gEnd
 * @returns {{start: number, end: number}|null}
 */
function resolveColumnarGlossarySlice(block, parsed, entryIndex, gPos, gEnd) {
    if (!parsed.hasGlossBackrefs || block[gPos] !== 0x07) {
        return {start: gPos, end: gEnd};
    }
    let pos = gPos + 1;
    let delta = 0;
    let shift = 0;
    for (;;) {
        if (pos >= gEnd || shift > 21) { return null; }
        const b = block[pos++];
        delta |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) { break; }
        shift += 7;
    }
    if (pos !== gEnd || delta <= 0 || delta > entryIndex) { return null; }
    const targetIdx = entryIndex - delta;
    let tPos = parsed.glossPlaneStart;
    let skip = targetIdx;
    if (parsed.checkpointStride > 0) {
        const cpIdx = Math.floor(targetIdx / parsed.checkpointStride);
        if (cpIdx >= parsed.checkpointCount) { return null; }
        const cpGlossOffset = parsed.splitMeta ? 12 : 4;
        const cpWidth = parsed.splitMeta ? 16 : 8;
        const cpView = new DataView(block.buffer, block.byteOffset + parsed.checkpointStart + (cpIdx * cpWidth) + cpGlossOffset, 4);
        tPos = parsed.glossPlaneStart + cpView.getUint32(0, true);
        if (tPos >= block.byteLength) { return null; }
        skip = targetIdx - (cpIdx * parsed.checkpointStride);
    }
    for (let s = 0; s < skip; ++s) {
        const nul = block.indexOf(0, tPos);
        if (nul < 0 || nul === tPos) { return null; }
        tPos = nul + 1;
    }
    const tEnd = block.indexOf(0, tPos);
    if (tEnd < 0 || tEnd === tPos || block[tPos] === 0x07) { return null; }
    return {start: tPos, end: tEnd};
}

/**
 * Strictly expands a Compact UTF-8 Kana slice back to canonical UTF-8 bytes.
 * Returns null if any byte sequence is malformed or truncated.
 * @param {Uint8Array} block
 * @param {number} start
 * @param {number} end
 * @returns {Uint8Array|null}
 */
function decodeCompactKanaGlossarySlice(block, start, end) {
    let outLen = 0;
    for (let i = start; i < end;) {
        const b0 = block[i];
        if (b0 < 0x80) {
            ++outLen;
            ++i;
        } else if (b0 < 0xc0) {
            outLen += 3;
            ++i;
        } else if (b0 === 0xc0 || b0 === 0xc1) {
            if (end - i < 2 || (block[i + 1] & 0xc0) !== 0x80) { return null; }
            outLen += 3;
            i += 2;
        } else if (b0 >= 0xc2 && b0 <= 0xdf) {
            if (end - i < 2 || (block[i + 1] & 0xc0) !== 0x80) { return null; }
            outLen += 2;
            i += 2;
        } else if (b0 >= 0xe0 && b0 <= 0xef) {
            if (end - i < 3) { return null; }
            const b1 = block[i + 1];
            const b2 = block[i + 2];
            if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b0 === 0xe0 && b1 < 0xa0) || (b0 === 0xed && b1 > 0x9f)) {
                return null;
            }
            outLen += 3;
            i += 3;
        } else if (b0 >= 0xf0 && b0 <= 0xf4) {
            if (end - i < 4) { return null; }
            const b1 = block[i + 1];
            const b2 = block[i + 2];
            const b3 = block[i + 3];
            if (
                (b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80 ||
                (b0 === 0xf0 && b1 < 0x90) || (b0 === 0xf4 && b1 > 0x8f)
            ) {
                return null;
            }
            outLen += 4;
            i += 4;
        } else {
            return null;
        }
    }
    if (outLen === end - start) {
        return block.subarray(start, end);
    }
    const out = new Uint8Array(outLen);
    let wp = 0;
    for (let i = start; i < end;) {
        const b0 = block[i];
        if (b0 < 0x80) {
            out[wp++] = b0;
            ++i;
        } else if (b0 < 0xc0) {
            out[wp++] = 0xe3;
            out[wp++] = 0x81;
            out[wp++] = b0;
            ++i;
        } else if (b0 === 0xc0 || b0 === 0xc1) {
            out[wp++] = 0xe3;
            out[wp++] = b0 === 0xc0 ? 0x82 : 0x83;
            out[wp++] = block[i + 1];
            i += 2;
        } else if (b0 <= 0xdf) {
            out[wp++] = b0;
            out[wp++] = block[i + 1];
            i += 2;
        } else if (b0 <= 0xef) {
            out[wp++] = b0;
            out[wp++] = block[i + 1];
            out[wp++] = block[i + 2];
            i += 3;
        } else {
            out[wp++] = b0;
            out[wp++] = block[i + 1];
            out[wp++] = block[i + 2];
            out[wp++] = block[i + 3];
            i += 4;
        }
    }
    return out;
}

/**
 * Reconstructs canonical `MBR6` (`raw-v6`) entry bytes from a decoded `MBC5` block
 * in O(checkpointStride) time with zero per-block index allocations.
 * @param {Uint8Array} block
 * @param {number} entryIndex
 * @returns {Uint8Array|null}
 */
function extractColumnarContentBlockEntry(block, entryIndex) {
    const parsed = getParsedColumnarContentBlock(block);
    if (parsed === null || entryIndex < 0 || entryIndex >= parsed.entryCount) {
        return null;
    }
    const {
        metaCount,
        metaStarts,
        metaEnds,
        metaIdsStart,
        metaIdsEnd,
        checkpointStride,
        checkpointStart,
        checkpointCount,
        glossPlaneStart,
    } = parsed;
    if (parsed.splitMeta) {
        const rStarts = /** @type {Uint32Array} */ (parsed.rStarts);
        const rEnds = /** @type {Uint32Array} */ (parsed.rEnds);
        const dStarts = /** @type {Uint32Array} */ (parsed.dStarts);
        const dEnds = /** @type {Uint32Array} */ (parsed.dEnds);
        const tStarts = /** @type {Uint32Array} */ (parsed.tStarts);
        const tEnds = /** @type {Uint32Array} */ (parsed.tEnds);
        let rPos = parsed.rIdsStart;
        let dPos = parsed.dIdsStart;
        let tPos = parsed.tIdsStart;
        let gPos = glossPlaneStart;
        let skip = entryIndex;
        if (checkpointStride > 0) {
            const cpIdx = Math.floor(entryIndex / checkpointStride);
            if (cpIdx >= checkpointCount) { return null; }
            const cpView = new DataView(block.buffer, block.byteOffset + checkpointStart + (cpIdx * 16), 16);
            rPos = parsed.rIdsStart + cpView.getUint32(0, true);
            dPos = parsed.dIdsStart + cpView.getUint32(4, true);
            tPos = parsed.tIdsStart + cpView.getUint32(8, true);
            gPos = glossPlaneStart + cpView.getUint32(12, true);
            if (rPos >= parsed.rIdsEnd || dPos >= parsed.dIdsEnd || tPos >= parsed.tIdsEnd || gPos >= block.byteLength) { return null; }
            skip = entryIndex - (cpIdx * checkpointStride);
        }
        for (let s = 0; s < skip; ++s) {
            let sh = 0;
            for (;;) {
                if (rPos >= parsed.rIdsEnd || sh > 21) { return null; }
                if ((block[rPos++] & 0x80) === 0) { break; }
                sh += 7;
            }
            sh = 0;
            for (;;) {
                if (dPos >= parsed.dIdsEnd || sh > 21) { return null; }
                if ((block[dPos++] & 0x80) === 0) { break; }
                sh += 7;
            }
            sh = 0;
            for (;;) {
                if (tPos >= parsed.tIdsEnd || sh > 21) { return null; }
                if ((block[tPos++] & 0x80) === 0) { break; }
                sh += 7;
            }
            const nulPos = block.indexOf(0, gPos);
            if (nulPos < 0 || nulPos === gPos) { return null; }
            gPos = nulPos + 1;
        }
        let rId = 0;
        let dId = 0;
        let tId = 0;
        let sh = 0;
        for (;;) {
            if (rPos >= parsed.rIdsEnd || sh > 21) { return null; }
            const b = block[rPos++];
            rId |= (b & 0x7f) << sh;
            if ((b & 0x80) === 0) { break; }
            sh += 7;
        }
        sh = 0;
        for (;;) {
            if (dPos >= parsed.dIdsEnd || sh > 21) { return null; }
            const b = block[dPos++];
            dId |= (b & 0x7f) << sh;
            if ((b & 0x80) === 0) { break; }
            sh += 7;
        }
        sh = 0;
        for (;;) {
            if (tPos >= parsed.tIdsEnd || sh > 21) { return null; }
            const b = block[tPos++];
            tId |= (b & 0x7f) << sh;
            if ((b & 0x80) === 0) { break; }
            sh += 7;
        }
        if (rId >= parsed.rCount || dId >= parsed.dCount || tId >= parsed.tCount) { return null; }
        const gEnd = block.indexOf(0, gPos);
        if (gEnd < 0 || gEnd === gPos) { return null; }
        const gloss = resolveColumnarGlossarySlice(block, parsed, entryIndex, gPos, gEnd);
        if (gloss === null) { return null; }
        const glossBytes = parsed.compactKana ?
            decodeCompactKanaGlossarySlice(block, gloss.start, gloss.end) :
            block.subarray(gloss.start, gloss.end);
        if (glossBytes === null) { return null; }
        const rLen = rEnds[rId] - rStarts[rId];
        const dLen = dEnds[dId] - dStarts[dId];
        const tLen = tEnds[tId] - tStarts[tId];
        const gLen = glossBytes.byteLength;
        const out = new Uint8Array(4 + rLen + dLen + tLen + gLen);
        out[0] = 0x4d;
        out[1] = 0x42;
        out[2] = 0x52;
        out[3] = 0x36;
        let wp = 4;
        out.set(block.subarray(rStarts[rId], rEnds[rId]), wp); wp += rLen;
        out.set(block.subarray(dStarts[dId], dEnds[dId]), wp); wp += dLen;
        out.set(block.subarray(tStarts[tId], tEnds[tId]), wp); wp += tLen;
        out.set(glossBytes, wp);
        return out;
    }
    let mPos = metaIdsStart;
    let gPos = glossPlaneStart;
    let skip = entryIndex;
    if (checkpointStride > 0) {
        const cpIdx = Math.floor(entryIndex / checkpointStride);
        if (cpIdx >= checkpointCount) { return null; }
        const cpView = new DataView(block.buffer, block.byteOffset + checkpointStart + (cpIdx * 8), 8);
        const cpMetaRel = cpView.getUint32(0, true);
        const cpGlossRel = cpView.getUint32(4, true);
        mPos = metaIdsStart + cpMetaRel;
        gPos = glossPlaneStart + cpGlossRel;
        if (mPos >= metaIdsEnd || gPos >= block.byteLength) { return null; }
        skip = entryIndex - (cpIdx * checkpointStride);
    }
    for (let s = 0; s < skip; ++s) {
        // Skip one LEB128 metaId.
        let shift = 0;
        for (;;) {
            if (mPos >= metaIdsEnd || shift > 21) { return null; }
            if ((block[mPos++] & 0x80) === 0) { break; }
            shift += 7;
        }
        // Skip one NUL-terminated glossary.
        const nulPos = block.indexOf(0, gPos);
        if (nulPos < 0 || nulPos === gPos) { return null; }
        gPos = nulPos + 1;
    }
    // Decode target entry's metaId.
    let metaId = 0;
    let shift = 0;
    for (;;) {
        if (mPos >= metaIdsEnd || shift > 21) { return null; }
        const b = block[mPos++];
        metaId |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) { break; }
        shift += 7;
    }
    if (metaId >= metaCount) { return null; }
    const gEnd = block.indexOf(0, gPos);
    if (gEnd < 0 || gEnd === gPos) { return null; }
    const gloss = resolveColumnarGlossarySlice(block, parsed, entryIndex, gPos, gEnd);
    if (gloss === null) { return null; }
    const glossBytes = parsed.compactKana ?
        decodeCompactKanaGlossarySlice(block, gloss.start, gloss.end) :
        block.subarray(gloss.start, gloss.end);
    if (glossBytes === null) { return null; }

    const mStart = metaStarts[metaId];
    const mLen = metaEnds[metaId] - mStart;
    const gLen = glossBytes.byteLength;
    const out = new Uint8Array(4 + mLen + gLen);
    out[0] = 0x4d;
    out[1] = 0x42;
    out[2] = 0x52;
    out[3] = 0x36;
    out.set(block.subarray(mStart, mStart + mLen), 4);
    out.set(glossBytes, 4 + mLen);
    return out;
}

/**
 * Reconstructs canonical `MBR6` (`raw-v6`) entries for multiple requested
 * indices in a decoded `MBC5` block using a single sorted pass per checkpoint
 * span, avoiding redundant LEB128/NUL rescans on dense lookups and dedup waves.
 * @param {Uint8Array} block
 * @param {number[]} entryIndexes
 * @returns {Array<Uint8Array|null>}
 */
function extractColumnarContentBlockEntries(block, entryIndexes) {
    const count = entryIndexes.length;
    /** @type {Array<Uint8Array|null>} */
    const out = new Array(count).fill(null);
    if (count === 0) { return out; }
    const parsed = getParsedColumnarContentBlock(block);
    if (parsed === null) { return out; }
    if (parsed.splitMeta) {
        const {
            entryCount,
            checkpointStride,
            checkpointStart,
            checkpointCount,
            glossPlaneStart,
            rCount,
            dCount,
            tCount,
            rIdsStart,
            rIdsEnd,
            dIdsStart,
            dIdsEnd,
            tIdsStart,
            tIdsEnd,
        } = parsed;
        const rStarts = /** @type {Uint32Array} */ (parsed.rStarts);
        const rEnds = /** @type {Uint32Array} */ (parsed.rEnds);
        const dStarts = /** @type {Uint32Array} */ (parsed.dStarts);
        const dEnds = /** @type {Uint32Array} */ (parsed.dEnds);
        const tStarts = /** @type {Uint32Array} */ (parsed.tStarts);
        const tEnds = /** @type {Uint32Array} */ (parsed.tEnds);
        const order = new Uint32Array(count);
        for (let i = 0; i < count; ++i) { order[i] = i; }
        order.sort((a, b) => entryIndexes[a] - entryIndexes[b]);
        let currentCp = -1;
        let currentIdx = -1;
        let rPos = rIdsStart;
        let dPos = dIdsStart;
        let tPos = tIdsStart;
        let gPos = glossPlaneStart;
        let prevEntryIndex = -1;
        /** @type {Uint8Array|null} */
        let prevBytes = null;
        for (let oi = 0; oi < count; ++oi) {
            const reqPos = order[oi];
            const entryIndex = entryIndexes[reqPos];
            if (entryIndex < 0 || entryIndex >= entryCount) { continue; }
            if (entryIndex === prevEntryIndex && prevBytes !== null) {
                out[reqPos] = prevBytes;
                continue;
            }
            const cpIdx = checkpointStride > 0 ? Math.floor(entryIndex / checkpointStride) : 0;
            if (cpIdx !== currentCp || entryIndex < currentIdx) {
                if (checkpointStride > 0) {
                    if (cpIdx >= checkpointCount) { continue; }
                    const cpView = new DataView(block.buffer, block.byteOffset + checkpointStart + (cpIdx * 16), 16);
                    rPos = rIdsStart + cpView.getUint32(0, true);
                    dPos = dIdsStart + cpView.getUint32(4, true);
                    tPos = tIdsStart + cpView.getUint32(8, true);
                    gPos = glossPlaneStart + cpView.getUint32(12, true);
                    if (rPos >= rIdsEnd || dPos >= dIdsEnd || tPos >= tIdsEnd || gPos >= block.byteLength) {
                        currentCp = -1;
                        currentIdx = -1;
                        continue;
                    }
                    currentIdx = cpIdx * checkpointStride;
                } else {
                    rPos = rIdsStart;
                    dPos = dIdsStart;
                    tPos = tIdsStart;
                    gPos = glossPlaneStart;
                    currentIdx = 0;
                }
                currentCp = cpIdx;
            }
            let spanValid = true;
            while (currentIdx < entryIndex) {
                let sh = 0;
                for (;;) {
                    if (rPos >= rIdsEnd || sh > 21) {
                        spanValid = false;
                        break;
                    }
                    if ((block[rPos++] & 0x80) === 0) { break; }
                    sh += 7;
                }
                if (!spanValid) { break; }
                sh = 0;
                for (;;) {
                    if (dPos >= dIdsEnd || sh > 21) {
                        spanValid = false;
                        break;
                    }
                    if ((block[dPos++] & 0x80) === 0) { break; }
                    sh += 7;
                }
                if (!spanValid) { break; }
                sh = 0;
                for (;;) {
                    if (tPos >= tIdsEnd || sh > 21) {
                        spanValid = false;
                        break;
                    }
                    if ((block[tPos++] & 0x80) === 0) { break; }
                    sh += 7;
                }
                if (!spanValid) { break; }
                const nulPos = block.indexOf(0, gPos);
                if (nulPos < 0 || nulPos === gPos) {
                    spanValid = false;
                    break;
                }
                gPos = nulPos + 1;
                ++currentIdx;
            }
            if (!spanValid) {
                currentCp = -1;
                currentIdx = -1;
                continue;
            }
            let rId = 0;
            let dId = 0;
            let tId = 0;
            let sh = 0;
            for (;;) {
                if (rPos >= rIdsEnd || sh > 21) {
                    spanValid = false;
                    break;
                }
                const b = block[rPos++];
                rId |= (b & 0x7f) << sh;
                if ((b & 0x80) === 0) { break; }
                sh += 7;
            }
            if (!spanValid) {
                currentCp = -1;
                currentIdx = -1;
                continue;
            }
            sh = 0;
            for (;;) {
                if (dPos >= dIdsEnd || sh > 21) {
                    spanValid = false;
                    break;
                }
                const b = block[dPos++];
                dId |= (b & 0x7f) << sh;
                if ((b & 0x80) === 0) { break; }
                sh += 7;
            }
            if (!spanValid) {
                currentCp = -1;
                currentIdx = -1;
                continue;
            }
            sh = 0;
            for (;;) {
                if (tPos >= tIdsEnd || sh > 21) {
                    spanValid = false;
                    break;
                }
                const b = block[tPos++];
                tId |= (b & 0x7f) << sh;
                if ((b & 0x80) === 0) { break; }
                sh += 7;
            }
            if (!spanValid || rId >= rCount || dId >= dCount || tId >= tCount) {
                currentCp = -1;
                currentIdx = -1;
                continue;
            }
            const gEnd = block.indexOf(0, gPos);
            if (gEnd < 0 || gEnd === gPos) {
                currentCp = -1;
                currentIdx = -1;
                continue;
            }
            const gloss = resolveColumnarGlossarySlice(block, parsed, entryIndex, gPos, gEnd);
            if (gloss === null) {
                currentCp = -1;
                currentIdx = -1;
                continue;
            }
            const glossBytes = parsed.compactKana ?
                decodeCompactKanaGlossarySlice(block, gloss.start, gloss.end) :
                block.subarray(gloss.start, gloss.end);
            if (glossBytes === null) {
                currentCp = -1;
                currentIdx = -1;
                continue;
            }
            const rLen = rEnds[rId] - rStarts[rId];
            const dLen = dEnds[dId] - dStarts[dId];
            const tLen = tEnds[tId] - tStarts[tId];
            const gLen = glossBytes.byteLength;
            const entry = new Uint8Array(4 + rLen + dLen + tLen + gLen);
            entry[0] = 0x4d;
            entry[1] = 0x42;
            entry[2] = 0x52;
            entry[3] = 0x36;
            let wp = 4;
            entry.set(block.subarray(rStarts[rId], rEnds[rId]), wp);
            wp += rLen;
            entry.set(block.subarray(dStarts[dId], dEnds[dId]), wp);
            wp += dLen;
            entry.set(block.subarray(tStarts[tId], tEnds[tId]), wp);
            wp += tLen;
            entry.set(glossBytes, wp);
            out[reqPos] = entry;
            prevEntryIndex = entryIndex;
            prevBytes = entry;
            gPos = gEnd + 1;
            ++currentIdx;
        }
        return out;
    }
    const {
        entryCount,
        metaCount,
        metaStarts,
        metaEnds,
        metaIdsStart,
        metaIdsEnd,
        checkpointStride,
        checkpointStart,
        checkpointCount,
        glossPlaneStart,
    } = parsed;
    const order = new Uint32Array(count);
    for (let i = 0; i < count; ++i) { order[i] = i; }
    order.sort((a, b) => entryIndexes[a] - entryIndexes[b]);
    let currentCp = -1;
    let currentIdx = -1;
    let mPos = metaIdsStart;
    let gPos = glossPlaneStart;
    let prevEntryIndex = -1;
    /** @type {Uint8Array|null} */
    let prevBytes = null;
    for (let oi = 0; oi < count; ++oi) {
        const reqPos = order[oi];
        const entryIndex = entryIndexes[reqPos];
        if (entryIndex < 0 || entryIndex >= entryCount) { continue; }
        if (entryIndex === prevEntryIndex && prevBytes !== null) {
            out[reqPos] = prevBytes;
            continue;
        }
        const cpIdx = checkpointStride > 0 ? Math.floor(entryIndex / checkpointStride) : 0;
        if (cpIdx !== currentCp || entryIndex < currentIdx) {
            if (checkpointStride > 0) {
                if (cpIdx >= checkpointCount) { continue; }
                const cpView = new DataView(block.buffer, block.byteOffset + checkpointStart + (cpIdx * 8), 8);
                mPos = metaIdsStart + cpView.getUint32(0, true);
                gPos = glossPlaneStart + cpView.getUint32(4, true);
                if (mPos >= metaIdsEnd || gPos >= block.byteLength) {
                    currentCp = -1;
                    currentIdx = -1;
                    continue;
                }
                currentIdx = cpIdx * checkpointStride;
            } else {
                mPos = metaIdsStart;
                gPos = glossPlaneStart;
                currentIdx = 0;
            }
            currentCp = cpIdx;
        }
        let spanValid = true;
        while (currentIdx < entryIndex) {
            let shift = 0;
            for (;;) {
                if (mPos >= metaIdsEnd || shift > 21) {
                    spanValid = false;
                    break;
                }
                if ((block[mPos++] & 0x80) === 0) { break; }
                shift += 7;
            }
            if (!spanValid) { break; }
            const nulPos = block.indexOf(0, gPos);
            if (nulPos < 0 || nulPos === gPos) {
                spanValid = false;
                break;
            }
            gPos = nulPos + 1;
            ++currentIdx;
        }
        if (!spanValid) {
            currentCp = -1;
            currentIdx = -1;
            continue;
        }
        let metaId = 0;
        let shift = 0;
        for (;;) {
            if (mPos >= metaIdsEnd || shift > 21) {
                spanValid = false;
                break;
            }
            const b = block[mPos++];
            metaId |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) { break; }
            shift += 7;
        }
        if (!spanValid || metaId >= metaCount) {
            currentCp = -1;
            currentIdx = -1;
            continue;
        }
        const gEnd = block.indexOf(0, gPos);
        if (gEnd < 0 || gEnd === gPos) {
            currentCp = -1;
            currentIdx = -1;
            continue;
        }
        const gloss = resolveColumnarGlossarySlice(block, parsed, entryIndex, gPos, gEnd);
        if (gloss === null) {
            currentCp = -1;
            currentIdx = -1;
            continue;
        }
        const glossBytes = parsed.compactKana ?
            decodeCompactKanaGlossarySlice(block, gloss.start, gloss.end) :
            block.subarray(gloss.start, gloss.end);
        if (glossBytes === null) {
            currentCp = -1;
            currentIdx = -1;
            continue;
        }
        const mStart = metaStarts[metaId];
        const mLen = metaEnds[metaId] - mStart;
        const gLen = glossBytes.byteLength;
        const entry = new Uint8Array(4 + mLen + gLen);
        entry[0] = 0x4d;
        entry[1] = 0x42;
        entry[2] = 0x52;
        entry[3] = 0x36;
        entry.set(block.subarray(mStart, mStart + mLen), 4);
        entry.set(glossBytes, 4 + mLen);
        out[reqPos] = entry;
        prevEntryIndex = entryIndex;
        prevBytes = entry;
        gPos = gEnd + 1;
        ++currentIdx;
    }
    return out;
}

const COLUMNAR_WARMUP_BLOCK = new Uint8Array([
    0x4d,
    0x42,
    0x43,
    0x35, // magic MBC5
    0x01,
    0x00,
    0x00,
    0x00, // entryCount = 1
    0x01,
    0x00,
    0x00,
    0x00, // metaCount = 1
    0x09,
    0x00,
    0x00,
    0x00, // metaTableBytes = 9
    0x01,
    0x00,
    0x00,
    0x00, // metaIdsBytes = 1
    0x00,
    0x00,
    0x00,
    0x00, // checkpointStride = 0, flags = 0
    0x22,
    0x22,
    0x00,
    0x22,
    0x22,
    0x00,
    0x22,
    0x22,
    0x00, // ""\0""\0""\0
    0x00, // metaId = 0
    0x5b,
    0x22,
    0x61,
    0x22,
    0x5d,
    0x00, // ["a"]\0
]);
let columnarBlockDecodeWarmedUp = false;

/**
 * Idempotently warms the MBC5 columnar block parser and single-entry extractor
 * outside timed lookup paths.
 * @returns {Uint8Array|null}
 */
export function prewarmColumnarContentBlockDecode() {
    const entry = extractColumnarContentBlockEntry(COLUMNAR_WARMUP_BLOCK, 0);
    if (entry !== null) { columnarBlockDecodeWarmedUp = true; }
    return columnarBlockDecodeWarmedUp ? entry : null;
}

/**
 * Losslessly unpacks decoded `MBC5` (`raw-block-v5`) blocks back into
 * contiguous canonical `MBR6` (`raw-v6`) entries for fallback materialization.
 * @param {Uint8Array[]} decodedBlocks
 * @param {Uint32Array} blockStartIndexes
 * @param {number} uniqueCount
 * @returns {{buffer: Uint8Array, offsets: Uint32Array, lengths: Uint32Array}}
 * @throws {RangeError} If any columnar block fails structural validation.
 */
export function unpackColumnarContentBlocksToEntries(decodedBlocks, blockStartIndexes, uniqueCount) {
    const blockCount = decodedBlocks.length;
    if (blockStartIndexes.length !== blockCount + 1 || blockStartIndexes[0] !== 0 || blockStartIndexes[blockCount] !== uniqueCount) {
        throw new RangeError('Precompressed columnar term content block index mismatch');
    }
    /** @type {Array<{parsed: ParsedColumnarContentBlock, metaIds: Uint16Array|null, rIds: Uint16Array|null, dIds: Uint16Array|null, tIds: Uint16Array|null, glossStarts: Uint32Array, glossEnds: Uint32Array, expandedGlossaries: Array<Uint8Array|null>|null}>} */
    const unpackedBlocks = new Array(blockCount);
    let totalRawBytes = 0;
    for (let b = 0; b < blockCount; ++b) {
        const block = decodedBlocks[b];
        const expectedEntries = blockStartIndexes[b + 1] - blockStartIndexes[b];
        const parsed = parseColumnarContentBlock(block);
        if (parsed === null || parsed.entryCount !== expectedEntries) {
            throw new RangeError(`Precompressed columnar term content block ${b} is invalid`);
        }
        /** @type {Uint16Array|null} */
        let metaIds = null;
        /** @type {Uint16Array|null} */
        let rIds = null;
        /** @type {Uint16Array|null} */
        let dIds = null;
        /** @type {Uint16Array|null} */
        let tIds = null;
        if (parsed.splitMeta) {
            rIds = new Uint16Array(expectedEntries);
            dIds = new Uint16Array(expectedEntries);
            tIds = new Uint16Array(expectedEntries);
            let rPos = parsed.rIdsStart;
            let dPos = parsed.dIdsStart;
            let tPos = parsed.tIdsStart;
            for (let e = 0; e < expectedEntries; ++e) {
                let val = 0;
                let sh = 0;
                for (;;) {
                    if (rPos >= parsed.rIdsEnd || sh > 21) { throw new RangeError(`Precompressed columnar term content block ${b} rId is invalid`); }
                    const byte = block[rPos++];
                    val |= (byte & 0x7f) << sh;
                    if ((byte & 0x80) === 0) { break; }
                    sh += 7;
                }
                if (val >= parsed.rCount) { throw new RangeError(`Precompressed columnar term content block ${b} rId out of bounds`); }
                rIds[e] = val;
                val = 0;
                sh = 0;
                for (;;) {
                    if (dPos >= parsed.dIdsEnd || sh > 21) { throw new RangeError(`Precompressed columnar term content block ${b} dId is invalid`); }
                    const byte = block[dPos++];
                    val |= (byte & 0x7f) << sh;
                    if ((byte & 0x80) === 0) { break; }
                    sh += 7;
                }
                if (val >= parsed.dCount) { throw new RangeError(`Precompressed columnar term content block ${b} dId out of bounds`); }
                dIds[e] = val;
                val = 0;
                sh = 0;
                for (;;) {
                    if (tPos >= parsed.tIdsEnd || sh > 21) { throw new RangeError(`Precompressed columnar term content block ${b} tId is invalid`); }
                    const byte = block[tPos++];
                    val |= (byte & 0x7f) << sh;
                    if ((byte & 0x80) === 0) { break; }
                    sh += 7;
                }
                if (val >= parsed.tCount) { throw new RangeError(`Precompressed columnar term content block ${b} tId out of bounds`); }
                tIds[e] = val;
            }
            if (rPos !== parsed.rIdsEnd || dPos !== parsed.dIdsEnd || tPos !== parsed.tIdsEnd) {
                throw new RangeError(`Precompressed columnar term content block ${b} split metaIds length mismatch`);
            }
        } else {
            metaIds = new Uint16Array(expectedEntries);
            let mPos = parsed.metaIdsStart;
            for (let e = 0; e < expectedEntries; ++e) {
                let value = 0;
                let shift = 0;
                for (;;) {
                    if (mPos >= parsed.metaIdsEnd || shift > 21) {
                        throw new RangeError(`Precompressed columnar term content block ${b} metaId is invalid`);
                    }
                    const byte = block[mPos++];
                    value |= (byte & 0x7f) << shift;
                    if ((byte & 0x80) === 0) { break; }
                    shift += 7;
                }
                if (value >= parsed.metaCount) {
                    throw new RangeError(`Precompressed columnar term content block ${b} metaId out of bounds`);
                }
                metaIds[e] = value;
            }
            if (mPos !== parsed.metaIdsEnd) {
                throw new RangeError(`Precompressed columnar term content block ${b} metaIds length mismatch`);
            }
        }
        const glossStarts = new Uint32Array(expectedEntries);
        const glossEnds = new Uint32Array(expectedEntries);
        /** @type {Array<Uint8Array|null>|null} */
        const expandedGlossaries = parsed.compactKana ? new Array(expectedEntries).fill(null) : null;
        let gPos = parsed.glossPlaneStart;
        const rStarts = parsed.rStarts;
        const rEnds = parsed.rEnds;
        const dStarts = parsed.dStarts;
        const dEnds = parsed.dEnds;
        const tStarts = parsed.tStarts;
        const tEnds = parsed.tEnds;
        for (let e = 0; e < expectedEntries; ++e) {
            const nulPos = block.indexOf(0, gPos);
            if (nulPos < 0 || nulPos === gPos) {
                throw new RangeError(`Precompressed columnar term content block ${b} glossary is invalid`);
            }
            let gs = gPos;
            let ge = nulPos;
            let targetIndex = -1;
            if (parsed.hasGlossBackrefs && block[gs] === 0x07) {
                let bp = gs + 1;
                let delta = 0;
                let sh = 0;
                for (;;) {
                    if (bp >= ge || sh > 21) {
                        throw new RangeError(`Precompressed columnar term content block ${b} backref is invalid`);
                    }
                    const byte = block[bp++];
                    delta |= (byte & 0x7f) << sh;
                    if ((byte & 0x80) === 0) { break; }
                    sh += 7;
                }
                if (bp !== ge || delta <= 0 || delta > e) {
                    throw new RangeError(`Precompressed columnar term content block ${b} backref out of bounds`);
                }
                targetIndex = e - delta;
                gs = glossStarts[targetIndex];
                ge = glossEnds[targetIndex];
                if (block[gs] === 0x07) {
                    throw new RangeError(`Precompressed columnar term content block ${b} chained backref`);
                }
            }
            glossStarts[e] = gs;
            glossEnds[e] = ge;
            let glossByteLength = ge - gs;
            if (expandedGlossaries !== null) {
                const expanded = targetIndex >= 0 ?
                    expandedGlossaries[targetIndex] :
                    decodeCompactKanaGlossarySlice(block, gs, ge);
                if (expanded === null) {
                    throw new RangeError(`Precompressed columnar term content block ${b} compact kana is invalid`);
                }
                expandedGlossaries[e] = expanded;
                glossByteLength = expanded.byteLength;
            }
            gPos = nulPos + 1;
            if (parsed.splitMeta && rIds !== null && dIds !== null && tIds !== null && rStarts !== null && rEnds !== null && dStarts !== null && dEnds !== null && tStarts !== null && tEnds !== null) {
                const rLen = rEnds[rIds[e]] - rStarts[rIds[e]];
                const dLen = dEnds[dIds[e]] - dStarts[dIds[e]];
                const tLen = tEnds[tIds[e]] - tStarts[tIds[e]];
                totalRawBytes += 4 + rLen + dLen + tLen + glossByteLength;
            } else if (metaIds !== null) {
                const metaId = metaIds[e];
                totalRawBytes += 4 + (parsed.metaEnds[metaId] - parsed.metaStarts[metaId]) + glossByteLength;
            }
        }
        if (gPos !== block.byteLength) {
            throw new RangeError(`Precompressed columnar term content block ${b} trailing glossary bytes`);
        }
        unpackedBlocks[b] = {parsed, metaIds, rIds, dIds, tIds, glossStarts, glossEnds, expandedGlossaries};
    }
    if (!Number.isSafeInteger(totalRawBytes) || totalRawBytes > 0x7fffffff) {
        throw new RangeError('Precompressed columnar term content unpacked size exceeds limit');
    }
    const buffer = new Uint8Array(totalRawBytes);
    const offsets = new Uint32Array(uniqueCount);
    const lengths = new Uint32Array(uniqueCount);
    let writeOffset = 0;
    let u = 0;
    for (let b = 0; b < blockCount; ++b) {
        const block = decodedBlocks[b];
        const {parsed, metaIds, rIds, dIds, tIds, glossStarts, glossEnds, expandedGlossaries} = unpackedBlocks[b];
        const entryCount = parsed.entryCount;
        if (parsed.splitMeta && rIds !== null && dIds !== null && tIds !== null) {
            const rStarts = /** @type {Uint32Array} */ (parsed.rStarts);
            const rEnds = /** @type {Uint32Array} */ (parsed.rEnds);
            const dStarts = /** @type {Uint32Array} */ (parsed.dStarts);
            const dEnds = /** @type {Uint32Array} */ (parsed.dEnds);
            const tStarts = /** @type {Uint32Array} */ (parsed.tStarts);
            const tEnds = /** @type {Uint32Array} */ (parsed.tEnds);
            for (let e = 0; e < entryCount; ++e, ++u) {
                const rStart = rStarts[rIds[e]];
                const rEnd = rEnds[rIds[e]];
                const dStart = dStarts[dIds[e]];
                const dEnd = dEnds[dIds[e]];
                const tStart = tStarts[tIds[e]];
                const tEnd = tEnds[tIds[e]];
                const glossBytes = expandedGlossaries !== null ?
                    /** @type {Uint8Array} */ (expandedGlossaries[e]) :
                    block.subarray(glossStarts[e], glossEnds[e]);
                const entryLen = 4 + (rEnd - rStart) + (dEnd - dStart) + (tEnd - tStart) + glossBytes.byteLength;
                offsets[u] = writeOffset;
                lengths[u] = entryLen;
                buffer[writeOffset] = 0x4d;
                buffer[writeOffset + 1] = 0x42;
                buffer[writeOffset + 2] = 0x52;
                buffer[writeOffset + 3] = 0x36;
                let wp = writeOffset + 4;
                buffer.set(block.subarray(rStart, rEnd), wp);
                wp += rEnd - rStart;
                buffer.set(block.subarray(dStart, dEnd), wp);
                wp += dEnd - dStart;
                buffer.set(block.subarray(tStart, tEnd), wp);
                wp += tEnd - tStart;
                buffer.set(glossBytes, wp);
                writeOffset += entryLen;
            }
            continue;
        }
        const safeMetaIds = /** @type {Uint16Array} */ (metaIds);
        for (let e = 0; e < entryCount; ++e, ++u) {
            const metaId = safeMetaIds[e];
            const mStart = parsed.metaStarts[metaId];
            const mEnd = parsed.metaEnds[metaId];
            const glossBytes = expandedGlossaries !== null ?
                /** @type {Uint8Array} */ (expandedGlossaries[e]) :
                block.subarray(glossStarts[e], glossEnds[e]);
            const mLen = mEnd - mStart;
            const gLen = glossBytes.byteLength;
            const entryLen = 4 + mLen + gLen;
            offsets[u] = writeOffset;
            lengths[u] = entryLen;
            buffer[writeOffset] = 0x4d;
            buffer[writeOffset + 1] = 0x42;
            buffer[writeOffset + 2] = 0x52;
            buffer[writeOffset + 3] = 0x36;
            buffer.set(block.subarray(mStart, mEnd), writeOffset + 4);
            buffer.set(glossBytes, writeOffset + 4 + mLen);
            writeOffset += entryLen;
        }
    }
    return {buffer, offsets, lengths};
}

export class TermContentBlockImportSession {
    /**
     * @param {TermContentBlockStore} store
     * @param {boolean} [allowSmallInput]
     */
    constructor(store, allowSmallInput = false) {
        /** @type {TermContentBlockStore} */
        this._store = store;
        /** @type {Set<string>|null} */
        this._smallInputProbeDictionaries = allowSmallInput ? new Set() : null;
        /** @type {Set<string>} */
        this._blockEnabledDictionaries = new Set();
        /** @type {Set<string>} */
        this._packedBlockDictionaries = new Set();
        /** @type {Set<string>} */
        this._inlineBlockDictionaries = new Set();
        /** @type {Map<number, Uint8Array>} */
        this._inlineHeaderBytesBySlot = new Map();
        /** @type {boolean} */
        this._usedPackedBlockReferences = false;
        /** @type {boolean} */
        this._closed = false;
    }

    /**
     * @returns {boolean}
     */
    usedPackedBlockReferences() {
        return this._usedPackedBlockReferences;
    }

    /**
     * @param {string} dictionary
     * @param {Uint8Array[]} contentBytesList
     * @param {string|null} compressionDictName
     * @returns {Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, compressedBytes: number, uncompressedBytes: number, packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null>}
     */
    async append(dictionary, contentBytesList, compressionDictName) {
        if (this._closed) { throw new Error('Term content block import session is closed'); }
        const probes = this._smallInputProbeDictionaries;
        const allowSmallInput = (
            probes !== null && !this._blockEnabledDictionaries.has(dictionary) &&
            !probes.has(dictionary) && contentBytesList.some(({byteLength}) => byteLength > 0)
        );
        if (allowSmallInput) { probes.add(dictionary); }
        const useInline = this._inlineBlockDictionaries.has(dictionary);
        const usePacked = this._packedBlockDictionaries.has(dictionary);
        const result = useInline ?
            await this._store.tryAppend(
                contentBytesList,
                compressionDictName,
                this._blockEnabledDictionaries.has(dictionary),
                allowSmallInput,
                true,
                true,
            ) :
            (usePacked ?
                await this._store.tryAppend(
                    contentBytesList,
                    compressionDictName,
                    this._blockEnabledDictionaries.has(dictionary),
                    allowSmallInput,
                    true,
                ) :
                await this._store.tryAppend(
                    contentBytesList,
                    compressionDictName,
                    this._blockEnabledDictionaries.has(dictionary),
                    allowSmallInput,
                ));
        if (result !== null) {
            this._blockEnabledDictionaries.add(dictionary);
            if (isRawTermContentInlineBlockDictName(result.contentDictName) || isRawTermContentPackedBlockDictName(result.contentDictName)) {
                this._usedPackedBlockReferences = true;
            }
            this._rememberInlineBlockHeaders(result);
        }
        return result;
    }

    /**
     * @param {string} dictionary
     * @param {Uint8Array} sourceBytes
     * @param {Uint32Array} sourceOffsets
     * @param {Uint32Array} sourceLengths
     * @param {string|null} compressionDictName
     * @returns {Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, compressedBytes: number, uncompressedBytes: number, packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null>}
     */
    async appendSpans(dictionary, sourceBytes, sourceOffsets, sourceLengths, compressionDictName) {
        if (this._closed) { throw new Error('Term content block import session is closed'); }
        const probes = this._smallInputProbeDictionaries;
        const allowSmallInput = (
            probes !== null && !this._blockEnabledDictionaries.has(dictionary) &&
            !probes.has(dictionary) && sourceLengths.some((length) => length > 0)
        );
        if (allowSmallInput) { probes.add(dictionary); }
        const useInline = this._inlineBlockDictionaries.has(dictionary);
        const usePacked = this._packedBlockDictionaries.has(dictionary);
        const result = useInline ?
            await this._store.tryAppendSpans(
                sourceBytes,
                sourceOffsets,
                sourceLengths,
                compressionDictName,
                this._blockEnabledDictionaries.has(dictionary),
                allowSmallInput,
                true,
                true,
            ) :
            (usePacked ?
                await this._store.tryAppendSpans(
                    sourceBytes,
                    sourceOffsets,
                    sourceLengths,
                    compressionDictName,
                    this._blockEnabledDictionaries.has(dictionary),
                    allowSmallInput,
                    true,
                ) :
                await this._store.tryAppendSpans(
                    sourceBytes,
                    sourceOffsets,
                    sourceLengths,
                    compressionDictName,
                    this._blockEnabledDictionaries.has(dictionary),
                    allowSmallInput,
                ));
        if (result !== null) {
            this._blockEnabledDictionaries.add(dictionary);
            if (isRawTermContentInlineBlockDictName(result.contentDictName) || isRawTermContentPackedBlockDictName(result.contentDictName)) {
                this._usedPackedBlockReferences = true;
            }
            this._rememberInlineBlockHeaders(result);
        }
        return result;
    }

    /**
     * Appends MBC2-enveloped dictless blocks pre-compressed inside a parser worker.
     * @param {string} dictionary
     * @param {import('./zstd-term-content.js').PrecompressedTermContentBlocks} precompressed
     * @returns {Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, packedReferencesUsed: boolean, inlineBlockOffsetsUsed: boolean, columnarBlocks: boolean, blockCount: number, compressedBytes: number, uncompressedBytes: number, packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null>}
     */
    async appendPrecompressedBlocks(dictionary, precompressed) {
        if (this._closed) { throw new Error('Term content block import session is closed'); }
        const probes = this._smallInputProbeDictionaries;
        const allowSmallInput = (
            probes !== null && !this._blockEnabledDictionaries.has(dictionary) &&
            !probes.has(dictionary) && precompressed.uncompressedBytes > 0
        );
        if (allowSmallInput) { probes.add(dictionary); }
        const result = await this._store.tryAppendPrecompressedBlocks(
            precompressed,
            this._blockEnabledDictionaries.has(dictionary),
            allowSmallInput,
        );
        if (result !== null) {
            this._blockEnabledDictionaries.add(dictionary);
            if (isRawTermContentInlineBlockDictName(result.contentDictName)) {
                this._usedPackedBlockReferences = true;
                this._inlineBlockDictionaries.add(dictionary);
                this._packedBlockDictionaries.add(dictionary);
            } else if (isRawTermContentPackedBlockDictName(result.contentDictName)) {
                this._usedPackedBlockReferences = true;
                this._packedBlockDictionaries.add(dictionary);
            }
            this._rememberInlineBlockHeaders(result);
        }
        return result;
    }

    /**
     * Starts a shared-slab append when block storage was already selected or
     * the source itself has a conservative compressibility estimate. Stable
     * reference offsets are published before compression and physical append.
     * @param {string} dictionary
     * @param {Uint8Array} sourceBytes
     * @param {Uint32Array} sourceOffsets
     * @param {Uint32Array} sourceLengths
     * @param {string|null} compressionDictName
     * @returns {{storage: Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, singleReferenceSlab?: boolean}>, sourceConsumed: Promise<void>, completion: Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, compressedBytes: number, uncompressedBytes: number, packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number, initialSelectionSavingsMiss: boolean}>, initialSelection: boolean}|null}
     * @throws {Error} If the session is closed or the source spans are invalid.
     */
    tryBeginAppendSpans(dictionary, sourceBytes, sourceOffsets, sourceLengths, compressionDictName) {
        if (this._closed) { throw new Error('Term content block import session is closed'); }
        const force = this._blockEnabledDictionaries.has(dictionary);
        const useInline = this._inlineBlockDictionaries.has(dictionary);
        const usePacked = this._packedBlockDictionaries.has(dictionary);
        const operation = useInline ?
            this._store.tryBeginAppendSpans(
                sourceBytes,
                sourceOffsets,
                sourceLengths,
                compressionDictName,
                force,
                true,
                true,
            ) :
            (usePacked ?
                this._store.tryBeginAppendSpans(
                    sourceBytes,
                    sourceOffsets,
                    sourceLengths,
                    compressionDictName,
                    force,
                    true,
                ) :
                this._store.tryBeginAppendSpans(
                    sourceBytes,
                    sourceOffsets,
                    sourceLengths,
                    compressionDictName,
                    force,
                ));
        if (operation !== null) {
            this._blockEnabledDictionaries.add(dictionary);
            if (useInline) {
                const trackedCompletion = operation.completion.then((result) => {
                    this._rememberInlineBlockHeaders(result);
                    return result;
                });
                void trackedCompletion.catch(() => {});
                return {...operation, completion: trackedCompletion, initialSelection: !force};
            }
        }
        return operation === null ? null : {...operation, initialSelection: !force};
    }

    /**
     * Records 16-byte `raw-block-v4` block headers written in this session so
     * cross-chunk dedup aliasing can compact remote slots without OPFS reads.
     * @param {{contentDictName: string, inlineHeaderBaseSlot?: number, inlineHeaderSlab?: Uint8Array, inlineHeaderPadBytes?: number, inlineHeaderCount?: number}} result
     */
    _rememberInlineBlockHeaders(result) {
        if (
            typeof result.inlineHeaderBaseSlot !== 'number' ||
            !(result.inlineHeaderSlab instanceof Uint8Array) ||
            typeof result.inlineHeaderPadBytes !== 'number' ||
            typeof result.inlineHeaderCount !== 'number'
        ) {
            return;
        }
        const {inlineHeaderBaseSlot, inlineHeaderSlab, inlineHeaderPadBytes, inlineHeaderCount} = result;
        for (let b = 0; b < inlineHeaderCount; ++b) {
            const off = inlineHeaderPadBytes + (b * RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES);
            const copy = new Uint8Array(RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES);
            copy.set(inlineHeaderSlab.subarray(off, off + RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES));
            const slot = inlineHeaderBaseSlot + b;
            this._inlineHeaderBytesBySlot.set(slot, copy);
            this._store.cachePackedBlockHeader(slot * RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES, copy);
        }
    }

    /**
     * Fast synchronous check for whether a chunk's `raw-block-v4` offsets span
     * more than the 32-bit `contentOffsetDelta` window (e.g. cross-chunk dedup
     * or mixed inline + physical offsets).
     * @param {Float64Array} offsets
     * @param {string|(string|null)[]|null|undefined} dictNames
     * @param {Uint32Array|null} [activeIndexes=null]
     * @returns {boolean}
     */
    needsInlineBlockOffsetAliasing(offsets, dictNames, activeIndexes = null) {
        const uniformInline = typeof dictNames === 'string';
        if (uniformInline) {
            if (!isRawTermContentInlineBlockDictName(dictNames)) { return false; }
        } else if (!Array.isArray(dictNames)) {
            return false;
        }
        const scanLength = activeIndexes !== null ? activeIndexes.length : offsets.length;
        if (scanLength <= 1) { return false; }
        let minOffset = Number.POSITIVE_INFINITY;
        let maxOffset = Number.NEGATIVE_INFINITY;
        let hasInline = uniformInline;
        for (let k = 0; k < scanLength; ++k) {
            const i = activeIndexes !== null ? activeIndexes[k] : k;
            const off = offsets[i];
            if (off < 0) { continue; }
            if (!hasInline) {
                const name = /** @type {(string|null)[]} */ (dictNames)[i];
                if (typeof name === 'string' && isRawTermContentInlineBlockDictName(name)) {
                    hasInline = true;
                }
            }
            if (off < minOffset) { minOffset = off; }
            if (off > maxOffset) { maxOffset = off; }
        }
        return hasInline && minOffset !== Number.POSITIVE_INFINITY && (maxOffset - minOffset) > 0xfffffffe;
    }

    /**
     * Remaps `raw-block-v4` offsets when active offsets in a chunk span more
     * than the 32-bit delta window:
     * - Pure `raw-block-v4`: appends compact 16-byte header aliases into one
     *   contiguous header slab (zero block payload duplication).
     * - Mixed `raw-block-v4` + non-inline codecs: converts only the active
     *   `raw-block-v4` references in this chunk into 20-byte `raw-block-v2`
     *   direct block references at the physical OPFS tail (still zero block
     *   payload duplication).
     * @param {Float64Array} offsets
     * @param {string|(string|null)[]|null|undefined} dictNames
     * @param {Uint32Array|null} [activeIndexes=null]
     * @returns {Promise<{offsets: Float64Array, dictNames: string|(string|null)[]}|null>}
     */
    async aliasInlineBlockOffsetsIfNeeded(offsets, dictNames, activeIndexes = null) {
        if (!this.needsInlineBlockOffsetAliasing(offsets, dictNames, activeIndexes)) { return null; }
        const uniformInline = typeof dictNames === 'string';
        const scanLength = activeIndexes !== null ? activeIndexes.length : offsets.length;
        /** @type {Map<number, number>} */
        const slotToLocalIndex = new Map();
        /** @type {number[]} */
        const uniqueSlots = [];
        /** @type {number[]} */
        const inlineEntryIndexes = [];
        /** @type {Set<number>|null} */
        const seenActiveIndexes = activeIndexes !== null ? new Set() : null;
        let hasNonInline = false;
        let hasColumnar = false;
        for (let k = 0; k < scanLength; ++k) {
            const i = activeIndexes !== null ? activeIndexes[k] : k;
            if (seenActiveIndexes !== null) {
                if (seenActiveIndexes.has(i)) { continue; }
                seenActiveIndexes.add(i);
            }
            const off = offsets[i];
            if (off < 0) { continue; }
            const name = uniformInline ? /** @type {string} */ (dictNames) : /** @type {(string|null)[]} */ (dictNames)[i];
            if (!uniformInline && (typeof name !== 'string' || !isRawTermContentInlineBlockDictName(name))) {
                hasNonInline = true;
                continue;
            }
            if (typeof name === 'string' && isRawTermContentColumnarBlockDictName(name)) {
                hasColumnar = true;
            }
            inlineEntryIndexes.push(i);
            const slot = Math.floor(off / RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE);
            if (!slotToLocalIndex.has(slot)) {
                slotToLocalIndex.set(slot, uniqueSlots.length);
                uniqueSlots.push(slot);
            }
        }
        if (uniqueSlots.length === 0) { return null; }
        /** @type {Uint8Array[]} */
        const headers = new Array(uniqueSlots.length);
        for (let i = 0; i < uniqueSlots.length; ++i) {
            const slot = uniqueSlots[i];
            let bytes = this._inlineHeaderBytesBySlot.get(slot) ?? null;
            if (bytes === null) {
                bytes = await this._store.readPackedBlockHeaderBytes(slot * RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES);
                if (bytes === null) { return null; }
                this._inlineHeaderBytesBySlot.set(slot, bytes);
            }
            headers[i] = bytes;
        }
        if ((!hasNonInline || hasColumnar) && uniqueSlots.length <= RAW_TERM_CONTENT_INLINE_BLOCK_MAX_BATCH_BLOCKS) {
            const aliasBaseSlot = await this._store.appendInlineBlockHeaderAliases(headers);
            if (aliasBaseSlot !== null) {
                for (let i = 0; i < headers.length; ++i) {
                    const slot = aliasBaseSlot + i;
                    this._inlineHeaderBytesBySlot.set(slot, headers[i]);
                    this._store.cachePackedBlockHeader(slot * RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES, headers[i]);
                }
                const remapped = new Float64Array(offsets);
                for (let k = 0; k < inlineEntryIndexes.length; ++k) {
                    const i = inlineEntryIndexes[k];
                    const off = offsets[i];
                    const slot = Math.floor(off / RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE);
                    const entryOffset = off - (slot * RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE);
                    const localIndex = /** @type {number} */ (slotToLocalIndex.get(slot));
                    remapped[i] = ((aliasBaseSlot + localIndex) * RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE) + entryOffset;
                }
                return {
                    offsets: remapped,
                    dictNames: /** @type {string|(string|null)[]} */ (dictNames),
                };
            }
        }
        // Mixed inline + physical offsets (or > 4096 distinct inline slots in
        // one chunk): materialize 20-byte `raw-block-v2` direct references at
        // the physical OPFS tail so all offsets stay in physical byte space.
        // Columnar `raw-block-v5` uses entry indexes rather than byte offsets
        // and cannot be downgraded to `raw-block-v2`.
        for (let k = 0; k < inlineEntryIndexes.length; ++k) {
            const i = inlineEntryIndexes[k];
            const name = uniformInline ? dictNames : /** @type {(string|null)[]} */ (dictNames)[i];
            if (typeof name === 'string' && isRawTermContentColumnarBlockDictName(name)) {
                return null;
            }
        }
        const refSlab = new Uint8Array(inlineEntryIndexes.length * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
        const refView = new DataView(refSlab.buffer);
        for (let k = 0; k < inlineEntryIndexes.length; ++k) {
            const i = inlineEntryIndexes[k];
            const off = offsets[i];
            const slot = Math.floor(off / RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE);
            const entryOffset = off - (slot * RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE);
            const localIndex = /** @type {number} */ (slotToLocalIndex.get(slot));
            const decoded = decodeRawTermContentPackedBlockHeader(headers[localIndex], entryOffset, 1);
            if (decoded === null) { return null; }
            writeRawTermContentCompactBlockReference(
                refView,
                k * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES,
                decoded.blockOffset,
                decoded.blockCompressedLength,
                decoded.blockUncompressedLength,
                entryOffset,
            );
        }
        const appended = await this._store.appendRawBlockReferenceSlab(refSlab);
        if (appended === null) { return null; }
        const remappedOffsets = new Float64Array(offsets);
        /** @type {(string|null)[]} */
        const remappedDictNames = uniformInline ?
            new Array(offsets.length).fill(dictNames) :
            [...(/** @type {(string|null)[]} */ (dictNames))];
        for (let k = 0; k < inlineEntryIndexes.length; ++k) {
            const i = inlineEntryIndexes[k];
            const originalDictName = uniformInline ? dictNames : /** @type {(string|null)[]} */ (dictNames)[i];
            const compressionDictName = typeof originalDictName === 'string' ?
                getRawTermContentBlockCompressionDictName(originalDictName) :
                void 0;
            if (typeof compressionDictName === 'undefined') { return null; }
            remappedOffsets[i] = appended + (k * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
            remappedDictNames[i] = createRawTermContentCompactBlockDictName(compressionDictName);
        }
        return {offsets: remappedOffsets, dictNames: remappedDictNames};
    }

    /** */
    close() {
        this._closed = true;
        this._blockEnabledDictionaries.clear();
        this._packedBlockDictionaries.clear();
        this._inlineBlockDictionaries.clear();
        this._inlineHeaderBytesBySlot.clear();
        this._smallInputProbeDictionaries?.clear();
    }
}

export class ByteBoundedLruCache {
    /**
     * @param {number} maxBytes
     */
    constructor(maxBytes) {
        /** @type {number} */
        this._maxBytes = maxBytes;
        /** @type {Map<string, Uint8Array>} */
        this._values = new Map();
        /** @type {number} */
        this._bytes = 0;
    }

    /**
     * @returns {number}
     */
    get size() { return this._values.size; }
    /**
     * @returns {number}
     */
    get bytes() { return this._bytes; }
    /**
     * @returns {number}
     */
    get maxBytes() { return this._maxBytes; }

    /** */
    clear() {
        this._values.clear();
        this._bytes = 0;
    }

    /**
     * @param {string} key
     * @returns {Uint8Array|undefined}
     */
    get(key) {
        const value = this._values.get(key);
        if (typeof value === 'undefined') { return void 0; }
        this._values.delete(key);
        this._values.set(key, value);
        return value;
    }

    /**
     * @param {string} key
     * @param {Uint8Array} value
     */
    set(key, value) {
        if (value.byteLength > this._maxBytes) { return; }
        const previous = this._values.get(key);
        if (typeof previous !== 'undefined') { this._bytes -= previous.byteLength; }
        this._values.delete(key);
        this._values.set(key, value);
        this._bytes += value.byteLength;
        while (this._bytes > this._maxBytes && this._values.size > 0) {
            const first = this._values.entries().next();
            if (first.done) { break; }
            this._values.delete(first.value[0]);
            this._bytes -= first.value[1].byteLength;
        }
    }
}

export class TermContentBlockStore {
    /**
     * @param {import('./term-content-opfs-store.js').TermContentOpfsStore} contentStore
     * @param {{blockTargetBytes?: number, referencePackTargetBytes?: number, minInputBytes?: number, minSavingsRatio?: number, cacheMaxBytes?: number}} [options]
     */
    constructor(contentStore, options = {}) {
        /** @type {ReturnType<typeof snapshotTermBankExperiments>} */
        this._compressionExperiments = snapshotTermBankExperiments();
        /** @type {boolean} */
        this._allowSmallInitialImportBlocks = false;
        /** @type {import('./term-content-opfs-store.js').TermContentOpfsStore} */
        this._contentStore = contentStore;
        /** @type {number} */
        this._blockTargetBytes = options.blockTargetBytes ?? DEFAULT_BLOCK_TARGET_BYTES;
        /** @type {number} */
        this._referencePackTargetBytes = options.referencePackTargetBytes ?? DEFAULT_REFERENCE_PACK_TARGET_BYTES;
        /** @type {number} */
        this._minInputBytes = options.minInputBytes ?? DEFAULT_MIN_INPUT_BYTES;
        /** @type {number} */
        this._minSavingsRatio = options.minSavingsRatio ?? DEFAULT_MIN_SAVINGS_RATIO;
        /** @type {number} */
        this._cacheMaxBytes = options.cacheMaxBytes ?? DEFAULT_CACHE_MAX_BYTES;
        /** @type {ByteBoundedLruCache} */
        this._cache = new ByteBoundedLruCache(this._cacheMaxBytes);
        /** @type {Map<number, Uint8Array>} */
        this._packedBlockHeaderCache = new Map();
        /** @type {Map<string|symbol, Promise<Uint8Array|null>>} */
        this._inFlightBlocks = new Map();
        /** @type {((identity: TermContentFrameIdentity) => Promise<TermContentResolvedFrame|null>)|null} */
        this._onlineFrameResolver = null;
        /** @type {(() => boolean)|null} */
        this._isLegacyRoot = null;
        /** @type {(() => TermContentReadContext|null)|null} */
        this._readContextProvider = null;
        /** @type {number} */
        this._cacheGeneration = 0;
        /** @type {Record<string, unknown>|null} */
        this._lastError = null;
    }

    /**
     * @returns {TermContentBlockImportSession}
     */
    beginImportSession() {
        return new TermContentBlockImportSession(this, this._allowSmallInitialImportBlocks);
    }

    /**
     * @param {{preservePackedHeaders?: boolean}} [options]
     */
    clearCache(options = {}) {
        ++this._cacheGeneration;
        this._cache.clear();
        if (options.preservePackedHeaders !== true) {
            this._packedBlockHeaderCache.clear();
        }
        // Old readers retain their promises, but new readers must not join them.
        this._inFlightBlocks.clear();
    }

    /**
     * Registers a predicate reporting whether the database currently serves
     * the legacy (non-online-compaction) root so parallel cold block decode
     * remains safe when an online frame resolver is also attached.
     * @param {(() => boolean)|null} checker
     */
    setLegacyRootChecker(checker) {
        this._isLegacyRoot = checker;
    }

    /**
     * Caches a validated 16-byte packed block header for generation-scoped reuse
     * when no immutable online-compaction root is active.
     * @param {number} headerOffset
     * @param {Uint8Array} headerBytes
     */
    cachePackedBlockHeader(headerOffset, headerBytes) {
        if (this._packedBlockHeaderCache.size >= 65536) {
            const oldestKey = this._packedBlockHeaderCache.keys().next().value;
            if (typeof oldestKey !== 'undefined') {
                this._packedBlockHeaderCache.delete(oldestKey);
            }
        }
        const owned = (
            headerBytes.byteOffset === 0 &&
            headerBytes.byteLength === headerBytes.buffer.byteLength
        ) ?
            headerBytes :
            new Uint8Array(headerBytes);
        this._packedBlockHeaderCache.set(headerOffset, owned);
    }

    /**
     * @param {import('dictionary-importer').ImportExperiments & {rawTermBankSourceBytes?: number}} [options]
     */
    setCompressionExperiments(options = {}) {
        this._compressionExperiments = snapshotTermBankExperiments(options);
        const sourceBytes = options.rawTermBankSourceBytes;
        // Large imports can deduplicate a full parser group below the usual
        // probe threshold. One initial probe can avoid mixed codecs when later
        // groups refer back to those first contents. Measured compression
        // savings still decide whether block storage is selected.
        this._allowSmallInitialImportBlocks = (
            typeof sourceBytes === 'number' && Number.isSafeInteger(sourceBytes) &&
            sourceBytes >= MIN_SMALL_BLOCK_PROBE_SOURCE_BYTES
        );
    }

    /**
     * Installs the optional immutable physical-frame resolver. A null result
     * means the original OPFS content stream remains authoritative.
     * @param {(identity: TermContentFrameIdentity) => Promise<TermContentResolvedFrame|null>} resolver
     * @throws {TypeError} If the provider is not callable.
     */
    setOnlineFrameResolver(resolver) {
        if (typeof resolver !== 'function') { throw new TypeError('Online frame resolver must be callable'); }
        this._onlineFrameResolver = resolver;
    }

    /**
     * Acquires the request root synchronously, before reference I/O starts.
     * Logical decoded caches survive compression-only root publication.
     * @param {(() => TermContentReadContext|null)|null} provider
     * @throws {TypeError} If the provider is not callable.
     */
    setReadContextProvider(provider) {
        if (provider !== null && typeof provider !== 'function') { throw new TypeError('Content read context provider must be callable'); }
        this._readContextProvider = provider;
    }

    /**
     * @param {number} value
     * @throws {RangeError} If the byte target cannot be represented safely.
     */
    setBlockTargetBytes(value) {
        if (!Number.isSafeInteger(value) || value <= 0 || value > 0xffffffff) {
            throw new RangeError('Term content block target must be a positive 32-bit byte count');
        }
        this._blockTargetBytes = value;
    }

    /**
     * @returns {boolean}
     */
    supportsGenericSharedSpanReservation() {
        return this._compressionExperiments.experimentalGenericSpanCompression === true;
    }

    /**
     * Returns whether an inline packed block's 16-byte header is already cached
     * in memory, letting single-row lookups bypass `warmSlices()` safely.
     * @param {number} contentOffset
     * @param {string} contentDictName
     * @returns {boolean}
     */
    hasCachedInlineBlockHeader(contentOffset, contentDictName) {
        if (!isRawTermContentInlineBlockDictName(contentDictName)) { return false; }
        const decodedInline = decodeRawTermContentInlineBlockOffset(contentOffset);
        if (decodedInline === null) { return false; }
        return this._packedBlockHeaderCache.has(decodedInline.headerOffset);
    }

    /**
     * Reads one 16-byte packed block header directly from the backing store
     * (used only for cross-import `raw-block-v4` header aliasing).
     * @param {number} headerOffset
     * @returns {Promise<Uint8Array|null>}
     */
    async readPackedBlockHeaderBytes(headerOffset) {
        const cached = this._packedBlockHeaderCache.get(headerOffset);
        if (typeof cached !== 'undefined') { return cached; }
        /** @type {TermContentReadContext|null} */
        let readContext = null;
        try {
            readContext = this._readContextProvider?.() ?? null;
            const reader = readContext ?? this._contentStore;
            const bytes = await reader.readSlice(headerOffset, RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES);
            if (!(bytes instanceof Uint8Array) || bytes.byteLength !== RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES) {
                return null;
            }
            const copy = new Uint8Array(RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES);
            copy.set(bytes);
            return copy;
        } finally {
            readContext?.release();
        }
    }

    /**
     * Appends one slab of 20-byte `raw-block-v2` direct block references and
     * returns its physical OPFS base offset.
     * @param {Uint8Array} slab
     * @returns {Promise<number|null>}
     */
    async appendRawBlockReferenceSlab(slab) {
        if (slab.byteLength === 0) { return null; }
        const spans = await this._contentStore.appendBatch([slab]);
        if (!Array.isArray(spans) || spans.length !== 1 || !Number.isSafeInteger(spans[0].offset) || spans[0].offset < 0) {
            return null;
        }
        return spans[0].offset;
    }

    /**
     * Appends one 16-byte aligned slab of aliased `raw-block-v4` block headers
     * referencing already-stored compressed blocks.
     * @param {Uint8Array[]} headers
     * @returns {Promise<number|null>}
     */
    async appendInlineBlockHeaderAliases(headers) {
        const count = headers.length;
        if (count === 0 || count > RAW_TERM_CONTENT_INLINE_BLOCK_MAX_BATCH_BLOCKS) { return null; }
        let aliasBaseSlot = -1;
        await this._contentStore.appendBatchWithDerivedChunks(
            [new Uint8Array(0)],
            (primaryOffsets) => {
                const derivedStart = primaryOffsets[0];
                const padBytes = (RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES - (derivedStart % RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES)) % RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
                const headerBaseSlot = (derivedStart + padBytes) / RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
                if (
                    !Number.isSafeInteger(headerBaseSlot) ||
                    headerBaseSlot < 0 ||
                    headerBaseSlot + count - 1 > RAW_TERM_CONTENT_INLINE_BLOCK_MAX_HEADER_SLOT
                ) {
                    return [];
                }
                aliasBaseSlot = headerBaseSlot;
                const slab = new Uint8Array(padBytes + (count * RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES));
                for (let i = 0; i < count; ++i) {
                    slab.set(headers[i], padBytes + (i * RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES));
                }
                return [slab];
            },
        );
        return aliasBaseSlot >= 0 ? aliasBaseSlot : null;
    }

    /**
     * @returns {Record<string, unknown>}
     */
    getDiagnostics() {
        return {
            compressionExperiments: this._compressionExperiments,
            cacheEntries: this._cache.size,
            cacheBytes: this._cache.bytes,
            cacheMaxBytes: this._cacheMaxBytes,
            blockTargetBytes: this._blockTargetBytes,
            inFlightBlocks: this._inFlightBlocks.size,
            lastError: this._lastError === null ? null : {...this._lastError},
        };
    }

    /**
     * Returns canonical entry payload bytes for every stored representation.
     * @param {number} contentOffset
     * @param {number} contentLength
     * @param {string} contentDictName
     * @returns {Promise<Uint8Array|null>}
     */
    async read(contentOffset, contentLength, contentDictName) {
        const result = await this.readDetailed(contentOffset, contentLength, contentDictName);
        return result.status === 'ok' ? result.bytes : null;
    }

    /**
     * @param {number} contentOffset
     * @param {number} contentLength
     * @param {string} contentDictName
     * @returns {Promise<{status: 'ok', bytes: Uint8Array}|{status: 'temporarilyUnavailable'|'corrupt', reason: string}>}
     */
    async readDetailed(contentOffset, contentLength, contentDictName) {
        const generation = this._cacheGeneration;
        for (let attempt = 0; attempt < 2; ++attempt) {
            /** @type {TermContentReadContext|null} */
            let readContext = null;
            try {
                readContext = this._readContextProvider?.() ?? null;
                const result = await this._readDetailed(contentOffset, contentLength, contentDictName, readContext);
                this._assertReadGeneration(generation);
                return result;
            } catch (error) {
                if (generation !== this._cacheGeneration) { return this._createInvalidatedReadFailure(); }
                const failure = this._createReadFailure(error);
                if (attempt === 0 && failure.status === 'corrupt' && readContext?.isCurrentRange &&
                (RAW_CONTENT_SELECTORS.has(contentDictName) || typeof getRawTermContentBlockCompressionDictName(contentDictName) !== 'undefined')) {
                    try {
                        if (isRawTermContentInlineBlockDictName(contentDictName)) {
                            const inlineDecoded = decodeRawTermContentInlineBlockOffset(contentOffset);
                            if (inlineDecoded !== null) {
                                const headerCurrent = await readContext.isCurrentRange(inlineDecoded.headerOffset, RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES);
                                this._assertReadGeneration(generation);
                                if (!headerCurrent) { continue; }
                            }
                        } else {
                            const current = await readContext.isCurrentRange(contentOffset, this._getReferenceReadLength(contentLength, contentDictName));
                            this._assertReadGeneration(generation);
                            if (!current) { continue; }
                            const failedHeaderOffset = (
                                typeof error === 'object' && error !== null && 'packedHeaderOffset' in error &&
                                typeof Reflect.get(error, 'packedHeaderOffset') === 'number'
                            ) ?
                                /** @type {number} */ (Reflect.get(error, 'packedHeaderOffset')) :
                                null;
                            if (failedHeaderOffset !== null) {
                                const headerCurrent = await readContext.isCurrentRange(failedHeaderOffset, RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES);
                                this._assertReadGeneration(generation);
                                if (!headerCurrent) { continue; }
                            }
                        }
                    } catch (currentError) { return this._createReadFailure(currentError); }
                }
                return failure;
            } finally {
                readContext?.release();
            }
        }
        return this._createInvalidatedReadFailure();
    }

    /**
     * Reads a verification wave while loading each referenced compressed block
     * once. Results preserve request order and every started operation settles
     * before this method returns.
     * @param {Array<{contentOffset: number, contentLength: number, contentDictName: string}>} requests
     * @returns {Promise<Array<{status: 'ok', bytes: Uint8Array}|{status: 'temporarilyUnavailable'|'corrupt', reason: string}>>}
     */
    async readDetailedBatch(requests) {
        const generation = this._cacheGeneration;
        for (let attempt = 0; attempt < 2; ++attempt) {
            /** @type {TermContentReadContext|null} */
            let readContext = null;
            try {
                readContext = this._readContextProvider?.() ?? null;
                /** @type {Map<number, number>} */
                const failedPackedHeaderOffsets = new Map();
                const results = await this._readDetailedBatch(requests, readContext, failedPackedHeaderOffsets);
                if (attempt === 0 && readContext?.isCurrentRange && results.some((result) => result.status === 'corrupt')) {
                    const context = readContext;
                    const checks = await Promise.allSettled(results.map(async (result, index) => {
                        if (result.status !== 'corrupt') { return true; }
                        const request = requests[index];
                        if (!RAW_CONTENT_SELECTORS.has(request.contentDictName) &&
                        typeof getRawTermContentBlockCompressionDictName(request.contentDictName) === 'undefined') { return true; }
                        if (isRawTermContentInlineBlockDictName(request.contentDictName)) {
                            const inlineDecoded = decodeRawTermContentInlineBlockOffset(request.contentOffset);
                            if (inlineDecoded === null) { return true; }
                            return await context.isCurrentRange?.(inlineDecoded.headerOffset, RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES);
                        }
                        const refCurrent = await context.isCurrentRange?.(
                            request.contentOffset,
                            this._getReferenceReadLength(request.contentLength, request.contentDictName),
                        );
                        if (refCurrent === false) { return false; }
                        const headerOffset = failedPackedHeaderOffsets.get(index);
                        if (typeof headerOffset === 'number') {
                            return await context.isCurrentRange?.(headerOffset, RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES);
                        }
                        return refCurrent;
                    }));
                    this._assertReadGeneration(generation);
                    let retry = false;
                    for (let index = 0; index < checks.length; ++index) {
                        const check = checks[index];
                        if (check.status === 'rejected') {
                            results[index] = this._createReadFailure(check.reason);
                        } else
                            if (check.value === false) {
                                retry = true;
                            }
                    }
                    if (retry) { continue; }
                }
                return results;
            } catch (error) {
                return requests.map(() => this._createReadFailure(error));
            } finally {
                readContext?.release();
            }
        }
        return requests.map(() => this._createInvalidatedReadFailure());
    }

    /**
     * Decodes an explicitly typed block, legacy entry or shared artifact under
     * one leased root. Raw-v4 per-entry headers use readDetailed instead.
     * @param {TermContentFrameIdentity} identity
     * @returns {Promise<{status: 'ok', bytes: Uint8Array}|{status: 'temporarilyUnavailable'|'corrupt', reason: string, cause?: unknown}>}
     */
    async readDecodedFrameDetailed(identity) {
        const generation = this._cacheGeneration;
        /** @type {TermContentReadContext|null} */
        let readContext = null;
        try {
            readContext = this._readContextProvider?.() ?? null;
            const bytes = await this._getOrLoadFrame(this._createFrameCacheKey(identity), identity, {
                contentOffset: identity.logicalOffset,
                contentLength: identity.recordLength,
                contentDictName: identity.originalCodecId ?? '',
            }, readContext);
            this._assertReadGeneration(generation);
            if (bytes === null) { throw new TermContentReadError('temporarilyUnavailable', 'Term content frame could not be loaded'); }
            return {status: 'ok', bytes};
        } catch (error) {
            if (generation !== this._cacheGeneration) { return this._createInvalidatedReadFailure(); }
            const failure = this._createReadFailure(error);
            return error instanceof Error && typeof error.cause !== 'undefined' ? {...failure, cause: error.cause} : failure;
        } finally { readContext?.release(); }
    }

    /**
     * @param {number} length
     * @param {string} dictName
     * @returns {number}
     */
    _getReferenceReadLength(length, dictName) {
        return getRawTermContentBlockReferenceBytes(dictName) ?? length;
    }

    /**
     * @param {Array<{contentOffset: number, contentLength: number, contentDictName: string}>} requests
     * @param {TermContentReadContext|null} readContext
     * @param {Map<number, number>|null} [failedPackedHeaderOffsets]
     * @returns {Promise<Array<{status: 'ok', bytes: Uint8Array}|{status: 'temporarilyUnavailable'|'corrupt', reason: string}>>}
     */
    async _readDetailedBatch(requests, readContext, failedPackedHeaderOffsets = null) {
        const generation = this._cacheGeneration;
        const results = new Array(requests.length);
        /** @type {Array<{index: number, request: {contentOffset: number, contentLength: number, contentDictName: string}, kind: 'raw'|'legacy-block'|'compact-block'|'packed-block', compressionDictName: string|null|undefined, sliceLength: number}>} */
        const sliceRequests = [];
        /** @type {Array<{index: number, request: {contentOffset: number, contentLength: number, contentDictName: string}}>} */
        const rawRequests = [];
        /** @type {Array<{index: number, request: {contentOffset: number, contentLength: number, contentDictName: string}}>} */
        const legacyRequests = [];
        /** @type {Array<{index: number, request: {contentOffset: number, contentLength: number, contentDictName: string}, compressionDictName: string|null, headerOffset: number, entryOffset: number}>} */
        const inlineHeaderLookups = [];
        for (let index = 0; index < requests.length; ++index) {
            const request = requests[index];
            const {contentLength, contentDictName} = request;
            const compressionDictName = getRawTermContentBlockCompressionDictName(contentDictName);
            if (typeof compressionDictName === 'undefined') {
                if (!RAW_CONTENT_SELECTORS.has(contentDictName)) {
                    legacyRequests.push({index, request});
                    continue;
                }
                if (readContext === null) {
                    // Preserve the existing bulk read path when no immutable root is active.
                    sliceRequests.push({index, request, kind: 'raw', compressionDictName, sliceLength: contentLength});
                    continue;
                }
                rawRequests.push({index, request});
                continue;
            }
            if (isRawTermContentInlineBlockDictName(contentDictName)) {
                const decodedInline = decodeRawTermContentInlineBlockOffset(request.contentOffset);
                if (decodedInline === null) {
                    this._recordInvalidReference(request.contentOffset, contentLength, contentDictName, new Uint8Array(0), null);
                    results[index] = {status: 'corrupt', reason: 'Term content block reference is invalid'};
                    continue;
                }
                inlineHeaderLookups.push({
                    index,
                    request,
                    compressionDictName,
                    headerOffset: decodedInline.headerOffset,
                    entryOffset: decodedInline.entryOffset,
                });
                continue;
            }
            const packed = isRawTermContentPackedBlockDictName(contentDictName);
            const compact = !packed && (
                contentDictName === RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX ||
                contentDictName.startsWith(`${RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX}:`)
            );
            sliceRequests.push({
                index,
                request,
                kind: packed ? 'packed-block' : (compact ? 'compact-block' : 'legacy-block'),
                compressionDictName,
                sliceLength: packed ?
                    RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES :
                    (compact ? RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES : RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES),
            });
        }

        const sliceResults = sliceRequests.length === 0 ?
            [] :
            await (readContext ?? this._contentStore).readSlicesDetailed(sliceRequests.map(({request, sliceLength}) => ({
                offset: request.contentOffset,
                length: sliceLength,
            })));
        if (generation !== this._cacheGeneration) {
            return requests.map(() => this._createInvalidatedReadFailure());
        }
        if (sliceResults.length !== sliceRequests.length) {
            throw new Error('Term content batch read returned an invalid result count');
        }
        /** @type {Map<string, {cacheKey: string, reference: {blockOffset: number, blockCompressedLength: number, blockUncompressedLength: number, entryOffset: number, entryLength: number}, compressionDictName: string|null, context: {contentOffset: number, contentLength: number, contentDictName: string}, entries: Array<{index: number, reference: {blockOffset: number, blockCompressedLength: number, blockUncompressedLength: number, entryOffset: number, entryLength: number}}>} >} */
        const groups = new Map();
        /** @type {Array<{index: number, request: {contentOffset: number, contentLength: number, contentDictName: string}, compressionDictName: string|null, headerOffset: number, entryOffset: number}>} */
        const packedHeaderLookups = [];
        /** @type {Map<number, number>} */
        const uniqueHeaderIndexByOffset = new Map();
        /** @type {Array<{offset: number, length: number}>} */
        const uniqueHeaderSlices = [];
        const addGroupEntry = (
            /** @type {number} */ index,
            /** @type {{contentOffset: number, contentLength: number, contentDictName: string}} */ request,
            /** @type {string|null} */ compressionDictName,
            /** @type {{blockOffset: number, blockCompressedLength: number, blockUncompressedLength: number, entryOffset: number, entryLength: number}} */ reference,
        ) => {
            const cacheKey = this._createBlockCacheKey(request.contentDictName, reference);
            let group = groups.get(cacheKey);
            if (typeof group === 'undefined') {
                group = {
                    cacheKey,
                    reference,
                    compressionDictName,
                    context: {
                        contentOffset: request.contentOffset,
                        contentLength: request.contentLength,
                        contentDictName: request.contentDictName,
                    },
                    entries: [],
                };
                groups.set(cacheKey, group);
            }
            group.entries.push({index, reference});
        };
        for (const lookup of inlineHeaderLookups) {
            const cachedHeader = readContext === null ? this._packedBlockHeaderCache.get(lookup.headerOffset) : void 0;
            if (typeof cachedHeader !== 'undefined') {
                const reference = decodeRawTermContentPackedBlockHeader(
                    cachedHeader,
                    lookup.entryOffset,
                    lookup.request.contentLength,
                );
                if (reference === null || reference.entryLength !== lookup.request.contentLength) {
                    failedPackedHeaderOffsets?.set(lookup.index, lookup.headerOffset);
                    this._recordInvalidReference(
                        lookup.request.contentOffset,
                        lookup.request.contentLength,
                        lookup.request.contentDictName,
                        cachedHeader,
                        reference,
                    );
                    results[lookup.index] = {status: 'corrupt', reason: 'Term content block reference is invalid'};
                    continue;
                }
                addGroupEntry(lookup.index, lookup.request, lookup.compressionDictName, reference);
                continue;
            }
            if (!uniqueHeaderIndexByOffset.has(lookup.headerOffset)) {
                uniqueHeaderIndexByOffset.set(lookup.headerOffset, uniqueHeaderSlices.length);
                uniqueHeaderSlices.push({offset: lookup.headerOffset, length: RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES});
            }
            packedHeaderLookups.push(lookup);
        }
        for (let i = 0; i < sliceRequests.length; ++i) {
            const {index, request, kind, compressionDictName} = sliceRequests[i];
            const {contentOffset, contentLength, contentDictName} = request;
            const sliceResult = sliceResults[i];
            if (sliceResult.status === 'error') {
                results[index] = this._createReadFailure(sliceResult.error);
                continue;
            }
            if (sliceResult.status === 'unavailable') {
                results[index] = {
                    status: 'temporarilyUnavailable',
                    reason: kind === 'raw' ?
                        'Term content could not be read from OPFS' :
                        'Term content block reference could not be read from OPFS',
                };
                continue;
            }
            const referenceBytes = sliceResult.bytes;
            if (kind === 'raw' || typeof compressionDictName === 'undefined') {
                results[index] = {status: 'ok', bytes: referenceBytes};
                continue;
            }
            if (kind === 'packed-block') {
                const decodedWord = decodeRawTermContentPackedBlockReferenceWord(referenceBytes, contentOffset);
                if (decodedWord === null) {
                    this._recordInvalidReference(contentOffset, contentLength, contentDictName, referenceBytes, null);
                    results[index] = {status: 'corrupt', reason: 'Term content block reference is invalid'};
                    continue;
                }
                const cachedHeader = readContext === null ? this._packedBlockHeaderCache.get(decodedWord.headerOffset) : void 0;
                if (cachedHeader instanceof Uint8Array) {
                    const cachedReference = decodeRawTermContentPackedBlockHeader(cachedHeader, decodedWord.entryOffset, contentLength);
                    if (cachedReference !== null && cachedReference.entryLength === contentLength) {
                        addGroupEntry(index, request, compressionDictName, cachedReference);
                        continue;
                    }
                }
                if (!uniqueHeaderIndexByOffset.has(decodedWord.headerOffset)) {
                    uniqueHeaderIndexByOffset.set(decodedWord.headerOffset, uniqueHeaderSlices.length);
                    uniqueHeaderSlices.push({offset: decodedWord.headerOffset, length: RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES});
                }
                packedHeaderLookups.push({
                    index,
                    request,
                    compressionDictName,
                    headerOffset: decodedWord.headerOffset,
                    entryOffset: decodedWord.entryOffset,
                });
                continue;
            }
            const reference = kind === 'compact-block' ?
                decodeRawTermContentCompactBlockReference(referenceBytes, contentLength) :
                decodeRawTermContentBlockReference(referenceBytes);
            if (reference === null || reference.entryLength !== contentLength) {
                this._recordInvalidReference(contentOffset, contentLength, contentDictName, referenceBytes, reference);
                results[index] = {status: 'corrupt', reason: 'Term content block reference is invalid'};
                continue;
            }
            addGroupEntry(index, request, compressionDictName, reference);
        }
        if (packedHeaderLookups.length > 0) {
            const headerResults = await (readContext ?? this._contentStore).readSlicesDetailed(uniqueHeaderSlices);
            if (generation !== this._cacheGeneration) {
                return requests.map(() => this._createInvalidatedReadFailure());
            }
            if (headerResults.length !== uniqueHeaderSlices.length) {
                throw new Error('Term content packed header batch read returned an invalid result count');
            }
            for (const lookup of packedHeaderLookups) {
                const headerIdx = /** @type {number} */ (uniqueHeaderIndexByOffset.get(lookup.headerOffset));
                const headerResult = headerResults[headerIdx];
                if (headerResult.status === 'error') {
                    failedPackedHeaderOffsets?.set(lookup.index, lookup.headerOffset);
                    results[lookup.index] = this._createReadFailure(headerResult.error);
                    continue;
                }
                if (headerResult.status === 'unavailable') {
                    results[lookup.index] = {
                        status: 'temporarilyUnavailable',
                        reason: 'Term content block reference could not be read from OPFS',
                    };
                    continue;
                }
                const reference = decodeRawTermContentPackedBlockHeader(
                    headerResult.bytes,
                    lookup.entryOffset,
                    lookup.request.contentLength,
                );
                if (reference === null || reference.entryLength !== lookup.request.contentLength) {
                    failedPackedHeaderOffsets?.set(lookup.index, lookup.headerOffset);
                    this._recordInvalidReference(
                        lookup.request.contentOffset,
                        lookup.request.contentLength,
                        lookup.request.contentDictName,
                        headerResult.bytes,
                        reference,
                    );
                    results[lookup.index] = {status: 'corrupt', reason: 'Term content block reference is invalid'};
                    continue;
                }
                if (readContext === null) {
                    this.cachePackedBlockHeader(lookup.headerOffset, headerResult.bytes);
                }
                addGroupEntry(lookup.index, lookup.request, lookup.compressionDictName, reference);
            }
        }

        const groupList = [...groups.values()];
        /** @type {Array<PromiseSettledResult<Uint8Array>>|null} */
        let preloadedGroupSettled = null;
        const hasParallelDecode = (
            Object.hasOwn(zstdTermContent, 'getReadyTermContentDecodeWorkerCount') &&
            typeof zstdTermContent.getReadyTermContentDecodeWorkerCount === 'function' &&
            zstdTermContent.getReadyTermContentDecodeWorkerCount() > 0 &&
            Object.hasOwn(zstdTermContent, 'decompressTermContentZstdBatchParallel') &&
            typeof zstdTermContent.decompressTermContentZstdBatchParallel === 'function'
        );
        const hasStreamingDecode = (
            hasParallelDecode &&
            Object.hasOwn(zstdTermContent, 'dispatchTermContentZstdDecodeWorker') &&
            typeof zstdTermContent.dispatchTermContentZstdDecodeWorker === 'function'
        );
        const hasLocalEnvelopeDecode = (
            Object.hasOwn(zstdTermContent, 'decompressEnvelopedTermContentZstd') &&
            typeof zstdTermContent.decompressEnvelopedTermContentZstd === 'function'
        );
        if (
            readContext === null &&
            (this._onlineFrameResolver === null || (typeof this._isLegacyRoot === 'function' && this._isLegacyRoot())) &&
            groupList.length > 0 &&
            (hasParallelDecode || hasLocalEnvelopeDecode)
        ) {
            /** @type {number[]} */
            const coldGroupIndices = [];
            /** @type {Array<PromiseSettledResult<Uint8Array>>} */
            const settled = new Array(groupList.length);
            for (let i = 0; i < groupList.length; ++i) {
                const {cacheKey} = groupList[i];
                const cached = this._cache.get(cacheKey);
                if (typeof cached !== 'undefined') {
                    settled[i] = {status: 'fulfilled', value: cached};
                } else if (!this._inFlightBlocks.has(`legacy:${cacheKey}`)) {
                    coldGroupIndices.push(i);
                }
            }
            if (coldGroupIndices.length > 0) {
                /** @type {Array<{key: string, promise: Promise<Uint8Array|null>, resolve: (value: Uint8Array|null) => void, resolvedValue: Uint8Array|null}>} */
                const registeredFlights = [];
                for (let ci = 0; ci < coldGroupIndices.length; ++ci) {
                    const {cacheKey} = groupList[coldGroupIndices[ci]];
                    const flightKey = `legacy:${cacheKey}`;
                    /** @type {(value: Uint8Array|null) => void} */
                    let resolveFlight = () => {};
                    /** @type {Promise<Uint8Array|null>} */
                    const flightPromise = new Promise((resolve) => { resolveFlight = resolve; });
                    this._inFlightBlocks.set(flightKey, flightPromise);
                    registeredFlights.push({key: flightKey, promise: flightPromise, resolve: resolveFlight, resolvedValue: null});
                }
                try {
                    /** @type {number[]} */
                    const decodePositions = [];
                    /** @type {Array<PromiseSettledResult<Uint8Array>>|null} */
                    let decodeResults = null;
                    const tryReadDirect = typeof this._contentStore.tryReadDirectColdSpanFromFile === 'function' ?
                        this._contentStore.tryReadDirectColdSpanFromFile.bind(this._contentStore) :
                        null;
                    let totalEstimatedUncompressed = 0;
                    for (let ci = 0; ci < coldGroupIndices.length; ++ci) {
                        totalEstimatedUncompressed += groupList[coldGroupIndices[ci]].reference.blockUncompressedLength;
                    }
                    let usedPipelinedDecode = false;
                    if (
                        hasStreamingDecode &&
                        tryReadDirect !== null &&
                        coldGroupIndices.length >= 2 &&
                        totalEstimatedUncompressed >= 384 * 1024
                    ) {
                        const coldSizes = coldGroupIndices.map((index) => groupList[index].reference.blockUncompressedLength);
                        const readyWorkerCount = zstdTermContent.getReadyTermContentDecodeWorkerCount();
                        /** @type {Set<number>} */
                        let localIndices;
                        if (!hasLocalEnvelopeDecode) {
                            localIndices = new Set();
                        } else if (
                            Object.hasOwn(zstdTermContent, 'selectLocalDecodeIndices') &&
                            typeof zstdTermContent.selectLocalDecodeIndices === 'function'
                        ) {
                            localIndices = zstdTermContent.selectLocalDecodeIndices(coldSizes, readyWorkerCount);
                        } else {
                            localIndices = new Set([zstdTermContent.selectLocalDecodeIndex(coldSizes, readyWorkerCount)]);
                        }
                        const tryReadNoCopy = typeof this._contentStore.tryReadDirectColdSpanNoCopy === 'function' ?
                            this._contentStore.tryReadDirectColdSpanNoCopy.bind(this._contentStore) :
                            null;
                        /** @type {Array<Uint8Array|null>} */
                        const noCopyBuffers = new Array(coldGroupIndices.length).fill(null);
                        let noCopyCount = 0;
                        /** @type {Array<Promise<Uint8Array|null>|null>} */
                        const directReads = new Array(coldGroupIndices.length).fill(null);
                        /** @type {boolean[]} */
                        const directOwned = new Array(coldGroupIndices.length).fill(false);
                        let directCount = 0;
                        for (let ci = 0; ci < coldGroupIndices.length; ++ci) {
                            const {reference} = groupList[coldGroupIndices[ci]];
                            if (localIndices.has(ci) && tryReadNoCopy !== null) {
                                const noCopy = tryReadNoCopy(reference.blockOffset, reference.blockCompressedLength);
                                if (noCopy !== null) {
                                    noCopyBuffers[ci] = noCopy;
                                    ++noCopyCount;
                                    continue;
                                }
                            }
                            const promise = tryReadDirect(reference.blockOffset, reference.blockCompressedLength);
                            if (promise !== null) {
                                directReads[ci] = promise;
                                directOwned[ci] = true;
                                ++directCount;
                            }
                        }
                        if (directCount > 0 || noCopyCount > 0) {
                            const canFallbackSlice = typeof this._contentStore.readSlicesDetailed === 'function';
                            for (let ci = 0; ci < coldGroupIndices.length; ++ci) {
                                if (directReads[ci] !== null || noCopyBuffers[ci] !== null) { continue; }
                                const {reference} = groupList[coldGroupIndices[ci]];
                                directReads[ci] = canFallbackSlice ?
                                    this._contentStore.readSlicesDetailed(
                                        [{offset: reference.blockOffset, length: reference.blockCompressedLength}],
                                        {bypassPageCache: true, preferExactFrame: true},
                                    ).then((res) => (res[0]?.status === 'ok' ? res[0].bytes : null)) :
                                    Promise.resolve(null);
                            }
                            usedPipelinedDecode = true;
                            let remoteRemaining = coldGroupIndices.length - localIndices.size;
                            /** @type {() => void} */
                            let resolveRemoteDispatched = () => {};
                            /** @type {Promise<void>} */
                            const allRemoteDispatched = remoteRemaining > 0 ?
                                new Promise((resolve) => { resolveRemoteDispatched = resolve; }) :
                                Promise.resolve();
                            const markRemoteDispatched = () => {
                                if (remoteRemaining <= 0) { return; }
                                --remoteRemaining;
                                if (remoteRemaining === 0) { resolveRemoteDispatched(); }
                            };
                            const pipelined = await Promise.all(directReads.map((readPromise, ci) => {
                                const isRemote = !localIndices.has(ci);
                                const noCopy = noCopyBuffers[ci];
                                if (!isRemote && noCopy !== null) {
                                    const {reference, compressionDictName} = groupList[coldGroupIndices[ci]];
                                    return (reference.blockUncompressedLength >= 256 * 1024 ? allRemoteDispatched : Promise.resolve()).then(() => {
                                        if (generation !== this._cacheGeneration) { return null; }
                                        try {
                                            const value = zstdTermContent.decompressEnvelopedTermContentZstd(noCopy, compressionDictName, {
                                                defaultHeapSize: reference.blockUncompressedLength,
                                                maxOutputSize: reference.blockUncompressedLength,
                                            });
                                            return /** @type {PromiseFulfilledResult<Uint8Array>} */ ({status: 'fulfilled', value});
                                        } catch (error) {
                                            return /** @type {PromiseRejectedResult} */ ({status: 'rejected', reason: error});
                                        }
                                    });
                                }
                                return /** @type {Promise<Uint8Array|null>} */ (readPromise).then(async (storedBlock) => {
                                    if (!(storedBlock instanceof Uint8Array) || generation !== this._cacheGeneration) {
                                        if (isRemote) { markRemoteDispatched(); }
                                        return null;
                                    }
                                    const {reference, compressionDictName} = groupList[coldGroupIndices[ci]];
                                    if (isRemote) {
                                        const workerPromise = zstdTermContent.dispatchTermContentZstdDecodeWorker({
                                            content: storedBlock,
                                            dictName: compressionDictName,
                                            verifyEnvelope: true,
                                            defaultHeapSize: reference.blockUncompressedLength,
                                            maxOutputSize: reference.blockUncompressedLength,
                                            transfer: directOwned[ci],
                                        });
                                        markRemoteDispatched();
                                        if (workerPromise !== null) {
                                            return await workerPromise;
                                        }
                                        if (!hasLocalEnvelopeDecode) { return null; }
                                        await allRemoteDispatched;
                                        if (generation !== this._cacheGeneration) { return null; }
                                    } else {
                                        // Only hold large local blocks until remote workers are
                                        // dispatched; tiny local blocks finish immediately.
                                        if (reference.blockUncompressedLength >= 256 * 1024) {
                                            await allRemoteDispatched;
                                        }
                                        if (generation !== this._cacheGeneration) { return null; }
                                    }
                                    if (!hasLocalEnvelopeDecode) { return null; }
                                    try {
                                        const value = zstdTermContent.decompressEnvelopedTermContentZstd(storedBlock, compressionDictName, {
                                            defaultHeapSize: reference.blockUncompressedLength,
                                            maxOutputSize: reference.blockUncompressedLength,
                                        });
                                        return /** @type {PromiseFulfilledResult<Uint8Array>} */ ({status: 'fulfilled', value});
                                    } catch (error) {
                                        return /** @type {PromiseRejectedResult} */ ({status: 'rejected', reason: error});
                                    }
                                }, () => {
                                    if (isRemote) { markRemoteDispatched(); }
                                    return null;
                                });
                            }));
                            if (generation !== this._cacheGeneration) {
                                return requests.map(() => this._createInvalidatedReadFailure());
                            }
                            /** @type {Array<PromiseSettledResult<Uint8Array>>} */
                            const collected = [];
                            for (let ci = 0; ci < pipelined.length; ++ci) {
                                const res = pipelined[ci];
                                if (res === null) { continue; }
                                decodePositions.push(ci);
                                collected.push(res);
                            }
                            decodeResults = collected;
                        }
                    }
                    if (!usedPipelinedDecode) {
                        /** @type {Array<Uint8Array|null>} */
                        const rawSlices = new Array(coldGroupIndices.length).fill(null);
                        /** @type {number[]} */
                        const asyncPositions = [];
                        /** @type {Array<{offset: number, length: number}>} */
                        const asyncSpans = [];
                        const canReadSync = typeof this._contentStore.tryReadSliceSync === 'function';
                        for (let ci = 0; ci < coldGroupIndices.length; ++ci) {
                            const {reference} = groupList[coldGroupIndices[ci]];
                            const syncBytes = canReadSync ?
                                this._contentStore.tryReadSliceSync(reference.blockOffset, reference.blockCompressedLength) :
                                null;
                            if (syncBytes instanceof Uint8Array) {
                                rawSlices[ci] = syncBytes;
                            } else {
                                asyncPositions.push(ci);
                                asyncSpans.push({offset: reference.blockOffset, length: reference.blockCompressedLength});
                            }
                        }
                        if (asyncSpans.length > 0 && typeof this._contentStore.readSlicesDetailed === 'function') {
                            const asyncResults = await this._contentStore.readSlicesDetailed(asyncSpans, {bypassPageCache: true, preferExactFrame: true});
                            if (generation !== this._cacheGeneration) {
                                return requests.map(() => this._createInvalidatedReadFailure());
                            }
                            for (let ai = 0; ai < asyncPositions.length; ++ai) {
                                const res = asyncResults[ai];
                                if (res?.status === 'ok') {
                                    rawSlices[asyncPositions[ai]] = res.bytes;
                                }
                            }
                        }
                        /** @type {Array<{content: Uint8Array, dictName: string|null, verifyEnvelope: boolean, defaultHeapSize?: number, maxOutputSize?: number, transfer?: boolean}>} */
                        const decodeRequests = [];
                        let totalUncompressedBytes = 0;
                        for (let ci = 0; ci < coldGroupIndices.length; ++ci) {
                            const storedBlock = rawSlices[ci];
                            if (!(storedBlock instanceof Uint8Array)) { continue; }
                            const {reference, compressionDictName} = groupList[coldGroupIndices[ci]];
                            totalUncompressedBytes += reference.blockUncompressedLength;
                            decodePositions.push(ci);
                            decodeRequests.push({
                                content: storedBlock,
                                dictName: compressionDictName,
                                verifyEnvelope: true,
                                defaultHeapSize: reference.blockUncompressedLength,
                                maxOutputSize: reference.blockUncompressedLength,
                                transfer: true,
                            });
                        }
                        if (
                            hasParallelDecode &&
                            decodeRequests.length >= 2 &&
                            totalUncompressedBytes >= 384 * 1024
                        ) {
                            decodeResults = await zstdTermContent.decompressTermContentZstdBatchParallel(decodeRequests);
                            if (generation !== this._cacheGeneration) {
                                return requests.map(() => this._createInvalidatedReadFailure());
                            }
                        } else if (decodeRequests.length > 0 && hasLocalEnvelopeDecode) {
                            decodeResults = decodeRequests.map((req) => {
                                try {
                                    const value = zstdTermContent.decompressEnvelopedTermContentZstd(req.content, req.dictName, {
                                        defaultHeapSize: req.defaultHeapSize,
                                        maxOutputSize: req.maxOutputSize,
                                    });
                                    return /** @type {PromiseFulfilledResult<Uint8Array>} */ ({status: 'fulfilled', value});
                                } catch (error) {
                                    return /** @type {PromiseRejectedResult} */ ({status: 'rejected', reason: error});
                                }
                            });
                        }
                    }
                    if (decodeResults !== null) {
                        for (let di = 0; di < decodePositions.length; ++di) {
                            const ci = decodePositions[di];
                            const groupIndex = coldGroupIndices[ci];
                            const {cacheKey, reference, context} = groupList[groupIndex];
                            const decodedResult = decodeResults[di];
                            if (decodedResult.status === 'fulfilled') {
                                const block = decodedResult.value;
                                if (block instanceof Uint8Array && block.byteLength === reference.blockUncompressedLength) {
                                    this._lastError = null;
                                    this._cache.set(cacheKey, block);
                                    registeredFlights[ci].resolvedValue = block;
                                    settled[groupIndex] = {status: 'fulfilled', value: block};
                                } else {
                                    settled[groupIndex] = {
                                        status: 'rejected',
                                        reason: new TermContentReadError('corrupt', 'Term content block decoded length does not match its reference'),
                                    };
                                }
                            } else {
                                const error = /** @type {unknown} */ (decodedResult.reason);
                                const envelopeError = error instanceof Error ? /** @type {unknown} */ (Reflect.get(error, 'envelopeError')) : void 0;
                                if (envelopeError === 'invalid') {
                                    settled[groupIndex] = {
                                        status: 'rejected',
                                        reason: new TermContentReadError('corrupt', 'Term content block checksum envelope is invalid'),
                                    };
                                } else if (envelopeError === 'checksum-mismatch' && error instanceof Error) {
                                    this._recordError('term-content-block-checksum-mismatch', {
                                        contentDictName: context.contentDictName,
                                        blockOffset: reference.blockOffset,
                                        expectedHash1: Reflect.get(error, 'expectedHash1'),
                                        expectedHash2: Reflect.get(error, 'expectedHash2'),
                                        actualHash1: Reflect.get(error, 'actualHash1'),
                                        actualHash2: Reflect.get(error, 'actualHash2'),
                                    });
                                    settled[groupIndex] = {
                                        status: 'rejected',
                                        reason: new TermContentReadError('corrupt', 'Term content block checksum does not match its stored payload'),
                                    };
                                } else {
                                    settled[groupIndex] = {
                                        status: 'rejected',
                                        reason: new TermContentReadError(
                                            isZstdResourceError(error) ? 'temporarilyUnavailable' : 'corrupt',
                                            'Term content block decompression failed',
                                            {cause: error},
                                        ),
                                    };
                                }
                            }
                        }
                        preloadedGroupSettled = settled;
                    }
                } finally {
                    for (const flight of registeredFlights) {
                        if (this._inFlightBlocks.get(flight.key) === flight.promise) {
                            this._inFlightBlocks.delete(flight.key);
                        }
                        flight.resolve(flight.resolvedValue);
                    }
                }
            }
        }
        const [groupSettled, legacySettled, rawResults] = await Promise.all([Promise.allSettled(groupList.map(async ({cacheKey, reference, compressionDictName, context}, i) => {
            const preloaded = preloadedGroupSettled?.[i];
            if (typeof preloaded !== 'undefined') {
                if (preloaded.status === 'fulfilled') { return preloaded.value; }
                throw preloaded.reason;
            }
            const cached = this._cache.get(cacheKey);
            if (typeof cached !== 'undefined') { return cached; }
            const block = await this._getOrLoadBlock(cacheKey, reference, compressionDictName, context, readContext);
            if (block === null) {
                throw new TermContentReadError('temporarilyUnavailable', 'Term content block could not be loaded');
            }
            return block;
        })),
        Promise.allSettled(legacyRequests.map(async ({request}) => await this._readLegacyEntry(request.contentOffset, request.contentLength, request.contentDictName, readContext))),
        this._readRawEntryBatch(rawRequests, readContext)]);
        if (generation !== this._cacheGeneration) {
            return requests.map(() => this._createInvalidatedReadFailure());
        }
        for (let i = 0; i < legacyRequests.length; ++i) {
            const settled = legacySettled[i];
            results[legacyRequests[i].index] = settled.status === 'rejected' ?
                this._createReadFailure(settled.reason) :
{status: 'ok', bytes: settled.value};
        }
        for (let i = 0; i < rawRequests.length; ++i) {
            results[rawRequests[i].index] = rawResults[i];
        }
        for (let i = 0; i < groupList.length; ++i) {
            const group = groupList[i];
            const settled = groupSettled[i];
            if (settled.status === 'rejected') {
                const failure = this._createReadFailure(settled.reason);
                for (const {index} of group.entries) { results[index] = failure; }
                continue;
            }
            const block = settled.value;
            /** @type {number[]|null} */
            let columnarPositions = null;
            /** @type {number[]|null} */
            let columnarEntryIndexes = null;
            for (let ge = 0; ge < group.entries.length; ++ge) {
                const {index, reference} = group.entries[ge];
                const request = requests[index];
                if (isRawTermContentColumnarBlockDictName(request.contentDictName)) {
                    if (group.entries.length >= 2) {
                        columnarPositions ??= [];
                        columnarEntryIndexes ??= [];
                        columnarPositions.push(ge);
                        columnarEntryIndexes.push(reference.entryOffset);
                        continue;
                    }
                    const entryBytes = extractColumnarContentBlockEntry(block, reference.entryOffset);
                    if (entryBytes === null) {
                        this._recordEntryBoundsError(request, reference, block.byteLength);
                        results[index] = {status: 'corrupt', reason: 'Term content columnar block entry is invalid'};
                        continue;
                    }
                    results[index] = {status: 'ok', bytes: entryBytes};
                    continue;
                }
                const entryEnd = reference.entryOffset + reference.entryLength;
                if (entryEnd > block.byteLength) {
                    this._recordEntryBoundsError(request, reference, block.byteLength);
                    results[index] = {status: 'corrupt', reason: 'Term content block entry is outside the decoded block'};
                    continue;
                }
                results[index] = {status: 'ok', bytes: block.subarray(reference.entryOffset, entryEnd)};
            }
            if (columnarPositions !== null && columnarEntryIndexes !== null) {
                const extracted = extractColumnarContentBlockEntries(block, columnarEntryIndexes);
                for (let ci = 0; ci < columnarPositions.length; ++ci) {
                    const {index, reference} = group.entries[columnarPositions[ci]];
                    const request = requests[index];
                    const entryBytes = extracted[ci];
                    if (entryBytes === null) {
                        this._recordEntryBoundsError(request, reference, block.byteLength);
                        results[index] = {status: 'corrupt', reason: 'Term content columnar block entry is invalid'};
                        continue;
                    }
                    results[index] = {status: 'ok', bytes: entryBytes};
                }
            }
        }
        return results;
    }

    /**
     * Keeps ordinary raw batch reads in one root-backed I/O batch. Only spans
     * with a published raw-entry override enter the frame decoder path.
     * @param {Array<{index: number, request: {contentOffset: number, contentLength: number, contentDictName: string}}>} requests
     * @param {TermContentReadContext|null} readContext
     * @returns {Promise<Array<{status: 'ok', bytes: Uint8Array}|{status: 'temporarilyUnavailable'|'corrupt', reason: string}>>}
     */
    async _readRawEntryBatch(requests, readContext) {
        if (requests.length === 0) { return []; }
        const findFrameOverride = readContext?.findFrameOverride;
        const matches = typeof findFrameOverride === 'function' ?
            await Promise.allSettled(requests.map(({request}) => findFrameOverride.call(readContext, {kind: 'raw-entry',
                logicalOffset: request.contentOffset,
                recordLength: request.contentLength,
                originalCodecId: null}))) :
            null;
        /** @type {Array<{index: number, request: {contentOffset: number, contentLength: number, contentDictName: string}}>} */
        const direct = [];
        /** @type {Array<{index: number, request: {contentOffset: number, contentLength: number, contentDictName: string}, identity: TermContentFrameIdentity}>} */
        const overridden = [];
        const results = new Array(requests.length);
        for (let i = 0; i < requests.length; ++i) {
            const {request} = requests[i];
            const match = matches?.[i];
            if (match?.status === 'rejected') {
                results[i] = this._createReadFailure(match.reason);
            } else if (typeof match === 'undefined' || match.value === null) {
                direct.push({index: i, request});
            } else {
                overridden.push({index: i, request, identity: match.value});
            }
        }
        const directSlices = direct.length === 0 ?
[] :
await (readContext ?? this._contentStore).readSlicesDetailed(direct.map(({request}) => ({
    offset: request.contentOffset,
    length: request.contentLength,
})));
        if (directSlices.length !== direct.length) { throw new Error('Raw content batch read returned an invalid result count'); }
        for (let i = 0; i < direct.length; ++i) {
            const slice = directSlices[i];
            results[direct[i].index] = slice.status === 'error' ?
                this._createReadFailure(slice.error) :
                (slice.status === 'unavailable' ?
                    {status: 'temporarilyUnavailable', reason: 'Term content could not be read from OPFS'} :
                    {status: 'ok', bytes: slice.bytes});
        }
        const settledOverrides = await Promise.allSettled(overridden.map(async ({request, identity}) => {
            const bytes = await this._getOrLoadFrame(
                JSON.stringify(['raw-entry', request.contentOffset, request.contentLength]),
                identity,
                {contentOffset: request.contentOffset, contentLength: request.contentLength, contentDictName: request.contentDictName},
                readContext,
            );
            if (!(bytes instanceof Uint8Array)) { throw new TermContentReadError('temporarilyUnavailable', 'Term content could not be read from OPFS'); }
            return bytes;
        }));
        for (let i = 0; i < settledOverrides.length; ++i) {
            const settled = settledOverrides[i];
            results[overridden[i].index] = settled.status === 'rejected' ?
                this._createReadFailure(settled.reason) :
{status: 'ok', bytes: settled.value};
        }
        return results;
    }

    /**
     * Reads (via cache, sync handle, or async slice) and validates a 16-byte
     * packed block header for either `raw-block-v3` or inline `raw-block-v4`/`v5`.
     * @param {number} headerOffset
     * @param {number} entryOffset
     * @param {number} contentOffset
     * @param {number} contentLength
     * @param {string} contentDictName
     * @param {TermContentReadContext|null} readContext
     * @param {number} generation
     * @returns {Promise<NonNullable<ReturnType<typeof decodeRawTermContentPackedBlockHeader>>>}
     */
    async _readAndDecodePackedBlockHeader(headerOffset, entryOffset, contentOffset, contentLength, contentDictName, readContext, generation) {
        let headerBytes = readContext === null ? (this._packedBlockHeaderCache.get(headerOffset) ?? null) : null;
        const fromCache = headerBytes !== null;
        if (headerBytes === null) {
            try {
                headerBytes = (
                    readContext === null && typeof this._contentStore.tryReadSliceSync === 'function' ?
                        this._contentStore.tryReadSliceSync(headerOffset, RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES) :
                        null
                ) ?? await (readContext ?? this._contentStore).readSlice(headerOffset, RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES);
            } catch (headerError) {
                if (typeof headerError === 'object' && headerError !== null) {
                    Reflect.set(headerError, 'packedHeaderOffset', headerOffset);
                }
                throw headerError;
            }
            this._assertReadGeneration(generation);
        }
        if (!(headerBytes instanceof Uint8Array)) {
            throw new TermContentReadError('temporarilyUnavailable', 'Term content block reference could not be read from OPFS');
        }
        const reference = decodeRawTermContentPackedBlockHeader(headerBytes, entryOffset, contentLength);
        if (reference === null || reference.entryLength !== contentLength) {
            this._recordInvalidReference(contentOffset, contentLength, contentDictName, headerBytes, reference);
            const invalidHeaderError = new TermContentReadError('corrupt', 'Term content block reference is invalid');
            Reflect.set(invalidHeaderError, 'packedHeaderOffset', headerOffset);
            throw invalidHeaderError;
        }
        if (!fromCache && readContext === null) {
            this.cachePackedBlockHeader(headerOffset, headerBytes);
        }
        return reference;
    }

    /**
     * @param {number} contentOffset
     * @param {number} contentLength
     * @param {string} contentDictName
     * @param {TermContentReadContext|null} [readContext]
     * @returns {Promise<{status: 'ok', bytes: Uint8Array}>}
     */
    async _readDetailed(contentOffset, contentLength, contentDictName, readContext = null) {
        const generation = this._cacheGeneration;
        const compressionDictName = getRawTermContentBlockCompressionDictName(contentDictName);
        if (typeof compressionDictName === 'undefined') {
            if (!RAW_CONTENT_SELECTORS.has(contentDictName)) {
                return {status: 'ok', bytes: await this._readLegacyEntry(contentOffset, contentLength, contentDictName, readContext)};
            }
            const bytes = await this._readRawEntry(contentOffset, contentLength, contentDictName, readContext);
            this._assertReadGeneration(generation);
            if (!(bytes instanceof Uint8Array)) {
                throw new TermContentReadError('temporarilyUnavailable', 'Term content could not be read from OPFS');
            }
            return {status: 'ok', bytes};
        }
        const inlineBlock = isRawTermContentInlineBlockDictName(contentDictName);
        let reference;
        if (inlineBlock) {
            const decodedInline = decodeRawTermContentInlineBlockOffset(contentOffset);
            if (decodedInline === null) {
                this._recordInvalidReference(contentOffset, contentLength, contentDictName, new Uint8Array(0), null);
                throw new TermContentReadError('corrupt', 'Term content block reference is invalid');
            }
            reference = await this._readAndDecodePackedBlockHeader(
                decodedInline.headerOffset,
                decodedInline.entryOffset,
                contentOffset,
                contentLength,
                contentDictName,
                readContext,
                generation,
            );
        } else {
            const packed = isRawTermContentPackedBlockDictName(contentDictName);
            const compact = !packed && (
                contentDictName === RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX ||
                contentDictName.startsWith(`${RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX}:`)
            );
            const referenceLength = packed ?
                RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES :
                (compact ? RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES : RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES);
            const referenceBytes = (
                readContext === null && typeof this._contentStore.tryReadSliceSync === 'function' ?
                    this._contentStore.tryReadSliceSync(contentOffset, referenceLength) :
                    null
            ) ?? await (readContext ?? this._contentStore).readSlice(contentOffset, referenceLength);
            this._assertReadGeneration(generation);
            if (!(referenceBytes instanceof Uint8Array)) {
                throw new TermContentReadError('temporarilyUnavailable', 'Term content block reference could not be read from OPFS');
            }
            if (packed) {
                const decodedWord = decodeRawTermContentPackedBlockReferenceWord(referenceBytes, contentOffset);
                if (decodedWord === null) {
                    this._recordInvalidReference(contentOffset, contentLength, contentDictName, referenceBytes, null);
                    throw new TermContentReadError('corrupt', 'Term content block reference is invalid');
                }
                reference = await this._readAndDecodePackedBlockHeader(
                    decodedWord.headerOffset,
                    decodedWord.entryOffset,
                    contentOffset,
                    contentLength,
                    contentDictName,
                    readContext,
                    generation,
                );
            } else {
                reference = compact ?
                    decodeRawTermContentCompactBlockReference(referenceBytes, contentLength) :
                    decodeRawTermContentBlockReference(referenceBytes);
                if (reference === null || reference.entryLength !== contentLength) {
                    this._recordInvalidReference(contentOffset, contentLength, contentDictName, referenceBytes, reference);
                    throw new TermContentReadError('corrupt', 'Term content block reference is invalid');
                }
            }
        }
        const cacheKey = this._createBlockCacheKey(contentDictName, reference);
        let block = this._cache.get(cacheKey);
        if (typeof block === 'undefined') {
            const loadedBlock = await this._getOrLoadBlock(cacheKey, reference, compressionDictName, {
                contentOffset,
                contentLength,
                contentDictName,
            }, readContext);
            this._assertReadGeneration(generation);
            if (loadedBlock === null) {
                throw new TermContentReadError('temporarilyUnavailable', 'Term content block could not be loaded');
            }
            block = loadedBlock;
        }
        if (isRawTermContentColumnarBlockDictName(contentDictName)) {
            const entryBytes = extractColumnarContentBlockEntry(block, reference.entryOffset);
            if (entryBytes === null) {
                this._recordEntryBoundsError({contentOffset, contentLength, contentDictName}, reference, block.byteLength);
                throw new TermContentReadError('corrupt', 'Term content columnar block entry is invalid');
            }
            return {status: 'ok', bytes: entryBytes};
        }
        const entryEnd = reference.entryOffset + reference.entryLength;
        if (entryEnd > block.byteLength) {
            this._recordEntryBoundsError({contentOffset, contentLength, contentDictName}, reference, block.byteLength);
            throw new TermContentReadError('corrupt', 'Term content block entry is outside the decoded block');
        }
        return {status: 'ok', bytes: block.subarray(reference.entryOffset, entryEnd)};
    }

    /**
     * Reads a raw selector under the same immutable root lease as compressed
     * frames. An unchanged root returns the original bytes; an online override
     * is decoded by _loadFrame before it reaches the existing raw parser.
     * @param {number} contentOffset
     * @param {number} contentLength
     * @param {string} contentDictName
     * @param {TermContentReadContext|null} readContext
     * @returns {Promise<Uint8Array>}
     */
    async _readRawEntry(contentOffset, contentLength, contentDictName, readContext) {
        const override = await readContext?.findFrameOverride?.({kind: 'raw-entry',
            logicalOffset: contentOffset,
            recordLength: contentLength,
            originalCodecId: null}) ?? null;
        const bytes = override === null ?
            await (readContext ?? this._contentStore).readSlice(contentOffset, contentLength) :
            await this._getOrLoadFrame(
                JSON.stringify(['raw-entry', contentOffset, contentLength]),
                override,
                {contentOffset, contentLength, contentDictName},
                readContext,
            );
        if (!(bytes instanceof Uint8Array)) {
            throw new TermContentReadError('temporarilyUnavailable', 'Term content could not be read from OPFS');
        }
        return bytes;
    }

    /**
     * Legacy record lengths do not define their compressed spans. Discover
     * exact frame boundaries without reading past the committed root.
     * @param {number} contentOffset
     * @param {number} contentLength
     * @param {string} contentDictName
     * @param {TermContentReadContext|null} readContext
     * @returns {Promise<Uint8Array>}
     * @param {boolean} [allowSourceRetry]
     */
    async _readLegacyEntry(contentOffset, contentLength, contentDictName, readContext, allowSourceRetry = true) {
        const generation = this._cacheGeneration;
        if (!Number.isSafeInteger(contentOffset) || contentOffset < 0 ||
        !Number.isSafeInteger(contentLength) || contentLength <= 0) {
            throw new TermContentReadError('corrupt', 'Legacy term content reference is invalid');
        }
        const cacheKey = JSON.stringify(['legacy-entry', contentOffset, contentLength, contentDictName]);
        const cached = this._cache.get(cacheKey);
        if (typeof cached !== 'undefined') { return cached; }
        const originalCodecId = getLegacyTermContentZstdCodecId(contentDictName);
        const query = {kind: /** @type {const} */ ('legacy-entry'), logicalOffset: contentOffset, recordLength: contentLength, originalCodecId};
        const metadataState = {lastRead: /** @type {{offset: number, length: number}|null} */ (null)};
        /** @type {TermContentFrameIdentity|null} */
        let initialOverride = null;
        let overrideKnown = false;
        try {
            if (readContext !== null && typeof readContext.findFrameOverride !== 'function') {
                throw new Error('Leased legacy frame identity lookup is unavailable');
            }
            let identity = await readContext?.findFrameOverride?.(query) ?? null;
            initialOverride = identity;
            overrideKnown = true;
            this._assertReadGeneration(generation);
            if (identity === null) {
                const highWater = readContext?.logicalHighWater ?? this._contentStore.getLogicalLength();
                const read = async (/** @type {number} */ offset, /** @type {number} */ length) => {
                    metadataState.lastRead = {offset, length};
                    const bytes = await (readContext ?? this._contentStore).readSlice(offset, length);
                    this._assertReadGeneration(generation);
                    if (!(bytes instanceof Uint8Array)) { throw new Error('Legacy frame metadata is temporarily unavailable'); }
                    return bytes;
                };
                try {
                    let cursor = await beginZstdFrameInspection(read, contentOffset, highWater);
                    if ((cursor.decodedLength ?? cursor.windowSize) > LEGACY_DECODE_MAX_BYTES) {
                        throw new TermContentReadError('temporarilyUnavailable', 'Legacy term content frame exceeds decoded resource admission');
                    }
                    let sourceStoredLength = null;
                    while (cursor.blocks < LEGACY_INSPECTION_MAX_BLOCKS && sourceStoredLength === null) {
                        const result = await advanceZstdFrameInspection(read, cursor, {maxBlockHeaders: 256});
                        cursor = result.cursor;
                        sourceStoredLength = result.sourceStoredLength;
                    }
                    if (sourceStoredLength === null || sourceStoredLength > LEGACY_DECODE_MAX_BYTES + 1024 * 1024) {
                        throw new TermContentReadError('temporarilyUnavailable', 'Legacy term content frame exceeds metadata resource admission');
                    }
                    identity = {...query, sourceStoredLength, expectedDecodedLength: null, originalEnvelope: 'none'};
                } catch (error) {
                    if (error instanceof ZstdFrameInspectionError) { throw new TermContentReadError('corrupt', error.message); }
                    throw error;
                }
            }
            const bytes = await this._getOrLoadFrame(cacheKey, identity, {contentOffset, contentLength, contentDictName}, readContext);
            if (bytes === null) { throw new TermContentReadError('temporarilyUnavailable', 'Legacy term content frame could not be loaded'); }
            return bytes;
        } catch (error) {
            const failure = this._createReadFailure(error);
            if (allowSourceRetry && failure.status === 'corrupt' && readContext !== null && initialOverride === null) {
                const current = this._readContextProvider?.() ?? null;
                try {
                    if (current !== null && current.rootKey !== readContext.rootKey) {
                        let changed = false;
                        const layoutId = /** @type {unknown} */ (error instanceof Error ? Reflect.get(error, 'layoutId') : void 0);
                        if (!overrideKnown && typeof layoutId === 'string' && readContext.isCurrentFrameLayout) {
                            changed = !await readContext.isCurrentFrameLayout({...query,
                                sourceStoredLength: 1,
                                expectedDecodedLength: null,
                                originalEnvelope: 'none'}, layoutId);
                        } else if (overrideKnown && initialOverride === null && current.findFrameOverride) {
                            const replacement = await current.findFrameOverride(query);
                            changed = replacement !== null;
                            if (!changed && metadataState.lastRead !== null && readContext.isCurrentRange) {
                                changed = !await readContext.isCurrentRange(metadataState.lastRead.offset, metadataState.lastRead.length);
                            }
                        }
                        this._assertReadGeneration(generation);
                        if (changed) {
                            return await this._readLegacyEntry(contentOffset, contentLength, contentDictName, current, false);
                        }
                    }
                } finally { current?.release(); }
            }
            throw error;
        }
    }

    /**
     * @param {TermContentFrameIdentity} identity
     * @returns {string}
     */
    _createFrameCacheKey(identity) {
        return JSON.stringify(['frame',
            identity.kind,
            identity.logicalOffset,
            identity.recordLength,
            identity.sourceStoredLength,
            identity.originalCodecId,
            identity.expectedDecodedLength,
            identity.originalEnvelope]);
    }

    /**
     * @returns {{status: 'temporarilyUnavailable', reason: string}}
     */
    _createInvalidatedReadFailure() {
        return {status: 'temporarilyUnavailable', reason: 'Term content changed during read'};
    }

    /**
     * @param {number} generation
     * @throws {TermContentReadError} If the read belongs to an invalidated generation.
     */
    _assertReadGeneration(generation) {
        if (generation !== this._cacheGeneration) {
            const {status, reason} = this._createInvalidatedReadFailure();
            throw new TermContentReadError(status, reason);
        }
    }

    /**
     * @param {unknown} error
     * @returns {{status: 'temporarilyUnavailable'|'corrupt', reason: string}}
     */
    _createReadFailure(error) {
        if (error instanceof TermContentReadError) {
            return {status: error.status, reason: error.message};
        }
        if (error instanceof TermContentIntegrityError) {
            return {status: 'corrupt', reason: error.message};
        }
        return {
            status: 'temporarilyUnavailable',
            reason: error instanceof Error ? error.message : String(error),
        };
    }

    /**
     * @param {string} contentDictName
     * @param {{blockOffset: number, blockCompressedLength: number, blockUncompressedLength: number}} reference
     * @returns {string}
     */
    _createBlockCacheKey(contentDictName, reference) {
        return `${contentDictName}:${reference.blockOffset}:${reference.blockCompressedLength}:${reference.blockUncompressedLength}`;
    }

    /**
     * @param {number} contentOffset
     * @param {number} contentLength
     * @param {string} contentDictName
     * @param {Uint8Array} referenceBytes
     * @param {{entryLength: number}|null} reference
     */
    _recordInvalidReference(contentOffset, contentLength, contentDictName, referenceBytes, reference) {
        this._recordError('term-content-block-reference-invalid', {
            contentOffset,
            contentLength,
            contentDictName,
            referencePrefix: [...referenceBytes.subarray(0, 8)],
            decodedEntryLength: reference?.entryLength ?? null,
        });
    }

    /**
     * @param {{contentOffset: number, contentLength: number, contentDictName: string}} request
     * @param {{entryOffset: number, entryLength: number}} reference
     * @param {number} blockLength
     */
    _recordEntryBoundsError({contentOffset, contentLength, contentDictName}, reference, blockLength) {
        this._recordError('term-content-block-entry-bounds-error', {
            contentOffset,
            contentLength,
            contentDictName,
            entryOffset: reference.entryOffset,
            entryLength: reference.entryLength,
            blockLength,
        });
    }

    /**
     * @param {string} cacheKey
     * @param {{blockOffset: number, blockCompressedLength: number, blockUncompressedLength: number}} reference
     * @param {string|null} compressionDictName
     * @param {{contentOffset: number, contentLength: number, contentDictName: string}} context
     * @param {TermContentReadContext|null} [readContext]
     * @returns {Promise<Uint8Array|null>}
     */
    async _getOrLoadBlock(cacheKey, reference, compressionDictName, context, readContext = null) {
        return await this._getOrLoadFrame(cacheKey, {
            kind: 'block',
            logicalOffset: reference.blockOffset,
            recordLength: reference.blockCompressedLength,
            sourceStoredLength: reference.blockCompressedLength,
            originalCodecId: getLegacyTermContentZstdCodecId(compressionDictName),
            expectedDecodedLength: reference.blockUncompressedLength,
            originalEnvelope: 'mbc2',
        }, context, readContext);
    }

    /**
     * @param {string} cacheKey
     * @param {TermContentFrameIdentity} identity
     * @param {{contentOffset: number, contentLength: number, contentDictName: string}} context
     * @param {TermContentReadContext|null} readContext
     * @returns {Promise<Uint8Array|null>}
     */
    async _getOrLoadFrame(cacheKey, identity, context, readContext) {
        const cached = this._cache.get(cacheKey);
        if (typeof cached !== 'undefined') { return cached; }
        const pendingKey = readContext === null ?
            `legacy:${cacheKey}` :
            (typeof readContext.rootKey === 'string' ? `root:${readContext.rootKey}:${cacheKey}` : Symbol(cacheKey));
        const pending = this._inFlightBlocks.get(pendingKey);
        if (typeof pending !== 'undefined') { return await pending; }
        const loaderContext = readContext?.fork() ?? null;
        const load = this._loadFrame(cacheKey, identity, context, loaderContext).finally(() => { loaderContext?.release(); });
        this._inFlightBlocks.set(pendingKey, load);
        try {
            return await load;
        } finally {
            if (this._inFlightBlocks.get(pendingKey) === load) { this._inFlightBlocks.delete(pendingKey); }
        }
    }

    /**
     * @param {string} cacheKey
     * @param {TermContentFrameIdentity} identity
     * @param {{contentOffset: number, contentLength: number, contentDictName: string}} context
     * @param {TermContentReadContext|null} [readContext]
     * @param {boolean} [allowSourceRetry]
     * @returns {Promise<Uint8Array|null>}
     */
    async _loadFrame(cacheKey, identity, context, readContext = null, allowSourceRetry = true) {
        const generation = this._cacheGeneration;
        /** @type {TermContentResolvedFrame|null} */
        let onlineFrame = null;
        try {
            onlineFrame = readContext !== null ?
await readContext.resolveFrame(identity) :
                (this._onlineFrameResolver === null ? null : await this._onlineFrameResolver(identity));
            this._assertReadGeneration(generation);
            const storedBlock = onlineFrame?.bytes ?? (
                readContext === null && typeof this._contentStore.tryReadSliceSync === 'function' ?
                    this._contentStore.tryReadSliceSync(identity.logicalOffset, identity.sourceStoredLength) :
                    null
            ) ?? (
                readContext === null && identity.kind === 'block' ?
                    await this._contentStore.readSlice(identity.logicalOffset, identity.sourceStoredLength, true) :
                    await (readContext ?? this._contentStore).readSlice(identity.logicalOffset, identity.sourceStoredLength)
            );
            // Check before integrity validation or publication: these bytes may belong
            // to a removed import whose offsets have already been reused.
            this._assertReadGeneration(generation);
            if (!(storedBlock instanceof Uint8Array)) {
                throw new TermContentReadError('temporarilyUnavailable', 'Compressed term content block could not be read from OPFS');
            }
            const storedEnvelope = onlineFrame?.envelope ?? identity.originalEnvelope;
            const codecId = onlineFrame === null ? identity.originalCodecId : onlineFrame.codecId;
            const envelopedDecompress = (
                Reflect.get(decompressTermContentZstd, 'supportsEnvelopedDecode') === true &&
                Object.hasOwn(zstdTermContent, 'decompressEnvelopedTermContentZstd') &&
                typeof zstdTermContent.decompressEnvelopedTermContentZstd === 'function'
            ) ?
                zstdTermContent.decompressEnvelopedTermContentZstd :
                null;
            const useNativeEnvelopedDecode = (
                storedEnvelope === 'mbc2' &&
                !(identity.kind === 'raw-entry' && codecId === null) &&
                envelopedDecompress !== null
            );
            const compressed = storedEnvelope === 'mbc2' ? storedBlock.subarray(TERM_CONTENT_BLOCK_ENVELOPE_BYTES) : storedBlock;
            if (!useNativeEnvelopedDecode && storedEnvelope === 'mbc2') {
                if (storedBlock.byteLength <= TERM_CONTENT_BLOCK_ENVELOPE_BYTES ||
                !TERM_CONTENT_BLOCK_ENVELOPE_MAGIC.every((value, index) => storedBlock[index] === value)) {
                    throw new TermContentReadError('corrupt', 'Term content block checksum envelope is invalid');
                }
                const storedBlockView = new DataView(storedBlock.buffer, storedBlock.byteOffset, storedBlock.byteLength);
                const expectedHash1 = storedBlockView.getUint32(4, true);
                const expectedHash2 = storedBlockView.getUint32(8, true);
                const [actualHash1, actualHash2] = hashTermEntryContentBytesPair(compressed);
                if (actualHash1 !== expectedHash1 || actualHash2 !== expectedHash2) {
                    this._recordError('term-content-block-checksum-mismatch', {
                        contentDictName: context.contentDictName,
                        blockOffset: identity.logicalOffset,
                        expectedHash1,
                        expectedHash2,
                        actualHash1,
                        actualHash2,
                    });
                    throw new TermContentReadError('corrupt', 'Term content block checksum does not match its stored payload');
                }
            }
            const decodedLength = onlineFrame?.decodedLength ?? identity.expectedDecodedLength;
            if (identity.kind === 'legacy-entry' && decodedLength !== null && decodedLength > LEGACY_DECODE_MAX_BYTES) {
                throw new TermContentReadError('temporarilyUnavailable', 'Legacy term content frame exceeds decoded resource admission');
            }
            if (identity.expectedDecodedLength !== null && decodedLength !== identity.expectedDecodedLength) {
                throw new TermContentReadError('corrupt', 'Term content frame decoded length differs from its identity');
            }
            /** @type {Uint8Array} */
            let block;
            try {
                // The decoder returns owned bytes that remain safe to cache.
                /** @type {NonNullable<Parameters<typeof decompressTermContentZstd>[2]>} */
                const options = {
                    defaultHeapSize: decodedLength ?? Math.min(identity.recordLength, LEGACY_DECODE_MAX_BYTES),
                    maxOutputSize: decodedLength ?? LEGACY_DECODE_MAX_BYTES,
                };
                if (onlineFrame !== null && codecId !== null && codecId !== 'jmdict') {
                    options.codecSource = 'immutable-layout';
                }
                block = identity.kind === 'raw-entry' && codecId === null ?
                    new Uint8Array(compressed) :
                    (useNativeEnvelopedDecode && envelopedDecompress !== null ?
                        envelopedDecompress(storedBlock, codecId, options) :
                        decompressTermContentZstd(compressed, codecId, options));
                if (!(block instanceof Uint8Array)) { throw new TypeError('Zstd decoder returned non-byte data'); }
            } catch (error) {
                const envelopeError = error instanceof Error ? /** @type {unknown} */ (Reflect.get(error, 'envelopeError')) : void 0;
                if (envelopeError === 'invalid') {
                    throw new TermContentReadError('corrupt', 'Term content block checksum envelope is invalid');
                }
                if (envelopeError === 'checksum-mismatch') {
                    this._recordError('term-content-block-checksum-mismatch', {
                        contentDictName: context.contentDictName,
                        blockOffset: identity.logicalOffset,
                        expectedHash1: Reflect.get(/** @type {Error} */ (error), 'expectedHash1'),
                        expectedHash2: Reflect.get(/** @type {Error} */ (error), 'expectedHash2'),
                        actualHash1: Reflect.get(/** @type {Error} */ (error), 'actualHash1'),
                        actualHash2: Reflect.get(/** @type {Error} */ (error), 'actualHash2'),
                    });
                    throw new TermContentReadError('corrupt', 'Term content block checksum does not match its stored payload');
                }
                this._recordError('term-content-block-decompress-error', {
                    ...context,
                    blockOffset: identity.logicalOffset,
                    blockCompressedLength: identity.sourceStoredLength,
                    blockUncompressedLength: identity.expectedDecodedLength,
                    compressedPrefix: [...compressed.subarray(0, 8)],
                    error: `${error}`,
                });
                throw new TermContentReadError(
                    isZstdResourceError(error) || (identity.kind === 'legacy-entry' && decodedLength === null &&
                    error instanceof RangeError && /^Zstd frame output size [0-9]+ exceeds configured output limit 134217728$/.test(error.message)) ?
                        'temporarilyUnavailable' :
'corrupt',
                    identity.kind === 'shared-glossary' ? 'Shared glossary decompression failed' : 'Term content block decompression failed',
                    {cause: error},
                );
            }
            if (decodedLength !== null && block.byteLength !== decodedLength) {
                this._recordError('term-content-block-length-mismatch', {
                    contentDictName: context.contentDictName,
                    blockOffset: identity.logicalOffset,
                    expectedLength: decodedLength,
                    actualLength: block.byteLength,
                });
                throw new TermContentReadError('corrupt', identity.kind === 'shared-glossary' ?
                    `Shared glossary decoded length mismatch: expected ${decodedLength}, got ${block.byteLength}` :
                    'Term content block decoded length does not match its reference');
            }
            this._lastError = null;
            this._cache.set(cacheKey, block);
            return block;
        } catch (error) {
            const failure = this._createReadFailure(error);
            const physicalKey = /** @type {unknown} */ (onlineFrame?.physicalKey ?? (error instanceof Error ? Reflect.get(error, 'physicalKey') : void 0));
            const layoutId = /** @type {unknown} */ (error instanceof Error ? Reflect.get(error, 'layoutId') : void 0);
            let changed = false;
            if (allowSourceRetry && failure.status === 'corrupt' && readContext !== null) {
                if (typeof physicalKey === 'string' && readContext.isCurrentFrame) {
                    changed = !await readContext.isCurrentFrame(identity, physicalKey);
                } else if (typeof layoutId === 'string' && readContext.isCurrentFrameLayout) {
                    changed = !await readContext.isCurrentFrameLayout(identity, layoutId);
                }
            }
            this._assertReadGeneration(generation);
            if (changed) {
                const currentContext = this._readContextProvider?.() ?? null;
                if (currentContext !== null) {
                    try {
                        return await this._loadFrame(cacheKey, identity, context, currentContext, false);
                    } finally { currentContext.release(); }
                }
            }
            throw error;
        } finally {
            onlineFrame?.release();
        }
    }

    /**
     * @param {Uint8Array[]} contentBytesList
     * @param {string|null} compressionDictName
     * @param {boolean} force
     * @param {boolean} [allowSmallInput]
     * @param {boolean} [usePackedReferences]
     * @param {boolean} [useInlineBlockOffsets]
     * @returns {Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, compressedBytes: number, uncompressedBytes: number, packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null>}
     */
    async tryAppend(contentBytesList, compressionDictName, force = false, allowSmallInput = false, usePackedReferences = false, useInlineBlockOffsets = false) {
        if (contentBytesList.length === 0) { return null; }
        const sourceLengths = Uint32Array.from(contentBytesList, ({byteLength}) => byteLength);
        return await this._tryAppendPacked(
            () => packContentChunksIntoSlabs(contentBytesList, sourceLengths, this._blockTargetBytes),
            sourceLengths,
            compressionDictName,
            force,
            null,
            allowSmallInput,
            usePackedReferences,
            useInlineBlockOffsets,
        );
    }

    /**
     * Packs byte spans directly from a shared source slab, avoiding one
     * Uint8Array view allocation per logical content entry.
     * @param {Uint8Array} sourceBytes
     * @param {Uint32Array} sourceOffsets
     * @param {Uint32Array} sourceLengths
     * @param {string|null} compressionDictName
     * @param {boolean} force
     * @param {boolean} [allowSmallInput]
     * @param {boolean} [usePackedReferences]
     * @param {boolean} [useInlineBlockOffsets]
     * @returns {Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, compressedBytes: number, uncompressedBytes: number, packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null>}
     */
    async tryAppendSpans(sourceBytes, sourceOffsets, sourceLengths, compressionDictName, force = false, allowSmallInput = false, usePackedReferences = false, useInlineBlockOffsets = false) {
        const coalesceSpans = canCoalesceContentSpans(sourceBytes, sourceOffsets, sourceLengths);
        const uncompressedBytes = validateTermContentSpans(sourceBytes, sourceOffsets, sourceLengths);
        if (uncompressedBytes === 0) { return null; }
        if (
            (compressionDictName === 'jmdict' || (compressionDictName === null && this._compressionExperiments.experimentalGenericSpanCompression !== false) || this._compressionExperiments.experimentalGenericSpanCompression === true) &&
            typeof SharedArrayBuffer === 'function' &&
            sourceBytes.buffer instanceof SharedArrayBuffer
        ) {
            return await this._tryAppendSharedSpans(
                sourceBytes,
                sourceOffsets,
                sourceLengths,
                compressionDictName,
                force,
                uncompressedBytes,
                coalesceSpans,
                allowSmallInput,
                usePackedReferences,
                useInlineBlockOffsets,
            );
        }
        return await this._tryAppendPacked(
            () => packContentSpansIntoSlabs(sourceBytes, sourceOffsets, sourceLengths, this._blockTargetBytes),
            sourceLengths,
            compressionDictName,
            force,
            () => {
                const plan = planContentSpansIntoSlabs(sourceLengths, this._blockTargetBytes);
                return {
                    ...plan,
                    createBlock: (blockIndex) => packContentSpanBlock(
                        sourceBytes,
                        sourceOffsets,
                        sourceLengths,
                        plan.blockStartIndexes[blockIndex],
                        plan.blockStartIndexes[blockIndex + 1],
                        plan.packedChunkLengths[blockIndex],
                        blockIndex,
                    ),
                };
            },
            allowSmallInput,
            usePackedReferences,
            useInlineBlockOffsets,
        );
    }

    /**
     * Validates and appends MBC2-enveloped blocks already compressed by a
     * parser worker, skipping main-thread span packing and compression pool IPC.
     * @param {import('./zstd-term-content.js').PrecompressedTermContentBlocks} precompressed
     * @param {boolean} [force=false]
     * @param {boolean} [allowSmallInput=false]
     * @returns {Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, packedReferencesUsed: boolean, inlineBlockOffsetsUsed: boolean, columnarBlocks: boolean, blockCount: number, compressedBytes: number, uncompressedBytes: number, packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null>}
     */
    async tryAppendPrecompressedBlocks(precompressed, force = false, allowSmallInput = false) {
        if (typeof precompressed !== 'object' || precompressed === null || precompressed.compressionDictName !== null) {
            throw new TypeError('Precompressed term content descriptor is invalid');
        }
        const {
            blockBatches,
            blockBatchCounts,
            blockCompressedLengths,
            blockUncompressedLengths,
            blockStartIndexes,
            uniqueLengths,
            uncompressedBytes,
            compressedBytes,
        } = precompressed;
        if (
            !Array.isArray(blockBatches) ||
            !(blockBatchCounts instanceof Uint32Array) || !isFixedArrayBuffer(blockBatchCounts.buffer) ||
            !(blockCompressedLengths instanceof Uint32Array) || !isFixedArrayBuffer(blockCompressedLengths.buffer) ||
            !(blockUncompressedLengths instanceof Uint32Array) || !isFixedArrayBuffer(blockUncompressedLengths.buffer) ||
            !(blockStartIndexes instanceof Uint32Array) || !isFixedArrayBuffer(blockStartIndexes.buffer) ||
            !(uniqueLengths instanceof Uint32Array) || !isFixedArrayBuffer(uniqueLengths.buffer) ||
            !Number.isSafeInteger(uncompressedBytes) || uncompressedBytes < 0 ||
            !Number.isSafeInteger(compressedBytes) || compressedBytes < 0
        ) {
            throw new TypeError('Precompressed term content columns are invalid');
        }
        const blockCount = blockUncompressedLengths.length;
        if (
            uniqueLengths.length === 0 ||
            blockCount === 0 ||
            blockCompressedLengths.length !== blockCount ||
            blockStartIndexes.length !== blockCount + 1 ||
            blockBatches.length !== blockBatchCounts.length ||
            blockStartIndexes[0] !== 0 ||
            blockStartIndexes[blockCount] !== uniqueLengths.length
        ) {
            throw new RangeError('Precompressed term content block geometry is invalid');
        }
        const columnarBlocks = precompressed.columnarBlocks === true;
        let verifiedUncompressedBytes = 0;
        for (let b = 0; b < blockCount; ++b) {
            const start = blockStartIndexes[b];
            const end = blockStartIndexes[b + 1];
            if (end < start || end > uniqueLengths.length) {
                throw new RangeError(`Precompressed term content block ${b} index range is invalid`);
            }
            if (columnarBlocks) {
                const countInBlock = end - start;
                if (countInBlock === 0 || countInBlock > 65536 || blockUncompressedLengths[b] < COLUMNAR_BLOCK_HEADER_BYTES || blockUncompressedLengths[b] < countInBlock) {
                    throw new RangeError(`Precompressed columnar term content block ${b} geometry is invalid`);
                }
                for (let i = start; i < end; ++i) {
                    if (uniqueLengths[i] !== 1) {
                        throw new RangeError(`Precompressed columnar term content block ${b} length mismatch`);
                    }
                }
                verifiedUncompressedBytes += blockUncompressedLengths[b];
            } else {
                let blockBytes = 0;
                for (let i = start; i < end; ++i) {
                    blockBytes += uniqueLengths[i];
                }
                if (blockBytes !== blockUncompressedLengths[b]) {
                    throw new RangeError(`Precompressed term content block ${b} length mismatch`);
                }
                verifiedUncompressedBytes += blockBytes;
            }
        }
        if (verifiedUncompressedBytes !== uncompressedBytes) {
            throw new RangeError('Precompressed term content total uncompressed length mismatch');
        }
        if (uncompressedBytes === 0) { return null; }
        let blockIndex = 0;
        let verifiedCompressedBytes = 0;
        const m0 = TERM_CONTENT_BLOCK_ENVELOPE_MAGIC[0];
        const m1 = TERM_CONTENT_BLOCK_ENVELOPE_MAGIC[1];
        const m2 = TERM_CONTENT_BLOCK_ENVELOPE_MAGIC[2];
        const m3 = TERM_CONTENT_BLOCK_ENVELOPE_MAGIC[3];
        for (let batchIndex = 0; batchIndex < blockBatches.length; ++batchIndex) {
            const batch = blockBatches[batchIndex];
            const countInBatch = blockBatchCounts[batchIndex];
            if (!(batch instanceof Uint8Array) || !isFixedArrayBuffer(batch.buffer)) {
                throw new TypeError(`Precompressed term content batch ${batchIndex} is invalid`);
            }
            if (blockIndex + countInBatch > blockCount) {
                throw new RangeError('Precompressed term content batch block counts exceed block count');
            }
            let offset = 0;
            const batchLength = batch.byteLength;
            for (let local = 0; local < countInBatch; ++local) {
                const length = blockCompressedLengths[blockIndex];
                if (length <= TERM_CONTENT_BLOCK_ENVELOPE_BYTES || offset + length > batchLength) {
                    throw new RangeError(`Precompressed term content block ${blockIndex} slice is out of bounds`);
                }
                if (
                    batch[offset] !== m0 ||
                    batch[offset + 1] !== m1 ||
                    batch[offset + 2] !== m2 ||
                    batch[offset + 3] !== m3
                ) {
                    throw new Error(`Precompressed term content block ${blockIndex} has invalid envelope magic`);
                }
                offset += length;
                verifiedCompressedBytes += length;
                ++blockIndex;
            }
            if (offset !== batchLength) {
                throw new RangeError(`Precompressed term content batch ${batchIndex} contains trailing bytes`);
            }
        }
        if (blockIndex !== blockCount || verifiedCompressedBytes !== compressedBytes) {
            throw new RangeError('Precompressed term content compressed byte total mismatch');
        }
        if (!force && !allowSmallInput && !columnarBlocks && uncompressedBytes < this._minInputBytes) {
            return null;
        }
        const inlinePlan = planInlineBlockHeaders(blockStartIndexes, blockUncompressedLengths, uniqueLengths);
        if (columnarBlocks && (inlinePlan === null || this._contentStore.getLogicalLength() >= 120 * 1024 * 1024 * 1024)) {
            return null;
        }
        const packedPlan = columnarBlocks ? null : planPackedBlockReferences(blockStartIndexes, blockUncompressedLengths, uniqueLengths);
        const referenceBytes = inlinePlan !== null ?
            inlinePlan.maxDerivedBytes :
            (packedPlan !== null ?
                packedPlan.totalBytes :
                uniqueLengths.length * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
        if (
            !force &&
            !(columnarBlocks && precompressed.rawZstdInitialWrite === true) &&
            (verifiedCompressedBytes + referenceBytes) > uncompressedBytes * (1 - this._minSavingsRatio)
        ) {
            return null;
        }
        const packMs = typeof precompressed.packMs === 'number' && Number.isFinite(precompressed.packMs) && precompressed.packMs >= 0 ? precompressed.packMs : 0;
        const compressMs = typeof precompressed.compressMs === 'number' && Number.isFinite(precompressed.compressMs) && precompressed.compressMs >= 0 ? precompressed.compressMs : 0;
        const envelopeMs = typeof precompressed.envelopeMs === 'number' && Number.isFinite(precompressed.envelopeMs) && precompressed.envelopeMs >= 0 ? precompressed.envelopeMs : 0;
        const referenceLayout = packedPlan === null ?
            createTermContentReferenceLayout(uniqueLengths.length, this._referencePackTargetBytes) :
            null;
        let inlineHeaderBaseSlot = -1;
        /** @type {Uint8Array|null} */
        let inlineHeaderSlab = null;
        let inlineHeaderPadBytes = 0;
        let referenceMs = 0;
        const transferOwned = columnarBlocks && inlinePlan !== null;
        const phaseStart = safePerformance.now();
        // Append the contiguous precompressed batch buffers directly so OPFS
        // sync writers skip per-block subarray tracking and scratch coalescing.
        const appendResult = await this._contentStore.appendBatchWithDerivedChunks(
            blockBatches,
            (batchOffsets, batchLengths) => {
                const referenceStart = safePerformance.now();
                /** @type {number[]} */
                const blockOffsets = new Array(blockCount);
                /** @type {number[]} */
                const blockLengths = new Array(blockCount);
                let cursorBlock = 0;
                for (let batchIndex = 0; batchIndex < blockBatches.length; ++batchIndex) {
                    let pos = batchOffsets[batchIndex];
                    const countInBatch = blockBatchCounts[batchIndex];
                    for (let local = 0; local < countInBatch; ++local) {
                        const length = blockCompressedLengths[cursorBlock];
                        blockOffsets[cursorBlock] = pos;
                        blockLengths[cursorBlock] = length;
                        pos += length;
                        ++cursorBlock;
                    }
                }
                if (inlinePlan !== null) {
                    const lastBatch = blockBatches.length - 1;
                    const derivedStart = batchOffsets[lastBatch] + batchLengths[lastBatch];
                    const padBytes = (RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES - (derivedStart % RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES)) % RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
                    const headerBaseSlot = (derivedStart + padBytes) / RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
                    if (
                        Number.isSafeInteger(headerBaseSlot) &&
                        headerBaseSlot >= 0 &&
                        headerBaseSlot + blockCount - 1 <= RAW_TERM_CONTENT_INLINE_BLOCK_MAX_HEADER_SLOT
                    ) {
                        inlineHeaderBaseSlot = headerBaseSlot;
                        inlineHeaderPadBytes = padBytes;
                        const headerSlab = createTermContentInlineBlockHeaderSlab(
                            padBytes,
                            blockUncompressedLengths,
                            blockOffsets,
                            blockLengths,
                        );
                        inlineHeaderSlab = transferOwned ? Uint8Array.from(headerSlab) : headerSlab;
                        referenceMs += safePerformance.now() - referenceStart;
                        return [headerSlab];
                    }
                }
                const referenceSlabs = packedPlan !== null ?
                    [createTermContentPackedReferenceSlab(
                        packedPlan,
                        blockStartIndexes,
                        blockUncompressedLengths,
                        uniqueLengths,
                        blockOffsets,
                        blockLengths,
                    )] :
                    createTermContentReferenceSlabs(
                        {blockStartIndexes},
                        blockUncompressedLengths,
                        uniqueLengths,
                        blockOffsets,
                        blockLengths,
                        /** @type {{entriesPerSlab: number}} */ (referenceLayout).entriesPerSlab,
                    );
                referenceMs += safePerformance.now() - referenceStart;
                return referenceSlabs;
            },
            transferOwned ? {omitOverlay: true, transferOwnedChunks: true} : void 0,
        );
        const opfsAppendMs = safePerformance.now() - phaseStart - referenceMs;
        const inlineBlockOffsetsUsed = inlineHeaderBaseSlot >= 0;
        if (columnarBlocks && !inlineBlockOffsetsUsed) {
            throw new RangeError('Columnar term-content blocks require inline block offsets');
        }
        const contentOffsets = inlineBlockOffsetsUsed ?
            createTermContentInlineBlockOffsets(
                uniqueLengths.length,
                blockStartIndexes,
                blockUncompressedLengths,
                uniqueLengths,
                inlineHeaderBaseSlot,
                columnarBlocks,
            ) :
            (packedPlan !== null ?
                createTermContentPackedReferenceOffsets(uniqueLengths.length, blockStartIndexes, appendResult.derivedOffsets[0]) :
                createTermContentReferenceOffsets(
                    uniqueLengths.length,
                    appendResult.derivedOffsets,
                    /** @type {{entriesPerSlab: number}} */ (referenceLayout).entriesPerSlab,
                ));
        return {
            contentOffsets,
            contentLengths: uniqueLengths,
            contentDictName: inlineBlockOffsetsUsed ?
                (columnarBlocks ? createRawTermContentColumnarBlockDictName(null) : createRawTermContentInlineBlockDictName(null)) :
                (packedPlan !== null ?
                    createRawTermContentPackedBlockDictName(null) :
                    createRawTermContentCompactBlockDictName(null)),
            packedReferencesUsed: inlineBlockOffsetsUsed || packedPlan !== null,
            inlineBlockOffsetsUsed,
            columnarBlocks,
            blockCount,
            ...(inlineBlockOffsetsUsed && inlineHeaderSlab !== null ?
                {
                    inlineHeaderBaseSlot,
                    inlineHeaderSlab,
                    inlineHeaderPadBytes,
                    inlineHeaderCount: blockCount,
                } :
                {}),
            compressedBytes: verifiedCompressedBytes,
            uncompressedBytes,
            packMs,
            compressMs,
            envelopeMs,
            referenceMs,
            opfsAppendMs,
        };
    }

    /**
     * Begins the reservation-capable path without waiting for compression.
     * Initial JMdict slabs are admitted only when sampled byte entropy leaves
     * a conservative margin beyond the normal measured-savings threshold.
     * @param {Uint8Array} sourceBytes
     * @param {Uint32Array} sourceOffsets
     * @param {Uint32Array} sourceLengths
     * @param {string|null} compressionDictName
     * @param {boolean} force
     * @param {boolean} [usePackedReferences]
     * @param {boolean} [useInlineBlockOffsets]
     * @returns {{storage: Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string}>, sourceConsumed: Promise<void>, completion: Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, compressedBytes: number, uncompressedBytes: number, packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number, initialSelectionSavingsMiss: boolean}>}|null}
     */
    tryBeginAppendSpans(sourceBytes, sourceOffsets, sourceLengths, compressionDictName, force = false, usePackedReferences = false, useInlineBlockOffsets = false) {
        const coalesceSpans = canCoalesceContentSpans(sourceBytes, sourceOffsets, sourceLengths);
        const uncompressedBytes = validateTermContentSpans(sourceBytes, sourceOffsets, sourceLengths);
        if (
            uncompressedBytes === 0 ||
            (compressionDictName !== 'jmdict' && (compressionDictName === null ? this._compressionExperiments.experimentalGenericSpanCompression === false : this._compressionExperiments.experimentalGenericSpanCompression !== true)) ||
            typeof SharedArrayBuffer !== 'function' ||
            !(sourceBytes.buffer instanceof SharedArrayBuffer)
        ) {
            return null;
        }
        if (
            !force &&
            !shouldSelectInitialSharedBlockStorage(
                sourceBytes,
                sourceOffsets,
                sourceLengths,
                uncompressedBytes,
                this._minInputBytes,
                this._minSavingsRatio,
            )
        ) {
            return null;
        }
        return this._beginAppendSharedSpans(
            sourceBytes,
            sourceOffsets,
            sourceLengths,
            compressionDictName,
            uncompressedBytes,
            !force,
            coalesceSpans,
            usePackedReferences,
            useInlineBlockOffsets,
        );
    }

    /**
     * @param {Uint8Array} sourceBytes
     * @param {Uint32Array} sourceOffsets
     * @param {Uint32Array} sourceLengths
     * @param {string|null} compressionDictName
     * @param {number} uncompressedBytes
     * @param {boolean} initialSelection
     * @param {boolean} [coalesceSpans] Synchronous ordinary-view witness from the public entry point.
     * @param {boolean} [usePackedReferences]
     * @param {boolean} [useInlineBlockOffsets]
     * @returns {{storage: Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string}>, sourceConsumed: Promise<void>, completion: Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, compressedBytes: number, uncompressedBytes: number, packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number, initialSelectionSavingsMiss: boolean}>}}
     */
    _beginAppendSharedSpans(sourceBytes, sourceOffsets, sourceLengths, compressionDictName, uncompressedBytes, initialSelection, coalesceSpans = false, usePackedReferences = false, useInlineBlockOffsets = false) {
        const compressionExperiments = this._compressionExperiments;
        const planStart = safePerformance.now();
        const packed = planContentSpansIntoSlabs(sourceLengths, this._blockTargetBytes, coalesceSpans ? sourceOffsets : null);
        let packMs = safePerformance.now() - planStart;
        const inlinePlan = useInlineBlockOffsets && this._contentStore.getLogicalLength() < 120 * 1024 * 1024 * 1024 ?
            planInlineBlockHeaders(packed.blockStartIndexes, packed.packedChunkLengths, sourceLengths) :
            null;
        const packedPlan = inlinePlan === null && usePackedReferences ?
            planPackedBlockReferences(packed.blockStartIndexes, packed.packedChunkLengths, sourceLengths) :
            null;
        const referenceLayout = inlinePlan === null && packedPlan === null ?
            createTermContentReferenceLayout(
                sourceLengths.length,
                this._referencePackTargetBytes,
            ) :
            null;
        /** @type {(value?: void|PromiseLike<void>) => void} */
        let resolveSourceConsumed = () => {};
        /** @type {(reason?: unknown) => void} */
        let rejectSourceConsumed = () => {};
        /** @type {Promise<void>} */
        const sourceConsumed = new Promise((resolve, reject) => {
            resolveSourceConsumed = resolve;
            rejectSourceConsumed = reject;
        });
        void sourceConsumed.catch(() => {});
        const compression = (async () => {
            let compressedChunks;
            let envelopeMs = 0;
            let compressionStart = safePerformance.now();
            let sourceWasConsumed = false;
            try {
                const operation = beginCompressWrappedTermContentZstdSpansBatch(
                    sourceBytes,
                    packed.compressionSpans?.offsets ?? sourceOffsets,
                    packed.compressionSpans?.lengths ?? sourceLengths,
                    packed.compressionSpans?.blockStartIndexes ?? packed.blockStartIndexes,
                    packed.packedChunkLengths,
                    compressionDictName,
                    compressionExperiments,
                );
                const consumed = operation.sourceConsumed.then(() => {
                    sourceWasConsumed = true;
                    resolveSourceConsumed();
                });
                void consumed.catch(() => {});
                let result;
                try {
                    result = await operation.completion;
                } catch (error) {
                    await consumed.catch(() => {});
                    throw error;
                }
                compressedChunks = result.chunks;
                envelopeMs = result.envelopeMs;
                if (!result.wrapped) {
                    const envelopeStart = safePerformance.now();
                    compressedChunks = compressedChunks.map(wrapCompressedTermContentBlock);
                    envelopeMs += safePerformance.now() - envelopeStart;
                }
                validateCompressedChunks(compressedChunks, packed.packedChunkLengths.length);
            } catch (error) {
                if (sourceWasConsumed) {
                    throw error;
                }
                const retryPackStart = safePerformance.now();
                const packedChunks = packPlannedContentSpansIntoSlabs(
                    sourceBytes,
                    sourceOffsets,
                    sourceLengths,
                    packed.blockStartIndexes,
                    packed.packedChunkLengths,
                );
                packMs += safePerformance.now() - retryPackStart;
                compressionStart = safePerformance.now();
                compressedChunks = packedChunks.map((content) => {
                    const compressed = compressTermContentZstd(content, compressionDictName);
                    const envelopeStart = safePerformance.now();
                    const wrapped = wrapCompressedTermContentBlock(compressed);
                    envelopeMs += safePerformance.now() - envelopeStart;
                    return wrapped;
                });
                validateCompressedChunks(compressedChunks, packed.packedChunkLengths.length);
                resolveSourceConsumed();
            }
            const completedAt = safePerformance.now();
            const compressMs = Math.max(0, completedAt - compressionStart - envelopeMs);
            let compressedBytes = 0;
            for (const chunk of compressedChunks) { compressedBytes += chunk.byteLength; }
            return {chunks: compressedChunks, compressedBytes, packMs, compressMs, envelopeMs, completedAt};
        })();
        void compression.catch((error) => { rejectSourceConsumed(error); });

        let referenceMs = 0;
        /** @type {number} */
        let inlineHeaderBaseSlot = -1;
        /** @type {Uint8Array|null} */
        let inlineHeaderSlab = null;
        /** @type {number} */
        let inlineHeaderPadBytes = 0;
        const primaryChunks = compression.then(({chunks}) => chunks);
        /** @type {ReturnType<import('./term-content-opfs-store.js').TermContentOpfsStore['beginAppendBatchWithDerivedPrefix']>} */
        let append;
        try {
            append = this._contentStore.beginAppendBatchWithDerivedPrefix(
                primaryChunks,
                inlinePlan !== null ?
                    new Uint32Array([inlinePlan.maxDerivedBytes]) :
                    (packedPlan !== null ? new Uint32Array([packedPlan.totalBytes]) : /** @type {{slabLengths: Uint32Array}} */ (referenceLayout).slabLengths),
                (blockOffsets, blockLengths) => {
                    const referenceStart = safePerformance.now();
                    let references;
                    if (inlinePlan !== null) {
                        const derivedStart = blockOffsets[0] - inlinePlan.maxDerivedBytes;
                        const padBytes = (RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES - (derivedStart % RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES)) % RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
                        const trailingPadBytes = RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES - padBytes;
                        const slab = createTermContentInlineBlockHeaderSlab(
                            padBytes,
                            packed.packedChunkLengths,
                            blockOffsets,
                            blockLengths,
                            trailingPadBytes,
                        );
                        inlineHeaderBaseSlot = (derivedStart + padBytes) / RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
                        inlineHeaderSlab = slab;
                        inlineHeaderPadBytes = padBytes;
                        references = [slab];
                    } else if (packedPlan !== null) {
                        references = [createTermContentPackedReferenceSlab(
                            packedPlan,
                            packed.blockStartIndexes,
                            packed.packedChunkLengths,
                            sourceLengths,
                            blockOffsets,
                            blockLengths,
                        )];
                    } else {
                        references = createTermContentReferenceSlabs(
                            packed,
                            packed.packedChunkLengths,
                            sourceLengths,
                            blockOffsets,
                            blockLengths,
                            /** @type {{entriesPerSlab: number}} */ (referenceLayout).entriesPerSlab,
                        );
                    }
                    referenceMs += safePerformance.now() - referenceStart;
                    return references;
                },
            );
        } catch (error) {
            // Reservation setup may fail before it takes ownership of this
            // promise. Keep the operation's terminal drain responsible for the
            // compressor and prevent its unconsumed derived promise escaping.
            void primaryChunks.catch(() => {});
            const failed = Promise.reject(error);
            void failed.catch(() => {});
            append = {reserved: failed, completion: failed};
        }
        const storage = append.reserved.then(({derivedOffsets}) => {
            if (inlinePlan !== null) {
                const derivedStart = derivedOffsets[0];
                const padBytes = (RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES - (derivedStart % RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES)) % RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
                const headerBaseSlot = (derivedStart + padBytes) / RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
                return {
                    contentOffsets: createTermContentInlineBlockOffsets(
                        sourceLengths.length,
                        packed.blockStartIndexes,
                        packed.packedChunkLengths,
                        sourceLengths,
                        headerBaseSlot,
                    ),
                    contentLengths: sourceLengths,
                    contentDictName: createRawTermContentInlineBlockDictName(compressionDictName),
                    singleReferenceSlab: false,
                };
            }
            return {
                contentOffsets: packedPlan !== null ?
                    createTermContentPackedReferenceOffsets(sourceLengths.length, packed.blockStartIndexes, derivedOffsets[0]) :
                    createTermContentReferenceOffsets(
                        sourceLengths.length,
                        derivedOffsets,
                        /** @type {{entriesPerSlab: number}} */ (referenceLayout).entriesPerSlab,
                    ),
                contentLengths: sourceLengths,
                contentDictName: packedPlan !== null ?
                    createRawTermContentPackedBlockDictName(compressionDictName) :
                    createRawTermContentCompactBlockDictName(compressionDictName),
                singleReferenceSlab: packedPlan === null && sourceLengths.length <= /** @type {{entriesPerSlab: number}} */ (referenceLayout).entriesPerSlab,
            };
        });
        void storage.catch(() => {});
        const completion = (async () => {
            const pending = /** @type {const} */ ([append.completion, compression, storage]);
            let results;
            try {
                results = await Promise.all(pending);
            } catch (error) {
                // Storage can fail before it awaits compression. The caller
                // may release borrowed parser memory only after this terminal
                // promise has drained every owner of that source.
                await Promise.allSettled(pending);
                throw error;
            }
            const [, compressionResult, storageResult] = results;
            const opfsAppendMs = Math.max(
                0,
                safePerformance.now() - compressionResult.completedAt - referenceMs,
            );
            const referenceBytes = inlinePlan !== null ?
                inlinePlan.maxDerivedBytes :
                (packedPlan !== null ?
                    packedPlan.totalBytes :
                    sourceLengths.length * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
            const initialSelectionSavingsMiss = initialSelection && (
                compressionResult.compressedBytes + referenceBytes >
                uncompressedBytes * (1 - this._minSavingsRatio)
            );
            if (initialSelectionSavingsMiss) {
                reportDiagnostics('term-content-initial-reservation-savings-miss', {
                    compressionDictName,
                    compressedBytes: compressionResult.compressedBytes,
                    referenceBytes,
                    uncompressedBytes,
                    minSavingsRatio: this._minSavingsRatio,
                });
            }
            return {
                ...storageResult,
                compressedBytes: compressionResult.compressedBytes,
                uncompressedBytes,
                ...(inlineHeaderSlab !== null ?
                    {
                        inlineHeaderBaseSlot,
                        inlineHeaderSlab,
                        inlineHeaderPadBytes,
                        inlineHeaderCount: packed.packedChunkLengths.length,
                    } :
                    {}),
                packMs: compressionResult.packMs,
                compressMs: compressionResult.compressMs,
                envelopeMs: compressionResult.envelopeMs,
                referenceMs,
                opfsAppendMs,
                initialSelectionSavingsMiss,
            };
        })();
        void completion.catch(() => {});
        return {storage, sourceConsumed, completion};
    }

    /**
     * @param {Uint8Array} sourceBytes
     * @param {Uint32Array} sourceOffsets
     * @param {Uint32Array} sourceLengths
     * @param {string|null} compressionDictName
     * @param {boolean} force
     * @param {number} uncompressedBytes
     * @param {boolean} [coalesceSpans] Synchronous ordinary-view witness from the public entry point.
     * @param {boolean} [allowSmallInput]
     * @param {boolean} [usePackedReferences]
     * @param {boolean} [useInlineBlockOffsets]
     * @returns {Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, compressedBytes: number, uncompressedBytes: number, packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null>}
     */
    async _tryAppendSharedSpans(sourceBytes, sourceOffsets, sourceLengths, compressionDictName, force, uncompressedBytes, coalesceSpans = false, allowSmallInput = false, usePackedReferences = false, useInlineBlockOffsets = false) {
        const compressionExperiments = this._compressionExperiments;
        if (!force && !allowSmallInput && uncompressedBytes < this._minInputBytes) { return null; }

        let phaseStart = safePerformance.now();
        const packed = planContentSpansIntoSlabs(sourceLengths, this._blockTargetBytes, coalesceSpans ? sourceOffsets : null);
        const packMs = safePerformance.now() - phaseStart;
        let compressedChunks;
        let envelopeMs = 0;
        phaseStart = safePerformance.now();
        try {
            const result = await compressWrappedTermContentZstdSpansBatch(
                sourceBytes,
                packed.compressionSpans?.offsets ?? sourceOffsets,
                packed.compressionSpans?.lengths ?? sourceLengths,
                packed.compressionSpans?.blockStartIndexes ?? packed.blockStartIndexes,
                packed.packedChunkLengths,
                compressionDictName,
                compressionExperiments,
            );
            compressedChunks = result.chunks;
            envelopeMs = result.envelopeMs;
            if (!result.wrapped) {
                const envelopeStart = safePerformance.now();
                compressedChunks = compressedChunks.map(wrapCompressedTermContentBlock);
                envelopeMs += safePerformance.now() - envelopeStart;
            }
            validateCompressedChunks(compressedChunks, packed.packedChunkLengths.length);
        } catch (_) {
            return await this._tryAppendPacked(
                () => packContentSpansIntoSlabs(sourceBytes, sourceOffsets, sourceLengths, this._blockTargetBytes),
                sourceLengths,
                compressionDictName,
                force,
                null,
                allowSmallInput,
                usePackedReferences,
                useInlineBlockOffsets,
            );
        }
        const compressMs = Math.max(0, safePerformance.now() - phaseStart - envelopeMs);
        return await this._appendCompressedBlocks(
            packed,
            packed.packedChunkLengths,
            sourceLengths,
            compressionDictName,
            force,
            compressedChunks,
            uncompressedBytes,
            packMs,
            compressMs,
            envelopeMs,
            usePackedReferences,
            useInlineBlockOffsets,
        );
    }

    /**
     * @param {() => ReturnType<typeof packContentChunksIntoSlabs>} pack
     * @param {Uint32Array} sourceLengths
     * @param {string|null} compressionDictName
     * @param {boolean} force
     * @param {(() => {blockStartIndexes: Uint32Array, packedChunkLengths: Uint32Array, createBlock: (index: number) => Uint8Array})|null} [prepareBlocks]
     * @param {boolean} [allowSmallInput]
     * @param {boolean} [usePackedReferences]
     * @param {boolean} [useInlineBlockOffsets]
     * @returns {Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, compressedBytes: number, uncompressedBytes: number, packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null>}
     */
    async _tryAppendPacked(pack, sourceLengths, compressionDictName, force, prepareBlocks = null, allowSmallInput = false, usePackedReferences = false, useInlineBlockOffsets = false) {
        const compressionExperiments = this._compressionExperiments;
        let uncompressedBytes = 0;
        for (const length of sourceLengths) { uncompressedBytes += length; }
        if (uncompressedBytes === 0 || (!force && !allowSmallInput && uncompressedBytes < this._minInputBytes)) { return null; }

        let phaseStart = safePerformance.now();
        let packed = prepareBlocks === null ? pack() : prepareBlocks();
        let packMs = safePerformance.now() - phaseStart;
        let packedChunkLengths = 'packedChunks' in packed ?
            Uint32Array.from(packed.packedChunks, ({byteLength}) => byteLength) :
            packed.packedChunkLengths;
        /** @type {Uint8Array[]} */
        let compressedChunks;
        let envelopeMs = 0;
        let compressionPackMs = 0;
        phaseStart = safePerformance.now();
        try {
            const createBlock = 'createBlock' in packed ? packed.createBlock : null;
            const result = 'packedChunks' in packed ?
                await compressWrappedTermContentZstdBatch(packed.packedChunks, compressionDictName, compressionExperiments) :
                await compressWrappedTermContentZstdBlocks(packedChunkLengths, (blockIndex) => {
                    const packStart = safePerformance.now();
                    const content = /** @type {(index: number) => Uint8Array} */ (createBlock)(blockIndex);
                    const elapsed = safePerformance.now() - packStart;
                    packMs += elapsed;
                    compressionPackMs += elapsed;
                    return content;
                }, compressionDictName, compressionExperiments);
            compressedChunks = result.chunks;
            envelopeMs = result.envelopeMs;
            if (!result.wrapped) {
                const envelopeStart = safePerformance.now();
                compressedChunks = compressedChunks.map(wrapCompressedTermContentBlock);
                envelopeMs += safePerformance.now() - envelopeStart;
            }
            validateCompressedChunks(compressedChunks, packedChunkLengths.length);
        } catch (_) {
            // Worker dispatch may detach packed slabs. Repack from stable source
            // bytes before using the synchronous fallback.
            const retryPackStart = safePerformance.now();
            packed = pack();
            packMs += safePerformance.now() - retryPackStart;
            phaseStart = safePerformance.now();
            compressionPackMs = 0;
            packedChunkLengths = Uint32Array.from(packed.packedChunks, ({byteLength}) => byteLength);
            compressedChunks = packed.packedChunks.map((content) => {
                const compressed = compressTermContentZstd(content, compressionDictName);
                const envelopeStart = safePerformance.now();
                const wrapped = wrapCompressedTermContentBlock(compressed);
                envelopeMs += safePerformance.now() - envelopeStart;
                return wrapped;
            });
            validateCompressedChunks(compressedChunks, packed.packedChunks.length);
        }
        const compressMs = Math.max(0, safePerformance.now() - phaseStart - envelopeMs - compressionPackMs);
        return await this._appendCompressedBlocks(
            packed,
            packedChunkLengths,
            sourceLengths,
            compressionDictName,
            force,
            compressedChunks,
            uncompressedBytes,
            packMs,
            compressMs,
            envelopeMs,
            usePackedReferences,
            useInlineBlockOffsets,
        );
    }

    /**
     * @param {{blockStartIndexes: Uint32Array}} packed
     * @param {Uint32Array} packedChunkLengths
     * @param {Uint32Array} sourceLengths
     * @param {string|null} compressionDictName
     * @param {boolean} force
     * @param {Uint8Array[]} compressedChunks
     * @param {number} uncompressedBytes
     * @param {number} packMs
     * @param {number} compressMs
     * @param {number} envelopeMs
     * @param {boolean} [usePackedReferences]
     * @param {boolean} [useInlineBlockOffsets]
     * @returns {Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, contentDictName: string, compressedBytes: number, uncompressedBytes: number, packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null>}
     */
    async _appendCompressedBlocks(
        packed,
        packedChunkLengths,
        sourceLengths,
        compressionDictName,
        force,
        compressedChunks,
        uncompressedBytes,
        packMs,
        compressMs,
        envelopeMs,
        usePackedReferences = false,
        useInlineBlockOffsets = false,
    ) {
        let compressedBytes = 0;
        for (const compressed of compressedChunks) {
            compressedBytes += compressed.byteLength;
        }
        const inlinePlan = useInlineBlockOffsets ?
            planInlineBlockHeaders(packed.blockStartIndexes, packedChunkLengths, sourceLengths) :
            null;
        const packedPlan = usePackedReferences ?
            planPackedBlockReferences(packed.blockStartIndexes, packedChunkLengths, sourceLengths) :
            null;
        const referenceBytes = inlinePlan !== null ?
            inlinePlan.maxDerivedBytes :
            (packedPlan !== null ?
                packedPlan.totalBytes :
                sourceLengths.length * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
        if (!force && (compressedBytes + referenceBytes) > uncompressedBytes * (1 - this._minSavingsRatio)) {
            return null;
        }

        const referenceLayout = packedPlan === null ?
            createTermContentReferenceLayout(
                sourceLengths.length,
                this._referencePackTargetBytes,
            ) :
            null;
        let inlineHeaderBaseSlot = -1;
        /** @type {Uint8Array|null} */
        let inlineHeaderSlab = null;
        let inlineHeaderPadBytes = 0;
        let referenceMs = 0;
        const phaseStart = safePerformance.now();
        const appendResult = await this._contentStore.appendBatchWithDerivedChunks(
            compressedChunks,
            (blockOffsets, blockLengths) => {
                const referenceStart = safePerformance.now();
                if (inlinePlan !== null) {
                    const lastBlock = blockOffsets.length - 1;
                    const derivedStart = blockOffsets[lastBlock] + blockLengths[lastBlock];
                    const padBytes = (RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES - (derivedStart % RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES)) % RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
                    const headerBaseSlot = (derivedStart + padBytes) / RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
                    if (
                        Number.isSafeInteger(headerBaseSlot) &&
                        headerBaseSlot >= 0 &&
                        headerBaseSlot + packedChunkLengths.length - 1 <= RAW_TERM_CONTENT_INLINE_BLOCK_MAX_HEADER_SLOT
                    ) {
                        inlineHeaderBaseSlot = headerBaseSlot;
                        inlineHeaderPadBytes = padBytes;
                        const headerSlab = createTermContentInlineBlockHeaderSlab(
                            padBytes,
                            packedChunkLengths,
                            blockOffsets,
                            blockLengths,
                        );
                        inlineHeaderSlab = headerSlab;
                        referenceMs += safePerformance.now() - referenceStart;
                        return [headerSlab];
                    }
                }
                const referenceSlabs = packedPlan !== null ?
                    [createTermContentPackedReferenceSlab(
                        packedPlan,
                        packed.blockStartIndexes,
                        packedChunkLengths,
                        sourceLengths,
                        blockOffsets,
                        blockLengths,
                    )] :
                    createTermContentReferenceSlabs(
                        packed,
                        packedChunkLengths,
                        sourceLengths,
                        blockOffsets,
                        blockLengths,
                        /** @type {{entriesPerSlab: number}} */ (referenceLayout).entriesPerSlab,
                    );
                referenceMs += safePerformance.now() - referenceStart;
                return referenceSlabs;
            },
        );
        const opfsAppendMs = safePerformance.now() - phaseStart - referenceMs;
        const inlineBlockOffsetsUsed = inlineHeaderBaseSlot >= 0;
        const contentOffsets = inlineBlockOffsetsUsed ?
            createTermContentInlineBlockOffsets(
                sourceLengths.length,
                packed.blockStartIndexes,
                packedChunkLengths,
                sourceLengths,
                inlineHeaderBaseSlot,
            ) :
            (packedPlan !== null ?
                createTermContentPackedReferenceOffsets(sourceLengths.length, packed.blockStartIndexes, appendResult.derivedOffsets[0]) :
                createTermContentReferenceOffsets(
                    sourceLengths.length,
                    appendResult.derivedOffsets,
                    /** @type {{entriesPerSlab: number}} */ (referenceLayout).entriesPerSlab,
                ));
        return {
            contentOffsets,
            contentLengths: sourceLengths,
            contentDictName: inlineBlockOffsetsUsed ?
                createRawTermContentInlineBlockDictName(compressionDictName) :
                (packedPlan !== null ?
                    createRawTermContentPackedBlockDictName(compressionDictName) :
                    createRawTermContentCompactBlockDictName(compressionDictName)),
            ...(inlineBlockOffsetsUsed && inlineHeaderSlab !== null ?
                {
                    inlineHeaderBaseSlot,
                    inlineHeaderSlab,
                    inlineHeaderPadBytes,
                    inlineHeaderCount: packedChunkLengths.length,
                } :
                {}),
            compressedBytes,
            uncompressedBytes,
            packMs,
            compressMs,
            envelopeMs,
            referenceMs,
            opfsAppendMs,
        };
    }

    /**
     * @param {string} eventName
     * @param {Record<string, unknown>} details
     */
    _recordError(eventName, details) {
        this._lastError = details;
        reportDiagnostics(eventName, details);
    }
}

/**
 * @param {unknown} chunks
 * @param {number} expectedCount
 * @returns {asserts chunks is Uint8Array[]}
 * @throws {TypeError} If the compressor returns malformed output.
 */
function validateCompressedChunks(chunks, expectedCount) {
    if (
        !Array.isArray(chunks) ||
        chunks.length !== expectedCount ||
        chunks.some((chunk) => !(chunk instanceof Uint8Array))
    ) {
        throw new Error(
            `Invalid term content compression result: expected ${expectedCount} byte chunks`,
        );
    }
}

/**
 * Uses evenly distributed samples from logical content spans, rather than the
 * parser's capacity-sized backing slab. The entropy estimate is deliberately
 * charged an extra savings margin because it is only a predictor of Zstd's
 * eventual output size.
 * @param {Uint8Array} sourceBytes
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {number} uncompressedBytes
 * @param {number} minInputBytes
 * @param {number} minSavingsRatio
 * @returns {boolean}
 */
function shouldSelectInitialSharedBlockStorage(
    sourceBytes,
    sourceOffsets,
    sourceLengths,
    uncompressedBytes,
    minInputBytes,
    minSavingsRatio,
) {
    if (uncompressedBytes < minInputBytes || uncompressedBytes === 0) { return false; }
    const referenceBytes = sourceLengths.length * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES;
    const targetBytes = uncompressedBytes * (1 - minSavingsRatio - EARLY_SELECTION_SAVINGS_MARGIN);
    if (referenceBytes >= targetBytes) { return false; }

    const sampledSpanCount = Math.min(sourceLengths.length, EARLY_SELECTION_MAX_SPANS);
    const samplesPerSpan = Math.max(1, Math.floor(EARLY_SELECTION_MAX_SAMPLES / sampledSpanCount));
    const frequencies = new Uint32Array(256);
    let sampleCount = 0;
    for (let sampleSpanIndex = 0; sampleSpanIndex < sampledSpanCount; ++sampleSpanIndex) {
        const spanIndex = Math.floor(sampleSpanIndex * sourceLengths.length / sampledSpanCount);
        const spanLength = sourceLengths[spanIndex];
        const spanSampleCount = Math.min(spanLength, samplesPerSpan);
        const spanOffset = sourceOffsets[spanIndex];
        for (let i = 0; i < spanSampleCount; ++i) {
            frequencies[sourceBytes[spanOffset + Math.floor(i * spanLength / spanSampleCount)]] += 1;
        }
        sampleCount += spanSampleCount;
    }
    if (sampleCount === 0) { return false; }

    let entropyBits = 0;
    for (const frequency of frequencies) {
        if (frequency === 0) { continue; }
        const probability = frequency / sampleCount;
        entropyBits -= probability * Math.log2(probability);
    }
    const estimatedCompressedBytes = uncompressedBytes * entropyBits / 8;
    return estimatedCompressedBytes + referenceBytes <= targetBytes;
}

/**
 * @param {Uint8Array} sourceBytes
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @returns {number} The total number of logical source bytes.
 * @throws {TypeError|RangeError} If the source span table is malformed.
 */
function validateTermContentSpans(sourceBytes, sourceOffsets, sourceLengths) {
    if (!(sourceBytes instanceof Uint8Array)) {
        throw new TypeError('Term content source must be a Uint8Array');
    }
    if (
        !(sourceOffsets instanceof Uint32Array) ||
        !(sourceLengths instanceof Uint32Array) ||
        sourceOffsets.length !== sourceLengths.length
    ) {
        throw new TypeError('Term content span offsets and lengths must be equally sized Uint32Arrays');
    }
    let totalBytes = 0;
    for (let i = 0; i < sourceOffsets.length; ++i) {
        const start = sourceOffsets[i];
        const length = sourceLengths[i];
        if (start > sourceBytes.byteLength || length > sourceBytes.byteLength - start) {
            throw new RangeError(`Term content span ${i} is out of bounds`);
        }
        totalBytes += length;
    }
    return totalBytes;
}

/**
 * @param {number} entryCount
 * @param {number} targetBytes
 * @returns {{entriesPerSlab: number, slabLengths: Uint32Array}}
 */
function createTermContentReferenceLayout(entryCount, targetBytes) {
    const entriesPerSlab = Math.max(
        1,
        Math.floor(targetBytes / RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES),
    );
    const slabCount = Math.ceil(entryCount / entriesPerSlab);
    const slabLengths = new Uint32Array(slabCount);
    for (let slabIndex = 0; slabIndex < slabCount; ++slabIndex) {
        slabLengths[slabIndex] = Math.min(
            entriesPerSlab,
            entryCount - slabIndex * entriesPerSlab,
        ) * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES;
    }
    return {entriesPerSlab, slabLengths};
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * @param {ArrayBufferLike} buffer
 * @returns {boolean}
 */
function isFixedArrayBuffer(buffer) {
    return buffer instanceof ArrayBuffer && (/** @type {ArrayBuffer & {resizable?: boolean}} */ (buffer)).resizable !== true;
}

/**
 * @param {{blockStartIndexes: Uint32Array}} packed
 * @param {Uint32Array} packedChunkLengths
 * @param {Uint32Array} sourceLengths
 * @param {number[]} blockOffsets
 * @param {number[]} blockLengths
 * @param {number} entriesPerSlab
 * @returns {Uint8Array[]}
 * @throws {RangeError} If a block field or entry offset cannot be encoded.
 */
function createTermContentReferenceSlabs(
    packed,
    packedChunkLengths,
    sourceLengths,
    blockOffsets,
    blockLengths,
    entriesPerSlab,
) {
    const slabCount = Math.ceil(sourceLengths.length / entriesPerSlab);
    const referenceSlabs = new Array(slabCount);
    // Both block and reference-slab boundaries partition the same ordered
    // rows. Keep the block cursor across reference slabs.
    let blockIndex = -1;
    let nextBlockStart = 0;
    let sourceOffset = 0;
    const blockPrefix = new Uint8Array(RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
    const blockPrefixView = new DataView(blockPrefix.buffer);
    const useFastU32 = IS_LITTLE_ENDIAN && RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES === 20;
    const blockPrefixU32 = useFastU32 ? new Uint32Array(blockPrefix.buffer) : null;
    let blockUncompressedLength = 0;
    let p0 = 0;
    let p1 = 0;
    let p2 = 0;
    let p3 = 0;
    for (let slabIndex = 0; slabIndex < slabCount; ++slabIndex) {
        const startIndex = slabIndex * entriesPerSlab;
        const entryCount = Math.min(entriesPerSlab, sourceLengths.length - startIndex);
        const slab = new Uint8Array(entryCount * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
        const slabU32 = useFastU32 && (slab.byteOffset & 3) === 0 ? new Uint32Array(slab.buffer, slab.byteOffset, entryCount * 5) : null;
        const view = slabU32 === null ? new DataView(slab.buffer, slab.byteOffset, slab.byteLength) : null;
        for (let localIndex = 0; localIndex < entryCount;) {
            const contentIndex = startIndex + localIndex;
            if (contentIndex === nextBlockStart) {
                ++blockIndex;
                nextBlockStart = packed.blockStartIndexes[blockIndex + 1];
                if (
                    packed.blockStartIndexes[blockIndex] !== contentIndex ||
                    !Number.isInteger(nextBlockStart) || nextBlockStart <= contentIndex || nextBlockStart > sourceLengths.length
                ) {
                    throw new RangeError('Invalid compact term-content block reference');
                }
                sourceOffset = 0;
                blockUncompressedLength = packedChunkLengths[blockIndex];
                // Validate the invariant fields once per compressed block.
                writeRawTermContentCompactBlockReference(
                    blockPrefixView,
                    0,
                    blockOffsets[blockIndex],
                    blockLengths[blockIndex],
                    blockUncompressedLength,
                    0,
                );
                if (blockPrefixU32 !== null) {
                    p0 = blockPrefixU32[0];
                    p1 = blockPrefixU32[1];
                    p2 = blockPrefixU32[2];
                    p3 = blockPrefixU32[3];
                }
            }
            const runEnd = Math.min(entryCount, nextBlockStart - startIndex);
            if (slabU32 !== null) {
                for (let dst = localIndex * 5; localIndex < runEnd; ++localIndex, dst += 5) {
                    const entryOffset = sourceOffset;
                    sourceOffset += sourceLengths[startIndex + localIndex];
                    if (sourceOffset > blockUncompressedLength) {
                        throw new RangeError('Invalid compact term-content block reference');
                    }
                    slabU32[dst] = p0;
                    slabU32[dst + 1] = p1;
                    slabU32[dst + 2] = p2;
                    slabU32[dst + 3] = p3;
                    slabU32[dst + 4] = entryOffset === blockUncompressedLength ? 0 : entryOffset;
                }
                if (startIndex + runEnd === nextBlockStart && sourceOffset !== blockUncompressedLength) {
                    throw new RangeError('Invalid compact term-content block reference');
                }
            } else {
                const runStartByte = localIndex * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES;
                const runEndByte = runEnd * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES;
                slab.set(blockPrefix, runStartByte);
                // Repeat complete templates in-place, retaining explicit little-
                // endian bytes without rewriting four invariant words per entry.
                for (let filledEnd = runStartByte + RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES; filledEnd < runEndByte;) {
                    const copyLength = Math.min(filledEnd - runStartByte, runEndByte - filledEnd);
                    slab.copyWithin(filledEnd, runStartByte, runStartByte + copyLength);
                    filledEnd += copyLength;
                }
                for (; localIndex < runEnd; ++localIndex) {
                    const index = startIndex + localIndex;
                    const entryOffset = sourceOffset;
                    sourceOffset += sourceLengths[index];
                    // Empty trailing rows keep an in-block placeholder offset.
                    if (sourceOffset > blockUncompressedLength || (index + 1 === nextBlockStart && sourceOffset !== blockUncompressedLength)) {
                        throw new RangeError('Invalid compact term-content block reference');
                    }
                    /** @type {DataView} */ (view).setUint32(
                        localIndex * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES + RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES - 4,
                        entryOffset === blockUncompressedLength ? 0 : entryOffset,
                        true,
                    );
                }
            }
        }
        referenceSlabs[slabIndex] = slab;
    }
    return referenceSlabs;
}

/**
 * @param {number} entryCount
 * @param {number[]} slabOffsets
 * @param {number} entriesPerSlab Positive integral capacity from the reference layout.
 * @returns {Float64Array}
 * @throws {RangeError} If a reserved slab offset is invalid.
 */
function createTermContentReferenceOffsets(entryCount, slabOffsets, entriesPerSlab) {
    const contentOffsets = new Float64Array(entryCount);
    for (let startIndex = 0, slabIndex = 0; startIndex < entryCount; startIndex += entriesPerSlab, ++slabIndex) {
        const slabOffset = slabOffsets[slabIndex];
        if (!Number.isSafeInteger(slabOffset) || slabOffset < 0) {
            throw new RangeError(`Invalid term content reference slab offset: ${slabOffset}`);
        }
        const count = Math.min(entriesPerSlab, entryCount - startIndex);
        // A safe largest offset also proves every earlier integer-stride offset.
        const maximumOffset = slabOffset + (count - 1) * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES;
        if (!Number.isSafeInteger(maximumOffset)) {
            throw new RangeError(`Term content reference offset exceeds the safe integer range: ${maximumOffset}`);
        }
        for (let i = startIndex, end = startIndex + count, off = slabOffset; i < end; ++i, off += RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES) {
            contentOffsets[i] = off;
        }
    }
    return contentOffsets;
}

/**
 * Checks whether every block entry offset fits in the 20-bit inline block
 * format (`raw-block-v4`) and returns the maximum derived header slab size.
 * @param {Uint32Array} blockStartIndexes
 * @param {Uint32Array} blockUncompressedLengths
 * @param {Uint32Array} sourceLengths
 * @returns {{blockCount: number, maxDerivedBytes: number}|null}
 */
function planInlineBlockHeaders(blockStartIndexes, blockUncompressedLengths, sourceLengths) {
    const blockCount = blockUncompressedLengths.length;
    if (
        blockCount === 0 ||
        blockCount > RAW_TERM_CONTENT_INLINE_BLOCK_MAX_BATCH_BLOCKS ||
        sourceLengths.length === 0
    ) {
        return null;
    }
    for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
        const start = blockStartIndexes[blockIndex];
        const end = blockStartIndexes[blockIndex + 1];
        const blockLen = blockUncompressedLengths[blockIndex];
        if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || end > sourceLengths.length || blockLen <= 0) {
            return null;
        }
        if (blockLen > RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET + 1) {
            let offset = 0;
            for (let i = start; i < end; ++i) {
                const len = sourceLengths[i];
                if (len > 0 && offset > RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET) {
                    return null;
                }
                offset += len;
            }
        }
    }
    const maxDerivedBytes = RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES + (blockCount * RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES);
    if (!Number.isSafeInteger(maxDerivedBytes) || maxDerivedBytes > 0x7fffffff) { return null; }
    return {blockCount, maxDerivedBytes};
}

/**
 * Builds a `raw-block-v4` header-only slab containing alignment padding plus
 * `blockCount` contiguous 16-byte block headers (no per-entry reference words).
 * @param {number} padBytes
 * @param {Uint32Array} blockUncompressedLengths
 * @param {number[]} blockOffsets
 * @param {number[]} blockLengths
 * @param {number} [trailingPadBytes]
 * @returns {Uint8Array}
 * @throws {RangeError} If any block header field is invalid.
 */
function createTermContentInlineBlockHeaderSlab(
    padBytes,
    blockUncompressedLengths,
    blockOffsets,
    blockLengths,
    trailingPadBytes = 0,
) {
    const blockCount = blockUncompressedLengths.length;
    const totalBytes = padBytes + (blockCount * RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES) + trailingPadBytes;
    const slab = new Uint8Array(totalBytes);
    const view = new DataView(slab.buffer, slab.byteOffset, slab.byteLength);
    let cursor = padBytes;
    for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
        writeRawTermContentPackedBlockHeader(
            view,
            cursor,
            blockOffsets[blockIndex],
            blockLengths[blockIndex],
            blockUncompressedLengths[blockIndex],
        );
        cursor += RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
    }
    return slab;
}

/**
 * Encodes `raw-block-v4` / `raw-block-v5` entry offsets as `((headerBaseSlot + blockIndex) * 0x100000) + entryOffset`.
 * @param {number} entryCount
 * @param {Uint32Array} blockStartIndexes
 * @param {Uint32Array} blockUncompressedLengths
 * @param {Uint32Array} sourceLengths
 * @param {number} headerBaseSlot
 * @param {boolean} [columnarBlocks]
 * @returns {Float64Array}
 * @throws {RangeError} If the header slot or any entry offset is invalid.
 */
function createTermContentInlineBlockOffsets(
    entryCount,
    blockStartIndexes,
    blockUncompressedLengths,
    sourceLengths,
    headerBaseSlot,
    columnarBlocks = false,
) {
    const blockCount = blockUncompressedLengths.length;
    if (
        !Number.isSafeInteger(headerBaseSlot) ||
        headerBaseSlot < 0 ||
        headerBaseSlot + blockCount - 1 > RAW_TERM_CONTENT_INLINE_BLOCK_MAX_HEADER_SLOT
    ) {
        throw new RangeError(`Invalid term content inline block header slot: ${headerBaseSlot}`);
    }
    const contentOffsets = new Float64Array(entryCount);
    for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
        const blockStart = blockStartIndexes[blockIndex];
        const blockEnd = blockStartIndexes[blockIndex + 1];
        const blockUncompressedLength = blockUncompressedLengths[blockIndex];
        const blockBase = (headerBaseSlot + blockIndex) * RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE;
        let sourceOffset = 0;
        for (let i = blockStart; i < blockEnd; ++i) {
            const entryOffset = sourceOffset;
            const entryLength = sourceLengths[i];
            if (columnarBlocks && entryLength !== 1) {
                throw new RangeError('Invalid columnar term-content block reference');
            }
            sourceOffset += entryLength;
            if (sourceOffset > blockUncompressedLength) {
                throw new RangeError('Invalid inline term-content block reference');
            }
            const encodedOffset = (!columnarBlocks && entryOffset === blockUncompressedLength) ? 0 : entryOffset;
            if (encodedOffset > RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET) {
                throw new RangeError('Inline term-content entry offset exceeds 20-bit limit');
            }
            contentOffsets[i] = blockBase + encodedOffset;
        }
        if (columnarBlocks ? sourceOffset !== (blockEnd - blockStart) : sourceOffset !== blockUncompressedLength) {
            throw new RangeError('Invalid inline term-content block reference');
        }
    }
    return contentOffsets;
}

/**
 * Checks whether every precompressed block entry offset fits in the 20-bit
 * packed reference format (`raw-block-v3`) and returns the exact slab size.
 * @param {Uint32Array} blockStartIndexes
 * @param {Uint32Array} blockUncompressedLengths
 * @param {Uint32Array} sourceLengths
 * @returns {{totalBytes: number, headerCount: number}|null}
 */
function planPackedBlockReferences(blockStartIndexes, blockUncompressedLengths, sourceLengths) {
    const blockCount = blockUncompressedLengths.length;
    if (blockCount === 0 || sourceLengths.length === 0) { return null; }
    let headerCount = 0;
    for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
        const start = blockStartIndexes[blockIndex];
        const end = blockStartIndexes[blockIndex + 1];
        const blockLen = blockUncompressedLengths[blockIndex];
        if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || end > sourceLengths.length || blockLen <= 0) {
            return null;
        }
        const entryCount = end - start;
        if (blockLen > RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET + 1) {
            // Only the last entry can be past 1 MiB if its start offset is <= max;
            // verify the last non-empty entry's start offset explicitly.
            let offset = 0;
            for (let i = start; i < end; ++i) {
                const len = sourceLengths[i];
                if (len > 0 && offset > RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET) {
                    return null;
                }
                offset += len;
            }
        }
        headerCount += Math.ceil(entryCount / RAW_TERM_CONTENT_PACKED_BLOCK_MAX_GROUP_ENTRIES);
    }
    const totalBytes = (headerCount * RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES) +
    (sourceLengths.length * RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES);
    if (!Number.isSafeInteger(totalBytes) || totalBytes > 0x7fffffff) { return null; }
    return {totalBytes, headerCount};
}

/**
 * Builds one contiguous `raw-block-v3` slab: for each block (split into groups
 * of at most 4096 entries), writes one 16-byte block header followed by 4-byte
 * `(entryIndex << 20) | entryOffset` words.
 * @param {{totalBytes: number, headerCount: number}} plan
 * @param {Uint32Array} blockStartIndexes
 * @param {Uint32Array} blockUncompressedLengths
 * @param {Uint32Array} sourceLengths
 * @param {number[]} blockOffsets
 * @param {number[]} blockLengths
 * @returns {Uint8Array}
 * @throws {RangeError} If any block header or entry offset is invalid.
 */
function createTermContentPackedReferenceSlab(
    plan,
    blockStartIndexes,
    blockUncompressedLengths,
    sourceLengths,
    blockOffsets,
    blockLengths,
) {
    const slab = new Uint8Array(plan.totalBytes);
    const view = new DataView(slab.buffer, slab.byteOffset, slab.byteLength);
    const slabU32 = IS_LITTLE_ENDIAN && (slab.byteOffset & 3) === 0 ?
        new Uint32Array(slab.buffer, slab.byteOffset, plan.totalBytes >>> 2) :
        null;
    const blockCount = blockUncompressedLengths.length;
    let byteCursor = 0;
    for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
        const blockStart = blockStartIndexes[blockIndex];
        const blockEnd = blockStartIndexes[blockIndex + 1];
        const blockUncompressedLength = blockUncompressedLengths[blockIndex];
        const blockOffset = blockOffsets[blockIndex];
        const blockLength = blockLengths[blockIndex];
        let sourceOffset = 0;
        for (let groupStart = blockStart; groupStart < blockEnd; groupStart += RAW_TERM_CONTENT_PACKED_BLOCK_MAX_GROUP_ENTRIES) {
            const groupEnd = Math.min(blockEnd, groupStart + RAW_TERM_CONTENT_PACKED_BLOCK_MAX_GROUP_ENTRIES);
            writeRawTermContentPackedBlockHeader(view, byteCursor, blockOffset, blockLength, blockUncompressedLength);
            byteCursor += RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
            if (slabU32 !== null) {
                let dstU32 = byteCursor >>> 2;
                for (let i = groupStart, localIdx = 0; i < groupEnd; ++i, ++localIdx, ++dstU32) {
                    const entryOffset = sourceOffset;
                    sourceOffset += sourceLengths[i];
                    if (sourceOffset > blockUncompressedLength) {
                        throw new RangeError('Invalid packed term-content block reference');
                    }
                    const encodedOffset = entryOffset === blockUncompressedLength ? 0 : entryOffset;
                    if (encodedOffset > RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET) {
                        throw new RangeError('Packed term-content entry offset exceeds 20-bit limit');
                    }
                    slabU32[dstU32] = ((localIdx << 20) | encodedOffset) >>> 0;
                }
                byteCursor = dstU32 << 2;
            } else {
                for (let i = groupStart, localIdx = 0; i < groupEnd; ++i, ++localIdx, byteCursor += 4) {
                    const entryOffset = sourceOffset;
                    sourceOffset += sourceLengths[i];
                    if (sourceOffset > blockUncompressedLength) {
                        throw new RangeError('Invalid packed term-content block reference');
                    }
                    const encodedOffset = entryOffset === blockUncompressedLength ? 0 : entryOffset;
                    if (encodedOffset > RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET) {
                        throw new RangeError('Packed term-content entry offset exceeds 20-bit limit');
                    }
                    view.setUint32(byteCursor, ((localIdx << 20) | encodedOffset) >>> 0, true);
                }
            }
        }
        if (sourceOffset !== blockUncompressedLength) {
            throw new RangeError('Invalid packed term-content block reference');
        }
    }
    if (byteCursor !== plan.totalBytes) {
        throw new RangeError('Packed term-content reference slab size mismatch');
    }
    return slab;
}

/**
 * @param {number} entryCount
 * @param {Uint32Array} blockStartIndexes
 * @param {number} slabOffset
 * @returns {Float64Array}
 * @throws {RangeError} If the reserved slab offset is invalid.
 */
function createTermContentPackedReferenceOffsets(entryCount, blockStartIndexes, slabOffset) {
    if (!Number.isSafeInteger(slabOffset) || slabOffset < 0) {
        throw new RangeError(`Invalid term content packed reference slab offset: ${slabOffset}`);
    }
    const contentOffsets = new Float64Array(entryCount);
    const blockCount = blockStartIndexes.length - 1;
    let off = slabOffset;
    for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
        const blockStart = blockStartIndexes[blockIndex];
        const blockEnd = blockStartIndexes[blockIndex + 1];
        for (let groupStart = blockStart; groupStart < blockEnd; groupStart += RAW_TERM_CONTENT_PACKED_BLOCK_MAX_GROUP_ENTRIES) {
            const groupEnd = Math.min(blockEnd, groupStart + RAW_TERM_CONTENT_PACKED_BLOCK_MAX_GROUP_ENTRIES);
            off += RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
            for (let i = groupStart; i < groupEnd; ++i, off += RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES) {
                contentOffsets[i] = off;
            }
        }
    }
    if (!Number.isSafeInteger(off)) {
        throw new RangeError(`Term content packed reference offset exceeds the safe integer range: ${off}`);
    }
    return contentOffsets;
}

/**
 * @param {Uint8Array[]} chunks
 * @param {Uint32Array} sourceLengths
 * @param {number} targetBytes
 * @returns {{packedChunks: Uint8Array[], blockStartIndexes: Uint32Array}}
 */
function packContentChunksIntoSlabs(chunks, sourceLengths, targetBytes) {
    const {blockStartIndexes, packedChunkLengths} = planContentSpansIntoSlabs(sourceLengths, targetBytes);
    const packedChunks = Array.from(packedChunkLengths, (length, blockIndex) => {
        const output = new Uint8Array(length);
        let offset = 0;
        for (let i = blockStartIndexes[blockIndex]; i < blockStartIndexes[blockIndex + 1]; ++i) {
            const bytes = chunks[i];
            output.set(bytes, offset);
            offset += bytes.byteLength;
        }
        return output;
    });
    return {packedChunks, blockStartIndexes};
}

/**
 * Establish eligibility before validation or selection can invoke accessors.
 * Ordinary source views and private columns stay stable until this synchronous
 * call reaches the planner; unusual views retain the original descriptors.
 * @param {Uint8Array} source
 * @param {Uint32Array} offsets
 * @param {Uint32Array} lengths
 * @returns {boolean}
 */
function canCoalesceContentSpans(source, offsets, lengths) {
    if (
        typeof ARRAY_BUFFER_BYTE_LENGTH_DESCRIPTOR?.get !== 'function' ||
        !isOrdinaryContentSpanView(source, Uint8Array.prototype, 'Uint8Array') ||
        !isOrdinaryContentSpanView(offsets, Uint32Array.prototype, 'Uint32Array') ||
        !isOrdinaryContentSpanView(lengths, Uint32Array.prototype, 'Uint32Array')
    ) { return false; }
    for (const column of [offsets, lengths]) {
        // Check internal buffer identity; instanceof alone accepts a shared
        // buffer whose prototype has been replaced with ArrayBuffer.prototype.
        try {
            ARRAY_BUFFER_BYTE_LENGTH_DESCRIPTOR.get.call(column.buffer);
        } catch {
            return false;
        }
    }
    return true;
}

/**
 * @param {Uint8Array|Uint32Array} view
 * @param {object} prototype
 * @param {string} tag
 * @returns {boolean}
 */
function isOrdinaryContentSpanView(view, prototype, tag) {
    return (
        typeof TYPED_ARRAY_TAG_DESCRIPTOR?.get === 'function' &&
        ArrayBuffer.isView(view) &&
        Object.getPrototypeOf(view) === prototype &&
        !Object.hasOwn(view, 'length') &&
        !Object.hasOwn(view, 'buffer') &&
        !Object.hasOwn(view, 'byteOffset') &&
        !Object.hasOwn(view, 'byteLength') &&
        TYPED_ARRAY_TAG_DESCRIPTOR.get.call(view) === tag
    );
}

/**
 * Re-packs a stable shared source using the exact block plan whose reference
 * offsets were already reserved.
 * @param {Uint8Array} sourceBytes
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {Uint32Array} blockStartIndexes
 * @param {Uint32Array} packedChunkLengths
 * @returns {Uint8Array[]}
 * @throws {RangeError} If the preserved block plan is inconsistent.
 */
function packPlannedContentSpansIntoSlabs(
    sourceBytes,
    sourceOffsets,
    sourceLengths,
    blockStartIndexes,
    packedChunkLengths,
) {
    if (blockStartIndexes.length !== packedChunkLengths.length + 1) {
        throw new RangeError('Packed term content fallback plan is invalid');
    }
    const packedChunks = new Array(packedChunkLengths.length);
    for (let blockIndex = 0; blockIndex < packedChunks.length; ++blockIndex) {
        packedChunks[blockIndex] = packContentSpanBlock(
            sourceBytes,
            sourceOffsets,
            sourceLengths,
            blockStartIndexes[blockIndex],
            blockStartIndexes[blockIndex + 1],
            packedChunkLengths[blockIndex],
            blockIndex,
        );
    }
    return packedChunks;
}

/**
 * @param {Uint8Array} sourceBytes
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {number} startIndex
 * @param {number} endIndex
 * @param {number} packedLength
 * @param {number} blockIndex
 * @returns {Uint8Array}
 * @throws {RangeError} If the preserved block length is inconsistent.
 */
function packContentSpanBlock(sourceBytes, sourceOffsets, sourceLengths, startIndex, endIndex, packedLength, blockIndex) {
    const output = new Uint8Array(packedLength);
    let outputOffset = 0;
    let runStart = sourceOffsets[startIndex];
    let runEnd = runStart;
    let runOutputOffset = 0;
    for (let i = startIndex; i < endIndex; ++i) {
        const sourceOffset = sourceOffsets[i];
        const length = sourceLengths[i];
        if (sourceOffset !== runEnd) {
            if (runEnd > runStart) { output.set(sourceBytes.subarray(runStart, runEnd), runOutputOffset); }
            runStart = sourceOffset;
            runOutputOffset = outputOffset;
        }
        runEnd = sourceOffset + length;
        outputOffset += length;
    }
    if (runEnd > runStart) { output.set(sourceBytes.subarray(runStart, runEnd), runOutputOffset); }
    if (outputOffset !== output.byteLength) {
        throw new RangeError(`Packed term content fallback block ${blockIndex} has an invalid length`);
    }
    return output;
}

/**
 * @param {Uint8Array} sourceBytes
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {number} targetBytes
 * @returns {{packedChunks: Uint8Array[], blockStartIndexes: Uint32Array}}
 */
function packContentSpansIntoSlabs(sourceBytes, sourceOffsets, sourceLengths, targetBytes) {
    const {blockStartIndexes, packedChunkLengths} = planContentSpansIntoSlabs(sourceLengths, targetBytes);
    const packedChunks = packPlannedContentSpansIntoSlabs(sourceBytes, sourceOffsets, sourceLengths, blockStartIndexes, packedChunkLengths);
    return {packedChunks, blockStartIndexes};
}
