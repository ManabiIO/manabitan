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

/* eslint-disable-next-line @typescript-eslint/ban-ts-comment */
// @ts-nocheck

import {DictionaryMediaRenderer} from './dictionary-media-renderer.js';
import {NativeCanonicalScanner} from './term-content-canonical-scan.js';
import {TermContentMetadataArena} from './term-content-metadata-arena.js';
import {createApiMap, invokeApiMapHandler} from '../core/api-map.js';
import {isDevDiagnosticsBuild, reportDiagnostics, reportDiagnosticsLazy} from '../core/diagnostics-reporter.js';
import {ExtensionError} from '../core/extension-error.js';
import {parseJson} from '../core/json.js';
import {getCompletedDictionaryReplacements, isRecognizedTransientUpdateTitle, parseTransientUpdateTitleInfo} from '../data/dictionary-replacement.js';
import {log} from '../core/log.js';
import {safePerformance} from '../core/safe-performance.js';
import {toError} from '../core/to-error.js';
import {WeightedLruMap} from '../core/weighted-lru-map.js';
import {arrayBufferDigest, joinPromises, stringReverse} from '../core/utilities.js';
import {deleteOpfsDatabaseFiles, didLastOpenUseFallbackStorage, getLastOpenStorageDiagnostics, getSqlite3, openOpfsDatabase} from './sqlite-wasm.js';
import {isZstdResourceError} from './zstd-resource-error.js';
import * as zstdTermContent from './zstd-term-content.js';
import {
    compressTermContentZstd,
    decompressEnvelopedTermContentZstd,
    initializeTermContentZstd,
    logTermContentZstdError,
    prewarmTermContentCompression,
    registerTermContentZstdDictionary,
    resolveTermContentZstdDictName,
} from './zstd-term-content.js';
import {
    decodeRawTermBytes,
    decodeRawTermContentHeader,
    decodeRawTermContentTokenGlossaryJson,
    decodeRawTermContentTokenHeader,
    isExpressionDependentTokenGlossary,
    RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME,
    getRawTermContentBlockReferenceBytes,
    createRawTermContentColumnarBlockDictName,
    createRawTermContentCompactBlockDictName,
    createRawTermContentInlineBlockDictName,
    createRawTermContentPackedBlockDictName,
    decodeRawTermContentInlineBlockOffset,
    decodeRawTermContentSharedGlossaryHeader,
    encodeRawTermContentBinary,
    getRawTermContentGlossaryJsonBytes,
    isRawTermContentBinary,
    isRawTermContentColumnarBlockDictName,
    isRawTermContentInlineBlockDictName,
    isValidRawTermContentBinary,
    isRawTermContentSharedGlossaryBinary,
    isRawTermContentTokenBinary,
    isValidRawTermContentSharedGlossaryBinary,
    RAW_TERM_CONTENT_DICT_NAME,
    RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES,
    RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES,
    RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME,
    RAW_TERM_CONTENT_TOKEN_DICT_NAME,
} from './raw-term-content.js';
import {ARENA_DIRECTORY, TermContentIntegrityError, TermContentOpfsStore} from './term-content-opfs-store.js';
import {TermContentImmutableFileStore} from './term-content-immutable-file-store.js';
import {skipLegacyEligibilitySelector} from './term-content-legacy-eligibility.js';
import {assertTermContentOptimizationHeadroom} from './term-content-optimization-headroom.js';
import {ContentPhysicalFileIntegrityError, parseContentPhysicalFile, TermContentPhysicalFileStore} from './term-content-physical-file-store.js';
import {createContentLayoutResolver} from './term-content-layout.js';
import {planContentIdentityLayouts} from './term-content-identity-layout.js';
import {TermContentOptimizationArtifacts} from './term-content-optimization-artifacts.js';
import {TermContentOptimizationBatchStore} from './term-content-optimization-batch-store.js';
import {MAX_BLOCK_DISCOVERY_REFERENCES, TermContentOptimizationController, TermContentOptimizationIntegrityError} from './term-content-optimization-controller.js';
import {TermContentOptimizationFrameReader} from './term-content-optimization-frame-reader.js';
import {TermContentOptimizationReclaimer} from './term-content-optimization-reclaimer.js';
import {TermContentOptimizationReplacement} from './term-content-optimization-replacement.js';
import {decodeOnlineContentFrameCheckpoint, encodeOnlineContentFrameCheckpoint, ONLINE_CONTENT_FRAME_PAGE_BYTES, ONLINE_CONTENT_FRAME_PAGE_ROWS, ONLINE_CONTENT_FRAME_ROW_BYTES} from './term-content-optimization-checkpoint.js';
import {ContentStorageSnapshots} from './term-content-storage-snapshots.js';
import {TermContentBlockStore, unpackColumnarContentBlocksToEntries} from './term-content-block-store.js';
import {loadNativeLookupChecks} from './term-lookup-native-validation.js';
import {createTermImportMetrics} from './term-import-metrics.js';
import {createDictionaryImportSessionId, DictionaryImportJournal} from './dictionary-import-journal.js';
import {computeGenerationMediaCrc, DictionaryGenerationMediaStore, encodeGenerationMediaDescriptor, isGenerationMediaDescriptor} from './dictionary-generation-media-store.js';
import {getImageMediaTypeFromFileName} from '../media/media-util.js';
import {hashPairToHex, hashTermEntryContentBytes, hashTermEntryContentBytesPair} from './term-entry-content-hash.js';
import {copyContentReferenceCursor, createArtifactTermRecordChunkWithResolvedContent, prewarmLookupZstdDecoder, TermRecordOpfsStore} from './term-record-opfs-store.js';
import {hasCompletePreparedTermLookupIndexes} from './term-lookup-index-preparation.js';
import {
    GLOSSARY_SEARCH_RESULT_LIMIT,
    ensureGlossarySearchIndex as ensureGlossarySearchIndexImpl,
    ensureGlossarySearchIndexForDictionary as ensureGlossarySearchIndexForDictionaryImpl,
    findTermsByGlossary as findTermsByGlossaryImpl,
    invalidateGlossarySearchIndex as invalidateGlossarySearchIndexImpl,
} from './dictionary-glossary-search-index.js';
import {registerTermsVirtualTableModule} from './dictionary-terms-virtual-table.js';
import {getTermRecordPreinternedPlan, sliceTermRecordPreinternedPlan} from './term-record-preinterned-plan.js';
import {takeOwnedTermContent, TERM_CONTENT_RECENT_SOURCE_CACHE_MAX_BYTES, TERM_CONTENT_RECENT_SOURCE_CACHE_MAX_AVERAGE_BYTES} from './term-content-ownership.js';
import {initializeTermContentPlanResolution} from './term-content-plan-resolution.js';
import {isTrustedWorkerContentDedupPlan} from './term-bank-wasm-parser.js';
import {GroupLocalContentDedupPolicy} from './group-local-content-dedup-policy.js';
import {
    ZIP_COMPRESSION_METHOD_STORE,
    OnlineContentRepackNoGainError,
    TermContentLookupReadError,
    estimateCachedTermEntryContentBytes,
    expandUniformContentDictNames,
    getOrCreateTermContentPlanScratch,
    getResolvedTermContentPlanDictName,
    inflateZipMediaContent,
    lowerBoundUint32,
    packContentChunksIntoSlabs,
    packFixedSizeContentChunksIntoSlabs,
    parseContentHashHexPair,
    parseOnlineContentRootManifest,
    resolveArtifactTermContentPlanDictNames,
    setResolvedTermContentPlanDictName,
} from './dictionary-database-content-helpers.js';
import {
    BASE_DICTIONARY_SCHEMA_SQL,
    COMPACT_LOOKUP_INDEX_DICTIONARY_SCHEMA_VERSION,
    CURRENT_DICTIONARY_SCHEMA_VERSION,
    MAX_SUPPORTED_DICTIONARY_SCHEMA_VERSION,
    ONLINE_CONTENT_DICTIONARY_SCHEMA_VERSION,
    ONLINE_CONTENT_SCHEMA_SQL,
    PACKED_MEDIA_DICTIONARY_SCHEMA_VERSION,
    REFERENCE_TABLE_DICTIONARY_SCHEMA_VERSION,
    createDictionaryIndexesSql,
    createDropDictionaryIndexesSql,
} from './dictionary-database-schema.js';

const ONLINE_CONTENT_OPTIMIZATION_STRATEGY_VERSION = 'fastcover-f18-level3-16k-w64k-v3-raw-entry';
const DICTIONARY_PURGE_MARKER = 'manabitan-dictionary-purge-pending';
const DICTIONARY_STORAGE_UPGRADE_REASON = 'Dictionary storage was upgraded. Download or import this dictionary again.';
const TERM_ENTRY_CONTENT_CACHE_MAX_ENTRIES = 4096;
const TERM_ENTRY_CONTENT_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const TERM_ROW_CACHE_MAX_ENTRIES = 8192;
const DEFAULT_STATEMENT_CACHE_MAX_ENTRIES = 256;
const LOW_MEMORY_STATEMENT_CACHE_MAX_ENTRIES = 128;
const DEFAULT_TERM_EXACT_PRESENCE_CACHE_MAX_ENTRIES = 25000;
const LOW_MEMORY_TERM_EXACT_PRESENCE_CACHE_MAX_ENTRIES = 8000;
const TERM_EXACT_MATCH_CACHE_MAX_ENTRIES = 4096;
const TERM_EXACT_MATCH_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const TERM_EXACT_MATCH_CACHE_MAX_IDS_PER_TERM = 256;
// SQLite 3.51.2 in ext/lib/sqlite is built with MAX_VARIABLE_NUMBER=32766.
const SQLITE_MAX_VARIABLE_NUMBER = 32766;
const TERM_BULK_ADD_STAGING_MAX_ROWS = 3000;
const DEFAULT_TERM_BULK_ADD_STAGING_MAX_ROWS = 4096;
const HIGH_MEMORY_TERM_BULK_ADD_STAGING_MAX_ROWS = 10240;
const TERM_CONTENT_STORAGE_MODE_BASELINE = 'baseline';
const TERM_CONTENT_STORAGE_MODE_RAW_BYTES = 'raw-bytes';
const DEFAULT_RAW_TERM_CONTENT_PACK_TARGET_BYTES = 4 * 1024 * 1024;
const TERM_CONTENT_BLOCK_TARGET_BYTES = 256 * 1024;
const DEFAULT_ARTIFACT_FIXED_PACK_MIN_TOTAL_ROWS = 0;
const EXTERNAL_MEDIA_BULK_INSERT_BATCH_SIZE = 512;
const MEDIA_BULK_INSERT_BATCH_SIZE = 64;
const MEDIA_BULK_INSERT_BATCH_MAX_BYTES = 4 * 1024 * 1024;
const TERM_CONTENT_META_U32_NULL = 0xffffffff;
const TERM_CONTENT_META_SLOT_EMPTY = 0;
const TERM_CONTENT_META_SLOT_PUBLISHED = 1;
const TERM_CONTENT_META_SLOT_PENDING = 2;
const TERM_CONTENT_META_PREALLOC_MAX_ENTRIES = 1024 * 1024;
const TERM_CONTENT_EXACT_DEDUP_BATCH_SIZE = 4096;
const HIGH_MEMORY_TERM_CONTENT_RECENT_SOURCE_CACHE_MAX_BYTES = 96 * 1024 * 1024;
const TERM_CONTENT_RECENT_SOURCE_CACHE_AVERAGE_SAMPLE_COUNT = 64;
const BULK_IMPORT_STATE_IDLE = 'idle';
const BULK_IMPORT_STATE_ACTIVE = 'active';
const BULK_IMPORT_STATE_FINALIZING = 'finalizing';
const VALIDATED_TERM_CONTENT_METADATA = Symbol('validatedTermContentMetadata');
const IN_FLIGHT_TERM_CONTENT_SOURCE_WITNESS = Symbol('inFlightTermContentSourceWitness');

/**
 * @typedef {object} InFlightTermContentSourceBatch
 * @property {number[]|Float64Array} offsets
 * @property {number[]|Uint32Array} lengths
 * @property {string|string[]} dictNames
 * @property {Uint8Array[]} contentBytes
 * @property {{buffer: Uint8Array, offsets: Uint32Array, lengths: Uint32Array}|null} contentSpans
 * @property {boolean} sortedOffsets
 * @property {number} minimumOffset
 * @property {number} maximumOffset
 */

/**
 * @typedef {object} ArtifactTermContentDedupPlan
 * @property {Uint8Array} resolvedFlags
 * @property {Float64Array} resolvedOffsets
 * @property {Uint32Array} resolvedLengths
 * @property {boolean} [resolutionDeferred] Empty resolution columns await first storage admission.
 * @property {string[]|null} resolvedDictNames
 * @property {string} [resolvedUniformDictName]
 * @property {Uint32Array|null} pendingEpochs Null together with pendingIndexes until generic deduplication needs scratch.
 * @property {Uint32Array|null} pendingIndexes
 * @property {Uint32Array} [uniqueRowIndexes]
 * @property {Uint32Array} [uniqueSignatures]
 * @property {number} nextEpoch
 * @property {number} [nextUnresolvedUniqueIndex]
 * @property {boolean|null} [persistedLookupRequired]
 * @property {number} [sourceRowCount]
 * @property {number} [uniqueCount]
 * @property {Uint32Array} [pendingSpanOffsetsScratch]
 * @property {Uint32Array} [pendingSpanLengthsScratch]
 */

/**
 * @typedef {object} ArtifactTermContentChunk
 * @property {number} rowCount
 * @property {number} [contentRowStart]
 * @property {boolean} [isCompleteCompressedSourceGroup]
 * @property {Uint8Array[]} contentBytesList
 * @property {Uint32Array|number[]} contentHash1List
 * @property {Uint32Array|number[]} contentHash2List
 * @property {Uint8Array} [contentBytesBuffer]
 * @property {number} [contentBytesBaseOffset]
 * @property {() => void} [releaseBorrowedContent]
 * @property {Uint32Array} [contentMetaList]
 * @property {boolean} [contentMetaByUniqueIndex]
 * @property {Uint32Array|null} [contentUniqueIndexList]
 * @property {ArtifactTermContentDedupPlan|null} [contentDedupPlan]
 * @property {import('./zstd-term-content.js').PrecompressedTermContentBlocks} [precompressedTermContent]
 * @property {boolean} [useResolvedContentReferences]
 * @property {(string|null)[]|null} contentDictNameList
 * @property {string|null} [uniformContentDictName]
 * @property {Map<string, import('./term-lookup-index-preparation.js').PreparedTermLookupIndex>} [preparedLookupIndexes]
 * @property {number} [preparedLookupIndexEncodeMs]
 */

/**
 * @typedef {ArtifactTermContentChunk & Parameters<TermRecordOpfsStore['appendBatchFromArtifactChunkResolvedContent']>[0]} ArtifactTermRecordChunk
 */

/**
 * @typedef {{hash1s: number[]|Uint32Array, hash2s: number[]|Uint32Array, offsets: number[]|Float64Array,
 * lengths: number[]|Uint32Array, codecs: string|string[]}} UnindexedTermContentGroup
 */

/**
 * @typedef {{filter: Uint32Array, sampledGroups: number, sampledCandidates: number, sampledHits: number,
 * possibleRepeatBytes: number, stockCapacityHint: number, groups: UnindexedTermContentGroup[]}} SparseTermContentSample
 */

const SPARSE_TERM_CONTENT_SAMPLE_GROUPS = 3;
const SPARSE_TERM_CONTENT_FILTER_BITS = 1 << 22;
const SPARSE_TERM_CONTENT_REPEAT_BYTE_LIMIT = 6 * 1024 * 1024;

/**
 * @typedef {object} PendingContentDescriptor
 * @property {number} uniqueIndex
 * @property {number} rowIndex
 * @property {number} contentOffset
 * @property {number} contentLength
 * @property {number} hash1
 * @property {number} hash2
 */

/**
 * @typedef {object} TermContentMeta
 * @property {number} id
 * @property {number} offset
 * @property {number} length
 * @property {string} dictName
 * @property {number} [signature1]
 * @property {number} [signature2]
 * @property {number} [signature3]
 * @property {number} [tableIndex]
 */

/**
 * @typedef {object} ExactTermContentDescriptor
 * @property {number} hash1
 * @property {number} hash2
 * @property {Uint8Array} contentBytes
 * @property {TermContentMeta} primary
 * @property {string|null} [incomingDictName]
 */

/**
 * @typedef {object} ExactTermContentResult
 * @property {TermContentMeta|undefined} existingMeta
 * @property {boolean} exactFallback
 * @property {boolean} [recentSourceHit]
 */

/**
 * @typedef {object} CachedTermEntryContent
 * @property {string|null} definitionTags
 * @property {string|undefined} termTags
 * @property {string} rules
 * @property {string} [glossaryJson]
 * @property {number} [glossaryJsonLength] Size estimate in code units when only the parsed glossary is kept.
 * @property {import('dictionary-data').TermGlossary[]} [glossary]
 * @property {boolean} [expressionDependent]
 * @property {Uint8Array} [rawBytes]
 * @property {number} [glossaryJsonOffset]
 */
/** @typedef {import('./dictionary-database-content-helpers.js').ArtifactTermContentDedupPlan} ArtifactTermContentDedupPlan */
/** @typedef {import('./dictionary-database-content-helpers.js').OnlineContentRootManifest} OnlineContentRootManifest */
/** @typedef {OnlineContentRootSnapshot & {manifest: OnlineContentRootManifest}} OnlineContentStorageState */
/** @typedef {Omit<ReturnType<typeof planContentIdentityLayouts>, 'layouts'> & {layouts: Array<ReturnType<typeof planContentIdentityLayouts>['layouts'][number] & {manifestSha256: string}>}} OnlineContentIdentityPlan */
/** @typedef {{rootId: string, epoch: number, logicalHighWater: number}} OnlineContentRootSnapshot */
/** @typedef {{rootId: string, epoch: number, fileLocators: Map<string, import('./term-content-physical-file-store.js').ContentPhysicalLocator>, resolverData: {manifests: import('./term-content-layout.js').Manifest[], externalFrames: import('./term-content-layout.js').Frame[], files: import('./term-content-layout.js').PhysicalFile[], physicalFiles: import('./term-content-layout.js').PhysicalFile[], codecs: import('./term-content-layout.js').Codec[]}}} OnlineContentLayoutWindow */
/** @typedef {{physicalFiles: TermContentPhysicalFileStore, windows: Map<string, OnlineContentLayoutWindow>, manifests: Map<string, {sha256: string, manifest: import('./term-content-layout.js').Manifest}>}} OnlineContentReadResources */

/** @type {WeakMap<OnlineContentLayoutWindow, ReturnType<typeof createContentLayoutResolver>>} */
const onlineContentWindowResolvers = new WeakMap();

export class DictionaryDatabase {
    constructor() {
        /** @type {import('@sqlite.org/sqlite-wasm').Sqlite3Static|null} */
        this._sqlite3 = null;
        /** @type {import('@sqlite.org/sqlite-wasm').Database|null} */
        this._db = null;
        /** @type {import('@sqlite.org/sqlite-wasm').Database|null} */
        this._staticPragmasAppliedDb = null;
        /** @type {boolean} */
        this._isOpening = false;
        /** @type {Promise<void>|null} */
        this._openingPromise = null;
        /** @type {Promise<void>|null} */
        this._closingPromise = null;
        /** @type {Promise<boolean>|null} */
        this._purgingPromise = null;
        /** @type {boolean} */
        this._usesFallbackStorage = false;
        /** @type {{mode: string, forceFallback: boolean, hasOpfsDbCtor: boolean, hasOpfsImportDb: boolean, hasWasmfsDir: boolean, attempts?: Array<{strategy: string, target: string, flags: string, error: string}>, lastError?: string|null}|null} */
        this._openStorageDiagnostics = null;
        /** @type {Record<string, unknown>|null} */
        this._startupCleanupIncompleteImportsSummary = null;
        /** @type {Record<string, unknown>|null} */
        this._startupCleanupMissingTermRecordShardsSummary = null;
        /** @type {'idle'|'active'|'finalizing'} */
        this._bulkImportState = BULK_IMPORT_STATE_IDLE;
        /** @type {Promise<string>|null} */
        this._bulkImportSetupPromise = null;
        /** @type {boolean} */
        this._bulkImportTransactionOpen = false;
        /** @type {DictionaryImportJournal} */
        this._importJournal = new DictionaryImportJournal();
        /** @type {import('dictionary-import-journal').DictionaryImportJournalRecord|null} */
        this._bulkImportJournalRecord = null;
        /** @type {SparseTermContentSample|null} */
        this._sparseTermContentSample = null;
        /** @type {boolean} */
        this._importJournalRecoveryPending = false;
        /** @type {boolean} */
        this._deferTermsVirtualTableSync = false;
        /** @type {boolean} */
        this._termsVirtualTableDirty = false;
        /** @type {Map<string, {id: number, offset: number, length: number, dictName: string}>} */
        this._termEntryContentMetaByHash = new Map();
        /** @type {TermContentMetadataArena|null} */
        this._termContentMetadataArena = null;
        /** @type {NativeCanonicalScanner} */
        this._nativeCanonicalScanner = new NativeCanonicalScanner();
        /** @type {Uint32Array} Sparse hash slots containing dense metadata indexes plus one. */
        this._termEntryContentMetaHashPairTable = new Uint32Array(0);
        /** @type {Uint32Array} */
        this._termEntryContentMetaHash1Table = new Uint32Array(0);
        /** @type {Uint32Array} */
        this._termEntryContentMetaHash2Table = new Uint32Array(0);
        /** @type {Uint8Array} */
        this._termEntryContentMetaStateTable = new Uint8Array(0);
        /** @type {Float64Array} Empty until an ID differs from the import default zero. */
        this._termEntryContentMetaIdTable = new Float64Array(0);
        /** @type {Float64Array} */
        this._termEntryContentMetaOffsetTable = new Float64Array(0);
        /** @type {Uint32Array} */
        this._termEntryContentMetaLengthTable = new Uint32Array(0);
        /** @type {Uint32Array} */
        this._termEntryContentMetaDictNameIdTable = new Uint32Array(0);
        /** @type {Uint8Array} */
        this._termEntryContentMetaSignaturePresentTable = new Uint8Array(0);
        /** @type {Uint32Array} */
        this._termEntryContentMetaSignature1Table = new Uint32Array(0);
        /** @type {Uint32Array} */
        this._termEntryContentMetaSignature2Table = new Uint32Array(0);
        /** @type {Uint32Array} */
        this._termEntryContentMetaSignature3Table = new Uint32Array(0);
        /** @type {Uint32Array} */
        this._termEntryContentMetaRecentSourceBatchIdTable = new Uint32Array(0);
        /** @type {Uint32Array} */
        this._termEntryContentMetaRecentSourceOffsetTable = new Uint32Array(0);
        /** @type {Map<string, number>} */
        this._termEntryContentMetaDictNameIdByValue = new Map([['raw', 0]]);
        /** @type {string[]} */
        this._termEntryContentMetaDictNames = ['raw'];
        /** @type {number} */
        this._termEntryContentMetaHashPairMask = 0;
        /** @type {number} */
        this._termEntryContentMetaHashPairCount = 0;
        /** @type {number} */
        this._termEntryContentMetaHashPairPendingCount = 0;
        /** @type {number} */
        this._termEntryContentMetaDenseCount = 0;
        /** @type {number[]} */
        this._termEntryContentMetaFreeIndexes = [];
        /** @type {Map<string, Array<{id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number}>>} */
        this._termEntryContentMetaCollisionsByHashPair = new Map();
        /** @type {Set<InFlightTermContentSourceBatch>} */
        this._inFlightTermContentSourceBatches = new Set();
        /** @type {Array<{promise: Promise<void>, bytes: number, groupLocal: boolean, settled: boolean, accounted: boolean, blockProfile: {packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null, contentStoreMs: number, contentAppendMs: number, error: Error|null}>} */
        this._pendingEarlyTermContentCompletions = [];
        /** @type {number} */
        this._pendingEarlyTermContentBytes = 0;
        /** @type {Error|null} */
        this._pendingEarlyTermContentError = null;
        /** @type {Map<number, Uint8Array>} */
        this._recentTermContentSourceBatches = new Map();
        /** @type {number} */
        this._recentTermContentSourceBatchBytes = 0;
        /** @type {number} */
        // eslint-disable-next-line @stylistic/semi
        this._recentTermContentBoundaryBatchId = 0
        /** @type {number} */
        this._recentTermContentSourceCacheMaxBytes = this._computeRecentTermContentSourceCacheMaxBytes();
        /** @type {number} */
        this._nextRecentTermContentSourceBatchId = 1;
        /** @type {boolean} */
        this._enableTermEntryContentDedup = true;
        /** @type {boolean} Bounded group-local dedup defaults on; explicit false retains exact global dedup. */
        this._experimentalGroupLocalContentDedup = true;
        /** @type {boolean} Relaxes group-local dedup bounds for non-compact, large, or media-heavy imports. */
        this._relaxGroupLocalContentDedup = false;
        /** @type {GroupLocalContentDedupPolicy|null} */
        this._groupLocalContentDedupPolicy = null;
        /** @type {string|null} */
        this._groupLocalContentDedupDictionary = null;
        /** @type {Promise<void>|null} */
        this._groupLocalContentDedupTail = null;
        // Keep admission closed even if a flag/cache reset drops the policy
        // while a finalizer is still awaiting durable rollback or publication.
        /** @type {boolean} */
        this._groupLocalContentDedupClosing = false;
        /** @type {Array<{hash1Table: Uint32Array, hash2Table: Uint32Array, indexTable: Uint32Array}>} */
        this._artifactTermContentDedupScratchPool = [];
        /** @type {Map<string, import('@sqlite.org/sqlite-wasm').PreparedStatement>} */
        this._statementCache = new Map();
        /** @type {number} */
        this._statementCacheMaxEntries = this._computeStatementCacheMaxEntries();
        /** @type {Map<string, CachedTermEntryContent>} */
        this._termEntryContentCache = new WeightedLruMap(
            TERM_ENTRY_CONTENT_CACHE_MAX_ENTRIES,
            TERM_ENTRY_CONTENT_CACHE_MAX_BYTES,
            estimateCachedTermEntryContentBytes,
        );
        /** @type {Map<number, import('dictionary-database').DatabaseTermEntryWithId>} */
        this._termRowCache = new Map();
        /** @type {Map<string, {contentOffset: number, contentLength: number, contentDictName: string, uncompressedLength: number}>} */
        this._sharedGlossaryArtifactMetaByDictionary = new Map();
        /** @type {Map<string, Uint8Array>} */
        this._sharedGlossaryArtifactInflatedByDictionary = new Map();
        /** @type {Map<string, Promise<Uint8Array>>} */
        this._sharedGlossaryArtifactInflatePromiseByDictionary = new Map();
        /** @type {Set<string>|null} */
        this._dictionariesWithTermMeta = null;
        /** @type {Set<string>|null} */
        this._dictionariesWithTagMeta = null;
        /** @type {Map<string, Map<string, import('dictionary-database').Tag>>} */
        this._tagMetaByDictionaryCache = new Map();
        /** @type {number} */
        this._sharedGlossaryArtifactGeneration = 0;
        /** @type {Record<string, unknown>|null} */
        this._lastReplaceDictionaryTitleDebug = null;
        /** @type {TextEncoder} */
        this._textEncoder = new TextEncoder();
        /** @type {TextDecoder} */
        this._textDecoder = new TextDecoder();
        /** @type {TextDecoder} */
        this._termFieldTextDecoder = new TextDecoder('utf-8', {ignoreBOM: true});
        /** @type {boolean} */
        this._termContentZstdInitialized = false;
        /** @type {Map<string, {sha256: string, manifest: Record<string, unknown>}>} */
        this._onlineContentLayoutManifestCache = new Map();
        /** @type {'baseline'|'raw-bytes'} */
        this._termContentStorageMode = TERM_CONTENT_STORAGE_MODE_BASELINE;
        /** @type {Map<string, boolean>} */
        this._termExactPresenceCache = new Map();
        /** @type {number} */
        this._termExactPresenceCacheMaxEntries = this._computeTermExactPresenceCacheMaxEntries();
        /** @type {Map<string, {expression: number[], reading: number[]}>} */
        this._termExactMatchCache = new WeightedLruMap(
            TERM_EXACT_MATCH_CACHE_MAX_ENTRIES,
            TERM_EXACT_MATCH_CACHE_MAX_BYTES,
            (value, key) => {
                const matches = /** @type {{expression?: number[], reading?: number[]}} */ (value);
                return `${key}`.length * 2 + ((matches.expression?.length ?? 0) + (matches.reading?.length ?? 0)) * 8 + 64;
            },
        );
        /** @type {Map<string, boolean>} */
        this._termPrefixNegativeCache = new Map();
        /** @type {WeakMap<Map<string, number[]>, {size: number, keys: string[]}>} */
        this._termIndexSortedKeysByLookup = new WeakMap();
        /** @type {Map<string, Promise<void>>} */
        this._directTermIndexLoadPromiseByDictionary = new Map();
        /** @type {Map<string, Promise<void>>} */
        this._glossarySearchBuildPromiseByDictionary = new Map();
        /** @type {Set<string>} */
        this._directTermIndexLoadedDictionaryNames = new Set();
        /** @type {number} */
        this._directTermIndexGeneration = 0;
        /** @type {Map<string, {expression: Map<string, number[]>, reading: Map<string, number[]>, expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>, sequence: Map<number, number[]>}>} */
        this._directTermIndexByDictionary = new Map();
        /** @type {Map<string, string>} */
        this._termRecordStorageNameByDictionary = new Map();
        /** @type {Map<string, string>} */
        this._dictionaryNameByTermRecordStorage = new Map();
        /** @type {Map<string, string>} Publication identity, separate from display/storage names. */
        this._termRecordGenerationByStorage = new Map();
        /** @type {Map<string, import('./dictionary-generation-media-store.js').GenerationMediaDescriptor>} */
        this._generationMediaByDictionary = new Map();
        /**
         *
         */
        this._generationMediaStore = new DictionaryGenerationMediaStore();
        /** @type {{generationId: string, descriptorKey: string|null, promise: Promise<void>, cancel: (() => void)|null, cleanup: Promise<void>|null}|null} */
        this._generationMediaWrite = null;
        /**
         *
         */
        this._generationMediaReadEpoch = 0;
        /** @type {{checkedCount: number, unavailable: Array<{dictionary: string, reason: string}>}|null} */
        this._startupGenerationMediaHealth = null;
        /** @type {import('@sqlite.org/sqlite-wasm').sqlite3_module|null} */
        this._termsVtabModule = null;
        /** @type {boolean} */
        this._termsVtabModuleRegistered = false;
        /** @type {Map<number, {ids: number[], index: number}>} */
        this._termsVtabCursorState = new Map();
        /** @type {boolean} */
        this._enableSqliteSecondaryIndexes = false;
        /** @type {number} */
        this._termContentCompressionMinBytes = 1048576;
        /** @type {number} */
        this._rawTermContentPackTargetBytes = DEFAULT_RAW_TERM_CONTENT_PACK_TARGET_BYTES;
        /** @type {number} */
        this._artifactFixedPackMinTotalRows = DEFAULT_ARTIFACT_FIXED_PACK_MIN_TOTAL_ROWS;
        /** @type {boolean} */
        this._importDebugLogging = false;
        /** @type {number} */
        this._termBulkAddLogIntervalMs = 3000;
        /** @type {number} */
        this._termBulkAddFailFastMinRowsPerSecond = 1200;
        /** @type {number} */
        this._termBulkAddFailFastSlowBatchMs = 15000;
        /** @type {number} */
        this._termBulkAddFailFastMinRowsBeforeCheck = 32768;
        /** @type {number} */
        this._termBulkAddFailFastWindowSize = 5;
        /** @type {number} */
        this._termBulkAddBatchSize = 25000;
        /** @type {boolean} */
        this._adaptiveTermBulkAddBatchSize = true;
        /** @type {boolean} */
        this._retryBeginImmediateTransaction = false;
        /** @type {boolean} */
        this._skipIntraBatchContentDedup = false;
        /** @type {number} */
        this._termBulkAddStagingMaxRows = this._computeDefaultTermBulkAddStagingMaxRows();
        /** @type {boolean} */
        this._termRecordRowAppendFastPath = true;
        /** @type {{contentAppendMs: number, dedupScanMs?: number, contentStoreMs?: number, contentMetadataMs?: number, termRecordBuildMs: number, termRecordEncodeMs: number, termRecordWriteMs: number, termsVtabInsertMs: number}|null} */
        this._lastBulkAddTermsMetrics = null;
        /** @type {TermContentOpfsStore} */
        this._termContentStore = new TermContentOpfsStore();
        /** @type {Promise<void>|null} */
        this._earlyTermRecordEndPromise = null;
        /** @type {number} */
        this._earlyTermRecordEndMs = 0;
        /** @type {boolean} */
        this._earlyTermRecordEndSettled = false;
        /** @type {Promise<void>|null} */
        this._earlyTermContentEndPromise = null;
        /** @type {number} */
        this._earlyTermContentEndMs = 0;
        /** @type {boolean} */
        this._earlyTermContentEndSettled = false;
        /**
         *
         */
        this._onlineContentFileStore = new TermContentImmutableFileStore(void 0, assertTermContentOptimizationHeadroom);
        /**
         *
         */
        this._onlineContentPhysicalFileStore = new TermContentPhysicalFileStore();
        /** @type {Map<string, OnlineContentLayoutWindow>} */
        this._onlineContentLayoutWindowCache = new Map();
        /** @type {{db: import('@sqlite.org/sqlite-wasm').Database, totalChanges: bigint, rootId: string, epoch: number, logicalHighWater: number, regions: import('./term-content-storage-snapshots.js').ContentRootRegion[]}|null} */
        this._onlineContentParsedRootCache = null;
        /**
         *
         */
        this._onlineContentDictionaryCache = new Map();
        /** @type {ContentStorageSnapshots|null} */
        this._onlineContentSnapshots = null;
        /** @type {string|null} */
        this._onlineContentSnapshotsRootId = null;
        /** @type {boolean} */
        this._onlineContentKnownLegacyRoot = false;
        /** @type {boolean} */
        this._onlineContentPublicationRecoveryRequired = false;
        /** @type {ReturnType<DictionaryDatabase['createOnlineContentOptimizationRunner']>|null} */
        this._onlineContentOptimizationRunner = null;
        /** @type {TermContentOptimizationReclaimer} */
        this._onlineContentReclaimer = new TermContentOptimizationReclaimer({
            getDb: () => this._requireDb(),
            assertReady: () => {
                this._assertOnlineContentMutationReady();
                if (this._isOpening || this._onlineContentSnapshots === null) {
                    throw new Error('Content reclamation requires an activated immutable root');
                }
                const durable = this._requireDb().selectObject('SELECT activeRootId, activeEpoch, logicalHighWater FROM termContentStorageState WHERE singleton = 1');
                const snapshot = this._onlineContentSnapshots.current;
                if (!durable || durable.activeRootId !== this._onlineContentSnapshotsRootId ||
                durable.activeEpoch !== snapshot.epoch || durable.logicalHighWater !== snapshot.logicalHighWater) {
                    throw new Error('Content reclamation requires an adopted runtime root');
                }
                this._termContentStore.assertRepackableRoot(snapshot.epoch, snapshot.logicalHighWater);
            },
            hasActiveLeases: () => this._onlineContentSnapshots?.hasActiveLeases ?? false,
            removeFile: (file) => this._onlineContentPhysicalFileStore.remove(file),
            confirmAutocommit: (db) => this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) === 1,
            quarantine: (errors) => {
                this._onlineContentPublicationRecoveryRequired = true;
                this._quarantineBulkImportConnection(errors);
            },
        });
        /** @type {TermContentBlockStore} */
        this._termContentBlockStore = new TermContentBlockStore(this._termContentStore, {
            blockTargetBytes: TERM_CONTENT_BLOCK_TARGET_BYTES,
        });
        this._termContentBlockStore.setOnlineFrameResolver(this._resolveOnlineContentFrame.bind(this));
        this._termContentBlockStore.setReadContextProvider(this._acquireTermContentReadContext.bind(this));
        this._termContentBlockStore.setLegacyRootChecker(
            () => this._onlineContentSnapshots === null && this._onlineContentKnownLegacyRoot && !this._onlineContentPublicationRecoveryRequired,
        );
        /** @type {import('./term-content-block-store.js').TermContentBlockImportSession|null} */
        this._termContentBlockImportSession = null;
        /** @type {Map<string, Map<string, import('dictionary-database').Tag>|null>} */
        this._stagedBulkImportTagMetaByDictionary = new Map();
        /** @type {Set<string>} */
        this._glossarySearchIndexInvalidatedDuringBulkImport = new Set();
        /** @type {TermRecordOpfsStore} */
        this._termRecordStore = new TermRecordOpfsStore();
        this._termRecordStore.setDictionaryHealthChangeHandler(
            this._onTermRecordDictionaryHealthChanged.bind(this),
        );
        /**
         * @type {Worker?}
         */
        this._worker = null;

        /** @type {DictionaryMediaRenderer} */
        this._mediaRenderer = new DictionaryMediaRenderer();

        /** @type {import('dictionary-database').ApiMap} */
        this._apiMap = createApiMap([
            ['drawMedia', this._onDrawMedia.bind(this)],
        ]);
    }

    /** */
    async prepare() {
        if (this._purgingPromise !== null) {
            await this._purgingPromise;
            return;
        }
        await this._prepareOnce(false);
        await this._resetEmptyOnlineContentStorage();
    }

    /**
     * Reuse the dictionary-only purge once no committed dictionary can retain
     * content. The same check on startup retries an interrupted final delete.
     * @returns {Promise<void>}
     */
    async _resetEmptyOnlineContentStorage() {
        if (this._onlineContentSnapshots === null || this._onlineContentSnapshots.hasActiveLeases ||
        this._isOpening || this._isBulkImportInProgress() || this._hasUnresolvedImportJournal() ||
        this._closingPromise !== null || this._purgingPromise !== null ||
        this._onlineContentPublicationRecoveryRequired) { return; }
        if (this._requireDb().selectValue('SELECT 1 FROM dictionaries LIMIT 1') === 1) { return; }
        await this.purge();
    }

    /**
     * @param {boolean} preserveBulkImportLifecycle
     */
    async _prepareOnce(preserveBulkImportLifecycle) {
        if (this._closingPromise !== null) {
            await this._closingPromise;
        }
        if (this._isOpening) {
            if (this._openingPromise !== null) {
                await this._openingPromise;
                return;
            }
            throw new Error('Already opening');
        }
        if (this._db !== null) {
            throw new Error('Database already open');
        }

        this._openingPromise = (async () => {
            this._isOpening = true;
            try {
                await this._openConnection();
                // Opening the connection restores the committed dictionary mappings.
                // Parser workers compress group-local blocks in-place; keep the separate
                // fallback compression pool lazy so it does not compete for CPU cores.
                await initializeTermContentZstd(void 0, {prewarmWorkers: false, initializeDecoder: true});
                this._termContentZstdInitialized = true;
                prewarmLookupZstdDecoder();
                this._prewarmTermContentDecodeWorkers();
                await this._deleteLegacyIndexedDb();
                this._refreshTermRecordStorageNameMappings();
                if (this._hasUnresolvedImportJournal()) {
                    // A recovered rollback can remain journal-owned when removing
                    // its journal fails. Cleanup must not remove checkpoint files
                    // which the next startup still has to validate and restore.
                    this._startupCleanupIncompleteImportsSummary = null;
                    this._startupCleanupMissingTermRecordShardsSummary = null;
                    reportDiagnostics('dictionary-startup-cleanup-skipped', {reason: 'import-journal-recovery-pending'});
                } else {
                    await this._cleanupIncompleteImports();
                    this._refreshTermRecordStorageNameMappings();
                    await this._cleanupMissingTermRecordShards();
                }
                await this._checkStartupGenerationMediaHealth();

                this._confirmOnlineContentConnectionRecovery();
                this._syncMetadataLookupCaches();
                // Migration and recovery can reset the store, retiring any idle
                // writer. Start it only once the final empty store is known.
                if (!this._hasUnresolvedImportJournal() && !this.hasCommittedDictionaries()) {
                    this._termContentStore.prewarmImportIoWorker();
                    this._termRecordStore.prewarmImportIndexWorker?.();
                }

                // keep existing draw worker split behaviour.
                const isWorker = self.constructor.name !== 'Window';
                if (!isWorker && this._worker === null) {
                    this._worker = new Worker(new URL('dictionary-database-worker-main.js?opfs-disable', import.meta.url), {type: 'module'});
                    this._worker.addEventListener('error', (event) => {
                        log.log('Worker terminated with error:', event);
                    });
                    this._worker.addEventListener('unhandledrejection', (event) => {
                        log.log('Unhandled promise rejection in worker:', event);
                    });
                }
            } catch (error) {
                const cleanupErrors = await this._cleanupAfterPrepareFailure(preserveBulkImportLifecycle);
                if (cleanupErrors.length > 0) {
                    throw new AggregateError(
                        [toError(error), ...cleanupErrors],
                        'Dictionary database preparation and cleanup failed',
                    );
                }
                throw error;
            } finally {
                this._isOpening = false;
            }
        })();
        try {
            await this._openingPromise;
        } finally {
            this._openingPromise = null;
        }
    }

    /** */
    async close() {
        if (this._purgingPromise !== null) {
            await this._purgingPromise;
        }
        if (this._closingPromise !== null) {
            await this._closingPromise;
            return;
        }
        const closingPromise = this._closeOnce();
        this._closingPromise = closingPromise;
        try {
            await closingPromise;
        } finally {
            if (this._closingPromise === closingPromise) {
                this._closingPromise = null;
            }
        }
    }

    /** */
    async _closeOnce() {
        if (this._isOpening && this._openingPromise !== null) {
            await this._openingPromise;
        }
        if (this._bulkImportSetupPromise !== null) {
            try {
                await this._bulkImportSetupPromise;
            } catch (_) {
                // Setup performs its own rollback; close still owns releasing the runtime.
            }
        }
        if (this._db === null) {
            return;
        }
        this._beginExclusiveDatabaseCleanup();
        /** @type {Error[]} */
        const errors = [];
        try {
            if (this._groupLocalContentDedupTail !== null) { await this._groupLocalContentDedupTail.catch(() => {}); }
            if (this._pendingEarlyTermContentCompletions.length > 0) {
                await this._drainPendingEarlyTermContentCompletions({throwOnError: false});
            }
            const db = this._requireDb();
            if (this._bulkImportJournalRecord !== null) {
                await this._rollbackBulkImport(db, errors, true, true);
            } else {
                this._rollbackBulkImportSqlite(db, errors);
                await this._endBulkImportStoreSessions(errors, true, true);
            }
            if (typeof this._termRecordStore.stopBackgroundWork === 'function') {
                try {
                    await this._termRecordStore.stopBackgroundWork();
                } catch (error) {
                    errors.push(toError(error));
                }
            }
            this._releaseRuntimeConnection(errors);
        } finally {
            this._endBulkImportLifecycle();
            this._deferTermsVirtualTableSync = false;
            this._termsVirtualTableDirty = false;
        }
        if (errors.length === 1) {
            throw errors[0];
        }
        if (errors.length > 1) {
            throw new AggregateError(errors, 'Dictionary database close encountered cleanup failures');
        }
    }

    /**
     * Releases resources owned by the active SQLite connection while preserving
     * every failure for the caller to report after cleanup completes.
     * @param {Error[]} errors
     */
    _releaseRuntimeConnection(errors) {
        this._invalidateGenerationMediaReads();
        this._startupGenerationMediaHealth = null;
        try {
            this._termContentBlockImportSession?.close();
        } catch (error) {
            errors.push(toError(error));
        }
        this._termContentBlockImportSession = null;
        this._clearCachedStatements();
        this._stagedBulkImportTagMetaByDictionary.clear();
        this._glossarySearchIndexInvalidatedDuringBulkImport.clear();
        this._clearSharedGlossaryArtifactCaches();
        this._clearTermsVtabCursorState();
        this._termsVtabModuleRegistered = false;
        this._onlineContentPhysicalFileStore.invalidate();
        this._onlineContentParsedRootCache = null;
        this._onlineContentSnapshots = null;
        this._onlineContentSnapshotsRootId = null;
        this._onlineContentKnownLegacyRoot = false;
        this._onlineContentLayoutWindowCache.clear();
        this._onlineContentLayoutManifestCache.clear();
        this._onlineContentDictionaryCache.clear();
        if (typeof this._termContentStore.detachCommittedRoot === 'function') {
            this._termContentStore.detachCommittedRoot();
        }
        const db = this._db;
        this._db = null;
        this._staticPragmasAppliedDb = null;
        this._bulkImportTransactionOpen = false;
        if (db !== null) {
            try {
                db.close();
            } catch (error) {
                errors.push(toError(error));
            }
        }
        if (this._worker !== null) {
            try {
                this._worker.terminate();
            } catch (error) {
                errors.push(toError(error));
            }
            this._worker = null;
        }
        this._usesFallbackStorage = false;
    }

    /**
     * @param {'idle'|'active'|'finalizing'} expectedState
     * @param {'idle'|'active'|'finalizing'} nextState
     * @throws {Error} If the current state does not match the expected state.
     */
    _transitionBulkImportState(expectedState, nextState) {
        if (this._bulkImportState !== expectedState) {
            throw new Error(`Invalid dictionary bulk import lifecycle transition: ${this._bulkImportState} -> ${nextState}`);
        }
        this._bulkImportState = nextState;
    }

    /**
     * Reserves import ownership synchronously before setup begins.
     * @throws {Error} If an import already owns the lifecycle.
     */
    _beginBulkImportLifecycle() {
        if (this._bulkImportState !== BULK_IMPORT_STATE_IDLE) {
            throw new Error('A dictionary bulk import is already active');
        }
        this._transitionBulkImportState(BULK_IMPORT_STATE_IDLE, BULK_IMPORT_STATE_ACTIVE);
    }

    /**
     * @returns {import('@sqlite.org/sqlite-wasm').Database|null}
     * @throws {Error} If finalization already owns the lifecycle or the database is closed.
     */
    _beginBulkImportFinalization() {
        if (this._bulkImportState === BULK_IMPORT_STATE_IDLE) { return null; }
        if (this._bulkImportState === BULK_IMPORT_STATE_FINALIZING) {
            throw new Error('Dictionary bulk import finalization is already active');
        }
        const db = this._requireDb();
        this._transitionBulkImportState(BULK_IMPORT_STATE_ACTIVE, BULK_IMPORT_STATE_FINALIZING);
        this._groupLocalContentDedupClosing = this._experimentalGroupLocalContentDedup ||
        this._groupLocalContentDedupPolicy !== null || this._groupLocalContentDedupTail !== null;
        return db;
    }

    /**
     * Claims lifecycle ownership for close or purge after import setup settles.
     * @throws {Error} If import finalization still owns the lifecycle.
     */
    _beginExclusiveDatabaseCleanup() {
        if (this._bulkImportState === BULK_IMPORT_STATE_FINALIZING) {
            throw new Error('Dictionary bulk import finalization is already active');
        }
        const expectedState = this._bulkImportState;
        this._transitionBulkImportState(expectedState, BULK_IMPORT_STATE_FINALIZING);
        this._groupLocalContentDedupClosing = this._experimentalGroupLocalContentDedup ||
        this._groupLocalContentDedupPolicy !== null || this._groupLocalContentDedupTail !== null;
        this._invalidateGenerationMediaReads();
    }

    /** Waits until active import setup has either completed or cleaned itself up. */
    async _waitForBulkImportSetup() {
        const setupPromise = this._bulkImportSetupPromise;
        if (setupPromise !== null) {
            await setupPromise;
        }
    }

    /**
     * A successful start can become stale after an explicit abort, close, or
     * recovery. Check the identity before claiming the next finalization owner.
     * @param {string|null} expectedSessionId
     * @throws {Error} If the caller no longer owns the active import.
     */
    _assertBulkImportSessionOwner(expectedSessionId) {
        if (expectedSessionId === null) { return; }
        if (
            typeof expectedSessionId !== 'string' || expectedSessionId.length === 0 ||
            this._bulkImportJournalRecord?.sessionId !== expectedSessionId
        ) {
            throw new Error('Dictionary bulk import session ownership changed');
        }
    }

    /** Returns the lifecycle to idle after setup or finalization cleanup. */
    _endBulkImportLifecycle() {
        this._sparseTermContentSample = null;
        this._resetGroupLocalContentDedupPolicy();
        this._relaxGroupLocalContentDedup = false;
        this._groupLocalContentDedupClosing = false;
        this._generationMediaWrite = null;
        this._stagedBulkImportTagMetaByDictionary.clear();
        this._glossarySearchIndexInvalidatedDuringBulkImport.clear();
        this._pendingEarlyTermContentCompletions = [];
        this._pendingEarlyTermContentBytes = 0;
        this._pendingEarlyTermContentError = null;
        this._earlyTermRecordEndPromise = null;
        this._earlyTermRecordEndMs = 0;
        this._earlyTermRecordEndSettled = false;
        this._earlyTermContentEndPromise = null;
        this._earlyTermContentEndMs = 0;
        this._earlyTermContentEndSettled = false;
        if (this._bulkImportState === BULK_IMPORT_STATE_IDLE) { return; }
        if (this._bulkImportState === BULK_IMPORT_STATE_ACTIVE) {
            this._transitionBulkImportState(BULK_IMPORT_STATE_ACTIVE, BULK_IMPORT_STATE_IDLE);
            return;
        }
        this._transitionBulkImportState(BULK_IMPORT_STATE_FINALIZING, BULK_IMPORT_STATE_IDLE);
    }

    /**
     * @returns {boolean}
     */
    _isBulkImportInProgress() {
        return this._bulkImportState === BULK_IMPORT_STATE_ACTIVE || this._bulkImportState === BULK_IMPORT_STATE_FINALIZING;
    }

    /**
     * @returns {boolean}
     */
    _hasUnresolvedImportJournal() {
        return this._bulkImportJournalRecord !== null || this._importJournalRecoveryPending;
    }

    /**
     * Destructive mutations cannot invalidate a retained rollback checkpoint.
     * Do not attempt recovery here: an active import may still own its writes.
     * @throws {Error} If import recovery metadata still owns persisted files.
     */
    _assertImportJournalReleasedForMutation() {
        if (this._hasUnresolvedImportJournal()) {
            throw new Error('Cannot modify dictionary storage until interrupted-import recovery metadata is cleared');
        }
    }

    /**
     * @param {import('@sqlite.org/sqlite-wasm').Database} db
     * @param {Error[]} errors
     * @returns {boolean}
     */
    _rollbackBulkImportSqlite(db, errors) {
        if (!this._bulkImportTransactionOpen) { return true; }
        let succeeded = true;
        try {
            db.exec('ROLLBACK');
        } catch (error) {
            const rollbackError = toError(error);
            if (!this._isNoActiveTransactionError(rollbackError)) {
                succeeded = false;
                errors.push(rollbackError);
            }
        }
        // A failed ROLLBACK may leave staged rows visible until quarantine closes this connection.
        if (succeeded) { this._bulkImportTransactionOpen = false; }
        return succeeded;
    }

    /**
     * Starts flushing and closing term-record storage early once all term banks
     * have finished parsing so its OPFS fsync overlaps with media finalization.
     */
    beginEarlyTermRecordImportSessionEnd() {
        if (this._bulkImportState !== BULK_IMPORT_STATE_ACTIVE || this._earlyTermRecordEndPromise !== null) {
            return;
        }
        const tStart = safePerformance.now();
        this._earlyTermRecordEndSettled = false;
        const promise = Promise.resolve()
            .then(() => this._termRecordStore.endImportSession())
            .then(() => {
                this._earlyTermRecordEndSettled = true;
                this._earlyTermRecordEndMs = safePerformance.now() - tStart;
            });
        void promise.catch(() => {});
        this._earlyTermRecordEndPromise = promise;
    }

    /**
     * Starts flushing and closing term-content storage early once generation
     * media is confirmed and no more term-content writes can occur.
     */
    beginEarlyTermContentImportSessionEnd() {
        if (this._bulkImportState !== BULK_IMPORT_STATE_ACTIVE || this._earlyTermContentEndPromise !== null) {
            return;
        }
        const tStart = safePerformance.now();
        this._earlyTermContentEndSettled = false;
        const promise = (async () => {
            if (this._groupLocalContentDedupTail !== null) {
                await this._groupLocalContentDedupTail;
            }
            await this._drainPendingEarlyTermContentCompletions({throwOnError: true});
            await this._termContentStore.endImportSession();
            this._earlyTermContentEndSettled = true;
            this._earlyTermContentEndMs = safePerformance.now() - tStart;
        })();
        void promise.catch(() => {});
        this._earlyTermContentEndPromise = promise;
    }

    /**
     * @param {Error[]} errors
     * @param {boolean} endTermContentSession
     * @param {boolean} endTermRecordSession
     * @returns {Promise<boolean>}
     */
    async _endBulkImportStoreSessions(errors, endTermContentSession, endTermRecordSession) {
        if (this._pendingEarlyTermContentCompletions.length > 0 || this._pendingEarlyTermContentError !== null) {
            await this._drainPendingEarlyTermContentCompletions({throwOnError: false});
        }
        const earlyContent = this._earlyTermContentEndPromise;
        this._earlyTermContentEndPromise = null;
        const earlyRecord = this._earlyTermRecordEndPromise;
        this._earlyTermRecordEndPromise = null;
        const operations = [];
        if (endTermContentSession) {
            operations.push(earlyContent ?? Promise.resolve().then(() => this._termContentStore.endImportSession()));
        } else if (earlyContent !== null) {
            operations.push(earlyContent);
        }
        if (endTermRecordSession) {
            operations.push(earlyRecord ?? Promise.resolve().then(() => this._termRecordStore.endImportSession()));
        } else if (earlyRecord !== null) {
            operations.push(earlyRecord);
        }
        const results = await Promise.allSettled(operations);
        for (const result of results) {
            if (result.status === 'rejected') { errors.push(toError(result.reason)); }
        }
        return results.every((result) => result.status === 'fulfilled');
    }

    /**
     * Rolls SQLite back before OPFS checkpoints and only releases the journal
     * after every requested rollback succeeds.
     * @param {import('@sqlite.org/sqlite-wasm').Database} db
     * @param {Error[]} errors
     * @param {boolean} rollbackTermContent
     * @param {boolean} rollbackTermRecords
     * @returns {Promise<boolean>}
     */
    async _rollbackBulkImport(db, errors, rollbackTermContent, rollbackTermRecords) {
        if (this._pendingEarlyTermContentCompletions.length > 0) {
            await this._drainPendingEarlyTermContentCompletions({throwOnError: false});
        }
        const sqliteRollbackSucceeded = this._rollbackBulkImportSqlite(db, errors);
        const journalRecord = this._bulkImportJournalRecord;
        if (journalRecord === null) {
            await this._endBulkImportStoreSessions(errors, rollbackTermContent, rollbackTermRecords);
            return sqliteRollbackSucceeded;
        }
        if (!sqliteRollbackSucceeded) {
            // Join writers without restoring or deleting potentially published
            // bytes. Open recovery uses the durable SQLite receipt.
            const mediaWrite = this._generationMediaWrite;
            if (mediaWrite !== null) {
                mediaWrite.cancel?.();
                await mediaWrite.promise.catch(() => {});
            }
            await this._endBulkImportStoreSessions(errors, rollbackTermContent, rollbackTermRecords);
            this._importJournalRecoveryPending = true;
            return false;
        }
        // Join any in-flight early store session ends before OPFS rollback runs
        // so endImportSession() cannot race rollbackImportSession() truncation.
        const earlyContent = this._earlyTermContentEndPromise;
        this._earlyTermContentEndPromise = null;
        const earlyRecord = this._earlyTermRecordEndPromise;
        this._earlyTermRecordEndPromise = null;
        const pendingEarlyEnds = [];
        if (earlyContent !== null) { pendingEarlyEnds.push(earlyContent); }
        if (earlyRecord !== null) { pendingEarlyEnds.push(earlyRecord); }
        if (pendingEarlyEnds.length > 0) {
            await Promise.allSettled(pendingEarlyEnds);
        }

        const operations = [this._rollbackGenerationMedia(journalRecord.sessionId)];
        if (rollbackTermContent) {
            operations.push(Promise.resolve().then(() => this._termContentStore.rollbackImportSession(journalRecord.contentCheckpoint)));
        }
        if (rollbackTermRecords) {
            operations.push(Promise.resolve().then(() => this._termRecordStore.rollbackImportSession(journalRecord.recordCheckpoint)));
        }
        const results = await Promise.allSettled(operations);
        const storageRollbackSucceeded = results.every((result) => result.status === 'fulfilled');
        for (const result of results) {
            if (result.status === 'rejected') { errors.push(toError(result.reason)); }
        }
        const rollbackSucceeded = sqliteRollbackSucceeded && storageRollbackSucceeded;
        if (rollbackSucceeded) {
            try {
                await this._importJournal.clear();
                this._bulkImportJournalRecord = null;
            } catch (error) {
                errors.push(toError(error));
            }
        }
        if (this._bulkImportJournalRecord !== null) {
            this._importJournalRecoveryPending = true;
        }
        return rollbackSucceeded;
    }

    /**
     * @param {Error[]} errors
     */
    _closeBulkImportBlockSession(errors) {
        try {
            this._termContentBlockImportSession?.close();
        } catch (error) {
            errors.push(toError(error));
        }
        this._termContentBlockImportSession = null;
    }

    /** Clears lookup state that may reference rolled-back import rows. */
    /**
     * @param {boolean} [preservePackedHeaders=false]
     */
    _clearBulkImportRuntimeCaches(preservePackedHeaders = false) {
        this._clearTermEntryContentMetaCaches(preservePackedHeaders);
        this._termEntryContentCache.clear();
        this._invalidateTermLookupCaches();
        this._invalidateMetadataLookupCaches();
    }

    /**
     * @param {import('@sqlite.org/sqlite-wasm').Database} db
     * @param {Error[]} errors
     */
    _restoreRuntimeAfterBulkImportFailure(db, errors) {
        for (const createIndexSql of this._createIndexesSql()) {
            try {
                db.exec(createIndexSql);
            } catch (error) {
                errors.push(toError(error));
            }
        }
        this._clearBulkImportRuntimeCaches();
        this._deferTermsVirtualTableSync = false;
        this._termsVirtualTableDirty = false;
        try {
            this._applyRuntimePragmas();
        } catch (error) {
            errors.push(toError(error));
        }
        this._closeBulkImportBlockSession(errors);
        if (this._bulkImportJournalRecord !== null) {
            this._importJournalRecoveryPending = true;
        }
    }

    /**
     * @param {Error[]} errors
     */
    _quarantineBulkImportConnection(errors) {
        this._releaseRuntimeConnection(errors);
    }

    /**
     * @returns {Promise<Error[]>}
     */
    async _collectPersistentStoreResetErrors() {
        const results = await Promise.allSettled([
            this._termContentStore.reset({purgeImmutable: true}),
            this._termRecordStore.reset(),
            this._generationMediaStore.reset(),
        ]);
        return results
            .filter((result) => result.status === 'rejected')
            .map((result) => toError(result.reason));
    }

    /**
     * @returns {boolean}
     */
    isPrepared() {
        return this._db !== null;
    }

    /**
     * Imports and lookups share this database instance in the local worker
     * runtime. Keep the prepared connection and its newly built indexes warm.
     * @returns {Promise<void>}
     */
    async adoptCurrentConnectionAfterImport() {
        if (!this.isPrepared()) {
            throw new Error('Dictionary runtime is not prepared after import');
        }
    }

    /**
     * @returns {boolean}
     */
    isOpening() {
        return this._isOpening;
    }

    /**
     * @param {boolean} suspended
     * @returns {Promise<void>}
     */
    async setSuspended(suspended) {
        if (suspended) {
            await this.close();
            return;
        }
        if (this._closingPromise !== null) {
            await this._closingPromise;
        }
        if (this._db === null) {
            await this.prepare();
        }
    }

    /**
     * @returns {boolean}
     */
    usesFallbackStorage() {
        return this._usesFallbackStorage;
    }

    /**
     * @returns {{mode: string, forceFallback: boolean, hasOpfsDbCtor: boolean, hasOpfsImportDb: boolean, hasWasmfsDir: boolean, attempts?: Array<{strategy: string, target: string, flags: string, error: string}>, lastError?: string|null}|null}
     */
    getOpenStorageDiagnostics() {
        if (this._openStorageDiagnostics === null) {
            return null;
        }
        return {...this._openStorageDiagnostics};
    }

    /**
     * @param {string} dictionaryName
     * @param {number} [sampleLimit=8]
     * @returns {Promise<{dictionary: string, totalLength: number, sampledRecordCount: number, outOfBoundsRecordCount: number, sampledRecords: Array<{id: number, expression: string, reading: string, entryContentOffset: number, entryContentLength: number, entryContentDictName: string|null, outOfBounds: boolean}>}>}
     */
    async debugSampleTermContentIntegrity(dictionaryName, sampleLimit = 8) {
        const logicalStoreState = this._termContentStore.getDebugState();
        const logicalTotalLength = this._asNumber(logicalStoreState?.totalLength, -1);
        await this._termContentStore.ensureLoadedForRead();
        const termRecordStorageName = this._getTermRecordStorageName(dictionaryName);
        await this._termRecordStore.ensureDictionariesLoaded([termRecordStorageName]);
        const persistedStoreState = this._termContentStore.getDebugState();
        const persistedTotalLength = this._asNumber(persistedStoreState?.totalLength, -1);
        const ids = this._getDirectDictionarySampleIds(dictionaryName, sampleLimit);
        /** @type {Array<{id: number, expression: string, reading: string, entryContentOffset: number, entryContentLength: number, entryContentDictName: string|null, outOfBounds: boolean}>} */
        const sampledRecords = [];
        let outOfBoundsRecordCount = 0;
        const recordsById = await this._termRecordStore.getByIdsAsync(ids);
        for (const id of ids) {
            const record = recordsById.get(id);
            if (typeof record === 'undefined') { continue; }
            const entryContentOffset = this._asNumber(record.entryContentOffset, -1);
            const entryContentLength = this._asNumber(record.entryContentLength, -1);
            const entryContentDictName = this._asNullableString(record.entryContentDictName);
            let outOfBounds = false;
            if (persistedTotalLength >= 0 && entryContentOffset >= 0 && entryContentLength > 0) {
                if (typeof entryContentDictName === 'string' && isRawTermContentInlineBlockDictName(entryContentDictName)) {
                    const decodedInline = decodeRawTermContentInlineBlockOffset(entryContentOffset);
                    outOfBounds = (
                        decodedInline === null ||
                        (decodedInline.headerOffset + RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES) > persistedTotalLength
                    );
                } else {
                    outOfBounds = (entryContentOffset + entryContentLength) > persistedTotalLength;
                }
            }
            if (outOfBounds) {
                ++outOfBoundsRecordCount;
            }
            sampledRecords.push({
                id,
                expression: this._asString(record.expression),
                reading: this._asString(record.reading),
                entryContentOffset,
                entryContentLength,
                entryContentDictName,
                outOfBounds,
            });
        }
        return {
            dictionary: dictionaryName,
            logicalTotalLength,
            persistedTotalLength,
            sampledRecordCount: sampledRecords.length,
            outOfBoundsRecordCount,
            logicalStoreState,
            persistedStoreState,
            sampledRecords,
        };
    }

    /**
     * @returns {Record<string, unknown>|null}
     */
    getStartupCleanupIncompleteImportsSummary() {
        return this._startupCleanupIncompleteImportsSummary;
    }

    /**
     * @returns {Record<string, unknown>|null}
     */
    getStartupCleanupMissingTermRecordShardsSummary() {
        return this._startupCleanupMissingTermRecordShardsSummary;
    }

    /**
     * @param {boolean} [sampleSparseTermContent]
     * @param {{primaryKey: number, title: string}|null} [firstWriterPlaceholder]
     * @returns {Promise<string>} The identity of the import session acquired by this call.
     */
    async startBulkImport(sampleSparseTermContent = false, firstWriterPlaceholder = null) {
        if (this._isOpening || this._closingPromise !== null || this._purgingPromise !== null) {
            throw new Error('Cannot start a dictionary bulk import while the database lifecycle is busy');
        }
        const db = this._requireDb();
        // Reserve ownership before the first await so two import requests cannot
        // initialize overlapping journals and OPFS sessions.
        this._beginBulkImportLifecycle();
        if (!this._experimentalGroupLocalContentDedup || this._termEntryContentMetaHashPairCount > 0 || sampleSparseTermContent) {
            prewarmTermContentCompression();
        }
        const setupPromise = this._startBulkImportSetup(db, sampleSparseTermContent, firstWriterPlaceholder);
        this._bulkImportSetupPromise = setupPromise;
        try {
            return await setupPromise;
        } finally {
            if (this._bulkImportSetupPromise === setupPromise) {
                this._bulkImportSetupPromise = null;
            }
        }
    }

    /**
     * @param {import('@sqlite.org/sqlite-wasm').Database} db
     * @param {boolean} sampleSparseTermContent
     * @param {{primaryKey: number, title: string}|null} firstWriterPlaceholder
     * @returns {Promise<string>}
     */
    async _startBulkImportSetup(db, sampleSparseTermContent, firstWriterPlaceholder = null) {
        try {
            if (this._importJournalRecoveryPending) {
                await this._recoverInterruptedImportSession();
                if (this._importJournalRecoveryPending) {
                    throw new Error('Cannot import dictionaries until interrupted-import recovery metadata is cleared');
                }
            }
            let termContentSessionStartAttempted = false;
            let termRecordSessionStartAttempted = false;
            const preparedJournalPromise = typeof this._importJournal.prepareFreshWrite === 'function' ?
                this._importJournal.prepareFreshWrite().catch(() => null) :
                null;
            let preparedJournalConsumed = false;
            try {
                // Experimental first-import writer. Check SQLite emptiness before
                // checkpointing so handle reservation overlaps record checkpointing
                // and journal pre-open. A stale physical size still never creates a
                // journal that would truncate another owner.
                const eligibleForFirstLegacySyncWriter = (
                    firstWriterPlaceholder !== null &&
                    this._onlineContentSnapshots === null &&
                    !this._onlineContentPublicationRecoveryRequired &&
                    this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) === 1 &&
                    Number.isSafeInteger(firstWriterPlaceholder.primaryKey) && firstWriterPlaceholder.primaryKey > 0 &&
                    typeof firstWriterPlaceholder.title === 'string' && firstWriterPlaceholder.title.length > 0 &&
                    db.selectValue(`SELECT 1
                        FROM termContentStorageState AS s
                        JOIN termContentStorageRoots AS r ON r.rootId = s.activeRootId
                        WHERE s.singleton = 1 AND s.activeRootId = 'legacy-root-v0'
                            AND s.activeEpoch = 0 AND s.logicalHighWater = 0
                            AND r.state = 'active' AND r.epoch = 0 AND r.logicalHighWater = 0
                            AND (
                                ($placeholderId IS NULL AND NOT EXISTS (SELECT 1 FROM dictionaries)) OR
                                ($placeholderId IS NOT NULL AND EXISTS (
                                    SELECT 1 FROM dictionaries AS pending
                                    WHERE pending.id = $placeholderId AND pending.title = $placeholderTitle COLLATE BINARY
                                        AND CASE WHEN json_valid(pending.summaryJson) THEN
                                            json_type(pending.summaryJson, '$.importSuccess') = 'false'
                                            AND json_type(pending.summaryJson, '$.storageGenerationId') IS NULL
                                            AND json_type(pending.summaryJson, '$.transientUpdateStage') IS NULL
                                            AND json_type(pending.summaryJson, '$.updateSessionToken') IS NULL
                                            ELSE 0 END
                                ) AND NOT EXISTS (SELECT 1 FROM dictionaries WHERE id <> $placeholderId))
                            )
                            AND NOT EXISTS (SELECT 1 FROM termEntryContent)
                            AND NOT EXISTS (SELECT 1 FROM sharedGlossaryArtifacts)
                            AND NOT EXISTS (SELECT 1 FROM media)`, {
                        $placeholderId: firstWriterPlaceholder?.primaryKey ?? null,
                        $placeholderTitle: firstWriterPlaceholder?.title ?? null,
                    }) === 1
                );
                const checkpointReads = [
                    eligibleForFirstLegacySyncWriter ?
                        this._termContentStore.createImportCheckpoint({reserveFirstLegacySyncWriter: true}) :
                        this._termContentStore.createImportCheckpoint(),
                    this._termRecordStore.createImportCheckpoint(),
                ];
                let contentCheckpoint;
                let recordCheckpoint;
                try {
                    [contentCheckpoint, recordCheckpoint] = await joinPromises(checkpointReads);
                } catch (error) {
                    if (
                        typeof this._termContentStore.hasReservedFirstLegacySyncWriter === 'function' &&
                        this._termContentStore.hasReservedFirstLegacySyncWriter()
                    ) {
                        await this._termContentStore.releaseReservedFirstLegacySyncWriter?.().catch(() => {});
                    }
                    throw error;
                }
                const reservedDuringCheckpoint = (
                    eligibleForFirstLegacySyncWriter &&
                    typeof this._termContentStore.hasReservedFirstLegacySyncWriter === 'function' &&
                    this._termContentStore.hasReservedFirstLegacySyncWriter()
                );
                if (reservedDuringCheckpoint) {
                    const checkpointMatchesEmpty = (
                        contentCheckpoint.version !== 2 &&
                        contentCheckpoint.segments.length === 1 &&
                        contentCheckpoint.segments[0].fileLength === 0 &&
                        recordCheckpoint.shards.length === 0
                    );
                    if (checkpointMatchesEmpty) {
                        termContentSessionStartAttempted = true;
                    } else {
                        await this._termContentStore.releaseReservedFirstLegacySyncWriter?.();
                    }
                } else if (
                    eligibleForFirstLegacySyncWriter &&
                    contentCheckpoint.version !== 2 &&
                    recordCheckpoint.shards.length === 0
                ) {
                    termContentSessionStartAttempted = await this._termContentStore.reserveFirstLegacySyncWriter(contentCheckpoint);
                }
                this._bulkImportJournalRecord = {
                    version: 1,
                    sessionId: createDictionaryImportSessionId(),
                    contentCheckpoint,
                    recordCheckpoint,
                    createdAt: Date.now(),
                };
                const preparedJournal = preparedJournalPromise !== null ? await preparedJournalPromise : null;
                preparedJournalConsumed = true;
                await (preparedJournal !== null ?
                    this._importJournal.write(this._bulkImportJournalRecord, preparedJournal) :
                    this._importJournal.write(this._bulkImportJournalRecord));
                if (
                    sampleSparseTermContent && contentCheckpoint.version !== 2 &&
                    contentCheckpoint.segments.every(({fileLength}) => fileLength === 0) &&
                    recordCheckpoint.shards.length === 0
                ) {
                    this._sparseTermContentSample = {
                        filter: new Uint32Array(SPARSE_TERM_CONTENT_FILTER_BITS / 32),
                        sampledGroups: 0,
                        sampledCandidates: 0,
                        sampledHits: 0,
                        possibleRepeatBytes: 0,
                        stockCapacityHint: 0,
                        groups: [],
                    };
                }
                termContentSessionStartAttempted = true;
                termRecordSessionStartAttempted = true;
                await joinPromises([
                    this._termContentStore.beginImportSession(contentCheckpoint),
                    this._termRecordStore.beginImportSession(),
                ]);
                this._applyImportPragmas();
                this._deferTermsVirtualTableSync = true;
                this._termsVirtualTableDirty = false;
                // Schema initialization already removes disabled secondary
                // indexes before this connection can accept an import. Only
                // the enabled policy recreates indexes between imports.
                if (this._enableSqliteSecondaryIndexes) {
                    for (const dropIndexSql of this._createDropIndexesSql()) {
                        // eslint-disable-next-line @stylistic/semi
                        db.exec(dropIndexSql)
                    }
                }
                this._clearTermEntryContentMetaCaches();
                this._termContentBlockImportSession?.close();
                this._termContentBlockImportSession = this._termContentBlockStore.beginImportSession();
                this._termEntryContentCache.clear();
                this._invalidateTermLookupCaches();
                await this._beginImmediateTransaction(db, false);
                this._bulkImportTransactionOpen = true;
                return this._bulkImportJournalRecord.sessionId;
            } catch (e) {
                if (!preparedJournalConsumed && preparedJournalPromise !== null) {
                    try {
                        (await preparedJournalPromise)?.close();
                    } catch (_) {
                        // Best-effort close for pre-opened empty journal handle.
                    }
                }
                const errors = [toError(e)];
                const rollbackSucceeded = await this._rollbackBulkImport(
                    db,
                    errors,
                    termContentSessionStartAttempted,
                    termRecordSessionStartAttempted,
                );
                this._restoreRuntimeAfterBulkImportFailure(db, errors);
                if (!rollbackSucceeded) {
                    this._quarantineBulkImportConnection(errors);
                }
                if (errors.length === 1) {
                    throw errors[0];
                }
                throw new AggregateError(errors, 'Failed to start and clean up dictionary import storage');
            }
        } catch (error) {
            this._endBulkImportLifecycle();
            throw error;
        }
    }

    /**
     * Rolls back an active import without publishing any partial state.
     * @param {string|null} [expectedSessionId] When supplied, only this owner may abort.
     */
    async abortBulkImport(expectedSessionId = null) {
        await this._waitForBulkImportSetup();
        this._assertBulkImportSessionOwner(expectedSessionId);
        const db = this._beginBulkImportFinalization();
        if (db === null) { return; }
        /** @type {Error[]} */
        const errors = [];
        let rollbackSucceeded = true;
        try {
            if (this._groupLocalContentDedupTail !== null) { await this._groupLocalContentDedupTail.catch(() => {}); }
            await this._drainPendingEarlyTermContentCompletions({throwOnError: false});
            rollbackSucceeded = await this._rollbackBulkImport(db, errors, true, true);
            this._restoreRuntimeAfterBulkImportFailure(db, errors);
            if (!rollbackSucceeded || errors.length > 0) {
                this._quarantineBulkImportConnection(errors);
            }
        } finally {
            this._endBulkImportLifecycle();
        }
        if (errors.length > 1 || !rollbackSucceeded) {
            throw new AggregateError(errors, 'Failed to roll back dictionary import storage');
        }
        if (errors.length === 1) { throw errors[0]; }
    }

    /**
     * @param {((index: number, count: number) => void)?} [onCheckpoint]
     * @param {{summary: import('dictionary-importer').Summary, primaryKey: number}|null} [publication]
     * @param {string|null} [expectedSessionId] When supplied, only this owner may publish.
     * @returns {Promise<{commitMs: number, termContentEndImportSessionMs: number, termContentEndImportSessionFlushPendingWritesMs: number, termContentEndImportSessionAwaitQueuedWritesMs: number, termContentEndImportSessionCloseWritableMs: number, termContentDrainCycleCount: number, termContentWriteCallCount: number, termContentSingleChunkWriteCount: number, termContentMergedWriteCount: number, termContentTotalWriteBytes: number, termContentMergedWriteBytes: number, termContentMaxWriteBytes: number, termContentMergedGroupChunkCount: number, termContentMaxMergedGroupChunkCount: number, termContentFlushDueToBytesCount: number, termContentFlushDueToChunkCount: number, termContentFlushFinalGroupCount: number, termContentWriteCoalesceTargetBytes: number, termContentWriteCoalesceMaxChunks: number, termContentWriteFlushThresholdBytes: number, termRecordEndImportSessionMs: number, termRecordEndImportSessionFlushPendingWritesMs: number, termRecordEndImportSessionAwaitQueuedWritesMs: number, termRecordEndImportSessionCloseWritableMs: number, termsVirtualTableSyncMs: number, createIndexesMs: number, createIndexesCheckpointCount: number, cacheResetMs: number, runtimePragmasMs: number, totalMs: number}|{published: true, housekeepingErrors: Error[]}|null>}
     */
    async finishBulkImport(onCheckpoint = null, publication = null, expectedSessionId = null) {
        await this._waitForBulkImportSetup();
        this._assertBulkImportSessionOwner(expectedSessionId);
        const db = this._beginBulkImportFinalization();
        if (db !== null) {
            const tFinishBulkImportStart = safePerformance.now();
            let commitMs = 0;
            let termContentEndImportSessionMs = 0;
            let termContentEndImportSessionFlushPendingWritesMs = 0;
            let termContentEndImportSessionAwaitQueuedWritesMs = 0;
            let termContentEndImportSessionCloseWritableMs = 0;
            let termContentDrainCycleCount = 0;
            let termContentWriteCallCount = 0;
            let termContentSingleChunkWriteCount = 0;
            let termContentMergedWriteCount = 0;
            let termContentTotalWriteBytes = 0;
            let termContentMergedWriteBytes = 0;
            let termContentMaxWriteBytes = 0;
            let termContentMergedGroupChunkCount = 0;
            let termContentMaxMergedGroupChunkCount = 0;
            let termContentFlushDueToBytesCount = 0;
            let termContentFlushDueToChunkCount = 0;
            let termContentFlushFinalGroupCount = 0;
            let termContentWriteCoalesceTargetBytes = 0;
            let termContentWriteCoalesceMaxChunks = 0;
            let termContentWriteFlushThresholdBytes = 0;
            let termRecordEndImportSessionMs = 0;
            let termRecordEndImportSessionFlushPendingWritesMs = 0;
            let termRecordEndImportSessionAwaitQueuedWritesMs = 0;
            let termRecordEndImportSessionCloseWritableMs = 0;
            let termRecordDrainCycleCount = 0;
            let termRecordWriteCallCount = 0;
            let termRecordSingleChunkWriteCount = 0;
            let termRecordMergedWriteCount = 0;
            let termRecordTotalWriteBytes = 0;
            let termRecordMergedWriteBytes = 0;
            let termRecordMaxWriteBytes = 0;
            let termRecordMergedGroupChunkCount = 0;
            let termRecordMaxMergedGroupChunkCount = 0;
            let termRecordWriteCoalesceTargetBytes = 0;
            let termRecordLookupIndexWriteCallCount = 0;
            let termRecordLookupIndexWriteBytes = 0;
            let termRecordLookupIndexAwaitMs = 0;
            let termRecordLookupIndexMaxQueuedBytes = 0;
            let termRecordLookupIndexWorkerFileCount = 0;
            let referenceTableFieldChunkCount = 0;
            let compactLookupIndexChunkCount = 0;
            let termsVirtualTableSyncMs = 0;
            let createIndexesMs = 0;
            let createIndexesCheckpointCount = 0;
            let cacheResetMs = 0;
            let runtimePragmasMs = 0;
            /** @type {Awaited<ReturnType<DictionaryDatabase['finishBulkImport']>>} */
            let result = null;
            /** @type {Error|null} */
            let operationError = null;
            /** @type {Error[]} */
            const cleanupErrors = [];
            let termContentSessionEnded = false;
            let termRecordSessionEnded = false;
            let sqlitePublished = false;
            /** @type {Set<string>|null} */
            let committedDictionariesWithTermMeta = null;
            /** @type {Set<string>|null} */
            let committedDictionariesWithTagMeta = null;
            /** @type {{checkpoint: import('dictionary-import-journal').TermContentArenaCheckpoint, expected: OnlineContentStorageState, rootId: string, plan: OnlineContentIdentityPlan, committed: OnlineContentRootSnapshot|null}|null} */
            let arenaPublication = null;
            try {
                if (this._groupLocalContentDedupTail !== null) { await this._groupLocalContentDedupTail; }
                await this._drainPendingEarlyTermContentCompletions({throwOnError: true});
                const generationMedia = publication?.summary.generationMedia;
                const generationMediaPublicationPromise = (this._generationMediaWrite !== null || typeof generationMedia !== 'undefined') ?
                    this._awaitGenerationMediaPublication(generationMedia) :
                    null;
                void loadNativeLookupChecks();
                const earlyContentPromise = this._earlyTermContentEndPromise;
                this._earlyTermContentEndPromise = null;
                const tTermContentEndImportSessionStart = safePerformance.now();
                const termContentEndImportSessionPromise = (earlyContentPromise ?? this._termContentStore.endImportSession())
                    .then(() => {
                        termContentSessionEnded = true;
                        termContentEndImportSessionMs = earlyContentPromise !== null && this._earlyTermContentEndSettled ?
                            this._earlyTermContentEndMs :
                            (safePerformance.now() - tTermContentEndImportSessionStart);
                        const metrics = this._termContentStore.getLastEndImportSessionMetrics();
                        if (metrics !== null) {
                            termContentEndImportSessionFlushPendingWritesMs = metrics.flushPendingWritesMs;
                            termContentEndImportSessionAwaitQueuedWritesMs = metrics.awaitQueuedWritesMs;
                            termContentEndImportSessionCloseWritableMs = metrics.closeWritableMs;
                            termContentDrainCycleCount = metrics.drainCycleCount;
                            termContentWriteCallCount = metrics.writeCallCount;
                            termContentSingleChunkWriteCount = metrics.singleChunkWriteCount;
                            termContentMergedWriteCount = metrics.mergedWriteCount;
                            termContentTotalWriteBytes = metrics.totalWriteBytes;
                            termContentMergedWriteBytes = metrics.mergedWriteBytes;
                            termContentMaxWriteBytes = metrics.maxWriteBytes;
                            termContentMergedGroupChunkCount = metrics.mergedGroupChunkCount;
                            termContentMaxMergedGroupChunkCount = metrics.maxMergedGroupChunkCount;
                            termContentFlushDueToBytesCount = metrics.flushDueToBytesCount;
                            termContentFlushDueToChunkCount = metrics.flushDueToChunkCount;
                            termContentFlushFinalGroupCount = metrics.flushFinalGroupCount;
                            termContentWriteCoalesceTargetBytes = metrics.writeCoalesceTargetBytes;
                            termContentWriteCoalesceMaxChunks = metrics.writeCoalesceMaxChunks;
                            termContentWriteFlushThresholdBytes = metrics.writeFlushThresholdBytes;
                        }
                    });
                const earlyRecordPromise = this._earlyTermRecordEndPromise;
                this._earlyTermRecordEndPromise = null;
                const tTermRecordEndImportSessionStart = safePerformance.now();
                const termRecordEndImportSessionPromise = (earlyRecordPromise ?? this._termRecordStore.endImportSession())
                    .then(() => {
                        termRecordSessionEnded = true;
                        termRecordEndImportSessionMs = earlyRecordPromise !== null && this._earlyTermRecordEndSettled ?
                            this._earlyTermRecordEndMs :
                            (safePerformance.now() - tTermRecordEndImportSessionStart);
                        const metrics = this._termRecordStore.getLastEndImportSessionMetrics();
                        if (metrics !== null) {
                            termRecordEndImportSessionFlushPendingWritesMs = metrics.flushPendingWritesMs;
                            termRecordEndImportSessionAwaitQueuedWritesMs = metrics.awaitQueuedWritesMs;
                            termRecordEndImportSessionCloseWritableMs = metrics.closeWritableMs;
                            termRecordDrainCycleCount = metrics.drainCycleCount;
                            termRecordWriteCallCount = metrics.writeCallCount;
                            termRecordSingleChunkWriteCount = metrics.singleChunkWriteCount;
                            termRecordMergedWriteCount = metrics.mergedWriteCount;
                            termRecordTotalWriteBytes = metrics.totalWriteBytes;
                            termRecordMergedWriteBytes = metrics.mergedWriteBytes;
                            termRecordMaxWriteBytes = metrics.maxWriteBytes;
                            termRecordMergedGroupChunkCount = metrics.mergedGroupChunkCount;
                            termRecordMaxMergedGroupChunkCount = metrics.maxMergedGroupChunkCount;
                            termRecordWriteCoalesceTargetBytes = metrics.writeCoalesceTargetBytes;
                            termRecordLookupIndexWriteCallCount = metrics.lookupIndexWriteCallCount ?? 0;
                            termRecordLookupIndexWriteBytes = metrics.lookupIndexWriteBytes ?? 0;
                            termRecordLookupIndexAwaitMs = metrics.lookupIndexAwaitMs ?? 0;
                            termRecordLookupIndexMaxQueuedBytes = metrics.lookupIndexMaxQueuedBytes ?? 0;
                            termRecordLookupIndexWorkerFileCount = metrics.lookupIndexWorkerFileCount ?? 0;
                            referenceTableFieldChunkCount = metrics.referenceTableFieldChunkCount ?? 0;
                            compactLookupIndexChunkCount = metrics.compactLookupIndexChunkCount ?? 0;
                        }
                    });
                const endImportSessionPromises = [
                    termContentEndImportSessionPromise,
                    termRecordEndImportSessionPromise,
                ];
                if (generationMediaPublicationPromise !== null) {
                    endImportSessionPromises.push(generationMediaPublicationPromise);
                }
                const endImportSessionResults = await Promise.allSettled(endImportSessionPromises);
                const endImportSessionErrors = endImportSessionResults
                    .filter((endResult) => endResult.status === 'rejected')
                    .map((endResult) => toError(endResult.reason));
                if (endImportSessionErrors.length === 1) {
                    throw endImportSessionErrors[0];
                }
                if (endImportSessionErrors.length > 1) {
                    throw new AggregateError(endImportSessionErrors, 'Failed to finalize dictionary import storage');
                }
                // Overlap read-only OPFS file/header prewarm with SQLite
                // createIndexes + COMMIT. The route stays unpublished until
                // publishLiveState() runs after COMMIT and is cleared on rollback.
                this._termRecordStore.prewarmExactLookupRoute?.({allowUnpublished: true});
                const contentCheckpoint = this._bulkImportJournalRecord?.contentCheckpoint;
                if (contentCheckpoint?.version === 2) {
                    const sealed = await this._termContentStore.sealImportArena();
                    const expected = this.getOnlineContentStorageState();
                    if (sealed.storageEpoch !== expected.epoch || sealed.logicalStart !== expected.logicalHighWater) {
                        throw new Error('Sealed import arena does not extend its committed content root');
                    }
                    const rootId = `import-${this._bulkImportJournalRecord.sessionId}`;
                    const plan = await this._prepareOnlineContentIdentityPlan(rootId, sealed.logicalStart, sealed.logicalHighWater, sealed.files);
                    arenaPublication = {checkpoint: contentCheckpoint, expected, rootId, plan, committed: null};
                }
                if (this._termsVirtualTableDirty) {
                    const tTermsVirtualTableSyncStart = safePerformance.now();
                    await this._syncTermsVirtualTableFromRecordStore();
                    termsVirtualTableSyncMs = safePerformance.now() - tTermsVirtualTableSyncStart;
                    this._termsVirtualTableDirty = false;
                }
                const createIndexStatements = this._createIndexesSql();
                const tCreateIndexesStart = safePerformance.now();
                for (let i = 0; i < createIndexStatements.length; ++i) {
                    db.exec(createIndexStatements[i]);
                    if (typeof onCheckpoint === 'function') {
                        onCheckpoint(i + 1, createIndexStatements.length);
                    }
                }
                createIndexesMs = safePerformance.now() - tCreateIndexesStart;
                createIndexesCheckpointCount = createIndexStatements.length;
                if (this._bulkImportTransactionOpen) {
                    const sessionId = this._bulkImportJournalRecord?.sessionId;
                    if (typeof sessionId !== 'string') {
                        throw new Error('Missing dictionary import journal before publication');
                    }
                    if (publication !== null) {
                        publication.summary.storageGenerationId = sessionId;
                        await this.bulkUpdate(
                            'dictionaries',
                            [{data: publication.summary, primaryKey: publication.primaryKey}],
                            0,
                            1,
                        );
                    }
                    let requiredSchemaVersion = 0;
                    if (compactLookupIndexChunkCount > 0 || this._termContentBlockImportSession?.usedPackedBlockReferences?.() === true) {
                        requiredSchemaVersion = COMPACT_LOOKUP_INDEX_DICTIONARY_SCHEMA_VERSION;
                    } else if (referenceTableFieldChunkCount > 0) {
                        requiredSchemaVersion = REFERENCE_TABLE_DICTIONARY_SCHEMA_VERSION;
                    } else if (isGenerationMediaDescriptor(publication?.summary.generationMedia)) {
                        requiredSchemaVersion = PACKED_MEDIA_DICTIONARY_SCHEMA_VERSION;
                    }
                    if (requiredSchemaVersion > 0) {
                        // Actual new-format bytes and the publication become durable
                        // together. Online and media imports must preserve this floor.
                        this._raiseDictionaryStorageVersion(requiredSchemaVersion);
                    }
                    db.exec({
                        sql: 'INSERT OR REPLACE INTO dictionaryImportPublications (sessionId, publishedAt) VALUES (?, ?)',
                        bind: [sessionId, Date.now()],
                    });
                    if (arenaPublication !== null) {
                        arenaPublication.committed = this._insertOnlineContentIdentityRoot(arenaPublication.expected, arenaPublication.rootId, arenaPublication.plan, sessionId);
                    }
                    // Before online layout activation, the legacy stream is
                    // still authoritative. Advance its logical high-water in
                    // the same import transaction as the dictionary summary.
                    const importedContentHighWater = this._termContentStore.getLogicalLength();
                    db.exec({
                        sql: `UPDATE termContentStorageRoots
                            SET logicalHighWater = $highWater
                            WHERE rootId = 'legacy-root-v0' AND state = 'active'
                                AND EXISTS (SELECT 1 FROM termContentStorageState
                                    WHERE singleton = 1 AND activeRootId = 'legacy-root-v0')`,
                        bind: {$highWater: importedContentHighWater},
                    });
                    db.exec({
                        sql: `UPDATE termContentStorageState SET logicalHighWater = $highWater
                            WHERE singleton = 1 AND activeRootId = 'legacy-root-v0'`,
                        bind: {$highWater: importedContentHighWater},
                    });
                    const tCommitStart = safePerformance.now();
                    db.exec('COMMIT');
                    sqlitePublished = true;
                    this._bulkImportTransactionOpen = false;
                    // The durable receipt now owns recovery. Detach the live
                    // rollback journal before any fallible housekeeping.
                    this._bulkImportJournalRecord = null;
                    this._importJournalRecoveryPending = true;
                    commitMs = safePerformance.now() - tCommitStart;
                    let publishedLiveState = false;
                    const publishLiveState = () => {
                        if (publishedLiveState || publication === null) { return; }
                        publishedLiveState = true;
                        const storageName = this._getSummaryTermRecordStorageName(publication.summary, publication.summary.title);
                        this._termRecordGenerationByStorage.set(storageName, sessionId);
                        this._setGenerationMediaDescriptor(publication.summary.title, publication.summary.generationMedia);
                        this._termRecordStore.publishExactLookupRoute?.(storageName);
                    };
                    if (arenaPublication !== null) {
                        if (arenaPublication.committed === null) { throw new Error('Content arena publication receipt is missing'); }
                        try {
                            await this._termContentStore.adoptImportArena(arenaPublication.checkpoint, {
                                storageEpoch: arenaPublication.committed.epoch,
                                logicalHighWater: arenaPublication.committed.logicalHighWater,
                            });
                        } finally {
                            this._onlineContentLayoutWindowCache.clear();
                            try {
                                this.getOnlineContentStorageState();
                            } catch (stateError) {
                                this._onlineContentPublicationRecoveryRequired = true;
                                cleanupErrors.push(toError(stateError));
                            }
                        }
                    }
                    if (publication !== null) {
                        publishLiveState();
                        this._termRecordStore.prewarmExactLookupRoute?.();
                    }
                    try {
                        await this._importJournal.clear();
                        this._importJournalRecoveryPending = false;
                        this._deleteImportPublicationMarkerBestEffort(sessionId);
                    } catch (error) {
                        this._importJournalRecoveryPending = true;
                        cleanupErrors.push(toError(error));
                        reportDiagnostics('dictionary-import-publication-cleanup-failed', {
                            sessionId,
                            error: toError(error).message,
                        });
                    }
                }
                const tCacheResetStart = safePerformance.now();
                committedDictionariesWithTermMeta = this._dictionariesWithTermMeta;
                committedDictionariesWithTagMeta = this._dictionariesWithTagMeta;
                this._clearBulkImportRuntimeCaches(true);
                cacheResetMs = safePerformance.now() - tCacheResetStart;
                this._deferTermsVirtualTableSync = false;
                const tRuntimePragmasStart = safePerformance.now();
                this._applyRuntimePragmas();
                runtimePragmasMs = safePerformance.now() - tRuntimePragmasStart;
                const totalMs = safePerformance.now() - tFinishBulkImportStart;
                if (this._importDebugLogging) {
                    log.log(
                        '[manabitan-db-import] finishBulkImport ' +
                        `total=${totalMs.toFixed(1)}ms ` +
                        `commit=${commitMs.toFixed(1)}ms ` +
                        `termContentEnd=${termContentEndImportSessionMs.toFixed(1)}ms ` +
                        `termContentFlush=${termContentEndImportSessionFlushPendingWritesMs.toFixed(1)}ms ` +
                        `termContentAwait=${termContentEndImportSessionAwaitQueuedWritesMs.toFixed(1)}ms ` +
                        `termContentClose=${termContentEndImportSessionCloseWritableMs.toFixed(1)}ms ` +
                        `termContentDrainCycles=${termContentDrainCycleCount} ` +
                        `termContentWrites=${termContentWriteCallCount} ` +
                        `termContentSingleWrites=${termContentSingleChunkWriteCount} ` +
                        `termContentMergedWrites=${termContentMergedWriteCount} ` +
                        `termContentTotalWriteBytes=${termContentTotalWriteBytes} ` +
                        `termContentMergedWriteBytes=${termContentMergedWriteBytes} ` +
                        `termContentMaxWriteBytes=${termContentMaxWriteBytes} ` +
                        `termContentMergedGroupChunks=${termContentMergedGroupChunkCount} ` +
                        `termContentMaxMergedGroupChunks=${termContentMaxMergedGroupChunkCount} ` +
                        `termContentFlushDueToBytes=${termContentFlushDueToBytesCount} ` +
                        `termContentFlushDueToChunks=${termContentFlushDueToChunkCount} ` +
                        `termContentFlushFinalGroups=${termContentFlushFinalGroupCount} ` +
                        `termContentWriteCoalesceTargetBytes=${termContentWriteCoalesceTargetBytes} ` +
                        `termContentWriteCoalesceMaxChunks=${termContentWriteCoalesceMaxChunks} ` +
                        `termContentWriteFlushThresholdBytes=${termContentWriteFlushThresholdBytes} ` +
                        `termRecordEnd=${termRecordEndImportSessionMs.toFixed(1)}ms ` +
                        `termRecordDrainCycles=${termRecordDrainCycleCount} ` +
                        `termRecordWrites=${termRecordWriteCallCount} ` +
                        `termRecordSingleWrites=${termRecordSingleChunkWriteCount} ` +
                        `termRecordMergedWrites=${termRecordMergedWriteCount} ` +
                        `termRecordTotalWriteBytes=${termRecordTotalWriteBytes} ` +
                        `termRecordMergedWriteBytes=${termRecordMergedWriteBytes} ` +
                        `termRecordMaxWriteBytes=${termRecordMaxWriteBytes} ` +
                        `termRecordMergedGroupChunks=${termRecordMergedGroupChunkCount} ` +
                        `termRecordMaxMergedGroupChunks=${termRecordMaxMergedGroupChunkCount} ` +
                        `termRecordWriteCoalesceTargetBytes=${termRecordWriteCoalesceTargetBytes} ` +
                        `termRecordLookupIndexWrites=${termRecordLookupIndexWriteCallCount} ` +
                        `termRecordLookupIndexWriteBytes=${termRecordLookupIndexWriteBytes} ` +
                        `termRecordLookupIndexAwait=${termRecordLookupIndexAwaitMs.toFixed(1)}ms ` +
                        `termRecordLookupIndexMaxQueuedBytes=${termRecordLookupIndexMaxQueuedBytes} ` +
                        `termRecordLookupIndexWorkerFiles=${termRecordLookupIndexWorkerFileCount} ` +
                        `termsVtabSync=${termsVirtualTableSyncMs.toFixed(1)}ms ` +
                        `createIndexes=${createIndexesMs.toFixed(1)}ms ` +
                        `cacheReset=${cacheResetMs.toFixed(1)}ms ` +
                        `runtimePragmas=${runtimePragmasMs.toFixed(1)}ms ` +
                        `indexStatements=${createIndexesCheckpointCount}`,
                    );
                }
                result = {
                    commitMs,
                    termContentEndImportSessionMs,
                    termContentEndImportSessionFlushPendingWritesMs,
                    termContentEndImportSessionAwaitQueuedWritesMs,
                    termContentEndImportSessionCloseWritableMs,
                    termContentDrainCycleCount,
                    termContentWriteCallCount,
                    termContentSingleChunkWriteCount,
                    termContentMergedWriteCount,
                    termContentTotalWriteBytes,
                    termContentMergedWriteBytes,
                    termContentMaxWriteBytes,
                    termContentMergedGroupChunkCount,
                    termContentMaxMergedGroupChunkCount,
                    termContentFlushDueToBytesCount,
                    termContentFlushDueToChunkCount,
                    termContentFlushFinalGroupCount,
                    termContentWriteCoalesceTargetBytes,
                    termContentWriteCoalesceMaxChunks,
                    termContentWriteFlushThresholdBytes,
                    termRecordEndImportSessionMs,
                    termRecordEndImportSessionFlushPendingWritesMs,
                    termRecordEndImportSessionAwaitQueuedWritesMs,
                    termRecordEndImportSessionCloseWritableMs,
                    termRecordDrainCycleCount,
                    termRecordWriteCallCount,
                    termRecordSingleChunkWriteCount,
                    termRecordMergedWriteCount,
                    termRecordTotalWriteBytes,
                    termRecordMergedWriteBytes,
                    termRecordMaxWriteBytes,
                    termRecordMergedGroupChunkCount,
                    termRecordMaxMergedGroupChunkCount,
                    termRecordWriteCoalesceTargetBytes,
                    termRecordLookupIndexWriteCallCount,
                    termRecordLookupIndexWriteBytes,
                    compressionExperiments: this._termContentBlockStore.getDiagnostics().compressionExperiments,
                    termRecordLookupIndexAwaitMs,
                    termRecordLookupIndexMaxQueuedBytes,
                    termRecordLookupIndexWorkerFileCount,
                    termsVirtualTableSyncMs,
                    createIndexesMs,
                    createIndexesCheckpointCount,
                    cacheResetMs,
                    runtimePragmasMs,
                    totalMs,
                };
            } catch (e) {
                const sessionId = this._bulkImportJournalRecord?.sessionId;
                if (!sqlitePublished && typeof sessionId === 'string' && this._hasDurableImportPublication(sessionId)) {
                    // COMMIT may succeed while its wrapper/acknowledgement throws.
                    // Never compensate by deleting files now owned by that commit.
                    sqlitePublished = true;
                    this._bulkImportTransactionOpen = false;
                    // Detach the live rollback journal immediately so a later
                    // close() cannot roll back and wipe OPFS files owned by this commit.
                    this._bulkImportJournalRecord = null;
                    this._importJournalRecoveryPending = true;
                    if (arenaPublication?.committed) {
                        try {
                            await this._termContentStore.adoptImportArena(arenaPublication.checkpoint, {
                                storageEpoch: arenaPublication.committed.epoch,
                                logicalHighWater: arenaPublication.committed.logicalHighWater,
                            });
                        } catch (adoptionError) {
                            cleanupErrors.push(toError(adoptionError));
                        } finally {
                            this._onlineContentLayoutWindowCache.clear();
                            try {
                                this.getOnlineContentStorageState();
                            } catch (stateError) {
                                this._onlineContentPublicationRecoveryRequired = true;
                                cleanupErrors.push(toError(stateError));
                            }
                        }
                    }
                }
                operationError = toError(e);
            } finally {
                let rollbackSucceeded = true;
                if (operationError !== null && !sqlitePublished) {
                    const hasJournal = this._bulkImportJournalRecord !== null;
                    rollbackSucceeded = await this._rollbackBulkImport(
                        db,
                        cleanupErrors,
                        hasJournal || !termContentSessionEnded,
                        hasJournal || !termRecordSessionEnded,
                    );
                } else {
                    rollbackSucceeded = this._rollbackBulkImportSqlite(db, cleanupErrors);
                    await this._endBulkImportStoreSessions(
                        cleanupErrors,
                        !termContentSessionEnded,
                        !termRecordSessionEnded,
                    );
                }
                try {
                    if (operationError !== null) {
                        this._restoreRuntimeAfterBulkImportFailure(db, cleanupErrors);
                    } else {
                        this._closeBulkImportBlockSession(cleanupErrors);
                    }
                } catch (error) {
                    cleanupErrors.push(toError(error));
                    this._closeBulkImportBlockSession(cleanupErrors);
                }
                if (this._bulkImportJournalRecord !== null) {
                    this._importJournalRecoveryPending = true;
                }
                if (!rollbackSucceeded) {
                    this._quarantineBulkImportConnection(cleanupErrors);
                }
                if (sqlitePublished && operationError === null) {
                    if (committedDictionariesWithTermMeta !== null) {
                        this._dictionariesWithTermMeta = committedDictionariesWithTermMeta;
                    }
                    if (committedDictionariesWithTagMeta !== null) {
                        this._dictionariesWithTagMeta = committedDictionariesWithTagMeta;
                    }
                    if (this._stagedBulkImportTagMetaByDictionary.size > 0) {
                        for (const [dictionaryName, tagMap] of this._stagedBulkImportTagMetaByDictionary) {
                            if (tagMap === null) {
                                this._tagMetaByDictionaryCache.delete(dictionaryName);
                            } else {
                                this._tagMetaByDictionaryCache.set(dictionaryName, tagMap);
                                if (this._dictionariesWithTagMeta !== null && tagMap.size > 0) {
                                    this._dictionariesWithTagMeta.add(dictionaryName);
                                }
                            }
                        }
                    }
                }
                this._endBulkImportLifecycle();
            }
            if (sqlitePublished) {
                if (publication !== null) {
                    const storageName = this._getSummaryTermRecordStorageName(publication.summary, publication.summary.title);
                    if (typeof publication.summary.storageGenerationId === 'string') {
                        this._termRecordGenerationByStorage.set(storageName, publication.summary.storageGenerationId);
                    }
                    this._setGenerationMediaDescriptor(publication.summary.title, publication.summary.generationMedia);
                    this._termRecordStore.publishExactLookupRoute?.(storageName);
                }
                void loadNativeLookupChecks();
                this._termRecordStore.prewarmExactLookupRoute?.();
                this._prewarmTermContentDecodeWorkers();
                // COMMIT is the durable publication boundary. Runtime repair
                // and disposal errors are warnings, not unpublished imports.
                return {
                    ...result,
                    published: true,
                    housekeepingErrors: operationError === null ? cleanupErrors : [operationError, ...cleanupErrors],
                };
            }
            if (operationError !== null) {
                if (cleanupErrors.length > 0) {
                    throw new AggregateError(
                        [operationError, ...cleanupErrors],
                        'Dictionary import finalization and cleanup failed',
                    );
                }
                throw operationError;
            }
            if (cleanupErrors.length === 1) {
                throw cleanupErrors[0];
            }
            if (cleanupErrors.length > 1) {
                throw new AggregateError(cleanupErrors, 'Failed to clean up dictionary import storage');
            }
            return result;
        }
        return null;
    }

    /**
     * @param {boolean} value
     */
    setTermEntryContentDedupEnabled(value) {
        this._enableTermEntryContentDedup = value;
    }

    /**
     * @param {boolean} value
     */
    setImportDebugLogging(value) {
        this._importDebugLogging = value;
    }

    /**
     * @param {import('dictionary-importer').ImportExperiments & {termContentStorageMode?: 'baseline'|'raw-bytes', expectedTermContentImportBytes?: number, expectedTermRecordImportBytes?: number, rawTermBankSourceBytes?: number, artifactFixedPackMinTotalRows?: number|null, queueTermContentWrites?: boolean, termContentBlockTargetBytes?: number|null, compactStorageTarget?: boolean, mediaHintFastScan?: boolean}} [options]
     */
    setImportOptimizationFlags(options = {}) {
        this._termContentBlockStore.setCompressionExperiments(options);
        this._termRecordStore.setImportExperiments(options);
        this._experimentalGroupLocalContentDedup = typeof options.experimentalGroupLocalContentDedup === 'undefined' || options.experimentalGroupLocalContentDedup === true;
        this._relaxGroupLocalContentDedup = (
            options.compactStorageTarget === false ||
            (options.rawTermBankSourceBytes ?? 0) > 256 * 1024 * 1024 ||
            options.mediaHintFastScan === true
        );
        this._adaptiveTermBulkAddBatchSize = true;
        this._retryBeginImmediateTransaction = false;
        this._skipIntraBatchContentDedup = false;
        this._termBulkAddStagingMaxRows = this._computeDefaultTermBulkAddStagingMaxRows();
        this._termRecordRowAppendFastPath = true;
        this._termContentStorageMode = (options.termContentStorageMode === TERM_CONTENT_STORAGE_MODE_RAW_BYTES) ?
            options.termContentStorageMode :
            TERM_CONTENT_STORAGE_MODE_BASELINE;
        this._termContentCompressionMinBytes = 1048576;
        this._rawTermContentPackTargetBytes = DEFAULT_RAW_TERM_CONTENT_PACK_TARGET_BYTES;
        this._artifactFixedPackMinTotalRows = Number.isFinite(options.artifactFixedPackMinTotalRows) ?
            Math.max(0, Math.min(4_000_000, Math.trunc(/** @type {number} */ (options.artifactFixedPackMinTotalRows)))) :
            DEFAULT_ARTIFACT_FIXED_PACK_MIN_TOTAL_ROWS;
        this._termContentStore.setImportStorageMode(this._termContentStorageMode);
        if (Object.hasOwn(options, 'termContentBlockTargetBytes')) {
            const termContentBlockTargetBytes = Number.isFinite(options.termContentBlockTargetBytes) ?
                Math.max(64 * 1024, Math.min(16 * 1024 * 1024, Math.trunc(/** @type {number} */ (options.termContentBlockTargetBytes)))) :
                TERM_CONTENT_BLOCK_TARGET_BYTES;
            this._termContentBlockStore.setBlockTargetBytes(termContentBlockTargetBytes);
        }
        this._termContentStore.setExpectedImportBytes(options.expectedTermContentImportBytes ?? null);
        this._termContentStore.setWriteCoalesceMaxChunksOverride(null);
        this._termContentStore.setQueueImportWritesEnabled(options.queueTermContentWrites === true);
        this._termRecordStore.setExpectedImportBytes(options.expectedTermRecordImportBytes ?? null);
        this._termRecordStore.setRawTermBankSourceBytes(options.rawTermBankSourceBytes ?? null);
    }

    /**
     * @returns {Promise<boolean>}
     */
    async purge() {
        if (this._purgingPromise !== null) {
            return await this._purgingPromise;
        }
        const purgingPromise = this._purgeOnce();
        this._purgingPromise = purgingPromise;
        try {
            return await purgingPromise;
        } finally {
            if (this._purgingPromise === purgingPromise) {
                this._purgingPromise = null;
            }
        }
    }

    /**
     * @returns {Promise<boolean>}
     */
    async _purgeOnce() {
        if (this._closingPromise !== null) {
            await this._closingPromise;
        }
        if (this._isOpening) {
            throw new Error('Cannot purge database while opening');
        }
        if (this._bulkImportSetupPromise !== null) {
            try {
                await this._bulkImportSetupPromise;
            } catch (_) {
                // Setup performs its own rollback; purge still resets all persistence.
            }
        }
        if (this._onlineContentSnapshots?.hasActiveLeases) {
            throw new Error('Cannot purge dictionary content while physical read leases are active');
        }
        const previousBulkImportState = this._bulkImportState;
        this._beginExclusiveDatabaseCleanup();
        let root;
        try {
            root = await this._getDictionaryPurgeRoot();
            if (root === null) { throw new Error('Dictionary database purge requires OPFS'); }
            // The presence of this file is the durable intent. No file contents
            // are needed, so a crash during creation is safe on either side.
            await root.getFileHandle(DICTIONARY_PURGE_MARKER, {create: true});
        } catch (error) {
            this._transitionBulkImportState(BULK_IMPORT_STATE_FINALIZING, previousBulkImportState);
            this._groupLocalContentDedupClosing = false;
            throw error;
        }

        /** @type {Error[]} */
        const errors = [];
        try {
            if (this._groupLocalContentDedupTail !== null) { await this._groupLocalContentDedupTail.catch(() => {}); }
            if (this._pendingEarlyTermContentCompletions.length > 0) {
                await this._drainPendingEarlyTermContentCompletions({throwOnError: false});
            }
            // An early media writer may still be waiting for the index the
            // abandoned import will never supply. Cancel before joining it.
            const mediaWrite = this._generationMediaWrite;
            if (mediaWrite !== null) {
                mediaWrite.cancel?.();
                await mediaWrite.promise.catch(() => {});
                await mediaWrite.cleanup?.catch(() => {});
            }
            if (this._db !== null) {
                if (this._bulkImportTransactionOpen) {
                    try {
                        this._db.exec('ROLLBACK');
                    } catch (error) {
                        if (!this._isNoActiveTransactionError(toError(error))) {
                            errors.push(toError(error));
                        }
                    }
                    this._bulkImportTransactionOpen = false;
                }
                try {
                    this._applyRuntimePragmas();
                } catch (error) {
                    errors.push(toError(error));
                }
            }
            this._onlineContentSnapshots = null;
            this._onlineContentSnapshotsRootId = null;
            this._onlineContentKnownLegacyRoot = false;
            this._onlineContentLayoutWindowCache.clear();
            this._onlineContentLayoutManifestCache.clear();
            this._onlineContentDictionaryCache.clear();
            this._onlineContentPhysicalFileStore.invalidate();
            this._onlineContentParsedRootCache = null;
            this._releaseRuntimeConnection(errors);
            this._bulkImportTransactionOpen = false;
            this._bulkImportJournalRecord = null;
            this._importJournalRecoveryPending = false;
            this._deferTermsVirtualTableSync = false;
            this._termsVirtualTableDirty = false;
            if (this._worker !== null) {
                try {
                    this._worker.terminate();
                } catch (error) {
                    errors.push(toError(error));
                }
                this._worker = null;
            }

            let result = false;
            try {
                result = await this._finishPersistentDictionaryPurge(root);
                await this._prepareOnce(true);
            } catch (error) {
                errors.push(toError(error));
            }
            this._clearCachedStatements();
            this._clearSharedGlossaryArtifactCaches();
            if (errors.length === 1) {
                throw errors[0];
            }
            if (errors.length > 1) {
                throw new AggregateError(errors, 'Dictionary database purge encountered cleanup failures');
            }
            return result;
        } finally {
            this._endBulkImportLifecycle();
        }
    }

    /**
     * @param {string} dictionaryName
     * @param {number} progressRate
     * @param {import('dictionary-database').DeleteDictionaryProgressCallback} onProgress
     * @param {string} [expectedGenerationId]
     */
    async deleteDictionary(dictionaryName, progressRate, onProgress, expectedGenerationId) {
        this._assertImportJournalReleasedForMutation();
        const db = this._requireDb();

        /** @type {[table: string, keyColumn: string][]} */
        const targets = [
            ['kanji', 'dictionary'],
            ['kanjiMeta', 'dictionary'],
            ['termMeta', 'dictionary'],
            ['tagMeta', 'dictionary'],
            ['media', 'dictionary'],
            ['sharedGlossaryArtifacts', 'dictionary'],
            ['dictionaries', 'title'],
        ];

        /** @type {import('dictionary-database').DeleteDictionaryProgressData} */
        const progressData = {
            count: 0,
            processed: 0,
            storeCount: targets.length + 1,
            storesProcesed: 0,
        };

        /** @type {number[]} */
        const counts = [];
        const termRecordStorageName = this._getTermRecordStorageName(dictionaryName);
        const mediaGeneration = this._generationMediaByDictionary.has(dictionaryName) ? this._termRecordGenerationByStorage.get(termRecordStorageName) : void 0;
        await this._termRecordStore.ensureDictionariesLoaded([termRecordStorageName]);
        const termCount = this._getDirectDictionaryRecordCount(dictionaryName);
        progressData.count += termCount;
        counts.push(termCount);
        for (const [table, keyColumn] of targets) {
            const count = this._asNumber(db.selectValue(`SELECT COUNT(*) FROM ${table} WHERE ${keyColumn} = $value`, {$value: dictionaryName}), 0);
            counts.push(count);
            progressData.count += count;
            ++progressData.storesProcesed;
            onProgress(progressData);
        }

        progressData.storesProcesed = 0;

        await this._beginImmediateTransaction(db);
        try {
            if (typeof expectedGenerationId !== 'undefined') {
                const row = db.selectObject('SELECT summaryJson FROM dictionaries WHERE title = $title', {$title: dictionaryName});
                this._assertDictionaryGeneration(dictionaryName, row, expectedGenerationId);
            }
            let countIndex = 1;
            for (let i = 0; i < targets.length; ++i) {
                const [table, keyColumn] = targets[i];
                db.exec({sql: `DELETE FROM ${table} WHERE ${keyColumn} = $value`, bind: {$value: dictionaryName}});
                progressData.processed += counts[countIndex++];
                ++progressData.storesProcesed;
                if ((progressData.processed % progressRate) === 0 || progressData.processed >= progressData.count) {
                    onProgress(progressData);
                }
            }
            for (const table of ['termGlossaryTokens', 'termGlossarySearchTerms', 'dictionaryGlossarySearchIndex']) {
                db.exec({sql: `DELETE FROM ${table} WHERE dictionary = $value`, bind: {$value: dictionaryName}});
            }
            db.exec('COMMIT');
        } catch (e) {
            this._rollbackDictionaryDeletion(db, e);
            throw e;
        }

        // SQLite and OPFS cannot share a transaction. Publish the logical
        // deletion first: a crash can then leave only an orphan shard, which
        // startup integrity cleanup can safely remove. The opposite order can
        // leave an installed dictionary pointing at records that no longer exist.
        // Commit is the public deletion boundary. Invalidate before any fallible
        // cleanup so callers can reconcile even when orphan bytes remain in OPFS.
        this._termsVirtualTableDirty = true;
        this._generationMediaByDictionary.delete(dictionaryName);
        this._invalidateGenerationMediaReads();
        this._clearBulkImportRuntimeCaches();
        this._clearSharedGlossaryArtifactCaches();
        /**
         * Progress delivery is not part of the durable deletion boundary. Once
         * SQLite has committed, a callback failure must not skip required OPFS
         * cleanup or leave the live worker's caches describing deleted data.
         * @param {string} phase
         */
        const reportPostCommitProgress = (phase) => {
            try {
                onProgress(progressData);
            } catch (error) {
                reportDiagnostics('dictionary-delete-progress-failed', {
                    dictionaryName,
                    phase,
                    error: toError(error).message,
                });
            }
        };
        /**
         * Cleanup failure must not report a committed mutation as failed and
         * bypass backend refresh/settings reconciliation. Startup can retry
         * orphan cleanup; pre-commit errors above still reject normally.
         * @param {string} phase
         * @param {unknown} error
         */
        const reportCleanupFailure = (phase, error) => {
            reportDiagnostics('dictionary-delete-cleanup-failed', {
                dictionaryName,
                termRecordStorageName,
                phase,
                committed: true,
                error: toError(error).message,
            });
            log.warn(toError(error));
        };
        try {
            progressData.processed += await this._termRecordStore.deleteByDictionary(termRecordStorageName);
        } catch (error) {
            reportCleanupFailure('term-record-delete', error);
            progressData.processed += termCount;
        } finally {
            // Health callbacks during deletion still need the logical identity.
            this._unregisterTermRecordStorageName(dictionaryName);
        }
        ++progressData.storesProcesed;
        reportPostCommitProgress('term-record-delete');

        if (typeof mediaGeneration === 'string' && ![...this._termRecordGenerationByStorage.values()].includes(mediaGeneration)) {
            try {
                await this._generationMediaStore.remove(mediaGeneration);
            } catch (error) {
                reportCleanupFailure('generation-media-delete', error);
            }
        }

        try {
            await this._cleanupTermContentAfterDictionaryDelete();
        } catch (error) {
            reportCleanupFailure('term-content-cleanup', error);
        }
        reportPostCommitProgress('term-content-cleanup');
        try {
            this._requireDb().exec('PRAGMA wal_checkpoint(TRUNCATE)');
        } catch (_) {
            // In-memory/non-WAL databases may reject checkpoint pragmas.
        }
    }

    /**
     * @param {string} fromDictionaryTitle
     * @param {string} toDictionaryTitle
     * @param {import('dictionary-importer').Summary|null} [summaryOverride]
     * @param {string|null} [replacedDictionaryTitle]
     * @param {string} [expectedGenerationId]
     * @returns {Promise<void>}
     */
    async replaceDictionaryTitle(fromDictionaryTitle, toDictionaryTitle, summaryOverride = null, replacedDictionaryTitle = null, expectedGenerationId) {
        this._assertImportJournalReleasedForMutation();
        const fromTitle = `${fromDictionaryTitle}`;
        const toTitle = `${toDictionaryTitle}`;
        const replacedTitle = typeof replacedDictionaryTitle === 'string' ? replacedDictionaryTitle : null;
        const explicitTransientSessionToken = (
            summaryOverride &&
            typeof summaryOverride === 'object' &&
            !Array.isArray(summaryOverride) &&
            typeof Reflect.get(summaryOverride, 'updateSessionToken') === 'string' &&
            Reflect.get(summaryOverride, 'updateSessionToken').trim().length > 0
        ) ?
Reflect.get(summaryOverride, 'updateSessionToken').trim() :
null;
        const matchTransientToken = fromTitle.match(/\[(?:update-staging|cutover|replaced) ([^\]]+)\]$/);
        const transientSessionToken = explicitTransientSessionToken ?? (matchTransientToken ? matchTransientToken[1] : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
        if (fromTitle.length === 0 || toTitle.length === 0) {
            throw new Error('Dictionary titles must be non-empty');
        }
        /**
         * @param {string} title
         * @returns {Record<string, unknown>|undefined}
         */
        const getSummaryRowByTitle = (title) => {
            const db = this._requireDb();
            return db.selectObject('SELECT id, version, summaryJson FROM dictionaries WHERE title = $title ORDER BY id DESC LIMIT 1', {$title: title});
        };
        // Hash outside the write transaction. Check the original value again
        // at cutover so a concurrent replacement cannot supply the receipt.
        let priorStyles = null;
        let previousStylesDigest = null;
        if (explicitTransientSessionToken && replacedTitle === toTitle && fromTitle !== toTitle) {
            const row = getSummaryRowByTitle(toTitle);
            const prior = row ? /** @type {import('dictionary-importer').Summary|null} */ (this._safeParseJson(this._asString(row.summaryJson), null)) : null;
            if (typeof prior?.styles === 'string' && prior.styles !== summaryOverride?.styles) {
                priorStyles = prior.styles;
                previousStylesDigest = await arrayBufferDigest('SHA-256', new TextEncoder().encode(priorStyles).buffer);
            }
        }
        const snapshotRows = () => {
            const snapshotDb = this._requireDb();
            return snapshotDb.selectObjects('SELECT id, title, version, summaryJson FROM dictionaries ORDER BY id ASC').map((row) => {
                const summaryJson = this._asString(row.summaryJson);
                let summary = null;
                try {
                    summary = parseJson(summaryJson);
                } catch (_) {
                    summary = null;
                }
                const summaryObject = (typeof summary === 'object' && summary !== null && !Array.isArray(summary)) ? summary : null;
                return {
                    id: this._asNumber(row.id, 0),
                    titleColumn: this._asString(row.title),
                    versionColumn: this._asNumber(row.version, 0),
                    summaryTitle: summaryObject !== null && typeof Reflect.get(summaryObject, 'title') === 'string' ? /** @type {string} */ (Reflect.get(summaryObject, 'title')) : null,
                    summaryImportSuccess: summaryObject !== null && typeof Reflect.get(summaryObject, 'importSuccess') === 'boolean' ? /** @type {boolean} */ (Reflect.get(summaryObject, 'importSuccess')) : null,
                };
            });
        };
        this._lastReplaceDictionaryTitleDebug = {
            fromTitle,
            toTitle,
            replacedTitle,
            transientSessionToken,
            beforeDeleteRows: snapshotRows(),
        };

        /**
         * @param {object} summaryRow
         * @param {string} title
         * @param {object|null} [summaryValue]
         * @param {string} [sourceTitle]
         * @returns {Record<string, unknown>}
         */
        const buildSummaryForTitle = (summaryRow, title, summaryValue = null, sourceTitle = title) => {
            const parsedSummary = (() => {
                const summaryJson = this._asString(Reflect.get(summaryRow, 'summaryJson'));
                if (summaryJson.length === 0) { return null; }
                try {
                    const value = parseJson(summaryJson);
                    return (typeof value === 'object' && value !== null && !Array.isArray(value)) ? value : null;
                } catch (_) {
                    return null;
                }
            })();
            /** @type {Record<string, unknown>} */
            const nextSummary = (
                summaryValue && typeof summaryValue === 'object' && !Array.isArray(summaryValue) ?
                    {...parsedSummary, ...summaryValue, title} :
                    (parsedSummary !== null ? {...parsedSummary, title} : {title, version: this._asNumber(Reflect.get(summaryRow, 'version'), 0)})
            );
            const fallbackStorageName = parsedSummary !== null ?
                this._getSummaryTermRecordStorageName(parsedSummary, sourceTitle) :
                this._getTermRecordStorageName(sourceTitle);
            nextSummary.termRecordStorageName = fallbackStorageName;
            nextSummary.storageGenerationId = this._getSummaryStorageGenerationId(parsedSummary, fallbackStorageName);
            // A caller-supplied title override cannot rebind media ownership.
            const generationMedia = parsedSummary !== null ? /** @type {unknown} */ (Reflect.get(parsedSummary, 'generationMedia')) : null;
            if (isGenerationMediaDescriptor(generationMedia)) {
                nextSummary.generationMedia = generationMedia;
            } else {
                delete nextSummary.generationMedia;
            }
            if (parsedSummary !== null && typeof Reflect.get(parsedSummary, 'storageImportOperationId') === 'string') {
                nextSummary.storageImportOperationId = Reflect.get(parsedSummary, 'storageImportOperationId');
            } else {
                delete nextSummary.storageImportOperationId;
            }
            return nextSummary;
        };
        /**
         * @param {object} summaryRow
         * @param {string} title
         * @param {string} stage
         * @param {object|null} [summaryValue]
         * @param {string} [sourceTitle]
         * @returns {Record<string, unknown>}
         */
        const buildTransientSummaryForTitle = (summaryRow, title, stage, summaryValue = null, sourceTitle = title) => ({
            ...buildSummaryForTitle(summaryRow, title, summaryValue, sourceTitle),
            transientUpdateStage: stage,
            updateSessionToken: transientSessionToken,
        });
        const metadataRenames = /** @type {Array<{sourceTitle: string, targetTitle: string, storageName: string, generationId: string, generationMedia: unknown}>} */ ([]);
        /**
         * @param {string} sourceTitle
         * @param {string} targetTitle
         * @param {object|null} summaryValue
         * @param {string} debugKey
         * @param {boolean} [finalPublication]
         * @returns {void}
         * @throws {Error} If the source metadata is missing or invalid.
         */
        const renameDictionaryData = (sourceTitle, targetTitle, summaryValue, debugKey, finalPublication = false) => {
            const db = this._requireDb();
            const summaryRow = getSummaryRowByTitle(sourceTitle);
            if (!(summaryRow && typeof summaryRow === 'object')) {
                throw new Error(`Dictionary title not found for replacement: ${sourceTitle}`);
            }
            const summaryId = this._asNumber(Reflect.get(summaryRow, 'id'), -1);
            if (summaryId < 0) {
                throw new Error(`Invalid dictionary row id for replacement: ${sourceTitle}`);
            }
            const nextSummary = buildSummaryForTitle(summaryRow, targetTitle, summaryValue, sourceTitle);
            if (finalPublication) {
                delete nextSummary.transientUpdateStage;
                delete nextSummary.previousStylesDigest;
                if (previousStylesDigest && priorStyles !== nextSummary.styles) {
                    nextSummary.previousStylesDigest = previousStylesDigest;
                }
                // Explicit updates retain their completion receipt; recovery must
                // not inherit the interrupted generation's staging token.
                if (explicitTransientSessionToken !== null) {
                    nextSummary.updateSessionToken = explicitTransientSessionToken;
                } else {
                    delete nextSummary.updateSessionToken;
                }
                // Persist the source of this cutover in the same transaction as
                // its new title. Settings may never receive the import callback.
                if (explicitTransientSessionToken !== null && replacedTitle && replacedTitle !== targetTitle && replacedTitle !== fromTitle) {
                    nextSummary.replacedDictionaryTitle = replacedTitle;
                } else {
                    delete nextSummary.replacedDictionaryTitle;
                }
            }
            const termRecordStorageName = this._getSummaryTermRecordStorageName(
                nextSummary,
                this._getTermRecordStorageName(sourceTitle),
            );
            nextSummary.termRecordStorageName = termRecordStorageName;
            db.exec({sql: 'UPDATE dictionaries SET title = $toTitle, version = $version, summaryJson = $summaryJson WHERE id = $id',
                bind: {
                    $id: summaryId,
                    $toTitle: targetTitle,
                    $version: this._asNumber(Reflect.get(nextSummary, 'version'), 0),
                    $summaryJson: JSON.stringify(nextSummary),
                }});
            for (const table of ['termMeta', 'kanji', 'kanjiMeta', 'tagMeta', 'media', 'sharedGlossaryArtifacts']) {
                db.exec({sql: `UPDATE ${table} SET dictionary = $toTitle WHERE dictionary = $fromTitle`, bind: {$fromTitle: sourceTitle, $toTitle: targetTitle}});
            }
            // Keep glossary indexes derived from the original identity out of
            // the transaction's newly published dictionary names.
            for (const table of ['termGlossaryTokens', 'termGlossarySearchTerms', 'dictionaryGlossarySearchIndex']) {
                db.exec({sql: `DELETE FROM ${table} WHERE dictionary = $fromTitle OR dictionary = $toTitle`,
                    bind: {$fromTitle: sourceTitle, $toTitle: targetTitle}});
            }
            if (sourceTitle !== targetTitle) {
                db.exec({sql: 'DELETE FROM dictionaryStorageHealth WHERE title = $title', bind: {$title: targetTitle}});
                db.exec({sql: 'UPDATE dictionaryStorageHealth SET title = $toTitle WHERE title = $fromTitle', bind: {$fromTitle: sourceTitle, $toTitle: targetTitle}});
            }
            metadataRenames.push({
                sourceTitle,
                targetTitle,
                storageName: termRecordStorageName,
                generationId: this._getSummaryStorageGenerationId(nextSummary, targetTitle),
                generationMedia: nextSummary.generationMedia,
            });
            this._lastReplaceDictionaryTitleDebug = {
                ...this._lastReplaceDictionaryTitleDebug,
                [debugKey]: snapshotRows(),
            };
            this._lastReplaceDictionaryTitleDebug = {
                ...this._lastReplaceDictionaryTitleDebug,
                [`${debugKey}AfterTermRecordRows`]: snapshotRows(),
            };
        };
        const db = this._requireDb();
        const temporaryReplacedTitle = replacedTitle !== null && replacedTitle.length > 0 && replacedTitle !== fromTitle ?
            `${replacedTitle} [replaced ${transientSessionToken}]` :
            null;
        await this._beginImmediateTransaction(db);
        try {
            const summaryRow = getSummaryRowByTitle(fromTitle);
            if (!(summaryRow && typeof summaryRow === 'object')) {
                throw new Error(`Dictionary title not found for replacement: ${fromTitle}`);
            }
            if (temporaryReplacedTitle !== null && replacedTitle !== null) {
                if (getSummaryRowByTitle(temporaryReplacedTitle)) {
                    throw new Error(`Dictionary replacement backup already exists: ${temporaryReplacedTitle}`);
                }
                const replacedSummaryRow = getSummaryRowByTitle(replacedTitle);
                if (typeof expectedGenerationId !== 'undefined') {
                    this._assertDictionaryGeneration(replacedTitle, replacedSummaryRow, expectedGenerationId);
                    // The staging name can also be reused between import and publication.
                    if (typeof summaryOverride?.storageGenerationId === 'string') {
                        this._assertDictionaryGeneration(fromTitle, summaryRow, summaryOverride.storageGenerationId);
                    }
                }
                if (!(replacedSummaryRow && typeof replacedSummaryRow === 'object')) {
                    throw new Error(`Dictionary title not found for replacement delete stage: ${replacedTitle}`);
                }
                const backup = buildTransientSummaryForTitle(replacedSummaryRow, temporaryReplacedTitle, 'replaced', null, replacedTitle);
                if (priorStyles !== Reflect.get(backup, 'styles')) { previousStylesDigest = null; }
                renameDictionaryData(
                    replacedTitle,
                    temporaryReplacedTitle,
                    backup,
                    'afterTemporaryReplacedRows',
                );
                this._lastReplaceDictionaryTitleDebug = {
                    ...this._lastReplaceDictionaryTitleDebug,
                    afterDeleteRows: snapshotRows(),
                };
            }
            if (fromTitle !== toTitle && getSummaryRowByTitle(toTitle)) {
                throw new Error(`Dictionary replacement target already exists: ${toTitle}`);
            }
            const finalSummary = buildSummaryForTitle(summaryRow, toTitle, summaryOverride, fromTitle);
            // Completed generations no longer carry staging/recovery labels.
            renameDictionaryData(fromTitle, toTitle, finalSummary, 'afterRenameRows', true);
            // Mapping publication must not fail after the durable cutover.
            const owners = new Map(this._dictionaryNameByTermRecordStorage);
            const sources = new Set(metadataRenames.map(({sourceTitle}) => sourceTitle));
            for (const [storageName, owner] of owners) {
                if (sources.has(owner)) { owners.delete(storageName); }
            }
            for (const {targetTitle, storageName} of metadataRenames) {
                const owner = owners.get(storageName);
                if (typeof owner !== 'undefined' && owner !== targetTitle) {
                    throw new Error(`Term-record storage name collision: ${storageName}`);
                }
                owners.set(storageName, targetTitle);
            }
            db.exec('COMMIT');
        } catch (error) {
            try {
                db.exec('ROLLBACK');
            } catch (rollbackError) {
                const errors = [toError(error), toError(rollbackError)];
                this._quarantineBulkImportConnection(errors);
                throw new AggregateError(errors, `Dictionary title metadata replacement and rollback failed for ${fromTitle} to ${toTitle}`);
            }
            throw error;
        }
        // Publish all mappings only after COMMIT, removing prior owners first.
        for (const {sourceTitle} of metadataRenames) { this._unregisterTermRecordStorageName(sourceTitle); }
        for (const {targetTitle, storageName, generationId, generationMedia} of metadataRenames) {
            this._registerTermRecordStorageName(targetTitle, storageName, generationId);
            this._setGenerationMediaDescriptor(targetTitle, generationMedia);
        }
        this._termsVirtualTableDirty = true;
        this._invalidateGenerationMediaReads();
        this._clearBulkImportRuntimeCaches();
        this._clearSharedGlossaryArtifactCaches();
        const backup = metadataRenames.find(({targetTitle}) => targetTitle === temporaryReplacedTitle);
        if (temporaryReplacedTitle !== null && backup) {
            try {
                await this.deleteDictionary(temporaryReplacedTitle, 1000, () => {}, backup.generationId);
            } catch (error) {
                this._lastReplaceDictionaryTitleDebug = {
                    ...this._lastReplaceDictionaryTitleDebug,
                    postCutoverCleanupWarning: {title: temporaryReplacedTitle, message: toError(error).message},
                };
                try {
                    log.warn(new Error(`Post-cutover transient cleanup failed for ${temporaryReplacedTitle}`, {cause: error}));
                } catch (_) { /* The metadata cutover already committed. */ }
            }
        }
        try {
            this._lastReplaceDictionaryTitleDebug = {...this._lastReplaceDictionaryTitleDebug, afterDeleteRows: snapshotRows()};
        } catch (error) {
            this._lastReplaceDictionaryTitleDebug = {...this._lastReplaceDictionaryTitleDebug, postCutoverDiagnosticsWarning: toError(error).message};
        }
    }

    /**
     * @returns {Record<string, unknown>|null}
     */
    getLastReplaceDictionaryTitleDebug() {
        return this._lastReplaceDictionaryTitleDebug;
    }

    /**
     * @returns {Promise<void>}
     */
    async _cleanupTermContentAfterDictionaryDelete() {
        const db = this._requireDb();
        const remainingDictionaryCount = this._asNumber(db.selectValue('SELECT COUNT(*) FROM dictionaries'), 0);
        if (remainingDictionaryCount <= 0) {
            await this._beginImmediateTransaction(db);
            try {
                db.exec('DELETE FROM termEntryContent');
                db.exec('DELETE FROM sharedGlossaryArtifacts');
                db.exec('COMMIT');
            } catch (e) {
                this._rollbackDictionaryDeletion(db, e);
                throw e;
            }
            // Commit metadata removal before resetting OPFS. An interruption
            // may leave unreferenced bytes, but never offsets into deleted data.
            if (this._onlineContentSnapshots === null) {
                await this._termContentStore.reset();
                try {
                    db.exec(
                        `UPDATE termContentStorageRoots SET logicalHighWater = 0
                            WHERE rootId = 'legacy-root-v0' AND state = 'active'
                                AND EXISTS (SELECT 1 FROM termContentStorageState
                                    WHERE singleton = 1 AND activeRootId = 'legacy-root-v0')`,
                    );
                    db.exec(
                        `UPDATE termContentStorageState SET logicalHighWater = 0
                            WHERE singleton = 1 AND activeRootId = 'legacy-root-v0'`,
                    );
                } catch (_) {
                    // Best-effort reset; startup reconciliation also handles legacy-root-v0.
                }
            } else {
                await this._resetEmptyOnlineContentStorage();
            }
            return;
        }
        await this._beginImmediateTransaction(db);
        try {
            this._pruneOrphanTermEntryContent();
            db.exec(`
                DELETE FROM sharedGlossaryArtifacts
                WHERE dictionary NOT IN (
                    SELECT title
                    FROM dictionaries
                )
            `);
            db.exec('COMMIT');
        } catch (e) {
            this._rollbackDictionaryDeletion(db, e);
            throw e;
        }
    }

    /**
     * @param {import('@sqlite.org/sqlite-wasm').Database} db
     * @param {unknown} error
     * @throws {AggregateError} If the failed transaction cannot be rolled back.
     */
    _rollbackDictionaryDeletion(db, error) {
        try {
            db.exec('ROLLBACK');
        } catch (rollbackError) {
            // A failed rollback can leave uncommitted metadata visible and keep
            // the next mutation inside this transaction. Reopen before reuse.
            const errors = [toError(error), toError(rollbackError)];
            this._quarantineBulkImportConnection(errors);
            throw new AggregateError(errors, 'Dictionary deletion and rollback failed');
        }
    }

    /**
     * @param {string} sql
     * @returns {import('@sqlite.org/sqlite-wasm').PreparedStatement}
     */
    _getCachedStatement(sql) {
        const cached = this._statementCache.get(sql);
        if (typeof cached !== 'undefined') {
            this._statementCache.delete(sql);
            this._statementCache.set(sql, cached);
            return cached;
        }
        const db = this._requireDb();
        const created = /** @type {import('@sqlite.org/sqlite-wasm').PreparedStatement} */ (db.prepare(sql));
        while (this._statementCache.size >= this._statementCacheMaxEntries) {
            const first = this._statementCache.entries().next();
            if (first.done) {
                break;
            }
            this._statementCache.delete(first.value[0]);
            try {
                first.value[1].finalize();
            } catch (_) {
                // NOP
            }
        }
        this._statementCache.set(sql, created);
        return created;
    }

    /** */
    _clearCachedStatements() {
        for (const stmt of this._statementCache.values()) {
            try {
                stmt.finalize();
            } catch (_) {
                // NOP
            }
        }
        this._statementCache.clear();
        this._termEntryContentCache.clear();
        this._termRowCache.clear();
        this._clearTermEntryContentMetaCaches();
        this._invalidateTermLookupCaches();
        this._invalidateMetadataLookupCaches();
    }

    /** */
    _invalidateMetadataLookupCaches() {
        this._dictionariesWithTermMeta = null;
        this._dictionariesWithTagMeta = null;
        this._tagMetaByDictionaryCache.clear();
    }

    /** */
    _syncMetadataLookupCaches() {
        const db = this._db;
        this._tagMetaByDictionaryCache.clear();
        if (db === null || typeof db.selectObjects !== 'function') {
            this._dictionariesWithTermMeta = null;
            this._dictionariesWithTagMeta = null;
            return;
        }
        const termMetaDicts = new Set();
        const tagMetaDicts = new Set();
        for (const row of db.selectObjects('SELECT DISTINCT dictionary FROM termMeta')) {
            termMetaDicts.add(this._asString(row.dictionary));
        }
        for (const row of db.selectObjects('SELECT DISTINCT dictionary FROM tagMeta')) {
            tagMetaDicts.add(this._asString(row.dictionary));
        }
        this._dictionariesWithTermMeta = termMetaDicts;
        this._dictionariesWithTagMeta = tagMetaDicts;
    }

    /**
     * @param {string} dictionary
     * @returns {Map<string, import('dictionary-database').Tag>|null}
     */
    _getCachedTagMetaMap(dictionary) {
        const existing = this._tagMetaByDictionaryCache.get(dictionary);
        if (typeof existing !== 'undefined') {
            return existing;
        }
        const stmt = this._getCachedStatement(
            'SELECT name, category, ord as "order", notes, score, dictionary FROM tagMeta WHERE dictionary = $dictionary',
        );
        stmt.reset(true);
        stmt.bind({$dictionary: dictionary});
        /** @type {Map<string, import('dictionary-database').Tag>} */
        const map = new Map();
        while (stmt.step()) {
            const row = /** @type {import('core').SafeAny} */ (stmt.get({}));
            const tag = this._deserializeTagRow(row);
            if (!map.has(tag.name)) {
                map.set(tag.name, tag);
            }
            if (map.size > 4096) {
                stmt.reset(true);
                return null;
            }
        }
        this._tagMetaByDictionaryCache.set(dictionary, map);
        return map;
    }

    /**
     * @param {Iterable<string>} values
     * @param {string} prefix
     * @returns {{clause: string, bind: Record<string, string>}}
     */
    _buildTextInClause(values, prefix) {
        /** @type {string[]} */
        const placeholders = [];
        /** @type {Record<string, string>} */
        const bind = {};
        let index = 0;
        for (const value of values) {
            const key = `${prefix}${index++}`;
            placeholders.push(`$${key}`);
            bind[`$${key}`] = value;
        }
        return {
            clause: placeholders.length > 0 ? placeholders.join(', ') : "''",
            bind,
        };
    }

    /**
     * @template T
     * @param {T[]} values
     * @param {number} chunkSize
     * @returns {T[][]}
     */
    _chunkValues(values, chunkSize) {
        /** @type {T[][]} */
        const chunks = [];
        if (chunkSize <= 0) {
            return chunks;
        }
        for (let i = 0; i < values.length; i += chunkSize) {
            chunks.push(values.slice(i, i + chunkSize));
        }
        return chunks;
    }

    /**
     * @param {string[]} dictionaryNames
     * @returns {string}
     */
    _getDictionaryCacheKey(dictionaryNames) {
        return JSON.stringify(dictionaryNames.length <= 1 ? dictionaryNames : [...dictionaryNames].sort());
    }

    /** */
    _clearDirectTermIndexCaches() {
        this._directTermIndexByDictionary.clear();
        this._directTermIndexLoadPromiseByDictionary.clear();
        this._directTermIndexLoadedDictionaryNames.clear();
        this._termIndexSortedKeysByLookup = new WeakMap();
        this._termRowCache.clear();
        this._termExactMatchCache.clear();
        ++this._directTermIndexGeneration;
    }

    /**
     * Keep negative results, decoded rows and index readiness coherent. Health
     * transitions retire only the affected index; structural mutations fence all.
     * @param {string|null} [dictionaryName=null]
     */
    _invalidateTermLookupCaches(dictionaryName = null) {
        this._termExactPresenceCache.clear();
        this._termPrefixNegativeCache.clear();
        if (dictionaryName === null) {
            this._clearDirectTermIndexCaches();
        } else {
            this._directTermIndexLoadedDictionaryNames.delete(dictionaryName);
            this._directTermIndexByDictionary.delete(dictionaryName);
            this._termExactMatchCache.clear();
            this._termRowCache.clear();
        }
    }

    /**
     * @param {unknown} summary
     * @param {string} fallbackTitle
     * @returns {string}
     */
    _getSummaryTermRecordStorageName(summary, fallbackTitle) {
        if (typeof summary === 'object' && summary !== null && !Array.isArray(summary)) {
            const value = /** @type {unknown} */ (Reflect.get(summary, 'termRecordStorageName'));
            if (typeof value === 'string' && value.length > 0) {
                return value;
            }
        }
        return fallbackTitle;
    }

    /**
     * @param {string} dictionaryName
     * @param {string} storageName
     * @param {string} [generationId]
     * @throws {Error} If a physical storage name is already owned by another dictionary.
     */
    _registerTermRecordStorageName(dictionaryName, storageName, generationId = storageName) {
        // UI input normalization must not rewrite logical or physical storage identity.
        const logicalName = `${dictionaryName}`;
        const physicalName = `${storageName}`;
        if (logicalName.length === 0 || physicalName.length === 0) { return; }
        const previousLogicalName = this._dictionaryNameByTermRecordStorage.get(physicalName);
        if (typeof previousLogicalName !== 'undefined' && previousLogicalName !== logicalName) {
            throw new Error(`Term-record storage name collision: ${physicalName}`);
        }
        const previousStorageName = this._termRecordStorageNameByDictionary.get(logicalName);
        if (typeof previousStorageName !== 'undefined' && previousStorageName !== physicalName) {
            this._dictionaryNameByTermRecordStorage.delete(previousStorageName);
            this._termRecordGenerationByStorage.delete(previousStorageName);
        }
        this._termRecordStorageNameByDictionary.set(logicalName, physicalName);
        this._dictionaryNameByTermRecordStorage.set(physicalName, logicalName);
        this._termRecordGenerationByStorage.set(physicalName, generationId);
    }

    /**
     * @param {string} dictionaryName
     */
    _unregisterTermRecordStorageName(dictionaryName) {
        const storageName = this._termRecordStorageNameByDictionary.get(dictionaryName);
        this._termRecordStorageNameByDictionary.delete(dictionaryName);
        this._generationMediaByDictionary.delete(dictionaryName);
        if (typeof storageName !== 'undefined' && this._dictionaryNameByTermRecordStorage.get(storageName) === dictionaryName) {
            this._dictionaryNameByTermRecordStorage.delete(storageName);
            this._termRecordGenerationByStorage.delete(storageName);
        }
    }

    /** */
    _refreshTermRecordStorageNameMappings() {
        const db = this._requireDb();
        const rows = db.selectObjects('SELECT title, summaryJson FROM dictionaries ORDER BY id ASC');
        this._termRecordStorageNameByDictionary.clear();
        this._dictionaryNameByTermRecordStorage.clear();
        this._termRecordGenerationByStorage.clear();
        this._generationMediaByDictionary.clear();
        for (const row of rows) {
            const title = this._asString(row.title);
            if (title.length === 0) { continue; }
            const summary = this._safeParseJson(this._asString(row.summaryJson), null);
            // Incomplete replacements cannot claim the recovery generation's
            // immutable storage before startup has reconciled their metadata.
            if (typeof summary !== 'object' || summary === null || Array.isArray(summary) || Reflect.get(summary, 'importSuccess') === false) {
                continue;
            }
            this._registerTermRecordStorageName(
                title,
                this._getSummaryTermRecordStorageName(summary, title),
                this._getSummaryStorageGenerationId(summary, title),
            );
            this._setGenerationMediaDescriptor(title, Reflect.get(summary, 'generationMedia'));
        }
    }

    /**
     * @param {string} title
     * @param {unknown} descriptor
     */
    _setGenerationMediaDescriptor(title, descriptor) {
        if (isGenerationMediaDescriptor(descriptor)) {
            this._generationMediaByDictionary.set(title, {...descriptor});
        } else {
            this._generationMediaByDictionary.delete(title);
        }
    }

    /**
     * @param {string} dictionaryName
     * @returns {string}
     */
    _getTermRecordStorageName(dictionaryName) {
        return this._termRecordStorageNameByDictionary.get(dictionaryName) ?? dictionaryName;
    }

    /**
     * @param {string} storageName
     * @returns {string}
     */
    _getDictionaryNameForTermRecordStorage(storageName) {
        return this._dictionaryNameByTermRecordStorage.get(storageName) ?? storageName;
    }

    /**
     * Check after acquiring the SQLite write transaction. A picker, download
     * or worker wait may outlive the generation the user actually selected.
     * @param {string} title
     * @param {Record<string, unknown>|undefined} row
     * @param {string} expectedGenerationId
     * @throws {Error} If the selected installation is no longer current.
     */
    _assertDictionaryGeneration(title, row, expectedGenerationId) {
        const summary = row ? this._safeParseJson(this._asString(row.summaryJson), null) : null;
        if (!summary || this._getSummaryStorageGenerationId(summary, title) !== expectedGenerationId) {
            throw new Error('The selected dictionary has changed. Please select it again.');
        }
    }

    /**
     * Older installed summaries retain their exact physical identity until their
     * next import receives a unique publication ID; no record-format migration.
     * @param {unknown} summary
     * @param {string} title
     * @returns {string}
     */
    _getSummaryStorageGenerationId(summary, title) {
        if (typeof summary === 'object' && summary !== null && !Array.isArray(summary)) {
            const value = /** @type {unknown} */ (Reflect.get(summary, 'storageGenerationId'));
            if (typeof value === 'string' && value.length > 0) { return value; }
        }
        return this._getSummaryTermRecordStorageName(summary, title);
    }

    /**
     * @param {string} dictionaryCacheKey
     * @param {string} term
     * @returns {string}
     */
    _createTermExactPresenceCacheKey(dictionaryCacheKey, term) {
        return this._createDictionaryQueryKey(dictionaryCacheKey, term);
    }

    /**
     * Length framing preserves field boundaries without reserving characters.
     * The dictionary argument can also be an encoded dictionary-set identity.
     * @param {string} dictionary
     * @param {string} query
     * @returns {string}
     */
    _createDictionaryQueryKey(dictionary, query) {
        return `${dictionary.length}:${dictionary}${query}`;
    }

    /**
     * Positive postings preserve dictionary traversal order, which can affect
     * stable result ordering even though negative presence does not.
     * @param {string[]} dictionaryNames
     * @param {string} term
     * @returns {string}
     */
    _createTermExactMatchCacheKey(dictionaryNames, term) {
        return JSON.stringify([dictionaryNames, term]);
    }

    /**
     * @param {string} dictionaryName
     * @returns {{expression: Map<string, number[]>, reading: Map<string, number[]>, expressionReverse: Map<string, number[]>, readingReverse: Map<string, number[]>, sequence: Map<number, number[]>}}
     */
    _ensureDirectTermIndex(dictionaryName) {
        const existing = this._directTermIndexByDictionary.get(dictionaryName);
        if (typeof existing !== 'undefined') {
            return existing;
        }
        const index = this._termRecordStore.getDictionaryIndex(this._getTermRecordStorageName(dictionaryName));
        this._directTermIndexByDictionary.set(dictionaryName, index);
        return index;
    }

    /**
     * @param {string} dictionaryName
     * @param {string} query
     * @param {'expression'|'reading'} field
     * @returns {number[]}
     */
    _findDirectTermIds(dictionaryName, query, field) {
        const directFind = Reflect.get(this._termRecordStore, 'findTermIds');
        if (typeof directFind === 'function') {
            return directFind.call(this._termRecordStore, this._getTermRecordStorageName(dictionaryName), query, field);
        }
        return this._ensureDirectTermIndex(dictionaryName)[field].get(query) ?? [];
    }

    /**
     * @param {string} dictionaryName
     * @param {string} query
     * @returns {{expression: number[], reading: number[]}}
     */
    _findDirectTermIdMatches(dictionaryName, query) {
        const directFind = Reflect.get(this._termRecordStore, 'findTermIdMatches');
        if (typeof directFind === 'function') {
            return directFind.call(this._termRecordStore, this._getTermRecordStorageName(dictionaryName), query);
        }
        const index = this._ensureDirectTermIndex(dictionaryName);
        return {
            expression: index.expression.get(query) ?? [],
            reading: index.reading.get(query) ?? [],
        };
    }

    /**
     * @param {string} dictionaryName
     * @param {string} query
     * @param {'expression'|'reading'} field
     * @param {boolean} reverse
     * @returns {Array<{id: number, exact: boolean}>}
     */
    _findDirectTermPrefixIdMatches(dictionaryName, query, field, reverse) {
        const directFind = Reflect.get(this._termRecordStore, 'findTermPrefixIdMatches');
        if (typeof directFind === 'function') {
            return directFind.call(this._termRecordStore, this._getTermRecordStorageName(dictionaryName), query, field, reverse);
        }
        const index = this._ensureDirectTermIndex(dictionaryName);
        if (reverse) {
            this._termRecordStore.ensureDictionaryReverseIndex(this._getTermRecordStorageName(dictionaryName), index);
        }
        const lookup = reverse ?
            (field === 'expression' ? index.expressionReverse : index.readingReverse) :
            index[field];
        const lookupQuery = reverse ? stringReverse(query) : query;
        const result = [];
        for (const [value, ids] of this._findTermIndexPrefixMatches(lookup, lookupQuery)) {
            for (const id of ids) {
                result.push({id, exact: value === lookupQuery});
            }
        }
        return result;
    }

    /**
     * @param {string} dictionaryName
     * @param {number} sequence
     * @returns {number[]}
     */
    _findDirectTermIdsBySequence(dictionaryName, sequence) {
        const directFind = Reflect.get(this._termRecordStore, 'findTermIdsBySequence');
        if (typeof directFind === 'function') {
            return directFind.call(this._termRecordStore, this._getTermRecordStorageName(dictionaryName), sequence);
        }
        return this._ensureDirectTermIndex(dictionaryName).sequence.get(sequence) ?? [];
    }

    /**
     * @param {string} dictionaryName
     * @param {number} limit
     * @returns {number[]}
     */
    _getDirectDictionarySampleIds(dictionaryName, limit) {
        const getSampleIds = Reflect.get(this._termRecordStore, 'getDictionarySampleIds');
        if (typeof getSampleIds === 'function') {
            return getSampleIds.call(this._termRecordStore, this._getTermRecordStorageName(dictionaryName), limit);
        }
        const ids = [];
        for (const valueIds of this._ensureDirectTermIndex(dictionaryName).expression.values()) {
            for (const id of valueIds) {
                ids.push(id);
                if (ids.length >= limit) { return ids; }
            }
        }
        return ids;
    }

    /**
     * @param {string} dictionaryName
     * @returns {number}
     */
    _getDirectDictionaryRecordCount(dictionaryName) {
        const getRecordCount = Reflect.get(this._termRecordStore, 'getDictionaryRecordCount');
        if (typeof getRecordCount === 'function') {
            return getRecordCount.call(this._termRecordStore, this._getTermRecordStorageName(dictionaryName));
        }
        let count = 0;
        for (const ids of this._ensureDirectTermIndex(dictionaryName).expression.values()) {
            count += ids.length;
        }
        return count;
    }

    /**
     * @param {Iterable<string>} dictionaryNames
     * @returns {string[]}
     */
    _getUniqueDictionaryNames(dictionaryNames) {
        if (dictionaryNames instanceof Set) {
            return [...dictionaryNames].filter((value) => value.length > 0);
        }
        const names = [];
        const seen = new Set();
        for (const value of dictionaryNames) {
            if (value.length > 0 && !seen.has(value)) {
                seen.add(value);
                names.push(value);
            }
        }
        return names;
    }

    /**
     * Returns dictionaries whose committed summary explicitly records zero term
     * rows. Missing or legacy counts remain unknown and retain the shard-loading
     * fallback so real record loss still fails closed.
     * @param {Iterable<string>} dictionaryNames
     * @returns {Set<string>}
     */
    _getKnownZeroTermDictionaries(dictionaryNames) {
        const requested = new Set(dictionaryNames);
        if (requested.size === 0) { return new Set(); }
        const db = this._db;
        if (db === null || typeof db.selectObjects !== 'function') { return new Set(); }
        const rows = db.selectObjects('SELECT title, summaryJson FROM dictionaries');
        const result = new Set();
        for (const row of rows) {
            const title = this._asString(row.title);
            if (!requested.has(title)) { continue; }
            const summary = this._safeParseJson(this._asString(row.summaryJson), null);
            const termCount = this._asNumber(summary?.counts?.terms?.total, -1);
            if (Number.isSafeInteger(termCount) && termCount === 0) {
                result.add(title);
            }
        }
        return result;
    }

    /**
     * Snapshot availability for this response, not ambient last-lookup state.
     * Healthy dictionaries are omitted so ordinary misses stay small.
     * @param {Iterable<string>} dictionaryNames
     * @returns {import('dictionary-database').DictionaryAvailability[]}
     */
    getDictionaryAvailability(dictionaryNames) {
        const result = /** @type {import('dictionary-database').DictionaryAvailability[]} */ ([]);
        for (const dictionary of this._getUniqueDictionaryNames(dictionaryNames)) {
            const storageName = this._getTermRecordStorageName(dictionary);
            const {status, reason} = this._termRecordStore.getDictionaryHealth(storageName);
            if (status === 'available') { continue; }
            result.push({dictionary, generationId: this._termRecordGenerationByStorage.get(storageName) ?? storageName, status, reason});
        }
        return result;
    }

    /**
     * @param {Iterable<string>} dictionaryNames
     * @returns {Promise<void>}
     */
    async _ensureDirectTermIndexesLoaded(dictionaryNames) {
        const names = this._getUniqueDictionaryNames(dictionaryNames);
        /** @type {Promise<void>[]} */
        const promises = [];
        /** @type {string[]} */
        const unresolvedNames = [];
        for (const dictionaryName of names) {
            if (
                this._directTermIndexLoadedDictionaryNames.has(dictionaryName) ||
                this._directTermIndexByDictionary.has(dictionaryName)
            ) {
                continue;
            }
            const existing = this._directTermIndexLoadPromiseByDictionary.get(dictionaryName);
            if (typeof existing !== 'undefined') {
                promises.push(existing);
                continue;
            }
            unresolvedNames.push(dictionaryName);
        }
        const knownZeroTermDictionaries = this._getKnownZeroTermDictionaries(unresolvedNames);
        /** @type {string[]} */
        const namesToLoad = [];
        for (const dictionaryName of unresolvedNames) {
            if (knownZeroTermDictionaries.has(dictionaryName)) {
                // Frequency/tag/media-only dictionaries legitimately have no
                // term-record shard. Treat that known-empty state as loaded so
                // lookup preparation does not misclassify it as record loss.
                this._directTermIndexLoadedDictionaryNames.add(dictionaryName);
            } else {
                namesToLoad.push(dictionaryName);
            }
        }
        if (namesToLoad.length > 0) {
            const generation = this._directTermIndexGeneration;
            const promise = (async () => {
                const storageNamesToLoad = namesToLoad.map((name) => this._getTermRecordStorageName(name));
                await this._termRecordStore.ensureDictionariesLoaded(storageNamesToLoad, {repairMode: 'background'});
                if (generation !== this._directTermIndexGeneration) {
                    return;
                }
                const isDictionaryAvailable = Reflect.get(this._termRecordStore, 'isDictionaryAvailable');
                const availableNames = typeof isDictionaryAvailable === 'function' ?
                    namesToLoad.filter((dictionaryName) => isDictionaryAvailable.call(
                        this._termRecordStore,
                        this._getTermRecordStorageName(dictionaryName),
                    )) :
                    namesToLoad;
                const hasPersistentTermLookupIndex = Reflect.get(this._termRecordStore, 'hasPersistentTermLookupIndex');
                const fallbackNames = typeof hasPersistentTermLookupIndex === 'function' ?
                    availableNames.filter(
                        (dictionaryName) => !hasPersistentTermLookupIndex.call(
                            this._termRecordStore,
                            this._getTermRecordStorageName(dictionaryName),
                        ),
                    ) :
                    availableNames;
                const ensureDictionaryIndexes = /** @type {unknown} */ (Reflect.get(this._termRecordStore, 'ensureDictionaryIndexes'));
                if (typeof ensureDictionaryIndexes === 'function' && fallbackNames.length > 0) {
                    /** @type {(dictionaryNames: Iterable<string>) => void} */ (ensureDictionaryIndexes).call(
                        this._termRecordStore,
                        fallbackNames.map((name) => this._getTermRecordStorageName(name)),
                    );
                }
                for (const dictionaryName of fallbackNames) {
                    this._ensureDirectTermIndex(dictionaryName);
                }
                for (const dictionaryName of availableNames) {
                    this._directTermIndexLoadedDictionaryNames.add(dictionaryName);
                }
            })();
            for (const dictionaryName of namesToLoad) {
                this._directTermIndexLoadPromiseByDictionary.set(dictionaryName, promise);
            }
            promises.push(promise);
            promise.then(
                () => {
                    for (const dictionaryName of namesToLoad) {
                        if (this._directTermIndexLoadPromiseByDictionary.get(dictionaryName) === promise) {
                            this._directTermIndexLoadPromiseByDictionary.delete(dictionaryName);
                        }
                    }
                },
                () => {
                    for (const dictionaryName of namesToLoad) {
                        if (this._directTermIndexLoadPromiseByDictionary.get(dictionaryName) === promise) {
                            this._directTermIndexLoadPromiseByDictionary.delete(dictionaryName);
                        }
                    }
                },
            );
        }
        if (promises.length > 0) { await joinPromises(promises); }
    }

    /**
     * Warms the storage and direct term indexes needed by the first visible
     * search or hover lookup after startup/import refresh.
     * @param {Iterable<string>} dictionaryNames
     * @returns {Promise<void>}
     */
    async warmTermLookupCaches(dictionaryNames) {
        const names = this._getUniqueDictionaryNames(dictionaryNames);
        if (names.length === 0) { return; }
        await this._termContentStore.ensureLoadedForRead();
        await this._ensureDirectTermIndexesLoaded(names);
        await joinPromises([
            this._warmSharedGlossaryArtifacts(names),
            this._warmLookupProbeTerms(names),
        ]);
        await this._termRecordStore.warmPrefixIndexes(names.map((name) => this._getTermRecordStorageName(name)));
    }

    /**
     * Runs a small exact lookup in the background warm path so the first visible
     * hover/search does not pay every row-content cache miss.
     * @param {string[]} dictionaryNames
     * @returns {Promise<void>}
     */
    async _warmLookupProbeTerms(dictionaryNames) {
        const terms = [
            '日本',
            'する',
            'ある',
            '見る',
            '言う',
            '食べる',
            '猫',
            '吾輩',
            '名前',
            '輩',
            '学',
            '食',
            '見',
            '言',
            '行',
            '水',
        ];
        for (const dictionaryName of dictionaryNames) {
            try {
                const probe = await this.getDictionaryTermProbe(dictionaryName);
                if (probe !== null) {
                    terms.push(probe.expression, probe.reading);
                }
            } catch (_) {
                // Probe warming is best-effort; lookup correctness does not depend on it.
            }
        }
        const uniqueTerms = [...new Set(terms.map((term) => `${term}`).filter((term) => term.length > 0))];
        if (uniqueTerms.length === 0) { return; }
        const startedAt = safePerformance.now();
        try {
            const entries = await this.findTermsBulk(uniqueTerms, new Set(dictionaryNames), 'exact');
            reportDiagnostics('dictionary-lookup-probe-warm-summary', {
                dictionaryNames,
                termCount: uniqueTerms.length,
                matchedEntryCount: entries.length,
                elapsedMs: safePerformance.now() - startedAt,
            });
        } catch (error) {
            reportDiagnostics('dictionary-lookup-probe-warm-error', {
                dictionaryNames,
                termCount: uniqueTerms.length,
                error: `${error}`,
            });
        }
    }

    /**
     * @param {import('dictionary-database').DictionarySet} dictionaries
     * @returns {string[]}
     */
    _getDictionaryNames(dictionaries) {
        if (dictionaries instanceof Map) {
            return [...dictionaries.keys()];
        }
        return [...dictionaries];
    }

    /**
     * @param {string[]} terms
     * @returns {Map<string, number[]>}
     */
    _buildTermIndexMap(terms) {
        /** @type {Map<string, number[]>} */
        const result = new Map();
        for (let i = 0; i < terms.length; ++i) {
            const term = terms[i];
            const list = result.get(term);
            if (typeof list === 'undefined') {
                result.set(term, [i]);
            } else {
                list.push(i);
            }
        }
        return result;
    }

    /**
     * @param {Map<string, number[]>} lookup
     * @returns {string[]}
     */
    _getSortedTermIndexKeys(lookup) {
        const existing = this._termIndexSortedKeysByLookup.get(lookup);
        if (typeof existing !== 'undefined' && existing.size === lookup.size) {
            return existing.keys;
        }
        const keys = [...lookup.keys()].sort();
        this._termIndexSortedKeysByLookup.set(lookup, {size: lookup.size, keys});
        return keys;
    }

    /**
     * @param {string[]} keys
     * @param {string} query
     * @returns {number}
     */
    _findSortedTermIndexLowerBound(keys, query) {
        let low = 0;
        let high = keys.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (keys[mid] < query) {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        return low;
    }

    /**
     * @param {Map<string, number[]>} lookup
     * @param {string} query
     * @yields {[string, number[]]}
     * @returns {IterableIterator<[string, number[]]>}
     */
    *_findTermIndexPrefixMatches(lookup, query) {
        const keys = this._getSortedTermIndexKeys(lookup);
        for (let i = this._findSortedTermIndexLowerBound(keys, query); i < keys.length; ++i) {
            const value = keys[i];
            if (!value.startsWith(query)) { break; }
            const ids = lookup.get(value);
            if (typeof ids !== 'undefined') {
                yield [value, ids];
            }
        }
    }

    /**
     * @param {string[]} termList
     * @param {import('dictionary-database').DictionarySet} dictionaries
     * @param {import('dictionary-database').MatchType} matchType
     * @param {import('dictionary-database').DictionaryAvailability[]} [observedAvailability]
     * @returns {Promise<import('dictionary-database').TermEntry[]>}
     */
    async findTermsBulk(termList, dictionaries, matchType, observedAvailability) {
        // Keep the read-only handle alive while the selected index headers are
        // checked. Hydration takes its own nested session on the same handle.
        let opening = /** @type {Promise<(() => void)|null>|null} */ (null);
        const preferFileSnapshots = (
            typeof this._termContentStore.hasPendingOrReadyFileSnapshots === 'function' &&
            this._termContentStore.hasPendingOrReadyFileSnapshots()
        );
        const startDirectRead = () => {
            if (!preferFileSnapshots && opening === null && this._onlineContentSnapshots === null && !this._onlineContentPublicationRecoveryRequired) {
                opening = this._termContentStore.beginDirectReadSession?.().catch(() => null) ?? null;
            }
        };
        if (matchType === 'exact' && termList.length > 0 && dictionaries.size > 0) {
            if (preferFileSnapshots) {
                void this._termContentStore.ensureLoadedForRead().catch(() => {});
            } else {
                startDirectRead();
            }
        }
        try {
            return await this._findTermsBulk(termList, dictionaries, matchType, observedAvailability, startDirectRead);
        } finally {
            if (opening !== null) { (await opening)?.(); }
        }
    }

    /**
     * @param {string[]} termList
     * @param {import('dictionary-database').DictionarySet} dictionaries
     * @param {import('dictionary-database').MatchType} matchType
     * @param {import('dictionary-database').DictionaryAvailability[]|undefined} observedAvailability
     * @param {() => void} onSelected
     * @returns {Promise<import('dictionary-database').TermEntry[]>}
     */
    async _findTermsBulk(termList, dictionaries, matchType, observedAvailability, onSelected) {
        const generation = this._directTermIndexGeneration;
        this._requireDb();
        if (termList.length === 0 || dictionaries.size === 0) {
            return [];
        }
        /** @type {import('dictionary-database').TermEntry[]} */
        const results = [];
        const requestedDictionaryNames = this._getDictionaryNames(dictionaries);
        const shouldReportDiagnostics = isDevDiagnosticsBuild();
        if (shouldReportDiagnostics) {
            reportDiagnosticsLazy('dictionary-lookup-db-query', () => ({
                stage: 'findTermsBulk-start',
                matchType,
                termCount: termList.length,
                termsSample: termList.slice(0, 12),
                dictionaryNames: requestedDictionaryNames,
            }));
        }
        const routeOwner = matchType === 'exact' ? this._termRecordStore.getExactLookupRouteOwner?.() ?? null : null;
        const routedName = routeOwner === null ?
            void 0 :
            requestedDictionaryNames.find((name) => this._getTermRecordStorageName(name) === routeOwner);
        /** @type {import('./term-record-opfs-store.js').ExactLookupView|null} */
        let view = null;
        if (typeof routedName === 'undefined') {
            await this._ensureDirectTermIndexesLoaded(requestedDictionaryNames);
        } else {
            if (requestedDictionaryNames.length > 1) {
                // Publish the other owners first so the scoped read checks
                // every active dictionary for overlapping record IDs.
                await this._ensureDirectTermIndexesLoaded(requestedDictionaryNames.filter((name) => name !== routedName));
            }
            view = await this._termRecordStore.prepareExactLookupView(this._getTermRecordStorageName(routedName), termList, onSelected);
            if (view === null) { await this._ensureDirectTermIndexesLoaded([routedName]); }
        }
        this._assertTermLookupGeneration(generation);
        if (typeof observedAvailability !== 'undefined') {
            observedAvailability.push(...this.getDictionaryAvailability(requestedDictionaryNames));
        }
        const dictionaryNames = this._getLookupAvailableTermDictionaryNames(requestedDictionaryNames);
        if (dictionaryNames.length === 0) {
            return [];
        }

        /** @type {('expression'|'reading')[]} */
        const columns = ['expression', 'reading'];

        if (matchType === 'exact') {
            /** @type {Map<string, number[]>} */
            const termIndexMap = new Map();
            /** @type {Map<number, {matchSource: import('dictionary-database').MatchSource, itemIndex: number}[]>} */
            const idMatches = new Map();
            const dictionaryCacheKey = this._getDictionaryCacheKey(dictionaryNames);
            /** @type {Map<string, {expressionHits: number, readingHits: number}>|null} */
            const dictionaryExactHitCounts = shouldReportDiagnostics ? new Map() : null;
            /**
             * @param {Iterable<number>} ids
             * @param {import('dictionary-database').MatchSource} matchSource
             * @param {number[]} itemIndexes
             * @param {Set<number>} visitedIds
             * @param {number[]} cacheableIds
             */
            const appendExactMatches = (ids, matchSource, itemIndexes, visitedIds, cacheableIds) => {
                for (const id of ids) {
                    if (id <= 0 || visitedIds.has(id)) { continue; }
                    visitedIds.add(id);
                    if (cacheableIds.length <= TERM_EXACT_MATCH_CACHE_MAX_IDS_PER_TERM) {
                        cacheableIds.push(id);
                    }
                    const matches = idMatches.get(id);
                    const target = typeof matches === 'undefined' ? [] : matches;
                    if (typeof matches === 'undefined') { idMatches.set(id, target); }
                    for (const itemIndex of itemIndexes) {
                        target.push({matchSource, itemIndex});
                    }
                }
            };
            for (let i = 0; i < termList.length; ++i) {
                const term = termList[i];
                const termPresenceKey = this._createTermExactPresenceCacheKey(dictionaryCacheKey, term);
                const cachedPresence = view === null ? this._termExactPresenceCache.get(termPresenceKey) : void 0;
                if (cachedPresence === false) {
                    continue;
                }
                const existingList = termIndexMap.get(term);
                if (typeof existingList === 'undefined') {
                    termIndexMap.set(term, [i]);
                } else {
                    existingList.push(i);
                }
            }
            if (termIndexMap.size === 0) {
                return [];
            }
            for (const term of termIndexMap.keys()) {
                const itemIndexes = /** @type {number[]} */ (termIndexMap.get(term));
                let found = false;
                /** @type {Set<number>} */
                const visitedExpressionIds = new Set();
                /** @type {Set<number>} */
                const visitedReadingIds = new Set();
                /** @type {number[]} */
                const cacheableExpressionIds = [];
                /** @type {number[]} */
                const cacheableReadingIds = [];
                const termPresenceKey = this._createTermExactPresenceCacheKey(dictionaryCacheKey, term);
                const termMatchKey = this._createTermExactMatchCacheKey(dictionaryNames, term);
                const cachedMatches = shouldReportDiagnostics || view !== null ? void 0 : this._termExactMatchCache.get(termMatchKey);
                if (typeof cachedMatches !== 'undefined') {
                    found = cachedMatches.expression.length > 0 || cachedMatches.reading.length > 0;
                    appendExactMatches(cachedMatches.expression, 'term', itemIndexes, visitedExpressionIds, cacheableExpressionIds);
                    appendExactMatches(cachedMatches.reading, 'reading', itemIndexes, visitedReadingIds, cacheableReadingIds);
                } else {
                    const directFindForDictionaries = Reflect.get(this._termRecordStore, 'findTermIdMatchesForDictionaries');
                    const dictionaryMatches = view !== null ?
                        this._termRecordStore.findTermIdMatchesForDictionaries(
                            dictionaryNames.map((name) => this._getTermRecordStorageName(name)),
                            term,
                            view,
                        ) :
                        (typeof directFindForDictionaries === 'function' ?
                        /** @type {(dictionaryNames: string[], query: string) => Array<{expression: number[], reading: number[]}>} */ (
                                directFindForDictionaries
                            ).call(
                                this._termRecordStore,
                                dictionaryNames.map((name) => this._getTermRecordStorageName(name)),
                                term,
                            ) :
                        dictionaryNames.map(
                            (dictionaryName) => this._findDirectTermIdMatches(dictionaryName, term),
                        ));
                    for (let dictionaryIndex = 0; dictionaryIndex < dictionaryNames.length; ++dictionaryIndex) {
                        const dictionaryName = dictionaryNames[dictionaryIndex];
                        const expressionIds = dictionaryMatches[dictionaryIndex].expression;
                        if (expressionIds.length > 0 && dictionaryExactHitCounts !== null) {
                            const hitCounts = dictionaryExactHitCounts.get(dictionaryName) || {expressionHits: 0, readingHits: 0};
                            hitCounts.expressionHits += expressionIds.length;
                            dictionaryExactHitCounts.set(dictionaryName, hitCounts);
                        }
                        if (expressionIds.length > 0) { found = true; }
                        appendExactMatches(expressionIds, 'term', itemIndexes, visitedExpressionIds, cacheableExpressionIds);
                    }
                    for (let dictionaryIndex = 0; dictionaryIndex < dictionaryNames.length; ++dictionaryIndex) {
                        const dictionaryName = dictionaryNames[dictionaryIndex];
                        const readingIds = dictionaryMatches[dictionaryIndex].reading;
                        if (readingIds.length > 0 && dictionaryExactHitCounts !== null) {
                            const hitCounts = dictionaryExactHitCounts.get(dictionaryName) || {expressionHits: 0, readingHits: 0};
                            hitCounts.readingHits += readingIds.length;
                            dictionaryExactHitCounts.set(dictionaryName, hitCounts);
                        }
                        if (readingIds.length > 0) { found = true; }
                        appendExactMatches(readingIds, 'reading', itemIndexes, visitedReadingIds, cacheableReadingIds);
                    }
                    if (
                        view === null && found &&
                        cacheableExpressionIds.length + cacheableReadingIds.length <= TERM_EXACT_MATCH_CACHE_MAX_IDS_PER_TERM
                    ) {
                        this._termExactMatchCache.set(termMatchKey, {
                            expression: cacheableExpressionIds,
                            reading: cacheableReadingIds,
                        });
                    }
                }
                if (view === null) { this._setTermExactPresenceCached(termPresenceKey, found); }
            }

            if (idMatches.size === 0) {
                this._assertTermLookupAvailability(generation, dictionaryNames, view);
                if (shouldReportDiagnostics) {
                    reportDiagnosticsLazy('dictionary-lookup-db-query', () => ({
                        stage: 'findTermsBulk-exact',
                        termCount: termList.length,
                        termsSample: termList.slice(0, 12),
                        dictionaryNames,
                        matchedRowCount: 0,
                        dictionaryHitCounts: dictionaryNames.map((dictionaryName) => {
                            const hitCounts = dictionaryExactHitCounts?.get(dictionaryName) || {expressionHits: 0, readingHits: 0};
                            return {dictionary: dictionaryName, ...hitCounts};
                        }),
                    }));
                }
                return [];
            }

            const rowsById = await this._fetchTermRowsByIds(idMatches.keys(), view);
            this._assertTermLookupAvailability(generation, dictionaryNames, view);
            if (shouldReportDiagnostics) {
                reportDiagnosticsLazy('dictionary-lookup-db-query', () => ({
                    stage: 'findTermsBulk-exact',
                    termCount: termList.length,
                    termsSample: termList.slice(0, 12),
                    dictionaryNames,
                    matchedIdCount: idMatches.size,
                    matchedRowCount: rowsById.size,
                    dictionaryHitCounts: dictionaryNames.map((dictionaryName) => {
                        const hitCounts = dictionaryExactHitCounts?.get(dictionaryName) || {expressionHits: 0, readingHits: 0};
                        return {dictionary: dictionaryName, ...hitCounts};
                    }),
                }));
            }
            for (const [id, matches] of idMatches) {
                const row = rowsById.get(id);
                if (typeof row === 'undefined') { continue; }
                for (const {matchSource, itemIndex} of matches) {
                    results.push(this._createTerm(matchSource, 'exact', row, itemIndex));
                }
            }
            return results;
        }

        /** @type {Map<number, Array<{matchSource: import('dictionary-database').MatchSource, matchType: import('dictionary-database').MatchType, itemIndex: number}>>} */
        const idMatches = new Map();
        /** @type {Map<string, {term: string, query: string, itemIndexes: number[]}>} */
        const uniqueQueryMap = new Map();
        for (let itemIndex = 0; itemIndex < termList.length; ++itemIndex) {
            const term = termList[itemIndex];
            const query = matchType === 'suffix' ? stringReverse(term) : term;
            if (query.length === 0) { continue; }
            const existingQuery = uniqueQueryMap.get(query);
            if (typeof existingQuery === 'undefined') {
                uniqueQueryMap.set(query, {term, query, itemIndexes: [itemIndex]});
            } else {
                existingQuery.itemIndexes.push(itemIndex);
            }
        }
        const dictionaryCacheKey = this._getDictionaryCacheKey(dictionaryNames);
        const negativeCachePrefix = `${matchType}:${dictionaryCacheKey.length}:${dictionaryCacheKey}`;
        const queriesToCheck = [...uniqueQueryMap.values()].filter(({query}) => !this._termPrefixNegativeCache.has(`${negativeCachePrefix}${query}`));
        /** @type {Set<string>} */
        const foundQueries = new Set();
        const directFindForDictionaries = Reflect.get(this._termRecordStore, 'findTermPrefixIdMatchesForDictionaries');
        for (const queryData of queriesToCheck) {
            // Deduplicate postings within one query, not its associations with other queries.
            const visited = new Set();
            const directQuery = matchType === 'suffix' ? queryData.term : queryData.query;
            const matchesByDictionary = typeof directFindForDictionaries === 'function' ?
                /** @type {(dictionaryNames: string[], query: string, reverse: boolean) => Array<{expression: Array<{id: number, exact: boolean}>, reading: Array<{id: number, exact: boolean}>}>} */ (
                    directFindForDictionaries
                ).call(
                    this._termRecordStore,
                    dictionaryNames.map((name) => this._getTermRecordStorageName(name)),
                    directQuery,
                    matchType === 'suffix',
                ) :
                dictionaryNames.map((dictionaryName) => ({
                    expression: this._findDirectTermPrefixIdMatches(dictionaryName, directQuery, 'expression', matchType === 'suffix'),
                    reading: this._findDirectTermPrefixIdMatches(dictionaryName, directQuery, 'reading', matchType === 'suffix'),
                }));
            for (let indexIndex = 0; indexIndex < columns.length; ++indexIndex) {
                const column = columns[indexIndex];
                for (let dictionaryIndex = 0; dictionaryIndex < dictionaryNames.length; ++dictionaryIndex) {
                    for (const {id, exact} of matchesByDictionary[dictionaryIndex][column]) {
                        foundQueries.add(queryData.query);
                        if (id <= 0 || visited.has(id)) { continue; }
                        visited.add(id);
                        const matchSource = (indexIndex === 0) ? 'term' : 'reading';
                        const matchType2 = exact ? 'exact' : matchType;
                        let matches = idMatches.get(id);
                        if (typeof matches === 'undefined') {
                            matches = [];
                            idMatches.set(id, matches);
                        }
                        for (const itemIndex of queryData.itemIndexes) {
                            matches.push({matchSource, matchType: matchType2, itemIndex});
                        }
                    }
                }
            }
        }
        for (const {query} of queriesToCheck) {
            const key = `${negativeCachePrefix}${query}`;
            if (foundQueries.has(query)) {
                this._termPrefixNegativeCache.delete(key);
            } else {
                this._termPrefixNegativeCache.set(key, true);
            }
        }
        if (this._termPrefixNegativeCache.size > 50000) {
            this._termPrefixNegativeCache.clear();
        }

        /** @type {Map<number, import('dictionary-database').DatabaseTermEntryWithId>} */
        const rowsById = idMatches.size > 0 ?
            await this._fetchTermRowsByIds(idMatches.keys()) :
            new Map();
        this._assertTermLookupAvailability(generation, dictionaryNames);
        if (shouldReportDiagnostics) {
            reportDiagnosticsLazy('dictionary-lookup-db-query', () => ({
                stage: 'findTermsBulk-prefix',
                matchType,
                termCount: termList.length,
                termsSample: termList.slice(0, 12),
                dictionaryNames,
                matchedIdCount: idMatches.size,
                matchedRowCount: rowsById.size,
            }));
        }
        for (const [id, matches] of idMatches) {
            const row = rowsById.get(id);
            if (typeof row === 'undefined') { continue; }
            for (const {matchSource, matchType: matchType2, itemIndex} of matches) {
                results.push(this._createTerm(matchSource, matchType2, row, itemIndex));
            }
        }
        if (results.length === 0 && shouldReportDiagnostics) {
            reportDiagnosticsLazy('dictionary-lookup-db-query', () => ({
                stage: 'findTermsBulk-prefix-zero-result',
                matchType,
                termCount: termList.length,
                termsSample: termList.slice(0, 12),
                dictionaryNames,
                matchedIdCount: idMatches.size,
                matchedRowCount: rowsById.size,
            }));
        }
        return results;
    }

    /**
     * @returns {import('./dictionary-glossary-search-index.js').GlossarySearchIndexHost}
     */
    _createGlossarySearchIndexHost() {
        return {
            getGeneration: () => this._directTermIndexGeneration,
            getDb: () => this._db,
            requireDb: () => this._requireDb(),
            buildPromises: this._glossarySearchBuildPromiseByDictionary,
            ensureDirectTermIndexesLoaded: (dictionaryNames) => this._ensureDirectTermIndexesLoaded(dictionaryNames),
            assertTermLookupGeneration: (generation, dictionaryNames) => this._assertTermLookupGeneration(generation, dictionaryNames),
            assertTermLookupAvailability: (generation, dictionaryNames) => this._assertTermLookupAvailability(generation, dictionaryNames),
            getTermRecordStorageName: (dictionaryName) => this._getTermRecordStorageName(dictionaryName),
            getDictionaryRecordCount: (storageName) => this._termRecordStore.getDictionaryRecordCount(storageName),
            getDictionaryIdBatch: (storageName, start, count) => this._termRecordStore.getDictionaryIdBatch(storageName, start, count),
            fetchTermRowsByIds: (ids) => this._fetchTermRowsByIds(ids),
            getCachedStatement: (sql) => this._getCachedStatement(sql),
            quarantineBulkImportConnection: (errors) => this._quarantineBulkImportConnection(errors),
            getDictionaryNames: (dictionaries) => this._getDictionaryNames(dictionaries),
            getUnquarantinedTermDictionaryNames: (dictionaryNames) => this._getUnquarantinedTermDictionaryNames(dictionaryNames),
            buildTextInClause: (values, prefix) => this._buildTextInClause(values, prefix),
            createTerm: (matchSource, matchType, row, index) => this._createTerm(matchSource, matchType, row, index),
            ensureGlossarySearchIndexForDictionary: (dictionaryName, onProgress, isCancelled) => this._ensureGlossarySearchIndexForDictionary(dictionaryName, onProgress, isCancelled),
            ensureGlossarySearchIndex: (dictionaries, onProgress, isCancelled) => this.ensureGlossarySearchIndex(dictionaries, onProgress, isCancelled),
            invalidateGlossarySearchIndex: (dictionaryName) => this._invalidateGlossarySearchIndex(dictionaryName),
            asNumber: (value, fallback) => this._asNumber(value, fallback),
        };
    }

    /**
     * @param {string} dictionaryName
     */
    _invalidateGlossarySearchIndex(dictionaryName) {
        if (dictionaryName.length === 0 || this._db === null) { return; }
        if (this._bulkImportTransactionOpen && this._glossarySearchIndexInvalidatedDuringBulkImport.has(dictionaryName)) {
            return;
        }
        invalidateGlossarySearchIndexImpl(this._createGlossarySearchIndexHost(), dictionaryName);
        if (this._bulkImportTransactionOpen) {
            this._glossarySearchIndexInvalidatedDuringBulkImport.add(dictionaryName);
        }
    }

    /**
     * @param {string} dictionaryName
     * @param {(progress: {dictionary: string, processed: number, total: number}) => void} [onProgress]
     * @param {() => boolean} [isCancelled]
     * @returns {Promise<void>}
     */
    async _ensureGlossarySearchIndexForDictionary(dictionaryName, onProgress = () => {}, isCancelled = () => false) {
        await ensureGlossarySearchIndexForDictionaryImpl(this._createGlossarySearchIndexHost(), dictionaryName, onProgress, isCancelled);
    }

    /**
     * @param {import('dictionary-database').DictionarySet} dictionaries
     * @param {(progress: {dictionary: string, processed: number, total: number}) => void} [onProgress]
     * @param {() => boolean} [isCancelled]
     * @returns {Promise<void>}
     */
    async ensureGlossarySearchIndex(dictionaries, onProgress = () => {}, isCancelled = () => false) {
        await ensureGlossarySearchIndexImpl(this._createGlossarySearchIndexHost(), dictionaries, onProgress, isCancelled);
    }

    /**
     * Finds term rows by English/Latin glossary text. All persisted postings are
     * verified against the real glossary before publication.
     * @param {string} text
     * @param {import('dictionary-database').DictionarySet} dictionaries
     * @param {number} [limit=GLOSSARY_SEARCH_RESULT_LIMIT]
     * @param {(progress: {dictionary: string, processed: number, total: number}) => void} [onProgress]
     * @param {() => boolean} [isCancelled]
     * @returns {Promise<import('dictionary-database').TermEntry[]>}
     */
    async findTermsByGlossary(text, dictionaries, limit = GLOSSARY_SEARCH_RESULT_LIMIT, onProgress = () => {}, isCancelled = () => false) {
        return await findTermsByGlossaryImpl(this._createGlossarySearchIndexHost(), text, dictionaries, limit, onProgress, isCancelled);
    }

    /**
     * @param {import('dictionary-database').TermExactRequest[]} termList
     * @param {import('dictionary-database').DictionarySet} dictionaries
     * @param {import('dictionary-database').DictionaryAvailability[]} [observedAvailability]
     * @returns {Promise<import('dictionary-database').TermEntry[]>}
     */
    async findTermsExactBulk(termList, dictionaries, observedAvailability) {
        const generation = this._directTermIndexGeneration;
        this._requireDb();
        if (termList.length === 0 || dictionaries.size === 0) {
            return [];
        }
        /** @type {import('dictionary-database').TermEntry[]} */
        const results = [];
        const dictionaryNames = this._getDictionaryNames(dictionaries);
        await this._ensureDirectTermIndexesLoaded(dictionaryNames);
        this._assertTermLookupGeneration(generation);
        if (typeof observedAvailability !== 'undefined') {
            observedAvailability.push(...this.getDictionaryAvailability(dictionaryNames));
        }
        // Existing quarantine is reported in availability; only dictionaries
        // selected for this read must remain usable through its completion.
        const lookupDictionaryNames = this._getLookupAvailableTermDictionaryNames(dictionaryNames);
        /** @type {Map<string, {reading: string, itemIndex: number}[]>} */
        const requestsByTerm = new Map();
        for (let itemIndex = 0; itemIndex < termList.length; ++itemIndex) {
            const item = termList[itemIndex];
            const requests = requestsByTerm.get(item.term);
            if (typeof requests === 'undefined') {
                requestsByTerm.set(item.term, [{reading: item.reading, itemIndex}]);
            } else {
                requests.push({reading: item.reading, itemIndex});
            }
        }
        /** @type {Map<number, {reading: string, itemIndex: number}[]>} */
        const idMatches = new Map();
        const findPairs = Reflect.get(this._termRecordStore, 'findTermPairCandidates');
        for (const [term, requests] of requestsByTerm) {
            const usePairs = typeof findPairs === 'function' && requests.every(({reading}) => reading !== term);
            for (const dictionaryName of lookupDictionaryNames) {
                const pairCandidates = usePairs ?
                    /** @type {Map<string, number[]>} */ (findPairs.call(this._termRecordStore, this._getTermRecordStorageName(dictionaryName), term, requests)) :
                    null;
                if (pairCandidates !== null && pairCandidates.size === 0) { continue; }
                const expressionIds = pairCandidates === null ? this._findDirectTermIds(dictionaryName, term, 'expression') : null;
                if (expressionIds !== null && expressionIds.length === 0) { continue; }
                for (const request of requests) {
                    /** @type {Set<number>|null} */
                    let readingIdSet = null;
                    const candidates = pairCandidates === null ? expressionIds : pairCandidates.get(request.reading);
                    if (candidates === null || typeof candidates === 'undefined') { continue; }
                    if (expressionIds !== null && request.reading !== term) {
                        const readingIds = this._findDirectTermIds(dictionaryName, request.reading, 'reading');
                        if (readingIds.length === 0) { continue; }
                        readingIdSet = new Set(readingIds);
                    }
                    for (const id of candidates) {
                        if (id <= 0 || (readingIdSet !== null && !readingIdSet.has(id))) { continue; }
                        const existingRequests = idMatches.get(id);
                        if (typeof existingRequests === 'undefined') {
                            idMatches.set(id, [request]);
                        } else {
                            existingRequests.push(request);
                        }
                    }
                }
            }
        }

        /** @type {Map<number, import('dictionary-database').DatabaseTermEntryWithId>} */
        const rowsById = idMatches.size > 0 ?
            await this._fetchTermRowsByIds(idMatches.keys()) :
            new Map();
        this._assertTermLookupAvailability(generation, lookupDictionaryNames);
        for (const [id, requests] of idMatches) {
            const row = rowsById.get(id);
            if (typeof row === 'undefined') { continue; }
            for (const {reading, itemIndex} of requests) {
                if (row.reading !== reading) { continue; }
                results.push(this._createTerm('term', 'exact', row, itemIndex));
            }
        }

        return results;
    }

    /**
     * @param {import('dictionary-database').DictionaryAndQueryRequest[]} items
     * @param {import('dictionary-database').DictionaryAvailability[]} [observedAvailability]
     * @returns {Promise<import('dictionary-database').TermEntry[]>}
     */
    async findTermsBySequenceBulk(items, observedAvailability) {
        const generation = this._directTermIndexGeneration;
        this._requireDb();
        if (items.length === 0) {
            return [];
        }
        /** @type {import('dictionary-database').TermEntry[]} */
        const results = [];
        /** @type {Map<string, Map<number, number[]>>} */
        const requestIndexesByDictionary = new Map();
        /** @type {number[]} */
        const sequenceOrder = [];
        const seenSequences = new Set();
        for (let itemIndex = 0; itemIndex < items.length; ++itemIndex) {
            const item = items[itemIndex];
            const sequence = this._asNumber(item.query, -1);
            if (sequence < 0) { continue; }
            let requestsBySequence = requestIndexesByDictionary.get(item.dictionary);
            if (typeof requestsBySequence === 'undefined') {
                requestsBySequence = new Map();
                requestIndexesByDictionary.set(item.dictionary, requestsBySequence);
            }
            const itemIndexes = requestsBySequence.get(sequence);
            if (typeof itemIndexes === 'undefined') {
                requestsBySequence.set(sequence, [itemIndex]);
            } else {
                itemIndexes.push(itemIndex);
            }
            // The previous global sequence list excluded NaN via `>= 0`,
            // although NaN requests still caused owner loading/availability reporting.
            if (sequence >= 0 && !seenSequences.has(sequence)) {
                sequenceOrder.push(sequence);
                seenSequences.add(sequence);
            }
        }
        if (requestIndexesByDictionary.size === 0) {
            return [];
        }
        const dictionaryNames = [...new Set(items.map((item) => item.dictionary))];
        await this._ensureDirectTermIndexesLoaded(dictionaryNames);
        this._assertTermLookupGeneration(generation);
        if (typeof observedAvailability !== 'undefined') {
            observedAvailability.push(...this.getDictionaryAvailability(dictionaryNames));
        }
        // Existing quarantine is reported in availability; only dictionaries
        // selected for this read must remain usable through its completion.
        const lookupDictionaryNames = this._getLookupAvailableTermDictionaryNames(dictionaryNames);
        /** @type {Map<number, number[]>} */
        const idMatches = new Map();
        for (const dictionaryName of lookupDictionaryNames) {
            const requestsBySequence = requestIndexesByDictionary.get(dictionaryName);
            if (typeof requestsBySequence === 'undefined') { continue; }
            // Keep the original global sequence order within every dictionary.
            for (const sequence of sequenceOrder) {
                const itemIndexes = requestsBySequence.get(sequence);
                if (typeof itemIndexes === 'undefined') { continue; }
                const ids = this._findDirectTermIdsBySequence(dictionaryName, sequence);
                if (ids.length === 0) { continue; }
                for (const id of ids) {
                    if (id <= 0) { continue; }
                    const existingIndexes = idMatches.get(id);
                    if (typeof existingIndexes === 'undefined') {
                        idMatches.set(id, [...itemIndexes]);
                    } else {
                        for (const itemIndex of itemIndexes) {
                            existingIndexes.push(itemIndex);
                        }
                    }
                }
            }
        }

        /** @type {Map<number, import('dictionary-database').DatabaseTermEntryWithId>} */
        const rowsById = idMatches.size > 0 ?
            await this._fetchTermRowsByIds(idMatches.keys()) :
            new Map();
        this._assertTermLookupAvailability(generation, lookupDictionaryNames);
        for (const [id, itemIndexes] of idMatches) {
            const row = rowsById.get(id);
            if (typeof row === 'undefined') { continue; }
            for (const itemIndex of itemIndexes) {
                results.push(this._createTerm('sequence', 'exact', row, itemIndex));
            }
        }

        return results;
    }

    /**
     * @param {string[]} termList
     * @param {import('dictionary-database').DictionarySet} dictionaries
     * @returns {Promise<import('dictionary-database').TermMeta[]>}
     */
    async findTermMetaBulk(termList, dictionaries) {
        if (termList.length === 0 || dictionaries.size === 0) {
            return [];
        }
        /** @type {import('dictionary-database').TermMeta[]} */
        const results = [];
        const termIndexMap = this._buildTermIndexMap(termList);
        let dictionaryNames = this._getDictionaryNames(dictionaries);
        if (this._dictionariesWithTermMeta !== null) {
            dictionaryNames = dictionaryNames.filter((name) => this._dictionariesWithTermMeta?.has(name));
            if (dictionaryNames.length === 0) {
                return results;
            }
        }
        const useJsonTerms = (termIndexMap.size + dictionaryNames.length) > SQLITE_MAX_VARIABLE_NUMBER;
        // Keep the common path's existing SQL and bindings. A JSON table keeps
        // large prefix metadata lookups in one statement, avoiding both the
        // variable ceiling and any result-order changes from chunked queries.
        const {clause: termInClause, bind: termBind} = useJsonTerms ?
            {clause: 'SELECT value FROM json_each($termsJson)', bind: {$termsJson: JSON.stringify([...termIndexMap.keys()])}} :
            this._buildTextInClause(termIndexMap.keys(), 'term');
        const {clause: dictionaryInClause, bind: dictionaryBind} = useJsonTerms ?
            {clause: 'SELECT value FROM json_each($dictionariesJson)', bind: {$dictionariesJson: JSON.stringify(dictionaryNames)}} :
            this._buildTextInClause(dictionaryNames, 'dict');
        const sql = `SELECT * FROM termMeta WHERE expression IN (${termInClause}) AND dictionary IN (${dictionaryInClause})`;
        const stmt = this._getCachedStatement(sql);
        stmt.reset(true);
        stmt.bind({...termBind, ...dictionaryBind});
        while (stmt.step()) {
            const row = /** @type {import('core').SafeAny} */ (stmt.get({}));
            const expression = this._asString(row.expression);
            const itemIndexes = termIndexMap.get(expression);
            if (typeof itemIndexes === 'undefined') { continue; }
            const converted = this._deserializeTermMetaRow(row);
            for (const itemIndex of itemIndexes) {
                results.push(this._createTermMeta(converted, {itemIndex, indexIndex: 0, item: expression}));
            }
        }

        return results;
    }

    /**
     * @param {string[]} kanjiList
     * @param {import('dictionary-database').DictionarySet} dictionaries
     * @returns {Promise<import('dictionary-database').KanjiEntry[]>}
     */
    async findKanjiBulk(kanjiList, dictionaries) {
        if (kanjiList.length === 0 || dictionaries.size === 0) {
            return [];
        }
        /** @type {import('dictionary-database').KanjiEntry[]} */
        const results = [];
        const characterIndexMap = this._buildTermIndexMap(kanjiList);
        const dictionaryNames = this._getDictionaryNames(dictionaries);
        const useJson = (characterIndexMap.size + dictionaryNames.length) > SQLITE_MAX_VARIABLE_NUMBER;
        const {clause: characterInClause, bind: characterBind} = useJson ?
            {clause: 'SELECT value FROM json_each($charactersJson)', bind: {$charactersJson: JSON.stringify([...characterIndexMap.keys()])}} :
            this._buildTextInClause(characterIndexMap.keys(), 'ch');
        const {clause: dictionaryInClause, bind: dictionaryBind} = useJson ?
            {clause: 'SELECT value FROM json_each($dictionariesJson)', bind: {$dictionariesJson: JSON.stringify(dictionaryNames)}} :
            this._buildTextInClause(dictionaryNames, 'dict');
        const sql = `SELECT * FROM kanji WHERE character IN (${characterInClause}) AND dictionary IN (${dictionaryInClause})`;
        const stmt = this._getCachedStatement(sql);
        stmt.reset(true);
        stmt.bind({...characterBind, ...dictionaryBind});
        while (stmt.step()) {
            const converted = this._deserializeKanjiRow(/** @type {import('core').SafeAny} */ (stmt.get({})));
            const itemIndexes = characterIndexMap.get(converted.character);
            if (typeof itemIndexes === 'undefined') { continue; }
            for (const itemIndex of itemIndexes) {
                results.push(this._createKanji(converted, {itemIndex, indexIndex: 0, item: converted.character}));
            }
        }

        return results;
    }

    /**
     * @param {string[]} kanjiList
     * @param {import('dictionary-database').DictionarySet} dictionaries
     * @returns {Promise<import('dictionary-database').KanjiMeta[]>}
     */
    async findKanjiMetaBulk(kanjiList, dictionaries) {
        if (kanjiList.length === 0 || dictionaries.size === 0) {
            return [];
        }
        /** @type {import('dictionary-database').KanjiMeta[]} */
        const results = [];
        const characterIndexMap = this._buildTermIndexMap(kanjiList);
        const dictionaryNames = this._getDictionaryNames(dictionaries);
        const useJson = (characterIndexMap.size + dictionaryNames.length) > SQLITE_MAX_VARIABLE_NUMBER;
        const {clause: characterInClause, bind: characterBind} = useJson ?
            {clause: 'SELECT value FROM json_each($charactersJson)', bind: {$charactersJson: JSON.stringify([...characterIndexMap.keys()])}} :
            this._buildTextInClause(characterIndexMap.keys(), 'ch');
        const {clause: dictionaryInClause, bind: dictionaryBind} = useJson ?
            {clause: 'SELECT value FROM json_each($dictionariesJson)', bind: {$dictionariesJson: JSON.stringify(dictionaryNames)}} :
            this._buildTextInClause(dictionaryNames, 'dict');
        const sql = `SELECT * FROM kanjiMeta WHERE character IN (${characterInClause}) AND dictionary IN (${dictionaryInClause})`;
        const stmt = this._getCachedStatement(sql);
        stmt.reset(true);
        stmt.bind({...characterBind, ...dictionaryBind});
        while (stmt.step()) {
            const row = /** @type {import('core').SafeAny} */ (stmt.get({}));
            const character = this._asString(row.character);
            const itemIndexes = characterIndexMap.get(character);
            if (typeof itemIndexes === 'undefined') { continue; }
            const converted = this._deserializeKanjiMetaRow(row);
            for (const itemIndex of itemIndexes) {
                results.push(this._createKanjiMeta(converted, {itemIndex, indexIndex: 0, item: character}));
            }
        }

        return results;
    }

    /**
     * @param {import('dictionary-database').DictionaryAndQueryRequest[]} items
     * @returns {Promise<(import('dictionary-database').Tag|undefined)[]>}
     */
    async findTagMetaBulk(items) {
        if (items.length === 0) {
            return [];
        }
        const results = new Array(items.length);
        if (this._dictionariesWithTagMeta !== null) {
            /** @type {Set<string>} */
            const fallbackDictionaries = new Set();
            /** @type {Map<string, Map<string, import('dictionary-database').Tag>>} */
            const resolvedMaps = new Map();
            let hasFallbackItems = false;
            for (let i = 0; i < items.length; ++i) {
                const item = items[i];
                if (!this._dictionariesWithTagMeta.has(item.dictionary)) {
                    continue;
                }
                if (fallbackDictionaries.has(item.dictionary)) {
                    hasFallbackItems = true;
                    continue;
                }
                let tagMap = resolvedMaps.get(item.dictionary);
                if (typeof tagMap === 'undefined') {
                    const loaded = this._getCachedTagMetaMap(item.dictionary);
                    if (loaded === null) {
                        fallbackDictionaries.add(item.dictionary);
                        hasFallbackItems = true;
                        continue;
                    }
                    tagMap = loaded;
                    resolvedMaps.set(item.dictionary, tagMap);
                }
                const tag = tagMap.get(this._asString(item.query));
                if (typeof tag !== 'undefined') {
                    results[i] = tag;
                }
            }
            if (!hasFallbackItems) {
                return results;
            }
        }
        /** @type {Map<string, {dictionary: string, query: string, indexes: number[]}>} */
        const requestIndexes = new Map();
        for (let i = 0; i < items.length; ++i) {
            const item = items[i];
            const query = this._asString(item.query);
            const key = this._createDictionaryQueryKey(item.dictionary, query);
            const itemIndexes = requestIndexes.get(key);
            if (typeof itemIndexes === 'undefined') {
                requestIndexes.set(key, {dictionary: item.dictionary, query, indexes: [i]});
            } else {
                itemIndexes.indexes.push(i);
            }
        }

        const uniqueRequests = [...requestIndexes.values()];
        for (const requestChunk of this._chunkValues(uniqueRequests, 256)) {
            /** @type {Record<string, string>} */
            const bind = {};
            const conditions = [];
            for (let i = 0; i < requestChunk.length; ++i) {
                const {dictionary, query} = requestChunk[i];
                const dictionaryKey = `$dictionary${i}`;
                const queryKey = `$query${i}`;
                bind[dictionaryKey] = dictionary;
                bind[queryKey] = query;
                conditions.push(`(dictionary = ${dictionaryKey} AND name = ${queryKey})`);
            }
            const sql = `SELECT name, category, ord as "order", notes, score, dictionary FROM tagMeta WHERE ${conditions.join(' OR ')}`;
            const stmt = this._getCachedStatement(sql);
            stmt.reset(true);
            stmt.bind(bind);
            while (stmt.step()) {
                const row = /** @type {import('core').SafeAny} */ (stmt.get({}));
                const tag = this._deserializeTagRow(row);
                const itemIndexes = requestIndexes.get(this._createDictionaryQueryKey(tag.dictionary, tag.name));
                if (typeof itemIndexes === 'undefined') { continue; }
                for (const itemIndex of itemIndexes.indexes) {
                    if (typeof results[itemIndex] === 'undefined') {
                        results[itemIndex] = tag;
                    }
                }
            }
        }

        return results;
    }

    /**
     * @param {string} name
     * @param {string} dictionary
     * @returns {Promise<?import('dictionary-database').Tag>}
     */
    async findTagForTitle(name, dictionary) {
        const db = this._requireDb();
        if (this._dictionariesWithTagMeta !== null) {
            if (!this._dictionariesWithTagMeta.has(dictionary)) {
                return null;
            }
            const cachedMap = this._getCachedTagMetaMap(dictionary);
            if (cachedMap !== null) {
                return cachedMap.get(name) ?? null;
            }
        }
        const row = db.selectObject(
            'SELECT name, category, ord as "order", notes, score, dictionary FROM tagMeta WHERE name = $name AND dictionary = $dictionary LIMIT 1',
            {$name: name, $dictionary: dictionary},
        );
        return typeof row === 'undefined' ? null : this._deserializeTagRow(row);
    }

    /**
     * @param {import('dictionary-database').MediaRequest[]} items
     * @returns {Promise<import('dictionary-database').Media[]>}
     */
    async getMedia(items) {
        if (items.length === 0) {
            return [];
        }
        const generation = this._directTermIndexGeneration;
        const mediaEpoch = this._generationMediaReadEpoch;
        this._assertGenerationMediaReadEpoch(generation, mediaEpoch);
        /** @type {import('dictionary-database').Media[]} */
        const results = [];
        /** @type {Map<string, {dictionary: string, path: string, indexes: number[]}>} */
        const mediaRequestIndexes = new Map();
        for (let itemIndex = 0; itemIndex < items.length; ++itemIndex) {
            const item = items[itemIndex];
            const path = item.path;
            const key = this._createDictionaryQueryKey(item.dictionary, path);
            const itemIndexes = mediaRequestIndexes.get(key);
            if (typeof itemIndexes === 'undefined') {
                mediaRequestIndexes.set(key, {dictionary: item.dictionary, path, indexes: [itemIndex]});
            } else {
                itemIndexes.indexes.push(itemIndex);
            }
        }
        const uniqueRequests = [...mediaRequestIndexes.values()];
        for (const requests of this._chunkValues(uniqueRequests, 128)) {
            let requestChunk = requests;
            if (this._generationMediaByDictionary.size > 0) {
                this._requireDb();
                requestChunk = [];
                for (const request of requests) {
                    const descriptor = this._generationMediaByDictionary.get(request.dictionary);
                    const media = descriptor === void 0 ? null : await this._readGenerationMedia(request.dictionary, request.path, descriptor);
                    this._assertGenerationMediaReadEpoch(generation, mediaEpoch);
                    if (media === null) {
                        requestChunk.push(request);
                        continue;
                    }
                    for (const itemIndex of request.indexes) {
                        results.push(this._createMedia(media, {itemIndex, indexIndex: 0, item: items[itemIndex]}));
                    }
                }
                if (requestChunk.length === 0) { continue; }
            }
            /** @type {Record<string, string>} */
            const bind = {};
            const conditions = [];
            for (let i = 0; i < requestChunk.length; ++i) {
                const {dictionary, path} = requestChunk[i];
                const dictionaryKey = `$dictionary${i}`;
                const pathKey = `$path${i}`;
                bind[dictionaryKey] = dictionary;
                bind[pathKey] = path;
                conditions.push(`(dictionary = ${dictionaryKey} AND path = ${pathKey})`);
            }
            const sql = `SELECT dictionary, path, mediaType, width, height, content, contentOffset, contentLength, contentCompressionMethod, contentUncompressedLength FROM media WHERE ${conditions.join(' OR ')}`;
            const stmt = this._getCachedStatement(sql);
            stmt.reset(true);
            // A cached cursor cannot remain active across asynchronous content
            // reads: another media request can rebind it or evict/finalize it.
            // Snapshot this bounded request chunk and release its SQL read lock
            // before yielding. SQLite's object rows own their BLOB values.
            /** @type {import('core').SafeAny[]} */
            const rows = [];
            try {
                stmt.bind(bind);
                while (stmt.step()) { rows.push(stmt.get({})); }
            } finally {
                stmt.reset(true);
            }
            for (const row of rows) {
                const converted = await this._deserializeMediaRow(row);
                // Direct drawing ports can overlap mutations. An old media row
                // must not label bytes read after its content offsets are reused.
                this._assertGenerationMediaReadEpoch(generation, mediaEpoch);
                const itemIndexes = mediaRequestIndexes.get(this._createDictionaryQueryKey(converted.dictionary, converted.path));
                if (typeof itemIndexes === 'undefined') { continue; }
                for (const itemIndex of itemIndexes.indexes) {
                    results.push(this._createMedia(converted, {itemIndex, indexIndex: 0, item: items[itemIndex]}));
                }
            }
        }

        return results;
    }

    /**
     *
     */
    _invalidateGenerationMediaReads() {
        ++this._generationMediaReadEpoch;
        this._generationMediaStore.clearReadSnapshots();
    }

    /**
     * @param {number} lookupGeneration
     * @param {number} mediaEpoch
     * @throws {TermContentLookupReadError} If media ownership changed during the read.
     */
    _assertGenerationMediaReadEpoch(lookupGeneration, mediaEpoch) {
        this._assertTermLookupGeneration(lookupGeneration);
        if (
            mediaEpoch !== this._generationMediaReadEpoch ||
            this._closingPromise !== null ||
            this._purgingPromise !== null
        ) {
            throw new TermContentLookupReadError('temporarilyUnavailable', 'Dictionary media state changed during lookup');
        }
    }

    /**
     * @param {string} dictionary
     * @param {string} path
     * @param {import('./dictionary-generation-media-store.js').GenerationMediaDescriptor} descriptor
     * @returns {Promise<import('dictionary-database').MediaDataArrayBufferContent|null>}
     */
    async _readGenerationMedia(dictionary, path, descriptor) {
        const generationId = this._termRecordGenerationByStorage.get(this._getTermRecordStorageName(dictionary));
        if (typeof generationId !== 'string') { return null; }
        const mediaType = getImageMediaTypeFromFileName(path);
        if (mediaType === null) { return null; }
        try {
            const range = await this._generationMediaStore.read(generationId, descriptor, path);
            if (range === null) { return null; }
            const payload = await inflateZipMediaContent(new Uint8Array(range.content), range.method, range.outputLength);
            if (computeGenerationMediaCrc(payload) !== range.signature) { throw new Error('Generation media CRC32 mismatch'); }
            return {dictionary, path, mediaType, width: 0, height: 0, content: this._toArrayBuffer(payload)};
        } catch (error) {
            // Follow the existing optional-media read path. The dictionary's
            // text and other source images remain available.
            logTermContentZstdError(error);
            return null;
        }
    }

    /**
     * @param {import('dictionary-database').DrawMediaRequest[]} items
     * @param {MessagePort} source
     * @throws {Error|AggregateError} After attempting all images if rendering fails.
     */
    async drawMedia(items, source) {
        if (this._worker !== null) {
            this._worker.postMessage({action: 'drawMedia', params: {items}}, [source]);
            return;
        }

        safePerformance.mark('drawMedia:start');

        /** @type {Map<string, import('dictionary-database').DrawMediaGroupedRequest>} */
        const groupedItems = new Map();
        for (const item of items) {
            const {path, dictionary, canvasIndex, canvasWidth, canvasHeight, generation} = item;
            const key = JSON.stringify([path, dictionary, canvasWidth, canvasHeight, generation]);
            if (!groupedItems.has(key)) {
                groupedItems.set(key, {path, dictionary, canvasIndexes: [], canvasWidth, canvasHeight, generation});
            }
            groupedItems.get(key)?.canvasIndexes.push(canvasIndex);
        }
        const groupedItemsArray = [...groupedItems.values()];
        const media = await this.getMedia(groupedItemsArray);
        const results = media.map((item) => {
            const grouped = groupedItemsArray[item.index];
            return {
                ...item,
                canvasIndexes: grouped.canvasIndexes,
                canvasWidth: grouped.canvasWidth,
                canvasHeight: grouped.canvasHeight,
                generation: grouped.generation,
            };
        });

        results.sort((a, b) => (
            Number(b.mediaType === 'image/svg+xml') -
            Number(a.mediaType === 'image/svg+xml')
        ));

        safePerformance.mark('drawMedia:draw:start');
        const errors = [];
        for (const m of results) {
            try {
                if (m.mediaType === 'image/svg+xml') {
                    safePerformance.mark('drawMedia:draw:svg:start');
                    const render = await this._mediaRenderer.renderSvg(m.content, m.canvasWidth);
                    const buffer = /** @type {ArrayBuffer} */ (render.pixels.buffer);
                    source.postMessage({action: 'drawBufferToCanvases', params: {buffer, width: render.width, height: render.height, canvasIndexes: m.canvasIndexes, generation: m.generation}}, [buffer]);
                    safePerformance.mark('drawMedia:draw:svg:end');
                    safePerformance.measure('drawMedia:draw:svg', 'drawMedia:draw:svg:start', 'drawMedia:draw:svg:end');
                } else {
                    safePerformance.mark('drawMedia:draw:raster:start');

                    if ('serviceWorker' in navigator) {
                        const imageDecoder = new ImageDecoder({type: m.mediaType, data: m.content});
                        try {
                            const {image} = await imageDecoder.decode();
                            try {
                                source.postMessage({action: 'drawDecodedImageToCanvases', params: {decodedImage: image, canvasIndexes: m.canvasIndexes, generation: m.generation}}, [image]);
                            } finally {
                            // Successful transfer detaches this handle; failed transfer leaves it owned here.
                                image.close();
                            }
                        } finally {
                            imageDecoder.close();
                        }
                    } else {
                        const image = new Blob([m.content], {type: m.mediaType});
                        await createImageBitmap(image, {resizeWidth: m.canvasWidth, resizeHeight: m.canvasHeight, resizeQuality: 'high'}).then((decodedImage) => {
                            try {
                                const canvas = new OffscreenCanvas(decodedImage.width, decodedImage.height);
                                const ctx = canvas.getContext('2d');
                                if (ctx !== null) {
                                    ctx.drawImage(decodedImage, 0, 0);
                                    const imageData = ctx.getImageData(0, 0, decodedImage.width, decodedImage.height);
                                    source.postMessage({action: 'drawBufferToCanvases', params: {buffer: imageData.data.buffer, width: decodedImage.width, height: decodedImage.height, canvasIndexes: m.canvasIndexes, generation: m.generation}}, [imageData.data.buffer]);
                                }
                            } finally {
                                decodedImage.close();
                            }
                        });
                    }
                    safePerformance.mark('drawMedia:draw:raster:end');
                    safePerformance.measure('drawMedia:draw:raster', 'drawMedia:draw:raster:start', 'drawMedia:draw:raster:end');
                }
            } catch (error) {
                // A broken image must not prevent independent images from rendering.
                errors.push(error);
            }
        }
        safePerformance.mark('drawMedia:draw:end');
        safePerformance.measure('drawMedia:draw', 'drawMedia:draw:start', 'drawMedia:draw:end');

        safePerformance.mark('drawMedia:end');
        safePerformance.measure('drawMedia', 'drawMedia:start', 'drawMedia:end');
        if (errors.length === 1) { throw errors[0]; }
        if (errors.length > 1) { throw new AggregateError(errors, 'Failed to render dictionary media'); }
    }

    /**
     * Returns whether at least one committed dictionary mapping is currently registered.
     * @returns {boolean}
     */
    hasCommittedDictionaries() {
        return this._termRecordStorageNameByDictionary.size > 0;
    }

    /**
     * @returns {Promise<import('dictionary-importer').Summary[]>}
     */
    async getDictionaryInfo() {
        const db = this._requireDb();
        const rows = db.selectObjects('SELECT summaryJson FROM dictionaries ORDER BY id ASC');
        return rows.map((row) => {
            const parsedSummary = /** @type {unknown} */ (
                this._safeParseJson(this._asString(row.summaryJson), {})
            );
            const summary = /** @type {import('dictionary-importer').Summary & {storageHealth?: string, storageHealthReason?: string|null}} */ (
                parsedSummary !== null && typeof parsedSummary === 'object' && !Array.isArray(parsedSummary) ?
                    parsedSummary :
                    {}
            );
            const title = this._asString(summary.title);
            const termRecordStorageName = this._getSummaryTermRecordStorageName(summary, title);
            const getDictionaryHealth = Reflect.get(this._termRecordStore, 'getDictionaryHealth');
            const health = typeof getDictionaryHealth === 'function' ?
                getDictionaryHealth.call(this._termRecordStore, termRecordStorageName) :
                {status: 'available', reason: null};
            summary.storageHealth = health.status;
            summary.storageHealthReason = health.reason;
            return summary;
        });
    }

    /**
     * Re-enable optional publication only after a reopened connection has an
     * independently durable root. Keep existing leases; resetting the snapshot
     * manager here could let GC delete bytes still used by an older reader.
     * @throws {Error} If the connection is still inside an unconfirmed transaction.
     */
    _confirmOnlineContentConnectionRecovery() {
        if (!this._onlineContentPublicationRecoveryRequired) { return; }
        const db = this._requireDb();
        if (this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) !== 1) {
            throw new Error('Online content recovery requires an autocommit connection');
        }
        this.getOnlineContentStorageState();
        this._onlineContentPublicationRecoveryRequired = false;
    }

    /**
     * Pins immutable physical resources through reference/frame/decode reads.
     * @returns {Required<import('./term-content-block-store.js').TermContentReadContext>|null}
     * @throws {Error} If lifecycle teardown has started.
     */
    _acquireTermContentReadContext() {
        if (this._purgingPromise !== null || this._closingPromise !== null) {
            throw new Error('Dictionary content lifecycle is closing');
        }
        if (this._onlineContentSnapshots === null || this._onlineContentSnapshotsRootId === null) { return null; }
        return this._createTermContentReadContext(this._onlineContentSnapshots.acquire(), this._onlineContentSnapshotsRootId);
    }

    /**
     * @param {import('./term-content-storage-snapshots.js').ContentStorageLease} lease
     * @param {string} rootId
     * @returns {Required<import('./term-content-block-store.js').TermContentReadContext>}
     */
    _createTermContentReadContext(lease, rootId) {
        const snapshot = {rootId, epoch: lease.root.epoch, logicalHighWater: lease.root.logicalHighWater};
        let released = false;
        const assertOwned = () => {
            if (released) { throw new Error('Content read context has already been released'); }
        };
        /**
         * @param {number} offset
         * @param {number} length
         * @returns {Promise<Uint8Array|null>}
         */
        const readSlice = async (offset, length) => {
            assertOwned();
            return await this._readOnlineContentLogicalSlice(offset, length, snapshot);
        };
        return {
            rootKey: rootId,
            logicalHighWater: snapshot.logicalHighWater,
            findFrameOverride: async (query) => {
                assertOwned();
                return await this._findOnlineContentFrameOverride(query, snapshot);
            },
            readSlice,
            readSlicesDetailed: async (requests) => {
                assertOwned();
                const settled = await Promise.allSettled(requests.map(({offset, length}) => readSlice(offset, length)));
                return settled.map((result) => (result.status === 'rejected' ?
{status: 'error', error: /** @type {unknown} */ (result.reason)} :
                    (result.value === null ? {status: 'unavailable'} : {status: 'ok', bytes: result.value})));
            },
            resolveFrame: async (identity) => {
                assertOwned();
                if (identity.logicalOffset >= snapshot.logicalHighWater) { return null; }
                try {
                    const frame = await this._resolveOnlineContentFrameUnderSnapshot(identity, snapshot);
                    return frame === null ? null : {...frame, release: () => {}};
                } catch (error) {
                    if (error instanceof TermContentIntegrityError && typeof Reflect.get(error, 'layoutId') !== 'string') {
                        const region = lease.root.regions.find((entry) => identity.logicalOffset >= entry.logicalStart &&
                        identity.logicalOffset < entry.logicalStart + entry.logicalLength);
                        if (region) { Reflect.set(error, 'layoutId', region.layoutId); }
                    }
                    throw error;
                }
            },
            isCurrentFrame: async (identity, physicalKey) => {
                assertOwned();
                const current = this.getOnlineContentStorageState();
                if (current.rootId === rootId) { return true; }
                if (this._onlineContentSnapshots === null) { throw new Error('Current content read root is unavailable'); }
                const currentLease = this._onlineContentSnapshots.acquire();
                try {
                    const resolved = await this._describeOnlineContentFrame(identity, {
                        rootId: current.rootId, epoch: currentLease.root.epoch, logicalHighWater: currentLease.root.logicalHighWater,
                    });
                    if (resolved === null) { throw new Error('Current content frame metadata is unavailable'); }
                    return resolved.physicalKey.slice(resolved.physicalKey.indexOf(':') + 1) ===
                    physicalKey.slice(physicalKey.indexOf(':') + 1);
                } finally { currentLease.release(); }
            },
            isCurrentFrameLayout: async (identity, layoutId) => {
                assertOwned();
                const current = this.getOnlineContentStorageState();
                const region = current.manifest.regions.find((entry) => identity.logicalOffset >= entry.logicalStart &&
                identity.logicalOffset < entry.logicalStart + entry.logicalLength);
                if (!region) { throw new Error('Current frame manifest owner is unavailable'); }
                return region.layoutId === layoutId;
            },
            isCurrentRange: async (offset, length) => {
                assertOwned();
                const current = this.getOnlineContentStorageState();
                if (current.rootId === rootId) { return true; }
                if (this._onlineContentSnapshots === null) { throw new Error('Current content read root is unavailable'); }
                const currentLease = this._onlineContentSnapshots.acquire();
                try {
                    const next = {rootId: current.rootId,
                        epoch: currentLease.root.epoch,
                        logicalHighWater: currentLease.root.logicalHighWater};
                    const oldIdentity = await this._getOnlineContentLogicalIdentity(offset, length, snapshot);
                    const currentIdentity = await this._getOnlineContentLogicalIdentity(offset, length, next);
                    return oldIdentity === currentIdentity;
                } finally { currentLease.release(); }
            },
            fork: () => {
                assertOwned();
                return this._createTermContentReadContext(lease.fork(), rootId);
            },
            release: () => {
                if (released) { return; }
                released = true;
                lease.release();
            },
        };
    }

    /**
     * Compares retained physical spans without reading payloads.
     * @param {number} offset
     * @param {number} length
     * @param {OnlineContentRootSnapshot} snapshot
     * @returns {Promise<string>}
     */
    async _getOnlineContentLogicalIdentity(offset, length, snapshot) {
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0 ||
        offset > snapshot.logicalHighWater - length) {
            throw new RangeError('Retained content identity lies outside its committed root');
        }
        const identity = [];
        let cursor = offset;
        while (cursor < offset + length) {
            const window = await this.getOnlineContentLayoutWindow(cursor, snapshot);
            if (window === null) { throw new Error('Retained content identity window is unavailable'); }
            const resolver = createContentLayoutResolver(window.resolverData);
            const count = Math.min(offset + length - cursor, resolver.logicalEnd - cursor);
            if (count <= 0) { throw new Error('Retained content identity made no forward progress'); }
            for (const span of resolver.resolveLogical(cursor, count)) {
                const file = window.fileLocators.get(span.fileId);
                if (typeof file === 'undefined') { throw new Error('Retained content physical closure is missing'); }
                const previous = identity[identity.length - 1];
                if (previous && previous.fileId === file.fileId && previous.path === file.path &&
                previous.byteLength === file.byteLength && previous.offset + previous.length === span.physicalOffset) {
                    previous.length += span.length;
                } else {
                    if (identity.length >= 32768) { throw new RangeError('Retained content identity exceeds metadata admission'); }
                    identity.push({fileId: file.fileId,
                        path: file.path,
                        byteLength: file.byteLength,
                        offset: span.physicalOffset,
                        length: span.length});
                }
                cursor += span.length;
            }
        }
        return JSON.stringify(identity);
    }

    /**
     * Reads retained bytes under an immutable root with bounded physical I/O.
     * @param {number} offset
     * @param {number} length
     * @param {OnlineContentRootSnapshot} snapshot
     * @param {OnlineContentReadResources|null} [readResources]
     * @returns {Promise<Uint8Array|null>}
     * @throws {Error} If current immutable metadata or physical bytes are invalid.
     */
    async _readOnlineContentLogicalSlice(offset, length, snapshot, readResources = null) {
        const physicalFiles = readResources?.physicalFiles ?? this._onlineContentPhysicalFileStore;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0 ||
        offset > Number.MAX_SAFE_INTEGER - length) { return null; }
        if (offset >= snapshot.logicalHighWater) {
            // Only the import owner can have unpublished references. The store
            // keeps these private bytes separate from its committed reader.
            return this._isBulkImportInProgress() ? await this._termContentStore.readImportSlice(offset, length) : null;
        }
        if (length > snapshot.logicalHighWater - offset) { return null; }
        const bytes = new Uint8Array(length);
        let cursor = offset;
        while (cursor < offset + length) {
            const window = await this.getOnlineContentLayoutWindow(cursor, snapshot, readResources);
            if (window === null) { throw new TermContentIntegrityError('Committed content logical mapping is missing'); }
            let resolver;
            try { resolver = createContentLayoutResolver(window.resolverData); } catch (error) {
                throw new TermContentIntegrityError(`Committed content logical mapping is invalid: ${toError(error).message}`);
            }
            const partLength = Math.min(offset + length - cursor, resolver.logicalEnd - cursor);
            if (partLength <= 0) { throw new TermContentIntegrityError('Committed content logical mapping made no forward progress'); }
            const spans = resolver.resolveLogical(cursor, partLength);
            for (const span of spans) {
                const locator = window.fileLocators.get(span.fileId);
                if (typeof locator === 'undefined') { throw new TermContentIntegrityError('Committed content physical file closure is missing'); }
                let spanCursor = 0;
                while (spanCursor < span.length) {
                    const count = Math.min(4 * 1024 * 1024, span.length - spanCursor);
                    let chunk;
                    try {
                        chunk = await physicalFiles.readSlice(locator, span.physicalOffset + spanCursor, count);
                    } catch (error) {
                        if (error instanceof ContentPhysicalFileIntegrityError) {
                            const integrity = new TermContentIntegrityError(error.message);
                            Reflect.set(integrity, 'physicalFile', error.physicalFile);
                            throw integrity;
                        }
                        throw error;
                    }
                    bytes.set(chunk, cursor - offset);
                    spanCursor += count;
                    cursor += count;
                }
            }
        }
        return bytes;
    }

    /**
     * Activates immutable addressing without rewriting existing source bytes.
     * Journal recovery and idle admission finish before this call.
     * @param {AbortSignal|null} [signal]
     * @param {() => void} [assertEligibilityOwner]
     * @returns {Promise<OnlineContentStorageState>}
     */
    async activateOnlineContentStorage(signal = null, assertEligibilityOwner) {
        this._assertOnlineContentStepSignal(signal);
        this._assertOnlineContentMutationReady();
        const expected = this.getOnlineContentStorageState();
        if (expected.epoch !== 0) { return expected; }
        const inventory = await this._termContentStore.inventoryLegacyFiles();
        this._assertOnlineContentStepSignal(signal);
        const files = inventory;
        const logicalHighWater = files.length === 0 ? 0 : files[files.length - 1].logicalEnd;
        if (logicalHighWater !== expected.logicalHighWater) {
            throw new Error('Legacy content inventory differs from its committed logical high-water');
        }
        const namespace = `identity-${createDictionaryImportSessionId()}`;
        const plan = await this._prepareOnlineContentIdentityPlan(namespace, 0, logicalHighWater, files, signal);
        this._assertOnlineContentStepSignal(signal);
        this._assertOnlineContentMutationReady();
        const db = this._requireDb();
        try {
            db.exec('BEGIN IMMEDIATE');
            assertEligibilityOwner?.();
            this._insertOnlineContentIdentityRoot(expected, namespace, plan, 'legacy-activation');
            db.exec('COMMIT');
        } catch (error) {
            this._requireCommittedOnlineContentRoot(db, namespace, expected.rootId, error);
        }
        try {
            await this._termContentStore.activateCommittedRoot({storageEpoch: expected.epoch + 1, logicalHighWater});
        } catch (error) {
            this._onlineContentPublicationRecoveryRequired = true;
            const errors = [toError(error)];
            this._quarantineBulkImportConnection(errors);
            throw new AggregateError(errors, 'Published content activation requires connection recovery');
        }
        this._onlineContentLayoutWindowCache.clear();
        try {
            return this.getOnlineContentStorageState();
        } catch (error) {
            this._onlineContentPublicationRecoveryRequired = true;
            const errors = [toError(error)];
            this._quarantineBulkImportConnection(errors);
            throw new AggregateError(errors, 'Published content activation could not adopt its reader root');
        }
    }

    /**
     * @param {AbortSignal|null} signal
     * @throws {Error} If foreground work preempted this step.
     */
    _assertOnlineContentStepSignal(signal) {
        if (signal?.aborted) {
            const error = new Error('Online content maintenance was preempted');
            error.name = 'AbortError';
            throw error;
        }
    }

    /**
     * @throws {Error} If lifecycle ownership excludes maintenance.
     */
    _assertOnlineContentMutationReady() {
        if (this._isBulkImportInProgress() || this._bulkImportTransactionOpen || this._hasUnresolvedImportJournal() ||
        this._onlineContentPublicationRecoveryRequired || this._closingPromise !== null || this._purgingPromise !== null) {
            throw new Error('Online content storage mutation cannot overlap dictionary lifecycle ownership');
        }
    }

    /**
     * Hashes bounded manifests; data packs remain length observations.
     * @param {string} namespace
     * @param {number} logicalStart
     * @param {number} logicalHighWater
     * @param {import('dictionary-import-journal').TermContentArenaFile[]} files
     * @param {AbortSignal|null} [signal]
     * @returns {Promise<OnlineContentIdentityPlan>}
     */
    async _prepareOnlineContentIdentityPlan(namespace, logicalStart, logicalHighWater, files, signal = null) {
        this._assertOnlineContentStepSignal(signal);
        const plan = planContentIdentityLayouts(namespace, logicalStart, logicalHighWater, files);
        const encoder = new TextEncoder();
        /** @type {OnlineContentIdentityPlan['layouts']} */
        const layouts = [];
        for (const layout of plan.layouts) {
            this._assertOnlineContentStepSignal(signal);
            const bytes = encoder.encode(JSON.stringify(layout.manifest));
            const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
            this._assertOnlineContentStepSignal(signal);
            layouts.push({...layout, manifestSha256: [...digest].map((value) => value.toString(16).padStart(2, '0')).join('')});
        }
        return {...plan, layouts};
    }

    /**
     * Appends identity metadata inside the established import transaction.
     * @param {OnlineContentStorageState} expected
     * @param {string} rootId
     * @param {OnlineContentIdentityPlan} plan
     * @param {string} ownerId
     * @returns {OnlineContentRootSnapshot}
     * @throws {Error} If root identity or publication closure changed.
     */
    _insertOnlineContentIdentityRoot(expected, rootId, plan, ownerId) {
        const db = this._requireDb();
        const current = this.getOnlineContentStorageState();
        if (current.rootId !== expected.rootId || current.epoch !== expected.epoch ||
        current.logicalHighWater !== expected.logicalHighWater) {
            throw new Error('Content identity publication source root changed');
        }
        const previousRegions = expected.epoch === 0 ? [] : expected.manifest.regions;
        const regions = [...previousRegions, ...plan.regions];
        const logicalHighWater = regions.length === 0 ? 0 : regions[regions.length - 1].logicalStart + regions[regions.length - 1].logicalLength;
        if (regions.length > 32768 || logicalHighWater < expected.logicalHighWater ||
        (plan.regions.length > 0 && plan.regions[0].logicalStart !== (expected.epoch === 0 ? 0 : expected.logicalHighWater))) {
            throw new Error('Content identity publication does not extend the committed logical stream');
        }
        const epoch = expected.epoch + 1;
        const manifest = {version: 1, regions};
        const manifestJson = JSON.stringify(manifest);
        if (manifestJson.length > 1024 * 1024) { throw new RangeError('Content root directory exceeds its byte bound'); }
        for (const file of plan.files) {
            db.exec({sql: `INSERT INTO termContentStorageFiles(fileId, path, byteLength, sha256, state, ownerJobId)
                VALUES ($fileId, $path, $byteLength, NULL, 'active', $ownerId)`,
            bind: {$fileId: file.fileId, $path: file.path, $byteLength: file.byteLength, $ownerId: ownerId}});
        }
        for (const layout of plan.layouts) {
            db.exec({sql: `INSERT INTO termContentStorageLayouts(layoutId, version, regionId, manifestJson, manifestSha256)
                VALUES ($layoutId, 1, $regionId, $manifestJson, $sha256)`,
            bind: {$layoutId: layout.layoutId,
                $regionId: layout.regionId,
                $manifestJson: JSON.stringify(layout.manifest),
                $sha256: layout.manifestSha256}});
        }
        db.exec({sql: `INSERT INTO termContentStorageRoots(rootId, epoch, logicalHighWater, state, manifestJson, createdAt)
            VALUES ($rootId, $epoch, $highWater, 'staged', $manifestJson, $createdAt)`,
        bind: {$rootId: rootId, $epoch: epoch, $highWater: logicalHighWater, $manifestJson: manifestJson, $createdAt: Date.now()}});
        for (const region of regions) {
            db.exec({sql: `INSERT INTO termContentStorageRootLayouts(rootId, regionId, layoutId, logicalStart, logicalLength)
                VALUES ($rootId, $regionId, $layoutId, $logicalStart, $logicalLength)`,
            bind: {$rootId: rootId,
                $regionId: region.regionId,
                $layoutId: region.layoutId,
                $logicalStart: region.logicalStart,
                $logicalLength: region.logicalLength}});
        }
        db.exec({sql: 'UPDATE termContentStorageRoots SET state = \'retired\' WHERE rootId = $rootId AND state = \'active\'',
            bind: {$rootId: expected.rootId}});
        if (this._asNumber(db.selectValue('SELECT changes()'), 0) !== 1) { throw new Error('Content identity source root is no longer active'); }
        db.exec({sql: 'UPDATE termContentStorageRoots SET state = \'active\' WHERE rootId = $rootId', bind: {$rootId: rootId}});
        db.exec({sql: `UPDATE termContentStorageState SET activeEpoch = $epoch, logicalHighWater = $highWater, activeRootId = $rootId
            WHERE singleton = 1 AND activeRootId = $expectedRootId AND activeEpoch = $expectedEpoch`,
        bind: {$epoch: epoch,
            $highWater: logicalHighWater,
            $rootId: rootId,
            $expectedRootId: expected.rootId,
            $expectedEpoch: expected.epoch}});
        if (this._asNumber(db.selectValue('SELECT changes()'), 0) !== 1) { throw new Error('Content identity root compare-and-swap failed'); }
        this._onlineContentKnownLegacyRoot = false;
        this._raiseDictionaryStorageVersion(ONLINE_CONTENT_DICTIONARY_SCHEMA_VERSION);
        return {rootId, epoch, logicalHighWater};
    }

    /**
     * Resolves an error after a root transaction began. If the exact prior
     * root cannot be confirmed, forbid additional work until a clean reopen.
     * @param {import('@sqlite.org/sqlite-wasm').Database} db
     * @param {string} nextRootId
     * @param {string} previousRootId
     * @param {unknown} cause
     * @throws {Error} If the transaction rolled back or needs recovery.
     */
    _requireCommittedOnlineContentRoot(db, nextRootId, previousRootId, cause) {
        try {
            if (this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) === 0) {
                db.exec('ROLLBACK');
            }
            if (this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) !== 1) {
                throw new Error('SQLite did not return to autocommit');
            }
            const durable = db.selectValue('SELECT activeRootId FROM termContentStorageState WHERE singleton = 1');
            if (durable === nextRootId) { return; }
            if (durable !== previousRootId) { throw new Error('Unexpected durable root after publication'); }
        } catch (error) {
            this._onlineContentPublicationRecoveryRequired = true;
            const errors = [toError(cause), toError(error)];
            this._quarantineBulkImportConnection(errors);
            throw new AggregateError(errors, 'Online content publication requires connection recovery');
        }
        throw toError(cause);
    }

    /**
     * @param {string} sessionId
     * @returns {boolean}
     */
    _hasDurableImportPublication(sessionId) {
        try {
            const db = this._requireDb();
            return this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) === 1 &&
            this._asNumber(db.selectValue(
                'SELECT 1 FROM dictionaryImportPublications WHERE sessionId = $sessionId',
                {$sessionId: sessionId},
            ), 0) === 1;
        } catch (_) { return false; }
    }

    /**
     * @param {AbortSignal} signal
     * @returns {Promise<{pending: boolean, retryAt?: number}>}
     */
    async runOnlineContentOptimizationStep(signal) {
        this._onlineContentOptimizationRunner ??= this.createOnlineContentOptimizationRunner();
        return await this._onlineContentOptimizationRunner(signal);
    }

    /**
     * Composes the database-owned idle controller with a bounded repack store.
     * Use actual frame selectors during discovery, including preset imports.
     * @param {Partial<Pick<import('./term-content-optimization-controller.js').OptimizationHost, 'planBatch'|'stageBatch'|'verificationPage'|'measureBatch'|'publishBatch'>>} [batch]
     * @returns {(signal: AbortSignal) => Promise<{pending: boolean, retryAt?: number}>}
     */
    createOnlineContentOptimizationRunner(batch = {}) {
        /** @typedef {import('./term-content-optimization-controller.js').OptimizationJob} Job */
        /** @type {import('./term-content-optimization-controller.js').OptimizationHost['getJob']} */
        const getJob = (jobId) => {
            this._assertOnlineContentMutationReady();
            if (typeof jobId === 'string') {
                return /** @type {Job|undefined} */ (this.getOnlineContentOptimizationJobs().find((job) => job.jobId === jobId)) ?? null;
            }
            const jobs = this.getOnlineContentOptimizationJobs(true);
            const blocking = jobs.filter((job) => job.phase !== 'deferred' || this._hasUnreclaimedOnlineContentFiles(job.jobId));
            if (blocking.length > 1) { throw new Error('Multiple content optimization storage owners'); }
            const next = blocking[0] ?? jobs
                .filter((job) => job.retryAfter === null || job.retryAfter <= Date.now())
                .sort((a, b) => (a.retryAfter ?? 0) - (b.retryAfter ?? 0))[0];
            return /** @type {Job|undefined} */ (next) ?? null;
        };
        /**
         * @param {Job} job
         * @throws {Error} If the controller no longer owns this checkpoint.
         */
        const assertOwned = (job) => {
            this._assertOnlineContentMutationReady();
            const row = this._requireDb().selectObject(
                'SELECT dictionaryTitle, dictionaryGeneration, strategyVersion, phase, checkpointVersion FROM termContentOptimizationJobs WHERE jobId = $jobId',
                {$jobId: job.jobId},
            );
            if (row?.dictionaryTitle !== job.dictionaryTitle || row.dictionaryGeneration !== job.dictionaryGeneration ||
            row.strategyVersion !== job.strategyVersion || row.phase !== job.phase || row.checkpointVersion !== job.checkpointVersion) {
                throw new Error('Content optimization job owner changed');
            }
        };
        const artifacts = new TermContentOptimizationArtifacts({
            store: this._onlineContentFileStore,
            assertOwned,
            lookup: (job, fileId) => {
                const row = this._getOwnedOnlineContentOptimizationFile(job, fileId);
                if (row.state === 'active' && job.checkpoint.dictionary?.fileId !== fileId) {
                    throw new Error('Only the job dictionary may be used after publication');
                }
                return row;
            },
        });
        /** @type {import('./term-content-optimization-controller.js').OptimizationHost['acquireSource']} */
        const acquireSource = (job, signal) => this.acquireOnlineContentOptimizationSource(job, signal);
        const reader = new TermContentOptimizationFrameReader({
            acquire: (job, signal) => this.acquireOnlineContentOptimizationSource(job, signal),
            assertOwned,
        });
        const store = new TermContentOptimizationBatchStore({
            store: this._onlineContentFileStore,
            replacement: new TermContentOptimizationReplacement({reader}),
            assertOwned,
            frames: (job, offset, limit) => this.getOnlineContentOptimizationFramePage(job.jobId, offset === null ? null : {nextLogicalOffset: offset}, limit).frames,
            acquire: (job, offset, signal) => this._acquireOnlineContentRepackWindow(job, offset, signal),
            lookup: (job, fileId) => {
                const row = this._getOwnedOnlineContentOptimizationFile(job, fileId);
                if (row.state === 'active') { throw new Error('Batch file is already active'); }
                return {...row, state: row.state};
            },
            seal: (job, files) => this._sealOnlineContentRepackStage(job, files),
            readDictionary: async (job, signal) => {
                const dictionary = job.checkpoint.dictionary;
                if (dictionary === null) { throw new Error('Repack dictionary is missing'); }
                const bytes = await artifacts.read(job, dictionary.fileId, signal);
                const hash = await arrayBufferDigest('SHA-256', new Uint8Array(bytes).buffer);
                signal.throwIfAborted();
                assertOwned(job);
                if (bytes.byteLength !== dictionary.byteLength || hash !== dictionary.sha256) {
                    throw new TermContentOptimizationIntegrityError('Repack dictionary receipt changed');
                }
                return bytes;
            },
        });
        const controller = new TermContentOptimizationController({
            dictionaryCapacity: 16 * 1024,
            strategy: 2,
            level: 3,
            strategyVersion: ONLINE_CONTENT_OPTIMIZATION_STRATEGY_VERSION,
            compatibleStrategyVersions: ['fastcover-f18-level3-16k-w64k-v2'],
            host: {
                getJob,
                nextRetryAt: () => this._asNullableNumber(this._requireDb().selectValue(
                    "SELECT MIN(retryAfter) FROM termContentOptimizationJobs WHERE phase = 'deferred'",
                )),
                findCandidate: (version) => this._findOnlineContentOptimizationCandidate(version),
                createJob: (job) => {
                    this._assertOnlineContentMutationReady();
                    const checkpointVersion = this.saveOnlineContentOptimizationJob({...job, cursor: null});
                    return {...job, checkpointVersion};
                },
                assertOwned,
                isTargetCurrent: (job) => this._getOnlineContentOptimizationTarget(job) !== null,
                save: (job, phase, checkpoint, effects = {}, retryAfter = null) => {
                    const checkpointVersion = this.checkpointOnlineContentOptimizationJob({
                        job: {...job, phase, checkpoint, cursor: null, retryAfter, expectedCheckpointVersion: job.checkpointVersion},
                        frames: effects.frames ?? [],
                        reserveFileIds: effects.reserveFileIds,
                        sealedFiles: effects.checkpointFile ? [effects.checkpointFile.file] : [],
                    });
                    return {...job, phase, checkpoint, checkpointVersion, retryAfter};
                },
                acquireSource,
                isLegacyRoot: () => this.getOnlineContentStorageState().epoch === 0,
                acquireLegacyProbe: (job, signal) => {
                    const source = this._createLegacyOptimizationEligibilitySource(job, signal, () => assertOwned(job));
                    return {source,
                        activate: async () => {
                            await assertTermContentOptimizationHeadroom(128 * 1024, signal);
                            source.assertCurrent();
                            await this.activateOnlineContentStorage(signal, source.assertCurrent);
                        }};
                },
                readDiscovery: (job, cursor, signal, legacyProbe) => this.readOnlineContentOptimizationDiscoveryPage(job, cursor, signal, legacyProbe),
                framePage: (job, cursor) => {
                    if (cursor !== null && (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0)) {
                        throw new TypeError('Invalid content optimization frame cursor');
                    }
                    const {frames: [frame]} = this.getOnlineContentOptimizationFramePage(job.jobId, cursor === null ? null : {nextLogicalOffset: cursor}, 1);
                    return {frame: frame ?? null, cursor: frame?.identity.logicalOffset ?? cursor};
                },
                readSample: (job, request, signal) => {
                    const after = request.frameOffset === 0 ? null : {nextLogicalOffset: request.frameOffset - 1};
                    const {frames: [frame]} = this.getOnlineContentOptimizationFramePage(job.jobId, after, 1);
                    if (!frame || frame.physicalKey !== request.key || frame.identity.logicalOffset !== request.frameOffset ||
                    frame.decodedLength !== request.decodedLength) {
                        throw new Error('Content optimization sample frame changed');
                    }
                    return reader.readWindow(job, frame, request.windowOffset, request.length, signal);
                },
                writeFile: (job, fileId, bytes, signal) => artifacts.write(job, fileId, bytes, signal),
                readFile: (job, file, signal) => artifacts.read(job, file.fileId, signal),
                reclaimStep: (job, signal) => this._onlineContentReclaimer.runStep(job, signal),
                planBatch: (job, cursor, signal) => store.planBatch(job, cursor, signal),
                stageBatch: (job, current, dictionary, signal) => store.stageBatch(job, current, dictionary, signal),
                verificationPage: async (job, current, cursor, signal) => ({
                    ...await store.verificationPage(job, current, cursor, signal),
                    verified: true,
                }),
                measureBatch: async (job, current, signal) => {
                    const prepared = await store.readPreparedBatch(job, current, signal);
                    signal.throwIfAborted();
                    assertOwned(job);
                    return this._matchOnlineContentRepack(job, prepared).sizes;
                },
                publishBatch: async (job, current, checkpoint, signal) => {
                    const prepared = await store.readPreparedBatch(job, current, signal);
                    signal.throwIfAborted();
                    assertOwned(job);
                    const {sizes, publication} = this._matchOnlineContentRepack(job, prepared);
                    const physicalSavings = sizes.beforeBytes - sizes.afterBytes;
                    if (physicalSavings <= 0) { return null; }
                    try {
                        const frameOffset = current.nextCursor;
                        if (typeof frameOffset !== 'number' || !Number.isSafeInteger(frameOffset) || frameOffset < 0) {
                            throw new TermContentOptimizationIntegrityError('Repack has no final verified frame offset');
                        }
                        this.publishOnlineContentStorageRoot({...publication,
                            physicalSavings,
                            retireFramesThrough: frameOffset,
                            cursor: null,
                            checkpoint});
                    } catch (error) {
                        if (error instanceof OnlineContentRepackNoGainError) { return null; }
                        throw error;
                    }
                    return {...job, phase: 'reclaim', checkpoint, checkpointVersion: job.checkpointVersion + 1, retryAfter: null};
                },
                ...batch,
            },
        });
        return async (signal) => {
            this._assertOnlineContentStepSignal(signal);
            this._assertOnlineContentMutationReady();
            if (this._isOpening) { return {pending: false}; }
            return await controller.runStep(signal);
        };
    }

    /**
     * New and restored imports are candidates until their actual referenced
     * codecs have been examined for this immutable generation.
     * @param {string} strategyVersion
     * @returns {{jobId: string, dictionaryTitle: string, dictionaryGeneration: string}|null}
     */
    _findOnlineContentOptimizationCandidate(strategyVersion) {
        const db = this._requireDb();
        let after = 0;
        for (;;) {
            const rows = db.selectObjects(
                'SELECT id, title, summaryJson FROM dictionaries WHERE id > $after ORDER BY id LIMIT 32',
                {$after: after},
            );
            if (rows.length === 0) { return null; }
            for (const row of rows) {
                after = this._asNumber(row.id, after);
                const title = this._asString(row.title);
                const summary = /** @type {unknown} */ (this._safeParseJson(this._asString(row.summaryJson), null));
                if (title.length === 0 || title.length > 512 || !summary || typeof summary !== 'object' ||
                Array.isArray(summary) || Reflect.get(summary, 'importSuccess') !== true) { continue; }
                const generation = this._getSummaryStorageGenerationId(summary, title);
                if (generation.length === 0 || generation.length > 256) { continue; }
                const history = db.selectObjects(
                    'SELECT strategyVersion, phase, checkpointJson FROM termContentOptimizationJobs WHERE dictionaryGeneration = $generation',
                    {$generation: generation},
                );
                if (history.some((job) => job.strategyVersion === strategyVersion)) { continue; }
                if (history.length > 0) {
                    // A completed generation has already been optimized. Only
                    // reconsider old v2 no-gain jobs that found no trainable
                    // frames; v2 skipped raw references before discovery.
                    if (history.some((job) => job.phase === 'completed' || job.phase === 'failed')) { continue; }
                    const reconsiderable = history.some((job) => {
                        if (job.strategyVersion !== 'fastcover-f18-level3-16k-w64k-v2' || job.phase !== 'no-gain') { return false; }
                        const checkpoint = /** @type {unknown} */ (this._safeParseJson(this._asString(job.checkpointJson), null));
                        if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) { return false; }
                        const sampler = /** @type {unknown} */ (Reflect.get(checkpoint, 'sampler'));
                        const samplerSummary = sampler && typeof sampler === 'object' ? /** @type {unknown} */ (Reflect.get(sampler, 'summary')) : null;
                        const entries = samplerSummary && typeof samplerSummary === 'object' ? /** @type {unknown} */ (Reflect.get(samplerSummary, 'entries')) : null;
                        const samples = /** @type {unknown} */ (Reflect.get(checkpoint, 'samples'));
                        // Existing v2 jobs may omit the optional inactive flag.
                        const legacyProbe = /** @type {unknown} */ (Reflect.get(checkpoint, 'legacyProbe'));
                        return (typeof legacyProbe === 'undefined' || legacyProbe === false) &&
                        Reflect.get(checkpoint, 'publishedBatches') === 0 &&
                        Reflect.get(checkpoint, 'sampleMode') === 'summary' && entries === 0 &&
                        Array.isArray(samples) && samples.length === 0;
                    });
                    if (!reconsiderable) { continue; }
                }
                return {jobId: 'zstd-' + crypto.randomUUID(), dictionaryTitle: title, dictionaryGeneration: generation};
            }
        }
    }

    /**
     * Resolves only the current job's optimizer namespace.
     * @param {import('./term-content-optimization-controller.js').OptimizationJob} job
     * @param {string} fileId
     * @returns {import('./term-content-optimization-artifacts.js').ArtifactObservation}
     * @throws {Error} If the durable file ownership is missing.
     */
    _getOwnedOnlineContentOptimizationFile(job, fileId) {
        const row = this._requireDb().selectObject(
            'SELECT fileId, state, byteLength, sha256, ownerJobId, path FROM termContentStorageFiles WHERE fileId = $fileId AND ownerJobId = $jobId',
            {$fileId: fileId, $jobId: job.jobId},
        );
        if (row?.path !== 'manabitan-online-content-v1/' + fileId + '.bin') {
            throw new Error('Content optimization artifact receipt is missing or invalid');
        }
        return /** @type {import('./term-content-optimization-artifacts.js').ArtifactObservation} */ (row);
    }

    /**
     * Build the replacement against the current directory. A later import may
     * have appended regions while this job was asleep. Only retired whole files
     * count toward a gain, including files still used by a region outside the
     * bounded copy window.
     * @param {import('./term-content-optimization-controller.js').OptimizationJob} job
     * @param {import('./term-content-optimization-batch-store.js').PreparedContentOptimizationBatch} prepared
     * @returns {{sizes: {beforeBytes: number, afterBytes: number}, publication: Omit<Parameters<DictionaryDatabase['publishOnlineContentStorageRoot']>[0], 'cursor'|'checkpoint'>}}
     * @throws {Error} If the prepared layout or physical closure changed.
     */
    _matchOnlineContentRepack(job, prepared) {
        const state = this.getOnlineContentStorageState();
        const db = this._requireDb();
        const current = new Map(state.manifest.regions.map((region) => [region.regionId, region]));
        const expected = new Map(prepared.sourceLayouts.map((region) => [region.regionId, region]));
        for (const source of expected.values()) {
            const region = current.get(source.regionId);
            if (!region || region.layoutId !== source.layoutId || region.logicalStart !== source.logicalStart ||
            region.logicalLength !== source.logicalLength) {
                throw new TermContentOptimizationIntegrityError('Committed repack source layout changed');
            }
        }
        const replacements = new Map(prepared.layouts.map((layout) => [layout.regionId, layout]));
        const regions = state.manifest.regions.map((entry) => {
            const replacement = replacements.get(entry.regionId);
            if (!replacement) { return entry; }
            if (!expected.has(entry.regionId)) { throw new TermContentOptimizationIntegrityError('Repack layout is outside its planned window'); }
            return {...entry, layoutId: replacement.layoutId};
        });
        const activatedFileIds = prepared.files.map((file) => file.fileId);
        const retiredFileIds = [];
        const codecs = [];
        const retainedFiles = new Set();
        let beforeBytes = 0;
        let afterBytes = prepared.files.reduce((total, file) => total + file.byteLength, 0);
        const codec = prepared.codec;
        if (codec !== null) {
            const training = job.checkpoint.dictionary;
            if (!training || codec.codecId !== 'manabitan-zstd-' + training.sha256 ||
            codec.dictionarySha256 !== training.sha256 || codec.dictionaryBytes !== training.byteLength) {
                throw new TermContentOptimizationIntegrityError('Repack codec disagrees with its training receipt');
            }
            const registered = db.selectObject(`
                SELECT c.fileId, c.dictionaryBytes, c.dictionarySha256, c.formatVersion,
                    f.byteLength, f.sha256, f.state
                FROM termContentStorageCodecs c JOIN termContentStorageFiles f USING (fileId)
                WHERE c.codecId = $codecId
            `, {$codecId: codec.codecId});
            if (registered) {
                if (registered.dictionaryBytes !== training.byteLength || registered.dictionarySha256 !== training.sha256 ||
                registered.formatVersion !== 1 || registered.byteLength !== training.byteLength ||
                registered.sha256 !== training.sha256 || registered.state !== 'active') {
                    throw new TermContentOptimizationIntegrityError('Registered repack codec is inconsistent');
                }
                retainedFiles.add(this._asString(registered.fileId));
            } else {
                const file = this._getOwnedOnlineContentOptimizationFile(job, training.fileId);
                if (file.fileId !== codec.fileId || file.state !== 'staged' ||
                file.byteLength !== training.byteLength || file.sha256 !== training.sha256) {
                    throw new TermContentOptimizationIntegrityError('Repack has no sealed training dictionary');
                }
                codecs.push({...codec, strategy: {version: job.strategyVersion, ...job.checkpoint.parameters}});
                activatedFileIds.push(file.fileId);
                retainedFiles.add(file.fileId);
                afterBytes += file.byteLength;
            }
        }
        for (const {manifest} of prepared.layouts) {
            for (const extent of manifest.extents) { retainedFiles.add(extent.fileId); }
            for (const frame of manifest.blocks) { retainedFiles.add(frame.fileId); }
        }
        const changedRegions = JSON.stringify([...replacements.keys()]);
        for (const id of new Set(prepared.retiredCandidates)) {
            if (retainedFiles.has(id)) { continue; }
            const protectedFile = db.selectValue(`
                SELECT 1 FROM termContentOptimizationCheckpoints WHERE fileId = $fileId
                UNION ALL
                SELECT 1 FROM termContentStorageRootLayouts r
                    JOIN termContentStorageRoots root USING (rootId)
                    JOIN termContentStorageLayouts l USING (layoutId)
                WHERE (root.state = 'staged' OR (
                    r.rootId = $rootId AND r.regionId NOT IN (SELECT value FROM json_each($changedRegions))
                )) AND (
                    EXISTS (SELECT 1 FROM json_each(l.manifestJson, '$.extents') e
                        WHERE json_extract(e.value, '$.fileId') = $fileId)
                    OR EXISTS (SELECT 1 FROM json_each(l.manifestJson, '$.blocks') b
                        LEFT JOIN termContentStorageCodecs c ON c.codecId = json_extract(b.value, '$.codecId')
                        WHERE json_extract(b.value, '$.fileId') = $fileId OR c.fileId = $fileId)
                )
                LIMIT 1
            `, {$fileId: id, $rootId: state.rootId, $changedRegions: changedRegions});
            if (protectedFile === 1) { continue; }
            const byteLength = this._asNumber(db.selectValue(
                "SELECT byteLength FROM termContentStorageFiles WHERE fileId = $fileId AND state = 'active'",
                {$fileId: id},
            ), -1);
            if (!Number.isSafeInteger(byteLength) || byteLength <= 0) {
                throw new TermContentOptimizationIntegrityError('Repack retirement file has no active observation');
            }
            retiredFileIds.push(id);
            beforeBytes += byteLength;
        }
        return {
            sizes: {beforeBytes, afterBytes},
            publication: {
                jobId: job.jobId,
                dictionaryGeneration: job.dictionaryGeneration,
                strategyVersion: job.strategyVersion,
                expectedCheckpointVersion: job.checkpointVersion,
                expectedRootId: state.rootId,
                rootId: prepared.batchId + '-root',
                logicalHighWater: state.logicalHighWater,
                manifest: {version: 1, regions},
                layouts: prepared.layouts,
                activatedFileIds,
                retiredFileIds,
                codecs,
            },
        };
    }

    /**
     * Opens the bounded layout and its physical closure under one private lease.
     * @param {import('./term-content-optimization-controller.js').OptimizationJob} job
     * @param {number} offset
     * @param {AbortSignal} signal
     * @returns {Promise<import('./term-content-optimization-batch-store.js').BatchSource>}
     */
    async _acquireOnlineContentRepackWindow(job, offset, signal) {
        const resources = this.createOnlineContentOptimizationReadResources();
        const lease = this.acquireOnlineContentOptimizationSource(job, signal, resources);
        try {
            const current = this.getOnlineContentStorageState();
            if (current.rootId !== lease.snapshot.rootId) { throw new Error('Content repack root changed during admission'); }
            const layout = await this.getOnlineContentLayoutWindow(offset, lease.snapshot, resources);
            lease.source.assertCurrent();
            if (layout === null) { throw new Error('Content repack has no source layout'); }
            const regions = layout.resolverData.manifests.map((manifest) => {
                const region = current.manifest.regions.find((entry) => entry.regionId === manifest.regionId);
                if (!region) { throw new Error('Content repack region is outside its source directory'); }
                return region;
            });
            return {
                regions,
                window: layout.resolverData,
                describe: (/** @type {import('./term-content-optimization-checkpoint.js').OnlineContentFrameDescriptor} */ frame) => lease.source.describe(frame.identity),
                /**
                 * @param {string} fileId
                 * @param {number} physicalOffset
                 * @param {number} length
                 * @returns {Promise<Uint8Array>}
                 */
                read: async (fileId, physicalOffset, length) => {
                    lease.source.assertCurrent();
                    const locator = layout.fileLocators.get(fileId);
                    if (!locator) { throw new Error('Content repack file is outside its source layout'); }
                    const bytes = await resources.physicalFiles.readSlice(locator, physicalOffset, length);
                    lease.source.assertCurrent();
                    return bytes;
                },
                close: lease.close,
            };
        } catch (error) {
            await lease.close();
            throw error;
        }
    }

    /**
     * Seals a previously reserved batch without advancing the controller cursor.
     * The sealed plan is the receipt for the complete transaction.
     * @param {import('./term-content-optimization-controller.js').OptimizationJob} job
     * @param {Array<{fileId: string, byteLength: number, sha256: string|null}>} files
     * @throws {Error} If the batch changed or the short transaction cannot commit.
     */
    _sealOnlineContentRepackStage(job, files) {
        this._assertOnlineContentMutationReady();
        const db = this._requireDb();
        if (this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) !== 1 ||
        job.phase !== 'recompress' || job.checkpoint.batch?.stage !== 'write' ||
        files.length === 0 || files.length > job.checkpoint.batch.fileIds.length ||
        new Set(files.map((file) => file.fileId)).size !== files.length ||
        files.some((file) => !job.checkpoint.batch?.fileIds.includes(file.fileId))) {
            throw new Error('Invalid content repack stage admission');
        }
        const owner = db.selectObject('SELECT phase, checkpointVersion FROM termContentOptimizationJobs WHERE jobId = $jobId', {$jobId: job.jobId});
        if (owner?.phase !== job.phase || owner.checkpointVersion !== job.checkpointVersion ||
        this._getOnlineContentOptimizationTarget(job) === null) {
            throw new Error('Content repack stage owner changed');
        }
        try {
            db.exec('BEGIN IMMEDIATE');
            for (const file of files) {
                this.sealOnlineContentStorageFile(job.jobId, file.fileId, file.byteLength, file.sha256);
            }
            db.exec('COMMIT');
        } catch (error) {
            if (this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) === 1) { throw error; }
            try {
                db.exec('ROLLBACK');
            } catch (rollbackError) {
                this._onlineContentPublicationRecoveryRequired = true;
                const errors = [toError(error), toError(rollbackError)];
                this._quarantineBulkImportConnection(errors);
                throw new AggregateError(errors, 'Content repack stage rollback could not be confirmed');
            }
            throw error;
        }
    }

    /**
     * Owns optional I/O caches separately from successful foreground reads.
     * @returns {OnlineContentReadResources}
     */
    createOnlineContentOptimizationReadResources() {
        return {physicalFiles: new TermContentPhysicalFileStore(), windows: new Map(), manifests: new Map()};
    }

    /**
     * Pins one immutable root for bounded background discovery and canonical
     * input streaming. close() stops admission and joins started private I/O
     * before releasing the lease; foreground reads never await this source.
     * @param {{dictionaryTitle: string, dictionaryGeneration: string}} job
     * @param {AbortSignal} signal
     * @param {OnlineContentReadResources} [readResources]
     * @returns {{source: import('./term-content-optimization-candidate-source.js').CandidateFrameSource, snapshot: Readonly<OnlineContentRootSnapshot>, target: {title: string, termRecordStorageName: string, generation: string}, readFrameChunks: (identity: import('./term-content-layout.js').FrameIdentity) => AsyncGenerator<Uint8Array>, close: () => Promise<void>}}
     * @throws {Error} If lifecycle or target ownership is unavailable.
     */
    acquireOnlineContentOptimizationSource(job, signal, readResources = this.createOnlineContentOptimizationReadResources()) {
        this._assertOnlineContentStepSignal(signal);
        this._assertOnlineContentMutationReady();
        if (this._isOpening) { throw new Error('Content optimization must wait for database startup'); }
        const target = this._getOnlineContentOptimizationTarget(job);
        if (target === null) { throw new Error('Online content optimization target generation is no longer current'); }
        const state = this.getOnlineContentStorageState();
        const snapshots = this._onlineContentSnapshots;
        if (state.epoch === 0 || snapshots === null) { throw new Error('Immutable content storage must be activated before discovery'); }
        const lease = snapshots.acquire();
        const snapshot = Object.freeze({rootId: state.rootId, epoch: lease.root.epoch, logicalHighWater: lease.root.logicalHighWater});
        let closed = false;
        /** @type {Promise<void>|null} */
        let closePromise = null;
        /** @type {Set<Promise<unknown>>} */
        const inFlight = new Set();
        let cachedTargetDb = this._requireDb();
        let cachedTargetChanges = this._getDbTotalChanges(cachedTargetDb);
        let cachedTarget = target;
        /**
         * @throws {Error} If optional ownership was preempted or replaced.
         */
        const assertCurrent = () => {
            this._assertOnlineContentStepSignal(signal);
            if (closed) { throw new Error('Content optimization read source is closed'); }
            this._assertOnlineContentMutationReady();
            const currentDb = this._requireDb();
            const currentChanges = this._getDbTotalChanges(currentDb);
            if (currentChanges === null || currentDb !== cachedTargetDb || currentChanges !== cachedTargetChanges) {
                cachedTarget = this._getOnlineContentOptimizationTarget(job);
                cachedTargetDb = currentDb;
                cachedTargetChanges = currentChanges;
            }
            if (cachedTarget === null) {
                throw new Error('Online content optimization target generation is no longer current');
            }
        };
        /**
         * @template T
         * @param {() => Promise<T>} callback
         * @returns {Promise<T>}
         */
        const runOwned = (callback) => {
            try {
                assertCurrent();
            } catch (error) {
                return Promise.reject(error);
            }
            const operation = Promise.resolve().then(async () => {
                assertCurrent();
                const result = await callback();
                assertCurrent();
                return result;
            });
            inFlight.add(operation);
            void operation.finally(() => { inFlight.delete(operation); }).catch(() => {});
            return operation;
        };
        /** @type {import('./term-content-optimization-candidate-source.js').CandidateFrameSource} */
        const source = {
            logicalHighWater: snapshot.logicalHighWater,
            assertCurrent,
            readSlice: (offset, length) => runOwned(async () => await this._readOnlineContentLogicalSlice(offset, length, snapshot, readResources)),
            describe: (identity) => runOwned(async () => {
                const description = await this._describeOnlineContentFrame(identity, snapshot, readResources);
                if (description === null) { throw new Error('Immutable content frame metadata is unavailable'); }
                const {frame} = description;
                // Dictionary generation is the durable logical owner. Unrelated
                // appends change the root ID without changing physical bytes.
                const physicalKey = description.physicalKey.slice(description.physicalKey.indexOf(':') + 1);
                return {identity: {...identity},
                    physicalKey,
                    storedLength: frame.storedLength,
                    codecId: frame.codecId,
                    envelope: frame.envelope,
                    decodedLength: frame.decodedLength,
                    decodedDigest: frame.decodedDigest};
            }),
            findOverride: (query) => runOwned(async () => {
                return await this._findOnlineContentFrameOverride(query, snapshot, readResources);
            }),
        };
        const physicalFiles = readResources.physicalFiles;
        const describeFrame = this._describeOnlineContentFrame.bind(this);
        /**
         * @param {import('./term-content-layout.js').FrameIdentity} identity
         * @yields {Uint8Array} Private input chunks for the independent codec worker.
         */
        const readFrameChunks = async function *readFrameChunks(identity) {
            const description = await runOwned(async () => await describeFrame(identity, snapshot, readResources));
            if (description === null) { throw new Error('Immutable content frame metadata is unavailable'); }
            for (const span of description.frame.spans) {
                const file = description.rootWindow.fileLocators.get(span.fileId);
                if (typeof file === 'undefined') { throw new TermContentIntegrityError('Private content frame file closure is missing'); }
                for (let cursor = 0; cursor < span.length; cursor += 4 * 1024 * 1024) {
                    const count = Math.min(4 * 1024 * 1024, span.length - cursor);
                    yield await runOwned(async () => await physicalFiles.readSlice(file, span.physicalOffset + cursor, count));
                }
            }
        };
        return {source,
            snapshot,
            target: {title: target.title, termRecordStorageName: this._getSummaryTermRecordStorageName(target.summary, target.title), generation: job.dictionaryGeneration},
            readFrameChunks,
            close: () => {
                if (closePromise !== null) { return closePromise; }
                closed = true;
                closePromise = Promise.allSettled(inFlight).then(() => { lease.release(); });
                return closePromise;
            }};
    }

    /**
     * Job identity keeps its original import label. A rename preserves the
     * storage generation, so resolve the current successful owner by generation
     * rather than turning valid resumable work into a stale-title verdict.
     * SQL failures remain transient; an absent or ambiguous generation is not
     * permission to operate on a replacement imported under the old name.
     * @param {{dictionaryTitle: string, dictionaryGeneration: string}} job
     * @returns {{title: string, summary: Record<string, unknown>}|null}
     * @throws {Error} If generation metadata is ambiguous or cannot be read.
     */
    _getOnlineContentOptimizationTarget(job) {
        const db = this._requireDb();
        /**
         * @param {Record<string, unknown>|undefined} row
         * @returns {{title: string, summary: Record<string, unknown>}|null}
         */
        const parseTarget = (row) => {
            if (typeof row === 'undefined') { return null; }
            const title = this._asString(row.title);
            const parsed = /** @type {unknown} */ (this._safeParseJson(this._asString(row.summaryJson), null));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return null; }
            const summary = /** @type {Record<string, unknown>} */ (parsed);
            if (summary.importSuccess !== true || this._getSummaryStorageGenerationId(summary, title) !== job.dictionaryGeneration) { return null; }
            return {title, summary};
        };
        const named = parseTarget(db.selectObject('SELECT title, summaryJson FROM dictionaries WHERE title = $title', {$title: job.dictionaryTitle}));
        if (named !== null) { return named; }
        const rows = db.selectObjects('SELECT title, summaryJson FROM dictionaries WHERE json_extract(CASE WHEN json_valid(summaryJson) THEN summaryJson ELSE \'{}\' END, \'$.storageGenerationId\') = $generation LIMIT 2', {$generation: job.dictionaryGeneration});
        const matches = rows.map(parseTarget).filter((target) => target !== null);
        if (matches.length > 1) { throw new Error('Online content storage generation has multiple installed owners'); }
        return matches[0] ?? null;
    }

    /**
     * Owns legacy proof reads without publishing a reader root or touching
     * foreground caches. Recheck this same ownership inside root publication.
     * @param {{dictionaryTitle: string, dictionaryGeneration: string}} job
     * @param {AbortSignal} signal
     * @param {() => void} assertOwned
     * @returns {import('./term-content-legacy-eligibility.js').LegacyEligibilitySource}
     * @throws {Error} If the original dictionary generation or storage is no longer current.
     */
    _createLegacyOptimizationEligibilitySource(job, signal, assertOwned) {
        const target = this._getOnlineContentOptimizationTarget(job);
        if (target === null) { throw new Error('Legacy eligibility target generation changed'); }
        const storageName = this._getSummaryTermRecordStorageName(target.summary, target.title);
        return this._termContentStore.createLegacyEligibilitySource(() => {
            this._assertOnlineContentStepSignal(signal);
            assertOwned();
            const current = this._getOnlineContentOptimizationTarget(job);
            if (current === null ||
            this._getSummaryTermRecordStorageName(current.summary, current.title) !== storageName) {
                throw new Error('Legacy eligibility target generation or record storage changed');
            }
        });
    }

    /**
     * Reads one bounded record/artifact discovery page without foreground caches.
     * The controller persists progress once each read-only page is inspected.
     * @param {{jobId: string, dictionaryTitle: string, dictionaryGeneration: string, checkpointVersion: number}} job
     * @param {unknown} cursor
     * @param {AbortSignal} signal
     * @param {boolean} [legacyProbe]
     * @returns {Promise<import('./term-content-optimization-controller.js').DiscoveryPage>}
     * @throws {Error} If owner, generation, cursor or admitted metadata changes.
     */
    async readOnlineContentOptimizationDiscoveryPage(job, cursor, signal, legacyProbe = false) {
        const db = this._requireDb();
        const assertCurrent = () => {
            this._assertOnlineContentStepSignal(signal);
            this._assertOnlineContentMutationReady();
            const owner = db.selectObject('SELECT dictionaryTitle, dictionaryGeneration, checkpointVersion, phase FROM termContentOptimizationJobs WHERE jobId = $jobId', {$jobId: job.jobId});
            if (!owner || owner.dictionaryTitle !== job.dictionaryTitle || owner.dictionaryGeneration !== job.dictionaryGeneration ||
            owner.checkpointVersion !== job.checkpointVersion || owner.phase !== 'discover') {
                throw new Error('Online content discovery checkpoint owner is stale');
            }
            const target = this._getOnlineContentOptimizationTarget(job);
            if (target === null) { throw new Error('Online content discovery target generation changed'); }
            return target;
        };
        const target = assertCurrent();
        if (this._isOpening) { throw new Error('Content discovery must wait for startup reconciliation'); }
        const storageName = this._getSummaryTermRecordStorageName(target.summary, target.title);
        /** @type {'records'|'artifact'|'done'} */
        let stage = 'records';
        /** @type {import('./term-record-opfs-store.js').ContentReferenceCursor|null} */
        let referenceCursor = null;
        let blockRangeRows = MAX_BLOCK_DISCOVERY_REFERENCES;
        if (cursor !== null) {
            const cursorJson = JSON.stringify(cursor);
            const persistedStage = cursor && typeof cursor === 'object' ? /** @type {unknown} */ (Reflect.get(cursor, 'stage')) : null;
            if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor) || typeof cursorJson !== 'string' || cursorJson.length > 16384 ||
            Reflect.get(cursor, 'version') !== 1 || typeof persistedStage !== 'string' || !['records', 'artifact', 'done'].includes(persistedStage) ||
            typeof Reflect.get(cursor, 'storageName') !== 'string') {
                throw new TypeError('Invalid bounded discovery cursor');
            }
            const savedBlockRows = /** @type {unknown} */ (Reflect.get(cursor, 'blockRangeRows'));
            if (typeof savedBlockRows !== 'undefined') {
                if (typeof savedBlockRows !== 'number' || !Number.isSafeInteger(savedBlockRows) || savedBlockRows < 64 || savedBlockRows > MAX_BLOCK_DISCOVERY_REFERENCES) {
                    throw new TypeError('Invalid discovery block-range size');
                }
                blockRangeRows = savedBlockRows;
            }
            stage = /** @type {'records'|'artifact'|'done'} */ (persistedStage);
            const previousStorageName = /** @type {unknown} */ (Reflect.get(cursor, 'storageName'));
            if (previousStorageName === storageName) {
                const persistedReferenceCursor = /** @type {unknown} */ (Reflect.get(cursor, 'referenceCursor'));
                referenceCursor = persistedReferenceCursor === null ?
null :
                    copyContentReferenceCursor(persistedReferenceCursor, storageName, job.dictionaryGeneration);
            } else if (stage === 'records') {
                // A physical shard rename preserves logical generation. Replay
                // discovery from its start; unique frame checkpoints are exact.
                referenceCursor = null;
            }
        }
        /**
         * @param {'records'|'artifact'|'done'} nextStage
         * @param {import('./term-record-opfs-store.js').ContentReferenceCursor|null} [nextReferenceCursor]
         * @param {number} [nextBlockRows]
         * @returns {{version: number, stage: 'records'|'artifact'|'done', storageName: string, referenceCursor: import('./term-record-opfs-store.js').ContentReferenceCursor|null, blockRangeRows?: number}}
         */
        const nextCursor = (nextStage, nextReferenceCursor = null, nextBlockRows = MAX_BLOCK_DISCOVERY_REFERENCES) => ({version: 1,
            stage: nextStage,
            storageName,
            referenceCursor: nextReferenceCursor,
            ...(nextBlockRows < MAX_BLOCK_DISCOVERY_REFERENCES ? {blockRangeRows: nextBlockRows} : {})});
        if (stage === 'done') { return {items: [], cursor: nextCursor('done'), done: true}; }
        if (stage === 'artifact') {
            const row = db.selectObject('SELECT contentOffset, contentLength, contentDictName, uncompressedLength FROM sharedGlossaryArtifacts WHERE dictionary = $dictionary', {$dictionary: target.title});
            const artifact = typeof row === 'undefined' ?
null :
{contentOffset: this._asNumber(row.contentOffset, -1),
    contentLength: this._asNumber(row.contentLength, -1),
    contentDictName: this._asString(row.contentDictName),
    uncompressedLength: this._asNumber(row.uncompressedLength, -1)};
            return {items: artifact === null ? [] : [{kind: 'artifact', artifact}], cursor: nextCursor('done'), done: true};
        }
        const page = await this._termRecordStore.iterateContentReferences(storageName, job.dictionaryGeneration, referenceCursor, {
            byteBudget: 262144,
            maxReferences: 64,
            signal,
            ...(legacyProbe ?
{skipSelector: skipLegacyEligibilitySelector} :
                {maxBlockReferences: blockRangeRows}),
            isGenerationCurrent: () => this._getOnlineContentOptimizationTarget({dictionaryTitle: target.title,
                dictionaryGeneration: job.dictionaryGeneration}) !== null,
        });
        const currentTarget = assertCurrent();
        if (this._getSummaryTermRecordStorageName(currentTarget.summary, currentTarget.title) !== storageName) {
            throw new Error('Online content discovery physical record storage changed');
        }
        const resume = page.cursorAfterBlockReference;
        const pageLimit = resume && !legacyProbe ? blockRangeRows : 64;
        if (page.references.length > pageLimit || (!page.done && page.cursor === null)) {
            throw new Error('Content discovery iterator exceeded its bounded page contract');
        }
        const items = page.references.filter((reference) => reference.entryContentOffset !== -1 &&
        reference.entryContentLength !== -1 && reference.entryContentLength !== 0)
            .map((reference) => ({kind: /** @type {const} */ ('reference'), reference: {...reference}}));
        const nextBlockRows = resume ? blockRangeRows * 2 : MAX_BLOCK_DISCOVERY_REFERENCES;
        const complete = {items, cursor: nextCursor(page.done ? 'artifact' : 'records', page.cursor, nextBlockRows), done: false};
        if (!resume) { return complete; }
        if (legacyProbe || page.references.length === 0) { throw new Error('Unexpected immutable block range'); }
        return {...complete,
            resumeAfterBlockReference: (/** @type {number} */ recordId) => {
                // Dense frames may hit the checkpoint budget in the first part
                // of a range. Shrink subsequent reads to about twice that
                // useful prefix, then expand when the full range is consumed.
                const consumed = recordId - page.references[0].recordId + 1;
                return nextCursor('records', resume(recordId), Math.max(64, consumed * 2));
            }};
    }

    /**
     * Records a bounded unique-frame discovery page and advances its job cursor
     * in one short transaction. Source reads and hashing finish before admission.
     * @param {{job: {jobId: string, dictionaryTitle: string, dictionaryGeneration: string, strategyVersion: string, phase: string, cursor: unknown, checkpoint: unknown, expectedCheckpointVersion: number}, frames: import('./term-content-optimization-checkpoint.js').OnlineContentFrameDescriptor[]}} page
     * @returns {number} The committed checkpoint version.
     * @throws {Error} If ownership, generation, admission or immutable metadata changed.
     */
    recordOnlineContentOptimizationFramePage(page) {
        if (page?.job?.phase !== 'discover') { throw new TypeError('Invalid online content frame checkpoint phase'); }
        return this.checkpointOnlineContentOptimizationJob(page);
    }

    /**
     * Commits a controller transition with bounded file intents, observations
     * and unique frame rows. No OPFS operation occurs inside this transaction.
     * @param {{job: {jobId: string, dictionaryTitle: string, dictionaryGeneration: string, strategyVersion: string, phase: string, cursor: unknown, checkpoint: unknown, expectedCheckpointVersion: number, retryAfter?: number|null}, frames: import('./term-content-optimization-checkpoint.js').OnlineContentFrameDescriptor[], reserveFileIds?: string[], sealedFiles?: Array<{fileId: string, byteLength: number, sha256: string}>}} page
     * @returns {number} The committed checkpoint version.
     * @throws {Error} If storage metadata, ownership or publication is invalid.
     */
    checkpointOnlineContentOptimizationJob(page) {
        this._assertOnlineContentMutationReady();
        if (!page || typeof page !== 'object' || !page.job ||
        !Array.isArray(page.frames) || page.frames.length > ONLINE_CONTENT_FRAME_PAGE_ROWS ||
        !Number.isSafeInteger(page.job.expectedCheckpointVersion) || page.job.expectedCheckpointVersion < 0) {
            throw new TypeError('Invalid online content frame checkpoint page');
        }
        const {job, reserveFileIds = [], sealedFiles = []} = page;
        if (!Array.isArray(reserveFileIds) || reserveFileIds.length > 16 || new Set(reserveFileIds).size !== reserveFileIds.length ||
        reserveFileIds.some((id) => typeof id !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(id)) ||
        !Array.isArray(sealedFiles) || sealedFiles.length > 16 || new Set(sealedFiles.map((file) => file.fileId)).size !== sealedFiles.length) {
            throw new TypeError('Invalid online content checkpoint file effects');
        }
        /** @type {Map<number, import('./term-content-optimization-checkpoint.js').OnlineContentFrameCheckpoint>} */
        const unique = new Map();
        let metadataBytes = 0;
        for (const frame of page.frames) {
            const row = encodeOnlineContentFrameCheckpoint(frame);
            const prior = unique.get(row.sequence);
            if (prior) {
                if (prior.metadataJson !== row.metadataJson) { throw new Error('Conflicting references to one logical frame'); }
                continue;
            }
            metadataBytes += this._textEncoder.encode(row.metadataJson).byteLength;
            if (metadataBytes > ONLINE_CONTENT_FRAME_PAGE_BYTES) { throw new RangeError('Frame page metadata exceeds admission'); }
            unique.set(row.sequence, row);
        }
        const rows = [...unique.values()];
        const db = this._requireDb();
        if (this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) !== 1) {
            throw new Error('Online content frame checkpoint requires transaction ownership');
        }
        const cursorJson = JSON.stringify(job.cursor);
        const checkpointJson = JSON.stringify(job.checkpoint);
        /**
         * @param {import('./term-content-optimization-checkpoint.js').OnlineContentFrameCheckpoint} expected
         * @returns {boolean}
         */
        const matchesFrame = (expected) => {
            const stored = db.selectObject(
                'SELECT kind, fileId, byteOffset, byteLength, sha256, metadataJson FROM termContentOptimizationCheckpoints WHERE jobId = $jobId AND sequence = $sequence',
                {$jobId: job.jobId, $sequence: expected.sequence},
            );
            if (typeof stored === 'undefined' || stored.kind !== 'frame' || stored.fileId !== null ||
            stored.byteOffset !== expected.byteOffset || stored.byteLength !== expected.byteLength || stored.sha256 !== expected.sha256) { return false; }
            if (stored.metadataJson === expected.metadataJson) { return true; }
            // A job may replay the same durable frame after a software upgrade.
            const frame = decodeOnlineContentFrameCheckpoint({
                sequence: expected.sequence,
                byteOffset: stored.byteOffset,
                byteLength: stored.byteLength,
                sha256: stored.sha256,
                metadataJson: stored.metadataJson,
            });
            return encodeOnlineContentFrameCheckpoint(frame).metadataJson === expected.metadataJson;
        };
        /**
         * @returns {boolean}
         */
        const matchesReceipt = () => {
            const receipt = db.selectObject('SELECT dictionaryTitle, dictionaryGeneration, strategyVersion, phase, checkpointVersion, cursorJson, checkpointJson, retryAfter FROM termContentOptimizationJobs WHERE jobId = $jobId', {$jobId: job.jobId});
            return typeof receipt !== 'undefined' && receipt.dictionaryTitle === job.dictionaryTitle &&
            receipt.dictionaryGeneration === job.dictionaryGeneration && receipt.strategyVersion === job.strategyVersion &&
            receipt.phase === job.phase && receipt.checkpointVersion === job.expectedCheckpointVersion + 1 &&
            receipt.cursorJson === cursorJson && receipt.checkpointJson === checkpointJson &&
            receipt.retryAfter === (job.retryAfter ?? null) && rows.every(matchesFrame) &&
            reserveFileIds.every((fileId) => {
                const file = db.selectObject('SELECT path, ownerJobId, state FROM termContentStorageFiles WHERE fileId = $fileId', {$fileId: fileId});
                return file?.path === 'manabitan-online-content-v1/' + fileId + '.bin' && file.ownerJobId === job.jobId && file.state === 'intent';
            }) && sealedFiles.every((expected) => {
                const file = db.selectObject('SELECT ownerJobId, state, byteLength, sha256 FROM termContentStorageFiles WHERE fileId = $fileId', {$fileId: expected.fileId});
                return file?.ownerJobId === job.jobId && file.state === 'staged' && file.byteLength === expected.byteLength && file.sha256 === expected.sha256;
            });
        };
        let commitAttempted = false;
        try {
            db.exec('BEGIN IMMEDIATE');
            this._assertOnlineContentMutationReady();
            const owner = db.selectObject('SELECT dictionaryTitle, dictionaryGeneration, strategyVersion, phase, checkpointVersion FROM termContentOptimizationJobs WHERE jobId = $jobId', {$jobId: job.jobId});
            if (typeof owner === 'undefined' || owner.dictionaryTitle !== job.dictionaryTitle ||
            owner.dictionaryGeneration !== job.dictionaryGeneration || owner.strategyVersion !== job.strategyVersion ||
            (rows.length > 0 && owner.phase !== 'discover') || owner.checkpointVersion !== job.expectedCheckpointVersion) {
                throw new Error('Online content frame checkpoint is stale or has a different owner');
            }
            if (['discover', 'sample', 'train', 'recompress'].includes(job.phase) && this._getOnlineContentOptimizationTarget(job) === null) {
                throw new Error('Online content optimization target generation is no longer current');
            }
            for (const row of rows) {
                const prior = db.selectValue(
                    'SELECT 1 FROM termContentOptimizationCheckpoints WHERE jobId = $jobId AND sequence = $sequence',
                    {$jobId: job.jobId, $sequence: row.sequence},
                );
                if (this._asNumber(prior, 0) === 1) {
                    if (!matchesFrame(row)) { throw new Error('Frame descriptor conflicts with its immutable checkpoint'); }
                    continue;
                }
                db.exec({sql: 'INSERT INTO termContentOptimizationCheckpoints(jobId, sequence, kind, fileId, byteOffset, byteLength, sha256, metadataJson) VALUES ($jobId, $sequence, \'frame\', NULL, $byteOffset, $byteLength, $sha256, $metadataJson)',
                    bind: {$jobId: job.jobId, $sequence: row.sequence, $byteOffset: row.byteOffset, $byteLength: row.byteLength, $sha256: row.sha256, $metadataJson: row.metadataJson}});
            }
            for (const fileId of reserveFileIds) { this.reserveOnlineContentStorageFile(job.jobId, fileId); }
            for (const file of sealedFiles) {
                this.sealOnlineContentStorageFile(job.jobId, file.fileId, file.byteLength, file.sha256);
            }
            const version = this.saveOnlineContentOptimizationJob(job);
            commitAttempted = true;
            db.exec('COMMIT');
            if (['completed', 'no-gain', 'failed'].includes(job.phase) && this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) === 1) {
                try {
                    const freelistPages = this._asNumber(db.selectValue('PRAGMA freelist_count'), 0);
                    if (freelistPages >= 16) {
                        db.exec('VACUUM');
                    }
                } catch (_) { /* A failed VACUUM must not suppress the WAL checkpoint. */ }
                try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) { /* Best-effort WAL compaction. */ }
            }
            return version;
        } catch (error) {
            if (this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) === 1) {
                if (commitAttempted) {
                    try {
                        if (matchesReceipt()) {
                            return job.expectedCheckpointVersion + 1;
                        }
                    } catch (_) { /* Optional receipt reads can retry from durable job state. */ }
                }
                throw error;
            }
            try { db.exec('ROLLBACK'); } catch (rollbackError) {
                this._onlineContentPublicationRecoveryRequired = true;
                const errors = [toError(error), toError(rollbackError)];
                this._quarantineBulkImportConnection(errors);
                throw new AggregateError(errors, 'Online content frame checkpoint rollback could not be confirmed');
            }
            throw error;
        }
    }

    /**
     * Keyset pages are bounded by rows and encoded metadata bytes. No full frame
     * table is loaded, including when repeated references replay at admission.
     * @param {string} jobId
     * @param {{nextLogicalOffset: number}|null} [cursor]
     * @param {number} [limit]
     * @returns {{frames: import('./term-content-optimization-checkpoint.js').OnlineContentFrameDescriptor[], cursor: {nextLogicalOffset: number}|null, hasMore: boolean}}
     * @throws {Error} If optional checkpoint metadata or its cursor is invalid.
     */
    getOnlineContentOptimizationFramePage(jobId, cursor = null, limit = 128) {
        if (typeof jobId !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(jobId) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > ONLINE_CONTENT_FRAME_PAGE_ROWS ||
        (cursor !== null && (!cursor || !Number.isSafeInteger(cursor.nextLogicalOffset) || cursor.nextLogicalOffset < 0))) {
            throw new TypeError('Invalid online content frame page cursor');
        }
        const rows = this._requireDb().selectObjects(
            'SELECT sequence, byteOffset, byteLength, sha256, length(CAST(metadataJson AS BLOB)) AS metadataBytes, CASE WHEN length(CAST(metadataJson AS BLOB)) <= $rowBytes THEN metadataJson ELSE NULL END AS metadataJson FROM termContentOptimizationCheckpoints WHERE jobId = $jobId AND kind = \'frame\' AND sequence > $after ORDER BY sequence LIMIT $limit',
            {$rowBytes: ONLINE_CONTENT_FRAME_ROW_BYTES, $jobId: jobId, $after: cursor?.nextLogicalOffset ?? -1, $limit: limit + 1},
        );
        /** @type {import('./term-content-optimization-checkpoint.js').OnlineContentFrameDescriptor[]} */
        const frames = [];
        let metadataBytes = 0;
        for (const row of rows) {
            if (frames.length === limit) { break; }
            const bytes = this._asNumber(row.metadataBytes, -1);
            if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > ONLINE_CONTENT_FRAME_ROW_BYTES) { throw new Error('Optional frame checkpoint metadata exceeds admission'); }
            if (metadataBytes + bytes > ONLINE_CONTENT_FRAME_PAGE_BYTES) { break; }
            frames.push(decodeOnlineContentFrameCheckpoint({sequence: row.sequence, byteOffset: row.byteOffset, byteLength: row.byteLength, sha256: row.sha256, metadataJson: row.metadataJson}));
            metadataBytes += bytes;
        }
        const hasMore = frames.length < rows.length;
        const last = frames.at(-1);
        return {frames, cursor: hasMore && last ? {nextLogicalOffset: last.identity.logicalOffset} : null, hasMore};
    }

    /**
     * @param {string} jobId
     * @returns {boolean} Whether the job still owns files or retired-file receipts.
     */
    _hasUnreclaimedOnlineContentFiles(jobId) {
        return this._requireDb().selectValue(`
            SELECT 1 FROM termContentStorageFiles
                WHERE ownerJobId = $jobId AND state IN ('intent', 'staged', 'retired', 'deleting')
            UNION ALL SELECT 1 FROM termContentOptimizationCheckpoints
                WHERE jobId = $jobId AND kind = 'retired-file'
            LIMIT 1
        `, {$jobId: jobId}) === 1;
    }

    /**
     * @param {string} title
     * @returns {string|null} The generation currently mapped by this database owner.
     */
    getLoadedDictionaryGeneration(title) {
        const name = this._termRecordStorageNameByDictionary.get(title);
        return typeof name === 'string' ? this._termRecordGenerationByStorage.get(name) ?? null : null;
    }

    /**
     * Reads only committed maintenance state and already-loaded index health.
     * @param {string} dictionaryTitle
     * @returns {{dictionaryTitle: string, generationId: string|null, strategyVersion: string, phase: import('./term-content-optimization-controller.js').OptimizationPhase|null, indexReady: boolean, checkpointVersion?: number}}
     */
    getDictionaryMaintenanceStatus(dictionaryTitle) {
        const strategyVersion = ONLINE_CONTENT_OPTIMIZATION_STRATEGY_VERSION;
        const unavailable = {dictionaryTitle, generationId: null, strategyVersion, phase: null, indexReady: false};
        const db = this._db;
        if (db === null || this._isOpening || this._closingPromise !== null || this._purgingPromise !== null ||
        this._isBulkImportInProgress() || this._hasUnresolvedImportJournal() || this._onlineContentPublicationRecoveryRequired ||
        this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) !== 1) { return unavailable; }

        const rows = db.selectObjects('SELECT summaryJson FROM dictionaries WHERE title = $title LIMIT 2', {$title: dictionaryTitle});
        if (rows.length !== 1) { return unavailable; }
        const summary = /** @type {unknown} */ (this._safeParseJson(this._asString(rows[0].summaryJson), null));
        if (!summary || typeof summary !== 'object' || Array.isArray(summary) ||
        Reflect.get(summary, 'title') !== dictionaryTitle || Reflect.get(summary, 'importSuccess') !== true) { return unavailable; }

        const generationId = this._getSummaryStorageGenerationId(summary, dictionaryTitle);
        const storageName = this._getSummaryTermRecordStorageName(summary, dictionaryTitle);
        const job = db.selectObject(`
            SELECT jobId, phase, checkpointVersion FROM termContentOptimizationJobs
            WHERE dictionaryGeneration = $generationId AND strategyVersion = $strategyVersion
        `, {$generationId: generationId, $strategyVersion: strategyVersion});
        // A renamed dictionary keeps its generation and the original job title.
        let phase = /** @type {import('./term-content-optimization-controller.js').OptimizationPhase|null} */ (job?.phase ?? null);
        if ((phase === 'completed' || phase === 'no-gain' || phase === 'failed') &&
        (typeof job?.jobId !== 'string' || this._hasUnreclaimedOnlineContentFiles(job.jobId))) { phase = null; }
        const indexReady = this._termRecordStorageNameByDictionary.get(dictionaryTitle) === storageName &&
        this._termRecordGenerationByStorage.get(storageName) === generationId &&
        this._termRecordStore.isPersistentTermLookupIndexReady(storageName);
        const checkpointVersion = job?.checkpointVersion;
        const status = {dictionaryTitle, generationId, strategyVersion, phase, indexReady};
        if (phase !== null && typeof checkpointVersion === 'number' && Number.isSafeInteger(checkpointVersion) && checkpointVersion >= 0) {
            return {...status, checkpointVersion};
        }
        return status;
    }

    /**
     * Returns durable optimizer ownership before vanilla-codec eligibility is
     * considered. In particular, `reclaim` jobs must survive a successful
     * codec cutover and resume after restart.
     * @param {boolean} [unfinishedOnly]
     * @returns {Array<{jobId: string, dictionaryTitle: string, dictionaryGeneration: string, strategyVersion: string, phase: string, cursor: unknown, checkpoint: unknown, checkpointVersion: number, retryAfter: number|null, updatedAt: number}>}
     */
    getOnlineContentOptimizationJobs(unfinishedOnly = false) {
        const rows = this._requireDb().selectObjects(`
            SELECT jobId, dictionaryTitle, dictionaryGeneration, strategyVersion,
                phase, cursorJson, checkpointJson, checkpointVersion, retryAfter, updatedAt
            FROM termContentOptimizationJobs
            WHERE $unfinishedOnly = 0 OR phase NOT IN ('completed', 'no-gain', 'failed')
            ORDER BY CASE phase WHEN 'reclaim' THEN 0 WHEN 'recompress' THEN 1 ELSE 2 END,
                updatedAt ASC
        `, {$unfinishedOnly: unfinishedOnly ? 1 : 0});
        return rows.map((row) => ({
            jobId: this._asString(row.jobId),
            dictionaryTitle: this._asString(row.dictionaryTitle),
            dictionaryGeneration: this._asString(row.dictionaryGeneration),
            strategyVersion: this._asString(row.strategyVersion),
            phase: this._asString(row.phase),
            cursor: this._safeParseJson(this._asString(row.cursorJson), null),
            checkpoint: this._safeParseJson(this._asString(row.checkpointJson), null),
            checkpointVersion: this._asNumber(row.checkpointVersion, 0),
            retryAfter: this._asNullableNumber(row.retryAfter) ?? null,
            updatedAt: this._asNumber(row.updatedAt, 0),
        }));
    }

    /**
     * @returns {OnlineContentStorageState}
     * @throws {Error} If durable root identity cannot be established.
     */
    getOnlineContentStorageState() {
        const db = this._requireDb();
        if (this._onlineContentPublicationRecoveryRequired && this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) !== 1) {
            throw new Error('Online content root cannot adopt an unconfirmed SQLite transaction');
        }
        const state = db.selectObject(`
            SELECT activeEpoch, logicalHighWater, activeRootId
            FROM termContentStorageState WHERE singleton = 1
        `);
        if (typeof state === 'undefined') { throw new Error('Online content storage state is missing'); }
        const root = db.selectObject(`
            SELECT rootId, epoch, logicalHighWater, state, manifestJson
            FROM termContentStorageRoots WHERE rootId = $rootId
        `, {$rootId: this._asString(state.activeRootId)});
        if (typeof root === 'undefined' || this._asString(root.state) !== 'active' ||
        this._asNumber(root.epoch, -1) !== this._asNumber(state.activeEpoch, -2) ||
        this._asNumber(root.logicalHighWater, -1) !== this._asNumber(state.logicalHighWater, -2)) {
            throw new Error('Online content root publication metadata is inconsistent');
        }
        const result = {
            epoch: this._asNumber(state.activeEpoch, -1),
            logicalHighWater: this._asNumber(state.logicalHighWater, -1),
            rootId: this._asString(state.activeRootId),
            manifest: parseOnlineContentRootManifest(
                /** @type {unknown} */ (this._safeParseJson(this._asString(root.manifestJson), null)),
                this._asNumber(state.activeEpoch, -1),
                this._asNumber(state.logicalHighWater, -1),
            ),
        };
        if (result.epoch === 0) {
            this._onlineContentSnapshots = null;
            this._onlineContentSnapshotsRootId = null;
            this._onlineContentLayoutWindowCache.clear();
            this._onlineContentLayoutManifestCache.clear();
            this._onlineContentDictionaryCache.clear();
            this._onlineContentKnownLegacyRoot = !this._onlineContentPublicationRecoveryRequired;
            return result;
        }
        this._onlineContentKnownLegacyRoot = false;
        const snapshotRoot = {
            epoch: result.epoch,
            logicalHighWater: result.logicalHighWater,
            regions: result.manifest.regions,
        };
        if (this._onlineContentSnapshots === null) {
            this._onlineContentSnapshots = new ContentStorageSnapshots(snapshotRoot);
            this._onlineContentSnapshotsRootId = result.rootId;
        } else if (this._onlineContentSnapshotsRootId !== result.rootId) {
            this._onlineContentSnapshots.publish(this._onlineContentSnapshots.current, snapshotRoot);
            this._onlineContentSnapshotsRootId = result.rootId;
        } else if (this._onlineContentSnapshots.current.epoch !== result.epoch ||
        this._onlineContentSnapshots.current.logicalHighWater !== result.logicalHighWater) {
            throw new Error('Online content root identity changed without a new root ID');
        }
        return result;
    }

    /**
     * @param {import('@sqlite.org/sqlite-wasm').Database} db
     * @returns {bigint|null}
     */
    _getDbTotalChanges(db) {
        if (typeof db.changes !== 'function') { return null; }
        try {
            return db.changes(true, true);
        } catch (_) {
            return null;
        }
    }

    /**
     * Loads a bounded region window and the exact external frame-owner closure.
     * Directory entries are compact; no unrelated frame map or pack is read.
     * @param {number} logicalOffset
     * @param {{rootId: string, epoch: number, logicalHighWater: number}|null} [snapshot]
     * @param {OnlineContentReadResources|null} [readResources]
     * @returns {Promise<OnlineContentLayoutWindow|null>}
     */
    async getOnlineContentLayoutWindow(logicalOffset, snapshot = null, readResources = null) {
        const windowCache = readResources?.windows ?? this._onlineContentLayoutWindowCache;
        const manifestCache = readResources?.manifests ?? this._onlineContentLayoutManifestCache;
        if (!Number.isSafeInteger(logicalOffset) || logicalOffset < 0) { throw new RangeError('Invalid logical content offset'); }
        const db = this._requireDb();
        const state = snapshot ?? this.getOnlineContentStorageState();
        const totalChanges = this._getDbTotalChanges(db);
        const cachedRoot = this._onlineContentParsedRootCache;
        let regions;
        if (
            totalChanges !== null &&
            cachedRoot !== null &&
            cachedRoot.db === db &&
            cachedRoot.totalChanges === totalChanges &&
            cachedRoot.rootId === state.rootId &&
            cachedRoot.epoch === state.epoch &&
            cachedRoot.logicalHighWater === state.logicalHighWater
        ) {
            if (state.epoch === 0) { return null; }
            regions = cachedRoot.regions;
            if (logicalOffset >= state.logicalHighWater) {
                throw new Error('Online content root does not cover the logical content address');
            }
        } else {
            const root = db.selectObject(
                'SELECT epoch, logicalHighWater, state, manifestJson FROM termContentStorageRoots WHERE rootId = $rootId',
                {$rootId: state.rootId},
            );
            if (typeof root === 'undefined' || this._asNumber(root.epoch, -1) !== state.epoch ||
            this._asNumber(root.logicalHighWater, -1) !== state.logicalHighWater ||
            !['active', 'retired'].includes(this._asString(root.state))) {
                throw new Error('Online content snapshot metadata changed while leased');
            }
            const directory = parseOnlineContentRootManifest(/** @type {unknown} */ (this._safeParseJson(this._asString(root.manifestJson), null)), state.epoch, state.logicalHighWater);
            if (state.epoch === 0) {
                if (totalChanges !== null) {
                    this._onlineContentParsedRootCache = {db, totalChanges, rootId: state.rootId, epoch: 0, logicalHighWater: state.logicalHighWater, regions: []};
                }
                return null;
            }
            regions = directory.regions;
            if (regions.length === 0) { throw new Error('Online content region directory is empty'); }
            let previousEnd = 0;
            for (const region of regions) {
                if (!region || !Number.isSafeInteger(region.logicalStart) || region.logicalStart !== previousEnd ||
                !Number.isSafeInteger(region.logicalLength) || region.logicalLength <= 0 ||
                region.logicalLength > 128 * 1024 * 1024 || previousEnd > Number.MAX_SAFE_INTEGER - region.logicalLength) {
                    throw new Error('Online content root intervals are invalid');
                }
                previousEnd += region.logicalLength;
            }
            if (previousEnd !== state.logicalHighWater) {
                throw new Error('Online content root does not cover the logical content address');
            }
            if (totalChanges !== null) {
                this._onlineContentParsedRootCache = {db, totalChanges, rootId: state.rootId, epoch: state.epoch, logicalHighWater: state.logicalHighWater, regions};
            }
            if (logicalOffset >= previousEnd) {
                throw new Error('Online content root does not cover the logical content address');
            }
        }
        /**
         * @param {number} offset
         * @returns {number}
         */
        const findRegion = (offset) => {
            let first = 0;
            let last = regions.length;
            while (first < last) {
                const middle = first + Math.floor((last - first) / 2);
                if (regions[middle].logicalStart <= offset) {
                    first = middle + 1;
                } else {
                    last = middle;
                }
            }
            return first - 1;
        };
        const selectedIndex = findRegion(logicalOffset);
        const cacheKey = state.rootId + ':' + regions[selectedIndex].regionId;
        const cached = windowCache.get(cacheKey);
        if (typeof cached !== 'undefined') { return cached; }
        const selected = regions.slice(selectedIndex, selectedIndex + 2);
        const manifests = await joinPromises(selected.map((region) => this._loadOnlineContentRegionManifest(state.rootId, region, manifestCache)));
        const firstOffset = selected[0].logicalStart;
        const lastRegion = selected[selected.length - 1];
        const lastOffset = lastRegion.logicalStart + lastRegion.logicalLength;
        /** @type {Set<number>} */
        const externalOwners = new Set();
        for (const manifest of manifests) {
            for (const removed of manifest.removed) {
                if (removed.frameLogicalOffset < firstOffset || removed.frameLogicalOffset >= lastOffset) {
                    externalOwners.add(removed.frameLogicalOffset);
                }
            }
        }
        // Nonoverlapping source frames permit only one owner crossing the
        // leading edge of a contiguous window. Do not recursively hydrate roots.
        if (externalOwners.size > 1) { throw new Error('Online content window has conflicting external frame owners'); }
        /** @type {import('./term-content-layout.js').Frame[]} */
        const externalFrames = [];
        for (const offset of externalOwners) {
            if (!Number.isSafeInteger(offset) || offset < 0 || offset >= firstOffset) {
                throw new Error('Online content external frame owner is invalid');
            }
            const ownerIndex = findRegion(offset);
            if (ownerIndex < 0) { throw new Error('Online content external frame owner has no region'); }
            const ownerRegion = regions[ownerIndex];
            const owner = await this._loadOnlineContentRegionManifest(state.rootId, ownerRegion, manifestCache);
            const frame = owner.blocks.find((candidate) => candidate.logicalOffset === offset - ownerRegion.logicalStart);
            if (typeof frame === 'undefined') { throw new Error('Online content crossing frame owner is missing'); }
            externalFrames.push({...frame, logicalOffset: offset});
        }
        const fileIds = new Set();
        const codecIds = new Set();
        for (const manifest of manifests) {
            for (const extent of manifest.extents) { fileIds.add(extent.fileId); }
            for (const frame of manifest.blocks) {
                fileIds.add(frame.fileId);
                codecIds.add(frame.codecId);
            }
        }
        for (const frame of externalFrames) {
            fileIds.add(frame.fileId);
            codecIds.add(frame.codecId);
        }
        const codecNames = [...codecIds];
        const codecRows = codecNames.length === 0 ?
[] :
db.selectObjects(
    'SELECT codecId, fileId, formatVersion, dictionaryBytes, dictionarySha256 FROM termContentStorageCodecs WHERE codecId IN (' + codecNames.map(() => '?').join(',') + ')',
    codecNames,
);
        if (codecRows.length !== codecNames.length) { throw new Error('Online content codec closure is incomplete'); }
        const codecs = codecRows.map((row) => {
            if (typeof row.codecId !== 'string' || typeof row.fileId !== 'string' || typeof row.formatVersion !== 'number' ||
            typeof row.dictionaryBytes !== 'number' || typeof row.dictionarySha256 !== 'string') {
                throw new TermContentIntegrityError('Active online content codec metadata has invalid field types');
            }
            return {codecId: row.codecId,
                fileId: row.fileId,
                formatVersion: row.formatVersion,
                dictionaryBytes: row.dictionaryBytes,
                dictionarySha256: row.dictionarySha256};
        });
        for (const codec of codecs) { fileIds.add(this._asString(codec.fileId)); }
        const names = [...fileIds];
        const rows = names.length === 0 ?
[] :
db.selectObjects(
    'SELECT fileId, path, byteLength, sha256 FROM termContentStorageFiles WHERE fileId IN (' + names.map(() => '?').join(',') + ") AND state IN ('active', 'retired')",
    names,
);
        if (rows.length !== names.length) { throw new Error('Online content physical file closure is incomplete'); }
        /** @type {Map<string, import('./term-content-physical-file-store.js').ContentPhysicalLocator>} */
        const fileLocators = new Map();
        const files = rows.map((row) => {
            const fileId = this._asString(row.fileId);
            const byteLength = this._asNumber(row.byteLength, -1);
            const locator = parseContentPhysicalFile({fileId, path: this._asString(row.path), byteLength});
            fileLocators.set(fileId, locator);
            return {fileId, byteLength, sha256: row.sha256 === null ? null : this._asString(row.sha256)};
        });
        const result = {rootId: state.rootId,
            epoch: state.epoch,
            fileLocators,
            resolverData: {manifests, externalFrames, files, physicalFiles: files.map((file) => ({...file})), codecs}};
        // Validate all metadata before caching. Data packs are never hashed here.
        const resolver = createContentLayoutResolver(result.resolverData);
        onlineContentWindowResolvers.set(result, resolver);
        if (windowCache.size >= 64) {
            const oldest = windowCache.keys().next().value;
            if (typeof oldest === 'string') { windowCache.delete(oldest); }
        }
        windowCache.set(cacheKey, result);
        return result;
    }

    /**
     * @param {string} rootId
     * @param {import('./term-content-storage-snapshots.js').ContentRootRegion} descriptor
     * @param {OnlineContentReadResources['manifests']} [cache]
     * @returns {Promise<import('./term-content-layout.js').Manifest>}
     * @throws {Error} If storage metadata, ownership or publication is invalid.
     */
    async _loadOnlineContentRegionManifest(rootId, descriptor, cache = this._onlineContentLayoutManifestCache) {
        const db = this._requireDb();
        const row = db.selectObject(
            'SELECT r.regionId, r.layoutId, r.logicalStart, r.logicalLength, l.version, l.manifestJson, l.manifestSha256 FROM termContentStorageRootLayouts r JOIN termContentStorageLayouts l ON l.layoutId = r.layoutId WHERE r.rootId = $rootId AND r.regionId = $regionId',
            {$rootId: rootId, $regionId: descriptor.regionId},
        );
        /**
         * @param {string} message
         * @returns {never}
         * @throws {TermContentIntegrityError} If immutable metadata is invalid.
         */
        const invalid = (message) => {
            const error = new TermContentIntegrityError(message);
            Reflect.set(error, 'layoutId', descriptor.layoutId);
            throw error;
        };
        if (typeof row === 'undefined' || this._asString(row.regionId) !== descriptor.regionId ||
        this._asString(row.layoutId) !== descriptor.layoutId || this._asNumber(row.logicalStart, -1) !== descriptor.logicalStart ||
        this._asNumber(row.logicalLength, -1) !== descriptor.logicalLength || this._asNumber(row.version, -1) !== 1) {
            invalid('Online content immutable region identity does not match its root');
        }
        const digest = this._asString(row.manifestSha256);
        const cached = cache.get(descriptor.layoutId);
        if (cached?.sha256 === digest) { return cached.manifest; }
        const json = this._asString(row.manifestJson);
        if (json.length > 1024 * 1024 || !/^[a-f0-9]{64}$/.test(digest)) {
            invalid('Online content immutable manifest identity is invalid');
        }
        if (!globalThis.crypto?.subtle) { throw new Error('Online content manifest hashing is temporarily unavailable'); }
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json)));
        if (Array.from(hash, (value) => value.toString(16).padStart(2, '0')).join('') !== digest) {
            invalid('Online content immutable manifest checksum is invalid');
        }
        const manifest = /** @type {import('./term-content-layout.js').Manifest|null} */ (/** @type {unknown} */ (this._safeParseJson(json, null)));
        if (!manifest || manifest.version !== 1 || manifest.regionId !== descriptor.regionId ||
        manifest.logicalStart !== descriptor.logicalStart || manifest.logicalLength !== descriptor.logicalLength ||
        !Array.isArray(manifest.extents) || !Array.isArray(manifest.blocks) || !Array.isArray(manifest.removed)) {
            invalid('Online content manifest does not match its region directory');
        }
        if (cache.size >= 64) {
            const oldest = cache.keys().next().value;
            if (typeof oldest === 'string') { cache.delete(oldest); }
        }
        cache.set(descriptor.layoutId, {sha256: digest, manifest});
        return manifest;
    }

    /**
     * Looks up the original frame identity before reading intervals which a
     * replacement may already have removed from the active logical layout.
     * @param {{kind: import('./term-content-layout.js').FrameIdentity['kind'], logicalOffset: number, recordLength: number, originalCodecId: string|null}} query
     * @param {OnlineContentRootSnapshot} snapshot
     * @param {OnlineContentReadResources|null} [readResources]
     * @returns {Promise<import('./term-content-layout.js').FrameIdentity|null>}
     */
    async _findOnlineContentFrameOverride(query, snapshot, readResources = null) {
        // Import-owned references may be read just beyond the leased root's
        // committed high-water mark. They still live in the staging store and
        // have no immutable frame metadata yet.
        if (!Number.isSafeInteger(query.logicalOffset) || query.logicalOffset < 0 ||
        query.logicalOffset >= snapshot.logicalHighWater) { return null; }
        const window = await this.getOnlineContentLayoutWindow(query.logicalOffset, snapshot, readResources);
        if (window === null) { throw new Error('Immutable content frame metadata is unavailable'); }
        /** @type {import('./term-content-layout.js').Frame|null} */
        let found = null;
        for (const manifest of window.resolverData.manifests) {
            const relative = query.logicalOffset - manifest.logicalStart;
            if (relative < 0 || relative >= manifest.logicalLength) { continue; }
            let first = 0;
            let last = manifest.blocks.length;
            while (first < last) {
                const middle = first + Math.floor((last - first) / 2);
                if (manifest.blocks[middle].logicalOffset < relative) {
                    first = middle + 1;
                } else {
                    last = middle;
                }
            }
            const candidate = manifest.blocks[first];
            if (candidate?.logicalOffset === relative) { found = {...candidate, logicalOffset: query.logicalOffset}; }
        }
        for (const candidate of window.resolverData.externalFrames) {
            if (candidate.logicalOffset === query.logicalOffset) { found = candidate; }
        }
        if (found === null) { return null; }
        if (found.kind !== query.kind || found.recordLength !== query.recordLength || found.originalCodecId !== query.originalCodecId) {
            throw new TermContentIntegrityError('Active frame override disagrees with its stable record identity');
        }
        return {kind: found.kind,
            logicalOffset: found.logicalOffset,
            recordLength: found.recordLength,
            sourceStoredLength: found.sourceStoredLength,
            originalCodecId: found.originalCodecId,
            expectedDecodedLength: found.expectedDecodedLength,
            originalEnvelope: found.originalEnvelope};
    }

    /**
     * Resolves and reads one immutable compressed block under its active root.
     * The returned bytes are owned, so physical file leases end after this
     * method settles and decode never touches logical cache state.
     * @param {{kind: 'block', logicalOffset: number, recordLength: number, sourceStoredLength: number, originalCodecId: string|null, expectedDecodedLength: number, originalEnvelope: 'mbc2'|'none'}} identity
     * @param {boolean} [allowRetry]
     * @returns {Promise<import('./term-content-block-store.js').TermContentResolvedFrame|null>}
     */
    async _resolveOnlineContentFrame(identity, allowRetry = true) {
        if (this._onlineContentSnapshots === null) {
            if (this._onlineContentKnownLegacyRoot && !this._onlineContentPublicationRecoveryRequired) {
                return null;
            }
            const state = this.getOnlineContentStorageState();
            if (state.epoch === 0 || this._onlineContentSnapshots === null) { return null; }
        }
        const snapshots = this._onlineContentSnapshots;
        if (snapshots === null || this._onlineContentSnapshotsRootId === null) { return null; }
        const lease = snapshots.acquire();
        const snapshot = {
            rootId: this._onlineContentSnapshotsRootId,
            epoch: lease.root.epoch,
            logicalHighWater: lease.root.logicalHighWater,
        };
        let transferred = false;
        try {
            const frame = await this._resolveOnlineContentFrameUnderSnapshot(identity, snapshot);
            if (frame === null) { return null; }
            transferred = true;
            return {...frame, release: () => lease.release()};
        } catch (error) {
            if (allowRetry) {
                let current;
                try {
                    current = this.getOnlineContentStorageState();
                } catch (reconcileError) {
                    // Do not let a stale physical CRC/layout error escape as
                    // authoritative while current-root identity is unknown.
                    throw new Error('Unable to reconcile online content root after a physical read failure', {cause: reconcileError});
                }
                if (current.rootId !== snapshot.rootId) {
                    // Keep the retry outside this catch. A transient/current
                    // corruption error must retain its own identity and type.
                    return await this._resolveOnlineContentFrame(identity, false);
                }
            }
            throw error;
        } finally {
            if (!transferred) { lease.release(); }
        }
    }

    /**
     * @param {import('./term-content-layout.js').FrameIdentity} identity
     * @param {OnlineContentRootSnapshot} snapshot
     * @returns {Promise<Omit<import('./term-content-block-store.js').TermContentResolvedFrame, 'release'>|null>}
     */
    async _resolveOnlineContentFrameUnderSnapshot(identity, snapshot) {
        const description = await this._describeOnlineContentFrame(identity, snapshot);
        if (description === null) { return null; }
        const {rootWindow, frame, physicalKey} = description;
        try {
            return await this._readOnlineContentResolvedFrame(rootWindow, frame, physicalKey);
        } catch (error) {
            if (error instanceof TermContentIntegrityError) { Reflect.set(error, 'physicalKey', physicalKey); }
            throw error;
        }
    }

    /**
     * Resolves immutable physical identity before payload or dictionary I/O.
     * @param {import('./term-content-layout.js').FrameIdentity} identity
     * @param {OnlineContentRootSnapshot} snapshot
     * @param {OnlineContentReadResources|null} [readResources]
     * @returns {Promise<{rootWindow: OnlineContentLayoutWindow, frame: import('./term-content-layout.js').ResolvedContentFrame, physicalKey: string}|null>}
     * @throws {Error} If current immutable metadata is invalid or unavailable.
     */
    async _describeOnlineContentFrame(identity, snapshot, readResources = null) {
        const rootWindow = await this.getOnlineContentLayoutWindow(identity.logicalOffset, snapshot, readResources);
        if (rootWindow === null) { return null; }
        let frame;
        try {
            const resolver = onlineContentWindowResolvers.get(rootWindow) ?? createContentLayoutResolver(rootWindow.resolverData);
            frame = resolver.resolveFrame(identity);
        } catch (error) {
            throw new TermContentIntegrityError(`Active online content layout is invalid: ${toError(error).message}`);
        }
        const physicalParts = frame.spans.map((span) => {
            const file = rootWindow.fileLocators.get(span.fileId);
            if (typeof file === 'undefined') { throw new TermContentIntegrityError('Active frame physical file closure is incomplete'); }
            return `${file.fileId}/${file.path}:${file.byteLength}:${span.physicalOffset}:${span.length}`;
        });
        const codec = rootWindow.resolverData.codecs.find((entry) => entry.codecId === frame.codecId);
        const codecIdentity = typeof codec === 'undefined' ?
frame.codecId ?? 'vanilla' :
            `${codec.codecId}/${codec.fileId}/${codec.dictionarySha256}`;
        const physicalKey = `${rootWindow.rootId}:${physicalParts.join(',')}:${codecIdentity}:${frame.envelope}:${frame.decodedLength}`;
        return {rootWindow, frame, physicalKey};
    }

    /**
     * @param {OnlineContentLayoutWindow} rootWindow
     * @param {import('./term-content-layout.js').ResolvedContentFrame} frame
     * @param {string} physicalKey
     * @returns {Promise<Omit<import('./term-content-block-store.js').TermContentResolvedFrame, 'release'>>}
     */
    async _readOnlineContentResolvedFrame(rootWindow, frame, physicalKey) {
        const codecId = frame.codecId;
        const activeCodec = rootWindow.resolverData.codecs.find((entry) => entry.codecId === codecId);
        if (codecId !== null && codecId !== 'jmdict' &&
        (typeof activeCodec === 'undefined' || codecId !== 'manabitan-zstd-' + activeCodec.dictionarySha256)) {
            throw new TermContentIntegrityError('Online term block codec metadata is missing or invalid');
        }
        if (!Number.isSafeInteger(frame.storedLength) || frame.storedLength <= 0 ||
        (frame.decodedLength !== null && frame.storedLength > frame.decodedLength + Math.ceil(frame.decodedLength / 128) + 256)) {
            throw new TermContentIntegrityError('Online term block exceeds its validated decoded-length envelope');
        }
        const fileById = new Map(rootWindow.resolverData.files.map((file) => [file.fileId, file]));
        const bytes = new Uint8Array(frame.storedLength);
        let cursor = 0;
        for (const span of frame.spans) {
            const file = fileById.get(span.fileId);
            if (typeof file === 'undefined' || span.length > bytes.byteLength - cursor) {
                throw new TermContentIntegrityError('Online term block physical file closure is incomplete');
            }
            let spanCursor = 0;
            while (spanCursor < span.length) {
                const chunkLength = Math.min(4 * 1024 * 1024, span.length - spanCursor);
                const locator = rootWindow.fileLocators.get(span.fileId);
                if (typeof locator === 'undefined') { throw new TermContentIntegrityError('Online content immutable physical locator is missing'); }
                const part = await this._readOnlineContentPhysicalSlice(locator, span.physicalOffset + spanCursor, chunkLength);
                if (part.byteLength !== chunkLength) { throw new Error('Online term block physical slice ended early'); }
                bytes.set(part, cursor);
                cursor += part.byteLength;
                spanCursor += part.byteLength;
            }
        }
        if (cursor !== frame.storedLength) { throw new Error('Online term block frame spans do not match stored length'); }

        if (activeCodec && this._onlineContentDictionaryCache.has(codecId) &&
        this._onlineContentDictionaryCache.get(codecId) !== activeCodec.dictionarySha256) {
            throw new TermContentIntegrityError('Immutable online content codec identity changed');
        }
        if (typeof codecId === 'string' && activeCodec &&
        !this._onlineContentDictionaryCache.has(codecId)) {
            const db = this._requireDb();
            const codec = db.selectObject(`
                SELECT fileId, dictionaryBytes, dictionarySha256
                FROM termContentStorageCodecs WHERE codecId = $codecId
            `, {$codecId: codecId});
            if (typeof codec === 'undefined' || codec.fileId !== activeCodec.fileId ||
            codec.dictionaryBytes !== activeCodec.dictionaryBytes || codec.dictionarySha256 !== activeCodec.dictionarySha256) {
                throw new TermContentIntegrityError('Online term block codec metadata is missing or differs from the resolved layout');
            }
            const dictionaryBytes = this._asNumber(codec.dictionaryBytes, -1);
            const dictionaryFileId = this._asString(codec.fileId);
            const file = fileById.get(dictionaryFileId) ?? db.selectObject(`
                SELECT fileId, byteLength, sha256 FROM termContentStorageFiles
                WHERE fileId = $fileId AND state = 'active'
            `, {$fileId: dictionaryFileId});
            if (typeof file === 'undefined' || dictionaryBytes < 8 || dictionaryBytes > 112640 ||
            this._asNumber(file.byteLength, -1) !== dictionaryBytes) {
                throw new TermContentIntegrityError('Online term block dictionary file identity is invalid');
            }
            const dictionaryLocator = rootWindow.fileLocators.get(dictionaryFileId);
            if (typeof dictionaryLocator === 'undefined') { throw new TermContentIntegrityError('Online content dictionary physical locator is missing'); }
            let dictionary;
            try {
                dictionary = await this._readOnlineContentPhysicalSlice(dictionaryLocator, 0, dictionaryBytes);
            } catch (error) {
                if ((error instanceof DOMException || error instanceof Error) && error.name === 'NotFoundError') {
                    throw new TermContentIntegrityError('Online term block dictionary sidecar is missing');
                }
                throw error;
            }
            const digestBytes = await globalThis.crypto.subtle.digest('SHA-256', dictionary);
            const digest = [...new Uint8Array(digestBytes)].map((value) => value.toString(16).padStart(2, '0')).join('');
            if (digest !== this._asString(codec.dictionarySha256) || (file.sha256 !== null && digest !== file.sha256)) {
                throw new TermContentIntegrityError('Online term block dictionary checksum is invalid');
            }
            registerTermContentZstdDictionary(codecId, dictionary);
            this._onlineContentDictionaryCache.set(codecId, digest);
        }
        return {
            bytes,
            codecId,
            envelope: frame.envelope,
            decodedLength: frame.decodedLength,
            physicalKey,
        };
    }

    /**
     * Payloads and codec dictionaries are equally authoritative immutable bytes.
     * Preserve transient access failures while classifying confirmed truncation.
     * @param {import('./term-content-physical-file-store.js').ContentPhysicalLocator} locator
     * @param {number} offset
     * @param {number} length
     * @returns {Promise<Uint8Array>}
     */
    async _readOnlineContentPhysicalSlice(locator, offset, length) {
        try {
            return await this._onlineContentPhysicalFileStore.readSlice(locator, offset, length);
        } catch (error) {
            if (error instanceof ContentPhysicalFileIntegrityError) {
                const integrity = new TermContentIntegrityError(`Active online content file is truncated or changed: ${locator.fileId}`);
                Reflect.set(integrity, 'physicalFile', error.physicalFile);
                throw integrity;
            }
            throw error;
        }
    }

    /**
     * Reserves a deterministic private OPFS filename before file creation.
     * @param {string} jobId
     * @param {string} fileId
     * @returns {string} Relative path owned by the optimizer.
     * @throws {Error} If storage metadata, ownership or publication is invalid.
     */
    reserveOnlineContentStorageFile(jobId, fileId) {
        if (!/^[a-zA-Z0-9._-]{1,128}$/.test(jobId) || !/^[a-zA-Z0-9._-]{1,128}$/.test(fileId)) {
            throw new TypeError('Invalid online content file ownership identity');
        }
        const path = `manabitan-online-content-v1/${fileId}.bin`;
        const db = this._requireDb();
        db.exec({
            sql: `
                INSERT OR IGNORE INTO termContentStorageFiles(fileId, path, byteLength, sha256, state, ownerJobId)
                SELECT $fileId, $path, 0, NULL, 'intent', $jobId
                WHERE EXISTS (
                    SELECT 1 FROM termContentOptimizationJobs
                    WHERE jobId = $jobId AND phase IN ('discover', 'sample', 'train', 'recompress', 'reclaim')
                )
            `,
            bind: {$fileId: fileId, $path: path, $jobId: jobId},
        });
        const file = db.selectObject(`SELECT path, ownerJobId, state FROM termContentStorageFiles
            WHERE fileId = $fileId AND EXISTS (
                SELECT 1 FROM termContentOptimizationJobs WHERE jobId = $jobId
                    AND phase IN ('discover', 'sample', 'train', 'recompress', 'reclaim')
            )`, {$fileId: fileId, $jobId: jobId});
        if (typeof file === 'undefined' || this._asString(file.ownerJobId) !== jobId || this._asString(file.path) !== path ||
        this._asString(file.state) !== 'intent') {
            throw new Error('Online content file intent is missing, conflicting, or already sealed');
        }
        return path;
    }

    /**
     * Publishes only metadata for a fully closed and readback-validated file.
     * Large data files may have a null SHA; dictionary and manifest hashes are
     * validated and stored separately.
     * @param {string} jobId
     * @param {string} fileId
     * @param {number} byteLength
     * @param {string|null} sha256
     * @throws {Error} If storage metadata, ownership or publication is invalid.
     */
    sealOnlineContentStorageFile(jobId, fileId, byteLength, sha256 = null) {
        if (!Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength > 2 ** 40 ||
        (sha256 !== null && !/^[a-f0-9]{64}$/.test(sha256))) {
            throw new TypeError('Invalid online content file observation');
        }
        const db = this._requireDb();
        db.exec({
            sql: `
                UPDATE termContentStorageFiles SET byteLength = $byteLength, sha256 = $sha256, state = 'staged'
                WHERE fileId = $fileId AND ownerJobId = $jobId AND state = 'intent'
            `,
            bind: {$byteLength: byteLength, $sha256: sha256, $fileId: fileId, $jobId: jobId},
        });
        if (this._asNumber(db.selectValue('SELECT changes()'), 0) !== 1) {
            const observed = db.selectObject(`SELECT ownerJobId, state, byteLength, sha256
                FROM termContentStorageFiles WHERE fileId = $fileId`, {$fileId: fileId});
            if (typeof observed === 'undefined' || this._asString(observed.ownerJobId) !== jobId ||
            this._asString(observed.state) !== 'staged' || this._asNumber(observed.byteLength, -1) !== byteLength ||
            (observed.sha256 ?? null) !== sha256) {
                throw new Error('Online content file intent could not be sealed');
            }
        }
    }

    /**
     * Stores one bounded state transition for the single post-import optimizer.
     * Large sample/output bytes belong in closed OPFS checkpoints and are
     * referenced by metadata rather than embedded in these JSON columns.
     * @param {{jobId: string, dictionaryTitle: string, dictionaryGeneration: string, strategyVersion: string, phase: string, cursor: unknown, checkpoint: unknown, expectedCheckpointVersion?: number, retryAfter?: number|null}} job
     * @returns {number} The committed checkpoint version.
     * @throws {Error} If storage metadata, ownership or publication is invalid.
     */
    saveOnlineContentOptimizationJob(job) {
        const phases = new Set(['discover', 'sample', 'train', 'recompress', 'reclaim', 'completed', 'no-gain', 'deferred', 'failed']);
        if (!job || typeof job !== 'object' ||
        typeof job.jobId !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(job.jobId) ||
        typeof job.dictionaryTitle !== 'string' || job.dictionaryTitle.length === 0 || job.dictionaryTitle.length > 512 ||
        typeof job.dictionaryGeneration !== 'string' || job.dictionaryGeneration.length === 0 || job.dictionaryGeneration.length > 256 ||
        typeof job.strategyVersion !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(job.strategyVersion) ||
        !phases.has(job.phase) ||
        (typeof job.retryAfter !== 'undefined' && job.retryAfter !== null && (!Number.isSafeInteger(job.retryAfter) || job.retryAfter < 0))) {
            throw new TypeError('Invalid online content optimization job');
        }
        const cursorJson = JSON.stringify(job.cursor);
        const checkpointJson = JSON.stringify(job.checkpoint);
        if (typeof cursorJson !== 'string' || typeof checkpointJson !== 'string' ||
        cursorJson.length > 1024 * 1024 || checkpointJson.length > 1024 * 1024) {
            throw new RangeError('Online content optimization checkpoint metadata exceeds its bound');
        }
        const db = this._requireDb();
        if ((job.phase === 'completed' || job.phase === 'no-gain' || job.phase === 'failed') && this._hasUnreclaimedOnlineContentFiles(job.jobId)) {
            throw new Error('Online content job must reclaim its pending files before completion');
        }
        if (['discover', 'sample', 'train', 'recompress', 'reclaim'].includes(job.phase)) {
            const otherOwner = db.selectValue(`
                SELECT 1 FROM termContentOptimizationJobs AS job
                WHERE job.jobId <> $jobId AND (
                    job.phase IN ('discover', 'sample', 'train', 'recompress', 'reclaim') OR
                    (job.phase = 'deferred' AND (
                        EXISTS (SELECT 1 FROM termContentStorageFiles AS file WHERE file.ownerJobId = job.jobId
                            AND file.state IN ('intent', 'staged', 'retired', 'deleting')) OR
                        EXISTS (SELECT 1 FROM termContentOptimizationCheckpoints AS checkpoint WHERE checkpoint.jobId = job.jobId
                            AND checkpoint.kind = 'retired-file')
                    ))
                ) LIMIT 1
            `, {$jobId: job.jobId});
            if (this._asNumber(otherOwner, 0) === 1) { throw new Error('Another unfinished online content job owns maintenance'); }
        }
        const existing = db.selectObject(`
            SELECT dictionaryTitle, dictionaryGeneration, strategyVersion, phase, checkpointVersion
            FROM termContentOptimizationJobs WHERE jobId = $jobId
        `, {$jobId: job.jobId});
        if (typeof existing === 'undefined') {
            if (['discover', 'sample', 'train', 'recompress'].includes(job.phase) && this._getOnlineContentOptimizationTarget(job) === null) {
                throw new Error('Online content optimization target generation is no longer current');
            }
            if (typeof job.expectedCheckpointVersion !== 'undefined') { throw new Error('Online content job checkpoint is stale'); }
            const allocationPages = this._asNullableNumber(db.selectValue('PRAGMA page_count')) ?? null;
            db.exec({
                sql: `INSERT INTO termContentOptimizationJobs(
                    jobId, dictionaryTitle, dictionaryGeneration, strategyVersion, phase,
                    cursorJson, checkpointJson, checkpointVersion, retryAfter, updatedAt, allocationPages
                ) VALUES ($jobId, $dictionaryTitle, $dictionaryGeneration, $strategyVersion, $phase,
                    $cursorJson, $checkpointJson, 0, $retryAfter, $updatedAt, $allocationPages)`,
                bind: {$jobId: job.jobId,
                    $dictionaryTitle: job.dictionaryTitle,
                    $dictionaryGeneration: job.dictionaryGeneration,
                    $strategyVersion: job.strategyVersion,
                    $phase: job.phase,
                    $cursorJson: cursorJson,
                    $checkpointJson: checkpointJson,
                    $retryAfter: job.retryAfter ?? null,
                    $updatedAt: Date.now(),
                    $allocationPages: allocationPages},
            });
            if (this._asNumber(db.selectValue('SELECT changes()'), 0) !== 1) { throw new Error('Online content job creation failed'); }
            return 0;
        }
        if (this._asString(existing.dictionaryTitle) !== job.dictionaryTitle ||
        this._asString(existing.dictionaryGeneration) !== job.dictionaryGeneration ||
        this._asString(existing.strategyVersion) !== job.strategyVersion) {
            throw new Error('Online content job identity is immutable');
        }
        if (['discover', 'sample', 'train', 'recompress'].includes(job.phase) && this._getOnlineContentOptimizationTarget(job) === null) {
            throw new Error('Online content optimization target generation is no longer current');
        }
        const checkpointVersion = this._asNumber(existing.checkpointVersion, -1);
        if (!Number.isSafeInteger(job.expectedCheckpointVersion) || job.expectedCheckpointVersion !== checkpointVersion) {
            throw new Error('Online content job checkpoint is stale');
        }
        const previousPhase = this._asString(existing.phase);
        const transitions = {
            'discover': ['discover', 'sample', 'reclaim', 'no-gain', 'deferred', 'failed'],
            'sample': ['sample', 'train', 'reclaim', 'no-gain', 'deferred', 'failed'],
            'train': ['train', 'recompress', 'reclaim', 'no-gain', 'deferred', 'failed'],
            'recompress': ['recompress', 'reclaim', 'deferred', 'failed'],
            'reclaim': ['reclaim', 'recompress', 'completed', 'no-gain', 'deferred', 'failed'],
            'deferred': ['discover', 'sample', 'train', 'recompress', 'reclaim', 'deferred', 'failed'],
            'failed': ['discover', 'sample', 'train', 'recompress', 'reclaim', 'failed'],
            'completed': [],
            'no-gain': [],
        };
        if (!transitions[previousPhase]?.includes(job.phase)) { throw new Error('Invalid online content job phase transition'); }
        db.exec({
            sql: `UPDATE termContentOptimizationJobs SET phase = $phase, cursorJson = $cursorJson,
                checkpointJson = $checkpointJson, checkpointVersion = checkpointVersion + 1,
                retryAfter = $retryAfter, updatedAt = $updatedAt
                WHERE jobId = $jobId AND checkpointVersion = $expectedVersion
                    AND dictionaryTitle = $dictionaryTitle AND dictionaryGeneration = $dictionaryGeneration
                    AND strategyVersion = $strategyVersion AND phase = $previousPhase`,
            bind: {$phase: job.phase,
                $cursorJson: cursorJson,
                $checkpointJson: checkpointJson,
                $retryAfter: job.retryAfter ?? null,
                $updatedAt: Date.now(),
                $jobId: job.jobId,
                $expectedVersion: checkpointVersion,
                $dictionaryTitle: job.dictionaryTitle,
                $dictionaryGeneration: job.dictionaryGeneration,
                $strategyVersion: job.strategyVersion,
                $previousPhase: previousPhase},
        });
        if (this._asNumber(db.selectValue('SELECT changes()'), 0) !== 1) { throw new Error('Online content job checkpoint compare-and-swap failed'); }
        return checkpointVersion + 1;
    }

    /**
     * Atomically switches the durable immutable content root and the owning
     * job cursor after every staged file has been closed and validated.
     * Filesystem work is deliberately complete before this short SQL section.
     * @param {{jobId: string, dictionaryGeneration: string, strategyVersion: string, expectedCheckpointVersion: number, expectedRootId: string, rootId: string, logicalHighWater: number, manifest: unknown, layouts: Array<{layoutId: string, regionId: string, manifest: unknown, manifestSha256: string}>, activatedFileIds: string[], retiredFileIds: string[], codecs?: Array<{codecId: string, fileId: string, dictionaryBytes: number, dictionarySha256: string, strategy: unknown}>, cursor: unknown, checkpoint: unknown, physicalSavings?: number, retireFramesThrough?: number}} publication
     * @throws {Error} If storage metadata, ownership or publication is invalid.
     * @returns {OnlineContentRootSnapshot}
     */
    publishOnlineContentStorageRoot(publication) {
        this._assertOnlineContentMutationReady();
        const {jobId, dictionaryGeneration, strategyVersion, expectedCheckpointVersion,
            expectedRootId, rootId, logicalHighWater, manifest, layouts, activatedFileIds,
            retiredFileIds, codecs = [], cursor, checkpoint, physicalSavings, retireFramesThrough} = publication;
        const identifier = /^[a-zA-Z0-9._-]{1,128}$/;
        if (typeof jobId !== 'string' || !identifier.test(jobId) ||
        typeof dictionaryGeneration !== 'string' || typeof strategyVersion !== 'string' ||
        !Number.isSafeInteger(expectedCheckpointVersion) || expectedCheckpointVersion < 0 ||
        typeof expectedRootId !== 'string' || !identifier.test(expectedRootId) ||
        typeof rootId !== 'string' || !identifier.test(rootId) || rootId === expectedRootId ||
        !Number.isSafeInteger(logicalHighWater) || logicalHighWater < 0 ||
        !Array.isArray(layouts) || layouts.length > 32768 ||
        !Array.isArray(activatedFileIds) || !Array.isArray(retiredFileIds) ||
        activatedFileIds.length > 32768 || retiredFileIds.length > 32768 ||
        [...activatedFileIds, ...retiredFileIds].some((value) => typeof value !== 'string' || !identifier.test(value)) ||
        new Set(activatedFileIds).size !== activatedFileIds.length || new Set(retiredFileIds).size !== retiredFileIds.length ||
        activatedFileIds.some((value) => retiredFileIds.includes(value))) {
            throw new TypeError('Invalid online content root publication');
        }
        if (!Array.isArray(codecs) || codecs.length > 8 || new Set(codecs.map((codec) => codec.codecId)).size !== codecs.length) {
            throw new TypeError('Invalid staged codec publication');
        }
        const codecRows = codecs.map((codec) => {
            const strategyJson = JSON.stringify(codec.strategy);
            if (!codec || typeof codec.dictionarySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(codec.dictionarySha256) ||
            codec.codecId !== 'manabitan-zstd-' + codec.dictionarySha256 || !identifier.test(codec.fileId) ||
            !Number.isSafeInteger(codec.dictionaryBytes) || codec.dictionaryBytes < 8 || codec.dictionaryBytes > 112640 ||
            typeof strategyJson !== 'string' || strategyJson.length > 16384) {
                throw new TypeError('Invalid content-addressed staged codec');
            }
            return {...codec, strategyJson};
        });
        const db = this._requireDb();
        if (this._sqlite3?.capi.sqlite3_get_autocommit(db.pointer) !== 1) {
            throw new Error('Online content publication requires transaction ownership');
        }
        const current = db.selectObject('SELECT activeEpoch, logicalHighWater FROM termContentStorageState WHERE singleton = 1 AND activeRootId = $rootId', {$rootId: expectedRootId});
        if (typeof current === 'undefined' || logicalHighWater !== this._asNumber(current.logicalHighWater, -1)) {
            throw new Error('Online content root changed or logical high-water differs');
        }
        if (typeof physicalSavings !== 'undefined' && (!Number.isSafeInteger(physicalSavings) || physicalSavings <= 0)) {
            throw new TypeError('Invalid content repack physical savings');
        }
        if (typeof retireFramesThrough !== 'undefined' && (!Number.isSafeInteger(retireFramesThrough) || retireFramesThrough < 0)) {
            throw new TypeError('Invalid content repack frame retirement bound');
        }
        const pagesBefore = typeof physicalSavings === 'undefined' ? 0 : this._asNumber(db.selectValue('PRAGMA page_count'), -1);
        const pageSize = typeof physicalSavings === 'undefined' ? 0 : this._asNumber(db.selectValue('PRAGMA page_size'), -1);
        if (typeof physicalSavings !== 'undefined' && (pagesBefore < 0 || pageSize <= 0)) {
            throw new Error('Cannot measure dictionary database allocation');
        }
        const previousEpoch = this._asNumber(current.activeEpoch, -1);
        if (previousEpoch < 1 || !Number.isSafeInteger(previousEpoch + 1)) {
            throw new Error('Content repacking requires an activated immutable root');
        }
        this._termContentStore.assertRepackableRoot(previousEpoch, logicalHighWater);
        const epoch = previousEpoch + 1;
        const manifestJson = JSON.stringify(manifest);
        const cursorJson = JSON.stringify(cursor);
        const checkpointJson = JSON.stringify(checkpoint);
        if (typeof manifestJson !== 'string' || manifestJson.length > 1024 * 1024 ||
        typeof cursorJson !== 'string' || cursorJson.length > 1024 * 1024 ||
        typeof checkpointJson !== 'string' || checkpointJson.length > 1024 * 1024) {
            throw new RangeError('Online content publication metadata exceeds its bound');
        }
        if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest) ||
        Reflect.get(manifest, 'version') !== 1 || !Array.isArray(Reflect.get(manifest, 'regions'))) {
            throw new TypeError('Online content root directory is invalid');
        }
        const regionDirectory = parseOnlineContentRootManifest(manifest, epoch, logicalHighWater).regions;
        if (regionDirectory.length > 32768 || (regionDirectory.length === 0 && logicalHighWater !== 0)) {
            throw new RangeError('Online content root region directory does not cover logical high-water');
        }
        let nextLogicalStart = 0;
        /** @type {Map<string, import('./term-content-storage-snapshots.js').ContentRootRegion>} */
        const layoutById = new Map();
        /** @type {Map<string, import('./term-content-storage-snapshots.js').ContentRootRegion>} */
        const regionById = new Map();
        for (const region of regionDirectory) {
            const {regionId, layoutId, logicalStart, logicalLength} = region;
            if (typeof regionId !== 'string' || !identifier.test(regionId) || typeof layoutId !== 'string' || !identifier.test(layoutId) ||
            regionById.has(regionId) || layoutById.has(layoutId) || !Number.isSafeInteger(logicalStart) ||
            logicalStart !== nextLogicalStart || !Number.isSafeInteger(logicalLength) || logicalLength <= 0 ||
            logicalStart > Number.MAX_SAFE_INTEGER - logicalLength || logicalLength > 128 * 1024 * 1024) {
                throw new TypeError('Online content regions must uniquely and contiguously cover the logical address space');
            }
            const value = {regionId, layoutId, logicalStart, logicalLength};
            regionById.set(regionId, value);
            layoutById.set(layoutId, value);
            nextLogicalStart += logicalLength;
        }
        if (nextLogicalStart !== logicalHighWater) { throw new Error('Online content regions do not reach logical high-water'); }
        const newLayoutIds = new Set();
        for (const layout of layouts) {
            const region = regionById.get(layout.regionId);
            const layoutJson = JSON.stringify(layout.manifest);
            if (!identifier.test(layout.layoutId) || newLayoutIds.has(layout.layoutId) || typeof region === 'undefined' ||
            region.layoutId !== layout.layoutId || typeof layoutJson !== 'string' || layoutJson.length > 1024 * 1024 ||
            !/^[a-f0-9]{64}$/.test(layout.manifestSha256) ||
            typeof layout.manifest !== 'object' || layout.manifest === null || Array.isArray(layout.manifest) ||
            Reflect.get(layout.manifest, 'version') !== 1 || Reflect.get(layout.manifest, 'regionId') !== region.regionId ||
            Reflect.get(layout.manifest, 'logicalStart') !== region.logicalStart ||
            Reflect.get(layout.manifest, 'logicalLength') !== region.logicalLength) {
                throw new TypeError('Online content region manifest does not match its root directory entry');
            }
            newLayoutIds.add(layout.layoutId);
        }
        try {
            db.exec('BEGIN IMMEDIATE');
            const job = db.selectObject(`
                SELECT jobId, dictionaryTitle, dictionaryGeneration, strategyVersion, phase, checkpointVersion, allocationPages
                FROM termContentOptimizationJobs WHERE jobId = $jobId
            `, {$jobId: jobId});
            if (typeof job === 'undefined' ||
            this._asString(job.dictionaryGeneration) !== dictionaryGeneration ||
            this._asString(job.strategyVersion) !== strategyVersion ||
            this._asNumber(job.checkpointVersion, -1) !== expectedCheckpointVersion ||
            !['recompress', 'reclaim'].includes(this._asString(job.phase))) {
                throw new Error('Online content publication job identity or checkpoint is stale');
            }
            if (this._getOnlineContentOptimizationTarget({dictionaryTitle: this._asString(job.dictionaryTitle), dictionaryGeneration}) === null) {
                throw new Error('Online content target dictionary generation changed before publication');
            }
            if (typeof retireFramesThrough !== 'undefined') {
                // Verified frames at or before the new cursor cannot be read
                // again. Let new manifests reuse these pages inside this
                // transaction. Rollback restores them and the previous cursor.
                db.exec({
                    sql: `
                        DELETE FROM termContentOptimizationCheckpoints WHERE jobId = $jobId AND sequence IN (
                            SELECT sequence FROM termContentOptimizationCheckpoints
                            WHERE jobId = $jobId AND kind = 'frame' AND sequence <= $offset
                            ORDER BY sequence LIMIT 256
                        )
                    `,
                    bind: {$jobId: jobId, $offset: retireFramesThrough},
                });
            }
            for (const codec of codecRows) {
                const file = db.selectObject('SELECT byteLength, sha256, state, ownerJobId FROM termContentStorageFiles WHERE fileId = $fileId', {$fileId: codec.fileId});
                if (typeof file === 'undefined' || this._asNumber(file.byteLength, -1) !== codec.dictionaryBytes ||
                file.sha256 !== codec.dictionarySha256 ||
                (file.state !== 'active' && !(file.state === 'staged' && file.ownerJobId === jobId && activatedFileIds.includes(codec.fileId)))) {
                    throw new Error('Staged codec dictionary is not sealed or owned by this cutover');
                }
                db.exec({sql: 'INSERT OR IGNORE INTO termContentStorageCodecs(codecId, fileId, formatVersion, dictionaryBytes, dictionarySha256, strategyJson) VALUES ($codecId, $fileId, 1, $dictionaryBytes, $sha256, $strategyJson)',
                    bind: {$codecId: codec.codecId,
                        $fileId: codec.fileId,
                        $dictionaryBytes: codec.dictionaryBytes,
                        $sha256: codec.dictionarySha256,
                        $strategyJson: codec.strategyJson}});
                const stored = db.selectObject('SELECT fileId, formatVersion, dictionaryBytes, dictionarySha256, strategyJson FROM termContentStorageCodecs WHERE codecId = $codecId', {$codecId: codec.codecId});
                if (!stored || stored.fileId !== codec.fileId || stored.formatVersion !== 1 ||
                stored.dictionaryBytes !== codec.dictionaryBytes || stored.dictionarySha256 !== codec.dictionarySha256 ||
                stored.strategyJson !== codec.strategyJson) {
                    throw new Error('Content-addressed codec metadata conflicts with its immutable identity');
                }
            }
            const providedLayouts = new Map(layouts.map((layout) => [layout.layoutId, layout.manifest]));
            const referencedNewFiles = new Set();
            const referencedNewCodecs = new Set();
            for (const region of regionDirectory) {
                const layoutId = region.layoutId;
                let layoutManifest = providedLayouts.get(layoutId);
                if (typeof layoutManifest === 'undefined') {
                    const row = db.selectObject('SELECT manifestJson FROM termContentStorageLayouts WHERE layoutId = $layoutId', {$layoutId: layoutId});
                    if (typeof row === 'undefined') { throw new Error('Published root layout closure is incomplete'); }
                    layoutManifest = this._safeParseJson(this._asString(row.manifestJson), null);
                }
                if (typeof layoutManifest !== 'object' || layoutManifest === null || Array.isArray(layoutManifest)) {
                    throw new Error('Published root layout manifest is invalid');
                }
                for (const extent of Reflect.get(layoutManifest, 'extents') ?? []) {
                    referencedNewFiles.add(Reflect.get(extent, 'fileId'));
                }
                for (const frame of Reflect.get(layoutManifest, 'blocks') ?? []) {
                    referencedNewFiles.add(Reflect.get(frame, 'fileId'));
                    referencedNewCodecs.add(Reflect.get(frame, 'codecId'));
                }
            }
            if ([...referencedNewFiles, ...referencedNewCodecs].some((value) => typeof value !== 'string')) {
                throw new Error('Published root contains an invalid file or codec reference');
            }
            if (referencedNewCodecs.size > 0) {
                const codecIds = [...referencedNewCodecs];
                const codecFiles = db.selectObjects(`SELECT codecId, fileId, dictionaryBytes, dictionarySha256 FROM termContentStorageCodecs
                    WHERE codecId IN (${codecIds.map(() => '?').join(',')})`, codecIds);
                if (codecFiles.length !== codecIds.length) { throw new Error('Published root codec closure is incomplete'); }
                for (const codec of codecFiles) {
                    const codecFileId = this._asString(codec.fileId);
                    const codecFile = db.selectObject('SELECT byteLength, sha256 FROM termContentStorageFiles WHERE fileId = $fileId', {$fileId: codecFileId});
                    if (typeof codecFile === 'undefined' ||
                    this._asNumber(codec.dictionaryBytes, -1) !== this._asNumber(codecFile.byteLength, -2) ||
                    typeof codec.dictionarySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(codec.dictionarySha256) ||
                    codec.dictionarySha256 !== codecFile.sha256) {
                        throw new Error('Published root codec dictionary identity is incomplete or invalid');
                    }
                    referencedNewFiles.add(codecFileId);
                }
            }
            for (const codec of codecRows) {
                if (!referencedNewCodecs.has(codec.codecId)) { throw new Error('Publication registers a codec outside the next root closure'); }
            }
            const referencedFileRows = referencedNewFiles.size === 0 ?
[] :
db.selectObjects(`
                SELECT fileId, byteLength, sha256, state, ownerJobId FROM termContentStorageFiles
                WHERE fileId IN (${[...referencedNewFiles].map(() => '?').join(',')})
            `, [...referencedNewFiles]);
            if (referencedFileRows.length !== referencedNewFiles.size) {
                throw new Error('Published root physical file closure is missing a reserved or unknown file');
            }
            const activatedFiles = new Set(activatedFileIds);
            for (const file of referencedFileRows) {
                const fileId = this._asString(file.fileId);
                const state = this._asString(file.state);
                if (!Number.isSafeInteger(this._asNumber(file.byteLength, -1)) || this._asNumber(file.byteLength, -1) <= 0 ||
                (state !== 'active' && !(state === 'staged' && this._asString(file.ownerJobId) === jobId && activatedFiles.has(fileId)))) {
                    throw new Error('Published root references a file that is not active or sealed by this job');
                }
            }
            for (const fileId of activatedFiles) {
                if (!referencedNewFiles.has(fileId)) {
                    throw new Error('Publication activates a staged file outside the next root closure');
                }
            }
            for (const fileId of retiredFileIds) {
                if (referencedNewFiles.has(fileId)) { throw new Error('Published root still references a retired physical file'); }
            }
            const currentLayouts = db.selectObjects(`
                SELECT l.manifestJson FROM termContentStorageRootLayouts r
                JOIN termContentStorageLayouts l ON l.layoutId = r.layoutId
                WHERE r.rootId = $rootId
            `, {$rootId: expectedRootId});
            const currentFileIds = new Set();
            const currentCodecIds = new Set();
            for (const row of currentLayouts) {
                const currentManifest = this._safeParseJson(this._asString(row.manifestJson), null);
                if (typeof currentManifest !== 'object' || currentManifest === null || Array.isArray(currentManifest)) {
                    throw new Error('Current online content layout closure is invalid');
                }
                for (const extent of Reflect.get(currentManifest, 'extents') ?? []) { currentFileIds.add(Reflect.get(extent, 'fileId')); }
                for (const frame of Reflect.get(currentManifest, 'blocks') ?? []) {
                    currentFileIds.add(Reflect.get(frame, 'fileId'));
                    currentCodecIds.add(Reflect.get(frame, 'codecId'));
                }
            }
            if (currentCodecIds.size > 0) {
                const codecIds = [...currentCodecIds];
                const currentCodecs = db.selectObjects(`SELECT codecId, fileId FROM termContentStorageCodecs
                    WHERE codecId IN (${codecIds.map(() => '?').join(',')})`, codecIds);
                if (currentCodecs.length !== codecIds.length) { throw new Error('Current online content codec closure is invalid'); }
                for (const codec of currentCodecs) { currentFileIds.add(this._asString(codec.fileId)); }
            }
            for (const fileId of retiredFileIds) {
                if (!currentFileIds.has(fileId)) { throw new Error('Publication retires a file outside the current root closure'); }
            }
            for (const layout of layouts) {
                const layoutJson = JSON.stringify(layout.manifest);
                const existing = db.selectObject('SELECT regionId, manifestJson, manifestSha256 FROM termContentStorageLayouts WHERE layoutId = $layoutId', {$layoutId: layout.layoutId});
                if (typeof existing !== 'undefined') {
                    if (this._asString(existing.regionId) !== layout.regionId || this._asString(existing.manifestSha256) !== layout.manifestSha256 ||
                    this._asString(existing.manifestJson) !== layoutJson) {
                        throw new Error('Immutable online content layout identity was reused with different bytes');
                    }
                    continue;
                }
                db.exec({
                    sql: `INSERT INTO termContentStorageLayouts(layoutId, version, regionId, manifestJson, manifestSha256)
                        VALUES ($layoutId, 1, $regionId, $manifestJson, $manifestSha256)`,
                    bind: {$layoutId: layout.layoutId,
                        $regionId: layout.regionId,
                        $manifestJson: layoutJson,
                        $manifestSha256: layout.manifestSha256},
                });
            }
            db.exec({
                sql: `
                    INSERT INTO termContentStorageRoots(rootId, epoch, logicalHighWater, state, manifestJson, createdAt)
                    VALUES ($rootId, $epoch, $logicalHighWater, 'staged', $manifestJson, $createdAt)
                `,
                bind: {$rootId: rootId, $epoch: epoch, $logicalHighWater: logicalHighWater, $manifestJson: manifestJson, $createdAt: Date.now()},
            });
            for (const region of regionDirectory) {
                const layoutExists = db.selectValue('SELECT 1 FROM termContentStorageLayouts WHERE layoutId = $layoutId', {$layoutId: region.layoutId});
                if (this._asNumber(layoutExists, 0) !== 1) { throw new Error('A root region points to an unpublished immutable layout'); }
                db.exec({
                    sql: `INSERT INTO termContentStorageRootLayouts(rootId, regionId, layoutId, logicalStart, logicalLength)
                        VALUES ($rootId, $regionId, $layoutId, $logicalStart, $logicalLength)`,
                    bind: {$rootId: rootId,
                        $regionId: region.regionId,
                        $layoutId: region.layoutId,
                        $logicalStart: region.logicalStart,
                        $logicalLength: region.logicalLength},
                });
            }
            for (const fileId of activatedFileIds) {
                db.exec({
                    sql: 'UPDATE termContentStorageFiles SET state = \'active\' WHERE fileId = $fileId AND ownerJobId = $jobId AND state = \'staged\'',
                    bind: {$fileId: fileId, $jobId: jobId},
                });
                if (this._asNumber(db.selectValue('SELECT changes()'), 0) !== 1) {
                    throw new Error('A staged online content file changed before publication');
                }
            }
            let retirementSequence = Math.min(0, this._asNumber(db.selectValue('SELECT MIN(sequence) FROM termContentOptimizationCheckpoints WHERE jobId = $jobId', {$jobId: jobId}), 0));
            for (const fileId of retiredFileIds) {
                const observation = db.selectObject('SELECT path, byteLength, sha256, ownerJobId FROM termContentStorageFiles WHERE fileId = $fileId AND state = \'active\'', {$fileId: fileId});
                if (typeof observation === 'undefined') { throw new Error('A source content file changed before retirement'); }
                db.exec({
                    sql: 'UPDATE termContentStorageFiles SET state = \'retired\' WHERE fileId = $fileId AND state = \'active\'',
                    bind: {$fileId: fileId},
                });
                if (this._asNumber(db.selectValue('SELECT changes()'), 0) !== 1) {
                    throw new Error('A source content file changed before retirement');
                }
                --retirementSequence;
                if (!Number.isSafeInteger(retirementSequence)) { throw new RangeError('Retired file checkpoint sequence exceeds admission'); }
                // The retiring job owns this GC intent even when the file was
                // originally created by activation or another import. This
                // receipt survives cutover and cannot vanish in a caller JSON.
                db.exec({sql: 'INSERT INTO termContentOptimizationCheckpoints(jobId, sequence, kind, fileId, byteOffset, byteLength, sha256, metadataJson) VALUES ($jobId, $sequence, \'retired-file\', $fileId, 0, $byteLength, $sha256, $metadataJson)',
                    bind: {$jobId: jobId,
                        $sequence: retirementSequence,
                        $fileId: fileId,
                        $byteLength: observation.byteLength,
                        $sha256: observation.sha256,
                        $metadataJson: JSON.stringify({version: 1, path: observation.path, ownerJobId: observation.ownerJobId, sourceRootId: expectedRootId})}});
            }
            db.exec({
                sql: 'UPDATE termContentStorageRoots SET state = \'retired\' WHERE rootId = $rootId AND state = \'active\'',
                bind: {$rootId: expectedRootId},
            });
            if (this._asNumber(db.selectValue('SELECT changes()'), 0) !== 1) {
                throw new Error('The prior online content root is no longer active');
            }
            db.exec({
                sql: 'UPDATE termContentStorageRoots SET state = \'active\' WHERE rootId = $rootId AND state = \'staged\'',
                bind: {$rootId: rootId},
            });
            db.exec({
                sql: `
                    UPDATE termContentStorageState
                    SET activeEpoch = $epoch, logicalHighWater = $logicalHighWater, activeRootId = $rootId
                    WHERE singleton = 1 AND activeRootId = $expectedRootId AND activeEpoch = $expectedEpoch
                `,
                bind: {$epoch: epoch,
                    $logicalHighWater: logicalHighWater,
                    $rootId: rootId,
                    $expectedRootId: expectedRootId,
                    $expectedEpoch: epoch - 1},
            });
            if (this._asNumber(db.selectValue('SELECT changes()'), 0) !== 1) {
                throw new Error('Online content root compare-and-swap failed');
            }
            db.exec({
                sql: `
                    UPDATE termContentOptimizationJobs
                    SET phase = 'reclaim', cursorJson = $cursorJson, checkpointJson = $checkpointJson,
                        checkpointVersion = checkpointVersion + 1,
                        retryAfter = NULL, updatedAt = $updatedAt
                    WHERE jobId = $jobId AND dictionaryGeneration = $dictionaryGeneration
                        AND strategyVersion = $strategyVersion AND checkpointVersion = $expectedVersion
                `,
                bind: {$cursorJson: cursorJson,
                    $checkpointJson: checkpointJson,
                    $updatedAt: Date.now(),
                    $jobId: jobId,
                    $dictionaryGeneration: dictionaryGeneration,
                    $strategyVersion: strategyVersion,
                    $expectedVersion: expectedCheckpointVersion},
            });
            if (this._asNumber(db.selectValue('SELECT changes()'), 0) !== 1) {
                throw new Error('Online content publication job compare-and-swap failed');
            }
            if (typeof physicalSavings !== 'undefined') {
                // The saved baseline includes work since job creation or the
                // last accepted cutover, including discovery and staging.
                const baseline = this._asNumber(job.allocationPages, -1);
                const pagesAfter = this._asNumber(db.selectValue('PRAGMA page_count'), -1);
                if (pagesAfter < 0 || baseline < 0) { throw new OnlineContentRepackNoGainError(); }
                db.exec({sql: 'UPDATE termContentOptimizationJobs SET allocationPages = $pages WHERE jobId = $jobId',
                    bind: {$pages: pagesAfter, $jobId: jobId}});
                const committedPages = this._asNumber(db.selectValue('PRAGMA page_count'), -1);
                if (committedPages < 0 || Math.max(0, committedPages - Math.min(pagesBefore, baseline)) * pageSize >= physicalSavings) {
                    throw new OnlineContentRepackNoGainError();
                }
            }
            this._raiseDictionaryStorageVersion(ONLINE_CONTENT_DICTIONARY_SCHEMA_VERSION);
            db.exec('COMMIT');
        } catch (error) {
            this._requireCommittedOnlineContentRoot(db, rootId, expectedRootId, error);
            try {
                const receipt = db.selectObject(`SELECT dictionaryGeneration, strategyVersion, phase,
                    checkpointVersion, cursorJson, checkpointJson
                    FROM termContentOptimizationJobs WHERE jobId = $jobId`, {$jobId: jobId});
                if (typeof receipt === 'undefined' ||
                this._asString(receipt.dictionaryGeneration) !== dictionaryGeneration ||
                this._asString(receipt.strategyVersion) !== strategyVersion ||
                this._asString(receipt.phase) !== 'reclaim' ||
                this._asNumber(receipt.checkpointVersion, -1) !== expectedCheckpointVersion + 1 ||
                this._asString(receipt.cursorJson) !== cursorJson ||
                this._asString(receipt.checkpointJson) !== checkpointJson) {
                    throw new Error('Committed online content root has no matching job receipt');
                }
            } catch (receiptError) {
                this._onlineContentPublicationRecoveryRequired = true;
                const errors = [toError(error), toError(receiptError)];
                this._quarantineBulkImportConnection(errors);
                throw new AggregateError(errors, 'Committed online content root has no matching job receipt');
            }
        }
        this._onlineContentLayoutWindowCache.clear();
        try {
            this._termContentStore.adoptRepackedRoot(previousEpoch, logicalHighWater);
            this.getOnlineContentStorageState();
        } catch (error) {
            // SQL already committed. A reopen reconstructs both runtime roots
            // before another import or maintenance step can be admitted.
            this._onlineContentPublicationRecoveryRequired = true;
            const errors = [toError(error)];
            this._quarantineBulkImportConnection(errors);
            throw new AggregateError(errors, 'Published content repack requires connection recovery');
        }
        return {rootId, epoch, logicalHighWater};
    }

    /**
     * Durable reconciliation after a runtime restart. A title match alone is
     * never evidence that this operation published; require its exact receipt.
     * @param {string} operationId
     * @returns {import('dictionary-importer').ImportResult|null}
     */
    getPublishedDictionaryImport(operationId) {
        // Control/status requests can bypass the mutation queue. This owning
        // connection sees staged summary rows before COMMIT, not durable receipts.
        if (operationId.length === 0 || this._bulkImportTransactionOpen) { return null; }
        const rows = this._requireDb().selectObjects('SELECT title, summaryJson FROM dictionaries');
        for (const row of rows) {
            const summary = /** @type {import('dictionary-importer').Summary|null} */ (this._safeParseJson(this._asString(row.summaryJson), null));
            if (
                summary === null || typeof summary !== 'object' || Array.isArray(summary) ||
                summary.importSuccess !== true || summary.storageImportOperationId !== operationId ||
                typeof summary.storageGenerationId !== 'string' || summary.storageGenerationId.length === 0 ||
                summary.title !== this._asString(row.title)
            ) { continue; }
            return {result: summary, errors: [], outcome: {status: 'published', generationId: summary.storageGenerationId}};
        }
        return null;
    }

    /**
     * Persists only terminal record-storage failures. Repairing and transient
     * states are runtime details and must not outlive the current worker.
     * @param {string} termRecordStorageName
     * @param {'available'|'repairPending'|'repairing'|'temporarilyUnavailable'|'reimportRequired'} status
     * @param {string|null} reason
     */
    _onTermRecordDictionaryHealthChanged(termRecordStorageName, status, reason) {
        if (this._db === null) { return; }
        const dictionaryName = this._getDictionaryNameForTermRecordStorage(termRecordStorageName);
        switch (status) {
            case 'reimportRequired':
            // A lookup may have populated these caches immediately before a
            // concurrent integrity failure invalidated the backing shard.
                this._invalidateTermLookupCaches(dictionaryName);
                this._db.exec({
                    sql: `
                    INSERT INTO dictionaryStorageHealth (title, generationId, reason)
                    VALUES (?, ?, ?)
                    ON CONFLICT(title) DO UPDATE SET generationId = excluded.generationId, reason = excluded.reason
                `,
                    bind: [dictionaryName, this._termRecordGenerationByStorage.get(termRecordStorageName) ?? termRecordStorageName, reason ?? 'Dictionary record data is damaged'],
                });
                break;
            case 'temporarilyUnavailable':
            // A loaded marker suppresses ensureDictionariesLoaded on later
            // lookups. Drop it so a transient storage failure can recover on
            // the next lookup without requiring a separate cache warm-up.
                this._invalidateTermLookupCaches(dictionaryName);
                break;
            case 'available':
                this._invalidateTermLookupCaches(dictionaryName);
                this._db.exec({sql: 'DELETE FROM dictionaryStorageHealth WHERE title = ?', bind: [dictionaryName]});
                break;
            case 'repairPending':
            case 'repairing':
                this._invalidateTermLookupCaches(dictionaryName);
                break;
            default:
                break;
        }
    }

    /** Restores terminal dictionary health before startup cleanup and prewarm. */
    _restoreTermRecordDictionaryHealth() {
        // Health callbacks persist by logical title and generation. Establish
        // those owners before restoring a physical storage failure on reopen.
        this._refreshTermRecordStorageNameMappings();
        const db = this._requireDb();
        const rows = db.selectObjects(`
            SELECT h.title, h.reason, h.generationId, d.summaryJson
            FROM dictionaryStorageHealth h
            INNER JOIN dictionaries d ON d.title = h.title
            ORDER BY d.id ASC
        `);
        for (const row of rows) {
            const title = this._asString(row.title);
            if (title.length === 0) { continue; }
            const summary = this._safeParseJson(this._asString(row.summaryJson), null);
            // Old title-scoped failures must never bind to newly imported data.
            const generationId = this._getSummaryStorageGenerationId(summary, title);
            if (typeof row.generationId === 'string' ? row.generationId !== generationId : generationId !== this._getSummaryTermRecordStorageName(summary, title)) {
                continue;
            }
            const reason = this._asString(row.reason).trim() || 'Dictionary record data is damaged';
            this._termRecordStore.markDictionaryReimportRequired(this._getTermRecordStorageName(title), reason);
        }
    }

    /**
     *
     */
    async _checkStartupGenerationMediaHealth() {
        this._startupGenerationMediaHealth = null;
        if (this._generationMediaByDictionary.size === 0) { return; }
        const unavailable = [];
        for (const [dictionary, descriptor] of this._generationMediaByDictionary) {
            const generationId = this._termRecordGenerationByStorage.get(this._getTermRecordStorageName(dictionary));
            try {
                if (typeof generationId !== 'string') { throw new Error('Missing generation media owner'); }
                await this._generationMediaStore.inspect(generationId, descriptor);
            } catch (error) {
                unavailable.push({dictionary, reason: toError(error).message});
            }
        }
        this._startupGenerationMediaHealth = {checkedCount: this._generationMediaByDictionary.size, unavailable};
        if (unavailable.length > 0) {
            reportDiagnostics('dictionary-generation-media-startup-unavailable', this._startupGenerationMediaHealth);
        }
    }

    /**
     * @returns {typeof this._startupGenerationMediaHealth}
     */
    getStartupGenerationMediaHealth() {
        return this._startupGenerationMediaHealth;
    }

    /**
     * @param {string} dictionaryName
     * @returns {Promise<import('dictionary-database').DictionaryTermProbe|null>}
     */
    async getDictionaryTermProbe(dictionaryName) {
        await this._termRecordStore.ensureDictionariesLoaded([this._getTermRecordStorageName(dictionaryName)]);
        const probeId = this._getDirectDictionarySampleIds(dictionaryName, 1)[0] ?? null;
        if (probeId === null) { return null; }
        const record = (await this._termRecordStore.getByIdsAsync([probeId])).get(probeId);
        if (typeof record === 'undefined') { return null; }
        const expression = this._asString(record.expression);
        const reading = this._asString(record.reading);
        return expression.length === 0 && reading.length === 0 ? null : {expression, reading};
    }

    /**
     * @param {(dictionaryName: string) => boolean} predicate
     * @returns {Promise<string[]>}
     */
    async cleanupTransientTermRecordShards(predicate) {
        return await this._termRecordStore.cleanupShardFilesByDictionaryPredicate(predicate);
    }

    /**
     * @returns {Promise<Array<{
     *   id: number,
     *   titleColumn: string,
     *   versionColumn: number,
     *   summaryJsonLength: number,
     *   summaryParseOk: boolean,
     *   summaryTitle: string|null,
     *   summaryImportSuccess: boolean|null
     * }>>}
     */
    async debugGetDictionaryRows() {
        const db = this._requireDb();
        const rows = db.selectObjects('SELECT id, title, version, summaryJson FROM dictionaries ORDER BY id ASC');
        return rows.map((row) => {
            const summaryJson = this._asString(row.summaryJson);
            let summary = null;
            let summaryParseOk = false;
            try {
                summary = /** @type {unknown} */ (parseJson(summaryJson));
                summaryParseOk = true;
            } catch (_) {
                summary = null;
            }
            const summaryObject = (typeof summary === 'object' && summary !== null && !Array.isArray(summary)) ? summary : null;
            const summaryTitle = summaryObject !== null && typeof Reflect.get(summaryObject, 'title') === 'string' ?
                /** @type {string} */ (Reflect.get(summaryObject, 'title')) :
                null;
            const summaryImportSuccess = summaryObject !== null && typeof Reflect.get(summaryObject, 'importSuccess') === 'boolean' ?
                /** @type {boolean} */ (Reflect.get(summaryObject, 'importSuccess')) :
                null;
            return {
                id: this._asNumber(row.id, 0),
                titleColumn: this._asString(row.title),
                versionColumn: this._asNumber(row.version, 0),
                summaryJsonLength: summaryJson.length,
                summaryParseOk,
                summaryTitle,
                summaryImportSuccess,
            };
        });
    }

    /**
     * @returns {Promise<{
     *   scannedCount: number,
     *   removedCount: number,
     *   removedTitles: string[],
     *   restoredTitles: string[],
     *   removedEmptyTitleRows: number,
     *   failedCount: number,
     *   failedTitles: string[],
     *   parseErrorCount: number
     * }>}
     */
    async _cleanupIncompleteImports() {
        this._assertImportJournalReleasedForMutation();
        const db = this._requireDb();
        const rows = db.selectObjects('SELECT id, title, summaryJson FROM dictionaries ORDER BY id ASC');
        if (rows.length === 0) {
            const summary = {
                scannedCount: 0,
                removedCount: 0,
                removedTitles: [],
                restoredTitles: [],
                removedEmptyTitleRows: 0,
                failedCount: 0,
                failedTitles: [],
                parseErrorCount: 0,
            };
            this._startupCleanupIncompleteImportsSummary = summary;
            reportDiagnostics('dictionary-startup-cleanup-summary', summary);
            return summary;
        }

        /** @type {Set<string>} */
        const dictionaryTitlesToDelete = new Set();
        /** @type {Set<string>} */
        const installedTitles = new Set();
        /** @type {import('dictionary-importer').Summary[]} */
        const publishedReplacements = [];
        /** @type {{title: string, originalTitle: string, token: string, summary: Record<string, unknown>}[]} */
        const restorableReplacedTitles = [];
        /** @type {number} */
        let removedEmptyTitleRows = 0;
        /** @type {number} */
        let parseErrorCount = 0;
        for (const row of rows) {
            const id = this._asNumber(row.id, 0);
            const title = this._asString(row.title);
            const summaryJson = this._asString(row.summaryJson);
            let summaryParseFailed = false;
            /** @type {unknown} */
            let summary;
            try {
                summary = /** @type {unknown} */ (parseJson(summaryJson));
            } catch (_) {
                summary = null;
                summaryParseFailed = true;
            }
            if (summaryParseFailed) {
                parseErrorCount += 1;
            }
            const summaryObject = (
                typeof summary === 'object' &&
                summary !== null &&
                !Array.isArray(summary)
            ) ?
                summary :
                null;
            const validSummary = summaryObject !== null && Reflect.get(summaryObject, 'importSuccess') !== false;
            if (title.length > 0 && !isRecognizedTransientUpdateTitle(title, summary) && validSummary) {
                installedTitles.add(title);
                if (summaryObject !== null && Reflect.get(summaryObject, 'title') === title && typeof Reflect.get(summaryObject, 'replacedDictionaryTitle') === 'string') {
                    publishedReplacements.push(/** @type {import('dictionary-importer').Summary} */ (summaryObject));
                }
            }
            if (title.length > 0 && isRecognizedTransientUpdateTitle(title, summary)) {
                const transientInfo = parseTransientUpdateTitleInfo(title);
                const originalTitle = title.replace(/ \[(?:update-staging|cutover|replaced) [^\]]+\]$/, '');
                if (
                    transientInfo !== null &&
                    transientInfo.stage === 'replaced' &&
                    originalTitle.length > 0 &&
                    validSummary &&
                    summaryObject !== null
                ) {
                    const restoredSummary = {...summaryObject, title: originalTitle};
                    delete restoredSummary.transientUpdateStage;
                    delete restoredSummary.updateSessionToken;
                    restorableReplacedTitles.push({title, originalTitle, token: transientInfo.token, summary: restoredSummary});
                }
                dictionaryTitlesToDelete.add(title);
                continue;
            }
            if (validSummary) {
                continue;
            }
            if (title.length === 0) {
                db.exec({sql: 'DELETE FROM dictionaries WHERE id = $id', bind: {$id: id}});
                log.warn('Removed incomplete dictionary summary row with empty title.');
                removedEmptyTitleRows += 1;
                continue;
            }
            dictionaryTitlesToDelete.add(title);
        }

        /** @type {string[]} */
        const restoredTitles = [];
        /** @type {string[]} */
        const failedTitles = [];
        /** @type {string[]} */
        const removedTitles = [];
        const completed = getCompletedDictionaryReplacements(publishedReplacements);
        for (const {title, originalTitle, token, summary} of restorableReplacedTitles) {
            if (installedTitles.has(originalTitle)) { continue; }
            // A renamed replacement can leave its old backup behind after commit.
            // Only a unique receipt for this operation makes that backup obsolete.
            const candidates = completed.get(originalTitle);
            if (candidates?.length === 1 && candidates[0].updateSessionToken === token) { continue; }
            const discardIncompleteReplacement = dictionaryTitlesToDelete.delete(originalTitle);
            try {
                if (discardIncompleteReplacement) {
                    // Invalid replacement metadata may alias the backup's immutable
                    // record storage. Remove metadata only; startup integrity cleanup
                    // can reclaim any truly unreferenced shards after restoration.
                    await this._discardIncompleteReplacementMetadata(originalTitle);
                    removedTitles.push(originalTitle);
                }
                // Term-record storage has immutable identity. Restoring the
                // logical title is a SQLite-only cutover and must retain the
                // storage name recorded by the moved-aside summary.
                await this.replaceDictionaryTitle(title, originalTitle, summary, null);
                dictionaryTitlesToDelete.delete(title);
                installedTitles.add(originalTitle);
                restoredTitles.push(originalTitle);
                log.warn(`Restored interrupted dictionary update during startup: ${title} -> ${originalTitle}`);
            } catch (e) {
                const error = toError(e);
                // Keep the authoritative recovery copy for the next startup.
                // Deleting it here can turn a transient OPFS failure into
                // permanent dictionary loss.
                dictionaryTitlesToDelete.delete(title);
                failedTitles.push(title);
                log.error(new Error(`Failed to restore interrupted dictionary update '${title}': ${error.message}`));
            }
        }

        for (const dictionaryTitle of dictionaryTitlesToDelete) {
            try {
                await this.deleteDictionary(dictionaryTitle, 1000, () => {});
                log.warn(`Removed incomplete dictionary import during startup: ${dictionaryTitle}`);
                removedTitles.push(dictionaryTitle);
            } catch (e) {
                const error = toError(e);
                log.error(new Error(`Failed to remove incomplete dictionary import '${dictionaryTitle}': ${error.message}`));
                failedTitles.push(dictionaryTitle);
            }
        }

        const summary = {
            scannedCount: rows.length,
            removedCount: removedTitles.length + removedEmptyTitleRows,
            removedTitles: [...removedTitles].sort((a, b) => a.localeCompare(b)),
            restoredTitles: [...restoredTitles].sort((a, b) => a.localeCompare(b)),
            removedEmptyTitleRows,
            failedCount: failedTitles.length,
            failedTitles: [...failedTitles].sort((a, b) => a.localeCompare(b)),
            parseErrorCount,
        };
        this._startupCleanupIncompleteImportsSummary = summary;
        reportDiagnostics('dictionary-startup-cleanup-summary', summary);
        return summary;
    }

    /**
     * @param {string} title
     * @returns {Promise<void>}
     */
    async _discardIncompleteReplacementMetadata(title) {
        const db = this._requireDb();
        await this._beginImmediateTransaction(db);
        try {
            for (const table of ['termMeta', 'kanji', 'kanjiMeta', 'tagMeta', 'media', 'sharedGlossaryArtifacts']) {
                db.exec({sql: `DELETE FROM ${table} WHERE dictionary = $title`, bind: {$title: title}});
            }
            db.exec({sql: 'DELETE FROM dictionaries WHERE title = $title', bind: {$title: title}});
            db.exec('COMMIT');
        } catch (error) {
            try {
                db.exec('ROLLBACK');
            } catch (rollbackError) {
                const errors = [toError(error), toError(rollbackError)];
                this._quarantineBulkImportConnection(errors);
                throw new AggregateError(errors, 'Failed to discard incomplete replacement metadata and roll back');
            }
            throw error;
        }
        this._unregisterTermRecordStorageName(title);
        this._termsVirtualTableDirty = true;
        this._clearCachedStatements();
        this._stagedBulkImportTagMetaByDictionary.clear();
        this._glossarySearchIndexInvalidatedDuringBulkImport.clear();
        this._clearSharedGlossaryArtifactCaches();
    }

    /**
     * @returns {Promise<{
     *   scannedCount: number,
     *   expectedTermDictionaryCount: number,
     *   missingShardDictionaryCount: number,
     *   missingShardDictionaryNames: string[],
     *   removedCount: number,
     *   removedTitles: string[],
     *   markedReimportRequiredCount: number,
     *   markedReimportRequiredTitles: string[],
     *   failedCount: number,
     *   failedTitles: string[],
     *   parseErrorCount: number,
     *   shardIntegrity: {
     *     expectedShardCount: number,
     *     actualShardCount: number,
     *     missingShardCount: number,
     *     missingShardFileNames: string[],
     *     missingDictionaryNames: string[],
     *     orphanShardCount: number,
     *     orphanShardFileNames: string[],
     *     orphanDictionaryNames: string[],
     *     removedOrphanShardCount: number,
     *     invalidShardPayloadCount: number,
     *     invalidShardFileNames: string[],
     *     rewroteAllShardsFromMemory: boolean
     *   }
     * }>}
     */
    async _cleanupMissingTermRecordShards() {
        this._assertImportJournalReleasedForMutation();
        const db = this._requireDb();
        const rows = db.selectObjects('SELECT title, summaryJson FROM dictionaries ORDER BY id ASC');
        /** @type {string[]} */
        const expectedTermDictionaryNames = [];
        let parseErrorCount = 0;
        for (const row of rows) {
            const title = this._asString(row.title);
            if (title.length === 0) { continue; }
            let summary;
            try {
                summary = /** @type {unknown} */ (parseJson(this._asString(row.summaryJson)));
            } catch (_) {
                ++parseErrorCount;
                continue;
            }
            if (typeof summary !== 'object' || summary === null || Array.isArray(summary)) {
                continue;
            }
            const counts = /** @type {unknown} */ (Reflect.get(summary, 'counts'));
            const terms = (typeof counts === 'object' && counts !== null) ? /** @type {unknown} */ (Reflect.get(counts, 'terms')) : null;
            const total = (typeof terms === 'object' && terms !== null) ? this._asNumber(Reflect.get(terms, 'total'), 0) : 0;
            if (total > 0) {
                expectedTermDictionaryNames.push(this._getTermRecordStorageName(title));
            }
        }
        const shardIntegrity = await this._termRecordStore.verifyIntegrity(expectedTermDictionaryNames);
        const missingShardStorageNames = [...new Set(
            (Array.isArray(shardIntegrity.missingDictionaryNames) ? shardIntegrity.missingDictionaryNames : [])
                .filter((name) => typeof name === 'string' && name.length > 0),
        )].sort((a, b) => a.localeCompare(b));
        const missingShardDictionaryNames = missingShardStorageNames.map(
            (name) => this._getDictionaryNameForTermRecordStorage(name),
        );

        /** @type {string[]} */
        const markedReimportRequiredTitles = [];
        for (let i = 0; i < missingShardDictionaryNames.length; ++i) {
            const title = missingShardDictionaryNames[i];
            const storageName = missingShardStorageNames[i];
            const health = this._termRecordStore.getDictionaryHealth?.(storageName);
            if (health?.status !== 'reimportRequired') {
                this._termRecordStore.markDictionaryReimportRequired(storageName, 'Dictionary record data is missing');
            }
            markedReimportRequiredTitles.push(title);
        }

        const summary = {
            scannedCount: rows.length,
            expectedTermDictionaryCount: expectedTermDictionaryNames.length,
            missingShardDictionaryCount: missingShardDictionaryNames.length,
            missingShardDictionaryNames,
            removedCount: 0,
            removedTitles: [],
            markedReimportRequiredCount: markedReimportRequiredTitles.length,
            markedReimportRequiredTitles: [...markedReimportRequiredTitles].sort((a, b) => a.localeCompare(b)),
            failedCount: 0,
            failedTitles: [],
            parseErrorCount,
            shardIntegrity,
        };
        this._startupCleanupMissingTermRecordShardsSummary = summary;
        reportDiagnostics('dictionary-term-record-integrity-summary', summary);
        return summary;
    }

    /**
     * @param {string[]} dictionaryNames
     * @param {boolean} getTotal
     * @returns {Promise<import('dictionary-database').DictionaryCounts>}
     */
    async getDictionaryCounts(dictionaryNames, getTotal) {
        const db = this._requireDb();
        const tables = ['kanji', 'kanjiMeta', 'termMeta', 'tagMeta', 'media'];
        const summaryRows = db.selectObjects('SELECT title, summaryJson FROM dictionaries');
        /** @type {Map<string, number>} */
        const summaryTermCountByDictionary = new Map();
        /** @type {string[]} */
        const installedDictionaryNames = [];
        const installedDictionaryNameSet = new Set();
        for (const row of summaryRows) {
            const title = this._asString(row.title);
            if (title.length === 0) { continue; }
            if (!installedDictionaryNameSet.has(title)) {
                installedDictionaryNameSet.add(title);
                installedDictionaryNames.push(title);
            }
            const summary = this._safeParseJson(this._asString(row.summaryJson), null);
            const termCount = this._asNumber(summary?.counts?.terms?.total, -1);
            if (Number.isSafeInteger(termCount) && termCount >= 0) {
                summaryTermCountByDictionary.set(title, termCount);
            }
        }
        /** @type {Set<string>} */
        const fallbackDictionaryNames = new Set();
        for (const dictionaryName of dictionaryNames) {
            if (!summaryTermCountByDictionary.has(dictionaryName)) {
                fallbackDictionaryNames.add(dictionaryName);
            }
        }
        if (getTotal) {
            for (const dictionaryName of installedDictionaryNames) {
                if (!summaryTermCountByDictionary.has(dictionaryName)) {
                    fallbackDictionaryNames.add(dictionaryName);
                }
            }
        }
        if (fallbackDictionaryNames.size > 0) {
            await this._termRecordStore.ensureDictionariesLoaded(
                [...fallbackDictionaryNames].map((name) => this._getTermRecordStorageName(name)),
            );
        }
        /**
         * @param {string} dictionaryName
         * @returns {number}
         */
        const getTermCount = (dictionaryName) => summaryTermCountByDictionary.get(dictionaryName) ?? this._getDirectDictionaryRecordCount(dictionaryName);

        /** @type {import('dictionary-database').DictionaryCountGroup[]} */
        const counts = [];

        if (getTotal) {
            /** @type {import('dictionary-database').DictionaryCountGroup} */
            const total = {
                terms: installedDictionaryNames.reduce((sum, dictionaryName) => sum + getTermCount(dictionaryName), 0),
            };
            for (const table of tables) {
                total[table] = this._asNumber(db.selectValue(`SELECT COUNT(*) FROM ${table}`), 0);
            }
            for (const {count} of this._generationMediaByDictionary.values()) { total.media += count; }
            counts.push(total);
        }

        for (const dictionaryName of dictionaryNames) {
            /** @type {import('dictionary-database').DictionaryCountGroup} */
            const countGroup = {terms: 0};
            countGroup.terms = getTermCount(dictionaryName);
            for (const table of tables) {
                countGroup[table] = this._asNumber(
                    db.selectValue(`SELECT COUNT(*) FROM ${table} WHERE dictionary = $dictionary`, {$dictionary: dictionaryName}),
                    0,
                );
            }
            countGroup.media += this._generationMediaByDictionary.get(dictionaryName)?.count ?? 0;
            counts.push(countGroup);
        }

        const total = getTotal ? /** @type {import('dictionary-database').DictionaryCountGroup} */ (counts.shift()) : null;
        return {total, counts};
    }

    /**
     * @param {string} title
     * @returns {Promise<boolean>}
     */
    async dictionaryExists(title) {
        const db = this._requireDb();
        const value = db.selectValue('SELECT 1 FROM dictionaries WHERE title = $title LIMIT 1', {$title: title});
        return typeof value !== 'undefined';
    }

    /**
     * @template {import('dictionary-database').ObjectStoreName} T
     * @param {T} objectStoreName
     * @param {import('dictionary-database').ObjectStoreData<T>[]} items
     * @param {number} start
     * @param {number} count
     * @returns {Promise<void>}
     */
    async bulkAdd(objectStoreName, items, start, count) {
        const db = this._requireDb();

        if (start + count > items.length) {
            count = items.length - start;
        }
        if (count <= 0) { return; }
        if (objectStoreName === 'terms') {
            for (const dictionaryName of new Set(
                items.slice(start, start + count).map((item) => /** @type {import('dictionary-database').DatabaseTermEntry} */ (item).dictionary),
            )) {
                this._invalidateGlossarySearchIndex(dictionaryName);
            }
            this._lastBulkAddTermsMetrics = null;
            this._termEntryContentCache.clear();
            if (!this._bulkImportTransactionOpen) {
                this._clearTermEntryContentMetaCaches();
            }
            this._invalidateTermLookupCaches();
        }

        if (objectStoreName === 'terms') {
            this._restoreSparseTermContentIndex();
            await this._bulkAddTerms(/** @type {import('dictionary-database').ObjectStoreData<'terms'>[]} */ (items), start, count);
            return;
        }
        const descriptor = this._getBulkInsertDescriptor(objectStoreName);
        if (objectStoreName === 'media' && count > descriptor.batchSize) {
            // Limit the amount of blob data SQLite can hold in bound parameters.
            // Keep the normal small statements for a batch with large payloads.
            let bytes = 0;
            for (let i = start, end = start + count; i < end; ++i) {
                bytes += (/** @type {import('dictionary-database').MediaDataArrayBufferContent} */ (items[i])).content.byteLength;
                if (bytes > MEDIA_BULK_INSERT_BATCH_MAX_BYTES) { break; }
            }
            if (bytes <= MEDIA_BULK_INSERT_BATCH_MAX_BYTES) {
                descriptor.batchSize = Math.min(count, MEDIA_BULK_INSERT_BATCH_SIZE);
            }
        }
        const useLocalTransaction = !this._bulkImportTransactionOpen;

        if (useLocalTransaction) {
            await this._beginImmediateTransaction(db);
        }
        /** @type {Set<string>|null} */
        let touchedTagMetaDictionaries = null;
        try {
            if (objectStoreName === 'tagMeta' && this._bulkImportTransactionOpen) {
                touchedTagMetaDictionaries = new Set();
                const tagItems = /** @type {import('dictionary-database').Tag[]} */ (items);
                for (let i = start, end = start + count; i < end; ++i) {
                    const dict = tagItems[i].dictionary;
                    touchedTagMetaDictionaries.add(dict);
                    if (!this._stagedBulkImportTagMetaByDictionary.has(dict)) {
                        const hasExisting = db.selectValue('SELECT 1 FROM tagMeta WHERE dictionary = ? LIMIT 1', [dict]) === 1;
                        this._stagedBulkImportTagMetaByDictionary.set(dict, hasExisting ? null : new Map());
                    }
                }
            }
            await this._bulkInsertWithDescriptor(descriptor, items, start, count);
            if (objectStoreName === 'tagMeta' && this._bulkImportTransactionOpen) {
                const tagItems = /** @type {import('dictionary-database').Tag[]} */ (items);
                for (let i = start, end = start + count; i < end; ++i) {
                    const tag = this._deserializeTagRow(tagItems[i]);
                    const tagMap = this._stagedBulkImportTagMetaByDictionary.get(tag.dictionary);
                    if (tagMap !== null && typeof tagMap !== 'undefined' && !tagMap.has(tag.name)) {
                        tagMap.set(tag.name, tag);
                        if (tagMap.size > 4096) {
                            this._stagedBulkImportTagMetaByDictionary.set(tag.dictionary, null);
                        }
                    }
                }
            }
            if (useLocalTransaction) {
                db.exec('COMMIT');
            }
            if (objectStoreName === 'termMeta' && this._dictionariesWithTermMeta !== null) {
                for (let i = start, end = start + count; i < end; ++i) {
                    this._dictionariesWithTermMeta.add((/** @type {import('dictionary-database').DatabaseTermMeta} */ (items[i])).dictionary);
                }
            } else if (objectStoreName === 'tagMeta') {
                for (let i = start, end = start + count; i < end; ++i) {
                    const dict = (/** @type {import('dictionary-database').Tag} */ (items[i])).dictionary;
                    this._dictionariesWithTagMeta?.add(dict);
                    this._tagMetaByDictionaryCache.delete(dict);
                }
            }
        } catch (e) {
            if (touchedTagMetaDictionaries !== null) {
                for (const dict of touchedTagMetaDictionaries) {
                    this._stagedBulkImportTagMetaByDictionary.set(dict, null);
                }
            }
            if (useLocalTransaction) {
                try {
                    db.exec('ROLLBACK');
                } catch (rollbackError) {
                    // The import summary is inserted before the bulk session
                    // owns cleanup, so this transaction must retire itself.
                    const errors = [toError(e), toError(rollbackError)];
                    this._quarantineBulkImportConnection(errors);
                    throw new AggregateError(errors, 'Dictionary data insertion and rollback failed');
                }
            }
            throw e;
        }
    }

    /**
     * @param {{dictionary: string, rowCount: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: boolean[]|Uint8Array, scoreList: number[]|Int32Array|Float64Array, uniformScore?: number, sequenceList: (number|undefined)[]|Int32Array|Float64Array, contentBytesList: Uint8Array[], contentHash1List?: number[]|Uint32Array, contentHash2List?: number[]|Uint32Array, contentBytesBuffer?: Uint8Array, contentBytesBaseOffset?: number, contentMetaList?: Uint32Array, contentMetaByUniqueIndex?: boolean, contentDictNameList: ((string|null)[]|null), termRecordPreinternedPlan?: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null, uniformContentDictName?: string|null, dictionaryTotalRows?: number, isCompleteCompressedSourceGroup?: boolean}} chunk
     * @returns {Promise<void>}
     */
    async bulkAddArtifactTermsChunk(chunk) {
        this._invalidateGlossarySearchIndex(chunk.dictionary);
        this._lastBulkAddTermsMetrics = null;
        this._termEntryContentCache.clear();
        if (!this._bulkImportTransactionOpen) {
            this._clearTermEntryContentMetaCaches();
        }
        this._invalidateTermLookupCaches();
        if (this._enableTermEntryContentDedup) {
            const hasHashArrays = (
                (Array.isArray(chunk.contentHash1List) || chunk.contentHash1List instanceof Uint32Array) &&
                (Array.isArray(chunk.contentHash2List) || chunk.contentHash2List instanceof Uint32Array)
            );
            const hasContentSlab = (
                chunk.contentBytesBuffer instanceof Uint8Array &&
                chunk.contentMetaList instanceof Uint32Array &&
                (chunk.contentMetaByUniqueIndex === true || chunk.contentMetaList.length >= chunk.rowCount * 4)
            );
            if (hasHashArrays || hasContentSlab) {
                await this._bulkAddArtifactTermsChunkWithContentDedup(chunk);
                return;
            }
            this._restoreSparseTermContentIndex();
            const rows = this._materializeArtifactChunkTermEntries(chunk);
            await this._bulkAddTerms(rows, 0, rows.length);
            return;
        }
        await this._bulkAddArtifactTermsChunkWithoutContentDedup(chunk);
    }

    /**
     * @returns {Record<string, number>|null}
     */
    getLastBulkAddTermsMetrics() {
        return this._lastBulkAddTermsMetrics;
    }

    /**
     * @param {{dictionary: string, rowCount: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: boolean[]|Uint8Array, scoreList: number[]|Int32Array|Float64Array, uniformScore?: number, sequenceList: (number|undefined)[]|Int32Array|Float64Array, contentBytesList: Uint8Array[], contentDictNameList: ((string|null)[]|null)}} chunk
     * @returns {import('dictionary-database').DatabaseTermEntry[]}
     */
    _materializeArtifactChunkTermEntries(chunk) {
        const count = chunk.rowCount;
        /** @type {import('dictionary-database').DatabaseTermEntry[]} */
        const rows = new Array(count);
        for (let i = 0; i < count; ++i) {
            const expressionBytes = chunk.expressionBytesList[i];
            const readingEqualsExpression = chunk.readingEqualsExpressionList[i] === true || chunk.readingEqualsExpressionList[i] === 1;
            const readingBytes = readingEqualsExpression ? expressionBytes : chunk.readingBytesList[i];
            const expression = this._decodeArtifactTermField(expressionBytes);
            const reading = readingEqualsExpression ? expression : this._decodeArtifactTermField(readingBytes);
            const sequenceValue = chunk.sequenceList[i];
            rows[i] = {
                dictionary: chunk.dictionary,
                expression,
                reading,
                expressionBytes,
                readingBytes: readingEqualsExpression ? void 0 : readingBytes,
                readingEqualsExpression,
                expressionReverse: null,
                readingReverse: null,
                rules: '',
                definitionTags: '',
                termTags: '',
                glossary: [],
                score: chunk.uniformScore ?? chunk.scoreList[i] ?? 0,
                sequence: typeof sequenceValue === 'number' && sequenceValue >= 0 ? sequenceValue : null,
                termEntryContentBytes: chunk.contentBytesList[i],
                termEntryContentDictName: Array.isArray(chunk.contentDictNameList) ? (chunk.contentDictNameList[i] ?? null) : null,
            };
        }
        return rows;
    }

    /**
     * Field-leading U+FEFF is data, not a document BOM. Browser decoders reject
     * shared WASM views; copy just the bounded field while the chunk is owned.
     * @param {Uint8Array} bytes
     * @returns {string}
     */
    _decodeArtifactTermField(bytes) {
        return this._termFieldTextDecoder.decode(bytes.buffer instanceof ArrayBuffer ? bytes : Uint8Array.from(bytes));
    }

    /**
     * @param {string} dictionary
     * @returns {{contentOffset: number, contentLength: number, contentDictName: string, uncompressedLength: number}|null}
     * @throws {TermContentLookupReadError} When metadata cannot be read.
     */
    _getSharedGlossaryArtifactMeta(dictionary) {
        const cached = this._sharedGlossaryArtifactMetaByDictionary.get(dictionary);
        if (typeof cached !== 'undefined') {
            return cached;
        }
        let row;
        try {
            const db = this._requireDb();
            row = db.selectObject(
                'SELECT contentOffset, contentLength, contentDictName, uncompressedLength FROM sharedGlossaryArtifacts WHERE dictionary = $dictionary LIMIT 1',
                {$dictionary: dictionary},
            );
        } catch (error) {
            // A failed metadata read does not establish corrupt dictionary data.
            throw new TermContentLookupReadError(
                'temporarilyUnavailable',
                'Shared glossary metadata is temporarily unavailable',
                {cause: error},
            );
        }
        if (typeof row === 'undefined') {
            return null;
        }
        const meta = {
            contentOffset: this._asNumber(row.contentOffset, -1),
            contentLength: this._asNumber(row.contentLength, 0),
            contentDictName: this._asString(row.contentDictName),
            uncompressedLength: this._asNumber(row.uncompressedLength, 0),
        };
        this._sharedGlossaryArtifactMetaByDictionary.set(dictionary, meta);
        return meta;
    }

    /**
     * @param {string} dictionary
     * @param {number} glossaryOffset
     * @param {number} glossaryLength
     * @returns {Promise<Uint8Array>}
     */
    async _readCompressedSharedGlossarySlice(dictionary, glossaryOffset, glossaryLength) {
        const cached = this._sharedGlossaryArtifactInflatedByDictionary.get(dictionary);
        if (cached instanceof Uint8Array) {
            return this._getCheckedSharedGlossarySlice(dictionary, cached, glossaryOffset, glossaryLength);
        }
        const existingPromise = this._sharedGlossaryArtifactInflatePromiseByDictionary.get(dictionary);
        if (typeof existingPromise !== 'undefined') {
            const inflatedBytes = await existingPromise;
            return this._getCheckedSharedGlossarySlice(dictionary, inflatedBytes, glossaryOffset, glossaryLength);
        }
        const promise = this._inflateSharedGlossaryArtifact(dictionary);
        const generation = this._sharedGlossaryArtifactGeneration;
        this._sharedGlossaryArtifactInflatePromiseByDictionary.set(dictionary, promise);
        try {
            const inflatedBytes = await promise;
            if (generation === this._sharedGlossaryArtifactGeneration) {
                this._sharedGlossaryArtifactInflatedByDictionary.set(dictionary, inflatedBytes);
            }
            return this._getCheckedSharedGlossarySlice(dictionary, inflatedBytes, glossaryOffset, glossaryLength);
        } finally {
            if (this._sharedGlossaryArtifactInflatePromiseByDictionary.get(dictionary) === promise) {
                this._sharedGlossaryArtifactInflatePromiseByDictionary.delete(dictionary);
            }
        }
    }

    /** */
    _clearSharedGlossaryArtifactCaches() {
        ++this._sharedGlossaryArtifactGeneration;
        this._sharedGlossaryArtifactMetaByDictionary.clear();
        this._sharedGlossaryArtifactInflatedByDictionary.clear();
        this._sharedGlossaryArtifactInflatePromiseByDictionary.clear();
    }

    /**
     * @param {string} dictionary
     * @param {Uint8Array} bytes
     * @param {number} offset
     * @param {number} length
     * @returns {Uint8Array}
     * @throws {RangeError} When the requested slice is outside the decoded glossary.
     */
    _getCheckedSharedGlossarySlice(dictionary, bytes, offset, length) {
        if (
            !Number.isSafeInteger(offset) ||
            !Number.isSafeInteger(length) ||
            offset < 0 ||
            length < 0 ||
            offset > bytes.byteLength ||
            length > bytes.byteLength - offset
        ) {
            throw new RangeError(
                `Shared glossary span is out of bounds for ${dictionary}: ` +
                `offset=${offset} length=${length} bytes=${bytes.byteLength}`,
            );
        }
        return bytes.subarray(offset, offset + length);
    }

    /**
     * @param {Iterable<string>} dictionaries
     * @returns {Promise<void>}
     */
    async _warmSharedGlossaryArtifacts(dictionaries) {
        for (const dictionary of dictionaries) {
            try {
                const meta = this._getSharedGlossaryArtifactMeta(dictionary);
                if (
                    meta === null ||
                    meta.contentDictName !== RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME ||
                    this._sharedGlossaryArtifactInflatedByDictionary.has(dictionary)
                ) {
                    continue;
                }
                await this._readCompressedSharedGlossarySlice(dictionary, 0, 0);
            } catch (error) {
                reportDiagnostics('dictionary-shared-glossary-warm-error', {
                    dictionary,
                    error: `${error}`,
                });
            }
        }
    }

    /**
     * @param {string} dictionary
     * @returns {Promise<Uint8Array>}
     */
    async _inflateSharedGlossaryArtifact(dictionary) {
        const meta = this._getSharedGlossaryArtifactMeta(dictionary);
        if (meta === null) { return new Uint8Array(0); }
        if (
            !Number.isSafeInteger(meta.contentOffset) || meta.contentOffset < 0 ||
            !Number.isSafeInteger(meta.contentLength) || meta.contentLength <= 0 ||
            !Number.isSafeInteger(meta.contentOffset + meta.contentLength)
        ) {
            throw new TermContentLookupReadError('corrupt', 'Shared glossary byte range is invalid');
        }
        if (
            meta.contentDictName === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME &&
            (!Number.isSafeInteger(meta.uncompressedLength) || meta.uncompressedLength <= 0)
        ) {
            throw new TermContentLookupReadError('corrupt', 'Compressed shared glossary decoded length is invalid');
        }
        const readResult = meta.contentDictName === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME ?
            await this._termContentBlockStore.readDecodedFrameDetailed({kind: 'shared-glossary',
                logicalOffset: meta.contentOffset,
                recordLength: meta.contentLength,
                sourceStoredLength: meta.contentLength,
                originalCodecId: null,
                expectedDecodedLength: meta.uncompressedLength,
                originalEnvelope: 'none'}) :
            await this._termContentBlockStore.readDetailed(meta.contentOffset, meta.contentLength, 'raw');
        if (readResult.status !== 'ok') {
            throw new TermContentLookupReadError(readResult.status, readResult.reason, 'cause' in readResult ? {cause: readResult.cause} : {});
        }
        const inflatedBytes = readResult.bytes;
        if (meta.uncompressedLength > 0 && inflatedBytes.byteLength !== meta.uncompressedLength) {
            throw new TermContentLookupReadError(
                'corrupt',
                `Shared glossary decoded length mismatch: expected ${meta.uncompressedLength}, got ${inflatedBytes.byteLength}`,
            );
        }
        return inflatedBytes;
    }

    /**
     * @param {string} dictionary
     * @param {Uint8Array} bytes
     * @param {string} contentDictName
     * @param {number} uncompressedLength
     * @returns {Promise<{offset: number, length: number}>}
     */
    async appendRawSharedGlossaryArtifact(dictionary, bytes, contentDictName, uncompressedLength) {
        const spans = await this._termContentStore.appendBatch([bytes]);
        const span = spans.length > 0 ? spans[0] : {offset: 0, length: 0};
        const db = this._requireDb();
        db.exec({
            sql: `
                INSERT INTO sharedGlossaryArtifacts(dictionary, contentOffset, contentLength, contentDictName, uncompressedLength)
                VALUES($dictionary, $contentOffset, $contentLength, $contentDictName, $uncompressedLength)
                ON CONFLICT(dictionary) DO UPDATE SET
                    contentOffset = excluded.contentOffset,
                    contentLength = excluded.contentLength,
                    contentDictName = excluded.contentDictName,
                    uncompressedLength = excluded.uncompressedLength
            `,
            bind: {
                $dictionary: dictionary,
                $contentOffset: span.offset,
                $contentLength: span.length,
                $contentDictName: contentDictName,
                $uncompressedLength: Math.max(0, uncompressedLength),
            },
        });
        this._sharedGlossaryArtifactMetaByDictionary.set(dictionary, {
            contentOffset: span.offset,
            contentLength: span.length,
            contentDictName,
            uncompressedLength: Math.max(0, uncompressedLength),
        });
        ++this._sharedGlossaryArtifactGeneration;
        this._sharedGlossaryArtifactInflatedByDictionary.delete(dictionary);
        this._sharedGlossaryArtifactInflatePromiseByDictionary.delete(dictionary);
        return span;
    }

    /**
     * Pre-session capability check: whether generation media will be writable
     * once the bulk import session opens.
     * @returns {boolean}
     */
    canPrepareGenerationMedia() {
        return !this._usesFallbackStorage && DictionaryGenerationMediaStore.supportsWrite();
    }

    /**
     * Whether external media blobs can be appended to OPFS without materializing
     * the entire payload into JS heap fallback storage.
     * @returns {boolean}
     */
    canWriteExternalMediaBlob() {
        return !this._usesFallbackStorage;
    }

    /**
     * @returns {boolean}
     */
    canWriteGenerationMedia() {
        return !this._usesFallbackStorage && this._bulkImportState === BULK_IMPORT_STATE_ACTIVE &&
        this._bulkImportTransactionOpen && this._bulkImportJournalRecord !== null &&
        this._generationMediaWrite === null && DictionaryGenerationMediaStore.supportsWrite();
    }

    /**
     * The existing bulk-import journal owns this file by its unique session ID
     * even if the worker dies before the complete summary is published.
     * @param {Blob} blob
     * @param {import('./dictionary-generation-media-store.js').GenerationMediaIndex} plan
     * @returns {Promise<boolean>} Whether the pack was written, or the caller can use ordinary media storage.
     */
    async writeGenerationMedia(blob, plan) {
        if (!this.canWriteGenerationMedia() || this._bulkImportJournalRecord === null) {
            throw new Error('No active owner for dictionary generation media');
        }
        const {sessionId: generationId} = this._bulkImportJournalRecord;
        const descriptor = {...plan.descriptor};
        const promise = Promise.resolve().then(async () => await this._generationMediaStore.write(generationId, blob, {descriptor, index: plan.index}));
        const write = {generationId, descriptorKey: encodeGenerationMediaDescriptor(descriptor), promise, cancel: null, cleanup: null};
        this._generationMediaWrite = write;
        try {
            await promise;
            return true;
        } catch (error) {
            await this._rollbackGenerationMedia(generationId);
            if (this._generationMediaWrite !== write || this._bulkImportState !== BULK_IMPORT_STATE_ACTIVE) { throw error; }
            this._generationMediaWrite = null;
            reportDiagnostics('dictionary-generation-media-write-fallback', {reason: toError(error).message});
            return false;
        }
    }

    /**
     * Prewarms the generation media OPFS I/O worker while media validation runs.
     */
    prewarmGenerationMediaImportWorker() {
        this._generationMediaStore?.prewarmImportWorker();
    }

    /**
     * Register the readonly worker's verified Blob under the live journal.
     * The returned owner only seals or discards this exact staged operation.
     * @param {Blob} blob
     * @param {import('./dictionary-generation-media-store.js').GenerationMediaIndex} plan
     * @returns {{seal: (plan: import('./dictionary-generation-media-store.js').GenerationMediaIndex) => Promise<void>, discard: () => Promise<void>}}
     * @throws {Error} If no active import owns the payload.
     */
    stageGenerationMediaPayload(blob, plan) {
        if (!this.canWriteGenerationMedia() || this._bulkImportJournalRecord === null) {
            throw new Error('No active owner for staged generation media');
        }
        const {sessionId: generationId} = this._bulkImportJournalRecord;
        const staged = this._generationMediaStore.stage(generationId, blob, plan);
        /** @type {NonNullable<DictionaryDatabase['_generationMediaWrite']>} */
        const write = {generationId, descriptorKey: null, promise: staged.promise, cancel: staged.cancel, cleanup: null};
        // No OPFS work runs until the microtask after this assignment.
        this._generationMediaWrite = write;
        void write.promise.catch(() => {});
        return {
            seal: async (selectedPlan) => {
                if (
                    this._generationMediaWrite !== write || this._bulkImportState !== BULK_IMPORT_STATE_ACTIVE ||
                    write.cleanup !== null || this._bulkImportJournalRecord?.sessionId !== generationId
                ) {
                    throw new Error('Staged generation media no longer owns this import');
                }
                write.descriptorKey = staged.select(selectedPlan);
                await write.promise;
            },
            discard: async () => {
                if (this._generationMediaWrite !== write || this._bulkImportState !== BULK_IMPORT_STATE_ACTIVE) { return; }
                await this._rollbackGenerationMedia(generationId);
                if (this._generationMediaWrite === write && this._bulkImportState === BULK_IMPORT_STATE_ACTIVE) {
                    this._generationMediaWrite = null;
                }
            },
        };
    }

    /**
     * Begin a journal-owned media range write before source CRC validation
     * completes. Publication still requires the completed validated index.
     * @param {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} geometry
     * @returns {{appendRange: (offset: number, data: Blob|Uint8Array, expectedTotalBytes?: number) => Promise<void>, acquireDirectWritePort: () => ({port: MessagePort, payloadOffset: number, maxDataBytes: number}|null), recordDirectRange: (offset: number, size: number, expectedTotalBytes?: number) => void, beginSeal: (plan: import('./dictionary-generation-media-store.js').GenerationMediaIndex) => void, seal: (plan: import('./dictionary-generation-media-store.js').GenerationMediaIndex) => Promise<void>, discard: () => Promise<void>, getTimings: () => Record<string, number>}}
     * @throws {Error} If there is no active journal-owned media import.
     */
    stageGenerationMediaPayloadRanges(geometry) {
        if (!this.canWriteGenerationMedia() || this._bulkImportJournalRecord === null) {
            throw new Error('No active owner for staged generation media ranges');
        }
        const {sessionId: generationId} = this._bulkImportJournalRecord;
        const staged = this._generationMediaStore.stageRanges(generationId, geometry);
        /** @type {NonNullable<DictionaryDatabase['_generationMediaWrite']>} */
        const write = {generationId, descriptorKey: null, promise: staged.promise, cancel: staged.cancel, cleanup: null};
        this._generationMediaWrite = write;
        void write.promise.catch(() => {});
        /**
         * @param {import('./dictionary-generation-media-store.js').GenerationMediaIndex} selectedPlan
         * @throws {Error} If the staged media range write no longer owns this import.
         */
        const beginSeal = (selectedPlan) => {
            if (
                this._generationMediaWrite !== write || this._bulkImportState !== BULK_IMPORT_STATE_ACTIVE ||
                write.cleanup !== null || this._bulkImportJournalRecord?.sessionId !== generationId
            ) {
                throw new Error('Staged generation media ranges no longer own this import');
            }
            write.descriptorKey = staged.select(selectedPlan);
        };
        return {
            appendRange: staged.appendRange,
            acquireDirectWritePort: staged.acquireDirectWritePort,
            recordDirectRange: staged.recordDirectRange,
            getTimings: staged.getTimings,
            beginSeal,
            seal: async (selectedPlan) => {
                beginSeal(selectedPlan);
                await write.promise;
            },
            discard: async () => {
                if (this._generationMediaWrite !== write || this._bulkImportState !== BULK_IMPORT_STATE_ACTIVE) { return; }
                await this._rollbackGenerationMedia(generationId);
                if (this._generationMediaWrite === write && this._bulkImportState === BULK_IMPORT_STATE_ACTIVE) {
                    this._generationMediaWrite = null;
                }
            },
        };
    }

    /**
     * @param {import('./dictionary-generation-media-store.js').GenerationMediaDescriptor|undefined} descriptor
     */
    async _awaitGenerationMediaPublication(descriptor) {
        const write = this._generationMediaWrite;
        if (write === null && typeof descriptor === 'undefined') { return; }
        if (
            write === null ||
            write.generationId !== this._bulkImportJournalRecord?.sessionId ||
            write.cleanup !== null ||
            !isGenerationMediaDescriptor(descriptor) ||
            write.descriptorKey !== encodeGenerationMediaDescriptor(descriptor)
        ) {
            throw new Error('Generation media publication does not match the owned write');
        }
        await write.promise;
    }

    /**
     * @param {string} generationId
     */
    async _rollbackGenerationMedia(generationId) {
        const write = this._generationMediaWrite;
        if (write === null) {
            await this._generationMediaStore.remove(generationId);
            return;
        }
        if (write.generationId !== generationId) {
            throw new Error('Generation media rollback does not own the active write');
        }
        write.cancel?.();
        write.cleanup ??= (async () => {
            // Failed/cancelled writes still have to settle before we unlink.
            // All concurrent cleanup requests join this same operation.
            await write.promise.catch(() => {});
            await this._generationMediaStore.remove(generationId);
        })();
        await write.cleanup;
    }

    /**
     * @param {Uint8Array} bytes
     * @param {{omitOverlay?: boolean, transferOwnedChunks?: boolean}} [options]
     * @returns {Promise<{offset: number, length: number}>}
     */
    async appendMediaContentBytes(bytes, options) {
        if (
            (options?.omitOverlay === true || options?.transferOwnedChunks === true) &&
            typeof this._termContentStore.appendBatchWithDerivedChunks === 'function'
        ) {
            const result = await this._termContentStore.appendBatchWithDerivedChunks([bytes], () => [], options);
            return result.primaryLengths.length > 0 ?
                {offset: result.primaryOffsets[0], length: result.primaryLengths[0]} :
                {offset: 0, length: 0};
        }
        const spans = await this._termContentStore.appendBatch([bytes]);
        return spans.length > 0 ? spans[0] : {offset: 0, length: 0};
    }

    /**
     * @param {Blob} blob
     * @returns {Promise<{offset: number, length: number}>}
     */
    async appendMediaContentBlob(blob) {
        return await this._termContentStore.appendBlob(blob);
    }

    /**
     * @returns {Promise<void>}
     */
    async flushMediaContentImportWrites() {
        await this._termContentStore.flushImportWrites();
    }

    /**
     * Collects metrics and frees byte budget for already-settled pipelined
     * early term-content persistence operations in FIFO order.
     * @param {ReturnType<typeof createTermImportMetrics>|null} importMetrics
     */
    _collectSettledEarlyTermContentCompletions(importMetrics) {
        while (this._pendingEarlyTermContentCompletions.length > 0 && this._pendingEarlyTermContentCompletions[0].settled) {
            const entry = this._pendingEarlyTermContentCompletions.shift();
            if (entry === void 0) { break; }
            if (!entry.accounted) {
                entry.accounted = true;
                this._pendingEarlyTermContentBytes = Math.max(0, this._pendingEarlyTermContentBytes - entry.bytes);
            }
            if (entry.error !== null && this._pendingEarlyTermContentError === null) {
                this._pendingEarlyTermContentError = entry.error;
            }
            if (importMetrics !== null && entry.blockProfile !== null) {
                this._addTermContentBlockProfile(importMetrics, entry.blockProfile);
                importMetrics.contentStoreMs += entry.contentStoreMs;
                importMetrics.contentAppendMs += entry.contentAppendMs;
            }
        }
    }

    /**
     * Drains pipelined early term-content persistence operations down to the
     * requested in-flight count and byte budget, surfacing the first error once
     * all active owners have released their buffers.
     * @param {{throwOnError?: boolean, importMetrics?: ReturnType<typeof createTermImportMetrics>|null, maxRemaining?: number, maxRemainingBytes?: number}} [options]
     * @returns {Promise<void>}
     */
    async _drainPendingEarlyTermContentCompletions({
        throwOnError = true,
        importMetrics = null,
        maxRemaining = 0,
        maxRemainingBytes = Infinity,
    } = {}) {
        this._collectSettledEarlyTermContentCompletions(importMetrics);
        while (
            this._pendingEarlyTermContentCompletions.length > maxRemaining ||
            (this._pendingEarlyTermContentCompletions.length > 1 && this._pendingEarlyTermContentBytes > maxRemainingBytes)
        ) {
            const entry = this._pendingEarlyTermContentCompletions.shift();
            if (entry === void 0) { break; }
            await entry.promise;
            if (!entry.accounted) {
                entry.accounted = true;
                this._pendingEarlyTermContentBytes = Math.max(0, this._pendingEarlyTermContentBytes - entry.bytes);
            }
            if (entry.error !== null && this._pendingEarlyTermContentError === null) {
                this._pendingEarlyTermContentError = entry.error;
            }
            if (importMetrics !== null && entry.blockProfile !== null) {
                this._addTermContentBlockProfile(importMetrics, entry.blockProfile);
                importMetrics.contentStoreMs += entry.contentStoreMs;
                importMetrics.contentAppendMs += entry.contentAppendMs;
            }
        }
        if (this._pendingEarlyTermContentError !== null) {
            const remaining = this._pendingEarlyTermContentCompletions.splice(0);
            if (remaining.length > 0) {
                await Promise.allSettled(remaining.map((entry) => entry.promise));
            }
            this._pendingEarlyTermContentBytes = 0;
            const error = this._pendingEarlyTermContentError;
            this._pendingEarlyTermContentError = null;
            if (throwOnError) {
                throw error;
            }
        } else if (maxRemaining === 0) {
            this._pendingEarlyTermContentBytes = 0;
        }
    }

    /**
     * Lets residual term/media content persist while the importer processes
     * metadata and finalizes the dictionary descriptor.
     * @returns {Promise<void>}
     */
    async queuePendingTermContentImportWrites() {
        if (this._earlyTermContentEndPromise !== null) {
            return;
        }
        await this._drainPendingEarlyTermContentCompletions({throwOnError: true});
        await this._termContentStore.queuePendingImportWrites();
    }

    /**
     * @param {import('dictionary-database').MediaDataArrayBufferContent[]} items
     * @returns {Promise<void>}
     */
    async bulkAddExternalMediaRows(items) {
        const db = this._requireDb();
        if (items.length === 0) { return; }
        const useLocalTransaction = !this._bulkImportTransactionOpen;
        if (useLocalTransaction) {
            await this._beginImmediateTransaction(db);
        }
        try {
            for (let i = 0, ii = items.length; i < ii; i += EXTERNAL_MEDIA_BULK_INSERT_BATCH_SIZE) {
                const chunkCount = Math.min(EXTERNAL_MEDIA_BULK_INSERT_BATCH_SIZE, ii - i);
                /** @type {string[]} */
                const valueRows = [];
                /** @type {import('@sqlite.org/sqlite-wasm').Bindable[]} */
                const bind = [];
                for (let j = 0; j < chunkCount; ++j) {
                    const row = items[i + j];
                    valueRows.push('(?, ?, ?, ?, ?, x\'\', ?, ?, ?, ?)');
                    bind.push(
                        row.dictionary,
                        row.path,
                        row.mediaType,
                        row.width,
                        row.height,
                        typeof row.contentOffset === 'number' ? row.contentOffset : 0,
                        typeof row.contentLength === 'number' ? row.contentLength : 0,
                        typeof row.contentCompressionMethod === 'number' ? row.contentCompressionMethod : ZIP_COMPRESSION_METHOD_STORE,
                        typeof row.contentUncompressedLength === 'number' ? row.contentUncompressedLength : (typeof row.contentLength === 'number' ? row.contentLength : 0),
                    );
                }
                const sql = 'INSERT INTO media(dictionary, path, mediaType, width, height, content, contentOffset, contentLength, contentCompressionMethod, contentUncompressedLength) VALUES ' + valueRows.join(',');
                const stmt = this._getCachedStatement(sql);
                stmt.reset(true);
                stmt.bind(bind);
                stmt.step();
            }
            if (useLocalTransaction) {
                db.exec('COMMIT');
            }
        } catch (e) {
            if (useLocalTransaction) {
                try { db.exec('ROLLBACK'); } catch (_) { /* NOP */ }
            }
            throw e;
        }
    }

    /**
     * @param {string} dictionary
     * @param {Array<{path: string, mediaType: string, packedOffset: number, packedLength: number, compressionMethod?: number, uncompressedLength?: number}>} items
     * @param {number} baseOffset
     * @param {boolean} preserveCompressedMedia
     * @returns {Promise<void>}
     */
    async bulkAddExternalMediaManifestRows(dictionary, items, baseOffset, preserveCompressedMedia = false) {
        const db = this._requireDb();
        if (items.length === 0) { return; }
        const useLocalTransaction = !this._bulkImportTransactionOpen;
        if (useLocalTransaction) {
            await this._beginImmediateTransaction(db);
        }
        try {
            for (let i = 0, ii = items.length; i < ii; i += EXTERNAL_MEDIA_BULK_INSERT_BATCH_SIZE) {
                const chunkCount = Math.min(EXTERNAL_MEDIA_BULK_INSERT_BATCH_SIZE, ii - i);
                /** @type {string[]} */
                const valueRows = [];
                /** @type {import('@sqlite.org/sqlite-wasm').Bindable[]} */
                const bind = [];
                for (let j = 0; j < chunkCount; ++j) {
                    const row = items[i + j];
                    valueRows.push('(?, ?, ?, ?, ?, x\'\', ?, ?, ?, ?)');
                    const packedLength = row.packedLength;
                    const compressionMethod = preserveCompressedMedia ?
                        (typeof row.compressionMethod === 'number' ? row.compressionMethod : ZIP_COMPRESSION_METHOD_STORE) :
                        ZIP_COMPRESSION_METHOD_STORE;
                    const uncompressedLength = preserveCompressedMedia ?
                        (typeof row.uncompressedLength === 'number' ? row.uncompressedLength : packedLength) :
                        packedLength;
                    const isEmptyEntry = packedLength === 0 || (preserveCompressedMedia && uncompressedLength === 0);
                    bind.push(
                        dictionary,
                        row.path,
                        row.mediaType,
                        0,
                        0,
                        isEmptyEntry ? 0 : baseOffset + row.packedOffset,
                        isEmptyEntry ? 0 : packedLength,
                        isEmptyEntry ? ZIP_COMPRESSION_METHOD_STORE : compressionMethod,
                        isEmptyEntry ? 0 : uncompressedLength,
                    );
                }
                const sql = 'INSERT INTO media(dictionary, path, mediaType, width, height, content, contentOffset, contentLength, contentCompressionMethod, contentUncompressedLength) VALUES ' + valueRows.join(',');
                const stmt = this._getCachedStatement(sql);
                stmt.reset(true);
                stmt.bind(bind);
                stmt.step();
            }
            if (useLocalTransaction) {
                db.exec('COMMIT');
            }
        } catch (e) {
            if (useLocalTransaction) {
                try { db.exec('ROLLBACK'); } catch (_) { /* NOP */ }
            }
            throw e;
        }
    }

    /**
     * @param {{table: string, columnsSql: string, rowPlaceholderSql: string, batchSize: number, bindRow: (item: unknown) => import('@sqlite.org/sqlite-wasm').Bindable[]}} descriptor
     * @param {unknown[]} items
     * @param {number} start
     * @param {number} count
     * @returns {Promise<void>}
     */
    async _bulkInsertWithDescriptor(descriptor, items, start, count) {
        const {table, columnsSql, rowPlaceholderSql, batchSize, bindRow} = descriptor;
        for (let i = start, ii = start + count; i < ii; i += batchSize) {
            const chunkCount = Math.min(batchSize, ii - i);
            /** @type {string[]} */
            const valueRows = [];
            /** @type {import('@sqlite.org/sqlite-wasm').Bindable[]} */
            const bind = [];
            for (let j = 0; j < chunkCount; ++j) {
                valueRows.push(rowPlaceholderSql);
                const rowBind = bindRow(items[i + j]);
                for (const value of rowBind) {
                    bind.push(value);
                }
            }
            const sql = `INSERT INTO ${table}(${columnsSql}) VALUES ${valueRows.join(',')}`;
            const stmt = this._getCachedStatement(sql);
            stmt.reset(true);
            stmt.bind(bind);
            stmt.step();
        }
    }

    /**
     * @param {import('dictionary-database').ObjectStoreName} objectStoreName
     * @returns {{table: string, columnsSql: string, rowPlaceholderSql: string, batchSize: number, bindRow: (item: unknown) => import('@sqlite.org/sqlite-wasm').Bindable[]}}
     * @throws {Error}
     */
    _getBulkInsertDescriptor(objectStoreName) {
        switch (objectStoreName) {
            case 'dictionaries':
                return {
                    table: 'dictionaries',
                    columnsSql: 'title, version, summaryJson',
                    rowPlaceholderSql: '(?, ?, ?)',
                    batchSize: 256,
                    bindRow: (item) => {
                        const summary = /** @type {import('dictionary-importer').Summary} */ (item);
                        return [summary.title, summary.version, JSON.stringify(summary)];
                    },
                };
            case 'termMeta':
                return {
                    table: 'termMeta',
                    columnsSql: 'dictionary, expression, mode, dataJson',
                    rowPlaceholderSql: '(?, ?, ?, ?)',
                    batchSize: 2048,
                    bindRow: (item) => {
                        const row = /** @type {import('dictionary-database').DatabaseTermMeta} */ (item);
                        return [row.dictionary, row.expression, row.mode, JSON.stringify(row.data)];
                    },
                };
            case 'kanji':
                return {
                    table: 'kanji',
                    columnsSql: 'dictionary, character, onyomi, kunyomi, tags, meaningsJson, statsJson',
                    rowPlaceholderSql: '(?, ?, ?, ?, ?, ?, ?)',
                    batchSize: 1024,
                    bindRow: (item) => {
                        const row = /** @type {import('dictionary-database').DatabaseKanjiEntry} */ (item);
                        return [
                            row.dictionary,
                            row.character,
                            row.onyomi,
                            row.kunyomi,
                            row.tags,
                            JSON.stringify(row.meanings),
                            typeof row.stats !== 'undefined' ? JSON.stringify(row.stats) : null,
                        ];
                    },
                };
            case 'kanjiMeta':
                return {
                    table: 'kanjiMeta',
                    columnsSql: 'dictionary, character, mode, dataJson',
                    rowPlaceholderSql: '(?, ?, ?, ?)',
                    batchSize: 2048,
                    bindRow: (item) => {
                        const row = /** @type {import('dictionary-database').DatabaseKanjiMeta} */ (item);
                        return [row.dictionary, row.character, row.mode, JSON.stringify(row.data)];
                    },
                };
            case 'tagMeta':
                return {
                    table: 'tagMeta',
                    columnsSql: 'dictionary, name, category, ord, notes, score',
                    rowPlaceholderSql: '(?, ?, ?, ?, ?, ?)',
                    batchSize: 512,
                    bindRow: (item) => {
                        const row = /** @type {import('dictionary-database').Tag} */ (item);
                        return [row.dictionary, row.name, row.category, row.order, row.notes, row.score];
                    },
                };
            case 'media':
                return {
                    table: 'media',
                    columnsSql: 'dictionary, path, mediaType, width, height, content, contentOffset, contentLength, contentCompressionMethod, contentUncompressedLength',
                    rowPlaceholderSql: '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    batchSize: 8,
                    bindRow: (item) => {
                        const row = /** @type {import('dictionary-database').MediaDataArrayBufferContent} */ (item);
                        return [
                            row.dictionary,
                            row.path,
                            row.mediaType,
                            row.width,
                            row.height,
                            row.content,
                            typeof row.contentOffset === 'number' ? row.contentOffset : 0,
                            typeof row.contentLength === 'number' ? row.contentLength : 0,
                            typeof row.contentCompressionMethod === 'number' ? row.contentCompressionMethod : ZIP_COMPRESSION_METHOD_STORE,
                            typeof row.contentUncompressedLength === 'number' ? row.contentUncompressedLength : (typeof row.contentLength === 'number' ? row.contentLength : 0),
                        ];
                    },
                };
            default:
                throw new Error(`Unsupported object store: ${objectStoreName}`);
        }
    }

    /**
     * @template {import('dictionary-database').ObjectStoreName} T
     * @param {T} objectStoreName
     * @param {import('dictionary-database').ObjectStoreData<T>} item
     * @returns {Promise<number>}
     */
    async addWithResult(objectStoreName, item) {
        const db = this._requireDb();
        // Avoid a redundant full fsync for the transient `importSuccess: false`
        // placeholder right before `startBulkImport` enters `synchronous = OFF`
        // and writes the durable OPFS import journal.
        const isTransientImportPlaceholder = (
            objectStoreName === 'dictionaries' &&
            !this._bulkImportTransactionOpen &&
            typeof item === 'object' && item !== null &&
            Reflect.get(item, 'importSuccess') === false &&
            typeof db.exec === 'function'
        );
        if (isTransientImportPlaceholder) {
            try { db.exec('PRAGMA synchronous = OFF'); } catch (_) { /* NOP */ }
        }
        try {
            await this.bulkAdd(objectStoreName, [item], 0, 1);
        } finally {
            if (isTransientImportPlaceholder) {
                try { db.exec('PRAGMA synchronous = NORMAL'); } catch (_) { /* NOP */ }
            }
        }
        if (objectStoreName === 'dictionaries') {
            const summary = /** @type {import('dictionary-importer').Summary} */ (item);
            this._registerTermRecordStorageName(
                summary.title,
                this._getSummaryTermRecordStorageName(summary, summary.title),
                this._getSummaryStorageGenerationId(summary, summary.title),
            );
        }
        return this._asNumber(db.selectValue('SELECT last_insert_rowid()'), -1);
    }

    /**
     * Removes only the pre-transaction summary placeholder for a failed import.
     * @param {number} primaryKey
     */
    async deleteDictionaryImportPlaceholder(primaryKey) {
        if (!Number.isSafeInteger(primaryKey) || primaryKey < 0) { return; }
        if (
            this._isOpening || this._closingPromise !== null || this._purgingPromise !== null ||
            this._isBulkImportInProgress() || this._hasUnresolvedImportJournal()
        ) {
            throw new Error('Cannot clean up an import placeholder while storage lifecycle or recovery is active');
        }
        const db = this._requireDb();
        // Keep this small transaction synchronous, and do not join an existing
        // one. A failed BEGIN must not roll back somebody else's transaction.
        /** @type {string|null} */
        let deletedTitle = null;
        let hasRemainingTitleRow = false;
        db.exec('BEGIN IMMEDIATE');
        try {
            if (typeof db.selectValue === 'function') {
                const titleValue = db.selectValue(
                    "SELECT title FROM dictionaries WHERE id = $id AND json_type(summaryJson, '$.importSuccess') = 'false'",
                    {$id: primaryKey},
                );
                if (typeof titleValue === 'string' && titleValue.length > 0) {
                    deletedTitle = titleValue;
                }
            }
            db.exec({
                sql: "DELETE FROM dictionaries WHERE id = $id AND json_type(summaryJson, '$.importSuccess') = 'false'",
                bind: {$id: primaryKey},
            });
            if (deletedTitle !== null && typeof db.selectValue === 'function') {
                hasRemainingTitleRow = this._asNumber(
                    db.selectValue('SELECT COUNT(*) FROM dictionaries WHERE title = $title', {$title: deletedTitle}),
                    0,
                ) > 0;
            }
            db.exec('COMMIT');
        } catch (error) {
            try {
                db.exec('ROLLBACK');
            } catch (rollbackError) {
                // Bulk import ownership has already ended before placeholder
                // cleanup. Do not leave its failed transaction in the worker.
                const errors = [toError(error), toError(rollbackError)];
                this._quarantineBulkImportConnection(errors);
                throw new AggregateError(errors, 'Incomplete dictionary summary cleanup and rollback failed');
            }
            throw error;
        }
        if (deletedTitle !== null && !hasRemainingTitleRow) {
            this._unregisterTermRecordStorageName(deletedTitle);
        }
    }

    /**
     * @template {import('dictionary-database').ObjectStoreName} T
     * @param {T} objectStoreName
     * @param {import('dictionary-database').DatabaseUpdateItem[]} items
     * @param {number} start
     * @param {number} count
     * @returns {Promise<void>}
     */
    async bulkUpdate(objectStoreName, items, start, count) {
        const db = this._requireDb();

        if (start + count > items.length) {
            count = items.length - start;
        }
        if (count <= 0) { return; }

        switch (objectStoreName) {
            case 'dictionaries':
                break;
            default:
                throw new Error(`Unsupported bulkUpdate store: ${objectStoreName}`);
        }

        const stmt = this._getCachedStatement('UPDATE dictionaries SET title = $title, version = $version, summaryJson = $summaryJson WHERE id = $id');
        const useLocalTransaction = !this._bulkImportTransactionOpen;

        if (useLocalTransaction) {
            await this._beginImmediateTransaction(db);
        }
        try {
            for (let i = start, ii = start + count; i < ii; ++i) {
                const {data, primaryKey} = items[i];
                const summary = /** @type {import('dictionary-importer').Summary} */ (data);
                stmt.reset(true);
                stmt.bind({
                    $id: this._asNumber(primaryKey, -1),
                    $title: summary.title,
                    $version: summary.version,
                    $summaryJson: JSON.stringify(summary),
                });
                stmt.step();
            }
            if (useLocalTransaction) {
                db.exec('COMMIT');
            }
        } catch (e) {
            if (useLocalTransaction) {
                try { db.exec('ROLLBACK'); } catch (_) { /* NOP */ }
            }
            throw e;
        }
    }

    /**
     * @param {import('dictionary-database').ObjectStoreData<'terms'>[]} items
     * @param {number} start
     * @param {number} count
     * @returns {Promise<void>}
     */
    async _bulkAddTerms(items, start, count) {
        await this._withGroupLocalContentDedupOwner(async () => {
            if (count > 0 && this._sparseTermContentSample === null) { this._fallbackGroupLocalContentDedup(); }
            await this._bulkAddTermsAfterGroupLocalFallback(items, start, count);
        });
    }

    /**
     * Prewarms decode workers when supported by the loaded Zstd module.
     */
    _prewarmTermContentDecodeWorkers() {
        if (
            Object.hasOwn(zstdTermContent, 'prewarmTermContentDecodeWorkers') &&
            typeof zstdTermContent.prewarmTermContentDecodeWorkers === 'function'
        ) {
            zstdTermContent.prewarmTermContentDecodeWorkers();
        }
    }

    /**
     * @param {import('dictionary-database').ObjectStoreData<'terms'>[]} items
     * @param {number} start
     * @param {number} count
     * @returns {Promise<void>}
     */
    async _bulkAddTermsAfterGroupLocalFallback(items, start, count) {
        if (!this._enableTermEntryContentDedup) {
            await this._bulkAddTermsWithoutContentDedup(items, start, count);
            return;
        }
        if (!this._termContentZstdInitialized) {
            await initializeTermContentZstd();
            this._termContentZstdInitialized = true;
            this._prewarmTermContentDecodeWorkers();
        }
        const db = this._requireDb();
        const useLocalTransaction = !this._bulkImportTransactionOpen;
        const tBulkStart = safePerformance.now();
        let lastProgressLog = tBulkStart;
        let computeContentMs = 0;
        let compressContentMs = 0;
        let appendContentMs = 0;
        let insertContentSqlMs = 0;
        let insertTermsSqlMs = 0;
        let insertTermRecordAppendMs = 0;
        let insertTermsVtabMs = 0;
        let commitMs = 0;
        let appendedContentBytes = 0;
        let resolvedFromCacheCount = 0;
        let minAssignedContentOffset = Number.POSITIVE_INFINITY;
        let maxAssignedContentEnd = -1;
        let maxObservedStoreLengthBeforeAppend = -1;
        let maxObservedStoreLengthAfterAppend = -1;
        /** @type {number[]} */
        const contentBatchDurationsMs = [];
        /** @type {number[]} */
        const termBatchDurationsMs = [];
        /** @type {number[]} */
        const termBatchRowsPerSecond = [];
        let failFastConsecutiveLowThroughputWindows = 0;
        const termBatchSize = this._getTermBulkAddBatchSizeForCount(count);
        const stagingBatchSize = Math.max(512, Math.min(this._termBulkAddStagingMaxRows, termBatchSize));
        const contentBatchSize = 8192;
        const shouldDedupWithinBatch = !this._skipIntraBatchContentDedup;
        let processedRowCount = 0;
        let insertedRowCount = 0;
        let totalPendingContentUniqueCount = 0;
        const compressionDictName = count > 0 ? resolveTermContentZstdDictName((/** @type {import('dictionary-database').DatabaseTermEntry} */ (items[start])).dictionary) : null;

        /** @type {import('dictionary-database').DatabaseTermEntry[]} */
        let stagedRows = [];
        /** @type {number[]} */
        let stagedPendingContentIndexes = [];
        /** @type {number[]} */
        let stagedContentOffsets = [];
        /** @type {number[]} */
        let stagedContentLengths = [];
        /** @type {(string|null)[]} */
        let stagedContentDictNames = [];
        /** @type {(string|null)[]} */
        let pendingContentHashes = [];
        /** @type {number[]} */
        let pendingContentHash1s = [];
        /** @type {number[]} */
        let pendingContentHash2s = [];
        /** @type {Uint8Array[]} */
        let pendingContentBytes = [];
        /** @type {(string|null)[]} */
        let pendingContentDictNames = [];
        /** @type {Map<string, number|number[]>|null} */
        let pendingContentRowIndexByHash = shouldDedupWithinBatch ? new Map() : null;

        if (useLocalTransaction) {
            await this._beginImmediateTransaction(db);
        }
        try {
            const flushStagedRows = async () => {
                if (stagedRows.length === 0) {
                    stagedPendingContentIndexes = [];
                    stagedContentOffsets = [];
                    stagedContentLengths = [];
                    stagedContentDictNames = [];
                    pendingContentHashes = [];
                    pendingContentHash1s = [];
                    pendingContentHash2s = [];
                    pendingContentBytes = [];
                    pendingContentDictNames = [];
                    if (pendingContentRowIndexByHash !== null) {
                        pendingContentRowIndexByHash.clear();
                    }
                    return;
                }

                if (pendingContentBytes.length > 0) {
                    totalPendingContentUniqueCount += pendingContentBytes.length;
                    const tCompressStart = safePerformance.now();
                    const storageChunks = this._createTermContentStorageChunks(
                        pendingContentBytes,
                        compressionDictName,
                        pendingContentDictNames,
                    );
                    compressContentMs += safePerformance.now() - tCompressStart;
                    if (this._importDebugLogging) {
                        const debugStateBeforeAppend = this._termContentStore.getDebugState();
                        maxObservedStoreLengthBeforeAppend = Math.max(
                            maxObservedStoreLengthBeforeAppend,
                            this._asNumber(debugStateBeforeAppend?.totalLength, -1),
                        );
                    }
                    const tAppendStart = safePerformance.now();
                    const spans = await this._termContentStore.appendBatch(storageChunks.storedChunks);
                    for (const chunk of storageChunks.storedChunks) {
                        appendedContentBytes += chunk.byteLength;
                    }
                    appendContentMs += safePerformance.now() - tAppendStart;
                    if (this._importDebugLogging) {
                        const debugStateAfterAppend = this._termContentStore.getDebugState();
                        maxObservedStoreLengthAfterAppend = Math.max(
                            maxObservedStoreLengthAfterAppend,
                            this._asNumber(debugStateAfterAppend?.totalLength, -1),
                        );
                    }

                    for (let i = 0, ii = stagedRows.length; i < ii; ++i) {
                        const pendingIndex = stagedPendingContentIndexes[i];
                        if (pendingIndex < 0) { continue; }
                        const span = spans[storageChunks.entryToStoredChunkIndexes[pendingIndex]];
                        if (typeof span === 'undefined') {
                            throw new Error('Failed to resolve staged term entry content span for bulk term insert');
                        }
                        const localOffset = storageChunks.entryToStoredChunkOffsets[pendingIndex] ?? 0;
                        stagedPendingContentIndexes[i] = -1;
                        stagedContentOffsets[i] = span.offset + localOffset;
                        stagedContentLengths[i] = pendingContentBytes[pendingIndex].byteLength;
                        stagedContentDictNames[i] = storageChunks.contentDictNames[pendingIndex] ?? 'raw';
                        if (stagedContentLengths[i] > 0) {
                            if (stagedContentOffsets[i] < minAssignedContentOffset) {
                                minAssignedContentOffset = stagedContentOffsets[i];
                            }
                            const spanEnd = stagedContentOffsets[i] + stagedContentLengths[i];
                            if (spanEnd > maxAssignedContentEnd) {
                                maxAssignedContentEnd = spanEnd;
                            }
                        }
                    }

                    this._ensureTermEntryContentMetaHashPairCapacity(
                        this._termEntryContentMetaHashPairCount + pendingContentBytes.length,
                    );
                    for (let i = 0, ii = pendingContentBytes.length; i < ii; i += contentBatchSize) {
                        const chunkCount = Math.min(contentBatchSize, ii - i);
                        const tContentSqlStart = safePerformance.now();
                        for (let j = i, jj = i + chunkCount; j < jj; ++j) {
                            const span = spans[storageChunks.entryToStoredChunkIndexes[j]];
                            const localOffset = storageChunks.entryToStoredChunkOffsets[j] ?? 0;
                            const contentDictName = storageChunks.contentDictNames[j];
                            const storedChunk = storageChunks.storedChunks[storageChunks.entryToStoredChunkIndexes[j]];
                            const exactContentBytes = contentDictName === 'raw' ?
                                storedChunk.subarray(localOffset, localOffset + pendingContentBytes[j].byteLength) :
                                pendingContentBytes[j];
                            this._cacheTermEntryContentMeta(
                                pendingContentHashes[j],
                                span.offset + localOffset,
                                pendingContentBytes[j].byteLength,
                                contentDictName,
                                0,
                                pendingContentHash1s[j],
                                pendingContentHash2s[j],
                                exactContentBytes,
                            );
                        }
                        const contentBatchMs = safePerformance.now() - tContentSqlStart;
                        insertContentSqlMs += contentBatchMs;
                        contentBatchDurationsMs.push(contentBatchMs);
                    }
                }

                for (let i = 0, ii = stagedRows.length; i < ii; i += termBatchSize) {
                    const chunkCount = Math.min(termBatchSize, ii - i);
                    const tTermSqlStart = safePerformance.now();
                    const split = await this._insertResolvedImportTermEntries(stagedRows, stagedContentOffsets, stagedContentLengths, stagedContentDictNames, i, chunkCount);
                    const termBatchMs = safePerformance.now() - tTermSqlStart;
                    insertTermsSqlMs += termBatchMs;
                    insertTermRecordAppendMs += split.termRecordAppendMs;
                    insertTermsVtabMs += split.termsVtabInsertMs;
                    termBatchDurationsMs.push(termBatchMs);

                    const batchRowsPerSecond = termBatchMs > 0 ? ((chunkCount * 1000) / termBatchMs) : 0;
                    termBatchRowsPerSecond.push(batchRowsPerSecond);
                    insertedRowCount += chunkCount;
                    if (this._importDebugLogging && termBatchMs >= this._termBulkAddFailFastSlowBatchMs) {
                        throw new Error(`term batch stalled: rows=${chunkCount} elapsed=${termBatchMs.toFixed(1)}ms`);
                    }

                    if (this._importDebugLogging && termBatchRowsPerSecond.length >= this._termBulkAddFailFastWindowSize) {
                        const windowStart = termBatchRowsPerSecond.length - this._termBulkAddFailFastWindowSize;
                        const window = termBatchRowsPerSecond.slice(windowStart);
                        const windowAverageRowsPerSecond = window.reduce((sum, value) => sum + value, 0) / window.length;
                        if (insertedRowCount >= this._termBulkAddFailFastMinRowsBeforeCheck && windowAverageRowsPerSecond < this._termBulkAddFailFastMinRowsPerSecond) {
                            ++failFastConsecutiveLowThroughputWindows;
                            if (failFastConsecutiveLowThroughputWindows >= 3) {
                                throw new Error(
                                    `term batch throughput degraded: window_avg_rps=${windowAverageRowsPerSecond.toFixed(1)} ` +
                                    `threshold=${this._termBulkAddFailFastMinRowsPerSecond.toFixed(1)} rows=${insertedRowCount}/${count}`,
                                );
                            }
                        } else {
                            failFastConsecutiveLowThroughputWindows = 0;
                        }
                    }
                }

                stagedRows = [];
                stagedPendingContentIndexes = [];
                stagedContentOffsets = [];
                stagedContentLengths = [];
                stagedContentDictNames = [];
                pendingContentHashes = [];
                pendingContentHash1s = [];
                pendingContentHash2s = [];
                pendingContentBytes = [];
                pendingContentDictNames = [];
                pendingContentRowIndexByHash = shouldDedupWithinBatch ? new Map() : null;
            };

            for (let i = start, ii = start + count; i < ii; ++i) {
                // Both cached and new content must honor the same staging bound.
                if (stagedRows.length >= stagingBatchSize) {
                    await flushStagedRows();
                }
                ++processedRowCount;
                const row = /** @type {import('dictionary-database').DatabaseTermEntry} */ (items[i]);
                const tComputeStart = safePerformance.now();
                const precomputedHash = (typeof row.termEntryContentHash === 'string' && row.termEntryContentHash.length > 0) ? row.termEntryContentHash : null;
                const precomputedHash1 = Number.isInteger(row.termEntryContentHash1) ? (/** @type {number} */ (row.termEntryContentHash1) >>> 0) : -1;
                const precomputedHash2 = Number.isInteger(row.termEntryContentHash2) ? (/** @type {number} */ (row.termEntryContentHash2) >>> 0) : -1;
                const precomputedBytes = row.termEntryContentBytes instanceof Uint8Array ? row.termEntryContentBytes : this._getRawTermContentBytesIfAvailable(row);
                let contentHash = precomputedHash;
                let contentHash1 = precomputedHash1;
                let contentHash2 = precomputedHash2;
                let contentBytes = precomputedBytes;
                if (contentBytes === null) {
                    const rules = row.rules;
                    const definitionTags = row.definitionTags ?? row.tags ?? '';
                    const termTags = row.termTags ?? '';
                    const contentJson = row.termEntryContentJson ?? this._serializeTermEntryContent(rules, definitionTags, termTags, row.glossary);
                    contentBytes = this._textEncoder.encode(contentJson);
                }
                const parsedContentHash = contentHash !== null ? parseContentHashHexPair(contentHash) : null;
                if (contentHash1 < 0 || contentHash2 < 0) {
                    if (parsedContentHash !== null) {
                        [contentHash1, contentHash2] = parsedContentHash;
                    } else {
                        [contentHash1, contentHash2] = hashTermEntryContentBytesPair(contentBytes);
                    }
                }
                if (
                    contentHash === null ||
                    parsedContentHash === null ||
                    parsedContentHash[0] !== contentHash1 ||
                    parsedContentHash[1] !== contentHash2
                ) {
                    contentHash = hashPairToHex(contentHash1, contentHash2);
                }
                computeContentMs += safePerformance.now() - tComputeStart;

                const incomingDictName = row.termEntryContentDictName ?? null;
                let existingMeta = this._findMatchingTermEntryContentMeta(contentHash1, contentHash2, contentBytes, void 0, incomingDictName);
                if (existingMeta instanceof Promise) {
                    existingMeta = await existingMeta;
                }
                if (typeof existingMeta !== 'undefined') {
                    ++resolvedFromCacheCount;
                    stagedRows.push(row);
                    stagedPendingContentIndexes.push(-1);
                    stagedContentOffsets.push(existingMeta.offset);
                    stagedContentLengths.push(existingMeta.length);
                    stagedContentDictNames.push(existingMeta.dictName);
                    continue;
                }

                let pendingContentIndex = -1;
                /** @type {number|number[]|undefined} */
                let pendingHashCandidates;
                if (pendingContentRowIndexByHash !== null && contentHash !== null) {
                    pendingHashCandidates = /** @type {number|number[]|undefined} */ (pendingContentRowIndexByHash.get(contentHash));
                    if (typeof pendingHashCandidates === 'number') {
                        if (
                            this._areDedupContentDictNamesCompatible(pendingContentDictNames[pendingHashCandidates] ?? 'raw', incomingDictName) &&
                            this._termContentBytesEqual(pendingContentBytes[pendingHashCandidates], contentBytes)
                        ) {
                            pendingContentIndex = pendingHashCandidates;
                        }
                    } else if (Array.isArray(pendingHashCandidates)) {
                        for (const candidateIndex of pendingHashCandidates) {
                            if (
                                this._areDedupContentDictNamesCompatible(pendingContentDictNames[candidateIndex] ?? 'raw', incomingDictName) &&
                                this._termContentBytesEqual(pendingContentBytes[candidateIndex], contentBytes)
                            ) {
                                pendingContentIndex = candidateIndex;
                                break;
                            }
                        }
                    }
                }
                if (pendingContentIndex < 0) {
                    const tCompressStart = safePerformance.now();
                    compressContentMs += safePerformance.now() - tCompressStart;
                    pendingContentIndex = pendingContentBytes.length;
                    if (pendingContentRowIndexByHash !== null && contentHash !== null) {
                        if (typeof pendingHashCandidates === 'number') {
                            pendingContentRowIndexByHash.set(contentHash, [pendingHashCandidates, pendingContentIndex]);
                        } else if (Array.isArray(pendingHashCandidates)) {
                            pendingHashCandidates.push(pendingContentIndex);
                        } else {
                            pendingContentRowIndexByHash.set(contentHash, pendingContentIndex);
                        }
                    }
                    pendingContentHashes.push(contentHash);
                    pendingContentHash1s.push(contentHash1);
                    pendingContentHash2s.push(contentHash2);
                    pendingContentBytes.push(contentBytes);
                    pendingContentDictNames.push(row.termEntryContentDictName ?? null);
                }

                stagedRows.push(row);
                stagedPendingContentIndexes.push(pendingContentIndex);
                stagedContentOffsets.push(-1);
                stagedContentLengths.push(-1);
                stagedContentDictNames.push(null);

                const tNow = safePerformance.now();
                if (this._importDebugLogging && (tNow - lastProgressLog) >= this._termBulkAddLogIntervalMs) {
                    lastProgressLog = tNow;
                    log.log(
                        `[manabitan-db-import] bulkAdd terms progress rows=${processedRowCount}/${count} ` +
                        `cached=${resolvedFromCacheCount} pendingUnique=${pendingContentBytes.length}`,
                    );
                }
            }
            await flushStagedRows();
            if (useLocalTransaction) {
                const tCommitStart = safePerformance.now();
                db.exec('COMMIT');
                commitMs = safePerformance.now() - tCommitStart;
            }
            if (this._importDebugLogging) {
                const totalMs = safePerformance.now() - tBulkStart;
                const rowsPerSecond = totalMs > 0 ? ((count * 1000) / totalMs) : 0;
                const bytesPerSecond = totalMs > 0 ? ((appendedContentBytes * 1000) / totalMs) : 0;
                const avgTermBatchMs = this._average(termBatchDurationsMs);
                const p95TermBatchMs = this._p95(termBatchDurationsMs);
                const avgContentBatchMs = this._average(contentBatchDurationsMs);
                const p95ContentBatchMs = this._p95(contentBatchDurationsMs);
                log.log(
                    `[manabitan-db-import] bulkAdd terms done rows=${count} total=${totalMs.toFixed(1)}ms ` +
                    `compute=${computeContentMs.toFixed(1)}ms compress=${compressContentMs.toFixed(1)}ms ` +
                    `append=${appendContentMs.toFixed(1)}ms contentSql=${insertContentSqlMs.toFixed(1)}ms ` +
                    `termsSql=${insertTermsSqlMs.toFixed(1)}ms termRecordAppend=${insertTermRecordAppendMs.toFixed(1)}ms ` +
                    `termsVtabInsert=${insertTermsVtabMs.toFixed(1)}ms commit=${commitMs.toFixed(1)}ms ` +
                    `intraBatchDedup=${String(shouldDedupWithinBatch)} ` +
                    `recordFastPath=${String(this._termRecordRowAppendFastPath)} ` +
                    `stagingBatchSize=${stagingBatchSize} ` +
                    `cached=${resolvedFromCacheCount} newUnique=${totalPendingContentUniqueCount} ` +
                    `assignedMinOffset=${Number.isFinite(minAssignedContentOffset) ? minAssignedContentOffset : -1} ` +
                    `assignedMaxEnd=${maxAssignedContentEnd} ` +
                    `storeLengthBeforeAppendMax=${maxObservedStoreLengthBeforeAppend} ` +
                    `storeLengthAfterAppendMax=${maxObservedStoreLengthAfterAppend} ` +
                    `rps=${rowsPerSecond.toFixed(1)} bps=${bytesPerSecond.toFixed(1)} ` +
                    `termBatchAvg=${avgTermBatchMs.toFixed(1)}ms termBatchP95=${p95TermBatchMs.toFixed(1)}ms ` +
                    `contentBatchAvg=${avgContentBatchMs.toFixed(1)}ms contentBatchP95=${p95ContentBatchMs.toFixed(1)}ms`,
                );
            }
        } catch (e) {
            if (useLocalTransaction) {
                try { db.exec('ROLLBACK'); } catch (_) { /* NOP */ }
            }
            throw e;
        }
    }

    /**
     * @param {import('dictionary-database').DatabaseTermEntry[]} rows
     * @param {number[]} contentOffsets
     * @param {number[]} contentLengths
     * @param {(string|null)[]} contentDictNames
     * @param {number} start
     * @param {number} count
     * @returns {Promise<{termRecordAppendMs: number, termRecordEncodeMs: number, termRecordWriteMs: number, termsVtabInsertMs: number}>}
     */
    async _insertResolvedImportTermEntries(rows, contentOffsets, contentLengths, contentDictNames, start, count) {
        const tRecordAppendStart = safePerformance.now();
        let termRecordEncodeMs = 0;
        let termRecordWriteMs = 0;
        const termRecordPreinternedPlan = sliceTermRecordPreinternedPlan(getTermRecordPreinternedPlan(rows), start, count);
        if (this._termRecordRowAppendFastPath) {
            const metrics = await this._termRecordStore.appendBatchFromResolvedImportTermEntries(
                rows,
                start,
                count,
                contentOffsets,
                contentLengths,
                contentDictNames,
                termRecordPreinternedPlan,
            );
            termRecordEncodeMs = metrics.encodeMs;
            termRecordWriteMs = metrics.appendWriteMs;
        } else {
            /** @type {{dictionary: string, expression: string, reading: string, expressionBytes?: Uint8Array, readingBytes?: Uint8Array, expressionReverse: string|null, readingReverse: string|null, entryContentOffset: number, entryContentLength: number, entryContentDictName: string|null, score: number, sequence: number|null}[]} */
            const records = [];
            for (let i = start, ii = start + count; i < ii; ++i) {
                const row = rows[i];
                records.push({
                    dictionary: row.dictionary,
                    expression: row.expression,
                    reading: row.reading,
                    expressionBytes: row.expressionBytes,
                    readingBytes: row.readingBytes,
                    expressionReverse: row.expressionReverse ?? null,
                    readingReverse: row.readingReverse ?? null,
                    entryContentOffset: contentOffsets[i],
                    entryContentLength: contentLengths[i],
                    entryContentDictName: contentDictNames[i],
                    score: row.score,
                    sequence: typeof row.sequence === 'number' ? row.sequence : null,
                });
            }
            await this._termRecordStore.appendBatch(records, termRecordPreinternedPlan);
        }
        const termRecordAppendMs = safePerformance.now() - tRecordAppendStart;
        let termsVtabInsertMs = 0;
        const deferVirtualTableWrite = this._deferTermsVirtualTableSync || this._isBulkImportInProgress();
        if (deferVirtualTableWrite) {
            this._termsVirtualTableDirty = true;
        } else {
            const tVtabStart = safePerformance.now();
            await this._insertTermRowsIntoVirtualTable(count);
            termsVtabInsertMs = safePerformance.now() - tVtabStart;
        }
        return {termRecordAppendMs, termRecordEncodeMs, termRecordWriteMs, termsVtabInsertMs};
    }

    /**
     * @param {number} count
     * @returns {Promise<void>}
     */
    async _insertTermRowsIntoVirtualTable(count) {
        this._termsVirtualTableDirty = count > 0;
    }

    /**
     * Executes `fn` inside a single refcounted direct read session on the
     * term-content store so multi-call lookups open/close SyncAccessHandle once.
     * @template T
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    async withDirectReadSession(fn) {
        const preferFileSnapshots = (
            typeof this._termContentStore.hasPendingOrReadyFileSnapshots === 'function' &&
            this._termContentStore.hasPendingOrReadyFileSnapshots()
        );
        const canOpen = (
            !preferFileSnapshots &&
            this._onlineContentSnapshots === null &&
            !this._onlineContentPublicationRecoveryRequired &&
            typeof this._termContentStore.beginDirectReadSession === 'function'
        );
        // Kick off handle acquisition without blocking caller prep/lookup work.
        // beginDirectReadSession increments its refcount synchronously so
        // nested reads coalesce onto the same handle and finally always releases.
        const opening = canOpen ?
            this._termContentStore.beginDirectReadSession().catch(() => null) :
            null;
        try {
            return await fn();
        } finally {
            const release = opening !== null ? await opening : null;
            release?.();
        }
    }

    /**
     * @param {boolean} [preservePackedHeaders=false]
     */
    _clearTermEntryContentMetaCaches(preservePackedHeaders = false) {
        this._resetGroupLocalContentDedupPolicy();
        this._termContentMetadataArena = null;
        this._termEntryContentMetaByHash.clear();
        this._termContentBlockStore.clearCache({preservePackedHeaders});
        this._termEntryContentMetaHashPairTable = new Uint32Array(0);
        this._termEntryContentMetaHash1Table = new Uint32Array(0);
        this._termEntryContentMetaHash2Table = new Uint32Array(0);
        this._termEntryContentMetaStateTable = new Uint8Array(0);
        this._termEntryContentMetaIdTable = new Float64Array(0);
        this._termEntryContentMetaOffsetTable = new Float64Array(0);
        this._termEntryContentMetaLengthTable = new Uint32Array(0);
        this._termEntryContentMetaDictNameIdTable = new Uint32Array(0);
        this._termEntryContentMetaSignaturePresentTable = new Uint8Array(0);
        this._termEntryContentMetaSignature1Table = new Uint32Array(0);
        this._termEntryContentMetaSignature2Table = new Uint32Array(0);
        this._termEntryContentMetaSignature3Table = new Uint32Array(0);
        this._termEntryContentMetaRecentSourceBatchIdTable = new Uint32Array(0);
        this._termEntryContentMetaRecentSourceOffsetTable = new Uint32Array(0);
        this._termEntryContentMetaDictNameIdByValue = new Map([['raw', 0]]);
        this._termEntryContentMetaDictNames = ['raw'];
        this._termEntryContentMetaHashPairMask = 0;
        this._termEntryContentMetaHashPairCount = 0;
        this._termEntryContentMetaHashPairPendingCount = 0;
        this._termEntryContentMetaDenseCount = 0;
        this._termEntryContentMetaFreeIndexes.length = 0;
        this._termEntryContentMetaCollisionsByHashPair.clear();
        this._inFlightTermContentSourceBatches.clear();
        this._recentTermContentSourceBatches.clear();
        this._recentTermContentSourceBatchBytes = 0;
        // eslint-disable-next-line @stylistic/semi
        this._recentTermContentBoundaryBatchId = 0
        this._nextRecentTermContentSourceBatchId = 1;
    }

    /**
     * @param {Uint8Array} contentBytes
     * @param {number} offset
     * @returns {number}
     */
    _readTermContentSignature(contentBytes, offset) {
        return (
            (contentBytes[offset] ?? 0) |
            ((contentBytes[offset + 1] ?? 0) << 8) |
            ((contentBytes[offset + 2] ?? 0) << 16) |
            ((contentBytes[offset + 3] ?? 0) << 24)
        ) >>> 0;
    }

    /**
     * @param {{signature1?: number, signature2?: number, signature3?: number, tableIndex?: number}} meta
     * @param {Uint8Array} contentBytes
     */
    _setTermContentSignatures(meta, contentBytes) {
        const lastOffset = Math.max(0, contentBytes.byteLength - 4);
        meta.signature1 = this._readTermContentSignature(contentBytes, 0);
        meta.signature2 = this._readTermContentSignature(contentBytes, Math.floor(lastOffset / 2));
        meta.signature3 = this._readTermContentSignature(contentBytes, lastOffset);
        const index = meta.tableIndex;
        if (
            typeof index === 'number' &&
            this._termEntryContentMetaStateTable[index] === TERM_CONTENT_META_SLOT_PUBLISHED
        ) {
            this._termEntryContentMetaSignaturePresentTable[index] = 1;
            this._termEntryContentMetaSignature1Table[index] = meta.signature1;
            this._termEntryContentMetaSignature2Table[index] = meta.signature2;
            this._termEntryContentMetaSignature3Table[index] = meta.signature3;
        }
    }

    /**
     * @param {Uint8Array} a
     * @param {Uint8Array} b
     * @returns {boolean}
     * @throws {TypeError} If either input is not a byte array.
     */
    _termContentBytesEqual(a, b) {
        if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) {
            throw new TypeError('Term content byte comparison requires Uint8Array inputs');
        }
        return this._termContentBytesEqualSpan(a, b, 0, b.byteLength);
    }

    /**
     * @param {Uint8Array} a
     * @param {Uint8Array} buffer
     * @param {number} offset
     * @param {number} length
     * @returns {boolean}
     */
    _termContentBytesEqualSpan(a, buffer, offset, length) {
        if (a.byteLength !== length) { return false; }
        if (a[0] !== buffer[offset] && length !== 0) { return false; }
        let i = 0;
        const unrolledLength = length & ~7;
        // Keep small values allocation-free; amortize views over larger content.
        if (length >= 256) {
            if (offset < 0 || offset > buffer.byteLength || length > buffer.byteLength - offset) { return false; }
            const left = new DataView(a.buffer, a.byteOffset, length);
            const right = new DataView(buffer.buffer, buffer.byteOffset + offset, length);
            for (; i < unrolledLength; i += 8) {
                if (left.getUint32(i) !== right.getUint32(i) || left.getUint32(i + 4) !== right.getUint32(i + 4)) { return false; }
            }
        } else {
            for (; i < unrolledLength; i += 8) {
                const j = offset + i;
                if (
                    a[i] !== buffer[j] ||
                    a[i + 1] !== buffer[j + 1] ||
                    a[i + 2] !== buffer[j + 2] ||
                    a[i + 3] !== buffer[j + 3] ||
                    a[i + 4] !== buffer[j + 4] ||
                    a[i + 5] !== buffer[j + 5] ||
                    a[i + 6] !== buffer[j + 6] ||
                    a[i + 7] !== buffer[j + 7]
                ) {
                    return false;
                }
            }
        }
        for (; i < length; ++i) {
            if (a[i] !== buffer[offset + i]) { return false; }
        }
        return true;
    }

    /**
     * The hash pair and sampled signatures only reject candidates. Persisted
     * content is always compared byte-for-byte before it is reused.
     * @param {number} hash1
     * @param {number} hash2
     * @param {Uint8Array} contentBytes
     * @param {{id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number, tableIndex?: number}|undefined} [primary]
     * @param {string|null} [incomingDictName]
     * @returns {{id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number, tableIndex?: number}|Promise<{id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number, tableIndex?: number}|undefined>|undefined}
     */
    _findMatchingTermEntryContentMeta(hash1, hash2, contentBytes, primary = this._getTermEntryContentMetaByHashPair(hash1, hash2), incomingDictName = null) {
        const persistedCandidates = this._getMatchingPersistedTermEntryContentMetaCandidates(hash1, hash2, contentBytes, primary, incomingDictName);
        return persistedCandidates === null ?
            void 0 :
            this._findMatchingPersistedTermEntryContentMeta(persistedCandidates, contentBytes);
    }

    /**
     * Prevents cross-format deduplication between raw-v3 (OPFS shared glossary
     * offsets) and raw-v4 (dictionary-relative compressed shared glossary offsets),
     * which share the same MBR2 binary header format.
     * @param {string} existingDictName
     * @param {string|null} incomingDictName
     * @returns {boolean}
     */
    _areDedupContentDictNamesCompatible(existingDictName, incomingDictName) {
        if (incomingDictName === null || existingDictName === incomingDictName) { return true; }
        const existingCompressedShared = existingDictName === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME;
        const incomingCompressedShared = incomingDictName === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME;
        if (existingCompressedShared !== incomingCompressedShared) { return false; }
        const existingShared = existingDictName === RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME;
        const incomingShared = incomingDictName === RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME;
        return existingShared === incomingShared;
    }

    /**
     * @param {number} hash1
     * @param {number} hash2
     * @param {Uint8Array} contentBytes
     * @param {{id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number, tableIndex?: number}|undefined} primary
     * @param {string|null} [incomingDictName]
     * @returns {Array<{id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number, tableIndex?: number}>|null}
     */
    _getMatchingPersistedTermEntryContentMetaCandidates(hash1, hash2, contentBytes, primary, incomingDictName = null) {
        const lastOffset = Math.max(0, contentBytes.byteLength - 4);
        const signature1 = this._readTermContentSignature(contentBytes, 0);
        const signature2 = this._readTermContentSignature(contentBytes, Math.floor(lastOffset / 2));
        const signature3 = this._readTermContentSignature(contentBytes, lastOffset);
        /** @type {Array<{id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number}>|null} */
        let persistedCandidates = null;
        if (
            typeof primary !== 'undefined' &&
            (
                primary.length === contentBytes.byteLength ||
                (contentBytes.byteLength > 0 && primary.length === 1 && isRawTermContentColumnarBlockDictName(primary.dictName))
            ) &&
            this._canExactlyComparePersistedTermContent(primary.dictName) &&
            this._areDedupContentDictNamesCompatible(primary.dictName, incomingDictName) &&
            (
                typeof primary.signature1 !== 'number' ||
                (
                    primary.signature1 === signature1 &&
                    primary.signature2 === signature2 &&
                    primary.signature3 === signature3
                )
            )
        ) {
            persistedCandidates = [primary];
        }
        const collisions = this._termEntryContentMetaCollisionsByHashPair.size > 0 ?
            this._termEntryContentMetaCollisionsByHashPair.get(`${hash1 >>> 0}:${hash2 >>> 0}`) :
            void 0;
        if (typeof collisions !== 'undefined') {
            for (const meta of collisions) {
                if (
                    meta.length !== contentBytes.byteLength &&
                    !(contentBytes.byteLength > 0 && meta.length === 1 && isRawTermContentColumnarBlockDictName(meta.dictName))
                ) { continue; }
                if (!this._canExactlyComparePersistedTermContent(meta.dictName)) { continue; }
                if (!this._areDedupContentDictNamesCompatible(meta.dictName, incomingDictName)) { continue; }
                if (
                    typeof meta.signature1 === 'number' &&
                    (
                        meta.signature1 !== signature1 ||
                        meta.signature2 !== signature2 ||
                        meta.signature3 !== signature3
                    )
                ) { continue; }
                if (persistedCandidates === null) { persistedCandidates = []; }
                persistedCandidates.push(meta);
            }
        }
        return persistedCandidates;
    }

    /**
     * @param {string} dictName
     * @returns {boolean}
     */
    _canExactlyComparePersistedTermContent(dictName) {
        // Store reads normalize supported legacy Zstd and block-reference
        // representations to canonical entry bytes before exact comparison.
        return typeof dictName === 'string';
    }

    /**
     * @param {Array<{id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number, tableIndex?: number}>} candidates
     * @param {Uint8Array} contentBytes
     * @returns {Promise<{id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number, tableIndex?: number}|undefined>}
     */
    async _findMatchingPersistedTermEntryContentMeta(candidates, contentBytes) {
        // An empty span has no payload to read or compare.
        if (contentBytes.byteLength === 0) { return candidates.find(({length}) => length === 0); }
        for (const meta of candidates) {
            const recentSource = this._findRecentTermContentSource(meta);
            if (typeof recentSource !== 'undefined') {
                if (this._termContentBytesEqualSpan(contentBytes, recentSource.buffer, recentSource.offset, recentSource.length)) {
                    return meta;
                }
                continue;
            }
            const inFlightSource = this._findInFlightTermContentSource(meta.offset, meta.length, meta.dictName);
            if (typeof inFlightSource !== 'undefined') {
                if (
                    this._termContentBytesEqualSpan(
                        contentBytes,
                        inFlightSource.buffer,
                        inFlightSource.offset,
                        inFlightSource.length,
                    )
                ) {
                    return meta;
                }
                continue;
            }
            const readResult = await this._readTermEntryContentBytesDetailed(meta.offset, meta.length, meta.dictName);
            if (readResult.status !== 'ok') {
                const candidateKey = this._getTermContentStorageKey(meta.offset, meta.length, meta.dictName);
                const {count: inFlightCount, sampleKeys: activeKeys} = this._getInFlightTermContentSourceDiagnostics();
                throw new TermContentLookupReadError(
                    readResult.status,
                    `${readResult.reason}; exact dedupe candidate=${JSON.stringify(candidateKey)} ` +
                    `inFlightCount=${inFlightCount} ` +
                    `inFlightKeys=${JSON.stringify(activeKeys)}`,
                );
            }
            const existingBytes = readResult.bytes;
            this._setTermContentSignatures(meta, existingBytes);
            if (this._termContentBytesEqual(existingBytes, contentBytes)) { return meta; }
        }
        return void 0;
    }

    /**
     * Resolves an import verification wave in storage batches. Colliding hash
     * candidates remain ordered and are still compared byte-for-byte.
     * @param {ExactTermContentDescriptor[]} descriptors
     * @returns {Promise<ExactTermContentResult[]>}
     */
    async _findMatchingPersistedTermEntryContentMetaBatch(descriptors) {
        const count = descriptors.length;
        /** @type {ExactTermContentResult[]} */
        const results = new Array(count);
        /** @type {Array<TermContentMeta[]|null>} */
        const candidateLists = new Array(count);
        const nextCandidateIndexes = new Uint32Array(count);
        const completed = new Uint8Array(count);
        let remaining = count;
        for (let i = 0; i < count; ++i) {
            const {hash1, hash2, contentBytes, primary, incomingDictName = null} = descriptors[i];
            const candidates = this._getMatchingPersistedTermEntryContentMetaCandidates(
                hash1,
                hash2,
                contentBytes,
                primary,
                incomingDictName,
            );
            candidateLists[i] = candidates;
            if (candidates === null) {
                results[i] = {existingMeta: void 0, exactFallback: false};
                completed[i] = 1;
                --remaining;
            } else if (contentBytes.byteLength === 0) {
                // Candidate selection already required the same length.
                results[i] = {existingMeta: candidates[0], exactFallback: true};
                completed[i] = 1;
                --remaining;
            }
        }

        /** @type {Error[]} */
        const errors = [];
        while (remaining > 0) {
            /** @type {Array<{contentOffset: number, contentLength: number, contentDictName: string}>} */
            const requests = [];
            /** @type {Array<{descriptorIndex: number, meta: TermContentMeta}>} */
            const requestOwners = [];
            for (let i = 0; i < count; ++i) {
                if (completed[i] === 1) { continue; }
                const candidates = candidateLists[i];
                const contentBytes = descriptors[i].contentBytes;
                let queued = false;
                while (nextCandidateIndexes[i] < candidates.length) {
                    const meta = candidates[nextCandidateIndexes[i]++];
                    const recentSource = this._findRecentTermContentSource(meta);
                    if (typeof recentSource !== 'undefined') {
                        if (
                            this._termContentBytesEqualSpan(
                                contentBytes,
                                recentSource.buffer,
                                recentSource.offset,
                                recentSource.length,
                            )
                        ) {
                            results[i] = {existingMeta: meta, exactFallback: true, recentSourceHit: true};
                            completed[i] = 1;
                            --remaining;
                            break;
                        }
                        continue;
                    }
                    const inFlightSource = this._findInFlightTermContentSource(meta.offset, meta.length, meta.dictName);
                    if (typeof inFlightSource !== 'undefined') {
                        if (
                            this._termContentBytesEqualSpan(
                                contentBytes,
                                inFlightSource.buffer,
                                inFlightSource.offset,
                                inFlightSource.length,
                            )
                        ) {
                            results[i] = {existingMeta: meta, exactFallback: true};
                            completed[i] = 1;
                            --remaining;
                            break;
                        }
                        continue;
                    }
                    requests.push({
                        contentOffset: meta.offset,
                        contentLength: meta.length,
                        contentDictName: meta.dictName,
                    });
                    requestOwners.push({descriptorIndex: i, meta});
                    queued = true;
                    break;
                }
                if (!queued && completed[i] === 0 && nextCandidateIndexes[i] >= candidates.length) {
                    results[i] = {existingMeta: void 0, exactFallback: true};
                    completed[i] = 1;
                    --remaining;
                }
            }
            if (requests.length === 0) { continue; }
            const readResults = await this._readTermEntryContentBytesDetailedBatch(requests);
            if (readResults.length !== requests.length) {
                throw new Error('Exact dedupe batch read returned an invalid result count');
            }
            for (let i = 0; i < readResults.length; ++i) {
                const readResult = readResults[i];
                const {descriptorIndex, meta} = requestOwners[i];
                if (readResult.status !== 'ok') {
                    errors.push(this._createExactDedupeReadError(meta, readResult));
                    completed[descriptorIndex] = 1;
                    --remaining;
                    continue;
                }
                const existingBytes = readResult.bytes;
                this._setTermContentSignatures(meta, existingBytes);
                if (this._termContentBytesEqual(existingBytes, descriptors[descriptorIndex].contentBytes)) {
                    results[descriptorIndex] = {existingMeta: meta, exactFallback: true};
                    completed[descriptorIndex] = 1;
                    --remaining;
                }
            }
        }
        if (errors.length === 1) { throw errors[0]; }
        if (errors.length > 1) {
            throw new AggregateError(errors, 'Multiple exact term content comparisons failed');
        }
        return results;
    }

    /**
     * @param {{offset: number, length: number, dictName: string}} meta
     * @param {{status: 'temporarilyUnavailable'|'corrupt', reason: string}} readResult
     * @returns {TermContentLookupReadError}
     */
    _createExactDedupeReadError(meta, readResult) {
        const candidateKey = this._getTermContentStorageKey(meta.offset, meta.length, meta.dictName);
        const {count: inFlightCount, sampleKeys: activeKeys} = this._getInFlightTermContentSourceDiagnostics();
        return new TermContentLookupReadError(
            readResult.status,
            `${readResult.reason}; exact dedupe candidate=${JSON.stringify(candidateKey)} ` +
            `inFlightCount=${inFlightCount} ` +
            `inFlightKeys=${JSON.stringify(activeKeys)}`,
        );
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @param {string} dictName
     * @returns {string}
     */
    _getTermContentStorageKey(offset, length, dictName) {
        return `${dictName}\0${offset}:${length}`;
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @param {string} dictName
     * @returns {{buffer: Uint8Array, offset: number, length: number}|undefined}
     */
    _findInFlightTermContentSource(offset, length, dictName) {
        for (const batch of this._inFlightTermContentSourceBatches) {
            if (offset < batch.minimumOffset || offset > batch.maximumOffset) { continue; }
            let start = 0;
            let end = batch.offsets.length;
            if (batch.sortedOffsets) {
                while (start < end) {
                    const mid = (start + end) >>> 1;
                    if (batch.offsets[mid] < offset) {
                        start = mid + 1;
                    } else {
                        end = mid;
                    }
                }
            }
            for (let i = start; i < batch.offsets.length; ++i) {
                const candidateOffset = batch.offsets[i];
                if (batch.sortedOffsets && candidateOffset > offset) { break; }
                if (candidateOffset !== offset || batch.lengths[i] !== length) { continue; }
                const candidateDictName = Array.isArray(batch.dictNames) ? batch.dictNames[i] : batch.dictNames;
                if (candidateDictName !== dictName) { continue; }
                if (batch.contentSpans === null) {
                    const buffer = batch.contentBytes[i];
                    return {buffer, offset: 0, length: buffer.byteLength};
                }
                return {
                    buffer: batch.contentSpans.buffer,
                    offset: batch.contentSpans.offsets[i],
                    length: batch.contentSpans.lengths[i],
                };
            }
        }
        return void 0;
    }

    /**
     * @param {TermContentMeta} meta
     * @returns {{buffer: Uint8Array, offset: number, length: number}|undefined}
     */
    _findRecentTermContentSource(meta) {
        const index = meta.tableIndex;
        if (typeof index !== 'number' || index < 0 || index >= this._termEntryContentMetaRecentSourceBatchIdTable.length) {
            return void 0;
        }
        const batchId = this._termEntryContentMetaRecentSourceBatchIdTable[index];
        if (batchId === 0) { return void 0; }
        const buffer = this._recentTermContentSourceBatches.get(batchId);
        if (typeof buffer === 'undefined') { return void 0; }
        const offset = this._termEntryContentMetaRecentSourceOffsetTable[index];
        const length = meta.length;
        if (length < 0 || offset > buffer.byteLength || length > buffer.byteLength - offset) { return void 0; }
        return {buffer, offset, length};
    }

    /* eslint-disable @stylistic/semi */
    /**
     * Retains bounded owned bytes so the next parser groups can verify exact
     * duplicates without reading recently written OPFS blocks. Immutable parser
     * slabs can back a retained view when their full allocation fits the budget.
     * @param {{indexes: Int32Array, active: boolean}|null} staged
     * @param {{buffer: Uint8Array, offsets: Uint32Array, lengths: Uint32Array}|null} spans
     * @param {Record<string, number>|null} [importMetrics]
     * @param {boolean} [publishedContiguous] Result of publishing these same reservations in this synchronous call.
     * @returns {number} Number of owned source bytes retained.
     */
    _cacheRecentPublishedTermContentSources(staged, spans, importMetrics = null, publishedContiguous = false) {
        if (staged === null || spans === null || staged.indexes.length === 0) { return 0; }
        if (
            !(spans.buffer instanceof Uint8Array) ||
            spans.offsets.length < staged.indexes.length ||
            spans.lengths.length < staged.indexes.length
        ) {
            return 0;
        }
        // The previous boundary has already been available to this group's
        // resolver. Retire it before considering the newly published boundary.
        const previousBoundary = this._recentTermContentSourceBatches.get(this._recentTermContentBoundaryBatchId)
        if (typeof previousBoundary !== 'undefined') {
            this._recentTermContentSourceBatches.delete(this._recentTermContentBoundaryBatchId)
            this._recentTermContentSourceBatchBytes -= previousBoundary.buffer.byteLength
        }
        this._recentTermContentBoundaryBatchId = 0
        // Reuse the synchronous publication check only while the reservation
        // indices cannot be overwritten by cache identifier wrap or mapping writes.
        const reusePublishedRange = publishedContiguous &&
        staged.indexes.buffer !== this._termEntryContentMetaRecentSourceBatchIdTable.buffer &&
        staged.indexes.buffer !== this._termEntryContentMetaRecentSourceOffsetTable.buffer;
        const averageSampleCount = Math.min(
            staged.indexes.length,
            TERM_CONTENT_RECENT_SOURCE_CACHE_AVERAGE_SAMPLE_COUNT,
        );
        let sampledPublishedCount = 0;
        let sampledContentBytes = 0;
        for (let i = 0; i < averageSampleCount; ++i) {
            const sourceIndex = averageSampleCount === 1 ?
                0 :
                Math.floor(i * (staged.indexes.length - 1) / (averageSampleCount - 1));
            if (!reusePublishedRange) {
                const index = staged.indexes[sourceIndex];
                if (index < 0 || this._termEntryContentMetaStateTable[index] !== TERM_CONTENT_META_SLOT_PUBLISHED) { continue; }
            }
            ++sampledPublishedCount;
            sampledContentBytes += spans.lengths[sourceIndex];
        }
        let retainBoundaryOnly = (
            sampledPublishedCount >= Math.min(16, averageSampleCount) &&
            sampledContentBytes > sampledPublishedCount * TERM_CONTENT_RECENT_SOURCE_CACHE_MAX_AVERAGE_BYTES
        )
        let sourceStart = 0
        let sourceEnd = staged.indexes.length
        if (retainBoundaryOnly) {
            // Aliases of the final definition can continue into the next
            // parser group even when retaining this whole slab is wasteful.
            // Keep only its last published indexed span, under the same budget.
            sourceStart = sourceEnd - 1
            while (sourceStart >= 0) {
                const index = staged.indexes[sourceStart]
                if (index >= 0 && this._termEntryContentMetaStateTable[index] === TERM_CONTENT_META_SLOT_PUBLISHED) { break }
                --sourceStart
            }
            if (sourceStart < 0) { return 0 }
            sourceEnd = sourceStart + 1
        }
        let minimumOffset = Infinity;
        let maximumEnd = 0;
        let publishedCount = 0;
        let publishedContentBytes = 0;
        let lastPublishedSource = -1
        for (let i = sourceStart; i < sourceEnd; ++i) {
            if (!reusePublishedRange) {
                const index = staged.indexes[i];
                if (index < 0 || this._termEntryContentMetaStateTable[index] !== TERM_CONTENT_META_SLOT_PUBLISHED) { continue; }
            }
            const offset = spans.offsets[i];
            const length = spans.lengths[i];
            if (offset > spans.buffer.byteLength || length > spans.buffer.byteLength - offset) { return 0; }
            minimumOffset = Math.min(minimumOffset, offset);
            maximumEnd = Math.max(maximumEnd, offset + length);
            ++publishedCount;
            publishedContentBytes += length;
            lastPublishedSource = i
        }
        if (!retainBoundaryOnly && publishedContentBytes > publishedCount * TERM_CONTENT_RECENT_SOURCE_CACHE_MAX_AVERAGE_BYTES) {
            retainBoundaryOnly = true
            sourceStart = lastPublishedSource
            sourceEnd = sourceStart + 1
            minimumOffset = spans.offsets[sourceStart]
            maximumEnd = minimumOffset + spans.lengths[sourceStart]
            publishedCount = 1
        }
        if (!Number.isFinite(minimumOffset) || maximumEnd <= minimumOffset) { return 0; }
        const source = spans.buffer;
        const sharedSource = !(source.buffer instanceof ArrayBuffer);
        const padding = sharedSource ? (source.byteOffset + minimumOffset) & 7 : 0;
        const copyByteLength = maximumEnd - minimumOffset + padding;
        const cacheMaxBytes = this._recentTermContentSourceCacheMaxBytes;
        if (copyByteLength > cacheMaxBytes || (retainBoundaryOnly && copyByteLength > TERM_CONTENT_BLOCK_TARGET_BYTES)) { return 0; }
        const adoptTransferredSource = (
            !retainBoundaryOnly && source.buffer.byteLength <= cacheMaxBytes && takeOwnedTermContent(source)
        );
        // A retained view avoids copying an immutable slab to trim its edges.
        // Charge the complete backing allocation, including those unused edges.
        const byteLength = adoptTransferredSource ? source.buffer.byteLength : copyByteLength;
        while (
            this._recentTermContentSourceBatchBytes + byteLength > cacheMaxBytes &&
            this._recentTermContentSourceBatches.size > 0
        ) {
            const first = this._recentTermContentSourceBatches.entries().next();
            if (first.done) { break; }
            this._recentTermContentSourceBatches.delete(first.value[0]);
            this._recentTermContentSourceBatchBytes -= first.value[1].buffer.byteLength;
        }
        if (this._nextRecentTermContentSourceBatchId > 0xffffffff) {
            this._recentTermContentSourceBatches.clear();
            this._recentTermContentSourceBatchBytes = 0;
            this._recentTermContentBoundaryBatchId = 0
            this._termEntryContentMetaRecentSourceBatchIdTable.fill(0);
            this._nextRecentTermContentSourceBatchId = 1;
        }
        const batchId = this._nextRecentTermContentSourceBatchId++;
        // Match the source alignment so the shared bytes need only one copy.
        const copySource = retainBoundaryOnly || sharedSource
        const owned = adoptTransferredSource ?
            (minimumOffset === 0 && maximumEnd === source.byteLength ?
                source :
                source.subarray(minimumOffset, maximumEnd)) :
            (copySource ?
                new Uint8Array(byteLength).subarray(padding) :
                source.slice(minimumOffset, maximumEnd));
        if (copySource && !adoptTransferredSource) {
            owned.set(source.subarray(minimumOffset, maximumEnd));
        }
        this._recentTermContentSourceBatches.set(batchId, owned);
        this._recentTermContentSourceBatchBytes += owned.buffer.byteLength;
        if (retainBoundaryOnly) { this._recentTermContentBoundaryBatchId = batchId }
        if (adoptTransferredSource && importMetrics !== null) {
            importMetrics.dedupRecentSourceAdoptedBytes = (importMetrics.dedupRecentSourceAdoptedBytes ?? 0) + owned.byteLength;
        }
        const firstIndex = staged.indexes[0];
        const endIndex = firstIndex + staged.indexes.length;
        let contiguousPublished = (
            minimumOffset === 0 && publishedCount === staged.indexes.length &&
            firstIndex >= 0 && spans.offsets instanceof Uint32Array &&
            endIndex <= this._termEntryContentMetaRecentSourceBatchIdTable.length &&
            endIndex <= this._termEntryContentMetaRecentSourceOffsetTable.length
        );
        if (contiguousPublished && !reusePublishedRange) {
            for (let i = 1; i < staged.indexes.length; ++i) {
                if (staged.indexes[i] !== firstIndex + i) {
                    contiguousPublished = false;
                    break;
                }
            }
        }
        // This per-call witness stays within the same synchronous publication.
        if (contiguousPublished) {
            this._termEntryContentMetaRecentSourceBatchIdTable.fill(batchId, firstIndex, endIndex);
            this._termEntryContentMetaRecentSourceOffsetTable.set(spans.offsets.subarray(0, staged.indexes.length), firstIndex);
        } else {
            for (let i = sourceStart; i < sourceEnd; ++i) {
                const index = staged.indexes[i];
                if (index < 0 || this._termEntryContentMetaStateTable[index] !== TERM_CONTENT_META_SLOT_PUBLISHED) { continue; }
                this._termEntryContentMetaRecentSourceBatchIdTable[index] = batchId;
                this._termEntryContentMetaRecentSourceOffsetTable[index] = spans.offsets[i] - minimumOffset;
            }
        }
        return owned.byteLength;
    }
    /* eslint-enable @stylistic/semi */

    /**
     * Builds diagnostic strings only on a read failure, not for every imported
     * definition registered during the normal path.
     * @returns {{count: number, sampleKeys: string[]}}
     */
    _getInFlightTermContentSourceDiagnostics() {
        let count = 0;
        const sampleKeys = [];
        for (const batch of this._inFlightTermContentSourceBatches) {
            count += batch.offsets.length;
            for (let i = 0; i < batch.offsets.length && sampleKeys.length < 3; ++i) {
                const dictName = Array.isArray(batch.dictNames) ? batch.dictNames[i] : batch.dictNames;
                sampleKeys.push(this._getTermContentStorageKey(batch.offsets[i], batch.lengths[i], dictName));
            }
        }
        return {count, sampleKeys};
    }

    /**
     * Keeps byte-exact verification available after reserved metadata becomes
     * visible but before its OPFS block is durable.
     * @param {number[]|Float64Array} pendingOffsets
     * @param {number[]|Uint32Array} pendingLengths
     * @param {string|string[]} pendingResolvedDictNames
     * @param {Uint8Array[]} pendingContentBytes
     * @param {{buffer: Uint8Array, offsets: Uint32Array, lengths: Uint32Array}|null} pendingContentSpans
     * @param {{offsets: Float64Array, lengths: Uint32Array, spans: {buffer: Uint8Array, offsets: Uint32Array, lengths: Uint32Array}, dictName: string}|null} [producerWitness]
     * @returns {() => void}
     * @throws {Error} If source metadata is inconsistent or aliases an active reservation.
     */
    _registerInFlightTermContentSources(
        pendingOffsets,
        pendingLengths,
        pendingResolvedDictNames,
        pendingContentBytes,
        pendingContentSpans,
        producerWitness = null,
    ) {
        const count = pendingOffsets.length;
        if (pendingLengths.length !== count) {
            throw new RangeError('In-flight term content offset and length counts do not match');
        }
        if (
            count > 0 &&
            producerWitness !== null &&
            producerWitness.offsets === pendingOffsets &&
            producerWitness.lengths === pendingLengths &&
            producerWitness.spans === pendingContentSpans &&
            pendingContentSpans !== null &&
            pendingContentSpans.lengths === pendingLengths &&
            producerWitness.dictName === pendingResolvedDictNames &&
            typeof pendingResolvedDictNames === 'string'
        ) {
            const start = pendingOffsets[0];
            const end = pendingOffsets[count - 1];
            const expectedEnd = start + (count - 1) * RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES;
            let overlaps = false;
            if (
                Number.isSafeInteger(start) && start >= 0 &&
                Number.isSafeInteger(end) && end === expectedEnd
            ) {
                for (const existing of this._inFlightTermContentSourceBatches) {
                    if (!(existing.maximumOffset < start || existing.minimumOffset > end)) {
                        overlaps = true;
                        break;
                    }
                }
            } else {
                overlaps = true;
            }
            if (!overlaps) {
                const batch = {
                    offsets: pendingOffsets,
                    lengths: pendingLengths,
                    dictNames: pendingResolvedDictNames,
                    contentBytes: pendingContentBytes,
                    contentSpans: pendingContentSpans,
                    sortedOffsets: true,
                    minimumOffset: start,
                    maximumOffset: end,
                };
                this._inFlightTermContentSourceBatches.add(batch);
                return () => {
                    this._inFlightTermContentSourceBatches.delete(batch);
                };
            }
        }
        let sortedOffsets = true;
        let minimumOffset = Infinity;
        let maximumOffset = -Infinity;
        /** @type {Set<string>|null} */
        let unsortedKeys = null;
        for (let i = 0; i < count; ++i) {
            const buffer = pendingContentSpans === null ? pendingContentBytes[i] : pendingContentSpans.buffer;
            const sourceOffset = pendingContentSpans === null ? 0 : pendingContentSpans.offsets[i];
            const sourceLength = pendingContentSpans === null ? buffer?.byteLength : pendingContentSpans.lengths[i];
            const persistedOffset = pendingOffsets[i];
            const persistedLength = pendingLengths[i];
            const dictName = Array.isArray(pendingResolvedDictNames) ?
                pendingResolvedDictNames[i] :
                pendingResolvedDictNames;
            if (
                !(buffer instanceof Uint8Array) ||
                !Number.isSafeInteger(sourceOffset) ||
                sourceOffset < 0 ||
                !Number.isSafeInteger(sourceLength) ||
                sourceLength < 0 ||
                sourceLength > buffer.byteLength - sourceOffset ||
                sourceLength !== persistedLength ||
                !Number.isSafeInteger(persistedOffset) ||
                persistedOffset < 0 ||
                typeof dictName !== 'string'
            ) {
                throw new RangeError(`Invalid in-flight term content source at index ${i}`);
            }
            minimumOffset = Math.min(minimumOffset, persistedOffset);
            maximumOffset = Math.max(maximumOffset, persistedOffset);
            if (i > 0 && persistedOffset < pendingOffsets[i - 1]) {
                sortedOffsets = false;
                if (unsortedKeys === null) {
                    unsortedKeys = new Set();
                    for (let j = 0; j < i; ++j) {
                        const previousDictName = Array.isArray(pendingResolvedDictNames) ?
                            pendingResolvedDictNames[j] :
                            pendingResolvedDictNames;
                        unsortedKeys.add(
                            this._getTermContentStorageKey(pendingOffsets[j], pendingLengths[j], previousDictName),
                        );
                    }
                }
            }
            const key = unsortedKeys === null ?
                null :
                this._getTermContentStorageKey(persistedOffset, persistedLength, dictName);
            if (key !== null) {
                if (unsortedKeys.has(key)) {
                    throw new Error(`Duplicate in-flight term content storage reference: ${key}`);
                }
                unsortedKeys.add(key);
            } else if (i > 0 && persistedOffset === pendingOffsets[i - 1]) {
                for (let j = i - 1; j >= 0 && pendingOffsets[j] === persistedOffset; --j) {
                    const previousDictName = Array.isArray(pendingResolvedDictNames) ?
                        pendingResolvedDictNames[j] :
                        pendingResolvedDictNames;
                    if (persistedLength === pendingLengths[j] && dictName === previousDictName) {
                        throw new Error(
                            `Duplicate in-flight term content storage reference: ${this._getTermContentStorageKey(persistedOffset, persistedLength, dictName)}`,
                        );
                    }
                }
            }
            if (
                this._inFlightTermContentSourceBatches.size > 0 &&
                this._findInFlightTermContentSource(persistedOffset, persistedLength, dictName) !== void 0
            ) {
                throw new Error(
                    `Duplicate in-flight term content storage reference: ${this._getTermContentStorageKey(persistedOffset, persistedLength, dictName)}`,
                );
            }
        }
        const batch = {
            offsets: pendingOffsets,
            lengths: pendingLengths,
            dictNames: pendingResolvedDictNames,
            contentBytes: pendingContentBytes,
            contentSpans: pendingContentSpans,
            sortedOffsets,
            minimumOffset,
            maximumOffset,
        };
        this._inFlightTermContentSourceBatches.add(batch);
        return () => {
            this._inFlightTermContentSourceBatches.delete(batch);
        };
    }

    /**
     * @param {number} contentOffset
     * @param {number} contentLength
     * @param {string} contentDictName
     * @returns {Promise<Uint8Array|null>}
     */
    async _readTermEntryContentBytes(contentOffset, contentLength, contentDictName) {
        return await this._termContentBlockStore.read(contentOffset, contentLength, contentDictName);
    }

    /**
     * @param {number} contentOffset
     * @param {number} contentLength
     * @param {string} contentDictName
     * @returns {Promise<{status: 'ok', bytes: Uint8Array}|{status: 'temporarilyUnavailable'|'corrupt', reason: string}>}
     */
    async _readTermEntryContentBytesDetailed(contentOffset, contentLength, contentDictName) {
        return await this._termContentBlockStore.readDetailed(contentOffset, contentLength, contentDictName);
    }

    /**
     * @param {Array<{contentOffset: number, contentLength: number, contentDictName: string}>} requests
     * @returns {Promise<Array<{status: 'ok', bytes: Uint8Array}|{status: 'temporarilyUnavailable'|'corrupt', reason: string}>>}
     */
    async _readTermEntryContentBytesDetailedBatch(requests) {
        if (Object.hasOwn(this, '_readTermEntryContentBytesDetailed')) {
            const settled = await Promise.allSettled(requests.map(({contentOffset, contentLength, contentDictName}) => (
                this._readTermEntryContentBytesDetailed(contentOffset, contentLength, contentDictName)
            )));
            const errors = settled
                .filter((result) => result.status === 'rejected')
                .map((result) => toError(result.reason));
            if (errors.length === 1) { throw errors[0]; }
            if (errors.length > 1) {
                throw new AggregateError(errors, 'Multiple exact term content reads failed');
            }
            return settled.map((result) => {
                if (result.status !== 'fulfilled') {
                    throw new Error('Exact term content read did not settle');
                }
                return result.value;
            });
        }
        return await this._termContentBlockStore.readDetailedBatch(requests);
    }

    /**
     * Diagnostic-only content read which avoids exposing storage internals.
     * @param {number} contentOffset
     * @param {number} contentLength
     * @param {string} contentDictName
     * @returns {Promise<Uint8Array|null>}
     */
    async readTermEntryContentBytesForDiagnostics(contentOffset, contentLength, contentDictName) {
        return await this._readTermEntryContentBytes(contentOffset, contentLength, contentDictName);
    }

    /**
     * @param {number} contentOffset
     * @param {number} contentLength
     * @returns {Promise<Uint8Array|null>}
     */
    async readRawTermContentBytesForDiagnostics(contentOffset, contentLength) {
        return await this._readRetainedTermContentBytes(contentOffset, contentLength);
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @returns {Promise<Uint8Array|null>}
     */
    async _readRetainedTermContentBytes(offset, length) {
        const context = this._acquireTermContentReadContext();
        if (context === null) { return await this._termContentStore.readSlice(offset, length); }
        try {
            return await context.readSlice(offset, length);
        } finally {
            context.release();
        }
    }

    /**
     * @param {Iterable<string>} [dictionaryNames=[]]
     * @returns {{blockStore: Record<string, unknown>, opfsStore: Record<string, unknown>|null, opfsReadError: Record<string, unknown>|null, termRecordStore: Record<string, unknown>}}
     */
    getTermContentDiagnostics(dictionaryNames = []) {
        return {
            blockStore: this._termContentBlockStore.getDiagnostics(),
            opfsStore: this._termContentStore.getDebugState(),
            opfsReadError: this._termContentStore.getLastReadErrorDetails(),
            termRecordStore: this._termRecordStore.getDiagnostics(
                [...dictionaryNames].map((name) => this._getTermRecordStorageName(name)),
            ),
        };
    }

    /**
     * @param {number} hash1
     * @param {number} hash2
     * @param {number} mask
     * @returns {number}
     */
    _getTermEntryContentMetaHashPairSlot(hash1, hash2, mask) {
        // eslint-disable-next-line @stylistic/semi
        return this._getTermEntryContentMetaHashPairHash(hash1, hash2) & mask
    }

    /* eslint-disable @stylistic/semi */
    /**
     * @param {number} hash1
     * @param {number} hash2
     * @returns {number}
     */
    _getTermEntryContentMetaHashPairHash(hash1, hash2) {
        const value = (hash1 ^ Math.imul(hash2, 0x9e3779b1)) >>> 0
        return (value ^ (value >>> 16)) >>> 0
    }
    /* eslint-enable @stylistic/semi */

    /**
     * @param {string} value
     * @returns {number}
     */
    _internTermEntryContentMetaDictName(value) {
        const cached = this._termEntryContentMetaDictNameIdByValue.get(value);
        if (typeof cached === 'number') { return cached; }
        const id = this._termEntryContentMetaDictNames.length;
        this._termEntryContentMetaDictNames.push(value);
        this._termEntryContentMetaDictNameIdByValue.set(value, id);
        return id;
    }

    /* eslint-disable @stylistic/semi */
    /**
     * @param {number} index
     * @returns {{id: number, offset: number, length: number, dictName: string, hash2: number, signature1?: number, signature2?: number, signature3?: number, tableIndex: number}}
     */
    _readTermEntryContentMetaHashPairIndex(index) {
        const meta = {
            id: this._termEntryContentMetaIdTable.length === 0 && typeof this._termEntryContentMetaStateTable[index] !== 'undefined' ?
                0 :
                this._termEntryContentMetaIdTable[index],
            offset: this._termEntryContentMetaOffsetTable[index],
            length: this._termEntryContentMetaLengthTable[index] === TERM_CONTENT_META_U32_NULL ?
                -1 :
                this._termEntryContentMetaLengthTable[index],
            dictName: this._termEntryContentMetaDictNames[this._termEntryContentMetaDictNameIdTable[index]] ?? 'raw',
            hash2: this._termEntryContentMetaHash2Table[index],
            tableIndex: index,
        };
        if (this._termEntryContentMetaSignaturePresentTable[index] === 1) {
            meta.signature1 = this._termEntryContentMetaSignature1Table[index];
            meta.signature2 = this._termEntryContentMetaSignature2Table[index];
            meta.signature3 = this._termEntryContentMetaSignature3Table[index];
        }
        return meta;
    }

    /**
     * @param {number} index
     * @param {{id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number}} meta
     * @throws {RangeError} If the metadata cannot be represented by the typed tables.
     */
    _writeTermEntryContentMetaHashPairIndex(index, meta) {
        const id = meta.id
        if (!Number.isSafeInteger(id) || id < 0) {
            throw new RangeError(`Invalid term content metadata id: ${id}`)
        }
        if (!Number.isSafeInteger(meta.offset) || meta.offset < 0) {
            throw new RangeError(`Invalid term content metadata offset: ${meta.offset}`);
        }
        if (
            meta.length !== -1 &&
            (!Number.isSafeInteger(meta.length) || meta.length < 0 || meta.length >= TERM_CONTENT_META_U32_NULL)
        ) {
            throw new RangeError(`Invalid term content metadata length: ${meta.length}`);
        }
        // Normal import IDs are implicitly zero. Allocate the legacy column
        // only for a distinct value, including signed zero, and publish it only
        // after interning succeeds so either allocation failure remains atomic.
        let idTable = this._termEntryContentMetaIdTable
        if (idTable.length === 0 && !Object.is(id, 0)) {
            idTable = new Float64Array(this._termEntryContentMetaStateTable.length)
        }
        const dictNameId = this._internTermEntryContentMetaDictName(meta.dictName);
        this._termEntryContentMetaIdTable = idTable
        idTable[index] = id
        this._termEntryContentMetaOffsetTable[index] = meta.offset;
        this._termEntryContentMetaLengthTable[index] = meta.length < 0 ? TERM_CONTENT_META_U32_NULL : meta.length;
        this._termEntryContentMetaDictNameIdTable[index] = dictNameId;
        const hasSignatures = (
            typeof meta.signature1 === 'number' &&
            typeof meta.signature2 === 'number' &&
            typeof meta.signature3 === 'number'
        );
        this._termEntryContentMetaSignaturePresentTable[index] = hasSignatures ? 1 : 0;
        if (hasSignatures) {
            this._termEntryContentMetaSignature1Table[index] = meta.signature1;
            this._termEntryContentMetaSignature2Table[index] = meta.signature2;
            this._termEntryContentMetaSignature3Table[index] = meta.signature3;
        }
    }
    /* eslint-enable @stylistic/semi */

    /**
     * @param {number} requiredCount
     */
    _ensureTermEntryContentMetaDenseCapacity(requiredCount) {
        this._resizeTermContentMetadataArena(requiredCount, this._termEntryContentMetaHashPairTable.length);
    }

    /**
     * Build all replacement columns before publishing any of them. Keeping a
     * fixed memory per generation prevents detached views across async reads.
     * @param {number} requiredCount
     * @param {number} slotCapacity
     * @param {boolean} [forceRehash]
     */
    _resizeTermContentMetadataArena(requiredCount, slotCapacity, forceRehash = false) {
        const oldCapacity = this._termEntryContentMetaStateTable.length;
        const oldSlotTable = this._termEntryContentMetaHashPairTable;
        if (!forceRehash && oldCapacity >= requiredCount && oldSlotTable.length === slotCapacity) { return; }
        let capacity = Math.max(16, oldCapacity);
        while (capacity < requiredCount) { capacity *= 2; }
        const arena = new TermContentMetadataArena(capacity, slotCapacity);
        /* eslint-disable @stylistic/semi */
        // The high-water mark includes empty IDs retained for reuse after
        // rollback. Never truncate to the published/pending entry count.
        const denseCount = this._termEntryContentMetaDenseCount
        const oldIndexMask = this._termContentMetadataArena?.slotIndexMask ?? 0xffffffff
        const rehash = forceRehash || oldSlotTable.length !== slotCapacity || oldIndexMask !== arena.slotIndexMask
        if (this._termContentMetadataArena !== null) {
            arena.copyFrom(this._termContentMetadataArena, denseCount, !rehash)
        }
        /* eslint-enable @stylistic/semi */
        const growDense = capacity !== oldCapacity;
        // eslint-disable-next-line @stylistic/semi
        const idTable = growDense && this._termEntryContentMetaIdTable.length > 0 ? new Float64Array(capacity) : this._termEntryContentMetaIdTable
        const offsetTable = growDense ? new Float64Array(capacity) : this._termEntryContentMetaOffsetTable;
        const dictNameIdTable = growDense ? new Uint32Array(capacity) : this._termEntryContentMetaDictNameIdTable;
        const recentSourceBatchIdTable = growDense ? new Uint32Array(capacity) : this._termEntryContentMetaRecentSourceBatchIdTable;
        const recentSourceOffsetTable = growDense ? new Uint32Array(capacity) : this._termEntryContentMetaRecentSourceOffsetTable;
        /* eslint-disable @stylistic/semi */
        if (growDense) {
            idTable.set(this._termEntryContentMetaIdTable.subarray(0, denseCount))
            offsetTable.set(this._termEntryContentMetaOffsetTable.subarray(0, denseCount))
            dictNameIdTable.set(this._termEntryContentMetaDictNameIdTable.subarray(0, denseCount))
            recentSourceBatchIdTable.set(this._termEntryContentMetaRecentSourceBatchIdTable.subarray(0, denseCount))
            recentSourceOffsetTable.set(this._termEntryContentMetaRecentSourceOffsetTable.subarray(0, denseCount))
        }
        /* eslint-enable @stylistic/semi */
        if (rehash) {
            // A fresh WASM memory is already zeroed; no old slots were copied.
            const mask = slotCapacity - 1;
            const useDense = denseCount <= oldSlotTable.length;
            const scanLength = useDense ? denseCount : oldSlotTable.length;
            for (let i = 0; i < scanLength; ++i) {
                /* eslint-disable @stylistic/semi */
                const encodedIndex = useDense ? i + 1 : oldSlotTable[i] & oldIndexMask
                /* eslint-enable @stylistic/semi */
                if (encodedIndex === 0) { continue; }
                const index = encodedIndex - 1;
                if (arena.state[index] === TERM_CONTENT_META_SLOT_EMPTY) { continue; }
                /* eslint-disable @stylistic/semi */
                const hash = this._getTermEntryContentMetaHashPairHash(arena.hash1[index], arena.hash2[index])
                let slot = hash & mask
                /* eslint-enable @stylistic/semi */
                while (arena.slots[slot] !== 0) { slot = (slot + 1) & mask; }
                // eslint-disable-next-line @stylistic/semi
                arena.slots[slot] = encodedIndex | (hash & ~arena.slotIndexMask)
            }
        }
        this._termContentMetadataArena = arena;
        this._termEntryContentMetaHashPairTable = arena.slots;
        this._termEntryContentMetaHash1Table = arena.hash1;
        this._termEntryContentMetaHash2Table = arena.hash2;
        this._termEntryContentMetaStateTable = arena.state;
        this._termEntryContentMetaLengthTable = arena.length;
        this._termEntryContentMetaSignaturePresentTable = arena.signaturePresent;
        this._termEntryContentMetaSignature1Table = arena.signature1;
        this._termEntryContentMetaSignature2Table = arena.signature2;
        this._termEntryContentMetaSignature3Table = arena.signature3;
        this._termEntryContentMetaHashPairMask = slotCapacity > 0 ? slotCapacity - 1 : 0;
        this._termEntryContentMetaIdTable = idTable;
        this._termEntryContentMetaOffsetTable = offsetTable;
        this._termEntryContentMetaDictNameIdTable = dictNameIdTable;
        this._termEntryContentMetaRecentSourceBatchIdTable = recentSourceBatchIdTable;
        this._termEntryContentMetaRecentSourceOffsetTable = recentSourceOffsetTable;
    }

    /**
     * @returns {number}
     */
    _allocateTermEntryContentMetaIndex() {
        const reused = this._termEntryContentMetaFreeIndexes.pop();
        if (typeof reused === 'number') {
            this._termEntryContentMetaRecentSourceBatchIdTable[reused] = 0;
            this._termEntryContentMetaRecentSourceOffsetTable[reused] = 0;
            return reused;
        }
        const index = this._termEntryContentMetaDenseCount;
        this._ensureTermEntryContentMetaDenseCapacity(index + 1);
        ++this._termEntryContentMetaDenseCount;
        return index;
    }

    /**
     * @param {number} requiredCount
     * @param {boolean} [forceRehash]
     */
    _ensureTermEntryContentMetaHashPairCapacity(requiredCount, forceRehash = false) {
        const additionalPublishedCount = Math.max(0, requiredCount - this._termEntryContentMetaHashPairCount);
        const effectiveRequiredCount = (
            this._termEntryContentMetaHashPairCount +
            this._termEntryContentMetaHashPairPendingCount +
            additionalPublishedCount
        );
        let tableSize = this._termEntryContentMetaHashPairTable.length;
        if (forceRehash || tableSize < effectiveRequiredCount * 2) {
            tableSize = 16;
            while (tableSize < effectiveRequiredCount * 2) { tableSize *= 2; }
        }
        this._resizeTermContentMetadataArena(
            this._termEntryContentMetaDenseCount + additionalPublishedCount,
            tableSize,
            forceRehash,
        );
    }

    /**
     * Reserves for later parser-worker results using the first result's exact
     * unique ratio. This avoids repeated whole-table copies and their transient
     * memory peak; the cap limits damage from malformed or skewed estimates.
     * @param {{rowCount: number, dictionaryTotalRows?: number, contentDedupPlan?: unknown}} chunk
     * @param {number} pendingContentCount
     * @returns {number}
     */
    _getArtifactTermContentMetaCapacityHint(chunk, pendingContentCount) {
        const baseline = this._termEntryContentMetaHashPairCount + pendingContentCount;
        if (this._termEntryContentMetaHashPairCount !== 0 || pendingContentCount <= 0) {
            return baseline;
        }
        const totalRows = chunk.dictionaryTotalRows;
        const rawPlan = chunk.contentDedupPlan;
        const plan = /** @type {{sourceRowCount?: unknown, uniqueCount?: unknown}|null} */ (
            typeof rawPlan === 'object' && rawPlan !== null ? rawPlan : null
        );
        const sourceRowCount = plan?.sourceRowCount;
        const uniqueCount = plan?.uniqueCount;
        if (
            typeof totalRows !== 'number' || !Number.isSafeInteger(totalRows) || totalRows <= chunk.rowCount ||
            typeof sourceRowCount !== 'number' || !Number.isSafeInteger(sourceRowCount) || sourceRowCount <= 0 ||
            typeof uniqueCount !== 'number' || !Number.isSafeInteger(uniqueCount) || uniqueCount <= 0 || uniqueCount > sourceRowCount
        ) {
            return baseline;
        }
        const estimatedUniqueCount = Math.ceil(totalRows * uniqueCount / sourceRowCount);
        const fullCapacity = Math.max(
            baseline,
            Math.min(estimatedUniqueCount, totalRows, TERM_CONTENT_META_PREALLOC_MAX_ENTRIES),
        );
        const sparseSample = this._sparseTermContentSample;
        if (sparseSample !== null && sparseSample.sampledGroups === 0) {
            // A sparse import indexes only its initial sample. Remember the
            // ordinary capacity so any fallback can restore it in one step.
            sparseSample.stockCapacityHint = fullCapacity;
            return Math.max(baseline, Math.min(fullCapacity, pendingContentCount * (SPARSE_TERM_CONTENT_SAMPLE_GROUPS + 1)));
        }
        return fullCapacity;
    }

    /**
     * Reserves collision-free metadata slots and computes content signatures
     * while block compression is running. Pending slots participate in probe
     * chains but are never returned to readers before their offsets exist.
     * @param {number[]|Uint32Array} pendingContentHash1s
     * @param {number[]|Uint32Array} pendingContentHash2s
     * @param {Uint8Array[]} pendingContentBytes
     * @param {{buffer: Uint8Array, offsets: Uint32Array, lengths: Uint32Array}|null} pendingContentSpans
     * @returns {{indexes: Int32Array, active: boolean, collisionEntries?: Array<{key: string, meta: {id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number}}>}}
     * @throws {RangeError} If hash arrays or source spans are inconsistent.
     */
    _stageArtifactTermContentMetadata(pendingContentHash1s, pendingContentHash2s, pendingContentBytes, pendingContentSpans) {
        const count = pendingContentHash1s.length;
        if (pendingContentHash2s.length !== count) {
            throw new RangeError('Artifact term content hash pair counts do not match');
        }
        if (
            pendingContentSpans === null ?
                pendingContentBytes.length < count :
                (
                    !(pendingContentSpans.buffer instanceof Uint8Array) ||
                    pendingContentSpans.offsets.length < count ||
                    pendingContentSpans.lengths.length < count
                )
        ) {
            throw new RangeError('Artifact term content source count is smaller than its hash count');
        }
        this._ensureTermEntryContentMetaHashPairCapacity(this._termEntryContentMetaHashPairCount + count);
        const indexes = new Int32Array(count);
        indexes.fill(-1);
        const hash1Table = this._termEntryContentMetaHash1Table;
        const hash2Table = this._termEntryContentMetaHash2Table;
        const slotTable = this._termEntryContentMetaHashPairTable;
        const stateTable = this._termEntryContentMetaStateTable;
        const lengthTable = this._termEntryContentMetaLengthTable;
        const signaturePresentTable = this._termEntryContentMetaSignaturePresentTable;
        const signature1Table = this._termEntryContentMetaSignature1Table;
        const signature2Table = this._termEntryContentMetaSignature2Table;
        const signature3Table = this._termEntryContentMetaSignature3Table;
        const freeIndexes = this._termEntryContentMetaFreeIndexes;
        const mask = this._termEntryContentMetaHashPairMask;
        // eslint-disable-next-line @stylistic/semi
        const indexMask = this._termContentMetadataArena?.slotIndexMask ?? 0xffffffff
        let stagedCount = 0;
        try {
            for (let i = 0; i < count; ++i) {
                const hash1 = pendingContentHash1s[i] >>> 0;
                const hash2 = pendingContentHash2s[i] >>> 0;
                let contentBytes = pendingContentSpans === null ?
                    pendingContentBytes[i] :
                    pendingContentSpans.buffer;
                let contentByteOffset = pendingContentSpans === null ? 0 : pendingContentSpans.offsets[i];
                const contentLength = pendingContentSpans === null ? contentBytes.byteLength : pendingContentSpans.lengths[i];
                if (
                    !(contentBytes instanceof Uint8Array) ||
                    !Number.isSafeInteger(contentByteOffset) ||
                    contentByteOffset < 0 ||
                    contentByteOffset > contentBytes.byteLength ||
                    !Number.isSafeInteger(contentLength) ||
                    contentLength < 0 ||
                    contentLength >= TERM_CONTENT_META_U32_NULL ||
                    contentLength > contentBytes.byteLength - contentByteOffset
                ) {
                    throw new RangeError(`Invalid staged term content source span: ${contentByteOffset}+${contentLength}`);
                }
                /* eslint-disable @stylistic/semi */
                const hash = this._getTermEntryContentMetaHashPairHash(hash1, hash2)
                const tag = hash & ~indexMask
                let slot = hash & mask
                /* eslint-enable @stylistic/semi */
                while (slotTable[slot] !== 0) {
                    // eslint-disable-next-line @stylistic/semi
                    const existingIndex = (slotTable[slot] & indexMask) - 1
                    if ((slotTable[slot] & ~indexMask) === tag && hash1Table[existingIndex] === hash1 && hash2Table[existingIndex] === hash2) {
                        slot = -1;
                        break;
                    }
                    slot = (slot + 1) & mask;
                }
                if (slot < 0) { continue; }
                // Short signatures pad the logical span, not adjacent slab bytes.
                if (contentLength < 4) {
                    contentBytes = contentBytes.subarray(contentByteOffset, contentByteOffset + contentLength);
                    contentByteOffset = 0;
                }
                const index = freeIndexes.length === 0 ?
                    this._termEntryContentMetaDenseCount++ :
                    /** @type {number} */ (freeIndexes.pop());
                const lastOffset = Math.max(0, contentLength - 4);
                hash1Table[index] = hash1;
                hash2Table[index] = hash2;
                lengthTable[index] = contentLength;
                signaturePresentTable[index] = 1;
                signature1Table[index] = this._readTermContentSignature(contentBytes, contentByteOffset);
                signature2Table[index] = this._readTermContentSignature(
                    contentBytes,
                    contentByteOffset + Math.floor(lastOffset / 2),
                );
                signature3Table[index] = this._readTermContentSignature(contentBytes, contentByteOffset + lastOffset);
                stateTable[index] = TERM_CONTENT_META_SLOT_PENDING;
                // eslint-disable-next-line @stylistic/semi
                slotTable[slot] = (index + 1) | tag
                indexes[i] = index;
                ++stagedCount;
            }
        } catch (error) {
            for (const index of indexes) {
                if (index < 0) { continue; }
                stateTable[index] = TERM_CONTENT_META_SLOT_EMPTY;
                this._termEntryContentMetaFreeIndexes.push(index);
            }
            this._ensureTermEntryContentMetaHashPairCapacity(
                this._termEntryContentMetaHashPairCount,
                true,
            );
            throw error;
        }
        this._termEntryContentMetaHashPairPendingCount += stagedCount;
        return {indexes, active: true};
    }

    /**
     * Reserves one metadata slot while the dedupe resolver already owns the
     * source span. This avoids probing and sampling every unique definition a
     * second time after resolution.
     * @param {number} hash1
     * @param {number} hash2
     * @param {Uint8Array} contentBytes
     * @param {number} contentByteOffset
     * @param {number} contentLength
     * @param {number|undefined} [signature1]
     * @param {number|undefined} [signature2]
     * @param {number|undefined} [signature3]
     * @returns {number}
     * @throws {RangeError} If the source span is invalid.
     */
    _reserveArtifactTermContentMetadata(
        hash1,
        hash2,
        contentBytes,
        contentByteOffset,
        contentLength,
        signature1 = void 0,
        signature2 = void 0,
        signature3 = void 0,
    ) {
        if (
            !(contentBytes instanceof Uint8Array) ||
            !Number.isSafeInteger(contentByteOffset) ||
            contentByteOffset < 0 ||
            contentByteOffset > contentBytes.byteLength ||
            !Number.isSafeInteger(contentLength) ||
            contentLength < 0 ||
            contentLength >= TERM_CONTENT_META_U32_NULL ||
            contentLength > contentBytes.byteLength - contentByteOffset
        ) {
            throw new RangeError(`Invalid reserved term content source span: ${contentByteOffset}+${contentLength}`);
        }
        const lastOffset = Math.max(0, contentLength - 4);
        const hasPreparedSignatures = (
            typeof signature1 === 'number' &&
            typeof signature2 === 'number' &&
            typeof signature3 === 'number'
        );
        if (!hasPreparedSignatures && contentLength < 4) {
            contentBytes = contentBytes.subarray(contentByteOffset, contentByteOffset + contentLength);
            contentByteOffset = 0;
        }
        return this._reservePreparedArtifactTermContentMetadata(
            hash1,
            hash2,
            contentLength,
            hasPreparedSignatures ? signature1 : this._readTermContentSignature(contentBytes, contentByteOffset),
            hasPreparedSignatures ?
signature2 :
this._readTermContentSignature(
    contentBytes,
    contentByteOffset + Math.floor(lastOffset / 2),
),
            hasPreparedSignatures ? signature3 : this._readTermContentSignature(contentBytes, contentByteOffset + lastOffset),
        );
    }

    /**
     * Reserves metadata whose bounds and signatures were already produced by
     * the typed WASM parser plan. Hash matches still require exact byte
     * verification before content is reused.
     * @param {number} hash1
     * @param {number} hash2
     * @param {number} contentLength
     * @param {number} signature1
     * @param {number} signature2
     * @param {number} signature3
     * @returns {number}
     * @throws {Error} If the preallocated metadata table has no free slot.
     */
    _reservePreparedArtifactTermContentMetadata(
        hash1,
        hash2,
        contentLength,
        signature1,
        signature2,
        signature3,
    ) {
        hash1 >>>= 0;
        hash2 >>>= 0;
        const hash1Table = this._termEntryContentMetaHash1Table;
        const hash2Table = this._termEntryContentMetaHash2Table;
        const slotTable = this._termEntryContentMetaHashPairTable;
        const mask = this._termEntryContentMetaHashPairMask;
        /* eslint-disable @stylistic/semi */
        const indexMask = this._termContentMetadataArena?.slotIndexMask ?? 0xffffffff
        const hash = this._getTermEntryContentMetaHashPairHash(hash1, hash2)
        const tag = hash & ~indexMask
        let slot = hash & mask
        /* eslint-enable @stylistic/semi */
        let probeCount = 0;
        while (slotTable[slot] !== 0) {
            // eslint-disable-next-line @stylistic/semi
            const existingIndex = (slotTable[slot] & indexMask) - 1
            if ((slotTable[slot] & ~indexMask) === tag && hash1Table[existingIndex] === hash1 && hash2Table[existingIndex] === hash2) {
                return -1;
            }
            if (++probeCount >= slotTable.length) {
                throw new Error('Term content metadata hash table has no free slot');
            }
            slot = (slot + 1) & mask;
        }
        const index = this._allocateTermEntryContentMetaIndex();
        hash1Table[index] = hash1;
        hash2Table[index] = hash2;
        this._termEntryContentMetaLengthTable[index] = contentLength;
        this._termEntryContentMetaSignaturePresentTable[index] = 1;
        this._termEntryContentMetaSignature1Table[index] = signature1;
        this._termEntryContentMetaSignature2Table[index] = signature2;
        this._termEntryContentMetaSignature3Table[index] = signature3;
        this._termEntryContentMetaStateTable[index] = TERM_CONTENT_META_SLOT_PENDING;
        // eslint-disable-next-line @stylistic/semi
        slotTable[slot] = (index + 1) | tag
        ++this._termEntryContentMetaHashPairPendingCount;
        return index;
    }

    /**
     * @param {{indexes: Int32Array, active: boolean}} staged
     * @param {number} index
     * @param {number} hash1
     * @param {number} hash2
     * @returns {number}
     */
    _resolveStagedArtifactTermContentIndex(staged, index, hash1, hash2) {
        const metadataIndex = staged.indexes[index];
        if (
            metadataIndex >= 0 &&
            this._termEntryContentMetaStateTable[metadataIndex] === TERM_CONTENT_META_SLOT_PENDING &&
            this._termEntryContentMetaHash1Table[metadataIndex] === (hash1 >>> 0) &&
            this._termEntryContentMetaHash2Table[metadataIndex] === (hash2 >>> 0)
        ) {
            return metadataIndex;
        }
        return -1;
    }

    /**
     * @param {{indexes: Int32Array, active: boolean, collisionEntries?: Array<{key: string, meta: {id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number}}>}|null} staged
     */
    _rollbackStagedArtifactTermContentMetadata(staged) {
        if (staged === null || !staged.active) { return; }
        staged.active = false;
        for (const {key, meta} of staged.collisionEntries ?? []) {
            const collisions = this._termEntryContentMetaCollisionsByHashPair.get(key);
            if (typeof collisions === 'undefined') { continue; }
            const index = collisions.indexOf(meta);
            if (index >= 0) { collisions.splice(index, 1); }
            if (collisions.length === 0) {
                this._termEntryContentMetaCollisionsByHashPair.delete(key);
            }
        }
        /** @type {number[]} */
        const indexesToClear = [];
        /** @type {Set<number>} */
        const recentSourceBatchIds = new Set();
        for (const index of staged.indexes) {
            if (index < 0) { continue; }
            if (this._termEntryContentMetaStateTable[index] !== TERM_CONTENT_META_SLOT_EMPTY) {
                indexesToClear.push(index);
                const batchId = this._termEntryContentMetaRecentSourceBatchIdTable[index];
                if (batchId !== 0) { recentSourceBatchIds.add(batchId); }
            }
        }
        for (const index of indexesToClear) {
            const state = this._termEntryContentMetaStateTable[index];
            if (state === TERM_CONTENT_META_SLOT_PENDING) {
                --this._termEntryContentMetaHashPairPendingCount;
            } else if (state === TERM_CONTENT_META_SLOT_PUBLISHED) {
                --this._termEntryContentMetaHashPairCount;
            }
            this._termEntryContentMetaStateTable[index] = TERM_CONTENT_META_SLOT_EMPTY;
            this._termEntryContentMetaRecentSourceBatchIdTable[index] = 0;
            this._termEntryContentMetaRecentSourceOffsetTable[index] = 0;
            this._termEntryContentMetaFreeIndexes.push(index);
        }
        for (const batchId of recentSourceBatchIds) {
            if (this._recentTermContentBoundaryBatchId === batchId) {
                // eslint-disable-next-line @stylistic/semi
                this._recentTermContentBoundaryBatchId = 0
            }
            const source = this._recentTermContentSourceBatches.get(batchId);
            if (typeof source === 'undefined') { continue; }
            this._recentTermContentSourceBatches.delete(batchId);
            this._recentTermContentSourceBatchBytes -= source.buffer.byteLength;
        }
        if (indexesToClear.length > 0) {
            this._ensureTermEntryContentMetaHashPairCapacity(
                this._termEntryContentMetaHashPairCount,
                true,
            );
        }
    }

    /**
     * Restores parser-owned dedupe plan slots when a chunk fails after the
     * resolver advanced its contiguous cursor or published reserved offsets.
     * @param {{plan: ArtifactTermContentDedupPlan, start: number|null, indexes: number[]|Uint32Array, count: number, previousResolvedDictNames: string[]|null, previousResolvedUniformDictName: string|undefined}|null} state
     */
    _rollbackArtifactTermContentDedupPlan(state) {
        if (state === null) { return; }
        const {
            plan,
            start,
            indexes,
            count,
            previousResolvedDictNames,
            previousResolvedUniformDictName,
        } = state;
        for (let i = 0; i < count; ++i) {
            const uniqueIndex = start === null ? indexes[i] : start + i;
            plan.resolvedFlags[uniqueIndex] = 0;
            if (uniqueIndex < plan.resolvedOffsets.length) {
                plan.resolvedOffsets[uniqueIndex] = 0;
            }
            plan.resolvedLengths[uniqueIndex] = 0;
            if (Array.isArray(plan.resolvedDictNames)) {
                plan.resolvedDictNames[uniqueIndex] = void 0;
            }
        }
        if (!Array.isArray(previousResolvedDictNames)) {
            plan.resolvedDictNames = previousResolvedDictNames;
        }
        plan.resolvedUniformDictName = previousResolvedUniformDictName;
        if (
            start !== null &&
            plan.nextUnresolvedUniqueIndex === start + count
        ) {
            plan.nextUnresolvedUniqueIndex = start;
        }
    }

    /**
     * @param {number} hash1
     * @param {number} hash2
     * @returns {{id: number, offset: number, length: number, dictName: string, hash2?: number}|undefined}
     */
    _getTermEntryContentMetaByHashPair(hash1, hash2) {
        const index = this._findTermEntryContentMetaHashPairIndex(hash1, hash2);
        return index < 0 ? void 0 : this._readTermEntryContentMetaHashPairIndex(index);
    }

    /**
     * @param {number} hash1
     * @param {number} hash2
     * @returns {number}
     */
    _findTermEntryContentMetaHashPairIndex(hash1, hash2) {
        if (this._termEntryContentMetaHashPairCount <= 0) { return -1; }
        hash1 >>>= 0;
        hash2 >>>= 0;
        const hash1Table = this._termEntryContentMetaHash1Table;
        const hash2Table = this._termEntryContentMetaHash2Table;
        const stateTable = this._termEntryContentMetaStateTable;
        const slotTable = this._termEntryContentMetaHashPairTable;
        const mask = this._termEntryContentMetaHashPairMask;
        /* eslint-disable @stylistic/semi */
        const indexMask = this._termContentMetadataArena?.slotIndexMask ?? 0xffffffff
        const hash = this._getTermEntryContentMetaHashPairHash(hash1, hash2)
        const tag = hash & ~indexMask
        let slot = hash & mask
        /* eslint-enable @stylistic/semi */
        while (true) {
            const encodedIndex = slotTable[slot];
            if (encodedIndex === 0) { return -1; }
            // eslint-disable-next-line @stylistic/semi
            const index = (encodedIndex & indexMask) - 1
            if (
                (encodedIndex & ~indexMask) === tag &&
                stateTable[index] === TERM_CONTENT_META_SLOT_PUBLISHED &&
                hash1Table[index] === hash1 && hash2Table[index] === hash2
            ) {
                return index;
            }
            slot = (slot + 1) & mask;
        }
    }

    /**
     * @param {number} hash1
     * @param {number} hash2
     * @param {{id: number, offset: number, length: number, dictName: string, hash2?: number}} meta
     * @throws {Error} If metadata validation or dictionary-name interning fails.
     */
    _setTermEntryContentMetaByHashPair(hash1, hash2, meta) {
        hash1 >>>= 0;
        hash2 >>>= 0;
        this._ensureTermEntryContentMetaHashPairCapacity(this._termEntryContentMetaHashPairCount + 1);
        const hash1Table = this._termEntryContentMetaHash1Table;
        const hash2Table = this._termEntryContentMetaHash2Table;
        const stateTable = this._termEntryContentMetaStateTable;
        const slotTable = this._termEntryContentMetaHashPairTable;
        const mask = this._termEntryContentMetaHashPairMask;
        /* eslint-disable @stylistic/semi */
        const indexMask = this._termContentMetadataArena?.slotIndexMask ?? 0xffffffff
        const hash = this._getTermEntryContentMetaHashPairHash(hash1, hash2)
        const tag = hash & ~indexMask
        let slot = hash & mask
        /* eslint-enable @stylistic/semi */
        while (true) {
            const encodedIndex = slotTable[slot];
            if (encodedIndex === 0) {
                const index = this._allocateTermEntryContentMetaIndex();
                try {
                    this._writeTermEntryContentMetaHashPairIndex(index, meta);
                } catch (error) {
                    // Failed entries remain invisible and their dense index
                    // must be available to the next insertion.
                    this._termEntryContentMetaFreeIndexes.push(index);
                    throw error;
                }
                hash1Table[index] = hash1;
                hash2Table[index] = hash2;
                stateTable[index] = TERM_CONTENT_META_SLOT_PUBLISHED;
                // eslint-disable-next-line @stylistic/semi
                slotTable[slot] = (index + 1) | tag
                ++this._termEntryContentMetaHashPairCount;
                return;
            }
            // eslint-disable-next-line @stylistic/semi
            const index = (encodedIndex & indexMask) - 1
            if (
                (encodedIndex & ~indexMask) === tag &&
                stateTable[index] === TERM_CONTENT_META_SLOT_PUBLISHED &&
                hash1Table[index] === hash1 && hash2Table[index] === hash2
            ) {
                this._writeTermEntryContentMetaHashPairIndex(index, meta);
                return;
            }
            slot = (slot + 1) & mask;
        }
    }

    /**
     * Inserts the overwhelmingly common collision-free import case directly
     * into the typed metadata table.
     * @param {number} hash1
     * @param {number} hash2
     * @param {number} offset
     * @param {number} length
     * @param {string} dictName
     * @param {number} dictNameId
     * @param {Uint8Array} contentBytes
     * @param {number} [contentByteOffset]
     * @throws {RangeError} If persisted offsets or lengths are invalid.
     */
    _insertTermEntryContentMetaByHashPairFast(hash1, hash2, offset, length, dictName, dictNameId, contentBytes, contentByteOffset = 0) {
        hash1 >>>= 0;
        hash2 >>>= 0;
        const hash1Table = this._termEntryContentMetaHash1Table;
        const hash2Table = this._termEntryContentMetaHash2Table;
        const stateTable = this._termEntryContentMetaStateTable;
        const slotTable = this._termEntryContentMetaHashPairTable;
        const mask = this._termEntryContentMetaHashPairMask;
        /* eslint-disable @stylistic/semi */
        const indexMask = this._termContentMetadataArena?.slotIndexMask ?? 0xffffffff
        const hash = this._getTermEntryContentMetaHashPairHash(hash1, hash2)
        const tag = hash & ~indexMask
        let slot = hash & mask
        /* eslint-enable @stylistic/semi */
        let probeCount = 0;
        while (slotTable[slot] !== 0) {
            // eslint-disable-next-line @stylistic/semi
            const existingIndex = (slotTable[slot] & indexMask) - 1
            if (
                (slotTable[slot] & ~indexMask) === tag &&
                stateTable[existingIndex] === TERM_CONTENT_META_SLOT_PUBLISHED &&
                hash1Table[existingIndex] === hash1 && hash2Table[existingIndex] === hash2
            ) {
                this._cacheTermEntryContentMeta(
                    null,
                    offset,
                    length,
                    dictName,
                    0,
                    hash1,
                    hash2,
                    contentBytes.subarray(contentByteOffset, contentByteOffset + length),
                );
                return;
            }
            if (++probeCount >= slotTable.length) {
                throw new Error('Term content metadata hash table has no free slot');
            }
            slot = (slot + 1) & mask;
        }
        if (!Number.isSafeInteger(offset) || offset < 0) {
            throw new RangeError(`Invalid term content metadata offset: ${offset}`);
        }
        if (!Number.isSafeInteger(length) || length < 0 || length >= TERM_CONTENT_META_U32_NULL) {
            throw new RangeError(`Invalid term content metadata length: ${length}`);
        }
        if (
            !Number.isSafeInteger(contentByteOffset) ||
            contentByteOffset < 0 ||
            contentByteOffset > contentBytes.byteLength ||
            length > contentBytes.byteLength - contentByteOffset
        ) {
            throw new RangeError(`Invalid term content metadata source span: ${contentByteOffset}+${length}`);
        }
        if (length < 4) {
            contentBytes = contentBytes.subarray(contentByteOffset, contentByteOffset + length);
            contentByteOffset = 0;
        }
        const lastOffset = Math.max(0, length - 4);
        const index = this._allocateTermEntryContentMetaIndex();
        hash1Table[index] = hash1;
        hash2Table[index] = hash2;
        stateTable[index] = TERM_CONTENT_META_SLOT_PUBLISHED;
        // eslint-disable-next-line @stylistic/semi
        slotTable[slot] = (index + 1) | tag
        this._termEntryContentMetaIdTable[index] = 0;
        this._termEntryContentMetaOffsetTable[index] = offset;
        this._termEntryContentMetaLengthTable[index] = length;
        this._termEntryContentMetaDictNameIdTable[index] = dictNameId;
        this._termEntryContentMetaSignaturePresentTable[index] = 1;
        this._termEntryContentMetaSignature1Table[index] = this._readTermContentSignature(contentBytes, contentByteOffset);
        this._termEntryContentMetaSignature2Table[index] = this._readTermContentSignature(contentBytes, contentByteOffset + Math.floor(lastOffset / 2));
        this._termEntryContentMetaSignature3Table[index] = this._readTermContentSignature(contentBytes, contentByteOffset + lastOffset);
        ++this._termEntryContentMetaHashPairCount;
    }

    /**
     * Records a parser-verified distinct value which shares a hash pair with
     * another pending value. The returned identity lets import rollback remove
     * only the collision owned by that import.
     * @param {number} hash1
     * @param {number} hash2
     * @param {number} offset
     * @param {number} length
     * @param {string} dictName
     * @param {Uint8Array} contentBytes
     * @param {number} contentByteOffset
     * @returns {{key: string, meta: {id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number}}}
     * @throws {RangeError} If the persisted metadata or source span is invalid.
     */
    _appendStagedTermEntryContentMetaCollision(hash1, hash2, offset, length, dictName, contentBytes, contentByteOffset) {
        if (!Number.isSafeInteger(offset) || offset < 0) {
            throw new RangeError(`Invalid term content metadata offset: ${offset}`);
        }
        if (!Number.isSafeInteger(length) || length < 0 || length >= TERM_CONTENT_META_U32_NULL) {
            throw new RangeError(`Invalid term content metadata length: ${length}`);
        }
        if (
            !Number.isSafeInteger(contentByteOffset) ||
            contentByteOffset < 0 ||
            contentByteOffset > contentBytes.byteLength ||
            length > contentBytes.byteLength - contentByteOffset
        ) {
            throw new RangeError(`Invalid term content metadata source span: ${contentByteOffset}+${length}`);
        }
        const meta = {id: 0, offset, length, dictName};
        this._setTermContentSignatures(meta, contentBytes.subarray(contentByteOffset, contentByteOffset + length));
        const key = `${hash1 >>> 0}:${hash2 >>> 0}`;
        let collisions = this._termEntryContentMetaCollisionsByHashPair.get(key);
        if (typeof collisions === 'undefined') {
            collisions = [];
            this._termEntryContentMetaCollisionsByHashPair.set(key, collisions);
        }
        collisions.push(meta);
        return {key, meta};
    }

    /**
     * @param {string|null} contentHash
     * @param {number} offset
     * @param {number} length
     * @param {string|null|undefined} dictName
     * @param {number} [id]
     * @param {number} [hash1]
     * @param {number} [hash2]
     * @param {Uint8Array|null} [contentBytes]
     * @returns {{id: number, offset: number, length: number, dictName: string, hash2?: number, signature1?: number, signature2?: number, signature3?: number}}
     */
    _cacheTermEntryContentMeta(contentHash, offset, length, dictName, id = 0, hash1 = -1, hash2 = -1, contentBytes = null) {
        const meta = {id, offset, length, dictName: dictName ?? 'raw'};
        if (contentBytes instanceof Uint8Array) {
            this._setTermContentSignatures(meta, contentBytes);
        }
        if (typeof contentHash === 'string' && contentHash.length > 0) {
            this._termEntryContentMetaByHash.set(contentHash, meta);
            if (hash1 < 0 || hash2 < 0) {
                const parsedHashPair = parseContentHashHexPair(contentHash);
                if (parsedHashPair !== null) {
                    [hash1, hash2] = parsedHashPair;
                }
            }
        }
        if (hash1 >= 0 && hash2 >= 0) {
            const existing = this._getTermEntryContentMetaByHashPair(hash1, hash2);
            if (typeof existing === 'undefined') {
                this._setTermEntryContentMetaByHashPair(hash1, hash2, meta);
            } else if (existing.offset !== offset) {
                if (
                    typeof existing.signature1 === 'number' &&
                    typeof meta.signature1 === 'number'
                ) {
                    // Signatures reject obvious non-matches but are not content
                    // identities. Preserve every fully-signed same-hash
                    // candidate so an exact byte comparison can still reach it.
                    const key = `${hash1 >>> 0}:${hash2 >>> 0}`;
                    let collisions = this._termEntryContentMetaCollisionsByHashPair.get(key);
                    if (typeof collisions === 'undefined') {
                        collisions = [];
                        this._termEntryContentMetaCollisionsByHashPair.set(key, collisions);
                    }
                    collisions.push(meta);
                } else {
                    this._setTermEntryContentMetaByHashPair(hash1, hash2, meta);
                }
            }
        }
        return meta;
    }

    /**
     * @param {import('dictionary-database').ObjectStoreData<'terms'>[]} items
     * @param {number} start
     * @param {number} count
     * @returns {Promise<void>}
     */
    async _bulkAddTermsWithoutContentDedup(items, start, count) {
        const useLocalTransaction = !this._bulkImportTransactionOpen;
        const batchSize = this._getTermBulkAddBatchSizeForCount(count);
        let contentAppendMs = 0;
        let termRecordBuildMs = 0;
        let termRecordEncodeMs = 0;
        let termRecordWriteMs = 0;
        let termsVtabInsertMs = 0;
        let termRecordInternMs = 0;
        let termRecordPackLengthsMs = 0;
        let termRecordHeapCopyMs = 0;
        let termRecordFieldEncodeMs = 0;
        let minAssignedContentOffset = Number.POSITIVE_INFINITY;
        let maxAssignedContentEnd = -1;
        let maxObservedStoreLengthBeforeAppend = -1;
        let maxObservedStoreLengthAfterAppend = -1;

        if (useLocalTransaction) {
            await this._beginImmediateTransaction(this._requireDb());
        }
        try {
            for (let i = start, ii = start + count; i < ii; i += batchSize) {
                const chunkCount = Math.min(batchSize, ii - i);
                /** @type {Uint8Array[]} */
                const contentChunks = new Array(chunkCount);
                /** @type {number[]} */
                const contentOffsets = new Array(chunkCount);
                /** @type {number[]} */
                const contentLengths = new Array(chunkCount);
                for (let j = 0; j < chunkCount; ++j) {
                    const row = /** @type {import('dictionary-database').DatabaseTermEntry} */ (items[i + j]);
                    const precomputedContentBytes = row.termEntryContentBytes instanceof Uint8Array ? row.termEntryContentBytes : this._getRawTermContentBytesIfAvailable(row);
                    if (precomputedContentBytes instanceof Uint8Array) {
                        contentChunks[j] = precomputedContentBytes;
                        continue;
                    }
                    const rules = row.rules ?? '';
                    const definitionTags = row.definitionTags ?? row.tags ?? '';
                    const termTags = row.termTags ?? '';
                    const contentJson = row.termEntryContentJson ?? this._serializeTermEntryContent(rules, definitionTags, termTags, row.glossary);
                    contentChunks[j] = this._textEncoder.encode(contentJson);
                }
                const tContentAppendStart = safePerformance.now();
                if (this._importDebugLogging) {
                    const debugStateBeforeAppend = this._termContentStore.getDebugState();
                    maxObservedStoreLengthBeforeAppend = Math.max(
                        maxObservedStoreLengthBeforeAppend,
                        this._asNumber(debugStateBeforeAppend?.totalLength, -1),
                    );
                }
                if (this._termContentStorageMode === TERM_CONTENT_STORAGE_MODE_RAW_BYTES) {
                    const {packedChunks, sourceChunkIndices, sourceChunkLocalOffsets} = packContentChunksIntoSlabs(
                        contentChunks,
                        this._rawTermContentPackTargetBytes,
                    );
                    /** @type {number[]} */
                    const packedOffsets = new Array(packedChunks.length);
                    /** @type {number[]} */
                    const packedLengths = new Array(packedChunks.length);
                    await this._termContentStore.appendBatchToArrays(packedChunks, packedOffsets, packedLengths);
                    for (let j = 0; j < chunkCount; ++j) {
                        const packedIndex = sourceChunkIndices[j];
                        contentOffsets[j] = packedOffsets[packedIndex] + sourceChunkLocalOffsets[j];
                        contentLengths[j] = contentChunks[j].byteLength;
                    }
                } else {
                    await this._termContentStore.appendBatchToArrays(contentChunks, contentOffsets, contentLengths);
                }
                if (this._importDebugLogging) {
                    const debugStateAfterAppend = this._termContentStore.getDebugState();
                    maxObservedStoreLengthAfterAppend = Math.max(
                        maxObservedStoreLengthAfterAppend,
                        this._asNumber(debugStateAfterAppend?.totalLength, -1),
                    );
                }
                for (let j = 0; j < chunkCount; ++j) {
                    const offset = contentOffsets[j];
                    const length = contentLengths[j];
                    if (offset >= 0 && length > 0) {
                        if (offset < minAssignedContentOffset) {
                            minAssignedContentOffset = offset;
                        }
                        const end = offset + length;
                        if (end > maxAssignedContentEnd) {
                            maxAssignedContentEnd = end;
                        }
                    }
                }
                contentAppendMs += safePerformance.now() - tContentAppendStart;
                /** @type {string} */
                let uniformContentDictName = 'raw';
                /** @type {(string|null)[]|null} */
                let contentDictNames = null;
                if (this._termContentStorageMode === TERM_CONTENT_STORAGE_MODE_RAW_BYTES) {
                    for (let j = 0; j < chunkCount; ++j) {
                        const explicitContentDictName = items[i + j].termEntryContentDictName ?? null;
                        const resolvedContentDictName = (
                            typeof explicitContentDictName === 'string' &&
                            explicitContentDictName.length > 0
                        ) ?
                            explicitContentDictName :
                            (isValidRawTermContentBinary(contentChunks[j]) ? RAW_TERM_CONTENT_DICT_NAME : 'raw');
                        if (j === 0) {
                            uniformContentDictName = resolvedContentDictName;
                            continue;
                        }
                        if (contentDictNames === null && resolvedContentDictName !== uniformContentDictName) {
                            contentDictNames = new Array(chunkCount);
                            contentDictNames.fill(uniformContentDictName, 0, j);
                        }
                        if (contentDictNames !== null) {
                            contentDictNames[j] = resolvedContentDictName;
                        }
                    }
                }
                const metrics = await this._termRecordStore.appendBatchFromImportTermEntriesResolvedContent(
                    items,
                    i,
                    chunkCount,
                    contentOffsets,
                    contentLengths,
                    contentDictNames ?? uniformContentDictName,
                );
                termRecordBuildMs += metrics.buildRecordsMs;
                termRecordEncodeMs += metrics.encodeMs;
                termRecordWriteMs += metrics.appendWriteMs;
                termRecordInternMs += metrics.internMs ?? 0;
                termRecordPackLengthsMs += metrics.packLengthsMs ?? 0;
                termRecordHeapCopyMs += metrics.heapCopyMs ?? 0;
                termRecordFieldEncodeMs += metrics.recordFieldEncodeMs ?? 0;
                const deferVirtualTableWrite = this._deferTermsVirtualTableSync || this._isBulkImportInProgress();
                if (deferVirtualTableWrite) {
                    this._termsVirtualTableDirty = true;
                } else {
                    const tTermsVtabInsertStart = safePerformance.now();
                    await this._insertTermRowsIntoVirtualTable(chunkCount);
                    termsVtabInsertMs += safePerformance.now() - tTermsVtabInsertStart;
                }
            }
            if (useLocalTransaction) {
                this._requireDb().exec('COMMIT');
            }
            this._lastBulkAddTermsMetrics = {
                contentAppendMs,
                termRecordBuildMs,
                termRecordEncodeMs,
                termRecordWriteMs,
                termsVtabInsertMs,
                termRecordInternMs,
                termRecordPackLengthsMs,
                termRecordHeapCopyMs,
                termRecordFieldEncodeMs,
            };
            if (this._importDebugLogging) {
                log.log(
                    `[manabitan-db-import] bulkAdd terms no-dedup contentAppend=${contentAppendMs.toFixed(1)}ms ` +
                    `termRecordBuild=${termRecordBuildMs.toFixed(1)}ms ` +
                    `termRecordEncode=${termRecordEncodeMs.toFixed(1)}ms ` +
                    `termRecordWrite=${termRecordWriteMs.toFixed(1)}ms ` +
                    `termsVtabInsert=${termsVtabInsertMs.toFixed(1)}ms ` +
                    `assignedMinOffset=${Number.isFinite(minAssignedContentOffset) ? minAssignedContentOffset : -1} ` +
                    `assignedMaxEnd=${maxAssignedContentEnd} ` +
                    `storeLengthBeforeAppendMax=${maxObservedStoreLengthBeforeAppend} ` +
                    `storeLengthAfterAppendMax=${maxObservedStoreLengthAfterAppend}`,
                );
            }
        } catch (e) {
            if (useLocalTransaction) {
                try { this._requireDb().exec('ROLLBACK'); } catch (_) { /* NOP */ }
            }
            throw e;
        }
    }

    /**
     * @param {{dictionary: string, rowCount: number, dictionaryTotalRows?: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: boolean[], scoreList: number[], sequenceList: (number|undefined)[], contentBytesList: Uint8Array[], contentDictNameList: ((string|null)[]|null), uniformContentDictName?: string|null, fixedContentOffsetBase?: number, fixedContentLength?: number, termRecordPreinternedPlan?: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null}} chunk
     * @returns {Promise<void>}
     */
    async _bulkAddArtifactTermsChunkWithoutContentDedup(chunk) {
        await this._withGroupLocalContentDedupOwner(async () => {
            if (chunk.rowCount > 0 && this._sparseTermContentSample === null) { this._fallbackGroupLocalContentDedup(); }
            await this._bulkAddArtifactTermsChunkWithoutContentDedupOwned(chunk);
        });
    }

    /** @param {ArtifactTermRecordChunk} chunk @returns {Promise<void>} */
    async _bulkAddArtifactTermsChunkWithoutContentDedupOwned(chunk) {
        const useLocalTransaction = !this._bulkImportTransactionOpen;
        const count = chunk.rowCount;
        if (count <= 0) {
            this._lastBulkAddTermsMetrics = {
                contentAppendMs: 0,
                termRecordBuildMs: 0,
                termRecordEncodeMs: 0,
                termRecordWriteMs: 0,
                termsVtabInsertMs: 0,
                termRecordInternMs: 0,
                termRecordPackLengthsMs: 0,
                termRecordHeapCopyMs: 0,
                termRecordFieldEncodeMs: 0,
                termRecordValidationMs: 0,
                termLookupIndexEncodeMs: 0,
            };
            return;
        }
        let contentAppendMs = 0;
        let termRecordBuildMs = 0;
        let termRecordEncodeMs = 0;
        let termRecordWriteMs = 0;
        let termsVtabInsertMs = 0;
        let termRecordInternMs = 0;
        let termRecordPackLengthsMs = 0;
        let termRecordHeapCopyMs = 0;
        let termRecordFieldEncodeMs = 0;
        let termRecordValidationMs = 0;
        let termLookupIndexEncodeMs = 0;

        if (useLocalTransaction) {
            await this._beginImmediateTransaction(this._requireDb());
        }
        try {
            /** @type {number[]|Float64Array} */
            let contentOffsets = new Array(count);
            /** @type {number[]|Uint32Array} */
            let contentLengths = new Array(count);
            /** @type {string | null} */
            let uniformContentDictName = null;
            /** @type {(string|null)[] | null} */
            let contentDictNames = null;
            const contentChunks = chunk.contentBytesList;
            const tContentAppendStart = safePerformance.now();
            if (this._termContentStorageMode === TERM_CONTENT_STORAGE_MODE_RAW_BYTES) {
                contentOffsets = new Float64Array(count);
                contentLengths = new Uint32Array(count);
                const firstContentLength = contentChunks[0]?.byteLength ?? 0;
                let useFixedSizePacking = (
                    firstContentLength > 0 &&
                    (chunk.dictionaryTotalRows ?? 0) >= this._artifactFixedPackMinTotalRows
                );
                for (let i = 1; i < count && useFixedSizePacking; ++i) {
                    if (contentChunks[i].byteLength !== firstContentLength) {
                        useFixedSizePacking = false;
                    }
                }
                if (useFixedSizePacking) {
                    const {packedChunks, packedRowStarts, packedRowCounts} = packFixedSizeContentChunksIntoSlabs(
                        contentChunks,
                        this._rawTermContentPackTargetBytes,
                        firstContentLength,
                    );
                    /** @type {number[]} */
                    const packedOffsets = new Array(packedChunks.length);
                    /** @type {number[]} */
                    const packedLengths = new Array(packedChunks.length);
                    await this._termContentStore.appendBatchToArrays(packedChunks, packedOffsets, packedLengths);
                    if (
                        packedChunks.length === 1 &&
                        (chunk.dictionaryTotalRows ?? 0) >= 1_000_000
                    ) {
                        chunk.fixedContentOffsetBase = packedOffsets[0] ?? 0;
                        chunk.fixedContentLength = firstContentLength;
                    } else {
                        contentLengths.fill(firstContentLength);
                        for (let packedIndex = 0; packedIndex < packedChunks.length; ++packedIndex) {
                            const baseOffset = packedOffsets[packedIndex];
                            const rowStart = packedRowStarts[packedIndex];
                            const rowCount = packedRowCounts[packedIndex];
                            for (let localIndex = 0; localIndex < rowCount; ++localIndex) {
                                const rowIndex = rowStart + localIndex;
                                contentOffsets[rowIndex] = baseOffset + (localIndex * firstContentLength);
                            }
                        }
                    }
                } else {
                    const {packedChunks, sourceChunkIndices, sourceChunkLocalOffsets} = packContentChunksIntoSlabs(
                        contentChunks,
                        this._rawTermContentPackTargetBytes,
                    );
                    /** @type {number[]} */
                    const packedOffsets = new Array(packedChunks.length);
                    /** @type {number[]} */
                    const packedLengths = new Array(packedChunks.length);
                    await this._termContentStore.appendBatchToArrays(packedChunks, packedOffsets, packedLengths);
                    for (let i = 0; i < count; ++i) {
                        const packedIndex = sourceChunkIndices[i];
                        contentOffsets[i] = packedOffsets[packedIndex] + sourceChunkLocalOffsets[i];
                        contentLengths[i] = contentChunks[i].byteLength;
                    }
                }
            } else {
                await this._termContentStore.appendBatchToArrays(contentChunks, contentOffsets, contentLengths);
            }
            if (typeof chunk.uniformContentDictName !== 'undefined') {
                uniformContentDictName = chunk.uniformContentDictName ?? 'raw';
            } else {
                for (let i = 0; i < count; ++i) {
                    const explicitContentDictName = Array.isArray(chunk.contentDictNameList) ? chunk.contentDictNameList[i] : null;
                    /** @type {string|null} */
                    let resolvedContentDictName;
                    if (
                        this._termContentStorageMode === TERM_CONTENT_STORAGE_MODE_RAW_BYTES &&
                        typeof explicitContentDictName === 'string' &&
                        explicitContentDictName.length > 0
                    ) {
                        resolvedContentDictName = explicitContentDictName;
                    } else if (
                        this._termContentStorageMode === TERM_CONTENT_STORAGE_MODE_RAW_BYTES &&
                        isValidRawTermContentBinary(contentChunks[i])
                    ) {
                        resolvedContentDictName = RAW_TERM_CONTENT_DICT_NAME;
                    } else {
                        resolvedContentDictName = 'raw';
                    }
                    if (i === 0) {
                        uniformContentDictName = resolvedContentDictName;
                        continue;
                    }
                    if (contentDictNames === null && resolvedContentDictName !== uniformContentDictName) {
                        contentDictNames = new Array(count);
                        contentDictNames.fill(uniformContentDictName, 0, i);
                    }
                    if (contentDictNames !== null) {
                        contentDictNames[i] = resolvedContentDictName;
                    }
                }
            }
            contentAppendMs += safePerformance.now() - tContentAppendStart;
            const metrics = await this._termRecordStore.appendBatchFromArtifactChunkResolvedContent(
                chunk,
                contentOffsets,
                contentLengths,
                contentDictNames ?? uniformContentDictName ?? 'raw',
            );
            termRecordBuildMs += metrics.buildRecordsMs;
            termRecordEncodeMs += metrics.encodeMs;
            termRecordWriteMs += metrics.appendWriteMs;
            termRecordInternMs += metrics.internMs ?? 0;
            termRecordPackLengthsMs += metrics.packLengthsMs ?? 0;
            termRecordHeapCopyMs += metrics.heapCopyMs ?? 0;
            termRecordFieldEncodeMs += metrics.recordFieldEncodeMs ?? 0;
            termRecordValidationMs += metrics.validationMs ?? 0;
            termLookupIndexEncodeMs += metrics.lookupIndexEncodeMs ?? 0;
            const deferVirtualTableWrite = this._deferTermsVirtualTableSync || this._isBulkImportInProgress();
            if (deferVirtualTableWrite) {
                this._termsVirtualTableDirty = true;
            } else {
                const tTermsVtabInsertStart = safePerformance.now();
                await this._insertTermRowsIntoVirtualTable(count);
                termsVtabInsertMs += safePerformance.now() - tTermsVtabInsertStart;
            }
            if (useLocalTransaction) {
                this._requireDb().exec('COMMIT');
            }
            this._lastBulkAddTermsMetrics = {
                contentAppendMs,
                termRecordBuildMs,
                termRecordEncodeMs,
                termRecordWriteMs,
                termsVtabInsertMs,
                termRecordInternMs,
                termRecordPackLengthsMs,
                termRecordHeapCopyMs,
                termRecordFieldEncodeMs,
                termRecordValidationMs,
                termLookupIndexEncodeMs,
            };
        } catch (e) {
            if (useLocalTransaction) {
                try { this._requireDb().exec('ROLLBACK'); } catch (_) { /* NOP */ }
            }
            throw e;
        }
    }

    /**
     * Serializes bounded imports and an existing policy's mixed paths.
     * A queued fallback must see every earlier durable journal publication.
     * @param {() => Promise<void>} operation
     * @returns {Promise<void>}
     * @throws {Error} If finalization already owns this import.
     */
    async _withGroupLocalContentDedupOwner(operation) {
        if (this._groupLocalContentDedupClosing) {
            throw new Error('Dictionary bulk import finalization is already active');
        }
        if (!this._experimentalGroupLocalContentDedup && this._groupLocalContentDedupPolicy === null && this._groupLocalContentDedupTail === null) {
            await operation();
            return;
        }
        if (this._bulkImportState === BULK_IMPORT_STATE_FINALIZING) {
            throw new Error('Dictionary bulk import finalization is already active');
        }
        const previous = this._groupLocalContentDedupTail;
        let resolveOwner;
        let rejectOwner;
        const owner = new Promise((resolve, reject) => {
            resolveOwner = resolve;
            rejectOwner = reject;
        });
        this._groupLocalContentDedupTail = owner;
        void owner.catch(() => {});
        try {
            if (previous !== null) { await previous; }
            await operation();
            resolveOwner();
        } catch (error) {
            rejectOwner(error);
            throw error;
        } finally {
            if (this._groupLocalContentDedupTail === owner) { this._groupLocalContentDedupTail = null; }
        }
    }

    /** */
    _resetGroupLocalContentDedupPolicy() {
        this._groupLocalContentDedupPolicy?.discard();
        this._groupLocalContentDedupPolicy = null;
        this._groupLocalContentDedupDictionary = null;
    }

    /** @returns {boolean} Whether this call selected the global fallback. */
    _fallbackGroupLocalContentDedup() {
        let policy = this._groupLocalContentDedupPolicy;
        if (policy === null) {
            if (!this._experimentalGroupLocalContentDedup) { return false; }
            policy = new GroupLocalContentDedupPolicy();
            this._groupLocalContentDedupPolicy = policy;
        }
        const before = policy.getDiagnostics();
        let reservedCapacity = false;
        policy.fallback((hash1, hash2, offset, length, dictName) => {
            // Global dedup persistence writes `raw-block-v4` blocks; seeding
            // `raw-block-v5` (columnar MBC5) entries into the global dedup map
            // would interleave v5 and v4 rows across subsequent chunks and
            // shatter `.mbtr.mbti` into tens of thousands of tiny chunks.
            if (isRawTermContentColumnarBlockDictName(dictName)) { return; }
            if (!reservedCapacity && before.journalEntries > 0) {
                reservedCapacity = true;
                this._ensureTermEntryContentMetaHashPairCapacity(this._termEntryContentMetaHashPairCount + before.journalEntries);
            }
            const existing = this._getTermEntryContentMetaByHashPair(hash1, hash2);
            const meta = {id: 0, offset, length, dictName};
            if (typeof existing === 'undefined') {
                this._setTermEntryContentMetaByHashPair(hash1, hash2, meta);
                return;
            }
            if (existing.offset === offset && existing.length === length && existing.dictName === dictName) { return; }
            // Without source signatures the generic cache helper replaces its
            // primary. Preserve every collision for later exact byte checks.
            const key = `${hash1 >>> 0}:${hash2 >>> 0}`;
            let collisions = this._termEntryContentMetaCollisionsByHashPair.get(key);
            if (typeof collisions === 'undefined') {
                collisions = [];
                this._termEntryContentMetaCollisionsByHashPair.set(key, collisions);
            }
            if (!collisions.some((entry) => entry.offset === offset && entry.length === length && entry.dictName === dictName)) {
                collisions.push(meta);
            }
        });
        const transitioned = !before.global;
        if (
            transitioned &&
            this._bulkImportTransactionOpen &&
            this._termContentStorageMode === TERM_CONTENT_STORAGE_MODE_RAW_BYTES
        ) {
            prewarmTermContentCompression();
        }
        return transitioned;
    }

    /**
     * Reports whether an upcoming fresh import can prestart group-local
     * precompressed parallel parsing before the bulk import session opens.
     * @returns {boolean}
     */
    canPrestartGroupLocalPrecompressedContent() {
        return (
            this._experimentalGroupLocalContentDedup &&
            this._termContentZstdInitialized &&
            this._termContentBlockStore !== null &&
            this._termContentStorageMode === TERM_CONTENT_STORAGE_MODE_RAW_BYTES &&
            this._termEntryContentMetaHashPairCount === 0 &&
            this._termEntryContentMetaHashPairPendingCount === 0 &&
            (this._groupLocalContentDedupPolicy === null || !this._groupLocalContentDedupPolicy.getDiagnostics().global)
        );
    }

    /**
     * Reports whether subsequent parallel parser jobs may pre-compress
     * group-local unique term content blocks before posting chunks back.
     * @returns {boolean}
     */
    canUseGroupLocalPrecompressedContent() {
        return (
            this._experimentalGroupLocalContentDedup &&
            this._termContentZstdInitialized &&
            this._bulkImportTransactionOpen &&
            this._termContentBlockImportSession !== null &&
            this._termContentStorageMode === TERM_CONTENT_STORAGE_MODE_RAW_BYTES &&
            this._termEntryContentMetaHashPairCount === 0 &&
            this._termEntryContentMetaHashPairPendingCount === 0 &&
            this._sparseTermContentSample === null &&
            (this._groupLocalContentDedupPolicy === null || !this._groupLocalContentDedupPolicy.getDiagnostics().global)
        );
    }

    /**
     * Losslessly reconstructs `chunk.contentBytesBuffer` and updated metadata
     * offsets from verified `MBC2` precompressed blocks when an import chunk
     * falls back to global dedup or raw entry storage.
     * @param {ArtifactTermRecordChunk} chunk
     * @returns {{buffer: Uint8Array, offsets: Uint32Array, lengths: Uint32Array}}
     * @throws {Error} If precompressed block metadata or envelope verification fails.
     */
    _materializePrecompressedTermContent(chunk) {
        const precompressed = chunk.precompressedTermContent;
        if (typeof precompressed !== 'object' || precompressed === null) {
            throw new TypeError('Missing precompressed term content descriptor for fallback');
        }
        const {
            compressionDictName,
            blockBatches,
            blockBatchCounts,
            blockCompressedLengths,
            blockUncompressedLengths,
            blockStartIndexes,
            uniqueLengths,
            uncompressedBytes,
            columnarBlocks,
        } = precompressed;
        const isColumnar = columnarBlocks === true;
        if (
            compressionDictName !== null ||
            !Array.isArray(blockBatches) ||
            !(blockBatchCounts instanceof Uint32Array) ||
            !(blockCompressedLengths instanceof Uint32Array) ||
            !(blockUncompressedLengths instanceof Uint32Array) ||
            !(blockStartIndexes instanceof Uint32Array) ||
            !(uniqueLengths instanceof Uint32Array) ||
            blockBatches.length !== blockBatchCounts.length ||
            blockCompressedLengths.length !== blockUncompressedLengths.length ||
            !Number.isSafeInteger(uncompressedBytes) || uncompressedBytes < 0 ||
            !(chunk.contentMetaList instanceof Uint32Array)
        ) {
            throw new TypeError('Invalid precompressed term content descriptor for fallback');
        }
        const blockCount = blockUncompressedLengths.length;
        const uniqueCount = uniqueLengths.length;
        /**
         * Decompresses every precompressed Zstd block in order while verifying batch
         * boundaries, per-block lengths, and total decoded byte counts.
         * @param {(blockIndex: number, decoded: Uint8Array, expectedLength: number, decodedOffset: number) => void} onBlock
         * @throws {RangeError} If any batch or block is invalid or has a length mismatch.
         */
        const forEachDecodedPrecompressedBlock = (onBlock) => {
            let blockIndex = 0;
            let totalDecodedBytes = 0;
            for (let batchIndex = 0; batchIndex < blockBatches.length; ++batchIndex) {
                const batch = blockBatches[batchIndex];
                const countInBatch = blockBatchCounts[batchIndex];
                if (!(batch instanceof Uint8Array) || blockIndex + countInBatch > blockCount) {
                    throw new RangeError('Precompressed term content fallback batch is invalid');
                }
                let readOffset = 0;
                for (let local = 0; local < countInBatch; ++local) {
                    const compressedLength = blockCompressedLengths[blockIndex];
                    const expectedLength = blockUncompressedLengths[blockIndex];
                    if (readOffset + compressedLength > batch.byteLength) {
                        throw new RangeError(`Precompressed term content fallback block ${blockIndex} is out of bounds`);
                    }
                    const decoded = decompressEnvelopedTermContentZstd(
                        batch.subarray(readOffset, readOffset + compressedLength),
                        null,
                        {maxOutputSize: expectedLength},
                    );
                    if (decoded.byteLength !== expectedLength || (!isColumnar && totalDecodedBytes + expectedLength > uncompressedBytes)) {
                        throw new RangeError(`Precompressed term content fallback block ${blockIndex} length mismatch`);
                    }
                    onBlock(blockIndex, decoded, expectedLength, totalDecodedBytes);
                    totalDecodedBytes += expectedLength;
                    readOffset += compressedLength;
                    ++blockIndex;
                }
                if (readOffset !== batch.byteLength) {
                    throw new RangeError('Precompressed term content fallback batch has trailing bytes');
                }
            }
            if (blockIndex !== blockCount || totalDecodedBytes !== uncompressedBytes) {
                throw new RangeError('Precompressed term content fallback total byte mismatch');
            }
        };
        /** @type {Uint8Array} */
        let buffer;
        /** @type {Uint32Array} */
        let reconstructedOffsets;
        /** @type {Uint32Array} */
        let reconstructedLengths;
        if (isColumnar) {
            /** @type {Uint8Array[]} */
            const decodedBlocks = new Array(blockCount);
            forEachDecodedPrecompressedBlock((blockIndex, decoded) => {
                decodedBlocks[blockIndex] = decoded;
            });
            const unpacked = unpackColumnarContentBlocksToEntries(decodedBlocks, blockStartIndexes, uniqueCount);
            buffer = unpacked.buffer;
            reconstructedOffsets = unpacked.offsets;
            reconstructedLengths = unpacked.lengths;
        } else {
            buffer = new Uint8Array(uncompressedBytes);
            forEachDecodedPrecompressedBlock((_blockIndex, decoded, _expectedLength, decodedOffset) => {
                buffer.set(decoded, decodedOffset);
            });
            reconstructedOffsets = new Uint32Array(uniqueCount);
            reconstructedLengths = uniqueLengths;
            let cursor = 0;
            for (let u = 0; u < uniqueCount; ++u) {
                reconstructedOffsets[u] = cursor;
                cursor += uniqueLengths[u];
            }
            if (cursor !== uncompressedBytes) {
                throw new RangeError('Precompressed term content fallback unique length sum mismatch');
            }
        }
        let meta;
        if (
            chunk.contentMetaByUniqueIndex === true &&
            chunk.contentMetaList.length === 0 &&
            precompressed.uniqueHash1s instanceof Uint32Array &&
            precompressed.uniqueHash2s instanceof Uint32Array &&
            precompressed.uniqueHash1s.length === uniqueCount &&
            precompressed.uniqueHash2s.length === uniqueCount
        ) {
            meta = new Uint32Array(uniqueCount * 4);
            const uniqueHash1s = precompressed.uniqueHash1s;
            const uniqueHash2s = precompressed.uniqueHash2s;
            for (let u = 0, m = 0; u < uniqueCount; ++u, m += 4) {
                meta[m] = reconstructedOffsets[u];
                meta[m + 1] = reconstructedLengths[u];
                meta[m + 2] = uniqueHash1s[u];
                meta[m + 3] = uniqueHash2s[u];
            }
        } else {
            meta = new Uint32Array(chunk.contentMetaList);
            if (chunk.contentMetaByUniqueIndex === true) {
                if (meta.length !== uniqueCount * 4) {
                    throw new RangeError('Precompressed term content fallback unique metadata length mismatch');
                }
                for (let u = 0; u < uniqueCount; ++u) {
                    if (meta[u * 4 + 1] !== reconstructedLengths[u]) {
                        throw new RangeError(`Precompressed term content fallback length mismatch at unique index ${u}`);
                    }
                    meta[u * 4] = reconstructedOffsets[u];
                }
            } else {
                const uniqueIndexList = chunk.contentUniqueIndexList;
                if (!(uniqueIndexList instanceof Uint32Array) || uniqueIndexList.length !== chunk.rowCount || meta.length < chunk.rowCount * 4) {
                    throw new RangeError('Precompressed term content fallback row metadata length mismatch');
                }
                for (let rowIndex = 0; rowIndex < chunk.rowCount; ++rowIndex) {
                    const u = uniqueIndexList[rowIndex];
                    if (u >= uniqueCount || meta[rowIndex * 4 + 1] !== reconstructedLengths[u]) {
                        throw new RangeError(`Precompressed term content fallback length mismatch at row ${rowIndex}`);
                    }
                    meta[rowIndex * 4] = reconstructedOffsets[u];
                }
            }
        }
        chunk.contentBytesBuffer = buffer;
        chunk.contentBytesBaseOffset = 0;
        chunk.contentMetaList = meta;
        delete chunk.precompressedTermContent;
        return {buffer, offsets: reconstructedOffsets, lengths: reconstructedLengths};
    }

    /**
     * Restricts admission to one complete raw-token content group.
     * Split, already-resolved and other-codec plans retain global dedup.
     * The existing resolver still validates content spans before persistence.
     * @param {ArtifactTermRecordChunk} chunk
     * @returns {boolean}
     */
    _canUseGroupLocalContentDedup(chunk) {
        if (
            !this._experimentalGroupLocalContentDedup ||
            this._termEntryContentMetaHashPairCount !== 0 || this._termEntryContentMetaHashPairPendingCount !== 0 ||
            !this._bulkImportTransactionOpen ||
            this._termContentStorageMode !== TERM_CONTENT_STORAGE_MODE_RAW_BYTES ||
            chunk.useResolvedContentReferences !== true ||
            chunk.uniformContentDictName !== RAW_TERM_CONTENT_TOKEN_DICT_NAME ||
            chunk.contentDictNameList !== null ||
            chunk.contentRowStart !== 0 ||
            !Number.isSafeInteger(chunk.rowCount) || chunk.rowCount <= 0 || chunk.rowCount > 262144 ||
            !(chunk.contentBytesBuffer instanceof Uint8Array) ||
            !(chunk.contentMetaList instanceof Uint32Array) ||
            !(chunk.contentMetaList.buffer instanceof ArrayBuffer) || chunk.contentMetaList.buffer.resizable === true ||
            !(chunk.contentUniqueIndexList instanceof Uint32Array) ||
            !(chunk.contentUniqueIndexList.buffer instanceof ArrayBuffer) || chunk.contentUniqueIndexList.buffer.resizable === true ||
            chunk.contentUniqueIndexList.length !== chunk.rowCount
        ) {
            return false;
        }
        const plan = chunk.contentDedupPlan;
        if (
            typeof plan !== 'object' || plan === null ||
            plan.sourceRowCount !== chunk.rowCount ||
            !Number.isSafeInteger(plan.uniqueCount) || plan.uniqueCount <= 0 || plan.uniqueCount > chunk.rowCount ||
            !(plan.uniqueRowIndexes instanceof Uint32Array) ||
            !(plan.uniqueRowIndexes.buffer instanceof ArrayBuffer) || plan.uniqueRowIndexes.buffer.resizable === true ||
            plan.uniqueRowIndexes.length !== plan.uniqueCount ||
            !(plan.resolvedFlags instanceof Uint8Array) ||
            !(plan.resolvedOffsets instanceof Float64Array) ||
            !(plan.resolvedLengths instanceof Uint32Array) ||
            !(plan.resolvedFlags.buffer instanceof ArrayBuffer) || plan.resolvedFlags.buffer.resizable === true ||
            !(plan.resolvedOffsets.buffer instanceof ArrayBuffer) || plan.resolvedOffsets.buffer.resizable === true ||
            !(plan.resolvedLengths.buffer instanceof ArrayBuffer) || plan.resolvedLengths.buffer.resizable === true ||
            !((plan.pendingEpochs === null && plan.pendingIndexes === null) || (
                plan.pendingEpochs instanceof Uint32Array && plan.pendingIndexes instanceof Uint32Array
            )) ||
            plan.resolvedDictNames !== null || typeof plan.resolvedUniformDictName !== 'undefined' ||
            (plan.resolutionDeferred !== true && (
                plan.resolvedFlags.length !== plan.uniqueCount ||
                plan.resolvedOffsets.length !== plan.uniqueCount ||
                plan.resolvedLengths.length !== plan.uniqueCount
            ))
        ) {
            return false;
        }
        const bFlags = plan.resolvedFlags.buffer;
        const bOffsets = plan.resolvedOffsets.buffer;
        const bLengths = plan.resolvedLengths.buffer;
        if (bFlags === bOffsets || bFlags === bLengths || bOffsets === bLengths) { return false; }
        const inBytes = chunk.contentBytesBuffer.buffer;
        const inMeta = chunk.contentMetaList.buffer;
        const inUnique = chunk.contentUniqueIndexList.buffer;
        const inRows = plan.uniqueRowIndexes.buffer;
        if (
            bFlags === inBytes || bFlags === inMeta || bFlags === inUnique || bFlags === inRows ||
            bOffsets === inBytes || bOffsets === inMeta || bOffsets === inUnique || bOffsets === inRows ||
            bLengths === inBytes || bLengths === inMeta || bLengths === inUnique || bLengths === inRows
        ) {
            return false;
        }
        const s0 = plan.pendingEpochs;
        const s1 = plan.pendingIndexes;
        const s2 = plan.pendingSpanOffsetsScratch;
        const s3 = plan.pendingSpanLengthsScratch;
        if (
            (s0 !== null && typeof s0 !== 'undefined') ||
            (s1 !== null && typeof s1 !== 'undefined') ||
            (s2 !== null && typeof s2 !== 'undefined') ||
            (s3 !== null && typeof s3 !== 'undefined')
        ) {
            const outputBuffers = [bFlags, bOffsets, bLengths];
            for (const scratch of [s0, s1, s2, s3]) {
                if (scratch === null || typeof scratch === 'undefined') { continue; }
                if (!(scratch instanceof Uint32Array) || !(scratch.buffer instanceof ArrayBuffer) || scratch.buffer.resizable === true) {
                    return false;
                }
                const sb = scratch.buffer;
                if (sb === inBytes || sb === inMeta || sb === inUnique || sb === inRows || outputBuffers.includes(sb)) {
                    return false;
                }
                outputBuffers.push(sb);
            }
        }
        const resolvedFlags = plan.resolvedFlags;
        const resolvedFlagsLength = resolvedFlags.length;
        let flagIndex = 0;
        if ((resolvedFlags.byteOffset & 3) === 0 && resolvedFlagsLength >= 4) {
            const flagWordCount = resolvedFlagsLength >>> 2;
            const flagWords = new Uint32Array(resolvedFlags.buffer, resolvedFlags.byteOffset, flagWordCount);
            for (let i = 0; i < flagWordCount; ++i) {
                if (flagWords[i] !== 0) { return false; }
            }
            flagIndex = flagWordCount << 2;
        }
        for (; flagIndex < resolvedFlagsLength; ++flagIndex) {
            if (resolvedFlags[flagIndex] !== 0) { return false; }
        }
        if (isTrustedWorkerContentDedupPlan(chunk)) { return true; }
        const uniqueIndexList = chunk.contentUniqueIndexList;
        const uniqueRowIndexes = plan.uniqueRowIndexes;
        const rowCount = chunk.rowCount;
        const uniqueCount = plan.uniqueCount;
        let nextUniqueIndex = 0;
        for (let rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
            const uniqueIndex = uniqueIndexList[rowIndex];
            if (uniqueIndex < nextUniqueIndex) { continue; }
            if (uniqueIndex !== nextUniqueIndex || uniqueIndex >= uniqueCount || uniqueRowIndexes[uniqueIndex] !== rowIndex) {
                return false;
            }
            ++nextUniqueIndex;
        }
        return nextUniqueIndex === uniqueCount;
    }

    /**
     * @param {ArtifactTermRecordChunk} chunk
     * @returns {Promise<void>}
     */
    async _bulkAddArtifactTermsChunkWithContentDedup(chunk) {
        await this._withGroupLocalContentDedupOwner(async () => {
            await this._bulkAddArtifactTermsChunkWithContentDedupOwned(chunk);
        });
    }

    /** @param {ArtifactTermRecordChunk} chunk @returns {Promise<void>} */
    async _bulkAddArtifactTermsChunkWithContentDedupOwned(chunk) {
        const useLocalTransaction = !this._bulkImportTransactionOpen;
        const count = chunk.rowCount;
        if (count <= 0) {
            this._lastBulkAddTermsMetrics = createTermImportMetrics();
            return;
        }
        const hasContentSlab = chunk.contentBytesBuffer instanceof Uint8Array && chunk.contentMetaList instanceof Uint32Array;
        if (
            hasContentSlab ?
                (chunk.contentMetaByUniqueIndex !== true && chunk.contentMetaList.length < count * 4) :
                (chunk.contentHash1List.length < count || chunk.contentHash2List.length < count)
        ) {
            throw new Error('Artifact chunk content hash arrays are smaller than row count');
        }
        const perGroupContentOnly = this._selectSparseTermContentGroup(chunk);
        const importMetrics = createTermImportMetrics();
        /** @type {{indexes: Int32Array, active: boolean, collisionEntries?: Array<{key: string, meta: {id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number}}>}|null} */
        let stagedContentMetadata = null;
        /** @type {{plan: ArtifactTermContentDedupPlan, start: number|null, indexes: number[]|Uint32Array, count: number, previousResolvedDictNames: string[]|null, previousResolvedUniformDictName: string|undefined}|null} */
        let dedupPlanRollbackState = null;
        /** @type {UnindexedTermContentGroup|null} */
        let unindexedGroup = null;
        let groupLocalReservation = null;
        let groupLocalPersistence = null;

        if (useLocalTransaction) {
            await this._beginImmediateTransaction(this._requireDb());
        }
        try {
            const tContentAppendStart = safePerformance.now();
            let policy = this._groupLocalContentDedupPolicy;
            let groupLocalContentDedup = (
                // The current sparse-import policy owns its own sample,
                // Bloom threshold and fallback journal. Keep the two
                // mechanisms disjoint so neither can publish stale hints.
                this._sparseTermContentSample === null &&
                !perGroupContentOnly &&
                (policy === null || !policy.getDiagnostics().global) &&
                this._termEntryContentMetaHashPairCount === 0 &&
                (this._groupLocalContentDedupDictionary === null || this._groupLocalContentDedupDictionary === chunk.dictionary) &&
                this._canUseGroupLocalContentDedup(chunk)
            );
            /** @type {Awaited<ReturnType<DictionaryDatabase['_resolveArtifactTermContentDedup']>>} */
            let dedup;
            if (groupLocalContentDedup) {
                if (policy === null) {
                    const columnarPrecompressed = chunk.precompressedTermContent?.columnarBlocks === true;
                    let policyLimits;
                    const bloomBits = columnarPrecompressed ?
                        (1 << 22) :
                        ((this._rawTermBankSourceBytes ?? 0) < 600 * 1024 * 1024 ? (1 << 23) : (1 << 25));
                    if (this._relaxGroupLocalContentDedup) {
                        policyLimits = {bloomBits, duplicateMaxBytes: 32 * 1024 * 1024, duplicateRatioDenominator: 2};
                    } else if (columnarPrecompressed) {
                        policyLimits = {bloomBits, duplicateMaxBytes: 16 * 1024 * 1024, duplicateRatioDenominator: 3};
                    } else {
                        policyLimits = {bloomBits};
                    }
                    policy = new GroupLocalContentDedupPolicy(policyLimits);
                    this._groupLocalContentDedupPolicy = policy;
                    this._groupLocalContentDedupDictionary = chunk.dictionary;
                }
                dedup = await this._resolveArtifactTermContentDedup(chunk, false, false, true);
                const tGroupLocalPrepareStart = safePerformance.now();
                const precompressed = chunk.precompressedTermContent;
                const precompressedRawLengths = (
                    typeof precompressed === 'object' &&
                    precompressed !== null &&
                    precompressed.uniqueRawLengths instanceof Uint32Array &&
                    precompressed.uniqueRawLengths.length === precompressed.uniqueLengths.length
                ) ?
                    precompressed.uniqueRawLengths :
                    null;
                const token = (
                    typeof precompressed === 'object' &&
                    precompressed !== null &&
                    precompressed.uniqueHash1s instanceof Uint32Array &&
                    precompressed.uniqueHash2s instanceof Uint32Array &&
                    precompressed.uniqueLengths === dedup.pendingContentSpans.lengths &&
                    precompressed.uniqueHash1s.length === precompressed.uniqueLengths.length &&
                    precompressed.uniqueHash2s.length === precompressed.uniqueLengths.length
                ) ?
                    policy.preparePrepacked(
                        precompressed.uniqueHash1s,
                        precompressed.uniqueHash2s,
                        precompressed.uniqueLengths,
                        precompressedRawLengths,
                    ) :
                    policy.prepare(
                        chunk.contentMetaList,
                        dedup.contentDedupPlan.uniqueRowIndexes,
                        dedup.pendingContentSpans.lengths,
                        chunk.contentMetaByUniqueIndex === true,
                    );
                importMetrics.dedupGroupLocalPrepareMs += safePerformance.now() - tGroupLocalPrepareStart;
                if (token !== null) {
                    groupLocalReservation = {policy, token};
                } else {
                    groupLocalContentDedup = false;
                }
            }
            if (this._pendingEarlyTermContentError !== null) {
                await this._drainPendingEarlyTermContentCompletions({throwOnError: true, importMetrics});
            }
            if (!groupLocalContentDedup) {
                if (this._pendingEarlyTermContentCompletions.some((entry) => entry.groupLocal)) {
                    await this._drainPendingEarlyTermContentCompletions({throwOnError: true, importMetrics});
                }
                const hasGroupLocalJournal = (this._groupLocalContentDedupPolicy?.getDiagnostics().journalEntries ?? 0) > 0;
                if (hasGroupLocalJournal && chunk.contentDedupPlan !== null && typeof chunk.contentDedupPlan === 'object') {
                    // A dry local resolve may have cached false before this
                    // journal became visible to global dedup. Invalidate before
                    // a failing seed can be completed by a different owner.
                    // An empty global policy leaves source-plan caching intact.
                    chunk.contentDedupPlan.persistedLookupRequired = null;
                }
                if (this._sparseTermContentSample === null && this._fallbackGroupLocalContentDedup()) {
                    ++importMetrics.dedupGroupLocalFallbackCount;
                }
                if (typeof chunk.precompressedTermContent === 'object' && chunk.precompressedTermContent !== null) {
                    this._materializePrecompressedTermContent(chunk);
                }
                if (
                    chunk.contentDedupPlan !== null &&
                    typeof chunk.contentDedupPlan === 'object' &&
                    chunk.contentDedupPlan.resolutionDeferred !== true &&
                    typeof chunk.contentDedupPlan.uniqueCount === 'number' &&
                    chunk.contentDedupPlan.resolvedOffsets.length < chunk.contentDedupPlan.uniqueCount
                ) {
                    chunk.contentDedupPlan.resolvedOffsets = new Float64Array(chunk.contentDedupPlan.uniqueCount);
                }
                dedup = await this._resolveArtifactTermContentDedup(chunk, !perGroupContentOnly, perGroupContentOnly);
            }
            if (groupLocalContentDedup) {
                ++importMetrics.dedupGroupLocalChunkCount;
                importMetrics.dedupGroupLocalUniqueCount += dedup.pendingContentCount;
            }
            const {
                contentOffsets,
                contentLengths,
                pendingContentBytes,
                pendingContentHash1s,
                pendingContentHash2s,
                pendingContentDictNames,
                pendingRowToUniqueIndex,
                pendingContentCount,
                uniformContentDictName,
                pendingHitCount,
                persistedHitCount,
                exactFallbackCount,
                recentSourceHitCount = 0,
                dedupCapacityMs = 0,
                dedupCanonicalScanMs = 0,
                dedupExactCompareMs = 0,
                contentDedupPlan,
                pendingPlanUniqueIndexes,
                pendingPlanUniqueStart,
                stagedContentMetadata: resolvedStagedContentMetadata,
            } = dedup;
            let {pendingContentSpans} = dedup;
            const useResolvedContentReferences = (
                chunk.useResolvedContentReferences === true &&
                contentDedupPlan !== null &&
                chunk.contentUniqueIndexList instanceof Uint32Array
            );
            stagedContentMetadata = resolvedStagedContentMetadata ?? null;
            let {resolvedContentDictNames} = dedup;
            Object.assign(importMetrics, dedup.nativeScanMetrics ?? {});
            importMetrics.dedupPendingHitCount += pendingHitCount;
            importMetrics.dedupPersistedHitCount += persistedHitCount;
            importMetrics.dedupUniqueCount += pendingContentCount;
            importMetrics.dedupExactFallbackCount += exactFallbackCount;
            importMetrics.dedupRecentSourceHitCount += recentSourceHitCount;
            importMetrics.dedupCapacityMs += dedupCapacityMs;
            importMetrics.dedupCanonicalScanMs += dedupCanonicalScanMs;
            importMetrics.dedupExactCompareMs += dedupExactCompareMs;
            importMetrics.dedupScanMs += safePerformance.now() - tContentAppendStart;
            if (contentDedupPlan !== null && pendingContentCount > 0) {
                dedupPlanRollbackState = {
                    plan: contentDedupPlan,
                    start: pendingPlanUniqueStart,
                    indexes: pendingPlanUniqueIndexes,
                    count: pendingPlanUniqueStart === null ?
                        pendingPlanUniqueIndexes.length :
                        pendingContentCount,
                    previousResolvedDictNames: contentDedupPlan.resolvedDictNames,
                    previousResolvedUniformDictName: contentDedupPlan.resolvedUniformDictName,
                };
            }
            const tContentStoreStart = safePerformance.now();
            let preparedLookupIndexes = null;
            /** @type {import('./term-record-packed-fields.js').PrecompressedPackedRecordFields|null} */
            let precompressedRecordFields = null;
            /** @type {Map<string, import('./term-record-packed-fields.js').PrecompressedPackedRecordFields>|null} */
            let precompressedRecordFieldsBySegment = null;
            let recordAppended = false;
            let adoptedPrecompressedPlan = false;
            /** @type {Awaited<ReturnType<import('./term-content-block-store.js').TermContentBlockImportSession['appendPrecompressedBlocks']>>} */
            let precompressedBlockStorage = null;
            if (pendingContentCount > 0) {
                if (typeof chunk.precompressedTermContent === 'object' && chunk.precompressedTermContent !== null) {
                    if (
                        groupLocalContentDedup &&
                        this._termContentZstdInitialized &&
                        this._termContentBlockImportSession !== null
                    ) {
                        if (this._pendingEarlyTermContentCompletions.length > 0) {
                            await this._drainPendingEarlyTermContentCompletions({throwOnError: true, importMetrics});
                        }
                        precompressedBlockStorage = await this._termContentBlockImportSession.appendPrecompressedBlocks(
                            chunk.dictionary,
                            chunk.precompressedTermContent,
                        );
                        if (precompressedBlockStorage !== null && precompressedBlockStorage.packedReferencesUsed) {
                            const expectedInline = Boolean(precompressedBlockStorage.inlineBlockOffsetsUsed);
                            if (
                                typeof chunk.precompressedTermContent.recordFields === 'object' &&
                                chunk.precompressedTermContent.recordFields !== null &&
                                Boolean(chunk.precompressedTermContent.recordFields.inlineBlockOffsets) === expectedInline
                            ) {
                                precompressedRecordFields = chunk.precompressedTermContent.recordFields;
                            }
                            if (chunk.precompressedTermContent.recordFieldsBySegment instanceof Map) {
                                let allInlineMatch = true;
                                for (const rf of chunk.precompressedTermContent.recordFieldsBySegment.values()) {
                                    if (Boolean(rf.inlineBlockOffsets) !== expectedInline) {
                                        allInlineMatch = false;
                                        break;
                                    }
                                }
                                if (allInlineMatch && chunk.precompressedTermContent.recordFieldsBySegment.size > 0) {
                                    precompressedRecordFieldsBySegment = chunk.precompressedTermContent.recordFieldsBySegment;
                                }
                            }
                        }
                    }
                    if (precompressedBlockStorage === null) {
                        const materialized = this._materializePrecompressedTermContent(chunk);
                        pendingContentSpans = {
                            buffer: materialized.buffer,
                            offsets: materialized.offsets,
                            lengths: materialized.lengths,
                        };
                    }
                }
                const earlyContentPersistence = precompressedBlockStorage !== null || useLocalTransaction ?
                    null :
                    this._tryBeginPersistArtifactTermContent(
                        chunk.dictionary,
                        pendingContentSpans,
                        uniformContentDictName,
                        pendingContentDictNames,
                    );
                if (earlyContentPersistence?.initialSelection === true) {
                    importMetrics.contentInitialReservationCount += 1;
                }
                if (precompressedBlockStorage === null && earlyContentPersistence === null && this._pendingEarlyTermContentCompletions.length > 0) {
                    await this._drainPendingEarlyTermContentCompletions({throwOnError: true, importMetrics});
                }
                const pendingContentPersistence = precompressedBlockStorage === null && earlyContentPersistence === null ?
                    this._persistArtifactTermContent(
                        chunk.dictionary,
                        pendingContentBytes,
                        pendingContentDictNames,
                        uniformContentDictName,
                        pendingContentSpans,
                    ) :
                    null;
                /** @type {Promise<void>|null} */
                let pendingRecordAppend = null;
                /** @type {(() => void)|null} */
                let unregisterInFlightContentSources = null;
                let borrowedContentReleased = false;
                let earlyContentOwnershipTransferred = false;
                const releaseInFlightContentSources = () => {
                    unregisterInFlightContentSources?.();
                    unregisterInFlightContentSources = null;
                    if (!borrowedContentReleased) {
                        borrowedContentReleased = true;
                        chunk.releaseBorrowedContent?.();
                    }
                };
                try {
                    if (!perGroupContentOnly && !groupLocalContentDedup && stagedContentMetadata === null) {
                        const tContentMetadataPrepareStart = safePerformance.now();
                        this._ensureTermEntryContentMetaHashPairCapacity(
                            this._getArtifactTermContentMetaCapacityHint(chunk, pendingContentCount),
                        );
                        stagedContentMetadata = this._stageArtifactTermContentMetadata(
                            pendingContentHash1s,
                            pendingContentHash2s,
                            pendingContentBytes,
                            pendingContentSpans,
                        );
                        const contentMetadataStageMs = safePerformance.now() - tContentMetadataPrepareStart;
                        importMetrics.contentMetadataStageMs += contentMetadataStageMs;
                        importMetrics.contentMetadataMs += contentMetadataStageMs;
                    }
                    const workerPreparedLookupIndexes = chunk.preparedLookupIndexes;
                    if (
                        hasCompletePreparedTermLookupIndexes(workerPreparedLookupIndexes, count)
                    ) {
                        preparedLookupIndexes = workerPreparedLookupIndexes;
                        importMetrics.termLookupIndexEncodeMs += Math.max(0, chunk.preparedLookupIndexEncodeMs ?? 0);
                    } else {
                        const preparedLookupResult = typeof this._termRecordStore.prepareArtifactChunkLookupIndexes === 'function' ?
                            this._termRecordStore.prepareArtifactChunkLookupIndexes(chunk) :
                            null;
                        if (preparedLookupResult !== null) {
                            preparedLookupIndexes = preparedLookupResult.indexes;
                            importMetrics.termLookupIndexEncodeMs += preparedLookupResult.encodeMs;
                        }
                    }
                    /** @type {{pendingOffsets: number[]|Float64Array, pendingLengths: number[]|Uint32Array, pendingResolvedDictNames: string|string[], blockProfile?: {packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null} & Partial<Record<symbol, boolean>>} */
                    const persistenceResult = precompressedBlockStorage !== null ?
                        {
                            pendingOffsets: precompressedBlockStorage.contentOffsets,
                            pendingLengths: precompressedBlockStorage.contentLengths,
                            pendingResolvedDictNames: precompressedBlockStorage.contentDictName,
                            [VALIDATED_TERM_CONTENT_METADATA]: true,
                            blockProfile: {
                                packMs: precompressedBlockStorage.packMs,
                                compressMs: precompressedBlockStorage.compressMs,
                                envelopeMs: precompressedBlockStorage.envelopeMs,
                                referenceMs: precompressedBlockStorage.referenceMs,
                                opfsAppendMs: precompressedBlockStorage.opfsAppendMs,
                            },
                        } :
                        (earlyContentPersistence === null ?
                            await pendingContentPersistence :
                            await earlyContentPersistence.storage);
                    const {
                        pendingOffsets,
                        pendingLengths,
                        pendingResolvedDictNames,
                    } = persistenceResult;
                    if (groupLocalContentDedup && (
                        pendingOffsets.length !== pendingContentCount ||
                        pendingLengths.length !== pendingContentCount ||
                        (Array.isArray(pendingResolvedDictNames) && pendingResolvedDictNames.length !== pendingContentCount)
                    )) {
                        throw new RangeError('Group-local term content persistence metadata count is invalid');
                    }
                    if (groupLocalContentDedup) {
                        groupLocalPersistence = {
                            pendingOffsets,
                            pendingLengths,
                            pendingResolvedDictNames,
                            ownedValidatedOffsets: precompressedBlockStorage !== null && pendingOffsets instanceof Float64Array,
                        };
                    }
                    if (earlyContentPersistence === null) {
                        this._addTermContentBlockProfile(importMetrics, persistenceResult.blockProfile ?? null);
                        importMetrics.contentStoreMs += safePerformance.now() - tContentStoreStart;
                    }
                    const tContentMetadataStart = safePerformance.now();
                    const adoptedPrecompressedOffsets = (
                        contentDedupPlan !== null &&
                        precompressedBlockStorage !== null &&
                        pendingPlanUniqueStart === 0 &&
                        typeof pendingResolvedDictNames === 'string' &&
                        !Array.isArray(contentDedupPlan.resolvedDictNames) &&
                        (typeof contentDedupPlan.resolvedUniformDictName !== 'string' || contentDedupPlan.resolvedUniformDictName === pendingResolvedDictNames) &&
                        pendingOffsets instanceof Float64Array &&
                        pendingLengths instanceof Uint32Array &&
                        pendingOffsets === precompressedBlockStorage.contentOffsets &&
                        pendingLengths === precompressedBlockStorage.contentLengths &&
                        (contentDedupPlan.resolvedOffsets.length === 0 || pendingOffsets.length === contentDedupPlan.resolvedOffsets.length) &&
                        pendingLengths.length === contentDedupPlan.resolvedLengths.length &&
                        contentDedupPlan.resolvedFlags.length === pendingOffsets.length
                    );
                    if (adoptedPrecompressedOffsets) {
                        adoptedPrecompressedPlan = true;
                        contentDedupPlan.resolvedOffsets = pendingOffsets;
                        // Rollback clears plan slots. Leave the worker's source
                        // length column intact for retries of the same chunk.
                        contentDedupPlan.resolvedLengths.set(pendingLengths);
                        contentDedupPlan.resolvedUniformDictName = pendingResolvedDictNames;
                        contentDedupPlan.resolvedFlags.fill(1);
                    } else if (contentDedupPlan !== null) {
                        /* eslint-disable @stylistic/semi */
                        this._publishResolvedArtifactTermContentPlan(
                            contentDedupPlan,
                            pendingPlanUniqueStart,
                            pendingPlanUniqueIndexes,
                            pendingOffsets,
                            pendingLengths,
                            pendingResolvedDictNames,
                        )
                        /* eslint-enable @stylistic/semi */
                    }
                    if (earlyContentPersistence !== null && !groupLocalContentDedup) {
                        unregisterInFlightContentSources = this._registerInFlightTermContentSources(
                            pendingOffsets,
                            pendingLengths,
                            pendingResolvedDictNames,
                            pendingContentBytes,
                            pendingContentSpans,
                            persistenceResult[IN_FLIGHT_TERM_CONTENT_SOURCE_WITNESS] ?? null,
                        );
                    }
                    resolvedContentDictNames = this._publishArtifactTermContentMetadata({
                        count,
                        contentOffsets,
                        contentLengths,
                        resolvedContentDictNames,
                        pendingRowToUniqueIndex,
                        pendingContentBytes,
                        pendingContentHash1s,
                        pendingContentHash2s,
                        pendingOffsets,
                        pendingLengths,
                        pendingResolvedDictNames,
                        pendingContentSpans,
                        contentDedupPlan,
                        contentUniqueIndexList: chunk.contentUniqueIndexList,
                        stagedContentMetadata,
                        importMetrics,
                        metadataValidated: persistenceResult[VALIDATED_TERM_CONTENT_METADATA] === true,
                        useResolvedContentReferences,
                        publishGlobalMetadata: !perGroupContentOnly && !groupLocalContentDedup,
                    });
                    if (perGroupContentOnly) {
                        // These arrays are owned by the resolver and writer.
                        // Do not retain a view of the parser's content slab.
                        unindexedGroup = {
                            hash1s: pendingContentHash1s,
                            hash2s: pendingContentHash2s,
                            offsets: pendingOffsets,
                            lengths: pendingLengths,
                            codecs: pendingResolvedDictNames,
                        };
                    }
                    const contentMetadataPublishMs = safePerformance.now() - tContentMetadataStart;
                    importMetrics.contentMetadataPublishMs += contentMetadataPublishMs;
                    importMetrics.contentMetadataMs += contentMetadataPublishMs;
                    if (earlyContentPersistence !== null) {
                        const metadataPublishedAt = safePerformance.now();
                        let contentCompletedAt = metadataPublishedAt;
                        resolvedContentDictNames = this._compactUniformContentDictNames(resolvedContentDictNames);
                        /** @type {Float64Array|null} */
                        let aliasedEarlyOffsets = null;
                        let earlyCompletionDrained = false;
                        if (
                            this._termContentBlockImportSession !== null &&
                            typeof this._termContentBlockImportSession.needsInlineBlockOffsetAliasing === 'function'
                        ) {
                            const earlyTargetOffsets = (useResolvedContentReferences && contentDedupPlan !== null) ?
                                contentDedupPlan.resolvedOffsets :
                                contentOffsets;
                            const earlyTargetDictNames = (useResolvedContentReferences && contentDedupPlan !== null) ?
                                (contentDedupPlan.resolvedUniformDictName ?? contentDedupPlan.resolvedDictNames) :
                                resolvedContentDictNames;
                            const earlyActiveIndexes = (
                                useResolvedContentReferences &&
                                contentDedupPlan !== null &&
                                chunk.contentUniqueIndexList instanceof Uint32Array &&
                                contentDedupPlan.sourceRowCount > chunk.rowCount
                            ) ?
                                chunk.contentUniqueIndexList :
                                null;
                            const earlyIsBoundedInlineColumnar = (
                                precompressedBlockStorage !== null &&
                                precompressedBlockStorage.inlineBlockOffsetsUsed === true &&
                                precompressedBlockStorage.columnarBlocks === true &&
                                precompressedBlockStorage.blockCount <= 4095 &&
                                groupLocalContentDedup &&
                                earlyTargetOffsets === precompressedBlockStorage.contentOffsets
                            );
                            if (!earlyIsBoundedInlineColumnar && this._termContentBlockImportSession.needsInlineBlockOffsetAliasing(earlyTargetOffsets, earlyTargetDictNames, earlyActiveIndexes)) {
                                // Ensure all in-flight early block writes (including this chunk's)
                                // finish and register their 16-byte headers before aliasing.
                                if (this._pendingEarlyTermContentCompletions.length > 0) {
                                    await this._drainPendingEarlyTermContentCompletions({
                                        throwOnError: true,
                                        importMetrics,
                                        maxRemaining: 0,
                                    });
                                }
                                let blockProfile;
                                try {
                                    blockProfile = await earlyContentPersistence.completion;
                                    contentCompletedAt = safePerformance.now();
                                } finally {
                                    releaseInFlightContentSources();
                                }
                                earlyCompletionDrained = true;
                                earlyContentOwnershipTransferred = true;
                                this._addTermContentBlockProfile(importMetrics, blockProfile ?? null);
                                importMetrics.contentStoreMs += contentCompletedAt - tContentStoreStart;
                                importMetrics.contentAppendMs +=
                                    Math.max(metadataPublishedAt, contentCompletedAt) - tContentAppendStart;
                                const aliased = await this._termContentBlockImportSession.aliasInlineBlockOffsetsIfNeeded(
                                    earlyTargetOffsets,
                                    earlyTargetDictNames,
                                    earlyActiveIndexes,
                                );
                                if (aliased !== null) {
                                    aliasedEarlyOffsets = aliased.offsets;
                                    if (aliased.dictNames !== earlyTargetDictNames) {
                                        if (useResolvedContentReferences && contentDedupPlan !== null && chunk.contentUniqueIndexList instanceof Uint32Array) {
                                            const uniqueIndexListForRows = chunk.contentUniqueIndexList;
                                            const mappedDictNames = new Array(chunk.rowCount);
                                            for (let row = 0; row < chunk.rowCount; ++row) {
                                                mappedDictNames[row] = typeof aliased.dictNames === 'string' ?
                                                    aliased.dictNames :
                                                    aliased.dictNames[uniqueIndexListForRows[row]];
                                            }
                                            resolvedContentDictNames = this._compactUniformContentDictNames(mappedDictNames);
                                        } else {
                                            resolvedContentDictNames = this._compactUniformContentDictNames(aliased.dictNames);
                                        }
                                    }
                                }
                            }
                        }
                        const recordChunk = this._createResolvedArtifactTermRecordChunk(
                            chunk,
                            preparedLookupIndexes,
                            contentDedupPlan,
                            useResolvedContentReferences,
                            null,
                            aliasedEarlyOffsets,
                        );
                        pendingRecordAppend = this._appendResolvedArtifactTermRecords(
                            recordChunk,
                            (!useResolvedContentReferences && aliasedEarlyOffsets !== null) ? aliasedEarlyOffsets : contentOffsets,
                            contentLengths,
                            resolvedContentDictNames,
                            importMetrics,
                        );
                        if (earlyCompletionDrained) {
                            await pendingRecordAppend;
                            recordAppended = true;
                        } else {
                            const canPipelineEarlyContent = (
                                !useLocalTransaction &&
                                this._bulkImportState === BULK_IMPORT_STATE_ACTIVE &&
                                !earlyContentPersistence.initialSelection &&
                                pendingContentSpans !== null &&
                                pendingContentSpans.buffer.byteLength <= 32 * 1024 * 1024
                            );
                            if (canPipelineEarlyContent) {
                                const chunkBytes = pendingContentSpans.buffer.byteLength;
                                /** @type {{promise: Promise<void>, bytes: number, groupLocal: boolean, settled: boolean, accounted: boolean, blockProfile: {packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null, contentStoreMs: number, contentAppendMs: number, error: Error|null}} */
                                const pendingEntry = {
                                    promise: Promise.resolve(),
                                    bytes: chunkBytes,
                                    groupLocal: groupLocalContentDedup,
                                    settled: false,
                                    accounted: false,
                                    blockProfile: null,
                                    contentStoreMs: 0,
                                    contentAppendMs: 0,
                                    error: null,
                                };
                                pendingEntry.promise = earlyContentPersistence.completion
                                    .then((blockProfile) => {
                                        const completedAt = safePerformance.now();
                                        pendingEntry.blockProfile = blockProfile;
                                        pendingEntry.contentStoreMs = completedAt - tContentStoreStart;
                                        pendingEntry.contentAppendMs = Math.max(metadataPublishedAt, completedAt) - tContentAppendStart;
                                    })
                                    .catch((error) => {
                                        const normalized = toError(error);
                                        pendingEntry.error = normalized;
                                        if (this._pendingEarlyTermContentError === null) {
                                            this._pendingEarlyTermContentError = normalized;
                                        }
                                    })
                                    .finally(() => {
                                        pendingEntry.settled = true;
                                        releaseInFlightContentSources();
                                    });
                                earlyContentOwnershipTransferred = true;
                                this._pendingEarlyTermContentCompletions.push(pendingEntry);
                                this._pendingEarlyTermContentBytes += chunkBytes;
                                await pendingRecordAppend;
                                const maxInFlightChunks = 2;
                                await this._drainPendingEarlyTermContentCompletions({
                                    throwOnError: true,
                                    importMetrics,
                                    maxRemaining: maxInFlightChunks,
                                    maxRemainingBytes: 40 * 1024 * 1024,
                                });
                                recordAppended = true;
                            } else {
                            // Prepare the record append before creating the derived
                            // promise so both operations can be joined immediately.
                                const measuredContentCompletion = earlyContentPersistence.completion
                                    .then((blockProfile) => {
                                        contentCompletedAt = safePerformance.now();
                                        return blockProfile;
                                    })
                                    .finally(releaseInFlightContentSources);
                                const concurrentResults = await Promise.allSettled([
                                    measuredContentCompletion,
                                    pendingRecordAppend,
                                ]);
                                const concurrentErrors = concurrentResults
                                    .filter((result) => result.status === 'rejected')
                                    .map((result) => toError(result.reason));
                                if (concurrentErrors.length === 1) {
                                    throw concurrentErrors[0];
                                }
                                if (concurrentErrors.length > 1) {
                                    throw new AggregateError(
                                        concurrentErrors,
                                        'Term content and record persistence both failed',
                                    );
                                }
                                this._addTermContentBlockProfile(
                                    importMetrics,
                                concurrentResults[0].status === 'fulfilled' ? concurrentResults[0].value : null,
                                );
                                importMetrics.contentStoreMs += contentCompletedAt - tContentStoreStart;
                                importMetrics.contentAppendMs +=
                                Math.max(metadataPublishedAt, contentCompletedAt) - tContentAppendStart;
                                recordAppended = true;
                            }
                        }
                    }
                } catch (error) {
                    const pendingOperations = [];
                    if (pendingContentPersistence !== null) {
                        pendingOperations.push(pendingContentPersistence);
                    }
                    if (earlyContentPersistence !== null && !earlyContentOwnershipTransferred) {
                        pendingOperations.push(earlyContentPersistence.completion);
                    }
                    if (pendingRecordAppend !== null) {
                        pendingOperations.push(pendingRecordAppend);
                    }
                    await Promise.allSettled(pendingOperations);
                    if (this._pendingEarlyTermContentCompletions.length > 0) {
                        await this._drainPendingEarlyTermContentCompletions({throwOnError: false});
                    }
                    throw error;
                } finally {
                    if (earlyContentPersistence !== null && !earlyContentOwnershipTransferred) {
                        releaseInFlightContentSources();
                    }
                }
            } else {
                importMetrics.contentStoreMs += safePerformance.now() - tContentStoreStart;
            }
            if (!recordAppended) {
                resolvedContentDictNames = this._compactUniformContentDictNames(resolvedContentDictNames);
                /** @type {Float64Array|null} */
                let aliasedOffsets = null;
                if (
                    this._termContentBlockImportSession !== null &&
                    typeof this._termContentBlockImportSession.needsInlineBlockOffsetAliasing === 'function'
                ) {
                    const targetOffsets = (useResolvedContentReferences && contentDedupPlan !== null) ?
                        contentDedupPlan.resolvedOffsets :
                        contentOffsets;
                    const targetDictNames = (useResolvedContentReferences && contentDedupPlan !== null) ?
                        (contentDedupPlan.resolvedUniformDictName ?? contentDedupPlan.resolvedDictNames) :
                        resolvedContentDictNames;
                    const activeIndexes = (
                        useResolvedContentReferences &&
                        contentDedupPlan !== null &&
                        chunk.contentUniqueIndexList instanceof Uint32Array &&
                        contentDedupPlan.sourceRowCount > chunk.rowCount
                    ) ?
                        chunk.contentUniqueIndexList :
                        null;
                    const isBoundedInlineColumnar = (
                        precompressedBlockStorage !== null &&
                        precompressedBlockStorage.inlineBlockOffsetsUsed === true &&
                        precompressedBlockStorage.columnarBlocks === true &&
                        precompressedBlockStorage.blockCount <= 4095 &&
                        groupLocalContentDedup &&
                        targetOffsets === precompressedBlockStorage.contentOffsets
                    );
                    if (!isBoundedInlineColumnar && this._termContentBlockImportSession.needsInlineBlockOffsetAliasing(targetOffsets, targetDictNames, activeIndexes)) {
                        if (this._pendingEarlyTermContentCompletions.length > 0) {
                            await this._drainPendingEarlyTermContentCompletions({
                                throwOnError: true,
                                importMetrics,
                                maxRemaining: 0,
                            });
                        }
                        const aliased = await this._termContentBlockImportSession.aliasInlineBlockOffsetsIfNeeded(
                            targetOffsets,
                            targetDictNames,
                            activeIndexes,
                        );
                        if (aliased !== null) {
                            aliasedOffsets = aliased.offsets;
                            if (aliased.dictNames !== targetDictNames) {
                                if (useResolvedContentReferences && contentDedupPlan !== null && chunk.contentUniqueIndexList instanceof Uint32Array) {
                                    const uniqueIndexListForRows = chunk.contentUniqueIndexList;
                                    const mappedDictNames = new Array(chunk.rowCount);
                                    for (let row = 0; row < chunk.rowCount; ++row) {
                                        mappedDictNames[row] = typeof aliased.dictNames === 'string' ?
                                            aliased.dictNames :
                                            aliased.dictNames[uniqueIndexListForRows[row]];
                                    }
                                    resolvedContentDictNames = this._compactUniformContentDictNames(mappedDictNames);
                                } else {
                                    resolvedContentDictNames = this._compactUniformContentDictNames(aliased.dictNames);
                                }
                            }
                            precompressedRecordFields = null;
                            precompressedRecordFieldsBySegment = null;
                        }
                    }
                }
                importMetrics.contentAppendMs += safePerformance.now() - tContentAppendStart;
                const boundedInlineColumnarForRecord = (
                    aliasedOffsets === null &&
                    precompressedBlockStorage !== null &&
                    precompressedBlockStorage.inlineBlockOffsetsUsed === true &&
                    precompressedBlockStorage.columnarBlocks === true &&
                    precompressedBlockStorage.blockCount <= 4095 &&
                    groupLocalContentDedup &&
                    useResolvedContentReferences &&
                    contentDedupPlan !== null &&
                    contentDedupPlan.resolvedOffsets === precompressedBlockStorage.contentOffsets &&
                    adoptedPrecompressedPlan &&
                    contentDedupPlan.resolvedLengths.length === precompressedBlockStorage.contentLengths.length
                );
                const recordChunk = this._createResolvedArtifactTermRecordChunk(
                    chunk,
                    preparedLookupIndexes,
                    contentDedupPlan,
                    useResolvedContentReferences,
                    precompressedRecordFields,
                    aliasedOffsets,
                    precompressedRecordFieldsBySegment,
                    boundedInlineColumnarForRecord,
                );
                await this._appendResolvedArtifactTermRecords(
                    recordChunk,
                    (!useResolvedContentReferences && aliasedOffsets !== null) ? aliasedOffsets : contentOffsets,
                    contentLengths,
                    resolvedContentDictNames,
                    importMetrics,
                );
            }
            if (useLocalTransaction) {
                this._requireDb().exec('COMMIT');
            }
            if (groupLocalReservation !== null) {
                const {policy: owner, token} = groupLocalReservation;
                if (this._groupLocalContentDedupPolicy !== owner || groupLocalPersistence === null) {
                    throw new Error('Group-local dedup import ownership changed before commit');
                }
                const tGroupLocalCommitStart = safePerformance.now();
                const {rawBytes, possibleDuplicateBytes} = owner.getPreparedMetrics(token);
                owner.commit(
                    token,
                    groupLocalPersistence.pendingOffsets,
                    groupLocalPersistence.pendingLengths,
                    groupLocalPersistence.pendingResolvedDictNames,
                    groupLocalPersistence.ownedValidatedOffsets === true ? {ownedValidatedOffsets: true} : void 0,
                );
                importMetrics.dedupGroupLocalCommitMs += safePerformance.now() - tGroupLocalCommitStart;
                importMetrics.dedupGroupLocalRawBytes += rawBytes;
                importMetrics.dedupGroupLocalPossibleDuplicateBytes += possibleDuplicateBytes;
            }
            stagedContentMetadata = null;
            dedupPlanRollbackState = null;
            if (unindexedGroup !== null) {
                this._sparseTermContentSample?.groups.push(unindexedGroup);
                ++importMetrics.dedupPerGroupCount;
            }
            this._recordSparseTermContentSample(persistedHitCount, pendingContentCount);
            this._lastBulkAddTermsMetrics = importMetrics;
        } catch (e) {
            if (groupLocalReservation !== null) { groupLocalReservation.policy.discardPrepared(groupLocalReservation.token); }
            this._rollbackStagedArtifactTermContentMetadata(stagedContentMetadata);
            this._rollbackArtifactTermContentDedupPlan(dedupPlanRollbackState);
            if (useLocalTransaction) {
                try { this._requireDb().exec('ROLLBACK'); } catch (_) { /* NOP */ }
            }
            throw e;
        }
    }

    /**
     * Samples ordinary exact matches at the start of the import. For later
     * groups, a Bloom filter charges all possible repeats (including hash
     * collisions) against a raw-byte limit. It never decides glossary identity.
     * @param {ArtifactTermRecordChunk} chunk
     * @returns {boolean}
     */
    _selectSparseTermContentGroup(chunk) {
        const sample = this._sparseTermContentSample;
        if (sample === null) { return false; }
        const meta = chunk.contentMetaList;
        const uniqueRows = chunk.contentDedupPlan?.uniqueRowIndexes;
        const perUnique = chunk.contentMetaByUniqueIndex === true;
        if (
            chunk.isCompleteCompressedSourceGroup !== true || chunk.useResolvedContentReferences !== true ||
            chunk.uniformContentDictName !== RAW_TERM_CONTENT_TOKEN_DICT_NAME || chunk.contentDictNameList !== null ||
            !(chunk.contentBytesBuffer instanceof Uint8Array) || !(chunk.contentUniqueIndexList instanceof Uint32Array) ||
            !(meta instanceof Uint32Array) || !(uniqueRows instanceof Uint32Array) ||
            meta.length !== (perUnique ? uniqueRows.length : chunk.rowCount) * 4
        ) {
            this._restoreSparseTermContentIndex();
            return false;
        }

        const skipIndex = sample.sampledGroups === SPARSE_TERM_CONTENT_SAMPLE_GROUPS;
        const filter = sample.filter;
        const mask = SPARSE_TERM_CONTENT_FILTER_BITS - 1;
        let possibleRepeatBytes = sample.possibleRepeatBytes;
        for (let i = 0; i < uniqueRows.length; ++i) {
            const offset = (perUnique ? i : uniqueRows[i]) * 4;
            const hash1 = meta[offset + 2];
            const hash2 = meta[offset + 3];
            const a = hash1 & mask;
            const b = hash2 & mask;
            const c = (Math.imul(hash1, 0x9e3779b1) ^ (hash2 >>> 10) ^ (hash2 << 22)) & mask;
            const bitA = 1 << (a & 31);
            const bitB = 1 << (b & 31);
            const bitC = 1 << (c & 31);
            if (skipIndex && (filter[a >>> 5] & bitA) && (filter[b >>> 5] & bitB) && (filter[c >>> 5] & bitC)) {
                possibleRepeatBytes += meta[offset + 1];
                if (possibleRepeatBytes > SPARSE_TERM_CONTENT_REPEAT_BYTE_LIMIT) {
                    this._restoreSparseTermContentIndex();
                    return false;
                }
            }
            filter[a >>> 5] |= bitA;
            filter[b >>> 5] |= bitB;
            filter[c >>> 5] |= bitC;
        }
        sample.possibleRepeatBytes = possibleRepeatBytes;
        return skipIndex;
    }

    /**
     * @param {number} hits
     * @param {number} misses
     * @returns {void}
     */
    _recordSparseTermContentSample(hits, misses) {
        const sample = this._sparseTermContentSample;
        if (sample === null || sample.sampledGroups >= SPARSE_TERM_CONTENT_SAMPLE_GROUPS) { return; }
        if (sample.sampledGroups > 0) {
            sample.sampledCandidates += hits + misses;
            sample.sampledHits += hits;
        }
        if (++sample.sampledGroups === SPARSE_TERM_CONTENT_SAMPLE_GROUPS && (
            sample.sampledCandidates < 10000 || sample.sampledHits * 50 > sample.sampledCandidates
        )) {
            this._restoreSparseTermContentIndex();
        } else if (sample.sampledGroups === SPARSE_TERM_CONTENT_SAMPLE_GROUPS) {
            this._termContentStore.setSparseImportFlushEnabled?.(true);
        }
    }

    /**
     * Restores stock exact matching if the archive changes shape or exceeds
     * the repeat budget. All restored candidates still require a byte match.
     * @returns {void}
     */
    _restoreSparseTermContentIndex() {
        const sample = this._sparseTermContentSample;
        if (sample === null) { return; }
        this._termContentStore.setSparseImportFlushEnabled?.(false);
        this._sparseTermContentSample = null;
        const {groups, stockCapacityHint = 0} = sample;
        if (groups.length === 0 && stockCapacityHint === 0) { return; }
        this._ensureTermEntryContentMetaHashPairCapacity(Math.max(
            stockCapacityHint,
            this._termEntryContentMetaHashPairCount + groups.reduce((count, group) => count + group.offsets.length, 0),
        ));
        for (const {hash1s, hash2s, offsets, lengths, codecs} of groups) {
            for (let i = 0; i < offsets.length; ++i) {
                const hash1 = hash1s[i];
                const hash2 = hash2s[i];
                const dictName = typeof codecs === 'string' ? codecs : codecs[i];
                const meta = {id: 0, offset: offsets[i], length: lengths[i], dictName};
                if (this._findTermEntryContentMetaHashPairIndex(hash1, hash2) < 0) {
                    this._setTermEntryContentMetaByHashPair(hash1, hash2, meta);
                    continue;
                }
                const key = `${hash1}:${hash2}`;
                let collisions = this._termEntryContentMetaCollisionsByHashPair.get(key);
                if (typeof collisions === 'undefined') {
                    collisions = [];
                    this._termEntryContentMetaCollisionsByHashPair.set(key, collisions);
                }
                collisions.push(meta);
            }
        }
    }

    /**
     * @param {number} tableSize
     * @returns {{hash1Table: Uint32Array, hash2Table: Uint32Array, indexTable: Uint32Array}}
     */
    _acquireArtifactTermContentDedupScratch(tableSize) {
        let scratch = this._artifactTermContentDedupScratchPool.pop();
        if (typeof scratch === 'undefined' || scratch.indexTable.length < tableSize) {
            scratch = {
                hash1Table: new Uint32Array(tableSize),
                hash2Table: new Uint32Array(tableSize),
                indexTable: new Uint32Array(tableSize),
            };
        } else {
            scratch.indexTable.fill(0, 0, tableSize);
        }
        return scratch;
    }

    /**
     * @param {{hash1Table: Uint32Array, hash2Table: Uint32Array, indexTable: Uint32Array}} scratch
     */
    _releaseArtifactTermContentDedupScratch(scratch) {
        if (this._artifactTermContentDedupScratchPool.length < 2) {
            this._artifactTermContentDedupScratchPool.push(scratch);
        }
    }

    /**
     * Resolves intra-chunk duplicates and content already persisted by earlier chunks.
     * @param {ArtifactTermContentChunk} chunk
     * @param {boolean} [reserveMetadata]
     * @param {boolean} [perGroupContentOnly]
     * @param {boolean} [groupLocalContentDedup] Complete bounded group-local route.
     * @returns {Promise<{contentOffsets: Float64Array, contentLengths: Uint32Array, resolvedContentDictNames: string|(string|null)[], pendingContentBytes: Uint8Array[], pendingContentHash1s: number[]|Uint32Array, pendingContentHash2s: number[]|Uint32Array, pendingContentDictNames: (string|null)[]|null, pendingRowToUniqueIndex: Int32Array|null, pendingContentCount: number, pendingContentSpans: {buffer: Uint8Array, offsets: Uint32Array, lengths: Uint32Array}|null, uniformContentDictName: string|null, pendingHitCount: number, persistedHitCount: number, exactFallbackCount: number, recentSourceHitCount?: number, contentDedupPlan: ArtifactTermContentDedupPlan|null, pendingPlanUniqueIndexes: number[]|Uint32Array, pendingPlanUniqueStart: number|null, nativeScanMetrics?: Record<string, number>, stagedContentMetadata?: {indexes: Int32Array, active: boolean, collisionEntries?: Array<{key: string, meta: {id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number}}>}|undefined}>}
     */
    async _resolveArtifactTermContentDedup(chunk, reserveMetadata = false, perGroupContentOnly = false, groupLocalContentDedup = false) {
        const count = chunk.rowCount;
        const contentBytesBuffer = chunk.contentBytesBuffer instanceof Uint8Array ? chunk.contentBytesBuffer : null;
        const contentMetaList = contentBytesBuffer !== null && chunk.contentMetaList instanceof Uint32Array ? chunk.contentMetaList : null;
        const useContentSlab = contentMetaList !== null;
        const useUniqueContentMetadata = chunk.contentMetaByUniqueIndex === true;
        const contentBytesBaseOffset = useContentSlab ? chunk.contentBytesBaseOffset : 0;
        if (
            useContentSlab &&
            (
                !Number.isSafeInteger(contentBytesBaseOffset) ||
                contentBytesBaseOffset < 0 ||
                (!useUniqueContentMetadata && contentMetaList.length < count * 4)
            )
        ) {
            throw new RangeError('Artifact term content slab metadata is invalid');
        }
        const explicitContentDictNames = Array.isArray(chunk.contentDictNameList) ? chunk.contentDictNameList : null;
        const uniformContentDictName = typeof chunk.uniformContentDictName !== 'undefined' ? (chunk.uniformContentDictName ?? null) : null;
        const uniqueIndexList = chunk.contentUniqueIndexList instanceof Uint32Array &&
        chunk.contentUniqueIndexList.length >= count ?
            chunk.contentUniqueIndexList :
            null;
        const candidateDedupPlan = chunk.contentDedupPlan;
        /** @type {ArtifactTermContentDedupPlan|null} */
        const contentDedupPlan = (
            uniqueIndexList !== null &&
            typeof candidateDedupPlan === 'object' &&
            candidateDedupPlan !== null &&
            candidateDedupPlan.resolvedFlags instanceof Uint8Array &&
            candidateDedupPlan.resolvedOffsets instanceof Float64Array &&
            candidateDedupPlan.resolvedLengths instanceof Uint32Array &&
            (candidateDedupPlan.resolvedDictNames === null || Array.isArray(candidateDedupPlan.resolvedDictNames)) &&
            (
                typeof candidateDedupPlan.resolvedUniformDictName === 'undefined' ||
                typeof candidateDedupPlan.resolvedUniformDictName === 'string'
            ) &&
            (
                (candidateDedupPlan.pendingEpochs instanceof Uint32Array && candidateDedupPlan.pendingIndexes instanceof Uint32Array) ||
                (candidateDedupPlan.pendingEpochs === null && candidateDedupPlan.pendingIndexes === null)
            )
        ) ?
            /** @type {ArtifactTermContentDedupPlan} */ (candidateDedupPlan) :
            null;
        if (contentDedupPlan !== null) {
            const omitOffsets = (
                groupLocalContentDedup &&
                typeof chunk.precompressedTermContent === 'object' &&
                chunk.precompressedTermContent !== null &&
                contentDedupPlan.resolutionDeferred === true
            );
            initializeTermContentPlanResolution(contentDedupPlan, omitOffsets ? {omitOffsets: true} : void 0);
        }
        const useResolvedContentReferences = chunk.useResolvedContentReferences === true && contentDedupPlan !== null;
        const omittedPrecompressedContentMeta = (
            useUniqueContentMetadata &&
            useContentSlab &&
            contentMetaList.length === 0 &&
            groupLocalContentDedup &&
            contentDedupPlan !== null &&
            typeof chunk.precompressedTermContent === 'object' &&
            chunk.precompressedTermContent !== null &&
            chunk.precompressedTermContent.uniqueLengths instanceof Uint32Array &&
            chunk.precompressedTermContent.uniqueHash1s instanceof Uint32Array &&
            chunk.precompressedTermContent.uniqueHash2s instanceof Uint32Array &&
            chunk.precompressedTermContent.uniqueLengths.length === contentDedupPlan.resolvedFlags.length &&
            chunk.precompressedTermContent.uniqueHash1s.length === contentDedupPlan.resolvedFlags.length &&
            chunk.precompressedTermContent.uniqueHash2s.length === contentDedupPlan.resolvedFlags.length
        );
        if (
            useUniqueContentMetadata &&
            !omittedPrecompressedContentMeta &&
            (!useContentSlab || contentDedupPlan === null || contentMetaList.length !== contentDedupPlan.resolvedFlags.length * 4)
        ) {
            throw new RangeError('Artifact term content unique metadata is invalid');
        }
        const uniqueSignatures = (
            contentDedupPlan?.uniqueSignatures instanceof Uint32Array &&
            contentDedupPlan.uniqueSignatures.length >= contentDedupPlan.resolvedFlags.length * 3
        ) ?
contentDedupPlan.uniqueSignatures :
null;
        const contentOffsets = new Float64Array(useResolvedContentReferences ? 0 : count);
        const contentLengths = new Uint32Array(useResolvedContentReferences ? 0 : count);
        let pendingPlanEpoch = 0;
        let persistedLookupRequired = !perGroupContentOnly && !groupLocalContentDedup;
        if (contentDedupPlan !== null) {
            pendingPlanEpoch = contentDedupPlan.nextEpoch >>> 0;
            if (pendingPlanEpoch === 0) {
                contentDedupPlan.pendingEpochs?.fill(0);
                pendingPlanEpoch = 1;
            }
            contentDedupPlan.nextEpoch = (pendingPlanEpoch + 1) >>> 0;
            if (typeof contentDedupPlan.persistedLookupRequired !== 'boolean') {
                contentDedupPlan.persistedLookupRequired = this._termEntryContentMetaHashPairCount > 0;
            }
            persistedLookupRequired &&= contentDedupPlan.persistedLookupRequired;
        }
        /** @type {number[]} */
        const pendingPlanUniqueIndexes = [];
        /** @type {string|(string|null)[]} */
        let resolvedContentDictNames = explicitContentDictNames !== null ? new Array(count) : (uniformContentDictName ?? 'raw');
        /** @type {Uint8Array[]} */
        const pendingContentBytes = [];
        /** @type {number[]} */
        const pendingContentHash1s = [];
        /** @type {number[]} */
        const pendingContentHash2s = [];
        /** @type {(string|null)[]|null} */
        const pendingContentDictNames = (
            explicitContentDictNames === null &&
            typeof uniformContentDictName === 'string' &&
            uniformContentDictName.length > 0
        ) ?
null :
[];
        /**
         * @param {number} fillUntil
         * @returns {(string|null)[]}
         */
        const ensureResolvedContentDictNamesArray = (fillUntil) => (
            resolvedContentDictNames = expandUniformContentDictNames(resolvedContentDictNames, count, fillUntil)
        );
        if (groupLocalContentDedup) {
            if (
                contentDedupPlan === null || contentBytesBuffer === null || contentMetaList === null || uniqueIndexList === null ||
                !(contentDedupPlan.uniqueRowIndexes instanceof Uint32Array) ||
                typeof contentDedupPlan.uniqueCount !== 'number' || typeof chunk.contentRowStart !== 'number'
            ) {
                throw new Error('Group-local content admission is incomplete');
            }
            // Admission proved one complete, unresolved canonical group. Its
            // persisted unique indexes are exactly 0..uniqueCount-1, so retain
            // that range for bulk publication instead of a JS index journal.
            // Global hash columns are unused when no global metadata is built.
            const scanStart = safePerformance.now();
            const uniqueCount = contentDedupPlan.uniqueCount;
            const precompressedUniqueLengths = (
                typeof chunk.precompressedTermContent === 'object' &&
                chunk.precompressedTermContent !== null
            ) ?
                chunk.precompressedTermContent.uniqueLengths :
                null;
            if (precompressedUniqueLengths !== null && (!(precompressedUniqueLengths instanceof Uint32Array) || precompressedUniqueLengths.length !== uniqueCount)) {
                throw new RangeError('Precompressed term content unique length count mismatch');
            }
            const uniqueRowIndexes = contentDedupPlan.uniqueRowIndexes;
            const contentRowStart = chunk.contentRowStart;
            /** @type {Uint32Array} */
            let outSpanOffsets;
            /** @type {Uint32Array} */
            let outSpanLengths;
            if (precompressedUniqueLengths !== null) {
                const isColumnarPrecompressed = chunk.precompressedTermContent?.columnarBlocks === true;
                // `_canUseGroupLocalContentDedup` already proved `contentRowStart === 0`
                // and exact 0..uniqueCount-1 correspondence between `uniqueRowIndexes`
                // and `uniqueIndexList` on these immutable ArrayBuffer views.
                if (contentRowStart === 0) {
                    if (omittedPrecompressedContentMeta && contentBytesBaseOffset === 0) {
                        // Precompressed unique columns already validated and packed all spans in worker.
                    } else if (contentBytesBaseOffset === 0) {
                        if (useUniqueContentMetadata) {
                            for (let uniqueIndex = 0, meta = 1; uniqueIndex < uniqueCount; ++uniqueIndex, meta += 4) {
                                const expectedLen = isColumnarPrecompressed ? 1 : contentMetaList[meta];
                                if (expectedLen !== precompressedUniqueLengths[uniqueIndex]) {
                                    throw new TypeError(`Precompressed term content length mismatch at row ${uniqueRowIndexes[uniqueIndex]}`);
                                }
                            }
                        } else {
                            for (let uniqueIndex = 0; uniqueIndex < uniqueCount; ++uniqueIndex) {
                                const rowIndex = uniqueRowIndexes[uniqueIndex];
                                const expectedLen = isColumnarPrecompressed ? 1 : contentMetaList[rowIndex * 4 + 1];
                                if (expectedLen !== precompressedUniqueLengths[uniqueIndex]) {
                                    throw new TypeError(`Precompressed term content length mismatch at row ${rowIndex}`);
                                }
                            }
                        }
                    } else if (useUniqueContentMetadata) {
                        for (let uniqueIndex = 0, meta = 0; uniqueIndex < uniqueCount; ++uniqueIndex, meta += 4) {
                            const offset = contentBytesBaseOffset + contentMetaList[meta];
                            const expectedLen = isColumnarPrecompressed ? 1 : contentMetaList[meta + 1];
                            if (offset < contentBytesBaseOffset || expectedLen !== precompressedUniqueLengths[uniqueIndex]) {
                                throw new TypeError(`Precompressed term content length mismatch at row ${uniqueRowIndexes[uniqueIndex]}`);
                            }
                            if (offset > 0xffffffff) {
                                throw new RangeError(`Artifact term content offset exceeds Uint32 at row ${uniqueRowIndexes[uniqueIndex]}`);
                            }
                        }
                    } else {
                        for (let uniqueIndex = 0; uniqueIndex < uniqueCount; ++uniqueIndex) {
                            const rowIndex = uniqueRowIndexes[uniqueIndex];
                            const meta = rowIndex * 4;
                            const offset = contentBytesBaseOffset + contentMetaList[meta];
                            const expectedLen = isColumnarPrecompressed ? 1 : contentMetaList[meta + 1];
                            if (offset < contentBytesBaseOffset || expectedLen !== precompressedUniqueLengths[uniqueIndex]) {
                                throw new TypeError(`Precompressed term content length mismatch at row ${rowIndex}`);
                            }
                            if (offset > 0xffffffff) {
                                throw new RangeError(`Artifact term content offset exceeds Uint32 at row ${rowIndex}`);
                            }
                        }
                    }
                } else {
                    for (let uniqueIndex = 0; uniqueIndex < uniqueCount; ++uniqueIndex) {
                        const rowIndex = uniqueRowIndexes[uniqueIndex] - contentRowStart;
                        if (rowIndex < 0 || rowIndex >= count || uniqueIndexList[rowIndex] !== uniqueIndex) {
                            throw new Error(`Artifact term content canonical row is invalid for unique index ${uniqueIndex}`);
                        }
                        const meta = (useUniqueContentMetadata ? uniqueIndex : rowIndex) * 4;
                        const offset = contentBytesBaseOffset + contentMetaList[meta];
                        const length = contentMetaList[meta + 1];
                        if (offset < contentBytesBaseOffset || length !== precompressedUniqueLengths[uniqueIndex]) {
                            throw new TypeError(`Precompressed term content length mismatch at row ${rowIndex}`);
                        }
                        if (offset > 0xffffffff) {
                            throw new RangeError(`Artifact term content offset exceeds Uint32 at row ${rowIndex}`);
                        }
                    }
                }
                outSpanOffsets = new Uint32Array(0);
                outSpanLengths = precompressedUniqueLengths;
            } else {
                const pendingSpanOffsets = getOrCreateTermContentPlanScratch(contentDedupPlan, 'pendingSpanOffsetsScratch', uniqueCount);
                const pendingSpanLengths = getOrCreateTermContentPlanScratch(contentDedupPlan, 'pendingSpanLengthsScratch', uniqueCount);
                const contentBufferByteLength = contentBytesBuffer.byteLength;
                for (let uniqueIndex = 0; uniqueIndex < uniqueCount; ++uniqueIndex) {
                    const rowIndex = uniqueRowIndexes[uniqueIndex] - contentRowStart;
                    if (rowIndex < 0 || rowIndex >= count || uniqueIndexList[rowIndex] !== uniqueIndex) {
                        throw new Error(`Artifact term content canonical row is invalid for unique index ${uniqueIndex}`);
                    }
                    const meta = (useUniqueContentMetadata ? uniqueIndex : rowIndex) * 4;
                    const offset = contentBytesBaseOffset + contentMetaList[meta];
                    const length = contentMetaList[meta + 1];
                    if (offset < contentBytesBaseOffset || offset + length > contentBufferByteLength) {
                        throw new TypeError(`Artifact term content bytes are invalid at row ${rowIndex}`);
                    }
                    if (offset > 0xffffffff) {
                        throw new RangeError(`Artifact term content offset exceeds Uint32 at row ${rowIndex}`);
                    }
                    pendingSpanOffsets[uniqueIndex] = offset;
                    pendingSpanLengths[uniqueIndex] = length;
                }
                outSpanOffsets = pendingSpanOffsets.subarray(0, uniqueCount);
                outSpanLengths = pendingSpanLengths.subarray(0, uniqueCount);
            }
            return {
                contentOffsets,
                contentLengths,
                resolvedContentDictNames,
                pendingContentBytes,
                pendingContentHash1s,
                pendingContentHash2s,
                pendingContentDictNames,
                pendingRowToUniqueIndex: null,
                pendingContentCount: uniqueCount,
                pendingContentSpans: {
                    buffer: contentBytesBuffer,
                    offsets: outSpanOffsets,
                    lengths: outSpanLengths,
                },
                uniformContentDictName,
                pendingHitCount: count - uniqueCount,
                persistedHitCount: 0,
                exactFallbackCount: 0,
                dedupCanonicalScanMs: safePerformance.now() - scanStart,
                contentDedupPlan,
                pendingPlanUniqueIndexes,
                pendingPlanUniqueStart: 0,
            };
        }
        if (
            contentDedupPlan !== null &&
            uniqueIndexList !== null &&
            !persistedLookupRequired &&
            !useResolvedContentReferences
        ) {
            const useContentSpans = useContentSlab;
            const pendingSpanOffsets = useContentSpans ?
                getOrCreateTermContentPlanScratch(contentDedupPlan, 'pendingSpanOffsetsScratch', count) :
                null;
            const pendingSpanLengths = useContentSpans ?
                getOrCreateTermContentPlanScratch(contentDedupPlan, 'pendingSpanLengthsScratch', count) :
                null;
            const firstPendingUniqueIndex = Number.isSafeInteger(contentDedupPlan.nextUnresolvedUniqueIndex) ?
                contentDedupPlan.nextUnresolvedUniqueIndex :
                0;
            let nextPendingUniqueIndex = firstPendingUniqueIndex;
            const maximumPendingContentCount = Math.min(
                count,
                Math.max(0, contentDedupPlan.resolvedFlags.length - firstPendingUniqueIndex),
            );
            /** @type {Int32Array|null} */
            let stagedIndexes = null;
            if (reserveMetadata) {
                this._ensureTermEntryContentMetaHashPairCapacity(
                    this._getArtifactTermContentMetaCapacityHint(chunk, maximumPendingContentCount),
                );
                stagedIndexes = new Int32Array(maximumPendingContentCount);
                stagedIndexes.fill(-1);
            }
            let pendingHitCount = 0;
            try {
                for (let i = 0; i < count; ++i) {
                    const uniqueIndex = uniqueIndexList[i];
                    if (uniqueIndex >= contentDedupPlan.resolvedFlags.length) {
                        throw new RangeError(`Artifact term content unique index is invalid at row ${i}`);
                    }
                    if (uniqueIndex < firstPendingUniqueIndex) {
                        if (contentDedupPlan.resolvedFlags[uniqueIndex] !== 1) {
                            throw new Error(`Artifact term content unique index ${uniqueIndex} was not resolved`);
                        }
                        contentOffsets[i] = contentDedupPlan.resolvedOffsets[uniqueIndex];
                        contentLengths[i] = contentDedupPlan.resolvedLengths[uniqueIndex];
                        const existingDictName = getResolvedTermContentPlanDictName(contentDedupPlan, uniqueIndex);
                        if (Array.isArray(resolvedContentDictNames)) {
                            resolvedContentDictNames[i] = existingDictName;
                        } else if (existingDictName !== resolvedContentDictNames) {
                            ensureResolvedContentDictNamesArray(i)[i] = existingDictName;
                        }
                        ++pendingHitCount;
                        continue;
                    }
                    if (uniqueIndex > nextPendingUniqueIndex) {
                        throw new Error(`Artifact term content unique index ${uniqueIndex} is not contiguous`);
                    }
                    const pendingIndex = uniqueIndex - firstPendingUniqueIndex;
                    if (uniqueIndex === nextPendingUniqueIndex) {
                        const contentMetaOffset = (useUniqueContentMetadata ? uniqueIndex : i) * 4;
                        const contentOffset = useContentSlab ?
                            contentBytesBaseOffset + contentMetaList[contentMetaOffset] :
                            0;
                        const contentLength = useContentSlab ?
                            contentMetaList[contentMetaOffset + 1] :
                            chunk.contentBytesList[i]?.byteLength;
                        if (
                            useContentSlab &&
                            (
                                contentOffset < contentBytesBaseOffset ||
                                contentOffset + contentLength > contentBytesBuffer.byteLength
                            )
                        ) {
                            throw new TypeError(`Artifact term content bytes are invalid at row ${i}`);
                        }
                        const contentBytes = useContentSlab ? contentBytesBuffer : chunk.contentBytesList[i];
                        if (!(contentBytes instanceof Uint8Array)) {
                            throw new TypeError(`Artifact term content bytes are invalid at row ${i}`);
                        }
                        if (useContentSpans) {
                            if (contentOffset > 0xffffffff) {
                                throw new RangeError(`Artifact term content offset exceeds Uint32 at row ${i}`);
                            }
                            pendingSpanOffsets[pendingIndex] = contentOffset;
                            pendingSpanLengths[pendingIndex] = contentLength;
                        } else {
                            pendingContentBytes.push(contentBytes);
                        }
                        const hash1 = (useContentSlab ? contentMetaList[contentMetaOffset + 2] : chunk.contentHash1List[i]) >>> 0;
                        const hash2 = (useContentSlab ? contentMetaList[contentMetaOffset + 3] : chunk.contentHash2List[i]) >>> 0;
                        pendingContentHash1s.push(hash1);
                        pendingContentHash2s.push(hash2);
                        if (stagedIndexes !== null) {
                            const signatureOffset = uniqueIndex * 3;
                            stagedIndexes[pendingIndex] = uniqueSignatures === null ?
                                this._reserveArtifactTermContentMetadata(
                                    hash1,
                                    hash2,
                                    contentBytes,
                                    contentOffset,
                                    contentLength,
                                ) :
                                this._reservePreparedArtifactTermContentMetadata(
                                    hash1,
                                    hash2,
                                    contentLength,
                                    uniqueSignatures[signatureOffset],
                                    uniqueSignatures[signatureOffset + 1],
                                    uniqueSignatures[signatureOffset + 2],
                                );
                        }
                        if (pendingContentDictNames !== null) {
                            pendingContentDictNames.push(
                                explicitContentDictNames !== null ?
                                    (explicitContentDictNames[i] ?? null) :
                                    uniformContentDictName,
                            );
                        }
                        ++nextPendingUniqueIndex;
                    } else {
                        ++pendingHitCount;
                    }
                }
            } catch (error) {
                if (stagedIndexes !== null) {
                    this._rollbackStagedArtifactTermContentMetadata({indexes: stagedIndexes, active: true});
                }
                throw error;
            }
            contentDedupPlan.nextUnresolvedUniqueIndex = nextPendingUniqueIndex;
            const pendingContentCount = nextPendingUniqueIndex - firstPendingUniqueIndex;
            const pendingContentSpans = useContentSpans ?
                {
                    buffer: contentBytesBuffer,
                    offsets: pendingSpanOffsets.subarray(0, pendingContentCount),
                    lengths: pendingSpanLengths.subarray(0, pendingContentCount),
                } :
                null;
            return {
                contentOffsets,
                contentLengths,
                resolvedContentDictNames,
                pendingContentBytes,
                pendingContentHash1s,
                pendingContentHash2s,
                pendingContentDictNames,
                pendingRowToUniqueIndex: null,
                pendingContentCount,
                pendingContentSpans,
                uniformContentDictName,
                pendingHitCount,
                persistedHitCount: 0,
                exactFallbackCount: 0,
                contentDedupPlan,
                pendingPlanUniqueIndexes,
                pendingPlanUniqueStart: firstPendingUniqueIndex,
                stagedContentMetadata: stagedIndexes === null ?
                    void 0 :
                    {
                        indexes: stagedIndexes.subarray(0, pendingContentCount),
                        active: true,
                    },
            };
        }
        const uniqueRowIndexes = contentDedupPlan?.uniqueRowIndexes;
        const contentRowStart = chunk.contentRowStart;
        if (
            contentDedupPlan !== null &&
            uniqueIndexList !== null &&
            (persistedLookupRequired || useResolvedContentReferences) &&
            useContentSlab &&
            uniqueRowIndexes instanceof Uint32Array &&
            uniqueRowIndexes.length === contentDedupPlan.resolvedFlags.length &&
            typeof contentRowStart === 'number' &&
            Number.isSafeInteger(contentRowStart) &&
            contentRowStart >= 0
        ) {
            const contentRowEnd = contentRowStart + count;
            if (!Number.isSafeInteger(contentRowEnd)) {
                throw new RangeError('Artifact term content row range exceeds safe integer bounds');
            }
            const firstUniqueIndex = lowerBoundUint32(uniqueRowIndexes, contentRowStart);
            const lastUniqueIndex = lowerBoundUint32(uniqueRowIndexes, contentRowEnd);
            const maximumPendingContentCount = lastUniqueIndex - firstUniqueIndex;
            // The native helper copies typed columns in bulk; fallback appends normally.
            /** @type {number[]|Uint32Array} */
            let pendingCanonicalUniqueIndexes = pendingPlanUniqueIndexes;
            // These hash words already have Uint32 semantics. Allocate only
            // for a pending row, without growing numeric JavaScript arrays.
            let pendingCanonicalHash1s = new Uint32Array(0);
            let pendingCanonicalHash2s = new Uint32Array(0);
            const pendingSpanOffsets = getOrCreateTermContentPlanScratch(
                contentDedupPlan,
                'pendingSpanOffsetsScratch',
                lastUniqueIndex - firstUniqueIndex,
            );
            const pendingSpanLengths = getOrCreateTermContentPlanScratch(
                contentDedupPlan,
                'pendingSpanLengthsScratch',
                lastUniqueIndex - firstUniqueIndex,
            );
            /** @type {Int32Array|null} */
            let stagedIndexes = null;
            let dedupCapacityMs = 0;
            if (reserveMetadata) {
                const capacityStart = safePerformance.now();
                this._ensureTermEntryContentMetaHashPairCapacity(
                    this._getArtifactTermContentMetaCapacityHint(chunk, maximumPendingContentCount),
                );
                stagedIndexes = new Int32Array(maximumPendingContentCount);
                stagedIndexes.fill(-1);
                dedupCapacityMs = safePerformance.now() - capacityStart;
            }
            let pendingContentCount = 0;
            let persistedHitCount = 0;
            let exactFallbackCount = 0;
            let recentSourceHitCount = 0;
            let alreadyResolvedUniqueCount = 0;
            let dedupExactCompareMs = 0;
            /** @type {Array<PendingContentDescriptor & {existingMeta: TermContentMeta}>} */
            const exactCandidates = [];
            /**
             * @param {number} uniqueIndex
             * @param {number} rowIndex
             * @param {number} contentOffset
             * @param {number} contentLength
             * @param {number} hash1
             * @param {number} hash2
             * @throws {RangeError} If an offset exceeds the persisted Uint32 representation.
             */
            const appendPendingContent = (uniqueIndex, rowIndex, contentOffset, contentLength, hash1, hash2) => {
                if (contentOffset > 0xffffffff) {
                    throw new RangeError(`Artifact term content offset exceeds Uint32 at row ${rowIndex}`);
                }
                if (pendingContentCount === 0) {
                    pendingCanonicalHash1s = new Uint32Array(maximumPendingContentCount);
                    pendingCanonicalHash2s = new Uint32Array(maximumPendingContentCount);
                }
                pendingSpanOffsets[pendingContentCount] = contentOffset;
                pendingSpanLengths[pendingContentCount] = contentLength;
                pendingCanonicalHash1s[pendingContentCount] = hash1;
                pendingCanonicalHash2s[pendingContentCount] = hash2;
                if (stagedIndexes !== null) {
                    const signatureOffset = uniqueIndex * 3;
                    stagedIndexes[pendingContentCount] = uniqueSignatures === null ?
                        this._reserveArtifactTermContentMetadata(
                            hash1,
                            hash2,
                            contentBytesBuffer,
                            contentOffset,
                            contentLength,
                        ) :
                        this._reservePreparedArtifactTermContentMetadata(
                            hash1,
                            hash2,
                            contentLength,
                            uniqueSignatures[signatureOffset],
                            uniqueSignatures[signatureOffset + 1],
                            uniqueSignatures[signatureOffset + 2],
                        );
                }
                if (pendingContentDictNames !== null) {
                    pendingContentDictNames.push(
                        explicitContentDictNames !== null ?
                            (explicitContentDictNames[rowIndex] ?? null) :
                            uniformContentDictName,
                    );
                }
                // Canonical rows are visited once; retain develop's removal
                // of generic epoch writes while supporting owned native columns.
                if (Array.isArray(pendingCanonicalUniqueIndexes)) {
                    pendingCanonicalUniqueIndexes.push(uniqueIndex);
                } else {
                    pendingCanonicalUniqueIndexes[pendingContentCount] = uniqueIndex;
                }
                ++pendingContentCount;
            };
            /**
             * Atomically copies one native segment's borrowed columns. Only the
             * newly appended tail is touched; accepted segments remain owned by
             * the ordinary outer rollback. The native scanner restores hash
             * metadata on failure and this helper clears any copied IDs.
             * @param {{columns: Uint32Array[], planStart: number}} batch
             * @param {() => undefined} complete Build bounded exact descriptors before committing the segment.
             * @returns {undefined} The native scratch views are consumed synchronously.
             * @throws {RangeError} If the native batch cannot fit the canonical pending owner.
             */
            const adoptPendingColumns = (batch, complete) => {
                const {columns} = batch;
                const size = columns[0].length;
                const base = pendingContentCount;
                if (pendingContentDictNames !== null || base + size > maximumPendingContentCount) {
                    throw new RangeError('Native canonical pending columns are incompatible');
                }
                if (size > 0 && base === 0) {
                    pendingCanonicalHash1s = new Uint32Array(maximumPendingContentCount);
                    pendingCanonicalHash2s = new Uint32Array(maximumPendingContentCount);
                }
                if (Array.isArray(pendingCanonicalUniqueIndexes)) {
                    const uniqueIndexes = new Uint32Array(maximumPendingContentCount);
                    uniqueIndexes.set(pendingCanonicalUniqueIndexes);
                    pendingCanonicalUniqueIndexes = uniqueIndexes;
                }
                try {
                    pendingSpanOffsets.set(columns[0], base);
                    pendingSpanLengths.set(columns[1], base);
                    pendingCanonicalHash1s.set(columns[2], base);
                    pendingCanonicalHash2s.set(columns[3], base);
                    // The native path never materializes per-pending JS arrays.
                    if (pendingCanonicalUniqueIndexes instanceof Uint32Array) {
                        pendingCanonicalUniqueIndexes.set(columns[4], base);
                    }
                    if (stagedIndexes !== null) { stagedIndexes.set(columns[5], base); }
                    // Canonical publication uses the owned unique-index journal.
                    // Generic epoch scratch stays untouched, as in the JS route.
                    complete();
                    pendingContentCount = base + size;
                } catch (error) {
                    // Do not hand rolled-back native IDs to the outer owner.
                    if (stagedIndexes !== null) { stagedIndexes.fill(-1, base, base + size); }
                    throw error;
                }
                return void 0;
            };
            const resolveExactCandidates = async () => {
                if (exactCandidates.length === 0) { return; }
                const exactCompareStart = safePerformance.now();
                const matchResults = await this._findMatchingPersistedTermEntryContentMetaBatch(exactCandidates.map((descriptor) => {
                    const {contentOffset, contentLength, hash1, hash2, existingMeta, rowIndex} = descriptor;
                    const contentBytes = contentBytesBuffer.subarray(contentOffset, contentOffset + contentLength);
                    const incomingDictName = explicitContentDictNames !== null ?
                        (explicitContentDictNames[rowIndex] ?? null) :
                        uniformContentDictName;
                    return {hash1, hash2, contentBytes, primary: existingMeta, incomingDictName};
                }));
                for (let i = 0; i < exactCandidates.length; ++i) {
                    const descriptor = exactCandidates[i];
                    const matchResult = matchResults[i];
                    const {existingMeta, exactFallback, recentSourceHit} = matchResult;
                    if (exactFallback) { ++exactFallbackCount; }
                    if (recentSourceHit === true) { ++recentSourceHitCount; }
                    if (typeof existingMeta === 'undefined') {
                        appendPendingContent(
                            descriptor.uniqueIndex,
                            descriptor.rowIndex,
                            descriptor.contentOffset,
                            descriptor.contentLength,
                            descriptor.hash1,
                            descriptor.hash2,
                        );
                        continue;
                    }
                    const {uniqueIndex} = descriptor;
                    contentDedupPlan.resolvedOffsets[uniqueIndex] = existingMeta.offset;
                    contentDedupPlan.resolvedLengths[uniqueIndex] = existingMeta.length;
                    setResolvedTermContentPlanDictName(contentDedupPlan, uniqueIndex, existingMeta.dictName);
                    contentDedupPlan.resolvedFlags[uniqueIndex] = 1;
                    ++persistedHitCount;
                }
                exactCandidates.length = 0;
                dedupExactCompareMs += safePerformance.now() - exactCompareStart;
            };
            const nativeScanMetrics = {};
            const canonicalScanStart = safePerformance.now();
            try {
                const nativeResolvedCount = await this._nativeCanonicalScanner.scan(this, {
                    chunk,
                    contentDedupPlan,
                    uniqueIndexList,
                    uniqueRowIndexes,
                    uniqueSignatures,
                    firstUniqueIndex,
                    lastUniqueIndex,
                    persistedLookupRequired,
                    reserveMetadata,
                    adoptPendingColumns,
                    getPendingCount: () => pendingContentCount,
                    exactCandidates,
                    resolveExactCandidates,
                }, nativeScanMetrics);
                if (nativeResolvedCount === null) {
                    for (let uniqueIndex = firstUniqueIndex; uniqueIndex < lastUniqueIndex; ++uniqueIndex) {
                        const globalRowIndex = uniqueRowIndexes[uniqueIndex];
                        const rowIndex = globalRowIndex - contentRowStart;
                        if (
                            rowIndex < 0 ||
                            rowIndex >= count ||
                            uniqueIndexList[rowIndex] !== uniqueIndex
                        ) {
                            throw new Error(`Artifact term content canonical row is invalid for unique index ${uniqueIndex}`);
                        }
                        if (contentDedupPlan.resolvedFlags[uniqueIndex] === 1) {
                            ++alreadyResolvedUniqueCount;
                            continue;
                        }
                        const contentMetaOffset = (useUniqueContentMetadata ? uniqueIndex : rowIndex) * 4;
                        const contentOffset = contentBytesBaseOffset + contentMetaList[contentMetaOffset];
                        const contentLength = contentMetaList[contentMetaOffset + 1];
                        const hash1 = contentMetaList[contentMetaOffset + 2] >>> 0;
                        const hash2 = contentMetaList[contentMetaOffset + 3] >>> 0;
                        if (
                            contentOffset < contentBytesBaseOffset ||
                            contentOffset + contentLength > contentBytesBuffer.byteLength
                        ) {
                            throw new TypeError(`Artifact term content bytes are invalid at row ${rowIndex}`);
                        }
                        const existingIndex = persistedLookupRequired ?
                            this._findTermEntryContentMetaHashPairIndex(hash1, hash2) :
                            -1;
                        const existingMeta = existingIndex < 0 ?
                            void 0 :
                            this._readTermEntryContentMetaHashPairIndex(existingIndex);
                        if (typeof existingMeta === 'undefined') {
                            appendPendingContent(uniqueIndex, rowIndex, contentOffset, contentLength, hash1, hash2);
                            continue;
                        }
                        exactCandidates.push({uniqueIndex, rowIndex, contentOffset, contentLength, hash1, hash2, existingMeta});
                        if (exactCandidates.length >= TERM_CONTENT_EXACT_DEDUP_BATCH_SIZE) {
                            await resolveExactCandidates();
                        }
                    }
                } else {
                    alreadyResolvedUniqueCount = nativeResolvedCount;
                }
                await resolveExactCandidates();
            } catch (error) {
                if (stagedIndexes !== null) {
                    this._rollbackStagedArtifactTermContentMetadata({indexes: stagedIndexes, active: true});
                }
                throw error;
            }
            const dedupCanonicalScanMs = Math.max(
                0,
                safePerformance.now() - canonicalScanStart - dedupExactCompareMs,
            );
            let pendingHitCount = count - (lastUniqueIndex - firstUniqueIndex) + alreadyResolvedUniqueCount;
            // Pending rows force a later whole-chunk projection after their
            // persisted offsets arrive, so projecting resolved hits now would
            // only traverse the same rows twice.
            if (pendingContentCount === 0 && !useResolvedContentReferences) {
                for (let rowIndex = 0; rowIndex < count; ++rowIndex) {
                    const uniqueIndex = uniqueIndexList[rowIndex];
                    if (uniqueIndex >= contentDedupPlan.resolvedFlags.length) {
                        throw new RangeError(`Artifact term content unique index is invalid at row ${rowIndex}`);
                    }
                    if (contentDedupPlan.resolvedFlags[uniqueIndex] !== 1) { continue; }
                    contentOffsets[rowIndex] = contentDedupPlan.resolvedOffsets[uniqueIndex];
                    contentLengths[rowIndex] = contentDedupPlan.resolvedLengths[uniqueIndex];
                    const existingDictName = getResolvedTermContentPlanDictName(contentDedupPlan, uniqueIndex);
                    if (Array.isArray(resolvedContentDictNames)) {
                        resolvedContentDictNames[rowIndex] = existingDictName;
                    } else if (existingDictName !== resolvedContentDictNames) {
                        ensureResolvedContentDictNamesArray(rowIndex)[rowIndex] = existingDictName;
                    }
                }
            }
            if (useResolvedContentReferences && pendingContentCount === 0) {
                resolvedContentDictNames = resolveArtifactTermContentPlanDictNames(
                    contentDedupPlan,
                    uniqueIndexList,
                    count,
                );
            }
            if (pendingHitCount < 0) { pendingHitCount = 0; }
            return {
                contentOffsets,
                contentLengths,
                resolvedContentDictNames,
                pendingContentBytes,
                pendingContentHash1s: pendingCanonicalHash1s.subarray(0, pendingContentCount),
                pendingContentHash2s: pendingCanonicalHash2s.subarray(0, pendingContentCount),
                pendingContentDictNames,
                pendingRowToUniqueIndex: null,
                pendingContentCount,
                pendingContentSpans: {
                    buffer: contentBytesBuffer,
                    offsets: pendingSpanOffsets.subarray(0, pendingContentCount),
                    lengths: pendingSpanLengths.subarray(0, pendingContentCount),
                },
                uniformContentDictName,
                pendingHitCount,
                persistedHitCount,
                exactFallbackCount,
                recentSourceHitCount,
                dedupCapacityMs,
                dedupCanonicalScanMs,
                dedupExactCompareMs,
                nativeScanMetrics,
                contentDedupPlan,
                pendingPlanUniqueIndexes: pendingCanonicalUniqueIndexes instanceof Uint32Array ?
                    pendingCanonicalUniqueIndexes.subarray(0, pendingContentCount) :
                    pendingCanonicalUniqueIndexes,
                pendingPlanUniqueStart: null,
                stagedContentMetadata: stagedIndexes === null ?
                    void 0 :
                    {
                        indexes: stagedIndexes.subarray(0, pendingContentCount),
                        active: true,
                    },
            };
        }
        if (contentDedupPlan !== null && contentDedupPlan.pendingEpochs === null && contentDedupPlan.pendingIndexes === null) {
            // Build both columns before publishing either. A failed allocation
            // must leave the deferred pair intact for rollback or a later scan.
            const epochs = new Uint32Array(contentDedupPlan.resolvedFlags.length);
            const indexes = new Uint32Array(contentDedupPlan.resolvedFlags.length);
            contentDedupPlan.pendingEpochs = epochs;
            contentDedupPlan.pendingIndexes = indexes;
        }
        const pendingEpochs = contentDedupPlan?.pendingEpochs ?? null;
        const pendingIndexes = contentDedupPlan?.pendingIndexes ?? null;
        let tableSize = 1;
        while (tableSize < count * 2) { tableSize *= 2; }
        const tableMask = tableSize - 1;
        const scratch = contentDedupPlan === null ?
            this._acquireArtifactTermContentDedupScratch(tableSize) :
            null;
        const pendingHash1Table = scratch?.hash1Table ?? null;
        const pendingHash2Table = scratch?.hash2Table ?? null;
        const pendingIndexTable = scratch?.indexTable ?? null;
        /** @type {{buffer: Uint8Array, offsets: Uint32Array, lengths: Uint32Array}|null} */
        let pendingContentSpans = null;
        const usePendingContentSpans = useContentSlab && contentDedupPlan !== null;
        const pendingSpanOffsets = usePendingContentSpans ?
            getOrCreateTermContentPlanScratch(contentDedupPlan, 'pendingSpanOffsetsScratch', count) :
            null;
        const pendingSpanLengths = usePendingContentSpans ?
            getOrCreateTermContentPlanScratch(contentDedupPlan, 'pendingSpanLengthsScratch', count) :
            null;
        let pendingContentCount = 0;
        const pendingRowToUniqueIndex = new Int32Array(count);
        pendingRowToUniqueIndex.fill(-1);
        let pendingHitCount = 0;
        let persistedHitCount = 0;
        let exactFallbackCount = 0;

        /**
         * @param {number} hash1
         * @param {number} hash2
         * @returns {number}
         */
        const getPendingHashSlot = (hash1, hash2) => {
            let value = (hash1 ^ Math.imul(hash2, 0x9e3779b1)) >>> 0;
            value ^= value >>> 16;
            return value & tableMask;
        };
        let pendingInsertSlot = -1;
        /**
         * @param {number} hash1
         * @param {number} hash2
         * @param {Uint8Array} contentBytes
         * @param {number} contentOffset
         * @param {number} contentLength
         * @returns {number}
         */
        const findPendingContentIndex = (hash1, hash2, contentBytes, contentOffset, contentLength) => {
            if (pendingEpochs !== null && pendingIndexes !== null && uniqueIndexList !== null) {
                const uniqueIndex = uniqueIndexList[currentRowIndex];
                return pendingEpochs[uniqueIndex] === pendingPlanEpoch ?
                    pendingIndexes[uniqueIndex] :
                    -1;
            }
            let slot = getPendingHashSlot(hash1, hash2);
            while (true) {
                const storedIndex = /** @type {Uint32Array} */ (pendingIndexTable)[slot];
                if (storedIndex === 0) {
                    pendingInsertSlot = slot;
                    return -1;
                }
                if (
                    /** @type {Uint32Array} */ (pendingHash1Table)[slot] === hash1 &&
                    /** @type {Uint32Array} */ (pendingHash2Table)[slot] === hash2
                ) {
                    const pendingIndex = storedIndex - 1;
                    const matches = useContentSlab ?
                        this._termContentBytesEqualSpan(pendingContentBytes[pendingIndex], contentBytesBuffer, contentOffset, contentLength) :
                        this._termContentBytesEqual(pendingContentBytes[pendingIndex], contentBytes);
                    if (matches) {
                        return pendingIndex;
                    }
                }
                slot = (slot + 1) & tableMask;
            }
        };
        /**
         * @param {number} hash1
         * @param {number} hash2
         * @returns {number}
         * @throws {Error} If the selected hash-table slot is unavailable.
         */
        const insertPendingContentIndex = (hash1, hash2) => {
            if (pendingEpochs !== null && pendingIndexes !== null && uniqueIndexList !== null) {
                const pendingIndex = pendingContentCount;
                const uniqueIndex = uniqueIndexList[currentRowIndex];
                pendingEpochs[uniqueIndex] = pendingPlanEpoch;
                pendingIndexes[uniqueIndex] = pendingIndex;
                pendingPlanUniqueIndexes.push(uniqueIndex);
                return pendingIndex;
            }
            const slot = pendingInsertSlot;
            if (slot < 0 || /** @type {Uint32Array} */ (pendingIndexTable)[slot] !== 0) {
                throw new Error('Invalid pending term content insertion slot');
            }
            const pendingIndex = pendingContentCount;
            /** @type {Uint32Array} */ (pendingHash1Table)[slot] = hash1;
            /** @type {Uint32Array} */ (pendingHash2Table)[slot] = hash2;
            /** @type {Uint32Array} */ (pendingIndexTable)[slot] = pendingIndex + 1;
            return pendingIndex;
        };
        let currentRowIndex = 0;
        try {
            for (let i = 0; i < count; ++i) {
                currentRowIndex = i;
                const contentMetaOffset = (useUniqueContentMetadata ? uniqueIndexList[i] : i) * 4;
                const hash1 = (useContentSlab ? contentMetaList[contentMetaOffset + 2] : chunk.contentHash1List[i]) >>> 0;
                const hash2 = (useContentSlab ? contentMetaList[contentMetaOffset + 3] : chunk.contentHash2List[i]) >>> 0;
                const contentOffset = useContentSlab ? contentBytesBaseOffset + contentMetaList[contentMetaOffset] : 0;
                const contentLength = useContentSlab ? contentMetaList[contentMetaOffset + 1] : chunk.contentBytesList[i]?.byteLength;
                let contentBytes = useContentSlab ? null : chunk.contentBytesList[i];
                if (
                    useContentSlab ?
                        (contentOffset < contentBytesBaseOffset || contentOffset + contentLength > contentBytesBuffer.byteLength) :
                        !(contentBytes instanceof Uint8Array)
                ) {
                    throw new TypeError(`Artifact term content bytes are invalid at row ${i}`);
                }
                if (contentDedupPlan !== null && uniqueIndexList !== null) {
                    const uniqueIndex = uniqueIndexList[i];
                    if (uniqueIndex >= contentDedupPlan.resolvedFlags.length) {
                        throw new RangeError(`Artifact term content unique index is invalid at row ${i}`);
                    }
                    if (contentDedupPlan.resolvedFlags[uniqueIndex] === 1) {
                        contentOffsets[i] = contentDedupPlan.resolvedOffsets[uniqueIndex];
                        contentLengths[i] = contentDedupPlan.resolvedLengths[uniqueIndex];
                        const existingDictName = getResolvedTermContentPlanDictName(contentDedupPlan, uniqueIndex);
                        if (Array.isArray(resolvedContentDictNames)) {
                            resolvedContentDictNames[i] = existingDictName;
                        } else if (existingDictName !== resolvedContentDictNames) {
                            ensureResolvedContentDictNamesArray(i)[i] = existingDictName;
                        }
                        ++pendingHitCount;
                        continue;
                    }
                }
                const existingPendingIndex = findPendingContentIndex(hash1, hash2, contentBytes, contentOffset, contentLength);
                if (existingPendingIndex >= 0) {
                    ++pendingHitCount;
                    pendingRowToUniqueIndex[i] = existingPendingIndex;
                    continue;
                }
                const existingIndex = persistedLookupRequired ?
                    this._findTermEntryContentMetaHashPairIndex(hash1, hash2) :
                    -1;
                let existingMeta = existingIndex < 0 ? void 0 : this._readTermEntryContentMetaHashPairIndex(existingIndex);
                if (typeof existingMeta !== 'undefined') {
                    if (contentBytes === null) {
                        contentBytes = contentBytesBuffer.subarray(contentOffset, contentOffset + contentLength);
                    }
                    const rowIncomingDictName = explicitContentDictNames !== null ?
                        (explicitContentDictNames[i] ?? null) :
                        uniformContentDictName;
                    const matchingMeta = this._findMatchingTermEntryContentMeta(hash1, hash2, contentBytes, existingMeta, rowIncomingDictName);
                    if (matchingMeta instanceof Promise) {
                        ++exactFallbackCount;
                        existingMeta = await matchingMeta;
                    } else {
                        existingMeta = matchingMeta;
                    }
                }
                if (typeof existingMeta !== 'undefined') {
                    ++persistedHitCount;
                    contentOffsets[i] = existingMeta.offset;
                    contentLengths[i] = existingMeta.length;
                    if (Array.isArray(resolvedContentDictNames)) {
                        resolvedContentDictNames[i] = existingMeta.dictName;
                    } else if (existingMeta.dictName !== resolvedContentDictNames) {
                        ensureResolvedContentDictNamesArray(i)[i] = existingMeta.dictName;
                    }
                    if (contentDedupPlan !== null && uniqueIndexList !== null) {
                        const uniqueIndex = uniqueIndexList[i];
                        contentDedupPlan.resolvedOffsets[uniqueIndex] = existingMeta.offset;
                        contentDedupPlan.resolvedLengths[uniqueIndex] = existingMeta.length;
                        setResolvedTermContentPlanDictName(contentDedupPlan, uniqueIndex, existingMeta.dictName);
                        contentDedupPlan.resolvedFlags[uniqueIndex] = 1;
                    }
                    continue;
                }
                const pendingIndex = insertPendingContentIndex(hash1, hash2);
                if (usePendingContentSpans) {
                    if (contentOffset > 0xffffffff) {
                        throw new RangeError(`Artifact term content offset exceeds Uint32 at row ${i}`);
                    }
                    pendingSpanOffsets[pendingIndex] = contentOffset;
                    pendingSpanLengths[pendingIndex] = contentLength;
                } else if (contentBytes === null) {
                    contentBytes = contentBytesBuffer.subarray(contentOffset, contentOffset + contentLength);
                }
                if (!usePendingContentSpans) {
                    pendingContentBytes.push(contentBytes);
                }
                pendingContentHash1s.push(hash1);
                pendingContentHash2s.push(hash2);
                if (pendingContentDictNames !== null) {
                    pendingContentDictNames.push(explicitContentDictNames !== null ? (explicitContentDictNames[i] ?? null) : uniformContentDictName);
                }
                pendingRowToUniqueIndex[i] = pendingIndex;
                ++pendingContentCount;
            }
        } finally {
            if (scratch !== null) {
                this._releaseArtifactTermContentDedupScratch(scratch);
            }
        }
        if (usePendingContentSpans) {
            const sharedPlanCanOverlap = contentDedupPlan.sourceRowCount > count;
            pendingContentSpans = {
                buffer: contentBytesBuffer,
                offsets: sharedPlanCanOverlap ?
                    pendingSpanOffsets.slice(0, pendingContentCount) :
                    pendingSpanOffsets.subarray(0, pendingContentCount),
                lengths: sharedPlanCanOverlap ?
                    pendingSpanLengths.slice(0, pendingContentCount) :
                    pendingSpanLengths.subarray(0, pendingContentCount),
            };
        }
        return {
            contentOffsets,
            contentLengths,
            resolvedContentDictNames,
            pendingContentBytes,
            pendingContentHash1s,
            pendingContentHash2s,
            pendingContentDictNames,
            pendingRowToUniqueIndex,
            pendingContentCount,
            pendingContentSpans,
            uniformContentDictName,
            pendingHitCount,
            persistedHitCount,
            exactFallbackCount,
            contentDedupPlan,
            pendingPlanUniqueIndexes,
            pendingPlanUniqueStart: null,
        };
    }

    /**
     * @param {Record<string, number>} importMetrics
     * @param {{packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number, initialSelectionSavingsMiss?: boolean}|null} blockProfile
     */
    _addTermContentBlockProfile(importMetrics, blockProfile) {
        if (blockProfile === null) { return; }
        importMetrics.contentPackMs += blockProfile.packMs;
        importMetrics.contentCompressMs += blockProfile.compressMs;
        importMetrics.contentEnvelopeMs += blockProfile.envelopeMs;
        importMetrics.contentReferenceMs += blockProfile.referenceMs;
        importMetrics.contentOpfsAppendMs += blockProfile.opfsAppendMs;
        if (blockProfile.initialSelectionSavingsMiss === true) {
            importMetrics.contentInitialReservationSavingsMissCount += 1;
        }
    }

    /**
     * Returns true when any pending entry uses a shared-glossary format
     * (`raw-v3` or `raw-v4`) whose exact contentDictName must be preserved
     * rather than replaced by a block-store codec name (`raw-block-v*`).
     * @param {string|null} uniformContentDictName
     * @param {(string|null)[]|null} pendingContentDictNames
     * @returns {boolean}
     */
    _hasSharedGlossaryContentDictName(uniformContentDictName, pendingContentDictNames) {
        if (
            uniformContentDictName === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME ||
            uniformContentDictName === RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME
        ) {
            return true;
        }
        if (pendingContentDictNames !== null) {
            for (const dictName of pendingContentDictNames) {
                if (
                    dictName === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME ||
                    dictName === RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME
                ) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Starts the reservation-capable block path for an already-enabled JMdict
     * import. A null result means the caller must use normal persistence.
     * @param {string} dictionary
     * @param {{buffer: Uint8Array, offsets: Uint32Array, lengths: Uint32Array}|null} pendingContentSpans
     * @param {string|null} [uniformContentDictName]
     * @param {(string|null)[]|null} [pendingContentDictNames]
     * @returns {{storage: Promise<{pendingOffsets: Float64Array, pendingLengths: Uint32Array, pendingResolvedDictNames: string}>, completion: Promise<{packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number, initialSelectionSavingsMiss: boolean}>, initialSelection: boolean}|null}
     */
    _tryBeginPersistArtifactTermContent(dictionary, pendingContentSpans, uniformContentDictName = null, pendingContentDictNames = null) {
        if (
            !this._termContentZstdInitialized ||
            pendingContentSpans === null ||
            this._termContentBlockImportSession === null ||
            this._hasSharedGlossaryContentDictName(uniformContentDictName, pendingContentDictNames)
        ) {
            return null;
        }
        // Block-mode frames are 256 KiB+, so generic dictless Zstd is both
        // faster and equally compact compared to the 16 KiB single-row jmdict dict.
        const compressionDictName = null;
        // Reservation requires shared JMdict content or generic span compression.
        // Ordinary persistence validates ineligible spans; do not scan them for a rejected attempt.
        if (
            (compressionDictName !== 'jmdict' && this._termContentBlockStore.supportsGenericSharedSpanReservation?.() !== true) ||
            typeof SharedArrayBuffer !== 'function' ||
            !(pendingContentSpans.buffer.buffer instanceof SharedArrayBuffer)
        ) {
            return null;
        }
        const operation = this._termContentBlockImportSession.tryBeginAppendSpans(
            dictionary,
            pendingContentSpans.buffer,
            pendingContentSpans.offsets,
            pendingContentSpans.lengths,
            compressionDictName,
        );
        if (operation === null) { return null; }
        const storage = operation.storage.then((blockStorage) => ({
            pendingOffsets: blockStorage.contentOffsets,
            pendingLengths: blockStorage.contentLengths,
            pendingResolvedDictNames: blockStorage.contentDictName,
            [VALIDATED_TERM_CONTENT_METADATA]: true,
            [IN_FLIGHT_TERM_CONTENT_SOURCE_WITNESS]: (
                blockStorage.singleReferenceSlab === true &&
                blockStorage.contentLengths === pendingContentSpans.lengths &&
                pendingContentSpans.offsets.buffer instanceof ArrayBuffer &&
                pendingContentSpans.offsets.buffer.resizable !== true &&
                pendingContentSpans.lengths.buffer instanceof ArrayBuffer &&
                pendingContentSpans.lengths.buffer.resizable !== true &&
                pendingContentSpans.offsets.length === pendingContentSpans.lengths.length ?
                    {
                        offsets: blockStorage.contentOffsets,
                        lengths: blockStorage.contentLengths,
                        spans: pendingContentSpans,
                        dictName: blockStorage.contentDictName,
                    } :
                    null
            ),
        }));
        const completion = operation.completion.then((blockStorage) => ({
            packMs: blockStorage.packMs,
            compressMs: blockStorage.compressMs,
            envelopeMs: blockStorage.envelopeMs,
            referenceMs: blockStorage.referenceMs,
            opfsAppendMs: blockStorage.opfsAppendMs,
            initialSelectionSavingsMiss: blockStorage.initialSelectionSavingsMiss,
        }));
        void storage.catch(() => {});
        void completion.catch(() => {});
        return {storage, completion, initialSelection: operation.initialSelection};
    }

    /**
     * Persists the unique content selected by the dedup phase.
     * @param {string} dictionary
     * @param {Uint8Array[]} pendingContentBytes
     * @param {(string|null)[]|null} pendingContentDictNames
     * @param {string|null} uniformContentDictName
     * @param {{buffer: Uint8Array, offsets: Uint32Array, lengths: Uint32Array}|null} pendingContentSpans
     * @returns {Promise<{pendingOffsets: number[]|Float64Array, pendingLengths: number[]|Uint32Array, pendingResolvedDictNames: string|string[], blockProfile: {packMs: number, compressMs: number, envelopeMs: number, referenceMs: number, opfsAppendMs: number}|null}>}
     */
    async _persistArtifactTermContent(dictionary, pendingContentBytes, pendingContentDictNames, uniformContentDictName, pendingContentSpans) {
        const compressionDictName = resolveTermContentZstdDictName(dictionary);
        const blockCompressionDictName = null;
        const ownsBlockSession = this._termContentBlockImportSession === null;
        const blockSession = this._termContentBlockImportSession ?? this._termContentBlockStore.beginImportSession();
        let blockStorage = null;
        try {
            if (this._termContentZstdInitialized && !this._hasSharedGlossaryContentDictName(uniformContentDictName, pendingContentDictNames)) {
                blockStorage = pendingContentSpans === null ?
                    await blockSession.append(dictionary, pendingContentBytes, blockCompressionDictName) :
                    await blockSession.appendSpans(
                        dictionary,
                        pendingContentSpans.buffer,
                        pendingContentSpans.offsets,
                        pendingContentSpans.lengths,
                        blockCompressionDictName,
                    );
            }
        } finally {
            if (ownsBlockSession) { blockSession.close(); }
        }
        if (blockStorage !== null) {
            return {
                pendingOffsets: blockStorage.contentOffsets,
                pendingLengths: blockStorage.contentLengths,
                pendingResolvedDictNames: blockStorage.contentDictName,
                [VALIDATED_TERM_CONTENT_METADATA]: true,
                blockProfile: {
                    packMs: blockStorage.packMs,
                    compressMs: blockStorage.compressMs,
                    envelopeMs: blockStorage.envelopeMs,
                    referenceMs: blockStorage.referenceMs,
                    opfsAppendMs: blockStorage.opfsAppendMs,
                },
            };
        }

        if (pendingContentSpans !== null) {
            pendingContentBytes = [];
            pendingContentBytes.length = pendingContentSpans.lengths.length;
            for (let i = 0; i < pendingContentBytes.length; ++i) {
                const offset = pendingContentSpans.offsets[i];
                pendingContentBytes[i] = pendingContentSpans.buffer.subarray(
                    offset,
                    offset + pendingContentSpans.lengths[i],
                );
            }
        }
        const storageChunks = this._createTermContentStorageChunks(
            pendingContentBytes,
            compressionDictName,
            pendingContentDictNames ?? [],
            pendingContentDictNames === null ? uniformContentDictName : null,
        );
        /** @type {number[]} */
        const storedOffsets = [];
        /** @type {number[]} */
        const storedLengths = [];
        await this._termContentStore.appendBatchToArrays(storageChunks.storedChunks, storedOffsets, storedLengths);
        const pendingOffsets = new Array(pendingContentBytes.length);
        const pendingLengths = new Array(pendingContentBytes.length);
        /** @type {string|string[]} */
        let pendingResolvedDictNames;
        if (typeof storageChunks.contentDictNames === 'string') {
            pendingResolvedDictNames = storageChunks.contentDictNames;
            for (let i = 0; i < pendingContentBytes.length; ++i) {
                const storedChunkIndex = storageChunks.entryToStoredChunkIndexes[i];
                pendingOffsets[i] = storedOffsets[storedChunkIndex] + (storageChunks.entryToStoredChunkOffsets[i] ?? 0);
                pendingLengths[i] = pendingContentBytes[i].byteLength;
            }
        } else {
            const dictNamesArray = new Array(pendingContentBytes.length);
            let allSame = pendingContentBytes.length > 0;
            const firstDictName = storageChunks.contentDictNames[0] ?? 'raw';
            for (let i = 0; i < pendingContentBytes.length; ++i) {
                const storedChunkIndex = storageChunks.entryToStoredChunkIndexes[i];
                pendingOffsets[i] = storedOffsets[storedChunkIndex] + (storageChunks.entryToStoredChunkOffsets[i] ?? 0);
                pendingLengths[i] = pendingContentBytes[i].byteLength;
                const resolvedDictName = storageChunks.contentDictNames[i] ?? 'raw';
                dictNamesArray[i] = resolvedDictName;
                if (resolvedDictName !== firstDictName) { allSame = false; }
            }
            pendingResolvedDictNames = (pendingContentDictNames === null && allSame) ? firstDictName : dictNamesArray;
        }
        return {pendingOffsets, pendingLengths, pendingResolvedDictNames, blockProfile: null};
    }

    /* eslint-disable @stylistic/semi */
    /**
     * Publishes one synchronous batch to its parser-owned resolution columns.
     * Uniform codecs need one update; consecutive unique IDs can then copy
     * their persisted columns directly without visiting every field in JS.
     * @param {ArtifactTermContentDedupPlan} plan
     * @param {number|null} pendingStart
     * @param {number[]|Uint32Array} pendingIndexes
     * @param {number[]|Float64Array} pendingOffsets
     * @param {number[]|Uint32Array} pendingLengths
     * @param {string|string[]} pendingDictNames
     */
    _publishResolvedArtifactTermContentPlan(plan, pendingStart, pendingIndexes, pendingOffsets, pendingLengths, pendingDictNames) {
        if (plan.resolvedOffsets.length === 0 && plan.resolvedFlags.length > 0) {
            plan.resolvedOffsets = new Float64Array(plan.resolvedFlags.length)
        }
        const {resolvedFlags, resolvedOffsets, resolvedLengths} = plan
        const count = pendingStart === null ? pendingIndexes.length : pendingOffsets.length
        if (count === 0) { return }
        const offsetBuffer = resolvedOffsets.buffer
        const lengthBuffer = resolvedLengths.buffer
        const flagBuffer = resolvedFlags.buffer
        const hasCompatibleIndexes = pendingStart === null ?
            pendingIndexes instanceof Uint32Array :
            Number.isSafeInteger(pendingStart) && pendingStart >= 0
        const canCopyRuns = (
            typeof pendingDictNames === 'string' &&
            !Array.isArray(plan.resolvedDictNames) &&
            (typeof plan.resolvedUniformDictName !== 'string' || plan.resolvedUniformDictName === pendingDictNames) &&
            pendingOffsets instanceof Float64Array && pendingOffsets.length >= count &&
            pendingLengths instanceof Uint32Array && pendingLengths.length >= count &&
            resolvedOffsets instanceof Float64Array &&
            resolvedLengths instanceof Uint32Array && resolvedFlags instanceof Uint8Array &&
            hasCompatibleIndexes &&
            // Scalar writes must keep their established order for aliased views.
            offsetBuffer !== lengthBuffer && offsetBuffer !== flagBuffer && lengthBuffer !== flagBuffer &&
            pendingOffsets.buffer !== offsetBuffer && pendingOffsets.buffer !== lengthBuffer && pendingOffsets.buffer !== flagBuffer &&
            pendingLengths.buffer !== offsetBuffer && pendingLengths.buffer !== lengthBuffer && pendingLengths.buffer !== flagBuffer &&
            (pendingStart !== null || (
                pendingIndexes.buffer !== offsetBuffer && pendingIndexes.buffer !== lengthBuffer && pendingIndexes.buffer !== flagBuffer
            ))
        )
        let i = 0
        if (canCopyRuns) {
            const capacity = Math.min(resolvedOffsets.length, resolvedLengths.length, resolvedFlags.length)
            plan.resolvedUniformDictName = pendingDictNames
            while (i < count) {
                const uniqueIndex = pendingStart === null ? pendingIndexes[i] : pendingStart + i
                let end = pendingStart === null ? i + 1 : count
                while (end < count && pendingIndexes[end] === uniqueIndex + end - i) { ++end }
                const length = end - i
                // Keep malformed/private callers on the original scalar path;
                // typed-array set must not introduce a new out-of-range throw.
                if (uniqueIndex + length > capacity) { break }
                if (length === 1) {
                    resolvedOffsets[uniqueIndex] = pendingOffsets[i]
                    resolvedLengths[uniqueIndex] = pendingLengths[i]
                    resolvedFlags[uniqueIndex] = 1
                } else {
                    resolvedOffsets.set(pendingOffsets.subarray(i, end), uniqueIndex)
                    resolvedLengths.set(pendingLengths.subarray(i, end), uniqueIndex)
                    resolvedFlags.fill(1, uniqueIndex, uniqueIndex + length)
                }
                i = end
            }
        }
        for (; i < count; ++i) {
            const uniqueIndex = pendingStart === null ? pendingIndexes[i] : pendingStart + i
            resolvedOffsets[uniqueIndex] = pendingOffsets[i]
            resolvedLengths[uniqueIndex] = pendingLengths[i]
            setResolvedTermContentPlanDictName(
                plan,
                uniqueIndex,
                Array.isArray(pendingDictNames) ? pendingDictNames[i] : pendingDictNames,
            )
            resolvedFlags[uniqueIndex] = 1
        }
    }
    /* eslint-enable @stylistic/semi */

    /* eslint-disable @stylistic/semi */
    /**
     * Publishes a fully checked consecutive reservation without per-row table
     * writes. The witness is local to this synchronous call. An unsupported or
     * invalid row leaves every table untouched so the scalar path preserves its
     * original partial-publication and error behavior.
     * @param {{indexes: Int32Array, active: boolean}|null} staged
     * @param {number[]|Uint32Array} hash1s
     * @param {number[]|Uint32Array} hash2s
     * @param {number[]|Float64Array} offsets
     * @param {number[]|Uint32Array} lengths
     * @param {number} dictNameId
     * @param {boolean} metadataValidated
     * @returns {boolean} Whether the complete range was published.
     */
    _tryPublishContiguousArtifactTermContentMetadata(staged, hash1s, hash2s, offsets, lengths, dictNameId, metadataValidated) {
        if (
            staged === null ||
            !(staged.indexes instanceof Int32Array) ||
            !(hash1s instanceof Uint32Array) ||
            !(hash2s instanceof Uint32Array) ||
            !(offsets instanceof Float64Array) ||
            !(lengths instanceof Uint32Array) ||
            !(staged.indexes.buffer instanceof ArrayBuffer) ||
            !(hash1s.buffer instanceof ArrayBuffer) ||
            !(hash2s.buffer instanceof ArrayBuffer) ||
            !(offsets.buffer instanceof ArrayBuffer) ||
            !(lengths.buffer instanceof ArrayBuffer)
        ) {
            return false
        }
        const count = offsets.length
        const firstIndex = staged.indexes[0]
        const endIndex = firstIndex + count
        if (
            count === 0 ||
            staged.indexes.length !== count ||
            hash1s.length < count || hash2s.length < count || lengths.length < count ||
            firstIndex < 0 ||
            endIndex > this._termEntryContentMetaStateTable.length ||
            endIndex > this._termEntryContentMetaHash1Table.length ||
            endIndex > this._termEntryContentMetaHash2Table.length ||
            endIndex > this._termEntryContentMetaLengthTable.length ||
            (this._termEntryContentMetaIdTable.length > 0 && endIndex > this._termEntryContentMetaIdTable.length) ||
            endIndex > this._termEntryContentMetaOffsetTable.length ||
            endIndex > this._termEntryContentMetaDictNameIdTable.length
        ) {
            return false
        }
        const indexes = staged.indexes
        const stateTable = this._termEntryContentMetaStateTable
        const hash1Table = this._termEntryContentMetaHash1Table
        const hash2Table = this._termEntryContentMetaHash2Table
        const lengthTable = this._termEntryContentMetaLengthTable
        // Caller-owned columns may be views into metadata storage. Scalar
        // publication interleaves its reads and writes; bulk operations require
        // every input to remain unchanged until all writes finish. Native arena
        // tables share one buffer but occupy disjoint byte ranges.
        const reads = [
            {values: indexes, start: 0},
            {values: hash1s, start: 0},
            {values: hash2s, start: 0},
            {values: offsets, start: 0},
            {values: lengths, start: 0},
            {values: hash1Table, start: firstIndex},
            {values: hash2Table, start: firstIndex},
            {values: lengthTable, start: firstIndex},
        ]
        const writes = [
            this._termEntryContentMetaIdTable,
            this._termEntryContentMetaOffsetTable,
            this._termEntryContentMetaDictNameIdTable,
            stateTable,
        ]
        for (let i = 0; i < writes.length; ++i) {
            const target = writes[i]
            if (target.length === 0) { continue }
            const targetStart = target.byteOffset + firstIndex * target.BYTES_PER_ELEMENT
            const targetEnd = target.byteOffset + endIndex * target.BYTES_PER_ELEMENT
            for (const {values, start} of reads) {
                if (values.buffer !== target.buffer) { continue }
                const inputStart = values.byteOffset + start * values.BYTES_PER_ELEMENT
                const inputEnd = inputStart + count * values.BYTES_PER_ELEMENT
                if (inputStart < targetEnd && targetStart < inputEnd) { return false }
            }
            for (let j = i + 1; j < writes.length; ++j) {
                const other = writes[j]
                if (other.buffer !== target.buffer) { continue }
                const otherStart = other.byteOffset + firstIndex * other.BYTES_PER_ELEMENT
                const otherEnd = other.byteOffset + endIndex * other.BYTES_PER_ELEMENT
                if (otherStart < targetEnd && targetStart < otherEnd) { return false }
            }
        }
        for (let i = 0; i < count; ++i) {
            const index = firstIndex + i
            const offset = offsets[i]
            const length = lengths[i]
            if (
                indexes[i] !== index ||
                stateTable[index] !== TERM_CONTENT_META_SLOT_PENDING ||
                hash1Table[index] !== hash1s[i] || hash2Table[index] !== hash2s[i] ||
                lengthTable[index] !== length ||
                (!metadataValidated && (
                    !Number.isSafeInteger(offset) || offset < 0 || length >= TERM_CONTENT_META_U32_NULL
                ))
            ) {
                return false
            }
        }
        this._termEntryContentMetaIdTable.fill(0, firstIndex, endIndex)
        this._termEntryContentMetaOffsetTable.set(offsets, firstIndex)
        this._termEntryContentMetaDictNameIdTable.fill(dictNameId, firstIndex, endIndex)
        stateTable.fill(TERM_CONTENT_META_SLOT_PUBLISHED, firstIndex, endIndex)
        this._termEntryContentMetaHashPairPendingCount -= count
        this._termEntryContentMetaHashPairCount += count
        return true
    }

    /* eslint-enable @stylistic/semi */

    /**
     * Publishes persisted offsets to rows and to the in-memory dedup index.
     * @param {{count: number, contentOffsets: Float64Array, contentLengths: Uint32Array, resolvedContentDictNames: string|(string|null)[], pendingRowToUniqueIndex: Int32Array|null, pendingContentBytes: Uint8Array[], pendingContentHash1s: number[]|Uint32Array, pendingContentHash2s: number[]|Uint32Array, pendingOffsets: number[]|Float64Array, pendingLengths: number[]|Uint32Array, pendingResolvedDictNames: string|string[], pendingContentSpans: {buffer: Uint8Array, offsets: Uint32Array, lengths: Uint32Array}|null, contentDedupPlan?: ArtifactTermContentDedupPlan|null, contentUniqueIndexList?: Uint32Array, stagedContentMetadata?: {indexes: Int32Array, active: boolean, collisionEntries?: Array<{key: string, meta: {id: number, offset: number, length: number, dictName: string, signature1?: number, signature2?: number, signature3?: number}}>}|null, importMetrics?: Record<string, number>, metadataValidated?: boolean, useResolvedContentReferences?: boolean, publishGlobalMetadata?: boolean}} state
     * @returns {string|(string|null)[]}
     * @throws {Error} If dedup projections or persisted metadata are invalid.
     */
    _publishArtifactTermContentMetadata(state) {
        const {
            count,
            contentOffsets,
            contentLengths,
            pendingRowToUniqueIndex,
            pendingContentBytes,
            pendingContentHash1s,
            pendingContentHash2s,
            pendingOffsets,
            pendingLengths,
            pendingResolvedDictNames,
            pendingContentSpans,
            contentDedupPlan = null,
            contentUniqueIndexList,
            stagedContentMetadata = null,
            importMetrics = null,
            metadataValidated = false,
            useResolvedContentReferences = false,
            publishGlobalMetadata = true,
        } = state;
        let {resolvedContentDictNames} = state;
        /**
         * @param {number} fillUntil
         * @returns {(string|null)[]}
         */
        const ensureResolvedContentDictNamesArray = (fillUntil) => (
            resolvedContentDictNames = expandUniformContentDictNames(resolvedContentDictNames, count, fillUntil)
        );
        const projectionStart = importMetrics === null ? 0 : safePerformance.now();
        if (pendingRowToUniqueIndex === null) {
            if (
                contentDedupPlan === null ||
                !(contentUniqueIndexList instanceof Uint32Array) ||
                contentUniqueIndexList.length < count
            ) {
                throw new Error('Artifact term content dedupe plan projection is unavailable');
            }
            if (useResolvedContentReferences) {
                resolvedContentDictNames = resolveArtifactTermContentPlanDictNames(
                    contentDedupPlan,
                    contentUniqueIndexList,
                    count,
                );
            } else {
                for (let i = 0; i < count; ++i) {
                    const uniqueIndex = contentUniqueIndexList[i];
                    if (contentDedupPlan.resolvedFlags[uniqueIndex] !== 1) {
                        throw new Error(`Artifact term content unique index ${uniqueIndex} was not published`);
                    }
                    contentOffsets[i] = contentDedupPlan.resolvedOffsets[uniqueIndex];
                    contentLengths[i] = contentDedupPlan.resolvedLengths[uniqueIndex];
                    const resolvedContentDictName = getResolvedTermContentPlanDictName(contentDedupPlan, uniqueIndex);
                    if (Array.isArray(resolvedContentDictNames)) {
                        resolvedContentDictNames[i] = resolvedContentDictName;
                    } else if (resolvedContentDictName !== resolvedContentDictNames) {
                        ensureResolvedContentDictNamesArray(i)[i] = resolvedContentDictName;
                    }
                }
            }
        } else {
            for (let i = 0; i < count; ++i) {
                const pendingIndex = pendingRowToUniqueIndex[i];
                if (pendingIndex < 0) { continue; }
                contentOffsets[i] = pendingOffsets[pendingIndex];
                contentLengths[i] = pendingLengths[pendingIndex];
                const resolvedContentDictName = Array.isArray(pendingResolvedDictNames) ?
                    pendingResolvedDictNames[pendingIndex] :
                    pendingResolvedDictNames;
                if (Array.isArray(resolvedContentDictNames)) {
                    resolvedContentDictNames[i] = resolvedContentDictName;
                } else if (resolvedContentDictName !== resolvedContentDictNames) {
                    ensureResolvedContentDictNamesArray(i)[i] = resolvedContentDictName;
                }
            }
        }
        if (importMetrics !== null) {
            importMetrics.contentMetadataProjectionMs += safePerformance.now() - projectionStart;
        }
        // The complete-group diagnostic keeps the parser's exact references,
        // but never publishes global hash slots or retains source-cache slabs.
        if (!publishGlobalMetadata) {
            if (
                metadataValidated &&
                pendingContentSpans !== null &&
                pendingLengths === pendingContentSpans.lengths &&
                pendingOffsets.length === pendingLengths.length
            ) {
                return resolvedContentDictNames;
            }
            // Preserve the persisted-coordinate validation normally performed
            // while publishing staged hash slots, without allocating a table.
            for (let i = 0; i < pendingOffsets.length; ++i) {
                const offset = pendingOffsets[i];
                const length = pendingLengths[i];
                if (!metadataValidated && (!Number.isSafeInteger(offset) || offset < 0)) {
                    throw new RangeError(`Invalid term content metadata offset: ${offset}`);
                }
                if (
                    (!metadataValidated && (
                        !Number.isSafeInteger(length) || length < 0 || length >= TERM_CONTENT_META_U32_NULL
                    )) ||
                    pendingContentSpans === null || pendingContentSpans.lengths[i] !== length
                ) {
                    throw new RangeError(`Invalid staged term content metadata length: ${length}`);
                }
            }
            return resolvedContentDictNames;
        }
        const indexPublishStart = importMetrics === null ? 0 : safePerformance.now();
        const uniformPendingDictName = Array.isArray(pendingResolvedDictNames) ? null : pendingResolvedDictNames;
        const uniformPendingDictNameId = uniformPendingDictName === null ?
            -1 :
            this._internTermEntryContentMetaDictName(uniformPendingDictName);
        /* eslint-disable @stylistic/semi */
        const publishedContiguous = typeof uniformPendingDictName === 'string' && this._tryPublishContiguousArtifactTermContentMetadata(
            stagedContentMetadata,
            pendingContentHash1s,
            pendingContentHash2s,
            pendingOffsets,
            pendingLengths,
            uniformPendingDictNameId,
            metadataValidated,
        )
        /* eslint-enable @stylistic/semi */
        for (let i = publishedContiguous ? pendingOffsets.length : 0; i < pendingOffsets.length; ++i) {
            const dictName = uniformPendingDictName ?? pendingResolvedDictNames[i];
            const dictNameId = uniformPendingDictNameId >= 0 ?
                uniformPendingDictNameId :
                this._internTermEntryContentMetaDictName(dictName);
            const reservedIndex = stagedContentMetadata?.indexes[i] ?? -1;
            const stagedIndex = stagedContentMetadata === null ?
                -1 :
                this._resolveStagedArtifactTermContentIndex(
                    stagedContentMetadata,
                    i,
                    pendingContentHash1s[i],
                    pendingContentHash2s[i],
                );
            if (stagedIndex >= 0) {
                const offset = pendingOffsets[i];
                const length = pendingLengths[i];
                if (!metadataValidated && (!Number.isSafeInteger(offset) || offset < 0)) {
                    throw new RangeError(`Invalid term content metadata offset: ${offset}`);
                }
                if (
                    (!metadataValidated && (
                        !Number.isSafeInteger(length) ||
                        length < 0 ||
                        length >= TERM_CONTENT_META_U32_NULL
                    )) ||
                    this._termEntryContentMetaLengthTable[stagedIndex] !== length
                ) {
                    throw new RangeError(`Invalid staged term content metadata length: ${length}`);
                }
                this._termEntryContentMetaIdTable[stagedIndex] = 0;
                this._termEntryContentMetaOffsetTable[stagedIndex] = offset;
                this._termEntryContentMetaDictNameIdTable[stagedIndex] = dictNameId;
                this._termEntryContentMetaStateTable[stagedIndex] = TERM_CONTENT_META_SLOT_PUBLISHED;
                --this._termEntryContentMetaHashPairPendingCount;
                ++this._termEntryContentMetaHashPairCount;
                continue;
            }
            const contentBytes = pendingContentSpans === null ?
                pendingContentBytes[i] :
                pendingContentSpans.buffer;
            const contentByteOffset = pendingContentSpans === null ?
                0 :
                pendingContentSpans.offsets[i];
            if (stagedContentMetadata !== null && reservedIndex < 0) {
                const collisionEntry = this._appendStagedTermEntryContentMetaCollision(
                    pendingContentHash1s[i],
                    pendingContentHash2s[i],
                    pendingOffsets[i],
                    pendingLengths[i],
                    dictName,
                    contentBytes,
                    contentByteOffset,
                );
                (stagedContentMetadata.collisionEntries ??= []).push(collisionEntry);
                continue;
            }
            this._insertTermEntryContentMetaByHashPairFast(
                pendingContentHash1s[i],
                pendingContentHash2s[i],
                pendingOffsets[i],
                pendingLengths[i],
                dictName,
                dictNameId,
                contentBytes,
                contentByteOffset,
            );
        }
        const recentSourceCacheStart = importMetrics === null ? 0 : safePerformance.now();
        const recentSourceCacheBytes = this._cacheRecentPublishedTermContentSources(
            stagedContentMetadata,
            pendingContentSpans,
            importMetrics,
            publishedContiguous,
        );
        if (importMetrics !== null) {
            importMetrics.dedupRecentSourceCacheMs += safePerformance.now() - recentSourceCacheStart;
            importMetrics.dedupRecentSourceCacheBytes += recentSourceCacheBytes;
            importMetrics.contentMetadataIndexPublishMs += safePerformance.now() - indexPublishStart;
        }
        return resolvedContentDictNames;
    }

    /**
     * @param {string|(string|null)[]} contentDictNames
     * @returns {string|(string|null)[]}
     */
    _compactUniformContentDictNames(contentDictNames) {
        if (!Array.isArray(contentDictNames) || contentDictNames.length === 0) { return contentDictNames; }
        const first = contentDictNames[0];
        if (typeof first !== 'string') { return contentDictNames; }
        for (let i = 1; i < contentDictNames.length; ++i) {
            if (contentDictNames[i] !== first) { return contentDictNames; }
        }
        return first;
    }

    /**
     * Keeps parser-owned row-to-unique references intact so record encoding can
     * consume resolved offsets without a separate row-level projection.
     * @param {ArtifactTermRecordChunk} chunk
     * @param {Map<string, import('./term-lookup-index-preparation.js').PreparedTermLookupIndex>|null} preparedLookupIndexes
     * @param {ArtifactTermContentDedupPlan|null} contentDedupPlan
     * @param {boolean} useResolvedContentReferences
     * @param {import('./term-record-packed-fields.js').PrecompressedPackedRecordFields|null} [precompressedRecordFields=null]
     * @param {Float64Array|null} [overrideOffsets=null]
     * @param {Map<string, import('./term-record-packed-fields.js').PrecompressedPackedRecordFields>|null} [precompressedRecordFieldsBySegment=null]
     * @param {boolean} [boundedInlineColumnar=false]
     * @returns {ArtifactTermRecordChunk}
     */
    _createResolvedArtifactTermRecordChunk(
        chunk,
        preparedLookupIndexes,
        contentDedupPlan,
        useResolvedContentReferences,
        precompressedRecordFields = null,
        overrideOffsets = null,
        precompressedRecordFieldsBySegment = null,
        boundedInlineColumnar = false,
    ) {
        if (
            useResolvedContentReferences &&
            contentDedupPlan !== null &&
            chunk.contentUniqueIndexList instanceof Uint32Array
        ) {
            return createArtifactTermRecordChunkWithResolvedContent(
                chunk,
                chunk.contentUniqueIndexList,
                overrideOffsets ?? contentDedupPlan.resolvedOffsets,
                contentDedupPlan.resolvedLengths,
                preparedLookupIndexes,
                precompressedRecordFields,
                precompressedRecordFieldsBySegment,
                boundedInlineColumnar,
            );
        }
        return preparedLookupIndexes === null ? chunk : {...chunk, preparedLookupIndexes};
    }

    /**
     * @param {ArtifactTermRecordChunk} chunk
     * @param {Float64Array} contentOffsets
     * @param {Uint32Array} contentLengths
     * @param {string|(string|null)[]} resolvedContentDictNames
     * @param {Record<string, number>} importMetrics
     * @returns {Promise<void>}
     */
    async _appendResolvedArtifactTermRecords(chunk, contentOffsets, contentLengths, resolvedContentDictNames, importMetrics) {
        const metrics = await this._termRecordStore.appendBatchFromArtifactChunkResolvedContent(
            chunk,
            contentOffsets,
            contentLengths,
            resolvedContentDictNames,
        );
        importMetrics.termRecordBuildMs += metrics.buildRecordsMs;
        importMetrics.termRecordEncodeMs += metrics.encodeMs;
        importMetrics.termRecordWriteMs += metrics.appendWriteMs;
        importMetrics.termRecordInternMs += metrics.internMs ?? 0;
        importMetrics.termRecordPackLengthsMs += metrics.packLengthsMs ?? 0;
        importMetrics.termRecordHeapCopyMs += metrics.heapCopyMs ?? 0;
        importMetrics.termRecordFieldEncodeMs += metrics.recordFieldEncodeMs ?? 0;
        importMetrics.termRecordValidationMs += metrics.validationMs ?? 0;
        importMetrics.termLookupIndexEncodeMs += metrics.lookupIndexEncodeMs ?? 0;
        if (this._deferTermsVirtualTableSync || this._isBulkImportInProgress()) {
            this._termsVirtualTableDirty = true;
            return;
        }
        const tTermsVtabInsertStart = safePerformance.now();
        await this._insertTermRowsIntoVirtualTable(chunk.rowCount);
        importMetrics.termsVtabInsertMs += safePerformance.now() - tTermsVtabInsertStart;
    }

    /** */
    _pruneOrphanTermEntryContent() {
        const db = this._requireDb();
        db.exec(`
            DELETE FROM termEntryContent
            WHERE id NOT IN (
                SELECT DISTINCT entryContentId
                FROM terms
                WHERE entryContentId IS NOT NULL
            )
        `);
    }

    // Parent-Worker API

    /**
     * @param {MessagePort} port
     * @param {(() => (() => void))|null} [foregroundStarted]
     */
    async connectToDatabaseWorker(port, foregroundStarted = null) {
        if (this._worker !== null) {
            this._worker.postMessage({action: 'connectToDatabaseWorker'}, [port]);
            return;
        }

        port.onmessage = (/** @type {MessageEvent<import('dictionary-database').ApiMessageAny>} */ event) => {
            const {action, params} = event.data;
            const release = foregroundStarted?.();
            return invokeApiMapHandler(this._apiMap, action, params, [port], () => release?.(), release);
        };
        port.onmessageerror = (event) => {
            const error = new ExtensionError('DictionaryDatabase: Error receiving message from main thread');
            error.data = event;
            log.error(error);
        };
    }

    /** @type {import('dictionary-database').ApiHandler<'drawMedia'>} */
    _onDrawMedia(params, port) {
        return this.drawMedia(params.requests, port).catch((error) => { log.error(error); });
    }

    // Private

    /**
     * @returns {Promise<FileSystemDirectoryHandle|null>}
     */
    async _getDictionaryPurgeRoot() {
        if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') { return null; }
        return await navigator.storage.getDirectory();
    }

    /**
     * @returns {Promise<boolean>} Whether a previously authorized purge was completed.
     */
    async _resumePersistentDictionaryPurge() {
        const root = await this._getDictionaryPurgeRoot();
        if (root === null) { return false; }
        try {
            await root.getFileHandle(DICTIONARY_PURGE_MARKER);
        } catch (error) {
            if ((error instanceof DOMException || error instanceof Error) && error.name === 'NotFoundError') { return false; }
            throw error;
        }
        // The guarded open has checked SQLite before any payload removal.
        // Release its VFS ownership before deleting the files.
        this._requireDb().close();
        this._db = null;
        this._staticPragmasAppliedDb = null;
        await this._finishPersistentDictionaryPurge(root);
        return true;
    }

    /**
     * SQLite owns the references to the payload files. Wipe it before deleting
     * those files and retain the marker until every cleanup operation succeeds.
     * @param {FileSystemDirectoryHandle} root
     * @returns {Promise<boolean>}
     */
    async _finishPersistentDictionaryPurge(root) {
        const result = await deleteOpfsDatabaseFiles();
        const errors = await this._collectPersistentStoreResetErrors();
        if (errors.length === 1) { throw errors[0]; }
        if (errors.length > 1) { throw new AggregateError(errors, 'Failed to reset dictionary payloads'); }
        await this._importJournal.clear();
        await root.removeEntry(DICTIONARY_PURGE_MARKER);
        return result;
    }

    /**
     * Opens and checks the persisted format before reading or mutating payload files.
     * @returns {Promise<void>}
     */
    async _openSupportedDictionaryConnection() {
        try {
            this._db = await openOpfsDatabase('DictionaryDatabase._openConnection');
            this._staticPragmasAppliedDb = null;
        } catch (error) {
            const diagnostics = getLastOpenStorageDiagnostics();
            const message = (error instanceof Error) ? error.message : String(error);
            throw new Error(`Dictionary database open failed: ${message}. diagnostics=${JSON.stringify(diagnostics)}`);
        }
        this._usesFallbackStorage = didLastOpenUseFallbackStorage();
        this._openStorageDiagnostics = getLastOpenStorageDiagnostics();
        const installedSchemaVersion = this._getSupportedInstalledSchemaVersion();
        const db = this._requireDb();
        const hasContentState = db.selectValue(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'termContentStorageState'",
        ) === 1;
        const committedContent = hasContentState ?
            db.selectObject('SELECT activeEpoch, logicalHighWater FROM termContentStorageState WHERE singleton = 1') :
            void 0;
        const storageEpoch = this._asNumber(committedContent?.activeEpoch, 0);
        if (!Number.isSafeInteger(storageEpoch) || storageEpoch < 0 ||
        (storageEpoch > 0 && installedSchemaVersion < ONLINE_CONTENT_DICTIONARY_SCHEMA_VERSION) ||
        (storageEpoch === 0 && installedSchemaVersion === ONLINE_CONTENT_DICTIONARY_SCHEMA_VERSION)) {
            throw new Error('Dictionary schema version and immutable content root disagree');
        }
        return {storageEpoch, logicalHighWater: this._asNumber(committedContent?.logicalHighWater, -1)};
    }

    /**
     * @returns {Promise<void>}
     */
    async _openConnection() {
        this._sqlite3 = await getSqlite3();
        let committedContent = await this._openSupportedDictionaryConnection();
        if (await this._resumePersistentDictionaryPurge()) {
            committedContent = await this._openSupportedDictionaryConnection();
        }
        // An interrupted rollback can leave gaps among unpublished segments.
        // Reconcile its journal before preparing the corresponding store.
        await this._recoverInterruptedImportSession(committedContent);
        await (committedContent.storageEpoch > 0 ? this._termContentStore.activateCommittedRoot(committedContent) : this._termContentStore.prepare());
        await this._termRecordStore.prepare();
        this._termContentBlockStore.clearCache();
        this._clearTermsVtabCursorState();
        this._termsVtabModuleRegistered = false;

        this._applyRuntimePragmas();

        await this._initializeSchema();
        await this._runSchemaMigrations();
        this.getOnlineContentStorageState();
        this._restoreTermRecordDictionaryHealth();
        if (!this._hasUnresolvedImportJournal()) {
            try {
                await this._generationMediaStore.removeOrphans(new Set(this._termRecordGenerationByStorage.values()));
            } catch (error) {
                reportDiagnostics('dictionary-generation-media-orphan-cleanup-failed', {error: toError(error).message});
            }
        }
    }

    /**
     * @param {{storageEpoch: number, logicalHighWater: number}|null} [committedContent] SQLite state before store activation on startup.
     */
    async _recoverInterruptedImportSession(committedContent = null) {
        const db = this._requireDb();
        let record = null;
        try {
            record = await this._importJournal.read();
        } catch (error) {
            this._importJournalRecoveryPending = true;
            reportDiagnostics('dictionary-import-journal-invalid', {error: toError(error).message});
            throw new Error(`Cannot safely recover invalid dictionary import journal: ${toError(error).message}`);
        }
        if (record !== null) {
            const published = this._asNumber(db.selectValue(
                'SELECT 1 FROM dictionaryImportPublications WHERE sessionId = $sessionId LIMIT 1',
                {$sessionId: record.sessionId},
            ), 0) === 1;
            if (published && record.contentCheckpoint.version === 2) {
                const state = this.getOnlineContentStorageState();
                await this._termContentStore.adoptImportArena(record.contentCheckpoint, {
                    storageEpoch: state.epoch, logicalHighWater: state.logicalHighWater,
                });
            }
            if (!published) {
                // A persisted journal can pass JSON validation yet name an invalid
                // shard or require bytes that no longer exist. Check both stores
                // before either one truncates files or removes generation media.
                this._importJournalRecoveryPending = true;
                const checks = [];
                const checkpoint = record.contentCheckpoint;
                if (checkpoint.version === 2) {
                    const state = this.getOnlineContentStorageState();
                    if (state.epoch === 0 || state.epoch !== checkpoint.storageEpoch ||
                    state.logicalHighWater !== checkpoint.logicalHighWater ||
                    db.selectValue(
                        'SELECT 1 FROM termContentStorageFiles WHERE instr(path, ?) = 1 LIMIT 1',
                        [`${ARENA_DIRECTORY}/${checkpoint.arenaNamespace}/`],
                    ) === 1) {
                        throw new Error('Import checkpoint conflicts with committed content storage');
                    }
                } else {
                    const length = checkpoint.segments.reduce((sum, segment) => sum + segment.fileLength, 0);
                    if ((committedContent?.storageEpoch ?? 0) > 0 || this._onlineContentSnapshots !== null ||
                    !Number.isSafeInteger(length) || length < (committedContent?.logicalHighWater ?? 0)) {
                        throw new Error('Legacy import checkpoint would discard committed content');
                    }
                    if (checkpoint.segments.length > 0) {
                        checks.push(this._termContentStore.verifyImportCheckpoint(checkpoint));
                    }
                }
                if (record.recordCheckpoint.shards.length > 0) {
                    checks.push(this._termRecordStore.verifyImportCheckpoint(record.recordCheckpoint));
                }
                if (checks.length > 0) { await joinPromises(checks); }
                const rollbackResults = await Promise.allSettled([
                    this._termContentStore.rollbackImportSession(record.contentCheckpoint),
                    this._termRecordStore.rollbackImportSession(record.recordCheckpoint),
                    this._generationMediaStore.remove(record.sessionId),
                ]);
                const rollbackErrors = rollbackResults
                    .filter((result) => result.status === 'rejected')
                    .map((result) => toError(result.reason));
                if (rollbackErrors.length === 1) {
                    this._importJournalRecoveryPending = true;
                    throw rollbackErrors[0];
                }
                if (rollbackErrors.length > 1) {
                    this._importJournalRecoveryPending = true;
                    throw new AggregateError(
                        rollbackErrors,
                        'Failed to recover interrupted dictionary import storage',
                    );
                }
            }
            try {
                await this._importJournal.clear();
                this._bulkImportJournalRecord = null;
            } catch (error) {
                this._importJournalRecoveryPending = true;
                reportDiagnostics('dictionary-import-journal-clear-failed', {
                    sessionId: record.sessionId,
                    published,
                    error: toError(error).message,
                });
                return;
            }
            reportDiagnostics('dictionary-import-session-recovered', {
                sessionId: record.sessionId,
                action: published ? 'kept-published-data' : 'rolled-back-unpublished-data',
            });
            this._deleteImportPublicationMarkerBestEffort(record.sessionId);
        }
        this._importJournalRecoveryPending = false;
    }

    /**
     * Releases resources acquired before prepare() failed so callers can retry
     * opening without constructing a replacement DictionaryDatabase.
     * @param {boolean} preserveBulkImportLifecycle
     * @returns {Promise<Error[]>}
     */
    async _cleanupAfterPrepareFailure(preserveBulkImportLifecycle = false) {
        /** @type {Error[]} */
        const errors = [];
        const sessionResults = await Promise.allSettled([
            this._termContentStore.endImportSession(),
            this._termRecordStore.endImportSession(),
        ]);
        for (const result of sessionResults) {
            if (result.status === 'rejected') {
                errors.push(toError(result.reason));
            }
        }
        this._releaseRuntimeConnection(errors);
        if (!preserveBulkImportLifecycle) {
            this._endBulkImportLifecycle();
        }
        this._bulkImportTransactionOpen = false;
        this._bulkImportJournalRecord = null;
        this._deferTermsVirtualTableSync = false;
        this._termsVirtualTableDirty = false;
        return errors;
    }

    /**
     * Publication markers are recovery hints, not live database state. Failing
     * to remove one must not prevent the extension backend from starting.
     * @param {string} sessionId
     */
    _deleteImportPublicationMarkerBestEffort(sessionId) {
        try {
            this._requireDb().exec({
                sql: 'DELETE FROM dictionaryImportPublications WHERE sessionId = ?',
                bind: [sessionId],
            });
        } catch (error) {
            reportDiagnostics('dictionary-import-publication-cleanup-failed', {
                sessionId,
                error: toError(error).message,
            });
        }
    }

    /** */
    async _initializeSchema() {
        const db = this._requireDb();
        db.exec(BASE_DICTIONARY_SCHEMA_SQL);
        this._migrateDictionaryStorageHealthSchema();
        this._initializeOnlineContentSchema();
        this._seedTermContentStorageState();
        await this._ensureTermsVirtualTable();
        await this._migrateTermsContentSchema();
        await this._migrateMediaSchema();
        if (!this._enableSqliteSecondaryIndexes) {
            for (const dropIndexSql of this._createDropIndexesSql()) {
                db.exec(dropIndexSql);
            }
        }
        for (const createIndexSql of this._createIndexesSql()) {
            db.exec(createIndexSql);
        }
    }

    /** Creates additive metadata independently of the base schema setup order. */
    _initializeOnlineContentSchema() {
        const db = this._requireDb();
        db.exec(ONLINE_CONTENT_SCHEMA_SQL);
        const columns = db.selectObjects('PRAGMA table_info(termContentOptimizationJobs)');
        if (!columns.some((column) => column.name === 'checkpointVersion')) {
            db.exec('ALTER TABLE termContentOptimizationJobs ADD COLUMN checkpointVersion INTEGER NOT NULL DEFAULT 0');
        }
        if (!columns.some((column) => column.name === 'allocationPages')) {
            db.exec('ALTER TABLE termContentOptimizationJobs ADD COLUMN allocationPages INTEGER');
        }
    }

    /**
     * Existing OPFS content stays the implicit legacy root. This row only
     * establishes the additive publication cursor; it does not scan file data.
     */
    _seedTermContentStorageState() {
        const db = this._requireDb();
        const logicalHighWater = this._termContentStore.getLogicalLength();
        db.exec(`
            INSERT OR IGNORE INTO termContentStorageRoots
                (rootId, epoch, logicalHighWater, state, manifestJson, createdAt)
            VALUES ('legacy-root-v0', 0, ${logicalHighWater}, 'active', '{"version":1,"legacy":true}', 0)
        `);
        db.exec({
            sql: `
            INSERT OR IGNORE INTO termContentStorageState
                (singleton, activeEpoch, logicalHighWater, activeRootId)
            VALUES (1, 0, $logicalHighWater, 'legacy-root-v0')
            `,
            bind: {$logicalHighWater: logicalHighWater},
        });
        // Legacy imports may have advanced the immutable stream since the
        // epoch-0 cursor was first seeded. Never overwrite a published v1 root.
        db.exec({
            sql: `UPDATE termContentStorageRoots SET logicalHighWater = $logicalHighWater
                WHERE rootId = 'legacy-root-v0' AND state = 'active'
                    AND EXISTS (SELECT 1 FROM termContentStorageState
                        WHERE singleton = 1 AND activeRootId = 'legacy-root-v0')`,
            bind: {$logicalHighWater: logicalHighWater},
        });
        db.exec({
            sql: `UPDATE termContentStorageState SET logicalHighWater = $logicalHighWater
                WHERE singleton = 1 AND activeRootId = 'legacy-root-v0'`,
            bind: {$logicalHighWater: logicalHighWater},
        });
    }

    /** Additive metadata migration; never rewrites or removes dictionary files. */
    _migrateDictionaryStorageHealthSchema() {
        const db = this._requireDb();
        const columns = db.selectObjects('PRAGMA table_info(dictionaryStorageHealth)');
        if (!columns.some((column) => column.name === 'generationId')) {
            db.exec('ALTER TABLE dictionaryStorageHealth ADD COLUMN generationId TEXT');
        }
    }

    /**
     * @returns {number}
     * @throws {Error} If installed storage is invalid or belongs to a newer build.
     */
    _getSupportedInstalledSchemaVersion() {
        const installedSchemaVersion = this._asNumber(this._requireDb().selectValue('PRAGMA user_version'), -1);
        if (!Number.isSafeInteger(installedSchemaVersion) || installedSchemaVersion < 0) {
            throw new Error('Dictionary storage schema version is invalid');
        }
        if (installedSchemaVersion > MAX_SUPPORTED_DICTIONARY_SCHEMA_VERSION) {
            reportDiagnostics('dictionary-schema-migration-skipped', {
                reason: 'newer-installed-version',
                installedSchemaVersion,
                currentSchemaVersion: MAX_SUPPORTED_DICTIONARY_SCHEMA_VERSION,
            });
            throw new Error(`Dictionary storage schema ${installedSchemaVersion} is newer than this build supports (${MAX_SUPPORTED_DICTIONARY_SCHEMA_VERSION}). Update Manabitan before opening these dictionaries.`);
        }
        return installedSchemaVersion;
    }

    /**
     * Advances the format gate in the transaction that publishes its references.
     * Online roots and packed media cannot lower an existing record-field gate.
     * @param {number} requiredVersion
     */
    _raiseDictionaryStorageVersion(requiredVersion) {
        const installedVersion = this._getSupportedInstalledSchemaVersion();
        if (installedVersion < requiredVersion) {
            this._requireDb().exec(`PRAGMA user_version = ${requiredVersion}`);
        }
    }

    /** */
    async _runSchemaMigrations() {
        const db = this._requireDb();
        const installedSchemaVersion = this._getSupportedInstalledSchemaVersion();
        if (installedSchemaVersion < CURRENT_DICTIONARY_SCHEMA_VERSION) {
            // Migration resets invalidate rollback checkpoints. Reconcile and
            // durably release their ownership before removing any payload files.
            await this._recoverInterruptedImportSession();
            this._assertImportJournalReleasedForMutation();
        }
        let currentSchemaVersion = installedSchemaVersion;
        let migrationCount = 0;
        while (currentSchemaVersion < CURRENT_DICTIONARY_SCHEMA_VERSION) {
            // Versions 1 and 3–10 all perform the same inventory-preserving
            // reset. Version 2 was a no-op. Stop at 10 so later migrations
            // still run individually, even on an unversioned database.
            const nextVersion = Math.max(10, currentSchemaVersion + 1);
            const migrationStart = safePerformance.now();
            const migrationSummary = await this._runSchemaMigrationToVersion(nextVersion);
            db.exec(`PRAGMA user_version = ${nextVersion}`);
            ++migrationCount;
            reportDiagnostics('dictionary-schema-migration-applied', {
                fromVersion: currentSchemaVersion,
                toVersion: nextVersion,
                elapsedMs: Math.max(0, safePerformance.now() - migrationStart),
                summary: migrationSummary,
            });
            currentSchemaVersion = nextVersion;
        }
        reportDiagnostics('dictionary-schema-migration-summary', {
            installedSchemaVersion,
            currentSchemaVersion,
            migrationCount,
        });
    }

    /**
     * @param {number} version
     * @returns {Promise<Record<string, number|string|boolean|null>>}
     */
    async _runSchemaMigrationToVersion(version) {
        switch (version) {
            case 10:
                return await this._wipeDictionaryDataForSchemaMigration('reset-dictionary-data-for-authoritative-term-containers');
            default:
                throw new Error(`Unhandled dictionary schema migration target version: ${version}`);
        }
    }

    /**
     * Reset incompatible payloads while retaining the inventory for reimport.
     * @param {string} migration
     * @returns {Promise<Record<string, number|string|boolean|null>>}
     */
    async _wipeDictionaryDataForSchemaMigration(migration) {
        const db = this._requireDb();
        const dictionariesBefore = this._asNumber(db.selectValue('SELECT COUNT(*) FROM dictionaries'), 0);
        const termMetaBefore = this._asNumber(db.selectValue('SELECT COUNT(*) FROM termMeta'), 0);
        const kanjiBefore = this._asNumber(db.selectValue('SELECT COUNT(*) FROM kanji'), 0);
        const kanjiMetaBefore = this._asNumber(db.selectValue('SELECT COUNT(*) FROM kanjiMeta'), 0);
        const tagMetaBefore = this._asNumber(db.selectValue('SELECT COUNT(*) FROM tagMeta'), 0);
        const mediaBefore = this._asNumber(db.selectValue('SELECT COUNT(*) FROM media'), 0);
        const termContentBefore = this._asNumber(db.selectValue('SELECT COUNT(*) FROM termEntryContent'), 0);
        const sharedGlossaryArtifactsBefore = this._asNumber(db.selectValue('SELECT COUNT(*) FROM sharedGlossaryArtifacts'), 0);
        const termRecordsBefore = this._termRecordStore.size;

        // Preserve the installed inventory so the existing reimport controls
        // and per-profile dictionary preferences survive a storage reset. Never
        // retain incomplete, malformed, or owned transient update summaries.
        const retainedDictionaries = [];
        for (const row of db.selectObjects('SELECT id, title, version, summaryJson FROM dictionaries ORDER BY id ASC')) {
            const title = this._asString(row.title);
            const summary = this._safeParseJson(this._asString(row.summaryJson), null);
            const version = this._asNumber(row.version, 0);
            if (
                title.length === 0 || summary === null || typeof summary !== 'object' || Array.isArray(summary) ||
                summary.title !== title || summary.importSuccess !== true ||
                (version !== 1 && version !== 3) || summary.version !== version ||
                isRecognizedTransientUpdateTitle(title, summary)
            ) { continue; }
            // Retained metadata describes unavailable old content, not a new
            // durable import publication that a reconnected client may accept.
            delete summary.storageImportOperationId;
            retainedDictionaries.push({id: row.id, title, version, summary});
        }
        // Read and validate the inventory before destructive storage I/O. A
        // metadata read failure must leave the old files available for retry.
        const resetErrors = await this._collectPersistentStoreResetErrors();
        if (resetErrors.length === 1) {
            throw resetErrors[0];
        }
        if (resetErrors.length > 1) {
            throw new AggregateError(resetErrors, 'Failed to reset dictionary storage for schema migration');
        }
        await this._beginImmediateTransaction(db);
        try {
            db.exec('DELETE FROM media');
            db.exec('DELETE FROM tagMeta');
            db.exec('DELETE FROM kanjiMeta');
            db.exec('DELETE FROM kanji');
            db.exec('DELETE FROM termMeta');
            db.exec('DELETE FROM termEntryContent');
            db.exec('DELETE FROM sharedGlossaryArtifacts');
            db.exec('DELETE FROM dictionaryStorageHealth');
            db.exec('DELETE FROM termGlossaryTokens');
            db.exec('DELETE FROM termGlossarySearchTerms');
            db.exec('DELETE FROM dictionaryGlossarySearchIndex');
            db.exec('DELETE FROM dictionaries');
            for (const {id, title, version, summary} of retainedDictionaries) {
                db.exec({
                    sql: 'INSERT INTO dictionaries (id, title, version, summaryJson) VALUES (?, ?, ?, ?)',
                    bind: [id, title, version, JSON.stringify(summary)],
                });
                db.exec({
                    sql: 'INSERT INTO dictionaryStorageHealth (title, generationId, reason) VALUES (?, ?, ?)',
                    bind: [title, this._getSummaryStorageGenerationId(summary, title), DICTIONARY_STORAGE_UPGRADE_REASON],
                });
            }
            const hasOnlineStorageRootsTable = this._asNumber(
                db.selectValue("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'termContentStorageRoots'"),
                0,
            ) > 0;
            const hasOnlineStorageStateTable = this._asNumber(
                db.selectValue("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'termContentStorageState'"),
                0,
            ) > 0;
            if (hasOnlineStorageRootsTable && hasOnlineStorageStateTable) {
                db.exec(
                    `UPDATE termContentStorageRoots SET logicalHighWater = 0
                        WHERE rootId = 'legacy-root-v0' AND state = 'active'
                            AND EXISTS (SELECT 1 FROM termContentStorageState
                                WHERE singleton = 1 AND activeRootId = 'legacy-root-v0')`,
                );
                db.exec(
                    `UPDATE termContentStorageState SET logicalHighWater = 0
                        WHERE singleton = 1 AND activeRootId = 'legacy-root-v0'`,
                );
            }
            db.exec('COMMIT');
        } catch (e) {
            try { db.exec('ROLLBACK'); } catch (_) { /* NOP */ }
            throw e;
        }

        this._clearBulkImportRuntimeCaches();
        this._clearSharedGlossaryArtifactCaches();
        this._termsVirtualTableDirty = false;
        this._deferTermsVirtualTableSync = false;

        return {
            migration,
            dictionariesBefore,
            termRecordsBefore,
            termContentBefore,
            termMetaBefore,
            kanjiBefore,
            kanjiMetaBefore,
            tagMetaBefore,
            mediaBefore,
            sharedGlossaryArtifactsBefore,
            retainedDictionaryCount: retainedDictionaries.length,
        };
    }

    /**
     * @returns {string[]}
     */
    _createIndexesSql() {
        return createDictionaryIndexesSql(this._enableSqliteSecondaryIndexes);
    }

    /**
     * @returns {string[]}
     */
    _createDropIndexesSql() {
        return createDropDictionaryIndexesSql();
    }

    /**
     * Ensures terms are represented by a SQLite virtual table while record payload metadata remains external.
     */
    async _ensureTermsVirtualTable() {
        const db = this._requireDb();
        this._registerTermsVirtualTableModule();
        const termsEntry = db.selectObject('SELECT type, sql FROM sqlite_master WHERE name = \'terms\'');
        const termsType = typeof termsEntry === 'undefined' ? '' : this._asString(termsEntry.type);
        const termsSql = typeof termsEntry === 'undefined' ? '' : this._asString(termsEntry.sql).toUpperCase();
        const isVirtualTerms = termsSql.startsWith('CREATE VIRTUAL TABLE');
        if (termsType === 'table' && !isVirtualTerms) {
            await this._migrateLegacyTermsTableToExternalStore();
            db.exec('DROP TABLE terms');
        } else if (isVirtualTerms && !termsSql.includes('MANABITAN_TERMS')) {
            db.exec('DROP TABLE terms');
        }
        db.exec(`
            CREATE VIRTUAL TABLE IF NOT EXISTS terms USING manabitan_terms(
                dictionary,
                expression,
                reading,
                expressionReverse,
                readingReverse,
                entryContentId,
                entryContentOffset,
                entryContentLength,
                entryContentDictName,
                definitionTags,
                termTags,
                rules,
                score,
                glossaryJson,
                sequence
            )
        `);
        this._termsVirtualTableDirty = false;
    }

    /**
     * Ensures the SQLite vtable projection matches the external term record store.
     * @returns {Promise<void>}
     */
    async _syncTermsVirtualTableFromRecordStore() {
        this._termsVirtualTableDirty = false;
    }

    /** */
    async _migrateLegacyTermsTableToExternalStore() {
        if (!this._termRecordStore.isEmpty()) {
            return;
        }
        const db = this._requireDb();
        const termsTableInfo = db.selectObjects('PRAGMA table_info(terms)');
        const termsColumns = new Set(termsTableInfo.map((row) => this._asString(row.name)));
        const hasEntryContentOffset = termsColumns.has('entryContentOffset');
        const hasEntryContentLength = termsColumns.has('entryContentLength');
        const hasEntryContentDictName = termsColumns.has('entryContentDictName');
        const hasEntryContentId = termsColumns.has('entryContentId');
        const entryContentOffsetExpr = hasEntryContentOffset ? 't.entryContentOffset' : (hasEntryContentId ? 'c.contentOffset' : '-1');
        const entryContentLengthExpr = hasEntryContentLength ? 't.entryContentLength' : (hasEntryContentId ? 'c.contentLength' : '-1');
        const entryContentDictNameExpr = hasEntryContentDictName ? 't.entryContentDictName' : (hasEntryContentId ? 'c.contentDictName' : '\'raw\'');
        const stmt = this._getCachedStatement(`
            SELECT
                t.dictionary AS dictionary,
                t.expression AS expression,
                t.reading AS reading,
                t.expressionReverse AS expressionReverse,
                t.readingReverse AS readingReverse,
                ${entryContentOffsetExpr} AS entryContentOffset,
                ${entryContentLengthExpr} AS entryContentLength,
                COALESCE(${entryContentDictNameExpr}, 'raw') AS entryContentDictName,
                t.score AS score,
                t.sequence AS sequence
            FROM terms t
            ${hasEntryContentId ? 'LEFT JOIN termEntryContent c ON c.id = t.entryContentId' : ''}
        `);
        stmt.reset(true);
        /** @type {{dictionary: string, expression: string, reading: string, expressionReverse: string|null, readingReverse: string|null, entryContentOffset: number, entryContentLength: number, entryContentDictName: string|null, score: number, sequence: number|null}[]} */
        let batch = [];
        while (stmt.step()) {
            const row = /** @type {import('core').SafeAny} */ (stmt.get({}));
            batch.push({
                dictionary: this._asString(row.dictionary),
                expression: this._asString(row.expression),
                reading: this._asString(row.reading),
                expressionReverse: this._asNullableString(row.expressionReverse) ?? null,
                readingReverse: this._asNullableString(row.readingReverse) ?? null,
                entryContentOffset: this._asNumber(row.entryContentOffset, -1),
                entryContentLength: this._asNumber(row.entryContentLength, -1),
                entryContentDictName: this._asNullableString(row.entryContentDictName),
                score: this._asNumber(row.score, 0),
                sequence: this._asNullableNumber(row.sequence) ?? null,
            });
            if (batch.length >= 4096) {
                await this._termRecordStore.appendBatch(batch);
                batch = [];
            }
        }
        if (batch.length > 0) {
            await this._termRecordStore.appendBatch(batch);
        }
    }

    /** */
    async _migrateTermsContentSchema() {
        const db = this._requireDb();
        const contentTableInfo = db.selectObjects('PRAGMA table_info(termEntryContent)');
        const hasContentZstd = contentTableInfo.some((row) => this._asString(row.name) === 'contentZstd');
        const hasContentOffset = contentTableInfo.some((row) => this._asString(row.name) === 'contentOffset');
        const hasContentLength = contentTableInfo.some((row) => this._asString(row.name) === 'contentLength');
        const hasContentDictName = contentTableInfo.some((row) => this._asString(row.name) === 'contentDictName');
        if (!hasContentZstd) {
            db.exec('ALTER TABLE termEntryContent ADD COLUMN contentZstd BLOB');
        }
        if (!hasContentDictName) {
            db.exec('ALTER TABLE termEntryContent ADD COLUMN contentDictName TEXT');
        }
        if (!hasContentOffset) {
            db.exec('ALTER TABLE termEntryContent ADD COLUMN contentOffset INTEGER');
        }
        if (!hasContentLength) {
            db.exec('ALTER TABLE termEntryContent ADD COLUMN contentLength INTEGER');
        }

        const termsEntry = db.selectObject('SELECT type, sql FROM sqlite_master WHERE name = \'terms\'');
        const termsSql = typeof termsEntry === 'undefined' ? '' : this._asString(termsEntry.sql).toUpperCase();
        const isVirtualTerms = termsSql.startsWith('CREATE VIRTUAL TABLE');
        if (typeof termsEntry === 'undefined' || this._asString(termsEntry.type) !== 'table' || isVirtualTerms) {
            return;
        }

        const tableInfo = db.selectObjects('PRAGMA table_info(terms)');
        const hasEntryContentId = tableInfo.some((row) => this._asString(row.name) === 'entryContentId');
        const hasEntryContentOffset = tableInfo.some((row) => this._asString(row.name) === 'entryContentOffset');
        const hasEntryContentLength = tableInfo.some((row) => this._asString(row.name) === 'entryContentLength');
        const hasEntryContentDictName = tableInfo.some((row) => this._asString(row.name) === 'entryContentDictName');
        if (!hasEntryContentId) { db.exec('ALTER TABLE terms ADD COLUMN entryContentId INTEGER'); }
        if (!hasEntryContentOffset) { db.exec('ALTER TABLE terms ADD COLUMN entryContentOffset INTEGER'); }
        if (!hasEntryContentLength) { db.exec('ALTER TABLE terms ADD COLUMN entryContentLength INTEGER'); }
        if (!hasEntryContentDictName) { db.exec('ALTER TABLE terms ADD COLUMN entryContentDictName TEXT'); }

        db.exec(`
            INSERT INTO termEntryContent(contentHash, rules, definitionTags, termTags, glossaryJson)
            SELECT
                '',
                COALESCE(t.rules, ''),
                COALESCE(t.definitionTags, ''),
                COALESCE(t.termTags, ''),
                COALESCE(t.glossaryJson, '[]')
            FROM terms t
            WHERE t.entryContentId IS NULL
        `);

        const contentRows = db.selectObjects('SELECT id, rules, definitionTags, termTags, glossaryJson FROM termEntryContent WHERE contentHash = \'\'');
        for (const row of contentRows) {
            const id = this._asNumber(row.id, -1);
            if (id <= 0) { continue; }
            const rules = this._asString(row.rules);
            const definitionTags = this._asString(row.definitionTags);
            const termTags = this._asString(row.termTags);
            const glossaryJson = this._asString(row.glossaryJson);
            const contentHash = this._hashEntryContent(this._serializeTermEntryContent(
                rules,
                definitionTags,
                termTags,
                this._safeParseJson(glossaryJson, []),
            ));
            db.exec({
                sql: 'UPDATE termEntryContent SET contentHash = $contentHash WHERE id = $id',
                bind: {$contentHash: contentHash, $id: id},
            });
        }

        db.exec(`
            UPDATE terms
            SET entryContentId = (
                SELECT c.id
                FROM termEntryContent c
                WHERE
                    c.rules = COALESCE(terms.rules, '') AND
                    c.definitionTags = COALESCE(terms.definitionTags, '') AND
                    c.termTags = COALESCE(terms.termTags, '') AND
                    c.glossaryJson = COALESCE(terms.glossaryJson, '[]')
                LIMIT 1
            )
            WHERE entryContentId IS NULL
        `);

        db.exec(`
            UPDATE terms
            SET
                entryContentOffset = (
                    SELECT c.contentOffset
                    FROM termEntryContent c
                    WHERE c.id = terms.entryContentId
                    LIMIT 1
                ),
                entryContentLength = (
                    SELECT c.contentLength
                    FROM termEntryContent c
                    WHERE c.id = terms.entryContentId
                    LIMIT 1
                ),
                entryContentDictName = (
                    SELECT c.contentDictName
                    FROM termEntryContent c
                    WHERE c.id = terms.entryContentId
                    LIMIT 1
                )
            WHERE
                entryContentId IS NOT NULL AND
                (entryContentOffset IS NULL OR entryContentOffset < 0 OR entryContentLength IS NULL OR entryContentLength <= 0)
        `);

        const externalizeRows = db.selectObjects(`
            SELECT id, contentZstd
            FROM termEntryContent
            WHERE
                contentZstd IS NOT NULL AND
                length(contentZstd) > 0 AND
                (contentOffset IS NULL OR contentOffset < 0 OR contentLength IS NULL OR contentLength <= 0)
        `);
        if (externalizeRows.length > 0) {
            const chunks = [];
            for (const row of externalizeRows) {
                const contentZstd = this._toUint8Array(row.contentZstd);
                if (contentZstd === null || contentZstd.byteLength <= 0) { continue; }
                chunks.push(contentZstd);
            }
            if (chunks.length > 0) {
                const spans = await this._termContentStore.appendBatch(chunks);
                let spanIndex = 0;
                for (const row of externalizeRows) {
                    const id = this._asNumber(row.id, -1);
                    const contentZstd = this._toUint8Array(row.contentZstd);
                    if (id <= 0 || contentZstd === null || contentZstd.byteLength <= 0) { continue; }
                    const span = spans[spanIndex++];
                    db.exec({
                        sql: `
                            UPDATE termEntryContent
                            SET contentOffset = $contentOffset, contentLength = $contentLength, contentZstd = NULL
                            WHERE id = $id
                        `,
                        bind: {$contentOffset: span.offset, $contentLength: span.length, $id: id},
                    });
                }
            }
        }
    }

    /** */
    async _migrateMediaSchema() {
        const db = this._requireDb();
        const mediaTableInfo = db.selectObjects('PRAGMA table_info(media)');
        const hasContentOffset = mediaTableInfo.some((row) => this._asString(row.name) === 'contentOffset');
        const hasContentLength = mediaTableInfo.some((row) => this._asString(row.name) === 'contentLength');
        const hasContentCompressionMethod = mediaTableInfo.some((row) => this._asString(row.name) === 'contentCompressionMethod');
        const hasContentUncompressedLength = mediaTableInfo.some((row) => this._asString(row.name) === 'contentUncompressedLength');
        if (!hasContentOffset) {
            db.exec('ALTER TABLE media ADD COLUMN contentOffset INTEGER NOT NULL DEFAULT 0');
        }
        if (!hasContentLength) {
            db.exec('ALTER TABLE media ADD COLUMN contentLength INTEGER NOT NULL DEFAULT 0');
        }
        if (!hasContentCompressionMethod) {
            db.exec('ALTER TABLE media ADD COLUMN contentCompressionMethod INTEGER NOT NULL DEFAULT 0');
        }
        if (!hasContentUncompressedLength) {
            db.exec('ALTER TABLE media ADD COLUMN contentUncompressedLength INTEGER NOT NULL DEFAULT 0');
        }
    }

    /**
     * Best effort cleanup for old IndexedDB storage from pre-sqlite builds.
     */
    async _deleteLegacyIndexedDb() {
        if (typeof indexedDB === 'undefined') {
            return;
        }
        await new Promise((resolve) => {
            try {
                const request = indexedDB.deleteDatabase('dict');
                request.onsuccess = () => resolve(void 0);
                request.onerror = () => resolve(void 0);
                request.onblocked = () => resolve(void 0);
            } catch (_) {
                resolve(void 0);
            }
        });
    }

    /**
     * @returns {import('@sqlite.org/sqlite-wasm').Database}
     * @throws {Error}
     */
    _requireDb() {
        if (this._db === null) {
            throw new Error(this._isOpening ? 'Database not ready' : 'Database not open');
        }
        return this._db;
    }

    /**
     * @returns {import('@sqlite.org/sqlite-wasm').Sqlite3Static}
     * @throws {Error}
     */
    _requireSqlite3() {
        if (this._sqlite3 === null) {
            throw new Error('sqlite3 module is not initialized');
        }
        return this._sqlite3;
    }

    /** */
    _clearTermsVtabCursorState() {
        this._termsVtabCursorState.clear();
    }

    /**
     * @throws {Error}
     */
    _registerTermsVirtualTableModule() {
        if (this._termsVtabModuleRegistered) {
            return;
        }
        this._termsVtabModule = registerTermsVirtualTableModule({
            sqlite3: this._requireSqlite3(),
            db: this._requireDb(),
            termRecordStore: this._termRecordStore,
            cursorState: this._termsVtabCursorState,
            asNumber: this._asNumber.bind(this),
            asString: this._asString.bind(this),
            getTermRecordStorageName: this._getTermRecordStorageName.bind(this),
            getDictionaryNameForTermRecordStorage: this._getDictionaryNameForTermRecordStorage.bind(this),
        });
        this._termsVtabModuleRegistered = true;
    }

    /**
     * A lookup must not publish rows, decoded content, or corruption reports
     * after mutation invalidates the generation or another read quarantines an owner.
     * @param {number} generation
     * @param {string|Iterable<string>|null} [dictionaryNames=null]
     * @throws {TermContentLookupReadError}
     */
    _assertTermLookupGeneration(generation, dictionaryNames = null) {
        if (generation !== this._directTermIndexGeneration) {
            throw new TermContentLookupReadError(
                'temporarilyUnavailable',
                'Dictionary content is temporarily unavailable because lookup state changed',
            );
        }
        if (typeof dictionaryNames === 'string') {
            this._assertTermDictionaryNotQuarantined(dictionaryNames);
        } else if (dictionaryNames !== null) {
            for (const name of dictionaryNames) { this._assertTermDictionaryNotQuarantined(name); }
        }
    }

    /**
     * Capture owners that can become quarantined during a lookup. Existing
     * quarantine remains an availability warning alongside healthy results.
     * @param {string[]} dictionaryNames
     * @returns {string[]}
     */
    _getUnquarantinedTermDictionaryNames(dictionaryNames) {
        return dictionaryNames.filter((name) => (
            this._termRecordStore.getDictionaryHealth(this._getTermRecordStorageName(name)).status !== 'reimportRequired'
        ));
    }

    /**
     * @param {string[]} dictionaryNames
     * @returns {string[]}
     */
    _getLookupAvailableTermDictionaryNames(dictionaryNames) {
        const isDictionaryAvailable = Reflect.get(this._termRecordStore, 'isDictionaryAvailable');
        if (typeof isDictionaryAvailable !== 'function') {
            return this._getUnquarantinedTermDictionaryNames(dictionaryNames);
        }
        return dictionaryNames.filter((name) => isDictionaryAvailable.call(
            this._termRecordStore,
            this._getTermRecordStorageName(name),
        ));
    }

    /**
     * Preserve generation and quarantine errors, and reject partial results if
     * a selected owner becomes unavailable while rows are being hydrated.
     * @param {number} generation
     * @param {string[]} dictionaryNames
     * @param {import('./term-record-opfs-store.js').ExactLookupView|null} [view=null]
     * @throws {TermContentLookupReadError}
     */
    _assertTermLookupAvailability(generation, dictionaryNames, view = null) {
        this._assertTermLookupGeneration(generation, dictionaryNames);
        if (view !== null && !view.isCurrent()) {
            throw new TermContentLookupReadError('temporarilyUnavailable', 'Dictionary lookup data changed while the lookup was running');
        }
        const isDictionaryAvailable = Reflect.get(this._termRecordStore, 'isDictionaryAvailable');
        if (typeof isDictionaryAvailable !== 'function') { return; }
        for (const name of dictionaryNames) {
            if (isDictionaryAvailable.call(this._termRecordStore, this._getTermRecordStorageName(name))) { continue; }
            throw new TermContentLookupReadError(
                'temporarilyUnavailable',
                `Dictionary lookup data is temporarily unavailable: ${name}`,
            );
        }
    }

    /**
     * Quarantine can be discovered by a concurrent read without replacing the
     * dictionary generation. Fence cache writes and result publication as well
     * as the initial index lookup, while healthy dictionaries remain usable.
     * @param {string} dictionaryName
     * @throws {TermContentLookupReadError} When authoritative storage is quarantined.
     */
    _assertTermDictionaryNotQuarantined(dictionaryName) {
        const storageName = this._getTermRecordStorageName(dictionaryName);
        if (this._termRecordStore.getDictionaryHealth(storageName).status === 'reimportRequired') {
            throw new TermContentLookupReadError(
                'corrupt',
                `Dictionary content is damaged and must be re-imported: ${dictionaryName}`,
            );
        }
    }

    /**
     * Required reads must revalidate bytes after preparation or prefetch proves
     * damage. An obsolete read cannot clear a newer generation's valid caches.
     * @param {number} generation
     */
    _clearContentCachesAfterIntegrityFailure(generation) {
        this._assertTermLookupGeneration(generation);
        this._termRowCache.clear();
        this._termEntryContentCache.clear();
        this._termContentBlockStore.clearCache();
    }

    /**
     * @param {Iterable<number>} ids
     * @param {import('./term-record-opfs-store.js').ExactLookupView|null} [view=null]
     * @returns {Promise<Map<number, import('dictionary-database').DatabaseTermEntryWithId>>}
     */
    async _fetchTermRowsByIds(ids, view = null) {
        const generation = this._directTermIndexGeneration;
        const idList = [...ids];
        /** @type {Map<number, import('dictionary-database').DatabaseTermEntryWithId>} */
        const rowsById = new Map();
        /** @type {number[]} */
        let uncachedIds = [];
        for (const id of idList) {
            const cached = view === null ? this._getCachedTermRow(id) : void 0;
            if (typeof cached !== 'undefined') {
                rowsById.set(id, cached);
            } else {
                uncachedIds.push(id);
            }
        }
        const getByIdsAsync = /** @type {unknown} */ (Reflect.get(this._termRecordStore, 'getByIdsAsync'));
        const beginDirectReadSession = /** @type {unknown} */ (Reflect.get(this._termContentStore, 'beginDirectReadSession'));
        const preferFileSnapshots = (
            typeof this._termContentStore.hasPendingOrReadyFileSnapshots === 'function' &&
            this._termContentStore.hasPendingOrReadyFileSnapshots()
        );
        const canTryDirectRead = (
            !preferFileSnapshots &&
            this._onlineContentSnapshots === null &&
            !this._onlineContentPublicationRecoveryRequired &&
            typeof beginDirectReadSession === 'function'
        );
        const isLoadedForRead = /** @type {unknown} */ (Reflect.get(this._termContentStore, 'isLoadedForRead'));
        const wasLoadedForRead = (typeof isLoadedForRead === 'function') ?
            /** @type {() => boolean} */ (isLoadedForRead).call(this._termContentStore) :
            false;
        let contentIntegrityFailed = false;
        /** @type {(() => void)|null} */
        let releaseDirectReadSession = null;
        /** @type {Promise<(() => void)|null>|null} */
        const directReadPromise = canTryDirectRead ?
            /** @type {() => Promise<(() => void)|null>} */ (beginDirectReadSession).call(this._termContentStore).catch(() => null) :
            null;
        /** @type {Promise<void>|null} */
        let contentReadyPromise = null;
        const logicalLength = typeof this._termContentStore.getLogicalLength === 'function' ?
            this._termContentStore.getLogicalLength() :
            0;
        const postImportCoversAll = (
            logicalLength > 0 &&
            typeof this._termContentStore.hasPostImportReadCacheForSpan === 'function' &&
            this._termContentStore.hasPostImportReadCacheForSpan(0, logicalLength)
        );
        if (directReadPromise === null && !postImportCoversAll) {
            contentReadyPromise = this._termContentStore.ensureLoadedForRead().catch((error) => {
                // Required reads below attach confirmed content damage to its owning
                // dictionary. A speculative preparation failure has no row identity.
                if (!(error instanceof TermContentIntegrityError)) { throw error; }
                contentIntegrityFailed = true;
                this._clearContentCachesAfterIntegrityFailure(generation);
            });
        }
        /** @type {Promise<Map<number, import('./term-record-opfs-store.js').TermRecord>>|null} */
        let recordsPromise = null;
        if (uncachedIds.length > 0) {
            if (view !== null) {
                recordsPromise = this._termRecordStore.getByIdsAsync(uncachedIds, view);
            } else if (typeof getByIdsAsync === 'function') {
                recordsPromise = /** @type {(ids: Iterable<number>) => Promise<Map<number, import('./term-record-opfs-store.js').TermRecord>>} */ (getByIdsAsync).call(this._termRecordStore, uncachedIds);
            }
        }
        /** @type {Map<number, import('./term-record-opfs-store.js').TermRecord>} */
        let recordsById;
        if (directReadPromise !== null) {
            if (recordsPromise !== null) {
                try {
                    [releaseDirectReadSession, recordsById] = await Promise.all([directReadPromise, recordsPromise]);
                } catch (error) {
                    (await directReadPromise)?.();
                    throw error;
                }
            } else {
                releaseDirectReadSession = await directReadPromise;
                recordsById = new Map();
            }
        } else if (recordsPromise !== null) {
            [, recordsById] = await joinPromises([contentReadyPromise, recordsPromise]);
        } else {
            await contentReadyPromise;
            recordsById = new Map();
        }
        try {
            if (releaseDirectReadSession === null && directReadPromise !== null) {
                try {
                    await this._termContentStore.ensureLoadedForRead();
                } catch (error) {
                    if (!(error instanceof TermContentIntegrityError)) { throw error; }
                    contentIntegrityFailed = true;
                    this._clearContentCachesAfterIntegrityFailure(generation);
                }
                if (
                    !wasLoadedForRead &&
                    canTryDirectRead &&
                    !contentIntegrityFailed &&
                    typeof isLoadedForRead === 'function' &&
                    /** @type {() => boolean} */ (isLoadedForRead).call(this._termContentStore)
                ) {
                    releaseDirectReadSession = await /** @type {() => Promise<(() => void)|null>} */ (beginDirectReadSession)
                        .call(this._termContentStore)
                        .catch(() => null);
                }
            }
            this._assertTermLookupGeneration(generation);
            if (contentIntegrityFailed && rowsById.size > 0) {
                // Content integrity failure cleared row caches; force re-read of
                // every requested ID so damaged content is never hidden by stale rows.
                rowsById.clear();
                uncachedIds = idList;
                if (view !== null) {
                    recordsById = await this._termRecordStore.getByIdsAsync(uncachedIds, view);
                } else if (typeof getByIdsAsync === 'function') {
                    recordsById = await /** @type {(ids: Iterable<number>) => Promise<Map<number, import('./term-record-opfs-store.js').TermRecord>>} */ (getByIdsAsync).call(this._termRecordStore, uncachedIds);
                } else {
                    recordsById = this._termRecordStore.getByIds(uncachedIds);
                }
                this._assertTermLookupGeneration(generation);
            } else if (uncachedIds.length === 0) {
                return rowsById;
            } else if (recordsPromise === null) {
                recordsById = this._termRecordStore.getByIds(uncachedIds);
                this._assertTermLookupGeneration(generation);
            }
            /** @type {Array<Array<[number, import('./term-record-opfs-store.js').TermRecord]>>|null} */
            const groupedForSchedule = releaseDirectReadSession === null && view !== null && recordsById.size >= 8 && recordsById.size <= 64 ?
                this._groupTermRecordEntriesByContentCacheKey(recordsById) :
                null;
            /** @type {Array<Array<[number, import('./term-record-opfs-store.js').TermRecord]>>|null} */
            const groupSchedule = groupedForSchedule === null ? null : this._scheduleColdCompactReferenceGroups(view, groupedForSchedule);
            const warmSlices = /** @type {unknown} */ (Reflect.get(this._termContentStore, 'warmSlices'));
            let singleCachedInlineBlock = false;
            if (preferFileSnapshots && recordsById.size === 1) {
                const onlyRecord = recordsById.values().next().value;
                if (
                    typeof onlyRecord !== 'undefined' &&
                    onlyRecord.entryContentOffset >= 0 &&
                    onlyRecord.entryContentLength > 0 &&
                    this._termContentBlockStore.hasCachedInlineBlockHeader?.(
                        onlyRecord.entryContentOffset,
                        onlyRecord.entryContentDictName ?? '',
                    ) === true
                ) {
                    singleCachedInlineBlock = true;
                }
            }
            const canBatchReadDirectly = (
                preferFileSnapshots &&
                (recordsById.size >= 2 || singleCachedInlineBlock) &&
                typeof this._readTermEntryContentBytesDetailedBatch === 'function'
            );
            if (releaseDirectReadSession === null && groupSchedule === null && !canBatchReadDirectly && !postImportCoversAll && typeof warmSlices === 'function') {
                try {
                    await /** @type {(spans: Iterable<{offset: number, length: number}>) => Promise<void>} */ (warmSlices).call(
                        this._termContentStore,
                        this._iterateTermRecordContentSpans(recordsById.values()),
                    );
                } catch (error) {
                    if (!(error instanceof TermContentIntegrityError)) { throw error; }
                    this._clearContentCachesAfterIntegrityFailure(generation);
                }
                this._assertTermLookupGeneration(generation);
            }
            /** @type {Array<Array<[number, import('./term-record-opfs-store.js').TermRecord]>>} */
            const entryGroups = groupSchedule ?? groupedForSchedule ?? this._groupTermRecordEntriesByContentCacheKey(recordsById);
            /** @type {Map<string, {status: 'ok', bytes: Uint8Array}|{status: 'temporarilyUnavailable'|'corrupt', reason: string}>|null} */
            let prefetchedContentBySpan = null;
            if (
                (recordsById.size >= 2 || singleCachedInlineBlock) &&
                typeof this._readTermEntryContentBytesDetailedBatch === 'function'
            ) {
                /** @type {Array<{contentOffset: number, contentLength: number, contentDictName: string}>} */
                const batchRequests = [];
                /** @type {string[]} */
                const batchKeys = [];
                /** @type {Set<string>} */
                const seenKeys = new Set();
                for (const [, record] of recordsById) {
                    const contentOffset = record.entryContentOffset;
                    const contentLength = record.entryContentLength;
                    if (!(contentOffset >= 0 && contentLength > 0)) { continue; }
                    const contentDictName = record.entryContentDictName ?? '';
                    const spanKey = `${contentOffset}:${contentLength}:${contentDictName}`;
                    if (seenKeys.has(spanKey)) { continue; }
                    const dictionaryName = this._getDictionaryNameForTermRecordStorage(record.dictionary);
                    const entryCacheKey = contentDictName === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME ?
                        `span:${contentOffset}:${contentLength}:${contentDictName}:${dictionaryName.length}:${dictionaryName}` :
                        `span:${contentOffset}:${contentLength}:${contentDictName}`;
                    if (typeof this._getCachedTermEntryContent(entryCacheKey) !== 'undefined') { continue; }
                    seenKeys.add(spanKey);
                    batchKeys.push(spanKey);
                    batchRequests.push({contentOffset, contentLength, contentDictName});
                }
                if (singleCachedInlineBlock ? batchRequests.length > 0 : batchRequests.length >= 2) {
                    const batchResults = await this._readTermEntryContentBytesDetailedBatch(batchRequests);
                    this._assertTermLookupGeneration(generation);
                    prefetchedContentBySpan = new Map();
                    for (let bi = 0; bi < batchKeys.length; ++bi) {
                        prefetchedContentBySpan.set(batchKeys[bi], batchResults[bi]);
                    }
                }
            }
            const concurrency = Math.min(8, Math.max(1, entryGroups.length));
            let nextIndex = 0;
            let failed = false;
            /** @type {unknown} */
            let firstError;
            const deserializeNext = async () => {
                try {
                    while (!failed) {
                        const entryIndex = nextIndex++;
                        if (entryIndex >= entryGroups.length) { return; }
                        for (const [id, record] of entryGroups[entryIndex]) {
                            if (failed) { return; }
                            const row = await this._deserializeTermRow({
                                id,
                                dictionary: this._getDictionaryNameForTermRecordStorage(record.dictionary),
                                expression: record.expression,
                                reading: record.reading,
                                expressionReverse: record.expressionReverse,
                                readingReverse: record.readingReverse,
                                entryContentId: null,
                                entryContentOffset: record.entryContentOffset,
                                entryContentLength: record.entryContentLength,
                                entryContentDictName: record.entryContentDictName,
                                definitionTags: '',
                                termTags: '',
                                rules: '',
                                score: record.score,
                                glossaryJson: '[]',
                                sequence: record.sequence,
                            }, prefetchedContentBySpan);
                            if (failed) { return; }
                            this._assertTermLookupGeneration(generation, row.dictionary);
                            rowsById.set(id, row);
                            if (view === null) { this._setCachedTermRow(id, row); }
                        }
                    }
                } catch (error) {
                    if (!failed) {
                        failed = true;
                        firstError = error;
                    }
                }
            };
            // Workers catch their own failures so the scheduler retains this read
            // until every active hydration settles. Do not admit more groups after
            // a peer fails, and preserve the first failure (including undefined).
            await Promise.all(Array.from({length: concurrency}, () => deserializeNext()));
            if (failed) { throw firstError; }
            this._assertTermLookupGeneration(generation);
            return rowsById;
        } finally {
            releaseDirectReadSession?.();
        }
    }

    /**
     * Starts one ordinary hydration group per cold page in the first worker wave.
     * Unsupported snapshots, mixed groups, or warm pages retain the stock path.
     * @param {import('./term-record-opfs-store.js').ExactLookupView|null} view
     * @param {Array<Array<[number, import('./term-record-opfs-store.js').TermRecord]>>} groups
     * @returns {Array<Array<[number, import('./term-record-opfs-store.js').TermRecord]>>|null}
     */
    _scheduleColdCompactReferenceGroups(view, groups) {
        if (view === null || groups.length < 8 || groups.length > 32 || !view.isCurrent() ||
        this._onlineContentSnapshots !== null || this._onlineContentPublicationRecoveryRequired ||
        typeof this._termContentStore.getColdReferencePageKeys !== 'function') { return null; }
        const offsets = [];
        const eligibleJmdictDictName = createRawTermContentCompactBlockDictName('jmdict');
        const eligibleGenericDictName = createRawTermContentCompactBlockDictName(null);
        const eligiblePackedGenericDictName = createRawTermContentPackedBlockDictName(null);
        const eligibleInlineGenericDictName = createRawTermContentInlineBlockDictName(null);
        const eligibleColumnarGenericDictName = createRawTermContentColumnarBlockDictName(null);
        let referenceWidth = 0;
        for (const group of groups) {
            const record = group[0][1];
            // The suffix identifies the persisted codec/layout, not the dictionary title.
            const isInline = (
                record.entryContentDictName === eligibleInlineGenericDictName ||
                record.entryContentDictName === eligibleColumnarGenericDictName
            );
            const width = isInline ?
                RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES :
                getRawTermContentBlockReferenceBytes(record.entryContentDictName);
            if (group.some(([, item]) => item.dictionary !== view.dictionaryName) ||
            (
                record.entryContentDictName !== eligibleJmdictDictName &&
                record.entryContentDictName !== eligibleGenericDictName &&
                record.entryContentDictName !== eligiblePackedGenericDictName &&
                !isInline
            ) ||
            typeof width !== 'number' ||
            (referenceWidth !== 0 && width !== referenceWidth) ||
            !Number.isSafeInteger(record.entryContentLength) || record.entryContentLength <= 0) { return null; }
            referenceWidth = width;
            if (isInline) {
                const decodedInline = decodeRawTermContentInlineBlockOffset(record.entryContentOffset);
                if (decodedInline === null) { return null; }
                offsets.push(decodedInline.headerOffset);
            } else {
                offsets.push(record.entryContentOffset);
            }
        }
        const pages = this._termContentStore.getColdReferencePageKeys(offsets, referenceWidth);
        if (pages === null || pages.length !== groups.length || pages.some((page) => !Number.isSafeInteger(page) || page < 0)) { return null; }
        const seen = new Set();
        const first = [];
        const rest = [];
        for (let i = 0; i < groups.length; ++i) {
            const page = pages[i];
            if (seen.has(page)) {
                rest.push(groups[i]);
            } else {
                seen.add(page);
                first.push(groups[i]);
            }
        }
        return [...first, ...rest];
    }

    /**
     * @param {Iterable<Pick<import('./term-record-opfs-store.js').TermRecord, 'entryContentOffset'|'entryContentLength'|'entryContentDictName'>>} records
     * @yields {{offset: number, length: number}}
     * @returns {IterableIterator<{offset: number, length: number}>}
     */
    *_iterateTermRecordContentSpans(records) {
        for (const {entryContentOffset: offset, entryContentLength: length, entryContentDictName} of records) {
            let prefetchOffset = offset;
            let prefetchLength = length;
            if (offset >= 0 && length > 0) {
                const dictName = typeof entryContentDictName === 'string' ? entryContentDictName : '';
                if (isRawTermContentInlineBlockDictName(dictName)) {
                    const decodedInline = decodeRawTermContentInlineBlockOffset(offset);
                    if (decodedInline !== null) {
                        prefetchOffset = decodedInline.headerOffset;
                        prefetchLength = RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
                    }
                } else {
                    const referenceBytes = getRawTermContentBlockReferenceBytes(dictName);
                    if (typeof referenceBytes !== 'undefined') {
                        prefetchLength = referenceBytes;
                    }
                }
            }
            yield {offset: prefetchOffset, length: prefetchLength};
        }
    }

    /**
     * @param {Iterable<[number, import('./term-record-opfs-store.js').TermRecord]>} entries
     * @returns {Array<Array<[number, import('./term-record-opfs-store.js').TermRecord]>>}
     */
    _groupTermRecordEntriesByContentCacheKey(entries) {
        /** @type {Array<Array<[number, import('./term-record-opfs-store.js').TermRecord]>>} */
        const groups = [];
        /** @type {Map<string, Array<[number, import('./term-record-opfs-store.js').TermRecord]>>} */
        const groupByKey = new Map();
        for (const entry of entries) {
            const [, record] = entry;
            const cacheKey = (
                record.entryContentOffset >= 0 &&
                record.entryContentLength > 0
            ) ?
                (record.entryContentDictName === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME ?
                    `span:${record.entryContentOffset}:${record.entryContentLength}:${record.entryContentDictName}:${record.dictionary.length}:${record.dictionary}` :
                    `span:${record.entryContentOffset}:${record.entryContentLength}:${record.entryContentDictName}`) :
                '';
            if (cacheKey.length === 0) {
                groups.push([entry]);
                continue;
            }
            let group = groupByKey.get(cacheKey);
            if (typeof group === 'undefined') {
                group = [];
                groupByKey.set(cacheKey, group);
                groups.push(group);
            }
            group.push(entry);
        }
        return groups;
    }

    /**
     * @param {import('core').SafeAny} row
     * @param {Map<string, {status: 'ok', bytes: Uint8Array}|{status: 'temporarilyUnavailable'|'corrupt', reason: string}>|null} [prefetchedContentBySpan=null]
     * @returns {Promise<import('dictionary-database').DatabaseTermEntryWithId>}
     */
    async _deserializeTermRow(row, prefetchedContentBySpan = null) {
        const generation = this._directTermIndexGeneration;
        const dictionaryName = this._asString(row.dictionary);
        this._assertTermLookupGeneration(generation, dictionaryName);
        const entryContentId = this._asNullableNumber(row.entryContentId);
        const contentOffset = this._asNumber(row.entryContentOffset, -1);
        const contentLength = this._asNumber(row.entryContentLength, -1);
        const contentDictName = this._asNullableString(row.entryContentDictName) ?? '';
        const hasExternalContentSpan = contentOffset >= 0 && contentLength > 0;
        const cacheKey = hasExternalContentSpan ?
            (contentDictName === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME ?
                `span:${contentOffset}:${contentLength}:${contentDictName}:${dictionaryName.length}:${dictionaryName}` :
                `span:${contentOffset}:${contentLength}:${contentDictName}`) :
            (typeof entryContentId === 'number' && entryContentId > 0 ? `id:${entryContentId}` : '');
        /** @type {string|null} */
        let definitionTags;
        /** @type {string|undefined} */
        let termTags;
        /** @type {string} */
        let rules;
        /** @type {import('dictionary-data').TermGlossary[]} */
        let glossary = [];
        let hasDecodedGlossary = false;
        /** @type {(() => import('dictionary-data').TermGlossary[])|null} */
        let glossaryResolver = null;

        if (cacheKey.length > 0) {
            let cached = this._getCachedTermEntryContent(cacheKey);
            if (typeof cached === 'undefined') {
                /** @type {Uint8Array|null} */
                let contentBytes = null;
                if (hasExternalContentSpan) {
                    const prefetched = prefetchedContentBySpan?.get(`${contentOffset}:${contentLength}:${contentDictName}`);
                    const readResult = typeof prefetched !== 'undefined' ?
                        prefetched :
                        await this._readTermEntryContentBytesDetailed(contentOffset, contentLength, contentDictName);
                    this._assertTermLookupGeneration(generation, dictionaryName);
                    if (readResult.status !== 'ok') {
                        reportDiagnostics('term-content-lookup-read-failed', {
                            dictionaryName,
                            status: readResult.status,
                            reason: readResult.reason,
                            contentOffset,
                            contentLength,
                            contentDictName,
                        });
                        if (readResult.status === 'corrupt' && dictionaryName.length > 0) {
                            this._termRecordStore.markDictionaryReimportRequired(
                                this._getTermRecordStorageName(dictionaryName),
                                readResult.reason,
                            );
                        }
                        throw new Error(
                            readResult.status === 'corrupt' ?
                                `Dictionary content is damaged and must be re-imported: ${dictionaryName}` :
                                `Dictionary content is temporarily unavailable: ${dictionaryName}`,
                        );
                    }
                    contentBytes = readResult.bytes;
                }
                if (contentBytes !== null && contentBytes.length > 0) {
                    try {
                        const rawSharedGlossaryHeader = (
                            contentDictName === RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME ||
                            contentDictName === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME ||
                            isRawTermContentSharedGlossaryBinary(contentBytes)
                        ) ?
                            decodeRawTermContentSharedGlossaryHeader(contentBytes, this._textDecoder) :
                            null;
                        if (rawSharedGlossaryHeader !== null) {
                            definitionTags = this._asNullableString(rawSharedGlossaryHeader.definitionTags) ?? null;
                            termTags = this._asNullableString(rawSharedGlossaryHeader.termTags);
                            rules = this._asString(rawSharedGlossaryHeader.rules);
                            let rawGlossaryJsonBytes;
                            if (contentDictName === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME) {
                                rawGlossaryJsonBytes = await this._readCompressedSharedGlossarySlice(
                                    this._asString(row.dictionary),
                                    rawSharedGlossaryHeader.glossaryOffset,
                                    rawSharedGlossaryHeader.glossaryLength,
                                );
                                this._assertTermLookupGeneration(generation, dictionaryName);
                            } else {
                                const glossaryReadResult = await this._readTermEntryContentBytesDetailed(
                                    rawSharedGlossaryHeader.glossaryOffset,
                                    rawSharedGlossaryHeader.glossaryLength,
                                    'raw',
                                );
                                this._assertTermLookupGeneration(generation, dictionaryName);
                                if (glossaryReadResult.status !== 'ok') {
                                    throw new TermContentLookupReadError(glossaryReadResult.status, glossaryReadResult.reason);
                                }
                                rawGlossaryJsonBytes = glossaryReadResult.bytes;
                            }
                            const glossaryJson = decodeRawTermBytes(rawGlossaryJsonBytes, this._textDecoder);
                            glossary = parseJson(glossaryJson);
                            if (!Array.isArray(glossary)) {
                                throw new Error('Shared glossary payload is not an array');
                            }
                            cached = {
                                definitionTags,
                                termTags,
                                rules,
                                glossaryJson,
                                glossary: Array.isArray(glossary) ? glossary : [],
                            };
                        } else {
                            const isRawBinary = (
                                contentDictName === RAW_TERM_CONTENT_DICT_NAME ||
                                isRawTermContentBinary(contentBytes)
                            );
                            const isTokenBinary = !isRawBinary && (
                                contentDictName === RAW_TERM_CONTENT_TOKEN_DICT_NAME ||
                                isRawTermContentTokenBinary(contentBytes)
                            );
                            const rawContentHeader = isRawBinary ?
                                decodeRawTermContentHeader(contentBytes, this._textDecoder) :
                                (
                                    isTokenBinary ?
                                        decodeRawTermContentTokenHeader(contentBytes, this._textDecoder) :
                                        null
                                );
                            if (rawContentHeader !== null) {
                                definitionTags = this._asNullableString(rawContentHeader.definitionTags) ?? null;
                                termTags = this._asNullableString(rawContentHeader.termTags);
                                rules = this._asString(rawContentHeader.rules);
                                let glossaryJson;
                                if (isTokenBinary) {
                                    const expression = this._asString(row.expression);
                                    const isExprDependent = isExpressionDependentTokenGlossary(
                                        contentBytes,
                                        rawContentHeader.glossaryJsonOffset,
                                        rawContentHeader.glossaryJsonLength,
                                    );
                                    const decodedGlossaryJson = decodeRawTermContentTokenGlossaryJson(
                                        contentBytes,
                                        rawContentHeader.glossaryJsonOffset,
                                        rawContentHeader.glossaryJsonLength,
                                        this._textDecoder,
                                        isExprDependent ? expression : '',
                                    );
                                    if (decodedGlossaryJson === null) {
                                        throw new Error('Invalid tokenized term glossary payload');
                                    }
                                    glossaryJson = decodedGlossaryJson;
                                    if (isExprDependent) {
                                        glossary = parseJson(glossaryJson);
                                        if (!Array.isArray(glossary)) {
                                            throw new Error('Term glossary payload is not an array');
                                        }
                                        if (
                                            (glossaryJson.includes('"image"') || glossaryJson.includes('"img"') || glossaryJson.includes('\\u')) &&
                                            isRawTermContentTokenBinary(contentBytes)
                                        ) {
                                            this._normalizeNativeTermGlossaryImages(glossary);
                                        }
                                        hasDecodedGlossary = true;
                                        cached = {
                                            definitionTags,
                                            termTags,
                                            rules,
                                            expressionDependent: true,
                                            rawBytes: contentBytes,
                                            glossaryJsonOffset: rawContentHeader.glossaryJsonOffset,
                                            glossaryJsonLength: rawContentHeader.glossaryJsonLength,
                                        };
                                    }
                                } else {
                                    const rawGlossaryJsonBytes = getRawTermContentGlossaryJsonBytes(
                                        contentBytes,
                                        rawContentHeader.glossaryJsonOffset,
                                        rawContentHeader.glossaryJsonLength,
                                    );
                                    glossaryJson = decodeRawTermBytes(rawGlossaryJsonBytes, this._textDecoder);
                                }
                                if (typeof cached === 'undefined') {
                                    glossary = parseJson(glossaryJson);
                                    if (!Array.isArray(glossary)) {
                                        throw new Error('Term glossary payload is not an array');
                                    }
                                    hasDecodedGlossary = true;
                                    const imagesNormalized = (
                                        (glossaryJson.includes('"image"') || glossaryJson.includes('"img"') || glossaryJson.includes('\\u')) &&
                                        isRawTermContentTokenBinary(contentBytes) &&
                                        this._normalizeNativeTermGlossaryImages(glossary)
                                    );
                                    cached = {
                                        definitionTags,
                                        termTags,
                                        rules,
                                        ...(imagesNormalized ? {glossaryJsonLength: glossaryJson.length} : {glossaryJson}),
                                        glossary: Array.isArray(glossary) ? glossary : [],
                                    };
                                }
                            } else {
                                // Detailed block-store reads return the canonical
                                // entry payload for legacy compression and block references.
                                // Parse the whole object once. Field order and optional trailing
                                // properties must not change the glossary or hide invalid tag escapes.
                                const contentJson = decodeRawTermBytes(contentBytes, this._textDecoder);
                                const parsedContent = parseJson(contentJson);
                                if (parsedContent === null || typeof parsedContent !== 'object' || Array.isArray(parsedContent)) {
                                    throw new Error('Serialized term content payload is not an object');
                                }
                                const content = /** @type {{rules?: string, definitionTags?: string, termTags?: string, glossary?: import('dictionary-data').TermGlossary[]}} */ (parsedContent);
                                if (!Array.isArray(content.glossary)) {
                                    throw new Error('Serialized term content glossary is not an array');
                                }
                                cached = {
                                    definitionTags: this._asNullableString(content.definitionTags) ?? null,
                                    termTags: this._asNullableString(content.termTags),
                                    rules: this._asString(content.rules),
                                    glossary: content.glossary,
                                    glossaryJsonLength: contentJson.length,
                                };
                            }
                        }
                    } catch (e) {
                        this._assertTermLookupGeneration(generation, dictionaryName);
                        if (e instanceof TermContentLookupReadError || isZstdResourceError(e)) {
                            const status = e instanceof TermContentLookupReadError ? e.status : 'temporarilyUnavailable';
                            const reason = toError(e).message;
                            reportDiagnostics('term-content-lookup-read-failed', {
                                dictionaryName,
                                status,
                                reason,
                                contentOffset,
                                contentLength,
                                contentDictName,
                                phase: 'content-decode',
                            });
                            if (status === 'corrupt' && dictionaryName.length > 0) {
                                this._termRecordStore.markDictionaryReimportRequired(
                                    this._getTermRecordStorageName(dictionaryName),
                                    reason,
                                );
                            }
                            throw new Error(
                                status === 'corrupt' ?
                                    `Dictionary content is damaged and must be re-imported: ${dictionaryName}` :
                                    `Dictionary content is temporarily unavailable: ${dictionaryName}`,
                                {cause: e},
                            );
                        }
                        logTermContentZstdError(e);
                        const reason = `Dictionary term content is malformed: ${toError(e).message}`;
                        reportDiagnostics('term-content-lookup-corrupt', {
                            dictionaryName,
                            reason,
                            contentOffset,
                            contentLength,
                            contentDictName,
                        });
                        if (dictionaryName.length > 0) {
                            this._termRecordStore.markDictionaryReimportRequired(
                                this._getTermRecordStorageName(dictionaryName),
                                reason,
                            );
                        }
                        throw new Error(reason, {cause: e});
                    }
                } else {
                    definitionTags = null;
                    termTags = '';
                    rules = '';
                    glossary = [];
                    cached = {
                        definitionTags,
                        termTags,
                        rules,
                        glossaryJson: '[]',
                        glossary,
                    };
                }
                this._assertTermLookupGeneration(generation, dictionaryName);
                this._setCachedTermEntryContent(cacheKey, cached);
            }
            definitionTags = cached.definitionTags;
            termTags = cached.termTags;
            rules = cached.rules;
            if (cached.expressionDependent === true) {
                if (!hasDecodedGlossary) {
                    const rawBytes = /** @type {Uint8Array} */ (cached.rawBytes);
                    const glossaryOffset = /** @type {number} */ (cached.glossaryJsonOffset);
                    const glossaryLength = /** @type {number} */ (cached.glossaryJsonLength);
                    const decodedGlossaryJson = decodeRawTermContentTokenGlossaryJson(
                        rawBytes,
                        glossaryOffset,
                        glossaryLength,
                        this._textDecoder,
                        this._asString(row.expression),
                    );
                    if (decodedGlossaryJson === null) {
                        const reason = 'Invalid tokenized term glossary payload';
                        reportDiagnostics('term-content-lookup-corrupt', {
                            dictionaryName,
                            reason,
                            contentOffset,
                            contentLength,
                            contentDictName,
                        });
                        if (dictionaryName.length > 0) {
                            this._termRecordStore.markDictionaryReimportRequired(
                                this._getTermRecordStorageName(dictionaryName),
                                reason,
                            );
                        }
                        throw new Error(`Dictionary term content is malformed: ${reason}`);
                    }
                    const parsedGlossary = /** @type {unknown} */ (parseJson(decodedGlossaryJson));
                    if (!Array.isArray(parsedGlossary)) {
                        throw new Error('Dictionary term content is malformed: Term glossary payload is not an array');
                    }
                    const typedGlossary = /** @type {import('dictionary-data').TermGlossary[]} */ (parsedGlossary);
                    if (
                        (decodedGlossaryJson.includes('"image"') || decodedGlossaryJson.includes('"img"') || decodedGlossaryJson.includes('\\u')) &&
                        isRawTermContentTokenBinary(rawBytes)
                    ) {
                        this._normalizeNativeTermGlossaryImages(typedGlossary);
                    }
                    glossary = typedGlossary;
                }
            } else if (Array.isArray(cached.glossary)) {
                glossary = cached.glossary;
            } else {
                glossary = [];
                glossaryResolver = () => this._resolveCachedTermEntryGlossary(cached);
            }
        } else {
            definitionTags = this._asNullableString(row.definitionTags) ?? null;
            termTags = this._asNullableString(row.termTags);
            rules = this._asString(row.rules);
            glossary = this._safeParseJson(this._asString(row.glossaryJson), []);
        }
        const termEntry = {
            id: this._asNumber(row.id, -1),
            expression: this._asString(row.expression),
            reading: this._asString(row.reading),
            expressionReverse: this._asNullableString(row.expressionReverse),
            readingReverse: this._asNullableString(row.readingReverse),
            definitionTags,
            rules,
            score: this._asNumber(row.score, 0),
            glossary,
            sequence: this._asNullableNumber(row.sequence),
            termTags,
            dictionary: this._asString(row.dictionary),
        };
        if (glossaryResolver !== null) {
            Object.defineProperty(termEntry, 'glossary', {
                enumerable: true,
                configurable: true,
                get: () => {
                    const resolvedGlossary = glossaryResolver();
                    Object.defineProperty(termEntry, 'glossary', {
                        enumerable: true,
                        configurable: true,
                        writable: true,
                        value: resolvedGlossary,
                    });
                    return resolvedGlossary;
                },
                set: (value) => {
                    Object.defineProperty(termEntry, 'glossary', {
                        enumerable: true,
                        configurable: true,
                        writable: true,
                        value: Array.isArray(value) ? value : [],
                    });
                },
            });
        }
        return termEntry;
    }

    /**
     * Native token content retains authored image dimensions. Convert those to
     * the preferred dimensions expected by the renderer, matching the resolved
     * importer path when intrinsic image metadata is skipped. Do this on read
     * so dictionaries imported before this normalization also render correctly.
     * @param {import('dictionary-data').TermGlossary[]} glossary
     * @returns {boolean}
     */
    _normalizeNativeTermGlossaryImages(glossary) {
        let changed = false;
        /** @type {import('structured-content').Content[]} */
        const pending = [];
        for (const entry of glossary) {
            if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) { continue; }
            if (entry.type === 'image') {
                if (this._normalizeNativeTermGlossaryImage(entry)) { changed = true; }
            } else if (entry.type === 'structured-content') {
                pending.push(entry.content);
            }
        }
        while (pending.length > 0) {
            const content = pending.pop();
            if (Array.isArray(content)) {
                for (const child of content) { pending.push(child); }
            } else if (content !== null && typeof content === 'object') {
                if (content.tag === 'img') {
                    if (this._normalizeNativeTermGlossaryImage(content)) { changed = true; }
                } else if (typeof content.content !== 'undefined') {
                    pending.push(content.content);
                }
            }
        }
        return changed;
    }

    /**
     * @param {import('structured-content').ImageElementBase} image
     * @returns {boolean}
     */
    _normalizeNativeTermGlossaryImage(image) {
        const {width, height, preferredWidth, preferredHeight} = image;
        if (typeof preferredWidth === 'number' || typeof preferredHeight === 'number') { return false; }
        if (typeof width !== 'number' && typeof height !== 'number') { return false; }
        if (typeof width === 'number') { image.preferredWidth = width; }
        if (typeof height === 'number') { image.preferredHeight = height; }
        image.width = 0;
        image.height = 0;
        return true;
    }

    /**
     * @param {string} cacheKey
     * @returns {CachedTermEntryContent|undefined}
     */
    _getCachedTermEntryContent(cacheKey) {
        const cached = this._termEntryContentCache.get(cacheKey);
        return typeof cached === 'undefined' ? void 0 : cached;
    }

    /**
     * @param {string} cacheKey
     * @param {CachedTermEntryContent} value
     */
    _setCachedTermEntryContent(cacheKey, value) {
        this._termEntryContentCache.set(cacheKey, value);
    }

    /**
     * @param {number} id
     * @returns {import('dictionary-database').DatabaseTermEntryWithId|undefined}
     */
    _getCachedTermRow(id) {
        const cached = this._termRowCache.get(id);
        if (typeof cached === 'undefined') {
            return void 0;
        }
        this._termRowCache.delete(id);
        this._termRowCache.set(id, cached);
        return cached;
    }

    /**
     * @param {number} id
     * @param {import('dictionary-database').DatabaseTermEntryWithId} value
     */
    _setCachedTermRow(id, value) {
        if (this._termRowCache.has(id)) {
            this._termRowCache.delete(id);
        }
        this._termRowCache.set(id, value);
        while (this._termRowCache.size > TERM_ROW_CACHE_MAX_ENTRIES) {
            const oldestKey = this._termRowCache.keys().next().value;
            if (typeof oldestKey !== 'number') { break; }
            this._termRowCache.delete(oldestKey);
        }
    }

    /**
     * @param {string} cacheKey
     * @param {boolean} present
     */
    _setTermExactPresenceCached(cacheKey, present) {
        if (this._termExactPresenceCache.has(cacheKey)) {
            this._termExactPresenceCache.delete(cacheKey);
        }
        this._termExactPresenceCache.set(cacheKey, present);
        while (this._termExactPresenceCache.size > this._termExactPresenceCacheMaxEntries) {
            const oldestKey = this._termExactPresenceCache.keys().next().value;
            if (typeof oldestKey !== 'string') { break; }
            this._termExactPresenceCache.delete(oldestKey);
        }
    }

    /**
     * @param {CachedTermEntryContent} cached
     * @returns {import('dictionary-data').TermGlossary[]}
     */
    _resolveCachedTermEntryGlossary(cached) {
        if (Array.isArray(cached.glossary)) {
            return cached.glossary;
        }
        const parsedGlossary = this._safeParseJson(typeof cached.glossaryJson === 'string' ? cached.glossaryJson : '[]', []);
        cached.glossary = Array.isArray(parsedGlossary) ? parsedGlossary : [];
        return cached.glossary;
    }

    /**
     * @param {import('core').SafeAny} row
     * @returns {import('dictionary-database').DatabaseTermMeta}
     * @throws {Error}
     */
    _deserializeTermMetaRow(row) {
        const expression = this._asString(row.expression);
        const dictionary = this._asString(row.dictionary);
        const mode = this._asString(row.mode);
        const data = /** @type {unknown} */ (this._safeParseJson(this._asString(row.dataJson), null));
        switch (mode) {
            case 'freq':
                return {
                    expression,
                    mode: 'freq',
                    data: /** @type {import('dictionary-data').GenericFrequencyData | import('dictionary-data').TermMetaFrequencyDataWithReading} */ (data),
                    dictionary,
                };
            case 'pitch':
                return {
                    expression,
                    mode: 'pitch',
                    data: /** @type {import('dictionary-data').TermMetaPitchData} */ (data),
                    dictionary,
                };
            case 'ipa':
                return {
                    expression,
                    mode: 'ipa',
                    data: /** @type {import('dictionary-data').TermMetaPhoneticData} */ (data),
                    dictionary,
                };
            default:
                throw new Error(`Unknown mode: ${mode}`);
        }
    }

    /**
     * @param {import('core').SafeAny} row
     * @returns {import('dictionary-database').DatabaseKanjiEntry}
     */
    _deserializeKanjiRow(row) {
        return {
            character: this._asString(row.character),
            onyomi: this._asString(row.onyomi),
            kunyomi: this._asString(row.kunyomi),
            tags: this._asString(row.tags),
            meanings: this._safeParseJson(this._asString(row.meaningsJson), []),
            dictionary: this._asString(row.dictionary),
            stats: this._safeParseJson(this._asNullableString(row.statsJson) ?? '{}', {}),
        };
    }

    /**
     * @param {import('core').SafeAny} row
     * @returns {import('dictionary-database').DatabaseKanjiMeta}
     * @throws {Error}
     */
    _deserializeKanjiMetaRow(row) {
        const character = this._asString(row.character);
        const dictionary = this._asString(row.dictionary);
        const mode = this._asString(row.mode);
        const data = /** @type {unknown} */ (this._safeParseJson(this._asString(row.dataJson), null));
        if (mode !== 'freq') {
            throw new Error(`Unknown mode: ${mode}`);
        }
        return {
            character,
            mode: 'freq',
            data: /** @type {import('dictionary-data').GenericFrequencyData} */ (data),
            dictionary,
        };
    }

    /**
     * @param {import('core').SafeAny} row
     * @returns {import('dictionary-database').Tag}
     */
    _deserializeTagRow(row) {
        return {
            name: this._asString(row.name),
            category: this._asString(row.category),
            order: this._asNumber(row.order, 0),
            notes: this._asString(row.notes),
            score: this._asNumber(row.score, 0),
            dictionary: this._asString(row.dictionary),
        };
    }

    /**
     * @param {import('core').SafeAny} row
     * @returns {Promise<import('dictionary-database').MediaDataArrayBufferContent>}
     */
    async _deserializeMediaRow(row) {
        const contentOffset = this._asNumber(row.contentOffset, 0);
        const contentLength = this._asNumber(row.contentLength, 0);
        const contentCompressionMethod = this._asNumber(row.contentCompressionMethod, ZIP_COMPRESSION_METHOD_STORE);
        const contentUncompressedLength = this._asNumber(row.contentUncompressedLength, 0);
        let content = this._toArrayBuffer(row.content);
        if (contentLength > 0 && content.byteLength === 0) {
            try {
                let contentBytes = await this._readRetainedTermContentBytes(contentOffset, contentLength);
                if (contentBytes !== null) {
                    if (contentCompressionMethod !== ZIP_COMPRESSION_METHOD_STORE) {
                        contentBytes = await inflateZipMediaContent(contentBytes, contentCompressionMethod, contentUncompressedLength);
                    }
                    content = (
                        contentBytes.buffer instanceof ArrayBuffer &&
                        contentBytes.byteOffset === 0 &&
                        contentBytes.byteLength === contentBytes.buffer.byteLength
                    ) ?
                        contentBytes.buffer :
                        new Uint8Array(contentBytes).buffer;
                }
            } catch (e) {
                logTermContentZstdError(e);
            }
        } else if (content.byteLength > 0 && contentCompressionMethod !== ZIP_COMPRESSION_METHOD_STORE) {
            try {
                const contentBytes = await inflateZipMediaContent(
                    new Uint8Array(content),
                    contentCompressionMethod,
                    contentUncompressedLength,
                );
                content = (
                    contentBytes.buffer instanceof ArrayBuffer &&
                    contentBytes.byteOffset === 0 &&
                    contentBytes.byteLength === contentBytes.buffer.byteLength
                ) ?
                    contentBytes.buffer :
                    new Uint8Array(contentBytes).buffer;
            } catch (e) {
                logTermContentZstdError(e);
                content = new ArrayBuffer(0);
            }
        }
        return {
            dictionary: this._asString(row.dictionary),
            path: this._asString(row.path),
            mediaType: this._asString(row.mediaType),
            width: this._asNumber(row.width, 0),
            height: this._asNumber(row.height, 0),
            content,
            contentOffset,
            contentLength,
            contentCompressionMethod,
            contentUncompressedLength,
        };
    }

    /**
     * @param {unknown} field
     * @returns {string[]}
     */
    _splitField(field) {
        return typeof field === 'string' && field.length > 0 ? field.split(' ') : [];
    }

    /**
     * @param {unknown} value
     * @returns {ArrayBuffer}
     */
    _toArrayBuffer(value) {
        if (value instanceof ArrayBuffer) {
            return value;
        }
        if (value instanceof Uint8Array) {
            return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
        }
        return new ArrayBuffer(0);
    }

    /**
     * @param {unknown} value
     * @returns {Uint8Array|null}
     */
    _toUint8Array(value) {
        if (value instanceof Uint8Array) {
            return value;
        }
        if (value instanceof ArrayBuffer) {
            return new Uint8Array(value);
        }
        return null;
    }

    /**
     * @returns {number}
     */
    _computeStatementCacheMaxEntries() {
        const memoryGiB = this._getApproximateDeviceMemoryGiB();
        return memoryGiB !== null && memoryGiB <= 4 ? LOW_MEMORY_STATEMENT_CACHE_MAX_ENTRIES : DEFAULT_STATEMENT_CACHE_MAX_ENTRIES;
    }

    /**
     * @returns {number}
     */
    _computeTermExactPresenceCacheMaxEntries() {
        const memoryGiB = this._getApproximateDeviceMemoryGiB();
        return memoryGiB !== null && memoryGiB <= 4 ? LOW_MEMORY_TERM_EXACT_PRESENCE_CACHE_MAX_ENTRIES : DEFAULT_TERM_EXACT_PRESENCE_CACHE_MAX_ENTRIES;
    }

    /**
     * @returns {number}
     */
    _computeRecentTermContentSourceCacheMaxBytes() {
        const memoryGiB = this._getApproximateDeviceMemoryGiB();
        // Retaining short definitions can avoid loading and decoding whole
        // OPFS blocks for exact comparisons later in the import.
        return memoryGiB !== null && memoryGiB >= 8 ?
            HIGH_MEMORY_TERM_CONTENT_RECENT_SOURCE_CACHE_MAX_BYTES :
            TERM_CONTENT_RECENT_SOURCE_CACHE_MAX_BYTES;
    }

    /**
     * @returns {number}
     */
    _computeDefaultTermBulkAddStagingMaxRows() {
        const memoryGiB = this._getApproximateDeviceMemoryGiB();
        if (memoryGiB !== null && memoryGiB <= 4) {
            return TERM_BULK_ADD_STAGING_MAX_ROWS;
        }
        if (memoryGiB !== null && memoryGiB >= 8) {
            return HIGH_MEMORY_TERM_BULK_ADD_STAGING_MAX_ROWS;
        }
        return DEFAULT_TERM_BULK_ADD_STAGING_MAX_ROWS;
    }

    /**
     * @returns {number|null}
     */
    _getApproximateDeviceMemoryGiB() {
        try {
            const rawValue = /** @type {unknown} */ (Reflect.get(globalThis.navigator ?? {}, 'deviceMemory'));
            if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue > 0) {
                return rawValue;
            }
        } catch (_) {
            // NOP
        }
        return null;
    }

    /**
     * @param {number[]} values
     * @returns {number}
     */
    _average(values) {
        if (values.length === 0) { return 0; }
        let total = 0;
        for (const value of values) {
            total += value;
        }
        return total / values.length;
    }

    /**
     * @param {number[]} values
     * @returns {number}
     */
    _p95(values) {
        if (values.length === 0) { return 0; }
        const sorted = [...values].sort((a, b) => a - b);
        const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
        return sorted[index];
    }

    /**
     * @param {unknown} value
     * @param {number} defaultValue
     * @returns {number}
     */
    _asNumber(value, defaultValue = 0) {
        if (typeof value === 'number') { return value; }
        if (typeof value === 'bigint') { return Number(value); }
        if (typeof value === 'string' && value.length > 0) {
            const parsed = Number(value);
            return Number.isFinite(parsed) ? parsed : defaultValue;
        }
        return defaultValue;
    }

    /**
     * @param {unknown} value
     * @returns {number|undefined}
     */
    _asNullableNumber(value) {
        if (value === null || typeof value === 'undefined') {
            return void 0;
        }
        return this._asNumber(value, 0);
    }

    /**
     * @param {unknown} value
     * @returns {string}
     */
    _asString(value) {
        if (typeof value === 'string') {
            return value;
        }
        if (typeof value === 'number' || typeof value === 'bigint') {
            return `${value}`;
        }
        return '';
    }

    /**
     * @param {unknown} value
     * @returns {string|undefined}
     */
    _asNullableString(value) {
        if (value === null || typeof value === 'undefined') {
            return void 0;
        }
        return this._asString(value);
    }

    /**
     * @template [T=unknown]
     * @param {string} value
     * @param {T} fallback
     * @returns {T}
     */
    _safeParseJson(value, fallback) {
        try {
            return /** @type {T} */ (parseJson(value));
        } catch (_) {
            return fallback;
        }
    }

    /**
     * @param {string} rules
     * @param {string} definitionTags
     * @param {string} termTags
     * @param {import('dictionary-data').TermGlossary[]} glossary
     * @returns {string}
     */
    _serializeTermEntryContent(rules, definitionTags, termTags, glossary) {
        return JSON.stringify({rules, definitionTags, termTags, glossary});
    }

    /**
     * @param {import('dictionary-database').DatabaseTermEntry} row
     * @returns {Uint8Array|null}
     */
    _getRawTermContentBytesIfAvailable(row) {
        const glossaryJsonBytes = row.termEntryContentRawGlossaryJsonBytes;
        if (!(glossaryJsonBytes instanceof Uint8Array) || glossaryJsonBytes.byteLength === 0) {
            return null;
        }
        const rules = row.rules ?? '';
        const definitionTags = row.definitionTags ?? row.tags ?? '';
        const termTags = row.termTags ?? '';
        const contentBytes = encodeRawTermContentBinary(rules, definitionTags, termTags, glossaryJsonBytes, this._textEncoder);
        row.termEntryContentBytes = contentBytes;
        row.termEntryContentRawGlossaryJsonBytes = void 0;
        return contentBytes;
    }

    /**
     * @param {string} contentJson
     * @returns {string}
     */
    _hashEntryContent(contentJson) {
        return hashTermEntryContentBytes(this._textEncoder.encode(contentJson));
    }

    /**
     * @param {Uint8Array[]} contentBytesList
     * @param {string|null} compressionDictName
     * @param {(string|null)[]} [contentDictNameOverrides]
     * @param {string|null} [uniformRawContentDictName]
     * @returns {{storedChunks: Uint8Array[], contentDictNames: string[]|string, entryToStoredChunkIndexes: number[]|Uint32Array, entryToStoredChunkOffsets: number[]|Uint32Array}}
     */
    _createTermContentStorageChunks(contentBytesList, compressionDictName, contentDictNameOverrides = [], uniformRawContentDictName = null) {
        if (this._termContentStorageMode === TERM_CONTENT_STORAGE_MODE_RAW_BYTES) {
            const firstContentLength = contentBytesList[0]?.byteLength ?? 0;
            let useFixedSizePacking = firstContentLength > 0;
            for (let i = 1; i < contentBytesList.length && useFixedSizePacking; ++i) {
                if (contentBytesList[i].byteLength !== firstContentLength) {
                    useFixedSizePacking = false;
                }
            }
            let storedChunks;
            let entryToStoredChunkIndexes;
            let entryToStoredChunkOffsets;
            if (useFixedSizePacking) {
                const packed = packFixedSizeContentChunksIntoSlabs(
                    contentBytesList,
                    this._rawTermContentPackTargetBytes,
                    firstContentLength,
                );
                storedChunks = packed.packedChunks;
                entryToStoredChunkIndexes = new Uint32Array(contentBytesList.length);
                entryToStoredChunkOffsets = new Uint32Array(contentBytesList.length);
                for (let packedIndex = 0; packedIndex < packed.packedChunks.length; ++packedIndex) {
                    const rowStart = packed.packedRowStarts[packedIndex];
                    const rowCount = packed.packedRowCounts[packedIndex];
                    for (let localIndex = 0; localIndex < rowCount; ++localIndex) {
                        const rowIndex = rowStart + localIndex;
                        entryToStoredChunkIndexes[rowIndex] = packedIndex;
                        entryToStoredChunkOffsets[rowIndex] = localIndex * firstContentLength;
                    }
                }
            } else {
                const packed = packContentChunksIntoSlabs(contentBytesList, this._rawTermContentPackTargetBytes);
                storedChunks = packed.packedChunks;
                entryToStoredChunkIndexes = packed.sourceChunkIndices;
                entryToStoredChunkOffsets = packed.sourceChunkLocalOffsets;
            }
            if (typeof uniformRawContentDictName === 'string' && uniformRawContentDictName.length > 0) {
                return {
                    storedChunks,
                    contentDictNames: uniformRawContentDictName,
                    entryToStoredChunkIndexes,
                    entryToStoredChunkOffsets,
                };
            }
            return {
                storedChunks,
                contentDictNames: contentBytesList.map((contentBytes, index) => {
                    const override = contentDictNameOverrides[index];
                    if (typeof override === 'string' && override.length > 0) {
                        return override;
                    }
                    return isValidRawTermContentBinary(contentBytes) ?
                        RAW_TERM_CONTENT_DICT_NAME :
                        (isValidRawTermContentSharedGlossaryBinary(contentBytes) ? RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME : 'raw');
                }),
                entryToStoredChunkIndexes,
                entryToStoredChunkOffsets,
            };
        }
        /** @type {Uint8Array[]} */
        const storedChunks = [];
        /** @type {string[]} */
        const contentDictNames = [];
        for (let index = 0; index < contentBytesList.length; ++index) {
            const contentBytes = contentBytesList[index];
            const rawOverride = contentDictNameOverrides[index] ?? uniformRawContentDictName;
            const isSharedGlossary = (
                rawOverride === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME ||
                rawOverride === RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME
            );
            let storedBytes = contentBytes.buffer instanceof ArrayBuffer ? contentBytes : new Uint8Array(contentBytes);
            let effectiveDictName = isSharedGlossary ? rawOverride : 'raw';
            if (!isSharedGlossary && contentBytes.byteLength >= this._termContentCompressionMinBytes) {
                const compressed = compressTermContentZstd(contentBytes, compressionDictName);
                if (compressed.byteLength < contentBytes.byteLength) {
                    storedBytes = compressed;
                    effectiveDictName = compressionDictName ?? '';
                }
            }
            storedChunks.push(storedBytes);
            contentDictNames.push(effectiveDictName);
        }
        return {
            storedChunks,
            contentDictNames,
            entryToStoredChunkIndexes: storedChunks.map((_, index) => index),
            entryToStoredChunkOffsets: storedChunks.map(() => 0),
        };
    }

    /**
     * @param {number} rowCount
     * @returns {number}
     */
    _getTermBulkAddBatchSizeForCount(rowCount) {
        const baseline = this._termBulkAddBatchSize;
        if (!this._adaptiveTermBulkAddBatchSize) {
            return baseline;
        }
        let candidate = baseline;
        if (rowCount >= 300000) {
            candidate = 75000;
        } else if (rowCount >= 160000) {
            candidate = 75000;
        } else if (rowCount >= 60000) {
            candidate = 50000;
        } else if (rowCount >= 20000) {
            candidate = 37500;
        }
        return Math.max(1024, Math.min(100000, Math.max(baseline, candidate)));
    }

    /**
     * @param {Error} error
     * @returns {boolean}
     */
    _isRetryableBeginImmediateError(error) {
        return /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(error.message);
    }

    /**
     * @param {Error} error
     * @returns {boolean}
     */
    _isAlreadyInTransactionError(error) {
        return /cannot start a transaction within a transaction/i.test(error.message);
    }

    /**
     * @param {Error} error
     * @returns {boolean}
     */
    _isNoActiveTransactionError(error) {
        return /cannot commit - no transaction is active|cannot rollback - no transaction is active/i.test(error.message);
    }

    /**
     * @param {number} ms
     * @returns {Promise<void>}
     */
    async _sleep(ms) {
        if (ms <= 0) { return; }
        await new Promise((resolve) => {
            setTimeout(resolve, ms);
        });
    }

    /**
     * @param {import('@sqlite.org/sqlite-wasm').Database} db
     * @param {boolean} [allowExisting=true]
     * @returns {Promise<void>}
     * @throws {Error}
     */
    async _beginImmediateTransaction(db, allowExisting = true) {
        if (!this._retryBeginImmediateTransaction) {
            try {
                db.exec('BEGIN IMMEDIATE');
            } catch (e) {
                const error = toError(e);
                if (allowExisting && this._isAlreadyInTransactionError(error)) {
                    return;
                }
                throw error;
            }
            return;
        }
        const retryBackoffMs = [0, 8, 16, 32, 64, 128];
        /** @type {Error|null} */
        let lastError = null;
        for (let i = 0; i < retryBackoffMs.length; ++i) {
            await this._sleep(retryBackoffMs[i]);
            try {
                db.exec('BEGIN IMMEDIATE');
                return;
            } catch (e) {
                const error = toError(e);
                if (allowExisting && this._isAlreadyInTransactionError(error)) {
                    return;
                }
                lastError = error;
                if (!this._isRetryableBeginImmediateError(error) || i >= (retryBackoffMs.length - 1)) {
                    throw error;
                }
            }
        }
        if (lastError !== null) {
            throw lastError;
        }
        throw new Error('BEGIN IMMEDIATE failed with unknown error');
    }

    /** */
    _applyRuntimePragmas() {
        const db = this._requireDb();
        if (this._staticPragmasAppliedDb !== db) {
            db.exec('PRAGMA journal_mode = WAL');
            db.exec('PRAGMA temp_store = MEMORY');
            db.exec('PRAGMA foreign_keys = OFF');
            db.exec('PRAGMA locking_mode = NORMAL');
            this._staticPragmasAppliedDb = db;
        }
        db.exec('PRAGMA synchronous = NORMAL');
        db.exec('PRAGMA wal_autocheckpoint = 1000');
        db.exec('PRAGMA cache_size = -16384');
        db.exec('PRAGMA cache_spill = ON');
    }

    /** */
    _applyImportPragmas() {
        const db = this._requireDb();
        /**
         * @param {string} sql
         * @returns {boolean} True when executed, false when skipped inside a transaction.
         * @throws {Error} When a PRAGMA fails for a reason other than an active transaction.
         */
        const execBestEffort = (sql) => {
            try {
                db.exec(sql);
                return true;
            } catch (e) {
                const message = toError(e).message;
                if (!/inside a transaction|cannot change .* within a transaction/i.test(message)) {
                    throw e;
                }
                reportDiagnostics('dictionary-import-pragma-skipped', {
                    sql,
                    reason: message,
                });
                return false;
            }
        };
        if (this._staticPragmasAppliedDb !== db) {
            const walOk = execBestEffort('PRAGMA journal_mode = WAL');
            const tempOk = execBestEffort('PRAGMA temp_store = MEMORY');
            const fkOk = execBestEffort('PRAGMA foreign_keys = OFF');
            // OPFS-backed sqlite handles can see generic I/O/CANTOPEN failures under
            // contention when EXCLUSIVE mode is held for long imports. Keep NORMAL
            // here so concurrent extension handles can continue to cooperate.
            const lockOk = execBestEffort('PRAGMA locking_mode = NORMAL');
            if (walOk && tempOk && fkOk && lockOk) {
                this._staticPragmasAppliedDb = db;
            }
        }
        execBestEffort('PRAGMA synchronous = OFF');
        execBestEffort('PRAGMA cache_size = -131072');
        execBestEffort('PRAGMA cache_spill = OFF');
        execBestEffort('PRAGMA wal_autocheckpoint = 0');
    }

    /**
     * @param {import('dictionary-database').MatchSource} matchSource
     * @param {import('dictionary-database').MatchType} matchType
     * @param {import('dictionary-database').DatabaseTermEntryWithId} row
     * @param {number} index
     * @returns {import('dictionary-database').TermEntry}
     */
    _createTerm(matchSource, matchType, row, index) {
        this._assertTermDictionaryNotQuarantined(row.dictionary);
        const {sequence} = row;
        return {
            index,
            matchType,
            matchSource,
            term: row.expression,
            reading: row.reading,
            definitionTags: this._splitField(row.definitionTags || row.tags),
            termTags: this._splitField(row.termTags),
            rules: this._splitField(row.rules),
            definitions: row.glossary,
            score: row.score,
            dictionary: row.dictionary,
            id: row.id,
            sequence: typeof sequence === 'number' ? sequence : -1,
        };
    }

    /**
     * @param {import('dictionary-database').DatabaseKanjiEntry} row
     * @param {import('dictionary-database').FindMultiBulkData<string>} data
     * @returns {import('dictionary-database').KanjiEntry}
     */
    _createKanji(row, {itemIndex: index}) {
        const {stats} = row;
        return {
            index,
            character: row.character,
            onyomi: this._splitField(row.onyomi),
            kunyomi: this._splitField(row.kunyomi),
            tags: this._splitField(row.tags),
            definitions: row.meanings,
            stats: typeof stats === 'object' && stats !== null ? stats : {},
            dictionary: row.dictionary,
        };
    }

    /**
     * @param {import('dictionary-database').DatabaseTermMeta} row
     * @param {import('dictionary-database').FindMultiBulkData<string>} data
     * @returns {import('dictionary-database').TermMeta}
     * @throws {Error}
     */
    _createTermMeta({expression: term, mode, data, dictionary}, {itemIndex: index}) {
        switch (mode) {
            case 'freq':
                return {
                    index,
                    term,
                    mode: 'freq',
                    data: /** @type {import('dictionary-data').GenericFrequencyData | import('dictionary-data').TermMetaFrequencyDataWithReading} */ (data),
                    dictionary,
                };
            case 'pitch':
                return {
                    index,
                    term,
                    mode: 'pitch',
                    data: /** @type {import('dictionary-data').TermMetaPitchData} */ (data),
                    dictionary,
                };
            case 'ipa':
                return {
                    index,
                    term,
                    mode: 'ipa',
                    data: /** @type {import('dictionary-data').TermMetaPhoneticData} */ (data),
                    dictionary,
                };
            default:
                throw new Error(`Unknown mode: ${mode}`);
        }
    }

    /**
     * @param {import('dictionary-database').DatabaseKanjiMeta} row
     * @param {import('dictionary-database').FindMultiBulkData<string>} data
     * @returns {import('dictionary-database').KanjiMeta}
     */
    _createKanjiMeta({character, mode, data, dictionary}, {itemIndex: index}) {
        return {index, character, mode, data, dictionary};
    }

    /**
     * @param {import('dictionary-database').MediaDataArrayBufferContent} row
     * @param {import('dictionary-database').FindMultiBulkData<import('dictionary-database').MediaRequest>} data
     * @returns {import('dictionary-database').Media}
     */
    _createMedia(row, {itemIndex: index}) {
        const {dictionary, path, mediaType, width, height, content} = row;
        return {index, dictionary, path, mediaType, width, height, content};
    }
}
