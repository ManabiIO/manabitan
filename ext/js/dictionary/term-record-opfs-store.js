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
//# allFunctionsCalledOnLoad

import {compressPackedRecordFields, restorePackedRecordFieldDeltas} from './term-record-packed-fields.js';
import {MAX_CHECKPOINT_SHARD_NAME_LENGTH} from './dictionary-import-journal.js';
import {openSyncImportIndexWriter, SyncImportIndexWriter} from './term-record-import-index-writer.js';
import {createImportIndexWorkerClient, WorkerImportIndexWriter} from './term-record-import-index-worker-client.js';
import {buildTermLookupFilter, buildTermLookupFilterFromBase, MIN_EXACT_LOOKUP_SOURCE_BYTES, MIN_RETAINED_EXACT_LOOKUP_SOURCE_BYTES, termLookupFilterMayContain, termLookupLeadByteMaskMayContain} from './term-lookup-route.js';
import {createTermKeyHashState, finishTermKeyHashState, updateTermKeyHashState} from './term-key-hash.js';
import {reportDiagnostics} from '../core/diagnostics-reporter.js';
import {safePerformance} from '../core/safe-performance.js';
import {toError} from '../core/to-error.js';
import {
    RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME,
    RAW_TERM_CONTENT_DICT_NAME,
    RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME,
    RAW_TERM_CONTENT_TOKEN_DICT_NAME,
    decodeRawTermContentTokenGlossaryJson,
    getRawTermContentBlockCompressionDictName,
} from './raw-term-content.js';
import {
    V9_FLAG_SORTED_FC_KEYS,
    V9_FLAG_ZSTD_BASE_COLUMNS,
    V9_FLAG_ZSTD_KEYS,
    appendExactRowMatches,
    appendPrefixIdMatches,
    copyTermLookupWriterPayload,
    decodeLz4LookupKeys,
    encodePersistedTermLookupIndex,
    encodePersistedTermLookupIndexFromPreinternedPlan,
    findExactKey,
    findExactRows,
    findPrefixRows,
    findSequenceRows,
    getPersistedTermLookupBaseBytes,
    getPersistedTermKeyBytes,
    getPersistedTermSequence,
    getNativeTermLookupEncoding,
    hasPersistedTermLookupWriterProof,
    hashTermLookupKeyBytes,
    checkPredecodedSortedFcBucketMatch,
    inspectPersistedTermLookupSortedFcZstdJobs,
    inspectPersistedTermLookupZstdSections,
    ownedTermLookupIndexHasAnyKey,
    parseChecksummedPersistedTermLookupIndex,
    persistedTermLookupBaseUsesZstdKeys,
    planSortedFcPairedBucketJobs,
    queryDecodedExactLookupIndex,
    rebuildPersistedTermLookupIndexFromBase,
    splitPersistedTermLookupIndex,
    warmPersistedTermPrefixIndex,
} from './term-lookup-index.js';
import {wrapCompressedTermContentBlock} from './term-content-block-envelope.js';
import * as zstdTermContent from './zstd-term-content.js';
import {
    ZSTD_DECODER_PREGROW_FRAME,
    ZSTD_DECODER_WARMUP_FRAME,
    ZSTD_JMDICT_DECODER_WARMUP_FRAME,
    decompressEnvelopedTermContentZstd,
    decompressTermContentZstd,
    initializeTermContentZstd,
    isTermContentZstdInitialized,
} from './zstd-term-content.js';
import {
    hasCompletePreparedTermLookupIndexes,
    MAX_PREPARED_TERM_LOOKUP_INDEX_ROWS,
    prepareTermLookupIndexesFromPreinternedPlan,
} from './term-lookup-index-preparation.js';
import {
    compactTermRecordPreinternedPlan,
    createTermRecordPreinternedPlanBuilder,
    getTermRecordPreinternedPlan,
    hasCompleteTermRecordPreinternedPlan,
    isTermRecordReadingIndexArray,
    selectTermRecordPreinternedPlan,
    sliceTermRecordPreinternedPlan,
} from './term-record-preinterned-plan.js';

const SHARD_DIRECTORY_NAME = 'manabitan-term-records';
const SHARD_FILE_PREFIX = 'dict-';
const SHARD_FILE_SUFFIX = '.mbtr';
const LOOKUP_INDEX_FILE_SUFFIX = '.mbti';
const SHARD_FILE_CONTENT_DICT_SEPARATOR = '|';
const SHARD_FILE_SEGMENT_SEPARATOR = '^';
const BINARY_MAGIC_TEXT = 'MBTRD16X';
const BINARY_MAGIC_BYTES = 8;
const SHARD_GENERATION_BYTES = 16;
const BINARY_HEADER_PREFIX_BYTES = BINARY_MAGIC_BYTES + SHARD_GENERATION_BYTES;
const U32_NULL = 0xffffffff;
const MAX_TERM_RECORD_ID = U32_NULL - 1;
const MAX_CONTENT_OFFSET_DELTA = U32_NULL - 1;
const U32_RANGE = 0x100000000;
const U16_NULL = 0xffff;
/** @type {Uint32Array|null} */
let sharedExactLookupKeyOffsetScratch = null;
const DEFAULT_FLUSH_THRESHOLD_BYTES = 8 * 1024 * 1024;
const LOW_MEMORY_FLUSH_THRESHOLD_BYTES = 8 * 1024 * 1024;
const PREFIX_WARM_YIELD_BUDGET_MS = 8;
const HIGH_MEMORY_FLUSH_THRESHOLD_BYTES = 16 * 1024 * 1024;
const DEFAULT_QUEUED_WRITE_BUDGET_BYTES = 64 * 1024 * 1024;
const LOW_MEMORY_QUEUED_WRITE_BUDGET_BYTES = 24 * 1024 * 1024;
const HIGH_MEMORY_QUEUED_WRITE_BUDGET_BYTES = 96 * 1024 * 1024;
const DEFAULT_WRITE_COALESCE_TARGET_BYTES = 4 * 1024 * 1024;
const LOW_MEMORY_WRITE_COALESCE_TARGET_BYTES = 1024 * 1024;
const HIGH_MEMORY_WRITE_COALESCE_TARGET_BYTES = 16 * 1024 * 1024;
const LARGE_IMPORT_EXPECTED_BYTES_THRESHOLD = 512 * 1024 * 1024;
const LARGE_IMPORT_WRITE_COALESCE_TARGET_BYTES = 64 * 1024 * 1024;
const WRITE_COALESCE_MAX_CHUNKS = 512;
const MAX_SHARD_SEGMENT_FILE_BYTES = 1024 * 1024 * 1024;
const SHARD_LOAD_CONCURRENCY = 3;
const LOOKUP_INDEX_MAGIC_TEXT = 'MBTIDX11';
const LOOKUP_INDEX_MAGIC_BYTES = 8;
const LOOKUP_INDEX_FILE_HEADER_BYTES = 40;
const LOOKUP_INDEX_CHUNK_HEADER_BYTES = 40;
const LOOKUP_INDEX_RECORD_FIELDS_BYTES = 12;
const LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY = 1;
const LOOKUP_INDEX_RECORD_FIELDS_FORMAT_COMPACT = 2;
const LOOKUP_INDEX_RECORD_FIELDS_FORMAT_FLOAT64_SCORE = 3;
const LOOKUP_INDEX_RECORD_FIELDS_FORMAT_REFERENCES = 4;
const LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED = 5;
const LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD = 6;
const LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4 = 7;
const FLOAT64_SCORE_RECORD_FIELDS_BYTES = 16;
const COMPACT_RECORD_FIELDS_MAGIC = 0x3246524d;
const COMPACT_RECORD_FIELDS_HEADER_BYTES = 16;
const COMPACT_RECORD_FIELDS_BYTES_PER_ROW = 8;
const REFERENCE_RECORD_FIELDS_MAGIC = 0x3446524d;
const REFERENCE_RECORD_FIELDS_HEADER_BYTES = 20;
const REFERENCE_RECORD_FIELDS_BYTES_PER_ROW = 4;
const PACKED_RECORD_FIELDS_MAGIC = 0x3546524d;
const PACKED_RECORD_FIELDS_HEADER_BYTES = 28;
const PACKED_RECORD_FIELDS_MIN_ROWS = 512;
const PACKED_ZSTD_RECORD_FIELDS_MAGIC = 0x3646524d;
const PACKED_LZ4_RECORD_FIELDS_MAGIC = 0x3746524d;
const PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES = 20;
// Keep whole-chunk packed record-field frames bounded (compressed MRF6/MRF7
// frames stay well below the default 256 KiB content-reference iteration budget).
const MAX_PACKED_RECORD_FIELDS_BYTES = 512 * 1024;
// Smallest valid persisted chunk: 40-byte chunk header + 48-byte index container/base header + >=12-byte record fields.
const MIN_LOOKUP_INDEX_CHUNK_BYTES = LOOKUP_INDEX_CHUNK_HEADER_BYTES + 48 + LOOKUP_INDEX_RECORD_FIELDS_BYTES;
const MRF5_FLAG_UNIFORM_SCORE = 1;
const MRF5_FLAG_U8_SCORE_KEYS = 2;
const MRF5_FLAG_REF_RUNS = 4;
const MRF5_FLAG_OFFSET_RUNS = 8;
const MRF5_FLAG_U8_LENGTHS = 16;
const MRF5_FLAG_INLINE_BLOCK_RUNS = 32;
const MRF5_FLAG_UNIT_LENGTHS = 64;
const MRF5_VALID_FLAGS_MASK = (
    MRF5_FLAG_UNIFORM_SCORE |
    MRF5_FLAG_U8_SCORE_KEYS |
    MRF5_FLAG_REF_RUNS |
    MRF5_FLAG_OFFSET_RUNS |
    MRF5_FLAG_U8_LENGTHS |
    MRF5_FLAG_INLINE_BLOCK_RUNS |
    MRF5_FLAG_UNIT_LENGTHS
);
const MRF5_REF_RUN_MAX_LEN = 32768;
const MRF5_INLINE_BLOCK_RUN_MAX_LEN = 256;
const MRF5_INLINE_BLOCK_UNIT_RUN_MAX_LEN = 65536;
const MRF5_INLINE_BLOCK_OFFSET_MASK = 0xfffff;
const MRF5_OFFSET_RUN_MAX_LEN = 0x7fffffff;
const COMPACT_SCORE_TABLE_RADIUS = 256;
const COMPACT_SCORE_TABLE_MIN_ROWS = 64;
const COMPACT_SCORE_HASH_CAPACITY = 4096;
const COMPACT_SCORE_HASH_MASK = COMPACT_SCORE_HASH_CAPACITY - 1;
const COMPACT_SCORE_HASH_MAX_LOAD = 2048;
const LOOKUP_INDEX_FLUSH_THRESHOLD_BYTES = 2 * 1024 * 1024;
const EAGER_IMPORT_LOOKUP_INDEX_WRITE_START_BYTES = 512 * 1024;
const MIN_INDEX_WORKER_QUEUED_BYTES = 512 * 1024;
const MIN_INDEX_WORKER_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_COMPACT_LOOKUP_INDEX_ROWS = MAX_PREPARED_TERM_LOOKUP_INDEX_ROWS;
const PERSISTED_ONLY_IMPORT_ROW_THRESHOLD = 250000;
const STORAGE_READ_RETRY_COUNT = 2;
const REPAIR_YIELD_BUDGET_MS = 8;
const MAX_LOOKUP_INDEX_OVERHEAD_BYTES = 64 * 1024 * 1024;
const MAX_LOOKUP_INDEX_BYTES_PER_RECORD = 512;
/** @typedef {{uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}} ResolvedContentReferences */
/** @type {WeakMap<object, {references: ResolvedContentReferences, boundedInlineColumnar: boolean}>} */
const resolvedContentReferenceOrigins = new WeakMap();
const ARRAY_BUFFER_BYTE_LENGTH_DESCRIPTOR = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength');
/** @type {{get?: (this: Uint32Array) => number}|undefined} */
const TYPED_ARRAY_BYTE_OFFSET_DESCRIPTOR = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint32Array.prototype), 'byteOffset');
const MAX_SINGLE_LOOKUP_INDEX_READ_BYTES = 32 * 1024 * 1024;
const MIN_DIRECT_LOOKUP_INDEX_READ_BYTES = 8 * 1024 * 1024;
const LOOKUP_INDEX_READ_AHEAD_BYTES = 16 * 1024 * 1024;
const EMPTY_BYTES = new Uint8Array(0);
const TOKEN_GLOSSARY_WARMUP_SAMPLE = new Uint8Array([0x01, 0x01, 0x22, 0x61, 0x22, 0x5d, 0x7d, 0x5d]);
/** @type {Uint8Array|null} */
let envelopedZstdDecoderWarmupFrame = null;
/** @type {Uint8Array|null} */
let envelopedZstdDecoderPregrowFrame = null;
let zstdDecoderWarmedUp = false;
const lookupZstdWarmupTextDecoder = new TextDecoder();

/**
 * Best-effort idle warmup for the Zstd block decoder (including its retained
 * 4 MiB output buffer) and the binary token glossary decoder so the first
 * lookup avoids cold compilation and allocation overhead.
 */
export function prewarmLookupZstdDecoder() {
    if (zstdDecoderWarmedUp || !isTermContentZstdInitialized()) { return; }
    zstdDecoderWarmedUp = true;
    try {
        envelopedZstdDecoderWarmupFrame ??= wrapCompressedTermContentBlock(ZSTD_DECODER_WARMUP_FRAME);
        decompressEnvelopedTermContentZstd(envelopedZstdDecoderWarmupFrame, null, {maxOutputSize: 4096});
        envelopedZstdDecoderPregrowFrame ??= wrapCompressedTermContentBlock(ZSTD_DECODER_PREGROW_FRAME);
        decompressEnvelopedTermContentZstd(envelopedZstdDecoderPregrowFrame, null, {maxOutputSize: 4 * 1024 * 1024});
        try {
            const envelopedJmdict = wrapCompressedTermContentBlock(ZSTD_JMDICT_DECODER_WARMUP_FRAME);
            decompressEnvelopedTermContentZstd(envelopedJmdict, 'jmdict', {maxOutputSize: 4096});
        } catch (_) {
            // Best-effort dictionary warmup; mock/dictless envs remain valid.
        }
        decodeRawTermContentTokenGlossaryJson(TOKEN_GLOSSARY_WARMUP_SAMPLE, 0, TOKEN_GLOSSARY_WARMUP_SAMPLE.byteLength, lookupZstdWarmupTextDecoder);
    } catch (_) {
        zstdDecoderWarmedUp = false;
    }
}

// Keep routing filters available for large dictionaries even when retaining
// every index body would exceed the bounded in-memory cache. A route with
// uncached bodies still narrows the normal ranged-reader path.
const MAX_EXACT_LOOKUP_ROUTE_BYTES = 32 * 1024 * 1024;
const MAX_EXACT_LOOKUP_SELECTED_BYTES = 64 * 1024 * 1024;
const MAX_EXACT_LOOKUP_CACHED_BYTES = 32 * 1024 * 1024;
const MAX_FILE_SLICE_EXACT_SELECTION_CHUNKS = 128;
const MAX_EXACT_LOOKUP_SELECTED_FRACTION = 0.75;
const MAX_EXACT_LOOKUP_DECODED_CACHE_CHUNKS = 16;
const MAX_EXACT_LOOKUP_DECODED_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_EXACT_LOOKUP_ROUTE_CHUNKS = 512;
const MAX_EXACT_LOOKUP_ROUTE_TERMS = 256;
const MAX_REUSABLE_RECORD_FIELD_SCRATCH_ROWS = 262144;
const sharedScoreHashKeys = new Int32Array(COMPACT_SCORE_HASH_CAPACITY);
const sharedScoreHashValues = new Uint16Array(COMPACT_SCORE_HASH_CAPACITY);
const sharedScoreHashUsedSlots = new Uint16Array(COMPACT_SCORE_HASH_MAX_LOAD);
/** @type {Uint16Array|null} */
let sharedScoreKeysScratch = null;
/** @type {Uint32Array|null} */
let sharedDeltaOffsetsScratch = null;
/** @type {Uint32Array|null} */
let sharedPackedRunsScratch = null;

/**
 * @param {number} format
 * @returns {number}
 */
function getRecordFieldsHeaderBytes(format) {
    if (format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_COMPACT) { return COMPACT_RECORD_FIELDS_HEADER_BYTES; }
    if (format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_REFERENCES) { return REFERENCE_RECORD_FIELDS_HEADER_BYTES; }
    if (format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED) { return PACKED_RECORD_FIELDS_HEADER_BYTES; }
    if (
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD ||
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4
    ) { return PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES; }
    return 0;
}

/**
 * @param {number} format
 * @returns {boolean}
 */
function isValidRecordFieldsFormat(format) {
    return (
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY ||
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_COMPACT ||
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_FLOAT64_SCORE ||
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_REFERENCES ||
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED ||
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD ||
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4
    );
}

/**
 * @param {number} value
 * @returns {number}
 */
function align4Bytes(value) {
    return Math.ceil(value / 4) * 4;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @throws {Error}
 */
function assertZeroPadding(bytes, start, end) {
    for (let i = start; i < end; ++i) {
        if (bytes[i] !== 0) {
            throw new Error('Packed term-record fields padding is invalid');
        }
    }
}

/**
 * Parses an on-disk decimal filename field without allowing Number rounding,
 * prefixes, signs, whitespace, or other non-canonical spellings.
 * @param {string} value
 * @returns {number|null}
 */
function parseCanonicalSafeInteger(value) {
    if (!/^(?:0|[1-9][0-9]*)$/.test(value)) { return null; }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && String(parsed) === value ? parsed : null;
}

/**
 * @param {Uint8Array} content
 * @param {number} offset
 * @param {number} count
 * @param {number} format
 * @returns {number}
 * @throws {Error}
 */
function getRecordFieldsByteLength(content, offset, count, format) {
    if (format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY) {
        return count * LOOKUP_INDEX_RECORD_FIELDS_BYTES;
    }
    if (format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_FLOAT64_SCORE) {
        return count * FLOAT64_SCORE_RECORD_FIELDS_BYTES;
    }
    if (
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD ||
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4
    ) {
        if (offset < 0 || (offset + PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES) > content.byteLength) {
            throw new Error('Invalid compressed packed term-record fields header');
        }
        const expectedMagic = format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4 ?
            PACKED_LZ4_RECORD_FIELDS_MAGIC :
            PACKED_ZSTD_RECORD_FIELDS_MAGIC;
        const view = new DataView(content.buffer, content.byteOffset + offset, PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES);
        const rawByteLength = view.getUint32(8, true);
        const compressedByteLength = view.getUint32(16, true);
        if (
            view.getUint32(0, true) !== expectedMagic ||
            view.getUint32(4, true) !== count ||
            view.getUint32(12, true) !== format ||
            rawByteLength <= PACKED_RECORD_FIELDS_HEADER_BYTES ||
            rawByteLength >= count * LOOKUP_INDEX_RECORD_FIELDS_BYTES ||
            compressedByteLength === 0 ||
            compressedByteLength >= rawByteLength
        ) {
            throw new Error('Invalid compressed packed term-record fields dimensions');
        }
        const byteLength = PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES + align4Bytes(compressedByteLength);
        if (!Number.isSafeInteger(byteLength)) {
            throw new Error('Compressed packed term-record fields length is unsafe');
        }
        return byteLength;
    }
    if (format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED) {
        if (offset < 0 || (offset + PACKED_RECORD_FIELDS_HEADER_BYTES) > content.byteLength) {
            throw new Error('Invalid packed term-record fields header');
        }
        const view = new DataView(content.buffer, content.byteOffset + offset, PACKED_RECORD_FIELDS_HEADER_BYTES);
        const scoreCount = view.getUint32(8, true);
        const flags = view.getUint32(16, true);
        const tableCount = view.getUint32(20, true);
        const runCount = view.getUint32(24, true);
        if (
            view.getUint32(0, true) !== PACKED_RECORD_FIELDS_MAGIC ||
            view.getUint32(4, true) !== count ||
            scoreCount === 0 ||
            scoreCount >= U16_NULL ||
            view.getUint32(12, true) !== LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED ||
            (flags & ~MRF5_VALID_FLAGS_MASK) !== 0
        ) {
            throw new Error('Invalid packed term-record fields dimensions');
        }
        const uniformScore = (flags & MRF5_FLAG_UNIFORM_SCORE) !== 0;
        const u8Scores = (flags & MRF5_FLAG_U8_SCORE_KEYS) !== 0;
        const refRuns = (flags & MRF5_FLAG_REF_RUNS) !== 0;
        const offsetRuns = (flags & MRF5_FLAG_OFFSET_RUNS) !== 0;
        const u8Lengths = (flags & MRF5_FLAG_U8_LENGTHS) !== 0;
        const inlineBlockRuns = (flags & MRF5_FLAG_INLINE_BLOCK_RUNS) !== 0;
        const unitLengths = (flags & MRF5_FLAG_UNIT_LENGTHS) !== 0;
        if (
            (uniformScore && u8Scores) ||
            (uniformScore && scoreCount !== 1) ||
            (u8Scores && scoreCount > 256) ||
            refRuns === offsetRuns ||
            (u8Lengths && !offsetRuns) ||
            (unitLengths && (!offsetRuns || u8Lengths)) ||
            (inlineBlockRuns && !offsetRuns) ||
            (refRuns && (tableCount === 0 || tableCount >= U16_NULL)) ||
            (!refRuns && tableCount !== 0) ||
            runCount === 0 ||
            runCount > count
        ) {
            throw new Error('Invalid packed term-record fields flags');
        }
        const offsetLengthsBytes = unitLengths ? 0 : align4Bytes(u8Lengths ? count : count * 2);
        const bodyBytes = refRuns ?
            (tableCount * 4) + align4Bytes(tableCount * 2) + (runCount * 4) :
            (runCount * 8) + offsetLengthsBytes;
        const scoreKeyBytes = uniformScore ? 0 : align4Bytes(u8Scores ? count : count * 2);
        const byteLength = PACKED_RECORD_FIELDS_HEADER_BYTES + (scoreCount * 4) + bodyBytes + scoreKeyBytes;
        if (!Number.isSafeInteger(byteLength)) {
            throw new Error('Packed term-record fields length is unsafe');
        }
        return byteLength;
    }
    const references = format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_REFERENCES;
    const headerBytes = references ? REFERENCE_RECORD_FIELDS_HEADER_BYTES : COMPACT_RECORD_FIELDS_HEADER_BYTES;
    if (
        (!references && format !== LOOKUP_INDEX_RECORD_FIELDS_FORMAT_COMPACT) ||
        offset < 0 ||
        (offset + headerBytes) > content.byteLength
    ) {
        throw new Error('Invalid compact term-record fields header');
    }
    const view = new DataView(
        content.buffer,
        content.byteOffset + offset,
        headerBytes,
    );
    const scoreCount = view.getUint32(8, true);
    if (
        view.getUint32(0, true) !== (references ? REFERENCE_RECORD_FIELDS_MAGIC : COMPACT_RECORD_FIELDS_MAGIC) ||
        view.getUint32(4, true) !== count ||
        scoreCount === 0 ||
        scoreCount >= U16_NULL ||
        view.getUint32(12, true) !== format
    ) {
        throw new Error('Invalid compact term-record fields dimensions');
    }
    const referenceCount = references ? view.getUint32(16, true) : 0;
    if (references && (referenceCount === 0 || referenceCount >= U16_NULL)) {
        throw new Error('Compact term-record reference count is invalid');
    }
    const byteLength = headerBytes + (scoreCount * 4) + (references ?
        (referenceCount * 4) + (Math.ceil(referenceCount / 2) * 4) + (count * REFERENCE_RECORD_FIELDS_BYTES_PER_ROW) :
        count * COMPACT_RECORD_FIELDS_BYTES_PER_ROW);
    if (!Number.isSafeInteger(byteLength)) {
        throw new Error('Compact term-record fields length is unsafe');
    }
    return byteLength;
}

/**
 * @typedef {{
 *   offsets: Uint32Array|null,
 *   lengths: Uint16Array|null,
 *   lengthsU8: Uint8Array|null,
 *   referenceKeys: Uint16Array|null,
 *   scoreKeys: Uint16Array|null,
 *   scoreKeysU8: Uint8Array|null,
 *   scores: Int32Array,
 *   refRuns: Uint32Array|null,
 *   offsetRuns: Uint32Array|null,
 *   inlineBlockRuns: boolean,
 *   unitLengths: boolean,
 *   runEnds: Uint32Array|null,
 * }} CompactRecordFields
 */

/**
 * Builds CompactRecordFields views over an already-validated MRF5 buffer.
 * @param {Uint8Array} bytes
 * @param {number} count
 * @param {Uint32Array} runEnds
 * @returns {CompactRecordFields}
 */
function buildCompactRecordFieldsFromValidatedMrf5(bytes, count, runEnds) {
    const header = new Uint32Array(bytes.buffer, bytes.byteOffset, PACKED_RECORD_FIELDS_HEADER_BYTES / 4);
    const scoreCount = header[2];
    const flags = header[4];
    const tableCount = header[5];
    const runCount = header[6];
    const uniformScore = (flags & MRF5_FLAG_UNIFORM_SCORE) !== 0;
    const u8Scores = (flags & MRF5_FLAG_U8_SCORE_KEYS) !== 0;
    const useRefRuns = (flags & MRF5_FLAG_REF_RUNS) !== 0;
    const useU8Lengths = (flags & MRF5_FLAG_U8_LENGTHS) !== 0;
    const inlineBlockRuns = (flags & MRF5_FLAG_INLINE_BLOCK_RUNS) !== 0;
    const unitLengths = (flags & MRF5_FLAG_UNIT_LENGTHS) !== 0;
    let cursor = PACKED_RECORD_FIELDS_HEADER_BYTES;
    const scores = new Int32Array(bytes.buffer, bytes.byteOffset + cursor, scoreCount);
    cursor += scoreCount * 4;
    /** @type {Uint32Array|null} */
    let offsets = null;
    /** @type {Uint16Array|null} */
    let lengths = null;
    /** @type {Uint8Array|null} */
    let lengthsU8 = null;
    /** @type {Uint32Array|null} */
    let refRuns = null;
    /** @type {Uint32Array|null} */
    let offsetRuns = null;
    if (useRefRuns) {
        offsets = new Uint32Array(bytes.buffer, bytes.byteOffset + cursor, tableCount);
        cursor += tableCount * 4;
        lengths = new Uint16Array(bytes.buffer, bytes.byteOffset + cursor, tableCount);
        cursor += align4Bytes(tableCount * 2);
        refRuns = new Uint32Array(bytes.buffer, bytes.byteOffset + cursor, runCount);
        cursor += runCount * 4;
    } else {
        offsetRuns = new Uint32Array(bytes.buffer, bytes.byteOffset + cursor, runCount * 2);
        cursor += runCount * 8;
        if (!unitLengths) {
            if (useU8Lengths) {
                lengthsU8 = bytes.subarray(cursor, cursor + count);
                cursor += align4Bytes(count);
            } else {
                lengths = new Uint16Array(bytes.buffer, bytes.byteOffset + cursor, count);
                cursor += align4Bytes(count * 2);
            }
        }
    }
    /** @type {Uint16Array|null} */
    let scoreKeys = null;
    /** @type {Uint8Array|null} */
    let scoreKeysU8 = null;
    if (!uniformScore) {
        if (u8Scores) {
            scoreKeysU8 = bytes.subarray(cursor, cursor + count);
        } else {
            scoreKeys = new Uint16Array(bytes.buffer, bytes.byteOffset + cursor, count);
        }
    }
    return {offsets, lengths, lengthsU8, referenceKeys: null, scoreKeys, scoreKeysU8, scores, refRuns, offsetRuns, inlineBlockRuns, unitLengths, runEnds};
}

/**
 * @param {Uint8Array} bytes
 * @param {number} count
 * @param {number} [format=LOOKUP_INDEX_RECORD_FIELDS_FORMAT_COMPACT]
 * @returns {CompactRecordFields}
 * @throws {Error}
 */
function parseCompactRecordFields(bytes, count, format = LOOKUP_INDEX_RECORD_FIELDS_FORMAT_COMPACT) {
    const byteLength = getRecordFieldsByteLength(bytes, 0, count, format);
    if (byteLength !== bytes.byteLength) {
        throw new Error('Compact term-record fields length is invalid');
    }
    if (format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4) {
        const nativeLz4Validate = resolvedNativeLookupChecks?.validatePackedLz4RecordFields ?? null;
        if (nativeLz4Validate !== null) {
            const nativeResult = nativeLz4Validate(bytes, count, null);
            if (nativeResult !== null && !('checksumMismatch' in nativeResult)) {
                return buildCompactRecordFieldsFromValidatedMrf5(nativeResult.mrf5Bytes, count, nativeResult.runEnds);
            }
        }
        const header = new Uint32Array(bytes.buffer, bytes.byteOffset, PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES / 4);
        const rawByteLength = header[2];
        const compressedByteLength = header[4];
        const payloadStart = PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES;
        const payloadEnd = payloadStart + compressedByteLength;
        assertZeroPadding(bytes, payloadEnd, byteLength);
        const decoded = decodeLz4LookupKeys(bytes.subarray(payloadStart, payloadEnd), rawByteLength);
        if (decoded.byteLength !== rawByteLength) {
            throw new Error('Compressed packed term-record fields decoded length mismatch');
        }
        return parseCompactRecordFields(decoded, count, LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED);
    }
    if (format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD) {
        const header = new Uint32Array(bytes.buffer, bytes.byteOffset, PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES / 4);
        const rawByteLength = header[2];
        const compressedByteLength = header[4];
        const payloadStart = PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES;
        const payloadEnd = payloadStart + compressedByteLength;
        assertZeroPadding(bytes, payloadEnd, byteLength);
        const decoded = decompressTermContentZstd(
            bytes.subarray(payloadStart, payloadEnd),
            null,
            {maxOutputSize: rawByteLength},
        );
        if (decoded.byteLength !== rawByteLength) {
            throw new Error('Compressed packed term-record fields decoded length mismatch');
        }
        const nativeRestoreValidate = resolvedNativeLookupChecks?.restoreAndValidatePackedRecordFields ?? null;
        if (nativeRestoreValidate !== null && decoded.byteLength >= PACKED_RECORD_FIELDS_HEADER_BYTES && (decoded.byteOffset & 3) === 0) {
            const mrf5Hdr = new Uint32Array(decoded.buffer, decoded.byteOffset, PACKED_RECORD_FIELDS_HEADER_BYTES / 4);
            if (mrf5Hdr[0] === PACKED_RECORD_FIELDS_MAGIC && mrf5Hdr[1] === count && mrf5Hdr[3] === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED) {
                const nativeRunEnds = nativeRestoreValidate(decoded, count, mrf5Hdr[6]);
                if (nativeRunEnds !== null) {
                    return buildCompactRecordFieldsFromValidatedMrf5(decoded, count, nativeRunEnds);
                }
            }
        }
        restorePackedRecordFieldDeltas(decoded, resolvedNativeLookupChecks?.restorePackedRuns);
        return parseCompactRecordFields(decoded, count, LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED);
    }
    if (format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED) {
        const header = new Uint32Array(bytes.buffer, bytes.byteOffset, PACKED_RECORD_FIELDS_HEADER_BYTES / 4);
        const scoreCount = header[2];
        const flags = header[4];
        const tableCount = header[5];
        const runCount = header[6];
        const uniformScore = (flags & MRF5_FLAG_UNIFORM_SCORE) !== 0;
        const u8Scores = (flags & MRF5_FLAG_U8_SCORE_KEYS) !== 0;
        const useRefRuns = (flags & MRF5_FLAG_REF_RUNS) !== 0;
        const useU8Lengths = (flags & MRF5_FLAG_U8_LENGTHS) !== 0;
        const inlineBlockRuns = (flags & MRF5_FLAG_INLINE_BLOCK_RUNS) !== 0;
        const unitLengths = (flags & MRF5_FLAG_UNIT_LENGTHS) !== 0;
        const nativeValidate = resolvedNativeLookupChecks?.validatePackedRecordFields ?? null;
        if (nativeValidate !== null) {
            const nativeRunEnds = nativeValidate(bytes, count, runCount);
            if (nativeRunEnds !== null) {
                return buildCompactRecordFieldsFromValidatedMrf5(bytes, count, nativeRunEnds);
            }
        }
        let cursor = PACKED_RECORD_FIELDS_HEADER_BYTES;
        const scores = new Int32Array(bytes.buffer, bytes.byteOffset + cursor, scoreCount);
        cursor += scoreCount * 4;
        /** @type {Uint32Array|null} */
        let offsets = null;
        /** @type {Uint16Array|null} */
        let lengths = null;
        /** @type {Uint8Array|null} */
        let lengthsU8 = null;
        /** @type {Uint32Array|null} */
        let refRuns = null;
        /** @type {Uint32Array|null} */
        let offsetRuns = null;
        const runEnds = new Uint32Array(runCount);
        let rowCursor = 0;
        if (useRefRuns) {
            offsets = new Uint32Array(bytes.buffer, bytes.byteOffset + cursor, tableCount);
            cursor += tableCount * 4;
            lengths = new Uint16Array(bytes.buffer, bytes.byteOffset + cursor, tableCount);
            const paddedLengths = align4Bytes(tableCount * 2);
            assertZeroPadding(bytes, cursor + tableCount * 2, cursor + paddedLengths);
            cursor += paddedLengths;
            refRuns = new Uint32Array(bytes.buffer, bytes.byteOffset + cursor, runCount);
            cursor += runCount * 4;
            for (let r = 0; r < runCount; ++r) {
                const packed = refRuns[r];
                const startRef = packed & 0xffff;
                const mode = (packed >>> 16) & 1;
                const runLen = (packed >>> 17) + 1;
                if (startRef >= tableCount || (mode !== 0 && startRef + runLen - 1 >= tableCount)) {
                    throw new Error('Packed term-record reference run is invalid');
                }
                rowCursor += runLen;
                if (rowCursor > count) {
                    throw new Error('Packed term-record reference run length overflow');
                }
                runEnds[r] = rowCursor;
            }
        } else {
            offsetRuns = new Uint32Array(bytes.buffer, bytes.byteOffset + cursor, runCount * 2);
            cursor += runCount * 8;
            if (!unitLengths) {
                if (useU8Lengths) {
                    lengthsU8 = bytes.subarray(cursor, cursor + count);
                    const padded = align4Bytes(count);
                    assertZeroPadding(bytes, cursor + count, cursor + padded);
                    cursor += padded;
                } else {
                    lengths = new Uint16Array(bytes.buffer, bytes.byteOffset + cursor, count);
                    const padded = align4Bytes(count * 2);
                    assertZeroPadding(bytes, cursor + count * 2, cursor + padded);
                    cursor += padded;
                }
            }
            for (let r = 0; r < runCount; ++r) {
                const startDelta = offsetRuns[r * 2];
                const meta = offsetRuns[r * 2 + 1];
                const mode = (meta >>> 31) & 1;
                const runLen = (meta & 0x7fffffff) + 1;
                if (runLen > count - rowCursor) {
                    throw new Error('Packed term-record offset run length overflow');
                }
                if (mode !== 0) {
                    if (inlineBlockRuns) {
                        if (unitLengths) {
                            if (
                                startDelta === U32_NULL ||
                                runLen > MRF5_INLINE_BLOCK_UNIT_RUN_MAX_LEN ||
                                (startDelta & MRF5_INLINE_BLOCK_OFFSET_MASK) + (runLen - 1) > MRF5_INLINE_BLOCK_OFFSET_MASK ||
                                startDelta + (runLen - 1) > MAX_CONTENT_OFFSET_DELTA
                            ) {
                                throw new Error('Packed term-record inline block run is invalid');
                            }
                        } else {
                            if (startDelta === U32_NULL || runLen > MRF5_INLINE_BLOCK_RUN_MAX_LEN) {
                                throw new Error('Packed term-record inline block run is invalid');
                            }
                            let sum = 0;
                            const lastIdx = rowCursor + runLen - 1;
                            if (lengthsU8 !== null) {
                                for (let k = rowCursor; k < lastIdx; ++k) { sum += lengthsU8[k]; }
                            } else {
                                const lenArr = /** @type {Uint16Array} */ (lengths);
                                for (let k = rowCursor; k < lastIdx; ++k) { sum += lenArr[k]; }
                            }
                            if (
                                (startDelta & MRF5_INLINE_BLOCK_OFFSET_MASK) + sum > MRF5_INLINE_BLOCK_OFFSET_MASK ||
                                startDelta + sum > MAX_CONTENT_OFFSET_DELTA
                            ) {
                                throw new Error('Packed term-record inline block run overflow');
                            }
                        }
                    } else if (startDelta === U32_NULL || startDelta + (runLen - 1) * 4 > MAX_CONTENT_OFFSET_DELTA) {
                        throw new Error('Packed term-record offset run is invalid');
                    }
                }
                rowCursor += runLen;
                runEnds[r] = rowCursor;
            }
        }
        if (rowCursor !== count) {
            throw new Error('Packed term-record run coverage mismatch');
        }
        /** @type {Uint16Array|null} */
        let scoreKeys = null;
        /** @type {Uint8Array|null} */
        let scoreKeysU8 = null;
        if (!uniformScore) {
            if (u8Scores) {
                scoreKeysU8 = bytes.subarray(cursor, cursor + count);
                const padded = align4Bytes(count);
                assertZeroPadding(bytes, cursor + count, cursor + padded);
                if (scoreCount < 256) {
                    for (let i = 0; i < count; ++i) {
                        if (scoreKeysU8[i] >= scoreCount) {
                            throw new Error('Packed term-record u8 score key is invalid');
                        }
                    }
                }
            } else {
                scoreKeys = new Uint16Array(bytes.buffer, bytes.byteOffset + cursor, count);
                const padded = align4Bytes(count * 2);
                assertZeroPadding(bytes, cursor + count * 2, cursor + padded);
                for (let i = 0; i < count; ++i) {
                    if (scoreKeys[i] >= scoreCount) {
                        throw new Error('Packed term-record score key is invalid');
                    }
                }
            }
        }
        return {offsets, lengths, lengthsU8, referenceKeys: null, scoreKeys, scoreKeysU8, scores, refRuns, offsetRuns, inlineBlockRuns, unitLengths, runEnds};
    }
    const references = format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_REFERENCES;
    const headerBytes = references ? REFERENCE_RECORD_FIELDS_HEADER_BYTES : COMPACT_RECORD_FIELDS_HEADER_BYTES;
    const header = new Uint32Array(bytes.buffer, bytes.byteOffset, headerBytes / 4);
    const scoreCount = header[2];
    const referenceCount = references ? header[4] : count;
    let cursor = headerBytes;
    const scores = new Int32Array(bytes.buffer, bytes.byteOffset + cursor, scoreCount);
    cursor += scoreCount * 4;
    const offsets = new Uint32Array(bytes.buffer, bytes.byteOffset + cursor, referenceCount);
    cursor += referenceCount * 4;
    const lengths = new Uint16Array(bytes.buffer, bytes.byteOffset + cursor, referenceCount);
    if (references && referenceCount % 2 !== 0 && (bytes[cursor + referenceCount * 2] !== 0 || bytes[cursor + referenceCount * 2 + 1] !== 0)) {
        throw new Error('Compact term-record reference padding is invalid');
    }
    cursor += references ? Math.ceil(referenceCount / 2) * 4 : referenceCount * 2;
    const referenceKeys = references ? new Uint16Array(bytes.buffer, bytes.byteOffset + cursor, count) : null;
    if (referenceKeys !== null) {
        cursor += count * 2;
        for (const referenceKey of referenceKeys) {
            if (referenceKey >= referenceCount) {
                throw new Error('Compact term-record reference key is invalid');
            }
        }
    }
    const scoreKeys = new Uint16Array(bytes.buffer, bytes.byteOffset + cursor, count);
    if (scoreCount === 1 && (scoreKeys.byteOffset & 3) === 0) {
        const pairCount = count >>> 1;
        const scorePairs = new Uint32Array(scoreKeys.buffer, scoreKeys.byteOffset, pairCount);
        for (let i = 0; i < pairCount; ++i) {
            if (scorePairs[i] !== 0) {
                throw new Error('Compact term-record score key is invalid');
            }
        }
        if ((count & 1) !== 0 && scoreKeys[count - 1] !== 0) {
            throw new Error('Compact term-record score key is invalid');
        }
    } else if ((scoreKeys.byteOffset & 3) === 0) {
        const pairCount = count >>> 1;
        const scorePairs = new Uint32Array(scoreKeys.buffer, scoreKeys.byteOffset, pairCount);
        for (let i = 0; i < pairCount; ++i) {
            const pair = scorePairs[i];
            if ((pair & 0xffff) >= scoreCount || (pair >>> 16) >= scoreCount) {
                throw new Error('Compact term-record score key is invalid');
            }
        }
        if ((count & 1) !== 0 && scoreKeys[count - 1] >= scoreCount) {
            throw new Error('Compact term-record score key is invalid');
        }
    } else {
        for (let i = 0; i < scoreKeys.length; ++i) {
            if (scoreKeys[i] >= scoreCount) {
                throw new Error('Compact term-record score key is invalid');
            }
        }
    }
    return {
        offsets,
        lengths,
        lengthsU8: null,
        referenceKeys,
        scoreKeys,
        scoreKeysU8: null,
        scores,
        refRuns: null,
        offsetRuns: null,
        inlineBlockRuns: false,
        unitLengths: false,
        runEnds: null,
    };
}

/**
 * @param {Uint32Array} runEnds
 * @param {number} ordinal
 * @returns {number}
 */
function findPackedRunIndex(runEnds, ordinal) {
    let lo = 0;
    let hi = runEnds.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (runEnds[mid] <= ordinal) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/**
 * @param {CompactRecordFields} compactFields
 * @param {number} ordinal
 * @returns {{contentOffsetDelta: number, rawContentLength: number, score: number}}
 */
function readCompactRecordFieldAt(compactFields, ordinal) {
    let contentOffsetDelta;
    let rawContentLength;
    if (compactFields.refRuns !== null && compactFields.runEnds !== null) {
        const runIndex = findPackedRunIndex(compactFields.runEnds, ordinal);
        const runStart = runIndex === 0 ? 0 : compactFields.runEnds[runIndex - 1];
        const packed = compactFields.refRuns[runIndex];
        const startRef = packed & 0xffff;
        const mode = (packed >>> 16) & 1;
        const refIdx = mode !== 0 ? startRef + (ordinal - runStart) : startRef;
        contentOffsetDelta = /** @type {Uint32Array} */ (compactFields.offsets)[refIdx];
        rawContentLength = /** @type {Uint16Array} */ (compactFields.lengths)[refIdx];
    } else if (compactFields.offsetRuns !== null && compactFields.runEnds !== null) {
        const runIndex = findPackedRunIndex(compactFields.runEnds, ordinal);
        const runStart = runIndex === 0 ? 0 : compactFields.runEnds[runIndex - 1];
        const startDelta = compactFields.offsetRuns[runIndex * 2];
        const mode = (compactFields.offsetRuns[runIndex * 2 + 1] >>> 31) & 1;
        if (mode !== 0) {
            if (compactFields.inlineBlockRuns) {
                if (compactFields.unitLengths) {
                    contentOffsetDelta = startDelta + (ordinal - runStart);
                } else {
                    let delta = startDelta;
                    if (compactFields.lengthsU8 !== null) {
                        const lens = compactFields.lengthsU8;
                        for (let k = runStart; k < ordinal; ++k) { delta += lens[k]; }
                    } else {
                        const lens = /** @type {Uint16Array} */ (compactFields.lengths);
                        for (let k = runStart; k < ordinal; ++k) { delta += lens[k]; }
                    }
                    contentOffsetDelta = delta;
                }
            } else {
                contentOffsetDelta = startDelta + (ordinal - runStart) * 4;
            }
        } else {
            contentOffsetDelta = startDelta;
        }
        rawContentLength = compactFields.unitLengths ?
            1 :
            (compactFields.lengthsU8 !== null ?
                compactFields.lengthsU8[ordinal] :
                /** @type {Uint16Array} */ (compactFields.lengths)[ordinal]);
    } else {
        const contentOrdinal = compactFields.referenceKeys === null ? ordinal : compactFields.referenceKeys[ordinal];
        contentOffsetDelta = /** @type {Uint32Array} */ (compactFields.offsets)[contentOrdinal];
        rawContentLength = /** @type {Uint16Array} */ (compactFields.lengths)[contentOrdinal];
    }
    const score = compactFields.scoreKeys !== null ?
        compactFields.scores[compactFields.scoreKeys[ordinal]] :
        (compactFields.scoreKeysU8 !== null ?
            compactFields.scores[compactFields.scoreKeysU8[ordinal]] :
            compactFields.scores[0]);
    return {contentOffsetDelta, rawContentLength, score};
}

/**
 * @typedef {object} ReferenceRecordFieldsLayout
 * @property {number} scoreCount
 * @property {number} referenceCount
 * @property {number} offsetsStart
 * @property {number} lengthsStart
 * @property {number} referenceKeysStart
 * @property {number} scoreKeysStart
 */

/**
 * Validate every reference and row key while streaming the authoritative
 * checksum. Four-byte-aligned pages keep all uint32/uint16 cells intact;
 * an odd row count may still put the score-key column at offset 2 mod 4.
 * Every uint16 length is representable, including the existing null sentinel.
 * No unused table entry can bypass the safe-offset or padding checks.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} count
 * @param {number} contentOffsetBase
 * @param {ReferenceRecordFieldsLayout} layout
 * @throws {RangeError} If any authoritative reference field is invalid.
 */
function validateReferenceRecordFieldRange(bytes, start, count, contentOffsetBase, layout) {
    const end = start + bytes.byteLength;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const offsetsEnd = layout.offsetsStart + layout.referenceCount * 4;
    for (let cursor = Math.max(start, layout.offsetsStart); cursor < Math.min(end, offsetsEnd); cursor += 4) {
        const delta = view.getUint32(cursor - start, true);
        validateContentOffset(delta === U32_NULL ? -1 : contentOffsetBase + delta);
    }
    const padding = layout.lengthsStart + layout.referenceCount * 2;
    if (layout.referenceCount % 2 !== 0 && padding >= start && padding < end && view.getUint16(padding - start, true) !== 0) {
        throw new RangeError('Content-reference table padding is invalid');
    }
    const referenceKeysEnd = layout.referenceKeysStart + count * 2;
    for (let cursor = Math.max(start, layout.referenceKeysStart); cursor < Math.min(end, referenceKeysEnd); cursor += 2) {
        if (view.getUint16(cursor - start, true) >= layout.referenceCount) {
            throw new RangeError('Content-reference table key is invalid');
        }
    }
    const scoreKeysEnd = layout.scoreKeysStart + count * 2;
    for (let cursor = Math.max(start, layout.scoreKeysStart); cursor < Math.min(end, scoreKeysEnd); cursor += 2) {
        if (view.getUint16(cursor - start, true) >= layout.scoreCount) {
            throw new RangeError('Content-reference table score key is invalid');
        }
    }
}

/**
 * @param {number} score
 * @returns {boolean}
 */
function isLosslessInt32Score(score) {
    return (
        Number.isInteger(score) &&
        score >= -0x80000000 &&
        score <= 0x7fffffff &&
        !Object.is(score, -0)
    );
}

/**
 * @param {Uint8Array} bytes
 * @param {number} count
 * @param {number} format
 * @param {number} contentOffsetBase
 * @returns {CompactRecordFields|null}
 * @throws {Error}
 */
function validateRecordFields(bytes, count, format, contentOffsetBase) {
    const compactFields = (
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_COMPACT ||
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_REFERENCES ||
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED ||
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD ||
        format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4
    ) ?
        parseCompactRecordFields(bytes, count, format) :
        null;
    if (contentOffsetBase <= Number.MAX_SAFE_INTEGER - MAX_CONTENT_OFFSET_DELTA) {
        return compactFields;
    }
    if (compactFields !== null && compactFields.offsetRuns !== null) {
        const runCount = compactFields.offsetRuns.length >>> 1;
        let rowCursor = 0;
        for (let r = 0; r < runCount; ++r) {
            const startDelta = compactFields.offsetRuns[r * 2];
            const meta = compactFields.offsetRuns[r * 2 + 1];
            const mode = (meta >>> 31) & 1;
            const runLen = (meta & 0x7fffffff) + 1;
            let maxDelta = startDelta;
            if (mode !== 0) {
                if (compactFields.inlineBlockRuns) {
                    if (compactFields.unitLengths) {
                        maxDelta = startDelta + (runLen - 1);
                    } else {
                        let sum = 0;
                        const lastIdx = rowCursor + runLen - 1;
                        if (compactFields.lengthsU8 !== null) {
                            const lens = compactFields.lengthsU8;
                            for (let k = rowCursor; k < lastIdx; ++k) { sum += lens[k]; }
                        } else {
                            const lens = /** @type {Uint16Array} */ (compactFields.lengths);
                            for (let k = rowCursor; k < lastIdx; ++k) { sum += lens[k]; }
                        }
                        maxDelta = startDelta + sum;
                    }
                } else {
                    maxDelta = startDelta + (runLen - 1) * 4;
                }
            }
            if (startDelta !== U32_NULL && !Number.isSafeInteger(contentOffsetBase + maxDelta)) {
                throw new Error('Term-record content offset is unsafe');
            }
            rowCursor += runLen;
        }
        return compactFields;
    }
    const fixedView = compactFields === null ?
        new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) :
        null;
    const fixedRowBytes = format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_FLOAT64_SCORE ?
        FLOAT64_SCORE_RECORD_FIELDS_BYTES :
        LOOKUP_INDEX_RECORD_FIELDS_BYTES;
    const offsetCount = compactFields === null ? count : /** @type {Uint32Array} */ (compactFields.offsets).length;
    for (let row = 0; row < offsetCount; ++row) {
        const contentOffsetDelta = compactFields === null ?
            /** @type {DataView} */ (fixedView).getUint32(row * fixedRowBytes, true) :
            /** @type {Uint32Array} */ (compactFields.offsets)[row];
        if (
            contentOffsetDelta !== U32_NULL &&
            !Number.isSafeInteger(contentOffsetBase + contentOffsetDelta)
        ) {
            throw new Error('Term-record content offset is unsafe');
        }
    }
    return compactFields;
}

/**
 * @param {{fixedContentOffsetBase?: number, fixedContentLength?: number, resolvedContentReferences?: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}}} chunk
 * @param {number} count
 * @returns {boolean}
 */
function hasFixedContentSpan(chunk, count) {
    return (
        count > 0 &&
        typeof chunk.fixedContentOffsetBase === 'number' &&
        Number.isFinite(chunk.fixedContentOffsetBase) &&
        chunk.fixedContentOffsetBase >= 0 &&
        typeof chunk.fixedContentLength === 'number' &&
        Number.isFinite(chunk.fixedContentLength) &&
        chunk.fixedContentLength >= 0
    );
}

/**
 * @param {{fixedContentOffsetBase?: number, fixedContentLength?: number, resolvedContentReferences?: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}}} chunk
 * @param {number[]|Uint32Array|Float64Array} contentOffsets
 * @param {number} index
 * @param {boolean} [useFixedContentSpan] Selected within the current synchronous batch.
 * @returns {number}
 * @throws {RangeError}
 */
function getArtifactContentOffset(chunk, contentOffsets, index, useFixedContentSpan = hasFixedContentSpan(chunk, index + 1)) {
    if (useFixedContentSpan) {
        return /** @type {number} */ (chunk.fixedContentOffsetBase) + (index * /** @type {number} */ (chunk.fixedContentLength));
    }
    const references = chunk.resolvedContentReferences;
    if (typeof references === 'object' && references !== null) {
        const uniqueIndex = references.uniqueIndexList[index];
        if (uniqueIndex >= references.offsets.length) {
            throw new RangeError(`Invalid resolved term content reference index: ${uniqueIndex}`);
        }
        return references.offsets[uniqueIndex];
    }
    return contentOffsets[index];
}

/**
 * @param {{fixedContentLength?: number, resolvedContentReferences?: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}}} chunk
 * @param {number[]|Uint32Array} contentLengths
 * @param {number} index
 * @returns {number}
 * @throws {RangeError}
 */
function getArtifactContentLength(chunk, contentLengths, index) {
    if (typeof chunk.fixedContentLength === 'number') { return chunk.fixedContentLength; }
    const references = chunk.resolvedContentReferences;
    if (typeof references === 'object' && references !== null) {
        const uniqueIndex = references.uniqueIndexList[index];
        if (uniqueIndex >= references.lengths.length) {
            throw new RangeError(`Invalid resolved term content reference index: ${uniqueIndex}`);
        }
        return references.lengths[uniqueIndex];
    }
    return contentLengths[index];
}

/**
 * @param {{resolvedContentReferences?: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}}} chunk
 * @param {number} count
 * @returns {boolean}
 */
function hasResolvedContentReferences(chunk, count) {
    const references = chunk.resolvedContentReferences;
    return (
        typeof references === 'object' &&
        references !== null &&
        references.uniqueIndexList instanceof Uint32Array &&
        references.uniqueIndexList.length >= count &&
        references.offsets instanceof Float64Array &&
        references.lengths instanceof Uint32Array &&
        references.offsets.length === references.lengths.length
    );
}

/**
 * Creates the ordinary objects required by synchronous reference validation.
 * The origin record proves object identity only; current columns and values
 * are checked again for every run, including after an awaited append.
 * @template {object} T
 * @param {T} chunk
 * @param {Uint32Array} uniqueIndexList
 * @param {Float64Array} offsets
 * @param {Uint32Array} lengths
 * @param {Map<string, import('./term-lookup-index-preparation.js').PreparedTermLookupIndex>|null} [preparedLookupIndexes=null]
 * @param {import('./term-record-packed-fields.js').PrecompressedPackedRecordFields|null} [precompressedRecordFields=null]
 * @param {Map<string, import('./term-record-packed-fields.js').PrecompressedPackedRecordFields>|null} [precompressedRecordFieldsBySegment=null]
 * @param {boolean} [boundedInlineColumnar=false]
 * @returns {T & {resolvedContentReferences: ResolvedContentReferences, preparedLookupIndexes?: Map<string, import('./term-lookup-index-preparation.js').PreparedTermLookupIndex>, precompressedRecordFields?: import('./term-record-packed-fields.js').PrecompressedPackedRecordFields, precompressedRecordFieldsBySegment?: Map<string, import('./term-record-packed-fields.js').PrecompressedPackedRecordFields>}}
 */
export function createArtifactTermRecordChunkWithResolvedContent(chunk, uniqueIndexList, offsets, lengths, preparedLookupIndexes = null, precompressedRecordFields = null, precompressedRecordFieldsBySegment = null, boundedInlineColumnar = false) {
    const references = {uniqueIndexList, offsets, lengths};
    const result = {
        ...chunk,
        ...(preparedLookupIndexes === null ? {} : {preparedLookupIndexes}),
        ...(precompressedRecordFields === null ? {} : {precompressedRecordFields}),
        ...(precompressedRecordFieldsBySegment === null ? {} : {precompressedRecordFieldsBySegment}),
        resolvedContentReferences: references,
    };
    resolvedContentReferenceOrigins.set(result, {references, boundedInlineColumnar: boundedInlineColumnar === true});
    return result;
}

/**
 * Selects factory-created objects whose indexed reads cannot change during a
 * synchronous scan. Descriptors alone cannot establish this: a Proxy can
 * expose data descriptors while ordinary property reads return other values.
 * External, accessor-backed or shared columns keep per-row validation.
 * @param {{fixedContentLength?: number, resolvedContentReferences?: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}}} chunk
 * @param {number} count
 * @returns {{uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}|null}
 */
function getSynchronousResolvedContentReferences(chunk, count) {
    const origin = resolvedContentReferenceOrigins.get(chunk);
    if (
        typeof origin === 'undefined' || Object.getPrototypeOf(chunk) !== Object.prototype ||
        typeof ARRAY_BUFFER_BYTE_LENGTH_DESCRIPTOR?.get !== 'function'
    ) { return null; }
    const fixedLengthDescriptor = Object.getOwnPropertyDescriptor(chunk, 'fixedContentLength');
    if (
        typeof fixedLengthDescriptor === 'undefined' ?
            'fixedContentLength' in chunk :
            !('value' in fixedLengthDescriptor) || typeof fixedLengthDescriptor.value === 'number'
    ) { return null; }
    const references = /** @type {unknown} */ (Object.getOwnPropertyDescriptor(chunk, 'resolvedContentReferences')?.value);
    if (references !== origin.references || Object.getPrototypeOf(references) !== Object.prototype) { return null; }
    const uniqueIndexList = /** @type {unknown} */ (Object.getOwnPropertyDescriptor(references, 'uniqueIndexList')?.value);
    const offsets = /** @type {unknown} */ (Object.getOwnPropertyDescriptor(references, 'offsets')?.value);
    const lengths = /** @type {unknown} */ (Object.getOwnPropertyDescriptor(references, 'lengths')?.value);
    if (
        !(uniqueIndexList instanceof Uint32Array) ||
        !(offsets instanceof Float64Array) ||
        !(lengths instanceof Uint32Array) ||
        Object.getPrototypeOf(uniqueIndexList) !== Uint32Array.prototype ||
        Object.getPrototypeOf(offsets) !== Float64Array.prototype ||
        Object.getPrototypeOf(lengths) !== Uint32Array.prototype
    ) { return null; }
    for (const column of [uniqueIndexList, offsets, lengths]) {
        if (
            !ArrayBuffer.isView(column) ||
            Object.hasOwn(column, 'length') ||
            Object.hasOwn(column, 'buffer') ||
            !(column.buffer instanceof ArrayBuffer)
        ) { return null; }
        // The builtin getter establishes private ArrayBuffer storage using
        // the buffer's internal identity, independently of its prototype.
        try {
            ARRAY_BUFFER_BYTE_LENGTH_DESCRIPTOR.get.call(column.buffer);
        } catch {
            return null;
        }
    }
    if (uniqueIndexList.length < count || offsets.length !== lengths.length) { return null; }
    return {uniqueIndexList, offsets, lengths};
}

/* eslint-disable @stylistic/semi */
/**
 * Selects columns that stay stable across the synchronous score and field passes.
 * Reuse the existing factory-origin proof; shared or accessor-backed inputs keep
 * their original per-row reads and staged columns.
 * @param {{scoreList: number[]|Int32Array|Float64Array, uniformScore?: number, fixedContentLength?: number, resolvedContentReferences?: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}}} chunk
 * @param {number} count
 * @returns {{uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}|null}
 */
function getSynchronousRecordFieldReferences(chunk, count) {
    const references = getSynchronousResolvedContentReferences(chunk, count)
    if (references === null) { return null }
    const uniformScore = /** @type {unknown} */ (Object.getOwnPropertyDescriptor(chunk, 'uniformScore')?.value)
    if (typeof uniformScore === 'number' && Number.isInteger(uniformScore) && uniformScore >= -0x80000000 && uniformScore <= 0x7fffffff) {
        return references
    }
    const scores = /** @type {unknown} */ (Object.getOwnPropertyDescriptor(chunk, 'scoreList')?.value)
    if (
        typeof ARRAY_BUFFER_BYTE_LENGTH_DESCRIPTOR?.get !== 'function' ||
        !(scores instanceof Int32Array) || !ArrayBuffer.isView(scores) ||
        Object.getPrototypeOf(scores) !== Int32Array.prototype ||
        Object.hasOwn(scores, 'length') || Object.hasOwn(scores, 'buffer') ||
        scores.length < count
    ) { return null }
    try {
        ARRAY_BUFFER_BYTE_LENGTH_DESCRIPTOR.get.call(scores.buffer)
    } catch { return null }
    return references
}
/* eslint-enable @stylistic/semi */

/**
 * Bounds a whole run using private reference columns. Requiring the first
 * row to use the minimum keeps unused entries from changing the stored base.
 * @param {ResolvedContentReferences} references
 * @param {number} count
 * @param {boolean} [boundedInlineColumnar=false]
 * @returns {number|null}
 * @throws {RangeError} If a row points outside the private reference table.
 */
function getWholeReferenceOffsetBase({uniqueIndexList, offsets, lengths}, count, boundedInlineColumnar = false) {
    const refCount = offsets.length;
    if (refCount === 0 || uniqueIndexList[0] >= refCount) { return null; }
    const base = offsets[uniqueIndexList[0]];
    if (!Number.isSafeInteger(base) || base < 0) { return null; }
    if (
        boundedInlineColumnar &&
        base === offsets[0] &&
        base <= Number.MAX_SAFE_INTEGER - MAX_CONTENT_OFFSET_DELTA &&
        lengths[0] === 1
    ) {
        return base;
    }
    for (let i = 0; i < refCount; ++i) {
        const offset = offsets[i];
        if (
            !Number.isSafeInteger(offset) || offset < base ||
            offset - base > MAX_CONTENT_OFFSET_DELTA || lengths[i] === U32_NULL
        ) { return null; }
    }
    for (let i = 0; i < count; ++i) {
        const index = uniqueIndexList[i];
        if (index >= refCount) {
            throw new RangeError(`Invalid resolved term content reference index: ${index}`);
        }
    }
    return base;
}

/**
 * Preserve the complete private reference table and its existing row IDs.
 * Unused entries must be representable relative to this exact split's base;
 * otherwise the existing row columns remain the authoritative representation.
 * No value witness survives this synchronous encoding operation.
 * @param {ResolvedContentReferences} references
 * @param {number} count
 * @param {number} contentOffsetBase
 * @param {number[]} scores
 * @param {Uint16Array|null} scoreKeys
 * @param {number} compactByteLength
 * @returns {Uint8Array|null}
 */
function encodeReferenceRecordFields(references, count, contentOffsetBase, scores, scoreKeys, compactByteLength) {
    const {uniqueIndexList, offsets, lengths} = references;
    const referenceCount = offsets.length;
    if (
        referenceCount === 0 || referenceCount >= U16_NULL ||
        !Number.isSafeInteger(contentOffsetBase) || contentOffsetBase < 0 ||
        typeof TYPED_ARRAY_BYTE_OFFSET_DESCRIPTOR?.get !== 'function'
    ) { return null; }
    const byteLength = REFERENCE_RECORD_FIELDS_HEADER_BYTES + scores.length * 4 +
    referenceCount * 4 + Math.ceil(referenceCount / 2) * 4 + count * REFERENCE_RECORD_FIELDS_BYTES_PER_ROW;
    if (!Number.isSafeInteger(byteLength) || byteLength >= compactByteLength) { return null; }
    for (let i = 0; i < referenceCount; ++i) {
        const offset = offsets[i];
        if (
            lengths[i] >= U16_NULL ||
            (offset !== -1 && (!Number.isSafeInteger(offset) || offset < contentOffsetBase || offset - contentOffsetBase > MAX_CONTENT_OFFSET_DELTA))
        ) { return null; }
    }
    const output = new Uint8Array(byteLength);
    const header = new Uint32Array(output.buffer, 0, REFERENCE_RECORD_FIELDS_HEADER_BYTES / 4);
    header[0] = REFERENCE_RECORD_FIELDS_MAGIC;
    header[1] = count;
    header[2] = scores.length;
    header[3] = LOOKUP_INDEX_RECORD_FIELDS_FORMAT_REFERENCES;
    header[4] = referenceCount;
    let cursor = REFERENCE_RECORD_FIELDS_HEADER_BYTES;
    new Int32Array(output.buffer, cursor, scores.length).set(scores);
    cursor += scores.length * 4;
    const outputOffsets = new Uint32Array(output.buffer, cursor, referenceCount);
    for (let i = 0; i < referenceCount; ++i) {
        outputOffsets[i] = offsets[i] === -1 ? U32_NULL : offsets[i] - contentOffsetBase;
    }
    cursor += referenceCount * 4;
    new Uint16Array(output.buffer, cursor, referenceCount).set(lengths);
    cursor += Math.ceil(referenceCount / 2) * 4;
    // The earlier synchronous length pass checked every row key against this
    // same private table. Builtin conversion writes only this split's row view.
    // An explicit view avoids a caller-owned constructor/@@species callback.
    const rowByteOffset = TYPED_ARRAY_BYTE_OFFSET_DESCRIPTOR.get.call(uniqueIndexList);
    const rowIds = new Uint32Array(uniqueIndexList.buffer, rowByteOffset, count);
    new Uint16Array(output.buffer, cursor, count).set(rowIds);
    cursor += count * 2;
    if (scoreKeys !== null) {
        new Uint16Array(output.buffer, cursor, count).set(scoreKeys);
    }
    return output;
}

/**
 * @param {number} requiredWords
 * @returns {Uint32Array}
 */
function getPackedRunsScratch(requiredWords) {
    if (requiredWords <= MAX_REUSABLE_RECORD_FIELD_SCRATCH_ROWS * 2) {
        if (sharedPackedRunsScratch === null || sharedPackedRunsScratch.length < requiredWords) {
            sharedPackedRunsScratch = new Uint32Array(requiredWords);
        }
        return sharedPackedRunsScratch;
    }
    return new Uint32Array(requiredWords);
}

/**
 * @param {Uint8Array} output
 * @param {number} cursor
 * @param {number} count
 * @param {number} scoreCount
 * @param {Uint16Array|null} scoreKeys
 */
function writePackedScoreKeys(output, cursor, count, scoreCount, scoreKeys) {
    if (scoreCount <= 1 || scoreKeys === null) { return; }
    if (scoreCount <= 256) {
        for (let i = 0; i < count; ++i) {
            output[cursor + i] = scoreKeys[i];
        }
        return;
    }
    new Uint16Array(output.buffer, output.byteOffset + cursor, count).set(scoreKeys.subarray(0, count));
}

/**
 * Encodes deduplicated content references using MRF5 run-length/stride-1 ref runs
 * and compact score keys (0 bytes when uniform, u8 when <= 256 scores).
 * @param {ResolvedContentReferences} references
 * @param {number} count
 * @param {number} contentOffsetBase
 * @param {number[]} scores
 * @param {Uint16Array|null} scoreKeys
 * @param {number} maxByteLength
 * @returns {Uint8Array|null}
 * @throws {RangeError} If a resolved reference index is out of range.
 */
function encodePackedReferenceRecordFields(references, count, contentOffsetBase, scores, scoreKeys, maxByteLength) {
    const {uniqueIndexList, offsets, lengths} = references;
    const referenceCount = offsets.length;
    if (
        count < PACKED_RECORD_FIELDS_MIN_ROWS ||
        referenceCount === 0 || referenceCount >= U16_NULL ||
        scores.length === 0 || scores.length >= U16_NULL ||
        !Number.isSafeInteger(contentOffsetBase) || contentOffsetBase < 0 ||
        typeof TYPED_ARRAY_BYTE_OFFSET_DESCRIPTOR?.get !== 'function'
    ) { return null; }
    const uniformScore = scores.length === 1;
    const u8Scores = !uniformScore && scores.length <= 256;
    const scoreKeyBytes = uniformScore ? 0 : align4Bytes(u8Scores ? count : count * 2);
    const baseBytes = PACKED_RECORD_FIELDS_HEADER_BYTES + scores.length * 4 +
    referenceCount * 4 + align4Bytes(referenceCount * 2) + scoreKeyBytes;
    if (baseBytes + 4 >= maxByteLength) { return null; }
    for (let i = 0; i < referenceCount; ++i) {
        const offset = offsets[i];
        if (
            lengths[i] >= U16_NULL ||
            (offset !== -1 && (!Number.isSafeInteger(offset) || offset < contentOffsetBase || offset - contentOffsetBase > MAX_CONTENT_OFFSET_DELTA))
        ) { return null; }
    }
    const rowByteOffset = TYPED_ARRAY_BYTE_OFFSET_DESCRIPTOR.get.call(uniqueIndexList);
    const rowIds = new Uint32Array(uniqueIndexList.buffer, rowByteOffset, count);
    const maxRuns = Math.floor((maxByteLength - 1 - baseBytes) / 4);
    if (maxRuns <= 0) { return null; }
    const runsScratch = getPackedRunsScratch(Math.min(count, maxRuns));
    let runCount = 0;
    let i = 0;
    while (i < count) {
        if (runCount >= maxRuns) { return null; }
        const startRef = rowIds[i];
        let j = i + 1;
        let mode = 0;
        if (j < count && rowIds[j] === startRef) {
            const limit = Math.min(count, i + MRF5_REF_RUN_MAX_LEN);
            while (j < limit && rowIds[j] === startRef) { ++j; }
        } else if (j < count && rowIds[j] === startRef + 1) {
            mode = 1;
            const limit = Math.min(count, i + MRF5_REF_RUN_MAX_LEN);
            let expected = startRef + 2;
            ++j;
            while (j < limit && rowIds[j] === expected) {
                ++expected;
                ++j;
            }
        }
        const runLen = j - i;
        runsScratch[runCount++] = (startRef | (mode << 16) | ((runLen - 1) << 17)) >>> 0;
        i = j;
    }
    const byteLength = baseBytes + runCount * 4;
    if (!Number.isSafeInteger(byteLength) || byteLength >= maxByteLength) { return null; }
    const flags = MRF5_FLAG_REF_RUNS | (uniformScore ? MRF5_FLAG_UNIFORM_SCORE : (u8Scores ? MRF5_FLAG_U8_SCORE_KEYS : 0));
    const output = new Uint8Array(byteLength);
    const header = new Uint32Array(output.buffer, 0, PACKED_RECORD_FIELDS_HEADER_BYTES / 4);
    header[0] = PACKED_RECORD_FIELDS_MAGIC;
    header[1] = count;
    header[2] = scores.length;
    header[3] = LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED;
    header[4] = flags;
    header[5] = referenceCount;
    header[6] = runCount;
    let cursor = PACKED_RECORD_FIELDS_HEADER_BYTES;
    new Int32Array(output.buffer, cursor, scores.length).set(scores);
    cursor += scores.length * 4;
    const outputOffsets = new Uint32Array(output.buffer, cursor, referenceCount);
    for (let r = 0; r < referenceCount; ++r) {
        outputOffsets[r] = offsets[r] === -1 ? U32_NULL : offsets[r] - contentOffsetBase;
    }
    cursor += referenceCount * 4;
    new Uint16Array(output.buffer, cursor, referenceCount).set(lengths);
    cursor += align4Bytes(referenceCount * 2);
    new Uint32Array(output.buffer, cursor, runCount).set(runsScratch.subarray(0, runCount));
    cursor += runCount * 4;
    writePackedScoreKeys(output, cursor, count, scores.length, scoreKeys);
    return output;
}

/**
 * Encodes low-dedup content offsets using MRF5 repeat/+4 stride runs, compact
 * lengths (u8 when all <= 255), and compact score keys (0 bytes when uniform,
 * u8 when <= 256 scores).
 * @param {ResolvedContentReferences} references
 * @param {number} count
 * @param {number} contentOffsetBase
 * @param {boolean} allOffsetsNonNegative
 * @param {number[]} scores
 * @param {Uint16Array|null} scoreKeys
 * @param {number} maxByteLength
 * @param {boolean} [useInlineBlockRuns]
 * @returns {Uint8Array|null}
 * @throws {RangeError} If a resolved reference index is out of range.
 */
function encodePackedOffsetRecordFieldsFromReferences(
    references,
    count,
    contentOffsetBase,
    allOffsetsNonNegative,
    scores,
    scoreKeys,
    maxByteLength,
    useInlineBlockRuns = false,
) {
    if (
        count < PACKED_RECORD_FIELDS_MIN_ROWS ||
        scores.length === 0 || scores.length >= U16_NULL ||
        !Number.isSafeInteger(contentOffsetBase) || contentOffsetBase < 0
    ) { return null; }
    const {uniqueIndexList, offsets: resolvedOffsets, lengths: resolvedLengths} = references;
    const refCount = resolvedOffsets.length;
    let minLength = 0xffffffff;
    let maxLength = 0;
    for (let u = 0; u < refCount; ++u) {
        const len = resolvedLengths[u];
        if (len >= U16_NULL) { return null; }
        if (len < minLength) { minLength = len; }
        if (len > maxLength) { maxLength = len; }
    }
    const useUnitLengths = minLength === 1 && maxLength === 1;
    const useU8Lengths = !useUnitLengths && maxLength <= 255;
    const uniformScore = scores.length === 1;
    const u8Scores = !uniformScore && scores.length <= 256;
    const lengthsBytes = useUnitLengths ? 0 : align4Bytes(useU8Lengths ? count : count * 2);
    const scoreKeyBytes = uniformScore ? 0 : align4Bytes(u8Scores ? count : count * 2);
    const baseBytes = PACKED_RECORD_FIELDS_HEADER_BYTES + scores.length * 4 + lengthsBytes + scoreKeyBytes;
    const maxRuns = Math.floor((maxByteLength - 1 - baseBytes) / 8);
    if (maxRuns <= 0) { return null; }
    const runsScratch = getPackedRunsScratch(Math.min(count, maxRuns) * 2);
    let runCount = 0;
    let i = 0;
    while (i < count) {
        if (runCount >= maxRuns) { return null; }
        const u0 = uniqueIndexList[i];
        if (u0 >= refCount) {
            throw new RangeError(`Invalid resolved term content reference index: ${u0}`);
        }
        const raw0 = resolvedOffsets[u0];
        const startDelta = (!allOffsetsNonNegative && raw0 < 0) ? U32_NULL : ((raw0 - contentOffsetBase) >>> 0);
        let j = i + 1;
        let mode = 0;
        if (j < count) {
            const u1 = uniqueIndexList[j];
            if (u1 >= refCount) {
                throw new RangeError(`Invalid resolved term content reference index: ${u1}`);
            }
            const raw1 = resolvedOffsets[u1];
            const d1 = (!allOffsetsNonNegative && raw1 < 0) ? U32_NULL : ((raw1 - contentOffsetBase) >>> 0);
            if (d1 === startDelta) {
                const limit = Math.min(count, i + MRF5_OFFSET_RUN_MAX_LEN);
                ++j;
                while (j < limit) {
                    const uj = uniqueIndexList[j];
                    if (uj >= refCount) {
                        throw new RangeError(`Invalid resolved term content reference index: ${uj}`);
                    }
                    const rawJ = resolvedOffsets[uj];
                    const dj = (!allOffsetsNonNegative && rawJ < 0) ? U32_NULL : ((rawJ - contentOffsetBase) >>> 0);
                    if (dj !== startDelta) { break; }
                    ++j;
                }
            } else if (useInlineBlockRuns && startDelta !== U32_NULL) {
                const len0 = resolvedLengths[u0];
                const blockHi = startDelta >>> 20;
                const nextInBlock = (startDelta & MRF5_INLINE_BLOCK_OFFSET_MASK) + len0;
                if (
                    nextInBlock <= MRF5_INLINE_BLOCK_OFFSET_MASK &&
                    d1 === (((blockHi << 20) | nextInBlock) >>> 0) &&
                    d1 <= MAX_CONTENT_OFFSET_DELTA
                ) {
                    mode = 1;
                    const inlineMax = useUnitLengths ? MRF5_INLINE_BLOCK_UNIT_RUN_MAX_LEN : MRF5_INLINE_BLOCK_RUN_MAX_LEN;
                    const limit = Math.min(count, i + inlineMax);
                    let curInBlock = nextInBlock + resolvedLengths[u1];
                    ++j;
                    while (j < limit && curInBlock <= MRF5_INLINE_BLOCK_OFFSET_MASK) {
                        const uj = uniqueIndexList[j];
                        if (uj >= refCount) {
                            throw new RangeError(`Invalid resolved term content reference index: ${uj}`);
                        }
                        const rawJ = resolvedOffsets[uj];
                        const dj = (!allOffsetsNonNegative && rawJ < 0) ? U32_NULL : ((rawJ - contentOffsetBase) >>> 0);
                        const expected = ((blockHi << 20) | curInBlock) >>> 0;
                        if (dj !== expected || expected > MAX_CONTENT_OFFSET_DELTA) { break; }
                        curInBlock += resolvedLengths[uj];
                        ++j;
                    }
                }
            } else if (!useInlineBlockRuns && startDelta !== U32_NULL && d1 === startDelta + 4 && startDelta + 4 <= MAX_CONTENT_OFFSET_DELTA) {
                mode = 1;
                const limit = Math.min(count, i + MRF5_OFFSET_RUN_MAX_LEN);
                let expected = startDelta + 8;
                ++j;
                while (j < limit && expected <= MAX_CONTENT_OFFSET_DELTA) {
                    const uj = uniqueIndexList[j];
                    if (uj >= refCount) {
                        throw new RangeError(`Invalid resolved term content reference index: ${uj}`);
                    }
                    const rawJ = resolvedOffsets[uj];
                    const dj = (!allOffsetsNonNegative && rawJ < 0) ? U32_NULL : ((rawJ - contentOffsetBase) >>> 0);
                    if (dj !== expected) { break; }
                    expected += 4;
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
        (useInlineBlockRuns ? MRF5_FLAG_INLINE_BLOCK_RUNS : 0) |
        (useUnitLengths ? MRF5_FLAG_UNIT_LENGTHS : (useU8Lengths ? MRF5_FLAG_U8_LENGTHS : 0)) |
        (uniformScore ? MRF5_FLAG_UNIFORM_SCORE : (u8Scores ? MRF5_FLAG_U8_SCORE_KEYS : 0))
    );
    const output = new Uint8Array(byteLength);
    const header = new Uint32Array(output.buffer, 0, PACKED_RECORD_FIELDS_HEADER_BYTES / 4);
    header[0] = PACKED_RECORD_FIELDS_MAGIC;
    header[1] = count;
    header[2] = scores.length;
    header[3] = LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED;
    header[4] = flags;
    header[5] = 0;
    header[6] = runCount;
    let cursor = PACKED_RECORD_FIELDS_HEADER_BYTES;
    new Int32Array(output.buffer, cursor, scores.length).set(scores);
    cursor += scores.length * 4;
    new Uint32Array(output.buffer, cursor, runCount * 2).set(runsScratch.subarray(0, runCount * 2));
    cursor += runCount * 8;
    if (!useUnitLengths) {
        if (useU8Lengths) {
            for (let r = 0; r < count; ++r) {
                output[cursor + r] = resolvedLengths[uniqueIndexList[r]];
            }
            cursor += align4Bytes(count);
        } else {
            const outLens = new Uint16Array(output.buffer, cursor, count);
            for (let r = 0; r < count; ++r) {
                outLens[r] = resolvedLengths[uniqueIndexList[r]];
            }
            cursor += align4Bytes(count * 2);
        }
    }
    writePackedScoreKeys(output, cursor, count, scores.length, scoreKeys);
    return output;
}

/**
 * Wraps an MRF5 packed record-fields buffer in a Zstd-compressed MRF6 frame
 * when it yields meaningful byte savings.
 * @param {Uint8Array} packedFields
 * @param {number} count
 * @param {boolean} [cloneOnFallback=false]
 * @returns {Uint8Array}
 */
function tryCompressPackedRecordFieldsWithZstd(packedFields, count, cloneOnFallback = false) {
    return compressPackedRecordFields(packedFields, count, 3) ?? (cloneOnFallback ? Uint8Array.from(packedFields) : packedFields);
}

/**
 * @param {{resolvedContentReferences?: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}}} chunk
 * @param {number} start
 * @param {number} end
 * @returns {{uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}|undefined}
 */
function sliceResolvedContentReferences(chunk, start, end) {
    const references = chunk.resolvedContentReferences;
    if (typeof references !== 'object' || references === null) { return void 0; }
    return {
        uniqueIndexList: references.uniqueIndexList.subarray(start, end),
        offsets: references.offsets,
        lengths: references.lengths,
    };
}

/* eslint-disable @stylistic/semi */
/**
 * Keep the existing origin proof when an internal split creates fresh plain
 * chunk/reference objects. Recheck the parent after slicing: user-controlled
 * slice methods or getters may have replaced its columns. Only the exact
 * private index subview and unchanged content columns can inherit the proof.
 * No value validation is cached across an awaited append.
 * @param {{fixedContentLength?: number, resolvedContentReferences?: ResolvedContentReferences}} parent
 * @param {{rowCount: number, resolvedContentReferences?: ResolvedContentReferences}} child
 * @param {number} start
 * @param {number} count
 */
function inheritSlicedContentReferenceOrigin(parent, child, start, count) {
    const source = getSynchronousResolvedContentReferences(parent, count)
    const references = child.resolvedContentReferences
    if (source === null || typeof references === 'undefined') { return }
    const indexes = references.uniqueIndexList
    const sourceIndexes = source.uniqueIndexList
    if (
        references.offsets !== source.offsets || references.lengths !== source.lengths ||
        !ArrayBuffer.isView(indexes) || Object.getPrototypeOf(indexes) !== Uint32Array.prototype ||
        Object.hasOwn(indexes, 'buffer') || Object.hasOwn(indexes, 'length') || Object.hasOwn(indexes, 'byteOffset') ||
        Object.hasOwn(sourceIndexes, 'byteOffset') ||
        indexes.buffer !== sourceIndexes.buffer ||
        indexes.byteOffset !== sourceIndexes.byteOffset + start * Uint32Array.BYTES_PER_ELEMENT ||
        indexes.length !== child.rowCount
    ) { return }
    resolvedContentReferenceOrigins.set(child, {references, boundedInlineColumnar: false})
}
/* eslint-enable @stylistic/semi */

/**
 * Reconstructs parser string offsets only for small imports which retain
 * materialized records. Persisted-only imports do not need this metadata.
 * @param {Uint16Array|undefined} lengths
 * @param {number} byteLength
 * @returns {Uint32Array|null}
 */
function reconstructTermStringOffsets(lengths, byteLength) {
    if (!(lengths instanceof Uint16Array) || lengths.length === 0) { return null; }
    const offsets = new Uint32Array(lengths.length);
    let cursor = 0;
    for (let i = 0; i < lengths.length; ++i) {
        const length = lengths[i];
        if (length <= 0 || cursor > byteLength - length) { return null; }
        offsets[i] = cursor;
        cursor += length;
    }
    return cursor === byteLength ? offsets : null;
}

/**
 * @param {DataView} view
 * @param {number} offset
 * @param {number} value
 * @throws {RangeError} If value is outside the non-negative safe integer range.
 */
function writeSafeU64Le(view, offset, value) {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(`Invalid unsigned 64-bit safe integer: ${value}`);
    }
    const high = Math.floor(value / U32_RANGE);
    const low = value - (high * U32_RANGE);
    view.setUint32(offset, low, true);
    view.setUint32(offset + 4, high, true);
}

/**
 * @param {DataView} view
 * @param {number} offset
 * @returns {number}
 * @throws {RangeError} If the decoded value is outside the safe integer range.
 */
function readSafeU64Le(view, offset) {
    const low = view.getUint32(offset, true);
    const high = view.getUint32(offset + 4, true);
    const value = low + (high * U32_RANGE);
    if (!Number.isSafeInteger(value)) {
        throw new RangeError('Term content offset base exceeds the JavaScript safe integer range');
    }
    return value;
}

/**
 * @param {number} value
 * @throws {RangeError} If value is not a supported content offset.
 */
function validateContentOffset(value) {
    if (value !== -1 && (!Number.isSafeInteger(value) || value < 0)) {
        throw new RangeError(`Invalid term content offset: ${value}`);
    }
}

/**
 * @param {number} value
 * @throws {RangeError} If value is not a supported content length.
 */
function validateContentLength(value) {
    if (value !== -1 && (!Number.isSafeInteger(value) || value < 0 || value >= U32_NULL)) {
        throw new RangeError(`Invalid term content length: ${value}`);
    }
}

/**
 * @param {number[]} offsets
 * @returns {number}
 * @throws {RangeError} If an offset is invalid.
 */
function getContentOffsetBase(offsets) {
    let base = Number.POSITIVE_INFINITY;
    for (const offset of offsets) {
        validateContentOffset(offset);
        if (offset >= 0 && offset < base) { base = offset; }
    }
    return base === Number.POSITIVE_INFINITY ? 0 : base;
}

/**
 * @param {number} offset
 * @param {number} base
 * @returns {number}
 * @throws {RangeError} If the offset is outside the encodable chunk range.
 */
function getContentOffsetDelta(offset, base) {
    if (offset < 0) { return U32_NULL; }
    const delta = offset - base;
    if (!Number.isSafeInteger(delta) || delta < 0 || delta > MAX_CONTENT_OFFSET_DELTA) {
        throw new RangeError(`Term content offset ${offset} is outside the encodable chunk range for base ${base}`);
    }
    return delta;
}

/** @type {ReturnType<typeof import('./term-lookup-native-validation.js').loadNativeLookupChecks>|null} */
let nativeLookupChecks = null;
/** @type {Awaited<ReturnType<typeof import('./term-lookup-native-validation.js').loadNativeLookupChecks>>|null} */
let resolvedNativeLookupChecks = null;

/** @returns {ReturnType<typeof import('./term-lookup-native-validation.js').loadNativeLookupChecks>} */
function getNativeLookupChecks() {
    nativeLookupChecks ??= import('./term-lookup-native-validation.js')
        .then(({loadNativeLookupChecks}) => loadNativeLookupChecks())
        .then((checks) => {
            resolvedNativeLookupChecks = checks;
            return checks;
        })
        .catch(() => null);
    return nativeLookupChecks;
}

/**
 * @param {Uint8Array} bytes
 * @returns {number}
 */
function hashLookupIndexBytes(bytes) {
    return hashTermLookupKeyBytes(bytes);
}

/**
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean}
 */
function bytesEqual(a, b) {
    if (a.byteLength !== b.byteLength) { return false; }
    for (let i = 0; i < a.byteLength; ++i) {
        if (a[i] !== b[i]) { return false; }
    }
    return true;
}

/**
 * @param {Array<{expressionBytes: Uint8Array, readingBytes: Uint8Array|null, sequence: number|null}>} rows
 * @returns {Uint8Array}
 * @throws {RangeError} If an indexed string is too large for the sidecar format.
 */
const ENTRY_CONTENT_DICT_NAME_CODE_RAW = 0;
const ENTRY_CONTENT_DICT_NAME_CODE_RAW_V2 = 1;
const ENTRY_CONTENT_DICT_NAME_CODE_RAW_V3 = 2;
const ENTRY_CONTENT_DICT_NAME_CODE_RAW_V4 = 3;
const ENTRY_CONTENT_DICT_NAME_CODE_JMDICT = 4;
const ENTRY_CONTENT_DICT_NAME_CODE_RAW_V6 = 5;
const ENTRY_CONTENT_DICT_NAME_CODE_CUSTOM = 0xff;
const ENTRY_CONTENT_DICT_NAME_VALUE_MASK = 0x7fff;

/** Error raised when a persisted record no longer matches its lookup sidecar. */
class TermRecordIntegrityError extends Error {
    /**
     * @param {string} message
     */
    constructor(message) {
        super(message);
        /** @type {string} */
        this.name = 'TermRecordIntegrityError';
    }
}

/** Error raised when a persisted lookup index cannot be trusted. */
class PersistentLookupIndexError extends Error {
    /**
     * @param {'missing'|'invalid'|'transient'} kind
     * @param {string} message
     * @param {unknown} [cause]
     */
    constructor(kind, message, cause) {
        super(message, typeof cause === 'undefined' ? void 0 : {cause});
        /** @type {string} */
        this.name = 'PersistentLookupIndexError';
        /** @type {'missing'|'invalid'|'transient'} */
        this.kind = kind;
    }
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isStorageEntryNotFoundError(error) {
    return error instanceof Error && (
        error.name === 'NotFoundError' ||
        /\b(?:file|entry) not found\b/i.test(error.message)
    );
}


/** Optional metadata reads never publish dictionary health or derived lookup state. */
export class ContentReferenceIterationError extends Error {
    /**
     * @param {'stale'|'unavailable'|'invalid'|'resource'} kind
     * @param {string} message
     * @param {unknown} [cause]
     */
    constructor(kind, message, cause) {
        super(message, typeof cause === 'undefined' ? void 0 : {cause});
        /**
         *
         */
        this.name = 'ContentReferenceIterationError';
        /**
         *
         */
        this.kind = kind;
    }
}

/** @typedef {import('./term-key-hash.js').TermKeyHashState} ContentReferenceHashState */
/**
 * @typedef {object} ContentReferenceCursor
 * @property {number} version
 * @property {string} dictionaryName
 * @property {string} generation
 * @property {string} shardFileName
 * @property {string|null} shardGeneration
 * @property {number|null} containerLength
 * @property {number} chunkOffset
 * @property {number} chunkIndex
 * @property {number} rowsBeforeChunk
 * @property {number} row
 * @property {number} verifyOffset
 * @property {string|null} chunkIdentity
 * @property {ContentReferenceHashState} hash
 */
/** @typedef {{recordId: number, entryContentOffset: number, entryContentLength: number, entryContentDictName: string}} ContentReference */

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function contentReferenceIdentity(bytes) {
    return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}
/**
 * @param {string} dictionaryName
 * @param {string} generation
 * @param {string} shardFileName
 * @returns {ContentReferenceCursor}
 */
function createContentReferenceCursor(dictionaryName, generation, shardFileName) {
    return {version: 1,
        dictionaryName,
        generation,
        shardFileName,
        shardGeneration: null,
        containerLength: null,
        chunkOffset: LOOKUP_INDEX_FILE_HEADER_BYTES,
        chunkIndex: 0,
        rowsBeforeChunk: 0,
        row: 0,
        verifyOffset: 0,
        chunkIdentity: null,
        hash: createTermKeyHashState()};
}

/**
 * @param {unknown} persistedCursor
 * @param {string} dictionaryName
 * @param {string} generation
 * @returns {ContentReferenceCursor}
 * @throws {TypeError} If the persisted cursor is invalid.
 */
export function copyContentReferenceCursor(persistedCursor, dictionaryName, generation) {
    const cursor = /** @type {ContentReferenceCursor} */ (persistedCursor);
    const fields = ['version',
        'dictionaryName',
        'generation',
        'shardFileName',
        'shardGeneration',
        'containerLength',
        'chunkOffset',
        'chunkIndex',
        'rowsBeforeChunk',
        'row',
        'verifyOffset',
        'chunkIdentity',
        'hash'];
    const safe = (/** @type {number} */ value, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= minimum && value <= maximum;
    if (!cursor || typeof cursor !== 'object' || Object.keys(cursor).length !== fields.length ||
    fields.some((key) => !Object.hasOwn(cursor, key)) || cursor.version !== 1 ||
    cursor.dictionaryName !== dictionaryName || cursor.generation !== generation ||
    typeof cursor.shardFileName !== 'string' || cursor.shardFileName.length === 0 || cursor.shardFileName.length > 4096 ||
    (cursor.shardGeneration !== null && (typeof cursor.shardGeneration !== 'string' || !/^[0-9a-f]{32}$/.test(cursor.shardGeneration))) ||
    (cursor.containerLength !== null && !safe(cursor.containerLength, LOOKUP_INDEX_FILE_HEADER_BYTES)) ||
    !safe(cursor.chunkOffset, LOOKUP_INDEX_FILE_HEADER_BYTES) || !safe(cursor.chunkIndex, 0, U32_NULL) ||
    !safe(cursor.rowsBeforeChunk, 0, U32_NULL) || !safe(cursor.row, 0, U32_NULL) || !safe(cursor.verifyOffset) ||
    (cursor.chunkIdentity !== null && (typeof cursor.chunkIdentity !== 'string' || !/^[0-9a-f]{80}$/.test(cursor.chunkIdentity))) ||
    !cursor.hash || Object.keys(cursor.hash).length !== 2 || !Array.isArray(cursor.hash.lanes) ||
    cursor.hash.lanes.length !== 4 || [...cursor.hash.lanes].some((value) => !safe(value, 0, U32_NULL)) ||
    !Array.isArray(cursor.hash.tail) || cursor.hash.tail.length !== cursor.verifyOffset % 16 ||
    [...cursor.hash.tail].some((value) => !safe(value, 0, 255))) {
        throw new TypeError('Invalid content-reference cursor');
    }
    if ((cursor.shardGeneration === null) !== (cursor.containerLength === null) ||
    (cursor.chunkIdentity === null && (cursor.row !== 0 || cursor.verifyOffset !== 0)) ||
    (cursor.shardGeneration === null && (cursor.chunkIndex !== 0 || cursor.rowsBeforeChunk !== 0 ||
    cursor.chunkOffset !== LOOKUP_INDEX_FILE_HEADER_BYTES || cursor.chunkIdentity !== null))) {
        throw new TypeError('Inconsistent content-reference cursor');
    }
    return {...cursor, hash: {lanes: [...cursor.hash.lanes], tail: [...cursor.hash.tail]}};
}

class DenseIdRecordStore {
    /** */
    constructor() {
        /** @type {(TermRecord|undefined)[]} */
        this._records = [];
        /** @type {number} */
        this.size = 0;
    }

    /** */
    clear() {
        this._records = [];
        this.size = 0;
    }

    /**
     * @param {number} maxId
     * @returns {void}
     */
    ensureCapacity(maxId) {
        if (maxId < 0) { return; }
        const requiredLength = maxId + 1;
        if (this._records.length >= requiredLength) { return; }
        this._records.length = requiredLength;
    }

    /**
     * @param {number} id
     * @param {TermRecord} record
     * @returns {DenseIdRecordStore}
     */
    set(id, record) {
        if (typeof this._records[id] === 'undefined') {
            ++this.size;
        }
        this._records[id] = record;
        return this;
    }

    /**
     * @param {number} id
     * @returns {TermRecord|undefined}
     */
    get(id) {
        return this._records[id];
    }

    /**
     * @param {number} id
     * @returns {boolean}
     */
    delete(id) {
        if (typeof this._records[id] === 'undefined') {
            return false;
        }
        this._records[id] = void 0;
        --this.size;
        return true;
    }

    /**
     * @returns {Generator<number, void, void>}
     * @yields {number}
     */
    *keys() {
        for (let i = 1, ii = this._records.length; i < ii; ++i) {
            if (typeof this._records[i] !== 'undefined') {
                yield i;
            }
        }
    }

    /**
     * @returns {Generator<TermRecord, void, void>}
     * @yields {TermRecord}
     */
    *values() {
        for (let i = 1, ii = this._records.length; i < ii; ++i) {
            const record = this._records[i];
            if (typeof record !== 'undefined') {
                yield record;
            }
        }
    }

    /**
     * @returns {(TermRecord|undefined)[]}
     */
    getRawRecords() {
        return this._records;
    }
}

/**
 * @typedef {object} TermRecord
 * @property {number} id
 * @property {string} dictionary
 * @property {string} [expression]
 * @property {string} [reading]
 * @property {boolean} [readingEqualsExpression]
 * @property {Uint8Array} [expressionBytes]
 * @property {Uint8Array} [readingBytes]
 * @property {string|null} [expressionReverse]
 * @property {string|null} [readingReverse]
 * @property {number} entryContentOffset
 * @property {number} entryContentLength
 * @property {string} entryContentDictName
 * @property {number} score
 * @property {number|null} sequence
 */

/**
 * @typedef {object} TermRecordShardState
 * @property {string} fileName
 * @property {FileSystemFileHandle} fileHandle
 * @property {Promise<FileSystemFileHandle>|null} fileHandlePromise
 * @property {Promise<FileSystemSyncAccessHandle|null>|null} freshSyncAccessPromise
 * @property {Promise<void>|null} freshHeaderFlushPromise
 * @property {boolean} freshHeaderFlushed
 * @property {FileSystemWritableFileStream|null} writable
 * @property {number} fileLength
 * @property {number} pendingWriteBytes
 * @property {Uint8Array[]} pendingWriteChunks
 * @property {number} queuedWriteBytes
 * @property {Promise<void>|null} queuedWritePromise
 * @property {Error|null} queuedWriteError
 * @property {Uint8Array[]} queuedWriteChunks
 * @property {boolean} importWriteStarted
 * @property {string|null} sharedContentDictName
 * @property {number} segmentIndex
 * @property {string} logicalKey
 * @property {number} initialFileLength
 * @property {Uint8Array[]} pendingLookupIndexChunks
 * @property {number} pendingLookupIndexChunkCount
 * @property {number} pendingLookupIndexBytes
 * @property {number} pendingLookupIndexRecordCount
 * @property {FileSystemFileHandle|null} lookupIndexFileHandle
 * @property {FileSystemWritableFileStream|SyncImportIndexWriter|WorkerImportIndexWriter|null} lookupIndexWritable
 * @property {number} lookupIndexChunkCount
 * @property {number} lookupIndexRecordCount
 * @property {number} lookupIndexQueuedBytes
 * @property {number} lookupIndexMaxQueuedBytes
 * @property {Promise<void>|null} lookupIndexWritePromise
 * @property {Error|null} lookupIndexWriteError
 * @property {boolean} appendFormatValidated
 * @property {Uint8Array} generationId
 */

/**
 * @typedef {object} TermRecordEndImportSessionMetrics
 * @property {number} flushPendingWritesMs
 * @property {number} awaitQueuedWritesMs
 * @property {number} closeWritableMs
 * @property {number} totalMs
 * @property {number} drainCycleCount
 * @property {number} writeCallCount
 * @property {number} singleChunkWriteCount
 * @property {number} mergedWriteCount
 * @property {number} totalWriteBytes
 * @property {number} mergedWriteBytes
 * @property {number} maxWriteBytes
 * @property {number} minWriteBytes
 * @property {number} mergedGroupChunkCount
 * @property {number} maxMergedGroupChunkCount
 * @property {number} minMergedGroupChunkCount
 * @property {number} writeCoalesceTargetBytes
 * @property {number} lookupIndexWriteCallCount
 * @property {number} lookupIndexWriteBytes
 * @property {number} lookupIndexAwaitMs
 * @property {number} lookupIndexMaxQueuedBytes
 * @property {number} lookupIndexWorkerFileCount
 * @property {number} [referenceTableFieldChunkCount]
 * @property {number} [compactLookupIndexChunkCount]
 */

/**
 * @typedef {object} PersistentRecordChunk
 * @property {number} firstId
 * @property {number} count
 * @property {string} fileName
 * @property {string} dictionaryName
 * @property {string} contentDictName
 * @property {number} contentOffsetBase
 * @property {Uint8Array} recordFields
 * @property {number} recordFieldsFormat
 * @property {CompactRecordFields|null} compactRecordFields
 * @property {import('./term-lookup-index.js').PersistedTermLookupIndex} lookupIndex
 */

/** @typedef {Pick<PersistentRecordChunk, 'firstId'|'count'>} PersistentRecordRange */
/** @typedef {PersistentRecordRange & {start: number, end: number, header: Uint8Array}} ExactLookupChunkRange */
/** @typedef {ExactLookupChunkRange & {bytes: Uint8Array|null, queryKeys?: Array<{bytes: Uint8Array, hash: number}>}} ExactLookupCachedChunk */
/** @typedef {{end: number, generationId: Uint8Array, recordCount: number, chunkCount: number, chunks: ExactLookupCachedChunk[], indexFileHandle: FileSystemFileHandle|null}} ExactLookupShardSelection */
/** @typedef {{end: number, generationId: Uint8Array, recordCount: number, chunks: (ExactLookupCachedChunk & {filter: Uint32Array|null, leadByteMask: Uint32Array|null, payloadLength: number})[], indexFileHandle: FileSystemFileHandle|null}} ExactLookupShardRoute */
/** @typedef {{baseHash: number, derivedHash: number, recordFieldsHash: number, baseColumns: Uint8Array|null, compactRecordFields: CompactRecordFields|null, sortedFcBuckets: Map<number, Uint8Array>, estimatedBytes: number}} SortedFcDecodedCacheEntry */
/** @typedef {{dictionaryName: string, shards: Map<TermRecordShardState, ExactLookupShardRoute>, bytes: number, cachedBytes: number, chunkCount: number, published: boolean, decodedExactCache?: Map<string, {baseHash: number, derivedHash: number, recordFieldsHash: number, chunk: PersistentRecordChunk}>, decodedExactCacheBytes?: number, seenExactChunks?: Map<string, number>, sortedFcDecodedCache?: Map<string, SortedFcDecodedCacheEntry>, sortedFcDecodedCacheBytes?: number}} ExactLookupRoute */
/** @typedef {{dictionaryName: string, chunks: PersistentRecordChunk[], terms: Set<string>, isCurrent: () => boolean}} ExactLookupView */

/**
 * @typedef {object} TermRecordRenamePlan
 * @property {TermRecordShardState} state
 * @property {{dictionaryName: string, contentDictName: string, segmentIndex: number}} shardInfo
 * @property {string} nextFileName
 * @property {FileSystemFileHandle} nextFileHandle
 * @property {File} file
 * @property {number} fileSize
 * @property {File} indexFile
 */

export class TermRecordOpfsStore {
    constructor() {
        /** @type {FileSystemDirectoryHandle|null} */
        this._rootDirectoryHandle = null;
        /** @type {FileSystemDirectoryHandle|null} */
        this._recordsDirectoryHandle = null;
        /** @type {Map<string, TermRecordShardState>} */
        this._shardStateByFileName = new Map();
        /** @type {Map<string, TermRecordShardState>} */
        this._activeAppendShardStateByKey = new Map();
        /** @type {Set<string>} */
        this._pendingDictionaryDeletionNames = new Set();
        /** @type {Map<string, PersistentRecordChunk[]>} */
        this._persistentRecordChunksByDictionary = new Map();
        /** @type {Set<string>} */
        this._persistentIndexLoadedDictionaryNames = new Set();
        /** @type {Map<string, Promise<boolean>>} */
        this._persistentIndexLoadPromiseByDictionary = new Map();
        /** @type {Map<string, Promise<boolean>>} */
        this._persistentIndexRepairPromiseByDictionary = new Map();
        /** @type {Map<string, {cancelled: boolean}>} */
        this._persistentIndexRepairControlByDictionary = new Map();
        /** @type {Promise<void>} */
        this._persistentIndexRepairTail = Promise.resolve();
        /** @type {Map<string, {attempts: number, retryAt: number}>} */
        this._persistentIndexRepairRetryByDictionary = new Map();
        /** @type {Promise<void>} */
        this._storageMutationTail = Promise.resolve();
        /** @type {boolean} */
        this._storageMutationActive = false;
        /** @type {Map<string, {kind: 'missing'|'invalid'|'transient', message: string}>} */
        this._persistentIndexFailureByDictionary = new Map();
        /** @type {Map<string, {status: 'available'|'repairPending'|'repairing'|'temporarilyUnavailable'|'reimportRequired', reason: string|null}>} */
        this._dictionaryHealthByName = new Map();
        /** @type {((dictionaryName: string, status: 'available'|'repairPending'|'repairing'|'temporarilyUnavailable'|'reimportRequired', reason: string|null) => void)|null} */
        this._dictionaryHealthChangeHandler = null;
        /** @type {number} */
        this._persistentLookupGeneration = 0;
        /** @type {Map<string, number>} */
        this._persistentLookupGenerationByDictionary = new Map();
        /** @type {number} */
        this._flushThresholdBytes = this._computeFlushThresholdBytes();
        /** @type {number} */
        this._queuedWriteBudgetBytes = this._computeQueuedWriteBudgetBytes();
        /** @type {boolean} */
        this._importSessionActive = false;
        /** @type {boolean} */
        this._experimentalReferenceTableFields = false;
        /** @type {number} */
        this._referenceTableFieldChunkCount = 0;
        /** @type {number} */
        this._compactLookupIndexChunkCount = 0;
        /** @type {ExactLookupRoute|null} */
        this._exactLookupRoute = null;
        /** @type {{route: ExactLookupRoute, shards: Map<TermRecordShardState, Promise<{recordFile: File, indexFile: File, recordHeader: Uint8Array, indexHeader: Uint8Array}|null>>}|null} */
        this._prewarmedExactLookupRoute = null;
        /** @type {WeakSet<Uint8Array>} */
        this._retainedLookupIndexChunks = new WeakSet();
        /** @type {boolean} */
        this._exactLookupRouteAbandoned = false;
        /** @type {Promise<import('./term-record-import-index-worker-client.js').ImportIndexWorkerClient|null>|null} */
        this._importIndexWorkerPromise = null;
        /** @type {DenseIdRecordStore} */
        this._recordsById = new DenseIdRecordStore();
        /** @type {Map<string, number[]>} */
        this._recordIdsByDictionary = new Map();
        /** @type {Set<string>} */
        this._recordIdStaleDictionaryNames = new Set();
        /** @type {number} */
        this._nextId = 1;
        /** @type {boolean} */
        this._nextIdMayNeedShardScan = false;
        /** @type {Map<string, {expression: Map<string, number[]>, reading: Map<string, number[]>, expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>, sequence: Map<number, number[]>}>} */
        this._indexByDictionary = new Map();
        /** @type {WeakSet<{expression: Map<string, number[]>, reading: Map<string, number[]>, expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>, sequence: Map<number, number[]>}>} */
        this._reverseIndexReady = new WeakSet();
        /** @type {boolean} */
        this._deferIndexBuild = false;
        /** @type {boolean} */
        this._indexDirty = false;
        /** @type {boolean} */
        this._reloadFromShardsAfterImport = false;
        /** @type {Set<string>} */
        this._importSessionDictionaryNames = new Set();
        /** @type {Set<string>} */
        this._loadedDictionaryNames = new Set();
        /** @type {boolean} */
        this._allShardContentsLoaded = false;
        /** @type {TextEncoder} */
        this._textEncoder = new TextEncoder();
        /** @type {TextDecoder} */
        // These are length-delimited field characters, not a document BOM.
        this._textDecoder = new TextDecoder('utf-8', {ignoreBOM: true});
        /** @type {Uint32Array} */
        this._preinternedCompactionRemap = new Uint32Array(0);
        /** @type {string[]} */
        this._invalidShardFileNames = [];
        /** @type {number} */
        this._writeCoalesceTargetBytes = this._computeWriteCoalesceTargetBytes();
        /** @type {number|null} */
        this._expectedImportBytes = null;
        /** @type {number|null} */
        this._rawTermBankSourceBytes = null;
        /** @type {TermRecordEndImportSessionMetrics|null} */
        this._lastEndImportSessionMetrics = null;
        /** @type {{drainCycleCount: number, writeCallCount: number, singleChunkWriteCount: number, mergedWriteCount: number, totalWriteBytes: number, mergedWriteBytes: number, maxWriteBytes: number, minWriteBytes: number, mergedGroupChunkCount: number, maxMergedGroupChunkCount: number, minMergedGroupChunkCount: number, writeCoalesceTargetBytes: number}} */
        this._writeDrainMetrics = this._createEmptyWriteDrainMetrics();
        /** @type {{writeCallCount: number, writeBytes: number, awaitMs: number, maxQueuedBytes: number, workerFileCount: number}} */
        this._lookupIndexWriteMetrics = this._createEmptyLookupIndexWriteMetrics();
    }

    /** */
    _invalidateAllPersistentLookupState() {
        this._exactLookupRoute = null;
        void this._clearPrewarmedExactLookupRoute();
        ++this._persistentLookupGeneration;
        this._persistentRecordChunksByDictionary.clear();
        this._persistentIndexLoadedDictionaryNames.clear();
        this._persistentIndexLoadPromiseByDictionary.clear();
        this._persistentIndexFailureByDictionary.clear();
        this._persistentLookupGenerationByDictionary.clear();
        this._persistentIndexRepairRetryByDictionary.clear();
    }

    /**
     * @param {string} dictionaryName
     * @param {boolean} [resetRepairRetry=true]
     */
    _invalidatePersistentLookupState(dictionaryName, resetRepairRetry = true) {
        if (this._exactLookupRoute?.dictionaryName === dictionaryName) {
            this._exactLookupRoute = null;
            void this._clearPrewarmedExactLookupRoute();
        }
        this._persistentLookupGenerationByDictionary.set(
            dictionaryName,
            (this._persistentLookupGenerationByDictionary.get(dictionaryName) ?? 0) + 1,
        );
        this._persistentRecordChunksByDictionary.delete(dictionaryName);
        this._persistentIndexLoadedDictionaryNames.delete(dictionaryName);
        this._persistentIndexLoadPromiseByDictionary.delete(dictionaryName);
        this._persistentIndexFailureByDictionary.delete(dictionaryName);
        this._loadedDictionaryNames.delete(dictionaryName);
        this._allShardContentsLoaded = false;
        if (resetRepairRetry) { this._persistentIndexRepairRetryByDictionary.delete(dictionaryName); }
    }

    /**
     * Invalidates only the dictionary whose shard bytes are about to change.
     * Unrelated dictionaries remain lookup-ready throughout an import.
     * @param {string} dictionaryName
     */
    _registerDictionaryMutation(dictionaryName) {
        let firstMutation = true;
        if (this._importSessionActive) {
            firstMutation = !this._importSessionDictionaryNames.has(dictionaryName);
            this._importSessionDictionaryNames.add(dictionaryName);
        }
        this._indexByDictionary.delete(dictionaryName);
        if (firstMutation) {
            // Append paths publish materialized records before opening the shard.
            // Preserve that explicit publication, but never a stale sidecar marker.
            const materializedLoaded = (
                this._loadedDictionaryNames.has(dictionaryName) &&
                !this._persistentIndexLoadedDictionaryNames.has(dictionaryName)
            );
            this._invalidatePersistentLookupState(dictionaryName);
            if (materializedLoaded) { this._loadedDictionaryNames.add(dictionaryName); }
        }
    }

    /**
     * Keeps destructive shard mutations serialized and waits for every repair
     * which was already allowed to publish derived sidecars.
     * @template T
     * @param {() => Promise<T>} callback
     * @param {boolean} [allowActiveImport=false]
     * @returns {Promise<T>}
     */
    async _runExclusiveStorageMutation(callback, allowActiveImport = false) {
        const previous = this._storageMutationTail;
        /** @type {() => void} */
        let release = () => {};
        this._storageMutationTail = new Promise((resolve) => { release = resolve; });
        await previous;
        this._storageMutationActive = true;
        try {
            for (const control of this._persistentIndexRepairControlByDictionary.values()) {
                control.cancelled = true;
            }
            await this._awaitPersistentIndexRepairs();
            await this._clearPrewarmedExactLookupRoute();
            if (this._importSessionActive && !allowActiveImport) {
                throw new Error('Cannot mutate term-record storage during an active import session');
            }
            return await callback();
        } finally {
            this._storageMutationActive = false;
            release();
        }
    }

    /**
     * Cancels and joins background persistent-index repairs and prewarmed
     * exact-lookup route handles before closing or suspending the database.
     * @returns {Promise<void>}
     */
    async stopBackgroundWork() {
        for (const control of this._persistentIndexRepairControlByDictionary.values()) {
            control.cancelled = true;
        }
        await this._awaitPersistentIndexRepairs();
        await this._clearPrewarmedExactLookupRoute();
        await this._retireImportIndexWorker();
    }

    /**
     * @returns {Promise<void>}
     */
    async _awaitPersistentIndexRepairs() {
        while (this._persistentIndexRepairPromiseByDictionary.size > 0) {
            await Promise.allSettled(this._persistentIndexRepairPromiseByDictionary.values());
        }
    }

    /**
     * @param {string} dictionaryName
     * @returns {number}
     */
    _getPersistentLookupGeneration(dictionaryName) {
        return this._persistentLookupGenerationByDictionary.get(dictionaryName) ?? 0;
    }

    /**
     * Checks ownership before publishing either successful lookup state or a
     * failure. An obsolete read must not change a newer generation's health.
     * @param {string} dictionaryName
     * @param {number} globalGeneration
     * @param {number} dictionaryGeneration
     * @returns {boolean}
     */
    _isPersistentLookupGenerationCurrent(dictionaryName, globalGeneration, dictionaryGeneration) {
        return (
            globalGeneration === this._persistentLookupGeneration &&
            dictionaryGeneration === this._getPersistentLookupGeneration(dictionaryName) &&
            this.getDictionaryHealth(dictionaryName).status !== 'reimportRequired'
        );
    }

    /**
     * @param {string} dictionaryName
     * @returns {{status: 'available'|'repairPending'|'repairing'|'temporarilyUnavailable'|'reimportRequired', reason: string|null}}
     */
    getDictionaryHealth(dictionaryName) {
        return this._dictionaryHealthByName.get(dictionaryName) ?? {status: 'available', reason: null};
    }

    /**
     * Returns bounded runtime state for diagnosing lookup availability without
     * reading record or sidecar payloads.
     * @param {Iterable<string>} [dictionaryNames=[]]
     * @returns {{importSessionActive: boolean, reloadFromShardsAfterImport: boolean, persistentLookupGeneration: number, dictionaries: Array<Record<string, unknown>>}}
     */
    getDiagnostics(dictionaryNames = []) {
        const names = [...new Set([...dictionaryNames].map((value) => `${value}`).filter((value) => value.length > 0))];
        const dictionaries = names.map((dictionaryName) => {
            const states = this._getDictionaryShardStates(dictionaryName);
            return {
                dictionaryName,
                health: this.getDictionaryHealth(dictionaryName),
                loaded: this._loadedDictionaryNames.has(dictionaryName),
                persistentIndexLoaded: this._persistentIndexLoadedDictionaryNames.has(dictionaryName),
                persistentIndexLoading: this._persistentIndexLoadPromiseByDictionary.has(dictionaryName),
                persistentIndexRepairing: this._persistentIndexRepairPromiseByDictionary.has(dictionaryName),
                persistentIndexFailure: this._persistentIndexFailureByDictionary.get(dictionaryName) ?? null,
                persistentChunkCount: this._persistentRecordChunksByDictionary.get(dictionaryName)?.length ?? 0,
                materializedRecordCount: this._getLiveRecordIdsForDictionary(dictionaryName)?.length ?? 0,
                shardCount: states.length,
                shardBytes: states.reduce((sum, state) => sum + state.fileLength, 0),
                shardFiles: states.slice(0, 8).map((state) => state.fileName),
            };
        });
        return {
            importSessionActive: this._importSessionActive,
            reloadFromShardsAfterImport: this._reloadFromShardsAfterImport,
            persistentLookupGeneration: this._persistentLookupGeneration,
            dictionaries,
        };
    }

    /**
     * @param {((dictionaryName: string, status: 'available'|'repairPending'|'repairing'|'temporarilyUnavailable'|'reimportRequired', reason: string|null) => void)|null} handler
     */
    setDictionaryHealthChangeHandler(handler) {
        this._dictionaryHealthChangeHandler = handler;
    }

    /**
     * @param {string} dictionaryName
     * @returns {boolean}
     */
    isDictionaryAvailable(dictionaryName) {
        const {status} = this.getDictionaryHealth(dictionaryName);
        return status === 'available' || (status === 'repairPending' && this._hasCompleteDictionaryLookupState(dictionaryName));
    }

    /**
     * @param {string} dictionaryName
     * @param {string} reason
     */
    markDictionaryReimportRequired(dictionaryName, reason) {
        this._setDictionaryHealth(dictionaryName, 'reimportRequired', reason);
        this._discardMaterializedDictionary(dictionaryName);
        this._invalidatePersistentLookupState(dictionaryName);
    }

    /**
     * @param {string} dictionaryName
     * @param {'available'|'repairPending'|'repairing'|'temporarilyUnavailable'|'reimportRequired'} status
     * @param {string|null} reason
     */
    _setDictionaryHealth(dictionaryName, status, reason = null) {
        if (status === 'available') { this._persistentIndexRepairRetryByDictionary.delete(dictionaryName); }
        const previous = this._dictionaryHealthByName.get(dictionaryName);
        const previousStatus = previous?.status ?? 'available';
        const previousReason = previous?.reason ?? null;
        if (previousStatus === status && previousReason === reason) { return; }
        if (status === 'available') {
            this._dictionaryHealthByName.delete(dictionaryName);
        } else {
            this._dictionaryHealthByName.set(dictionaryName, {status, reason});
        }
        reportDiagnostics('term-record-dictionary-health-changed', {
            dictionaryName,
            previousStatus,
            status,
            reason,
        });
        try {
            this._dictionaryHealthChangeHandler?.(dictionaryName, status, reason);
        } catch (error) {
            reportDiagnostics('term-record-dictionary-health-persist-failed', {
                dictionaryName,
                status,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async prepare() {
        await this._runExclusiveStorageMutation(async () => await this._prepare());
    }

    /**
     * @returns {Promise<void>}
     */
    async _prepare() {
        await this._closeAllWritables();
        this._experimentalReferenceTableFields = false;
        this._referenceTableFieldChunkCount = 0;
        this._compactLookupIndexChunkCount = 0;
        this._lastEndImportSessionMetrics = null;
        this._recordsById.clear();
        this._recordIdsByDictionary.clear();
        this._recordIdStaleDictionaryNames.clear();
        this._indexByDictionary.clear();
        this._nextId = 1;
        this._nextIdMayNeedShardScan = false;
        this._deferIndexBuild = false;
        this._indexDirty = false;
        this._reloadFromShardsAfterImport = false;
        this._importSessionDictionaryNames.clear();
        this._loadedDictionaryNames.clear();
        this._allShardContentsLoaded = false;
        this._rootDirectoryHandle = null;
        this._recordsDirectoryHandle = null;
        this._shardStateByFileName.clear();
        this._activeAppendShardStateByKey.clear();
        this._invalidateAllPersistentLookupState();
        this._dictionaryHealthByName.clear();
        this._preinternedCompactionRemap = new Uint32Array(0);
        this._invalidShardFileNames = [];
        await this._ensureRecordsDirectoryHandle();
        if (this._recordsDirectoryHandle === null) { return; }

        const shardFileCount = await this._loadShardFiles(false);
        this._nextIdMayNeedShardScan = shardFileCount > 0;
        if (shardFileCount === 0) {
            this._nextIdMayNeedShardScan = false;
            await this.verifyIntegrity();
            this._allShardContentsLoaded = true;
        }
        // Pre-warm the native compact index validator/checksum module while the
        // browser is idle after startup so the first exact lookup avoids a cold
        // dynamic import and WASM compilation on the critical path.
        if (typeof fetch === 'function' && typeof WebAssembly === 'object') {
            void getNativeLookupChecks();
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async _ensureRecordsDirectoryHandle() {
        if (this._recordsDirectoryHandle !== null) { return; }
        if (typeof navigator === 'undefined' || !('storage' in navigator) || !('getDirectory' in navigator.storage)) { return; }
        this._rootDirectoryHandle = await navigator.storage.getDirectory();
        this._recordsDirectoryHandle = await this._rootDirectoryHandle.getDirectoryHandle(SHARD_DIRECTORY_NAME, {create: true});
    }

    /** Starts the lookup-index I/O worker before import setup begins. */
    prewarmImportIndexWorker() {
        if (
            typeof Worker !== 'function' ||
            this._recordsDirectoryHandle === null ||
            this._importIndexWorkerPromise !== null ||
            this._importSessionActive ||
            this._shardStateByFileName.size > 0
        ) {
            return;
        }
        const promise = createImportIndexWorkerClient();
        this._importIndexWorkerPromise = promise;
        void promise.catch(() => {});
    }

    /**
     * @returns {Promise<void>}
     */
    async beginImportSession() {
        await this._runExclusiveStorageMutation(async () => {
            if (this._importSessionActive) {
                return;
            }
            this._importSessionActive = true;
            void getNativeLookupChecks();
            if (
                typeof Worker === 'function' &&
                (this._rawTermBankSourceBytes ?? 0) >= MIN_INDEX_WORKER_SOURCE_BYTES &&
                this._importIndexWorkerPromise === null
            ) {
                this._importIndexWorkerPromise = createImportIndexWorkerClient();
                void this._importIndexWorkerPromise.catch(() => {});
            }
            this._referenceTableFieldChunkCount = 0;
            this._compactLookupIndexChunkCount = 0;
            this._lastEndImportSessionMetrics = null;
            this._exactLookupRoute = null;
            this._exactLookupRouteAbandoned = false;
            await this._clearPrewarmedExactLookupRoute();
            this._deferIndexBuild = true;
            this._indexDirty = true;
            this._reloadFromShardsAfterImport = false;
            this._importSessionDictionaryNames.clear();
            this._indexByDictionary.clear();
            this._queuedWriteBudgetBytes = this._computeQueuedWriteBudgetBytes();
            this._writeCoalesceTargetBytes = this._computeWriteCoalesceTargetBytes();
            this._writeDrainMetrics = this._createEmptyWriteDrainMetrics();
            this._lookupIndexWriteMetrics = this._createEmptyLookupIndexWriteMetrics();
            for (const state of this._shardStateByFileName.values()) {
                state.pendingWriteBytes = 0;
                state.pendingWriteChunks = [];
                state.queuedWriteBytes = 0;
                state.queuedWritePromise = null;
                state.queuedWriteError = null;
                state.queuedWriteChunks = [];
                state.importWriteStarted = false;
                state.initialFileLength = state.fileLength;
                state.pendingLookupIndexChunks = [];
                state.pendingLookupIndexChunkCount = 0;
                state.pendingLookupIndexBytes = 0;
                state.pendingLookupIndexRecordCount = 0;
                state.lookupIndexFileHandle = null;
                state.lookupIndexWritable = null;
                state.lookupIndexChunkCount = 0;
                state.lookupIndexRecordCount = 0;
                state.lookupIndexQueuedBytes = 0;
                state.lookupIndexMaxQueuedBytes = 0;
                state.lookupIndexWritePromise = null;
                state.lookupIndexWriteError = null;
            }
        }, true);
    }

    /**
     * @returns {Promise<import('dictionary-import-journal').TermRecordCheckpoint>}
     */
    async createImportCheckpoint() {
        await this._closeAllWritables();
        // Retired files cannot become part of a later import's committed
        // checkpoint or be rediscovered under its reused dictionary title.
        // Retry before journal ownership, when deleting orphan bytes cannot
        // invalidate an accepted rollback target.
        for (const dictionaryName of this._pendingDictionaryDeletionNames) {
            await this.deleteByDictionary(dictionaryName);
        }
        if (this._recordsDirectoryHandle === null) { return {shards: []}; }
        const shards = [];
        for (const fileName of await this._listTermRecordStorageFileNames()) {
            const fileHandle = await this._recordsDirectoryHandle.getFileHandle(fileName);
            shards.push({fileName, fileLength: (await fileHandle.getFile()).size});
        }
        return {shards};
    }

    /**
     * @param {import('dictionary-import-journal').TermRecordCheckpoint} checkpoint
     * @returns {Promise<void>}
     */
    async rollbackImportSession(checkpoint) {
        await this._runExclusiveStorageMutation(
            async () => await this._rollbackImportSession(checkpoint),
            true,
        );
    }

    /**
     * @param {import('dictionary-import-journal').TermRecordCheckpoint} checkpoint
     * @returns {Promise<void>}
     */
    async _rollbackImportSession(checkpoint) {
        if (
            typeof checkpoint !== 'object' ||
            checkpoint === null ||
            !Array.isArray(checkpoint.shards)
        ) {
            throw new TypeError('Invalid term-record import checkpoint');
        }
        /** @type {Map<string, number>} */
        const checkpointByName = new Map();
        for (const shard of checkpoint.shards) {
            if (
                typeof shard !== 'object' ||
                shard === null ||
                typeof shard.fileName !== 'string' ||
                !this._isCanonicalTermRecordStorageFileName(shard.fileName) ||
                !Number.isSafeInteger(shard.fileLength) ||
                shard.fileLength < 0 ||
                checkpointByName.has(shard.fileName)
            ) {
                throw new TypeError('Invalid term-record import checkpoint shard');
            }
            checkpointByName.set(shard.fileName, shard.fileLength);
        }
        // Validate the complete restoration target before abandoning writes. A
        // corrupt journal must not mutate the active store before it is rejected.
        await this._abandonImportWritesForRollback();
        // Startup recovery precedes normal preparation: an unpublished shard
        // must not have to pass ordinary lookup loading first.
        await this._ensureRecordsDirectoryHandle();
        if (this._recordsDirectoryHandle === null) { return; }
        /** @type {Error[]} */
        const errors = [];
        // Truncation can extend a short file with zeroes. Confirm every
        // committed checkpoint prefix exists before deleting or truncating any
        // term-record storage file.
        for (const [fileName, fileLength] of checkpointByName) {
            try {
                const fileHandle = await this._recordsDirectoryHandle.getFileHandle(fileName);
                if ((await fileHandle.getFile()).size < fileLength) {
                    throw new Error(`Cannot restore missing term-record bytes for ${fileName}`);
                }
            } catch (error) {
                errors.push(error instanceof Error ? error : new Error(String(error)));
            }
        }
        if (errors.length > 0) {
            throw new AggregateError(errors, 'Failed to roll back term-record import storage');
        }
        /** @type {string[]} */
        let currentFileNames = [];
        try {
            currentFileNames = await this._listTermRecordStorageFileNames();
        } catch (error) {
            errors.push(error instanceof Error ? error : new Error(String(error)));
        }
        for (const fileName of currentFileNames) {
            try {
                const fileLength = checkpointByName.get(fileName);
                if (typeof fileLength === 'undefined') {
                    await this._recordsDirectoryHandle.removeEntry(fileName);
                    continue;
                }
                const fileHandle = await this._recordsDirectoryHandle.getFileHandle(fileName);
                const writable = await fileHandle.createWritable({keepExistingData: true});
                try {
                    await writable.truncate(fileLength);
                } finally {
                    await writable.close();
                }
            } catch (error) {
                errors.push(error instanceof Error ? error : new Error(String(error)));
            }
        }
        for (const {fileName, fileLength} of checkpoint.shards) {
            try {
                const fileHandle = await this._recordsDirectoryHandle.getFileHandle(fileName);
                if ((await fileHandle.getFile()).size !== fileLength) {
                    throw new Error(`Cannot restore missing term-record bytes for ${fileName}`);
                }
            } catch (error) {
                errors.push(error instanceof Error ? error : new Error(String(error)));
            }
        }
        try {
            await this._prepare();
        } catch (error) {
            errors.push(error instanceof Error ? error : new Error(String(error)));
        }
        if (errors.length > 0) {
            throw new AggregateError(errors, 'Failed to roll back term-record import storage');
        }
    }

    /**
     * Stops import writes without flushing data which is about to be discarded.
     * @returns {Promise<void>}
     */
    async _abandonImportWritesForRollback() {
        this._importSessionActive = false;
        this._experimentalReferenceTableFields = false;
        this._referenceTableFieldChunkCount = 0;
        this._compactLookupIndexChunkCount = 0;
        this._lastEndImportSessionMetrics = null;
        this._rawTermBankSourceBytes = null;
        this._deferIndexBuild = false;
        this._indexDirty = false;
        this._preinternedCompactionRemap = new Uint32Array(0);
        this._importSessionDictionaryNames.clear();
        const states = [...this._shardStateByFileName.values()];
        const queuedWrites = [];
        for (const state of states) {
            state.pendingWriteBytes = 0;
            state.pendingWriteChunks = [];
            state.queuedWriteBytes = 0;
            state.queuedWriteChunks = [];
            state.pendingLookupIndexChunks = [];
            state.pendingLookupIndexChunkCount = 0;
            state.pendingLookupIndexBytes = 0;
            state.pendingLookupIndexRecordCount = 0;
            if (state.fileHandlePromise !== null) {
                queuedWrites.push(state.fileHandlePromise);
            }
            if (state.freshSyncAccessPromise !== null) {
                queuedWrites.push(this._releasePreopenedFreshSyncAccess(state));
            }
            if (state.freshHeaderFlushPromise !== null && typeof state.freshHeaderFlushPromise !== 'undefined') {
                queuedWrites.push(state.freshHeaderFlushPromise.catch(() => {}));
            }
            if (state.queuedWritePromise !== null) {
                queuedWrites.push(state.queuedWritePromise);
            }
            if (state.lookupIndexWritePromise !== null) {
                queuedWrites.push(state.lookupIndexWritePromise);
            }
        }
        const settledWrites = await Promise.allSettled(queuedWrites);
        const abandonedWriteErrors = settledWrites
            .filter((result) => result.status === 'rejected')
            .map((result) => (
                result.reason instanceof Error ?
                    result.reason.message :
                    String(result.reason)
            ));
        if (abandonedWriteErrors.length > 0) {
            reportDiagnostics('term-record-store-rollback-abandoned-write-errors', {
                errors: abandonedWriteErrors,
            });
        }
        for (const state of states) {
            state.queuedWritePromise = null;
            state.queuedWriteError = null;
            state.lookupIndexWritePromise = null;
            state.lookupIndexWriteError = null;
            state.lookupIndexQueuedBytes = 0;
            const writable = state.writable;
            state.writable = null;
            if (writable !== null) {
                try {
                    const abort = /** @type {unknown} */ (Reflect.get(writable, 'abort'));
                    const closePromise = typeof abort === 'function' ?
                        /** @type {() => Promise<void>} */ (abort).call(writable) :
                        writable.close();
                    await closePromise;
                } catch (_) {
                    // Restoration below uses fresh handles and verifies every checkpoint file.
                }
            }
            const lookupIndexWritable = state.lookupIndexWritable;
            state.lookupIndexWritable = null;
            state.lookupIndexFileHandle = null;
            state.lookupIndexChunkCount = 0;
            state.lookupIndexRecordCount = 0;
            if (lookupIndexWritable === null) { continue; }
            try {
                const abort = /** @type {unknown} */ (Reflect.get(lookupIndexWritable, 'abort'));
                const closePromise = typeof abort === 'function' ?
                    /** @type {() => Promise<void>} */ (abort).call(lookupIndexWritable) :
                    lookupIndexWritable.close();
                await closePromise;
            } catch (_) {
                // Checkpoint restoration validates the committed sidecar bytes below.
            }
        }
        await this._retireImportIndexWorker();
        this._invalidateAllPersistentLookupState();
    }

    /**
     * @returns {Promise<void>}
     */
    async endImportSession() {
        try {
            await this._endImportSession();
        } finally {
            this._experimentalReferenceTableFields = false;
            this._preinternedCompactionRemap = new Uint32Array(0);
            this._rawTermBankSourceBytes = null;
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async _endImportSession() {
        if (!this._importSessionActive && !this._hasPendingShardWrites()) {
            return;
        }
        const tStart = safePerformance.now();
        const flushPendingWritesMs = 0;
        const awaitQueuedWritesMs = 0;
        let closeWritableMs = 0;
        const tCloseWritableStart = safePerformance.now();
        await this._closeAllWritables();
        for (const dictionaryName of this._importSessionDictionaryNames) {
            this._setDictionaryHealth(dictionaryName, 'available');
        }
        this._importSessionDictionaryNames.clear();
        this._importSessionActive = false;
        closeWritableMs = safePerformance.now() - tCloseWritableStart;
        this._deferIndexBuild = false;
        this._lastEndImportSessionMetrics = {
            referenceTableFieldChunkCount: this._referenceTableFieldChunkCount,
            compactLookupIndexChunkCount: this._compactLookupIndexChunkCount,
            flushPendingWritesMs,
            awaitQueuedWritesMs,
            closeWritableMs,
            totalMs: safePerformance.now() - tStart,
            ...this._writeDrainMetrics,
            lookupIndexWriteCallCount: this._lookupIndexWriteMetrics.writeCallCount,
            lookupIndexWriteBytes: this._lookupIndexWriteMetrics.writeBytes,
            lookupIndexAwaitMs: this._lookupIndexWriteMetrics.awaitMs,
            lookupIndexMaxQueuedBytes: this._lookupIndexWriteMetrics.maxQueuedBytes,
            lookupIndexWorkerFileCount: this._lookupIndexWriteMetrics.workerFileCount,
        };
        if (this._reloadFromShardsAfterImport) {
            this._indexByDictionary.clear();
            this._indexDirty = false;
            return;
        }
        if (this._indexDirty) {
            this._indexByDictionary.clear();
            this._indexDirty = false;
        }
    }

    /**
     * @returns {TermRecordEndImportSessionMetrics|null}
     */
    getLastEndImportSessionMetrics() {
        return this._lastEndImportSessionMetrics;
    }

    /** @param {import('dictionary-importer').ImportExperiments} [options] */
    setImportExperiments(options = {}) {
        this._experimentalReferenceTableFields = options.experimentalReferenceTableFields === true;
    }

    /**
     * @param {number|null} value
     */
    setExpectedImportBytes(value) {
        this._expectedImportBytes = (typeof value === 'number' && Number.isFinite(value) && value > 0) ?
            Math.max(1, Math.trunc(value)) :
            null;
        this._writeCoalesceTargetBytes = this._computeWriteCoalesceTargetBytes();
        this._writeDrainMetrics = this._createEmptyWriteDrainMetrics();
    }

    /**
     * Source work controls worker eligibility independently of output-size
     * estimates used to coalesce record writes. Invalid hints disable it.
     * @param {number|null} value
     */
    setRawTermBankSourceBytes(value) {
        this._rawTermBankSourceBytes = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
    }

    /**
     * @returns {Promise<void>}
     */
    async reset() {
        // A reset must join cancelled repair writers before removing their
        // containers, including a close or abort which is still settling.
        await this._runExclusiveStorageMutation(async () => await this._reset(), true);
    }

    /**
     * @returns {Promise<void>}
     */
    async _reset() {
        await this._abandonImportWritesForRollback();
        await this._ensureRecordsDirectoryHandle();
        /** @type {Error[]} */
        const resetErrors = [];
        if (this._recordsDirectoryHandle !== null) {
            const shardFileNames = await this._listTermRecordStorageFileNames();
            for (const fileName of shardFileNames) {
                try {
                    await this._removeStorageFileOrTruncate(fileName, false);
                } catch (error) {
                    resetErrors.push(toError(error));
                }
            }
        }

        // Reset runtime ownership even when persistent cleanup fails. Some files
        // may already have been removed/truncated, so retaining materialized
        // records would expose state which no longer matches persistence.
        this._recordsById.clear();
        this._recordIdsByDictionary.clear();
        this._recordIdStaleDictionaryNames.clear();
        this._indexByDictionary.clear();
        this._nextId = 1;
        this._nextIdMayNeedShardScan = false;
        this._deferIndexBuild = false;
        this._indexDirty = false;
        this._shardStateByFileName.clear();
        this._invalidShardFileNames = [];
        this._activeAppendShardStateByKey.clear();
        this._invalidateAllPersistentLookupState();
        this._dictionaryHealthByName.clear();
        this._importSessionActive = false;
        this._importSessionDictionaryNames.clear();
        this._preinternedCompactionRemap = new Uint32Array(0);
        this._loadedDictionaryNames.clear();
        this._allShardContentsLoaded = false;

        if (resetErrors.length > 0) {
            throw new AggregateError(resetErrors, 'Failed to reset term-record storage');
        }
        this._pendingDictionaryDeletionNames.clear();
    }

    /**
     * @returns {number}
     */
    get size() {
        let count = this._recordsById.size;
        for (const dictionaryName of this._persistentIndexLoadedDictionaryNames) {
            const chunks = this._persistentRecordChunksByDictionary.get(dictionaryName);
            if (typeof chunks === 'undefined') { continue; }
            let persistentCount = 0;
            for (const chunk of chunks) { persistentCount += chunk.count; }
            const materializedCount = this._getLiveRecordIdsForDictionary(dictionaryName)?.length ?? 0;
            count += Math.max(0, persistentCount - materializedCount);
        }
        return count;
    }

    /**
     * @returns {boolean}
     */
    isEmpty() {
        return this.size === 0;
    }

    /**
     * @param {{dictionary: string, expression: string, reading: string, expressionBytes?: Uint8Array, readingBytes?: Uint8Array, expressionReverse: string|null, readingReverse: string|null, entryContentOffset: number, entryContentLength: number, entryContentDictName: string|null, score: number, sequence: number|null}[]} records
     * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null} [preinternedPlan]
     * @returns {Promise<void>}
     */
    async appendBatch(records, preinternedPlan = null) {
        if (records.length === 0) { return; }
        for (const row of records) {
            this._assertShardAcceptsAppend(row.dictionary, row.entryContentDictName ?? 'raw');
        }
        await this._ensureNextIdReadyForAppend(records.length);
        /** @type {Map<string, TermRecord[]>} */
        const recordsByShard = new Map();
        for (const row of records) {
            const id = this._nextId++;
            const record = {
                id,
                dictionary: row.dictionary,
                expression: row.expression,
                reading: row.reading,
                expressionBytes: row.expressionBytes instanceof Uint8Array ? row.expressionBytes : void 0,
                readingBytes: row.readingBytes instanceof Uint8Array ? row.readingBytes : void 0,
                expressionReverse: row.expressionReverse,
                readingReverse: row.readingReverse,
                entryContentOffset: row.entryContentOffset,
                entryContentLength: row.entryContentLength,
                entryContentDictName: row.entryContentDictName ?? 'raw',
                score: row.score,
                sequence: row.sequence,
            };
            this._cacheAppendedRecord(record);
            this._setDictionaryHealth(record.dictionary, 'available');
            const shardFileName = this._getShardFileName(record.dictionary, record.entryContentDictName);
            const shardRecords = recordsByShard.get(shardFileName);
            if (typeof shardRecords === 'undefined') {
                recordsByShard.set(shardFileName, [record]);
            } else {
                shardRecords.push(record);
            }
            if (!this._deferIndexBuild) {
                const existingIndex = this._indexByDictionary.get(record.dictionary);
                if (typeof existingIndex !== 'undefined') {
                    this._addRecordToDictionaryIndex(existingIndex, record);
                }
            }
        }
        if (this._deferIndexBuild) {
            this._indexDirty = true;
        }
        for (const dictionaryRecords of recordsByShard.values()) {
            const firstRecord = dictionaryRecords[0];
            const state = await this._getOrCreateShardState(firstRecord.dictionary, firstRecord.entryContentDictName);
            if (state === null) { continue; }
            await this._encodeAndAppendChunkRunsForState(state, dictionaryRecords, preinternedPlan);
        }
    }

    /**
     * Fast-path append for SQL row arrays from dictionary-database bulk term insert.
     * @param {unknown[][]} rows
     * @param {number} start
     * @param {number} count
     * @returns {Promise<void>}
     */
    async appendBatchFromTermRows(rows, start, count) {
        if (count <= 0) { return; }
        let previousDictionary = '';
        let previousContentDictName = '';
        for (let i = start, ii = start + count; i < ii; ++i) {
            const row = /** @type {[string, string, string, (string|null), (string|null), unknown, number, number, (string|null), unknown, unknown, unknown, number, unknown, (number|null)]} */ (rows[i]);
            const dictionary = row[0];
            const contentDictName = row[8] ?? 'raw';
            if (i === start || dictionary !== previousDictionary || contentDictName !== previousContentDictName) {
                this._assertShardAcceptsAppend(dictionary, contentDictName);
                previousDictionary = dictionary;
                previousContentDictName = contentDictName;
            }
        }
        await this._ensureNextIdReadyForAppend(count);
        /** @type {Map<string, TermRecord[]>|null} */
        let recordsByShard = null;
        /** @type {TermRecord[]} */
        const singleDictionaryRecords = [];
        let singleDictionaryName = '';
        let singleContentDictName = 'raw';
        for (let i = start, ii = start + count; i < ii; ++i) {
            const row = /** @type {[string, string, string, (string|null), (string|null), unknown, number, number, (string|null), unknown, unknown, unknown, number, unknown, (number|null)]} */ (rows[i]);
            const id = this._nextId++;
            const dictionary = row[0];
            /** @type {TermRecord} */
            const record = {
                id,
                dictionary,
                expression: row[1],
                reading: row[2],
                expressionReverse: row[3],
                readingReverse: row[4],
                entryContentOffset: row[6],
                entryContentLength: row[7],
                entryContentDictName: row[8] ?? 'raw',
                score: row[12],
                sequence: row[14],
            };
            this._cacheAppendedRecord(record);
            if (i === start) {
                singleDictionaryName = dictionary;
                singleContentDictName = record.entryContentDictName;
            }
            if (recordsByShard === null) {
                if (dictionary === singleDictionaryName && record.entryContentDictName === singleContentDictName) {
                    singleDictionaryRecords.push(record);
                } else {
                    recordsByShard = new Map();
                    recordsByShard.set(this._getShardFileName(singleDictionaryName, singleContentDictName), singleDictionaryRecords);
                    recordsByShard.set(this._getShardFileName(dictionary, record.entryContentDictName), [record]);
                }
            } else {
                const shardFileName = this._getShardFileName(dictionary, record.entryContentDictName);
                let dictionaryRecords = recordsByShard.get(shardFileName);
                if (typeof dictionaryRecords === 'undefined') {
                    dictionaryRecords = [];
                    recordsByShard.set(shardFileName, dictionaryRecords);
                }
                dictionaryRecords.push(record);
            }
            if (!this._deferIndexBuild) {
                const existingIndex = this._indexByDictionary.get(dictionary);
                if (typeof existingIndex !== 'undefined') {
                    this._addRecordToDictionaryIndex(existingIndex, record);
                }
            }
        }
        if (this._deferIndexBuild) {
            this._indexDirty = true;
        }
        if (recordsByShard === null) {
            const state = await this._getOrCreateShardState(singleDictionaryName, singleContentDictName);
            if (state !== null) {
                await this._encodeAndAppendChunkRunsForState(state, singleDictionaryRecords);
            }
            return;
        }
        for (const dictionaryRecords of recordsByShard.values()) {
            const firstRecord = dictionaryRecords[0];
            const state = await this._getOrCreateShardState(firstRecord.dictionary, firstRecord.entryContentDictName);
            if (state === null) { continue; }
            await this._encodeAndAppendChunkRunsForState(state, dictionaryRecords);
        }
    }

    /**
     * Fast-path append for importer DatabaseTermEntry arrays paired with resolved content refs.
     * @param {unknown[]} rows
     * @param {number} start
     * @param {number} count
     * @param {number[]|Uint32Array|Float64Array} contentOffsets
     * @param {number[]|Uint32Array} contentLengths
     * @param {(string|null)[]} contentDictNames
     * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null} [preinternedPlan]
     * @returns {Promise<{buildRecordsMs: number, encodeMs: number, appendWriteMs: number}>}
     */
    async appendBatchFromResolvedImportTermEntries(rows, start, count, contentOffsets, contentLengths, contentDictNames, preinternedPlan = null) {
        if (count <= 0) { return {buildRecordsMs: 0, encodeMs: 0, appendWriteMs: 0}; }
        if (contentOffsets.length < (start + count) || contentLengths.length < (start + count) || contentDictNames.length < (start + count)) {
            throw new Error('appendBatchFromResolvedImportTermEntries content refs length is smaller than row count');
        }
        let previousDictionary = '';
        let previousContentDictName = '';
        for (let i = start, ii = start + count; i < ii; ++i) {
            const row = /** @type {{dictionary: string}} */ (rows[i]);
            const dictionary = row.dictionary;
            const contentDictName = contentDictNames[i] ?? 'raw';
            if (i === start || dictionary !== previousDictionary || contentDictName !== previousContentDictName) {
                this._assertShardAcceptsAppend(dictionary, contentDictName);
                previousDictionary = dictionary;
                previousContentDictName = contentDictName;
            }
        }
        await this._ensureNextIdReadyForAppend(count);
        const tBuildStart = safePerformance.now();
        let buildRecordsMs = 0;
        let encodeMs = 0;
        let appendWriteMs = 0;
        /** @type {Map<string, {records: TermRecord[], indexes: number[]}>|null} */
        let recordsByShard = null;
        /** @type {TermRecord[]} */
        const singleDictionaryRecords = new Array(count);
        let singleDictionaryRecordCount = 0;
        let singleDictionaryName = '';
        let singleContentDictName = 'raw';
        for (let i = start, ii = start + count; i < ii; ++i) {
            const row = /** @type {{dictionary: string, expression: string, reading: string, readingEqualsExpression?: boolean, expressionBytes?: Uint8Array, readingBytes?: Uint8Array, expressionReverse?: string, readingReverse?: string, score: number, sequence?: number}} */ (rows[i]);
            const id = this._nextId++;
            const dictionary = row.dictionary;
            const readingEqualsExpression = row.readingEqualsExpression ?? (row.reading === row.expression);
            const useLazyArtifactStrings = preinternedPlan !== null;
            /** @type {TermRecord} */
            const record = {
                id,
                dictionary,
                expression: useLazyArtifactStrings ? '' : row.expression,
                reading: useLazyArtifactStrings ? '' : row.reading,
                readingEqualsExpression,
                expressionBytes: row.expressionBytes instanceof Uint8Array ? row.expressionBytes : void 0,
                readingBytes: !readingEqualsExpression && row.readingBytes instanceof Uint8Array ? row.readingBytes : void 0,
                expressionReverse: row.expressionReverse ?? null,
                readingReverse: row.readingReverse ?? null,
                entryContentOffset: contentOffsets[i],
                entryContentLength: contentLengths[i],
                entryContentDictName: contentDictNames[i] ?? 'raw',
                score: row.score,
                sequence: typeof row.sequence === 'number' ? row.sequence : null,
            };
            this._cacheAppendedRecord(record);
            if (i === start) {
                singleDictionaryName = dictionary;
                singleContentDictName = record.entryContentDictName;
            }
            if (recordsByShard === null) {
                if (dictionary === singleDictionaryName && record.entryContentDictName === singleContentDictName) {
                    singleDictionaryRecords[singleDictionaryRecordCount++] = record;
                } else {
                    recordsByShard = new Map();
                    recordsByShard.set(
                        this._getShardFileName(singleDictionaryName, singleContentDictName),
                        {
                            records: singleDictionaryRecords.slice(0, singleDictionaryRecordCount),
                            indexes: Array.from({length: singleDictionaryRecordCount}, (_, index) => index),
                        },
                    );
                    recordsByShard.set(this._getShardFileName(dictionary, record.entryContentDictName), {records: [record], indexes: [i - start]});
                }
            } else {
                const shardFileName = this._getShardFileName(dictionary, record.entryContentDictName);
                let shardRecords = recordsByShard.get(shardFileName);
                if (typeof shardRecords === 'undefined') {
                    shardRecords = {records: [], indexes: []};
                    recordsByShard.set(shardFileName, shardRecords);
                }
                shardRecords.records.push(record);
                shardRecords.indexes.push(i - start);
            }
            if (!this._deferIndexBuild) {
                const existingIndex = this._indexByDictionary.get(dictionary);
                if (typeof existingIndex !== 'undefined') {
                    this._addRecordToDictionaryIndex(existingIndex, record);
                }
            }
        }
        if (this._deferIndexBuild) {
            this._indexDirty = true;
        }
        buildRecordsMs = safePerformance.now() - tBuildStart;
        if (recordsByShard === null) {
            const state = await this._getOrCreateShardState(singleDictionaryName, singleContentDictName);
            if (state !== null) {
                const metrics = await this._encodeAndAppendChunkRunsForState(state, singleDictionaryRecords, preinternedPlan);
                encodeMs += metrics.encodeMs;
                appendWriteMs += metrics.appendWriteMs;
            }
            return {buildRecordsMs, encodeMs, appendWriteMs};
        }
        for (const {records: dictionaryRecords, indexes} of recordsByShard.values()) {
            const firstRecord = dictionaryRecords[0];
            const state = await this._getOrCreateShardState(firstRecord.dictionary, firstRecord.entryContentDictName);
            if (state === null) { continue; }
            const metrics = await this._encodeAndAppendChunkRunsForState(state, dictionaryRecords, preinternedPlan, indexes);
            encodeMs += metrics.encodeMs;
            appendWriteMs += metrics.appendWriteMs;
        }
        return {buildRecordsMs, encodeMs, appendWriteMs};
    }

    /**
     * Fast-path append for importer DatabaseTermEntry arrays paired with content spans.
     * @param {unknown[]} rows
     * @param {number} start
     * @param {number} count
     * @param {{offset: number, length: number}[]} spans
     * @returns {Promise<void>}
     */
    async appendBatchFromImportTermEntries(rows, start, count, spans) {
        if (count <= 0) { return; }
        if (spans.length < count) {
            throw new Error('appendBatchFromImportTermEntries spans length is smaller than row count');
        }
        let previousDictionary = '';
        for (let i = 0; i < count; ++i) {
            const dictionary = /** @type {{dictionary: string}} */ (rows[start + i]).dictionary;
            if (i === 0 || dictionary !== previousDictionary) {
                this._assertShardAcceptsAppend(dictionary, 'raw');
                previousDictionary = dictionary;
            }
        }
        await this._ensureNextIdReadyForAppend(count);
        /** @type {Map<string, TermRecord[]>|null} */
        let recordsByShard = null;
        /** @type {TermRecord[]} */
        const singleDictionaryRecords = [];
        let singleDictionaryName = '';
        let singleContentDictName = 'raw';
        for (let i = 0; i < count; ++i) {
            const row = /** @type {{dictionary: string, expression: string, reading: string, expressionBytes?: Uint8Array, readingBytes?: Uint8Array, expressionReverse?: string, readingReverse?: string, score: number, sequence?: number}} */ (rows[start + i]);
            const span = spans[i];
            const id = this._nextId++;
            const dictionary = row.dictionary;
            /** @type {TermRecord} */
            const record = {
                id,
                dictionary,
                expression: row.expression,
                reading: row.reading,
                expressionBytes: row.expressionBytes instanceof Uint8Array ? row.expressionBytes : void 0,
                readingBytes: row.readingBytes instanceof Uint8Array ? row.readingBytes : void 0,
                expressionReverse: row.expressionReverse ?? null,
                readingReverse: row.readingReverse ?? null,
                entryContentOffset: span.offset,
                entryContentLength: span.length,
                entryContentDictName: 'raw',
                score: row.score,
                sequence: typeof row.sequence === 'number' ? row.sequence : null,
            };
            this._cacheAppendedRecord(record);
            if (i === 0) {
                singleDictionaryName = dictionary;
                singleContentDictName = record.entryContentDictName;
            }
            if (recordsByShard === null) {
                if (dictionary === singleDictionaryName && record.entryContentDictName === singleContentDictName) {
                    singleDictionaryRecords.push(record);
                } else {
                    recordsByShard = new Map();
                    recordsByShard.set(this._getShardFileName(singleDictionaryName, singleContentDictName), singleDictionaryRecords);
                    recordsByShard.set(this._getShardFileName(dictionary, record.entryContentDictName), [record]);
                }
            } else {
                const shardFileName = this._getShardFileName(dictionary, record.entryContentDictName);
                let dictionaryRecords = recordsByShard.get(shardFileName);
                if (typeof dictionaryRecords === 'undefined') {
                    dictionaryRecords = [];
                    recordsByShard.set(shardFileName, dictionaryRecords);
                }
                dictionaryRecords.push(record);
            }
            if (!this._deferIndexBuild) {
                const existingIndex = this._indexByDictionary.get(dictionary);
                if (typeof existingIndex !== 'undefined') {
                    this._addRecordToDictionaryIndex(existingIndex, record);
                }
            }
        }
        if (this._deferIndexBuild) {
            this._indexDirty = true;
        }
        if (recordsByShard === null) {
            const state = await this._getOrCreateShardState(singleDictionaryName, singleContentDictName);
            if (state !== null) {
                await this._encodeAndAppendChunkRunsForState(state, singleDictionaryRecords);
            }
            return;
        }
        for (const dictionaryRecords of recordsByShard.values()) {
            const firstRecord = dictionaryRecords[0];
            const state = await this._getOrCreateShardState(firstRecord.dictionary, firstRecord.entryContentDictName);
            if (state === null) { continue; }
            await this._encodeAndAppendChunkRunsForState(state, dictionaryRecords);
        }
    }

    /**
     * Fast-path append for importer DatabaseTermEntry arrays paired with raw content offset/length arrays.
     * @param {unknown[]} rows
     * @param {number} start
     * @param {number} count
     * @param {number[]} contentOffsets
     * @param {number[]} contentLengths
     * @param {string|(string|null)[]} [contentDictNames='raw']
     * @returns {Promise<{buildRecordsMs: number, encodeMs: number, appendWriteMs: number}>}
     */
    async appendBatchFromImportTermEntriesResolvedContent(rows, start, count, contentOffsets, contentLengths, contentDictNames = 'raw') {
        if (count <= 0) { return {buildRecordsMs: 0, encodeMs: 0, appendWriteMs: 0}; }
        if (
            contentOffsets.length < count ||
            contentLengths.length < count ||
            (Array.isArray(contentDictNames) && contentDictNames.length < count)
        ) {
            throw new Error('appendBatchFromImportTermEntriesResolvedContent content arrays are smaller than row count');
        }
        const uniformContentDictName = Array.isArray(contentDictNames) ? null : (contentDictNames ?? 'raw');
        let previousDictionary = '';
        let previousContentDictName = '';
        for (let i = 0; i < count; ++i) {
            const dictionary = /** @type {{dictionary: string}} */ (rows[start + i]).dictionary;
            const contentDictName = uniformContentDictName ?? (contentDictNames[i] ?? 'raw');
            if (i === 0 || dictionary !== previousDictionary || contentDictName !== previousContentDictName) {
                this._assertShardAcceptsAppend(dictionary, contentDictName);
                previousDictionary = dictionary;
                previousContentDictName = contentDictName;
            }
        }
        await this._ensureNextIdReadyForAppend(count);
        const tBuildStart = safePerformance.now();
        let buildRecordsMs = 0;
        let encodeMs = 0;
        let appendWriteMs = 0;
        /** @type {Map<string, {records: TermRecord[], indexes: number[]}>|null} */
        let recordsByShard = null;
        /** @type {TermRecord[]} */
        const singleDictionaryRecords = new Array(count);
        let singleDictionaryRecordCount = 0;
        let firstDictionaryName = '';
        let firstContentDictName = 'raw';
        for (let i = 0; i < count; ++i) {
            const row = /** @type {{dictionary: string, expression: string, reading: string, readingEqualsExpression?: boolean, expressionBytes?: Uint8Array, readingBytes?: Uint8Array, expressionReverse?: string, readingReverse?: string, score: number, sequence?: number}} */ (rows[start + i]);
            const id = this._nextId++;
            const dictionary = row.dictionary;
            const entryContentDictName = uniformContentDictName ?? (contentDictNames[i] ?? 'raw');
            /** @type {TermRecord} */
            const record = {
                id,
                dictionary,
                expression: row.expression,
                reading: row.reading,
                readingEqualsExpression: row.readingEqualsExpression === true,
                expressionBytes: row.expressionBytes instanceof Uint8Array ? row.expressionBytes : void 0,
                readingBytes: row.readingBytes instanceof Uint8Array ? row.readingBytes : void 0,
                expressionReverse: row.expressionReverse ?? null,
                readingReverse: row.readingReverse ?? null,
                entryContentOffset: contentOffsets[i],
                entryContentLength: contentLengths[i],
                entryContentDictName,
                score: row.score,
                sequence: typeof row.sequence === 'number' ? row.sequence : null,
            };
            this._cacheAppendedRecord(record);
            if (i === 0) {
                firstDictionaryName = dictionary;
                firstContentDictName = entryContentDictName;
            }
            if (recordsByShard === null) {
                if (dictionary === firstDictionaryName && entryContentDictName === firstContentDictName) {
                    singleDictionaryRecords[singleDictionaryRecordCount++] = record;
                } else {
                    recordsByShard = new Map();
                    recordsByShard.set(
                        this._getShardFileName(firstDictionaryName, firstContentDictName),
                        {
                            records: singleDictionaryRecords.slice(0, singleDictionaryRecordCount),
                            indexes: Array.from({length: singleDictionaryRecordCount}, (_value, index) => index),
                        },
                    );
                    recordsByShard.set(
                        this._getShardFileName(dictionary, entryContentDictName),
                        {records: [record], indexes: [i]},
                    );
                }
            } else {
                const shardFileName = this._getShardFileName(dictionary, entryContentDictName);
                let shardRecords = recordsByShard.get(shardFileName);
                if (typeof shardRecords === 'undefined') {
                    shardRecords = {records: [], indexes: []};
                    recordsByShard.set(shardFileName, shardRecords);
                }
                shardRecords.records.push(record);
                shardRecords.indexes.push(i);
            }
            if (!this._deferIndexBuild) {
                const existingIndex = this._indexByDictionary.get(dictionary);
                if (typeof existingIndex !== 'undefined') {
                    this._addRecordToDictionaryIndex(existingIndex, record);
                }
            }
        }
        if (this._deferIndexBuild) {
            this._indexDirty = true;
        }
        buildRecordsMs = safePerformance.now() - tBuildStart;
        const preinternedPlan = (
            start === 0 &&
            count === rows.length &&
            rows !== null &&
            typeof rows === 'object'
        ) ?
            getTermRecordPreinternedPlan(rows) :
            null;
        if (recordsByShard === null) {
            const state = await this._getOrCreateShardState(firstDictionaryName, firstContentDictName);
            if (state !== null) {
                const metrics = await this._encodeAndAppendChunkRunsForState(state, singleDictionaryRecords, preinternedPlan);
                encodeMs += metrics.encodeMs;
                appendWriteMs += metrics.appendWriteMs;
            }
            return {buildRecordsMs, encodeMs, appendWriteMs};
        }
        for (const {records: dictionaryRecords, indexes} of recordsByShard.values()) {
            const firstRecord = dictionaryRecords[0];
            const state = await this._getOrCreateShardState(firstRecord.dictionary, firstRecord.entryContentDictName);
            if (state === null) { continue; }
            const metrics = await this._encodeAndAppendChunkRunsForState(
                state,
                dictionaryRecords,
                preinternedPlan,
                indexes,
            );
            encodeMs += metrics.encodeMs;
            appendWriteMs += metrics.appendWriteMs;
        }
        return {buildRecordsMs, encodeMs, appendWriteMs};
    }

    /**
     * @param {{dictionary: string, rowCount: number, dictionaryTotalRows?: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: boolean[]|Uint8Array, scoreList: number[]|Int32Array|Float64Array, uniformScore?: number, sequenceList: (number|undefined)[]|Int32Array|Float64Array, fixedContentOffsetBase?: number, fixedContentLength?: number, resolvedContentReferences?: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}, precompressedRecordFields?: import('./term-record-packed-fields.js').PrecompressedPackedRecordFields, precompressedRecordFieldsBySegment?: Map<string, import('./term-record-packed-fields.js').PrecompressedPackedRecordFields>, termRecordPreinternedPlan?: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null, preparedLookupIndexes?: Map<string, import('./term-lookup-index-preparation.js').PreparedTermLookupIndex>}} chunk
     * @param {number[]|Uint32Array|Float64Array} contentOffsets
     * @param {number[]|Uint32Array} contentLengths
     * @param {string | (string|null)[]} contentDictNames
     * @returns {Promise<{buildRecordsMs: number, encodeMs: number, appendWriteMs: number, validationMs: number, recordFieldEncodeMs: number, lookupIndexEncodeMs: number}>}
     */
    async appendBatchFromArtifactChunkResolvedContent(chunk, contentOffsets, contentLengths, contentDictNames) {
        const count = chunk.rowCount;
        if (count <= 0) {
            return {
                buildRecordsMs: 0,
                encodeMs: 0,
                appendWriteMs: 0,
                validationMs: 0,
                recordFieldEncodeMs: 0,
                lookupIndexEncodeMs: 0,
            };
        }
        const fixedContentSpan = hasFixedContentSpan(chunk, count);
        const resolvedContentReferences = hasResolvedContentReferences(chunk, count);
        if (
            (!fixedContentSpan && !resolvedContentReferences && (contentOffsets.length < count || contentLengths.length < count)) ||
            (Array.isArray(contentDictNames) && contentDictNames.length < count)
        ) {
            throw new Error('appendBatchFromArtifactChunkResolvedContent content arrays are smaller than row count');
        }
        const uniformContentDictName = Array.isArray(contentDictNames) ? null : (contentDictNames ?? 'raw');
        if (uniformContentDictName !== null) {
            this._assertShardAcceptsAppend(chunk.dictionary, uniformContentDictName);
        } else {
            let previousContentDictName = '';
            for (let i = 0; i < count; ++i) {
                const contentDictName = contentDictNames[i] ?? 'raw';
                if (i === 0 || contentDictName !== previousContentDictName) {
                    this._assertShardAcceptsAppend(chunk.dictionary, contentDictName);
                    previousContentDictName = contentDictName;
                }
            }
        }
        await this._ensureNextIdReadyForAppend(count);
        const tBuildStart = safePerformance.now();
        const firstId = this._nextId;
        const firstContentDictName = uniformContentDictName ?? (contentDictNames[0] ?? 'raw');
        const preinternedPlan = chunk.termRecordPreinternedPlan ?? null;
        const skipRecordMaterialization = (
            this._importSessionActive &&
            this._recordsDirectoryHandle !== null &&
            (
                (chunk.dictionaryTotalRows ?? count) >= PERSISTED_ONLY_IMPORT_ROW_THRESHOLD ||
                (this._rawTermBankSourceBytes !== null && this._rawTermBankSourceBytes >= 128 * 1024 * 1024)
            )
        );
        /** @type {{plan: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan, readingEqualsExpressionList: Uint8Array, sequenceList: Int32Array|Float64Array}|null} */
        let materializedOmittedPlan = null;
        if (
            !skipRecordMaterialization &&
            (preinternedPlan === null || preinternedPlan.expressionIndexes.length < count) &&
            chunk.preparedLookupIndexes instanceof Map &&
            chunk.preparedLookupIndexes.size > 0
        ) {
            materializedOmittedPlan = await this._materializeOmittedPlanFromPreparedLookupIndexes(chunk.preparedLookupIndexes, count);
        }
        const effectivePlanForRecords = materializedOmittedPlan?.plan ?? preinternedPlan;
        const effectiveReadingEqualsForRecords = materializedOmittedPlan?.readingEqualsExpressionList ?? chunk.readingEqualsExpressionList;
        const effectiveSequenceForRecords = materializedOmittedPlan?.sequenceList ?? chunk.sequenceList;
        const stableStringLengths = effectivePlanForRecords?.stringLengths;
        const stableStringsBuffer = effectivePlanForRecords?.stringsBuffer;
        const stableExpressionIndexes = effectivePlanForRecords?.expressionIndexes;
        const stableReadingIndexes = effectivePlanForRecords?.readingIndexes;
        const stableStringOffsets = skipRecordMaterialization ?
            null :
            (
                effectivePlanForRecords?.stringOffsets instanceof Uint32Array ?
                    effectivePlanForRecords.stringOffsets :
                    reconstructTermStringOffsets(stableStringLengths, stableStringsBuffer?.byteLength ?? -1)
            );
        const hasStableStringSlices = (
            stableStringOffsets instanceof Uint32Array &&
            stableStringLengths instanceof Uint16Array &&
            stableStringsBuffer instanceof Uint8Array &&
            (stableExpressionIndexes instanceof Uint16Array || stableExpressionIndexes instanceof Uint32Array) &&
            isTermRecordReadingIndexArray(stableReadingIndexes) &&
            stableStringOffsets.length === stableStringLengths.length &&
            stableExpressionIndexes.length >= count &&
            stableReadingIndexes.length >= count
        );
        if (skipRecordMaterialization) {
            this._nextId += count;
            this._reloadFromShardsAfterImport = true;
            this._loadedDictionaryNames.delete(chunk.dictionary);
            this._allShardContentsLoaded = false;
        } else {
            this._recordsById.ensureCapacity(firstId + count - 1);
            const existingIndex = this._deferIndexBuild ? void 0 : this._indexByDictionary.get(chunk.dictionary);
            for (let i = 0; i < count; ++i) {
                const id = this._nextId++;
                const sequenceValue = effectiveSequenceForRecords[i];
                const entryContentDictName = uniformContentDictName ?? (contentDictNames[i] ?? 'raw');
                const expressionIndex = stableExpressionIndexes?.[i] ?? -1;
                const readingIndex = stableReadingIndexes?.[i] ?? -1;
                const hasStableExpression = hasStableStringSlices && expressionIndex >= 0 && expressionIndex < stableStringLengths.length;
                const hasStableReading = hasStableStringSlices && readingIndex >= 0 && readingIndex < stableStringLengths.length;
                const expressionOffset = hasStableExpression ? stableStringOffsets[expressionIndex] : 0;
                const readingOffset = hasStableReading ? stableStringOffsets[readingIndex] : 0;
                const expressionBytes = hasStableExpression ?
                    stableStringsBuffer.subarray(expressionOffset, expressionOffset + stableStringLengths[expressionIndex]) :
                    chunk.expressionBytesList[i];
                const readingBytes = hasStableReading ?
                    stableStringsBuffer.subarray(readingOffset, readingOffset + stableStringLengths[readingIndex]) :
                    chunk.readingBytesList[i];
                const readingEqualsExpression = effectiveReadingEqualsForRecords[i] === true || effectiveReadingEqualsForRecords[i] === 1;
                /** @type {TermRecord} */
                const record = {
                    id,
                    dictionary: chunk.dictionary,
                    readingEqualsExpression,
                    expressionBytes,
                    readingBytes: readingEqualsExpression ? void 0 : readingBytes,
                    entryContentOffset: getArtifactContentOffset(chunk, contentOffsets, i),
                    entryContentLength: getArtifactContentLength(chunk, contentLengths, i),
                    entryContentDictName,
                    score: chunk.uniformScore ?? chunk.scoreList[i] ?? 0,
                    sequence: typeof sequenceValue === 'number' && sequenceValue >= 0 ? sequenceValue : null,
                };
                this._cacheAppendedRecord(record);
                if (typeof existingIndex !== 'undefined') {
                    this._addRecordToDictionaryIndex(existingIndex, record);
                }
            }
            if (this._deferIndexBuild) {
                this._indexDirty = true;
            }
        }
        const buildRecordsMs = safePerformance.now() - tBuildStart;
        let encodeMs = 0;
        let appendWriteMs = 0;
        let validationMs = 0;
        let recordFieldEncodeMs = 0;
        let lookupIndexEncodeMs = 0;
        let singleContentDictName = true;
        if (uniformContentDictName === null) {
            for (let i = 1; i < count; ++i) {
                if ((contentDictNames[i] ?? 'raw') !== firstContentDictName) {
                    singleContentDictName = false;
                    break;
                }
            }
        }
        if (singleContentDictName) {
            const state = await this._getOrCreateShardState(chunk.dictionary, firstContentDictName);
            if (state === null) {
                return {buildRecordsMs, encodeMs, appendWriteMs, validationMs, recordFieldEncodeMs, lookupIndexEncodeMs};
            }
            const metrics = await this._encodeAndAppendArtifactChunkForState(
                state,
                chunk,
                firstId,
                contentOffsets,
                contentLengths,
                chunk.termRecordPreinternedPlan ?? null,
                firstContentDictName,
                chunk.preparedLookupIndexes ?? null,
            );
            encodeMs += metrics.encodeMs;
            appendWriteMs += metrics.appendWriteMs;
            validationMs += metrics.validationMs;
            recordFieldEncodeMs += metrics.recordFieldEncodeMs;
            lookupIndexEncodeMs += metrics.lookupIndexEncodeMs;
            return {buildRecordsMs, encodeMs, appendWriteMs, validationMs, recordFieldEncodeMs, lookupIndexEncodeMs};
        }
        let effectivePlan = materializedOmittedPlan?.plan ?? chunk.termRecordPreinternedPlan ?? null;
        let effectiveReadingEquals = materializedOmittedPlan?.readingEqualsExpressionList ?? chunk.readingEqualsExpressionList;
        let effectiveSequenceList = materializedOmittedPlan?.sequenceList ?? chunk.sequenceList;
        if (
            materializedOmittedPlan === null &&
            count > 0 &&
            (effectivePlan === null || effectivePlan.expressionIndexes.length < count) &&
            chunk.preparedLookupIndexes instanceof Map &&
            chunk.preparedLookupIndexes.size > 0
        ) {
            const materialized = await this._materializeOmittedPlanFromPreparedLookupIndexes(chunk.preparedLookupIndexes, count);
            effectivePlan = materialized.plan;
            effectiveReadingEquals = materialized.readingEqualsExpressionList;
            effectiveSequenceList = materialized.sequenceList;
        }
        /** @type {Map<string, TermRecordShardState|null>} */
        const shardStateByContentDict = new Map();
        for (let runStart = 0; runStart < count;) {
            const contentDictName = contentDictNames[runStart] ?? 'raw';
            let runEnd = runStart + 1;
            while (runEnd < count && (contentDictNames[runEnd] ?? 'raw') === contentDictName) {
                ++runEnd;
            }
            const runCount = runEnd - runStart;
            let state = shardStateByContentDict.get(contentDictName);
            if (typeof state === 'undefined') {
                state = await this._getOrCreateShardState(chunk.dictionary, contentDictName);
                shardStateByContentDict.set(contentDictName, state);
            }
            if (state === null) {
                runStart = runEnd;
                continue;
            }
            /** @type {{dictionary: string, rowCount: number, dictionaryTotalRows?: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: boolean[]|Uint8Array, scoreList: number[]|Int32Array|Float64Array, uniformScore?: number, sequenceList: (number|undefined)[]|Int32Array|Float64Array, fixedContentOffsetBase?: number, fixedContentLength?: number, resolvedContentReferences?: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}, termRecordPreinternedPlan?: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null}} */
            const chunkSlice = {
                dictionary: chunk.dictionary,
                rowCount: runCount,
                expressionBytesList: chunk.expressionBytesList.slice(runStart, runEnd),
                readingBytesList: chunk.readingBytesList.slice(runStart, runEnd),
                readingEqualsExpressionList: effectiveReadingEquals.slice(runStart, runEnd),
                scoreList: chunk.scoreList.slice(runStart, runEnd),
                uniformScore: chunk.uniformScore,
                sequenceList: effectiveSequenceList.slice(runStart, runEnd),
                fixedContentOffsetBase: (
                    typeof chunk.fixedContentOffsetBase === 'number' && typeof chunk.fixedContentLength === 'number' ?
                        chunk.fixedContentOffsetBase + (runStart * chunk.fixedContentLength) :
                        void 0
                ),
                fixedContentLength: chunk.fixedContentLength,
                termRecordPreinternedPlan: sliceTermRecordPreinternedPlan(effectivePlan, runStart, runCount),
                resolvedContentReferences: sliceResolvedContentReferences(chunk, runStart, runEnd),
            };
            // eslint-disable-next-line @stylistic/semi
            inheritSlicedContentReferenceOrigin(chunk, chunkSlice, runStart, count)
            const metrics = await this._encodeAndAppendArtifactChunkForState(
                state,
                chunkSlice,
                firstId + runStart,
                contentOffsets.slice(runStart, runEnd),
                contentLengths.slice(runStart, runEnd),
                chunkSlice.termRecordPreinternedPlan ?? null,
                contentDictName,
            );
            encodeMs += metrics.encodeMs;
            appendWriteMs += metrics.appendWriteMs;
            validationMs += metrics.validationMs;
            recordFieldEncodeMs += metrics.recordFieldEncodeMs;
            lookupIndexEncodeMs += metrics.lookupIndexEncodeMs;
            runStart = runEnd;
        }
        return {buildRecordsMs, encodeMs, appendWriteMs, validationMs, recordFieldEncodeMs, lookupIndexEncodeMs};
    }

    /**
     * Reconstructs a contiguous preinterned plan and row metadata arrays from
     * prepared native lookup-index segments when an omitted-plan chunk must be
     * split across shard dictionaries or content-offset delta windows.
     * @param {Map<string, import('./term-lookup-index-preparation.js').PreparedTermLookupIndex>} preparedLookupIndexes
     * @param {number} count
     * @returns {Promise<{plan: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan, readingEqualsExpressionList: Uint8Array, sequenceList: Int32Array|Float64Array}>}
     * @throws {RangeError} If the prepared lookup-index segments do not contiguously cover `[0, count)`.
     */
    async _materializeOmittedPlanFromPreparedLookupIndexes(preparedLookupIndexes, count) {
        /** @type {Array<{start: number, rows: number, bytes: Uint8Array}>} */
        const segments = [];
        let needsZstd = false;
        for (const [key, prepared] of preparedLookupIndexes) {
            const colonIndex = key.indexOf(':');
            if (colonIndex <= 0) {
                throw new RangeError(`Invalid prepared lookup index segment key: ${key}`);
            }
            const start = Number(key.slice(0, colonIndex));
            const rows = Number(key.slice(colonIndex + 1));
            if (
                !Number.isSafeInteger(start) || start < 0 ||
                !Number.isSafeInteger(rows) || rows <= 0 ||
                !(prepared?.bytes instanceof Uint8Array)
            ) {
                throw new RangeError(`Invalid prepared lookup index segment entry: ${key}`);
            }
            const bytes = prepared.bytes;
            if (!needsZstd && bytes.byteLength >= 48) {
                const view = new DataView(bytes.buffer, bytes.byteOffset, 48);
                if (view.getUint32(16 + 12, true) === 9 && (view.getUint32(16 + 24, true) & (V9_FLAG_ZSTD_KEYS | V9_FLAG_ZSTD_BASE_COLUMNS)) !== 0) {
                    needsZstd = true;
                }
            }
            segments.push({start, rows, bytes});
        }
        segments.sort((a, b) => a.start - b.start);
        let expectedStart = 0;
        for (const seg of segments) {
            if (seg.start !== expectedStart) {
                throw new RangeError(`Prepared lookup index segments do not contiguously cover [0, ${count})`);
            }
            expectedStart += seg.rows;
        }
        if (expectedStart !== count) {
            throw new RangeError(`Prepared lookup index segment row total ${expectedStart} does not match ${count}`);
        }
        if (needsZstd && !isTermContentZstdInitialized()) {
            await initializeTermContentZstd(void 0, {prewarmWorkers: false});
        }
        /** @type {Array<{start: number, rows: number, index: ReturnType<typeof parseChecksummedPersistedTermLookupIndex>}>} */
        const parsedSegments = [];
        let totalKeyCount = 0;
        let totalKeyBytes = 0;
        for (const seg of segments) {
            const index = parseChecksummedPersistedTermLookupIndex(seg.bytes);
            if (index.expressionKeys.length !== seg.rows) {
                throw new RangeError(`Prepared lookup index segment row mismatch at ${seg.start}`);
            }
            const segKeyCount = index.keyOffsets.length - 1;
            totalKeyCount += segKeyCount;
            totalKeyBytes += index.keyBytes.byteLength;
            parsedSegments.push({start: seg.start, rows: seg.rows, index});
        }
        const expressionIndexes = new Uint32Array(count);
        const readingIndexes = new Uint32Array(count);
        const readingEqualsExpressionList = new Uint8Array(count);
        /** @type {Int32Array|Float64Array} */
        let sequenceList = new Int32Array(count);
        if (parsedSegments.length > 1) {
            // Independently interned segments can assign different integer IDs
            // to identical UTF-8 keys. Re-intern across segments so downstream
            // lookup-index encoding never splits one key's posting list.
            const builder = createTermRecordPreinternedPlanBuilder(totalKeyCount);
            for (const {start: segStart, rows: segRows, index} of parsedSegments) {
                const segKeyCount = index.keyOffsets.length - 1;
                const segRemap = new Uint32Array(segKeyCount);
                for (let k = 0; k < segKeyCount; ++k) {
                    segRemap[k] = builder.internStringBytes(index.keyBytes.subarray(index.keyOffsets[k], index.keyOffsets[k + 1]));
                }
                for (let r = 0; r < segRows; ++r) {
                    const outRow = segStart + r;
                    const eKey = segRemap[index.expressionKeys[r]];
                    expressionIndexes[outRow] = eKey;
                    const rEq = index.noReadings || index.readingKeys[r] === U16_NULL;
                    readingEqualsExpressionList[outRow] = rEq ? 1 : 0;
                    readingIndexes[outRow] = rEq ? eKey : segRemap[index.readingKeys[r]];
                    const seq = getPersistedTermSequence(index, r);
                    if (seq !== null && seq >= 0) {
                        if (sequenceList instanceof Int32Array && seq > 0x7fffffff) {
                            sequenceList = Float64Array.from(sequenceList);
                        }
                        sequenceList[outRow] = seq;
                    } else {
                        sequenceList[outRow] = -1;
                    }
                }
            }
            return {
                plan: builder.buildPlan(expressionIndexes, readingIndexes, count),
                readingEqualsExpressionList,
                sequenceList,
            };
        }
        const stringsBuffer = new Uint8Array(totalKeyBytes);
        const stringLengths = new Uint16Array(totalKeyCount);
        const stringOffsets = new Uint32Array(totalKeyCount);
        let keyBase = 0;
        let byteCursor = 0;
        for (const {start: segStart, rows: segRows, index} of parsedSegments) {
            const segKeyCount = index.keyOffsets.length - 1;
            stringsBuffer.set(index.keyBytes, byteCursor);
            for (let k = 0; k < segKeyCount; ++k) {
                const startOff = index.keyOffsets[k];
                const endOff = index.keyOffsets[k + 1];
                stringOffsets[keyBase + k] = byteCursor + startOff;
                stringLengths[keyBase + k] = endOff - startOff;
            }
            for (let r = 0; r < segRows; ++r) {
                const outRow = segStart + r;
                const eKey = index.expressionKeys[r];
                expressionIndexes[outRow] = keyBase + eKey;
                const rEq = index.noReadings || index.readingKeys[r] === U16_NULL;
                readingEqualsExpressionList[outRow] = rEq ? 1 : 0;
                readingIndexes[outRow] = rEq ? (keyBase + eKey) : (keyBase + index.readingKeys[r]);
                const seq = getPersistedTermSequence(index, r);
                if (seq !== null && seq >= 0) {
                    if (sequenceList instanceof Int32Array && seq > 0x7fffffff) {
                        sequenceList = Float64Array.from(sequenceList);
                    }
                    sequenceList[outRow] = seq;
                } else {
                    sequenceList[outRow] = -1;
                }
            }
            keyBase += segKeyCount;
            byteCursor += index.keyBytes.byteLength;
        }
        return {
            plan: {stringLengths, stringOffsets, stringsBuffer, expressionIndexes, readingIndexes},
            readingEqualsExpressionList,
            sequenceList,
        };
    }

    /**
     * @param {TermRecordShardState} state
     * @param {TermRecord[]} records
     * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null} [preinternedPlan]
     * @returns {Promise<{encodeMs: number, appendWriteMs: number}>}
     */
    async _encodeAndAppendChunkForState(state, records, preinternedPlan = null) {
        const tEncodeStart = safePerformance.now();
        const {contentOffsetBase, lookupIndexBytes, recordFields, recordFieldsFormat} = await this._encodeRecords(records, preinternedPlan);
        const encodeMs = safePerformance.now() - tEncodeStart;
        const tAppendStart = safePerformance.now();
        await this._appendEncodedChunk(
            state,
            records[0]?.id ?? 0,
            records.length,
            records[0]?.entryContentDictName ?? 'raw',
            contentOffsetBase,
            lookupIndexBytes,
            recordFields,
            recordFieldsFormat,
        );
        const appendWriteMs = safePerformance.now() - tAppendStart;
        return {encodeMs, appendWriteMs};
    }

    /**
     * The current shard format stores `firstId` and `count` per chunk, so the
     * records written in a single chunk must have contiguous IDs.
     * @param {TermRecordShardState} state
     * @param {TermRecord[]} records
     * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null} [preinternedPlan]
     * @param {number[]|null} [recordIndexes=null]
     * @returns {Promise<{encodeMs: number, appendWriteMs: number}>}
     */
    async _encodeAndAppendChunkRunsForState(state, records, preinternedPlan = null, recordIndexes = null) {
        let encodeMs = 0;
        let appendWriteMs = 0;
        for (let runStart = 0; runStart < records.length;) {
            let runEnd = runStart + 1;
            let minContentOffset = records[runStart].entryContentOffset >= 0 ? records[runStart].entryContentOffset : Number.POSITIVE_INFINITY;
            let maxContentOffset = records[runStart].entryContentOffset >= 0 ? records[runStart].entryContentOffset : Number.NEGATIVE_INFINITY;
            while (runEnd < records.length && records[runEnd].id === (records[runEnd - 1].id + 1)) {
                const contentOffset = records[runEnd].entryContentOffset;
                const nextMinContentOffset = contentOffset >= 0 ? Math.min(minContentOffset, contentOffset) : minContentOffset;
                const nextMaxContentOffset = contentOffset >= 0 ? Math.max(maxContentOffset, contentOffset) : maxContentOffset;
                if (
                    nextMinContentOffset !== Number.POSITIVE_INFINITY &&
                    (nextMaxContentOffset - nextMinContentOffset) > MAX_CONTENT_OFFSET_DELTA
                ) {
                    break;
                }
                minContentOffset = nextMinContentOffset;
                maxContentOffset = nextMaxContentOffset;
                ++runEnd;
            }
            const runRecords = records.slice(runStart, runEnd);
            const runPlan = (
                recordIndexes !== null ?
                    selectTermRecordPreinternedPlan(preinternedPlan, recordIndexes.slice(runStart, runEnd)) :
                    sliceTermRecordPreinternedPlan(preinternedPlan, runStart, runEnd - runStart)
            );
            const metrics = await this._encodeAndAppendChunkForState(state, runRecords, runPlan);
            encodeMs += metrics.encodeMs;
            appendWriteMs += metrics.appendWriteMs;
            runStart = runEnd;
        }
        return {encodeMs, appendWriteMs};
    }

    /**
     * @param {TermRecordShardState} state
     * @param {{dictionary: string, rowCount: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: boolean[]|Uint8Array, scoreList: number[]|Int32Array|Float64Array, uniformScore?: number, sequenceList: (number|undefined)[]|Int32Array|Float64Array, fixedContentOffsetBase?: number, fixedContentLength?: number, resolvedContentReferences?: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}, precompressedRecordFields?: import('./term-record-packed-fields.js').PrecompressedPackedRecordFields, precompressedRecordFieldsBySegment?: Map<string, import('./term-record-packed-fields.js').PrecompressedPackedRecordFields>}} chunk
     * @param {number} firstId
     * @param {number[]|Uint32Array|Float64Array} contentOffsets
     * @param {number[]|Uint32Array} contentLengths
     * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null} [preinternedPlan]
     * @param {string} [contentDictName='raw']
     * @param {Map<string, import('./term-lookup-index-preparation.js').PreparedTermLookupIndex>|null} [preparedLookupIndexes=null]
     * @returns {Promise<{encodeMs: number, appendWriteMs: number, validationMs: number, recordFieldEncodeMs: number, lookupIndexEncodeMs: number}>}
     */
    async _encodeAndAppendArtifactChunkForState(state, chunk, firstId, contentOffsets, contentLengths, preinternedPlan = null, contentDictName = 'raw', preparedLookupIndexes = null) {
        let encodeMs = 0;
        let appendWriteMs = 0;
        let validationMs = 0;
        let recordFieldEncodeMs = 0;
        let lookupIndexEncodeMs = 0;
        const count = chunk.rowCount;
        const hasWholeChunkPreparedIndex = (
            preparedLookupIndexes?.has(`0:${count}`) === true &&
            hasCompletePreparedTermLookupIndexes(preparedLookupIndexes, count)
        );
        const runRowLimit = hasWholeChunkPreparedIndex ? count : MAX_COMPACT_LOOKUP_INDEX_ROWS;
        /** @type {{plan: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan, readingEqualsExpressionList: Uint8Array, sequenceList: Int32Array|Float64Array}|null} */
        let materializedOmittedPlan = null;
        for (let runStart = 0; runStart < count;) {
            // Recompute after every awaited append; no validity is cached
            // across runs. The row loop itself is synchronous.
            const tValidationStart = safePerformance.now();
            const useFixedContentSpan = hasFixedContentSpan(chunk, count);
            const references = useFixedContentSpan ? null : getSynchronousResolvedContentReferences(chunk, count);
            const expectedRunCount = Math.min(runRowLimit, count - runStart);
            const segmentPrecompressedRecordFields = (
                !hasWholeChunkPreparedIndex &&
                chunk.precompressedRecordFieldsBySegment instanceof Map
            ) ?
                (chunk.precompressedRecordFieldsBySegment.get(`${runStart}:${expectedRunCount}`) ?? null) :
                null;
            // Scan the full private reference table whenever it has no more unique entries than input rows.
            const originRecord = resolvedContentReferenceOrigins.get(chunk);
            const isBoundedInlineColumnar = (
                originRecord?.boundedInlineColumnar === true &&
                references !== null &&
                references === originRecord.references
            );
            const wholeReferenceBase = (
                ((runStart === 0 && hasWholeChunkPreparedIndex) || segmentPrecompressedRecordFields !== null) &&
                references !== null &&
                references.offsets.length <= count
            ) ?
                getWholeReferenceOffsetBase(references, count, isBoundedInlineColumnar) :
                null;
            let runEnd = wholeReferenceBase === null ?
                runStart :
                (hasWholeChunkPreparedIndex ? count : runStart + expectedRunCount);
            const runLimitEnd = Math.min(count, runStart + runRowLimit);
            let minContentOffset = Number.POSITIVE_INFINITY;
            let maxContentOffset = Number.NEGATIVE_INFINITY;
            while (runEnd < runLimitEnd) {
                let uniqueIndex = -1;
                let contentOffset;
                let contentLength;
                if (references !== null) {
                    uniqueIndex = references.uniqueIndexList[runEnd];
                    if (uniqueIndex >= references.offsets.length) {
                        throw new RangeError(`Invalid resolved term content reference index: ${uniqueIndex}`);
                    }
                    contentOffset = references.offsets[uniqueIndex];
                    contentLength = references.lengths[uniqueIndex];
                } else {
                    contentOffset = getArtifactContentOffset(chunk, contentOffsets, runEnd, useFixedContentSpan);
                    contentLength = getArtifactContentLength(chunk, contentLengths, runEnd);
                }
                validateContentOffset(contentOffset);
                validateContentLength(contentLength);
                const nextMinContentOffset = contentOffset >= 0 ? Math.min(minContentOffset, contentOffset) : minContentOffset;
                const nextMaxContentOffset = contentOffset >= 0 ? Math.max(maxContentOffset, contentOffset) : maxContentOffset;
                if (
                    runEnd > runStart &&
                    nextMinContentOffset !== Number.POSITIVE_INFINITY &&
                    (nextMaxContentOffset - nextMinContentOffset) > MAX_CONTENT_OFFSET_DELTA
                ) {
                    break;
                }
                minContentOffset = nextMinContentOffset;
                maxContentOffset = nextMaxContentOffset;
                ++runEnd;
                if (references !== null) {
                    // Consecutive aliases have the same already-validated span
                    // and cannot change this run's minimum or maximum offset.
                    while (runEnd < runLimitEnd && references.uniqueIndexList[runEnd] === uniqueIndex) {
                        ++runEnd;
                    }
                }
            }
            const runContentOffsetBase = wholeReferenceBase ?? (minContentOffset === Number.POSITIVE_INFINITY ? 0 : minContentOffset);
            const runValidationMs = safePerformance.now() - tValidationStart;
            const runCount = runEnd - runStart;
            const isWholeChunk = runStart === 0 && runEnd === count;
            const preparedLookupIndex = preparedLookupIndexes?.get(`${runStart}:${runCount}`) ?? null;
            if (
                preparedLookupIndex === null &&
                materializedOmittedPlan === null &&
                (preinternedPlan === null || preinternedPlan.expressionIndexes.length < count) &&
                preparedLookupIndexes !== null &&
                preparedLookupIndexes.size > 0
            ) {
                materializedOmittedPlan = await this._materializeOmittedPlanFromPreparedLookupIndexes(preparedLookupIndexes, count);
            }
            const sourcePlan = materializedOmittedPlan?.plan ?? preinternedPlan;
            const sourceReadingEquals = materializedOmittedPlan?.readingEqualsExpressionList ?? chunk.readingEqualsExpressionList;
            const sourceSequenceList = materializedOmittedPlan?.sequenceList ?? chunk.sequenceList;
            const runChunk = isWholeChunk && materializedOmittedPlan === null ?
                chunk :
                (isWholeChunk ?
                    {
                        ...chunk,
                        readingEqualsExpressionList: sourceReadingEquals,
                        sequenceList: sourceSequenceList,
                    } :
                    {
                        dictionary: chunk.dictionary,
                        rowCount: runCount,
                        expressionBytesList: chunk.expressionBytesList.slice(runStart, runEnd),
                        readingBytesList: chunk.readingBytesList.slice(runStart, runEnd),
                        readingEqualsExpressionList: sourceReadingEquals.slice(runStart, runEnd),
                        scoreList: chunk.scoreList.slice(runStart, runEnd),
                        uniformScore: chunk.uniformScore,
                        sequenceList: sourceSequenceList.slice(runStart, runEnd),
                        fixedContentOffsetBase: (
                            typeof chunk.fixedContentOffsetBase === 'number' && typeof chunk.fixedContentLength === 'number' ?
                                chunk.fixedContentOffsetBase + (runStart * chunk.fixedContentLength) :
                                void 0
                        ),
                        fixedContentLength: chunk.fixedContentLength,
                        resolvedContentReferences: sliceResolvedContentReferences(chunk, runStart, runEnd),
                        ...(segmentPrecompressedRecordFields !== null && runEnd - runStart === expectedRunCount && wholeReferenceBase !== null ?
                            {precompressedRecordFields: segmentPrecompressedRecordFields} :
                            {}),
                    });
            // eslint-disable-next-line @stylistic/semi
            if (!isWholeChunk || materializedOmittedPlan !== null) { inheritSlicedContentReferenceOrigin(chunk, runChunk, runStart, count) }
            const runUsesContentReferences = hasResolvedContentReferences(runChunk, runCount);
            const runOffsets = isWholeChunk || hasFixedContentSpan(runChunk, runCount) || runUsesContentReferences ? contentOffsets : contentOffsets.slice(runStart, runEnd);
            const runLengths = isWholeChunk || hasFixedContentSpan(runChunk, runCount) || runUsesContentReferences ? contentLengths : contentLengths.slice(runStart, runEnd);
            const runPlan = preparedLookupIndex !== null ?
                (preparedLookupIndex.planOmittedForNativeIndex === true ? null : preparedLookupIndex.preinternedPlan) :
                compactTermRecordPreinternedPlan(
                    sourcePlan,
                    runStart,
                    runCount,
                    this._getPreinternedCompactionRemap(sourcePlan?.stringLengths.length ?? 0),
                    sourceReadingEquals,
                );
            const tEncodeStart = safePerformance.now();
            const encodedChunk = await this._encodeArtifactChunkRecords(
                runChunk,
                runOffsets,
                runLengths,
                runPlan,
                preparedLookupIndex?.bytes ?? null,
                runContentOffsetBase,
            );
            encodeMs += safePerformance.now() - tEncodeStart;
            validationMs += runValidationMs + encodedChunk.validationMs;
            recordFieldEncodeMs += encodedChunk.recordFieldEncodeMs;
            lookupIndexEncodeMs += encodedChunk.lookupIndexEncodeMs;
            const tAppendStart = safePerformance.now();
            await this._appendEncodedChunk(
                state,
                firstId + runStart,
                runCount,
                contentDictName,
                encodedChunk.contentOffsetBase,
                encodedChunk.lookupIndexBytes,
                encodedChunk.recordFields,
                encodedChunk.recordFieldsFormat,
                preparedLookupIndex?.routeFilter ?? (
                    (this._rawTermBankSourceBytes ?? 0) >= MIN_EXACT_LOOKUP_SOURCE_BYTES ?
                        buildTermLookupFilter(runPlan?.stringHashes) :
                        null
                ),
                true,
                true,
                encodedChunk.recordFieldsHash ?? null,
                preparedLookupIndex?.leadByteMask ?? null,
            );
            appendWriteMs += safePerformance.now() - tAppendStart;
            runStart = runEnd;
        }
        return {encodeMs, appendWriteMs, validationMs, recordFieldEncodeMs, lookupIndexEncodeMs};
    }

    /**
     * Builds offset-independent lookup sidecars before term content persistence
     * completes. Exact range keys ensure offset-driven shard splits safely fall
     * back to the normal encoder.
     * @param {{rowCount: number, readingEqualsExpressionList: boolean[]|Uint8Array, sequenceList: (number|undefined)[]|Int32Array|Float64Array, termRecordPreinternedPlan?: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null}} chunk
     * @returns {{indexes: Map<string, import('./term-lookup-index-preparation.js').PreparedTermLookupIndex>, encodeMs: number}|null}
     */
    prepareArtifactChunkLookupIndexes(chunk) {
        const result = prepareTermLookupIndexesFromPreinternedPlan(
            chunk,
            this._getPreinternedCompactionRemap(chunk.termRecordPreinternedPlan?.stringLengths.length ?? 0),
        );
        return result === null ? null : {indexes: result.indexes, encodeMs: result.totalMs};
    }

    /**
     * @param {number} minimumLength
     * @returns {Uint32Array}
     */
    _getPreinternedCompactionRemap(minimumLength) {
        if (this._preinternedCompactionRemap.length < minimumLength) {
            this._preinternedCompactionRemap = new Uint32Array(minimumLength);
        }
        return this._preinternedCompactionRemap;
    }

    /**
     * @param {string} dictionaryName
     * @returns {Promise<number>}
     */
    async deleteByDictionary(dictionaryName) {
        return await this._runExclusiveStorageMutation(async () => await this._deleteByDictionary(dictionaryName));
    }

    /**
     * @param {string} dictionaryName
     * @returns {Promise<number>}
     */
    async _deleteByDictionary(dictionaryName) {
        this._loadedDictionaryNames.delete(dictionaryName);
        this._allShardContentsLoaded = false;
        let deletedCount = 0;
        const ids = this._getLiveRecordIdsForDictionary(dictionaryName) ?? [...this._recordsById.keys()];
        for (const id of ids) {
            const record = this._recordsById.get(id);
            if (typeof record === 'undefined' || record.dictionary !== dictionaryName) { continue; }
            this._deleteRecord(id);
            ++deletedCount;
        }
        this._recordIdsByDictionary.delete(dictionaryName);
        this._recordIdStaleDictionaryNames.delete(dictionaryName);
        this._indexByDictionary.delete(dictionaryName);
        this._invalidatePersistentLookupState(dictionaryName);
        this._setDictionaryHealth(dictionaryName, 'available');
        await this._deleteShardByDictionary(dictionaryName);
        return deletedCount;
    }

    /**
     * @param {string} fromDictionaryName
     * @param {string} toDictionaryName
     * @param {boolean} [preserveSourceFiles=false]
     * @returns {Promise<number>}
     */
    async replaceDictionaryName(fromDictionaryName, toDictionaryName, preserveSourceFiles = false) {
        return await this._runExclusiveStorageMutation(async () => await this._replaceDictionaryName(
            fromDictionaryName,
            toDictionaryName,
            preserveSourceFiles,
        ));
    }

    /**
     * Removes a destination copy created with preserveSourceFiles=true and
     * reloads the still-authoritative source shards.
     * @param {string} fromDictionaryName
     * @param {string} toDictionaryName
     * @returns {Promise<void>}
     * @throws {Error} If rollback cleanup or source reload fails.
     */
    async rollbackPreservedDictionaryRename(fromDictionaryName, toDictionaryName) {
        const fromName = `${fromDictionaryName}`;
        const toName = `${toDictionaryName}`;
        if (fromName.length === 0 || toName.length === 0 || fromName === toName) {
            throw new Error('Dictionary rename rollback titles must be distinct and non-empty');
        }
        await this._runExclusiveStorageMutation(async () => {
            if (this._recordsDirectoryHandle === null) {
                await this._replaceDictionaryName(toName, fromName, false);
                return;
            }
            /** @type {Error[]} */
            const errors = [];
            try {
                await this._cleanupShardFilesByDictionaryPredicate((dictionaryName) => dictionaryName === toName);
            } catch (error) {
                errors.push(toError(error));
            }
            try {
                await this._prepare();
            } catch (error) {
                errors.push(toError(error));
            }
            if (errors.length > 0) {
                throw new AggregateError(errors, `Failed to roll back preserved dictionary rename ${toName} to ${fromName}`);
            }
        });
    }

    /**
     * @param {string} fromDictionaryName
     * @param {string} toDictionaryName
     * @param {boolean} preserveSourceFiles
     * @returns {Promise<number>}
     */
    async _replaceDictionaryName(fromDictionaryName, toDictionaryName, preserveSourceFiles) {
        const fromName = `${fromDictionaryName}`;
        const toName = `${toDictionaryName}`;
        if (fromName.length === 0 || toName.length === 0 || fromName === toName) {
            return 0;
        }

        this._loadedDictionaryNames.delete(fromName);
        this._loadedDictionaryNames.delete(toName);
        this._allShardContentsLoaded = false;
        await this._flushPendingWrites();
        await this._awaitQueuedWrites();
        await this._closeAllWritables();
        const [sourceIndexLoaded] = await Promise.all([
            this._tryLoadPersistentDictionaryIndex(fromName),
            this._tryLoadPersistentDictionaryIndex(toName),
        ]);
        const hasLiveTargetRecords = this._hasRecordsForDictionary(toName);
        if (!hasLiveTargetRecords && !this._indexByDictionary.has(toName)) {
            const removedStaleTargetFiles = await this._cleanupShardFilesByDictionaryPredicate((dictionaryName) => dictionaryName === toName);
            if (removedStaleTargetFiles.length > 0) {
                reportDiagnostics('term-record-store-rename-cleanup-stale-target', {
                    fromName,
                    toName,
                    removedStaleTargetFiles,
                });
            }
        }

        const sourceStates = [...this._shardStateByFileName.values()]
            .filter((state) => this._decodeDictionaryNameFromShardFileName(state.fileName) === fromName)
            .sort((a, b) => a.fileName.localeCompare(b.fileName));
        let hasUsableSourceIndex = sourceIndexLoaded;
        if (!hasUsableSourceIndex && sourceStates.length > 0) {
            hasUsableSourceIndex = await this._tryRepairPersistentDictionaryIndex(fromName, true) &&
            await this._tryLoadPersistentDictionaryIndex(fromName);
            if (!hasUsableSourceIndex) {
                throw new Error(`Cannot rename dictionary with unreadable authoritative term records: ${fromName}`);
            }
        }

        const recordIdsToRename = [];
        const candidateRecordIds = this._getLiveRecordIdsForDictionary(fromName) ?? this._recordsById.keys();
        for (const id of candidateRecordIds) {
            const record = this._recordsById.get(id);
            if (typeof record === 'undefined' || record.dictionary !== fromName) { continue; }
            recordIdsToRename.push(id);
        }
        const renamedCount = recordIdsToRename.length > 0 ?
            recordIdsToRename.length :
            (this._persistentRecordChunksByDictionary.get(fromName) ?? []).reduce((sum, {count}) => sum + count, 0);
        if (renamedCount === 0) {
            if (sourceStates.length > 0) {
                throw new Error(`Cannot establish source record count for dictionary rename: ${fromName}`);
            }
            return 0;
        }

        if (this._recordsDirectoryHandle === null) {
            for (const id of recordIdsToRename) {
                const record = this._recordsById.get(id);
                if (typeof record !== 'undefined') {
                    record.dictionary = toName;
                }
            }
            this._renameRecordIdIndex(fromName, toName, recordIdsToRename);
            this._indexByDictionary.delete(fromName);
            this._indexByDictionary.delete(toName);
            this._indexDirty = false;
            this._setDictionaryHealth(fromName, 'available');
            this._setDictionaryHealth(toName, 'available');
            return renamedCount;
        }
        /** @type {TermRecordRenamePlan[]} */
        const renamePlans = [];
        for (const state of sourceStates) {
            let file;
            try {
                file = await state.fileHandle.getFile();
            } catch (error) {
                throw new Error(`Cannot read source shard during dictionary rename: ${state.fileName}`, {cause: error});
            }
            const shardInfo = this._decodeShardInfoFromShardFileName(state.fileName);
            if (shardInfo === null) {
                throw new Error(`Cannot decode source shard name during dictionary rename: ${state.fileName}`);
            }
            let indexFile;
            try {
                const indexFileHandle = await this._recordsDirectoryHandle.getFileHandle(
                    `${state.fileName}${LOOKUP_INDEX_FILE_SUFFIX}`,
                    {create: false},
                );
                indexFile = await indexFileHandle.getFile();
            } catch (error) {
                throw new Error(`Cannot read authoritative source container during dictionary rename: ${state.fileName}`, {cause: error});
            }
            const nextFileName = this._getNewShardSegmentFileName(toName, shardInfo.contentDictName, shardInfo.segmentIndex);
            const existingTargetState = this._shardStateByFileName.get(nextFileName);
            if (typeof existingTargetState !== 'undefined') {
                if (hasLiveTargetRecords) {
                    throw new Error(`Target shard file already exists for dictionary rename: ${nextFileName}`);
                }
                await this._flushPendingWritesForShard(existingTargetState);
                await this._closeShardWritable(existingTargetState);
                this._shardStateByFileName.delete(nextFileName);
                this._activeAppendShardStateByKey.delete(existingTargetState.logicalKey);
                try {
                    await this._recordsDirectoryHandle.removeEntry(nextFileName);
                } catch (_) {
                    // NOP - fall through and let create/write validation below fail if cleanup was insufficient.
                }
                try {
                    await this._recordsDirectoryHandle.removeEntry(`${nextFileName}${LOOKUP_INDEX_FILE_SUFFIX}`);
                } catch (_) {
                    // NOP
                }
                reportDiagnostics('term-record-store-rename-remove-colliding-target', {
                    fromName,
                    toName,
                    nextFileName,
                });
            }
            const nextFileHandle = await this._recordsDirectoryHandle.getFileHandle(nextFileName, {create: true});
            try {
                const nextFile = await nextFileHandle.getFile();
                if (nextFile.size > 0) {
                    if (!hasLiveTargetRecords) {
                        try {
                            await this._recordsDirectoryHandle.removeEntry(nextFileName);
                            try {
                                await this._recordsDirectoryHandle.removeEntry(`${nextFileName}${LOOKUP_INDEX_FILE_SUFFIX}`);
                            } catch (_) {
                                // NOP
                            }
                            reportDiagnostics('term-record-store-rename-remove-colliding-target-bytes', {
                                fromName,
                                toName,
                                nextFileName,
                                nextFileSize: nextFile.size,
                            });
                            const replacementHandle = await this._recordsDirectoryHandle.getFileHandle(nextFileName, {create: true});
                            renamePlans.push({
                                state,
                                shardInfo,
                                nextFileName,
                                nextFileHandle: replacementHandle,
                                file,
                                fileSize: file.size,
                                indexFile,
                            });
                            continue;
                        } catch (_) {
                            // NOP - fall through to the explicit collision error below.
                        }
                    }
                    throw new Error(`Target shard file already contains data for dictionary rename: ${nextFileName}`);
                }
            } catch (e) {
                if (e instanceof Error && /already contains data|already exists/.test(e.message)) {
                    throw e;
                }
                throw new Error(`Cannot inspect target shard during dictionary rename: ${nextFileName}`, {cause: e});
            }
            renamePlans.push({
                state,
                shardInfo,
                nextFileName,
                nextFileHandle,
                file,
                fileSize: file.size,
                indexFile,
            });
        }
        /**
         * @param {FileSystemFileHandle} fileHandle
         * @param {File} file
         * @returns {Promise<void>}
         */
        const writeShardFile = async (fileHandle, file) => {
            const writable = await fileHandle.createWritable();
            try {
                await writable.truncate(0);
                if (file.size > 0) {
                    await writable.write(file);
                }
                await writable.close();
            } catch (error) {
                try {
                    await writable.abort(error);
                } catch (_) { /* Preserve original write error. */ }
                throw error;
            }
        };
        /** @type {TermRecordRenamePlan[]} */
        const createdPlans = [];
        /** @type {TermRecordRenamePlan[]} */
        const removedPlans = [];
        try {
            for (const plan of renamePlans) {
                // Cleanup owns this destination before the first mutating write.
                // If the shard copy succeeds but index creation/write fails, the
                // partially-created destination must still be removed.
                createdPlans.push(plan);
                await writeShardFile(plan.nextFileHandle, plan.file);
                const nextIndexHandle = await this._recordsDirectoryHandle.getFileHandle(
                    `${plan.nextFileName}${LOOKUP_INDEX_FILE_SUFFIX}`,
                    {create: true},
                );
                await writeShardFile(nextIndexHandle, plan.indexFile);
            }
            if (!preserveSourceFiles) {
                for (const plan of renamePlans) {
                    // Restoration owns the source before the first delete. An
                    // index-only orphan is recoverable as a descriptor on
                    // startup, so failing to remove the old index cannot be
                    // treated as a successful rename.
                    removedPlans.push(plan);
                    await this._recordsDirectoryHandle.removeEntry(plan.state.fileName);
                    await this._recordsDirectoryHandle.removeEntry(`${plan.state.fileName}${LOOKUP_INDEX_FILE_SUFFIX}`);
                }
            }
        } catch (e) {
            /** @type {Error[]} */
            const cleanupErrors = [];
            for (const plan of [...removedPlans].reverse()) {
                try {
                    const restoredHandle = await this._recordsDirectoryHandle.getFileHandle(plan.state.fileName, {create: true});
                    await writeShardFile(restoredHandle, plan.file);
                    const restoredIndexHandle = await this._recordsDirectoryHandle.getFileHandle(
                        `${plan.state.fileName}${LOOKUP_INDEX_FILE_SUFFIX}`,
                        {create: true},
                    );
                    await writeShardFile(restoredIndexHandle, plan.indexFile);
                } catch (error) {
                    cleanupErrors.push(toError(error));
                }
            }
            for (const plan of [...createdPlans].reverse()) {
                // Remove/truncate the recoverable index first. If unlinking is
                // blocked by another runtime, an empty index cannot recreate the
                // destination descriptor on the next startup.
                try {
                    await this._removeStorageFileOrTruncate(
                        `${plan.nextFileName}${LOOKUP_INDEX_FILE_SUFFIX}`,
                        true,
                    );
                } catch (error) {
                    cleanupErrors.push(toError(error));
                }
                try {
                    await this._removeStorageFileOrTruncate(plan.nextFileName, true);
                } catch (error) {
                    cleanupErrors.push(toError(error));
                }
            }
            if (cleanupErrors.length > 0) {
                throw new AggregateError(
                    [toError(e), ...cleanupErrors],
                    `Dictionary rename and rollback cleanup failed for ${fromName} to ${toName}`,
                );
            }
            throw e;
        }

        for (const id of recordIdsToRename) {
            const record = this._recordsById.get(id);
            if (typeof record !== 'undefined') {
                record.dictionary = toName;
            }
        }
        this._renameRecordIdIndex(fromName, toName, recordIdsToRename);
        this._indexByDictionary.delete(fromName);
        this._indexByDictionary.delete(toName);
        this._invalidatePersistentLookupState(fromName);
        this._invalidatePersistentLookupState(toName);
        this._indexDirty = false;
        for (const plan of renamePlans) {
            this._shardStateByFileName.delete(plan.state.fileName);
            this._activeAppendShardStateByKey.delete(plan.state.logicalKey);
            const nextState = this._createShardState(
                plan.nextFileName,
                plan.nextFileHandle,
                plan.fileSize,
                plan.shardInfo.contentDictName,
                plan.shardInfo.segmentIndex,
                this._getShardFileName(toName, plan.shardInfo.contentDictName),
            );
            this._shardStateByFileName.set(plan.nextFileName, nextState);
            this._setActiveAppendShardState(nextState);
        }
        this._setDictionaryHealth(fromName, 'available');
        this._setDictionaryHealth(toName, 'available');

        return renamedCount;
    }

    /**
     * @param {(dictionaryName: string) => boolean} predicate
     * @returns {Promise<string[]>}
     */
    async cleanupShardFilesByDictionaryPredicate(predicate) {
        return await this._runExclusiveStorageMutation(
            async () => await this._cleanupShardFilesByDictionaryPredicate(predicate),
        );
    }

    /**
     * @param {(dictionaryName: string) => boolean} predicate
     * @returns {Promise<string[]>}
     */
    async _cleanupShardFilesByDictionaryPredicate(predicate) {
        if (this._recordsDirectoryHandle === null) {
            return [];
        }
        this._allShardContentsLoaded = false;
        const removedFileNames = [];
        /** @type {Set<string>} */
        const removedDictionaryNames = new Set();
        const shardFiles = await this._listShardStorageFiles();
        for (const {descriptorFileName: fileName, hasDescriptor} of shardFiles) {
            const dictionaryName = this._decodeDictionaryNameFromShardFileName(fileName);
            if (dictionaryName === null || !predicate(dictionaryName)) {
                continue;
            }
            const state = this._shardStateByFileName.get(fileName);
            if (typeof state !== 'undefined') {
                await this._flushPendingWritesForShard(state);
                await this._closeShardWritable(state);
            }
            if (hasDescriptor) {
                await this._removeStorageFileOrTruncate(fileName, true);
            }
            if (typeof state !== 'undefined') {
                this._shardStateByFileName.delete(fileName);
                this._activeAppendShardStateByKey.delete(state.logicalKey);
            }
            await this._removeStorageFileOrTruncate(`${fileName}${LOOKUP_INDEX_FILE_SUFFIX}`, true);
            removedDictionaryNames.add(dictionaryName);
            removedFileNames.push(fileName);
        }
        if (removedDictionaryNames.size > 0) {
            const recordIdsToDelete = [];
            let requiresFullRecordScan = false;
            for (const dictionaryName of removedDictionaryNames) {
                const ids = this._getLiveRecordIdsForDictionary(dictionaryName);
                if (typeof ids === 'undefined') {
                    requiresFullRecordScan = true;
                    break;
                }
                for (const id of ids) {
                    recordIdsToDelete.push(id);
                }
            }
            if (requiresFullRecordScan) {
                recordIdsToDelete.length = 0;
                for (const id of this._recordsById.keys()) {
                    const record = this._recordsById.get(id);
                    if (typeof record !== 'undefined' && removedDictionaryNames.has(record.dictionary)) {
                        recordIdsToDelete.push(id);
                    }
                }
            }
            for (const id of recordIdsToDelete) {
                this._deleteRecord(id);
            }
            for (const dictionaryName of removedDictionaryNames) {
                this._loadedDictionaryNames.delete(dictionaryName);
                this._recordIdsByDictionary.delete(dictionaryName);
                this._recordIdStaleDictionaryNames.delete(dictionaryName);
                this._invalidatePersistentLookupState(dictionaryName);
                this._setDictionaryHealth(dictionaryName, 'available');
            }
            this._indexByDictionary.clear();
            this._indexDirty = false;
        }
        return removedFileNames;
    }

    /**
     * @param {Iterable<number>} ids
     * @returns {Map<number, TermRecord>}
     */
    getByIds(ids) {
        /** @type {Map<number, TermRecord>} */
        const result = new Map();
        for (const id of ids) {
            const record = this._recordsById.get(id);
            if (typeof record !== 'undefined') {
                // ID-only consumers (including glossary search) have not run an
                // expression-index lookup that would decode these lazy bytes.
                this._ensureDecodedRecordStrings(record);
                result.set(id, record);
            }
        }
        return result;
    }

    /**
     * @param {File} file
     * @param {number} start
     * @param {number} end
     * @returns {Promise<Uint8Array>}
     */
    async _readFileRange(file, start, end) {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > file.size) {
            throw new RangeError(`Invalid term-record file range: ${start}..${end} of ${file.size}`);
        }
        const slice = /** @type {unknown} */ (Reflect.get(file, 'slice'));
        if (typeof slice === 'function') {
            const blob = /** @type {Blob} */ (/** @type {(start: number, end: number) => Blob} */ (slice).call(file, start, end));
            return new Uint8Array(await blob.arrayBuffer());
        }
        const content = new Uint8Array(await file.arrayBuffer());
        return content.slice(start, end);
    }


    /**
     * Read a large, already bounded index into its final buffer in the
     * dictionary worker. The caller still validates the on-disk data.
     * @param {FileSystemFileHandle} fileHandle
     * @param {File} file
     * @returns {Promise<Uint8Array>}
     */
    async _readWholeLookupIndex(fileHandle, file) {
        if (file.size >= MIN_DIRECT_LOOKUP_INDEX_READ_BYTES && typeof fileHandle.createSyncAccessHandle === 'function') {
            try {
                // The DOM library still declares the original zero-argument method.
                const readOnlyHandle = /** @type {{createSyncAccessHandle: (options: {mode: 'read-only'}) => Promise<FileSystemSyncAccessHandle>}} */ (fileHandle);
                const access = await readOnlyHandle.createSyncAccessHandle({mode: 'read-only'});
                try {
                    if (access.getSize() === file.size) {
                        const bytes = new Uint8Array(file.size);
                        if (access.read(bytes, {at: 0}) === bytes.byteLength) { return bytes; }
                    }
                } finally {
                    access.close();
                }
            } catch (_) {
                // The snapshot read also works when read-only access is unavailable.
            }
        }
        return await this._readFileRange(file, 0, file.size);
    }

    /**
     * The index loader bounds and validates each window before publishing it.
     * Yield between reads so other lookup work can run in this worker.
     * @param {FileSystemFileHandle} fileHandle
     * @param {File} file
     * @param {boolean} [yieldBetweenReads=true]
     * @param {Promise<FileSystemSyncAccessHandle|null>|null} [preopenedAccessPromise=null]
     * @returns {Promise<{read: (start: number, end: number) => Promise<Uint8Array>, close: () => void}|null>}
     */
    async _openRangedLookupIndexReader(fileHandle, file, yieldBetweenReads = true, preopenedAccessPromise = null) {
        const {scheduler} = /** @type {{scheduler?: {yield: () => Promise<void>}}} */ (globalThis);
        if (
            typeof fileHandle.createSyncAccessHandle !== 'function' ||
            (yieldBetweenReads && typeof scheduler?.yield !== 'function')
        ) {
            if (preopenedAccessPromise !== null) {
                try { (await preopenedAccessPromise)?.close(); } catch (_) { /* NOP */ }
            }
            return null;
        }
        /** @type {FileSystemSyncAccessHandle|null} */
        let access = null;
        const close = () => {
            const handle = access;
            access = null;
            try { handle?.close(); } catch (_) { /* Use the snapshot if direct reads are unavailable. */ }
        };
        try {
            if (preopenedAccessPromise !== null) {
                access = await preopenedAccessPromise;
            } else {
                const readOnlyHandle = /** @type {{createSyncAccessHandle: (options: {mode: 'read-only'}) => Promise<FileSystemSyncAccessHandle>}} */ (fileHandle);
                access = await readOnlyHandle.createSyncAccessHandle({mode: 'read-only'});
            }
            if (access === null || access.getSize() !== file.size) {
                close();
                return null;
            }
        } catch (_) {
            close();
            return null;
        }
        return {
            read: async (start, end) => {
                if (access !== null && end - start <= LOOKUP_INDEX_READ_AHEAD_BYTES) {
                    if (yieldBetweenReads && typeof scheduler?.yield === 'function') {
                        await scheduler.yield();
                    }
                    if (access !== null) {
                        try {
                            const bytes = new Uint8Array(end - start);
                            if (access.read(bytes, {at: start}) === bytes.byteLength) { return bytes; }
                        } catch (_) { /* Retry the range using the file snapshot. */ }
                        close();
                    }
                }
                return await this._readFileRange(file, start, end);
            },
            close,
        };
    }

    /**
     * One private maintenance page from authoritative MBTIDX11 record fields.
     * The .mbti container also holds derived lookup indexes; those bodies are
     * deliberately never read/parsed here. Corrupt derived sections do not hide
     * otherwise valid content references. No foreground caches/health are changed.
     * byteBudget bounds ranged input bytes plus a conservative per-descriptor
     * charge; memory is O(byteBudget). Large chunks first stream/verify their
     * authoritative record-fields checksum across empty resumable pages, then
     * reread only bounded row columns. Keep the OLD cursor until returned rows
     * and the new cursor are durably checkpointed together.
     * entryContentDictName is the original record selector; the content owner
     * resolves the actual frame codec separately through its immutable read root.
     * The database owner must supply a durable generation ID AND its synchronous
     * current-generation predicate. The store additionally checks its mutation
     * counters, state identity and import/mutation admission after every await.
     * No call to prepare/load/repair is made; prepare the store before idle work.
     * @param {string} dictionaryName
     * @param {string} generation
     * @param {ContentReferenceCursor|null} cursor
     * @param {{byteBudget?: number, maxReferences?: number, maxBlockReferences?: number, signal?: AbortSignal, isGenerationCurrent: () => boolean, skipSelector?: (selector: string) => boolean}} options
     * @returns {Promise<{references: ContentReference[], cursor: ContentReferenceCursor|null, done: boolean, bytesRead: number, cursorAfterBlockReference?: (recordId: number) => ContentReferenceCursor}>}
     */
    async iterateContentReferences(dictionaryName, generation, cursor, {byteBudget = 262144, maxReferences = 16384, maxBlockReferences, signal, isGenerationCurrent, skipSelector}) {
        if (typeof dictionaryName !== 'string' || dictionaryName.length === 0 || dictionaryName.length > 1024 ||
        typeof generation !== 'string' || generation.length === 0 || generation.length > 256 ||
        typeof isGenerationCurrent !== 'function' || !Number.isSafeInteger(byteBudget) ||
        byteBudget < 1024 || byteBudget > 1024 * 1024 || !Number.isSafeInteger(maxReferences) || maxReferences < 1 || maxReferences > 16384 ||
        (typeof maxBlockReferences !== 'undefined' && (!Number.isSafeInteger(maxBlockReferences) ||
        maxBlockReferences < maxReferences || maxBlockReferences > 16384))) {
            throw new TypeError('Invalid content-reference iteration request');
        }
        const globalGeneration = this._persistentLookupGeneration;
        const dictionaryGeneration = this._getPersistentLookupGeneration(dictionaryName);
        /**
         * @param {'stale'|'unavailable'|'invalid'|'resource'} kind
         * @param {string} message
         * @returns {never}
         * @throws {ContentReferenceIterationError} If metadata admission or source integrity fails.
         */
        const fail = (kind, message) => { throw new ContentReferenceIterationError(kind, message); };
        /**
         * @throws {Error} On preemption or a source/admission change.
         */
        const assertCurrent = () => {
            if (signal?.aborted) {
                const error = new Error('Content-reference iteration aborted');
                error.name = 'AbortError';
                throw error;
            }
            if (isGenerationCurrent() !== true || globalGeneration !== this._persistentLookupGeneration ||
            dictionaryGeneration !== this._getPersistentLookupGeneration(dictionaryName) ||
            this._pendingDictionaryDeletionNames.has(dictionaryName)) {
                fail('stale', 'Content-reference generation changed');
            }
            if (this._importSessionActive || this._storageMutationActive) {
                fail('unavailable', 'Content-reference maintenance admission was preempted');
            }
        };
        assertCurrent();
        const directory = this._recordsDirectoryHandle;
        if (directory === null) { fail('unavailable', 'Term-record storage is not prepared'); }
        /**
         * @param {string|null} after
         * @returns {TermRecordShardState|null}
         */
        const nextShard = (after) => {
            /** @type {TermRecordShardState|null} */
            let next = null;
            for (const state of this._shardStateByFileName.values()) {
                if (this._decodeDictionaryNameFromShardFileName(state.fileName) !== dictionaryName ||
                (after !== null && state.fileName <= after)) { continue; }
                if (next === null || state.fileName < next.fileName) { next = state; }
            }
            return next;
        };
        const current = cursor === null ? null : copyContentReferenceCursor(cursor, dictionaryName, generation);
        const state = current === null ? nextShard(null) : this._shardStateByFileName.get(current.shardFileName) ?? null;
        if (state === null) {
            if (current !== null) { fail('stale', 'Content-reference shard no longer exists'); }
            return {references: [], cursor: null, done: true, bytesRead: 0};
        }
        const position = current ?? createContentReferenceCursor(dictionaryName, generation, state.fileName);
        const info = this._decodeShardInfoFromShardFileName(state.fileName);
        if (info === null || info.dictionaryName !== dictionaryName || !this._isCanonicalTermRecordStorageFileName(state.fileName)) {
            fail('invalid', 'Content-reference shard identity is invalid');
        }
        /**
         * @throws {Error} On mutation, deletion, or directory replacement.
         */
        const check = () => {
            assertCurrent();
            if (this._recordsDirectoryHandle !== directory || this._shardStateByFileName.get(state.fileName) !== state ||
            state.writable !== null || state.pendingWriteBytes !== 0 || state.queuedWriteBytes !== 0 || state.queuedWritePromise !== null ||
            state.lookupIndexWritable !== null || state.pendingLookupIndexBytes !== 0 || state.lookupIndexQueuedBytes !== 0 || state.lookupIndexWritePromise !== null) {
                fail('stale', 'Content-reference shard is no longer immutable');
            }
        };
        let bytesRead = 0;
        /**
         * @param {File} file
         * @param {number} start
         * @param {number} end
         * @returns {Promise<Uint8Array>}
         */
        const read = async (file, start, end) => {
            check();
            if (typeof Reflect.get(file, 'slice') !== 'function') { fail('resource', 'Bounded file slicing is unavailable'); }
            if (!Number.isSafeInteger(file.size) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
            start < 0 || end < start || end > file.size) { fail('invalid', 'Content-reference range is outside its container'); }
            if (end - start > byteBudget - bytesRead) { fail('resource', 'Content-reference metadata exceeds the page budget'); }
            const bytes = await this._readFileRange(file, start, end);
            check();
            if (bytes.byteLength !== end - start) { fail('unavailable', 'Content-reference range read was incomplete'); }
            bytesRead += bytes.byteLength;
            return bytes;
        };
        try {
            check();
            const descriptor = await state.fileHandle.getFile();
            check();
            const indexHandle = await directory.getFileHandle(state.fileName + LOOKUP_INDEX_FILE_SUFFIX, {create: false});
            check();
            const file = await indexHandle.getFile();
            check();
            if (!Number.isSafeInteger(descriptor.size) || !Number.isSafeInteger(file.size) ||
            descriptor.size < BINARY_HEADER_PREFIX_BYTES + 2 || file.size < LOOKUP_INDEX_FILE_HEADER_BYTES) {
                fail('invalid', 'Content-reference authoritative container is truncated');
            }
            // Descriptor files contain ONLY the generation and common codec name.
            // Refuse an unusually large name as a resource deferral, not corruption.
            if (descriptor.size > byteBudget / 4) { fail('resource', 'Content-reference descriptor exceeds metadata admission'); }
            const descriptorBytes = await read(descriptor, 0, descriptor.size);
            if (!this._isBinaryFormat(descriptorBytes)) { fail('invalid', 'Unsupported content-reference descriptor format'); }
            const generationBytes = descriptorBytes.subarray(BINARY_MAGIC_BYTES, BINARY_HEADER_PREFIX_BYTES);
            if (!bytesEqual(descriptorBytes, this._createBinaryHeader(info.contentDictName, generationBytes))) {
                fail('invalid', 'Content-reference descriptor codec metadata is invalid');
            }
            const header = await read(file, 0, LOOKUP_INDEX_FILE_HEADER_BYTES);
            const headerView = new DataView(header.buffer, header.byteOffset, header.byteLength);
            if (this._textDecoder.decode(header.subarray(0, LOOKUP_INDEX_MAGIC_BYTES)) !== LOOKUP_INDEX_MAGIC_TEXT ||
            readSafeU64Le(headerView, 8) !== descriptor.size ||
            !bytesEqual(generationBytes, header.subarray(24, LOOKUP_INDEX_FILE_HEADER_BYTES))) {
                fail('invalid', 'Content-reference container identity does not match its descriptor');
            }
            const shardGeneration = contentReferenceIdentity(generationBytes);
            if ((position.shardGeneration !== null && position.shardGeneration !== shardGeneration) ||
            (position.containerLength !== null && position.containerLength !== file.size)) {
                fail('stale', 'Content-reference container changed since checkpoint');
            }
            if (skipSelector?.(info.contentDictName) === true) {
                const next = nextShard(state.fileName);
                check();
                return {references: [],
                    cursor: next === null ? null : createContentReferenceCursor(dictionaryName, generation, next.fileName),
                    done: next === null,
                    bytesRead};
            }
            position.shardGeneration = shardGeneration;
            position.containerLength = file.size;
            const chunkCount = headerView.getUint32(16, true);
            const expectedCount = headerView.getUint32(20, true);
            if (chunkCount === 0 || expectedCount === 0 || chunkCount > expectedCount ||
            position.chunkIndex >= chunkCount || position.rowsBeforeChunk >= expectedCount) {
                fail('invalid', 'Content-reference container counters are invalid');
            }
            const minimumBytes = LOOKUP_INDEX_FILE_HEADER_BYTES + chunkCount * MIN_LOOKUP_INDEX_CHUNK_BYTES;
            const maximumBytes = Math.max(
                MAX_LOOKUP_INDEX_OVERHEAD_BYTES,
                expectedCount * MAX_LOOKUP_INDEX_BYTES_PER_RECORD + MAX_LOOKUP_INDEX_OVERHEAD_BYTES,
            );
            if (!Number.isSafeInteger(minimumBytes) || minimumBytes > file.size || file.size > maximumBytes) {
                fail('invalid', 'Content-reference container size is implausible');
            }
            const chunkHeader = await read(file, position.chunkOffset, position.chunkOffset + LOOKUP_INDEX_CHUNK_HEADER_BYTES);
            const chunk = new DataView(chunkHeader.buffer, chunkHeader.byteOffset, chunkHeader.byteLength);
            const firstId = chunk.getUint32(0, true);
            const count = chunk.getUint32(4, true);
            const offsetBase = readSafeU64Le(chunk, 8);
            const payloadLength = chunk.getUint32(16, true);
            const baseLength = chunk.getUint32(20, true);
            const expectedHash = chunk.getUint32(32, true);
            const format = chunk.getUint32(36, true);
            const fieldsStart = position.chunkOffset + LOOKUP_INDEX_CHUNK_HEADER_BYTES + payloadLength;
            if (firstId === 0 || count === 0 || firstId + count - 1 > MAX_TERM_RECORD_ID ||
            count > expectedCount - position.rowsBeforeChunk || baseLength === 0 || baseLength >= payloadLength ||
            !Number.isSafeInteger(fieldsStart) || fieldsStart > file.size || position.row >= count) {
                fail('invalid', 'Content-reference chunk metadata is invalid');
            }
            const identity = contentReferenceIdentity(chunkHeader);
            if (position.chunkIdentity !== null && position.chunkIdentity !== identity) {
                fail('stale', 'Content-reference chunk changed since checkpoint');
            }
            position.chunkIdentity = identity;
            const referenceFormat = format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_REFERENCES;
            const packedFormat = (
                format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED ||
                format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD ||
                format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4
            );
            const headerBytes = getRecordFieldsHeaderBytes(format);
            const compactHeader = headerBytes > 0 ?
                await read(file, fieldsStart, fieldsStart + headerBytes) :
EMPTY_BYTES;
            let fieldsLength;
            try {
                fieldsLength = getRecordFieldsByteLength(compactHeader, 0, count, format);
            } catch (error) {
                throw new ContentReferenceIterationError('invalid', 'Content-reference record-fields format is invalid', error);
            }
            const fieldsEnd = fieldsStart + fieldsLength;
            if (!Number.isSafeInteger(fieldsEnd) || fieldsEnd > file.size || position.verifyOffset > fieldsLength ||
            (position.row > 0 && position.verifyOffset !== fieldsLength) ||
            (referenceFormat && position.verifyOffset % 4 !== 0)) {
                fail('invalid', 'Content-reference field dimensions are invalid');
            }
            /** @type {ReferenceRecordFieldsLayout|null} */
            let referenceLayout = null;
            if (referenceFormat) {
                const view = new DataView(compactHeader.buffer, compactHeader.byteOffset, compactHeader.byteLength);
                const scoreCount = view.getUint32(8, true);
                const referenceCount = view.getUint32(16, true);
                const offsetsStart = REFERENCE_RECORD_FIELDS_HEADER_BYTES + scoreCount * 4;
                const lengthsStart = offsetsStart + referenceCount * 4;
                const referenceKeysStart = lengthsStart + Math.ceil(referenceCount / 2) * 4;
                referenceLayout = {scoreCount, referenceCount, offsetsStart, lengthsStart, referenceKeysStart, scoreKeysStart: referenceKeysStart + count * 2};
            }
            if (position.verifyOffset < fieldsLength) {
                const available = Math.min(fieldsLength - position.verifyOffset, byteBudget - bytesRead);
                const length = referenceFormat ? Math.floor(available / 4) * 4 : available;
                if (length <= 0) { fail('resource', 'Content-reference checksum has no admitted read budget'); }
                const bytes = await read(file, fieldsStart + position.verifyOffset, fieldsStart + position.verifyOffset + length);
                if (referenceLayout !== null) {
                    validateReferenceRecordFieldRange(bytes, position.verifyOffset, count, offsetBase, referenceLayout);
                }
                position.hash = updateTermKeyHashState(position.hash, bytes);
                position.verifyOffset += length;
                if (position.verifyOffset === fieldsLength && finishTermKeyHashState(position.hash, fieldsLength) !== expectedHash) {
                    fail('invalid', 'Content-reference authoritative field checksum failed');
                }
                return {references: [], cursor: position, done: false, bytesRead};
            }
            if (finishTermKeyHashState(position.hash, fieldsLength) !== expectedHash) {
                fail('invalid', 'Content-reference checkpoint checksum is inconsistent');
            }
            const compact = format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_COMPACT;
            const columnar = compact || referenceFormat || packedFormat;
            // Format4 needs two uint16 row keys plus at most one uint32 offset
            // and uint16 length per selected row. Sparse tables never require
            // reading a whole table or the span between distant reference IDs.
            let rowBytes = LOOKUP_INDEX_RECORD_FIELDS_BYTES;
            if (packedFormat) {
                rowBytes = 6;
            } else if (referenceFormat) {
                rowBytes = 10;
            } else if (compact) {
                rowBytes = COMPACT_RECORD_FIELDS_BYTES_PER_ROW;
            } else if (format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_FLOAT64_SCORE) {
                rowBytes = FLOAT64_SCORE_RECORD_FIELDS_BYTES;
            }
            const descriptorCharge = 64 + info.contentDictName.length * 2;
            const blockRange = typeof maxBlockReferences !== 'undefined' &&
            typeof getRawTermContentBlockCompressionDictName(info.contentDictName) !== 'undefined';
            const rowLimit = blockRange ? maxBlockReferences : maxReferences;
            const rowsBudget = packedFormat ? (byteBudget - bytesRead - fieldsLength) : (byteBudget - bytesRead);
            const rows = Math.min(rowLimit, count - position.row, Math.floor(rowsBudget / (packedFormat ? descriptorCharge : (rowBytes + descriptorCharge))));
            if (rows <= 0) { fail('resource', 'Content-reference row has no admitted output budget'); }
            let offsets;
            let lengths = EMPTY_BYTES;
            let keys = EMPTY_BYTES;
            let scoreCount = 0;
            if (packedFormat) {
                const packedBytes = await read(file, fieldsStart, fieldsEnd);
                if (format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD && !isTermContentZstdInitialized()) {
                    await initializeTermContentZstd(void 0, {prewarmWorkers: false});
                }
                let parsedPacked;
                try {
                    parsedPacked = validateRecordFields(packedBytes, count, format, offsetBase);
                    if (parsedPacked === null) {
                        throw new Error('Content-reference packed fields are invalid');
                    }
                } catch (error) {
                    throw new ContentReferenceIterationError('invalid', 'Content-reference packed fields are invalid', error);
                }
                scoreCount = parsedPacked.scores.length;
                offsets = new Uint8Array(rows * 4);
                lengths = new Uint8Array(rows * 2);
                keys = new Uint8Array(rows * 2);
                const offsetOutput = new DataView(offsets.buffer);
                const lengthOutput = new DataView(lengths.buffer);
                for (let row = 0; row < rows; ++row) {
                    const field = readCompactRecordFieldAt(parsedPacked, position.row + row);
                    offsetOutput.setUint32(row * 4, field.contentOffsetDelta, true);
                    lengthOutput.setUint16(row * 2, field.rawContentLength, true);
                }
            } else if (referenceLayout !== null) {
                scoreCount = referenceLayout.scoreCount;
                const rowKeys = await read(
                    file,
                    fieldsStart + referenceLayout.referenceKeysStart + position.row * 2,
                    fieldsStart + referenceLayout.referenceKeysStart + (position.row + rows) * 2,
                );
                keys = await read(
                    file,
                    fieldsStart + referenceLayout.scoreKeysStart + position.row * 2,
                    fieldsStart + referenceLayout.scoreKeysStart + (position.row + rows) * 2,
                );
                const rowKeyView = new DataView(rowKeys.buffer, rowKeys.byteOffset, rowKeys.byteLength);
                const scoreKeyView = new DataView(keys.buffer, keys.byteOffset, keys.byteLength);
                const order = new Uint32Array(rows);
                for (let row = 0; row < rows; ++row) {
                    const key = rowKeyView.getUint16(row * 2, true);
                    if (key >= referenceLayout.referenceCount || scoreKeyView.getUint16(row * 2, true) >= scoreCount) {
                        fail('invalid', 'Content-reference table row key is invalid');
                    }
                    // Both dimensions are <2^16 under the existing admission.
                    // Uint32Array.sort is unsigned numeric; low bits retain the
                    // original row ordinal for the scatter after bounded reads.
                    order[row] = key * 65536 + row;
                }
                order.sort();
                offsets = new Uint8Array(rows * 4);
                lengths = new Uint8Array(rows * 2);
                const offsetOutput = new DataView(offsets.buffer);
                const lengthOutput = new DataView(lengths.buffer);
                for (let start = 0; start < rows;) {
                    const firstKey = order[start] >>> 16;
                    let lastKey = firstKey;
                    let end = start + 1;
                    while (end < rows) {
                        const key = order[end] >>> 16;
                        if (key > lastKey + 1) { break; }
                        lastKey = key;
                        ++end;
                    }
                    const offsetBytes = await read(
                        file,
                        fieldsStart + referenceLayout.offsetsStart + firstKey * 4,
                        fieldsStart + referenceLayout.offsetsStart + (lastKey + 1) * 4,
                    );
                    const lengthBytes = await read(
                        file,
                        fieldsStart + referenceLayout.lengthsStart + firstKey * 2,
                        fieldsStart + referenceLayout.lengthsStart + (lastKey + 1) * 2,
                    );
                    const offsetView = new DataView(offsetBytes.buffer, offsetBytes.byteOffset, offsetBytes.byteLength);
                    const lengthView = new DataView(lengthBytes.buffer, lengthBytes.byteOffset, lengthBytes.byteLength);
                    for (let index = start; index < end; ++index) {
                        const packed = order[index];
                        const row = packed & 0xffff;
                        const key = (packed >>> 16) - firstKey;
                        offsetOutput.setUint32(row * 4, offsetView.getUint32(key * 4, true), true);
                        lengthOutput.setUint16(row * 2, lengthView.getUint16(key * 2, true), true);
                    }
                    start = end;
                }
            } else if (compact) {
                scoreCount = new DataView(compactHeader.buffer, compactHeader.byteOffset, compactHeader.byteLength).getUint32(8, true);
                const offsetsStart = fieldsStart + COMPACT_RECORD_FIELDS_HEADER_BYTES + scoreCount * 4;
                const lengthsStart = offsetsStart + count * 4;
                const keysStart = lengthsStart + count * 2;
                offsets = await read(file, offsetsStart + position.row * 4, offsetsStart + (position.row + rows) * 4);
                lengths = await read(file, lengthsStart + position.row * 2, lengthsStart + (position.row + rows) * 2);
                keys = await read(file, keysStart + position.row * 2, keysStart + (position.row + rows) * 2);
            } else {
                offsets = await read(file, fieldsStart + position.row * rowBytes, fieldsStart + (position.row + rows) * rowBytes);
            }
            const values = new DataView(offsets.buffer, offsets.byteOffset, offsets.byteLength);
            const lengthValues = new DataView(lengths.buffer, lengths.byteOffset, lengths.byteLength);
            const keyValues = new DataView(keys.buffer, keys.byteOffset, keys.byteLength);
            /** @type {ContentReference[]} */
            const references = [];
            for (let row = 0; row < rows; ++row) {
                const delta = values.getUint32(row * (columnar ? 4 : rowBytes), true);
                const length = columnar ? lengthValues.getUint16(row * 2, true) : values.getUint32(row * rowBytes + 4, true);
                const entryContentOffset = delta === U32_NULL ? -1 : offsetBase + delta;
                const entryContentLength = length === (columnar ? U16_NULL : U32_NULL) ? -1 : length;
                validateContentOffset(entryContentOffset);
                validateContentLength(entryContentLength);
                if (columnar && keyValues.getUint16(row * 2, true) >= scoreCount) {
                    fail('invalid', 'Content-reference compact score key is invalid');
                }
                references.push({recordId: firstId + position.row + row,
                    entryContentOffset,
                    entryContentLength,
                    entryContentDictName: info.contentDictName});
            }
            // Save the verified range start before the ordinary end cursor
            // can advance to the next chunk or shard. An interior cursor never
            // grants ownership of the unconsumed suffix.
            const rangeStart = blockRange ? copyContentReferenceCursor(position, dictionaryName, generation) : null;
            const cursorAfterBlockReference = rangeStart === null ?
                void 0 :
                (/** @type {number} */ recordId) => {
                    check();
                    const consumed = recordId - (firstId + rangeStart.row) + 1;
                    if (!Number.isSafeInteger(consumed) || consumed < 1 || consumed >= rows) {
                        throw new RangeError('Content-reference cursor must end inside its verified block range');
                    }
                    return copyContentReferenceCursor({...rangeStart, row: rangeStart.row + consumed}, dictionaryName, generation);
                };
            position.row += rows;
            if (position.row === count) {
                position.chunkIndex += 1;
                position.rowsBeforeChunk += count;
                position.chunkOffset = fieldsEnd;
                position.row = 0;
                position.verifyOffset = 0;
                position.chunkIdentity = null;
                position.hash = createTermKeyHashState();
                if (position.chunkIndex === chunkCount) {
                    if (position.rowsBeforeChunk !== expectedCount || fieldsEnd !== file.size) {
                        fail('invalid', 'Content-reference container final counts are invalid');
                    }
                    const next = nextShard(state.fileName);
                    check();
                    return {references,
                        cursor: next === null ? null : createContentReferenceCursor(dictionaryName, generation, next.fileName),
                        done: next === null,
                        bytesRead,
                        ...(cursorAfterBlockReference ? {cursorAfterBlockReference} : {})};
                }
            }
            check();
            return {references,
                cursor: position,
                done: false,
                bytesRead,
                ...(cursorAfterBlockReference ? {cursorAfterBlockReference} : {})};
        } catch (error) {
            // Optional discovery must never quarantine or initiate a whole-file
            // derived-index repair. The owning scheduler can retry the old cursor.
            check();
            if (error instanceof ContentReferenceIterationError || (error instanceof Error && error.name === 'AbortError')) { throw error; }
            if (error instanceof RangeError) {
                throw new ContentReferenceIterationError('invalid', 'Content-reference authoritative metadata is invalid', error);
            }
            throw new ContentReferenceIterationError('unavailable', 'Content-reference storage read failed; retry this cursor', error);
        }
    }

    /**
     * @param {number} id
     * @param {Iterable<PersistentRecordChunk[]>} [owners]
     * @returns {PersistentRecordChunk|null}
     */
    _findPersistentRecordChunk(id, owners = this._persistentRecordChunksByDictionary.values()) {
        for (const chunks of owners) {
            let low = 0;
            let high = chunks.length - 1;
            while (low <= high) {
                const middle = (low + high) >>> 1;
                const chunk = chunks[middle];
                if (id < chunk.firstId) {
                    high = middle - 1;
                } else if (id >= (chunk.firstId + chunk.count)) {
                    low = middle + 1;
                } else {
                    return chunk;
                }
            }
        }
        return null;
    }

    /**
     * @param {Iterable<number>} ids
     * @param {ExactLookupView|null} [view=null]
     * @returns {Promise<Map<number, TermRecord>>}
     */
    async getByIdsAsync(ids, view = null) {
        const idList = [...new Set(ids)];
        if (view !== null && !view.isCurrent()) { return new Map(); }
        const result = this.getByIds(idList);
        const owners = view === null ? void 0 : [view.chunks, ...this._persistentRecordChunksByDictionary.values()];
        if (view !== null) {
            for (const [id, record] of result) {
                if (record.dictionary === view.dictionaryName) { result.delete(id); }
            }
        }
        /** @type {Map<ReturnType<TermRecordOpfsStore['_findPersistentRecordChunk']>, number[]>} */
        const idsByChunk = new Map();
        for (const id of idList) {
            if (result.has(id)) { continue; }
            const chunk = this._findPersistentRecordChunk(id, owners);
            if (chunk === null) { continue; }
            const chunkIds = idsByChunk.get(chunk);
            if (typeof chunkIds === 'undefined') {
                idsByChunk.set(chunk, [id]);
            } else {
                chunkIds.push(id);
            }
        }
        const chunkEntries = [...idsByChunk];
        for (const [chunk, chunkIds] of chunkEntries) {
            if (chunk === null) { continue; }
            if (
                this.getDictionaryHealth(chunk.dictionaryName).status === 'reimportRequired' ||
                (view?.dictionaryName !== chunk.dictionaryName && !(this._persistentRecordChunksByDictionary.get(chunk.dictionaryName) ?? []).includes(chunk))
            ) { continue; }
            const compactFields = chunk.compactRecordFields;
            const fieldsView = compactFields === null ?
                new DataView(
                    chunk.recordFields.buffer,
                    chunk.recordFields.byteOffset,
                    chunk.recordFields.byteLength,
                ) :
                null;
            for (const id of chunkIds) {
                const ordinal = id - chunk.firstId;
                const fieldsOffset = ordinal * (
                    chunk.recordFieldsFormat === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_FLOAT64_SCORE ?
                        FLOAT64_SCORE_RECORD_FIELDS_BYTES :
                        LOOKUP_INDEX_RECORD_FIELDS_BYTES
                );
                const expressionBytes = getPersistedTermKeyBytes(chunk.lookupIndex, ordinal, 'expression');
                if (expressionBytes === null) { continue; }
                const readingBytes = getPersistedTermKeyBytes(chunk.lookupIndex, ordinal, 'reading');
                let contentOffsetDelta;
                let rawContentLength;
                let score;
                if (compactFields === null) {
                    const viewFields = /** @type {DataView} */ (fieldsView);
                    contentOffsetDelta = viewFields.getUint32(fieldsOffset, true);
                    rawContentLength = viewFields.getUint32(fieldsOffset + 4, true);
                    score = chunk.recordFieldsFormat === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_FLOAT64_SCORE ?
                        viewFields.getFloat64(fieldsOffset + 8, true) :
                        viewFields.getInt32(fieldsOffset + 8, true);
                } else {
                    ({contentOffsetDelta, rawContentLength, score} = readCompactRecordFieldAt(compactFields, ordinal));
                }
                const entryContentOffset = contentOffsetDelta === U32_NULL ?
                    -1 :
                    chunk.contentOffsetBase + contentOffsetDelta;
                const expression = this._textDecoder.decode(expressionBytes);
                const record = {
                    id,
                    dictionary: chunk.dictionaryName,
                    expression,
                    reading: readingBytes === null ? expression : this._textDecoder.decode(readingBytes),
                    expressionReverse: null,
                    readingReverse: null,
                    entryContentOffset,
                    entryContentLength: rawContentLength === (compactFields === null ? U32_NULL : U16_NULL) ? -1 : rawContentLength,
                    entryContentDictName: chunk.contentDictName,
                    score,
                    sequence: getPersistedTermSequence(chunk.lookupIndex, ordinal),
                };
                if (view?.dictionaryName !== chunk.dictionaryName) { this._storeRecord(record); }
                result.set(id, record);
            }
        }
        return result;
    }

    /**
     * @returns {number[]}
     */
    getAllIds() {
        return [...this._recordsById.keys()].sort((a, b) => a - b);
    }

    /**
     * Keep import batches bounded: authoritative records and lookup keys are
     * already encoded into OPFS by the append owner. Retaining each record here
     * pins parser buffers and millions of row objects until publication.
     * Non-import appends and in-memory test stores retain their existing cache.
     * @param {TermRecord} record
     */
    _cacheAppendedRecord(record) {
        if (this._importSessionActive && this._recordsDirectoryHandle !== null) {
            this._reloadFromShardsAfterImport = true;
            this._loadedDictionaryNames.delete(record.dictionary);
            this._allShardContentsLoaded = false;
            return;
        }
        this._storeRecord(record);
        this._loadedDictionaryNames.add(record.dictionary);
    }

    /**
     * @param {TermRecord} record
     * @returns {boolean} Whether the record must be added to its dictionary indexes.
     */
    _storeRecord(record) {
        const existing = this._recordsById.get(record.id);
        this._recordsById.set(record.id, record);
        if (typeof existing !== 'undefined') {
            if (existing.dictionary !== record.dictionary) {
                this._markRecordIdsStale(existing.dictionary);
                this._markRecordIdsStale(record.dictionary);
                let ids = this._recordIdsByDictionary.get(record.dictionary);
                if (typeof ids === 'undefined') {
                    ids = [];
                    this._recordIdsByDictionary.set(record.dictionary, ids);
                }
                ids.push(record.id);
                return true;
            }
            return false;
        }
        this._getOrCreateRecordIdsForDictionary(record.dictionary).push(record.id);
        return true;
    }

    /**
     * @param {string} dictionaryName
     * @returns {number[]}
     */
    _getOrCreateRecordIdsForDictionary(dictionaryName) {
        let ids = this._recordIdsByDictionary.get(dictionaryName);
        if (typeof ids === 'undefined') {
            ids = [];
            this._recordIdsByDictionary.set(dictionaryName, ids);
        }
        return ids;
    }

    /**
     * @param {string} dictionaryName
     * @returns {{expression: Map<string, number[]>, reading: Map<string, number[]>, expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>, sequence: Map<number, number[]>}}
     */
    _getOrCreateDictionaryIndex(dictionaryName) {
        let index = this._indexByDictionary.get(dictionaryName);
        if (typeof index === 'undefined') {
            index = {
                expression: new Map(),
                reading: new Map(),
                expressionReverse: new Map(),
                readingReverse: new Map(),
                sequence: new Map(),
            };
            this._indexByDictionary.set(dictionaryName, index);
        }
        return index;
    }

    /**
     * @param {string} dictionaryName
     * @returns {number[]|undefined}
     */
    _getLiveRecordIdsForDictionary(dictionaryName) {
        const ids = this._recordIdsByDictionary.get(dictionaryName);
        if (typeof ids === 'undefined') {
            return void 0;
        }
        if (!this._recordIdStaleDictionaryNames.has(dictionaryName)) {
            return ids;
        }
        /** @type {Set<number>} */
        const seenIds = new Set();
        /** @type {number[]} */
        const compactedIds = [];
        const records = this._recordsById.getRawRecords();
        for (const id of ids) {
            if (seenIds.has(id)) { continue; }
            seenIds.add(id);
            const record = records[id];
            if (typeof record !== 'undefined' && record.dictionary === dictionaryName) {
                compactedIds.push(id);
            }
        }
        this._recordIdsByDictionary.set(dictionaryName, compactedIds);
        this._recordIdStaleDictionaryNames.delete(dictionaryName);
        return compactedIds;
    }

    /**
     * @param {number} id
     * @returns {boolean}
     */
    _deleteRecord(id) {
        const existing = this._recordsById.get(id);
        const deleted = this._recordsById.delete(id);
        if (deleted && typeof existing !== 'undefined') {
            this._markRecordIdsStale(existing.dictionary);
        }
        return deleted;
    }

    /**
     * @param {string} dictionaryName
     * @returns {void}
     */
    _markRecordIdsStale(dictionaryName) {
        if (dictionaryName.length > 0) {
            this._recordIdStaleDictionaryNames.add(dictionaryName);
        }
    }

    /**
     * @param {string} fromName
     * @param {string} toName
     * @param {number[]} renamedIds
     * @returns {void}
     */
    _renameRecordIdIndex(fromName, toName, renamedIds) {
        const existingFromIds = this._recordIdsByDictionary.get(fromName);
        if (typeof existingFromIds !== 'undefined') {
            this._recordIdsByDictionary.delete(fromName);
        }
        this._markRecordIdsStale(fromName);
        this._markRecordIdsStale(toName);
        let toIds = this._recordIdsByDictionary.get(toName);
        if (typeof toIds === 'undefined') {
            toIds = [];
            this._recordIdsByDictionary.set(toName, toIds);
        }
        for (const id of renamedIds) {
            toIds.push(id);
        }
    }

    /**
     * @param {number} count Number of IDs required by the pending append.
     * @returns {Promise<void>}
     * @throws {Error} If existing record IDs cannot be established from every authoritative container.
     * @throws {RangeError} If the pending append cannot fit in the persisted uint32 ID space.
     */
    async _ensureNextIdReadyForAppend(count) {
        if (!Number.isSafeInteger(count) || count <= 0) {
            throw new RangeError('Invalid term-record ID reservation count');
        }
        if (this._nextIdMayNeedShardScan && this._recordsDirectoryHandle !== null) {
            let maxId = this._nextId - 1;
            for (const state of this._shardStateByFileName.values()) {
                const indexFileName = `${state.fileName}${LOOKUP_INDEX_FILE_SUFFIX}`;
                let fileHandle;
                try {
                    fileHandle = await this._recordsDirectoryHandle.getFileHandle(indexFileName, {create: false});
                } catch (error) {
                    // An empty descriptor left by cleanup has no IDs to reserve.
                    // Any other unreadable/missing container leaves the maximum unknown.
                    if (state.fileLength === 0 && isStorageEntryNotFoundError(error)) {
                        continue;
                    }
                    throw new Error(`Cannot reserve term-record IDs: cannot open ${indexFileName}`, {cause: error});
                }
                const file = await fileHandle.getFile();
                if (file.size === 0 && state.fileLength === 0) { continue; }
                const descriptorFile = await state.fileHandle.getFile();
                if (
                    descriptorFile.size !== state.fileLength ||
                    descriptorFile.size < BINARY_HEADER_PREFIX_BYTES
                ) {
                    throw new Error(`Cannot reserve term-record IDs: invalid descriptor ${state.fileName}`);
                }
                const descriptorHeader = await this._readFileRange(
                    descriptorFile,
                    0,
                    BINARY_HEADER_PREFIX_BYTES,
                );
                if (
                    this._textDecoder.decode(descriptorHeader.subarray(0, BINARY_MAGIC_BYTES)) !==
                    BINARY_MAGIC_TEXT
                ) {
                    throw new Error(`Cannot reserve term-record IDs: invalid descriptor ${state.fileName}`);
                }
                const descriptorGenerationId = descriptorHeader.subarray(
                    BINARY_MAGIC_BYTES,
                    BINARY_HEADER_PREFIX_BYTES,
                );
                const shardMaxId = await this._scanPersistentIndexMaxRecordIdFile(
                    file,
                    state.fileLength,
                    descriptorGenerationId,
                );
                if (shardMaxId === null) {
                    throw new Error(`Cannot reserve term-record IDs: invalid container ${indexFileName}`);
                }
                maxId = Math.max(maxId, shardMaxId);
            }
            // Publish only after every authoritative shard has been inspected.
            // A failed scan remains retryable and must not consume an ID.
            this._nextId = Math.max(this._nextId, maxId + 1);
            this._nextIdMayNeedShardScan = false;
        }
        if (
            !Number.isSafeInteger(this._nextId) ||
            this._nextId <= 0 ||
            this._nextId > MAX_TERM_RECORD_ID ||
            count > (MAX_TERM_RECORD_ID - this._nextId + 1)
        ) {
            throw new RangeError('Term-record ID space is exhausted');
        }
    }

    /**
     * Scans only persisted index framing needed to establish the maximum ID.
     * Browser File objects support ranged reads, so payload/index bodies never
     * need to be materialized merely to reserve the next append ID.
     * @param {File} file
     * @param {number} expectedDescriptorFileLength
     * @param {Uint8Array} expectedGenerationId
     * @returns {Promise<number|null>}
     */
    async _scanPersistentIndexMaxRecordIdFile(file, expectedDescriptorFileLength, expectedGenerationId) {
        if (
            !Number.isSafeInteger(file.size) ||
            file.size < LOOKUP_INDEX_FILE_HEADER_BYTES ||
            !Number.isSafeInteger(expectedDescriptorFileLength) ||
            expectedDescriptorFileLength < 0 ||
            !(expectedGenerationId instanceof Uint8Array) ||
            expectedGenerationId.byteLength !== SHARD_GENERATION_BYTES
        ) {
            return null;
        }
        const slice = /** @type {unknown} */ (Reflect.get(file, 'slice'));
        if (typeof slice !== 'function') {
            const content = new Uint8Array(await file.arrayBuffer());
            if (content.byteLength < LOOKUP_INDEX_FILE_HEADER_BYTES) { return null; }
            const header = content.subarray(0, LOOKUP_INDEX_FILE_HEADER_BYTES);
            const headerView = new DataView(header.buffer, header.byteOffset, header.byteLength);
            let descriptorFileLength;
            try {
                descriptorFileLength = readSafeU64Le(headerView, 8);
            } catch (_) {
                return null;
            }
            if (
                this._textDecoder.decode(header.subarray(0, LOOKUP_INDEX_MAGIC_BYTES)) !== LOOKUP_INDEX_MAGIC_TEXT ||
                descriptorFileLength !== expectedDescriptorFileLength ||
                !bytesEqual(
                    header.subarray(24, LOOKUP_INDEX_FILE_HEADER_BYTES),
                    expectedGenerationId,
                )
            ) {
                return null;
            }
            return this._scanPersistentIndexMaxRecordId(content);
        }
        const header = await this._readFileRange(file, 0, LOOKUP_INDEX_FILE_HEADER_BYTES);
        if (this._textDecoder.decode(header.subarray(0, LOOKUP_INDEX_MAGIC_BYTES)) !== LOOKUP_INDEX_MAGIC_TEXT) {
            return null;
        }
        const headerView = new DataView(header.buffer, header.byteOffset, header.byteLength);
        let descriptorFileLength;
        try {
            descriptorFileLength = readSafeU64Le(headerView, 8);
        } catch (_) {
            return null;
        }
        const chunkCount = headerView.getUint32(16, true);
        const expectedRecordCount = headerView.getUint32(20, true);
        if (
            descriptorFileLength !== expectedDescriptorFileLength ||
            !bytesEqual(
                header.subarray(24, LOOKUP_INDEX_FILE_HEADER_BYTES),
                expectedGenerationId,
            ) ||
            chunkCount === 0 ||
            expectedRecordCount === 0 ||
            chunkCount > expectedRecordCount
        ) {
            return null;
        }
        const minimumIndexBytes = LOOKUP_INDEX_FILE_HEADER_BYTES +
        (chunkCount * MIN_LOOKUP_INDEX_CHUNK_BYTES);
        const maximumIndexBytes = Math.max(
            MAX_LOOKUP_INDEX_OVERHEAD_BYTES,
            Math.min(
                Number.MAX_SAFE_INTEGER,
                (expectedRecordCount * MAX_LOOKUP_INDEX_BYTES_PER_RECORD) + MAX_LOOKUP_INDEX_OVERHEAD_BYTES,
            ),
        );
        if (
            !Number.isSafeInteger(minimumIndexBytes) ||
            minimumIndexBytes > file.size ||
            file.size > maximumIndexBytes
        ) {
            return null;
        }

        let cursor = LOOKUP_INDEX_FILE_HEADER_BYTES;
        let maxId = 0;
        let recordCount = 0;
        for (let chunk = 0; chunk < chunkCount; ++chunk) {
            const chunkHeaderEnd = cursor + LOOKUP_INDEX_CHUNK_HEADER_BYTES;
            if (!Number.isSafeInteger(chunkHeaderEnd) || chunkHeaderEnd > file.size) { return null; }
            const chunkHeader = await this._readFileRange(file, cursor, chunkHeaderEnd);
            const view = new DataView(chunkHeader.buffer, chunkHeader.byteOffset, chunkHeader.byteLength);
            const firstId = view.getUint32(0, true);
            const count = view.getUint32(4, true);
            const payloadLength = view.getUint32(16, true);
            const recordFieldsFormat = view.getUint32(36, true);
            if (
                firstId <= 0 ||
                count === 0 ||
                (firstId + count - 1) > MAX_TERM_RECORD_ID ||
                recordCount > expectedRecordCount - count
            ) {
                return null;
            }
            maxId = Math.max(maxId, firstId + count - 1);
            recordCount += count;
            const recordFieldsOffset = chunkHeaderEnd + payloadLength;
            if (!Number.isSafeInteger(recordFieldsOffset) || recordFieldsOffset > file.size) { return null; }

            let recordFieldsLength;
            try {
                const headerBytes = getRecordFieldsHeaderBytes(recordFieldsFormat);
                if (headerBytes > 0) {
                    const compactHeaderEnd = recordFieldsOffset + headerBytes;
                    if (!Number.isSafeInteger(compactHeaderEnd) || compactHeaderEnd > file.size) { return null; }
                    const compactHeader = await this._readFileRange(file, recordFieldsOffset, compactHeaderEnd);
                    recordFieldsLength = getRecordFieldsByteLength(compactHeader, 0, count, recordFieldsFormat);
                } else {
                    recordFieldsLength = getRecordFieldsByteLength(EMPTY_BYTES, 0, count, recordFieldsFormat);
                }
            } catch (_) {
                return null;
            }
            cursor = recordFieldsOffset + recordFieldsLength;
            if (!Number.isSafeInteger(cursor) || cursor > file.size) { return null; }
        }
        return cursor === file.size && maxId > 0 && recordCount === expectedRecordCount ? maxId : null;
    }

    /**
     * @param {Uint8Array} content
     * @returns {number|null}
     */
    _scanPersistentIndexMaxRecordId(content) {
        if (content.byteLength < LOOKUP_INDEX_FILE_HEADER_BYTES) { return null; }
        if (this._textDecoder.decode(content.subarray(0, LOOKUP_INDEX_MAGIC_BYTES)) !== LOOKUP_INDEX_MAGIC_TEXT) {
            return null;
        }
        const view = new DataView(content.buffer, content.byteOffset, content.byteLength);
        const chunkCount = view.getUint32(16, true);
        let cursor = LOOKUP_INDEX_FILE_HEADER_BYTES;
        let maxId = 0;
        let recordCount = 0;
        for (let chunk = 0; chunk < chunkCount; ++chunk) {
            if ((cursor + LOOKUP_INDEX_CHUNK_HEADER_BYTES) > content.byteLength) { return null; }
            const firstId = view.getUint32(cursor, true);
            const count = view.getUint32(cursor + 4, true);
            const payloadLength = view.getUint32(cursor + 16, true);
            const recordFieldsFormat = view.getUint32(cursor + 36, true);
            if (firstId <= 0 || count === 0 || (firstId + count - 1) > 0xffffffff) { return null; }
            maxId = Math.max(maxId, firstId + count - 1);
            recordCount += count;
            const recordFieldsOffset = cursor + LOOKUP_INDEX_CHUNK_HEADER_BYTES + payloadLength;
            let recordFieldsLength;
            try {
                recordFieldsLength = getRecordFieldsByteLength(content, recordFieldsOffset, count, recordFieldsFormat);
            } catch (_) {
                return null;
            }
            cursor = recordFieldsOffset + recordFieldsLength;
            if (cursor > content.byteLength) { return null; }
        }
        return cursor === content.byteLength && maxId > 0 && recordCount === view.getUint32(20, true) ? maxId : null;
    }

    /**
     * @param {string} dictionaryName
     * @returns {Generator<TermRecord, void, void>}
     * @yields {TermRecord}
     */
    *_iterateRecordsForDictionary(dictionaryName) {
        const ids = this._getLiveRecordIdsForDictionary(dictionaryName);
        if (typeof ids !== 'undefined') {
            const records = this._recordsById.getRawRecords();
            for (const id of ids) {
                const record = records[id];
                if (typeof record !== 'undefined') {
                    yield record;
                }
            }
            return;
        }
        for (const record of this._recordsById.values()) {
            if (record.dictionary === dictionaryName) {
                yield record;
            }
        }
    }

    /**
     * @param {string} dictionaryName
     * @returns {{expression: Map<string, number[]>, reading: Map<string, number[]>, expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>, sequence: Map<number, number[]>}}
     */
    getDictionaryIndex(dictionaryName) {
        this._ensureIndexesReady();
        const existing = this._indexByDictionary.get(dictionaryName);
        if (typeof existing !== 'undefined') {
            if (
                existing.expression.size === 0 &&
                existing.reading.size === 0 &&
                this._hasRecordsForDictionary(dictionaryName)
            ) {
                this._indexByDictionary.delete(dictionaryName);
            } else {
                return existing;
            }
        }
        const created = {
            expression: new Map(),
            reading: new Map(),
            expressionReverse: new Map(),
            readingReverse: new Map(),
            sequence: new Map(),
        };
        this._addDictionaryRecordsToIndex(dictionaryName, created);
        if (
            created.expression.size === 0 &&
            created.reading.size === 0 &&
            this._hasRecordsForDictionary(dictionaryName)
        ) {
            this._rebuildIndexesFromRecords();
            const rebuilt = this._indexByDictionary.get(dictionaryName);
            if (typeof rebuilt !== 'undefined') {
                return rebuilt;
            }
        }
        this._indexByDictionary.set(dictionaryName, created);
        return created;
    }

    /**
     * @param {Iterable<string>} dictionaryNames
     * @returns {void}
     */
    ensureDictionaryIndexes(dictionaryNames) {
        this._ensureIndexesReady();
        /** @type {Set<string>} */
        const pending = new Set();
        for (const dictionaryName of dictionaryNames) {
            const name = `${dictionaryName}`;
            if (name.length === 0) { continue; }
            const existing = this._indexByDictionary.get(name);
            if (typeof existing === 'undefined') {
                pending.add(name);
            } else if (
                existing.expression.size === 0 &&
                existing.reading.size === 0 &&
                this._hasRecordsForDictionary(name)
            ) {
                this._indexByDictionary.delete(name);
                pending.add(name);
            }
        }
        if (pending.size === 0) { return; }
        if (pending.size === 1) {
            this.getDictionaryIndex(/** @type {string} */ ([...pending][0]));
            return;
        }

        /** @type {Map<string, {expression: Map<string, number[]>, reading: Map<string, number[]>, expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>, sequence: Map<number, number[]>}>} */
        const createdIndexes = new Map();
        for (const name of pending) {
            const index = {
                expression: new Map(),
                reading: new Map(),
                expressionReverse: new Map(),
                readingReverse: new Map(),
                sequence: new Map(),
            };
            createdIndexes.set(name, index);
            this._indexByDictionary.set(name, index);
        }
        for (const [name, index] of createdIndexes) {
            this._addDictionaryRecordsToIndex(name, index);
        }
        for (const [name, index] of createdIndexes) {
            if (
                index.expression.size === 0 &&
                index.reading.size === 0 &&
                this._hasRecordsForDictionary(name)
            ) {
                this._indexByDictionary.delete(name);
            }
        }
    }

    /**
     * @param {string} dictionaryName
     * @param {{expression: Map<string, number[]>, reading: Map<string, number[]>, expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>, sequence: Map<number, number[]>}} [index]
     * @returns {{expression: Map<string, number[]>, reading: Map<string, number[]>, expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>, sequence: Map<number, number[]>}}
     */
    ensureDictionaryReverseIndex(dictionaryName, index = this.getDictionaryIndex(dictionaryName)) {
        if (this._reverseIndexReady.has(index)) {
            return index;
        }
        index.expressionReverse.clear();
        index.readingReverse.clear();
        if (this._persistentIndexLoadedDictionaryNames.has(dictionaryName)) {
            for (const [expression, ids] of index.expression) {
                index.expressionReverse.set(this._reverseString(expression), ids);
            }
            for (const [reading, ids] of index.reading) {
                index.readingReverse.set(this._reverseString(reading), ids);
            }
        } else {
            this._addDictionaryRecordsToReverseIndex(dictionaryName, index);
        }
        this._reverseIndexReady.add(index);
        return index;
    }

    /**
     * @returns {string[]}
     */
    getShardFileNames() {
        return [...this._shardStateByFileName.keys()].sort((a, b) => a.localeCompare(b));
    }

    /**
     * @param {string} dictionaryName
     * @returns {boolean}
     */
    _hasRecordsForDictionary(dictionaryName) {
        if ((this._persistentRecordChunksByDictionary.get(dictionaryName)?.length ?? 0) > 0) {
            return true;
        }
        const ids = this._recordIdsByDictionary.get(dictionaryName);
        if (typeof ids !== 'undefined') {
            for (const id of ids) {
                const record = this._recordsById.get(id);
                if (typeof record !== 'undefined' && record.dictionary === dictionaryName) {
                    return true;
                }
            }
            return false;
        }
        for (const record of this._recordsById.values()) {
            if (record.dictionary === dictionaryName) {
                return true;
            }
        }
        return false;
    }

    /**
     * @param {number} id
     * @returns {TermRecord|undefined}
     */
    getById(id) {
        const record = this._recordsById.get(id);
        if (typeof record !== 'undefined') { this._ensureDecodedRecordStrings(record); }
        return record;
    }

    /**
     * @param {string} dictionaryName
     * @returns {Promise<boolean>}
     */
    async _tryLoadPersistentDictionaryIndex(dictionaryName) {
        const globalGeneration = this._persistentLookupGeneration;
        const dictionaryGeneration = this._getPersistentLookupGeneration(dictionaryName);
        const isCurrent = () => this._isPersistentLookupGenerationCurrent(
            dictionaryName,
            globalGeneration,
            dictionaryGeneration,
        );
        if (!isCurrent()) { return false; }
        if (this._persistentIndexLoadedDictionaryNames.has(dictionaryName)) {
            this._setDictionaryHealth(dictionaryName, 'available');
            return isCurrent();
        }
        const existing = this._persistentIndexLoadPromiseByDictionary.get(dictionaryName);
        if (typeof existing !== 'undefined') {
            const loaded = await existing;
            return isCurrent() && loaded;
        }
        const load = (async () => {
            for (let attempt = 0; attempt < STORAGE_READ_RETRY_COUNT; ++attempt) {
                if (!isCurrent()) { return false; }
                const loaded = await this._loadPersistentDictionaryIndex(
                    dictionaryName,
                    globalGeneration,
                    dictionaryGeneration,
                );
                if (!isCurrent()) { return false; }
                if (loaded) { return true; }
                if (this._persistentIndexFailureByDictionary.get(dictionaryName)?.kind !== 'transient') {
                    break;
                }
                await new Promise((resolve) => { setTimeout(resolve, 0); });
            }
            return false;
        })();
        this._persistentIndexLoadPromiseByDictionary.set(dictionaryName, load);
        try {
            const loaded = await load;
            return isCurrent() && loaded;
        } finally {
            if (this._persistentIndexLoadPromiseByDictionary.get(dictionaryName) === load) {
                this._persistentIndexLoadPromiseByDictionary.delete(dictionaryName);
            }
        }
    }

    /**
     * @param {string} dictionaryName
     * @param {number} globalGeneration
     * @param {number} [dictionaryGeneration]
     * @returns {Promise<boolean>}
     */
    async _loadPersistentDictionaryIndex(
        dictionaryName,
        globalGeneration,
        dictionaryGeneration = this._getPersistentLookupGeneration(dictionaryName),
    ) {
        if (!this._isPersistentLookupGenerationCurrent(dictionaryName, globalGeneration, dictionaryGeneration)) { return false; }
        if (this._persistentIndexLoadedDictionaryNames.has(dictionaryName)) {
            this._setDictionaryHealth(dictionaryName, 'available');
            return true;
        }
        if (this._recordsDirectoryHandle === null) {
            this._recordPersistentIndexFailure(dictionaryName, 'transient', 'Term-record directory is unavailable');
            return false;
        }
        const states = this._getDictionaryShardStates(dictionaryName);
        if (states.length === 0) {
            this._recordPersistentIndexFailure(dictionaryName, 'missing', 'No term-record shards exist');
            return false;
        }
        const isCurrent = () => this._isPersistentLookupGenerationCurrent(dictionaryName, globalGeneration, dictionaryGeneration);
        let recordChunks;
        try {
            recordChunks = await this._readPersistentDictionaryIndex(this._recordsDirectoryHandle, dictionaryName, states, isCurrent);
        } catch (error) {
            if (isCurrent()) {
                this._recordPersistentIndexFailure(
                    dictionaryName,
                    error instanceof PersistentLookupIndexError ? error.kind : 'transient',
                    error instanceof Error ? error.message : String(error),
                );
            }
            return false;
        }
        if (recordChunks === null || !isCurrent() || !this._validatePersistentRecordIdOwnership(dictionaryName, recordChunks)) { return false; }
        this._indexByDictionary.delete(dictionaryName);
        this._persistentRecordChunksByDictionary.set(dictionaryName, recordChunks);
        if (this._exactLookupRoute?.dictionaryName === dictionaryName) {
            this._exactLookupRoute = null;
            void this._clearPrewarmedExactLookupRoute();
        }
        this._persistentIndexLoadedDictionaryNames.add(dictionaryName);
        this._persistentIndexFailureByDictionary.delete(dictionaryName);
        this._setDictionaryHealth(dictionaryName, 'available');
        return true;
    }

    /**
     * @param {FileSystemDirectoryHandle} directory
     * @param {string} dictionaryName
     * @param {TermRecordShardState[]} states
     * @param {() => boolean} isCurrent
     * @param {Map<TermRecordShardState, ExactLookupShardSelection>|null} [selection=null]
     * @param {Array<{bytes: Uint8Array, hash: number}>|null} [exactQueryKeys=null]
     * @returns {Promise<PersistentRecordChunk[]|null>}
     * @throws {Error} If any required part of the index cannot be verified.
     */
    async _readPersistentDictionaryIndex(directory, dictionaryName, states, isCurrent, selection = null, exactQueryKeys = null) {
        const needsNativeValidator = (
            selection === null || [...selection.values()].some(({chunks}) => chunks.length > 0)
        );
        const nativeValidator = needsNativeValidator && resolvedNativeLookupChecks === null ?
            getNativeLookupChecks() :
            null;
        /** @type {import('./term-lookup-native-validation.js').ValidateCompactIndex|null|undefined} */
        let validateCompact = needsNativeValidator ?
            (resolvedNativeLookupChecks !== null ? resolvedNativeLookupChecks.validate : void 0) :
            null;
        let checksum = needsNativeValidator && resolvedNativeLookupChecks !== null ?
            resolvedNativeLookupChecks.checksum :
            hashLookupIndexBytes;
        /** @type {PersistentRecordChunk[]} */
        const recordChunks = [];
        /** @type {Awaited<ReturnType<TermRecordOpfsStore['_openRangedLookupIndexReader']>>} */
        let rangedReader = null;
        // For multi-shard scoped exact lookups, open shard snapshots and read
        // their fixed file headers concurrently instead of serializing OPFS
        // round-trips across shards. All validation still runs in shard order.
        /** @type {Map<TermRecordShardState, {indexFileHandle?: FileSystemFileHandle, recordFile?: File, indexFile?: File, indexHeader?: Uint8Array, recordHeader?: Uint8Array, error?: unknown}>|null} */
        let prefetchedShards = null;
        const hasPrewarmedRoute = (
            selection !== null &&
            this._prewarmedExactLookupRoute !== null &&
            this._prewarmedExactLookupRoute.route === this._exactLookupRoute
        );
        /** @type {Map<TermRecordShardState, Promise<FileSystemSyncAccessHandle|null>>} */
        const preopenedRangedAccessByState = new Map();
        /** @type {Set<Promise<void>>} */
        const pendingPreopenedAccessCloses = new Set();
        /** @type {Promise<FileSystemSyncAccessHandle|null>|null} */
        let currentPreopenedAccessPromise = null;
        /** @param {Promise<FileSystemSyncAccessHandle|null>|null} accessPromise */
        const scheduleClosePreopenedAccess = (accessPromise) => {
            if (accessPromise === null) { return; }
            const closePromise = accessPromise.then((handle) => {
                try {
                    handle?.close();
                } catch (_) {
                    // Ignore handle close failures during cleanup.
                }
            });
            pendingPreopenedAccessCloses.add(closePromise);
            void closePromise.finally(() => {
                pendingPreopenedAccessCloses.delete(closePromise);
            });
        };
        try {
            if (selection !== null) {
                for (const state of states) {
                    const selectedShard = selection.get(state);
                    const handle = selectedShard?.indexFileHandle ?? null;
                    let uncachedCount = 0;
                    if (typeof selectedShard !== 'undefined') {
                        for (const chunk of selectedShard.chunks) {
                            if (!(chunk.bytes instanceof Uint8Array)) { ++uncachedCount; }
                        }
                    }
                    if (
                        handle !== null &&
                        uncachedCount > MAX_FILE_SLICE_EXACT_SELECTION_CHUNKS &&
                        typeof handle.createSyncAccessHandle === 'function'
                    ) {
                        preopenedRangedAccessByState.set(
                            state,
                            /** @type {{createSyncAccessHandle: (options: {mode: 'read-only'}) => Promise<FileSystemSyncAccessHandle>}} */ (handle)
                                .createSyncAccessHandle({mode: 'read-only'})
                                .catch(() => null),
                        );
                    }
                }
            }
            if (selection !== null && states.length > 1 && !hasPrewarmedRoute) {
                prefetchedShards = new Map();
                await Promise.all(states.map(async (state) => {
                    const selectedShard = selection.get(state);
                    try {
                        let indexFileHandle = selectedShard?.indexFileHandle ?? null;
                        if (indexFileHandle === null) {
                            try {
                                indexFileHandle = await directory.getFileHandle(
                                    `${state.fileName}${LOOKUP_INDEX_FILE_SUFFIX}`,
                                    {create: false},
                                );
                            } catch (error) {
                                if (isStorageEntryNotFoundError(error)) {
                                    throw new PersistentLookupIndexError('missing', `Lookup index is missing for ${state.fileName}`, error);
                                }
                                throw error;
                            }
                        }
                        let recordFile;
                        let indexFile;
                        try {
                            [recordFile, indexFile] = await Promise.all([
                                state.fileHandle.getFile(),
                                indexFileHandle.getFile(),
                            ]);
                        } catch (error) {
                            if (isStorageEntryNotFoundError(error)) {
                                throw new PersistentLookupIndexError(
                                    'invalid',
                                    `Term-record shard or lookup index disappeared for ${state.fileName}`,
                                    error,
                                );
                            }
                            throw error;
                        }
                        if (
                            recordFile.size >= (BINARY_HEADER_PREFIX_BYTES + 2) &&
                            indexFile.size >= LOOKUP_INDEX_FILE_HEADER_BYTES &&
                            typeof selectedShard !== 'undefined' &&
                            selectedShard.end === indexFile.size
                        ) {
                            const [indexHeader, recordHeader] = await Promise.all([
                                this._readFileRange(indexFile, 0, LOOKUP_INDEX_FILE_HEADER_BYTES),
                                this._readFileRange(recordFile, 0, BINARY_HEADER_PREFIX_BYTES),
                            ]);
                            prefetchedShards?.set(state, {indexFileHandle, recordFile, indexFile, indexHeader, recordHeader});
                        } else {
                            prefetchedShards?.set(state, {indexFileHandle, recordFile, indexFile});
                        }
                    } catch (error) {
                        prefetchedShards?.set(state, {error});
                    }
                }));
            }
            for (const state of states) {
                rangedReader?.close();
                rangedReader = null;
                const selectedShard = selection?.get(state);
                const prefetched = prefetchedShards?.get(state);
                if (typeof prefetched !== 'undefined' && 'error' in prefetched) {
                    throw prefetched.error;
                }
                // Retain a finalized file handle with the in-memory import route.
                // Both snapshots and all generation and integrity checks still run.
                let indexFileHandle = prefetched?.indexFileHandle ?? selectedShard?.indexFileHandle ?? null;
                if (indexFileHandle === null) {
                    try {
                        indexFileHandle = await directory.getFileHandle(
                            `${state.fileName}${LOOKUP_INDEX_FILE_SUFFIX}`,
                            {create: false},
                        );
                    } catch (error) {
                        if (isStorageEntryNotFoundError(error)) {
                            throw new PersistentLookupIndexError('missing', `Lookup index is missing for ${state.fileName}`, error);
                        }
                        throw error;
                    }
                }
                let recordFile = prefetched?.recordFile;
                let indexFile = prefetched?.indexFile;
                const prewarmedPromise = (
                    typeof recordFile === 'undefined' &&
                    selection !== null &&
                    this._prewarmedExactLookupRoute !== null &&
                    this._prewarmedExactLookupRoute.route === this._exactLookupRoute
                ) ?
                    (this._prewarmedExactLookupRoute.shards.get(state) ?? null) :
                    null;
                const prewarmed = prewarmedPromise !== null ? await prewarmedPromise : null;
                const existingPreopenedRangedAccess = preopenedRangedAccessByState.get(state) ?? null;
                preopenedRangedAccessByState.delete(state);
                let uncachedSelectedChunks = 0;
                if (typeof selectedShard !== 'undefined') {
                    for (const chunk of selectedShard.chunks) {
                        if (!(chunk.bytes instanceof Uint8Array)) { ++uncachedSelectedChunks; }
                    }
                }
                const needsRangedReaderForSelection = (
                    existingPreopenedRangedAccess === null &&
                    selection !== null &&
                    uncachedSelectedChunks > MAX_FILE_SLICE_EXACT_SELECTION_CHUNKS &&
                    typeof indexFileHandle.createSyncAccessHandle === 'function'
                );
                /** @type {Promise<FileSystemSyncAccessHandle|null>|null} */
                const preopenedRangedAccessPromise = existingPreopenedRangedAccess ?? (needsRangedReaderForSelection ?
                    /** @type {{createSyncAccessHandle: (options: {mode: 'read-only'}) => Promise<FileSystemSyncAccessHandle>}} */ (indexFileHandle)
                        .createSyncAccessHandle({mode: 'read-only'})
                        .catch(() => null) :
                    null);
                currentPreopenedAccessPromise = preopenedRangedAccessPromise;
                const closePreopenedAccess = () => {
                    if (currentPreopenedAccessPromise === preopenedRangedAccessPromise) {
                        currentPreopenedAccessPromise = null;
                    }
                    scheduleClosePreopenedAccess(preopenedRangedAccessPromise);
                };
                if (typeof recordFile === 'undefined' || typeof indexFile === 'undefined') {
                    if (prewarmed !== null) {
                        recordFile = prewarmed.recordFile;
                        indexFile = prewarmed.indexFile;
                    } else {
                        try {
                            [recordFile, indexFile] = await Promise.all([
                                state.fileHandle.getFile(),
                                indexFileHandle.getFile(),
                            ]);
                        } catch (error) {
                            closePreopenedAccess();
                            if (isStorageEntryNotFoundError(error)) {
                                throw new PersistentLookupIndexError(
                                    'invalid',
                                    `Term-record shard or lookup index disappeared for ${state.fileName}`,
                                    error,
                                );
                            }
                            throw error;
                        }
                    }
                }
                if (recordFile.size < (BINARY_HEADER_PREFIX_BYTES + 2) || indexFile.size < LOOKUP_INDEX_FILE_HEADER_BYTES) {
                    closePreopenedAccess();
                    throw new PersistentLookupIndexError('invalid', `Lookup index is truncated for ${state.fileName}`);
                }
                if (selection !== null && (
                    typeof selectedShard === 'undefined' || selectedShard.end !== indexFile.size
                )) {
                    closePreopenedAccess();
                    throw new PersistentLookupIndexError('invalid', `Lookup index does not match the import route for ${state.fileName}`);
                }
                // Read small indexes in one pass. For larger files, check the
                // descriptor before prefetching a bounded window of chunks.
                const shouldReadWholeIndex = selection === null && indexFile.size <= MAX_SINGLE_LOOKUP_INDEX_READ_BYTES;
                const initialReadLength = shouldReadWholeIndex ? indexFile.size : LOOKUP_INDEX_FILE_HEADER_BYTES;
                // Only native OPFS File snapshots take the cache path. Opaque
                // File-like test doubles use the existing reader so their
                // contents are still validated on every route attempt.
                const hasNativeFileSnapshot = (
                    typeof File !== 'undefined' &&
                    indexFile instanceof File
                );
                const hasCachedSelection = (
                    hasNativeFileSnapshot &&
                    selection !== null &&
                    uncachedSelectedChunks === 0 &&
                    typeof selectedShard !== 'undefined'
                );
                const useParallelFileSliceSelection = (
                    hasNativeFileSnapshot &&
                    selection !== null &&
                    uncachedSelectedChunks > 0 &&
                    uncachedSelectedChunks <= MAX_FILE_SLICE_EXACT_SELECTION_CHUNKS &&
                    typeof selectedShard !== 'undefined'
                );
                if (!shouldReadWholeIndex && !hasCachedSelection && !useParallelFileSliceSelection) {
                    currentPreopenedAccessPromise = null;
                    rangedReader = await this._openRangedLookupIndexReader(
                        indexFileHandle,
                        indexFile,
                        selection === null,
                        preopenedRangedAccessPromise,
                    );
                } else {
                    closePreopenedAccess();
                }
                /** @type {Map<string, Promise<Uint8Array>>|null} */
                let prefetchedUncachedRanges = null;
                if (useParallelFileSliceSelection && typeof selectedShard !== 'undefined') {
                    prefetchedUncachedRanges = new Map();
                    for (const chunk of selectedShard.chunks) {
                        if (chunk.bytes instanceof Uint8Array) { continue; }
                        if (
                            !Number.isSafeInteger(chunk.start) ||
                            !Number.isSafeInteger(chunk.end) ||
                            chunk.start < LOOKUP_INDEX_FILE_HEADER_BYTES ||
                            chunk.end <= chunk.start ||
                            chunk.end > indexFile.size
                        ) {
                            continue;
                        }
                        const rangeKey = `${chunk.start}:${chunk.end}`;
                        if (!prefetchedUncachedRanges.has(rangeKey)) {
                            const readPromise = this._readFileRange(indexFile, chunk.start, chunk.end);
                            void readPromise.catch(() => {});
                            prefetchedUncachedRanges.set(rangeKey, readPromise);
                        }
                    }
                }
                const hasPartialCachedSelection = (
                    hasNativeFileSnapshot &&
                    selection !== null &&
                    selectedShard?.chunks.some(({bytes}) => bytes instanceof Uint8Array) === true
                );
                const readIndexBytes = (/** @type {number} */ start, /** @type {number} */ end) => {
                    /** @type {ExactLookupCachedChunk|null} */
                    let cachedChunk = null;
                    if (hasPartialCachedSelection) {
                        cachedChunk = selectedShard?.chunks.find((chunk) => (
                            chunk.bytes instanceof Uint8Array && chunk.start <= start && chunk.end >= end
                        )) ?? null;
                    }
                    if (cachedChunk?.bytes instanceof Uint8Array) {
                        return cachedChunk.bytes.subarray(start - cachedChunk.start, end - cachedChunk.start);
                    }
                    if (prefetchedUncachedRanges !== null) {
                        const prefetchedRange = prefetchedUncachedRanges.get(`${start}:${end}`);
                        if (typeof prefetchedRange !== 'undefined') {
                            prefetchedUncachedRanges.delete(`${start}:${end}`);
                            return prefetchedRange;
                        }
                    }
                    return rangedReader?.read(start, end) ?? this._readFileRange(indexFile, start, end);
                };
                const [indexRead, recordHeader] = (
                    typeof prefetched?.indexHeader !== 'undefined' &&
                    typeof prefetched?.recordHeader !== 'undefined' &&
                    !shouldReadWholeIndex
                ) ?
                    [prefetched.indexHeader, prefetched.recordHeader] :
                    (prewarmed !== null && !shouldReadWholeIndex && initialReadLength === LOOKUP_INDEX_FILE_HEADER_BYTES ?
                        [prewarmed.indexHeader, prewarmed.recordHeader] :
                        await Promise.all([
                            shouldReadWholeIndex ?
                                this._readWholeLookupIndex(indexFileHandle, indexFile) :
                                readIndexBytes(0, initialReadLength),
                            this._readFileRange(recordFile, 0, BINARY_HEADER_PREFIX_BYTES),
                        ]));
                if (indexRead.byteLength !== initialReadLength) {
                    throw new PersistentLookupIndexError('transient', `Short lookup index read for ${state.fileName}`);
                }
                // Retain a bounded window over large immutable index snapshots.
                // Use the chunk start as the origin so its fields header and
                // body share the same window even when a chunk crosses a boundary.
                let window = indexRead;
                let windowStart = 0;
                let selectedChunkEnd = 0;
                const readIndexRange = async (/** @type {number} */ start, /** @type {number} */ end, /** @type {number} */ chunkStart) => {
                    if (start < windowStart || end > windowStart + window.byteLength) {
                        const readEnd = selectedChunkEnd || Math.min(indexFile.size, Math.max(chunkStart + LOOKUP_INDEX_READ_AHEAD_BYTES, end));
                        if (end > readEnd) {
                            throw new PersistentLookupIndexError('invalid', `Lookup index chunk exceeds its import range for ${state.fileName}`);
                        }
                        const bytes = await readIndexBytes(chunkStart, readEnd);
                        if (bytes.byteLength !== readEnd - chunkStart) {
                            throw new PersistentLookupIndexError('transient', `Short lookup index read for ${state.fileName}`);
                        }
                        window = bytes;
                        windowStart = chunkStart;
                    }
                    return window.subarray(start - windowStart, end - windowStart);
                };
                const indexHeader = shouldReadWholeIndex ?
                    indexRead.subarray(0, LOOKUP_INDEX_FILE_HEADER_BYTES) :
                    indexRead;
                if (!isCurrent()) { return null; }
                const headerView = new DataView(indexHeader.buffer, indexHeader.byteOffset, indexHeader.byteLength);
                if (this._textDecoder.decode(indexHeader.subarray(0, LOOKUP_INDEX_MAGIC_BYTES)) !== LOOKUP_INDEX_MAGIC_TEXT) {
                    throw new PersistentLookupIndexError('invalid', `Lookup index header is invalid for ${state.fileName}`);
                }
                if (this._textDecoder.decode(recordHeader.subarray(0, BINARY_MAGIC_BYTES)) !== BINARY_MAGIC_TEXT) {
                    throw new PersistentLookupIndexError('invalid', `Term-record shard header is invalid for ${state.fileName}`);
                }
                const recordGenerationId = recordHeader.subarray(BINARY_MAGIC_BYTES, BINARY_HEADER_PREFIX_BYTES);
                const indexGenerationId = indexHeader.subarray(24, LOOKUP_INDEX_FILE_HEADER_BYTES);
                if (!bytesEqual(recordGenerationId, indexGenerationId)) {
                    throw new PersistentLookupIndexError('invalid', `Lookup index generation does not match ${state.fileName}`);
                }
                if (typeof selectedShard !== 'undefined') {
                    if (!bytesEqual(recordGenerationId, selectedShard.generationId)) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index generation does not match the import route for ${state.fileName}`);
                    }
                } else {
                    state.generationId = new Uint8Array(recordGenerationId);
                }
                let expectedDescriptorFileLength;
                try {
                    expectedDescriptorFileLength = readSafeU64Le(headerView, 8);
                } catch (error) {
                    throw new PersistentLookupIndexError(
                        'invalid',
                        `Lookup index record length is invalid for ${state.fileName}`,
                        error,
                    );
                }
                const chunkCount = headerView.getUint32(16, true);
                const expectedRecordCount = headerView.getUint32(20, true);
                if (expectedDescriptorFileLength !== recordFile.size || chunkCount === 0 || expectedRecordCount === 0) {
                    throw new PersistentLookupIndexError('invalid', `Lookup index metadata does not match ${state.fileName}`);
                }
                const minimumIndexBytes = LOOKUP_INDEX_FILE_HEADER_BYTES +
                (chunkCount * MIN_LOOKUP_INDEX_CHUNK_BYTES);
                const maximumIndexBytes = Math.max(
                    MAX_LOOKUP_INDEX_OVERHEAD_BYTES,
                    Math.min(
                        Number.MAX_SAFE_INTEGER,
                        (expectedRecordCount * MAX_LOOKUP_INDEX_BYTES_PER_RECORD) + MAX_LOOKUP_INDEX_OVERHEAD_BYTES,
                    ),
                );
                if (
                    !Number.isSafeInteger(minimumIndexBytes) ||
                    minimumIndexBytes > indexFile.size ||
                    indexFile.size > maximumIndexBytes
                ) {
                    throw new PersistentLookupIndexError('invalid', `Lookup index size is implausible for ${state.fileName}`);
                }
                if (typeof selectedShard !== 'undefined' && (
                    selectedShard.chunkCount !== chunkCount || selectedShard.recordCount !== expectedRecordCount
                )) {
                    throw new PersistentLookupIndexError('invalid', `Lookup index dimensions do not match the import route for ${state.fileName}`);
                }
                /** @type {Map<string, {baseHash: number, derivedHash: number, recordFieldsHash: number, chunk: PersistentRecordChunk}>|null} */
                let decodedExactCache = null;
                /** @type {Map<string, SortedFcDecodedCacheEntry>|null} */
                let sortedFcDecodedCache = null;
                if (
                    hasNativeFileSnapshot &&
                    selection !== null &&
                    exactQueryKeys !== null &&
                    this._exactLookupRoute !== null &&
                    this._exactLookupRoute.published &&
                    this._exactLookupRoute.dictionaryName === dictionaryName
                ) {
                    if (typeof this._exactLookupRoute.decodedExactCache === 'undefined') {
                        this._exactLookupRoute.decodedExactCache = new Map();
                    }
                    decodedExactCache = this._exactLookupRoute.decodedExactCache;
                    if (typeof this._exactLookupRoute.sortedFcDecodedCache === 'undefined') {
                        this._exactLookupRoute.sortedFcDecodedCache = new Map();
                    }
                    sortedFcDecodedCache = this._exactLookupRoute.sortedFcDecodedCache;
                }
                let cursor = LOOKUP_INDEX_FILE_HEADER_BYTES;
                let actualRecordCount = 0;
                const readChunkCount = selectedShard?.chunks.length ?? chunkCount;
                if (readChunkCount > 0 && typeof validateCompact === 'undefined') {
                    const checks = await nativeValidator;
                    if (!isCurrent()) { return null; }
                    validateCompact = checks?.validate ?? null;
                    checksum = checks?.checksum ?? hashLookupIndexBytes;
                }
                /** @type {{map: Map<number, {keyBytes?: Uint8Array, baseColumns?: Uint8Array, sortedFcBuckets?: Map<number, Uint8Array|import('./term-lookup-index.js').DecodedSortedFcBucket>, sortedFcBucketMatchCache?: import('./term-lookup-index.js').SortedFcBucketMatchCache, precomputedSortedFcColumns?: import('./term-lookup-index.js').PrecomputedSortedFcColumns|null, cachedCompactRecordFields?: CompactRecordFields|null, baseHash: number, baseVerified: true, recordFieldsBytes?: Uint8Array, recordFieldsHash?: number, recordFieldsVerified?: true}>|null}} */
                const predecodedZstdState = {map: null};
                /** @type {Map<number, {baseHash: number, recordFieldsHash?: number}>|null} */
                let verifiedChunkChecksums = null;
                if (
                    exactQueryKeys !== null &&
                    readChunkCount >= 1 &&
                    (hasPartialCachedSelection || prefetchedUncachedRanges !== null) &&
                    isTermContentZstdInitialized() &&
                    Object.hasOwn(zstdTermContent, 'getReadyTermContentDecodeWorkerCount') &&
                    Object.hasOwn(zstdTermContent, 'decompressTermContentZstdBatchParallel') &&
                    typeof zstdTermContent.getReadyTermContentDecodeWorkerCount === 'function' &&
                    typeof zstdTermContent.decompressTermContentZstdBatchParallel === 'function' &&
                    zstdTermContent.getReadyTermContentDecodeWorkerCount() > 0 &&
                    typeof selectedShard !== 'undefined'
                ) {
                    /** @type {Array<Uint8Array|null>} */
                    const resolvedChunkBytes = new Array(readChunkCount).fill(null);
                    /** @type {Array<Promise<void>>} */
                    const pendingRangeReads = [];
                    /** @type {number[]} */
                    const cachedIndices = [];
                    /** @type {number[]} */
                    const uncachedIndices = [];
                    for (let i = 0; i < readChunkCount; ++i) {
                        const chunk = selectedShard.chunks[i];
                        if (typeof chunk === 'undefined') { continue; }
                        if (
                            chunk.bytes instanceof Uint8Array &&
                            chunk.end - chunk.start === chunk.bytes.byteLength
                        ) {
                            resolvedChunkBytes[i] = chunk.bytes;
                            cachedIndices.push(i);
                            continue;
                        }
                        const rangeKey = `${chunk.start}:${chunk.end}`;
                        const rangePromise = prefetchedUncachedRanges?.get(rangeKey);
                        if (typeof rangePromise !== 'undefined') {
                            uncachedIndices.push(i);
                            pendingRangeReads.push(rangePromise.then((bytes) => {
                                if (bytes instanceof Uint8Array && chunk.end - chunk.start === bytes.byteLength) {
                                    resolvedChunkBytes[i] = bytes;
                                }
                            }).catch(() => {}));
                        }
                    }
                    /** @typedef {{chunkIndex: number, kind: 'keyBytes'|'baseColumns'|'sortedFcBucket'|'recordFields', bucketIndex?: number, baseHash: number, recordFieldsHash?: number, hasChunkWriterProof?: boolean, isCompactKana?: boolean, content: Uint8Array, dictName: null, verifyEnvelope: false, maxOutputSize: number}} PredecodeZstdJob */
                    /** @type {PredecodeZstdJob[]} */
                    const sortedFcBucketJobs = [];
                    /** @type {PredecodeZstdJob[]} */
                    const phase2Candidates = [];
                    /** @type {Array<{chunkIndex: number, payloadSlice: Uint8Array, hasChunkWriterProof: boolean, queryKeys: Array<{bytes: Uint8Array, hash: number}>}>} */
                    const sortedFcChunks = [];
                    verifiedChunkChecksums = new Map();
                    /** @param {number} i */
                    const inspectChunkForPredecode = (i) => {
                        const chunk = selectedShard.chunks[i];
                        const chunkBytes = resolvedChunkBytes[i];
                        if (
                            typeof chunk === 'undefined' ||
                            !(chunkBytes instanceof Uint8Array) ||
                            chunkBytes.byteLength < LOOKUP_INDEX_CHUNK_HEADER_BYTES ||
                            chunk.end - chunk.start !== chunkBytes.byteLength
                        ) {
                            return;
                        }
                        const view = new DataView(chunkBytes.buffer, chunkBytes.byteOffset, LOOKUP_INDEX_CHUNK_HEADER_BYTES);
                        const chunkRowCount = view.getUint32(4, true);
                        const payloadLength = view.getUint32(16, true);
                        const payloadEnd = LOOKUP_INDEX_CHUNK_HEADER_BYTES + payloadLength;
                        if (payloadEnd > chunkBytes.byteLength) { return; }
                        const payloadSlice = chunkBytes.subarray(LOOKUP_INDEX_CHUNK_HEADER_BYTES, payloadEnd);
                        let sections;
                        try {
                            sections = splitPersistedTermLookupIndex(payloadSlice);
                        } catch {
                            return;
                        }
                        const baseLength = view.getUint32(20, true);
                        const baseHash = view.getUint32(24, true);
                        const derivedHash = view.getUint32(28, true);
                        const recordFieldsHash = view.getUint32(32, true);
                        const formatFlags = view.getUint32(36, true);
                        if (sections.base.byteLength !== baseLength || checksum(sections.base) !== baseHash) {
                            return;
                        }
                        /** @type {{baseHash: number, recordFieldsHash?: number}} */
                        const verifiedEntry = {baseHash};
                        verifiedChunkChecksums?.set(i, verifiedEntry);
                        const hasChunkWriterProof = (
                            chunk.bytes instanceof Uint8Array &&
                            hasPersistedTermLookupWriterProof(payloadSlice, chunk.bytes, baseHash, derivedHash)
                        );
                        const rfSlice = (
                            formatFlags === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD &&
                            payloadEnd + PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES <= chunkBytes.byteLength
                        ) ?
                            chunkBytes.subarray(payloadEnd) :
                            null;
                        const rfChecksumValid = (
                            rfSlice !== null &&
                            (rfSlice.byteOffset & 3) === 0 &&
                            checksum(rfSlice) === recordFieldsHash
                        );
                        if (rfChecksumValid) {
                            verifiedEntry.recordFieldsHash = recordFieldsHash;
                        }
                        const chunkDecodedCacheKey = sortedFcDecodedCache !== null ?
                            `${state.fileName}:${chunk.start}:${chunk.end}` :
                            null;
                        const rawCachedSortedFc = (
                            chunkDecodedCacheKey !== null &&
                            sortedFcDecodedCache !== null &&
                            sortedFcDecodedCache.size > 0
                        ) ?
                            sortedFcDecodedCache.get(chunkDecodedCacheKey) :
                            void 0;
                        const cachedSortedFc = (
                            typeof rawCachedSortedFc !== 'undefined' &&
                            (sections.derived.byteLength === 0 ? 0 : checksum(sections.derived)) === derivedHash
                        ) ?
                            rawCachedSortedFc :
                            void 0;
                        const validCachedSortedFc = (
                            typeof cachedSortedFc !== 'undefined' &&
                            cachedSortedFc.baseHash === baseHash &&
                            cachedSortedFc.derivedHash === derivedHash &&
                            cachedSortedFc.recordFieldsHash === recordFieldsHash &&
                            (rfSlice === null || rfChecksumValid)
                        ) ?
                            cachedSortedFc :
                            null;
                        if (validCachedSortedFc !== null) {
                            predecodedZstdState.map ??= new Map();
                            predecodedZstdState.map.set(i, {
                                baseHash,
                                baseVerified: true,
                                ...(validCachedSortedFc.baseColumns !== null ? {baseColumns: validCachedSortedFc.baseColumns} : {}),
                                sortedFcBuckets: new Map(validCachedSortedFc.sortedFcBuckets),
                                ...(validCachedSortedFc.compactRecordFields !== null ?
{
    cachedCompactRecordFields: validCachedSortedFc.compactRecordFields,
    recordFieldsHash,
    recordFieldsVerified: true,
} :
{}),
                            });
                        }
                        if (
                            rfChecksumValid &&
                            rfSlice !== null &&
                            (validCachedSortedFc === null || validCachedSortedFc.compactRecordFields === null)
                        ) {
                            const rfHdr = new Uint32Array(rfSlice.buffer, rfSlice.byteOffset, PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES / 4);
                            const rawRfLen = rfHdr[2];
                            const compRfLen = rfHdr[4];
                            const compRfEnd = PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES + compRfLen;
                            if (
                                rfHdr[0] === PACKED_ZSTD_RECORD_FIELDS_MAGIC &&
                                rfHdr[1] === chunkRowCount &&
                                rawRfLen > PACKED_RECORD_FIELDS_HEADER_BYTES &&
                                rawRfLen < chunkRowCount * LOOKUP_INDEX_RECORD_FIELDS_BYTES &&
                                rfHdr[3] === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD &&
                                compRfLen > 0 &&
                                compRfLen < rawRfLen &&
                                PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES + align4Bytes(compRfLen) === rfSlice.byteLength
                            ) {
                                let rfZeroPadded = true;
                                for (let p = compRfEnd; p < rfSlice.byteLength; ++p) {
                                    if (rfSlice[p] !== 0) {
                                        rfZeroPadded = false;
                                        break;
                                    }
                                }
                                if (rfZeroPadded) {
                                    phase2Candidates.push({
                                        chunkIndex: i,
                                        kind: 'recordFields',
                                        baseHash,
                                        recordFieldsHash,
                                        content: rfSlice.subarray(PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES, compRfEnd),
                                        dictName: null,
                                        verifyEnvelope: false,
                                        maxOutputSize: rawRfLen,
                                    });
                                }
                            }
                        }
                        const zstdInfo = inspectPersistedTermLookupZstdSections(payloadSlice);
                        if (zstdInfo !== null) {
                            if (zstdInfo.keyBytes !== null) {
                                phase2Candidates.push({
                                    chunkIndex: i,
                                    kind: 'keyBytes',
                                    baseHash,
                                    isCompactKana: zstdInfo.keyBytes.isCompactKana === true,
                                    content: zstdInfo.keyBytes.src,
                                    dictName: null,
                                    verifyEnvelope: false,
                                    maxOutputSize: zstdInfo.keyBytes.maxOutputSize,
                                });
                            }
                            if (zstdInfo.baseColumns !== null) {
                                phase2Candidates.push({
                                    chunkIndex: i,
                                    kind: 'baseColumns',
                                    baseHash,
                                    content: zstdInfo.baseColumns.src,
                                    dictName: null,
                                    verifyEnvelope: false,
                                    maxOutputSize: zstdInfo.baseColumns.maxOutputSize,
                                });
                            }
                            if (zstdInfo.keyBytes !== null || zstdInfo.baseColumns !== null) {
                                return;
                            }
                        }
                        const chunkQueryKeys = selectedShard?.chunks[i]?.queryKeys ?? exactQueryKeys;
                        const sortedFcInfo = inspectPersistedTermLookupSortedFcZstdJobs(payloadSlice, chunkQueryKeys, hasChunkWriterProof);
                        if (sortedFcInfo !== null) {
                            sortedFcChunks.push({chunkIndex: i, payloadSlice, hasChunkWriterProof, queryKeys: chunkQueryKeys});
                            for (const bucketJob of sortedFcInfo.buckets) {
                                if (validCachedSortedFc !== null && validCachedSortedFc.sortedFcBuckets.has(bucketJob.bucketIndex)) {
                                    continue;
                                }
                                sortedFcBucketJobs.push({
                                    chunkIndex: i,
                                    kind: 'sortedFcBucket',
                                    bucketIndex: bucketJob.bucketIndex,
                                    baseHash,
                                    hasChunkWriterProof,
                                    content: bucketJob.src,
                                    dictName: null,
                                    verifyEnvelope: false,
                                    maxOutputSize: bucketJob.maxOutputSize,
                                });
                            }
                            if (sortedFcInfo.baseColumns !== null && (validCachedSortedFc === null || validCachedSortedFc.baseColumns === null)) {
                                phase2Candidates.push({
                                    chunkIndex: i,
                                    kind: 'baseColumns',
                                    baseHash,
                                    content: sortedFcInfo.baseColumns.src,
                                    dictName: null,
                                    verifyEnvelope: false,
                                    maxOutputSize: sortedFcInfo.baseColumns.maxOutputSize,
                                });
                            }
                        }
                    };
                    /**
                     * @param {PredecodeZstdJob} job
                     * @param {Uint8Array} value
                     */
                    const recordPredecoded = (job, value) => {
                        if (job.kind === 'keyBytes' && job.isCompactKana === true) {
                            // Retain the compact bytes for the exact query's WASM scratch.
                            if (value.byteLength === 0 || value.byteLength > job.maxOutputSize) { return; }
                        } else if (value.byteLength !== job.maxOutputSize) {
                            return;
                        }
                        predecodedZstdState.map ??= new Map();
                        let entry = predecodedZstdState.map.get(job.chunkIndex);
                        if (typeof entry === 'undefined') {
                            entry = {baseHash: job.baseHash, baseVerified: true};
                            predecodedZstdState.map.set(job.chunkIndex, entry);
                        }
                        if (job.kind === 'keyBytes') {
                            entry.keyBytes = value;
                        } else if (job.kind === 'baseColumns') {
                            entry.baseColumns = value;
                        } else if (job.kind === 'sortedFcBucket' && typeof job.bucketIndex === 'number') {
                            entry.sortedFcBuckets ??= new Map();
                            entry.sortedFcBuckets.set(job.bucketIndex, value);
                        } else if (
                            job.kind === 'recordFields' &&
                            typeof job.recordFieldsHash === 'number'
                        ) {
                            entry.recordFieldsBytes = value;
                            entry.recordFieldsHash = job.recordFieldsHash;
                            entry.recordFieldsVerified = true;
                        }
                    };
                    for (const i of cachedIndices) { inspectChunkForPredecode(i); }
                    if (pendingRangeReads.length > 0) {
                        /** @type {PredecodeZstdJob[]} */
                        let earlyJobs = [];
                        let earlyBytes = 0;
                        if (sortedFcBucketJobs.length + phase2Candidates.length >= 2) {
                            earlyJobs = [...sortedFcBucketJobs, ...phase2Candidates];
                            for (const job of earlyJobs) { earlyBytes += job.content.byteLength; }
                        }
                        if (earlyJobs.length >= 2 && earlyBytes >= 128 * 1024) {
                            sortedFcBucketJobs.length = 0;
                            phase2Candidates.length = 0;
                            const [earlySettled] = await Promise.all([
                                zstdTermContent.decompressTermContentZstdBatchParallel(earlyJobs),
                                Promise.all(pendingRangeReads),
                            ]);
                            if (!isCurrent()) { return null; }
                            for (let j = 0; j < earlyJobs.length; ++j) {
                                const res = earlySettled[j];
                                if (res.status === 'fulfilled') {
                                    recordPredecoded(earlyJobs[j], res.value);
                                }
                            }
                        } else {
                            await Promise.all(pendingRangeReads);
                            if (!isCurrent()) { return null; }
                        }
                        for (const i of uncachedIndices) { inspectChunkForPredecode(i); }
                    }
                    let phase2Bytes = 0;
                    for (const job of phase2Candidates) { phase2Bytes += job.content.byteLength; }
                    let sortedFcBucketBytes = 0;
                    for (const job of sortedFcBucketJobs) { sortedFcBucketBytes += job.content.byteLength; }
                    const coalesceIntoOneWave = (
                        sortedFcChunks.length > 0 &&
                        phase2Bytes <= 128 * 1024 &&
                        sortedFcChunks.length <= 4 &&
                        sortedFcBucketJobs.length <= 12 &&
                        (sortedFcBucketJobs.length + phase2Candidates.length) >= 2 &&
                        (sortedFcBucketBytes + phase2Bytes) >= 128 * 1024
                    );
                    /** @type {Set<number>} */
                    const skippedFalsePositiveChunks = new Set();
                    if (coalesceIntoOneWave) {
                        const allJobs = [...sortedFcBucketJobs, ...phase2Candidates];
                        let totalBytes = 0;
                        for (const job of allJobs) { totalBytes += job.content.byteLength; }
                        if (allJobs.length >= 2 && totalBytes >= 128 * 1024) {
                            const settled = await zstdTermContent.decompressTermContentZstdBatchParallel(allJobs);
                            if (!isCurrent()) { return null; }
                            for (let j = 0; j < allJobs.length; ++j) {
                                const res = settled[j];
                                if (res.status === 'fulfilled') {
                                    recordPredecoded(allJobs[j], res.value);
                                }
                            }
                        } else if (allJobs.length > 0) {
                            for (const singleJob of allJobs) {
                                try {
                                    const decoded = decompressTermContentZstd(singleJob.content, null, {maxOutputSize: singleJob.maxOutputSize});
                                    recordPredecoded(singleJob, decoded);
                                } catch {
                                    // Fall back to standard path for this job.
                                }
                            }
                        }
                    } else {
                        // Phase 1: Decode tiny SORTED_FC key buckets first so Bloom
                        // false-positive retained chunks skip baseColumns and MRF6 Zstd.
                        if (sortedFcBucketJobs.length >= 2 && sortedFcBucketBytes >= 64 * 1024) {
                            const bucketSettled = await zstdTermContent.decompressTermContentZstdBatchParallel(sortedFcBucketJobs);
                            if (!isCurrent()) { return null; }
                            for (let j = 0; j < sortedFcBucketJobs.length; ++j) {
                                const res = bucketSettled[j];
                                if (res.status === 'fulfilled') {
                                    recordPredecoded(sortedFcBucketJobs[j], res.value);
                                }
                            }
                        } else if (sortedFcBucketJobs.length > 0) {
                            for (const singleJob of sortedFcBucketJobs) {
                                try {
                                    const decoded = decompressTermContentZstd(singleJob.content, null, {maxOutputSize: singleJob.maxOutputSize});
                                    recordPredecoded(singleJob, decoded);
                                } catch {
                                    // Fall back to standard path for this bucket.
                                }
                            }
                        }
                        /** @type {Set<number>} */
                        const skippedFalsePositiveRecordFieldsChunks = new Set();
                        for (const fcChunk of sortedFcChunks) {
                            const entry = predecodedZstdState.map?.get(fcChunk.chunkIndex);
                            const buckets = entry?.sortedFcBuckets;
                            if (typeof entry === 'undefined' || !(buckets instanceof Map)) { continue; }
                            entry.sortedFcBucketMatchCache ??= new Map();
                            if (!checkPredecodedSortedFcBucketMatch(fcChunk.payloadSlice, fcChunk.queryKeys, buckets, entry.sortedFcBucketMatchCache)) {
                                if (fcChunk.hasChunkWriterProof) {
                                    skippedFalsePositiveChunks.add(fcChunk.chunkIndex);
                                } else {
                                    skippedFalsePositiveRecordFieldsChunks.add(fcChunk.chunkIndex);
                                }
                            }
                        }
                        // Phase 2: Batch all remaining baseColumns, keyBytes, and MRF6
                        // recordFields across matching chunks (no readChunkCount cap).
                        /** @type {PredecodeZstdJob[]} */
                        const phase2Jobs = [];
                        let phase2CompressedBytes = 0;
                        for (const job of phase2Candidates) {
                            if (skippedFalsePositiveChunks.has(job.chunkIndex)) { continue; }
                            if (job.kind === 'recordFields' && skippedFalsePositiveRecordFieldsChunks.has(job.chunkIndex)) { continue; }
                            phase2Jobs.push(job);
                            phase2CompressedBytes += job.content.byteLength;
                        }
                        if (phase2Jobs.length >= 2 && phase2CompressedBytes >= 48 * 1024) {
                            const settled = await zstdTermContent.decompressTermContentZstdBatchParallel(phase2Jobs);
                            if (!isCurrent()) { return null; }
                            for (let j = 0; j < phase2Jobs.length; ++j) {
                                const res = settled[j];
                                if (res.status === 'fulfilled') {
                                    recordPredecoded(phase2Jobs[j], res.value);
                                }
                            }
                        } else if (phase2Jobs.length > 0) {
                            for (const singleJob of phase2Jobs) {
                                try {
                                    const decoded = decompressTermContentZstd(singleJob.content, null, {maxOutputSize: singleJob.maxOutputSize});
                                    recordPredecoded(singleJob, decoded);
                                } catch {
                                    // Fall back to standard path for this job.
                                }
                            }
                        }
                    }
                    // Phase 3: Plan and parallelize paired reading/expression bucket Zstd
                    // decodes across all matching SORTED_FC chunks so querySortedFcBaseExact
                    // avoids serial main-thread Zstd decompression.
                    // For one routed key in one chunk, let the exact reader fetch
                    // its paired keys on demand. Planning a second wave would
                    // parse the directory again even when only one bucket is missing.
                    const singleKey = sortedFcChunks.length === 1 && sortedFcChunks[0].queryKeys.length === 1;
                    if (!singleKey && sortedFcChunks.length > 0 && predecodedZstdState.map !== null) {
                        /** @type {PredecodeZstdJob[]} */
                        const pairedBucketJobs = [];
                        /** @type {Set<string>} */
                        const queuedPairedKeys = new Set();
                        for (const fcChunk of sortedFcChunks) {
                            if (skippedFalsePositiveChunks.has(fcChunk.chunkIndex)) { continue; }
                            const entry = predecodedZstdState.map.get(fcChunk.chunkIndex);
                            if (
                                typeof entry === 'undefined' ||
                                !(entry.baseColumns instanceof Uint8Array) ||
                                !(entry.sortedFcBuckets instanceof Map)
                            ) {
                                continue;
                            }
                            const plan = planSortedFcPairedBucketJobs({
                                payload: fcChunk.payloadSlice,
                                exactQueryKeys: fcChunk.queryKeys,
                                predecodedBaseColumns: entry.baseColumns,
                                predecodedBuckets: entry.sortedFcBuckets,
                                bucketMatchCache: entry.sortedFcBucketMatchCache ?? null,
                                skipRowValidation: fcChunk.hasChunkWriterProof,
                            });
                            if (plan === null) { continue; }
                            if (plan.precomputedColumns !== null) {
                                entry.precomputedSortedFcColumns = plan.precomputedColumns;
                            }
                            for (const bucketJob of plan.pairedBuckets) {
                                const key = `${fcChunk.chunkIndex}:${bucketJob.bucketIndex}`;
                                if (queuedPairedKeys.has(key)) { continue; }
                                queuedPairedKeys.add(key);
                                pairedBucketJobs.push({
                                    chunkIndex: fcChunk.chunkIndex,
                                    kind: 'sortedFcBucket',
                                    bucketIndex: bucketJob.bucketIndex,
                                    baseHash: entry.baseHash,
                                    hasChunkWriterProof: fcChunk.hasChunkWriterProof,
                                    content: bucketJob.src,
                                    dictName: null,
                                    verifyEnvelope: false,
                                    maxOutputSize: bucketJob.maxOutputSize,
                                });
                            }
                        }
                        if (pairedBucketJobs.length >= 2) {
                            let pairedCompressedBytes = 0;
                            for (const job of pairedBucketJobs) { pairedCompressedBytes += job.content.byteLength; }
                            if (pairedCompressedBytes >= 16 * 1024) {
                                const pairedSettled = await zstdTermContent.decompressTermContentZstdBatchParallel(pairedBucketJobs);
                                if (!isCurrent()) { return null; }
                                for (let j = 0; j < pairedBucketJobs.length; ++j) {
                                    const res = pairedSettled[j];
                                    if (res.status === 'fulfilled') {
                                        recordPredecoded(pairedBucketJobs[j], res.value);
                                    }
                                }
                            } else {
                                for (const job of pairedBucketJobs) {
                                    try {
                                        const decoded = decompressTermContentZstd(job.content, null, {maxOutputSize: job.maxOutputSize});
                                        recordPredecoded(job, decoded);
                                    } catch {
                                        // Fall back to standard path for this bucket.
                                    }
                                }
                            }
                        }
                    }
                }
                for (let chunkIndex = 0; chunkIndex < readChunkCount; ++chunkIndex) {
                    const selectedChunk = selectedShard?.chunks[chunkIndex];
                    selectedChunkEnd = selectedChunk?.end ?? 0;
                    const chunkHeaderStart = selectedChunk?.start ?? cursor;
                    const cachedChunkBytes = (
                        hasPartialCachedSelection &&
                        selectedChunk?.bytes instanceof Uint8Array &&
                        selectedChunk.bytes.byteLength >= LOOKUP_INDEX_CHUNK_HEADER_BYTES &&
                        selectedChunk.end - selectedChunk.start === selectedChunk.bytes.byteLength
                    ) ?
                        selectedChunk.bytes :
                        null;
                    const decodedCacheKey = (decodedExactCache !== null && typeof selectedChunk !== 'undefined') ?
                        `${state.fileName}:${chunkHeaderStart}:${selectedChunkEnd}` :
                        null;
                    const chunkHeaderEnd = chunkHeaderStart + LOOKUP_INDEX_CHUNK_HEADER_BYTES;
                    if (!Number.isSafeInteger(chunkHeaderEnd) || chunkHeaderEnd > indexFile.size) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index chunk header is truncated for ${state.fileName}`);
                    }
                    const chunkHeader = cachedChunkBytes !== null ?
                        cachedChunkBytes.subarray(0, LOOKUP_INDEX_CHUNK_HEADER_BYTES) :
                        (shouldReadWholeIndex ?
                            indexRead.subarray(chunkHeaderStart, chunkHeaderEnd) :
                            await readIndexRange(chunkHeaderStart, chunkHeaderEnd, chunkHeaderStart));
                    if (!isCurrent()) { return null; }
                    if (typeof selectedChunk !== 'undefined' && !bytesEqual(chunkHeader, selectedChunk.header)) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index chunk header does not match the import route for ${state.fileName}`);
                    }
                    const chunkView = new DataView(chunkHeader.buffer, chunkHeader.byteOffset, chunkHeader.byteLength);
                    const firstId = chunkView.getUint32(0, true);
                    const count = chunkView.getUint32(4, true);
                    let contentOffsetBase;
                    try {
                        contentOffsetBase = readSafeU64Le(chunkView, 8);
                    } catch (error) {
                        throw new PersistentLookupIndexError(
                            'invalid',
                            `Lookup index content offset base is invalid for ${state.fileName}`,
                            error,
                        );
                    }
                    const payloadLength = chunkView.getUint32(16, true);
                    const baseLength = chunkView.getUint32(20, true);
                    const baseHash = chunkView.getUint32(24, true);
                    const derivedHash = chunkView.getUint32(28, true);
                    const recordFieldsHash = chunkView.getUint32(32, true);
                    const formatFlags = chunkView.getUint32(36, true);
                    const payloadStart = chunkHeaderEnd;
                    const recordFieldsStart = payloadStart + payloadLength;
                    if (
                        firstId <= 0 ||
                        count === 0 ||
                        (firstId + count - 1) > 0xffffffff ||
                        baseLength === 0 ||
                        baseLength + 16 > payloadLength ||
                        !isValidRecordFieldsFormat(formatFlags) ||
                        !Number.isSafeInteger(recordFieldsStart) ||
                        recordFieldsStart > indexFile.size
                    ) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index chunk metadata is invalid for ${state.fileName}`);
                    }
                    let recordFieldsHeader = EMPTY_BYTES;
                    const recordFieldsHeaderBytes = getRecordFieldsHeaderBytes(formatFlags);
                    if (recordFieldsHeaderBytes > 0) {
                        const compactHeaderEnd = recordFieldsStart + recordFieldsHeaderBytes;
                        if (!Number.isSafeInteger(compactHeaderEnd) || compactHeaderEnd > indexFile.size) {
                            throw new PersistentLookupIndexError('invalid', `Compact term-record fields header is truncated for ${state.fileName}`);
                        }
                        // Keep I/O outside the format-validation catch. A failed
                        // snapshot read is retryable, not evidence for repair.
                        if (cachedChunkBytes !== null && recordFieldsStart >= chunkHeaderStart && compactHeaderEnd <= selectedChunkEnd) {
                            recordFieldsHeader = cachedChunkBytes.subarray(recordFieldsStart - chunkHeaderStart, compactHeaderEnd - chunkHeaderStart);
                        } else if (shouldReadWholeIndex) {
                            recordFieldsHeader = indexRead.subarray(recordFieldsStart, compactHeaderEnd);
                        } else if (recordFieldsStart >= windowStart && compactHeaderEnd <= windowStart + window.byteLength) {
                            recordFieldsHeader = window.subarray(recordFieldsStart - windowStart, compactHeaderEnd - windowStart);
                        } else {
                            recordFieldsHeader = await readIndexRange(recordFieldsStart, compactHeaderEnd, chunkHeaderStart);
                        }
                    }
                    let recordFieldsLength;
                    try {
                        recordFieldsLength = getRecordFieldsByteLength(recordFieldsHeader, 0, count, formatFlags);
                    } catch (error) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index record fields are invalid for ${state.fileName}`, error);
                    }
                    const chunkBodyEnd = recordFieldsStart + recordFieldsLength;
                    if (!Number.isSafeInteger(chunkBodyEnd) || chunkBodyEnd > indexFile.size || (selectedChunkEnd !== 0 && chunkBodyEnd !== selectedChunkEnd)) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index chunk metadata is invalid for ${state.fileName}`);
                    }
                    let chunkBody;
                    if (cachedChunkBytes !== null && chunkBodyEnd === selectedChunkEnd) {
                        chunkBody = cachedChunkBytes.subarray(payloadStart - chunkHeaderStart, chunkBodyEnd - chunkHeaderStart);
                    } else if (shouldReadWholeIndex) {
                        chunkBody = indexRead.subarray(payloadStart, chunkBodyEnd);
                    } else if (payloadStart >= windowStart && chunkBodyEnd <= windowStart + window.byteLength) {
                        chunkBody = window.subarray(payloadStart - windowStart, chunkBodyEnd - windowStart);
                    } else {
                        chunkBody = await readIndexRange(payloadStart, chunkBodyEnd, chunkHeaderStart);
                    }
                    if (!isCurrent()) { return null; }
                    const payload = chunkBody.subarray(0, payloadLength);
                    let sections;
                    try {
                        sections = splitPersistedTermLookupIndex(payload);
                    } catch (error) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index framing is invalid for ${state.fileName}`, error);
                    }
                    if (sections.base.byteLength !== baseLength) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index authoritative base checksum failed for ${state.fileName}`);
                    }
                    const hasDecodedCacheEntry = (
                        decodedCacheKey !== null &&
                        decodedExactCache !== null &&
                        exactQueryKeys !== null &&
                        decodedExactCache.has(decodedCacheKey)
                    );
                    const predecodedZstd = predecodedZstdState.map?.get(chunkIndex) ?? null;
                    const verifiedCs = verifiedChunkChecksums?.get(chunkIndex);
                    const predecodedBaseVerified = (
                        (predecodedZstd?.baseVerified === true && predecodedZstd.baseHash === baseHash) ||
                        verifiedCs?.baseHash === baseHash
                    );
                    const canFuseExactBaseChecksum = (
                        exactQueryKeys !== null &&
                        sections.derived.byteLength === 0 &&
                        !hasDecodedCacheEntry
                    );
                    if (!canFuseExactBaseChecksum && !predecodedBaseVerified && checksum(sections.base) !== baseHash) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index authoritative base checksum failed for ${state.fileName}`);
                    }
                    if ((sections.derived.byteLength === 0 ? 0 : checksum(sections.derived)) !== derivedHash) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index derived checksum failed for ${state.fileName}`);
                    }
                    const recordFields = chunkBody.subarray(payloadLength);
                    const predecodedRecordFieldsVerified = (
                        (predecodedZstd?.recordFieldsVerified === true && predecodedZstd.recordFieldsHash === recordFieldsHash) ||
                        verifiedCs?.recordFieldsHash === recordFieldsHash
                    );
                    const nativeLz4Validate = resolvedNativeLookupChecks?.validatePackedLz4RecordFields ?? null;
                    const canFuseLz4RecordFieldsChecksum = (
                        formatFlags === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4 &&
                        nativeLz4Validate !== null &&
                        !hasDecodedCacheEntry &&
                        contentOffsetBase <= Number.MAX_SAFE_INTEGER - MAX_CONTENT_OFFSET_DELTA
                    );
                    if (!canFuseLz4RecordFieldsChecksum && !predecodedRecordFieldsVerified && checksum(recordFields) !== recordFieldsHash) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index record fields checksum failed for ${state.fileName}`);
                    }
                    if (decodedCacheKey !== null && decodedExactCache !== null && exactQueryKeys !== null) {
                        const cachedEntry = decodedExactCache.get(decodedCacheKey);
                        if (
                            typeof cachedEntry !== 'undefined' &&
                            cachedEntry.baseHash === baseHash &&
                            cachedEntry.derivedHash === derivedHash &&
                            cachedEntry.recordFieldsHash === recordFieldsHash
                        ) {
                            recordChunks.push({
                                ...cachedEntry.chunk,
                                lookupIndex: queryDecodedExactLookupIndex(cachedEntry.chunk.lookupIndex, exactQueryKeys),
                            });
                            actualRecordCount += count;
                            cursor = chunkBodyEnd;
                            continue;
                        }
                    }
                    if (persistedTermLookupBaseUsesZstdKeys(sections.base) && !isTermContentZstdInitialized()) {
                        await initializeTermContentZstd(void 0, {prewarmWorkers: false});
                        if (!isCurrent()) { return null; }
                    }
                    // Only the exact retained writer buffer can carry a
                    // native encoding proof. All fresh file headers and
                    // all three chunk checksums above remain required.
                    const retained = hasPartialCachedSelection ? selectedChunk?.bytes ?? null : null;
                    /** @type {Map<string, number>|null} */
                    const seenExactChunks = (
                        decodedCacheKey !== null &&
                        this._exactLookupRoute !== null &&
                        this._exactLookupRoute.decodedExactCache === decodedExactCache
                    ) ?
                        (this._exactLookupRoute.seenExactChunks ??= new Map()) :
                        null;
                    const seenCount = seenExactChunks !== null ? (seenExactChunks.get(/** @type {string} */ (decodedCacheKey)) ?? 0) : 0;
                    if (seenExactChunks !== null && seenCount < 1 && (seenCount > 0 || seenExactChunks.size < 512)) {
                        seenExactChunks.set(/** @type {string} */ (decodedCacheKey), seenCount + 1);
                    }
                    const canPopulateDecodedExactCache = (
                        seenCount >= 1 &&
                        decodedCacheKey !== null &&
                        decodedExactCache !== null &&
                        !hasDecodedCacheEntry &&
                        exactQueryKeys !== null &&
                        this._exactLookupRoute?.decodedExactCache === decodedExactCache &&
                        decodedExactCache.size < MAX_EXACT_LOOKUP_DECODED_CACHE_CHUNKS &&
                        (this._exactLookupRoute.decodedExactCacheBytes ?? 0) < MAX_EXACT_LOOKUP_DECODED_CACHE_BYTES
                    );
                    let lookupIndex;
                    const chunkExactQueryKeys = selectedChunk?.queryKeys ?? exactQueryKeys;
                    try {
                        lookupIndex = parseChecksummedPersistedTermLookupIndex(
                            payload,
                            validateCompact,
                            retained === null ? null : {chunk: retained, baseHash, derivedHash},
                            chunkExactQueryKeys,
                            chunkExactQueryKeys === null ?
                                null :
                                {
                                    compactMatchedRowsOnly: !canPopulateDecodedExactCache,
                                    ...(canFuseExactBaseChecksum && !predecodedBaseVerified ? {expectedBaseHash: baseHash, baseChecksumFn: checksum} : {}),
                                    ...(predecodedBaseVerified && predecodedZstd?.keyBytes instanceof Uint8Array ? {predecodedZstdKeyBytes: predecodedZstd.keyBytes} : {}),
                                    ...(predecodedBaseVerified && predecodedZstd?.baseColumns instanceof Uint8Array ? {predecodedZstdBaseColumns: predecodedZstd.baseColumns} : {}),
                                    ...(predecodedBaseVerified && predecodedZstd?.sortedFcBuckets instanceof Map ? {predecodedSortedFcBuckets: predecodedZstd.sortedFcBuckets} : {}),
                                    ...(predecodedBaseVerified && predecodedZstd?.sortedFcBucketMatchCache instanceof Map ? {sortedFcBucketMatchCache: predecodedZstd.sortedFcBucketMatchCache} : {}),
                                    // Sorted exact lookups always return compact rows, even on a second visit.
                                    precomputedSortedFcColumns: predecodedBaseVerified ? predecodedZstd?.precomputedSortedFcColumns ?? null : null,
                                },
                        );
                    } catch (error) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index payload is invalid for ${state.fileName}`, error);
                    }
                    const baseRowCount = new DataView(sections.base.buffer, sections.base.byteOffset, 4).getUint32(0, true);
                    const isEmptyExactOnly = (
                        exactQueryKeys !== null &&
                        Array.isArray(lookupIndex.exactOnlyMatches) &&
                        lookupIndex.exactOnlyMatches.length === 0
                    );
                    const isCompactExactOnly = (
                        isEmptyExactOnly ||
                        (exactQueryKeys !== null && lookupIndex.exactMatchedRows instanceof Map)
                    );
                    if (
                        baseRowCount !== count ||
                        (!isCompactExactOnly && (
                            lookupIndex.expressionKeys.length !== count ||
                            (!lookupIndex.noReadings && lookupIndex.readingKeys.length !== count) ||
                            lookupIndex.sequencePostingRows.length > count
                        ))
                    ) {
                        throw new PersistentLookupIndexError('invalid', `Lookup index row counts are invalid for ${state.fileName}`);
                    }
                    let compactRecordFields = null;
                    if (
                        isEmptyExactOnly &&
                        (
                            formatFlags === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD ||
                            formatFlags === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4
                        ) &&
                        contentOffsetBase <= Number.MAX_SAFE_INTEGER - MAX_CONTENT_OFFSET_DELTA
                    ) {
                        if (!predecodedRecordFieldsVerified && (retained === null || canFuseLz4RecordFieldsChecksum) && checksum(recordFields) !== recordFieldsHash) {
                            throw new PersistentLookupIndexError('invalid', `Lookup index record fields checksum failed for ${state.fileName}`);
                        }
                        if (
                            recordFields.byteLength < PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES ||
                            (recordFields.byteOffset & 3) !== 0
                        ) {
                            throw new PersistentLookupIndexError('invalid', `Lookup index record fields are invalid for ${state.fileName}`);
                        }
                        const expectedMagic = formatFlags === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4 ?
                            PACKED_LZ4_RECORD_FIELDS_MAGIC :
                            PACKED_ZSTD_RECORD_FIELDS_MAGIC;
                        const header = new Uint32Array(recordFields.buffer, recordFields.byteOffset, PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES / 4);
                        const compressedLen = header[4];
                        const payloadEnd = PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES + compressedLen;
                        if (
                            header[0] !== expectedMagic ||
                            header[1] !== count ||
                            header[2] < PACKED_RECORD_FIELDS_HEADER_BYTES ||
                            header[3] !== formatFlags ||
                            compressedLen === 0 ||
                            PACKED_ZSTD_RECORD_FIELDS_HEADER_BYTES + align4Bytes(compressedLen) !== recordFields.byteLength
                        ) {
                            throw new PersistentLookupIndexError('invalid', `Lookup index record fields are invalid for ${state.fileName}`);
                        }
                        try {
                            assertZeroPadding(recordFields, payloadEnd, recordFields.byteLength);
                        } catch (error) {
                            throw new PersistentLookupIndexError('invalid', `Lookup index record fields are invalid for ${state.fileName}`, error);
                        }
                    } else if (canFuseLz4RecordFieldsChecksum && nativeLz4Validate !== null) {
                        const fusedLz4 = nativeLz4Validate(recordFields, count, recordFieldsHash);
                        if (fusedLz4 !== null && 'checksumMismatch' in fusedLz4) {
                            throw new PersistentLookupIndexError('invalid', `Lookup index record fields checksum failed for ${state.fileName}`);
                        }
                        if (fusedLz4 !== null) {
                            compactRecordFields = buildCompactRecordFieldsFromValidatedMrf5(fusedLz4.mrf5Bytes, count, fusedLz4.runEnds);
                        } else {
                            if (checksum(recordFields) !== recordFieldsHash) {
                                throw new PersistentLookupIndexError('invalid', `Lookup index record fields checksum failed for ${state.fileName}`);
                            }
                            try {
                                compactRecordFields = validateRecordFields(
                                    recordFields,
                                    count,
                                    formatFlags,
                                    contentOffsetBase,
                                );
                            } catch (error) {
                                throw new PersistentLookupIndexError('invalid', `Lookup index record fields are invalid for ${state.fileName}`, error);
                            }
                        }
                    } else {
                        const cachedCompactRf = (
                            predecodedZstd?.cachedCompactRecordFields !== null &&
                            typeof predecodedZstd?.cachedCompactRecordFields !== 'undefined' &&
                            predecodedZstd.recordFieldsVerified === true &&
                            predecodedZstd.recordFieldsHash === recordFieldsHash
                        ) ?
                            predecodedZstd.cachedCompactRecordFields :
                            null;
                        let usedPredecodedMrf5 = false;
                        if (cachedCompactRf !== null) {
                            compactRecordFields = cachedCompactRf;
                            usedPredecodedMrf5 = true;
                        }
                        const predecodedMrf5 = (
                            !usedPredecodedMrf5 &&
                            formatFlags === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD &&
                            predecodedRecordFieldsVerified &&
                            predecodedZstd?.recordFieldsBytes instanceof Uint8Array
                        ) ?
                            predecodedZstd.recordFieldsBytes :
                            null;
                        if (!usedPredecodedMrf5 && predecodedMrf5 !== null && predecodedMrf5.byteLength >= PACKED_RECORD_FIELDS_HEADER_BYTES && (predecodedMrf5.byteOffset & 3) === 0) {
                            const mrf5Hdr = new Uint32Array(predecodedMrf5.buffer, predecodedMrf5.byteOffset, PACKED_RECORD_FIELDS_HEADER_BYTES / 4);
                            if (
                                mrf5Hdr[0] === PACKED_RECORD_FIELDS_MAGIC &&
                                mrf5Hdr[1] === count &&
                                mrf5Hdr[3] === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED
                            ) {
                                try {
                                    const nativeRestoreValidate = resolvedNativeLookupChecks?.restoreAndValidatePackedRecordFields ?? null;
                                    const fusedRunEnds = (
                                        nativeRestoreValidate !== null &&
                                        contentOffsetBase <= Number.MAX_SAFE_INTEGER - MAX_CONTENT_OFFSET_DELTA
                                    ) ?
                                        nativeRestoreValidate(predecodedMrf5, count, mrf5Hdr[6]) :
                                        null;
                                    if (fusedRunEnds !== null) {
                                        compactRecordFields = buildCompactRecordFieldsFromValidatedMrf5(predecodedMrf5, count, fusedRunEnds);
                                    } else {
                                        restorePackedRecordFieldDeltas(predecodedMrf5, resolvedNativeLookupChecks?.restorePackedRuns);
                                        compactRecordFields = validateRecordFields(
                                            predecodedMrf5,
                                            count,
                                            LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED,
                                            contentOffsetBase,
                                        );
                                    }
                                    usedPredecodedMrf5 = true;
                                } catch (_) {
                                    usedPredecodedMrf5 = false;
                                }
                            }
                        }
                        if (!usedPredecodedMrf5) {
                            if (formatFlags === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD && !isTermContentZstdInitialized()) {
                                await initializeTermContentZstd(void 0, {prewarmWorkers: false});
                                if (!isCurrent()) { return null; }
                            }
                            try {
                                compactRecordFields = validateRecordFields(
                                    recordFields,
                                    count,
                                    formatFlags,
                                    contentOffsetBase,
                                );
                            } catch (error) {
                                throw new PersistentLookupIndexError('invalid', `Lookup index record fields are invalid for ${state.fileName}`, error);
                            }
                        }
                    }
                    const recordChunk = {
                        firstId,
                        count,
                        fileName: state.fileName,
                        dictionaryName,
                        contentDictName: state.sharedContentDictName ?? 'raw',
                        contentOffsetBase,
                        recordFields,
                        recordFieldsFormat: formatFlags,
                        compactRecordFields,
                        lookupIndex,
                    };
                    if (
                        decodedCacheKey !== null &&
                        decodedExactCache !== null &&
                        !decodedExactCache.has(decodedCacheKey) &&
                        !isEmptyExactOnly &&
                        lookupIndex.keyBytes.byteLength > 0 &&
                        lookupIndex.keyOffsets.length > 0 &&
                        this._exactLookupRoute?.decodedExactCache === decodedExactCache &&
                        decodedExactCache.size < MAX_EXACT_LOOKUP_DECODED_CACHE_CHUNKS
                    ) {
                        const estBytes = (
                            lookupIndex.keyBytes.byteLength +
                            lookupIndex.keyOffsets.byteLength +
                            lookupIndex.expressionKeys.byteLength +
                            lookupIndex.readingKeys.byteLength +
                            lookupIndex.sequenceKeys.byteLength +
                            lookupIndex.sequenceRowKeys.byteLength +
                            lookupIndex.keyHeads.byteLength +
                            lookupIndex.keyNext.byteLength +
                            lookupIndex.expressionPostingOffsets.byteLength +
                            lookupIndex.expressionPostingRows.byteLength +
                            lookupIndex.readingPostingOffsets.byteLength +
                            lookupIndex.readingPostingRows.byteLength +
                            lookupIndex.sequenceHeads.byteLength +
                            lookupIndex.sequenceNext.byteLength +
                            lookupIndex.sequencePostingOffsets.byteLength +
                            lookupIndex.sequencePostingRows.byteLength +
                            recordFields.byteLength
                        );
                        const prevBytes = this._exactLookupRoute.decodedExactCacheBytes ?? 0;
                        if (prevBytes + estBytes <= MAX_EXACT_LOOKUP_DECODED_CACHE_BYTES) {
                            decodedExactCache.set(decodedCacheKey, {baseHash, derivedHash, recordFieldsHash, chunk: recordChunk});
                            this._exactLookupRoute.decodedExactCacheBytes = prevBytes + estBytes;
                        }
                    }
                    recordChunks.push(recordChunk);
                    if (
                        decodedCacheKey !== null &&
                        sortedFcDecodedCache !== null &&
                        !isEmptyExactOnly &&
                        this._exactLookupRoute?.sortedFcDecodedCache === sortedFcDecodedCache &&
                        predecodedZstd?.sortedFcBuckets instanceof Map &&
                        sections.base.byteLength >= 32 &&
                        (new DataView(sections.base.buffer, sections.base.byteOffset, 32).getUint32(24, true) & V9_FLAG_SORTED_FC_KEYS) !== 0
                    ) {
                        const existing = sortedFcDecodedCache.get(decodedCacheKey);
                        const canAddNew = typeof existing !== 'undefined' || sortedFcDecodedCache.size < MAX_EXACT_LOOKUP_DECODED_CACHE_CHUNKS;
                        if (canAddNew) {
                            /** @type {Map<number, Uint8Array>} */
                            const nextBuckets = existing ? new Map(existing.sortedFcBuckets) : new Map();
                            for (const [bIdx, bVal] of predecodedZstd.sortedFcBuckets) {
                                if (bVal instanceof Uint8Array && !nextBuckets.has(bIdx)) {
                                    nextBuckets.set(bIdx, bVal);
                                }
                            }
                            const nextBaseColumns = (predecodedZstd.baseColumns instanceof Uint8Array ? predecodedZstd.baseColumns : null) ?? existing?.baseColumns ?? null;
                            const nextCompactRf = compactRecordFields ?? existing?.compactRecordFields ?? null;
                            let estBytes = nextBaseColumns?.byteLength ?? 0;
                            for (const bVal of nextBuckets.values()) { estBytes += bVal.byteLength; }
                            if (nextCompactRf !== null) {
                                estBytes += (
                                    nextCompactRf.scores.byteLength +
                                    (nextCompactRf.offsets?.byteLength ?? 0) +
                                    (nextCompactRf.lengths?.byteLength ?? 0) +
                                    (nextCompactRf.lengthsU8?.byteLength ?? 0) +
                                    (nextCompactRf.referenceKeys?.byteLength ?? 0) +
                                    (nextCompactRf.scoreKeys?.byteLength ?? 0) +
                                    (nextCompactRf.scoreKeysU8?.byteLength ?? 0) +
                                    (nextCompactRf.refRuns?.byteLength ?? 0) +
                                    (nextCompactRf.offsetRuns?.byteLength ?? 0) +
                                    (nextCompactRf.runEnds?.byteLength ?? 0)
                                );
                            }
                            const prevTotal = this._exactLookupRoute.sortedFcDecodedCacheBytes ?? 0;
                            const prevEntryBytes = existing?.estimatedBytes ?? 0;
                            const nextTotal = prevTotal - prevEntryBytes + estBytes;
                            if (nextTotal <= MAX_EXACT_LOOKUP_DECODED_CACHE_BYTES) {
                                sortedFcDecodedCache.set(decodedCacheKey, {
                                    baseHash,
                                    derivedHash,
                                    recordFieldsHash,
                                    baseColumns: nextBaseColumns,
                                    compactRecordFields: nextCompactRf,
                                    sortedFcBuckets: nextBuckets,
                                    estimatedBytes: estBytes,
                                });
                                this._exactLookupRoute.sortedFcDecodedCacheBytes = nextTotal;
                            }
                        }
                    }
                    actualRecordCount += count;
                    cursor = chunkBodyEnd;
                }
                if (selection === null && (cursor !== indexFile.size || actualRecordCount !== expectedRecordCount)) {
                    throw new PersistentLookupIndexError('invalid', `Lookup index file length is invalid for ${state.fileName}`);
                }
            }
        } finally {
            rangedReader?.close();
            if (currentPreopenedAccessPromise !== null) {
                scheduleClosePreopenedAccess(currentPreopenedAccessPromise);
                currentPreopenedAccessPromise = null;
            }
            for (const pendingAccess of preopenedRangedAccessByState.values()) {
                scheduleClosePreopenedAccess(pendingAccess);
            }
            preopenedRangedAccessByState.clear();
            if (pendingPreopenedAccessCloses.size > 0) {
                await Promise.allSettled(pendingPreopenedAccessCloses);
            }
        }
        if (!isCurrent()) { return null; }
        recordChunks.sort((a, b) => a.firstId - b.firstId);
        for (let i = 1; i < recordChunks.length; ++i) {
            if (recordChunks[i].firstId <= (recordChunks[i - 1].firstId + recordChunks[i - 1].count - 1)) {
                throw new PersistentLookupIndexError('invalid', 'Lookup index record ranges overlap');
            }
        }
        if (
            this._importSessionActive ||
            states.some((state) => this._shardStateByFileName.get(state.fileName) !== state)
        ) {
            throw new PersistentLookupIndexError('transient', 'Lookup index generation changed while loading');
        }
        return recordChunks;
    }

    /**
     * Releases any pre-opened file snapshots held for the published
     * exact-lookup route before mutations or disposal.
     * @returns {Promise<void>}
     */
    async _clearPrewarmedExactLookupRoute() {
        const prewarmed = this._prewarmedExactLookupRoute;
        if (prewarmed === null) { return; }
        this._prewarmedExactLookupRoute = null;
        prewarmed.shards.clear();
    }

    /**
     * Best-effort background prewarm of read-only native OPFS file snapshots
     * and headers for the just-published exact-lookup route (never opening
     * background SyncAccessHandles so concurrent readers and Firefox OPFS never
     * hit handle-lock contention). All header, generation, dimension, and
     * integrity checks still run on lookup.
     */
    /**
     * @param {{allowUnpublished?: boolean}} [options]
     */
    prewarmExactLookupRoute(options = {}) {
        const allowUnpublished = options.allowUnpublished === true;
        const route = this._exactLookupRoute;
        if (
            route === null || (!route.published && !allowUnpublished) || this._importSessionActive || this._storageMutationActive ||
            this._prewarmedExactLookupRoute?.route === route
        ) {
            return;
        }
        void this._clearPrewarmedExactLookupRoute();
        /** @type {Map<TermRecordShardState, Promise<{recordFile: File, indexFile: File, recordHeader: Uint8Array, indexHeader: Uint8Array}|null>>} */
        const shards = new Map();
        const entry = {route, shards};
        this._prewarmedExactLookupRoute = entry;
        void getNativeLookupChecks();
        if (!zstdDecoderWarmedUp) {
            if (isTermContentZstdInitialized()) {
                prewarmLookupZstdDecoder();
            } else {
                void initializeTermContentZstd(void 0, {prewarmWorkers: false}).then(() => prewarmLookupZstdDecoder()).catch(() => {});
            }
        }
        for (const [state, shard] of route.shards) {
            const indexFileHandle = shard.indexFileHandle;
            if (indexFileHandle === null) { continue; }
            const promise = (async () => {
                try {
                    const [recordFile, indexFile] = await Promise.all([
                        state.fileHandle.getFile(),
                        indexFileHandle.getFile(),
                    ]);
                    if (
                        this._prewarmedExactLookupRoute !== entry || this._exactLookupRoute !== route ||
                        this._importSessionActive || this._storageMutationActive ||
                        typeof File === 'undefined' || !(recordFile instanceof File) || !(indexFile instanceof File) ||
                        recordFile.size < BINARY_HEADER_PREFIX_BYTES || indexFile.size < LOOKUP_INDEX_FILE_HEADER_BYTES
                    ) {
                        return null;
                    }
                    const [recordHeader, indexHeader] = await Promise.all([
                        this._readFileRange(recordFile, 0, BINARY_HEADER_PREFIX_BYTES),
                        this._readFileRange(indexFile, 0, LOOKUP_INDEX_FILE_HEADER_BYTES),
                    ]);
                    if (
                        this._prewarmedExactLookupRoute !== entry || this._exactLookupRoute !== route ||
                        this._importSessionActive || this._storageMutationActive ||
                        recordHeader.byteLength !== BINARY_HEADER_PREFIX_BYTES ||
                        indexHeader.byteLength !== LOOKUP_INDEX_FILE_HEADER_BYTES
                    ) {
                        return null;
                    }
                    return {recordFile, indexFile, recordHeader, indexHeader};
                } catch (_) {
                    return null;
                }
            })();
            void promise.catch(() => {});
            shards.set(state, promise);
        }
    }

    /**
     * Makes the optional import route visible only after the dictionary's
     * durable publication. A route never survives a different import session.
     * @param {string} dictionaryName
     */
    publishExactLookupRoute(dictionaryName) {
        const route = this._exactLookupRoute;
        if (route === null) { return; }
        if (route.dictionaryName !== dictionaryName || this._importSessionActive) {
            this._exactLookupRoute = null;
            void this._clearPrewarmedExactLookupRoute();
            return;
        }
        route.published = true;
    }

    /**
     * @returns {string|null}
     */
    getExactLookupRouteOwner() {
        return this._exactLookupRoute?.published === true ? this._exactLookupRoute.dictionaryName : null;
    }

    /**
     * Prepare only the index ranges needed for one complete batch of exact
     * queries. Missing, stale, dense and failed routes use the full reader.
     * @param {string} dictionaryName
     * @param {string[]} terms
     * @param {() => void} [onSelected]
     * @returns {Promise<ExactLookupView|null>}
     */
    async prepareExactLookupView(dictionaryName, terms, onSelected) {
        const route = this._exactLookupRoute;
        const directory = this._recordsDirectoryHandle;
        if (
            route === null || !route.published || route.dictionaryName !== dictionaryName || directory === null ||
            this._importSessionActive || this._storageMutationActive ||
            this._persistentIndexLoadedDictionaryNames.has(dictionaryName) ||
            this._persistentIndexLoadPromiseByDictionary.has(dictionaryName) ||
            this.getDictionaryHealth(dictionaryName).status !== 'available' ||
            terms.length === 0 || terms.length > MAX_EXACT_LOOKUP_ROUTE_TERMS
        ) { return null; }

        const states = this._getDictionaryShardStates(dictionaryName);
        if (states.length === 0 || route.shards.size !== states.length) { return null; }
        const queryTerms = new Set(terms);
        const queryKeys = [...queryTerms].map((term) => {
            const bytes = this._textEncoder.encode(term);
            return {bytes, hash: hashTermLookupKeyBytes(bytes)};
        });
        /** @type {Uint32Array|null} */
        let keyOffsetScratch = null;
        /** @type {Map<TermRecordShardState, ExactLookupShardSelection>} */
        const selection = new Map();
        /** @type {PersistentRecordRange[]} */
        const recordRanges = [];
        let selectedBytes = 0;
        let indexBodyBytes = 0;
        for (const state of states) {
            const shard = route.shards.get(state);
            if (typeof shard === 'undefined') { return null; }
            indexBodyBytes += shard.end - LOOKUP_INDEX_FILE_HEADER_BYTES;
            /** @type {ExactLookupCachedChunk[]} */
            const chunks = [];
            for (const chunk of shard.chunks) {
                const {firstId, count, start, end, header, filter, leadByteMask, bytes, payloadLength} = chunk;
                recordRanges.push({firstId, count});
                const hasLeadMask = leadByteMask instanceof Uint32Array && leadByteMask.length === 8;
                // Apply both filters once per key. Most chunks are misses, so
                // only allocate a per-chunk query list on the first hit.
                /** @type {Array<{bytes: Uint8Array, hash: number}>} */
                let chunkQueryKeys = queryKeys;
                if (hasLeadMask || filter !== null) {
                    /** @type {Array<{bytes: Uint8Array, hash: number}>|null} */
                    let matches = null;
                    for (const q of queryKeys) {
                        if (hasLeadMask && q.bytes.byteLength !== 0 && !termLookupLeadByteMaskMayContain(leadByteMask, q.bytes)) { continue; }
                        if (filter !== null && !termLookupFilterMayContain(filter, q.hash)) { continue; }
                        (matches ??= []).push(q);
                    }
                    if (matches === null) { continue; }
                    chunkQueryKeys = matches;
                }
                if (filter === null) {
                    // Only this import's complete, immutable chunks can rule out a key.
                    if (bytes === null) { return null; }
                    try {
                        const payload = bytes.subarray(LOOKUP_INDEX_CHUNK_HEADER_BYTES, LOOKUP_INDEX_CHUNK_HEADER_BYTES + payloadLength);
                        keyOffsetScratch ??= (sharedExactLookupKeyOffsetScratch ??= new Uint32Array(U16_NULL));
                        if (!ownedTermLookupIndexHasAnyKey(payload, chunkQueryKeys, keyOffsetScratch)) { continue; }
                    } catch (_) {
                        this._exactLookupRoute = null;
                        void this._clearPrewarmedExactLookupRoute();
                        return null;
                    }
                }
                selectedBytes += end - start;
                if (selectedBytes > MAX_EXACT_LOOKUP_SELECTED_BYTES) { return null; }
                chunks.push({firstId, count, start, end, header, bytes, ...(chunkQueryKeys === queryKeys ? {} : {queryKeys: chunkQueryKeys})});
            }
            selection.set(state, {end: shard.end, generationId: shard.generationId, recordCount: shard.recordCount, chunkCount: shard.chunks.length, chunks, indexFileHandle: shard.indexFileHandle});
        }
        // Dense queries benefit from the full reader's coalesced I/O and leave
        // a complete lookup cache for subsequent requests.
        if (selectedBytes > indexBodyBytes * MAX_EXACT_LOOKUP_SELECTED_FRACTION) { return null; }
        recordRanges.sort((a, b) => a.firstId - b.firstId);
        for (let i = 1; i < recordRanges.length; ++i) {
            if (recordRanges[i].firstId < recordRanges[i - 1].firstId + recordRanges[i - 1].count) { return null; }
        }

        const globalGeneration = this._persistentLookupGeneration;
        const dictionaryGeneration = this._getPersistentLookupGeneration(dictionaryName);
        // These scopes own their response. Completing a parallel full-index
        // read may release the routing filter while this scope is still valid.
        const isCurrent = () => (
            !this._importSessionActive && !this._storageMutationActive &&
            !this._pendingDictionaryDeletionNames.has(dictionaryName) &&
            this._isPersistentLookupGenerationCurrent(dictionaryName, globalGeneration, dictionaryGeneration) &&
            this.getDictionaryHealth(dictionaryName).status === 'available'
        );
        if (selectedBytes > 0) { onSelected?.(); }
        let chunks;
        try {
            chunks = await this._readPersistentDictionaryIndex(directory, dictionaryName, states, isCurrent, selection, queryKeys);
        } catch (_) {
            if (this._exactLookupRoute === route) {
                this._exactLookupRoute = null;
                void this._clearPrewarmedExactLookupRoute();
            }
            return null;
        }
        if (chunks === null || !isCurrent() || !this._validatePersistentRecordIdOwnership(dictionaryName, recordRanges)) { return null; }
        return {dictionaryName, chunks, terms: queryTerms, isCurrent};
    }

    /**
     * IDs are extension-wide identities used by record hydration and row caches.
     * Two independently valid containers cannot own the same ID. Neither owner
     * is authoritative enough to choose a winner, so quarantine both rather
     * than returning one dictionary's content for the other's lookup match.
     * @param {string} dictionaryName
     * @param {PersistentRecordRange[]} recordChunks Sorted, nonoverlapping ranges.
     * @returns {boolean}
     */
    _validatePersistentRecordIdOwnership(dictionaryName, recordChunks) {
        /** @type {Set<string>} */
        const conflicts = new Set();
        for (const [otherName, otherChunks] of this._persistentRecordChunksByDictionary) {
            if (otherName === dictionaryName) { continue; }
            let left = 0;
            let right = 0;
            while (left < recordChunks.length && right < otherChunks.length) {
                const current = recordChunks[left];
                const other = otherChunks[right];
                if (current.firstId + current.count <= other.firstId) {
                    ++left;
                } else if (other.firstId + other.count <= current.firstId) {
                    ++right;
                } else {
                    conflicts.add(otherName);
                    break;
                }
            }
        }
        // Append/materialized paths can retain records after their persistent
        // lookup view is invalidated. Those IDs still own their cached rows.
        // Already-validated persistent owners are covered by the interval walk.
        for (const [otherName, ids] of this._recordIdsByDictionary) {
            if (otherName === dictionaryName || this._persistentRecordChunksByDictionary.has(otherName) || conflicts.has(otherName)) { continue; }
            for (const id of ids) {
                if (this._recordsById.get(id)?.dictionary !== otherName) { continue; }
                let low = 0;
                let high = recordChunks.length - 1;
                while (low <= high) {
                    const middle = (low + high) >>> 1;
                    const chunk = recordChunks[middle];
                    if (id < chunk.firstId) {
                        high = middle - 1;
                    } else if (id >= chunk.firstId + chunk.count) {
                        low = middle + 1;
                    } else {
                        conflicts.add(otherName);
                        break;
                    }
                }
                if (conflicts.has(otherName)) { break; }
            }
        }
        if (conflicts.size === 0) { return true; }
        conflicts.add(dictionaryName);
        for (const name of conflicts) {
            this.markDictionaryReimportRequired(name, 'Dictionary record IDs overlap another dictionary');
        }
        return false;
    }

    /**
     * @param {string} dictionaryName
     * @param {'missing'|'invalid'|'transient'} kind
     * @param {string} message
     */
    _recordPersistentIndexFailure(dictionaryName, kind, message) {
        this._persistentIndexFailureByDictionary.set(dictionaryName, {kind, message});
        reportDiagnostics('term-record-persistent-index-load-failed', {dictionaryName, kind, message});
    }

    /**
     * @param {string} dictionaryName
     * @param {boolean} [allowDuringStorageMutation=false]
     * @param {boolean} [loadAfterRepair=false]
     * @returns {Promise<boolean>}
     */
    _tryRepairPersistentDictionaryIndex(dictionaryName, allowDuringStorageMutation = false, loadAfterRepair = false) {
        if (this._pendingDictionaryDeletionNames.has(dictionaryName)) { return Promise.resolve(false); }
        if (this.getDictionaryHealth(dictionaryName).status === 'reimportRequired') { return Promise.resolve(false); }
        if (this._importSessionActive || (this._storageMutationActive && !allowDuringStorageMutation)) {
            return Promise.resolve(false);
        }
        const existing = this._persistentIndexRepairPromiseByDictionary.get(dictionaryName);
        if (typeof existing !== 'undefined') { return existing; }
        const retry = this._persistentIndexRepairRetryByDictionary.get(dictionaryName);
        if (typeof retry !== 'undefined' && Date.now() < retry.retryAt) { return Promise.resolve(false); }
        const globalGeneration = this._persistentLookupGeneration;
        const generation = this._getPersistentLookupGeneration(dictionaryName);
        const control = {cancelled: false};
        const isOwned = () => (
            !control.cancelled &&
            !this._importSessionActive &&
            !this._pendingDictionaryDeletionNames.has(dictionaryName) &&
            (!this._storageMutationActive || allowDuringStorageMutation)
        );
        const isCurrent = () => isOwned() && this._isPersistentLookupGenerationCurrent(dictionaryName, globalGeneration, generation);
        this._setDictionaryHealth(dictionaryName, 'repairPending', 'Dictionary lookup index needs repair');
        this._persistentIndexRepairControlByDictionary.set(dictionaryName, control);
        // The registry owns queued work, rebuild, publication and optional reload
        // until settlement. Every rejection is observed on this same promise.
        const repair = this._persistentIndexRepairTail.then(async () => {
            let publicationGeneration = generation;
            try {
                if (!isCurrent()) { return false; }
                const repaired = await this._repairPersistentDictionaryIndex(dictionaryName, isOwned);
                if (repaired) {
                    publicationGeneration = generation + 1;
                    if (!loadAfterRepair) { return true; }
                    if (!isOwned() || !this._isPersistentLookupGenerationCurrent(dictionaryName, globalGeneration, generation + 1)) {
                        return false;
                    }
                    if (await this._tryLoadPersistentDictionaryIndex(dictionaryName)) {
                        if (isOwned() && this._isPersistentLookupGenerationCurrent(dictionaryName, globalGeneration, generation + 1)) {
                            this._loadedDictionaryNames.add(dictionaryName);
                            return true;
                        }
                        return false;
                    }
                }
                if (isOwned() && this._isPersistentLookupGenerationCurrent(dictionaryName, globalGeneration, publicationGeneration)) {
                    this._deferPersistentIndexRepair(dictionaryName);
                    this._setDictionaryHealth(dictionaryName, 'temporarilyUnavailable', 'Dictionary lookup data is unavailable');
                }
                return false;
            } catch (error) {
                if (isOwned() && this._isPersistentLookupGenerationCurrent(dictionaryName, globalGeneration, publicationGeneration)) {
                    if (error instanceof TermRecordIntegrityError) {
                        this.markDictionaryReimportRequired(dictionaryName, 'Dictionary record data is damaged');
                    } else {
                        this._deferPersistentIndexRepair(dictionaryName);
                        this._setDictionaryHealth(dictionaryName, 'temporarilyUnavailable', String(error));
                    }
                }
                return false;
            } finally {
                if (control.cancelled && this._isPersistentLookupGenerationCurrent(dictionaryName, globalGeneration, publicationGeneration)) {
                    this._setDictionaryHealth(dictionaryName, 'repairPending', 'Dictionary repair was cancelled for a storage update');
                }
                this._persistentIndexRepairPromiseByDictionary.delete(dictionaryName);
                this._persistentIndexRepairControlByDictionary.delete(dictionaryName);
            }
        });
        this._persistentIndexRepairPromiseByDictionary.set(dictionaryName, repair);
        this._persistentIndexRepairTail = repair.then(() => {});
        return repair;
    }

    /**
     * @param {string} dictionaryName
     */
    _deferPersistentIndexRepair(dictionaryName) {
        const attempts = Math.min(6, (this._persistentIndexRepairRetryByDictionary.get(dictionaryName)?.attempts ?? 0) + 1);
        this._persistentIndexRepairRetryByDictionary.set(dictionaryName, {
            attempts,
            retryAt: Date.now() + Math.min(30000, 1000 * (2 ** (attempts - 1))),
        });
    }

    /**
     * @param {string} dictionaryName
     * @param {() => boolean} [isOwned]
     * @returns {Promise<boolean>}
     */
    async _repairPersistentDictionaryIndex(dictionaryName, isOwned = () => true) {
        if (!isOwned()) { return false; }
        if (this._recordsDirectoryHandle === null) {
            this._setDictionaryHealth(dictionaryName, 'temporarilyUnavailable', 'Term-record directory is unavailable');
            return false;
        }
        const states = this._getDictionaryShardStates(dictionaryName);
        if (states.length === 0) {
            this.markDictionaryReimportRequired(dictionaryName, 'Dictionary record data is missing');
            return false;
        }
        const globalGeneration = this._persistentLookupGeneration;
        const generation = this._getPersistentLookupGeneration(dictionaryName);
        const isCurrent = () => isOwned() && this._isPersistentLookupGenerationCurrent(
            dictionaryName,
            globalGeneration,
            generation,
        );
        this._setDictionaryHealth(dictionaryName, 'repairing', null);
        const startedAt = safePerformance.now();
        let recordCount = 0;
        let indexBytes = 0;
        try {
            for (const state of states) {
                if (!isCurrent()) { return false; }
                if (
                    this._importSessionActive ||
                    this._shardStateByFileName.get(state.fileName) !== state
                ) {
                    this._recordPersistentIndexFailure(dictionaryName, 'transient', 'Lookup index generation changed during repair');
                    this._setDictionaryHealth(dictionaryName, 'temporarilyUnavailable', 'Dictionary repair was superseded by a storage update');
                    return false;
                }
                const result = await this._rebuildLookupIndexForShard(state, () => (
                    isCurrent() &&
                    !this._importSessionActive &&
                    this._shardStateByFileName.get(state.fileName) === state
                ));
                recordCount += result.recordCount;
                indexBytes += result.indexBytes;
            }
            if (!isCurrent()) { return false; }
            if (
                this._importSessionActive ||
                states.some((state) => this._shardStateByFileName.get(state.fileName) !== state)
            ) {
                this._recordPersistentIndexFailure(dictionaryName, 'transient', 'Lookup index generation changed during repair');
                this._setDictionaryHealth(dictionaryName, 'temporarilyUnavailable', 'Dictionary repair was superseded by a storage update');
                return false;
            }
            // Rebuilding is not recovery until the replacement index reloads.
            this._invalidatePersistentLookupState(dictionaryName, false);
            reportDiagnostics('term-record-persistent-index-repair-complete', {
                dictionaryName,
                shardCount: states.length,
                recordCount,
                indexBytes,
                elapsedMs: safePerformance.now() - startedAt,
            });
            return true;
        } catch (error) {
            if (!isCurrent()) { return false; }
            const message = error instanceof Error ? error.message : String(error);
            const integrityFailure = error instanceof TermRecordIntegrityError;
            if (integrityFailure) {
                this.markDictionaryReimportRequired(dictionaryName, 'Dictionary record data is damaged');
            } else {
                this._setDictionaryHealth(
                    dictionaryName,
                    'temporarilyUnavailable',
                    'Dictionary repair could not access browser storage',
                );
            }
            reportDiagnostics('term-record-persistent-index-repair-failed', {
                dictionaryName,
                shardCount: states.length,
                elapsedMs: safePerformance.now() - startedAt,
                integrityFailure,
                error: message,
            });
            return false;
        }
    }

    /**
     * @param {TermRecordShardState} state
     * @param {() => boolean} [isCurrent]
     * @returns {Promise<{recordCount: number, indexBytes: number}>}
     * @throws {Error} If authoritative storage is invalid or the repair is superseded.
     */
    async _rebuildLookupIndexForShard(state, isCurrent = () => true) {
        /**
         * @throws {Error} If the repair no longer owns this dictionary generation.
         */
        const assertCurrent = () => {
            if (!isCurrent()) { throw new Error('Term-record index repair was superseded'); }
        };
        assertCurrent();
        if (this._recordsDirectoryHandle === null) {
            throw new Error('Term-record directory is unavailable');
        }
        let descriptorFile;
        try {
            descriptorFile = await state.fileHandle.getFile();
        } catch (error) {
            if (isStorageEntryNotFoundError(error)) {
                throw new TermRecordIntegrityError(`Term-record descriptor no longer exists: ${state.fileName}`);
            }
            throw error;
        }
        assertCurrent();
        state.fileLength = descriptorFile.size;
        if (descriptorFile.size < (BINARY_HEADER_PREFIX_BYTES + 2)) {
            throw new TermRecordIntegrityError(`Term-record descriptor is truncated: ${state.fileName}`);
        }
        const initialHeaderLength = Math.min(descriptorFile.size, BINARY_HEADER_PREFIX_BYTES + 2 + 4);
        const initialHeader = await this._readFileRange(descriptorFile, 0, initialHeaderLength);
        assertCurrent();
        if (!this._isBinaryFormat(initialHeader)) {
            throw new TermRecordIntegrityError(`Term-record descriptor header is invalid: ${state.fileName}`);
        }
        const initialView = new DataView(initialHeader.buffer, initialHeader.byteOffset, initialHeader.byteLength);
        const generationId = new Uint8Array(initialHeader.subarray(BINARY_MAGIC_BYTES, BINARY_HEADER_PREFIX_BYTES));
        state.generationId = generationId;
        let cursor = BINARY_HEADER_PREFIX_BYTES;
        const meta16 = initialView.getUint16(cursor, true); cursor += 2;
        let meta = meta16;
        if (meta16 === U16_NULL) {
            if ((cursor + 4) > initialHeader.byteLength) {
                throw new TermRecordIntegrityError(`Term-record shard metadata is truncated: ${state.fileName}`);
            }
            meta = initialView.getUint32(cursor, true); cursor += 4;
        }
        const customNameLength = (meta & 0xff) === ENTRY_CONTENT_DICT_NAME_CODE_CUSTOM ? (meta >>> 8) : 0;
        cursor += customNameLength;
        if (cursor > descriptorFile.size) {
            throw new TermRecordIntegrityError(`Term-record descriptor metadata is truncated: ${state.fileName}`);
        }

        const indexFileName = `${state.fileName}${LOOKUP_INDEX_FILE_SUFFIX}`;
        let indexFileHandle;
        let indexFile;
        try {
            indexFileHandle = await this._recordsDirectoryHandle.getFileHandle(indexFileName, {create: false});
            indexFile = await indexFileHandle.getFile();
        } catch (error) {
            if (isStorageEntryNotFoundError(error)) {
                throw new TermRecordIntegrityError(`Authoritative term-record container is missing: ${indexFileName}`);
            }
            throw error;
        }
        if (indexFile.size < LOOKUP_INDEX_FILE_HEADER_BYTES) {
            throw new TermRecordIntegrityError(`Authoritative term-record container is truncated: ${indexFileName}`);
        }
        const content = new Uint8Array(await indexFile.arrayBuffer());
        assertCurrent();
        const sourceView = new DataView(content.buffer, content.byteOffset, content.byteLength);
        if (this._textDecoder.decode(content.subarray(0, LOOKUP_INDEX_MAGIC_BYTES)) !== LOOKUP_INDEX_MAGIC_TEXT) {
            throw new TermRecordIntegrityError(`Authoritative term-record container header is invalid: ${indexFileName}`);
        }
        const sourceGeneration = content.subarray(24, LOOKUP_INDEX_FILE_HEADER_BYTES);
        if (!bytesEqual(sourceGeneration, generationId)) {
            throw new TermRecordIntegrityError(`Authoritative term-record generation does not match ${state.fileName}`);
        }
        let expectedDescriptorLength;
        try {
            expectedDescriptorLength = readSafeU64Le(sourceView, 8);
        } catch (error) {
            throw new TermRecordIntegrityError(`Authoritative descriptor length is invalid: ${state.fileName}: ${String(error)}`);
        }
        const sourceChunkCount = sourceView.getUint32(16, true);
        const sourceRecordCount = sourceView.getUint32(20, true);
        if (
            expectedDescriptorLength !== descriptorFile.size ||
            sourceChunkCount === 0 ||
            sourceRecordCount === 0
        ) {
            throw new TermRecordIntegrityError(`Authoritative term-record container metadata is invalid: ${indexFileName}`);
        }

        // FileSystemWritableFileStream publishes its staged replacement on
        // close. A failed or aborted repair therefore leaves the prior
        // authoritative container available for a later retry.
        const writable = await indexFileHandle.createWritable();
        let chunkCount = 0;
        let recordCount = 0;
        let indexBytes = LOOKUP_INDEX_FILE_HEADER_BYTES;
        let yieldDeadline = safePerformance.now() + REPAIR_YIELD_BUDGET_MS;
        try {
            // Creation itself can suspend. Keep this check inside the abort
            // scope so a newly opened, obsolete writer is always abandoned.
            assertCurrent();
            await writable.truncate(0);
            await writable.seek(0);
            await writable.write(new Uint8Array(LOOKUP_INDEX_FILE_HEADER_BYTES));
            cursor = LOOKUP_INDEX_FILE_HEADER_BYTES;
            for (let sourceChunk = 0; sourceChunk < sourceChunkCount; ++sourceChunk) {
                assertCurrent();
                if ((cursor + LOOKUP_INDEX_CHUNK_HEADER_BYTES) > content.byteLength) {
                    throw new TermRecordIntegrityError(`Authoritative chunk header is truncated: ${indexFileName}`);
                }
                const firstId = sourceView.getUint32(cursor, true); cursor += 4;
                const count = sourceView.getUint32(cursor, true); cursor += 4;
                let contentOffsetBase;
                try {
                    contentOffsetBase = readSafeU64Le(sourceView, cursor);
                } catch (error) {
                    throw new TermRecordIntegrityError(`Authoritative chunk content offset is invalid: ${state.fileName}: ${String(error)}`);
                }
                cursor += 8;
                const payloadLength = sourceView.getUint32(cursor, true); cursor += 4;
                const baseLength = sourceView.getUint32(cursor, true); cursor += 4;
                const baseHash = sourceView.getUint32(cursor, true); cursor += 4;
                const derivedHash = sourceView.getUint32(cursor, true); cursor += 4;
                const recordFieldsHash = sourceView.getUint32(cursor, true); cursor += 4;
                const formatFlags = sourceView.getUint32(cursor, true); cursor += 4;
                const lastId = firstId + count - 1;
                if (
                    firstId <= 0 ||
                    count === 0 ||
                    lastId > 0xffffffff ||
                    baseLength === 0 ||
                    baseLength + 16 > payloadLength ||
                    !isValidRecordFieldsFormat(formatFlags)
                ) {
                    throw new TermRecordIntegrityError(`Authoritative chunk metadata is invalid: ${state.fileName}`);
                }
                const payloadEnd = cursor + payloadLength;
                let recordFieldsLength;
                try {
                    recordFieldsLength = getRecordFieldsByteLength(content, payloadEnd, count, formatFlags);
                } catch (error) {
                    throw new TermRecordIntegrityError(`Authoritative chunk fields are invalid: ${state.fileName}: ${String(error)}`);
                }
                const recordFieldsEnd = payloadEnd + recordFieldsLength;
                if (!Number.isSafeInteger(recordFieldsEnd) || recordFieldsEnd > content.byteLength) {
                    throw new TermRecordIntegrityError(`Authoritative chunk payload is truncated: ${state.fileName}`);
                }
                const payload = content.subarray(cursor, payloadEnd);
                const recordFields = content.subarray(payloadEnd, recordFieldsEnd);
                let base;
                let derivedValid = false;
                try {
                    const sections = splitPersistedTermLookupIndex(payload);
                    base = sections.base;
                    derivedValid = (sections.derived.byteLength === 0 ? 0 : hashLookupIndexBytes(sections.derived)) === derivedHash;
                } catch (_) {
                    base = getPersistedTermLookupBaseBytes(payload, baseLength);
                }
                if (
                    base.byteLength !== baseLength ||
                    hashLookupIndexBytes(base) !== baseHash ||
                    hashLookupIndexBytes(recordFields) !== recordFieldsHash
                ) {
                    throw new TermRecordIntegrityError(`Authoritative term-record bytes are damaged: ${state.fileName}`);
                }
                if ((formatFlags === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD || persistedTermLookupBaseUsesZstdKeys(base)) && !isTermContentZstdInitialized()) {
                    await initializeTermContentZstd(void 0, {prewarmWorkers: false});
                }
                try {
                    validateRecordFields(recordFields, count, formatFlags, contentOffsetBase);
                } catch (error) {
                    throw new TermRecordIntegrityError(`Authoritative term-record fields are invalid: ${state.fileName}: ${String(error)}`);
                }
                let lookupPayload = payload;
                if (!derivedValid) {
                    lookupPayload = rebuildPersistedTermLookupIndexFromBase(base);
                } else {
                    try {
                        parseChecksummedPersistedTermLookupIndex(payload);
                    } catch (_) {
                        lookupPayload = rebuildPersistedTermLookupIndexFromBase(base);
                    }
                }
                const indexChunk = this._createLookupIndexChunk(
                    firstId,
                    count,
                    contentOffsetBase,
                    lookupPayload,
                    recordFields,
                    formatFlags,
                );
                await writable.write(indexChunk);
                ++chunkCount;
                recordCount += count;
                indexBytes += indexChunk.byteLength;
                cursor = recordFieldsEnd;
                if (safePerformance.now() >= yieldDeadline) {
                    await new Promise((resolve) => { setTimeout(resolve, 0); });
                    yieldDeadline = safePerformance.now() + REPAIR_YIELD_BUDGET_MS;
                }
            }
            if (
                chunkCount !== sourceChunkCount ||
                recordCount !== sourceRecordCount ||
                cursor !== content.byteLength
            ) {
                throw new TermRecordIntegrityError(`Authoritative term-record container is incomplete: ${state.fileName}`);
            }
            assertCurrent();
            const header = new Uint8Array(LOOKUP_INDEX_FILE_HEADER_BYTES);
            header.set(this._textEncoder.encode(LOOKUP_INDEX_MAGIC_TEXT), 0);
            const headerView = new DataView(header.buffer, header.byteOffset, header.byteLength);
            writeSafeU64Le(headerView, 8, descriptorFile.size);
            headerView.setUint32(16, chunkCount, true);
            headerView.setUint32(20, recordCount, true);
            header.set(generationId, 24);
            await writable.seek(0);
            await writable.write(header);
            assertCurrent();
            await writable.close();
        } catch (error) {
            const abort = Reflect.get(writable, 'abort');
            if (typeof abort === 'function') {
                try {
                    await /** @type {() => Promise<void>} */ (abort).call(writable);
                } catch (_) {
                    // Preserve the original repair failure.
                }
            }
            throw error;
        }
        return {recordCount, indexBytes};
    }

    /**
     * @param {string} dictionaryName
     * @returns {TermRecordShardState[]}
     */
    _getDictionaryShardStates(dictionaryName) {
        return [...this._shardStateByFileName.values()]
            .filter((state) => this._decodeDictionaryNameFromShardFileName(state.fileName) === dictionaryName)
            .sort((a, b) => a.fileName.localeCompare(b.fileName));
    }

    /**
     * @param {string} dictionaryName
     * @param {string} query
     * @param {'expression'|'reading'} field
     * @returns {number[]}
     */
    findTermIds(dictionaryName, query, field) {
        const chunks = this._persistentRecordChunksByDictionary.get(dictionaryName);
        if (this._persistentIndexLoadedDictionaryNames.has(dictionaryName) && typeof chunks !== 'undefined') {
            const queryBytes = this._textEncoder.encode(query);
            const queryHash = hashTermLookupKeyBytes(queryBytes);
            const ids = [];
            for (const chunk of chunks) {
                for (const row of findExactRows(chunk.lookupIndex, queryBytes, field, queryHash)) {
                    ids.push(chunk.firstId + row);
                }
            }
            return ids;
        }
        return [...(this.getDictionaryIndex(dictionaryName)[field].get(query) ?? [])];
    }

    /**
     * Resolves all requested readings for one expression together. Persistent
     * indexes verify per-row reading keys, avoiding reading-wide postings and
     * intersection sets. Record hydration remains the final pair oracle.
     * @param {string} dictionaryName
     * @param {string} expression
     * @param {{reading: string}[]} requests
     * @returns {Map<string, number[]>}
     */
    findTermPairCandidates(dictionaryName, expression, requests) {
        /** @type {Map<string, number[]>} */
        const matches = new Map();
        if (requests.length === 0) { return matches; }
        const chunks = this._persistentRecordChunksByDictionary.get(dictionaryName);
        if (this._persistentIndexLoadedDictionaryNames.has(dictionaryName) && typeof chunks !== 'undefined') {
            if (requests.length === 1) {
                const {reading} = requests[0];
                const ids = this._findSingleReadingTermPairCandidates(chunks, expression, reading);
                if (typeof ids !== 'undefined') { matches.set(reading, ids); }
                return matches;
            }
            const expressionBytes = this._textEncoder.encode(expression);
            const expressionHash = hashTermLookupKeyBytes(expressionBytes);
            /** @type {Map<string, {bytes: Uint8Array, hash: number}>|null} */
            let queries = null;
            for (const chunk of chunks) {
                const expressionKey = findExactKey(chunk.lookupIndex, expressionBytes, expressionHash);
                if (expressionKey < 0) { continue; }
                const {expressionPostingOffsets, expressionPostingRows} = chunk.lookupIndex;
                const postingStart = expressionPostingOffsets[expressionKey];
                const postingEnd = expressionPostingOffsets[expressionKey + 1];
                if (postingStart === postingEnd) { continue; }
                if (queries === null) {
                    queries = new Map();
                    for (const {reading} of requests) {
                        if (queries.has(reading)) { continue; }
                        const bytes = reading === expression ? expressionBytes : this._textEncoder.encode(reading);
                        queries.set(reading, {bytes, hash: reading === expression ? expressionHash : hashTermLookupKeyBytes(bytes)});
                    }
                }
                // Key IDs belong to one chunk. Resolve only after its expression
                // hits, so an ordinary miss never encodes or probes readings.
                /** @type {Map<string, number>} */
                const readingKeys = new Map();
                for (const [reading, {bytes, hash}] of queries) {
                    const key = reading === expression ? expressionKey : findExactKey(chunk.lookupIndex, bytes, hash);
                    if (key >= 0) { readingKeys.set(reading, key); }
                }
                if (readingKeys.size === 0) { continue; }
                for (let postingIndex = postingStart; postingIndex < postingEnd; ++postingIndex) {
                    const row = expressionPostingRows[postingIndex];
                    const rowReadingKey = chunk.lookupIndex.noReadings ? U16_NULL : chunk.lookupIndex.readingKeys[row];
                    const actualReadingKey = rowReadingKey === U16_NULL ? expressionKey : rowReadingKey;
                    for (const [reading, key] of readingKeys) {
                        if (actualReadingKey !== key) { continue; }
                        let ids = matches.get(reading);
                        if (typeof ids === 'undefined') { matches.set(reading, ids = []); }
                        ids.push(chunk.firstId + row);
                    }
                }
            }
            return matches;
        }
        const index = this.getDictionaryIndex(dictionaryName);
        const expressionIds = index.expression.get(expression) ?? [];
        if (expressionIds.length === 0) { return matches; }
        for (const reading of new Set(requests.map((request) => request.reading))) {
            // Equal text includes aliased readings omitted from reading postings.
            // The existing hydrated-record check rejects other readings later.
            const readingIds = reading === expression ? null : new Set(index.reading.get(reading) ?? []);
            const ids = readingIds === null ? [...expressionIds] : expressionIds.filter((id) => readingIds.has(id));
            if (ids.length > 0) { matches.set(reading, ids); }
        }
        return matches;
    }

    /**
     * Select one reading without building per-query/per-chunk maps. The batch
     * path uses the same validated chunk-local reading keys and row ordering.
     * @param {PersistentRecordChunk[]} chunks
     * @param {string} expression
     * @param {string} reading
     * @returns {number[]|undefined}
     */
    _findSingleReadingTermPairCandidates(chunks, expression, reading) {
        const expressionBytes = this._textEncoder.encode(expression);
        const expressionHash = hashTermLookupKeyBytes(expressionBytes);
        /** @type {Uint8Array|null} */
        let readingBytes = null;
        let readingHash = 0;
        /** @type {number[]|undefined} */
        let ids;
        for (const chunk of chunks) {
            const expressionKey = findExactKey(chunk.lookupIndex, expressionBytes, expressionHash);
            if (expressionKey < 0) { continue; }
            const {expressionPostingOffsets, expressionPostingRows} = chunk.lookupIndex;
            const start = expressionPostingOffsets[expressionKey];
            const end = expressionPostingOffsets[expressionKey + 1];
            if (start === end) { continue; }
            let readingKey = expressionKey;
            if (reading !== expression) {
                if (readingBytes === null) {
                    readingBytes = this._textEncoder.encode(reading);
                    readingHash = hashTermLookupKeyBytes(readingBytes);
                }
                readingKey = findExactKey(chunk.lookupIndex, readingBytes, readingHash);
                if (readingKey < 0) { continue; }
            }
            for (let index = start; index < end; ++index) {
                const row = expressionPostingRows[index];
                const rowReadingKey = chunk.lookupIndex.noReadings ? U16_NULL : chunk.lookupIndex.readingKeys[row];
                if ((rowReadingKey === U16_NULL ? expressionKey : rowReadingKey) !== readingKey) { continue; }
                if (typeof ids === 'undefined') { ids = []; }
                ids.push(chunk.firstId + row);
            }
        }
        return ids;
    }

    /**
     * Resolves expression and reading postings together so persistent chunks only
     * hash and probe the query once.
     * @param {string} dictionaryName
     * @param {string} query
     * @returns {{expression: number[], reading: number[]}}
     */
    findTermIdMatches(dictionaryName, query) {
        const chunks = this._persistentRecordChunksByDictionary.get(dictionaryName);
        if (this._persistentIndexLoadedDictionaryNames.has(dictionaryName) && typeof chunks !== 'undefined') {
            const queryBytes = this._textEncoder.encode(query);
            const queryHash = hashTermLookupKeyBytes(queryBytes);
            /** @type {number[]} */
            const expression = [];
            /** @type {number[]} */
            const reading = [];
            for (const chunk of chunks) {
                appendExactRowMatches(
                    chunk.lookupIndex,
                    queryBytes,
                    expression,
                    reading,
                    chunk.firstId,
                    queryHash,
                );
            }
            return {expression, reading};
        }
        const index = this.getDictionaryIndex(dictionaryName);
        return {
            expression: [...(index.expression.get(query) ?? [])],
            reading: [...(index.reading.get(query) ?? [])],
        };
    }

    /**
     * Resolves the same query across dictionaries while sharing UTF-8 encoding
     * and hashing, which are otherwise repeated for every enabled dictionary.
     * @param {string[]} dictionaryNames
     * @param {string} query
     * @param {ExactLookupView|null} [view=null]
     * @returns {Array<{expression: number[], reading: number[]}>}
     * @throws {Error} If a query is outside its exact lookup scope.
     */
    findTermIdMatchesForDictionaries(dictionaryNames, query, view = null) {
        if (view !== null && !view.terms.has(query)) { throw new Error('Term is outside the exact lookup scope'); }
        /** @type {Uint8Array|null} */
        let queryBytes = null;
        let queryHash = 0;
        return dictionaryNames.map((dictionaryName) => {
            const chunks = view?.dictionaryName === dictionaryName ?
view.chunks :
                (this._persistentIndexLoadedDictionaryNames.has(dictionaryName) ? this._persistentRecordChunksByDictionary.get(dictionaryName) : void 0);
            if (typeof chunks !== 'undefined') {
                if (queryBytes === null) {
                    queryBytes = this._textEncoder.encode(query);
                    queryHash = hashTermLookupKeyBytes(queryBytes);
                }
                /** @type {number[]} */
                const expression = [];
                /** @type {number[]} */
                const reading = [];
                for (const chunk of chunks) {
                    appendExactRowMatches(
                        chunk.lookupIndex,
                        queryBytes,
                        expression,
                        reading,
                        chunk.firstId,
                        queryHash,
                    );
                }
                return {expression, reading};
            }
            const index = this.getDictionaryIndex(dictionaryName);
            return {
                expression: [...(index.expression.get(query) ?? [])],
                reading: [...(index.reading.get(query) ?? [])],
            };
        });
    }

    /**
     * @param {Iterable<string>} dictionaryNames
     * @returns {Promise<void>}
     */
    async warmPrefixIndexes(dictionaryNames) {
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        let yieldDeadline = safePerformance.now() + PREFIX_WARM_YIELD_BUDGET_MS;
        for (const dictionaryName of dictionaryNames) {
            const chunks = this._persistentRecordChunksByDictionary.get(dictionaryName);
            if (!this._persistentIndexLoadedDictionaryNames.has(dictionaryName) || typeof chunks === 'undefined') {
                continue;
            }
            for (const chunk of chunks) {
                warmPersistedTermPrefixIndex(chunk.lookupIndex);
                if (safePerformance.now() < yieldDeadline) { continue; }
                await new Promise((resolve) => { setTimeout(resolve, 0); });
                yieldDeadline = safePerformance.now() + PREFIX_WARM_YIELD_BUDGET_MS;
            }
        }
    }

    /**
     * @param {string} dictionaryName
     * @param {string} query
     * @param {'expression'|'reading'} field
     * @param {boolean} [reverse=false]
     * @returns {Array<{id: number, exact: boolean}>}
     */
    findTermPrefixIdMatches(dictionaryName, query, field, reverse = false) {
        const chunks = this._persistentRecordChunksByDictionary.get(dictionaryName);
        if (this._persistentIndexLoadedDictionaryNames.has(dictionaryName) && typeof chunks !== 'undefined') {
            const queryBytes = this._textEncoder.encode(query);
            const matches = [];
            for (const chunk of chunks) {
                for (const {row, exact} of findPrefixRows(chunk.lookupIndex, queryBytes, field, reverse)) {
                    matches.push({id: chunk.firstId + row, exact});
                }
            }
            return matches;
        }
        const index = this.getDictionaryIndex(dictionaryName);
        const lookup = index[field];
        const matches = [];
        for (const [key, ids] of lookup) {
            const matched = reverse ? key.endsWith(query) : key.startsWith(query);
            if (!matched) { continue; }
            for (const id of ids) { matches.push({id, exact: key === query}); }
        }
        return matches;
    }

    /**
     * Resolves both prefix fields across dictionaries while sharing UTF-8
     * encoding and each persisted key-range scan.
     * @param {string[]} dictionaryNames
     * @param {string} query
     * @param {boolean} [reverse=false]
     * @returns {Array<{expression: Array<{id: number, exact: boolean}>, reading: Array<{id: number, exact: boolean}>}>}
     */
    findTermPrefixIdMatchesForDictionaries(dictionaryNames, query, reverse = false) {
        /** @type {Uint8Array|null} */
        let queryBytes = null;
        return dictionaryNames.map((dictionaryName) => {
            const chunks = this._persistentRecordChunksByDictionary.get(dictionaryName);
            if (this._persistentIndexLoadedDictionaryNames.has(dictionaryName) && typeof chunks !== 'undefined') {
                queryBytes ??= this._textEncoder.encode(query);
                /** @type {Array<{id: number, exact: boolean}>} */
                const expression = [];
                /** @type {Array<{id: number, exact: boolean}>} */
                const reading = [];
                for (const chunk of chunks) {
                    appendPrefixIdMatches(
                        chunk.lookupIndex,
                        queryBytes,
                        expression,
                        reading,
                        chunk.firstId,
                        reverse,
                    );
                }
                return {expression, reading};
            }
            return {
                expression: this.findTermPrefixIdMatches(dictionaryName, query, 'expression', reverse),
                reading: this.findTermPrefixIdMatches(dictionaryName, query, 'reading', reverse),
            };
        });
    }

    /**
     * @param {string} dictionaryName
     * @param {number} sequence
     * @returns {number[]}
     */
    findTermIdsBySequence(dictionaryName, sequence) {
        const chunks = this._persistentRecordChunksByDictionary.get(dictionaryName);
        if (this._persistentIndexLoadedDictionaryNames.has(dictionaryName) && typeof chunks !== 'undefined') {
            const ids = [];
            for (const chunk of chunks) {
                for (const row of findSequenceRows(chunk.lookupIndex, sequence)) {
                    ids.push(chunk.firstId + row);
                }
            }
            return ids;
        }
        return [...(this.getDictionaryIndex(dictionaryName).sequence.get(sequence) ?? [])];
    }

    /**
     * @param {string} dictionaryName
     * @returns {boolean}
     */
    hasPersistentTermLookupIndex(dictionaryName) {
        return (
            this._persistentIndexLoadedDictionaryNames.has(dictionaryName) &&
            this._persistentRecordChunksByDictionary.has(dictionaryName)
        );
    }

    /**
     * Reports already-validated persisted lookup state without loading or repairing it.
     * @param {string} dictionaryName
     * @returns {boolean}
     */
    isPersistentTermLookupIndexReady(dictionaryName) {
        return (
            this._recordsDirectoryHandle !== null &&
            this.hasPersistentTermLookupIndex(dictionaryName) &&
            this.getDictionaryHealth(dictionaryName).status === 'available' &&
            !this._storageMutationActive &&
            !this._pendingDictionaryDeletionNames.has(dictionaryName) &&
            !this._importSessionDictionaryNames.has(dictionaryName) &&
            !this._persistentIndexLoadPromiseByDictionary.has(dictionaryName) &&
            !this._persistentIndexRepairPromiseByDictionary.has(dictionaryName) &&
            !this._persistentIndexRepairRetryByDictionary.has(dictionaryName) &&
            !this._persistentIndexFailureByDictionary.has(dictionaryName)
        );
    }

    /**
     * @param {string} dictionaryName
     * @returns {boolean}
     */
    _hasCompleteDictionaryLookupState(dictionaryName) {
        if (this.hasPersistentTermLookupIndex(dictionaryName)) { return true; }
        return (
            this._allShardContentsLoaded &&
            this._loadedDictionaryNames.has(dictionaryName) &&
            (!this._importSessionActive || !this._importSessionDictionaryNames.has(dictionaryName)) &&
            this._hasRecordsForDictionary(dictionaryName)
        );
    }

    /**
     * @param {string} dictionaryName
     * @returns {number}
     */
    getDictionaryRecordCount(dictionaryName) {
        const chunks = this._persistentRecordChunksByDictionary.get(dictionaryName);
        if (this._persistentIndexLoadedDictionaryNames.has(dictionaryName) && typeof chunks !== 'undefined') {
            let count = 0;
            for (const chunk of chunks) { count += chunk.count; }
            return count;
        }
        const ids = this._getLiveRecordIdsForDictionary(dictionaryName);
        if (typeof ids !== 'undefined') { return ids.length; }
        let count = 0;
        for (const record of this._recordsById.values()) {
            if (record.dictionary === dictionaryName) { ++count; }
        }
        return count;
    }

    /**
     * Returns one authoritative ID page without materializing term records.
     * Persistent chunks already describe contiguous ID ranges, so derived index
     * builders can keep both ID and record hydration bounded.
     * @param {string} dictionaryName
     * @param {number} offset
     * @param {number} limit
     * @returns {number[]}
     */
    getDictionaryIdBatch(dictionaryName, offset, limit) {
        if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit <= 0) {
            return [];
        }
        const chunks = this._persistentRecordChunksByDictionary.get(dictionaryName);
        if (this._persistentIndexLoadedDictionaryNames.has(dictionaryName) && typeof chunks !== 'undefined') {
            const ids = [];
            let remainingOffset = offset;
            for (const chunk of chunks) {
                if (remainingOffset >= chunk.count) {
                    remainingOffset -= chunk.count;
                    continue;
                }
                const start = remainingOffset;
                const count = Math.min(chunk.count - start, limit - ids.length);
                for (let i = 0; i < count; ++i) {
                    ids.push(chunk.firstId + start + i);
                }
                remainingOffset = 0;
                if (ids.length >= limit) { break; }
            }
            return ids;
        }
        const liveIds = this._getLiveRecordIdsForDictionary(dictionaryName);
        if (typeof liveIds !== 'undefined') { return liveIds.slice(offset, offset + limit); }
        const ids = [];
        let matched = 0;
        for (const record of this._recordsById.values()) {
            if (record.dictionary !== dictionaryName) { continue; }
            if (matched++ < offset) { continue; }
            ids.push(record.id);
            if (ids.length >= limit) { break; }
        }
        return ids;
    }

    /**
     * @param {string} dictionaryName
     * @param {number} limit
     * @returns {number[]}
     */
    getDictionarySampleIds(dictionaryName, limit) {
        return this.getDictionaryIdBatch(dictionaryName, 0, limit);
    }

    /**
     * @param {Iterable<string>} dictionaryNames
     * @param {{repairMode?: 'await'|'background'}} [options]
     * @returns {Promise<void>}
     */
    async ensureDictionariesLoaded(dictionaryNames, {repairMode = 'await'} = {}) {
        if (repairMode !== 'await' && repairMode !== 'background') {
            throw new Error(`Invalid dictionary repair mode: ${repairMode}`);
        }
        // Persisted names are identities; whitespace and U+FEFF are significant.
        if (this._recordsDirectoryHandle === null) {
            for (const value of dictionaryNames) {
                const dictionaryName = `${value}`;
                if (
                    dictionaryName.length > 0 &&
                    !this._pendingDictionaryDeletionNames.has(dictionaryName) &&
                    this.getDictionaryHealth(dictionaryName).status !== 'reimportRequired'
                ) {
                    this._setDictionaryHealth(
                        dictionaryName,
                        'temporarilyUnavailable',
                        'Term-record directory is unavailable',
                    );
                }
            }
            return;
        }
        const globalGeneration = this._persistentLookupGeneration;
        /** @type {Map<string, number>} */
        const pending = new Map();
        for (const dictionaryName of dictionaryNames) {
            const name = `${dictionaryName}`;
            const existingRepair = this._persistentIndexRepairPromiseByDictionary.get(name);
            if (typeof existingRepair !== 'undefined') {
                if (repairMode === 'await') {
                    await existingRepair;
                } else {
                    continue;
                }
            }
            const healthStatus = this.getDictionaryHealth(name).status;
            if (
                name.length === 0 ||
                this._pendingDictionaryDeletionNames.has(name) ||
                healthStatus === 'reimportRequired' ||
                (repairMode === 'background' && Date.now() < (this._persistentIndexRepairRetryByDictionary.get(name)?.retryAt ?? 0)) ||
                (healthStatus === 'available' && this._hasCompleteDictionaryLookupState(name))
            ) {
                continue;
            }
            pending.set(name, this._getPersistentLookupGeneration(name));
        }
        if (pending.size === 0) { return; }
        /**
         * @param {string} name
         * @returns {boolean}
         */
        const isCurrent = (name) => {
            const generation = pending.get(name);
            return (
                typeof generation === 'number' &&
                this._isPersistentLookupGenerationCurrent(name, globalGeneration, generation)
            );
        };
        const persistentIndexNames = [...pending.keys()];
        /** @type {string[]} */
        const persistentIndexLoadedNames = [];
        let nextPersistentIndex = 0;
        const loadNextPersistentIndex = async () => {
            while (true) {
                const index = nextPersistentIndex++;
                if (index >= persistentIndexNames.length) { return; }
                const dictionaryName = persistentIndexNames[index];
                if (!isCurrent(dictionaryName)) { continue; }
                if (
                    await this._tryLoadPersistentDictionaryIndex(dictionaryName) &&
                    isCurrent(dictionaryName)
                ) {
                    persistentIndexLoadedNames.push(dictionaryName);
                }
            }
        };
        const persistentIndexLoadConcurrency = Math.min(3, persistentIndexNames.length);
        await Promise.all(
            Array.from({length: persistentIndexLoadConcurrency}, () => loadNextPersistentIndex()),
        );
        for (const dictionaryName of persistentIndexLoadedNames) {
            if (isCurrent(dictionaryName) && pending.delete(dictionaryName)) {
                this._loadedDictionaryNames.add(dictionaryName);
            }
        }
        if (pending.size === 0) { return; }

        // The derived lookup section can be rebuilt from each container's
        // authoritative base. Serialize repairs to cap CPU and memory.
        for (const [dictionaryName, generation] of pending) {
            if (!isCurrent(dictionaryName)) {
                pending.delete(dictionaryName);
                continue;
            }
            const failure = this._persistentIndexFailureByDictionary.get(dictionaryName);
            if (failure?.kind === 'transient') {
                this._setDictionaryHealth(
                    dictionaryName,
                    'temporarilyUnavailable',
                    failure.message || 'Dictionary lookup data is temporarily unavailable',
                );
                pending.delete(dictionaryName);
                continue;
            }
            this._setDictionaryHealth(dictionaryName, 'repairPending', 'Dictionary lookup index needs repair');
            const repair = this._tryRepairPersistentDictionaryIndex(dictionaryName, false, repairMode === 'background');
            if (repairMode === 'background') {
                pending.delete(dictionaryName);
                continue;
            }
            if (!await repair) { continue; }
            // A successful repair invalidates exactly this dictionary once.
            // Do not adopt any additional invalidation from a concurrent update.
            if (!this._isPersistentLookupGenerationCurrent(
                dictionaryName,
                globalGeneration,
                generation + 1,
            )) {
                pending.delete(dictionaryName);
                continue;
            }
            pending.set(dictionaryName, generation + 1);
            if (
                await this._tryLoadPersistentDictionaryIndex(dictionaryName) &&
                isCurrent(dictionaryName)
            ) {
                pending.delete(dictionaryName);
                this._loadedDictionaryNames.add(dictionaryName);
            }
        }
        if (pending.size === 0) { return; }

        for (const dictionaryName of pending.keys()) {
            if (isCurrent(dictionaryName)) {
                this._setDictionaryHealth(
                    dictionaryName,
                    'temporarilyUnavailable',
                    'Dictionary lookup data is unavailable',
                );
            }
        }
    }

    /**
     * @param {string} dictionaryName
     */
    _discardMaterializedDictionary(dictionaryName) {
        const ids = this._getLiveRecordIdsForDictionary(dictionaryName) ?? this._recordsById.keys();
        for (const id of ids) {
            const record = this._recordsById.get(id);
            if (record?.dictionary === dictionaryName) {
                this._deleteRecord(id);
            }
        }
        this._recordIdsByDictionary.delete(dictionaryName);
        this._recordIdStaleDictionaryNames.delete(dictionaryName);
        this._indexByDictionary.delete(dictionaryName);
        this._loadedDictionaryNames.delete(dictionaryName);
    }

    /**
     * @returns {Promise<void>}
     */
    async ensureAllDictionariesLoaded() {
        if (this._allShardContentsLoaded || this._recordsDirectoryHandle === null) {
            return;
        }
        /** @type {string[]} */
        const dictionaryNames = [];
        for (const fileName of this._shardStateByFileName.keys()) {
            const dictionaryName = this._decodeDictionaryNameFromShardFileName(fileName);
            if (dictionaryName !== null && dictionaryName.length > 0 && !dictionaryNames.includes(dictionaryName)) {
                dictionaryNames.push(dictionaryName);
            }
        }
        await this.ensureDictionariesLoaded(dictionaryNames);
        this._allShardContentsLoaded = dictionaryNames.every((name) => this._hasCompleteDictionaryLookupState(name));
        // Lookup readiness does not reserve IDs: lazy chunks need not have materialized records.
        // Keep the allocator scan pending until it has inspected every authoritative container.
    }

    /**
     * @param {string[]|null} [expectedDictionaryNames]
     * @returns {Promise<{
     * expectedShardCount: number,
     * actualShardCount: number,
     * missingShardCount: number,
     * missingShardFileNames: string[],
     * missingDictionaryNames: string[],
     * orphanShardCount: number,
     * orphanShardFileNames: string[],
     * orphanDictionaryNames: string[],
     * removedOrphanShardCount: number,
     * invalidShardPayloadCount: number,
     * invalidShardFileNames: string[],
     * rewroteAllShardsFromMemory: boolean
     * }>}
     */
    async verifyIntegrity(expectedDictionaryNames = null) {
        if (!this._allShardContentsLoaded && this._recordsById.size === 0) {
            /** @type {Set<string>|null} */
            const expectedNames = Array.isArray(expectedDictionaryNames) ?
                new Set(expectedDictionaryNames.filter((name) => typeof name === 'string' && name.length > 0)) :
                null;
            /** @type {Set<string>} */
            const actualNames = new Set();
            /** @type {Map<string, string[]>} */
            const actualFileNamesByDictionary = new Map();
            for (const fileName of this._shardStateByFileName.keys()) {
                const dictionaryName = this._decodeDictionaryNameFromShardFileName(fileName);
                if (dictionaryName === null) { continue; }
                actualNames.add(dictionaryName);
                const fileNames = actualFileNamesByDictionary.get(dictionaryName);
                if (typeof fileNames === 'undefined') {
                    actualFileNamesByDictionary.set(dictionaryName, [fileName]);
                } else {
                    fileNames.push(fileName);
                }
            }
            /** @type {string[]} */
            let missingDictionaryNames = [];
            /** @type {string[]} */
            let orphanDictionaryNames = [];
            if (expectedNames !== null) {
                missingDictionaryNames = [...expectedNames].filter((name) => !actualNames.has(name)).sort();
                orphanDictionaryNames = [...actualNames].filter((name) => !expectedNames.has(name)).sort();
            }
            const orphanShardFileNames = orphanDictionaryNames
                .flatMap((name) => actualFileNamesByDictionary.get(name) ?? [])
                .sort();
            let removedOrphanShardCount = 0;
            for (const dictionaryName of orphanDictionaryNames) {
                try {
                    // A failed deletion must still retire every codec shard
                    // for this identity. A later import may use another codec.
                    await this._deleteShardByDictionary(dictionaryName);
                } catch (error) {
                    reportDiagnostics('term-record-orphan-shard-cleanup-failed', {
                        dictionaryName,
                        error: error instanceof Error ? error.message : String(error),
                    });
                    continue;
                }
                removedOrphanShardCount += actualFileNamesByDictionary.get(dictionaryName)?.length ?? 0;
            }
            const summary = {
                expectedShardCount: expectedNames?.size ?? 0,
                actualShardCount: this._shardStateByFileName.size,
                missingShardCount: missingDictionaryNames.length,
                missingShardFileNames: missingDictionaryNames.map((name) => this._getShardFileName(name)),
                missingDictionaryNames,
                orphanShardCount: orphanShardFileNames.length,
                orphanShardFileNames,
                orphanDictionaryNames,
                removedOrphanShardCount,
                invalidShardPayloadCount: this._invalidShardFileNames.length,
                invalidShardFileNames: [...this._invalidShardFileNames].sort(),
                rewroteAllShardsFromMemory: false,
            };
            reportDiagnostics('term-record-shard-integrity-summary', summary);
            return summary;
        }
        /** @type {Map<string, string[]>} */
        const actualFilesByShardKey = new Map();
        /** @type {Map<string, Set<string>>} */
        const actualShardKeysByDictionary = new Map();
        for (const fileName of this._shardStateByFileName.keys()) {
            const shardInfo = this._decodeShardInfoFromShardFileName(fileName);
            if (shardInfo === null) { continue; }
            const shardKey = this._getShardFileName(shardInfo.dictionaryName, shardInfo.contentDictName);
            const existing = actualFilesByShardKey.get(shardKey);
            if (typeof existing === 'undefined') {
                actualFilesByShardKey.set(shardKey, [fileName]);
            } else {
                existing.push(fileName);
            }
            let dictKeys = actualShardKeysByDictionary.get(shardInfo.dictionaryName);
            if (typeof dictKeys === 'undefined') {
                dictKeys = new Set();
                actualShardKeysByDictionary.set(shardInfo.dictionaryName, dictKeys);
            }
            dictKeys.add(shardKey);
        }

        /** @type {Set<string>} */
        const expectedShardKeys = new Set();
        for (const record of this._recordsById.values()) {
            const shardKey = this._getShardFileName(record.dictionary, record.entryContentDictName);
            expectedShardKeys.add(shardKey);
        }
        if (Array.isArray(expectedDictionaryNames)) {
            for (const dictionaryName of expectedDictionaryNames) {
                if (typeof dictionaryName !== 'string' || dictionaryName.length === 0) { continue; }
                const actualKeys = actualShardKeysByDictionary.get(dictionaryName);
                if (typeof actualKeys !== 'undefined' && actualKeys.size > 0) {
                    for (const key of actualKeys) { expectedShardKeys.add(key); }
                } else {
                    expectedShardKeys.add(this._getShardFileName(dictionaryName));
                }
            }
        }

        /** @type {string[]} */
        const missingShardFileNames = [];
        /** @type {string[]} */
        const orphanShardFileNames = [];
        for (const shardKey of expectedShardKeys) {
            if (!actualFilesByShardKey.has(shardKey)) {
                missingShardFileNames.push(shardKey);
            }
        }
        for (const [shardKey, fileNames] of actualFilesByShardKey) {
            if (!expectedShardKeys.has(shardKey)) {
                orphanShardFileNames.push(...fileNames);
            }
        }

        let removedOrphanShardCount = 0;
        for (const fileName of orphanShardFileNames) {
            try {
                // Remove the descriptor first so a partial cleanup cannot leave
                // a discoverable dictionary without its authoritative container.
                await this._removeStorageFileOrTruncate(fileName, true);
                await this._removeStorageFileOrTruncate(`${fileName}${LOOKUP_INDEX_FILE_SUFFIX}`, true);
            } catch (error) {
                reportDiagnostics('term-record-orphan-shard-cleanup-failed', {
                    fileName,
                    error: error instanceof Error ? error.message : String(error),
                });
                continue;
            }
            this._shardStateByFileName.delete(fileName);
            const shardInfo = this._decodeShardInfoFromShardFileName(fileName);
            if (shardInfo !== null) {
                const shardKey = this._getShardFileName(shardInfo.dictionaryName, shardInfo.contentDictName);
                if (this._activeAppendShardStateByKey.get(shardKey)?.fileName === fileName) {
                    this._activeAppendShardStateByKey.delete(shardKey);
                }
                this._invalidatePersistentLookupState(shardInfo.dictionaryName);
            }
            ++removedOrphanShardCount;
        }

        const missingDictionaryNames = missingShardFileNames
            .map((fileName) => this._decodeDictionaryNameFromShardFileName(fileName))
            .filter((value) => typeof value === 'string');
        const orphanDictionaryNames = orphanShardFileNames
            .map((fileName) => this._decodeDictionaryNameFromShardFileName(fileName))
            .filter((value) => typeof value === 'string');

        const summary = {
            expectedShardCount: expectedShardKeys.size,
            actualShardCount: this._shardStateByFileName.size,
            missingShardCount: missingShardFileNames.length,
            missingShardFileNames: [...missingShardFileNames].sort(),
            missingDictionaryNames: [...new Set(missingDictionaryNames)].sort(),
            orphanShardCount: orphanShardFileNames.length,
            orphanShardFileNames: [...orphanShardFileNames].sort(),
            orphanDictionaryNames: [...new Set(orphanDictionaryNames)].sort(),
            removedOrphanShardCount,
            invalidShardPayloadCount: this._invalidShardFileNames.length,
            invalidShardFileNames: [...this._invalidShardFileNames].sort(),
            rewroteAllShardsFromMemory: false,
        };
        reportDiagnostics('term-record-shard-integrity-summary', summary);
        return summary;
    }

    /**
     * @param {Uint8Array} content
     * @returns {boolean}
     */
    _isBinaryFormat(content) {
        if (content.byteLength < BINARY_HEADER_PREFIX_BYTES) {
            return false;
        }
        const magic = this._textDecoder.decode(content.subarray(0, BINARY_MAGIC_BYTES));
        return magic === BINARY_MAGIC_TEXT;
    }

    /**
     * @param {string} value
     * @returns {{meta: number, bytes: Uint8Array|null}}
     * @throws {RangeError} If a custom dictionary name exceeds the persisted format limit.
     */
    _encodeEntryContentDictNameMeta(value) {
        switch (value) {
            case '':
            case 'raw':
                return {meta: ENTRY_CONTENT_DICT_NAME_CODE_RAW, bytes: null};
            case RAW_TERM_CONTENT_DICT_NAME:
                return {meta: ENTRY_CONTENT_DICT_NAME_CODE_RAW_V2, bytes: null};
            case RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME:
                return {meta: ENTRY_CONTENT_DICT_NAME_CODE_RAW_V3, bytes: null};
            case RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME:
                return {meta: ENTRY_CONTENT_DICT_NAME_CODE_RAW_V4, bytes: null};
            case 'jmdict':
                return {meta: ENTRY_CONTENT_DICT_NAME_CODE_JMDICT, bytes: null};
            case RAW_TERM_CONTENT_TOKEN_DICT_NAME:
                return {meta: ENTRY_CONTENT_DICT_NAME_CODE_RAW_V6, bytes: null};
            default: {
                const bytes = this._textEncoder.encode(value);
                if (bytes.byteLength > 0x00ffffff) {
                    throw new RangeError('Term-record content dictionary name exceeds the shard format limit');
                }
                return {meta: (((bytes.byteLength >>> 0) << 8) | ENTRY_CONTENT_DICT_NAME_CODE_CUSTOM) >>> 0, bytes};
            }
        }
    }

    /**
     * @param {Uint8Array} content
     * @param {number} offset
     * @param {number} length
     * @returns {string}
     */
    _decodeString(content, offset, length) {
        if (length <= 0) {
            return '';
        }
        const bytes = content.subarray(offset, offset + length);
        // Some browser TextDecoder implementations reject shared WASM views.
        // Copy only this string; ordinary buffers stay on the no-copy path.
        // Shared memory can exist without an exposed same-realm constructor.
        return this._textDecoder.decode(bytes.buffer instanceof ArrayBuffer ? bytes : Uint8Array.from(bytes));
    }

    /**
     * @param {string} value
     * @returns {string}
     */
    _reverseString(value) {
        let result = '';
        for (let i = value.length - 1; i >= 0; --i) {
            const c = value.charCodeAt(i);
            if (
                (c & 0xfc00) === 0xdc00 &&
                i > 0
            ) {
                const c2 = value.charCodeAt(i - 1);
                if ((c2 & 0xfc00) === 0xd800) {
                    result += value[i - 1] + value[i];
                    --i;
                    continue;
                }
            }
            result += value[i];
        }
        return result;
    }

    /**
     * @param {TermRecord[]} records
     * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null} [preinternedPlan]
     * @returns {Promise<{contentOffsetBase: number, lookupIndexBytes: Uint8Array, recordFields: Uint8Array, recordFieldsFormat: number}>}
     */
    async _encodeRecords(records, preinternedPlan = null) {
        if (records.length === 0) {
            return {
                contentOffsetBase: 0,
                lookupIndexBytes: new Uint8Array(0),
                recordFields: new Uint8Array(0),
                recordFieldsFormat: LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY,
            };
        }
        const contentOffsetBase = getContentOffsetBase(records.map(({entryContentOffset}) => entryContentOffset));
        const useFloat64Scores = records.some(({score}) => !isLosslessInt32Score(score));
        const recordFieldsFormat = useFloat64Scores ?
            LOOKUP_INDEX_RECORD_FIELDS_FORMAT_FLOAT64_SCORE :
            LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY;
        const recordFieldsBytesPerRow = useFloat64Scores ?
            FLOAT64_SCORE_RECORD_FIELDS_BYTES :
            LOOKUP_INDEX_RECORD_FIELDS_BYTES;
        const recordFields = new Uint8Array(records.length * recordFieldsBytesPerRow);
        const recordFieldsView = new DataView(recordFields.buffer);
        const readingEqualsExpressionList = new Uint8Array(records.length);
        const sequenceList = new Array(records.length);
        /** @type {Array<{expressionBytes: Uint8Array, readingBytes: Uint8Array|null, sequence: number|null}>|null} */
        const lookupRows = hasCompleteTermRecordPreinternedPlan(preinternedPlan, records.length) ? null : new Array(records.length);
        for (let i = 0; i < records.length; ++i) {
            const record = records[i];
            const {entryContentOffset, entryContentLength} = record;
            getContentOffsetDelta(entryContentOffset, contentOffsetBase);
            validateContentLength(entryContentLength);
            const expression = record.expression ?? '';
            const reading = record.reading ?? expression;
            const readingEqualsExpression = record.readingEqualsExpression ?? (reading === expression);
            const sequence = record.sequence ?? -1;
            const fieldOffset = i * recordFieldsBytesPerRow;
            recordFieldsView.setUint32(fieldOffset, getContentOffsetDelta(entryContentOffset, contentOffsetBase), true);
            recordFieldsView.setUint32(fieldOffset + 4, entryContentLength < 0 ? U32_NULL : entryContentLength, true);
            if (useFloat64Scores) {
                recordFieldsView.setFloat64(fieldOffset + 8, record.score, true);
            } else {
                recordFieldsView.setInt32(fieldOffset + 8, record.score, true);
            }
            readingEqualsExpressionList[i] = readingEqualsExpression ? 1 : 0;
            sequenceList[i] = sequence;
            if (lookupRows !== null) {
                lookupRows[i] = {
                    expressionBytes: record.expressionBytes instanceof Uint8Array ? record.expressionBytes : this._textEncoder.encode(expression),
                    readingBytes: readingEqualsExpression ?
                        null :
                        (
                            record.readingBytes instanceof Uint8Array ?
                                record.readingBytes :
                                this._textEncoder.encode(reading)
                        ),
                    sequence: sequence >= 0 ? sequence : null,
                };
            }
        }
        const lookupIndexBytes = lookupRows === null ?
            encodePersistedTermLookupIndexFromPreinternedPlan(
                /** @type {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan} */ (preinternedPlan),
                readingEqualsExpressionList,
                sequenceList,
                records.length,
            ) :
            encodePersistedTermLookupIndex(lookupRows);
        return {
            contentOffsetBase,
            lookupIndexBytes,
            recordFields,
            recordFieldsFormat,
        };
    }

    /**
     * Encodes the hot artifact path as columnar random-access fields. Content
     * lengths use u16 and repeated scores use per-chunk u16 dictionary keys;
     * unusual chunks fall back to the legacy fixed-width rows.
     * @param {{rowCount: number, scoreList: number[]|Int32Array|Float64Array, uniformScore?: number, fixedContentOffsetBase?: number, fixedContentLength?: number, resolvedContentReferences?: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}}} chunk
     * @param {number[]|Uint32Array|Float64Array} contentOffsets
     * @param {number[]|Uint32Array} contentLengths
     * @param {number} contentOffsetBase
     * @returns {Uint8Array}
     * @throws {RangeError} If a row points outside the private reference table.
     */
    _encodeArtifactRecordFields(chunk, contentOffsets, contentLengths, contentOffsetBase) {
        const count = chunk.rowCount;
        const useFixedContentSpan = hasFixedContentSpan(chunk, count);
        const hasUniformInt32Score = (
            typeof chunk.uniformScore === 'number' &&
            Number.isInteger(chunk.uniformScore) &&
            chunk.uniformScore >= -0x80000000 &&
            chunk.uniformScore <= 0x7fffffff
        );
        const useFloat64Scores = !hasUniformInt32Score && !(chunk.scoreList instanceof Int32Array) && chunk.scoreList.some((score) => !isLosslessInt32Score(score ?? 0));
        if (useFloat64Scores) {
            const output = new Uint8Array(count * FLOAT64_SCORE_RECORD_FIELDS_BYTES);
            const view = new DataView(output.buffer);
            for (let i = 0; i < count; ++i) {
                const fieldOffset = i * FLOAT64_SCORE_RECORD_FIELDS_BYTES;
                const contentOffset = getArtifactContentOffset(chunk, contentOffsets, i, useFixedContentSpan);
                const contentLength = getArtifactContentLength(chunk, contentLengths, i);
                view.setUint32(fieldOffset, contentOffset < 0 ? U32_NULL : contentOffset - contentOffsetBase, true);
                view.setUint32(fieldOffset + 4, contentLength < 0 ? U32_NULL : contentLength, true);
                view.setFloat64(fieldOffset + 8, chunk.scoreList[i] ?? 0, true);
            }
            return output;
        }
        /* eslint-disable @stylistic/semi */
        const directReferences = getSynchronousRecordFieldReferences(chunk, count)
        if (
            directReferences !== null &&
            (hasUniformInt32Score || chunk.scoreList instanceof Int32Array) &&
            count > 0 &&
            directReferences.lengths.length === directReferences.offsets.length
        ) {
            const {uniqueIndexList, offsets: resolvedOffsets, lengths: resolvedLengths} = directReferences
            const refCount = resolvedOffsets.length
            const nativeEncodePacked = resolvedNativeLookupChecks?.encodePackedOffsetRecordFields ?? null
            if (
                nativeEncodePacked !== null &&
                this._experimentalReferenceTableFields &&
                this._importSessionActive &&
                count >= PACKED_RECORD_FIELDS_MIN_ROWS &&
                refCount * 2 > count
            ) {
                const nativePacked = nativeEncodePacked({
                    uniqueIndexList,
                    resolvedOffsets,
                    resolvedLengths,
                    count,
                    contentOffsetBase,
                    scoreList: hasUniformInt32Score ? null : /** @type {Int32Array} */ (chunk.scoreList),
                    uniformScore: hasUniformInt32Score ? /** @type {number} */ (chunk.uniformScore) : 0,
                    hasUniformScore: hasUniformInt32Score,
                    maxPackedCap: MAX_PACKED_RECORD_FIELDS_BYTES,
                    borrowOutput: true,
                })
                if (nativePacked !== null) {
                    return tryCompressPackedRecordFieldsWithZstd(nativePacked, count, true)
                }
            }
            let allLengthsCompact = true
            let allOffsetsNonNegative = true
            for (let u = 0; u < refCount; ++u) {
                if (resolvedLengths[u] >= U16_NULL) {
                    allLengthsCompact = false
                    break
                }
                if (resolvedOffsets[u] < 0) {
                    allOffsetsNonNegative = false
                }
            }
            if (allLengthsCompact) {
                const scoreList = chunk.scoreList
                const firstScore = hasUniformInt32Score ? /** @type {number} */ (chunk.uniformScore) : scoreList[0]
                let firstDiff = hasUniformInt32Score ? count : 1
                if (!hasUniformInt32Score) {
                    for (; firstDiff < count; ++firstDiff) {
                        if (scoreList[firstDiff] !== firstScore) { break }
                    }
                }
                const allSameScore = firstDiff === count
                /** @type {number[]} */
                const scores = [firstScore]
                /** @type {Uint16Array|null} */
                let scoreKeys = null
                let compact = true
                if (!allSameScore) {
                    if (count <= MAX_REUSABLE_RECORD_FIELD_SCRATCH_ROWS) {
                        if (sharedScoreKeysScratch === null || sharedScoreKeysScratch.length < count) {
                            sharedScoreKeysScratch = new Uint16Array(count)
                        }
                        scoreKeys = sharedScoreKeysScratch
                    } else {
                        scoreKeys = new Uint16Array(count)
                    }
                    scoreKeys.fill(0, 0, firstDiff)
                    /** @type {Map<number, number>|null} */
                    let scoreIndexes = null
                    let usedSlotCount = 1
                    const firstSlot = (Math.imul(firstScore, 0x9e3779b1) >>> 20) & COMPACT_SCORE_HASH_MASK
                    sharedScoreHashKeys[firstSlot] = firstScore
                    sharedScoreHashValues[firstSlot] = 1
                    sharedScoreHashUsedSlots[0] = firstSlot
                    let lastScore = firstScore
                    let lastScoreKey = 0
                    for (let i = firstDiff; i < count; ++i) {
                        const score = scoreList[i]
                        if (score === lastScore) {
                            scoreKeys[i] = lastScoreKey
                            continue
                        }
                        let scoreIndex = -1
                        if (scoreIndexes === null) {
                            let slot = (Math.imul(score, 0x9e3779b1) >>> 20) & COMPACT_SCORE_HASH_MASK
                            for (;;) {
                                const stored = sharedScoreHashValues[slot]
                                if (stored === 0) {
                                    scoreIndex = scores.length
                                    if (scoreIndex >= U16_NULL) {
                                        compact = false
                                        break
                                    }
                                    if (usedSlotCount < COMPACT_SCORE_HASH_MAX_LOAD) {
                                        sharedScoreHashKeys[slot] = score
                                        sharedScoreHashValues[slot] = scoreIndex + 1
                                        sharedScoreHashUsedSlots[usedSlotCount++] = slot
                                    } else {
                                        scoreIndexes = new Map()
                                        for (let s = 0; s < scores.length; ++s) { scoreIndexes.set(scores[s], s) }
                                        scoreIndexes.set(score, scoreIndex)
                                    }
                                    scores.push(score)
                                    break
                                }
                                if (sharedScoreHashKeys[slot] === score) {
                                    scoreIndex = stored - 1
                                    break
                                }
                                slot = (slot + 1) & COMPACT_SCORE_HASH_MASK
                            }
                            if (!compact) { break }
                        } else {
                            scoreIndex = scoreIndexes.get(score) ?? -1
                            if (scoreIndex < 0) {
                                scoreIndex = scores.length
                                if (scoreIndex >= U16_NULL) {
                                    compact = false
                                    break
                                }
                                scoreIndexes.set(score, scoreIndex)
                                scores.push(score)
                            }
                        }
                        lastScore = score
                        lastScoreKey = scoreIndex
                        scoreKeys[i] = scoreIndex
                    }
                    for (let u = 0; u < usedSlotCount; ++u) {
                        sharedScoreHashValues[sharedScoreHashUsedSlots[u]] = 0
                    }
                }
                const compactByteLength = COMPACT_RECORD_FIELDS_HEADER_BYTES +
                (scores.length * 4) +
                (count * COMPACT_RECORD_FIELDS_BYTES_PER_ROW)
                if (compact && scores.length < U16_NULL && compactByteLength < count * LOOKUP_INDEX_RECORD_FIELDS_BYTES) {
                    if (this._experimentalReferenceTableFields && this._importSessionActive) {
                        for (let i = 0; i < count; ++i) {
                            if (uniqueIndexList[i] >= refCount) {
                                throw new RangeError(`Invalid resolved term content reference index: ${uniqueIndexList[i]}`)
                            }
                        }
                        const refScoreKeys = scoreKeys === null ? null : scoreKeys.subarray(0, count)
                        if (count >= PACKED_RECORD_FIELDS_MIN_ROWS) {
                            const maxPackedByteLength = Math.min(compactByteLength, MAX_PACKED_RECORD_FIELDS_BYTES)
                            const packedFields = refCount * 2 <= count ?
                                (
                                    encodePackedReferenceRecordFields(directReferences, count, contentOffsetBase, scores, refScoreKeys, maxPackedByteLength) ??
                                    encodePackedOffsetRecordFieldsFromReferences(directReferences, count, contentOffsetBase, allOffsetsNonNegative, scores, refScoreKeys, maxPackedByteLength, false) ??
                                    encodePackedOffsetRecordFieldsFromReferences(directReferences, count, contentOffsetBase, allOffsetsNonNegative, scores, refScoreKeys, maxPackedByteLength, true)
                                ) :
                                (
                                    encodePackedOffsetRecordFieldsFromReferences(directReferences, count, contentOffsetBase, allOffsetsNonNegative, scores, refScoreKeys, maxPackedByteLength, false) ??
                                    encodePackedOffsetRecordFieldsFromReferences(directReferences, count, contentOffsetBase, allOffsetsNonNegative, scores, refScoreKeys, maxPackedByteLength, true) ??
                                    encodePackedReferenceRecordFields(directReferences, count, contentOffsetBase, scores, refScoreKeys, maxPackedByteLength)
                                )
                            if (packedFields !== null) { return tryCompressPackedRecordFieldsWithZstd(packedFields, count) }
                        }
                        const referenceFields = encodeReferenceRecordFields(directReferences, count, contentOffsetBase, scores, refScoreKeys, compactByteLength)
                        if (referenceFields !== null) { return referenceFields }
                    }
                    const output = new Uint8Array(compactByteLength)
                    const header = new Uint32Array(output.buffer, 0, COMPACT_RECORD_FIELDS_HEADER_BYTES / 4)
                    header[0] = COMPACT_RECORD_FIELDS_MAGIC
                    header[1] = count
                    header[2] = scores.length
                    header[3] = LOOKUP_INDEX_RECORD_FIELDS_FORMAT_COMPACT
                    let cursor = COMPACT_RECORD_FIELDS_HEADER_BYTES
                    const outputScores = new Int32Array(output.buffer, cursor, scores.length)
                    for (let s = 0; s < scores.length; ++s) { outputScores[s] = scores[s] }
                    cursor += scores.length * 4
                    const outputOffsets = new Uint32Array(output.buffer, cursor, count)
                    cursor += count * 4
                    const outputLengths = new Uint16Array(output.buffer, cursor, count)
                    if (refCount * 4 <= count * 3) {
                        let deltaOffsets
                        if (refCount <= MAX_REUSABLE_RECORD_FIELD_SCRATCH_ROWS) {
                            if (sharedDeltaOffsetsScratch === null || sharedDeltaOffsetsScratch.length < refCount) {
                                sharedDeltaOffsetsScratch = new Uint32Array(refCount)
                            }
                            deltaOffsets = sharedDeltaOffsetsScratch
                        } else {
                            deltaOffsets = new Uint32Array(refCount)
                        }
                        if (allOffsetsNonNegative) {
                            for (let u = 0; u < refCount; ++u) {
                                deltaOffsets[u] = (resolvedOffsets[u] - contentOffsetBase) >>> 0
                            }
                        } else {
                            for (let u = 0; u < refCount; ++u) {
                                const offset = resolvedOffsets[u]
                                deltaOffsets[u] = offset < 0 ? U32_NULL : (offset - contentOffsetBase) >>> 0
                            }
                        }
                        let prevU = -1
                        let prevOff = 0
                        let prevLen = 0
                        for (let i = 0; i < count; ++i) {
                            const u = uniqueIndexList[i]
                            if (u !== prevU) {
                                if (u >= refCount) {
                                    throw new RangeError(`Invalid resolved term content reference index: ${u}`)
                                }
                                prevU = u
                                prevOff = deltaOffsets[u]
                                prevLen = resolvedLengths[u]
                            }
                            outputOffsets[i] = prevOff
                            outputLengths[i] = prevLen
                        }
                    } else if (allOffsetsNonNegative) {
                        for (let i = 0; i < count; ++i) {
                            const u = uniqueIndexList[i]
                            if (u >= refCount) {
                                throw new RangeError(`Invalid resolved term content reference index: ${u}`)
                            }
                            outputOffsets[i] = (resolvedOffsets[u] - contentOffsetBase) >>> 0
                            outputLengths[i] = resolvedLengths[u]
                        }
                    } else {
                        for (let i = 0; i < count; ++i) {
                            const u = uniqueIndexList[i]
                            if (u >= refCount) {
                                throw new RangeError(`Invalid resolved term content reference index: ${u}`)
                            }
                            const offset = resolvedOffsets[u]
                            outputOffsets[i] = offset < 0 ? U32_NULL : offset - contentOffsetBase
                            outputLengths[i] = resolvedLengths[u]
                        }
                    }
                    cursor += count * 2
                    if (!allSameScore && scoreKeys !== null) {
                        new Uint16Array(output.buffer, cursor, count).set(scoreKeys.subarray(0, count))
                    }
                    return output
                }
            }
        }
        const offsets = directReferences === null ? new Uint32Array(count) : null
        const lengths = directReferences === null ? new Uint16Array(count) : null
        /* eslint-enable @stylistic/semi */
        const scoreKeys = new Uint16Array(count);
        /** @type {number[]} */
        const scores = [];
        /** @type {Map<number, number>} */
        const scoreIndexes = new Map();
        // Common integer scores use a bounded table. Store the key plus one
        // so zero can mark an unseen score without initializing the table.
        const inlineScoreIndexes = chunk.scoreList instanceof Int32Array && count >= COMPACT_SCORE_TABLE_MIN_ROWS ?
            new Uint16Array(COMPACT_SCORE_TABLE_RADIUS * 2) :
            null;
        let compact = true;
        for (let i = 0; i < count; ++i) {
            /* eslint-disable-next-line @stylistic/semi */
            const contentOffset = directReferences === null ? getArtifactContentOffset(chunk, contentOffsets, i, useFixedContentSpan) : 0
            const contentLength = getArtifactContentLength(chunk, contentLengths, i);
            if (contentLength >= U16_NULL) {
                compact = false;
                break;
            }
            /* eslint-disable @stylistic/semi */
            if (offsets !== null && lengths !== null) {
                offsets[i] = contentOffset < 0 ? U32_NULL : contentOffset - contentOffsetBase
                lengths[i] = contentLength < 0 ? U16_NULL : contentLength
            }
            /* eslint-enable @stylistic/semi */
            const score = hasUniformInt32Score ? /** @type {number} */ (chunk.uniformScore) : (chunk.scoreList[i] ?? 0);
            const inlineScore = score + COMPACT_SCORE_TABLE_RADIUS;
            const useInlineScore = inlineScoreIndexes !== null && inlineScore >= 0 && inlineScore < inlineScoreIndexes.length;
            let scoreIndex = useInlineScore ? inlineScoreIndexes[inlineScore] - 1 : (scoreIndexes.get(score) ?? -1);
            if (scoreIndex < 0) {
                scoreIndex = scores.length;
                if (scoreIndex >= U16_NULL) {
                    compact = false;
                    break;
                }
                if (useInlineScore) {
                    inlineScoreIndexes[inlineScore] = scoreIndex + 1;
                } else {
                    scoreIndexes.set(score, scoreIndex);
                }
                scores.push(score);
            }
            scoreKeys[i] = scoreIndex;
        }
        const compactByteLength = COMPACT_RECORD_FIELDS_HEADER_BYTES +
        (scores.length * 4) +
        (count * COMPACT_RECORD_FIELDS_BYTES_PER_ROW);
        if (
            !compact ||
            scores.length === 0 ||
            // The reader reserves this score count even though the last key fits u16.
            scores.length >= U16_NULL ||
            compactByteLength >= count * LOOKUP_INDEX_RECORD_FIELDS_BYTES
        ) {
            const legacy = new Uint8Array(count * LOOKUP_INDEX_RECORD_FIELDS_BYTES);
            const legacyU32 = new Uint32Array(legacy.buffer);
            const legacyI32 = new Int32Array(legacy.buffer);
            for (let i = 0; i < count; ++i) {
                const fieldOffset = i * 3;
                const contentOffset = getArtifactContentOffset(chunk, contentOffsets, i, useFixedContentSpan);
                const contentLength = getArtifactContentLength(chunk, contentLengths, i);
                legacyU32[fieldOffset] = contentOffset < 0 ? U32_NULL : contentOffset - contentOffsetBase;
                legacyU32[fieldOffset + 1] = contentLength < 0 ? U32_NULL : contentLength;
                legacyI32[fieldOffset + 2] = hasUniformInt32Score ? /** @type {number} */ (chunk.uniformScore) : (chunk.scoreList[i] ?? 0);
            }
            return legacy;
        }
        if (this._experimentalReferenceTableFields && this._importSessionActive && directReferences !== null) {
            const referenceFields = encodeReferenceRecordFields(directReferences, count, contentOffsetBase, scores, scoreKeys, compactByteLength);
            if (referenceFields !== null) { return referenceFields; }
        }
        const output = new Uint8Array(compactByteLength);
        const header = new Uint32Array(output.buffer, 0, COMPACT_RECORD_FIELDS_HEADER_BYTES / 4);
        header[0] = COMPACT_RECORD_FIELDS_MAGIC;
        header[1] = count;
        header[2] = scores.length;
        header[3] = LOOKUP_INDEX_RECORD_FIELDS_FORMAT_COMPACT;
        let cursor = COMPACT_RECORD_FIELDS_HEADER_BYTES;
        new Int32Array(output.buffer, cursor, scores.length).set(scores);
        cursor += scores.length * 4;
        /* eslint-disable @stylistic/semi */
        const outputOffsets = new Uint32Array(output.buffer, cursor, count)
        cursor += count * 4
        const outputLengths = new Uint16Array(output.buffer, cursor, count)
        if (directReferences !== null) {
            // No await or caller-controlled getter separates these passes.
            // Write final columns directly instead of allocating and copying
            // another six bytes per row of offset/length staging.
            const {uniqueIndexList, offsets: resolvedOffsets, lengths: resolvedLengths} = directReferences
            for (let i = 0; i < count; ++i) {
                const unique = uniqueIndexList[i]
                const offset = resolvedOffsets[unique]
                outputOffsets[i] = offset < 0 ? U32_NULL : offset - contentOffsetBase
                outputLengths[i] = resolvedLengths[unique]
            }
        } else if (offsets !== null && lengths !== null) {
            outputOffsets.set(offsets)
            outputLengths.set(lengths)
        }
        /* eslint-enable @stylistic/semi */
        cursor += count * 2;
        new Uint16Array(output.buffer, cursor, count).set(scoreKeys);
        return output;
    }

    /**
     * @param {{dictionary: string, rowCount: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: boolean[]|Uint8Array, scoreList: number[]|Int32Array|Float64Array, uniformScore?: number, sequenceList: (number|undefined)[]|Int32Array|Float64Array, fixedContentOffsetBase?: number, fixedContentLength?: number, resolvedContentReferences?: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}, precompressedRecordFields?: import('./term-record-packed-fields.js').PrecompressedPackedRecordFields, precompressedRecordFieldsBySegment?: Map<string, import('./term-record-packed-fields.js').PrecompressedPackedRecordFields>}} chunk
     * @param {number[]|Uint32Array|Float64Array} contentOffsets
     * @param {number[]|Uint32Array} contentLengths
     * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null} [preinternedPlan]
     * @param {Uint8Array|null} [preparedLookupIndexBytes=null]
     * @param {number|null} [validatedContentOffsetBase=null]
     * @returns {Promise<{contentOffsetBase: number, lookupIndexBytes: Uint8Array, recordFields: Uint8Array, recordFieldsFormat: number, recordFieldsHash?: number|null, validationMs: number, recordFieldEncodeMs: number, lookupIndexEncodeMs: number}>}
     */
    async _encodeArtifactChunkRecords(chunk, contentOffsets, contentLengths, preinternedPlan = null, preparedLookupIndexBytes = null, validatedContentOffsetBase = null) {
        if (chunk.rowCount === 0) {
            return {
                contentOffsetBase: 0,
                lookupIndexBytes: new Uint8Array(0),
                recordFields: new Uint8Array(0),
                recordFieldsFormat: LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY,
                recordFieldsHash: null,
                validationMs: 0,
                recordFieldEncodeMs: 0,
                lookupIndexEncodeMs: 0,
            };
        }
        const tValidationStart = safePerformance.now();
        let contentOffsetBase = validatedContentOffsetBase;
        if (contentOffsetBase === null) {
            contentOffsetBase = Number.POSITIVE_INFINITY;
            let maxContentOffset = Number.NEGATIVE_INFINITY;
            for (let i = 0; i < chunk.rowCount; ++i) {
                const contentOffset = getArtifactContentOffset(chunk, contentOffsets, i);
                const contentLength = getArtifactContentLength(chunk, contentLengths, i);
                validateContentOffset(contentOffset);
                validateContentLength(contentLength);
                if (contentOffset >= 0) {
                    contentOffsetBase = Math.min(contentOffsetBase, contentOffset);
                    maxContentOffset = Math.max(maxContentOffset, contentOffset);
                }
            }
            if (contentOffsetBase === Number.POSITIVE_INFINITY) { contentOffsetBase = 0; }
            getContentOffsetDelta(maxContentOffset, contentOffsetBase);
        }
        const validationMs = safePerformance.now() - tValidationStart;
        const tRecordEncodeStart = safePerformance.now();
        /** @type {Uint8Array} */
        let recordFields;
        /** @type {number} */
        let recordFieldsFormat;
        /** @type {number|null} */
        let recordFieldsHash = null;
        const precompressedRecordFields = chunk.precompressedRecordFields ?? null;
        const directReferences = precompressedRecordFields !== null ?
            getSynchronousRecordFieldReferences(chunk, chunk.rowCount) :
            null;
        if (
            precompressedRecordFields !== null &&
            this._experimentalReferenceTableFields &&
            this._importSessionActive &&
            directReferences !== null &&
            precompressedRecordFields.rowCount === chunk.rowCount &&
            precompressedRecordFields.uniqueCount === directReferences.offsets.length &&
            directReferences.offsets.length > 0 &&
            directReferences.offsets[0] === contentOffsetBase &&
            contentOffsetBase <= Number.MAX_SAFE_INTEGER - MAX_CONTENT_OFFSET_DELTA &&
            precompressedRecordFields.bytes instanceof Uint8Array &&
            (
                precompressedRecordFields.format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED ||
                precompressedRecordFields.format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD ||
                precompressedRecordFields.format === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4
            ) &&
            Number.isInteger(precompressedRecordFields.hash) &&
            precompressedRecordFields.hash >= 0 &&
            precompressedRecordFields.hash <= 0xffffffff &&
            getRecordFieldsByteLength(precompressedRecordFields.bytes, 0, chunk.rowCount, precompressedRecordFields.format) === precompressedRecordFields.bytes.byteLength
        ) {
            recordFields = precompressedRecordFields.bytes;
            recordFieldsFormat = precompressedRecordFields.format;
            recordFieldsHash = precompressedRecordFields.hash;
        } else {
            recordFields = this._encodeArtifactRecordFields(
                chunk,
                contentOffsets,
                contentLengths,
                contentOffsetBase,
            );
            // Compact fields are strictly smaller than legacy fields; float64 fields
            // have their own fixed width. Infer the format from the emitted bytes
            // so the encoder remains the only owner of score representation.
            recordFieldsFormat = recordFields.byteLength === chunk.rowCount * FLOAT64_SCORE_RECORD_FIELDS_BYTES ?
                LOOKUP_INDEX_RECORD_FIELDS_FORMAT_FLOAT64_SCORE :
                (recordFields.byteLength === chunk.rowCount * LOOKUP_INDEX_RECORD_FIELDS_BYTES ?
                    LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY :
                    new DataView(recordFields.buffer, recordFields.byteOffset, recordFields.byteLength).getUint32(12, true));
        }
        const recordFieldEncodeMs = safePerformance.now() - tRecordEncodeStart;
        const tLookupIndexEncodeStart = safePerformance.now();
        let lookupIndexBytes = preparedLookupIndexBytes;
        if (lookupIndexBytes === null) {
            lookupIndexBytes = hasCompleteTermRecordPreinternedPlan(preinternedPlan, chunk.rowCount) ?
                encodePersistedTermLookupIndexFromPreinternedPlan(
                    /** @type {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan} */ (preinternedPlan),
                    chunk.readingEqualsExpressionList,
                    chunk.sequenceList,
                    chunk.rowCount,
                ) :
                encodePersistedTermLookupIndex(Array.from({length: chunk.rowCount}, (_, i) => {
                    const readingEqualsExpression = chunk.readingEqualsExpressionList[i] === true || chunk.readingEqualsExpressionList[i] === 1;
                    const sequence = chunk.sequenceList[i];
                    return {
                        expressionBytes: chunk.expressionBytesList[i],
                        readingBytes: readingEqualsExpression ? null : chunk.readingBytesList[i],
                        sequence: typeof sequence === 'number' && sequence >= 0 ? sequence : null,
                    };
                }));
        }
        return {
            contentOffsetBase,
            lookupIndexBytes,
            recordFields,
            recordFieldsFormat,
            recordFieldsHash,
            validationMs,
            recordFieldEncodeMs,
            lookupIndexEncodeMs: preparedLookupIndexBytes === null ? safePerformance.now() - tLookupIndexEncodeStart : 0,
        };
    }

    /**
     * @param {TermRecordShardState} state
     * @param {number} firstId
     * @param {number} count
     * @param {string|null} [contentDictNameOverride=null]
     * @param {number} contentOffsetBase
     * @param {Uint8Array|null} [lookupIndexBytes=null]
     * @param {Uint8Array|null} [recordFields=null]
     * @param {number} [recordFieldsFormat=LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY]
     * @param {Uint32Array|null} [routeFilter=null]
     * @param {boolean} [recordFieldsValidatedByEncoder=false]
     * @param {boolean} [allowSplitChunkBuffers=false]
     * @param {number|null} [precomputedRecordFieldsHash=null]
     * @param {Uint32Array|null} [leadByteMask=null]
     * @returns {Promise<void>}
     */
    async _appendEncodedChunk(
        state,
        firstId,
        count,
        contentDictNameOverride = null,
        contentOffsetBase = 0,
        lookupIndexBytes = null,
        recordFields = null,
        recordFieldsFormat = LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY,
        routeFilter = null,
        recordFieldsValidatedByEncoder = false,
        allowSplitChunkBuffers = false,
        precomputedRecordFieldsHash = null,
        leadByteMask = null,
    ) {
        if (count <= 0) { return; }
        await this._validateShardAppendFormat(state);
        if (state.queuedWriteError !== null) { throw state.queuedWriteError; }
        if (state.lookupIndexWriteError !== null) { throw state.lookupIndexWriteError; }
        const firstRecord = this._recordsById.get(firstId) ?? null;
        const contentDictName = contentDictNameOverride ?? firstRecord?.entryContentDictName ?? 'raw';
        if (state.sharedContentDictName === null) {
            state.sharedContentDictName = contentDictName;
        } else if (state.sharedContentDictName !== contentDictName) {
            throw new Error(`Mixed entryContentDictName values are not supported within shard ${state.fileName}`);
        }

        /** @type {Uint8Array|null} */
        const binaryHeader = state.fileLength === 0 ?
            this._createBinaryHeader(state.sharedContentDictName, state.generationId) :
            null;
        const chunks = binaryHeader === null ? [] : [binaryHeader];
        let totalBytes = 0;
        for (const pendingChunk of chunks) {
            totalBytes += pendingChunk.byteLength;
        }
        state.pendingWriteChunks.push(...chunks);
        state.pendingWriteBytes += totalBytes;
        state.fileLength += totalBytes;
        if (
            binaryHeader !== null &&
            this._importSessionActive &&
            state.initialFileLength === 0 &&
            (state.freshHeaderFlushPromise === null || typeof state.freshHeaderFlushPromise === 'undefined') &&
            state.freshSyncAccessPromise !== null &&
            typeof state.freshSyncAccessPromise !== 'undefined'
        ) {
            state.pendingWriteChunks = [];
            state.pendingWriteBytes = 0;
            const headerCopy = binaryHeader;
            state.freshHeaderFlushPromise = (async () => {
                /** @type {FileSystemSyncAccessHandle|null} */
                let access = null;
                let writeError = /** @type {Error|null} */ (null);
                let wroteAny = false;
                try {
                    const preopenedPromise = state.freshSyncAccessPromise;
                    state.freshSyncAccessPromise = null;
                    access = preopenedPromise !== null ? await preopenedPromise : null;
                    if (access === null) {
                        const fileHandle = state.fileHandle ?? await this._ensureShardFileHandle(state);
                        if (fileHandle !== null && typeof fileHandle.createSyncAccessHandle === 'function') {
                            access = await fileHandle.createSyncAccessHandle();
                        }
                    }
                    if (access === null) {
                        throw new Error(`SyncAccessHandle unavailable for fresh shard ${state.fileName}`);
                    }
                    if (access.getSize() !== 0) {
                        throw new Error(`Unexpected non-empty fresh shard ${state.fileName}`);
                    }
                    state.importWriteStarted = true;
                    let off = 0;
                    while (off < headerCopy.byteLength) {
                        const view = off === 0 ? headerCopy : headerCopy.subarray(off);
                        wroteAny = true;
                        const written = access.write(view, {at: off});
                        if (!Number.isSafeInteger(written) || written <= 0 || written > view.byteLength) {
                            throw new Error(`Short SyncAccessHandle header write for ${state.fileName}`);
                        }
                        off += written;
                    }
                    access.flush();
                    state.freshHeaderFlushed = true;
                } catch (error) {
                    writeError = error instanceof Error ? error : new Error(String(error));
                    if (wroteAny && access !== null) {
                        try {
                            access.truncate(0);
                            access.flush();
                        } catch (_) { /* Best-effort cleanup of partial fresh shard header. */ }
                    }
                } finally {
                    if (access !== null) {
                        try {
                            access.close();
                        } catch (closeError) {
                            if (writeError === null) {
                                writeError = closeError instanceof Error ? closeError : new Error(String(closeError));
                            }
                        }
                    }
                }
                if (writeError !== null) {
                    state.pendingWriteChunks.unshift(headerCopy);
                    state.pendingWriteBytes += headerCopy.byteLength;
                    throw writeError;
                }
            })().catch(() => {});
        }
        if (
            state.initialFileLength === 0 &&
            lookupIndexBytes instanceof Uint8Array &&
            lookupIndexBytes.byteLength > 0
        ) {
            // Amortize module startup only for substantial index outputs. The
            // checksum implementation independently handles small sections in JS.
            const checks = this._importSessionActive && lookupIndexBytes.byteLength >= 256 * 1024 ?
                await getNativeLookupChecks() :
null;
            const sourceBytes = this._rawTermBankSourceBytes ?? 0;
            const totalChunkBytes = recordFields instanceof Uint8Array ?
                LOOKUP_INDEX_CHUNK_HEADER_BYTES + lookupIndexBytes.byteLength + recordFields.byteLength :
                0;
            const workerMayOwnChunk = this._indexWorkerMayOwnChunk(sourceBytes);
            const splitChunkBuffers = (
                allowSplitChunkBuffers &&
                this._importSessionActive &&
                workerMayOwnChunk &&
                sourceBytes >= MIN_EXACT_LOOKUP_SOURCE_BYTES &&
                lookupIndexBytes.buffer instanceof ArrayBuffer &&
                Reflect.get(lookupIndexBytes.buffer, 'resizable') !== true &&
                lookupIndexBytes.byteOffset === 0 &&
                lookupIndexBytes.byteLength === lookupIndexBytes.buffer.byteLength &&
                recordFields instanceof Uint8Array &&
                recordFields.buffer instanceof ArrayBuffer &&
                Reflect.get(recordFields.buffer, 'resizable') !== true &&
                recordFields.byteOffset === 0 &&
                recordFields.byteLength === recordFields.buffer.byteLength &&
                lookupIndexBytes.buffer !== recordFields.buffer
            );
            if (splitChunkBuffers && recordFields instanceof Uint8Array) {
                const header = this._createLookupIndexChunkHeader(
                    firstId,
                    count,
                    contentOffsetBase,
                    lookupIndexBytes,
                    recordFields,
                    recordFieldsFormat,
                    checks?.checksum,
                    recordFieldsValidatedByEncoder,
                    precomputedRecordFieldsHash,
                );
                if (
                    !this._exactLookupRouteAbandoned &&
                    sourceBytes >= MIN_RETAINED_EXACT_LOOKUP_SOURCE_BYTES
                ) {
                    this._recordExactLookupRouteChunk(state, firstId, count, header, lookupIndexBytes, routeFilter, totalChunkBytes, leadByteMask, recordFields);
                }
                state.pendingLookupIndexChunks.push(header, lookupIndexBytes, recordFields);
                ++state.pendingLookupIndexChunkCount;
                if (recordFieldsFormat === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_REFERENCES) { ++this._referenceTableFieldChunkCount; }
                if (
                    recordFieldsFormat === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED ||
                    recordFieldsFormat === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD ||
                    recordFieldsFormat === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4 ||
                    (lookupIndexBytes.byteLength >= 8 && new DataView(lookupIndexBytes.buffer, lookupIndexBytes.byteOffset, 8).getUint32(4, true) === 9)
                ) {
                    ++this._compactLookupIndexChunkCount;
                }
                state.pendingLookupIndexBytes += totalChunkBytes;
                state.pendingLookupIndexRecordCount += count;
            } else {
                const lookupIndexChunk = this._createLookupIndexChunk(
                    firstId,
                    count,
                    contentOffsetBase,
                    lookupIndexBytes,
                    recordFields,
                    recordFieldsFormat,
                    checks?.checksum,
                    recordFieldsValidatedByEncoder,
                    precomputedRecordFieldsHash,
                );
                if (
                    this._importSessionActive && !this._exactLookupRouteAbandoned &&
                    sourceBytes >= MIN_RETAINED_EXACT_LOOKUP_SOURCE_BYTES
                ) {
                    this._recordExactLookupRouteChunk(state, firstId, count, lookupIndexChunk, lookupIndexBytes, routeFilter, lookupIndexChunk.byteLength, leadByteMask);
                }
                state.pendingLookupIndexChunks.push(lookupIndexChunk);
                ++state.pendingLookupIndexChunkCount;
                if (recordFieldsFormat === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_REFERENCES) { ++this._referenceTableFieldChunkCount; }
                if (
                    recordFieldsFormat === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED ||
                    recordFieldsFormat === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD ||
                    recordFieldsFormat === LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4 ||
                    (lookupIndexBytes.byteLength >= 8 && new DataView(lookupIndexBytes.buffer, lookupIndexBytes.byteOffset, 8).getUint32(4, true) === 9)
                ) {
                    ++this._compactLookupIndexChunkCount;
                }
                state.pendingLookupIndexBytes += lookupIndexChunk.byteLength;
                state.pendingLookupIndexRecordCount += count;
            }
            if (state.pendingLookupIndexBytes >= LOOKUP_INDEX_FLUSH_THRESHOLD_BYTES) {
                await this._flushPendingLookupIndexChunks(state, !this._importSessionActive);
            } else if (
                this._importSessionActive &&
                state.lookupIndexChunkCount === 0 &&
                state.lookupIndexWritePromise === null &&
                state.pendingLookupIndexBytes >= EAGER_IMPORT_LOOKUP_INDEX_WRITE_START_BYTES
            ) {
                await this._flushPendingLookupIndexChunks(state, false);
            }
        }

        if (
            !this._importSessionActive ||
            state.pendingWriteBytes >= this._flushThresholdBytes
        ) {
            await this._flushPendingWritesForShard(state);
            if (!this._importSessionActive) {
                await this._closeShardWritable(state);
            }
        }
    }

    /**
     * Reuse complete immutable encoder output for local read-only writers.
     * Keep worker-eligible copies here so they can overlap earlier worker I/O.
     * @param {TermRecordShardState} state
     * @param {number} firstId
     * @param {number} count
     * @param {Uint8Array} chunk
     * @param {Uint8Array} payload
     * @param {Uint32Array|null} preparedFilter
     * @param {number} [chunkByteLength=chunk.byteLength]
     * @param {Uint32Array|null} [leadByteMask=null]
     * @param {Uint8Array|null} [splitRecordFields=null]
     */
    _recordExactLookupRouteChunk(state, firstId, count, chunk, payload, preparedFilter, chunkByteLength = chunk.byteLength, leadByteMask = null, splitRecordFields = null) {
        const dictionaryName = this._decodeDictionaryNameFromShardFileName(state.fileName);
        if (dictionaryName === null) { return; }
        /** @type {ExactLookupRoute} */
        const route = this._exactLookupRoute ?? {
            dictionaryName, shards: new Map(), bytes: 0, cachedBytes: 0, chunkCount: 0, published: false,
        };
        const sourceBytes = this._rawTermBankSourceBytes ?? 0;
        const retainedOnly = sourceBytes < MIN_EXACT_LOOKUP_SOURCE_BYTES;
        const workerMayOwnChunk = this._indexWorkerMayOwnChunk(sourceBytes);
        const isSplitInput = (
            splitRecordFields instanceof Uint8Array &&
            chunk.byteLength === LOOKUP_INDEX_CHUNK_HEADER_BYTES &&
            chunk.byteLength + payload.byteLength + splitRecordFields.byteLength === chunkByteLength
        );
        const canRetainChunk = (chunk.byteLength === chunkByteLength || isSplitInput) && route.cachedBytes + chunkByteLength <= MAX_EXACT_LOOKUP_CACHED_BYTES;
        const {base: payloadBase, derived: payloadDerived} = splitPersistedTermLookupIndex(payload);
        const omitDerived = payloadDerived.byteLength === 0;
        const filter = (!retainedOnly || omitDerived) ? buildTermLookupFilterFromBase(payloadBase, preparedFilter) : null;
        const validLeadMask = leadByteMask instanceof Uint32Array && leadByteMask.length === 8 ? leadByteMask : null;
        const filterBytes = (filter?.byteLength ?? 0) + (validLeadMask?.byteLength ?? 0);
        if (
            (retainedOnly ? (!canRetainChunk || (omitDerived && filter === null)) : filter === null) ||
            route.dictionaryName !== dictionaryName ||
            route.chunkCount >= MAX_EXACT_LOOKUP_ROUTE_CHUNKS ||
            route.bytes + filterBytes > MAX_EXACT_LOOKUP_ROUTE_BYTES
        ) {
            this._exactLookupRoute = null;
            this._exactLookupRouteAbandoned = true;
            return;
        }
        /** @type {Uint8Array|null} */
        let retainedChunk = null;
        if (canRetainChunk) {
            if (workerMayOwnChunk) {
                retainedChunk = new Uint8Array(chunkByteLength);
                retainedChunk.set(chunk.subarray(0, LOOKUP_INDEX_CHUNK_HEADER_BYTES), 0);
                const origin = getNativeTermLookupEncoding(payload);
                const producerProof = (
                    origin !== null &&
                    origin.baseLength === payloadBase.byteLength &&
                    origin.derivedLength === payloadDerived.byteLength
                ) ?
                    origin :
                    null;
                copyTermLookupWriterPayload(retainedChunk, LOOKUP_INDEX_CHUNK_HEADER_BYTES, payload, producerProof);
                const recordFieldsOffset = LOOKUP_INDEX_CHUNK_HEADER_BYTES + payload.byteLength;
                retainedChunk.set(
                    isSplitInput ? splitRecordFields : chunk.subarray(recordFieldsOffset),
                    recordFieldsOffset,
                );
            } else {
                retainedChunk = chunk;
                this._retainedLookupIndexChunks.add(chunk);
            }
        }
        let shard = route.shards.get(state);
        if (typeof shard === 'undefined') {
            shard = {end: LOOKUP_INDEX_FILE_HEADER_BYTES, generationId: new Uint8Array(state.generationId), recordCount: 0, chunks: [], indexFileHandle: null};
            route.shards.set(state, shard);
        }
        const start = shard.end;
        shard.end += chunkByteLength;
        shard.recordCount += count;
        shard.chunks.push({
            firstId,
            count,
            start,
            end: shard.end,
            header: (retainedChunk ?? chunk).slice(0, LOOKUP_INDEX_CHUNK_HEADER_BYTES),
            filter,
            leadByteMask: validLeadMask,
            bytes: retainedChunk,
            payloadLength: payload.byteLength,
        });
        route.bytes += filterBytes;
        route.cachedBytes += retainedChunk?.byteLength ?? 0;
        ++route.chunkCount;
        this._exactLookupRoute = route;
    }

    /**
     * @param {string} [contentDictName]
     * @param {Uint8Array} [generationId]
     * @returns {Uint8Array}
     * @throws {Error} If the generation ID or dictionary metadata is invalid.
     */
    _createBinaryHeader(contentDictName = 'raw', generationId = this._createShardGenerationId()) {
        const header = this._textEncoder.encode(BINARY_MAGIC_TEXT);
        if (!(generationId instanceof Uint8Array) || generationId.byteLength !== SHARD_GENERATION_BYTES) {
            throw new Error('Invalid term-record shard generation ID');
        }
        const {meta: entryContentDictNameMeta, bytes: entryContentDictNameBytes} = this._encodeEntryContentDictNameMeta(contentDictName);
        const hasExtendedMeta = entryContentDictNameMeta > ENTRY_CONTENT_DICT_NAME_VALUE_MASK;
        const output = new Uint8Array(
            header.byteLength +
            SHARD_GENERATION_BYTES +
            2 +
            (hasExtendedMeta ? 4 : 0) +
            (entryContentDictNameBytes?.byteLength ?? 0),
        );
        output.set(header, 0);
        output.set(generationId, header.byteLength);
        const view = new DataView(output.buffer, output.byteOffset, output.byteLength);
        let cursor = BINARY_HEADER_PREFIX_BYTES;
        if (hasExtendedMeta) {
            view.setUint16(cursor, U16_NULL, true); cursor += 2;
            view.setUint32(cursor, entryContentDictNameMeta >>> 0, true); cursor += 4;
        } else {
            view.setUint16(cursor, entryContentDictNameMeta >>> 0, true); cursor += 2;
        }
        if (entryContentDictNameBytes !== null) {
            output.set(entryContentDictNameBytes, cursor);
        }
        return output;
    }

    /**
     * @returns {Uint8Array}
     */
    _createShardGenerationId() {
        const generationId = new Uint8Array(SHARD_GENERATION_BYTES);
        const crypto = globalThis.crypto;
        if (typeof crypto?.getRandomValues === 'function') {
            crypto.getRandomValues(generationId);
            return generationId;
        }
        for (let i = 0; i < generationId.length; ++i) {
            generationId[i] = Math.floor(Math.random() * 256);
        }
        return generationId;
    }

    /**
     * @param {number} firstId
     * @param {number} count
     * @param {number} contentOffsetBase
     * @param {Uint8Array} payload
     * @param {Uint8Array|null} recordFields
     * @param {number} [recordFieldsFormat=LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY]
     * @param {(bytes: Uint8Array) => number} [checksum]
     * @param {boolean} [recordFieldsValidatedByEncoder=false]
     * @param {number|null} [precomputedRecordFieldsHash=null]
     * @returns {Uint8Array}
     * @throws {Error} If the authoritative fields do not match the declared record count.
     */
    _createLookupIndexChunkHeader(
        firstId,
        count,
        contentOffsetBase,
        payload,
        recordFields,
        recordFieldsFormat = LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY,
        checksum = hashLookupIndexBytes,
        recordFieldsValidatedByEncoder = false,
        precomputedRecordFieldsHash = null,
    ) {
        if (!(recordFields instanceof Uint8Array)) {
            throw new Error('Invalid authoritative term-record fields');
        }
        if (
            getRecordFieldsByteLength(recordFields, 0, count, recordFieldsFormat) !== recordFields.byteLength
        ) {
            throw new Error('Invalid authoritative term-record fields');
        }
        if (!recordFieldsValidatedByEncoder || contentOffsetBase > Number.MAX_SAFE_INTEGER - MAX_CONTENT_OFFSET_DELTA) {
            validateRecordFields(recordFields, count, recordFieldsFormat, contentOffsetBase);
        }
        const {base, derived} = splitPersistedTermLookupIndex(payload);
        const header = new Uint8Array(LOOKUP_INDEX_CHUNK_HEADER_BYTES);
        const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
        view.setUint32(0, firstId, true);
        view.setUint32(4, count, true);
        writeSafeU64Le(view, 8, contentOffsetBase);
        view.setUint32(16, payload.byteLength, true);
        view.setUint32(20, base.byteLength, true);
        const origin = getNativeTermLookupEncoding(payload);
        const producerProof = origin !== null &&
        origin.baseLength === base.byteLength && origin.derivedLength === derived.byteLength ?
origin :
null;
        view.setUint32(24, producerProof?.baseHash ?? checksum(base), true);
        view.setUint32(28, derived.byteLength === 0 ? 0 : (producerProof?.derivedHash ?? checksum(derived)), true);
        view.setUint32(32, precomputedRecordFieldsHash ?? checksum(recordFields), true);
        view.setUint32(36, recordFieldsFormat, true);
        return header;
    }

    /**
     * @param {number} firstId
     * @param {number} count
     * @param {number} contentOffsetBase
     * @param {Uint8Array} payload
     * @param {Uint8Array|null} recordFields
     * @param {number} [recordFieldsFormat=LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY]
     * @param {(bytes: Uint8Array) => number} [checksum]
     * @param {boolean} [recordFieldsValidatedByEncoder=false]
     * @param {number|null} [precomputedRecordFieldsHash=null]
     * @returns {Uint8Array}
     * @throws {Error} If the authoritative fields do not match the declared record count.
     */
    _createLookupIndexChunk(
        firstId,
        count,
        contentOffsetBase,
        payload,
        recordFields,
        recordFieldsFormat = LOOKUP_INDEX_RECORD_FIELDS_FORMAT_LEGACY,
        checksum = hashLookupIndexBytes,
        recordFieldsValidatedByEncoder = false,
        precomputedRecordFieldsHash = null,
    ) {
        if (!(recordFields instanceof Uint8Array)) {
            throw new Error('Invalid authoritative term-record fields');
        }
        if (
            getRecordFieldsByteLength(recordFields, 0, count, recordFieldsFormat) !== recordFields.byteLength
        ) {
            throw new Error('Invalid authoritative term-record fields');
        }
        if (!recordFieldsValidatedByEncoder || contentOffsetBase > Number.MAX_SAFE_INTEGER - MAX_CONTENT_OFFSET_DELTA) {
            validateRecordFields(recordFields, count, recordFieldsFormat, contentOffsetBase);
        }
        const {base, derived} = splitPersistedTermLookupIndex(payload);
        const output = new Uint8Array(
            LOOKUP_INDEX_CHUNK_HEADER_BYTES +
            payload.byteLength +
            recordFields.byteLength,
        );
        const view = new DataView(output.buffer, output.byteOffset, output.byteLength);
        view.setUint32(0, firstId, true);
        view.setUint32(4, count, true);
        writeSafeU64Le(view, 8, contentOffsetBase);
        view.setUint32(16, payload.byteLength, true);
        view.setUint32(20, base.byteLength, true);
        const origin = getNativeTermLookupEncoding(payload);
        const producerProof = origin !== null &&
        origin.baseLength === base.byteLength && origin.derivedLength === derived.byteLength ?
origin :
null;
        // Keep the checksum of the bytes as emitted. Rehashing the current
        // buffer here would bless an accidental write between encoding and
        // copying into the private retained chunk.
        view.setUint32(24, producerProof?.baseHash ?? checksum(base), true);
        view.setUint32(28, derived.byteLength === 0 ? 0 : (producerProof?.derivedHash ?? checksum(derived)), true);
        view.setUint32(32, precomputedRecordFieldsHash ?? checksum(recordFields), true);
        view.setUint32(36, recordFieldsFormat, true);
        copyTermLookupWriterPayload(
            output,
            LOOKUP_INDEX_CHUNK_HEADER_BYTES,
            payload,
            this._importSessionActive && !this._exactLookupRouteAbandoned &&
            (this._rawTermBankSourceBytes ?? 0) >= MIN_RETAINED_EXACT_LOOKUP_SOURCE_BYTES &&
            !this._indexWorkerMayOwnChunk(this._rawTermBankSourceBytes ?? 0) ?
producerProof :
null,
        );
        output.set(recordFields, LOOKUP_INDEX_CHUNK_HEADER_BYTES + payload.byteLength);
        return output;
    }

    /**
     * @param {TermRecordShardState} state
     * @returns {Promise<void>}
     */
    async _flushLookupIndexFile(state) {
        if (
            (
                state.pendingLookupIndexChunks.length === 0 &&
                state.lookupIndexWritable === null &&
                state.lookupIndexWritePromise === null
            ) ||
            this._recordsDirectoryHandle === null
        ) {
            return;
        }
        const indexFileName = `${state.fileName}${LOOKUP_INDEX_FILE_SUFFIX}`;
        if (state.initialFileLength !== 0) {
            // Appending to an existing descriptor invalidates the previous
            // sidecar's descriptor-length metadata. Do not leave a stale
            // authoritative container behind when unlink is blocked.
            await this._removeStorageFileOrTruncate(indexFileName, true);
            state.pendingLookupIndexChunks = [];
            state.pendingLookupIndexChunkCount = 0;
            state.pendingLookupIndexBytes = 0;
            state.pendingLookupIndexRecordCount = 0;
            return;
        }
        /** @type {Error|null} */
        let operationError = null;
        let finalizedInSingleStep = false;
        try {
            let fusedPendingChunks = /** @type {Uint8Array[]|null} */ (null);
            let fusedLogicalChunkCount = 0;
            let fusedRecordCount = 0;
            let fusedByteLength = 0;
            if (
                state.lookupIndexWritable instanceof WorkerImportIndexWriter &&
                state.pendingLookupIndexChunks.length > 0 &&
                state.lookupIndexWriteError === null
            ) {
                await this._awaitLookupIndexWritesForShard(state);
                const rawChunks = state.pendingLookupIndexChunks;
                /** @type {Uint8Array[]} */
                const prepared = new Array(rawChunks.length);
                /** @type {Set<ArrayBuffer>} */
                const seenBuffers = new Set();
                let canFuse = true;
                for (let i = 0; i < rawChunks.length; ++i) {
                    const candidate = this._retainedLookupIndexChunks.has(rawChunks[i]) ?
                        new Uint8Array(rawChunks[i]) :
                        rawChunks[i];
                    if (
                        !(candidate.buffer instanceof ArrayBuffer) ||
                        Reflect.get(candidate.buffer, 'resizable') === true ||
                        candidate.byteOffset !== 0 ||
                        candidate.byteLength !== candidate.buffer.byteLength ||
                        seenBuffers.has(candidate.buffer)
                    ) {
                        canFuse = false;
                        break;
                    }
                    seenBuffers.add(candidate.buffer);
                    prepared[i] = candidate;
                }
                if (canFuse) {
                    fusedPendingChunks = prepared;
                    fusedLogicalChunkCount = state.pendingLookupIndexChunkCount > 0 ? state.pendingLookupIndexChunkCount : rawChunks.length;
                    fusedRecordCount = state.pendingLookupIndexRecordCount;
                    fusedByteLength = state.pendingLookupIndexBytes;
                    state.pendingLookupIndexChunks = [];
                    state.pendingLookupIndexChunkCount = 0;
                    state.pendingLookupIndexBytes = 0;
                    state.pendingLookupIndexRecordCount = 0;
                }
            }
            if (fusedPendingChunks === null) {
                await this._flushPendingLookupIndexChunks(state, true);
            }
            const writable = state.lookupIndexWritable;
            if (writable !== null) {
                const header = new Uint8Array(LOOKUP_INDEX_FILE_HEADER_BYTES);
                header.set(this._textEncoder.encode(LOOKUP_INDEX_MAGIC_TEXT), 0);
                const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
                writeSafeU64Le(view, 8, state.fileLength);
                const totalChunkCount = state.lookupIndexChunkCount + fusedLogicalChunkCount;
                const totalRecordCount = state.lookupIndexRecordCount + fusedRecordCount;
                view.setUint32(16, totalChunkCount, true);
                view.setUint32(20, totalRecordCount, true);
                header.set(state.generationId, 24);
                if (writable instanceof SyncImportIndexWriter || writable instanceof WorkerImportIndexWriter) {
                    finalizedInSingleStep = true;
                    try {
                        if (fusedPendingChunks !== null && writable instanceof WorkerImportIndexWriter) {
                            await writable.finalizeWithOwnedChunksAndHeader(fusedPendingChunks, header, false);
                            ++this._lookupIndexWriteMetrics.writeCallCount;
                            this._lookupIndexWriteMetrics.writeBytes += fusedByteLength;
                            state.lookupIndexChunkCount = totalChunkCount;
                            state.lookupIndexRecordCount = totalRecordCount;
                        } else {
                            await (writable instanceof WorkerImportIndexWriter ?
                                writable.finalizeWithOwnedHeader(header) :
                                writable.finalizeWithHeader(header));
                        }
                    } finally {
                        state.lookupIndexWritable = null;
                    }
                } else {
                    await writable.seek(0);
                    await writable.write(header);
                }
            }
        } catch (error) {
            operationError = error instanceof Error ? error : new Error(String(error));
        }
        /** @type {Error|null} */
        let closeError = null;
        const writable = state.lookupIndexWritable;
        if (writable !== null) {
            try {
                await writable.close();
            } catch (error) {
                closeError = error instanceof Error ? error : new Error(String(error));
            } finally {
                state.lookupIndexWritable = null;
            }
        }
        const finalizedHandle = state.lookupIndexFileHandle;
        state.lookupIndexFileHandle = null;
        if (operationError !== null && closeError !== null) {
            throw new AggregateError(
                [operationError, closeError],
                `Failed to finalize term-record lookup index ${indexFileName}`,
            );
        }
        if (operationError !== null) { throw operationError; }
        if (closeError !== null) { throw closeError; }
        const routeShard = this._exactLookupRoute?.shards.get(state);
        if ((writable !== null || finalizedInSingleStep) && typeof routeShard !== 'undefined') { routeShard.indexFileHandle = finalizedHandle; }
        state.pendingLookupIndexChunks = [];
        state.pendingLookupIndexChunkCount = 0;
        state.pendingLookupIndexBytes = 0;
        state.pendingLookupIndexRecordCount = 0;
        state.lookupIndexChunkCount = 0;
        state.lookupIndexRecordCount = 0;
    }

    /**
     * @param {TermRecordShardState} state
     * @param {boolean} [waitForCompletion=true]
     * @returns {Promise<void>}
     */
    async _flushPendingLookupIndexChunks(state, waitForCompletion = true) {
        if (state.lookupIndexWriteError !== null) {
            throw state.lookupIndexWriteError;
        }
        if (state.pendingLookupIndexChunks.length === 0 || this._recordsDirectoryHandle === null) {
            if (waitForCompletion) {
                await this._awaitLookupIndexWritesForShard(state);
            }
            return;
        }
        const chunks = state.pendingLookupIndexChunks;
        const logicalChunkCount = state.pendingLookupIndexChunkCount > 0 ? state.pendingLookupIndexChunkCount : chunks.length;
        const recordCount = state.pendingLookupIndexRecordCount;
        const byteLength = state.pendingLookupIndexBytes;
        state.pendingLookupIndexChunks = [];
        state.pendingLookupIndexChunkCount = 0;
        state.pendingLookupIndexBytes = 0;
        state.pendingLookupIndexRecordCount = 0;
        const previousWrite = state.lookupIndexWritePromise ?? Promise.resolve();
        state.lookupIndexQueuedBytes += byteLength;
        state.lookupIndexMaxQueuedBytes = Math.max(state.lookupIndexMaxQueuedBytes, state.lookupIndexQueuedBytes);
        this._lookupIndexWriteMetrics.maxQueuedBytes = Math.max(
            this._lookupIndexWriteMetrics.maxQueuedBytes,
            state.lookupIndexMaxQueuedBytes,
        );
        const writePromise = previousWrite
            .then(async () => {
                if (state.lookupIndexWritable === null) {
                    const indexFileName = `${state.fileName}${LOOKUP_INDEX_FILE_SUFFIX}`;
                    state.lookupIndexFileHandle = await this._recordsDirectoryHandle?.getFileHandle(indexFileName, {create: true}) ?? null;
                    if (state.lookupIndexFileHandle === null) {
                        throw new Error('Term-record lookup index directory became unavailable during import');
                    }
                    state.lookupIndexWritable = await this._createLookupIndexWritable(state);
                    await state.lookupIndexWritable.write(new Uint8Array(LOOKUP_INDEX_FILE_HEADER_BYTES));
                }
                if (state.lookupIndexWritable instanceof WorkerImportIndexWriter) {
                    // Cached chunks must survive transfer, including when the
                    // route was invalidated after these writes were queued.
                    /* eslint-disable @stylistic/semi */
                    for (let i = 0; i < chunks.length; ++i) {
                        if (this._retainedLookupIndexChunks.has(chunks[i])) {
                            chunks[i] = new Uint8Array(chunks[i])
                        }
                    }
                    /* eslint-enable @stylistic/semi */
                    // The existing queue budget remains charged until this worker
                    // acknowledges the write, including any periodic flush.
                    await state.lookupIndexWritable.writeOwnedChunks(chunks, false);
                } else if (state.lookupIndexWritable instanceof SyncImportIndexWriter) {
                    const allowYield = !waitForCompletion && !(typeof WorkerGlobalScope === 'function' && globalThis instanceof WorkerGlobalScope);
                    await state.lookupIndexWritable.writeChunks(chunks, allowYield);
                } else {
                    await state.lookupIndexWritable.write(new Blob(chunks));
                }
                ++this._lookupIndexWriteMetrics.writeCallCount;
                this._lookupIndexWriteMetrics.writeBytes += byteLength;
                state.lookupIndexChunkCount += logicalChunkCount;
                state.lookupIndexRecordCount += recordCount;
            })
            .catch((error) => {
                state.lookupIndexWriteError = error instanceof Error ? error : new Error(String(error));
                throw state.lookupIndexWriteError;
            })
            .finally(() => {
                state.lookupIndexQueuedBytes = Math.max(0, state.lookupIndexQueuedBytes - byteLength);
            });
        state.lookupIndexWritePromise = writePromise;
        void writePromise.catch(() => {});
        if (waitForCompletion || state.lookupIndexQueuedBytes >= this._queuedWriteBudgetBytes) {
            await this._awaitLookupIndexWritesForShard(state);
        }
    }

    /**
     * Creates and initializes a fresh lookup-index writer by truncating it to zero bytes.
     * The synchronous opener owns its access-handle truncation; the fallback is truncated here.
     * @param {TermRecordShardState} state
     * @returns {Promise<FileSystemWritableFileStream|SyncImportIndexWriter|WorkerImportIndexWriter>}
     */
    async _createLookupIndexWritable(state) {
        const fileHandle = state.lookupIndexFileHandle;
        if (fileHandle === null) { throw new Error('Term-record lookup index file handle is unavailable'); }
        if (this._importSessionActive && state.initialFileLength === 0) {
            // Keep the worker and periodic flushes for imports with enough
            // source work to cover their setup and scheduling costs. Tiny
            // sidecars first written at finalization still use the local path
            // unless a worker already belongs to this eligible session.
            if (
                this._rawTermBankSourceBytes !== null &&
                this._rawTermBankSourceBytes >= MIN_INDEX_WORKER_SOURCE_BYTES &&
                (this._lookupIndexWriteMetrics.workerFileCount > 0 || state.lookupIndexQueuedBytes >= MIN_INDEX_WORKER_QUEUED_BYTES)
            ) {
                this._importIndexWorkerPromise ??= createImportIndexWorkerClient();
                const worker = await this._importIndexWorkerPromise;
                if (worker !== null) {
                    const writer = await worker.open(fileHandle, 3 * 1024 * 1024, 16 * 1024 * 1024);
                    if (writer !== null) {
                        ++this._lookupIndexWriteMetrics.workerFileCount;
                        return writer;
                    }
                }
            }
            const writer = await openSyncImportIndexWriter(
                /** @type {Parameters<typeof openSyncImportIndexWriter>[0]} */ (/** @type {unknown} */ (fileHandle)),
                false,
                void 0,
                16 * 1024 * 1024,
            );
            if (writer !== null) { return writer; }
        }
        const writable = await fileHandle.createWritable();
        try {
            await writable.truncate(0);
        } catch (error) {
            try {
                await writable.abort();
            } catch (abortError) {
                throw new AggregateError([error, abortError], 'Failed to initialize asynchronous import index writer');
            }
            throw error;
        }
        return writable;
    }

    /**
     * @param {number} sourceBytes
     * @returns {boolean}
     */
    _indexWorkerMayOwnChunk(sourceBytes) {
        return (typeof Worker === 'function' && sourceBytes >= MIN_INDEX_WORKER_SOURCE_BYTES) || this._importIndexWorkerPromise !== null;
    }

    /**
     * @returns {Promise<void>}
     */
    async _retireImportIndexWorker() {
        const promise = this._importIndexWorkerPromise;
        this._importIndexWorkerPromise = null;
        if (promise === null) { return; }
        if (this._lookupIndexWriteMetrics.workerFileCount === 0) {
            // No files were handed off. An unused prestart need not delay
            // publication or rollback while waiting for its ready message.
            void promise.then((worker) => worker?.dispose(), () => {});
            return;
        }
        (await promise)?.dispose();
    }

    /**
     * @param {TermRecordShardState} state
     * @returns {Promise<void>}
     */
    async _awaitLookupIndexWritesForShard(state) {
        if (state.lookupIndexWriteError !== null) {
            throw state.lookupIndexWriteError;
        }
        const writePromise = state.lookupIndexWritePromise;
        if (writePromise === null) { return; }
        const startedAt = safePerformance.now();
        try {
            await writePromise;
        } finally {
            this._lookupIndexWriteMetrics.awaitMs += safePerformance.now() - startedAt;
            if (state.lookupIndexWritePromise === writePromise && state.lookupIndexWriteError === null) {
                state.lookupIndexWritePromise = null;
            }
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async _flushPendingWrites() {
        if (this._shardStateByFileName.size === 0) {
            return;
        }
        for (const state of this._shardStateByFileName.values()) {
            await this._flushPendingWritesForShard(state);
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async _awaitQueuedWrites() {
        if (this._shardStateByFileName.size === 0) {
            return;
        }
        for (const state of this._shardStateByFileName.values()) {
            await this._awaitQueuedWritesForShard(state);
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async _closeAllWritables() {
        /** @type {Error[]} */
        const errors = [];
        const finalizations = [];
        for (const state of this._shardStateByFileName.values()) {
            finalizations.push(
                this._finalizeShardWritable(state),
                this._flushLookupIndexFile(state),
            );
        }
        const results = await Promise.allSettled(finalizations);
        for (const result of results) {
            if (result.status === 'fulfilled') { continue; }
            errors.push(
                result.reason instanceof Error ?
                    result.reason :
                    new Error(String(result.reason)),
            );
        }
        await this._retireImportIndexWorker();
        if (errors.length === 1) {
            throw errors[0];
        }
        if (errors.length > 1) {
            throw new AggregateError(errors, 'Failed to finalize term-record storage');
        }
    }

    /**
     * Awaits any in-flight fresh-shard binary-header SyncAccessHandle flush so
     * subsequent SyncAccessHandle or WritableFileStream opens never contend on
     * the same OPFS file lock or observe stale pending chunks.
     * @param {TermRecordShardState} state
     * @returns {Promise<void>}
     */
    async _awaitFreshHeaderFlush(state) {
        const promise = state.freshHeaderFlushPromise;
        if (promise === null || typeof promise === 'undefined') { return; }
        try {
            await promise;
        } finally {
            if (state.freshHeaderFlushPromise === promise) {
                state.freshHeaderFlushPromise = null;
            }
        }
    }

    /**
     * @param {TermRecordShardState} state
     * @returns {Promise<void>}
     */
    async _finalizeShardWritable(state) {
        await this._awaitFreshHeaderFlush(state);
        if (state.freshHeaderFlushed && state.pendingWriteChunks.length === 0 && state.pendingWriteBytes === 0) {
            return;
        }
        if (await this._tryFinalizeFreshShardWithSyncAccess(state)) {
            return;
        }
        /** @type {Error[]} */
        const errors = [];
        try {
            await this._flushPendingWritesForShard(state);
            await this._awaitQueuedWritesForShard(state);
        } catch (error) {
            errors.push(error instanceof Error ? error : new Error(String(error)));
        }
        try {
            await this._closeShardWritable(state);
        } catch (error) {
            errors.push(error instanceof Error ? error : new Error(String(error)));
        }
        if (errors.length === 1) {
            throw errors[0];
        }
        if (errors.length > 1) {
            throw new AggregateError(
                errors,
                `Failed to finalize term-record file ${state.fileName}`,
            );
        }
    }

    /**
     * Releases any pre-opened fresh-shard SyncAccessHandle before falling back
     * to a writable stream or aborting an import.
     * @param {TermRecordShardState} state
     * @returns {Promise<void>}
     */
    async _releasePreopenedFreshSyncAccess(state) {
        const promise = state.freshSyncAccessPromise;
        if (promise === null) { return; }
        state.freshSyncAccessPromise = null;
        try {
            (await promise)?.close();
        } catch (_) {
            // Ignore close failures on unused preopened sync handles.
        }
    }

    /**
     * Writes and flushes a fresh empty shard's pending header/chunks via a
     * scoped SyncAccessHandle so import finalization avoids slow
     * FileSystemWritableFileStream temp-file close overhead.
     * @param {TermRecordShardState} state
     * @returns {Promise<boolean>}
     */
    async _tryFinalizeFreshShardWithSyncAccess(state) {
        await this._awaitFreshHeaderFlush(state);
        /** @type {FileSystemFileHandle} */
        let fileHandle;
        try {
            fileHandle = await this._ensureShardFileHandle(state);
        } catch (error) {
            await this._releasePreopenedFreshSyncAccess(state);
            throw error;
        }
        if (
            state.initialFileLength !== 0 ||
            state.writable !== null ||
            state.queuedWritePromise !== null ||
            state.queuedWriteError !== null ||
            state.pendingWriteBytes <= 0 ||
            state.pendingWriteChunks.length === 0 ||
            state.pendingWriteBytes !== state.fileLength ||
            typeof fileHandle.createSyncAccessHandle !== 'function'
        ) {
            await this._releasePreopenedFreshSyncAccess(state);
            return false;
        }
        const preopenedPromise = state.freshSyncAccessPromise;
        state.freshSyncAccessPromise = null;
        /** @type {FileSystemSyncAccessHandle|null} */
        let access = preopenedPromise !== null ? await preopenedPromise : null;
        if (access === null) {
            try {
                access = await fileHandle.createSyncAccessHandle();
            } catch (error) {
                if (error instanceof Error && error.name === 'NotSupportedError') {
                    return false;
                }
                throw error;
            }
        }
        /** @type {Error|null} */
        let writeError = null;
        let wrote = false;
        let wroteAnyBytes = false;
        try {
            if (access.getSize() !== 0) {
                return false;
            }
            const chunks = this._coalescePendingChunks(state.pendingWriteChunks);
            state.pendingWriteChunks = [];
            state.pendingWriteBytes = 0;
            state.importWriteStarted = true;
            ++this._writeDrainMetrics.drainCycleCount;
            let offset = 0;
            for (const chunk of chunks) {
                let chunkOffset = 0;
                while (chunkOffset < chunk.byteLength) {
                    const view = chunkOffset === 0 ? chunk : chunk.subarray(chunkOffset);
                    wroteAnyBytes = true;
                    const written = access.write(view, {at: offset + chunkOffset});
                    if (!Number.isSafeInteger(written) || written <= 0 || written > view.byteLength) {
                        throw new Error(`Short SyncAccessHandle write for ${state.fileName}`);
                    }
                    chunkOffset += written;
                }
                offset += chunk.byteLength;
            }
            if (access.getSize() !== state.fileLength) {
                throw new Error(`SyncAccessHandle final size mismatch for ${state.fileName}`);
            }
            access.flush();
            wrote = true;
        } catch (error) {
            writeError = error instanceof Error ? error : new Error(String(error));
            if (wroteAnyBytes) {
                try {
                    access.truncate(0);
                    access.flush();
                } catch (_) { /* Best-effort cleanup of partial fresh shard. */ }
            }
        } finally {
            try {
                access.close();
            } catch (error) {
                const closeError = error instanceof Error ? error : new Error(String(error));
                writeError = writeError === null ?
                    closeError :
                    new AggregateError(
                        [writeError, closeError],
                        `Failed to finalize term-record shard ${state.fileName}`,
                    );
            }
        }
        if (writeError !== null) { throw writeError; }
        return wrote;
    }

    /**
     * @param {TermRecordShardState} state
     * @returns {Promise<void>}
     */
    async _closeShardWritable(state) {
        await this._awaitFreshHeaderFlush(state);
        await this._releasePreopenedFreshSyncAccess(state);
        if (state.writable === null) {
            return;
        }
        try {
            await state.writable.close();
        } catch (error) {
            if (!this._isClosingWritableStreamError(error)) {
                throw error;
            }
        } finally {
            state.writable = null;
        }
    }

    /**
     * @param {unknown} error
     * @returns {boolean}
     */
    _isClosingWritableStreamError(error) {
        const message = (error instanceof Error) ? error.message : String(error);
        return (
            message.includes('closing writable stream') ||
            message.includes('closed or closing stream')
        );
    }

    /**
     * @param {TermRecordShardState} state
     * @param {number} seekOffset
     * @returns {Promise<void>}
     */
    async _reopenShardWritable(state, seekOffset) {
        await this._awaitFreshHeaderFlush(state);
        await this._releasePreopenedFreshSyncAccess(state);
        const fileHandle = await this._ensureShardFileHandle(state);
        state.writable = await fileHandle.createWritable({keepExistingData: true});
        await state.writable.seek(Math.max(0, seekOffset));
    }

    /**
     * @param {boolean} materializeRecords
     * @returns {Promise<number>}
     */
    async _loadShardFiles(materializeRecords = true) {
        if (this._recordsDirectoryHandle === null) {
            return 0;
        }
        const entriesMethod = /** @type {unknown} */ (Reflect.get(this._recordsDirectoryHandle, 'entries'));
        if (typeof entriesMethod !== 'function') {
            return 0;
        }
        const entries = /** @type {() => AsyncIterable<[string, FileSystemHandle]>} */ (entriesMethod).call(this._recordsDirectoryHandle);
        /** @type {Map<string, FileSystemFileHandle>} */
        const fileHandlesByName = new Map();
        for await (const entry of entries) {
            const name = String(entry[0] ?? '');
            const fileSystemHandle = /** @type {FileSystemHandle} */ (/** @type {unknown} */ (entry[1]));
            if (fileSystemHandle.kind === 'file') {
                fileHandlesByName.set(name, /** @type {FileSystemFileHandle} */ (fileSystemHandle));
            }
        }
        for (const name of fileHandlesByName.keys()) {
            if (
                (this._isShardFileName(name) || name.endsWith(`${SHARD_FILE_SUFFIX}${LOOKUP_INDEX_FILE_SUFFIX}`)) &&
                !this._isCanonicalTermRecordStorageFileName(name)
            ) {
                throw new Error(`Invalid term-record storage file name: ${name}`);
            }
        }
        await this._recoverMissingDescriptors(fileHandlesByName);
        let shardFileCount = 0;
        /** @type {Array<{state: TermRecordShardState, file: File}>} */
        const statesToMaterialize = [];
        for (const [name, fileHandle] of fileHandlesByName) {
            if (!this._isShardFileName(name)) { continue; }
            // Reprepare/rescans must not adopt bytes left by a failed deletion.
            const dictionaryName = this._decodeDictionaryNameFromShardFileName(name);
            if (dictionaryName !== null && this._pendingDictionaryDeletionNames.has(dictionaryName)) { continue; }
            let file = null;
            for (let attempt = 0; attempt < STORAGE_READ_RETRY_COUNT && file === null; ++attempt) {
                try {
                    file = await fileHandle.getFile();
                } catch (_) {
                    if ((attempt + 1) < STORAGE_READ_RETRY_COUNT) {
                        await new Promise((resolve) => { setTimeout(resolve, 0); });
                    }
                }
            }
            ++shardFileCount;
            const shardInfo = this._decodeShardInfoFromShardFileName(name);
            const state = this._createShardState(
                name,
                fileHandle,
                file?.size ?? 1,
                shardInfo?.contentDictName ?? null,
                shardInfo?.segmentIndex ?? 0,
                shardInfo === null ? name : this._getShardFileName(shardInfo.dictionaryName, shardInfo.contentDictName),
            );
            this._shardStateByFileName.set(name, state);
            this._setActiveAppendShardState(state);
            if (!materializeRecords || file === null || file.size <= 0) {
                continue;
            }
            statesToMaterialize.push({state, file});
        }
        if (statesToMaterialize.length > 0) {
            await this._loadShardStatesContents(statesToMaterialize);
        }
        return shardFileCount;
    }

    /**
     * Recreates missing descriptor files only from finalized authoritative
     * containers. Existing descriptors are never replaced here: a temporary
     * descriptor read failure must remain a retryable storage failure.
     * @param {Map<string, FileSystemFileHandle>} fileHandlesByName
     * @returns {Promise<void>}
     */
    async _recoverMissingDescriptors(fileHandlesByName) {
        if (this._recordsDirectoryHandle === null) { return; }
        for (const [indexFileName, indexFileHandle] of fileHandlesByName) {
            if (!indexFileName.endsWith(`${SHARD_FILE_SUFFIX}${LOOKUP_INDEX_FILE_SUFFIX}`)) { continue; }
            const descriptorFileName = indexFileName.slice(0, -LOOKUP_INDEX_FILE_SUFFIX.length);
            if (!this._isShardFileName(descriptorFileName)) { continue; }
            const dictionaryName = this._decodeDictionaryNameFromShardFileName(descriptorFileName);
            if (dictionaryName !== null && this._pendingDictionaryDeletionNames.has(dictionaryName)) { continue; }
            let descriptorFileHandle = fileHandlesByName.get(descriptorFileName) ?? null;
            if (descriptorFileHandle !== null) {
                try {
                    if ((await descriptorFileHandle.getFile()).size > 0) { continue; }
                } catch (_) {
                    // Preserve the existing retryable behavior for a descriptor
                    // whose current contents cannot be inspected.
                    continue;
                }
            }
            const shardInfo = this._decodeShardInfoFromShardFileName(descriptorFileName);
            if (shardInfo === null) { continue; }
            try {
                const indexFile = await indexFileHandle.getFile();
                if (indexFile.size < LOOKUP_INDEX_FILE_HEADER_BYTES) { continue; }
                const header = await this._readFileRange(indexFile, 0, LOOKUP_INDEX_FILE_HEADER_BYTES);
                if (header.byteLength !== LOOKUP_INDEX_FILE_HEADER_BYTES) { continue; }
                if (this._textDecoder.decode(header.subarray(0, LOOKUP_INDEX_MAGIC_BYTES)) !== LOOKUP_INDEX_MAGIC_TEXT) {
                    continue;
                }
                const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
                // Invalid metadata is dictionary-local; only failed I/O should
                // leave this scan incomplete and block startup verification.
                const expectedDescriptorLength = view.getUint32(8, true) + (view.getUint32(12, true) * U32_RANGE);
                if (!Number.isSafeInteger(expectedDescriptorLength)) { continue; }
                if (view.getUint32(16, true) === 0 || view.getUint32(20, true) === 0) { continue; }
                const generationId = new Uint8Array(header.subarray(24, LOOKUP_INDEX_FILE_HEADER_BYTES));
                const descriptor = this._createBinaryHeader(shardInfo.contentDictName, generationId);
                if (descriptor.byteLength !== expectedDescriptorLength) { continue; }
                descriptorFileHandle ??= await this._recordsDirectoryHandle.getFileHandle(descriptorFileName, {create: true});
                const writable = await descriptorFileHandle.createWritable();
                try {
                    await writable.truncate(0);
                    await writable.write(descriptor);
                    await writable.close();
                } catch (error) {
                    const abort = Reflect.get(writable, 'abort');
                    if (typeof abort === 'function') {
                        try {
                            await /** @type {() => Promise<void>} */ (abort).call(writable);
                        } catch (_) {
                            // Preserve the descriptor recovery failure.
                        }
                    }
                    throw error;
                }
                fileHandlesByName.set(descriptorFileName, descriptorFileHandle);
                reportDiagnostics('term-record-descriptor-recovered', {
                    descriptorFileName,
                    indexFileName,
                });
            } catch (error) {
                reportDiagnostics('term-record-descriptor-recovery-failed', {
                    descriptorFileName,
                    indexFileName,
                    error: error instanceof Error ? error.message : String(error),
                });
                // An incomplete scan must not let startup persist a missing-data
                // verdict for a container whose recovery failed transiently.
                throw error;
            }
        }
    }

    /**
     * @param {TermRecordShardState} state
     * @param {File|null} [existingFile=null]
     * @returns {Promise<boolean>}
     */
    async _loadShardStateContents(state, existingFile = null) {
        let file = existingFile;
        if (file === null) {
            try {
                file = await state.fileHandle.getFile();
            } catch (_) {
                return false;
            }
        }
        state.fileLength = file.size;
        if (file.size <= 0) {
            return false;
        }
        let header = new Uint8Array(0);
        if (file.size >= BINARY_HEADER_PREFIX_BYTES) {
            try {
                header = await this._readFileRange(file, 0, BINARY_HEADER_PREFIX_BYTES);
            } catch (_) {
                return false;
            }
        }
        const dictionaryName = this._decodeDictionaryNameFromShardFileName(state.fileName);
        if (this._isBinaryFormat(header) && dictionaryName !== null) {
            if (!await this._tryLoadPersistentDictionaryIndex(dictionaryName)) { return false; }
            const chunks = (this._persistentRecordChunksByDictionary.get(dictionaryName) ?? [])
                .filter((chunk) => chunk.fileName === state.fileName);
            const recordCount = chunks.reduce((sum, chunk) => sum + chunk.count, 0);
            if (recordCount === 0 || recordCount >= PERSISTED_ONLY_IMPORT_ROW_THRESHOLD) { return recordCount > 0; }
            const ids = new Array(recordCount);
            let cursor = 0;
            for (const chunk of chunks) {
                for (let id = chunk.firstId; id < chunk.firstId + chunk.count; ++id) {
                    ids[cursor++] = id;
                }
            }
            return (await this.getByIdsAsync(ids)).size === recordCount;
        }
        await this._discardInvalidShardState(state);
        if (dictionaryName !== null) {
            this.markDictionaryReimportRequired(dictionaryName, 'Dictionary record data is damaged');
        }
        return false;
    }

    /**
     * @param {TermRecordShardState} state
     * @returns {Promise<void>}
     */
    async _discardInvalidShardState(state) {
        if (!this._invalidShardFileNames.includes(state.fileName)) {
            this._invalidShardFileNames.push(state.fileName);
        }
        if (this._recordsDirectoryHandle !== null) {
            try {
                await this._closeShardWritable(state);
                await this._removeStorageFileOrTruncate(state.fileName, true);
                await this._removeStorageFileOrTruncate(`${state.fileName}${LOOKUP_INDEX_FILE_SUFFIX}`, true);
            } catch (error) {
                // Keep the invalid state registered so deletion/reimport can
                // retry cleanup instead of appending to a hidden stale file.
                reportDiagnostics('term-record-invalid-shard-cleanup-failed', {
                    fileName: state.fileName,
                    error: error instanceof Error ? error.message : String(error),
                });
                return;
            }
        }
        this._shardStateByFileName.delete(state.fileName);
        this._activeAppendShardStateByKey.delete(state.logicalKey);
    }

    /**
     * @param {Array<{state: TermRecordShardState, file: File}>} states
     * @returns {Promise<void>}
     */
    async _loadShardStatesContents(states) {
        if (states.length === 0) {
            return;
        }
        let nextIndex = 0;
        const workerCount = Math.min(SHARD_LOAD_CONCURRENCY, states.length);
        const workers = [];
        for (let i = 0; i < workerCount; ++i) {
            workers.push((async () => {
                while (nextIndex < states.length) {
                    const {state, file} = states[nextIndex++];
                    await this._loadShardStateContents(state, file);
                }
            })());
        }
        await Promise.all(workers);
    }

    /**
     * Lists logical shard pairs, including an index-only orphan whose descriptor
     * is currently missing. Startup can recover such a descriptor from the
     * lookup index, so cleanup must treat the pair as live storage identity.
     * @returns {Promise<Array<{descriptorFileName: string, hasDescriptor: boolean, hasIndex: boolean}>>}
     */
    async _listShardStorageFiles() {
        const storageFileNames = await this._listTermRecordStorageFileNames();
        /** @type {Map<string, {descriptorFileName: string, hasDescriptor: boolean, hasIndex: boolean}>} */
        const byDescriptor = new Map();
        for (const storageFileName of storageFileNames) {
            const isIndex = storageFileName.endsWith(`${SHARD_FILE_SUFFIX}${LOOKUP_INDEX_FILE_SUFFIX}`);
            const descriptorFileName = isIndex ?
                storageFileName.slice(0, -LOOKUP_INDEX_FILE_SUFFIX.length) :
                storageFileName;
            if (!this._isShardFileName(descriptorFileName)) { continue; }
            let pair = byDescriptor.get(descriptorFileName);
            if (typeof pair === 'undefined') {
                pair = {descriptorFileName, hasDescriptor: false, hasIndex: false};
                byDescriptor.set(descriptorFileName, pair);
            }
            if (isIndex) {
                pair.hasIndex = true;
            } else {
                pair.hasDescriptor = true;
            }
        }
        return [...byDescriptor.values()];
    }

    /**
     * @returns {Promise<string[]>}
     */
    async _listTermRecordStorageFileNames() {
        if (this._recordsDirectoryHandle === null) { return []; }
        const entriesMethod = /** @type {unknown} */ (Reflect.get(this._recordsDirectoryHandle, 'entries'));
        if (typeof entriesMethod !== 'function') { return []; }
        const entries = /** @type {() => AsyncIterable<[string, FileSystemHandle]>} */ (entriesMethod).call(this._recordsDirectoryHandle);
        const names = [];
        for await (const entry of entries) {
            const name = String(entry[0] ?? '');
            const fileSystemHandle = /** @type {FileSystemHandle} */ (/** @type {unknown} */ (entry[1]));
            if (
                fileSystemHandle.kind === 'file' &&
                (this._isShardFileName(name) || name.endsWith(`${SHARD_FILE_SUFFIX}${LOOKUP_INDEX_FILE_SUFFIX}`))
            ) {
                names.push(name);
            }
        }
        return names;
    }

    /**
     * @returns {boolean}
     */
    _hasPendingShardWrites() {
        for (const state of this._shardStateByFileName.values()) {
            if (
                state.writable !== null ||
                state.pendingWriteBytes > 0 ||
                state.pendingWriteChunks.length > 0 ||
                state.pendingLookupIndexChunks.length > 0 ||
                state.lookupIndexWritable !== null ||
                state.lookupIndexWritePromise !== null
            ) {
                return true;
            }
        }
        return false;
    }

    /**
     * @param {string} dictionaryName
     * @param {string} [contentDictName='raw']
     * @returns {Promise<TermRecordShardState|null>}
     */
    async _getOrCreateShardState(dictionaryName, contentDictName = 'raw') {
        this._registerDictionaryMutation(dictionaryName);
        if (this._recordsDirectoryHandle === null) {
            return null;
        }
        const normalizedContentDictName = this._normalizeContentDictName(contentDictName);
        const logicalKey = this._getShardFileName(dictionaryName, normalizedContentDictName);
        this._assertShardAcceptsAppend(dictionaryName, normalizedContentDictName);
        const existing = this._activeAppendShardStateByKey.get(logicalKey);
        if (typeof existing !== 'undefined') {
            if (existing.fileLength < MAX_SHARD_SEGMENT_FILE_BYTES) {
                return existing;
            }
            const nextSegmentIndex = existing.segmentIndex + 1;
            const nextFileName = this._getNewShardSegmentFileName(dictionaryName, normalizedContentDictName, nextSegmentIndex);
            const nextFileHandle = await this._recordsDirectoryHandle.getFileHandle(nextFileName, {create: true});
            const created = this._createShardState(
                nextFileName,
                nextFileHandle,
                this._importSessionActive ? 0 : (await nextFileHandle.getFile()).size,
                normalizedContentDictName,
                nextSegmentIndex,
                logicalKey,
            );
            this._shardStateByFileName.set(nextFileName, created);
            this._activeAppendShardStateByKey.set(logicalKey, created);
            return created;
        }
        const fileName = this._getNewShardSegmentFileName(dictionaryName, normalizedContentDictName, 0);
        if (this._importSessionActive) {
            // Start creating the 38-byte shard descriptor handle asynchronously
            // so the first chunk does not stall the ordered sink waiting on OPFS IPC.
            const fileHandlePromise = this._recordsDirectoryHandle.getFileHandle(fileName, {create: true});
            void fileHandlePromise.catch(() => {});
            const created = this._createShardState(
                fileName,
                /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ (null)),
                0,
                normalizedContentDictName,
                0,
                logicalKey,
                fileHandlePromise,
            );
            created.freshSyncAccessPromise = fileHandlePromise.then(async (handle) => {
                created.fileHandle = handle;
                created.fileHandlePromise = null;
                if (typeof handle.createSyncAccessHandle !== 'function') { return null; }
                /** @type {FileSystemSyncAccessHandle|null} */
                let access = null;
                try {
                    access = await handle.createSyncAccessHandle();
                    if (access.getSize() !== 0) {
                        try { access.close(); } catch (_) { /* NOP */ }
                        return null;
                    }
                    return access;
                } catch {
                    try { access?.close(); } catch { /* NOP */ }
                    return null;
                }
            }, () => null);
            this._shardStateByFileName.set(fileName, created);
            this._activeAppendShardStateByKey.set(logicalKey, created);
            return created;
        }
        const fileHandle = await this._recordsDirectoryHandle.getFileHandle(fileName, {create: true});
        const created = this._createShardState(
            fileName,
            fileHandle,
            (await fileHandle.getFile()).size,
            normalizedContentDictName,
            0,
            logicalKey,
        );
        this._shardStateByFileName.set(fileName, created);
        this._activeAppendShardStateByKey.set(logicalKey, created);
        return created;
    }

    /**
     * @param {string} dictionaryName
     * @param {string} [contentDictName='raw']
     * @throws {Error} If the target is an immutable finalized container.
     */
    _assertShardAcceptsAppend(dictionaryName, contentDictName = 'raw') {
        if (this._pendingDictionaryDeletionNames.has(dictionaryName)) {
            throw new Error(`Cannot append to retired term records until deletion cleanup succeeds: ${dictionaryName}`);
        }
        const logicalKey = this._getShardFileName(dictionaryName, contentDictName);
        const state = this._activeAppendShardStateByKey.get(logicalKey);
        if (typeof state === 'undefined') { return; }
        if (state.queuedWriteError !== null) { throw state.queuedWriteError; }
        if (state.lookupIndexWriteError !== null) { throw state.lookupIndexWriteError; }
        const finalized = this._importSessionActive ?
            state.initialFileLength > 0 :
            state.fileLength > 0;
        if (finalized) {
            throw new Error(`Cannot append to finalized authoritative term records: ${state.fileName}`);
        }
    }

    /**
     * @param {TermRecordShardState} state
     * @returns {Promise<void>}
     */
    async _flushPendingWritesForShard(state) {
        await this._awaitFreshHeaderFlush(state);
        if (state.pendingWriteBytes <= 0 || state.pendingWriteChunks.length === 0) {
            return;
        }
        if (state.writable === null) {
            await this._releasePreopenedFreshSyncAccess(state);
            const fileHandle = await this._ensureShardFileHandle(state);
            state.writable = await fileHandle.createWritable({keepExistingData: true});
            const seekOffset = Math.max(0, state.fileLength - state.pendingWriteBytes);
            if (seekOffset !== 0) {
                await state.writable.seek(seekOffset);
            }
        }
        const writeStartOffset = state.fileLength - state.pendingWriteBytes;
        const chunks = this._coalescePendingChunks(state.pendingWriteChunks);
        state.pendingWriteChunks = [];
        state.pendingWriteBytes = 0;
        if (this._importSessionActive) {
            this._queueWriteChunksForShard(state, chunks);
            if (state.queuedWriteBytes >= this._queuedWriteBudgetBytes) {
                const rotated = await this._rotateActiveShardSegmentAfterQueuePressure(state);
                if (!rotated) {
                    await this._awaitQueuedWritesForShard(state);
                }
            }
            return;
        }
        if (state.queuedWritePromise !== null) {
            this._queueWriteChunksForShard(state, chunks);
            await this._awaitQueuedWritesForShard(state);
            return;
        }
        await this._writeChunksForShard(state, chunks, writeStartOffset);
    }

    /**
     * @param {TermRecordShardState} state
     * @param {Uint8Array[]} chunks
     * @returns {void}
     * @throws {Error} If an earlier queued write failed.
     */
    _queueWriteChunksForShard(state, chunks) {
        if (chunks.length === 0) {
            return;
        }
        if (state.queuedWriteError !== null) {
            throw state.queuedWriteError;
        }
        state.importWriteStarted = true;
        for (const chunk of chunks) {
            if (chunk.byteLength <= 0) { continue; }
            state.queuedWriteChunks.push(chunk);
            state.queuedWriteBytes += chunk.byteLength;
        }
        if (state.queuedWritePromise !== null) {
            return;
        }
        state.queuedWritePromise = this._drainQueuedWritesForShard(state);
        // Own early rejection until finalization observes the original promise
        // or the sticky write error recorded by the drain.
        void state.queuedWritePromise.catch(() => {});
    }

    /**
     * @param {TermRecordShardState} state
     * @returns {Promise<void>}
     */
    async _awaitQueuedWritesForShard(state) {
        if (state.queuedWriteError !== null) {
            throw state.queuedWriteError;
        }
        const promise = state.queuedWritePromise;
        if (promise === null) {
            return;
        }
        await promise;
    }

    /**
     * @param {TermRecordShardState} state
     * @returns {Promise<boolean>}
     */
    async _rotateActiveShardSegmentAfterQueuePressure(state) {
        const logicalKey = state.logicalKey;
        if (logicalKey === null) {
            return false;
        }
        const active = this._activeAppendShardStateByKey.get(logicalKey);
        if (active !== state) {
            return false;
        }
        const nextSegmentIndex = state.segmentIndex + 1;
        const decodedShardInfo = this._decodeShardInfoFromShardFileName(state.logicalKey ?? state.fileName);
        const dictionaryName = decodedShardInfo?.dictionaryName ?? this._decodeShardInfoFromShardFileName(state.fileName)?.dictionaryName ?? '';
        const sharedContentDictName = String(state.sharedContentDictName ?? 'raw');
        const nextFileName = this._getNewShardSegmentFileName(dictionaryName, sharedContentDictName, nextSegmentIndex);
        const nextFileHandle = await this._recordsDirectoryHandle?.getFileHandle(nextFileName, {create: true});
        if (typeof nextFileHandle === 'undefined') {
            return false;
        }
        const created = this._createShardState(
            nextFileName,
            nextFileHandle,
            0,
            state.sharedContentDictName,
            nextSegmentIndex,
            logicalKey,
        );
        this._shardStateByFileName.set(nextFileName, created);
        this._activeAppendShardStateByKey.set(logicalKey, created);
        return true;
    }

    /**
     * @param {TermRecordShardState} state
     * @returns {Promise<void>}
     */
    async _drainQueuedWritesForShard(state) {
        try {
            ++this._writeDrainMetrics.drainCycleCount;
            while (state.queuedWriteChunks.length > 0) {
                const chunks = state.queuedWriteChunks;
                const writeStartOffset = state.fileLength - state.pendingWriteBytes - state.queuedWriteBytes;
                state.queuedWriteChunks = [];
                state.queuedWriteBytes = 0;
                await this._writeChunksForShard(state, chunks, writeStartOffset);
            }
        } catch (error) {
            state.queuedWriteError = error instanceof Error ? error : new Error(String(error));
            state.queuedWriteChunks = [];
            state.queuedWriteBytes = 0;
            throw error;
        } finally {
            state.queuedWritePromise = null;
        }
    }

    /**
     * @param {TermRecordShardState} state
     * @param {Uint8Array[]} chunks
     * @param {number} writeStartOffset Stable logical offset captured before queued writes can admit a later suffix.
     * @returns {Promise<void>}
     */
    async _writeChunksForShard(state, chunks, writeStartOffset) {
        if (state.writable === null) {
            return;
        }
        let writtenBytes = 0;
        for (const chunk of chunks) {
            if (chunk.byteLength <= 0) { continue; }
            try {
                await /** @type {FileSystemWritableFileStream} */ (state.writable).write(chunk);
                writtenBytes += chunk.byteLength;
            } catch (error) {
                if (!this._isClosingWritableStreamError(error)) {
                    throw error;
                }
                state.writable = null;
                const seekOffset = writeStartOffset + writtenBytes;
                await this._reopenShardWritable(state, seekOffset);
                if (state.writable === null) {
                    throw error;
                }
                await /** @type {FileSystemWritableFileStream} */ (state.writable).write(chunk);
                writtenBytes += chunk.byteLength;
            }
        }
    }

    /**
     * @param {string} dictionaryName
     * @returns {Promise<void>}
     */
    async _deleteShardByDictionary(dictionaryName) {
        if (this._recordsDirectoryHandle === null) {
            return;
        }
        this._pendingDictionaryDeletionNames.add(dictionaryName);
        /** @type {Error[]} */
        const errors = [];
        try {
            // Settle every owned writer before unlinking or retiring its state.
            for (const state of this._shardStateByFileName.values()) {
                if (this._decodeDictionaryNameFromShardFileName(state.fileName) !== dictionaryName) { continue; }
                try {
                    await this._flushPendingWritesForShard(state);
                } catch (error) {
                    errors.push(toError(error));
                }
                const writes = await Promise.allSettled([state.fileHandlePromise, state.queuedWritePromise, state.lookupIndexWritePromise]);
                for (const write of writes) {
                    if (write.status === 'rejected') { errors.push(toError(write.reason)); }
                }
                try {
                    await this._closeShardWritable(state);
                } catch (error) {
                    errors.push(toError(error));
                }
                if (state.lookupIndexWritable !== null) {
                    try {
                        await state.lookupIndexWritable.close();
                    } catch (error) {
                        errors.push(toError(error));
                    } finally {
                        state.lookupIndexWritable = null;
                    }
                }
            }
            if (errors.length > 0) {
                throw new AggregateError(errors, `Failed to close deleted term-record storage: ${dictionaryName}`);
            }
            const shardFiles = await this._listShardStorageFiles();
            for (const {descriptorFileName: fileName, hasDescriptor} of shardFiles) {
                if (this._decodeDictionaryNameFromShardFileName(fileName) !== dictionaryName) { continue; }
                if (hasDescriptor) {
                    try {
                        await this._removeStorageFileOrTruncate(fileName, false);
                    } catch (error) {
                        errors.push(toError(error));
                    }
                }
                try {
                    await this._removeStorageFileOrTruncate(`${fileName}${LOOKUP_INDEX_FILE_SUFFIX}`, true);
                } catch (error) {
                    errors.push(toError(error));
                }
            }
            if (errors.length > 0) {
                throw new AggregateError(errors, `Failed to delete term-record storage: ${dictionaryName}`);
            }
            this._pendingDictionaryDeletionNames.delete(dictionaryName);
        } finally {
            // Orphan files are not live lookup/append state, even when OPFS fails.
            for (const [fileName, state] of this._shardStateByFileName) {
                if (this._decodeDictionaryNameFromShardFileName(fileName) !== dictionaryName) { continue; }
                this._shardStateByFileName.delete(fileName);
                if (this._activeAppendShardStateByKey.get(state.logicalKey) === state) {
                    this._activeAppendShardStateByKey.delete(state.logicalKey);
                }
            }
            this._invalidatePersistentLookupState(dictionaryName);
        }
    }

    /**
     * Removes a storage file, or truncates it when another browser runtime
     * temporarily prevents unlinking an open OPFS handle.
     * @param {string} fileName
     * @param {boolean} allowMissing
     * @returns {Promise<void>}
     * @throws {Error}
     */
    async _removeStorageFileOrTruncate(fileName, allowMissing) {
        if (this._recordsDirectoryHandle === null) { return; }
        try {
            await this._recordsDirectoryHandle.removeEntry(fileName);
            return;
        } catch (removeError) {
            let fileHandle;
            try {
                fileHandle = await this._recordsDirectoryHandle.getFileHandle(fileName, {create: false});
            } catch (lookupError) {
                const lookupErrorName = typeof lookupError === 'object' && lookupError !== null ?
                    /** @type {unknown} */ (Reflect.get(lookupError, 'name')) :
                    null;
                if (allowMissing && lookupErrorName === 'NotFoundError') { return; }
                throw new AggregateError(
                    [removeError, lookupError],
                    `Failed to remove or open term-record storage file ${fileName}`,
                );
            }
            try {
                const writable = await fileHandle.createWritable({keepExistingData: true});
                try {
                    await writable.truncate(0);
                } finally {
                    await writable.close();
                }
                const file = await fileHandle.getFile();
                if (file.size > 0) {
                    throw new Error(`Truncated term-record storage file is not empty: ${fileName}`);
                }
                reportDiagnostics('term-record-store-delete-truncated-open-file', {
                    fileName,
                    removeError: removeError instanceof Error ? removeError.message : String(removeError),
                });
            } catch (truncateError) {
                throw new AggregateError(
                    [removeError, truncateError],
                    `Failed to remove or truncate term-record storage file ${fileName}`,
                );
            }
        }
    }

    /**
     * Resolves a deferred import shard file handle before performing OPFS I/O.
     * @param {TermRecordShardState} state
     * @returns {Promise<FileSystemFileHandle>}
     */
    async _ensureShardFileHandle(state) {
        if (state.fileHandle !== null) {
            return state.fileHandle;
        }
        if (state.fileHandlePromise === null) {
            throw new Error(`Term-record shard file handle is unavailable: ${state.fileName}`);
        }
        const handle = await state.fileHandlePromise;
        state.fileHandle = handle;
        state.fileHandlePromise = null;
        return handle;
    }

    /**
     * @param {string} fileName
     * @param {FileSystemFileHandle} fileHandle
     * @param {number} fileLength
     * @param {string|null} [sharedContentDictName]
     * @param {number} [segmentIndex=0]
     * @param {string|null} [logicalKey=null]
     * @param {Promise<FileSystemFileHandle>|null} [fileHandlePromise=null]
     * @returns {TermRecordShardState}
     */
    _createShardState(fileName, fileHandle, fileLength, sharedContentDictName = null, segmentIndex = 0, logicalKey = null, fileHandlePromise = null) {
        return {
            fileName,
            fileHandle,
            fileHandlePromise,
            freshSyncAccessPromise: null,
            freshHeaderFlushPromise: null,
            freshHeaderFlushed: false,
            writable: null,
            fileLength,
            pendingWriteBytes: 0,
            pendingWriteChunks: [],
            queuedWriteBytes: 0,
            queuedWritePromise: null,
            queuedWriteError: null,
            queuedWriteChunks: [],
            importWriteStarted: false,
            sharedContentDictName,
            segmentIndex,
            logicalKey: logicalKey ?? fileName,
            initialFileLength: fileLength,
            pendingLookupIndexChunks: [],
            pendingLookupIndexChunkCount: 0,
            pendingLookupIndexBytes: 0,
            pendingLookupIndexRecordCount: 0,
            lookupIndexFileHandle: null,
            lookupIndexWritable: null,
            lookupIndexChunkCount: 0,
            lookupIndexRecordCount: 0,
            lookupIndexQueuedBytes: 0,
            lookupIndexMaxQueuedBytes: 0,
            lookupIndexWritePromise: null,
            lookupIndexWriteError: null,
            appendFormatValidated: fileLength === 0,
            generationId: this._createShardGenerationId(),
        };
    }

    /**
     * Prevents a new-format chunk from being appended to an older shard header.
     * @param {TermRecordShardState} state
     * @returns {Promise<void>}
     */
    async _validateShardAppendFormat(state) {
        if (state.appendFormatValidated) { return; }
        const fileHandle = await this._ensureShardFileHandle(state);
        const file = await fileHandle.getFile();
        if (file.size < BINARY_HEADER_PREFIX_BYTES) {
            throw new Error(`Cannot append to truncated term-record shard: ${state.fileName}`);
        }
        const headerBytes = await this._readFileRange(file, 0, BINARY_HEADER_PREFIX_BYTES);
        const magic = this._textDecoder.decode(headerBytes.subarray(0, BINARY_MAGIC_BYTES));
        if (magic !== BINARY_MAGIC_TEXT) {
            throw new Error(`Cannot append ${BINARY_MAGIC_TEXT} records to ${magic || 'unknown'} shard: ${state.fileName}`);
        }
        state.generationId = new Uint8Array(headerBytes.subarray(BINARY_MAGIC_BYTES));
        state.appendFormatValidated = true;
    }

    /**
     * @param {string} dictionaryName
     * @returns {string|null}
     */
    /**
     * @returns {number}
     */
    _computeFlushThresholdBytes() {
        /** @type {number|null} */
        let memoryGiB = null;
        try {
            const rawValue = /** @type {unknown} */ (Reflect.get(globalThis.navigator ?? {}, 'deviceMemory'));
            if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue > 0) {
                memoryGiB = rawValue;
            }
        } catch (_) {
            // NOP
        }
        if (memoryGiB !== null) {
            if (memoryGiB <= 4) {
                return LOW_MEMORY_FLUSH_THRESHOLD_BYTES;
            }
            if (memoryGiB >= 8) {
                return HIGH_MEMORY_FLUSH_THRESHOLD_BYTES;
            }
        }
        return DEFAULT_FLUSH_THRESHOLD_BYTES;
    }

    /**
     * @returns {number}
     */
    _computeQueuedWriteBudgetBytes() {
        /** @type {number|null} */
        let memoryGiB = null;
        try {
            const rawValue = /** @type {unknown} */ (Reflect.get(globalThis.navigator ?? {}, 'deviceMemory'));
            if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue > 0) {
                memoryGiB = rawValue;
            }
        } catch (_) {
            // NOP
        }
        if (memoryGiB !== null) {
            if (memoryGiB <= 4) {
                return LOW_MEMORY_QUEUED_WRITE_BUDGET_BYTES;
            }
            if (memoryGiB >= 8) {
                return HIGH_MEMORY_QUEUED_WRITE_BUDGET_BYTES;
            }
        }
        return DEFAULT_QUEUED_WRITE_BUDGET_BYTES;
    }


    /**
     * @returns {number}
     */
    _computeWriteCoalesceTargetBytes() {
        if (
            this._expectedImportBytes !== null &&
            this._expectedImportBytes >= LARGE_IMPORT_EXPECTED_BYTES_THRESHOLD
        ) {
            return LARGE_IMPORT_WRITE_COALESCE_TARGET_BYTES;
        }
        /** @type {number|null} */
        let memoryGiB = null;
        try {
            const rawValue = /** @type {unknown} */ (Reflect.get(globalThis.navigator ?? {}, 'deviceMemory'));
            if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue > 0) {
                memoryGiB = rawValue;
            }
        } catch (_) {
            // NOP
        }
        if (memoryGiB !== null) {
            if (memoryGiB <= 4) {
                return LOW_MEMORY_WRITE_COALESCE_TARGET_BYTES;
            }
            if (memoryGiB >= 8) {
                return HIGH_MEMORY_WRITE_COALESCE_TARGET_BYTES;
            }
        }
        return DEFAULT_WRITE_COALESCE_TARGET_BYTES;
    }

    /**
     * @param {Uint8Array[]} chunks
     * @returns {Uint8Array[]}
     */
    _coalescePendingChunks(chunks) {
        const targetBytes = this._writeCoalesceTargetBytes;
        if (chunks.length <= 1 || targetBytes <= 0) {
            if (chunks.length === 1 && chunks[0].byteLength > 0) {
                this._recordWriteDrainGroupMetrics(chunks[0].byteLength, 1, false);
            }
            return chunks;
        }
        /** @type {Uint8Array[]} */
        const result = [];
        /** @type {Uint8Array[]} */
        let group = [];
        let groupBytes = 0;
        for (const chunk of chunks) {
            const chunkBytes = chunk.byteLength;
            if (chunkBytes <= 0) { continue; }
            if (groupBytes > 0 && (groupBytes + chunkBytes > targetBytes || group.length >= WRITE_COALESCE_MAX_CHUNKS)) {
                this._recordWriteDrainGroupMetrics(groupBytes, group.length, group.length > 1);
                result.push(this._mergeChunks(group, groupBytes));
                group = [];
                groupBytes = 0;
            }
            if (chunkBytes >= targetBytes) {
                if (groupBytes > 0) {
                    this._recordWriteDrainGroupMetrics(groupBytes, group.length, group.length > 1);
                    result.push(this._mergeChunks(group, groupBytes));
                    group = [];
                    groupBytes = 0;
                }
                this._recordWriteDrainGroupMetrics(chunkBytes, 1, false);
                result.push(chunk);
                continue;
            }
            group.push(chunk);
            groupBytes += chunkBytes;
        }
        if (groupBytes > 0) {
            this._recordWriteDrainGroupMetrics(groupBytes, group.length, group.length > 1);
            result.push(this._mergeChunks(group, groupBytes));
        }
        return result;
    }

    /**
     * @param {number} byteLength
     * @param {number} chunkCount
     * @param {boolean} merged
     * @returns {void}
     */
    _recordWriteDrainGroupMetrics(byteLength, chunkCount, merged) {
        if (byteLength <= 0 || chunkCount <= 0) { return; }
        ++this._writeDrainMetrics.writeCallCount;
        this._writeDrainMetrics.totalWriteBytes += byteLength;
        if (byteLength > this._writeDrainMetrics.maxWriteBytes) {
            this._writeDrainMetrics.maxWriteBytes = byteLength;
        }
        if (this._writeDrainMetrics.minWriteBytes === 0 || byteLength < this._writeDrainMetrics.minWriteBytes) {
            this._writeDrainMetrics.minWriteBytes = byteLength;
        }
        if (!merged) {
            ++this._writeDrainMetrics.singleChunkWriteCount;
            return;
        }
        ++this._writeDrainMetrics.mergedWriteCount;
        this._writeDrainMetrics.mergedWriteBytes += byteLength;
        this._writeDrainMetrics.mergedGroupChunkCount += chunkCount;
        if (chunkCount > this._writeDrainMetrics.maxMergedGroupChunkCount) {
            this._writeDrainMetrics.maxMergedGroupChunkCount = chunkCount;
        }
        if (
            this._writeDrainMetrics.minMergedGroupChunkCount === 0 ||
            chunkCount < this._writeDrainMetrics.minMergedGroupChunkCount
        ) {
            this._writeDrainMetrics.minMergedGroupChunkCount = chunkCount;
        }
    }

    /**
     * @returns {{drainCycleCount: number, writeCallCount: number, singleChunkWriteCount: number, mergedWriteCount: number, totalWriteBytes: number, mergedWriteBytes: number, maxWriteBytes: number, minWriteBytes: number, mergedGroupChunkCount: number, maxMergedGroupChunkCount: number, minMergedGroupChunkCount: number, writeCoalesceTargetBytes: number}}
     */
    _createEmptyWriteDrainMetrics() {
        return {
            drainCycleCount: 0,
            writeCallCount: 0,
            singleChunkWriteCount: 0,
            mergedWriteCount: 0,
            totalWriteBytes: 0,
            mergedWriteBytes: 0,
            maxWriteBytes: 0,
            minWriteBytes: 0,
            mergedGroupChunkCount: 0,
            maxMergedGroupChunkCount: 0,
            minMergedGroupChunkCount: 0,
            writeCoalesceTargetBytes: this._writeCoalesceTargetBytes,
        };
    }

    /**
     * @returns {{writeCallCount: number, writeBytes: number, awaitMs: number, maxQueuedBytes: number, workerFileCount: number}}
     */
    _createEmptyLookupIndexWriteMetrics() {
        return {
            writeCallCount: 0,
            writeBytes: 0,
            awaitMs: 0,
            maxQueuedBytes: 0,
            workerFileCount: 0,
        };
    }

    /**
     * @param {Uint8Array[]} chunks
     * @param {number} totalBytes
     * @returns {Uint8Array}
     */
    _mergeChunks(chunks, totalBytes) {
        if (chunks.length === 1) {
            return chunks[0];
        }
        const output = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
            output.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return output;
    }

    /**
     * @param {string} dictionaryName
     * @param {string} [contentDictName='raw']
     * @returns {string}
     */
    _getShardFileName(dictionaryName, contentDictName = 'raw') {
        const normalizedContentDictName = this._normalizeContentDictName(contentDictName);
        const encodedDictionaryName = encodeURIComponent(dictionaryName);
        if (normalizedContentDictName === 'raw') {
            return `${SHARD_FILE_PREFIX}${encodedDictionaryName}${SHARD_FILE_SUFFIX}`;
        }
        const encodedContentDictName = encodeURIComponent(normalizedContentDictName);
        return `${SHARD_FILE_PREFIX}${encodedDictionaryName.length}${SHARD_FILE_CONTENT_DICT_SEPARATOR}${encodedDictionaryName}${encodedContentDictName}${SHARD_FILE_SUFFIX}`;
    }

    /**
     * @param {string} dictionaryName
     * @param {string} [contentDictName='raw']
     * @param {number} [segmentIndex=0]
     * @returns {string}
     * @throws {RangeError} If the segment index is outside the safe integer range.
     */
    _getShardSegmentFileName(dictionaryName, contentDictName = 'raw', segmentIndex = 0) {
        if (!Number.isSafeInteger(segmentIndex) || segmentIndex < 0) {
            throw new RangeError('Term-record shard segment index exceeds the safe integer range');
        }
        const baseFileName = this._getShardFileName(dictionaryName, contentDictName);
        if (segmentIndex === 0) {
            return baseFileName;
        }
        return `${baseFileName.slice(0, -SHARD_FILE_SUFFIX.length)}${SHARD_FILE_SEGMENT_SEPARATOR}${segmentIndex}${SHARD_FILE_SUFFIX}`;
    }

    /**
     * Every new file must fit in the next import's rollback journal. Keep
     * existing names readable so older oversized dictionaries can be removed.
     * @param {string} dictionaryName
     * @param {string} contentDictName
     * @param {number} segmentIndex
     * @returns {string}
     * @throws {RangeError} If the encoded name cannot be checkpointed.
     */
    _getNewShardSegmentFileName(dictionaryName, contentDictName, segmentIndex) {
        const fileName = this._getShardSegmentFileName(dictionaryName, contentDictName, segmentIndex);
        if (fileName.length + LOOKUP_INDEX_FILE_SUFFIX.length > MAX_CHECKPOINT_SHARD_NAME_LENGTH) {
            throw new RangeError('Encoded dictionary name is too long for the import journal');
        }
        return fileName;
    }

    /**
     * @param {string} fileName
     * @returns {boolean}
     */
    _isShardFileName(fileName) {
        return fileName.startsWith(SHARD_FILE_PREFIX) && fileName.endsWith(SHARD_FILE_SUFFIX);
    }

    /**
     * @param {string} fileName
     * @returns {boolean}
     */
    _isCanonicalTermRecordStorageFileName(fileName) {
        const descriptorFileName = fileName.endsWith(`${SHARD_FILE_SUFFIX}${LOOKUP_INDEX_FILE_SUFFIX}`) ?
            fileName.slice(0, -LOOKUP_INDEX_FILE_SUFFIX.length) :
            fileName;
        const shardInfo = this._decodeShardInfoFromShardFileName(descriptorFileName);
        if (shardInfo === null) { return false; }
        const canonicalDescriptor = this._getShardSegmentFileName(
            shardInfo.dictionaryName,
            shardInfo.contentDictName,
            shardInfo.segmentIndex,
        );
        if (descriptorFileName !== canonicalDescriptor) { return false; }
        return fileName === descriptorFileName || fileName === `${descriptorFileName}${LOOKUP_INDEX_FILE_SUFFIX}`;
    }

    /**
     * @param {string} fileName
     * @returns {string|null}
     */
    _decodeDictionaryNameFromShardFileName(fileName) {
        if (!this._isShardFileName(fileName)) {
            return null;
        }
        return this._decodeShardInfoFromShardFileName(fileName)?.dictionaryName ?? null;
    }

    /**
     * @param {string|null|undefined} contentDictName
     * @returns {string}
     */
    _normalizeContentDictName(contentDictName) {
        return (typeof contentDictName === 'string' && contentDictName.length > 0) ? contentDictName : 'raw';
    }

    /**
     * @param {string} fileName
     * @returns {{dictionaryName: string, contentDictName: string, segmentIndex: number}|null}
     */
    _decodeShardInfoFromShardFileName(fileName) {
        if (!this._isShardFileName(fileName)) {
            return null;
        }
        let encoded = fileName.slice(SHARD_FILE_PREFIX.length, fileName.length - SHARD_FILE_SUFFIX.length);
        let segmentIndex = 0;
        const segmentSeparatorIndex = encoded.lastIndexOf(SHARD_FILE_SEGMENT_SEPARATOR);
        if (segmentSeparatorIndex > 0) {
            const segmentValue = encoded.slice(segmentSeparatorIndex + SHARD_FILE_SEGMENT_SEPARATOR.length);
            const parsedSegmentIndex = parseCanonicalSafeInteger(segmentValue);
            if (parsedSegmentIndex === null || parsedSegmentIndex <= 0) {
                return null;
            }
            segmentIndex = parsedSegmentIndex;
            encoded = encoded.slice(0, segmentSeparatorIndex);
        }
        const separatorIndex = encoded.indexOf(SHARD_FILE_CONTENT_DICT_SEPARATOR);
        try {
            if (separatorIndex <= 0) {
                const dictionaryName = decodeURIComponent(encoded);
                return dictionaryName.length > 0 ? {dictionaryName, contentDictName: 'raw', segmentIndex} : null;
            }
            const dictionaryLength = parseCanonicalSafeInteger(encoded.slice(0, separatorIndex));
            if (dictionaryLength === null) {
                return null;
            }
            const payload = encoded.slice(separatorIndex + SHARD_FILE_CONTENT_DICT_SEPARATOR.length);
            if (payload.length < dictionaryLength) {
                return null;
            }
            const dictionaryName = decodeURIComponent(payload.slice(0, dictionaryLength));
            const contentDictName = decodeURIComponent(payload.slice(dictionaryLength));
            if (dictionaryName.length === 0) {
                return null;
            }
            return {
                dictionaryName,
                contentDictName: contentDictName.length > 0 ? contentDictName : 'raw',
                segmentIndex,
            };
        } catch (_) {
            return null;
        }
    }

    /**
     * @param {TermRecordShardState} state
     * @returns {void}
     */
    _setActiveAppendShardState(state) {
        const existing = this._activeAppendShardStateByKey.get(state.logicalKey);
        if (typeof existing === 'undefined' || existing.segmentIndex <= state.segmentIndex) {
            this._activeAppendShardStateByKey.set(state.logicalKey, state);
        }
    }

    /** */
    _ensureIndexesReady() {
        if (!this._indexDirty) {
            return;
        }
        this._indexByDictionary.clear();
        this._indexDirty = false;
    }

    /** */
    _rebuildIndexesFromRecords() {
        this._indexByDictionary.clear();
        for (const record of this._recordsById.values()) {
            this._addToIndex(record);
        }
        this._indexDirty = false;
    }

    /**
     * @param {TermRecord} record
     */
    _addToIndex(record) {
        this._addRecordToDictionaryIndex(this._getOrCreateDictionaryIndex(record.dictionary), record);
    }

    /**
     * @param {string} dictionaryName
     * @param {{expression: Map<string, number[]>, reading: Map<string, number[]>, expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>, sequence: Map<number, number[]>}} index
     */
    _addDictionaryRecordsToIndex(dictionaryName, index) {
        const ids = this._getLiveRecordIdsForDictionary(dictionaryName);
        if (typeof ids !== 'undefined') {
            const records = this._recordsById.getRawRecords();
            for (let i = 0, ii = ids.length; i < ii; ++i) {
                const record = records[ids[i]];
                if (typeof record !== 'undefined') {
                    this._addRecordToDictionaryIndex(index, record);
                }
            }
            return;
        }
        for (const record of this._recordsById.values()) {
            if (record.dictionary === dictionaryName) {
                this._addRecordToDictionaryIndex(index, record);
            }
        }
    }

    /**
     * @param {string} dictionaryName
     * @param {{expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>}} index
     */
    _addDictionaryRecordsToReverseIndex(dictionaryName, index) {
        const ids = this._getLiveRecordIdsForDictionary(dictionaryName);
        if (typeof ids !== 'undefined') {
            const records = this._recordsById.getRawRecords();
            for (let i = 0, ii = ids.length; i < ii; ++i) {
                const record = records[ids[i]];
                if (typeof record !== 'undefined') {
                    this._addRecordReverseToDictionaryIndex(index, record);
                }
            }
            return;
        }
        for (const record of this._recordsById.values()) {
            if (record.dictionary === dictionaryName) {
                this._addRecordReverseToDictionaryIndex(index, record);
            }
        }
    }

    /**
     * @param {{expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>}} index
     * @param {TermRecord} record
     */
    _addRecordReverseToDictionaryIndex(index, record) {
        this._ensureDecodedRecordStrings(record);
        const expression = record.expression ?? '';
        const reading = record.reading ?? expression;
        if (record.expressionReverse === null || typeof record.expressionReverse === 'undefined') {
            record.expressionReverse = this._reverseString(expression);
        }
        if (record.expressionReverse !== null) {
            const expressionReverseList = index.expressionReverse.get(record.expressionReverse);
            if (typeof expressionReverseList === 'undefined') {
                index.expressionReverse.set(record.expressionReverse, [record.id]);
            } else {
                expressionReverseList.push(record.id);
            }
        }
        if (reading !== expression && (record.readingReverse === null || typeof record.readingReverse === 'undefined')) {
            record.readingReverse = this._reverseString(reading);
        }
        if (reading !== expression && record.readingReverse !== null && typeof record.readingReverse !== 'undefined') {
            const readingReverseList = index.readingReverse.get(record.readingReverse);
            if (typeof readingReverseList === 'undefined') {
                index.readingReverse.set(record.readingReverse, [record.id]);
            } else {
                readingReverseList.push(record.id);
            }
        }
    }

    /**
     * @param {{expression: Map<string, number[]>, reading: Map<string, number[]>, expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>, sequence: Map<number, number[]>}} index
     * @param {TermRecord} record
     */
    _addRecordToDictionaryIndex(index, record) {
        this._ensureDecodedRecordStrings(record);
        const expression = record.expression ?? '';
        const reading = record.reading ?? expression;
        this._addDecodedRecordToDictionaryIndex(index, record, expression, reading);
    }

    /**
     * @param {{expression: Map<string, number[]>, reading: Map<string, number[]>, expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>, sequence: Map<number, number[]>}} index
     * @param {TermRecord} record
     * @param {string} expression
     * @param {string} reading
     */
    _addDecodedRecordToDictionaryIndex(index, record, expression, reading) {
        const expressionList = index.expression.get(expression);
        if (typeof expressionList === 'undefined') {
            index.expression.set(expression, [record.id]);
        } else {
            expressionList.push(record.id);
        }

        if (reading !== expression) {
            const readingList = index.reading.get(reading);
            if (typeof readingList === 'undefined') {
                index.reading.set(reading, [record.id]);
            } else {
                readingList.push(record.id);
            }
        }
        if (this._reverseIndexReady.has(index)) {
            this._addRecordReverseToDictionaryIndex(index, record);
        }
        if (typeof record.sequence === 'number' && record.sequence >= 0) {
            const sequenceList = index.sequence.get(record.sequence);
            if (typeof sequenceList === 'undefined') {
                index.sequence.set(record.sequence, [record.id]);
            } else {
                sequenceList.push(record.id);
            }
        }
    }

    /**
     * @param {TermRecord} record
     * @returns {void}
     */
    _ensureDecodedRecordStrings(record) {
        if ((typeof record.expression !== 'string' || record.expression.length === 0) && record.expressionBytes instanceof Uint8Array && record.expressionBytes.byteLength > 0) {
            record.expression = this._decodeString(record.expressionBytes, 0, record.expressionBytes.byteLength);
        }
        if (typeof record.expression !== 'string') {
            record.expression = '';
        }
        if (typeof record.reading !== 'string' || record.reading.length === 0) {
            if (record.readingEqualsExpression === true) {
                record.reading = record.expression;
            } else if (record.readingBytes instanceof Uint8Array && record.readingBytes.byteLength > 0) {
                record.reading = this._decodeString(record.readingBytes, 0, record.readingBytes.byteLength);
            } else if (typeof record.reading !== 'string') {
                record.reading = '';
            }
        }
    }
}
