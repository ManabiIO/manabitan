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

import {reportDiagnostics} from '../core/diagnostics-reporter.js';
import {safePerformance} from '../core/safe-performance.js';
import {SyncImportIndexWriter} from './term-record-import-index-writer.js';
import {createImportIndexWorkerClient, WorkerImportIndexWriter} from './term-record-import-index-worker-client.js';
import {toError} from '../core/to-error.js';
import {createDictionaryImportSessionId} from './dictionary-import-journal.js';

const ARENA_DIRECTORY = 'manabitan-term-content-arenas-v1';
const ARENA_IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const FILE_NAME = 'manabitan-term-content.bin';
const FILE_NAME_SEGMENT_SEPARATOR = '^';
const MAX_FILE_SEGMENT_BYTES = 128 * 1024 * 1024;
const BLOB_SYNC_WRITE_CHUNK_BYTES = 16 * 1024 * 1024;
const CONTENT_SYNC_WRITER_MAX_WRITE_BYTES = 16 * 1024 * 1024;
const READ_PAGE_SIZE_BYTES = 64 * 1024;
const DEFAULT_READ_PAGE_CACHE_MAX_PAGES = 128;
const LOW_MEMORY_READ_PAGE_CACHE_MAX_PAGES = 48;
const HIGH_MEMORY_READ_PAGE_CACHE_MAX_PAGES = 192;
const DEFAULT_WRITE_COALESCE_TARGET_BYTES = 4 * 1024 * 1024;
const LOW_MEMORY_WRITE_COALESCE_TARGET_BYTES = 1024 * 1024;
const HIGH_MEMORY_WRITE_COALESCE_TARGET_BYTES = 16 * 1024 * 1024;
const RAW_BYTES_WRITE_COALESCE_TARGET_BYTES = 64 * 1024 * 1024;
const DEFAULT_WRITE_COALESCE_MAX_CHUNKS = 512;
const RAW_BYTES_WRITE_COALESCE_MAX_CHUNKS = 8192;
const DEFAULT_WRITE_FLUSH_THRESHOLD_BYTES = 16 * 1024 * 1024;
const LOW_MEMORY_WRITE_FLUSH_THRESHOLD_BYTES = 8 * 1024 * 1024;
const HIGH_MEMORY_WRITE_FLUSH_THRESHOLD_BYTES = 128 * 1024 * 1024;
const RAW_BYTES_WRITE_FLUSH_THRESHOLD_BYTES = 8 * 1024 * 1024;
const WORKER_RAW_BYTES_WRITE_FLUSH_THRESHOLD_BYTES = 1024 * 1024;
const EAGER_IMPORT_WRITE_START_BYTES = 512 * 1024;
const SPARSE_IMPORT_WRITE_FLUSH_THRESHOLD_BYTES = 4 * 1024 * 1024;
const LARGE_IMPORT_WRITE_COALESCE_TARGET_BYTES = 64 * 1024 * 1024;
const LARGE_IMPORT_WRITE_FLUSH_THRESHOLD_BYTES = 128 * 1024 * 1024;
const LARGE_IMPORT_EXPECTED_BYTES_THRESHOLD = 128 * 1024 * 1024;
const DEFAULT_QUEUED_WRITE_BUDGET_BYTES = 64 * 1024 * 1024;
const LOW_MEMORY_QUEUED_WRITE_BUDGET_BYTES = 24 * 1024 * 1024;
const HIGH_MEMORY_QUEUED_WRITE_BUDGET_BYTES = 512 * 1024 * 1024;
const DEFAULT_POST_IMPORT_CONTENT_CACHE_BYTES = 128 * 1024 * 1024;
const LOW_MEMORY_POST_IMPORT_CONTENT_CACHE_BYTES = 32 * 1024 * 1024;

/**
 * @param {number} offset
 * @param {number} length
 * @returns {number}
 * @throws {RangeError} If the resulting byte offset cannot be represented safely.
 */
function addSafeByteLength(offset, length) {
    if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        offset > Number.MAX_SAFE_INTEGER - length
    ) {
        throw new RangeError('Term-content storage offset exceeds the safe integer range');
    }
    return offset + length;
}

/** Confirmed structural loss of a previously observed content byte range. */
export class TermContentIntegrityError extends Error {
    /**
     * @param {string} message
     */
    constructor(message) {
        super(message);
        /**
         *
         */
        this.name = 'TermContentIntegrityError';
    }
}

/** @typedef {{access: FileSystemSyncAccessHandle|null, writer: SyncImportIndexWriter|WorkerImportIndexWriter|null, fileHandle: FileSystemFileHandle, active: boolean, released: boolean, releaseError: Error|null}} FirstLegacySyncWriter */

export class TermContentOpfsStore {
    constructor() {
        /** @type {FileSystemFileHandle|null} */
        this._fileHandle = null;
        /** @type {FileSystemWritableFileStream|null} */
        this._writable = null;
        /** @type {FirstLegacySyncWriter|null} */
        this._firstLegacySyncWriter = null;
        /** @type {Promise<import('./term-record-import-index-worker-client.js').ImportIndexWorkerClient|null>|null} */
        this._ioWorkerClientPromise = null;
        /** @type {import('./term-record-import-index-worker-client.js').ImportIndexWorkerClient|null} */
        this._ioWorkerClient = null;
        /** @type {Array<{index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}>} */
        this._segmentStates = [];
        /** @type {Uint8Array[]} */
        this._chunks = [];
        /** @type {number[]} */
        this._chunkOffsets = [];
        /** @type {number} */
        this._length = 0;
        /** @type {number} */
        this._pendingWriteBytes = 0;
        /** @type {Uint8Array[]} */
        this._pendingWriteChunks = [];
        /** @type {Promise<void>|null} */
        this._queuedWritePromise = null;
        /** @type {Error|null} */
        this._queuedWriteError = null;
        /** @type {Uint8Array[]} */
        this._queuedWriteChunks = [];
        /** @type {number} */
        this._queuedWriteBytes = 0;
        /** @type {number} */
        this._queuedWriteBudgetBytes = this._computeQueuedWriteBudgetBytes();
        /** @type {number} */
        this._maxPostImportContentCacheBytes = this._computeMaxPostImportContentCacheBytes();
        /** @type {number} */
        this._inFlightWriteBytes = 0;
        /** @type {number} */
        this._flushThresholdBytes = this._computeWriteFlushThresholdBytes();
        /** @type {boolean} */
        this._importSessionActive = false;
        /** @type {boolean} */
        this._queueImportWritesEnabled = false;
        /** @type {boolean} */
        this._importWriteStarted = false;
        /** @type {Uint8Array[]} */
        this._importReadOverlayChunks = [];
        /** @type {number[]} */
        this._importReadOverlayOffsets = [];
        /** @type {number} */
        this._importReadOverlayBytes = 0;
        /** @type {Uint8Array[]} */
        this._stagedPostImportChunks = [];
        /** @type {number[]} */
        this._stagedPostImportOffsets = [];
        /** @type {number} */
        this._stagedPostImportBytes = 0;
        /** @type {boolean} */
        this._stagedPostImportOverflowed = false;
        /** @type {Uint8Array[]} */
        this._postImportReadChunks = [];
        /** @type {number[]} */
        this._postImportReadOffsets = [];
        /** @type {number} */
        this._postImportReadBytes = 0;
        /** @type {number} */
        this._postImportReadLimit = 0;
        /** @type {WeakSet<Uint8Array>} */
        this._transferOwnedWriteChunks = new WeakSet();
        /** @type {boolean} */
        this._loadedForRead = false;
        /** @type {number} */
        this._readStateGeneration = 0;
        /** @type {number} */
        this._detachGeneration = 0;
        /** @type {{generation: number, promise: Promise<void>}|null} */
        this._ensureLoadedForReadOperation = null;
        /** @type {Promise<void>|null} */
        this._prewarmFilesPromise = null;
        /** @type {Map<string, Uint8Array>} */
        this._readPageCache = new Map();
        /** @type {Map<string, {generation: number, promise: Promise<Uint8Array|null>}>} */
        this._readPageOperations = new Map();
        /** @type {string} */
        this._lastSliceCacheKey = '';
        /** @type {Uint8Array|null} */
        this._lastSliceCacheValue = null;
        /** @type {boolean} */
        this._exactSliceCacheEnabled = true;
        /** @type {number} */
        this._readPageCacheMaxPages = this._computeReadPageCacheMaxPages();
        /** @type {number} */
        this._writeCoalesceTargetBytes = this._computeWriteCoalesceTargetBytes();
        /** @type {number} */
        this._writeCoalesceMaxChunks = this._computeWriteCoalesceMaxChunks();
        /** @type {number|null} */
        this._writeCoalesceMaxChunksOverride = null;
        /** @type {number|null} */
        this._expectedImportBytes = null;
        /** @type {{flushPendingWritesMs: number, awaitQueuedWritesMs: number, closeWritableMs: number, totalMs: number, persistedLengthAfterClose: number, logicalLengthAfterClose: number, drainCycleCount: number, writeCallCount: number, singleChunkWriteCount: number, mergedWriteCount: number, totalWriteBytes: number, mergedWriteBytes: number, maxWriteBytes: number, minWriteBytes: number, mergedGroupChunkCount: number, maxMergedGroupChunkCount: number, minMergedGroupChunkCount: number, flushDueToBytesCount: number, flushDueToChunkCount: number, flushFinalGroupCount: number, writeCoalesceTargetBytes: number, writeCoalesceMaxChunks: number, writeFlushThresholdBytes: number}|null} */
        this._lastEndImportSessionMetrics = null;
        /** @type {{drainCycleCount: number, writeCallCount: number, singleChunkWriteCount: number, mergedWriteCount: number, totalWriteBytes: number, mergedWriteBytes: number, maxWriteBytes: number, minWriteBytes: number, mergedGroupChunkCount: number, maxMergedGroupChunkCount: number, minMergedGroupChunkCount: number, flushDueToBytesCount: number, flushDueToChunkCount: number, flushFinalGroupCount: number, writeCoalesceTargetBytes: number, writeCoalesceMaxChunks: number, writeFlushThresholdBytes: number}} */
        this._writeDrainMetrics = this._createEmptyWriteDrainMetrics();
        /** @type {'baseline'|'raw-bytes'} */
        this._importStorageMode = 'baseline';
        /** @type {Record<string, unknown>|null} */
        this._lastReadErrorDetails = null;
        /** @type {Promise<void>} */
        this._mutationQueue = Promise.resolve();
        /** @type {boolean} */
        this._mutationActive = false;
        /** @type {{storageEpoch: number, logicalHighWater: number}|null} */
        this._committedRoot = null;
        /** @type {FileSystemDirectoryHandle|null} */
        this._arenaDirectory = null;
        /** @type {import('dictionary-import-journal').TermContentArenaCheckpoint|null} */
        this._arenaCheckpoint = null;
        /** @type {boolean} */
        this._arenaSealed = false;
        /** @type {number} */
        this._logicalBase = 0;
        /** @type {Set<string>} */
        this._publishedArenas = new Set();
        /** @type {number} */
        this._directReadSessionCount = 0;
        /** @type {number} */
        this._directReadGeneration = 0;
        /** @type {Map<number, {state: {index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}, access: FileSystemSyncAccessHandle}>} */
        this._directReadHandles = new Map();
        /** @type {Map<number, Promise<FileSystemSyncAccessHandle|null>>} */
        this._directReadOpenPromises = new Map();
    }

    /**
     * Uses only the prepared legacy segment table and private File snapshots.
     * Optional probing never flushes writers or mutates lookup caches.
     * @param {() => void} assertOwner
     * @returns {import('./term-content-legacy-eligibility.js').LegacyEligibilitySource}
     */
    createLegacyEligibilitySource(assertOwner) {
        const logicalHighWater = this._length;
        const segments = this._segmentStates;
        /** @type {Map<FileSystemFileHandle, File>} */
        const files = new Map();
        const assertCurrent = () => {
            assertOwner();
            if (this._committedRoot !== null || this._importSessionActive || this._writable !== null ||
            this._pendingWriteBytes !== 0 || this._queuedWriteBytes !== 0 ||
            this._segmentStates !== segments || this._length !== logicalHighWater) {
                throw new Error('Legacy content eligibility source is no longer stable');
            }
        };
        assertCurrent();
        return {logicalHighWater,
            assertCurrent,
            readSlice: async (offset, length) => {
                if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 ||
                length < 1 || length > 64 || offset > logicalHighWater - length) {
                    throw new RangeError('Legacy content eligibility read exceeds its bounded range');
                }
                const bytes = new Uint8Array(length);
                for (let written = 0; written < length;) {
                    assertCurrent();
                    const state = this._findSegmentStateForOffset(offset + written);
                    if (state === null) { throw new Error('Legacy content eligibility segment is unavailable'); }
                    const local = offset + written - state.startOffset;
                    const count = Math.min(length - written, state.fileLength - local);
                    let file = files.get(state.fileHandle);
                    if (typeof file === 'undefined') {
                        file = await state.fileHandle.getFile();
                        assertCurrent();
                        if (file.size !== state.fileLength) { throw new Error('Legacy content eligibility snapshot changed'); }
                        files.set(state.fileHandle, file);
                    }
                    const part = new Uint8Array(await file.slice(local, local + count).arrayBuffer());
                    assertCurrent();
                    if (part.byteLength !== count) { throw new Error('Legacy content eligibility read was short'); }
                    bytes.set(part, written);
                    written += count;
                }
                return bytes;
            }};
    }

    /**
     * Inventory once before immutable-root activation. The SQL owner persists
     * these exact cumulative intervals; no filename arithmetic defines addresses.
     * @returns {Promise<import('dictionary-import-journal').TermContentArenaFile[]>}
     */
    async inventoryLegacyFiles() {
        return await this._runMutationExclusive(async () => {
            if (this._committedRoot !== null) { throw new Error('Legacy inventory is unavailable after immutable activation'); }
            if (this._importSessionActive) { throw new Error('Cannot activate immutable storage during import'); }
            await this._flushPendingWrites();
            await this._awaitQueuedWrites();
            await this._closeWritable();
            const states = await this._loadSegmentStates(await navigator.storage.getDirectory());
            return states.map((state) => ({fileId: 'legacy-' + state.index,
                path: state.fileName,
                byteLength: state.fileLength,
                logicalStart: state.startOffset,
                logicalEnd: addSafeByteLength(state.startOffset, state.fileLength)}));
        });
    }

    /**
     * @param {{storageEpoch: number, logicalHighWater: number}} root
     * @returns {Promise<void>}
     */
    async activateCommittedRoot(root) {
        this._validateCommittedRoot(root);
        const admitted = {...root};
        await this._runMutationExclusive(async () => {
            if (this._arenaCheckpoint !== null || this._importSessionActive) { throw new Error('Cannot replace root during content import'); }
            if (
                this._pendingWriteBytes === 0 &&
                this._pendingWriteChunks.length === 0 &&
                this._queuedWritePromise === null
            ) {
                this._queuedWriteError = null;
            }
            await this._flushPendingWrites();
            await this._awaitQueuedWrites();
            await this._closeWritable();
            this._setCommittedRoot(admitted);
        });
    }

    /** Detaches an immutable root and releases open handles when releasing a closed database runtime connection. */
    detachCommittedRoot() {
        const hasCommittedRoot = this._committedRoot !== null;
        const staleQueuedWrite = this._queuedWritePromise;
        const staleWritable = this._writable;
        const staleSyncReservation = this._firstLegacySyncWriter;
        const hasOpenWriters = staleQueuedWrite !== null || staleWritable !== null || staleSyncReservation !== null;
        const hasSessionOrPendingState = this._importSessionActive || this._pendingWriteBytes > 0 || this._importReadOverlayBytes > 0;
        ++this._detachGeneration;
        this._closeDirectReadHandles();
        if (!hasCommittedRoot && !hasOpenWriters && !hasSessionOrPendingState) {
            this._disposeImportIoWorker();
            return;
        }
        this._queuedWritePromise = null;
        this._writable = null;
        this._firstLegacySyncWriter = null;
        this._importSessionActive = false;
        this._pendingWriteBytes = 0;
        this._pendingWriteChunks = [];
        this._queuedWriteChunks = [];
        this._queuedWriteBytes = 0;
        this._inFlightWriteBytes = 0;
        this._queuedWriteError = null;
        if (hasCommittedRoot) {
            this._committedRoot = null;
            this._logicalBase = 0;
            this._length = 0;
            this._arenaCheckpoint = null;
            this._arenaDirectory = null;
            this._arenaSealed = false;
            this._segmentStates = [];
            this._syncActiveSegmentState();
        }
        this._clearImportReadOverlay();
        this._invalidateReadState();
        if (hasOpenWriters) {
            const releaseDetachedWriters = async () => {
                if (staleQueuedWrite !== null) {
                    try { await staleQueuedWrite; } catch { /* Detached write errors are discarded. */ }
                }
                if (staleSyncReservation !== null) {
                    try {
                        if (staleSyncReservation.writer === null) {
                            if (staleSyncReservation.access !== null) {
                                this._releaseFirstLegacySyncHandle(staleSyncReservation);
                            }
                        } else {
                            await staleSyncReservation.writer.abort();
                        }
                    } catch { /* Best-effort release on detach. */ }
                }
                if (staleWritable !== null) {
                    try {
                        await staleWritable.abort();
                    } catch {
                        try { await staleWritable.close(); } catch { /* Best-effort release on detach. */ }
                    }
                }
                this._disposeImportIoWorker();
            };
            this._mutationQueue = this._mutationQueue.then(releaseDetachedWriters, releaseDetachedWriters);
        } else {
            this._disposeImportIoWorker();
        }
    }

    /**
     * Repacking changes the physical root without moving the import append position.
     * The database owns mutation admission for this synchronous transition.
     * @param {number} storageEpoch
     * @param {number} logicalHighWater
     * @throws {Error} If the committed append root is not idle and current.
     */
    assertRepackableRoot(storageEpoch, logicalHighWater) {
        if (this._committedRoot?.storageEpoch !== storageEpoch ||
        this._committedRoot.logicalHighWater !== logicalHighWater ||
        this._arenaCheckpoint !== null || this._importSessionActive) {
            throw new Error('Content repacking requires the current idle append root');
        }
    }

    /**
     * @param {number} previousEpoch
     * @param {number} logicalHighWater
     */
    adoptRepackedRoot(previousEpoch, logicalHighWater) {
        this.assertRepackableRoot(previousEpoch, logicalHighWater);
        this._committedRoot = Object.freeze({storageEpoch: previousEpoch + 1, logicalHighWater});
    }

    /**
     * @param {{storageEpoch: number, logicalHighWater: number}} root
     * @throws {TypeError} If the immutable root identity is invalid.
     */
    _validateCommittedRoot(root) {
        if (!root || !Number.isSafeInteger(root.storageEpoch) || root.storageEpoch < 0 ||
        !Number.isSafeInteger(root.logicalHighWater) || root.logicalHighWater < 0) {
            throw new TypeError('Invalid immutable content root');
        }
    }

    /**
     * @param {{storageEpoch: number, logicalHighWater: number}} root
     */
    _setCommittedRoot(root) {
        this._committedRoot = Object.freeze({...root});
        this._logicalBase = root.logicalHighWater;
        this._length = root.logicalHighWater;
        this._arenaCheckpoint = null;
        this._arenaDirectory = null;
        this._arenaSealed = false;
        this._segmentStates = [];
        this._syncActiveSegmentState();
        this._chunks = [];
        this._chunkOffsets = [];
        this._queuedWriteError = null;
        this._clearImportReadOverlay();
        this._invalidateReadState();
    }

    /**
     * @param {unknown} value
     * @returns {asserts value is import('dictionary-import-journal').TermContentArenaCheckpoint}
     * @throws {TypeError} If the import arena checkpoint is invalid.
     */
    _validateArenaCheckpoint(value) {
        const checkpoint = /** @type {import('dictionary-import-journal').TermContentArenaCheckpoint} */ (value);
        if (!checkpoint || checkpoint.version !== 2 || !Number.isSafeInteger(checkpoint.storageEpoch) || checkpoint.storageEpoch < 0 ||
        !Number.isSafeInteger(checkpoint.logicalHighWater) || checkpoint.logicalHighWater < 0 ||
        typeof checkpoint.arenaNamespace !== 'string' || checkpoint.arenaNamespace.length > 96 || !ARENA_IDENTIFIER.test(checkpoint.arenaNamespace) ||
        !Array.isArray(checkpoint.segments) || checkpoint.segments.length > 0) {
            throw new TypeError('Invalid immutable content arena checkpoint');
        }
    }

    /**
     * @returns {Promise<FileSystemDirectoryHandle>}
     */
    async _getStorageDirectory() {
        return this._arenaDirectory ?? await navigator.storage.getDirectory();
    }

    /**
     * Joins every started write and seals even the final partial file. The SQL
     * owner inserts this observation in its existing import transaction.
     * @returns {Promise<import('dictionary-import-journal').SealedTermContentArena>}
     */
    async sealImportArena() {
        if (this._arenaCheckpoint === null) { throw new Error('No immutable content import arena'); }
        this._arenaSealed = true;
        await this.endImportSession();
        return await this._runMutationExclusive(async () => {
            const checkpoint = this._arenaCheckpoint;
            if (checkpoint === null) { throw new Error('No immutable content import arena'); }
            if (this._queuedWriteError !== null) { throw this._queuedWriteError; }
            this._arenaSealed = true;
            const files = [];
            for (const state of this._segmentStates) {
                const file = await state.fileHandle.getFile();
                if (file.size !== state.fileLength) { throw new TermContentIntegrityError('Sealed content arena length changed'); }
                if (file.size === 0) {
                    await this._arenaDirectory?.removeEntry(state.fileName);
                    continue;
                }
                files.push({fileId: checkpoint.arenaNamespace + '-' + state.index,
                    path: ARENA_DIRECTORY + '/' + checkpoint.arenaNamespace + '/' + state.fileName,
                    byteLength: file.size,
                    logicalStart: state.startOffset,
                    logicalEnd: addSafeByteLength(state.startOffset, file.size)});
            }
            this._segmentStates = this._segmentStates.filter((state) => state.fileLength > 0);
            this._syncActiveSegmentState();
            const logicalHighWater = this._computeSegmentedLength();
            if (logicalHighWater !== this._length) { throw new TermContentIntegrityError('Sealed content arena has incomplete writes'); }
            return {checkpoint: {...checkpoint, segments: []},
                arenaNamespace: checkpoint.arenaNamespace,
                storageEpoch: checkpoint.storageEpoch,
                logicalStart: checkpoint.logicalHighWater,
                logicalEnd: logicalHighWater,
                logicalHighWater,
                files};
        });
    }

    /**
     * Called only after the SQL commit or its durable publication receipt proves
     * success. Adoption never changes any published physical bytes.
     * @param {import('dictionary-import-journal').TermContentArenaCheckpoint} checkpoint
     * @param {{storageEpoch: number, logicalHighWater: number}} committedRoot
     * @returns {Promise<void>}
     */
    async adoptImportArena(checkpoint, committedRoot) {
        this._validateArenaCheckpoint(checkpoint);
        this._validateCommittedRoot(committedRoot);
        await this._runMutationExclusive(async () => {
            if (this._arenaCheckpoint !== null && (!this._arenaSealed || this._arenaCheckpoint.arenaNamespace !== checkpoint.arenaNamespace ||
            committedRoot.logicalHighWater < this._length)) { throw new Error('Cannot adopt an unsealed or unrelated content arena'); }
            if (committedRoot.storageEpoch < checkpoint.storageEpoch || committedRoot.logicalHighWater < checkpoint.logicalHighWater) {
                throw new Error('Committed content root precedes import checkpoint');
            }
            if (this._queuedWritePromise === null) {
                this._queuedWriteError = null;
            }
            await this._awaitQueuedWrites();
            await this._closeWritable();
            this._publishedArenas.add(checkpoint.arenaNamespace);
            this._setCommittedRoot(committedRoot);
        });
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @returns {Promise<Uint8Array|null>}
     */
    async readImportSlice(offset, length) {
        const checkpoint = this._arenaCheckpoint;
        if (checkpoint === null || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || length <= 0 ||
        offset < checkpoint.logicalHighWater || !Number.isSafeInteger(offset + length) || offset + length > this._length) { return null; }
        return await this._readSlice(offset, length);
    }

    /**
     * @param {Array<{offset: number, length: number}>} spans
     * @returns {Promise<Array<{status: 'ok', bytes: Uint8Array}|{status: 'unavailable'}|{status: 'error', error: unknown}>>}
     */
    async readImportSlicesDetailed(spans) {
        return await Promise.all(spans.map(async ({offset, length}) => {
            try {
                const bytes = await this.readImportSlice(offset, length);
                return bytes === null ? {status: /** @type {const} */ ('unavailable')} : {status: /** @type {const} */ ('ok'), bytes};
            } catch (error) { return {status: /** @type {const} */ ('error'), error}; }
        }));
    }

    /**
     * @returns {number} Logical high-water mark after prepare or import publication.
     */
    getLogicalLength() {
        return this._length;
    }

    /**
     * @template T
     * @param {() => Promise<T>} callback
     * @returns {Promise<T>}
     */
    async _runMutationExclusive(callback) {
        const previous = this._mutationQueue;
        /** @type {() => void} */
        let release = () => {};
        this._mutationQueue = new Promise((resolve) => {
            release = resolve;
        });
        await previous;
        this._mutationActive = true;
        const pendingDirectOpens = [...this._directReadOpenPromises.values()];
        this._closeDirectReadHandles();
        if (pendingDirectOpens.length > 0) {
            await Promise.allSettled(pendingDirectOpens);
        }
        try {
            return await callback();
        } finally {
            this._mutationActive = false;
            release();
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async prepare() {
        await this._runMutationExclusive(async () => {
            this._flushThresholdBytes = this._computeWriteFlushThresholdBytes();
            this._writeDrainMetrics.writeFlushThresholdBytes = this._flushThresholdBytes;
            if (this._committedRoot !== null) { return; }
            if (this._queuedWritePromise !== null) {
                try { await this._queuedWritePromise; } catch (_) { /* Reopen resets stale write errors. */ }
            }
            this._queuedWritePromise = null;
            this._queuedWriteError = null;
            this._queuedWriteChunks = [];
            this._queuedWriteBytes = 0;
            this._inFlightWriteBytes = 0;
            if (this._firstLegacySyncWriter !== null) {
                try {
                    await this._finishFirstLegacySyncWriter(true);
                } catch (_) {
                    this._firstLegacySyncWriter = null;
                }
            }
            if (this._writable !== null) {
                const staleWritable = this._writable;
                this._writable = null;
                try {
                    await staleWritable.abort();
                } catch {
                    try {
                        await staleWritable.close();
                    } catch { /* Reopen discards stale writable errors. */ }
                }
            }
            if (!this._hasStorageDirectoryApi()) {
                return;
            }
            const root = await this._getStorageDirectory();
            this._segmentStates = await this._loadSegmentStates(root);
            if (this._segmentStates.length === 0) {
                const fileHandle = await root.getFileHandle(FILE_NAME, {create: true});
                const file = await fileHandle.getFile();
                this._segmentStates.push(this._createSegmentState(0, FILE_NAME, fileHandle, file.size, 0));
            }
            this._length = this._computeSegmentedLength();
            this._syncActiveSegmentState();
            this._chunks = [];
            this._chunkOffsets = [];
            this._clearImportReadOverlay();
            this._invalidateReadState();
            this._pendingWriteBytes = 0;
            this._pendingWriteChunks = [];
            this._queuedWritePromise = null;
            this._queuedWriteError = null;
            this._queuedWriteChunks = [];
            this._queuedWriteBytes = 0;
            this._inFlightWriteBytes = 0;
            this._importSessionActive = false;
            this._lastEndImportSessionMetrics = null;
            this._writeDrainMetrics = this._createEmptyWriteDrainMetrics();
            this._disposeImportIoWorker();
        });
    }

    /** Starts the worker without opening a file or reserving the writer. */
    prewarmImportIoWorker() {
        if (
            this._ioWorkerClientPromise !== null || this._committedRoot !== null || this._length !== 0 ||
            this._importSessionActive || this._firstLegacySyncWriter !== null || this._writable !== null ||
            typeof this._fileHandle?.createSyncAccessHandle !== 'function' ||
            typeof Worker !== 'function' || !this._hasStorageDirectoryApi()
        ) {
            return;
        }
        const promise = createImportIndexWorkerClient().then((client) => {
            if (this._ioWorkerClientPromise === promise) {
                this._ioWorkerClient = client;
            } else {
                client?.dispose();
            }
            return client;
        }).catch(() => null);
        this._ioWorkerClientPromise = promise;
        void promise.catch(() => {});
    }

    /** @returns {Promise<import('./term-record-import-index-worker-client.js').ImportIndexWorkerClient|null>} */
    async _getImportIoWorkerClient() {
        this.prewarmImportIoWorker();
        const promise = this._ioWorkerClientPromise;
        if (promise === null) { return null; }
        const client = await promise;
        if (this._ioWorkerClientPromise !== promise || client === null) { return null; }
        return client;
    }

    /** Disposes the dedicated OPFS sync-writer worker after all writers settle. */
    _disposeImportIoWorker() {
        const client = this._ioWorkerClient;
        this._ioWorkerClient = null;
        // The startup continuation disposes a late client on identity mismatch.
        this._ioWorkerClientPromise = null;
        client?.dispose();
    }

    /**
     * Reserve without writing. The database must have proved a truly empty
     * legacy generation and will durably write its journal before activation.
     * @param {import('dictionary-import-journal').TermContentCheckpoint} checkpoint
     * @returns {Promise<boolean>}
     */
    async reserveFirstLegacySyncWriter(checkpoint) {
        return await this._runMutationExclusive(async () => {
            const state = this._getActiveSegmentState();
            if (
                checkpoint.version === 2 || checkpoint.segments.length !== 1 ||
                checkpoint.segments[0].fileName !== FILE_NAME || checkpoint.segments[0].fileLength !== 0 ||
                this._committedRoot !== null || this._logicalBase !== 0 || this._length !== 0 ||
                this._segmentStates.length !== 1 || state === null || state.index !== 0 ||
                state.fileName !== FILE_NAME || state.startOffset !== 0 || state.fileLength !== 0 ||
                this._writable !== null || this._firstLegacySyncWriter !== null || this._importSessionActive ||
                typeof state.fileHandle.createSyncAccessHandle !== 'function'
            ) { return false; }

            // Do the ordinary pre-import snapshot setup before holding the
            // exclusive handle. The read path closes any active writer.
            if (!this._loadedForRead) { await this._ensureLoadedForRead(); }
            if (state !== this._getActiveSegmentState() || state.fileLength !== 0 || this._length !== 0) {
                throw new Error('Fresh term-content segment changed during admission');
            }

            const workerClient = await this._getImportIoWorkerClient();
            if (workerClient !== null) {
                const workerWriter = await workerClient.openStrictEmpty(state.fileHandle, {
                    throwIfNonEmpty: true,
                    maxWriteBytes: CONTENT_SYNC_WRITER_MAX_WRITE_BYTES,
                    periodicFlush: true,
                    periodicFlushBytes: 4 * 1024 * 1024,
                });
                if (workerWriter === null) { return false; }
                this._firstLegacySyncWriter = {
                    access: null,
                    writer: workerWriter,
                    fileHandle: state.fileHandle,
                    active: false,
                    released: false,
                    releaseError: null,
                };
                return true;
            }

            let access;
            try { access = await state.fileHandle.createSyncAccessHandle(); } catch (error) {
                if (error instanceof Error && error.name === 'NotSupportedError') { return false; }
                throw error;
            }
            return await this._bindSegmentSyncWriter(state.fileHandle, access, false, true);
        });
    }

    /**
     * Binds a freshly opened FileSystemSyncAccessHandle to a SyncImportIndexWriter.
     * @param {FileSystemFileHandle} fileHandle
     * @param {FileSystemSyncAccessHandle} access
     * @param {boolean} active
     * @param {boolean} throwIfNonEmpty
     * @returns {Promise<boolean>}
     */
    async _bindSegmentSyncWriter(fileHandle, access, active, throwIfNonEmpty) {
        /** @type {FirstLegacySyncWriter} */
        const reservation = {
            access,
            writer: null,
            fileHandle,
            active,
            released: false,
            releaseError: null,
        };
        this._firstLegacySyncWriter = reservation;
        try {
            if (access.getSize() !== 0) {
                if (throwIfNonEmpty) {
                    throw new Error('Fresh term-content segment is not empty under the lock');
                }
                await this._finishFirstLegacySyncWriter(true);
                return false;
            }
            /** @type {SyncImportIndexWriter} */
            const writer = new SyncImportIndexWriter({
                write: (bytes, options) => access.write(bytes, options),
                truncate: () => { throw new Error('First content sync writer may not truncate'); },
                flush: () => {
                    if (access.getSize() !== writer.position) {
                        throw new Error('First content sync writer did not persist the expected extent');
                    }
                    access.flush();
                },
                close: () => this._releaseFirstLegacySyncHandle(reservation),
            }, false, void 0, CONTENT_SYNC_WRITER_MAX_WRITE_BYTES);
            reservation.writer = writer;
        } catch (error) {
            try {
                await this._finishFirstLegacySyncWriter(true);
            } catch (releaseError) {
                throw new AggregateError([error, releaseError], 'Could not safely abandon first content sync writer reservation');
            }
            throw error;
        }
        return true;
    }

    /**
     * @param {FirstLegacySyncWriter} reservation
     * @throws {Error} If closing the reserved synchronous access handle fails.
     */
    _releaseFirstLegacySyncHandle(reservation) {
        if (reservation.releaseError !== null) { throw reservation.releaseError; }
        if (reservation.access === null) {
            reservation.released = true;
            return;
        }
        try {
            reservation.access.close();
            reservation.released = true;
        } catch (error) {
            reservation.releaseError = error instanceof Error ? error : new Error(String(error));
            throw reservation.releaseError;
        }
    }

    /**
     * @param {boolean} abort
     */
    async _finishFirstLegacySyncWriter(abort) {
        const reservation = this._firstLegacySyncWriter;
        if (reservation === null) { return; }
        if (reservation.releaseError !== null) { throw reservation.releaseError; }
        if (reservation.access === null && reservation.writer instanceof WorkerImportIndexWriter) {
            try {
                await (abort ? reservation.writer.abort() : reservation.writer.close());
                reservation.released = true;
            } catch (error) {
                if (reservation.writer.handleReleased) {
                    reservation.released = true;
                } else {
                    reservation.releaseError = error instanceof Error ? error : new Error(String(error));
                }
                if (!abort || !reservation.released) { throw error; }
            } finally {
                if (reservation.released && this._firstLegacySyncWriter === reservation) {
                    this._firstLegacySyncWriter = null;
                }
            }
            return;
        }
        try {
            if (reservation.writer === null) {
                this._releaseFirstLegacySyncHandle(reservation);
            } else if (abort) {
                await reservation.writer.abort();
            } else {
                await reservation.writer.close();
            }
        } catch (error) {
            // The writer also reports the original write failure after a
            // successful release. Rollback may restore the owned zero target.
            if (!abort || !reservation.released) { throw error; }
        } finally {
            if (reservation.released && this._firstLegacySyncWriter === reservation) {
                this._firstLegacySyncWriter = null;
            }
        }
    }

    /**
     * Opens a synchronous access handle on a newly created empty segment during
     * an active import session so multi-segment imports avoid .crswap stream copies.
     * @param {NonNullable<ReturnType<TermContentOpfsStore['_getActiveSegmentState']>>} state
     * @returns {Promise<boolean>}
     */
    async _tryOpenSegmentSyncWriter(state) {
        if (
            !this._importSessionActive ||
            this._firstLegacySyncWriter !== null ||
            this._writable !== null ||
            state.fileLength !== 0 ||
            typeof state.fileHandle.createSyncAccessHandle !== 'function'
        ) {
            return false;
        }
        const generation = this._detachGeneration;
        const workerClient = this._ioWorkerClient;
        if (workerClient !== null) {
            const workerWriter = await workerClient.openStrictEmpty(state.fileHandle, {
                throwIfNonEmpty: false,
                maxWriteBytes: CONTENT_SYNC_WRITER_MAX_WRITE_BYTES,
            });
            if (workerWriter === null) { return false; }
            if (this._detachGeneration !== generation || !this._importSessionActive) {
                try { await workerWriter.abort(); } catch { /* Best-effort release on detach. */ }
                return false;
            }
            this._firstLegacySyncWriter = {
                access: null,
                writer: workerWriter,
                fileHandle: state.fileHandle,
                active: true,
                released: false,
                releaseError: null,
            };
            return true;
        }
        let access;
        try {
            access = await state.fileHandle.createSyncAccessHandle();
        } catch (error) {
            if (error instanceof Error && error.name === 'NotSupportedError') { return false; }
            throw error;
        }
        if (this._detachGeneration !== generation || !this._importSessionActive) {
            try { access.close(); } catch { /* Best-effort release on detach. */ }
            return false;
        }
        return await this._bindSegmentSyncWriter(state.fileHandle, access, true, false);
    }

    /**
     * Converts pending chunks into independently owned transferable buffers for
     * the dedicated OPFS I/O worker while preserving any unowned views safely.
     * @param {Uint8Array[]} chunks
     * @param {number} size
     * @param {boolean} [transferOwnedSingleChunk=false]
     * @returns {Uint8Array[]}
     */
    _prepareFirstLegacyOwnedWriteChunks(chunks, size, transferOwnedSingleChunk = false) {
        if (transferOwnedSingleChunk && chunks.length === 1) {
            return chunks;
        }
        /** @type {Set<Uint8Array>} */
        const transferableChunks = new Set();
        /** @type {Set<ArrayBuffer>} */
        const seenBuffers = new Set();
        let nonEmptyCount = 0;
        for (const chunk of chunks) {
            if (chunk.byteLength <= 0) { continue; }
            ++nonEmptyCount;
            if (
                this._transferOwnedWriteChunks.has(chunk) &&
                chunk.buffer instanceof ArrayBuffer &&
                Reflect.get(chunk.buffer, 'resizable') !== true &&
                Reflect.get(chunk.buffer, 'detached') !== true &&
                chunk.byteOffset === 0 &&
                chunk.byteLength === chunk.buffer.byteLength &&
                !seenBuffers.has(chunk.buffer)
            ) {
                seenBuffers.add(chunk.buffer);
                transferableChunks.add(chunk);
            }
        }
        if (transferableChunks.size > 0) {
            /** @type {Uint8Array[]} */
            const writeChunks = [];
            for (const chunk of chunks) {
                if (chunk.byteLength <= 0) { continue; }
                if (transferableChunks.has(chunk)) {
                    this._transferOwnedWriteChunks.delete(chunk);
                    writeChunks.push(chunk);
                } else {
                    writeChunks.push(Uint8Array.from(chunk));
                }
            }
            return writeChunks;
        }
        if (nonEmptyCount === 1) {
            const only = chunks.find((c) => c.byteLength > 0);
            return [Uint8Array.from(/** @type {Uint8Array} */ (only))];
        }
        // Coalesce into one owned buffer so _importReadOverlayChunks
        // never holds detached ArrayBuffers and the worker executes
        // a single transfer + write call.
        const merged = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
            if (chunk.byteLength <= 0) { continue; }
            merged.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return [merged];
    }

    /**
     * @param {Uint8Array[]} chunks
     * @param {number} size
     * @param {boolean} [transferOwnedSingleChunk=false]
     * @returns {Promise<boolean>}
     */
    async _tryWriteFirstLegacySyncChunks(chunks, size, transferOwnedSingleChunk = false) {
        const reservation = this._firstLegacySyncWriter;
        if (reservation === null) { return false; }
        const segment = this._getActiveSegmentState();
        const writer = reservation.writer;
        if (!reservation.active || writer === null || segment === null ||
        segment.fileHandle !== reservation.fileHandle || segment.fileLength !== writer.position) {
            throw new Error('First content sync writer lost its append position');
        }
        if (size > MAX_FILE_SEGMENT_BYTES - segment.fileLength) {
            await this._closeWritable();
            return false;
        }
        if (writer instanceof WorkerImportIndexWriter) {
            const writeStartOffset = segment.startOffset + segment.fileLength;
            const shouldRetainForPostImport = (
                this._committedRoot === null &&
                segment.index === 0 &&
                !this._stagedPostImportOverflowed &&
                (this._stagedPostImportBytes + size <= this._maxPostImportContentCacheBytes)
            );
            const writeChunks = this._prepareFirstLegacyOwnedWriteChunks(chunks, size, transferOwnedSingleChunk);
            /** @type {Uint8Array[]} */
            let returned = [];
            if (shouldRetainForPostImport) {
                returned = await writer.writeOwnedChunksAndReturn(writeChunks, false);
            } else {
                await writer.writeOwnedChunks(writeChunks, false);
                this._markStagedPostImportOverflowed();
            }
            if (this._firstLegacySyncWriter !== reservation || this._getActiveSegmentState() !== segment ||
            writer.position !== segment.fileLength + size) {
                throw new Error('First content sync writer did not append the expected span');
            }
            if (shouldRetainForPostImport) {
                this._recordStagedPostImportChunks(writeStartOffset, size, returned);
            }
        } else {
            await writer.writeChunks(chunks);
            this._markStagedPostImportOverflowed();
            if (this._firstLegacySyncWriter !== reservation || this._getActiveSegmentState() !== segment ||
            writer.position !== segment.fileLength + size) {
                throw new Error('First content sync writer did not append the expected span');
            }
        }
        this._advancePersistedContent(segment, size);
        return true;
    }

    /**
     * @param {import('dictionary-import-journal').TermContentCheckpoint} [checkpoint]
     * @returns {Promise<void>}
     */
    async beginImportSession(checkpoint) {
        await this._runMutationExclusive(async () => {
            if (this._queuedWriteError !== null) { throw this._queuedWriteError; }
            if (checkpoint?.version === 2 && this._committedRoot === null) { throw new Error('Immutable content root must be activated before import'); }
            if (this._committedRoot !== null) {
                this._validateArenaCheckpoint(checkpoint);
                if (this._arenaCheckpoint !== null) { throw new Error('Content arena already reserved'); }
                if (checkpoint.storageEpoch !== this._committedRoot.storageEpoch || checkpoint.logicalHighWater !== this._committedRoot.logicalHighWater) {
                    throw new Error('Content arena checkpoint does not match committed root');
                }
                const root = await navigator.storage.getDirectory();
                const arenas = await root.getDirectoryHandle(ARENA_DIRECTORY, {create: true});
                try {
                    await arenas.getDirectoryHandle(checkpoint.arenaNamespace, {create: false});
                    throw new Error('Content arena namespace already exists');
                } catch (error) {
                    if (!(error instanceof Error) || error.name !== 'NotFoundError') { throw error; }
                }
                this._arenaCheckpoint = Object.freeze({...checkpoint, segments: /** @type {[]} */ ([])});
                this._arenaDirectory = await arenas.getDirectoryHandle(checkpoint.arenaNamespace, {create: true});
                this._logicalBase = checkpoint.logicalHighWater;
                this._length = checkpoint.logicalHighWater;
                const handle = await this._arenaDirectory.getFileHandle(FILE_NAME, {create: true});
                if ((await handle.getFile()).size > 0) { throw new Error('Fresh content arena is not empty'); }
                this._segmentStates = [this._createSegmentState(0, FILE_NAME, handle, 0, this._logicalBase)];
                this._syncActiveSegmentState();
                this._loadedForRead = true;
                this._arenaSealed = false;
            }
            if (this._queuedWriteError !== null) { throw toError(this._queuedWriteError); }
            if (this._importSessionActive) {
                return;
            }
            await this._awaitQueuedWrites();
            if (this._fileHandle !== null && !this._loadedForRead) {
                await this._ensureLoadedForRead();
            }
            this._importSessionActive = true;
            this._importWriteStarted = false;
            this._clearImportReadOverlay();
            this._clearStagedPostImportCache();
            this._clearPostImportReadCache();
            this._writeCoalesceTargetBytes = this._computeWriteCoalesceTargetBytes();
            this._writeCoalesceMaxChunks = this._computeWriteCoalesceMaxChunks();
            this._flushThresholdBytes = this._computeWriteFlushThresholdBytes();
            this._pendingWriteBytes = 0;
            this._pendingWriteChunks = [];
            this._queuedWritePromise = null;
            this._queuedWriteError = null;
            this._queuedWriteChunks = [];
            this._queuedWriteBytes = 0;
            this._queuedWriteBudgetBytes = this._computeQueuedWriteBudgetBytes();
            this._inFlightWriteBytes = 0;
            this._lastEndImportSessionMetrics = null;
            this._writeDrainMetrics = this._createEmptyWriteDrainMetrics();
            if (this._fileHandle === null) {
                return;
            }
            try {
                if (this._firstLegacySyncWriter !== null) {
                    const reservation = this._firstLegacySyncWriter;
                    if (reservation.writer === null || reservation.fileHandle !== this._fileHandle ||
                    !this._loadedForRead || this._length !== 0) {
                        throw new Error('First content sync writer reservation changed before import activation');
                    }
                    reservation.active = true;
                    return;
                }
                this._writable = await this._fileHandle.createWritable({keepExistingData: true});
                const seekOffset = this._getActiveSegmentState()?.fileLength ?? 0;
                if (seekOffset !== 0) {
                    await this._writable.seek(seekOffset);
                }
            } catch (error) {
                this._queuedWriteError ??= error instanceof Error ? error : new Error(String(error));
                throw this._queuedWriteError;
            }
        });
    }

    /**
     * @returns {boolean}
     */
    hasReservedFirstLegacySyncWriter() {
        return this._firstLegacySyncWriter !== null && !this._firstLegacySyncWriter.active && !this._firstLegacySyncWriter.released;
    }

    /**
     * Releases an inactive reserved first-import sync writer handle.
     * @returns {Promise<void>}
     */
    async releaseReservedFirstLegacySyncWriter() {
        await this._runMutationExclusive(async () => {
            if (this._firstLegacySyncWriter !== null && !this._firstLegacySyncWriter.active) {
                await this._finishFirstLegacySyncWriter(true);
            }
        });
    }

    /**
     * Captures persisted file lengths before an import mutates OPFS.
     * @param {{reserveFirstLegacySyncWriter?: boolean}} [options]
     * @returns {Promise<import('dictionary-import-journal').TermContentCheckpoint>}
     */
    async createImportCheckpoint(options = {}) {
        return await this._runMutationExclusive(async () => {
            if (this._committedRoot !== null) {
                if (this._arenaCheckpoint !== null) { throw new Error('Cannot checkpoint an active content arena'); }
                if (this._queuedWriteError !== null) { throw this._queuedWriteError; }
                return /** @type {import('dictionary-import-journal').TermContentArenaCheckpoint} */ ({version: 2, ...this._committedRoot, arenaNamespace: createDictionaryImportSessionId(), segments: []});
            }
            await this._flushPendingWrites();
            await this._awaitQueuedWrites();
            await this._closeWritable();
            if (!this._hasStorageDirectoryApi()) { return {segments: []}; }
            const root = await this._getStorageDirectory();
            const state = this._getActiveSegmentState();
            if (
                options?.reserveFirstLegacySyncWriter === true &&
                this._logicalBase === 0 && this._length === 0 &&
                this._segmentStates.length === 1 && state !== null && state.index === 0 &&
                state.fileName === FILE_NAME && state.startOffset === 0 && state.fileLength === 0 &&
                this._writable === null && this._firstLegacySyncWriter === null && !this._importSessionActive &&
                this._pendingWriteBytes === 0 && this._queuedWriteBytes === 0 && this._queuedWritePromise === null &&
                typeof state.fileHandle.createSyncAccessHandle === 'function'
            ) {
                if (!this._loadedForRead) { await this._ensureLoadedForRead(); }
                if (state === this._getActiveSegmentState() && state.fileLength === 0 && this._length === 0) {
                    const entryScanPromise = this._verifyOnlyEmptyPrimarySegmentName(root);
                    const reserveWorkerPromise = this._getImportIoWorkerClient()
                        .then((workerClient) => {
                            if (workerClient === null) { return null; }
                            return workerClient.openStrictEmpty(state.fileHandle, {
                                throwIfNonEmpty: true,
                                maxWriteBytes: CONTENT_SYNC_WRITER_MAX_WRITE_BYTES,
                                periodicFlush: true,
                                periodicFlushBytes: 4 * 1024 * 1024,
                            });
                        });
                    // The worker may acquire an exclusive handle even after enumeration
                    // fails. Keep ownership until it is adopted or explicitly released.
                    const [scan, reservation] = await Promise.allSettled([entryScanPromise, reserveWorkerPromise]);
                    if (reservation.status === 'rejected') {
                        // A failed open may also have failed to close its handle.
                        // Retire the dedicated worker before ordinary inventory.
                        this._disposeImportIoWorker();
                    }
                    const workerWriter = reservation.status === 'fulfilled' ? reservation.value : null;
                    if (workerWriter !== null) {
                        if (scan.status === 'fulfilled' && scan.value) {
                            this._firstLegacySyncWriter = {
                                access: null,
                                writer: workerWriter,
                                fileHandle: state.fileHandle,
                                active: false,
                                released: false,
                                releaseError: null,
                            };
                            return {segments: [{fileName: FILE_NAME, fileLength: 0}]};
                        }
                        try {
                            await workerWriter.abort();
                        } catch (error) {
                            if (!workerWriter.handleReleased) {
                                this._disposeImportIoWorker();
                                if (scan.status === 'rejected') {
                                    throw new AggregateError([scan.reason, error], 'Failed to scan and release the first content segment');
                                }
                                throw error;
                            }
                        }
                    }
                    if (scan.status === 'rejected') { throw scan.reason; }
                }
            }
            const states = await this._loadSegmentStates(root);
            return {segments: states.map(({fileName, fileLength}) => ({fileName, fileLength}))};
        });
    }

    /**
     * Checks directory entry names without calling getFile() on the primary
     * segment so it can run concurrently with opening its SyncAccessHandle.
     * @param {FileSystemDirectoryHandle} root
     * @returns {Promise<boolean>}
     */
    async _verifyOnlyEmptyPrimarySegmentName(root) {
        const entriesMethod = /** @type {unknown} */ (Reflect.get(root, 'entries'));
        if (typeof entriesMethod !== 'function') { return false; }
        const entries = /** @type {() => AsyncIterable<[string, FileSystemHandle]>} */ (entriesMethod).call(root);
        let sawPrimary = false;
        for await (const [name, handle] of entries) {
            if (handle.kind !== 'file') { continue; }
            const fileName = String(name);
            const index = this._parseSegmentIndexFromFileName(fileName);
            if (index === null) {
                if (this._isSegmentFileNameCandidate(fileName)) { return false; }
                continue;
            }
            if (index !== 0 || fileName !== FILE_NAME) { return false; }
            sawPrimary = true;
        }
        return sawPrimary;
    }

    /**
     * @param {import('dictionary-import-journal').TermContentCheckpoint} checkpoint
     * @returns {Promise<void>}
     */
    async rollbackImportSession(checkpoint) {
        if (checkpoint?.version === 2) {
            await this._rollbackImportArena(checkpoint);
            return;
        }
        if (this._committedRoot !== null) { throw new Error('Legacy rollback is forbidden after immutable activation'); }
        const rollback = async () => {
            if (
                typeof checkpoint !== 'object' ||
                checkpoint === null ||
                !Array.isArray(checkpoint.segments)
            ) {
                throw new TypeError('Invalid term-content import checkpoint');
            }
            /** @type {Map<string, number>} */
            const checkpointByName = new Map();
            for (let index = 0; index < checkpoint.segments.length; ++index) {
                const segment = checkpoint.segments[index];
                if (
                    typeof segment !== 'object' ||
                    segment === null ||
                    typeof segment.fileName !== 'string' ||
                    segment.fileName !== this._getSegmentFileName(index) ||
                    !Number.isSafeInteger(segment.fileLength) ||
                    segment.fileLength < 0 ||
                    checkpointByName.has(segment.fileName)
                ) {
                    throw new TypeError('Failed to roll back term-content import storage: invalid checkpoint segment');
                }
                checkpointByName.set(segment.fileName, segment.fileLength);
            }
            // Validate the complete restoration target before abandoning writes.
            // A corrupt journal must not mutate a live import before rejection.
            await this._abandonImportWritesForRollback();
            if (!this._hasStorageDirectoryApi()) { return; }
            const root = await this._getStorageDirectory();
            /** @type {Error[]} */
            const errors = [];
            /** @type {Array<{index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}>} */
            let currentStates = [];
            try {
                // Interrupted-only files may contain a gap. They are never
                // published as a readable address map and are removed below.
                currentStates = await this._loadSegmentStates(root, true);
            } catch (error) {
                errors.push(error instanceof Error ? error : new Error(String(error)));
            }
            // Truncation can extend a short file with zeroes. Confirm that every
            // committed prefix exists before changing or deleting any storage file.
            for (const [fileName, fileLength] of checkpointByName) {
                try {
                    const handle = await root.getFileHandle(fileName);
                    if ((await handle.getFile()).size < fileLength) {
                        throw new Error(`Cannot restore missing term-content bytes for ${fileName}`);
                    }
                } catch (error) {
                    errors.push(error instanceof Error ? error : new Error(String(error)));
                }
            }
            if (errors.length > 0) {
                throw new AggregateError(errors, 'Failed to roll back term-content import storage');
            }
            for (const state of currentStates) {
                try {
                    const fileLength = checkpointByName.get(state.fileName);
                    if (typeof fileLength === 'undefined') {
                        await root.removeEntry(state.fileName);
                        continue;
                    }
                    const nextWritable = await state.fileHandle.createWritable({keepExistingData: true});
                    try {
                        await nextWritable.truncate(fileLength);
                    } finally {
                        await nextWritable.close();
                    }
                } catch (error) {
                    errors.push(error instanceof Error ? error : new Error(String(error)));
                }
            }
            for (const {fileName, fileLength} of checkpoint.segments) {
                try {
                    const handle = await root.getFileHandle(fileName);
                    if ((await handle.getFile()).size !== fileLength) {
                        throw new Error(`Cannot restore missing term-content bytes for ${fileName}`);
                    }
                } catch (error) {
                    errors.push(error instanceof Error ? error : new Error(String(error)));
                }
            }
            if (errors.length > 0) {
                throw new AggregateError(errors, 'Failed to roll back term-content import storage');
            }
            this._segmentStates = await this._loadSegmentStates(root);
            if (this._segmentStates.length === 0) {
                const fileHandle = await root.getFileHandle(FILE_NAME, {create: true});
                this._segmentStates = [this._createSegmentState(0, FILE_NAME, fileHandle, 0, 0)];
            }
            this._length = this._computeSegmentedLength();
            this._syncActiveSegmentState();
            this._chunks = [];
            this._chunkOffsets = [];
            this._queuedWriteChunks = [];
            this._queuedWriteBytes = 0;
            this._inFlightWriteBytes = 0;
            this._invalidateReadState();
        };
        await this._runMutationExclusive(async () => {
            try {
                await rollback();
            } catch (error) {
                // Failed restoration cannot reopen admission over unverified bytes.
                const rollbackError = error instanceof Error ? error : new Error(String(error));
                this._queuedWriteError ??= rollbackError;
                if (this._firstLegacySyncWriter?.releaseError) { throw rollbackError; }
                throw this._queuedWriteError;
            }
        });
    }

    /**
     * The database must prove that this exact arena has no publication receipt
     * before calling recovery. Never infer publication from dictionary titles.
     * @param {import('dictionary-import-journal').TermContentArenaCheckpoint} checkpoint
     * @returns {Promise<void>}
     */
    async _rollbackImportArena(checkpoint) {
        this._validateArenaCheckpoint(checkpoint);
        const admitted = {...checkpoint};
        await this._runMutationExclusive(async () => {
            if (this._publishedArenas.has(admitted.arenaNamespace) ||
            (this._arenaCheckpoint !== null && this._arenaCheckpoint.arenaNamespace !== admitted.arenaNamespace)) {
                throw new Error('Cannot remove a published or unrelated content arena');
            }
            try {
                await this._abandonImportWritesForRollback();
                const root = await navigator.storage.getDirectory();
                let arenas;
                let arena;
                try {
                    arenas = await root.getDirectoryHandle(ARENA_DIRECTORY, {create: false});
                    arena = await arenas.getDirectoryHandle(admitted.arenaNamespace, {create: false});
                } catch (error) {
                    if (!(error instanceof Error) || error.name !== 'NotFoundError') { throw error; }
                }
                if (arena && arenas) {
                    // A malformed or unrelated namespace must never become a
                    // recursive cleanup target, even with a damaged journal.
                    const entriesMethod = /** @type {unknown} */ (Reflect.get(arena, 'entries'));
                    if (typeof entriesMethod !== 'function') { throw new Error('Cannot verify unpublished content arena inventory'); }
                    const entries = /** @type {() => AsyncIterable<[string, FileSystemHandle]>} */ (entriesMethod).call(arena);
                    for await (const [name, handle] of entries) {
                        const index = this._parseSegmentIndexFromFileName(name);
                        if (handle.kind !== 'file' || index === null || this._getSegmentFileName(index) !== name) {
                            throw new Error('Unrecognized file in unpublished content arena');
                        }
                    }
                    await arenas.removeEntry(admitted.arenaNamespace, {recursive: true});
                }
                const committed = this._committedRoot ?? {storageEpoch: admitted.storageEpoch, logicalHighWater: admitted.logicalHighWater};
                this._setCommittedRoot(committed);
                this._queuedWriteError = null;
            } catch (error) {
                this._queuedWriteError ??= error instanceof Error ? error : new Error(String(error));
                throw this._queuedWriteError;
            }
        });
    }

    /**
     * Joins and retires writes whose bytes will be restored or explicitly reset.
     * The mutation owner verifies its durable result after these writers have
     * released their files; ordinary appends cannot discard sticky write errors.
     * @returns {Promise<void>}
     */
    async _abandonImportWritesForRollback() {
        this._importSessionActive = false;
        this._flushThresholdBytes = this._computeWriteFlushThresholdBytes();
        this._writeDrainMetrics.writeFlushThresholdBytes = this._flushThresholdBytes;
        this._clearImportReadOverlay();
        this._clearStagedPostImportCache();
        this._pendingWriteBytes = 0;
        this._pendingWriteChunks = [];
        this._queuedWriteChunks = [];
        this._queuedWriteBytes = 0;
        const queuedWrite = this._queuedWritePromise;
        if (queuedWrite !== null) {
            try {
                await queuedWrite;
            } catch (error) {
                reportDiagnostics('term-content-store-rollback-abandoned-write-error', {
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
        // A direct handle must be released before rollback attempts any
        // physical restore. An uncertain close deliberately retains the journal.
        await this._finishFirstLegacySyncWriter(true);
        if (this._firstLegacySyncWriter === null) {
            this._disposeImportIoWorker();
        }
        this._queuedWritePromise = null;
        this._queuedWriteError = null;
        this._inFlightWriteBytes = 0;
        const writable = this._writable;
        this._writable = null;
        if (writable !== null) {
            try {
                const abort = /** @type {unknown} */ (Reflect.get(writable, 'abort'));
                const closePromise = typeof abort === 'function' ?
                    /** @type {() => Promise<void>} */ (abort).call(writable) :
                    writable.close();
                await closePromise;
            } catch (error) {
                if (this._arenaCheckpoint !== null) {
                    this._writable = writable;
                    throw error;
                }
                // Rollback or reset below verifies its durable result independently.
            }
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async endImportSession() {
        await this._runMutationExclusive(async () => {
            try {
                if (this._queuedWriteError !== null) { throw this._queuedWriteError; }
                if (!this._importSessionActive && this._writable === null && this._firstLegacySyncWriter === null) {
                    return;
                }
                const tStart = safePerformance.now();
                this._importSessionActive = false;
                let fusedFinalClose = false;
                let flushPendingWritesMs = 0;
                let awaitQueuedWritesMs = 0;
                let closeWritableMs = 0;
                const usedFirstLegacySyncWriter = this._firstLegacySyncWriter !== null;
                const reservation = this._firstLegacySyncWriter;
                if (
                    usedFirstLegacySyncWriter &&
                    reservation !== null &&
                    reservation.active &&
                    reservation.writer instanceof WorkerImportIndexWriter &&
                    this._pendingWriteChunks.length > 0 &&
                    this._queuedWritePromise === null
                ) {
                    const segment = this._getActiveSegmentState();
                    if (
                        segment !== null &&
                        segment.fileHandle === reservation.fileHandle &&
                        segment.fileLength === reservation.writer.position &&
                        this._pendingWriteBytes <= MAX_FILE_SEGMENT_BYTES - segment.fileLength
                    ) {
                        const chunks = this._pendingWriteChunks;
                        const size = this._pendingWriteBytes;
                        this._pendingWriteChunks = [];
                        this._pendingWriteBytes = 0;
                        const tCloseWritableStart = safePerformance.now();
                        try {
                            const writeStartOffset = segment.startOffset + segment.fileLength;
                            const shouldRetainForPostImport = (
                                this._committedRoot === null &&
                                segment.index === 0 &&
                                !this._stagedPostImportOverflowed &&
                                (this._stagedPostImportBytes + size <= this._maxPostImportContentCacheBytes)
                            );
                            const writeChunks = this._prepareFirstLegacyOwnedWriteChunks(chunks, size);
                            const writer = reservation.writer;
                            /** @type {Uint8Array[]} */
                            let returned = [];
                            if (shouldRetainForPostImport) {
                                returned = await writer.finalizeWithOwnedChunksAndReturn(writeChunks, false);
                                this._recordStagedPostImportChunks(writeStartOffset, size, returned);
                            } else {
                                await writer.finalizeWithOwnedChunks(writeChunks, false);
                                this._markStagedPostImportOverflowed();
                            }
                            reservation.released = true;
                            if (this._firstLegacySyncWriter === reservation) {
                                this._firstLegacySyncWriter = null;
                            }
                            this._advancePersistedContent(segment, size);
                            ++this._writeDrainMetrics.drainCycleCount;
                            ++this._writeDrainMetrics.writeCallCount;
                            this._writeDrainMetrics.totalWriteBytes += size;
                            if (size > this._writeDrainMetrics.maxWriteBytes) {
                                this._writeDrainMetrics.maxWriteBytes = size;
                            }
                            if (chunks.length === 1) {
                                ++this._writeDrainMetrics.singleChunkWriteCount;
                            } else {
                                ++this._writeDrainMetrics.mergedWriteCount;
                                this._writeDrainMetrics.mergedWriteBytes += size;
                                this._writeDrainMetrics.mergedGroupChunkCount += chunks.length;
                                if (chunks.length > this._writeDrainMetrics.maxMergedGroupChunkCount) {
                                    this._writeDrainMetrics.maxMergedGroupChunkCount = chunks.length;
                                }
                            }
                            ++this._writeDrainMetrics.flushFinalGroupCount;
                            fusedFinalClose = true;
                        } catch (error) {
                            if (reservation.writer.handleReleased) {
                                reservation.released = true;
                                if (this._firstLegacySyncWriter === reservation) {
                                    this._firstLegacySyncWriter = null;
                                }
                            } else {
                                reservation.releaseError = error instanceof Error ? error : new Error(String(error));
                            }
                            throw error;
                        } finally {
                            closeWritableMs = safePerformance.now() - tCloseWritableStart;
                        }
                    }
                }
                if (!fusedFinalClose) {
                    const tFlushPendingWritesStart = safePerformance.now();
                    await this._flushPendingWrites();
                    flushPendingWritesMs = safePerformance.now() - tFlushPendingWritesStart;
                    const tAwaitQueuedWritesStart = safePerformance.now();
                    await this._awaitQueuedWrites();
                    awaitQueuedWritesMs = safePerformance.now() - tAwaitQueuedWritesStart;
                    const tCloseWritableStart = safePerformance.now();
                    await this._closeWritable();
                    closeWritableMs = safePerformance.now() - tCloseWritableStart;
                }
                this._disposeImportIoWorker();
                /** @type {File|null} */
                let persistedFile = null;
                let persistedLengthAfterClose = -1;
                const logicalLengthAfterClose = this._length;
                if (usedFirstLegacySyncWriter) {
                    // `_finishFirstLegacySyncWriter` already verified `access.getSize() === writer.position`
                    // under the exclusive SyncAccessHandle before flushing and closing.
                    persistedLengthAfterClose = logicalLengthAfterClose;
                } else if (this._fileHandle !== null) {
                    try {
                        const file = await this._fileHandle.getFile();
                        persistedLengthAfterClose = file.size;
                        persistedFile = file;
                    } catch (_) {
                        // The normal reader can retry opening the snapshot.
                    }
                }
                this._lastEndImportSessionMetrics = {
                    flushPendingWritesMs,
                    awaitQueuedWritesMs,
                    closeWritableMs,
                    totalMs: safePerformance.now() - tStart,
                    persistedLengthAfterClose,
                    logicalLengthAfterClose,
                    ...this._writeDrainMetrics,
                };
                this._clearImportReadOverlay();
                this._invalidateReadState();
                // Reuse finalized physical snapshots across all legacy segments
                // so cold first lookups can use parallel File.slice reads without
                // opening read-only OPFS sync handles.
                const states = this._segmentStates;
                let expectedOffset = this._logicalBase;
                let segmentsContiguous = this._committedRoot === null && states.length > 0;
                for (let i = 0; i < states.length && segmentsContiguous; ++i) {
                    const seg = states[i];
                    if (seg.startOffset !== expectedOffset || seg.fileLength <= 0) {
                        segmentsContiguous = false;
                        break;
                    }
                    expectedOffset += seg.fileLength;
                }
                if (
                    segmentsContiguous &&
                    expectedOffset === logicalLengthAfterClose &&
                    persistedLengthAfterClose === logicalLengthAfterClose &&
                    !this._stagedPostImportOverflowed &&
                    this._stagedPostImportChunks.length > 0 &&
                    this._stagedPostImportBytes <= this._maxPostImportContentCacheBytes
                ) {
                    this._postImportReadChunks = this._stagedPostImportChunks;
                    this._postImportReadOffsets = this._stagedPostImportOffsets;
                    this._postImportReadBytes = this._stagedPostImportBytes;
                    this._postImportReadLimit = logicalLengthAfterClose;
                }
                this._clearStagedPostImportCache();
                if (segmentsContiguous && expectedOffset === logicalLengthAfterClose) {
                    if (
                        states.length === 1 &&
                        states[0].fileHandle === this._fileHandle &&
                        states[0].fileLength === persistedLengthAfterClose &&
                        typeof File !== 'undefined' && persistedFile instanceof File
                    ) {
                        states[0].readFile = persistedFile;
                        this._loadedForRead = true;
                    } else if (states.every((seg) => seg.fileHandle !== null)) {
                        const expectedGeneration = this._readStateGeneration;
                        const capturedStates = [...states];
                        const capturedHandles = capturedStates.map((seg) => seg.fileHandle);
                        const capturedLengths = capturedStates.map((seg) => seg.fileLength);
                        const prewarmPromise = Promise.all(capturedHandles.map((handle) => handle.getFile())).then((files) => {
                            if (
                                this._readStateGeneration !== expectedGeneration ||
                                this._committedRoot !== null ||
                                this._importSessionActive ||
                                this._segmentStates !== states ||
                                typeof File === 'undefined'
                            ) {
                                return;
                            }
                            for (let i = 0; i < capturedStates.length; ++i) {
                                const file = files[i];
                                if (
                                    !(file instanceof File) ||
                                    capturedStates[i].fileHandle !== capturedHandles[i] ||
                                    file.size !== capturedLengths[i]
                                ) {
                                    return;
                                }
                            }
                            for (let i = 0; i < capturedStates.length; ++i) {
                                capturedStates[i].readFile = files[i];
                            }
                            this._loadedForRead = true;
                        }).catch(() => {})
                            .finally(() => {
                                if (this._prewarmFilesPromise === prewarmPromise) {
                                    this._prewarmFilesPromise = null;
                                }
                            });
                        this._prewarmFilesPromise = prewarmPromise;
                    }
                }
            } finally {
                this._clearStagedPostImportCache();
                this._flushThresholdBytes = this._computeWriteFlushThresholdBytes();
            }
        });
    }

    /**
     * Drains queued import-session writes without ending the import session.
     * @returns {Promise<void>}
     */
    async flushImportWrites() {
        await this._runMutationExclusive(async () => {
            await this._flushPendingWrites();
            await this._awaitQueuedWrites();
        });
    }

    /**
     * Starts writing the current import buffer without waiting for the OPFS
     * write to finish. Finalization remains the durability boundary.
     * @returns {Promise<void>}
     */
    async queuePendingImportWrites() {
        await this._runMutationExclusive(async () => {
            if (!this._importSessionActive || !this._queueImportWritesEnabled) { return; }
            await this._flushPendingWrites();
        });
    }

    /**
     * @returns {{flushPendingWritesMs: number, awaitQueuedWritesMs: number, closeWritableMs: number, totalMs: number, persistedLengthAfterClose: number, logicalLengthAfterClose: number, drainCycleCount: number, writeCallCount: number, singleChunkWriteCount: number, mergedWriteCount: number, totalWriteBytes: number, mergedWriteBytes: number, maxWriteBytes: number, mergedGroupChunkCount: number, maxMergedGroupChunkCount: number, flushDueToBytesCount: number, flushDueToChunkCount: number, flushFinalGroupCount: number, writeCoalesceTargetBytes: number, writeCoalesceMaxChunks: number, writeFlushThresholdBytes: number}|null}
     */
    getLastEndImportSessionMetrics() {
        return this._lastEndImportSessionMetrics;
    }

    /**
     * @param {'baseline'|'raw-bytes'} mode
     */
    setImportStorageMode(mode) {
        this._importStorageMode = mode === 'raw-bytes' ? 'raw-bytes' : 'baseline';
        this._writeCoalesceTargetBytes = this._computeWriteCoalesceTargetBytes();
        this._writeCoalesceMaxChunks = this._computeWriteCoalesceMaxChunks();
        this._flushThresholdBytes = this._computeWriteFlushThresholdBytes();
        this._writeDrainMetrics = this._createEmptyWriteDrainMetrics();
    }

    /**
     * @param {number|null} value
     */
    setExpectedImportBytes(value) {
        this._expectedImportBytes = (typeof value === 'number' && Number.isFinite(value) && value > 0) ?
            Math.max(1, Math.trunc(value)) :
            null;
        this._writeCoalesceTargetBytes = this._computeWriteCoalesceTargetBytes();
        this._flushThresholdBytes = this._computeWriteFlushThresholdBytes();
        this._writeDrainMetrics = this._createEmptyWriteDrainMetrics();
    }

    /**
     * @param {number|null} value
     */
    setWriteCoalesceMaxChunksOverride(value) {
        this._writeCoalesceMaxChunksOverride = (typeof value === 'number' && Number.isFinite(value) && value > 0) ?
            Math.max(1, Math.trunc(value)) :
            null;
        this._writeCoalesceMaxChunks = this._computeWriteCoalesceMaxChunks();
        this._writeDrainMetrics = this._createEmptyWriteDrainMetrics();
    }

    /**
     * Sets an import-session-only flush threshold. The normal threshold is
     * restored when the session ends and recalculated when the next begins.
     * @param {boolean} value
     */
    setSparseImportFlushEnabled(value) {
        if (!this._importSessionActive) { return; }
        this._flushThresholdBytes = value === true ?
            Math.min(this._computeWriteFlushThresholdBytes(), SPARSE_IMPORT_WRITE_FLUSH_THRESHOLD_BYTES) :
            this._computeWriteFlushThresholdBytes();
        this._writeDrainMetrics.writeFlushThresholdBytes = this._flushThresholdBytes;
    }

    /**
     * @param {boolean} value
     */
    setQueueImportWritesEnabled(value) {
        this._queueImportWritesEnabled = value;
    }

    /**
     * @param {boolean} value
     */
    setExactSliceCacheEnabled(value) {
        this._exactSliceCacheEnabled = value;
        if (!value) {
            this._lastSliceCacheKey = '';
            this._lastSliceCacheValue = null;
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async resetForPurge() {
        await this._runMutationExclusive(async () => {
            await this._abandonImportWritesForRollback();
            if (this._hasStorageDirectoryApi()) {
                const root = await navigator.storage.getDirectory();
                for (const name of [ARENA_DIRECTORY, 'manabitan-online-content-v1']) {
                    try { await root.removeEntry(name, {recursive: true}); } catch (error) {
                        if (!(error instanceof Error) || error.name !== 'NotFoundError') { throw error; }
                    }
                }
            }
            this._committedRoot = null;
            this._logicalBase = 0;
            this._arenaCheckpoint = null;
            this._arenaDirectory = null;
            this._arenaSealed = false;
            this._publishedArenas.clear();
            this._disposeImportIoWorker();
        });
        await this.reset();
    }

    /**
     * @param {{purgeImmutable?: boolean}} [options]
     * @returns {Promise<void>}
     */
    async reset({purgeImmutable = false} = {}) {
        if (purgeImmutable) {
            await this.resetForPurge();
            return;
        }
        if (this._committedRoot !== null) { throw new Error('Immutable content reset requires SQL-owned file reclamation'); }
        await this._runMutationExclusive(async () => {
            await this._abandonImportWritesForRollback();
            if (!this._hasStorageDirectoryApi()) {
                this._chunks = [];
                this._chunkOffsets = [];
                this._length = 0;
                this._pendingWriteBytes = 0;
                this._pendingWriteChunks = [];
                this._queuedWritePromise = null;
                this._queuedWriteChunks = [];
                this._queuedWriteBytes = 0;
                this._inFlightWriteBytes = 0;
                this._importSessionActive = false;
                this._clearImportReadOverlay();
                this._lastEndImportSessionMetrics = null;
                this._writeDrainMetrics = this._createEmptyWriteDrainMetrics();
                this._invalidateReadState();
                return;
            }
            const root = await this._getStorageDirectory();
            /** @type {Error[]} */
            const resetErrors = [];
            const states = await this._loadSegmentStates(root, true);
            let retainPrefix = false;
            // Remove only a suffix. Once unlink falls back to truncation, keep
            // every earlier segment so success, failure and interruption all
            // leave a contiguous inventory which a fresh worker can reopen.
            for (let index = states.length - 1; index >= 0; --index) {
                const state = states[index];
                /** @type {Error[]} */
                const errors = [];
                if (!retainPrefix) {
                    try {
                        await root.removeEntry(state.fileName);
                        continue;
                    } catch (removeError) {
                        errors.push(removeError instanceof Error ? removeError : new Error(String(removeError)));
                        retainPrefix = true;
                    }
                }
                try {
                    const writable = await state.fileHandle.createWritable({keepExistingData: true});
                    try {
                        await writable.truncate(0);
                    } finally {
                        await writable.close();
                    }
                    if ((await state.fileHandle.getFile()).size > 0) {
                        throw new Error(`Failed to truncate term-content reset segment ${state.fileName}`);
                    }
                } catch (truncateError) {
                    errors.push(truncateError instanceof Error ? truncateError : new Error(String(truncateError)));
                    resetErrors.push(new AggregateError(errors, `Failed to reset term-content segment ${state.fileName}`));
                    break;
                }
            }
            if (resetErrors.length > 0) {
                this._invalidateReadState();
                throw new AggregateError(resetErrors, 'Failed to reset term-content storage');
            }
            const fileHandle = await root.getFileHandle(FILE_NAME, {create: true});
            const writable = await fileHandle.createWritable();
            try {
                await writable.truncate(0);
                await writable.close();
            } catch (error) {
                try { await writable.abort(error); } catch { /* Preserve original error. */ }
                throw error;
            }
            this._segmentStates = [this._createSegmentState(0, FILE_NAME, fileHandle, 0, 0)];
            this._syncActiveSegmentState();
            this._chunks = [];
            this._chunkOffsets = [];
            this._length = 0;
            this._invalidateReadState();
            this._pendingWriteBytes = 0;
            this._pendingWriteChunks = [];
            this._queuedWritePromise = null;
            this._queuedWriteChunks = [];
            this._queuedWriteBytes = 0;
            this._inFlightWriteBytes = 0;
            this._importSessionActive = false;
            this._clearImportReadOverlay();
            this._lastEndImportSessionMetrics = null;
            this._writeDrainMetrics = this._createEmptyWriteDrainMetrics();
        });
    }

    /**
     * @param {Uint8Array[]} chunks
     * @returns {Promise<Array<{offset: number, length: number}>>}
     */
    async appendBatch(chunks) {
        return await this._runMutationExclusive(async () => {
            if (chunks.length === 0) { return []; }
            /** @type {Array<{offset: number, length: number}>} */
            const spans = [];
            /** @type {number[]} */
            const offsets = [];
            /** @type {number[]} */
            const lengths = [];
            this._appendBatchInternal(chunks, offsets, lengths);
            for (let i = 0, ii = offsets.length; i < ii; ++i) {
                spans.push({offset: offsets[i], length: lengths[i]});
            }
            await this._finalizeAppendBatch(chunks);
            return spans;
        });
    }

    /**
     * @param {Blob} blob
     * @returns {Promise<{offset: number, length: number}>}
     */
    async appendBlob(blob) {
        return await this._runMutationExclusive(async () => {
            const length = blob.size;
            const offset = this._getBufferedLength();
            addSafeByteLength(offset, length);
            if (length <= 0) {
                return {offset, length: 0};
            }
            if (this._fileHandle === null) {
                const bytes = new Uint8Array(await blob.arrayBuffer());
                /** @type {number[]} */
                const offsets = [];
                /** @type {number[]} */
                const lengths = [];
                this._appendBatchInternal([bytes], offsets, lengths);
                await this._finalizeAppendBatch([bytes]);
                return {offset: offsets[0] ?? offset, length: lengths[0] ?? bytes.byteLength};
            }
            if (!this._importSessionActive) {
                this._invalidateReadState();
            }
            if (this._pendingWriteBytes > 0 || this._pendingWriteChunks.length > 0) {
                await this._flushPendingWrites();
            }
            if (this._queuedWritePromise !== null) {
                await this._awaitQueuedWrites();
            }
            await this._writeBlobToActiveSegments(blob);
            if (!this._importSessionActive) {
                await this._closeWritable();
            }
            return {offset, length};
        });
    }

    /**
     * @param {Uint8Array[]} chunks
     * @param {number[]} offsets
     * @param {number[]} lengths
     * @returns {Promise<void>}
     */
    async appendBatchToArrays(chunks, offsets, lengths) {
        await this._runMutationExclusive(async () => {
            if (chunks.length === 0) { return; }
            this._appendBatchInternal(chunks, offsets, lengths);
            await this._finalizeAppendBatch(chunks);
        });
    }

    /**
     * Appends primary chunks and references derived from their final logical
     * offsets as one exclusive mutation. Import-session rollback remains the
     * durability boundary if the underlying OPFS write later fails.
     * @param {Uint8Array[]} primaryChunks
     * @param {(offsets: number[], lengths: number[]) => Uint8Array[]} createDerivedChunks
     * @param {{omitOverlay?: boolean, transferOwnedChunks?: boolean}} [options]
     * @returns {Promise<{primaryOffsets: number[], primaryLengths: number[], derivedOffsets: number[], derivedLengths: number[]}>}
     */
    async appendBatchWithDerivedChunks(primaryChunks, createDerivedChunks, options) {
        return await this._runMutationExclusive(async () => {
            if (primaryChunks.length === 0) {
                return {primaryOffsets: [], primaryLengths: [], derivedOffsets: [], derivedLengths: []};
            }
            const startOffset = this._getBufferedLength();
            /** @type {number[]} */
            const primaryOffsets = new Array(primaryChunks.length);
            /** @type {number[]} */
            const primaryLengths = new Array(primaryChunks.length);
            let nextOffset = startOffset;
            for (let i = 0; i < primaryChunks.length; ++i) {
                primaryOffsets[i] = nextOffset;
                primaryLengths[i] = primaryChunks[i].byteLength;
                nextOffset = addSafeByteLength(nextOffset, primaryLengths[i]);
            }
            const derivedChunks = createDerivedChunks(primaryOffsets, primaryLengths);
            if (!Array.isArray(derivedChunks)) {
                throw new TypeError('Derived term-content chunks must be an array');
            }
            const allChunks = [...primaryChunks, ...derivedChunks];
            /** @type {number[]} */
            const allOffsets = [];
            /** @type {number[]} */
            const allLengths = [];
            this._appendBatchInternal(allChunks, allOffsets, allLengths, options?.omitOverlay === true, options?.transferOwnedChunks === true);
            await this._finalizeAppendBatch(allChunks);
            return {
                primaryOffsets: allOffsets.slice(0, primaryChunks.length),
                primaryLengths: allLengths.slice(0, primaryChunks.length),
                derivedOffsets: allOffsets.slice(primaryChunks.length),
                derivedLengths: allLengths.slice(primaryChunks.length),
            };
        });
    }

    /**
     * Reserves a fixed-size derived prefix while primary chunks are still being
     * produced. The exclusive mutation remains held until completion, so the
     * published offsets cannot be invalidated by another append.
     * @param {Promise<Uint8Array[]>} primaryChunksPromise
     * @param {number[]|Uint32Array} derivedChunkLengths
     * @param {(primaryOffsets: number[], primaryLengths: number[]) => Uint8Array[]} createDerivedChunks
     * @returns {{reserved: Promise<{derivedOffsets: number[], derivedLengths: number[]}>, completion: Promise<{primaryOffsets: number[], primaryLengths: number[], derivedOffsets: number[], derivedLengths: number[]}>}}
     * @throws {TypeError|RangeError} If the reservation lengths are invalid.
     */
    beginAppendBatchWithDerivedPrefix(primaryChunksPromise, derivedChunkLengths, createDerivedChunks) {
        if (
            !(derivedChunkLengths instanceof Uint32Array) &&
            !Array.isArray(derivedChunkLengths)
        ) {
            throw new TypeError('Reserved term-content chunk lengths must be an array');
        }
        const normalizedDerivedLengths = Array.from(derivedChunkLengths, (length) => {
            if (!Number.isSafeInteger(length) || length < 0) {
                throw new RangeError('Reserved term-content chunk length is invalid');
            }
            return length;
        });
        const primaryPromise = Promise.resolve(primaryChunksPromise);
        void primaryPromise.catch(() => {});
        /** @type {(value: {derivedOffsets: number[], derivedLengths: number[]}) => void} */
        let resolveReserved = () => {};
        /** @type {(reason?: unknown) => void} */
        let rejectReserved = () => {};
        let reservationSettled = false;
        /** @type {Promise<{derivedOffsets: number[], derivedLengths: number[]}>} */
        const reserved = new Promise((resolve, reject) => {
            resolveReserved = resolve;
            rejectReserved = reject;
        });
        void reserved.catch(() => {});
        const completion = this._runMutationExclusive(async () => {
            try {
                const startOffset = this._getBufferedLength();
                /** @type {number[]} */
                const derivedOffsets = new Array(normalizedDerivedLengths.length);
                let primaryStartOffset = startOffset;
                for (let i = 0; i < normalizedDerivedLengths.length; ++i) {
                    derivedOffsets[i] = primaryStartOffset;
                    primaryStartOffset = addSafeByteLength(primaryStartOffset, normalizedDerivedLengths[i]);
                }
                reservationSettled = true;
                resolveReserved({
                    derivedOffsets: [...derivedOffsets],
                    derivedLengths: [...normalizedDerivedLengths],
                });

                const primaryChunks = await primaryPromise;
                if (!Array.isArray(primaryChunks) || primaryChunks.some((chunk) => !(chunk instanceof Uint8Array))) {
                    throw new TypeError('Primary term-content chunks must be Uint8Arrays');
                }
                /** @type {number[]} */
                const primaryOffsets = new Array(primaryChunks.length);
                /** @type {number[]} */
                const primaryLengths = new Array(primaryChunks.length);
                let nextOffset = primaryStartOffset;
                for (let i = 0; i < primaryChunks.length; ++i) {
                    primaryOffsets[i] = nextOffset;
                    primaryLengths[i] = primaryChunks[i].byteLength;
                    nextOffset = addSafeByteLength(nextOffset, primaryLengths[i]);
                }
                const derivedChunks = createDerivedChunks(primaryOffsets, primaryLengths);
                if (
                    !Array.isArray(derivedChunks) ||
                    derivedChunks.length !== normalizedDerivedLengths.length ||
                    derivedChunks.some((chunk, index) => (
                        !(chunk instanceof Uint8Array) ||
                        chunk.byteLength !== normalizedDerivedLengths[index]
                    ))
                ) {
                    throw new TypeError('Derived term-content chunks do not match their reservation');
                }
                const chunks = [...derivedChunks, ...primaryChunks];
                /** @type {number[]} */
                const offsets = [];
                /** @type {number[]} */
                const lengths = [];
                this._appendBatchInternal(chunks, offsets, lengths);
                await this._finalizeAppendBatch(chunks);
                return {primaryOffsets, primaryLengths, derivedOffsets, derivedLengths: normalizedDerivedLengths};
            } catch (error) {
                if (!reservationSettled) {
                    reservationSettled = true;
                    rejectReserved(error);
                }
                throw error;
            }
        });
        void completion.catch(() => {});
        return {reserved, completion};
    }

    /**
     * @param {Uint8Array[]} chunks
     * @param {number[]} offsets
     * @param {number[]} lengths
     * @param {boolean} [omitOverlay=false]
     * @param {boolean} [transferOwned=false]
     * @returns {void}
     */
    _appendBatchInternal(chunks, offsets, lengths, omitOverlay = false, transferOwned = false) {
        const startOffset = this._getBufferedLength();
        let totalBytes = 0;
        for (const chunk of chunks) {
            totalBytes = addSafeByteLength(totalBytes, chunk.byteLength);
        }
        // Validate the complete reservation before mutating output arrays,
        // in-memory chunks, import overlays, or the logical length.
        addSafeByteLength(startOffset, totalBytes);

        let nextOffset = startOffset;
        offsets.length = 0;
        lengths.length = 0;
        for (const chunk of chunks) {
            const length = chunk.byteLength;
            offsets.push(nextOffset);
            lengths.push(length);
            if (length > 0) {
                if (this._fileHandle === null) {
                    this._chunkOffsets.push(nextOffset);
                    this._chunks.push(chunk);
                } else if (this._importSessionActive) {
                    if (omitOverlay) {
                        if (
                            transferOwned &&
                            chunk.buffer instanceof ArrayBuffer &&
                            Reflect.get(chunk.buffer, 'resizable') !== true &&
                            chunk.byteOffset === 0 &&
                            chunk.byteLength === chunk.buffer.byteLength
                        ) {
                            this._transferOwnedWriteChunks.add(chunk);
                        }
                    } else {
                        this._importReadOverlayOffsets.push(nextOffset);
                        this._importReadOverlayChunks.push(chunk);
                        this._importReadOverlayBytes += length;
                    }
                }
                nextOffset += length;
            }
        }
        this._length = nextOffset;
    }

    /**
     * Returns the logical append cursor derived from persisted bytes plus buffered writes.
     * This is more robust than trusting `_length` alone when OPFS write buffering is active.
     * @returns {number}
     * @throws {Error} If an earlier storage write failed.
     */
    _getBufferedLength() {
        if (this._committedRoot !== null && (this._arenaCheckpoint === null || this._arenaSealed)) {
            throw new Error('Immutable content appends require an unsealed import arena');
        }
        // Every append reserves its cursor here. Do not admit more work after
        // a background write has failed, even when its promise has settled.
        if (this._queuedWriteError !== null) { throw this._queuedWriteError; }
        if (this._fileHandle === null) {
            return this._length;
        }
        let total = this._computeSegmentedLength();
        total = addSafeByteLength(total, this._pendingWriteBytes);
        total = addSafeByteLength(total, this._inFlightWriteBytes);
        total = addSafeByteLength(total, this._queuedWriteBytes);
        return total;
    }

    /**
     * @param {Uint8Array[]} chunks
     * @returns {Promise<void>}
     */
    async _finalizeAppendBatch(chunks) {
        if (this._fileHandle !== null) {
            let totalBytes = 0;
            for (const chunk of chunks) {
                totalBytes += chunk.byteLength;
            }
            if (totalBytes > 0) {
                if (!this._importSessionActive) {
                    this._invalidateReadState();
                }
                for (const chunk of chunks) {
                    if (chunk.byteLength <= 0) { continue; }
                    this._pendingWriteBytes += chunk.byteLength;
                    this._pendingWriteChunks.push(chunk);
                }
                const effectiveFlushThresholdBytes = (
                    this._importStorageMode === 'raw-bytes' &&
                    this._expectedImportBytes === null &&
                    this._firstLegacySyncWriter?.writer instanceof WorkerImportIndexWriter
                ) ?
                    Math.min(this._flushThresholdBytes, WORKER_RAW_BYTES_WRITE_FLUSH_THRESHOLD_BYTES) :
                    this._flushThresholdBytes;
                if (
                    this._importSessionActive &&
                    (
                        !this._queueImportWritesEnabled ||
                        (!this._importWriteStarted && this._pendingWriteBytes >= EAGER_IMPORT_WRITE_START_BYTES) ||
                        this._pendingWriteBytes >= effectiveFlushThresholdBytes ||
                        this._pendingWriteChunks.length >= this._writeCoalesceMaxChunks
                    )
                ) {
                    await this._flushPendingWrites();
                } else if (this._pendingWriteBytes >= this._flushThresholdBytes) {
                    await this._flushPendingWrites();
                    await this._awaitQueuedWrites();
                    await this._closeWritable();
                }
            }
        }
    }

    /**
     * @returns {boolean}
     */
    isLoadedForRead() {
        return this._loadedForRead;
    }

    /**
     * @returns {Promise<void>}
     */
    async ensureLoadedForRead() {
        if (this._loadedForRead) { return; }
        await this._runMutationExclusive(() => this._ensureLoadedForRead());
    }

    /**
     * @returns {Promise<void>}
     */
    async _ensureLoadedForRead() {
        if (this._committedRoot !== null && this._arenaCheckpoint === null) {
            this._loadedForRead = true;
            return;
        }
        while (!this._loadedForRead) {
            const generation = this._readStateGeneration;
            let operation = this._ensureLoadedForReadOperation;
            if (operation === null || operation.generation !== generation) {
                const promise = this._ensureLoadedForReadGeneration(generation);
                operation = {generation, promise};
                this._ensureLoadedForReadOperation = operation;
            }
            try {
                await operation.promise;
            } finally {
                if (this._ensureLoadedForReadOperation === operation) {
                    this._ensureLoadedForReadOperation = null;
                }
            }
            // A mutation can invalidate snapshots while an OPFS getFile call
            // is in flight. Loop onto the new generation instead of publishing
            // or consuming the stale snapshot.
            if (generation === this._readStateGeneration && !this._loadedForRead) {
                return;
            }
        }
    }

    /**
     * @param {number} generation
     * @returns {Promise<void>}
     */
    async _ensureLoadedForReadGeneration(generation) {
        await this._flushPendingWrites();
        await this._awaitQueuedWrites();
        await this._closeWritable();
        if (generation !== this._readStateGeneration) { return; }
        if (this._fileHandle === null && this._chunks.length === 0 && this._hasStorageDirectoryApi()) {
            await this._reloadSegmentHandlesIfAvailable();
        }
        if (generation !== this._readStateGeneration) { return; }
        if (this._loadedForRead) { return; }
        if (this._prewarmFilesPromise !== null) {
            await this._prewarmFilesPromise;
            if (generation !== this._readStateGeneration) { return; }
            if (this._loadedForRead) { return; }
        }
        if (this._fileHandle === null) {
            // Non-OPFS environments rely on in-memory chunks only.
            this._loadedForRead = true;
            return;
        }
        if (this._length <= 0) {
            this._loadedForRead = true;
            return;
        }
        try {
            const states = this._segmentStates;
            const files = await Promise.all(states.map((state) => state.fileHandle.getFile()));
            /** @type {Array<{state: {index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}, file: File, startOffset: number}>} */
            const snapshots = [];
            let startOffset = this._logicalBase;
            for (let i = 0; i < states.length; ++i) {
                const file = files[i];
                snapshots.push({state: states[i], file, startOffset});
                startOffset = addSafeByteLength(startOffset, file.size);
            }
            if (generation !== this._readStateGeneration || states !== this._segmentStates) { return; }
            this._assertReadableSegmentGrowth(snapshots.map(({state, file}) => ({
                index: state.index, fileName: state.fileName, fileLength: file.size,
            })));
            for (const {state, file, startOffset: snapshotStartOffset} of snapshots) {
                state.fileLength = file.size;
                state.startOffset = snapshotStartOffset;
                state.readFile = file;
            }
            this._length = startOffset;
            this._readPageCache.clear();
            this._loadedForRead = true;
        } catch (error) {
            if (generation !== this._readStateGeneration) { return; }
            if (!this._isNotReadableFileError(error)) {
                throw error;
            }
            const recovered = await this._recoverFromNotReadableFileError('ensure-loaded', error);
            // Recovery invalidates this generation itself. If its bounded
            // attempts fail, propagate the transient error instead of letting
            // the outer generation loop restart recovery while holding admission.
            if (!recovered) { throw error; }
            if (generation === this._readStateGeneration) {
                this._loadedForRead = recovered;
            }
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async _flushPendingWrites() {
        if (this._queuedWriteError !== null) { throw this._queuedWriteError; }
        if (this._pendingWriteBytes <= 0 || this._pendingWriteChunks.length === 0 || this._fileHandle === null) {
            return;
        }
        // The drain owns stream creation and segment rollover. Opening here
        // can race its awaited rollover and replace a stream with a stale copy.
        const chunks = this._pendingWriteChunks;
        this._pendingWriteBytes = 0;
        this._pendingWriteChunks = [];
        if (this._importSessionActive) {
            if (this._queueImportWritesEnabled) {
                this._queueWriteChunks(chunks);
                if (this._queuedWriteBytes + this._inFlightWriteBytes >= this._queuedWriteBudgetBytes) {
                    await this._awaitQueuedWrites();
                }
            } else {
                if (this._queuedWritePromise !== null) {
                    await this._awaitQueuedWrites();
                }
                await this._writePendingChunksCoalesced(chunks);
            }
            return;
        }
        if (this._queuedWritePromise !== null) {
            this._queueWriteChunks(chunks);
            return;
        }
        await this._writePendingChunksCoalesced(chunks);
    }

    /**
     * @param {Uint8Array[]} chunks
     * @returns {void}
     * @throws {Error} If an earlier storage write failed.
     */
    _queueWriteChunks(chunks) {
        if (chunks.length === 0) {
            return;
        }
        if (this._queuedWriteError !== null) {
            throw this._queuedWriteError;
        }
        this._importWriteStarted = true;
        for (const chunk of chunks) {
            this._queuedWriteChunks.push(chunk);
            this._queuedWriteBytes += chunk.byteLength;
        }
        if (this._queuedWritePromise !== null) {
            return;
        }
        this._queuedWritePromise = this._drainQueuedWrites();
        // The producer may return before writeback settles. Observe rejection
        // now; _awaitQueuedWrites still throws the retained original failure.
        void this._queuedWritePromise.catch(() => {});
    }

    /**
     * @returns {Promise<void>}
     */
    async _awaitQueuedWrites() {
        if (this._queuedWriteError !== null) {
            throw this._queuedWriteError;
        }
        const promise = this._queuedWritePromise;
        if (promise === null) {
            return;
        }
        await promise;
    }

    /**
     * @returns {Promise<void>}
     */
    async _drainQueuedWrites() {
        const detachGeneration = this._detachGeneration;
        try {
            ++this._writeDrainMetrics.drainCycleCount;
            while (this._detachGeneration === detachGeneration && this._queuedWriteChunks.length > 0) {
                const chunks = this._queuedWriteChunks;
                this._queuedWriteChunks = [];
                let inFlightBytes = 0;
                for (const chunk of chunks) {
                    inFlightBytes += chunk.byteLength;
                }
                this._queuedWriteBytes = Math.max(0, this._queuedWriteBytes - inFlightBytes);
                this._inFlightWriteBytes += inFlightBytes;
                try {
                    await this._writePendingChunksCoalesced(chunks, detachGeneration);
                } finally {
                    if (this._detachGeneration === detachGeneration) {
                        this._inFlightWriteBytes = Math.max(0, this._inFlightWriteBytes - inFlightBytes);
                    }
                }
            }
        } catch (error) {
            if (this._detachGeneration === detachGeneration) {
                this._queuedWriteError = error instanceof Error ? error : new Error(String(error));
                this._queuedWriteChunks = [];
                this._queuedWriteBytes = 0;
            }
            throw error;
        } finally {
            if (this._detachGeneration === detachGeneration) {
                this._queuedWritePromise = null;
            }
        }
    }

    /**
     * @param {Uint8Array[]} chunks
     * @param {number} [expectedDetachGeneration]
     * @returns {Promise<void>}
     */
    async _writePendingChunksCoalesced(chunks, expectedDetachGeneration = this._detachGeneration) {
        if (this._fileHandle === null || this._detachGeneration !== expectedDetachGeneration) { return; }
        /** @type {Uint8Array[]} */
        let group = [];
        let groupBytes = 0;
        const flushGroup = async (reason = 'final') => {
            if (group.length === 0 || this._detachGeneration !== expectedDetachGeneration) {
                group = [];
                groupBytes = 0;
                return;
            }
            if (reason === 'bytes') {
                ++this._writeDrainMetrics.flushDueToBytesCount;
            } else if (reason === 'chunks') {
                ++this._writeDrainMetrics.flushDueToChunkCount;
            } else {
                ++this._writeDrainMetrics.flushFinalGroupCount;
            }
            ++this._writeDrainMetrics.writeCallCount;
            this._writeDrainMetrics.totalWriteBytes += groupBytes;
            if (groupBytes > this._writeDrainMetrics.maxWriteBytes) {
                this._writeDrainMetrics.maxWriteBytes = groupBytes;
            }
            if (this._writeDrainMetrics.minWriteBytes === 0 || groupBytes < this._writeDrainMetrics.minWriteBytes) {
                this._writeDrainMetrics.minWriteBytes = groupBytes;
            }
            if (group.length === 1) {
                ++this._writeDrainMetrics.singleChunkWriteCount;
                await this._writeChunkToActiveSegment(group[0], expectedDetachGeneration);
                group = [];
                groupBytes = 0;
                return;
            }
            ++this._writeDrainMetrics.mergedWriteCount;
            this._writeDrainMetrics.mergedGroupChunkCount += group.length;
            if (group.length > this._writeDrainMetrics.maxMergedGroupChunkCount) {
                this._writeDrainMetrics.maxMergedGroupChunkCount = group.length;
            }
            if (
                this._writeDrainMetrics.minMergedGroupChunkCount === 0 ||
                group.length < this._writeDrainMetrics.minMergedGroupChunkCount
            ) {
                this._writeDrainMetrics.minMergedGroupChunkCount = group.length;
            }
            this._writeDrainMetrics.mergedWriteBytes += groupBytes;
            // Blob construction lets the browser assemble the write payload
            // without allocating and filling another large JavaScript buffer.
            await (this._firstLegacySyncWriter !== null ?
                this._writeGroupToFirstLegacySyncWriter(group, groupBytes, expectedDetachGeneration) :
                this._writeDataToActiveSegments(new Blob(group), false, expectedDetachGeneration));
            group = [];
            groupBytes = 0;
        };
        for (const chunk of chunks) {
            if (this._detachGeneration !== expectedDetachGeneration) { return; }
            if (chunk.byteLength <= 0) { continue; }
            const wouldOverflow = groupBytes > 0 && (groupBytes + chunk.byteLength) > this._writeCoalesceTargetBytes;
            if (wouldOverflow) {
                await flushGroup('bytes');
            }
            if (this._detachGeneration !== expectedDetachGeneration) { return; }
            group.push(chunk);
            groupBytes += chunk.byteLength;
            if (group.length >= this._writeCoalesceMaxChunks || groupBytes >= this._writeCoalesceTargetBytes) {
                await flushGroup(group.length >= this._writeCoalesceMaxChunks ? 'chunks' : 'bytes');
            }
        }
        await flushGroup();
    }

    /**
     * Writes a coalesced chunk group through the active sync writer, splitting
     * cleanly at MAX_FILE_SEGMENT_BYTES so multi-segment rollovers never fall
     * back to Blob + createWritable (.crswap copies).
     * @param {Uint8Array[]} group
     * @param {number} groupBytes
     * @param {number} expectedDetachGeneration
     * @returns {Promise<void>}
     */
    async _writeGroupToFirstLegacySyncWriter(group, groupBytes, expectedDetachGeneration) {
        let pendingGroup = group;
        let pendingBytes = groupBytes;
        while (pendingGroup.length > 0) {
            if (this._detachGeneration !== expectedDetachGeneration) { return; }
            const segment = this._getActiveSegmentState();
            if (segment === null || this._firstLegacySyncWriter === null) {
                await this._writeDataToActiveSegments(new Blob(pendingGroup), false, expectedDetachGeneration);
                return;
            }
            const remaining = MAX_FILE_SEGMENT_BYTES - segment.fileLength;
            if (remaining <= 0) {
                await this._rollActiveSegmentIfNeeded(1, expectedDetachGeneration);
                continue;
            }
            if (pendingBytes <= remaining) {
                if (!await this._tryWriteFirstLegacySyncChunks(pendingGroup, pendingBytes)) {
                    await this._writeDataToActiveSegments(new Blob(pendingGroup), false, expectedDetachGeneration);
                }
                return;
            }
            /** @type {Uint8Array[]} */
            const head = [];
            /** @type {Uint8Array[]} */
            const tail = [];
            let need = remaining;
            for (const chunk of pendingGroup) {
                if (chunk.byteLength <= 0) { continue; }
                if (need <= 0) {
                    tail.push(chunk);
                } else if (chunk.byteLength <= need) {
                    head.push(chunk);
                    need -= chunk.byteLength;
                } else {
                    head.push(chunk.subarray(0, need));
                    tail.push(chunk.subarray(need));
                    need = 0;
                }
            }
            if (!await this._tryWriteFirstLegacySyncChunks(head, remaining)) {
                await this._writeDataToActiveSegments(new Blob(pendingGroup), false, expectedDetachGeneration);
                return;
            }
            await this._rollActiveSegmentIfNeeded(1, expectedDetachGeneration);
            pendingGroup = tail;
            pendingBytes -= remaining;
        }
    }

    /** @returns {Promise<void>} */
    async _closeWritable() {
        if (this._firstLegacySyncWriter !== null) {
            try {
                await this._finishFirstLegacySyncWriter(false);
            } catch (error) {
                this._queuedWriteError ??= error instanceof Error ? error : new Error(String(error));
                throw this._queuedWriteError;
            }
        }
        if (this._writable === null) {
            return;
        }
        try {
            await this._writable.close();
        } catch (error) {
            if (!this._isClosingWritableStreamError(error)) {
                this._queuedWriteError ??= error instanceof Error ? error : new Error(String(error));
                throw this._queuedWriteError;
            }
        } finally {
            this._writable = null;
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
     * Best-effort abort/close for a detached or failed writable stream.
     * @param {FileSystemWritableFileStream} writable
     * @returns {Promise<void>}
     */
    async _abortWritableBestEffort(writable) {
        try {
            await writable.abort();
        } catch {
            try { await writable.close(); } catch { /* Best-effort release. */ }
        }
    }

    /**
     * @param {number} [expectedDetachGeneration]
     * @returns {Promise<void>}
     */
    async _reopenWritableAtActiveSegmentOffset(expectedDetachGeneration = this._detachGeneration) {
        if (this._detachGeneration !== expectedDetachGeneration) {
            throw new Error('Term-content store was detached before reopening writable stream');
        }
        const activeSegment = this._getActiveSegmentState();
        if (activeSegment === null) {
            this._writable = null;
            return;
        }
        const writable = await activeSegment.fileHandle.createWritable({keepExistingData: true});
        if (this._detachGeneration !== expectedDetachGeneration) {
            await this._abortWritableBestEffort(writable);
            throw new Error('Term-content store was detached while reopening writable stream');
        }
        try {
            await writable.seek(activeSegment.fileLength);
        } catch (error) {
            await this._abortWritableBestEffort(writable);
            throw error;
        }
        if (this._detachGeneration !== expectedDetachGeneration) {
            await this._abortWritableBestEffort(writable);
            throw new Error('Term-content store was detached while seeking writable stream');
        }
        this._writable = writable;
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @param {boolean} [preferExactFrame] Whether a validated compressed block will be cached above this reader.
     * @returns {Promise<Uint8Array|null>}
     */
    async readSlice(offset, length, preferExactFrame = false) {
        if (this._committedRoot !== null) { return null; }
        return await this._readSlice(offset, length, preferExactFrame);
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @param {boolean} [preferExactFrame] Whether a validated compressed block will be cached above this reader.
     * @returns {Promise<Uint8Array|null>}
     */
    async _readSlice(offset, length, preferExactFrame = false) {
        if (
            !Number.isSafeInteger(offset) || offset < 0 ||
            !Number.isSafeInteger(length) || length <= 0 ||
            !Number.isSafeInteger(offset + length)
        ) { return null; }
        let end = offset + length;
        if (end > this._length) {
            const reloaded = await this._reloadForPotentialExternalGrowth();
            end = offset + length;
            if (!reloaded || end > this._length) {
                return null;
            }
        }
        const generation = this._readStateGeneration;
        const cacheKey = `${offset}:${length}`;
        if (this._exactSliceCacheEnabled && this._lastSliceCacheKey === cacheKey && this._lastSliceCacheValue instanceof Uint8Array) {
            return this._lastSliceCacheValue;
        }
        /** @type {Uint8Array|null} */
        let result = this._readSliceFromImportOverlay(offset, length);
        if (result === null) {
            result = this._readSliceFromPostImportCache(offset, length, false);
        }
        if (result !== null) {
            this._lastReadErrorDetails = null;
        } else if (this._fileHandle === null) {
            if (this._chunks.length === 0 && this._hasStorageDirectoryApi()) {
                await this.ensureLoadedForRead();
            }
            if (this._chunks.length === 0) { return null; }
            result = this._readSliceFromMemory(offset, length);
        } else {
            // An import keeps old snapshots readable while new bytes live in
            // the overlay. A range spanning both needs a committed snapshot;
            // do not mistake the logical append length for the File's size.
            if (this._loadedForRead) {
                const tail = this._findSegmentStateForOffset(end - 1);
                if (tail === null || tail.readFile === null || end > tail.startOffset + tail.readFile.size) {
                    this._invalidateReadState();
                }
            }
            if (!this._loadedForRead && !this._hasActiveDirectReadForRange(offset, end)) {
                await this.ensureLoadedForRead();
            }
            try {
                result = await this._readSliceFromFile(offset, length, preferExactFrame);
            } catch (error) {
                const state = this._findSegmentStateForOffset(offset);
                this._lastReadErrorDetails = {
                    offset,
                    length,
                    end,
                    totalLength: this._length,
                    loadedForRead: this._loadedForRead,
                    segmentCount: this._segmentStates.length,
                    activeSegmentIndex: this._getActiveSegmentState()?.index ?? null,
                    matchedSegmentIndex: state?.index ?? null,
                    matchedSegmentStartOffset: state?.startOffset ?? null,
                    matchedSegmentFileLength: state?.fileLength ?? null,
                    matchedSegmentHasReadFile: state?.readFile instanceof File,
                    errorName: this._asErrorName(error),
                    errorText: this._asErrorText(error),
                };
                reportDiagnostics('term-content-opfs-read-error', this._lastReadErrorDetails);
                throw error;
            }
            if (result === null) {
                const state = this._findSegmentStateForOffset(offset);
                this._lastReadErrorDetails = {
                    offset,
                    length,
                    end,
                    totalLength: this._length,
                    loadedForRead: this._loadedForRead,
                    segmentCount: this._segmentStates.length,
                    activeSegmentIndex: this._getActiveSegmentState()?.index ?? null,
                    matchedSegmentIndex: state?.index ?? null,
                    matchedSegmentStartOffset: state?.startOffset ?? null,
                    matchedSegmentFileLength: state?.fileLength ?? null,
                    matchedSegmentHasReadFile: state?.readFile instanceof File,
                    reason: 'read-slice-null',
                };
                reportDiagnostics('term-content-opfs-read-null', this._lastReadErrorDetails);
            } else {
                this._lastReadErrorDetails = null;
            }
        }
        // Snapshot/page readers already fence their caches. The exact-slice
        // cache needs the same fence when an old read finishes after invalidation.
        if (generation === this._readStateGeneration && this._exactSliceCacheEnabled && result instanceof Uint8Array) {
            this._lastSliceCacheKey = cacheKey;
            this._lastSliceCacheValue = result;
        }
        return result;
    }

    /**
     * Reads a verification wave directly from the import overlay when
     * possible, avoiding one async operation per short block reference.
     * Requests which need file I/O retain the scalar reader's snapshot and
     * retry behavior, and all started reads settle before this method returns.
     * @param {Array<{offset: number, length: number}>} spans
     * @returns {Promise<Array<{status: 'ok', bytes: Uint8Array}|{status: 'unavailable'}|{status: 'error', error: unknown}>>}
     */
    /**
     * Zero-copy read of a span already held in the bounded post-import cache.
     * Callers must not transfer or mutate the returned view.
     * @param {number} offset
     * @param {number} length
     * @returns {Uint8Array|null}
     */
    tryReadDirectColdSpanNoCopy(offset, length) {
        if (
            this._importSessionActive ||
            this._committedRoot !== null ||
            this._importReadOverlayChunks.length > 0 ||
            length <= 0 ||
            length > 8 * 1024 * 1024
        ) {
            return null;
        }
        return this._readSliceFromPostImportCache(offset, length, false);
    }

    /**
     * Reads one cold legacy span straight from its File snapshot without
     * copying through the 64 KiB page cache. Returns null when unavailable,
     * cross-segment, or invalidated so callers fall back to `readSlice`.
     * @param {number} offset
     * @param {number} length
     * @returns {Promise<Uint8Array|null>|null}
     */
    _tryReadDirectColdSpanFromFile(offset, length) {
        if (
            this._importSessionActive ||
            this._committedRoot !== null ||
            this._importReadOverlayChunks.length > 0 ||
            length <= 0 ||
            length > 8 * 1024 * 1024
        ) {
            return null;
        }
        const postImportCached = this._readSliceFromPostImportCache(offset, length, true);
        if (postImportCached !== null) {
            return Promise.resolve(postImportCached);
        }
        if (typeof File === 'undefined') {
            return null;
        }
        const state = this._findSegmentStateForOffset(offset);
        if (state === null || !(state.readFile instanceof File)) { return null; }
        const file = state.readFile;
        const start = offset - state.startOffset;
        const end = start + length;
        if (start < 0 || end > state.fileLength || end > file.size) { return null; }
        const generation = this._readStateGeneration;
        return file.slice(start, end).arrayBuffer().then((buffer) => {
            if (generation !== this._readStateGeneration) { return null; }
            if (buffer.byteLength !== length) {
                throw new TermContentIntegrityError('Truncated term-content frame');
            }
            return new Uint8Array(buffer);
        });
    }

    /**
     * @param {Array<{offset: number, length: number}>} spans
     * @param {{preferExactFrame?: boolean, bypassPageCache?: boolean}} [options]
     * @returns {Promise<Array<{status: 'ok', bytes: Uint8Array}|{status: 'unavailable'}|{status: 'error', error: unknown}>>}
     */
    async readSlicesDetailed(spans, options = {}) {
        if (this._committedRoot !== null) { return spans.map(() => ({status: /** @type {const} */ ('unavailable')})); }
        const preferExactFrame = options.preferExactFrame === true;
        const bypassPageCache = options.bypassPageCache === true;
        const results = new Array(spans.length);
        const pending = [];
        for (let index = 0; index < spans.length; ++index) {
            const {offset, length} = spans[index];
            if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0) {
                results[index] = {status: 'unavailable'};
                continue;
            }
            const end = offset + length;
            if (!Number.isSafeInteger(end) || end > this._length) {
                pending.push({index, operation: this.readSlice(offset, length, preferExactFrame)});
                continue;
            }
            const overlay = this._readSliceFromImportOverlay(offset, length);
            if (overlay !== null) {
                results[index] = {status: 'ok', bytes: overlay};
                continue;
            }
            // Bypass callers may transfer complete frames to a decode worker.
            // Give them the same ownership as a direct File read.
            const postImportCached = this._readSliceFromPostImportCache(offset, length, bypassPageCache);
            if (postImportCached !== null) {
                results[index] = {status: 'ok', bytes: postImportCached};
                continue;
            }
            if (this._fileHandle === null && this._chunks.length > 0) {
                const bytes = this._readSliceFromMemory(offset, length);
                results[index] = bytes === null ? {status: 'unavailable'} : {status: 'ok', bytes};
                continue;
            }
            if (bypassPageCache) {
                const direct = this._tryReadDirectColdSpanFromFile(offset, length);
                if (direct !== null) {
                    pending.push({
                        index,
                        operation: direct.then((bytes) => (bytes !== null ? bytes : this.readSlice(offset, length, true))),
                    });
                    continue;
                }
            }
            pending.push({index, operation: this.readSlice(offset, length, preferExactFrame)});
        }
        const settled = await Promise.allSettled(pending.map(({operation}) => operation));
        for (let i = 0; i < pending.length; ++i) {
            const {index} = pending[i];
            const result = settled[i];
            if (result.status === 'rejected') {
                const error = /** @type {unknown} */ (result.reason);
                results[index] = {status: 'error', error};
            } else {
                results[index] = result.value === null ?
                    {status: 'unavailable'} :
                    {status: 'ok', bytes: result.value};
            }
        }
        return results;
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @returns {Uint8Array|null}
     */
    _readSliceFromImportOverlay(offset, length) {
        const chunks = this._importReadOverlayChunks;
        if (chunks.length === 0) { return null; }
        const offsets = this._importReadOverlayOffsets;
        let low = 0;
        let high = offsets.length - 1;
        while (low <= high) {
            const mid = (low + high) >>> 1;
            const start = offsets[mid];
            const end = start + chunks[mid].byteLength;
            if (offset < start) {
                high = mid - 1;
            } else if (offset >= end) {
                low = mid + 1;
            } else {
                low = mid;
                break;
            }
        }
        let chunkIndex = low;
        if (
            chunkIndex >= chunks.length ||
            offset < offsets[chunkIndex] ||
            offset >= offsets[chunkIndex] + chunks[chunkIndex].byteLength
        ) {
            return null;
        }
        const firstChunk = chunks[chunkIndex];
        const firstOffset = offset - offsets[chunkIndex];
        if (firstOffset + length <= firstChunk.byteLength) {
            return firstChunk.subarray(firstOffset, firstOffset + length);
        }
        const output = new Uint8Array(length);
        let outputOffset = 0;
        let cursor = offset;
        while (outputOffset < length && chunkIndex < chunks.length) {
            const chunk = chunks[chunkIndex];
            const chunkOffset = offsets[chunkIndex];
            if (cursor < chunkOffset) { return null; }
            const startInChunk = cursor - chunkOffset;
            const copyLength = Math.min(length - outputOffset, chunk.byteLength - startInChunk);
            if (copyLength <= 0) { return null; }
            output.set(chunk.subarray(startInChunk, startInChunk + copyLength), outputOffset);
            outputOffset += copyLength;
            cursor += copyLength;
            ++chunkIndex;
        }
        return outputOffset === length ? output : null;
    }

    /** */
    _clearImportReadOverlay() {
        this._importReadOverlayChunks = [];
        this._importReadOverlayOffsets = [];
        this._importReadOverlayBytes = 0;
    }

    /** */
    _clearStagedPostImportCache() {
        this._stagedPostImportChunks = [];
        this._stagedPostImportOffsets = [];
        this._stagedPostImportBytes = 0;
        this._stagedPostImportOverflowed = false;
    }

    /** */
    _markStagedPostImportOverflowed() {
        this._stagedPostImportChunks = [];
        this._stagedPostImportOffsets = [];
        this._stagedPostImportBytes = 0;
        this._stagedPostImportOverflowed = true;
    }

    /** */
    _clearPostImportReadCache() {
        this._postImportReadChunks = [];
        this._postImportReadOffsets = [];
        this._postImportReadBytes = 0;
        this._postImportReadLimit = 0;
    }

    /**
     * Records returned owned buffers in strict increasing offset order.
     * Any gap, overlap, size mismatch, or overflow disables retention for the session.
     * @param {number} writeStartOffset
     * @param {number} expectedSize
     * @param {Uint8Array[]} returnedChunks
     */
    _recordStagedPostImportChunks(writeStartOffset, expectedSize, returnedChunks) {
        if (this._stagedPostImportOverflowed) { return; }
        if (
            !Number.isSafeInteger(writeStartOffset) ||
            writeStartOffset < 0 ||
            !Number.isSafeInteger(expectedSize) ||
            expectedSize <= 0 ||
            this._stagedPostImportBytes + expectedSize > this._maxPostImportContentCacheBytes ||
            !Array.isArray(returnedChunks) ||
            returnedChunks.length === 0
        ) {
            this._markStagedPostImportOverflowed();
            return;
        }
        const existingCount = this._stagedPostImportChunks.length;
        if (existingCount > 0) {
            const lastEnd = this._stagedPostImportOffsets[existingCount - 1] + this._stagedPostImportChunks[existingCount - 1].byteLength;
            if (writeStartOffset !== lastEnd) {
                this._markStagedPostImportOverflowed();
                return;
            }
        }
        let summed = 0;
        for (const chunk of returnedChunks) {
            if (!(chunk instanceof Uint8Array)) {
                this._markStagedPostImportOverflowed();
                return;
            }
            summed += chunk.byteLength;
        }
        if (summed !== expectedSize) {
            this._markStagedPostImportOverflowed();
            return;
        }
        let relOffset = 0;
        for (const chunk of returnedChunks) {
            if (chunk.byteLength <= 0) { continue; }
            this._stagedPostImportOffsets.push(writeStartOffset + relOffset);
            this._stagedPostImportChunks.push(chunk);
            relOffset += chunk.byteLength;
        }
        this._stagedPostImportBytes += expectedSize;
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @param {boolean} [copyOwned=false]
     * @returns {Uint8Array|null}
     */
    _readSliceFromPostImportCache(offset, length, copyOwned = false) {
        if (
            this._importSessionActive ||
            this._committedRoot !== null ||
            this._postImportReadChunks.length === 0 ||
            !Number.isSafeInteger(offset) || offset < 0 ||
            !Number.isSafeInteger(length) || length <= 0 ||
            !Number.isSafeInteger(offset + length) ||
            offset + length > this._postImportReadLimit ||
            offset + length > this._length
        ) {
            return null;
        }
        const chunks = this._postImportReadChunks;
        const offsets = this._postImportReadOffsets;
        const firstStart = offsets[0];
        const lastIndex = chunks.length - 1;
        const lastEnd = offsets[lastIndex] + chunks[lastIndex].byteLength;
        if (offset < firstStart || offset + length > lastEnd) {
            return null;
        }
        let low = 0;
        let high = lastIndex;
        while (low <= high) {
            const mid = (low + high) >>> 1;
            const start = offsets[mid];
            const end = start + chunks[mid].byteLength;
            if (offset < start) {
                high = mid - 1;
            } else if (offset >= end) {
                low = mid + 1;
            } else {
                low = mid;
                break;
            }
        }
        let chunkIndex = low;
        if (
            chunkIndex >= chunks.length ||
            offset < offsets[chunkIndex] ||
            offset >= offsets[chunkIndex] + chunks[chunkIndex].byteLength
        ) {
            return null;
        }
        const firstChunk = chunks[chunkIndex];
        const firstOffset = offset - offsets[chunkIndex];
        if (firstOffset + length <= firstChunk.byteLength) {
            return copyOwned ?
                firstChunk.slice(firstOffset, firstOffset + length) :
                firstChunk.subarray(firstOffset, firstOffset + length);
        }
        const output = new Uint8Array(length);
        let outputOffset = 0;
        let cursor = offset;
        while (outputOffset < length && chunkIndex < chunks.length) {
            const chunk = chunks[chunkIndex];
            const chunkOffset = offsets[chunkIndex];
            if (cursor < chunkOffset) { return null; }
            const startInChunk = cursor - chunkOffset;
            const copyLength = Math.min(length - outputOffset, chunk.byteLength - startInChunk);
            if (copyLength <= 0) { return null; }
            output.set(chunk.subarray(startInChunk, startInChunk + copyLength), outputOffset);
            outputOffset += copyLength;
            cursor += copyLength;
            ++chunkIndex;
        }
        return outputOffset === length ? output : null;
    }

    /**
     * Reports whether `[offset, offset + length)` is already buffered in the
     * bounded post-import span cache.
     * @param {number} offset
     * @param {number} length
     * @returns {boolean}
     */
    hasPostImportReadCacheForSpan(offset, length) {
        if (
            this._importSessionActive ||
            this._committedRoot !== null ||
            this._importReadOverlayChunks.length > 0 ||
            this._postImportReadChunks.length === 0 ||
            !Number.isSafeInteger(offset) || offset < 0 ||
            !Number.isSafeInteger(length) || length <= 0 ||
            !Number.isSafeInteger(offset + length) ||
            offset + length > this._postImportReadLimit ||
            offset + length > this._length
        ) {
            return false;
        }
        const firstStart = this._postImportReadOffsets[0];
        const lastIndex = this._postImportReadChunks.length - 1;
        const lastEnd = this._postImportReadOffsets[lastIndex] + this._postImportReadChunks[lastIndex].byteLength;
        return offset >= firstStart && offset + length <= lastEnd;
    }

    /**
     * Gets page identities for compact references without starting reads.
     * @param {number[]} offsets
     * @param {number} length
     * @returns {number[]|null}
     */
    getColdReferencePageKeys(offsets, length) {
        if (this._committedRoot !== null || this._importSessionActive || !this._loadedForRead ||
        this._fileHandle === null || this._segmentStates.length !== 1 || this._importReadOverlayChunks.length > 0 ||
        typeof File === 'undefined' ||
        !Number.isSafeInteger(length) || length <= 0 || length > READ_PAGE_SIZE_BYTES) { return null; }
        const [state] = this._segmentStates;
        if (!(state.readFile instanceof File) || state.readFile.size !== state.fileLength) { return null; }
        const endOffset = state.startOffset + state.fileLength;
        if (!Number.isSafeInteger(endOffset) || endOffset < state.startOffset) { return null; }
        const pages = [];
        const seen = new Set();
        for (const offset of offsets) {
            const end = offset + length;
            if (!Number.isSafeInteger(offset) || offset < state.startOffset || !Number.isSafeInteger(end) || end > endOffset) { return null; }
            const first = Math.floor((offset - state.startOffset) / READ_PAGE_SIZE_BYTES);
            const last = Math.floor((end - 1 - state.startOffset) / READ_PAGE_SIZE_BYTES);
            if (first !== last) { return null; }
            if (!seen.has(first)) {
                const cacheKey = `${state.index}:${first}`;
                if (this._readPageCache.has(cacheKey) || this._readPageOperations.get(cacheKey)?.generation === this._readStateGeneration) {
                    return null;
                }
                seen.add(first);
                if (seen.size > 4) { return null; }
            }
            pages.push(first);
        }
        return seen.size >= 2 ? pages : null;
    }

    /**
     * @param {Iterable<{offset: number, length: number}>} spans
     * @returns {Promise<void>}
     */
    async warmSlices(spans) {
        if (this._committedRoot !== null) { return; }
        if (this._fileHandle === null) {
            return;
        }
        if (!this._loadedForRead) {
            await this.ensureLoadedForRead();
        }
        /** @type {Array<{state: {index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}, pageIndex: number}>} */
        const pages = [];
        const seen = new Set();
        const maxPages = Math.max(0, this._readPageCacheMaxPages >>> 3);
        for (const {offset, length} of spans) {
            if (pages.length >= maxPages) { break; }
            if (offset < 0 || length <= 0) { continue; }
            const end = Math.min(this._length, offset + length);
            for (let cursor = offset; cursor < end;) {
                if (pages.length >= maxPages) { break; }
                const state = this._findSegmentStateForOffset(cursor);
                if (state === null || state.readFile === null) { break; }
                const localOffset = cursor - state.startOffset;
                const pageIndex = Math.floor(localOffset / READ_PAGE_SIZE_BYTES);
                const cacheKey = `${state.index}:${pageIndex}`;
                if (!seen.has(cacheKey) && !this._readPageCache.has(cacheKey)) {
                    seen.add(cacheKey);
                    pages.push({state, pageIndex});
                }
                const nextPageOffset = Math.min(state.fileLength, (pageIndex + 1) * READ_PAGE_SIZE_BYTES);
                const nextCursor = state.startOffset + nextPageOffset;
                cursor = nextCursor > cursor ? nextCursor : end;
            }
        }
        const concurrency = 8;
        for (let i = 0; i < pages.length; i += concurrency) {
            const pending = pages.slice(i, i + concurrency).map(({state, pageIndex}) => this._getReadPage(state, pageIndex));
            try {
                await Promise.all(pending);
            } catch (error) {
                // Keep the lookup owned until every started read settles. A
                // required read can refresh a stale File snapshot through its
                // existing bounded recovery path; speculative reads must not
                // prevent that recovery or hide an unrelated peer failure.
                const results = await Promise.allSettled(pending);
                if (!this._isNotReadableFileError(error)) { throw error; }
                for (const result of results) {
                    if (result.status === 'rejected' && !this._isNotReadableFileError(result.reason)) {
                        throw result.reason;
                    }
                }
                return;
            }
        }
    }

    /**
     * Refreshes file snapshots once when another context may have appended data.
     * @returns {Promise<boolean>}
     */
    async _reloadForPotentialExternalGrowth() {
        if (this._fileHandle === null || !this._hasStorageDirectoryApi()) {
            return false;
        }
        return await this._runMutationExclusive(async () => {
            this._invalidateReadState();
            try {
                // Snapshot replacement must not discard an unclosed writer or
                // rewind the cursor to the last committed file length.
                await this._flushPendingWrites();
                await this._awaitQueuedWrites();
                await this._closeWritable();
                if (!await this._reloadSegmentHandlesIfAvailable()) { return false; }
                await this._ensureLoadedForRead();
                return true;
            } catch (error) {
                if (error instanceof TermContentIntegrityError) { throw error; }
                return false;
            }
        });
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @returns {Uint8Array|null}
     */
    _readSliceFromMemory(offset, length) {
        if (this._chunks.length === 0) { return null; }
        const end = offset + length;

        // Fast path for single chunk.
        if (this._chunks.length === 1) {
            const chunk = this._chunks[0];
            return chunk.subarray(offset, end);
        }

        const output = new Uint8Array(length);
        let remaining = length;
        let outputOffset = 0;
        let cursor = offset;
        let chunkIndex = this._findChunkIndex(cursor);
        while (remaining > 0 && chunkIndex < this._chunks.length) {
            const chunkOffset = this._chunkOffsets[chunkIndex];
            const chunk = this._chunks[chunkIndex];
            const chunkEnd = chunkOffset + chunk.byteLength;
            const startInChunk = Math.max(0, cursor - chunkOffset);
            const available = chunkEnd - (chunkOffset + startInChunk);
            const copyLength = Math.min(remaining, available);
            if (copyLength <= 0) {
                ++chunkIndex;
                continue;
            }
            output.set(chunk.subarray(startInChunk, startInChunk + copyLength), outputOffset);
            outputOffset += copyLength;
            cursor += copyLength;
            remaining -= copyLength;
            if (cursor >= chunkEnd) {
                ++chunkIndex;
            }
        }
        return remaining === 0 ? output : null;
    }

    /**
     * Opens a scoped read-only sync access session for a batch of lookup reads
     * when the runtime supports read-only OPFS sync handles. The caller must
     * invoke the returned release callback in a finally block; mutations also
     * deterministically close any open direct handles before writing.
     * @returns {Promise<(() => void)|null>}
     */
    async beginDirectReadSession() {
        const hasVerifiedSingleSegment = (
            this._segmentStates.length === 1 &&
            this._segmentStates[0].fileHandle === this._fileHandle &&
            this._segmentStates[0].fileLength > 0 &&
            this._segmentStates[0].startOffset + this._segmentStates[0].fileLength === this._length
        );
        if (
            this._isDirectReadBlocked() ||
            (!this._loadedForRead && !hasVerifiedSingleSegment) ||
            this._fileHandle === null ||
            this._segmentStates.length === 0 ||
            this._importReadOverlayChunks.length > 0
        ) {
            return null;
        }
        const firstState = this._segmentStates[0];
        if (typeof firstState.fileHandle.createSyncAccessHandle !== 'function') {
            return null;
        }
        const expectedGeneration = this._readStateGeneration;
        ++this._directReadSessionCount;
        let released = false;
        const release = () => {
            if (released) { return; }
            released = true;
            this._directReadSessionCount = Math.max(0, this._directReadSessionCount - 1);
            if (this._directReadSessionCount === 0) {
                this._closeDirectReadHandles();
            }
        };
        if (this._segmentStates.length === 1) {
            const access = await this._getOrOpenDirectReadHandle(firstState, expectedGeneration);
            if (access === null) {
                release();
                return null;
            }
        }
        return release;
    }

    /**
     * @param {number} offset
     * @param {number} end
     * @returns {boolean}
     */
    _hasActiveDirectReadForRange(offset, end) {
        if (this._directReadSessionCount <= 0 || this._directReadHandles.size === 0 || this._segmentStates.length !== 1) {
            return false;
        }
        const state = this._segmentStates[0];
        return (
            this._directReadHandles.has(state.index) &&
            offset >= state.startOffset &&
            end <= state.startOffset + state.fileLength
        );
    }

    /**
     * Closes any open read-only sync access handles used by scoped lookup waves.
     */
    _closeDirectReadHandles() {
        ++this._directReadGeneration;
        this._directReadOpenPromises.clear();
        if (this._directReadHandles.size === 0) { return; }
        const handles = [...this._directReadHandles.values()];
        this._directReadHandles.clear();
        for (const {access} of handles) {
            try { access.close(); } catch (_) { /* Ignore close errors on torn-down handles. */ }
        }
    }

    /**
     * Returns true while any mutation, committed root, import session, open
     * writer, or pending write buffer prohibits opening a read-only sync handle.
     * @returns {boolean}
     */
    _isDirectReadBlocked() {
        return (
            this._mutationActive ||
            this._committedRoot !== null ||
            this._importSessionActive ||
            this._writable !== null ||
            this._firstLegacySyncWriter !== null ||
            this._pendingWriteBytes !== 0 ||
            this._queuedWriteBytes !== 0 ||
            this._inFlightWriteBytes !== 0
        );
    }

    /**
     * @param {{index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}} state
     * @param {number} expectedGeneration
     * @returns {Promise<FileSystemSyncAccessHandle|null>}
     */
    async _getOrOpenDirectReadHandle(state, expectedGeneration) {
        if (
            this._isDirectReadBlocked() ||
            this._directReadSessionCount <= 0 ||
            expectedGeneration !== this._readStateGeneration ||
            typeof state.fileHandle.createSyncAccessHandle !== 'function'
        ) {
            return null;
        }
        const existing = this._directReadHandles.get(state.index);
        if (typeof existing !== 'undefined') {
            if (existing.state === state) { return existing.access; }
            this._directReadHandles.delete(state.index);
            try { existing.access.close(); } catch (_) { /* Ignore close errors on replaced handles. */ }
        }
        const pending = this._directReadOpenPromises.get(state.index);
        if (typeof pending !== 'undefined') {
            return await pending;
        }
        const openGeneration = this._directReadGeneration;
        const promise = (async () => {
            /** @type {FileSystemSyncAccessHandle|null} */
            let access = null;
            try {
                const readOnlyHandle = /** @type {{createSyncAccessHandle: (options: {mode: 'read-only'}) => Promise<FileSystemSyncAccessHandle>}} */ (state.fileHandle);
                access = await readOnlyHandle.createSyncAccessHandle({mode: 'read-only'});
                if (
                    access === null ||
                    typeof access.read !== 'function' ||
                    typeof access.getSize !== 'function' ||
                    typeof access.close !== 'function' ||
                    openGeneration !== this._directReadGeneration ||
                    expectedGeneration !== this._readStateGeneration ||
                    this._isDirectReadBlocked() ||
                    this._directReadSessionCount <= 0 ||
                    !this._segmentStates.includes(state) ||
                    access.getSize() !== state.fileLength
                ) {
                    try { access?.close(); } catch (_) { /* Ignore close errors on discarded handles. */ }
                    return null;
                }
                this._directReadHandles.set(state.index, {state, access});
                return access;
            } catch (_) {
                try { access?.close(); } catch { /* Fall back to File snapshot reads. */ }
                return null;
            }
        })();
        this._directReadOpenPromises.set(state.index, promise);
        try {
            return await promise;
        } finally {
            if (this._directReadOpenPromises.get(state.index) === promise) {
                this._directReadOpenPromises.delete(state.index);
            }
        }
    }

    /**
     * Synchronously reads a slice from an already-open scoped direct read handle.
     * Returns `null` when no active direct handle covers the requested span so
     * callers fall back cleanly to the async read path.
     * @param {number} offset
     * @param {number} length
     * @returns {Uint8Array|null}
     */
    tryReadSliceSync(offset, length) {
        if (
            this._directReadSessionCount <= 0 ||
            this._importSessionActive ||
            this._committedRoot !== null ||
            this._importReadOverlayChunks.length > 0 ||
            !Number.isSafeInteger(offset) || offset < 0 ||
            !Number.isSafeInteger(length) || length <= 0 ||
            (!this._loadedForRead && !this._hasActiveDirectReadForRange(offset, offset + length))
        ) {
            return null;
        }
        const state = this._findSegmentStateForOffset(offset);
        if (state === null) { return null; }
        const localOffset = offset - state.startOffset;
        if (localOffset < 0 || localOffset + length > state.fileLength) {
            return null;
        }
        const entry = this._directReadHandles.get(state.index);
        if (typeof entry === 'undefined' || entry.state !== state) {
            return null;
        }
        const output = new Uint8Array(length);
        try {
            const bytesRead = entry.access.read(output, {at: localOffset});
            if (bytesRead === length) {
                return output;
            }
        } catch (_) {
            // Drop broken handle and let the async reader recover.
        }
        if (this._directReadHandles.get(state.index) === entry) {
            this._directReadHandles.delete(state.index);
            try { entry.access.close(); } catch (_) { /* Ignore close errors. */ }
        }
        return null;
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @param {number} generation
     * @returns {Promise<Uint8Array|null>}
     */
    async _tryReadSliceFromDirectHandle(offset, length, generation) {
        if (
            this._directReadSessionCount <= 0 ||
            this._importSessionActive ||
            this._committedRoot !== null ||
            generation !== this._readStateGeneration
        ) {
            return null;
        }
        const state = this._findSegmentStateForOffset(offset);
        if (state === null) { return null; }
        const localOffset = offset - state.startOffset;
        if (localOffset < 0 || localOffset + length > state.fileLength) {
            return null;
        }
        let access = this._directReadHandles.get(state.index)?.state === state ?
            this._directReadHandles.get(state.index)?.access ?? null :
            null;
        if (access === null) {
            access = await this._getOrOpenDirectReadHandle(state, generation);
            if (access === null || generation !== this._readStateGeneration) {
                return null;
            }
        }
        try {
            const output = new Uint8Array(length);
            const bytesRead = access.read(output, {at: localOffset});
            if (bytesRead === length) {
                return output;
            }
        } catch (_) {
            // Fall back to the File snapshot path and discard this direct handle.
        }
        const current = this._directReadHandles.get(state.index);
        if (current?.access === access) {
            this._directReadHandles.delete(state.index);
        }
        try { access.close(); } catch (_) { /* Ignore close errors on failed direct read. */ }
        return null;
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @param {boolean} [preferExactFrame] Whether a validated compressed block will be cached above this reader.
     * @returns {Promise<Uint8Array|null>}
     */
    async _readSliceFromFile(offset, length, preferExactFrame = false) {
        if (this._segmentStates.length === 0) {
            return null;
        }
        if (this._directReadSessionCount > 0 && !this._importSessionActive) {
            const directGeneration = this._readStateGeneration;
            const directBytes = await this._tryReadSliceFromDirectHandle(offset, length, directGeneration);
            if (directBytes !== null && directGeneration === this._readStateGeneration) {
                return directBytes;
            }
            if (!this._loadedForRead) {
                await this.ensureLoadedForRead();
            }
        }
        for (let attempt = 0; attempt < 2; ++attempt) {
            const generation = this._readStateGeneration;
            try {
                const exactFrame = preferExactFrame ? this._tryReadColdFrameFromFile(offset, length) : null;
                const output = exactFrame === null ? new Uint8Array(length) : await exactFrame;
                let outputOffset = exactFrame === null ? 0 : length;
                let cursor = offset;
                let unavailable = false;
                while (outputOffset < length) {
                    const state = this._findSegmentStateForOffset(cursor);
                    if (state === null || state.readFile === null) {
                        unavailable = true;
                        break;
                    }
                    const localOffset = cursor - state.startOffset;
                    const copyLength = Math.min(length - outputOffset, state.fileLength - localOffset);
                    if (copyLength <= 0) {
                        unavailable = true;
                        break;
                    }
                    await this._copyFileRangeIntoOutput(state, localOffset, copyLength, output, outputOffset);
                    outputOffset += copyLength;
                    cursor += copyLength;
                }
                if (generation !== this._readStateGeneration) {
                    if (attempt > 0) { return null; }
                    if (!this._loadedForRead) { await this.ensureLoadedForRead(); }
                    continue;
                }
                if (unavailable) { return null; }
                return outputOffset === length ? output : null;
            } catch (error) {
                if (generation !== this._readStateGeneration) {
                    if (attempt > 0) { return null; }
                    if (!this._loadedForRead) { await this.ensureLoadedForRead(); }
                    continue;
                }
                if (attempt > 0 || !this._isNotReadableFileError(error)) {
                    throw error;
                }
                const recovered = await this._runMutationExclusive(
                    () => this._recoverFromNotReadableFileError('read-slice', error),
                );
                if (!recovered) {
                    return null;
                }
            }
        }
        return null;
    }

    /**
     * Reads one cold legacy span directly via `File.slice().arrayBuffer()` without
     * going through the page cache, returning `null` if ineligible.
     * @param {number} offset
     * @param {number} length
     * @returns {Promise<Uint8Array|null>|null}
     */
    tryReadDirectColdSpanFromFile(offset, length) {
        if (this._committedRoot !== null || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0) {
            return null;
        }
        const end = offset + length;
        if (!Number.isSafeInteger(end) || end > this._length) { return null; }
        const overlay = this._readSliceFromImportOverlay(offset, length);
        if (overlay !== null) { return Promise.resolve(overlay); }
        return this._tryReadDirectColdSpanFromFile(offset, length);
    }

    /**
     * Reads one entirely cold compressed frame without copying through the page
     * cache. The block store owns single-flight loads and the decoded cache.
     * @param {number} offset
     * @param {number} length
     * @returns {Promise<Uint8Array>|null}
     */
    _tryReadColdFrameFromFile(offset, length) {
        if (this._importSessionActive || typeof File === 'undefined') { return null; }
        const state = this._findSegmentStateForOffset(offset);
        if (state === null || !(state.readFile instanceof File)) { return null; }
        const file = state.readFile;
        const start = offset - state.startOffset;
        const end = start + length;
        if (start < 0 || end > state.fileLength || end > file.size) { return null; }
        const firstPage = Math.floor(start / READ_PAGE_SIZE_BYTES);
        const lastPage = Math.floor((end - 1) / READ_PAGE_SIZE_BYTES);
        const pages = lastPage - firstPage + 1;
        if (pages < 2 || length > 4 * READ_PAGE_SIZE_BYTES) { return null; }
        const generation = this._readStateGeneration;
        for (let page = firstPage; page <= lastPage; ++page) {
            const key = state.index + ':' + page;
            if (this._readPageCache.has(key) || this._readPageOperations.get(key)?.generation === generation) { return null; }
        }
        return file.slice(start, end).arrayBuffer().then((buffer) => {
            if (buffer.byteLength !== length) { throw new TermContentIntegrityError('Truncated term-content frame'); }
            return new Uint8Array(buffer);
        });
    }

    /**
     * @param {{index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}} state
     * @param {number} pageIndex
     * @returns {Promise<Uint8Array|null>}
     */
    async _getReadPage(state, pageIndex) {
        const cacheKey = `${state.index}:${pageIndex}`;
        const cached = this._readPageCache.get(cacheKey);
        if (typeof cached !== 'undefined') {
            this._touchReadPage(cacheKey, cached);
            return cached;
        }
        const file = state.readFile;
        if (file === null) {
            return null;
        }
        const pageOffset = pageIndex * READ_PAGE_SIZE_BYTES;
        if (pageOffset >= state.fileLength) {
            return null;
        }
        const generation = this._readStateGeneration;
        const pending = this._readPageOperations.get(cacheKey);
        if (typeof pending !== 'undefined' && pending.generation === generation) {
            return await pending.promise;
        }
        const operation = {
            generation,
            promise: (async () => {
                const pageEnd = Math.min(state.fileLength, pageOffset + READ_PAGE_SIZE_BYTES);
                const bytes = new Uint8Array(await file.slice(pageOffset, pageEnd).arrayBuffer());
                if (
                    generation === this._readStateGeneration &&
                    state.readFile === file &&
                    this._segmentStates.includes(state)
                ) {
                    this._setReadPage(cacheKey, bytes);
                }
                return bytes;
            })(),
        };
        this._readPageOperations.set(cacheKey, operation);
        try {
            return await operation.promise;
        } finally {
            if (this._readPageOperations.get(cacheKey) === operation) {
                this._readPageOperations.delete(cacheKey);
            }
        }
    }

    /**
     * @param {string} cacheKey
     * @param {Uint8Array} page
     */
    _touchReadPage(cacheKey, page) {
        this._readPageCache.delete(cacheKey);
        this._readPageCache.set(cacheKey, page);
    }

    /**
     * @param {string} cacheKey
     * @param {Uint8Array} page
     */
    _setReadPage(cacheKey, page) {
        this._readPageCache.set(cacheKey, page);
        while (this._readPageCache.size > this._readPageCacheMaxPages) {
            const first = this._readPageCache.keys().next();
            if (first.done) {
                break;
            }
            this._readPageCache.delete(first.value);
        }
    }

    /**
     * @param {number} offset
     * @returns {number}
     */
    _findChunkIndex(offset) {
        let low = 0;
        let high = this._chunkOffsets.length - 1;
        while (low <= high) {
            const mid = (low + high) >>> 1;
            const start = this._chunkOffsets[mid];
            const end = start + this._chunks[mid].byteLength;
            if (offset < start) {
                high = mid - 1;
            } else if (offset >= end) {
                low = mid + 1;
            } else {
                return mid;
            }
        }
        return Math.max(0, Math.min(low, this._chunks.length - 1));
    }

    /**
     * Reports whether multi-segment legacy File snapshots are ready or
     * prewarming so cold exact lookups can use parallel File.slice reads
     * without opening a read-only OPFS sync access handle. Single-segment
     * stores keep overlapped read-only SyncAccessHandle (beginDirectReadSession)
     * for synchronous pread.
     * @returns {boolean}
     */
    hasPendingOrReadyFileSnapshots() {
        return (
            !this._importSessionActive &&
            this._committedRoot === null &&
            this._importReadOverlayChunks.length === 0 &&
            this._segmentStates.length > 0 &&
            (this._loadedForRead || this._prewarmFilesPromise !== null)
        );
    }

    /** */
    _invalidateReadState() {
        ++this._readStateGeneration;
        this._closeDirectReadHandles();
        this._loadedForRead = false;
        this._prewarmFilesPromise = null;
        this._clearPostImportReadCache();
        for (const state of this._segmentStates) {
            state.readFile = null;
        }
        this._readPageCache.clear();
        this._lastSliceCacheKey = '';
        this._lastSliceCacheValue = null;
    }

    /**
     * @returns {Record<string, unknown>|null}
     */
    getLastReadErrorDetails() {
        return this._lastReadErrorDetails === null ? null : {...this._lastReadErrorDetails};
    }

    /**
     * @returns {Record<string, unknown>}
     */
    getDebugState() {
        return {
            hasStorageDirectoryApi: this._hasStorageDirectoryApi(),
            hasFileHandle: this._fileHandle !== null,
            loadedForRead: this._loadedForRead,
            totalLength: this._length,
            chunkCount: this._chunks.length,
            chunkOffsetCount: this._chunkOffsets.length,
            segmentCount: this._segmentStates.length,
            queuedWriteBytes: this._queuedWriteBytes,
            importReadOverlayChunkCount: this._importReadOverlayChunks.length,
            importReadOverlayBytes: this._importReadOverlayBytes,
            queuedWriteBudgetBytes: this._queuedWriteBudgetBytes,
            writeFlushThresholdBytes: this._flushThresholdBytes,
            activeSegmentIndex: this._getActiveSegmentState()?.index ?? null,
            segments: this._segmentStates.map((state) => ({
                index: state.index,
                fileName: state.fileName,
                fileLength: state.fileLength,
                startOffset: state.startOffset,
                hasReadFile: state.readFile instanceof File,
            })),
            lastReadErrorDetails: this.getLastReadErrorDetails(),
        };
    }

    /**
     * @param {unknown} error
     * @returns {boolean}
     */
    _isNotReadableFileError(error) {
        const name = this._asErrorName(error);
        if (name === 'NotReadableError') {
            return true;
        }
        const text = this._asErrorText(error).toLowerCase();
        return (
            text.includes('notreadableerror') ||
            text.includes('requested file could not be read')
        );
    }

    /**
     * @param {unknown} error
     * @returns {string}
     */
    _asErrorName(error) {
        return (typeof error === 'object' && error !== null && typeof Reflect.get(error, 'name') === 'string') ?
            /** @type {string} */ (Reflect.get(error, 'name')) :
            '';
    }

    /**
     * @param {unknown} error
     * @returns {string}
     */
    _asErrorText(error) {
        if (error instanceof Error) {
            return `${error.name}: ${error.message}`;
        }
        const name = this._asErrorName(error);
        const message = (
            typeof error === 'object' &&
            error !== null &&
            typeof Reflect.get(error, 'message') === 'string'
        ) ?
            /** @type {string} */ (Reflect.get(error, 'message')) :
            String(error);
        return name.length > 0 ? `${name}: ${message}` : message;
    }

    /**
     * @param {string} phase
     * @param {unknown} error
     * @returns {Promise<boolean>}
     */
    async _recoverFromNotReadableFileError(phase, error) {
        reportDiagnostics('term-content-opfs-read-error', {
            phase,
            reason: this._asErrorText(error),
            action: 'retry-open-file',
        });
        this._invalidateReadState();
        const refreshed = await this._refreshReadFileSnapshot({reacquireHandle: false});
        if (refreshed) {
            return true;
        }
        return await this._refreshReadFileSnapshot({reacquireHandle: true});
    }

    /**
     * @param {{reacquireHandle: boolean}} options
     * @returns {Promise<boolean>}
     */
    async _refreshReadFileSnapshot({reacquireHandle}) {
        if (this._fileHandle === null) {
            return false;
        }
        // Called only by the mutation owner. Publish durable lengths after
        // all current writes settle, never lengths from an older snapshot.
        await this._flushPendingWrites();
        await this._awaitQueuedWrites();
        await this._closeWritable();
        if (reacquireHandle) {
            try {
                if (
                    typeof navigator !== 'undefined' &&
                    'storage' in navigator &&
                    'getDirectory' in navigator.storage
                ) {
                    const root = await this._getStorageDirectory();
                    const states = await this._loadSegmentStates(root);
                    this._assertReadableSegmentGrowth(states);
                    this._segmentStates = states;
                    this._syncActiveSegmentState();
                }
            } catch (error) {
                if (error instanceof TermContentIntegrityError) { throw error; }
                return false;
            }
        }
        try {
            const snapshots = [];
            let startOffset = this._logicalBase;
            for (const state of this._segmentStates) {
                const file = await state.fileHandle.getFile();
                snapshots.push({state, file, startOffset});
                startOffset += file.size;
            }
            this._assertReadableSegmentGrowth(snapshots.map(({state, file}) => ({
                index: state.index, fileName: state.fileName, fileLength: file.size,
            })));
            // Publish only after every file succeeds. A failed later getFile
            // must not leave a partly rebased address map behind.
            for (const {state, file, startOffset: snapshotStartOffset} of snapshots) {
                state.fileLength = file.size;
                state.startOffset = snapshotStartOffset;
                state.readFile = file;
            }
            this._length = startOffset;
            this._readPageCache.clear();
            this._loadedForRead = true;
            return true;
        } catch (error) {
            if (error instanceof TermContentIntegrityError) { throw error; }
            return false;
        }
    }

    /**
     * @returns {boolean}
     */
    _hasStorageDirectoryApi() {
        return typeof navigator !== 'undefined' && 'storage' in navigator && 'getDirectory' in navigator.storage;
    }

    /**
     * @returns {Promise<boolean>}
     */
    async _reloadSegmentHandlesIfAvailable() {
        if (!this._hasStorageDirectoryApi()) {
            return false;
        }
        const root = await this._getStorageDirectory();
        const states = await this._loadSegmentStates(root);
        this._assertReadableSegmentGrowth(states);
        if (states.length === 0) {
            return false;
        }
        this._segmentStates = states;
        this._length = this._computeSegmentedLength();
        this._syncActiveSegmentState();
        this._invalidateReadState();
        return this._fileHandle !== null;
    }

    /**
     * Read refresh may observe an append, but may never rebase existing bytes.
     * Explicit reset and checkpoint restoration publish their own new map.
     * @param {Array<{index: number, fileName: string, fileLength: number}>} states
     * @throws {Error} If a previously observed committed prefix has changed.
     */
    _assertReadableSegmentGrowth(states) {
        for (let i = 0; i < this._segmentStates.length; ++i) {
            const previous = this._segmentStates[i];
            const next = states[i];
            if (
                typeof next === 'undefined' || next.index !== previous.index ||
                next.fileName !== previous.fileName || next.fileLength < previous.fileLength ||
                (i + 1 < this._segmentStates.length && next.fileLength !== previous.fileLength)
            ) {
                throw new TermContentIntegrityError(`Term-content segment changed during read: ${previous.fileName}`);
            }
        }
    }

    /**
     * @returns {{index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}|null}
     */
    _getActiveSegmentState() {
        return this._segmentStates.length > 0 ? this._segmentStates[this._segmentStates.length - 1] : null;
    }

    /** */
    _syncActiveSegmentState() {
        const activeSegment = this._getActiveSegmentState();
        this._fileHandle = activeSegment?.fileHandle ?? null;
        this._writable = null;
    }

    /**
     * @param {FileSystemDirectoryHandle} root
     * @param {boolean} [allowIncomplete] Restoration or deletion may inventory interrupted files with gaps.
     * @returns {Promise<Array<{index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}>>}
     * @throws {Error} If the persisted segment inventory is ambiguous or incomplete.
     */
    async _loadSegmentStates(root, allowIncomplete = false) {
        const entriesMethod = /** @type {unknown} */ (Reflect.get(root, 'entries'));
        if (typeof entriesMethod !== 'function') {
            return [];
        }
        const entries = /** @type {() => AsyncIterable<[string, FileSystemHandle]>} */ (entriesMethod).call(root);
        /** @type {Array<{index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}>} */
        const states = [];
        for await (const [name, handle] of entries) {
            if (handle.kind !== 'file') { continue; }
            const fileName = String(name);
            const index = this._parseSegmentIndexFromFileName(fileName);
            if (index === null) {
                if (this._isSegmentFileNameCandidate(fileName)) {
                    throw new Error(`Invalid term-content segment name: ${fileName}`);
                }
                continue;
            }
            if (this._getSegmentFileName(index) !== fileName) {
                throw new Error(`Invalid term-content segment name: ${fileName}`);
            }
            const fileHandle = /** @type {FileSystemFileHandle} */ (handle);
            // Skipping an unreadable segment would shift every later address.
            const fileLength = (await fileHandle.getFile()).size;
            states.push(this._createSegmentState(index, fileName, fileHandle, fileLength, 0));
        }
        states.sort((a, b) => a.index - b.index);
        let startOffset = this._logicalBase;
        for (let index = 0; index < states.length; ++index) {
            const state = states[index];
            if (!allowIncomplete && state.index !== index) {
                throw new Error('Term-content segments are not contiguous');
            }
            state.startOffset = startOffset;
            startOffset = addSafeByteLength(startOffset, state.fileLength);
        }
        return states;
    }

    /**
     * @param {number} index
     * @param {string} fileName
     * @param {FileSystemFileHandle} fileHandle
     * @param {number} fileLength
     * @param {number} startOffset
     * @returns {{index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}}
     */
    _createSegmentState(index, fileName, fileHandle, fileLength, startOffset) {
        return {index, fileName, fileHandle, fileLength, startOffset, readFile: null};
    }

    /**
     * @returns {number}
     */
    _computeSegmentedLength() {
        let total = this._logicalBase;
        for (const state of this._segmentStates) {
            total = addSafeByteLength(total, state.fileLength);
        }
        let startOffset = this._logicalBase;
        for (const state of this._segmentStates) {
            state.startOffset = startOffset;
            startOffset += state.fileLength;
        }
        return total;
    }

    /**
     * @param {number} index
     * @returns {string}
     * @throws {RangeError} If the segment index is outside the safe integer range.
     */
    _getSegmentFileName(index) {
        if (!Number.isSafeInteger(index) || index < 0) {
            throw new RangeError('Term-content segment index exceeds the safe integer range');
        }
        if (index === 0) {
            return FILE_NAME;
        }
        const suffixIndex = FILE_NAME.lastIndexOf('.');
        if (suffixIndex < 0) {
            return `${FILE_NAME}${FILE_NAME_SEGMENT_SEPARATOR}${index}`;
        }
        return `${FILE_NAME.slice(0, suffixIndex)}${FILE_NAME_SEGMENT_SEPARATOR}${index}${FILE_NAME.slice(suffixIndex)}`;
    }

    /**
     * @param {string} fileName
     * @returns {number|null}
     */
    _parseSegmentIndexFromFileName(fileName) {
        if (fileName === FILE_NAME) {
            return 0;
        }
        const suffixIndex = FILE_NAME.lastIndexOf('.');
        if (suffixIndex < 0) {
            return null;
        }
        const prefix = FILE_NAME.slice(0, suffixIndex);
        const suffix = FILE_NAME.slice(suffixIndex);
        if (!fileName.startsWith(`${prefix}${FILE_NAME_SEGMENT_SEPARATOR}`) || !fileName.endsWith(suffix)) {
            return null;
        }
        const value = fileName.slice(prefix.length + FILE_NAME_SEGMENT_SEPARATOR.length, fileName.length - suffix.length);
        if (!/^[1-9][0-9]*$/.test(value)) { return null; }
        const index = Number(value);
        return Number.isSafeInteger(index) && String(index) === value ? index : null;
    }

    /**
     * @param {string} fileName
     * @returns {boolean}
     */
    _isSegmentFileNameCandidate(fileName) {
        if (fileName === FILE_NAME) { return true; }
        const suffixIndex = FILE_NAME.lastIndexOf('.');
        if (suffixIndex < 0) {
            return fileName.startsWith(`${FILE_NAME}${FILE_NAME_SEGMENT_SEPARATOR}`);
        }
        const prefix = FILE_NAME.slice(0, suffixIndex);
        const suffix = FILE_NAME.slice(suffixIndex);
        return fileName.startsWith(`${prefix}${FILE_NAME_SEGMENT_SEPARATOR}`) && fileName.endsWith(suffix);
    }

    /**
     * @param {number} offset
     * @returns {{index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}|null}
     */
    _findSegmentStateForOffset(offset) {
        let low = 0;
        let high = this._segmentStates.length - 1;
        while (low <= high) {
            const mid = (low + high) >>> 1;
            const state = this._segmentStates[mid];
            const start = state.startOffset;
            const end = start + state.fileLength;
            if (offset < start) {
                high = mid - 1;
            } else if (offset >= end) {
                low = mid + 1;
            } else {
                return state;
            }
        }
        return null;
    }

    /**
     * @param {{index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}} state
     * @param {number} localOffset
     * @param {number} length
     * @param {Uint8Array} output
     * @param {number} outputOffset
     * @returns {Promise<void>}
     */
    async _copyFileRangeIntoOutput(state, localOffset, length, output, outputOffset) {
        const pageSize = READ_PAGE_SIZE_BYTES;
        const startPage = Math.floor(localOffset / pageSize);
        const endPage = Math.floor((localOffset + length - 1) / pageSize);
        const coldRead = this._importSessionActive ? null : this._readColdPageSpan(state, startPage, endPage);
        const coldPages = coldRead === null ? null : await coldRead;
        for (let pageIndex = startPage; pageIndex <= endPage; ++pageIndex) {
            const page = coldPages === null ? await this._getReadPage(state, pageIndex) : coldPages[pageIndex - startPage];
            if (page === null) {
                throw new Error('Missing term-content page');
            }
            const pageStartOffset = pageIndex * pageSize;
            const rangeStart = Math.max(localOffset, pageStartOffset);
            const rangeEnd = Math.min(localOffset + length, pageStartOffset + pageSize);
            if (rangeEnd > pageStartOffset + page.byteLength) {
                throw new TermContentIntegrityError('Truncated term-content page');
            }
            const copyLength = rangeEnd - rangeStart;
            if (copyLength <= 0) { continue; }
            const pageStart = rangeStart - pageStartOffset;
            output.set(page.subarray(pageStart, pageStart + copyLength), outputOffset);
            outputOffset += copyLength;
        }
    }

    /**
     * Read a short contiguous span of entirely cold pages from the same snapshot.
     * Publish an in-flight promise for each page using the existing generation
     * fence. Cached or pending pages stay on the ordinary per-page path.
     * @param {{index: number, fileName: string, fileHandle: FileSystemFileHandle, fileLength: number, startOffset: number, readFile: File|null}} state
     * @param {number} startPage
     * @param {number} endPage
     * @returns {Promise<Uint8Array[]>|null}
     */
    _readColdPageSpan(state, startPage, endPage) {
        const count = endPage - startPage + 1;
        const file = state.readFile;
        if (
            count < 2 || count > 4 || count > this._readPageCacheMaxPages ||
            endPage * READ_PAGE_SIZE_BYTES >= state.fileLength ||
            typeof File === 'undefined' || !(file instanceof File)
        ) { return null; }
        const generation = this._readStateGeneration;
        /** @type {string[]} */
        const keys = [];
        for (let index = startPage; index <= endPage; ++index) {
            const key = state.index + ':' + index;
            if (this._readPageCache.has(key) || this._readPageOperations.get(key)?.generation === generation) {
                return null;
            }
            keys.push(key);
        }
        /** @type {Array<{generation: number, promise: Promise<Uint8Array>}>} */
        const operations = [];
        const group = (async () => {
            const start = startPage * READ_PAGE_SIZE_BYTES;
            const end = Math.min(state.fileLength, (endPage + 1) * READ_PAGE_SIZE_BYTES);
            const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
            // Separate page allocations keep LRU accounting independent of the
            // lifetime of the temporary aggregate read.
            const pages = keys.map((_, i) => bytes.slice(i * READ_PAGE_SIZE_BYTES, (i + 1) * READ_PAGE_SIZE_BYTES));
            if (
                generation === this._readStateGeneration && state.readFile === file &&
                this._segmentStates.includes(state)
            ) {
                for (let i = 0; i < keys.length; ++i) { this._setReadPage(keys[i], pages[i]); }
            }
            return pages;
        })().finally(() => {
            for (let i = 0; i < keys.length; ++i) {
                if (this._readPageOperations.get(keys[i]) === operations[i]) {
                    this._readPageOperations.delete(keys[i]);
                }
            }
        });
        for (let i = 0; i < keys.length; ++i) {
            const promise = group.then((pages) => pages[i]);
            // A page can be cached without another caller awaiting its promise.
            // The group retains the original rejection for the owning read.
            void promise.catch(() => {});
            const operation = {generation, promise};
            operations.push(operation);
            this._readPageOperations.set(keys[i], operation);
        }
        return group;
    }

    /**
     * @param {number} nextChunkBytes
     * @param {number} [expectedDetachGeneration]
     * @returns {Promise<void>}
     */
    async _rollActiveSegmentIfNeeded(nextChunkBytes, expectedDetachGeneration = this._detachGeneration) {
        if (this._detachGeneration !== expectedDetachGeneration) {
            throw new Error('Term-content store was detached during segment rollover');
        }
        const activeSegment = this._getActiveSegmentState();
        if (activeSegment === null) {
            return;
        }
        if (this._writable === null && this._firstLegacySyncWriter === null) {
            await this._reopenWritableAtActiveSegmentOffset(expectedDetachGeneration);
        }
        if (activeSegment.fileLength <= 0 || (activeSegment.fileLength + nextChunkBytes) <= MAX_FILE_SEGMENT_BYTES) {
            return;
        }
        const nextIndex = activeSegment.index + 1;
        const nextFileName = this._getSegmentFileName(nextIndex);
        await this._closeWritable();
        if (this._detachGeneration !== expectedDetachGeneration) {
            throw new Error('Term-content store was detached during segment rollover');
        }
        const root = await this._getStorageDirectory();
        const nextFileHandle = await root.getFileHandle(nextFileName, {create: true});
        const nextFile = await nextFileHandle.getFile();
        if (this._detachGeneration !== expectedDetachGeneration) {
            throw new Error('Term-content store was detached during segment rollover');
        }
        const nextState = this._createSegmentState(nextIndex, nextFileName, nextFileHandle, nextFile.size, activeSegment.startOffset + activeSegment.fileLength);
        this._segmentStates.push(nextState);
        this._syncActiveSegmentState();
        if (this._importSessionActive && nextState.fileLength === 0 && await this._tryOpenSegmentSyncWriter(nextState)) {
            return;
        }
        if (this._detachGeneration !== expectedDetachGeneration) {
            throw new Error('Term-content store was detached during segment rollover');
        }
        await this._reopenWritableAtActiveSegmentOffset(expectedDetachGeneration);
    }

    /**
     * @param {Uint8Array} chunk
     * @param {number} [expectedDetachGeneration]
     * @returns {Promise<void>}
     */
    async _writeChunkToActiveSegment(chunk, expectedDetachGeneration = this._detachGeneration) {
        await this._writeDataToActiveSegments(chunk, false, expectedDetachGeneration);
    }

    /**
     * @param {Blob} blob
     * @returns {Promise<void>}
     */
    async _writeBlobToActiveSegments(blob) {
        await this._writeDataToActiveSegments(blob, true, this._detachGeneration);
    }

    /**
     * @param {Uint8Array|Blob} data
     * @param {boolean} [recordMetrics]
     * @param {number} [expectedDetachGeneration]
     * @returns {Promise<void>}
     */
    async _writeDataToActiveSegments(data, recordMetrics = false, expectedDetachGeneration = this._detachGeneration) {
        try {
            await this._writeDataToActiveSegmentsInternal(data, recordMetrics, expectedDetachGeneration);
        } catch (error) {
            if (this._detachGeneration === expectedDetachGeneration) {
                this._queuedWriteError ??= error instanceof Error ? error : new Error(String(error));
                throw this._queuedWriteError;
            }
            throw error;
        }
    }

    /**
     * @param {number} chunkSize
     */
    _recordSingleChunkWriteMetric(chunkSize) {
        ++this._writeDrainMetrics.writeCallCount;
        ++this._writeDrainMetrics.singleChunkWriteCount;
        this._writeDrainMetrics.totalWriteBytes += chunkSize;
        if (chunkSize > this._writeDrainMetrics.maxWriteBytes) {
            this._writeDrainMetrics.maxWriteBytes = chunkSize;
        }
        if (this._writeDrainMetrics.minWriteBytes === 0 || chunkSize < this._writeDrainMetrics.minWriteBytes) {
            this._writeDrainMetrics.minWriteBytes = chunkSize;
        }
    }

    /**
     * Streams a Blob in pipelined 16 MiB slices through active FileSystemSyncAccessHandle
     * segments, returning the updated Blob offset (which may be less than `data.size`
     * if a rolled segment falls back to FileSystemWritableFileStream).
     * @param {Blob} data
     * @param {boolean} recordMetrics
     * @param {number} [startOffset=0]
     * @param {number} [expectedDetachGeneration]
     * @returns {Promise<number>}
     */
    async _writeBlobToSyncWriter(data, recordMetrics, startOffset = 0, expectedDetachGeneration = this._detachGeneration) {
        const size = data.size;
        let blobOffset = startOffset;
        /** @type {Promise<ArrayBuffer>|null} */
        let pendingSlice = null;
        let pendingSliceStart = 0;
        let pendingSliceLength = 0;
        /**
         * @param {number} start
         * @param {number} length
         * @returns {Promise<ArrayBuffer>}
         */
        const readBlobSlice = (start, length) => data.slice(start, start + length).arrayBuffer();
        try {
            while (blobOffset < size) {
                if (this._detachGeneration !== expectedDetachGeneration) { return size; }
                const activeSegment = this._getActiveSegmentState();
                if (activeSegment === null) { return size; }
                if (activeSegment.fileLength >= MAX_FILE_SEGMENT_BYTES) {
                    await this._rollActiveSegmentIfNeeded(1, expectedDetachGeneration);
                    continue;
                }
                if (this._firstLegacySyncWriter === null) { break; }
                const remainingInSegment = MAX_FILE_SEGMENT_BYTES - activeSegment.fileLength;
                const chunkSize = Math.min(BLOB_SYNC_WRITE_CHUNK_BYTES, remainingInSegment, size - blobOffset);
                /** @type {Promise<ArrayBuffer>} */
                let slicePromise;
                if (pendingSlice !== null && pendingSliceStart === blobOffset && pendingSliceLength === chunkSize) {
                    slicePromise = pendingSlice;
                    pendingSlice = null;
                } else {
                    if (pendingSlice !== null) {
                        await pendingSlice.catch(() => {});
                        pendingSlice = null;
                    }
                    slicePromise = readBlobSlice(blobOffset, chunkSize);
                }
                const nextOffset = blobOffset + chunkSize;
                if (nextOffset < size) {
                    const nextRemaining = remainingInSegment - chunkSize;
                    const nextSegmentCap = nextRemaining > 0 ? nextRemaining : MAX_FILE_SEGMENT_BYTES;
                    const nextLength = Math.min(BLOB_SYNC_WRITE_CHUNK_BYTES, nextSegmentCap, size - nextOffset);
                    if (nextLength > 0) {
                        pendingSliceStart = nextOffset;
                        pendingSliceLength = nextLength;
                        pendingSlice = readBlobSlice(nextOffset, nextLength);
                        void pendingSlice.catch(() => {});
                    }
                }
                const buffer = await slicePromise;
                if (this._detachGeneration !== expectedDetachGeneration) { return size; }
                if (buffer.byteLength !== chunkSize) {
                    throw new Error('Short Blob slice read during sync content write');
                }
                if (!await this._tryWriteFirstLegacySyncChunks([new Uint8Array(buffer)], chunkSize, true)) {
                    break;
                }
                if (recordMetrics) { this._recordSingleChunkWriteMetric(chunkSize); }
                blobOffset += chunkSize;
            }
        } finally {
            if (pendingSlice !== null) {
                await pendingSlice.catch(() => {});
            }
        }
        return blobOffset;
    }

    /**
     * @param {Uint8Array|Blob} data
     * @param {boolean} recordMetrics
     * @param {number} [expectedDetachGeneration]
     * @returns {Promise<void>}
     */
    async _writeDataToActiveSegmentsInternal(data, recordMetrics, expectedDetachGeneration = this._detachGeneration) {
        if (this._detachGeneration !== expectedDetachGeneration) { return; }
        const size = data instanceof Blob ? data.size : data.byteLength;
        let blobOffset = 0;
        if (this._firstLegacySyncWriter !== null && size > 0) {
            if (data instanceof Blob) {
                if (this._importSessionActive) {
                    blobOffset = await this._writeBlobToSyncWriter(data, recordMetrics, 0, expectedDetachGeneration);
                    if (blobOffset >= size || this._detachGeneration !== expectedDetachGeneration) { return; }
                }
                if (this._firstLegacySyncWriter !== null) {
                    await this._closeWritable();
                }
            } else {
                const activeSegment = this._getActiveSegmentState();
                if (
                    activeSegment !== null &&
                    size <= MAX_FILE_SEGMENT_BYTES - activeSegment.fileLength &&
                    await this._tryWriteFirstLegacySyncChunks([data], size)
                ) {
                    if (recordMetrics) { this._recordSingleChunkWriteMetric(size); }
                    return;
                }
            }
        }
        while (blobOffset < size) {
            if (this._detachGeneration !== expectedDetachGeneration) { return; }
            const activeSegment = this._getActiveSegmentState();
            if (activeSegment === null) {
                return;
            }
            if (activeSegment.fileLength >= MAX_FILE_SEGMENT_BYTES) {
                await this._rollActiveSegmentIfNeeded(1, expectedDetachGeneration);
                continue;
            }
            const remainingInSegment = MAX_FILE_SEGMENT_BYTES - activeSegment.fileLength;
            const chunkSize = Math.min(remainingInSegment, size - blobOffset);
            if (chunkSize <= 0) {
                await this._rollActiveSegmentIfNeeded(1, expectedDetachGeneration);
                continue;
            }
            await this._rollActiveSegmentIfNeeded(chunkSize, expectedDetachGeneration);
            if (this._detachGeneration !== expectedDetachGeneration) { return; }
            if (this._firstLegacySyncWriter !== null) {
                if (data instanceof Blob) {
                    if (this._importSessionActive) {
                        const nextOffset = await this._writeBlobToSyncWriter(data, recordMetrics, blobOffset, expectedDetachGeneration);
                        if (this._detachGeneration !== expectedDetachGeneration) { return; }
                        if (nextOffset > blobOffset) {
                            blobOffset = nextOffset;
                            continue;
                        }
                    }
                    await this._closeWritable();
                    await this._reopenWritableAtActiveSegmentOffset(expectedDetachGeneration);
                } else {
                    const sub = chunkSize === size ? data : data.subarray(blobOffset, blobOffset + chunkSize);
                    if (await this._tryWriteFirstLegacySyncChunks([sub], chunkSize)) {
                        if (recordMetrics) { this._recordSingleChunkWriteMetric(chunkSize); }
                        blobOffset += chunkSize;
                        continue;
                    }
                    if (this._firstLegacySyncWriter !== null) {
                        await this._closeWritable();
                    }
                    await this._reopenWritableAtActiveSegmentOffset(expectedDetachGeneration);
                }
            }
            if (this._writable === null || this._detachGeneration !== expectedDetachGeneration) {
                return;
            }
            let chunk = data;
            if (chunkSize !== size) {
                chunk = data instanceof Blob ?
                    data.slice(blobOffset, blobOffset + chunkSize) :
                    data.subarray(blobOffset, blobOffset + chunkSize);
            }
            if (recordMetrics) { this._recordSingleChunkWriteMetric(chunkSize); }
            try {
                await /** @type {FileSystemWritableFileStream} */ (this._writable).write(chunk);
            } catch (error) {
                if (this._detachGeneration !== expectedDetachGeneration || !this._isClosingWritableStreamError(error)) {
                    throw error;
                }
                this._writable = null;
                await this._reopenWritableAtActiveSegmentOffset(expectedDetachGeneration);
                if (this._writable === null || this._detachGeneration !== expectedDetachGeneration) {
                    throw error;
                }
                await /** @type {FileSystemWritableFileStream} */ (this._writable).write(chunk);
            }
            if (this._detachGeneration !== expectedDetachGeneration) { return; }
            const currentActiveSegment = this._getActiveSegmentState();
            if (currentActiveSegment !== null) {
                this._advancePersistedContent(currentActiveSegment, chunkSize);
            }
            blobOffset += chunkSize;
        }
    }

    /**
     * @param {NonNullable<ReturnType<TermContentOpfsStore['_getActiveSegmentState']>>} segment
     * @param {number} length
     */
    _advancePersistedContent(segment, length) {
        segment.fileLength += length;
        // Move bytes from the pending cursor to the persisted cursor together.
        this._inFlightWriteBytes = Math.max(0, this._inFlightWriteBytes - length);
        this._length = Math.max(this._length, segment.startOffset + segment.fileLength);
    }

    /**
     * @returns {number}
     */
    _computeReadPageCacheMaxPages() {
        const memoryGiB = this._getDeviceMemoryGiB();
        if (memoryGiB !== null && memoryGiB <= 4) {
            return LOW_MEMORY_READ_PAGE_CACHE_MAX_PAGES;
        }
        if (memoryGiB !== null && memoryGiB >= 8) {
            return HIGH_MEMORY_READ_PAGE_CACHE_MAX_PAGES;
        }
        return DEFAULT_READ_PAGE_CACHE_MAX_PAGES;
    }

    /**
     * @returns {number}
     */
    _computeWriteCoalesceTargetBytes() {
        if (
            this._importStorageMode === 'raw-bytes' &&
            this._expectedImportBytes !== null &&
            this._expectedImportBytes >= LARGE_IMPORT_EXPECTED_BYTES_THRESHOLD
        ) {
            return LARGE_IMPORT_WRITE_COALESCE_TARGET_BYTES;
        }
        if (this._importStorageMode === 'raw-bytes') {
            return RAW_BYTES_WRITE_COALESCE_TARGET_BYTES;
        }
        const memoryGiB = this._getDeviceMemoryGiB();
        if (memoryGiB !== null && memoryGiB <= 4) {
            return LOW_MEMORY_WRITE_COALESCE_TARGET_BYTES;
        }
        if (memoryGiB !== null && memoryGiB >= 8) {
            return HIGH_MEMORY_WRITE_COALESCE_TARGET_BYTES;
        }
        return DEFAULT_WRITE_COALESCE_TARGET_BYTES;
    }

    /**
     * @returns {number}
     */
    _computeWriteFlushThresholdBytes() {
        if (
            this._importStorageMode === 'raw-bytes' &&
            this._expectedImportBytes !== null &&
            this._expectedImportBytes >= LARGE_IMPORT_EXPECTED_BYTES_THRESHOLD
        ) {
            return LARGE_IMPORT_WRITE_FLUSH_THRESHOLD_BYTES;
        }
        if (this._importStorageMode === 'raw-bytes') {
            return RAW_BYTES_WRITE_FLUSH_THRESHOLD_BYTES;
        }
        const memoryGiB = this._getDeviceMemoryGiB();
        if (memoryGiB !== null && memoryGiB <= 4) {
            return LOW_MEMORY_WRITE_FLUSH_THRESHOLD_BYTES;
        }
        if (memoryGiB !== null && memoryGiB >= 8) {
            return HIGH_MEMORY_WRITE_FLUSH_THRESHOLD_BYTES;
        }
        return DEFAULT_WRITE_FLUSH_THRESHOLD_BYTES;
    }

    /**
     * @returns {number}
     */
    _computeQueuedWriteBudgetBytes() {
        const memoryGiB = this._getDeviceMemoryGiB();
        if (memoryGiB !== null && memoryGiB <= 4) { return LOW_MEMORY_QUEUED_WRITE_BUDGET_BYTES; }
        if (memoryGiB !== null && memoryGiB >= 8) { return HIGH_MEMORY_QUEUED_WRITE_BUDGET_BYTES; }
        return DEFAULT_QUEUED_WRITE_BUDGET_BYTES;
    }

    /**
     * @returns {number}
     */
    _computeMaxPostImportContentCacheBytes() {
        const memoryGiB = this._getDeviceMemoryGiB();
        if (memoryGiB !== null && memoryGiB <= 4) { return LOW_MEMORY_POST_IMPORT_CONTENT_CACHE_BYTES; }
        return DEFAULT_POST_IMPORT_CONTENT_CACHE_BYTES;
    }

    /**
     * @returns {number}
     */
    _computeWriteCoalesceMaxChunks() {
        if (this._writeCoalesceMaxChunksOverride !== null) {
            return this._writeCoalesceMaxChunksOverride;
        }
        return this._importStorageMode === 'raw-bytes' ? RAW_BYTES_WRITE_COALESCE_MAX_CHUNKS : DEFAULT_WRITE_COALESCE_MAX_CHUNKS;
    }

    /**
     * @returns {{drainCycleCount: number, writeCallCount: number, singleChunkWriteCount: number, mergedWriteCount: number, totalWriteBytes: number, mergedWriteBytes: number, maxWriteBytes: number, minWriteBytes: number, mergedGroupChunkCount: number, maxMergedGroupChunkCount: number, minMergedGroupChunkCount: number, flushDueToBytesCount: number, flushDueToChunkCount: number, flushFinalGroupCount: number, writeCoalesceTargetBytes: number, writeCoalesceMaxChunks: number, writeFlushThresholdBytes: number}}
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
            flushDueToBytesCount: 0,
            flushDueToChunkCount: 0,
            flushFinalGroupCount: 0,
            writeCoalesceTargetBytes: this._writeCoalesceTargetBytes,
            writeCoalesceMaxChunks: this._writeCoalesceMaxChunks,
            writeFlushThresholdBytes: this._flushThresholdBytes,
        };
    }

    /**
     * @returns {number|null}
     */
    _getDeviceMemoryGiB() {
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
        return memoryGiB;
    }
}
