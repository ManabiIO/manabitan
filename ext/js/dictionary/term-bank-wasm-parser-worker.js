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
import {buildTermLookupFilter, buildTermLookupLeadByteMask} from './term-lookup-route.js';
import {
    consumeLastTermBankWasmParseProfile,
    copyWasmBackedColumnChunkForWorker,
    encodePrecompressedPackedRecordFieldsNative,
    inflateCompressedTermBankSourcesWasm,
    initializeTermBankWasmParser,
    packPrecompressedContentSpansNative,
    parseTermBankWithWasmColumnChunks,
    estimateDenseFormBankRows,
    setTermBankWasmModule,
    TermBankWasmResourceError,
    withColumnarContentBlocksNative,
    wrapColumnarContentBlocksRawZstdMbc2Native,
} from './term-bank-wasm-parser.js';
import {safePerformance} from '../core/safe-performance.js';
import {snapshotTermBankExperiments} from './term-bank-experiments.js';
import {prepareTermLookupIndexesFromPreinternedPlan} from './term-lookup-index-preparation.js';
import {shouldBorrowProjectedTermContent, shouldOwnTermContentBytes} from './term-content-ownership.js';
import {RAW_TERM_CONTENT_INLINE_BLOCK_MAX_BATCH_BLOCKS} from './raw-term-content.js';
import {encodePrecompressedPackedRecordFields} from './term-record-packed-fields.js';
import {
    compressTermContentZstd,
    compressTermContentZstdSpansBatch,
    finishWrappedTermContentZstdSpansBatch,
    initializeTermContentZstd,
    prepareWrappedTermContentZstdSpansBatch,
} from './zstd-term-content.js';

const DEFAULT_PRECOMPRESS_BLOCK_TARGET_BYTES = 768 * 1024;
const COLUMNAR_BLOCK_MIN_SOURCE_BYTES = 16 * 1024;
const COLUMNAR_MEDIUM_GROUP_MIN_BYTES = 128 * 1024;
const COLUMNAR_MEDIUM_GROUP_MAX_BYTES = 6 * 1024 * 1024;
// Bound the bytes needed to decode one cold definition. Choose the Zstd
// profile from the whole packed group so splitting it keeps the large-group
// matcher and does not send its smaller blocks through level -3.
const COLUMNAR_MEDIUM_GROUP_TARGET_BYTES = 256 * 1024;
const COLUMNAR_MEDIUM_GROUP_ZSTD_LEVEL = -3;
const COLUMNAR_LARGE_GROUP_MIN_BYTES = 1024 * 1024;
const COLUMNAR_BALANCED_GROUP_TARGET_BYTES = 1024 * 1024;
// Large glossary groups can spend more time finding matches than parsing.
// Let the initial write use a longer search stride. Background repacking
// still decides independently whether it can save space.
const COLUMNAR_LARGE_COMPACT_LEVEL = -32;
const COLUMNAR_LARGE_BALANCED_LEVEL = -48;
const COLUMNAR_FAST_GROUP_ZSTD_LEVEL = -2;
const COLUMNAR_SMALL_GROUP_MAX_BYTES = 768 * 1024;
const DEFAULT_CONTENT_BLOCK_ZSTD_LEVEL = 1;
// Keep per-worker Zstd WASM scratch bounded while allowing multi-block batching.
const PRECOMPRESS_WINDOW_MAX_BYTES = 4 * 1024 * 1024;
const PRECOMPRESS_MAX_GROUP_ROWS = 262_144;
const MAX_COALESCED_CONTENT_RUNS = 4096;
const MIN_CONTENT_SPANS_PER_COALESCED_RUN = 4;
const ZIP_LOCAL_FILE_HEADER_LENGTH = 30;
const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES = 128 * 1024 * 1024;
const DIRECT_BLOB_COALESCE_MAX_GAP_BYTES = 256 * 1024;
const DIRECT_BLOB_COALESCE_MAX_SPAN_BYTES = 16 * 1024 * 1024;
const DIRECT_BLOB_EXTRA_SLACK_BYTES = 256;

/** @typedef {import('./term-bank-wasm-parser.js').TermBankColumnParserOptions} ParserOptions */
/** @typedef {{compressionMethod: unknown, compressedSize: unknown, uncompressedSize: unknown, signature: unknown, filename?: unknown}} CompressedSourceMetadata */
/** @typedef {{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename?: string}} CompressedTermBankSource */
/** @typedef {{type: 'initialize', module: unknown, zstdModule?: unknown, zstdDictionary?: unknown}} InitializeRequest */
/** @typedef {{type: 'warm-first-import', source: CompressedTermBankSource, uniformSource?: CompressedTermBankSource|null, passes?: unknown}} WarmupRequest */
/** @typedef {{type: 'begin-run', runId: unknown, archive: unknown}} BeginRunRequest */
/** @typedef {{type: 'end-run', runId: unknown}} EndRunRequest */
/** @typedef {{type: 'parse', id: unknown, directRunId?: unknown, directEntries?: unknown, sourceBuffers?: unknown, sourceMetadata?: unknown, zstdModule?: unknown, zstdDictionary?: unknown, sourceSentEpochMs?: unknown, version: unknown, chunkSize?: unknown, options?: unknown}} ParseRequest */

Reflect.set(globalThis, '__manabitanTermBankParserWorker', true);

/** @type {Promise<void>|null} */
let initialization = null;
/** @type {Promise<boolean>|null} */
let zstdInitialization = null;
let zstdReady = false;
/** @type {Promise<void>} */
let parseQueue = Promise.resolve();
/** @type {Map<number, Blob>} */
const activeRunArchives = new Map();

/**
 * @param {unknown} zstdModule
 * @param {unknown} zstdDictionary
 * @param {boolean} allowFetchFallback
 * @returns {Promise<boolean>}
 */
function ensureZstdInitialized(zstdModule, zstdDictionary, allowFetchFallback) {
    if (zstdReady) { return Promise.resolve(true); }
    if (zstdInitialization !== null) { return zstdInitialization; }
    const hasSuppliedAssets = (
        zstdModule instanceof WebAssembly.Module &&
        zstdDictionary instanceof Uint8Array &&
        zstdDictionary.byteLength > 0
    );
    if (!hasSuppliedAssets && !allowFetchFallback) {
        return Promise.resolve(false);
    }
    const assets = hasSuppliedAssets ?
        {module: zstdModule, dictionary: zstdDictionary} :
        void 0;
    zstdInitialization = initializeTermContentZstd(assets, {prewarmWorkers: false}).then(
        () => {
            zstdReady = true;
            return true;
        },
        () => {
            zstdInitialization = null;
            return false;
        },
    );
    return zstdInitialization;
}

/**
 * Compresses complete group-local unique term content blocks directly out of
 * the live WASM parser heap before the chunk crosses the worker boundary.
 * @param {import('./term-bank-wasm-parser.js').TermBankColumnChunk} chunk
 * @param {number} blockTargetBytes
 * @param {import('dictionary-importer').ImportExperiments} experiments
 * @param {import('./term-bank-wasm-parser.js').TermBankWasmExports|null} [wasm=null]
 * @param {number} [compressionLevel]
 * @param {boolean} [compactStorageTarget=true]
 * @param {boolean} [balancedStorageTarget=false]
 * @param {boolean} [rawColumnarInitialWrite=false]
 * @returns {import('./zstd-term-content.js').PrecompressedTermContentBlocks|null}
 */
function tryPrecompressChunkTermContent(chunk, blockTargetBytes, experiments, wasm = null, compressionLevel = void 0, compactStorageTarget = true, balancedStorageTarget = false, rawColumnarInitialWrite = false) {
    if (
        chunk.contentRowStart !== 0 ||
        chunk.rowCount <= 0 ||
        chunk.rowCount > PRECOMPRESS_MAX_GROUP_ROWS ||
        !(chunk.contentBytesBuffer instanceof Uint8Array) ||
        !(chunk.contentMetaList instanceof Uint32Array) ||
        !(chunk.contentUniqueIndexList instanceof Uint32Array) ||
        chunk.contentUniqueIndexList.length !== chunk.rowCount
    ) {
        return null;
    }
    /** @type {unknown} */
    const rawPlanValue = chunk.contentDedupPlan;
    if (typeof rawPlanValue !== 'object' || rawPlanValue === null) {
        return null;
    }
    const rawPlan = /** @type {{sourceRowCount?: unknown, uniqueCount?: unknown, uniqueRowIndexes?: unknown}} */ (rawPlanValue);
    if (rawPlan.sourceRowCount !== chunk.rowCount) {
        return null;
    }
    const uniqueCount = rawPlan.uniqueCount;
    const uniqueRowIndexes = rawPlan.uniqueRowIndexes;
    if (
        typeof uniqueCount !== 'number' || !Number.isSafeInteger(uniqueCount) ||
        uniqueCount <= 0 || uniqueCount > chunk.rowCount ||
        !(uniqueRowIndexes instanceof Uint32Array) || uniqueRowIndexes.length !== uniqueCount
    ) {
        return null;
    }
    const contentMeta = chunk.contentMetaList;
    const useUniqueMeta = chunk.contentMetaByUniqueIndex === true;
    if (contentMeta.length < (useUniqueMeta ? uniqueCount : chunk.rowCount) * 4) {
        return null;
    }
    const baseOffset = chunk.contentBytesBaseOffset ?? 0;
    const slabLength = chunk.contentBytesLength ?? (chunk.contentBytesBuffer.byteLength - baseOffset);
    if (slabLength <= 0 || baseOffset < 0 || baseOffset + slabLength > chunk.contentBytesBuffer.byteLength) {
        return null;
    }
    const source = chunk.contentBytesBuffer.subarray(baseOffset, baseOffset + slabLength);
    const sourceByteLength = source.byteLength;
    const targetBytes = Number.isSafeInteger(blockTargetBytes) && blockTargetBytes > 0 ?
        blockTargetBytes :
        DEFAULT_PRECOMPRESS_BLOCK_TARGET_BYTES;
    const tPackStart = safePerformance.now();
    // Columnar MBC5 (`raw-block-v5`) separates frequency-interned tag tuples
    // from NUL-delimited tokenized glossaries and addresses entries by index,
    // removing the 1 MiB byte-offset cap and eliminating MRF5 length columns.
    const useMediumColumnarGroup = compactStorageTarget && sourceByteLength >= COLUMNAR_MEDIUM_GROUP_MIN_BYTES && sourceByteLength <= COLUMNAR_MEDIUM_GROUP_MAX_BYTES;
    const useBalancedColumnarGroup = !compactStorageTarget && balancedStorageTarget;
    const columnarTargetBytes = useMediumColumnarGroup ?
        COLUMNAR_MEDIUM_GROUP_TARGET_BYTES :
        (useBalancedColumnarGroup ? COLUMNAR_BALANCED_GROUP_TARGET_BYTES : Math.max(targetBytes, 1024 * 1024));
    /** @type {Uint8Array[]} */
    const blockBatches = [];
    /** @type {number[]} */
    const blockBatchCountsList = [];
    /** @type {Uint32Array|null} */
    let blockCompressedLengths = null;
    let compressedBytes = 0;
    let envelopeMs = 0;
    let packMs = 0;
    let compressMs = 0;
    let columnarBlocks = false;
    let rawZstdInitialWrite = false;
    /** @type {Uint32Array|null} */
    let uniqueLengths = null;
    /** @type {Uint32Array|null} */
    let uniqueRawLengths = null;
    /** @type {Uint32Array|null} */
    let uniqueHash1s = null;
    /** @type {Uint32Array|null} */
    let uniqueHash2s = null;
    /** @type {Uint32Array|null} */
    let blockUncompressedLengths = null;
    /** @type {Uint32Array|null} */
    let blockStartIndexes = null;
    /** @type {Uint32Array|null} */
    let spanOffsets = null;
    /** @type {Uint32Array|null} */
    let spanLengths = null;
    /** @type {Uint32Array|null} */
    let spanBlockStarts = null;
    let uncompressedBytes = 0;
    const compressFromSource = (
        /** @type {Uint8Array} */ compressSource,
        /** @type {Uint32Array} */ localSpanOffsets,
        /** @type {Uint32Array} */ localSpanLengths,
        /** @type {Uint32Array} */ localSpanBlockStarts,
        /** @type {Uint32Array} */ localBlockUncompressedLengths,
        /** @type {boolean} */ isColumnar,
    ) => {
        const blockCount = localBlockUncompressedLengths.length;
        const largeGroup = isColumnar && compressSource.byteLength >= COLUMNAR_LARGE_GROUP_MIN_BYTES;
        let level = DEFAULT_CONTENT_BLOCK_ZSTD_LEVEL;
        if (typeof compressionLevel === 'number') {
            level = compressionLevel;
        } else if (isColumnar && useMediumColumnarGroup) {
            level = largeGroup ? COLUMNAR_LARGE_COMPACT_LEVEL : COLUMNAR_MEDIUM_GROUP_ZSTD_LEVEL;
        } else if (isColumnar && useBalancedColumnarGroup) {
            level = largeGroup ? COLUMNAR_LARGE_BALANCED_LEVEL : COLUMNAR_FAST_GROUP_ZSTD_LEVEL;
        }
        const tCompressStart = safePerformance.now();
        try {
            for (let wStart = 0; wStart < blockCount;) {
                let wEnd = wStart + 1;
                let windowBytes = localBlockUncompressedLengths[wStart];
                while (wEnd < blockCount && windowBytes + localBlockUncompressedLengths[wEnd] <= PRECOMPRESS_WINDOW_MAX_BYTES) {
                    windowBytes += localBlockUncompressedLengths[wEnd];
                    ++wEnd;
                }
                const spanStart = localSpanBlockStarts[wStart];
                const spanEnd = localSpanBlockStarts[wEnd];
                const offsets = localSpanOffsets.subarray(spanStart, spanEnd);
                const lengths = localSpanLengths.subarray(spanStart, spanEnd);
                const blockLengths = localBlockUncompressedLengths.subarray(wStart, wEnd);
                const compressWindow = (/** @type {number} */ windowLevel) => {
                    const prepared = prepareWrappedTermContentZstdSpansBatch(compressSource, offsets, lengths, blockLengths, null, experiments, windowLevel);
                    return finishWrappedTermContentZstdSpansBatch(prepared);
                };
                let result = compressWindow(level);
                // Don't let incompressible data force the entire group back
                // through the coordinator. Retry only this window and retain
                // the denser matcher for subsequent windows of the same group.
                if (
                    largeGroup && typeof compressionLevel === 'undefined' &&
                    level < COLUMNAR_FAST_GROUP_ZSTD_LEVEL && result.bytes.byteLength >= windowBytes
                ) {
                    level = COLUMNAR_FAST_GROUP_ZSTD_LEVEL;
                    result = compressWindow(level);
                }
                const ownedBytes = (
                    result.bytes.buffer instanceof ArrayBuffer &&
                    result.bytes.byteOffset === 0 &&
                    result.bytes.byteLength === result.bytes.buffer.byteLength
                ) ?
                    result.bytes :
                    new Uint8Array(result.bytes);
                blockBatches.push(ownedBytes);
                blockBatchCountsList.push(wEnd - wStart);
                compressedBytes += ownedBytes.byteLength;
                envelopeMs += result.envelopeMs;
                if (wStart === 0 && wEnd === blockCount) {
                    blockCompressedLengths = result.blockCompressedLengths;
                } else {
                    blockCompressedLengths ??= new Uint32Array(blockCount);
                    blockCompressedLengths.set(result.blockCompressedLengths, wStart);
                }
                wStart = wEnd;
            }
        } catch (_) {
            return false;
        }
        compressMs = Math.max(0, safePerformance.now() - tCompressStart - envelopeMs);
        return blockCompressedLengths !== null && compressedBytes > 0 && compressedBytes < uncompressedBytes;
    };
    /** @type {boolean|null} */
    const columnarResult = sourceByteLength >= COLUMNAR_BLOCK_MIN_SOURCE_BYTES ?
        withColumnarContentBlocksNative(wasm, {
            source,
            contentMeta,
            uniqueRowIndexes,
            uniqueCount,
            useUniqueMeta,
            targetBytes: columnarTargetBytes,
            compactDedup: useMediumColumnarGroup || (!useBalancedColumnarGroup && sourceByteLength <= COLUMNAR_SMALL_GROUP_MAX_BYTES),
            noNulGuaranteed: true,
            compactKana: !useBalancedColumnarGroup,
            reserveRawZstdHeadroom: rawColumnarInitialWrite && typeof compressionLevel === 'undefined',
            deadScratchRegions: chunk.retiredScratchRegions,
        }, (columnarPacked) => {
            uniqueLengths = new Uint32Array(uniqueCount);
            uniqueLengths.fill(1);
            uniqueRawLengths = new Uint32Array(uniqueCount);
            if (useUniqueMeta) {
                for (let u = 0, m = 1; u < uniqueCount; ++u, m += 4) {
                    uniqueRawLengths[u] = contentMeta[m];
                }
            } else {
                for (let u = 0; u < uniqueCount; ++u) {
                    uniqueRawLengths[u] = contentMeta[uniqueRowIndexes[u] * 4 + 1];
                }
            }
            uniqueHash1s = columnarPacked.uniqueHash1s;
            uniqueHash2s = columnarPacked.uniqueHash2s;
            blockStartIndexes = columnarPacked.blockStartIndexes;
            blockUncompressedLengths = columnarPacked.blockUncompressedLengths;
            spanOffsets = columnarPacked.blockOffsets;
            spanLengths = columnarPacked.blockUncompressedLengths;
            const bc = blockUncompressedLengths.length;
            spanBlockStarts = new Uint32Array(bc + 1);
            for (let b = 0; b <= bc; ++b) { spanBlockStarts[b] = b; }
            uncompressedBytes = columnarPacked.packedBuffer.byteLength;
            packMs = Math.max(0, safePerformance.now() - tPackStart);
            columnarBlocks = true;
            if (rawColumnarInitialWrite && typeof compressionLevel === 'undefined') {
                const tWrapStart = safePerformance.now();
                const wrapped = wrapColumnarContentBlocksRawZstdMbc2Native(
                    wasm,
                    columnarPacked.packedBuffer,
                    spanOffsets,
                    blockUncompressedLengths,
                    columnarPacked.packedBufferCapacity ?? 0,
                );
                if (wrapped !== null) {
                    blockBatches.push(wrapped.bytes);
                    blockBatchCountsList.push(bc);
                    blockCompressedLengths = wrapped.blockCompressedLengths;
                    compressedBytes = wrapped.bytes.byteLength;
                    envelopeMs = Math.max(0, safePerformance.now() - tWrapStart);
                    compressMs = 0;
                    rawZstdInitialWrite = true;
                    return true;
                }
            }
            return compressFromSource(
                columnarPacked.packedBuffer,
                spanOffsets,
                spanLengths,
                spanBlockStarts,
                blockUncompressedLengths,
                true,
            );
        }) :
        null;
    if (columnarResult === false) {
        return null;
    }
    if (columnarResult !== true) {
        const runCapacity = Math.min(MAX_COALESCED_CONTENT_RUNS, Math.floor(uniqueCount / MIN_CONTENT_SPANS_PER_COALESCED_RUN));
        const nativePacked = packPrecompressedContentSpansNative(wasm, {
            contentMeta,
            uniqueRowIndexes,
            uniqueCount,
            useUniqueMeta,
            sourceByteLength,
            targetBytes,
            runCapacity,
        });
        if (nativePacked !== null) {
            ({
                uniqueLengths,
                uniqueHash1s,
                uniqueHash2s,
                blockUncompressedLengths,
                blockStartIndexes,
                spanOffsets,
                spanLengths,
                spanBlockStarts,
                uncompressedBytes,
            } = nativePacked);
        } else {
            // Single pass: validate unique spans, build `uniqueLengths`/`uniqueHash1s`/`uniqueHash2s`,
            // partition into target-sized blocks, and coalesce contiguous source runs without a second scan.
            uniqueLengths = new Uint32Array(uniqueCount);
            uniqueHash1s = new Uint32Array(uniqueCount);
            uniqueHash2s = new Uint32Array(uniqueCount);
            /** @type {Uint32Array|null} */
            let fallbackUniqueOffsets = null;
            let runOffsets = runCapacity > 0 ? new Uint32Array(runCapacity) : null;
            let runLengths = runCapacity > 0 ? new Uint32Array(runCapacity) : null;
            /** @type {number[]|null} */
            let runBlockStartIndexes = runCapacity > 0 ? [0] : null;
            if (runOffsets === null) {
                fallbackUniqueOffsets = new Uint32Array(uniqueCount);
            }
            /** @type {number[]} */
            const blockUncompressedList = [];
            /** @type {number[]} */
            const blockStartList = [0];
            let runCount = 0;
            let runEnd = 0;
            let firstBlockRun = 0;
            let blockBytes = 0;
            const metaLimit = contentMeta.length;
            for (let u = 0; u < uniqueCount; ++u) {
                const metaIndex = (useUniqueMeta ? u : uniqueRowIndexes[u]) * 4;
                if (metaIndex + 3 >= metaLimit) { return null; }
                const offset = contentMeta[metaIndex];
                const length = contentMeta[metaIndex + 1];
                if (offset > sourceByteLength || length > sourceByteLength - offset) {
                    return null;
                }
                uniqueLengths[u] = length;
                uniqueHash1s[u] = contentMeta[metaIndex + 2];
                uniqueHash2s[u] = contentMeta[metaIndex + 3];
                uncompressedBytes += length;
                if (blockBytes > 0 && blockBytes + length > targetBytes && length > 0) {
                    if (blockBytes > 0xffffffff) { return null; }
                    blockUncompressedList.push(blockBytes);
                    blockStartList.push(u);
                    runBlockStartIndexes?.push(runCount);
                    blockBytes = 0;
                    firstBlockRun = runCount;
                }
                blockBytes += length;
                if (runOffsets !== null && runLengths !== null) {
                    if (runCount > firstBlockRun && offset === runEnd) {
                        runLengths[runCount - 1] += length;
                    } else if (runCount < runCapacity) {
                        runOffsets[runCount] = offset;
                        runLengths[runCount] = length;
                        ++runCount;
                    } else {
                        // Rare fragmented slab: materialize exact per-entry offsets lazily.
                        fallbackUniqueOffsets = new Uint32Array(uniqueCount);
                        for (let k = 0; k < u; ++k) {
                            fallbackUniqueOffsets[k] = contentMeta[(useUniqueMeta ? k : uniqueRowIndexes[k]) * 4];
                        }
                        fallbackUniqueOffsets[u] = offset;
                        runOffsets = null;
                        runLengths = null;
                        runBlockStartIndexes = null;
                    }
                    runEnd = offset + length;
                } else if (fallbackUniqueOffsets !== null) {
                    fallbackUniqueOffsets[u] = offset;
                }
            }
            if (blockBytes > 0xffffffff) { return null; }
            blockUncompressedList.push(blockBytes);
            blockStartList.push(uniqueCount);
            runBlockStartIndexes?.push(runCount);
            if (uncompressedBytes === 0 || !Number.isSafeInteger(uncompressedBytes)) {
                return null;
            }
            blockUncompressedLengths = Uint32Array.from(blockUncompressedList);
            blockStartIndexes = Uint32Array.from(blockStartList);
            if (blockUncompressedLengths.length === 0) { return null; }
            for (let b = 0; b < blockUncompressedLengths.length; ++b) {
                if (blockUncompressedLengths[b] === 0) { return null; }
            }
            spanOffsets = runOffsets !== null ? runOffsets.subarray(0, runCount) : /** @type {Uint32Array} */ (fallbackUniqueOffsets);
            spanLengths = runLengths !== null ? runLengths.subarray(0, runCount) : uniqueLengths;
            spanBlockStarts = runBlockStartIndexes !== null ? Uint32Array.from(runBlockStartIndexes) : blockStartIndexes;
        }
        packMs = Math.max(0, safePerformance.now() - tPackStart);
        if (!compressFromSource(source, spanOffsets, spanLengths, spanBlockStarts, blockUncompressedLengths, false)) {
            return null;
        }
    }
    if (
        blockCompressedLengths === null ||
        blockUncompressedLengths === null ||
        blockStartIndexes === null ||
        uniqueLengths === null ||
        uniqueHash1s === null ||
        uniqueHash2s === null
    ) {
        return null;
    }
    const inlineBlockOffsets = blockStartIndexes.length - 1 <= RAW_TERM_CONTENT_INLINE_BLOCK_MAX_BATCH_BLOCKS;
    /** @type {import('./term-record-packed-fields.js').PrecompressedPackedRecordFields|null} */
    let recordFields = null;
    /** @type {Map<string, import('./term-record-packed-fields.js').PrecompressedPackedRecordFields>|null} */
    let recordFieldsBySegment = null;
    if (experiments.experimentalReferenceTableFields === true) {
        if (chunk.preparedLookupIndexes instanceof Map && chunk.preparedLookupIndexes.size > 1) {
            /** @type {Map<string, import('./term-record-packed-fields.js').PrecompressedPackedRecordFields>} */
            const bySegment = new Map();
            for (const segKey of chunk.preparedLookupIndexes.keys()) {
                const sep = segKey.indexOf(':');
                if (sep <= 0) { continue; }
                const segStart = Number(segKey.slice(0, sep));
                const segRows = Number(segKey.slice(sep + 1));
                if (!Number.isInteger(segStart) || !Number.isInteger(segRows) || segStart < 0 || segRows < 512 || segStart + segRows > chunk.rowCount) {
                    continue;
                }
                const segParams = {
                    rowCount: segRows,
                    uniqueIndexList: chunk.contentUniqueIndexList.subarray(segStart, segStart + segRows),
                    uniqueLengths,
                    blockStartIndexes,
                    blockUncompressedLengths,
                    scoreList: chunk.scoreList.subarray(segStart, segStart + segRows),
                    inlineBlockOffsets,
                    ...(columnarBlocks ? {unitLengths: true} : {}),
                    compactStorageTarget,
                    balancedStorageTarget,
                };
                const encoded = encodePrecompressedPackedRecordFieldsNative(wasm, segParams) ?? encodePrecompressedPackedRecordFields(segParams);
                if (encoded !== null) {
                    bySegment.set(segKey, encoded);
                }
            }
            if (bySegment.size > 0) {
                recordFieldsBySegment = bySegment;
            }
        } else {
            const recordFieldParams = {
                rowCount: chunk.rowCount,
                uniqueIndexList: chunk.contentUniqueIndexList,
                uniqueLengths,
                blockStartIndexes,
                blockUncompressedLengths,
                scoreList: chunk.scoreList,
                inlineBlockOffsets,
                ...(columnarBlocks ? {unitLengths: true} : {}),
                compactStorageTarget,
                balancedStorageTarget,
            };
            recordFields = encodePrecompressedPackedRecordFieldsNative(wasm, recordFieldParams) ?? encodePrecompressedPackedRecordFields(recordFieldParams);
        }
    }
    return {
        compressionDictName: null,
        blockBatches,
        blockBatchCounts: Uint32Array.from(blockBatchCountsList),
        blockCompressedLengths,
        blockUncompressedLengths,
        blockStartIndexes,
        uniqueLengths,
        ...(uniqueRawLengths !== null ? {uniqueRawLengths} : {}),
        uniqueHash1s,
        uniqueHash2s,
        uncompressedBytes,
        compressedBytes,
        packMs,
        compressMs,
        envelopeMs,
        ...(columnarBlocks ? {columnarBlocks: true} : {}),
        ...(rawZstdInitialWrite ? {rawZstdInitialWrite: true} : {}),
        ...(recordFields !== null ? {recordFields} : {}),
        ...(recordFieldsBySegment !== null ? {recordFieldsBySegment} : {}),
    };
}

self.addEventListener('message', onMessage);

/**
 * Reads and verifies a group of raw ZIP term-bank payloads directly from a
 * structured-cloned Blob handle inside the parser worker, coalescing adjacent
 * entries into bounded range reads while preserving original bank order.
 * @param {Blob|null} archive
 * @param {unknown[]} rawEntries
 * @returns {Promise<CompressedTermBankSource[]>}
 */
async function readDirectTermBankEntries(archive, rawEntries) {
    if (!(archive instanceof Blob)) {
        throw new DictionarySourceIntegrityError('Worker-direct ZIP archive handle is unavailable');
    }
    if (rawEntries.length === 0) {
        throw new DictionarySourceIntegrityError('Worker-direct ZIP entry list is empty');
    }
    const archiveSize = archive.size;
    if (!Number.isSafeInteger(archiveSize) || archiveSize < ZIP_LOCAL_FILE_HEADER_LENGTH) {
        throw new DictionarySourceIntegrityError('Worker-direct ZIP archive size is invalid');
    }
    /** @type {Array<{offset: number, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename: string, rawFilename: Uint8Array|null, readLength: number, spanIndex: number}>} */
    const entries = new Array(rawEntries.length);
    for (let i = 0; i < rawEntries.length; ++i) {
        const raw = /** @type {Record<string, unknown>|null} */ (
            typeof rawEntries[i] === 'object' ? rawEntries[i] : null
        );
        if (raw === null) {
            throw new DictionarySourceIntegrityError('Worker-direct ZIP entry metadata is invalid');
        }
        const offset = raw.offset;
        const compressionMethod = raw.compressionMethod;
        const compressedSize = raw.compressedSize;
        const uncompressedSize = raw.uncompressedSize;
        const signature = raw.signature;
        const filename = raw.filename;
        const rawFilename = raw.rawFilename;
        if (
            typeof filename !== 'string' ||
            (compressionMethod !== 0 && compressionMethod !== 8) ||
            typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
            typeof compressedSize !== 'number' || !Number.isSafeInteger(compressedSize) || compressedSize < 0 ||
            compressedSize > RAW_ZIP_WHOLE_ARCHIVE_MAX_BYTES ||
            typeof uncompressedSize !== 'number' || !Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0 ||
            typeof signature !== 'number' || !Number.isInteger(signature) || signature < 0 || signature > 0xffffffff ||
            (rawFilename !== null && typeof rawFilename !== 'undefined' && !(rawFilename instanceof Uint8Array)) ||
            (compressionMethod === 0 && compressedSize !== uncompressedSize) ||
            offset > archiveSize - ZIP_LOCAL_FILE_HEADER_LENGTH
        ) {
            throw new DictionarySourceIntegrityError(`Raw ZIP metadata is invalid for '${typeof filename === 'string' ? filename : 'unknown'}'`);
        }
        const validRawFilename = rawFilename instanceof Uint8Array ? rawFilename : null;
        if (validRawFilename !== null && validRawFilename.byteLength > 0xffff) {
            throw new DictionarySourceIntegrityError(`Raw ZIP filename length is invalid for '${filename}'`);
        }
        const expectedFilenameLength = validRawFilename !== null ? validRawFilename.byteLength : 0;
        const readLength = Math.min(
            archiveSize - offset,
            ZIP_LOCAL_FILE_HEADER_LENGTH + expectedFilenameLength + compressedSize + DIRECT_BLOB_EXTRA_SLACK_BYTES,
        );
        entries[i] = {
            offset,
            compressionMethod,
            compressedSize,
            uncompressedSize,
            signature,
            filename,
            rawFilename: validRawFilename,
            readLength,
            spanIndex: -1,
        };
    }
    const order = entries.map((_, index) => index);
    order.sort((a, b) => entries[a].offset - entries[b].offset);
    /** @type {Array<{start: number, end: number}>} */
    const spans = [];
    for (const index of order) {
        const entry = entries[index];
        const entryStart = entry.offset;
        const entryEnd = entry.offset + entry.readLength;
        const previous = spans.length > 0 ? spans[spans.length - 1] : null;
        if (previous !== null && entryStart <= previous.end + DIRECT_BLOB_COALESCE_MAX_GAP_BYTES) {
            const mergedEnd = Math.max(previous.end, entryEnd);
            if (mergedEnd - previous.start <= DIRECT_BLOB_COALESCE_MAX_SPAN_BYTES) {
                previous.end = mergedEnd;
                entry.spanIndex = spans.length - 1;
                continue;
            }
        }
        entry.spanIndex = spans.length;
        spans.push({start: entryStart, end: entryEnd});
    }
    const spanBuffers = await Promise.all(spans.map(async (span) => {
        const buf = await archive.slice(span.start, span.end).arrayBuffer();
        if (buf.byteLength !== span.end - span.start) {
            throw new DictionarySourceIntegrityError('Raw ZIP range read is incomplete');
        }
        return new Uint8Array(buf);
    }));
    /** @type {CompressedTermBankSource[]} */
    const results = new Array(entries.length);
    for (let i = 0; i < entries.length; ++i) {
        const entry = entries[i];
        const span = spans[entry.spanIndex];
        const spanBytes = spanBuffers[entry.spanIndex];
        const headerOffset = entry.offset - span.start;
        if (headerOffset < 0 || headerOffset > spanBytes.byteLength - ZIP_LOCAL_FILE_HEADER_LENGTH) {
            throw new DictionarySourceIntegrityError(`Raw ZIP local header is invalid for '${entry.filename}'`);
        }
        const view = new DataView(spanBytes.buffer, spanBytes.byteOffset + headerOffset, spanBytes.byteLength - headerOffset);
        if (view.getUint32(0, true) !== ZIP_LOCAL_FILE_HEADER_SIGNATURE) {
            throw new DictionarySourceIntegrityError(`Raw ZIP local header is invalid for '${entry.filename}'`);
        }
        const localFlags = view.getUint16(6, true);
        const localCompressionMethod = view.getUint16(8, true);
        if ((localFlags & 0x1) !== 0 || localCompressionMethod !== entry.compressionMethod) {
            throw new DictionarySourceIntegrityError(`Raw ZIP local header disagrees with central metadata for '${entry.filename}'`);
        }
        const filenameLength = view.getUint16(26, true);
        const extraFieldLength = view.getUint16(28, true);
        const dataOffset = entry.offset + ZIP_LOCAL_FILE_HEADER_LENGTH + filenameLength + extraFieldLength;
        if (!Number.isSafeInteger(dataOffset) || dataOffset > archiveSize || entry.compressedSize > archiveSize - dataOffset) {
            throw new DictionarySourceIntegrityError(`Raw ZIP payload is out of bounds for '${entry.filename}'`);
        }
        if (entry.rawFilename !== null) {
            if (filenameLength !== entry.rawFilename.byteLength) {
                throw new DictionarySourceIntegrityError(`Raw ZIP local filename disagrees with central metadata for '${entry.filename}'`);
            }
            const localFilenameOffset = headerOffset + ZIP_LOCAL_FILE_HEADER_LENGTH;
            if (localFilenameOffset + filenameLength > spanBytes.byteLength) {
                throw new DictionarySourceIntegrityError(`Raw ZIP local header is invalid for '${entry.filename}'`);
            }
            for (let j = 0; j < filenameLength; ++j) {
                if (spanBytes[localFilenameOffset + j] !== entry.rawFilename[j]) {
                    throw new DictionarySourceIntegrityError(`Raw ZIP local filename disagrees with central metadata for '${entry.filename}'`);
                }
            }
        }
        const relativeDataOffset = dataOffset - span.start;
        /** @type {Uint8Array} */
        let payload;
        if (relativeDataOffset >= 0 && relativeDataOffset <= spanBytes.byteLength - entry.compressedSize) {
            payload = spanBytes.subarray(relativeDataOffset, relativeDataOffset + entry.compressedSize);
        } else {
            const exactBuf = await archive.slice(dataOffset, dataOffset + entry.compressedSize).arrayBuffer();
            if (exactBuf.byteLength !== entry.compressedSize) {
                throw new DictionarySourceIntegrityError('Raw ZIP range read is incomplete');
            }
            payload = new Uint8Array(exactBuf);
        }
        results[i] = {
            bytes: payload,
            compressionMethod: entry.compressionMethod,
            compressedSize: entry.compressedSize,
            uncompressedSize: entry.uncompressedSize,
            signature: entry.signature,
            filename: entry.filename,
        };
    }
    return results;
}

/** @param {MessageEvent<unknown>} event */
function onMessage(event) {
    const data = /** @type {InitializeRequest|WarmupRequest|BeginRunRequest|EndRunRequest|ParseRequest|null} */ (
        typeof event.data === 'object' ? event.data : null
    );
    switch (data?.type) {
        case 'initialize':
            void initialize(data);
            break;
        case 'warm-first-import':
            // Share the real parser queue so no warmup view can outlive a
            // heap reset. Never emit a result or error for idle work.
            parseQueue = parseQueue.then(() => warmFirstImport(data.source, data.passes, data.uniformSource ?? null)).catch(() => {});
            break;
        case 'begin-run':
            if (typeof data.runId === 'number' && Number.isSafeInteger(data.runId) && data.runId > 0 && data.archive instanceof Blob) {
                activeRunArchives.set(data.runId, data.archive);
            }
            break;
        case 'end-run':
            if (typeof data.runId === 'number') {
                activeRunArchives.delete(data.runId);
            }
            break;
        case 'parse': {
            const receivedEpochMs = Date.now();
            /** @type {Promise<CompressedTermBankSource[]>|null} */
            let directReadPromise = null;
            if (typeof data.directRunId === 'number' && data.directRunId > 0 && Array.isArray(data.directEntries)) {
                const archive = activeRunArchives.get(data.directRunId) ?? null;
                directReadPromise = readDirectTermBankEntries(archive, data.directEntries);
                void directReadPromise.catch(() => {});
            }
            parseQueue = parseQueue.then(
                () => parse(data, receivedEpochMs, directReadPromise),
                () => parse(data, receivedEpochMs, directReadPromise),
            );
            break;
        }
        default:
            break;
    }
}

/**
 * Exercise the full compressed import path while the pool is idle so V8
 * finishes TurboFan tier-up of parse, columnar pack, raw-Zstd wrap, record
 * fields, SORTED_FC, and media-hint paths before the first real import.
 * @param {CompressedTermBankSource} source
 * @param {unknown} [rawPasses=1]
 * @param {CompressedTermBankSource|null} [uniformSource=null]
 */
async function warmFirstImport(source, rawPasses = 1, uniformSource = null) {
    const passes = typeof rawPasses === 'number' && Number.isInteger(rawPasses) ?
        Math.max(1, Math.min(8, rawPasses)) :
        1;
    let lastWasm = null;
    try {
        for (let pass = 0; pass < passes; ++pass) {
            const mediaPass = (pass & 1) === 1;
            const rawColumnarInitialWrite = (pass & 1) === 0;
            const preloadedSource = await inflateCompressedTermBankSourcesWasm([source], {}, true);
            lastWasm = preloadedSource.wasm;
            await parseTermBankWithWasmColumnChunks(new Uint8Array(0), 3, (chunk) => {
                if (zstdReady) {
                    tryPrecompressChunkTermContent(
                        chunk,
                        DEFAULT_PRECOMPRESS_BLOCK_TARGET_BYTES,
                        {experimentalReferenceTableFields: true},
                        preloadedSource.wasm,
                        void 0,
                        true,
                        false,
                        rawColumnarInitialWrite,
                    );
                }
            }, void 0, {
                preloadedSource,
                singleChunk: true,
                experimentalFusedSingleBank: true,
                experimentalReferenceTableFields: true,
                validateGlossaryTypes: true,
                emitTermByteLists: false,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                precompressTermContentBlocks: true,
                compactContentMetadata: true,
                compactStorageTarget: true,
                balancedStorageTarget: false,
                rawColumnarInitialWrite,
                mediaHintFastScan: mediaPass,
                projectImagePaths: mediaPass,
                deduplicateProjectedMedia: mediaPass,
                batchProjectFusedMedia: mediaPass,
                prepareLookupIndexes: true,
                prepareLookupRoute: true,
                omitPreparedPlanStrings: true,
                ...(zstdReady ? {compressLookupKeys: compressTermContentZstd, compressLookupKeyBatch: compressTermContentZstdSpansBatch} : {}),
            });
            consumeLastTermBankWasmParseProfile();
        }
        if (uniformSource !== null && typeof uniformSource === 'object') {
            const preloadedUniform = await inflateCompressedTermBankSourcesWasm([uniformSource], {}, true);
            lastWasm = preloadedUniform.wasm;
            await parseTermBankWithWasmColumnChunks(new Uint8Array(0), 3, () => {}, void 0, {
                preloadedSource: preloadedUniform,
                singleChunk: true,
                experimentalFusedSingleBank: true,
                experimentalReferenceTableFields: true,
                validateGlossaryTypes: true,
                emitTermByteLists: false,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                precompressTermContentBlocks: true,
                compactContentMetadata: true,
                compactStorageTarget: true,
                balancedStorageTarget: false,
                rawColumnarInitialWrite: true,
                prepareLookupIndexes: true,
                prepareLookupRoute: true,
                omitPreparedPlanStrings: true,
                ...(zstdReady ? {compressLookupKeys: compressTermContentZstd, compressLookupKeyBatch: compressTermContentZstdSpansBatch} : {}),
            });
            consumeLastTermBankWasmParseProfile();
        }
        if (zstdReady) {
            // Warm Zstd level 3 (`sortedFcColsZstdLevel = 3` on uniform VNDB chunks).
            const warmupLevel3Sample = new Uint8Array(64 * 1024);
            for (let i = 0; i < warmupLevel3Sample.byteLength; ++i) {
                warmupLevel3Sample[i] = (i * 13 + (i >>> 5)) & 0x7f;
            }
            compressTermContentZstd(warmupLevel3Sample, null, 3);
        }
        if (lastWasm !== null) {
            const devMem = typeof navigator !== 'undefined' && typeof Reflect.get(navigator, 'deviceMemory') === 'number' ?
                Number(Reflect.get(navigator, 'deviceMemory')) :
                null;
            const lowMem = devMem !== null && devMem <= 4;
            if (!lowMem) {
                const targetHeapBytes = (devMem !== null && devMem >= 8) ? (64 * 1024 * 1024) : (48 * 1024 * 1024);
                if (lastWasm.memory.buffer.byteLength < targetHeapBytes) {
                    lastWasm.wasm_reset_heap();
                    const touchBytes = targetHeapBytes - (1024 * 1024);
                    const ptr = lastWasm.wasm_alloc(touchBytes);
                    if (ptr > 0 && typeof lastWasm.wasm_zero === 'function') {
                        lastWasm.wasm_zero(ptr, touchBytes);
                    }
                }
            }
        }
    } finally {
        consumeLastTermBankWasmParseProfile();
        lastWasm?.wasm_reset_heap?.();
    }
}

/** @param {InitializeRequest} data */
async function initialize(data) {
    try {
        if (!(data.module instanceof WebAssembly.Module)) {
            throw new TypeError('Term-bank parser worker module is invalid');
        }
        setTermBankWasmModule(data.module);
        initialization = initializeTermBankWasmParser();
        const optionalZstdInit = ensureZstdInitialized(data.zstdModule, data.zstdDictionary, false);
        await Promise.all([initialization, optionalZstdInit]);
        try {
            // Warm hot WASM parse, columnar packing, and Zstd L1/L2/L4 paths during
            // idle settle so Wave 1 does not run cold under V8 Liftoff.
            const warmupJson = new TextEncoder().encode(
                '[["日本","にほん","n","",100,["Japan"],1,""],' +
                '["東京","とうきょう","n","",90,["Tokyo"],2,""],' +
                '["学校","がっこう","n","",80,["school"],3,""],' +
                '["学生","がくせい","n","",70,["student"],4,""]]',
            );
            await parseTermBankWithWasmColumnChunks(warmupJson, 3, () => {}, 4, {
                emitContentSlab: true,
                prepareLookupIndexes: true,
            });
            compressTermContentZstd(warmupJson, null, 1);
            compressTermContentZstd(warmupJson, null, 2);
            const largeWarmup = new Uint8Array(72 * 1024);
            for (let i = 0; i < largeWarmup.byteLength; ++i) {
                largeWarmup[i] = warmupJson[i % warmupJson.byteLength];
            }
            const warmupSpanOff = new Uint32Array([0]);
            const warmupSpanLen = new Uint32Array([largeWarmup.byteLength]);
            const warmupBlockLen = new Uint32Array([largeWarmup.byteLength]);
            for (const warmupLevel of [1, 4]) {
                const preparedWarm = prepareWrappedTermContentZstdSpansBatch(
                    largeWarmup,
                    warmupSpanOff,
                    warmupSpanLen,
                    warmupBlockLen,
                    null,
                    {},
                    warmupLevel,
                );
                finishWrappedTermContentZstdSpansBatch(preparedWarm);
            }
        } catch (_) {
            // Best-effort warmup; real imports report errors normally.
        }
        self.postMessage({type: 'ready'});
    } catch (error) {
        self.postMessage({type: 'initialization-error', error: serializeError(error)});
    }
}

/**
 * @param {ParseRequest} data
 * @param {number} receivedEpochMs
 * @param {Promise<CompressedTermBankSource[]>|null} directReadPromise
 */
async function parse(data, receivedEpochMs, directReadPromise) {
    const id = typeof data.id === 'number' && Number.isSafeInteger(data.id) ? data.id : -1;
    const sourceDeliveryMs = Number.isSafeInteger(data.sourceSentEpochMs) && /** @type {number} */ (data.sourceSentEpochMs) >= 0 ?
        Math.max(0, receivedEpochMs - /** @type {number} */ (data.sourceSentEpochMs)) :
        null;
    const hasDirectBlob = directReadPromise !== null;
    /** @type {ArrayBuffer[]} */
    const sourceBuffers = [];
    if (!hasDirectBlob && Array.isArray(data.sourceBuffers)) {
        for (const value of /** @type {unknown[]} */ (data.sourceBuffers)) {
            if (value instanceof ArrayBuffer) { sourceBuffers.push(value); }
        }
    }
    try {
        if (initialization === null) {
            throw new Error('Term-bank parser worker is not initialized');
        }
        /** @type {CompressedTermBankSource[]|undefined} */
        let directSources;
        if (directReadPromise !== null) {
            [, directSources] = await Promise.all([initialization, directReadPromise]);
        } else {
            await initialization;
            if (!Array.isArray(data.sourceBuffers) || sourceBuffers.length !== data.sourceBuffers.length) {
                throw new TypeError('Term-bank parser worker source buffers are invalid');
            }
        }
        if (data.version !== 1 && data.version !== 3) {
            throw new TypeError('Term-bank parser worker dictionary version is invalid');
        }
        const version = data.version;
        const chunkSize = typeof data.chunkSize === 'number' && Number.isFinite(data.chunkSize) ? data.chunkSize : void 0;
        const rawOptions = data.options;
        const options = /** @type {ParserOptions} */ (
            typeof rawOptions === 'object' && rawOptions !== null ? rawOptions : {}
        );
        const experiments = snapshotTermBankExperiments(options);
        const wantsPrecompress = options.precompressTermContentBlocks === true;
        if (wantsPrecompress && !zstdReady) {
            await ensureZstdInitialized(data.zstdModule, data.zstdDictionary, true);
        }
        const allowDenseFusedRetry = (
            version === 3 &&
            experiments.experimentalSkipFusedParse !== true &&
            options.computeContentHashes !== false &&
            options.emitTokenBinaryContent === true &&
            options.emitContentSlab === true
        );
        const sourceBytes = hasDirectBlob ? [] : sourceBuffers.map((buffer) => new Uint8Array(buffer));
        sourceBuffers.length = 0;
        data.sourceBuffers = [];
        /** @type {Awaited<ReturnType<typeof inflateCompressedTermBankSourcesWasm>>|undefined} */
        let preloadedSource;
        /** @type {CompressedTermBankSource[]|undefined} */
        let compressedSources;
        let denseFormMetaCapacity = 0;
        let compressedRetryInputBytes = 0;
        if (typeof directSources !== 'undefined' || typeof data.sourceMetadata !== 'undefined') {
            if (typeof directSources !== 'undefined') {
                compressedSources = directSources;
            } else {
                if (!Array.isArray(data.sourceMetadata) || data.sourceMetadata.length !== sourceBytes.length) {
                    throw new TypeError('Term-bank parser worker compressed source metadata is invalid');
                }
                const sourceMetadata = /** @type {CompressedSourceMetadata[]} */ (data.sourceMetadata);
                compressedSources = sourceBytes.map((bytes, index) => {
                    const metadata = sourceMetadata[index];
                    return {
                        bytes,
                        compressionMethod: /** @type {0|8} */ (metadata.compressionMethod),
                        compressedSize: /** @type {number} */ (metadata.compressedSize),
                        uncompressedSize: /** @type {number} */ (metadata.uncompressedSize),
                        signature: /** @type {number} */ (metadata.signature),
                        filename: typeof metadata.filename === 'string' ? metadata.filename : void 0,
                    };
                });
            }
            preloadedSource = await inflateCompressedTermBankSourcesWasm(
                compressedSources,
                experiments,
                version === 3 && options.validateGlossaryTypes === true,
            );
            denseFormMetaCapacity = allowDenseFusedRetry ? estimateDenseFormBankRows(preloadedSource) : 0;
            if (denseFormMetaCapacity > 0) {
                preloadedSource.denseFormMetaCapacity = denseFormMetaCapacity;
                compressedRetryInputBytes = compressedSources.reduce((total, source) => total + source.bytes.byteLength, 0);
            } else {
                compressedSources = void 0;
            }
            // The preloaded WASM source owns the inflated bytes. Drop the ZIP
            // input views unless this shape can use the stock retry below.
            sourceBytes.length = 0;
        }
        /** @type {ReturnType<typeof copyWasmBackedColumnChunkForWorker>|null} */
        let resultChunk = null;
        let resultRowCount = 0;
        let resultCopyMs = 0;
        let borrowsWorkerMemory = false;
        let ownsContentBytes = false;
        /**
         * @param {Awaited<ReturnType<typeof inflateCompressedTermBankSourcesWasm>>|undefined} source
         * @returns {Promise<void>}
         */
        const parseSource = async (source) => await parseTermBankWithWasmColumnChunks(
            typeof source === 'undefined' ? sourceBytes : new Uint8Array(0),
            /** @type {1|3} */ (version),
            (chunk) => {
                if (resultChunk !== null) {
                    throw new Error('Parallel term-bank parser emitted multiple chunks');
                }
                resultRowCount = chunk.rowCount;
                const tResultCopyStart = safePerformance.now();
                const precompressed = wantsPrecompress && zstdReady ?
                    tryPrecompressChunkTermContent(
                        chunk,
                        options.termContentBlockTargetBytes ?? DEFAULT_PRECOMPRESS_BLOCK_TARGET_BYTES,
                        experiments,
                        source?.wasm ?? null,
                        options.termContentCompressionLevel,
                        options.compactStorageTarget !== false,
                        options.balancedStorageTarget === true,
                        options.rawColumnarInitialWrite === true,
                    ) :
                    null;
                const deduplicateProjectedMedia = options.deduplicateProjectedMedia === true;
                const omitPreparedPlanStrings = options.omitPreparedPlanStrings === true;
                if (precompressed !== null) {
                    resultChunk = copyWasmBackedColumnChunkForWorker(chunk, false, options.projectImagePaths === true, options.prepareLookupRoute === true, source, true, true, deduplicateProjectedMedia, omitPreparedPlanStrings);
                    resultChunk.precompressedTermContent = precompressed;
                    ownsContentBytes = false;
                    borrowsWorkerMemory = false;
                    resultCopyMs = Math.max(0, safePerformance.now() - tResultCopyStart);
                    return;
                }
                // Compact cacheable slabs and small projected slabs transfer
                // ownership so the next parse can overlap the ordered sink.
                const forbidBorrowedMemory = options.forbidBorrowedMemory === true;
                const ownCacheableContent = !forbidBorrowedMemory && options.ownContentBytes !== true && typeof SharedArrayBuffer === 'function' && shouldOwnTermContentBytes(
                    chunk.contentBytesLength,
                    chunk.contentDedupPlan?.uniqueCount,
                    chunk.contentDedupPlan?.sourceRowCount,
                    chunk.rowCount,
                );
                /* eslint-disable @stylistic/semi */
                // Reuse the existing borrowed-result lease for byte-heavy
                // projected groups. Never create a shared buffer for this path;
                // nonshared sources retain the original private transfer.
                const borrowProjectedContent = (
                    !forbidBorrowedMemory &&
                    options.ownContentBytes === true &&
                    options.projectImagePaths === true &&
                    typeof SharedArrayBuffer === 'function' &&
                    chunk.contentBytesBuffer?.buffer instanceof SharedArrayBuffer &&
                    shouldBorrowProjectedTermContent(
                        chunk.contentBytesLength,
                        chunk.contentDedupPlan?.uniqueCount,
                        chunk.contentDedupPlan?.sourceRowCount,
                        chunk.rowCount,
                    )
                )
                const ownSharedContent = (
                    !forbidBorrowedMemory &&
                    options.ownContentBytes === true &&
                    options.projectImagePaths === true &&
                    !borrowProjectedContent &&
                    (chunk.contentBytesLength ?? 0) >= 128 * 1024 &&
                    typeof SharedArrayBuffer === 'function' &&
                    chunk.contentBytesBuffer?.buffer instanceof SharedArrayBuffer
                )
                const shareContentBytes = !forbidBorrowedMemory && (options.ownContentBytes !== true || borrowProjectedContent || ownSharedContent)
                /* eslint-enable @stylistic/semi */
                // eslint-disable-next-line @stylistic/semi
                resultChunk = copyWasmBackedColumnChunkForWorker(chunk, shareContentBytes, options.projectImagePaths === true, options.prepareLookupRoute === true, source, true, false, deduplicateProjectedMedia, omitPreparedPlanStrings)
                if (
                    (ownCacheableContent || ownSharedContent) && resultChunk.contentBytesBuffer instanceof Uint8Array &&
                    resultChunk.contentBytesBuffer.buffer === chunk.contentBytesBuffer?.buffer
                ) {
                    // Compression workers retain the shared-span path. This slab
                    // is independent of the reusable parser heap and is never
                    // written again after the result is posted.
                    const owned = new Uint8Array(new SharedArrayBuffer(resultChunk.contentBytesBuffer.byteLength));
                    owned.set(resultChunk.contentBytesBuffer);
                    resultChunk.contentBytesBuffer = owned;
                }
                ownsContentBytes = ownCacheableContent || ownSharedContent || resultChunk.contentBytesBuffer?.buffer instanceof ArrayBuffer;
                borrowsWorkerMemory = (
                    typeof SharedArrayBuffer === 'function' &&
                    chunk.contentBytesBuffer?.buffer instanceof SharedArrayBuffer &&
                    resultChunk.contentBytesBuffer?.buffer === chunk.contentBytesBuffer.buffer
                );
                resultCopyMs = Math.max(0, safePerformance.now() - tResultCopyStart);
            },
            chunkSize,
            {
                ...options,
                ...experiments,
                ...(zstdReady ? {compressLookupKeys: compressTermContentZstd, compressLookupKeyBatch: compressTermContentZstdSpansBatch} : {}),
                batchProjectFusedMedia: options.projectImagePaths === true && options.deduplicateProjectedMedia === true,
                maxPendingChunks: 1,
                singleChunk: true,
                compactContentMetadata: true,
                borrowWasmUniqueRowIndexes: true,
                preloadedSource: source,
            },
        );
        try {
            await parseSource(preloadedSource);
        } catch (error) {
            if (
                !(error instanceof TermBankWasmResourceError) ||
                (preloadedSource?.denseFormMetaCapacity ?? 0) <= 0 || typeof compressedSources === 'undefined'
            ) { throw error; }
            // Re-inflate from the original compressed buffers before retrying.
            // This resets speculative WASM allocations while preserving source
            // CRC, JSON and bank-boundary validation order.
            preloadedSource = await inflateCompressedTermBankSourcesWasm(
                compressedSources,
                experiments,
                version === 3 && options.validateGlossaryTypes === true,
            );
            const staleChunk = /** @type {ReturnType<typeof copyWasmBackedColumnChunkForWorker>|null} */ (resultChunk);
            if (staleChunk !== null) { staleChunk.releaseBorrowedContent?.(); }
            resultChunk = null;
            resultRowCount = 0;
            resultCopyMs = 0;
            borrowsWorkerMemory = false;
            ownsContentBytes = false;
            await parseSource(preloadedSource);
        }
        const profile = consumeLastTermBankWasmParseProfile();
        // A validated empty group emits no storage chunk. Keep that distinct
        // from a missing result for a nonempty group; parsing and CRC checks
        // above still run before this result is published.
        if (resultChunk === null && profile?.rowCount !== 0) {
            throw new Error('Parallel term-bank parser did not emit a chunk');
        }
        const stableResultChunk = /** @type {ReturnType<typeof copyWasmBackedColumnChunkForWorker>|null} */ (resultChunk);
        if (profile !== null) {
            profile.resultCopyMs = resultCopyMs;
            profile.sourceDeliveryMs = sourceDeliveryMs ?? 0;
            profile.borrowedContentResultCount = borrowsWorkerMemory ? 1 : 0;
            profile.maxDenseFormMetaCapacity = denseFormMetaCapacity;
            profile.maxCompressedRetryInputBytes = compressedRetryInputBytes;
            if (typeof preloadedSource !== 'undefined') {
                Object.assign(profile, {
                    sourceInflateMs: preloadedSource.inflateMs,
                    sourceCrcMs: preloadedSource.crcMs ?? 0,
                    sourceCrcScannedBytes: preloadedSource.crcScannedBytes ?? 0,
                    sourceCrcReusedBytes: preloadedSource.crcReusedBytes ?? 0,
                    sourceCrcReusedGlossaryCount: preloadedSource.crcReusedGlossaryCount ?? 0,
                    sourceCompressedBytes: preloadedSource.compressedBytes,
                    sourceUncompressedBytes: preloadedSource.uncompressedBytes,
                });
            } else {
                // Projected-media admission also applies to decoded bank input.
                profile.sourceUncompressedBytes = sourceBytes.reduce((total, bytes) => total + bytes.byteLength, 0);
            }
        }
        if (stableResultChunk !== null && options.prepareLookupIndexes === true && !(stableResultChunk.preparedLookupIndexes instanceof Map)) {
            const prepared = prepareTermLookupIndexesFromPreinternedPlan(stableResultChunk, null, experiments);
            if (prepared !== null) {
                stableResultChunk.preparedLookupIndexes = prepared.indexes;
                stableResultChunk.preparedLookupIndexEncodeMs = prepared.totalMs;
                if (profile !== null) {
                    profile.lookupIndexPrepareMs = (profile.lookupIndexPrepareMs ?? 0) + prepared.totalMs;
                    profile.lookupIndexCompactMs = prepared.compactMs;
                    profile.lookupIndexEncodeMs = (profile.lookupIndexEncodeMs ?? 0) + prepared.indexEncodeMs;
                    profile.directLookupArenaSegments = prepared.directArenaSegments;
                    profile.directLookupArenaCopiedBytesAvoided = prepared.directArenaCopiedBytesAvoided;
                    profile.lookupCompactionSourceValidationPasses = prepared.compactionSourceValidationPasses;
                }
            }
        }
        if (stableResultChunk?.preparedLookupIndexes instanceof Map) {
            for (const index of stableResultChunk.preparedLookupIndexes.values()) {
                const omitDerived = index.bytes.byteLength >= 16 &&
                new DataView(index.bytes.buffer, index.bytes.byteOffset + 12, 4).getUint32(0, true) === 0;
                if (options.prepareLookupRoute === true || omitDerived) {
                    index.routeFilter ??= buildTermLookupFilter(index.preinternedPlan?.stringHashes);
                    index.leadByteMask ??= buildTermLookupLeadByteMask(
                        index.preinternedPlan?.stringsBuffer,
                        index.preinternedPlan?.stringOffsets,
                        index.preinternedPlan?.stringLengths,
                    );
                }
            }
        }
        const transfer = stableResultChunk === null ? [] : collectChunkTransferables(stableResultChunk);
        self.postMessage({
            type: 'result',
            id,
            rowCount: resultRowCount,
            resultSentEpochMs: Date.now(),
            borrowsWorkerMemory,
            ownsContentBytes,
            chunk: stableResultChunk,
            profile,
        }, transfer);
    } catch (error) {
        self.postMessage({type: 'parse-error', id, error: serializeError(error)});
    }
}

/**
 * @param {ReturnType<typeof copyWasmBackedColumnChunkForWorker>} chunk
 * @returns {Transferable[]}
 */
function collectChunkTransferables(chunk) {
    /** @type {Set<ArrayBuffer>} */
    const buffers = new Set();
    /** @param {unknown} value */
    const addView = (value) => {
        if (!ArrayBuffer.isView(value)) { return; }
        const buffer = value.buffer;
        if (buffer instanceof ArrayBuffer && buffer.byteLength > 0) { buffers.add(buffer); }
    };
    for (const bytes of chunk.expressionBytesList) { addView(bytes); }
    for (const bytes of chunk.readingBytesList) { addView(bytes); }
    for (const bytes of chunk.contentBytesList) { addView(bytes); }
    addView(chunk.readingEqualsExpressionList);
    addView(chunk.scoreList);
    addView(chunk.sequenceList);
    addView(chunk.contentHash1List);
    addView(chunk.contentHash2List);
    addView(chunk.contentBytesBuffer);
    addView(chunk.contentMetaList);
    addView(chunk.contentUniqueIndexList);
    if (typeof chunk.precompressedTermContent === 'object' && chunk.precompressedTermContent !== null) {
        for (const batch of chunk.precompressedTermContent.blockBatches) { addView(batch); }
        addView(chunk.precompressedTermContent.blockBatchCounts);
        addView(chunk.precompressedTermContent.blockCompressedLengths);
        addView(chunk.precompressedTermContent.blockUncompressedLengths);
        addView(chunk.precompressedTermContent.blockStartIndexes);
        addView(chunk.precompressedTermContent.uniqueLengths);
        addView(chunk.precompressedTermContent.uniqueRawLengths);
        addView(chunk.precompressedTermContent.uniqueHash1s);
        addView(chunk.precompressedTermContent.uniqueHash2s);
        addView(chunk.precompressedTermContent.recordFields?.bytes);
        if (chunk.precompressedTermContent.recordFieldsBySegment instanceof Map) {
            for (const rf of chunk.precompressedTermContent.recordFieldsBySegment.values()) {
                addView(rf.bytes);
            }
        }
    }
    for (const {row} of chunk.mediaRows) {
        addView(row.expressionBytes);
        addView(row.readingBytes);
        addView(row.glossaryJsonBytes);
        addView(row.termEntryContentBytes);
    }
    if (typeof chunk.projectedMedia !== 'undefined') {
        const {rowIndexes, pathEnds, diagnosticKeys} = chunk.projectedMedia;
        addView(rowIndexes);
        addView(pathEnds);
        addView(diagnosticKeys.bytes);
        addView(diagnosticKeys.spans);
    }
    const plan = chunk.termRecordPreinternedPlan;
    addView(plan.stringLengths);
    addView(plan.stringOffsets);
    addView(plan.stringHashes);
    addView(plan.stringsBuffer);
    addView(plan.expressionIndexes);
    addView(plan.readingIndexes);
    const preparedLookupIndexes = /** @type {unknown} */ (chunk.preparedLookupIndexes);
    if (preparedLookupIndexes instanceof Map) {
        for (const prepared of preparedLookupIndexes.values()) {
            if (typeof prepared !== 'object' || prepared === null) { continue; }
            addView(Reflect.get(prepared, 'bytes'));
            addView(Reflect.get(prepared, 'routeFilter'));
            addView(Reflect.get(prepared, 'leadByteMask'));
            const preparedPlan = /** @type {unknown} */ (Reflect.get(prepared, 'preinternedPlan'));
            if (typeof preparedPlan !== 'object' || preparedPlan === null) { continue; }
            addView(Reflect.get(preparedPlan, 'stringLengths'));
            addView(Reflect.get(preparedPlan, 'stringOffsets'));
            addView(Reflect.get(preparedPlan, 'stringHashes'));
            addView(Reflect.get(preparedPlan, 'stringsBuffer'));
            addView(Reflect.get(preparedPlan, 'expressionIndexes'));
            addView(Reflect.get(preparedPlan, 'readingIndexes'));
        }
    }
    const rawDedupPlan = /** @type {unknown} */ (chunk.contentDedupPlan);
    const dedupPlan = /** @type {{uniqueRowIndexes?: unknown, uniqueSignatures?: unknown, resolvedFlags?: unknown, resolvedOffsets?: unknown, resolvedLengths?: unknown, pendingEpochs?: unknown, pendingIndexes?: unknown, pendingSpanOffsetsScratch?: unknown, pendingSpanLengthsScratch?: unknown}|null} */ (
        typeof rawDedupPlan === 'object' ? rawDedupPlan : null
    );
    if (typeof dedupPlan === 'object' && dedupPlan !== null) {
        if (dedupPlan.uniqueRowIndexes instanceof Uint32Array) {
            addView(dedupPlan.uniqueRowIndexes);
        }
        addView(dedupPlan.uniqueSignatures);
        addView(dedupPlan.resolvedFlags);
        addView(dedupPlan.resolvedOffsets);
        addView(dedupPlan.resolvedLengths);
        addView(dedupPlan.pendingEpochs);
        addView(dedupPlan.pendingIndexes);
        addView(dedupPlan.pendingSpanOffsetsScratch);
        addView(dedupPlan.pendingSpanLengthsScratch);
    }
    return [...buffers];
}

/**
 * @param {unknown} error
 * @returns {{name: string, message: string, stack?: string}}
 */
function serializeError(error) {
    if (error instanceof Error) {
        return {name: error.name, message: error.message, ...(typeof error.stack === 'string' ? {stack: error.stack} : {})};
    }
    return {name: 'Error', message: `${error}`};
}
