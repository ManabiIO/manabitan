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

import {safePerformance} from '../core/safe-performance.js';
import {toError} from '../core/to-error.js';

const MAX_WRITE_BYTES = 512 * 1024;
const MAX_UNFLUSHED_BYTES = 16 * 1024 * 1024;
const WRITE_TIME_BUDGET_MS = 6;
const DIRECT_CHUNK_WRITE_MIN_BYTES = 64 * 1024;
const SMALL_CHUNK_SCRATCH_MAX_BYTES = 256 * 1024;

/**
 * @typedef {object} SyncAccessHandle
 * @property {(buffer: Uint8Array, options?: {at?: number}) => number} write
 * @property {(size: number) => void} truncate
 * @property {() => number} [getSize]
 * @property {() => void} flush
 * @property {() => void} close
 */

/**
 * Acquires and truncates the fresh sidecar owned by the active import. The opener's
 * Unsupported acquisition permits the established asynchronous writer fallback.
 * Once acquired, every failure belongs to this writer and must fail import.
 * @param {{createSyncAccessHandle?: () => Promise<SyncAccessHandle>}} fileHandle
 * @param {boolean} [periodicFlush=false] Only the dedicated I/O worker opts in.
 * @param {number} [periodicFlushBytes]
 * @param {number} [maxWriteBytes]
 * @returns {Promise<SyncImportIndexWriter|null>}
 */
export async function openSyncImportIndexWriter(fileHandle, periodicFlush = false, periodicFlushBytes = MAX_UNFLUSHED_BYTES, maxWriteBytes = MAX_WRITE_BYTES) {
    if (typeof fileHandle.createSyncAccessHandle !== 'function') {
        return null;
    }
    let access;
    try { access = await fileHandle.createSyncAccessHandle(); } catch (error) {
        if (error instanceof Error && error.name === 'NotSupportedError') { return null; }
        throw error;
    }
    try {
        access.truncate(0);
    } catch (error) {
        try { access.close(); } catch (closeError) {
            throw new AggregateError([error, closeError], 'Failed to initialize synchronous import index writer');
        }
        throw error;
    }
    return new SyncImportIndexWriter(access, periodicFlush, periodicFlushBytes, maxWriteBytes);
}

/**
 * Acquires a strictly empty fresh file under the exclusive sync access lock
 * without truncating existing bytes. Used by term-content storage so non-empty
 * unexpected state always fails safely without overwriting data.
 * @param {{createSyncAccessHandle?: () => Promise<SyncAccessHandle & {getSize: () => number}>}} fileHandle
 * @param {{throwIfNonEmpty?: boolean, maxWriteBytes?: number, periodicFlush?: boolean, periodicFlushBytes?: number}} [options]
 * @returns {Promise<{status: 'unsupported'|'non-empty'}|{status: 'opened', writer: SyncImportIndexWriter, isReleased: () => boolean}>}
 */
export async function openStrictEmptySyncWriter(fileHandle, {throwIfNonEmpty = true, maxWriteBytes = 16 * 1024 * 1024, periodicFlush = false, periodicFlushBytes = MAX_UNFLUSHED_BYTES} = {}) {
    if (typeof fileHandle.createSyncAccessHandle !== 'function') {
        return {status: 'unsupported'};
    }
    let access;
    try { access = await fileHandle.createSyncAccessHandle(); } catch (error) {
        if (error instanceof Error && error.name === 'NotSupportedError') { return {status: 'unsupported'}; }
        throw error;
    }
    let released = false;
    /** @type {Error|null} */
    let releaseError = null;
    const closeAccess = () => {
        if (releaseError !== null) { throw releaseError; }
        try {
            access.close();
            released = true;
        } catch (error) {
            releaseError = toError(error);
            throw releaseError;
        }
    };
    let size;
    try {
        size = access.getSize();
    } catch (error) {
        try {
            closeAccess();
        } catch (closeError) {
            throw new AggregateError([error, closeError], 'Could not safely abandon first content sync writer reservation');
        }
        throw error;
    }
    if (size !== 0) {
        const nonEmptyError = new Error('Fresh term-content segment is not empty under the lock');
        try {
            closeAccess();
        } catch (closeError) {
            throw new AggregateError([nonEmptyError, closeError], 'Could not safely abandon first content sync writer reservation');
        }
        if (throwIfNonEmpty) { throw nonEmptyError; }
        return {status: 'non-empty'};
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
        close: () => closeAccess(),
    }, periodicFlush, periodicFlushBytes, maxWriteBytes);
    return {status: 'opened', writer, isReleased: () => released};
}

/** Ordered, bounded writes to an unpublished generation-bound index sidecar. */
export class SyncImportIndexWriter {
    /**
     * @param {SyncAccessHandle} access
     * @param {boolean} [periodicFlush=false]
     * @param {number} [periodicFlushBytes]
     * @param {number} [maxWriteBytes]
     */
    constructor(access, periodicFlush = false, periodicFlushBytes = MAX_UNFLUSHED_BYTES, maxWriteBytes = MAX_WRITE_BYTES) {
        /** @type {SyncAccessHandle} */
        this._access = access;
        /** @type {number} */
        this._position = 0;
        /** @type {number} */
        this._knownSize = 0;
        /** @type {number} */
        this._unflushedBytes = 0;
        /** @type {boolean} */
        this._periodicFlush = periodicFlush;
        /** @type {number} */
        this._periodicFlushBytes = (
            typeof periodicFlushBytes === 'number' && Number.isSafeInteger(periodicFlushBytes) && periodicFlushBytes > 0 ?
                periodicFlushBytes :
                MAX_UNFLUSHED_BYTES
        );
        /** @type {number} */
        this._maxWriteBytes = (
            typeof maxWriteBytes === 'number' && Number.isSafeInteger(maxWriteBytes) && maxWriteBytes > 0 ?
                maxWriteBytes :
                MAX_WRITE_BYTES
        );
        /** @type {boolean} */
        this._closing = false;
        /** @type {boolean} */
        this._aborted = false;
        /** @type {Error|null} */
        this._failure = null;
        /** @type {Promise<void>} */
        this._queue = Promise.resolve();
        /** @type {Promise<void>|null} */
        this._closePromise = null;
        /** @type {number} */
        this._workStartedAt = 0;
        /** @type {number} */
        this._workElapsedMs = 0;
        /** @type {MessageChannel|null} */
        this._yieldChannel = null;
        /** @type {(() => void)|null} */
        this._pendingYield = null;
    }

    /**
     * Current cursor. Await the queued operation before inspecting its completed position.
     * @returns {number}
     */
    get position() {
        return this._position;
    }

    /**
     * Current known file extent after all settled writes and truncates.
     * @returns {number}
     */
    get knownSize() {
        return this._knownSize;
    }

    /**
     * Waits for all already-queued writes to finish and surfaces any failure.
     * @returns {Promise<void>}
     */
    async waitQueued() {
        await this._queue;
        if (this._failure !== null) { throw this._failure; }
    }

    /** @param {number} offset */
    async seek(offset) {
        this._validatePosition(offset);
        await this._enqueue(() => { this._position = offset; });
    }

    /** @param {number} size */
    async truncate(size) {
        this._validatePosition(size);
        await this._enqueue(() => {
            this._access.truncate(size);
            this._knownSize = size;
            this._position = Math.min(this._position, size);
        });
    }

    /** @param {Uint8Array} bytes */
    async write(bytes) {
        if (!(bytes instanceof Uint8Array)) { throw new TypeError('Import index write requires Uint8Array'); }
        await this._enqueue(() => this._writeBytes(bytes));
    }

    /**
     * The caller retains the immutable chunk bytes until the write settles.
     * @param {Uint8Array[]} chunks
     * @param {boolean} [allowYield=true]
     */
    async writeChunks(chunks, allowYield = true) {
        if (!Array.isArray(chunks)) { throw new TypeError('Import index chunks must be an array'); }
        const ownedChunks = [...chunks];
        let total = 0;
        for (const chunk of ownedChunks) {
            if (!(chunk instanceof Uint8Array)) { throw new TypeError('Import index chunk requires Uint8Array'); }
            total += chunk.byteLength;
            if (!Number.isSafeInteger(total)) { throw new RangeError('Import index chunk length overflow'); }
        }
        await this._enqueue(async () => {
            await this._writeOwnedChunks(ownedChunks, total, allowYield);
        }, allowYield);
    }

    /**
     * Atomically ensures file size >= `minSize` (when > 0), seeks to `offset`,
     * and writes `chunks` inside a single queued OPFS operation.
     * @param {number} offset
     * @param {Uint8Array[]} chunks
     * @param {number} [minSize=0]
     * @param {boolean} [allowYield=true]
     */
    async writeChunksAt(offset, chunks, minSize = 0, allowYield = true) {
        this._validatePosition(offset);
        if (minSize > 0) { this._validatePosition(minSize); }
        if (!Array.isArray(chunks)) { throw new TypeError('Import index chunks must be an array'); }
        const ownedChunks = [...chunks];
        let total = 0;
        for (const chunk of ownedChunks) {
            if (!(chunk instanceof Uint8Array)) { throw new TypeError('Import index chunk requires Uint8Array'); }
            total += chunk.byteLength;
            if (!Number.isSafeInteger(total)) { throw new RangeError('Import index chunk length overflow'); }
        }
        await this._enqueue(async () => {
            if (minSize > 0 && this._knownSize < minSize) {
                const currentSize = typeof this._access.getSize === 'function' ? this._access.getSize() : this._knownSize;
                if (currentSize < minSize) {
                    this._access.truncate(minSize);
                    this._knownSize = minSize;
                } else {
                    this._knownSize = currentSize;
                }
            }
            this._position = offset;
            await this._writeOwnedChunks(ownedChunks, total, allowYield);
        }, allowYield);
    }

    /**
     * @param {Uint8Array[]} ownedChunks
     * @param {number} total
     * @param {boolean} allowYield
     */
    async _writeOwnedChunks(ownedChunks, total, allowYield) {
        {
            this._validateWriteLength(total);
            if (ownedChunks.length === 1) {
                await this._writeBytes(ownedChunks[0], allowYield);
                return;
            }
            if (total === 0) { return; }
            const directThreshold = Math.min(DIRECT_CHUNK_WRITE_MIN_BYTES, this._maxWriteBytes);
            /** @type {Uint8Array|null} */
            let scratch = null;
            let sourceIndex = 0;
            let sourceOffset = 0;
            for (let completed = 0; completed < total;) {
                const length = Math.min(this._maxWriteBytes, total - completed);
                while (ownedChunks[sourceIndex].byteLength === sourceOffset) {
                    ++sourceIndex;
                    sourceOffset = 0;
                }
                const first = ownedChunks[sourceIndex];
                const firstRemaining = first.byteLength - sourceOffset;
                let writtenLength = 0;
                if (firstRemaining >= length) {
                    // The queued chunks own these bytes until the batch finishes.
                    // Keep each OPFS request the same size as a coalesced write.
                    await this._writeBytes(first.subarray(sourceOffset, sourceOffset + length), allowYield);
                    sourceOffset += length;
                    writtenLength = length;
                } else if (
                    firstRemaining >= directThreshold ||
                    (sourceIndex + 1 < ownedChunks.length && ownedChunks[sourceIndex + 1].byteLength >= directThreshold)
                ) {
                    // Write large chunks directly to avoid copying multi-MiB payloads
                    // through scratch, and flush a tiny leading header chunk (e.g.
                    // 40-byte .mbti header) so the following large chunk stays zero-copy.
                    await this._writeBytes(first.subarray(sourceOffset, first.byteLength), allowYield);
                    ++sourceIndex;
                    sourceOffset = 0;
                    writtenLength = firstRemaining;
                } else {
                    const smallLimit = Math.min(SMALL_CHUNK_SCRATCH_MAX_BYTES, length);
                    scratch ??= new Uint8Array(Math.min(SMALL_CHUNK_SCRATCH_MAX_BYTES, total));
                    let filled = 0;
                    while (filled < smallLimit) {
                        const source = ownedChunks[sourceIndex];
                        const remaining = source.byteLength - sourceOffset;
                        if (filled > 0 && remaining >= directThreshold) {
                            break;
                        }
                        const count = Math.min(remaining, smallLimit - filled);
                        scratch.set(source.subarray(sourceOffset, sourceOffset + count), filled);
                        sourceOffset += count;
                        filled += count;
                        if (sourceOffset === source.byteLength) {
                            ++sourceIndex;
                            sourceOffset = 0;
                        }
                    }
                    await this._writeBytes(scratch.subarray(0, filled), allowYield);
                    writtenLength = filled;
                }
                completed += writtenLength;
                if (allowYield && completed < total) { await this._yieldIfNeeded(); }
            }
        }
    }

    /**
     * Optionally truncates to `truncateSize`, writes the finalized header at
     * offset 0, flushes, and closes the handle in a single queued step to avoid
     * redundant async handoffs during finalization.
     * @param {Uint8Array} header
     * @param {number} [truncateSize=-1]
     * @returns {Promise<void>}
     */
    async finalizeWithHeader(header, truncateSize = -1) {
        return await this.finalizeWithChunksAndHeader([], header, false, truncateSize);
    }

    /**
     * Writes trailing chunks, flushes, and closes the handle in a single queued
     * step to avoid redundant async handoffs during finalization.
     * @param {Uint8Array[]} chunks
     * @param {boolean} [allowYield=false]
     * @returns {Promise<void>}
     * @throws {TypeError} If chunks are not an array of Uint8Array instances.
     * @throws {Error} If the writer is already closed or aborted.
     */
    async finalizeWithChunks(chunks, allowYield = false) {
        if (!Array.isArray(chunks)) { throw new TypeError('Import index chunks must be an array'); }
        const ownedChunks = [...chunks];
        let total = 0;
        for (const chunk of ownedChunks) {
            if (!(chunk instanceof Uint8Array)) { throw new TypeError('Import index chunk requires Uint8Array'); }
            total += chunk.byteLength;
            if (!Number.isSafeInteger(total)) { throw new RangeError('Import index chunk length overflow'); }
        }
        if (this._closePromise !== null) {
            await this._closePromise;
            if (this._aborted) {
                const error = new Error('Import index writer was aborted');
                error.name = 'AbortError';
                throw error;
            }
            throw new Error('Import index writer is closed');
        }
        this._closing = true;
        this._closePromise = (async () => {
            await this._queue;
            this._closeYieldChannel();
            const errors = this._failure === null ? [] : [this._failure];
            if (!this._aborted && errors.length === 0) {
                try {
                    if (total > 0) {
                        await this._writeOwnedChunks(ownedChunks, total, allowYield);
                    }
                    this._access.flush();
                } catch (error) {
                    errors.push(toError(error));
                }
            }
            try {
                this._access.close();
            } catch (error) {
                errors.push(toError(error));
            }
            if (errors.length > 0) {
                this._failure = errors.length === 1 ?
                    errors[0] :
                    new AggregateError(errors, 'Failed to finalize import index writer');
                throw this._failure;
            }
        })();
        await this._closePromise;
        if (this._aborted) {
            const error = new Error('Import index writer was aborted');
            error.name = 'AbortError';
            throw error;
        }
    }

    /**
     * Optionally writes trailing chunks, optionally truncates to `truncateSize`,
     * writes the finalized header at offset 0, flushes, and closes the handle in
     * a single queued step to avoid redundant async handoffs during finalization.
     * @param {Uint8Array[]} chunks
     * @param {Uint8Array} header
     * @param {boolean} [allowYield=false]
     * @param {number} [truncateSize=-1]
     * @returns {Promise<void>}
     */
    async finalizeWithChunksAndHeader(chunks, header, allowYield = false, truncateSize = -1) {
        if (!Array.isArray(chunks)) { throw new TypeError('Import index chunks must be an array'); }
        if (!(header instanceof Uint8Array)) { throw new TypeError('Import index header requires Uint8Array'); }
        if (truncateSize !== -1) { this._validatePosition(truncateSize); }
        const ownedChunks = [...chunks];
        for (const chunk of ownedChunks) {
            if (!(chunk instanceof Uint8Array)) { throw new TypeError('Import index chunk requires Uint8Array'); }
        }
        if (this._closePromise !== null) {
            await this._closePromise;
            if (this._aborted) {
                const error = new Error('Import index writer was aborted');
                error.name = 'AbortError';
                throw error;
            }
            throw new Error('Import index writer is closed');
        }
        this._closing = true;
        this._closePromise = (async () => {
            await this._queue;
            this._closeYieldChannel();
            const errors = this._failure === null ? [] : [this._failure];
            if (!this._aborted && errors.length === 0) {
                try {
                    for (const chunk of ownedChunks) {
                        if (chunk.byteLength > 0) {
                            await this._writeBytes(chunk, allowYield);
                        }
                    }
                    if (truncateSize >= 0) {
                        this._access.truncate(truncateSize);
                        this._knownSize = truncateSize;
                    }
                    this._position = 0;
                    await this._writeBytes(header, false);
                    this._access.flush();
                } catch (error) {
                    errors.push(toError(error));
                }
            }
            try {
                this._access.close();
            } catch (error) {
                errors.push(toError(error));
            }
            if (errors.length > 0) {
                this._failure = errors.length === 1 ?
                    errors[0] :
                    new AggregateError(errors, 'Failed to finalize import index writer');
                throw this._failure;
            }
        })();
        await this._closePromise;
        if (this._aborted) {
            const error = new Error('Import index writer was aborted');
            error.name = 'AbortError';
            throw error;
        }
    }

    /** Flushes any buffered bytes written so far without closing the handle. */
    async flush() {
        await this._enqueue(() => {
            if (!this._aborted && this._unflushedBytes > 0) {
                this._access.flush();
                this._unflushedBytes = 0;
            }
        });
    }

    /** @returns {Promise<void>} */
    async close() {
        await this._finish(false);
        if (this._aborted) {
            const error = new Error('Import index writer was aborted');
            error.name = 'AbortError';
            throw error;
        }
    }

    /** @returns {Promise<void>} */
    async abort() {
        await this._finish(true);
    }

    /**
     * @param {boolean} abort
     * @returns {Promise<void>}
     */
    _finish(abort) {
        if (this._closePromise !== null) { return this._closePromise; }
        this._closing = true;
        this._aborted = abort;
        this._closePromise = (async () => {
            await this._queue;
            this._closeYieldChannel();
            const errors = this._failure === null ? [] : [this._failure];
            if (!abort && errors.length === 0) {
                try {
                    this._access.flush();
                } catch (error) {
                    errors.push(toError(error));
                }
            }
            try {
                this._access.close();
            } catch (error) {
                errors.push(toError(error));
            }
            if (errors.length > 0) {
                this._failure = errors.length === 1 ?
                    errors[0] :
                    new AggregateError(errors, 'Failed to finalize import index writer');
                throw this._failure;
            }
        })();
        return this._closePromise;
    }

    /**
     * @param {number} value
     * @throws {RangeError} If the position is not a nonnegative safe integer.
     */
    _validatePosition(value) {
        if (!Number.isSafeInteger(value) || value < 0) { throw new RangeError('Invalid import index position'); }
    }

    /**
     * @param {number} length
     * @throws {RangeError} If the final position would overflow.
     */
    _validateWriteLength(length) {
        if (length > Number.MAX_SAFE_INTEGER - this._position) { throw new RangeError('Import index position overflow'); }
    }

    /**
     * @param {() => void|Promise<void>} operation
     * @param {boolean} [allowYield=true]
     * @returns {Promise<void>}
     */
    _enqueue(operation, allowYield = true) {
        if (this._failure !== null) { return Promise.reject(this._failure); }
        if (this._closing) { return Promise.reject(new Error('Import index writer is closed')); }
        const promise = this._queue.then(async () => {
            if (this._failure !== null) { throw this._failure; }
            try {
                // Charge only active writer work. Parser/compressor pauses and
                // waits for the queue must not force a timer after a tiny write.
                // Keep the accumulated budget across operations so a chain of
                // short writes still yields instead of starving other tasks.
                this._workStartedAt = safePerformance.now();
                await operation();
                if (allowYield) { await this._yieldIfNeeded(); }
            } catch (error) {
                this._failure = toError(error);
                throw this._failure;
            }
        });
        this._queue = promise.catch(() => {});
        return promise;
    }

    /**
     * @param {Uint8Array} bytes
     * @param {boolean} [allowYield=true]
     */
    async _writeBytes(bytes, allowYield = true) {
        this._validateWriteLength(bytes.byteLength);
        for (let offset = 0; offset < bytes.byteLength;) {
            const view = bytes.subarray(offset, Math.min(bytes.byteLength, offset + this._maxWriteBytes));
            const written = this._access.write(view, {at: this._position});
            if (!Number.isSafeInteger(written) || written <= 0 || written > view.byteLength) {
                throw new Error('Invalid import index write progress');
            }
            offset += written;
            this._position += written;
            if (this._position > this._knownSize) { this._knownSize = this._position; }
            this._unflushedBytes += written;
            if (this._periodicFlush && !this._closing && !this._aborted && this._unflushedBytes >= this._periodicFlushBytes) {
                // Persist bounded batches while parser workers can still make progress.
                // Successful close must also flush the final index header and tail.
                this._access.flush();
                this._unflushedBytes = 0;
            }
            if (allowYield && offset < bytes.byteLength) { await this._yieldIfNeeded(); }
        }
    }

    /** @returns {Promise<void>} */
    async _yieldIfNeeded() {
        const now = safePerformance.now();
        this._workElapsedMs += now - this._workStartedAt;
        this._workStartedAt = now;
        if (this._workElapsedMs < WRITE_TIME_BUDGET_MS) { return; }
        await this._yieldToNextTask();
        this._workElapsedMs = 0;
        this._workStartedAt = safePerformance.now();
    }

    /** @returns {Promise<void>} */
    _yieldToNextTask() {
        if (typeof MessageChannel !== 'function') {
            return new Promise((resolve) => { setTimeout(resolve, 0); });
        }
        if (this._yieldChannel === null) {
            try {
                this._yieldChannel = new MessageChannel();
                this._yieldChannel.port1.onmessage = () => {
                    const resolve = this._pendingYield;
                    this._pendingYield = null;
                    resolve?.();
                };
            } catch {
                this._yieldChannel = null;
                return new Promise((resolve) => { setTimeout(resolve, 0); });
            }
        }
        return new Promise((resolve) => {
            this._pendingYield = resolve;
            try {
                this._yieldChannel?.port2.postMessage(0);
            } catch {
                this._pendingYield = null;
                this._closeYieldChannel();
                setTimeout(resolve, 0);
            }
        });
    }

    /** Closes the per-writer task-yield channel after queued writes settle. */
    _closeYieldChannel() {
        if (this._yieldChannel === null) { return; }
        this._yieldChannel.port1.onmessage = null;
        this._yieldChannel.port1.close();
        this._yieldChannel.port2.close();
        this._yieldChannel = null;
    }
}
