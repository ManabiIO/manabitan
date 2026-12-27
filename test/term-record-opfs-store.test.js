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

import assert from 'node:assert/strict';
import {describe, expect, test, vi} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {createArtifactTermRecordChunkWithResolvedContent, TermRecordOpfsStore} from '../ext/js/dictionary/term-record-opfs-store.js';
import {checkPredecodedSortedFcBucketMatch, encodePersistedTermLookupIndex, hashTermLookupKeyBytes, parseChecksummedPersistedTermLookupIndex, rememberNativeTermLookupEncoding, splitPersistedTermLookupIndex} from '../ext/js/dictionary/term-lookup-index.js';
import {SyncImportIndexWriter} from '../ext/js/dictionary/term-record-import-index-writer.js';
import {createTermRecordPreinternedPlanBuilder} from '../ext/js/dictionary/term-record-preinterned-plan.js';
import {
    RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME,
    RAW_TERM_CONTENT_DICT_NAME,
    RAW_TERM_CONTENT_TOKEN_DICT_NAME,
} from '../ext/js/dictionary/raw-term-content.js';

vi.mock('../ext/js/dictionary/zstd-term-content.js', async (importOriginal) => ({
    .../** @type {typeof import('../ext/js/dictionary/zstd-term-content.js')} */(await importOriginal()),
    initializeTermContentZstd: vi.fn(async () => {}),
}));

/** @typedef {ReturnType<TermRecordOpfsStore['_createShardState']>} TermRecordShardState */

/**
 * @param {Partial<TermRecordShardState>} state
 * @returns {TermRecordShardState}
 */
function asShardState(state) {
    return /** @type {TermRecordShardState} */ (/** @type {unknown} */ (state));
}

/**
 * @param {Partial<FileSystemFileHandle>} handle
 * @returns {FileSystemFileHandle}
 */
function asFileHandle(handle) {
    return /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ (handle));
}

/**
 * @param {Map<string, Uint8Array>} fileBytesByName
 * @param {{removeEntryFailures?: Map<string, number>, truncateFailures?: Map<string, number>, getFileFailures?: Map<string, number>, beforeWrite?: (name: string, value: FileSystemWriteChunkType) => Promise<void>|void, beforeClose?: (name: string) => Promise<void>|void, onGetFile?: (name: string) => void, onSeek?: (name: string, position: number) => void, onAbort?: () => Promise<void>|void, fileFactory?: ((name: string, bytes: Uint8Array) => File|null), syncAccessHandleFactory?: (name: string) => import('../ext/js/dictionary/term-record-import-index-writer.js').SyncAccessHandle|Promise<import('../ext/js/dictionary/term-record-import-index-writer.js').SyncAccessHandle>}} [options]
 * @returns {FileSystemDirectoryHandle}
 */
function createFakeDirectoryHandle(
    fileBytesByName,
    {
        removeEntryFailures = new Map(),
        truncateFailures = new Map(),
        getFileFailures = new Map(),
        beforeWrite = () => {},
        beforeClose = () => {},
        onGetFile = () => {},
        onSeek = () => {},
        onAbort = () => {},
        fileFactory = () => null,
        syncAccessHandleFactory,
    } = {},
) {
    /**
     * @param {string} name
     * @param {{create?: boolean}} [options]
     * @returns {Promise<FileSystemFileHandle>}
     */
    const getFileHandle = async (name, options = {}) => {
        const create = options.create === true;
        if (!fileBytesByName.has(name)) {
            if (!create) {
                throw new Error(`File not found: ${name}`);
            }
            fileBytesByName.set(name, new Uint8Array());
        }
        return /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            kind: 'file',
            name,
            async isSameEntry() {
                return false;
            },
            async createSyncAccessHandle() {
                if (syncAccessHandleFactory !== undefined) { return await syncAccessHandleFactory(name); }
                const error = new Error('SyncAccessHandle not implemented in test double');
                error.name = 'NotSupportedError';
                throw error;
            },
            async getFile() {
                onGetFile(name);
                const failuresRemaining = getFileFailures.get(name) ?? 0;
                if (failuresRemaining > 0) {
                    getFileFailures.set(name, failuresRemaining - 1);
                    throw new Error(`Injected getFile failure for ${name}`);
                }
                const bytes = fileBytesByName.get(name) ?? new Uint8Array();
                const customFile = fileFactory(name, bytes);
                if (customFile !== null) { return customFile; }
                const file = new Blob([new Uint8Array(bytes)]);
                Object.defineProperty(file, 'name', {value: name});
                return /** @type {File} */ (file);
            },
            async createWritable() {
                let nextBytes = fileBytesByName.get(name) ?? new Uint8Array();
                let cursor = nextBytes.byteLength;
                return {
                    async seek(/** @type {number} */ position) {
                        onSeek(name, position);
                        cursor = Math.max(0, position);
                    },
                    async truncate(/** @type {number} */ length) {
                        const failuresRemaining = truncateFailures.get(name) ?? 0;
                        if (failuresRemaining > 0) {
                            truncateFailures.set(name, failuresRemaining - 1);
                            throw new Error(`Injected truncate failure for ${name}`);
                        }
                        nextBytes = nextBytes.slice(0, Math.max(0, length));
                        cursor = Math.min(cursor, nextBytes.byteLength);
                    },
                    async write(/** @type {FileSystemWriteChunkType} */ value) {
                        await beforeWrite(name, value);
                        /** @type {Uint8Array|null} */
                        let bytes = null;
                        if (value instanceof ArrayBuffer) {
                            bytes = new Uint8Array(new Uint8Array(value));
                        } else if (ArrayBuffer.isView(value)) {
                            bytes = new Uint8Array(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
                        } else if (value instanceof Blob) {
                            bytes = new Uint8Array(await value.arrayBuffer());
                        }
                        if (bytes !== null) {
                            const requiredLength = cursor + bytes.byteLength;
                            if (requiredLength > nextBytes.byteLength) {
                                const expanded = new Uint8Array(requiredLength);
                                expanded.set(nextBytes, 0);
                                nextBytes = expanded;
                            }
                            nextBytes.set(bytes, cursor);
                            cursor += bytes.byteLength;
                            return;
                        }
                        throw new Error(`Unsupported write value: ${String(value)}`);
                    },
                    async close() {
                        await beforeClose(name);
                        fileBytesByName.set(name, nextBytes);
                    },
                    async abort() {
                        await onAbort();
                    },
                };
            },
        }));
    };
    return /** @type {FileSystemDirectoryHandle} */ (/** @type {unknown} */ ({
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
                yield [name, await getFileHandle(name, {create: false})];
            }
        },
    }));
}

describe('TermRecordOpfsStore', () => {
    test.each([0, 1])('joins index worker startup only for owned files (count=%i)', async (files) => {
        const store = new TermRecordOpfsStore();
        const dispose = vi.fn();
        const ready = {signal: () => {}};
        const gate = new Promise((resolve) => { ready.signal = () => resolve(null); });
        store._lookupIndexWriteMetrics.workerFileCount = files;
        store._importIndexWorkerPromise = gate.then(() => /** @type {import('../ext/js/dictionary/term-record-import-index-worker-client.js').ImportIndexWorkerClient} */ (/** @type {unknown} */ ({dispose})));
        let retired = false;
        const retirement = store._retireImportIndexWorker().then(() => { retired = true; });
        await Promise.resolve();
        expect(retired).toBe(files === 0);
        expect(dispose).not.toHaveBeenCalled();
        expect(store._importIndexWorkerPromise).toBeNull();
        ready.signal();
        await gate;
        await retirement;
        expect(dispose).toHaveBeenCalledOnce();
    });

    test.each([
        {initialBytes: new Uint8Array(), fileLength: 0, expectedSeekOffsets: []},
        {initialBytes: new Uint8Array([10, 20, 30, 40]), fileLength: 4, expectedSeekOffsets: [2]},
    ])('skips only a zero seek when opening a fresh shard writer ($fileLength bytes)', async ({initialBytes, fileLength, expectedSeekOffsets}) => {
        const fileName = 'test-term-record-zero-seek.bin';
        const fileBytesByName = new Map([[fileName, initialBytes]]);
        const onSeek = vi.fn();
        const directory = createFakeDirectoryHandle(fileBytesByName, {onSeek});
        const fileHandle = await directory.getFileHandle(fileName, {create: true});
        const store = new TermRecordOpfsStore();
        const state = store._createShardState(fileName, fileHandle, fileLength, 'raw');
        state.pendingWriteBytes = 2;
        state.pendingWriteChunks = [new Uint8Array([80, 90])];

        await store._flushPendingWritesForShard(state);
        await store._closeShardWritable(state);

        expect(onSeek.mock.calls.map(([, position]) => position)).toEqual(expectedSeekOffsets);
        expect(fileBytesByName.get(fileName)).toStrictEqual(
            fileLength === 0 ? new Uint8Array([80, 90]) : new Uint8Array([10, 20, 80, 90]),
        );
    });

    test('does not publish available-to-available health changes during append', async () => {
        const store = new TermRecordOpfsStore();
        const healthChanges = vi.fn();
        store.setDictionaryHealthChangeHandler(healthChanges);

        await store.appendBatch([
            {
                dictionary: 'Healthy dictionary',
                expression: 'one',
                reading: 'one',
                expressionReverse: null,
                readingReverse: null,
                entryContentOffset: 0,
                entryContentLength: 1,
                entryContentDictName: 'raw',
                score: 0,
                sequence: null,
            },
            {
                dictionary: 'Healthy dictionary',
                expression: 'two',
                reading: 'two',
                expressionReverse: null,
                readingReverse: null,
                entryContentOffset: 1,
                entryContentLength: 1,
                entryContentDictName: 'raw',
                score: 0,
                sequence: null,
            },
        ]);

        expect(healthChanges).not.toHaveBeenCalled();

        Reflect.get(store, '_setDictionaryHealth').call(
            store,
            'Healthy dictionary',
            'temporarilyUnavailable',
            'temporary failure',
        );
        Reflect.get(store, '_setDictionaryHealth').call(
            store,
            'Healthy dictionary',
            'available',
            null,
        );
        Reflect.get(store, '_setDictionaryHealth').call(
            store,
            'Healthy dictionary',
            'available',
            null,
        );

        expect(healthChanges.mock.calls).toEqual([
            ['Healthy dictionary', 'temporarilyUnavailable', 'temporary failure'],
            ['Healthy dictionary', 'available', null],
        ]);
    });

    test('reset retires an active in-memory import before preparing again', async () => {
        const store = new TermRecordOpfsStore();
        await store.beginImportSession();
        await store.reset();
        expect(store.getDiagnostics().importSessionActive).toBe(false);
        await expect(store.prepare()).resolves.toBeUndefined();
        await store.beginImportSession();
        await store.endImportSession();
        await expect(store.prepare()).resolves.toBeUndefined();
    });

    test.each([false, true])('reset truncates shard storage when unlink fails (active import=%s)', async (activeImport) => {
        const store = new TermRecordOpfsStore();
        const descriptorFileName = store._getShardSegmentFileName('Reset dictionary', 'raw', 0);
        const indexFileName = `${descriptorFileName}.mbti`;
        const fileBytesByName = new Map([
            [descriptorFileName, new Uint8Array([1, 2, 3, 4])],
            [indexFileName, new Uint8Array([5, 6, 7, 8])],
        ]);
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            removeEntryFailures: new Map([
                [descriptorFileName, 1],
                [indexFileName, 1],
            ]),
        });
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);

        if (activeImport) { await store.beginImportSession(); }
        await expect(store.reset()).resolves.toBeUndefined();
        expect(store.getDiagnostics().importSessionActive).toBe(false);
        await expect(store.prepare()).resolves.toBeUndefined();

        expect(fileBytesByName.get(descriptorFileName)).toStrictEqual(new Uint8Array());
        expect(fileBytesByName.get(indexFileName)).toStrictEqual(new Uint8Array());
        expect(store.size).toBe(0);
        expect(Reflect.get(store, '_shardStateByFileName').size).toBe(0);
    });

    test.each([false, true])('reset reports cleanup failures after retiring runtime ownership (active import=%s)', async (activeImport) => {
        const store = new TermRecordOpfsStore();
        const descriptorFileName = store._getShardSegmentFileName('Reset failure', 'raw', 0);
        const indexFileName = `${descriptorFileName}.mbti`;
        const fileBytesByName = new Map([
            [descriptorFileName, new Uint8Array([1])],
            [indexFileName, new Uint8Array([2])],
        ]);
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(fileBytesByName));
        const cleanupError = new Error('Injected reset cleanup failure');
        const removeOrTruncate = vi.spyOn(store, '_removeStorageFileOrTruncate')
            .mockImplementation(async (name) => {
                if (name === descriptorFileName) { throw cleanupError; }
                fileBytesByName.delete(name);
            });
        Reflect.get(store, '_recordsById').set(1, {
            id: 1,
            dictionary: 'Reset failure',
            expression: '失敗',
            reading: 'しっぱい',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 1,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        if (activeImport) { await store.beginImportSession(); }
        await expect(store.reset()).rejects.toMatchObject({
            name: 'AggregateError',
            errors: [cleanupError],
        });

        expect(removeOrTruncate).toHaveBeenCalledWith(descriptorFileName, false);
        expect(removeOrTruncate).toHaveBeenCalledWith(indexFileName, false);
        expect(store.getDiagnostics().importSessionActive).toBe(false);
        await expect(store.prepare()).resolves.toBeUndefined();
        expect(store.size).toBe(0);
        expect(Reflect.get(store, '_shardStateByFileName').size).toBe(0);
    });

    test.each(/** @type {const} */ (['single', 'bulk', 'async']))('decodes requested cached UTF-8 keys without constructing indexes (%s)', async (mode) => {
        const store = new TermRecordOpfsStore();
        const encoder = new TextEncoder();
        await store.appendBatchFromArtifactChunkResolvedContent({
            dictionary: 'Test',
            rowCount: 2,
            expressionBytesList: [encoder.encode('読む'), encoder.encode('かな')],
            readingBytesList: [encoder.encode('よむ'), encoder.encode('かな')],
            readingEqualsExpressionList: new Uint8Array([0, 1]),
            scoreList: new Int32Array([1, 2]),
            sequenceList: new Int32Array([1, 2]),
        }, [0, 16], [16, 16], 'raw');
        const records = Reflect.get(store, '_recordsById');
        const first = records.get(1);
        const second = records.get(2);
        if (typeof first === 'undefined' || typeof second === 'undefined') { throw new Error('Missing appended records'); }
        expect(first.expression).toBeUndefined();
        expect(second.expression).toBeUndefined();
        const getDictionaryIndex = vi.spyOn(store, 'getDictionaryIndex');
        /**
         * @param {number} id
         * @returns {Promise<ReturnType<TermRecordOpfsStore['getById']>>}
         */
        const read = async (id) => {
            switch (mode) {
                case 'single': return store.getById(id);
                case 'bulk': return store.getByIds([id]).get(id);
                case 'async': return (await store.getByIdsAsync([id])).get(id);
            }
        };
        expect(await read(1)).toMatchObject({expression: '読む', reading: 'よむ'});
        expect(second.expression).toBeUndefined();
        expect(await read(2)).toMatchObject({expression: 'かな', reading: 'かな'});
        expect(getDictionaryIndex).not.toHaveBeenCalled();
    });

    test('uses compact artifact fields only when they reduce persisted bytes', () => {
        const store = new TermRecordOpfsStore();
        const encode = store._encodeArtifactRecordFields.bind(store);
        const compact = encode(
            {rowCount: 8, scoreList: new Int32Array([7, 7, -3, 7, -3, 7, 7, -3])},
            new Uint32Array([0, 10, 20, 30, 40, 50, 60, 70]),
            new Uint32Array([1, 2, 3, 4, 5, 6, 7, 8]),
            0,
        );
        const compactView = new DataView(compact.buffer, compact.byteOffset, compact.byteLength);

        expect(compact.byteLength).toBe(16 + (2 * 4) + (8 * 8));
        expect(compactView.getUint32(0, true)).toBe(0x3246524d);
        expect(compactView.getUint32(4, true)).toBe(8);
        expect(compactView.getUint32(8, true)).toBe(2);
        expect(compactView.getUint32(12, true)).toBe(2);

        const small = encode(
            {rowCount: 2, scoreList: new Int32Array([7, 7])},
            new Uint32Array([0, 10]),
            new Uint32Array([1, 2]),
            0,
        );
        const largeLength = encode(
            {rowCount: 8, scoreList: new Int32Array(8)},
            new Uint32Array(8),
            new Uint32Array([65535, 1, 1, 1, 1, 1, 1, 1]),
            0,
        );
        expect(small.byteLength).toBe(2 * 12);
        expect(largeLength.byteLength).toBe(8 * 12);
    });

    test('preserves compact score keys across the inline table and map', () => {
        const store = new TermRecordOpfsStore();
        const values = [-256, 255, 256, -257, -2147483648, 2147483647, 0];
        const scores = Int32Array.from({length: 128}, (_, i) => values[i % values.length]);
        const offsets = Uint32Array.from(scores, (_, i) => i * 8);
        const lengths = new Uint32Array(scores.length).fill(8);
        const compact = store._encodeArtifactRecordFields({rowCount: scores.length, scoreList: scores}, offsets, lengths, 0);
        const expected = store._encodeArtifactRecordFields({rowCount: scores.length, scoreList: [...scores]}, offsets, lengths, 0);
        expect(compact.byteLength).toBe(16 + (values.length * 4) + (scores.length * 8));
        expect(compact).toEqual(expected);
    });

    /* eslint-disable @stylistic/semi */
    test.each([65534, 65535, 65536])('round-trips %i distinct scores through the persisted field reader', async (distinctScoreCount) => {
        // Keep enough repeated rows for compact fields to win the size check,
        // including at the reader-reserved count of 65535 scores.
        const rowCount = distinctScoreCount + 16
        const dictionary = `Score-table boundary ${distinctScoreCount}`
        const expressionBytes = new TextEncoder().encode('boundary')
        const scores = Int32Array.from({length: rowCount}, (_, i) => (i % distinctScoreCount) - 32768)
        const offsets = Float64Array.from({length: rowCount}, (_, i) => 2 ** 40 + i * 8)
        const lengths = new Uint32Array(rowCount).fill(7)
        const chunk = {
            dictionary,
            rowCount,
            expressionBytesList: new Array(rowCount).fill(expressionBytes),
            readingBytesList: new Array(rowCount).fill(expressionBytes),
            readingEqualsExpressionList: new Uint8Array(rowCount).fill(1),
            scoreList: scores,
            sequenceList: Int32Array.from({length: rowCount}, (_, i) => i),
            termRecordPreinternedPlan: {
                stringLengths: Uint16Array.of(expressionBytes.byteLength),
                stringOffsets: Uint32Array.of(0),
                stringsBuffer: expressionBytes,
                expressionIndexes: new Uint32Array(rowCount),
                readingIndexes: new Uint32Array(rowCount),
            },
        }
        const fileBytesByName = new Map()
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName)
        const writer = new TermRecordOpfsStore()
        Reflect.set(writer, '_recordsDirectoryHandle', recordsDirectoryHandle)
        const fields = writer._encodeArtifactRecordFields(chunk, offsets, lengths, offsets[0])
        const format = fields.byteLength === rowCount * 12 ? 1 : 2
        const compact = distinctScoreCount < 65535
        // Use the real field header/key parser. This small lookup payload only
        // reaches field validation; the oversized container is never persisted.
        const payload = encodePersistedTermLookupIndex([{expressionBytes, readingBytes: null, sequence: null}])
        writer._createLookupIndexChunk(1, rowCount, offsets[0], payload, fields, format)
        assert.equal(format, compact ? 2 : 1)
        const expected = new Uint8Array(compact ? 16 + distinctScoreCount * 4 + rowCount * 8 : rowCount * 12)
        if (compact) {
            new Uint32Array(expected.buffer, 0, 4).set([0x3246524d, rowCount, distinctScoreCount, 2])
            new Int32Array(expected.buffer, 16, distinctScoreCount).set(scores.subarray(0, distinctScoreCount))
            let cursor = 16 + distinctScoreCount * 4
            new Uint32Array(expected.buffer, cursor, rowCount).set(Uint32Array.from(offsets, (offset) => offset - offsets[0]))
            cursor += rowCount * 4
            new Uint16Array(expected.buffer, cursor, rowCount).fill(7)
            cursor += rowCount * 2
            new Uint16Array(expected.buffer, cursor, rowCount).set(Uint16Array.from(scores, (_, i) => i % distinctScoreCount))
        } else {
            const view = new DataView(expected.buffer)
            for (let i = 0; i < rowCount; ++i) {
                view.setUint32(i * 12, offsets[i] - offsets[0], true)
                view.setUint32(i * 12 + 4, lengths[i], true)
                view.setInt32(i * 12 + 8, scores[i], true)
            }
        }
        assert.deepEqual(fields, expected)

        // The public path splits these inputs into supported lookup chunks.
        // Reopen that actual persisted representation and read every row.
        const prepared = writer.prepareArtifactChunkLookupIndexes(chunk)
        assert(prepared)
        assert.equal(prepared.indexes.size, 3)
        await writer.beginImportSession()
        await writer.appendBatchFromArtifactChunkResolvedContent(
            {...chunk, preparedLookupIndexes: prepared.indexes},
            offsets,
            lengths,
            'raw',
        )
        await writer.endImportSession()

        const indexBytes = [...fileBytesByName.entries()].find(([name]) => name.endsWith('.mbti'))?.[1]
        assert(indexBytes instanceof Uint8Array)
        const indexView = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength)
        assert.equal(indexView.getUint32(16, true), 3)
        assert.equal(indexView.getUint32(20, true), rowCount)

        const reader = new TermRecordOpfsStore()
        Reflect.set(reader, '_recordsDirectoryHandle', recordsDirectoryHandle)
        await reader._loadShardFiles(false)
        await reader.ensureDictionariesLoaded([dictionary])
        const ids = Array.from({length: rowCount}, (_, i) => i + 1)
        const records = await reader.getByIdsAsync(ids)
        assert.equal(records.size, rowCount)
        for (let i = 0; i < rowCount; ++i) {
            const record = records.get(i + 1)
            assert(record, `Missing record ${i + 1}`)
            assert.equal(record.expression, 'boundary')
            assert.equal(record.reading, 'boundary')
            assert.equal(record.entryContentOffset, offsets[i])
            assert.equal(record.entryContentLength, lengths[i])
            assert.equal(record.sequence, i)
            assert.equal(record.score, scores[i])
        }
    })
    /* eslint-enable @stylistic/semi */

    test('round-trips non-int32 scores through ordinary record persistence', async () => {
        const dictionaryName = 'Float scores ordinary';
        const scores = [1.5, -2.25, 0.1, 2 ** 40 + 0.5, -0];
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writer = new TermRecordOpfsStore();
        Reflect.set(writer, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writer.beginImportSession();
        await writer.appendBatch(scores.map((score, index) => ({
            dictionary: dictionaryName,
            expression: `term-${String(index)}`,
            reading: `term-${String(index)}`,
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: index * 16,
            entryContentLength: 8,
            entryContentDictName: 'raw',
            score,
            sequence: index,
        })));
        await writer.endImportSession();

        const indexBytes = [...fileBytesByName.entries()].find(([name]) => name.endsWith('.mbti'))?.[1];
        expect(indexBytes).toBeDefined();
        const indexView = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
        expect(indexView.getUint32(40 + 36, true)).toBe(3);

        const reader = new TermRecordOpfsStore();
        Reflect.set(reader, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await reader._loadShardFiles(true);
        const records = await reader.getByIdsAsync([1, 2, 3, 4, 5]);
        const actualScores = [...records.values()].map(({score}) => score);
        expect(actualScores.slice(0, 4)).toStrictEqual(scores.slice(0, 4));
        expect(Object.is(actualScores[4], -0)).toBe(true);
    });

    test('round-trips non-int32 scores through artifact record persistence', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Float scores artifact';
        const scores = new Float64Array([1.5, -2.25, 0.1, 2 ** 40 + 0.5, -0]);
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writer = new TermRecordOpfsStore();
        Reflect.set(writer, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writer.beginImportSession();
        await writer.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                rowCount: scores.length,
                expressionBytesList: Array.from(scores, (_, index) => textEncoder.encode(`term-${String(index)}`)),
                readingBytesList: Array.from(scores, (_, index) => textEncoder.encode(`term-${String(index)}`)),
                readingEqualsExpressionList: new Uint8Array(scores.length).fill(1),
                scoreList: scores,
                sequenceList: new Int32Array([10, 11, 12, 13, 14]),
            },
            new Uint32Array([0, 16, 32, 48, 64]),
            new Uint32Array([8, 8, 8, 8, 8]),
            'raw',
        );
        await writer.endImportSession();

        const indexBytes = [...fileBytesByName.entries()].find(([name]) => name.endsWith('.mbti'))?.[1];
        expect(indexBytes).toBeDefined();
        const indexView = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
        expect(indexView.getUint32(40 + 36, true)).toBe(3);

        const reader = new TermRecordOpfsStore();
        Reflect.set(reader, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await reader._loadShardFiles(true);
        const records = await reader.getByIdsAsync([1, 2, 3, 4, 5]);
        const actualScores = [...records.values()].map(({score}) => score);
        expect(actualScores.slice(0, 4)).toStrictEqual([1.5, -2.25, 0.1, 2 ** 40 + 0.5]);
        expect(Object.is(actualScores[4], -0)).toBe(true);
    });

    test('preserves float score fields when compact content lengths are unavailable', async () => {
        const textEncoder = new TextEncoder();
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writer = new TermRecordOpfsStore();
        Reflect.set(writer, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writer.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: 'Float scores long content',
                rowCount: 2,
                expressionBytesList: [textEncoder.encode('long'), textEncoder.encode('fractional')],
                readingBytesList: [textEncoder.encode('long'), textEncoder.encode('fractional')],
                readingEqualsExpressionList: new Uint8Array([1, 1]),
                scoreList: [0, 1.5],
                sequenceList: new Int32Array([-1, -1]),
            },
            new Uint32Array([0, 65535]),
            new Uint32Array([65535, 1]),
            'raw',
        );
        await writer._closeAllWritables();

        const indexBytes = [...fileBytesByName.entries()].find(([name]) => name.endsWith('.mbti'))?.[1];
        expect(indexBytes).toBeDefined();
        const indexView = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
        expect(indexView.getUint32(40 + 36, true)).toBe(3);

        const reader = new TermRecordOpfsStore();
        Reflect.set(reader, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await reader._loadShardFiles(true);
        const records = await reader.getByIdsAsync([1, 2]);
        expect([...records.values()].map(({score}) => score)).toStrictEqual([0, 1.5]);
        expect([...records.values()].map(({entryContentLength}) => entryContentLength)).toStrictEqual([65535, 1]);
    });

    test('round-trips mixed resolved content dictionary labels through persisted shards', async () => {
        const dictionary = 'Mixed resolved content labels';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writer = new TermRecordOpfsStore();
        Reflect.set(writer, '_recordsDirectoryHandle', recordsDirectoryHandle);

        const rows = [
            {dictionary, expression: 'a', reading: 'a', score: 0, sequence: 1},
            {dictionary, expression: 'b', reading: 'b', score: 0, sequence: 2},
        ];
        const labels = [RAW_TERM_CONTENT_DICT_NAME, RAW_TERM_CONTENT_TOKEN_DICT_NAME];

        await writer.beginImportSession();
        await writer.appendBatchFromImportTermEntriesResolvedContent(
            rows,
            0,
            rows.length,
            [0, 1],
            [1, 1],
            labels,
        );

        expect(Reflect.get(writer, '_recordsById').size).toBe(0);

        await writer.endImportSession();

        const reader = new TermRecordOpfsStore();
        Reflect.set(reader, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await reader._loadShardFiles(true);
        const records = await reader.getByIdsAsync([1, 2]);

        expect([...records.values()].map(({entryContentDictName}) => entryContentDictName))
            .toStrictEqual(labels);
    });

    test.each(['deduped', 'resolved', 'spans', 'sql', 'records'])(
        'keeps %s row import batches out of the cache and queries persisted results after restart',
        async (mode) => {
            const dictionary = 'Media row import';
            const fileBytesByName = new Map();
            const directory = createFakeDirectoryHandle(fileBytesByName);
            const writer = new TermRecordOpfsStore();
            Reflect.set(writer, '_recordsDirectoryHandle', directory);
            const labels = [RAW_TERM_CONTENT_DICT_NAME, RAW_TERM_CONTENT_TOKEN_DICT_NAME, RAW_TERM_CONTENT_DICT_NAME];
            const expressions = ['暗記', '暗記する', '暗記'];
            const readings = ['あんき', 'あんきする', 'くらき'];
            const rows = expressions.map((expression, index) => ({
                dictionary,
                expression,
                reading: readings[index],
                score: index + 0.5,
                sequence: 2 ** 40 + index,
                expressionReverse: null,
                readingReverse: null,
                entryContentOffset: index * 64,
                entryContentLength: 32,
                entryContentDictName: labels[index],
            }));
            await writer.beginImportSession();
            // Separate source batches must not retain their row objects or
            // accidentally mark a partially materialized dictionary as loaded.
            for (let i = 0; i < rows.length; ++i) {
                const row = rows[i];
                switch (mode) {
                    case 'deduped':
                        await writer.appendBatchFromResolvedImportTermEntries([row], 0, 1, [row.entryContentOffset], [32], [labels[i]]);
                        break;
                    case 'resolved':
                        await writer.appendBatchFromImportTermEntriesResolvedContent([row], 0, 1, [row.entryContentOffset], [32], labels[i]);
                        break;
                    case 'spans':
                        await writer.appendBatchFromImportTermEntries([row], 0, 1, [{offset: row.entryContentOffset, length: 32}]);
                        break;
                    case 'sql':
                        await writer.appendBatchFromTermRows([
                            [dictionary, row.expression, row.reading, null, null, null, row.entryContentOffset, 32, labels[i], null, null, null, row.score, null, row.sequence],
                        ], 0, 1);
                        break;
                    default:
                        await writer.appendBatch([row]);
                        break;
                }
                expect(Reflect.get(writer, '_recordsById').size).toBe(0);
                expect(Reflect.get(writer, '_loadedDictionaryNames').has(dictionary)).toBe(false);
            }
            await writer.endImportSession();
            for (const store of [writer, new TermRecordOpfsStore()]) {
                Reflect.set(store, '_recordsDirectoryHandle', directory);
                if (store !== writer) { await store._loadShardFiles(false); }
                await store.ensureDictionariesLoaded([dictionary]);
                expect(store.size).toBe(3);
                expect(store.findTermIds(dictionary, '暗記', 'expression')).toEqual([1, 3]);
                expect(store.findTermIds(dictionary, 'くらき', 'reading')).toEqual([3]);
                expect(store.findTermPrefixIdMatches(dictionary, '暗記', 'expression').map(({id}) => id).sort()).toEqual([1, 2, 3]);
                expect(store.findTermIdsBySequence(dictionary, 2 ** 40 + 1)).toEqual([2]);
                const records = await store.getByIdsAsync([1, 2, 3]);
                expect([...records.values()].map(({expression, reading, score, entryContentDictName}) => ({expression, reading, score, entryContentDictName})))
                    .toEqual(rows.map(({expression, reading, score, entryContentDictName}) => ({
                        expression, reading, score, entryContentDictName: mode === 'spans' ? 'raw' : entryContentDictName,
                    })));
            }
        },
    );

    test('does not mark a mixed row and column import as fully materialized', async () => {
        const store = new TermRecordOpfsStore();
        const dictionary = 'Mixed import';
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));
        await store.beginImportSession();
        await store.appendBatchFromResolvedImportTermEntries([
            {dictionary, expression: 'first', reading: 'first', score: 0},
        ], 0, 1, [0], [8], ['raw']);
        const bytes = new TextEncoder().encode('second');
        await store.appendBatchFromArtifactChunkResolvedContent({
            dictionary,
            dictionaryTotalRows: 2,
            rowCount: 1,
            expressionBytesList: [bytes],
            readingBytesList: [bytes],
            readingEqualsExpressionList: new Uint8Array([1]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([-1]),
        }, [8], [8], 'raw');
        expect(Reflect.get(store, '_recordsById').size).toBe(0);
        expect(Reflect.get(store, '_loadedDictionaryNames').has(dictionary)).toBe(false);
        await store.endImportSession();
        await store.ensureDictionariesLoaded([dictionary]);
        expect(store.findTermIds(dictionary, 'first', 'expression')).toEqual([1]);
        expect(store.findTermIds(dictionary, 'second', 'expression')).toEqual([2]);
    });

    test('round-trips wide sequences through persisted lookup indexes', async () => {
        const textEncoder = new TextEncoder();
        const dictionary = 'Wide sequences';
        const sequences = new Float64Array([
            0x80000000,
            0x100000001,
            2 ** 40,
            Number.MAX_SAFE_INTEGER,
        ]);
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writer = new TermRecordOpfsStore();
        Reflect.set(writer, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writer.beginImportSession();
        await writer.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary,
                rowCount: sequences.length,
                expressionBytesList: [...sequences].map((_, index) => textEncoder.encode(`wide-${String(index)}`)),
                readingBytesList: [...sequences].map((_, index) => textEncoder.encode(`wide-${String(index)}`)),
                readingEqualsExpressionList: new Uint8Array(sequences.length).fill(1),
                scoreList: new Int32Array(sequences.length),
                sequenceList: sequences,
            },
            new Uint32Array([0, 16, 32, 48]),
            new Uint32Array([8, 8, 8, 8]),
            'raw',
        );
        await writer.endImportSession();

        const reader = new TermRecordOpfsStore();
        Reflect.set(reader, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await reader._loadShardFiles(true);
        await reader.ensureDictionariesLoaded([dictionary]);

        const records = await reader.getByIdsAsync([1, 2, 3, 4]);
        expect([...records.values()].map(({sequence}) => sequence)).toStrictEqual([...sequences]);
        for (let i = 0; i < sequences.length; ++i) {
            expect(reader.findTermIdsBySequence(dictionary, sequences[i])).toStrictEqual([i + 1]);
        }
    });

    test('round-trips compact artifact fields through cold random-access reads', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Compact fields';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writer = new TermRecordOpfsStore();
        Reflect.set(writer, '_recordsDirectoryHandle', recordsDirectoryHandle);
        const expressions = Array.from({length: 8}, (_, i) => textEncoder.encode(`term-${String(i)}`));
        const scores = new Int32Array([7, 7, -3, 7, -3, 7, 7, -3]);

        await writer.beginImportSession();
        await writer.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                rowCount: 8,
                expressionBytesList: expressions,
                readingBytesList: expressions,
                readingEqualsExpressionList: new Uint8Array(8).fill(1),
                scoreList: scores,
                sequenceList: new Int32Array([10, 11, 12, 13, 14, 15, 16, 17]),
            },
            new Uint32Array([0, 10, 20, 30, 40, 50, 60, 70]),
            new Uint32Array([1, 2, 3, 4, 5, 6, 7, 8]),
            'raw',
        );
        await writer.endImportSession();

        const indexBytes = [...fileBytesByName.entries()].find(([name]) => name.endsWith('.mbti'))?.[1];
        expect(indexBytes).toBeDefined();
        expect(new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength).getUint32(40 + 36, true)).toBe(2);

        const reader = new TermRecordOpfsStore();
        Reflect.set(reader, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await reader._loadShardFiles(true);
        const records = await reader.getByIdsAsync([1, 8]);
        expect(records.get(1)).toMatchObject({expression: 'term-0', entryContentOffset: 0, entryContentLength: 1, score: 7, sequence: 10});
        expect(records.get(8)).toMatchObject({expression: 'term-7', entryContentOffset: 70, entryContentLength: 8, score: -3, sequence: 17});
    });

    test('preserves an explicit compact format when its byte length matches legacy rows', async () => {
        const textEncoder = new TextEncoder();
        const store = new TermRecordOpfsStore();
        const expressions = Array.from({length: 8}, (_, i) => textEncoder.encode(`term-${String(i)}`));
        const encoded = await store._encodeArtifactChunkRecords(
            {
                dictionary: 'Ambiguous compact fields',
                rowCount: 8,
                expressionBytesList: expressions,
                readingBytesList: expressions,
                readingEqualsExpressionList: new Uint8Array(8).fill(1),
                scoreList: new Int32Array(8),
                sequenceList: new Int32Array(8),
            },
            new Uint32Array(8),
            new Uint32Array(8).fill(1),
        );
        const recordFields = new Uint8Array(8 * 12);
        new Uint32Array(recordFields.buffer, 0, 4).set([0x3246524d, 8, 4, 2]);
        new Int32Array(recordFields.buffer, 16, 4).set([10, 20, 30, 40]);
        new Uint32Array(recordFields.buffer, 32, 8).set([0, 1, 2, 3, 4, 5, 6, 7]);
        new Uint16Array(recordFields.buffer, 64, 8).fill(1);
        new Uint16Array(recordFields.buffer, 80, 8).set([0, 1, 2, 3, 0, 1, 2, 3]);

        const chunk = store._createLookupIndexChunk(1, 8, 0, encoded.lookupIndexBytes, recordFields, 2);

        expect(new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength).getUint32(36, true)).toBe(2);
    });

    /** @type {Array<[string, (bytes: Uint8Array, fieldsOffset: number, count: number, scoreCount: number, fieldsLength: number) => Uint8Array]>} */
    const compactRecordFieldCorruptions = [
        ['header dimensions', (bytes, fieldsOffset) => {
            new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(fieldsOffset + 4, 9, true);
            return bytes;
        }],
        ['score key bounds', (bytes, fieldsOffset, count, scoreCount, fieldsLength) => {
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const scoreKeysOffset = fieldsOffset + 16 + (scoreCount * 4) + (count * 6);
            view.setUint16(scoreKeysOffset, scoreCount, true);
            view.setUint32(40 + 32, hashTermLookupKeyBytes(bytes.subarray(fieldsOffset, fieldsOffset + fieldsLength)), true);
            return bytes;
        }],
        ['checksum', (bytes, fieldsOffset) => {
            bytes[fieldsOffset + 16] ^= 0xff;
            return bytes;
        }],
        ['truncation', (bytes) => bytes.slice(0, -1)],
    ];
    test.each(compactRecordFieldCorruptions)('requires reimport for compact record-field %s corruption', async (_name, mutate) => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Damaged compact fields';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writer = new TermRecordOpfsStore();
        Reflect.set(writer, '_recordsDirectoryHandle', recordsDirectoryHandle);
        const expressions = Array.from({length: 8}, (_, i) => textEncoder.encode(`term-${String(i)}`));
        await writer.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                rowCount: 8,
                expressionBytesList: expressions,
                readingBytesList: expressions,
                readingEqualsExpressionList: new Uint8Array(8).fill(1),
                scoreList: new Int32Array([7, 7, -3, 7, -3, 7, 7, -3]),
                sequenceList: new Int32Array(8),
            },
            new Uint32Array(8),
            new Uint32Array(8).fill(8),
            'raw',
        );
        await writer._closeAllWritables();
        const indexFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        if (typeof indexFileName !== 'string') { throw new Error('Expected compact index'); }
        const indexBytes = fileBytesByName.get(indexFileName);
        if (typeof indexBytes === 'undefined') { throw new Error('Expected compact index bytes'); }
        const view = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
        const count = view.getUint32(40 + 4, true);
        const fieldsOffset = 40 + 40 + view.getUint32(40 + 16, true);
        const scoreCount = view.getUint32(fieldsOffset + 8, true);
        const fieldsLength = 16 + (scoreCount * 4) + (count * 8);
        fileBytesByName.set(indexFileName, mutate(indexBytes, fieldsOffset, count, scoreCount, fieldsLength));

        const reader = new TermRecordOpfsStore();
        Reflect.set(reader, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await reader._loadShardFiles(false);
        await reader.ensureDictionariesLoaded([dictionaryName]);

        expect(reader.findTermIds(dictionaryName, 'term-0', 'expression')).toEqual([]);
        expect(reader.getDictionaryHealth(dictionaryName).status).toBe('reimportRequired');
    });

    test('starts authoritative-container writes without persisting record payloads', async () => {
        const store = new TermRecordOpfsStore();
        const fileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({}));
        const state = store._createShardState('dict-test.mbtr', fileHandle, 0, 'raw');
        Reflect.set(store, '_importSessionActive', true);
        Reflect.set(store, '_recordsDirectoryHandle', {});
        vi.spyOn(store, '_validateShardAppendFormat').mockResolvedValue();
        vi.spyOn(store, '_createLookupIndexChunk').mockReturnValue(new Uint8Array(2 * 1024 * 1024));
        const flushRecords = vi.spyOn(store, '_flushPendingWritesForShard').mockResolvedValue();
        const flushIndex = vi.spyOn(store, '_flushPendingLookupIndexChunks').mockResolvedValue();

        await store._appendEncodedChunk(
            state,
            1,
            1,
            'raw',
            0,
            new Uint8Array([1]),
            new Uint8Array(12),
        );

        expect(flushRecords).not.toHaveBeenCalled();
        expect(state.pendingWriteBytes).toBeGreaterThan(0);
        expect(state.pendingWriteBytes).toBeLessThan(64);
        expect(flushIndex).toHaveBeenCalledWith(state, false);
    });

    test('journal abort restores both stores after concurrent durable import writes', async () => {
        const originalNavigator = globalThis.navigator;
        const initialContent = new Uint8Array([1, 2, 3]);
        const contentFiles = new Map([['manabitan-term-content.bin', initialContent]]);
        const recordFiles = new Map();
        let contentWriteStarted = false;
        let recordWriteStarted = false;
        /** @type {() => void} */
        let resolveBothWritesStarted = () => {};
        /** @type {Promise<void>} */
        const bothWritesStarted = new Promise((resolve) => { resolveBothWritesStarted = resolve; });
        /** @type {() => void} */
        let releaseWrites = () => {};
        /** @type {Promise<void>} */
        const writeGate = new Promise((resolve) => { releaseWrites = resolve; });
        /** @param {'content'|'record'} kind */
        const markWriteStarted = (kind) => {
            if (kind === 'content') {
                contentWriteStarted = true;
            } else {
                recordWriteStarted = true;
            }
            if (contentWriteStarted && recordWriteStarted) { resolveBothWritesStarted(); }
        };
        const contentDirectory = createFakeDirectoryHandle(contentFiles, {
            beforeWrite: async () => {
                markWriteStarted('content');
                await writeGate;
            },
        });
        const recordsDirectory = createFakeDirectoryHandle(recordFiles, {
            beforeWrite: async () => {
                markWriteStarted('record');
                await writeGate;
            },
        });
        Reflect.set(contentDirectory, 'getDirectoryHandle', vi.fn(async () => recordsDirectory));
        vi.stubGlobal('navigator', {storage: {getDirectory: vi.fn(async () => contentDirectory)}});

        const database = new DictionaryDatabase();
        const contentStore = Reflect.get(database, '_termContentStore');
        const recordStore = Reflect.get(database, '_termRecordStore');
        const clearJournal = vi.fn(async () => {});
        try {
            await Promise.all([contentStore.prepare(), recordStore.prepare()]);
            const [contentCheckpoint, recordCheckpoint] = await Promise.all([
                contentStore.createImportCheckpoint(),
                recordStore.createImportCheckpoint(),
            ]);
            await Promise.all([contentStore.beginImportSession(), recordStore.beginImportSession()]);
            Reflect.set(contentStore, '_flushThresholdBytes', 1);
            Reflect.set(recordStore, '_flushThresholdBytes', 1);
            Reflect.set(database, '_db', {exec: vi.fn()});
            Reflect.set(database, '_bulkImportState', 'active');
            Reflect.set(database, '_bulkImportTransactionOpen', true);
            Reflect.set(database, '_deferTermsVirtualTableSync', true);
            Reflect.set(database, '_bulkImportJournalRecord', {
                version: 1,
                sessionId: 'overlapped-write-fault',
                contentCheckpoint,
                recordCheckpoint,
                createdAt: 0,
            });
            Reflect.set(database, '_importJournal', {clear: clearJournal});
            vi.spyOn(database, '_applyRuntimePragmas').mockImplementation(() => {});

            const importWrites = Promise.all([
                contentStore.appendBatch([new Uint8Array([9, 8, 7])]).then(async () => {
                    await Reflect.get(contentStore, '_closeWritable').call(contentStore);
                }),
                recordStore.appendBatchFromArtifactChunkResolvedContent(
                    {
                        dictionary: 'JMdict interrupted',
                        dictionaryTotalRows: 1,
                        rowCount: 1,
                        expressionBytesList: [new TextEncoder().encode('test')],
                        readingBytesList: [new Uint8Array(0)],
                        readingEqualsExpressionList: new Uint8Array([1]),
                        scoreList: new Int32Array([1]),
                        sequenceList: new Int32Array([-1]),
                        termRecordPreinternedPlan: null,
                    },
                    new Float64Array([initialContent.byteLength]),
                    new Uint32Array([3]),
                    'raw',
                ).then(async () => {
                    await Reflect.get(recordStore, '_closeAllWritables').call(recordStore);
                }),
            ]);
            await bothWritesStarted;
            releaseWrites();
            const importFailure = new Error('injected failure after overlapped writes');
            const failedImport = importWrites.then(() => {
                expect(contentFiles.get('manabitan-term-content.bin')).toStrictEqual(
                    new Uint8Array([1, 2, 3, 9, 8, 7]),
                );
                expect(recordFiles.size).toBeGreaterThan(0);
                throw importFailure;
            });
            await expect(failedImport).rejects.toBe(importFailure);
            await database.abortBulkImport();

            expect(contentFiles.get('manabitan-term-content.bin')).toStrictEqual(initialContent);
            expect(recordFiles.size).toBe(0);
            expect(clearJournal).toHaveBeenCalledOnce();
            expect(Reflect.get(database, '_bulkImportJournalRecord')).toBeNull();
            expect(Reflect.get(database, '_bulkImportState')).toBe('idle');
        } finally {
            releaseWrites();
            vi.stubGlobal('navigator', originalNavigator);
        }
    });

    test('uses larger import write batches only on high-memory devices', () => {
        try {
            vi.stubGlobal('navigator', {deviceMemory: 8});
            const highMemoryStore = new TermRecordOpfsStore();
            expect(Reflect.get(highMemoryStore, '_flushThresholdBytes')).toBe(16 * 1024 * 1024);
            expect(Reflect.get(highMemoryStore, '_writeCoalesceTargetBytes')).toBe(16 * 1024 * 1024);

            vi.stubGlobal('navigator', {deviceMemory: 4});
            const lowMemoryStore = new TermRecordOpfsStore();
            expect(Reflect.get(lowMemoryStore, '_flushThresholdBytes')).toBe(8 * 1024 * 1024);
            expect(Reflect.get(lowMemoryStore, '_writeCoalesceTargetBytes')).toBe(1024 * 1024);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('keeps shard write failures sticky and does not restart queued writes', async () => {
        const store = new TermRecordOpfsStore();
        const state = Reflect.get(store, '_createShardState').call(
            store,
            'records.mbt4',
            /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({})),
            0,
        );
        const writeError = new Error('injected shard write failure');
        const deferredWrite = {
            /** @type {(error: Error) => void} */
            reject: () => {},
        };
        vi.spyOn(store, '_writeChunksForShard').mockImplementation(() => {
            return new Promise((_, reject) => {
                deferredWrite.reject = reject;
            });
        });
        state.queuedWriteChunks = [new Uint8Array([1])];
        state.queuedWriteBytes = 1;

        const drain = Reflect.get(store, '_drainQueuedWritesForShard').call(store, state);
        state.queuedWritePromise = drain;
        Reflect.get(store, '_queueWriteChunksForShard').call(
            store,
            state,
            [new Uint8Array([2])],
        );
        deferredWrite.reject(writeError);
        await expect(drain).rejects.toBe(writeError);

        expect(state.queuedWriteChunks).toStrictEqual([]);
        expect(() => Reflect.get(store, '_queueWriteChunksForShard').call(
            store,
            state,
            [new Uint8Array([3])],
        )).toThrow(writeError);
        expect(state.queuedWriteChunks).toStrictEqual([]);
        await expect(Reflect.get(store, '_awaitQueuedWritesForShard').call(store, state)).rejects.toBe(writeError);
    });

    test('reserves room for the lookup index before creating a new shard', async () => {
        const store = new TermRecordOpfsStore();
        const files = new Map();
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(files));
        const title = 'a'.repeat(4096 - 'dict-.mbtr.mbti'.length);
        const longer = title + 'a';
        await expect(store._getOrCreateShardState(longer)).rejects.toThrow('too long for the import journal');
        expect(files.size).toBe(0);
        expect(store._getNewShardSegmentFileName(title, 'raw', 0) + '.mbti').toHaveLength(4096);
        expect(store._getShardSegmentFileName(longer, 'raw', 0)).toBe(`dict-${longer}.mbtr`);
    });

    test('restores shard lengths and removes shards created after a checkpoint', async () => {
        const store = new TermRecordOpfsStore();
        const existingName = store._getShardSegmentFileName('JMdict', 'raw', 0);
        const createdName = store._getShardSegmentFileName('Jitendex', 'raw', 0);
        const fileBytesByName = new Map([[existingName, new Uint8Array([1, 2, 3])]]);
        const directory = createFakeDirectoryHandle(fileBytesByName);
        Reflect.set(store, '_recordsDirectoryHandle', directory);
        const checkpoint = await store.createImportCheckpoint();

        const existingWritable = await (await directory.getFileHandle(existingName)).createWritable({keepExistingData: true});
        await existingWritable.seek(3);
        await existingWritable.write(new Uint8Array([4, 5]));
        await existingWritable.close();
        const createdWritable = await (await directory.getFileHandle(createdName, {create: true})).createWritable();
        await createdWritable.write(new Uint8Array([9]));
        await createdWritable.close();

        await store.rollbackImportSession(checkpoint);

        expect(fileBytesByName.get(existingName)).toStrictEqual(new Uint8Array([1, 2, 3]));
        expect(fileBytesByName.has(createdName)).toBe(false);
    });

    test('restores the authoritative container during checkpoint rollback', async () => {
        const store = new TermRecordOpfsStore();
        const recordName = store._getShardSegmentFileName('JMdict', 'raw', 0);
        const indexName = `${recordName}.mbti`;
        const fileBytesByName = new Map([
            [recordName, new Uint8Array([1, 2, 3])],
            [indexName, new Uint8Array([4, 5, 6])],
        ]);
        const directory = createFakeDirectoryHandle(fileBytesByName);
        Reflect.set(store, '_recordsDirectoryHandle', directory);
        const checkpoint = await store.createImportCheckpoint();
        expect(checkpoint.shards.map(({fileName}) => fileName).sort()).toStrictEqual([indexName, recordName].sort());

        fileBytesByName.set(recordName, new Uint8Array([1, 2, 3, 7, 8]));
        fileBytesByName.set(indexName, new Uint8Array([4, 5, 6, 7, 8]));

        await expect(store.rollbackImportSession(checkpoint)).resolves.toBeUndefined();
        expect(fileBytesByName.get(recordName)).toStrictEqual(new Uint8Array([1, 2, 3]));
        expect(fileBytesByName.get(indexName)).toStrictEqual(new Uint8Array([4, 5, 6]));
    });

    test('rollback restores checkpoints after a queued write rejects', async () => {
        const store = new TermRecordOpfsStore();
        const existingName = store._getShardSegmentFileName('JMdict', 'raw', 0);
        const createdName = store._getShardSegmentFileName('Jitendex', 'raw', 0);
        const fileBytesByName = new Map([[existingName, new Uint8Array([1, 2, 3])]]);
        const directory = createFakeDirectoryHandle(fileBytesByName);
        Reflect.set(store, '_recordsDirectoryHandle', directory);
        await Reflect.get(store, '_loadShardFiles').call(store, false);
        const checkpoint = await store.createImportCheckpoint();

        const state = Reflect.get(store, '_shardStateByFileName').get(existingName);
        if (typeof state === 'undefined') {
            throw new Error('Expected existing shard state');
        }
        state.queuedWritePromise = Promise.reject(new Error('injected queued write failure'));
        state.queuedWriteChunks = [new Uint8Array([9])];
        state.queuedWriteBytes = 1;
        fileBytesByName.set(existingName, new Uint8Array([1, 2, 3, 4, 5]));
        fileBytesByName.set(createdName, new Uint8Array([9]));
        fileBytesByName.set(`${createdName}.mbti`, new Uint8Array([8]));

        await expect(store.rollbackImportSession(checkpoint)).resolves.toBeUndefined();
        expect(fileBytesByName.get(existingName)).toStrictEqual(new Uint8Array([1, 2, 3]));
        expect(fileBytesByName.has(createdName)).toBe(false);
        expect(fileBytesByName.has(`${createdName}.mbti`)).toBe(false);
    });

    test('rollback does not create empty files for missing checkpoint shards', async () => {
        const store = new TermRecordOpfsStore();
        const missingName = store._getShardSegmentFileName('Missing', 'raw', 0);
        const fileBytesByName = new Map();
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(fileBytesByName));

        await expect(store.rollbackImportSession({
            shards: [{fileName: missingName, fileLength: 32}],
        })).rejects.toThrow(/Failed to roll back term-record import storage/);
        expect(fileBytesByName.has(missingName)).toBe(false);
    });

    test('does not reload existing dictionary shards when an import session begins', async () => {
        const store = new TermRecordOpfsStore();
        const loadShardStatesContents = vi.spyOn(store, '_loadShardStatesContents');
        Reflect.get(store, '_loadedDictionaryNames').add('JMdict');
        Reflect.set(store, '_allShardContentsLoaded', true);
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));

        await store.beginImportSession();
        await store.ensureDictionariesLoaded(['JMdict']);

        expect(loadShardStatesContents).not.toHaveBeenCalled();
        expect(Reflect.get(store, '_loadedDictionaryNames').has('JMdict')).toBe(true);
        expect(Reflect.get(store, '_allShardContentsLoaded')).toBe(true);

        await store.endImportSession();
    });

    test('ID reads decode lazy headwords without a prior expression lookup', async () => {
        const encoder = new TextEncoder();
        for (const asynchronous of [false, true]) {
            const store = new TermRecordOpfsStore();
            /** @type {[number, string, string][]} */
            const terms = [[1, '猫', 'ねこ'], [2, '学校', '学校']];
            for (const [id, expression, reading] of terms) {
                store._storeRecord({
                    id,
                    dictionary: 'Lazy',
                    expression: '',
                    reading: '',
                    expressionBytes: encoder.encode(expression),
                    readingBytes: encoder.encode(reading),
                    readingEqualsExpression: expression === reading,
                    entryContentOffset: 0,
                    entryContentLength: 16,
                    entryContentDictName: 'raw',
                    score: 1,
                    sequence: id,
                });
            }
            const ids = store.getDictionaryIdBatch('Lazy', 0, 2);
            expect(ids).toEqual([1, 2]);
            const records = asynchronous ? await store.getByIdsAsync(ids) : store.getByIds(ids);
            expect([...records.values()].map(({expression, reading}) => [expression, reading]))
                .toEqual([['猫', 'ねこ'], ['学校', '学校']]);
        }
    });

    test('keeps an unrelated persistent dictionary lookup-ready across an import', async () => {
        const textEncoder = new TextEncoder();
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        /**
         * @param {string} dictionary
         * @param {string} expression
         * @param {string} reading
         * @param {number} sequence
         * @returns {Promise<void>}
         */
        const appendDictionary = async (dictionary, expression, reading, sequence) => {
            await store.appendBatchFromArtifactChunkResolvedContent(
                {
                    dictionary,
                    dictionaryTotalRows: 1_000_000,
                    rowCount: 1,
                    expressionBytesList: [textEncoder.encode(expression)],
                    readingBytesList: [textEncoder.encode(reading)],
                    readingEqualsExpressionList: new Uint8Array([0]),
                    scoreList: new Int32Array([1]),
                    sequenceList: new Int32Array([sequence]),
                },
                [sequence * 16],
                [16],
                'raw',
            );
        };

        await store.beginImportSession();
        await appendDictionary('Jitendex', '暗記', 'あんき', 10);
        await store.endImportSession();
        await store.ensureDictionariesLoaded(['Jitendex']);
        expect(store.hasPersistentTermLookupIndex('Jitendex')).toBe(true);

        await store.beginImportSession();
        await appendDictionary('JMdict', '食べる', 'たべる', 20);
        await store.endImportSession();

        expect(store.hasPersistentTermLookupIndex('Jitendex')).toBe(true);
        await store.ensureDictionariesLoaded(['Jitendex']);
        expect(store.findTermIds('Jitendex', '暗記', 'expression')).toHaveLength(1);
        expect(store.findTermPrefixIdMatches('Jitendex', '暗', 'expression')).toEqual([
            {id: 1, exact: false},
        ]);
        expect(store.findTermIdsBySequence('Jitendex', 10)).toEqual([1]);
    });

    test('recovers when a stale loaded marker has no complete lookup state', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Stale loaded marker';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.beginImportSession();
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 1,
                expressionBytesList: [textEncoder.encode('回復')],
                readingBytesList: [textEncoder.encode('かいふく')],
                readingEqualsExpressionList: new Uint8Array([0]),
                scoreList: new Int32Array([1]),
                sequenceList: new Int32Array([30]),
            },
            [0],
            [16],
            'raw',
        );
        await writerStore.endImportSession();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        Reflect.get(readerStore, '_loadedDictionaryNames').add(dictionaryName);

        await readerStore.ensureDictionariesLoaded([dictionaryName]);

        expect(readerStore.hasPersistentTermLookupIndex(dictionaryName)).toBe(true);
        expect(readerStore.findTermIds(dictionaryName, '回復', 'expression')).toHaveLength(1);
    });

    test('waits for an in-flight index repair before beginning an import session', async () => {
        const store = new TermRecordOpfsStore();
        let finishRepair = /** @type {(value: boolean) => void} */ (() => {});
        vi.spyOn(store, '_repairPersistentDictionaryIndex').mockImplementation(async () => await new Promise((resolve) => {
            finishRepair = resolve;
        }));

        const repair = store._tryRepairPersistentDictionaryIndex('JMdict');
        await Promise.resolve();
        const begin = store.beginImportSession();
        await Promise.resolve();

        expect(Reflect.get(store, '_importSessionActive')).toBe(false);
        finishRepair(true);
        await expect(repair).resolves.toBe(true);
        await expect(begin).resolves.toBeUndefined();
        expect(Reflect.get(store, '_importSessionActive')).toBe(true);
        await store.endImportSession();
    });

    test('blocks index repair until import finalization has durably closed writes', async () => {
        const store = new TermRecordOpfsStore();
        await store.beginImportSession();
        let finishQueuedWrites = /** @type {() => void} */ (() => {});
        vi.spyOn(store, '_awaitQueuedWrites').mockImplementation(async () => await new Promise((resolve) => {
            finishQueuedWrites = resolve;
        }));
        const repair = vi.spyOn(store, '_repairPersistentDictionaryIndex').mockResolvedValue(true);

        const end = store.endImportSession();
        await Promise.resolve();
        await expect(store._tryRepairPersistentDictionaryIndex('JMdict')).resolves.toBe(false);
        expect(repair).not.toHaveBeenCalled();

        finishQueuedWrites();
        await expect(end).resolves.toBeUndefined();
        expect(Reflect.get(store, '_importSessionActive')).toBe(false);
        await expect(store._tryRepairPersistentDictionaryIndex('JMdict')).resolves.toBe(true);
        expect(repair).toHaveBeenCalledTimes(1);
    });

    test('loads only incomplete dictionary indexes during an all-dictionary load', async () => {
        const store = new TermRecordOpfsStore();
        const jmFileName = store._getShardSegmentFileName('JMdict', 'raw', 0);
        const jitendexFileName = store._getShardSegmentFileName('Jitendex', 'raw', 0);
        const directory = createFakeDirectoryHandle(new Map());
        const makeState = async (/** @type {string} */ fileName) => store._createShardState(
            fileName,
            await directory.getFileHandle(fileName, {create: true}),
            1,
        );
        Reflect.set(store, '_recordsDirectoryHandle', directory);
        Reflect.get(store, '_shardStateByFileName').set(jmFileName, await makeState(jmFileName));
        Reflect.get(store, '_shardStateByFileName').set(jitendexFileName, await makeState(jitendexFileName));
        /** @type {string[][]} */
        const loadedDictionaryNames = [];
        vi.spyOn(store, 'ensureDictionariesLoaded').mockImplementation(async (dictionaryNames) => {
            loadedDictionaryNames.push([...dictionaryNames]);
            for (const dictionaryName of dictionaryNames) {
                Reflect.get(store, '_persistentIndexLoadedDictionaryNames').add(dictionaryName);
                Reflect.get(store, '_persistentRecordChunksByDictionary').set(dictionaryName, []);
            }
        });

        Reflect.get(store, '_loadedDictionaryNames').add('JMdict');
        Reflect.get(store, '_persistentIndexLoadedDictionaryNames').add('JMdict');
        Reflect.get(store, '_persistentRecordChunksByDictionary').set('JMdict', []);
        await store.ensureAllDictionariesLoaded();

        expect(loadedDictionaryNames).toEqual([['JMdict', 'Jitendex']]);
        expect(Reflect.get(store, '_allShardContentsLoaded')).toBe(true);
    });

    test('cold integrity verification reports a missing dictionary while other shards exist', async () => {
        const store = new TermRecordOpfsStore();
        const jitendexFileName = store._getShardSegmentFileName('Jitendex', 'raw', 0);
        Reflect.get(store, '_shardStateByFileName').set(jitendexFileName, asShardState({fileName: jitendexFileName}));

        const summary = await store.verifyIntegrity(['JMdict', 'Jitendex']);

        expect(summary.missingDictionaryNames).toEqual(['JMdict']);
        expect(summary.missingShardCount).toBe(1);
        expect(summary.orphanDictionaryNames).toEqual([]);
    });

    test('cold integrity verification removes orphan shards and sidecars', async () => {
        const store = new TermRecordOpfsStore();
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const fileName = store._getShardSegmentFileName('Deleted dictionary', 'raw', 0);
        const sidecarFileName = `${fileName}.mbti`;
        fileBytesByName.set(fileName, new Uint8Array([1]));
        fileBytesByName.set(sidecarFileName, new Uint8Array([2]));
        const state = store._createShardState(
            fileName,
            await recordsDirectoryHandle.getFileHandle(fileName),
            1,
            'raw',
            0,
            fileName,
        );
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        Reflect.get(store, '_shardStateByFileName').set(fileName, state);
        Reflect.get(store, '_activeAppendShardStateByKey').set(fileName, state);

        const summary = await store.verifyIntegrity([]);

        expect(summary.orphanShardFileNames).toEqual([fileName]);
        expect(summary.removedOrphanShardCount).toBe(1);
        expect(summary.actualShardCount).toBe(0);
        expect(fileBytesByName.has(fileName)).toBe(false);
        expect(fileBytesByName.has(sidecarFileName)).toBe(false);
        expect(Reflect.get(store, '_activeAppendShardStateByKey').has(fileName)).toBe(false);
    });

    test('does not publish a dictionary as loaded when storage reads fail', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Unavailable dictionary';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        const recordsDirectoryHandle = createFakeDirectoryHandle(new Map());
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        Reflect.get(store, '_shardStateByFileName').set(fileName, asShardState({
            fileName,
            fileLength: 1,
            fileHandle: asFileHandle({
                async getFile() {
                    throw new Error('temporary OPFS failure');
                },
            }),
            logicalKey: fileName,
        }));

        await store.ensureDictionariesLoaded([dictionaryName]);

        expect(Reflect.get(store, '_loadedDictionaryNames').has(dictionaryName)).toBe(false);
        expect(store.getDictionaryHealth(dictionaryName).status).toBe('temporarilyUnavailable');
    });

    test('treats file payload read rejection as temporary unavailability', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Payload read failure';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        const state = asShardState({
            fileName,
            fileLength: 1,
            fileHandle: asFileHandle({
                async getFile() {
                    return /** @type {File} */ (/** @type {unknown} */ ({
                        size: 1,
                        async arrayBuffer() {
                            throw new Error('temporary payload read failure');
                        },
                    }));
                },
            }),
            logicalKey: fileName,
        });
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));
        Reflect.get(store, '_shardStateByFileName').set(fileName, state);
        vi.spyOn(store, '_tryRepairPersistentDictionaryIndex').mockResolvedValue(false);

        await expect(store.ensureDictionariesLoaded([dictionaryName])).resolves.toBeUndefined();

        expect(Reflect.get(store, '_loadedDictionaryNames').has(dictionaryName)).toBe(false);
        expect(store.getDictionaryHealth(dictionaryName).status).toBe('temporarilyUnavailable');
    });

    test('keeps invalid shard state registered when corrupt-file cleanup fails', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Invalid cleanup failure';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        const state = asShardState({fileName, logicalKey: fileName, writable: null});
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));
        Reflect.get(store, '_shardStateByFileName').set(fileName, state);
        Reflect.get(store, '_activeAppendShardStateByKey').set(fileName, state);
        vi.spyOn(store, '_removeStorageFileOrTruncate').mockRejectedValue(new Error('injected invalid cleanup failure'));

        await store._discardInvalidShardState(state);

        expect(Reflect.get(store, '_shardStateByFileName').get(fileName)).toBe(state);
        expect(Reflect.get(store, '_activeAppendShardStateByKey').get(fileName)).toBe(state);
        expect(Reflect.get(store, '_invalidShardFileNames')).toContain(fileName);
    });

    test('never materializes a large shard when index repair cannot complete', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Large unavailable dictionary';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));
        Reflect.get(store, '_shardStateByFileName').set(fileName, asShardState({
            fileName,
            fileLength: 33 * 1024 * 1024,
            fileHandle: /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({getFile: vi.fn()})),
            logicalKey: fileName,
        }));
        vi.spyOn(store, '_tryRepairPersistentDictionaryIndex').mockResolvedValue(false);
        const loadShardStateContents = vi.spyOn(store, '_loadShardStateContents');

        await store.ensureDictionariesLoaded([dictionaryName]);

        expect(loadShardStateContents).not.toHaveBeenCalled();
        expect(Reflect.get(store, '_loadedDictionaryNames').has(dictionaryName)).toBe(false);
        expect(store.getDictionaryHealth(dictionaryName)).toEqual({
            status: 'temporarilyUnavailable',
            reason: 'Dictionary lookup data is unavailable',
        });
    });

    test('does not rebuild or materialize after a transient persistent-index read failure', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Transient index failure';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));
        Reflect.get(store, '_shardStateByFileName').set(fileName, asShardState({
            fileName,
            fileLength: 64 * 1024 * 1024,
            fileHandle: /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({getFile: vi.fn()})),
            logicalKey: fileName,
        }));
        vi.spyOn(store, '_tryLoadPersistentDictionaryIndex').mockImplementation(async () => {
            store._recordPersistentIndexFailure(dictionaryName, 'transient', 'Injected OPFS read failure');
            return false;
        });
        const tryRepair = vi.spyOn(store, '_tryRepairPersistentDictionaryIndex');
        const materialize = vi.spyOn(store, '_loadShardStateContents');

        await store.ensureDictionariesLoaded([dictionaryName]);

        expect(tryRepair).not.toHaveBeenCalled();
        expect(materialize).not.toHaveBeenCalled();
        expect(store.getDictionaryHealth(dictionaryName)).toEqual({
            status: 'temporarilyUnavailable',
            reason: 'Injected OPFS read failure',
        });
    });

    test('classifies an unexpected OPFS index-handle failure as transient', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Transient index handle failure';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        const directory = createFakeDirectoryHandle(new Map());
        Reflect.set(directory, 'getFileHandle', vi.fn(async () => {
            const error = new Error('Injected OPFS backend failure');
            error.name = 'UnknownError';
            throw error;
        }));
        Reflect.set(store, '_recordsDirectoryHandle', directory);
        Reflect.get(store, '_shardStateByFileName').set(fileName, asShardState({
            fileName,
            fileLength: 1,
            fileHandle: /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({getFile: vi.fn()})),
            logicalKey: fileName,
        }));

        await expect(store._loadPersistentDictionaryIndex(dictionaryName, 0)).resolves.toBe(false);

        expect(Reflect.get(store, '_persistentIndexFailureByDictionary').get(dictionaryName)).toMatchObject({
            kind: 'transient',
            message: 'Injected OPFS backend failure',
        });
    });

    test.each([1, 2])('keeps %i compact header read failures transient and recovers without repair', async (failureCount) => {
        const dictionary = 'Transient compact header';
        const files = new Map();
        const directory = createFakeDirectoryHandle(files);
        const writer = new TermRecordOpfsStore();
        Reflect.set(writer, '_recordsDirectoryHandle', directory);
        const expressions = Array.from({length: 8}, (_, i) => new TextEncoder().encode(`term-${i}`));
        await writer.beginImportSession();
        await writer.appendBatchFromArtifactChunkResolvedContent({
            dictionary,
            rowCount: expressions.length,
            expressionBytesList: expressions,
            readingBytesList: expressions,
            readingEqualsExpressionList: new Uint8Array(8).fill(1),
            scoreList: new Int32Array(8),
            sequenceList: new Int32Array(8),
        }, new Uint32Array(8), new Uint32Array(8).fill(1), 'raw');
        await writer.endImportSession();
        const index = [...files.entries()].find(([name]) => name.endsWith('.mbti'));
        if (typeof index === 'undefined') { throw new Error('Missing compact record container'); }
        const [indexName, bytes] = index;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        expect(view.getUint32(40 + 36, true)).toBe(2);
        const fieldsStart = 40 + 40 + view.getUint32(40 + 16, true);
        const reader = new TermRecordOpfsStore();
        Reflect.set(reader, '_recordsDirectoryHandle', directory);
        await reader._loadShardFiles(false);
        const readRange = reader._readFileRange.bind(reader);
        let failedReads = 0;
        vi.spyOn(reader, '_readFileRange').mockImplementation(async (file, start, end) => {
            if (file.name === indexName && start <= fieldsStart && end >= fieldsStart + 16 && failedReads < failureCount) {
                ++failedReads;
                throw new DOMException('Injected temporary compact header read failure', 'NotReadableError');
            }
            return await readRange(file, start, end);
        });
        const repair = vi.spyOn(reader, '_tryRepairPersistentDictionaryIndex');
        const materialize = vi.spyOn(reader, '_loadShardStateContents');
        const originalFiles = new Map([...files].map(([name, value]) => [name, new Uint8Array(value)]));
        await reader.ensureDictionariesLoaded([dictionary]);
        expect(failedReads).toBe(failureCount);
        expect(repair).not.toHaveBeenCalled();
        expect(materialize).not.toHaveBeenCalled();
        if (failureCount === 2) {
            expect(reader.getDictionaryHealth(dictionary)).toMatchObject({status: 'temporarilyUnavailable'});
            expect(Reflect.get(reader, '_persistentIndexFailureByDictionary').get(dictionary)).toMatchObject({kind: 'transient'});
            expect(Reflect.get(reader, '_loadedDictionaryNames').has(dictionary)).toBe(false);
            await reader.ensureDictionariesLoaded([dictionary]);
        }
        expect(reader.getDictionaryHealth(dictionary).status).toBe('available');
        expect(reader.findTermIds(dictionary, 'term-0', 'expression')).toEqual([1]);
        expect((await reader.getByIdsAsync([1])).get(1)).toMatchObject({expression: 'term-0', score: 0});
        expect(repair).not.toHaveBeenCalled();
        expect(files).toEqual(originalFiles);
    });

    test('requires reimport when both descriptor and authoritative container disappear', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Missing authoritative shard';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        const directory = createFakeDirectoryHandle(new Map());
        const notFoundError = new Error('Injected missing record shard');
        notFoundError.name = 'NotFoundError';
        const state = asShardState({
            fileName,
            fileLength: 1,
            fileHandle: /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
                getFile: vi.fn().mockRejectedValue(notFoundError),
            })),
            logicalKey: fileName,
        });
        Reflect.set(store, '_recordsDirectoryHandle', directory);
        Reflect.get(store, '_shardStateByFileName').set(fileName, state);

        await expect(store._repairPersistentDictionaryIndex(dictionaryName)).resolves.toBe(false);

        expect(store.getDictionaryHealth(dictionaryName)).toEqual({
            status: 'reimportRequired',
            reason: 'Dictionary record data is damaged',
        });
    });

    test('retries a loaded dictionary after transient unavailability and restores health', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Recovered dictionary';
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));
        Reflect.get(store, '_loadedDictionaryNames').add(dictionaryName);
        Reflect.get(store, '_persistentIndexLoadedDictionaryNames').add(dictionaryName);
        store._setDictionaryHealth(dictionaryName, 'temporarilyUnavailable', 'Injected transient failure');

        await store.ensureDictionariesLoaded([dictionaryName]);

        expect(store.getDictionaryHealth(dictionaryName)).toEqual({status: 'available', reason: null});
        expect(store.isDictionaryAvailable(dictionaryName)).toBe(true);
    });

    test('does not expose a materialized fallback when authoritative repair fails', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Small degraded dictionary';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));
        Reflect.get(store, '_shardStateByFileName').set(fileName, asShardState({
            fileName,
            fileLength: 1024,
            fileHandle: /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({getFile: vi.fn()})),
            logicalKey: fileName,
        }));
        vi.spyOn(store, '_tryLoadPersistentDictionaryIndex').mockResolvedValue(false);
        const tryRepair = vi.spyOn(store, '_tryRepairPersistentDictionaryIndex').mockResolvedValue(false);
        vi.spyOn(store, '_loadShardStateContents').mockResolvedValue(true);

        await store.ensureDictionariesLoaded([dictionaryName]);

        expect(store.getDictionaryHealth(dictionaryName).status).toBe('temporarilyUnavailable');
        expect(store.isDictionaryAvailable(dictionaryName)).toBe(false);
        await store.ensureDictionariesLoaded([dictionaryName]);
        expect(tryRepair).toHaveBeenCalledTimes(2);
    });

    test('treats repair allocation failures as transient without discarding the shard', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Resource constrained dictionary';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        const directory = createFakeDirectoryHandle(new Map([[fileName, new Uint8Array([1])]]));
        const fileHandle = await directory.getFileHandle(fileName);
        Reflect.set(store, '_recordsDirectoryHandle', directory);
        Reflect.get(store, '_shardStateByFileName').set(
            fileName,
            store._createShardState(fileName, fileHandle, 1, 'raw'),
        );
        vi.spyOn(store, '_rebuildLookupIndexForShard').mockRejectedValue(new RangeError('Array buffer allocation failed'));

        await expect(store._repairPersistentDictionaryIndex(dictionaryName)).resolves.toBe(false);

        expect(store.getDictionaryHealth(dictionaryName).status).toBe('temporarilyUnavailable');
        expect(Reflect.get(store, '_shardStateByFileName').has(fileName)).toBe(true);
    });

    test('does not trust a previously damaged dictionary again until reimport replaces it', async () => {
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));
        store.markDictionaryReimportRequired('JMdict', 'Dictionary record data is damaged');
        const tryLoad = vi.spyOn(store, '_tryLoadPersistentDictionaryIndex');
        const tryRepair = vi.spyOn(store, '_tryRepairPersistentDictionaryIndex');

        await store.ensureDictionariesLoaded(['JMdict']);

        expect(tryLoad).not.toHaveBeenCalled();
        expect(tryRepair).not.toHaveBeenCalled();
        expect(store.getDictionaryHealth('JMdict').status).toBe('reimportRequired');
    });

    test('marks dictionaries temporarily unavailable when the records directory is absent', async () => {
        const store = new TermRecordOpfsStore();

        await store.ensureDictionariesLoaded(['JMdict', 'JMdict', '']);

        expect(store.getDictionaryHealth('JMdict')).toEqual({
            status: 'temporarilyUnavailable',
            reason: 'Term-record directory is unavailable',
        });
        expect(store.isDictionaryAvailable('JMdict')).toBe(false);
    });

    test('encodes raw-v4 entry content dict names with a built-in code', () => {
        const store = new TermRecordOpfsStore();
        const {meta, bytes} = store._encodeEntryContentDictNameMeta(RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME);

        expect(meta & 0xff).not.toBe(0xff);
        expect(bytes).toBeNull();
    });

    test('encodes raw-v6 entry content dict names with a built-in code', () => {
        const store = new TermRecordOpfsStore();
        const {meta, bytes} = store._encodeEntryContentDictNameMeta(RAW_TERM_CONTENT_TOKEN_DICT_NAME);

        expect(meta & 0xff).not.toBe(0xff);
        expect(bytes).toBeNull();
    });

    test('rejects non-canonical and unsafe numeric shard filename fields', () => {
        const store = new TermRecordOpfsStore();
        const decode = Reflect.get(store, '_decodeShardInfoFromShardFileName').bind(store);
        const canonical = Reflect.get(store, '_isCanonicalTermRecordStorageFileName').bind(store);

        const safeSegment = store._getShardSegmentFileName('JMdict', 'raw', Number.MAX_SAFE_INTEGER);
        expect(decode(safeSegment)).toMatchObject({dictionaryName: 'JMdict', segmentIndex: Number.MAX_SAFE_INTEGER});
        expect(canonical(safeSegment)).toBe(true);

        for (const fileName of [
            'dict-JMdict^9007199254740992.mbtr',
            'dict-JMdict^999999999999999999999999999999.mbtr',
            'dict-JMdict^01.mbtr',
            'dict-02|ABraw.mbtr',
            'dict-2x|ABraw.mbtr',
            'dict-9007199254740992|ABraw.mbtr',
        ]) {
            expect(canonical(fileName)).toBe(false);
        }
        expect(decode('dict-JMdict^9007199254740992.mbtr')).toBeNull();
        expect(decode('dict-9007199254740992|ABraw.mbtr')).toBeNull();

        for (const segmentIndex of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY]) {
            expect(() => store._getShardSegmentFileName('JMdict', 'raw', segmentIndex))
                .toThrow(/safe integer range/u);
        }
    });

    test('does not rotate a maximum safe shard segment into an imprecise successor', async () => {
        const store = new TermRecordOpfsStore();
        const fileName = store._getShardSegmentFileName('JMdict', 'raw', Number.MAX_SAFE_INTEGER);
        const fileHandle = asFileHandle({
            name: fileName,
            async getFile() {
                return /** @type {File} */ (/** @type {unknown} */ ({
                    name: fileName,
                    size: 1024 * 1024 * 1024,
                }));
            },
        });
        const state = store._createShardState(
            fileName,
            fileHandle,
            1024 * 1024 * 1024,
            'raw',
            Number.MAX_SAFE_INTEGER,
            store._getShardFileName('JMdict', 'raw'),
        );
        if (state.logicalKey === null) { throw new Error('Expected shard logical key'); }
        Reflect.get(store, '_activeAppendShardStateByKey').set(state.logicalKey, state);
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));

        await expect(Reflect.get(store, '_rotateActiveShardSegmentAfterQueuePressure').call(store, state))
            .rejects.toThrow(/safe integer range/u);
        expect(Reflect.get(store, '_activeAppendShardStateByKey').get(state.logicalKey)).toBe(state);
    });

    test('rejects unsafe numeric shard aliases before cold-start state publication', async () => {
        const fileName = 'dict-JMdict^9007199254740992.mbtr';
        const store = new TermRecordOpfsStore();
        Reflect.set(
            store,
            '_recordsDirectoryHandle',
            createFakeDirectoryHandle(new Map([[fileName, new Uint8Array([1])]])),
        );

        await expect(Reflect.get(store, '_loadShardFiles').call(store, false))
            .rejects.toThrow(/Invalid term-record storage file name/u);
        expect(Reflect.get(store, '_shardStateByFileName').size).toBe(0);
        expect(Reflect.get(store, '_activeAppendShardStateByKey').size).toBe(0);
    });

    test('rejects custom content dictionary names which exceed the shard metadata field', () => {
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_textEncoder', {
            encode: vi.fn(() => ({byteLength: 0x01000000})),
        });

        expect(() => store._encodeEntryContentDictNameMeta('oversized-custom-dictionary'))
            .toThrow(/exceeds the shard format limit/);
    });

    test('replaceDictionaryName renames shard files and in-memory records', async () => {
        const store = new TermRecordOpfsStore();
        vi.spyOn(store, '_tryLoadPersistentDictionaryIndex').mockResolvedValue(true);
        const recordsById = Reflect.get(store, '_recordsById');
        const shardStateByFileName = Reflect.get(store, '_shardStateByFileName');
        const activeAppendShardStateByKey = Reflect.get(store, '_activeAppendShardStateByKey');
        const oldFileName = store._getShardSegmentFileName('JMdict staging', 'raw', 0);
        const oldLogicalKey = store._getShardFileName('JMdict staging', 'raw');
        const fileBytesByName = new Map([
            [oldFileName, new Uint8Array([1, 2, 3, 4])],
            [`${oldFileName}.mbti`, new Uint8Array([5, 6, 7, 8])],
        ]);
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const fileHandle = await recordsDirectoryHandle.getFileHandle(oldFileName, {create: false});
        const shardState = store._createShardState(oldFileName, fileHandle, 4, 'raw', 0, oldLogicalKey);

        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        shardStateByFileName.set(oldFileName, shardState);
        activeAppendShardStateByKey.set(oldLogicalKey, shardState);
        recordsById.set(1, {
            id: 1,
            dictionary: 'JMdict staging',
            expression: '暗記',
            reading: 'あんき',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        const renamedCount = await store.replaceDictionaryName('JMdict staging', 'JMdict [2026-02-26]');
        const newFileName = store._getShardSegmentFileName('JMdict [2026-02-26]', 'raw', 0);

        expect(renamedCount).toBe(1);
        expect(recordsById.get(1)?.dictionary).toBe('JMdict [2026-02-26]');
        expect(fileBytesByName.has(oldFileName)).toBe(false);
        expect(fileBytesByName.has(newFileName)).toBe(true);
        expect([...(fileBytesByName.get(newFileName) ?? [])]).toStrictEqual([1, 2, 3, 4]);
        expect(shardStateByFileName.has(oldFileName)).toBe(false);
        expect(shardStateByFileName.has(newFileName)).toBe(true);
    });

    test('replaceDictionaryName can preserve the source shard until an external transaction commits', async () => {
        const store = new TermRecordOpfsStore();
        vi.spyOn(store, '_tryLoadPersistentDictionaryIndex').mockResolvedValue(true);
        const recordsById = Reflect.get(store, '_recordsById');
        const shardStateByFileName = Reflect.get(store, '_shardStateByFileName');
        const oldFileName = store._getShardSegmentFileName('JMdict staging', 'raw', 0);
        const newDictionaryName = 'JMdict [2026-02-26]';
        const newFileName = store._getShardSegmentFileName(newDictionaryName, 'raw', 0);
        const oldLogicalKey = store._getShardFileName('JMdict staging', 'raw');
        const fileBytesByName = new Map([
            [oldFileName, new Uint8Array([1, 2, 3, 4])],
            [`${oldFileName}.mbti`, new Uint8Array([5, 6, 7, 8])],
        ]);
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const fileHandle = await recordsDirectoryHandle.getFileHandle(oldFileName, {create: false});

        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        shardStateByFileName.set(
            oldFileName,
            store._createShardState(oldFileName, fileHandle, 4, 'raw', 0, oldLogicalKey),
        );
        recordsById.set(1, {
            id: 1,
            dictionary: 'JMdict staging',
            expression: '暗記',
            reading: 'あんき',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        await expect(store.replaceDictionaryName('JMdict staging', newDictionaryName, true)).resolves.toBe(1);

        expect(fileBytesByName.has(oldFileName)).toBe(true);
        expect(fileBytesByName.has(newFileName)).toBe(true);
        expect(recordsById.get(1)?.dictionary).toBe(newDictionaryName);

        await store.cleanupShardFilesByDictionaryPredicate((name) => name === 'JMdict staging');
        expect(fileBytesByName.has(oldFileName)).toBe(false);
        expect(fileBytesByName.has(newFileName)).toBe(true);
        expect(recordsById.get(1)?.dictionary).toBe(newDictionaryName);
    });

    test('rollbackPreservedDictionaryRename restores an in-memory rename without OPFS', async () => {
        const store = new TermRecordOpfsStore();
        const storeRecord = /** @type {(record: unknown) => void} */ (Reflect.get(store, '_storeRecord').bind(store));
        storeRecord({
            id: 1,
            dictionary: 'JMdict target',
            expression: '暗記',
            reading: 'あんき',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        await store.rollbackPreservedDictionaryRename('JMdict source', 'JMdict target');

        expect(store.getById(1)?.dictionary).toBe('JMdict source');
        expect(store.getDictionaryIndex('JMdict source').expression.get('暗記')).toEqual([1]);
        expect(store.getDictionaryIndex('JMdict target').expression.size).toBe(0);
    });

    test('rollbackPreservedDictionaryRename reloads source state even when destination cleanup fails', async () => {
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', /** @type {FileSystemDirectoryHandle} */ (/** @type {unknown} */ ({})));
        const cleanupError = new Error('destination cleanup failed');
        const prepareError = new Error('source reload failed');
        const cleanup = vi.spyOn(store, '_cleanupShardFilesByDictionaryPredicate').mockRejectedValue(cleanupError);
        const prepare = vi.spyOn(store, '_prepare').mockRejectedValue(prepareError);

        await expect(store.rollbackPreservedDictionaryRename('JMdict source', 'JMdict target'))
            .rejects.toMatchObject({
                name: 'AggregateError',
                errors: [cleanupError, prepareError],
            });

        expect(cleanup).toHaveBeenCalledOnce();
        expect(cleanup.mock.calls[0][0]('JMdict target')).toBe(true);
        expect(cleanup.mock.calls[0][0]('JMdict source')).toBe(false);
        expect(prepare).toHaveBeenCalledOnce();
    });

    test('replaceDictionaryName aborts without publishing a partial rename when a source shard is unreadable', async () => {
        const store = new TermRecordOpfsStore();
        const recordsById = Reflect.get(store, '_recordsById');
        const shardStateByFileName = Reflect.get(store, '_shardStateByFileName');
        const oldFileName = store._getShardSegmentFileName('JMdict staging', 'raw', 0);
        const newFileName = store._getShardSegmentFileName('JMdict', 'raw', 0);
        const fileBytesByName = new Map([[oldFileName, new Uint8Array([1, 2, 3, 4])]]);
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const fileHandle = await recordsDirectoryHandle.getFileHandle(oldFileName, {create: false});
        const shardState = store._createShardState(oldFileName, fileHandle, 4, 'raw');
        shardState.fileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            async getFile() {
                throw new Error('Injected source read failure');
            },
        }));
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        shardStateByFileName.set(oldFileName, shardState);
        recordsById.set(1, {
            id: 1,
            dictionary: 'JMdict staging',
            expression: '暗記',
            reading: 'あんき',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        await expect(store.replaceDictionaryName('JMdict staging', 'JMdict')).rejects.toThrow(
            /Cannot rename dictionary with unreadable authoritative term records/,
        );
        expect(recordsById.get(1)?.dictionary).toBe('JMdict staging');
        expect(fileBytesByName.has(oldFileName)).toBe(true);
        expect(fileBytesByName.has(newFileName)).toBe(false);
        expect(shardStateByFileName.has(oldFileName)).toBe(true);
    });

    test('replaceDictionaryName removes a copied destination shard when its index write fails', async () => {
        const store = new TermRecordOpfsStore();
        vi.spyOn(store, '_tryLoadPersistentDictionaryIndex').mockResolvedValue(true);
        const recordsById = Reflect.get(store, '_recordsById');
        const shardStateByFileName = Reflect.get(store, '_shardStateByFileName');
        const oldFileName = store._getShardSegmentFileName('JMdict staging', 'raw', 0);
        const oldLogicalKey = store._getShardFileName('JMdict staging', 'raw');
        const newFileName = store._getShardSegmentFileName('JMdict', 'raw', 0);
        const oldIndexFileName = `${oldFileName}.mbti`;
        const newIndexFileName = `${newFileName}.mbti`;
        const sourceBytes = new Uint8Array([1, 2, 3, 4]);
        const sourceIndexBytes = new Uint8Array([5, 6, 7, 8]);
        const fileBytesByName = new Map([
            [oldFileName, sourceBytes],
            [oldIndexFileName, sourceIndexBytes],
        ]);
        const writeFailure = new Error('Injected destination index write failure');
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            removeEntryFailures: new Map([[newIndexFileName, 1]]),
            beforeWrite(name) {
                if (name === newIndexFileName) { throw writeFailure; }
            },
        });
        const fileHandle = await recordsDirectoryHandle.getFileHandle(oldFileName, {create: false});

        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        shardStateByFileName.set(
            oldFileName,
            store._createShardState(oldFileName, fileHandle, sourceBytes.byteLength, 'raw', 0, oldLogicalKey),
        );
        recordsById.set(1, {
            id: 1,
            dictionary: 'JMdict staging',
            expression: '暗記',
            reading: 'あんき',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        await expect(store.replaceDictionaryName('JMdict staging', 'JMdict', true)).rejects.toBe(writeFailure);

        expect([...fileBytesByName.get(oldFileName) ?? []]).toStrictEqual([...sourceBytes]);
        expect([...fileBytesByName.get(oldIndexFileName) ?? []]).toStrictEqual([...sourceIndexBytes]);
        expect(fileBytesByName.has(newFileName)).toBe(false);
        // The injected unlink failure falls back to truncation. A zero-byte
        // index cannot recover the removed destination descriptor on startup.
        expect(fileBytesByName.get(newIndexFileName)?.byteLength ?? 0).toBe(0);
        expect(recordsById.get(1)?.dictionary).toBe('JMdict staging');
        expect(shardStateByFileName.has(oldFileName)).toBe(true);
        expect(shardStateByFileName.has(newFileName)).toBe(false);
    });


    test('replaceDictionaryName rolls back when the source lookup index cannot be removed', async () => {
        const store = new TermRecordOpfsStore();
        vi.spyOn(store, '_tryLoadPersistentDictionaryIndex').mockResolvedValue(true);
        const recordsById = Reflect.get(store, '_recordsById');
        const shardStateByFileName = Reflect.get(store, '_shardStateByFileName');
        const oldFileName = store._getShardSegmentFileName('JMdict staging', 'raw', 0);
        const oldLogicalKey = store._getShardFileName('JMdict staging', 'raw');
        const newFileName = store._getShardSegmentFileName('JMdict', 'raw', 0);
        const oldIndexFileName = `${oldFileName}.mbti`;
        const newIndexFileName = `${newFileName}.mbti`;
        const sourceBytes = new Uint8Array([1, 2, 3, 4]);
        const sourceIndexBytes = new Uint8Array([5, 6, 7, 8]);
        const fileBytesByName = new Map([
            [oldFileName, sourceBytes],
            [oldIndexFileName, sourceIndexBytes],
        ]);
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            removeEntryFailures: new Map([[oldIndexFileName, 1]]),
        });
        const fileHandle = await recordsDirectoryHandle.getFileHandle(oldFileName, {create: false});

        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        shardStateByFileName.set(
            oldFileName,
            store._createShardState(oldFileName, fileHandle, sourceBytes.byteLength, 'raw', 0, oldLogicalKey),
        );
        recordsById.set(1, {
            id: 1,
            dictionary: 'JMdict staging',
            expression: '暗記',
            reading: 'あんき',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        await expect(store.replaceDictionaryName('JMdict staging', 'JMdict')).rejects.toThrow(
            `Injected removeEntry failure for ${oldIndexFileName}`,
        );

        expect([...fileBytesByName.get(oldFileName) ?? []]).toStrictEqual([...sourceBytes]);
        expect([...fileBytesByName.get(oldIndexFileName) ?? []]).toStrictEqual([...sourceIndexBytes]);
        expect(fileBytesByName.has(newFileName)).toBe(false);
        expect(fileBytesByName.has(newIndexFileName)).toBe(false);
        expect(recordsById.get(1)?.dictionary).toBe('JMdict staging');
        expect(shardStateByFileName.has(oldFileName)).toBe(true);
        expect(shardStateByFileName.has(newFileName)).toBe(false);
    });


    test('cleanupShardFilesByDictionaryPredicate removes an index-only orphan', async () => {
        const store = new TermRecordOpfsStore();
        const descriptorFileName = store._getShardSegmentFileName('Transient dictionary', 'raw', 0);
        const indexFileName = `${descriptorFileName}.mbti`;
        const fileBytesByName = new Map([[indexFileName, new Uint8Array([1, 2, 3, 4])]]);
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(fileBytesByName));

        const removed = await store.cleanupShardFilesByDictionaryPredicate((name) => name === 'Transient dictionary');

        expect(removed).toEqual([descriptorFileName]);
        expect(fileBytesByName.has(descriptorFileName)).toBe(false);
        expect(fileBytesByName.has(indexFileName)).toBe(false);
    });

    test.each(['descriptor', 'sidecar', 'both'])('committed deletion cannot reload or append orphan records after %s cleanup fails', async (failedFile) => {
        const target = ' physical-target ';
        const sibling = ' physical-sibling ';
        const title = ' Deleted dictionary ';
        const fileBytesByName = new Map();
        /** @type {Map<string, number>} */
        const removeEntryFailures = new Map();
        /** @type {Map<string, number>} */
        const truncateFailures = new Map();
        const directory = createFakeDirectoryHandle(fileBytesByName, {removeEntryFailures, truncateFailures});
        const writer = new TermRecordOpfsStore();
        Reflect.set(writer, '_recordsDirectoryHandle', directory);
        const textEncoder = new TextEncoder();
        /**
         * @param {TermRecordOpfsStore} store
         * @param {string} dictionary
         * @param {string} [expression]
         * @returns {Promise<unknown>}
         */
        const append = async (store, dictionary, expression = 'word') => await store.appendBatchFromArtifactChunkResolvedContent({
            dictionary,
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode(expression)],
            readingBytesList: [textEncoder.encode('reading')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [0], 'raw');
        await writer.beginImportSession();
        await append(writer, target);
        await append(writer, sibling);
        await writer.endImportSession();

        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', directory);
        await store._loadShardFiles(false);
        Reflect.set(store, '_nextIdMayNeedShardScan', true);
        const database = new DictionaryDatabase();
        Reflect.set(database, '_db', {exec: vi.fn(), selectValue: () => 1, selectObjects: () => []});
        Reflect.set(database, '_termRecordStore', store);
        store.setDictionaryHealthChangeHandler(database._onTermRecordDictionaryHealthChanged.bind(database));
        database._registerTermRecordStorageName(title, target);
        database._registerTermRecordStorageName('Sibling', sibling);
        vi.spyOn(database, '_pruneOrphanTermEntryContent').mockImplementation(() => {});
        expect(await database.findTermsBulk(['word'], new Set([title]), 'exact')).toHaveLength(1);
        expect(await database.findTermsBulk(['word'], new Set(['Sibling']), 'exact')).toHaveLength(1);
        expect(store.hasPersistentTermLookupIndex(target)).toBe(true);
        const descriptor = store._getShardSegmentFileName(target, 'raw', 0);
        const failedFileName = failedFile === 'descriptor' ? descriptor : `${descriptor}.mbti`;
        removeEntryFailures.set(failedFileName, Infinity);
        truncateFailures.set(failedFileName, Infinity);
        if (failedFile === 'both') {
            removeEntryFailures.set(descriptor, Infinity);
            truncateFailures.set(descriptor, Infinity);
        }
        const orphanBytes = new Uint8Array(fileBytesByName.get(failedFileName));

        await expect(database.deleteDictionary(title, 1000, () => {})).resolves.toBeUndefined();
        expect(fileBytesByName.get(failedFileName)).toEqual(orphanBytes);
        // Query the exact physical name too: unregistering the logical alias must
        // not merely hide an otherwise still queryable orphan.
        database._clearDirectTermIndexCaches();
        expect(await database.findTermsBulk(['word'], new Set([target]), 'exact')).toEqual([]);
        expect(store.getDictionaryHealth(target)).toEqual({status: 'available', reason: null});
        await expect(store._tryRepairPersistentDictionaryIndex(target)).resolves.toBe(false);
        expect(store.getDictionaryHealth(target)).toEqual({status: 'available', reason: null});
        expect(store.findTermIds(target, 'word', 'expression')).toEqual([]);
        expect(store.getShardFileNames()).not.toContain(descriptor);
        expect(await database.findTermsBulk(['word'], new Set(['Sibling']), 'exact')).toMatchObject([{dictionary: 'Sibling', term: 'word'}]);
        await expect(append(store, target)).rejects.toThrow(/cleanup|retired/u);
        expect(fileBytesByName.get(failedFileName)).toEqual(orphanBytes);
        await store._loadShardFiles(false);
        await store.ensureDictionariesLoaded([target, sibling]);
        expect(store.findTermIds(target, 'word', 'expression')).toEqual([]);
        expect(store.findTermIds(sibling, 'word', 'expression')).toHaveLength(1);
        removeEntryFailures.clear();
        truncateFailures.clear();
        await store.deleteByDictionary(target);
        expect(fileBytesByName.has(descriptor)).toBe(false);
        expect(fileBytesByName.has(`${descriptor}.mbti`)).toBe(false);
        await store.beginImportSession();
        await append(store, target, 'replacement');
        await store.endImportSession();
        await store.ensureDictionariesLoaded([target, sibling]);
        expect(store.findTermIds(target, 'word', 'expression')).toEqual([]);
        expect(store.findTermIds(target, 'replacement', 'expression')).toHaveLength(1);
        expect(store.findTermIds(sibling, 'word', 'expression')).toHaveLength(1);
    });

    test('deleteByDictionary removes an index-only orphan without masking real descriptor failures', async () => {
        const store = new TermRecordOpfsStore();
        const descriptorFileName = store._getShardSegmentFileName('Deleted dictionary', 'raw', 0);
        const indexFileName = `${descriptorFileName}.mbti`;
        const fileBytesByName = new Map([[indexFileName, new Uint8Array([9, 8, 7, 6])]]);
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(fileBytesByName));

        await expect(store.deleteByDictionary('Deleted dictionary')).resolves.toBe(0);

        expect(fileBytesByName.has(descriptorFileName)).toBe(false);
        expect(fileBytesByName.has(indexFileName)).toBe(false);
    });

    test('dictionary index construction uses maintained record ids without duplicate stale ids', () => {
        const store = new TermRecordOpfsStore();
        const storeRecord = /** @type {(record: unknown) => void} */ (Reflect.get(store, '_storeRecord').bind(store));
        const deleteRecord = /** @type {(id: number) => boolean} */ (Reflect.get(store, '_deleteRecord').bind(store));

        storeRecord({
            id: 1,
            dictionary: 'JMdict',
            expression: '日本',
            reading: 'にほん',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: 100,
        });
        expect(deleteRecord(1)).toBe(true);
        storeRecord({
            id: 1,
            dictionary: 'JMdict',
            expression: '日本',
            reading: 'にほん',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 4,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: 100,
        });

        const index = store.getDictionaryIndex('JMdict');

        expect(index.expression.get('日本')).toEqual([1]);
        expect(index.reading.get('にほん')).toEqual([1]);
        expect(index.sequence.get(100)).toEqual([1]);
    });

    test('reports repeated records as already indexed', () => {
        const store = new TermRecordOpfsStore();
        const storeRecord = /** @type {(record: unknown) => boolean} */ (Reflect.get(store, '_storeRecord').bind(store));
        const record = {
            id: 1,
            dictionary: 'JMdict',
            expression: '日本',
            reading: 'にほん',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: 100,
        };

        expect(storeRecord(record)).toBe(true);
        expect(storeRecord({...record})).toBe(false);
    });

    test('dictionary id side index follows overwritten records across dictionaries', () => {
        const store = new TermRecordOpfsStore();
        const storeRecord = /** @type {(record: unknown) => void} */ (Reflect.get(store, '_storeRecord').bind(store));

        storeRecord({
            id: 7,
            dictionary: 'Old',
            expression: '古い',
            reading: 'ふるい',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });
        storeRecord({
            id: 7,
            dictionary: 'New',
            expression: '新しい',
            reading: 'あたらしい',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 4,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        expect(store.getDictionaryIndex('Old').expression.get('古い')).toBeUndefined();
        expect(store.getDictionaryIndex('New').expression.get('新しい')).toEqual([7]);
    });

    test('stale record ids are compacted only for affected dictionaries', () => {
        const store = new TermRecordOpfsStore();
        const storeRecord = /** @type {(record: unknown) => void} */ (Reflect.get(store, '_storeRecord').bind(store));
        const deleteRecord = /** @type {(id: number) => boolean} */ (Reflect.get(store, '_deleteRecord').bind(store));
        const staleDictionaryNames = /** @type {Set<string>} */ (Reflect.get(store, '_recordIdStaleDictionaryNames'));
        const idsByDictionary = /** @type {Map<string, number[]>} */ (Reflect.get(store, '_recordIdsByDictionary'));

        storeRecord({
            id: 1,
            dictionary: 'JMdict',
            expression: '日本',
            reading: 'にほん',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });
        storeRecord({
            id: 2,
            dictionary: 'Jitendex',
            expression: '猫',
            reading: 'ねこ',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 4,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });
        expect(deleteRecord(1)).toBe(true);
        storeRecord({
            id: 3,
            dictionary: 'JMdict',
            expression: '学校',
            reading: 'がっこう',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 8,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        expect(staleDictionaryNames.has('JMdict')).toBe(true);
        expect(staleDictionaryNames.has('Jitendex')).toBe(false);
        expect(store.getDictionaryIndex('Jitendex').expression.get('猫')).toEqual([2]);
        expect(staleDictionaryNames.has('JMdict')).toBe(true);

        expect(store.getDictionaryIndex('JMdict').expression.get('学校')).toEqual([3]);
        expect(staleDictionaryNames.has('JMdict')).toBe(false);
        expect(idsByDictionary.get('JMdict')).toEqual([3]);
    });

    test('dictionary indexes skip duplicate reading keys when reading equals expression', () => {
        const store = new TermRecordOpfsStore();
        const storeRecord = /** @type {(record: unknown) => void} */ (Reflect.get(store, '_storeRecord').bind(store));
        storeRecord({
            id: 1,
            dictionary: 'JMdict',
            expression: 'ヽ',
            reading: 'ヽ',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });
        storeRecord({
            id: 2,
            dictionary: 'JMdict',
            expression: '日本',
            reading: 'にほん',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 4,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        const index = store.getDictionaryIndex('JMdict');
        expect(index.expression.get('ヽ')).toEqual([1]);
        expect(index.reading.get('ヽ')).toBeUndefined();
        expect(index.expression.get('日本')).toEqual([2]);
        expect(index.reading.get('にほん')).toEqual([2]);

        store.ensureDictionaryReverseIndex('JMdict', index);
        expect(index.expressionReverse.get('ヽ')).toEqual([1]);
        expect(index.readingReverse.get('ヽ')).toBeUndefined();
        expect(index.expressionReverse.get('本日')).toEqual([2]);
        expect(index.readingReverse.get('んほに')).toEqual([2]);
    });

    test('rejects a batch that would cross the persisted uint32 record-id ceiling before mutation', async () => {
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_nextId', 0xfffffffe);
        const createRecord = (/** @type {string} */ expression) => ({
            dictionary: 'ID ceiling',
            expression,
            reading: expression,
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        await expect(store.appendBatch([createRecord('last'), createRecord('overflow')]))
            .rejects.toThrow(/ID space is exhausted/u);

        expect(Reflect.get(store, '_nextId')).toBe(0xfffffffe);
        expect(store.size).toBe(0);
        expect(Reflect.get(store, '_loadedDictionaryNames').has('ID ceiling')).toBe(false);
        expect(Reflect.get(store, '_recordsById').size).toBe(0);
    });

    test('allows the final array-indexable ID but rejects any following reservation', async () => {
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_nextId', 0xfffffffe);

        await expect(Reflect.get(store, '_ensureNextIdReadyForAppend').call(store, 1))
            .resolves.toBeUndefined();
        Reflect.set(store, '_nextId', 0xffffffff);
        await expect(Reflect.get(store, '_ensureNextIdReadyForAppend').call(store, 1))
            .rejects.toThrow(/ID space is exhausted/u);
    });

    test('cold max-id scan fails the pending append when persisted IDs already exhaust uint32', async () => {
        const store = new TermRecordOpfsStore();
        const fileName = store._getShardSegmentFileName('Full dictionary', 'raw', 0);
        const indexFileName = `${fileName}.mbti`;
        const indexHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            async getFile() {
                return {
                    size: 1,
                    async arrayBuffer() { return new ArrayBuffer(1); },
                };
            },
        }));
        const directory = /** @type {FileSystemDirectoryHandle} */ (/** @type {unknown} */ ({
            async getFileHandle(/** @type {string} */ name) {
                if (name !== indexFileName) {
                    throw new Error(`Unexpected file ${name}`);
                }
                return indexHandle;
            },
        }));
        const descriptorBytes = new Uint8Array(24);
        descriptorBytes.set(new TextEncoder().encode('MBTRD16X'));
        descriptorBytes.fill(0x5a, 8);
        const descriptorHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            async getFile() {
                return new Blob([descriptorBytes]);
            },
        }));
        Reflect.set(store, '_recordsDirectoryHandle', directory);
        Reflect.get(store, '_shardStateByFileName').set(
            fileName,
            store._createShardState(fileName, descriptorHandle, descriptorBytes.byteLength, 'raw'),
        );
        Reflect.set(store, '_nextIdMayNeedShardScan', true);
        vi.spyOn(store, '_scanPersistentIndexMaxRecordIdFile').mockResolvedValue(0xffffffff);

        await expect(Reflect.get(store, '_ensureNextIdReadyForAppend').call(store, 1))
            .rejects.toThrow(/ID space is exhausted/u);

        expect(Reflect.get(store, '_nextId')).toBe(0x100000000);
        expect(Reflect.get(store, '_nextIdMayNeedShardScan')).toBe(false);
        expect(store.size).toBe(0);
    });

    test('lazy shard metadata scan prevents cold append id collisions', async () => {
        const sourceStore = new TermRecordOpfsStore();
        const sourceFileBytesByName = new Map();
        Reflect.set(sourceStore, '_recordsDirectoryHandle', createFakeDirectoryHandle(sourceFileBytesByName));
        Reflect.set(sourceStore, '_nextId', 42);
        await sourceStore.appendBatch([{
            dictionary: 'JMdict',
            expression: '日本',
            reading: 'にほん',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        }]);
        await sourceStore._closeAllWritables();
        const sourceFileName = sourceStore._getShardSegmentFileName('JMdict', 'raw', 0);
        const shardBytes = sourceFileBytesByName.get(sourceFileName);
        const indexBytes = sourceFileBytesByName.get(`${sourceFileName}.mbti`);
        expect(shardBytes).toBeInstanceOf(Uint8Array);
        expect(indexBytes).toBeInstanceOf(Uint8Array);
        const fileBytesByName = new Map([
            [sourceFileName, /** @type {Uint8Array} */ (shardBytes)],
            [`${sourceFileName}.mbti`, /** @type {Uint8Array} */ (indexBytes)],
        ]);
        const store = new TermRecordOpfsStore();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await Reflect.get(store, '_loadShardFiles').call(store, false);
        Reflect.set(store, '_nextIdMayNeedShardScan', true);

        await store.appendBatch([{
            dictionary: 'Jitendex',
            expression: '猫',
            reading: 'ねこ',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 4,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        }]);

        expect(store.getById(42)).toBeUndefined();
        expect(store.getById(43)?.dictionary).toBe('Jitendex');
        expect(store.getDictionaryIndex('Jitendex').expression.get('猫')).toEqual([43]);
    });

    test('rejects appending to a finalized authoritative container', async () => {
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));
        const createRecord = (/** @type {string} */ expression, /** @type {string} */ reading) => ({
            dictionary: 'JMdict',
            expression,
            reading,
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });
        await store.appendBatch([createRecord('日本', 'にほん')]);

        await expect(store.appendBatch([createRecord('日本語', 'にほんご')])).rejects.toThrow(
            'Cannot append to finalized authoritative term records',
        );
        expect(store.size).toBe(1);
        expect(store.getDictionaryIndex('JMdict').expression.get('日本')).toHaveLength(1);
        expect(store.getDictionaryIndex('JMdict').expression.get('日本語')).toBeUndefined();
    });

    test('cold max-id file scan uses bounded ranges instead of materializing the index', async () => {
        const sourceStore = new TermRecordOpfsStore();
        const sourceFileBytesByName = new Map();
        Reflect.set(sourceStore, '_recordsDirectoryHandle', createFakeDirectoryHandle(sourceFileBytesByName));
        Reflect.set(sourceStore, '_nextId', 42);
        await sourceStore.appendBatch([{
            dictionary: 'JMdict',
            expression: '日本',
            reading: 'にほん',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        }]);
        await sourceStore._closeAllWritables();
        const sourceFileName = sourceStore._getShardSegmentFileName('JMdict', 'raw', 0);
        const descriptorBytes = sourceFileBytesByName.get(sourceFileName);
        const indexBytes = sourceFileBytesByName.get(`${sourceFileName}.mbti`);
        expect(descriptorBytes).toBeInstanceOf(Uint8Array);
        expect(indexBytes).toBeInstanceOf(Uint8Array);

        /** @type {Array<[number, number]>} */
        const ranges = [];
        const fullRead = vi.fn(async () => {
            throw new Error('full index materialization is forbidden');
        });
        const file = /** @type {File} */ (/** @type {unknown} */ ({
            size: /** @type {Uint8Array} */ (indexBytes).byteLength,
            arrayBuffer: fullRead,
            /**
             * @param {number} start
             * @param {number} end
             * @returns {Blob}
             */
            slice(start, end) {
                ranges.push([start, end]);
                const bytes = /** @type {Uint8Array} */ (indexBytes).subarray(start, end);
                return new Blob([bytes]);
            },
        }));
        const store = new TermRecordOpfsStore();
        const maxId = await Reflect.get(store, '_scanPersistentIndexMaxRecordIdFile').call(
            store,
            file,
            /** @type {Uint8Array} */ (descriptorBytes).byteLength,
            /** @type {Uint8Array} */ (descriptorBytes).subarray(8, 24),
        );

        expect(maxId).toBe(42);
        expect(fullRead).not.toHaveBeenCalled();
        expect(ranges.length).toBeGreaterThanOrEqual(2);
        expect(Math.max(...ranges.map(([start, end]) => end - start))).toBe(40);
        expect(ranges.reduce((total, [start, end]) => total + end - start, 0))
            .toBeLessThan(/** @type {Uint8Array} */ (indexBytes).byteLength);
    });

    test('cold max-id file scan rejects implausible size after the fixed header', async () => {
        const header = new Uint8Array(40);
        header.set(new TextEncoder().encode('MBTIDX11'));
        const view = new DataView(header.buffer);
        view.setBigUint64(8, 1n, true);
        view.setUint32(16, 1, true);
        view.setUint32(20, 1, true);
        const fullRead = vi.fn(async () => {
            throw new Error('full index materialization is forbidden');
        });
        /** @type {Array<[number, number]>} */
        const ranges = [];
        const file = /** @type {File} */ (/** @type {unknown} */ ({
            size: 512 * 1024 * 1024,
            arrayBuffer: fullRead,
            /**
             * @param {number} start
             * @param {number} end
             * @returns {Blob}
             */
            slice(start, end) {
                ranges.push([start, end]);
                const bytes = header.subarray(start, Math.min(end, header.byteLength));
                return new Blob([bytes]);
            },
        }));
        const store = new TermRecordOpfsStore();

        await expect(Reflect.get(store, '_scanPersistentIndexMaxRecordIdFile').call(
            store,
            file,
            1,
            new Uint8Array(16),
        )).resolves.toBeNull();
        expect(fullRead).not.toHaveBeenCalled();
        expect(ranges).toEqual([[0, 40]]);
    });

    test('cold ID reservation rejects a stale lookup-index generation without consuming an ID', async () => {
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatch([{
            dictionary: 'JMdict',
            expression: '世代',
            reading: 'せだい',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        }]);
        await writerStore._closeAllWritables();

        const indexFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        if (typeof indexFileName !== 'string') { throw new Error('Expected lookup sidecar'); }
        const staleIndex = new Uint8Array(fileBytesByName.get(indexFileName) ?? []);
        staleIndex[24] ^= 0xff;
        fileBytesByName.set(indexFileName, staleIndex);

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        const shardFileCount = await readerStore._loadShardFiles(false);
        expect(shardFileCount).toBeGreaterThan(0);
        Reflect.set(readerStore, '_nextIdMayNeedShardScan', true);
        const nextIdBefore = Reflect.get(readerStore, '_nextId');

        await expect(Reflect.get(readerStore, '_ensureNextIdReadyForAppend').call(readerStore, 1))
            .rejects.toThrow(/invalid container/u);
        expect(Reflect.get(readerStore, '_nextId')).toBe(nextIdBefore);
        expect(Reflect.get(readerStore, '_nextIdMayNeedShardScan')).toBe(true);
    });

    test('persistent-container max-id scan reads chunk metadata without materializing records', async () => {
        const sourceStore = new TermRecordOpfsStore();
        const sourceFileBytesByName = new Map();
        Reflect.set(sourceStore, '_recordsDirectoryHandle', createFakeDirectoryHandle(sourceFileBytesByName));
        Reflect.set(sourceStore, '_nextId', 42);
        await sourceStore.appendBatch([{
            dictionary: 'JMdict',
            expression: '日本',
            reading: 'にほん',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        }]);
        await sourceStore._closeAllWritables();
        const indexBytes = sourceFileBytesByName.get(`${sourceStore._getShardSegmentFileName('JMdict', 'raw', 0)}.mbti`);
        expect(indexBytes).toBeInstanceOf(Uint8Array);
        expect(sourceStore._scanPersistentIndexMaxRecordId(/** @type {Uint8Array} */ (indexBytes))).toBe(42);
    });

    test('replaceDictionaryName restores original shard files and records when source removal fails', async () => {
        const store = new TermRecordOpfsStore();
        vi.spyOn(store, '_tryLoadPersistentDictionaryIndex').mockResolvedValue(true);
        const recordsById = Reflect.get(store, '_recordsById');
        const shardStateByFileName = Reflect.get(store, '_shardStateByFileName');
        const activeAppendShardStateByKey = Reflect.get(store, '_activeAppendShardStateByKey');
        const oldFileName = store._getShardSegmentFileName('JMdict staging', 'raw', 0);
        const oldLogicalKey = store._getShardFileName('JMdict staging', 'raw');
        const fileBytesByName = new Map([
            [oldFileName, new Uint8Array([9, 8, 7, 6])],
            [`${oldFileName}.mbti`, new Uint8Array([5, 6, 7, 8])],
        ]);
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            removeEntryFailures: new Map([[oldFileName, 1]]),
        });
        const fileHandle = await recordsDirectoryHandle.getFileHandle(oldFileName, {create: false});
        const shardState = store._createShardState(oldFileName, fileHandle, 4, 'raw', 0, oldLogicalKey);

        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        shardStateByFileName.set(oldFileName, shardState);
        activeAppendShardStateByKey.set(oldLogicalKey, shardState);
        recordsById.set(1, {
            id: 1,
            dictionary: 'JMdict staging',
            expression: '暗記',
            reading: 'あんき',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        await expect(store.replaceDictionaryName('JMdict staging', 'JMdict [2026-02-26]')).rejects.toThrow(/Injected removeEntry failure/);

        const newFileName = store._getShardSegmentFileName('JMdict [2026-02-26]', 'raw', 0);
        expect(recordsById.get(1)?.dictionary).toBe('JMdict staging');
        expect(fileBytesByName.has(oldFileName)).toBe(true);
        expect(fileBytesByName.has(newFileName)).toBe(false);
        expect([...(fileBytesByName.get(oldFileName) ?? [])]).toStrictEqual([9, 8, 7, 6]);
        expect(shardStateByFileName.has(oldFileName)).toBe(true);
        expect(shardStateByFileName.has(newFileName)).toBe(false);
    });

    test('replaceDictionaryName preserves existing target shard files when live target records already exist', async () => {
        const store = new TermRecordOpfsStore();
        vi.spyOn(store, '_tryLoadPersistentDictionaryIndex').mockResolvedValue(true);
        const recordsById = Reflect.get(store, '_recordsById');
        const shardStateByFileName = Reflect.get(store, '_shardStateByFileName');
        const activeAppendShardStateByKey = Reflect.get(store, '_activeAppendShardStateByKey');
        const indexByDictionary = Reflect.get(store, '_indexByDictionary');
        const oldFileName = store._getShardSegmentFileName('JMdict staging', 'raw', 0);
        const oldLogicalKey = store._getShardFileName('JMdict staging', 'raw');
        const newFileName = store._getShardSegmentFileName('JMdict [2026-02-26]', 'raw', 0);
        const newLogicalKey = store._getShardFileName('JMdict [2026-02-26]', 'raw');
        const fileBytesByName = new Map([
            [oldFileName, new Uint8Array([1, 2, 3, 4])],
            [`${oldFileName}.mbti`, new Uint8Array([9, 10, 11, 12])],
            [newFileName, new Uint8Array([5, 6, 7, 8])],
            [`${newFileName}.mbti`, new Uint8Array([13, 14, 15, 16])],
        ]);
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const oldFileHandle = await recordsDirectoryHandle.getFileHandle(oldFileName, {create: false});
        const newFileHandle = await recordsDirectoryHandle.getFileHandle(newFileName, {create: false});
        const oldShardState = store._createShardState(oldFileName, oldFileHandle, 4, 'raw', 0, oldLogicalKey);
        const newShardState = store._createShardState(newFileName, newFileHandle, 4, 'raw', 0, newLogicalKey);

        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        shardStateByFileName.set(oldFileName, oldShardState);
        shardStateByFileName.set(newFileName, newShardState);
        activeAppendShardStateByKey.set(oldLogicalKey, oldShardState);
        activeAppendShardStateByKey.set(newLogicalKey, newShardState);
        indexByDictionary.set('JMdict [2026-02-26]', {
            expression: new Map([['既存', [2]]]),
            reading: new Map(),
            expressionReverse: new Map(),
            readingReverse: new Map(),
            sequence: new Map(),
        });
        recordsById.set(1, {
            id: 1,
            dictionary: 'JMdict staging',
            expression: '暗記',
            reading: 'あんき',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });
        recordsById.set(2, {
            id: 2,
            dictionary: 'JMdict [2026-02-26]',
            expression: '既存',
            reading: 'きそん',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 4,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        await expect(store.replaceDictionaryName('JMdict staging', 'JMdict [2026-02-26]')).rejects.toThrow(/Target shard file already exists/);

        expect(recordsById.get(1)?.dictionary).toBe('JMdict staging');
        expect([...(fileBytesByName.get(oldFileName) ?? [])]).toStrictEqual([1, 2, 3, 4]);
        expect([...(fileBytesByName.get(newFileName) ?? [])]).toStrictEqual([5, 6, 7, 8]);
        expect(shardStateByFileName.has(oldFileName)).toBe(true);
        expect(shardStateByFileName.has(newFileName)).toBe(true);
    });

    test('replaceDictionaryName removes stale colliding target shard files when no live target records exist', async () => {
        const store = new TermRecordOpfsStore();
        vi.spyOn(store, '_tryLoadPersistentDictionaryIndex').mockResolvedValue(true);
        const recordsById = Reflect.get(store, '_recordsById');
        const shardStateByFileName = Reflect.get(store, '_shardStateByFileName');
        const activeAppendShardStateByKey = Reflect.get(store, '_activeAppendShardStateByKey');
        const oldFileName = store._getShardSegmentFileName('JMdict staging', 'raw', 0);
        const oldLogicalKey = store._getShardFileName('JMdict staging', 'raw');
        const newFileName = store._getShardSegmentFileName('JMdict [2026-02-26]', 'raw', 0);
        const newLogicalKey = store._getShardFileName('JMdict [2026-02-26]', 'raw');
        const fileBytesByName = new Map([
            [oldFileName, new Uint8Array([1, 2, 3, 4])],
            [`${oldFileName}.mbti`, new Uint8Array([5, 6, 7, 8])],
            [newFileName, new Uint8Array([9, 9, 9, 9])],
            [`${newFileName}.mbti`, new Uint8Array([8, 8, 8, 8])],
        ]);
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const oldFileHandle = await recordsDirectoryHandle.getFileHandle(oldFileName, {create: false});
        const staleTargetHandle = await recordsDirectoryHandle.getFileHandle(newFileName, {create: false});
        const oldShardState = store._createShardState(oldFileName, oldFileHandle, 4, 'raw', 0, oldLogicalKey);
        const staleTargetState = store._createShardState(newFileName, staleTargetHandle, 4, 'raw', 0, newLogicalKey);

        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        shardStateByFileName.set(oldFileName, oldShardState);
        shardStateByFileName.set(newFileName, staleTargetState);
        activeAppendShardStateByKey.set(oldLogicalKey, oldShardState);
        activeAppendShardStateByKey.set(newLogicalKey, staleTargetState);
        recordsById.set(1, {
            id: 1,
            dictionary: 'JMdict staging',
            expression: '暗記',
            reading: 'あんき',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        const renamedCount = await store.replaceDictionaryName('JMdict staging', 'JMdict [2026-02-26]');

        expect(renamedCount).toBe(1);
        expect(recordsById.get(1)?.dictionary).toBe('JMdict [2026-02-26]');
        expect([...(fileBytesByName.get(newFileName) ?? [])]).toStrictEqual([1, 2, 3, 4]);
        expect(fileBytesByName.has(oldFileName)).toBe(false);
    });

    test('replaceDictionaryName does not publish after a transient target snapshot failure', async () => {
        const store = new TermRecordOpfsStore();
        vi.spyOn(store, '_tryLoadPersistentDictionaryIndex').mockResolvedValue(true);
        const recordsById = Reflect.get(store, '_recordsById');
        const shardStateByFileName = Reflect.get(store, '_shardStateByFileName');
        const activeAppendShardStateByKey = Reflect.get(store, '_activeAppendShardStateByKey');
        const oldFileName = store._getShardSegmentFileName('JMdict staging', 'raw', 0);
        const oldLogicalKey = store._getShardFileName('JMdict staging', 'raw');
        const newFileName = store._getShardSegmentFileName('JMdict [2026-02-26]', 'raw', 0);
        const oldBytes = new Uint8Array([1, 2, 3, 4]);
        const fileBytesByName = new Map([
            [oldFileName, oldBytes],
            [`${oldFileName}.mbti`, new Uint8Array([5, 6, 7, 8])],
        ]);
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            getFileFailures: new Map([[newFileName, 1]]),
        });
        const oldFileHandle = await recordsDirectoryHandle.getFileHandle(oldFileName, {create: false});
        const oldShardState = store._createShardState(oldFileName, oldFileHandle, oldBytes.byteLength, 'raw', 0, oldLogicalKey);

        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        shardStateByFileName.set(oldFileName, oldShardState);
        activeAppendShardStateByKey.set(oldLogicalKey, oldShardState);
        recordsById.set(1, {
            id: 1,
            dictionary: 'JMdict staging',
            expression: '暗記',
            reading: 'あんき',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });

        await expect(store.replaceDictionaryName('JMdict staging', 'JMdict [2026-02-26]'))
            .rejects.toThrow(`Cannot inspect target shard during dictionary rename: ${newFileName}`);

        expect(recordsById.get(1)?.dictionary).toBe('JMdict staging');
        expect(fileBytesByName.get(oldFileName)).toStrictEqual(oldBytes);
        expect(fileBytesByName.get(newFileName)).toStrictEqual(new Uint8Array());
        expect(shardStateByFileName.has(oldFileName)).toBe(true);
        expect(shardStateByFileName.has(newFileName)).toBe(false);
    });

    test('cleanupShardFilesByDictionaryPredicate removes transient shard files and state', async () => {
        const store = new TermRecordOpfsStore();
        const recordsById = Reflect.get(store, '_recordsById');
        const indexByDictionary = Reflect.get(store, '_indexByDictionary');
        const shardStateByFileName = Reflect.get(store, '_shardStateByFileName');
        const activeAppendShardStateByKey = Reflect.get(store, '_activeAppendShardStateByKey');
        const transientFileName = store._getShardSegmentFileName('JMdict [cutover abc123]', 'raw', 0);
        const transientLogicalKey = store._getShardFileName('JMdict [cutover abc123]', 'raw');
        const liveFileName = store._getShardSegmentFileName('JMdict', 'raw', 0);
        const liveLogicalKey = store._getShardFileName('JMdict', 'raw');
        const fileBytesByName = new Map([
            [transientFileName, new Uint8Array([1, 2, 3])],
            [liveFileName, new Uint8Array([4, 5, 6])],
        ]);
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const transientFileHandle = await recordsDirectoryHandle.getFileHandle(transientFileName, {create: false});
        const liveFileHandle = await recordsDirectoryHandle.getFileHandle(liveFileName, {create: false});
        const transientState = store._createShardState(transientFileName, transientFileHandle, 3, 'raw', 0, transientLogicalKey);
        const liveState = store._createShardState(liveFileName, liveFileHandle, 3, 'raw', 0, liveLogicalKey);

        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        shardStateByFileName.set(transientFileName, transientState);
        shardStateByFileName.set(liveFileName, liveState);
        activeAppendShardStateByKey.set(transientLogicalKey, transientState);
        activeAppendShardStateByKey.set(liveLogicalKey, liveState);
        recordsById.set(1, {
            id: 1,
            dictionary: 'JMdict [cutover abc123]',
            expression: '一',
            reading: 'いち',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 3,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });
        recordsById.set(2, {
            id: 2,
            dictionary: 'JMdict',
            expression: '二',
            reading: 'に',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 3,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        });
        indexByDictionary.set('JMdict [cutover abc123]', {expression: new Map(), reading: new Map(), expressionReverse: new Map(), readingReverse: new Map(), sequence: new Map()});
        indexByDictionary.set('JMdict', {expression: new Map(), reading: new Map(), expressionReverse: new Map(), readingReverse: new Map(), sequence: new Map()});

        const removed = await store.cleanupShardFilesByDictionaryPredicate((dictionaryName) => /\[cutover /.test(dictionaryName));

        expect(removed).toStrictEqual([transientFileName]);
        expect(fileBytesByName.has(transientFileName)).toBe(false);
        expect(fileBytesByName.has(liveFileName)).toBe(true);
        expect(shardStateByFileName.has(transientFileName)).toBe(false);
        expect(shardStateByFileName.has(liveFileName)).toBe(true);
        expect(activeAppendShardStateByKey.has(transientLogicalKey)).toBe(false);
        expect(activeAppendShardStateByKey.has(liveLogicalKey)).toBe(true);
        expect(recordsById.get(1)).toBeUndefined();
        expect(recordsById.get(2)?.dictionary).toBe('JMdict');
        expect(indexByDictionary.size).toBe(0);
    });

    test('cleanupShardFilesByDictionaryPredicate verifies truncation when an open file cannot be unlinked', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'JMdict [cutover open]';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        const logicalKey = store._getShardFileName(dictionaryName, 'raw');
        const fileBytesByName = new Map([[fileName, new Uint8Array([1, 2, 3])]]);
        const directory = createFakeDirectoryHandle(fileBytesByName, {
            removeEntryFailures: new Map([[fileName, 1]]),
        });
        const fileHandle = await directory.getFileHandle(fileName, {create: false});
        const state = store._createShardState(fileName, fileHandle, 3, 'raw', 0, logicalKey);
        Reflect.set(store, '_recordsDirectoryHandle', directory);
        Reflect.get(store, '_shardStateByFileName').set(fileName, state);
        Reflect.get(store, '_activeAppendShardStateByKey').set(logicalKey, state);

        await expect(store.cleanupShardFilesByDictionaryPredicate((name) => name === dictionaryName))
            .resolves.toStrictEqual([fileName]);

        expect(fileBytesByName.get(fileName)).toStrictEqual(new Uint8Array());
        expect(Reflect.get(store, '_shardStateByFileName').has(fileName)).toBe(false);
        expect(Reflect.get(store, '_activeAppendShardStateByKey').has(logicalKey)).toBe(false);
    });

    test('remove-or-truncate suppresses only a confirmed missing file', async () => {
        const store = new TermRecordOpfsStore();
        const removeError = new Error('unlink failed');
        const notFoundError = new Error('missing');
        notFoundError.name = 'NotFoundError';
        Reflect.set(store, '_recordsDirectoryHandle', /** @type {FileSystemDirectoryHandle} */ (/** @type {unknown} */ ({
            removeEntry: vi.fn(async () => { throw removeError; }),
            getFileHandle: vi.fn(async () => { throw notFoundError; }),
        })));

        await expect(store._removeStorageFileOrTruncate('missing.mbtr', true)).resolves.toBeUndefined();
    });

    test('remove-or-truncate does not hide a transient lookup failure as missing', async () => {
        const store = new TermRecordOpfsStore();
        const removeError = new Error('unlink failed');
        const lookupError = new Error('backend temporarily unreadable');
        lookupError.name = 'NotReadableError';
        Reflect.set(store, '_recordsDirectoryHandle', /** @type {FileSystemDirectoryHandle} */ (/** @type {unknown} */ ({
            removeEntry: vi.fn(async () => { throw removeError; }),
            getFileHandle: vi.fn(async () => { throw lookupError; }),
        })));

        await expect(store._removeStorageFileOrTruncate('still-there.mbtr', true)).rejects.toMatchObject({
            name: 'AggregateError',
            errors: [removeError, lookupError],
        });
    });

    test('round-trips artifact chunk records into the exact expression index', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Jitendex.org [2026-04-04]';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);

        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                rowCount: 2,
                expressionBytesList: [textEncoder.encode('食う'), textEncoder.encode('食べる')],
                readingBytesList: [textEncoder.encode('くう'), textEncoder.encode('たべる')],
                readingEqualsExpressionList: new Uint8Array([0, 0]),
                scoreList: new Int32Array([0, 0]),
                sequenceList: new Int32Array([1, 2]),
            },
            [0, 128],
            [128, 256],
            'raw',
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(true);

        const index = readerStore.getDictionaryIndex(dictionaryName);
        expect(index.expression.get('食う')).toHaveLength(1);
        expect(index.reading.get('くう')).toHaveLength(1);

        const loadedRecord = readerStore.getById(index.expression.get('食う')?.[0] ?? -1);
        expect(loadedRecord?.expression).toBe('食う');
        expect(loadedRecord?.reading).toBe('くう');
    });


    test('existing-shard finalization truncates a stale lookup sidecar when unlink is blocked', async () => {
        const store = new TermRecordOpfsStore();
        const descriptorFileName = store._getShardSegmentFileName('Existing shard append', 'raw', 0);
        const indexFileName = `${descriptorFileName}.mbti`;
        const fileBytesByName = new Map([
            [descriptorFileName, new Uint8Array([1, 2, 3, 4])],
            [indexFileName, new Uint8Array([5, 6, 7, 8])],
        ]);
        const directory = createFakeDirectoryHandle(fileBytesByName, {
            removeEntryFailures: new Map([[indexFileName, 1]]),
        });
        const descriptorHandle = await directory.getFileHandle(descriptorFileName, {create: false});
        const state = store._createShardState(
            descriptorFileName,
            descriptorHandle,
            fileBytesByName.get(descriptorFileName)?.byteLength ?? 0,
            'raw',
        );
        state.pendingLookupIndexChunks = [new Uint8Array([9])];
        state.pendingLookupIndexBytes = 1;
        state.pendingLookupIndexRecordCount = 1;
        Reflect.set(store, '_recordsDirectoryHandle', directory);

        await expect(store._flushLookupIndexFile(state)).resolves.toBeUndefined();

        expect(fileBytesByName.get(indexFileName)).toStrictEqual(new Uint8Array());
        expect(state.pendingLookupIndexChunks).toEqual([]);
        expect(state.pendingLookupIndexBytes).toBe(0);
        expect(state.pendingLookupIndexRecordCount).toBe(0);
    });

    test('streams lookup sidecar chunks before finalization without exposing a valid header', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Streamed lookup sidecar';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writerStore.beginImportSession();
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                rowCount: 1,
                expressionBytesList: [textEncoder.encode('一')],
                readingBytesList: [textEncoder.encode('いち')],
                readingEqualsExpressionList: new Uint8Array([0]),
                scoreList: new Int32Array([1]),
                sequenceList: new Int32Array([1]),
            },
            [0],
            [16],
            'raw',
        );
        const state = [...Reflect.get(writerStore, '_shardStateByFileName').values()][0];
        await writerStore._flushPendingLookupIndexChunks(state);

        expect(state.pendingLookupIndexChunks).toHaveLength(0);
        expect(state.lookupIndexWritable).not.toBeNull();
        expect(state.lookupIndexChunkCount).toBe(1);
        const indexFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        expect(indexFileName).toBeDefined();
        expect(fileBytesByName.get(indexFileName)?.byteLength).toBe(0);

        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                rowCount: 1,
                expressionBytesList: [textEncoder.encode('二')],
                readingBytesList: [textEncoder.encode('に')],
                readingEqualsExpressionList: new Uint8Array([0]),
                scoreList: new Int32Array([2]),
                sequenceList: new Int32Array([2]),
            },
            [16],
            [16],
            'raw',
        );
        await writerStore.endImportSession();

        const finalizedIndexBytes = fileBytesByName.get(indexFileName);
        expect(new TextDecoder().decode(finalizedIndexBytes?.subarray(0, 8))).toBe('MBTIDX11');
        const finalizedIndexView = new DataView(
            finalizedIndexBytes.buffer,
            finalizedIndexBytes.byteOffset,
            finalizedIndexBytes.byteLength,
        );
        expect(finalizedIndexView.getUint32(16, true)).toBe(2);
        expect(finalizedIndexView.getUint32(20, true)).toBe(2);

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(true);
        const index = readerStore.getDictionaryIndex(dictionaryName);
        expect(index.expression.get('一')).toHaveLength(1);
        expect(index.expression.get('二')).toHaveLength(1);
    });

    test('truncates a fresh synchronous lookup sidecar once before writing its placeholder', async () => {
        const descriptorFileName = 'fresh-sync-index.mbtr';
        const indexFileName = `${descriptorFileName}.mbti`;
        const fileBytesByName = new Map([
            [descriptorFileName, new Uint8Array()],
            [indexFileName, new Uint8Array([0xaa, 0xbb, 0xcc])],
        ]);
        /** @type {number[]} */
        const truncateCalls = [];
        const directory = createFakeDirectoryHandle(fileBytesByName, {
            syncAccessHandleFactory(name) {
                return {
                    write(buffer, {at = 0} = {}) {
                        const current = fileBytesByName.get(name) ?? new Uint8Array();
                        const end = at + buffer.byteLength;
                        const next = new Uint8Array(Math.max(current.byteLength, end));
                        next.set(current);
                        next.set(buffer, at);
                        fileBytesByName.set(name, next);
                        return buffer.byteLength;
                    },
                    truncate(size) {
                        truncateCalls.push(size);
                        const current = fileBytesByName.get(name) ?? new Uint8Array();
                        fileBytesByName.set(name, current.slice(0, size));
                    },
                    flush() {},
                    close() {},
                };
            },
        });
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', directory);
        Reflect.set(store, '_importSessionActive', true);
        const descriptorHandle = await directory.getFileHandle(descriptorFileName, {create: false});
        const state = store._createShardState(descriptorFileName, descriptorHandle, 0);
        state.pendingLookupIndexChunks = [new Uint8Array([0x11, 0x22])];
        state.pendingLookupIndexBytes = 2;
        state.pendingLookupIndexRecordCount = 1;

        await store._flushPendingLookupIndexChunks(state);

        expect(truncateCalls).toEqual([0]);
        const indexBytes = fileBytesByName.get(indexFileName);
        expect(indexBytes).toHaveLength(42);
        expect(indexBytes?.subarray(0, 40)).toEqual(new Uint8Array(40));
        expect(indexBytes?.subarray(40)).toEqual(new Uint8Array([0x11, 0x22]));
        await store._closeAllWritables();
    });

    test('aborts the asynchronous lookup-index writer when initialization truncation fails', async () => {
        const descriptorFileName = 'failed-index-init.mbtr';
        const indexFileName = `${descriptorFileName}.mbti`;
        const truncateFailures = new Map([[indexFileName, 1]]);
        let abortCount = 0;
        const directory = createFakeDirectoryHandle(new Map([[descriptorFileName, new Uint8Array()]]), {
            truncateFailures,
            onAbort() { ++abortCount; },
        });
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', directory);
        Reflect.set(store, '_importSessionActive', true);
        const descriptorHandle = await directory.getFileHandle(descriptorFileName, {create: false});
        const state = store._createShardState(descriptorFileName, descriptorHandle, 0);
        state.pendingLookupIndexChunks = [new Uint8Array([1])];
        state.pendingLookupIndexBytes = 1;
        state.pendingLookupIndexRecordCount = 1;

        await expect(store._flushPendingLookupIndexChunks(state)).rejects.toThrow('Injected truncate failure');
        expect(abortCount).toBe(1);
        expect(state.lookupIndexWritable).toBeNull();
        expect(state.lookupIndexWriteError?.message).toContain('Injected truncate failure');
    });

    test('streams lookup sidecar writes without blocking import chunk ingestion', async () => {
        const fileBytesByName = new Map();
        /** @type {() => void} */
        let releaseWrite = () => {};
        /** @type {Promise<void>} */
        const writeGate = new Promise((resolve) => {
            releaseWrite = () => { resolve(); };
        });
        let blockedWriteStarted = false;
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            beforeWrite: async (name, value) => {
                if (!name.endsWith('.mbti') || !(value instanceof Blob)) { return; }
                blockedWriteStarted = true;
                await writeGate;
            },
        });
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        Reflect.set(store, '_importSessionActive', true);
        const fileHandle = await recordsDirectoryHandle.getFileHandle('queued.mbtr', {create: true});
        const state = store._createShardState('queued.mbtr', fileHandle, 0);
        state.pendingLookupIndexChunks = [new Uint8Array([1, 2, 3])];
        state.pendingLookupIndexBytes = 3;
        state.pendingLookupIndexRecordCount = 1;

        await expect(store._flushPendingLookupIndexChunks(state, false)).resolves.toBeUndefined();
        await vi.waitFor(() => expect(blockedWriteStarted).toBe(true));
        expect(state.pendingLookupIndexChunks).toHaveLength(0);
        expect(state.lookupIndexQueuedBytes).toBe(3);

        let joined = false;
        const join = store._awaitLookupIndexWritesForShard(state).then(() => { joined = true; });
        await Promise.resolve();
        expect(joined).toBe(false);
        releaseWrite();
        await join;

        expect(state.lookupIndexQueuedBytes).toBe(0);
        expect(state.lookupIndexWritePromise).toBeNull();
        expect(state.lookupIndexChunkCount).toBe(1);
        expect(state.lookupIndexRecordCount).toBe(1);
        expect(Reflect.get(store, '_lookupIndexWriteMetrics')).toMatchObject({
            writeCallCount: 1,
            writeBytes: 3,
            maxQueuedBytes: 3,
        });
    });

    test('keeps asynchronous lookup sidecar write failures sticky through finalization', async () => {
        const writeError = new Error('injected lookup sidecar failure');
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            beforeWrite: async (name, value) => {
                if (name.endsWith('.mbti') && value instanceof Blob) { throw writeError; }
            },
        });
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        Reflect.set(store, '_importSessionActive', true);
        const fileHandle = await recordsDirectoryHandle.getFileHandle('failed.mbtr', {create: true});
        const state = store._createShardState('failed.mbtr', fileHandle, 0);
        state.pendingLookupIndexChunks = [new Uint8Array([1])];
        state.pendingLookupIndexBytes = 1;
        state.pendingLookupIndexRecordCount = 1;

        await store._flushPendingLookupIndexChunks(state, false);
        await expect(store._awaitLookupIndexWritesForShard(state)).rejects.toBe(writeError);
        expect(state.lookupIndexWriteError).toBe(writeError);

        state.pendingLookupIndexChunks = [new Uint8Array([2])];
        state.pendingLookupIndexBytes = 1;
        state.pendingLookupIndexRecordCount = 1;
        await expect(store._flushPendingLookupIndexChunks(state, false)).rejects.toBe(writeError);
        expect(state.pendingLookupIndexChunks).toHaveLength(1);
    });

    test('finalizes record and lookup-index files concurrently and waits for both', async () => {
        const store = new TermRecordOpfsStore();
        const state = store._createShardState(
            'concurrent-finalization.mbtr',
            /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({})),
            0,
        );
        Reflect.get(store, '_shardStateByFileName').set(state.fileName, state);
        let recordStarted = false;
        let lookupIndexStarted = false;
        let finished = false;
        /** @type {() => void} */
        let releaseRecord = () => {};
        /** @type {Promise<void>} */
        const recordGate = new Promise((resolve) => {
            releaseRecord = () => { resolve(); };
        });
        /** @type {() => void} */
        let releaseLookupIndex = () => {};
        /** @type {Promise<void>} */
        const lookupIndexGate = new Promise((resolve) => {
            releaseLookupIndex = () => { resolve(); };
        });
        vi.spyOn(store, '_awaitQueuedWritesForShard').mockImplementation(async () => {
            recordStarted = true;
            await recordGate;
        });
        const closeRecord = vi.spyOn(store, '_closeShardWritable').mockResolvedValue();
        vi.spyOn(store, '_flushLookupIndexFile').mockImplementation(async () => {
            lookupIndexStarted = true;
            await lookupIndexGate;
        });

        const finalization = store._closeAllWritables().then(() => { finished = true; });
        await vi.waitFor(() => {
            expect(recordStarted).toBe(true);
            expect(lookupIndexStarted).toBe(true);
        });
        releaseRecord();
        await vi.waitFor(() => expect(closeRecord).toHaveBeenCalledOnce());
        expect(finished).toBe(false);
        releaseLookupIndex();
        await finalization;
        expect(finished).toBe(true);
    });

    test('waits for lookup-index settlement after record finalization fails', async () => {
        const store = new TermRecordOpfsStore();
        const state = store._createShardState(
            'record-failure.mbtr',
            /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({})),
            0,
        );
        Reflect.get(store, '_shardStateByFileName').set(state.fileName, state);
        const recordError = new Error('injected record finalization failure');
        let settled = false;
        let lookupIndexStarted = false;
        /** @type {() => void} */
        let releaseLookupIndex = () => {};
        /** @type {Promise<void>} */
        const lookupIndexGate = new Promise((resolve) => {
            releaseLookupIndex = () => { resolve(); };
        });
        vi.spyOn(store, '_awaitQueuedWritesForShard').mockRejectedValue(recordError);
        const closeRecord = vi.spyOn(store, '_closeShardWritable').mockResolvedValue();
        vi.spyOn(store, '_flushLookupIndexFile').mockImplementation(async () => {
            lookupIndexStarted = true;
            await lookupIndexGate;
        });

        const finalization = store._closeAllWritables().finally(() => { settled = true; });
        await vi.waitFor(() => expect(lookupIndexStarted).toBe(true));
        await Promise.resolve();
        expect(settled).toBe(false);
        releaseLookupIndex();
        await expect(finalization).rejects.toBe(recordError);
        expect(closeRecord).toHaveBeenCalledOnce();
    });

    test('waits for record settlement after lookup-index finalization fails', async () => {
        const store = new TermRecordOpfsStore();
        const state = store._createShardState(
            'lookup-index-failure.mbtr',
            /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({})),
            0,
        );
        Reflect.get(store, '_shardStateByFileName').set(state.fileName, state);
        const lookupIndexError = new Error('injected lookup-index finalization failure');
        let settled = false;
        let recordStarted = false;
        /** @type {() => void} */
        let releaseRecord = () => {};
        /** @type {Promise<void>} */
        const recordGate = new Promise((resolve) => {
            releaseRecord = () => { resolve(); };
        });
        vi.spyOn(store, '_awaitQueuedWritesForShard').mockImplementation(async () => {
            recordStarted = true;
            await recordGate;
        });
        const closeRecord = vi.spyOn(store, '_closeShardWritable').mockResolvedValue();
        vi.spyOn(store, '_flushLookupIndexFile').mockRejectedValue(lookupIndexError);

        const finalization = store._closeAllWritables().finally(() => { settled = true; });
        await vi.waitFor(() => expect(recordStarted).toBe(true));
        await Promise.resolve();
        expect(settled).toBe(false);
        releaseRecord();
        await expect(finalization).rejects.toBe(lookupIndexError);
        expect(closeRecord).toHaveBeenCalledOnce();
    });

    test('aggregates independent record and lookup-index finalization failures', async () => {
        const store = new TermRecordOpfsStore();
        const state = store._createShardState(
            'dual-failure.mbtr',
            /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({})),
            0,
        );
        Reflect.get(store, '_shardStateByFileName').set(state.fileName, state);
        const recordError = new Error('injected record failure');
        const lookupIndexError = new Error('injected lookup-index failure');
        vi.spyOn(store, '_awaitQueuedWritesForShard').mockRejectedValue(recordError);
        vi.spyOn(store, '_flushLookupIndexFile').mockRejectedValue(lookupIndexError);

        await expect(store._closeAllWritables()).rejects.toMatchObject({
            name: 'AggregateError',
            errors: [recordError, lookupIndexError],
        });
    });

    test('attempts later shard finalization after an earlier shard fails', async () => {
        const store = new TermRecordOpfsStore();
        const firstState = store._createShardState(
            'first-failed.mbtr',
            /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({})),
            0,
        );
        const secondState = store._createShardState(
            'second-settled.mbtr',
            /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({})),
            0,
        );
        Reflect.get(store, '_shardStateByFileName').set(firstState.fileName, firstState);
        Reflect.get(store, '_shardStateByFileName').set(secondState.fileName, secondState);
        const firstError = new Error('injected first shard failure');
        /** @type {string[]} */
        const finalizedFileNames = [];
        vi.spyOn(store, '_finalizeShardWritable').mockImplementation(async (state) => {
            finalizedFileNames.push(state.fileName);
            if (state === firstState) { throw firstError; }
        });
        /** @type {string[]} */
        const finalizedIndexFileNames = [];
        vi.spyOn(store, '_flushLookupIndexFile').mockImplementation(async (state) => {
            finalizedIndexFileNames.push(state.fileName);
        });

        await expect(store._closeAllWritables()).rejects.toBe(firstError);
        expect(finalizedFileNames).toStrictEqual([firstState.fileName, secondState.fileName]);
        expect(finalizedIndexFileNames).toStrictEqual([firstState.fileName, secondState.fileName]);
    });

    test('closes an open lookup-index writable after its queued write fails', async () => {
        const store = new TermRecordOpfsStore();
        const state = store._createShardState(
            'failed-open-sidecar.mbtr',
            /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({})),
            0,
        );
        Reflect.set(store, '_recordsDirectoryHandle', {});
        const writeError = new Error('injected queued lookup-index write failure');
        const close = vi.fn(async () => {});
        state.lookupIndexWritable = /** @type {FileSystemWritableFileStream} */ (/** @type {unknown} */ ({close}));
        state.lookupIndexFileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({}));
        state.lookupIndexWritePromise = Promise.reject(writeError);
        void state.lookupIndexWritePromise.catch(() => {});
        state.lookupIndexWriteError = writeError;

        await expect(store._flushLookupIndexFile(state)).rejects.toBe(writeError);
        expect(close).toHaveBeenCalledOnce();
        expect(state.lookupIndexWritable).toBeNull();
        expect(state.lookupIndexFileHandle).toBeNull();
    });

    test('does not start later queued lookup sidecar writes after an earlier write fails', async () => {
        const writeError = new Error('injected first lookup sidecar failure');
        /** @type {() => void} */
        let releaseFailure = () => {};
        /** @type {Promise<void>} */
        const failureGate = new Promise((resolve) => {
            releaseFailure = () => { resolve(); };
        });
        let blobWriteCount = 0;
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            beforeWrite: async (name, value) => {
                if (!name.endsWith('.mbti') || !(value instanceof Blob)) { return; }
                ++blobWriteCount;
                await failureGate;
                throw writeError;
            },
        });
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        Reflect.set(store, '_importSessionActive', true);
        const fileHandle = await recordsDirectoryHandle.getFileHandle('failed-chain.mbtr', {create: true});
        const state = store._createShardState('failed-chain.mbtr', fileHandle, 0);
        state.pendingLookupIndexChunks = [new Uint8Array([1])];
        state.pendingLookupIndexBytes = 1;
        state.pendingLookupIndexRecordCount = 1;
        await store._flushPendingLookupIndexChunks(state, false);
        await vi.waitFor(() => expect(blobWriteCount).toBe(1));

        state.pendingLookupIndexChunks = [new Uint8Array([2])];
        state.pendingLookupIndexBytes = 1;
        state.pendingLookupIndexRecordCount = 1;
        await store._flushPendingLookupIndexChunks(state, false);
        releaseFailure();

        await expect(store._awaitLookupIndexWritesForShard(state)).rejects.toBe(writeError);
        expect(blobWriteCount).toBe(1);
        expect(state.lookupIndexChunkCount).toBe(0);
        expect(state.lookupIndexRecordCount).toBe(0);
        expect(state.lookupIndexQueuedBytes).toBe(0);
    });

    test('publishes both large dictionary indexes after delete and multi-dictionary reimport', async () => {
        const textEncoder = new TextEncoder();
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        const appendLargeDictionary = async (
            /** @type {string} */ dictionary,
            /** @type {string} */ expression,
            /** @type {string} */ reading,
            /** @type {number} */ offset,
        ) => {
            await store.appendBatchFromArtifactChunkResolvedContent(
                {
                    dictionary,
                    dictionaryTotalRows: 500_000,
                    rowCount: 1,
                    expressionBytesList: [textEncoder.encode(expression)],
                    readingBytesList: [textEncoder.encode(reading)],
                    readingEqualsExpressionList: new Uint8Array([0]),
                    scoreList: new Int32Array([1]),
                    sequenceList: new Int32Array([1]),
                },
                [offset],
                [16],
                'raw',
            );
        };

        await store.beginImportSession();
        await appendLargeDictionary('JMdict', '暗記', 'あんき', 0);
        await store.endImportSession();
        await store.ensureDictionariesLoaded(['JMdict']);
        expect(store.findTermIds('JMdict', '暗記', 'expression')).toHaveLength(1);

        await store.deleteByDictionary('JMdict');
        store.markDictionaryReimportRequired('JMdict', 'Dictionary record data is missing');
        await store.beginImportSession();
        await appendLargeDictionary('JMdict', '暗記', 'あんき', 16);
        await appendLargeDictionary('JMnedict', '名前', 'なまえ', 32);
        await store.endImportSession();
        await store.ensureDictionariesLoaded(['JMdict', 'JMnedict']);

        expect(store.findTermIds('JMdict', '暗記', 'expression')).toHaveLength(1);
        expect(store.findTermIds('JMnedict', '名前', 'expression')).toHaveLength(1);
        expect(store.getDictionaryHealth('JMdict')).toEqual({status: 'available', reason: null});
        expect(store.getDictionaryHealth('JMnedict')).toEqual({status: 'available', reason: null});
    });

    test('retires failed deletion after draining writers and restores append eligibility after reset', async () => {
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Deletion failure';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        const state = store._createShardState(
            fileName,
            await recordsDirectoryHandle.getFileHandle(fileName, {create: true}),
            0,
            'raw',
            0,
            fileName,
        );
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        Reflect.get(store, '_shardStateByFileName').set(fileName, state);
        Reflect.get(store, '_activeAppendShardStateByKey').set(fileName, state);
        /** @type {() => void} */
        let finishWrite = () => {};
        state.queuedWritePromise = new Promise((resolve) => { finishWrite = resolve; });
        const closeRecord = vi.fn().mockResolvedValue(void 0);
        const closeIndex = vi.fn().mockResolvedValue(void 0);
        state.writable = /** @type {FileSystemWritableFileStream} */ (/** @type {unknown} */ ({close: closeRecord}));
        state.lookupIndexWritable = /** @type {FileSystemWritableFileStream} */ (/** @type {unknown} */ ({close: closeIndex}));
        const remove = vi.spyOn(store, '_removeStorageFileOrTruncate').mockImplementation(async (name) => {
            expect(closeRecord).toHaveBeenCalledOnce();
            expect(closeIndex).toHaveBeenCalledOnce();
            if (name === fileName) { throw new Error('injected record removal failure'); }
        });

        const deletion = expect(store._deleteShardByDictionary(dictionaryName)).rejects.toMatchObject({
            name: 'AggregateError',
            errors: [expect.objectContaining({message: 'injected record removal failure'})],
        });
        await Promise.resolve();
        expect(remove).not.toHaveBeenCalled();
        expect(closeRecord).not.toHaveBeenCalled();
        expect(Reflect.get(store, '_shardStateByFileName').get(fileName)).toBe(state);
        finishWrite();
        await deletion;

        expect(Reflect.get(store, '_shardStateByFileName').has(fileName)).toBe(false);
        expect(Reflect.get(store, '_activeAppendShardStateByKey').has(fileName)).toBe(false);
        expect(() => store._assertShardAcceptsAppend(dictionaryName)).toThrow('retired');
        remove.mockRestore();
        await store.reset();
        expect(() => store._assertShardAcceptsAppend(dictionaryName)).not.toThrow();
        expect(await store._getOrCreateShardState(dictionaryName)).not.toBeNull();
    });

    test('preserves orphan shard state when integrity cleanup cannot remove storage', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Orphan cleanup failure';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        const state = asShardState({fileName});
        Reflect.get(store, '_shardStateByFileName').set(fileName, state);
        Reflect.set(store, '_allShardContentsLoaded', true);
        vi.spyOn(store, '_removeStorageFileOrTruncate').mockRejectedValue(new Error('injected orphan removal failure'));

        const summary = await store.verifyIntegrity([]);

        expect(summary.orphanShardFileNames).toEqual([fileName]);
        expect(summary.removedOrphanShardCount).toBe(0);
        expect(Reflect.get(store, '_shardStateByFileName').get(fileName)).toBe(state);
    });

    test('rollback removes an unfinalized streamed lookup sidecar', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Rolled back streamed sidecar';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        const checkpoint = await store.createImportCheckpoint();

        await store.beginImportSession();
        await store.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                rowCount: 1,
                expressionBytesList: [textEncoder.encode('失敗')],
                readingBytesList: [textEncoder.encode('しっぱい')],
                readingEqualsExpressionList: new Uint8Array([0]),
                scoreList: new Int32Array([0]),
                sequenceList: new Int32Array([-1]),
            },
            [0],
            [16],
            'raw',
        );
        const state = [...Reflect.get(store, '_shardStateByFileName').values()][0];
        await store._flushPendingLookupIndexChunks(state);
        expect([...fileBytesByName.keys()].some((name) => name.endsWith('.mbti'))).toBe(true);

        await store.rollbackImportSession(checkpoint);

        expect(fileBytesByName.size).toBe(0);
    });

    test('rollback waits for an in-flight lookup sidecar write before restoring storage', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Rolled back active sidecar';
        /** @type {() => void} */
        let releaseWrite = () => {};
        /** @type {Promise<void>} */
        const writeGate = new Promise((resolve) => {
            releaseWrite = () => { resolve(); };
        });
        let blockedWriteStarted = false;
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            beforeWrite: async (name, value) => {
                if (!name.endsWith('.mbti') || !(value instanceof Blob)) { return; }
                blockedWriteStarted = true;
                await writeGate;
            },
        });
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        const checkpoint = await store.createImportCheckpoint();
        await store.beginImportSession();
        await store.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                rowCount: 1,
                expressionBytesList: [textEncoder.encode('中断')],
                readingBytesList: [textEncoder.encode('ちゅうだん')],
                readingEqualsExpressionList: new Uint8Array([0]),
                scoreList: new Int32Array([0]),
                sequenceList: new Int32Array([-1]),
            },
            [0],
            [16],
            'raw',
        );
        const state = [...Reflect.get(store, '_shardStateByFileName').values()][0];
        await store._flushPendingLookupIndexChunks(state, false);
        await vi.waitFor(() => expect(blockedWriteStarted).toBe(true));

        let rollbackFinished = false;
        const rollback = store.rollbackImportSession(checkpoint).then(() => { rollbackFinished = true; });
        await Promise.resolve();
        expect(rollbackFinished).toBe(false);
        releaseWrite();
        await rollback;

        expect(fileBytesByName.size).toBe(0);
        expect(state.lookupIndexWritePromise).toBeNull();
        expect(state.lookupIndexWritable).toBeNull();
    });

    test('round-trips content offsets above 2 GiB, 4 GiB, and near the safe integer limit', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Large content offsets';
        const offsets = [
            0x80000000 + 17,
            0x100000000 + 29,
            Number.MAX_SAFE_INTEGER - 64,
        ];
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                rowCount: offsets.length,
                expressionBytesList: offsets.map((_, index) => textEncoder.encode(`offset-${index}`)),
                readingBytesList: offsets.map((_, index) => textEncoder.encode(`offset-${index}`)),
                readingEqualsExpressionList: new Uint8Array(offsets.length).fill(1),
                scoreList: new Int32Array(offsets.length),
                sequenceList: new Int32Array(offsets.length).fill(-1),
            },
            offsets,
            new Uint32Array(offsets.length).fill(32),
            'raw',
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(true);

        const records = [...Reflect.get(readerStore, '_recordsById').values()];
        expect(records.map(({entryContentOffset}) => entryContentOffset)).toStrictEqual(offsets);
    });

    test('splits chunks when content offsets span more than one u32 delta range', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Split content offset ranges';
        const offsets = [0, 0x100000000, 8];
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                rowCount: offsets.length,
                expressionBytesList: offsets.map((_, index) => textEncoder.encode(`span-${index}`)),
                readingBytesList: offsets.map((_, index) => textEncoder.encode(`span-${index}`)),
                readingEqualsExpressionList: new Uint8Array(offsets.length).fill(1),
                scoreList: new Int32Array(offsets.length),
                sequenceList: new Int32Array(offsets.length).fill(-1),
            },
            offsets,
            new Uint32Array(offsets.length).fill(8),
            'raw',
        );
        await writerStore._closeAllWritables();

        const shardBytes = [...fileBytesByName.values()][0];
        expect(new TextDecoder().decode(shardBytes.subarray(0, 8))).toBe('MBTRD16X');
        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(true);
        const records = [...Reflect.get(readerStore, '_recordsById').values()];
        expect(records.map(({entryContentOffset}) => entryContentOffset)).toStrictEqual(offsets);
    });

    test.each(['compact', 'legacy', 'float64'])('preserves independent fixed lengths across content modes (%s)', async (format) => {
        const count = 16;
        const length = format === 'legacy' ? 70000 : 7;
        const offsets = Array.from({length: count}, (_, index) => 16 + index * 32);
        const encoder = new TextEncoder();
        for (const mode of ['arrays', 'resolved', 'fixed', 'fixed-length', 'invalid-fixed-base']) {
            const files = new Map();
            const directory = createFakeDirectoryHandle(files);
            const writer = new TermRecordOpfsStore();
            Reflect.set(writer, '_recordsDirectoryHandle', directory);
            const fixedLength = mode === 'fixed' || mode === 'fixed-length' || mode === 'invalid-fixed-base';
            const resolved = mode === 'resolved' || mode === 'invalid-fixed-base';
            const expectedOffsets = mode === 'fixed' ? offsets.map((_, i) => 1024 + i * length) : offsets;
            await writer.appendBatchFromArtifactChunkResolvedContent({
                dictionary: mode,
                rowCount: count,
                expressionBytesList: offsets.map((_, index) => encoder.encode(`word-${index}`)),
                readingBytesList: [],
                readingEqualsExpressionList: new Uint8Array(count).fill(1),
                scoreList: format === 'float64' ?
                    new Float64Array(count).fill(1.25) :
                    new Int32Array(count).fill(1),
                sequenceList: new Int32Array(count).fill(-1),
                fixedContentOffsetBase: mode === 'fixed' ?
                    1024 :
                    (mode === 'invalid-fixed-base' ? -1 : void 0),
                fixedContentLength: fixedLength ? length : void 0,
                resolvedContentReferences: resolved ?
{
    uniqueIndexList: Uint32Array.from({length: count}, (_, index) => index),
    offsets: Float64Array.from(offsets),
    lengths: new Uint32Array(count).fill(fixedLength ? 123 : length),
} :
void 0,
            }, offsets, new Uint32Array(count).fill(fixedLength ? 456 : length), 'raw');
            await writer._closeAllWritables();
            const reader = new TermRecordOpfsStore();
            Reflect.set(reader, '_recordsDirectoryHandle', directory);
            await reader._loadShardFiles(true);
            const records = [...Reflect.get(reader, '_recordsById').values()];
            expect(records.map(({entryContentOffset}) => entryContentOffset)).toStrictEqual(expectedOffsets);
            expect(records.map(({entryContentLength}) => entryContentLength)).toStrictEqual(new Array(count).fill(length));
            expect(records.map(({score}) => score)).toStrictEqual(new Array(count).fill(format === 'float64' ? 1.25 : 1));
        }
    });

    test('encodes duplicate rows directly from resolved unique content references', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Resolved unique content references';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                rowCount: 3,
                expressionBytesList: ['first', 'duplicate', 'far'].map((value) => textEncoder.encode(value)),
                readingBytesList: ['first', 'duplicate', 'far'].map((value) => textEncoder.encode(value)),
                readingEqualsExpressionList: new Uint8Array([1, 1, 1]),
                scoreList: new Int32Array([1, 2, 3]),
                sequenceList: new Int32Array([-1, -1, -1]),
                resolvedContentReferences: {
                    uniqueIndexList: new Uint32Array([0, 0, 1]),
                    offsets: new Float64Array([16, 0x100000010]),
                    lengths: new Uint32Array([7, 9]),
                },
            },
            new Float64Array(0),
            new Uint32Array(0),
            'raw',
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(true);
        const records = [...Reflect.get(readerStore, '_recordsById').values()];
        expect(records.map(({entryContentOffset}) => entryContentOffset)).toStrictEqual([16, 16, 0x100000010]);
        expect(records.map(({entryContentLength}) => entryContentLength)).toStrictEqual([7, 7, 9]);
    });

    /* eslint-disable @stylistic/semi */
    test('splits high resolved offsets even with a prepared whole-chunk lookup index', async () => {
        const dictionary = 'Reserved shared content offsets'
        const expressions = ['old', 'reserved', 'repeated', 'far-reserved']
        const bytes = expressions.map((value) => new TextEncoder().encode(value))
        const builder = createTermRecordPreinternedPlanBuilder(expressions.length)
        const indexes = bytes.map((value) => builder.internStringBytes(value))
        const plan = builder.buildPlan(indexes, indexes)
        const uniqueOffsets = new Float64Array([16, 0x100000010, Number.MAX_SAFE_INTEGER - 64])
        const uniqueIndexes = new Uint32Array([0, 1, 0, 2])
        const expectedOffsets = [...uniqueIndexes].map((index) => uniqueOffsets[index])
        const files = new Map()
        const directory = createFakeDirectoryHandle(files)
        const writer = new TermRecordOpfsStore()
        Reflect.set(writer, '_recordsDirectoryHandle', directory)
        const chunkData = {
            dictionary,
            dictionaryTotalRows: 1_000_000,
            rowCount: expressions.length,
            expressionBytesList: bytes,
            readingBytesList: bytes,
            readingEqualsExpressionList: new Uint8Array(expressions.length).fill(1),
            scoreList: new Int32Array([1, 2, 3, 4]),
            sequenceList: new Int32Array(expressions.length).fill(-1),
            termRecordPreinternedPlan: plan,
        }
        const lengths = new Uint32Array(uniqueOffsets.length).fill(8)
        const prepared = writer.prepareArtifactChunkLookupIndexes(chunkData)
        expect(prepared?.indexes.size).toBe(1)
        assert(prepared)
        const chunk = createArtifactTermRecordChunkWithResolvedContent(
            chunkData,
            uniqueIndexes,
            uniqueOffsets,
            lengths,
            prepared.indexes,
        )
        const encode = vi.spyOn(writer, '_encodeArtifactChunkRecords')
        await writer.beginImportSession()
        await writer.appendBatchFromArtifactChunkResolvedContent(
            chunk,
            new Float64Array(0),
            new Uint32Array(0),
            'raw-block-v2:jmdict',
        )
        await writer.endImportSession()
        expect(encode.mock.calls.map(([run]) => run.rowCount)).toStrictEqual([1, 1, 1, 1])

        const reader = new TermRecordOpfsStore()
        Reflect.set(reader, '_recordsDirectoryHandle', directory)
        await reader._loadShardFiles(false)
        await reader.ensureDictionariesLoaded([dictionary])
        for (let i = 0; i < expressions.length; ++i) {
            const ids = reader.findTermIds(dictionary, expressions[i], 'expression')
            expect(ids).toHaveLength(1)
            const record = (await reader.getByIdsAsync(ids)).get(ids[0])
            expect(record).toMatchObject({
                expression: expressions[i],
                reading: expressions[i],
                score: i + 1,
                entryContentOffset: expectedOffsets[i],
                entryContentLength: 8,
            })
        }
    })
    /* eslint-enable @stylistic/semi */

    test('rejects unresolved content reference indexes', async () => {
        const textEncoder = new TextEncoder();
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));

        await expect(store.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: 'Invalid resolved content reference',
                rowCount: 1,
                expressionBytesList: [textEncoder.encode('invalid')],
                readingBytesList: [textEncoder.encode('invalid')],
                readingEqualsExpressionList: new Uint8Array([1]),
                scoreList: new Int32Array([0]),
                sequenceList: new Int32Array([-1]),
                resolvedContentReferences: {
                    uniqueIndexList: new Uint32Array([1]),
                    offsets: new Float64Array([16]),
                    lengths: new Uint32Array([7]),
                },
            },
            new Float64Array(0),
            new Uint32Array(0),
            'raw',
        )).rejects.toThrow('Invalid resolved term content reference index: 1');
        expect(store.size).toBe(0);
    });

    test('rejects unsafe content offsets instead of truncating them', async () => {
        const textEncoder = new TextEncoder();
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));

        await expect(store.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: 'Unsafe content offset',
                rowCount: 1,
                expressionBytesList: [textEncoder.encode('unsafe')],
                readingBytesList: [textEncoder.encode('unsafe')],
                readingEqualsExpressionList: new Uint8Array([1]),
                scoreList: new Int32Array([0]),
                sequenceList: new Int32Array([-1]),
            },
            [Number.MAX_SAFE_INTEGER + 1],
            [8],
            'raw',
        )).rejects.toThrow(/Invalid term content offset/);
    });

    test('rejects unsafe content lengths during the shard-planning traversal', async () => {
        const textEncoder = new TextEncoder();
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(new Map()));

        await expect(store.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: 'Unsafe content length',
                rowCount: 1,
                expressionBytesList: [textEncoder.encode('unsafe')],
                readingBytesList: [textEncoder.encode('unsafe')],
                readingEqualsExpressionList: new Uint8Array([1]),
                scoreList: new Int32Array([0]),
                sequenceList: new Int32Array([-1]),
            },
            [0],
            [0xffffffff],
            'raw',
        )).rejects.toThrow(/Invalid term content length/);
    });

    test('loads persistent indexes and matching records without reading the repair shard', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Persistent random lookup';
        const contentDictName = 'raw-block-v1:shared-content';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 3,
                expressionBytesList: ['食う', '食べる', '飲む'].map((value) => textEncoder.encode(value)),
                readingBytesList: ['くう', 'たべる', 'のむ'].map((value) => textEncoder.encode(value)),
                readingEqualsExpressionList: new Uint8Array([0, 0, 0]),
                scoreList: new Int32Array([1, 2, 3]),
                sequenceList: new Int32Array([10, 20, 30]),
            },
            [0x100000000 + 10, 0x100000000 + 20, 0x100000000 + 30],
            [8, 9, 10],
            contentDictName,
        );
        await writerStore._closeAllWritables();
        const indexFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        expect(indexFileName).toBeDefined();
        expect(
            new TextDecoder().decode(
                fileBytesByName.get(/** @type {string} */ (indexFileName))?.subarray(0, 8),
            ),
        ).toBe('MBTIDX11');

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);

        expect(Reflect.get(readerStore, '_recordsById').size).toBe(0);
        expect(readerStore.size).toBe(3);
        const matchingId = readerStore.findTermIds(dictionaryName, '食べる', 'expression')[0] ?? -1;
        expect(matchingId).toBeGreaterThan(0);
        const persistentChunk = Reflect.get(readerStore, '_persistentRecordChunksByDictionary').get(dictionaryName)?.[0];
        expect(persistentChunk).toBeDefined();
        const records = await readerStore.getByIdsAsync([matchingId]);
        expect(records.get(matchingId)).toMatchObject({
            expression: '食べる',
            reading: 'たべる',
            entryContentOffset: 0x100000000 + 20,
            entryContentLength: 9,
            entryContentDictName: contentDictName,
            score: 2,
            sequence: 20,
        });
        expect(Reflect.get(readerStore, '_recordsById').size).toBe(1);
        expect(readerStore.size).toBe(3);
    });

    test('loads persistent lookup indexes through bounded sidecar ranges', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Bounded persistent lookup';
        const fileBytesByName = new Map();
        const writerDirectory = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', writerDirectory);
        await writerStore.beginImportSession();
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 3,
                expressionBytesList: ['一', '二', '三'].map((value) => textEncoder.encode(value)),
                readingBytesList: ['いち', 'に', 'さん'].map((value) => textEncoder.encode(value)),
                readingEqualsExpressionList: new Uint8Array([0, 0, 0]),
                scoreList: new Int32Array([1, 2, 3]),
                sequenceList: new Int32Array([10, 20, 30]),
            },
            [100, 200, 300],
            [5, 6, 7],
            'raw',
        );
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 2,
                expressionBytesList: ['四', '五'].map((value) => textEncoder.encode(value)),
                readingBytesList: ['よん', 'ご'].map((value) => textEncoder.encode(value)),
                readingEqualsExpressionList: new Uint8Array([0, 0]),
                scoreList: new Int32Array([4, 5]),
                sequenceList: new Int32Array([40, 50]),
            },
            [400, 500],
            [8, 9],
            'raw',
        );
        await writerStore.endImportSession();

        const indexFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        if (typeof indexFileName !== 'string') { throw new Error('Expected lookup index'); }
        const indexBytes = fileBytesByName.get(indexFileName);
        if (!(indexBytes instanceof Uint8Array)) { throw new Error('Expected lookup-index bytes'); }
        expect(new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength).getUint32(16, true)).toBe(2);
        /** @type {Array<[number, number]>} */
        const ranges = [];
        const fullRead = vi.fn(async () => {
            throw new Error('full lookup-index materialization is forbidden');
        });
        let shortReadCount = 0;
        const readerDirectory = createFakeDirectoryHandle(fileBytesByName, {
            fileFactory(name, bytes) {
                if (name !== indexFileName) { return null; }
                return /** @type {File} */ (/** @type {unknown} */ ({
                    size: bytes.byteLength,
                    arrayBuffer: fullRead,
                    /**
                     * @param {number} start
                     * @param {number} end
                     * @returns {Blob}
                     */
                    slice(start, end) {
                        ranges.push([start, end]);
                        if (start === 0 && end === bytes.byteLength && shortReadCount++ === 0) {
                            return new Blob([bytes.subarray(start, end - 1)]);
                        }
                        return new Blob([bytes.subarray(start, end)]);
                    },
                }));
            },
        });
        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', readerDirectory);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);

        expect(fullRead).not.toHaveBeenCalled();
        expect(ranges).toEqual([
            [0, indexBytes.byteLength],
            [0, indexBytes.byteLength],
        ]);
        expect(ranges.every(([start, end]) => start >= 0 && end > start && end <= indexBytes.byteLength)).toBe(true);
        expect(Math.max(...ranges.map(([start, end]) => end - start))).toBeLessThanOrEqual(32 * 1024 * 1024);
        expect(readerStore.getDictionaryRecordCount(dictionaryName)).toBe(5);
        const firstChunkId = readerStore.findTermIds(dictionaryName, '二', 'expression')[0] ?? -1;
        const secondChunkId = readerStore.findTermIds(dictionaryName, '五', 'expression')[0] ?? -1;
        expect(firstChunkId).toBeGreaterThan(0);
        expect(secondChunkId).toBeGreaterThan(firstChunkId);
        expect(await readerStore.getByIdsAsync([firstChunkId, secondChunkId])).toMatchObject(new Map([
            [
                firstChunkId,
                expect.objectContaining({
                    expression: '二',
                    reading: 'に',
                    entryContentOffset: 200,
                    entryContentLength: 6,
                    score: 2,
                    sequence: 20,
                }),
            ],
            [
                secondChunkId,
                expect.objectContaining({
                    expression: '五',
                    reading: 'ご',
                    entryContentOffset: 500,
                    entryContentLength: 9,
                    score: 5,
                    sequence: 50,
                }),
            ],
        ]));

        const overCapRanges = /** @type {[number, number][]} */ ([]);
        const overCapFileSize = indexBytes.byteLength + (32 * 1024 * 1024) + 1;
        const overCapDirectory = createFakeDirectoryHandle(fileBytesByName, {
            fileFactory(name, bytes) {
                if (name !== indexFileName) { return null; }
                return /** @type {File} */ (/** @type {unknown} */ ({
                    size: overCapFileSize,
                    arrayBuffer: vi.fn(async () => new Uint8Array(bytes)),
                    /**
                     * @param {number} start
                     * @param {number} end
                     * @returns {Blob}
                     */
                    slice(start, end) {
                        overCapRanges.push([start, end]);
                        return new Blob([bytes.subarray(start, end)]);
                    },
                }));
            },
        });
        const overCapReader = new TermRecordOpfsStore();
        Reflect.set(overCapReader, '_recordsDirectoryHandle', overCapDirectory);
        await overCapReader._loadShardFiles(false);
        const overCapLoaded = await overCapReader._loadPersistentDictionaryIndex(
            dictionaryName,
            Reflect.get(overCapReader, '_persistentLookupGeneration'),
            overCapReader._getPersistentLookupGeneration(dictionaryName),
        );
        expect(overCapLoaded).toBe(false);
        expect(overCapRanges).toEqual([[0, 40], [40, 40 + 16 * 1024 * 1024]]);
        expect(Reflect.get(overCapReader, '_persistentIndexFailureByDictionary').get(dictionaryName)).toMatchObject({
            kind: 'transient',
            message: expect.stringContaining('Short lookup index read'),
        });
        expect(overCapReader.findTermIds(dictionaryName, '二', 'expression')).toEqual([]);
    });

    test.each(['complete', 'short', 'unavailable'])('reads a bounded lookup index with %s read-only access', async (outcome) => {
        const store = new TermRecordOpfsStore();
        const size = 8 * 1024 * 1024;
        const file = /** @type {File} */ (/** @type {unknown} */ ({size}));
        const close = vi.fn();
        const open = vi.fn(async () => {
            if (outcome === 'unavailable') { throw new TypeError('Read-only access is unavailable'); }
            return {
                getSize: () => size,
                read: (/** @type {Uint8Array} */ bytes) => {
                    bytes[0] = 17;
                    return outcome === 'short' ? size - 1 : size;
                },
                close,
            };
        });
        const handle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({createSyncAccessHandle: open}));
        const fallbackBytes = new Uint8Array([42]);
        const readFallback = vi.spyOn(store, '_readFileRange').mockResolvedValue(fallbackBytes);
        const bytes = await store._readWholeLookupIndex(handle, file);

        expect(open).toHaveBeenCalledExactlyOnceWith({mode: 'read-only'});
        expect(close).toHaveBeenCalledTimes(outcome === 'unavailable' ? 0 : 1);
        if (outcome === 'complete') {
            expect(bytes.byteLength).toBe(size);
            expect(bytes[0]).toBe(17);
            expect(readFallback).not.toHaveBeenCalled();
        } else {
            expect(bytes).toBe(fallbackBytes);
            expect(readFallback).toHaveBeenCalledExactlyOnceWith(file, 0, size);
        }
    });

    test('reuses a read-only handle for bounded windows and closes it before snapshot fallback', async () => {
        const store = new TermRecordOpfsStore();
        const size = 33 * 1024 * 1024;
        const file = /** @type {File} */ (/** @type {unknown} */ ({size}));
        const scheduler = {yield: vi.fn(async () => {})};
        const close = vi.fn();
        const read = vi.fn((/** @type {Uint8Array} */ bytes) => {
            bytes[0] = 17;
            return bytes.byteLength;
        });
        const open = vi.fn(async () => ({getSize: () => size, read, close}));
        const handle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({createSyncAccessHandle: open}));
        const snapshot = new Uint8Array([42]);
        const readSnapshot = vi.spyOn(store, '_readFileRange').mockResolvedValue(snapshot);

        vi.stubGlobal('scheduler', scheduler);
        try {
            const reader = await store._openRangedLookupIndexReader(handle, file);
            if (reader === null) { throw new Error('Expected the read-only reader'); }
            const first = await reader.read(40, 44);
            expect(first).toEqual(new Uint8Array([17, 0, 0, 0]));
            expect(read).toHaveBeenCalledExactlyOnceWith(first, {at: 40});
            expect(scheduler.yield).toHaveBeenCalledTimes(1);
            expect(readSnapshot).not.toHaveBeenCalled();

            expect(await reader.read(0, 17 * 1024 * 1024)).toBe(snapshot);
            expect(close).not.toHaveBeenCalled();

            read.mockReturnValueOnce(3);
            expect(await reader.read(44, 48)).toBe(snapshot);
            expect(await reader.read(48, 52)).toBe(snapshot);
            reader.close();
            expect(close).toHaveBeenCalledTimes(1);
            expect(read).toHaveBeenCalledTimes(2);
            expect(scheduler.yield).toHaveBeenCalledTimes(2);
            expect(open).toHaveBeenCalledExactlyOnceWith({mode: 'read-only'});
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('gets cold MBTIDX11 dictionary counts and samples without materializing Maps', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Persistent metadata lookup';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 3,
                expressionBytesList: ['食う', '食べる', '飲む'].map((value) => textEncoder.encode(value)),
                readingBytesList: ['くう', 'たべる', 'のむ'].map((value) => textEncoder.encode(value)),
                readingEqualsExpressionList: new Uint8Array([0, 0, 0]),
                scoreList: new Int32Array([1, 2, 3]),
                sequenceList: new Int32Array([10, 20, 30]),
            },
            [0, 8, 16],
            [8, 8, 8],
            'raw',
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);

        expect(readerStore.getDictionaryRecordCount(dictionaryName)).toBe(3);
        expect(readerStore.getDictionaryIdBatch(dictionaryName, 0, 2)).toEqual([1, 2]);
        expect(readerStore.getDictionaryIdBatch(dictionaryName, 1, 2)).toEqual([2, 3]);
        expect(readerStore.getDictionaryIdBatch(dictionaryName, 3, 2)).toEqual([]);
        expect(readerStore.getDictionaryIdBatch(dictionaryName, -1, 2)).toEqual([]);
        expect(readerStore.getDictionarySampleIds(dictionaryName, 2)).toEqual([1, 2]);
        expect(readerStore.getDictionarySampleIds(dictionaryName, 0)).toEqual([]);
        expect(Reflect.get(readerStore, '_recordsById').size).toBe(0);
        expect(Reflect.get(readerStore, '_indexByDictionary').has(dictionaryName)).toBe(false);
    });

    test('binary shard startup uses bounded descriptor reads instead of full materialization', async () => {
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatch([{
            dictionary: 'JMdict',
            expression: '日本',
            reading: 'にほん',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        }]);
        await writerStore._closeAllWritables();

        const descriptorFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbtr'));
        if (typeof descriptorFileName !== 'string') { throw new Error('Expected descriptor'); }
        const descriptorBytes = fileBytesByName.get(descriptorFileName);
        if (!(descriptorBytes instanceof Uint8Array)) { throw new Error('Expected descriptor bytes'); }

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        const state = Reflect.get(readerStore, '_shardStateByFileName').get(descriptorFileName);
        if (typeof state === 'undefined') { throw new Error('Expected shard state'); }

        /** @type {Array<[number, number]>} */
        const ranges = [];
        const fullRead = vi.fn(async () => {
            throw new Error('full descriptor materialization is forbidden');
        });
        const descriptorFile = /** @type {File} */ (/** @type {unknown} */ ({
            size: descriptorBytes.byteLength,
            arrayBuffer: fullRead,
            /**
             * @param {number} start
             * @param {number} end
             * @returns {Blob}
             */
            slice(start, end) {
                ranges.push([start, end]);
                return new Blob([descriptorBytes.subarray(start, end)]);
            },
        }));
        state.fileHandle = asFileHandle({
            async getFile() {
                return descriptorFile;
            },
        });

        await expect(Reflect.get(readerStore, '_loadShardStateContents').call(
            readerStore,
            state,
            descriptorFile,
        )).resolves.toBe(true);
        expect(fullRead).not.toHaveBeenCalled();
        expect(ranges[0]).toEqual([0, 24]);
        expect(Math.max(...ranges.map(([start, end]) => end - start)))
            .toBeLessThan(descriptorBytes.byteLength);
        expect(readerStore.getDictionaryRecordCount('JMdict')).toBe(1);
    });

    test('startup reuses the fresh post-recovery descriptor snapshot for format probing', async () => {
        const fileBytesByName = new Map();
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', createFakeDirectoryHandle(fileBytesByName));
        await writerStore.appendBatch([{
            dictionary: 'JMdict',
            expression: '再利用',
            reading: 'さいりよう',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 4,
            entryContentDictName: 'raw',
            score: 0,
            sequence: null,
        }]);
        await writerStore._closeAllWritables();

        const descriptorFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbtr'));
        if (typeof descriptorFileName !== 'string') { throw new Error('Expected descriptor'); }
        const getFileCounts = new Map();
        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', createFakeDirectoryHandle(fileBytesByName, {
            onGetFile(name) {
                getFileCounts.set(name, (getFileCounts.get(name) ?? 0) + 1);
            },
        }));
        const load = vi.spyOn(readerStore, '_loadShardStateContents').mockImplementation(async (_state, existingFile) => {
            expect(existingFile).toBeInstanceOf(Blob);
            return true;
        });

        await expect(readerStore._loadShardFiles(true)).resolves.toBeGreaterThan(0);
        // One stat during recovery inspection and one fresh snapshot afterward.
        // The bounded format probe must not acquire a third descriptor File.
        expect(getFileCounts.get(descriptorFileName)).toBe(2);
        expect(load).toHaveBeenCalledOnce();
        expect(load.mock.calls[0][1]).toBeInstanceOf(Blob);
    });

    test('requires reimport when the authoritative container generation changes', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Generation-bound index';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent({
            dictionary: dictionaryName,
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('世代')],
            readingBytesList: [textEncoder.encode('せだい')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await writerStore._closeAllWritables();

        const indexFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        if (typeof indexFileName !== 'string') { throw new Error('Expected lookup sidecar'); }
        const staleIndex = new Uint8Array(fileBytesByName.get(indexFileName) ?? []);
        staleIndex[24] ^= 0xff;
        fileBytesByName.set(indexFileName, staleIndex);

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);

        expect(readerStore.findTermIds(dictionaryName, '世代', 'expression')).toEqual([]);
        expect(readerStore.getDictionaryHealth(dictionaryName).status).toBe('reimportRequired');
    });

    test('recreates a missing descriptor from a finalized authoritative container', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Recovered descriptor';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent({
            dictionary: dictionaryName,
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('復旧')],
            readingBytesList: [textEncoder.encode('ふくきゅう')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await writerStore._closeAllWritables();

        const descriptorFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbtr'));
        if (typeof descriptorFileName !== 'string') { throw new Error('Expected descriptor'); }
        fileBytesByName.delete(descriptorFileName);

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);

        expect(new TextDecoder().decode(fileBytesByName.get(descriptorFileName)?.subarray(0, 8))).toBe('MBTRD16X');
        expect(readerStore.findTermIds(dictionaryName, '復旧', 'expression')).toHaveLength(1);
        expect(readerStore.getDictionaryHealth(dictionaryName)).toEqual({status: 'available', reason: null});
    });

    test.each(['write', 'close', 'close-and-abort'])('retries descriptor recovery after a %s failure leaves an empty file', async (failureStage) => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Retry descriptor recovery';
        const fileBytesByName = new Map();
        const writerDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', writerDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent({
            dictionary: dictionaryName,
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('再試行')],
            readingBytesList: [textEncoder.encode('さいしこう')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await writerStore._closeAllWritables();

        const descriptorFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbtr'));
        if (typeof descriptorFileName !== 'string') { throw new Error('Expected descriptor'); }
        fileBytesByName.delete(descriptorFileName);

        let failRecovery = true;
        const recoveryError = new Error(`Injected descriptor recovery ${failureStage === 'write' ? 'write' : 'close'} failure`);
        const abort = vi.fn(async () => {
            if (failureStage === 'close-and-abort') { throw new Error('Injected descriptor abort failure'); }
        });
        const failedRecoveryDirectory = createFakeDirectoryHandle(fileBytesByName, {
            beforeWrite: (name) => {
                if (name === descriptorFileName && failRecovery && failureStage === 'write') {
                    failRecovery = false;
                    throw recoveryError;
                }
            },
            beforeClose(name) {
                if (name === descriptorFileName && failRecovery && failureStage !== 'write') {
                    failRecovery = false;
                    throw recoveryError;
                }
            },
            onAbort: abort,
        });
        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', failedRecoveryDirectory);
        const database = new DictionaryDatabase();
        /** @type {unknown[][]} */
        const terminalHealthWrites = [];
        Reflect.set(database, '_termRecordStore', readerStore);
        const connection = {
            selectObjects: () => [{title: dictionaryName, summaryJson: JSON.stringify({counts: {terms: {total: 1}}})}],
            exec(/** @type {{sql: string, bind: unknown[]}} */ statement) {
                if (statement.sql.includes('INSERT INTO dictionaryStorageHealth')) {
                    terminalHealthWrites.push(statement.bind);
                }
            },
            close: vi.fn(),
        };
        readerStore.setDictionaryHealthChangeHandler(database._onTermRecordDictionaryHealthChanged.bind(database));
        const originalNavigator = globalThis.navigator;
        const originalSelf = globalThis.self;
        vi.stubGlobal('navigator', {storage: {getDirectory: async () => ({getDirectoryHandle: async () => failedRecoveryDirectory})}});
        vi.stubGlobal('self', {constructor: {name: 'DedicatedWorkerGlobalScope'}});
        const open = vi.spyOn(database, '_openConnection').mockImplementation(async () => {
            Reflect.set(database, '_db', connection);
            await readerStore.prepare();
        });
        const deleteLegacy = vi.spyOn(database, '_deleteLegacyIndexedDb').mockResolvedValue();
        const refreshMappings = vi.spyOn(database, '_refreshTermRecordStorageNameMappings').mockImplementation(() => {});
        const cleanupImports = vi.spyOn(database, '_cleanupIncompleteImports').mockResolvedValue({
            scannedCount: 0,
            removedCount: 0,
            removedTitles: [],
            restoredTitles: [],
            removedEmptyTitleRows: 0,
            failedCount: 0,
            failedTitles: [],
            parseErrorCount: 0,
        });
        try {
            const startupError = await database.prepare().then(() => null, (error) => error);
            expect(terminalHealthWrites).toEqual([]);
            expect(startupError).toBe(recoveryError);
            expect(abort).toHaveBeenCalledOnce();
            expect(database.isPrepared()).toBe(false);
            expect(Reflect.get(database, '_openingPromise')).toBeNull();
            expect(Reflect.get(database, '_isOpening')).toBe(false);
            expect(connection.close).toHaveBeenCalledOnce();
            expect(fileBytesByName.has(descriptorFileName)).toBe(true);
            expect(fileBytesByName.get(descriptorFileName)).toHaveLength(0);

            await database.prepare();
            expect(database.isPrepared()).toBe(true);
            expect(open).toHaveBeenCalledTimes(2);
            await readerStore.ensureDictionariesLoaded([dictionaryName]);
            expect(new TextDecoder().decode(fileBytesByName.get(descriptorFileName)?.subarray(0, 8))).toBe('MBTRD16X');
            expect(readerStore.findTermIds(dictionaryName, '再試行', 'expression')).toHaveLength(1);
            expect(readerStore.getDictionaryHealth(dictionaryName)).toEqual({status: 'available', reason: null});
            expect(terminalHealthWrites).toEqual([]);
        } finally {
            open.mockRestore();
            deleteLegacy.mockRestore();
            refreshMappings.mockRestore();
            cleanupImports.mockRestore();
            vi.stubGlobal('navigator', originalNavigator);
            vi.stubGlobal('self', originalSelf);
        }
    });

    test.each(['unsafe-length', 'bad-magic', 'truncated'])('isolates a %s orphan container from a healthy dictionary during prepare', async (corruption) => {
        const encoder = new TextEncoder();
        const dictionaryName = 'Corrupt orphan';
        const healthyName = 'Healthy neighbor';
        const fileBytesByName = new Map();
        const recordsDirectory = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectory);
        for (const dictionary of [dictionaryName, healthyName]) {
            await writerStore.appendBatchFromArtifactChunkResolvedContent({
                dictionary,
                dictionaryTotalRows: 1_000_000,
                rowCount: 1,
                expressionBytesList: [encoder.encode('健全')],
                readingBytesList: [encoder.encode('けんぜん')],
                readingEqualsExpressionList: new Uint8Array([0]),
                scoreList: new Int32Array([1]),
                sequenceList: new Int32Array([1]),
            }, [0], [8], 'raw');
        }
        await writerStore._closeAllWritables();
        const descriptorFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbtr'));
        if (typeof descriptorFileName !== 'string') { throw new Error('Expected descriptor'); }
        const indexFileName = `${descriptorFileName}.mbti`;
        const originalBytes = fileBytesByName.get(indexFileName);
        if (typeof originalBytes === 'undefined') { throw new Error('Expected container'); }
        const invalidBytes = new Uint8Array(originalBytes);
        if (corruption === 'unsafe-length') {
            new DataView(invalidBytes.buffer).setUint32(12, 0x200000, true);
        } else if (corruption === 'bad-magic') {
            invalidBytes[0] = 0;
        }
        fileBytesByName.set(indexFileName, corruption === 'truncated' ? invalidBytes.subarray(0, 12) : invalidBytes);
        fileBytesByName.delete(descriptorFileName);

        const readerStore = new TermRecordOpfsStore();
        const database = new DictionaryDatabase();
        Reflect.set(database, '_termRecordStore', readerStore);
        /** @type {unknown[][]} */
        const healthWrites = [];
        const connection = {
            selectObjects: () => [dictionaryName, healthyName].map((title) => ({title, summaryJson: JSON.stringify({title, counts: {terms: {total: 1}}})})),
            exec(/** @type {{sql: string, bind: unknown[]}} */ statement) {
                if (statement.sql.includes('INSERT INTO dictionaryStorageHealth')) { healthWrites.push(statement.bind); }
            },
            close: vi.fn(),
        };
        readerStore.setDictionaryHealthChangeHandler(database._onTermRecordDictionaryHealthChanged.bind(database));
        const originalNavigator = globalThis.navigator;
        const originalSelf = globalThis.self;
        vi.stubGlobal('navigator', {storage: {getDirectory: async () => ({getDirectoryHandle: async () => recordsDirectory})}});
        vi.stubGlobal('self', {constructor: {name: 'DedicatedWorkerGlobalScope'}});
        const open = vi.spyOn(database, '_openConnection').mockImplementation(async () => {
            Reflect.set(database, '_db', connection);
            await readerStore.prepare();
        });
        const deleteLegacy = vi.spyOn(database, '_deleteLegacyIndexedDb').mockResolvedValue();
        const refreshMappings = vi.spyOn(database, '_refreshTermRecordStorageNameMappings').mockImplementation(() => {});
        const cleanupImports = vi.spyOn(database, '_cleanupIncompleteImports').mockResolvedValue({
            scannedCount: 0,
            removedCount: 0,
            removedTitles: [],
            restoredTitles: [],
            removedEmptyTitleRows: 0,
            failedCount: 0,
            failedTitles: [],
            parseErrorCount: 0,
        });
        try {
            await database.prepare();
            expect(database.isPrepared()).toBe(true);
            expect(healthWrites).toEqual([[dictionaryName, dictionaryName, 'Dictionary record data is missing']]);
            await readerStore.ensureDictionariesLoaded([healthyName]);
            expect(readerStore.findTermIds(healthyName, '健全', 'expression')).toHaveLength(1);
            expect(readerStore.getDictionaryHealth(healthyName)).toEqual({status: 'available', reason: null});
            expect(readerStore.getDictionaryHealth(dictionaryName).status).toBe('reimportRequired');
            expect(await database.getDictionaryInfo()).toEqual([
                expect.objectContaining({title: dictionaryName, storageHealth: 'reimportRequired'}),
                expect.objectContaining({title: healthyName, storageHealth: 'available'}),
            ]);
            expect(fileBytesByName.has(descriptorFileName)).toBe(false);
            expect(connection.close).not.toHaveBeenCalled();
        } finally {
            open.mockRestore();
            deleteLegacy.mockRestore();
            refreshMappings.mockRestore();
            cleanupImports.mockRestore();
            vi.stubGlobal('navigator', originalNavigator);
            vi.stubGlobal('self', originalSelf);
        }
    });

    test.each(['stat', 'header'])('retries missing descriptor recovery after a transient container %s failure', async (failureStage) => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Transient container recovery';
        const fileBytesByName = new Map();
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', createFakeDirectoryHandle(fileBytesByName));
        await writerStore.appendBatchFromArtifactChunkResolvedContent({
            dictionary: dictionaryName,
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('復旧')],
            readingBytesList: [textEncoder.encode('ふくきゅう')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await writerStore._closeAllWritables();
        const descriptorFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbtr'));
        if (typeof descriptorFileName !== 'string') { throw new Error('Expected descriptor'); }
        const indexFileName = `${descriptorFileName}.mbti`;
        const indexBytes = fileBytesByName.get(indexFileName);
        fileBytesByName.delete(descriptorFileName);

        let failHeaderRead = failureStage === 'header';
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            getFileFailures: new Map(failureStage === 'stat' ? [[indexFileName, 1]] : []),
            fileFactory: (name, bytes) => {
                if (name !== indexFileName || !failHeaderRead) { return null; }
                return /** @type {File} */ (/** @type {unknown} */ ({
                    size: bytes.byteLength,
                    slice() {
                        return {
                            async arrayBuffer() {
                                failHeaderRead = false;
                                throw new Error('Injected container header read failure');
                            },
                        };
                    },
                }));
            },
        });
        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await expect(readerStore._loadShardFiles(false)).rejects.toThrow(
            failureStage === 'stat' ? 'Injected getFile failure' : 'Injected container header read failure',
        );
        expect(fileBytesByName.has(descriptorFileName)).toBe(false);
        expect(fileBytesByName.get(indexFileName)).toEqual(indexBytes);

        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);
        expect(readerStore.findTermIds(dictionaryName, '復旧', 'expression')).toHaveLength(1);
        expect(readerStore.getDictionaryHealth(dictionaryName)).toEqual({status: 'available', reason: null});
    });

    test('retries a transient descriptor stat failure without requesting reimport', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Transient descriptor stat';
        const fileBytesByName = new Map();
        const writerDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', writerDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent({
            dictionary: dictionaryName,
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('一時')],
            readingBytesList: [textEncoder.encode('いちじ')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await writerStore._closeAllWritables();
        const descriptorFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbtr'));
        if (typeof descriptorFileName !== 'string') { throw new Error('Expected descriptor'); }
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            getFileFailures: new Map([[descriptorFileName, 1]]),
        });

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);

        expect(readerStore.findTermIds(dictionaryName, '一時', 'expression')).toHaveLength(1);
        expect(readerStore.getDictionaryHealth(dictionaryName)).toEqual({status: 'available', reason: null});
    });

    test('does not publish sidecar records after its dictionary is invalidated', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Concurrent invalidation';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent({
            dictionary: dictionaryName,
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('競合')],
            readingBytesList: [textEncoder.encode('きょうごう')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);
        const matchingId = readerStore.findTermIds(dictionaryName, '競合', 'expression')[0] ?? -1;
        readerStore.markDictionaryReimportRequired(dictionaryName, 'Injected integrity failure');

        await expect(readerStore.getByIdsAsync([matchingId])).resolves.toEqual(new Map());
        expect(Reflect.get(readerStore, '_recordsById').size).toBe(0);
    });

    test('coalesces concurrent persistent index loads for the same dictionary', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Coalesced persistent index load';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 1,
                expressionBytesList: [textEncoder.encode('食べる')],
                readingBytesList: [textEncoder.encode('たべる')],
                readingEqualsExpressionList: new Uint8Array([0]),
                scoreList: new Int32Array([1]),
                sequenceList: new Int32Array([10]),
            },
            [0],
            [8],
            'raw',
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        const loadPersistentDictionaryIndex = readerStore._loadPersistentDictionaryIndex.bind(readerStore);
        /** @type {() => void} */
        let releaseLoad = () => {};
        /** @type {Promise<void>} */
        const loadMayFinish = new Promise((resolve) => {
            releaseLoad = () => { resolve(); };
        });
        const persistentIndexLoad = vi.spyOn(readerStore, '_loadPersistentDictionaryIndex').mockImplementation(
            async (name, generation) => {
                await loadMayFinish;
                return await loadPersistentDictionaryIndex(name, generation);
            },
        );

        const first = readerStore.ensureDictionariesLoaded([dictionaryName]);
        const second = readerStore.ensureDictionariesLoaded([dictionaryName]);
        await vi.waitFor(() => expect(persistentIndexLoad).toHaveBeenCalledTimes(1));
        releaseLoad();
        await Promise.all([first, second]);

        expect(readerStore.hasPersistentTermLookupIndex(dictionaryName)).toBe(true);
        expect(persistentIndexLoad).toHaveBeenCalledTimes(1);
    });

    test('reads cold matching chunks directly from loaded sidecars', async () => {
        const textEncoder = new TextEncoder();
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        for (const [dictionary, expression, reading] of [
            ['JMdict', '食べる', 'たべる'],
            ['Jitendex', '食べる', 'たべる'],
        ]) {
            await writerStore.appendBatchFromArtifactChunkResolvedContent(
                {
                    dictionary,
                    dictionaryTotalRows: 1_000_000,
                    rowCount: 1,
                    expressionBytesList: [textEncoder.encode(expression)],
                    readingBytesList: [textEncoder.encode(reading)],
                    readingEqualsExpressionList: new Uint8Array([0]),
                    scoreList: new Int32Array([1]),
                    sequenceList: new Int32Array([10]),
                },
                [0],
                [16],
                'raw',
            );
        }
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded(['JMdict', 'Jitendex']);
        const chunksByDictionary = Reflect.get(readerStore, '_persistentRecordChunksByDictionary');
        const chunks = ['JMdict', 'Jitendex'].map((dictionary) => chunksByDictionary.get(dictionary)?.[0]);
        expect(chunks.every((chunk) => typeof chunk !== 'undefined')).toBe(true);
        const ids = ['JMdict', 'Jitendex'].map(
            (dictionary) => readerStore.findTermIds(dictionary, '食べる', 'expression')[0] ?? -1,
        );
        const records = await readerStore.getByIdsAsync(ids);

        expect(records.size).toBe(2);
    });

    test('loads persistent indexes concurrently across dictionaries', async () => {
        const textEncoder = new TextEncoder();
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        for (const dictionary of ['JMdict', 'Jitendex']) {
            await writerStore.appendBatchFromArtifactChunkResolvedContent(
                {
                    dictionary,
                    dictionaryTotalRows: 1_000_000,
                    rowCount: 1,
                    expressionBytesList: [textEncoder.encode('食べる')],
                    readingBytesList: [textEncoder.encode('たべる')],
                    readingEqualsExpressionList: new Uint8Array([0]),
                    scoreList: new Int32Array([1]),
                    sequenceList: new Int32Array([10]),
                },
                [0],
                [16],
                'raw',
            );
        }
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        const states = [...Reflect.get(readerStore, '_shardStateByFileName').values()];
        expect(states).toHaveLength(2);
        let startedCount = 0;
        /** @type {() => void} */
        let releaseReads = () => {};
        /** @type {Promise<void>} */
        const readsMayFinish = new Promise((resolve) => {
            releaseReads = () => { resolve(); };
        });
        /** @type {() => void} */
        let reportBothStarted = () => {};
        /** @type {Promise<void>} */
        const bothStarted = new Promise((resolve) => {
            reportBothStarted = () => { resolve(); };
        });
        for (const state of states) {
            const getFile = state.fileHandle.getFile.bind(state.fileHandle);
            Reflect.set(state.fileHandle, 'getFile', async () => {
                if (++startedCount === states.length) { reportBothStarted(); }
                await readsMayFinish;
                return await getFile();
            });
        }
        const load = readerStore.ensureDictionariesLoaded(['JMdict', 'Jitendex']);
        await bothStarted;
        releaseReads();
        await load;

        expect(readerStore.findTermIds('JMdict', '食べる', 'expression')).toHaveLength(1);
        expect(readerStore.findTermIds('Jitendex', '食べる', 'expression')).toHaveLength(1);
        const encode = vi.spyOn(Reflect.get(readerStore, '_textEncoder'), 'encode');
        expect(readerStore.findTermIdMatchesForDictionaries(['JMdict', 'Jitendex'], '食べる')).toEqual([
            {expression: [1], reading: []},
            {expression: [2], reading: []},
        ]);
        expect(encode).toHaveBeenCalledOnce();
        encode.mockClear();
        expect(readerStore.findTermPrefixIdMatchesForDictionaries(['JMdict', 'Jitendex'], '食べ')).toEqual([
            {expression: [{id: 1, exact: false}], reading: []},
            {expression: [{id: 2, exact: false}], reading: []},
        ]);
        expect(encode).toHaveBeenCalledOnce();
    });

    test('rebuilds persistent indexes after deleting and batch reimporting a large dictionary', async () => {
        const textEncoder = new TextEncoder();
        const fileBytesByName = new Map();
        const removeEntryFailures = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {removeEntryFailures});
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);

        const appendDictionary = async (
            /** @type {string} */ dictionary,
            /** @type {string} */ expression,
            /** @type {string} */ reading,
            /** @type {number} */ sequence,
        ) => {
            const expressionBytes = textEncoder.encode(expression);
            const readingBytes = textEncoder.encode(reading);
            const builder = createTermRecordPreinternedPlanBuilder(2);
            const expressionIndex = builder.internStringBytes(expressionBytes);
            const readingIndex = builder.internStringBytes(readingBytes);
            const plan = builder.buildPlan([expressionIndex], [readingIndex]);
            await writerStore.appendBatchFromArtifactChunkResolvedContent(
                {
                    dictionary,
                    dictionaryTotalRows: 1_000_000,
                    rowCount: 1,
                    expressionBytesList: [],
                    readingBytesList: [],
                    readingEqualsExpressionList: new Uint8Array([0]),
                    scoreList: new Int32Array([1]),
                    sequenceList: new Int32Array([sequence]),
                    termRecordPreinternedPlan: plan,
                },
                [sequence * 16],
                [16],
                'raw',
            );
        };

        await writerStore.beginImportSession();
        await appendDictionary('JMdict', '古い', 'ふるい', 1);
        await writerStore.endImportSession();
        for (const fileName of fileBytesByName.keys()) {
            if (fileName.includes(encodeURIComponent('JMdict'))) {
                removeEntryFailures.set(fileName, 1);
            }
        }
        await writerStore.deleteByDictionary('JMdict');

        await writerStore.beginImportSession();
        await appendDictionary('JMdict', '暗記', 'あんき', 2);
        await appendDictionary('JMnedict', '青木', 'あおき', 3);
        await writerStore.endImportSession();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded(['JMdict', 'JMnedict']);

        expect(readerStore.hasPersistentTermLookupIndex('JMdict')).toBe(true);
        expect(readerStore.hasPersistentTermLookupIndex('JMnedict')).toBe(true);
        expect(readerStore.findTermIds('JMdict', '古い', 'expression')).toEqual([]);
        expect(readerStore.findTermIds('JMdict', '暗記', 'expression')).toHaveLength(1);
        expect(readerStore.findTermIds('JMnedict', '青木', 'expression')).toHaveLength(1);
        expect(Reflect.get(readerStore, '_recordsById').size).toBe(0);
    });

    test('materializes matching records from the loaded authoritative container without more file reads', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Transient random read';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 1,
                expressionBytesList: [textEncoder.encode('食う')],
                readingBytesList: [textEncoder.encode('くう')],
                readingEqualsExpressionList: new Uint8Array([0]),
                scoreList: new Int32Array([1]),
                sequenceList: new Int32Array([10]),
            },
            [0],
            [16],
            'raw',
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);
        const chunk = Reflect.get(readerStore, '_persistentRecordChunksByDictionary').get(dictionaryName)?.[0];
        expect(chunk).toBeDefined();
        if (typeof chunk === 'undefined') {
            throw new Error('Expected a persistent record chunk');
        }
        const matchingId = readerStore.findTermIds(dictionaryName, '食う', 'expression')[0] ?? -1;
        const records = await readerStore.getByIdsAsync([matchingId]);
        expect(records.size).toBe(1);
        expect(readerStore.getDictionaryHealth(dictionaryName)).toEqual({status: 'available', reason: null});
    });

    test('keeps a cold dictionary available from its authoritative container', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Corrupt random record';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 2,
                expressionBytesList: ['食う', '飲む'].map((value) => textEncoder.encode(value)),
                readingBytesList: ['くう', 'のむ'].map((value) => textEncoder.encode(value)),
                readingEqualsExpressionList: new Uint8Array([0, 0]),
                scoreList: new Int32Array([1, 2]),
                sequenceList: new Int32Array([10, 20]),
            },
            [0, 16],
            [16, 16],
            'raw',
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);
        const matchingId = readerStore.findTermIds(dictionaryName, '飲む', 'expression')[0] ?? -1;

        await expect(readerStore.getByIdsAsync([matchingId])).resolves.toEqual(new Map([[
            matchingId,
            expect.objectContaining({expression: '飲む', reading: 'のむ', score: 2, sequence: 20}),
        ]]));
        expect(Reflect.get(readerStore, '_recordsById').size).toBe(1);
        expect(readerStore.getDictionaryHealth(dictionaryName)).toEqual({status: 'available', reason: null});
    });

    test('authoritative containers isolate dictionary lookup state', async () => {
        const textEncoder = new TextEncoder();
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        for (const [dictionary, expression, reading] of [
            ['Damaged', '食う', 'くう'],
            ['Healthy', '飲む', 'のむ'],
        ]) {
            await writerStore.appendBatchFromArtifactChunkResolvedContent(
                {
                    dictionary,
                    dictionaryTotalRows: 1_000_000,
                    rowCount: 1,
                    expressionBytesList: [textEncoder.encode(expression)],
                    readingBytesList: [textEncoder.encode(reading)],
                    readingEqualsExpressionList: new Uint8Array([0]),
                    scoreList: new Int32Array([1]),
                    sequenceList: new Int32Array([10]),
                },
                [0],
                [16],
                'raw',
            );
        }
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded(['Damaged', 'Healthy']);
        const damagedId = readerStore.findTermIds('Damaged', '食う', 'expression')[0] ?? -1;
        const healthyId = readerStore.findTermIds('Healthy', '飲む', 'expression')[0] ?? -1;

        const records = await readerStore.getByIdsAsync([damagedId, healthyId]);

        expect(records.get(damagedId)?.expression).toBe('食う');
        expect(records.get(healthyId)?.expression).toBe('飲む');
        expect([...Reflect.get(readerStore, '_recordsById').values()].map(({dictionary}) => dictionary)).toEqual(['Damaged', 'Healthy']);
        expect(readerStore.getDictionaryHealth('Damaged').status).toBe('available');
        expect(readerStore.getDictionaryHealth('Healthy').status).toBe('available');
    });

    test('keeps the persisted-only threshold boundary unmaterialized on shard reload', async () => {
        const store = new TermRecordOpfsStore();
        const dictionaryName = 'Threshold dictionary';
        const fileName = store._getShardSegmentFileName(dictionaryName, 'raw', 0);
        const state = asShardState({fileName});
        const file = /** @type {File} */ (/** @type {unknown} */ ({
            size: 1,
            arrayBuffer: vi.fn(async () => new ArrayBuffer(1)),
        }));
        vi.spyOn(store, '_isBinaryFormat').mockReturnValue(true);
        vi.spyOn(store, '_tryLoadPersistentDictionaryIndex').mockResolvedValue(true);
        Reflect.get(store, '_persistentRecordChunksByDictionary').set(
            dictionaryName,
            /** @type {import('core').SafeAny} */ ([{
                fileName,
                firstId: 1,
                count: 250000,
            }]),
        );
        const materialize = vi.spyOn(store, 'getByIdsAsync').mockRejectedValue(
            new Error('threshold-sized shard should remain persisted-only'),
        );

        await expect(store._loadShardStateContents(state, file)).resolves.toBe(true);
        expect(materialize).not.toHaveBeenCalled();
    });

    test('ensureAllDictionariesLoaded keeps authoritative records persisted-only', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Persistent count';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 2,
                expressionBytesList: ['食う', '飲む'].map((value) => textEncoder.encode(value)),
                readingBytesList: ['くう', 'のむ'].map((value) => textEncoder.encode(value)),
                readingEqualsExpressionList: new Uint8Array([0, 0]),
                scoreList: new Int32Array([1, 2]),
                sequenceList: new Int32Array([10, 20]),
            },
            [0, 16],
            [16, 16],
            'raw',
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);
        const randomId = readerStore.findTermIds(dictionaryName, '食う', 'expression')[0] ?? -1;
        await readerStore.getByIdsAsync([randomId]);
        expect(Reflect.get(readerStore, '_recordsById').size).toBe(1);

        await readerStore.ensureAllDictionariesLoaded();
        expect(Reflect.get(readerStore, '_recordsById').size).toBe(1);
        expect(readerStore.size).toBe(2);
        expect(readerStore.findTermIds(dictionaryName, '食う', 'expression')).toHaveLength(1);
        expect(readerStore.findTermIds(dictionaryName, '飲む', 'expression')).toHaveLength(1);
    });

    test('ensureAllDictionariesLoaded does not skip authoritative ID reservation', async () => {
        const textEncoder = new TextEncoder();
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: 'Existing',
                dictionaryTotalRows: 1_000_000,
                rowCount: 2,
                expressionBytesList: ['一', '二'].map((value) => textEncoder.encode(value)),
                readingBytesList: ['いち', 'に'].map((value) => textEncoder.encode(value)),
                readingEqualsExpressionList: new Uint8Array([0, 0]),
                scoreList: new Int32Array([1, 2]),
                sequenceList: new Int32Array([1, 2]),
            },
            [0, 8],
            [8, 8],
            'raw',
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        // _prepare() sets this after discovering persisted shards; this focused
        // fixture calls _loadShardFiles directly to avoid mocking navigator.storage.
        Reflect.set(readerStore, '_nextIdMayNeedShardScan', true);
        await readerStore.ensureAllDictionariesLoaded();

        await readerStore.appendBatch([{
            dictionary: 'New',
            expression: '三',
            reading: 'さん',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 16,
            entryContentLength: 8,
            entryContentDictName: 'raw',
            score: 3,
            sequence: 3,
        }]);

        expect(readerStore.getDictionaryIndex('New').expression.get('三')).toEqual([3]);
        expect(readerStore.getById(1)).toBeUndefined();
    });

    test('append refuses to allocate IDs when an authoritative lookup container is missing', async () => {
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        Reflect.set(writerStore, '_nextId', 42);
        await writerStore.appendBatch([{
            dictionary: 'Existing',
            expression: '日本',
            reading: 'にほん',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 0,
            entryContentLength: 8,
            entryContentDictName: 'raw',
            score: 1,
            sequence: 1,
        }]);
        await writerStore._closeAllWritables();

        const indexFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        if (typeof indexFileName !== 'string') { throw new Error('Expected authoritative lookup container'); }
        fileBytesByName.delete(indexFileName);

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        Reflect.set(readerStore, '_nextIdMayNeedShardScan', true);

        await expect(readerStore.appendBatch([{
            dictionary: 'New',
            expression: '猫',
            reading: 'ねこ',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 8,
            entryContentLength: 8,
            entryContentDictName: 'raw',
            score: 2,
            sequence: 2,
        }])).rejects.toThrow(/reserve term-record IDs/i);
        expect(readerStore.getDictionaryIndex('New').expression.get('猫')).toBeUndefined();
    });

    test.each(/** @type {const} */ (['await', 'background']))('repairs a corrupt persistent index without materializing the record shard (%s)', async (repairMode) => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Corrupt persistent index';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 2,
                expressionBytesList: ['食う', '飲む'].map((value) => textEncoder.encode(value)),
                readingBytesList: ['くう', 'のむ'].map((value) => textEncoder.encode(value)),
                readingEqualsExpressionList: new Uint8Array([0, 0]),
                scoreList: new Int32Array([1, 2]),
                sequenceList: new Int32Array([10, 20]),
            },
            [0, 16],
            [16, 16],
            'raw',
        );
        await writerStore.appendBatchFromArtifactChunkResolvedContent({
            dictionary: 'Healthy sibling',
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('healthy')],
            readingBytesList: [textEncoder.encode('healthy')],
            readingEqualsExpressionList: new Uint8Array([1]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([30]),
        }, [32], [16], 'raw');
        await writerStore._closeAllWritables();
        const indexFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        expect(indexFileName).toBeDefined();
        const indexBytes = fileBytesByName.get(/** @type {string} */ (indexFileName));
        expect(indexBytes).toBeDefined();
        const indexView = new DataView(
            /** @type {Uint8Array} */ (indexBytes).buffer,
            /** @type {Uint8Array} */ (indexBytes).byteOffset,
            /** @type {Uint8Array} */ (indexBytes).byteLength,
        );
        const baseLength = indexView.getUint32(40 + 20, true);
        const derivedOffset = 40 + 40 + 16 + baseLength;
        /** @type {Uint8Array} */ (indexBytes)[derivedOffset + 8] ^= 0xff;

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        const repairGate = {
            entered: /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers()),
            resume: /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers()),
        };
        if (repairMode === 'background') {
            const rebuild = readerStore._rebuildLookupIndexForShard.bind(readerStore);
            vi.spyOn(readerStore, '_rebuildLookupIndexForShard').mockImplementation(async (...args) => {
                repairGate.entered.resolve();
                await repairGate.resume.promise;
                return await rebuild(...args);
            });
        }
        try {
            await readerStore.ensureDictionariesLoaded([dictionaryName, 'Healthy sibling'], {repairMode});
            if (repairMode === 'background') {
                await repairGate.entered.promise;
                expect(readerStore.getDictionaryHealth(dictionaryName).status).toBe('repairing');
                expect(readerStore.isDictionaryAvailable(dictionaryName)).toBe(false);
            }
            expect(readerStore.isDictionaryAvailable('Healthy sibling')).toBe(true);
            expect(readerStore.findTermIds('Healthy sibling', 'healthy', 'expression')).toEqual([3]);
        } finally {
            repairGate.resume.resolve();
            await readerStore._awaitPersistentIndexRepairs();
        }

        expect(Reflect.get(readerStore, '_recordsById').size).toBe(0);
        expect(readerStore.findTermIds(dictionaryName, '飲む', 'expression')).toHaveLength(1);
        expect(readerStore.getDictionaryHealth(dictionaryName)).toEqual({status: 'available', reason: null});
        const repairedIndexBytes = fileBytesByName.get(/** @type {string} */ (indexFileName));
        expect(repairedIndexBytes).toBeDefined();
        expect(new TextDecoder().decode(/** @type {Uint8Array} */ (repairedIndexBytes).subarray(0, 8))).toBe('MBTIDX11');
        const cleanRepairedIndexBytes = new Uint8Array(/** @type {Uint8Array} */ (repairedIndexBytes));

        // Hot record fields are authoritative and cannot be reconstructed.
        /** @type {Uint8Array} */ (repairedIndexBytes)[/** @type {Uint8Array} */ (repairedIndexBytes).byteLength - 1] ^= 0xff;
        const secondReaderStore = new TermRecordOpfsStore();
        Reflect.set(secondReaderStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await secondReaderStore._loadShardFiles(false);
        await secondReaderStore.ensureDictionariesLoaded([dictionaryName]);
        expect(secondReaderStore.findTermIds(dictionaryName, '食う', 'expression')).toEqual([]);
        expect(secondReaderStore.getDictionaryHealth(dictionaryName).status).toBe('reimportRequired');

        // The authoritative base has the same fail-closed policy.
        fileBytesByName.set(/** @type {string} */ (indexFileName), cleanRepairedIndexBytes);
        const baseDamagedBytes = fileBytesByName.get(/** @type {string} */ (indexFileName));
        /** @type {Uint8Array} */ (baseDamagedBytes)[40 + 40 + 16 + 32] ^= 0xff;
        const thirdReaderStore = new TermRecordOpfsStore();
        Reflect.set(thirdReaderStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await thirdReaderStore._loadShardFiles(false);
        await thirdReaderStore.ensureDictionariesLoaded([dictionaryName]);
        expect(thirdReaderStore.findTermIds(dictionaryName, '食う', 'expression')).toEqual([]);
        expect(thirdReaderStore.getDictionaryHealth(dictionaryName).status).toBe('reimportRequired');
    });

    test('preserves authoritative bytes when derived repair publication fails', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Interrupted derived repair';
        const fileBytesByName = new Map();
        let failRepairWrite = false;
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            beforeWrite: async (name) => {
                if (failRepairWrite && name.endsWith('.mbti')) {
                    throw new Error('Injected repair publication failure');
                }
            },
        });
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent({
            dictionary: dictionaryName,
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('修復')],
            readingBytesList: [textEncoder.encode('しゅうふく')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await writerStore._closeAllWritables();
        const indexFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        if (typeof indexFileName !== 'string') { throw new Error('Expected authoritative container'); }
        const indexBytes = fileBytesByName.get(indexFileName);
        if (typeof indexBytes === 'undefined') { throw new Error('Expected authoritative bytes'); }
        const indexView = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
        const derivedOffset = 40 + 40 + 16 + indexView.getUint32(40 + 20, true);
        indexBytes[derivedOffset + 8] ^= 0xff;
        const damagedBytes = new Uint8Array(indexBytes);

        failRepairWrite = true;
        const interruptedStore = new TermRecordOpfsStore();
        Reflect.set(interruptedStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await interruptedStore._loadShardFiles(false);
        await interruptedStore.ensureDictionariesLoaded([dictionaryName]);
        expect(fileBytesByName.get(indexFileName)).toStrictEqual(damagedBytes);
        expect(interruptedStore.getDictionaryHealth(dictionaryName).status).toBe('temporarilyUnavailable');

        failRepairWrite = false;
        const retryStore = new TermRecordOpfsStore();
        Reflect.set(retryStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await retryStore._loadShardFiles(false);
        await retryStore.ensureDictionariesLoaded([dictionaryName]);
        expect(retryStore.findTermIds(dictionaryName, '修復', 'expression')).toHaveLength(1);
        expect(retryStore.getDictionaryHealth(dictionaryName)).toEqual({status: 'available', reason: null});
    });

    test.each(['quarantine', 'mutation'])('superseded derived repair aborts before publishing its staged sidecar (%s)', async (supersession) => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Superseded derived repair';
        const fileBytesByName = new Map();
        const writeGate = {
            enabled: false,
            entered: /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers()),
            resume: /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers()),
        };
        const abortGate = {
            entered: /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers()),
            resume: /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers()),
        };
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            beforeWrite: async (name) => {
                if (!writeGate.enabled || !name.endsWith('.mbti')) { return; }
                writeGate.entered.resolve();
                await writeGate.resume.promise;
            },
            onAbort: async () => {
                abortGate.entered.resolve();
                await abortGate.resume.promise;
            },
        });
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent({
            dictionary: dictionaryName,
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('世代')],
            readingBytesList: [textEncoder.encode('せだい')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await writerStore._closeAllWritables();

        const indexFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        if (typeof indexFileName !== 'string') { throw new Error('Expected authoritative container'); }
        const indexBytes = fileBytesByName.get(indexFileName);
        if (typeof indexBytes === 'undefined') { throw new Error('Expected authoritative bytes'); }
        const indexView = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
        const derivedOffset = 40 + 40 + 16 + indexView.getUint32(40 + 20, true);
        indexBytes[derivedOffset + 8] ^= 0xff;
        const damagedBytes = new Uint8Array(indexBytes);

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        writeGate.enabled = true;
        const repair = readerStore._tryRepairPersistentDictionaryIndex(dictionaryName);
        await writeGate.entered.promise;
        const mutationCallback = vi.fn(async () => {
            expect(fileBytesByName.get(indexFileName)).toStrictEqual(damagedBytes);
            expect(Reflect.get(readerStore, '_persistentIndexRepairPromiseByDictionary').size).toBe(0);
        });
        let mutation = Promise.resolve();
        if (supersession === 'quarantine') {
            readerStore.markDictionaryReimportRequired(dictionaryName, 'Newer quarantine');
        } else {
            mutation = readerStore._runExclusiveStorageMutation(mutationCallback);
        }
        try {
            await Promise.resolve();
            expect(mutationCallback).not.toHaveBeenCalled();
            writeGate.resume.resolve();
            await abortGate.entered.promise;
            expect(mutationCallback).not.toHaveBeenCalled();
            expect(Reflect.get(readerStore, '_persistentIndexRepairPromiseByDictionary').size).toBe(1);
            expect(fileBytesByName.get(indexFileName)).toStrictEqual(damagedBytes);
        } finally {
            writeGate.resume.resolve();
            abortGate.resume.resolve();
            await Promise.all([repair, mutation, readerStore._awaitPersistentIndexRepairs()]);
        }

        await expect(repair).resolves.toBe(false);
        expect(fileBytesByName.get(indexFileName)).toStrictEqual(damagedBytes);
        if (supersession === 'quarantine') {
            expect(readerStore.getDictionaryHealth(dictionaryName)).toEqual({
                status: 'reimportRequired',
                reason: 'Newer quarantine',
            });
        } else {
            expect(mutationCallback).toHaveBeenCalledTimes(1);
            expect(readerStore.getDictionaryHealth(dictionaryName).status).toBe('repairPending');
            expect(readerStore.isDictionaryAvailable(dictionaryName)).toBe(false);
        }
    });

    test.each(/** @type {const} */ (['close', 'abort']))('reset joins a derived repair through late %s settlement before removing storage', async (phase) => {
        const dictionaryName = `Reset during repair ${phase}`;
        const fileBytesByName = new Map();
        const entered = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
        const resume = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
        const abortEntered = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
        const abortResume = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
        let enabled = false;
        let paused = false;
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {
            beforeWrite: async (name) => {
                if (!enabled || paused || phase !== 'abort' || !name.endsWith('.mbti')) { return; }
                paused = true;
                entered.resolve();
                await resume.promise;
            },
            beforeClose: async (name) => {
                if (!enabled || paused || phase !== 'close' || !name.endsWith('.mbti')) { return; }
                paused = true;
                entered.resolve();
                await resume.promise;
            },
            onAbort: async () => {
                if (!enabled || phase !== 'abort') { return; }
                abortEntered.resolve();
                await abortResume.promise;
            },
        });
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        const encoder = new TextEncoder();
        await writerStore.appendBatchFromArtifactChunkResolvedContent({
            dictionary: dictionaryName,
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [encoder.encode('世代')],
            readingBytesList: [encoder.encode('せだい')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await writerStore._closeAllWritables();
        const indexFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        if (typeof indexFileName !== 'string') { throw new Error('Expected authoritative container'); }
        const indexBytes = fileBytesByName.get(indexFileName);
        if (typeof indexBytes === 'undefined') { throw new Error('Expected authoritative bytes'); }
        const indexView = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
        const derivedOffset = 40 + 40 + 16 + indexView.getUint32(40 + 20, true);
        indexBytes[derivedOffset + 8] ^= 0xff;

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        const remove = vi.spyOn(readerStore, '_removeStorageFileOrTruncate');
        enabled = true;
        const repair = readerStore._tryRepairPersistentDictionaryIndex(dictionaryName);
        await entered.promise;
        let resetSettled = false;
        const reset = readerStore.reset();
        const resetObserved = reset.then(
            () => { resetSettled = true; },
            () => { resetSettled = true; },
        );
        let settledWhileOwned = false;
        let removalsWhileOwned = 0;
        try {
            // The fixed owner cancels immediately and joins the repair. The old
            // reset instead finishes deletion while that writer is still alive.
            await vi.waitFor(() => {
                const control = Reflect.get(readerStore, '_persistentIndexRepairControlByDictionary').get(dictionaryName);
                expect(resetSettled || control?.cancelled === true).toBe(true);
            });
            if (phase === 'abort') {
                resume.resolve();
                await abortEntered.promise;
            }
            settledWhileOwned = resetSettled;
            removalsWhileOwned = remove.mock.calls.length;
        } finally {
            resume.resolve();
            abortResume.resolve();
            await Promise.allSettled([repair, reset, resetObserved]);
        }

        await expect(reset).resolves.toBeUndefined();
        await expect(repair).resolves.toBe(false);
        expect(settledWhileOwned).toBe(false);
        expect(removalsWhileOwned).toBe(0);
        expect(fileBytesByName.size).toBe(0);
        expect(readerStore.getShardFileNames()).toEqual([]);
        expect(Reflect.get(readerStore, '_persistentIndexRepairPromiseByDictionary').size).toBe(0);
        expect(Reflect.get(readerStore, '_persistentIndexRepairControlByDictionary').size).toBe(0);
        expect(readerStore.size).toBe(0);
    });

    test('requires reimport when the authoritative container is missing', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Missing authoritative container';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent({
            dictionary: dictionaryName,
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('喪失')],
            readingBytesList: [textEncoder.encode('そうしつ')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await writerStore._closeAllWritables();
        const indexFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        if (typeof indexFileName !== 'string') { throw new Error('Expected authoritative container'); }
        fileBytesByName.delete(indexFileName);

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);

        expect(readerStore.findTermIds(dictionaryName, '喪失', 'expression')).toEqual([]);
        expect(readerStore.getDictionaryHealth(dictionaryName).status).toBe('reimportRequired');
    });

    test('requires reimport for a truncated authoritative container', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Truncated fallback shard';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 2,
                expressionBytesList: ['食う', '飲む'].map((value) => textEncoder.encode(value)),
                readingBytesList: ['くう', 'のむ'].map((value) => textEncoder.encode(value)),
                readingEqualsExpressionList: new Uint8Array([0, 0]),
                scoreList: new Int32Array([1, 2]),
                sequenceList: new Int32Array([10, 20]),
            },
            [0, 16],
            [16, 16],
            'raw',
        );
        await writerStore._closeAllWritables();

        const shardFileName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbtr'));
        const indexFileName = `${shardFileName}.mbti`;
        const indexBytes = fileBytesByName.get(indexFileName);
        expect(indexBytes).toBeDefined();
        fileBytesByName.set(
            indexFileName,
            /** @type {Uint8Array} */ (indexBytes).slice(0, -1),
        );

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);

        expect(Reflect.get(readerStore, '_recordsById').size).toBe(0);
        expect(readerStore.getDictionaryHealth(dictionaryName).status).toBe('reimportRequired');
    });

    test('renames persistent index sidecars and preserves cold random lookup', async () => {
        const textEncoder = new TextEncoder();
        const fromName = 'JMdict [update-staging test]';
        const toName = 'JMdict';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: fromName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 2,
                expressionBytesList: ['食う', '飲む'].map((value) => textEncoder.encode(value)),
                readingBytesList: ['くう', 'のむ'].map((value) => textEncoder.encode(value)),
                readingEqualsExpressionList: new Uint8Array([0, 0]),
                scoreList: new Int32Array([1, 2]),
                sequenceList: new Int32Array([10, 20]),
            },
            [0x100000000, 0x100000010],
            [16, 16],
            'raw',
        );
        await writerStore._closeAllWritables();

        await expect(writerStore.replaceDictionaryName(fromName, toName)).resolves.toBe(2);
        expect([...fileBytesByName.keys()].some((name) => name.includes(encodeURIComponent(fromName)))).toBe(false);
        expect([...fileBytesByName.keys()].some((name) => name.endsWith('.mbti'))).toBe(true);

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([toName]);
        const matchingId = readerStore.findTermIds(toName, '飲む', 'expression')[0] ?? -1;
        expect(Reflect.get(readerStore, '_recordsById').size).toBe(0);
        expect((await readerStore.getByIdsAsync([matchingId])).get(matchingId)).toMatchObject({
            dictionary: toName,
            expression: '飲む',
            entryContentOffset: 0x100000010,
        });
    });

    test('does not rename a descriptor without its authoritative container', async () => {
        const textEncoder = new TextEncoder();
        const fromName = 'JMdict [update-staging unreadable]';
        const toName = 'JMdict';
        const fileBytesByName = new Map();
        const getFileFailures = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName, {getFileFailures});
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await store.appendBatchFromArtifactChunkResolvedContent({
            dictionary: fromName,
            dictionaryTotalRows: 1_000_000,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('安全')],
            readingBytesList: [textEncoder.encode('あんぜん')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await store._closeAllWritables();
        await expect(store._tryLoadPersistentDictionaryIndex(fromName)).resolves.toBe(true);

        const sourceIndexName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        if (typeof sourceIndexName !== 'string') { throw new Error('Expected authoritative container'); }
        const sourceBytes = new Uint8Array(/** @type {Uint8Array} */ (fileBytesByName.get(sourceIndexName)));
        getFileFailures.set(sourceIndexName, 1);

        await expect(store.replaceDictionaryName(fromName, toName)).rejects.toThrow(
            'Cannot read authoritative source container during dictionary rename',
        );
        expect(fileBytesByName.get(sourceIndexName)).toStrictEqual(sourceBytes);
        const targetDescriptorName = store._getShardSegmentFileName(toName, 'raw', 0);
        expect(fileBytesByName.has(targetDescriptorName)).toBe(false);
        expect(fileBytesByName.has(`${targetDescriptorName}.mbti`)).toBe(false);
    });

    test('does not use materialized records to rename a corrupt authoritative container', async () => {
        const textEncoder = new TextEncoder();
        const fromName = 'JMdict [update-staging corrupt]';
        const toName = 'JMdict';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await store.appendBatchFromArtifactChunkResolvedContent({
            dictionary: fromName,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('壊れる')],
            readingBytesList: [textEncoder.encode('こわれる')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await store._closeAllWritables();
        expect(Reflect.get(store, '_recordsById').size).toBe(1);

        const sourceIndexName = [...fileBytesByName.keys()].find((name) => name.endsWith('.mbti'));
        if (typeof sourceIndexName !== 'string') { throw new Error('Expected authoritative container'); }
        const sourceBytes = fileBytesByName.get(sourceIndexName);
        if (typeof sourceBytes === 'undefined') { throw new Error('Expected authoritative bytes'); }
        sourceBytes[sourceBytes.byteLength - 1] ^= 0xff;

        await expect(store.replaceDictionaryName(fromName, toName)).rejects.toThrow(
            'Cannot rename dictionary with unreadable authoritative term records',
        );
        const targetDescriptorName = store._getShardSegmentFileName(toName, 'raw', 0);
        expect(fileBytesByName.has(targetDescriptorName)).toBe(false);
        expect(fileBytesByName.has(`${targetDescriptorName}.mbti`)).toBe(false);
        expect(store.getDictionaryHealth(fromName).status).toBe('reimportRequired');
    });

    test('persists imported strings before releasing the owned preinterned buffer', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'JMdict';
        const expressionBytes = textEncoder.encode('暗記');
        const readingBytes = textEncoder.encode('あんき');
        const builder = createTermRecordPreinternedPlanBuilder(2);
        const expressionIndex = builder.internStringBytes(expressionBytes);
        const readingIndex = builder.internStringBytes(readingBytes);
        const plan = builder.buildPlan([expressionIndex], [readingIndex]);
        plan.stringOffsets = void 0;
        const fileBytesByName = new Map();
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', createFakeDirectoryHandle(fileBytesByName));

        await store.beginImportSession();
        await store.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1,
                rowCount: 1,
                expressionBytesList: [expressionBytes],
                readingBytesList: [readingBytes],
                readingEqualsExpressionList: new Uint8Array([0]),
                scoreList: new Int32Array([1]),
                sequenceList: new Int32Array([10]),
                termRecordPreinternedPlan: plan,
            },
            [0],
            [64],
            'raw',
        );
        expressionBytes.fill(0);
        readingBytes.fill(0);
        expect(Reflect.get(store, '_recordsById').size).toBe(0);
        await store.endImportSession();
        await store.ensureDictionariesLoaded([dictionaryName]);

        const id = store.findTermIds(dictionaryName, '暗記', 'expression')[0] ?? -1;
        const record = (await store.getByIdsAsync([id])).get(id);
        expect(record).toMatchObject({expression: '暗記', reading: 'あんき'});
    });

    test('round-trips preinterned artifact chunk records through direct authoritative encoding', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Jitendex.org [2026-04-04]';
        const expression0 = textEncoder.encode('為る');
        const reading0 = textEncoder.encode('する');
        const expression1 = textEncoder.encode('食べる');
        const reading1 = textEncoder.encode('たべる');
        const stringsBuffer = new Uint8Array(expression0.byteLength + reading0.byteLength + expression1.byteLength + reading1.byteLength);
        let cursor = 0;
        for (const bytes of [expression0, reading0, expression1, reading1]) {
            stringsBuffer.set(bytes, cursor);
            cursor += bytes.byteLength;
        }
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);
        const preinternedPlan = {
            stringLengths: Uint16Array.from([expression0.byteLength, reading0.byteLength, expression1.byteLength, reading1.byteLength]),
            stringsBuffer,
            expressionIndexes: Uint32Array.from([0, 2]),
            readingIndexes: Uint32Array.from([1, 3]),
        };

        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        const chunk = {
            dictionary: dictionaryName,
            rowCount: 2,
            expressionBytesList: [expression0, expression1],
            readingBytesList: [reading0, reading1],
            readingEqualsExpressionList: new Uint8Array([0, 0]),
            scoreList: new Int32Array([10, 20]),
            sequenceList: new Int32Array([100, 200]),
            termRecordPreinternedPlan: preinternedPlan,
        };
        const prepared = writerStore.prepareArtifactChunkLookupIndexes(chunk);
        expect(prepared?.indexes.size).toBe(1);

        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                ...chunk,
                preparedLookupIndexes: prepared?.indexes,
            },
            [16, 128],
            [64, 256],
            'raw',
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(true);

        const index = readerStore.getDictionaryIndex(dictionaryName);
        const firstRecord = readerStore.getById(index.expression.get('為る')?.[0] ?? -1);
        const secondRecord = readerStore.getById(index.reading.get('たべる')?.[0] ?? -1);
        expect(firstRecord).toMatchObject({expression: '為る', reading: 'する', entryContentOffset: 16, entryContentLength: 64, score: 10, sequence: 100});
        expect(secondRecord).toMatchObject({expression: '食べる', reading: 'たべる', entryContentOffset: 128, entryContentLength: 256, score: 20, sequence: 200});
    });

    test('prepares whole-chunk indexes without unused empty reading sentinels', () => {
        const expressionBytes = new TextEncoder().encode('term');
        const store = new TermRecordOpfsStore();
        const prepared = store.prepareArtifactChunkLookupIndexes({
            rowCount: 1,
            readingEqualsExpressionList: new Uint8Array([1]),
            sequenceList: new Int32Array([-1]),
            termRecordPreinternedPlan: {
                stringLengths: Uint16Array.from([expressionBytes.byteLength, 0]),
                stringOffsets: Uint32Array.from([0, expressionBytes.byteLength]),
                stringsBuffer: expressionBytes,
                expressionIndexes: Uint32Array.from([0]),
                readingIndexes: Uint32Array.from([1]),
            },
        });

        expect(prepared).not.toBeNull();
        const plan = prepared?.indexes.get('0:1')?.preinternedPlan;
        expect(plan?.stringLengths).toStrictEqual(Uint16Array.from([expressionBytes.byteLength]));
        expect(plan?.expressionIndexes).toStrictEqual(Uint32Array.from([0]));
        expect(plan?.readingIndexes).toStrictEqual(Uint32Array.from([0]));
    });

    test('splits compact artifact indexes at 30K rows and remaps only referenced strings', async () => {
        const textEncoder = new TextEncoder();
        const textDecoder = new TextDecoder();
        const firstExpression = textEncoder.encode('共通語');
        const firstReading = textEncoder.encode('きょうつうご');
        const finalExpression = textEncoder.encode('終端語');
        const finalReading = textEncoder.encode('しゅうたんご');
        const stringBytes = [firstExpression, firstReading, finalExpression, finalReading];
        const stringsBuffer = new Uint8Array(stringBytes.reduce((sum, bytes) => sum + bytes.byteLength, 0));
        const stringLengths = new Uint16Array(stringBytes.length);
        const stringOffsets = new Uint32Array(stringBytes.length);
        let stringCursor = 0;
        for (let i = 0; i < stringBytes.length; ++i) {
            stringOffsets[i] = stringCursor;
            stringLengths[i] = stringBytes[i].byteLength;
            stringsBuffer.set(stringBytes[i], stringCursor);
            stringCursor += stringBytes[i].byteLength;
        }

        const rowCount = 30_001;
        const expressionIndexes = new Uint32Array(rowCount);
        const readingIndexes = new Uint32Array(rowCount);
        readingIndexes.fill(1);
        expressionIndexes[rowCount - 1] = 2;
        readingIndexes[rowCount - 1] = 3;
        const expressionBytesList = new Array(rowCount).fill(firstExpression);
        const readingBytesList = new Array(rowCount).fill(firstReading);
        expressionBytesList[rowCount - 1] = finalExpression;
        readingBytesList[rowCount - 1] = finalReading;

        const store = new TermRecordOpfsStore();
        /** @type {Array<import('../ext/js/dictionary/term-record-preinterned-plan.js').PreinternedTermRecordPlan|null>} */
        const encodedPlans = [];
        /** @type {number[]} */
        const encodedRowCounts = [];
        vi.spyOn(store, '_encodeArtifactChunkRecords').mockImplementation(async (chunk, _offsets, _lengths, plan) => {
            encodedRowCounts.push(chunk.rowCount);
            encodedPlans.push(plan ?? null);
            return {
                contentOffsetBase: 0,
                lookupIndexBytes: new Uint8Array([2]),
                recordFields: new Uint8Array(chunk.rowCount * 12),
                recordFieldsFormat: 1,
                validationMs: 0,
                recordFieldEncodeMs: 0,
                lookupIndexEncodeMs: 0,
            };
        });
        vi.spyOn(store, '_appendEncodedChunk').mockResolvedValue();

        const shardState = /** @type {Parameters<TermRecordOpfsStore['_encodeAndAppendArtifactChunkForState']>[0]} */ ({});
        await store._encodeAndAppendArtifactChunkForState(
            shardState,
            {
                dictionary: 'Compact split test',
                rowCount,
                expressionBytesList,
                readingBytesList,
                readingEqualsExpressionList: new Uint8Array(rowCount),
                scoreList: new Int32Array(rowCount),
                sequenceList: new Int32Array(rowCount),
                fixedContentOffsetBase: 0,
                fixedContentLength: 16,
            },
            1,
            new Uint32Array(0),
            new Uint32Array(0),
            {
                stringLengths,
                stringOffsets,
                stringsBuffer,
                expressionIndexes,
                readingIndexes,
            },
        );

        expect(store._encodeArtifactChunkRecords).toHaveBeenCalledTimes(2);
        expect(store._appendEncodedChunk).toHaveBeenCalledTimes(2);
        expect(encodedRowCounts).toStrictEqual([30_000, 1]);
        expect(encodedPlans.map((plan) => plan?.stringLengths.length)).toStrictEqual([2, 2]);
        const firstPlan = encodedPlans[0];
        const finalPlan = encodedPlans[1];
        if (firstPlan === null || typeof firstPlan === 'undefined' || finalPlan === null || typeof finalPlan === 'undefined') {
            throw new Error('Expected compact preinterned plans for both artifact runs');
        }
        /**
         * @param {import('../ext/js/dictionary/term-record-preinterned-plan.js').PreinternedTermRecordPlan} plan
         * @returns {string[]}
         */
        const decodePlanStrings = (plan) => {
            if (!(plan.stringOffsets instanceof Uint32Array)) {
                throw new Error('Expected compact plan string offsets');
            }
            const offsets = plan.stringOffsets;
            return [...plan.stringLengths].map((length, index) => {
                const offset = offsets[index];
                return textDecoder.decode(plan.stringsBuffer.subarray(offset, offset + length));
            });
        };
        expect(decodePlanStrings(firstPlan)).toStrictEqual(['共通語', 'きょうつうご']);
        expect(decodePlanStrings(finalPlan)).toStrictEqual(['終端語', 'しゅうたんご']);
        expect([...finalPlan.expressionIndexes]).toStrictEqual([0]);
        expect([...finalPlan.readingIndexes]).toStrictEqual([1]);
        const compactionRemap = Reflect.get(store, '_preinternedCompactionRemap');
        expect(compactionRemap).toBeInstanceOf(Uint32Array);
        expect([...compactionRemap]).toStrictEqual(new Array(stringLengths.length).fill(0));
        await store.endImportSession();
        expect(Reflect.get(store, '_preinternedCompactionRemap')).toHaveLength(0);
    });

    test('keeps a prepared whole-chunk record and lookup segment beyond 30K rows', async () => {
        const rowCount = 30_001;
        const expressionBytes = new TextEncoder().encode('共通語');
        const plan = {
            stringLengths: Uint16Array.of(expressionBytes.byteLength),
            stringOffsets: Uint32Array.of(0),
            stringsBuffer: expressionBytes,
            expressionIndexes: new Uint32Array(rowCount),
            readingIndexes: new Uint32Array(rowCount),
        };
        const chunk = {
            dictionary: 'Prepared whole chunk test',
            rowCount,
            expressionBytesList: new Array(rowCount).fill(expressionBytes),
            readingBytesList: new Array(rowCount).fill(expressionBytes),
            readingEqualsExpressionList: new Uint8Array(rowCount).fill(1),
            scoreList: new Int32Array(rowCount),
            sequenceList: new Int32Array(rowCount).fill(-1),
            fixedContentOffsetBase: 0,
            fixedContentLength: 16,
            termRecordPreinternedPlan: plan,
        };
        const store = new TermRecordOpfsStore();
        const prepared = store.prepareArtifactChunkLookupIndexes(chunk);
        /** @type {number[]} */
        const encodedRowCounts = [];
        vi.spyOn(store, '_encodeArtifactChunkRecords').mockImplementation(async (runChunk) => {
            encodedRowCounts.push(runChunk.rowCount);
            return {
                contentOffsetBase: 0,
                lookupIndexBytes: new Uint8Array([2]),
                recordFields: new Uint8Array(runChunk.rowCount * 12),
                recordFieldsFormat: 1,
                validationMs: 0,
                recordFieldEncodeMs: 0,
                lookupIndexEncodeMs: 0,
            };
        });
        vi.spyOn(store, '_appendEncodedChunk').mockResolvedValue();

        await store._encodeAndAppendArtifactChunkForState(
            /** @type {Parameters<TermRecordOpfsStore['_encodeAndAppendArtifactChunkForState']>[0]} */ ({}),
            chunk,
            1,
            new Uint32Array(0),
            new Uint32Array(0),
            plan,
            'raw',
            prepared?.indexes,
        );

        expect(prepared?.indexes.size).toBe(1);
        expect(encodedRowCounts).toStrictEqual([rowCount]);
        expect(store._appendEncodedChunk).toHaveBeenCalledTimes(1);
    });

    test('round-trips fixed-span preinterned artifact chunk records without content offset arrays', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'VNDB Characters by Bee';
        const expression0 = textEncoder.encode('春日野穹');
        const reading0 = textEncoder.encode('かすがのそら');
        const expression1 = textEncoder.encode('遠野美凪');
        const reading1 = textEncoder.encode('とおのみなぎ');
        const stringsBuffer = new Uint8Array(expression0.byteLength + reading0.byteLength + expression1.byteLength + reading1.byteLength);
        let cursor = 0;
        for (const bytes of [expression0, reading0, expression1, reading1]) {
            stringsBuffer.set(bytes, cursor);
            cursor += bytes.byteLength;
        }
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);

        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 2,
                expressionBytesList: [expression0, expression1],
                readingBytesList: [reading0, reading1],
                readingEqualsExpressionList: new Uint8Array([0, 0]),
                scoreList: new Int32Array([30, 40]),
                sequenceList: new Int32Array([300, 400]),
                fixedContentOffsetBase: 1024,
                fixedContentLength: 32,
                termRecordPreinternedPlan: {
                    stringLengths: Uint16Array.from([expression0.byteLength, reading0.byteLength, expression1.byteLength, reading1.byteLength]),
                    stringsBuffer,
                    expressionIndexes: Uint32Array.from([0, 2]),
                    readingIndexes: Uint32Array.from([1, 3]),
                },
            },
            new Uint32Array(0),
            new Uint32Array(0),
            RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME,
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(true);

        const index = readerStore.getDictionaryIndex(dictionaryName);
        const firstRecord = readerStore.getById(index.expression.get('春日野穹')?.[0] ?? -1);
        const secondRecord = readerStore.getById(index.reading.get('とおのみなぎ')?.[0] ?? -1);
        expect(firstRecord).toMatchObject({expression: '春日野穹', reading: 'かすがのそら', entryContentOffset: 1024, entryContentLength: 32, score: 30, sequence: 300});
        expect(secondRecord).toMatchObject({expression: '遠野美凪', reading: 'とおのみなぎ', entryContentOffset: 1056, entryContentLength: 32, score: 40, sequence: 400});
    });

    test('queries persistent suffix indexes without materializing Maps', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Jitendex.org [2026-04-04]';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);

        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: dictionaryName,
                dictionaryTotalRows: 1_000_000,
                rowCount: 2,
                expressionBytesList: [textEncoder.encode('食う'), textEncoder.encode('食べる')],
                readingBytesList: [textEncoder.encode('くう'), textEncoder.encode('たべる')],
                readingEqualsExpressionList: new Uint8Array([0, 0]),
                scoreList: new Int32Array([0, 0]),
                sequenceList: new Int32Array([1, 2]),
            },
            [0, 128],
            [128, 256],
            'raw',
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionaryName]);

        expect(Reflect.get(readerStore, '_indexByDictionary').has(dictionaryName)).toBe(false);
        expect(readerStore.findTermPrefixIdMatches(dictionaryName, 'う', 'expression', true)).toEqual([
            {id: 1, exact: false},
        ]);
        expect(readerStore.findTermPrefixIdMatches(dictionaryName, 'る', 'expression', true)).toEqual([
            {id: 2, exact: false},
        ]);
        expect(readerStore.findTermPrefixIdMatches(dictionaryName, 'う', 'reading', true)).toEqual([
            {id: 1, exact: false},
        ]);
        expect(readerStore.findTermPrefixIdMatches(dictionaryName, 'る', 'reading', true)).toEqual([
            {id: 2, exact: false},
        ]);
        expect(Reflect.get(readerStore, '_indexByDictionary').has(dictionaryName)).toBe(false);
    });

    test('preserves distinct byte-backed import rows when placeholder strings are empty', async () => {
        const textEncoder = new TextEncoder();
        const dictionaryName = 'Jitendex.org [2026-04-04]';
        const fileBytesByName = new Map();
        const recordsDirectoryHandle = createFakeDirectoryHandle(fileBytesByName);

        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);

        await writerStore.appendBatchFromResolvedImportTermEntries(
            [
                {
                    dictionary: dictionaryName,
                    expression: '',
                    reading: '',
                    expressionBytes: textEncoder.encode('食う'),
                    readingBytes: textEncoder.encode('くう'),
                    readingEqualsExpression: false,
                    expressionReverse: null,
                    readingReverse: null,
                    score: 0,
                    sequence: 1,
                },
                {
                    dictionary: dictionaryName,
                    expression: '',
                    reading: '',
                    expressionBytes: textEncoder.encode('食べる'),
                    readingBytes: textEncoder.encode('たべる'),
                    readingEqualsExpression: false,
                    expressionReverse: null,
                    readingReverse: null,
                    score: 0,
                    sequence: 2,
                },
            ],
            0,
            2,
            [0, 128],
            [128, 256],
            ['raw', 'raw'],
        );
        await writerStore._closeAllWritables();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', recordsDirectoryHandle);
        await readerStore._loadShardFiles(true);

        const index = readerStore.getDictionaryIndex(dictionaryName);
        expect(index.expression.get('食う')).toHaveLength(1);
        expect(index.expression.get('食べる')).toHaveLength(1);
        expect(index.reading.get('くう')).toHaveLength(1);
        expect(index.reading.get('たべる')).toHaveLength(1);

        const kuuRecord = readerStore.getById(index.expression.get('食う')?.[0] ?? -1);
        const taberuRecord = readerStore.getById(index.expression.get('食べる')?.[0] ?? -1);
        expect(kuuRecord?.expression).toBe('食う');
        expect(kuuRecord?.reading).toBe('くう');
        expect(taberuRecord?.expression).toBe('食べる');
        expect(taberuRecord?.reading).toBe('たべる');
    });
});


describe('TermRecordOpfsStore string decoding buffer ownership', () => {
    for (const shared of [false, true]) {
        test(`decodes an offset string from ${shared ? 'shared' : 'ordinary'} bytes`, () => {
            const buffer = shared ? new SharedArrayBuffer(64) : new ArrayBuffer(64);
            const bytes = new Uint8Array(buffer, 3, 40);
            const text = new TextEncoder().encode('日本語🙂');
            bytes.fill(65);
            bytes.set(text, 7);
            const store = new TermRecordOpfsStore();
            const decoder = new TextDecoder();
            const decode = vi.fn((/** @type {Uint8Array} */ input) => {
                // Node accepts shared views; enforce the stricter browser API contract.
                expect(input.buffer).toBeInstanceOf(ArrayBuffer);
                expect(input.byteLength).toBe(text.byteLength);
                if (!shared) { expect(input.buffer).toBe(buffer); }
                return decoder.decode(input);
            });
            Reflect.set(store, '_textDecoder', {decode});
            expect(store._decodeString(bytes, 7, text.byteLength)).toBe('日本語🙂');
            expect(store._decodeString(bytes, 0, 0)).toBe('');
            expect(decode).toHaveBeenCalledOnce();
        });
    }
});


describe('TermRecordOpfsStore preserves length-delimited Unicode fields', () => {
    for (const artifact of [false, true]) {
        for (const repair of [false, true]) {
            test(`leading U+FEFF survives artifact=${artifact}, repair=${repair}`, async () => {
                /** @type {Map<string, Uint8Array>} */
                const files = new Map();
                const directory = createFakeDirectoryHandle(files);
                const writer = new TermRecordOpfsStore();
                writer._recordsDirectoryHandle = directory;
                const expressions = ['猫', '\ufeff猫', '\ufeff\ufeff猫', '猫\ufeff', '\0猫', '𠮷', 'e\u0301', 'é'];
                const readings = ['ねこ', '\ufeffねこ', '\ufeff\ufeffねこ', 'ねこ\ufeff', '\0ねこ', 'よし', 'e\u0301', 'é'];
                const offsets = expressions.map((_, i) => i * 16);
                const lengths = expressions.map(() => 8);
                await writer.beginImportSession();
                if (artifact) {
                    const encoder = new TextEncoder();
                    await writer.appendBatchFromArtifactChunkResolvedContent({
                        dictionary: 'Unicode',
                        rowCount: expressions.length,
                        dictionaryTotalRows: expressions.length,
                        expressionBytesList: expressions.map((value) => encoder.encode(value)),
                        readingBytesList: readings.map((value) => encoder.encode(value)),
                        readingEqualsExpressionList: readings.map((value, i) => value === expressions[i]),
                        scoreList: new Int32Array(expressions.length).fill(1),
                        sequenceList: Int32Array.from(expressions, (_, i) => i),
                    }, offsets, lengths, 'raw');
                } else {
                    await writer.appendBatch(expressions.map((expression, i) => ({
                        dictionary: 'Unicode',
                        expression,
                        reading: readings[i],
                        expressionReverse: null,
                        readingReverse: null,
                        entryContentOffset: offsets[i],
                        entryContentLength: lengths[i],
                        entryContentDictName: 'raw',
                        score: 1,
                        sequence: i,
                    })));
                }
                await writer.endImportSession();
                const original = new Map([...files].map(([name, bytes]) => [name, Uint8Array.from(bytes)]));
                assert.ok(original.size > 0);
                if (repair) {
                    const indexBytes = [...files].find(([name]) => name.endsWith('.mbti'))?.[1];
                    assert.ok(indexBytes);
                    const view = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
                    // Existing authoritative-container/derived-index layout.
                    const derivedOffset = 40 + 40 + 16 + view.getUint32(40 + 20, true);
                    indexBytes[derivedOffset + 8] ^= 0xff;
                }
                const reader = new TermRecordOpfsStore();
                reader._recordsDirectoryHandle = directory;
                await reader._loadShardFiles(false);
                await reader.ensureDictionariesLoaded(['Unicode']);
                const ids = expressions.map((_, i) => i + 1);
                const records = await reader.getByIdsAsync(ids);
                assert.equal(records.size, expressions.length);
                assert.deepEqual(ids.map((id) => records.get(id)?.expression), expressions);
                assert.deepEqual(ids.map((id) => records.get(id)?.reading), readings);
                for (const [i, id] of ids.entries()) {
                    assert.equal(records.get(id)?.dictionary, 'Unicode');
                    assert.deepEqual(reader.findTermIds('Unicode', expressions[i], 'expression'), [id]);
                    assert.deepEqual(reader.findTermIds('Unicode', readings[i], 'reading'), readings[i] === expressions[i] ? [] : [id]);
                }
                // Reading and deterministic index repair do not rewrite field bytes.
                assert.deepEqual(files, original);
            });
        }
    }
    for (const shared of [false, true]) {
        test(`field subviews retain leading U+FEFF, shared=${shared}`, () => {
            const value = '\ufeff\ufeff猫\0𠮷';
            const encoded = new TextEncoder().encode(value);
            const buffer = shared ? new SharedArrayBuffer(encoded.length + 10) : new ArrayBuffer(encoded.length + 10);
            const bytes = new Uint8Array(buffer, 2, encoded.length + 6);
            bytes.fill(0x78);
            bytes.set(encoded, 3);
            assert.equal(new TermRecordOpfsStore()._decodeString(bytes, 3, encoded.length), value);
        });
    }
});


/**
 * @param {Uint8Array} payload
 * @returns {import('../ext/js/dictionary/term-lookup-index.js').NativeTermLookupEncodingProof}
 */
function nativeProof(payload) {
    const {base, derived} = splitPersistedTermLookupIndex(payload);
    return {
        baseLength: base.byteLength,
        derivedLength: derived.byteLength,
        baseHash: hashTermLookupKeyBytes(base),
        derivedHash: hashTermLookupKeyBytes(derived),
    };
}

describe('TermRecordOpfsStore query-scoped exact reads', () => {
    /**
     * @param {{fileFactory?: (name: string, bytes: Uint8Array) => File|null, beforeClose?: (name: string) => void, onGetFile?: (name: string) => void, finish?: boolean, sourceBytes?: number}} [options]
     * @returns {Promise<{dictionaryName: string, store: TermRecordOpfsStore, files: Map<string, Uint8Array>}>}
     */
    async function importFixture({fileFactory = () => null, beforeClose = () => {}, onGetFile = () => {}, finish = true, sourceBytes = 128 * 1024 * 1024} = {}) {
        const dictionaryName = 'Scoped';
        /** @type {Map<string, Uint8Array>} */
        const files = new Map();
        const store = new TermRecordOpfsStore();
        store._recordsDirectoryHandle = createFakeDirectoryHandle(files, {fileFactory, beforeClose, onGetFile});
        store.setRawTermBankSourceBytes(sourceBytes);
        await store.beginImportSession();
        for (const [i, expression, reading] of /** @type {const} */ ([[0, '猫', 'ねこ'], [1, '犬', 'いぬ']])) {
            await store.appendBatch([{
                dictionary: dictionaryName,
                expression,
                reading,
                expressionReverse: null,
                readingReverse: null,
                entryContentOffset: i * 8,
                entryContentLength: 8,
                entryContentDictName: 'raw',
                score: i,
                sequence: i,
            }]);
        }
        if (finish) { await store.endImportSession(); }
        return {dictionaryName, store, files};
    }

    /* eslint-disable @stylistic/semi */
    test('retains private encoder output through asynchronous writes and exact reads', async () => {
        const encode = vi.spyOn(TermRecordOpfsStore.prototype, '_createLookupIndexChunk')
        try {
            const {store, dictionaryName} = await importFixture({
                fileFactory: (name, bytes) => new File([bytes], name),
            })
            const originalChunks = encode.mock.results.map(({value}) => value)
            const route = store._exactLookupRoute
            if (route === null) { throw new Error('Expected retained route') }
            const cachedChunks = [...route.shards.values()].flatMap(({chunks}) => chunks)
            expect(cachedChunks).toHaveLength(originalChunks.length)
            for (const [i, chunk] of cachedChunks.entries()) { expect(chunk.bytes).toBe(originalChunks[i]) }
            store.publishExactLookupRoute(dictionaryName)
            const view = await store.prepareExactLookupView(dictionaryName, ['猫'])
            expect(view).not.toBeNull()
            expect(store.findTermIdMatchesForDictionaries([dictionaryName], '猫', view)).toEqual([{expression: [1], reading: []}])
        } finally {
            encode.mockRestore()
        }
    })
    /* eslint-enable @stylistic/semi */

    test('probes retained medium-source keys without building filters or conflating expression and reading', async () => {
        const {store, dictionaryName} = await importFixture({sourceBytes: 32 * 1024 * 1024});
        store.publishExactLookupRoute(dictionaryName);
        const route = store._exactLookupRoute;
        assert.ok(route);
        assert.equal(route.bytes, 0);
        assert.equal(route.chunkCount, 2);
        for (const shard of route.shards.values()) {
            assert.ok(shard.chunks.every(({filter, bytes}) => filter === null && bytes !== null));
        }
        const view = await store.prepareExactLookupView(dictionaryName, ['猫', 'ねこ', '𠮷']);
        assert.ok(view);
        assert.equal(view.chunks.length, 1);
        assert.deepEqual(store.findTermIdMatchesForDictionaries([dictionaryName], '猫', view), [{expression: [1], reading: []}]);
        assert.deepEqual(store.findTermIdMatchesForDictionaries([dictionaryName], 'ねこ', view), [{expression: [], reading: [1]}]);
        assert.deepEqual(store.findTermIdMatchesForDictionaries([dictionaryName], '𠮷', view), [{expression: [], reading: []}]);
        assert.equal(await store.prepareExactLookupView(dictionaryName, ['猫', '犬']), null);
        await store.ensureDictionariesLoaded([dictionaryName]);
        assert.deepEqual(store.findTermIds(dictionaryName, '猫', 'expression'), [1]);
        assert.deepEqual(store.findTermIds(dictionaryName, 'いぬ', 'reading'), [2]);
    });

    test('abandons a medium-source route rather than skipping an unretained chunk', async () => {
        const {store, dictionaryName} = await importFixture({sourceBytes: 32 * 1024 * 1024, finish: false});
        const route = store._exactLookupRoute;
        assert.ok(route);
        route.cachedBytes = 32 * 1024 * 1024;
        await store.appendBatch([{
            dictionary: dictionaryName,
            expression: '鳥',
            reading: 'とり',
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: 16,
            entryContentLength: 8,
            entryContentDictName: 'raw',
            score: 2,
            sequence: 2,
        }]);
        await store.endImportSession();
        store.publishExactLookupRoute(dictionaryName);
        assert.equal(store.getExactLookupRouteOwner(), null);
        assert.equal(await store.prepareExactLookupView(dictionaryName, ['鳥']), null);
        await store.ensureDictionariesLoaded([dictionaryName]);
        assert.deepEqual(store.findTermIds(dictionaryName, '鳥', 'expression'), [3]);
    });

    test('reuses retained route chunks for native File snapshots', async () => {
        const {store, dictionaryName} = await importFixture({
            fileFactory: (name, bytes) => new File([bytes], name),
        });
        store.publishExactLookupRoute(dictionaryName);
        const readRange = vi.spyOn(store, '_readFileRange');
        const view = await store.prepareExactLookupView(dictionaryName, ['猫']);
        assert.ok(view);
        assert.equal(
            readRange.mock.calls.filter(([file, start]) => file.name.endsWith('.mbti') && start >= 40).length,
            0,
        );
    });

    test.each([false, true])('rejects a posting changed after native emission before the writer copies it (copy: %s)', async (copy) => {
        const create = TermRecordOpfsStore.prototype._createLookupIndexChunk;
        let mutated = false;
        const hook = vi.spyOn(TermRecordOpfsStore.prototype, '_createLookupIndexChunk').mockImplementation(
            /**
             * @param {...any} args
             * @this {TermRecordOpfsStore}
             * @returns {ReturnType<typeof create>}
             */ function interceptChunkCreation(...args) {
                if (mutated) { return create.apply(this, /** @type {Parameters<typeof create>} */ (args)); }
                mutated = true;
                const encoded = args[3];
                const emitted = nativeProof(encoded);
                rememberNativeTermLookupEncoding(encoded, emitted);
                const originalIndex = parseChecksummedPersistedTermLookupIndex(encoded);
                // Mutate a posting without touching shape, key routing, or
                // framing. The proof and the writer must keep the old hash.
                originalIndex.expressionPostingRows[0] = 0xfffe;
                const delivered = copy ? new Uint8Array(encoded) : encoded;
                assert.throws(() => parseChecksummedPersistedTermLookupIndex(delivered));
                if (copy) { rememberNativeTermLookupEncoding(delivered, {...emitted}); }
                args[3] = delivered;
                const written = create.apply(this, /** @type {Parameters<typeof create>} */ (args));
                const header = new DataView(written.buffer, written.byteOffset, written.byteLength);
                assert.equal(header.getUint32(28, true), emitted.derivedHash);
                assert.notEqual(header.getUint32(28, true), nativeProof(delivered).derivedHash);
                return written;
            },
        );
        try {
            const {store, dictionaryName} = await importFixture({
                sourceBytes: 32 * 1024 * 1024,
                fileFactory: (name, bytes) => new File([bytes], name),
            });
            store.publishExactLookupRoute(dictionaryName);
            assert.equal(mutated, true);
            assert.equal(await store.prepareExactLookupView(dictionaryName, ['猫']), null);
            assert.equal(store.getExactLookupRouteOwner(), null);
        } finally {
            hook.mockRestore();
        }
    });

    test.each([
        {sourceBytes: 32 * 1024 * 1024, proofExpected: true},
        {sourceBytes: 256 * 1024 * 1024, proofExpected: true},
        {sourceBytes: 256 * 1024 * 1024, proofExpected: false, workerOwns: true},
        {sourceBytes: 1024 * 1024 * 1024, proofExpected: true},
    ])('rejects changed writer-owned bytes at source size $sourceBytes with proof=$proofExpected, worker=$workerOwns', async ({sourceBytes, proofExpected, workerOwns = false}) => {
        const create = TermRecordOpfsStore.prototype._createLookupIndexChunk;
        const hook = vi.spyOn(TermRecordOpfsStore.prototype, '_createLookupIndexChunk').mockImplementation(
            /**
             * @param {...any} args
             * @this {TermRecordOpfsStore}
             * @returns {ReturnType<typeof create>}
             */ function interceptChunkCreation(...args) {
                if (workerOwns) { this._importIndexWorkerPromise ??= Promise.resolve(null); }
                const proof = nativeProof(args[3]);
                rememberNativeTermLookupEncoding(args[3], proof);
                const output = create.apply(this, /** @type {Parameters<typeof create>} */ (args));
                const payload = output.subarray(40, 40 + args[3].byteLength);
                let validationCount = 0;
                parseChecksummedPersistedTermLookupIndex(
                    payload,
                    () => { ++validationCount; return false; },
                    {chunk: output, baseHash: proof.baseHash, derivedHash: proof.derivedHash},
                );
                expect(validationCount).toBe(proofExpected ? 0 : 1);
                return output;
            },
        );
        try {
            const {store, dictionaryName} = await importFixture({
                sourceBytes,
                fileFactory: (name, bytes) => new File([bytes], name),
            });
            store.publishExactLookupRoute(dictionaryName);
            const view = await store.prepareExactLookupView(dictionaryName, ['猫']);
            assert.ok(view);
            assert.deepEqual(store.findTermIdMatchesForDictionaries([dictionaryName], '猫', view), [{expression: [1], reading: []}]);

            const retained = [...(store._exactLookupRoute?.shards.values() ?? [])][0]?.chunks[0];
            assert.ok(retained?.bytes);
            const payload = retained.bytes.subarray(40, 40 + retained.payloadLength);
            const {derived} = splitPersistedTermLookupIndex(payload);
            derived[derived.length - 1] ^= 1;
            assert.equal(await store.prepareExactLookupView(dictionaryName, ['猫']), null);
            assert.equal(store.getExactLookupRouteOwner(), null);
            await store.ensureDictionariesLoaded([dictionaryName]);
            assert.deepEqual(store.findTermIds(dictionaryName, 'ねこ', 'reading'), [1]);
        } finally {
            hook.mockRestore();
        }
    });

    test('reuses the finalized sidecar handle while validating fresh snapshots', async () => {
        const snapshots = new Map();
        const {store, dictionaryName, files} = await importFixture({
            fileFactory: (name, bytes) => new File([bytes], name),
            onGetFile: (name) => snapshots.set(name, (snapshots.get(name) ?? 0) + 1),
        });
        store.publishExactLookupRoute(dictionaryName);
        const indexName = [...files.keys()].find((name) => name.endsWith('.mbti'));
        const recordName = [...files.keys()].find((name) => name.endsWith('.mbtr'));
        assert.ok(indexName);
        assert.ok(recordName);
        snapshots.clear();
        const directory = store._recordsDirectoryHandle;
        assert.ok(directory);
        const originalGetFileHandle = directory.getFileHandle.bind(directory);
        let indexDirectoryOpens = 0;
        directory.getFileHandle = async (name, options) => {
            if (name.endsWith('.mbti')) { ++indexDirectoryOpens; }
            return await originalGetFileHandle(name, options);
        };
        const view = await store.prepareExactLookupView(dictionaryName, ['猫']);
        assert.ok(view);
        assert.equal(indexDirectoryOpens, 0);
        assert.equal(snapshots.get(indexName), 1);
        assert.equal(snapshots.get(recordName), 1);
        assert.deepEqual(store.findTermIdMatchesForDictionaries([dictionaryName], '猫', view), [{expression: [1], reading: []}]);
    });

    test.each([32, 128])('rejects a recreated sidecar generation after a %s MiB import and recovers through the full reader', async (sourceMiB) => {
        const {store, dictionaryName, files} = await importFixture({
            fileFactory: (name, bytes) => new File([bytes], name),
            sourceBytes: sourceMiB * 1024 * 1024,
        });
        store.publishExactLookupRoute(dictionaryName);
        const indexName = [...files.keys()].find((name) => name.endsWith('.mbti'));
        const recordName = [...files.keys()].find((name) => name.endsWith('.mbtr'));
        assert.ok(indexName);
        assert.ok(recordName);
        const indexBytes = files.get(indexName);
        const recordBytes = files.get(recordName);
        assert.ok(indexBytes);
        assert.ok(recordBytes);
        const replacementGeneration = new Uint8Array(16).fill(0x5a);
        const replacementIndex = new Uint8Array(indexBytes);
        const replacementRecord = new Uint8Array(recordBytes);
        replacementIndex.set(replacementGeneration, 24);
        replacementRecord.set(replacementGeneration, 8);
        files.delete(indexName);
        files.delete(recordName);
        files.set(indexName, replacementIndex);
        files.set(recordName, replacementRecord);

        assert.equal(await store.prepareExactLookupView(dictionaryName, ['猫']), null);
        assert.equal(store.getExactLookupRouteOwner(), null);
        await store.ensureDictionariesLoaded([dictionaryName]);
        assert.deepEqual(store.findTermIds(dictionaryName, '猫', 'expression'), [1]);
    });

    test('does not retain or publish the sidecar handle when its writable close fails', async () => {
        const {store, dictionaryName} = await importFixture({
            finish: false,
            beforeClose: (name) => {
                if (name.endsWith('.mbti')) { throw new Error('Injected lookup-index close failure'); }
            },
        });
        await assert.rejects(store.endImportSession(), /Injected lookup-index close failure/);
        assert.equal(store.getExactLookupRouteOwner(), null);
        const route = store._exactLookupRoute;
        if (route !== null) {
            for (const shard of route.shards.values()) { assert.equal(shard.indexFileHandle, null); }
        }
    });

    test('falls back to ranged reads when routed chunk bodies are not retained', async () => {
        const {store, dictionaryName} = await importFixture({
            fileFactory: (name, bytes) => new File([bytes], name),
        });
        store.publishExactLookupRoute(dictionaryName);
        assert.ok(store._exactLookupRoute);
        for (const shard of store._exactLookupRoute.shards.values()) {
            for (const chunk of shard.chunks) {
                chunk.bytes = null;
            }
        }
        const readRange = vi.spyOn(store, '_readFileRange');
        const view = await store.prepareExactLookupView(dictionaryName, ['猫']);
        assert.ok(view);
        assert.ok(readRange.mock.calls.some(([file]) => file.name.endsWith('.mbti')));
    });

    test('keeps independent exact reads private until a full prefix load', async () => {
        const {store, dictionaryName} = await importFixture();
        assert.equal(await store.prepareExactLookupView(dictionaryName, ['猫']), null);
        store.publishExactLookupRoute(dictionaryName);
        assert.equal(await store.prepareExactLookupView(dictionaryName, ['猫', '犬']), null);
        const [cat, dog] = await Promise.all([
            store.prepareExactLookupView(dictionaryName, ['猫']),
            store.prepareExactLookupView(dictionaryName, ['いぬ']),
        ]);
        assert.ok(cat);
        assert.ok(dog);
        assert.deepEqual(store.findTermIdMatchesForDictionaries([dictionaryName], '猫', cat), [{expression: [1], reading: []}]);
        assert.deepEqual(store.findTermIdMatchesForDictionaries([dictionaryName], 'いぬ', dog), [{expression: [], reading: [2]}]);
        assert.equal((await store.getByIdsAsync([1], cat)).get(1)?.expression, '猫');
        assert.equal((await store.getByIdsAsync([2], dog)).get(2)?.expression, '犬');
        assert.equal(store.hasPersistentTermLookupIndex(dictionaryName), false);
        assert.equal(store.getById(1), undefined);

        await store.ensureDictionariesLoaded([dictionaryName]);
        assert.equal(store.hasPersistentTermLookupIndex(dictionaryName), true);
        assert.deepEqual(store.findTermPrefixIdMatches(dictionaryName, 'い', 'reading'), [{id: 2, exact: false}]);
        assert.equal(await store.prepareExactLookupView(dictionaryName, ['猫']), null);
        assert.equal(cat.isCurrent(), true);
        await store.deleteByDictionary(dictionaryName);
        assert.equal(cat.isCurrent(), false);
        assert.equal((await store.getByIdsAsync([1], cat)).size, 0);
    });

    test('rejects a changed index and declines to reuse its route', async () => {
        const {store, dictionaryName, files} = await importFixture();
        store.publishExactLookupRoute(dictionaryName);
        const indexName = [...files.keys()].find((name) => name.endsWith('.mbti'));
        assert.ok(indexName);
        const healthyBytes = files.get(indexName);
        assert.ok(healthyBytes);
        const damaged = new Uint8Array(healthyBytes);
        // First chunk's framed base payload after the two 40-byte headers.
        damaged[128] ^= 1;
        files.set(indexName, damaged);
        assert.equal(await store.prepareExactLookupView(dictionaryName, ['猫']), null);
        files.set(indexName, healthyBytes);
        assert.equal(await store.prepareExactLookupView(dictionaryName, ['猫']), null);

        const reopened = new TermRecordOpfsStore();
        reopened._recordsDirectoryHandle = createFakeDirectoryHandle(files);
        await reopened._loadShardFiles(false);
        assert.equal(await reopened.prepareExactLookupView(dictionaryName, ['猫']), null);
        await reopened.ensureDictionariesLoaded([dictionaryName]);
        assert.deepEqual(reopened.findTermIds(dictionaryName, '猫', 'expression'), [1]);
    });

    test('awaits freshHeaderFlushPromise before flushing or reopening writable shard', async () => {
        const store = new TermRecordOpfsStore();
        const headerBytes = new Uint8Array([1, 2, 3, 4]);
        /** @type {string[]} */
        const events = [];
        const createWritable = vi.fn(async () => {
            events.push('createWritable');
            return {
                seek: vi.fn(async () => {}),
                write: vi.fn(async () => { events.push('write'); }),
                close: vi.fn(async () => { events.push('close'); }),
            };
        });
        const fileHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({createWritable}));
        const state = store._createShardState('header-race.mbtr', fileHandle, 0, 'raw', 0);
        state.fileLength = headerBytes.byteLength;
        /** @type {() => void} */
        let releaseFlush = () => {};
        state.freshHeaderFlushPromise = new Promise((resolve) => {
            releaseFlush = () => {
                events.push('headerFlushFailed');
                state.pendingWriteChunks.unshift(headerBytes);
                state.pendingWriteBytes += headerBytes.byteLength;
                resolve();
            };
        });

        const flushPromise = Reflect.get(store, '_flushPendingWritesForShard').call(store, state);
        const reopenPromise = Reflect.get(store, '_reopenShardWritable').call(store, state, headerBytes.byteLength);
        await Promise.resolve();
        expect(createWritable).not.toHaveBeenCalled();
        releaseFlush();
        await Promise.all([flushPromise, reopenPromise]);
        expect(state.freshHeaderFlushPromise).toBeNull();
        expect(events).toContain('headerFlushFailed');
        expect(events.indexOf('headerFlushFailed')).toBeLessThan(events.indexOf('createWritable'));
        expect(events).toContain('write');

        // Second case: header flush succeeds with no pending writes -> finalize skips writable creation.
        const stateOk = store._createShardState('header-ok.mbtr', fileHandle, 0, 'raw', 0);
        createWritable.mockClear();
        /** @type {() => void} */
        let releaseOk = () => {};
        stateOk.freshHeaderFlushPromise = new Promise((resolve) => {
            releaseOk = () => {
                stateOk.freshHeaderFlushed = true;
                resolve();
            };
        });
        const finalizePromise = Reflect.get(store, '_finalizeShardWritable').call(store, stateOk);
        await Promise.resolve();
        expect(createWritable).not.toHaveBeenCalled();
        releaseOk();
        await finalizePromise;
        expect(stateOk.freshHeaderFlushPromise).toBeNull();
        expect(createWritable).not.toHaveBeenCalled();
    });
});

describe('TermRecordOpfsStore exact dictionary identity', () => {
    const names = ['Dictionary', ' Dictionary ', '\ufeffDictionary', 'Dictionary\t', ' '];
    /**
     * @param {string[]} dictionaryNames
     * @returns {Parameters<TermRecordOpfsStore['appendBatch']>[0]}
     */
    const recordsFor = (dictionaryNames) => dictionaryNames.map((dictionary, i) => ({
        dictionary,
        expression: '猫',
        reading: 'ねこ',
        expressionReverse: null,
        readingReverse: null,
        entryContentOffset: i * 16,
        entryContentLength: 8,
        entryContentDictName: 'raw',
        score: 1,
        sequence: i,
    }));
    /**
     * @param {Map<string, Uint8Array>} files
     * @returns {Promise<TermRecordOpfsStore>}
     */
    const reopen = async (files) => {
        const reader = new TermRecordOpfsStore();
        reader._recordsDirectoryHandle = createFakeDirectoryHandle(files);
        await reader._loadShardFiles(false);
        return reader;
    };

    test('lazy loading and diagnostics distinguish padded, BOM and whitespace-only names', async () => {
        /** @type {Map<string, Uint8Array>} */
        const files = new Map();
        const writer = await reopen(files);
        await writer.beginImportSession();
        await writer.appendBatch(recordsFor(names));
        await writer.endImportSession();
        const original = new Map([...files].map(([name, bytes]) => [name, Uint8Array.from(bytes)]));
        const reader = await reopen(files);
        await reader.ensureDictionariesLoaded(names);
        for (const [i, name] of names.entries()) {
            assert.deepEqual(reader.findTermIds(name, '猫', 'expression'), [i + 1]);
            assert.equal((await reader.getByIdsAsync([i + 1])).get(i + 1)?.dictionary, name);
        }
        const diagnostics = reader.getDiagnostics(names).dictionaries;
        assert.ok(Array.isArray(diagnostics));
        assert.deepEqual(diagnostics.map(({dictionaryName}) => dictionaryName), names);
        assert.deepEqual(files, original);
    });

    test('index preparation and unavailable health never redirect to a trimmed sibling', async () => {
        const writer = new TermRecordOpfsStore();
        await writer.appendBatch(recordsFor(names));
        writer.ensureDictionaryIndexes(names);
        assert.deepEqual([...writer._indexByDictionary.keys()].sort(), [...names].sort());
        const reader = new TermRecordOpfsStore();
        reader.markDictionaryReimportRequired('Dictionary', 'terminal sibling');
        await reader.ensureDictionariesLoaded([' Dictionary ', '\ufeffDictionary']);
        assert.equal(reader.getDictionaryHealth('Dictionary').status, 'reimportRequired');
        assert.equal(reader.getDictionaryHealth(' Dictionary ').status, 'temporarilyUnavailable');
        assert.equal(reader.getDictionaryHealth('\ufeffDictionary').status, 'temporarilyUnavailable');
    });

    test('physical rename and deletion affect only the exact source and destination', async () => {
        /** @type {Map<string, Uint8Array>} */
        const files = new Map();
        const writer = await reopen(files);
        await writer.beginImportSession();
        await writer.appendBatch(recordsFor(['Dictionary', ' Dictionary ', 'Renamed']));
        await writer.endImportSession();
        const reader = await reopen(files);
        assert.equal(await reader.replaceDictionaryName(' Dictionary ', 'Renamed '), 1);
        const renamed = await reopen(files);
        await renamed.ensureDictionariesLoaded(['Dictionary', 'Renamed', 'Renamed ']);
        assert.deepEqual(renamed.findTermIds('Dictionary', '猫', 'expression'), [1]);
        assert.deepEqual(renamed.findTermIds('Renamed ', '猫', 'expression'), [2]);
        assert.deepEqual(renamed.findTermIds('Renamed', '猫', 'expression'), [3]);
        await renamed.deleteByDictionary('Renamed ');
        const deleted = await reopen(files);
        await deleted.ensureDictionariesLoaded(['Dictionary', 'Renamed', 'Renamed ']);
        assert.deepEqual(deleted.findTermIds('Dictionary', '猫', 'expression'), [1]);
        assert.deepEqual(deleted.findTermIds('Renamed', '猫', 'expression'), [3]);
        assert.deepEqual(deleted.findTermIds('Renamed ', '猫', 'expression'), []);
    });

    test('preserved rename rollback keeps exact source bytes and sibling dictionaries', async () => {
        /** @type {Map<string, Uint8Array>} */
        const files = new Map();
        const writer = await reopen(files);
        await writer.beginImportSession();
        await writer.appendBatch(recordsFor(['Dictionary', ' Dictionary ']));
        await writer.endImportSession();
        const original = new Map([...files].map(([name, bytes]) => [name, Uint8Array.from(bytes)]));
        const reader = await reopen(files);
        assert.equal(await reader.replaceDictionaryName(' Dictionary ', '\ufeffRenamed ', true), 1);
        const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
        Object.defineProperty(globalThis, 'navigator', {
            configurable: true,
            value: {storage: {getDirectory: async () => ({getDirectoryHandle: async () => createFakeDirectoryHandle(files)})}},
        });
        try {
            await reader.rollbackPreservedDictionaryRename(' Dictionary ', '\ufeffRenamed ');
            await reader.ensureDictionariesLoaded(['Dictionary', ' Dictionary ']);
            assert.deepEqual(reader.findTermIds('Dictionary', '猫', 'expression'), [1]);
            assert.deepEqual(reader.findTermIds(' Dictionary ', '猫', 'expression'), [2]);
            assert.deepEqual(files, original);
        } finally {
            if (typeof navigatorDescriptor === 'undefined') {
                Reflect.deleteProperty(globalThis, 'navigator');
            } else {
                Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
            }
        }
    });

    test('database mapping refresh preserves exact logical and physical storage names', () => {
        const database = new DictionaryDatabase();
        const rows = names.map((title) => ({title, summaryJson: JSON.stringify({termRecordStorageName: title})}));
        Reflect.set(database, '_db', {selectObjects: () => rows});
        database._refreshTermRecordStorageNameMappings();
        for (const title of names) {
            assert.equal(database._getTermRecordStorageName(title), title);
            assert.equal(database._getDictionaryNameForTermRecordStorage(title), title);
        }
        database._registerTermRecordStorageName('Logical', '\ufeffPhysical ');
        assert.equal(database._getTermRecordStorageName('Logical'), '\ufeffPhysical ');
        assert.equal(database._getDictionaryNameForTermRecordStorage('\ufeffPhysical '), 'Logical');
        assert.equal(database._getSummaryTermRecordStorageName({termRecordStorageName: ' '}, 'fallback'), ' ');
        assert.throws(() => database._registerTermRecordStorageName('Other', '\ufeffPhysical '), /collision/u);
    });

    test('startup integrity and durable health preserve title identity without orphaning shards', async () => {
        /** @type {Map<string, Uint8Array>} */
        const files = new Map();
        const writer = await reopen(files);
        await writer.beginImportSession();
        await writer.appendBatch(recordsFor(names));
        await writer.endImportSession();
        const original = new Map([...files].map(([name, bytes]) => [name, Uint8Array.from(bytes)]));
        const database = new DictionaryDatabase();
        const reader = await reopen(files);
        Reflect.set(database, '_termRecordStore', reader);
        Reflect.set(database, '_db', {
            selectObjects: () => names.map((title) => ({title, summaryJson: JSON.stringify({counts: {terms: {total: 1}}})})),
        });
        database._refreshTermRecordStorageNameMappings();
        const integrity = await database._cleanupMissingTermRecordShards();
        assert.deepEqual(integrity.markedReimportRequiredTitles, []);
        assert.equal(integrity.shardIntegrity.removedOrphanShardCount, 0);
        assert.deepEqual(files, original);
        Reflect.set(database, '_db', {selectObjects: () => [{title: ' Dictionary ', reason: 'damaged'}]});
        database._restoreTermRecordDictionaryHealth();
        assert.equal(reader.getDictionaryHealth(' Dictionary ').status, 'reimportRequired');
        assert.equal(reader.getDictionaryHealth('Dictionary').status, 'available');
    });

    test.each([[false, false], [true, false], [false, true], [true, true]])('rejects cross-dictionary authoritative record ID collisions (damaged first=%s, materialized only=%s)', async (damagedFirst, materializedOnly) => {
        const files = new Map();
        const directory = createFakeDirectoryHandle(files);
        const writer = new TermRecordOpfsStore();
        Reflect.set(writer, '_recordsDirectoryHandle', directory);
        for (const [dictionary, expression] of [['First', '一'], ['Damaged', '二'], ['Unrelated', '三']]) {
            await writer.appendBatch([{
                dictionary,
                expression,
                reading: expression,
                expressionReverse: null,
                readingReverse: null,
                entryContentOffset: 0,
                entryContentLength: 1,
                entryContentDictName: 'raw',
                score: 0,
                sequence: null,
            }]);
        }
        await writer._closeAllWritables();
        const damagedFileName = `${writer._getShardSegmentFileName('Damaged', 'raw', 0)}.mbti`;
        const damaged = files.get(damagedFileName);
        if (!(damaged instanceof Uint8Array)) { throw new Error('Missing authoritative container'); }
        new DataView(damaged.buffer, damaged.byteOffset, damaged.byteLength).setUint32(40, 1, true);
        const database = new DictionaryDatabase();
        const reader = /** @type {TermRecordOpfsStore} */ (Reflect.get(database, '_termRecordStore'));
        /** @type {string[]} */
        const healthWrites = [];
        Reflect.set(database, '_db', {exec: (/** @type {{sql: string}} */ params) => { healthWrites.push(params.sql); }});
        Reflect.set(reader, '_recordsDirectoryHandle', directory);
        await reader._loadShardFiles(false);
        const initialName = damagedFirst ? 'Damaged' : 'First';
        const laterName = damagedFirst ? 'First' : 'Damaged';
        await reader.ensureDictionariesLoaded([initialName]);
        const initialId = reader.findTermIds(initialName, damagedFirst ? '二' : '一', 'expression')[0];
        expect((await reader.getByIdsAsync([initialId])).get(initialId)?.dictionary).toBe(initialName);
        reader.getDictionaryIndex(initialName);
        if (materializedOnly) {
            reader._invalidatePersistentLookupState(initialName);
            expect(reader.getByIds([initialId]).size).toBe(1);
        }
        const cachedRow = {id: initialId, dictionary: initialName, expression: damagedFirst ? '二' : '一', reading: '', definitionTags: null, rules: '', score: 0, glossary: []};
        Reflect.get(database, '_termRowCache').set(initialId, cachedRow);
        Reflect.get(database, '_directTermIndexLoadedDictionaryNames').add(initialName);
        await reader.ensureDictionariesLoaded([laterName, 'Unrelated']);
        expect(Reflect.get(database, '_termRowCache').size).toBe(0);
        expect(Reflect.get(database, '_directTermIndexLoadedDictionaryNames').has(initialName)).toBe(false);
        expect(healthWrites.filter((sql) => sql.includes('INSERT INTO dictionaryStorageHealth'))).toHaveLength(2);
        expect(reader.getByIds([initialId]).size).toBe(0);
        expect(reader.findTermIds(initialName, damagedFirst ? '二' : '一', 'expression')).toEqual([]);
        const matches = reader.findTermIds('Damaged', '二', 'expression');
        for (const record of (await reader.getByIdsAsync(matches)).values()) {
            expect(record.dictionary).toBe('Damaged');
            expect(record.expression).toBe('二');
        }
        expect(reader.isDictionaryAvailable('First')).toBe(false);
        expect(reader.isDictionaryAvailable('Damaged')).toBe(false);
        expect(reader.getDictionaryHealth('First').status).toBe('reimportRequired');
        expect(reader.getDictionaryHealth('Damaged').status).toBe('reimportRequired');
        const unrelatedId = reader.findTermIds('Unrelated', '三', 'expression')[0];
        expect((await reader.getByIdsAsync([unrelatedId])).get(unrelatedId)?.dictionary).toBe('Unrelated');
    });
});

/** @typedef {Parameters<TermRecordOpfsStore['appendBatchFromArtifactChunkResolvedContent']>[0]} ReferenceTableArtifactChunk */

/**
 * @param {string} dictionary
 * @param {number} group
 * @returns {ReferenceTableArtifactChunk & {resolvedContentReferences: NonNullable<ReferenceTableArtifactChunk['resolvedContentReferences']>}}
 */
function createReferenceTableChunk(dictionary, group) {
    const count = 128;
    const expressions = Array.from({length: count}, (_, row) => new TextEncoder().encode(`g${group}-row${row}`));
    return createArtifactTermRecordChunkWithResolvedContent({
        dictionary,
        dictionaryTotalRows: 528299,
        rowCount: count,
        expressionBytesList: expressions,
        readingBytesList: expressions,
        readingEqualsExpressionList: new Uint8Array(count).fill(1),
        scoreList: Int32Array.from({length: count}, (_, row) => (row % 5) - 2),
        sequenceList: Int32Array.from({length: count}, (_, row) => group * count + row),
    }, Uint32Array.from({length: count}, (_, row) => row % 3), Float64Array.of(16, 40, 100), Uint32Array.of(7, 9, 11));
}

/**
 * @param {number} [groups=1]
 * @returns {Promise<{writer: TermRecordOpfsStore, dictionary: string, files: Map<string, Uint8Array>, directory: FileSystemDirectoryHandle}>}
 */
async function importReferenceTableFixture(groups = 1) {
    const dictionary = 'Reference table fields';
    /** @type {Map<string, Uint8Array>} */
    const files = new Map();
    const directory = createFakeDirectoryHandle(files);
    const writer = new TermRecordOpfsStore();
    writer._recordsDirectoryHandle = directory;
    writer.setRawTermBankSourceBytes(128 * 1024 * 1024);
    writer.setImportExperiments({experimentalReferenceTableFields: true});
    await writer.beginImportSession();
    for (let group = 0; group < groups; ++group) {
        await writer.appendBatchFromArtifactChunkResolvedContent(createReferenceTableChunk(dictionary, group), [], [], 'raw');
    }
    await writer.endImportSession();
    return {writer, dictionary, files, directory};
}

/**
 * @param {Map<string, Uint8Array>} files
 * @returns {{name: string, bytes: Uint8Array, view: DataView, fieldsOffset: number, fieldsLength: number}}
 */
function getReferenceTableFile(files) {
    const item = [...files].find(([name]) => name.endsWith('.mbti'));
    if (typeof item === 'undefined') { throw new Error('Missing reference-table container'); }
    const [name, bytes] = item;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint32(76, true)).toBe(4);
    const fieldsOffset = 80 + view.getUint32(56, true);
    return {name, bytes, view, fieldsOffset, fieldsLength: bytes.byteLength - fieldsOffset};
}

describe('TermRecordOpfsStore persisted reference-table fields', () => {
    test('reads legacy, compact, float64 and reference fields together after reopening', async () => {
        const files = new Map();
        const directory = createFakeDirectoryHandle(files);
        const dictionary = 'Mixed field formats';
        const writer = new TermRecordOpfsStore();
        writer._recordsDirectoryHandle = directory;
        writer.setImportExperiments({experimentalReferenceTableFields: true});
        await writer.beginImportSession();
        for (let group = 0; group < 4; ++group) {
            let chunk = createReferenceTableChunk(dictionary, group);
            if (group === 0) { chunk.resolvedContentReferences.lengths[2] = 70000; }
            if (group === 1) { chunk = {...chunk}; }
            if (group === 2) { chunk.scoreList = Float64Array.from({length: 128}, (_, i) => i + 0.5); }
            if (group === 3) { chunk.resolvedContentReferences.offsets[0] = -1; }
            await writer.appendBatchFromArtifactChunkResolvedContent(chunk, [], [], 'raw');
        }
        await writer.endImportSession();
        expect(writer.getLastEndImportSessionMetrics()?.referenceTableFieldChunkCount).toBe(1);
        const bytes = [...files].find(([name]) => name.endsWith('.mbti'))?.[1];
        if (typeof bytes === 'undefined') { throw new Error('Missing mixed-format container'); }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const formats = [];
        let cursor = 40;
        while (cursor < bytes.byteLength) {
            const count = view.getUint32(cursor + 4, true);
            const format = view.getUint32(cursor + 36, true);
            formats.push(format);
            cursor += 40 + view.getUint32(cursor + 16, true);
            if (format === 1 || format === 3) {
                cursor += count * (format === 1 ? 12 : 16);
            } else {
                const scores = view.getUint32(cursor + 8, true);
                const references = format === 4 ? view.getUint32(cursor + 16, true) : 0;
                cursor += format === 4 ? 20 + scores * 4 + references * 4 + Math.ceil(references / 2) * 4 + count * 4 : 16 + scores * 4 + count * 8;
            }
        }
        expect(cursor).toBe(bytes.byteLength);
        expect(formats).toEqual([1, 2, 3, 4]);
        const reader = new TermRecordOpfsStore();
        reader._recordsDirectoryHandle = directory;
        await reader._loadShardFiles(false);
        await reader.ensureDictionariesLoaded([dictionary]);
        const records = await reader.getByIdsAsync(Array.from({length: 512}, (_, i) => i + 1));
        expect(records.size).toBe(512);
        for (let i = 0; i < 512; ++i) {
            const row = i % 128;
            const group = Math.floor(i / 128);
            expect(records.get(i + 1)).toMatchObject({
                expression: `g${group}-row${row}`,
                entryContentOffset: group === 3 && row % 3 === 0 ? -1 : [16, 40, 100][row % 3],
                entryContentLength: group === 0 && row % 3 === 2 ? 70000 : [7, 9, 11][row % 3],
                score: group === 2 ? row + 0.5 : (row % 5) - 2,
                sequence: i,
            });
        }
    });

    test('supports cold ID reservation, full hydration and scoped random-access reads', async () => {
        const {writer, dictionary, files, directory} = await importReferenceTableFixture(3);
        expect(writer.getLastEndImportSessionMetrics()?.referenceTableFieldChunkCount).toBe(3);
        writer.publishExactLookupRoute(dictionary);
        const scoped = await writer.prepareExactLookupView(dictionary, ['g1-row4']);
        expect(scoped).not.toBeNull();
        expect((await writer.getByIdsAsync([133], scoped)).get(133)).toMatchObject({
            expression: 'g1-row4', entryContentOffset: 40, entryContentLength: 9, score: 2, sequence: 132,
        });
        const reader = new TermRecordOpfsStore();
        reader._recordsDirectoryHandle = directory;
        await reader._loadShardFiles(false);
        reader._nextIdMayNeedShardScan = true;
        await reader._ensureNextIdReadyForAppend(1);
        expect(reader._nextId).toBe(385);
        const index = [...files].find(([name]) => name.endsWith('.mbti'))?.[1];
        expect(index).toBeDefined();
        expect(reader._scanPersistentIndexMaxRecordId(/** @type {Uint8Array} */ (index))).toBe(384);
        await reader.ensureDictionariesLoaded([dictionary]);
        const ids = Array.from({length: 384}, (_, i) => i + 1);
        const records = await reader.getByIdsAsync(ids);
        expect(records.size).toBe(384);
        for (let i = 0; i < ids.length; ++i) {
            const row = i % 128;
            expect(records.get(i + 1)).toMatchObject({
                expression: `g${Math.floor(i / 128)}-row${row}`,
                reading: `g${Math.floor(i / 128)}-row${row}`,
                entryContentOffset: [16, 40, 100][row % 3],
                entryContentLength: [7, 9, 11][row % 3],
                score: (row % 5) - 2,
                sequence: i,
            });
        }
        expect(reader.getDictionaryHealth(dictionary).status).toBe('available');
    });

    test('repairs only derived lookup data and preserves exact authoritative reference fields', async () => {
        const {dictionary, files, directory} = await importReferenceTableFixture();
        const {name, bytes, view, fieldsOffset} = getReferenceTableFile(files);
        const fields = bytes.slice(fieldsOffset);
        view.setUint32(68, view.getUint32(68, true) ^ 1, true);
        const reader = new TermRecordOpfsStore();
        reader._recordsDirectoryHandle = directory;
        await reader._loadShardFiles(false);
        await reader.ensureDictionariesLoaded([dictionary]);
        expect(reader.getDictionaryHealth(dictionary).status).toBe('available');
        expect(files.get(name)?.subarray(fieldsOffset)).toEqual(fields);
        expect((await reader.getByIdsAsync([1, 128])).size).toBe(2);
    });

    test.each(['reference-count-zero', 'reference-count-sentinel', 'reference-key', 'reference-key-sentinel', 'score-key', 'padding', 'checksum', 'truncation'])('fails closed on %s without replacing authoritative bytes', async (kind) => {
        const {dictionary, files, directory} = await importReferenceTableFixture();
        const {name, bytes, view, fieldsOffset, fieldsLength} = getReferenceTableFile(files);
        const scoreCount = view.getUint32(fieldsOffset + 8, true);
        const referenceCount = view.getUint32(fieldsOffset + 16, true);
        const lengths = fieldsOffset + 20 + scoreCount * 4 + referenceCount * 4;
        const keys = lengths + Math.ceil(referenceCount / 2) * 4;
        if (kind === 'reference-count-zero') { view.setUint32(fieldsOffset + 16, 0, true); }
        if (kind === 'reference-count-sentinel') { view.setUint32(fieldsOffset + 16, 65535, true); }
        if (kind === 'reference-key') { view.setUint16(keys, referenceCount, true); }
        if (kind === 'reference-key-sentinel') { view.setUint16(keys, 65535, true); }
        if (kind === 'score-key') { view.setUint16(keys + 256, scoreCount, true); }
        if (kind === 'padding') { view.setUint16(lengths + referenceCount * 2, 1, true); }
        if (kind === 'checksum') { bytes[fieldsOffset + 20] ^= 1; }
        if (kind === 'truncation') { files.set(name, bytes.slice(0, -1)); }
        if (kind !== 'checksum' && kind !== 'truncation') {
            view.setUint32(72, hashTermLookupKeyBytes(bytes.subarray(fieldsOffset, fieldsOffset + fieldsLength)), true);
        }
        const damaged = files.get(name)?.slice();
        const reader = new TermRecordOpfsStore();
        reader._recordsDirectoryHandle = directory;
        await reader._loadShardFiles(false);
        await reader.ensureDictionariesLoaded([dictionary]);
        expect(reader.getDictionaryHealth(dictionary).status).toBe('reimportRequired');
        expect((await reader.getByIdsAsync([1])).size).toBe(0);
        expect(files.get(name)).toEqual(damaged);
    });

    test('retains pre-import bytes and clears format-use accounting after rollback', async () => {
        const {writer, dictionary, files} = await importReferenceTableFixture();
        const original = new Map([...files].map(([name, bytes]) => [name, Uint8Array.from(bytes)]));
        const checkpoint = await writer.createImportCheckpoint();
        writer.setImportExperiments({experimentalReferenceTableFields: true});
        await writer.beginImportSession();
        await writer.appendBatchFromArtifactChunkResolvedContent(createReferenceTableChunk(`${dictionary} new`, 1), [], [], 'raw');
        await writer.rollbackImportSession(checkpoint);
        expect(files).toEqual(original);
        expect(writer._referenceTableFieldChunkCount).toBe(0);
        expect(writer._experimentalReferenceTableFields).toBe(false);
    });

    test('emits Zstd-compressed MRF6 packed record fields and round-trips through reopen and corruption rejection', async () => {
        const {readFile: readFsFile} = await import('node:fs/promises');
        const origFetch = globalThis.fetch;
        vi.stubGlobal('fetch', async (/** @type {RequestInfo|URL} */ input) => {
            const url = input instanceof URL ? input : new URL(String(input));
            return url.protocol === 'file:' ? new Response(await readFsFile(url)) : origFetch(input);
        });
        try {
            const {initializeTermContentZstd} = /** @type {typeof import('../ext/js/dictionary/zstd-term-content.js')} */ (
                await vi.importActual('../ext/js/dictionary/zstd-term-content.js')
            );
            await initializeTermContentZstd(void 0, {prewarmWorkers: false});
            const dictionary = 'Packed Zstd MRF6';
            const files = new Map();
            const directory = createFakeDirectoryHandle(files);
            const writer = new TermRecordOpfsStore();
            writer._recordsDirectoryHandle = directory;
            writer.setRawTermBankSourceBytes(128 * 1024 * 1024);
            writer.setImportExperiments({experimentalReferenceTableFields: true});
            const rowCount = 2048;
            const uniqueCount = 64;
            const offsets = new Float64Array(uniqueCount);
            const lengths = new Uint32Array(uniqueCount);
            for (let u = 0; u < uniqueCount; ++u) {
                offsets[u] = 1000 + u * 4;
                lengths[u] = 32 + (u % 128);
            }
            await writer.beginImportSession();
            for (let chunkIndex = 0; chunkIndex < 3; ++chunkIndex) {
                const uniqueIndexList = new Uint32Array(rowCount);
                const expressionBytesList = [];
                const readingBytesList = [];
                const scoreList = new Int32Array(rowCount);
                const sequenceList = new Int32Array(rowCount);
                const baseRow = chunkIndex * rowCount;
                for (let i = 0; i < rowCount; ++i) {
                    const row = baseRow + i;
                    uniqueIndexList[i] = (row * 7) % uniqueCount;
                    expressionBytesList.push(new TextEncoder().encode(`expr-${row}`));
                    readingBytesList.push(new Uint8Array(0));
                    scoreList[i] = (row % 5) - 2;
                    sequenceList[i] = row + 1;
                }
                await writer.appendBatchFromArtifactChunkResolvedContent(
                    createArtifactTermRecordChunkWithResolvedContent(
                        {
                            dictionary,
                            dictionaryTotalRows: rowCount * 3,
                            rowCount,
                            expressionBytesList,
                            readingBytesList,
                            readingEqualsExpressionList: new Uint8Array(rowCount).fill(1),
                            scoreList,
                            sequenceList,
                            termRecordPreinternedPlan: null,
                        },
                        uniqueIndexList,
                        offsets,
                        lengths,
                    ),
                    [],
                    [],
                    'raw',
                );
            }
            await writer.endImportSession();
            writer.publishExactLookupRoute(dictionary);

            // Exact lookup route hit and miss against MRF6 chunks.
            const exactHitView = await writer.prepareExactLookupView(dictionary, ['expr-100']);
            expect(exactHitView).not.toBeNull();
            if (exactHitView !== null) {
                const hitRecords = await writer.getByIdsAsync([101], exactHitView);
                expect(hitRecords.get(101)?.expression).toBe('expr-100');
            }
            const exactMissView = await writer.prepareExactLookupView(dictionary, ['nonexistent-mrf6-key']);
            expect(exactMissView).not.toBeNull();
            expect(exactMissView?.chunks.length).toBe(0);

            const indexEntry = [...files.entries()].find(([name]) => name.endsWith('.mbti'));
            expect(indexEntry).toBeDefined();
            const [indexName, indexBytes] = /** @type {[string, Uint8Array]} */ (indexEntry);
            const indexView = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
            const chunkFormatFlags = indexView.getUint32(40 + 36, true);
            expect(chunkFormatFlags).toBe(6);

            const reader = new TermRecordOpfsStore();
            reader._recordsDirectoryHandle = directory;
            await reader._loadShardFiles(false);
            await reader.ensureDictionariesLoaded([dictionary]);
            expect(reader.getDictionaryHealth(dictionary).status).toBe('available');
            const records = await reader.getByIdsAsync([1, 100, 1024, 2048]);
            expect(records.size).toBe(4);
            for (const id of [1, 100, 1024, 2048]) {
                const row = id - 1;
                const u = (row * 7) % uniqueCount;
                expect(records.get(id)).toMatchObject({
                    expression: `expr-${row}`,
                    entryContentOffset: 1000 + u * 4,
                    entryContentLength: 32 + (u % 128),
                    score: (row % 5) - 2,
                    sequence: id,
                });
            }

            // Corrupted MRF6 payload must fail closed on reopen.
            const corrupted = Uint8Array.from(indexBytes);
            corrupted[corrupted.byteLength - 5] ^= 1;
            files.set(indexName, corrupted);
            const damagedReader = new TermRecordOpfsStore();
            damagedReader._recordsDirectoryHandle = directory;
            await damagedReader._loadShardFiles(false);
            await damagedReader.ensureDictionariesLoaded([dictionary]);
            expect(damagedReader.getDictionaryHealth(dictionary).status).toBe('reimportRequired');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('pre-decodes single-chunk MRF6 recordFields in parallel Zstd batch and rejects bad hash or padding', async () => {
        const {readFile: readFsFile} = await import('node:fs/promises');
        const origFetch = globalThis.fetch;
        vi.stubGlobal('fetch', async (/** @type {RequestInfo|URL} */ input) => {
            const url = input instanceof URL ? input : new URL(String(input));
            return url.protocol === 'file:' ? new Response(await readFsFile(url)) : origFetch(input);
        });
        const zstdMod = await import('../ext/js/dictionary/zstd-term-content.js');
        const {
            initializeTermContentZstd,
            compressTermContentZstd: actualCompress,
            decompressTermContentZstd: actualDecompress,
        } = /** @type {typeof import('../ext/js/dictionary/zstd-term-content.js')} */ (
            await vi.importActual('../ext/js/dictionary/zstd-term-content.js')
        );
        const readySpy = vi.spyOn(zstdMod, 'getReadyTermContentDecodeWorkerCount').mockReturnValue(2);
        /** @type {Array<{dictName: string|null, maxOutputSize?: number}>} */
        const capturedJobs = [];
        const batchSpy = vi.spyOn(zstdMod, 'decompressTermContentZstdBatchParallel').mockImplementation(async (requests) => {
            capturedJobs.push(...requests.map(({dictName, maxOutputSize}) => ({dictName, maxOutputSize})));
            return requests.map((req) => {
                try {
                    return {status: 'fulfilled', value: actualDecompress(req.content, req.dictName, {maxOutputSize: req.maxOutputSize})};
                } catch (reason) {
                    return {status: 'rejected', reason};
                }
            });
        });
        const initSpy = vi.spyOn(zstdMod, 'isTermContentZstdInitialized').mockReturnValue(true);
        try {
            await initializeTermContentZstd(void 0, {prewarmWorkers: false});
            const dictionary = 'Single Chunk Parallel MRF6';
            const files = new Map();
            const directory = createFakeDirectoryHandle(files, {
                fileFactory: (name, bytes) => (typeof File !== 'undefined' ? new File([new Uint8Array(bytes)], name) : null),
            });
            const writer = new TermRecordOpfsStore();
            writer._recordsDirectoryHandle = directory;
            writer.setRawTermBankSourceBytes(128 * 1024 * 1024);
            writer.setImportExperiments({experimentalReferenceTableFields: true});
            const rowCount = 24576;
            const uniqueCount = 256;
            const offsets = new Float64Array(uniqueCount);
            const lengths = new Uint32Array(uniqueCount);
            for (let u = 0; u < uniqueCount; ++u) {
                offsets[u] = 1000 + u * 97;
                lengths[u] = 32 + ((u * 53) % 4096);
            }
            const uniqueIndexList = new Uint32Array(rowCount);
            const expressionBytesList = [];
            const readingBytesList = [];
            const scoreList = new Int32Array(rowCount);
            const sequenceList = new Int32Array(rowCount);
            const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
            const prefixes = [
                'mrf6-entry-prefix-alpha-',
                'mrf6-entry-prefix-bravo-',
                'mrf6-entry-prefix-charl-',
                'mrf6-entry-prefix-delta-',
            ];
            const encoder = new TextEncoder();
            let rng = 0x12345678;
            const nextRand = () => {
                rng ^= rng << 13;
                rng ^= rng >>> 17;
                rng ^= rng << 5;
                return rng >>> 0;
            };
            let queryTerm = '';
            for (let i = 0; i < rowCount; ++i) {
                uniqueIndexList[i] = (i * 73) % uniqueCount;
                let suffix = '';
                for (let k = 0; k < 10; ++k) {
                    suffix += alphabet[nextRand() % 36];
                }
                const key = `${prefixes[i & 3]}${suffix}-${i.toString(36).padStart(4, '0')}`;
                if (i === 100) { queryTerm = key; }
                expressionBytesList.push(encoder.encode(key));
                readingBytesList.push(new Uint8Array(0));
                scoreList[i] = ((i * 31) % 400) - 200;
                sequenceList[i] = i + 1;
            }
            await writer.beginImportSession();
            await writer.appendBatchFromArtifactChunkResolvedContent(
                createArtifactTermRecordChunkWithResolvedContent(
                    {
                        dictionary,
                        dictionaryTotalRows: rowCount,
                        rowCount,
                        expressionBytesList,
                        readingBytesList,
                        readingEqualsExpressionList: new Uint8Array(rowCount).fill(1),
                        scoreList,
                        sequenceList,
                        termRecordPreinternedPlan: null,
                    },
                    uniqueIndexList,
                    offsets,
                    lengths,
                ),
                [],
                [],
                'raw',
            );
            await writer.endImportSession();

            const indexEntry = [...files.entries()].find(([name]) => name.endsWith('.mbti'));
            expect(indexEntry).toBeDefined();
            const [indexName, indexBytes] = /** @type {[string, Uint8Array]} */ (indexEntry);
            // Upgrade the single chunk's recordFields to MRF6 only if not already MRF6,
            // and make sure total compressed payload >= 64 KiB for parallel Zstd pre-decode.
            const iv = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
            const payloadLength = iv.getUint32(40 + 16, true);
            const formatFlags = iv.getUint32(40 + 36, true);
            const rfStart = 40 + 40 + payloadLength;
            expect(formatFlags).toBe(6);
            const rfSlice = indexBytes.subarray(rfStart);
            const rfHdr = new Uint32Array(rfSlice.buffer, rfSlice.byteOffset, 5);
            const compRfLen = rfHdr[4];
            expect(rfHdr[0]).toBe(0x3646524d);

            // Upgrade the single chunk's payload keys to Zstd so keyBytes + MRF6 recordFields >= 64 KiB.
            const lookupIdxMod = await import('../ext/js/dictionary/term-lookup-index.js');
            const origBasePayload = indexBytes.subarray(80, 80 + payloadLength);
            const parsedBase = parseChecksummedPersistedTermLookupIndex(origBasePayload);
            const zstdPayload = lookupIdxMod.recompressTermLookupIndexKeysWithZstd(
                origBasePayload,
                parsedBase.keyBytes,
                (content, dictName, level) => actualCompress(content, dictName, level),
            );
            if (zstdPayload === null) { throw new Error('Expected recompressTermLookupIndexKeysWithZstd to produce Zstd payload'); }
            const zstdSections = splitPersistedTermLookupIndex(zstdPayload);
            const upgradedIndexBytes = new Uint8Array(80 + zstdPayload.byteLength + rfSlice.byteLength);
            upgradedIndexBytes.set(indexBytes.subarray(0, 80), 0);
            upgradedIndexBytes.set(zstdPayload, 80);
            upgradedIndexBytes.set(rfSlice, 80 + zstdPayload.byteLength);
            const upgradedDv = new DataView(upgradedIndexBytes.buffer, upgradedIndexBytes.byteOffset, upgradedIndexBytes.byteLength);
            upgradedDv.setUint32(40 + 16, zstdPayload.byteLength, true);
            upgradedDv.setUint32(40 + 20, zstdSections.base.byteLength, true);
            upgradedDv.setUint32(40 + 24, hashTermLookupKeyBytes(zstdSections.base), true);
            upgradedDv.setUint32(40 + 28, zstdSections.derived.byteLength === 0 ? 0 : hashTermLookupKeyBytes(zstdSections.derived), true);
            files.set(indexName, upgradedIndexBytes);
            const basePayload = upgradedIndexBytes.subarray(80, 80 + zstdPayload.byteLength);
            const upgradedRfStart = 80 + zstdPayload.byteLength;
            const baseDv = new DataView(basePayload.buffer, basePayload.byteOffset, basePayload.byteLength);
            const baseLen = baseDv.getUint32(8, true);
            const v9KeyBytesLen = baseDv.getUint32(16 + 8, true);
            const v9Flags = baseDv.getUint32(16 + 24, true);
            expect(baseLen).toBeGreaterThan(0);
            expect(v9KeyBytesLen).toBeGreaterThan(0);
            expect((v9Flags & lookupIdxMod.V9_FLAG_ZSTD_KEYS) !== 0).toBe(true);

            const state = writer._getDictionaryShardStates(dictionary)[0];
            writer.publishExactLookupRoute(dictionary);
            const route = Reflect.get(writer, '_exactLookupRoute');
            if (route === null) { throw new Error('Expected published exact lookup route'); }
            const shard = route.shards.get(state);
            if (typeof shard === 'undefined') { throw new Error('Expected shard in exact lookup route'); }
            const chunk = shard.chunks[0];
            const queryBytes = encoder.encode(queryTerm);
            const queryKeys = [{bytes: queryBytes, hash: hashTermLookupKeyBytes(queryBytes)}];
            const upgradedChunkHeader = upgradedIndexBytes.subarray(40, 80);
            const chunks = await writer._readPersistentDictionaryIndex(
                directory,
                dictionary,
                [state],
                () => true,
                new Map([[state, {
                    end: upgradedIndexBytes.byteLength,
                    generationId: shard.generationId,
                    recordCount: shard.recordCount,
                    chunkCount: shard.chunks.length,
                    chunks: [{firstId: chunk.firstId, count: chunk.count, start: 40, end: upgradedIndexBytes.byteLength, header: upgradedChunkHeader, bytes: null}],
                    indexFileHandle: null,
                }]]),
                queryKeys,
            );
            const zstdInfo = lookupIdxMod.inspectPersistedTermLookupZstdSections(basePayload);
            const actualJobCompressedBytes = (
                (zstdInfo?.keyBytes?.src.byteLength ?? 0) +
                (zstdInfo?.baseColumns?.src.byteLength ?? 0) +
                compRfLen
            );
            expect(chunks).not.toBeNull();
            expect(chunks?.length).toBe(1);
            expect(actualJobCompressedBytes).toBeGreaterThanOrEqual(64 * 1024);
            expect(capturedJobs.length).toBeGreaterThanOrEqual(2);
            expect(capturedJobs.some((j) => j.maxOutputSize === rfHdr[2])).toBe(true);

            // Tamper with MRF6 rawRfLen (bump by 4 bytes) and update recordFieldsHash;
            // pre-decode must reject the length mismatch and fall back to validateRecordFields error.
            const badRawLenBytes = Uint8Array.from(upgradedIndexBytes);
            const badRawLenDv = new DataView(badRawLenBytes.buffer, badRawLenBytes.byteOffset, badRawLenBytes.byteLength);
            badRawLenDv.setUint32(upgradedRfStart + 8, rfHdr[2] + 4, true);
            badRawLenDv.setUint32(40 + 32, hashTermLookupKeyBytes(badRawLenBytes.subarray(upgradedRfStart)), true);
            files.set(indexName, badRawLenBytes);
            capturedJobs.length = 0;
            await expect(writer._readPersistentDictionaryIndex(
                directory,
                dictionary,
                [state],
                () => true,
                new Map([[state, {
                    end: badRawLenBytes.byteLength,
                    generationId: shard.generationId,
                    recordCount: shard.recordCount,
                    chunkCount: shard.chunks.length,
                    chunks: [{firstId: chunk.firstId, count: chunk.count, start: 40, end: badRawLenBytes.byteLength, header: badRawLenBytes.subarray(40, 80), bytes: null}],
                    indexFileHandle: null,
                }]]),
                queryKeys,
            )).rejects.toThrow(/decoded length mismatch|invalid/i);
            expect(capturedJobs.some((j) => j.maxOutputSize === rfHdr[2] + 4)).toBe(true);

            // Tamper with MRF6 trailing padding byte (if present) or checksum.
            const badHashBytes = Uint8Array.from(upgradedIndexBytes);
            badHashBytes[40 + 32] ^= 1;
            files.set(indexName, badHashBytes);
            await expect(writer._readPersistentDictionaryIndex(
                directory,
                dictionary,
                [state],
                () => true,
                null,
                null,
            )).rejects.toThrow(/record fields checksum/i);

            if (compRfLen % 4 !== 0) {
                const badPadBytes = Uint8Array.from(upgradedIndexBytes);
                badPadBytes[upgradedRfStart + 20 + compRfLen] = 0x7f;
                const badPadDv = new DataView(badPadBytes.buffer, badPadBytes.byteOffset, badPadBytes.byteLength);
                badPadDv.setUint32(40 + 32, hashTermLookupKeyBytes(badPadBytes.subarray(upgradedRfStart)), true);
                files.set(indexName, badPadBytes);
                await expect(writer._readPersistentDictionaryIndex(
                    directory,
                    dictionary,
                    [state],
                    () => true,
                    null,
                    null,
                )).rejects.toThrow(/record fields|padding/i);
            }
        } finally {
            readySpy.mockRestore();
            batchSpy.mockRestore();
            initSpy.mockRestore();
            vi.unstubAllGlobals();
        }
    });

    test('preserves uniformScore across sliced chunks and reopens highly compressed shards below 4 bytes per record', async () => {
        const dictionary = 'Compact Uniform Score';
        const files = new Map();
        const directory = createFakeDirectoryHandle(files);
        const writer = new TermRecordOpfsStore();
        writer._recordsDirectoryHandle = directory;
        writer.setImportExperiments({experimentalReferenceTableFields: true});
        const rowCount = 2000;
        const uniqueCount = 4;
        const offsets = new Float64Array(uniqueCount);
        const lengths = new Uint32Array(uniqueCount);
        for (let u = 0; u < uniqueCount; ++u) {
            offsets[u] = 1000 + u * 4;
            lengths[u] = 24;
        }
        const uniqueIndexList = new Uint32Array(rowCount);
        const expressionBytesList = [];
        const readingBytesList = [];
        const sequenceList = new Int32Array(rowCount).fill(1);
        const contentDictNames = [];
        for (let i = 0; i < rowCount; ++i) {
            uniqueIndexList[i] = i % uniqueCount;
            expressionBytesList.push(new TextEncoder().encode(`k${i % 16}`));
            readingBytesList.push(new Uint8Array(0));
            // Force a chunkSlice split halfway through the chunk.
            contentDictNames.push(i < 1000 ? 'raw' : 'raw-v6');
        }
        await writer.beginImportSession();
        await writer.appendBatchFromArtifactChunkResolvedContent(
            createArtifactTermRecordChunkWithResolvedContent(
                {
                    dictionary,
                    dictionaryTotalRows: rowCount,
                    rowCount,
                    expressionBytesList,
                    readingBytesList,
                    readingEqualsExpressionList: new Uint8Array(rowCount).fill(1),
                    scoreList: new Int32Array(0),
                    uniformScore: 75,
                    sequenceList,
                    termRecordPreinternedPlan: null,
                },
                uniqueIndexList,
                offsets,
                lengths,
            ),
            [],
            [],
            contentDictNames,
        );
        await writer.endImportSession();

        // Confirm at least one shard compressed below 4 bytes/record total and still reopens cleanly.
        const indexFiles = [...files.entries()].filter(([name]) => name.endsWith('.mbti'));
        expect(indexFiles.length).toBe(2);
        expect(indexFiles.every(([, bytes]) => bytes.byteLength < 1000 * 4)).toBe(true);

        const reader = new TermRecordOpfsStore();
        reader._recordsDirectoryHandle = directory;
        await reader._loadShardFiles(false);
        await reader.ensureDictionariesLoaded([dictionary]);
        expect(reader.getDictionaryHealth(dictionary).status).toBe('available');
        const records = await reader.getByIdsAsync([1, 500, 1001, 2000]);
        expect(records.size).toBe(4);
        for (const id of [1, 500, 1001, 2000]) {
            expect(records.get(id)?.score).toBe(75);
        }
    });

    test('finalizes fresh shard headers via SyncAccessHandle and falls back to createWritable on NotSupportedError', async () => {
        const writeViaSync = async (/** @type {boolean} */ throwNotSupported) => {
            const files = new Map();
            const directory = createFakeDirectoryHandle(files);
            let syncWrites = 0;
            let syncFlushes = 0;
            let syncCloses = 0;
            let writableCreates = 0;
            const originalGetFileHandle = directory.getFileHandle.bind(directory);
            directory.getFileHandle = async (name, options) => {
                const handle = await originalGetFileHandle(name, options);
                if (!name.endsWith('.mbtr')) { return handle; }
                const origCreateWritable = handle.createWritable.bind(handle);
                handle.createWritable = async (opts) => {
                    ++writableCreates;
                    return await origCreateWritable(opts);
                };
                Reflect.set(handle, 'createSyncAccessHandle', async () => {
                    if (throwNotSupported) {
                        const err = new Error('SyncAccessHandle unsupported');
                        err.name = 'NotSupportedError';
                        throw err;
                    }
                    let buffer = files.get(name) instanceof Uint8Array ? new Uint8Array(files.get(name)) : new Uint8Array(0);
                    return {
                        getSize: () => buffer.byteLength,
                        write: (/** @type {Uint8Array} */ data, /** @type {{at?: number}} */ opts = {}) => {
                            ++syncWrites;
                            const at = opts.at ?? 0;
                            const end = at + data.byteLength;
                            if (end > buffer.byteLength) {
                                const next = new Uint8Array(end);
                                next.set(buffer, 0);
                                buffer = next;
                            }
                            buffer.set(data, at);
                            files.set(name, new Uint8Array(buffer));
                            return data.byteLength;
                        },
                        flush: () => { ++syncFlushes; },
                        close: () => { ++syncCloses; },
                    };
                });
                return handle;
            };
            const store = new TermRecordOpfsStore();
            store._recordsDirectoryHandle = directory;
            await store.beginImportSession();
            await store.appendBatch([{
                dictionary: 'SyncFinalDict',
                expression: '日本',
                reading: 'にほん',
                expressionReverse: null,
                readingReverse: null,
                entryContentOffset: 0,
                entryContentLength: 4,
                entryContentDictName: 'raw',
                score: 0,
                sequence: 1,
            }]);
            await store.endImportSession();
            const shardEntry = [...files.entries()].find(([n]) => n.endsWith('.mbtr'));
            return {shardBytes: shardEntry?.[1], syncWrites, syncFlushes, syncCloses, writableCreates};
        };

        const syncResult = await writeViaSync(false);
        expect(syncResult.syncWrites).toBeGreaterThan(0);
        expect(syncResult.syncFlushes).toBe(1);
        expect(syncResult.syncCloses).toBe(1);
        expect(syncResult.writableCreates).toBe(0);
        expect(syncResult.shardBytes?.byteLength).toBeGreaterThan(0);

        const fallbackResult = await writeViaSync(true);
        expect(fallbackResult.syncWrites).toBe(0);
        expect(fallbackResult.writableCreates).toBe(1);
        expect(fallbackResult.shardBytes?.byteLength).toBe(syncResult.shardBytes?.byteLength);
    });

    test('populates state.fileHandle when async import shard creation resolves and closes preopened handle on error', async () => {
        const files = new Map();
        const directory = createFakeDirectoryHandle(files);
        const origGetFileHandle = directory.getFileHandle.bind(directory);
        let preopenedCloses = 0;
        directory.getFileHandle = async (name, options) => {
            const handle = await origGetFileHandle(name, options);
            Reflect.set(handle, 'createSyncAccessHandle', async () => ({
                getSize: () => 0,
                write: () => 0,
                flush: () => {},
                close: () => { ++preopenedCloses; },
            }));
            return handle;
        };
        const store = new TermRecordOpfsStore();
        store._recordsDirectoryHandle = directory;
        await store.beginImportSession();
        const state = await store._getOrCreateShardState('AsyncHandleDict', 'raw');
        if (state === null) { throw new Error('Expected shard state'); }
        await state.freshSyncAccessPromise;
        expect(state.fileHandle).not.toBeNull();
        expect(state.fileHandlePromise).toBeNull();

        // Simulate _ensureShardFileHandle rejecting while a preopened SyncAccessHandle exists.
        const ensureSpy = vi.spyOn(store, '_ensureShardFileHandle').mockRejectedValueOnce(new Error('handle failure'));
        await expect(store._tryFinalizeFreshShardWithSyncAccess(state)).rejects.toThrow('handle failure');
        expect(preopenedCloses).toBe(1);
        ensureSpy.mockRestore();
        await store._closeAllWritables();
    });

    test('closes preopened SyncAccessHandle when _openRangedLookupIndexReader returns early', async () => {
        const store = new TermRecordOpfsStore();
        let closed = 0;
        const preopened = Promise.resolve(/** @type {FileSystemSyncAccessHandle} */ (/** @type {unknown} */ ({
            close: () => { ++closed; },
        })));
        const fakeHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({}));
        const fakeFile = /** @type {File} */ (/** @type {unknown} */ ({size: 64}));
        const reader = await store._openRangedLookupIndexReader(fakeHandle, fakeFile, true, preopened);
        expect(reader).toBeNull();
        expect(closed).toBe(1);
    });

    test('_tryFinalizeFreshShardWithSyncAccess rejects oversized write progress, truncates, and preserves write error on close failure', async () => {
        const store = new TermRecordOpfsStore();
        let truncatedTo = -1;
        const closeError = new Error('close failed');
        const fakeHandle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
            createSyncAccessHandle: async () => ({
                getSize: () => 0,
                write: (/** @type {Uint8Array} */ buf) => buf.byteLength + 10,
                truncate: (/** @type {number} */ size) => { truncatedTo = size; },
                flush: () => {},
                close: () => { throw closeError; },
            }),
        }));
        const state = store._createShardState('oversized-write.mbtr', fakeHandle, 0);
        state.pendingWriteChunks = [new Uint8Array(16)];
        state.pendingWriteBytes = 16;
        state.fileLength = 16;
        await expect(store._tryFinalizeFreshShardWithSyncAccess(state)).rejects.toSatisfy((error) => (
            error instanceof AggregateError &&
            error.errors.length === 2 &&
            error.errors[0] instanceof Error &&
            error.errors[0].message.includes('Short SyncAccessHandle write') &&
            error.errors[1] === closeError
        ));
        expect(truncatedTo).toBe(0);
    });

    test('renameDictionary aborts instead of closing a shard writable when write fails', async () => {
        const store = new TermRecordOpfsStore();
        const fileBytesByName = new Map();
        const dir = createFakeDirectoryHandle(fileBytesByName);
        Reflect.set(store, '_recordsDirectoryHandle', dir);
        const textEncoder = new TextEncoder();
        await store.appendBatchFromArtifactChunkResolvedContent({
            dictionary: 'RenameSource',
            dictionaryTotalRows: 10,
            rowCount: 1,
            expressionBytesList: [textEncoder.encode('日本')],
            readingBytesList: [textEncoder.encode('にほん')],
            readingEqualsExpressionList: new Uint8Array([0]),
            scoreList: new Int32Array([1]),
            sequenceList: new Int32Array([1]),
        }, [0], [8], 'raw');
        await store._closeAllWritables();

        const writeFailure = new Error('disk full');
        const abortSpy = vi.fn(async () => {});
        const closeSpy = vi.fn(async () => {});
        const origGetFileHandle = dir.getFileHandle.bind(dir);
        dir.getFileHandle = async (name, options) => {
            const handle = await origGetFileHandle(name, options);
            if (name.includes('RenameTarget')) {
                return /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({
                    ...handle,
                    getFile: handle.getFile.bind(handle),
                    createWritable: async () => ({
                        truncate: async () => {},
                        write: async () => { throw writeFailure; },
                        close: closeSpy,
                        abort: abortSpy,
                    }),
                }));
            }
            return handle;
        };

        await expect(store.replaceDictionaryName('RenameSource', 'RenameTarget')).rejects.toThrow('disk full');
        expect(abortSpy).toHaveBeenCalledWith(writeFailure);
        expect(closeSpy).not.toHaveBeenCalled();
    });

    test('appendBatchFromArtifactChunkResolvedContent splits uniform chunks whose contentOffsets span > 0xfffffffe', async () => {
        const store = new TermRecordOpfsStore();
        const fileBytesByName = new Map();
        const dir = createFakeDirectoryHandle(fileBytesByName);
        Reflect.set(store, '_recordsDirectoryHandle', dir);
        const textEncoder = new TextEncoder();
        const farOffset = 0x100000000 + 0x100000;
        store.beginImportSession();
        await expect(store.appendBatchFromArtifactChunkResolvedContent({
            dictionary: 'WideSpanV5',
            dictionaryTotalRows: 2,
            rowCount: 2,
            expressionBytesList: [textEncoder.encode('語一'), textEncoder.encode('語二')],
            readingBytesList: [textEncoder.encode('ごいち'), textEncoder.encode('ごに')],
            readingEqualsExpressionList: new Uint8Array([0, 0]),
            scoreList: new Int32Array([1, 2]),
            sequenceList: new Int32Array([10, 20]),
        }, [0, farOffset], [1, 1], ['raw-block-v5', 'raw-block-v5'])).resolves.toBeDefined();
        await store.endImportSession();
    });

    test('splits an omitted-plan chunk across mixed contentDictNames by materializing from preparedLookupIndexes', async () => {
        const fileBytesByName = new Map();
        const dir = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', dir);
        const textEncoder = new TextEncoder();
        const dictionary = 'OmittedPlanMixedSplit';
        const rows = [
            {expression: '日本', reading: 'にほん', score: 100, sequence: 1, contentOffset: 10, contentLength: 20},
            {expression: '日本語', reading: 'にほんご', score: 90, sequence: 2, contentOffset: 30, contentLength: 24},
            {expression: '東京', reading: '東京', score: 80, sequence: 4294967296, contentOffset: 54, contentLength: 18},
            {expression: '辞書', reading: 'じしょ', score: 70, sequence: null, contentOffset: 72, contentLength: 22},
        ];
        const seg0Bytes = encodePersistedTermLookupIndex(rows.slice(0, 2).map((row, i) => ({
            id: i + 1,
            dictionary,
            readingEqualsExpression: row.expression === row.reading,
            expressionBytes: textEncoder.encode(row.expression),
            readingBytes: row.expression === row.reading ? null : textEncoder.encode(row.reading),
            entryContentOffset: row.contentOffset,
            entryContentLength: row.contentLength,
            entryContentDictName: 'raw-block-v5',
            score: row.score,
            sequence: row.sequence,
        })));
        const seg1Bytes = encodePersistedTermLookupIndex(rows.slice(2, 4).map((row, i) => ({
            id: i + 3,
            dictionary,
            readingEqualsExpression: row.expression === row.reading,
            expressionBytes: textEncoder.encode(row.expression),
            readingBytes: row.expression === row.reading ? null : textEncoder.encode(row.reading),
            entryContentOffset: row.contentOffset,
            entryContentLength: row.contentLength,
            entryContentDictName: 'raw-block-v4',
            score: row.score,
            sequence: row.sequence,
        })));
        const omittedPlan = {
            stringLengths: new Uint16Array(0),
            stringsBuffer: new Uint8Array(0),
            expressionIndexes: new Uint16Array(0),
            readingIndexes: new Uint16Array(0),
        };
        const preparedLookupIndexes = new Map([
            ['0:2', {bytes: seg0Bytes, planOmittedForNativeIndex: true, preinternedPlan: omittedPlan}],
            ['2:2', {bytes: seg1Bytes, planOmittedForNativeIndex: true, preinternedPlan: omittedPlan}],
        ]);
        writerStore.beginImportSession();
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary,
                dictionaryTotalRows: 300_000,
                rowCount: 4,
                expressionBytesList: [],
                readingBytesList: [],
                readingEqualsExpressionList: new Uint8Array(0),
                scoreList: new Int32Array(rows.map((r) => r.score)),
                sequenceList: new Int32Array(0),
                termRecordPreinternedPlan: omittedPlan,
                preparedLookupIndexes,
            },
            rows.map((r) => r.contentOffset),
            rows.map((r) => r.contentLength),
            ['raw-block-v5', 'raw-block-v5', 'raw-block-v4', 'raw-block-v4'],
        );
        await writerStore.endImportSession();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', dir);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionary]);
        expect(readerStore.getDictionaryRecordCount(dictionary)).toBe(4);
        for (const expected of rows) {
            const ids = readerStore.findTermIds(dictionary, expected.expression, 'expression');
            expect(ids).toHaveLength(1);
            const record = (await readerStore.getByIdsAsync(ids)).get(ids[0]);
            expect(record).toMatchObject({
                expression: expected.expression,
                reading: expected.reading,
                score: expected.score,
                sequence: expected.sequence,
                entryContentOffset: expected.contentOffset,
                entryContentLength: expected.contentLength,
            });
        }
    });

    test('deduplicates keys across segments when materializing split omitted-plan chunks', async () => {
        const dictionary = 'SplitOmittedDupKeys';
        const textEncoder = new TextEncoder();
        const fileBytesByName = new Map();
        const dir = createFakeDirectoryHandle(fileBytesByName);
        const writerStore = new TermRecordOpfsStore();
        Reflect.set(writerStore, '_recordsDirectoryHandle', dir);
        const rows = [
            {expression: '同じ', reading: 'おなじ', score: 1, sequence: 10, contentOffset: 100, contentLength: 20},
            {expression: '左', reading: 'ひだり', score: 2, sequence: 11, contentOffset: 120, contentLength: 20},
            {expression: '同じ', reading: 'おなじ', score: 3, sequence: 12, contentOffset: 140, contentLength: 20},
            {expression: '右', reading: 'みぎ', score: 4, sequence: 13, contentOffset: 160, contentLength: 20},
        ];
        const seg0Bytes = encodePersistedTermLookupIndex(rows.slice(0, 2).map((row, id) => ({
            id: id + 1,
            dictionary,
            readingEqualsExpression: false,
            expressionBytes: textEncoder.encode(row.expression),
            readingBytes: textEncoder.encode(row.reading),
            entryContentOffset: row.contentOffset,
            entryContentLength: row.contentLength,
            entryContentDictName: 'raw-block-v5',
            score: row.score,
            sequence: row.sequence,
        })));
        const seg1Bytes = encodePersistedTermLookupIndex(rows.slice(2, 4).map((row, id) => ({
            id: id + 3,
            dictionary,
            readingEqualsExpression: false,
            expressionBytes: textEncoder.encode(row.expression),
            readingBytes: textEncoder.encode(row.reading),
            entryContentOffset: row.contentOffset,
            entryContentLength: row.contentLength,
            entryContentDictName: 'raw-block-v5',
            score: row.score,
            sequence: row.sequence,
        })));
        const omittedPlan = {
            stringLengths: new Uint16Array(0),
            stringsBuffer: new Uint8Array(0),
            expressionIndexes: new Uint16Array(0),
            readingIndexes: new Uint16Array(0),
        };
        const preparedLookupIndexes = new Map([
            ['0:2', {bytes: seg0Bytes, planOmittedForNativeIndex: true, preinternedPlan: omittedPlan}],
            ['2:2', {bytes: seg1Bytes, planOmittedForNativeIndex: true, preinternedPlan: omittedPlan}],
        ]);
        writerStore.beginImportSession();
        await writerStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary,
                dictionaryTotalRows: 300_000,
                rowCount: 4,
                expressionBytesList: [],
                readingBytesList: [],
                readingEqualsExpressionList: new Uint8Array(0),
                scoreList: new Int32Array(rows.map((r) => r.score)),
                sequenceList: new Int32Array(0),
                termRecordPreinternedPlan: omittedPlan,
                preparedLookupIndexes,
            },
            rows.map((r) => r.contentOffset),
            rows.map((r) => r.contentLength),
            ['raw-block-v5', 'raw-block-v5', 'raw-block-v5', 'raw-block-v4'],
        );
        await writerStore.endImportSession();

        const readerStore = new TermRecordOpfsStore();
        Reflect.set(readerStore, '_recordsDirectoryHandle', dir);
        await readerStore._loadShardFiles(false);
        await readerStore.ensureDictionariesLoaded([dictionary]);
        // Both rows for '同じ' (from seg0 and seg1) must be returned by exact lookup.
        const dupIds = readerStore.findTermIds(dictionary, '同じ', 'expression');
        expect(dupIds).toHaveLength(2);
        const dupRecords = [...(await readerStore.getByIdsAsync(dupIds)).values()].sort((a, b) => a.score - b.score);
        expect(dupRecords.map((r) => r.sequence)).toEqual([10, 12]);
    });

    test('handles omitted plans in !skipRecordMaterialization, whole-chunk split, fixed span split, and in-memory mode', async () => {
        const textEncoder = new TextEncoder();
        const omittedPlan = {
            stringLengths: new Uint16Array(0),
            stringsBuffer: new Uint8Array(0),
            expressionIndexes: new Uint16Array(0),
            readingIndexes: new Uint16Array(0),
        };
        const rows = [
            {expression: '犬', reading: 'いぬ', score: 1, sequence: 101, contentOffset: 10, contentLength: 8},
            {expression: '猫', reading: 'ねこ', score: 2, sequence: 102, contentOffset: 18, contentLength: 8},
        ];
        const seg0 = encodePersistedTermLookupIndex(rows.slice(0, 1).map((row) => ({
            id: 1,
            dictionary: 'OmittedMat',
            readingEqualsExpression: false,
            expressionBytes: textEncoder.encode(row.expression),
            readingBytes: textEncoder.encode(row.reading),
            entryContentOffset: row.contentOffset,
            entryContentLength: row.contentLength,
            entryContentDictName: 'raw-block-v5',
            score: row.score,
            sequence: row.sequence,
        })));
        const seg1 = encodePersistedTermLookupIndex(rows.slice(1, 2).map((row) => ({
            id: 2,
            dictionary: 'OmittedMat',
            readingEqualsExpression: false,
            expressionBytes: textEncoder.encode(row.expression),
            readingBytes: textEncoder.encode(row.reading),
            entryContentOffset: row.contentOffset,
            entryContentLength: row.contentLength,
            entryContentDictName: 'raw-block-v5',
            score: row.score,
            sequence: row.sequence,
        })));
        const preparedLookupIndexes = new Map([
            ['0:1', {bytes: seg0, planOmittedForNativeIndex: true, preinternedPlan: omittedPlan}],
            ['1:1', {bytes: seg1, planOmittedForNativeIndex: true, preinternedPlan: omittedPlan}],
        ]);

        // 1) !skipRecordMaterialization with omitted plan + fixedContentOffsetBase split across dictNames.
        const fileBytesByName = new Map();
        const dir = createFakeDirectoryHandle(fileBytesByName);
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', dir);
        await store.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: 'OmittedMat',
                dictionaryTotalRows: 2,
                rowCount: 2,
                expressionBytesList: [],
                readingBytesList: [],
                readingEqualsExpressionList: new Uint8Array(0),
                scoreList: new Int32Array([1, 2]),
                sequenceList: new Int32Array(0),
                fixedContentOffsetBase: 10,
                fixedContentLength: 8,
                termRecordPreinternedPlan: omittedPlan,
                preparedLookupIndexes,
            },
            [],
            [],
            ['raw-block-v5', 'raw-block-v4'],
        );
        const dogIds = store.findTermIds('OmittedMat', '犬', 'expression');
        expect(dogIds).toHaveLength(1);
        const dog = (await store.getByIdsAsync(dogIds)).get(dogIds[0]);
        expect(dog).toMatchObject({expression: '犬', reading: 'いぬ', sequence: 101, entryContentOffset: 10, entryContentLength: 8});
        const catIds = store.findTermIds('OmittedMat', '猫', 'expression');
        expect(catIds).toHaveLength(1);
        const cat = (await store.getByIdsAsync(catIds)).get(catIds[0]);
        expect(cat).toMatchObject({expression: '猫', reading: 'ねこ', sequence: 102, entryContentOffset: 18, entryContentLength: 8});

        // 2) _encodeAndAppendArtifactChunkForState with isWholeChunk === true and preparedLookupIndex === null (multi-segment map).
        const wholeFileBytes = new Map();
        const wholeDir = createFakeDirectoryHandle(wholeFileBytes);
        const wholeStore = new TermRecordOpfsStore();
        Reflect.set(wholeStore, '_recordsDirectoryHandle', wholeDir);
        const wholeState = await wholeStore._getOrCreateShardState('OmittedWhole', 'raw-block-v5');
        if (wholeState === null) { throw new Error('Expected shard state'); }
        await wholeStore._encodeAndAppendArtifactChunkForState(
            wholeState,
            {
                dictionary: 'OmittedWhole',
                rowCount: 2,
                expressionBytesList: [],
                readingBytesList: [],
                readingEqualsExpressionList: new Uint8Array(0),
                scoreList: new Int32Array([1, 2]),
                sequenceList: new Int32Array(0),
            },
            1,
            [10, 18],
            [8, 8],
            omittedPlan,
            'raw-block-v5',
            preparedLookupIndexes,
        );
        await wholeStore._closeAllWritables();
        const wholeReader = new TermRecordOpfsStore();
        Reflect.set(wholeReader, '_recordsDirectoryHandle', wholeDir);
        await wholeReader._loadShardFiles(false);
        await wholeReader.ensureDictionariesLoaded(['OmittedWhole']);
        expect(wholeReader.getDictionaryRecordCount('OmittedWhole')).toBe(2);
        expect(wholeReader.findTermIds('OmittedWhole', '犬', 'expression')).toHaveLength(1);
        expect(wholeReader.findTermIds('OmittedWhole', '猫', 'expression')).toHaveLength(1);

        // 3) In-memory mode (_recordsDirectoryHandle === null) never skips record materialization.
        const memStore = new TermRecordOpfsStore();
        memStore.beginImportSession();
        await memStore.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: 'InMemoryLarge',
                dictionaryTotalRows: 300_000,
                rowCount: 2,
                expressionBytesList: rows.map((r) => textEncoder.encode(r.expression)),
                readingBytesList: rows.map((r) => textEncoder.encode(r.reading)),
                readingEqualsExpressionList: new Uint8Array([0, 0]),
                scoreList: new Int32Array([1, 2]),
                sequenceList: new Int32Array([101, 102]),
            },
            [10, 18],
            [8, 8],
            'raw-block-v5',
        );
        expect(memStore.findTermIds('InMemoryLarge', '犬', 'expression')).toHaveLength(1);
    });

    test('splits uniform string contentDictNames when contentOffsets span > 0xfffffffe', async () => {
        const textEncoder = new TextEncoder();
        const dir = createFakeDirectoryHandle(new Map());
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', dir);
        const hugeOffset = 0x100000000 + 64;
        await store.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: 'UniformSplitDict',
                dictionaryTotalRows: 2,
                rowCount: 2,
                expressionBytesList: [textEncoder.encode('低'), textEncoder.encode('高')],
                readingBytesList: [textEncoder.encode('てい'), textEncoder.encode('こう')],
                readingEqualsExpressionList: new Uint8Array([0, 0]),
                scoreList: new Int32Array([1, 2]),
                sequenceList: new Int32Array([1, 2]),
            },
            [16, hugeOffset],
            [8, 8],
            'raw-block-v5',
        );
        const lowIds = store.findTermIds('UniformSplitDict', '低', 'expression');
        const highIds = store.findTermIds('UniformSplitDict', '高', 'expression');
        expect(lowIds).toHaveLength(1);
        expect(highIds).toHaveLength(1);
        expect((await store.getByIdsAsync(highIds)).get(highIds[0])?.entryContentOffset).toBe(hugeOffset);
    });

    test('reuses shard state for interleaved mixed contentDictNames outside an import session', async () => {
        const textEncoder = new TextEncoder();
        const dir = createFakeDirectoryHandle(new Map());
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', dir);
        await store.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: 'InterleavedCodecDict',
                dictionaryTotalRows: 3,
                rowCount: 3,
                expressionBytesList: [textEncoder.encode('一'), textEncoder.encode('二'), textEncoder.encode('三')],
                readingBytesList: [textEncoder.encode('いち'), textEncoder.encode('に'), textEncoder.encode('さん')],
                readingEqualsExpressionList: new Uint8Array([0, 0, 0]),
                scoreList: new Int32Array([1, 2, 3]),
                sequenceList: new Int32Array([1, 2, 3]),
            },
            [0, 8, 16],
            [8, 8, 8],
            ['raw', 'raw-v4', 'raw'],
        );
        for (const [expr, offset, dictName] of /** @type {const} */ ([['一', 0, 'raw'], ['二', 8, 'raw-v4'], ['三', 16, 'raw']])) {
            const ids = store.findTermIds('InterleavedCodecDict', expr, 'expression');
            expect(ids).toHaveLength(1);
            expect((await store.getByIdsAsync(ids)).get(ids[0])).toMatchObject({
                expression: expr,
                entryContentOffset: offset,
                entryContentDictName: dictName,
            });
        }
    });

    test('SyncImportIndexWriter flushes tiny 40-byte header separately so large payload writes stay zero-copy', async () => {
        /** @type {Uint8Array[]} */
        const writes = [];
        const writer = new SyncImportIndexWriter({
            write(view) {
                writes.push(view);
                return view.byteLength;
            },
            truncate() {},
            flush() {},
            close() {},
        }, false, 16 * 1024 * 1024, 16 * 1024 * 1024);
        const header = new Uint8Array(40).fill(0x11);
        const payload = new Uint8Array(512 * 1024).fill(0x22);
        await writer.writeChunks([header, payload], false);
        await writer.close();
        expect(writes).toHaveLength(2);
        expect(writes[0].byteLength).toBe(40);
        expect(writes[1].buffer).toBe(payload.buffer);
        expect(writes[1].byteLength).toBe(payload.byteLength);
        // Ensure checkPredecodedSortedFcBucketMatch stays exported and conservative on empty/non-v9 inputs.
        expect(checkPredecodedSortedFcBucketMatch(new Uint8Array(8), [], new Map())).toBe(true);
    });

    test('round-trips MRF5_FLAG_UNIT_LENGTHS inline block runs > 256 and rejects invalid flag combinations', async () => {
        const textEncoder = new TextEncoder();
        const dir = createFakeDirectoryHandle(new Map());
        const store = new TermRecordOpfsStore();
        Reflect.set(store, '_recordsDirectoryHandle', dir);
        const rowCount = 700;
        const expressionBytesList = Array.from({length: rowCount}, (_, i) => textEncoder.encode(`u${i}`));
        const readingBytesList = Array.from({length: rowCount}, () => new Uint8Array(0));
        const readingEqualsExpressionList = new Uint8Array(rowCount).fill(1);
        const scoreList = new Int32Array(rowCount);
        const sequenceList = new Int32Array(rowCount);
        const resolvedOffsets = [];
        const resolvedLengths = [];
        for (let i = 0; i < rowCount; ++i) {
            scoreList[i] = i % 2;
            sequenceList[i] = i + 1;
            resolvedOffsets.push((1 << 20) | i);
            resolvedLengths.push(1);
        }
        await store.appendBatchFromArtifactChunkResolvedContent(
            {
                dictionary: 'UnitLengthsDict',
                dictionaryTotalRows: rowCount,
                rowCount,
                expressionBytesList,
                readingBytesList,
                readingEqualsExpressionList,
                scoreList,
                sequenceList,
            },
            resolvedOffsets,
            resolvedLengths,
            'raw-block-v5',
        );
        const firstIds = store.findTermIds('UnitLengthsDict', 'u0', 'expression');
        const midIds = store.findTermIds('UnitLengthsDict', 'u512', 'expression');
        const lastIds = store.findTermIds('UnitLengthsDict', `u${rowCount - 1}`, 'expression');
        expect(firstIds).toHaveLength(1);
        expect(midIds).toHaveLength(1);
        expect(lastIds).toHaveLength(1);
        const records = await store.getByIdsAsync([...firstIds, ...midIds, ...lastIds]);
        expect(records.get(firstIds[0])?.entryContentOffset).toBe((1 << 20) | 0);
        expect(records.get(firstIds[0])?.entryContentLength).toBe(1);
        expect(records.get(midIds[0])?.entryContentOffset).toBe((1 << 20) | 512);
        expect(records.get(midIds[0])?.entryContentLength).toBe(1);
        expect(records.get(lastIds[0])?.entryContentOffset).toBe((1 << 20) | (rowCount - 1));
        expect(records.get(lastIds[0])?.entryContentLength).toBe(1);

        // Dual UNIT_LENGTHS | U8_LENGTHS and UNIT_LENGTHS | REF_RUNS must be rejected by the native MRF5 validator.
        const badU8 = new Uint8Array(28);
        const badU8View = new DataView(badU8.buffer);
        badU8View.setUint32(0, 0x3546524d, true);
        badU8View.setUint32(4, 512, true);
        badU8View.setUint32(8, 1, true);
        badU8View.setUint32(12, 5, true);
        badU8View.setUint32(16, 1 | 8 | 16 | 64, true);
        badU8View.setUint32(20, 0, true);
        badU8View.setUint32(24, 1, true);
        const {readFile} = await import('node:fs/promises');
        const {createNativePackedRecordFieldsValidator} = await import('../ext/js/dictionary/term-lookup-native-validation.js');
        const validatorBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-lookup-compact-validator.wasm', import.meta.url));
        const validatorInstance = await WebAssembly.instantiate(await WebAssembly.compile(validatorBytes), {});
        const validateNative = createNativePackedRecordFieldsValidator(validatorInstance);
        expect(validateNative).not.toBeNull();
        expect(validateNative?.(badU8, 512, 1)).toBeNull();
        const badRef = Uint8Array.from(badU8);
        new DataView(badRef.buffer).setUint32(16, 1 | 4 | 64, true);
        new DataView(badRef.buffer).setUint32(20, 1, true);
        expect(validateNative?.(badRef, 512, 1)).toBeNull();
    });
});
