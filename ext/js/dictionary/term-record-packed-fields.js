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

import {
    RAW_TERM_CONTENT_INLINE_BLOCK_MAX_BATCH_BLOCKS,
    RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES,
    RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET,
    RAW_TERM_CONTENT_PACKED_BLOCK_MAX_GROUP_ENTRIES,
    RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES,
} from './raw-term-content.js';
import {hashTermKeyBytes} from './term-key-hash.js';
import {compressTermContentZstd, isTermContentZstdInitialized} from './zstd-term-content.js';

const U16_NULL = 0xffff;
const U32_NULL = 0xffffffff;
const MAX_CONTENT_OFFSET_DELTA = U32_NULL - 1;
const LOOKUP_INDEX_RECORD_FIELDS_BYTES = 12;
const COMPACT_RECORD_FIELDS_HEADER_BYTES = 16;
const COMPACT_RECORD_FIELDS_BYTES_PER_ROW = 8;
const PACKED_RECORD_FIELDS_MAGIC = 0x3546524d;
const PACKED_RECORD_FIELDS_HEADER_BYTES = 28;
const PACKED_RECORD_FIELDS_MIN_ROWS = 512;
const PACKED_ZSTD_RECORD_FIELDS_MAGIC = 0x3646524d;
const PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES = 20;
const PACKED_ZSTD_RECORD_FIELDS_MIN_BYTES = 1024;
const MAX_PACKED_RECORD_FIELDS_BYTES = 512 * 1024;
const LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED = 5;
const LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD = 6;
const MRF5_FLAG_UNIFORM_SCORE = 1;
const MRF5_FLAG_U8_SCORE_KEYS = 2;
const MRF5_FLAG_REF_RUNS = 4;
const MRF5_FLAG_OFFSET_RUNS = 8;
const MRF5_FLAG_U8_LENGTHS = 16;
const MRF5_FLAG_INLINE_BLOCK_RUNS = 32;
const MRF5_FLAG_UNIT_LENGTHS = 64;
// Only inside an MRF6 frame. Restore absolute run starts before MRF5 validation.
const MRF5_FLAG_DELTA_RUNS = 128;
const DELTA_RUN_LAYOUT = MRF5_FLAG_OFFSET_RUNS | MRF5_FLAG_INLINE_BLOCK_RUNS | MRF5_FLAG_UNIT_LENGTHS;
const MIN_DELTA_RUNS = 128;
const MRF5_REF_RUN_MAX_LEN = 32768;
const MRF5_INLINE_BLOCK_RUN_MAX_LEN = 256;
const MRF5_INLINE_BLOCK_UNIT_RUN_MAX_LEN = 65536;
const MRF5_OFFSET_RUN_MAX_LEN = 0x7fffffff;
const INLINE_BLOCK_INDEX_SHIFT = 20;
const COMPACT_SCORE_HASH_CAPACITY = 4096;
const COMPACT_SCORE_HASH_MASK = COMPACT_SCORE_HASH_CAPACITY - 1;
const COMPACT_SCORE_HASH_MAX_LOAD = 2048;
const MAX_REUSABLE_SCRATCH_ROWS = 65536;

/** @type {Int32Array} */
const scoreHashKeys = new Int32Array(COMPACT_SCORE_HASH_CAPACITY);
/** @type {Uint16Array} */
const scoreHashValues = new Uint16Array(COMPACT_SCORE_HASH_CAPACITY);
/** @type {Uint16Array} */
const scoreHashUsedSlots = new Uint16Array(COMPACT_SCORE_HASH_MAX_LOAD);
/** @type {Uint16Array|null} */
let sharedScoreKeysScratch = null;
/** @type {Uint32Array|null} */
let sharedPackedRunsScratch = null;
/** @type {Uint32Array|null} */
let sharedDeltaOffsetsScratch = null;

/**
 * @typedef {{
 *   bytes: Uint8Array,
 *   format: number,
 *   hash: number,
 *   rowCount: number,
 *   uniqueCount: number,
 *   inlineBlockOffsets?: boolean,
 * }} PrecompressedPackedRecordFields
 */

/**
 * @param {number} bytes
 * @returns {number}
 */
function align4Bytes(bytes) {
    return (bytes + 3) & ~3;
}

/**
 * Checks whether the precompressed blocks qualify for `raw-block-v3` packed
 * reference slabs (matching `planPackedBlockReferences` in term-content-block-store.js).
 * @param {Uint32Array} blockStartIndexes
 * @param {Uint32Array} blockUncompressedLengths
 * @param {Uint32Array} uniqueLengths
 * @returns {boolean}
 */
export function canUsePackedBlockReferences(blockStartIndexes, blockUncompressedLengths, uniqueLengths) {
    const blockCount = blockUncompressedLengths.length;
    const uniqueCount = uniqueLengths.length;
    if (
        blockCount === 0 ||
        uniqueCount === 0 ||
        blockStartIndexes.length !== blockCount + 1 ||
        blockStartIndexes[0] !== 0 ||
        blockStartIndexes[blockCount] !== uniqueCount
    ) {
        return false;
    }
    let headerCount = 0;
    for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
        const start = blockStartIndexes[blockIndex];
        const end = blockStartIndexes[blockIndex + 1];
        const blockLen = blockUncompressedLengths[blockIndex];
        if (end <= start || end > uniqueCount || blockLen <= 0) {
            return false;
        }
        if (blockLen > RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET + 1) {
            let offset = 0;
            for (let i = start; i < end; ++i) {
                const len = uniqueLengths[i];
                if (len > 0 && offset > RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET) {
                    return false;
                }
                offset += len;
            }
        }
        headerCount += Math.ceil((end - start) / RAW_TERM_CONTENT_PACKED_BLOCK_MAX_GROUP_ENTRIES);
    }
    const totalBytes = (headerCount * RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES) +
    (uniqueCount * RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES);
    return Number.isSafeInteger(totalBytes) && totalBytes <= 0x7fffffff;
}

/**
 * Pre-encodes bit-identical MRF5/MRF6 packed record fields (offset runs,
 * reference runs, and raw-block-v4/v5 inline block runs) and their XXH32
 * checksum in parser workers for precompressed chunks.
 * @param {{
 *   rowCount: number,
 *   uniqueIndexList: Uint32Array,
 *   uniqueLengths: Uint32Array,
 *   blockStartIndexes: Uint32Array,
 *   blockUncompressedLengths: Uint32Array,
 *   scoreList: Int32Array|Float64Array,
 *   inlineBlockOffsets?: boolean,
 *   compactStorageTarget?: boolean,
 *   balancedStorageTarget?: boolean,
 * }} params
 * @returns {PrecompressedPackedRecordFields|null}
 */
export function encodePrecompressedPackedRecordFields(params) {
    const {
        rowCount: count,
        uniqueIndexList,
        uniqueLengths,
        blockStartIndexes,
        blockUncompressedLengths,
        scoreList,
        inlineBlockOffsets = false,
        compactStorageTarget = true,
    } = params;
    const refCount = uniqueLengths.length;
    const blockCount = blockStartIndexes.length - 1;
    if (
        count < PACKED_RECORD_FIELDS_MIN_ROWS ||
        refCount === 0 ||
        uniqueIndexList.length < count ||
        !(scoreList instanceof Int32Array) ||
        scoreList.length < count ||
        (inlineBlockOffsets && blockCount > RAW_TERM_CONTENT_INLINE_BLOCK_MAX_BATCH_BLOCKS) ||
        !canUsePackedBlockReferences(blockStartIndexes, blockUncompressedLengths, uniqueLengths)
    ) {
        return null;
    }

    let minLength = 0xffffffff;
    let maxLength = 0;
    for (let u = 0; u < refCount; ++u) {
        const len = uniqueLengths[u];
        if (len >= U16_NULL) { return null; }
        if (len < minLength) { minLength = len; }
        if (len > maxLength) { maxLength = len; }
    }

    // Build deltaOffsets[u] = contentOffsets[u] - contentOffsets[0], matching
    // either raw-block-v4 inline block offsets or raw-block-v3 reference offsets.
    let deltaOffsets;
    if (refCount <= MAX_REUSABLE_SCRATCH_ROWS) {
        if (sharedDeltaOffsetsScratch === null || sharedDeltaOffsetsScratch.length < refCount) {
            sharedDeltaOffsetsScratch = new Uint32Array(refCount);
        }
        deltaOffsets = sharedDeltaOffsetsScratch;
    } else {
        deltaOffsets = new Uint32Array(refCount);
    }
    if (inlineBlockOffsets) {
        for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
            const blockStart = blockStartIndexes[blockIndex];
            const blockEnd = blockStartIndexes[blockIndex + 1];
            const blockLen = blockUncompressedLengths[blockIndex];
            let entryOff = 0;
            for (let i = blockStart; i < blockEnd; ++i) {
                const encodedOff = entryOff === blockLen ? 0 : entryOff;
                if (encodedOff > RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET) { return null; }
                deltaOffsets[i] = ((blockIndex << 20) | encodedOff) >>> 0;
                entryOff += uniqueLengths[i];
            }
        }
    } else {
        let relOff = -RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
        for (let blockIndex = 0; blockIndex < blockCount; ++blockIndex) {
            const blockStart = blockStartIndexes[blockIndex];
            const blockEnd = blockStartIndexes[blockIndex + 1];
            for (let groupStart = blockStart; groupStart < blockEnd; groupStart += RAW_TERM_CONTENT_PACKED_BLOCK_MAX_GROUP_ENTRIES) {
                const groupEnd = Math.min(blockEnd, groupStart + RAW_TERM_CONTENT_PACKED_BLOCK_MAX_GROUP_ENTRIES);
                relOff += RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
                for (let i = groupStart; i < groupEnd; ++i, relOff += RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES) {
                    deltaOffsets[i] = relOff;
                }
            }
        }
        if (relOff > MAX_CONTENT_OFFSET_DELTA) { return null; }
    }

    // Deduplicate scores identically to term-record-opfs-store.js.
    const firstScore = scoreList[0];
    let firstDiff = 1;
    while (firstDiff < count && scoreList[firstDiff] === firstScore) { ++firstDiff; }
    const allSameScore = firstDiff === count;
    /** @type {number[]} */
    const scores = [firstScore];
    /** @type {Uint16Array|null} */
    let scoreKeys = null;
    if (!allSameScore) {
        if (count <= MAX_REUSABLE_SCRATCH_ROWS) {
            if (sharedScoreKeysScratch === null || sharedScoreKeysScratch.length < count) {
                sharedScoreKeysScratch = new Uint16Array(count);
            }
            scoreKeys = sharedScoreKeysScratch;
        } else {
            scoreKeys = new Uint16Array(count);
        }
        scoreKeys.fill(0, 0, firstDiff);
        /** @type {Map<number, number>|null} */
        let scoreIndexes = null;
        let usedSlotCount = 1;
        const firstSlot = (Math.imul(firstScore, 0x9e3779b1) >>> 20) & COMPACT_SCORE_HASH_MASK;
        scoreHashKeys[firstSlot] = firstScore;
        scoreHashValues[firstSlot] = 1;
        scoreHashUsedSlots[0] = firstSlot;
        let lastScore = firstScore;
        let lastScoreKey = 0;
        let compact = true;
        for (let i = firstDiff; i < count; ++i) {
            const score = scoreList[i];
            if (score === lastScore) {
                scoreKeys[i] = lastScoreKey;
                continue;
            }
            let scoreIndex = -1;
            if (scoreIndexes === null) {
                let slot = (Math.imul(score, 0x9e3779b1) >>> 20) & COMPACT_SCORE_HASH_MASK;
                for (;;) {
                    const stored = scoreHashValues[slot];
                    if (stored === 0) {
                        scoreIndex = scores.length;
                        if (scoreIndex >= U16_NULL) {
                            compact = false;
                            break;
                        }
                        if (usedSlotCount < COMPACT_SCORE_HASH_MAX_LOAD) {
                            scoreHashKeys[slot] = score;
                            scoreHashValues[slot] = scoreIndex + 1;
                            scoreHashUsedSlots[usedSlotCount++] = slot;
                        } else {
                            scoreIndexes = new Map();
                            for (let s = 0; s < scores.length; ++s) { scoreIndexes.set(scores[s], s); }
                            scoreIndexes.set(score, scoreIndex);
                        }
                        scores.push(score);
                        break;
                    }
                    if (scoreHashKeys[slot] === score) {
                        scoreIndex = stored - 1;
                        break;
                    }
                    slot = (slot + 1) & COMPACT_SCORE_HASH_MASK;
                }
                if (!compact) { break; }
            } else {
                scoreIndex = scoreIndexes.get(score) ?? -1;
                if (scoreIndex < 0) {
                    scoreIndex = scores.length;
                    if (scoreIndex >= U16_NULL) {
                        compact = false;
                        break;
                    }
                    scoreIndexes.set(score, scoreIndex);
                    scores.push(score);
                }
            }
            lastScore = score;
            lastScoreKey = scoreIndex;
            scoreKeys[i] = scoreIndex;
        }
        for (let u = 0; u < usedSlotCount; ++u) {
            scoreHashValues[scoreHashUsedSlots[u]] = 0;
        }
        if (!compact) { return null; }
    }

    const scoreCount = scores.length;
    const compactByteLength = COMPACT_RECORD_FIELDS_HEADER_BYTES + (scoreCount * 4) + (count * COMPACT_RECORD_FIELDS_BYTES_PER_ROW);
    if (scoreCount >= U16_NULL || compactByteLength >= count * LOOKUP_INDEX_RECORD_FIELDS_BYTES) {
        return null;
    }

    const maxByteLength = Math.min(compactByteLength, MAX_PACKED_RECORD_FIELDS_BYTES);
    const useUnitLengths = minLength === 1 && maxLength === 1;
    const useU8Lengths = !useUnitLengths && maxLength <= 255;
    const uniformScore = scoreCount === 1;
    const u8Scores = !uniformScore && scoreCount <= 256;
    const scoreKeyBytes = uniformScore ? 0 : align4Bytes(u8Scores ? count : count * 2);

    /** @type {Uint8Array|null} */
    let mrf5 = null;
    if (refCount * 2 <= count && refCount < U16_NULL) {
        const refLengthsBytes = align4Bytes(refCount * 2);
        const refBaseBytes = PACKED_RECORD_FIELDS_HEADER_BYTES + scoreCount * 4 + refCount * 4 + refLengthsBytes + scoreKeyBytes;
        const refMaxRuns = Math.floor((maxByteLength - 1 - refBaseBytes) / 4);
        if (refMaxRuns > 0) {
            const requiredRefRunWords = Math.min(count, refMaxRuns);
            let refRunsScratch;
            if (requiredRefRunWords <= MAX_REUSABLE_SCRATCH_ROWS * 2) {
                if (sharedPackedRunsScratch === null || sharedPackedRunsScratch.length < requiredRefRunWords) {
                    sharedPackedRunsScratch = new Uint32Array(requiredRefRunWords);
                }
                refRunsScratch = sharedPackedRunsScratch;
            } else {
                refRunsScratch = new Uint32Array(requiredRefRunWords);
            }
            let runCount = 0;
            let i = 0;
            let refOk = true;
            while (i < count) {
                if (runCount >= refMaxRuns) {
                    refOk = false;
                    break;
                }
                const startRef = uniqueIndexList[i];
                if (startRef >= refCount) { return null; }
                let j = i + 1;
                let mode = 0;
                if (j < count) {
                    const u1 = uniqueIndexList[j];
                    if (u1 >= refCount) { return null; }
                    if (u1 === startRef) {
                        const limit = Math.min(count, i + MRF5_REF_RUN_MAX_LEN);
                        ++j;
                        while (j < limit) {
                            const uj = uniqueIndexList[j];
                            if (uj >= refCount) { return null; }
                            if (uj !== startRef) { break; }
                            ++j;
                        }
                    } else if (u1 === startRef + 1) {
                        mode = 1;
                        const limit = Math.min(count, i + MRF5_REF_RUN_MAX_LEN);
                        let expected = startRef + 2;
                        ++j;
                        while (j < limit) {
                            const uj = uniqueIndexList[j];
                            if (uj >= refCount) { return null; }
                            if (uj !== expected) { break; }
                            ++expected;
                            ++j;
                        }
                    }
                }
                const runLen = j - i;
                refRunsScratch[runCount++] = (startRef | (mode << 16) | ((runLen - 1) << 17)) >>> 0;
                i = j;
            }
            const refByteLength = refBaseBytes + runCount * 4;
            if (refOk && Number.isSafeInteger(refByteLength) && refByteLength < maxByteLength) {
                const flags = (
                    MRF5_FLAG_REF_RUNS |
                    (uniformScore ? MRF5_FLAG_UNIFORM_SCORE : (u8Scores ? MRF5_FLAG_U8_SCORE_KEYS : 0))
                );
                mrf5 = new Uint8Array(refByteLength);
                const header = new Uint32Array(mrf5.buffer, 0, PACKED_RECORD_FIELDS_HEADER_BYTES / 4);
                header[0] = PACKED_RECORD_FIELDS_MAGIC;
                header[1] = count;
                header[2] = scoreCount;
                header[3] = LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED;
                header[4] = flags;
                header[5] = refCount;
                header[6] = runCount;

                let cursor = PACKED_RECORD_FIELDS_HEADER_BYTES;
                new Int32Array(mrf5.buffer, cursor, scoreCount).set(scores);
                cursor += scoreCount * 4;
                new Uint32Array(mrf5.buffer, cursor, refCount).set(deltaOffsets.subarray(0, refCount));
                cursor += refCount * 4;
                const outRefLens = new Uint16Array(mrf5.buffer, cursor, refCount);
                for (let u = 0; u < refCount; ++u) { outRefLens[u] = uniqueLengths[u]; }
                cursor += refLengthsBytes;
                new Uint32Array(mrf5.buffer, cursor, runCount).set(refRunsScratch.subarray(0, runCount));
                cursor += runCount * 4;
                if (!uniformScore && scoreKeys !== null) {
                    if (u8Scores) {
                        for (let r = 0; r < count; ++r) { mrf5[cursor + r] = scoreKeys[r]; }
                    } else {
                        new Uint16Array(mrf5.buffer, cursor, count).set(scoreKeys.subarray(0, count));
                    }
                }
            }
        }
    }

    if (mrf5 === null) {
        const lengthsBytes = useUnitLengths ? 0 : align4Bytes(useU8Lengths ? count : count * 2);
        const baseBytes = PACKED_RECORD_FIELDS_HEADER_BYTES + scoreCount * 4 + lengthsBytes + scoreKeyBytes;
        const maxRuns = Math.floor((maxByteLength - 1 - baseBytes) / 8);
        if (maxRuns <= 0) { return null; }

        const requiredRunWords = Math.min(count, maxRuns) * 2;
        let runsScratch;
        if (requiredRunWords <= MAX_REUSABLE_SCRATCH_ROWS * 2) {
            if (sharedPackedRunsScratch === null || sharedPackedRunsScratch.length < requiredRunWords) {
                sharedPackedRunsScratch = new Uint32Array(requiredRunWords);
            }
            runsScratch = sharedPackedRunsScratch;
        } else {
            runsScratch = new Uint32Array(requiredRunWords);
        }

        let runCount = 0;
        let i = 0;
        while (i < count) {
            if (runCount >= maxRuns) { return null; }
            const u0 = uniqueIndexList[i];
            if (u0 >= refCount) { return null; }
            const startDelta = deltaOffsets[u0];
            let j = i + 1;
            let mode = 0;
            if (j < count) {
                const u1 = uniqueIndexList[j];
                if (u1 >= refCount) { return null; }
                const d1 = deltaOffsets[u1];
                if (d1 === startDelta) {
                    const limit = Math.min(count, i + MRF5_OFFSET_RUN_MAX_LEN);
                    ++j;
                    while (j < limit) {
                        const uj = uniqueIndexList[j];
                        if (uj >= refCount) { return null; }
                        if (deltaOffsets[uj] !== startDelta) { break; }
                        ++j;
                    }
                } else if (inlineBlockOffsets) {
                    const len0 = uniqueLengths[u0];
                    const blockHi = startDelta >>> INLINE_BLOCK_INDEX_SHIFT;
                    const nextInBlock = (startDelta & RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET) + len0;
                    if (
                        nextInBlock <= RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET &&
                        d1 === (((blockHi << INLINE_BLOCK_INDEX_SHIFT) | nextInBlock) >>> 0)
                    ) {
                        mode = 1;
                        const inlineMax = useUnitLengths ? MRF5_INLINE_BLOCK_UNIT_RUN_MAX_LEN : MRF5_INLINE_BLOCK_RUN_MAX_LEN;
                        const limit = Math.min(count, i + inlineMax);
                        let curInBlock = nextInBlock + uniqueLengths[u1];
                        ++j;
                        while (j < limit && curInBlock <= RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET) {
                            const uj = uniqueIndexList[j];
                            if (uj >= refCount) { return null; }
                            if (deltaOffsets[uj] !== (((blockHi << INLINE_BLOCK_INDEX_SHIFT) | curInBlock) >>> 0)) { break; }
                            curInBlock += uniqueLengths[uj];
                            ++j;
                        }
                    }
                } else if (
                    d1 === startDelta + RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES &&
                    startDelta <= MAX_CONTENT_OFFSET_DELTA - RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES
                ) {
                    mode = 1;
                    const limit = Math.min(count, i + MRF5_OFFSET_RUN_MAX_LEN);
                    let expected = startDelta + (RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES * 2);
                    ++j;
                    while (j < limit && expected <= MAX_CONTENT_OFFSET_DELTA) {
                        const uj = uniqueIndexList[j];
                        if (uj >= refCount) { return null; }
                        if (deltaOffsets[uj] !== expected) { break; }
                        expected += RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES;
                        ++j;
                    }
                }
            }
            const runLen = j - i;
            runsScratch[runCount * 2] = startDelta;
            runsScratch[runCount * 2 + 1] = ((mode << 31) | (runLen - 1)) >>> 0;
            ++runCount;
            i = j;
        }

        const byteLength = baseBytes + runCount * 8;
        if (!Number.isSafeInteger(byteLength) || byteLength >= maxByteLength) { return null; }

        const flags = (
            MRF5_FLAG_OFFSET_RUNS |
            (inlineBlockOffsets ? MRF5_FLAG_INLINE_BLOCK_RUNS : 0) |
            (useUnitLengths ? MRF5_FLAG_UNIT_LENGTHS : (useU8Lengths ? MRF5_FLAG_U8_LENGTHS : 0)) |
            (uniformScore ? MRF5_FLAG_UNIFORM_SCORE : (u8Scores ? MRF5_FLAG_U8_SCORE_KEYS : 0))
        );
        mrf5 = new Uint8Array(byteLength);
        const header = new Uint32Array(mrf5.buffer, 0, PACKED_RECORD_FIELDS_HEADER_BYTES / 4);
        header[0] = PACKED_RECORD_FIELDS_MAGIC;
        header[1] = count;
        header[2] = scoreCount;
        header[3] = LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED;
        header[4] = flags;
        header[5] = 0;
        header[6] = runCount;

        let cursor = PACKED_RECORD_FIELDS_HEADER_BYTES;
        new Int32Array(mrf5.buffer, cursor, scoreCount).set(scores);
        cursor += scoreCount * 4;
        new Uint32Array(mrf5.buffer, cursor, runCount * 2).set(runsScratch.subarray(0, runCount * 2));
        cursor += runCount * 8;
        if (!useUnitLengths) {
            if (useU8Lengths) {
                for (let r = 0; r < count; ++r) {
                    mrf5[cursor + r] = uniqueLengths[uniqueIndexList[r]];
                }
                cursor += lengthsBytes;
            } else {
                const outLens = new Uint16Array(mrf5.buffer, cursor, count);
                for (let r = 0; r < count; ++r) {
                    outLens[r] = uniqueLengths[uniqueIndexList[r]];
                }
                cursor += lengthsBytes;
            }
        }
        if (!uniformScore && scoreKeys !== null) {
            if (u8Scores) {
                for (let r = 0; r < count; ++r) {
                    mrf5[cursor + r] = scoreKeys[r];
                }
            } else {
                new Uint16Array(mrf5.buffer, cursor, count).set(scoreKeys.subarray(0, count));
            }
        }
    }

    const compressed = compressPackedRecordFields(mrf5, count, compactStorageTarget ? 2 : 1);
    const output = compressed ?? mrf5;
    const format = compressed === null ? LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED : LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD;
    return {
        bytes: output,
        format,
        hash: hashTermKeyBytes(output),
        rowCount: count,
        uniqueCount: refCount,
        ...(inlineBlockOffsets ? {inlineBlockOffsets: true} : {}),
    };
}

/**
 * MBC5 assigns consecutive entry indices until a duplicate points backwards.
 * Predict the next unused index, including across duplicate runs. Unsigned
 * subtraction also makes a jump to the next block exact modulo 2^32. Store
 * distance and (length - 1, mode) as eight little-endian byte planes so Zstd
 * sees the common small values together. Scores and outer MRF6 stay unchanged.
 * @param {Uint8Array} packed
 * @returns {Uint8Array}
 */
function preparePackedRecordFieldDeltas(packed) {
    const words = new Uint32Array(packed.buffer, packed.byteOffset, packed.byteLength / 4);
    const n = words[6];
    if ((words[4] & DELTA_RUN_LAYOUT) !== DELTA_RUN_LAYOUT || n < MIN_DELTA_RUNS) { return packed; }
    const start = PACKED_RECORD_FIELDS_HEADER_BYTES / 4 + words[2];
    const output = new Uint8Array(packed);
    output[16] |= MRF5_FLAG_DELTA_RUNS;
    const planes = output.subarray(start * 4);
    let next = 0;
    for (let i = 0; i < n; ++i) {
        const offset = words[start + 2 * i];
        const run = words[start + 2 * i + 1];
        const distance = next - offset;
        const modeLength = (run << 1) | (run >>> 31);
        next = Math.max(next, offset + ((run >>> 31) === 0 ? 1 : (run & 0x7fffffff) + 1));
        // Keep each plane at a fixed stride in the hot loop.
        planes[i] = distance;
        planes[i + n] = distance >>> 8;
        planes[i + 2 * n] = distance >>> 16;
        planes[i + 3 * n] = distance >>> 24;
        planes[i + 4 * n] = modeLength;
        planes[i + 5 * n] = modeLength >>> 8;
        planes[i + 6 * n] = modeLength >>> 16;
        planes[i + 7 * n] = modeLength >>> 24;
    }
    return output;
}

/**
 * Restore an owned MRF6 decompression result before normal MRF5 validation.
 * Older frames already contain canonical runs. Bound the scratch copy before
 * trusting any decoded dimensions.
 * @param {Uint8Array} bytes
 * @param {import('./term-lookup-native-validation.js').NativeRestorePackedRuns|null} [restoreRuns]
 * @throws {Error} If the encoded runs exceed the decoded frame.
 */
export function restorePackedRecordFieldDeltas(bytes, restoreRuns = null) {
    if (bytes.byteLength < PACKED_RECORD_FIELDS_HEADER_BYTES || (bytes[16] & MRF5_FLAG_DELTA_RUNS) === 0) { return; }
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
    const n = words[6];
    const start = PACKED_RECORD_FIELDS_HEADER_BYTES / 4 + words[2];
    if (
        (words[4] & DELTA_RUN_LAYOUT) !== DELTA_RUN_LAYOUT ||
        bytes.byteLength > MAX_PACKED_RECORD_FIELDS_BYTES || n > words[1] ||
        start + n * 2 > words.length
    ) {
        throw new Error('Invalid packed term-record delta runs');
    }
    const payload = bytes.subarray(start * 4, start * 4 + n * 8);
    if (n >= MIN_DELTA_RUNS && restoreRuns?.(payload)) {
        words[4] &= ~MRF5_FLAG_DELTA_RUNS;
        return;
    }
    const planes = new Uint8Array(payload);
    let next = 0;
    for (let i = 0; i < n; ++i) {
        const distance = planes[i] | (planes[i + n] << 8) | (planes[i + 2 * n] << 16) | (planes[i + 3 * n] << 24);
        const modeLength = (
            planes[i + 4 * n] | (planes[i + 5 * n] << 8) |
            (planes[i + 6 * n] << 16) | (planes[i + 7 * n] << 24)
        );
        const offset = (next - distance) >>> 0;
        words[start + 2 * i] = offset;
        words[start + 2 * i + 1] = (modeLength >>> 1) | (modeLength << 31);
        next = Math.max(next, offset + ((modeLength & 1) === 0 ? 1 : (modeLength >>> 1) + 1));
    }
    words[4] &= ~MRF5_FLAG_DELTA_RUNS;
}

/**
 * Compress a newly encoded MRF5 frame without modifying its fallback bytes.
 * @param {Uint8Array} packed
 * @param {number} count
 * @param {number} level
 * @returns {Uint8Array|null}
 */
export function compressPackedRecordFields(packed, count, level) {
    if (packed.byteLength < PACKED_ZSTD_RECORD_FIELDS_MIN_BYTES || !isTermContentZstdInitialized()) { return null; }
    try {
        const input = preparePackedRecordFieldDeltas(packed);
        const compressed = compressTermContentZstd(input, null, input === packed ? level : 1);
        const totalLength = PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES + align4Bytes(compressed.byteLength);
        if (compressed.byteLength > 0 && totalLength + 64 < packed.byteLength) {
            const output = new Uint8Array(totalLength);
            const header = new Uint32Array(output.buffer, 0, PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES / 4);
            header[0] = PACKED_ZSTD_RECORD_FIELDS_MAGIC;
            header[1] = count;
            header[2] = packed.byteLength;
            header[3] = LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD;
            header[4] = compressed.byteLength;
            output.set(compressed, PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES);
            return output;
        }
    } catch (_) {
        // Keep the canonical MRF5 on compression failure.
    }
    return null;
}
