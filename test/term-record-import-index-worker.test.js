/* SPDX-License-Identifier: GPL-3.0-or-later */

import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Worker as ThreadWorker} from 'node:worker_threads';
import {afterEach, describe, expect, test, vi} from 'vitest';
import {createImportIndexWorkerClient, WorkerImportIndexWriter} from '../ext/js/dictionary/term-record-import-index-worker-client.js';
import {openSyncImportIndexWriter, SyncImportIndexWriter} from '../ext/js/dictionary/term-record-import-index-writer.js';
import {TermRecordOpfsStore} from '../ext/js/dictionary/term-record-opfs-store.js';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';

/** @type {NodeWorker[]} */
const workers = [];
/** @type {ReturnType<typeof fixture>[]} */
const files = [];

class NodeWorker extends EventTarget {
    /** @param {URL} entry */
    constructor(entry) {
        super();
        this.thread = new ThreadWorker(new URL('util/import-index-test-worker.js', import.meta.url), {workerData: {entry: entry.href}});
        this.terminated = false;
        this.thread.on('message', (data) => { this.dispatchEvent(new MessageEvent('message', {data})); });
        this.thread.on('error', (error) => { this.fail(error.message); });
        this.exited = new Promise((resolve) => {
            this.thread.once('exit', (code) => {
                if (!this.terminated) { this.fail(`Import index worker exited: ${code}`); }
                resolve(code);
            });
        });
        workers.push(this);
    }

    /**
     * @param {unknown} data
     * @param {import('node:worker_threads').TransferListItem[]} transfer
     */
    postMessage(data, transfer) { this.thread.postMessage(data, transfer); }

    terminate() {
        this.terminated = true;
        void this.thread.terminate();
    }

    /** @param {string} message */
    fail(message) { this.dispatchEvent(Object.assign(new Event('error'), {message})); }
}

/**
 * @param {import('./util/import-index-test-worker.js').FileOptions} [options]
 * @returns {{directory: string, filePath: string, handle: FileSystemFileHandle, counters: Int32Array}}
 */
function fixture(options = {}) {
    const directory = mkdtempSync(path.join(tmpdir(), 'manabitan-index-worker-'));
    const filePath = path.join(directory, 'index.mbti');
    writeFileSync(filePath, new Uint8Array());
    const counters = new Int32Array(new SharedArrayBuffer(8 * 4));
    const handle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({path: filePath, counters: counters.buffer, options}));
    const file = {directory, filePath, handle, counters};
    files.push(file);
    return file;
}

/**
 * @param {ReturnType<typeof fixture>} file
 * @returns {Promise<{client: NonNullable<Awaited<ReturnType<typeof createImportIndexWorkerClient>>>, writer: NonNullable<Awaited<ReturnType<NonNullable<Awaited<ReturnType<typeof createImportIndexWorkerClient>>>['open']>>>}>}
 */
async function openWorker(file) {
    vi.stubGlobal('Worker', NodeWorker);
    const client = await createImportIndexWorkerClient();
    if (client === null) { throw new Error('Production worker failed to start'); }
    const writer = await client.open(file.handle);
    if (writer === null) { throw new Error('Production worker failed to acquire file'); }
    return {client, writer};
}

/**
 * @param {number} length
 * @returns {Uint8Array}
 */
function patternedBytes(length) {
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; ++i) { bytes[i] = (i * 17 + (i >>> 9)) & 255; }
    return bytes;
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function digest(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

/**
 * @param {ReturnType<typeof fixture>} file
 * @param {Uint8Array} bytes
 * @returns {{store: TermRecordOpfsStore, state: ReturnType<TermRecordOpfsStore['_createShardState']>}}
 */
function storeWithPendingIndex(file, bytes) {
    vi.stubGlobal('Worker', NodeWorker);
    const store = new TermRecordOpfsStore();
    store.setRawTermBankSourceBytes(1024 * 1024 * 1024);
    const name = store._getShardSegmentFileName('Worker test', 'raw', 0);
    const state = store._createShardState(name, file.handle, 0);
    state.pendingLookupIndexChunks = [bytes];
    state.pendingLookupIndexBytes = bytes.byteLength;
    state.pendingLookupIndexRecordCount = 1;
    state.fileLength = 45;
    Reflect.set(store, '_importSessionActive', true);
    Reflect.set(store, '_recordsDirectoryHandle', {async getFileHandle() { return file.handle; }});
    Reflect.get(store, '_shardStateByFileName').set(name, state);
    return {store, state};
}

/**
 * Native file-handle methods are not enumerable data in a worker message.
 * @param {ReturnType<typeof fixture>} file
 * @returns {{write: import('vitest').Mock, flush: import('vitest').Mock, close: import('vitest').Mock}}
 */
function localFallback(file) {
    const access = {
        write: vi.fn((/** @type {Uint8Array} */ bytes) => bytes.byteLength),
        truncate: vi.fn(),
        flush: vi.fn(),
        close: vi.fn(),
    };
    Object.defineProperty(file.handle, 'createSyncAccessHandle', {value: async () => access});
    return access;
}

/** @param {ReturnType<typeof fixture>} file */
function release(file) {
    Atomics.store(file.counters, 5, 1);
    Atomics.notify(file.counters, 5);
}

afterEach(async () => {
    for (const file of files) { release(file); }
    for (const worker of workers) { worker.terminate(); }
    await Promise.all(workers.splice(0).map((worker) => worker.exited));
    for (const file of files.splice(0)) { rmSync(file.directory, {recursive: true, force: true}); }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

/* eslint-disable @stylistic/semi */
describe('retained lookup envelope ownership', () => {
    /**
     * @param {import('./util/import-index-test-worker.js').FileOptions} [options]
     * @param {number} [sourceBytes]
     * @param {boolean} [workerStarted]
     * @param {boolean} [stubWorker]
     * @returns {Promise<{file: ReturnType<typeof fixture>, store: TermRecordOpfsStore, state: ReturnType<TermRecordOpfsStore['_createShardState']>, original: Uint8Array, route: NonNullable<TermRecordOpfsStore['_exactLookupRoute']>, cached: NonNullable<ReturnType<NonNullable<TermRecordOpfsStore['_exactLookupRoute']>['shards']['get']>>['chunks'][number], encoded: Awaited<ReturnType<TermRecordOpfsStore['_encodeRecords']>>}>}
     */
    async function retainedFixture(options = {}, sourceBytes = 128 * 1024 * 1024, workerStarted = false, stubWorker = true) {
        const file = fixture(options)
        const {store, state} = storeWithPendingIndex(file, new Uint8Array())
        if (!stubWorker) { vi.stubGlobal('Worker', void 0) }
        store.setRawTermBankSourceBytes(sourceBytes)
        if (workerStarted) { store._importIndexWorkerPromise = Promise.resolve(null) }
        state.pendingLookupIndexChunks = []
        state.pendingLookupIndexBytes = 0
        state.pendingLookupIndexRecordCount = 0
        const encoded = await store._encodeRecords([{
            id: 1,
            dictionary: 'Worker test',
            expression: '猫',
            reading: 'ねこ',
            entryContentOffset: 0,
            entryContentLength: 8,
            entryContentDictName: 'raw',
            score: 1,
            sequence: 1,
        }])
        const {contentOffsetBase, lookupIndexBytes, recordFields, recordFieldsFormat} = encoded
        await store._appendEncodedChunk(state, 1, 1, 'raw', contentOffsetBase, lookupIndexBytes, recordFields, recordFieldsFormat)
        const original = state.pendingLookupIndexChunks[0]
        const route = store._exactLookupRoute
        if (route === null) { throw new Error('Expected retained route') }
        const cached = route.shards.get(state)?.chunks[0]
        if (typeof cached === 'undefined') { throw new Error('Expected retained chunk') }
        return {file, store, state, original, route, cached, encoded}
    }

    test('shares immutable envelopes with the local synchronous writer', async () => {
        const {file, store, state, original, cached} = await retainedFixture({}, 128 * 1024 * 1024, false, false)
        const access = localFallback(file)
        const expected = new Uint8Array(original)
        expect(cached.bytes).toBe(original)
        await store._flushPendingLookupIndexChunks(state)
        expect(state.lookupIndexWritable).toBeInstanceOf(SyncImportIndexWriter)
        expect(access.write.mock.calls.some(([bytes]) => bytes.buffer === original.buffer)).toBe(true)
        expect(cached.bytes).toEqual(expected)
        await state.lookupIndexWritable?.close()
        expect(cached.bytes).toEqual(expected)
    })

    test.each([
        {sourceBytes: 1024 ** 3, workerStarted: false},
        {sourceBytes: 128 * 1024 ** 2, workerStarted: true},
    ])('copies before waiting for earlier worker writes: $sourceBytes / $workerStarted', async ({sourceBytes, workerStarted}) => {
        const {file, store, state, original, cached} = await retainedFixture({}, sourceBytes, workerStarted)
        const expected = new Uint8Array(original)
        expect(cached.bytes === original).toBe(false)
        expect(cached.bytes).toEqual(expected)
        const {client, writer} = await openWorker(file)
        state.lookupIndexWritable = writer
        const transfer = vi.spyOn(writer, 'writeOwnedChunks')
        /** @type {() => void} */
        let acknowledge = () => {}
        state.lookupIndexWritePromise = new Promise((resolve) => { acknowledge = resolve })
        await store._flushPendingLookupIndexChunks(state, false)
        expect(transfer).not.toHaveBeenCalled()
        expect(cached.bytes).toEqual(expected)
        acknowledge()
        await store._awaitLookupIndexWritesForShard(state)
        expect(transfer.mock.calls[0][0][0] === original).toBe(true)
        expect(original.byteLength).toBe(0)
        expect(cached.bytes).toEqual(expected)
        await writer.close()
        expect(digest(readFileSync(file.filePath))).toBe(digest(expected))
        client.dispose()
    })

    test.each([false, true])('preserves retained bytes across route invalidation and worker write failure=%s', async (failWrite) => {
        const {file, store, state, original, cached} = await retainedFixture(failWrite ? {writeErrorAt: 1} : {}, 128 * 1024 * 1024, false, false)
        const {client, writer} = await openWorker(file)
        state.lookupIndexWritable = writer
        const expected = new Uint8Array(original)
        const transfer = vi.spyOn(writer, 'writeOwnedChunks')
        store._invalidatePersistentLookupState('Worker test')
        store.setRawTermBankSourceBytes(null)
        expect(store._exactLookupRoute).toBeNull()
        if (failWrite) {
            await expect(store._flushPendingLookupIndexChunks(state)).rejects.toThrow('Worker write witness')
            await store._abandonImportWritesForRollback()
        } else {
            await store._flushPendingLookupIndexChunks(state)
            await writer.close()
            expect(digest(readFileSync(file.filePath))).toBe(digest(expected))
        }
        const transferred = transfer.mock.calls[0][0][0]
        expect(transferred === original).toBe(false)
        expect(transferred.byteLength).toBe(0)
        expect(cached.bytes).toBe(original)
        expect(cached.bytes).toEqual(expected)
        expect(state.lookupIndexQueuedBytes).toBe(0)
        client.dispose()
    })

    test('transfers uncached envelopes directly after the cache budget is exhausted', async () => {
        const {file, store, state, original, route, cached, encoded} = await retainedFixture()
        // Model the remaining cache budget being consumed by earlier shards.
        route.cachedBytes = 32 * 1024 * 1024
        const {contentOffsetBase, lookupIndexBytes, recordFields, recordFieldsFormat} = encoded
        await store._appendEncodedChunk(state, 2, 1, 'raw', contentOffsetBase, lookupIndexBytes, recordFields, recordFieldsFormat)
        const uncached = state.pendingLookupIndexChunks[1]
        expect(route.shards.get(state)?.chunks[1].bytes).toBeNull()
        const expected = new Uint8Array(original.byteLength + uncached.byteLength)
        expected.set(original)
        expected.set(uncached, original.byteLength)
        const {client, writer} = await openWorker(file)
        state.lookupIndexWritable = writer
        const transfer = vi.spyOn(writer, 'writeOwnedChunks')
        await store._flushPendingLookupIndexChunks(state)
        await writer.close()
        expect(transfer.mock.calls[0][0][1] === uncached).toBe(true)
        expect(uncached.byteLength).toBe(0)
        expect(cached.bytes?.byteLength ?? 0).toBeGreaterThan(0)
        expect(digest(readFileSync(file.filePath))).toBe(digest(expected))
        client.dispose()
    })

    test('retains a private route copy when worker owns chunk for 32-128 MiB imports', async () => {
        const {file, store, state, original, cached} = await retainedFixture({}, 45 * 1024 * 1024, true)
        const expected = new Uint8Array(original)
        expect(cached.bytes === original).toBe(false)
        expect(cached.bytes).toEqual(expected)
        const {client, writer} = await openWorker(file)
        state.lookupIndexWritable = writer
        await store._flushPendingLookupIndexChunks(state)
        await writer.close()
        expect(original.byteLength).toBe(0)
        expect(cached.bytes).toEqual(expected)
        expect(digest(readFileSync(file.filePath))).toBe(digest(expected))
        client.dispose()
    })

    test('splits uncached worker chunks into zero-copy header, payload, and recordFields with exact chunk count', async () => {
        const {file, store, state, original, route, encoded} = await retainedFixture({}, 2 * 1024 * 1024 * 1024, true)
        route.cachedBytes = 32 * 1024 * 1024
        const {contentOffsetBase, lookupIndexBytes, recordFields, recordFieldsFormat} = encoded
        const expectedContiguous = store._createLookupIndexChunk(2, 1, contentOffsetBase, lookupIndexBytes, recordFields, recordFieldsFormat)
        const payloadCopy = new Uint8Array(lookupIndexBytes)
        const fieldsCopy = new Uint8Array(recordFields)
        await store._appendEncodedChunk(state, 2, 1, 'raw', contentOffsetBase, payloadCopy, fieldsCopy, recordFieldsFormat, null, true, true)
        expect(state.pendingLookupIndexChunks).toHaveLength(4)
        expect(state.pendingLookupIndexChunkCount).toBe(2)
        expect(route.shards.get(state)?.chunks[1].bytes).toBeNull()
        const expected = new Uint8Array(original.byteLength + expectedContiguous.byteLength)
        expected.set(original)
        expected.set(expectedContiguous, original.byteLength)
        const {client, writer} = await openWorker(file)
        state.lookupIndexWritable = writer
        await store._flushPendingLookupIndexChunks(state)
        expect(state.lookupIndexChunkCount).toBe(2)
        expect(payloadCopy.byteLength).toBe(0)
        expect(fieldsCopy.byteLength).toBe(0)
        await writer.close()
        expect(digest(readFileSync(file.filePath))).toBe(digest(expected))
        client.dispose()
    })
})
/* eslint-enable @stylistic/semi */

describe('production import index worker', () => {
    test('preserves positional byte parity across owned transfer, short writes and periodic/final flush', async () => {
        const file = fixture({shortWrite: 200_003});
        const {client, writer} = await openWorker(file);
        const expected = patternedBytes(18 * 1024 * 1024 + 31);
        const first = expected.slice(0, 1024 * 1024 + 7);
        const second = expected.slice(first.byteLength);
        const writing = writer.writeOwnedChunks([first, second]);
        expect(first.byteLength).toBe(0);
        expect(second.byteLength).toBe(0);
        const header = new Uint8Array([9, 8, 7, 6]);
        await Promise.all([writing, writer.seek(0), writer.write(header), writer.truncate(expected.byteLength - 13)]);
        await writer.close();
        expected.set(header);
        expect(digest(readFileSync(file.filePath))).toBe(digest(expected.subarray(0, expected.byteLength - 13)));
        expect([...header]).toEqual([9, 8, 7, 6]);
        expect(Atomics.load(file.counters, 2)).toBe(2);
        expect(Atomics.load(file.counters, 3)).toBe(1);
        expect(Atomics.load(file.counters, 7)).toBeLessThanOrEqual(512 * 1024);
        client.dispose();
    });

    test('joins an admitted large write on abort and suppresses periodic/final flush', async () => {
        const file = fixture({blockWriteAt: 1});
        const {client, writer} = await openWorker(file);
        const bytes = patternedBytes(18 * 1024 * 1024);
        const expected = digest(bytes);
        const writing = writer.writeOwnedChunks([bytes]);
        await expect.poll(() => Atomics.load(file.counters, 4)).toBe(1);
        let aborted = false;
        const aborting = writer.abort().then(() => { aborted = true; });
        await new Promise((resolve) => { setTimeout(resolve, 15); });
        expect(aborted).toBe(false);
        expect(Atomics.load(file.counters, 3)).toBe(0);
        release(file);
        await Promise.all([writing, aborting]);
        await expect(writer.close()).rejects.toMatchObject({name: 'AbortError'});
        expect(digest(readFileSync(file.filePath))).toBe(expected);
        expect(Atomics.load(file.counters, 2)).toBe(0);
        expect(Atomics.load(file.counters, 3)).toBe(1);
        client.dispose();
    });

    test('retains sticky write failure identity and both close causes across the production boundary', async () => {
        const file = fixture({writeErrorAt: 2, closeError: true});
        const {client, writer} = await openWorker(file);
        const writing = writer.writeOwnedChunks([patternedBytes(1024 * 1024)]);
        const failure = await writing.catch((error) => error);
        expect(failure).toMatchObject({message: 'Worker write witness'});
        await expect(writer.write(new Uint8Array([1]))).rejects.toBe(failure);
        const closed = await writer.close().catch((error) => error);
        expect(closed).toBeInstanceOf(AggregateError);
        expect(closed.errors[0]).toBe(failure);
        expect(closed.errors[1]).toMatchObject({message: 'Worker close witness'});
        await expect(writer.close()).rejects.toBe(closed);
        expect(Atomics.load(file.counters, 1)).toBe(2);
        expect(Atomics.load(file.counters, 2)).toBe(0);
        expect(Atomics.load(file.counters, 3)).toBe(1);
        client.dispose();
    });

    test('retains positional overflow validation and its error type before writing bytes', async () => {
        const file = fixture();
        const {client, writer} = await openWorker(file);
        await writer.seek(Number.MAX_SAFE_INTEGER);
        const failure = await writer.writeOwnedChunks([new Uint8Array([1])]).catch((error) => error);
        expect(failure).toBeInstanceOf(RangeError);
        expect(Atomics.load(file.counters, 1)).toBe(0);
        await expect(writer.abort()).rejects.toBe(failure);
        expect(Atomics.load(file.counters, 3)).toBe(1);
        client.dispose();
    });

    test('rejects invalid finalizeWithHeader input without dropping open writer lock', async () => {
        const file = fixture();
        const {client, writer} = await openWorker(file);
        const writerId = /** @type {number} */ (Reflect.get(writer, '_writerId'));
        await expect(client.request(writerId, 'finalizeWithHeader', {header: 'not-a-uint8array'}))
            .rejects.toBeInstanceOf(TypeError);
        // Writer must still be registered and cleanly closeable.
        await writer.write(new Uint8Array([1, 2, 3, 4]));
        await writer.close();
        expect(readFileSync(file.filePath)).toEqual(Buffer.from([1, 2, 3, 4]));
        client.dispose();
    });

    test('keeps queue bytes charged and rollback pending while worker disk flush is blocked', async () => {
        const file = fixture({blockFlushAt: 1});
        const bytes = patternedBytes(18 * 1024 * 1024);
        const length = bytes.byteLength;
        const expected = digest(bytes);
        const {store, state} = storeWithPendingIndex(file, bytes);
        Reflect.set(store, '_queuedWriteBudgetBytes', 8 * 1024 * 1024);
        let finished = false;
        const writing = store._flushPendingLookupIndexChunks(state, false).then(() => { finished = true; });
        await expect.poll(() => Atomics.load(file.counters, 4)).toBe(2);
        // The test's own event loop runs while the synchronous worker flush is
        // blocked. Neither ownership nor the existing byte budget is released.
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        expect(bytes.byteLength).toBe(0);
        expect(state.lookupIndexQueuedBytes).toBe(length);
        expect(finished).toBe(false);
        let abandoned = false;
        const rollback = store._abandonImportWritesForRollback().then(() => { abandoned = true; });
        await Promise.resolve();
        expect(abandoned).toBe(false);
        expect(Atomics.load(file.counters, 3)).toBe(0);
        release(file);
        await Promise.all([writing, rollback]);
        expect(state.lookupIndexQueuedBytes).toBe(0);
        expect(state.lookupIndexWritable).toBeNull();
        expect(Atomics.load(file.counters, 2)).toBe(1);
        expect(Atomics.load(file.counters, 3)).toBe(1);
        const stored = readFileSync(file.filePath);
        expect([...stored.subarray(0, 40)]).toEqual([...new Uint8Array(40)]);
        expect(digest(stored.subarray(40))).toBe(expected);
        expect(workers).toHaveLength(1);
        expect(workers[0].terminated).toBe(true);
    });

    test('publishes final headers only after acknowledged writes and uses one worker for the session', async () => {
        const file = fixture();
        const {store, state} = storeWithPendingIndex(file, patternedBytes(2 * 1024 * 1024));
        await store._flushPendingLookupIndexChunks(state, false);
        await state.lookupIndexWritePromise;
        const other = fixture();
        const otherName = store._getShardSegmentFileName('Worker test', 'raw', 1);
        const otherState = store._createShardState(otherName, other.handle, 0);
        otherState.lookupIndexFileHandle = other.handle;
        otherState.lookupIndexWritable = await store._createLookupIndexWritable(otherState);
        Reflect.get(store, '_shardStateByFileName').set(otherName, otherState);
        await store.endImportSession();
        expect(workers).toHaveLength(1);
        expect(workers[0].terminated).toBe(true);
        const stored = readFileSync(file.filePath);
        expect(stored.subarray(0, 8).toString()).toBe('MBTIDX11');
        expect(new DataView(stored.buffer, stored.byteOffset).getUint32(16, true)).toBe(1);
        expect(Atomics.load(file.counters, 3)).toBe(1);
        expect(Atomics.load(other.counters, 3)).toBe(1);
        expect(store.getLastEndImportSessionMetrics()).toMatchObject({lookupIndexWorkerFileCount: 2, lookupIndexWriteBytes: 2 * 1024 * 1024});
        expect(Reflect.get(store, '_importIndexWorkerPromise')).toBeNull();
    });

    test('failed final durability acknowledgement keeps the import unpublished and closes the worker', async () => {
        const file = fixture({flushErrorAt: 1});
        const {store, state} = storeWithPendingIndex(file, patternedBytes(2 * 1024 * 1024));
        await expect(store.endImportSession()).rejects.toMatchObject({message: 'Worker flush witness'});
        expect(Reflect.get(store, '_importSessionActive')).toBe(true);
        expect(store.getLastEndImportSessionMetrics()).toBeNull();
        expect(state.lookupIndexWritable).toBeNull();
        expect(Atomics.load(file.counters, 3)).toBe(1);
        expect(workers[0].terminated).toBe(true);
    });

    test('worker crash preserves the journal and quarantines SQLite when checkpoint restoration fails', async () => {
        const file = fixture({crashWriteAt: 2});
        const {store, state} = storeWithPendingIndex(file, patternedBytes(2 * 1024 * 1024));
        const restoreFailure = new Error('Sidecar lock still prevents restoration');
        const removeEntry = vi.fn(async () => { throw restoreFailure; });
        Reflect.set(store, '_recordsDirectoryHandle', {
            async getFileHandle() { return file.handle; },
            async *entries() { yield [`${state.fileName}.mbti`, {kind: 'file'}]; },
            removeEntry,
        });
        vi.spyOn(store, '_prepare').mockResolvedValue();
        const failure = await store._flushPendingLookupIndexChunks(state).catch((error) => error);
        expect(failure).toMatchObject({message: 'Import index worker exited: 7'});
        expect(state.lookupIndexQueuedBytes).toBe(0);
        expect(Atomics.load(file.counters, 0)).toBe(1);
        expect(Atomics.load(file.counters, 1)).toBe(2);
        expect(Atomics.load(file.counters, 3)).toBe(0);
        await expect(store._flushPendingLookupIndexChunks(state)).rejects.toBe(failure);
        const database = new DictionaryDatabase();
        const close = vi.fn();
        const exec = vi.fn();
        const clear = vi.fn();
        Reflect.set(database, '_db', {exec, close});
        Reflect.set(database, '_bulkImportState', 'active');
        Reflect.set(database, '_bulkImportTransactionOpen', true);
        Reflect.set(database, '_bulkImportJournalRecord', {
            version: 1, sessionId: 'worker-crash', contentCheckpoint: {segments: []}, recordCheckpoint: {shards: []}, createdAt: 0,
        });
        Reflect.set(database, '_importJournal', {clear});
        Reflect.set(database, '_termContentStore', {
            async endImportSession() {},
            getLastEndImportSessionMetrics() { return null; },
            async rollbackImportSession() {},
        });
        Reflect.set(database, '_termRecordStore', store);
        Reflect.set(database, '_applyRuntimePragmas', vi.fn());
        await expect(database.finishBulkImport()).rejects.toThrow('Dictionary import finalization and cleanup failed');
        expect(exec).not.toHaveBeenCalledWith('COMMIT');
        expect(close).toHaveBeenCalledOnce();
        expect(clear).not.toHaveBeenCalled();
        expect(Reflect.get(database, '_db')).toBeNull();
        expect(Reflect.get(database, '_bulkImportJournalRecord')).not.toBeNull();
        expect(Reflect.get(database, '_importJournalRecoveryPending')).toBe(true);
        expect(removeEntry).toHaveBeenCalledOnce();
        expect(state.lookupIndexWritable).toBeNull();
        expect(workers).toHaveLength(1);
        expect(workers[0].terminated).toBe(true);
    });

    test('retains the local default for tiny sidecars and unavailable worker startup', async () => {
        const workerConstructor = vi.fn(() => { throw new Error('Worker unavailable'); });
        vi.stubGlobal('Worker', workerConstructor);
        const store = new TermRecordOpfsStore();
        store.setRawTermBankSourceBytes(1024 * 1024 * 1024);
        const access = {write: vi.fn((bytes) => bytes.byteLength), truncate: vi.fn(), flush: vi.fn(), close: vi.fn()};
        const file = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({async createSyncAccessHandle() { return access; }}));
        const state = store._createShardState('tiny.mbtr', file, 0);
        state.lookupIndexFileHandle = file;
        Reflect.set(store, '_importSessionActive', true);
        let writer = await store._createLookupIndexWritable(state);
        expect(writer).toBeInstanceOf(SyncImportIndexWriter);
        expect(workerConstructor).not.toHaveBeenCalled();
        await writer.close();
        state.lookupIndexQueuedBytes = 2 * 1024 * 1024;
        writer = await store._createLookupIndexWritable(state);
        expect(writer).toBeInstanceOf(SyncImportIndexWriter);
        expect(workerConstructor).toHaveBeenCalledTimes(1);
        await writer.write(new Uint8Array(18 * 1024 * 1024));
        expect(access.flush).toHaveBeenCalledTimes(1);
        await writer.close();
        expect(access.flush).toHaveBeenCalledTimes(2);
        await store._retireImportIndexWorker();
    });

    test.each([
        {sourceBytes: 32 * 1024 ** 2 - 1, queuedBytes: 512 * 1024, remote: false},
        {sourceBytes: 32 * 1024 ** 2, queuedBytes: 512 * 1024 - 1, remote: false},
        {sourceBytes: 32 * 1024 ** 2, queuedBytes: 512 * 1024, remote: true},
        {sourceBytes: 32 * 1024 ** 2 + 1, queuedBytes: 512 * 1024, remote: true},
    ])('requires both source and queued-byte thresholds: $sourceBytes / $queuedBytes', async ({sourceBytes, queuedBytes, remote}) => {
        vi.stubGlobal('Worker', NodeWorker);
        const file = fixture();
        const local = localFallback(file);
        const store = new TermRecordOpfsStore();
        store.setRawTermBankSourceBytes(sourceBytes);
        await store.beginImportSession();
        const state = store._createShardState('eligible.mbtr', file.handle, 0);
        state.lookupIndexFileHandle = file.handle;
        state.lookupIndexQueuedBytes = queuedBytes;
        const writer = await store._createLookupIndexWritable(state);
        expect(writer).toBeInstanceOf(remote ? WorkerImportIndexWriter : SyncImportIndexWriter);
        if (!remote) {
            await writer.write(new Uint8Array(18 * 1024 * 1024));
            expect(local.flush).not.toHaveBeenCalled();
        }
        await writer.close();
        await store.endImportSession();
        expect(workers).toHaveLength(sourceBytes >= 32 * 1024 ** 2 ? 1 : 0);
        expect(store.getLastEndImportSessionMetrics()?.lookupIndexWorkerFileCount).toBe(remote ? 1 : 0);
        expect(local.flush).toHaveBeenCalledTimes(remote ? 0 : 1);
    });

    test.each([void 0, null, -1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1073741824'])(
        'declines unavailable or invalid source hints without worker startup: %s',
        async (sourceBytes) => {
            const workerConstructor = vi.fn();
            vi.stubGlobal('Worker', workerConstructor);
            const file = fixture();
            localFallback(file);
            const store = new TermRecordOpfsStore();
            store.setRawTermBankSourceBytes(/** @type {number|null} */ (sourceBytes));
            await store.beginImportSession();
            const state = store._createShardState('invalid-hint.mbtr', file.handle, 0);
            state.lookupIndexFileHandle = file.handle;
            state.lookupIndexQueuedBytes = 2 * 1024 * 1024;
            const writer = await store._createLookupIndexWritable(state);
            expect(writer).toBeInstanceOf(SyncImportIndexWriter);
            expect(workerConstructor).not.toHaveBeenCalled();
            await writer.close();
            await store.endImportSession();
        },
    );

    test.each(['finish', 'failed finish', 'rollback', 'reset'])('clears worker eligibility after %s', async (ending) => {
        const file = fixture(ending === 'failed finish' ? {flushErrorAt: 1} : {});
        const {store, state} = storeWithPendingIndex(file, patternedBytes(2 * 1024 * 1024));
        await store._flushPendingLookupIndexChunks(state);
        expect(state.lookupIndexWritable).toBeInstanceOf(WorkerImportIndexWriter);
        switch (ending) {
            case 'finish': await store.endImportSession(); break;
            case 'failed finish':
                await expect(store.endImportSession()).rejects.toThrow('Worker flush witness');
                expect(Reflect.get(store, '_rawTermBankSourceBytes')).toBeNull();
                await store._abandonImportWritesForRollback();
                break;
            case 'rollback': await store._abandonImportWritesForRollback(); break;
            case 'reset': await store.reset(); break;
        }
        await store.beginImportSession();
        const next = fixture();
        localFallback(next);
        const nextState = store._createShardState('next-session.mbtr', next.handle, 0);
        nextState.lookupIndexFileHandle = next.handle;
        nextState.lookupIndexQueuedBytes = 2 * 1024 * 1024;
        const nextWriter = await store._createLookupIndexWritable(nextState);
        expect(nextWriter).toBeInstanceOf(SyncImportIndexWriter);
        expect(workers).toHaveLength(1);
        await nextWriter.close();
        await store.endImportSession();
    });

    test('routes and resets the source hint independently of record-write coalescing options', async () => {
        const database = new DictionaryDatabase();
        const store = /** @type {TermRecordOpfsStore} */ (Reflect.get(database, '_termRecordStore'));
        const baselineCoalescing = Reflect.get(store, '_writeCoalesceTargetBytes');
        database.setImportOptimizationFlags({rawTermBankSourceBytes: 1024 ** 3});
        expect(Reflect.get(store, '_rawTermBankSourceBytes')).toBe(1024 ** 3);
        expect(Reflect.get(store, '_writeCoalesceTargetBytes')).toBe(baselineCoalescing);
        database.setImportOptimizationFlags({expectedTermRecordImportBytes: 2 * 1024 ** 3, rawTermBankSourceBytes: 1024 ** 3});
        const largeCoalescing = Reflect.get(store, '_writeCoalesceTargetBytes');
        expect(largeCoalescing).toBe(64 * 1024 * 1024);
        database.setImportOptimizationFlags({expectedTermRecordImportBytes: 2 * 1024 ** 3});
        expect(Reflect.get(store, '_rawTermBankSourceBytes')).toBeNull();
        expect(Reflect.get(store, '_writeCoalesceTargetBytes')).toBe(largeCoalescing);
        database.setImportOptimizationFlags();
        expect(Reflect.get(store, '_rawTermBankSourceBytes')).toBeNull();
        expect(Reflect.get(store, '_writeCoalesceTargetBytes')).toBe(baselineCoalescing);
    });

    test('openStrictEmpty writes >512 KiB in one call with no periodic flush and refuses non-empty without truncating', async () => {
        vi.stubGlobal('Worker', NodeWorker);
        const file = fixture();
        const client = await createImportIndexWorkerClient();
        if (client === null) { throw new Error('Production worker failed to start'); }
        const writer = await client.openStrictEmpty(file.handle, {throwIfNonEmpty: true, maxWriteBytes: 16 * 1024 * 1024});
        if (writer === null) { throw new Error('Worker failed to open strict empty file'); }
        const payload = patternedBytes(2 * 1024 * 1024);
        const expected = digest(payload);
        await writer.writeOwnedChunks([payload], false);
        expect(writer.position).toBe(2 * 1024 * 1024);
        expect(Atomics.load(file.counters, 1)).toBe(1);
        expect(Atomics.load(file.counters, 7)).toBe(2 * 1024 * 1024);
        expect(Atomics.load(file.counters, 2)).toBe(0);
        await writer.close();
        expect(writer.handleReleased).toBe(true);
        expect(Atomics.load(file.counters, 2)).toBe(1);
        expect(Atomics.load(file.counters, 3)).toBe(1);
        expect(digest(readFileSync(file.filePath))).toBe(expected);

        await expect(client.openStrictEmpty(file.handle, {throwIfNonEmpty: true})).rejects.toThrow(/not empty under the lock/);
        expect(await client.openStrictEmpty(file.handle, {throwIfNonEmpty: false})).toBeNull();
        expect(digest(readFileSync(file.filePath))).toBe(expected);
        client.dispose();
    });

    test('openStrictEmpty reports handleReleased on extent mismatch and confirmed close after write error', async () => {
        vi.stubGlobal('Worker', NodeWorker);
        const mismatchFile = fixture({extentMismatch: true});
        const client = await createImportIndexWorkerClient();
        if (client === null) { throw new Error('Production worker failed to start'); }
        const writer = await client.openStrictEmpty(mismatchFile.handle, {throwIfNonEmpty: true});
        if (writer === null) { throw new Error('Worker failed to open strict empty file'); }
        await writer.writeOwnedChunks([Uint8Array.of(1, 2, 3)], false);
        await expect(writer.close()).rejects.toThrow(/did not persist the expected extent/);
        expect(writer.handleReleased).toBe(true);
        expect(Atomics.load(mismatchFile.counters, 3)).toBe(1);

        const errorFile = fixture({writeErrorAt: 1});
        const errorWriter = await client.openStrictEmpty(errorFile.handle, {throwIfNonEmpty: true});
        if (errorWriter === null) { throw new Error('Worker failed to open strict empty file'); }
        await expect(errorWriter.writeOwnedChunks([Uint8Array.of(4, 5, 6)], false)).rejects.toThrow('Worker write witness');
        await expect(errorWriter.abort()).rejects.toThrow('Worker write witness');
        expect(errorWriter.handleReleased).toBe(true);
        expect(Atomics.load(errorFile.counters, 3)).toBe(1);
        client.dispose();
    });

    test('attachDirectWritePort and drainDirectWrites handle out-of-order writes, bounds rejection, shortfall, and abort', async () => {
        const file = fixture();
        /** @type {((event: {data: unknown}) => void)|null} */
        let workerListener = null;
        /** @type {Map<number, {resolve: (val: Record<string, unknown>) => void}>} */
        const replies = new Map();
        const originalSelf = Reflect.get(globalThis, 'self');
        Reflect.set(globalThis, 'self', {
            /**
             * @param {string} type
             * @param {(event: {data: unknown}) => void} listener
             */
            addEventListener(type, listener) {
                if (type === 'message') { workerListener = listener; }
            },
            /** @param {Record<string, unknown>} msg */
            postMessage(msg) {
                const id = typeof msg.id === 'number' ? msg.id : -1;
                replies.get(id)?.resolve(msg);
                replies.delete(id);
            },
        });
        const send = (/** @type {Record<string, unknown>} */ msg) => new Promise((resolve) => {
            const id = typeof msg.id === 'number' ? msg.id : -1;
            replies.set(id, {resolve});
            workerListener?.({data: msg});
        });
        const makeHandle = () => ({
            async createSyncAccessHandle() {
                const {closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, writeSync} = await import('node:fs');
                const fd = openSync(file.filePath, 'r+');
                return {
                    /**
                     * @param {Uint8Array} bytes
                     * @param {{at?: number}} [position]
                     * @returns {number}
                     */
                    write(bytes, {at = 0} = {}) {
                        return writeSync(fd, bytes, 0, bytes.byteLength, at);
                    },
                    /** @param {number} size */
                    truncate(size) { ftruncateSync(fd, size); },
                    getSize() { return fstatSync(fd).size; },
                    flush() { fsyncSync(fd); },
                    close() { closeSync(fd); },
                };
            },
        });
        try {
            vi.resetModules();
            await import('../ext/js/dictionary/term-record-import-index-worker.js');
            const opened = /** @type {Record<string, unknown>} */ (await send({id: 1, writerId: 1, action: 'open', fileHandle: makeHandle()}));
            expect(opened.result).toBe('opened');

            const ch1 = new globalThis.MessageChannel();
            const attached = /** @type {Record<string, unknown>} */ (await send({id: 2, writerId: 1, action: 'attachDirectWritePort', port: ch1.port1, minOffset: 16, maxEnd: 32}));
            expect(attached.error).toBeUndefined();

            const partB = Uint8Array.from([5, 6, 7, 8]);
            const partA = Uint8Array.from([1, 2, 3, 4]);
            ch1.port2.postMessage({type: 'writeAt', offset: 20, chunk: partB, minSize: 24}, [partB.buffer]);
            ch1.port2.postMessage({type: 'writeAt', offset: 16, chunk: partA, minSize: 24}, [partA.buffer]);
            ch1.port2.postMessage({type: 'direct-write-end', count: 2});
            ch1.port2.close();
            const drained = /** @type {Record<string, unknown>} */ (await send({id: 3, writerId: 1, action: 'drainDirectWrites', expectedCount: 2}));
            expect(drained.result).toEqual({knownSize: 24});
            const bytes = readFileSync(file.filePath);
            expect([...bytes.subarray(16, 24)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
            await send({id: 4, writerId: 1, action: 'close'});

            // Out-of-bounds chunk rejects on drainDirectWrites.
            await send({id: 5, writerId: 2, action: 'open', fileHandle: makeHandle()});
            const ch2 = new globalThis.MessageChannel();
            await send({id: 6, writerId: 2, action: 'attachDirectWritePort', port: ch2.port1, minOffset: 16, maxEnd: 20});
            const badChunk = Uint8Array.from([9, 9]);
            ch2.port2.postMessage({type: 'writeAt', offset: 15, chunk: badChunk, minSize: 0}, [badChunk.buffer]);
            ch2.port2.close();
            const badDrain = /** @type {Record<string, unknown>} */ (await send({id: 7, writerId: 2, action: 'drainDirectWrites', expectedCount: 1}));
            expect(badDrain.error).toBeDefined();
            await send({id: 8, writerId: 2, action: 'abort'});

            // Early direct-write-end with fewer chunks rejects cleanly.
            await send({id: 9, writerId: 3, action: 'open', fileHandle: makeHandle()});
            const ch3 = new globalThis.MessageChannel();
            await send({id: 10, writerId: 3, action: 'attachDirectWritePort', port: ch3.port1, minOffset: 0, maxEnd: 64});
            ch3.port2.postMessage({type: 'direct-write-end', count: 0});
            ch3.port2.close();
            const shortDrain = /** @type {Record<string, unknown>} */ (await send({id: 11, writerId: 3, action: 'drainDirectWrites', expectedCount: 1}));
            expect(shortDrain.error).toBeDefined();
            await send({id: 12, writerId: 3, action: 'abort'});

            // Abort while drainDirectWrites is waiting settles cleanly without hanging.
            await send({id: 13, writerId: 4, action: 'open', fileHandle: makeHandle()});
            const ch4 = new globalThis.MessageChannel();
            await send({id: 14, writerId: 4, action: 'attachDirectWritePort', port: ch4.port1, minOffset: 0, maxEnd: 64});
            const pendingDrain = send({id: 15, writerId: 4, action: 'drainDirectWrites', expectedCount: 1});
            await send({id: 16, writerId: 4, action: 'abort'});
            ch4.port2.close();
            const abortedDrain = /** @type {Record<string, unknown>} */ (await pendingDrain);
            expect(abortedDrain.error).toBeDefined();
        } finally {
            Reflect.set(globalThis, 'self', originalSelf);
            vi.resetModules();
        }
    });

    test('writes interleaved small and large chunks zero-copy and supports finalizeWithOwnedChunks and truncateSize', async () => {
        const makeHandle = (/** @type {string} */ targetPath) => ({
            async createSyncAccessHandle() {
                const {closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, writeSync} = await import('node:fs');
                const fd = openSync(targetPath, 'r+');
                return {
                    /**
                     * @param {Uint8Array} bytes
                     * @param {{at?: number}} [position]
                     * @returns {number}
                     */
                    write(bytes, {at = 0} = {}) {
                        return writeSync(fd, bytes, 0, bytes.byteLength, at);
                    },
                    /** @param {number} size */
                    truncate(size) { ftruncateSync(fd, size); },
                    getSize() { return fstatSync(fd).size; },
                    flush() { fsyncSync(fd); },
                    close() { closeSync(fd); },
                };
            },
        });
        const fileA = fixture();
        const smallA = patternedBytes(40);
        const largeA = patternedBytes(96 * 1024);
        const smallB = patternedBytes(24);
        const smallC = patternedBytes(32);
        const largeB = patternedBytes(80 * 1024);
        const writerA = await openSyncImportIndexWriter(
            /** @type {Parameters<typeof openSyncImportIndexWriter>[0]} */ (/** @type {unknown} */ (makeHandle(fileA.filePath))),
            false,
            void 0,
            16 * 1024 * 1024,
        );
        expect(writerA).not.toBeNull();
        if (writerA === null) { return; }
        await writerA.writeChunks([smallA, largeA, smallB, smallC, largeB]);
        await writerA.close();
        const expectedA = Buffer.concat([smallA, largeA, smallB, smallC, largeB]);
        expect(readFileSync(fileA.filePath)).toEqual(expectedA);

        const originalSelf = globalThis.self;
        /** @type {((event: MessageEvent<unknown>) => void)|null} */
        let onMessage = null;
        /** @type {Map<number, (data: unknown) => void>} */
        const replies = new Map();
        const fakeSelf = {
            addEventListener: (/** @type {string} */ type, /** @type {(event: MessageEvent<unknown>) => void} */ listener) => {
                if (type === 'message') { onMessage = listener; }
            },
            postMessage: (/** @type {unknown} */ data) => {
                if (data !== null && typeof data === 'object' && Reflect.get(data, 'type') === 'ready') { return; }
                const id = /** @type {number} */ (Reflect.get(/** @type {object} */ (data), 'id'));
                replies.get(id)?.(data);
                replies.delete(id);
            },
        };
        Reflect.set(globalThis, 'self', fakeSelf);
        vi.resetModules();
        try {
            await import('../ext/js/dictionary/term-record-import-index-worker.js');
            expect(onMessage).not.toBeNull();
            const send = (/** @type {Record<string, unknown>} */ msg) => new Promise((resolve) => {
                replies.set(/** @type {number} */ (msg.id), resolve);
                onMessage?.(/** @type {MessageEvent<unknown>} */ ({data: msg}));
            });

            // finalizeWithChunks appends and closes in one RPC.
            const fileB = fixture();
            await send({id: 1, writerId: 1, action: 'open', fileHandle: makeHandle(fileB.filePath)});
            const tail = patternedBytes(128);
            const finChunks = /** @type {Record<string, unknown>} */ (await send({id: 2, writerId: 1, action: 'finalizeWithChunks', chunks: [tail], allowYield: false}));
            expect(finChunks.error).toBeUndefined();
            expect(readFileSync(fileB.filePath)).toEqual(Buffer.from(tail));

            // finalizeWithHeader accepts optional truncateSize.
            const fileC = fixture();
            await send({id: 3, writerId: 2, action: 'open', fileHandle: makeHandle(fileC.filePath)});
            const bodyC = Uint8Array.from([10, 20, 30, 40, 50, 60, 70, 80]);
            const hdrC = Uint8Array.from([1, 2, 3, 4]);
            await send({id: 4, writerId: 2, action: 'writeChunks', chunks: [bodyC], allowYield: false});
            const finHdr = /** @type {Record<string, unknown>} */ (await send({id: 5, writerId: 2, action: 'finalizeWithHeader', header: hdrC, truncateSize: 6}));
            expect(finHdr.error).toBeUndefined();
            expect([...readFileSync(fileC.filePath)]).toEqual([1, 2, 3, 4, 50, 60]);

            // Direct sub-port keeps drainDirectWrites open until sub-port ends.
            const fileD = fixture();
            await send({id: 6, writerId: 3, action: 'open', fileHandle: makeHandle(fileD.filePath)});
            const primary = new globalThis.MessageChannel();
            const sub = new globalThis.MessageChannel();
            await send({id: 7, writerId: 3, action: 'attachDirectWritePort', port: primary.port1, minOffset: 8, maxEnd: 32});
            primary.port2.postMessage({type: 'attach-sub-port', port: sub.port1}, [sub.port1]);
            primary.port2.postMessage({type: 'direct-write-end', count: 0});
            primary.port2.close();
            const drainPromise = send({id: 8, writerId: 3, action: 'drainDirectWrites', expectedCount: 1});
            const subChunk = Uint8Array.from([7, 8, 9, 10]);
            sub.port2.postMessage({type: 'writeAt', offset: 8, chunk: subChunk, minSize: 12}, [subChunk.buffer]);
            sub.port2.postMessage({type: 'direct-sub-port-end'});
            sub.port2.close();
            const drained = /** @type {Record<string, unknown>} */ (await drainPromise);
            expect(drained.result).toEqual({knownSize: 12});
            expect([...readFileSync(fileD.filePath).subarray(8, 12)]).toEqual([7, 8, 9, 10]);
            await send({id: 9, writerId: 3, action: 'close'});

            // Sub-port ending early before expectedCount rejects cleanly.
            const fileE = fixture();
            await send({id: 10, writerId: 4, action: 'open', fileHandle: makeHandle(fileE.filePath)});
            const primary2 = new globalThis.MessageChannel();
            const sub2 = new globalThis.MessageChannel();
            await send({id: 11, writerId: 4, action: 'attachDirectWritePort', port: primary2.port1, minOffset: 0, maxEnd: 32});
            primary2.port2.postMessage({type: 'attach-sub-port', port: sub2.port1}, [sub2.port1]);
            primary2.port2.postMessage({type: 'direct-write-end', count: 0});
            primary2.port2.close();
            const shortDrainPromise = send({id: 12, writerId: 4, action: 'drainDirectWrites', expectedCount: 1});
            sub2.port2.postMessage({type: 'direct-sub-port-end'});
            sub2.port2.close();
            const shortDrain = /** @type {Record<string, unknown>} */ (await shortDrainPromise);
            expect(shortDrain.error).toBeDefined();
            await send({id: 13, writerId: 4, action: 'abort'});

            // abortSubPorts unblocks drainDirectWrites when the coordinator exits abnormally.
            const fileF = fixture();
            const primary3 = new globalThis.MessageChannel();
            const sub3 = new globalThis.MessageChannel();
            await send({id: 14, writerId: 5, action: 'open', fileHandle: makeHandle(fileF.filePath)});
            await send({id: 15, writerId: 5, action: 'attachDirectWritePort', port: primary3.port1, minOffset: 0, maxEnd: 32});
            primary3.port2.postMessage({type: 'attach-sub-port', port: sub3.port1, subPortId: 99}, [sub3.port1]);
            const abortSubDrainPromise = send({id: 16, writerId: 5, action: 'drainDirectWrites', expectedCount: 1});
            primary3.port2.postMessage({type: 'direct-write-end', count: 0, abortSubPorts: true});
            primary3.port2.close();
            sub3.port2.close();
            const abortSubDrain = /** @type {{error?: {message?: string}}} */ (await abortSubDrainPromise);
            expect(abortSubDrain.error?.message).toContain('ended before all expected ranges arrived');
            await send({id: 17, writerId: 5, action: 'abort'});

            // detach-sub-port unblocks drainDirectWrites when a helper aborts before sending direct-sub-port-end.
            const fileG = fixture();
            const primary4 = new globalThis.MessageChannel();
            const sub4 = new globalThis.MessageChannel();
            await send({id: 18, writerId: 6, action: 'open', fileHandle: makeHandle(fileG.filePath)});
            await send({id: 19, writerId: 6, action: 'attachDirectWritePort', port: primary4.port1, minOffset: 0, maxEnd: 32});
            primary4.port2.postMessage({type: 'attach-sub-port', port: sub4.port1, subPortId: 7}, [sub4.port1]);
            const detachOnlyDrainPromise = send({id: 20, writerId: 6, action: 'drainDirectWrites', expectedCount: 1});
            primary4.port2.postMessage({type: 'detach-sub-port', subPortId: 7});
            primary4.port2.postMessage({type: 'direct-write-end', count: 0});
            primary4.port2.close();
            sub4.port2.close();
            const detachOnlyDrain = /** @type {{error?: {message?: string}}} */ (await detachOnlyDrainPromise);
            expect(detachOnlyDrain.error?.message).toContain('ended before all expected ranges arrived');
            await send({id: 21, writerId: 6, action: 'abort'});
        } finally {
            Reflect.set(globalThis, 'self', originalSelf);
            vi.resetModules();
        }
    });

    test('writeOwnedChunksAndReturn and finalizeWithOwnedChunksAndReturn return exact written bytes', async () => {
        const file = fixture();
        const {client, writer} = await openWorker(file);
        try {
            const first = new Uint8Array([1, 2, 3, 4]);
            const second = new Uint8Array([5, 6, 7, 8, 9]);
            const tail = new Uint8Array([10, 11, 12]);
            const returned1 = await writer.writeOwnedChunksAndReturn([first, second], false);
            expect(first.byteLength).toBe(0);
            expect(second.byteLength).toBe(0);
            expect(returned1.map((c) => [...c])).toEqual([[1, 2, 3, 4], [5, 6, 7, 8, 9]]);
            const returned2 = await writer.finalizeWithOwnedChunksAndReturn([tail], false);
            expect(tail.byteLength).toBe(0);
            expect(returned2.map((c) => [...c])).toEqual([[10, 11, 12]]);
            expect([...readFileSync(file.filePath)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        } finally {
            client.dispose();
        }
    });
});
