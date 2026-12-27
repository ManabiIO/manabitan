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
import {openStrictEmptySyncWriter, openSyncImportIndexWriter} from './term-record-import-index-writer.js';
import {serializeImportIndexWorkerError} from './term-record-import-index-worker-client.js';

/** @type {Map<number, import('./term-record-import-index-writer.js').SyncImportIndexWriter>} */
const writers = new Map();
/** @type {Map<number, () => boolean>} */
const writerReleaseChecks = new Map();
/** @type {Map<number, {ports: Set<MessagePort>, minOffset: number, maxEnd: number, receivedCount: number, endCount: number, primaryEnded: boolean, openSubPorts: number, error: Error|null, drainWaiters: Array<{expectedCount: number, resolve: () => void, reject: (error: Error) => void}>}>} */
const directPorts = new Map();
/** @type {Set<number>} */
const opening = new Set();
/** @type {Map<Error, number>} */
const errors = new Map();

/**
 * Closes and detaches any direct-write MessagePorts associated with `writerId`.
 * @param {number} writerId
 * @param {Error|null} [abortError=null]
 */
function closeDirectPort(writerId, abortError = null) {
    const state = directPorts.get(writerId);
    if (typeof state === 'undefined') { return; }
    directPorts.delete(writerId);
    for (const port of state.ports) {
        port.onmessage = null;
        try { port.close(); } catch (_) { /* ignore */ }
    }
    state.ports.clear();
    const waiters = state.drainWaiters.splice(0);
    for (const waiter of waiters) {
        if (abortError !== null) {
            waiter.reject(abortError);
        } else {
            waiter.resolve();
        }
    }
}

self.addEventListener('message', (event) => { void handleRequest(event.data); });
self.postMessage({type: 'ready'});

/**
 * Collects transferable complete buffers so written chunks can be returned
 * zero-copy after `SyncAccessHandle.write()` without cloning.
 * @param {Uint8Array[]} chunks
 * @returns {{returnedChunks: Uint8Array[], transfer: ArrayBuffer[]}|null}
 */
function collectReturnableChunks(chunks) {
    /** @type {Uint8Array[]} */
    const returnedChunks = [];
    /** @type {Set<ArrayBuffer>} */
    const seen = new Set();
    for (const chunk of chunks) {
        if (!(chunk instanceof Uint8Array) || !(chunk.buffer instanceof ArrayBuffer)) {
            return null;
        }
        const buffer = /** @type {ArrayBuffer & {resizable?: boolean, detached?: boolean}} */ (chunk.buffer);
        if (
            buffer.resizable === true ||
            buffer.detached === true ||
            chunk.byteOffset !== 0 ||
            chunk.byteLength !== buffer.byteLength ||
            seen.has(buffer)
        ) {
            return null;
        }
        seen.add(buffer);
        returnedChunks.push(chunk);
    }
    return {returnedChunks, transfer: [...seen]};
}

/** @param {unknown} value */
async function handleRequest(value) {
    const data = /** @type {{id?: unknown, writerId?: unknown, action?: unknown, fileHandle?: unknown, chunks?: unknown, header?: unknown, offset?: unknown, minSize?: unknown, size?: unknown, truncateSize?: unknown, port?: unknown, minOffset?: unknown, maxEnd?: unknown, expectedCount?: unknown, periodicFlush?: unknown, periodicFlushBytes?: unknown, allowYield?: unknown, returnBuffers?: unknown, throwIfNonEmpty?: unknown, maxWriteBytes?: unknown}} */ (value);
    const id = typeof data?.id === 'number' ? data.id : -1;
    /** @type {(() => boolean)|null} */
    let releaseCheck = null;
    /** @type {Transferable[]} */
    let resultTransfer = [];
    try {
        const writerId = data.writerId;
        if (
            !Number.isSafeInteger(id) || id <= 0 || typeof writerId !== 'number' ||
            !Number.isSafeInteger(writerId) || writerId <= 0
        ) {
            throw new TypeError('Invalid import index worker request');
        }
        let result;
        if (data.action === 'open') {
            if (writers.has(writerId) || opening.has(writerId)) { throw new Error('Import index writer already exists'); }
            if (typeof data.fileHandle !== 'object' || data.fileHandle === null) { throw new TypeError('Missing import index file handle'); }
            opening.add(writerId);
            try {
                const periodicFlushBytes = typeof data.periodicFlushBytes === 'number' ? data.periodicFlushBytes : void 0;
                const maxWriteBytes = typeof data.maxWriteBytes === 'number' ? data.maxWriteBytes : void 0;
                const writer = await openSyncImportIndexWriter(
                    /** @type {Parameters<typeof openSyncImportIndexWriter>[0]} */ (data.fileHandle),
                    true,
                    periodicFlushBytes,
                    maxWriteBytes,
                );
                if (writer === null) {
                    result = 'unsupported';
                } else {
                    writers.set(writerId, writer);
                    result = 'opened';
                }
            } finally {
                opening.delete(writerId);
            }
        } else if (data.action === 'openStrictEmpty') {
            if (writers.has(writerId) || opening.has(writerId)) { throw new Error('Import index writer already exists'); }
            if (typeof data.fileHandle !== 'object' || data.fileHandle === null) { throw new TypeError('Missing import index file handle'); }
            opening.add(writerId);
            try {
                const throwIfNonEmpty = data.throwIfNonEmpty !== false;
                const maxWriteBytes = typeof data.maxWriteBytes === 'number' ? data.maxWriteBytes : void 0;
                const periodicFlush = data.periodicFlush === true;
                const periodicFlushBytes = typeof data.periodicFlushBytes === 'number' ? data.periodicFlushBytes : void 0;
                const opened = await openStrictEmptySyncWriter(
                    /** @type {Parameters<typeof openStrictEmptySyncWriter>[0]} */ (data.fileHandle),
                    {throwIfNonEmpty, maxWriteBytes, periodicFlush, periodicFlushBytes},
                );
                if (opened.status === 'opened') {
                    writers.set(writerId, opened.writer);
                    writerReleaseChecks.set(writerId, opened.isReleased);
                    result = 'opened';
                } else {
                    result = opened.status;
                }
            } finally {
                opening.delete(writerId);
            }
        } else {
            const writer = writers.get(writerId);
            if (typeof writer === 'undefined') { throw new Error('Import index writer is unavailable'); }
            switch (data.action) {
                case 'writeChunks': {
                    const chunks = /** @type {Uint8Array[]} */ (data.chunks);
                    await writer.writeChunks(chunks, data.allowYield !== false);
                    if (data.returnBuffers === true) {
                        const returnable = collectReturnableChunks(chunks);
                        if (returnable !== null) {
                            result = {returnedChunks: returnable.returnedChunks};
                            resultTransfer = returnable.transfer;
                        }
                    }
                    break;
                }
                case 'writeAt':
                    await writer.writeChunksAt(
                        /** @type {number} */ (data.offset),
                        /** @type {Uint8Array[]} */ (data.chunks),
                        typeof data.minSize === 'number' ? data.minSize : 0,
                        data.allowYield !== false,
                    );
                    break;
                case 'attachDirectWritePort': {
                    const port = data.port;
                    const minOffset = data.minOffset;
                    const maxEnd = data.maxEnd;
                    if (
                        !(port instanceof MessagePort) ||
                        typeof minOffset !== 'number' || !Number.isSafeInteger(minOffset) || minOffset < 0 ||
                        typeof maxEnd !== 'number' || !Number.isSafeInteger(maxEnd) || maxEnd < minOffset ||
                        directPorts.has(writerId)
                    ) {
                        if (port instanceof MessagePort) {
                            try { port.close(); } catch (_) { /* ignore */ }
                        }
                        throw new TypeError('Invalid direct import index write port attachment');
                    }
                    /** @type {{ports: Set<MessagePort>, subPortsById: Map<number, MessagePort>, minOffset: number, maxEnd: number, appendCursor: number, receivedCount: number, endCount: number, primaryEnded: boolean, openSubPorts: number, error: Error|null, drainWaiters: Array<{expectedCount: number, resolve: () => void, reject: (error: Error) => void}>}} */
                    const state = {
                        ports: new Set([port]),
                        subPortsById: new Map(),
                        minOffset,
                        maxEnd,
                        appendCursor: minOffset,
                        receivedCount: 0,
                        endCount: -1,
                        primaryEnded: false,
                        openSubPorts: 0,
                        error: null,
                        drainWaiters: [],
                    };
                    directPorts.set(writerId, state);
                    const detachSubPort = (/** @type {MessagePort} */ subPort, /** @type {number|null} */ subPortId = null) => {
                        subPort.onmessage = null;
                        try { subPort.close(); } catch (_) { /* ignore */ }
                        if (subPortId !== null && state.subPortsById.get(subPortId) === subPort) {
                            state.subPortsById.delete(subPortId);
                        } else if (state.subPortsById.size > 0) {
                            for (const [entryId, entry] of state.subPortsById) {
                                if (entry === subPort) {
                                    state.subPortsById.delete(entryId);
                                    break;
                                }
                            }
                        }
                        if (state.ports.delete(subPort)) {
                            state.openSubPorts = Math.max(0, state.openSubPorts - 1);
                        }
                    };
                    const notifyWaiters = () => {
                        for (let i = state.drainWaiters.length - 1; i >= 0; --i) {
                            const waiter = state.drainWaiters[i];
                            if (
                                state.error !== null ||
                                state.receivedCount >= waiter.expectedCount ||
                                (state.primaryEnded && state.openSubPorts === 0)
                            ) {
                                state.drainWaiters.splice(i, 1);
                                waiter.resolve();
                            }
                        }
                    };
                    /**
                     * @param {MessagePort} targetPort
                     * @param {boolean} isPrimary
                     */
                    const attachPortHandlers = (targetPort, isPrimary) => {
                        targetPort.onmessage = (event) => {
                            const raw = /** @type {unknown} */ (event.data);
                            if (raw === null || typeof raw !== 'object') {
                                state.error ??= new TypeError('Invalid direct import index write message');
                                notifyWaiters();
                                return;
                            }
                            const msgType = /** @type {unknown} */ (Reflect.get(raw, 'type'));
                            if (msgType === 'appendChunks') {
                                const requestId = /** @type {unknown} */ (Reflect.get(raw, 'requestId'));
                                const rawChunks = /** @type {unknown} */ (Reflect.get(raw, 'chunks'));
                                const hasValidId = typeof requestId === 'number' && Number.isSafeInteger(requestId);
                                /** @type {Uint8Array[]} */
                                const typedChunks = [];
                                let totalBytes = 0;
                                let valid = hasValidId && Array.isArray(rawChunks) && rawChunks.length > 0;
                                if (valid && Array.isArray(rawChunks)) {
                                    for (let i = 0; i < rawChunks.length; ++i) {
                                        const item = /** @type {unknown} */ (rawChunks[i]);
                                        if (!(item instanceof Uint8Array) || item.byteLength <= 0) {
                                            valid = false;
                                            break;
                                        }
                                        typedChunks.push(item);
                                        totalBytes += item.byteLength;
                                    }
                                }
                                if (
                                    !valid ||
                                    totalBytes <= 0 ||
                                    !Number.isSafeInteger(totalBytes) ||
                                    state.appendCursor < state.minOffset ||
                                    state.appendCursor + totalBytes > state.maxEnd
                                ) {
                                    const err = new RangeError('Invalid direct import index append range');
                                    state.error ??= err;
                                    if (hasValidId) {
                                        try { targetPort.postMessage({type: 'appendChunks-error', requestId, error: err.message}); } catch (_) { /* ignore */ }
                                    }
                                    notifyWaiters();
                                    return;
                                }
                                const assignedOffset = state.appendCursor;
                                state.appendCursor = assignedOffset + totalBytes;
                                ++state.receivedCount;
                                try {
                                    targetPort.postMessage({
                                        type: 'appendChunks-ack',
                                        requestId,
                                        offset: assignedOffset - state.minOffset,
                                        byteLength: totalBytes,
                                    });
                                } catch (_) { /* ignore */ }
                                void writer.writeChunksAt(assignedOffset, typedChunks, 0, false).catch((error) => {
                                    state.error ??= toError(error);
                                    notifyWaiters();
                                });
                                notifyWaiters();
                                return;
                            }
                            if (msgType === 'writeAt') {
                                const offset = /** @type {unknown} */ (Reflect.get(raw, 'offset'));
                                const chunk = /** @type {unknown} */ (Reflect.get(raw, 'chunk'));
                                const rawMinSize = /** @type {unknown} */ (Reflect.get(raw, 'minSize'));
                                const minSize = typeof rawMinSize === 'number' ? rawMinSize : 0;
                                if (
                                    typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < state.minOffset ||
                                    !(chunk instanceof Uint8Array) || chunk.byteLength <= 0 ||
                                    offset + chunk.byteLength > state.maxEnd ||
                                    !Number.isSafeInteger(minSize) || (minSize !== 0 && (minSize < state.minOffset || minSize > state.maxEnd))
                                ) {
                                    state.error ??= new RangeError('Invalid direct import index write range');
                                    notifyWaiters();
                                    return;
                                }
                                ++state.receivedCount;
                                void writer.writeChunksAt(offset, [chunk], minSize, false).catch((error) => {
                                    state.error ??= toError(error);
                                    notifyWaiters();
                                });
                                notifyWaiters();
                                return;
                            }
                            if (isPrimary && msgType === 'attach-sub-port') {
                                const subPort = /** @type {unknown} */ (Reflect.get(raw, 'port'));
                                const rawSubPortId = /** @type {unknown} */ (Reflect.get(raw, 'subPortId'));
                                if (!(subPort instanceof MessagePort)) {
                                    state.error ??= new TypeError('Invalid direct import index sub-port');
                                    notifyWaiters();
                                    return;
                                }
                                state.ports.add(subPort);
                                if (typeof rawSubPortId === 'number' && Number.isSafeInteger(rawSubPortId) && rawSubPortId >= 0) {
                                    state.subPortsById.set(rawSubPortId, subPort);
                                }
                                ++state.openSubPorts;
                                attachPortHandlers(subPort, false);
                                subPort.start?.();
                                return;
                            }
                            if (isPrimary && msgType === 'detach-sub-port') {
                                const rawSubPortId = /** @type {unknown} */ (Reflect.get(raw, 'subPortId'));
                                if (typeof rawSubPortId === 'number' && Number.isSafeInteger(rawSubPortId) && rawSubPortId >= 0) {
                                    const subPort = state.subPortsById.get(rawSubPortId);
                                    if (typeof subPort !== 'undefined') {
                                        detachSubPort(subPort, rawSubPortId);
                                        notifyWaiters();
                                    }
                                }
                                return;
                            }
                            if (!isPrimary && msgType === 'direct-sub-port-end') {
                                detachSubPort(targetPort);
                                notifyWaiters();
                                return;
                            }
                            if (isPrimary && msgType === 'direct-write-end') {
                                const rawCount = /** @type {unknown} */ (Reflect.get(raw, 'count'));
                                const abortSubPorts = Reflect.get(raw, 'abortSubPorts') === true;
                                state.endCount = (typeof rawCount === 'number' && Number.isSafeInteger(rawCount) && rawCount >= 0) ?
                                    rawCount :
                                    state.receivedCount;
                                state.primaryEnded = true;
                                targetPort.onmessage = null;
                                try { targetPort.close(); } catch (_) { /* ignore */ }
                                state.ports.delete(targetPort);
                                if (abortSubPorts) {
                                    for (const subPort of state.ports) {
                                        detachSubPort(subPort);
                                    }
                                    state.subPortsById.clear();
                                    state.openSubPorts = 0;
                                }
                                notifyWaiters();
                            }
                        };
                    };
                    attachPortHandlers(port, true);
                    port.start?.();
                    break;
                }
                case 'drainDirectWrites': {
                    const expectedCount = data.expectedCount;
                    if (typeof expectedCount !== 'number' || !Number.isSafeInteger(expectedCount) || expectedCount < 0) {
                        throw new TypeError('Invalid direct import index expected write count');
                    }
                    if (expectedCount === 0) {
                        const existingError = directPorts.get(writerId)?.error ?? null;
                        closeDirectPort(writerId);
                        if (existingError !== null) { throw existingError; }
                        await writer.waitQueued();
                        result = {knownSize: writer.knownSize};
                        break;
                    }
                    const state = directPorts.get(writerId);
                    if (typeof state === 'undefined') {
                        throw new Error('Direct import index write port is unavailable');
                    }
                    while (
                        state.error === null &&
                        state.receivedCount < expectedCount &&
                        !(state.primaryEnded && state.openSubPorts === 0)
                    ) {
                        await new Promise((resolve, reject) => {
                            state.drainWaiters.push({expectedCount, resolve: () => resolve(void 0), reject});
                        });
                    }
                    closeDirectPort(writerId);
                    if (state.error !== null) { throw state.error; }
                    if (state.receivedCount < expectedCount) {
                        throw new Error('Direct import index write stream ended before all expected ranges arrived');
                    }
                    await writer.waitQueued();
                    result = {knownSize: writer.knownSize};
                    break;
                }
                case 'finalizeWithHeader':
                    if (!(data.header instanceof Uint8Array)) {
                        throw new TypeError('Import index header requires Uint8Array');
                    }
                    try {
                        closeDirectPort(writerId, new Error('Import index writer closed'));
                        const truncateSize = typeof data.truncateSize === 'number' ? data.truncateSize : -1;
                        await writer.finalizeWithHeader(data.header, truncateSize);
                    } finally {
                        closeDirectPort(writerId, new Error('Import index writer closed'));
                        writers.delete(writerId);
                        writerReleaseChecks.delete(writerId);
                    }
                    break;
                case 'finalizeWithChunks': {
                    if (!Array.isArray(data.chunks)) {
                        throw new TypeError('Import index finalize requires chunks array');
                    }
                    /** @type {Uint8Array[]} */
                    const chunks = [];
                    for (const item of data.chunks) {
                        if (!(item instanceof Uint8Array)) {
                            throw new TypeError('Import index chunk requires Uint8Array');
                        }
                        chunks.push(item);
                    }
                    const candidateCheck = writerReleaseChecks.get(writerId);
                    releaseCheck = typeof candidateCheck === 'function' ? candidateCheck : null;
                    try {
                        closeDirectPort(writerId, new Error('Import index writer closed'));
                        await writer.finalizeWithChunks(chunks, data.allowYield === true);
                        if (data.returnBuffers === true) {
                            const returnable = collectReturnableChunks(chunks);
                            if (returnable !== null) {
                                result = {returnedChunks: returnable.returnedChunks};
                                resultTransfer = returnable.transfer;
                            }
                        }
                    } finally {
                        closeDirectPort(writerId, new Error('Import index writer closed'));
                        writers.delete(writerId);
                        writerReleaseChecks.delete(writerId);
                    }
                    break;
                }
                case 'finalizeWithChunksAndHeader': {
                    if (!Array.isArray(data.chunks) || !(data.header instanceof Uint8Array)) {
                        throw new TypeError('Import index finalize requires chunks array and Uint8Array header');
                    }
                    /** @type {Uint8Array[]} */
                    const chunks = [];
                    for (const item of data.chunks) {
                        if (!(item instanceof Uint8Array)) {
                            throw new TypeError('Import index chunk requires Uint8Array');
                        }
                        chunks.push(item);
                    }
                    try {
                        closeDirectPort(writerId, new Error('Import index writer closed'));
                        await writer.finalizeWithChunksAndHeader(
                            chunks,
                            data.header,
                            data.allowYield === true,
                        );
                    } finally {
                        closeDirectPort(writerId, new Error('Import index writer closed'));
                        writers.delete(writerId);
                        writerReleaseChecks.delete(writerId);
                    }
                    break;
                }
                case 'seek':
                    await writer.seek(/** @type {number} */ (data.offset));
                    break;
                case 'truncate':
                    await writer.truncate(/** @type {number} */ (data.size));
                    break;
                case 'flush':
                    await writer.flush();
                    break;
                case 'close':
                case 'abort': {
                    const candidateCheck = writerReleaseChecks.get(writerId);
                    releaseCheck = typeof candidateCheck === 'function' ? candidateCheck : null;
                    try {
                        closeDirectPort(writerId, new Error('Import index writer closed'));
                        await (data.action === 'close' ? writer.close() : writer.abort());
                    } finally {
                        closeDirectPort(writerId, new Error('Import index writer closed'));
                        writers.delete(writerId);
                        writerReleaseChecks.delete(writerId);
                    }
                    break;
                }
                default:
                    throw new TypeError('Unknown import index worker operation');
            }
        }
        self.postMessage({id, result}, resultTransfer);
    } catch (error) {
        const released = typeof releaseCheck === 'function' ? releaseCheck() === true : false;
        self.postMessage({
            id,
            error: serializeImportIndexWorkerError(error, errors),
            ...(released ? {released: true} : {}),
        });
    }
}
