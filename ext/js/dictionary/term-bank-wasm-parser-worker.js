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

import {buildTermLookupFilter} from './term-lookup-route.js';
import {
    consumeLastTermBankWasmParseProfile,
    copyWasmBackedColumnChunkForWorker,
    inflateCompressedTermBankSourcesWasm,
    initializeTermBankWasmParser,
    parseTermBankWithWasmColumnChunks,
    estimateDenseFormBankRows,
    setTermBankWasmModule,
    TermBankWasmResourceError,
} from './term-bank-wasm-parser.js';
import {safePerformance} from '../core/safe-performance.js';
import {snapshotTermBankExperiments} from './term-bank-experiments.js';
import {prepareTermLookupIndexesFromPreinternedPlan} from './term-lookup-index-preparation.js';
import {shouldBorrowProjectedTermContent, shouldOwnTermContentBytes} from './term-content-ownership.js';
import {
    compressTermContentZstd,
    finishWrappedTermContentZstdSpansBatch,
    initializeTermContentZstd,
    prepareWrappedTermContentZstdSpansBatch,
} from './zstd-term-content.js';

const DEFAULT_PRECOMPRESS_BLOCK_TARGET_BYTES = 1024 * 1024;
// Keep per-worker Zstd WASM scratch bounded while allowing multi-block batching.
const PRECOMPRESS_WINDOW_MAX_BYTES = 4 * 1024 * 1024;
const PRECOMPRESS_MAX_GROUP_ROWS = 262_144;
const MAX_COALESCED_CONTENT_RUNS = 4096;
const MIN_CONTENT_SPANS_PER_COALESCED_RUN = 4;

/** @typedef {import('./term-bank-wasm-parser.js').TermBankColumnParserOptions} ParserOptions */
/** @typedef {{compressionMethod: unknown, compressedSize: unknown, uncompressedSize: unknown, signature: unknown, filename?: unknown}} CompressedSourceMetadata */
/** @typedef {{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename?: string}} CompressedTermBankSource */
/** @typedef {{type: 'initialize', module: unknown, zstdModule?: unknown, zstdDictionary?: unknown}} InitializeRequest */
/** @typedef {{type: 'parse', id: unknown, sourceBuffers: unknown, sourceMetadata?: unknown, zstdModule?: unknown, zstdDictionary?: unknown, sourceSentEpochMs?: unknown, version: unknown, chunkSize?: unknown, options?: unknown}} ParseRequest */

Reflect.set(globalThis, '__manabitanTermBankParserWorker', true);

/** @type {Promise<void>|null} */
let initialization = null;
/** @type {Promise<boolean>|null} */
let zstdInitialization = null;
let zstdReady = false;
/** @type {Promise<void>} */
let parseQueue = Promise.resolve();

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
 * @returns {import('./zstd-term-content.js').PrecompressedTermContentBlocks|null}
 */
function tryPrecompressChunkTermContent(chunk, blockTargetBytes, experiments) {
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
    // Single pass: validate unique spans, build `uniqueLengths`/`uniqueHash1s`/`uniqueHash2s`,
    // partition into target-sized blocks, and coalesce contiguous source runs without a second scan.
    const uniqueLengths = new Uint32Array(uniqueCount);
    const uniqueHash1s = new Uint32Array(uniqueCount);
    const uniqueHash2s = new Uint32Array(uniqueCount);
    /** @type {Uint32Array|null} */
    let fallbackUniqueOffsets = null;
    const runCapacity = Math.min(MAX_COALESCED_CONTENT_RUNS, Math.floor(uniqueCount / MIN_CONTENT_SPANS_PER_COALESCED_RUN));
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
    let uncompressedBytes = 0;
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
    const blockUncompressedLengths = Uint32Array.from(blockUncompressedList);
    const blockStartIndexes = Uint32Array.from(blockStartList);
    const blockCount = blockUncompressedLengths.length;
    if (blockCount === 0) { return null; }
    for (let b = 0; b < blockCount; ++b) {
        if (blockUncompressedLengths[b] === 0) { return null; }
    }
    const packMs = Math.max(0, safePerformance.now() - tPackStart);
    const spanOffsets = runOffsets !== null ? runOffsets.subarray(0, runCount) : /** @type {Uint32Array} */ (fallbackUniqueOffsets);
    const spanLengths = runLengths !== null ? runLengths.subarray(0, runCount) : uniqueLengths;
    const spanBlockStarts = runBlockStartIndexes !== null ? Uint32Array.from(runBlockStartIndexes) : blockStartIndexes;
    const tCompressStart = safePerformance.now();
    /** @type {Uint8Array[]} */
    const blockBatches = [];
    /** @type {number[]} */
    const blockBatchCountsList = [];
    /** @type {Uint32Array|null} */
    let blockCompressedLengths = null;
    let compressedBytes = 0;
    let envelopeMs = 0;
    try {
        for (let wStart = 0; wStart < blockCount;) {
            let wEnd = wStart + 1;
            let windowBytes = blockUncompressedLengths[wStart];
            while (wEnd < blockCount && windowBytes + blockUncompressedLengths[wEnd] <= PRECOMPRESS_WINDOW_MAX_BYTES) {
                windowBytes += blockUncompressedLengths[wEnd];
                ++wEnd;
            }
            const spanStart = spanBlockStarts[wStart];
            const spanEnd = spanBlockStarts[wEnd];
            const prepared = prepareWrappedTermContentZstdSpansBatch(
                source,
                spanOffsets.subarray(spanStart, spanEnd),
                spanLengths.subarray(spanStart, spanEnd),
                blockUncompressedLengths.subarray(wStart, wEnd),
                null,
                experiments,
            );
            const result = finishWrappedTermContentZstdSpansBatch(prepared);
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
        return null;
    }
    if (blockCompressedLengths === null || compressedBytes <= 0 || compressedBytes >= uncompressedBytes) {
        return null;
    }
    const compressMs = Math.max(0, safePerformance.now() - tCompressStart - envelopeMs);
    return {
        compressionDictName: null,
        blockBatches,
        blockBatchCounts: Uint32Array.from(blockBatchCountsList),
        blockCompressedLengths,
        blockUncompressedLengths,
        blockStartIndexes,
        uniqueLengths,
        uniqueHash1s,
        uniqueHash2s,
        uncompressedBytes,
        compressedBytes,
        packMs,
        compressMs,
        envelopeMs,
    };
}

self.addEventListener('message', onMessage);

/** @param {MessageEvent<unknown>} event */
function onMessage(event) {
    const data = /** @type {InitializeRequest|ParseRequest|null} */ (
        typeof event.data === 'object' ? event.data : null
    );
    if (data?.type === 'initialize') {
        void initialize(data);
    } else if (data?.type === 'parse') {
        parseQueue = parseQueue.then(() => parse(data), () => parse(data));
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
        self.postMessage({type: 'ready'});
    } catch (error) {
        self.postMessage({type: 'initialization-error', error: serializeError(error)});
    }
}

/** @param {ParseRequest} data */
async function parse(data) {
    const id = typeof data.id === 'number' && Number.isSafeInteger(data.id) ? data.id : -1;
    const sourceDeliveryMs = Number.isSafeInteger(data.sourceSentEpochMs) && /** @type {number} */ (data.sourceSentEpochMs) >= 0 ?
        Math.max(0, Date.now() - /** @type {number} */ (data.sourceSentEpochMs)) :
        null;
    /** @type {ArrayBuffer[]} */
    const sourceBuffers = [];
    if (Array.isArray(data.sourceBuffers)) {
        for (const value of /** @type {unknown[]} */ (data.sourceBuffers)) {
            if (value instanceof ArrayBuffer) { sourceBuffers.push(value); }
        }
    }
    try {
        if (initialization === null) {
            throw new Error('Term-bank parser worker is not initialized');
        }
        await initialization;
        if (!Array.isArray(data.sourceBuffers) || sourceBuffers.length !== data.sourceBuffers.length) {
            throw new TypeError('Term-bank parser worker source buffers are invalid');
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
        const sourceBytes = sourceBuffers.map((buffer) => new Uint8Array(buffer));
        sourceBuffers.length = 0;
        data.sourceBuffers = [];
        /** @type {Awaited<ReturnType<typeof inflateCompressedTermBankSourcesWasm>>|undefined} */
        let preloadedSource;
        /** @type {CompressedTermBankSource[]|undefined} */
        let compressedSources;
        let denseFormMetaCapacity = 0;
        let compressedRetryInputBytes = 0;
        if (typeof data.sourceMetadata !== 'undefined') {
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
                ...(zstdReady ? {compressLookupKeys: compressTermContentZstd} : {}),
                batchProjectFusedMedia: options.projectImagePaths === true && options.deduplicateProjectedMedia === true,
                maxPendingChunks: 1,
                singleChunk: true,
                compactContentMetadata: true,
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
        addView(chunk.precompressedTermContent.uniqueHash1s);
        addView(chunk.precompressedTermContent.uniqueHash2s);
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
