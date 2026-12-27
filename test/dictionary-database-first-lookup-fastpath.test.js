/*
 * Copyright (C) 2026  Manabitan authors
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

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import {afterEach, beforeAll, describe, expect, test, vi} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {TermContentIntegrityError, TermContentOpfsStore} from '../ext/js/dictionary/term-content-opfs-store.js';
import {TermRecordOpfsStore} from '../ext/js/dictionary/term-record-opfs-store.js';

/** @type {import('@sqlite.org/sqlite-wasm').Sqlite3Static} */
let sqlite3;

/** @type {import('@sqlite.org/sqlite-wasm').Database[]} */
const openDatabases = [];

beforeAll(async () => {
    sqlite3 = await sqlite3InitModule();
});

afterEach(() => {
    while (openDatabases.length > 0) {
        openDatabases.pop()?.close();
    }
    vi.restoreAllMocks();
});

/**
 * @returns {{database: DictionaryDatabase, sql: import('@sqlite.org/sqlite-wasm').Database}}
 */
function createMetadataFixture() {
    const sql = new sqlite3.oo1.DB(':memory:', 'c');
    openDatabases.push(sql);
    sql.exec(`
        CREATE TABLE termMeta (
            dictionary TEXT NOT NULL,
            expression TEXT NOT NULL,
            mode TEXT NOT NULL,
            dataJson TEXT NOT NULL
        );
        CREATE TABLE tagMeta (
            dictionary TEXT NOT NULL,
            name TEXT NOT NULL,
            category TEXT NOT NULL,
            ord INTEGER NOT NULL,
            notes TEXT NOT NULL,
            score INTEGER NOT NULL
        );
    `);
    const database = new DictionaryDatabase();
    Reflect.set(database, '_db', sql);
    return {database, sql};
}

describe('First-lookup fast paths', () => {
    test('overlaps opening content with index validation and releases on a failed lookup', async () => {
        const {database} = createMetadataFixture();
        const release = vi.fn();
        const begin = vi.spyOn(database._termContentStore, 'beginDirectReadSession').mockResolvedValue(release);
        vi.spyOn(database._termRecordStore, 'getExactLookupRouteOwner').mockReturnValue('JMdict');
        vi.spyOn(database._termRecordStore, 'prepareExactLookupView').mockImplementation(async (_name, _terms, onSelected) => {
            onSelected?.();
            expect(begin).toHaveBeenCalledTimes(1);
            expect(release).not.toHaveBeenCalled();
            throw new Error('index read failed');
        });
        await expect(database.findTermsBulk(['日本'], new Map([['JMdict', {}]]), 'exact')).rejects.toThrow('index read failed');
        expect(release).toHaveBeenCalledTimes(1);
    });

    test('findTermMetaBulk skips SQLite for dictionaries without termMeta and tracks bulkAdd updates', async () => {
        const {database} = createMetadataFixture();
        database._syncMetadataLookupCaches();
        const getStatement = vi.spyOn(database, '_getCachedStatement');
        const dictionaries = new Map([['JMdict', {}]]);

        expect(await database.findTermMetaBulk(['日本', '日'], dictionaries)).toEqual([]);
        expect(getStatement).not.toHaveBeenCalled();

        await database.bulkAdd('termMeta', [{
            dictionary: 'JMdict',
            expression: '日本',
            mode: 'freq',
            data: {value: 1, displayValue: '1'},
        }], 0, 1);
        getStatement.mockClear();

        const rows = await database.findTermMetaBulk(['日本'], dictionaries);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({term: '日本', dictionary: 'JMdict', mode: 'freq', data: {value: 1, displayValue: '1'}});
        expect(getStatement).toHaveBeenCalledTimes(1);

        // Invalidating resets tracking cleanly to SQLite fallback.
        database._invalidateMetadataLookupCaches();
        expect(await database.findTermMetaBulk(['日本'], dictionaries)).toHaveLength(1);
    });

    test('findTagMetaBulk and findTagForTitle skip empty dictionaries and cache per-dictionary tag maps', async () => {
        const {database} = createMetadataFixture();
        database._syncMetadataLookupCaches();
        const getStatement = vi.spyOn(database, '_getCachedStatement');

        expect(await database.findTagMetaBulk([{dictionary: 'VNDB', query: 'n'}])).toEqual([void 0]);
        expect(await database.findTagForTitle('n', 'VNDB')).toBeNull();
        expect(getStatement).not.toHaveBeenCalled();

        await database.bulkAdd('tagMeta', [
            {dictionary: 'JMdict', name: 'n', category: 'partOfSpeech', order: 0, notes: 'noun', score: 0},
            {dictionary: 'JMdict', name: 'v1', category: 'partOfSpeech', order: 1, notes: 'Ichidan verb', score: 0},
        ], 0, 2);
        getStatement.mockClear();

        const first = await database.findTagMetaBulk([
            {dictionary: 'JMdict', query: 'n'},
            {dictionary: 'JMdict', query: 'missing'},
            {dictionary: 'VNDB', query: 'n'},
        ]);
        expect(first[0]).toMatchObject({name: 'n', notes: 'noun', dictionary: 'JMdict'});
        expect(first[1]).toBeUndefined();
        expect(first[2]).toBeUndefined();
        expect(getStatement).toHaveBeenCalledTimes(1);

        // Second lookup and findTagForTitle hit the per-dictionary cache with 0 SQL queries.
        const second = await database.findTagMetaBulk([{dictionary: 'JMdict', query: 'v1'}]);
        expect(second[0]).toMatchObject({name: 'v1', notes: 'Ichidan verb', dictionary: 'JMdict'});
        expect(await database.findTagForTitle('n', 'JMdict')).toMatchObject({name: 'n', notes: 'noun'});
        expect(getStatement).toHaveBeenCalledTimes(1);

        // Adding another tag invalidates that dictionary's tag map cleanly.
        await database.bulkAdd('tagMeta', [
            {dictionary: 'JMdict', name: 'adj-i', category: 'partOfSpeech', order: 2, notes: 'i-adjective', score: 0},
        ], 0, 1);
        getStatement.mockClear();
        expect(await database.findTagForTitle('adj-i', 'JMdict')).toMatchObject({name: 'adj-i', notes: 'i-adjective'});
        expect(getStatement).toHaveBeenCalledTimes(1);
    });

    test('_fetchTermRowsByIds overlaps ensureLoadedForRead with getByIdsAsync', async () => {
        const database = new DictionaryDatabase();
        /** @type {() => void} */
        let resolveContentReady = () => {};
        let getByIdsStartedBeforeContentReady = false;
        let contentReadyResolved = false;

        Reflect.set(database, '_termContentStore', {
            ensureLoadedForRead: vi.fn(() => new Promise((resolve) => {
                resolveContentReady = () => {
                    contentReadyResolved = true;
                    resolve(void 0);
                };
            })),
        });
        Reflect.set(database, '_termRecordStore', {
            getByIdsAsync: vi.fn(async () => {
                getByIdsStartedBeforeContentReady = !contentReadyResolved;
                resolveContentReady();
                return new Map();
            }),
        });

        const rows = await database._fetchTermRowsByIds([1, 2]);
        expect(rows.size).toBe(0);
        expect(getByIdsStartedBeforeContentReady).toBe(true);
    });

    test('_fetchTermRowsByIds clears content caches on TermContentIntegrityError while overlapping reads', async () => {
        const database = new DictionaryDatabase();
        const clearCaches = vi.spyOn(database, '_clearContentCachesAfterIntegrityFailure').mockImplementation(() => {});
        Reflect.set(database, '_termContentStore', {
            ensureLoadedForRead: vi.fn(async () => {
                throw new TermContentIntegrityError('corrupted header');
            }),
        });
        Reflect.set(database, '_termRecordStore', {
            getByIdsAsync: vi.fn(async () => new Map()),
        });

        const rows = await database._fetchTermRowsByIds([42]);
        expect(rows.size).toBe(0);
        expect(clearCaches).toHaveBeenCalledTimes(1);
    });

    test('_readPersistentDictionaryIndex prefetches multi-shard exact selection snapshots concurrently', async () => {
        const store = new TermRecordOpfsStore();
        let shard0GetFilePending = true;
        let shard1GetFileStartedWhileShard0Pending = false;
        /** @type {() => void} */
        let releaseShard0 = () => {};

        const makeHandle = (/** @type {boolean} */ delay) => ({
            getFile: vi.fn(() => new Promise((resolve, reject) => {
                if (delay) {
                    releaseShard0 = () => {
                        shard0GetFilePending = false;
                        reject(new Error('expected-stop-after-prefetch'));
                    };
                } else {
                    shard1GetFileStartedWhileShard0Pending = shard0GetFilePending;
                    releaseShard0();
                    resolve({size: 0});
                }
            })),
        });

        const shard0 = /** @type {any} */ ({fileName: 'shard-0', fileHandle: makeHandle(true)});
        const shard1 = /** @type {any} */ ({fileName: 'shard-1', fileHandle: makeHandle(false)});
        const indexHandle0 = /** @type {any} */ ({getFile: vi.fn(async () => ({size: 0}))});
        const indexHandle1 = /** @type {any} */ ({getFile: vi.fn(async () => ({size: 0}))});
        const selection = new Map([
            [shard0, /** @type {any} */ ({end: 0, generationId: new Uint8Array(16), recordCount: 0, chunkCount: 0, chunks: [], indexFileHandle: indexHandle0})],
            [shard1, /** @type {any} */ ({end: 0, generationId: new Uint8Array(16), recordCount: 0, chunkCount: 0, chunks: [], indexFileHandle: indexHandle1})],
        ]);

        await expect(
            store._readPersistentDictionaryIndex(/** @type {any} */ ({}), 'TestDict', [shard0, shard1], () => true, selection),
        ).rejects.toThrow('expected-stop-after-prefetch');
        expect(shard1GetFileStartedWhileShard0Pending).toBe(true);
    });

    test('TermContentOpfsStore direct read session serves slices via read-only sync handle and closes on release or mutation', async () => {
        const store = new TermContentOpfsStore();
        const fileBytes = Uint8Array.from({length: 256}, (_, i) => (i * 7) & 0xff);
        const close = vi.fn();
        const read = vi.fn((/** @type {Uint8Array} */ output, /** @type {{at: number}} */ options) => {
            const slice = fileBytes.subarray(options.at, options.at + output.byteLength);
            output.set(slice);
            return slice.byteLength;
        });
        const createSyncAccessHandle = vi.fn(async () => ({
            getSize: () => fileBytes.byteLength,
            read,
            close,
        }));
        const fileSlice = vi.fn(() => ({
            arrayBuffer: async () => new Uint8Array(fileBytes).buffer,
        }));
        const fileHandle = /** @type {any} */ ({
            createSyncAccessHandle,
            getFile: async () => ({size: fileBytes.byteLength, slice: fileSlice}),
        });
        const readFile = /** @type {any} */ ({size: fileBytes.byteLength, slice: fileSlice});

        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_length', fileBytes.byteLength);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: fileBytes.byteLength,
            startOffset: 0,
            readFile,
        }]);

        const release1 = await store.beginDirectReadSession();
        expect(release1).not.toBeNull();
        const release2 = await store.beginDirectReadSession();
        expect(release2).not.toBeNull();
        expect(createSyncAccessHandle).toHaveBeenCalledExactlyOnceWith({mode: 'read-only'});

        const slice = await store.readSlice(16, 20, true);
        expect(slice).toEqual(fileBytes.subarray(16, 36));
        expect(read).toHaveBeenCalledTimes(1);
        expect(fileSlice).not.toHaveBeenCalled();

        // Ref-counted: releasing one overlapping session keeps the handle open.
        release1?.();
        expect(close).not.toHaveBeenCalled();
        release2?.();
        expect(close).toHaveBeenCalledTimes(1);

        // Mutations deterministically close any open direct read handle.
        const release3 = await store.beginDirectReadSession();
        expect(release3).not.toBeNull();
        await store._runMutationExclusive(async () => {});
        expect(close).toHaveBeenCalledTimes(2);
        release3?.();
    });

    test('TermContentOpfsStore direct read session falls back cleanly when read-only handle fails or short-reads', async () => {
        const store = new TermContentOpfsStore();
        const fileBytes = Uint8Array.from({length: 128}, (_, i) => i);
        const close = vi.fn();
        const read = vi.fn(() => 2);
        const createSyncAccessHandle = vi.fn(async () => ({
            getSize: () => fileBytes.byteLength,
            read,
            close,
        }));
        const fileSlice = vi.fn((/** @type {number} */ start, /** @type {number} */ end) => ({
            arrayBuffer: async () => fileBytes.slice(start, end).buffer,
        }));
        const fileHandle = /** @type {any} */ ({
            createSyncAccessHandle,
            getFile: async () => ({size: fileBytes.byteLength, slice: fileSlice}),
        });
        const readFile = /** @type {any} */ ({size: fileBytes.byteLength, slice: fileSlice});

        Reflect.set(store, '_fileHandle', fileHandle);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_length', fileBytes.byteLength);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'manabitan-term-content.bin',
            fileHandle,
            fileLength: fileBytes.byteLength,
            startOffset: 0,
            readFile,
        }]);

        const release = await store.beginDirectReadSession();
        expect(release).not.toBeNull();
        try {
            const slice = await store.readSlice(8, 12, true);
            expect(slice).toEqual(fileBytes.subarray(8, 20));
            expect(close).toHaveBeenCalledTimes(1);
            expect(fileSlice).toHaveBeenCalled();
        } finally {
            release?.();
        }
    });

    test.each(['ok', 'temporarilyUnavailable', 'corrupt'])('reads one cached inline reference without a batch (%s)', async (status) => {
        const database = new DictionaryDatabase();
        const warmSlices = vi.fn();
        const markDictionaryReimportRequired = vi.fn();
        const readDetailed = vi.fn(async () => (status === 'ok' ?
            {status, bytes: new TextEncoder().encode('{"glossary":["mountain"]}')} :
            {status, reason: 'block read failed'}));
        const readDetailedBatch = vi.fn(async () => { throw new Error('Unexpected batch'); });
        Reflect.set(database, '_termContentStore', {
            hasPendingOrReadyFileSnapshots: () => true,
            ensureLoadedForRead: async () => {},
            warmSlices,
        });
        Reflect.set(database, '_termContentBlockStore', {
            hasCachedInlineBlockHeader: () => true,
            readDetailed,
            readDetailedBatch,
        });
        Reflect.set(database, '_termRecordStore', {
            getDictionaryHealth: () => ({status: 'available'}),
            markDictionaryReimportRequired,
            getByIdsAsync: async () => new Map([[1, {
                dictionary: 'Test',
                expression: '山',
                reading: 'やま',
                entryContentOffset: 42,
                entryContentLength: 1,
                entryContentDictName: 'raw-block-v5',
                score: 0,
                sequence: 1,
            }]]),
        });

        const group = vi.spyOn(database, '_groupTermRecordEntriesByContentCacheKey');
        const lookup = database._fetchTermRowsByIds([1]);
        if (status === 'ok') {
            expect((await lookup).get(1)?.glossary).toEqual(['mountain']);
        } else {
            await expect(lookup).rejects.toThrow(status === 'corrupt' ? /damaged/ : /temporarily unavailable/);
        }
        expect(markDictionaryReimportRequired).toHaveBeenCalledTimes(status === 'corrupt' ? 1 : 0);
        expect(readDetailed).toHaveBeenCalledWith(42, 1, 'raw-block-v5');
        expect(group).not.toHaveBeenCalled();
        expect(readDetailedBatch).not.toHaveBeenCalled();
        expect(warmSlices).not.toHaveBeenCalled();
    });

    test('_fetchTermRowsByIds acquires direct read session, skips warmSlices, and releases on error', async () => {
        const database = new DictionaryDatabase();
        const release = vi.fn();
        const beginDirectReadSession = vi.fn(async () => release);
        const warmSlices = vi.fn(async () => {});
        Reflect.set(database, '_termContentStore', {
            ensureLoadedForRead: vi.fn(async () => {}),
            beginDirectReadSession,
            warmSlices,
        });
        Reflect.set(database, '_termRecordStore', {
            getDictionaryHealth: () => ({status: 'healthy'}),
            getByIdsAsync: vi.fn(async () => new Map([[1, {
                dictionary: 'JMdict',
                expression: '日本',
                reading: 'にほん',
                expressionReverse: '本日',
                readingReverse: 'んほに',
                entryContentOffset: 0,
                entryContentLength: 12,
                entryContentDictName: 'raw',
                score: 0,
                sequence: 1,
            }]])),
        });
        vi.spyOn(database, '_deserializeTermRow').mockRejectedValueOnce(new Error('decode-boom'));

        await expect(database._fetchTermRowsByIds([1])).rejects.toThrow('decode-boom');
        expect(beginDirectReadSession).toHaveBeenCalledTimes(1);
        expect(warmSlices).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(1);
    });

    test('_resolveOnlineContentFrame caches legacy epoch-0 storage state across cold block loads', async () => {
        const database = new DictionaryDatabase();
        const getState = vi.spyOn(database, 'getOnlineContentStorageState').mockImplementation(() => {
            Reflect.set(database, '_onlineContentKnownLegacyRoot', true);
            return /** @type {any} */ ({epoch: 0, logicalHighWater: 0, rootId: 'legacy', manifest: {regions: []}});
        });
        const identity = /** @type {any} */ ({kind: 'block', logicalOffset: 0, recordLength: 100});

        expect(await database._resolveOnlineContentFrame(identity)).toBeNull();
        expect(await database._resolveOnlineContentFrame(identity)).toBeNull();
        expect(await database._resolveOnlineContentFrame(identity)).toBeNull();
        expect(getState).toHaveBeenCalledTimes(1);
    });

    test('_fetchTermRowsByIds handles _termContentStore without isLoadedForRead when direct read returns null', async () => {
        const database = new DictionaryDatabase();
        const ensureLoadedForRead = vi.fn(async () => {});
        const beginDirectReadSession = vi.fn(async () => null);
        Reflect.set(database, '_termContentStore', {
            ensureLoadedForRead,
            beginDirectReadSession,
            warmSlices: vi.fn(async () => {}),
        });
        Reflect.set(database, '_termRecordStore', {
            getDictionaryHealth: () => ({status: 'healthy'}),
            getByIdsAsync: vi.fn(async () => new Map([[1, {
                dictionary: 'JMdict',
                expression: '日本',
                reading: 'にほん',
                expressionReverse: '本日',
                readingReverse: 'んほに',
                entryContentOffset: 0,
                entryContentLength: 12,
                entryContentDictName: 'raw',
                score: 0,
                sequence: 1,
            }]])),
        });
        const expectedRow = /** @type {any} */ ({id: 1, dictionary: 'JMdict', expression: '日本', reading: 'にほん', glossary: ['Japan']});
        vi.spyOn(database, '_deserializeTermRow').mockResolvedValueOnce(expectedRow);

        const rows = await database._fetchTermRowsByIds([1]);
        expect(rows.get(1)).toBe(expectedRow);
        expect(ensureLoadedForRead).toHaveBeenCalledOnce();
        expect(beginDirectReadSession).toHaveBeenCalledOnce();
    });

    test('scopes raw-v4 term content cache keys by dictionary and blocks raw-v3/raw-v4 dedup collisions', () => {
        const database = new DictionaryDatabase();
        const areCompat = Reflect.get(database, '_areDedupContentDictNamesCompatible').bind(database);
        expect(areCompat('raw-v3', 'raw-v4')).toBe(false);
        expect(areCompat('raw-v4', 'raw-v3')).toBe(false);
        expect(areCompat('raw-v4', 'raw-v4')).toBe(true);
        expect(areCompat('raw', 'raw-v4')).toBe(false);

        const groupByKey = Reflect.get(database, '_groupTermRecordEntriesByContentCacheKey').bind(database);
        const groups = groupByKey([
            [1, {id: 1, dictionary: 'DictA', expression: '語', reading: 'ご', expressionReverse: null, readingReverse: null, score: 0, sequence: null, entryContentOffset: 0, entryContentLength: 24, entryContentDictName: 'raw-v4'}],
            [2, {id: 2, dictionary: 'DictB', expression: '語', reading: 'ご', expressionReverse: null, readingReverse: null, score: 0, sequence: null, entryContentOffset: 0, entryContentLength: 24, entryContentDictName: 'raw-v4'}],
        ]);
        expect(groups).toHaveLength(2);
    });
});
