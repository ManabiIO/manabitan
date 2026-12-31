/*
 * Copyright (C) 2023-2025  Yomitan Authors
 * Copyright (C) 2020-2022  Yomichan Authors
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

import {afterEach, describe, expect, test, vi} from 'vitest';
import {deferPromise} from '../ext/js/core/utilities.js';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {TermContentIntegrityError, TermContentOpfsStore} from '../ext/js/dictionary/term-content-opfs-store.js';
import {TermContentBlockStore} from '../ext/js/dictionary/term-content-block-store.js';
import {TERM_CONTENT_BLOCK_ENVELOPE_MAGIC} from '../ext/js/dictionary/term-content-block-envelope.js';

/** @typedef {FileSystemDirectoryHandle & {entries: () => AsyncIterableIterator<[string, FileSystemFileHandle]>}} MutableDirectory */

/**
 * @param {string} message
 * @returns {Error}
 */
function createNotReadableError(message = 'The requested file could not be read') {
    const error = new Error(message);
    error.name = 'NotReadableError';
    return error;
}

/**
 * @param {Uint8Array} bytes
 * @returns {{size: number, slice: (start: number, end: number) => {arrayBuffer: () => Promise<ArrayBufferLike>}}}
 */
function createReadableFile(bytes) {
    return {
        size: bytes.byteLength,
        slice(start, end) {
            const clampedStart = Math.max(0, start);
            const clampedEnd = Math.max(clampedStart, end);
            const page = bytes.slice(clampedStart, clampedEnd);
            return {
                async arrayBuffer() {
                    return page.buffer;
                },
            };
        },
    };
}

/**
 * @param {Uint8Array} bytes
 * @param {() => Promise<void>} [beforeArrayBuffer]
 * @returns {{file: File, sliceSpy: import('vitest').MockInstance, getArrayBufferReadCount: () => number}}
 */
function createNativeReadableFile(bytes, beforeArrayBuffer = async () => {}) {
    const file = new File([bytes], 'manabitan-term-content.bin');
    const nativeSlice = file.slice.bind(file);
    let arrayBufferReadCount = 0;
    const sliceSpy = vi.spyOn(file, 'slice').mockImplementation((start, end) => {
        const blob = nativeSlice(start, end);
        const nativeArrayBuffer = blob.arrayBuffer.bind(blob);
        Object.defineProperty(blob, 'arrayBuffer', {
            value: async () => {
                ++arrayBufferReadCount;
                await beforeArrayBuffer();
                return await nativeArrayBuffer();
            },
        });
        return blob;
    });
    return {file, sliceSpy, getArrayBufferReadCount: () => arrayBufferReadCount};
}

/**
 * @param {Map<string, Uint8Array>} fileBytesByName
 * @param {{removeEntryFailures?: Map<string, number>, acquireSyncHandle?: (name: string) => FileSystemSyncAccessHandle, onWritableOpen?: (name: string) => void}} [options]
 * @returns {MutableDirectory}
 */
function createMutableDirectory(fileBytesByName, {removeEntryFailures = new Map(), acquireSyncHandle, onWritableOpen} = {}) {
    const getFileHandle = async (
        /** @type {string} */ name,
        /** @type {{create?: boolean}} */ options = {},
    ) => {
        const create = options.create === true;
        if (!fileBytesByName.has(name)) {
            if (!create) {
                const error = new Error(`File not found: ${name}`);
                error.name = 'NotFoundError';
                throw error;
            }
            fileBytesByName.set(name, new Uint8Array());
        }
        return {
            kind: 'file',
            name,
            async getFile() {
                const bytes = fileBytesByName.get(name) ?? new Uint8Array();
                return createReadableFile(bytes);
            },
            ...(acquireSyncHandle ? {async createSyncAccessHandle() { return acquireSyncHandle(name); }} : {}),
            async createWritable() {
                onWritableOpen?.(name);
                let nextBytes = new Uint8Array(fileBytesByName.get(name) ?? new Uint8Array());
                return {
                    async truncate(/** @type {number} */ length) {
                        nextBytes = nextBytes.slice(0, length);
                    },
                    async close() {
                        fileBytesByName.set(name, nextBytes);
                    },
                };
            },
        };
    };
    return /** @type {MutableDirectory} */ (/** @type {unknown} */ ({
        getFileHandle,
        async removeEntry(/** @type {string} */ name) {
            const failuresRemaining = removeEntryFailures.get(name) ?? 0;
            if (failuresRemaining > 0) {
                removeEntryFailures.set(name, failuresRemaining - 1);
                throw new Error(`Injected removeEntry failure for ${name}`);
            }
            fileBytesByName.delete(name);
        },
        async *entries() {
            for (const name of fileBytesByName.keys()) {
                yield [name, await getFileHandle(name)];
            }
        },
    }));
}

/**
 * @param {{extentMismatch?: boolean, closeError?: Error, writeError?: Error, acquisitionError?: Error}} [options]
 * @returns {Promise<{store: TermContentOpfsStore, checkpoint: import('dictionary-import-journal').TermContentCheckpoint, native: FileSystemSyncAccessHandle, events: string[], offsets: number[], readBytes: () => Uint8Array, files: Map<string, Uint8Array>, fileName: string}>}
 */
async function createFirstSyncContentFixture(options = {}) {
    const fileName = 'manabitan-term-content.bin';
    const files = new Map([[fileName, new Uint8Array()]]);
    /** @type {string[]} */
    const events = [];
    /** @type {number[]} */
    const offsets = [];
    const readBytes = () => files.get(fileName) ?? new Uint8Array();
    let locked = false;
    const native = /** @type {FileSystemSyncAccessHandle} */ (/** @type {unknown} */ ({
        getSize() {
            const size = readBytes().byteLength;
            return options.extentMismatch && size > 0 ? size + 1 : size;
        },
        write(/** @type {Uint8Array} */ bytes, /** @type {{at: number}} */ {at}) {
            if (!locked) { throw new Error('Expected native lock'); }
            if (options.writeError && at !== 0) { throw options.writeError; }
            offsets.push(at);
            const length = Math.min(bytes.byteLength, 2);
            const prior = readBytes();
            const next = new Uint8Array(Math.max(prior.byteLength, at + length));
            next.set(prior);
            next.set(bytes.subarray(0, length), at);
            files.set(fileName, next);
            return length;
        },
        truncate: vi.fn(() => { throw new Error('Native rollback must not truncate'); }),
        flush: vi.fn(() => { events.push('flush'); }),
        close: vi.fn(() => {
            events.push('close');
            if (options.closeError) { throw options.closeError; }
            locked = false;
        }),
    }));
    const root = createMutableDirectory(files, {
        acquireSyncHandle: () => {
            if (options.acquisitionError) { throw options.acquisitionError; }
            if (locked) { throw new Error('Native handle already acquired'); }
            locked = true;
            events.push('acquire');
            return native;
        },
        onWritableOpen: () => {
            if (locked) { throw new Error('Cannot restore through an uncertain native lock'); }
            events.push('stream-open');
        },
    });
    vi.stubGlobal('navigator', {storage: {getDirectory: vi.fn(async () => root)}});
    const store = new TermContentOpfsStore();
    await store.prepare();
    const checkpoint = await store.createImportCheckpoint();
    return {store, checkpoint, native, events, offsets, readBytes, files, fileName};
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('TermContentOpfsStore', () => {
    test.each([false, true])('releases the speculative writer if directory enumeration fails (late open=%s)', async (lateOpen) => {
        const {store, checkpoint} = await createFirstSyncContentFixture();
        const failure = new Error('Directory iteration failed');
        const gate = deferPromise();
        const abort = vi.fn(async () => {});
        const openStrictEmpty = vi.fn(async () => {
            if (lateOpen) { await gate.promise; }
            return {abort};
        });
        Reflect.set(store, '_getImportIoWorkerClient', async () => ({openStrictEmpty}));
        vi.spyOn(store, '_verifyOnlyEmptyPrimarySegmentName').mockImplementationOnce(async () => {
            if (!lateOpen) { await gate.promise; }
            throw failure;
        });
        let settled = false;
        const result = store.createImportCheckpoint({reserveFirstLegacySyncWriter: true}).catch((error) => {
            settled = true;
            return error;
        });
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        const settledEarly = settled;
        gate.resolve(void 0);
        expect(await result).toBe(failure);
        expect(openStrictEmpty).toHaveBeenCalledOnce();
        expect(abort).toHaveBeenCalledOnce();
        expect(settledEarly).toBe(false);
        expect(store.hasReservedFirstLegacySyncWriter()).toBe(false);
        expect(await store.createImportCheckpoint()).toEqual(checkpoint);
    });

    test('disposes a failed speculative opener before retrying with the ordinary inventory', async () => {
        const {store, checkpoint} = await createFirstSyncContentFixture();
        const client = {openStrictEmpty: vi.fn().mockRejectedValue(new Error('Open failed')), dispose: vi.fn()};
        Reflect.set(store, '_ioWorkerClient', client);
        Reflect.set(store, '_ioWorkerClientPromise', Promise.resolve(client));
        const inventory = vi.spyOn(store, '_loadSegmentStates');
        expect(await store.createImportCheckpoint({reserveFirstLegacySyncWriter: true})).toEqual(checkpoint);
        expect(client.dispose).toHaveBeenCalledBefore(inventory);
        expect(store.hasReservedFirstLegacySyncWriter()).toBe(false);
    });

    test.each([false, true])('retires the worker when abort cannot release its lock (scan failed=%s)', async (scanFailed) => {
        const {store} = await createFirstSyncContentFixture();
        const failure = new Error('Failed to close sync handle');
        const abort = vi.fn().mockRejectedValue(failure);
        const client = {openStrictEmpty: async () => ({abort, handleReleased: false}), dispose: vi.fn()};
        Reflect.set(store, '_ioWorkerClient', client);
        Reflect.set(store, '_ioWorkerClientPromise', Promise.resolve(client));
        const scanError = new Error('Scan failed');
        const scan = vi.spyOn(store, '_verifyOnlyEmptyPrimarySegmentName');
        if (scanFailed) {
            scan.mockRejectedValueOnce(scanError);
        } else {
            scan.mockResolvedValueOnce(false);
        }
        const result = store.createImportCheckpoint({reserveFirstLegacySyncWriter: true});
        await (scanFailed ?
            expect(result).rejects.toMatchObject({errors: [scanError, failure]}) :
            expect(result).rejects.toBe(failure));
        expect(abort).toHaveBeenCalledOnce();
        expect(client.dispose).toHaveBeenCalledOnce();
        expect(store.hasReservedFirstLegacySyncWriter()).toBe(false);
    });

    test('reserves without writing, appends short native writes at the writer cursor and reopens exact bytes', async () => {
        const {store, checkpoint, native, events, offsets, readBytes} = await createFirstSyncContentFixture();
        expect(await store.reserveFirstLegacySyncWriter(checkpoint)).toBe(true);
        expect(events).toEqual(['acquire']);
        expect(readBytes()).toStrictEqual(new Uint8Array());
        store.setQueueImportWritesEnabled(false);
        await store.beginImportSession(checkpoint);
        const first = await store.appendBatch([Uint8Array.of(1, 2, 3)]);
        const second = await store.appendBatch([Uint8Array.of(4, 5, 6, 7)]);
        expect(first).toEqual([{offset: 0, length: 3}]);
        expect(second).toEqual([{offset: 3, length: 4}]);
        await store.endImportSession();
        expect(offsets).toEqual([0, 2, 3, 5]);
        expect(events).toEqual(['acquire', 'flush', 'close']);
        expect(native.truncate).not.toHaveBeenCalled();

        const reopened = new TermContentOpfsStore();
        await reopened.prepare();
        expect(await reopened.readSlice(0, 7)).toStrictEqual(Uint8Array.of(1, 2, 3, 4, 5, 6, 7));
    });

    test('streams appendBlob through the active sync access handle without falling back to a writable stream', async () => {
        const {store, checkpoint, native, events, readBytes} = await createFirstSyncContentFixture();
        expect(await store.reserveFirstLegacySyncWriter(checkpoint)).toBe(true);
        await store.beginImportSession(checkpoint);
        const prefix = await store.appendBatch([Uint8Array.of(1, 2, 3)]);
        const payload = Uint8Array.from({length: 1024}, (_, i) => (i * 17 + 5) & 0xff);
        const span = await store.appendBlob(new Blob([payload]));
        expect(prefix).toEqual([{offset: 0, length: 3}]);
        expect(span).toEqual({offset: 3, length: payload.byteLength});
        await store.endImportSession();
        expect(events).toEqual(['acquire', 'flush', 'close']);
        expect(native.truncate).not.toHaveBeenCalled();
        const stored = readBytes();
        expect(stored.subarray(0, 3)).toStrictEqual(Uint8Array.of(1, 2, 3));
        expect(stored.subarray(3)).toStrictEqual(payload);
    });

    test('rejects extent drift before flush and only restores after definite close', async () => {
        const {store, checkpoint, native, events, readBytes} = await createFirstSyncContentFixture({extentMismatch: true});
        expect(await store.reserveFirstLegacySyncWriter(checkpoint)).toBe(true);
        await store.beginImportSession(checkpoint);
        await store.appendBatch([Uint8Array.of(1, 2, 3)]);
        await expect(store.endImportSession()).rejects.toThrow(/did not persist the expected extent/);
        expect(events).toEqual(['acquire', 'close']);
        expect(readBytes()).toStrictEqual(Uint8Array.of(1, 2, 3));
        await store.rollbackImportSession(checkpoint);
        expect(events).toEqual(['acquire', 'close', 'stream-open']);
        expect(readBytes()).toStrictEqual(new Uint8Array());
        expect(native.truncate).not.toHaveBeenCalled();
    });

    test.each([
        {name: 'confirmed close', closeError: undefined, restores: true},
        {name: 'uncertain close', closeError: new Error('Uncertain native close'), restores: false},
    ])('handles a queued native write failure with $name', async ({closeError, restores}) => {
        const writeError = new DOMException('Native write quota exhausted', 'QuotaExceededError');
        const {store, checkpoint, events, readBytes} = await createFirstSyncContentFixture({writeError, closeError});
        expect(await store.reserveFirstLegacySyncWriter(checkpoint)).toBe(true);
        store.setQueueImportWritesEnabled(true);
        await store.beginImportSession(checkpoint);
        await store.appendBatch([Uint8Array.of(1, 2, 3)]);
        await store.queuePendingImportWrites();
        await expect(store.endImportSession()).rejects.toBe(writeError);
        const rollback = store.rollbackImportSession(checkpoint);
        if (restores) {
            await rollback;
            expect(events).toEqual(['acquire', 'close', 'stream-open']);
            expect(readBytes()).toStrictEqual(new Uint8Array());
        } else {
            const failure = await rollback.catch((error) => error);
            expect(failure).toBeInstanceOf(AggregateError);
            expect(failure.errors).toEqual([writeError, closeError]);
            await expect(store.rollbackImportSession(checkpoint)).rejects.toBe(closeError);
            expect(events).toEqual(['acquire', 'close']);
            expect(readBytes()).toStrictEqual(Uint8Array.of(1, 2));
        }
    });

    test('retains unknown contents when an empty checkpoint no longer matches the locked file', async () => {
        const {store, checkpoint, files, fileName, native, events, readBytes} = await createFirstSyncContentFixture();
        files.set(fileName, Uint8Array.of(42));
        await expect(store.reserveFirstLegacySyncWriter(checkpoint)).rejects.toThrow(/is not empty under the lock/);
        expect(events).toEqual(['acquire', 'close']);
        expect(native.truncate).not.toHaveBeenCalled();
        expect(readBytes()).toStrictEqual(Uint8Array.of(42));
    });

    test.each(['NoModificationAllowedError', 'InvalidStateError'])('does not open a stream after %s', async (name) => {
        const acquisitionError = new DOMException('Native acquisition failed', name);
        const {store, checkpoint, events, readBytes} = await createFirstSyncContentFixture({acquisitionError});
        await expect(store.reserveFirstLegacySyncWriter(checkpoint)).rejects.toBe(acquisitionError);
        expect(events).toEqual([]);
        expect(readBytes()).toStrictEqual(new Uint8Array());
    });

    test.each([
        {fileLength: 0, expectedSeekOffsets: []},
        {fileLength: 4, expectedSeekOffsets: [4]},
    ])('skips only a zero seek when beginning a content import ($fileLength bytes)', async ({fileLength, expectedSeekOffsets}) => {
        const seek = /** @type {import('vitest').Mock<(position: number) => Promise<void>>} */ (
            vi.fn(async (/** @type {number} */ _position) => {})
        );
        const writable = {seek, abort: vi.fn(async () => {}), close: vi.fn(async () => {})};
        const fileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            createWritable: vi.fn(async () => writable),
        }));
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_length', fileLength);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength,
            startOffset: 0,
            readFile: null,
        }]);

        await store.beginImportSession();

        expect(seek.mock.calls.map(([position]) => position)).toEqual(expectedSeekOffsets);
        await store._abandonImportWritesForRollback();
        expect(writable.abort).toHaveBeenCalledOnce();
    });

    test('uses the lower raw-content flush threshold selected by source-import profiling', () => {
        const store = new TermContentOpfsStore();
        store.setImportStorageMode('raw-bytes');
        expect(Reflect.get(store, '_flushThresholdBytes')).toBe(8 * 1024 * 1024);
    });

    test('limits the flush threshold to an active sparse import and restores it at session end', async () => {
        const store = new TermContentOpfsStore();
        store.setImportStorageMode('raw-bytes');
        Reflect.set(store, '_importSessionActive', true);
        store.setSparseImportFlushEnabled(true);
        expect(Reflect.get(store, '_flushThresholdBytes')).toBe(4 * 1024 * 1024);
        expect(Reflect.get(store, '_writeDrainMetrics').writeFlushThresholdBytes).toBe(4 * 1024 * 1024);
        await store.endImportSession();
        expect(Reflect.get(store, '_lastEndImportSessionMetrics')?.writeFlushThresholdBytes).toBe(4 * 1024 * 1024);
        expect(Reflect.get(store, '_flushThresholdBytes')).toBe(8 * 1024 * 1024);
        store.setSparseImportFlushEnabled(true);
        expect(Reflect.get(store, '_flushThresholdBytes')).toBe(8 * 1024 * 1024);
        await store.beginImportSession();
        expect(Reflect.get(store, '_importSessionActive')).toBe(true);
        expect(Reflect.get(store, '_flushThresholdBytes')).toBe(8 * 1024 * 1024);
        await store.endImportSession();
    });

    test('restores the stock threshold when abandoning an import for rollback', async () => {
        const store = new TermContentOpfsStore();
        store.setImportStorageMode('raw-bytes');
        Reflect.set(store, '_importSessionActive', true);
        store.setSparseImportFlushEnabled(true);
        await store._abandonImportWritesForRollback();
        expect(Reflect.get(store, '_importSessionActive')).toBe(false);
        expect(Reflect.get(store, '_flushThresholdBytes')).toBe(8 * 1024 * 1024);
        expect(Reflect.get(store, '_writeDrainMetrics').writeFlushThresholdBytes).toBe(8 * 1024 * 1024);
    });

    test('starts queued import writes before the sustained flush threshold', async () => {
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_fileHandle', {});
        Reflect.set(store, '_importSessionActive', true);
        Reflect.set(store, '_flushThresholdBytes', 8 * 1024 * 1024);
        store.setQueueImportWritesEnabled(true);
        const flush = vi.spyOn(store, '_flushPendingWrites').mockResolvedValue();

        await store.appendBatch([new Uint8Array(4 * 1024 * 1024)]);

        expect(flush).toHaveBeenCalledOnce();
    });

    test('coalesces concurrent cold snapshot initialization', async () => {
        /** @type {() => void} */
        let releaseGetFile = () => {};
        const file = /** @type {File} */ (/** @type {unknown} */ ({size: 3}));
        const getFile = vi.fn(() => new Promise((resolve) => {
            releaseGetFile = () => { resolve(file); };
        }));
        const fileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({getFile}));
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_length', 3);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: 3,
            startOffset: 0,
            readFile: null,
        }]);

        const first = store.ensureLoadedForRead();
        const second = store.ensureLoadedForRead();
        await vi.waitFor(() => expect(getFile).toHaveBeenCalledOnce());
        releaseGetFile();
        await Promise.all([first, second]);

        expect(getFile).toHaveBeenCalledOnce();
        expect(Reflect.get(store, '_loadedForRead')).toBe(true);
    });

    test.each([false, true])('reuses the finalized native snapshot when available (open fails: %s)', async (firstOpenFails) => {
        const bytes = new Uint8Array([12, 34, 56]);
        const {file} = createNativeReadableFile(bytes);
        const close = vi.fn(async () => {});
        const getFile = vi.fn(async () => {
            expect(close).toHaveBeenCalledOnce();
            return file;
        });
        if (firstOpenFails) { getFile.mockRejectedValueOnce(createNotReadableError()); }
        const fileHandle = {getFile};
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_length', bytes.byteLength);
        Reflect.set(store, '_importSessionActive', true);
        Reflect.set(store, '_writable', {close});
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: bytes.byteLength,
            startOffset: 0,
            readFile: null,
        }]);

        await store.endImportSession();
        await expect(store.readSlice(0, bytes.byteLength)).resolves.toStrictEqual(bytes);
        expect(getFile).toHaveBeenCalledTimes(firstOpenFails ? 2 : 1);
    });

    test('discards an in-flight snapshot invalidated by a newer generation', async () => {
        /** @type {() => void} */
        let releaseOldGetFile = () => {};
        const oldFile = /** @type {File} */ (/** @type {unknown} */ ({size: 3, generation: 'old'}));
        const newFile = /** @type {File} */ (/** @type {unknown} */ ({size: 5, generation: 'new'}));
        const oldGetFile = vi.fn(() => new Promise((resolve) => {
            releaseOldGetFile = () => { resolve(oldFile); };
        }));
        const newGetFile = vi.fn(async () => newFile);
        const oldFileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({getFile: oldGetFile}));
        const newFileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({getFile: newGetFile}));
        const store = new TermContentOpfsStore();
        const oldState = {
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle: oldFileHandle,
            fileLength: 3,
            startOffset: 0,
            readFile: null,
        };
        Reflect.set(store, '_fileHandle', oldFileHandle);
        Reflect.set(store, '_length', 3);
        Reflect.set(store, '_segmentStates', [oldState]);

        const loading = store.ensureLoadedForRead();
        await vi.waitFor(() => expect(oldGetFile).toHaveBeenCalledOnce());
        const newState = {...oldState, fileHandle: newFileHandle, fileLength: 5};
        Reflect.set(store, '_fileHandle', newFileHandle);
        Reflect.set(store, '_segmentStates', [newState]);
        Reflect.get(store, '_invalidateReadState').call(store);
        releaseOldGetFile();
        await loading;

        expect(newGetFile).toHaveBeenCalledOnce();
        expect(oldState.readFile).toBeNull();
        expect(newState.readFile).toBe(newFile);
        expect(Reflect.get(store, '_length')).toBe(5);
        expect(Reflect.get(store, '_loadedForRead')).toBe(true);
    });

    test('retries a short old page after its content generation was replaced', async () => {
        const store = new TermContentOpfsStore();
        const started = deferPromise();
        const release = deferPromise();
        const bytes = new Uint8Array([7, 8, 9]);
        const freshFile = createReadableFile(bytes);
        const oldFile = {
            size: bytes.byteLength,
            slice: () => ({arrayBuffer: async () => {
                started.resolve(void 0);
                await release.promise;
                return new Uint8Array([1, 2]).buffer;
            }}),
        };
        const fileHandle = {getFile: vi.fn(async () => freshFile)};
        const oldState = {
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: bytes.byteLength,
            startOffset: 0,
            readFile: oldFile,
        };
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_segmentStates', [oldState]);
        Reflect.set(store, '_length', bytes.byteLength);
        Reflect.set(store, '_loadedForRead', true);
        const pending = store.readSlice(0, bytes.byteLength);
        await started.promise;
        Reflect.get(store, '_invalidateReadState').call(store);
        Reflect.set(store, '_segmentStates', [{...oldState, readFile: freshFile}]);
        Reflect.set(store, '_loadedForRead', true);
        release.resolve(void 0);
        await expect(pending).resolves.toEqual(bytes);
        expect(Reflect.get(store, '_readPageOperations').size).toBe(0);
    });

    test('coalesces concurrent reads from the same cold file page', async () => {
        const bytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
        /** @type {() => void} */
        let releaseRead = () => {};
        const readGate = new Promise((resolve) => {
            releaseRead = () => { resolve(void 0); };
        });
        const arrayBuffer = vi.fn(async () => {
            await readGate;
            return bytes.buffer;
        });
        const file = /** @type {File} */ (/** @type {unknown} */ ({
            size: bytes.byteLength,
            slice: vi.fn(() => ({arrayBuffer})),
        }));
        const fileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            getFile: vi.fn(async () => file),
        }));
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: bytes.byteLength,
            startOffset: 0,
            readFile: file,
        }]);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_length', bytes.byteLength);

        const first = store.readSlice(1, 3);
        const second = store.readSlice(2, 2);
        await vi.waitFor(() => expect(arrayBuffer).toHaveBeenCalledOnce());
        releaseRead();

        await expect(first).resolves.toStrictEqual(new Uint8Array([2, 3, 4]));
        await expect(second).resolves.toStrictEqual(new Uint8Array([3, 4]));
        expect(arrayBuffer).toHaveBeenCalledOnce();
        expect(Reflect.get(store, '_readPageOperations')).toHaveLength(0);
    });

    test('coalesces native cold File spans, joins overlaps, and reuses warm pages', async () => {
        const pageSize = 64 * 1024;
        const bytes = new Uint8Array(pageSize * 5);
        for (let page = 0; page < 5; ++page) {
            bytes.fill(page + 1, page * pageSize, (page + 1) * pageSize);
        }
        const readStarted = deferPromise();
        const releaseRead = deferPromise();
        const nativeFile = createNativeReadableFile(bytes, async () => {
            readStarted.resolve(void 0);
            await releaseRead.promise;
        });
        const fileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({}));
        const state = {
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: bytes.byteLength,
            startOffset: 0,
            readFile: nativeFile.file,
            readSyncAccess: null,
            readSyncAccessPromise: null,
        };
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_segmentStates', [state]);
        const firstOutput = new Uint8Array(pageSize * 3);
        const secondOutput = new Uint8Array(pageSize * 3);
        const copyRange = Reflect.get(store, '_copyFileRangeIntoOutput');

        try {
            const first = copyRange.call(store, state, pageSize, pageSize * 3, firstOutput, 0);
            await readStarted.promise;
            const second = copyRange.call(store, state, pageSize, pageSize * 3, secondOutput, 0);
            expect(nativeFile.sliceSpy).toHaveBeenCalledOnce();
            expect(nativeFile.getArrayBufferReadCount()).toBe(1);
            releaseRead.resolve(void 0);
            await Promise.all([first, second]);

            const expected = bytes.slice(pageSize, pageSize * 4);
            expect(firstOutput).toStrictEqual(expected);
            expect(secondOutput).toStrictEqual(expected);
            expect(nativeFile.sliceSpy).toHaveBeenCalledOnce();
            expect(nativeFile.getArrayBufferReadCount()).toBe(1);
            expect(Reflect.get(store, '_readPageOperations').size).toBe(0);

            const warmOutput = new Uint8Array(pageSize * 3);
            await copyRange.call(store, state, pageSize, pageSize * 3, warmOutput, 0);
            expect(warmOutput).toStrictEqual(expected);
            expect(nativeFile.sliceSpy).toHaveBeenCalledOnce();
            expect(nativeFile.getArrayBufferReadCount()).toBe(1);
        } finally {
            releaseRead.resolve(void 0);
            nativeFile.sliceSpy.mockRestore();
        }
    });

    test('reads cold compressed frames exactly and keeps the warm page path', async () => {
        const pageSize = 64 * 1024;
        const bytes = new Uint8Array(pageSize * 4);
        bytes.fill(17, 0, pageSize * 2);
        bytes.fill(23, pageSize * 2);
        const nativeFile = createNativeReadableFile(bytes);
        const store = new TermContentOpfsStore();
        const fileHandle = {};
        store.setExactSliceCacheEnabled(false);
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_length', bytes.byteLength);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: bytes.byteLength,
            startOffset: 0,
            readFile: nativeFile.file,
        }]);
        const offset = 1511;
        const length = pageSize * 2;
        const expected = bytes.slice(offset, offset + length);
        try {
            await expect(store.readSlice(offset, length, true)).resolves.toStrictEqual(expected);
            expect(nativeFile.sliceSpy.mock.calls[0]?.slice(0, 2)).toEqual([offset, offset + length]);
            expect(Reflect.get(store, '_readPageCache').size).toBe(0);
            await expect(store.readSlice(offset, length)).resolves.toStrictEqual(expected);
            const calls = nativeFile.sliceSpy.mock.calls.length;
            await expect(store.readSlice(offset, length, true)).resolves.toStrictEqual(expected);
            expect(nativeFile.sliceSpy).toHaveBeenCalledTimes(calls);
        } finally {
            nativeFile.sliceSpy.mockRestore();
        }
    });

    describe('byte-bounded cold frames', () => {
        const pageSize = 64 * 1024;
        const maxFrameBytes = pageSize * 4;

        /**
         * @param {File[]} files
         * @returns {TermContentOpfsStore}
         */
        function createStore(files) {
            const store = new TermContentOpfsStore();
            let startOffset = 0;
            const states = files.map((readFile, index) => {
                const state = {index, fileName: readFile.name, fileHandle: {getFile: async () => readFile}, fileLength: readFile.size, startOffset, readFile};
                startOffset += readFile.size;
                return state;
            });
            store.setExactSliceCacheEnabled(false);
            Reflect.set(store, '_fileHandle', states[states.length - 1].fileHandle);
            Reflect.set(store, '_loadedForRead', true);
            Reflect.set(store, '_length', startOffset);
            Reflect.set(store, '_segmentStates', states);
            return store;
        }

        test.each([
            {offset: 43006, length: 225019, reads: 1, exact: true},
            {offset: 1, length: maxFrameBytes, reads: 1, exact: true},
            {offset: 1, length: maxFrameBytes + 1, reads: 5, exact: false},
            {offset: 1, length: pageSize - 1, reads: 1, exact: false},
        ])('uses the byte limit for a frame at $offset with $length bytes', async ({offset, length, reads, exact}) => {
            const bytes = new Uint8Array(pageSize * 5);
            for (let page = 0; page < 5; ++page) {
                bytes.fill(page + 1, page * pageSize, (page + 1) * pageSize);
            }
            const nativeFile = createNativeReadableFile(bytes);
            const store = createStore([nativeFile.file]);

            await expect(store.readSlice(offset, length, true)).resolves.toStrictEqual(bytes.slice(offset, offset + length));
            expect(nativeFile.sliceSpy).toHaveBeenCalledTimes(reads);
            expect(nativeFile.sliceSpy.mock.calls[0]).toEqual(exact ? [offset, offset + length] : [0, pageSize]);
            expect(Reflect.get(store, '_readPageCache').size).toBe(exact ? 0 : reads);
        });

        test('joins a pending fifth page and leaves it reusable', async () => {
            const bytes = new Uint8Array(pageSize * 5).fill(7);
            const readStarted = deferPromise();
            const releaseRead = deferPromise();
            const nativeFile = createNativeReadableFile(bytes, async () => {
                readStarted.resolve(void 0);
                await releaseRead.promise;
            });
            const store = createStore([nativeFile.file]);
            try {
                const pageRead = store.readSlice(maxFrameBytes, 1);
                await readStarted.promise;
                const frameRead = store.readSlice(1, maxFrameBytes, true);
                releaseRead.resolve(void 0);
                await expect(pageRead).resolves.toStrictEqual(new Uint8Array([7]));
                await expect(frameRead).resolves.toStrictEqual(bytes.slice(1, 1 + maxFrameBytes));
                expect(nativeFile.sliceSpy.mock.calls.filter(([start]) => start === maxFrameBytes)).toEqual([[maxFrameBytes, pageSize * 5]]);
                expect(nativeFile.sliceSpy).toHaveBeenCalledTimes(5);
                await expect(store.readSlice(1, maxFrameBytes, true)).resolves.toStrictEqual(bytes.slice(1, 1 + maxFrameBytes));
                expect(nativeFile.sliceSpy).toHaveBeenCalledTimes(5);
            } finally {
                releaseRead.resolve(void 0);
            }
        });

        test('keeps cross-segment frames on the page path', async () => {
            const first = createNativeReadableFile(new Uint8Array(maxFrameBytes).fill(3));
            const second = createNativeReadableFile(new Uint8Array(pageSize).fill(9));
            const store = createStore([first.file, second.file]);
            const expected = new Uint8Array(maxFrameBytes).fill(3);
            expected[maxFrameBytes - 1] = 9;

            await expect(store.readSlice(1, maxFrameBytes, true)).resolves.toStrictEqual(expected);
            expect(first.sliceSpy.mock.calls).toEqual([[0, maxFrameBytes]]);
            expect(second.sliceSpy.mock.calls).toEqual([[0, pageSize]]);
            expect(Reflect.get(store, '_readPageCache').size).toBe(5);
        });

        test('retries an exact five-page frame after its file generation changes', async () => {
            const started = deferPromise();
            const release = deferPromise();
            const first = createNativeReadableFile(new Uint8Array(pageSize * 5).fill(3), async () => {
                started.resolve(void 0);
                await release.promise;
            });
            const second = createNativeReadableFile(new Uint8Array(pageSize * 5).fill(9));
            const store = createStore([first.file]);
            try {
                const pending = store.readSlice(1, maxFrameBytes, true);
                await started.promise;
                Reflect.get(store, '_invalidateReadState').call(store);
                const handle = Reflect.get(store, '_fileHandle');
                if (handle === null) { throw new Error('Expected a file handle for the test segment'); }
                handle.getFile = async () => second.file;
                release.resolve(void 0);

                await expect(pending).resolves.toStrictEqual(new Uint8Array(maxFrameBytes).fill(9));
                expect(first.sliceSpy.mock.calls).toEqual([[1, 1 + maxFrameBytes]]);
                expect(second.sliceSpy.mock.calls).toEqual([[1, 1 + maxFrameBytes]]);
            } finally {
                release.resolve(void 0);
            }
        });
    });

    test('adjacent cold frames preserve shared-page reuse for later reference reads', async () => {
        const pageSize = 64 * 1024;
        const bytes = new Uint8Array(pageSize * 4);
        for (let page = 0; page < 4; ++page) {
            bytes.fill(page + 1, page * pageSize, (page + 1) * pageSize);
        }
        const nativeFile = createNativeReadableFile(bytes);
        const store = new TermContentOpfsStore();
        const fileHandle = {};
        store.setExactSliceCacheEnabled(false);
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_length', bytes.byteLength);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: bytes.byteLength,
            startOffset: 0,
            readFile: nativeFile.file,
        }]);
        const firstOffset = pageSize - 4096;
        const frameLength = pageSize + 8192;
        const secondOffset = firstOffset + frameLength;
        const sharedPageOffset = pageSize * 2;
        const pageThreeOffset = pageSize * 3;
        try {
            await expect(store.readSlice(firstOffset, frameLength, true)).resolves.toStrictEqual(bytes.slice(firstOffset, firstOffset + frameLength));
            await expect(store.readSlice(secondOffset, frameLength, true)).resolves.toStrictEqual(bytes.slice(secondOffset, secondOffset + frameLength));
            expect(nativeFile.sliceSpy.mock.calls.slice(0, 2).map((call) => call.slice(0, 2))).toEqual([
                [firstOffset, firstOffset + frameLength],
                [secondOffset, secondOffset + frameLength],
            ]);
            expect(Reflect.get(store, '_readPageCache').size).toBe(0);

            await expect(store.readSlice(sharedPageOffset + 16, 32)).resolves.toStrictEqual(bytes.slice(sharedPageOffset + 16, sharedPageOffset + 48));
            expect(nativeFile.sliceSpy.mock.calls[2]?.slice(0, 2)).toEqual([sharedPageOffset, pageThreeOffset]);

            // A later exact-frame request must reuse the shared page and load only its uncached neighbor.
            await expect(store.readSlice(secondOffset, frameLength, true)).resolves.toStrictEqual(bytes.slice(secondOffset, secondOffset + frameLength));
            expect(nativeFile.sliceSpy.mock.calls[3]?.slice(0, 2)).toEqual([pageThreeOffset, pageSize * 4]);
            await expect(store.readSlice(pageThreeOffset + 128, 32)).resolves.toStrictEqual(bytes.slice(pageThreeOffset + 128, pageThreeOffset + 160));
            expect(nativeFile.sliceSpy).toHaveBeenCalledTimes(4);
        } finally {
            nativeFile.sliceSpy.mockRestore();
        }
    });

    test('keeps native File reads scalar while an import session is active', async () => {
        const pageSize = 64 * 1024;
        const bytes = new Uint8Array(pageSize * 5);
        for (let page = 0; page < 5; ++page) {
            bytes.fill(page + 1, page * pageSize, (page + 1) * pageSize);
        }
        const nativeFile = createNativeReadableFile(bytes);
        const fileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({}));
        const state = {
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: bytes.byteLength,
            startOffset: 0,
            readFile: nativeFile.file,
            readSyncAccess: null,
            readSyncAccessPromise: null,
        };
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_segmentStates', [state]);
        Reflect.set(store, '_importSessionActive', true);
        const output = new Uint8Array(pageSize * 3);

        try {
            await Reflect.get(store, '_copyFileRangeIntoOutput').call(store, state, pageSize, pageSize * 3, output, 0);
            expect(output).toStrictEqual(bytes.slice(pageSize, pageSize * 4));
            expect(nativeFile.sliceSpy).toHaveBeenCalledTimes(3);
            expect(nativeFile.getArrayBufferReadCount()).toBe(3);
        } finally {
            nativeFile.sliceSpy.mockRestore();
        }
    });

    test('reads an import-overlay batch without entering the scalar async reader', async () => {
        const first = new Uint8Array([1, 2, 3, 4]);
        const second = new Uint8Array([5, 6, 7]);
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_importReadOverlayChunks', [first, second]);
        Reflect.set(store, '_importReadOverlayOffsets', [10, 14]);
        Reflect.set(store, '_importReadOverlayBytes', 7);
        Reflect.set(store, '_length', 17);
        const readSlice = vi.spyOn(store, 'readSlice');

        const results = await store.readSlicesDetailed([
            {offset: 11, length: 2},
            {offset: 13, length: 3},
            {offset: -1, length: 1},
        ]);

        expect(results).toStrictEqual([
            {status: 'ok', bytes: first.subarray(1, 3)},
            {status: 'ok', bytes: new Uint8Array([4, 5, 6])},
            {status: 'unavailable'},
        ]);
        expect(readSlice).not.toHaveBeenCalled();
    });

    test('does not classify a short in-memory batch slice as successful', async () => {
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_chunks', [new Uint8Array([1, 2, 3])]);
        Reflect.set(store, '_chunkOffsets', [0]);
        Reflect.set(store, '_length', 3);

        await expect(store.readSlicesDetailed([{offset: 2, length: 2}])).resolves.toStrictEqual([
            {status: 'unavailable'},
        ]);
    });

    test('settles every scalar fallback in a mixed storage batch', async () => {
        const store = new TermContentOpfsStore();
        const resolvers = new Map();
        const rejecters = new Map();
        vi.spyOn(store, 'readSlice').mockImplementation(async (offset) => await new Promise((resolve, reject) => {
            resolvers.set(offset, resolve);
            rejecters.set(offset, reject);
        }));

        const reading = store.readSlicesDetailed([
            {offset: 10, length: 1},
            {offset: 20, length: 1},
        ]);
        await vi.waitFor(() => expect(resolvers).toHaveLength(2));
        rejecters.get(10)(new Error('injected read failure'));
        resolvers.get(20)(new Uint8Array([2]));

        const results = await reading;
        expect(results[0]).toMatchObject({status: 'error', error: expect.any(Error)});
        expect(results[1]).toStrictEqual({status: 'ok', bytes: new Uint8Array([2])});
    });

    test('retries a page read invalidated by a newer file snapshot', async () => {
        const oldBytes = new Uint8Array([1, 2, 3, 4]);
        const newBytes = new Uint8Array([5, 6, 7, 8]);
        /** @type {() => void} */
        let releaseOldRead = () => {};
        const oldReadGate = new Promise((resolve) => {
            releaseOldRead = () => { resolve(void 0); };
        });
        const oldArrayBuffer = vi.fn(async () => {
            await oldReadGate;
            return oldBytes.buffer;
        });
        const oldFile = /** @type {File} */ (/** @type {unknown} */ ({
            size: oldBytes.byteLength,
            slice: vi.fn(() => ({arrayBuffer: oldArrayBuffer})),
        }));
        const newFile = /** @type {File} */ (/** @type {unknown} */ (createReadableFile(newBytes)));
        const oldFileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            getFile: vi.fn(async () => oldFile),
        }));
        const newFileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            getFile: vi.fn(async () => newFile),
        }));
        const oldState = {
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle: oldFileHandle,
            fileLength: oldBytes.byteLength,
            startOffset: 0,
            readFile: oldFile,
        };
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_fileHandle', oldFileHandle);
        Reflect.set(store, '_segmentStates', [oldState]);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_length', oldBytes.byteLength);

        const reading = store.readSlice(0, oldBytes.byteLength);
        await vi.waitFor(() => expect(oldArrayBuffer).toHaveBeenCalledOnce());
        const newState = {...oldState, fileHandle: newFileHandle, readFile: null};
        Reflect.set(store, '_fileHandle', newFileHandle);
        Reflect.set(store, '_segmentStates', [newState]);
        Reflect.get(store, '_invalidateReadState').call(store);
        releaseOldRead();

        await expect(reading).resolves.toStrictEqual(newBytes);
        expect(newFileHandle.getFile).toHaveBeenCalledOnce();
        expect(Reflect.get(store, '_readPageOperations')).toHaveLength(0);
        expect(Reflect.get(store, '_readPageCache').get('0:0')).toStrictEqual(newBytes);
    });

    test('keeps queued write failures sticky until rollback resets storage', async () => {
        const store = new TermContentOpfsStore();
        const writeError = new Error('injected write failure');
        const deferredWrite = {
            /** @type {(error: Error) => void} */
            reject: () => {},
        };
        vi.spyOn(store, '_writePendingChunksCoalesced').mockImplementation(() => {
            return new Promise((_, reject) => {
                deferredWrite.reject = reject;
            });
        });
        Reflect.set(store, '_queuedWriteChunks', [new Uint8Array([1])]);
        Reflect.set(store, '_queuedWriteBytes', 1);

        const drain = Reflect.get(store, '_drainQueuedWrites').call(store);
        Reflect.set(store, '_queuedWritePromise', drain);
        Reflect.get(store, '_queueWriteChunks').call(store, [new Uint8Array([2])]);
        deferredWrite.reject(writeError);
        await expect(drain).rejects.toBe(writeError);

        expect(Reflect.get(store, '_queuedWriteChunks')).toStrictEqual([]);
        expect(() => Reflect.get(store, '_queueWriteChunks').call(store, [new Uint8Array([3])])).toThrow(writeError);
        expect(Reflect.get(store, '_queuedWriteChunks')).toStrictEqual([]);
        await expect(Reflect.get(store, '_awaitQueuedWrites').call(store)).rejects.toBe(writeError);
    });

    test('queues a residual import write without waiting for persistence', async () => {
        const store = new TermContentOpfsStore();
        /** @type {{promise: Promise<void>, resolve: () => void}} */
        const releaseWriteDeferred = /** @type {{promise: Promise<void>, resolve: () => void}} */ (/** @type {unknown} */ (Promise.withResolvers()));
        const writeStarted = vi.fn();
        vi.spyOn(store, '_writePendingChunksCoalesced').mockImplementation(async () => {
            writeStarted();
            await releaseWriteDeferred.promise;
        });
        Reflect.set(store, '_fileHandle', {});
        Reflect.set(store, '_writable', {});
        Reflect.set(store, '_importSessionActive', true);
        Reflect.set(store, '_queueImportWritesEnabled', true);
        Reflect.set(store, '_pendingWriteChunks', [new Uint8Array([1, 2, 3])]);
        Reflect.set(store, '_pendingWriteBytes', 3);

        await expect(store.queuePendingImportWrites()).resolves.toBeUndefined();
        expect(writeStarted).toHaveBeenCalledOnce();
        expect(Reflect.get(store, '_pendingWriteBytes')).toBe(0);
        const queuedWritePromise = Reflect.get(store, '_queuedWritePromise');
        expect(queuedWritePromise).toBeInstanceOf(Promise);

        releaseWriteDeferred.resolve();
        await queuedWritePromise;
    });

    test('rollback survives a rejected queued write and does not create missing checkpoint files', async () => {
        const fileName = 'manabitan-term-content.bin';
        const createdName = 'manabitan-term-content^1.bin';
        const fileBytesByName = new Map([[fileName, new Uint8Array([1, 2, 3])]]);
        const root = createMutableDirectory(fileBytesByName);
        vi.stubGlobal('navigator', {storage: {getDirectory: vi.fn(async () => root)}});
        const store = new TermContentOpfsStore();
        await store.prepare();
        const checkpoint = await store.createImportCheckpoint();

        fileBytesByName.set(fileName, new Uint8Array([1, 2, 3, 4]));
        fileBytesByName.set(createdName, new Uint8Array([9]));
        Reflect.set(store, '_queuedWritePromise', Promise.reject(new Error('injected write failure')));
        await expect(store.rollbackImportSession(checkpoint)).resolves.toBeUndefined();
        expect(fileBytesByName.get(fileName)).toStrictEqual(new Uint8Array([1, 2, 3]));
        expect(fileBytesByName.has(createdName)).toBe(false);

        await expect(store.rollbackImportSession({
            segments: [{fileName: 'manabitan-term-content-2.bin', fileLength: 12}],
        })).rejects.toThrow(/Failed to roll back term-content import storage/);
        expect(fileBytesByName.has('manabitan-term-content-2.bin')).toBe(false);
    });

    test('rejects unsafe and non-canonical segment names in incomplete recovery inventories', async () => {
        const store = new TermContentOpfsStore();
        const makeHandle = (size = 1) => /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            kind: 'file',
            getFile: vi.fn(async () => ({size})),
        }));
        for (const fileName of [
            'manabitan-term-content^9007199254740992.bin',
            'manabitan-term-content^999999999999999999999999.bin',
            'manabitan-term-content^01.bin',
            'manabitan-term-content^0.bin',
            'manabitan-term-content^-1.bin',
        ]) {
            const root = /** @type {FileSystemDirectoryHandle} */ (/** @type {unknown} */ ({
                async *entries() {
                    yield ['manabitan-term-content.bin', makeHandle()];
                    yield [fileName, makeHandle()];
                },
            }));
            await expect(Reflect.get(store, '_loadSegmentStates').call(store, root, true))
                .rejects.toThrow(/Invalid term-content segment name/u);
        }

        for (const index of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY]) {
            expect(() => Reflect.get(store, '_getSegmentFileName').call(store, index))
                .toThrow(/safe integer range/u);
        }
    });

    test('reset does not delete an unsafe rounded segment alias', async () => {
        const baseName = 'manabitan-term-content.bin';
        const unsafeName = 'manabitan-term-content^9007199254740992.bin';
        const fileBytesByName = new Map([
            [baseName, new Uint8Array([1, 2, 3])],
            [unsafeName, new Uint8Array([9, 9, 9])],
        ]);
        const root = createMutableDirectory(fileBytesByName);
        vi.stubGlobal('navigator', {storage: {getDirectory: vi.fn(async () => root)}});
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_fileHandle', await root.getFileHandle(baseName));

        await expect(store.reset()).rejects.toThrow(/Invalid term-content segment name/u);

        expect(fileBytesByName.get(baseName)).toStrictEqual(new Uint8Array([1, 2, 3]));
        expect(fileBytesByName.get(unsafeName)).toStrictEqual(new Uint8Array([9, 9, 9]));
    });

    test('segment rotation rejects an unsafe successor before closing the active writable', async () => {
        const store = new TermContentOpfsStore();
        const closeWritable = vi.spyOn(/** @type {import('core').SafeAny} */ (store), '_closeWritable');
        Reflect.set(store, '_segmentStates', [{
            index: Number.MAX_SAFE_INTEGER,
            fileName: 'manabitan-term-content^9007199254740991.bin',
            fileHandle: {},
            fileLength: 128 * 1024 * 1024,
            startOffset: 0,
            readFile: null,
        }]);
        Reflect.set(store, '_writable', {});

        await expect(Reflect.get(store, '_rollActiveSegmentIfNeeded').call(store, 1))
            .rejects.toThrow(/safe integer range/u);
        expect(closeWritable).not.toHaveBeenCalled();
    });

    test('reset truncates a segment when unlink fails instead of leaving stale bytes', async () => {
        const fileName = 'manabitan-term-content.bin';
        const segmentName = 'manabitan-term-content^1.bin';
        const fileBytesByName = new Map([
            [fileName, new Uint8Array([1, 2, 3])],
            [segmentName, new Uint8Array([4, 5, 6])],
        ]);
        const root = createMutableDirectory(fileBytesByName, {
            removeEntryFailures: new Map([[segmentName, 1]]),
        });
        vi.stubGlobal('navigator', {storage: {getDirectory: vi.fn(async () => root)}});
        const store = new TermContentOpfsStore();
        await store.prepare();

        await expect(store.reset()).resolves.toBeUndefined();

        expect(fileBytesByName.get(fileName)).toStrictEqual(new Uint8Array());
        expect(fileBytesByName.get(segmentName)).toStrictEqual(new Uint8Array());
        expect(Reflect.get(store, '_length')).toBe(0);

        const reopened = new TermContentOpfsStore();
        await reopened.prepare();
        expect(Reflect.get(reopened, '_length')).toBe(0);
        expect(await reopened.readSlice(0, 1)).toBeNull();
    });

    test('reset fails closed when a stale segment cannot be removed or truncated', async () => {
        const fileName = 'manabitan-term-content.bin';
        const segmentName = 'manabitan-term-content^1.bin';
        const fileBytesByName = new Map([
            [fileName, new Uint8Array([1, 2, 3])],
            [segmentName, new Uint8Array([4, 5, 6])],
        ]);
        const baseRoot = createMutableDirectory(fileBytesByName, {
            removeEntryFailures: new Map([[segmentName, 1]]),
        });
        const segmentHandle = await baseRoot.getFileHandle(segmentName);
        const root = /** @type {FileSystemDirectoryHandle} */ (/** @type {unknown} */ ({
            getFileHandle: baseRoot.getFileHandle.bind(baseRoot),
            removeEntry: baseRoot.removeEntry.bind(baseRoot),
            async *entries() {
                for await (const [name, handle] of baseRoot.entries()) {
                    yield name === segmentName ?
                        [name, {
                            ...handle,
                            async createWritable() {
                                throw new Error('Injected truncate failure');
                            },
                            getFile: segmentHandle.getFile.bind(segmentHandle),
                        }] :
                        [name, handle];
                }
            },
        }));
        vi.stubGlobal('navigator', {storage: {getDirectory: vi.fn(async () => root)}});
        const store = new TermContentOpfsStore();
        await store.prepare();

        await expect(store.reset()).rejects.toThrow('Failed to reset term-content storage');

        expect(fileBytesByName.get(segmentName)).toStrictEqual(new Uint8Array([4, 5, 6]));
    });

    test('rejects an unsafe persisted segment map before publishing offsets', async () => {
        const store = new TermContentOpfsStore();
        const firstHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            kind: 'file',
            getFile: vi.fn(async () => ({size: Number.MAX_SAFE_INTEGER})),
        }));
        const secondHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            kind: 'file',
            getFile: vi.fn(async () => ({size: 1})),
        }));
        const root = /** @type {FileSystemDirectoryHandle} */ (/** @type {unknown} */ ({
            async *entries() {
                yield ['manabitan-term-content.bin', firstHandle];
                yield ['manabitan-term-content^1.bin', secondHandle];
            },
        }));

        await expect(Reflect.get(store, '_loadSegmentStates').call(store, root))
            .rejects.toThrow(/safe integer range/u);
        expect(Reflect.get(store, '_segmentStates')).toStrictEqual([]);
    });

    test('cold snapshot refresh rejects unsafe cumulative file sizes before publication', async () => {
        const store = new TermContentOpfsStore();
        const firstFile = /** @type {File} */ (/** @type {unknown} */ ({size: Number.MAX_SAFE_INTEGER}));
        const secondFile = /** @type {File} */ (/** @type {unknown} */ ({size: 1}));
        const firstHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            getFile: vi.fn(async () => firstFile),
        }));
        const secondHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            getFile: vi.fn(async () => secondFile),
        }));
        const first = {
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle: firstHandle,
            fileLength: 1,
            startOffset: 0,
            readFile: null,
        };
        const second = {
            index: 1,
            fileName: 'manabitan-term-content^1.bin',
            fileHandle: secondHandle,
            fileLength: 1,
            startOffset: 1,
            readFile: null,
        };
        Reflect.set(store, '_fileHandle', firstHandle);
        Reflect.set(store, '_length', 2);
        Reflect.set(store, '_segmentStates', [first, second]);

        await expect(store.ensureLoadedForRead()).rejects.toThrow(/safe integer range/u);
        expect(first.fileLength).toBe(1);
        expect(first.startOffset).toBe(0);
        expect(first.readFile).toBeNull();
        expect(second.fileLength).toBe(1);
        expect(second.startOffset).toBe(1);
        expect(second.readFile).toBeNull();
        expect(Reflect.get(store, '_length')).toBe(2);
        expect(Reflect.get(store, '_loadedForRead')).toBe(false);
    });

    test('segmented length overflow does not partially rewrite existing start offsets', () => {
        const store = new TermContentOpfsStore();
        const first = {
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle: {},
            fileLength: Number.MAX_SAFE_INTEGER,
            startOffset: 111,
            readFile: null,
        };
        const second = {
            index: 1,
            fileName: 'manabitan-term-content^1.bin',
            fileHandle: {},
            fileLength: 1,
            startOffset: 222,
            readFile: null,
        };
        Reflect.set(store, '_segmentStates', [first, second]);

        expect(() => Reflect.get(store, '_computeSegmentedLength').call(store))
            .toThrow(/safe integer range/u);
        expect(first.startOffset).toBe(111);
        expect(second.startOffset).toBe(222);
    });

    test('rejects an unsafe in-memory append before mutating storage state', async () => {
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_length', Number.MAX_SAFE_INTEGER - 1);
        const offsets = [123];
        const lengths = [456];

        await expect(store.appendBatchToArrays([new Uint8Array(2)], offsets, lengths))
            .rejects.toThrow(/safe integer range/u);

        expect(Reflect.get(store, '_length')).toBe(Number.MAX_SAFE_INTEGER - 1);
        expect(Reflect.get(store, '_chunks')).toStrictEqual([]);
        expect(Reflect.get(store, '_chunkOffsets')).toStrictEqual([]);
        expect(offsets).toStrictEqual([123]);
        expect(lengths).toStrictEqual([456]);
    });

    test('rejects unsafe primary derived-chunk planning before invoking the builder', async () => {
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_length', Number.MAX_SAFE_INTEGER - 1);
        const createDerivedChunks = vi.fn(() => [new Uint8Array(1)]);

        await expect(store.appendBatchWithDerivedChunks(
            [new Uint8Array(2)],
            createDerivedChunks,
        )).rejects.toThrow(/safe integer range/u);

        expect(createDerivedChunks).not.toHaveBeenCalled();
        expect(Reflect.get(store, '_length')).toBe(Number.MAX_SAFE_INTEGER - 1);
        expect(Reflect.get(store, '_chunks')).toStrictEqual([]);
    });

    test('rejects an unsafe derived-prefix reservation instead of publishing offsets', async () => {
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_length', Number.MAX_SAFE_INTEGER - 1);
        const operation = store.beginAppendBatchWithDerivedPrefix(
            Promise.resolve([new Uint8Array(1)]),
            [2],
            () => [new Uint8Array(2)],
        );

        await expect(operation.reserved).rejects.toThrow(/safe integer range/u);
        await expect(operation.completion).rejects.toThrow(/safe integer range/u);
        expect(Reflect.get(store, '_length')).toBe(Number.MAX_SAFE_INTEGER - 1);
        expect(Reflect.get(store, '_chunks')).toStrictEqual([]);
    });

    test('rejects an unsafe buffered OPFS cursor before append admission', async () => {
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_fileHandle', {});
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle: {},
            fileLength: Number.MAX_SAFE_INTEGER,
            startOffset: 0,
            readFile: null,
        }]);
        Reflect.set(store, '_pendingWriteBytes', 1);

        await expect(store.appendBatch([new Uint8Array(1)]))
            .rejects.toThrow(/safe integer range/u);
        expect(Reflect.get(store, '_pendingWriteChunks')).toStrictEqual([]);
    });

    test('appends primary and offset-derived chunks in one logical mutation', async () => {
        const store = new TermContentOpfsStore();
        const result = await store.appendBatchWithDerivedChunks(
            [new Uint8Array([1, 2]), new Uint8Array([3])],
            (offsets, lengths) => [new Uint8Array([offsets[0], lengths[0], offsets[1], lengths[1]])],
        );

        expect(result).toStrictEqual({
            primaryOffsets: [0, 2],
            primaryLengths: [2, 1],
            derivedOffsets: [3],
            derivedLengths: [4],
        });
        expect(await store.readSlice(0, 7)).toStrictEqual(new Uint8Array([1, 2, 3, 0, 2, 2, 1]));
    });

    test('does not mutate storage when derived chunk construction fails', async () => {
        const store = new TermContentOpfsStore();
        await store.appendBatch([new Uint8Array([7, 8])]);

        await expect(store.appendBatchWithDerivedChunks(
            [new Uint8Array([9])],
            () => { throw new Error('derive failed'); },
        )).rejects.toThrow('derive failed');
        expect(await store.readSlice(0, 3)).toBeNull();
        expect(await store.readSlice(0, 2)).toStrictEqual(new Uint8Array([7, 8]));
    });

    test('reserves derived-prefix offsets while primary chunks are pending', async () => {
        const store = new TermContentOpfsStore();
        /** @type {(value: Uint8Array[]) => void} */
        let resolvePrimary = () => {};
        const primaryChunks = new Promise((resolve) => { resolvePrimary = resolve; });
        const operation = store.beginAppendBatchWithDerivedPrefix(
            primaryChunks,
            new Uint32Array([2, 3]),
            (offsets, lengths) => [
                new Uint8Array([offsets[0], lengths[0]]),
                new Uint8Array([offsets[1], lengths[1], 9]),
            ],
        );

        await expect(operation.reserved).resolves.toStrictEqual({
            derivedOffsets: [0, 2],
            derivedLengths: [2, 3],
        });
        expect(Reflect.get(store, '_length')).toBe(0);
        resolvePrimary([new Uint8Array([1, 2]), new Uint8Array([3])]);
        await expect(operation.completion).resolves.toStrictEqual({
            primaryOffsets: [5, 7],
            primaryLengths: [2, 1],
            derivedOffsets: [0, 2],
            derivedLengths: [2, 3],
        });
        expect(await store.readSlice(0, 8)).toStrictEqual(new Uint8Array([5, 2, 7, 1, 9, 1, 2, 3]));
    });

    test('releases a derived-prefix reservation after primary production fails', async () => {
        const store = new TermContentOpfsStore();
        const operation = store.beginAppendBatchWithDerivedPrefix(
            Promise.reject(new Error('injected compression failure')),
            [4],
            () => [new Uint8Array(4)],
        );

        await expect(operation.reserved).resolves.toStrictEqual({derivedOffsets: [0], derivedLengths: [4]});
        await expect(operation.completion).rejects.toThrow('injected compression failure');
        expect(Reflect.get(store, '_length')).toBe(0);
        await expect(store.appendBatch([new Uint8Array([1])])).resolves.toStrictEqual([{offset: 0, length: 1}]);
    });

    test('releases a derived-prefix reservation after reference construction fails', async () => {
        const store = new TermContentOpfsStore();
        const operation = store.beginAppendBatchWithDerivedPrefix(
            Promise.resolve([new Uint8Array([1, 2])]),
            [4],
            () => { throw new Error('injected reference construction failure'); },
        );

        await expect(operation.reserved).resolves.toStrictEqual({derivedOffsets: [0], derivedLengths: [4]});
        await expect(operation.completion).rejects.toThrow('injected reference construction failure');
        expect(Reflect.get(store, '_length')).toBe(0);
        await expect(store.appendBatch([new Uint8Array([3])])).resolves.toStrictEqual([{offset: 0, length: 1}]);
    });

    test('writes coalesced Blob data continuously across file segments', async () => {
        const maxSegmentBytes = 128 * 1024 * 1024;
        const firstWritable = {
            write: vi.fn(/** @type {(data: Blob) => Promise<void>} */ (async (_data) => {})),
            close: vi.fn(async () => {}),
        };
        const secondWritable = {
            write: vi.fn(/** @type {(data: Blob) => Promise<void>} */ (async (_data) => {})),
            close: vi.fn(async () => {}),
            seek: vi.fn(async () => {}),
        };
        const firstFileHandle = {createWritable: vi.fn(async () => firstWritable)};
        const secondFileHandle = {
            createWritable: vi.fn(async () => secondWritable),
            getFile: vi.fn(async () => ({size: 0})),
        };
        vi.stubGlobal('navigator', {
            storage: {
                getDirectory: vi.fn(async () => ({
                    getFileHandle: vi.fn(async () => secondFileHandle),
                })),
            },
        });

        const store = new TermContentOpfsStore();
        Reflect.set(store, '_writable', firstWritable);
        Reflect.set(store, '_fileHandle', firstFileHandle);
        Reflect.set(store, '_length', maxSegmentBytes - 2);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle: firstFileHandle,
            fileLength: maxSegmentBytes - 2,
            startOffset: 0,
            readFile: null,
        }]);

        await Reflect.get(store, '_writeDataToActiveSegments').call(store, new Blob([new Uint8Array([1, 2, 3, 4])]));

        expect(firstWritable.write).toHaveBeenCalledTimes(1);
        expect(Reflect.get(firstWritable.write.mock.calls[0][0], 'size')).toBe(2);
        expect(secondWritable.write).toHaveBeenCalledTimes(1);
        expect(Reflect.get(secondWritable.write.mock.calls[0][0], 'size')).toBe(2);
        expect(Reflect.get(store, '_segmentStates')).toHaveLength(2);
        expect(Reflect.get(store, '_length')).toBe(maxSegmentBytes + 2);
    });

    test.each(['blob', 'uint8array'])('rolls %s writes from a writable segment into a sync-handle segment without losing tail bytes', async (kind) => {
        const maxSegmentBytes = 128 * 1024 * 1024;
        /** @type {Uint8Array[]} */
        const firstWritten = [];
        const firstWritable = {
            write: vi.fn(/** @type {(data: Blob|Uint8Array) => Promise<void>} */ (async (data) => {
                firstWritten.push(data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data));
            })),
            close: vi.fn(async () => {}),
        };
        /** @type {number[]} */
        const secondBytes = [];
        const secondSyncAccess = {
            getSize: () => secondBytes.length,
            write: vi.fn((/** @type {Uint8Array} */ bytes, /** @type {{at?: number}} */ options = {}) => {
                const start = options.at ?? secondBytes.length;
                for (let i = 0; i < bytes.byteLength; ++i) {
                    secondBytes[start + i] = bytes[i];
                }
                return bytes.byteLength;
            }),
            truncate: vi.fn(() => {}),
            flush: vi.fn(() => {}),
            close: vi.fn(() => {}),
        };
        const firstFileHandle = {createWritable: vi.fn(async () => firstWritable)};
        const secondFileHandle = {
            createSyncAccessHandle: vi.fn(async () => secondSyncAccess),
            getFile: vi.fn(async () => ({size: 0})),
        };
        vi.stubGlobal('navigator', {
            storage: {
                getDirectory: vi.fn(async () => ({
                    getFileHandle: vi.fn(async () => secondFileHandle),
                })),
            },
        });

        const store = new TermContentOpfsStore();
        Reflect.set(store, '_importSessionActive', true);
        Reflect.set(store, '_writable', firstWritable);
        Reflect.set(store, '_fileHandle', firstFileHandle);
        Reflect.set(store, '_length', maxSegmentBytes - 2);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle: firstFileHandle,
            fileLength: maxSegmentBytes - 2,
            startOffset: 0,
            readFile: null,
        }]);

        const payload = Uint8Array.of(10, 20, 30, 40, 50);
        await Reflect.get(store, '_writeDataToActiveSegments').call(
            store,
            kind === 'blob' ? new Blob([payload]) : payload,
            true,
        );
        await Reflect.get(store, '_closeWritable').call(store);

        expect(firstWritten).toEqual([Uint8Array.of(10, 20)]);
        expect(Uint8Array.from(secondBytes)).toStrictEqual(Uint8Array.of(30, 40, 50));
        expect(secondSyncAccess.flush).toHaveBeenCalledTimes(1);
        expect(secondSyncAccess.close).toHaveBeenCalledTimes(1);
        expect(Reflect.get(store, '_length')).toBe(maxSegmentBytes + 3);
    });

    test('reopens and retries a Blob write when Chromium closes the stream', async () => {
        const closingError = new Error('Cannot write to a closed or closing stream');
        const firstWritable = {write: vi.fn(async () => { throw closingError; })};
        const recoveredWritable = {write: vi.fn(async () => {}), seek: vi.fn(async () => {})};
        const fileHandle = {createWritable: vi.fn(async () => recoveredWritable)};
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_writable', firstWritable);
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: 10,
            startOffset: 0,
            readFile: null,
        }]);

        const payload = new Blob([new Uint8Array([1, 2, 3])]);
        await Reflect.get(store, '_writeDataToActiveSegments').call(store, payload);

        expect(firstWritable.write.mock.calls[0].at(0)).toBe(payload);
        expect(recoveredWritable.write.mock.calls[0].at(0)).toBe(payload);
        expect(fileHandle.createWritable).toHaveBeenCalledTimes(1);
        expect(recoveredWritable.seek).toHaveBeenCalledWith(10);
        expect(recoveredWritable.write).toHaveBeenCalledTimes(1);
        expect(Reflect.get(store, '_length')).toBe(13);
    });

    test('reads the pre-import snapshot without waiting for queued append writes', async () => {
        const initialBytes = new Uint8Array([1, 2, 3, 4]);
        const store = new TermContentOpfsStore();
        /** @type {{promise: Promise<void>, resolve: () => void}} */
        const writeStartedDeferred = /** @type {{promise: Promise<void>, resolve: () => void}} */ (/** @type {unknown} */ (Promise.withResolvers()));
        /** @type {{promise: Promise<void>, resolve: () => void}} */
        const releaseWriteDeferred = /** @type {{promise: Promise<void>, resolve: () => void}} */ (/** @type {unknown} */ (Promise.withResolvers()));
        const writeStarted = writeStartedDeferred.promise;
        {
            const writable = {
                seek: vi.fn(async () => {}),
                close: vi.fn(async () => {}),
                write: vi.fn(async () => {
                    writeStartedDeferred.resolve();
                    await releaseWriteDeferred.promise;
                }),
            };
            const fileHandle = {
                createWritable: vi.fn(async () => writable),
                getFile: vi.fn(async () => createReadableFile(initialBytes)),
            };
            Reflect.set(store, '_fileHandle', fileHandle);
            Reflect.set(store, '_segmentStates', [{
                index: 0,
                fileName: 'manabitan-term-content.bin',
                fileHandle,
                fileLength: initialBytes.byteLength,
                startOffset: 0,
                readFile: createReadableFile(initialBytes),
            }]);
            Reflect.set(store, '_loadedForRead', true);
            Reflect.set(store, '_length', initialBytes.byteLength);
            Reflect.set(store, '_importSessionActive', true);
            Reflect.set(store, '_flushThresholdBytes', 1);
            store.setQueueImportWritesEnabled(true);
        }

        await store.appendBatch([new Uint8Array([5, 6]), new Uint8Array([7, 8])]);
        await writeStarted;

        await expect(store.readSlice(1, 2)).resolves.toStrictEqual(new Uint8Array([2, 3]));
        await expect(store.readSlice(4, 4)).resolves.toStrictEqual(new Uint8Array([5, 6, 7, 8]));
        expect(Reflect.get(store, '_loadedForRead')).toBe(true);
        expect(store.getDebugState()).toMatchObject({
            importReadOverlayChunkCount: 2,
            importReadOverlayBytes: 4,
        });

        releaseWriteDeferred.resolve();
        await store.endImportSession();
        expect(Reflect.get(store, '_loadedForRead')).toBe(false);
        expect(store.getDebugState()).toMatchObject({
            importReadOverlayChunkCount: 0,
            importReadOverlayBytes: 0,
        });
    });

    test('import append offsets include bytes in active queued writes', async () => {
        const store = new TermContentOpfsStore();
        /** @type {{promise: Promise<void>, resolve: () => void}} */
        const writeStartedDeferred = /** @type {{promise: Promise<void>, resolve: () => void}} */ (/** @type {unknown} */ (Promise.withResolvers()));
        /** @type {{promise: Promise<void>, resolve: () => void}} */
        const releaseWriteDeferred = /** @type {{promise: Promise<void>, resolve: () => void}} */ (/** @type {unknown} */ (Promise.withResolvers()));
        let writeCount = 0;
        const writeStarted = writeStartedDeferred.promise;
        {
            const writable = {
                seek: vi.fn(async () => {}),
                close: vi.fn(async () => {}),
                write: vi.fn(async () => {
                    ++writeCount;
                    if (writeCount === 1) {
                        writeStartedDeferred.resolve();
                        await releaseWriteDeferred.promise;
                    }
                }),
            };
            const fileHandle = {
                createWritable: vi.fn(async () => writable),
                getFile: vi.fn(async () => createReadableFile(new Uint8Array(0))),
            };
            Reflect.set(store, '_fileHandle', fileHandle);
            Reflect.set(store, '_segmentStates', [{
                index: 0,
                fileName: 'manabitan-term-content.bin',
                fileHandle,
                fileLength: 0,
                startOffset: 0,
                readFile: null,
            }]);
            Reflect.set(store, '_importSessionActive', true);
            Reflect.set(store, '_flushThresholdBytes', 1);
            store.setQueueImportWritesEnabled(true);
        }

        /** @type {number[]} */
        const firstOffsets = [];
        /** @type {number[]} */
        const firstLengths = [];
        await store.appendBatchToArrays([new Uint8Array([1, 2, 3])], firstOffsets, firstLengths);
        await writeStarted;

        /** @type {number[]} */
        const secondOffsets = [];
        /** @type {number[]} */
        const secondLengths = [];
        await store.appendBatchToArrays([new Uint8Array([4, 5])], secondOffsets, secondLengths);

        expect(firstOffsets).toStrictEqual([0]);
        expect(firstLengths).toStrictEqual([3]);
        expect(secondOffsets).toStrictEqual([3]);
        expect(secondLengths).toStrictEqual([2]);

        releaseWriteDeferred.resolve();
        await store.endImportSession();
    });

    test('readSlice recovers after transient NotReadableError and returns bytes', async () => {
        const bytes = new Uint8Array([11, 12, 13, 14, 15, 16]);
        const store = new TermContentOpfsStore();
        const readableFile = createReadableFile(bytes);
        const fileHandle = {
            getFile: vi.fn(async () => readableFile),
        };
        const unreadableFile = {
            size: bytes.byteLength,
            slice() {
                return {
                    async arrayBuffer() {
                        throw createNotReadableError();
                    },
                };
            },
        };
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_readFile', unreadableFile);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: bytes.byteLength,
            startOffset: 0,
            readFile: unreadableFile,
        }]);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_length', bytes.byteLength);

        const result = await store.readSlice(1, 4);

        expect(result).toStrictEqual(new Uint8Array([12, 13, 14, 15]));
        expect(fileHandle.getFile).toHaveBeenCalledTimes(1);
    });

    test('readSlice returns null (without throwing) when NotReadableError is persistent', async () => {
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const store = new TermContentOpfsStore();
        const fileHandle = {
            getFile: vi.fn(async () => {
                throw createNotReadableError('still unreadable');
            }),
        };
        const unreadableFile = {
            size: bytes.byteLength,
            slice() {
                return {
                    async arrayBuffer() {
                        throw createNotReadableError('unreadable on slice');
                    },
                };
            },
        };
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_readFile', unreadableFile);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: bytes.byteLength,
            startOffset: 0,
            readFile: unreadableFile,
        }]);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_length', bytes.byteLength);

        const result = await store.readSlice(0, bytes.byteLength);

        expect(result).toBeNull();
        expect(fileHandle.getFile).toHaveBeenCalledTimes(2);
    });

    test.each(['recovered', 'unavailable', 'corrupt'])('lookup prefetch preserves stale snapshot recovery (%s)', async (outcome) => {
        const persistent = outcome === 'unavailable';
        const database = new DictionaryDatabase();
        const store = /** @type {TermContentOpfsStore} */ (Reflect.get(database, '_termContentStore'));
        const recordStore = Reflect.get(database, '_termRecordStore');
        const bytes = new TextEncoder().encode(JSON.stringify({
            definitionTags: '', termTags: '', rules: '', glossary: ['readable definition'],
        }));
        const unreadable = createNotReadableError('stale File snapshot');
        const arrayBuffer = vi.fn(async () => { throw unreadable; });
        const staleFile = {size: bytes.byteLength, slice: () => ({arrayBuffer})};
        const fileHandle = {
            getFile: vi.fn(async () => {
                if (persistent) { throw unreadable; }
                const freshBytes = Uint8Array.from(bytes);
                if (outcome === 'corrupt') { freshBytes[0] = 0x5d; }
                return createReadableFile(freshBytes);
            }),
        };
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_length', bytes.byteLength);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: bytes.byteLength,
            startOffset: 0,
            readFile: staleFile,
        }]);
        vi.spyOn(recordStore, 'getByIdsAsync').mockResolvedValue(new Map([[1, {
            id: 1,
            dictionary: 'test',
            expression: '語',
            reading: 'ご',
            score: 0,
            sequence: 1,
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: bytes.byteLength,
            entryContentDictName: 'raw',
        }]]));
        const mark = vi.spyOn(recordStore, 'markDictionaryReimportRequired');
        const request = database._fetchTermRowsByIds([1]);
        if (persistent) {
            await expect(request).rejects.toThrow('Dictionary content is temporarily unavailable');
            expect(fileHandle.getFile).toHaveBeenCalledTimes(2);
            expect(Reflect.get(database, '_termRowCache').size).toBe(0);
        } else if (outcome === 'corrupt') {
            await expect(request).rejects.toThrow('Dictionary term content is malformed');
            expect(fileHandle.getFile).toHaveBeenCalledOnce();
            expect(mark).toHaveBeenCalledOnce();
            expect(Reflect.get(database, '_termRowCache').size).toBe(0);
        } else {
            const rows = await request;
            expect(rows.get(1)?.glossary).toEqual(['readable definition']);
            expect(fileHandle.getFile).toHaveBeenCalledOnce();
        }
        expect(arrayBuffer).toHaveBeenCalledTimes(2);
        if (outcome !== 'corrupt') { expect(mark).not.toHaveBeenCalled(); }
        expect(Reflect.get(store, '_readPageOperations').size).toBe(0);
    });

    test.each(['snapshot-shrink', 'cached-snapshot-shrink', 'stale-snapshot-shrink', 'short-page', 'io-error'])('lookup classifies concrete content loss separately from I/O failure (%s)', async (fault) => {
        const database = new DictionaryDatabase();
        const store = /** @type {TermContentOpfsStore} */ (Reflect.get(database, '_termContentStore'));
        const recordStore = Reflect.get(database, '_termRecordStore');
        const bytes = new TextEncoder().encode(JSON.stringify({
            definitionTags: '', termTags: '', rules: '', glossary: ['readable definition'],
        }));
        const shortened = createReadableFile(bytes.slice(0, -1));
        const readFile = {
            size: bytes.byteLength,
            slice: () => ({arrayBuffer: async () => {
                if (fault === 'stale-snapshot-shrink') { throw createNotReadableError('stale File snapshot'); }
                if (fault === 'io-error') { throw new Error('temporary I/O failure'); }
                return (fault === 'short-page' ? bytes.slice(0, -1) : bytes).buffer;
            }}),
        };
        const fileHandle = {getFile: vi.fn(async () => shortened)};
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_length', bytes.byteLength);
        Reflect.set(store, '_loadedForRead', fault !== 'snapshot-shrink');
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: bytes.byteLength,
            startOffset: 0,
            readFile: fault === 'snapshot-shrink' ? null : readFile,
        }]);
        vi.spyOn(recordStore, 'getByIdsAsync').mockResolvedValue(new Map([[1, {
            id: 1,
            dictionary: 'test',
            expression: '語',
            reading: 'ご',
            score: 0,
            sequence: 1,
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: bytes.byteLength,
            entryContentDictName: 'raw',
        }]]));
        const mark = vi.spyOn(recordStore, 'markDictionaryReimportRequired');
        if (fault === 'cached-snapshot-shrink') {
            expect((await database._fetchTermRowsByIds([1])).get(1)?.glossary).toEqual(['readable definition']);
            expect(Reflect.get(database, '_termRowCache').size).toBe(1);
            Reflect.get(store, '_invalidateReadState').call(store);
        }
        const pending = database._fetchTermRowsByIds([1]);
        if (fault === 'io-error') {
            await expect(pending).rejects.toThrow('temporary I/O failure');
            expect(mark).not.toHaveBeenCalled();
        } else {
            await expect(pending).rejects.toThrow('Dictionary content is damaged and must be re-imported');
            expect(mark).toHaveBeenCalledExactlyOnceWith('test', expect.any(String));
        }
        expect(Reflect.get(database, '_termRowCache').size).toBe(0);
        expect(Reflect.get(store, '_readPageOperations').size).toBe(0);
    });

    test.each(['prepare', 'prefetch'])('obsolete %s integrity failures cannot clear current-generation content caches', async (phase) => {
        const database = new DictionaryDatabase();
        const store = /** @type {TermContentOpfsStore} */ (Reflect.get(database, '_termContentStore'));
        const recordStore = Reflect.get(database, '_termRecordStore');
        const blocks = Reflect.get(database, '_termContentBlockStore');
        const clearBlocks = vi.spyOn(blocks, 'clearCache');
        const mark = vi.spyOn(recordStore, 'markDictionaryReimportRequired');
        const entered = deferPromise();
        const release = deferPromise();
        const failure = async () => {
            entered.resolve(void 0);
            await release.promise;
            throw new TermContentIntegrityError('old generation segment shrink');
        };
        vi.spyOn(store, 'ensureLoadedForRead').mockResolvedValue(void 0);
        vi.spyOn(recordStore, 'getByIdsAsync').mockResolvedValue(new Map([[1, {
            id: 1,
            dictionary: 'old',
            expression: '語',
            reading: 'ご',
            score: 0,
            sequence: 1,
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 10,
            entryContentDictName: 'raw',
        }]]));
        if (phase === 'prepare') {
            vi.spyOn(store, 'ensureLoadedForRead').mockImplementationOnce(failure);
        } else {
            vi.spyOn(store, 'warmSlices').mockImplementationOnce(failure);
        }
        const pending = database._fetchTermRowsByIds([1]);
        await entered.promise;
        Reflect.set(database, '_directTermIndexGeneration', Reflect.get(database, '_directTermIndexGeneration') + 1);
        const current = {id: 99, dictionary: 'new', expression: '新', reading: 'しん', definitionTags: null, rules: '', score: 0, glossary: ['new definition']};
        Reflect.get(database, '_termRowCache').set(99, current);
        const content = {definitionTags: null, termTags: '', rules: '', glossary: ['new definition']};
        Reflect.get(database, '_termEntryContentCache').set('current', content);
        release.resolve(void 0);
        await expect(pending).rejects.toThrow('Dictionary content is temporarily unavailable because lookup state changed');
        expect(Reflect.get(database, '_termRowCache').get(99)).toBe(current);
        expect(Reflect.get(database, '_termEntryContentCache').get('current')).toBe(content);
        expect(clearBlocks).not.toHaveBeenCalled();
        expect(mark).not.toHaveBeenCalled();
    });

    test('prefetch cannot hide proven snapshot damage behind an existing decoded definition', async () => {
        const database = new DictionaryDatabase();
        const store = /** @type {TermContentOpfsStore} */ (Reflect.get(database, '_termContentStore'));
        const recordStore = Reflect.get(database, '_termRecordStore');
        const bytes = new TextEncoder().encode(JSON.stringify({
            definitionTags: '', termTags: '', rules: '', glossary: ['readable definition'],
        }));
        let currentFile = createReadableFile(bytes);
        const fileHandle = {getFile: vi.fn(async () => currentFile)};
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_length', bytes.byteLength);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: bytes.byteLength,
            startOffset: 0,
            readFile: currentFile,
        }]);
        const records = new Map([[1, {
            id: 1,
            dictionary: 'test',
            expression: '語',
            reading: 'ご',
            score: 0,
            sequence: 1,
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: bytes.byteLength,
            entryContentDictName: 'raw',
        }]]);
        const lookup = vi.spyOn(recordStore, 'getByIdsAsync').mockResolvedValue(records);
        expect((await database._fetchTermRowsByIds([1])).get(1)?.glossary).toEqual(['readable definition']);
        // Row eviction leaves the shared decoded definition in its own cache.
        Reflect.get(database, '_termRowCache').clear();
        expect(Reflect.get(database, '_termEntryContentCache').size).toBe(1);
        const entered = deferPromise();
        const release = deferPromise();
        lookup.mockImplementationOnce(async () => {
            entered.resolve(void 0);
            await release.promise;
            return records;
        });
        const mark = vi.spyOn(recordStore, 'markDictionaryReimportRequired');
        const pending = database._fetchTermRowsByIds([1]);
        await entered.promise;
        currentFile = createReadableFile(bytes.slice(0, -1));
        Reflect.get(store, '_invalidateReadState').call(store);
        release.resolve(void 0);
        await expect(pending).rejects.toThrow('Dictionary content is damaged and must be re-imported');
        expect(mark).toHaveBeenCalledExactlyOnceWith('test', expect.any(String));
        expect(Reflect.get(database, '_termRowCache').size).toBe(0);
        expect(Reflect.get(database, '_termEntryContentCache').size).toBe(0);
    });

    test.each(['NotReadableError', 'unknown', 'undefined'])('prefetch joins active pages before settling %s failure', async (kind) => {
        const store = new TermContentOpfsStore();
        const peerStarted = deferPromise();
        const releasePeer = deferPromise();
        const failed = deferPromise();
        const pageSize = 64 * 1024;
        const fileLength = pageSize * 10;
        const error = kind === 'NotReadableError' ?
            createNotReadableError() :
            (kind === 'unknown' ? new Error('unclassified page read error') : void 0);
        /**
         * @param {number} offset
         * @param {number} end
         * @returns {Promise<ArrayBuffer>}
         */
        const readPage = async (offset, end) => {
            if (offset === 0) {
                await failed.promise;
                throw error;
            }
            peerStarted.resolve(void 0);
            await releasePeer.promise;
            return new ArrayBuffer(end - offset);
        };
        const reads = vi.fn(readPage);
        const file = {size: fileLength, slice: (/** @type {number} */ start, /** @type {number} */ end) => ({arrayBuffer: () => reads(start, end)})};
        const fileHandle = {getFile: vi.fn(async () => file)};
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_length', fileLength);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength,
            startOffset: 0,
            readFile: file,
        }]);
        let settled = false;
        const operation = store.warmSlices([{offset: 0, length: fileLength}]).then(
            () => { settled = true; return {ok: true, error: null}; },
            (error) => { settled = true; return {ok: false, error}; },
        );
        try {
            await peerStarted.promise;
            failed.resolve(void 0);
            await new Promise((resolve) => { setImmediate(resolve); });
            const settledBeforePeers = settled;
            releasePeer.resolve(void 0);
            const result = await operation;
            expect(settledBeforePeers).toBe(false);
            expect(result.ok).toBe(kind === 'NotReadableError');
            if (kind !== 'NotReadableError') { expect(result.error).toBe(error); }
            expect(reads).toHaveBeenCalledTimes(8);
            expect(Reflect.get(store, '_readPageOperations').size).toBe(0);
        } finally {
            failed.resolve(void 0);
            releasePeer.resolve(void 0);
            await operation;
        }
    });

    test('prefetch does not hide an unclassified peer failure behind a stale snapshot', async () => {
        const store = new TermContentOpfsStore();
        const unexpected = new Error('unclassified peer failure');
        const pageSize = 64 * 1024;
        const file = {
            size: pageSize * 2,
            slice(/** @type {number} */ start) {
                return {async arrayBuffer() { throw start === 0 ? createNotReadableError() : unexpected; }};
            },
        };
        const fileHandle = {};
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_length', file.size);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: file.size,
            startOffset: 0,
            readFile: file,
        }]);
        await expect(store.warmSlices([{offset: 0, length: file.size}])).rejects.toBe(unexpected);
        expect(Reflect.get(store, '_readPageOperations').size).toBe(0);
    });

    test('single-chunk first legacy sync write fast path records write metrics', async () => {
        const store = new TermContentOpfsStore();
        /** @type {number[]} */
        const writes = [];
        const fileHandle = {};
        let position = 0;
        const fakeWriter = {
            get position() { return position; },
            async writeChunks(/** @type {Uint8Array[]} */ chunks) {
                for (const c of chunks) {
                    writes.push(c.byteLength);
                    position += c.byteLength;
                }
            },
        };
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: 0,
            startOffset: 0,
        }]);
        Reflect.set(store, '_activeSegmentIndex', 0);
        Reflect.set(store, '_firstLegacySyncWriter', {
            active: true,
            fileHandle,
            writer: fakeWriter,
        });
        Reflect.set(store, '_length', 0);
        const payload = new Uint8Array(128);
        await /** @type {{_writeDataToActiveSegmentsInternal: (data: Uint8Array, recordMetrics: boolean) => Promise<void>}} */ (/** @type {unknown} */ (store))._writeDataToActiveSegmentsInternal(payload, true);
        expect(writes).toEqual([128]);
        const metrics = Reflect.get(store, '_writeDrainMetrics');
        expect(metrics.writeCallCount).toBe(1);
        expect(metrics.singleChunkWriteCount).toBe(1);
        expect(metrics.totalWriteBytes).toBe(128);
    });

    test('beginDirectReadSession declines while pending, queued, or in-flight writes exist', async () => {
        const store = new TermContentOpfsStore();
        const createSyncAccessHandle = vi.fn(async () => ({
            read: () => 0,
            getSize: () => 64,
            close: () => {},
        }));
        const fileHandle = {createSyncAccessHandle};
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_length', 64);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: 64,
            startOffset: 0,
            readFile: null,
        }]);
        for (const field of ['_pendingWriteBytes', '_queuedWriteBytes', '_inFlightWriteBytes']) {
            Reflect.set(store, field, 16);
            expect(await store.beginDirectReadSession()).toBeNull();
            Reflect.set(store, field, 0);
        }
        expect(createSyncAccessHandle).not.toHaveBeenCalled();
    });

    test('_fetchTermRowsByIds does not crash or retry beginDirectReadSession when already loaded', async () => {
        const db = new DictionaryDatabase();
        const beginDirectReadSession = vi.fn(async () => { throw new Error('read-only sync access unsupported'); });
        const ensureLoadedForRead = vi.fn(async () => {});
        Reflect.set(db, '_termContentStore', {
            isLoadedForRead: () => true,
            beginDirectReadSession,
            ensureLoadedForRead,
        });
        const cachedRow = /** @type {import('dictionary-database').DatabaseTermEntryWithId} */ ({
            id: 1,
            dictionary: 'Dict',
            expression: '日本',
            reading: 'にほん',
            definitionTags: '',
            rules: '',
            score: 0,
            glossary: ['Japan'],
            sequence: 1,
            termTags: '',
        });
        Reflect.get(db, '_termRowCache').set(1, cachedRow);
        const rows = await /** @type {{_fetchTermRowsByIds: (ids: Iterable<number>) => Promise<Map<number, unknown>>}} */ (/** @type {unknown} */ (db))._fetchTermRowsByIds([1]);
        expect(rows.get(1)).toBe(cachedRow);
        expect(beginDirectReadSession).toHaveBeenCalledTimes(1);
        expect(ensureLoadedForRead).toHaveBeenCalledTimes(1);
    });

    test('_deserializeMediaRow copies SharedArrayBuffer-backed external media into an ArrayBuffer', async () => {
        const db = new DictionaryDatabase();
        const shared = new SharedArrayBuffer(4);
        const sharedView = new Uint8Array(shared);
        sharedView.set([10, 20, 30, 40]);
        Reflect.set(db, '_readRetainedTermContentBytes', vi.fn(async () => sharedView));
        const media = await /** @type {{_deserializeMediaRow: (row: unknown) => Promise<import('dictionary-database').MediaDataArrayBufferContent>}} */ (/** @type {unknown} */ (db))._deserializeMediaRow({
            dictionary: 'Dict',
            path: 'img.png',
            mediaType: 'image/png',
            width: 0,
            height: 0,
            content: new ArrayBuffer(0),
            contentOffset: 0,
            contentLength: 4,
            contentCompressionMethod: 0,
            contentUncompressedLength: 4,
        });
        expect(media.content).toBeInstanceOf(ArrayBuffer);
        expect([...new Uint8Array(media.content)]).toEqual([10, 20, 30, 40]);
    });

    test('Uint8Array write crossing segment boundary stays on sync writers without falling back to createWritable', async () => {
        const store = new TermContentOpfsStore();
        const seg0Limit = 128 * 1024 * 1024;
        const seg0Initial = seg0Limit - 16;
        /** @type {number[]} */
        const seg0Writes = [];
        /** @type {number[]} */
        const seg1Writes = [];
        let seg0Position = seg0Initial;
        let seg1Position = 0;
        let createWritableCalls = 0;
        const seg0Handle = {
            createWritable: vi.fn(async () => {
                ++createWritableCalls;
                throw new Error('Unexpected createWritable fallback on segment 0');
            }),
        };
        const seg1Handle = {
            getFile: async () => ({size: 0}),
            createSyncAccessHandle: async () => ({
                getSize: () => seg1Position,
                write: (/** @type {Uint8Array} */ buf, /** @type {{at?: number}} */ opts) => {
                    expect(opts?.at).toBe(seg1Position);
                    seg1Writes.push(buf.byteLength);
                    seg1Position += buf.byteLength;
                    return buf.byteLength;
                },
                flush: () => {},
                close: () => {},
            }),
            createWritable: vi.fn(async () => {
                ++createWritableCalls;
                throw new Error('Unexpected createWritable fallback on segment 1');
            }),
        };
        const reservation = {
            access: {close: () => {}},
            writer: /** @type {unknown} */ (null),
            fileHandle: seg0Handle,
            active: true,
            released: false,
            releaseError: null,
        };
        const fakeSeg0Writer = {
            get position() { return seg0Position; },
            async writeChunks(/** @type {Uint8Array[]} */ chunks) {
                for (const c of chunks) {
                    seg0Writes.push(c.byteLength);
                    seg0Position += c.byteLength;
                }
            },
            async close() { reservation.released = true; },
            async abort() { reservation.released = true; },
        };
        reservation.writer = fakeSeg0Writer;
        Reflect.set(store, '_importSessionActive', true);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle: seg0Handle,
            fileLength: seg0Initial,
            startOffset: 0,
            readFile: null,
        }]);
        Reflect.set(store, '_activeSegmentIndex', 0);
        Reflect.set(store, '_length', seg0Initial);
        Reflect.set(store, '_firstLegacySyncWriter', reservation);
        Reflect.set(store, '_getStorageDirectory', async () => ({
            getFileHandle: async () => seg1Handle,
        }));
        const payload = new Uint8Array(40);
        await /** @type {{_writeDataToActiveSegmentsInternal: (data: Uint8Array, recordMetrics: boolean) => Promise<void>}} */ (/** @type {unknown} */ (store))._writeDataToActiveSegmentsInternal(payload, true);
        expect(seg0Writes).toEqual([16]);
        expect(seg1Writes).toEqual([24]);
        expect(createWritableCalls).toBe(0);
    });

    test('multi-chunk group crossing segment boundary splits cleanly across sync writers without createWritable', async () => {
        const store = new TermContentOpfsStore();
        const seg0Limit = 128 * 1024 * 1024;
        const seg0Initial = seg0Limit - 16;
        /** @type {Uint8Array[]} */
        const seg0Bytes = [];
        /** @type {Uint8Array[]} */
        const seg1Bytes = [];
        let seg0Position = seg0Initial;
        let seg1Position = 0;
        let createWritableCalls = 0;
        const seg0Handle = {
            createWritable: vi.fn(async () => {
                ++createWritableCalls;
                throw new Error('Unexpected createWritable fallback on segment 0');
            }),
        };
        const seg1Handle = {
            getFile: async () => ({size: 0}),
            createSyncAccessHandle: async () => ({
                getSize: () => seg1Position,
                write: (/** @type {Uint8Array} */ buf, /** @type {{at?: number}} */ opts) => {
                    expect(opts?.at).toBe(seg1Position);
                    seg1Bytes.push(Uint8Array.from(buf));
                    seg1Position += buf.byteLength;
                    return buf.byteLength;
                },
                flush: () => {},
                close: () => {},
            }),
            createWritable: vi.fn(async () => {
                ++createWritableCalls;
                throw new Error('Unexpected createWritable fallback on segment 1');
            }),
        };
        const reservation = {
            access: {close: () => {}},
            writer: /** @type {unknown} */ (null),
            fileHandle: seg0Handle,
            active: true,
            released: false,
            releaseError: null,
        };
        reservation.writer = {
            get position() { return seg0Position; },
            async writeChunks(/** @type {Uint8Array[]} */ chunks) {
                for (const c of chunks) {
                    seg0Bytes.push(Uint8Array.from(c));
                    seg0Position += c.byteLength;
                }
            },
            async close() { reservation.released = true; },
            async abort() { reservation.released = true; },
        };
        Reflect.set(store, '_importSessionActive', true);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle: seg0Handle,
            fileLength: seg0Initial,
            startOffset: 0,
            readFile: null,
        }]);
        Reflect.set(store, '_activeSegmentIndex', 0);
        Reflect.set(store, '_length', seg0Initial);
        Reflect.set(store, '_firstLegacySyncWriter', reservation);
        Reflect.set(store, '_getStorageDirectory', async () => ({
            getFileHandle: async () => seg1Handle,
        }));
        const c0 = new Uint8Array(10).fill(0x11);
        const c1 = new Uint8Array(12).fill(0x22);
        const c2 = new Uint8Array(8).fill(0x33);
        const detachGen = /** @type {number} */ (Reflect.get(store, '_detachGeneration'));
        await /** @type {{_writeGroupToFirstLegacySyncWriter: (group: Uint8Array[], groupBytes: number, expectedDetachGeneration: number) => Promise<void>}} */ (/** @type {unknown} */ (store))._writeGroupToFirstLegacySyncWriter([c0, c1, c2], 30, detachGen);
        let len0 = 0;
        for (const b of seg0Bytes) { len0 += b.byteLength; }
        const joined0 = new Uint8Array(len0);
        let off0 = 0;
        for (const b of seg0Bytes) {
            joined0.set(b, off0);
            off0 += b.byteLength;
        }
        let len1 = 0;
        for (const b of seg1Bytes) { len1 += b.byteLength; }
        const joined1 = new Uint8Array(len1);
        let off1 = 0;
        for (const b of seg1Bytes) {
            joined1.set(b, off1);
            off1 += b.byteLength;
        }
        expect(joined0.byteLength).toBe(16);
        expect(joined1.byteLength).toBe(14);
        expect([...joined0]).toEqual([...c0, ...c1.subarray(0, 6)]);
        expect([...joined1]).toEqual([...c1.subarray(6), ...c2]);
        expect(createWritableCalls).toBe(0);
    });

    test('_runMutationExclusive awaits and closes in-flight direct read handle opens and blocks concurrent direct sessions', async () => {
        const store = new TermContentOpfsStore();
        const openGate = deferPromise();
        const closeHandle = vi.fn();
        const fakeAccess = {
            getSize: () => 64,
            read: () => 64,
            close: closeHandle,
        };
        const fileHandle = {
            createSyncAccessHandle: vi.fn(async () => {
                await openGate.promise;
                return fakeAccess;
            }),
        };
        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_length', 64);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: 64,
            startOffset: 0,
            readFile: null,
        }]);

        const directSessionPromise = store.beginDirectReadSession();
        await vi.waitFor(() => expect(fileHandle.createSyncAccessHandle).toHaveBeenCalledTimes(1));

        let callbackEntered = false;
        let closeCountBeforeCallback = -1;
        /** @type {(() => void)|null} */
        let concurrentSession = () => {};
        const mutationPromise = /** @type {{_runMutationExclusive: (cb: () => Promise<void>) => Promise<void>}} */ (/** @type {unknown} */ (store))
            ._runMutationExclusive(async () => {
                callbackEntered = true;
                closeCountBeforeCallback = closeHandle.mock.calls.length;
                concurrentSession = await store.beginDirectReadSession();
            });

        await new Promise((resolve) => { setTimeout(resolve, 10); });
        expect(callbackEntered).toBe(false);

        openGate.resolve(void 0);
        await mutationPromise;
        expect(await directSessionPromise).toBeNull();
        expect(callbackEntered).toBe(true);
        expect(closeCountBeforeCallback).toBe(1);
        expect(concurrentSession).toBeNull();
        expect(fileHandle.createSyncAccessHandle).toHaveBeenCalledTimes(1);
    });

    test('sticky _queuedWriteError does not deadlock prepare() or activateCommittedRoot() on recovery', async () => {
        const store = new TermContentOpfsStore();
        Reflect.set(store, '_queuedWriteError', new Error('transient close error'));
        Reflect.set(store, '_hasStorageDirectoryApi', () => false);

        await expect(store.prepare()).resolves.toBeUndefined();
        expect(Reflect.get(store, '_queuedWriteError')).toBeNull();

        Reflect.set(store, '_queuedWriteError', new Error('transient close error 2'));
        await expect(store.activateCommittedRoot({storageEpoch: 1, logicalHighWater: 128})).resolves.toBeUndefined();
        expect(Reflect.get(store, '_queuedWriteError')).toBeNull();
        expect(store.getLogicalLength()).toBe(128);

        store.detachCommittedRoot();
        expect(Reflect.get(store, '_committedRoot')).toBeNull();
    });

    test('prepare() aborts stale errored sync/async writers without re-poisoning _queuedWriteError and detachCommittedRoot() cleans up open writers', async () => {
        const store = new TermContentOpfsStore();
        const abortSync = vi.fn(async () => {
            reservation.released = true;
            throw new Error('stale sync failure');
        });
        const closeSync = vi.fn(async () => { throw new Error('must not commit close on reopen'); });
        const reservation = {
            writer: {abort: abortSync, close: closeSync},
            released: false,
            releaseError: null,
        };
        const abortWritable = vi.fn(async () => {});
        const closeWritable = vi.fn(async () => {});
        Reflect.set(store, '_firstLegacySyncWriter', reservation);
        Reflect.set(store, '_writable', {abort: abortWritable, close: closeWritable});
        Reflect.set(store, '_queuedWriteError', new Error('stale failure'));
        Reflect.set(store, '_hasStorageDirectoryApi', () => false);

        await expect(store.prepare()).resolves.toBeUndefined();
        expect(abortSync).toHaveBeenCalledOnce();
        expect(closeSync).not.toHaveBeenCalled();
        expect(abortWritable).toHaveBeenCalledOnce();
        expect(closeWritable).not.toHaveBeenCalled();
        expect(Reflect.get(store, '_firstLegacySyncWriter')).toBeNull();
        expect(Reflect.get(store, '_writable')).toBeNull();
        expect(Reflect.get(store, '_queuedWriteError')).toBeNull();

        // detachCommittedRoot() must abort open writers on _mutationQueue and clear import/error state.
        await store.activateCommittedRoot({storageEpoch: 2, logicalHighWater: 64});
        let detachAbortFinished = false;
        const detachAbortWritable = vi.fn(async () => {
            await new Promise((resolve) => { setTimeout(resolve, 10); });
            detachAbortFinished = true;
        });
        const detachAbortSync = vi.fn(async () => {
            detachRes.released = true;
        });
        const detachRes = {
            writer: {abort: detachAbortSync, close: vi.fn()},
            released: false,
            releaseError: null,
        };
        Reflect.set(store, '_writable', {abort: detachAbortWritable, close: vi.fn()});
        Reflect.set(store, '_firstLegacySyncWriter', detachRes);
        Reflect.set(store, '_importSessionActive', true);
        Reflect.set(store, '_queuedWriteError', new Error('arena error'));

        store.detachCommittedRoot();
        expect(Reflect.get(store, '_writable')).toBeNull();
        expect(Reflect.get(store, '_importSessionActive')).toBe(false);
        expect(Reflect.get(store, '_queuedWriteError')).toBeNull();
        // An immediate prepare() must wait for the detached handle abort on _mutationQueue.
        await store.prepare();
        expect(detachAbortFinished).toBe(true);
        expect(detachAbortWritable).toHaveBeenCalledOnce();
        expect(detachAbortSync).toHaveBeenCalledOnce();
    });

    test('detachCommittedRoot() cleans up legacy open writers and aborts a suspended reopen racing with detach', async () => {
        const store = new TermContentOpfsStore();
        const legacyAbortWritable = vi.fn(async () => {});
        const legacyAbortSync = vi.fn(async () => { legacyRes.released = true; });
        const legacyRes = {
            writer: {abort: legacyAbortSync, close: vi.fn()},
            released: false,
            releaseError: null,
        };
        Reflect.set(store, '_committedRoot', null);
        Reflect.set(store, '_writable', {abort: legacyAbortWritable, close: vi.fn()});
        Reflect.set(store, '_firstLegacySyncWriter', legacyRes);
        Reflect.set(store, '_importSessionActive', true);
        Reflect.set(store, '_hasStorageDirectoryApi', () => false);

        store.detachCommittedRoot();
        expect(Reflect.get(store, '_writable')).toBeNull();
        expect(Reflect.get(store, '_firstLegacySyncWriter')).toBeNull();
        expect(Reflect.get(store, '_importSessionActive')).toBe(false);
        await store.prepare();
        expect(legacyAbortWritable).toHaveBeenCalledOnce();
        expect(legacyAbortSync).toHaveBeenCalledOnce();

        // A suspended _reopenWritableAtActiveSegmentOffset() resuming after detach must abort its new stream.
        /** @type {(value: unknown) => void} */
        let resolveCreateWritable = () => {};
        const racedAbort = vi.fn(async () => {});
        const racedStream = {seek: vi.fn(async () => {}), abort: racedAbort, close: vi.fn(async () => {})};
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle: {
                createWritable: vi.fn(() => new Promise((resolve) => { resolveCreateWritable = resolve; })),
            },
            fileLength: 16,
            startOffset: 0,
            readFile: null,
        }]);
        const reopen = Reflect.get(store, '_reopenWritableAtActiveSegmentOffset').call(store);
        store.detachCommittedRoot();
        resolveCreateWritable(racedStream);
        await expect(reopen).rejects.toThrow(/detached while reopening writable stream/);
        expect(racedAbort).toHaveBeenCalledOnce();
        expect(Reflect.get(store, '_writable')).toBeNull();
    });

    test('reset() aborts the newly opened writable stream if truncate(0) fails', async () => {
        const store = new TermContentOpfsStore();
        const truncateError = new Error('truncate I/O failure');
        const abort = vi.fn(async () => {});
        const close = vi.fn(async () => {});
        const mockRoot = {
            getFileHandle: vi.fn(async () => ({
                createWritable: vi.fn(async () => ({
                    truncate: vi.fn(async () => { throw truncateError; }),
                    abort,
                    close,
                })),
            })),
        };
        Reflect.set(store, '_hasStorageDirectoryApi', () => true);
        Reflect.set(store, '_getStorageDirectory', async () => mockRoot);
        Reflect.set(store, '_segmentStates', []);

        await expect(store.reset()).rejects.toBe(truncateError);
        expect(abort).toHaveBeenCalledWith(truncateError);
        expect(close).not.toHaveBeenCalled();
    });

    test('detachCommittedRoot during a queued write prevents reopening/leaking a writable and clears session state', async () => {
        const store = new TermContentOpfsStore();
        let createWritableCount = 0;
        const staleAbort = vi.fn(async () => {});
        const leakedAbort = vi.fn(async () => {});
        /** @type {() => void} */
        let releaseWrite = () => {};
        const mockFileHandle = {
            createWritable: vi.fn(async () => {
                ++createWritableCount;
                const id = createWritableCount;
                if (id === 1) {
                    return {
                        seek: vi.fn(async () => {}),
                        write: vi.fn(() => new Promise((resolve) => {
                            releaseWrite = () => { resolve(void 0); };
                        })),
                        abort: staleAbort,
                        close: vi.fn(async () => {}),
                    };
                }
                return {
                    seek: vi.fn(async () => {}),
                    write: vi.fn(async () => {}),
                    abort: leakedAbort,
                    close: vi.fn(async () => {}),
                };
            }),
        };
        Reflect.set(store, '_fileHandle', mockFileHandle);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle: mockFileHandle,
            fileLength: 0,
            startOffset: 0,
        }]);
        Reflect.set(store, '_writable', await mockFileHandle.createWritable());
        Reflect.set(store, '_importSessionActive', true);
        Reflect.set(store, '_writeCoalesceTargetBytes', 4);
        Reflect.set(store, '_queuedWriteChunks', [new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7, 8])]);
        Reflect.set(store, '_queuedWriteBytes', 8);

        const drainPromise = store._drainQueuedWrites();
        await Promise.resolve();
        await Promise.resolve();
        store.detachCommittedRoot();
        releaseWrite();
        await drainPromise.catch(() => {});
        expect(createWritableCount).toBe(1);
        expect(Reflect.get(store, '_writable')).toBeNull();

        // Early-return path with no open writers must still clear session/pending state.
        const idleStore = new TermContentOpfsStore();
        Reflect.set(idleStore, '_importSessionActive', true);
        Reflect.set(idleStore, '_pendingWriteBytes', 16);
        idleStore.detachCommittedRoot();
        expect(Reflect.get(idleStore, '_importSessionActive')).toBe(false);
        expect(Reflect.get(idleStore, '_pendingWriteBytes')).toBe(0);
    });

    test.each([true, false])('detaching an idle store retires its prewarmed writer (ready: %s)', async (ready) => {
        const worker = Object.assign(new EventTarget(), {terminate: vi.fn(), postMessage: vi.fn()});
        const start = vi.fn(function createWorker() { return worker; });
        vi.stubGlobal('Worker', start);
        const file = {
            kind: 'file',
            name: 'manabitan-term-content.bin',
            getFile: async () => new File([], 'manabitan-term-content.bin'),
            createSyncAccessHandle: vi.fn(),
        };
        const root = {
            getFileHandle: async () => file,
            async *entries() { yield [file.name, file]; },
        };
        vi.stubGlobal('navigator', {storage: {getDirectory: async () => root}});
        const store = new TermContentOpfsStore();
        await store.prepare();
        expect(start).not.toHaveBeenCalled();
        store.prewarmImportIoWorker();
        store.prewarmImportIoWorker();
        expect(start).toHaveBeenCalledOnce();
        const pending = store._ioWorkerClientPromise;
        if (!ready) { store.detachCommittedRoot(); }
        worker.dispatchEvent(new MessageEvent('message', {data: {type: 'ready'}}));
        await pending;
        if (ready) { store.detachCommittedRoot(); }
        expect(store._ioWorkerClient).toBeNull();
        expect(store._ioWorkerClientPromise).toBeNull();
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(worker.postMessage).not.toHaveBeenCalled();
        expect(file.createSyncAccessHandle).not.toHaveBeenCalled();
    });

    test('worker-backed first legacy sync writer keeps overlay chunks undetached, transfers blobs, and disposes on endImportSession', async () => {
        let storageBytes = new Uint8Array(0);
        let terminated = 0;
        let lastMaxWriteBytes = 0;
        /** @type {Uint8Array[]} */
        const receivedWrites = [];
        class FakeIoWorker extends EventTarget {
            constructor() {
                super();
                queueMicrotask(() => {
                    this.dispatchEvent(new MessageEvent('message', {data: {type: 'ready'}}));
                });
            }

            /** @param {{id: number, writerId: number, action: string, chunks?: Uint8Array[], maxWriteBytes?: number}} data */
            postMessage(data) {
                queueMicrotask(() => {
                    if (data.action === 'openStrictEmpty') {
                        lastMaxWriteBytes = data.maxWriteBytes ?? 0;
                        this.dispatchEvent(new MessageEvent('message', {data: {id: data.id, result: 'opened'}}));
                    } else if (data.action === 'writeChunks') {
                        for (const chunk of data.chunks ?? []) {
                            receivedWrites.push(new Uint8Array(chunk));
                            const next = new Uint8Array(storageBytes.byteLength + chunk.byteLength);
                            next.set(storageBytes, 0);
                            next.set(chunk, storageBytes.byteLength);
                            storageBytes = next;
                        }
                        this.dispatchEvent(new MessageEvent('message', {data: {id: data.id, result: void 0}}));
                    } else {
                        this.dispatchEvent(new MessageEvent('message', {data: {id: data.id, result: void 0}}));
                    }
                });
            }

            terminate() { ++terminated; }
        }
        vi.stubGlobal('Worker', FakeIoWorker);
        const fileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            kind: 'file',
            name: 'manabitan-term-content.bin',
            getFile: async () => new File([storageBytes], 'manabitan-term-content.bin'),
            createSyncAccessHandle: vi.fn(async () => {
                throw new Error('Local createSyncAccessHandle should not be called when Worker is active');
            }),
            createWritable: vi.fn(async () => ({
                truncate: vi.fn(async () => { storageBytes = new Uint8Array(0); }),
                write: vi.fn(async () => {}),
                close: vi.fn(async () => {}),
                abort: vi.fn(async () => {}),
            })),
        }));
        const root = /** @type {MutableDirectory} */ (/** @type {unknown} */ ({
            getFileHandle: async () => fileHandle,
            async *entries() { yield ['manabitan-term-content.bin', fileHandle]; },
            removeEntry: async () => {},
        }));
        vi.stubGlobal('navigator', {storage: {getDirectory: vi.fn(async () => root)}});
        const store = new TermContentOpfsStore();
        await store.prepare();
        const checkpoint = await store.createImportCheckpoint();
        expect(await store.reserveFirstLegacySyncWriter(checkpoint)).toBe(true);
        expect(lastMaxWriteBytes).toBe(16 * 1024 * 1024);
        store.setQueueImportWritesEnabled(false);
        await store.beginImportSession(checkpoint);
        const first = Uint8Array.of(10, 20, 30);
        const second = Uint8Array.of(40, 50, 60, 70);
        await store.appendBatch([first, second]);
        // Overlay chunks must remain undetached and readable during the import session.
        expect(first.byteLength).toBe(3);
        expect(second.byteLength).toBe(4);
        expect(await store.readSlice(0, 7)).toStrictEqual(Uint8Array.of(10, 20, 30, 40, 50, 60, 70));
        // Coalesced multi-chunk write should arrive in a single write payload.
        expect(receivedWrites).toHaveLength(1);
        const blobBytes = Uint8Array.from({length: 32}, (_, i) => i + 1);
        await store.appendBlob(new Blob([blobBytes]));
        await store.endImportSession();
        expect(terminated).toBe(1);
        expect(storageBytes.subarray(0, 7)).toStrictEqual(Uint8Array.of(10, 20, 30, 40, 50, 60, 70));
        expect(storageBytes.subarray(7)).toStrictEqual(blobBytes);
    });

    /**
     * @returns {{sentBatches: Uint8Array[][], getStorageBytes: () => Uint8Array, restore: () => void}}
     */
    function setupDetachingOpfsWorkerEnv() {
        /** @type {Uint8Array[][]} */
        const sentBatches = [];
        let storageBytes = new Uint8Array(0);
        const origCreateWorker = globalThis.Worker;
        class FakeWorker extends EventTarget {
            constructor() {
                super();
                this._messages = 0;
                queueMicrotask(() => {
                    this.dispatchEvent(new MessageEvent('message', {data: {type: 'ready'}}));
                });
            }

            /**
             * @param {{id: number, writerId: number, action: string, chunks?: Uint8Array[]}} data
             * @param {Transferable[]} [transfer]
             */
            postMessage(data, transfer) {
                ++this._messages;
                const transferred = Array.isArray(transfer) ? transfer : [];
                const clonedChunks = data.action === 'writeChunks' && Array.isArray(data.chunks) ?
                    data.chunks.map((chunk) => ({ref: chunk, copy: Uint8Array.from(chunk)})) :
                    [];
                for (const item of transferred) {
                    if (item instanceof ArrayBuffer) {
                        structuredClone(item, {transfer: [item]});
                    }
                }
                queueMicrotask(() => {
                    if (data.action === 'openStrictEmpty') {
                        this.dispatchEvent(new MessageEvent('message', {data: {id: data.id, result: 'opened'}}));
                        return;
                    }
                    if (data.action === 'writeChunks') {
                        sentBatches.push(clonedChunks.map((entry) => entry.ref));
                        for (const entry of clonedChunks) {
                            const grown = new Uint8Array(storageBytes.byteLength + entry.copy.byteLength);
                            grown.set(storageBytes);
                            grown.set(entry.copy, storageBytes.byteLength);
                            storageBytes = grown;
                        }
                    }
                    this.dispatchEvent(new MessageEvent('message', {data: {id: data.id, result: void 0}}));
                });
            }

            terminate() {}
        }
        vi.stubGlobal('Worker', FakeWorker);
        const fileHandle = {
            kind: 'file',
            name: 'manabitan-term-content.bin',
            getFile: async () => new File([storageBytes], 'manabitan-term-content.bin'),
            createWritable: async () => ({write: async () => {}, close: async () => {}, abort: async () => {}}),
            createSyncAccessHandle: async () => ({write: () => 0, flush: () => {}, close: () => {}, getSize: () => 0, truncate: () => {}}),
        };
        const root = /** @type {FileSystemDirectoryHandle} */ (/** @type {unknown} */ ({
            getFileHandle: async () => fileHandle,
            async *entries() { yield ['manabitan-term-content.bin', fileHandle]; },
            removeEntry: async () => {},
        }));
        vi.stubGlobal('navigator', {storage: {getDirectory: vi.fn(async () => root)}});
        return {
            sentBatches,
            getStorageBytes: () => storageBytes,
            restore: () => {
                vi.stubGlobal('Worker', origCreateWorker);
            },
        };
    }

    test('omitOverlay alone keeps caller buffers attached while transferOwnedChunks transfers owned chunks even when mixed', async () => {
        const env = setupDetachingOpfsWorkerEnv();
        try {
            const store = new TermContentOpfsStore();
            await store.prepare();
            const checkpoint = await store.createImportCheckpoint();
            expect(await store.reserveFirstLegacySyncWriter(checkpoint)).toBe(true);
            store.setQueueImportWritesEnabled(false);
            await store.beginImportSession(checkpoint);

            const keep0 = new Uint8Array(new ArrayBuffer(16)).fill(0x11);
            const keep1 = new Uint8Array(new ArrayBuffer(8)).fill(0x22);
            await store.appendBatchWithDerivedChunks([keep0], () => [keep1], {omitOverlay: true});
            expect(Reflect.get(store, '_importReadOverlayChunks')).toHaveLength(0);
            expect(keep0.byteLength).toBe(16);
            expect(keep1.byteLength).toBe(8);
            expect(env.sentBatches).toHaveLength(1);
            expect(Object.is(env.sentBatches[0][0], keep0)).toBe(false);

            const owned0 = new Uint8Array(new ArrayBuffer(16)).fill(0xaa);
            const borrowed = new Uint8Array(new ArrayBuffer(12)).subarray(2, 10);
            borrowed.fill(0xbb);
            await store.appendBatchWithDerivedChunks([owned0], () => [borrowed], {omitOverlay: true, transferOwnedChunks: true});
            expect(Reflect.get(store, '_importReadOverlayChunks')).toHaveLength(0);
            expect(env.sentBatches).toHaveLength(2);
            expect(env.sentBatches[1]).toHaveLength(2);
            expect(Object.is(env.sentBatches[1][0], owned0)).toBe(true);
            expect(owned0.byteLength).toBe(0);
            expect(Object.is(env.sentBatches[1][1], borrowed)).toBe(false);
            expect(borrowed.byteLength).toBe(8);
            expect(borrowed[0]).toBe(0xbb);
            await store.endImportSession();
        } finally {
            env.restore();
        }
    });

    test('columnar appendPrecompressedBlocks remembers inline block headers when worker transfers detach buffers', async () => {
        const env = setupDetachingOpfsWorkerEnv();
        try {
            const store = new TermContentOpfsStore();
            await store.prepare();
            const checkpoint = await store.createImportCheckpoint();
            expect(await store.reserveFirstLegacySyncWriter(checkpoint)).toBe(true);
            store.setQueueImportWritesEnabled(false);
            await store.beginImportSession(checkpoint);

            const blockStore = new TermContentBlockStore(store);
            const session = blockStore.beginImportSession();
            const batch = new Uint8Array(new ArrayBuffer(64));
            batch.set(TERM_CONTENT_BLOCK_ENVELOPE_MAGIC, 0);
            batch.fill(0x42, TERM_CONTENT_BLOCK_ENVELOPE_MAGIC.byteLength);
            const precompressed = {
                blockBatches: [batch],
                blockBatchCounts: new Uint32Array([1]),
                blockCompressedLengths: new Uint32Array([batch.byteLength]),
                blockUncompressedLengths: new Uint32Array([256]),
                blockStartIndexes: new Uint32Array([0, 1]),
                uniqueLengths: new Uint32Array([1]),
                uncompressedBytes: 256,
                compressedBytes: batch.byteLength,
                compressionDictName: null,
                columnarBlocks: true,
                packMs: 0,
                compressMs: 0,
                envelopeMs: 0,
            };
            const result = await session.appendPrecompressedBlocks('test-dict', precompressed);
            expect(result).not.toBeNull();
            expect(result?.inlineBlockOffsetsUsed).toBe(true);
            expect(batch.byteLength).toBe(0);
            expect(env.sentBatches).toHaveLength(1);
            expect(Object.is(env.sentBatches[0][0], batch)).toBe(true);
            const inlineHeaders = /** @type {Map<number, Uint8Array>} */ (Reflect.get(session, '_inlineHeaderBytesBySlot'));
            expect(inlineHeaders.size).toBe(1);
            const headerBytes = inlineHeaders.values().next().value;
            if (!(headerBytes instanceof Uint8Array)) {
                throw new Error('Expected cached inline header bytes');
            }
            expect(headerBytes.byteLength).toBe(16);
            const headerView = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
            expect(headerView.getUint32(0, true)).toBe(0);
            expect(headerView.getUint32(8, true)).toBe(64);
            expect(headerView.getUint32(12, true)).toBe(256);
            await store.endImportSession();
        } finally {
            env.restore();
        }
    });
});
