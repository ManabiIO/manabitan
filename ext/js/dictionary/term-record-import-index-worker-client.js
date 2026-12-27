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

import {toError} from '../core/to-error.js';

const READY_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * @typedef {{id: number, name?: string, message?: string, stack?: string, errors?: SerializedIndexError[]}} SerializedIndexError
 */

/**
 * Preserve repeated failures and aggregate children across the worker boundary.
 * References also permit cyclic AggregateError values without recursive copies.
 * @param {unknown} value
 * @param {Map<Error, number>} ids
 * @param {Set<Error>} [seen]
 * @returns {SerializedIndexError}
 */
export function serializeImportIndexWorkerError(value, ids, seen = new Set()) {
    const error = toError(value);
    let id = ids.get(error);
    if (typeof id === 'undefined') {
        id = ids.size + 1;
        ids.set(error, id);
    }
    if (seen.has(error)) { return {id}; }
    seen.add(error);
    const result = {
        id,
        name: error.name,
        message: error.message,
        stack: error.stack,
    };
    return error instanceof AggregateError ?
        {...result, errors: error.errors.map((child) => serializeImportIndexWorkerError(child, ids, seen))} :
        result;
}

/**
 * @param {unknown} value
 * @param {Map<number, Error>} errors
 * @returns {Error}
 * @throws {TypeError} If the worker error is malformed.
 */
function deserializeImportIndexWorkerError(value, errors) {
    if (typeof value !== 'object' || value === null) { throw new TypeError('Invalid import index worker error'); }
    const data = /** @type {SerializedIndexError} */ (value);
    if (!Number.isSafeInteger(data.id) || data.id <= 0) { throw new TypeError('Invalid import index worker error'); }
    const previous = errors.get(data.id);
    if (typeof previous !== 'undefined') { return previous; }
    if (
        typeof data.name !== 'string' || typeof data.message !== 'string' ||
        (typeof data.errors !== 'undefined' && !Array.isArray(data.errors))
    ) {
        throw new TypeError('Invalid import index worker error');
    }
    let error;
    if (Array.isArray(data.errors)) {
        error = new AggregateError([], data.message);
    } else if (data.name === 'RangeError') {
        error = new RangeError(data.message);
    } else if (data.name === 'TypeError') {
        error = new TypeError(data.message);
    } else {
        error = new Error(data.message);
    }
    error.name = data.name;
    if (typeof data.stack === 'string') { error.stack = data.stack; }
    errors.set(data.id, error);
    if (error instanceof AggregateError && Array.isArray(data.errors)) {
        error.errors = data.errors.map((child) => deserializeImportIndexWorkerError(child, errors));
    }
    return error;
}

/**
 * Startup has no file handle or bytes, so a worker unavailable before readiness
 * can safely retain the established local synchronous/asynchronous opener.
 * @returns {Promise<ImportIndexWorkerClient|null>}
 */
export async function createImportIndexWorkerClient() {
    if (typeof Worker !== 'function') { return null; }
    let client;
    try {
        const worker = new Worker(new URL('term-record-import-index-worker.js', import.meta.url), {type: 'module'});
        client = new ImportIndexWorkerClient(worker);
        await client.ready;
        return client;
    } catch (_) {
        client?.dispose();
        return null;
    }
}

/** One import session owns this worker and every fresh sidecar opened in it. */
export class ImportIndexWorkerClient {
    /** @param {Worker} worker */
    constructor(worker) {
        /** @type {Worker} */
        this._worker = worker;
        /** @type {number} */
        this._nextRequestId = 1;
        /** @type {number} */
        this._nextWriterId = 1;
        /** @type {Error|null} */
        this._failure = null;
        /** @type {Map<number, Error>} */
        this._errors = new Map();
        /** @type {Map<number, {resolve: (value: unknown) => void, reject: (error: Error) => void, timeout: ReturnType<typeof setTimeout>, onReleased?: () => void}>} */
        this._pending = new Map();
        /** @type {() => void} */
        this._resolveReady = () => {};
        /** @type {(error: Error) => void} */
        this._rejectReady = () => {};
        /** @type {Promise<void>} */
        this.ready = new Promise((resolve, reject) => {
            this._resolveReady = resolve;
            this._rejectReady = reject;
        });
        void this.ready.catch(() => {});
        /** @type {ReturnType<typeof setTimeout>} */
        this._readyTimeout = setTimeout(() => {
            this._fail(new Error('Import index worker startup timed out'));
        }, READY_TIMEOUT_MS);
        worker.addEventListener('message', (event) => { this._onMessage(event); });
        worker.addEventListener('error', (event) => {
            this._fail(new Error(event.message || 'Import index worker failed'));
        });
        worker.addEventListener('messageerror', () => {
            this._fail(new Error('Import index worker returned an invalid message'));
        });
    }

    /**
     * Once this request is sent, an ambiguous failure cannot retry acquisition
     * locally: the worker may already have truncated the unpublished file.
     * @param {FileSystemFileHandle} fileHandle
     * @param {number} [periodicFlushBytes]
     * @param {number} [maxWriteBytes]
     * @returns {Promise<WorkerImportIndexWriter|null>}
     */
    async open(fileHandle, periodicFlushBytes, maxWriteBytes) {
        await this.ready;
        const writerId = this._nextWriterId++;
        const params = {
            fileHandle,
            ...(typeof periodicFlushBytes === 'number' ? {periodicFlushBytes} : {}),
            ...(typeof maxWriteBytes === 'number' ? {maxWriteBytes} : {}),
        };
        const status = await this.request(writerId, 'open', params);
        if (status === 'unsupported') { return null; }
        if (status !== 'opened') {
            const error = new Error('Import index worker returned invalid acquisition status');
            this._fail(error);
            throw error;
        }
        return new WorkerImportIndexWriter(this, writerId);
    }

    /**
     * Opens a strictly empty fresh file handle inside the worker without
     * truncating any existing bytes.
     * @param {FileSystemFileHandle} fileHandle
     * @param {{throwIfNonEmpty?: boolean, maxWriteBytes?: number, periodicFlush?: boolean, periodicFlushBytes?: number}} [options]
     * @returns {Promise<WorkerImportIndexWriter|null>}
     */
    async openStrictEmpty(fileHandle, {throwIfNonEmpty = true, maxWriteBytes = 16 * 1024 * 1024, periodicFlush = false, periodicFlushBytes = void 0} = {}) {
        await this.ready;
        const writerId = this._nextWriterId++;
        const status = await this.request(writerId, 'openStrictEmpty', {
            fileHandle,
            throwIfNonEmpty,
            maxWriteBytes,
            ...(periodicFlush ? {periodicFlush: true} : {}),
            ...(typeof periodicFlushBytes === 'number' ? {periodicFlushBytes} : {}),
        });
        if (status === 'unsupported' || status === 'non-empty') { return null; }
        if (status !== 'opened') {
            const error = new Error('Import index worker returned invalid acquisition status');
            this._fail(error);
            throw error;
        }
        return new WorkerImportIndexWriter(this, writerId);
    }

    /**
     * @param {number} writerId
     * @param {string} action
     * @param {Record<string, unknown>} [params]
     * @param {Transferable[]} [transfer]
     * @param {() => void} [onReleased]
     * @returns {Promise<unknown>}
     */
    request(writerId, action, params = {}, transfer = [], onReleased = void 0) {
        if (this._failure !== null) { return Promise.reject(this._failure); }
        const id = this._nextRequestId++;
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this._fail(new Error(`Import index worker request timed out: ${action}`));
            }, REQUEST_TIMEOUT_MS);
            this._pending.set(id, {resolve, reject, timeout, ...(typeof onReleased === 'function' ? {onReleased} : {})});
            try {
                this._worker.postMessage({id, writerId, action, ...params}, transfer);
            } catch (error) {
                this._fail(toError(error));
            }
        });
    }

    /**
     * Called only after store finalization/rollback has joined all writers.
     * Transport failure still reaches checkpoint restoration; termination is
     * never used as proof that a mutated file was successfully published.
     */
    dispose() {
        this._fail(new Error('Import index worker closed'));
    }

    /** @param {MessageEvent<unknown>} event */
    _onMessage(event) {
        if (this._failure !== null) { return; }
        const data = /** @type {{type?: unknown, id?: unknown, result?: unknown, error?: unknown, released?: unknown}} */ (event.data);
        if (typeof data !== 'object' || data === null) {
            this._fail(new Error('Import index worker returned an invalid message'));
            return;
        }
        if (data.type === 'ready') {
            clearTimeout(this._readyTimeout);
            this._resolveReady();
            return;
        }
        const pending = typeof data.id === 'number' ? this._pending.get(data.id) : void 0;
        if (typeof pending === 'undefined') {
            this._fail(new Error('Import index worker returned an unknown response'));
            return;
        }
        this._pending.delete(/** @type {number} */ (data.id));
        clearTimeout(pending.timeout);
        if (data.released === true) {
            pending.onReleased?.();
        }
        if (typeof data.error !== 'undefined') {
            try {
                pending.reject(deserializeImportIndexWorkerError(data.error, this._errors));
            } catch (error) {
                const failure = toError(error);
                pending.reject(failure);
                this._fail(failure);
            }
        } else {
            pending.resolve(data.result);
        }
    }

    /** @param {Error} error */
    _fail(error) {
        if (this._failure !== null) { return; }
        this._failure = error;
        clearTimeout(this._readyTimeout);
        this._rejectReady(error);
        this._worker.terminate();
        for (const {reject, timeout} of this._pending.values()) {
            clearTimeout(timeout);
            reject(error);
        }
        this._pending.clear();
    }
}

/**
 * @param {unknown} view
 * @returns {view is Uint8Array}
 */
function isTransferableOwnedBuffer(view) {
    if (!(view instanceof Uint8Array) || !(view.buffer instanceof ArrayBuffer)) { return false; }
    const buffer = /** @type {ArrayBuffer & {resizable?: boolean, detached?: boolean}} */ (view.buffer);
    return (
        buffer.resizable !== true &&
        buffer.detached !== true &&
        view.byteOffset === 0 &&
        view.byteLength === buffer.byteLength
    );
}

/** Ordered proxy; only writeOwnedChunks and finalizeWithOwnedHeader consume input buffers. */
export class WorkerImportIndexWriter {
    /**
     * @param {ImportIndexWorkerClient} client
     * @param {number} writerId
     */
    constructor(client, writerId) {
        /** @type {ImportIndexWorkerClient} */
        this._client = client;
        /** @type {number} */
        this._writerId = writerId;
        /** @type {Promise<void>} */
        this._queue = Promise.resolve();
        /** @type {Error|null} */
        this._failure = null;
        /** @type {boolean} */
        this._closing = false;
        /** @type {boolean} */
        this._aborted = false;
        /** @type {Promise<void>|null} */
        this._closePromise = null;
        /** @type {number} */
        this._position = 0;
        /** @type {boolean} */
        this._handleReleased = false;
    }

    /** @returns {number} */
    get position() {
        return this._position;
    }

    /** @returns {boolean} */
    get handleReleased() {
        return this._handleReleased;
    }

    /** @param {number} offset */
    async seek(offset) {
        this._validatePosition(offset);
        await this._enqueue('seek', {offset}, [], () => { this._position = offset; });
    }

    /** @param {number} size */
    async truncate(size) {
        this._validatePosition(size);
        await this._enqueue('truncate', {size}, [], () => { this._position = Math.min(this._position, size); });
    }

    /** @param {Uint8Array} bytes */
    async write(bytes) {
        if (!(bytes instanceof Uint8Array)) { throw new TypeError('Import index write requires Uint8Array'); }
        await this.writeOwnedChunks([Uint8Array.from(bytes)]);
    }

    /** @param {Uint8Array[]} chunks */
    async writeChunks(chunks) {
        if (!Array.isArray(chunks)) { throw new TypeError('Import index chunks must be an array'); }
        const copies = chunks.map((chunk) => {
            if (!(chunk instanceof Uint8Array)) { throw new TypeError('Import index chunk requires Uint8Array'); }
            return Uint8Array.from(chunk);
        });
        await this.writeOwnedChunks(copies);
    }

    /**
     * The store transfers only fresh complete index chunks produced by its
     * private encoder. Parser views and ordinary caller buffers never enter
     * this method. Its promise settles after the worker stops using the bytes.
     * @param {Uint8Array[]} chunks
     * @param {boolean} [allowYield=true]
     */
    async writeOwnedChunks(chunks, allowYield = true) {
        if (!Array.isArray(chunks)) { throw new TypeError('Import index chunks must be an array'); }
        const owned = [...chunks];
        /** @type {Set<ArrayBuffer>} */
        const buffers = new Set();
        let length = 0;
        for (const chunk of owned) {
            if (!isTransferableOwnedBuffer(chunk) || buffers.has(chunk.buffer)) {
                throw new TypeError('Import index transfer requires independently owned complete buffers');
            }
            buffers.add(chunk.buffer);
            length += chunk.byteLength;
            if (!Number.isSafeInteger(length)) { throw new RangeError('Import index chunk length overflow'); }
        }
        await this._enqueue('writeChunks', {chunks: owned, allowYield}, [...buffers], () => { this._position += length; });
    }

    /**
     * Transfers ownership of complete chunk buffers to the writer and receives
     * the same buffers back zero-copy after `write()` completes.
     * @param {Uint8Array[]} chunks
     * @param {boolean} [allowYield=true]
     * @returns {Promise<Uint8Array[]>}
     */
    async writeOwnedChunksAndReturn(chunks, allowYield = true) {
        if (!Array.isArray(chunks)) { throw new TypeError('Import index chunks must be an array'); }
        const owned = [...chunks];
        /** @type {Set<ArrayBuffer>} */
        const buffers = new Set();
        let length = 0;
        for (const chunk of owned) {
            if (!isTransferableOwnedBuffer(chunk) || buffers.has(chunk.buffer)) {
                throw new TypeError('Import index transfer requires independently owned complete buffers');
            }
            buffers.add(chunk.buffer);
            length += chunk.byteLength;
            if (!Number.isSafeInteger(length)) { throw new RangeError('Import index chunk length overflow'); }
        }
        const raw = await this._enqueueWithResult('writeChunks', {chunks: owned, allowYield, returnBuffers: true}, [...buffers], () => { this._position += length; });
        return extractReturnedChunks(raw, length);
    }

    /**
     * Atomically ensures file size >= `minSize` (when > 0), seeks to `offset`,
     * and transfers ownership of `chunks` inside a single worker RPC round-trip.
     * @param {number} offset
     * @param {Uint8Array[]} chunks
     * @param {number} [minSize=0]
     * @param {boolean} [allowYield=true]
     */
    async writeOwnedChunksAt(offset, chunks, minSize = 0, allowYield = true) {
        this._validatePosition(offset);
        if (minSize > 0) { this._validatePosition(minSize); }
        if (!Array.isArray(chunks)) { throw new TypeError('Import index chunks must be an array'); }
        const owned = [...chunks];
        /** @type {Set<ArrayBuffer>} */
        const buffers = new Set();
        let length = 0;
        for (const chunk of owned) {
            if (!isTransferableOwnedBuffer(chunk) || buffers.has(chunk.buffer)) {
                throw new TypeError('Import index transfer requires independently owned complete buffers');
            }
            buffers.add(chunk.buffer);
            length += chunk.byteLength;
            if (!Number.isSafeInteger(length)) { throw new RangeError('Import index chunk length overflow'); }
        }
        await this._enqueue('writeAt', {offset, chunks: owned, minSize, allowYield}, [...buffers], () => { this._position = offset + length; });
    }

    /**
     * Optionally truncates to `truncateSize`, writes the finalized header at
     * offset 0, flushes, and closes the remote worker handle in a single RPC
     * round-trip without detaching `header`.
     * @param {Uint8Array} header
     * @param {number} [truncateSize=-1]
     * @returns {Promise<void>}
     */
    async finalizeWithHeader(header, truncateSize = -1) {
        if (!(header instanceof Uint8Array)) { throw new TypeError('Import index header requires Uint8Array'); }
        const buffer = /** @type {ArrayBufferLike & {detached?: boolean}} */ (header.buffer);
        if (buffer.detached === true) { throw new TypeError('Import index header buffer is detached'); }
        await this._finalizeWithPreparedHeader(Uint8Array.from(header), truncateSize);
    }

    /**
     * Transfers ownership of a freshly allocated header buffer, optionally
     * truncates to `truncateSize`, writes the header at offset 0, flushes, and
     * closes the remote worker handle in a single RPC.
     * @param {Uint8Array} header
     * @param {number} [truncateSize=-1]
     * @returns {Promise<void>}
     */
    async finalizeWithOwnedHeader(header, truncateSize = -1) {
        if (!isTransferableOwnedBuffer(header)) {
            throw new TypeError('Import index header transfer requires an independently owned complete buffer');
        }
        await this._finalizeWithPreparedHeader(header, truncateSize);
    }

    /**
     * Transfers ownership of trailing chunks, writes them, flushes, closes the
     * remote worker handle, and receives the same buffers back zero-copy.
     * @param {Uint8Array[]} chunks
     * @param {boolean} [allowYield=false]
     * @returns {Promise<Uint8Array[]>}
     */
    async finalizeWithOwnedChunksAndReturn(chunks, allowYield = false) {
        let expectedLength = 0;
        if (Array.isArray(chunks)) {
            for (const chunk of chunks) {
                expectedLength += chunk.byteLength;
            }
        }
        const raw = await this._finalizeWithOwnedChunksInternal(chunks, allowYield, true);
        return extractReturnedChunks(raw, expectedLength);
    }

    /**
     * Transfers ownership of trailing chunks, writes them, flushes, and closes
     * the remote worker handle in a single RPC round-trip.
     * @param {Uint8Array[]} chunks
     * @param {boolean} [allowYield=false]
     * @returns {Promise<void>}
     * @throws {TypeError} If chunks are not independently owned transferable buffers.
     * @throws {RangeError} If total chunk length overflows safe integers.
     * @throws {Error} If the writer is already closed or aborted.
     */
    async finalizeWithOwnedChunks(chunks, allowYield = false) {
        await this._finalizeWithOwnedChunksInternal(chunks, allowYield, false);
    }

    /**
     * @param {Uint8Array[]} chunks
     * @param {boolean} allowYield
     * @param {boolean} returnBuffers
     * @returns {Promise<unknown>}
     */
    async _finalizeWithOwnedChunksInternal(chunks, allowYield, returnBuffers) {
        if (!Array.isArray(chunks)) { throw new TypeError('Import index chunks must be an array'); }
        const owned = [...chunks];
        /** @type {Set<ArrayBuffer>} */
        const buffers = new Set();
        let length = 0;
        for (const chunk of owned) {
            if (!isTransferableOwnedBuffer(chunk) || buffers.has(chunk.buffer)) {
                throw new TypeError('Import index transfer requires independently owned complete buffers');
            }
            buffers.add(chunk.buffer);
            length += chunk.byteLength;
            if (!Number.isSafeInteger(length)) { throw new RangeError('Import index chunk length overflow'); }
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
        this._aborted = false;
        /** @type {unknown} */
        let finalResult = void 0;
        const params = returnBuffers ? {chunks: owned, allowYield, returnBuffers: true} : {chunks: owned, allowYield};
        const finalizing = this._client.request(
            this._writerId,
            'finalizeWithChunks',
            params,
            [...buffers],
            () => { this._handleReleased = true; },
        );
        void finalizing.catch(() => {});
        this._closePromise = (async () => {
            await this._queue;
            try {
                finalResult = await finalizing;
                this._position += length;
                if (this._failure !== null) { throw this._failure; }
            } catch (error) {
                const failure = toError(error);
                const previous = this._failure;
                const additionalFailure = previous !== null && previous !== failure && !(failure instanceof AggregateError && failure.errors.includes(previous));
                this._failure = additionalFailure ?
                    new AggregateError([previous, failure], 'Failed to finalize import index writer') :
                    failure;
                throw this._failure;
            }
        })();
        await this._closePromise;
        return finalResult;
    }

    /**
     * Transfers ownership of trailing chunks and a freshly allocated header buffer,
     * writes the chunks, writes the header at offset 0, flushes, and closes the
     * remote worker handle in a single RPC round-trip.
     * @param {Uint8Array[]} chunks
     * @param {Uint8Array} header
     * @param {boolean} [allowYield=false]
     * @returns {Promise<void>}
     */
    async finalizeWithOwnedChunksAndHeader(chunks, header, allowYield = false) {
        if (!Array.isArray(chunks)) { throw new TypeError('Import index chunks must be an array'); }
        if (!isTransferableOwnedBuffer(header)) {
            throw new TypeError('Import index header transfer requires an independently owned complete buffer');
        }
        const owned = [...chunks];
        /** @type {Set<ArrayBuffer>} */
        const buffers = new Set([header.buffer]);
        let length = 0;
        for (const chunk of owned) {
            if (!isTransferableOwnedBuffer(chunk) || buffers.has(chunk.buffer)) {
                throw new TypeError('Import index transfer requires independently owned complete buffers');
            }
            buffers.add(chunk.buffer);
            length += chunk.byteLength;
            if (!Number.isSafeInteger(length)) { throw new RangeError('Import index chunk length overflow'); }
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
        this._aborted = false;
        const finalizing = this._client.request(
            this._writerId,
            'finalizeWithChunksAndHeader',
            {chunks: owned, header, allowYield},
            [...buffers],
        );
        void finalizing.catch(() => {});
        this._closePromise = (async () => {
            await this._queue;
            try {
                await finalizing;
                if (this._failure !== null) { throw this._failure; }
            } catch (error) {
                const failure = toError(error);
                const previous = this._failure;
                const additionalFailure = previous !== null && previous !== failure && !(failure instanceof AggregateError && failure.errors.includes(previous));
                this._failure = additionalFailure ?
                    new AggregateError([previous, failure], 'Failed to finalize import index writer') :
                    failure;
                throw this._failure;
            }
        })();
        await this._closePromise;
    }

    /**
     * @param {Uint8Array} ownedHeader
     * @param {number} [truncateSize=-1]
     * @returns {Promise<void>}
     */
    async _finalizeWithPreparedHeader(ownedHeader, truncateSize = -1) {
        if (truncateSize !== -1) { this._validatePosition(truncateSize); }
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
        this._aborted = false;
        const params = truncateSize >= 0 ? {header: ownedHeader, truncateSize} : {header: ownedHeader};
        const finalizing = this._client.request(this._writerId, 'finalizeWithHeader', params, [ownedHeader.buffer]);
        void finalizing.catch(() => {});
        this._closePromise = (async () => {
            await this._queue;
            try {
                await finalizing;
                if (this._failure !== null) { throw this._failure; }
            } catch (error) {
                const failure = toError(error);
                const previous = this._failure;
                const additionalFailure = previous !== null && previous !== failure && !(failure instanceof AggregateError && failure.errors.includes(previous));
                this._failure = additionalFailure ?
                    new AggregateError([previous, failure], 'Failed to finalize import index writer') :
                    failure;
                throw this._failure;
            }
        })();
        await this._closePromise;
    }

    /**
     * Attaches a direct MessagePort for worker-to-worker `writeAt` range delivery.
     * @param {MessagePort} port
     * @param {number} minOffset
     * @param {number} maxEnd
     * @returns {Promise<void>}
     */
    async attachDirectWritePort(port, minOffset, maxEnd) {
        if (!(port instanceof MessagePort)) { throw new TypeError('Direct import index port requires MessagePort'); }
        this._validatePosition(minOffset);
        this._validatePosition(maxEnd);
        if (maxEnd < minOffset) { throw new RangeError('Invalid direct import index port bounds'); }
        await this._enqueue('attachDirectWritePort', {port, minOffset, maxEnd}, [port]);
    }

    /**
     * Waits until the attached direct-write port has received and completed at
     * least `expectedCount` writes, returning the writer's known file size.
     * @param {number} expectedCount
     * @returns {Promise<{knownSize: number}>}
     */
    async drainDirectWrites(expectedCount) {
        if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) {
            throw new RangeError('Invalid direct import index expected write count');
        }
        if (this._failure !== null) { throw this._failure; }
        if (this._closing) { throw new Error('Import index writer is closed'); }
        const promise = this._client.request(this._writerId, 'drainDirectWrites', {expectedCount})
            .then((raw) => {
                const knownSize = raw !== null && typeof raw === 'object' ? /** @type {unknown} */ (Reflect.get(raw, 'knownSize')) : void 0;
                if (typeof knownSize !== 'number' || !Number.isSafeInteger(knownSize) || knownSize < 0) {
                    throw new Error('Import index worker returned invalid direct write drain result');
                }
                return {knownSize};
            }, (error) => {
                this._failure = toError(error);
                throw this._failure;
            });
        void promise.catch(() => {});
        this._queue = this._queue.then(() => promise).then(() => {}, () => {});
        return await promise;
    }

    /** @returns {Promise<void>} */
    async flush() {
        await this._enqueue('flush', {});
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
        // Messages already admitted above precede this one on the same port.
        // Send abort before joining acknowledgements so the worker can suppress
        // later periodic flushes while its existing queue drains.
        const closing = this._client.request(
            this._writerId,
            abort ? 'abort' : 'close',
            {},
            [],
            () => { this._handleReleased = true; },
        );
        void closing.catch(() => {});
        this._closePromise = (async () => {
            await this._queue;
            try {
                await closing;
                this._handleReleased = true;
                if (this._failure !== null) { throw this._failure; }
            } catch (error) {
                const failure = toError(error);
                const previous = this._failure;
                const additionalFailure = previous !== null && previous !== failure && !(failure instanceof AggregateError && failure.errors.includes(previous));
                this._failure = additionalFailure ?
                    new AggregateError([previous, failure], 'Failed to finalize import index writer') :
                    failure;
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
     * @param {string} action
     * @param {Record<string, unknown>} params
     * @param {Transferable[]} [transfer]
     * @param {() => void} [onSuccess]
     * @returns {Promise<void>}
     */
    async _enqueue(action, params, transfer = [], onSuccess = void 0) {
        await this._enqueueWithResult(action, params, transfer, onSuccess);
    }

    /**
     * @param {string} action
     * @param {Record<string, unknown>} params
     * @param {Transferable[]} [transfer]
     * @param {() => void} [onSuccess]
     * @returns {Promise<unknown>}
     */
    _enqueueWithResult(action, params, transfer = [], onSuccess = void 0) {
        if (this._failure !== null) { return Promise.reject(this._failure); }
        if (this._closing) { return Promise.reject(new Error('Import index writer is closed')); }
        const promise = this._client.request(this._writerId, action, params, transfer)
            .then((result) => {
                onSuccess?.();
                return result;
            }, (error) => {
                this._failure = toError(error);
                throw this._failure;
            });
        // The remote writer orders execution. Track every acknowledgement for
        // local close/abort without retaining transferred bytes until a later
        // local turn, or delaying abort behind the operation it must join.
        void promise.catch(() => {});
        this._queue = this._queue.then(() => promise).then(() => {}, () => {});
        return promise;
    }
}

/**
 * Validates chunk buffers returned from the writer worker after a write.
 * @param {unknown} raw
 * @param {number} expectedLength
 * @returns {Uint8Array[]}
 */
function extractReturnedChunks(raw, expectedLength) {
    if (raw === null || typeof raw !== 'object') { return []; }
    const returned = /** @type {unknown} */ (Reflect.get(raw, 'returnedChunks'));
    if (!Array.isArray(returned) || returned.length === 0) { return []; }
    /** @type {Uint8Array[]} */
    const result = [];
    let total = 0;
    for (const item of returned) {
        if (!(item instanceof Uint8Array)) { return []; }
        total += item.byteLength;
        result.push(item);
    }
    return total === expectedLength ? result : [];
}
