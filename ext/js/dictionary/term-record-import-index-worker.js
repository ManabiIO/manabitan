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

import {openStrictEmptySyncWriter, openSyncImportIndexWriter} from './term-record-import-index-writer.js';
import {serializeImportIndexWorkerError} from './term-record-import-index-worker-client.js';

/** @type {Map<number, import('./term-record-import-index-writer.js').SyncImportIndexWriter>} */
const writers = new Map();
/** @type {Map<number, () => boolean>} */
const writerReleaseChecks = new Map();
/** @type {Set<number>} */
const opening = new Set();
/** @type {Map<Error, number>} */
const errors = new Map();

self.addEventListener('message', (event) => { void handleRequest(event.data); });
self.postMessage({type: 'ready'});

/** @param {unknown} value */
async function handleRequest(value) {
    const data = /** @type {{id?: unknown, writerId?: unknown, action?: unknown, fileHandle?: unknown, chunks?: unknown, header?: unknown, offset?: unknown, minSize?: unknown, size?: unknown, periodicFlushBytes?: unknown, allowYield?: unknown, throwIfNonEmpty?: unknown, maxWriteBytes?: unknown}} */ (value);
    const id = typeof data?.id === 'number' ? data.id : -1;
    /** @type {(() => boolean)|null} */
    let releaseCheck = null;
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
                const opened = await openStrictEmptySyncWriter(
                    /** @type {Parameters<typeof openStrictEmptySyncWriter>[0]} */ (data.fileHandle),
                    {throwIfNonEmpty, maxWriteBytes},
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
                case 'writeChunks':
                    await writer.writeChunks(/** @type {Uint8Array[]} */ (data.chunks), data.allowYield !== false);
                    break;
                case 'writeAt':
                    await writer.writeChunksAt(
                        /** @type {number} */ (data.offset),
                        /** @type {Uint8Array[]} */ (data.chunks),
                        typeof data.minSize === 'number' ? data.minSize : 0,
                        data.allowYield !== false,
                    );
                    break;
                case 'finalizeWithHeader':
                    if (!(data.header instanceof Uint8Array)) {
                        throw new TypeError('Import index header requires Uint8Array');
                    }
                    try {
                        await writer.finalizeWithHeader(data.header);
                    } finally {
                        writers.delete(writerId);
                        writerReleaseChecks.delete(writerId);
                    }
                    break;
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
                        await writer.finalizeWithChunksAndHeader(
                            chunks,
                            data.header,
                            data.allowYield === true,
                        );
                    } finally {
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
                        await (data.action === 'close' ? writer.close() : writer.abort());
                    } finally {
                        writers.delete(writerId);
                        writerReleaseChecks.delete(writerId);
                    }
                    break;
                }
                default:
                    throw new TypeError('Unknown import index worker operation');
            }
        }
        self.postMessage({id, result});
    } catch (error) {
        const released = typeof releaseCheck === 'function' ? releaseCheck() === true : false;
        self.postMessage({
            id,
            error: serializeImportIndexWorkerError(error, errors),
            ...(released ? {released: true} : {}),
        });
    }
}
