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

import {buildTermLookupFilter, buildTermLookupLeadByteMask} from './term-lookup-route.js';
import {canUsePackedBlockReferences, compressPackedRecordFields} from './term-record-packed-fields.js';
import {DictionarySourceIntegrityError} from './dictionary-source-integrity-error.js';
import {verifyTermBankSourceCrc} from './term-bank-source-crc.js';
import {parseJson} from '../core/json.js';
import {tryCollectStrictGlossaryImagePaths} from './dictionary-image-references.js';
import {copyMediaDiagnosticKeys} from './dictionary-media-diagnostics.js';
import {getImageMediaTypeFromFileName} from '../media/media-util.js';
import {RetryablePromiseCache} from '../core/retryable-promise-cache.js';
import {safePerformance} from '../core/safe-performance.js';
import {createTermRecordPreinternedPlanBuilder} from './term-record-preinterned-plan.js';
import {createRetiredLookupScratchAllocator} from './term-lookup-scratch.js';
import {
    V9_FLAG_COMPACT_KANA_KEYS,
    V9_FLAG_DELTA_PLANES,
    V9_FLAG_DELTA_SEQUENCE_KEYS,
    V9_FLAG_LZ4_BASE_COLUMNS,
    V9_FLAG_LZ4_KEYS,
    V9_FLAG_OMIT_DERIVED,
    V9_FLAG_ZSTD_BASE_COLUMNS,
    V9_FLAG_ZSTD_KEYS,
    encodeV9DeltaPlanes,
    getNativeTermLookupEncoding,
    recompressTermLookupIndexKeysWithZstd,
    rememberNativeTermLookupEncoding,
    splitPersistedTermLookupIndex,
} from './term-lookup-index.js';
import {RAW_TERM_CONTENT_INLINE_BLOCK_MAX_BATCH_BLOCKS} from './raw-term-content.js';
import {MAX_PREPARED_TERM_LOOKUP_INDEX_ROWS} from './term-lookup-index-preparation.js';
import {getTermBankExperimentMask, snapshotTermBankExperiments} from './term-bank-experiments.js';
import {
    TermBankWasmResourceError,
    isCompressedTermBankSource,
    setMediaWasmModule,
} from './zip-media-wasm-validator.js';
import {registerOwnedTermContent} from './term-content-ownership.js';
import {compileCanonicalScanModule} from './term-content-canonical-scan-module.js';
import {getCompiledTermContentZstdAssets, isTermContentZstdInitialized} from './zstd-term-content.js';

export {
    TermBankWasmResourceError,
    inflateCompressedZipMediaBatchWasm,
    isCompressedTermBankSource,
    validateAndPackCompressedZipMediaBatchWasm,
    validateAndPackCompressedZipMediaBatchWebpCompactWasm,
    validateAndPackRawZipMediaBatchWasm,
    validateAndPackRawZipMediaBatchWebpCompactWasm,
    validateCompressedZipMediaBatchWasm,
    validateRawZipMediaBatchWasm,
} from './zip-media-wasm-validator.js';

const META_U32_FIELDS = 17;
const U8_BACKSLASH = 0x5c;
const U8_QUOTE = 0x22;
const U8_N = 0x6e;
const U8_U = 0x75;
const U8_L = 0x6c;
const U8_ARRAY_OPEN = 0x5b;
const U8_ARRAY_CLOSE = 0x5d;
const U8_COMMA = 0x2c;

const CONTENT_META_U32_FIELDS = 4;
const CONTENT_SIGNATURE_U32_FIELDS = 3;
const DEFAULT_ROW_CHUNK_SIZE = 2048;
const INITIAL_META_ROWS_PER_SOURCE = 10_000;
const SPARSE_STRUCTURED_BANK_ROWS_PER_SOURCE = 2500;
const SPARSE_STRUCTURED_BANK_MIN_BYTES = 1024 * 1024;
const SPARSE_STRUCTURED_BANK_MAX_BYTES = 5 * 1024 * 1024;
const SPARSE_STRUCTURED_BANK_SAMPLE_BYTES = 512;
const SPACED_STRUCTURED_GLOSSARY_MARKER = new TextEncoder().encode('"type": "structured-content"');
const OVERLAPPED_SOURCE_GROUP_COUNT = 1;
const DEFAULT_PARALLEL_SOURCE_WORKER_COUNT = 2;
const HIGH_CAPABILITY_PARALLEL_SOURCE_WORKER_COUNT = 5;
const HIGH_CAPABILITY_MIN_HARDWARE_CONCURRENCY = 8;
const VERY_HIGH_CAPABILITY_PARALLEL_SOURCE_WORKER_COUNT = 10;
const VERY_HIGH_CAPABILITY_MIN_HARDWARE_CONCURRENCY = 10;
const MID_CAPABILITY_MIN_HARDWARE_CONCURRENCY = 4;
const MID_CAPABILITY_PARALLEL_SOURCE_WORKER_COUNT = 4;
const LOW_MEMORY_DEVICE_GIB = 4;
const PLAIN_PARALLEL_SOURCE_PIPELINE_GROUPS_PER_WORKER = 4;
const MEDIA_PARALLEL_SOURCE_PIPELINE_GROUPS_PER_WORKER = 3;
const MIN_GROUPS_FOR_BATCHED_COMPRESSED_ACTIVATION = 128;
const INCREMENTAL_SOURCE_ACTIVATION_BATCH_GROUPS = 8;
const FULL_SINK_LEAD_MAX_SOURCE_BYTES = 1536 * 1024 * 1024;
const RAW_COLUMNAR_INITIAL_WRITE_MIN_SOURCE_BYTES = 32 * 1024 * 1024;
const FULL_SINK_LEAD_MAX_UNCOMPRESSED_QUEUED_BYTES = 128 * 1024 * 1024;
const TWO_CPU_PLAIN_SOURCE_MIN_GROUP_COUNT = 12;
const LAZY_PARALLEL_SOURCE_TARGET_GROUP_BYTES = 24 * 1024 * 1024;
const LARGE_PRECOMPRESSED_MIN_SOURCE_BYTES = 1024 * 1024 * 1024;
const LARGE_PRECOMPRESSED_TARGET_GROUP_BYTES = 12 * 1024 * 1024;
const HUGE_PRECOMPRESSED_MIN_SOURCE_BYTES = 2 * 1024 * 1024 * 1024;
// Keep huge archives (e.g. VNDB, 665 banks) near 24 MiB/group (~40k rows, <= 62.5k unique keys):
// 5+ banks (~31.5 MiB) cross the 0xffff unique-key cliff and trigger segmentedLookup (+30% .mbti chunks).
const HUGE_PRECOMPRESSED_TARGET_GROUP_BYTES = 36 * 1024 * 1024;
const PARALLEL_WORKER_READY_TIMEOUT_MS = 60_000;
const PARALLEL_WORKER_PARSE_TIMEOUT_MS = 300_000;
const PARALLEL_WORKER_CANCELLATION_POLL_MS = 25;
const OWNED_PROJECTED_CONTENT_MIN_SOURCE_BYTES = 512 * 1024 * 1024;
const LOW_MEMORY_PARALLEL_SOURCE_LIMIT_BYTES = 64 * 1024 * 1024;
const MAX_WASM32_BUFFER_BYTES = 0xffffffff;
const FAST_LOOKUP_ZSTD_UNIFORM_LEVEL = -102;
const FAST_LOOKUP_ZSTD_COMPACT_LEVEL = -104;
const FAST_LOOKUP_ZSTD_BALANCED_LEVEL = -108;
/** @type {Uint8Array} */
let reusableMediaPackedPaths = new Uint8Array(0);

/**
 * Checks common lowercase ASCII image extensions before falling back to the
 * general media-type lookup helper.
 * @param {string} path
 * @returns {boolean}
 */
function isKnownImageExtensionFast(path) {
    const len = path.length;
    if (len < 5) { return false; }
    const last = path.charCodeAt(len - 1);
    if (last === 0x70) { // p (.webp)
        return path.charCodeAt(len - 5) === 0x2e && path.charCodeAt(len - 4) === 0x77 && path.charCodeAt(len - 3) === 0x65 && path.charCodeAt(len - 2) === 0x62;
    }
    if (last === 0x67) { // g (.png, .jpg, .jpeg, .svg)
        const c4 = path.charCodeAt(len - 4);
        if (c4 === 0x2e) {
            const c3 = path.charCodeAt(len - 3);
            const c2 = path.charCodeAt(len - 2);
            return (c3 === 0x70 && c2 === 0x6e) || (c3 === 0x6a && c2 === 0x70) || (c3 === 0x73 && c2 === 0x76);
        }
        return path.charCodeAt(len - 5) === 0x2e && c4 === 0x6a && path.charCodeAt(len - 3) === 0x70 && path.charCodeAt(len - 2) === 0x65;
    }
    if (last === 0x66) { // f (.gif, .avif)
        if (path.charCodeAt(len - 4) === 0x2e) {
            return path.charCodeAt(len - 3) === 0x67 && path.charCodeAt(len - 2) === 0x69;
        }
        return path.charCodeAt(len - 5) === 0x2e && path.charCodeAt(len - 4) === 0x61 && path.charCodeAt(len - 3) === 0x76 && path.charCodeAt(len - 2) === 0x69;
    }
    return false;
}
const CRC_REUSE_MIN_SOURCE_BYTES = 4 * 1024 * 1024;
// Contiguous SIMD verification is cheaper than combining short gaps and
// glossary witnesses except on exceptionally repetitive source groups.
const CRC_REUSE_MIN_COMPRESSION_RATIO = 64;
const U32_NULL = 0xffffffff;
const MAX_META_ROW_CAPACITY = Math.floor(0xffffffff / (META_U32_FIELDS * 4));
const EMPTY_UINT8_ARRAY = new Uint8Array(0);
const EMPTY_UINT16_ARRAY = new Uint16Array(0);
const EMPTY_INT32_ARRAY = new Int32Array(0);
const EMPTY_UINT32_ARRAY = new Uint32Array(0);
const OMITTED_NATIVE_PREINTERNED_PLAN = {
    stringLengths: EMPTY_UINT16_ARRAY,
    stringsBuffer: EMPTY_UINT8_ARRAY,
    expressionIndexes: EMPTY_UINT16_ARRAY,
    readingIndexes: EMPTY_UINT16_ARRAY,
};
const EMPTY_FLOAT64_ARRAY = new Float64Array(0);
/** @typedef {{expression: string, reading: string, expressionBytes?: Uint8Array, readingBytes?: Uint8Array, readingEqualsExpression?: boolean, definitionTags: string, rules: string, score: number, glossaryJson: string, glossaryJsonBytes?: Uint8Array, glossaryMayContainMedia?: boolean, sequence: number|null, termTags: string, termEntryContentHash1?: number, termEntryContentHash2?: number, termEntryContentBytes: Uint8Array}} ParsedTermBankRow */
/** @typedef {{rowCount: number, contentRowStart?: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: Uint8Array, scoreList: Int32Array|Float64Array, sequenceList: Int32Array|Float64Array, contentBytesList: Uint8Array[], contentHash1List: Uint32Array, contentHash2List: Uint32Array, contentBytesBuffer?: Uint8Array, contentBytesBaseOffset?: number, contentBytesLength?: number, contentMetaList?: Uint32Array, contentMetaByUniqueIndex?: boolean, contentUniqueIndexList: Uint32Array|null, contentDedupPlan: import('core').SafeAny|null, precompressedTermContent?: import('./zstd-term-content.js').PrecompressedTermContentBlocks, useResolvedContentReferences?: boolean, releaseBorrowedContent?: () => void, retiredScratchRegions?: Array<{pointer: number, byteLength: number}>, termRecordPreinternedPlan: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan, preparedLookupIndexes?: Map<string, import('./term-lookup-index-preparation.js').PreparedTermLookupIndex>, preparedLookupIndexEncodeMs?: number, batchProjectedMedia?: ProjectedMediaReferences, mediaRows: Array<{index: number, row: ReturnType<typeof decodeParsedTermRowMinimal>, imagePaths?: string[]}>}} TermBankColumnChunk */
/** @typedef {{rowIndexes: Uint32Array, pathEnds: Uint32Array, paths: string[], diagnosticKeys: import('dictionary-importer').MediaImportDiagnosticKeys}} ProjectedMediaReferences */
/** @typedef {TermBankColumnChunk & {projectedMedia?: ProjectedMediaReferences}} ProjectedTermBankColumnChunk */
/** @typedef {{type?: unknown, id?: unknown, rowCount?: unknown, resultSentEpochMs?: unknown, borrowsWorkerMemory?: unknown, ownsContentBytes?: unknown, chunk?: unknown, profile?: unknown, error?: unknown}} ParallelParserWorkerMessage */
/** @typedef {{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename?: string}} CompressedTermBankSource */
/** @typedef {Uint8Array|CompressedTermBankSource} ParallelTermBankSourceValue */
/** @typedef {Array<() => Promise<ParallelTermBankSourceValue>>} ParallelTermBankSourceLoaders */
/** @typedef {{getWorkers: () => Promise<{workers: Worker[]}>, getReadyWorkers?: () => Worker[]|null, retire: (worker: Worker) => boolean, release: (keepWorkers: boolean) => Promise<void>}} ParallelTermBankParserPoolLease */
/** @typedef {{wasm: TermBankWasmExports, jsonPtr: number, jsonLength: number, sourceCount: number, bankSpansPtr?: number, bankSpanCount?: number, crcSignaturesPtr?: number, crcStatsPtr?: number, crcVerified?: boolean, crcError?: Error, crcMs?: number, crcScannedBytes?: number, crcReusedBytes?: number, crcReusedGlossaryCount?: number, denseFormMetaCapacity?: number, inflateMs: number, compressedBytes: number, uncompressedBytes: number}} PreloadedTermBankSource */
/** @typedef {{memory: WebAssembly.Memory, wasm_reset_heap: () => void, wasm_alloc: (size: number) => number, wasm_get_heap_ptr?: () => number, wasm_set_heap_ptr?: (ptr: number) => void, wasm_alloc_no_grow?: (size: number) => number, wasm_zero?: (ptr: number, byteLen: number) => number, wasm_get_last_parse_capacity: () => number, wasm_get_last_content_capacity: () => number, inflate_and_join_term_banks: (...args: number[]) => number, verify_term_bank_source_crcs?: (...args: number[]) => number, inflate_zip_media_batch: (...args: number[]) => number, pack_zip_media_batch?: (...args: number[]) => number, pack_zip_media_batch_webp_compact?: (...args: number[]) => number, pack_raw_zip_media_batch?: (...args: number[]) => number, pack_raw_zip_media_batch_webp_compact?: (...args: number[]) => number, pack_raw_zip_media_batch_webp_compact_v5?: (...args: number[]) => number, validate_raw_zip_media_batch?: (...args: number[]) => number, compact_webp_block_headers_v5?: (...args: number[]) => number, project_single_glossary_image_path?: (sourcePtr: number, sourceLength: number) => bigint, get_media_batch_rows_ptr?: () => number, get_media_batch_spans_ptr?: () => number, project_glossary_image_paths_batch?: (jsonPtr: number, jsonLength: number, metasPtr: number, rowCount: number, rowsPtr: number, rowsCount: number, outSpansPtr: number) => number, pack_media_batch_unescaped_paths?: (jsonPtr: number, jsonLen: number, spansPtr: number, rowsCount: number, outPtr: number, outCap: number) => number, pack_media_diagnostic_keys?: (...args: number[]) => number, parse_term_bank: (...args: number[]) => number, parse_term_bank_with_media_hints: (...args: number[]) => number, parse_and_encode_term_bank_token_binary_dedup: (...args: number[]) => number, build_term_string_plan: (...args: number[]) => number, compact_term_lookup_keys?: (...args: number[]) => number, encode_term_lookup_index: (...args: number[]) => number, prepare_sorted_fc_term_lookup_keys?: (...args: number[]) => number, sort_fused_chunk_rows_by_expression?: (...args: number[]) => number, encode_v9_delta_planes?: (srcPtr: number, srcLen: number, dstPtr: number, flags: number, rowCount: number, keyCount: number) => number, hash_term_lookup_index_section?: (ptr: number, length: number) => number, build_term_lookup_filter?: (hashesPtr: number, keyCount: number, outWordsPtr: number, outWordCapacity: number) => number, build_term_lookup_lead_byte_mask?: (stringsPtr: number, stringsLen: number, offsetsPtr: number, lengthsPtr: number, keyCount: number, outMaskPtr: number) => number, encode_precompressed_packed_record_fields?: (...args: number[]) => number, encode_precompressed_packed_record_fields_lz4?: (...args: number[]) => number, pack_precompressed_content_spans?: (...args: number[]) => number, pack_columnar_content_blocks?: (...args: number[]) => number, wrap_columnar_blocks_raw_zstd_mbc2?: (...args: number[]) => number, encode_compact_kana_utf8?: (srcPtr: number, srcLen: number, dstPtr: number) => number, compact_kana_encode_string_plan?: (...args: number[]) => number, encode_term_content: (...args: number[]) => number, encode_term_content_no_hash: (...args: number[]) => number, encode_term_content_token_binary: (...args: number[]) => number, encode_term_content_token_binary_dedup: (...args: number[]) => number}} TermBankWasmExports */
/**
 * Options shared by column parsing and its worker transport. Keep per-call
 * preloaded WASM memory separate from the transferable worker options.
 * @typedef {import('dictionary-importer').ImportExperiments & {
 * initialContentBytesPerRow?: number,
 * mediaHintFastScan?: boolean,
 * validateGlossaryTypes?: boolean,
 * projectImagePaths?: boolean,
 * batchProjectFusedMedia?: boolean,
 * ownContentBytes?: boolean,
 * maxPendingChunks?: number,
 * computeContentHashes?: boolean,
 * emitContentSlab?: boolean,
 * compactContentMetadata?: boolean,
 * emitTokenBinaryContent?: boolean,
 * useNativeStringPlan?: boolean,
 * emitTermByteLists?: boolean,
 * singleChunk?: boolean,
 * prepareLookupIndexes?: boolean,
 * prepareLookupRoute?: boolean,
 * omitPreparedPlanStrings?: boolean,
 * compressLookupKeys?: (content: Uint8Array, dictName: string|null, compressionLevel?: number) => Uint8Array,
 * compressLookupKeyBatch?: (source: Uint8Array, sourceOffsets: Uint32Array, sourceLengths: Uint32Array, blockLengths: Uint32Array, compressionLevel: number) => {bytes: Uint8Array, blockCompressedLengths: Uint32Array},
 * precompressTermContentBlocks?: boolean,
 * compactStorageTarget?: boolean,
 * balancedStorageTarget?: boolean,
 * rawColumnarInitialWrite?: boolean,
 * largePlainBalancedBlocks?: boolean,
 * fastLookupZstd?: boolean,
 * termContentBlockTargetBytes?: number,
 * termContentCompressionLevel?: number,
 * shouldPrecompressTermContent?: () => boolean,
 * onPipelineStarted?: () => Promise<void>|void,
 * onWorkersDraining?: () => void,
 * directBlobSource?: import('./term-bank-source-pipeline.js').DirectTermBankBlobSource|null,
 * forbidBorrowedMemory?: boolean,
 * borrowWasmUniqueRowIndexes?: boolean,
 * deduplicateProjectedMedia?: boolean,
 * }} TermBankColumnParserOptions
 */
/** @typedef {{stringLengths: Uint16Array, stringOffsets: Uint32Array, stringHashes: Uint32Array, stringsBuffer: Uint8Array, expressionIndexes: Uint32Array, readingIndexes: Uint32Array, readingEqualsExpressionList: Uint8Array, scoreList: Int32Array, sequenceList: Int32Array}} FusedTermStringPlan */
/** @typedef {{experiments?: ReturnType<typeof snapshotTermBankExperiments>, fusedParseAttempts?: number, fusedParseFallbacks?: number, discardedFusedParseMs?: number, discardedFusedRows?: number, bankSpanCount?: number, escapedKeyDecodeCount?: number, validatedGlossaryReuseCount?: number, globalExactContentReuseCount?: number, fastGlossaryNormalizationCount?: number, fastGlossaryNormalizationFallbackCount?: number, fusedSingleBankGroups?: number, maxWasmHeapBytes?: number, compactContentMetadataGroups?: number, compactContentMetadataBytesAvoided?: number, mediaHintRowsSkipped?: number}} TermBankExperimentProfile */
/** @typedef {TermBankExperimentProfile & {wasm: TermBankWasmExports|null, jsonPtr: number, jsonLength: number, metasPtr: number, contentMetasPtr: number, contentUniqueIndexesPtr: number, contentUniqueRowIndexesPtr?: number, contentUniqueSignatures?: Uint32Array, heap: Uint8Array, source: Uint8Array, metas: Uint32Array, contentMetas: Uint32Array, contentOutPtr: number, contentUniqueIndexes: Uint32Array, contentUniqueCount: number, rowCount: number, metaCapacity: number, encodedContentBytes: number, contentCapacity: number, initialContentBytesPerRow: number, allocationMs: number, copyJsonMs: number, parseBankMs: number, encodeContentMs: number, recentContentDedupHitCount?: number, mediaHintPresent?: boolean, mediaHintLateDuplicate?: boolean, fusedStringPlan?: FusedTermStringPlan, retiredLookupScratch?: Array<{pointer: number, byteLength: number}>}} ParsedTermBankWasmBuffers */
/** @type {WeakMap<object, {uniqueIndexList: Uint32Array, uniqueIndexBuffer: ArrayBuffer, uniqueRowIndexes: Uint32Array, uniqueRowBuffer: ArrayBuffer, rowCount: number, uniqueCount: number}>} */
const trustedWorkerContentDedupPlans = new WeakMap();

/**
 * Records a worker-produced canonical content-dedup mapping whose dense
 * `0..uniqueCount-1` order and first-occurrence rows are guaranteed by the
 * parser's native encoder.
 * @param {TermBankColumnChunk} chunk
 */
function registerTrustedWorkerContentDedupPlan(chunk) {
    /** @type {unknown} */
    const rawPlan = chunk.contentDedupPlan;
    if (rawPlan === null || typeof rawPlan !== 'object') { return; }
    const plan = /** @type {object} */ (rawPlan);
    const uniqueIndexList = chunk.contentUniqueIndexList;
    const uniqueRowIndexes = /** @type {unknown} */ (Reflect.get(plan, 'uniqueRowIndexes'));
    const sourceRowCount = /** @type {unknown} */ (Reflect.get(plan, 'sourceRowCount'));
    const uniqueCount = /** @type {unknown} */ (Reflect.get(plan, 'uniqueCount'));
    if (
        !(uniqueIndexList instanceof Uint32Array) ||
        !(uniqueIndexList.buffer instanceof ArrayBuffer) ||
        Reflect.get(uniqueIndexList.buffer, 'resizable') === true ||
        !(uniqueRowIndexes instanceof Uint32Array) ||
        !(uniqueRowIndexes.buffer instanceof ArrayBuffer) ||
        Reflect.get(uniqueRowIndexes.buffer, 'resizable') === true ||
        !Number.isSafeInteger(chunk.rowCount) || chunk.rowCount <= 0 ||
        sourceRowCount !== chunk.rowCount ||
        typeof uniqueCount !== 'number' || !Number.isSafeInteger(uniqueCount) || uniqueCount <= 0 ||
        uniqueCount > chunk.rowCount ||
        uniqueIndexList.length !== chunk.rowCount ||
        uniqueRowIndexes.length !== uniqueCount
    ) {
        return;
    }
    trustedWorkerContentDedupPlans.set(plan, {
        uniqueIndexList,
        uniqueIndexBuffer: uniqueIndexList.buffer,
        uniqueRowIndexes,
        uniqueRowBuffer: uniqueRowIndexes.buffer,
        rowCount: chunk.rowCount,
        uniqueCount,
    });
}

/**
 * Checks whether `chunk` carries an unmodified canonical content-dedup plan
 * stamped upon arrival from the parallel term-bank parser worker.
 * @param {{rowCount?: unknown, contentUniqueIndexList?: unknown, contentDedupPlan?: unknown}} chunk
 * @returns {boolean}
 */
export function isTrustedWorkerContentDedupPlan(chunk) {
    /** @type {unknown} */
    const rawPlan = chunk?.contentDedupPlan;
    if (rawPlan === null || typeof rawPlan !== 'object') { return false; }
    const plan = /** @type {object} */ (rawPlan);
    const witness = trustedWorkerContentDedupPlans.get(plan);
    if (typeof witness === 'undefined') { return false; }
    const uniqueIndexList = chunk.contentUniqueIndexList;
    const uniqueRowIndexes = /** @type {unknown} */ (Reflect.get(plan, 'uniqueRowIndexes'));
    return (
        chunk.rowCount === witness.rowCount &&
        Reflect.get(plan, 'sourceRowCount') === witness.rowCount &&
        Reflect.get(plan, 'uniqueCount') === witness.uniqueCount &&
        uniqueIndexList === witness.uniqueIndexList &&
        uniqueIndexList instanceof Uint32Array &&
        uniqueIndexList.buffer === witness.uniqueIndexBuffer &&
        uniqueRowIndexes === witness.uniqueRowIndexes &&
        uniqueRowIndexes instanceof Uint32Array &&
        uniqueRowIndexes.buffer === witness.uniqueRowBuffer
    );
}

const wasmCache = new RetryablePromiseCache();
const wasmModuleCache = new RetryablePromiseCache();
/** @type {WebAssembly.Module|null} */
let suppliedWasmModule = null;
/** @type {WebAssembly.Module|null} */
let compiledWasmModule = null;

// Tokens are fields within JSON, not standalone documents with a BOM.
/** @type {TextDecoder} */
const textDecoder = new TextDecoder('utf-8', {ignoreBOM: true});
const glossaryJsonDecoder = new TextDecoder();
/** @type {TextEncoder} */
const textEncoder = new TextEncoder();

/** @type {(TermBankExperimentProfile & {bufferSetupMs: number, allocationMs: number, nativeStringPlanAllocationMs?: number, copyJsonMs: number, parseBankMs: number, encodeContentMs: number, recentContentDedupHitCount?: number, rowDecodeMs: number, nativeStringPlanMs?: number, nativeStringPlanChunkCount?: number, nativeStringPlanFallbackChunkCount?: number, chunkDispatchMs: number, sourcePreparationMs?: number, sourceDeliveryMs?: number, sourceTransferredBytes?: number, sourceInflateMs?: number, sourceCrcMs?: number, sourceCrcScannedBytes?: number, sourceCrcReusedBytes?: number, sourceCrcReusedGlossaryCount?: number, sourceCompressedBytes?: number, sourceUncompressedBytes?: number, maxDenseFormMetaCapacity?: number, maxCompressedRetryInputBytes?: number, resultCopyMs?: number, resultDeliveryMs?: number, orderedSinkWaitMs?: number, borrowedContentResultCount?: number, nativeLookupScratchReusedBytes?: number, nativeLookupScratchReuseGroups?: number, nativeLookupScratchReuseMisses?: number, nativeSegmentedLookupSegments?: number, directLookupArenaSegments?: number, directLookupArenaCopiedBytesAvoided?: number, lookupCompactionSourceValidationPasses?: number, nativeSegmentedLookupFallbacks?: number, lookupIndexPrepareMs?: number, lookupIndexCompactMs?: number, lookupIndexEncodeMs?: number, rowCount: number, metaCapacity: number, metaAllocatedBytes: number, encodedContentBytes: number, contentCapacity: number, initialContentBytesPerRow: number, chunkCount: number, chunkSize: number, maxPendingChunks: number, minimalDecode: boolean, includeContentMetadata: boolean, copyContentBytes: boolean, reuseExpressionForReadingDecode: boolean, skipTagRuleDecode: boolean, lazyGlossaryDecode: boolean, mediaHintFastScan: boolean, parallelWorkerCount?: number, parallelRetiredWorkerCount?: number, parallelPipelineGroupsPerWorker?: number, parallelGroupCount?: number, parallelWorkerWallMs?: number, parallelSourceReadWallMs?: number, parallelOwnedContentBytes?: number, parallelPeakQueuedOwnedContentBytes?: number})|null} */
let lastTermBankWasmParseProfile = null;
/** @type {string|null} */
let lastParallelParserSkipReason = null;
/** @type {WeakMap<ParallelTermBankSourceLoaders, {estimatedByteLengths: number[], loaders: ParallelTermBankSourceLoaders, sizes: number[]}>} */
const finalParallelSourceRuns = new WeakMap();
/** @type {WeakSet<Worker>} */
const zstdAssetsSentToWorkers = new WeakSet();

/**
 * The importer alone knows whether a lazy plan exhausts its remaining source
 * files. Bind that proof to the exact arrays used by one host-side parser call;
 * ordinary parser options and worker messages cannot request retirement.
 * @param {{files: object[], loaders: ParallelTermBankSourceLoaders, estimatedByteLengths: number[]}} plan
 * @param {object[]} sourceFiles
 * @param {number} startIndex
 */
export function registerFinalParallelTermBankSourceRun(plan, sourceFiles, startIndex) {
    finalParallelSourceRuns.delete(plan.loaders);
    if (
        !Number.isSafeInteger(startIndex) || startIndex < 0 ||
        plan.files.length === 0 || startIndex + plan.files.length !== sourceFiles.length ||
        plan.loaders.length !== plan.files.length || plan.estimatedByteLengths.length !== plan.files.length ||
        !plan.files.every((file, index) => file === sourceFiles[startIndex + index])
    ) { return; }
    finalParallelSourceRuns.set(plan.loaders, {
        estimatedByteLengths: plan.estimatedByteLengths,
        loaders: [...plan.loaders],
        sizes: [...plan.estimatedByteLengths],
    });
}

/**
 * @param {ParallelTermBankSourceLoaders} loaders
 * @param {number[]} estimatedByteLengths
 * @returns {boolean}
 */
function consumeFinalParallelTermBankSourceRun(loaders, estimatedByteLengths) {
    const proof = finalParallelSourceRuns.get(loaders);
    finalParallelSourceRuns.delete(loaders);
    return (
        typeof proof !== 'undefined' &&
        proof.estimatedByteLengths === estimatedByteLengths &&
        proof.loaders.length === loaders.length && proof.sizes.length === estimatedByteLengths.length &&
        proof.loaders.every((load, index) => load === loaders[index]) &&
        proof.sizes.every((size, index) => size === estimatedByteLengths[index])
    );
}

/**
 * Compiles the stateless parser module once so browser workers can reuse the
 * browser's compiled code through structured cloning.
 * @returns {Promise<WebAssembly.Module>}
 */
export async function compileTermBankWasmModule() {
    if (suppliedWasmModule !== null) { return suppliedWasmModule; }
    const module = await wasmModuleCache.get(async () => {
        const url = new URL('../../lib/term-bank-parser.wasm', import.meta.url);
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`Failed to load term-bank parser WASM: ${response.status}`);
        }
        if (typeof WebAssembly.compileStreaming === 'function') {
            try {
                return await WebAssembly.compileStreaming(response.clone());
            } catch {
                // Fall back to arrayBuffer compilation when MIME or mock responses disallow streaming.
            }
        }
        return await WebAssembly.compile(await response.arrayBuffer());
    });
    compiledWasmModule = module;
    setMediaWasmModule(module);
    return module;
}

/**
 * Returns the already-compiled parser module synchronously when available so
 * helper workers can reuse it without recompiling.
 * @returns {WebAssembly.Module|null}
 */
export function getCompiledTermBankWasmModule() {
    return suppliedWasmModule ?? compiledWasmModule;
}

/**
 * Supplies a compiled module to a fresh parser worker before its first parse.
 * @param {WebAssembly.Module} module
 * @throws {TypeError} If module is not a compiled WebAssembly module.
 */
export function setTermBankWasmModule(module) {
    if (!(module instanceof WebAssembly.Module)) {
        throw new TypeError('Term-bank parser module is invalid');
    }
    suppliedWasmModule = module;
    setMediaWasmModule(module);
}

/**
 * @returns {Promise<TermBankWasmExports>}
 */
async function getWasm() {
    return await wasmCache.get(async () => {
        const module = await compileTermBankWasmModule();
        const instance = await WebAssembly.instantiate(module, {});
        const exports = /** @type {WebAssembly.Exports & Partial<TermBankWasmExports>} */ (instance.exports);
        if (
            !(exports.memory instanceof WebAssembly.Memory) ||
            typeof exports.wasm_reset_heap !== 'function' ||
            typeof exports.wasm_alloc !== 'function' ||
            typeof exports.wasm_get_last_parse_capacity !== 'function' ||
            typeof exports.wasm_get_last_content_capacity !== 'function' ||
            typeof exports.inflate_and_join_term_banks !== 'function' ||
            typeof exports.inflate_zip_media_batch !== 'function' ||
            typeof exports.parse_term_bank !== 'function' ||
            typeof exports.parse_term_bank_with_media_hints !== 'function' ||
            typeof exports.parse_and_encode_term_bank_token_binary_dedup !== 'function' ||
            typeof exports.build_term_string_plan !== 'function' ||
            typeof exports.encode_term_lookup_index !== 'function' ||
            typeof exports.encode_term_content !== 'function' ||
            typeof exports.encode_term_content_no_hash !== 'function' ||
            typeof exports.encode_term_content_token_binary !== 'function' ||
            typeof exports.encode_term_content_token_binary_dedup !== 'function'
        ) {
            throw new Error('term-bank wasm parser exports are invalid');
        }
        return /** @type {TermBankWasmExports} */ ({
            memory: exports.memory,
            wasm_reset_heap: exports.wasm_reset_heap,
            wasm_alloc: exports.wasm_alloc,
            wasm_get_heap_ptr: typeof exports.wasm_get_heap_ptr === 'function' ? exports.wasm_get_heap_ptr : void 0,
            wasm_set_heap_ptr: typeof exports.wasm_set_heap_ptr === 'function' ? exports.wasm_set_heap_ptr : void 0,
            wasm_alloc_no_grow: typeof exports.wasm_alloc_no_grow === 'function' ? exports.wasm_alloc_no_grow : void 0,
            wasm_zero: typeof exports.wasm_zero === 'function' ? exports.wasm_zero : void 0,
            wasm_get_last_parse_capacity: exports.wasm_get_last_parse_capacity,
            wasm_get_last_content_capacity: exports.wasm_get_last_content_capacity,
            inflate_and_join_term_banks: exports.inflate_and_join_term_banks,
            verify_term_bank_source_crcs: typeof exports.verify_term_bank_source_crcs === 'function' ? exports.verify_term_bank_source_crcs : void 0,
            inflate_zip_media_batch: exports.inflate_zip_media_batch,
            pack_zip_media_batch: typeof exports.pack_zip_media_batch === 'function' ? exports.pack_zip_media_batch : void 0,
            pack_zip_media_batch_webp_compact: typeof exports.pack_zip_media_batch_webp_compact === 'function' ? exports.pack_zip_media_batch_webp_compact : void 0,
            pack_raw_zip_media_batch: typeof exports.pack_raw_zip_media_batch === 'function' ? exports.pack_raw_zip_media_batch : void 0,
            pack_raw_zip_media_batch_webp_compact: typeof exports.pack_raw_zip_media_batch_webp_compact === 'function' ? exports.pack_raw_zip_media_batch_webp_compact : void 0,
            pack_raw_zip_media_batch_webp_compact_v5: typeof exports.pack_raw_zip_media_batch_webp_compact_v5 === 'function' ? exports.pack_raw_zip_media_batch_webp_compact_v5 : void 0,
            validate_raw_zip_media_batch: typeof exports.validate_raw_zip_media_batch === 'function' ? exports.validate_raw_zip_media_batch : void 0,
            compact_webp_block_headers_v5: typeof exports.compact_webp_block_headers_v5 === 'function' ? exports.compact_webp_block_headers_v5 : void 0,
            project_single_glossary_image_path: typeof exports.project_single_glossary_image_path === 'function' ? exports.project_single_glossary_image_path : void 0,
            get_media_batch_rows_ptr: typeof exports.get_media_batch_rows_ptr === 'function' ? exports.get_media_batch_rows_ptr : void 0,
            get_media_batch_spans_ptr: typeof exports.get_media_batch_spans_ptr === 'function' ? exports.get_media_batch_spans_ptr : void 0,
            project_glossary_image_paths_batch: typeof exports.project_glossary_image_paths_batch === 'function' ? exports.project_glossary_image_paths_batch : void 0,
            pack_media_batch_unescaped_paths: typeof exports.pack_media_batch_unescaped_paths === 'function' ? exports.pack_media_batch_unescaped_paths : void 0,
            pack_media_diagnostic_keys: typeof exports.pack_media_diagnostic_keys === 'function' ? exports.pack_media_diagnostic_keys : void 0,
            parse_term_bank: exports.parse_term_bank,
            parse_term_bank_with_media_hints: exports.parse_term_bank_with_media_hints,
            parse_and_encode_term_bank_token_binary_dedup: exports.parse_and_encode_term_bank_token_binary_dedup,
            build_term_string_plan: exports.build_term_string_plan,
            encode_term_lookup_index: exports.encode_term_lookup_index,
            prepare_sorted_fc_term_lookup_keys: typeof exports.prepare_sorted_fc_term_lookup_keys === 'function' ? exports.prepare_sorted_fc_term_lookup_keys : void 0,
            sort_fused_chunk_rows_by_expression: typeof exports.sort_fused_chunk_rows_by_expression === 'function' ? exports.sort_fused_chunk_rows_by_expression : void 0,
            encode_v9_delta_planes: typeof exports.encode_v9_delta_planes === 'function' ? exports.encode_v9_delta_planes : void 0,
            hash_term_lookup_index_section: typeof exports.hash_term_lookup_index_section === 'function' ? exports.hash_term_lookup_index_section : void 0,
            compact_term_lookup_keys: typeof exports.compact_term_lookup_keys === 'function' ? exports.compact_term_lookup_keys : void 0,
            build_term_lookup_filter: typeof exports.build_term_lookup_filter === 'function' ? exports.build_term_lookup_filter : void 0,
            build_term_lookup_lead_byte_mask: typeof exports.build_term_lookup_lead_byte_mask === 'function' ? exports.build_term_lookup_lead_byte_mask : void 0,
            encode_precompressed_packed_record_fields: typeof exports.encode_precompressed_packed_record_fields === 'function' ? exports.encode_precompressed_packed_record_fields : void 0,
            encode_precompressed_packed_record_fields_lz4: typeof exports.encode_precompressed_packed_record_fields_lz4 === 'function' ? exports.encode_precompressed_packed_record_fields_lz4 : void 0,
            pack_precompressed_content_spans: typeof exports.pack_precompressed_content_spans === 'function' ? exports.pack_precompressed_content_spans : void 0,
            pack_columnar_content_blocks: typeof exports.pack_columnar_content_blocks === 'function' ? exports.pack_columnar_content_blocks : void 0,
            wrap_columnar_blocks_raw_zstd_mbc2: typeof exports.wrap_columnar_blocks_raw_zstd_mbc2 === 'function' ? exports.wrap_columnar_blocks_raw_zstd_mbc2 : void 0,
            encode_compact_kana_utf8: typeof exports.encode_compact_kana_utf8 === 'function' ? exports.encode_compact_kana_utf8 : void 0,
            compact_kana_encode_string_plan: typeof exports.compact_kana_encode_string_plan === 'function' ? exports.compact_kana_encode_string_plan : void 0,
            encode_term_content: exports.encode_term_content,
            encode_term_content_no_hash: exports.encode_term_content_no_hash,
            encode_term_content_token_binary: exports.encode_term_content_token_binary,
            encode_term_content_token_binary_dedup: exports.encode_term_content_token_binary_dedup,
        });
    });
}

/**
 * Inflates complete raw ZIP payloads into parser-owned storage with independent
 * bank boundaries. The allocation stays valid only until the next parser WASM
 * operation.
 * @param {CompressedTermBankSource[]} sources
 * @param {import('dictionary-importer').ImportExperiments} [options]
 * @param {boolean} [reuseGlossaryCrc] Internal worker transaction; verify before publishing results.
 * @returns {Promise<PreloadedTermBankSource>}
 */
export async function inflateCompressedTermBankSourcesWasm(sources, options = {}, reuseGlossaryCrc = false) {
    const experiments = snapshotTermBankExperiments(options);
    if (!Array.isArray(sources) || sources.length === 0) {
        throw new TypeError('Compressed term-bank sources are empty');
    }
    let compressedBytes = 0;
    let uncompressedBytes = 0;
    for (const [index, source] of sources.entries()) {
        if (
            typeof source !== 'object' || source === null ||
            !(source.bytes instanceof Uint8Array) ||
            (source.compressionMethod !== 0 && source.compressionMethod !== 8) ||
            !Number.isSafeInteger(source.compressedSize) || source.compressedSize < 0 ||
            !Number.isSafeInteger(source.uncompressedSize) || source.uncompressedSize < 0 ||
            !Number.isInteger(source.signature) || source.signature < 0 || source.signature > 0xffffffff ||
            source.bytes.byteLength !== source.compressedSize
        ) {
            throw new TypeError(`Compressed term-bank source ${index + 1} metadata is invalid`);
        }
        compressedBytes += source.compressedSize;
        uncompressedBytes += source.uncompressedSize;
    }
    if (
        !Number.isSafeInteger(compressedBytes) || compressedBytes > MAX_WASM32_BUFFER_BYTES ||
        !Number.isSafeInteger(uncompressedBytes) || uncompressedBytes > MAX_WASM32_BUFFER_BYTES - 2
    ) {
        throw new TermBankWasmResourceError('Compressed term-bank source exceeds the 32-bit WASM parser limit');
    }

    const wasm = await getWasm();
    // Reuse is profitable only for highly repetitive source groups. Every other
    // caller keeps immediate whole-bank CRC validation, including standalone
    // inflation and source groups without the fused glossary witness proof.
    const deferCrc = reuseGlossaryCrc && sources.length > 1 &&
    experiments.experimentalValidatedGlossaryReuse && !experiments.experimentalSkipFusedParse &&
    uncompressedBytes >= CRC_REUSE_MIN_SOURCE_BYTES &&
    compressedBytes <= Math.floor(uncompressedBytes / CRC_REUSE_MIN_COMPRESSION_RATIO) &&
    typeof wasm.verify_term_bank_source_crcs === 'function';
    wasm.wasm_reset_heap();
    // Decoded banks and deferred CRC metadata outlive inflation. Keep them in
    // a prefix so later parser allocations can reuse the compressed scratch.
    const outputCapacity = uncompressedBytes + 2;
    const outputPtr = allocateWasmBuffer(wasm, outputCapacity, 'inflated term-bank output');
    const signaturesPtr = allocateWasmBuffer(wasm, sources.length * 4, 'term-bank CRC');
    const crcStatsPtr = deferCrc ? allocateWasmBuffer(wasm, 12, 'source CRC stats') : 0;
    // Multiple source banks are independent JSON documents. Keep their bounds
    // through inflation so the native cursor validates each bank separately.
    const preserveBankBoundaries = sources.length > 1 || experiments.experimentalTermBankSpans;
    const bankSpansPtr = preserveBankBoundaries ?
        allocateWasmBuffer(wasm, sources.length * 8, 'term-bank spans') :
0;
    const inputPtr = allocateWasmBuffer(wasm, compressedBytes, 'compressed term-bank input');
    const inputOffsetsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'compressed term-bank offset');
    const compressedLengthsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'compressed term-bank length');
    const uncompressedLengthsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'uncompressed term-bank length');
    const compressionMethodsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'term-bank compression method');
    const heap = new Uint8Array(wasm.memory.buffer);
    const inputOffsets = new Uint32Array(wasm.memory.buffer, inputOffsetsPtr, sources.length);
    const compressedLengths = new Uint32Array(wasm.memory.buffer, compressedLengthsPtr, sources.length);
    const uncompressedLengths = new Uint32Array(wasm.memory.buffer, uncompressedLengthsPtr, sources.length);
    const compressionMethods = new Uint32Array(wasm.memory.buffer, compressionMethodsPtr, sources.length);
    const signatures = new Uint32Array(wasm.memory.buffer, signaturesPtr, sources.length);
    let inputOffset = 0;
    for (let i = 0; i < sources.length; ++i) {
        const source = sources[i];
        heap.set(source.bytes, inputPtr + inputOffset);
        inputOffsets[i] = inputOffset;
        compressedLengths[i] = source.compressedSize;
        uncompressedLengths[i] = source.uncompressedSize;
        compressionMethods[i] = source.compressionMethod;
        signatures[i] = source.signature >>> 0;
        inputOffset += source.compressedSize;
    }
    const startedAt = safePerformance.now();
    let jsonLength = wasm.inflate_and_join_term_banks(
        inputPtr,
        compressedBytes,
        inputOffsetsPtr,
        compressedLengthsPtr,
        uncompressedLengthsPtr,
        compressionMethodsPtr,
        signaturesPtr,
        sources.length,
        outputPtr,
        outputCapacity,
        bankSpansPtr,
        deferCrc ? 1 : 0,
    );
    if (deferCrc && jsonLength < 0) {
        // Preserve the original per-bank failure order: an earlier CRC error
        // must still precede a later DEFLATE/wrapper error, and vice versa.
        // The input and all metadata remain disjoint from the output arena.
        jsonLength = wasm.inflate_and_join_term_banks(
            inputPtr,
            compressedBytes,
            inputOffsetsPtr,
            compressedLengthsPtr,
            uncompressedLengthsPtr,
            compressionMethodsPtr,
            signaturesPtr,
            sources.length,
            outputPtr,
            outputCapacity,
            bankSpansPtr,
            0,
        );
    }
    const inflateMs = Math.max(0, safePerformance.now() - startedAt);
    if (jsonLength < 0) {
        const messages = new Map([
            [-1, 'metadata or output bounds are invalid'],
            [-2, 'raw DEFLATE decoding failed'],
            [-3, 'inflated size does not match ZIP metadata'],
            [-4, 'inflated bytes do not match the ZIP CRC32'],
            [-5, 'inflated term bank is not a JSON array'],
            [-6, 'raw DEFLATE payload has trailing bytes'],
        ]);
        // Array recognition is parser admission, not archive integrity: a
        // BOM-prefixed document can still be read by the decoded fallback.
        const ErrorClass = [-2, -3, -4, -6].includes(jsonLength) ? DictionarySourceIntegrityError : Error;
        throw new ErrorClass(`Compressed term-bank source failed validation: ${messages.get(jsonLength) ?? `code ${jsonLength}`}`);
    }
    if (jsonLength < 2 || jsonLength > outputCapacity) {
        throw new Error('Compressed term-bank source returned an invalid JSON length');
    }
    // Inflation and its failure-order retry are finished. The bump allocator
    // does not clear reserved bytes; retain the exact live prefix synchronously
    // and let parsing overwrite only the now-unused input and descriptors.
    wasm.wasm_reset_heap();
    if (wasm.wasm_alloc(inputPtr - outputPtr) !== outputPtr) {
        throw new Error('Inflated term-bank source reservation moved unexpectedly');
    }
    return {
        wasm,
        jsonPtr: outputPtr,
        jsonLength,
        sourceCount: sources.length,
        bankSpansPtr,
        bankSpanCount: bankSpansPtr === 0 ? 0 : sources.length,
        crcSignaturesPtr: deferCrc ? signaturesPtr : 0,
        crcStatsPtr,
        inflateMs,
        compressedBytes,
        uncompressedBytes,
    };
}

/** @returns {Promise<void>} */
export async function initializeTermBankWasmParser() {
    await getWasm();
}

/**
 * @returns {typeof lastTermBankWasmParseProfile}
 */
export function consumeLastTermBankWasmParseProfile() {
    const value = lastTermBankWasmParseProfile;
    lastTermBankWasmParseProfile = null;
    return value;
}

/** @returns {string|null} */
export function consumeLastParallelParserSkipReason() {
    const value = lastParallelParserSkipReason;
    lastParallelParserSkipReason = null;
    return value;
}

/**
 * @param {Uint32Array} rowToUniqueIndex
 * @param {number} uniqueCount
 * @param {{metas: Uint32Array, rows: number[]}|null} media
 * @returns {Uint32Array}
 * @throws {Error} If the native dedupe projection is incomplete or unordered.
 */
function buildContentUniqueRowIndexes(rowToUniqueIndex, uniqueCount, media) {
    const uniqueRowIndexes = new Uint32Array(uniqueCount);
    const rowCount = rowToUniqueIndex.length;
    let nextUniqueIndex = 0;
    if (media === null) {
        for (let rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
            const uniqueIndex = rowToUniqueIndex[rowIndex];
            if (uniqueIndex === nextUniqueIndex && uniqueIndex < uniqueCount) {
                uniqueRowIndexes[nextUniqueIndex++] = rowIndex;
            } else if (uniqueIndex >= nextUniqueIndex) {
                if (uniqueIndex >= uniqueCount) {
                    throw new RangeError(`Native term content unique index is invalid at row ${rowIndex}`);
                }
                throw new Error(`Native term content unique index ${uniqueIndex} is out of order`);
            }
        }
    } else {
        const seenMediaContent = new Uint8Array(uniqueCount);
        const mediaMetas = media.metas;
        const mediaRows = media.rows;
        for (let rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
            const uniqueIndex = rowToUniqueIndex[rowIndex];
            if (uniqueIndex === nextUniqueIndex && uniqueIndex < uniqueCount) {
                uniqueRowIndexes[nextUniqueIndex++] = rowIndex;
            } else if (uniqueIndex >= nextUniqueIndex) {
                if (uniqueIndex >= uniqueCount) {
                    throw new RangeError(`Native term content unique index is invalid at row ${rowIndex}`);
                }
                throw new Error(`Native term content unique index ${uniqueIndex} is out of order`);
            }
            if (seenMediaContent[uniqueIndex] === 0 && mediaMetas[rowIndex * META_U32_FIELDS + 14] !== 0) {
                // The first raw hint can appear after an equivalent canonical row.
                seenMediaContent[uniqueIndex] = 1;
                mediaRows.push(rowIndex);
            }
        }
    }
    if (nextUniqueIndex !== uniqueCount) {
        throw new Error(`Native term content unique rows are incomplete: ${nextUniqueIndex}/${uniqueCount}`);
    }
    return uniqueRowIndexes;
}

/**
 * @param {Uint8Array} bytes
 * @returns {{start: number, end: number}|null}
 */
function getJsonArrayContentSpan(bytes) {
    let start = 0;
    let end = bytes.byteLength;
    while (start < end && isJsonWhitespace(bytes[start])) { ++start; }
    while (end > start && isJsonWhitespace(bytes[end - 1])) { --end; }
    if (start >= end || bytes[start] !== U8_ARRAY_OPEN || bytes[end - 1] !== U8_ARRAY_CLOSE) { return null; }
    ++start;
    --end;
    while (start < end && isJsonWhitespace(bytes[start])) { ++start; }
    while (end > start && isJsonWhitespace(bytes[end - 1])) { --end; }
    return {start, end};
}

/**
 * @param {number} value
 * @returns {boolean}
 */
function isJsonWhitespace(value) {
    return value === 0x20 || value === 0x0a || value === 0x0d || value === 0x09;
}

/**
 * TextDecoder does not accept SharedArrayBuffer-backed views in browsers.
 * Parser memory stays stable during these synchronous projections. Copy only
 * the requested token, never the entire shared heap or source bank.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function decodeParserText(bytes) {
    return textDecoder.decode(bytes.buffer instanceof ArrayBuffer ? bytes : Uint8Array.from(bytes));
}

/**
 * @param {Uint8Array} source
 * @param {number} start
 * @param {number} length
 * @returns {string}
 */
function decodeJsonStringToken(source, start, length) {
    if (length < 2 || source[start] !== U8_QUOTE || source[start + length - 1] !== U8_QUOTE) {
        return '';
    }
    if (length === 2) {
        return '';
    }
    const valueStart = start + 1;
    const valueEnd = start + length - 1;
    const innerLength = valueEnd - valueStart;
    if (innerLength <= 64) {
        let ascii = true;
        for (let i = valueStart; i < valueEnd; ++i) {
            const b = source[i];
            if (b >= 0x80 || b === U8_BACKSLASH) {
                ascii = false;
                break;
            }
        }
        if (ascii) {
            let text = '';
            for (let i = valueStart; i < valueEnd; ++i) {
                text += String.fromCharCode(source[i]);
            }
            return text;
        }
    }
    const valueBytes = source.subarray(valueStart, valueEnd);
    if (!valueBytes.includes(U8_BACKSLASH)) {
        return decodeParserText(valueBytes);
    }
    const quoted = decodeParserText(source.subarray(start, start + length));
    return /** @type {string} */ (parseJson(quoted));
}

/**
 * @param {Uint8Array} source
 * @param {number} start
 * @param {number} length
 * @returns {Uint8Array|null}
 */
function getUnescapedJsonStringTokenBytes(source, start, length) {
    if (length < 2 || source[start] !== U8_QUOTE || source[start + length - 1] !== U8_QUOTE) {
        return null;
    }
    if (length === 2) {
        return EMPTY_UINT8_ARRAY;
    }
    const valueStart = start + 1;
    const valueEnd = start + length - 1;
    const valueBytes = source.subarray(valueStart, valueEnd);
    return isValidUnescapedUtf8(valueBytes) ? valueBytes : null;
}

/**
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
function isValidUnescapedUtf8(bytes) {
    for (let i = 0; i < bytes.length;) {
        const first = /** @type {number} */ (bytes[i]);
        ++i;
        if (first === U8_BACKSLASH) { return false; }
        if (first < 0x80) { continue; }
        let width;
        switch (true) {
            case first >= 0xc2 && first <= 0xdf:
                width = 2;
                break;
            case first >= 0xe0 && first <= 0xef:
                width = 3;
                break;
            case first >= 0xf0 && first <= 0xf4:
                width = 4;
                break;
            default:
                return false;
        }
        if (width - 1 > bytes.length - i) { return false; }
        const second = /** @type {number} */ (bytes[i]);
        if (
            (first === 0xe0 && second < 0xa0) ||
            (first === 0xed && second > 0x9f) ||
            (first === 0xf0 && second < 0x90) ||
            (first === 0xf4 && second > 0x8f)
        ) { return false; }
        for (let j = 0; j < width - 1; ++j) {
            if (((/** @type {number} */ (bytes[i + j])) & 0xc0) !== 0x80) { return false; }
        }
        i += width - 1;
    }
    return true;
}

/**
 * @param {Uint8Array} source
 * @param {number} start
 * @param {number} length
 * @returns {string|null}
 */
function decodeNullableJsonStringToken(source, start, length) {
    if (length === 4 && source[start] === U8_N && source[start + 1] === U8_U && source[start + 2] === U8_L && source[start + 3] === U8_L) {
        return null;
    }
    return decodeJsonStringToken(source, start, length);
}

/**
 * @param {Uint8Array} source
 * @param {number} start
 * @param {number} length
 * @returns {boolean}
 */
function isEmptyJsonStringToken(source, start, length) {
    return length === 2 && source[start] === U8_QUOTE && source[start + 1] === U8_QUOTE;
}

/**
 * @param {Uint8Array} source
 * @param {number} start
 * @param {number} length
 * @returns {string}
 */
function decodeRawToken(source, start, length) {
    if (length <= 0) { return ''; }
    return decodeParserText(source.subarray(start, start + length));
}

/**
 * @param {Uint8Array} source
 * @param {number} start
 * @returns {number}
 * @throws {RangeError} If the validated JSON number is not finite.
 */
function decodeJsonNumberToken(source, start) {
    let end = start;
    while (end < source.length) {
        const value = source[end];
        if (value === U8_COMMA || value === 0x5d || value === 0x7d || isJsonWhitespace(value)) { break; }
        ++end;
    }
    const negative = source[start] === 0x2d;
    const digitsStart = negative ? start + 1 : start;
    // Every step of a <=15-digit integer conversion is exact. Keep longer
    // tokens on Number's existing path, including fractions and exponents.
    if (end > digitsStart && end - digitsStart <= 15) {
        let integer = 0;
        let i = digitsStart;
        for (; i < end; ++i) {
            const digit = source[i] - 0x30;
            if (digit < 0 || digit > 9) { break; }
            integer = integer * 10 + digit;
        }
        if (i === end) { return negative ? -integer : integer; }
    }
    const value = Number(decodeParserText(source.subarray(start, end)));
    if (!Number.isFinite(value)) {
        throw new RangeError('Term-bank number must be finite');
    }
    return value;
}

/**
 * @param {Uint8Array} source
 * @param {number} start
 * @returns {number}
 * @throws {RangeError} If the sequence is not a safe integer.
 */
function decodeJsonSequenceToken(source, start) {
    const value = decodeJsonNumberToken(source, start);
    if (!Number.isSafeInteger(value)) {
        throw new RangeError('Term-bank sequence must be a safe integer');
    }
    return value;
}

/**
 * @param {Uint8Array} source
 * @param {number} startA
 * @param {number} lengthA
 * @param {number} startB
 * @param {number} lengthB
 * @returns {boolean}
 */
function tokenBytesEqual(source, startA, lengthA, startB, lengthB) {
    if (lengthA !== lengthB) { return false; }
    for (let i = 0; i < lengthA; ++i) {
        if (source[startA + i] !== source[startB + i]) {
            return false;
        }
    }
    return true;
}

/**
 * Size the fused row tables for compact format-3 banks with short linked
 * glossaries. Samples affect allocation only. The native parser still validates
 * every row and a missed estimate still takes its normal fallback.
 * @param {PreloadedTermBankSource|null} source
 * @param {number} [defaultCapacity]
 * @returns {number} Zero when the group keeps its ordinary allocation policy.
 */
export function estimateDenseFormBankRows(source, defaultCapacity = Math.min(
    MAX_META_ROW_CAPACITY,
    Math.max(8192, (source?.sourceCount ?? 1) * INITIAL_META_ROWS_PER_SOURCE),
)) {
    const bankSpanCount = source?.bankSpanCount ?? 0;
    const bankSpansPtr = source?.bankSpansPtr ?? 0;
    if (
        source === null || bankSpansPtr === 0 ||
        bankSpanCount < 2 || bankSpanCount > 4
    ) { return 0; }
    const {wasm, jsonPtr, jsonLength} = source;
    const spans = new Uint32Array(wasm.memory.buffer, bankSpansPtr, bankSpanCount * 2);
    const windowSize = 4096;
    let rows = 0;
    for (let i = 0; i < spans.length; i += 2) {
        const offset = spans[i];
        const length = spans[i + 1];
        if (length < 3 * windowSize || length > 4 * 1024 * 1024 || length > jsonLength - offset) { return 0; }
        const bytes = new Uint8Array(wasm.memory.buffer, jsonPtr + offset, length);
        let formPrefix = false;
        // Keep the probe bounded: the compact form score/glossary prefix must
        // appear near the start of each bank before any wider sampling.
        for (let n = 0; n <= 123; ++n) {
            if (bytes[n] === U8_COMMA && bytes[n + 1] === 0x30 && bytes[n + 2] === U8_COMMA &&
            bytes[n + 3] === U8_ARRAY_OPEN && bytes[n + 4] === U8_ARRAY_OPEN) {
                formPrefix = true;
                break;
            }
        }
        if (!formPrefix) { return 0; }
        let endings = 0;
        for (const begin of [0, Math.floor((length - windowSize) / 2), length - windowSize]) {
            const window = bytes.subarray(begin, begin + windowSize);
            let count = 0;
            // The empty final term field and row separator are a cheap density
            // signal; the native parser still validates every row.
            for (let j = window.indexOf(U8_ARRAY_CLOSE, 3); j >= 3 && j + 3 < window.length;
                j = window.indexOf(U8_ARRAY_CLOSE, j + 1)) {
                if (window[j - 3] === U8_COMMA && window[j - 2] === U8_QUOTE && window[j - 1] === U8_QUOTE &&
                window[j + 1] === U8_COMMA && window[j + 2] === U8_ARRAY_OPEN && window[j + 3] === U8_QUOTE) {
                    ++count;
                }
            }
            if (count < 16) { return 0; }
            endings += count;
        }
        rows += Math.min(32768, Math.ceil(length * endings * 1.25 / (3 * windowSize)) + 1);
    }
    return rows >= 1.25 * defaultCapacity && rows <= 96 * 1024 ? rows : 0;
}

/**
 * Use the sparse structured bank shape only as an allocation hint. Larger
 * banks retain the normal capacity because the same marker occurs in dense
 * banks. An underestimated group takes the existing uncapped-by-estimate
 * fallback.
 * @param {PreloadedTermBankSource|null} source
 * @param {number} defaultCapacity
 * @param {boolean} [largePlainBalancedBlocks=false]
 * @returns {number}
 */
function estimateFusedTermBankMetaCapacity(source, defaultCapacity, largePlainBalancedBlocks = false) {
    const bankSpanCount = source?.bankSpanCount ?? 0;
    if (source === null) { return defaultCapacity; }
    const {wasm, bankSpansPtr, jsonPtr, jsonLength} = source;
    if (source.sourceCount === 1 && jsonLength >= 256 * 1024) {
        const windowSize = Math.min(16384, Math.floor(jsonLength / 5));
        const span = jsonLength - windowSize;
        const offsets = [0, Math.floor(span / 4), Math.floor(span / 2), Math.floor((span * 3) / 4), span];
        let matches = 0;
        for (const begin of offsets) {
            const window = new Uint8Array(wasm.memory.buffer, jsonPtr + begin, windowSize);
            for (let j = window.indexOf(U8_ARRAY_CLOSE); j >= 0 && j + 4 < windowSize; j = window.indexOf(U8_ARRAY_CLOSE, j + 1)) {
                if (window[j + 1] !== U8_COMMA) { continue; }
                let k = j + 2;
                const c = window[k];
                if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) { ++k; }
                if (k + 1 < windowSize && window[k] === U8_ARRAY_OPEN && window[k + 1] === U8_QUOTE) {
                    ++matches;
                }
            }
        }
        if (matches >= 3) {
            const estimated = Math.ceil((jsonLength * matches * 1.45) / (offsets.length * windowSize)) + 1024;
            if (estimated > defaultCapacity * 1.3) {
                return Math.min(65534, MAX_META_ROW_CAPACITY, estimated);
            }
        }
        return defaultCapacity;
    }
    if (largePlainBalancedBlocks && source.sourceCount >= 2 && source.sourceCount <= 4 && bankSpanCount === source.sourceCount && bankSpansPtr !== 0) {
        const spans = new Uint32Array(wasm.memory.buffer, bankSpansPtr, bankSpanCount * 2);
        let estimated = 0;
        for (let i = 0; i < spans.length; i += 2) {
            const spanOffset = spans[i];
            const spanLength = spans[i + 1];
            if (spanLength < 256 * 1024 || spanLength > jsonLength - spanOffset) {
                estimated += INITIAL_META_ROWS_PER_SOURCE;
                continue;
            }
            const windowSize = Math.min(16384, Math.floor(spanLength / 5));
            const span = spanLength - windowSize;
            const offsets = [0, Math.floor(span / 4), Math.floor(span / 2), Math.floor((span * 3) / 4), span];
            let matches = 0;
            for (const begin of offsets) {
                const window = new Uint8Array(wasm.memory.buffer, jsonPtr + spanOffset + begin, windowSize);
                for (let j = window.indexOf(U8_ARRAY_CLOSE); j >= 0 && j + 4 < windowSize; j = window.indexOf(U8_ARRAY_CLOSE, j + 1)) {
                    if (window[j + 1] !== U8_COMMA) { continue; }
                    let k = j + 2;
                    const c = window[k];
                    if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) { ++k; }
                    if (k + 1 < windowSize && window[k] === U8_ARRAY_OPEN && window[k + 1] === U8_QUOTE) {
                        ++matches;
                    }
                }
            }
            estimated += matches >= 3 ?
                Math.min(65534, Math.ceil((spanLength * matches * 1.45) / (offsets.length * windowSize)) + 1024) :
                INITIAL_META_ROWS_PER_SOURCE;
        }
        if (estimated > defaultCapacity * 1.15) {
            return Math.min(96 * 1024, MAX_META_ROW_CAPACITY, estimated);
        }
    }
    if (bankSpanCount < 4) { return defaultCapacity; }
    const capacity = Math.max(8192, bankSpanCount * SPARSE_STRUCTURED_BANK_ROWS_PER_SOURCE);
    if (capacity >= defaultCapacity) { return defaultCapacity; }
    const spans = new Uint32Array(wasm.memory.buffer, bankSpansPtr, bankSpanCount * 2);
    const marker = SPACED_STRUCTURED_GLOSSARY_MARKER;
    for (let i = 0; i < spans.length; i += 2) {
        const bankBytes = spans[i + 1];
        if (
            bankBytes < SPARSE_STRUCTURED_BANK_MIN_BYTES ||
            bankBytes > SPARSE_STRUCTURED_BANK_MAX_BYTES ||
            bankBytes > jsonLength - spans[i]
        ) {
            return defaultCapacity;
        }
        const sample = new Uint8Array(wasm.memory.buffer, jsonPtr + spans[i], SPARSE_STRUCTURED_BANK_SAMPLE_BYTES);
        let match = false;
        for (let start = sample.indexOf(U8_QUOTE); start >= 0 && start <= sample.length - marker.length;
            start = sample.indexOf(U8_QUOTE, start + 1)) {
            let length = 1;
            while (length < marker.length && sample[start + length] === marker[length]) { ++length; }
            if (length === marker.length) {
                match = true;
                break;
            }
        }
        if (!match) { return defaultCapacity; }
    }
    return capacity;
}

/**
 * @param {Uint8Array|Uint8Array[]} contentBytes
 * @param {boolean} includeContentMetadata
 * @param {number} initialContentBytesPerRow
 * @param {boolean} mediaHintFastScan
 * @param {boolean} computeContentHashes
 * @param {boolean} emitTokenBinaryContent
 * @param {boolean} deduplicateContent
 * @param {boolean} [allowFusedParse]
 * @param {PreloadedTermBankSource|null} [preloadedSource]
 * @param {import('dictionary-importer').ImportExperiments} [experiments]
 * @param {boolean} [validateGlossaryTypes]
 * @param {boolean} [skipUniqueSignatures]
 * @param {boolean} [largePlainBalancedBlocks]
 * @returns {Promise<ParsedTermBankWasmBuffers>}
 * @throws {Error}
 */
async function parseTermBankWasmBuffers(contentBytes, includeContentMetadata, initialContentBytesPerRow, mediaHintFastScan, computeContentHashes, emitTokenBinaryContent, deduplicateContent, allowFusedParse = true, preloadedSource = null, experiments = {}, validateGlossaryTypes = false, skipUniqueSignatures = false, largePlainBalancedBlocks = false) {
    try {
        return await parseTermBankWasmBuffersUnchecked(contentBytes, includeContentMetadata, initialContentBytesPerRow, mediaHintFastScan, computeContentHashes, emitTokenBinaryContent, deduplicateContent, allowFusedParse, preloadedSource, experiments, validateGlossaryTypes, skipUniqueSignatures, largePlainBalancedBlocks);
    } finally {
        // Allocation errors, native traps, and every early return still settle
        // the original source CRC before an importer can select its fallback.
        verifyTermBankSourceCrc(preloadedSource);
    }
}

/**
 * @param {Uint8Array|Uint8Array[]} contentBytes
 * @param {boolean} includeContentMetadata
 * @param {number} initialContentBytesPerRow
 * @param {boolean} mediaHintFastScan
 * @param {boolean} computeContentHashes
 * @param {boolean} emitTokenBinaryContent
 * @param {boolean} deduplicateContent
 * @param {boolean} [allowFusedParse]
 * @param {PreloadedTermBankSource|null} [preloadedSource]
 * @param {import('dictionary-importer').ImportExperiments} [experiments]
 * @param {boolean} [validateGlossaryTypes]
 * @param {boolean} [skipUniqueSignatures]
 * @param {boolean} [largePlainBalancedBlocks]
 * @returns {Promise<ParsedTermBankWasmBuffers>}
 * @throws {Error}
 */
async function parseTermBankWasmBuffersUnchecked(contentBytes, includeContentMetadata, initialContentBytesPerRow, mediaHintFastScan, computeContentHashes, emitTokenBinaryContent, deduplicateContent, allowFusedParse = true, preloadedSource = null, experiments = {}, validateGlossaryTypes = false, skipUniqueSignatures = false, largePlainBalancedBlocks = false) {
    const sourceArrays = Array.isArray(contentBytes) ? contentBytes : [contentBytes];
    // Every multi-bank route must retain source boundaries until the native
    // term-bank cursor has validated each source as a complete JSON array.
    const sourceCount = preloadedSource?.sourceCount ?? sourceArrays.length;
    const useBankSpans = sourceCount > 1 || experiments.experimentalTermBankSpans === true || (preloadedSource?.bankSpanCount ?? 0) > 0;
    if (preloadedSource !== null && sourceCount > 1 && preloadedSource.bankSpanCount !== sourceCount) {
        throw new Error('Preloaded multi-bank source is missing independent bank spans');
    }
    let jsonLength = preloadedSource?.jsonLength ?? 0;
    if (preloadedSource === null) {
        for (const bytes of sourceArrays) {
            if (sourceArrays.length > 1 && getJsonArrayContentSpan(bytes) === null) {
                throw new Error('Expected a JSON array in term-bank source fragment');
            }
            jsonLength += bytes.byteLength;
        }
    }
    if (!Number.isSafeInteger(jsonLength) || jsonLength > MAX_WASM32_BUFFER_BYTES) {
        throw new TermBankWasmResourceError('Term-bank source exceeds the 32-bit WASM parser limit');
    }
    if (jsonLength === 0) {
        return {
            wasm: null,
            jsonPtr: 0,
            jsonLength: 0,
            metasPtr: 0,
            contentMetasPtr: 0,
            contentUniqueIndexesPtr: 0,
            heap: new Uint8Array(0),
            source: new Uint8Array(0),
            metas: new Uint32Array(0),
            contentMetas: new Uint32Array(0),
            contentOutPtr: 0,
            contentUniqueIndexes: new Uint32Array(0),
            contentUniqueCount: 0,
            rowCount: 0,
            metaCapacity: 0,
            encodedContentBytes: 0,
            contentCapacity: 0,
            initialContentBytesPerRow: 0,
            allocationMs: 0,
            copyJsonMs: 0,
            parseBankMs: 0,
            encodeContentMs: 0,
            recentContentDedupHitCount: 0,
        };
    }
    const wasm = await getWasm();
    if (preloadedSource !== null && preloadedSource.wasm !== wasm) {
        throw new Error('Preloaded term-bank source belongs to another parser instance');
    }
    if (preloadedSource === null) { wasm.wasm_reset_heap(); }
    let allocationMs = 0;
    let copyJsonMs = 0;
    let parseBankMs = 0;
    let encodeContentMs = 0;
    let tStart = Date.now();
    const jsonPtr = preloadedSource?.jsonPtr ?? wasm.wasm_alloc(jsonLength);
    const bankSpanCount = preloadedSource?.bankSpanCount ?? (useBankSpans ? sourceArrays.length : 0);
    const bankSpansPtr = preloadedSource?.bankSpansPtr ?? (
        bankSpanCount > 0 ? allocateWasmBuffer(wasm, bankSpanCount * 8, 'term-bank spans') : 0
    );
    if (preloadedSource === null) {
        allocationMs += Math.max(0, Date.now() - tStart);
        if (jsonPtr === 0) {
            throw new TermBankWasmResourceError('Failed to allocate wasm json buffer');
        }
        tStart = Date.now();
        const inputHeap = new Uint8Array(wasm.memory.buffer);
        if (bankSpanCount > 0) {
            const spans = new Uint32Array(wasm.memory.buffer, bankSpansPtr, bankSpanCount * 2);
            let offset = 0;
            for (let i = 0; i < sourceArrays.length; ++i) {
                const bytes = sourceArrays[i];
                spans[i * 2] = offset;
                spans[i * 2 + 1] = bytes.byteLength;
                inputHeap.set(bytes, jsonPtr + offset);
                offset += bytes.byteLength;
            }
        } else if (sourceArrays.length === 1) {
            inputHeap.set(sourceArrays[0], jsonPtr);
        }
        copyJsonMs += Math.max(0, Date.now() - tStart);
    }

    const initialMetaCapacity = Math.min(
        MAX_META_ROW_CAPACITY,
        Math.max(8192, sourceCount * INITIAL_META_ROWS_PER_SOURCE),
    );
    const useFusedParse = (
        allowFusedParse &&
        experiments.experimentalSkipFusedParse !== true &&
        ((preloadedSource?.sourceCount ?? sourceArrays.length) > 1 || experiments.experimentalFusedSingleBank === true) &&
        includeContentMetadata &&
        computeContentHashes &&
        emitTokenBinaryContent &&
        deduplicateContent
    );
    if (useFusedParse) {
        tStart = Date.now();
        const denseFormRows = typeof preloadedSource?.denseFormMetaCapacity !== 'undefined' ?
            preloadedSource.denseFormMetaCapacity :
            0;
        const fusedMetaCapacity = denseFormRows || estimateFusedTermBankMetaCapacity(preloadedSource, initialMetaCapacity, largePlainBalancedBlocks);
        const outPtr = wasm.wasm_alloc(fusedMetaCapacity * META_U32_FIELDS * 4);
        const contentMetaPtr = wasm.wasm_alloc(fusedMetaCapacity * CONTENT_META_U32_FIELDS * 4);
        let contentHashTableSize = 1;
        while (contentHashTableSize < fusedMetaCapacity * 2) { contentHashTableSize *= 2; }
        const contentHashTablePtr = wasm.wasm_alloc(contentHashTableSize * 4);
        const rawContentHashTablePtr = experiments.experimentalGlobalExactContentReuse ?
            wasm.wasm_alloc(contentHashTableSize * 4) :
            0;
        const rawContentHashesPtr = experiments.experimentalGlobalExactContentReuse ?
            wasm.wasm_alloc(fusedMetaCapacity * 4) :
            0;
        const glossaryWitnessesPtr = preloadedSource?.crcSignaturesPtr ?
            allocateWasmBuffer(wasm, fusedMetaCapacity * 4, 'glossary CRC witnesses') :
0;
        const sourceCrcResultsPtr = glossaryWitnessesPtr !== 0 ?
            allocateWasmBuffer(wasm, bankSpanCount * 12, 'source bank CRC results') :
            0;
        const contentUniqueIndexesPtr = wasm.wasm_alloc(fusedMetaCapacity * 4);
        const contentUniqueRowIndexesPtr = wasm.wasm_alloc(fusedMetaCapacity * 4);
        const contentUniqueCountPtr = wasm.wasm_alloc(4);
        const contentUniqueSignaturesPtr = wasm.wasm_alloc(fusedMetaCapacity * CONTENT_SIGNATURE_U32_FIELDS * 4);
        const rowCountPtr = wasm.wasm_alloc(4);
        const stringsCapacity = Math.max(1024 * 1024, Math.min(jsonLength, fusedMetaCapacity * 64));
        const stringsPtr = wasm.wasm_alloc(stringsCapacity);
        const stringLengthsPtr = wasm.wasm_alloc(fusedMetaCapacity * 2 * 2);
        const stringOffsetsPtr = wasm.wasm_alloc(fusedMetaCapacity * 2 * 4);
        const stringHashesPtr = wasm.wasm_alloc(fusedMetaCapacity * 2 * 4);
        const expressionIndexesPtr = wasm.wasm_alloc(fusedMetaCapacity * 4);
        const readingIndexesPtr = wasm.wasm_alloc(fusedMetaCapacity * 4);
        let stringHashTableSize = 4096;
        while (stringHashTableSize < fusedMetaCapacity * 2) { stringHashTableSize *= 2; }
        const stringHashTablePtr = wasm.wasm_alloc(stringHashTableSize * 4);
        const stringUniqueCountPtr = wasm.wasm_alloc(4);
        const stringBytesCountPtr = wasm.wasm_alloc(4);
        const readingEqualsPtr = wasm.wasm_alloc(fusedMetaCapacity);
        const scoresPtr = wasm.wasm_alloc(fusedMetaCapacity * 4);
        const sequencesPtr = wasm.wasm_alloc(fusedMetaCapacity * 4);
        const recentContentHitsPtr = wasm.wasm_alloc(4);
        const mediaHintPresentPtr = wasm.wasm_alloc(4);
        const normalizedInitialContentBytesPerRow = Number.isFinite(initialContentBytesPerRow) ? Math.max(16, Math.min(512, Math.trunc(initialContentBytesPerRow))) : 48;
        const contentOutCapacity = Math.min(
            0x7fffffff,
            Math.max(
                1024 * 1024,
                fusedMetaCapacity * Math.max(192, normalizedInitialContentBytesPerRow),
                Math.min(jsonLength, 24 * 1024 * 1024),
            ),
        );
        // Content remains the final bump allocation so native growth can extend
        // it in place. Escaped keys use unused interner storage, not new scratch.
        const experimentMask = getTermBankExperimentMask({
            ...experiments,
            experimentalNativeEscapedKeys: (
                experiments.experimentalNativeEscapedKeys === true ||
                denseFormRows > 0 ||
                (experiments.experimentalFusedSingleBank === true && preloadedSource !== null)
            ),
            // Native fused parsing uses this bit to admit the span cursor. For
            // multi-bank imports the cursor is a correctness invariant.
            experimentalTermBankSpans: experiments.experimentalTermBankSpans || bankSpanCount > 0,
        });
        const experimentStatsPtr = experimentMask !== 0 ? allocateWasmBuffer(wasm, 20, 'experiment stats') : 0;
        const contentOutPtr = wasm.wasm_alloc(contentOutCapacity);
        allocationMs += Math.max(0, Date.now() - tStart);
        if (
            outPtr === 0 || contentMetaPtr === 0 || contentHashTablePtr === 0 ||
            (experiments.experimentalGlobalExactContentReuse && (rawContentHashTablePtr === 0 || rawContentHashesPtr === 0)) ||
            contentUniqueIndexesPtr === 0 || contentUniqueRowIndexesPtr === 0 || contentUniqueCountPtr === 0 || contentUniqueSignaturesPtr === 0 ||
            rowCountPtr === 0 || stringsPtr === 0 || stringLengthsPtr === 0 ||
            stringOffsetsPtr === 0 || stringHashesPtr === 0 || expressionIndexesPtr === 0 ||
            readingIndexesPtr === 0 || stringHashTablePtr === 0 || stringUniqueCountPtr === 0 ||
            stringBytesCountPtr === 0 || readingEqualsPtr === 0 || scoresPtr === 0 ||
            sequencesPtr === 0 || recentContentHitsPtr === 0 || mediaHintPresentPtr === 0 || contentOutPtr === 0
        ) {
            throw new TermBankWasmResourceError('Failed to allocate fused term-bank parser buffers');
        }
        const zeroWasmUint32Range = (/** @type {number} */ ptr, /** @type {number} */ count) => {
            if (typeof wasm.wasm_zero === 'function' && wasm.wasm_zero(ptr, count * 4) === 1) {
                return;
            }
            new Uint32Array(wasm.memory.buffer, ptr, count).fill(0);
        };
        zeroWasmUint32Range(contentHashTablePtr, contentHashTableSize);
        if (rawContentHashTablePtr !== 0) {
            zeroWasmUint32Range(rawContentHashTablePtr, contentHashTableSize);
        }
        zeroWasmUint32Range(stringHashTablePtr, stringHashTableSize);
        new Uint32Array(wasm.memory.buffer, contentUniqueCountPtr, 1)[0] = 0;
        new Uint32Array(wasm.memory.buffer, rowCountPtr, 1)[0] = 0;
        new Uint32Array(wasm.memory.buffer, stringUniqueCountPtr, 1)[0] = 0;
        new Uint32Array(wasm.memory.buffer, stringBytesCountPtr, 1)[0] = 0;
        new Uint32Array(wasm.memory.buffer, recentContentHitsPtr, 1)[0] = 0;
        // Older WASM ignores the optional output argument or omits bit 4.
        // Initialize present=1 and lateDuplicate=1 until native code proves otherwise.
        new Uint32Array(wasm.memory.buffer, mediaHintPresentPtr, 1)[0] = 3;
        // Sentinel detects legacy WASM builds that omit the optional arg 42.
        new Uint32Array(wasm.memory.buffer, contentUniqueRowIndexesPtr, 1)[0] = 0xffffffff;
        tStart = Date.now();
        const encodedContentBytes = wasm.parse_and_encode_term_bank_token_binary_dedup(
            jsonPtr,
            jsonLength,
            outPtr,
            fusedMetaCapacity,
            contentOutPtr,
            contentOutCapacity,
            contentMetaPtr,
            contentHashTablePtr,
            contentHashTableSize,
            contentUniqueIndexesPtr,
            contentUniqueCountPtr,
            skipUniqueSignatures ? 0 : contentUniqueSignaturesPtr,
            rowCountPtr,
            stringsPtr,
            stringsCapacity,
            stringLengthsPtr,
            stringOffsetsPtr,
            stringHashesPtr,
            expressionIndexesPtr,
            readingIndexesPtr,
            stringHashTablePtr,
            stringHashTableSize,
            stringUniqueCountPtr,
            stringBytesCountPtr,
            readingEqualsPtr,
            scoresPtr,
            sequencesPtr,
            recentContentHitsPtr,
            mediaHintFastScan ? 1 : 0,
            experimentMask,
            bankSpansPtr,
            bankSpanCount,
            experimentStatsPtr,
            rawContentHashTablePtr,
            rawContentHashTablePtr === 0 ? 0 : contentHashTableSize,
            rawContentHashesPtr,
            validateGlossaryTypes ? 1 : 0,
            glossaryWitnessesPtr,
            mediaHintPresentPtr,
            sourceCrcResultsPtr,
            preloadedSource?.crcSignaturesPtr ?? 0,
            contentUniqueRowIndexesPtr,
        );
        // These parser-owned bytes and columns have no writer, callback, or
        // await between the native producer and its one-shot receipt consumer.
        verifyTermBankSourceCrc(
            preloadedSource,
            encodedContentBytes >= 0 ? outPtr : 0,
            encodedContentBytes >= 0 ? new Uint32Array(wasm.memory.buffer, rowCountPtr, 1)[0] : 0,
            encodedContentBytes >= 0 ? glossaryWitnessesPtr : 0,
            encodedContentBytes >= 0 ? sourceCrcResultsPtr : 0,
        );
        parseBankMs += Math.max(0, Date.now() - tStart);
        const experimentStats = experimentStatsPtr === 0 ?
            [0, 0, 0, 0, 0] :
            new Uint32Array(wasm.memory.buffer, experimentStatsPtr, 5);
        const escapedKeyDecodeCount = experimentStats[0];
        const validatedGlossaryReuseCount = experimentStats[1];
        const globalExactContentReuseCount = experimentStats[2];
        const fastGlossaryNormalizationCount = experimentStats[3];
        const fastGlossaryNormalizationFallbackCount = experimentStats[4];
        if (encodedContentBytes === -4 || encodedContentBytes === -5) {
            // Own bytes and span metadata before the recursive heap reset. The
            // fallback parses each bank independently too; it never lazy-joins
            // potentially malformed banks after an early fused rejection.
            let fallbackContentBytes = contentBytes;
            if (preloadedSource !== null) {
                const owned = Uint8Array.from(new Uint8Array(wasm.memory.buffer, jsonPtr, jsonLength));
                const spans = new Uint32Array(wasm.memory.buffer, bankSpansPtr, bankSpanCount * 2);
                fallbackContentBytes = bankSpanCount === 0 ?
owned :
Array.from({length: bankSpanCount}, (_, i) => owned.subarray(spans[i * 2], spans[i * 2] + spans[i * 2 + 1]));
            }
            const discardedFusedRows = new Uint32Array(wasm.memory.buffer, rowCountPtr, 1)[0];
            const fallback = await parseTermBankWasmBuffers(
                fallbackContentBytes,
                includeContentMetadata,
                initialContentBytesPerRow,
                mediaHintFastScan,
                computeContentHashes,
                emitTokenBinaryContent,
                deduplicateContent,
                false,
                null,
                experiments,
                validateGlossaryTypes,
            );
            fallback.allocationMs += allocationMs;
            fallback.copyJsonMs += copyJsonMs;
            fallback.parseBankMs += parseBankMs;
            fallback.fusedParseAttempts = 1;
            fallback.fusedParseFallbacks = 1;
            fallback.discardedFusedParseMs = parseBankMs;
            fallback.discardedFusedRows = discardedFusedRows;
            fallback.escapedKeyDecodeCount = escapedKeyDecodeCount;
            fallback.validatedGlossaryReuseCount = validatedGlossaryReuseCount;
            fallback.globalExactContentReuseCount = globalExactContentReuseCount;
            fallback.fastGlossaryNormalizationCount = fastGlossaryNormalizationCount;
            fallback.fastGlossaryNormalizationFallbackCount = fastGlossaryNormalizationFallbackCount;
            fallback.bankSpanCount = bankSpanCount;
            return fallback;
        }
        if (encodedContentBytes < 0) {
            if (encodedContentBytes === -2) {
                throw new TermBankWasmResourceError('Failed to grow fused term-content buffer');
            }
            throw new Error(`fused term-bank parser failed with code ${encodedContentBytes}`);
        }
        const rowCount = new Uint32Array(wasm.memory.buffer, rowCountPtr, 1)[0];
        const contentUniqueCount = new Uint32Array(wasm.memory.buffer, contentUniqueCountPtr, 1)[0];
        const hasNativeUniqueRowIndexes = (
            contentUniqueCount > 0 &&
            new Uint32Array(wasm.memory.buffer, contentUniqueRowIndexesPtr, 1)[0] === 0
        );
        const stringUniqueCount = new Uint32Array(wasm.memory.buffer, stringUniqueCountPtr, 1)[0];
        const stringBytesCount = new Uint32Array(wasm.memory.buffer, stringBytesCountPtr, 1)[0];
        const recentContentDedupHitCount = new Uint32Array(wasm.memory.buffer, recentContentHitsPtr, 1)[0];
        const contentCapacity = wasm.wasm_get_last_content_capacity();
        const mediaHintFlags = new Uint32Array(wasm.memory.buffer, mediaHintPresentPtr, 1)[0];
        const heap = new Uint8Array(wasm.memory.buffer);
        return {
            wasm,
            mediaHintPresent: (mediaHintFlags & 1) !== 0,
            mediaHintLateDuplicate: (mediaHintFlags & 4) === 0 || (mediaHintFlags & 2) !== 0,
            bankSpanCount,
            jsonPtr,
            jsonLength,
            metasPtr: outPtr,
            retiredLookupScratch: (experiments.experimentalLookupScratchReuse || experiments.experimentalNativeSegmentedLookup) ?
[
    {pointer: outPtr, byteLength: fusedMetaCapacity * META_U32_FIELDS * 4},
    {pointer: stringHashTablePtr, byteLength: stringHashTableSize * 4},
    {pointer: contentHashTablePtr, byteLength: contentHashTableSize * 4},
    ...(skipUniqueSignatures ? [{pointer: contentUniqueSignaturesPtr, byteLength: fusedMetaCapacity * CONTENT_SIGNATURE_U32_FIELDS * 4}] : []),
] :
void 0,
            contentMetasPtr: contentMetaPtr,
            contentUniqueIndexesPtr,
            contentUniqueRowIndexesPtr: hasNativeUniqueRowIndexes ? contentUniqueRowIndexesPtr : 0,
            contentUniqueSignatures: skipUniqueSignatures ?
                void 0 :
                new Uint32Array(new Uint32Array(
                    wasm.memory.buffer,
                    contentUniqueSignaturesPtr,
                    contentUniqueCount * CONTENT_SIGNATURE_U32_FIELDS,
                )),
            heap,
            source: heap.subarray(jsonPtr, jsonPtr + jsonLength),
            metas: new Uint32Array(wasm.memory.buffer, outPtr, rowCount * META_U32_FIELDS),
            contentMetas: new Uint32Array(wasm.memory.buffer, contentMetaPtr, rowCount * CONTENT_META_U32_FIELDS),
            contentOutPtr,
            contentUniqueIndexes: new Uint32Array(wasm.memory.buffer, contentUniqueIndexesPtr, rowCount),
            contentUniqueCount,
            rowCount,
            metaCapacity: fusedMetaCapacity,
            encodedContentBytes,
            contentCapacity,
            initialContentBytesPerRow: normalizedInitialContentBytesPerRow,
            allocationMs,
            copyJsonMs,
            parseBankMs,
            encodeContentMs,
            recentContentDedupHitCount,
            fusedParseAttempts: 1,
            escapedKeyDecodeCount,
            validatedGlossaryReuseCount,
            globalExactContentReuseCount,
            fastGlossaryNormalizationCount,
            fastGlossaryNormalizationFallbackCount,
            fusedSingleBankGroups: (preloadedSource?.sourceCount ?? sourceArrays.length) === 1 ? 1 : 0,
            fusedStringPlan: {
                stringLengths: new Uint16Array(wasm.memory.buffer, stringLengthsPtr, stringUniqueCount),
                stringOffsets: new Uint32Array(wasm.memory.buffer, stringOffsetsPtr, stringUniqueCount),
                stringHashes: new Uint32Array(wasm.memory.buffer, stringHashesPtr, stringUniqueCount),
                stringsBuffer: new Uint8Array(wasm.memory.buffer, stringsPtr, stringBytesCount),
                expressionIndexes: new Uint32Array(wasm.memory.buffer, expressionIndexesPtr, rowCount),
                readingIndexes: new Uint32Array(wasm.memory.buffer, readingIndexesPtr, rowCount),
                readingEqualsExpressionList: new Uint8Array(wasm.memory.buffer, readingEqualsPtr, rowCount),
                scoreList: new Int32Array(wasm.memory.buffer, scoresPtr, rowCount),
                sequenceList: new Int32Array(wasm.memory.buffer, sequencesPtr, rowCount),
            },
        };
    }
    verifyTermBankSourceCrc(preloadedSource);
    tStart = Date.now();
    const outPtr = wasm.wasm_alloc(initialMetaCapacity * META_U32_FIELDS * 4);
    allocationMs += Math.max(0, Date.now() - tStart);
    if (outPtr === 0) {
        throw new TermBankWasmResourceError('Failed to allocate wasm term metadata buffer');
    }
    tStart = Date.now();
    const rowCount = mediaHintFastScan ?
        wasm.parse_term_bank_with_media_hints(jsonPtr, jsonLength, outPtr, initialMetaCapacity, bankSpansPtr, bankSpanCount, validateGlossaryTypes ? 1 : 0) :
        wasm.parse_term_bank(jsonPtr, jsonLength, outPtr, initialMetaCapacity, bankSpansPtr, bankSpanCount, validateGlossaryTypes ? 1 : 0);
    parseBankMs += Math.max(0, Date.now() - tStart);
    if (rowCount < 0) {
        if (rowCount === -2) {
            throw new TermBankWasmResourceError('Failed to grow wasm term metadata buffer');
        }
        throw new Error(`term-bank parser failed with code ${rowCount}`);
    }
    const metaCapacity = wasm.wasm_get_last_parse_capacity();
    if (metaCapacity < rowCount) {
        throw new Error('term-bank parser returned an invalid metadata capacity');
    }

    if (!includeContentMetadata) {
        const heap = new Uint8Array(wasm.memory.buffer);
        const metas = new Uint32Array(wasm.memory.buffer, outPtr, rowCount * META_U32_FIELDS);
        const source = heap.subarray(jsonPtr, jsonPtr + jsonLength);
        return {
            wasm,
            bankSpanCount,
            jsonPtr,
            jsonLength,
            metasPtr: outPtr,
            contentMetasPtr: 0,
            contentUniqueIndexesPtr: 0,
            heap,
            source,
            metas,
            contentMetas: new Uint32Array(0),
            contentOutPtr: 0,
            contentUniqueIndexes: new Uint32Array(0),
            contentUniqueCount: 0,
            rowCount,
            metaCapacity,
            encodedContentBytes: 0,
            contentCapacity: 0,
            initialContentBytesPerRow: 0,
            allocationMs,
            copyJsonMs,
            parseBankMs,
            encodeContentMs,
        };
    }

    tStart = Date.now();
    const contentMetaPtr = wasm.wasm_alloc(rowCount * CONTENT_META_U32_FIELDS * 4);
    allocationMs += Math.max(0, Date.now() - tStart);
    if (contentMetaPtr === 0) {
        throw new TermBankWasmResourceError('Failed to allocate wasm content metadata buffer');
    }
    const useInlineContentDedup = deduplicateContent && computeContentHashes && emitTokenBinaryContent && rowCount > 0;
    let contentHashTablePtr = 0;
    let contentHashTableSize = 0;
    let contentUniqueIndexesPtr = 0;
    let contentUniqueCountPtr = 0;
    if (useInlineContentDedup) {
        contentHashTableSize = 1;
        while (contentHashTableSize < rowCount * 2) { contentHashTableSize *= 2; }
        contentHashTablePtr = wasm.wasm_alloc(contentHashTableSize * 4);
        contentUniqueIndexesPtr = wasm.wasm_alloc(rowCount * 4);
        contentUniqueCountPtr = wasm.wasm_alloc(4);
        if (contentHashTablePtr === 0 || contentUniqueIndexesPtr === 0 || contentUniqueCountPtr === 0) {
            throw new TermBankWasmResourceError('Failed to allocate wasm term-content dedupe buffers');
        }
    }
    const normalizedInitialContentBytesPerRow = Number.isFinite(initialContentBytesPerRow) ? Math.max(16, Math.min(512, Math.trunc(initialContentBytesPerRow))) : 48;
    const contentOutCapacity = Math.min(
        0x7fffffff,
        Math.max(1024 * 1024, rowCount * normalizedInitialContentBytesPerRow),
    );
    tStart = Date.now();
    const contentOutPtr = wasm.wasm_alloc(contentOutCapacity);
    allocationMs += Math.max(0, Date.now() - tStart);
    if (contentOutPtr === 0) {
        throw new TermBankWasmResourceError('Failed to allocate wasm content buffer');
    }
    tStart = Date.now();
    const encodedContentBytes = useInlineContentDedup ?
        (() => {
            new Uint32Array(wasm.memory.buffer, contentHashTablePtr, contentHashTableSize).fill(0);
            new Uint32Array(wasm.memory.buffer, contentUniqueCountPtr, 1)[0] = 0;
            return wasm.encode_term_content_token_binary_dedup(
                jsonPtr,
                outPtr,
                rowCount,
                contentOutPtr,
                contentOutCapacity,
                contentMetaPtr,
                contentHashTablePtr,
                contentHashTableSize,
                contentUniqueIndexesPtr,
                contentUniqueCountPtr,
            );
        })() :
        (
            emitTokenBinaryContent ?
                wasm.encode_term_content_token_binary(
                    jsonPtr,
                    outPtr,
                    rowCount,
                    contentOutPtr,
                    contentOutCapacity,
                    contentMetaPtr,
                ) :
                (computeContentHashes ? wasm.encode_term_content : wasm.encode_term_content_no_hash)(
                    jsonPtr,
                    outPtr,
                    rowCount,
                    contentOutPtr,
                    contentOutCapacity,
                    contentMetaPtr,
                )
        );
    encodeContentMs += Math.max(0, Date.now() - tStart);
    if (encodedContentBytes < 0) {
        if (encodedContentBytes === -2) {
            throw new TermBankWasmResourceError('Failed to grow wasm term-content buffer');
        }
        throw new Error(`term-content encoder failed with code ${encodedContentBytes}`);
    }
    const contentCapacity = wasm.wasm_get_last_content_capacity();
    if (contentCapacity < encodedContentBytes) {
        throw new Error('term-content encoder returned an invalid output capacity');
    }
    const contentUniqueCount = useInlineContentDedup ?
        new Uint32Array(wasm.memory.buffer, contentUniqueCountPtr, 1)[0] :
        0;

    const heap = new Uint8Array(wasm.memory.buffer);
    const metas = new Uint32Array(wasm.memory.buffer, outPtr, rowCount * META_U32_FIELDS);
    const source = heap.subarray(jsonPtr, jsonPtr + jsonLength);
    const contentMetas = new Uint32Array(wasm.memory.buffer, contentMetaPtr, rowCount * CONTENT_META_U32_FIELDS);
    const contentUniqueIndexes = contentUniqueIndexesPtr === 0 ?
        new Uint32Array(0) :
        new Uint32Array(wasm.memory.buffer, contentUniqueIndexesPtr, rowCount);
    return {
        wasm,
        bankSpanCount,
        jsonPtr,
        jsonLength,
        metasPtr: outPtr,
        contentMetasPtr: contentMetaPtr,
        contentUniqueIndexesPtr,
        heap,
        source,
        metas,
        contentMetas,
        contentOutPtr,
        contentUniqueIndexes,
        contentUniqueCount,
        rowCount,
        metaCapacity,
        encodedContentBytes,
        contentCapacity,
        initialContentBytesPerRow: normalizedInitialContentBytesPerRow,
        allocationMs,
        copyJsonMs,
        parseBankMs,
        encodeContentMs,
    };
}

/**
 * @param {Awaited<ReturnType<typeof getWasm>>} wasm
 * @param {number} size
 * @param {string} label
 * @returns {number}
 * @throws {Error}
 */
function allocateWasmBuffer(wasm, size, label) {
    // WebAssembly exposes wasm32 addresses as signed i32 results.
    const pointer = wasm.wasm_alloc(Math.max(1, size)) >>> 0;
    if (pointer === 0) {
        throw new TermBankWasmResourceError(`Failed to allocate wasm ${label} buffer`);
    }
    return pointer;
}

/**
 * @param {Awaited<ReturnType<typeof getWasm>>} wasm
 * @param {number} rowCapacity
 * @param {number} stringsCapacity
 * @returns {{rowCapacity: number, stringsCapacity: number, stringsPtr: number, stringLengthsPtr: number, stringOffsetsPtr: number, stringHashesPtr: number, expressionIndexesPtr: number, readingIndexesPtr: number, hashTablePtr: number, hashTableSize: number, uniqueCountPtr: number}}
 * @throws {Error}
 */
function createNativeTermStringPlanScratch(wasm, rowCapacity, stringsCapacity) {
    const maxUniqueCount = rowCapacity * 2;
    let hashTableSize = 1;
    while (hashTableSize < maxUniqueCount * 2) { hashTableSize *= 2; }
    return {
        rowCapacity,
        stringsCapacity: Math.max(1, stringsCapacity),
        stringsPtr: allocateWasmBuffer(wasm, stringsCapacity, 'term string arena'),
        stringLengthsPtr: allocateWasmBuffer(wasm, maxUniqueCount * 2, 'term string length'),
        stringOffsetsPtr: allocateWasmBuffer(wasm, maxUniqueCount * 4, 'term string offset'),
        stringHashesPtr: allocateWasmBuffer(wasm, maxUniqueCount * 4, 'term string hash'),
        expressionIndexesPtr: allocateWasmBuffer(wasm, rowCapacity * 4, 'term expression index'),
        readingIndexesPtr: allocateWasmBuffer(wasm, rowCapacity * 4, 'term reading index'),
        hashTablePtr: allocateWasmBuffer(wasm, hashTableSize * 4, 'term string hash table'),
        hashTableSize,
        uniqueCountPtr: allocateWasmBuffer(wasm, 4, 'term string count'),
    };
}

/**
 * @param {Awaited<ReturnType<typeof getWasm>>} wasm
 * @param {number} jsonPtr
 * @param {number} metasPtr
 * @param {number} rowStart
 * @param {number} rowCount
 * @param {ReturnType<typeof createNativeTermStringPlanScratch>} scratch
 * @returns {(import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan & {stringOffsets: Uint32Array, expressionIndexes: Uint32Array, readingIndexes: Uint32Array})|null}
 * @throws {Error}
 */
function buildNativeTermStringPlan(wasm, jsonPtr, metasPtr, rowStart, rowCount, scratch) {
    if (rowCount > scratch.rowCapacity) {
        throw new Error('Native term string plan row capacity is too small');
    }
    new Uint32Array(wasm.memory.buffer, scratch.hashTablePtr, scratch.hashTableSize).fill(0);
    new Uint32Array(wasm.memory.buffer, scratch.uniqueCountPtr, 1)[0] = 0;
    const stringsLength = wasm.build_term_string_plan(
        jsonPtr,
        metasPtr,
        rowStart,
        rowCount,
        scratch.stringsPtr,
        scratch.stringsCapacity,
        scratch.stringLengthsPtr,
        scratch.stringOffsetsPtr,
        scratch.stringHashesPtr,
        scratch.expressionIndexesPtr,
        scratch.readingIndexesPtr,
        scratch.hashTablePtr,
        scratch.hashTableSize,
        scratch.uniqueCountPtr,
    );
    if (stringsLength === -4) {
        return null;
    }
    if (stringsLength === -5) {
        throw new Error('Term expression or reading exceeds the binary record limit');
    }
    if (stringsLength < 0) {
        throw new Error(`Native term string plan failed with code ${stringsLength}`);
    }
    const uniqueCount = new Uint32Array(wasm.memory.buffer, scratch.uniqueCountPtr, 1)[0];
    return {
        stringLengths: new Uint16Array(wasm.memory.buffer, scratch.stringLengthsPtr, uniqueCount),
        stringHashes: new Uint32Array(wasm.memory.buffer, scratch.stringHashesPtr, uniqueCount),
        stringOffsets: new Uint32Array(wasm.memory.buffer, scratch.stringOffsetsPtr, uniqueCount),
        stringsBuffer: new Uint8Array(wasm.memory.buffer, scratch.stringsPtr, stringsLength),
        expressionIndexes: new Uint32Array(wasm.memory.buffer, scratch.expressionIndexesPtr, rowCount),
        readingIndexes: new Uint32Array(wasm.memory.buffer, scratch.readingIndexesPtr, rowCount),
    };
}

/**
 * @param {number} value
 * @returns {number}
 */
function align4(value) {
    return (value + 3) & ~3;
}

/**
 * @param {number} count
 * @returns {number}
 */
function getLookupHashSlotCount(count) {
    const target = Math.ceil(count / 4);
    let value = 1;
    while (value < target) { value *= 2; }
    return value;
}

/**
 * @param {number} count
 * @returns {number}
 */
function getSequenceInternSlotCount(count) {
    let value = 1;
    while (value < count) { value *= 2; }
    return value;
}

/**
 * @param {number} rowCount
 * @param {number} keyCount
 * @param {number} keyBytesLength
 * @param {boolean} [omitDerived]
 * @returns {number}
 */
function getNativeLookupIndexCapacity(rowCount, keyCount, keyBytesLength, omitDerived = rowCount >= 512) {
    const keySlotCount = getLookupHashSlotCount(keyCount);
    const sequenceSlotCount = getLookupHashSlotCount(rowCount);
    const baseU16Bytes = align4((keyCount + (rowCount * 3)) * 2);
    const baseAndHeaderBytes = 16 + 32 + align4(keyBytesLength) + baseU16Bytes + (rowCount * 4) + 32;
    if (omitDerived) {
        // Reserve a second base-columns slab for raw delta staging while
        // omitting the unused v7 derived section for v9 OMIT_DERIVED chunks.
        let capacity = baseAndHeaderBytes + baseU16Bytes + (rowCount * 4) + 32;
        if (keyBytesLength >= 256 * 1024 && keyCount >= 64) {
            const sortedFcMaxKeys = Math.min(keyCount, Math.floor(keyBytesLength / 10));
            if (sortedFcMaxKeys >= 64) {
                const maxSortedFcBuckets = Math.min(sortedFcMaxKeys, 4096, (2 * Math.floor(keyBytesLength / 65536)) + 8);
                const sortedFcTempBytes = (sortedFcMaxKeys * 8) + align4(sortedFcMaxKeys * 2) + 12;
                const sortedFcBucketTablesBytes = align4((maxSortedFcBuckets + 1) * 2) + ((maxSortedFcBuckets + 1) * 8);
                const sortedFcPayloadBytes = align4(keyBytesLength + (sortedFcMaxKeys * 4));
                const sortedFcFirstKeysHeadroom = align4(Math.min(keyBytesLength, maxSortedFcBuckets * 1024));
                const sortedFcDeltaColsBytes = align4(rowCount * 6) + (rowCount * 4);
                const sortedFcCapacity = 64 + sortedFcBucketTablesBytes + sortedFcPayloadBytes + sortedFcFirstKeysHeadroom + sortedFcDeltaColsBytes + sortedFcTempBytes;
                if (sortedFcCapacity > capacity) { capacity = sortedFcCapacity; }
            }
        }
        return capacity;
    }
    const derivedU16Count =
        keySlotCount + keyCount +
        (keyCount + 1) + rowCount +
        (keyCount + 1) + rowCount +
        sequenceSlotCount + rowCount +
        (rowCount + 1) + rowCount;
    return baseAndHeaderBytes + align4(derivedU16Count * 2);
}

/**
 * Bounds a reusable segment arena without allocating another key-remap table.
 * Summing referenced key lengths can count a key more than once, but cannot
 * undercount the compacted bytes. The whole source arena is an independent
 * upper bound. Keep the native compactor's validation authoritative; this
 * sizing pass neither caches validation nor changes segment boundaries.
 * @param {FusedTermStringPlan} plan
 * @param {number} rowCount
 * @returns {number}
 */
function getNativeSegmentKeyBytesCapacity(plan, rowCount) {
    const sourceBytes = plan.stringsBuffer.byteLength;
    const {stringLengths, expressionIndexes, readingIndexes} = plan;
    let maximum = 0;
    for (let start = 0; start < rowCount; start += MAX_PREPARED_TERM_LOOKUP_INDEX_ROWS) {
        const end = Math.min(rowCount, start + MAX_PREPARED_TERM_LOOKUP_INDEX_ROWS);
        let bytes = 0;
        for (let row = start; row < end; ++row) {
            const expression = expressionIndexes[row];
            const reading = readingIndexes[row];
            // Malformed internal metadata must not produce a smaller arena.
            // The existing native validation will reject it before publication.
            if (typeof expression !== 'number' || typeof reading !== 'number' ||
            expression >= stringLengths.length || reading >= stringLengths.length) {
                return sourceBytes;
            }
            bytes += stringLengths[expression];
            if (reading !== expression) { bytes += stringLengths[reading]; }
            if (bytes >= sourceBytes) { return sourceBytes; }
        }
        maximum = Math.max(maximum, bytes);
    }
    return maximum;
}

/**
 * @param {Awaited<ReturnType<typeof getWasm>>} wasm
 * @param {number} rowCapacity
 * @param {number} keyCapacity
 * @param {number} keyBytesCapacity
 * @param {((size: number, label: string) => number)|null} [allocator=null]
 * @param {{skipReadingEquals?: boolean, skipSequenceValues?: boolean, omitDerived?: boolean}|null} [options=null]
 * @returns {{outputPtr: number, outputCapacity: number, readingEqualsPtr: number, sequenceValuesPtr: number, sequenceKeysPtr: number, sequenceKeyByRowPtr: number, sequenceSlotsPtr: number, sequenceSlotsCount: number, compactKanaStringsPtr: number, compactKanaStringsCapacity: number, compactKanaLengthsPtr: number, compactKanaOffsetsPtr: number, compactKanaKeyCapacity: number}}
 */
function createNativeLookupIndexScratch(wasm, rowCapacity, keyCapacity, keyBytesCapacity, allocator = null, options = null) {
    const alloc = allocator ?? ((/** @type {number} */ size, /** @type {string} */ label) => allocateWasmBuffer(wasm, size, label));
    const sequenceSlotsCount = getSequenceInternSlotCount(rowCapacity);
    const outputCapacity = getNativeLookupIndexCapacity(rowCapacity, keyCapacity, keyBytesCapacity, options?.omitDerived);
    return {
        outputPtr: alloc(outputCapacity, 'term lookup index output'),
        outputCapacity,
        readingEqualsPtr: options?.skipReadingEquals === true ? 0 : alloc(rowCapacity, 'term lookup reading equality'),
        sequenceValuesPtr: options?.skipSequenceValues === true ? 0 : alloc(rowCapacity * 4, 'term lookup sequence values'),
        sequenceKeysPtr: alloc(rowCapacity * 4, 'term lookup sequence keys'),
        sequenceKeyByRowPtr: alloc(rowCapacity * 2, 'term lookup sequence row keys'),
        sequenceSlotsPtr: alloc(sequenceSlotsCount * 2, 'term lookup sequence slots'),
        sequenceSlotsCount,
        compactKanaStringsPtr: 0,
        compactKanaStringsCapacity: 0,
        compactKanaLengthsPtr: 0,
        compactKanaOffsetsPtr: 0,
        compactKanaKeyCapacity: 0,
    };
}

/**
 * @param {Awaited<ReturnType<typeof getWasm>>} wasm
 * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan & {stringOffsets: Uint32Array}} plan
 * @param {Uint8Array} readingEqualsExpressionList
 * @param {Int32Array|Float64Array} sequenceList
 * @param {number} rowCount
 * @param {ReturnType<typeof createNativeLookupIndexScratch>} scratch
 * @param {((content: Uint8Array, dictName: string|null, compressionLevel?: number) => Uint8Array)|null} [compressLookupKeys=null]
 * @param {boolean} [_compactStorageTarget=false]
 * @param {boolean} [balancedStorageTarget=false]
 * @param {((source: Uint8Array, sourceOffsets: Uint32Array, sourceLengths: Uint32Array, blockLengths: Uint32Array, compressionLevel: number) => {bytes: Uint8Array, blockCompressedLengths: Uint32Array})|null} [compressLookupKeyBatch=null]
 * @param {boolean} [largePlainBalancedBlocks=false]
 * @param {boolean} [_rowsSortedByExpression=false]
 * @param {boolean} [fastLookupZstd=false]
 * @returns {Uint8Array|null}
 */
function encodeNativeTermLookupIndex(wasm, plan, readingEqualsExpressionList, sequenceList, rowCount, scratch, compressLookupKeys = null, _compactStorageTarget = false, balancedStorageTarget = false, compressLookupKeyBatch = null, largePlainBalancedBlocks = false, _rowsSortedByExpression = false, fastLookupZstd = false) {
    const memory = wasm.memory.buffer;
    if (
        !(sequenceList instanceof Int32Array) ||
        !(plan.expressionIndexes instanceof Uint32Array) ||
        !(plan.readingIndexes instanceof Uint32Array) ||
        plan.stringLengths.buffer !== memory ||
        plan.stringOffsets.buffer !== memory ||
        plan.stringHashes?.buffer !== memory ||
        plan.stringsBuffer.buffer !== memory ||
        plan.expressionIndexes.buffer !== memory ||
        plan.readingIndexes.buffer !== memory ||
        rowCount <= 0 || rowCount >= 0xffff ||
        plan.stringLengths.length <= 0 || plan.stringLengths.length >= 0xffff
    ) {
        return null;
    }
    let readingEqualsPtr = readingEqualsExpressionList.byteOffset;
    if (readingEqualsExpressionList.buffer !== memory) {
        if (scratch.readingEqualsPtr === 0) { return null; }
        new Uint8Array(memory, scratch.readingEqualsPtr, rowCount).set(
            readingEqualsExpressionList.subarray(0, rowCount),
        );
        readingEqualsPtr = scratch.readingEqualsPtr;
    }
    let sequenceValuesPtr = sequenceList.byteOffset;
    if (sequenceList.buffer !== memory) {
        if (scratch.sequenceValuesPtr === 0) { return null; }
        new Int32Array(memory, scratch.sequenceValuesPtr, rowCount).set(sequenceList.subarray(0, rowCount));
        sequenceValuesPtr = scratch.sequenceValuesPtr;
    }
    const useZstdKeys = typeof compressLookupKeys === 'function' && plan.stringsBuffer.byteLength >= 4096;
    const useZstdBaseColumns = typeof compressLookupKeys === 'function' && rowCount >= 512;
    const hashSection = wasm.hash_term_lookup_index_section;
    if (
        useZstdKeys &&
        useZstdBaseColumns &&
        typeof wasm.prepare_sorted_fc_term_lookup_keys === 'function' &&
        plan.stringLengths.length >= 64 &&
        plan.stringsBuffer.byteLength >= 96 * 1024 &&
        plan.stringsBuffer.byteLength >= plan.stringLengths.length * 6
    ) {
        let isUniformSequence = true;
        const firstSeq = sequenceList[0];
        for (let r = 1; r < rowCount; ++r) {
            if (sequenceList[r] !== firstSeq) {
                isUniformSequence = false;
                break;
            }
        }
        if (isUniformSequence || plan.stringsBuffer.byteLength >= 96 * 1024) {
            const keyCount = plan.stringLengths.length;
            const keyBytesLength = plan.stringsBuffer.byteLength;
            // Only use a full Zstd block on large key sets. Use 256 KiB buckets
            // on non-largePlainBalancedBlocks to avoid extra bucket splits on
            // edge-split chunks, and 512 KiB on largePlainBalancedBlocks (wty-en-en).
            const bucketTargetBytes = largePlainBalancedBlocks ? 512 * 1024 : 256 * 1024;
            let useCompactKanaSortedFc = false;
            let hasCanonicalKeyOver255 = false;
            let prepStringsPtr = plan.stringsBuffer.byteOffset;
            let prepStringsLen = keyBytesLength;
            let prepLengthsPtr = plan.stringLengths.byteOffset;
            let prepOffsetsPtr = plan.stringOffsets.byteOffset;
            // Large uniform runs of paired variants often share long prefixes.
            // Front coding already removes those bytes. Avoid transcoding
            // every spelling and expanding its paired key on the first hit.
            const useRawVariants = isUniformSequence && keyCount >= 16384 && keyCount > rowCount && keyBytesLength >= keyCount * 12;
            const skipCompactKana = useRawVariants || (largePlainBalancedBlocks && isUniformSequence);
            const compactKeys = skipCompactKana ? void 0 : wasm.compact_kana_encode_string_plan;
            const useScratchCk = (
                typeof compactKeys === 'function' &&
                scratch.compactKanaStringsPtr !== 0 &&
                scratch.compactKanaLengthsPtr !== 0 &&
                scratch.compactKanaOffsetsPtr !== 0 &&
                keyBytesLength <= scratch.compactKanaStringsCapacity &&
                keyCount <= scratch.compactKanaKeyCapacity
            );
            const savedHeapForCk = (
                !useScratchCk &&
                typeof compactKeys === 'function' &&
                typeof wasm.wasm_get_heap_ptr === 'function' &&
                typeof wasm.wasm_set_heap_ptr === 'function' &&
                typeof wasm.wasm_alloc_no_grow === 'function'
            ) ?
                wasm.wasm_get_heap_ptr() :
                null;
            let prepStatus = 0;
            try {
                if (typeof compactKeys === 'function') {
                    let ckStrPtr = 0;
                    let ckLenPtr = 0;
                    let ckOffPtr = 0;
                    if (useScratchCk) {
                        ckStrPtr = scratch.compactKanaStringsPtr;
                        ckLenPtr = scratch.compactKanaLengthsPtr;
                        ckOffPtr = scratch.compactKanaOffsetsPtr;
                    } else if (savedHeapForCk !== null && typeof wasm.wasm_alloc_no_grow === 'function') {
                        ckStrPtr = wasm.wasm_alloc_no_grow(keyBytesLength) >>> 0;
                        ckLenPtr = wasm.wasm_alloc_no_grow(keyCount * 2) >>> 0;
                        ckOffPtr = wasm.wasm_alloc_no_grow(keyCount * 4) >>> 0;
                    }
                    if (ckStrPtr !== 0 && ckLenPtr !== 0 && ckOffPtr !== 0) {
                        const ckTotal = compactKeys(
                            plan.stringsBuffer.byteOffset,
                            keyBytesLength,
                            plan.stringLengths.byteOffset,
                            plan.stringOffsets.byteOffset,
                            keyCount,
                            ckStrPtr,
                            ckLenPtr,
                            ckOffPtr,
                        );
                        if (ckTotal > 0 && ckTotal < keyBytesLength) {
                            useCompactKanaSortedFc = true;
                            prepStringsPtr = ckStrPtr;
                            prepStringsLen = ckTotal;
                            prepLengthsPtr = ckLenPtr;
                            prepOffsetsPtr = ckOffPtr;
                            for (let k = 0; k < keyCount; ++k) {
                                if (plan.stringLengths[k] > 255) {
                                    hasCanonicalKeyOver255 = true;
                                    break;
                                }
                            }
                        }
                    }
                }
                prepStatus = wasm.prepare_sorted_fc_term_lookup_keys(
                    prepStringsPtr,
                    prepStringsLen,
                    prepLengthsPtr,
                    prepOffsetsPtr,
                    keyCount,
                    plan.expressionIndexes.byteOffset,
                    plan.readingIndexes.byteOffset,
                    readingEqualsPtr,
                    sequenceValuesPtr,
                    rowCount,
                    bucketTargetBytes,
                    scratch.outputPtr,
                    scratch.outputCapacity,
                    scratch.sequenceKeysPtr,
                    scratch.sequenceKeyByRowPtr,
                    scratch.sequenceSlotsPtr,
                    scratch.sequenceSlotsCount,
                );
            } finally {
                if (savedHeapForCk !== null && typeof wasm.wasm_set_heap_ptr === 'function') {
                    wasm.wasm_set_heap_ptr(savedHeapForCk);
                }
            }
            if (prepStatus === 1) {
                const compressFn = /** @type {(content: Uint8Array, dictName: string|null, compressionLevel?: number) => Uint8Array} */ (compressLookupKeys);
                const mem = wasm.memory.buffer;
                const info = new Uint32Array(mem, scratch.outputPtr, 16);
                const v9Flags = info[0];
                const sequenceKeyCount = info[1];
                const readingPostingCount = info[2];
                const bucketCount = info[3];
                const bucketFirstKeyIdsOff = info[4];
                const bucketFirstKeyByteOffsetsOff = info[5];
                const bucketRawOffsetsOff = info[6];
                const firstKeysBytesOff = info[7];
                const firstKeysBytesLen = info[8];
                const fcBytesOff = info[9];
                const deltaColsOff = info[11];
                const deltaColsLen = info[12];
                const deltaPlanes = (v9Flags & V9_FLAG_DELTA_SEQUENCE_KEYS) !== 0;
                /** @type {Uint8Array[]|null} */
                let compBuckets = new Array(bucketCount);
                /** @type {Uint8Array|null} */
                let batchCompBytes = null;
                /** @type {Uint32Array|null} */
                let batchCompLengths = null;
                /** @type {Uint8Array|null} */
                let zstdColsBytes = null;
                let totalCompBucketBytes = 0;
                try {
                    const rawOffsets = new Uint32Array(mem, scratch.outputPtr + bucketRawOffsetsOff, bucketCount + 1);
                    const fcTotalBytes = rawOffsets[bucketCount];
                    // Large plain archives (wty-en-en) use level 9 to bypass the
                    // fastLargeLevel4 downgrade and maximize MBTIDX11 compression.
                    // Fast plain/balanced imports use negative Zstd levels with
                    // Huffman literal coding enabled (-102 uniform, -104 compact,
                    // -108 balanced); VNDB and standalone defaults stay at level 1.
                    let sortedFcKeyZstdLevel = 1;
                    let sortedFcColsZstdLevel = 1;
                    if (isUniformSequence && largePlainBalancedBlocks) {
                        sortedFcKeyZstdLevel = 9;
                        sortedFcColsZstdLevel = 9;
                    } else if (fastLookupZstd) {
                        let fastLevel = FAST_LOOKUP_ZSTD_COMPACT_LEVEL;
                        if (isUniformSequence) {
                            fastLevel = FAST_LOOKUP_ZSTD_UNIFORM_LEVEL;
                        } else if (balancedStorageTarget) {
                            fastLevel = FAST_LOOKUP_ZSTD_BALANCED_LEVEL;
                        }
                        sortedFcKeyZstdLevel = fastLevel;
                        sortedFcColsZstdLevel = fastLevel;
                    }
                    if (compBuckets !== null) {
                        if (typeof compressLookupKeyBatch === 'function' && bucketCount > 1) {
                            const rawLengths = new Uint32Array(bucketCount);
                            for (let b = 0; b < bucketCount; ++b) {
                                rawLengths[b] = rawOffsets[b + 1] - rawOffsets[b];
                            }
                            const fcSlice = new Uint8Array(mem, scratch.outputPtr + fcBytesOff, fcTotalBytes);
                            const batch = compressLookupKeyBatch(fcSlice, rawOffsets.subarray(0, bucketCount), rawLengths, rawLengths, sortedFcKeyZstdLevel);
                            let allNonEmpty = batch.blockCompressedLengths.length === bucketCount;
                            let batchTotal = 0;
                            if (allNonEmpty) {
                                for (let b = 0; b < bucketCount; ++b) {
                                    const blen = batch.blockCompressedLengths[b];
                                    if (blen === 0) {
                                        allNonEmpty = false;
                                        break;
                                    }
                                    batchTotal += blen;
                                }
                            }
                            if (allNonEmpty && batchTotal === batch.bytes.byteLength) {
                                batchCompBytes = batch.bytes;
                                batchCompLengths = batch.blockCompressedLengths;
                                totalCompBucketBytes = batchTotal;
                            } else {
                                compBuckets = null;
                            }
                        } else {
                            for (let b = 0; b < bucketCount; ++b) {
                                const rStart = rawOffsets[b];
                                const rEnd = rawOffsets[b + 1];
                                const comp = compressFn(new Uint8Array(mem, scratch.outputPtr + fcBytesOff + rStart, rEnd - rStart), null, sortedFcKeyZstdLevel);
                                if (comp.byteLength === 0) {
                                    compBuckets = null;
                                    break;
                                }
                                compBuckets[b] = comp;
                                totalCompBucketBytes += comp.byteLength;
                            }
                        }
                    }
                    if (compBuckets !== null) {
                        const deltaColsView = new Uint8Array(mem, scratch.outputPtr + deltaColsOff, deltaColsLen);
                        let columns = deltaColsView;
                        if (deltaPlanes) {
                            const fcPlaneDstOff = (fcBytesOff + 3) & ~3;
                            const tailPlaneDstOff = (deltaColsOff + deltaColsLen + 3) & ~3;
                            const planeDstOff = (fcPlaneDstOff + deltaColsLen <= firstKeysBytesOff && fcPlaneDstOff + deltaColsLen <= deltaColsOff) ?
                                fcPlaneDstOff :
                                (tailPlaneDstOff + deltaColsLen <= scratch.outputCapacity ? tailPlaneDstOff : -1);
                            columns = planeDstOff >= 0 &&
                            typeof wasm.encode_v9_delta_planes === 'function' &&
                            wasm.encode_v9_delta_planes(
                                scratch.outputPtr + deltaColsOff,
                                deltaColsLen,
                                scratch.outputPtr + planeDstOff,
                                v9Flags,
                                rowCount,
                                0,
                            ) === deltaColsLen ?
new Uint8Array(mem, scratch.outputPtr + planeDstOff, deltaColsLen) :
encodeV9DeltaPlanes(deltaColsView, v9Flags, rowCount, 0);
                        }
                        const compressedCols = compressFn(columns, null, sortedFcColsZstdLevel);
                        if (
                            compressedCols.byteLength > 0 &&
                            compressedCols.byteLength + 68 < deltaColsLen &&
                            (compressedCols.byteLength + 4) * 10 <= deltaColsLen * 9
                        ) {
                            zstdColsBytes = compressedCols;
                        }
                    }
                } catch (_) {
                    compBuckets = null;
                    zstdColsBytes = null;
                }
                if (compBuckets !== null && zstdColsBytes !== null) {
                    const idsBytes = ((bucketCount + 1) * 2 + 3) & ~3;
                    const fkOffBytes = (bucketCount + 1) * 4;
                    const compOffBytes = (bucketCount + 1) * 4;
                    const rawLenBytes = bucketCount * 4;
                    const alignedFirstKeysBytes = (firstKeysBytesLen + 3) & ~3;
                    const storedKeyBytesLen = 8 + idsBytes + fkOffBytes + compOffBytes + rawLenBytes + alignedFirstKeysBytes + totalCompBucketBytes;
                    const alignedStoredKeyBytes = (storedKeyBytesLen + 3) & ~3;
                    const alignedZstdCols = (zstdColsBytes.byteLength + 3) & ~3;
                    const newBaseLength = 32 + alignedStoredKeyBytes + 4 + alignedZstdCols;
                    const totalLength = 16 + newBaseLength;
                    if (storedKeyBytesLen < keyBytesLength && totalLength <= scratch.outputCapacity) {
                    // Snapshot small directory tables before assembling the final container in scratch.outputPtr.
                        const firstKeyIdsCopy = new Uint16Array(new Uint16Array(mem, scratch.outputPtr + bucketFirstKeyIdsOff, bucketCount + 1));
                        const fkByteOffsetsCopy = new Uint32Array(new Uint32Array(mem, scratch.outputPtr + bucketFirstKeyByteOffsetsOff, bucketCount + 1));
                        const rawOffsetsView = new Uint32Array(mem, scratch.outputPtr + bucketRawOffsetsOff, bucketCount + 1);
                        const rawLengthsCopy = new Uint32Array(bucketCount);
                        for (let b = 0; b < bucketCount; ++b) {
                            rawLengthsCopy[b] = rawOffsetsView[b + 1] - rawOffsetsView[b];
                        }
                        const firstKeysCopy = new Uint8Array(new Uint8Array(mem, scratch.outputPtr + firstKeysBytesOff, firstKeysBytesLen));

                        const outView = new Uint8Array(mem, scratch.outputPtr, totalLength);
                        const outDv = new DataView(mem, scratch.outputPtr, totalLength);
                        outDv.setUint32(0, 0x37494c4d, true);
                        outDv.setUint32(4, 9, true);
                        outDv.setUint32(8, newBaseLength, true);
                        outDv.setUint32(12, 0, true);
                        outDv.setUint32(16 + 0, rowCount, true);
                        outDv.setUint32(16 + 4, keyCount, true);
                        outDv.setUint32(16 + 8, keyBytesLength, true);
                        outDv.setUint32(16 + 12, 9, true);
                        outDv.setUint32(16 + 16, sequenceKeyCount, true);
                        outDv.setUint32(16 + 20, readingPostingCount, true);
                        const finalSortedFcFlags = (
                            (hasCanonicalKeyOver255 ? (v9Flags & ~8) : v9Flags) |
                            128 | 256 | 512 |
                            (deltaPlanes ? V9_FLAG_DELTA_PLANES : 0) |
                            (useCompactKanaSortedFc ? V9_FLAG_COMPACT_KANA_KEYS : 0)
                        );
                        outDv.setUint32(16 + 24, finalSortedFcFlags, true);
                        outDv.setUint32(16 + 28, storedKeyBytesLen, true);

                        let pos = 48;
                        outDv.setUint32(pos, bucketCount, true);
                        outDv.setUint32(pos + 4, firstKeysBytesLen, true);
                        pos += 8;
                        new Uint16Array(mem, scratch.outputPtr + pos, bucketCount + 1).set(firstKeyIdsCopy);
                        if (idsBytes > (bucketCount + 1) * 2) {
                            outView.fill(0, pos + (bucketCount + 1) * 2, pos + idsBytes);
                        }
                        pos += idsBytes;
                        new Uint32Array(mem, scratch.outputPtr + pos, bucketCount + 1).set(fkByteOffsetsCopy);
                        pos += fkOffBytes;
                        const compOffsView = new Uint32Array(mem, scratch.outputPtr + pos, bucketCount + 1);
                        let compCursor = 0;
                        if (batchCompLengths !== null) {
                            for (let b = 0; b < bucketCount; ++b) {
                                compOffsView[b] = compCursor;
                                compCursor += batchCompLengths[b];
                            }
                        } else {
                            for (let b = 0; b < bucketCount; ++b) {
                                compOffsView[b] = compCursor;
                                compCursor += compBuckets[b].byteLength;
                            }
                        }
                        compOffsView[bucketCount] = compCursor;
                        pos += compOffBytes;
                        new Uint32Array(mem, scratch.outputPtr + pos, bucketCount).set(rawLengthsCopy);
                        pos += rawLenBytes;
                        outView.set(firstKeysCopy, pos);
                        if (alignedFirstKeysBytes > firstKeysBytesLen) {
                            outView.fill(0, pos + firstKeysBytesLen, pos + alignedFirstKeysBytes);
                        }
                        pos += alignedFirstKeysBytes;
                        if (batchCompBytes !== null) {
                            outView.set(batchCompBytes, pos);
                            pos += batchCompBytes.byteLength;
                        } else {
                            for (let b = 0; b < bucketCount; ++b) {
                                outView.set(compBuckets[b], pos);
                                pos += compBuckets[b].byteLength;
                            }
                        }
                        if (48 + alignedStoredKeyBytes > pos) {
                            outView.fill(0, pos, 48 + alignedStoredKeyBytes);
                        }
                        const colsOff = 48 + alignedStoredKeyBytes;
                        outDv.setUint32(colsOff, zstdColsBytes.byteLength, true);
                        outView.set(zstdColsBytes, colsOff + 4);
                        if (alignedZstdCols > zstdColsBytes.byteLength) {
                            outView.fill(0, colsOff + 4 + zstdColsBytes.byteLength, colsOff + 4 + alignedZstdCols);
                        }
                        const zstdBytes = new Uint8Array(outView);
                        if (typeof hashSection === 'function') {
                            const baseHash = hashSection(scratch.outputPtr + 16, newBaseLength) >>> 0;
                            rememberNativeTermLookupEncoding(zstdBytes, {
                                baseLength: newBaseLength,
                                derivedLength: 0,
                                baseHash,
                                derivedHash: 0,
                            });
                        }
                        return zstdBytes;
                    }
                }
            }
        }
    }
    const encodedRowCount = (rowCount | (useZstdKeys ? 0x80000000 : 0) | (useZstdBaseColumns ? 0x40000000 : 0)) >>> 0;
    let length = wasm.encode_term_lookup_index(
        plan.stringsBuffer.byteOffset,
        plan.stringsBuffer.byteLength,
        plan.stringLengths.byteOffset,
        plan.stringOffsets.byteOffset,
        /** @type {Uint32Array} */ (plan.stringHashes).byteOffset,
        plan.stringLengths.length,
        plan.expressionIndexes.byteOffset,
        plan.readingIndexes.byteOffset,
        readingEqualsPtr,
        sequenceValuesPtr,
        encodedRowCount,
        scratch.outputPtr,
        scratch.outputCapacity,
        scratch.sequenceKeysPtr,
        scratch.sequenceKeyByRowPtr,
        scratch.sequenceSlotsPtr,
        scratch.sequenceSlotsCount,
    );
    if (length <= 0) { return null; }
    let emitted = new Uint8Array(wasm.memory.buffer, scratch.outputPtr, length);
    if (useZstdKeys || useZstdBaseColumns) {
        const headerView = length >= 48 ? new DataView(emitted.buffer, emitted.byteOffset, 48) : null;
        const formatVersion = headerView !== null ? headerView.getUint32(4, true) : 0;
        const declaredBaseLength = headerView !== null ? headerView.getUint32(8, true) : 0;
        const derivedLength = headerView !== null ? headerView.getUint32(12, true) : 0;
        const keyBytesLength = headerView !== null ? headerView.getUint32(16 + 8, true) : 0;
        const v9Flags = headerView !== null ? headerView.getUint32(16 + 24, true) : 0;
        const alignedRawKeyBytes = (keyBytesLength + 3) & ~3;
        const expectedCompactColsLen = declaredBaseLength - (32 + alignedRawKeyBytes);
        const isCompactZstdPrepack = (
            useZstdKeys &&
            useZstdBaseColumns &&
            headerView !== null &&
            formatVersion === 9 &&
            derivedLength === 0 &&
            (v9Flags & V9_FLAG_OMIT_DERIVED) !== 0 &&
            (v9Flags & (V9_FLAG_LZ4_KEYS | V9_FLAG_LZ4_BASE_COLUMNS | V9_FLAG_ZSTD_KEYS | V9_FLAG_ZSTD_BASE_COLUMNS)) === 0 &&
            keyBytesLength === plan.stringsBuffer.byteLength &&
            expectedCompactColsLen >= 4096 &&
            length === 48 + expectedCompactColsLen &&
            16 + declaredBaseLength > length
        );
        if (isCompactZstdPrepack) {
            const deltaPlanes = (v9Flags & V9_FLAG_DELTA_SEQUENCE_KEYS) !== 0;
            const compressFn = /** @type {(content: Uint8Array, dictName: string|null, compressionLevel?: number) => Uint8Array} */ (compressLookupKeys);
            /** @type {Uint8Array|null} */
            let zstdKeyBytes = null;
            /** @type {Uint8Array|null} */
            let zstdColsBytes = null;
            let useCompactKanaKeys = false;
            try {
                let keyInputBytes = plan.stringsBuffer;
                const ckScratchOffset = (48 + expectedCompactColsLen + 3) & ~3;
                if (
                    typeof wasm.encode_compact_kana_utf8 === 'function' &&
                    ckScratchOffset + keyBytesLength <= scratch.outputCapacity
                ) {
                    const ckLen = wasm.encode_compact_kana_utf8(
                        plan.stringsBuffer.byteOffset,
                        keyBytesLength,
                        scratch.outputPtr + ckScratchOffset,
                    );
                    if (ckLen > 0 && ckLen * 100 <= keyBytesLength * 96) {
                        keyInputBytes = new Uint8Array(wasm.memory.buffer, scratch.outputPtr + ckScratchOffset, ckLen);
                        useCompactKanaKeys = true;
                    }
                }
                const fastFallbackLevel = balancedStorageTarget ? FAST_LOOKUP_ZSTD_BALANCED_LEVEL : FAST_LOOKUP_ZSTD_COMPACT_LEVEL;
                let keyLevel = 1;
                if (largePlainBalancedBlocks) {
                    keyLevel = 9;
                } else if (fastLookupZstd) {
                    keyLevel = fastFallbackLevel;
                }
                const compressedKeys = compressFn(keyInputBytes, null, keyLevel);
                if (
                    compressedKeys.byteLength > 0 &&
                    compressedKeys.byteLength < keyBytesLength &&
                    ((compressedKeys.byteLength + 3) & ~3) < alignedRawKeyBytes
                ) {
                    zstdKeyBytes = compressedKeys;
                }
                const deltaColsView = new Uint8Array(wasm.memory.buffer, scratch.outputPtr + 48, expectedCompactColsLen);
                let columns = deltaColsView;
                if (deltaPlanes) {
                    const planeDstOff = (48 + expectedCompactColsLen + 3) & ~3;
                    columns = typeof wasm.encode_v9_delta_planes === 'function' &&
                    planeDstOff + expectedCompactColsLen <= scratch.outputCapacity &&
                    wasm.encode_v9_delta_planes(
                        scratch.outputPtr + 48,
                        expectedCompactColsLen,
                        scratch.outputPtr + planeDstOff,
                        v9Flags,
                        rowCount,
                        plan.stringLengths.length,
                    ) === expectedCompactColsLen ?
new Uint8Array(wasm.memory.buffer, scratch.outputPtr + planeDstOff, expectedCompactColsLen) :
encodeV9DeltaPlanes(deltaColsView, v9Flags, rowCount, plan.stringLengths.length);
                }
                const colsLevel = (fastLookupZstd && !largePlainBalancedBlocks) ? fastFallbackLevel : 1;
                const compressedCols = compressFn(columns, null, colsLevel);
                if (
                    compressedCols.byteLength > 0 &&
                    compressedCols.byteLength + 68 < expectedCompactColsLen &&
                    (compressedCols.byteLength + 4) * 10 <= expectedCompactColsLen * 9
                ) {
                    zstdColsBytes = compressedCols;
                }
            } catch (_) {
                zstdKeyBytes = null;
                zstdColsBytes = null;
                useCompactKanaKeys = false;
            }
            if (zstdKeyBytes !== null && zstdColsBytes !== null) {
                const alignedZstdKeys = (zstdKeyBytes.byteLength + 3) & ~3;
                const alignedZstdCols = (zstdColsBytes.byteLength + 3) & ~3;
                const newBaseLength = 32 + alignedZstdKeys + 4 + alignedZstdCols;
                const totalLength = 16 + newBaseLength;
                if (totalLength <= scratch.outputCapacity) {
                    const outView = new Uint8Array(wasm.memory.buffer, scratch.outputPtr, totalLength);
                    const outDv = new DataView(wasm.memory.buffer, scratch.outputPtr, totalLength);
                    outDv.setUint32(8, newBaseLength, true);
                    const finalFlags = (
                        v9Flags | V9_FLAG_ZSTD_KEYS | V9_FLAG_ZSTD_BASE_COLUMNS |
                        (deltaPlanes ? V9_FLAG_DELTA_PLANES : 0) | (useCompactKanaKeys ? V9_FLAG_COMPACT_KANA_KEYS : 0)
                    );
                    outDv.setUint32(16 + 24, finalFlags, true);
                    outDv.setUint32(16 + 28, zstdKeyBytes.byteLength, true);
                    outView.set(zstdKeyBytes, 48);
                    if (alignedZstdKeys > zstdKeyBytes.byteLength) {
                        outView.fill(0, 48 + zstdKeyBytes.byteLength, 48 + alignedZstdKeys);
                    }
                    const colsOff = 48 + alignedZstdKeys;
                    outDv.setUint32(colsOff, zstdColsBytes.byteLength, true);
                    outView.set(zstdColsBytes, colsOff + 4);
                    if (alignedZstdCols > zstdColsBytes.byteLength) {
                        outView.fill(0, colsOff + 4 + zstdColsBytes.byteLength, colsOff + 4 + alignedZstdCols);
                    }
                    const zstdBytes = new Uint8Array(outView);
                    if (typeof hashSection === 'function') {
                        const baseHash = hashSection(scratch.outputPtr + 16, newBaseLength) >>> 0;
                        rememberNativeTermLookupEncoding(zstdBytes, {
                            baseLength: newBaseLength,
                            derivedLength: 0,
                            baseHash,
                            derivedHash: 0,
                        });
                    }
                    return zstdBytes;
                }
            }
            // Rare fallback when either Zstd section does not shrink: re-encode with native LZ4.
            length = wasm.encode_term_lookup_index(
                plan.stringsBuffer.byteOffset,
                plan.stringsBuffer.byteLength,
                plan.stringLengths.byteOffset,
                plan.stringOffsets.byteOffset,
                /** @type {Uint32Array} */ (plan.stringHashes).byteOffset,
                plan.stringLengths.length,
                plan.expressionIndexes.byteOffset,
                plan.readingIndexes.byteOffset,
                readingEqualsPtr,
                sequenceValuesPtr,
                rowCount,
                scratch.outputPtr,
                scratch.outputCapacity,
                scratch.sequenceKeysPtr,
                scratch.sequenceKeyByRowPtr,
                scratch.sequenceSlotsPtr,
                scratch.sequenceSlotsCount,
            );
            if (length <= 0) { return null; }
            emitted = new Uint8Array(wasm.memory.buffer, scratch.outputPtr, length);
        } else {
            /** @type {Uint8Array|null} */
            let rawDeltaBaseColumns = null;
            if (
                useZstdBaseColumns &&
                headerView !== null &&
                formatVersion === 9 &&
                derivedLength === 0 &&
                (v9Flags & V9_FLAG_OMIT_DERIVED) !== 0 &&
                (v9Flags & (V9_FLAG_LZ4_BASE_COLUMNS | V9_FLAG_ZSTD_BASE_COLUMNS)) === 0
            ) {
                const storedKeyBytesLength = (v9Flags & (V9_FLAG_LZ4_KEYS | V9_FLAG_ZSTD_KEYS)) !== 0 ? headerView.getUint32(16 + 28, true) : keyBytesLength;
                const alignedKeyBytesLength = (storedKeyBytesLength + 3) & ~3;
                const rawColsLen = declaredBaseLength - (32 + alignedKeyBytesLength);
                if (rawColsLen >= 4096 && scratch.outputCapacity - length >= rawColsLen) {
                    rawDeltaBaseColumns = new Uint8Array(wasm.memory.buffer, scratch.outputPtr + length, rawColsLen);
                }
            }
            const zstdBytes = recompressTermLookupIndexKeysWithZstd(
                emitted,
                plan.stringsBuffer,
                /** @type {(content: Uint8Array, dictName: string|null, compressionLevel?: number) => Uint8Array} */ (compressLookupKeys),
                false,
                rawDeltaBaseColumns,
            );
            if (zstdBytes !== null) {
                if (typeof hashSection === 'function') {
                    const {base, derived} = splitPersistedTermLookupIndex(zstdBytes);
                    if (base.byteLength <= scratch.outputCapacity && derived.byteLength <= scratch.outputCapacity) {
                        new Uint8Array(wasm.memory.buffer, scratch.outputPtr, base.byteLength).set(base);
                        const baseHash = hashSection(scratch.outputPtr, base.byteLength) >>> 0;
                        let derivedHash = 0;
                        if (derived.byteLength > 0) {
                            new Uint8Array(wasm.memory.buffer, scratch.outputPtr, derived.byteLength).set(derived);
                            derivedHash = hashSection(scratch.outputPtr, derived.byteLength) >>> 0;
                        }
                        rememberNativeTermLookupEncoding(zstdBytes, {
                            baseLength: base.byteLength,
                            derivedLength: derived.byteLength,
                            baseHash,
                            derivedHash,
                        });
                    } else {
                        const fallback = recompressTermLookupIndexKeysWithZstd(
                            emitted,
                            plan.stringsBuffer,
                            /** @type {(content: Uint8Array, dictName: string|null, compressionLevel?: number) => Uint8Array} */ (compressLookupKeys),
                            true,
                            rawDeltaBaseColumns,
                        );
                        if (fallback !== null) { return fallback; }
                    }
                }
                return zstdBytes;
            }
            // Rare fallback when Zstd recompression does not shrink: re-encode with native LZ4.
            length = wasm.encode_term_lookup_index(
                plan.stringsBuffer.byteOffset,
                plan.stringsBuffer.byteLength,
                plan.stringLengths.byteOffset,
                plan.stringOffsets.byteOffset,
                /** @type {Uint32Array} */ (plan.stringHashes).byteOffset,
                plan.stringLengths.length,
                plan.expressionIndexes.byteOffset,
                plan.readingIndexes.byteOffset,
                readingEqualsPtr,
                sequenceValuesPtr,
                rowCount,
                scratch.outputPtr,
                scratch.outputCapacity,
                scratch.sequenceKeysPtr,
                scratch.sequenceKeyByRowPtr,
                scratch.sequenceSlotsPtr,
                scratch.sequenceSlotsCount,
            );
            if (length <= 0) { return null; }
            emitted = new Uint8Array(wasm.memory.buffer, scratch.outputPtr, length);
        }
    }
    const bytes = new Uint8Array(emitted);
    if (typeof hashSection === 'function') {
        const {base, derived} = splitPersistedTermLookupIndex(emitted);
        rememberNativeTermLookupEncoding(bytes, {
            baseLength: base.byteLength,
            derivedLength: derived.byteLength,
            baseHash: hashSection(base.byteOffset, base.byteLength) >>> 0,
            derivedHash: derived.byteLength === 0 ? 0 : (hashSection(derived.byteOffset, derived.byteLength) >>> 0),
        });
    }
    return bytes;
}

/**
 * @param {Awaited<ReturnType<typeof getWasm>>} wasm
 * @param {number} rows
 * @param {number} keys
 * @param {number} sourceKeys
 * @param {number} bytes
 * @param {((size: number, label: string) => number)|null} [allocator=null]
 * @returns {{remap: number, lengths: number, offsets: number, hashes: number, expressions: number, readings: number, strings: number, stringCapacity: number, keyCapacity: number, info: number}}
 */
function createNativeLookupCompactionScratch(wasm, rows, keys, sourceKeys, bytes, allocator = null) {
    const alloc = (/** @type {number} */ n) => (allocator === null ?
        allocateWasmBuffer(wasm, n, 'segmented lookup compaction') :
allocator(n, 'segmented lookup compaction'));
    return {remap: alloc(sourceKeys * 4),
        lengths: alloc(keys * 2),
        offsets: alloc(keys * 4),
        hashes: alloc(keys * 4),
        expressions: alloc(rows * 4),
        readings: alloc(rows * 4),
        strings: alloc(bytes),
        stringCapacity: bytes,
        keyCapacity: keys,
        info: alloc(4)};
}

/**
 * Uses one reusable native segment workspace. Returned key arenas alias the
 * owned v7 index, not the parser heap; later parses cannot mutate them.
 * @param {Awaited<ReturnType<typeof getWasm>>} wasm
 * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan & {stringOffsets: Uint32Array}} plan
 * @param {Uint8Array} equals
 * @param {Int32Array|Float64Array} sequences
 * @param {number} count
 * @param {ReturnType<typeof createNativeLookupIndexScratch>} indexScratch
 * @param {ReturnType<typeof createNativeLookupCompactionScratch>} scratch
 * @param {boolean} [omitPlanStrings=false]
 * @param {boolean} [prepareLookupRoute=false]
 * @param {((content: Uint8Array, dictName: string|null, compressionLevel?: number) => Uint8Array)|null} [compressLookupKeys=null]
 * @param {boolean} [compactStorageTarget=false]
 * @param {boolean} [balancedStorageTarget=false]
 * @param {((source: Uint8Array, sourceOffsets: Uint32Array, sourceLengths: Uint32Array, blockLengths: Uint32Array, compressionLevel: number) => {bytes: Uint8Array, blockCompressedLengths: Uint32Array})|null} [compressLookupKeyBatch=null]
 * @param {boolean} [fastLookupZstd=false]
 * @returns {Map<string, import('./term-lookup-index-preparation.js').PreparedTermLookupIndex>|null}
 */
function encodeNativeTermLookupSegments(wasm, plan, equals, sequences, count, indexScratch, scratch, omitPlanStrings = false, prepareLookupRoute = false, compressLookupKeys = null, compactStorageTarget = false, balancedStorageTarget = false, compressLookupKeyBatch = null, fastLookupZstd = false) {
    const compact = wasm.compact_term_lookup_keys;
    const memory = wasm.memory.buffer;
    if (!(sequences instanceof Int32Array) || !(plan.expressionIndexes instanceof Uint32Array) ||
    !(plan.readingIndexes instanceof Uint32Array) ||
    typeof compact !== 'function' || plan.stringHashes?.buffer !== memory ||
    plan.stringsBuffer.buffer !== memory || plan.stringLengths.buffer !== memory ||
    plan.stringOffsets.buffer !== memory || plan.expressionIndexes.buffer !== memory ||
    plan.readingIndexes.buffer !== memory || equals.buffer !== memory) { return null; }
    /** @type {Map<string, import('./term-lookup-index-preparation.js').PreparedTermLookupIndex>} */
    const indexes = new Map();
    for (let start = 0; start < count; start += MAX_PREPARED_TERM_LOOKUP_INDEX_ROWS) {
        const rows = Math.min(MAX_PREPARED_TERM_LOOKUP_INDEX_ROWS, count - start);
        const keys = compact(
            plan.stringsBuffer.byteOffset,
            plan.stringsBuffer.byteLength,
            plan.stringLengths.byteOffset,
            plan.stringOffsets.byteOffset,
            plan.stringHashes.byteOffset,
            plan.stringLengths.length,
            plan.expressionIndexes.byteOffset + start * 4,
            plan.readingIndexes.byteOffset + start * 4,
            equals.byteOffset + start,
            rows,
            scratch.remap,
            scratch.lengths,
            scratch.offsets,
            scratch.hashes,
            scratch.expressions,
            scratch.readings,
            scratch.strings,
            scratch.stringCapacity,
            scratch.keyCapacity,
            scratch.info,
        );
        if (keys <= 0) { return null; }
        const length = new Uint32Array(memory, scratch.info, 1)[0];
        const runPlan = {stringLengths: new Uint16Array(memory, scratch.lengths, keys),
            stringOffsets: new Uint32Array(memory, scratch.offsets, keys),
            stringHashes: new Uint32Array(memory, scratch.hashes, keys),
            stringsBuffer: new Uint8Array(memory, scratch.strings, length),
            expressionIndexes: new Uint32Array(memory, scratch.expressions, rows),
            readingIndexes: new Uint32Array(memory, scratch.readings, rows)};
        const bytes = encodeNativeTermLookupIndex(
            wasm,
            runPlan,
            equals.subarray(start, start + rows),
            sequences.subarray(start, start + rows),
            rows,
            indexScratch,
            compressLookupKeys,
            compactStorageTarget,
            balancedStorageTarget,
            compressLookupKeyBatch,
            false,
            false,
            fastLookupZstd,
        );
        if (bytes === null) { return null; }
        /* eslint-disable @stylistic/semi */
        if (omitPlanStrings) {
            const omitDerived = bytes.byteLength >= 16 &&
            new DataView(bytes.buffer, bytes.byteOffset + 12, 4).getUint32(0, true) === 0
            const routeFilter = (prepareLookupRoute || omitDerived) ?
                (buildTermLookupFilterNative(wasm, runPlan.stringHashes, indexScratch.outputPtr, indexScratch.outputCapacity) ?? buildTermLookupFilter(runPlan.stringHashes)) :
                null
            const leadByteMask = (prepareLookupRoute || omitDerived) ?
                (buildTermLookupLeadByteMaskNative(wasm, runPlan.stringsBuffer, runPlan.stringOffsets, runPlan.stringLengths, indexScratch.outputPtr, indexScratch.outputCapacity) ?? buildTermLookupLeadByteMask(runPlan.stringsBuffer, runPlan.stringOffsets, runPlan.stringLengths)) :
                null
            indexes.set(`${start}:${rows}`, {
                bytes,
                planOmittedForNativeIndex: true,
                preinternedPlan: OMITTED_NATIVE_PREINTERNED_PLAN,
                ...(routeFilter !== null ? {routeFilter} : {}),
                ...(leadByteMask !== null ? {leadByteMask} : {}),
            })
            continue
        }
        const baseHeader = new Uint32Array(bytes.buffer, bytes.byteOffset + 16, 8)
        const v9Flags = baseHeader[3] === 9 ? baseHeader[6] : 0
        const useU8KeyLengths = (v9Flags & 8) !== 0
        const useCompressedKeys = (v9Flags & (16 | 128)) !== 0
        const useCompressedBaseColumns = (v9Flags & (64 | 256)) !== 0
        const storedStringsLength = useCompressedKeys ? baseHeader[7] : length
        const lengthsOffset = 48 + Math.ceil(storedStringsLength / 4) * 4
        const lengthsByteLength = useU8KeyLengths ? Math.ceil(keys / 4) * 4 : keys * 2
        const stringLengths = (useU8KeyLengths || useCompressedBaseColumns) ?
            new Uint16Array(runPlan.stringLengths) :
            new Uint16Array(bytes.buffer, bytes.byteOffset + lengthsOffset, keys)
        const ownedPlan = {stringLengths,
            stringHashes: new Uint32Array(runPlan.stringHashes),
            // v7/v9: 16-byte container header, then the 32-byte base header.
            stringsBuffer: useCompressedKeys ? new Uint8Array(runPlan.stringsBuffer) : bytes.subarray(48, 48 + length),
            expressionIndexes: useCompressedBaseColumns ?
                new Uint16Array(runPlan.expressionIndexes) :
                new Uint16Array(bytes.buffer, bytes.byteOffset + lengthsOffset + lengthsByteLength, rows),
            // The persisted reading column uses a sentinel for equal readings;
            // the plan still requires their actual interned string IDs. The
            // fresh compactor writes IDs below its uint16 key capacity.
            readingIndexes: new Uint16Array(runPlan.readingIndexes)}
        indexes.set(`${start}:${rows}`, {bytes, preinternedPlan: ownedPlan})
        /* eslint-enable @stylistic/semi */
    }
    return indexes;
}

/**
 * @param {Uint8Array} source
 * @param {Uint32Array} metas
 * @param {Uint32Array} contentMetas
 * @param {Uint8Array} heap
 * @param {number} contentOutPtr
 * @param {number} version
 * @param {number} i
 * @param {boolean} copyContentBytes
 * @param {boolean} includeContentMetadata
 * @param {boolean} reuseExpressionForReadingDecode
 * @param {boolean} skipTagRuleDecode
 * @param {boolean} lazyGlossaryDecode
 * @param {boolean} mediaHintFastScan
 * @returns {{expression: string, reading: string, expressionBytes?: Uint8Array, readingBytes?: Uint8Array, readingEqualsExpression?: boolean, definitionTags: string, rules: string, score: number, glossaryJson: string, glossaryJsonBytes?: Uint8Array, glossaryMayContainMedia?: boolean, sequence: number|null, termTags: string, termEntryContentHash1?: number, termEntryContentHash2?: number, termEntryContentBytes: Uint8Array}}
 */
function decodeParsedTermRow(source, metas, contentMetas, heap, contentOutPtr, version, i, copyContentBytes, includeContentMetadata, reuseExpressionForReadingDecode, skipTagRuleDecode, lazyGlossaryDecode, mediaHintFastScan) {
    const o = i * META_U32_FIELDS;
    const c = i * CONTENT_META_U32_FIELDS;
    const expressionStart = metas[o + 0];
    const expressionLength = metas[o + 1];
    const readingStart = metas[o + 2];
    const readingLength = metas[o + 3];
    const expression = decodeJsonStringToken(source, expressionStart, expressionLength);
    const readingIsEmpty = readingLength === 2 && source[readingStart] === U8_QUOTE && source[readingStart + 1] === U8_QUOTE;
    const reuseExpressionReading = (
        reuseExpressionForReadingDecode &&
        (
            readingIsEmpty ||
            tokenBytesEqual(source, expressionStart, expressionLength, readingStart, readingLength)
        )
    );
    const reading = reuseExpressionReading ?
        expression :
        decodeJsonStringToken(source, readingStart, readingLength);
    const definitionTags = skipTagRuleDecode ? '' : (decodeNullableJsonStringToken(source, metas[o + 4], metas[o + 5]) ?? '');
    const rules = skipTagRuleDecode ? '' : decodeJsonStringToken(source, metas[o + 6], metas[o + 7]);
    const score = decodeJsonNumberToken(source, metas[o + 8]);
    const glossaryStart = metas[o + 9];
    const glossaryLength = metas[o + 10];
    const glossaryJsonBytes = source.subarray(glossaryStart, glossaryStart + glossaryLength);
    const glossaryJson = lazyGlossaryDecode ? '' : decodeRawToken(source, glossaryStart, glossaryLength);
    const glossaryMayContainMedia = mediaHintFastScan ? metas[o + 14] !== 0 : void 0;
    const sequenceStart = metas[o + 11];
    const sequenceValue = sequenceStart === U32_NULL ? -1 : decodeJsonSequenceToken(source, sequenceStart);
    const sequence = version >= 3 && sequenceValue >= 0 ? sequenceValue : null;
    const termTags = skipTagRuleDecode ? '' : (version >= 3 ? (decodeNullableJsonStringToken(source, metas[o + 12], metas[o + 13]) ?? '') : '');
    let termEntryContentHash1;
    let termEntryContentHash2;
    /** @type {Uint8Array} */
    let termEntryContentBytes = EMPTY_UINT8_ARRAY;
    if (includeContentMetadata) {
        const contentOffset = contentMetas[c + 0];
        const contentLength = contentMetas[c + 1];
        const hash1 = contentMetas[c + 2];
        const hash2 = contentMetas[c + 3];
        const contentStart = contentOutPtr + contentOffset;
        const contentEnd = contentStart + contentLength;
        const contentSlice = heap.subarray(contentStart, contentEnd);
        termEntryContentBytes = copyContentBytes ? Uint8Array.from(contentSlice) : contentSlice;
        termEntryContentHash1 = hash1 >>> 0;
        termEntryContentHash2 = hash2 >>> 0;
    }
    return {
        expression,
        reading,
        definitionTags,
        rules,
        score,
        glossaryJson,
        glossaryJsonBytes: lazyGlossaryDecode ? glossaryJsonBytes : void 0,
        glossaryMayContainMedia,
        sequence,
        termTags,
        termEntryContentHash1,
        termEntryContentHash2,
        termEntryContentBytes,
    };
}

/**
 * @param {Uint8Array} source
 * @param {Uint32Array} metas
 * @param {Uint32Array} contentMetas
 * @param {Uint8Array} heap
 * @param {number} contentOutPtr
 * @param {number} version
 * @param {number} i
 * @param {boolean} copyContentBytes
 * @param {boolean} includeContentMetadata
 * @param {boolean} reuseExpressionForReadingDecode
 * @param {boolean} lazyGlossaryDecode
 * @param {boolean} mediaHintFastScan
 * @returns {{expression: string, reading: string, expressionBytes?: Uint8Array, readingBytes?: Uint8Array, readingEqualsExpression?: boolean, definitionTags: string, rules: string, score: number, glossaryJson: string, glossaryJsonBytes?: Uint8Array, glossaryMayContainMedia?: boolean, sequence: number|null, termTags: string, termEntryContentHash1?: number, termEntryContentHash2?: number, termEntryContentBytes: Uint8Array}}
 */
function decodeParsedTermRowMinimal(source, metas, contentMetas, heap, contentOutPtr, version, i, copyContentBytes, includeContentMetadata, reuseExpressionForReadingDecode, lazyGlossaryDecode, mediaHintFastScan) {
    const o = i * META_U32_FIELDS;
    const c = i * CONTENT_META_U32_FIELDS;
    const expressionStart = metas[o + 0];
    const expressionLength = metas[o + 1];
    const readingStart = metas[o + 2];
    const readingLength = metas[o + 3];
    const reuseExpressionReading = (
        reuseExpressionForReadingDecode &&
        (
            isEmptyJsonStringToken(source, readingStart, readingLength) ||
            tokenBytesEqual(source, expressionStart, expressionLength, readingStart, readingLength)
        )
    );
    const expressionBytes = getUnescapedJsonStringTokenBytes(source, expressionStart, expressionLength) ?? void 0;
    const readingBytes = reuseExpressionReading ?
        expressionBytes :
        (getUnescapedJsonStringTokenBytes(source, readingStart, readingLength) ?? void 0);
    const expression = typeof expressionBytes === 'undefined' ? decodeJsonStringToken(source, expressionStart, expressionLength) : '';
    const reading = reuseExpressionReading ?
        expression :
        (typeof readingBytes === 'undefined' ? decodeJsonStringToken(source, readingStart, readingLength) : '');
    const score = decodeJsonNumberToken(source, metas[o + 8]);
    const glossaryStart = metas[o + 9];
    const glossaryLength = metas[o + 10];
    const glossaryJsonBytes = lazyGlossaryDecode ? source.subarray(glossaryStart, glossaryStart + glossaryLength) : void 0;
    const glossaryJson = lazyGlossaryDecode ? '' : decodeRawToken(source, glossaryStart, glossaryLength);
    const glossaryMayContainMedia = mediaHintFastScan ? metas[o + 14] !== 0 : void 0;
    const sequenceStart = metas[o + 11];
    const sequenceValue = sequenceStart === U32_NULL ? -1 : decodeJsonSequenceToken(source, sequenceStart);
    const sequence = version >= 3 && sequenceValue >= 0 ? sequenceValue : null;
    let termEntryContentHash1;
    let termEntryContentHash2;
    /** @type {Uint8Array} */
    let termEntryContentBytes = EMPTY_UINT8_ARRAY;
    if (includeContentMetadata) {
        const contentOffset = contentMetas[c + 0];
        const contentLength = contentMetas[c + 1];
        const hash1 = contentMetas[c + 2];
        const hash2 = contentMetas[c + 3];
        const contentStart = contentOutPtr + contentOffset;
        const contentEnd = contentStart + contentLength;
        const contentSlice = heap.subarray(contentStart, contentEnd);
        termEntryContentBytes = copyContentBytes ? Uint8Array.from(contentSlice) : contentSlice;
        termEntryContentHash1 = hash1 >>> 0;
        termEntryContentHash2 = hash2 >>> 0;
    }
    return {
        expression,
        reading,
        expressionBytes,
        readingBytes,
        readingEqualsExpression: reuseExpressionReading,
        definitionTags: '',
        rules: '',
        score,
        glossaryJson,
        glossaryJsonBytes,
        glossaryMayContainMedia,
        sequence,
        termTags: '',
        termEntryContentHash1,
        termEntryContentHash2,
        termEntryContentBytes,
    };
}

/**
 * @param {Uint8Array|Uint8Array[]} contentBytes
 * @param {number} version
 * @param {(rows: {expression: string, reading: string, expressionBytes?: Uint8Array, readingBytes?: Uint8Array, readingEqualsExpression?: boolean, definitionTags: string, rules: string, score: number, glossaryJson: string, glossaryJsonBytes?: Uint8Array, glossaryMayContainMedia?: boolean, sequence: number|null, termTags: string, termEntryContentHash1?: number, termEntryContentHash2?: number, termEntryContentBytes: Uint8Array}[], progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} onChunk
 * @param {number} [chunkSize]
 * @param {{copyContentBytes?: boolean, includeContentMetadata?: boolean, initialContentBytesPerRow?: number, minimalDecode?: boolean, reuseExpressionForReadingDecode?: boolean, skipTagRuleDecode?: boolean, lazyGlossaryDecode?: boolean, mediaHintFastScan?: boolean, validateGlossaryTypes?: boolean, preallocateChunkRows?: boolean, computeContentHashes?: boolean, maxPendingChunks?: number}} [options]
 * @returns {Promise<void>}
 */
export async function parseTermBankWithWasmChunks(contentBytes, version, onChunk, chunkSize = DEFAULT_ROW_CHUNK_SIZE, options = {}) {
    const copyContentBytes = options.copyContentBytes === true;
    const includeContentMetadata = options.includeContentMetadata !== false;
    const initialContentBytesPerRow = Number.isFinite(options.initialContentBytesPerRow) ? /** @type {number} */ (options.initialContentBytesPerRow) : 48;
    const minimalDecode = options.minimalDecode === true;
    const reuseExpressionForReadingDecode = options.reuseExpressionForReadingDecode === true;
    const skipTagRuleDecode = options.skipTagRuleDecode === true;
    const lazyGlossaryDecode = options.lazyGlossaryDecode === true;
    const mediaHintFastScan = options.mediaHintFastScan === true;
    const preallocateChunkRows = options.preallocateChunkRows === true;
    const computeContentHashes = options.computeContentHashes !== false;
    const maxPendingChunks = Number.isFinite(options.maxPendingChunks) ? Math.max(1, Math.min(4, Math.trunc(/** @type {number} */ (options.maxPendingChunks)))) : 1;
    const tBufferSetupStart = Date.now();
    const {
        heap,
        source,
        metas,
        contentMetas,
        contentOutPtr,
        rowCount,
        metaCapacity,
        encodedContentBytes,
        contentCapacity,
        initialContentBytesPerRow: normalizedInitialContentBytesPerRow,
        allocationMs,
        copyJsonMs,
        parseBankMs,
        encodeContentMs,
    } = await parseTermBankWasmBuffers(
        contentBytes,
        includeContentMetadata,
        initialContentBytesPerRow,
        mediaHintFastScan,
        computeContentHashes,
        false,
        false,
        true,
        null,
        {},
        options.validateGlossaryTypes === true && version >= 3,
    );
    const bufferSetupMs = Math.max(0, Date.now() - tBufferSetupStart);
    if (rowCount === 0) {
        lastTermBankWasmParseProfile = {
            bufferSetupMs,
            allocationMs,
            copyJsonMs,
            parseBankMs,
            encodeContentMs,
            rowDecodeMs: 0,
            chunkDispatchMs: 0,
            rowCount: 0,
            metaCapacity,
            metaAllocatedBytes: metaCapacity * META_U32_FIELDS * 4,
            encodedContentBytes,
            contentCapacity,
            initialContentBytesPerRow: normalizedInitialContentBytesPerRow,
            chunkCount: 0,
            chunkSize: 0,
            maxPendingChunks,
            minimalDecode,
            includeContentMetadata,
            copyContentBytes,
            reuseExpressionForReadingDecode,
            skipTagRuleDecode,
            lazyGlossaryDecode,
            mediaHintFastScan,
        };
        return;
    }
    const normalizedChunkSize = Number.isFinite(chunkSize) ? Math.max(1, Math.trunc(chunkSize)) : DEFAULT_ROW_CHUNK_SIZE;
    const chunkCount = Math.max(1, Math.ceil(rowCount / normalizedChunkSize));
    /**
     * @param {number} size
     * @returns {{expression: string, reading: string, expressionBytes?: Uint8Array, readingBytes?: Uint8Array, readingEqualsExpression?: boolean, definitionTags: string, rules: string, score: number, glossaryJson: string, glossaryJsonBytes?: Uint8Array, glossaryMayContainMedia?: boolean, sequence: number|null, termTags: string, termEntryContentHash1?: number, termEntryContentHash2?: number, termEntryContentBytes: Uint8Array}[]}
     */
    const createRowBuffer = (size) => /** @type {{expression: string, reading: string, expressionBytes?: Uint8Array, readingBytes?: Uint8Array, readingEqualsExpression?: boolean, definitionTags: string, rules: string, score: number, glossaryJson: string, glossaryJsonBytes?: Uint8Array, glossaryMayContainMedia?: boolean, sequence: number|null, termTags: string, termEntryContentHash1?: number, termEntryContentHash2?: number, termEntryContentBytes: Uint8Array}[]} */ (new Array(size));
    /** @type {{expression: string, reading: string, expressionBytes?: Uint8Array, readingBytes?: Uint8Array, readingEqualsExpression?: boolean, definitionTags: string, rules: string, score: number, glossaryJson: string, glossaryJsonBytes?: Uint8Array, glossaryMayContainMedia?: boolean, sequence: number|null, termTags: string, termEntryContentHash1?: number, termEntryContentHash2?: number, termEntryContentBytes: Uint8Array}[]} */
    let rows = preallocateChunkRows ? createRowBuffer(Math.min(normalizedChunkSize, rowCount)) : [];
    let rowsIndex = 0;
    let chunkIndex = 0;
    let rowDecodeMs = 0;
    let chunkDispatchMs = 0;
    /** @type {Promise<void>[]} */
    const pendingDispatches = [];
    /** @type {Promise<void>} */
    let dispatchTail = Promise.resolve();
    let dispatchStopped = false;
    /**
     * @param {ParsedTermBankRow[]} chunk
     * @param {{processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}} progress
     * @returns {Promise<void>|null}
     */
    const enqueueChunk = (chunk, progress) => {
        const invoke = async () => {
            if (dispatchStopped) { return; }
            const tDispatchStart = Date.now();
            await onChunk(chunk, progress);
            chunkDispatchMs += Math.max(0, Date.now() - tDispatchStart);
        };
        const promise = pendingDispatches.length === 0 ? invoke() : dispatchTail.then(invoke);
        // Backpressure awaits the original promise. Observe it eagerly as well so
        // an early exit cannot leave a later chained dispatch rejection unhandled.
        void promise.catch(() => {});
        dispatchTail = promise;
        pendingDispatches.push(promise);
        return pendingDispatches.length >= maxPendingChunks ? /** @type {Promise<void>} */ (pendingDispatches.shift()) : null;
    };
    try {
        let tChunkDecodeStart = Date.now();
        for (let i = 0; i < rowCount; ++i) {
            const row = minimalDecode ?
                decodeParsedTermRowMinimal(source, metas, contentMetas, heap, contentOutPtr, version, i, copyContentBytes, includeContentMetadata, reuseExpressionForReadingDecode, lazyGlossaryDecode, mediaHintFastScan) :
                decodeParsedTermRow(source, metas, contentMetas, heap, contentOutPtr, version, i, copyContentBytes, includeContentMetadata, reuseExpressionForReadingDecode, skipTagRuleDecode, lazyGlossaryDecode, mediaHintFastScan);
            if (preallocateChunkRows) {
                rows[rowsIndex] = row;
                ++rowsIndex;
            } else {
                rows.push(row);
                rowsIndex = rows.length;
            }
            if (rowsIndex >= normalizedChunkSize) {
                rowDecodeMs += Math.max(0, Date.now() - tChunkDecodeStart);
                const chunk = rows;
                rows = preallocateChunkRows ? createRowBuffer(Math.min(normalizedChunkSize, rowCount - (i + 1))) : [];
                rowsIndex = 0;
                ++chunkIndex;
                const backpressure = enqueueChunk(chunk, {
                    processedRows: i + 1,
                    totalRows: rowCount,
                    chunkIndex,
                    chunkCount,
                });
                if (backpressure !== null) { await backpressure; }
                tChunkDecodeStart = Date.now();
            }
        }
        if (rowsIndex > 0) {
            rowDecodeMs += Math.max(0, Date.now() - tChunkDecodeStart);
            if (preallocateChunkRows) {
                rows.length = rowsIndex;
            }
            ++chunkIndex;
            const backpressure = enqueueChunk(rows, {
                processedRows: rowCount,
                totalRows: rowCount,
                chunkIndex,
                chunkCount,
            });
            if (backpressure !== null) { await backpressure; }
        }
        await Promise.all(pendingDispatches);
    } catch (error) {
        // A later row can fail materialization while an earlier sink still owns
        // parser bytes. Stop queued callbacks and join that owner before callers
        // can abort storage or reset the heap, preserving the producer's error.
        dispatchStopped = true;
        await dispatchTail.catch(() => {});
        throw error;
    }
    lastTermBankWasmParseProfile = {
        bufferSetupMs,
        allocationMs,
        copyJsonMs,
        parseBankMs,
        encodeContentMs,
        rowDecodeMs,
        chunkDispatchMs,
        rowCount,
        metaCapacity,
        metaAllocatedBytes: metaCapacity * META_U32_FIELDS * 4,
        encodedContentBytes,
        contentCapacity,
        initialContentBytesPerRow: normalizedInitialContentBytesPerRow,
        chunkCount,
        chunkSize: normalizedChunkSize,
        maxPendingChunks,
        minimalDecode,
        includeContentMetadata,
        copyContentBytes,
        reuseExpressionForReadingDecode,
        skipTagRuleDecode,
        lazyGlossaryDecode,
        mediaHintFastScan,
    };
}

/**
 * Parses directly into the columnar payload consumed by the raw-byte importer.
 * Only rows which may contain media receive a compatibility row object.
 * @param {Uint8Array|Uint8Array[]} contentBytes
 * @param {number} version
 * @param {(chunk: TermBankColumnChunk, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} onChunk
 * @param {number} [chunkSize]
 * @param {TermBankColumnParserOptions & {preloadedSource?: PreloadedTermBankSource}} [options]
 * @returns {Promise<void>}
 */
export async function parseTermBankWithWasmColumnChunks(contentBytes, version, onChunk, chunkSize = DEFAULT_ROW_CHUNK_SIZE, options = {}) {
    const experiments = snapshotTermBankExperiments(options);
    const initialContentBytesPerRow = Number.isFinite(options.initialContentBytesPerRow) ? /** @type {number} */ (options.initialContentBytesPerRow) : 48;
    const mediaHintFastScan = options.mediaHintFastScan === true;
    const computeContentHashes = options.computeContentHashes !== false;
    const emitContentSlab = options.emitContentSlab === true;
    const emitTokenBinaryContent = options.emitTokenBinaryContent === true;
    const useNativeStringPlan = options.useNativeStringPlan !== false;
    const emitTermByteLists = options.emitTermByteLists !== false;
    const prepareLookupIndexes = options.prepareLookupIndexes === true;
    const maxPendingChunks = Number.isFinite(options.maxPendingChunks) ? Math.max(1, Math.min(4, Math.trunc(/** @type {number} */ (options.maxPendingChunks)))) : 1;
    const tBufferSetupStart = Date.now();
    const parsed = await parseTermBankWasmBuffers(
        contentBytes,
        true,
        initialContentBytesPerRow,
        mediaHintFastScan,
        computeContentHashes,
        emitTokenBinaryContent,
        emitContentSlab && computeContentHashes,
        true,
        options.preloadedSource ?? null,
        experiments,
        options.validateGlossaryTypes === true && version >= 3,
        options.precompressTermContentBlocks === true,
        options.largePlainBalancedBlocks === true,
    );
    const bufferSetupMs = Math.max(0, Date.now() - tBufferSetupStart);
    const {contentOutPtr, contentUniqueCount, rowCount, metaCapacity, contentCapacity} = parsed;
    const normalizedChunkSize = options.singleChunk === true ?
        Math.max(1, rowCount) :
        (Number.isFinite(chunkSize) ? Math.max(1, Math.trunc(chunkSize)) : DEFAULT_ROW_CHUNK_SIZE);
    const chunkCount = rowCount === 0 ? 0 : Math.ceil(rowCount / normalizedChunkSize);
    let fusedStringPlan = parsed.fusedStringPlan ?? null;
    /** @type {ReturnType<typeof createNativeTermStringPlanScratch>[]} */
    const nativeStringPlanScratches = [];
    let nativeStringPlanAllocationMs = 0;
    let maxNativeChunkStringBytes = fusedStringPlan?.stringsBuffer.byteLength ?? 0;
    if (fusedStringPlan === null && useNativeStringPlan && rowCount > 0 && parsed.wasm !== null) {
        let maxChunkStringBytes = 1;
        let chunkStringBytes = 0;
        for (let i = 0; i < rowCount; ++i) {
            const offset = i * META_U32_FIELDS;
            chunkStringBytes += Math.max(0, parsed.metas[offset + 1] - 2);
            chunkStringBytes += Math.max(0, parsed.metas[offset + 3] - 2);
            if ((i + 1) % normalizedChunkSize === 0 || i + 1 === rowCount) {
                maxChunkStringBytes = Math.max(maxChunkStringBytes, chunkStringBytes);
                chunkStringBytes = 0;
            }
        }
        const tNativeAllocationStart = Date.now();
        for (let i = 0; i < maxPendingChunks; ++i) {
            nativeStringPlanScratches.push(
                createNativeTermStringPlanScratch(parsed.wasm, normalizedChunkSize, maxChunkStringBytes),
            );
        }
        nativeStringPlanAllocationMs = Math.max(0, Date.now() - tNativeAllocationStart);
        maxNativeChunkStringBytes = maxChunkStringBytes;
    }
    /** @type {ReturnType<typeof createNativeLookupIndexScratch>|null} */
    let nativeLookupIndexScratch = null;
    const segmentedLookup = experiments.experimentalNativeSegmentedLookup === true &&
    fusedStringPlan !== null && normalizedChunkSize >= rowCount &&
    (rowCount >= 0xffff || fusedStringPlan.stringLengths.length >= 0xffff) &&
    typeof parsed.wasm?.compact_term_lookup_keys === 'function';
    if (segmentedLookup && fusedStringPlan !== null) {
        // Even an all-empty key table needs a valid scratch address. Capacity
        // is not encoded length; existing index validation remains unchanged.
        maxNativeChunkStringBytes = Math.max(1, getNativeSegmentKeyBytesCapacity(fusedStringPlan, rowCount));
    }
    /** @type {ReturnType<typeof createNativeLookupCompactionScratch>|null} */
    let nativeCompactionScratch = null;
    let nativeLookupScratchReusedBytes = 0;
    let nativeLookupScratchReuseGroups = 0;
    let nativeLookupScratchReuseMisses = 0;
    let nativeLookupKeyCapacity = 0;
    const nativeLookupRowCapacity = segmentedLookup ? MAX_PREPARED_TERM_LOOKUP_INDEX_ROWS : Math.min(normalizedChunkSize, rowCount);
    if (
        prepareLookupIndexes &&
        parsed.wasm !== null &&
        nativeLookupRowCapacity > 0 &&
        nativeLookupRowCapacity < 0xffff &&
        (fusedStringPlan === null || normalizedChunkSize >= rowCount)
    ) {
        const fusedPlanLayout = fusedStringPlan === null ?
            null :
            {
                stringLengthsOffset: fusedStringPlan.stringLengths.byteOffset,
                stringLengthsLength: fusedStringPlan.stringLengths.length,
                stringOffsetsOffset: fusedStringPlan.stringOffsets.byteOffset,
                stringHashesOffset: fusedStringPlan.stringHashes.byteOffset,
                stringsOffset: fusedStringPlan.stringsBuffer.byteOffset,
                stringsLength: fusedStringPlan.stringsBuffer.byteLength,
                expressionIndexesOffset: fusedStringPlan.expressionIndexes.byteOffset,
                expressionIndexesLength: fusedStringPlan.expressionIndexes.length,
                readingIndexesOffset: fusedStringPlan.readingIndexes.byteOffset,
                readingEqualsOffset: fusedStringPlan.readingEqualsExpressionList.byteOffset,
                scoreOffset: fusedStringPlan.scoreList.byteOffset,
                sequenceOffset: fusedStringPlan.sequenceList.byteOffset,
            };
        nativeLookupKeyCapacity = Math.min(
            0xffff - 1,
            segmentedLookup ? nativeLookupRowCapacity * 2 : fusedStringPlan?.stringLengths.length ?? nativeLookupRowCapacity * 2,
        );
        // Address planning is read-only. Native writes happen after ALL row
        // metadata/media decoding, and only for a single complete fused chunk.
        const retiredScratch = (segmentedLookup || experiments.experimentalLookupScratchReuse) && fusedPlanLayout !== null &&
        normalizedChunkSize >= rowCount && parsed.retiredLookupScratch ?
            createRetiredLookupScratchAllocator(parsed.retiredLookupScratch, parsed.wasm.memory.buffer.byteLength) :
null;
        const allowCompactOrPrecompressedSpillover = options.compactStorageTarget === true || options.precompressTermContentBlocks === true;
        const allowRetiredScratchSpillover = (segmentedLookup || allowCompactOrPrecompressedSpillover) && experiments.experimentalLookupScratchReuse;
        const savedSpilloverHeapPtr = (
            allowRetiredScratchSpillover &&
            typeof parsed.wasm.wasm_get_heap_ptr === 'function' &&
            typeof parsed.wasm.wasm_set_heap_ptr === 'function'
        ) ?
            (parsed.wasm.wasm_get_heap_ptr() >>> 0) :
            0;
        const activeWasm = parsed.wasm;
        /** @type {((size: number, label: string) => number)|null} */
        const allocator = retiredScratch === null ?
null :
(size, label) => {
    const pointer = retiredScratch.allocate(size);
    if (pointer !== null) { return pointer; }
    if (allowRetiredScratchSpillover && typeof activeWasm.wasm_alloc_no_grow === 'function') {
        const spillover = activeWasm.wasm_alloc_no_grow(size) >>> 0;
        if (spillover !== 0) { return spillover; }
    }
    if (!segmentedLookup && allowCompactOrPrecompressedSpillover) {
        return allocateWasmBuffer(activeWasm, size, label);
    }
    throw new TermBankWasmResourceError(`Retired parser workspace cannot fit ${label}`);
};
        try {
            // Large-group native lookup is worthwhile only with retired workspace.
            // Never grow the parser heap just to replace the JavaScript fallback.
            if (segmentedLookup && retiredScratch === null) {
                throw new TermBankWasmResourceError('Retired parser workspace is unavailable');
            }
            const tailChunkRows = !segmentedLookup && rowCount > normalizedChunkSize ? (rowCount % normalizedChunkSize) : 0;
            nativeLookupIndexScratch = createNativeLookupIndexScratch(
                parsed.wasm,
                nativeLookupRowCapacity,
                nativeLookupKeyCapacity,
                maxNativeChunkStringBytes,
                allocator,
                {
                    skipReadingEquals: fusedPlanLayout !== null,
                    skipSequenceValues: fusedPlanLayout !== null,
                    omitDerived: nativeLookupRowCapacity >= 512 && (tailChunkRows === 0 || tailChunkRows >= 512),
                },
            );
            if (segmentedLookup && fusedPlanLayout !== null) {
                nativeCompactionScratch = createNativeLookupCompactionScratch(
                    parsed.wasm,
                    nativeLookupRowCapacity,
                    nativeLookupKeyCapacity,
                    fusedPlanLayout.stringLengthsLength,
                    maxNativeChunkStringBytes,
                    allocator,
                );
            }
            if (
                retiredScratch !== null &&
                nativeLookupIndexScratch !== null &&
                maxNativeChunkStringBytes >= 256 * 1024 &&
                nativeLookupKeyCapacity >= 64 &&
                typeof activeWasm.compact_kana_encode_string_plan === 'function'
            ) {
                const savedOptionalHeapPtr = (
                    allowRetiredScratchSpillover &&
                    typeof activeWasm.wasm_get_heap_ptr === 'function' &&
                    typeof activeWasm.wasm_set_heap_ptr === 'function'
                ) ?
                    (activeWasm.wasm_get_heap_ptr() >>> 0) :
                    0;
                /**
                 * @param {number} size
                 * @returns {number}
                 */
                const tryAllocateOptional = (size) => {
                    const retiredPointer = retiredScratch.allocate(size);
                    if (retiredPointer !== null) { return retiredPointer; }
                    if (allowRetiredScratchSpillover && typeof activeWasm.wasm_alloc_no_grow === 'function') {
                        return activeWasm.wasm_alloc_no_grow(size) >>> 0;
                    }
                    return 0;
                };
                const ckStrPtr = tryAllocateOptional(maxNativeChunkStringBytes);
                const ckLenPtr = ckStrPtr !== 0 ? tryAllocateOptional(nativeLookupKeyCapacity * 2) : 0;
                const ckOffPtr = ckLenPtr !== 0 ? tryAllocateOptional(nativeLookupKeyCapacity * 4) : 0;
                if (ckStrPtr !== 0 && ckLenPtr !== 0 && ckOffPtr !== 0) {
                    nativeLookupIndexScratch.compactKanaStringsPtr = ckStrPtr;
                    nativeLookupIndexScratch.compactKanaStringsCapacity = maxNativeChunkStringBytes;
                    nativeLookupIndexScratch.compactKanaLengthsPtr = ckLenPtr;
                    nativeLookupIndexScratch.compactKanaOffsetsPtr = ckOffPtr;
                    nativeLookupIndexScratch.compactKanaKeyCapacity = nativeLookupKeyCapacity;
                } else if (savedOptionalHeapPtr !== 0 && typeof activeWasm.wasm_set_heap_ptr === 'function') {
                    activeWasm.wasm_set_heap_ptr(savedOptionalHeapPtr);
                }
            }
            nativeLookupScratchReusedBytes = retiredScratch?.usedBytes() ?? 0;
        } catch (error) {
            if (!(error instanceof TermBankWasmResourceError)) { throw error; }
            if (savedSpilloverHeapPtr !== 0 && typeof parsed.wasm.wasm_set_heap_ptr === 'function') {
                parsed.wasm.wasm_set_heap_ptr(savedSpilloverHeapPtr);
            }
            // Partial address plans have never written into retired regions.
            nativeLookupIndexScratch = null;
            nativeCompactionScratch = null;
            if (retiredScratch !== null) { ++nativeLookupScratchReuseMisses; }
        }
        if (fusedPlanLayout !== null) {
            const memory = parsed.wasm.memory.buffer;
            fusedStringPlan = {
                stringLengths: new Uint16Array(memory, fusedPlanLayout.stringLengthsOffset, fusedPlanLayout.stringLengthsLength),
                stringOffsets: new Uint32Array(memory, fusedPlanLayout.stringOffsetsOffset, fusedPlanLayout.stringLengthsLength),
                stringHashes: new Uint32Array(memory, fusedPlanLayout.stringHashesOffset, fusedPlanLayout.stringLengthsLength),
                stringsBuffer: new Uint8Array(memory, fusedPlanLayout.stringsOffset, fusedPlanLayout.stringsLength),
                expressionIndexes: new Uint32Array(memory, fusedPlanLayout.expressionIndexesOffset, fusedPlanLayout.expressionIndexesLength),
                readingIndexes: new Uint32Array(memory, fusedPlanLayout.readingIndexesOffset, fusedPlanLayout.expressionIndexesLength),
                readingEqualsExpressionList: new Uint8Array(memory, fusedPlanLayout.readingEqualsOffset, fusedPlanLayout.expressionIndexesLength),
                scoreList: new Int32Array(memory, fusedPlanLayout.scoreOffset, fusedPlanLayout.expressionIndexesLength),
                sequenceList: new Int32Array(memory, fusedPlanLayout.sequenceOffset, fusedPlanLayout.expressionIndexesLength),
            };
        }
    }
    const heap = parsed.wasm === null ? parsed.heap : new Uint8Array(parsed.wasm.memory.buffer);
    const source = parsed.wasm === null ? parsed.source : heap.subarray(parsed.jsonPtr, parsed.jsonPtr + parsed.jsonLength);
    const metas = parsed.wasm === null ?
        parsed.metas :
        new Uint32Array(parsed.wasm.memory.buffer, parsed.metasPtr, rowCount * META_U32_FIELDS);
    const contentMetas = parsed.wasm === null ?
        parsed.contentMetas :
        new Uint32Array(parsed.wasm.memory.buffer, parsed.contentMetasPtr, rowCount * CONTENT_META_U32_FIELDS);
    const contentUniqueIndexes = parsed.contentUniqueIndexesPtr === 0 || parsed.wasm === null ?
        parsed.contentUniqueIndexes :
        new Uint32Array(parsed.wasm.memory.buffer, parsed.contentUniqueIndexesPtr, rowCount);
    const hasContentDedupPlan = contentUniqueIndexes.length === rowCount && contentUniqueCount > 0;
    const mediaHintPresent = parsed.mediaHintPresent !== false;
    const projectMediaHintsOnly = fusedStringPlan !== null && !emitTermByteLists && emitContentSlab;
    // Whole fused groups already have their term field columns. Collect their
    // sparse media representatives as part of mandatory ID validation.
    /** @type {{metas: Uint32Array, rows: number[]}|null} */
    const fusedMedia = hasContentDedupPlan && projectMediaHintsOnly && mediaHintFastScan && mediaHintPresent && normalizedChunkSize >= rowCount ?
        {metas, rows: []} :
        null;
    const contentUniqueRowIndexesPtr = parsed.contentUniqueRowIndexesPtr ?? 0;
    let uniqueRowIndexes = EMPTY_UINT32_ARRAY;
    if (
        hasContentDedupPlan &&
        parsed.wasm !== null &&
        contentUniqueRowIndexesPtr !== 0 &&
        (fusedMedia === null || parsed.mediaHintLateDuplicate !== true)
    ) {
        uniqueRowIndexes = options.borrowWasmUniqueRowIndexes === true ?
            new Uint32Array(parsed.wasm.memory.buffer, contentUniqueRowIndexesPtr, contentUniqueCount) :
            new Uint32Array(new Uint32Array(parsed.wasm.memory.buffer, contentUniqueRowIndexesPtr, contentUniqueCount));
        if (fusedMedia !== null) {
            const mediaMetas = fusedMedia.metas;
            const mediaRows = fusedMedia.rows;
            for (let u = 0; u < contentUniqueCount; ++u) {
                const rowIndex = uniqueRowIndexes[u];
                if (mediaMetas[rowIndex * META_U32_FIELDS + 14] !== 0) {
                    mediaRows.push(rowIndex);
                }
            }
        }
    } else if (hasContentDedupPlan) {
        uniqueRowIndexes = buildContentUniqueRowIndexes(contentUniqueIndexes, contentUniqueCount, fusedMedia);
    }
    const contentDedupPlan = hasContentDedupPlan ?
        {
            uniqueCount: contentUniqueCount,
            sourceRowCount: rowCount,
            uniqueRowIndexes,
            uniqueSignatures: parsed.contentUniqueSignatures,
            // Queued parser results need no storage-resolution scratch. The
            // ordered sink allocates all three columns together on admission.
            resolutionDeferred: true,
            resolvedFlags: EMPTY_UINT8_ARRAY,
            resolvedOffsets: EMPTY_FLOAT64_ARRAY,
            resolvedLengths: EMPTY_UINT32_ARRAY,
            resolvedDictNames: null,
            resolvedUniformDictName: void 0,
            // Canonical scans do not use generic pending-row scratch. The
            // storage owner allocates it only if a chunk takes that fallback.
            pendingEpochs: null,
            pendingIndexes: null,
            nextEpoch: 1,
            nextUnresolvedUniqueIndex: 0,
            persistedLookupRequired: null,
        } :
        null;
    // Exact canonical-content IDs already include glossary, rules and tags.
    // A media requirement needs one representative of that content, while all
    // term rows and their individual expression/reading/score remain intact.
    const seenMediaContent = fusedMedia === null && mediaHintFastScan && mediaHintPresent && contentDedupPlan !== null ?
        new Uint8Array(contentDedupPlan.uniqueCount) :
        null;
    const needsRowProjection = fusedMedia === null && (!projectMediaHintsOnly || (mediaHintFastScan && mediaHintPresent));
    const mediaHintRowsSkipped = projectMediaHintsOnly && mediaHintFastScan && !mediaHintPresent ? rowCount : 0;
    let rowDecodeMs = 0;
    let nativeStringPlanMs = 0;
    let nativeStringPlanChunkCount = 0;
    let nativeStringPlanFallbackChunkCount = 0;
    let nativeLookupIndexEncodeMs = 0;
    let nativeSegmentedLookupSegments = 0;
    let nativeSegmentedLookupFallbacks = segmentedLookup && nativeCompactionScratch === null ? 1 : 0;
    let compactContentMetadataGroups = 0;
    let compactContentMetadataBytesAvoided = 0;
    let chunkDispatchMs = 0;
    /** @type {Promise<void>[]} */
    const pendingDispatches = [];
    let dispatchTail = Promise.resolve();
    let dispatchStopped = false;

    try {
        for (let start = 0, chunkIndex = 0; start < rowCount; start += normalizedChunkSize) {
            const end = Math.min(rowCount, start + normalizedChunkSize);
            const count = end - start;
            /** @type {Uint8Array[]} */
            const expressionBytesList = emitTermByteLists ? new Array(count) : [];
            /** @type {Uint8Array[]} */
            const readingBytesList = emitTermByteLists ? new Array(count) : [];
            const readingEqualsExpressionList = fusedStringPlan === null ?
                new Uint8Array(count) :
                /** @type {Uint8Array} */ (fusedStringPlan.readingEqualsExpressionList).subarray(start, end);
            const scoreList = fusedStringPlan === null ?
                new Float64Array(count) :
                /** @type {Int32Array} */ (fusedStringPlan.scoreList).subarray(start, end);
            /** @type {Int32Array|Float64Array} */
            let sequenceList = fusedStringPlan === null && version >= 3 ?
                new Float64Array(count) :
                (fusedStringPlan === null ?
                    new Int32Array(count) :
                    /** @type {Int32Array} */ (fusedStringPlan.sequenceList).subarray(start, end));
            if (fusedStringPlan !== null && version < 3) { sequenceList.fill(-1); }
            /** @type {Uint8Array[]} */
            const contentBytesList = emitContentSlab ? [] : new Array(count);
            const contentHash1List = emitContentSlab ? new Uint32Array(0) : new Uint32Array(count);
            const contentHash2List = emitContentSlab ? new Uint32Array(0) : new Uint32Array(count);
            const contentMetaList = emitContentSlab ?
                contentMetas.subarray(start * CONTENT_META_U32_FIELDS, end * CONTENT_META_U32_FIELDS) :
                new Uint32Array(0);
            const tNativeStringPlanStart = Date.now();
            const nativeStringPlan = fusedStringPlan === null ?
                (
                    nativeStringPlanScratches.length === 0 || parsed.wasm === null ?
                        null :
                        buildNativeTermStringPlan(
                            parsed.wasm,
                            parsed.jsonPtr,
                            parsed.metasPtr,
                            start,
                            count,
                            nativeStringPlanScratches[chunkIndex % nativeStringPlanScratches.length],
                        )
                ) :
                {
                    stringLengths: fusedStringPlan.stringLengths,
                    stringOffsets: fusedStringPlan.stringOffsets,
                    stringHashes: fusedStringPlan.stringHashes,
                    stringsBuffer: fusedStringPlan.stringsBuffer,
                    expressionIndexes: fusedStringPlan.expressionIndexes.subarray(start, end),
                    readingIndexes: fusedStringPlan.readingIndexes.subarray(start, end),
                };
            if (fusedStringPlan === null) {
                nativeStringPlanMs += Math.max(0, Date.now() - tNativeStringPlanStart);
            }
            if (nativeStringPlan === null) {
                if (nativeStringPlanScratches.length > 0) { ++nativeStringPlanFallbackChunkCount; }
            } else {
                ++nativeStringPlanChunkCount;
            }
            const expressionIndexes = nativeStringPlan?.expressionIndexes ?? new Uint32Array(count);
            const readingIndexes = nativeStringPlan?.readingIndexes ?? new Uint32Array(count);
            /** @type {ReturnType<typeof createTermRecordPreinternedPlanBuilder>|null} */
            const planBuilder = nativeStringPlan === null ? createTermRecordPreinternedPlanBuilder(count * 2) : null;
            /** @type {Array<{index: number, row: ReturnType<typeof decodeParsedTermRowMinimal>}>} */
            const mediaRows = [];
            /** @type {ProjectedMediaReferences|undefined} */
            let batchProjectedMedia;

            const tRowDecodeStart = needsRowProjection || fusedMedia !== null ? Date.now() : 0;
            // Decode only after validation has accepted every canonical ID.
            if (fusedMedia !== null && fusedStringPlan !== null) {
                const fStrings = fusedStringPlan.stringsBuffer;
                const fOffsets = fusedStringPlan.stringOffsets;
                const fLengths = fusedStringPlan.stringLengths;
                const fExprIdx = fusedStringPlan.expressionIndexes;
                const fReadIdx = fusedStringPlan.readingIndexes;
                const fReadEq = fusedStringPlan.readingEqualsExpressionList;
                const fScores = fusedStringPlan.scoreList;
                const fSeqs = fusedStringPlan.sequenceList;
                const canBatchProject = (
                    options.batchProjectFusedMedia === true &&
                    options.projectImagePaths === true &&
                    options.deduplicateProjectedMedia === true &&
                    parsed.wasm !== null &&
                    typeof parsed.wasm.get_media_batch_rows_ptr === 'function' &&
                    typeof parsed.wasm.get_media_batch_spans_ptr === 'function' &&
                    typeof parsed.wasm.project_glossary_image_paths_batch === 'function' &&
                    fusedMedia.rows.length > 0
                );
                let batchProjectionComplete = false;
                if (canBatchProject && parsed.wasm !== null) {
                    // `buildContentUniqueRowIndexes` already emits at most one row per unique content index.
                    const mediaRowsToProject = fusedMedia.rows;
                    const mCount = mediaRowsToProject.length;
                    const rowsPtr = /** @type {() => number} */ (parsed.wasm.get_media_batch_rows_ptr)();
                    const spansPtr = /** @type {() => number} */ (parsed.wasm.get_media_batch_spans_ptr)();
                    const batchProject = /** @type {NonNullable<TermBankWasmExports['project_glossary_image_paths_batch']>} */ (parsed.wasm.project_glossary_image_paths_batch);
                    const batchRowsView = new Uint32Array(parsed.wasm.memory.buffer, rowsPtr, 4096);
                    const batchSpansView = new Uint32Array(parsed.wasm.memory.buffer, spansPtr, 8192);
                    const projectedRowIndexes = new Uint32Array(mCount);
                    const projectedPathEnds = new Uint32Array(mCount);
                    /** @type {string[]} */
                    const projectedPaths = [];
                    /** @type {Set<string>} */
                    const seenPaths = new Set();
                    let projectedCount = 0;
                    let diagByteLen = 0;
                    let failed = false;
                    for (let base = 0; base < mCount && !failed; base += 4096) {
                        const batchLen = Math.min(4096, mCount - base);
                        for (let bi = 0; bi < batchLen; ++bi) {
                            batchRowsView[bi] = mediaRowsToProject[base + bi];
                        }
                        if (batchProject(parsed.jsonPtr, parsed.jsonLength, parsed.metasPtr, rowCount, rowsPtr, batchLen, spansPtr) !== 1) {
                            failed = true;
                            break;
                        }
                        let totalPathBytes = 0;
                        let unescapedCount = 0;
                        for (let bi = 0; bi < batchLen; ++bi) {
                            const spanLenFlags = batchSpansView[bi * 2 + 1];
                            if (spanLenFlags === 0x40000000) { continue; }
                            if (spanLenFlags === 0x20000000) {
                                failed = true;
                                break;
                            }
                            if ((spanLenFlags & 0x80000000) !== 0) {
                                const rawLen = spanLenFlags & 0x7fffffff;
                                if (rawLen < 3) {
                                    failed = true;
                                    break;
                                }
                                totalPathBytes += (rawLen - 2) + 1;
                                ++unescapedCount;
                            }
                        }
                        if (failed) { break; }
                        /** @type {string[]|null} */
                        let decodedPaths = null;
                        if (unescapedCount > 0) {
                            let packedWasmDone = false;
                            if (
                                typeof parsed.wasm.pack_media_batch_unescaped_paths === 'function' &&
                                typeof parsed.wasm.wasm_get_heap_ptr === 'function' &&
                                typeof parsed.wasm.wasm_set_heap_ptr === 'function' &&
                                typeof parsed.wasm.wasm_alloc_no_grow === 'function'
                            ) {
                                const savedPackHeap = parsed.wasm.wasm_get_heap_ptr();
                                try {
                                    const packOutPtr = parsed.wasm.wasm_alloc_no_grow(totalPathBytes);
                                    if (packOutPtr !== 0) {
                                        const packedLen = parsed.wasm.pack_media_batch_unescaped_paths(
                                            parsed.jsonPtr,
                                            parsed.jsonLength,
                                            spansPtr,
                                            batchLen,
                                            packOutPtr,
                                            totalPathBytes,
                                        );
                                        if (packedLen > 0) {
                                            const wasmView = new Uint8Array(parsed.wasm.memory.buffer, packOutPtr, packedLen - 1);
                                            if (wasmView.buffer instanceof ArrayBuffer) {
                                                decodedPaths = textDecoder.decode(wasmView).split('\0');
                                            } else {
                                                if (reusableMediaPackedPaths.byteLength < wasmView.byteLength) {
                                                    let nextCap = Math.max(4096, reusableMediaPackedPaths.byteLength);
                                                    while (nextCap < wasmView.byteLength) { nextCap *= 2; }
                                                    reusableMediaPackedPaths = new Uint8Array(nextCap);
                                                }
                                                reusableMediaPackedPaths.set(wasmView, 0);
                                                decodedPaths = textDecoder.decode(reusableMediaPackedPaths.subarray(0, wasmView.byteLength)).split('\0');
                                            }
                                            packedWasmDone = true;
                                        }
                                    }
                                } finally {
                                    parsed.wasm.wasm_set_heap_ptr(savedPackHeap);
                                }
                            }
                            if (!packedWasmDone) {
                                if (reusableMediaPackedPaths.byteLength < totalPathBytes) {
                                    let nextCap = Math.max(4096, reusableMediaPackedPaths.byteLength);
                                    while (nextCap < totalPathBytes) { nextCap *= 2; }
                                    reusableMediaPackedPaths = new Uint8Array(nextCap);
                                }
                                const packedPaths = reusableMediaPackedPaths;
                                let packedCursor = 0;
                                for (let bi = 0; bi < batchLen; ++bi) {
                                    const spanLenFlags = batchSpansView[bi * 2 + 1];
                                    if ((spanLenFlags & 0x80000000) === 0) { continue; }
                                    const spanStart = batchSpansView[bi * 2];
                                    const innerLen = (spanLenFlags & 0x7fffffff) - 2;
                                    const innerStart = spanStart + 1;
                                    packedPaths.set(source.subarray(innerStart, innerStart + innerLen), packedCursor);
                                    packedCursor += innerLen;
                                    packedPaths[packedCursor++] = 0;
                                }
                                decodedPaths = textDecoder.decode(packedPaths.subarray(0, packedCursor > 0 ? packedCursor - 1 : 0)).split('\0');
                            }
                            if (decodedPaths === null || decodedPaths.length !== unescapedCount) {
                                failed = true;
                                break;
                            }
                        }
                        let unescapedIdx = 0;
                        for (let bi = 0; bi < batchLen; ++bi) {
                            const spanLenFlags = batchSpansView[bi * 2 + 1];
                            if (spanLenFlags === 0x40000000) { continue; }
                            const rowIndex = mediaRowsToProject[base + bi];
                            const c = rowIndex * CONTENT_META_U32_FIELDS;
                            if (contentMetas[c + 1] === 0) {
                                failed = true;
                                break;
                            }
                            const eKey = fExprIdx[rowIndex];
                            const eLen = fLengths[eKey];
                            const rEq = fReadEq[rowIndex] === 1;
                            const rKey = rEq ? eKey : fReadIdx[rowIndex];
                            const rLen = rEq ? eLen : fLengths[rKey];
                            if ((spanLenFlags & 0x80000000) !== 0 || (spanLenFlags >= 3 && spanLenFlags < 0x20000000)) {
                                const path = (spanLenFlags & 0x80000000) !== 0 ?
                                    /** @type {string[]} */ (decodedPaths)[unescapedIdx++] :
                                    decodeJsonStringToken(source, batchSpansView[bi * 2], spanLenFlags);
                                if (!isKnownImageExtensionFast(path) && getImageMediaTypeFromFileName(path) === null) {
                                    failed = true;
                                    break;
                                }
                                if (seenPaths.has(path)) { continue; }
                                seenPaths.add(path);
                                projectedRowIndexes[projectedCount] = rowIndex;
                                projectedPaths.push(path);
                                projectedPathEnds[projectedCount] = projectedPaths.length;
                                diagByteLen += eLen + (rEq ? 0 : rLen);
                                ++projectedCount;
                            } else {
                                const o = rowIndex * META_U32_FIELDS;
                                const gStart = metas[o + 9];
                                const gLen = metas[o + 10];
                                const glossarySlice = source.subarray(gStart, gStart + gLen);
                                const rowPaths = tryCollectStrictGlossaryImagePaths(glossaryJsonDecoder.decode(
                                    glossarySlice.buffer instanceof ArrayBuffer ? glossarySlice : new Uint8Array(glossarySlice),
                                ));
                                if (rowPaths === null || rowPaths.length === 0) {
                                    failed = true;
                                    break;
                                }
                                let addedAny = false;
                                for (const p of rowPaths) {
                                    if (seenPaths.has(p)) { continue; }
                                    seenPaths.add(p);
                                    projectedPaths.push(p);
                                    addedAny = true;
                                }
                                if (addedAny) {
                                    projectedRowIndexes[projectedCount] = rowIndex;
                                    projectedPathEnds[projectedCount] = projectedPaths.length;
                                    diagByteLen += eLen + (rEq ? 0 : rLen);
                                    ++projectedCount;
                                }
                            }
                        }
                    }
                    if (!failed && projectedCount === 0) {
                        batchProjectionComplete = true;
                    } else if (!failed && projectedCount > 0 && Number.isSafeInteger(diagByteLen) && diagByteLen <= 0xffffffff) {
                        /** @type {Uint8Array|null} */
                        let diagBytes = null;
                        /** @type {Uint32Array|null} */
                        let diagSpans = null;
                        if (
                            typeof parsed.wasm.pack_media_diagnostic_keys === 'function' &&
                            fStrings.buffer === parsed.wasm.memory.buffer &&
                            fOffsets.buffer === parsed.wasm.memory.buffer &&
                            fLengths.buffer === parsed.wasm.memory.buffer &&
                            fExprIdx.buffer === parsed.wasm.memory.buffer &&
                            fReadIdx.buffer === parsed.wasm.memory.buffer &&
                            fReadEq.buffer === parsed.wasm.memory.buffer
                        ) {
                            const rowIdxBytesAligned = ((projectedCount * 4) + 7) & ~7;
                            const outBytesAligned = (Math.max(1, diagByteLen) + 7) & ~7;
                            const outSpansBytes = projectedCount * 16;
                            const jsonBaseAligned = ((parsed.jsonPtr + 7) & ~7) >>> 0;
                            const jsonPad = jsonBaseAligned - parsed.jsonPtr;
                            const totalScratchBytes = jsonPad + rowIdxBytesAligned + outBytesAligned + outSpansBytes;
                            const canReuseDeadJson = (
                                parsed.jsonPtr !== 0 &&
                                totalScratchBytes <= parsed.jsonLength &&
                                (jsonBaseAligned + rowIdxBytesAligned + outBytesAligned + outSpansBytes) <= parsed.wasm.memory.buffer.byteLength
                            );
                            const canUseHeapAlloc = (
                                !canReuseDeadJson &&
                                typeof parsed.wasm.wasm_get_heap_ptr === 'function' &&
                                typeof parsed.wasm.wasm_set_heap_ptr === 'function' &&
                                typeof parsed.wasm.wasm_alloc_no_grow === 'function'
                            );
                            const savedHeap = canUseHeapAlloc && typeof parsed.wasm.wasm_get_heap_ptr === 'function' ?
                                parsed.wasm.wasm_get_heap_ptr() :
                                null;
                            try {
                                let rowIdxPtr = 0;
                                let outBytesPtr = 0;
                                let outSpansPtr = 0;
                                if (canReuseDeadJson) {
                                    rowIdxPtr = jsonBaseAligned;
                                    outBytesPtr = rowIdxPtr + rowIdxBytesAligned;
                                    outSpansPtr = outBytesPtr + outBytesAligned;
                                } else if (canUseHeapAlloc && typeof parsed.wasm.wasm_alloc_no_grow === 'function') {
                                    rowIdxPtr = parsed.wasm.wasm_alloc_no_grow(projectedCount * 4);
                                    outBytesPtr = parsed.wasm.wasm_alloc_no_grow(Math.max(1, diagByteLen));
                                    outSpansPtr = parsed.wasm.wasm_alloc_no_grow(outSpansBytes);
                                }
                                if (rowIdxPtr !== 0 && outBytesPtr !== 0 && outSpansPtr !== 0) {
                                    new Uint32Array(parsed.wasm.memory.buffer, rowIdxPtr, projectedCount).set(projectedRowIndexes.subarray(0, projectedCount));
                                    const written = parsed.wasm.pack_media_diagnostic_keys(
                                        rowIdxPtr,
                                        projectedCount,
                                        rowCount,
                                        fExprIdx.byteOffset,
                                        fReadIdx.byteOffset,
                                        fReadEq.byteOffset,
                                        fOffsets.byteOffset,
                                        fLengths.byteOffset,
                                        fLengths.length,
                                        fStrings.byteOffset,
                                        fStrings.byteLength,
                                        outBytesPtr,
                                        diagByteLen,
                                        outSpansPtr,
                                    );
                                    if (written === diagByteLen) {
                                        diagBytes = new Uint8Array(diagByteLen);
                                        diagBytes.set(new Uint8Array(parsed.wasm.memory.buffer, outBytesPtr, diagByteLen));
                                        diagSpans = new Uint32Array(projectedCount * 4);
                                        diagSpans.set(new Uint32Array(parsed.wasm.memory.buffer, outSpansPtr, projectedCount * 4));
                                    }
                                }
                            } finally {
                                if (savedHeap !== null && typeof parsed.wasm.wasm_set_heap_ptr === 'function') {
                                    parsed.wasm.wasm_set_heap_ptr(savedHeap);
                                }
                            }
                        }
                        if (diagBytes === null || diagSpans === null) {
                            diagBytes = new Uint8Array(diagByteLen);
                            diagSpans = new Uint32Array(projectedCount * 4);
                            let diagOffset = 0;
                            for (let pi = 0; pi < projectedCount; ++pi) {
                                const rowIndex = projectedRowIndexes[pi];
                                const eKey = fExprIdx[rowIndex];
                                const eOff = fOffsets[eKey];
                                const eLen = fLengths[eKey];
                                const exprOutOff = diagOffset;
                                if (eLen <= 64) {
                                    for (let k = 0; k < eLen; ++k) { diagBytes[diagOffset + k] = fStrings[eOff + k]; }
                                } else {
                                    diagBytes.set(fStrings.subarray(eOff, eOff + eLen), diagOffset);
                                }
                                diagOffset += eLen;
                                const rEq = fReadEq[rowIndex] === 1;
                                let readOutOff = exprOutOff;
                                let rLen = eLen;
                                if (!rEq) {
                                    const rKey = fReadIdx[rowIndex];
                                    const rOff = fOffsets[rKey];
                                    rLen = fLengths[rKey];
                                    readOutOff = diagOffset;
                                    if (rLen <= 64) {
                                        for (let k = 0; k < rLen; ++k) { diagBytes[diagOffset + k] = fStrings[rOff + k]; }
                                    } else {
                                        diagBytes.set(fStrings.subarray(rOff, rOff + rLen), diagOffset);
                                    }
                                    diagOffset += rLen;
                                }
                                const si = pi * 4;
                                diagSpans[si] = exprOutOff;
                                diagSpans[si + 1] = eLen;
                                diagSpans[si + 2] = readOutOff;
                                diagSpans[si + 3] = rLen;
                            }
                        }
                        batchProjectedMedia = {
                            rowIndexes: projectedCount === projectedRowIndexes.length ? projectedRowIndexes : projectedRowIndexes.slice(0, projectedCount),
                            pathEnds: projectedCount === projectedPathEnds.length ? projectedPathEnds : projectedPathEnds.slice(0, projectedCount),
                            paths: projectedPaths,
                            diagnosticKeys: {bytes: diagBytes, spans: diagSpans, decodedKeys: null},
                        };
                        batchProjectionComplete = true;
                    }
                }
                for (let mi = 0; !batchProjectionComplete && mi < fusedMedia.rows.length; ++mi) {
                    const rowIndex = fusedMedia.rows[mi];
                    const o = rowIndex * META_U32_FIELDS;
                    const eKey = fExprIdx[rowIndex];
                    const eLen = fLengths[eKey];
                    const rEq = fReadEq[rowIndex] === 1;
                    const rKey = rEq ? eKey : fReadIdx[rowIndex];
                    const rLen = rEq ? eLen : fLengths[rKey];
                    // Every JSON escape strictly shortens on UTF-8 decode, so
                    // matching inner byte lengths proves both tokens are unescaped.
                    if (
                        metas[o + 1] === eLen + 2 &&
                        (rEq || metas[o + 3] === rLen + 2)
                    ) {
                        const eOff = fOffsets[eKey];
                        const expressionBytes = fStrings.subarray(eOff, eOff + eLen);
                        const readingBytes = rEq ? expressionBytes : fStrings.subarray(fOffsets[rKey], fOffsets[rKey] + rLen);
                        const c = rowIndex * CONTENT_META_U32_FIELDS;
                        const contentStart = contentOutPtr + contentMetas[c];
                        const contentLength = contentMetas[c + 1];
                        const glossaryStart = metas[o + 9];
                        const seqVal = fSeqs[rowIndex];
                        mediaRows.push({
                            index: rowIndex,
                            row: {
                                expression: '',
                                reading: '',
                                expressionBytes,
                                readingBytes,
                                readingEqualsExpression: rEq,
                                definitionTags: '',
                                rules: '',
                                score: fScores[rowIndex],
                                glossaryJson: '',
                                glossaryJsonBytes: source.subarray(glossaryStart, glossaryStart + metas[o + 10]),
                                glossaryMayContainMedia: true,
                                sequence: version >= 3 && seqVal >= 0 ? seqVal : null,
                                termTags: '',
                                termEntryContentHash1: contentMetas[c + 2] >>> 0,
                                termEntryContentHash2: contentMetas[c + 3] >>> 0,
                                termEntryContentBytes: heap.subarray(contentStart, contentStart + contentLength),
                            },
                        });
                    } else {
                        mediaRows.push({
                            index: rowIndex,
                            row: decodeParsedTermRowMinimal(source, metas, contentMetas, heap, contentOutPtr, version, rowIndex, false, true, true, true, true),
                        });
                    }
                }
            }
            for (let sourceIndex = start, i = 0; needsRowProjection && sourceIndex < end; ++sourceIndex, ++i) {
                const o = sourceIndex * META_U32_FIELDS;
                // Fused columns already contain the final term fields. Only
                // hinted media rows need JavaScript projection in this mode.
                if (projectMediaHintsOnly && metas[o + 14] === 0) { continue; }
                const c = sourceIndex * CONTENT_META_U32_FIELDS;
                if (nativeStringPlan === null) {
                    if (planBuilder === null) {
                        throw new Error('JavaScript term string plan builder is unavailable');
                    }
                    const expressionStart = metas[o + 0];
                    const expressionLength = metas[o + 1];
                    const readingStart = metas[o + 2];
                    const readingLength = metas[o + 3];
                    const expressionTokenBytes = getUnescapedJsonStringTokenBytes(source, expressionStart, expressionLength);
                    const expressionBytes = (
                        expressionTokenBytes ??
                        textEncoder.encode(decodeJsonStringToken(source, expressionStart, expressionLength))
                    );
                    const readingEqualsExpression = (
                        isEmptyJsonStringToken(source, readingStart, readingLength) ||
                        tokenBytesEqual(source, expressionStart, expressionLength, readingStart, readingLength)
                    );
                    const readingTokenBytes = readingEqualsExpression ?
                        EMPTY_UINT8_ARRAY :
                        getUnescapedJsonStringTokenBytes(source, readingStart, readingLength);
                    const readingBytes = readingEqualsExpression ?
                        EMPTY_UINT8_ARRAY :
                        (readingTokenBytes ?? textEncoder.encode(decodeJsonStringToken(source, readingStart, readingLength)));
                    if (emitTermByteLists) {
                        expressionBytesList[i] = expressionBytes;
                        readingBytesList[i] = readingBytes;
                    }
                    readingEqualsExpressionList[i] = readingEqualsExpression ? 1 : 0;
                    expressionIndexes[i] = planBuilder.internStringBytes(expressionBytes);
                    readingIndexes[i] = readingEqualsExpression ?
                        expressionIndexes[i] :
                        planBuilder.internStringBytes(readingBytes);
                } else {
                    const expressionIndex = expressionIndexes[i];
                    const readingIndex = readingIndexes[i];
                    // Escaped and literal tokens can intern to the same UTF-8 key
                    // without being the same raw reading token. Preserve the fused
                    // parser's flag, matching the established JavaScript fallback.
                    const readingEqualsExpression = fusedStringPlan === null ?
                        (
                            readingIndex === expressionIndex &&
                            (
                                isEmptyJsonStringToken(source, metas[o + 2], metas[o + 3]) ||
                                tokenBytesEqual(source, metas[o], metas[o + 1], metas[o + 2], metas[o + 3])
                            )
                        ) :
                        readingEqualsExpressionList[i] === 1;
                    readingEqualsExpressionList[i] = readingEqualsExpression ? 1 : 0;
                    if (emitTermByteLists) {
                        const expressionOffset = nativeStringPlan.stringOffsets[expressionIndex];
                        const expressionLength = nativeStringPlan.stringLengths[expressionIndex];
                        expressionBytesList[i] = nativeStringPlan.stringsBuffer.subarray(
                            expressionOffset,
                            expressionOffset + expressionLength,
                        );
                        if (readingEqualsExpression) {
                            readingBytesList[i] = EMPTY_UINT8_ARRAY;
                        } else {
                            const readingOffset = nativeStringPlan.stringOffsets[readingIndex];
                            const readingLength = nativeStringPlan.stringLengths[readingIndex];
                            readingBytesList[i] = nativeStringPlan.stringsBuffer.subarray(
                                readingOffset,
                                readingOffset + readingLength,
                            );
                        }
                    }
                }
                if (fusedStringPlan === null) {
                    scoreList[i] = decodeJsonNumberToken(source, metas[o + 8]);
                    if (version >= 3) {
                        const sequenceStart = metas[o + 11];
                        const sequence = sequenceStart === U32_NULL ? -1 : decodeJsonSequenceToken(source, sequenceStart);
                        sequenceList[i] = sequence < 0 ? -1 : sequence;
                    } else {
                        sequenceList[i] = -1;
                    }
                }
                if (!emitContentSlab) {
                    const contentOffset = contentMetas[c + 0];
                    const contentLength = contentMetas[c + 1];
                    contentBytesList[i] = heap.subarray(contentOutPtr + contentOffset, contentOutPtr + contentOffset + contentLength);
                    contentHash1List[i] = contentMetas[c + 2] >>> 0;
                    contentHash2List[i] = contentMetas[c + 3] >>> 0;
                }
                if (mediaHintFastScan && metas[o + 14] !== 0) {
                    const uniqueIndex = contentUniqueIndexes[sourceIndex];
                    if (seenMediaContent === null || uniqueIndex >= seenMediaContent.length || seenMediaContent[uniqueIndex] === 0) {
                        if (seenMediaContent !== null && uniqueIndex < seenMediaContent.length) { seenMediaContent[uniqueIndex] = 1; }
                        mediaRows.push({
                            index: i,
                            row: decodeParsedTermRowMinimal(source, metas, contentMetas, heap, contentOutPtr, version, sourceIndex, false, true, true, true, true),
                        });
                    }
                }
            }
            if (needsRowProjection || fusedMedia !== null) {
                rowDecodeMs += Math.max(0, Date.now() - tRowDecodeStart);
            }
            if (sequenceList instanceof Float64Array) {
                let requiresWideSequence = false;
                for (let i = 0; i < sequenceList.length; ++i) {
                    if (sequenceList[i] > 0x7fffffff) {
                        requiresWideSequence = true;
                        break;
                    }
                }
                if (!requiresWideSequence) {
                    sequenceList = Int32Array.from(sequenceList);
                }
            }
            let termRecordPreinternedPlan;
            if (nativeStringPlan === null) {
                if (planBuilder === null) {
                    throw new Error('Term string plan builder is unavailable');
                }
                termRecordPreinternedPlan = planBuilder.buildPlan(expressionIndexes, readingIndexes, count);
            } else {
                termRecordPreinternedPlan = nativeStringPlan;
            }
            /** @type {TermBankColumnChunk} */
            const chunk = {
                rowCount: count,
                contentRowStart: start,
                expressionBytesList,
                readingBytesList,
                readingEqualsExpressionList,
                scoreList,
                sequenceList,
                contentBytesList,
                contentHash1List,
                contentHash2List,
                contentBytesBuffer: emitContentSlab ? heap : void 0,
                contentBytesBaseOffset: emitContentSlab ? contentOutPtr : void 0,
                // Only a complete native group owns the entire encoded slab.
                contentBytesLength: emitContentSlab && parsed.wasm !== null && start === 0 && end === rowCount ?
                    parsed.encodedContentBytes :
                    void 0,
                contentMetaList,
                contentUniqueIndexList: contentDedupPlan === null ? null : contentUniqueIndexes.subarray(start, end),
                contentDedupPlan,
                useResolvedContentReferences: contentDedupPlan !== null,
                termRecordPreinternedPlan,
                ...(typeof batchProjectedMedia === 'undefined' ? {} : {batchProjectedMedia}),
                mediaRows,
            };
            if (
                fusedStringPlan !== null &&
                start === 0 &&
                end === rowCount &&
                parsed.wasm !== null &&
                mediaRows.length === 0
            ) {
                /** @type {Array<{pointer: number, byteLength: number}>} */
                const deadRegions = [];
                if (parsed.jsonPtr > 0 && parsed.jsonLength > 0) {
                    deadRegions.push({pointer: parsed.jsonPtr, byteLength: parsed.jsonLength});
                }
                if (Array.isArray(parsed.retiredLookupScratch)) {
                    for (const region of parsed.retiredLookupScratch) {
                        if (region.pointer > 0 && region.byteLength > 0) {
                            deadRegions.push(region);
                        }
                    }
                }
                if (deadRegions.length > 0) {
                    chunk.retiredScratchRegions = deadRegions;
                }
            }
            let rowsSortedByExpression = false;
            if (
                options.largePlainBalancedBlocks === true &&
                fusedStringPlan !== null &&
                start === 0 &&
                end === rowCount &&
                parsed.wasm !== null &&
                typeof parsed.wasm.sort_fused_chunk_rows_by_expression === 'function' &&
                mediaRows.length === 0 &&
                typeof batchProjectedMedia === 'undefined' &&
                !emitTermByteLists &&
                emitContentSlab &&
                hasContentDedupPlan &&
                contentDedupPlan !== null &&
                !parsed.contentUniqueSignatures &&
                nativeCompactionScratch === null &&
                rowCount >= 512 &&
                rowCount < 0xffff &&
                nativeStringPlan !== null &&
                nativeStringPlan.stringLengths.length >= 64 &&
                nativeStringPlan.stringLengths.length < 0xffff &&
                sequenceList instanceof Int32Array &&
                scoreList instanceof Int32Array
            ) {
                const sortMem = parsed.wasm.memory.buffer;
                const keyCount = nativeStringPlan.stringLengths.length;
                if (
                    nativeStringPlan.stringsBuffer.buffer === sortMem &&
                    nativeStringPlan.stringLengths.buffer === sortMem &&
                    nativeStringPlan.stringOffsets.buffer === sortMem &&
                    nativeStringPlan.expressionIndexes.buffer === sortMem &&
                    nativeStringPlan.readingIndexes.buffer === sortMem &&
                    readingEqualsExpressionList.buffer === sortMem &&
                    sequenceList.buffer === sortMem &&
                    scoreList.buffer === sortMem &&
                    contentMetaList.buffer === sortMem &&
                    contentUniqueIndexes.buffer === sortMem &&
                    uniqueRowIndexes.buffer === sortMem
                ) {
                    const neededSortScratch = Math.max(
                        (keyCount * 18) + 64,
                        (keyCount * 6) + (rowCount * 20) + (contentDedupPlan.uniqueCount * 4) + 128,
                    );
                    let sortScratchPtr = 0;
                    let sortScratchCap = 0;
                    let savedSortHeap = null;
                    const deadJsonAligned = ((parsed.jsonPtr + 7) & ~7) >>> 0;
                    const deadJsonCap = parsed.jsonPtr > 0 && parsed.jsonLength > (deadJsonAligned - parsed.jsonPtr) ?
                        parsed.jsonLength - (deadJsonAligned - parsed.jsonPtr) :
                        0;
                    if (deadJsonCap >= neededSortScratch && deadJsonAligned + neededSortScratch <= sortMem.byteLength) {
                        /** @type {Array<[number, number]>} */
                        const liveViews = [
                            [nativeStringPlan.stringsBuffer.byteOffset, nativeStringPlan.stringsBuffer.byteOffset + nativeStringPlan.stringsBuffer.byteLength],
                            [nativeStringPlan.stringLengths.byteOffset, nativeStringPlan.stringLengths.byteOffset + nativeStringPlan.stringLengths.byteLength],
                            [nativeStringPlan.stringOffsets.byteOffset, nativeStringPlan.stringOffsets.byteOffset + nativeStringPlan.stringOffsets.byteLength],
                            [nativeStringPlan.expressionIndexes.byteOffset, nativeStringPlan.expressionIndexes.byteOffset + nativeStringPlan.expressionIndexes.byteLength],
                            [nativeStringPlan.readingIndexes.byteOffset, nativeStringPlan.readingIndexes.byteOffset + nativeStringPlan.readingIndexes.byteLength],
                            [readingEqualsExpressionList.byteOffset, readingEqualsExpressionList.byteOffset + readingEqualsExpressionList.byteLength],
                            [sequenceList.byteOffset, sequenceList.byteOffset + sequenceList.byteLength],
                            [scoreList.byteOffset, scoreList.byteOffset + scoreList.byteLength],
                            [contentMetaList.byteOffset, contentMetaList.byteOffset + contentMetaList.byteLength],
                            [contentUniqueIndexes.byteOffset, contentUniqueIndexes.byteOffset + contentUniqueIndexes.byteLength],
                            [uniqueRowIndexes.byteOffset, uniqueRowIndexes.byteOffset + uniqueRowIndexes.byteLength],
                        ];
                        const sEnd = deadJsonAligned + neededSortScratch;
                        let overlaps = false;
                        for (const [ls, le] of liveViews) {
                            if (!(sEnd <= ls || deadJsonAligned >= le)) {
                                overlaps = true;
                                break;
                            }
                        }
                        if (!overlaps) {
                            sortScratchPtr = deadJsonAligned;
                            sortScratchCap = deadJsonCap;
                        }
                    }
                    if (
                        sortScratchPtr === 0 &&
                        typeof parsed.wasm.wasm_get_heap_ptr === 'function' &&
                        typeof parsed.wasm.wasm_set_heap_ptr === 'function' &&
                        typeof parsed.wasm.wasm_alloc_no_grow === 'function'
                    ) {
                        savedSortHeap = parsed.wasm.wasm_get_heap_ptr();
                        const allocPtr = parsed.wasm.wasm_alloc_no_grow(neededSortScratch) >>> 0;
                        if (allocPtr !== 0) {
                            sortScratchPtr = allocPtr;
                            sortScratchCap = neededSortScratch;
                        }
                    }
                    if (sortScratchPtr !== 0) {
                        try {
                            const sortStatus = parsed.wasm.sort_fused_chunk_rows_by_expression(
                                nativeStringPlan.stringsBuffer.byteOffset,
                                nativeStringPlan.stringsBuffer.byteLength,
                                nativeStringPlan.stringLengths.byteOffset,
                                nativeStringPlan.stringOffsets.byteOffset,
                                keyCount,
                                nativeStringPlan.expressionIndexes.byteOffset,
                                nativeStringPlan.readingIndexes.byteOffset,
                                readingEqualsExpressionList.byteOffset,
                                sequenceList.byteOffset,
                                scoreList.byteOffset,
                                contentMetaList.byteOffset,
                                contentUniqueIndexes.byteOffset,
                                uniqueRowIndexes.byteOffset,
                                contentDedupPlan.uniqueCount,
                                rowCount,
                                sortScratchPtr,
                                sortScratchCap,
                            );
                            rowsSortedByExpression = sortStatus === 1;
                        } finally {
                            if (savedSortHeap !== null && typeof parsed.wasm.wasm_set_heap_ptr === 'function') {
                                parsed.wasm.wasm_set_heap_ptr(savedSortHeap);
                            }
                        }
                    }
                }
            }
            if (
                options.compactContentMetadata === true && emitContentSlab &&
                start === 0 && end === rowCount && contentDedupPlan !== null &&
                contentDedupPlan.uniqueCount * 2 < rowCount
            ) {
                // Exact native content IDs include all encoded content fields.
                // Transfer one descriptor for each unique value; the existing
                // per-row ID column retains every term's original reference.
                const uniqueMetas = new Uint32Array(contentDedupPlan.uniqueCount * CONTENT_META_U32_FIELDS);
                const uniqueRows = contentDedupPlan.uniqueRowIndexes;
                for (let uniqueIndex = 0; uniqueIndex < uniqueRows.length; ++uniqueIndex) {
                    const sourceOffset = uniqueRows[uniqueIndex] * CONTENT_META_U32_FIELDS;
                    const targetOffset = uniqueIndex * CONTENT_META_U32_FIELDS;
                    uniqueMetas[targetOffset] = contentMetaList[sourceOffset];
                    uniqueMetas[targetOffset + 1] = contentMetaList[sourceOffset + 1];
                    uniqueMetas[targetOffset + 2] = contentMetaList[sourceOffset + 2];
                    uniqueMetas[targetOffset + 3] = contentMetaList[sourceOffset + 3];
                }
                chunk.contentMetaList = uniqueMetas;
                chunk.contentMetaByUniqueIndex = true;
                ++compactContentMetadataGroups;
                compactContentMetadataBytesAvoided += contentMetaList.byteLength - uniqueMetas.byteLength;
            }
            if (
                nativeLookupIndexScratch !== null &&
                parsed.wasm !== null &&
                nativeStringPlan !== null &&
                (fusedStringPlan === null || (start === 0 && end === rowCount))
            ) {
                if (
                    nativeLookupIndexScratch.compactKanaStringsPtr === 0 &&
                    fusedStringPlan !== null &&
                    mediaRows.length === 0 &&
                    parsed.jsonPtr > 0 &&
                    parsed.jsonLength > 0 &&
                    typeof parsed.wasm.compact_kana_encode_string_plan === 'function'
                ) {
                    const ckStrBytes = nativeCompactionScratch === null ? nativeStringPlan.stringsBuffer.byteLength : maxNativeChunkStringBytes;
                    const ckKeyCap = nativeCompactionScratch === null ? nativeStringPlan.stringLengths.length : nativeLookupKeyCapacity;
                    if (ckStrBytes > 0 && ckKeyCap > 0) {
                        const ckBaseAligned = ((parsed.jsonPtr + 7) & ~7) >>> 0;
                        const ckStrAligned = ((ckStrBytes + 7) & ~7) >>> 0;
                        const ckLenAligned = (((ckKeyCap * 2) + 7) & ~7) >>> 0;
                        const ckOffBytes = ckKeyCap * 4;
                        const ckEnd = ckBaseAligned + ckStrAligned + ckLenAligned + ckOffBytes;
                        const memBuf = parsed.wasm.memory.buffer;
                        const stringsDisjoint = (
                            nativeStringPlan.stringsBuffer.buffer !== memBuf ||
                            ckEnd <= nativeStringPlan.stringsBuffer.byteOffset ||
                            ckBaseAligned >= nativeStringPlan.stringsBuffer.byteOffset + nativeStringPlan.stringsBuffer.byteLength
                        );
                        if (
                            stringsDisjoint &&
                            ckEnd <= parsed.jsonPtr + parsed.jsonLength &&
                            ckEnd <= memBuf.byteLength
                        ) {
                            nativeLookupIndexScratch.compactKanaStringsPtr = ckBaseAligned;
                            nativeLookupIndexScratch.compactKanaStringsCapacity = ckStrBytes;
                            nativeLookupIndexScratch.compactKanaLengthsPtr = ckBaseAligned + ckStrAligned;
                            nativeLookupIndexScratch.compactKanaOffsetsPtr = ckBaseAligned + ckStrAligned + ckLenAligned;
                            nativeLookupIndexScratch.compactKanaKeyCapacity = ckKeyCap;
                        }
                    }
                }
                const tLookupIndexStart = safePerformance.now();
                const segments = nativeCompactionScratch === null ?
    null :
    encodeNativeTermLookupSegments(
        parsed.wasm,
        nativeStringPlan,
        readingEqualsExpressionList,
        sequenceList,
        count,
        nativeLookupIndexScratch,
        nativeCompactionScratch,
        options.omitPreparedPlanStrings === true,
        options.prepareLookupRoute === true,
        options.compressLookupKeys ?? null,
        options.compactStorageTarget === true,
        options.balancedStorageTarget === true,
        options.compressLookupKeyBatch ?? null,
        options.fastLookupZstd === true,
    );
                const bytes = nativeCompactionScratch === null ?
    encodeNativeTermLookupIndex(
        parsed.wasm,
        nativeStringPlan,
        readingEqualsExpressionList,
        sequenceList,
        count,
        nativeLookupIndexScratch,
        options.compressLookupKeys ?? null,
        options.compactStorageTarget === true,
        options.balancedStorageTarget === true,
        options.compressLookupKeyBatch ?? null,
        options.largePlainBalancedBlocks === true,
        rowsSortedByExpression,
        options.fastLookupZstd === true,
    ) :
    null;
                const elapsedMs = Math.max(0, safePerformance.now() - tLookupIndexStart);
                if (segments !== null) {
                    chunk.preparedLookupIndexes = segments;
                    chunk.preparedLookupIndexEncodeMs = elapsedMs;
                    nativeSegmentedLookupSegments += segments.size;
                } else if (bytes !== null) {
                    const omitDerived = bytes.byteLength >= 16 &&
                    new DataView(bytes.buffer, bytes.byteOffset + 12, 4).getUint32(0, true) === 0;
                    const routeFilter = (options.prepareLookupRoute === true || omitDerived) ?
                        (buildTermLookupFilterNative(parsed.wasm, nativeStringPlan.stringHashes, nativeLookupIndexScratch.outputPtr, nativeLookupIndexScratch.outputCapacity) ?? buildTermLookupFilter(nativeStringPlan.stringHashes)) :
                        null;
                    const leadByteMask = (options.prepareLookupRoute === true || omitDerived) ?
                        (buildTermLookupLeadByteMaskNative(parsed.wasm, nativeStringPlan.stringsBuffer, nativeStringPlan.stringOffsets, nativeStringPlan.stringLengths, nativeLookupIndexScratch.outputPtr, nativeLookupIndexScratch.outputCapacity) ?? buildTermLookupLeadByteMask(nativeStringPlan.stringsBuffer, nativeStringPlan.stringOffsets, nativeStringPlan.stringLengths)) :
                        null;
                    chunk.preparedLookupIndexes = new Map([
                        [`0:${count}`, {
                            bytes,
                            preinternedPlan: termRecordPreinternedPlan,
                            ...(routeFilter !== null ? {routeFilter} : {}),
                            ...(leadByteMask !== null ? {leadByteMask} : {}),
                        }],
                    ]);
                    chunk.preparedLookupIndexEncodeMs = elapsedMs;
                } else if (nativeCompactionScratch !== null) {
                    ++nativeSegmentedLookupFallbacks;
                }
                if (nativeLookupScratchReusedBytes > 0 && (segments !== null || bytes !== null)) {
                    ++nativeLookupScratchReuseGroups;
                }
                // Count failed native work too; worker fallback adds its own time.
                nativeLookupIndexEncodeMs += elapsedMs;
            }
            ++chunkIndex;
            const progress = {processedRows: end, totalRows: rowCount, chunkIndex, chunkCount};
            const invokeColumnChunk = async () => {
                if (dispatchStopped) { return; }
                const tDispatchStart = Date.now();
                const result = onChunk(chunk, progress);
                await result;
                chunkDispatchMs += Math.max(0, Date.now() - tDispatchStart);
            };
            const promise = pendingDispatches.length === 0 ? invokeColumnChunk() : dispatchTail.then(invokeColumnChunk);
            void promise.catch(() => {});
            dispatchTail = promise;
            pendingDispatches.push(promise);
            if (pendingDispatches.length >= maxPendingChunks) {
                await /** @type {Promise<void>} */ (pendingDispatches.shift());
            }
        }
        await Promise.all(pendingDispatches);
    } catch (error) {
        // String-plan or column projection failure must retain ownership until
        // every already-started sink settles. The tail includes callbacks which
        // backpressure removed from pendingDispatches as well as queued work.
        dispatchStopped = true;
        await dispatchTail.catch(() => {});
        throw error;
    }
    lastTermBankWasmParseProfile = {
        experiments,
        fusedParseAttempts: parsed.fusedParseAttempts ?? 0,
        fusedParseFallbacks: parsed.fusedParseFallbacks ?? 0,
        discardedFusedParseMs: parsed.discardedFusedParseMs ?? 0,
        discardedFusedRows: parsed.discardedFusedRows ?? 0,
        bankSpanCount: parsed.bankSpanCount ?? 0,
        escapedKeyDecodeCount: parsed.escapedKeyDecodeCount ?? 0,
        validatedGlossaryReuseCount: parsed.validatedGlossaryReuseCount ?? 0,
        globalExactContentReuseCount: parsed.globalExactContentReuseCount ?? 0,
        fastGlossaryNormalizationCount: parsed.fastGlossaryNormalizationCount ?? 0,
        fastGlossaryNormalizationFallbackCount: parsed.fastGlossaryNormalizationFallbackCount ?? 0,
        fusedSingleBankGroups: parsed.fusedSingleBankGroups ?? 0,
        maxWasmHeapBytes: parsed.wasm?.memory.buffer.byteLength ?? 0,
        bufferSetupMs,
        allocationMs: parsed.allocationMs,
        nativeStringPlanAllocationMs,
        copyJsonMs: parsed.copyJsonMs,
        parseBankMs: parsed.parseBankMs,
        encodeContentMs: parsed.encodeContentMs,
        recentContentDedupHitCount: parsed.recentContentDedupHitCount ?? 0,
        rowDecodeMs,
        mediaHintRowsSkipped,
        nativeStringPlanMs,
        nativeStringPlanChunkCount,
        nativeStringPlanFallbackChunkCount,
        nativeLookupScratchReusedBytes,
        compactContentMetadataGroups,
        compactContentMetadataBytesAvoided,
        nativeLookupScratchReuseGroups,
        nativeLookupScratchReuseMisses,
        nativeSegmentedLookupSegments,
        nativeSegmentedLookupFallbacks,
        lookupIndexPrepareMs: nativeLookupIndexEncodeMs,
        lookupIndexCompactMs: 0,
        lookupIndexEncodeMs: nativeLookupIndexEncodeMs,
        chunkDispatchMs,
        rowCount,
        metaCapacity,
        metaAllocatedBytes: metaCapacity * META_U32_FIELDS * 4,
        encodedContentBytes: parsed.encodedContentBytes,
        contentCapacity,
        initialContentBytesPerRow: parsed.initialContentBytesPerRow,
        chunkCount,
        chunkSize: rowCount === 0 ? 0 : normalizedChunkSize,
        maxPendingChunks,
        minimalDecode: true,
        includeContentMetadata: true,
        copyContentBytes: false,
        reuseExpressionForReadingDecode: true,
        skipTagRuleDecode: true,
        lazyGlossaryDecode: true,
        mediaHintFastScan,
    };
}

/**
 * Make one bounded, dictionary-independent input for the empty-profile pool.
 * A mix of plain and structured glossaries reaches the fused parser, paired
 * lookup keys and columnar packer without reading any user archive.
 * @returns {Promise<CompressedTermBankSource|null>}
 */
export async function createFirstImportWarmupSource() {
    if (typeof CompressionStream !== 'function') { return null; }
    // Cover adjacent duplicate clusters with media hints (VNDB), content-first
    // compact glossary lists with non-empty rules/termTags (JMdict), multi-section
    // content-first SC with kana refs (JMdict), and plain string arrays with
    // equal/empty readings (JMnedict). 4,800 rows (> 4,096 keys) reach
    // term_lookup_sort_prefixes, reuse_format3_tail, parse_adjacent_variant,
    // compact_kana, MBR6 termTags, media batch projection, and Zstd L2/L3.
    const defTags = ['n', 'v5', 'v1', 'adj-i', 'adj-na', 'adv', 'exp', 'n-t', 'vs', 'prt'];
    const ruleTags = ['', 'v5', 'v1', 'adj-i'];
    const termTags = ['', 'news', 'ichi', 'P'];
    const rows = Array.from({length: 4800}, (_, i) => {
        const dt = defTags[i % defTags.length];
        const rl = ruleTags[i & 3];
        const tt = termTags[(i >>> 2) & 3];
        const g = i & 31;
        if (i < 1200) {
            const cid = i >> 3;
            return `["人名試験漢字表記語彙確認項目見出し標本語例漢字表記確認項目語彙見出し標${i}","じんめいしけんかんじひょうきごいかくにんこうもくみだしひょうほんごれい${i}","${dt}","${rl}",0,[{"type": "structured-content", "content": [{"tag": "div", "data": {"content": "glossary"}, "content": [{"tag": "ul", "content": [{"tag": "li", "content": [{"tag": "span", "lang": "en", "content": "character description text block with enough length to pass validated glossary reuse threshold ${cid}"}, {"tag": "img", "path": "img/cc${cid + 1}.webp"}]}]}]}]}],0,""]`;
        }
        if (i < 2400) {
            if ((i & 1) === 0) {
                return `["日本語の読み方確認表現標本見出し語例${i}","にほんごのよみかたかくにんひょうげんひょうほんみだしごれいけんさくよみがなあ${i}","${dt}","${rl}",42,[{"content":{"content":[{"content":"g ${g}","tag":"li"},{"content":"h ${g}","tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}],${i},"${tt}"]`;
            }
            return `["日本語の読み方確認表現標本見出し語例${i}","にほんごのよみかたかくにんひょうげんひょうほんみだしごれいけんさくよみがなあ${i}","${dt}","${rl}",42,[{"content":{"content":{"content":"single gloss text ${g}","tag":"li"},"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}],${i},"${tt}"]`;
        }
        if (i < 3600) {
            return `["確認単語辞書見出し項目標本語彙表現語例${i}","かくにんたんごじしょみだしこうもくひょうほんごいひょうげんごれいけんさくあ${i}","${dt}","${rl}",100,[{"content":[{"content":{"content":"かな説明項目${g}","tag":"li"},"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},{"content":{"content":["see: ",{"content":"かな見出","href":"?query=かな見出\\u0026wildcards=off","lang":"ja","tag":"a"}],"tag":"li"},"data":{"content":"references"},"lang":"en","style":{"listStyleType":"'➡️ '"},"tag":"ul"}],"type":"structured-content"}],${i},"${tt}"]`;
        }
        const expr = `人名固有名詞標本確認漢字項目語彙${i}`;
        const read = (i & 1) === 0 ? expr : '';
        return `["${expr}","${read}","${dt}","",0,["Name ${i}"],${5000000 + i},""]`;
    });
    const bank = new Blob(['[', rows.join(','), ']']);
    // Gzip supplies the CRC32 needed by the same checked raw DEFLATE path
    // as a ZIP entry. Only accept the fixed header with no optional fields.
    const stream = bank.stream().pipeThrough(new CompressionStream('gzip'));
    const gzip = new Uint8Array(await new Response(stream).arrayBuffer());
    if (gzip.length <= 18 || gzip[0] !== 31 || gzip[1] !== 139 || gzip[2] !== 8 || gzip[3] !== 0) { return null; }
    const trailer = new DataView(gzip.buffer, gzip.length - 8);
    if (trailer.getUint32(4, true) !== bank.size) { return null; }
    const bytes = gzip.subarray(10, -8);
    return {bytes, compressionMethod: 8, compressedSize: bytes.length, uncompressedSize: bank.size, signature: trailer.getUint32(0, true)};
}

class ParallelTermBankParserPool {
    constructor() {
        /** @type {Promise<{workers: Worker[]}>|null} */
        this._workersPromise = null;
        /** @type {Worker[]|null} */
        this._resolvedWorkers = null;
        /** @type {AbortController|null} */
        this._workerCreationAbortController = null;
        /** @type {number} */
        this._workerCount = 0;
        /** @type {{done: Promise<void>, resolveDone: (value: void|PromiseLike<void>) => void, retired: boolean}|null} */
        this._activeRun = null;
        /** @type {Set<Worker>} */
        this._retiredWorkers = new Set();
        /** @type {Promise<void>|null} */
        this._disposalPromise = null;
        /** @type {boolean} */
        this._disposalRequested = false;
        /** @type {number} */
        this._disposalGeneration = 0;
    }

    /**
     * @param {import('dictionary-importer').ImportExperiments} [options]
     * @param {boolean} [firstImport]
     * @returns {Promise<boolean>}
     */
    async prewarm(options = {}, firstImport = false) {
        // A sink callback may await prewarm. Waiting for that same run to drain
        // would deadlock after retirement invalidates its reusable worker set.
        if (this._activeRun?.retired === true) { return false; }
        const disposalGeneration = this._disposalGeneration;
        const workerCount = getParallelTermBankParserWorkerCount(options);
        try {
            if (this._disposalRequested) {
                const activeRun = this._activeRun;
                if (activeRun !== null) { await activeRun.done; }
                await this._disposeIdleWorkers();
            }
            if (disposalGeneration !== this._disposalGeneration) { return false; }
            if (this._activeRun !== null && this._workerCount !== workerCount) { return false; }
            const starting = this._workersPromise === null;
            const {workers} = await this._getWorkers(workerCount, disposalGeneration);
            if (firstImport && starting && this._activeRun === null && this._resolvedWorkers === workers) {
                // Never hold worker readiness or a real import on compression.
                // A lease, cancellation or replacement wins the race.
                void createFirstImportWarmupSource().then((source) => {
                    if (source === null || this._activeRun !== null || this._resolvedWorkers !== workers ||
                    disposalGeneration !== this._disposalGeneration) { return; }
                    // Workers share compiled WASM code. Warm up to 8 workers so
                    // 4- and 8-vCPU runners finish TurboFan tier-up before import.
                    const warmTargets = workers.slice(0, Math.min(workers.length, 10));
                    for (const worker of warmTargets) {
                        worker.postMessage({type: 'warm-first-import', source, passes: 6});
                    }
                }).catch(() => {});
            }
            return disposalGeneration === this._disposalGeneration;
        } catch (_) {
            if (disposalGeneration === this._disposalGeneration && this._activeRun === null) {
                await this._disposeIdleWorkers();
            }
            return false;
        }
    }

    /**
     * @param {number} workerCount
     * @returns {ParallelTermBankParserPoolLease|null}
     */
    acquireRun(workerCount) {
        if (this._activeRun !== null || this._disposalPromise !== null) { return null; }
        /** @type {(value: void|PromiseLike<void>) => void} */
        let resolveDone = () => {};
        const owner = {
            done: new Promise((resolve) => { resolveDone = resolve; }),
            resolveDone,
            retired: false,
        };
        this._activeRun = owner;
        let released = false;
        /** @type {Worker[]|null} */
        let runWorkers = null;
        return {
            getWorkers: async () => {
                if (released || owner.retired || this._activeRun !== owner) {
                    throw new Error('Parallel term-bank parser run no longer owns the worker pool');
                }
                const result = await this._getWorkers(workerCount);
                runWorkers = result.workers;
                return result;
            },
            getReadyWorkers: () => {
                if (
                    released || owner.retired || this._activeRun !== owner ||
                    this._disposalPromise !== null || this._disposalRequested ||
                    this._workerCount !== workerCount || this._resolvedWorkers === null
                ) {
                    return null;
                }
                runWorkers = this._resolvedWorkers;
                return runWorkers;
            },
            retire: (worker) => {
                if (
                    released || this._activeRun !== owner || runWorkers === null ||
                    !runWorkers.includes(worker) || this._retiredWorkers.has(worker)
                ) { return false; }
                if (!owner.retired) {
                    owner.retired = true;
                    ++this._disposalGeneration;
                }
                this._disposalRequested = true;
                worker.terminate();
                this._retiredWorkers.add(worker);
                return true;
            },
            release: async (keepWorkers) => {
                if (released) { return; }
                released = true;
                if (this._activeRun !== owner) { return; }
                this._activeRun = null;
                owner.resolveDone();
                if (!keepWorkers || this._disposalRequested) {
                    this._disposalRequested = false;
                    await this._disposeIdleWorkers();
                }
            },
        };
    }

    /** Releases parser heaps without terminating an active run. */
    async dispose() {
        ++this._disposalGeneration;
        const activeRun = this._activeRun;
        if (activeRun !== null) {
            this._disposalRequested = true;
            await activeRun.done;
        }
        await this._disposeIdleWorkers();
    }

    /**
     * @param {number} workerCount
     * @param {number|null} [expectedDisposalGeneration]
     * @returns {Promise<{workers: Worker[]}>}
     */
    async _getWorkers(workerCount, expectedDisposalGeneration = null) {
        const disposalPromise = this._disposalPromise;
        if (disposalPromise !== null) { await disposalPromise; }
        if (
            expectedDisposalGeneration !== null &&
            expectedDisposalGeneration !== this._disposalGeneration
        ) {
            throw createParallelParserCancellationError();
        }
        if (this._workersPromise !== null && this._workerCount !== workerCount) {
            if (expectedDisposalGeneration !== null && this._activeRun !== null) {
                throw createParallelParserCancellationError();
            }
            await this._terminateCurrentWorkers();
            if (
                expectedDisposalGeneration !== null &&
                expectedDisposalGeneration !== this._disposalGeneration
            ) {
                throw createParallelParserCancellationError();
            }
        }
        if (this._workersPromise === null) {
            const abortController = new AbortController();
            this._workerCreationAbortController = abortController;
            this._workerCount = workerCount;
            this._workersPromise = createParallelParserWorkers(abortController, workerCount);
        }
        const promise = this._workersPromise;
        const abortController = this._workerCreationAbortController;
        let workers;
        try {
            workers = await promise;
            if (this._workersPromise === promise) {
                this._resolvedWorkers = workers.workers;
            }
        } catch (error) {
            if (this._workersPromise === promise) {
                this._workersPromise = null;
                this._resolvedWorkers = null;
                this._workerCount = 0;
                if (this._workerCreationAbortController === abortController) {
                    this._workerCreationAbortController = null;
                }
            }
            throw error;
        }
        if (
            expectedDisposalGeneration !== null &&
            expectedDisposalGeneration !== this._disposalGeneration
        ) {
            throw createParallelParserCancellationError();
        }
        return workers;
    }

    /** @returns {Promise<void>} */
    async _disposeIdleWorkers() {
        if (this._activeRun !== null) {
            this._disposalRequested = true;
            await this._activeRun.done;
        }
        await this._terminateCurrentWorkers();
    }

    /** @returns {Promise<void>} */
    async _terminateCurrentWorkers() {
        if (this._disposalPromise !== null) {
            await this._disposalPromise;
            return;
        }
        const workersPromise = this._workersPromise;
        const abortController = this._workerCreationAbortController;
        const retiredWorkers = this._retiredWorkers;
        this._workersPromise = null;
        this._resolvedWorkers = null;
        this._workerCount = 0;
        this._workerCreationAbortController = null;
        this._retiredWorkers = new Set();
        abortController?.abort();
        if (workersPromise === null) { return; }

        const disposalPromise = (async () => {
            try {
                const {workers} = await workersPromise;
                for (const worker of workers) {
                    if (!retiredWorkers.has(worker)) { worker.terminate(); }
                }
            } catch (_) {
                // Worker creation terminates any workers it initialized before failing.
            }
        })();
        this._disposalPromise = disposalPromise;
        try {
            await disposalPromise;
        } finally {
            if (this._disposalPromise === disposalPromise) {
                this._disposalPromise = null;
            }
        }
    }
}

class ParallelTermBankPipelineRun {
    /**
     * @param {ParallelTermBankSource[]} sources
     * @param {ParallelTermBankSource[][]} groups
     * @param {number} totalBytes
     * @param {number} version
     * @param {((chunk: TermBankColumnChunk, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void)|null} onChunk
     * @param {Record<string, unknown>} options
     * @param {() => boolean} shouldCancel
     * @param {ParallelTermBankParserPoolLease} poolLease
     * @param {number} pipelineGroupsPerWorker
     * @param {boolean} overlapFirstCompressedGroup
     * @param {boolean} retireWorkers
     */
    constructor(sources, groups, totalBytes, version, onChunk, options, shouldCancel, poolLease, pipelineGroupsPerWorker, overlapFirstCompressedGroup, retireWorkers) {
        /** @type {ParallelTermBankSource[]} */
        this._sources = sources;
        /** @type {ParallelTermBankSource[][]} */
        this._groups = groups;
        /** @type {number} */
        this._totalBytes = totalBytes;
        /** @type {number} */
        this._version = version;
        /** @type {((chunk: TermBankColumnChunk, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void)|null} */
        this._onChunk = onChunk;
        const largeProjectedImport = options.projectImagePaths === true && totalBytes >= OWNED_PROJECTED_CONTENT_MIN_SOURCE_BYTES;
        const {shouldPrecompressTermContent, onPipelineStarted, onWorkersDraining, directBlobSource, ...cloneableOptions} = options;
        /** @type {(() => boolean)|null} */
        this._shouldPrecompressTermContent = typeof shouldPrecompressTermContent === 'function' ?
            /** @type {() => boolean} */ (shouldPrecompressTermContent) :
            null;
        /** @type {(() => Promise<void>|void)|null} */
        this._onPipelineStarted = typeof onPipelineStarted === 'function' ?
            /** @type {() => Promise<void>|void} */ (onPipelineStarted) :
            null;
        /** @type {(() => void)|null} */
        this._onWorkersDraining = typeof onWorkersDraining === 'function' ?
            /** @type {() => void} */ (onWorkersDraining) :
            null;
        /** @type {boolean} */
        this._workersDrainingNotified = false;
        const candidateDirectBlobSource = /** @type {import('./term-bank-source-pipeline.js').DirectTermBankBlobSource|null|undefined} */ (directBlobSource);
        const canUseDirectBlobSource = (
            candidateDirectBlobSource !== null &&
            typeof candidateDirectBlobSource === 'object' &&
            candidateDirectBlobSource.archive instanceof Blob &&
            sources.length > 0 &&
            sources.every((source) => typeof source.directEntry === 'object' && source.directEntry !== null)
        );
        /** @type {Blob|null} */
        this._directBlobArchive = canUseDirectBlobSource ? candidateDirectBlobSource.archive : null;
        /** @type {number} */
        this._directRunId = canUseDirectBlobSource ? nextDirectBlobRunId++ : 0;
        const pipelineDoubleBuffer = cloneableOptions.precompressTermContentBlocks === true;
        /** @type {boolean} */
        this._pipelineDoubleBuffer = pipelineDoubleBuffer;
        const allowFusedSingleBank = (
            cloneableOptions.experimentalFusedSingleBank === true ||
            ((overlapFirstCompressedGroup || pipelineDoubleBuffer) && cloneableOptions.experimentalSkipFusedParse !== true)
        );
        const largePlainBalancedBlocks = cloneableOptions.largePlainBalancedBlocks ?? (
            totalBytes >= 512 * 1024 * 1024 &&
            cloneableOptions.mediaHintFastScan !== true
        );
        const fastLookupZstd = cloneableOptions.fastLookupZstd ?? (
            !largePlainBalancedBlocks &&
            cloneableOptions.mediaHintFastScan !== true &&
            totalBytes < 512 * 1024 * 1024
        );
        /** @type {Record<string, unknown>} */
        this._options = {
            ...cloneableOptions,
            ...snapshotTermBankExperiments(cloneableOptions),
            ownContentBytes: largeProjectedImport,
            experimentalNativeEscapedKeys: cloneableOptions.experimentalNativeEscapedKeys === true || largeProjectedImport,
            experimentalFusedSingleBank: allowFusedSingleBank,
            compactStorageTarget: cloneableOptions.compactStorageTarget ?? (totalBytes >= 96 * 1024 * 1024 && totalBytes <= 256 * 1024 * 1024 && cloneableOptions.mediaHintFastScan !== true),
            balancedStorageTarget: cloneableOptions.balancedStorageTarget ?? (
                totalBytes <= 1536 * 1024 * 1024 &&
                (
                    totalBytes > 256 * 1024 * 1024 ||
                    (cloneableOptions.mediaHintFastScan === true && totalBytes >= 64 * 1024 * 1024)
                )
            ),
            rawColumnarInitialWrite: cloneableOptions.rawColumnarInitialWrite ?? (
                totalBytes >= RAW_COLUMNAR_INITIAL_WRITE_MIN_SOURCE_BYTES &&
                totalBytes < FULL_SINK_LEAD_MAX_SOURCE_BYTES
            ),
            largePlainBalancedBlocks,
            fastLookupZstd,
            ...(pipelineDoubleBuffer ? {forbidBorrowedMemory: true} : {}),
        };
        /** @type {Record<string, unknown>} */
        this._optionsWithoutPrecompress = pipelineDoubleBuffer ?
            {...this._options, precompressTermContentBlocks: false} :
            this._options;
        /** @type {() => boolean} */
        this._shouldCancel = shouldCancel;
        /** @type {ParallelTermBankParserPoolLease} */
        this._poolLease = poolLease;
        /** @type {boolean} */
        this._retireWorkers = retireWorkers;
        /** @type {number} */
        this._retiredWorkerCount = 0;
        /** @type {boolean} */
        this._overlapFirstCompressedGroup = overlapFirstCompressedGroup;
        /** @type {number} */
        this._pipelineGroupsPerWorker = pipelineGroupsPerWorker;
        /** @type {Array<{promise: Promise<{chunk: TermBankColumnChunk|null, profile: NonNullable<typeof lastTermBankWasmParseProfile>|null, error: unknown, finishedAt: number, rowCount: number, sourceBytes: number, ownedContentBytes?: number, uncompressedOwnedContentBytes?: number, consume: (() => void)|null}>, resolve: (value: {chunk: TermBankColumnChunk|null, profile: NonNullable<typeof lastTermBankWasmParseProfile>|null, error: unknown, finishedAt: number, rowCount: number, sourceBytes: number, ownedContentBytes?: number, uncompressedOwnedContentBytes?: number, consume: (() => void)|null}) => void}>} */
        this._resultSlots = [];
        /** @type {Set<() => void>} */
        this._pendingResultConsumers = new Set();
        /** @type {Promise<void>[]} */
        this._workerLoops = [];
        /** @type {Error|null} */
        this._error = null;
        /** @type {boolean} */
        this._failed = false;
        /** @type {boolean} */
        this._keepWorkers = false;
        /** @type {number} */
        this._startedAt = safePerformance.now();
        /** @type {number} */
        this._nextSinkGroupIndex = 0;
        /** @type {number} */
        this._nextWorkerGroupIndex = 0;
        /** @type {number} First group not yet started, including during worker startup. */
        this._nextSourceActivationGroupIndex = 0;
        /** @type {number} */
        this._maxLeadGroups = 1;
        /** @type {number} */
        this._fullLeadGroups = 1;
        /** @type {number} */
        this._ownedContentBytes = 0;
        /** @type {number} */
        this._queuedOwnedContentBytes = 0;
        /** @type {number} */
        this._queuedUncompressedOwnedContentBytes = 0;
        /** @type {number} */
        this._peakQueuedOwnedContentBytes = 0;
        /** @type {Set<() => void>} */
        this._leadWaiters = new Set();
        /** @type {number} */
        this._initialDispatchCount = 0;
        /** @type {number} */
        this._initialDispatchTarget = 0;
        /** @type {(() => void)|null} */
        this._resolveInitialDispatch = null;
        /** @type {Promise<Worker[]>|null} */
        this._backgroundPromise = null;
        /** @type {boolean} */
        this._finished = false;
    }

    /** Begins worker acquisition and parallel parsing before the ordered sink attaches. */
    startBackground() {
        if (this._backgroundPromise !== null) { return; }
        this._createSlots();
        const launchWorkers = (/** @type {Worker[]} */ workers) => {
            this._throwIfStopped();
            // The compressed source path is admitted and its workers are ready.
            // Overlap the best-effort scanner load with the first parse group.
            if (this._overlapFirstCompressedGroup && this._options.precompressTermContentBlocks !== true && this._shouldPrecompressTermContent?.() !== true) {
                void compileCanonicalScanModule().catch(() => {});
            }
            const fullLeadGroups = Math.max(1, workers.length * this._pipelineGroupsPerWorker);
            this._fullLeadGroups = fullLeadGroups;
            const allowFullSinkLead = (
                this._options.precompressTermContentBlocks === true &&
                this._totalBytes <= FULL_SINK_LEAD_MAX_SOURCE_BYTES &&
                this._shouldPrecompressTermContent?.() !== false
            );
            const prestartLeadGroups = Math.max(1, workers.length * (this._pipelineDoubleBuffer ? 2 : 1));
            this._maxLeadGroups = this._onChunk === null ?
                Math.min(fullLeadGroups, prestartLeadGroups) :
                (allowFullSinkLead ? Math.max(fullLeadGroups, this._groups.length) : fullLeadGroups);
            this._activateLeadSources();
            this._initialDispatchCount = 0;
            this._initialDispatchTarget = Math.min(workers.length, this._groups.length);
            this._workerLoops = workers.map((worker) => this._runWorkerLoop(worker));
            return workers;
        };
        const readyWorkers = this._poolLease.getReadyWorkers?.() ?? null;
        if (readyWorkers !== null) {
            try {
                this._backgroundPromise = Promise.resolve(launchWorkers(readyWorkers));
            } catch (error) {
                this._backgroundPromise = Promise.reject(error);
            }
            void this._backgroundPromise.catch(() => {});
            return;
        }
        this._backgroundPromise = (async () => {
            // Begin the first few byte-balanced groups before worker startup.
            // This overlaps wave-1 ZIP reads with module compilation and
            // worker readiness without opening every group early.
            if (this._overlapFirstCompressedGroup) {
                this._throwIfStopped();
                this._maxLeadGroups = Math.min(4, Math.max(1, this._groups.length - 1));
                this._activateLeadSources();
            }
            const [{workers}] = await waitForParallelWork(
                [this._poolLease.getWorkers()],
                () => this._pipelineShouldCancel(),
            );
            return launchWorkers(workers);
        })();
        void this._backgroundPromise.catch(() => {});
    }

    /**
     * Drains bounded microtasks so already-resolved Wave-1 sources post to warm
     * parser workers before synchronous DB setup blocks the coordinator thread.
     * Never blocks waiting on pending async I/O or cold worker startup.
     * @returns {Promise<void>}
     */
    async flushInitialDispatch() {
        for (let i = 0; i < 12; ++i) {
            if (
                this._failed ||
                (this._initialDispatchTarget > 0 && this._initialDispatchCount >= this._initialDispatchTarget)
            ) {
                return;
            }
            await Promise.resolve();
        }
    }

    /**
     * Attaches the ordered sink (if not already provided) and drains the pipeline.
     * @param {((chunk: TermBankColumnChunk, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void)|null} [onChunk]
     * @param {(() => Promise<void>|void)|null} [onPipelineStarted]
     * @param {(() => boolean)|null} [shouldPrecompressTermContent]
     * @param {(() => boolean)|null} [shouldCancel]
     * @param {boolean} [retireWorkers]
     * @param {(() => void)|null} [onWorkersDraining]
     * @returns {Promise<boolean>}
     */
    async finishWithSink(onChunk = null, onPipelineStarted = null, shouldPrecompressTermContent = null, shouldCancel = null, retireWorkers = false, onWorkersDraining = null) {
        if (onChunk !== null) { this._onChunk = onChunk; }
        if (onPipelineStarted !== null) { this._onPipelineStarted = onPipelineStarted; }
        if (shouldPrecompressTermContent !== null) { this._shouldPrecompressTermContent = shouldPrecompressTermContent; }
        if (shouldCancel !== null) { this._shouldCancel = shouldCancel; }
        if (typeof onWorkersDraining === 'function') { this._onWorkersDraining = onWorkersDraining; }
        if (retireWorkers) { this._retireWorkers = true; }
        this._finished = true;
        try {
            if (this._backgroundPromise === null) { this.startBackground(); }
            const workers = await /** @type {Promise<Worker[]>} */ (this._backgroundPromise);
            this._throwIfStopped();
            const fullLeadGroups = Math.max(1, workers.length * this._pipelineGroupsPerWorker);
            this._fullLeadGroups = fullLeadGroups;
            const allowFullSinkLead = (
                this._options.precompressTermContentBlocks === true &&
                this._totalBytes <= FULL_SINK_LEAD_MAX_SOURCE_BYTES &&
                this._shouldPrecompressTermContent?.() !== false
            );
            const targetSinkLeadGroups = allowFullSinkLead ?
                Math.max(fullLeadGroups, this._groups.length) :
                fullLeadGroups;
            if (this._maxLeadGroups < targetSinkLeadGroups) {
                this._maxLeadGroups = targetSinkLeadGroups;
                this._activateLeadSources();
                this._wakeLeadWaiters();
            }
            await this._drainSink(workers);
            this._keepWorkers = true;
            return true;
        } catch (error) {
            this._fail(error);
            await Promise.allSettled(this._workerLoops);
            const normalizedError = createParallelParserError(this._error ?? error);
            if (normalizedError instanceof TermBankWasmResourceError) {
                throw new Error(`Parallel term-bank parser exceeded its resource budget: ${normalizedError.message}`);
            }
            throw normalizedError;
        } finally {
            await this._poolLease.release(this._keepWorkers);
        }
    }

    /** Aborts a prestarted background run that was never adopted by a sink. */
    async abortPrestarted() {
        if (this._finished) { return; }
        this._finished = true;
        this._fail(createParallelParserCancellationError());
        try {
            await this._backgroundPromise?.catch(() => {});
            await Promise.allSettled(this._workerLoops);
        } finally {
            await this._poolLease.release(false);
        }
    }

    /** @returns {Promise<boolean>} */
    async run() {
        this.startBackground();
        return await this.finishWithSink();
    }

    /** @param {Worker[]} workers */
    async _drainSink(workers) {
        const onChunk = this._onChunk;
        if (onChunk === null) {
            throw new Error('Parallel term-bank parser sink is unavailable');
        }
        /** @type {Promise<void>|null} */
        const initialDispatchReady = (
            this._onPipelineStarted !== null &&
            this._initialDispatchTarget > 0 &&
            this._initialDispatchCount < this._initialDispatchTarget &&
            this._nextWorkerGroupIndex < Math.min(this._groups.length, this._maxLeadGroups) &&
            !this._failed
        ) ?
            new Promise((resolve) => { this._resolveInitialDispatch = resolve; }) :
            null;
        /** @type {Promise<void>|null} */
        let pipelineStartedPromise = null;
        try {
            if (this._onPipelineStarted !== null) {
                // Launch DB-side overlap work (e.g. tagMeta) concurrently once
                // the first wave of parser workers has posted jobs, without
                // blocking group zero from entering the ordered sink.
                const onPipelineStarted = this._onPipelineStarted;
                pipelineStartedPromise = (async () => {
                    if (initialDispatchReady !== null) { await initialDispatchReady; }
                    if (this._pipelineShouldCancel()) { return; }
                    await onPipelineStarted();
                })();
                void pipelineStartedPromise.catch(() => {});
            }
            // Start the ordered sink as soon as group zero is available. Waiting
            // for every worker's first group creates a full parse/storage
            // barrier; byte-balanced groups make the first group sufficient
            // for the temporary progress estimate. Any peer failure resolves
            // all result slots through `_fail` and is still observed below.
            const initialResult = await this._resultSlots[0].promise;
            if (initialResult.error !== null) {
                throw createParallelParserError(initialResult.error);
            }
            this._throwIfStopped();
            const initialRows = initialResult.rowCount;
            const initialBytes = initialResult.sourceBytes;
            const estimatedTotalRows = initialBytes > 0 ?
                Math.max(initialRows, Math.round(initialRows * this._totalBytes / initialBytes)) :
                initialRows;

            const profiles = [];
            let exactTotalRows = 0;
            let processedRows = 0;
            let workersFinishedAt = this._startedAt;
            for (let i = 0; i < this._resultSlots.length; ++i) {
                this._throwIfStopped();
                const result = await this._resultSlots[i].promise;
                this._throwIfStopped();
                if (result.error !== null) { throw createParallelParserError(result.error); }
                if (result.profile === null) {
                    throw new Error('Parallel term-bank parser returned an incomplete result');
                }
                const {chunk, consume} = result;
                // Settled slot promises live until the pipeline drains. Keep
                // the chunk alive only through its ordered sink callback.
                result.chunk = null;
                result.consume = null;
                if (chunk !== null && consume !== null) { chunk.releaseBorrowedContent = consume; }
                result.profile.orderedSinkWaitMs = Math.max(0, safePerformance.now() - result.finishedAt);
                profiles.push(result.profile);
                workersFinishedAt = Math.max(workersFinishedAt, result.finishedAt);
                processedRows += result.rowCount;
                exactTotalRows += result.rowCount;
                if (chunk !== null) {
                    try {
                        await onChunk(chunk, {
                            processedRows,
                            totalRows: i + 1 === this._resultSlots.length ? processedRows : Math.max(processedRows, estimatedTotalRows),
                            chunkIndex: i + 1,
                            chunkCount: this._resultSlots.length,
                        });
                    } finally {
                        consume?.();
                        delete chunk.releaseBorrowedContent;
                        this._queuedOwnedContentBytes -= result.ownedContentBytes ?? 0;
                        this._queuedUncompressedOwnedContentBytes -= result.uncompressedOwnedContentBytes ?? 0;
                    }
                }
                this._throwIfStopped();
                // Empty groups still advance the bounded lead and wake peers,
                // but must not invent a row or an empty storage operation.
                this._nextSinkGroupIndex = i + 1;
                this._activateLeadSources();
                this._wakeLeadWaiters();
            }
            await Promise.all(this._workerLoops);
            if (pipelineStartedPromise !== null) { await pipelineStartedPromise; }
            if (this._error !== null) { throw this._error; }
            // The final sink can outlive every worker job. Cancellation during
            // that await must not be reported as successful parsing.
            this._throwIfStopped();
            lastTermBankWasmParseProfile = {
                ...aggregateSequentialParseProfiles(
                    profiles,
                    exactTotalRows,
                    profiles.reduce((sum, profile) => sum + profile.chunkDispatchMs, 0),
                ),
                parallelWorkerCount: workers.length,
                parallelRetiredWorkerCount: this._retiredWorkerCount,
                parallelPipelineGroupsPerWorker: this._pipelineGroupsPerWorker,
                parallelGroupCount: this._groups.length,
                parallelWorkerWallMs: Math.max(0, workersFinishedAt - this._startedAt),
                parallelSourceReadWallMs: getParallelSourceReadWallMs(this._sources, this._startedAt),
                parallelOwnedContentBytes: this._ownedContentBytes,
                parallelPeakQueuedOwnedContentBytes: this._peakQueuedOwnedContentBytes,
            };
        } catch (error) {
            this._fail(error);
            await Promise.allSettled([
                ...this._workerLoops,
                ...(pipelineStartedPromise !== null ? [pipelineStartedPromise] : []),
            ]);
            throw this._error ?? new Error('Parallel term-bank pipeline failed');
        }
    }

    /** Creates one ordered result slot per byte-balanced source group. */
    _createSlots() {
        this._resultSlots = this._groups.map(() => {
            /** @type {(value: {chunk: TermBankColumnChunk|null, profile: NonNullable<typeof lastTermBankWasmParseProfile>|null, error: unknown, finishedAt: number, rowCount: number, sourceBytes: number, ownedContentBytes?: number, uncompressedOwnedContentBytes?: number, consume: (() => void)|null}) => void} */
            let resolve = () => {};
            const promise = new Promise((value) => { resolve = value; });
            return {promise, resolve};
        });
    }

    /**
     * @param {Worker} worker
     */
    async _runWorkerLoop(worker) {
        const pipelineDepth = this._pipelineDoubleBuffer ? 2 : 1;
        /** @type {Array<{done: Promise<void>}>} */
        const inFlight = [];
        let sentBeginRun = false;
        let sentEndRun = false;
        const sendEndRun = () => {
            if (!sentBeginRun || sentEndRun) { return; }
            sentEndRun = true;
            try {
                worker.postMessage({type: 'end-run', runId: this._directRunId});
            } catch (_) {
                // Worker may already be terminated.
            }
        };
        try {
            if (this._directBlobArchive !== null) {
                worker.postMessage({type: 'begin-run', runId: this._directRunId, archive: this._directBlobArchive});
                sentBeginRun = true;
            }
            while (this._nextWorkerGroupIndex < this._groups.length) {
                while (inFlight.length >= pipelineDepth) {
                    const oldest = inFlight.shift();
                    if (typeof oldest !== 'undefined') { await oldest.done; }
                }
                // Stop prefetching a second queued job per worker once only one
                // wave of groups remains so faster peers steal the tail instead
                // of idling behind a preempted worker.
                const tailReserve = Math.min(this._workerLoops.length, Math.max(2, Math.floor(this._groups.length / 4)));
                if (inFlight.length > 0 && this._groups.length - this._nextWorkerGroupIndex <= tailReserve) {
                    const oldest = inFlight.shift();
                    if (typeof oldest !== 'undefined') { await oldest.done; }
                    if (this._nextWorkerGroupIndex >= this._groups.length) { break; }
                }
                if (inFlight.length > 0 && this._nextWorkerGroupIndex >= this._nextSinkGroupIndex + this._maxLeadGroups) {
                    const oldest = inFlight.shift();
                    if (typeof oldest !== 'undefined') { await oldest.done; }
                }
                if (this._nextWorkerGroupIndex >= this._groups.length) { break; }
                const groupIndex = this._nextWorkerGroupIndex++;
                if (
                    !this._workersDrainingNotified &&
                    this._onWorkersDraining !== null &&
                    !this._failed &&
                    this._groups.length - this._nextWorkerGroupIndex <= this._workerLoops.length * 2
                ) {
                    this._workersDrainingNotified = true;
                    try {
                        this._onWorkersDraining();
                    } catch (_) {
                        // Best-effort boost signal.
                    }
                }
                if (this._pipelineShouldCancel()) { throw createParallelParserCancellationError(); }
                await this._waitForLead(groupIndex);
                const sourceGroup = this._groups[groupIndex];
                /** @type {ParallelTermBankSourceValue[]|import('./term-bank-source-pipeline.js').DirectTermBankBlobEntry[]} */
                let jobSources;
                let sourceBytes = 0;
                if (this._directBlobArchive !== null) {
                    const directEntries = [];
                    for (const source of sourceGroup) {
                        directEntries.push(/** @type {import('./term-bank-source-pipeline.js').DirectTermBankBlobEntry} */ (source.directEntry));
                        sourceBytes += source.estimatedBytes;
                    }
                    jobSources = directEntries;
                } else {
                    const group = await waitForParallelWork(
                        sourceGroup.map((source) => loadParallelTermBankSource(source)),
                        () => this._pipelineShouldCancel(),
                    );
                    if (!group.every((source) => (
                        source instanceof Uint8Array ?
                            getJsonArrayContentSpan(source) !== null :
                            isCompressedTermBankSource(source)
                    ))) {
                        throw new Error('Expected every deferred term-bank source to contain a JSON array');
                    }
                    // Capture this before postMessage transfers and detaches the
                    // source buffers. The byte ratio estimates total rows until
                    // every parallel group has reported its exact row count.
                    sourceBytes = sumParallelSourceByteLengths(group);
                    jobSources = group;
                }
                const jobOptions = (
                    this._options.precompressTermContentBlocks === true &&
                    this._shouldPrecompressTermContent !== null &&
                    !this._shouldPrecompressTermContent()
                ) ?
                    this._optionsWithoutPrecompress :
                    this._options;
                if (jobOptions === this._optionsWithoutPrecompress && this._maxLeadGroups > this._fullLeadGroups) {
                    this._maxLeadGroups = this._fullLeadGroups;
                }
                const jobPromise = runParallelParserJob(
                    worker,
                    groupIndex + 1,
                    jobSources,
                    this._version,
                    jobOptions,
                    () => this._pipelineShouldCancel(),
                    this._directRunId,
                );
                ++this._initialDispatchCount;
                if (this._resolveInitialDispatch !== null && this._initialDispatchCount >= this._initialDispatchTarget) {
                    const resolveReady = this._resolveInitialDispatch;
                    this._resolveInitialDispatch = null;
                    resolveReady();
                }
                /**
                 * @param {{chunk: TermBankColumnChunk|null, profile: NonNullable<typeof lastTermBankWasmParseProfile>|null, error: unknown, finishedAt: number, rowCount: number, borrowsWorkerMemory: boolean}} result
                 * @returns {Promise<void>|null}
                 * @throws {Error}
                 */
                const handleResult = (result) => {
                    if (result.error !== null) { throw createParallelParserError(result.error); }
                    if (
                        result.profile === null ||
                        (result.chunk === null && (result.rowCount !== 0 || result.profile.rowCount !== 0 || result.borrowsWorkerMemory))
                    ) {
                        throw new Error('Parallel term-bank parser returned an incomplete result');
                    }
                    if (result.chunk !== null && result.chunk.rowCount !== result.rowCount) {
                        throw new Error('Parallel term-bank parser row count changed during result transfer');
                    }
                    if (result.chunk !== null) {
                        registerTrustedWorkerContentDedupPlan(result.chunk);
                    }
                    if (pipelineDepth > 1 && result.borrowsWorkerMemory) {
                        throw new Error('Pipelined term-bank parser worker returned borrowed memory');
                    }
                    /** @type {(() => void)|null} */
                    let consume = null;
                    /** @type {Promise<void>|null} */
                    let consumed = null;
                    if (result.borrowsWorkerMemory) {
                        /** @type {(value?: void|PromiseLike<void>) => void} */
                        let resolveConsumed = () => {};
                        consumed = new Promise((resolve) => { resolveConsumed = resolve; });
                        let pending = true;
                        const consumeResult = () => {
                            if (!pending) { return; }
                            pending = false;
                            this._pendingResultConsumers.delete(consumeResult);
                            resolveConsumed();
                        };
                        consume = consumeResult;
                        this._pendingResultConsumers.add(consume);
                        if (this._failed) { consumeResult(); }
                    }
                    const ownedContentBytes = result.borrowsWorkerMemory ?
                        0 :
                        (result.chunk?.precompressedTermContent?.compressedBytes ?? result.chunk?.contentBytesBuffer?.buffer.byteLength ?? 0);
                    const uncompressedOwnedContentBytes = (
                        !result.borrowsWorkerMemory &&
                        result.chunk !== null &&
                        typeof result.chunk.precompressedTermContent !== 'object'
                    ) ?
                        ownedContentBytes :
                        0;
                    this._ownedContentBytes += ownedContentBytes;
                    this._queuedOwnedContentBytes += ownedContentBytes;
                    this._queuedUncompressedOwnedContentBytes += uncompressedOwnedContentBytes;
                    if (
                        this._queuedUncompressedOwnedContentBytes > FULL_SINK_LEAD_MAX_UNCOMPRESSED_QUEUED_BYTES &&
                        this._maxLeadGroups > this._fullLeadGroups
                    ) {
                        this._maxLeadGroups = this._fullLeadGroups;
                    }
                    this._peakQueuedOwnedContentBytes = Math.max(this._peakQueuedOwnedContentBytes, this._queuedOwnedContentBytes);
                    this._resultSlots[groupIndex].resolve({...result, sourceBytes, ownedContentBytes, uncompressedOwnedContentBytes, consume});
                    return consumed;
                };
                if (pipelineDepth === 1) {
                    const consumed = handleResult(await jobPromise);
                    if (consumed !== null) { await consumed; }
                } else {
                    const done = jobPromise.then((result) => {
                        const consumed = handleResult(result);
                        if (consumed !== null) { return consumed; }
                    });
                    void done.catch((error) => { this._fail(error); });
                    inFlight.push({done});
                }
            }
            if (
                !this._workersDrainingNotified &&
                this._onWorkersDraining !== null &&
                !this._failed &&
                this._nextWorkerGroupIndex >= this._groups.length
            ) {
                this._workersDrainingNotified = true;
                try {
                    this._onWorkersDraining();
                } catch (_) {
                    // Best-effort boost signal.
                }
            }
            while (inFlight.length > 0) {
                const oldest = inFlight.shift();
                if (typeof oldest !== 'undefined') { await oldest.done; }
            }
            if (!this._workersDrainingNotified && this._onWorkersDraining !== null && !this._failed) {
                this._workersDrainingNotified = true;
                try {
                    this._onWorkersDraining();
                } catch (_) {
                    // Best-effort boost signal.
                }
            }
            sendEndRun();
            // This is the same lifetime boundary that permits a following job
            // to reset the heap. A final import plan has no following source
            // run, so release this worker without waiting for other sinks.
            if (this._retireWorkers && !this._pipelineShouldCancel() && this._poolLease.retire(worker)) {
                ++this._retiredWorkerCount;
            }
        } catch (error) {
            this._fail(error);
            if (inFlight.length > 0) {
                await Promise.allSettled(inFlight.map(({done}) => done));
            }
        } finally {
            sendEndRun();
            if (this._resolveInitialDispatch !== null && this._nextWorkerGroupIndex >= Math.min(this._groups.length, this._maxLeadGroups)) {
                const resolveReady = this._resolveInitialDispatch;
                this._resolveInitialDispatch = null;
                resolveReady();
            }
        }
    }

    /** @returns {boolean} */
    _pipelineShouldCancel() {
        return this._failed || this._shouldCancel();
    }

    /** @throws {Error} If the run failed or cancellation was requested. */
    _throwIfStopped() {
        if (this._error !== null) { throw this._error; }
        if (this._shouldCancel()) { throw createParallelParserCancellationError(); }
    }

    /** @param {unknown} error */
    _fail(error) {
        if (this._failed) { return; }
        this._failed = true;
        this._error = createParallelParserError(error);
        if (this._resolveInitialDispatch !== null) {
            const resolveReady = this._resolveInitialDispatch;
            this._resolveInitialDispatch = null;
            resolveReady();
        }
        this._wakeLeadWaiters();
        for (const consume of this._pendingResultConsumers) { consume(); }
        const result = {chunk: null, profile: null, error: this._error, finishedAt: safePerformance.now(), rowCount: 0, sourceBytes: 0, consume: null};
        for (const slot of this._resultSlots) { slot.resolve(result); }
    }

    /**
     * Waits until the ordered sink opens room in the bounded parser lead.
     * @param {number} groupIndex
     * @returns {Promise<void>}
     */
    async _waitForLead(groupIndex) {
        while (
            !this._failed &&
            groupIndex >= this._nextSinkGroupIndex + this._maxLeadGroups
        ) {
            await new Promise(/** @param {(value?: void|PromiseLike<void>) => void} resolve */ (resolve) => {
                const timeoutId = setTimeout(() => {
                    this._leadWaiters.delete(wake);
                    resolve();
                }, PARALLEL_WORKER_CANCELLATION_POLL_MS);
                const wake = () => {
                    clearTimeout(timeoutId);
                    resolve();
                };
                this._leadWaiters.add(wake);
            });
            if (this._pipelineShouldCancel()) { throw createParallelParserCancellationError(); }
        }
    }

    /** Wakes parser workers after sink progress or terminal failure. */
    _wakeLeadWaiters() {
        const waiters = [...this._leadWaiters];
        this._leadWaiters.clear();
        for (const wake of waiters) { wake(); }
    }

    /** Starts ZIP reads for the bounded source window independently of parser workers. */
    _activateLeadSources() {
        const end = Math.min(
            this._groups.length,
            this._nextSinkGroupIndex + this._maxLeadGroups,
        );
        if (this._directBlobArchive !== null) {
            this._nextSourceActivationGroupIndex = Math.max(this._nextSourceActivationGroupIndex, end);
            return;
        }
        const start = this._nextSourceActivationGroupIndex;
        // Batch incremental activations in multi-group waves on large compressed
        // archives so the raw ZIP range reader coalesces sequential banks into fewer large reads.
        const batchGroups = Math.min(INCREMENTAL_SOURCE_ACTIVATION_BATCH_GROUPS, Math.max(2, Math.floor(this._maxLeadGroups / 2)));
        if (
            this._overlapFirstCompressedGroup &&
            this._groups.length >= MIN_GROUPS_FOR_BATCHED_COMPRESSED_ACTIVATION &&
            start > 0 &&
            end < this._groups.length &&
            end - start < batchGroups &&
            start > this._nextWorkerGroupIndex + 2
        ) {
            return;
        }
        for (let groupIndex = start; groupIndex < end; ++groupIndex) {
            for (const source of this._groups[groupIndex]) {
                void loadParallelTermBankSource(source).catch(() => {});
            }
        }
        this._nextSourceActivationGroupIndex = end;
    }
}

// Keep this constructor free of side effects so packaged parser workers can
// discard the parent pool and its unused worker orchestration.
const parallelTermBankParserPool = /* #__PURE__ */ new ParallelTermBankParserPool();

/**
 * Starts parser workers while source ZIP entries are still being inflated.
 * A failed prewarm is non-fatal; the caller can retain the in-worker parser.
 * @param {import('dictionary-importer').ImportExperiments} [options]
 * @param {{firstImport?: boolean}} [context]
 * @returns {Promise<boolean>}
 */
export async function prewarmParallelTermBankParser(options = {}, context = {}) {
    if (!canUseParallelTermBankParser()) { return false; }
    return await parallelTermBankParserPool.prewarm(options, context.firstImport);
}

/** Releases parser heaps after import so lookup workloads do not retain them. */
export async function disposeParallelTermBankParser() {
    await parallelTermBankParserPool.dispose();
}

/**
 * Parses byte-balanced source-bank groups concurrently. Workers publish exact
 * complete column chunks in one message, allowing archive-ordered storage to
 * begin as soon as the first group is available and overlap later parsing.
 * @param {Uint8Array[]} contentBytes
 * @param {number} version
 * @param {(chunk: TermBankColumnChunk, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} onChunk
 * @param {TermBankColumnParserOptions} [options]
 * @param {() => boolean} [shouldCancel]
 * @returns {Promise<boolean>}
 */
export async function parseTermBankWithWasmColumnChunksParallel(contentBytes, version, onChunk, options = {}, shouldCancel = () => false) {
    const sources = contentBytes.map((bytes) => ({
        promise: Promise.resolve(bytes),
        load: null,
        estimatedBytes: bytes.byteLength,
        resolvedAt: 0,
    }));
    return await parseTermBankWithWasmColumnChunksParallelSources(sources, version, onChunk, options, shouldCancel);
}

/**
 * Starts parsing before every source ZIP entry has finished inflating.
 * @param {Promise<Uint8Array>[]} contentBytePromises
 * @param {number[]} estimatedByteLengths
 * @param {number} version
 * @param {(chunk: TermBankColumnChunk, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} onChunk
 * @param {TermBankColumnParserOptions} [options]
 * @param {() => boolean} [shouldCancel]
 * @returns {Promise<boolean>}
 */
export async function parseTermBankWithWasmColumnChunksParallelDeferred(contentBytePromises, estimatedByteLengths, version, onChunk, options = {}, shouldCancel = () => false) {
    if (contentBytePromises.length !== estimatedByteLengths.length) {
        throw new Error('Deferred term-bank source metadata length mismatch');
    }
    const sources = contentBytePromises.map((promise, index) => ({
        promise,
        load: null,
        estimatedBytes: estimatedByteLengths[index],
        resolvedAt: 0,
    }));
    return await parseTermBankWithWasmColumnChunksParallelSources(sources, version, onChunk, options, shouldCancel);
}

/**
 * Parses an import-wide source sequence without eagerly inflating every bank.
 * Parser workers activate only a bounded lead window of byte-balanced groups.
 * @param {Array<() => Promise<Uint8Array>>} contentByteLoaders
 * @param {number[]} estimatedByteLengths
 * @param {number} version
 * @param {(chunk: TermBankColumnChunk, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} onChunk
 * @param {TermBankColumnParserOptions} [options]
 * @param {() => boolean} [shouldCancel]
 * @returns {Promise<boolean>}
 */
export async function parseTermBankWithWasmColumnChunksParallelLazy(contentByteLoaders, estimatedByteLengths, version, onChunk, options = {}, shouldCancel = () => false) {
    const retireWorkers = consumeFinalParallelTermBankSourceRun(contentByteLoaders, estimatedByteLengths);
    if (contentByteLoaders.length !== estimatedByteLengths.length) {
        throw new Error('Lazy term-bank source metadata length mismatch');
    }
    const sources = contentByteLoaders.map((load, index) => ({
        promise: null,
        load,
        estimatedBytes: estimatedByteLengths[index],
        resolvedAt: 0,
    }));
    return await parseTermBankWithWasmColumnChunksParallelSources(sources, version, onChunk, options, shouldCancel, true, false, retireWorkers);
}

/** @type {WeakMap<Array<() => Promise<CompressedTermBankSource>>, {run: ParallelTermBankPipelineRun, estimatedByteLengths: number[], version: number}>} */
const prestartedParallelRuns = new WeakMap();
let nextDirectBlobRunId = 1;

/**
 * Attaches optional worker-direct Blob entry metadata to parallel source descriptors.
 * @param {Array<() => Promise<CompressedTermBankSource>>} sourceLoaders
 * @param {number[]} estimatedByteLengths
 * @param {TermBankColumnParserOptions} options
 * @returns {ParallelTermBankSource[]}
 */
function createCompressedParallelSources(sourceLoaders, estimatedByteLengths, options) {
    const directBlobSource = options.directBlobSource;
    const directEntries = (
        directBlobSource !== null &&
        typeof directBlobSource === 'object' &&
        directBlobSource.archive instanceof Blob &&
        Array.isArray(directBlobSource.entries) &&
        directBlobSource.entries.length === sourceLoaders.length
    ) ?
        directBlobSource.entries :
        null;
    return sourceLoaders.map((load, index) => ({
        promise: null,
        load,
        estimatedBytes: estimatedByteLengths[index],
        resolvedAt: 0,
        ...(directEntries !== null ? {directEntry: directEntries[index]} : {}),
    }));
}

/**
 * Starts compressed parallel term-bank parsing in the background before DB
 * summary/session setup completes so worker dispatch overlaps DB startup.
 * @param {Array<() => Promise<CompressedTermBankSource>>} sourceLoaders
 * @param {number[]} estimatedByteLengths
 * @param {number} version
 * @param {TermBankColumnParserOptions} [options]
 * @param {() => boolean} [shouldCancel]
 * @param {boolean} [retireWorkers=false]
 * @returns {boolean}
 */
export function prestartParallelTermBankCompressedLazy(sourceLoaders, estimatedByteLengths, version, options = {}, shouldCancel = () => false, retireWorkers = false) {
    if (sourceLoaders.length !== estimatedByteLengths.length) { return false; }
    if (prestartedParallelRuns.has(sourceLoaders)) { return true; }
    const sources = createCompressedParallelSources(sourceLoaders, estimatedByteLengths, options);
    const run = createParallelTermBankPipelineRun(sources, version, null, options, shouldCancel, true, true, retireWorkers);
    if (run === null) { return false; }
    run.startBackground();
    prestartedParallelRuns.set(sourceLoaders, {run, estimatedByteLengths, version});
    return true;
}

/**
 * Flushes microtasks for an already-prestarted run so warm workers receive
 * already-loaded Wave-1 source buffers before synchronous SQLite setup runs.
 * @param {Array<() => Promise<CompressedTermBankSource>>|null|undefined} sourceLoaders
 * @returns {Promise<void>}
 */
export async function flushPrestartedParallelTermBankDispatch(sourceLoaders) {
    if (!Array.isArray(sourceLoaders)) { return; }
    const entry = prestartedParallelRuns.get(sourceLoaders);
    if (typeof entry === 'undefined') { return; }
    await entry.run.flushInitialDispatch();
}

/**
 * Cancels an unadopted prestarted parallel term-bank run and releases its pool lease.
 * @param {Array<() => Promise<CompressedTermBankSource>>|null|undefined} sourceLoaders
 * @returns {Promise<void>}
 */
export async function cancelPrestartedParallelTermBankRun(sourceLoaders) {
    if (!Array.isArray(sourceLoaders)) { return; }
    const entry = prestartedParallelRuns.get(sourceLoaders);
    if (typeof entry === 'undefined') { return; }
    prestartedParallelRuns.delete(sourceLoaders);
    await entry.run.abortPrestarted();
}

/**
 * Sends raw ZIP payloads to parser workers for fused WASM inflate, CRC
 * validation, and parsing without materializing uncompressed banks in the
 * import coordinator.
 * @param {Array<() => Promise<CompressedTermBankSource>>} sourceLoaders
 * @param {number[]} estimatedByteLengths
 * @param {number} version
 * @param {(chunk: TermBankColumnChunk, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} onChunk
 * @param {TermBankColumnParserOptions} [options]
 * @param {() => boolean} [shouldCancel]
 * @returns {Promise<boolean>}
 */
export async function parseTermBankWithWasmColumnChunksParallelCompressedLazy(sourceLoaders, estimatedByteLengths, version, onChunk, options = {}, shouldCancel = () => false) {
    const retireWorkers = consumeFinalParallelTermBankSourceRun(sourceLoaders, estimatedByteLengths);
    if (sourceLoaders.length !== estimatedByteLengths.length) {
        await cancelPrestartedParallelTermBankRun(sourceLoaders);
        throw new Error('Compressed lazy term-bank source metadata length mismatch');
    }
    const prestarted = prestartedParallelRuns.get(sourceLoaders);
    if (typeof prestarted !== 'undefined') {
        prestartedParallelRuns.delete(sourceLoaders);
        if (prestarted.version === version && prestarted.estimatedByteLengths.length === estimatedByteLengths.length) {
            return await prestarted.run.finishWithSink(
                onChunk,
                typeof options.onPipelineStarted === 'function' ? options.onPipelineStarted : null,
                typeof options.shouldPrecompressTermContent === 'function' ? options.shouldPrecompressTermContent : null,
                shouldCancel,
                retireWorkers,
                typeof options.onWorkersDraining === 'function' ? options.onWorkersDraining : null,
            );
        }
        await prestarted.run.abortPrestarted();
    }
    const sources = createCompressedParallelSources(sourceLoaders, estimatedByteLengths, options);
    return await parseTermBankWithWasmColumnChunksParallelSources(sources, version, onChunk, options, shouldCancel, true, true, retireWorkers);
}

/**
 * @param {ParallelTermBankSource[]} sources
 * @param {number} version
 * @param {((chunk: TermBankColumnChunk, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void)|null} onChunk
 * @param {TermBankColumnParserOptions} options
 * @param {() => boolean} shouldCancel
 * @param {boolean} [lazy=false]
 * @param {boolean} [overlapFirstCompressedGroup=false]
 * @param {boolean} [retireWorkers=false]
 * @returns {ParallelTermBankPipelineRun|null}
 * @throws {Error} If cancellation was requested before acquiring parser workers.
 */
function createParallelTermBankPipelineRun(sources, version, onChunk, options, shouldCancel, lazy = false, overlapFirstCompressedGroup = false, retireWorkers = false) {
    lastParallelParserSkipReason = null;
    if (sources.length < 4) {
        lastParallelParserSkipReason = 'source-count';
        return null;
    }
    if (options.emitContentSlab !== true) {
        lastParallelParserSkipReason = 'content-slab-disabled';
        return null;
    }
    if (!canUseParallelTermBankParser()) {
        lastParallelParserSkipReason = 'workers-unavailable';
        return null;
    }
    let totalBytes = 0;
    for (const source of sources) {
        if (!Number.isSafeInteger(source.estimatedBytes) || source.estimatedBytes < 0) {
            lastParallelParserSkipReason = 'source-size-budget';
            return null;
        }
        totalBytes += source.estimatedBytes;
        if (source.promise !== null) {
            source.promise = observeParallelTermBankSourcePromise(source, source.promise);
        } else if (typeof source.load !== 'function') {
            lastParallelParserSkipReason = 'source-loader';
            return null;
        }
    }
    if (!canUseParallelParserForSourceSize(totalBytes)) {
        lastParallelParserSkipReason = 'source-size-budget';
        return null;
    }
    const workerCount = getParallelTermBankParserWorkerCount(options);
    const pipelineGroupsPerWorker = getParallelSourcePipelineGroupsPerWorker(options);
    const requestedGroupCount = lazy ?
        Math.max(
            workerCount * pipelineGroupsPerWorker,
            Math.ceil(totalBytes / LAZY_PARALLEL_SOURCE_TARGET_GROUP_BYTES),
        ) :
        workerCount * pipelineGroupsPerWorker;
    // Smaller plain groups let the ordered sink start sooner on a two-CPU
    // device and reduce queued owned content without another parser heap.
    const useSmallerPlainGroups = (
        lazy && overlapFirstCompressedGroup &&
        options.mediaHintFastScan !== true && workerCount === 2 &&
        typeof navigator !== 'undefined' && navigator.hardwareConcurrency === 2 &&
        totalBytes >= 2 * LAZY_PARALLEL_SOURCE_TARGET_GROUP_BYTES &&
        sources.length >= TWO_CPU_PLAIN_SOURCE_MIN_GROUP_COUNT
    );
    const useCompactPrecompressedWaves = (
        lazy && overlapFirstCompressedGroup &&
        options.precompressTermContentBlocks === true &&
        workerCount >= 2 &&
        totalBytes < 256 * 1024 * 1024 &&
        sources.length >= workerCount * 2
    );
    let precompressedTargetGroups = requestedGroupCount;
    if (
        lazy && overlapFirstCompressedGroup &&
        options.precompressTermContentBlocks === true &&
        workerCount >= 2
    ) {
        if (totalBytes >= HUGE_PRECOMPRESSED_MIN_SOURCE_BYTES) {
            precompressedTargetGroups = Math.ceil(totalBytes / HUGE_PRECOMPRESSED_TARGET_GROUP_BYTES);
        } else if (totalBytes >= LARGE_PRECOMPRESSED_MIN_SOURCE_BYTES) {
            precompressedTargetGroups = Math.ceil(totalBytes / LARGE_PRECOMPRESSED_TARGET_GROUP_BYTES);
        } else if (totalBytes >= 256 * 1024 * 1024) {
            if (workerCount === 2) {
                const base = Math.max(requestedGroupCount, workerCount * 5);
                // Account for splitFirstGroup (+1), splitTailGroups (+1), and
                // lastTail split (+1) so total chunk count lands even.
                precompressedTargetGroups = base % 2 === 0 ? base + 1 : base;
            } else {
                precompressedTargetGroups = workerCount * 5;
            }
        } else if (useCompactPrecompressedWaves) {
            if (totalBytes >= 96 * 1024 * 1024 && workerCount <= 4) {
                precompressedTargetGroups = workerCount === 2 ? 10 : workerCount * 3;
            } else if (
                workerCount === 2 &&
                totalBytes < 96 * 1024 * 1024 &&
                options.mediaHintFastScan !== true &&
                sources.length >= 24 &&
                (totalBytes / sources.length) < 1.5 * 1024 * 1024
            ) {
                precompressedTargetGroups = Math.max(8, Math.floor(sources.length / 3) & ~1);
            } else if (
                workerCount === 2 &&
                totalBytes < 96 * 1024 * 1024 &&
                options.mediaHintFastScan !== true &&
                sources.length >= 12
            ) {
                precompressedTargetGroups = 8;
            } else if (
                workerCount > 2 &&
                totalBytes < 96 * 1024 * 1024 &&
                options.mediaHintFastScan !== true &&
                sources.length >= workerCount * 6 &&
                (totalBytes / sources.length) < 1.5 * 1024 * 1024
            ) {
                // Keep small-bank imports (e.g. JMnedict) under the 65,535-row
                // segmentedLookup threshold so workers emit single SORTED_FC chunks
                // with smaller heaps and better work stealing.
                precompressedTargetGroups = Math.min(Math.floor(sources.length / 2), workerCount * 4);
            } else if (
                options.mediaHintFastScan === true ||
                (totalBytes < 96 * 1024 * 1024 && sources.length >= workerCount * 6)
            ) {
                precompressedTargetGroups = workerCount * 2;
            } else {
                const rawGroups = Math.ceil(totalBytes / (24 * 1024 * 1024));
                const alignedGroups = Math.ceil(rawGroups / workerCount) * workerCount;
                precompressedTargetGroups = Math.max(workerCount, Math.min(workerCount * 2, alignedGroups));
            }
        }
    }
    let targetGroupCount = Math.max(requestedGroupCount, precompressedTargetGroups);
    if (useSmallerPlainGroups) {
        targetGroupCount = Math.max(precompressedTargetGroups, TWO_CPU_PLAIN_SOURCE_MIN_GROUP_COUNT);
    } else if (useCompactPrecompressedWaves) {
        targetGroupCount = precompressedTargetGroups;
    }
    const splitTailGroups = (
        lazy && overlapFirstCompressedGroup &&
        options.precompressTermContentBlocks === true &&
        workerCount >= 2 &&
        totalBytes >= 256 * 1024 * 1024
    ) ?
        Math.min(4, Math.floor(workerCount / 2)) :
        0;
    const splitCompactWaveEdges = (
        useCompactPrecompressedWaves &&
        options.mediaHintFastScan !== true &&
        totalBytes >= 96 * 1024 * 1024 &&
        workerCount >= 4 &&
        precompressedTargetGroups >= workerCount * 3
    );
    let groups = useCompactPrecompressedWaves ?
        (options.mediaHintFastScan === true && precompressedTargetGroups > workerCount ?
            partitionSourceBanksFrontLoaded(sources, precompressedTargetGroups) :
            partitionSourceBanksBalanced(sources, precompressedTargetGroups, splitCompactWaveEdges, splitCompactWaveEdges ? 2 : 0)) :
        partitionSourceBanks(
            sources,
            totalBytes,
            targetGroupCount,
            overlapFirstCompressedGroup,
            splitTailGroups,
        );
    if (
        totalBytes >= 512 * 1024 * 1024 &&
        options.mediaHintFastScan !== true &&
        groups.length >= 32
    ) {
        groups = pairLargePlainSingleBankGroups(groups, options.precompressTermContentBlocks === true);
    }
    if (groups.length < 2) {
        lastParallelParserSkipReason = 'partition-count';
        return null;
    }
    if (shouldCancel()) { throw createParallelParserCancellationError(); }
    const poolLease = parallelTermBankParserPool.acquireRun(workerCount);
    if (poolLease === null) {
        lastParallelParserSkipReason = 'parser-busy';
        return null;
    }

    const prefetchFirstCompressedGroup = overlapFirstCompressedGroup &&
    groups[0].reduce((size, {estimatedBytes}) => size + estimatedBytes, 0) <= LAZY_PARALLEL_SOURCE_TARGET_GROUP_BYTES;
    return new ParallelTermBankPipelineRun(
        sources,
        groups,
        totalBytes,
        version,
        onChunk,
        options,
        shouldCancel,
        poolLease,
        pipelineGroupsPerWorker,
        prefetchFirstCompressedGroup,
        retireWorkers,
    );
}

/**
 * @param {ParallelTermBankSource[]} sources
 * @param {number} version
 * @param {(chunk: TermBankColumnChunk, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} onChunk
 * @param {TermBankColumnParserOptions} options
 * @param {() => boolean} shouldCancel
 * @param {boolean} [lazy=false]
 * @param {boolean} [overlapFirstCompressedGroup=false]
 * @param {boolean} [retireWorkers=false]
 * @returns {Promise<boolean>}
 */
async function parseTermBankWithWasmColumnChunksParallelSources(sources, version, onChunk, options, shouldCancel, lazy = false, overlapFirstCompressedGroup = false, retireWorkers = false) {
    const run = createParallelTermBankPipelineRun(sources, version, onChunk, options, shouldCancel, lazy, overlapFirstCompressedGroup, retireWorkers);
    if (run === null) { return false; }
    return await run.run();
}

/** @typedef {{promise: Promise<ParallelTermBankSourceValue>|null, load: (() => Promise<ParallelTermBankSourceValue>)|null, estimatedBytes: number, resolvedAt: number, directEntry?: import('./term-bank-source-pipeline.js').DirectTermBankBlobEntry|null}} ParallelTermBankSource */

/**
 * @param {ParallelTermBankSource} source
 * @param {Promise<ParallelTermBankSourceValue>} promise
 * @returns {Promise<ParallelTermBankSourceValue>}
 */
function observeParallelTermBankSourcePromise(source, promise) {
    const observed = promise.then((bytes) => {
        source.resolvedAt = safePerformance.now();
        return bytes;
    });
    void observed.catch(() => {});
    return observed;
}

/**
 * @param {ParallelTermBankSource} source
 * @returns {Promise<ParallelTermBankSourceValue>}
 */
function loadParallelTermBankSource(source) {
    if (source.promise === null) {
        if (source.load === null) {
            return Promise.reject(new Error('Parallel term-bank source has no loader'));
        }
        let promise;
        try {
            promise = Promise.resolve(source.load());
        } catch (error) {
            promise = Promise.reject(error);
        }
        source.promise = observeParallelTermBankSourcePromise(source, promise);
    }
    return source.promise;
}

/** @returns {boolean} */
export function canUseParallelTermBankParser() {
    return (
        getParallelTermBankParserWorkerCount() > 1 &&
        typeof Worker !== 'undefined' &&
        Reflect.get(globalThis, '__manabitanTermBankParserWorker') !== true
    );
}

/**
 * Uses additional parser heaps only where the browser reports enough logical CPUs
 * and does not report a constrained memory tier. Missing device-memory hints
 * are normal in Firefox and do not disable the higher-throughput path.
 * @param {import('dictionary-importer').ImportExperiments} [options]
 * @returns {number}
 */
export function getParallelTermBankParserWorkerCount(options = {}) {
    const rawHardwareConcurrency = /** @type {unknown} */ (
        typeof navigator === 'undefined' ? void 0 : Reflect.get(navigator, 'hardwareConcurrency')
    );
    const rawDeviceMemory = /** @type {unknown} */ (
        typeof navigator === 'undefined' ? void 0 : Reflect.get(navigator, 'deviceMemory')
    );
    const hasVeryHighCpus = (
        typeof rawHardwareConcurrency === 'number' &&
        Number.isFinite(rawHardwareConcurrency) &&
        rawHardwareConcurrency >= VERY_HIGH_CAPABILITY_MIN_HARDWARE_CONCURRENCY
    );
    const hasEnoughCpus = (
        typeof rawHardwareConcurrency === 'number' &&
        Number.isFinite(rawHardwareConcurrency) &&
        rawHardwareConcurrency >= HIGH_CAPABILITY_MIN_HARDWARE_CONCURRENCY
    );
    const hasConstrainedMemory = (
        typeof rawDeviceMemory === 'number' &&
        Number.isFinite(rawDeviceMemory) &&
        rawDeviceMemory <= LOW_MEMORY_DEVICE_GIB
    );
    let baseline = DEFAULT_PARALLEL_SOURCE_WORKER_COUNT;
    if (!hasConstrainedMemory) {
        if (hasVeryHighCpus) {
            baseline = VERY_HIGH_CAPABILITY_PARALLEL_SOURCE_WORKER_COUNT;
        } else if (hasEnoughCpus) {
            baseline = HIGH_CAPABILITY_PARALLEL_SOURCE_WORKER_COUNT;
        }
    }
    if (hasConstrainedMemory || typeof rawHardwareConcurrency !== 'number' || !Number.isFinite(rawHardwareConcurrency)) {
        return baseline;
    }
    const useMidCapabilityPolicy = typeof options.experimentalParserWorkers3 === 'undefined' || options.experimentalParserWorkers3 === true;
    if (!useMidCapabilityPolicy || rawHardwareConcurrency < MID_CAPABILITY_MIN_HARDWARE_CONCURRENCY) { return baseline; }
    return Math.max(baseline, MID_CAPABILITY_PARALLEL_SOURCE_WORKER_COUNT);
}

/**
 * Media-aware parsing does more work per group and measured best with a
 * shallower queue. Plain term banks retain an extra group to overlap parsing
 * with journaled storage without keying policy to a dictionary title.
 * @param {Record<string, unknown>} options
 * @returns {number}
 */
function getParallelSourcePipelineGroupsPerWorker(options) {
    return options.mediaHintFastScan === true ?
        MEDIA_PARALLEL_SOURCE_PIPELINE_GROUPS_PER_WORKER :
        PLAIN_PARALLEL_SOURCE_PIPELINE_GROUPS_PER_WORKER;
}

/**
 * Avoids an uncatchable worker-process OOM on low-memory Chromium devices.
 * Firefox does not expose deviceMemory and has a lower measured worker peak,
 * so absence of the optional hint does not disable the portable fast path.
 * @param {number} totalBytes
 * @returns {boolean}
 */
function canUseParallelParserForSourceSize(totalBytes) {
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > MAX_WASM32_BUFFER_BYTES) {
        return false;
    }
    const rawDeviceMemory = /** @type {unknown} */ (
        typeof navigator === 'undefined' ? void 0 : Reflect.get(navigator, 'deviceMemory')
    );
    return !(
        typeof rawDeviceMemory === 'number' &&
        Number.isFinite(rawDeviceMemory) &&
        rawDeviceMemory <= LOW_MEMORY_DEVICE_GIB &&
        totalBytes > LOW_MEMORY_PARALLEL_SOURCE_LIMIT_BYTES
    );
}

/**
 * @param {AbortController} abortController
 * @param {number} workerCount
 * @returns {Promise<{workers: Worker[]}>}
 */
async function createParallelParserWorkers(abortController, workerCount) {
    const {signal} = abortController;
    const module = await waitForParallelParserModule(signal);
    if (signal.aborted) { throw createParallelParserCancellationError(); }
    /** @type {Worker[]} */
    const workers = [];
    /** @type {Promise<void>[]} */
    const ready = [];
    try {
        for (let i = 0; i < workerCount; ++i) {
            const worker = new Worker(
                new URL('term-bank-wasm-parser-worker.js', import.meta.url),
                {type: 'module', name: `manabitan-term-bank-parser-${i + 1}`},
            );
            workers.push(worker);
            ready.push(waitForParallelParserWorkerReady(worker, module, signal));
        }
        await Promise.all(ready);
        return {workers};
    } catch (error) {
        // Termination does not settle readiness listeners or their timeout.
        // Retire every peer waiter before releasing this startup generation.
        abortController.abort();
        for (const worker of workers) { worker.terminate(); }
        await Promise.allSettled(ready);
        throw error;
    }
}

/**
 * A cancelled startup stops waiting without cancelling the shared module task.
 * Its late result remains observed and can still serve the next import.
 * @param {AbortSignal} signal
 * @returns {Promise<WebAssembly.Module>}
 */
function waitForParallelParserModule(signal) {
    return new Promise((resolve, reject) => {
        const cleanup = () => { signal.removeEventListener('abort', onAbort); };
        const onAbort = () => {
            cleanup();
            reject(createParallelParserCancellationError());
        };
        signal.addEventListener('abort', onAbort, {once: true});
        void compileTermBankWasmModule().then((module) => {
            cleanup();
            resolve(module);
        }, (error) => {
            cleanup();
            reject(error);
        });
        if (signal.aborted) { onAbort(); }
    });
}

/**
 * @param {Worker} worker
 * @param {WebAssembly.Module} module
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
function waitForParallelParserWorkerReady(worker, module, signal) {
    return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
            cleanup();
            reject(new Error(`Term-bank parser worker initialization timed out after ${PARALLEL_WORKER_READY_TIMEOUT_MS}ms`));
        }, PARALLEL_WORKER_READY_TIMEOUT_MS);
        /** @param {MessageEvent<unknown>} event */
        const onMessage = (event) => {
            const data = /** @type {ParallelParserWorkerMessage} */ (event.data);
            if (data?.type !== 'ready' && data?.type !== 'initialization-error') { return; }
            cleanup();
            if (data.type === 'ready') {
                resolve();
            } else {
                reject(createParallelParserError(data.error));
            }
        };
        /** @param {ErrorEvent} event */
        const onError = (event) => {
            cleanup();
            reject(new Error(event.message || 'Term-bank parser worker initialization failed'));
        };
        const onMessageError = () => {
            cleanup();
            reject(new Error('Term-bank parser worker initialization returned an invalid message'));
        };
        const onAbort = () => {
            cleanup();
            reject(createParallelParserCancellationError());
        };
        const cleanup = () => {
            clearTimeout(timeoutId);
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onError);
            worker.removeEventListener('messageerror', onMessageError);
            signal.removeEventListener('abort', onAbort);
        };
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
        worker.addEventListener('messageerror', onMessageError);
        signal.addEventListener('abort', onAbort, {once: true});
        try {
            if (signal.aborted) {
                onAbort();
                return;
            }
            const zstdAssets = getCompiledTermContentZstdAssets();
            if (zstdAssets !== null) {
                zstdAssetsSentToWorkers.add(worker);
                worker.postMessage({type: 'initialize', module, zstdModule: zstdAssets.module, zstdDictionary: zstdAssets.dictionary});
            } else {
                worker.postMessage({type: 'initialize', module});
            }
        } catch (error) {
            cleanup();
            reject(error);
        }
    });
}

/**
 * @param {Worker} worker
 * @param {number} id
 * @param {ParallelTermBankSourceValue[]|import('./term-bank-source-pipeline.js').DirectTermBankBlobEntry[]} sources
 * @param {number} version
 * @param {Record<string, unknown>} options
 * @param {() => boolean} shouldCancel
 * @param {number} [directRunId=0]
 * @returns {Promise<{chunk: TermBankColumnChunk|null, profile: NonNullable<typeof lastTermBankWasmParseProfile>|null, error: unknown, finishedAt: number, rowCount: number, borrowsWorkerMemory: boolean}>}
 */
function runParallelParserJob(worker, id, sources, version, options, shouldCancel, directRunId = 0) {
    return new Promise((resolve, reject) => {
        const useDirectBlob = directRunId > 0;
        const sourcePreparationStart = safePerformance.now();
        /** @type {ArrayBuffer[]} */
        const sourceBuffers = [];
        /** @type {Array<{compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename?: string}>} */
        const sourceMetadata = [];
        const seenBuffers = new Set();
        let sourceTransferredBytes = 0;
        let hasCompressedSources = false;
        if (!useDirectBlob) {
            for (const source of /** @type {ParallelTermBankSourceValue[]} */ (sources)) {
                const bytes = source instanceof Uint8Array ? source : source.bytes;
                let buffer = bytes.buffer;
                if (
                    !(buffer instanceof ArrayBuffer) ||
                    bytes.byteOffset !== 0 ||
                    bytes.byteLength !== buffer.byteLength ||
                    seenBuffers.has(buffer)
                ) {
                    buffer = Uint8Array.from(bytes).buffer;
                }
                seenBuffers.add(buffer);
                sourceBuffers.push(buffer);
                sourceTransferredBytes += buffer.byteLength;
                if (source instanceof Uint8Array) {
                    if (hasCompressedSources) {
                        throw new Error('Parallel parser cannot mix compressed and inflated term-bank sources');
                    }
                } else {
                    if (sourceMetadata.length !== sourceBuffers.length - 1) {
                        throw new Error('Parallel parser cannot mix inflated and compressed term-bank sources');
                    }
                    hasCompressedSources = true;
                    sourceMetadata.push({
                        compressionMethod: source.compressionMethod,
                        compressedSize: source.compressedSize,
                        uncompressedSize: source.uncompressedSize,
                        signature: source.signature,
                        filename: source.filename,
                    });
                }
            }
        }
        const sourcePreparationMs = useDirectBlob ? 0 : Math.max(0, safePerformance.now() - sourcePreparationStart);
        const timeoutId = setTimeout(() => {
            cleanup();
            worker.terminate();
            const error = new Error(`Term-bank parser worker timed out after ${PARALLEL_WORKER_PARSE_TIMEOUT_MS}ms`);
            reject(error);
        }, PARALLEL_WORKER_PARSE_TIMEOUT_MS);
        const cancellationIntervalId = setInterval(() => {
            let cancelled;
            try {
                cancelled = shouldCancel();
            } catch (error) {
                cleanup();
                worker.terminate();
                reject(error);
                return;
            }
            if (!cancelled) { return; }
            cleanup();
            worker.terminate();
            const error = createParallelParserCancellationError();
            reject(error);
        }, PARALLEL_WORKER_CANCELLATION_POLL_MS);
        /** @param {MessageEvent<unknown>} event */
        const onMessage = (event) => {
            const data = /** @type {ParallelParserWorkerMessage} */ (event.data);
            if (data?.id !== id) { return; }
            if (data.type !== 'result' && data.type !== 'parse-error') { return; }
            cleanup();
            if (data.type === 'result') {
                if (!Number.isSafeInteger(data.rowCount) || /** @type {number} */ (data.rowCount) < 0) {
                    worker.terminate();
                    const error = new Error('Term-bank parser worker returned an invalid row count');
                    reject(error);
                    return;
                }
                if (!Number.isSafeInteger(data.resultSentEpochMs) || /** @type {number} */ (data.resultSentEpochMs) < 0) {
                    worker.terminate();
                    reject(new Error('Term-bank parser worker returned an invalid result timestamp'));
                    return;
                }
                const profile = /** @type {NonNullable<typeof lastTermBankWasmParseProfile>|null} */ (data.profile ?? null);
                if (profile !== null) {
                    profile.sourcePreparationMs = sourcePreparationMs;
                    profile.sourceTransferredBytes = sourceTransferredBytes;
                    profile.resultDeliveryMs = Math.max(0, Date.now() - /** @type {number} */ (data.resultSentEpochMs));
                }
                const chunk = /** @type {TermBankColumnChunk|null} */ (data.chunk ?? null);
                // Only this request-scoped channel from the bundled parser
                // worker can restore producer provenance after transfer.
                if (chunk?.preparedLookupIndexes instanceof Map) {
                    for (const index of chunk.preparedLookupIndexes.values()) {
                        if (index.nativeEncodingProof) { rememberNativeTermLookupEncoding(index.bytes, index.nativeEncodingProof); }
                    }
                }
                const ownsContentBytes = (
                    data.ownsContentBytes === true && data.borrowsWorkerMemory !== true &&
                    registerOwnedTermContent(chunk?.contentBytesBuffer)
                );
                resolve({
                    chunk,
                    profile,
                    error: null,
                    finishedAt: safePerformance.now(),
                    rowCount: /** @type {number} */ (data.rowCount),
                    borrowsWorkerMemory: (
                        data.borrowsWorkerMemory === true ||
                        (
                            typeof SharedArrayBuffer === 'function' &&
                            chunk?.contentBytesBuffer?.buffer instanceof SharedArrayBuffer && !ownsContentBytes
                        )
                    ),
                });
            } else {
                worker.terminate();
                const error = data.error ?? {message: 'Parallel term-bank parse failed'};
                resolve({chunk: null, profile: null, error, finishedAt: safePerformance.now(), rowCount: 0, borrowsWorkerMemory: false});
            }
        };
        /** @param {ErrorEvent} event */
        const onError = (event) => {
            cleanup();
            worker.terminate();
            const error = new Error(event.message || 'Term-bank parser worker failed');
            reject(error);
        };
        /** @param {MessageEvent<unknown>} _event */
        const onMessageError = (_event) => {
            cleanup();
            worker.terminate();
            const error = new Error('Term-bank parser worker returned an invalid message');
            reject(error);
        };
        const cleanup = () => {
            clearTimeout(timeoutId);
            clearInterval(cancellationIntervalId);
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onError);
            worker.removeEventListener('messageerror', onMessageError);
        };
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
        worker.addEventListener('messageerror', onMessageError);
        try {
            if (shouldCancel()) {
                cleanup();
                worker.terminate();
                const error = createParallelParserCancellationError();
                reject(error);
                return;
            }
            const lateZstdAssets = options.precompressTermContentBlocks === true && !zstdAssetsSentToWorkers.has(worker) ?
                getCompiledTermContentZstdAssets() :
                null;
            if (lateZstdAssets !== null) {
                zstdAssetsSentToWorkers.add(worker);
            }
            if (useDirectBlob) {
                worker.postMessage({
                    type: 'parse',
                    id,
                    directRunId,
                    directEntries: sources,
                    ...(lateZstdAssets !== null ? {zstdModule: lateZstdAssets.module, zstdDictionary: lateZstdAssets.dictionary} : {}),
                    sourceSentEpochMs: Date.now(),
                    version,
                    options,
                });
            } else {
                worker.postMessage({
                    type: 'parse',
                    id,
                    sourceBuffers,
                    ...(hasCompressedSources ? {sourceMetadata} : {}),
                    ...(lateZstdAssets !== null ? {zstdModule: lateZstdAssets.module, zstdDictionary: lateZstdAssets.dictionary} : {}),
                    sourceSentEpochMs: Date.now(),
                    version,
                    options,
                }, sourceBuffers);
            }
        } catch (error) {
            cleanup();
            worker.terminate();
            const dispatchError = new Error(`Failed to dispatch term-bank parser worker: ${error}`);
            reject(dispatchError);
        }
    });
}

/**
 * Keeps cancellation responsive during worker startup and source ZIP reads.
 * Pending promises remain observed after cancellation. The run's pool lease
 * retires its startup workers; the importer owns cancellation of ZIP reads.
 * @template T
 * @param {Promise<T>[]} promises
 * @param {() => boolean} shouldCancel
 * @returns {Promise<T[]>}
 */
function waitForParallelWork(promises, shouldCancel) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => { clearInterval(cancellationIntervalId); };
        /** @param {T[]} value */
        const settleResolve = (value) => {
            if (settled) { return; }
            settled = true;
            cleanup();
            resolve(value);
        };
        /** @param {unknown} error */
        const settleReject = (error) => {
            if (settled) { return; }
            settled = true;
            cleanup();
            reject(createParallelParserError(error));
        };
        const pollCancellation = () => {
            try {
                if (shouldCancel()) { settleReject(createParallelParserCancellationError()); }
            } catch (error) {
                settleReject(error);
            }
        };
        const cancellationIntervalId = setInterval(pollCancellation, PARALLEL_WORKER_CANCELLATION_POLL_MS);
        void Promise.all(promises).then(settleResolve, settleReject);
        pollCancellation();
    });
}

/** @returns {Error} */
function createParallelParserCancellationError() {
    const error = new Error('Parallel term-bank parsing was cancelled');
    error.name = 'AbortError';
    return error;
}

/**
 * @param {unknown} value
 * @returns {Error}
 */
function createParallelParserError(value) {
    const data = /** @type {{name?: unknown, message?: unknown, stack?: unknown}|null} */ (
        typeof value === 'object' ? value : null
    );
    const message = typeof data?.message === 'string' ? data.message : `${value}`;
    let error;
    switch (data?.name) {
        case 'TermBankWasmResourceError': error = new TermBankWasmResourceError(message); break;
        case 'DictionarySourceIntegrityError': error = new DictionarySourceIntegrityError(message); break;
        default: error = new Error(message); break;
    }
    if (typeof data?.name === 'string' && data.name.length > 0) { error.name = data.name; }
    if (typeof data?.stack === 'string') { error.stack = data.stack; }
    return error;
}

/**
 * Overlaps storage of the first source-bank group with parsing of the second.
 * The first result is detached from WASM memory before the parser heap is
 * reused; storage callbacks remain serialized in archive order.
 * @param {Uint8Array[]} contentBytes
 * @param {number} version
 * @param {(chunk: TermBankColumnChunk, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} onChunk
 * @param {TermBankColumnParserOptions} [options]
 * @returns {Promise<boolean>}
 */
export async function parseTermBankWithWasmColumnChunksOverlapped(contentBytes, version, onChunk, options = {}) {
    if (contentBytes.length < 4 || options.emitContentSlab !== true) { return false; }

    let totalBytes = 0;
    for (const bytes of contentBytes) { totalBytes += bytes.byteLength; }
    const groups = partitionSourceBanks(contentBytes, totalBytes, OVERLAPPED_SOURCE_GROUP_COUNT);
    const groupBytes = groups.map((group) => {
        let result = 0;
        for (const bytes of group) { result += bytes.byteLength; }
        return result;
    });
    /** @type {Array<NonNullable<typeof lastTermBankWasmParseProfile>>} */
    const profiles = [];
    let processedRows = 0;
    let sinkWorkMs = 0;
    let sinkTail = Promise.resolve();
    /** @type {Error|null} */
    let parseError = null;

    try {
        for (let groupIndex = 0; groupIndex < groups.length; ++groupIndex) {
            await parseTermBankWithWasmColumnChunks(
                groups[groupIndex],
                version,
                (chunk) => {
                    const stableChunk = groupIndex + 1 < groups.length ? copyWasmBackedColumnChunk(chunk) : chunk;
                    const rowCount = stableChunk.rowCount;
                    processedRows += rowCount;
                    const totalRows = groupIndex + 1 === groups.length ?
                        processedRows :
                        Math.max(250_001, Math.round(rowCount * totalBytes / Math.max(1, groupBytes[groupIndex])));
                    const progress = {
                        processedRows,
                        totalRows,
                        chunkIndex: groupIndex + 1,
                        chunkCount: groups.length,
                    };
                    sinkTail = sinkTail.then(async () => {
                        const startedAt = Date.now();
                        await onChunk(stableChunk, progress);
                        sinkWorkMs += Math.max(0, Date.now() - startedAt);
                    });
                    void sinkTail.catch(() => {});
                },
                DEFAULT_ROW_CHUNK_SIZE,
                {...options, maxPendingChunks: 1, singleChunk: true},
            );
            const profile = lastTermBankWasmParseProfile;
            if (profile === null) { throw new Error('Term-bank parser profile is unavailable'); }
            profiles.push(profile);
        }
    } catch (error) {
        parseError = error instanceof Error ? error : new Error(`${error}`);
    }

    /** @type {Error|null} */
    let sinkError = null;
    try {
        await sinkTail;
    } catch (error) {
        sinkError = error instanceof Error ? error : new Error(`${error}`);
    }
    if (parseError !== null) { throw parseError; }
    if (sinkError !== null) { throw sinkError; }
    lastTermBankWasmParseProfile = aggregateSequentialParseProfiles(profiles, processedRows, sinkWorkMs);
    return true;
}

/**
 * Partitions moderate precompressed sources into an exact multiple of the
 * worker count with a single-bank group 0 (to start the ordered sink early),
 * heavier multi-bank groups up front, and uniform smaller groups in the tail
 * wave so no straggler wave or heavy final group stalls parallel completion.
 * @template T
 * @param {T[]} contentBytes
 * @param {number} groupCount
 * @returns {T[][]}
 */
function partitionSourceBanksFrontLoaded(contentBytes, groupCount) {
    const count = Math.min(groupCount, contentBytes.length);
    if (count <= 2) {
        return [contentBytes.slice(0, 1), contentBytes.slice(1)];
    }
    /** @type {T[][]} */
    const groups = [contentBytes.slice(0, 1)];
    const remainingBanks = contentBytes.length - 1;
    const remainingGroups = count - 1;
    const baseSize = Math.floor(remainingBanks / remainingGroups);
    const extraGroups = remainingBanks % remainingGroups;
    let cursor = 1;
    for (let i = 0; i < remainingGroups; ++i) {
        const size = baseSize + (i < extraGroups ? 1 : 0);
        groups.push(contentBytes.slice(cursor, cursor + size));
        cursor += size;
    }
    return groups;
}

/**
 * Partitions single-wave precompressed sources into contiguous byte-balanced
 * groups so every worker finishes together without an idle single-bank worker.
 * @template T
 * @param {T[]} contentBytes
 * @param {number} groupCount
 * @param {boolean} [splitFirstGroup=false]
 * @param {number} [splitTailGroups=0]
 * @returns {T[][]}
 */
export function partitionSourceBanksBalanced(contentBytes, groupCount, splitFirstGroup = false, splitTailGroups = 0) {
    const count = Math.min(groupCount, contentBytes.length);
    if (count <= 1) { return [[...contentBytes]]; }
    let remainingBytes = 0;
    for (const item of contentBytes) {
        remainingBytes += getPartitionSourceByteLength(item);
    }
    /** @type {T[][]} */
    const groups = [];
    let start = 0;
    for (let g = 0; g < count; ++g) {
        const remainingGroups = count - g;
        if (remainingGroups === 1) {
            groups.push(contentBytes.slice(start));
            break;
        }
        const target = remainingBytes / remainingGroups;
        let acc = 0;
        let end = start;
        const maxEnd = contentBytes.length - (remainingGroups - 1);
        while (end < maxEnd) {
            const next = acc + getPartitionSourceByteLength(contentBytes[end]);
            if (end > start && Math.abs(next - target) > Math.abs(acc - target)) {
                break;
            }
            acc = next;
            ++end;
        }
        groups.push(contentBytes.slice(start, end));
        remainingBytes -= acc;
        start = end;
    }
    if (splitFirstGroup && groups.length > 0 && groups[0].length >= 2) {
        const firstGroup = groups[0];
        const midpoint = findBalancedGroupMidpoint(firstGroup);
        groups.splice(0, 1, firstGroup.slice(0, midpoint), firstGroup.slice(midpoint));
    }
    if (splitTailGroups > 0 && groups.length > 2) {
        const tailCount = Math.min(splitTailGroups, groups.length - 2);
        const tailStart = groups.length - tailCount;
        /** @type {T[][]} */
        const splitTail = [];
        for (let i = tailStart; i < groups.length; ++i) {
            const group = groups[i];
            if (group.length < 2) {
                splitTail.push(group);
                continue;
            }
            const midpoint = findBalancedGroupMidpoint(group);
            splitTail.push(group.slice(0, midpoint), group.slice(midpoint));
        }
        groups.splice(tailStart, tailCount, ...splitTail);
    }
    return groups;
}

/**
 * Pairs adjacent single-bank groups for large plain dictionaries:
 * small inflection banks (`<= 4 MiB`) are paired together, and medium lemma
 * banks (`4 MiB < bytes <= 36 MiB`, sum `<= 72 MiB`) are paired together to
 * reduce MBTIDX11 overhead and eliminate runt tail blocks without mixing the
 * two classes or enlarging the largest solo banks (`> 36 MiB`).
 * @template T
 * @param {T[][]} groups
 * @param {boolean} [pairMediumBanks=true]
 * @returns {T[][]}
 */
export function pairLargePlainSingleBankGroups(groups, pairMediumBanks = true) {
    /** @type {T[][]} */
    const merged = [];
    for (let g = 0; g < groups.length; ++g) {
        const cur = groups[g];
        if (cur.length === 1) {
            const curBytes = getPartitionSourceByteLength(cur[0]);
            if (curBytes <= 4 * 1024 * 1024) {
                const run = [cur[0]];
                let runBytes = curBytes;
                while (run.length < 4 && g + 1 < groups.length) {
                    const next = groups[g + 1];
                    if (next.length !== 1) { break; }
                    const nextBytes = getPartitionSourceByteLength(next[0]);
                    if (nextBytes > 4 * 1024 * 1024 || runBytes + nextBytes > 16 * 1024 * 1024) { break; }
                    run.push(next[0]);
                    runBytes += nextBytes;
                    ++g;
                }
                merged.push(run);
                continue;
            }
            if (g + 1 < groups.length && groups[g + 1].length === 1) {
                const nextBytes = getPartitionSourceByteLength(groups[g + 1][0]);
                const pairMediumLemmaBanks = (
                    pairMediumBanks &&
                    curBytes <= 36 * 1024 * 1024 &&
                    nextBytes > 4 * 1024 * 1024 &&
                    nextBytes <= 36 * 1024 * 1024 &&
                    curBytes + nextBytes <= 72 * 1024 * 1024
                );
                if (pairMediumLemmaBanks) {
                    merged.push([cur[0], groups[g + 1][0]]);
                    ++g;
                    continue;
                }
            }
        }
        merged.push(cur);
    }
    return merged;
}

/**
 * @template T
 * @param {T[]} group
 * @returns {number}
 */
function findBalancedGroupMidpoint(group) {
    let total = 0;
    for (const item of group) { total += getPartitionSourceByteLength(item); }
    const half = total / 2;
    let bestIndex = 1;
    let bestDiff = Infinity;
    let running = 0;
    for (let i = 0; i < group.length - 1; ++i) {
        running += getPartitionSourceByteLength(group[i]);
        const diff = Math.abs(running - half);
        if (diff < bestDiff) {
            bestDiff = diff;
            bestIndex = i + 1;
        }
    }
    return bestIndex;
}

/**
 * @template T
 * @param {T[]} contentBytes
 * @param {number} totalBytes
 * @param {number} requestedGroupCount
 * @param {boolean} [splitFirstGroup=false]
 * @param {number} [splitTailGroups=0]
 * @returns {T[][]}
 */
function partitionSourceBanks(contentBytes, totalBytes, requestedGroupCount, splitFirstGroup = false, splitTailGroups = 0) {
    const groupCount = Math.min(requestedGroupCount, contentBytes.length);
    const groups = [];
    let start = 0;
    let consumedBytes = 0;
    for (let groupIndex = 0; groupIndex < groupCount - 1; ++groupIndex) {
        const remainingGroups = groupCount - groupIndex;
        const targetBytes = (totalBytes - consumedBytes) / remainingGroups;
        let end = start + 1;
        let bytes = getPartitionSourceByteLength(contentBytes[start]);
        const maxEnd = contentBytes.length - (remainingGroups - 1);
        while (end < maxEnd) {
            const nextBytes = bytes + getPartitionSourceByteLength(contentBytes[end]);
            if (Math.abs(nextBytes - targetBytes) > Math.abs(bytes - targetBytes)) { break; }
            bytes = nextBytes;
            ++end;
        }
        groups.push(contentBytes.slice(start, end));
        start = end;
        consumedBytes += bytes;
    }
    groups.push(contentBytes.slice(start));
    // Start the ordered sink sooner without enlarging any later source group.
    // Compressed single-bank groups retain the fused native parser path.
    const firstGroup = groups[0];
    if (splitFirstGroup && firstGroup.length >= 2) {
        const midpoint = Math.floor(firstGroup.length / 2);
        groups.splice(0, 1, firstGroup.slice(0, midpoint), firstGroup.slice(midpoint));
    }
    if (splitTailGroups > 0 && groups.length > 2) {
        const tailCount = Math.min(splitTailGroups, groups.length - 2);
        const tailStart = groups.length - tailCount;
        /** @type {T[][]} */
        const splitTail = [];
        for (let i = tailStart; i < groups.length; ++i) {
            const group = groups[i];
            if (group.length < 2) {
                splitTail.push(group);
                continue;
            }
            const midpoint = findBalancedGroupMidpoint(group);
            splitTail.push(group.slice(0, midpoint), group.slice(midpoint));
        }
        const lastTail = splitTail[splitTail.length - 1];
        if (lastTail.length >= 4) {
            const midpoint = findBalancedGroupMidpoint(lastTail);
            splitTail.splice(-1, 1, lastTail.slice(0, midpoint), lastTail.slice(midpoint));
        }
        groups.splice(tailStart, tailCount, ...splitTail);
    }
    return groups;
}

/**
 * @param {unknown} source
 * @returns {number}
 */
function getPartitionSourceByteLength(source) {
    if (source instanceof Uint8Array) { return source.byteLength; }
    if (typeof source !== 'object' || source === null) { return 0; }
    const estimatedBytes = /** @type {unknown} */ (Reflect.get(source, 'estimatedBytes'));
    return typeof estimatedBytes === 'number' && Number.isFinite(estimatedBytes) ? estimatedBytes : 0;
}

/**
 * @param {ParallelTermBankSourceValue[]} values
 * @returns {number}
 */
function sumParallelSourceByteLengths(values) {
    let total = 0;
    for (const value of values) {
        total += value instanceof Uint8Array ? value.byteLength : value.uncompressedSize;
    }
    return total;
}

/**
 * Computes the source-read wall time without spreading an import-wide source
 * list into Math.max. Large valid dictionaries can contain more sources than
 * the engine's function-argument limit.
 * @param {Array<{resolvedAt: number}>} sources
 * @param {number} startedAt
 * @returns {number}
 */
export function getParallelSourceReadWallMs(sources, startedAt) {
    let finishedAt = startedAt;
    for (const {resolvedAt} of sources) {
        finishedAt = Math.max(finishedAt, resolvedAt);
    }
    return Math.max(0, finishedAt - startedAt);
}

/**
 * Projected diagnostics can reuse the result's owned key arena. Check the
 * actual bytes so foreign or incomplete plans keep the independent-copy path.
 * @param {Uint8Array|undefined} bytes
 * @param {number} index
 * @param {Uint32Array} offsets
 * @param {Uint16Array} lengths
 * @param {Uint8Array} ownedStrings
 * @returns {Uint8Array|undefined}
 */
function copyProjectedMediaKeyBytes(bytes, index, offsets, lengths, ownedStrings) {
    if (!(bytes instanceof Uint8Array)) { return void 0; }
    const offset = offsets[index];
    const length = lengths[index];
    if (
        bytes.byteLength === 0 || bytes.byteLength !== length ||
        !Number.isInteger(offset) || offset + length > ownedStrings.byteLength
    ) { return new Uint8Array(bytes); }
    for (let i = 0; i < length; ++i) {
        if (bytes[i] !== ownedStrings[offset + i]) { return new Uint8Array(bytes); }
    }
    return ownedStrings.subarray(offset, offset + length);
}

/**
 * The worker's live inflated-source capability bounds this synchronous read.
 * Native projection proves complete collector semantics, not merely a media
 * hint, and returns one quoted token without allocating or changing the heap.
 * Foreign/private views and general results retain the JavaScript collector.
 * @param {ParsedTermBankRow} row
 * @param {PreloadedTermBankSource|undefined} source
 * @returns {string[]|null}
 */
function tryProjectNativeGlossaryImagePath(row, source) {
    if (typeof source === 'undefined' || row.glossaryJson.length > 0) { return null; }
    const bytes = row.glossaryJsonBytes;
    const {wasm, jsonPtr, jsonLength} = source;
    const project = wasm.project_single_glossary_image_path;
    if (
        typeof project !== 'function' || !(bytes instanceof Uint8Array) ||
        bytes.buffer !== wasm.memory.buffer || bytes.byteOffset < jsonPtr ||
        bytes.byteOffset + bytes.byteLength > jsonPtr + jsonLength
    ) { return null; }
    const span = project(bytes.byteOffset, bytes.byteLength);
    if (span === 0n) { return null; }
    const start = Number((span >> 32n) & 0xffffffffn);
    const length = Number(span & 0xffffffffn);
    const path = decodeJsonStringToken(bytes, start, length);
    return getImageMediaTypeFromFileName(path) === null ? null : [path];
}

/**
 * @param {TermBankColumnChunk} chunk
 * @param {boolean} [shareContentBytes=false]
 * @param {boolean} [projectImagePaths=false]
 * @param {boolean} [prepareLookupRoute=false]
 * @param {PreloadedTermBankSource|undefined} [preloadedSource]
 * @param {boolean} [columnarMedia=false]
 * @returns {ProjectedTermBankColumnChunk}
 * @throws {Error} If the native string plan is incomplete.
 */
export function copyWasmBackedColumnChunk(chunk, shareContentBytes = false, projectImagePaths = false, prepareLookupRoute = false, preloadedSource = void 0, columnarMedia = false) {
    // eslint-disable-next-line @stylistic/semi
    return copyColumnChunk(chunk, shareContentBytes, projectImagePaths, prepareLookupRoute, preloadedSource, columnarMedia, null)
}

/* eslint-disable @stylistic/semi */
/**
 * The parser worker calls this synchronously with a fresh native result, before
 * exposing the chunk. Whole native indexes already own exact v7 key columns;
 * reuse those columns without changing the generic snapshot helper's contract.
 * Segmented indexes keep their separate plans and the usual global-plan copy.
 * @param {TermBankColumnChunk} chunk
 * @param {boolean} shareContentBytes
 * @param {boolean} projectImagePaths
 * @param {boolean} prepareLookupRoute
 * @param {PreloadedTermBankSource|undefined} preloadedSource
 * @param {boolean} columnarMedia
 * @param {boolean} [omitContentBytes=false]
 * @param {boolean} [deduplicateProjectedMedia=false]
 * @param {boolean} [omitPreparedPlanStrings=false]
 * @returns {ProjectedTermBankColumnChunk}
 */
export function copyWasmBackedColumnChunkForWorker(chunk, shareContentBytes, projectImagePaths, prepareLookupRoute, preloadedSource, columnarMedia, omitContentBytes = false, deduplicateProjectedMedia = false, omitPreparedPlanStrings = false) {
    const indexes = chunk.preparedLookupIndexes
    const prepared = indexes?.size === 1 ? indexes.get(`0:${chunk.rowCount}`) : void 0
    const plan = chunk.termRecordPreinternedPlan
    const ownedIndex = prepared?.preinternedPlan === plan && prepared.bytes.buffer instanceof ArrayBuffer && prepared.bytes.buffer !== plan.stringsBuffer.buffer ?
        prepared.bytes :
        null
    return copyColumnChunk(chunk, shareContentBytes, projectImagePaths, prepareLookupRoute, preloadedSource, columnarMedia, ownedIndex, omitContentBytes, deduplicateProjectedMedia, omitPreparedPlanStrings)
}
/* eslint-enable @stylistic/semi */

/**
 * @param {TermBankColumnChunk} chunk
 * @param {boolean} shareContentBytes
 * @param {boolean} projectImagePaths
 * @param {boolean} prepareLookupRoute
 * @param {PreloadedTermBankSource|undefined} preloadedSource
 * @param {boolean} columnarMedia
 * @param {Uint8Array|null} ownedIndex
 * @param {boolean} [omitContentBytes=false]
 * @param {boolean} [deduplicateProjectedMedia=false]
 * @param {boolean} [omitPreparedPlanStrings=false]
 * @returns {ProjectedTermBankColumnChunk}
 * @throws {Error} If the native string plan is incomplete.
 */
function copyColumnChunk(chunk, shareContentBytes, projectImagePaths, prepareLookupRoute, preloadedSource, columnarMedia, ownedIndex, omitContentBytes = false, deduplicateProjectedMedia = false, omitPreparedPlanStrings = false) {
    const sourceContentMetaList = chunk.contentMetaList ?? new Uint32Array(0);
    const plan = chunk.termRecordPreinternedPlan;
    // Fresh distinct 0-byte ArrayBuffer when precompressed unique columns
    // replace per-row metadata, so group-local aliasing checks stay distinct.
    const contentMetaList = omitContentBytes ?
        new Uint32Array(0) :
        ((
            chunk.contentMetaByUniqueIndex === true &&
            sourceContentMetaList.buffer instanceof ArrayBuffer &&
            sourceContentMetaList.buffer !== plan.stringsBuffer.buffer
        ) ?
            sourceContentMetaList :
            new Uint32Array(sourceContentMetaList));
    let {contentBytesLength} = chunk;
    if (typeof contentBytesLength === 'undefined') {
        contentBytesLength = 0;
        for (let i = 0; i < contentMetaList.length; i += CONTENT_META_U32_FIELDS) {
            contentBytesLength = Math.max(contentBytesLength, contentMetaList[i] + contentMetaList[i + 1]);
        }
    }
    const contentBytesStart = chunk.contentBytesBaseOffset ?? 0;
    const contentBytesSource = omitContentBytes ?
        void 0 :
        chunk.contentBytesBuffer?.subarray(
            contentBytesStart,
            contentBytesStart + contentBytesLength,
        );
    let contentBytesBuffer;
    if (omitContentBytes) {
        // Fresh distinct 0-byte ArrayBuffer so group-local aliasing checks
        // never confuse an omitted content slab with deferred plan columns.
        contentBytesBuffer = new Uint8Array(0);
    } else if (
        typeof contentBytesSource !== 'undefined' &&
        shareContentBytes &&
        typeof SharedArrayBuffer === 'function'
    ) {
        if (contentBytesSource.buffer instanceof SharedArrayBuffer) {
            contentBytesBuffer = contentBytesSource;
        } else {
            contentBytesBuffer = new Uint8Array(new SharedArrayBuffer(contentBytesLength));
            contentBytesBuffer.set(contentBytesSource);
        }
    } else {
        contentBytesBuffer = contentBytesSource?.slice();
    }
    const stringOffsets = plan.stringOffsets;
    if (!(stringOffsets instanceof Uint32Array)) {
        throw new Error('Term record string offsets are unavailable');
    }
    /* eslint-disable @stylistic/semi */
    const canOmitPlanStrings = (
        omitPreparedPlanStrings &&
        columnarMedia &&
        chunk.preparedLookupIndexes instanceof Map &&
        chunk.preparedLookupIndexes.size > 0 &&
        [...chunk.preparedLookupIndexes.values()].every((prepared) => getNativeTermLookupEncoding(prepared.bytes) !== null)
    )
    // v7/v9 has a 16-byte container header and a 32-byte base header.
    const ownedBaseHeader = (!canOmitPlanStrings && ownedIndex !== null) ? new Uint32Array(ownedIndex.buffer, ownedIndex.byteOffset + 16, 8) : null
    const ownedV9Flags = ownedBaseHeader !== null && ownedBaseHeader[3] === 9 ? ownedBaseHeader[6] : 0
    const ownedUseU8KeyLengths = (ownedV9Flags & 8) !== 0
    const ownedUseCompressedKeys = (ownedV9Flags & (16 | 128)) !== 0
    const ownedUseLz4BaseColumns = (ownedV9Flags & (64 | 256)) !== 0
    const ownedStoredStringsLength = ownedBaseHeader === null ?
        plan.stringsBuffer.byteLength :
        (ownedUseCompressedKeys ? ownedBaseHeader[7] : plan.stringsBuffer.byteLength)
    const ownedLengthsOffset = 48 + Math.ceil(ownedStoredStringsLength / 4) * 4
    const ownedLengthsByteLength = ownedUseU8KeyLengths ?
        Math.ceil(plan.stringLengths.length / 4) * 4 :
        plan.stringLengths.length * 2
    const ownedStrings = canOmitPlanStrings ?
        EMPTY_UINT8_ARRAY :
        ((ownedIndex === null || ownedUseCompressedKeys) ?
            new Uint8Array(plan.stringsBuffer) :
            ownedIndex.subarray(48, 48 + plan.stringsBuffer.byteLength))
    /* eslint-enable @stylistic/semi */
    /** @type {TermBankColumnChunk['mediaRows']} */
    const mediaRows = [];
    const usePrebuiltBatchMedia = (
        typeof chunk.batchProjectedMedia !== 'undefined' &&
        chunk.mediaRows.length === 0 &&
        columnarMedia &&
        projectImagePaths
    );
    const mediaRowCount = usePrebuiltBatchMedia ? 0 : chunk.mediaRows.length;
    const projectedRowIndexesBuf = columnarMedia && projectImagePaths && mediaRowCount > 0 ? new Uint32Array(mediaRowCount) : null;
    const projectedPathEndsBuf = columnarMedia && projectImagePaths && mediaRowCount > 0 ? new Uint32Array(mediaRowCount) : null;
    let projectedCount = 0;
    /** @type {string[]} */
    const projectedPaths = [];
    /** @type {Array<string|Uint8Array>} */
    const diagnosticKeys = [];
    let diagnosticByteLength = 0;
    const uniqueIndexList = chunk.contentUniqueIndexList;
    const rawUniqueCount = /** @type {{uniqueCount?: unknown}|null} */ (chunk.contentDedupPlan)?.uniqueCount;
    /** @type {Array<string[]|undefined>|null} */
    const cachedImagePathsByUnique = (
        projectImagePaths &&
        chunk.mediaRows.length > 1 &&
        uniqueIndexList !== null &&
        typeof rawUniqueCount === 'number' &&
        Number.isSafeInteger(rawUniqueCount) &&
        rawUniqueCount > 0 &&
        rawUniqueCount < chunk.mediaRows.length
    ) ?
        new Array(rawUniqueCount) :
        null;
    /** @type {Set<string>|null} */
    const seenProjectedPaths = columnarMedia && projectImagePaths && deduplicateProjectedMedia && chunk.mediaRows.length > 1 ?
        new Set() :
        null;
    for (const {index, row} of chunk.mediaRows) {
        let imagePaths;
        const uniqueIdx = cachedImagePathsByUnique !== null && uniqueIndexList !== null ? uniqueIndexList[index] : -1;
        if (uniqueIdx >= 0 && cachedImagePathsByUnique !== null && row.termEntryContentBytes.length > 0) {
            const cached = cachedImagePathsByUnique[uniqueIdx];
            if (typeof cached !== 'undefined') {
                // Skip exact content duplicates immediately when caller only needs
                // first-occurrence image references for metadata-free media imports.
                if (seenProjectedPaths !== null && cached.length > 0) { continue; }
                imagePaths = cached;
            } else {
                imagePaths = tryProjectNativeGlossaryImagePath(row, preloadedSource) ?? (tryCollectStrictGlossaryImagePaths(row.glossaryJson.length > 0 || !(row.glossaryJsonBytes instanceof Uint8Array) ?
                    row.glossaryJson :
                    glossaryJsonDecoder.decode(row.glossaryJsonBytes.buffer instanceof ArrayBuffer ?
                        row.glossaryJsonBytes :
                        new Uint8Array(row.glossaryJsonBytes))) ?? []);
                cachedImagePathsByUnique[uniqueIdx] = imagePaths;
            }
        } else {
            imagePaths = projectImagePaths && row.termEntryContentBytes.length > 0 ?
                (tryProjectNativeGlossaryImagePath(row, preloadedSource) ?? (tryCollectStrictGlossaryImagePaths(row.glossaryJson.length > 0 || !(row.glossaryJsonBytes instanceof Uint8Array) ?
                    row.glossaryJson :
                    glossaryJsonDecoder.decode(row.glossaryJsonBytes.buffer instanceof ArrayBuffer ?
                        row.glossaryJsonBytes :
                        new Uint8Array(row.glossaryJsonBytes))) ?? [])) :
                [];
        }
        const useProjectedPaths = imagePaths.length > 0;
        if (columnarMedia && useProjectedPaths) {
            let pathsToEmit = imagePaths;
            if (seenProjectedPaths !== null) {
                if (imagePaths.length === 1) {
                    const p = imagePaths[0];
                    if (seenProjectedPaths.has(p)) { continue; }
                    seenProjectedPaths.add(p);
                } else {
                    /** @type {string[]} */
                    const unseen = [];
                    for (const p of imagePaths) {
                        if (!seenProjectedPaths.has(p)) {
                            seenProjectedPaths.add(p);
                            unseen.push(p);
                        }
                    }
                    if (unseen.length === 0) { continue; }
                    pathsToEmit = unseen;
                }
            }
            // Only the worker transport uses these columns. Sequential
            // consumers and unsupported-media fallbacks keep their row shape.
            const expressionBytes = row.expressionBytes ?? chunk.expressionBytesList[index];
            const readingBytes = row.readingBytes ?? chunk.readingBytesList[index];
            const expression = row.expression.length > 0 || typeof expressionBytes === 'undefined' ? row.expression : expressionBytes;
            const reading = chunk.readingEqualsExpressionList[index] === 1 ?
                expression :
                (row.reading.length > 0 || typeof readingBytes === 'undefined' ? row.reading : readingBytes);
            diagnosticKeys.push(expression, reading);
            if (typeof expression !== 'string') { diagnosticByteLength += expression.byteLength; }
            if (reading !== expression && typeof reading !== 'string') { diagnosticByteLength += reading.byteLength; }
            if (projectedRowIndexesBuf !== null && projectedPathEndsBuf !== null) {
                projectedRowIndexesBuf[projectedCount] = index;
                if (pathsToEmit.length === 1) {
                    projectedPaths.push(pathsToEmit[0]);
                } else {
                    for (const path of pathsToEmit) { projectedPaths.push(path); }
                }
                projectedPathEndsBuf[projectedCount] = projectedPaths.length;
                ++projectedCount;
            }
            continue;
        }
        mediaRows.push({
            index,
            ...(useProjectedPaths ? {imagePaths} : {}),
            row: {
                ...row,
                expressionBytes: useProjectedPaths ?
                    copyProjectedMediaKeyBytes(row.expressionBytes, plan.expressionIndexes[index], stringOffsets, plan.stringLengths, ownedStrings) :
                    (row.expressionBytes instanceof Uint8Array ? new Uint8Array(row.expressionBytes) : void 0),
                readingBytes: useProjectedPaths ?
                    copyProjectedMediaKeyBytes(row.readingBytes, plan.readingIndexes[index], stringOffsets, plan.stringLengths, ownedStrings) :
                    (row.readingBytes instanceof Uint8Array ? new Uint8Array(row.readingBytes) : void 0),
                glossaryJsonBytes: !useProjectedPaths && row.glossaryJsonBytes instanceof Uint8Array ? new Uint8Array(row.glossaryJsonBytes) : void 0,
                termEntryContentBytes: useProjectedPaths ? EMPTY_UINT8_ARRAY : new Uint8Array(row.termEntryContentBytes),
            },
        });
    }
    if (!Number.isSafeInteger(diagnosticByteLength) || diagnosticByteLength > 0xffffffff || projectedPaths.length > 0xffffffff) {
        throw new TermBankWasmResourceError('Media diagnostic keys exceed their offset budget');
    }
    const projectedMedia = usePrebuiltBatchMedia ?
        chunk.batchProjectedMedia :
        (projectedCount === 0 || projectedRowIndexesBuf === null || projectedPathEndsBuf === null ?
            void 0 :
            {
                rowIndexes: projectedCount === projectedRowIndexesBuf.length ? projectedRowIndexesBuf : projectedRowIndexesBuf.slice(0, projectedCount),
                pathEnds: projectedCount === projectedPathEndsBuf.length ? projectedPathEndsBuf : projectedPathEndsBuf.slice(0, projectedCount),
                paths: projectedPaths,
                diagnosticKeys: copyMediaDiagnosticKeys(diagnosticKeys, diagnosticByteLength),
            });
    /* eslint-disable @stylistic/semi */
    const ownedLengths = canOmitPlanStrings ?
        EMPTY_UINT16_ARRAY :
        ((ownedIndex === null || ownedUseU8KeyLengths || ownedUseLz4BaseColumns) ?
            new Uint16Array(plan.stringLengths) :
            new Uint16Array(ownedIndex.buffer, ownedIndex.byteOffset + ownedLengthsOffset, plan.stringLengths.length))
    /* eslint-enable @stylistic/semi */
    const stablePlan = canOmitPlanStrings ?
        {
            stringLengths: EMPTY_UINT16_ARRAY,
            stringOffsets: void 0,
            stringHashes: void 0,
            stringsBuffer: EMPTY_UINT8_ARRAY,
            expressionIndexes: EMPTY_UINT16_ARRAY,
            readingIndexes: EMPTY_UINT16_ARRAY,
        } :
        {
            stringLengths: ownedLengths,
            stringOffsets: chunk.preparedLookupIndexes instanceof Map ?
                void 0 :
                new Uint32Array(stringOffsets),
            stringHashes: chunk.preparedLookupIndexes instanceof Map ?
                void 0 :
                (
                    plan.stringHashes instanceof Uint32Array ?
                        new Uint32Array(plan.stringHashes) :
                        void 0
                ),
            stringsBuffer: ownedStrings,
            expressionIndexes: ownedIndex === null ?
                new Uint32Array(plan.expressionIndexes) :
                (ownedUseLz4BaseColumns ?
                    new Uint16Array(plan.expressionIndexes) :
                    new Uint16Array(ownedIndex.buffer, ownedIndex.byteOffset + ownedLengthsOffset + ownedLengthsByteLength, chunk.rowCount)),
            // The fresh native producer writes actual IDs below its key count.
            // The v7 index bounds that count; generic snapshots stay full-width.
            readingIndexes: ownedIndex === null ?
                new Uint32Array(plan.readingIndexes) :
                new Uint16Array(plan.readingIndexes),
        };
    /** @type {Map<string, import('./term-lookup-index-preparation.js').PreparedTermLookupIndex>|undefined} */
    let preparedLookupIndexes;
    if (chunk.preparedLookupIndexes instanceof Map) {
        preparedLookupIndexes = new Map();
        for (const [key, prepared] of chunk.preparedLookupIndexes) {
            const bytes = prepared.bytes.buffer === plan.stringsBuffer.buffer ?
                new Uint8Array(prepared.bytes) :
                prepared.bytes;
            const nativeEncodingProof = getNativeTermLookupEncoding(prepared.bytes);
            if (nativeEncodingProof !== null && bytes !== prepared.bytes) {
                rememberNativeTermLookupEncoding(bytes, nativeEncodingProof);
            }
            const omitDerived = bytes.byteLength >= 16 &&
            new DataView(bytes.buffer, bytes.byteOffset + 12, 4).getUint32(0, true) === 0;
            const routeFilter = prepared.routeFilter ?? (
                (prepareLookupRoute || omitDerived) && prepared.planOmittedForNativeIndex !== true ?
                    buildTermLookupFilter(prepared.preinternedPlan.stringHashes) :
                    null
            );
            const leadByteMask = prepared.leadByteMask ?? (
                (prepareLookupRoute || omitDerived) && prepared.planOmittedForNativeIndex !== true ?
                    buildTermLookupLeadByteMask(prepared.preinternedPlan.stringsBuffer, prepared.preinternedPlan.stringOffsets, prepared.preinternedPlan.stringLengths) :
                    null
            );
            preparedLookupIndexes.set(key, {
                bytes,
                ...(canOmitPlanStrings ? {planOmittedForNativeIndex: true} : {}),
                preinternedPlan: canOmitPlanStrings ? OMITTED_NATIVE_PREINTERNED_PLAN : (prepared.preinternedPlan === plan ? stablePlan : prepared.preinternedPlan),
                ...(routeFilter !== null ? {routeFilter} : {}),
                ...(leadByteMask !== null ? {leadByteMask} : {}),
                ...(nativeEncodingProof === null ? {} : {nativeEncodingProof}),
            });
        }
    }
    const omitUnusedRowColumns = canOmitPlanStrings && mediaRows.length === 0;
    /** @type {number|undefined} */
    let uniformScore;
    /** @type {Int32Array|Float64Array} */
    let copiedScoreList;
    if (
        omitUnusedRowColumns &&
        chunk.scoreList instanceof Int32Array &&
        chunk.rowCount > 0 &&
        chunk.scoreList.length >= chunk.rowCount
    ) {
        const sourceScores = chunk.scoreList;
        const firstScore = sourceScores[0];
        let allSame = true;
        for (let i = 1, ii = chunk.rowCount; i < ii; ++i) {
            if (sourceScores[i] !== firstScore) {
                allSame = false;
                break;
            }
        }
        if (allSame) {
            uniformScore = firstScore;
            copiedScoreList = EMPTY_INT32_ARRAY;
        } else {
            copiedScoreList = new Int32Array(sourceScores);
        }
    } else {
        copiedScoreList = chunk.scoreList instanceof Float64Array ?
            new Float64Array(chunk.scoreList) :
            new Int32Array(chunk.scoreList);
    }
    const rawDedupPlan = /** @type {unknown} */ (chunk.contentDedupPlan);
    let copiedDedupPlan = rawDedupPlan;
    if (typeof rawDedupPlan === 'object' && rawDedupPlan !== null) {
        const rawUniqueRowIndexes = /** @type {unknown} */ (Reflect.get(rawDedupPlan, 'uniqueRowIndexes'));
        if (
            rawUniqueRowIndexes instanceof Uint32Array &&
            (
                !(rawUniqueRowIndexes.buffer instanceof ArrayBuffer) ||
                Reflect.get(rawUniqueRowIndexes.buffer, 'resizable') === true ||
                rawUniqueRowIndexes.buffer === plan.stringsBuffer.buffer ||
                rawUniqueRowIndexes.buffer === chunk.contentUniqueIndexList?.buffer ||
                rawUniqueRowIndexes.byteOffset !== 0 ||
                rawUniqueRowIndexes.byteLength !== rawUniqueRowIndexes.buffer.byteLength
            )
        ) {
            copiedDedupPlan = {...rawDedupPlan, uniqueRowIndexes: new Uint32Array(rawUniqueRowIndexes)};
        }
    }
    return {
        ...chunk,
        contentDedupPlan: /** @type {TermBankColumnChunk['contentDedupPlan']} */ (copiedDedupPlan),
        expressionBytesList: chunk.expressionBytesList.map((bytes) => new Uint8Array(bytes)),
        readingBytesList: chunk.readingBytesList.map((bytes) => new Uint8Array(bytes)),
        readingEqualsExpressionList: omitUnusedRowColumns ? EMPTY_UINT8_ARRAY : new Uint8Array(chunk.readingEqualsExpressionList),
        scoreList: copiedScoreList,
        ...(typeof uniformScore === 'number' ? {uniformScore} : {}),
        sequenceList: omitUnusedRowColumns ?
            EMPTY_INT32_ARRAY :
            (chunk.sequenceList instanceof Float64Array ?
                new Float64Array(chunk.sequenceList) :
                new Int32Array(chunk.sequenceList)),
        contentBytesList: chunk.contentBytesList.map((bytes) => new Uint8Array(bytes)),
        contentHash1List: chunk.contentHash1List.length === 0 ? EMPTY_UINT32_ARRAY : new Uint32Array(chunk.contentHash1List),
        contentHash2List: chunk.contentHash2List.length === 0 ? EMPTY_UINT32_ARRAY : new Uint32Array(chunk.contentHash2List),
        contentBytesBuffer,
        contentBytesBaseOffset: 0,
        contentMetaList,
        ...(omitContentBytes ? {contentMetaByUniqueIndex: true} : {}),
        contentUniqueIndexList: chunk.contentUniqueIndexList === null ?
            null :
            new Uint32Array(chunk.contentUniqueIndexList),
        mediaRows,
        ...(typeof projectedMedia === 'undefined' ? {} : {projectedMedia}),
        termRecordPreinternedPlan: stablePlan,
        ...(typeof preparedLookupIndexes === 'undefined' ? {} : {preparedLookupIndexes}),
    };
}

/**
 * @param {Array<NonNullable<typeof lastTermBankWasmParseProfile>>} profiles
 * @param {number} rowCount
 * @param {number} chunkDispatchMs
 * @returns {NonNullable<typeof lastTermBankWasmParseProfile>}
 */
function aggregateSequentialParseProfiles(profiles, rowCount, chunkDispatchMs) {
    /**
     * @param {keyof NonNullable<typeof lastTermBankWasmParseProfile>} key
     * @returns {number}
     */
    const sum = (key) => {
        let result = 0;
        for (const profile of profiles) {
            const value = profile[key];
            if (typeof value === 'number') { result += value; }
        }
        return result;
    };
    return {
        experiments: profiles[0]?.experiments ?? snapshotTermBankExperiments(),
        fusedParseAttempts: sum('fusedParseAttempts'),
        fusedParseFallbacks: sum('fusedParseFallbacks'),
        discardedFusedParseMs: sum('discardedFusedParseMs'),
        discardedFusedRows: sum('discardedFusedRows'),
        bankSpanCount: sum('bankSpanCount'),
        escapedKeyDecodeCount: sum('escapedKeyDecodeCount'),
        validatedGlossaryReuseCount: sum('validatedGlossaryReuseCount'),
        globalExactContentReuseCount: sum('globalExactContentReuseCount'),
        fastGlossaryNormalizationCount: sum('fastGlossaryNormalizationCount'),
        fastGlossaryNormalizationFallbackCount: sum('fastGlossaryNormalizationFallbackCount'),
        fusedSingleBankGroups: sum('fusedSingleBankGroups'),
        maxWasmHeapBytes: Math.max(0, ...profiles.map((profile) => profile.maxWasmHeapBytes ?? 0)),
        bufferSetupMs: sum('bufferSetupMs'),
        allocationMs: sum('allocationMs'),
        nativeStringPlanAllocationMs: sum('nativeStringPlanAllocationMs'),
        copyJsonMs: sum('copyJsonMs'),
        parseBankMs: sum('parseBankMs'),
        encodeContentMs: sum('encodeContentMs'),
        recentContentDedupHitCount: sum('recentContentDedupHitCount'),
        rowDecodeMs: sum('rowDecodeMs'),
        mediaHintRowsSkipped: sum('mediaHintRowsSkipped'),
        nativeStringPlanMs: sum('nativeStringPlanMs'),
        nativeStringPlanChunkCount: sum('nativeStringPlanChunkCount'),
        nativeStringPlanFallbackChunkCount: sum('nativeStringPlanFallbackChunkCount'),
        chunkDispatchMs,
        sourcePreparationMs: sum('sourcePreparationMs'),
        sourceDeliveryMs: sum('sourceDeliveryMs'),
        sourceTransferredBytes: sum('sourceTransferredBytes'),
        sourceInflateMs: sum('sourceInflateMs'),
        sourceCrcMs: sum('sourceCrcMs'),
        sourceCrcScannedBytes: sum('sourceCrcScannedBytes'),
        sourceCrcReusedBytes: sum('sourceCrcReusedBytes'),
        sourceCrcReusedGlossaryCount: sum('sourceCrcReusedGlossaryCount'),
        sourceCompressedBytes: sum('sourceCompressedBytes'),
        sourceUncompressedBytes: sum('sourceUncompressedBytes'),
        maxDenseFormMetaCapacity: Math.max(0, ...profiles.map((profile) => profile.maxDenseFormMetaCapacity ?? 0)),
        maxCompressedRetryInputBytes: Math.max(0, ...profiles.map((profile) => profile.maxCompressedRetryInputBytes ?? 0)),
        resultCopyMs: sum('resultCopyMs'),
        resultDeliveryMs: sum('resultDeliveryMs'),
        orderedSinkWaitMs: sum('orderedSinkWaitMs'),
        borrowedContentResultCount: sum('borrowedContentResultCount'),
        nativeLookupScratchReusedBytes: sum('nativeLookupScratchReusedBytes'),
        compactContentMetadataGroups: sum('compactContentMetadataGroups'),
        compactContentMetadataBytesAvoided: sum('compactContentMetadataBytesAvoided'),
        nativeLookupScratchReuseGroups: sum('nativeLookupScratchReuseGroups'),
        nativeLookupScratchReuseMisses: sum('nativeLookupScratchReuseMisses'),
        nativeSegmentedLookupSegments: sum('nativeSegmentedLookupSegments'),
        nativeSegmentedLookupFallbacks: sum('nativeSegmentedLookupFallbacks'),
        directLookupArenaSegments: sum('directLookupArenaSegments'),
        directLookupArenaCopiedBytesAvoided: sum('directLookupArenaCopiedBytesAvoided'),
        lookupCompactionSourceValidationPasses: sum('lookupCompactionSourceValidationPasses'),
        lookupIndexPrepareMs: sum('lookupIndexPrepareMs'),
        lookupIndexCompactMs: sum('lookupIndexCompactMs'),
        lookupIndexEncodeMs: sum('lookupIndexEncodeMs'),
        rowCount,
        metaCapacity: sum('metaCapacity'),
        metaAllocatedBytes: sum('metaAllocatedBytes'),
        encodedContentBytes: sum('encodedContentBytes'),
        contentCapacity: sum('contentCapacity'),
        initialContentBytesPerRow: profiles[0]?.initialContentBytesPerRow ?? 0,
        chunkCount: profiles.length,
        chunkSize: 0,
        maxPendingChunks: 1,
        minimalDecode: true,
        includeContentMetadata: true,
        copyContentBytes: false,
        reuseExpressionForReadingDecode: true,
        skipTagRuleDecode: true,
        lazyGlossaryDecode: true,
        mediaHintFastScan: false,
    };
}

/**
 * @param {Uint8Array} contentBytes
 * @param {number} version
 * @returns {Promise<{expression: string, reading: string, definitionTags: string, rules: string, score: number, glossaryJson: string, sequence: number|null, termTags: string, termEntryContentHash1?: number, termEntryContentHash2?: number, termEntryContentBytes: Uint8Array}[]>}
 */
export async function parseTermBankWithWasm(contentBytes, version) {
    /** @type {{expression: string, reading: string, definitionTags: string, rules: string, score: number, glossaryJson: string, sequence: number|null, termTags: string, termEntryContentHash1?: number, termEntryContentHash2?: number, termEntryContentBytes: Uint8Array}[]} */
    const rows = [];
    await parseTermBankWithWasmChunks(
        contentBytes,
        version,
        (chunk) => {
            rows.push(...chunk);
        },
        DEFAULT_ROW_CHUNK_SIZE,
        {copyContentBytes: true},
    );
    return rows;
}

/**
 * Builds the exact-lookup route Bloom filter inside parser WASM memory,
 * bit-identical to `buildTermLookupFilter`, avoiding cold JS worker loops.
 * Never grows linear memory so live views and `.buffer` identities stay stable.
 * @param {TermBankWasmExports} wasm
 * @param {Uint32Array|undefined} hashes
 * @param {number} [scratchPtr=0]
 * @param {number} [scratchBytes=0]
 * @returns {Uint32Array|null}
 */
function buildTermLookupFilterNative(wasm, hashes, scratchPtr = 0, scratchBytes = 0) {
    if (
        typeof wasm.build_term_lookup_filter !== 'function' ||
        !(hashes instanceof Uint32Array) ||
        hashes.length === 0 ||
        hashes.length >= 0xffff
    ) {
        return null;
    }
    const keyCount = hashes.length;
    const wordCount = (keyCount * 20 + 31) >>> 5;
    const totalWords = 1 + wordCount;
    const outBytes = totalWords * 4;
    const canReuseScratch = scratchPtr > 0 && scratchBytes >= outBytes && hashes.buffer === wasm.memory.buffer;
    if (canReuseScratch) {
        const written = wasm.build_term_lookup_filter(hashes.byteOffset, keyCount, scratchPtr, totalWords);
        if (written !== totalWords) { return null; }
        const result = new Uint32Array(totalWords);
        result.set(new Uint32Array(wasm.memory.buffer, scratchPtr, totalWords));
        return result;
    }
    if (
        typeof wasm.wasm_get_heap_ptr !== 'function' ||
        typeof wasm.wasm_set_heap_ptr !== 'function' ||
        typeof wasm.wasm_alloc_no_grow !== 'function'
    ) {
        return null;
    }
    const savedHeap = wasm.wasm_get_heap_ptr();
    try {
        const outPtr = wasm.wasm_alloc_no_grow(outBytes) >>> 0;
        if (outPtr === 0) { return null; }
        let hashesPtr;
        if (hashes.buffer === wasm.memory.buffer) {
            hashesPtr = hashes.byteOffset;
        } else {
            hashesPtr = wasm.wasm_alloc_no_grow(keyCount * 4) >>> 0;
            if (hashesPtr === 0) { return null; }
            new Uint32Array(wasm.memory.buffer, hashesPtr, keyCount).set(hashes);
        }
        const written = wasm.build_term_lookup_filter(hashesPtr, keyCount, outPtr, totalWords);
        if (written !== totalWords) { return null; }
        const result = new Uint32Array(totalWords);
        result.set(new Uint32Array(wasm.memory.buffer, outPtr, totalWords));
        return result;
    } finally {
        wasm.wasm_set_heap_ptr(savedHeap);
    }
}

/**
 * Builds the 32-byte first-UTF8-byte lookup route mask inside parser WASM memory,
 * bit-identical to `buildTermLookupLeadByteMask`. Never grows linear memory.
 * @param {TermBankWasmExports} wasm
 * @param {Uint8Array|undefined} stringsBuffer
 * @param {Uint32Array|undefined} stringOffsets
 * @param {Uint16Array|Uint32Array|undefined} stringLengths
 * @param {number} [scratchPtr=0]
 * @param {number} [scratchBytes=0]
 * @returns {Uint32Array|null}
 */
function buildTermLookupLeadByteMaskNative(wasm, stringsBuffer, stringOffsets, stringLengths, scratchPtr = 0, scratchBytes = 0) {
    const memory = wasm.memory.buffer;
    if (
        typeof wasm.build_term_lookup_lead_byte_mask !== 'function' ||
        !(stringsBuffer instanceof Uint8Array) ||
        !(stringOffsets instanceof Uint32Array) ||
        !(stringLengths instanceof Uint16Array) ||
        stringLengths.length === 0 ||
        stringOffsets.length < stringLengths.length ||
        stringsBuffer.buffer !== memory ||
        stringOffsets.buffer !== memory ||
        stringLengths.buffer !== memory
    ) {
        return null;
    }
    const keyCount = stringLengths.length;
    if (scratchPtr > 0 && scratchBytes >= 32) {
        const status = wasm.build_term_lookup_lead_byte_mask(
            stringsBuffer.byteOffset,
            stringsBuffer.byteLength,
            stringOffsets.byteOffset,
            stringLengths.byteOffset,
            keyCount,
            scratchPtr,
        );
        if (status !== 1) { return null; }
        const mask = new Uint32Array(8);
        mask.set(new Uint32Array(wasm.memory.buffer, scratchPtr, 8));
        return mask;
    }
    if (
        typeof wasm.wasm_get_heap_ptr !== 'function' ||
        typeof wasm.wasm_set_heap_ptr !== 'function' ||
        typeof wasm.wasm_alloc_no_grow !== 'function'
    ) {
        return null;
    }
    const savedHeap = wasm.wasm_get_heap_ptr();
    try {
        const outPtr = wasm.wasm_alloc_no_grow(32) >>> 0;
        if (outPtr === 0) { return null; }
        const status = wasm.build_term_lookup_lead_byte_mask(
            stringsBuffer.byteOffset,
            stringsBuffer.byteLength,
            stringOffsets.byteOffset,
            stringLengths.byteOffset,
            keyCount,
            outPtr,
        );
        if (status !== 1) { return null; }
        const mask = new Uint32Array(8);
        mask.set(new Uint32Array(wasm.memory.buffer, outPtr, 8));
        return mask;
    } finally {
        wasm.wasm_set_heap_ptr(savedHeap);
    }
}

const NATIVE_PACKED_RECORD_FIELDS_MIN_ROWS = 512;
const NATIVE_MAX_PACKED_RECORD_FIELDS_BYTES = 512 * 1024;
const NATIVE_LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED = 5;
const NATIVE_LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD = 6;
const NATIVE_LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4 = 7;

/**
 * Encodes bit-identical MRF5/MRF6 packed offset-run record fields and their
 * XXH32 checksum inside the live parser worker WASM instance.
 * @param {TermBankWasmExports|null|undefined} wasm
 * @param {{
 *   rowCount: number,
 *   uniqueIndexList: Uint32Array,
 *   uniqueLengths: Uint32Array,
 *   blockStartIndexes: Uint32Array,
 *   blockUncompressedLengths: Uint32Array,
 *   scoreList: Int32Array|Float64Array,
 *   inlineBlockOffsets?: boolean,
 *   unitLengths?: boolean,
 *   compactStorageTarget?: boolean,
 *   balancedStorageTarget?: boolean,
 *   preferLz4RecordFields?: boolean,
 * }} params
 * @returns {import('./term-record-packed-fields.js').PrecompressedPackedRecordFields|null}
 */
export function encodePrecompressedPackedRecordFieldsNative(wasm, params) {
    if (
        typeof wasm !== 'object' || wasm === null ||
        typeof wasm.encode_precompressed_packed_record_fields !== 'function' ||
        typeof wasm.hash_term_lookup_index_section !== 'function' ||
        typeof wasm.wasm_get_heap_ptr !== 'function' ||
        typeof wasm.wasm_set_heap_ptr !== 'function' ||
        typeof wasm.wasm_alloc_no_grow !== 'function'
    ) {
        return null;
    }
    const {
        rowCount,
        uniqueIndexList,
        uniqueLengths,
        blockStartIndexes,
        blockUncompressedLengths,
        scoreList,
        inlineBlockOffsets = false,
        unitLengths = false,
        preferLz4RecordFields = false,
    } = params;
    const uniqueCount = uniqueLengths.length;
    const blockCount = blockUncompressedLengths.length;
    if (
        rowCount < NATIVE_PACKED_RECORD_FIELDS_MIN_ROWS ||
        rowCount >= NATIVE_MAX_PACKED_RECORD_FIELDS_BYTES ||
        uniqueCount === 0 ||
        blockCount === 0 ||
        (inlineBlockOffsets && blockCount > RAW_TERM_CONTENT_INLINE_BLOCK_MAX_BATCH_BLOCKS) ||
        uniqueIndexList.length < rowCount ||
        !(scoreList instanceof Int32Array) ||
        scoreList.length < rowCount ||
        !canUsePackedBlockReferences(blockStartIndexes, blockUncompressedLengths, uniqueLengths)
    ) {
        return null;
    }
    const encodedBlockCount = (blockCount | (inlineBlockOffsets ? 0x80000000 : 0) | (unitLengths ? 0x40000000 : 0)) >>> 0;
    const scratchBytes = (uniqueCount * 4) + (((rowCount * 2) + 3) & ~3) + 32776;
    const initialMem = wasm.memory.buffer;
    const isShared = typeof SharedArrayBuffer === 'function' && initialMem instanceof SharedArrayBuffer;
    const alloc = (/** @type {number} */ size) => ((isShared ? wasm.wasm_alloc : /** @type {(s: number) => number} */ (wasm.wasm_alloc_no_grow))(size) >>> 0);
    const uniqueIndexInWasm = uniqueIndexList.buffer === initialMem;
    const scoreListInWasm = scoreList.buffer === initialMem;
    const savedHeap = wasm.wasm_get_heap_ptr();
    try {
        const outPtr = alloc(NATIVE_MAX_PACKED_RECORD_FIELDS_BYTES);
        const scratchPtr = alloc(scratchBytes);
        const uniqueLengthsPtr = unitLengths ? 0 : alloc(uniqueCount * 4);
        const blockStartsPtr = alloc((blockCount + 1) * 4);
        if (outPtr === 0 || scratchPtr === 0 || (!unitLengths && uniqueLengthsPtr === 0) || blockStartsPtr === 0) {
            return null;
        }
        let uniqueIndexPtr;
        if (uniqueIndexInWasm) {
            uniqueIndexPtr = uniqueIndexList.byteOffset;
        } else {
            uniqueIndexPtr = alloc(rowCount * 4);
            if (uniqueIndexPtr === 0) { return null; }
            new Uint32Array(wasm.memory.buffer, uniqueIndexPtr, rowCount).set(uniqueIndexList.subarray(0, rowCount));
        }
        let scoreListPtr;
        if (scoreListInWasm) {
            scoreListPtr = scoreList.byteOffset;
        } else {
            scoreListPtr = alloc(rowCount * 4);
            if (scoreListPtr === 0) { return null; }
            new Int32Array(wasm.memory.buffer, scoreListPtr, rowCount).set(scoreList.subarray(0, rowCount));
        }
        if (!unitLengths) {
            new Uint32Array(wasm.memory.buffer, uniqueLengthsPtr, uniqueCount).set(uniqueLengths);
        }
        new Uint32Array(wasm.memory.buffer, blockStartsPtr, blockCount + 1).set(blockStartIndexes);

        if ((preferLz4RecordFields || !isTermContentZstdInitialized()) && typeof wasm.encode_precompressed_packed_record_fields_lz4 === 'function') {
            const lz4OutCapacity = NATIVE_MAX_PACKED_RECORD_FIELDS_BYTES + 24;
            const lz4OutPtr = alloc(lz4OutCapacity);
            const summaryPtr = alloc(12);
            if (lz4OutPtr !== 0 && summaryPtr !== 0) {
                const ok = wasm.encode_precompressed_packed_record_fields_lz4(
                    rowCount,
                    uniqueCount,
                    encodedBlockCount,
                    uniqueIndexPtr,
                    uniqueLengthsPtr,
                    blockStartsPtr,
                    scoreListPtr,
                    outPtr,
                    NATIVE_MAX_PACKED_RECORD_FIELDS_BYTES,
                    scratchPtr,
                    lz4OutPtr,
                    lz4OutCapacity,
                    summaryPtr,
                );
                if (ok === 1) {
                    const summary = new Uint32Array(wasm.memory.buffer, summaryPtr, 3);
                    const totalBytes = summary[0];
                    const format = summary[1] === NATIVE_LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4 ?
                        NATIVE_LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_LZ4 :
                        NATIVE_LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED;
                    const hash = summary[2] >>> 0;
                    const bytes = new Uint8Array(totalBytes);
                    bytes.set(new Uint8Array(wasm.memory.buffer, lz4OutPtr, totalBytes));
                    return {bytes, format, hash, rowCount, uniqueCount, ...(inlineBlockOffsets ? {inlineBlockOffsets: true} : {})};
                }
                return null;
            }
        }

        const mrf5ByteLength = wasm.encode_precompressed_packed_record_fields(
            rowCount,
            uniqueCount,
            encodedBlockCount,
            uniqueIndexPtr,
            uniqueLengthsPtr,
            blockStartsPtr,
            scoreListPtr,
            outPtr,
            NATIVE_MAX_PACKED_RECORD_FIELDS_BYTES,
            scratchPtr,
        );
        if (mrf5ByteLength <= 0 || mrf5ByteLength > NATIVE_MAX_PACKED_RECORD_FIELDS_BYTES) {
            return null;
        }
        const mrf5View = new Uint8Array(wasm.memory.buffer, outPtr, mrf5ByteLength);
        let output = compressPackedRecordFields(mrf5View, rowCount, 1);
        const format = output === null ? NATIVE_LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED : NATIVE_LOOKUP_INDEX_RECORD_FIELDS_FORMAT_PACKED_ZSTD;
        /** @type {number} */
        let hash;
        if (output === null) {
            hash = wasm.hash_term_lookup_index_section(outPtr, mrf5ByteLength) >>> 0;
            output = new Uint8Array(mrf5ByteLength);
            output.set(mrf5View);
        } else if (output.byteLength <= NATIVE_MAX_PACKED_RECORD_FIELDS_BYTES) {
            new Uint8Array(wasm.memory.buffer, outPtr, output.byteLength).set(output);
            hash = wasm.hash_term_lookup_index_section(outPtr, output.byteLength) >>> 0;
        } else {
            return null;
        }
        return {
            bytes: output,
            format,
            hash,
            rowCount,
            uniqueCount,
            ...(inlineBlockOffsets ? {inlineBlockOffsets: true} : {}),
        };
    } finally {
        wasm.wasm_set_heap_ptr(savedHeap);
    }
}

/**
 * Validates unique content spans, partitions them into target-sized blocks, and
 * coalesces contiguous source runs inside parser WASM memory.
 * @param {TermBankWasmExports|null|undefined} wasm
 * @param {{
 *   contentMeta: Uint32Array,
 *   uniqueRowIndexes: Uint32Array,
 *   uniqueCount: number,
 *   useUniqueMeta: boolean,
 *   sourceByteLength: number,
 *   targetBytes: number,
 *   runCapacity: number,
 * }} params
 * @returns {{
 *   uniqueLengths: Uint32Array,
 *   uniqueHash1s: Uint32Array,
 *   uniqueHash2s: Uint32Array,
 *   blockUncompressedLengths: Uint32Array,
 *   blockStartIndexes: Uint32Array,
 *   spanOffsets: Uint32Array,
 *   spanLengths: Uint32Array,
 *   spanBlockStarts: Uint32Array,
 *   uncompressedBytes: number,
 * }|null}
 */
export function packPrecompressedContentSpansNative(wasm, params) {
    if (
        typeof wasm !== 'object' || wasm === null ||
        typeof wasm.pack_precompressed_content_spans !== 'function' ||
        typeof wasm.wasm_get_heap_ptr !== 'function' ||
        typeof wasm.wasm_set_heap_ptr !== 'function' ||
        typeof wasm.wasm_alloc_no_grow !== 'function'
    ) {
        return null;
    }
    const {
        contentMeta,
        uniqueRowIndexes,
        uniqueCount,
        useUniqueMeta,
        sourceByteLength,
        targetBytes,
        runCapacity,
    } = params;
    if (
        uniqueCount <= 0 ||
        targetBytes <= 0 ||
        sourceByteLength <= 0 ||
        runCapacity < 0 ||
        (!useUniqueMeta && uniqueRowIndexes.length < uniqueCount)
    ) {
        return null;
    }
    const initialMem = wasm.memory.buffer;
    const isShared = typeof SharedArrayBuffer === 'function' && initialMem instanceof SharedArrayBuffer;
    const alloc = (/** @type {number} */ size) => ((isShared ? wasm.wasm_alloc : /** @type {(s: number) => number} */ (wasm.wasm_alloc_no_grow))(size) >>> 0);
    const contentMetaInWasm = contentMeta.buffer === initialMem;
    const uniqueRowIndexesInWasm = !useUniqueMeta && uniqueRowIndexes.buffer === initialMem;
    const savedHeap = wasm.wasm_get_heap_ptr();
    try {
        let contentMetaPtr;
        if (contentMetaInWasm) {
            contentMetaPtr = contentMeta.byteOffset;
        } else {
            contentMetaPtr = alloc(contentMeta.byteLength);
            if (contentMetaPtr === 0) { return null; }
            new Uint32Array(wasm.memory.buffer, contentMetaPtr, contentMeta.length).set(contentMeta);
        }
        let uniqueRowIndexesPtr = 0;
        if (!useUniqueMeta) {
            if (uniqueRowIndexesInWasm) {
                uniqueRowIndexesPtr = uniqueRowIndexes.byteOffset;
            } else {
                uniqueRowIndexesPtr = alloc(uniqueCount * 4);
                if (uniqueRowIndexesPtr === 0) { return null; }
                new Uint32Array(wasm.memory.buffer, uniqueRowIndexesPtr, uniqueCount).set(uniqueRowIndexes.subarray(0, uniqueCount));
            }
        }
        const outUniqueLengthsPtr = alloc(uniqueCount * 4);
        const outUniqueHash1sPtr = alloc(uniqueCount * 4);
        const outUniqueHash2sPtr = alloc(uniqueCount * 4);
        const outRunOffsetsPtr = alloc(Math.max(runCapacity, uniqueCount) * 4);
        const outRunLengthsPtr = runCapacity > 0 ? alloc(runCapacity * 4) : 0;
        const outBlockStartsPtr = alloc((uniqueCount + 1) * 4);
        const outBlockLengthsPtr = alloc(uniqueCount * 4);
        const outRunBlockStartsPtr = runCapacity > 0 ? alloc((uniqueCount + 1) * 4) : 0;
        const outSummaryPtr = alloc(5 * 4);
        if (
            outUniqueLengthsPtr === 0 || outUniqueHash1sPtr === 0 || outUniqueHash2sPtr === 0 ||
            outRunOffsetsPtr === 0 || (runCapacity > 0 && (outRunLengthsPtr === 0 || outRunBlockStartsPtr === 0)) ||
            outBlockStartsPtr === 0 || outBlockLengthsPtr === 0 || outSummaryPtr === 0
        ) {
            return null;
        }
        const ok = wasm.pack_precompressed_content_spans(
            contentMetaPtr,
            contentMeta.length,
            uniqueRowIndexesPtr,
            uniqueCount,
            useUniqueMeta ? 1 : 0,
            sourceByteLength,
            targetBytes,
            runCapacity,
            outUniqueLengthsPtr,
            outUniqueHash1sPtr,
            outUniqueHash2sPtr,
            outRunOffsetsPtr,
            outRunLengthsPtr,
            outBlockStartsPtr,
            outBlockLengthsPtr,
            outRunBlockStartsPtr,
            outSummaryPtr,
        );
        if (ok !== 1) { return null; }
        const mem = wasm.memory.buffer;
        const summary = new Uint32Array(mem, outSummaryPtr, 5);
        const blockCount = summary[0];
        const spanCount = summary[1];
        const usedRuns = summary[2] !== 0;
        const uncompressedBytes = summary[3] + (summary[4] * 4294967296);
        if (blockCount === 0 || uncompressedBytes === 0 || !Number.isSafeInteger(uncompressedBytes)) {
            return null;
        }
        const uniqueLengths = new Uint32Array(uniqueCount);
        uniqueLengths.set(new Uint32Array(mem, outUniqueLengthsPtr, uniqueCount));
        const uniqueHash1s = new Uint32Array(uniqueCount);
        uniqueHash1s.set(new Uint32Array(mem, outUniqueHash1sPtr, uniqueCount));
        const uniqueHash2s = new Uint32Array(uniqueCount);
        uniqueHash2s.set(new Uint32Array(mem, outUniqueHash2sPtr, uniqueCount));
        const blockUncompressedLengths = new Uint32Array(blockCount);
        blockUncompressedLengths.set(new Uint32Array(mem, outBlockLengthsPtr, blockCount));
        const blockStartIndexes = new Uint32Array(blockCount + 1);
        blockStartIndexes.set(new Uint32Array(mem, outBlockStartsPtr, blockCount + 1));
        const spanOffsets = new Uint32Array(spanCount);
        spanOffsets.set(new Uint32Array(mem, outRunOffsetsPtr, spanCount));
        /** @type {Uint32Array} */
        let spanLengths;
        /** @type {Uint32Array} */
        let spanBlockStarts;
        if (usedRuns) {
            spanLengths = new Uint32Array(spanCount);
            spanLengths.set(new Uint32Array(mem, outRunLengthsPtr, spanCount));
            spanBlockStarts = new Uint32Array(blockCount + 1);
            spanBlockStarts.set(new Uint32Array(mem, outRunBlockStartsPtr, blockCount + 1));
        } else {
            spanLengths = uniqueLengths;
            spanBlockStarts = blockStartIndexes;
        }
        return {
            uniqueLengths,
            uniqueHash1s,
            uniqueHash2s,
            blockUncompressedLengths,
            blockStartIndexes,
            spanOffsets,
            spanLengths,
            spanBlockStarts,
            uncompressedBytes,
        };
    } finally {
        wasm.wasm_set_heap_ptr(savedHeap);
    }
}

/**
 * Packs unique MBR6 (`raw-v6`) entries into columnar MBC5 blocks inside WASM
 * scratch memory and passes a zero-copy view of the packed buffer directly to
 * `onPacked` while the WASM heap remains valid, avoiding a large JS buffer copy.
 * @template T
 * @param {TermBankWasmExports|null} wasm
 * @param {{
 *   source: Uint8Array,
 *   contentMeta: Uint32Array,
 *   uniqueRowIndexes: Uint32Array,
 *   uniqueCount: number,
 *   useUniqueMeta: boolean,
 *   targetBytes: number,
 *   compactDedup?: boolean,
 *   noNulGuaranteed?: boolean,
 *   compactKana?: boolean,
 *   reserveRawZstdHeadroom?: boolean,
 *   deadScratchRegions?: Array<{pointer: number, byteLength: number}>,
 * }} params
 * @param {(packed: {
 *   packedBuffer: Uint8Array,
 *   packedBufferCapacity?: number,
 *   uniqueHash1s: Uint32Array,
 *   uniqueHash2s: Uint32Array,
 *   blockStartIndexes: Uint32Array,
 *   blockOffsets: Uint32Array,
 *   blockUncompressedLengths: Uint32Array,
 *   rawUncompressedBytes: number,
 * }) => T} onPacked
 * @returns {T|null}
 */
export function withColumnarContentBlocksNative(wasm, params, onPacked) {
    if (
        typeof wasm !== 'object' || wasm === null ||
        typeof wasm.pack_columnar_content_blocks !== 'function' ||
        typeof wasm.wasm_get_heap_ptr !== 'function' ||
        typeof wasm.wasm_set_heap_ptr !== 'function' ||
        typeof wasm.wasm_alloc_no_grow !== 'function'
    ) {
        return null;
    }
    const {source, contentMeta, uniqueRowIndexes, uniqueCount, useUniqueMeta, targetBytes, compactDedup = false, noNulGuaranteed = false, compactKana = false, reserveRawZstdHeadroom = false, deadScratchRegions} = params;
    if (
        uniqueCount <= 0 ||
        source.byteLength <= 0 ||
        targetBytes <= 0 ||
        targetBytes > 0x7fffffff ||
        (!useUniqueMeta && uniqueRowIndexes.length < uniqueCount)
    ) {
        return null;
    }
    const savedHeap = wasm.wasm_get_heap_ptr();
    try {
        const initialMem = wasm.memory.buffer;
        const isShared = typeof SharedArrayBuffer === 'function' && initialMem instanceof SharedArrayBuffer;
        const canGrow = isShared || (
            source.buffer !== initialMem &&
            contentMeta.buffer !== initialMem &&
            (useUniqueMeta || uniqueRowIndexes.buffer !== initialMem)
        );
        const alloc = (/** @type {number} */ size) => ((canGrow ? wasm.wasm_alloc : /** @type {(s: number) => number} */ (wasm.wasm_alloc_no_grow))(size) >>> 0);
        let sourcePtr = 0;
        if (source.buffer === initialMem) {
            sourcePtr = source.byteOffset;
        } else {
            sourcePtr = alloc(source.byteLength);
            if (sourcePtr === 0) { return null; }
            new Uint8Array(wasm.memory.buffer, sourcePtr, source.byteLength).set(source);
        }
        let contentMetaPtr = 0;
        if (contentMeta.buffer === initialMem) {
            contentMetaPtr = contentMeta.byteOffset;
        } else {
            contentMetaPtr = alloc(contentMeta.byteLength);
            if (contentMetaPtr === 0) { return null; }
            new Uint32Array(wasm.memory.buffer, contentMetaPtr, contentMeta.length).set(contentMeta);
        }
        let uniqueRowIndexesPtr = 0;
        if (!useUniqueMeta) {
            if (uniqueRowIndexes.buffer === initialMem) {
                uniqueRowIndexesPtr = uniqueRowIndexes.byteOffset;
            } else {
                uniqueRowIndexesPtr = alloc(uniqueCount * 4);
                if (uniqueRowIndexesPtr === 0) { return null; }
                new Uint32Array(wasm.memory.buffer, uniqueRowIndexesPtr, uniqueCount).set(uniqueRowIndexes.subarray(0, uniqueCount));
            }
        }
        /** @type {Array<[number, number]>} */
        const liveSpans = [
            [sourcePtr, sourcePtr + source.byteLength],
            [contentMetaPtr, contentMetaPtr + contentMeta.byteLength],
        ];
        if (!useUniqueMeta) {
            liveSpans.push([uniqueRowIndexesPtr, uniqueRowIndexesPtr + (uniqueCount * 4)]);
        }
        /** @type {Array<{cursor: number, end: number}>} */
        const deadArenas = [];
        if (Array.isArray(deadScratchRegions) && deadScratchRegions.length > 0) {
            const initialMemLength = initialMem.byteLength;
            for (const region of deadScratchRegions) {
                if (
                    typeof region !== 'object' || region === null ||
                    !Number.isSafeInteger(region.pointer) || !Number.isSafeInteger(region.byteLength) ||
                    region.pointer <= 0 || region.byteLength <= 0
                ) {
                    continue;
                }
                const regionStart = region.pointer;
                const regionEnd = regionStart + region.byteLength;
                if (regionEnd > initialMemLength) { continue; }
                let overlaps = false;
                for (const [liveStart, liveEnd] of liveSpans) {
                    if (!(regionEnd <= liveStart || regionStart >= liveEnd)) {
                        overlaps = true;
                        break;
                    }
                }
                if (overlaps) { continue; }
                for (const existing of deadArenas) {
                    if (!(regionEnd <= existing.cursor || regionStart >= existing.end)) {
                        overlaps = true;
                        break;
                    }
                }
                if (!overlaps) {
                    deadArenas.push({cursor: regionStart, end: regionEnd});
                }
            }
        }
        const allocScratch = (/** @type {number} */ size) => {
            const needed = Math.max(1, size);
            for (let i = 0; i < deadArenas.length; ++i) {
                const arena = deadArenas[i];
                const aligned = ((arena.cursor + 7) & ~7) >>> 0;
                if (aligned >= arena.cursor && aligned + needed <= arena.end) {
                    arena.cursor = aligned + needed;
                    return aligned;
                }
            }
            return alloc(size);
        };
        // Conservative output capacity: columnar blocks are smaller than raw MBR6
        // entries except for 24-byte block headers + checkpoints + varint metaIds.
        const outBufCapacity = source.byteLength + (uniqueCount * 4) + 65536;
        const maxBlocks = Math.min(4096, uniqueCount + 1);
        const estimatedRawBlocks = Math.min(maxBlocks, Math.max(8, Math.ceil(outBufCapacity / Math.max(targetBytes, 65536)) * 2 + 8));
        const rawHeadroom = reserveRawZstdHeadroom ?
            ((estimatedRawBlocks * 21) + (Math.ceil(outBufCapacity / 131072) * 3) + 64) :
            0;
        const allocatedOutBufCapacity = outBufCapacity + rawHeadroom;
        const baseScratchCapacity = (32768 * 4) + (16384 * 20) + (65536 * 12) + (16384 * 32);
        const scratchCapacity = compactDedup ?
            (baseScratchCapacity + (65536 * 4) + (65536 * 4)) :
            baseScratchCapacity;
        const encodedTargetBytes = compactDedup ? ((targetBytes | 0x80000000) >>> 0) : (targetBytes >>> 0);
        const outBufPtr = allocScratch(allocatedOutBufCapacity);
        const scratchPtr = allocScratch(scratchCapacity);
        const outUniqueHash1sPtr = allocScratch(uniqueCount * 4);
        const outUniqueHash2sPtr = allocScratch(uniqueCount * 4);
        const outBlockStartsPtr = allocScratch((maxBlocks + 1) * 4);
        const outBlockOffsetsPtr = allocScratch(maxBlocks * 4);
        const outBlockLengthsPtr = allocScratch(maxBlocks * 4);
        const outSummaryPtr = allocScratch(4 * 4);
        if (
            outBufPtr === 0 || outUniqueHash1sPtr === 0 || outUniqueHash2sPtr === 0 ||
            outBlockStartsPtr === 0 || outBlockOffsetsPtr === 0 || outBlockLengthsPtr === 0 ||
            scratchPtr === 0 || outSummaryPtr === 0
        ) {
            return null;
        }
        const useUniqueMetaFlags = (useUniqueMeta ? 1 : 0) | (noNulGuaranteed ? 2 : 0) | (compactKana ? 4 : 0);
        const ok = wasm.pack_columnar_content_blocks(
            sourcePtr,
            source.byteLength,
            contentMetaPtr,
            contentMeta.length,
            uniqueRowIndexesPtr,
            uniqueCount,
            useUniqueMetaFlags,
            encodedTargetBytes,
            outBufPtr,
            outBufCapacity,
            outUniqueHash1sPtr,
            outUniqueHash2sPtr,
            outBlockStartsPtr,
            outBlockOffsetsPtr,
            outBlockLengthsPtr,
            scratchPtr,
            scratchCapacity,
            outSummaryPtr,
        );
        if (ok !== 1) { return null; }
        const mem = wasm.memory.buffer;
        const summary = new Uint32Array(mem, outSummaryPtr, 4);
        const blockCount = summary[0];
        const totalPackedBytes = summary[1];
        const rawUncompressedBytes = summary[2] + (summary[3] * 4294967296);
        if (blockCount === 0 || totalPackedBytes === 0 || rawUncompressedBytes === 0 || !Number.isSafeInteger(rawUncompressedBytes)) {
            return null;
        }
        const packedBuffer = new Uint8Array(mem, outBufPtr, totalPackedBytes);
        const uniqueHash1s = new Uint32Array(uniqueCount);
        uniqueHash1s.set(new Uint32Array(mem, outUniqueHash1sPtr, uniqueCount));
        const uniqueHash2s = new Uint32Array(uniqueCount);
        uniqueHash2s.set(new Uint32Array(mem, outUniqueHash2sPtr, uniqueCount));
        const blockStartIndexes = new Uint32Array(blockCount + 1);
        blockStartIndexes.set(new Uint32Array(mem, outBlockStartsPtr, blockCount + 1));
        const blockOffsets = new Uint32Array(blockCount);
        blockOffsets.set(new Uint32Array(mem, outBlockOffsetsPtr, blockCount));
        const blockUncompressedLengths = new Uint32Array(blockCount);
        blockUncompressedLengths.set(new Uint32Array(mem, outBlockLengthsPtr, blockCount));
        return onPacked({
            packedBuffer,
            packedBufferCapacity: allocatedOutBufCapacity,
            uniqueHash1s,
            uniqueHash2s,
            blockStartIndexes,
            blockOffsets,
            blockUncompressedLengths,
            rawUncompressedBytes,
        });
    } finally {
        wasm.wasm_set_heap_ptr(savedHeap);
    }
}

/**
 * Packs unique MBR6 (`raw-v6`) entries into columnar MBC5 blocks inside WASM
 * scratch memory so `raw-block-v5` eliminates interleaved entry headers and
 * redundant MRF5 length columns.
 * @param {TermBankWasmExports|null} wasm
 * @param {{
 *   source: Uint8Array,
 *   contentMeta: Uint32Array,
 *   uniqueRowIndexes: Uint32Array,
 *   uniqueCount: number,
 *   useUniqueMeta: boolean,
 *   targetBytes: number,
 *   compactDedup?: boolean,
 *   noNulGuaranteed?: boolean,
 *   compactKana?: boolean,
 *   deadScratchRegions?: Array<{pointer: number, byteLength: number}>,
 * }} params
 * @returns {{
 *   packedBuffer: Uint8Array,
 *   uniqueHash1s: Uint32Array,
 *   uniqueHash2s: Uint32Array,
 *   blockStartIndexes: Uint32Array,
 *   blockOffsets: Uint32Array,
 *   blockUncompressedLengths: Uint32Array,
 *   rawUncompressedBytes: number,
 * }|null}
 */
export function packColumnarContentBlocksNative(wasm, params) {
    return withColumnarContentBlocksNative(wasm, params, (packed) => ({
        ...packed,
        packedBuffer: new Uint8Array(packed.packedBuffer),
    }));
}

/**
 * Wraps columnar MBC5 blocks into MBC2-enveloped RFC 8878 raw Zstd frames
 * inside WASM so initial imports skip outer Zstd compression while keeping
 * exact settled storage after background maintenance.
 * @param {TermBankWasmExports|null} wasm
 * @param {Uint8Array} packedBuffer
 * @param {Uint32Array} blockOffsets
 * @param {Uint32Array} blockUncompressedLengths
 * @param {number} [inPlaceCapacity=0]
 * @returns {{bytes: Uint8Array, blockCompressedLengths: Uint32Array}|null}
 */
export function wrapColumnarContentBlocksRawZstdMbc2Native(wasm, packedBuffer, blockOffsets, blockUncompressedLengths, inPlaceCapacity = 0) {
    if (
        typeof wasm !== 'object' || wasm === null ||
        typeof wasm.wrap_columnar_blocks_raw_zstd_mbc2 !== 'function' ||
        typeof wasm.wasm_get_heap_ptr !== 'function' ||
        typeof wasm.wasm_set_heap_ptr !== 'function' ||
        typeof wasm.wasm_alloc !== 'function'
    ) {
        return null;
    }
    const blockCount = blockUncompressedLengths.length;
    if (
        blockCount <= 0 ||
        blockOffsets.length < blockCount ||
        packedBuffer.byteLength <= 0
    ) {
        return null;
    }
    let outCapacity = 0;
    for (let b = 0; b < blockCount; ++b) {
        const len = blockUncompressedLengths[b];
        if (len <= 0) { return null; }
        const numRaw = (len + 131071) >>> 17;
        outCapacity += 21 + (numRaw * 3) + len;
        if (!Number.isSafeInteger(outCapacity) || outCapacity > 0x7fffffff) {
            return null;
        }
    }
    const savedHeap = wasm.wasm_get_heap_ptr();
    try {
        const alloc = (/** @type {number} */ size) => (wasm.wasm_alloc(size) >>> 0);
        let packedPtr = 0;
        let outBufPtr = 0;
        let wrapOutCapacity = outCapacity;
        if (packedBuffer.buffer === wasm.memory.buffer) {
            packedPtr = packedBuffer.byteOffset;
            if (inPlaceCapacity >= outCapacity && packedPtr + inPlaceCapacity <= wasm.memory.buffer.byteLength) {
                outBufPtr = packedPtr;
                wrapOutCapacity = inPlaceCapacity;
            }
        } else {
            packedPtr = alloc(packedBuffer.byteLength);
            if (packedPtr === 0) { return null; }
            new Uint8Array(wasm.memory.buffer, packedPtr, packedBuffer.byteLength).set(packedBuffer);
        }
        const offsetsPtr = alloc(blockCount * 4);
        const lengthsPtr = alloc(blockCount * 4);
        const outLengthsPtr = alloc(blockCount * 4);
        if (outBufPtr === 0) {
            outBufPtr = alloc(outCapacity);
        }
        if (offsetsPtr === 0 || lengthsPtr === 0 || outLengthsPtr === 0 || outBufPtr === 0) {
            return null;
        }
        let mem = wasm.memory.buffer;
        new Uint32Array(mem, offsetsPtr, blockCount).set(blockOffsets.subarray(0, blockCount));
        new Uint32Array(mem, lengthsPtr, blockCount).set(blockUncompressedLengths);
        const totalWrappedBytes = wasm.wrap_columnar_blocks_raw_zstd_mbc2(
            packedPtr,
            packedBuffer.byteLength,
            offsetsPtr,
            lengthsPtr,
            blockCount,
            outBufPtr,
            wrapOutCapacity,
            outLengthsPtr,
        );
        if (totalWrappedBytes <= 0 || totalWrappedBytes > outCapacity) {
            return null;
        }
        mem = wasm.memory.buffer;
        const bytes = new Uint8Array(new Uint8Array(mem, outBufPtr, totalWrappedBytes));
        const blockCompressedLengths = new Uint32Array(blockCount);
        blockCompressedLengths.set(new Uint32Array(mem, outLengthsPtr, blockCount));
        return {bytes, blockCompressedLengths};
    } finally {
        wasm.wasm_set_heap_ptr(savedHeap);
    }
}
