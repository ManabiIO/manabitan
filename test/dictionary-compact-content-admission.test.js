/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import {afterEach, beforeAll, describe, expect, test, vi} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {isRawTermContentCompactListBinary} from '../ext/js/dictionary/raw-term-content.js';

/** @type {import('@sqlite.org/sqlite-wasm').Sqlite3Static} */
let sqlite3;
/** @type {import('@sqlite.org/sqlite-wasm').Database[]} */
const connections = [];
const encoder = new TextEncoder();
/** @type {Array<'baseline'|'raw-bytes'>} */
const storageModes = ['baseline', 'raw-bytes'];

beforeAll(async () => {
    sqlite3 = await sqlite3InitModule();
});

afterEach(() => {
    for (const connection of connections.splice(0)) { connection.close(); }
});

/** @returns {Promise<void>} */
async function resolveVoid() {}

/**
 * @param {boolean} compact
 * @param {string} [text]
 * @returns {Uint8Array}
 */
function content(compact, text = 'gloss') {
    return encoder.encode(compact ? 'MBR9""\0""\0""\0s' + JSON.stringify(text) : 'MBR6""\0""\0""\0[' + JSON.stringify(text) + ']');
}

/**
 * Only OPFS is mocked. Reader-floor updates, BEGIN, COMMIT, ROLLBACK,
 * summary updates, and publication receipts all use real SQLite.
 * @returns {{database: DictionaryDatabase, connection: import('@sqlite.org/sqlite-wasm').Database}}
 */
function createDatabase() {
    const connection = new sqlite3.oo1.DB(':memory:', 'c');
    connections.push(connection);
    connection.exec([
        'CREATE TABLE dictionaries(id INTEGER PRIMARY KEY, title TEXT, version INTEGER, summaryJson TEXT);',
        'CREATE TABLE termEntryContent(id INTEGER PRIMARY KEY);',
        'CREATE TABLE dictionaryImportPublications(sessionId TEXT PRIMARY KEY, publishedAt INTEGER);',
        'INSERT INTO dictionaries VALUES (42, \'Compact test\', 3, \'{"importSuccess":false}\');',
        'PRAGMA user_version = 10;',
    ].join('\n'));
    const database = new DictionaryDatabase();
    Reflect.set(database, '_db', connection);
    Reflect.set(database, '_createIndexesSql', () => []);
    Reflect.set(database, '_createDropIndexesSql', () => []);
    Reflect.set(database, '_applyRuntimePragmas', () => {});
    Reflect.set(database, '_applyImportPragmas', () => {});
    Reflect.set(database, '_syncTermsVirtualTableFromRecordStore', resolveVoid);
    Reflect.set(database, '_insertTermRowsIntoVirtualTable', resolveVoid);
    Reflect.set(database, '_importJournal', {clear: vi.fn(resolveVoid), write: vi.fn(resolveVoid)});
    const recordMetrics = {buildRecordsMs: 0, encodeMs: 0, appendWriteMs: 0};
    /**
     * @param {Uint8Array[]} chunks
     * @param {number[]|Float64Array} offsets
     * @param {number[]|Uint32Array} lengths
     * @returns {Promise<void>}
     */
    const appendBatchToArrays = async (chunks, offsets, lengths) => {
        expect(getAutocommit(connection)).toBe(0);
        let offset = 0;
        for (let i = 0; i < chunks.length; ++i) {
            offsets[i] = offset;
            lengths[i] = chunks[i].byteLength;
            offset += lengths[i];
        }
    };
    for (const key of ['_termContentStore', '_termRecordStore']) {
        Reflect.set(database, key, {
            createImportCheckpoint: vi.fn(async () => (key === '_termContentStore' ? {segments: []} : {shards: []})),
            beginImportSession: vi.fn(resolveVoid),
            endImportSession: vi.fn(resolveVoid),
            getLastEndImportSessionMetrics: () => null,
            rollbackImportSession: vi.fn(resolveVoid),
            setExpectedImportBytes() {},
            setImportStorageMode() {},
            setWriteCoalesceMaxChunksOverride() {},
            setQueueImportWritesEnabled() {},
            setImportExperiments() {},
            setRawTermBankSourceBytes() {},
            getLogicalLength: () => 0,
            appendBatchToArrays: vi.fn(appendBatchToArrays),
            appendBatchFromArtifactChunkResolvedContent: vi.fn(async () => recordMetrics),
            appendBatchFromImportTermEntriesResolvedContent: vi.fn(async () => recordMetrics),
        });
    }
    database._initializeOnlineContentSchema();
    database._seedTermContentStorageState();
    return {database, connection};
}

/**
 * @param {import('@sqlite.org/sqlite-wasm').Database} connection
 * @returns {number}
 */
function getAutocommit(connection) {
    const pointer = connection.pointer;
    if (typeof pointer !== 'number') { throw new Error('Expected an open SQLite connection'); }
    return sqlite3.capi.sqlite3_get_autocommit(pointer);
}

/**
 * @param {DictionaryDatabase} database
 * @param {string} owner
 * @returns {Promise<Awaited<ReturnType<DictionaryDatabase['finishBulkImport']>>>}
 */
async function publish(database, owner) {
    const summary = /** @type {import('dictionary-importer').Summary} */ ({
        title: 'Compact test', version: 3, importSuccess: true,
    });
    return await database.finishBulkImport(null, {summary, primaryKey: 42}, owner);
}

/**
 * @param {Uint8Array[]} contents
 * @param {number} [dictionaryTotalRows]
 * @returns {Parameters<DictionaryDatabase['_bulkAddArtifactTermsChunkWithoutContentDedup']>[0]}
 */
function artifactChunk(contents, dictionaryTotalRows = 0) {
    return {
        dictionary: 'Compact test',
        dictionaryTotalRows,
        rowCount: contents.length,
        expressionBytesList: contents.map((_, index) => encoder.encode('word' + index)),
        readingBytesList: contents.map(() => encoder.encode('reading')),
        readingEqualsExpressionList: contents.map(() => false),
        scoreList: contents.map(() => 0),
        sequenceList: contents.map(() => 1),
        contentBytesList: contents,
        contentDictNameList: null,
        uniformContentDictName: 'raw-v6',
    };
}

/**
 * @param {DictionaryDatabase} database
 * @param {string} route
 * @param {Uint8Array} bytes
 * @returns {Promise<void>}
 */
async function observeBlockInput(database, route, bytes) {
    const store = Reflect.get(database, '_termContentBlockStore');
    if (route === 'arrays') {
        expect(await store.tryAppend([bytes], null)).toBeNull();
        return;
    }
    const slab = new Uint8Array(bytes.length + 7);
    slab.set(bytes, 3);
    const offsets = new Uint32Array([3]);
    const lengths = new Uint32Array([bytes.length]);
    if (route === 'spans') {
        expect(await store.tryAppendSpans(slab, offsets, lengths, null)).toBeNull();
    } else {
        expect(store.tryBeginAppendSpans(slab, offsets, lengths, null)).toBeNull();
    }
}

describe('compact content reader-floor admission', () => {
    test.each(['arrays', 'spans', 'reservation'])('observes %s payloads independently of mutable import flags', async (route) => {
        const {database, connection} = createDatabase();
        database.setImportOptimizationFlags({experimentalCompactGlossaryLists: false});
        const owner = await database.startBulkImport();
        await observeBlockInput(database, route, content(true));
        database.setImportOptimizationFlags({experimentalCompactGlossaryLists: false});
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
        await expect(publish(database, owner)).resolves.toMatchObject({published: true});
        expect(connection.selectValue('PRAGMA user_version')).toBe(16);
        expect(JSON.parse(String(connection.selectValue('SELECT summaryJson FROM dictionaries')))).toMatchObject({importSuccess: true, storageGenerationId: owner});
    });

    test('an enabled writer flag without compact content does not raise the reader floor', async () => {
        const {database, connection} = createDatabase();
        database.setImportOptimizationFlags({experimentalCompactGlossaryLists: true});
        const owner = await database.startBulkImport();
        await observeBlockInput(database, 'spans', content(false));
        await publish(database, owner);
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
    });

    test('abort discards the compact witness before the next ordinary import', async () => {
        const {database, connection} = createDatabase();
        const owner = await database.startBulkImport();
        await observeBlockInput(database, 'arrays', content(true));
        await database.abortBulkImport(owner);
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
        const nextOwner = await database.startBulkImport();
        await observeBlockInput(database, 'arrays', content(false));
        await publish(database, nextOwner);
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
        expect(JSON.parse(String(connection.selectValue('SELECT summaryJson FROM dictionaries')))).toMatchObject({importSuccess: true, storageGenerationId: nextOwner});
    });

    test('failed publication rolls back the floor and does not contaminate the next import', async () => {
        const {database, connection} = createDatabase();
        connection.exec("CREATE TRIGGER fail_publication BEFORE INSERT ON dictionaryImportPublications BEGIN SELECT RAISE(ABORT, 'Injected publication failure'); END;");
        const owner = await database.startBulkImport();
        await observeBlockInput(database, 'spans', content(true));
        await expect(publish(database, owner)).rejects.toThrow('Injected publication failure');
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
        expect(connection.selectValue('SELECT COUNT(*) FROM dictionaryImportPublications')).toBe(0);
        connection.exec('DROP TRIGGER fail_publication');
        const nextOwner = await database.startBulkImport();
        await observeBlockInput(database, 'spans', content(false));
        await publish(database, nextOwner);
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
    });

    test('late completion of an old block append cannot restore its discarded witness', async () => {
        const {database, connection} = createDatabase();
        const store = Reflect.get(database, '_termContentBlockStore');
        /** @type {(value: null) => void} */
        let complete = () => {};
        const deferred = new Promise((resolve) => { complete = resolve; });
        const append = vi.spyOn(store, '_tryAppendPacked').mockReturnValueOnce(deferred);
        const owner = await database.startBulkImport();
        const oldSession = Reflect.get(database, '_termContentBlockImportSession');
        if (oldSession === null) { throw new Error('Expected an open term-content import session'); }
        const pending = oldSession.append('Compact test', [content(true)], null);
        await database.abortBulkImport(owner);
        const nextOwner = await database.startBulkImport();
        complete(null);
        await pending;
        await expect(oldSession.append('Compact test', [content(true)], null)).rejects.toThrow('closed');
        append.mockRestore();
        await observeBlockInput(database, 'arrays', content(false));
        await publish(database, nextOwner);
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
    });

    test('a cancelled block-selection fallback cannot observe content in a later import', async () => {
        const {database, connection} = createDatabase();
        Reflect.set(database, '_termContentZstdInitialized', true);
        const store = Reflect.get(database, '_termContentBlockStore');
        /** @type {(value: null) => void} */
        let complete = () => {};
        const deferred = new Promise((resolve) => { complete = resolve; });
        const append = vi.spyOn(store, '_tryAppendPacked').mockReturnValueOnce(deferred);
        const owner = await database.startBulkImport();
        const pending = database._persistArtifactTermContent('Compact test', [content(true)], null, 'raw-v6', null);
        await database.abortBulkImport(owner);
        const nextOwner = await database.startBulkImport();
        complete(null);
        await expect(pending).rejects.toThrow('Term content import session changed');
        append.mockRestore();
        await observeBlockInput(database, 'arrays', content(false));
        await publish(database, nextOwner);
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
        expect(Reflect.get(database, '_termContentStore').appendBatchToArrays).not.toHaveBeenCalled();
    });
});

describe('compact content bounds admission', () => {
    test.each(['spans', 'reservation'])('a malformed later %s span cannot publish an earlier compact witness', async (route) => {
        const {database, connection} = createDatabase();
        const owner = await database.startBulkImport();
        const bytes = content(true);
        const slab = new Uint8Array(bytes.length + 8);
        slab.set(bytes, 3);
        const offsets = new Uint32Array([3, slab.length]);
        const lengths = new Uint32Array([bytes.length, 1]);
        const store = Reflect.get(database, '_termContentBlockStore');
        if (route === 'spans') {
            await expect(store.tryAppendSpans(slab, offsets, lengths, null)).rejects.toThrow('out of bounds');
        } else {
            expect(() => store.tryBeginAppendSpans(slab, offsets, lengths, null)).toThrow('out of bounds');
        }
        await observeBlockInput(database, 'spans', content(false));
        await publish(database, owner);
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
    });

    test.each([0, 1, 2, 3])('a %i-byte span cannot borrow the following MBR9 header bytes', async (length) => {
        const {database, connection} = createDatabase();
        const owner = await database.startBulkImport();
        const slab = new Uint8Array(12);
        slab.set(content(true).subarray(0, 4), 3);
        const store = Reflect.get(database, '_termContentBlockStore');
        expect(await store.tryAppendSpans(slab, new Uint32Array([3]), new Uint32Array([length]), null)).toBeNull();
        await publish(database, owner);
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
    });

    test('classifies only the selected bounded token header', () => {
        const slab = new Uint8Array(new SharedArrayBuffer(24));
        slab.set(content(true).subarray(0, 4), 7);
        expect(isRawTermContentCompactListBinary(slab, 7, 4)).toBe(true);
        expect(isRawTermContentCompactListBinary(slab, 7, 3)).toBe(false);
        expect(isRawTermContentCompactListBinary(slab, 6, 5)).toBe(false);
        expect(isRawTermContentCompactListBinary(content(false))).toBe(false);
        slab[10] = 0x38;
        expect(isRawTermContentCompactListBinary(slab, 7, 4)).toBe(false);
    });
});

describe('compact admission participates in the actual local write transaction', () => {
    test.each(/** @type {Array<['baseline'|'raw-bytes', boolean]>} */ ([
        ['baseline', false],
        ['raw-bytes', false],
        ['raw-bytes', true],
    ]))('artifact mode=%s fixed=%s rolls its floor back after an append failure', async (mode, fixed) => {
        const {database, connection} = createDatabase();
        database.setImportOptimizationFlags({termContentStorageMode: mode, artifactFixedPackMinTotalRows: 1});
        const compact = content(true);
        const ordinary = content(false, fixed ? 'four' : 'longer second glossary');
        if (fixed) { expect(compact.length).toBe(ordinary.length); }
        const store = Reflect.get(database, '_termContentStore');
        vi.mocked(store.appendBatchToArrays).mockImplementationOnce(async () => {
            expect(getAutocommit(connection)).toBe(0);
            expect(connection.selectValue('PRAGMA user_version')).toBe(16);
            throw new Error('Injected append failure');
        });
        await expect(database._bulkAddArtifactTermsChunkWithoutContentDedup(artifactChunk([compact, ordinary], 2))).rejects.toThrow('Injected append failure');
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
        expect(getAutocommit(connection)).toBe(1);
        await database._bulkAddArtifactTermsChunkWithoutContentDedup(artifactChunk([ordinary], 2));
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
        await database._bulkAddArtifactTermsChunkWithoutContentDedup(artifactChunk([compact], 2));
        expect(connection.selectValue('PRAGMA user_version')).toBe(16);
    });

    test.each(storageModes)('ordinary row mode=%s rolls its floor back after an append failure', async (mode) => {
        const {database, connection} = createDatabase();
        database.setImportOptimizationFlags({termContentStorageMode: mode});
        const row = /** @type {import('dictionary-database').DatabaseTermEntry} */ ({
            dictionary: 'Compact test',
            expression: 'word',
            reading: 'reading',
            score: 0,
            sequence: 1,
            glossary: [],
            rules: '',
            definitionTags: '',
            termTags: '',
            termEntryContentBytes: content(true),
            termEntryContentDictName: 'raw-v6',
        });
        const store = Reflect.get(database, '_termContentStore');
        vi.mocked(store.appendBatchToArrays).mockImplementationOnce(async () => {
            expect(getAutocommit(connection)).toBe(0);
            expect(connection.selectValue('PRAGMA user_version')).toBe(16);
            throw new Error('Injected row append failure');
        });
        await expect(database._bulkAddTermsWithoutContentDedup([row], 0, 1)).rejects.toThrow('Injected row append failure');
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
        await database._bulkAddTermsWithoutContentDedup([row], 0, 1);
        expect(connection.selectValue('PRAGMA user_version')).toBe(16);
    });

    test.each(storageModes)('deduplicated artifact mode=%s starts its transaction before fallback preparation', async (mode) => {
        const {database, connection} = createDatabase();
        database.setImportOptimizationFlags({termContentStorageMode: mode});
        const bytes = content(true);
        const chunk = {...artifactChunk([bytes]), contentHash1List: [1], contentHash2List: [2]};
        vi.spyOn(database, '_resolveArtifactTermContentDedup').mockResolvedValue({
            contentOffsets: new Float64Array(1),
            contentLengths: new Uint32Array(1),
            resolvedContentDictNames: 'raw-v6',
            pendingContentBytes: [bytes],
            pendingContentHash1s: [1],
            pendingContentHash2s: [2],
            pendingContentDictNames: null,
            pendingRowToUniqueIndex: new Int32Array([0]),
            pendingContentCount: 1,
            pendingContentSpans: null,
            uniformContentDictName: 'raw-v6',
            pendingHitCount: 0,
            persistedHitCount: 0,
            exactFallbackCount: 0,
            contentDedupPlan: null,
            pendingPlanUniqueIndexes: [],
            pendingPlanUniqueStart: null,
        });
        const store = Reflect.get(database, '_termContentStore');
        vi.mocked(store.appendBatchToArrays).mockImplementationOnce(async () => {
            expect(getAutocommit(connection)).toBe(0);
            expect(connection.selectValue('PRAGMA user_version')).toBe(16);
            throw new Error('Injected dedup append failure');
        });
        await expect(database._bulkAddArtifactTermsChunkWithContentDedup(chunk)).rejects.toThrow('Injected dedup append failure');
        expect(connection.selectValue('PRAGMA user_version')).toBe(10);
        expect(getAutocommit(connection)).toBe(1);
    });
});
